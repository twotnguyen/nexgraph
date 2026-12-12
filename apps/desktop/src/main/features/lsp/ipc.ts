import type { WebContents } from 'electron'
import type { LspCallHierarchyItem, LspDiagnostic, LspRange } from '@nexgraph/contracts/api'
import type { VerifyLspDiagnostic } from '@nexgraph/contracts/graph-types'
import { FsError } from '../../platform/project-fs'
import { LspManager } from './manager'
import { type IpcContext, ownerIdOf, sendOwned } from '../../platform/ipc-context'

type WindowLsp = {
  owner: WebContents
  manager: LspManager
  projects: Map<string, string>
}

/** Mỗi cửa sổ có một LspManager và bảng ánh xạ dự án riêng theo `webContents.id`, tránh lẫn diagnostics và xung đột buffer. */
const lspByWindow = new Map<number, WindowLsp>()

/** Dừng mọi language server thuộc MỘT cửa sổ khi reload/crash/đóng cửa sổ. */
export const stopLanguageServersOwnedBy = (owner: WebContents): void => {
  const key = ownerIdOf(owner)
  const entry = lspByWindow.get(key)
  if (!entry) return
  lspByWindow.delete(key)
  entry.manager.stopAll()
  entry.projects.clear()
}

const MAX_VERIFY_LSP_DIAGNOSTICS = 500

/** Đổi mã mức nghiêm trọng chuẩn LSP (1..4) sang nhãn thống nhất của Verification tầng 2. */
export function lspSeverityName(severity?: number): VerifyLspDiagnostic['severity'] {
  if (severity === 1) return 'error'
  if (severity === 2) return 'warning'
  if (severity === 3) return 'info'
  if (severity === 4) return 'hint'
  return 'warning'
}

function toVerifyDiagnostic(file: string, diag: LspDiagnostic): VerifyLspDiagnostic {
  const startLine = Math.max(1, (diag.range?.start?.line ?? 0) + 1)
  const startCol = Math.max(1, (diag.range?.start?.character ?? 0) + 1)
  const endLine = Math.max(startLine, (diag.range?.end?.line ?? 0) + 1)
  return {
    file,
    line: startLine,
    column: startCol,
    end_line: endLine,
    severity: lspSeverityName(diag.severity),
    message: diag.message,
    ...(diag.source ? { source: diag.source } : {}),
    ...(diag.code !== undefined ? { code: diag.code } : {})
  }
}

/**
 * Thu thập chẩn đoán LSP hiện có của một dự án từ language server đang chạy trong Desktop
 * để đẩy lên tầng 2 của Deterministic Verification (`POST /v1/projects/{id}/verify`).
 * Ưu tiên cửa sổ gọi lệnh; nếu cửa sổ đó chưa khởi tạo LSP thì tổng hợp từ các cửa sổ đang mở cùng dự án.
 */
export function collectProjectLspDiagnostics(projectId: string, owner?: WebContents): VerifyLspDiagnostic[] {
  const entries: WindowLsp[] = []
  if (owner) {
    const own = lspByWindow.get(ownerIdOf(owner))
    if (own?.projects.has(projectId)) entries.push(own)
  }
  if (entries.length === 0) {
    for (const entry of lspByWindow.values()) {
      if (entry.projects.has(projectId)) entries.push(entry)
    }
  }
  const out: VerifyLspDiagnostic[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const root = entry.projects.get(projectId)
    if (!root) continue
    for (const { file, diagnostics } of entry.manager.getDiagnostics(root)) {
      for (const diag of diagnostics) {
        const mapped = toVerifyDiagnostic(file, diag)
        const key = `${mapped.file}:${mapped.line}:${mapped.column ?? 0}:${mapped.severity}:${mapped.message}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push(mapped)
        if (out.length >= MAX_VERIFY_LSP_DIAGNOSTICS) return out
      }
    }
  }
  return out
}

/** Dừng mọi language server khi thoát app. */
export const stopLanguageServers = (): void => {
  for (const entry of lspByWindow.values()) {
    entry.manager.stopAll()
    entry.projects.clear()
  }
  lspByWindow.clear()
}

/** Language server cho editor: tệp phải nằm trong dự án (resolveInside), dòng/cột từ Monaco (tính từ 1) đổi sang LSP (từ 0). */
export function registerLspIpc(ctx: IpcContext): void {
  const { onFrom, rootOf } = ctx
  stopLanguageServers()
  const entryFor = (owner: WebContents): WindowLsp => {
    const key = ownerIdOf(owner)
    const existing = lspByWindow.get(key)
    if (existing) {
      existing.owner = owner
      return existing
    }
    const manager = new LspManager()
    const projects = new Map<string, string>()
    const created: WindowLsp = { owner, manager, projects }
    manager.onDiagnostics = (root, file, diagnostics) => {
      for (const [pid, projectRootPath] of projects) {
        if (projectRootPath === root) sendOwned(created.owner, 'lsp:diagnostics', { projectId: pid, file, diagnostics })
      }
    }
    lspByWindow.set(key, created)
    return created
  }
  const stopProjectInEntry = (entry: WindowLsp, pid: string): void => {
    const root = entry.projects.get(pid)
    if (root) entry.manager.stop(root)
    entry.projects.delete(pid)
  }
  const stopProjectAll = (pid: string): void => {
    for (const entry of lspByWindow.values()) stopProjectInEntry(entry, pid)
  }
  ctx.onProjectRemove(stopProjectAll)
  ctx.onProjectLeave((pid, owner) => {
    if (!owner) {
      stopProjectAll(pid)
      return
    }
    const entry = lspByWindow.get(ownerIdOf(owner))
    if (entry) stopProjectInEntry(entry, pid)
  })
  const lspFor = async (owner: WebContents, pid: string): Promise<{ manager: LspManager; root: string }> => {
    const entry = entryFor(owner)
    const root = await rootOf(pid)
    const expected = entry.projects.get(pid)
    if (expected && expected !== root) {
      entry.manager.stop(expected)
      entry.projects.delete(pid)
    }
    entry.projects.set(pid, root)
    return { manager: entry.manager, root }
  }
  const lspArgs = (text: unknown, line: unknown, column: unknown): [string, number, number] => {
    if (typeof text !== 'string' || !Number.isInteger(line) || !Number.isInteger(column) ||
      Number(line) < 1 || Number(column) < 1) throw new FsError('bad_param', 'Tham số language server không hợp lệ')
    return [text, Number(line) - 1, Number(column) - 1]
  }
  const lspPos = (text: unknown, line: unknown, column: unknown): [number, number] => {
    const [, lineIndex, character] = lspArgs(text, line, column)
    return [lineIndex, character]
  }
  const lspRequest = <A extends unknown[], R>(method: (manager: LspManager, root: string, ...args: A) => Promise<R>) =>
    async (owner: WebContents, pid: string, ...args: A): Promise<R> => {
      const { manager, root } = await lspFor(owner, pid)
      return method(manager, root, ...args)
    }
  onFrom('lsp:definition', lspRequest((manager, root, file: string, text: string, line: number, column: number) =>
    manager.definition(root, file, text, ...lspPos(text, line, column))))
  onFrom('lsp:declaration', lspRequest((manager, root, file: string, text: string, line: number, column: number) =>
    manager.declaration(root, file, text, ...lspPos(text, line, column))))
  onFrom('lsp:type-definition', lspRequest((manager, root, file: string, text: string, line: number, column: number) =>
    manager.typeDefinition(root, file, text, ...lspPos(text, line, column))))
  onFrom('lsp:completion', lspRequest((manager, root, file: string, text: string, line: number, column: number) =>
    manager.completion(root, file, text, ...lspPos(text, line, column))))
  onFrom('lsp:hover', lspRequest((manager, root, file: string, text: string, line: number, column: number) =>
    manager.hover(root, file, text, ...lspPos(text, line, column))))
  onFrom('lsp:references', lspRequest((manager, root, file: string, text: string, line: number, column: number) =>
    manager.references(root, file, text, ...lspPos(text, line, column))))
  onFrom('lsp:implementation', lspRequest((manager, root, file: string, text: string, line: number, column: number) =>
    manager.implementation(root, file, text, ...lspPos(text, line, column))))
  onFrom('lsp:rename', lspRequest((manager, root, file: string, text: string, line: number, column: number, newName: string) => {
    if (typeof newName !== 'string' || !newName) throw new FsError('bad_param', 'Tên mới không hợp lệ')
    return manager.rename(root, file, text, ...lspPos(text, line, column), newName)
  }))
  onFrom('lsp:format', lspRequest((manager, root, file: string, text: string, options: { tabSize: number; insertSpaces: boolean }) => {
    if (!options || !Number.isInteger(options.tabSize) || options.tabSize < 1 || options.tabSize > 16 || typeof options.insertSpaces !== 'boolean')
      throw new FsError('bad_param', 'Tuỳ chọn định dạng không hợp lệ')
    return manager.format(root, file, text, options)
  }))
  onFrom('lsp:document-symbols', lspRequest((manager, root, file: string, text: string) => manager.documentSymbols(root, file, lspArgs(text, 1, 1)[0])))
  onFrom('lsp:call-hierarchy-prepare', lspRequest((manager, root, file: string, text: string, line: number, column: number) =>
    manager.callHierarchyPrepare(root, file, text, ...lspPos(text, line, column))))
  onFrom('lsp:call-hierarchy-incoming', lspRequest((manager, root, file: string, text: string, line: number, column: number, item: LspCallHierarchyItem) =>
    manager.callHierarchyIncoming(root, file, text, ...lspPos(text, line, column), item)))
  onFrom('lsp:call-hierarchy-outgoing', lspRequest((manager, root, file: string, text: string, line: number, column: number, item: LspCallHierarchyItem) =>
    manager.callHierarchyOutgoing(root, file, text, ...lspPos(text, line, column), item)))
  onFrom('lsp:workspace-symbols', lspRequest((manager, root, query: string) => {
    if (typeof query !== 'string') throw new FsError('bad_param', 'Truy vấn không hợp lệ')
    return manager.workspaceSymbols(root, query)
  }))
  onFrom('lsp:signature-help', lspRequest((manager, root, file: string, text: string, line: number, column: number) =>
    manager.signatureHelp(root, file, text, ...lspPos(text, line, column))))
  onFrom('lsp:code-actions', lspRequest((manager, root, file: string, text: string, range: LspRange) => {
    if (!range || typeof range !== 'object') throw new FsError('bad_param', 'Phạm vi không hợp lệ')
    return manager.codeActions(root, file, text, range)
  }))
  onFrom('lsp:close', lspRequest((manager, root, file: string) => { manager.close(root, file); return Promise.resolve() }))
  onFrom('lsp:open', lspRequest((manager, root, file: string, text: string) => manager.open(root, file, lspArgs(text, 1, 1)[0])))
}
