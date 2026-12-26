import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type {
  TaintSimulationResult,
  TaintSliceDirection,
  TaintSliceResult,
  TaintTraceResult
} from '@nexgraph/contracts/m3-analysis'
import ignore, { type Ignore } from 'ignore'
import { type EngineApi, EngineApiError } from '../../platform/engine/api'
import type { EngineHandle } from '../../platform/engine/launcher'
import type { IpcContext } from '../../platform/ipc-context'
import { FsError, isProtectedRel, readProjectFileBytes, resolveInside } from '../../platform/project-fs'

const MAX_TAINT_ITEMS = 100
const MAX_TAINT_RULES = 100
const MAX_TAINT_FILES = 500
const MAX_TEXT_OVERRIDES = 20
const MAX_TEXT_OVERRIDE_CHARS = 512_000
const MAX_IGNORE_BYTES = 1024 * 1024
const TAINT_TIMEOUT_MS = 30_000

const VALID_SCOPES = new Set(['project', 'file', 'function'] as const)
const VALID_DIRECTIONS = new Set<TaintSliceDirection>(['backward', 'forward', 'both'])
const DEFAULT_SKIP_DIRS = new Set(['.git', '.nexgraph', '.opencode', 'node_modules', 'build', '.dart_tool'])

const CLOUD_CREDENTIAL_NAMES = [
  /^kubeconfig.*$/i,
  /^.+\.kubeconfig$/i,
  /^service[._-]?account.*\.(json|ya?ml|toml)$/i,
  /^.+[-_]sa[-_]key.*\.json$/i,
  /^gcp-.+\.json$/i
]

export type TaintScope = 'project' | 'file' | 'function'

export interface TaintTraceRequest {
  sources: string[]
  sinks: string[]
  sanitizers?: string[]
  scope?: TaintScope
  files?: string[] | null
  entry?: string | null
  max_depth?: number
  max_paths?: number
  max_iterations?: number
  text_overrides?: Record<string, string> | null
}

export interface TaintSliceRequest {
  file: string
  line: number
  col?: number | null
  direction: TaintSliceDirection
  anchor_binding?: string | null
  text_override?: string | null
}

export interface TaintSimulateRuleInput {
  id: string
  function_name: string
  signature?: string | null
  clears_property_paths?: string[] | null
  enabled: boolean
}

export interface TaintSimulateRequest {
  sources: string[]
  sinks: string[]
  sanitizers?: string[]
  rules: TaintSimulateRuleInput[]
  scope?: TaintScope
  files?: string[] | null
  entry?: string | null
  max_depth?: number
  max_paths?: number
  max_iterations?: number
  text_overrides?: Record<string, string> | null
}

type TaintEngineBridge = Partial<EngineApi> & {
  taintTrace?: (pid: string, body: TaintTraceRequest) => Promise<TaintTraceResult>
  taintSlice?: (pid: string, body: TaintSliceRequest) => Promise<TaintSliceResult>
  taintSimulate?: (pid: string, body: TaintSimulateRequest) => Promise<TaintSimulationResult>
}

export interface TaintService {
  trace(pid: unknown, rawOpts: unknown): Promise<TaintTraceResult>
  slice(pid: unknown, rawOpts: unknown): Promise<TaintSliceResult>
  simulate(pid: unknown, rawOpts: unknown): Promise<TaintSimulationResult>
}

export function assertTaintProjectId(pid: unknown): string {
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

function sanitizeRequiredStringList(
  rawSingle: unknown,
  rawList: unknown,
  label: string,
  maxItems = MAX_TAINT_ITEMS,
  maxLen = 1024
): string[] {
  const result = sanitizeStringList(rawSingle, rawList, label, true, maxItems, maxLen)
  if (!result || result.length === 0) {
    throw new EngineApiError(400, 'bad_param', `Thiếu ${label}`)
  }
  return result
}

function sanitizeStringList(
  rawSingle: unknown,
  rawList: unknown,
  label: string,
  required: boolean,
  maxItems = MAX_TAINT_ITEMS,
  maxLen = 1024
): string[] | undefined {
  let items: unknown[] | undefined
  if (rawList !== undefined && rawList !== null) {
    if (!Array.isArray(rawList) || rawList.length > maxItems) {
      throw new EngineApiError(400, 'bad_param', `${label} không hợp lệ`)
    }
    items = rawList
  } else if (rawSingle !== undefined && rawSingle !== null) {
    items = [rawSingle]
  }
  if (!items) {
    if (required) throw new EngineApiError(400, 'bad_param', `Thiếu ${label}`)
    return undefined
  }
  const cleaned = [...new Set(items.map((entry) => assertCleanString(entry, label, maxLen)))]
  if (required && cleaned.length === 0) {
    throw new EngineApiError(400, 'bad_param', `${label} không được rỗng`)
  }
  return cleaned
}

function sanitizeBoundedInt(
  raw: unknown,
  label: string,
  min: number,
  max: number
): number | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new EngineApiError(400, 'bad_param', `${label} không hợp lệ`)
  }
  return raw
}

function sanitizeTextOverrides(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'text_overrides không hợp lệ')
  }
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > MAX_TEXT_OVERRIDES) {
    throw new EngineApiError(400, 'bad_param', 'Quá nhiều text_overrides')
  }
  const out: Record<string, string> = {}
  for (const [filePath, text] of entries) {
    const cleanPath = assertCleanString(filePath, 'text_overrides.file', 2048)
    if (typeof text !== 'string' || text.includes('\0') || text.length > MAX_TEXT_OVERRIDE_CHARS) {
      throw new EngineApiError(400, 'bad_param', 'Nội dung text_overrides không hợp lệ')
    }
    out[cleanPath] = text
  }
  return entries.length > 0 ? out : undefined
}

function sanitizeCommonTaintParams(rec: Record<string, unknown>): Omit<TaintTraceRequest, 'sources' | 'sinks'> {
  const out: Omit<TaintTraceRequest, 'sources' | 'sinks'> = {}
  const sanitizers = sanitizeStringList(undefined, rec.sanitizers, 'sanitizers', false, MAX_TAINT_ITEMS, 512)
  if (sanitizers !== undefined) out.sanitizers = sanitizers

  if (rec.scope !== undefined && rec.scope !== null) {
    if (typeof rec.scope !== 'string' || !VALID_SCOPES.has(rec.scope as TaintScope)) {
      throw new EngineApiError(400, 'bad_param', 'Phạm vi phân tích taint phải là project, file hoặc function')
    }
    out.scope = rec.scope as TaintScope
  }

  const files = sanitizeStringList(undefined, rec.files, 'files', false, MAX_TAINT_FILES, 2048)
  if (files !== undefined) out.files = files

  if (rec.entry !== undefined && rec.entry !== null) {
    out.entry = assertCleanString(rec.entry, 'entry', 512)
  }

  const maxDepth = sanitizeBoundedInt(rec.max_depth ?? rec.maxDepth, 'max_depth', 1, 32)
  if (maxDepth !== undefined) out.max_depth = maxDepth

  const maxPaths = sanitizeBoundedInt(rec.max_paths ?? rec.maxPaths, 'max_paths', 1, 500)
  if (maxPaths !== undefined) out.max_paths = maxPaths

  const maxIterations = sanitizeBoundedInt(rec.max_iterations ?? rec.maxIterations, 'max_iterations', 4, 500)
  if (maxIterations !== undefined) out.max_iterations = maxIterations

  const textOverrides = sanitizeTextOverrides(rec.text_overrides ?? rec.textOverrides)
  if (textOverrides !== undefined) out.text_overrides = textOverrides

  return out
}

export function sanitizeTaintTraceOpts(raw: unknown): TaintTraceRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn truy vết taint không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const sources = sanitizeRequiredStringList(rec.source, rec.sources, 'sources')
  const sinks = sanitizeRequiredStringList(rec.sink, rec.sinks, 'sinks')
  return {
    sources,
    sinks,
    ...sanitizeCommonTaintParams(rec)
  }
}

export function sanitizeTaintSliceOpts(raw: unknown): TaintSliceRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn cắt lát taint không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const file = assertCleanString(rec.file, 'file', 1024)
  const line = sanitizeBoundedInt(rec.line, 'line', 1, 1_000_000)
  if (line === undefined) {
    throw new EngineApiError(400, 'bad_param', 'Thiếu số dòng cho lát cắt taint')
  }
  const col = sanitizeBoundedInt(rec.col, 'col', 0, 100_000)
  let direction: TaintSliceDirection = 'both'
  if (rec.direction !== undefined && rec.direction !== null) {
    if (typeof rec.direction !== 'string' || !VALID_DIRECTIONS.has(rec.direction as TaintSliceDirection)) {
      throw new EngineApiError(400, 'bad_param', 'Hướng cắt lát phải là backward, forward hoặc both')
    }
    direction = rec.direction as TaintSliceDirection
  }
  const out: TaintSliceRequest = {
    file,
    line,
    direction,
    ...(col !== undefined ? { col } : {})
  }
  const anchorBinding = rec.anchor_binding ?? rec.anchorBinding
  if (anchorBinding !== undefined && anchorBinding !== null) {
    out.anchor_binding = assertCleanString(anchorBinding, 'anchor_binding', 255)
  }
  const textOverride = rec.text_override ?? rec.textOverride
  if (textOverride !== undefined && textOverride !== null) {
    if (typeof textOverride !== 'string' || textOverride.includes('\0') || textOverride.length > MAX_TEXT_OVERRIDE_CHARS) {
      throw new EngineApiError(400, 'bad_param', 'text_override không hợp lệ')
    }
    out.text_override = textOverride
  }
  return out
}

export function sanitizeTaintSimulateOpts(raw: unknown): TaintSimulateRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn mô phỏng What-if không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const sources = sanitizeRequiredStringList(rec.source, rec.sources, 'sources')
  const sinks = sanitizeRequiredStringList(rec.sink, rec.sinks, 'sinks')
  if (!Array.isArray(rec.rules) || rec.rules.length > MAX_TAINT_RULES) {
    throw new EngineApiError(400, 'bad_param', 'Danh sách luật sanitizer mô phỏng không hợp lệ')
  }
  const rules: TaintSimulateRuleInput[] = rec.rules.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new EngineApiError(400, 'bad_param', `Luật sanitizer #${idx + 1} không hợp lệ`)
    }
    const r = item as Record<string, unknown>
    const id = assertCleanString(r.id, `rules[${idx}].id`, 128)
    const functionName = assertCleanString(r.function_name ?? r.functionName, `rules[${idx}].function_name`, 255)
    let signature: string | null | undefined
    if (r.signature !== undefined) {
      signature = r.signature === null ? null : assertCleanString(r.signature, `rules[${idx}].signature`, 512)
    }
    const rawClears = r.clears_property_paths ?? r.clearsPropertyPaths
    let clearsPropertyPaths: string[] | null | undefined
    if (rawClears !== undefined) {
      clearsPropertyPaths =
        rawClears === null
          ? null
          : sanitizeStringList(undefined, rawClears, `rules[${idx}].clears_property_paths`, false, 50, 256)
    }
    if (r.enabled !== undefined && typeof r.enabled !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', `rules[${idx}].enabled không hợp lệ`)
    }
    return {
      id,
      function_name: functionName,
      ...(signature !== undefined ? { signature } : {}),
      ...(clearsPropertyPaths !== undefined ? { clears_property_paths: clearsPropertyPaths } : {}),
      enabled: r.enabled ?? true
    }
  })

  return {
    sources,
    sinks,
    rules,
    ...sanitizeCommonTaintParams(rec)
  }
}

function isCloudCredentialPath(relPath: string): boolean {
  return relPath
    .split(/[/\\]/)
    .some((part) => CLOUD_CREDENTIAL_NAMES.some((pattern) => pattern.test(part)))
}

function hasPathSyntaxIssue(rawPath: string): boolean {
  if (!rawPath || rawPath.includes('\0')) return true
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawPath)) return true
  if (isAbsolute(rawPath)) return true
  if (/^[A-Za-z]:/.test(rawPath) || rawPath.includes(':')) return true
  const parts = rawPath.replace(/\\/g, '/').split('/')
  if (parts.some((p) => p === '..')) return true
  return false
}

function toPosixRelative(root: string, absPath: string): string {
  const realRoot = realpathSync.native(root)
  const rel = relative(realRoot, absPath).split(sep).join('/')
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    throw new EngineApiError(403, 'outside_project', `Đường dẫn nằm ngoài dự án: ${absPath}`)
  }
  return rel
}

function createPolicyIgnoreMatcher(root: string, excludePatterns: readonly string[]): (relPath: string) => boolean {
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32'
  const excludeSpec = ignore({ ignorecase: caseInsensitive }).add([...excludePatterns])
  const dirIgnores = new Map<string, Ignore | null>()

  const getGitignore = (dir: string): Ignore | null => {
    const key = caseInsensitive ? dir.toLowerCase() : dir
    if (dirIgnores.has(key)) return dirIgnores.get(key) ?? null
    let spec: Ignore | null = null
    const relIgnore = dir ? `${dir}/.gitignore` : '.gitignore'
    try {
      const absIgnore = join(realpathSync.native(root), relIgnore)
      if (lstatSync(absIgnore).isFile()) {
        const bytes = readProjectFileBytes(root, relIgnore, MAX_IGNORE_BYTES)
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        spec = ignore({ ignorecase: caseInsensitive }).add(text)
      }
    } catch {
      spec = null
    }
    dirIgnores.set(key, spec)
    return spec
  }

  return (relPath: string): boolean => {
    const clean = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!clean) return true
    const parts = clean.split('/').filter(Boolean)
    if (parts.some((part) => DEFAULT_SKIP_DIRS.has(part.toLowerCase()))) return true
    if (excludeSpec.ignores(clean)) return true
    for (let depth = 0; depth < parts.length; depth++) {
      const dir = parts.slice(0, depth).join('/')
      const sub = parts.slice(depth).join('/')
      const spec = getGitignore(dir)
      if (spec?.ignores(sub)) return true
    }
    return false
  }
}

const policyMatcherCache = new Map<string, { createdAt: number; matcher: (relPath: string) => boolean }>()
const POLICY_MATCHER_TTL_MS = 5_000
const POLICY_MATCHER_MAX = 16

function getCachedPolicyIgnoreMatcher(root: string, excludePatterns: readonly string[]): (relPath: string) => boolean {
  const now = Date.now()
  const key = `${root}\0${excludePatterns.join('\n')}`
  const hit = policyMatcherCache.get(key)
  if (hit && now - hit.createdAt <= POLICY_MATCHER_TTL_MS) return hit.matcher
  const matcher = createPolicyIgnoreMatcher(root, excludePatterns)
  if (policyMatcherCache.size >= POLICY_MATCHER_MAX) {
    const oldest = policyMatcherCache.keys().next().value
    if (oldest !== undefined) policyMatcherCache.delete(oldest)
  }
  policyMatcherCache.set(key, { createdAt: now, matcher })
  return matcher
}

/**
 * Kiểm tra đường dẫn tệp theo cả containment (`resolveInside`) và `SourcePolicy`
 * (chặn `.env`, `.git`, khoá bí mật, credential cloud, symlink thoát root, và `excludePatterns`).
 */
export function assertAllowedTaintPath(
  root: string,
  rawPath: string,
  excludePatterns: readonly string[] = []
): string {
  const trimmed = assertCleanString(rawPath, 'Đường dẫn tệp', 2048)
  const slashNormalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '')
  if (hasPathSyntaxIssue(trimmed)) {
    throw new EngineApiError(403, 'outside_project', `Đường dẫn nằm ngoài dự án: ${trimmed}`)
  }
  if (isProtectedRel(slashNormalized) || isCloudCredentialPath(slashNormalized)) {
    throw new EngineApiError(403, 'protected_source', `Đường dẫn bị loại trừ theo SourcePolicy: ${slashNormalized}`)
  }

  let abs: string
  try {
    abs = resolveInside(root, slashNormalized)
  } catch (error) {
    if (error instanceof FsError) {
      if (error.code === 'protected_path') {
        throw new EngineApiError(403, 'protected_source', error.message)
      }
      throw new EngineApiError(403, 'outside_project', error.message)
    }
    throw error
  }

  const canonicalRel = toPosixRelative(root, abs)
  if (isProtectedRel(canonicalRel) || isCloudCredentialPath(canonicalRel)) {
    throw new EngineApiError(403, 'protected_source', `Đường dẫn bị loại trừ theo SourcePolicy: ${canonicalRel}`)
  }

  const isIgnored = getCachedPolicyIgnoreMatcher(root, excludePatterns)
  if (isIgnored(slashNormalized) || (canonicalRel !== slashNormalized && isIgnored(canonicalRel))) {
    throw new EngineApiError(403, 'protected_source', `Nguồn bị loại trừ theo SourcePolicy: ${canonicalRel}`)
  }
  return canonicalRel
}

function extractCandidatePathFromRef(rawRef: string): string | null {
  const ref = rawRef.trim()
  if (!ref) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) return ref
  if (ref.includes('::')) {
    const prefix = ref.split('::')[0] ?? ''
    // Chỉ coi tiền tố trước `::` là đường dẫn tệp nếu có dấu phân cách thư mục, phần mở rộng, hoặc khớp tệp nhạy cảm
    // (tránh chặn nhầm ký hiệu Rust/C++ như `build::run` hay `dist::compute`).
    if (
      prefix.includes('/') ||
      prefix.includes('\\') ||
      prefix.includes('.') ||
      isProtectedRel(prefix) ||
      isCloudCredentialPath(prefix)
    ) {
      return prefix
    }
    return null
  }
  if (ref.includes('#')) return ref.split('#')[0] ?? ref
  const lineSuffixMatch = /^(.+?):\d+(?::\d+)?$/.exec(ref)
  if (lineSuffixMatch) return lineSuffixMatch[1]
  if (
    ref.includes('/') ||
    ref.includes('\\') ||
    ref.includes('..') ||
    /^[A-Za-z]:/.test(ref) ||
    ref.startsWith('.') ||
    isProtectedRel(ref) ||
    isCloudCredentialPath(ref)
  ) {
    return ref
  }
  return null
}

/**
 * Chặn bypass `SourcePolicy` qua đường dẫn nhúng trong `source`, `sink` hoặc `entry`
 * (ví dụ `.env`, `secret/token.ts::leak`, `../outside.ts:10`, `file:///etc/passwd`).
 */
export function assertAllowedTaintRef(
  root: string,
  rawRef: string,
  excludePatterns: readonly string[] = []
): string {
  const clean = assertCleanString(rawRef, 'Định danh nguồn/đích taint', 1024)
  if (isProtectedRel(clean) || isCloudCredentialPath(clean)) {
    throw new EngineApiError(403, 'protected_source', `Định danh chứa đường dẫn bị bảo vệ: ${clean}`)
  }
  const candidate = extractCandidatePathFromRef(clean)
  if (candidate !== null) {
    assertAllowedTaintPath(root, candidate, excludePatterns)
  }
  return clean
}

function validateTaintPathsWithPolicy(
  root: string,
  req: Pick<TaintTraceRequest, 'sources' | 'sinks' | 'files' | 'entry' | 'text_overrides'>,
  excludePatterns: readonly string[]
): void {
  for (const src of req.sources) {
    assertAllowedTaintRef(root, src, excludePatterns)
  }
  for (const sink of req.sinks) {
    assertAllowedTaintRef(root, sink, excludePatterns)
  }
  if (req.entry) {
    assertAllowedTaintRef(root, req.entry, excludePatterns)
  }
  if (req.files) {
    req.files = req.files.map((f) => assertAllowedTaintPath(root, f, excludePatterns))
  }
  if (req.text_overrides) {
    const normalizedOverrides: Record<string, string> = {}
    for (const [filePath, text] of Object.entries(req.text_overrides)) {
      const cleanRel = assertAllowedTaintPath(root, filePath, excludePatterns)
      normalizedOverrides[cleanRel] = text
    }
    req.text_overrides = normalizedOverrides
  }
}

async function fetchTaintEngine<T>(handle: EngineHandle, path: string, body: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${handle.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${handle.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TAINT_TIMEOUT_MS)
    })
  } catch (error: unknown) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new EngineApiError(504, 'engine_timeout', 'Phân tích taint quá thời gian phản hồi.')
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

async function loadSourceExcludes(api: TaintEngineBridge | undefined, pid: string): Promise<string[]> {
  if (typeof api?.aiSourceExcludes !== 'function') return []
  try {
    const excludes = await api.aiSourceExcludes(pid)
    return Array.isArray(excludes) ? excludes.filter((p): p is string => typeof p === 'string') : []
  } catch (error) {
    if (error instanceof EngineApiError && (error.code === 'not_indexed' || error.code === 'index_running')) {
      return []
    }
    throw error
  }
}

export function createTaintService(deps: {
  handle: () => EngineHandle
  rootOf: (pid: string) => Promise<string>
  api?: () => TaintEngineBridge
}): TaintService {
  const resolveContext = async (rawPid: unknown): Promise<{ pid: string; root: string; excludes: string[]; bridge: TaintEngineBridge | undefined }> => {
    const pid = assertTaintProjectId(rawPid)
    const root = await deps.rootOf(pid)
    const bridge = deps.api?.()
    const excludes = await loadSourceExcludes(bridge, pid)
    return { pid, root, excludes, bridge }
  }

  return {
    async trace(rawPid, rawOpts) {
      const req = sanitizeTaintTraceOpts(rawOpts)
      const { pid, root, excludes, bridge } = await resolveContext(rawPid)
      validateTaintPathsWithPolicy(root, req, excludes)
      if (typeof bridge?.taintTrace === 'function') {
        return bridge.taintTrace(pid, req)
      }
      return fetchTaintEngine<TaintTraceResult>(deps.handle(), `/v1/projects/${encodeURIComponent(pid)}/taint/trace`, req)
    },

    async slice(rawPid, rawOpts) {
      const req = sanitizeTaintSliceOpts(rawOpts)
      const { pid, root, excludes, bridge } = await resolveContext(rawPid)
      req.file = assertAllowedTaintPath(root, req.file, excludes)
      if (typeof bridge?.taintSlice === 'function') {
        return bridge.taintSlice(pid, req)
      }
      return fetchTaintEngine<TaintSliceResult>(deps.handle(), `/v1/projects/${encodeURIComponent(pid)}/taint/slice`, req)
    },

    async simulate(rawPid, rawOpts) {
      const req = sanitizeTaintSimulateOpts(rawOpts)
      const { pid, root, excludes, bridge } = await resolveContext(rawPid)
      validateTaintPathsWithPolicy(root, req, excludes)
      if (typeof bridge?.taintSimulate === 'function') {
        return bridge.taintSimulate(pid, req)
      }
      return fetchTaintEngine<TaintSimulationResult>(deps.handle(), `/v1/projects/${encodeURIComponent(pid)}/taint/simulate`, req)
    }
  }
}

/** Helper để `M3.2-int` nối các kênh `graph:taint-*` vào `main/features/graph/ipc.ts`. */
export function registerTaintIpc(ctx: Pick<IpcContext, 'on' | 'handle' | 'rootOf' | 'api'>): void {
  const service = createTaintService({
    handle: ctx.handle,
    rootOf: ctx.rootOf,
    api: ctx.api
  })
  ctx.on('graph:taint-trace', (pid: unknown, opts: unknown) => service.trace(pid, opts))
  ctx.on('graph:taint-slice', (pid: unknown, opts: unknown) => service.slice(pid, opts))
  ctx.on('graph:taint-simulate', (pid: unknown, opts: unknown) => service.simulate(pid, opts))
}
