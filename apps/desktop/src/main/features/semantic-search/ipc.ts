/** IPC H2 & G024 (D07, D09): tìm kiếm ngữ nghĩa cục bộ, kiểm provenance chunk và phân trang cursor/snapshot. */

import type {
  SemanticChunkProvenance,
  SemanticExplorePageResult,
  SemanticSavedSlice,
  SemanticSearchCursor,
  SemanticSearchMode,
  SemanticSearchStatus,
  VectorProvenanceStatus
} from '@nexgraph/contracts/semantic-search-types'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app, BrowserWindow } from 'electron'
import { EngineApiError } from '../../platform/engine/api'
import type { IpcContext } from '../../platform/ipc-context'
import { resolveInside } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'

const MAX_SLICES_PER_PROJECT = 50
const MAX_CURSOR_LEN = 4096
const MAX_QUERY_LEN = 2000
const VALID_MODES = new Set<SemanticSearchMode>(['keyword', 'semantic', 'hybrid'])
const VALID_PROVENANCE = new Set<VectorProvenanceStatus>(['verified', 'unverified', 'orphaned', 'incompatible_encoder'])

export interface SemanticChunkListParams {
  limit?: number
  offset?: number
  status?: VectorProvenanceStatus
  nodeId?: string
  file?: string
}

export interface SemanticChunkListResponse {
  chunks: SemanticChunkProvenance[]
  items?: SemanticChunkProvenance[]
  total?: number
  model: string | null
  unfolded_name: string | null
  encoder_version?: string | null
  dim: number | null
  schema_version: number | null
  unverified_count: number
  orphaned_count: number
  incompatible_count: number
}

export interface SemanticExploreSnapshotInput {
  revision?: string | null
  policy?: string | null
  policy_digest?: string | null
  index_fingerprint?: string | null
}

export interface SemanticExploreRequest {
  query: string
  mode: SemanticSearchMode
  scope?: string
  kinds?: string[]
  pageSize?: number
  cursor?: string | SemanticSearchCursor | null
  snapshot?: SemanticExploreSnapshotInput | null
  compactTree?: boolean
  hideUtilities?: boolean
  includeTests?: boolean
}

export interface SavedSliceInput {
  id?: string
  query: string
  mode: SemanticSearchMode
  scope: string
  index_fingerprint: string
  cursor?: SemanticSearchCursor | null
  compact_tree?: boolean
}

const savedSlicesByProject = new Map<string, SemanticSavedSlice[]>()
let savedSlicesLoadedPath: string | null = null

function savedSlicesStorePath(): string | null {
  try {
    if (typeof app?.getPath !== 'function') return null
    const dir = app.getPath('userData')
    return dir ? join(dir, 'semantic-saved-slices.json') : null
  } catch {
    return null
  }
}

function hydrateSavedSlices(): void {
  const storePath = savedSlicesStorePath()
  if (!storePath || savedSlicesLoadedPath === storePath) return
  savedSlicesLoadedPath = storePath
  try {
    const raw = JSON.parse(readFileSync(storePath, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    for (const [pid, list] of Object.entries(raw as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue
      try {
        const safePid = assertSemanticProjectId(pid)
        if (!savedSlicesByProject.has(safePid)) {
          savedSlicesByProject.set(safePid, (list as SemanticSavedSlice[]).slice(0, MAX_SLICES_PER_PROJECT))
        }
      } catch { /* bỏ qua khóa project không hợp lệ */ }
    }
  } catch { /* chưa có tệp lưu hoặc JSON lỗi */ }
}

function persistSavedSlices(): void {
  const storePath = savedSlicesStorePath()
  if (!storePath) return
  savedSlicesLoadedPath = storePath
  try {
    mkdirSync(dirname(storePath), { recursive: true })
    const payload = JSON.stringify(Object.fromEntries(savedSlicesByProject.entries()), null, 2)
    const tmpPath = `${storePath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmpPath, payload, 'utf8')
    renameSync(tmpPath, storePath)
  } catch { /* bỏ qua lỗi đĩa không làm hỏng phiên đang chạy */ }
}

export function assertSemanticProjectId(pid: unknown): string {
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

function assertCleanString(val: unknown, label: string, maxLen: number): string {
  if (typeof val !== 'string' || !val.trim() || val.includes('\0') || val.length > maxLen) {
    throw new UserError('bad_param', `${label} không hợp lệ.`)
  }
  return val.trim()
}

export function sanitizeChunkInspectOpts(raw: unknown): SemanticChunkListParams {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('bad_param', 'Tuỳ chọn danh sách chunk không hợp lệ.')
  }
  const rec = raw as Record<string, unknown>
  const out: SemanticChunkListParams = {}
  if (rec.limit !== undefined && rec.limit !== null) {
    if (typeof rec.limit !== 'number' || !Number.isSafeInteger(rec.limit) || rec.limit < 1 || rec.limit > 500) {
      throw new UserError('bad_param', 'limit chunk phải nằm trong khoảng 1..500.')
    }
    out.limit = rec.limit
  }
  if (rec.offset !== undefined && rec.offset !== null) {
    if (typeof rec.offset !== 'number' || !Number.isSafeInteger(rec.offset) || rec.offset < 0 || rec.offset > 100_000) {
      throw new UserError('bad_param', 'offset chunk không hợp lệ.')
    }
    out.offset = rec.offset
  }
  if (rec.status !== undefined && rec.status !== null) {
    if (typeof rec.status !== 'string' || !VALID_PROVENANCE.has(rec.status as VectorProvenanceStatus)) {
      throw new UserError('bad_param', 'Trạng thái provenance chunk không hợp lệ.')
    }
    out.status = rec.status as VectorProvenanceStatus
  }
  if (rec.nodeId !== undefined && rec.nodeId !== null) {
    out.nodeId = assertCleanString(rec.nodeId, 'nodeId', 1024)
  }
  if (rec.file !== undefined && rec.file !== null) {
    out.file = assertCleanString(rec.file, 'file', 2048)
  }
  return out
}

function sanitizeCursorInput(raw: unknown): string | SemanticSearchCursor | null | undefined {
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (trimmed.length > MAX_CURSOR_LEN || trimmed.includes('\0')) {
      throw new UserError('bad_param', 'Cursor phân trang không hợp lệ.')
    }
    return trimmed
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('bad_param', 'Cursor phân trang không hợp lệ.')
  }
  const rec = raw as Record<string, unknown>
  const token = assertCleanString(rec.token, 'cursor.token', MAX_CURSOR_LEN)
  const policyDigest = typeof rec.policy_digest === 'string' && !rec.policy_digest.includes('\0')
    ? rec.policy_digest.slice(0, 256)
    : ''
  const indexFingerprint = typeof rec.index_fingerprint === 'string' && !rec.index_fingerprint.includes('\0')
    ? rec.index_fingerprint.slice(0, 256)
    : ''
  const mode = typeof rec.mode === 'string' && VALID_MODES.has(rec.mode as SemanticSearchMode)
    ? (rec.mode as SemanticSearchMode)
    : 'keyword'
  const pageSize = typeof rec.page_size === 'number' && Number.isSafeInteger(rec.page_size) && rec.page_size >= 1 && rec.page_size <= 200
    ? rec.page_size
    : 30
  const offset = typeof rec.offset === 'number' && Number.isSafeInteger(rec.offset) && rec.offset >= 0
    ? rec.offset
    : 0
  return {
    token,
    revision: typeof rec.revision === 'string' ? rec.revision.slice(0, 128) : null,
    policy_digest: policyDigest,
    index_fingerprint: indexFingerprint,
    scope: typeof rec.scope === 'string' ? rec.scope.slice(0, 256) : 'all',
    mode,
    page_size: pageSize,
    offset,
    ...(typeof rec.tie_breaker_id === 'string' ? { tie_breaker_id: rec.tie_breaker_id.slice(0, 1024) } : {})
  }
}

export function sanitizeSemanticExploreRequest(raw: unknown): SemanticExploreRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('bad_param', 'Tham số explore tìm kiếm không hợp lệ.')
  }
  const rec = raw as Record<string, unknown>
  const query = assertCleanString(rec.query, 'query', MAX_QUERY_LEN)
  const mode = typeof rec.mode === 'string' && VALID_MODES.has(rec.mode as SemanticSearchMode)
    ? (rec.mode as SemanticSearchMode)
    : 'keyword'
  const scope = typeof rec.scope === 'string' && rec.scope.trim() && !rec.scope.includes('\0')
    ? rec.scope.trim().slice(0, 256)
    : 'all'

  let kinds: string[] | undefined
  if (rec.kinds !== undefined && rec.kinds !== null) {
    if (!Array.isArray(rec.kinds) || rec.kinds.length > 32) {
      throw new UserError('bad_param', 'Danh sách kinds không hợp lệ.')
    }
    kinds = rec.kinds.map((k) => assertCleanString(k, 'kind', 64))
  }

  let pageSize = 30
  const rawLimit = rec.pageSize ?? rec.page_size
  if (rawLimit !== undefined && rawLimit !== null) {
    if (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 200) {
      throw new UserError('bad_param', 'Cỡ trang phải nằm trong khoảng 1..200.')
    }
    pageSize = rawLimit
  }

  let snapshot: SemanticExploreSnapshotInput | null = null
  if (rec.snapshot !== undefined && rec.snapshot !== null) {
    if (typeof rec.snapshot !== 'object' || Array.isArray(rec.snapshot)) {
      throw new UserError('bad_param', 'Snapshot lát cắt không hợp lệ.')
    }
    const snap = rec.snapshot as Record<string, unknown>
    snapshot = {
      revision: typeof snap.revision === 'string' ? snap.revision.slice(0, 128) : null,
      policy: typeof snap.policy === 'string' ? snap.policy.slice(0, 256) : null,
      policy_digest: typeof snap.policy_digest === 'string' ? snap.policy_digest.slice(0, 256) : null,
      index_fingerprint: typeof snap.index_fingerprint === 'string' ? snap.index_fingerprint.slice(0, 256) : null
    }
  }

  return {
    query,
    mode,
    scope,
    ...(kinds ? { kinds } : {}),
    pageSize,
    cursor: sanitizeCursorInput(rec.cursor),
    snapshot,
    compactTree: rec.compactTree === true || rec.compact_tree === true,
    hideUtilities: rec.hideUtilities === true || rec.hide_utilities === true,
    includeTests: rec.includeTests === true || rec.include_tests === true
  }
}

export function sanitizeSavedSliceInput(raw: unknown): SavedSliceInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('bad_param', 'Dữ liệu lát cắt tìm kiếm không hợp lệ.')
  }
  const rec = raw as Record<string, unknown>
  const query = assertCleanString(rec.query, 'query', MAX_QUERY_LEN)
  if (typeof rec.mode !== 'string' || !VALID_MODES.has(rec.mode as SemanticSearchMode)) {
    throw new UserError('bad_param', 'Chế độ tìm kiếm của lát cắt không hợp lệ.')
  }
  const scope = typeof rec.scope === 'string' && rec.scope.trim() && !rec.scope.includes('\0')
    ? rec.scope.trim().slice(0, 256)
    : 'all'
  const indexFingerprint = typeof rec.index_fingerprint === 'string' && !rec.index_fingerprint.includes('\0')
    ? rec.index_fingerprint.slice(0, 256)
    : ''
  const cursorRaw = sanitizeCursorInput(rec.cursor)
  const cursor = cursorRaw && typeof cursorRaw === 'object' ? cursorRaw : null
  return {
    ...(typeof rec.id === 'string' && rec.id.trim() ? { id: assertCleanString(rec.id, 'slice.id', 128) } : {}),
    query,
    mode: rec.mode as SemanticSearchMode,
    scope,
    index_fingerprint: indexFingerprint,
    cursor,
    compact_tree: rec.compact_tree === true
  }
}

export function listSavedSlices(projectId: string): SemanticSavedSlice[] {
  const pid = assertSemanticProjectId(projectId)
  hydrateSavedSlices()
  return [...(savedSlicesByProject.get(pid) ?? [])]
}

export function saveSearchSlice(projectId: string, raw: unknown): SemanticSavedSlice {
  const pid = assertSemanticProjectId(projectId)
  hydrateSavedSlices()
  const input = sanitizeSavedSliceInput(raw)
  const now = Date.now()
  const existing = savedSlicesByProject.get(pid) ?? []
  const sliceId = input.id ?? `slice-${now}-${existing.length + 1}`
  const item: SemanticSavedSlice = {
    id: sliceId,
    project_id: pid,
    query: input.query,
    mode: input.mode,
    scope: input.scope,
    index_fingerprint: input.index_fingerprint,
    cursor: input.cursor ?? null,
    compact_tree: input.compact_tree ?? false,
    created_at: now
  }
  const filtered = existing.filter((entry) => entry.id !== sliceId)
  const next = [item, ...filtered].slice(0, MAX_SLICES_PER_PROJECT)
  savedSlicesByProject.set(pid, next)
  persistSavedSlices()
  return item
}

export function deleteSearchSlice(projectId: string, sliceId: string): boolean {
  const pid = assertSemanticProjectId(projectId)
  hydrateSavedSlices()
  const sid = assertCleanString(sliceId, 'sliceId', 128)
  const existing = savedSlicesByProject.get(pid)
  if (!existing) return false
  const next = existing.filter((entry) => entry.id !== sid)
  if (next.length === existing.length) return false
  if (next.length === 0) savedSlicesByProject.delete(pid)
  else savedSlicesByProject.set(pid, next)
  persistSavedSlices()
  return true
}

export function clearSavedSlicesForProject(projectId: string): void {
  hydrateSavedSlices()
  if (savedSlicesByProject.delete(projectId)) persistSavedSlices()
}

async function fetchEngineJson<T>(ctx: IpcContext, method: string, path: string, body?: unknown): Promise<T> {
  const handle = ctx.handle()
  const res = await fetch(`${handle.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${handle.token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000)
  }).catch(() => {
    throw new EngineApiError(503, 'engine_unavailable', 'Không kết nối được engine.')
  })
  if (!res.ok) {
    let code = 'http_error'
    let message = `Engine trả về ${res.status} cho ${path}`
    try {
      const errBody = (await res.json()) as { error?: { code?: string; message?: string } }
      code = errBody.error?.code ?? code
      message = errBody.error?.message ?? message
    } catch {
      /* thân lỗi không phải JSON */
    }
    throw new EngineApiError(res.status, code, message)
  }
  return (await res.json()) as T
}

function normalizeChunkListResponse(raw: SemanticChunkListResponse): SemanticChunkListResponse {
  const chunks = Array.isArray(raw.chunks)
    ? raw.chunks
    : (Array.isArray(raw.items) ? raw.items : [])
  return {
    ...raw,
    chunks,
    items: Array.isArray(raw.items) ? raw.items : chunks
  }
}

function normalizeOutboundSnapshot(
  snap: SemanticExploreSnapshotInput | null | undefined
): Record<string, unknown> | undefined {
  if (!snap) return undefined
  const out: Record<string, unknown> = {}
  const fp = typeof snap.index_fingerprint === 'string' ? snap.index_fingerprint.trim() : ''
  const rev = typeof snap.revision === 'string' ? snap.revision.trim() : ''
  const pol = typeof snap.policy === 'string' ? snap.policy.trim() : ''
  const polDigest = typeof snap.policy_digest === 'string' ? snap.policy_digest.trim() : ''
  if (fp) out.index_fingerprint = fp
  if (rev && (fp || rev !== '0')) out.revision = rev
  if (pol) out.policy = pol
  if (polDigest) out.policy_digest = polDigest
  return Object.keys(out).length > 0 ? out : undefined
}

function buildExploreBody(req: SemanticExploreRequest) {
  const snapshot = normalizeOutboundSnapshot(req.snapshot)
  return {
    query: req.query,
    mode: req.mode,
    scope: req.scope,
    ...(req.kinds ? { kinds: req.kinds } : {}),
    page_size: req.pageSize,
    ...(req.cursor !== null && req.cursor !== undefined ? { cursor: req.cursor } : {}),
    ...(snapshot ? { snapshot } : {}),
    compact_tree: req.compactTree,
    hide_utilities: req.hideUtilities,
    include_tests: req.includeTests
  }
}

/** Tải danh sách chunk kèm provenance từ engine (`D07`, nối vào preload ở `M3.1-int`). */
export async function handleSemanticChunks(ctx: IpcContext, projectId: unknown, rawOpts?: unknown): Promise<SemanticChunkListResponse> {
  const pid = assertSemanticProjectId(projectId)
  const opts = sanitizeChunkInspectOpts(rawOpts)
  const root = await ctx.rootOf(pid)
  if (opts.file) {
    resolveInside(root, opts.file)
    opts.file = opts.file.replace(/\\/g, '/').replace(/^\.\//, '')
  }
  const engineApi = ctx.api()
  if (typeof engineApi.semanticSearchChunks === 'function') {
    const res = (await engineApi.semanticSearchChunks(pid, opts)) as SemanticChunkListResponse
    return normalizeChunkListResponse(res)
  }
  const params = new URLSearchParams()
  if (opts.limit !== undefined) params.set('limit', String(opts.limit))
  if (opts.offset !== undefined) params.set('offset', String(opts.offset))
  if (opts.status) params.set('status', opts.status)
  if (opts.nodeId) params.set('node_id', opts.nodeId)
  if (opts.file) params.set('file', opts.file)
  const qs = params.toString()
  const res = await fetchEngineJson<SemanticChunkListResponse>(
    ctx,
    'GET',
    `/v1/projects/${encodeURIComponent(pid)}/semantic-search/chunks${qs ? `?${qs}` : ''}`
  )
  return normalizeChunkListResponse(res)
}

/** Phân trang lát cắt tìm kiếm ổn định ràng buộc cursor + snapshot (`D09`, nối vào preload ở `M3.1-int`). */
export async function handleSemanticExplore<TItem = unknown>(
  ctx: IpcContext,
  projectId: unknown,
  rawRequest: unknown
): Promise<SemanticExplorePageResult<TItem>> {
  const pid = assertSemanticProjectId(projectId)
  await ctx.rootOf(pid)
  const req = sanitizeSemanticExploreRequest(rawRequest)
  const body = buildExploreBody(req)
  const engineApi = ctx.api()
  if (typeof engineApi.semanticSearchExplore === 'function') {
    return engineApi.semanticSearchExplore<TItem>(pid, body)
  }
  return fetchEngineJson<SemanticExplorePageResult<TItem>>(
    ctx,
    'POST',
    `/v1/projects/${encodeURIComponent(pid)}/explore`,
    body
  )
}

function broadcastChanged(projectId: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('semantic-search:changed', projectId)
  }
}

/** Đăng ký các kênh `semantic-search:*`; đường dẫn dự án chỉ suy từ projectId engine đã biết. */
export function registerSemanticSearchIpc(ctx: IpcContext): void {
  const { on, api, rootOf, onProjectRemove } = ctx
  onProjectRemove((pid) => {
    clearSavedSlicesForProject(pid)
  })
  const changed = (pid: string, result: SemanticSearchStatus): SemanticSearchStatus => {
    broadcastChanged(pid)
    return result
  }
  on('semantic-search:status', (pid: string) => api().semanticSearchStatus(assertSemanticProjectId(pid)))
  on('semantic-search:configure', async (pid: string, enabled: boolean, weight?: number) => {
    const cleanPid = assertSemanticProjectId(pid)
    return changed(cleanPid, await api().semanticSearchConfigure(cleanPid, enabled === true, typeof weight === 'number' ? weight : undefined))
  })
  on('semantic-search:start-index', async (pid: string, force?: boolean) => {
    const cleanPid = assertSemanticProjectId(pid)
    return changed(cleanPid, await api().semanticSearchStartIndex(cleanPid, force === true))
  })
  on('semantic-search:cancel-index', async (pid: string) => {
    const cleanPid = assertSemanticProjectId(pid)
    return changed(cleanPid, await api().semanticSearchCancelIndex(cleanPid))
  })
  on('semantic-search:start-download', async (pid: string) => {
    const cleanPid = assertSemanticProjectId(pid)
    return changed(cleanPid, await api().semanticSearchStartDownload(cleanPid))
  })
  on('semantic-search:cancel-download', async (pid: string) => {
    const cleanPid = assertSemanticProjectId(pid)
    return changed(cleanPid, await api().semanticSearchCancelDownload(cleanPid))
  })
  on('semantic-search:health', async (pid: unknown) => {
    const cleanPid = assertSemanticProjectId(pid)
    await rootOf(cleanPid)
    return api().semanticSearchHealth(cleanPid)
  })
  on('semantic-search:chunks', (pid: unknown, opts?: unknown) => handleSemanticChunks(ctx, pid, opts))
  on('semantic-search:explore', (pid: unknown, req: unknown) => handleSemanticExplore(ctx, pid, req))
  on('semantic-search:query', async (pid: unknown, rawRequest: unknown) => {
    const cleanPid = assertSemanticProjectId(pid)
    await rootOf(cleanPid)
    const req = sanitizeSemanticExploreRequest(rawRequest)
    return api().semanticSearchQuery(cleanPid, buildExploreBody(req))
  })
  on('semantic-search:slices', async (pid: unknown) => {
    const cleanPid = assertSemanticProjectId(pid)
    await rootOf(cleanPid)
    return listSavedSlices(cleanPid)
  })
  on('semantic-search:save-slice', async (pid: unknown, input: unknown) => {
    const cleanPid = assertSemanticProjectId(pid)
    await rootOf(cleanPid)
    return saveSearchSlice(cleanPid, input)
  })
  on('semantic-search:delete-slice', async (pid: unknown, sliceId: unknown) => {
    const cleanPid = assertSemanticProjectId(pid)
    await rootOf(cleanPid)
    if (typeof sliceId !== 'string') throw new UserError('bad_param', 'sliceId không hợp lệ.')
    deleteSearchSlice(cleanPid, sliceId)
  })
}
