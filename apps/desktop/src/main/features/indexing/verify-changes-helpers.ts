import type { VerifyLspDiagnostic, VerifyOptions } from '@nexgraph/contracts/graph-types'
import type { TaintGap, TaintPath } from '@nexgraph/contracts/m3-analysis'
import type {
  DocDriftItem,
  DocDriftKind,
  DocDriftReport,
  DocDriftStatus,
  DocDriftYamlJsonKeyDrift,
  VerifyCallerSnapshot,
  VerifyChanges,
  VerifyHunkRef,
  VerifySignatureDiffItem,
  VerifyTaintDelta
} from '@nexgraph/contracts/m4-review'
import { type EngineApi, EngineApiError } from '../../platform/engine/api'
import type { EngineHandle } from '../../platform/engine/launcher'
import type { IpcContext } from '../../platform/ipc-context'
import { isProtectedRel } from '../../platform/project-fs'

const MAX_VERIFY_FILES = 500
const MAX_VERIFY_CLAIMS = 200
const MAX_VERIFY_SECTIONS = 16
const MAX_LSP_DIAGNOSTICS = 2000
const VERIFY_TIMEOUT_MS = 30_000
const SAFE_GIT_REF_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/+\-~^]{1,256}$/
const VALID_VERIFY_SCOPES = new Set(['working', 'session'])
const VALID_DOC_DRIFT_STATUSES = new Set<DocDriftStatus>(['missing_target', 'renamed', 'unindexed', 'conflict', 'ok'])
const VALID_DOC_DRIFT_KINDS = new Set<DocDriftKind>(['markdown_link', 'symbol_ref', 'diagram_ref', 'yaml_json_key_drift'])

export interface SanitizedVerifyParams {
  files?: string[]
  include_http?: boolean
  include_hunks?: boolean
  claims?: (Record<string, unknown> | string)[]
  sections?: string[] | string
  base?: string
  head?: string
  scope?: string
  lsp_diagnostics?: VerifyLspDiagnostic[]
}

export function assertVerifyProjectId(pid: unknown): string {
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
  return pid.trim()
}

function sanitizeRelPath(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0') || raw.length > 2048) {
    throw new EngineApiError(400, 'bad_param', `${label} không hợp lệ`)
  }
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!cleaned || cleaned.startsWith('/') || cleaned.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new EngineApiError(400, 'bad_param', `${label} phải là đường dẫn tương đối hợp lệ`)
  }
  if (isProtectedRel(cleaned)) {
    throw new EngineApiError(403, 'protected_path', `Đường dẫn được bảo vệ: ${cleaned}`)
  }
  return cleaned
}

function sanitizeVerifyGitRef(raw: unknown, label: string): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') {
    throw new EngineApiError(400, 'invalid_ref', `${label} không hợp lệ`)
  }
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (
    trimmed.includes('\0') ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock') ||
    !SAFE_GIT_REF_RE.test(trimmed)
  ) {
    throw new EngineApiError(400, 'invalid_ref', `${label} không hợp lệ hoặc có ký tự bị cấm`)
  }
  return trimmed
}

function sanitizeVerifySections(raw: unknown): string[] | string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    if (trimmed.includes('\0') || trimmed.length > 256) {
      throw new EngineApiError(400, 'bad_param', 'Tham số sections không hợp lệ')
    }
    return trimmed
  }
  if (Array.isArray(raw)) {
    if (raw.length > MAX_VERIFY_SECTIONS) {
      throw new EngineApiError(400, 'bad_param', 'Danh sách sections quá dài')
    }
    const list: string[] = []
    for (const entry of raw) {
      if (typeof entry !== 'string' || !entry.trim() || entry.includes('\0') || entry.length > 64) {
        throw new EngineApiError(400, 'bad_param', 'Phần tử sections không hợp lệ')
      }
      const trimmed = entry.trim()
      if (!list.includes(trimmed)) list.push(trimmed)
    }
    return list.length > 0 ? list : undefined
  }
  throw new EngineApiError(400, 'bad_param', 'Tham số sections không hợp lệ')
}

function sanitizeVerifyClaims(raw: unknown): (Record<string, unknown> | string)[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length > MAX_VERIFY_CLAIMS) {
    throw new EngineApiError(400, 'bad_param', 'Danh sách claims kiểm chứng không hợp lệ')
  }
  const out: (Record<string, unknown> | string)[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (!trimmed || trimmed.includes('\0') || trimmed.length > 4000) {
        throw new EngineApiError(400, 'bad_param', 'Nội dung claim kiểm chứng không hợp lệ')
      }
      out.push(trimmed)
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      out.push(item as Record<string, unknown>)
    } else {
      throw new EngineApiError(400, 'bad_param', 'Phần tử claim kiểm chứng không hợp lệ')
    }
  }
  return out
}

function sanitizeVerifyScope(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') {
    throw new EngineApiError(400, 'bad_param', 'Phạm vi kiểm chứng (scope) không hợp lệ')
  }
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.includes('\0') || trimmed.length > 512) {
    throw new EngineApiError(400, 'bad_param', 'Phạm vi kiểm chứng (scope) không hợp lệ')
  }
  if (VALID_VERIFY_SCOPES.has(trimmed)) return trimmed
  return sanitizeRelPath(trimmed, 'scope')
}

export function sanitizeVerifyOptions(
  opts?: (VerifyOptions & { includeHunks?: boolean }) | null,
  lspDiagnostics?: VerifyLspDiagnostic[]
): SanitizedVerifyParams {
  if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn kiểm chứng không hợp lệ')
  }
  const raw = (opts ?? {}) as VerifyOptions & { includeHunks?: boolean }
  const out: SanitizedVerifyParams = {}

  if (raw.files !== undefined && raw.files !== null) {
    if (!Array.isArray(raw.files) || raw.files.length > MAX_VERIFY_FILES) {
      throw new EngineApiError(400, 'bad_param', 'Danh sách tệp cần kiểm chứng không hợp lệ')
    }
    out.files = [...new Set(raw.files.map((item) => sanitizeRelPath(item, 'Đường dẫn tệp cần kiểm chứng')))]
  }

  if (raw.includeHttp !== undefined) {
    if (typeof raw.includeHttp !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn includeHttp không hợp lệ')
    }
    out.include_http = raw.includeHttp
  }

  const rawIncludeHunks = raw.include_hunks ?? raw.includeHunks
  if (rawIncludeHunks !== undefined) {
    if (typeof rawIncludeHunks !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn includeHunks không hợp lệ')
    }
    out.include_hunks = rawIncludeHunks
  }

  const claims = sanitizeVerifyClaims(raw.claims)
  if (claims !== undefined) out.claims = claims

  const sections = sanitizeVerifySections(raw.sections)
  if (sections !== undefined) out.sections = sections

  const base = sanitizeVerifyGitRef(raw.base, 'Mốc base')
  if (base !== undefined) out.base = base

  const head = sanitizeVerifyGitRef(raw.head, 'Mốc head')
  if (head !== undefined) out.head = head

  const scope = sanitizeVerifyScope(raw.scope)
  if (scope !== undefined) out.scope = scope

  if (lspDiagnostics !== undefined) {
    out.lsp_diagnostics = lspDiagnostics
      .slice(0, MAX_LSP_DIAGNOSTICS)
      .filter((d) => !d.file || !isProtectedRel(d.file))
  }

  return out
}

function isAllowedPath(path: unknown): boolean {
  if (path === undefined || path === null || path === '') return true
  return typeof path === 'string' && !path.includes('\0') && !isProtectedRel(path)
}

function normalizeHunkRef(raw: unknown): VerifyHunkRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.file !== 'string' || !r.file.trim() || isProtectedRel(r.file)) return null
  return {
    file: r.file,
    ...(r.base_sha !== undefined ? { base_sha: typeof r.base_sha === 'string' ? r.base_sha : null } : {}),
    ...(r.head_sha !== undefined ? { head_sha: typeof r.head_sha === 'string' ? r.head_sha : null } : {}),
    ...(typeof r.hunk_index === 'number' ? { hunk_index: r.hunk_index } : {}),
    old_start: typeof r.old_start === 'number' ? r.old_start : 1,
    old_lines: typeof r.old_lines === 'number' ? r.old_lines : 0,
    new_start: typeof r.new_start === 'number' ? r.new_start : 1,
    new_lines: typeof r.new_lines === 'number' ? r.new_lines : 0,
    ...(typeof r.hunk_digest === 'string' ? { hunk_digest: r.hunk_digest } : {}),
    ...(typeof r.header === 'string' ? { header: r.header } : {})
  }
}

function normalizeCallerSnapshot(raw: unknown): VerifyCallerSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (!isAllowedPath(r.file) || !isAllowedPath(r.caller_file)) return null
  return {
    symbol_id: String(r.symbol_id ?? ''),
    symbol_label: String(r.symbol_label ?? ''),
    file: typeof r.file === 'string' ? r.file : null,
    line: typeof r.line === 'number' ? r.line : null,
    caller_id: String(r.caller_id ?? ''),
    caller_label: String(r.caller_label ?? ''),
    caller_file: typeof r.caller_file === 'string' ? r.caller_file : null,
    caller_line: typeof r.caller_line === 'number' ? r.caller_line : null,
    snapshot_side: r.snapshot_side === 'head' ? 'head' : 'base',
    caller_still_exists: Boolean(r.caller_still_exists),
    target_removed: Boolean(r.target_removed),
    ...(typeof r.pure_deletion === 'boolean' ? { pure_deletion: r.pure_deletion } : {}),
    ...(r.evidence !== undefined ? { evidence: r.evidence as VerifyCallerSnapshot['evidence'] } : {})
  }
}

function normalizeSignatureDiffItem(raw: unknown): VerifySignatureDiffItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (!isAllowedPath(r.file)) return null
  const affectedCallers = Array.isArray(r.affected_callers)
    ? r.affected_callers.map(normalizeCallerSnapshot).filter((c): c is VerifyCallerSnapshot => c !== null)
    : undefined
  return {
    node_id: String(r.node_id ?? ''),
    label: String(r.label ?? ''),
    ...(typeof r.qualified_name === 'string' ? { qualified_name: r.qualified_name } : {}),
    file: typeof r.file === 'string' ? r.file : null,
    line_start: typeof r.line_start === 'number' ? r.line_start : null,
    old_signature: typeof r.old_signature === 'string' ? r.old_signature : null,
    new_signature: typeof r.new_signature === 'string' ? r.new_signature : null,
    ...(typeof r.breaking_kind === 'string' ? { breaking_kind: r.breaking_kind } : {}),
    ...(typeof r.fail_closed === 'boolean' ? { fail_closed: r.fail_closed } : {}),
    ...(affectedCallers !== undefined ? { affected_callers: affectedCallers } : {})
  }
}

function filterTaintPaths(raw: unknown): TaintPath[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is TaintPath => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const steps = (item as { steps?: Array<{ file?: unknown }> }).steps
    if (!Array.isArray(steps)) return true
    return steps.every((st) => isAllowedPath(st?.file))
  })
}

function filterTaintGaps(raw: unknown): TaintGap[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is TaintGap => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    return isAllowedPath((item as { file?: unknown }).file)
  })
}

function normalizeTaintDelta(raw: unknown): VerifyTaintDelta | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  return {
    comparable: Boolean(r.comparable),
    ...(r.incomparable_reason !== undefined
      ? { incomparable_reason: typeof r.incomparable_reason === 'string' ? r.incomparable_reason : null }
      : {}),
    ...(r.rule_version !== undefined
      ? { rule_version: typeof r.rule_version === 'string' ? r.rule_version : null }
      : {}),
    ...(r.scope_base !== undefined ? { scope_base: typeof r.scope_base === 'string' ? r.scope_base : null } : {}),
    ...(r.scope_head !== undefined ? { scope_head: typeof r.scope_head === 'string' ? r.scope_head : null } : {}),
    ...(r.verdict_before !== undefined
      ? { verdict_before: typeof r.verdict_before === 'string' ? r.verdict_before : null }
      : {}),
    ...(r.verdict_after !== undefined
      ? { verdict_after: typeof r.verdict_after === 'string' ? r.verdict_after : null }
      : {}),
    new_paths: filterTaintPaths(r.new_paths),
    resolved_paths: filterTaintPaths(r.resolved_paths),
    unchanged_count: typeof r.unchanged_count === 'number' ? r.unchanged_count : 0,
    ...(r.gaps !== undefined ? { gaps: filterTaintGaps(r.gaps) } : {})
  }
}

/**
 * Chuẩn hoá `yaml_json_key_drift`: CHỈ giữ đường dẫn khoá cấu hình, ép `values_redacted: true`
 * và loại bỏ hoàn toàn bất kỳ trường mang giá trị bí mật/cấu hình nào nếu có.
 */
function sanitizeYamlJsonKeyDrift(raw: unknown): DocDriftYamlJsonKeyDrift | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const keyPath = typeof r.key_path === 'string' ? r.key_path : ''
  if (!keyPath) return null
  return {
    key_path: keyPath,
    change: typeof r.change === 'string' ? r.change : 'renamed',
    ...(r.old_key_path !== undefined ? { old_key_path: typeof r.old_key_path === 'string' ? r.old_key_path : null } : {}),
    ...(r.new_key_path !== undefined ? { new_key_path: typeof r.new_key_path === 'string' ? r.new_key_path : null } : {}),
    values_redacted: true
  }
}

function normalizeDocDriftItem(raw: unknown): DocDriftItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.doc_file !== 'string' || !r.doc_file.trim() || isProtectedRel(r.doc_file)) return null
  if (!isAllowedPath(r.code_file) || !isAllowedPath(r.candidate_renamed_to)) return null
  const kind: DocDriftKind =
    typeof r.kind === 'string' && VALID_DOC_DRIFT_KINDS.has(r.kind as DocDriftKind)
      ? (r.kind as DocDriftKind)
      : 'markdown_link'
  const status: DocDriftStatus =
    typeof r.status === 'string' && VALID_DOC_DRIFT_STATUSES.has(r.status as DocDriftStatus)
      ? (r.status as DocDriftStatus)
      : 'missing_target'
  const yamlJsonDrift = sanitizeYamlJsonKeyDrift(r.yaml_json_key_drift)
  return {
    id: String(r.id ?? `${r.doc_file}:${r.doc_line ?? 0}:${r.target_ref ?? ''}`),
    kind,
    status,
    doc_file: r.doc_file,
    doc_line: typeof r.doc_line === 'number' ? r.doc_line : null,
    target_ref: String(r.target_ref ?? ''),
    ...(r.code_file !== undefined ? { code_file: typeof r.code_file === 'string' ? r.code_file : null } : {}),
    ...(r.code_line !== undefined ? { code_line: typeof r.code_line === 'number' ? r.code_line : null } : {}),
    ...(r.base_sha !== undefined ? { base_sha: typeof r.base_sha === 'string' ? r.base_sha : null } : {}),
    ...(r.head_sha !== undefined ? { head_sha: typeof r.head_sha === 'string' ? r.head_sha : null } : {}),
    ...(r.candidate_renamed_to !== undefined
      ? { candidate_renamed_to: typeof r.candidate_renamed_to === 'string' ? r.candidate_renamed_to : null }
      : {}),
    reason: String(r.reason ?? ''),
    ...(yamlJsonDrift !== null ? { yaml_json_key_drift: yamlJsonDrift } : r.yaml_json_key_drift === null ? { yaml_json_key_drift: null } : {})
  }
}

export function normalizeDocDriftReport(raw: unknown): DocDriftReport | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const items = Array.isArray(r.items)
    ? r.items.map(normalizeDocDriftItem).filter((it): it is DocDriftItem => it !== null)
    : []
  return {
    ...(r.base_sha !== undefined ? { base_sha: typeof r.base_sha === 'string' ? r.base_sha : null } : {}),
    ...(r.head_sha !== undefined ? { head_sha: typeof r.head_sha === 'string' ? r.head_sha : null } : {}),
    comparable: r.comparable === undefined ? true : Boolean(r.comparable),
    ...(r.reason !== undefined ? { reason: typeof r.reason === 'string' ? r.reason : null } : {}),
    items,
    summary: {
      missing_target: items.filter((it) => it.status === 'missing_target').length,
      renamed: items.filter((it) => it.status === 'renamed').length,
      unindexed: items.filter((it) => it.status === 'unindexed').length,
      conflict: items.filter((it) => it.status === 'conflict').length,
      yaml_json_key_drift: items.filter((it) => it.kind === 'yaml_json_key_drift' || Boolean(it.yaml_json_key_drift)).length
    }
  }
}

export function normalizeVerifyChangesResult(raw: VerifyChanges | Record<string, unknown>): VerifyChanges {
  const rec = raw as Record<string, unknown>
  const out: VerifyChanges = { ...(raw as VerifyChanges) }

  if (Array.isArray(rec.hunks)) {
    out.hunks = rec.hunks.map(normalizeHunkRef).filter((h): h is VerifyHunkRef => h !== null)
  }
  if (Array.isArray(rec.caller_snapshots)) {
    out.caller_snapshots = rec.caller_snapshots
      .map(normalizeCallerSnapshot)
      .filter((c): c is VerifyCallerSnapshot => c !== null)
  }
  if (Array.isArray(rec.signature_diff)) {
    out.signature_diff = rec.signature_diff
      .map(normalizeSignatureDiffItem)
      .filter((s): s is VerifySignatureDiffItem => s !== null)
  }
  if (rec.taint_delta !== undefined) {
    out.taint_delta = normalizeTaintDelta(rec.taint_delta)
  }
  if (rec.doc_drift !== undefined) {
    out.doc_drift = normalizeDocDriftReport(rec.doc_drift)
  }

  return out
}

export interface SanitizedDocDriftParams {
  files?: string[]
  base?: string
  head?: string
  scope?: string
  include_ok?: boolean
}

export function sanitizeDocDriftOptions(raw?: unknown): SanitizedDocDriftParams {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn doc-drift không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: SanitizedDocDriftParams = {}
  if (rec.files !== undefined && rec.files !== null) {
    if (!Array.isArray(rec.files) || rec.files.length > MAX_VERIFY_FILES) {
      throw new EngineApiError(400, 'bad_param', 'Danh sách tệp doc-drift không hợp lệ')
    }
    out.files = [...new Set(rec.files.map((item) => sanitizeRelPath(item, 'Đường dẫn tệp doc-drift')))]
  }
  const base = sanitizeVerifyGitRef(rec.base, 'Mốc base')
  if (base !== undefined) out.base = base
  const head = sanitizeVerifyGitRef(rec.head, 'Mốc head')
  if (head !== undefined) out.head = head
  const scope = sanitizeVerifyScope(rec.scope)
  if (scope !== undefined) out.scope = scope
  const includeOk = rec.include_ok ?? rec.includeOk
  if (includeOk !== undefined) {
    if (typeof includeOk !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn includeOk không hợp lệ')
    }
    out.include_ok = includeOk
  }
  return out
}

type VerifyEngineBridge = Partial<EngineApi> & {
  verifyChanges?: (pid: string, body?: SanitizedVerifyParams) => Promise<VerifyChanges>
}

export interface VerifyChangesService {
  runVerify(pid: unknown, opts?: VerifyOptions & { includeHunks?: boolean }, lspDiagnostics?: VerifyLspDiagnostic[]): Promise<VerifyChanges>
  getDocDrift(pid: unknown, opts?: SanitizedDocDriftParams & { includeOk?: boolean }): Promise<DocDriftReport | null>
}

async function requestDocDriftEngine(
  handle: EngineHandle,
  pid: string,
  params: SanitizedDocDriftParams
): Promise<DocDriftReport> {
  const qsParams = new URLSearchParams()
  if (params.files?.length) qsParams.set('files', params.files.join(','))
  if (params.base) qsParams.set('base', params.base)
  if (params.head) qsParams.set('head', params.head)
  if (params.scope) qsParams.set('scope', params.scope)
  if (params.include_ok !== undefined) qsParams.set('include_ok', String(params.include_ok))
  const q = qsParams.toString()
  let res: Response
  try {
    res = await fetch(`${handle.baseUrl}/v1/projects/${encodeURIComponent(pid)}/doc-drift${q ? `?${q}` : ''}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${handle.token}`
      },
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
    })
  } catch (error: unknown) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new EngineApiError(504, 'engine_timeout', 'Kiểm tra sai lệch tài liệu quá thời gian phản hồi.')
    }
    if (error instanceof TypeError) {
      throw new EngineApiError(503, 'engine_unavailable', 'Không kết nối được engine.')
    }
    throw error
  }
  if (!res.ok) {
    let code = 'http_error'
    let message = `Engine trả về ${res.status} cho /v1/projects/${pid}/doc-drift`
    try {
      const parsed = (await res.json()) as { error?: { code?: string; message?: string } }
      code = parsed.error?.code ?? code
      message = parsed.error?.message ?? message
    } catch {
      /* thân lỗi không phải JSON */
    }
    throw new EngineApiError(res.status, code, message)
  }
  return (await res.json()) as DocDriftReport
}

async function requestVerifyEngine(handle: EngineHandle, pid: string, body: SanitizedVerifyParams): Promise<VerifyChanges> {
  let res: Response
  try {
    res = await fetch(`${handle.baseUrl}/v1/projects/${encodeURIComponent(pid)}/verify`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${handle.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
    })
  } catch (error: unknown) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new EngineApiError(504, 'engine_timeout', 'Kiểm chứng thay đổi quá thời gian phản hồi.')
    }
    if (error instanceof TypeError) {
      throw new EngineApiError(503, 'engine_unavailable', 'Không kết nối được engine.')
    }
    throw error
  }
  if (!res.ok) {
    let code = 'http_error'
    let message = `Engine trả về ${res.status} cho /v1/projects/${pid}/verify`
    try {
      const parsed = (await res.json()) as { error?: { code?: string; message?: string } }
      code = parsed.error?.code ?? code
      message = parsed.error?.message ?? message
    } catch {
      /* thân lỗi không phải JSON */
    }
    throw new EngineApiError(res.status, code, message)
  }
  return (await res.json()) as VerifyChanges
}

export function createVerifyChangesService(deps: {
  handle: () => EngineHandle
  api?: () => VerifyEngineBridge
}): VerifyChangesService {
  return {
    async runVerify(rawPid, rawOpts, lspDiagnostics) {
      const pid = assertVerifyProjectId(rawPid)
      const params = sanitizeVerifyOptions(rawOpts, lspDiagnostics)
      const bridge = deps.api?.()
      let rawResult: VerifyChanges
      if (typeof bridge?.verifyChanges === 'function') {
        rawResult = await bridge.verifyChanges(pid, params)
      } else if (typeof bridge?.verify === 'function') {
        rawResult = (await bridge.verify(pid, params as Parameters<EngineApi['verify']>[1])) as VerifyChanges
      } else {
        rawResult = await requestVerifyEngine(deps.handle(), pid, params)
      }
      return normalizeVerifyChangesResult(rawResult)
    },

    async getDocDrift(rawPid, rawOpts) {
      const pid = assertVerifyProjectId(rawPid)
      const params = sanitizeDocDriftOptions(rawOpts)
      const bridge = deps.api?.()
      if (typeof bridge?.getDocDrift === 'function') {
        const rawDrift = await bridge.getDocDrift(pid, params)
        return normalizeDocDriftReport(rawDrift)
      }
      if (typeof bridge?.verifyChanges === 'function') {
        const rawResult = await bridge.verifyChanges(pid, {
          ...params,
          sections: 'doc_drift'
        })
        return normalizeVerifyChangesResult(rawResult).doc_drift ?? null
      }
      if (typeof bridge?.verify === 'function') {
        const rawResult = (await bridge.verify(pid, {
          ...params,
          sections: 'doc_drift'
        })) as VerifyChanges
        return normalizeVerifyChangesResult(rawResult).doc_drift ?? null
      }
      const rawDrift = await requestDocDriftEngine(deps.handle(), pid, params)
      return normalizeDocDriftReport(rawDrift)
    }
  }
}

/** Helper để `M4.2-int` nối kiểm chứng mở rộng & Doc Drift (`G037`) vào `indexing/ipc.ts` / `graph/ipc.ts`. */
export function registerVerifyChangesHelperIpc(
  ctx: Pick<IpcContext, 'on' | 'handle' | 'api'> & { rootOf?: IpcContext['rootOf'] }
): VerifyChangesService {
  const service = createVerifyChangesService({
    handle: ctx.handle,
    api: ctx.api
  })
  const ensureRegistered = async (pid: unknown): Promise<string> => {
    const safePid = assertVerifyProjectId(pid)
    if (ctx.rootOf) await ctx.rootOf(safePid)
    return safePid
  }
  ctx.on('verify:doc-drift', async (pid: unknown, opts?: unknown) =>
    service.getDocDrift(await ensureRegistered(pid), sanitizeDocDriftOptions(opts))
  )
  return service
}
