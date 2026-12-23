import { app, dialog } from 'electron'
import type {
  AnswerRating, ArchDeltaOptions, AskOptions, AstSearchOptions, CloneOptions, ExplainOptions, FlowQuery, MemoryAddOptions, MemoryKind,
  MemoryPatch, MemoryQuery, MemoryStatus, NeighborQuery, PathsOptions, PrFilterOptions, SourceAddOptions, TopoOrderDirection,
  VerifyOptions
} from '@nexgraph/contracts/graph-types'
import { EngineApiError } from '../../platform/engine/api'
import type { IpcContext } from '../../platform/ipc-context'
import { collectProjectLspDiagnostics } from '../lsp/ipc'

const MEMORY_STATUSES = new Set<MemoryStatus>(['hieu_luc', 'can_ra_lai', 'het_hieu_luc'])
const MAX_VERIFY_FILES = 500

function sanitizeArchDeltaOpts(opts?: ArchDeltaOptions): ArchDeltaOptions | undefined {
  if (!opts || typeof opts !== 'object') return undefined
  const out: ArchDeltaOptions = {}
  if (typeof opts.base === 'string' && opts.base.trim()) out.base = opts.base.trim().slice(0, 256)
  if (typeof opts.head === 'string' && opts.head.trim()) out.head = opts.head.trim().slice(0, 256)
  return Object.keys(out).length ? out : undefined
}

function sanitizeTopoOrder(order: unknown, limit: unknown): { order: TopoOrderDirection; limit: number } {
  if (order !== 'execution' && order !== 'build') {
    throw new EngineApiError(400, 'bad_param', 'Thứ tự đọc phải là execution hoặc build')
  }
  const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : 200
  return { order, limit: Math.min(2000, Math.max(1, n)) }
}

function sanitizeAstSearch(pattern: unknown, opts?: AstSearchOptions): { pattern: string; lang?: string; limit: number; timeoutS: number } {
  if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 2000) {
    throw new EngineApiError(400, 'bad_param', 'Mẫu AST không hợp lệ')
  }
  const o = opts && typeof opts === 'object' ? opts : undefined
  let lang: string | undefined
  if (o?.lang !== undefined && o?.lang !== null) {
    if (typeof o.lang !== 'string' || o.lang.trim().length > 32) {
      throw new EngineApiError(400, 'bad_param', 'Ngôn ngữ tìm AST không hợp lệ')
    }
    lang = o.lang.trim() || undefined
  }
  const limitRaw = typeof o?.limit === 'number' && Number.isFinite(o.limit) ? Math.floor(o.limit) : 200
  const timeoutRaw = typeof o?.timeoutS === 'number' && Number.isFinite(o.timeoutS) ? o.timeoutS : 5
  return {
    pattern: pattern.trim(),
    lang,
    limit: Math.min(1000, Math.max(1, limitRaw)),
    timeoutS: Math.min(30, Math.max(0, timeoutRaw))
  }
}

function sanitizeMemoryAddOpts(opts?: MemoryAddOptions): MemoryAddOptions | undefined {
  if (!opts || typeof opts !== 'object') return undefined
  if (opts.supersedesId === undefined || opts.supersedesId === null) return undefined
  if (!Number.isSafeInteger(opts.supersedesId) || opts.supersedesId < 1) {
    throw new EngineApiError(400, 'bad_param', 'ID ghi nhớ thay thế không hợp lệ')
  }
  return { supersedesId: opts.supersedesId }
}

function sanitizeMemoryPatch(patch: MemoryPatch): MemoryPatch {
  if (!patch || typeof patch !== 'object') {
    throw new EngineApiError(400, 'bad_param', 'Dữ liệu cập nhật ghi nhớ không hợp lệ')
  }
  const out: MemoryPatch = {}
  if (patch.text !== undefined) {
    if (typeof patch.text !== 'string') throw new EngineApiError(400, 'bad_param', 'Nội dung ghi nhớ không hợp lệ')
    out.text = patch.text
  }
  if (patch.trang_thai !== undefined) {
    if (!MEMORY_STATUSES.has(patch.trang_thai)) throw new EngineApiError(400, 'bad_param', 'Trạng thái ghi nhớ không hợp lệ')
    out.trang_thai = patch.trang_thai
  }
  if (patch.confirm !== undefined) {
    if (typeof patch.confirm !== 'boolean') throw new EngineApiError(400, 'bad_param', 'Cờ xác nhận không hợp lệ')
    out.confirm = patch.confirm
  }
  return out
}

function sanitizeVerifyFiles(files: unknown): string[] | undefined {
  if (files === undefined) return undefined
  if (!Array.isArray(files) || files.length > MAX_VERIFY_FILES) {
    throw new EngineApiError(400, 'bad_param', 'Danh sách tệp cần kiểm chứng không hợp lệ')
  }
  const out: string[] = []
  for (const item of files) {
    if (typeof item !== 'string' || !item.trim() || item.includes('\0') || item.length > 2048) {
      throw new EngineApiError(400, 'bad_param', 'Đường dẫn tệp cần kiểm chứng không hợp lệ')
    }
    out.push(item)
  }
  return out
}

/** Truy vấn đồ thị qua engine, cùng nguồn ngoài (W6), bộ nhớ làm việc (W10), graph chung (W8), pull request (W7) và Verification 4 lớp (2D). */
export function registerGraphIpc(ctx: IpcContext): void {
  const { on, onFrom, onTrusted, api, getWindow } = ctx
  on('graph:stats', (pid: string) => api().stats(pid))
  on('graph:neighbors', (pid: string, q: NeighborQuery) => api().neighbors(pid, q))
  on('graph:node', (pid: string, id: string) => api().getNode(pid, id))
  on('graph:code', (pid: string, file: string, start?: number, end?: number) => api().code(pid, file, start, end))
  on('graph:search', (pid: string, q: string, opts?: { kinds?: string[]; limit?: number }) => api().search(pid, q, opts))
  on('graph:architecture', (pid: string, parent?: string) => api().architecture(pid, parent))
  on('graph:arch-evidence', (pid: string, from: string, to: string, limit?: number) => api().archEvidence(pid, from, to, limit))
  on('graph:arch-pattern', (pid: string, lang?: 'vi' | 'en') => api().archPattern(pid, lang))
  on('arch:delta', (pid: string, opts?: ArchDeltaOptions) => api().archDelta(pid, sanitizeArchDeltaOpts(opts)))
  onTrusted('arch:pattern-compare', (pid: string, lang?: unknown) => {
    const safeLang: 'vi' | 'en' = lang === 'en' ? 'en' : 'vi'
    return api().getPatternCompare(pid, safeLang)
  })
  on('engine:tools', () => api().tools())
  on('graph:report', (pid: string, lang?: 'vi' | 'en') => api().report(pid, lang))
  on('report:health', (pid: string) => api().reportHealth(pid))
  on('report:dead-code', (pid: string) => api().reportDeadCode(pid))
  onFrom('verify:run', async (owner, pid: string, opts?: VerifyOptions) => {
    const files = sanitizeVerifyFiles(opts?.files)
    const lspDiagnostics = collectProjectLspDiagnostics(pid, owner)
    return api().verify(pid, {
      ...(files ? { files } : {}),
      lsp_diagnostics: lspDiagnostics,
      ...(typeof opts?.includeHttp === 'boolean' ? { include_http: opts.includeHttp } : {})
    })
  })
  on('graph:explain', (pid: string, nodeId: string, opts?: ExplainOptions) => api().explain(pid, nodeId, opts))
  on('graph:section', (pid: string, nodeId: string) => api().section(pid, nodeId))
  on('graph:paths', (pid: string, ids: string[], o?: PathsOptions) => api().paths(pid, ids, o))
  on('graph:impact-of', (pid: string, nodeId: string) => api().impactOf(pid, nodeId))
  on('graph:tests-for', (pid: string, nodeId: string) => {
    if (typeof pid !== 'string' || !pid.trim() || typeof nodeId !== 'string' || !nodeId.trim()) {
      throw new EngineApiError(400, 'bad_param', 'Thiếu mã dự án hoặc mã nút')
    }
    return api().testsFor(pid, nodeId)
  })
  on('graph:ask', (pid: string, q: string, o?: AskOptions) => api().ask(pid, q, o))
  on('graph:recluster', (pid: string) => api().recluster(pid))
  on('graph:flows', (pid: string, opts?: FlowQuery) => api().flows(pid, opts))
  on('graph:flow', (pid: string, flowId: number) => api().flow(pid, flowId))
  on('graph:tour', (pid: string, lang?: 'vi' | 'en') => api().tour(pid, lang))
  on('graph:locate', (pid: string, file: string, line: number) => api().locate(pid, file, line))
  on('graph:context', (pid: string, q: string, budget?: number) => api().context(pid, q, budget))
  on('graph:map', (pid: string, o?: { parent?: string; detail?: number }) => api().map(pid, o))
  on('graph:cycles', (pid: string, limit?: number) => api().cycles(pid, limit))
  on('graph:topo-order', (pid: string, order: TopoOrderDirection, limit?: number) => {
    const t = sanitizeTopoOrder(order, limit)
    return api().topoOrder(pid, t.order, t.limit)
  })
  on('graph:ast-search', (pid: string, pattern: unknown, opts?: AstSearchOptions) => {
    const t = sanitizeAstSearch(pattern, opts)
    return api().astSearch(pid, t.pattern, { lang: t.lang, limit: t.limit, timeoutS: t.timeoutS })
  })

  // Nguồn ngoài thư mục (W6): engine kiểm URL (chỉ GitHub/GitLab khi clone; guard SSRF khi tải).
  on('sources:clone', async (url: string, opts?: CloneOptions) => ({ jobId: (await api().cloneProject(url, opts)).job_id }))
  on('sources:list', (pid: string) => api().listSources(pid))
  on('sources:add', async (pid: string, url: string, opts?: SourceAddOptions) => ({ jobId: (await api().addSource(pid, url, opts)).job_id }))
  on('sources:remove', (pid: string, name: string) => api().removeSource(pid, name))

  // Bộ nhớ làm việc (W10 / W2.1 bi-temporal): mọi ghi đi qua engine, engine giữ khoá ghi của dự án.
  on('memory:recall', (pid: string, q: MemoryQuery) => api().recallMemory(pid, q))
  on('memory:add', (pid: string, kind: MemoryKind, text: string, nodeIds: string[], opts?: MemoryAddOptions) =>
    api().addMemory(pid, kind, text, nodeIds, sanitizeMemoryAddOpts(opts)))
  on('memory:update', (pid: string, id: number, patch: MemoryPatch) => api().updateMemory(pid, id, sanitizeMemoryPatch(patch)))
  on('memory:remove', (pid: string, id: number) => api().removeMemory(pid, id))
  on('memory:rate', (pid: string, rating: AnswerRating) => api().rateAnswer(pid, rating))
  on('memory:lessons', (pid: string) => api().lessons(pid))
  // Graph chung nhiều repo (W8): thư mục xuất chọn ở main, renderer không gửi path.
  on('global:list', () => api().globalList())
  on('global:add', async (pid: string) => ({ jobId: (await api().globalAdd(pid)).job_id }))
  on('global:remove', (pid: string) => api().globalRemove(pid))
  on('global:search', (q: string, limit?: number, pids?: string[]) => api().globalSearch(q, limit, pids))
  on('global:graph', (pids: string[], limit?: number) => api().globalGraph(pids, limit))
  on('global:export', async (pids: string[]) => {
    const win = getWindow()
    const opts = {
      properties: ['openDirectory' as const, 'createDirectory' as const],
      title: 'Chọn thư mục lưu graph.json gộp',
      defaultPath: app.getPath('downloads')
    }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled || !r.filePaths[0]) return null
    return api().globalExport(pids, r.filePaths[0])
  })
  // Pull request (W7): engine gọi `gh` chỉ đọc; số PR được engine kiểm lại.
  on('prs:status', (pid: string) => api().prStatus(pid))
  on('prs:list', (pid: string, opts?: PrFilterOptions) => api().listPrs(pid, opts))
  on('prs:detail', (pid: string, n: number) => api().prDetail(pid, n))
}
