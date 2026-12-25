import type { Lessons, MemoryItem, MemoryQuery, MemoryRecall } from '@nexgraph/contracts/graph-types'
import type { AnchorAnnotation, AnchorRebindStatus, DocContributionItem } from '@nexgraph/contracts/m3-analysis'
import { EngineApiError } from '../../platform/engine/api'
import type { EngineHandle } from '../../platform/engine/launcher'
import type { IpcContext } from '../../platform/ipc-context'

const REBIND_STATUSES = new Set<AnchorRebindStatus>(['bound', 'ambiguous', 'unbound'])
const RECALL_SCOPES = new Set(['memory', 'investigation', 'annotations', 'lessons', 'all'])
const ANNOTATION_AUTHORS = new Set(['user', 'nex_pinned'])
const MAX_BODY_LEN = 8000
const MAX_PATH_LEN = 1024

export interface AnnotationListOptions {
  relPath?: string
  nodeId?: string
  includePrivate?: boolean
}

export interface AnnotationCreateInput {
  rel_path: string
  line: number
  node_id?: string | null
  content_digest?: string
  line_text?: string
  body: string
  /** Mặc định luôn `false` (Riêng tư — chỉ bạn xem); không bao giờ tự chuyển sang `true`. */
  shared?: boolean
  author?: 'user' | 'nex_pinned'
}

export interface AnnotationPatchInput {
  body?: string
  shared?: boolean
  line?: number
  node_id?: string | null
  content_digest?: string
  line_text?: string
  rebind_status?: AnchorRebindStatus
}

export interface AnnotationRebindInput {
  annotationId: string
  targetLine: number
  targetNodeId?: string | null
}

export interface AnnotationBulkRebindInput {
  relPath?: string
  annotationId?: string
}

export interface SourceContributionPreview {
  source_name: string
  content_hash: string | null
  independent_sources: number
  holder_names: string[]
  contributions: DocContributionItem[]
  untrusted_warnings: string[]
}

export interface SourceRemovalTargetRef {
  node_id: string
  label: string
  kind: string
  surviving_sources?: string[]
}

export interface SourceRemovalImpactPreview {
  source_id: string
  source_name: string
  content_hash: string | null
  identical_copies: string[]
  holder_after_removal: string | null
  exclusive_targets: SourceRemovalTargetRef[]
  shared_targets: Array<SourceRemovalTargetRef & { surviving_sources: string[] }>
  removed_links_count: number
  independent_sources_before: number
  independent_sources_after: number
  untrusted_warnings: string[]
}

export interface LessonsEvidenceItem {
  question: string
  date: string
  outcome: string
}

export interface LessonsWithProvenance extends Lessons {
  by_community?: Record<string, unknown>
  evidence?: Record<string, LessonsEvidenceItem[]>
  independent_sources?: number
}

export type BiTemporalMemoryItem = MemoryItem & {
  valid_at_unknown?: boolean
}

export function assertMemoryProjectId(pid: unknown): string {
  if (
    typeof pid !== 'string' ||
    !pid.trim() ||
    pid.length > 128 ||
    pid.includes('/') ||
    pid.includes('\\') ||
    pid.includes('..') ||
    pid.includes('\0')
  ) {
    throw new EngineApiError(400, 'bad_param', 'Mã dự án không hợp lệ')
  }
  return pid
}

function assertCleanString(val: unknown, label: string, maxLen = 1024): string {
  if (typeof val !== 'string' || !val.trim() || val.includes('\0') || val.length > maxLen) {
    throw new EngineApiError(400, 'bad_param', `${label} không hợp lệ`)
  }
  return val.trim()
}

export function sanitizeRelPath(raw: unknown): string {
  const cleaned = assertCleanString(raw, 'Đường dẫn tệp', MAX_PATH_LEN).replace(/\\/g, '/').replace(/^\.\//, '')
  if (
    !cleaned ||
    cleaned.startsWith('/') ||
    cleaned.split('/').some((seg) => seg === '..' || seg === '.')
  ) {
    throw new EngineApiError(400, 'bad_param', 'Đường dẫn tương đối ghi chú không hợp lệ')
  }
  return cleaned
}

export function sanitizeAnnotationListOpts(raw: unknown): AnnotationListOptions {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn danh sách ghi chú không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: AnnotationListOptions = {}
  if (rec.relPath !== undefined && rec.relPath !== null) {
    out.relPath = sanitizeRelPath(rec.relPath)
  }
  if (rec.nodeId !== undefined && rec.nodeId !== null) {
    out.nodeId = assertCleanString(rec.nodeId, 'nodeId', 1024)
  }
  if (rec.includePrivate !== undefined) {
    if (typeof rec.includePrivate !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn includePrivate không hợp lệ')
    }
    out.includePrivate = rec.includePrivate
  }
  return out
}

export function sanitizeAnnotationCreate(raw: unknown): AnnotationCreateInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Dữ liệu tạo ghi chú không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const rel_path = sanitizeRelPath(rec.rel_path)
  if (typeof rec.line !== 'number' || !Number.isSafeInteger(rec.line) || rec.line < 1) {
    throw new EngineApiError(400, 'bad_param', 'Số dòng ghi chú không hợp lệ')
  }
  const body = assertCleanString(rec.body, 'Nội dung ghi chú', MAX_BODY_LEN)
  let node_id: string | null | undefined
  if (rec.node_id !== undefined) {
    node_id = rec.node_id === null ? null : assertCleanString(rec.node_id, 'node_id', 1024)
  }
  let content_digest: string | undefined
  if (rec.content_digest !== undefined && rec.content_digest !== null) {
    const d = assertCleanString(rec.content_digest, 'content_digest', 64).toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(d)) {
      throw new EngineApiError(400, 'bad_param', 'content_digest phải là SHA-256 hex 64 ký tự')
    }
    content_digest = d
  }
  let line_text: string | undefined
  if (rec.line_text !== undefined && rec.line_text !== null) {
    if (typeof rec.line_text !== 'string' || rec.line_text.includes('\0') || rec.line_text.length > 8000) {
      throw new EngineApiError(400, 'bad_param', 'line_text không hợp lệ')
    }
    line_text = rec.line_text
  }
  // Bắt buộc mặc định `shared = false`; chỉ bật khi truyền tường minh `shared === true`.
  const shared = rec.shared === true
  if (rec.shared !== undefined && typeof rec.shared !== 'boolean') {
    throw new EngineApiError(400, 'bad_param', 'Cờ shared không hợp lệ')
  }
  let author: 'user' | 'nex_pinned' = 'user'
  if (rec.author !== undefined && rec.author !== null) {
    if (typeof rec.author !== 'string' || !ANNOTATION_AUTHORS.has(rec.author)) {
      throw new EngineApiError(400, 'bad_param', 'author ghi chú không hợp lệ')
    }
    author = rec.author as 'user' | 'nex_pinned'
  }
  return {
    rel_path,
    line: rec.line,
    ...(node_id !== undefined ? { node_id } : {}),
    ...(content_digest !== undefined ? { content_digest } : {}),
    ...(line_text !== undefined ? { line_text } : {}),
    body,
    shared,
    author
  }
}

export function sanitizeAnnotationPatch(raw: unknown): AnnotationPatchInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Dữ liệu cập nhật ghi chú không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: AnnotationPatchInput = {}
  if (rec.body !== undefined) {
    out.body = assertCleanString(rec.body, 'Nội dung ghi chú', MAX_BODY_LEN)
  }
  if (rec.shared !== undefined) {
    if (typeof rec.shared !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Cờ shared không hợp lệ')
    }
    out.shared = rec.shared
  }
  if (rec.line !== undefined) {
    if (typeof rec.line !== 'number' || !Number.isSafeInteger(rec.line) || rec.line < 1) {
      throw new EngineApiError(400, 'bad_param', 'Số dòng ghi chú không hợp lệ')
    }
    out.line = rec.line
  }
  if (rec.node_id !== undefined) {
    out.node_id = rec.node_id === null ? null : assertCleanString(rec.node_id, 'node_id', 1024)
  }
  if (rec.content_digest !== undefined && rec.content_digest !== null) {
    const d = assertCleanString(rec.content_digest, 'content_digest', 64).toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(d)) {
      throw new EngineApiError(400, 'bad_param', 'content_digest phải là SHA-256 hex 64 ký tự')
    }
    out.content_digest = d
  }
  if (rec.line_text !== undefined && rec.line_text !== null) {
    if (typeof rec.line_text !== 'string' || rec.line_text.includes('\0') || rec.line_text.length > 8000) {
      throw new EngineApiError(400, 'bad_param', 'line_text không hợp lệ')
    }
    out.line_text = rec.line_text
  }
  if (rec.rebind_status !== undefined) {
    if (typeof rec.rebind_status !== 'string' || !REBIND_STATUSES.has(rec.rebind_status as AnchorRebindStatus)) {
      throw new EngineApiError(400, 'bad_param', 'rebind_status không hợp lệ')
    }
    out.rebind_status = rec.rebind_status as AnchorRebindStatus
  }
  if (Object.keys(out).length === 0) {
    throw new EngineApiError(400, 'bad_param', 'Không có trường nào để cập nhật ghi chú')
  }
  return out
}

export function sanitizeAnnotationRebind(raw: unknown): AnnotationRebindInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Dữ liệu gắn lại neo không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const annotationId = assertCleanString(rec.annotationId, 'annotationId', 128)
  const rawLine = rec.targetLine ?? rec.line
  if (typeof rawLine !== 'number' || !Number.isSafeInteger(rawLine) || rawLine < 1) {
    throw new EngineApiError(400, 'bad_param', 'targetLine không hợp lệ')
  }
  const out: AnnotationRebindInput = { annotationId, targetLine: rawLine }
  const rawNode = rec.targetNodeId !== undefined ? rec.targetNodeId : rec.node_id
  if (rawNode !== undefined) {
    out.targetNodeId = rawNode === null ? null : assertCleanString(rawNode, 'targetNodeId', 1024)
  }
  return out
}

export function sanitizeAnnotationBulkRebind(raw: unknown): AnnotationBulkRebindInput {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Dữ liệu rebind hàng loạt không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: AnnotationBulkRebindInput = {}
  if (rec.relPath !== undefined && rec.relPath !== null) {
    out.relPath = sanitizeRelPath(rec.relPath)
  }
  if (rec.annotationId !== undefined && rec.annotationId !== null) {
    out.annotationId = assertCleanString(rec.annotationId, 'annotationId', 128)
  }
  return out
}

export function sanitizeBiTemporalRecallQuery(raw: unknown): MemoryQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Truy vấn trí nhớ hai trục không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: MemoryQuery = {}
  if (rec.node !== undefined && rec.node !== null) {
    out.node = assertCleanString(rec.node, 'node', 2048)
  }
  if (rec.q !== undefined && rec.q !== null) {
    out.q = assertCleanString(rec.q, 'q', 4000)
  }
  if (rec.nodeIds !== undefined && rec.nodeIds !== null) {
    if (!Array.isArray(rec.nodeIds) || rec.nodeIds.length > 50) {
      throw new EngineApiError(400, 'bad_param', 'nodeIds không hợp lệ')
    }
    out.nodeIds = rec.nodeIds.map((id) => assertCleanString(id, 'nodeId', 2048))
  }
  if (rec.includeHistory !== undefined) {
    if (typeof rec.includeHistory !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'includeHistory không hợp lệ')
    }
    out.includeHistory = rec.includeHistory
  }
  if (rec.limit !== undefined && rec.limit !== null) {
    if (typeof rec.limit !== 'number' || !Number.isSafeInteger(rec.limit) || rec.limit < 1 || rec.limit > 200) {
      throw new EngineApiError(400, 'bad_param', 'limit không hợp lệ')
    }
    out.limit = rec.limit
  }
  if (rec.as_of !== undefined && rec.as_of !== null) {
    if (typeof rec.as_of !== 'number' || !Number.isFinite(rec.as_of) || rec.as_of < 0) {
      throw new EngineApiError(400, 'bad_param', 'Mốc as_of không hợp lệ')
    }
    out.as_of = Math.floor(rec.as_of)
  }
  if (rec.known_at !== undefined && rec.known_at !== null) {
    if (typeof rec.known_at !== 'number' || !Number.isFinite(rec.known_at) || rec.known_at < 0) {
      throw new EngineApiError(400, 'bad_param', 'Mốc known_at không hợp lệ')
    }
    out.known_at = Math.floor(rec.known_at)
  }
  if (rec.scope !== undefined && rec.scope !== null) {
    if (typeof rec.scope !== 'string' || !RECALL_SCOPES.has(rec.scope)) {
      throw new EngineApiError(400, 'bad_param', 'Phạm vi truy hồi không hợp lệ')
    }
    out.scope = rec.scope as MemoryQuery['scope']
  }
  return out
}

export function sanitizeSourceContributionsOpts(raw: unknown): { name?: string; nodeId?: string } {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn đóng góp nguồn không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: { name?: string; nodeId?: string } = {}
  const rawName = rec.name ?? rec.source
  if (rawName !== undefined && rawName !== null) {
    const name = assertCleanString(rawName, 'Tên nguồn', 255).replace(/\\/g, '/')
    if (name.includes('..') || name.startsWith('/')) {
      throw new EngineApiError(400, 'bad_param', 'Đường dẫn nguồn không hợp lệ')
    }
    out.name = name
  }
  if (rec.nodeId !== undefined && rec.nodeId !== null) {
    out.nodeId = assertCleanString(rec.nodeId, 'nodeId', 1024)
  }
  return out
}

/** Chuẩn hoá một ghi chú neo dòng (H06): ép `shared` là boolean rõ ràng (mặc định `false`). */
export function normalizeAnchorAnnotation(raw: AnchorAnnotation): AnchorAnnotation {
  const status: AnchorRebindStatus = REBIND_STATUSES.has(raw.rebind_status) ? raw.rebind_status : 'bound'
  return {
    ...raw,
    shared: raw.shared === true,
    rebind_status: status,
    author: raw.author === 'nex_pinned' ? 'nex_pinned' : 'user',
    line: Number.isFinite(raw.line) && raw.line >= 1 ? Math.floor(raw.line) : 1,
    candidates: Array.isArray(raw.candidates) ? raw.candidates : undefined
  }
}

/** Chặn tuyệt đối rò rỉ ghi chú riêng tư (`shared: false`) sang ngữ cảnh `@` hoặc cho model AI. */
export function filterContextAnnotations(items: readonly AnchorAnnotation[]): AnchorAnnotation[] {
  return items.map(normalizeAnchorAnnotation).filter((item) => item.shared === true)
}

/** Chuẩn hoá kết quả `recall(as_of, known_at)` (H07): giữ nguyên `valid_at: null` & `valid_at_unknown: true` cho bản ghi cũ thiếu mốc hiệu lực. */
export function normalizeBiTemporalRecall(raw: MemoryRecall): MemoryRecall {
  const memories: BiTemporalMemoryItem[] = (raw.memories ?? []).map((item) => {
    const rec = item as BiTemporalMemoryItem
    const validAt = typeof rec.valid_at === 'number' && Number.isFinite(rec.valid_at) ? rec.valid_at : null
    return {
      ...rec,
      valid_at: validAt,
      valid_at_unknown: rec.valid_at_unknown ?? validAt === null,
      invalid_at: typeof rec.invalid_at === 'number' && Number.isFinite(rec.invalid_at) ? rec.invalid_at : null,
      expired_at: typeof rec.expired_at === 'number' && Number.isFinite(rec.expired_at) ? rec.expired_at : null
    }
  })
  const annotations = Array.isArray(raw.annotations)
    ? raw.annotations.map((ann) => normalizeAnchorAnnotation(ann as unknown as AnchorAnnotation))
    : undefined
  return {
    ...raw,
    memories,
    ...(annotations !== undefined ? { annotations: annotations as unknown as Record<string, unknown>[] } : {})
  }
}

/** Chuẩn hoá đóng góp tài liệu ngoài (H10). */
export function normalizeSourceContributionsView(
  sourceName: string,
  raw: {
    contributions?: DocContributionItem[]
    independent_sources?: number
    untrusted_warnings?: string[]
    content_hash?: string | null
    holder_names?: string[]
  }
): SourceContributionPreview {
  const contributions = Array.isArray(raw.contributions) ? raw.contributions : []
  const holders = new Set<string>([sourceName, ...(Array.isArray(raw.holder_names) ? raw.holder_names : [])])
  for (const c of contributions) {
    if (c.source_name) holders.add(c.source_name)
    for (const other of c.shared_with_sources ?? []) {
      if (other) holders.add(other)
    }
  }
  const uniqueHashes = new Set(contributions.map((c) => c.content_hash).filter(Boolean))
  const independent =
    typeof raw.independent_sources === 'number' && Number.isFinite(raw.independent_sources)
      ? Math.max(0, Math.floor(raw.independent_sources))
      : uniqueHashes.size || (raw.content_hash ? 1 : 0)
  return {
    source_name: sourceName,
    content_hash: raw.content_hash ?? contributions[0]?.content_hash ?? null,
    independent_sources: independent,
    holder_names: [...holders],
    contributions,
    untrusted_warnings: Array.isArray(raw.untrusted_warnings) ? raw.untrusted_warnings : []
  }
}

export function normalizeSourceRemovalImpact(
  sourceName: string,
  raw: Partial<SourceRemovalImpactPreview>
): SourceRemovalImpactPreview {
  const identicalCopies = Array.isArray(raw.identical_copies) ? raw.identical_copies : []
  const exclusiveTargets = Array.isArray(raw.exclusive_targets) ? raw.exclusive_targets : []
  const sharedTargets = Array.isArray(raw.shared_targets) ? raw.shared_targets : []
  const holderAfter = raw.holder_after_removal ?? (identicalCopies[0] ?? null)
  return {
    source_id: raw.source_id ?? sourceName,
    source_name: raw.source_name ?? sourceName,
    content_hash: raw.content_hash ?? null,
    identical_copies: identicalCopies,
    holder_after_removal: holderAfter,
    exclusive_targets: exclusiveTargets,
    shared_targets: sharedTargets,
    removed_links_count: typeof raw.removed_links_count === 'number' ? raw.removed_links_count : exclusiveTargets.length,
    independent_sources_before: typeof raw.independent_sources_before === 'number' ? raw.independent_sources_before : 1,
    independent_sources_after: typeof raw.independent_sources_after === 'number'
      ? raw.independent_sources_after
      : (holderAfter || sharedTargets.length > 0 ? 1 : 0),
    untrusted_warnings: Array.isArray(raw.untrusted_warnings) ? raw.untrusted_warnings : []
  }
}

async function requestEngine<T>(
  handle: EngineHandle,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  timeoutMs = 20_000
): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs)
  const res = await fetch(`${handle.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${handle.token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal
  }).catch((error: unknown) => {
    if (signal.aborted) throw new EngineApiError(504, 'engine_timeout', 'Engine không phản hồi kịp. Hãy thử lại.')
    if (error instanceof TypeError) throw new EngineApiError(503, 'engine_unavailable', 'Không kết nối được engine.')
    throw error
  })
  if (!res.ok) {
    let code = 'http_error'
    let message = `Engine trả về ${res.status} cho ${path}`
    try {
      const parsed = (await res.json()) as { error?: { code?: string; message?: string } }
      code = parsed.error?.code ?? code
      message = parsed.error?.message ?? message
    } catch {
      /* thân không phải JSON */
    }
    throw new EngineApiError(res.status, code, message)
  }
  return (await res.json()) as T
}

export interface MemoryG030Service {
  listAnnotations(pid: string, opts?: AnnotationListOptions): Promise<AnchorAnnotation[]>
  createAnnotation(pid: string, input: AnnotationCreateInput): Promise<AnchorAnnotation>
  updateAnnotation(pid: string, annotationId: string, patch: AnnotationPatchInput): Promise<AnchorAnnotation>
  deleteAnnotation(pid: string, annotationId: string): Promise<{ deleted: boolean; id: string }>
  rebindAnnotation(pid: string, input: AnnotationRebindInput): Promise<AnchorAnnotation>
  rebindAllAnnotations(pid: string, input?: AnnotationBulkRebindInput): Promise<{ annotations: AnchorAnnotation[]; updated: number }>
  recallBiTemporal(pid: string, query: MemoryQuery): Promise<MemoryRecall>
  getLessons(pid: string): Promise<LessonsWithProvenance>
  getSourceContributions(pid: string, sourceName: string): Promise<SourceContributionPreview>
  previewSourceRemoval(pid: string, sourceName: string): Promise<SourceRemovalImpactPreview>
}

export function createMemoryG030Service(getHandle: () => EngineHandle): MemoryG030Service {
  return {
    async listAnnotations(pid, opts = {}) {
      const projectId = assertMemoryProjectId(pid)
      const safe = sanitizeAnnotationListOpts(opts)
      const params = new URLSearchParams()
      if (safe.relPath) params.set('rel_path', safe.relPath)
      if (safe.nodeId) params.set('node_id', safe.nodeId)
      if (safe.includePrivate !== undefined) params.set('include_private', String(safe.includePrivate))
      const qs = params.toString()
      const raw = await requestEngine<{ annotations?: AnchorAnnotation[]; items?: AnchorAnnotation[] } | AnchorAnnotation[]>(
        getHandle(),
        'GET',
        `/v1/projects/${encodeURIComponent(projectId)}/memory/annotations${qs ? `?${qs}` : ''}`
      )
      const list = Array.isArray(raw) ? raw : (raw.annotations ?? raw.items ?? [])
      return list.map(normalizeAnchorAnnotation)
    },

    async createAnnotation(pid, input) {
      const projectId = assertMemoryProjectId(pid)
      const safe = sanitizeAnnotationCreate(input)
      const created = await requestEngine<AnchorAnnotation>(
        getHandle(),
        'POST',
        `/v1/projects/${encodeURIComponent(projectId)}/memory/annotations`,
        safe
      )
      return normalizeAnchorAnnotation(created)
    },

    async updateAnnotation(pid, annotationId, patch) {
      const projectId = assertMemoryProjectId(pid)
      const safeId = assertCleanString(annotationId, 'annotationId', 128)
      const safePatch = sanitizeAnnotationPatch(patch)
      const updated = await requestEngine<AnchorAnnotation>(
        getHandle(),
        'PATCH',
        `/v1/projects/${encodeURIComponent(projectId)}/memory/annotations/${encodeURIComponent(safeId)}`,
        safePatch
      )
      return normalizeAnchorAnnotation(updated)
    },

    async deleteAnnotation(pid, annotationId) {
      const projectId = assertMemoryProjectId(pid)
      const safeId = assertCleanString(annotationId, 'annotationId', 128)
      return requestEngine<{ deleted: boolean; id: string }>(
        getHandle(),
        'DELETE',
        `/v1/projects/${encodeURIComponent(projectId)}/memory/annotations/${encodeURIComponent(safeId)}`
      )
    },

    async rebindAnnotation(pid, input) {
      const projectId = assertMemoryProjectId(pid)
      const safe = sanitizeAnnotationRebind(input)
      const updated = await requestEngine<AnchorAnnotation>(
        getHandle(),
        'POST',
        `/v1/projects/${encodeURIComponent(projectId)}/memory/annotations/${encodeURIComponent(safe.annotationId)}/rebind`,
        {
          line: safe.targetLine,
          ...(safe.targetNodeId !== undefined ? { node_id: safe.targetNodeId } : {})
        }
      )
      return normalizeAnchorAnnotation(updated)
    },

    async rebindAllAnnotations(pid, input = {}) {
      const projectId = assertMemoryProjectId(pid)
      const safe = sanitizeAnnotationBulkRebind(input)
      const res = await requestEngine<{ annotations?: AnchorAnnotation[]; updated?: number }>(
        getHandle(),
        'POST',
        `/v1/projects/${encodeURIComponent(projectId)}/memory/annotations/rebind`,
        {
          ...(safe.relPath ? { rel_path: safe.relPath } : {}),
          ...(safe.annotationId ? { annotation_id: safe.annotationId } : {})
        }
      )
      return {
        annotations: (res.annotations ?? []).map(normalizeAnchorAnnotation),
        updated: typeof res.updated === 'number' ? res.updated : 0
      }
    },

    async recallBiTemporal(pid, query) {
      const projectId = assertMemoryProjectId(pid)
      const safe = sanitizeBiTemporalRecallQuery(query)
      const params = new URLSearchParams()
      if (safe.node) params.set('node', safe.node)
      if (safe.nodeIds?.length) params.set('node_ids', safe.nodeIds.join(','))
      if (safe.q) params.set('q', safe.q)
      if (safe.includeHistory) params.set('include_history', 'true')
      if (safe.limit !== undefined) params.set('limit', String(safe.limit))
      if (safe.as_of !== undefined && safe.as_of !== null) params.set('as_of', String(safe.as_of))
      if (safe.known_at !== undefined && safe.known_at !== null) params.set('known_at', String(safe.known_at))
      if (safe.scope) params.set('scope', safe.scope)
      const raw = await requestEngine<MemoryRecall>(
        getHandle(),
        'GET',
        `/v1/projects/${encodeURIComponent(projectId)}/memory?${params}`
      )
      return normalizeBiTemporalRecall(raw)
    },

    async getLessons(pid) {
      const projectId = assertMemoryProjectId(pid)
      return requestEngine<LessonsWithProvenance>(
        getHandle(),
        'GET',
        `/v1/projects/${encodeURIComponent(projectId)}/lessons`
      )
    },

    async getSourceContributions(pid, sourceName) {
      const projectId = assertMemoryProjectId(pid)
      const safe = sanitizeSourceContributionsOpts({ name: sourceName })
      const source = safe.name ?? sourceName
      const raw = await requestEngine<{
        contributions?: DocContributionItem[]
        independent_sources?: number
        untrusted_warnings?: string[]
        content_hash?: string | null
        holder_names?: string[]
      }>(
        getHandle(),
        'GET',
        `/v1/projects/${encodeURIComponent(projectId)}/sources/contributions?${new URLSearchParams({ source })}`
      )
      return normalizeSourceContributionsView(source, raw)
    },

    async previewSourceRemoval(pid, sourceName) {
      const projectId = assertMemoryProjectId(pid)
      const safe = sanitizeSourceContributionsOpts({ name: sourceName })
      const name = safe.name ?? sourceName
      const raw = await requestEngine<Partial<SourceRemovalImpactPreview>>(
        getHandle(),
        'GET',
        `/v1/projects/${encodeURIComponent(projectId)}/sources/impact?${new URLSearchParams({ name })}`
      )
      return normalizeSourceRemovalImpact(name, raw)
    }
  }
}

/** Helper để `M3.2-int` nối các kênh IPC G030 vào `main/features/graph/ipc.ts`. */
export function registerMemoryG030Ipc(ctx: Pick<IpcContext, 'on' | 'handle'>): void {
  const service = createMemoryG030Service(ctx.handle)
  ctx.on('memory:annotations:list', (pid: unknown, opts?: unknown) =>
    service.listAnnotations(assertMemoryProjectId(pid), sanitizeAnnotationListOpts(opts))
  )
  ctx.on('memory:annotations:create', (pid: unknown, input: unknown) =>
    service.createAnnotation(assertMemoryProjectId(pid), sanitizeAnnotationCreate(input))
  )
  ctx.on('memory:annotations:update', (pid: unknown, annotationId: unknown, patch: unknown) =>
    service.updateAnnotation(
      assertMemoryProjectId(pid),
      assertCleanString(annotationId, 'annotationId', 128),
      sanitizeAnnotationPatch(patch)
    )
  )
  ctx.on('memory:annotations:delete', (pid: unknown, annotationId: unknown) =>
    service.deleteAnnotation(assertMemoryProjectId(pid), assertCleanString(annotationId, 'annotationId', 128))
  )
  ctx.on('memory:annotations:rebind', (pid: unknown, input: unknown) =>
    service.rebindAnnotation(assertMemoryProjectId(pid), sanitizeAnnotationRebind(input))
  )
  ctx.on('memory:annotations:rebind-all', (pid: unknown, input?: unknown) =>
    service.rebindAllAnnotations(assertMemoryProjectId(pid), sanitizeAnnotationBulkRebind(input))
  )
  ctx.on('memory:recall-bitemporal', (pid: unknown, query: unknown) =>
    service.recallBiTemporal(assertMemoryProjectId(pid), sanitizeBiTemporalRecallQuery(query))
  )
  ctx.on('sources:contributions', (pid: unknown, opts: unknown) => {
    const safe = sanitizeSourceContributionsOpts(opts)
    if (!safe.name) throw new EngineApiError(400, 'bad_param', 'Thiếu tên nguồn cần xem đóng góp')
    return service.getSourceContributions(assertMemoryProjectId(pid), safe.name)
  })
  ctx.on('sources:preview-remove', (pid: unknown, opts: unknown) => {
    const safe = sanitizeSourceContributionsOpts(opts)
    if (!safe.name) throw new EngineApiError(400, 'bad_param', 'Thiếu tên nguồn cần mô phỏng gỡ')
    return service.previewSourceRemoval(assertMemoryProjectId(pid), safe.name)
  })
}
