import type {
  ObservedHttpDiffItem,
  ObservedHttpDiffReport,
  ObservedHttpShapeMismatch,
  ObservedHttpStatus
} from '@nexgraph/contracts/m5-extensions'
import { isProtectedRel } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'

export const MAX_OBSERVED_TRACE_BYTES = 32 * 1024 * 1024
export const ALLOWED_OBSERVED_TRACE_EXTENSIONS = ['.har', '.zip'] as const

export const OBSERVED_HTTP_STATUSES: readonly ObservedHttpStatus[] = [
  'matched',
  'static_unobserved',
  'observed_only'
] as const

export const OBSERVED_HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'ALL'
] as const

export type ObservedHttpMethod = (typeof OBSERVED_HTTP_METHODS)[number]
export type ObservedTraceFormat = 'har' | 'playwright_trace'

export interface ObservedRunSummary {
  run_id: string
  format: ObservedTraceFormat
  imported_at: number
  observation_count?: number
  revision?: string | null
}

export interface SanitizedObservedImportInput {
  run_id: string
  file_path: string
  format: ObservedTraceFormat
  opt_in: true
  replace_run: boolean
}

export interface SanitizedObservedDiffQuery {
  runId?: string
  status?: ObservedHttpStatus
  method?: string
  q?: string
}

const VALID_STATUS_SET = new Set<string>(OBSERVED_HTTP_STATUSES)
const VALID_METHOD_SET = new Set<string>(OBSERVED_HTTP_METHODS)
const VALID_MISMATCH_KIND_SET = new Set<string>([
  'type_mismatch',
  'missing_in_observed',
  'extra_in_observed'
])

const SAFE_RUN_ID_RE = /^[A-Za-z0-9._:@+-]{1,128}$/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const SENSITIVE_FIELD_MARKERS = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'apikey',
  'api_key',
  'api-key',
  'password',
  'passwd',
  'secret',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'bearer',
  'credential',
  'private_key',
  'session_id',
  'sessionid'
]

function isSensitiveFieldName(fieldPath: string): boolean {
  const lowered = fieldPath.trim().toLowerCase()
  if (!lowered) return true
  const segments = lowered.split(/[.[\]]+/).filter(Boolean)
  return segments.some((seg) =>
    SENSITIVE_FIELD_MARKERS.some((marker) => seg === marker || seg.includes(marker))
  )
}

/**
 * Chuẩn hoá và kiểm tra an toàn mã lần chạy `run_id` trước khi đưa vào IPC/URL/SQLite.
 * Từ chối rỗng, ký tự điều khiển, path traversal (`..`, `/`, `\`) và ký tự query/fragment.
 */
export function sanitizeObservedRunId(runId: unknown): string {
  if (typeof runId !== 'string') {
    throw new UserError('bad_param', 'Mã run_id không hợp lệ.')
  }
  const trimmed = runId.trim()
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed.startsWith('-') ||
    trimmed.includes('..') ||
    CONTROL_CHAR_RE.test(trimmed) ||
    !SAFE_RUN_ID_RE.test(trimmed)
  ) {
    throw new UserError(
      'bad_param',
      'Mã run_id không hợp lệ (chỉ nhận 1–128 ký tự A-Z, 0-9, ., _, :, @, +, -).'
    )
  }
  return trimmed
}

/**
 * Kiểm tra đường dẫn tương đối của tệp trace HTTP đầu vào:
 * - Không rỗng, không null-byte, không thoát gốc dự án (`..`, absolute path, drive, URL)
 * - Bị chặn bởi `isProtectedRel` (`.env`, `.git`, key, credentials…)
 * - Chỉ nhận phần mở rộng `.har` hoặc `.zip` (Playwright Trace).
 */
export function assertObservedTraceRelPath(rawPath: unknown): string {
  if (typeof rawPath !== 'string') {
    throw new UserError('bad_param', 'Đường dẫn tệp trace HTTP không hợp lệ.')
  }
  const raw = rawPath.trim()
  if (!raw || raw.length > 2048 || CONTROL_CHAR_RE.test(raw)) {
    throw new UserError('bad_param', 'Đường dẫn tệp trace HTTP không hợp lệ.')
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    throw new UserError('outside_project', 'Đường dẫn tệp trace phải là đường dẫn tương đối trong dự án.')
  }
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\/+/, '')
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.includes(':') ||
    normalized.includes('?') ||
    normalized.includes('#')
  ) {
    throw new UserError('outside_project', 'Đường dẫn tệp trace phải nằm trong dự án.')
  }
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some((seg) => seg === '..' || seg === '.')) {
    throw new UserError('outside_project', 'Đường dẫn tệp trace không được chứa .. hoặc đoạn không hợp lệ.')
  }
  const cleanRel = segments.join('/')
  if (isProtectedRel(cleanRel)) {
    throw new UserError('protected_path', `Tệp hoặc thư mục được bảo vệ: ${cleanRel}`)
  }
  const lower = cleanRel.toLowerCase()
  const hasAllowedExt = ALLOWED_OBSERVED_TRACE_EXTENSIONS.some((ext) => lower.endsWith(ext))
  if (!hasAllowedExt) {
    throw new UserError(
      'bad_param',
      'Chỉ hỗ trợ tệp trace HTTP định dạng .har (HAR 1.2) hoặc .zip (Playwright Trace).'
    )
  }
  return cleanRel
}

/** Suy ra và xác thực định dạng trace (`har` | `playwright_trace`) từ phần mở rộng và tham số tường minh. */
export function inferObservedTraceFormat(
  filePath: string,
  explicitFormat?: unknown
): ObservedTraceFormat {
  const lower = filePath.toLowerCase()
  if (explicitFormat !== undefined && explicitFormat !== null && explicitFormat !== '') {
    if (explicitFormat !== 'har' && explicitFormat !== 'playwright_trace') {
      throw new UserError('bad_param', 'Định dạng trace HTTP phải là har hoặc playwright_trace.')
    }
    if (explicitFormat === 'har' && !lower.endsWith('.har')) {
      throw new UserError('bad_param', 'Định dạng har yêu cầu tệp phần mở rộng .har.')
    }
    if (explicitFormat === 'playwright_trace' && !lower.endsWith('.zip')) {
      throw new UserError('bad_param', 'Định dạng playwright_trace yêu cầu tệp phần mở rộng .zip.')
    }
    return explicitFormat
  }
  if (lower.endsWith('.har')) return 'har'
  if (lower.endsWith('.zip')) return 'playwright_trace'
  throw new UserError('bad_param', 'Không nhận dạng được định dạng tệp trace HTTP (.har / .zip).')
}

/** Chuẩn hoá yêu cầu nạp trace HTTP có bắt buộc `opt_in === true` (fail-closed). */
export function sanitizeObservedImportInput(input: unknown): SanitizedObservedImportInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError('bad_param', 'Yêu cầu nạp trace HTTP không hợp lệ.')
  }
  const rec = input as Record<string, unknown>
  if (rec.opt_in !== true) {
    throw new UserError(
      'opt_in_required',
      'Cần xác nhận opt-in tường minh trước khi nạp trace HTTP.'
    )
  }
  const run_id = sanitizeObservedRunId(rec.run_id)
  const file_path = assertObservedTraceRelPath(rec.file_path)
  const format = inferObservedTraceFormat(file_path, rec.format)
  if (rec.replace_run !== undefined && typeof rec.replace_run !== 'boolean') {
    throw new UserError('bad_param', 'Tuỳ chọn replace_run không hợp lệ.')
  }
  return {
    run_id,
    file_path,
    format,
    opt_in: true,
    replace_run: rec.replace_run ?? true
  }
}

/** Chuẩn hoá bộ lọc truy vấn `view=observed_diff` cho `api/ipc.ts`. */
export function sanitizeObservedDiffQuery(opts: unknown): SanitizedObservedDiffQuery {
  if (opts === undefined || opts === null) return {}
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new UserError('bad_param', 'Tuỳ chọn truy vấn đối chiếu HTTP không hợp lệ.')
  }
  const rec = opts as Record<string, unknown>
  const out: SanitizedObservedDiffQuery = {}
  if (rec.runId !== undefined && rec.runId !== null && rec.runId !== '') {
    out.runId = sanitizeObservedRunId(rec.runId)
  } else if (rec.run_id !== undefined && rec.run_id !== null && rec.run_id !== '') {
    out.runId = sanitizeObservedRunId(rec.run_id)
  }
  if (rec.status !== undefined && rec.status !== null && rec.status !== '') {
    if (typeof rec.status !== 'string' || !VALID_STATUS_SET.has(rec.status)) {
      throw new UserError('bad_param', 'Trạng thái lọc đối chiếu HTTP không hợp lệ.')
    }
    out.status = rec.status as ObservedHttpStatus
  }
  if (typeof rec.method === 'string' && rec.method.trim()) {
    const upper = rec.method.trim().toUpperCase()
    if (!VALID_METHOD_SET.has(upper)) {
      throw new UserError('bad_param', 'HTTP method lọc đối chiếu không hợp lệ.')
    }
    out.method = upper
  }
  if (typeof rec.q === 'string' && rec.q.trim() && !CONTROL_CHAR_RE.test(rec.q)) {
    out.q = rec.q.trim().slice(0, 200)
  }
  return out
}

/** Kiểm tra xem một path URL/tệp có trỏ tới đường dẫn nhạy cảm được bảo vệ hay chứa dấu hiệu rò bí mật không. */
export function isSensitiveObservedPath(rawPath: string): boolean {
  if (!rawPath || CONTROL_CHAR_RE.test(rawPath)) return true
  const stripped = rawPath.replace(/^\/+/, '')
  if (!stripped) return false
  if (isProtectedRel(stripped)) return true
  const decoded = (() => {
    try {
      return decodeURIComponent(stripped)
    } catch {
      return stripped
    }
  })()
  if (isProtectedRel(decoded)) return true
  const segments = decoded.split('/').filter(Boolean)
  return segments.some((seg) => seg === '..')
}

/**
 * Chuẩn hoá `path_pattern` ở biên IPC:
 * - Bóc scheme/host nếu lỡ sót URL đầy đủ (không giữ userinfo/host)
 * - Cắt bỏ triệt để `?query` và `#fragment`
 * - Bắt buộc bắt đầu bằng `/`, độ dài 1..512, trả `null` nếu đường dẫn nhạy cảm hoặc không hợp lệ.
 */
export function normalizeObservedHttpPath(rawPath: unknown): string | null {
  if (typeof rawPath !== 'string') return null
  let work = rawPath.trim()
  if (!work || CONTROL_CHAR_RE.test(work)) return null

  const lower = work.toLowerCase()
  if (lower.startsWith('http://') || lower.startsWith('https://') || work.startsWith('//')) {
    try {
      const parsed = new URL(work.startsWith('//') ? `http:${work}` : work)
      work = parsed.pathname || '/'
    } catch {
      return null
    }
  }

  const qIdx = work.indexOf('?')
  if (qIdx !== -1) work = work.slice(0, qIdx)
  const hIdx = work.indexOf('#')
  if (hIdx !== -1) work = work.slice(0, hIdx)

  work = work.replace(/\\+/g, '/').replace(/\/{2,}/g, '/')
  if (!work.startsWith('/')) work = `/${work}`
  if (work.length > 512) work = work.slice(0, 512)
  if (isSensitiveObservedPath(work)) return null
  return work
}

function normalizeMethod(raw: unknown): ObservedHttpMethod {
  if (typeof raw !== 'string') return 'ALL'
  const upper = raw.trim().toUpperCase()
  return VALID_METHOD_SET.has(upper) ? (upper as ObservedHttpMethod) : 'ALL'
}

function normalizeStatusCode(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 100 && raw <= 599) {
    return raw
  }
  return null
}

function normalizeMismatches(rawList: unknown): ObservedHttpShapeMismatch[] {
  if (!Array.isArray(rawList)) return []
  const out: ObservedHttpShapeMismatch[] = []
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const fieldPath = typeof rec.field_path === 'string' ? rec.field_path.trim() : ''
    if (!fieldPath || CONTROL_CHAR_RE.test(fieldPath) || isSensitiveFieldName(fieldPath)) continue
    const kind =
      typeof rec.kind === 'string' && VALID_MISMATCH_KIND_SET.has(rec.kind)
        ? (rec.kind as ObservedHttpShapeMismatch['kind'])
        : 'type_mismatch'
    out.push({
      field_path: fieldPath.slice(0, 256),
      declared_type: typeof rec.declared_type === 'string' ? rec.declared_type.slice(0, 128) : null,
      observed_type: typeof rec.observed_type === 'string' ? rec.observed_type.slice(0, 128) : null,
      kind
    })
  }
  return out
}

function safeRunIdOrFallback(raw: unknown, fallback = 'default'): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed && !trimmed.startsWith('-') && !trimmed.includes('..') && !CONTROL_CHAR_RE.test(trimmed) && SAFE_RUN_ID_RE.test(trimmed)) {
      return trimmed
    }
  }
  return fallback
}

/**
 * Chuẩn hoá và lọc `ObservedHttpDiffReport` trả về từ Engine trước khi gửi xuống renderer:
 * - Lược bỏ mọi mục có `path_pattern` nhạy cảm (`isProtectedRel` / traversal)
 * - Cắt bỏ query/fragment nếu còn sót
 * - Lọc `field_path` nhạy cảm trong `mismatches`
 * - Tính lại `counts` khớp đúng danh sách `items` đã lọc và luôn khoá `sanitized_secrets_dropped: true`.
 */
export function normalizeObservedDiffReport(
  raw: unknown,
  fallbackRunId?: string
): ObservedHttpDiffReport {
  const safeFallbackRunId = fallbackRunId ? safeRunIdOrFallback(fallbackRunId) : 'default'
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      run_id: safeFallbackRunId,
      format: 'har',
      revision: null,
      items: [],
      counts: { matched: 0, static_unobserved: 0, observed_only: 0 },
      sanitized_secrets_dropped: true
    }
  }

  const rec = raw as Record<string, unknown>
  const reportRunId = safeRunIdOrFallback(rec.run_id, safeFallbackRunId)
  const format: ObservedTraceFormat = rec.format === 'playwright_trace' ? 'playwright_trace' : 'har'
  const revision =
    typeof rec.revision === 'string' && rec.revision.trim() && !CONTROL_CHAR_RE.test(rec.revision)
      ? rec.revision.trim().slice(0, 128)
      : null

  const items: ObservedHttpDiffItem[] = []
  const counts: Record<ObservedHttpStatus, number> = {
    matched: 0,
    static_unobserved: 0,
    observed_only: 0
  }

  const rawItems = Array.isArray(rec.items) ? rec.items : []
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>

    // Nếu item có đường dẫn tệp nội bộ đính kèm mà thuộc vùng bảo vệ thì loại bỏ
    if (typeof item.file === 'string' && item.file.trim() && isProtectedRel(item.file.trim())) {
      continue
    }

    const pathPattern = normalizeObservedHttpPath(item.path_pattern)
    if (!pathPattern) continue

    const status: ObservedHttpStatus =
      typeof item.status === 'string' && VALID_STATUS_SET.has(item.status)
        ? (item.status as ObservedHttpStatus)
        : 'observed_only'

    const rawCount = item.observed_count
    const observedCount =
      typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
        ? Math.floor(rawCount)
        : 0

    const routeNodeId =
      typeof item.route_node_id === 'string' && item.route_node_id.trim() && !CONTROL_CHAR_RE.test(item.route_node_id)
        ? item.route_node_id.trim().slice(0, 512)
        : null

    const itemRunId = safeRunIdOrFallback(item.run_id, reportRunId)
    counts[status] += 1
    items.push({
      run_id: itemRunId,
      method: normalizeMethod(item.method),
      path_pattern: pathPattern,
      status_code: normalizeStatusCode(item.status_code),
      observed_count: observedCount,
      status,
      route_node_id: routeNodeId,
      mismatches: normalizeMismatches(item.mismatches)
    })
  }

  return {
    run_id: reportRunId,
    format,
    revision,
    items,
    counts,
    sanitized_secrets_dropped: true
  }
}

/** Chuẩn hoá danh sách các lần chạy HTTP đã nạp từ Engine, loại bỏ bản ghi có `run_id` không hợp lệ. */
export function normalizeObservedRunsList(raw: unknown): ObservedRunSummary[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).runs)
      ? ((raw as Record<string, unknown>).runs as unknown[])
      : []

  const out: ObservedRunSummary[] = []
  const seen = new Set<string>()
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    if (typeof rec.run_id !== 'string') continue
    let safeId: string
    try {
      safeId = sanitizeObservedRunId(rec.run_id)
    } catch {
      continue
    }
    if (seen.has(safeId)) continue
    seen.add(safeId)
    const format: ObservedTraceFormat = rec.format === 'playwright_trace' ? 'playwright_trace' : 'har'
    const importedAt =
      typeof rec.imported_at === 'number' && Number.isFinite(rec.imported_at)
        ? Math.floor(rec.imported_at)
        : 0
    const obsCount =
      typeof rec.observation_count === 'number' && Number.isFinite(rec.observation_count) && rec.observation_count >= 0
        ? Math.floor(rec.observation_count)
        : undefined
    const revision =
      typeof rec.revision === 'string' && rec.revision.trim() && !CONTROL_CHAR_RE.test(rec.revision)
        ? rec.revision.trim().slice(0, 128)
        : null
    out.push({
      run_id: safeId,
      format,
      imported_at: importedAt,
      ...(obsCount !== undefined ? { observation_count: obsCount } : {}),
      ...(revision !== undefined ? { revision } : {})
    })
  }
  return out
}
