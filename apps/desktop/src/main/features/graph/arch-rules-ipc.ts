import type { DeadCodeReport } from '@nexgraph/contracts/graph-types'
import type {
  ArchBaselineRecord,
  ArchRuleGranularity,
  ArchRuleItem,
  ArchRuleKind,
  ArchRuleMatcher,
  ArchRuleModuleMatcher,
  ArchRuleScope,
  ArchRuleSetPayload,
  ArchRuleSeverity,
  ArchRuleThreshold,
  ArchRuleViaMatcher,
  ArchRuleViolation,
  ArchRulesCheckResult,
  DeadCodeResult
} from '@nexgraph/contracts/m4-review'
import { type EngineApi, EngineApiError } from '../../platform/engine/api'
import type { EngineHandle } from '../../platform/engine/launcher'
import type { IpcContext } from '../../platform/ipc-context'

const VALID_RULE_KINDS = new Set<ArchRuleKind>(['allowed', 'forbidden', 'required', 'orphan', 'reachable'])
const VALID_GRANULARITIES = new Set<ArchRuleGranularity>(['file', 'folder', 'block'])
const VALID_SEVERITIES = new Set<ArchRuleSeverity>(['error', 'warning', 'info'])
const VALID_DEAD_CODE_MODES = new Set(['summary', 'full'] as const)

const HEX64_RE = /^[0-9a-f]{64}$/
const MAX_RULES = 200
const MAX_EDGE_TYPES = 32
const MAX_COLLAPSED = 500
const MAX_SCOPE_FILES = 2000
const MAX_BASELINE_VIOLATIONS = 5000
const ARCH_RULES_TIMEOUT_MS = 30_000

export interface ArchRulesCheckOptions {
  scope?: ArchRuleScope
  rule_set?: ArchRuleSetPayload
  baseline?: ArchBaselineRecord
  baseline_id?: string
  reduce_debt_only?: boolean
}

export interface ArchBaselineQueryOptions {
  baseline_id?: string
  rule_set_hash?: string
  scope_digest?: string
}

export interface ArchBaselineSaveInput {
  id?: string
  rule_set_hash: string
  scope_digest?: string
  scope: ArchRuleScope
  violations: ArchRuleViolation[]
}

export interface DeadCodeQueryOptions {
  mode?: 'summary' | 'full'
  include_exempted?: boolean
  include_clones?: boolean
  limit?: number
}

type ArchRulesEngineBridge = Partial<EngineApi> & {
  getArchRules?: (pid: string, ruleId?: string) => Promise<ArchRuleSetPayload | null>
  saveArchRules?: (pid: string, ruleSet: ArchRuleSetPayload & { expected_version?: number }) => Promise<ArchRuleSetPayload>
  checkArchRules?: (pid: string, opts?: ArchRulesCheckOptions) => Promise<ArchRulesCheckResult>
  getArchBaseline?: (pid: string, opts?: ArchBaselineQueryOptions) => Promise<ArchBaselineRecord | null>
  saveArchBaseline?: (pid: string, baseline: ArchBaselineSaveInput) => Promise<ArchBaselineRecord>
  getDeadCodeDetail?: (pid: string, opts?: DeadCodeQueryOptions) => Promise<DeadCodeResult | DeadCodeReport>
}

export interface ArchRulesService {
  getArchRules(pid: unknown, ruleId?: unknown): Promise<ArchRuleSetPayload | null>
  saveArchRules(pid: unknown, rawRuleSet: unknown): Promise<ArchRuleSetPayload>
  checkArchRules(pid: unknown, rawOpts?: unknown): Promise<ArchRulesCheckResult>
  getArchBaseline(pid: unknown, rawOpts?: unknown): Promise<ArchBaselineRecord | null>
  saveArchBaseline(pid: unknown, rawBaseline: unknown): Promise<ArchBaselineRecord>
  getDeadCode(pid: unknown, rawOpts?: unknown): Promise<DeadCodeResult | DeadCodeReport>
}

export function assertArchRulesProjectId(pid: unknown): string {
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

function assertCleanString(val: unknown, label: string, maxLen = 1024): string {
  if (typeof val !== 'string' || !val.trim() || val.includes('\0') || val.length > maxLen) {
    throw new EngineApiError(400, 'bad_param', `${label} không hợp lệ`)
  }
  return val.trim()
}

function assertOptionalString(val: unknown, label: string, maxLen = 1024): string | undefined {
  if (val === undefined || val === null) return undefined
  return assertCleanString(val, label, maxLen)
}

function assertNullableString(val: unknown, label: string, maxLen = 1024): string | null | undefined {
  if (val === undefined) return undefined
  if (val === null) return null
  return assertCleanString(val, label, maxLen)
}

function assertHex64(val: unknown, label: string): string {
  const clean = assertCleanString(val, label, 64).toLowerCase()
  if (!HEX64_RE.test(clean)) {
    throw new EngineApiError(400, 'bad_param', `${label} phải là chuỗi SHA-256 hex 64 ký tự`)
  }
  return clean
}

function sanitizeRelFilePath(val: unknown, label: string): string {
  const cleaned = assertCleanString(val, label, 1024).replace(/\\/g, '/').replace(/^\.\//, '')
  if (!cleaned || cleaned === '.' || cleaned.startsWith('/') || cleaned.split('/').some((seg) => seg === '..')) {
    throw new EngineApiError(400, 'bad_param', `${label} phải là đường dẫn tương đối hợp lệ`)
  }
  return cleaned
}

function sanitizeViaMatcher(raw: unknown, field: string): ArchRuleViaMatcher | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', `${field} không hợp lệ`)
  }
  const rec = raw as Record<string, unknown>
  const out: ArchRuleViaMatcher = {}
  const path = assertOptionalString(rec.path, `${field}.path`, 512)
  const pathNot = assertOptionalString(rec.pathNot, `${field}.pathNot`, 512)
  const relation = assertOptionalString(rec.relation, `${field}.relation`, 64)
  if (path !== undefined) out.path = path
  if (pathNot !== undefined) out.pathNot = pathNot
  if (relation !== undefined) out.relation = relation
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeModuleMatcher(raw: unknown, field: string): ArchRuleModuleMatcher | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', `${field} không hợp lệ`)
  }
  const rec = raw as Record<string, unknown>
  const out: ArchRuleModuleMatcher = {}
  const path = assertOptionalString(rec.path, `${field}.path`, 512)
  const pathNot = assertOptionalString(rec.pathNot, `${field}.pathNot`, 512)
  if (path !== undefined) out.path = path
  if (pathNot !== undefined) out.pathNot = pathNot
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeMatcher(raw: unknown, field: string): ArchRuleMatcher | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', `${field} không hợp lệ`)
  }
  const rec = raw as Record<string, unknown>
  const out: ArchRuleMatcher = {}
  for (const key of ['path', 'pathNot', 'block', 'folder', 'layer', 'kind'] as const) {
    const val = assertOptionalString(rec[key], `${field}.${key}`, 512)
    if (val !== undefined) out[key] = val
  }
  const via = sanitizeViaMatcher(rec.via, `${field}.via`)
  if (via !== undefined) out.via = via
  const mod = sanitizeModuleMatcher(rec.module, `${field}.module`)
  if (mod !== undefined) out.module = mod
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeThreshold(raw: unknown, field: string): ArchRuleThreshold | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', `${field} không hợp lệ`)
  }
  const rec = raw as Record<string, unknown>
  const out: ArchRuleThreshold = {}
  for (const key of ['maxEdges', 'maxCycleSize', 'maxFanOut', 'maxFanIn'] as const) {
    const val = rec[key]
    if (val !== undefined && val !== null) {
      if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0 || val > 100_000) {
        throw new EngineApiError(400, 'bad_param', `${field}.${key} không hợp lệ`)
      }
      out[key] = val
    }
  }
  if (rec.maxInstability !== undefined && rec.maxInstability !== null) {
    const val = rec.maxInstability
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 1) {
      throw new EngineApiError(400, 'bad_param', `${field}.maxInstability phải nằm trong khoảng 0..1`)
    }
    out.maxInstability = val
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function sanitizeArchRuleScope(raw: unknown): ArchRuleScope | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Phạm vi luật kiến trúc không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: ArchRuleScope = {}
  const focus = assertNullableString(rec.focus, 'scope.focus', 512)
  if (focus !== undefined) out.focus = focus
  const reaches = assertNullableString(rec.reaches, 'scope.reaches', 512)
  if (reaches !== undefined) out.reaches = reaches
  if (rec.collapsed !== undefined && rec.collapsed !== null) {
    if (!Array.isArray(rec.collapsed) || rec.collapsed.length > MAX_COLLAPSED) {
      throw new EngineApiError(400, 'bad_param', 'scope.collapsed không hợp lệ')
    }
    out.collapsed = [...new Set(rec.collapsed.map((item) => assertCleanString(item, 'scope.collapsed', 512)))]
  }
  if (rec.granularity !== undefined && rec.granularity !== null) {
    if (!Array.isArray(rec.granularity) || rec.granularity.length > 3) {
      throw new EngineApiError(400, 'bad_param', 'scope.granularity không hợp lệ')
    }
    const list: ArchRuleGranularity[] = []
    for (const item of rec.granularity) {
      if (typeof item !== 'string' || !VALID_GRANULARITIES.has(item as ArchRuleGranularity)) {
        throw new EngineApiError(400, 'bad_param', 'granularity phải là file, folder hoặc block')
      }
      if (!list.includes(item as ArchRuleGranularity)) list.push(item as ArchRuleGranularity)
    }
    out.granularity = list
  }
  if (rec.include_indirect !== undefined) {
    if (typeof rec.include_indirect !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'scope.include_indirect không hợp lệ')
    }
    out.include_indirect = rec.include_indirect
  }
  if (rec.files !== undefined && rec.files !== null) {
    if (!Array.isArray(rec.files) || rec.files.length > MAX_SCOPE_FILES) {
      throw new EngineApiError(400, 'bad_param', 'scope.files không hợp lệ')
    }
    out.files = [...new Set(rec.files.map((item) => sanitizeRelFilePath(item, 'scope.files')))]
  }
  return out
}

function sanitizeArchRuleItem(raw: unknown, idx: number): ArchRuleItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', `Luật kiến trúc #${idx + 1} không hợp lệ`)
  }
  const rec = raw as Record<string, unknown>
  const id = assertCleanString(rec.id, `rules[${idx}].id`, 128)
  let version = 1
  if (rec.version !== undefined && rec.version !== null) {
    if (typeof rec.version !== 'number' || !Number.isSafeInteger(rec.version) || rec.version < 1) {
      throw new EngineApiError(400, 'bad_param', `rules[${idx}].version không hợp lệ`)
    }
    version = rec.version
  }
  if (typeof rec.kind !== 'string' || !VALID_RULE_KINDS.has(rec.kind as ArchRuleKind)) {
    throw new EngineApiError(400, 'bad_param', `rules[${idx}].kind không hợp lệ`)
  }
  const out: ArchRuleItem = {
    id,
    version,
    kind: rec.kind as ArchRuleKind
  }
  if (rec.severity !== undefined && rec.severity !== null) {
    if (typeof rec.severity !== 'string' || !VALID_SEVERITIES.has(rec.severity as ArchRuleSeverity)) {
      throw new EngineApiError(400, 'bad_param', `rules[${idx}].severity không hợp lệ`)
    }
    out.severity = rec.severity as ArchRuleSeverity
  }
  const name = assertOptionalString(rec.name, `rules[${idx}].name`, 256)
  if (name !== undefined) out.name = name
  const comment = assertNullableString(rec.comment, `rules[${idx}].comment`, 2000)
  if (comment !== undefined) out.comment = comment
  if (rec.edge_types !== undefined && rec.edge_types !== null) {
    if (!Array.isArray(rec.edge_types) || rec.edge_types.length > MAX_EDGE_TYPES) {
      throw new EngineApiError(400, 'bad_param', `rules[${idx}].edge_types không hợp lệ`)
    }
    out.edge_types = [...new Set(rec.edge_types.map((e) => assertCleanString(e, `rules[${idx}].edge_types`, 64)))]
  }
  if (rec.direct_only !== undefined) {
    if (typeof rec.direct_only !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', `rules[${idx}].direct_only không hợp lệ`)
    }
    out.direct_only = rec.direct_only
  }
  if (rec.enabled !== undefined) {
    if (typeof rec.enabled !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', `rules[${idx}].enabled không hợp lệ`)
    }
    out.enabled = rec.enabled
  }
  const from = sanitizeMatcher(rec.from, `rules[${idx}].from`)
  if (from !== undefined) out.from = from
  const to = sanitizeMatcher(rec.to, `rules[${idx}].to`)
  if (to !== undefined) out.to = to
  const mod = sanitizeMatcher(rec.module, `rules[${idx}].module`)
  if (mod !== undefined) out.module = mod
  const via = sanitizeViaMatcher(rec.via, `rules[${idx}].via`)
  if (via !== undefined) out.via = via
  const threshold = sanitizeThreshold(rec.threshold, `rules[${idx}].threshold`)
  if (threshold !== undefined) out.threshold = threshold
  return out
}

export function sanitizeArchRuleSetInput(raw: unknown): ArchRuleSetPayload & { expected_version?: number } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tập luật kiến trúc không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  let version = 1
  if (rec.version !== undefined && rec.version !== null) {
    if (typeof rec.version !== 'number' || !Number.isSafeInteger(rec.version) || rec.version < 1) {
      throw new EngineApiError(400, 'bad_param', 'version tập luật phải là số nguyên >= 1')
    }
    version = rec.version
  }
  if (!Array.isArray(rec.rules) || rec.rules.length > MAX_RULES) {
    throw new EngineApiError(400, 'bad_param', 'Danh sách luật kiến trúc không hợp lệ')
  }
  const out: ArchRuleSetPayload & { expected_version?: number } = {
    version,
    rules: rec.rules.map((item, idx) => sanitizeArchRuleItem(item, idx))
  }
  const id = assertOptionalString(rec.id, 'rule_set.id', 128)
  if (id !== undefined) out.id = id
  if (rec.rule_set_hash !== undefined && rec.rule_set_hash !== null) {
    out.rule_set_hash = assertHex64(rec.rule_set_hash, 'rule_set_hash')
  }
  const scope = sanitizeArchRuleScope(rec.scope)
  if (scope !== undefined) out.scope = scope
  if (rec.expected_version !== undefined && rec.expected_version !== null) {
    if (typeof rec.expected_version !== 'number' || !Number.isSafeInteger(rec.expected_version) || rec.expected_version < 1) {
      throw new EngineApiError(400, 'bad_param', 'expected_version tập luật không hợp lệ')
    }
    out.expected_version = rec.expected_version
  }
  return out
}

export function sanitizeArchRulesCheckOpts(raw: unknown): ArchRulesCheckOptions {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn kiểm tra luật kiến trúc không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: ArchRulesCheckOptions = {}
  const scope = sanitizeArchRuleScope(rec.scope)
  if (scope !== undefined) out.scope = scope
  if (rec.rule_set !== undefined && rec.rule_set !== null) {
    out.rule_set = sanitizeArchRuleSetInput(rec.rule_set)
  }
  if (rec.baseline !== undefined && rec.baseline !== null) {
    const saved = sanitizeArchBaselineInput(rec.baseline)
    out.baseline = {
      id: saved.id ?? 'inline',
      project_id: 'inline',
      rule_set_hash: saved.rule_set_hash,
      scope_digest: saved.scope_digest ?? saved.rule_set_hash,
      scope: saved.scope,
      violations: saved.violations,
      created_at: 0,
      updated_at: 0
    }
  }
  const baselineId = assertOptionalString(rec.baseline_id ?? rec.baselineId, 'baseline_id', 128)
  if (baselineId !== undefined) out.baseline_id = baselineId
  const reduceDebt = rec.reduce_debt_only ?? rec.reduceDebtOnly
  if (reduceDebt !== undefined) {
    if (typeof reduceDebt !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'reduce_debt_only không hợp lệ')
    }
    out.reduce_debt_only = reduceDebt
  }
  return out
}

export function sanitizeArchBaselineQueryOpts(raw: unknown): ArchBaselineQueryOptions {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn truy vấn baseline kiến trúc không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: ArchBaselineQueryOptions = {}
  const baselineId = assertOptionalString(rec.baseline_id ?? rec.baselineId, 'baseline_id', 128)
  if (baselineId !== undefined) out.baseline_id = baselineId
  const ruleHash = rec.rule_set_hash ?? rec.ruleSetHash
  if (ruleHash !== undefined && ruleHash !== null) {
    out.rule_set_hash = assertHex64(ruleHash, 'rule_set_hash')
  }
  const scopeDigest = rec.scope_digest ?? rec.scopeDigest
  if (scopeDigest !== undefined && scopeDigest !== null) {
    out.scope_digest = assertHex64(scopeDigest, 'scope_digest')
  }
  return out
}

function sanitizeViolationItem(raw: unknown, idx: number): ArchRuleViolation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', `Vi phạm baseline #${idx + 1} không hợp lệ`)
  }
  const rec = raw as Record<string, unknown>
  const stable_id = assertCleanString(rec.stable_id, `violations[${idx}].stable_id`, 1024)
  const rule_id = assertCleanString(rec.rule_id, `violations[${idx}].rule_id`, 128)
  const message = assertCleanString(rec.message, `violations[${idx}].message`, 2000)
  if (typeof rec.rule_kind !== 'string' || !VALID_RULE_KINDS.has(rec.rule_kind as ArchRuleKind)) {
    throw new EngineApiError(400, 'bad_param', `violations[${idx}].rule_kind không hợp lệ`)
  }
  if (typeof rec.granularity !== 'string' || !VALID_GRANULARITIES.has(rec.granularity as ArchRuleGranularity)) {
    throw new EngineApiError(400, 'bad_param', `violations[${idx}].granularity phải là file, folder hoặc block`)
  }
  let severity: ArchRuleSeverity = 'error'
  if (rec.severity !== undefined && rec.severity !== null) {
    if (typeof rec.severity !== 'string' || !VALID_SEVERITIES.has(rec.severity as ArchRuleSeverity)) {
      throw new EngineApiError(400, 'bad_param', `violations[${idx}].severity không hợp lệ`)
    }
    severity = rec.severity as ArchRuleSeverity
  }
  const out: ArchRuleViolation = {
    stable_id,
    rule_id,
    rule_kind: rec.rule_kind as ArchRuleKind,
    severity,
    granularity: rec.granularity as ArchRuleGranularity,
    message
  }
  for (const field of ['reason', 'from_id', 'to_id', 'from_file', 'to_file', 'from_folder', 'to_folder', 'from_block', 'to_block'] as const) {
    const rawVal = rec[field]
    if (rawVal === '') {
      out[field] = null
      continue
    }
    const val = assertNullableString(rawVal, `violations[${idx}].${field}`, 1024)
    if (val !== undefined) out[field] = val
  }
  return out
}

export function sanitizeArchBaselineInput(raw: unknown): ArchBaselineSaveInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Dữ liệu lưu baseline kiến trúc không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const rule_set_hash = assertHex64(rec.rule_set_hash, 'rule_set_hash')
  const scope = sanitizeArchRuleScope(rec.scope) ?? {}
  if (!Array.isArray(rec.violations) || rec.violations.length > MAX_BASELINE_VIOLATIONS) {
    throw new EngineApiError(400, 'bad_param', 'Danh sách vi phạm baseline không hợp lệ')
  }
  const out: ArchBaselineSaveInput = {
    rule_set_hash,
    scope,
    violations: rec.violations.map((item, idx) => sanitizeViolationItem(item, idx))
  }
  const id = assertOptionalString(rec.id, 'baseline.id', 128)
  if (id !== undefined) out.id = id
  if (rec.scope_digest !== undefined && rec.scope_digest !== null) {
    out.scope_digest = assertHex64(rec.scope_digest, 'scope_digest')
  }
  return out
}

export function sanitizeDeadCodeOpts(raw: unknown): DeadCodeQueryOptions {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn dead_code không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: DeadCodeQueryOptions = {}
  if (rec.mode !== undefined && rec.mode !== null) {
    if (typeof rec.mode !== 'string' || !VALID_DEAD_CODE_MODES.has(rec.mode as 'summary' | 'full')) {
      throw new EngineApiError(400, 'bad_param', 'mode dead_code phải là summary hoặc full')
    }
    out.mode = rec.mode as 'summary' | 'full'
  }
  const includeExempted = rec.include_exempted ?? rec.includeExempted
  if (includeExempted !== undefined) {
    if (typeof includeExempted !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'include_exempted không hợp lệ')
    }
    out.include_exempted = includeExempted
  }
  const includeClones = rec.include_clones ?? rec.includeClones
  if (includeClones !== undefined) {
    if (typeof includeClones !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'include_clones không hợp lệ')
    }
    out.include_clones = includeClones
  }
  if (rec.limit !== undefined && rec.limit !== null) {
    if (typeof rec.limit !== 'number' || !Number.isSafeInteger(rec.limit) || rec.limit < 1 || rec.limit > 500) {
      throw new EngineApiError(400, 'bad_param', 'limit dead_code phải trong khoảng 1..500')
    }
    out.limit = rec.limit
  }
  return out
}

async function requestArchRulesEngine<T>(
  handle: EngineHandle,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown
): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${handle.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${handle.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(ARCH_RULES_TIMEOUT_MS)
    })
  } catch (error: unknown) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new EngineApiError(504, 'engine_timeout', 'Kiểm tra luật kiến trúc quá thời gian phản hồi.')
    }
    if (error instanceof TypeError) {
      throw new EngineApiError(503, 'engine_unavailable', 'Không kết nối được engine.')
    }
    throw error
  }
  if (!res.ok) {
    let code = 'http_error'
    let message = `Engine trả về ${res.status} cho ${path}`
    try {
      const parsed = (await res.json()) as { error?: { code?: string; message?: string } }
      code = parsed.error?.code ?? code
      message = parsed.error?.message ?? message
    } catch {
      /* Thân lỗi không phải JSON */
    }
    throw new EngineApiError(res.status, code, message)
  }
  return (await res.json()) as T
}

export function createArchRulesService(deps: {
  handle: () => EngineHandle
  api?: () => ArchRulesEngineBridge
}): ArchRulesService {
  return {
    async getArchRules(rawPid, rawRuleId) {
      const pid = assertArchRulesProjectId(rawPid)
      const ruleId = assertOptionalString(rawRuleId, 'rule_id', 128)
      const bridge = deps.api?.()
      if (typeof bridge?.getArchRules === 'function') {
        return bridge.getArchRules(pid, ruleId)
      }
      const qs = ruleId ? `?rule_id=${encodeURIComponent(ruleId)}` : ''
      return requestArchRulesEngine<ArchRuleSetPayload | null>(
        deps.handle(),
        'GET',
        `/v1/projects/${encodeURIComponent(pid)}/architecture/rules${qs}`
      )
    },

    async saveArchRules(rawPid, rawRuleSet) {
      const pid = assertArchRulesProjectId(rawPid)
      const ruleSet = sanitizeArchRuleSetInput(rawRuleSet)
      const bridge = deps.api?.()
      if (typeof bridge?.saveArchRules === 'function') {
        return bridge.saveArchRules(pid, ruleSet)
      }
      return requestArchRulesEngine<ArchRuleSetPayload>(
        deps.handle(),
        'PUT',
        `/v1/projects/${encodeURIComponent(pid)}/architecture/rules`,
        ruleSet
      )
    },

    async checkArchRules(rawPid, rawOpts) {
      const pid = assertArchRulesProjectId(rawPid)
      const opts = sanitizeArchRulesCheckOpts(rawOpts)
      const bridge = deps.api?.()
      if (typeof bridge?.checkArchRules === 'function') {
        return bridge.checkArchRules(pid, opts)
      }
      return requestArchRulesEngine<ArchRulesCheckResult>(
        deps.handle(),
        'POST',
        `/v1/projects/${encodeURIComponent(pid)}/architecture/rules/check`,
        opts
      )
    },

    async getArchBaseline(rawPid, rawOpts) {
      const pid = assertArchRulesProjectId(rawPid)
      const opts = sanitizeArchBaselineQueryOpts(rawOpts)
      const bridge = deps.api?.()
      if (typeof bridge?.getArchBaseline === 'function') {
        return bridge.getArchBaseline(pid, opts)
      }
      const params = new URLSearchParams()
      if (opts.baseline_id) params.set('baseline_id', opts.baseline_id)
      if (opts.rule_set_hash) params.set('rule_set_hash', opts.rule_set_hash)
      if (opts.scope_digest) params.set('scope_digest', opts.scope_digest)
      const qs = params.toString()
      return requestArchRulesEngine<ArchBaselineRecord | null>(
        deps.handle(),
        'GET',
        `/v1/projects/${encodeURIComponent(pid)}/architecture/baseline${qs ? `?${qs}` : ''}`
      )
    },

    async saveArchBaseline(rawPid, rawBaseline) {
      const pid = assertArchRulesProjectId(rawPid)
      const baseline = sanitizeArchBaselineInput(rawBaseline)
      const bridge = deps.api?.()
      if (typeof bridge?.saveArchBaseline === 'function') {
        return bridge.saveArchBaseline(pid, baseline)
      }
      return requestArchRulesEngine<ArchBaselineRecord>(
        deps.handle(),
        'POST',
        `/v1/projects/${encodeURIComponent(pid)}/architecture/baseline`,
        baseline
      )
    },

    async getDeadCode(rawPid, rawOpts) {
      const pid = assertArchRulesProjectId(rawPid)
      const opts = sanitizeDeadCodeOpts(rawOpts)
      const bridge = deps.api?.()
      if (typeof bridge?.getDeadCodeDetail === 'function') {
        return bridge.getDeadCodeDetail(pid, opts)
      }
      if (typeof bridge?.reportDeadCode === 'function') {
        return bridge.reportDeadCode(pid, opts)
      }
      const params = new URLSearchParams()
      if (opts.mode) params.set('mode', opts.mode)
      if (opts.include_exempted !== undefined) params.set('include_exempted', String(opts.include_exempted))
      if (opts.include_clones !== undefined) params.set('include_clones', String(opts.include_clones))
      if (opts.limit !== undefined) params.set('limit', String(opts.limit))
      const qs = params.toString()
      return requestArchRulesEngine<DeadCodeResult | DeadCodeReport>(
        deps.handle(),
        'GET',
        `/v1/projects/${encodeURIComponent(pid)}/report/dead-code${qs ? `?${qs}` : ''}`
      )
    }
  }
}

/** Helper để `M4.1-int` nối các kênh IPC G035 (Luật kiến trúc, Baseline & Dead code) vào `main/features/graph/ipc.ts`. */
export function registerArchRulesIpc(
  ctx: Pick<IpcContext, 'on' | 'handle' | 'api'> & { rootOf?: IpcContext['rootOf'] },
  opts?: { registerDeadCode?: boolean }
): ArchRulesService {
  const service = createArchRulesService({
    handle: ctx.handle,
    api: ctx.api
  })
  const ensureRegistered = async (pid: unknown): Promise<string> => {
    const safePid = assertArchRulesProjectId(pid)
    if (ctx.rootOf) await ctx.rootOf(safePid)
    return safePid
  }
  ctx.on('graph:arch-rules:get', async (pid: unknown, ruleId?: unknown) =>
    service.getArchRules(await ensureRegistered(pid), ruleId)
  )
  ctx.on('graph:arch-rules:check', async (pid: unknown, checkOpts?: unknown) =>
    service.checkArchRules(await ensureRegistered(pid), checkOpts)
  )
  ctx.on('graph:arch-rules:save', async (pid: unknown, ruleSet: unknown) =>
    service.saveArchRules(await ensureRegistered(pid), ruleSet)
  )
  ctx.on('graph:arch-baseline:get', async (pid: unknown, queryOpts?: unknown) =>
    service.getArchBaseline(await ensureRegistered(pid), queryOpts)
  )
  ctx.on('graph:arch-baseline:save', async (pid: unknown, baseline: unknown) =>
    service.saveArchBaseline(await ensureRegistered(pid), baseline)
  )
  if (opts?.registerDeadCode) {
    ctx.on('graph:dead-code', async (pid: unknown, deadOpts?: unknown) =>
      service.getDeadCode(await ensureRegistered(pid), deadOpts)
    )
  }
  return service
}
