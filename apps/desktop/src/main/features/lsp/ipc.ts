import type { WebContents } from 'electron'
import type { LspCallHierarchyItem, LspDiagnostic, LspRange } from '@nexgraph/contracts/api'
import type { VerifyLspDiagnostic } from '@nexgraph/contracts/graph-types'
import type {
  AstRuleDefinition,
  AstRuleScanResult,
  DiagnosticOrigin,
  DiagnosticSeverity,
  UnifiedDiagnosticsResult
} from '@nexgraph/contracts/m3-analysis'
import { FsError, resolveInside } from '../../platform/project-fs'
import { LspManager } from './manager'
import {
  ALL_DIAGNOSTIC_ORIGINS,
  lspDiagnosticsToEntries,
  mergeMultiSourceDiagnostics,
  parseSarifToEntries,
  type RawDiagnosticEntry
} from './diagnostics'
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
const VALID_DIAGNOSTIC_ORIGINS = new Set<DiagnosticOrigin>(ALL_DIAGNOSTIC_ORIGINS)
const VALID_DIAGNOSTIC_SEVERITIES = new Set<DiagnosticSeverity>(['error', 'warning', 'info', 'hint'])

function assertLspProjectId(pid: unknown): string {
  if (
    typeof pid !== 'string' ||
    !pid.trim() ||
    pid.length > 128 ||
    pid.includes('/') ||
    pid.includes('\\') ||
    pid.includes('..') ||
    pid.includes('\0')
  ) {
    throw new FsError('bad_param', 'Mã dự án không hợp lệ')
  }
  return pid
}

function collectRawProjectLspByFile(
  projectId: string,
  owner?: WebContents
): Array<{ file: string; diagnostics: LspDiagnostic[] }> {
  const entries = owner
    ? (() => {
        const owned = lspByWindow.get(ownerIdOf(owner))
        return owned ? [owned] : []
      })()
    : [...lspByWindow.values()]
  const out: Array<{ file: string; diagnostics: LspDiagnostic[] }> = []
  for (const entry of entries) {
    const root = entry.projects.get(projectId)
    if (!root) continue
    for (const { file, diagnostics } of entry.manager.getDiagnostics(root)) {
      out.push({ file, diagnostics })
    }
  }
  return out
}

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
  const { onFrom, rootOf, api } = ctx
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
  onFrom('lsp:unified-diagnostics', async (owner, pid: unknown, rawOpts?: unknown): Promise<UnifiedDiagnosticsResult> => {
    const projectId = assertLspProjectId(pid)
    const root = await rootOf(projectId)
    if (rawOpts !== undefined && rawOpts !== null && (typeof rawOpts !== 'object' || Array.isArray(rawOpts))) {
      throw new FsError('bad_param', 'Tuỳ chọn chẩn đoán hợp nhất không hợp lệ')
    }
    const opts = (rawOpts ?? {}) as Record<string, unknown>
    let scope: string | undefined
    if (opts.scope !== undefined && opts.scope !== null) {
      if (typeof opts.scope !== 'string' || !opts.scope.trim() || opts.scope.includes('\0') || opts.scope.length > 128) {
        throw new FsError('bad_param', 'Phạm vi chẩn đoán không hợp lệ')
      }
      scope = opts.scope.trim()
    }
    let sources: DiagnosticOrigin[] | undefined
    if (opts.sources !== undefined && opts.sources !== null) {
      if (!Array.isArray(opts.sources) || opts.sources.length > ALL_DIAGNOSTIC_ORIGINS.length) {
        throw new FsError('bad_param', 'Danh sách nguồn chẩn đoán không hợp lệ')
      }
      sources = opts.sources.map((s) => {
        if (typeof s !== 'string' || !VALID_DIAGNOSTIC_ORIGINS.has(s as DiagnosticOrigin)) {
          throw new FsError('bad_param', 'Nguồn chẩn đoán không hợp lệ')
        }
        return s as DiagnosticOrigin
      })
    }
    let severities: DiagnosticSeverity[] | undefined
    if (opts.severities !== undefined && opts.severities !== null) {
      if (!Array.isArray(opts.severities) || opts.severities.length > 4) {
        throw new FsError('bad_param', 'Danh sách mức nghiêm trọng không hợp lệ')
      }
      severities = opts.severities.map((s) => {
        if (typeof s !== 'string' || !VALID_DIAGNOSTIC_SEVERITIES.has(s as DiagnosticSeverity)) {
          throw new FsError('bad_param', 'Mức nghiêm trọng chẩn đoán không hợp lệ')
        }
        return s as DiagnosticSeverity
      })
    }
    let file: string | undefined
    if (opts.file !== undefined && opts.file !== null) {
      if (typeof opts.file !== 'string' || !opts.file.trim() || opts.file.includes('\0') || opts.file.length > 2048) {
        throw new FsError('bad_param', 'Đường dẫn tệp chẩn đoán không hợp lệ')
      }
      resolveInside(root, opts.file)
      file = opts.file.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    }
    let sarifReports: unknown[] | undefined
    if (opts.sarifReports !== undefined && opts.sarifReports !== null) {
      if (!Array.isArray(opts.sarifReports) || opts.sarifReports.length > 20) {
        throw new FsError('bad_param', 'Danh sách báo cáo SARIF không hợp lệ')
      }
      sarifReports = opts.sarifReports
    }
    let astRules: AstRuleDefinition[] | undefined
    if (opts.astRules !== undefined && opts.astRules !== null) {
      if (!Array.isArray(opts.astRules) || opts.astRules.length > 200) {
        throw new FsError('bad_param', 'Danh sách AST rules không hợp lệ')
      }
      astRules = opts.astRules as AstRuleDefinition[]
    }
    let workingTreeRevision: string | undefined
    if (opts.workingTreeRevision !== undefined && opts.workingTreeRevision !== null) {
      if (typeof opts.workingTreeRevision !== 'string' || opts.workingTreeRevision.includes('\0') || opts.workingTreeRevision.length > 128) {
        throw new FsError('bad_param', 'workingTreeRevision không hợp lệ')
      }
      workingTreeRevision = opts.workingTreeRevision.trim() || undefined
    }
    let limit: number | undefined
    if (opts.limit !== undefined && opts.limit !== null) {
      if (typeof opts.limit !== 'number' || !Number.isSafeInteger(opts.limit) || opts.limit < 1 || opts.limit > 5000) {
        throw new FsError('bad_param', 'limit chẩn đoán không hợp lệ')
      }
      limit = opts.limit
    }
    const includeAstRules = typeof opts.includeAstRules === 'boolean' ? opts.includeAstRules : undefined
    const includeParser = typeof opts.includeParser === 'boolean' ? opts.includeParser : undefined
    const includeScip = typeof opts.includeScip === 'boolean' ? opts.includeScip : undefined
    const includeStale = typeof opts.includeStale === 'boolean' ? opts.includeStale : undefined

    const lspDiagnostics = collectProjectLspDiagnostics(projectId, owner)
    const rawLspByFile = collectRawProjectLspByFile(projectId, owner)
    const localEntries: RawDiagnosticEntry[] = [
      ...lspDiagnosticsToEntries(root, rawLspByFile, workingTreeRevision ?? null),
      ...(sarifReports ?? []).flatMap((rep) => parseSarifToEntries(rep, root, { revision: workingTreeRevision ?? null }))
    ]

    const engineApi = api()
    let engineResult: UnifiedDiagnosticsResult | null = null
    if (typeof engineApi.queryDiagnostics === 'function') {
      try {
        engineResult = await engineApi.queryDiagnostics(projectId, {
          ...(scope ? { scope } : {}),
          ...(sources ? { sources } : {}),
          ...(severities ? { severities } : {}),
          ...(file ? { file } : {}),
          ...(lspDiagnostics.length ? { lspDiagnostics } : {}),
          ...(sarifReports ? { sarifReports } : {}),
          ...(astRules ? { astRules } : {}),
          ...(includeAstRules !== undefined ? { includeAstRules } : {}),
          ...(includeParser !== undefined ? { includeParser } : {}),
          ...(includeScip !== undefined ? { includeScip } : {}),
          ...(workingTreeRevision ? { workingTreeRevision } : {}),
          ...(includeStale !== undefined ? { includeStale } : {}),
          ...(limit !== undefined ? { limit } : {})
        })
      } catch (err) {
        const status = (err as { status?: number } | null)?.status
        if (status && status >= 400 && status < 500) throw err
      }
    }

    const combinedEntries: RawDiagnosticEntry[] = [...localEntries]
    if (engineResult?.items) {
      for (const item of engineResult.items) {
        for (const ev of item.source_evidences ?? []) {
          combinedEntries.push({
            origin: ev.origin,
            file: item.file,
            range: item.range,
            severity: ev.severity ?? item.severity,
            rule_id: ev.rule_id ?? item.rule_id,
            code: ev.code,
            message: ev.message || item.message,
            revision: ev.revision ?? null,
            stale: ev.stale ?? item.stale,
            enclosing_symbol: item.enclosing_symbol,
            raw_uri: ev.raw_uri
          })
        }
      }
    }
    const filteredEntries = combinedEntries.filter((entry) => {
      if (file && entry.file !== file) return false
      if (severities) {
        const sev: DiagnosticSeverity =
          entry.severity === 'error' || entry.severity === 'warning' || entry.severity === 'info' || entry.severity === 'hint'
            ? entry.severity
            : entry.severity === 1
              ? 'error'
              : entry.severity === 3
                ? 'info'
                : entry.severity === 4
                  ? 'hint'
                  : 'warning'
        if (!severities.includes(sev)) return false
      }
      return true
    })
    return mergeMultiSourceDiagnostics(filteredEntries, {
      projectRoot: root,
      scope: engineResult?.scope ?? scope ?? 'project',
      currentRevision: engineResult?.revision ?? workingTreeRevision ?? null,
      sources,
      includeStale,
      maxItems: limit,
      adapterLimitations: engineResult?.adapter_limitations ?? []
    })
  })
  onFrom('lsp:evaluate-rules', async (_owner, pid: unknown, rawOpts: unknown): Promise<AstRuleScanResult> => {
    const projectId = assertLspProjectId(pid)
    const root = await rootOf(projectId)
    if (!rawOpts || typeof rawOpts !== 'object' || Array.isArray(rawOpts)) {
      throw new FsError('bad_param', 'Thiếu cấu hình đánh giá AST rules')
    }
    const opts = rawOpts as Record<string, unknown>
    if (!Array.isArray(opts.rules) || opts.rules.length === 0 || opts.rules.length > 200) {
      throw new FsError('bad_param', 'Danh sách AST rules không hợp lệ')
    }
    let files: string[] | undefined
    if (opts.files !== undefined && opts.files !== null) {
      if (!Array.isArray(opts.files) || opts.files.length > 500) {
        throw new FsError('bad_param', 'Danh sách tệp đánh giá rules không hợp lệ')
      }
      files = opts.files.map((f) => {
        if (typeof f !== 'string' || !f.trim() || f.includes('\0') || f.length > 2048) {
          throw new FsError('bad_param', 'Đường dẫn tệp đánh giá rules không hợp lệ')
        }
        resolveInside(root, f)
        return f.trim()
      })
    }
    let textOverrides: Record<string, string> | undefined
    if (opts.textOverrides !== undefined && opts.textOverrides !== null) {
      if (typeof opts.textOverrides !== 'object' || Array.isArray(opts.textOverrides)) {
        throw new FsError('bad_param', 'textOverrides không hợp lệ')
      }
      const entries = Object.entries(opts.textOverrides as Record<string, unknown>)
      if (entries.length > 100) throw new FsError('bad_param', 'Quá nhiều textOverrides')
      textOverrides = {}
      for (const [relPath, text] of entries) {
        if (!relPath.trim() || relPath.includes('\0') || typeof text !== 'string' || text.includes('\0') || text.length > 512_000) {
          throw new FsError('bad_param', 'textOverride không hợp lệ')
        }
        resolveInside(root, relPath)
        textOverrides[relPath.trim()] = text
      }
    }
    let lang: string | undefined
    if (opts.lang !== undefined && opts.lang !== null) {
      if (typeof opts.lang !== 'string' || opts.lang.includes('\0') || opts.lang.length > 64) {
        throw new FsError('bad_param', 'Ngôn ngữ đánh giá rules không hợp lệ')
      }
      lang = opts.lang.trim() || undefined
    }
    let category: string | undefined
    if (opts.category !== undefined && opts.category !== null) {
      if (typeof opts.category !== 'string' || opts.category.includes('\0') || opts.category.length > 64) {
        throw new FsError('bad_param', 'Nhóm rules không hợp lệ')
      }
      category = opts.category.trim() || undefined
    }
    let limit: number | undefined
    if (opts.limit !== undefined && opts.limit !== null) {
      if (typeof opts.limit !== 'number' || !Number.isSafeInteger(opts.limit) || opts.limit < 1 || opts.limit > 2000) {
        throw new FsError('bad_param', 'limit đánh giá rules không hợp lệ')
      }
      limit = opts.limit
    }
    const runTests = typeof opts.runTests === 'boolean' ? opts.runTests : undefined
    return api().evaluateDiagnosticRules(projectId, {
      rules: opts.rules,
      ...(files ? { files } : {}),
      ...(lang ? { lang } : {}),
      ...(category ? { category } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(runTests !== undefined ? { runTests } : {}),
      ...(textOverrides ? { textOverrides } : {})
    })
  })
}
