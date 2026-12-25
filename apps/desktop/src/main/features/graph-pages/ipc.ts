import { ipcMain, webContents } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DiagramValidateInput, PinDiagramRequest } from '@nexgraph/contracts/graph-pages'
import { PAGE_NODE_CHANNEL, deliverLateSelection, handlePageNodeMessage } from './bridge'
import {
  discoverGraphPages,
  readGraphJsonIndex,
  registerFallbackPagesDir,
  unregisterFallbackPagesDir
} from './pages'
import { fallbackPagesDir, pinNexDiagram, validateDiagramForAgent } from './pin-diagram'
import { PAGES_PARTITION, guestBinding } from './protocol'
import { pageRoots } from './roots'
import type { IpcContext } from '../../platform/ipc-context'
import { UserError } from '../../platform/user-error'

function safeFallbackDir(dataDir: string, pid: string): string | undefined {
  if (typeof dataDir !== 'string' || !dataDir.trim()) return undefined
  try {
    return fallbackPagesDir(dataDir, pid)
  } catch {
    return undefined
  }
}

/** Trang đồ thị HTML trong `<root>/.nexgraph/` (thẻ Sơ đồ, ADR 0024). */
export function registerGraphPagesIpc(ctx: IpcContext, preloadDir: string): void {
  const { onTrusted, api, rootOf, dataDir } = ctx
  ctx.onProjectRemove((pid) => {
    pageRoots.delete(pid)
    unregisterFallbackPagesDir(pid)
  })
  // NG-UI-1: trang HTML trong <root>/.nexgraph/. Đăng ký gốc dự án TẠI ĐÂY (chỉ dự án đã mở mới
  // phục vụ được qua nxpage://) và chỉ trả tên tệp, không trả đường dẫn tuyệt đối cho renderer.
  onTrusted('graph-pages:status', async (pid: string) => {
    const root = await rootOf(pid)
    const fallbackDir = safeFallbackDir(dataDir, pid)
    if (fallbackDir) registerFallbackPagesDir(pid, fallbackDir)
    const files = await discoverGraphPages(root, fallbackDir)
    pageRoots.set(pid, root)
    return { ...files, partition: PAGES_PARTITION, preload: pathToFileURL(join(preloadDir, 'graphPage.js')).toString() }
  })
  onTrusted('graph-pages:pin-diagram', async (pid: string, req: PinDiagramRequest) => {
    if (!req || typeof req !== 'object' || typeof req.title !== 'string' || typeof req.mermaid !== 'string') {
      throw new UserError('bad_param', 'Yêu cầu ghim sơ đồ không hợp lệ.')
    }
    const root = await rootOf(pid)
    const result = await pinNexDiagram({ root, projectId: pid, dataDir, title: req.title, mermaid: req.mermaid })
    pageRoots.set(pid, root)
    const fallbackDir = safeFallbackDir(dataDir, pid)
    if (fallbackDir) registerFallbackPagesDir(pid, fallbackDir)
    return result
  })
  onTrusted('graph-pages:validate-diagram', async (pid: string, input: DiagramValidateInput) => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.source !== 'string') {
      throw new UserError('bad_param', 'Yêu cầu kiểm tra sơ đồ không hợp lệ.')
    }
    await rootOf(pid)
    const allowedNodeIds = Array.isArray(input.allowedNodeIds)
      ? input.allowedNodeIds.filter((item): item is string => typeof item === 'string')
      : undefined
    const allowedLocations = input.allowedLocations && typeof input.allowedLocations === 'object' && !Array.isArray(input.allowedLocations)
      ? Object.fromEntries(
          Object.entries(input.allowedLocations).filter(([, v]) => typeof v === 'string')
        )
      : undefined
    return validateDiagramForAgent({
      source: input.source,
      ...(allowedNodeIds ? { allowedNodeIds } : {}),
      ...(allowedLocations ? { allowedLocations } : {})
    })
  })
  onTrusted('graph-pages:local-wiki', async (pid: string, opts?: unknown) => {
    await rootOf(pid)
    const rec = opts && typeof opts === 'object' && !Array.isArray(opts) ? (opts as Record<string, unknown>) : {}
    const changedFiles = Array.isArray(rec.changedFiles)
      ? rec.changedFiles.filter((f): f is string => typeof f === 'string' && Boolean(f.trim()) && !f.includes('\0') && f.length <= 2048).slice(0, 500)
      : undefined
    const lang: 'vi' | 'en' = rec.lang === 'en' ? 'en' : 'vi'
    return api().localWiki(pid, {
      ...(changedFiles?.length ? { changedFiles } : {}),
      lang
    })
  })
  // NG-UI-3: cầu nối chọn nút từ khung nhúng → panel của app. Chỉ nhận từ main frame của guest
  // đã đăng ký (guestBinding) và chỉ gửi về đúng owner; owner mất thì bỏ tin, không fallback.
  // `on?.` vì test main giả lập ipcMain chỉ có `handle`; tiến trình thật luôn có `on`.
  ipcMain.on?.(PAGE_NODE_CHANNEL, (event, payload: unknown) => {
    const sender = event.sender
    const binding = guestBinding(sender.id)
    void handlePageNodeMessage({
      sender, senderFrame: event.senderFrame, binding, payload,
      getNode: (projectId, id) => api().getNode(projectId, id),
      // graph.html dùng id của Graphify (khác id graph.db) và không xuất source_location.
      getPageNode: async (root, id) => (await readGraphJsonIndex(root)).get(id) ?? null,
      // B04: khi id Graphify không trùng id trong graph.db, tra ngược bằng search/locate để nút "Vùng ảnh hưởng" gọi đúng node_id.
      resolveGraphNode: async (projectId, hint) => {
        const norm = (p: string | null | undefined): string => (p ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
        const targetFile = norm(hint.file)
        const cleanLabel = (hint.label ?? '').replace(/\(\)$/, '').trim()
        if (cleanLabel) {
          try {
            const hits = await api().search(projectId, cleanLabel, { limit: 20 })
            const sameFile = hits.filter((hit) => {
              if (!targetFile) return true
              const hf = norm(hit.node.file)
              return hf === targetFile || hf.endsWith(`/${targetFile}`)
            })
            const byLine = hint.line != null ? sameFile.find((hit) => hit.node.line_start === hint.line) : undefined
            const exactLabel = sameFile.find((hit) => hit.node.label === cleanLabel || hit.node.label === hint.label)
            const picked = byLine ?? exactLabel ?? sameFile[0]
            if (picked?.node?.id) return picked.node
          } catch { /* thử locate theo tệp:dòng */ }
        }
        if (hint.file) {
          try {
            const located = await api().locate(projectId, hint.file, hint.line ?? 1)
            if (located?.node?.id) return located.node
          } catch { /* không tồn tại trong graph.db */ }
        }
        return null
      }
    })
      .then((result) => {
        if (!result || !binding) return
        // Tra nút là async: reload/đổi trang/đổi dự án có thể đã huỷ guest hoặc đổi binding.
        // Gửi kết quả của trang cũ vào renderer là sai, kể cả khi cửa sổ chủ vẫn mở.
        deliverLateSelection({
          guest: sender,
          snapshot: binding,
          current: guestBinding(sender.id),
          owner: webContents.fromId(binding.ownerId),
          selection: result.selection
        })
      })
      .catch(() => { /* trang hỏng không được làm chết main */ })
  })
}
