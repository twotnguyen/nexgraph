import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DiagramValidateInput, PinDiagramRequest } from '@nexgraph/contracts/graph-pages'
import type {
  DiagramDiffResult,
  DiagramInputFormat,
  DiagramKind,
  DiagramPlanSuggestion
} from '@nexgraph/contracts/m3-analysis'
import { ipcMain, webContents } from 'electron'
import type { IpcContext } from '../../platform/ipc-context'
import { UserError } from '../../platform/user-error'
import { deliverLateSelection, handlePageNodeMessage, PAGE_NODE_CHANNEL } from './bridge'
import {
  compareDiagramWithGraph,
  type GraphDiffEdgeRef,
  type GraphDiffNodeRef
} from './diagram-validate'
import {
  clearDirectEditDraft,
  type DiagramPlanInput,
  type LoadDirectEditResult,
  loadDirectEditDraft,
  planDiagramSuggestion,
  type SaveDirectEditResult,
  saveDirectEditDraft
} from './direct-edit'
import {
  clearGraphJsonIndexCache,
  discoverGraphPages,
  readGraphJsonIndex,
  registerFallbackPagesDir,
  unregisterFallbackPagesDir
} from './pages'
import { fallbackPagesDir, pinNexDiagram, validateDiagramForAgent } from './pin-diagram'
import { guestBinding, PAGES_PARTITION } from './protocol'
import { pageRoots } from './roots'

function safeFallbackDir(dataDir: string, pid: string): string | undefined {
  if (typeof dataDir !== 'string' || !dataDir.trim()) return undefined
  try {
    return fallbackPagesDir(dataDir, pid)
  } catch {
    return undefined
  }
}

function assertGraphPageProjectId(pid: unknown): string {
  if (
    typeof pid !== 'string' ||
    !pid.trim() ||
    pid.length > 128 ||
    pid.includes('/') ||
    pid.includes('\\') ||
    pid.includes('..') ||
    pid.includes('\0')
  ) {
    throw new UserError('bad_param', 'Mã dự án không hợp lệ.')
  }
  return pid
}

/** Trang đồ thị HTML trong `<root>/.nexgraph/` (thẻ Sơ đồ, ADR 0024). */
export function registerGraphPagesIpc(ctx: IpcContext, preloadDir: string): void {
  const { onTrusted, api, rootOf, dataDir } = ctx
  ctx.onProjectRemove((pid) => {
    const prevRoot = pageRoots.get(pid)
    pageRoots.delete(pid)
    unregisterFallbackPagesDir(pid)
    if (prevRoot) clearGraphJsonIndexCache(prevRoot)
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
    const rawExtra = input as unknown as Record<string, unknown>
    const edges = Array.isArray(rawExtra.edges)
      ? rawExtra.edges
          .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object' && !Array.isArray(e))
          .map((e) => ({
            from: typeof e.from === 'string' ? e.from : '',
            to: typeof e.to === 'string' ? e.to : '',
            has_evidence: typeof e.has_evidence === 'boolean' ? e.has_evidence : undefined,
            source_file: typeof e.source_file === 'string' ? e.source_file : null,
            source_line: typeof e.source_line === 'number' ? e.source_line : null
          }))
      : undefined
    return validateDiagramForAgent({
      source: input.source,
      ...(allowedNodeIds ? { allowedNodeIds } : {}),
      ...(allowedLocations ? { allowedLocations } : {}),
      ...(edges ? { edges } : {})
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
  onTrusted('graph-pages:diagram-ir', async (pid: unknown, req: unknown) => {
    const cleanPid = assertGraphPageProjectId(pid)
    await rootOf(cleanPid)
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      throw new UserError('bad_param', 'Yêu cầu dựng Diagram IR không hợp lệ.')
    }
    const obj = req as Record<string, unknown>
    let kind: DiagramKind | undefined
    if (obj.kind !== undefined && obj.kind !== null) {
      if (typeof obj.kind !== 'string' || !DIAGRAM_KINDS.has(obj.kind)) {
        throw new UserError('bad_param', 'Loại sơ đồ không hợp lệ.')
      }
      kind = obj.kind as DiagramKind
    }
    const focusNodeIds = Array.isArray(obj.focusNodeIds)
      ? obj.focusNodeIds.filter((s): s is string => typeof s === 'string' && Boolean(s.trim())).slice(0, 200)
      : undefined
    return api().diagramIr(cleanPid, {
      ...(typeof obj.intent === 'string' && obj.intent.trim() ? { intent: obj.intent.trim().slice(0, 2000) } : {}),
      ...(kind ? { kind } : {}),
      ...(focusNodeIds?.length ? { focusNodeIds } : {}),
      ...(typeof obj.parentBlock === 'string' && obj.parentBlock.trim() ? { parentBlock: obj.parentBlock.trim().slice(0, 1024) } : {}),
      ...(typeof obj.flowId === 'number' && Number.isSafeInteger(obj.flowId) && obj.flowId >= 1 ? { flowId: obj.flowId } : {}),
      ...(Array.isArray(obj.candidateEdges) ? { candidateEdges: obj.candidateEdges.slice(0, 500) } : {}),
      ...(typeof obj.preset === 'string' && obj.preset.trim() ? { preset: obj.preset.trim().slice(0, 64) } : {}),
      ...(typeof obj.nodeBudget === 'number' && Number.isSafeInteger(obj.nodeBudget) && obj.nodeBudget >= 1 ? { nodeBudget: Math.min(50, obj.nodeBudget) } : {}),
      ...(typeof obj.edgeBudget === 'number' && Number.isSafeInteger(obj.edgeBudget) && obj.edgeBudget >= 1 ? { edgeBudget: Math.min(100, obj.edgeBudget) } : {}),
      ...(typeof obj.maxInferredRatio === 'number' && Number.isFinite(obj.maxInferredRatio) ? { maxInferredRatio: obj.maxInferredRatio } : {}),
      ...(typeof obj.allowHypothesis === 'boolean' ? { allowHypothesis: obj.allowHypothesis } : {})
    })
  })
  onTrusted('graph-pages:diagram-plan', async (pid: unknown, req: unknown) => {
    const cleanPid = assertGraphPageProjectId(pid)
    await rootOf(cleanPid)
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      throw new UserError('bad_param', 'Yêu cầu lập kế hoạch sơ đồ không hợp lệ.')
    }
    const obj = req as Record<string, unknown>
    if (obj.kind !== undefined && obj.kind !== null && (typeof obj.kind !== 'string' || !DIAGRAM_KINDS.has(obj.kind))) {
      throw new UserError('bad_param', 'Loại sơ đồ không hợp lệ.')
    }
    const hasLocalGraph = Array.isArray(obj.nodes) || Array.isArray(obj.edges)
    const engineApi = api()
    if (!hasLocalGraph && typeof engineApi.diagramPlan === 'function') {
      const intentOrQuestion =
        (typeof obj.intent === 'string' && obj.intent.trim()) ||
        (typeof obj.question === 'string' && obj.question.trim())
      if (!intentOrQuestion) {
        throw new UserError('bad_param', 'Thiếu ý định hoặc câu hỏi sơ đồ (@diagram.plan).')
      }
      const focusNodeIds = Array.isArray(obj.focusNodeIds)
        ? obj.focusNodeIds.filter((s): s is string => typeof s === 'string' && Boolean(s.trim())).slice(0, 200)
        : undefined
      return engineApi.diagramPlan(cleanPid, {
        ...(typeof obj.question === 'string' && obj.question.trim() ? { question: obj.question.trim().slice(0, 2000) } : {}),
        ...(typeof obj.intent === 'string' && obj.intent.trim() ? { intent: obj.intent.trim().slice(0, 2000) } : {}),
        ...(typeof obj.kind === 'string' ? { kind: obj.kind as DiagramKind } : {}),
        ...(focusNodeIds?.length ? { focusNodeIds } : {}),
        ...(typeof obj.parentBlock === 'string' && obj.parentBlock.trim() ? { parentBlock: obj.parentBlock.trim().slice(0, 1024) } : {}),
        ...(typeof obj.flowId === 'number' && Number.isSafeInteger(obj.flowId) && obj.flowId >= 1 ? { flowId: obj.flowId } : {}),
        ...(Array.isArray(obj.candidateEdges) ? { candidateEdges: obj.candidateEdges.slice(0, 500) } : {}),
        ...(typeof obj.nodeBudget === 'number' && Number.isSafeInteger(obj.nodeBudget) ? { nodeBudget: Math.min(50, Math.max(1, obj.nodeBudget)) } : {}),
        ...(typeof obj.edgeBudget === 'number' && Number.isSafeInteger(obj.edgeBudget) ? { edgeBudget: Math.min(100, Math.max(1, obj.edgeBudget)) } : {}),
        ...(typeof obj.allowHypothesis === 'boolean' ? { allowHypothesis: obj.allowHypothesis } : {}),
        ...(obj.lang === 'en' || obj.lang === 'vi' ? { lang: obj.lang } : {})
      })
    }
    return planDiagramFromIpc(ctx, cleanPid, req)
  })
  onTrusted('graph-pages:diagram-diff', async (pid: unknown, req: unknown) => {
    const cleanPid = assertGraphPageProjectId(pid)
    await rootOf(cleanPid)
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      throw new UserError('bad_param', 'Yêu cầu đối sánh sơ đồ không hợp lệ.')
    }
    const obj = req as Record<string, unknown>
    const engineApi = api()
    if (typeof obj.diagramSource === 'string') {
      const source = obj.diagramSource
      if (!source.trim() || source.length > 200_000) {
        throw new UserError('bad_param', 'Nội dung sơ đồ đối sánh không hợp lệ.')
      }
      let diagramFormat: DiagramInputFormat | undefined
      if (obj.diagramFormat !== undefined && obj.diagramFormat !== null) {
        if (typeof obj.diagramFormat !== 'string' || !DIAGRAM_FORMATS.has(obj.diagramFormat)) {
          throw new UserError('bad_param', 'Định dạng sơ đồ đối sánh không hợp lệ.')
        }
        diagramFormat = obj.diagramFormat as DiagramInputFormat
      }
      const scopeNodeIds = Array.isArray(obj.scopeNodeIds)
        ? obj.scopeNodeIds.filter((s): s is string => typeof s === 'string' && Boolean(s.trim())).slice(0, 500)
        : undefined
      const manualBindings =
        obj.manualBindings && typeof obj.manualBindings === 'object' && !Array.isArray(obj.manualBindings)
          ? Object.fromEntries(
              Object.entries(obj.manualBindings as Record<string, unknown>).filter(
                ([k, v]) => typeof k === 'string' && Boolean(k.trim()) && typeof v === 'string' && Boolean(v.trim())
              )
            )
          : undefined
      if (manualBindings && Object.keys(manualBindings).length > 0) {
        return diffDiagramFromIpc(ctx, cleanPid, {
          format: diagramFormat ?? 'mermaid',
          content: source,
          manualBindings
        })
      }
      if (typeof engineApi.diagramDiff === 'function') {
        return engineApi.diagramDiff(cleanPid, {
          diagramSource: source,
          ...(diagramFormat ? { diagramFormat } : {}),
          ...(scopeNodeIds?.length ? { scopeNodeIds } : {})
        })
      }
      return diffDiagramFromIpc(ctx, cleanPid, {
        format: diagramFormat ?? 'mermaid',
        content: source
      })
    }
    return diffDiagramFromIpc(ctx, cleanPid, req)
  })
  onTrusted('graph-pages:diagram-draft-save', async (pid: unknown, diagramIdOrReq: unknown, maybePatch?: unknown) => {
    const cleanPid = assertGraphPageProjectId(pid)
    const req =
      typeof diagramIdOrReq === 'string' && maybePatch && typeof maybePatch === 'object' && !Array.isArray(maybePatch)
        ? { patch: { ...(maybePatch as Record<string, unknown>), diagram_id: diagramIdOrReq } }
        : diagramIdOrReq
    const saved = await saveDirectEditDraftFromIpc(ctx, cleanPid, req)
    return { saved: true as const, updatedAt: saved.patch.updated_at }
  })
  onTrusted('graph-pages:diagram-draft-load', async (pid: unknown, diagramIdOrReq: unknown) => {
    const cleanPid = assertGraphPageProjectId(pid)
    const req = typeof diagramIdOrReq === 'string' ? { diagramId: diagramIdOrReq } : diagramIdOrReq
    const loaded = await loadDirectEditDraftFromIpc(ctx, cleanPid, req)
    return loaded ? loaded.patch : null
  })
  onTrusted('graph-pages:diagram-draft-clear', async (pid: unknown, diagramIdOrReq: unknown) => {
    const cleanPid = assertGraphPageProjectId(pid)
    const req = typeof diagramIdOrReq === 'string' ? { diagramId: diagramIdOrReq } : diagramIdOrReq
    try {
      const cleared = await clearDirectEditDraftFromIpc(ctx, cleanPid, req)
      return { cleared }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { cleared: false }
      throw err
    }
  })
  onTrusted('graph-pages:story', async (pid: unknown, opts?: unknown) => {
    const cleanPid = assertGraphPageProjectId(pid)
    await rootOf(cleanPid)
    if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
      throw new UserError('bad_param', 'Tuỳ chọn Story filmstrip không hợp lệ.')
    }
    const rec = (opts ?? {}) as Record<string, unknown>
    return api().archStory(cleanPid, {
      ...(typeof rec.parent === 'string' && rec.parent.trim() ? { parent: rec.parent.trim().slice(0, 1024) } : {}),
      ...(typeof rec.focus === 'string' && rec.focus.trim() ? { focus: rec.focus.trim().slice(0, 1024) } : {}),
      ...(rec.lang === 'en' || rec.lang === 'vi' ? { lang: rec.lang } : {})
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

const DIAGRAM_FORMATS: ReadonlySet<string> = new Set(['mermaid', 'drawio', 'excalidraw', 'svg'])
const DIAGRAM_KINDS: ReadonlySet<string> = new Set([
  'architecture',
  'sequence',
  'state',
  'erd',
  'investigation',
  'c4',
  'flowchart',
  'timeline',
  'story',
  'custom'
])

/**
 * Helper `@diagram.plan` chuẩn bị sẵn cho bước tích hợp `M3.1-int` (không đăng ký kênh thừa trước khi preload mở).
 */
export async function planDiagramFromIpc(
  ctx: Pick<IpcContext, 'rootOf'>,
  pid: string,
  req: unknown
): Promise<DiagramPlanSuggestion> {
  await ctx.rootOf(pid)
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    throw new UserError('bad_param', 'Yêu cầu lập kế hoạch sơ đồ không hợp lệ.')
  }
  const obj = req as Record<string, unknown>
  if (typeof obj.intent !== 'string' || !obj.intent.trim()) {
    throw new UserError('bad_param', 'Thiếu ý định sơ đồ (@diagram.plan).')
  }
  const kind = typeof obj.kind === 'string' && DIAGRAM_KINDS.has(obj.kind) ? (obj.kind as DiagramKind) : undefined
  if (obj.kind !== undefined && !kind) {
    throw new UserError('bad_param', 'Loại sơ đồ không hợp lệ.')
  }
  const nodes: DiagramPlanInput['nodes'] = Array.isArray(obj.nodes)
    ? obj.nodes
        .filter((n): n is Record<string, unknown> => Boolean(n) && typeof n === 'object' && !Array.isArray(n))
        .map((n) => ({
          id: typeof n.id === 'string' ? n.id : '',
          label: typeof n.label === 'string' ? n.label : '',
          kind: typeof n.kind === 'string' ? n.kind : undefined,
          source_node_id: typeof n.source_node_id === 'string' ? n.source_node_id : null,
          file: typeof n.file === 'string' ? n.file : null,
          line: typeof n.line === 'number' ? n.line : null,
          group_id: typeof n.group_id === 'string' ? n.group_id : null
        }))
    : []
  const edges: DiagramPlanInput['edges'] = Array.isArray(obj.edges)
    ? obj.edges
        .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object' && !Array.isArray(e))
        .map((e) => ({
          id: typeof e.id === 'string' ? e.id : undefined,
          from: typeof e.from === 'string' ? e.from : '',
          to: typeof e.to === 'string' ? e.to : '',
          label: typeof e.label === 'string' ? e.label : null,
          inferred: typeof e.inferred === 'boolean' ? e.inferred : undefined,
          has_evidence: typeof e.has_evidence === 'boolean' ? e.has_evidence : undefined,
          is_hypothesis: typeof e.is_hypothesis === 'boolean' ? e.is_hypothesis : undefined,
          source_file: typeof e.source_file === 'string' ? e.source_file : null,
          source_line: typeof e.source_line === 'number' ? e.source_line : null
        }))
    : []
  return planDiagramSuggestion({
    intent: obj.intent,
    ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
    ...(kind ? { kind } : {}),
    ...(typeof obj.hasOrder === 'boolean' ? { hasOrder: obj.hasOrder } : {}),
    ...(typeof obj.isBfsSet === 'boolean' ? { isBfsSet: obj.isBfsSet } : {}),
    ...(typeof obj.revision === 'string' ? { revision: obj.revision } : {}),
    ...(typeof obj.allowHypotheses === 'boolean' ? { allowHypotheses: obj.allowHypotheses } : {}),
    nodes,
    edges
  })
}

/** Helper đối sánh 4 định dạng (`Mermaid`, `draw.io`, `Excalidraw`, `SVG`) chuẩn bị sẵn cho `M3.1-int`. */
export async function diffDiagramFromIpc(
  ctx: Pick<IpcContext, 'rootOf'>,
  pid: string,
  req: unknown
): Promise<DiagramDiffResult> {
  await ctx.rootOf(pid)
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    throw new UserError('bad_param', 'Yêu cầu đối sánh sơ đồ không hợp lệ.')
  }
  const obj = req as Record<string, unknown>
  if (typeof obj.format !== 'string' || !DIAGRAM_FORMATS.has(obj.format) || typeof obj.content !== 'string') {
    throw new UserError('bad_param', 'Định dạng hoặc nội dung sơ đồ đối sánh không hợp lệ.')
  }
  const graphNodes: GraphDiffNodeRef[] = Array.isArray(obj.graphNodes)
    ? obj.graphNodes
        .filter((n): n is Record<string, unknown> => Boolean(n) && typeof n === 'object' && !Array.isArray(n))
        .map((n) => ({
          id: typeof n.id === 'string' ? n.id : '',
          label: typeof n.label === 'string' ? n.label : '',
          file: typeof n.file === 'string' ? n.file : null,
          line: typeof n.line === 'number' ? n.line : null
        }))
        .filter((n) => n.id.length > 0)
    : []
  const graphEdges: GraphDiffEdgeRef[] = Array.isArray(obj.graphEdges)
    ? obj.graphEdges
        .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object' && !Array.isArray(e))
        .map((e) => ({
          from: typeof e.from === 'string' ? e.from : '',
          to: typeof e.to === 'string' ? e.to : '',
          file: typeof e.file === 'string' ? e.file : null,
          line: typeof e.line === 'number' ? e.line : null
        }))
        .filter((e) => e.from.length > 0 && e.to.length > 0)
    : []
  const manualBindings =
    obj.manualBindings && typeof obj.manualBindings === 'object' && !Array.isArray(obj.manualBindings)
      ? Object.fromEntries(
          Object.entries(obj.manualBindings as Record<string, unknown>).filter(([, v]) => typeof v === 'string') as [
            string,
            string
          ][]
        )
      : undefined
  return compareDiagramWithGraph({
    format: obj.format as DiagramInputFormat,
    content: obj.content,
    revision: typeof obj.revision === 'string' ? obj.revision : null,
    graphNodes,
    graphEdges,
    ...(manualBindings ? { manualBindings } : {})
  })
}

export async function saveDirectEditDraftFromIpc(
  ctx: Pick<IpcContext, 'rootOf' | 'dataDir'>,
  pid: string,
  req: unknown
): Promise<SaveDirectEditResult> {
  await ctx.rootOf(pid)
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    throw new UserError('bad_param', 'Yêu cầu lưu bản nháp sơ đồ không hợp lệ.')
  }
  const obj = req as Record<string, unknown>
  const kind = typeof obj.kind === 'string' && DIAGRAM_KINDS.has(obj.kind) ? (obj.kind as DiagramKind) : undefined
  return saveDirectEditDraft({
    dataDir: ctx.dataDir,
    projectId: pid,
    sessionId: typeof obj.sessionId === 'string' ? obj.sessionId : undefined,
    patch: obj.patch ?? obj,
    ...(kind ? { kind } : {})
  })
}

export async function loadDirectEditDraftFromIpc(
  ctx: Pick<IpcContext, 'rootOf' | 'dataDir'>,
  pid: string,
  req: unknown
): Promise<LoadDirectEditResult | null> {
  await ctx.rootOf(pid)
  if (!req || typeof req !== 'object' || Array.isArray(req) || typeof (req as Record<string, unknown>).diagramId !== 'string') {
    throw new UserError('bad_param', 'Yêu cầu đọc bản nháp sơ đồ không hợp lệ.')
  }
  const obj = req as Record<string, unknown>
  const kind = typeof obj.kind === 'string' && DIAGRAM_KINDS.has(obj.kind) ? (obj.kind as DiagramKind) : undefined
  return loadDirectEditDraft({
    dataDir: ctx.dataDir,
    projectId: pid,
    sessionId: typeof obj.sessionId === 'string' ? obj.sessionId : undefined,
    diagramId: obj.diagramId as string,
    ...(kind ? { kind } : {})
  })
}

export async function clearDirectEditDraftFromIpc(
  ctx: Pick<IpcContext, 'rootOf' | 'dataDir'>,
  pid: string,
  req: unknown
): Promise<boolean> {
  await ctx.rootOf(pid)
  if (!req || typeof req !== 'object' || Array.isArray(req) || typeof (req as Record<string, unknown>).diagramId !== 'string') {
    throw new UserError('bad_param', 'Yêu cầu xoá bản nháp sơ đồ không hợp lệ.')
  }
  const obj = req as Record<string, unknown>
  return clearDirectEditDraft({
    dataDir: ctx.dataDir,
    projectId: pid,
    sessionId: typeof obj.sessionId === 'string' ? obj.sessionId : undefined,
    diagramId: obj.diagramId as string
  })
}
