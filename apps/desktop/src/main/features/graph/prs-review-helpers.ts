import type { PrDetail, PrFilterOptions, PrList } from '@nexgraph/contracts/graph-types'
import type {
  ArchRuleViolation,
  PrConflictMatrixCell,
  PrDiffTourHunk,
  PrDiffTourResult,
  PrHunkKind,
  PrReviewGoal,
  PrRiskBreakdownItem,
  PrTriageItem,
  PrTriageResult,
  ReadPrHunkInput
} from '@nexgraph/contracts/m4-review'
import { type EngineApi, EngineApiError } from '../../platform/engine/api'
import type { EngineHandle } from '../../platform/engine/launcher'
import type { IpcContext } from '../../platform/ipc-context'
import { isProtectedRel } from '../../platform/project-fs'

const SAFE_GIT_REF_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/+\-~^]{1,256}$/
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/
const HEX64_RE = /^[0-9a-f]{64}$/
const SAFE_VIEW_RE = /^[a-z0-9_]{1,64}$/
const SAFE_REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,140}$/

const VALID_PR_STATES = new Set(['open', 'closed', 'all'] as const)
const VALID_REVIEW_GOALS = new Set<PrReviewGoal>(['impact', 'correctness', 'security', 'tests'])
const VALID_IMPACT_VIEWS = new Set(['default', 'review_first'] as const)
const VALID_HUNK_KINDS = new Set<PrHunkKind>(['signature', 'body', 'format', 'lockfile'])

const MAX_SECTIONS = 16
const MAX_PR_LIMIT = 100
const PR_REVIEW_TIMEOUT_MS = 30_000

export interface SanitizedTriagePrsOpts extends PrFilterOptions {
  repo?: string
  sections?: string[] | string
  fetchDiffs?: boolean
  allowDegradedAvailability?: boolean
}

export interface SanitizedPrImpactOpts {
  repo?: string
  repoKey?: string
  sections?: string[] | string
  view?: 'default' | 'review_first'
  goal?: PrReviewGoal
  includeHidden?: boolean
  baseSha?: string
  headSha?: string
}

export interface SanitizedPrDiffTourOpts {
  pr_number?: number
  repo?: string
  repo_key?: string
  base_sha?: string
  head_sha?: string
  goal?: PrReviewGoal
  include_hidden?: boolean
}

export interface PrImpactDetailResult extends PrDetail {
  risk_breakdown?: PrRiskBreakdownItem[]
  unmeasured_factors?: string[]
  diff_tour?: PrDiffTourResult | null
  arch_rule_violations?: ArchRuleViolation[]
}

export interface PrMarkHunkReadResult {
  project_id: string
  repo_key: string
  base_sha: string
  head_sha: string
  file_path: string
  hunk_digest: string
  read: boolean
  read_at?: number | null
}

type PrReviewEngineBridge = Partial<EngineApi> & {
  triagePrs?: (pid: string, opts?: SanitizedTriagePrsOpts) => Promise<PrTriageResult>
  getPrImpact?: (pid: string, prNumber: number, opts?: SanitizedPrImpactOpts) => Promise<PrImpactDetailResult>
  getPrDiffTour?: (pid: string, opts?: SanitizedPrDiffTourOpts) => Promise<PrDiffTourResult>
  markPrHunkRead?: (pid: string, input: ReadPrHunkInput) => Promise<PrMarkHunkReadResult>
}

export interface PrReviewService {
  triagePrs(pid: unknown, rawOpts?: unknown): Promise<PrTriageResult>
  getPrImpact(pid: unknown, rawPrNumber: unknown, rawOpts?: unknown): Promise<PrImpactDetailResult>
  getPrDiffTour(pid: unknown, rawOpts?: unknown): Promise<PrDiffTourResult>
  markPrHunkRead(pid: unknown, rawInput: unknown): Promise<PrMarkHunkReadResult>
}

export function assertPrReviewProjectId(pid: unknown): string {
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

function assertCleanText(raw: unknown, label: string, maxLen = 1024): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0') || raw.length > maxLen) {
    throw new EngineApiError(400, 'bad_param', `${label} không hợp lệ`)
  }
  return raw.trim()
}

export function sanitizePrGitRef(raw: unknown, label = 'Git ref'): string {
  if (typeof raw !== 'string') {
    throw new EngineApiError(400, 'invalid_ref', `${label} không hợp lệ`)
  }
  const trimmed = raw.trim()
  if (
    !trimmed ||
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

export function sanitizePrGitSha(raw: unknown, label = 'Git SHA'): string {
  const ref = sanitizePrGitRef(raw, label).toLowerCase()
  if (!GIT_SHA_RE.test(ref)) {
    throw new EngineApiError(400, 'invalid_ref', `${label} phải là Git SHA hex 40 đến 64 ký tự`)
  }
  return ref
}

export function sanitizePrRelPath(raw: unknown, label = 'Đường dẫn tệp'): string {
  const text = assertCleanText(raw, label, 1024)
  if (text.startsWith('/') || text.startsWith('\\') || (process.platform === 'win32' && text.includes(':'))) {
    throw new EngineApiError(400, 'bad_param', `${label} phải là đường dẫn tương đối trong dự án`)
  }
  if (/^[A-Za-z]:/.test(text)) {
    throw new EngineApiError(400, 'bad_param', `${label} phải là đường dẫn tương đối trong dự án`)
  }
  const cleaned = text.replace(/\\/g, '/').replace(/^\.\//, '')
  if (
    !cleaned ||
    cleaned === '.' ||
    cleaned.startsWith('/') ||
    cleaned.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')
  ) {
    throw new EngineApiError(400, 'bad_param', `${label} không hợp lệ`)
  }
  if (isProtectedRel(cleaned)) {
    throw new EngineApiError(403, 'protected_path', `Đường dẫn được bảo vệ: ${cleaned}`)
  }
  return cleaned
}

export function sanitizePrHunkDigest(raw: unknown): string {
  const cleaned = assertCleanText(raw, 'hunk_digest', 64).toLowerCase()
  if (!HEX64_RE.test(cleaned)) {
    throw new EngineApiError(400, 'bad_param', 'hunk_digest phải là chuỗi SHA-256 hex 64 ký tự')
  }
  return cleaned
}

export function sanitizePrRepoKey(raw: unknown): string {
  const cleaned = assertCleanText(raw, 'repo_key', 255)
  if (cleaned.includes('..') || /[\r\n]/.test(cleaned)) {
    throw new EngineApiError(400, 'bad_param', 'repo_key không hợp lệ')
  }
  return cleaned
}

export function sanitizePrNumber(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > 1_000_000_000) {
    throw new EngineApiError(400, 'bad_param', 'Số pull request không hợp lệ')
  }
  return raw
}

function sanitizeSections(raw: unknown): string[] | string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    if (trimmed.includes('\0') || trimmed.length > 256 || !/^[A-Za-z0-9_,\s-]+$/.test(trimmed)) {
      throw new EngineApiError(400, 'bad_param', 'Tham số sections không hợp lệ')
    }
    return trimmed
  }
  if (Array.isArray(raw)) {
    if (raw.length > MAX_SECTIONS) {
      throw new EngineApiError(400, 'bad_param', 'Danh sách sections quá dài')
    }
    const list: string[] = []
    for (const item of raw) {
      const clean = assertCleanText(item, 'sections', 64)
      if (!SAFE_VIEW_RE.test(clean)) {
        throw new EngineApiError(400, 'bad_param', 'Phần tử sections không hợp lệ')
      }
      if (!list.includes(clean)) list.push(clean)
    }
    return list.length > 0 ? list : undefined
  }
  throw new EngineApiError(400, 'bad_param', 'Tham số sections không hợp lệ')
}

export function sanitizeTriagePrsOpts(raw?: unknown): SanitizedTriagePrsOpts {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn triage_prs không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: SanitizedTriagePrsOpts = {}

  if (rec.state !== undefined && rec.state !== null) {
    if (typeof rec.state !== 'string' || !VALID_PR_STATES.has(rec.state as 'open' | 'closed' | 'all')) {
      throw new EngineApiError(400, 'bad_param', 'Trạng thái PR phải là open, closed hoặc all')
    }
    out.state = rec.state as 'open' | 'closed' | 'all'
  }
  if (rec.base !== undefined && rec.base !== null && (typeof rec.base !== 'string' || rec.base.trim())) {
    out.base = sanitizePrGitRef(rec.base, 'Nhánh base')
  }
  const wrongBase = rec.wrongBase ?? rec.wrong_base
  if (wrongBase !== undefined && wrongBase !== null) {
    if (typeof wrongBase !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn wrongBase không hợp lệ')
    }
    out.wrongBase = wrongBase
  }
  if (rec.limit !== undefined && rec.limit !== null) {
    if (typeof rec.limit !== 'number' || !Number.isSafeInteger(rec.limit) || rec.limit < 1 || rec.limit > MAX_PR_LIMIT) {
      throw new EngineApiError(400, 'bad_param', 'limit PR phải nằm trong khoảng 1..100')
    }
    out.limit = rec.limit
  }
  if (rec.repo !== undefined && rec.repo !== null) {
    const repo = assertCleanText(rec.repo, 'repo', 255)
    if (!SAFE_REPO_RE.test(repo)) {
      throw new EngineApiError(400, 'bad_param', 'Tên kho GitHub phải có dạng owner/repo')
    }
    out.repo = repo
  }
  const sections = sanitizeSections(rec.sections)
  if (sections !== undefined) out.sections = sections
  const fetchDiffs = rec.fetch_diffs ?? rec.fetchDiffs
  if (fetchDiffs !== undefined && fetchDiffs !== null) {
    if (typeof fetchDiffs !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'fetch_diffs phải là boolean')
    }
    out.fetchDiffs = fetchDiffs
  }
  const allowDegraded = rec.allow_degraded_availability ?? rec.allowDegradedAvailability
  if (allowDegraded !== undefined && allowDegraded !== null) {
    if (typeof allowDegraded !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'allow_degraded_availability phải là boolean')
    }
    out.allowDegradedAvailability = allowDegraded
  }
  return out
}

export function sanitizePrImpactOpts(rawPrNumber: unknown, rawOpts?: unknown): { prNumber: number; opts: SanitizedPrImpactOpts } {
  const prNumber = sanitizePrNumber(rawPrNumber)
  if (rawOpts === undefined || rawOpts === null) {
    return { prNumber, opts: {} }
  }
  if (typeof rawOpts !== 'object' || Array.isArray(rawOpts)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn get_pr_impact không hợp lệ')
  }
  const rec = rawOpts as Record<string, unknown>
  const opts: SanitizedPrImpactOpts = {}

  const sections = sanitizeSections(rec.sections)
  if (sections !== undefined) opts.sections = sections

  if (rec.view !== undefined && rec.view !== null) {
    if (typeof rec.view !== 'string' || !VALID_IMPACT_VIEWS.has(rec.view as 'default' | 'review_first')) {
      throw new EngineApiError(400, 'bad_param', 'view get_pr_impact phải là default hoặc review_first')
    }
    opts.view = rec.view as 'default' | 'review_first'
  }
  if (rec.goal !== undefined && rec.goal !== null) {
    if (typeof rec.goal !== 'string' || !VALID_REVIEW_GOALS.has(rec.goal as PrReviewGoal)) {
      throw new EngineApiError(400, 'bad_param', 'Mục tiêu review phải là impact, correctness, security hoặc tests')
    }
    opts.goal = rec.goal as PrReviewGoal
  }
  if (rec.repo !== undefined && rec.repo !== null) {
    const repo = assertCleanText(rec.repo, 'repo', 255)
    if (!SAFE_REPO_RE.test(repo)) {
      throw new EngineApiError(400, 'bad_param', 'Tên kho GitHub phải có dạng owner/repo')
    }
    opts.repo = repo
  }
  const repoKey = rec.repo_key ?? rec.repoKey
  if (repoKey !== undefined && repoKey !== null) {
    opts.repoKey = sanitizePrRepoKey(repoKey)
  }
  const includeHidden = rec.include_hidden ?? rec.includeHidden
  if (includeHidden !== undefined && includeHidden !== null) {
    if (typeof includeHidden !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'include_hidden không hợp lệ')
    }
    opts.includeHidden = includeHidden
  }
  const baseSha = rec.base_sha ?? rec.baseSha
  if (baseSha !== undefined && baseSha !== null && (typeof baseSha !== 'string' || baseSha.trim())) {
    opts.baseSha = sanitizePrGitRef(baseSha, 'base_sha')
  }
  const headSha = rec.head_sha ?? rec.headSha
  if (headSha !== undefined && headSha !== null && (typeof headSha !== 'string' || headSha.trim())) {
    opts.headSha = sanitizePrGitRef(headSha, 'head_sha')
  }
  return { prNumber, opts }
}

export function sanitizePrDiffTourOpts(raw?: unknown): SanitizedPrDiffTourOpts {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn getPrDiffTour không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: SanitizedPrDiffTourOpts = {}

  const prNum = rec.pr_number ?? rec.prNumber
  if (prNum !== undefined && prNum !== null) {
    out.pr_number = sanitizePrNumber(prNum)
  }
  if (rec.repo !== undefined && rec.repo !== null) {
    const repo = assertCleanText(rec.repo, 'repo', 255)
    if (!SAFE_REPO_RE.test(repo)) {
      throw new EngineApiError(400, 'bad_param', 'Tên kho GitHub phải có dạng owner/repo')
    }
    out.repo = repo
  }
  const repoKey = rec.repo_key ?? rec.repoKey
  if (repoKey !== undefined && repoKey !== null) {
    out.repo_key = sanitizePrRepoKey(repoKey)
  }
  const baseSha = rec.base_sha ?? rec.baseSha ?? rec.base
  if (baseSha !== undefined && baseSha !== null && (typeof baseSha !== 'string' || baseSha.trim())) {
    out.base_sha = sanitizePrGitRef(baseSha, 'base_sha')
  }
  const headSha = rec.head_sha ?? rec.headSha ?? rec.head
  if (headSha !== undefined && headSha !== null && (typeof headSha !== 'string' || headSha.trim())) {
    out.head_sha = sanitizePrGitRef(headSha, 'head_sha')
  }
  if (rec.goal !== undefined && rec.goal !== null) {
    if (typeof rec.goal !== 'string' || !VALID_REVIEW_GOALS.has(rec.goal as PrReviewGoal)) {
      throw new EngineApiError(400, 'bad_param', 'Mục tiêu tour diff phải là impact, correctness, security hoặc tests')
    }
    out.goal = rec.goal as PrReviewGoal
  }
  const includeHidden = rec.include_hidden ?? rec.includeHidden
  if (includeHidden !== undefined) {
    if (typeof includeHidden !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn include_hidden không hợp lệ')
    }
    out.include_hidden = includeHidden
  }
  return out
}

export function sanitizeReadPrHunkInput(raw: unknown): ReadPrHunkInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Dữ liệu đánh dấu hunk đã đọc không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const projectId = rec.project_id ?? rec.projectId
  const repoKey = sanitizePrRepoKey(rec.repo_key ?? rec.repoKey)
  const baseSha = sanitizePrGitSha(rec.base_sha ?? rec.baseSha, 'base_sha')
  const headSha = sanitizePrGitSha(rec.head_sha ?? rec.headSha, 'head_sha')
  const filePath = sanitizePrRelPath(rec.file_path ?? rec.filePath, 'file_path')
  const hunkDigest = sanitizePrHunkDigest(rec.hunk_digest ?? rec.hunkDigest)
  if (typeof rec.read !== 'boolean') {
    throw new EngineApiError(400, 'bad_param', 'Trạng thái read phải là boolean')
  }
  return {
    ...(projectId !== undefined && projectId !== null ? { project_id: assertPrReviewProjectId(projectId) } : {}),
    repo_key: repoKey,
    base_sha: baseSha,
    head_sha: headSha,
    file_path: filePath,
    hunk_digest: hunkDigest,
    read: rec.read
  }
}

function isSafeDisplayRelPath(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) return false
  const cleaned = raw.trim().replace(/\\/g, '/')
  if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) return false
  if (cleaned.split('/').some((seg) => seg === '..')) return false
  return !isProtectedRel(cleaned)
}

function isOptionalSafePath(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === '') return true
  return isSafeDisplayRelPath(raw)
}

function filterRiskBreakdown(raw: unknown): PrRiskBreakdownItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is PrRiskBreakdownItem => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
    .map((item) => {
      const rec = item as unknown as Record<string, unknown>
      const relPaths = Array.isArray(rec.relative_paths)
        ? rec.relative_paths.filter((p): p is string => isSafeDisplayRelPath(p))
        : undefined
      const evidence = Array.isArray(rec.evidence)
        ? rec.evidence.filter((ev) => {
            if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return false
            const f = (ev as { file?: unknown }).file
            return f == null || isSafeDisplayRelPath(f)
          })
        : undefined
      return {
        ...item,
        ...(relPaths !== undefined ? { relative_paths: relPaths } : {}),
        ...(evidence !== undefined ? { evidence } : {})
      }
    })
}

function filterArchViolations(raw: unknown): ArchRuleViolation[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw.filter((v): v is ArchRuleViolation => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false
    const rec = v as unknown as Record<string, unknown>
    return isOptionalSafePath(rec.from_file) && isOptionalSafePath(rec.to_file)
  })
}

export function normalizePrDiffTourResult(raw: PrDiffTourResult | Record<string, unknown>): PrDiffTourResult {
  const rec = raw as Record<string, unknown>
  const rawHunks = Array.isArray(rec.hunks) ? rec.hunks : []
  const hunks: PrDiffTourHunk[] = rawHunks
    .filter((h): h is PrDiffTourHunk => {
      if (!h || typeof h !== 'object' || Array.isArray(h)) return false
      const item = h as unknown as Record<string, unknown>
      if (!isSafeDisplayRelPath(item.file_path)) return false
      if (item.old_path != null && item.old_path !== '' && !isSafeDisplayRelPath(item.old_path)) return false
      return true
    })
    .map((h, idx) => {
      const kind: PrHunkKind = VALID_HUNK_KINDS.has(h.kind) ? h.kind : 'body'
      const testPaths = Array.isArray(h.test_paths)
        ? h.test_paths.filter((p): p is string => isSafeDisplayRelPath(p))
        : undefined
      return {
        ...h,
        kind,
        order: typeof h.order === 'number' && Number.isFinite(h.order) ? h.order : idx + 1,
        read: Boolean(h.read),
        ...(testPaths !== undefined ? { test_paths: testPaths } : {})
      }
    })

  const rawHiddenHunks = Array.isArray(rec.hidden_hunks) ? rec.hidden_hunks : undefined
  const hiddenHunks = rawHiddenHunks
    ?.filter((h): h is PrDiffTourHunk => {
      if (!h || typeof h !== 'object' || Array.isArray(h)) return false
      const item = h as unknown as Record<string, unknown>
      if (!isSafeDisplayRelPath(item.file_path)) return false
      if (item.old_path != null && item.old_path !== '' && !isSafeDisplayRelPath(item.old_path)) return false
      return true
    })
    .map((h, idx) => {
      const kind: PrHunkKind = VALID_HUNK_KINDS.has(h.kind) ? h.kind : 'body'
      const testPaths = Array.isArray(h.test_paths)
        ? h.test_paths.filter((p): p is string => isSafeDisplayRelPath(p))
        : undefined
      return {
        ...h,
        kind,
        order: typeof h.order === 'number' && Number.isFinite(h.order) ? h.order : idx + 1,
        read: Boolean(h.read),
        ...(testPaths !== undefined ? { test_paths: testPaths } : {})
      }
    })

  const rawHiddenCounts =
    rec.hidden_counts && typeof rec.hidden_counts === 'object' && !Array.isArray(rec.hidden_counts)
      ? (rec.hidden_counts as Record<string, unknown>)
      : null
  const fallbackHiddenFormat = hunks.filter((h) => h.kind === 'format' || (h.hidden_by_default && h.kind !== 'lockfile')).length
  const fallbackHiddenLockfile = hunks.filter((h) => h.kind === 'lockfile').length
  const hiddenFormat =
    typeof rawHiddenCounts?.format === 'number' && Number.isFinite(rawHiddenCounts.format) && rawHiddenCounts.format >= 0
      ? Math.floor(rawHiddenCounts.format)
      : fallbackHiddenFormat
  const hiddenLockfile =
    typeof rawHiddenCounts?.lockfile === 'number' && Number.isFinite(rawHiddenCounts.lockfile) && rawHiddenCounts.lockfile >= 0
      ? Math.floor(rawHiddenCounts.lockfile)
      : fallbackHiddenLockfile
  const fallbackReadCount = hunks.filter((h) => h.read).length
  const readCount =
    typeof rec.read_count === 'number' && Number.isFinite(rec.read_count) && rec.read_count >= 0
      ? Math.floor(rec.read_count)
      : fallbackReadCount
  const totalCount =
    typeof rec.total_count === 'number' && Number.isFinite(rec.total_count) && rec.total_count >= hunks.length
      ? Math.floor(rec.total_count)
      : hunks.length + (rec.include_hidden === false ? hiddenFormat + hiddenLockfile : 0)

  return {
    ...(rec.pr_number !== undefined ? { pr_number: typeof rec.pr_number === 'number' ? rec.pr_number : null } : {}),
    repo_key: typeof rec.repo_key === 'string' ? rec.repo_key : '',
    base_sha: typeof rec.base_sha === 'string' ? rec.base_sha : '',
    head_sha: typeof rec.head_sha === 'string' ? rec.head_sha : '',
    ...(typeof rec.goal === 'string' ? { goal: rec.goal } : {}),
    ...(typeof rec.include_hidden === 'boolean' ? { include_hidden: rec.include_hidden } : {}),
    hunks,
    ...(hiddenHunks && hiddenHunks.length > 0 ? { hidden_hunks: hiddenHunks } : {}),
    hidden_counts: {
      format: hiddenFormat,
      lockfile: hiddenLockfile
    },
    read_count: readCount,
    total_count: totalCount
  }
}

export function normalizePrTriageResult(raw: PrTriageResult | Record<string, unknown>): PrTriageResult {
  const rec = raw as Record<string, unknown>
  const rawItems = Array.isArray(rec.items) ? rec.items : []
  const items: PrTriageItem[] = rawItems
    .filter((it): it is PrTriageItem => Boolean(it && typeof it === 'object' && !Array.isArray(it)))
    .map((it) => {
      const files = Array.isArray(it.pr?.files)
        ? it.pr.files.filter((f): f is string => isSafeDisplayRelPath(f))
        : []
      const archViolations = filterArchViolations(it.arch_rule_violations)
      return {
        ...it,
        pr: {
          ...it.pr,
          files
        },
        risk_breakdown: filterRiskBreakdown(it.risk_breakdown),
        unmeasured_factors: Array.isArray(it.unmeasured_factors) ? it.unmeasured_factors.map(String) : [],
        ...(archViolations !== undefined ? { arch_rule_violations: archViolations } : {})
      }
    })

  const rawMatrix = Array.isArray(rec.conflict_matrix) ? rec.conflict_matrix : []
  const conflict_matrix: PrConflictMatrixCell[] = rawMatrix
    .filter((c): c is PrConflictMatrixCell => Boolean(c && typeof c === 'object' && !Array.isArray(c)))
    .map((c) => {
      const sharedFiles = Array.isArray(c.shared_files)
        ? c.shared_files.filter((f): f is string => isSafeDisplayRelPath(f))
        : []
      const sameCluster = Boolean(c.sameCluster)
      const sharedHunks = typeof c.sharedHunks === 'number' && Number.isFinite(c.sharedHunks) ? Math.max(0, c.sharedHunks) : 0
      return {
        ...c,
        sameCluster,
        sharedHunks,
        shared_files: sharedFiles,
        shared_clusters: Array.isArray(c.shared_clusters) ? c.shared_clusters : [],
        advisory_only: c.advisory_only ?? (sameCluster && sharedHunks === 0)
      }
    })

  return {
    repo: typeof rec.repo === 'string' ? rec.repo : null,
    base: typeof rec.base === 'string' ? rec.base : 'main',
    ...(rec.availability ? { availability: rec.availability as PrTriageResult['availability'] } : {}),
    ...(typeof rec.local_diff_available === 'boolean' ? { local_diff_available: rec.local_diff_available } : {}),
    items,
    conflict_matrix,
    ...(typeof rec.truncated === 'boolean' ? { truncated: rec.truncated } : {}),
    ...(Array.isArray(rec.warnings) ? { warnings: rec.warnings.map(String) } : {})
  }
}

export function normalizePrImpactResult(raw: PrImpactDetailResult | Record<string, unknown>): PrImpactDetailResult {
  const rec = raw as Record<string, unknown>
  const out = { ...(raw as PrImpactDetailResult) }

  if (Array.isArray(rec.changed_files)) {
    out.changed_files = rec.changed_files.filter((f) => {
      if (!f || typeof f !== 'object') return false
      const item = f as { path?: unknown; old_path?: unknown }
      return isSafeDisplayRelPath(item.path) && isOptionalSafePath(item.old_path)
    })
  }
  if (Array.isArray(rec.changed_nodes)) {
    out.changed_nodes = rec.changed_nodes.filter((n) => isOptionalSafePath((n as { file?: unknown })?.file))
  }
  if (Array.isArray(rec.impacted)) {
    out.impacted = rec.impacted.filter((i) => isOptionalSafePath((i as { node?: { file?: unknown } })?.node?.file))
  }
  if (Array.isArray(rec.tests)) {
    out.tests = rec.tests.filter((n) => isOptionalSafePath((n as { file?: unknown })?.file))
  }
  if (Array.isArray(rec.test_gaps)) {
    out.test_gaps = rec.test_gaps.filter((n) => isOptionalSafePath((n as { file?: unknown })?.file))
  }
  if (Array.isArray(rec.stale_docs)) {
    out.stale_docs = rec.stale_docs.filter((s) => isOptionalSafePath((s as { node?: { file?: unknown } })?.node?.file))
  }
  if (Array.isArray(rec.unreferenced)) {
    out.unreferenced = rec.unreferenced.filter((u) => isOptionalSafePath((u as { node?: { file?: unknown } })?.node?.file))
  }
  if (Array.isArray(rec.risk_breakdown)) {
    out.risk_breakdown = filterRiskBreakdown(rec.risk_breakdown)
  }
  if (rec.arch_rule_violations !== undefined) {
    out.arch_rule_violations = filterArchViolations(rec.arch_rule_violations)
  }
  if (rec.diff_tour && typeof rec.diff_tour === 'object') {
    out.diff_tour = normalizePrDiffTourResult(rec.diff_tour as Record<string, unknown>)
  }
  return out
}

export function normalizePrListResult(raw: PrList): PrList {
  return {
    ...raw,
    prs: raw.prs.map((p) => ({
      ...p,
      files: Array.isArray(p.files) ? p.files.filter((f) => isSafeDisplayRelPath(f)) : []
    })),
    conflicts: raw.conflicts.map((c) => ({
      ...c,
      files: Array.isArray(c.files) ? c.files.filter((f) => isSafeDisplayRelPath(f)) : []
    }))
  }
}

async function requestPrReviewEngine<T>(
  handle: EngineHandle,
  method: 'GET' | 'POST',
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
      signal: AbortSignal.timeout(PR_REVIEW_TIMEOUT_MS)
    })
  } catch (error: unknown) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new EngineApiError(504, 'engine_timeout', 'Phân tích pull request quá thời gian phản hồi.')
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

export function createPrReviewService(deps: {
  handle: () => EngineHandle
  api?: () => PrReviewEngineBridge
}): PrReviewService {
  return {
    async triagePrs(rawPid, rawOpts) {
      const pid = assertPrReviewProjectId(rawPid)
      const opts = sanitizeTriagePrsOpts(rawOpts)
      const bridge = deps.api?.()
      if (typeof bridge?.triagePrs === 'function') {
        return normalizePrTriageResult(await bridge.triagePrs(pid, opts))
      }
      if (opts.allowDegradedAvailability !== undefined) {
        const raw = await requestPrReviewEngine<PrTriageResult>(
          deps.handle(),
          'POST',
          `/v1/projects/${encodeURIComponent(pid)}/prs/triage`,
          {
            ...(opts.state ? { state: opts.state } : {}),
            ...(opts.base ? { base: opts.base } : {}),
            ...(opts.wrongBase !== undefined ? { wrong_base: opts.wrongBase } : {}),
            ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
            ...(opts.repo ? { repo: opts.repo } : {}),
            ...(opts.sections !== undefined ? { sections: opts.sections } : {}),
            ...(opts.fetchDiffs !== undefined ? { fetch_diffs: opts.fetchDiffs } : {}),
            allow_degraded_availability: opts.allowDegradedAvailability
          }
        )
        return normalizePrTriageResult(raw)
      }
      const params = new URLSearchParams()
      if (opts.state) params.set('state', opts.state)
      if (opts.base) params.set('base', opts.base)
      if (opts.wrongBase !== undefined) params.set('wrong_base', String(opts.wrongBase))
      if (opts.limit !== undefined) params.set('limit', String(opts.limit))
      if (opts.repo) params.set('repo', opts.repo)
      if (opts.sections !== undefined) {
        params.set('sections', Array.isArray(opts.sections) ? opts.sections.join(',') : opts.sections)
      }
      if (opts.fetchDiffs !== undefined) params.set('fetch_diffs', String(opts.fetchDiffs))
      const qs = params.toString()
      const raw = await requestPrReviewEngine<PrTriageResult>(
        deps.handle(),
        'GET',
        `/v1/projects/${encodeURIComponent(pid)}/prs/triage${qs ? `?${qs}` : ''}`
      )
      return normalizePrTriageResult(raw)
    },

    async getPrImpact(rawPid, rawPrNumber, rawOpts) {
      const pid = assertPrReviewProjectId(rawPid)
      const { prNumber, opts } = sanitizePrImpactOpts(rawPrNumber, rawOpts)
      const bridge = deps.api?.()
      if (typeof bridge?.getPrImpact === 'function') {
        return normalizePrImpactResult(await bridge.getPrImpact(pid, prNumber, opts))
      }
      const params = new URLSearchParams()
      if (opts.sections !== undefined) {
        params.set('sections', Array.isArray(opts.sections) ? opts.sections.join(',') : opts.sections)
      }
      if (opts.view) params.set('view', opts.view)
      if (opts.goal) params.set('goal', opts.goal)
      if (opts.includeHidden !== undefined) params.set('include_hidden', String(opts.includeHidden))
      if (opts.baseSha) params.set('base_sha', opts.baseSha)
      if (opts.headSha) params.set('head_sha', opts.headSha)
      if (opts.repoKey) params.set('repo_key', opts.repoKey)
      if (opts.repo) params.set('repo', opts.repo)
      const qs = params.toString()
      const raw = await requestPrReviewEngine<PrImpactDetailResult>(
        deps.handle(),
        'GET',
        `/v1/projects/${encodeURIComponent(pid)}/prs/${prNumber}/impact${qs ? `?${qs}` : ''}`
      )
      return normalizePrImpactResult(raw)
    },

    async getPrDiffTour(rawPid, rawOpts) {
      const pid = assertPrReviewProjectId(rawPid)
      const opts = sanitizePrDiffTourOpts(rawOpts)
      const bridge = deps.api?.()
      if (typeof bridge?.getPrDiffTour === 'function') {
        return normalizePrDiffTourResult(await bridge.getPrDiffTour(pid, opts))
      }
      const params = new URLSearchParams()
      if (opts.pr_number !== undefined) params.set('pr_number', String(opts.pr_number))
      if (opts.repo_key) params.set('repo_key', opts.repo_key)
      if (opts.base_sha) params.set('base_sha', opts.base_sha)
      if (opts.head_sha) params.set('head_sha', opts.head_sha)
      if (opts.goal) params.set('goal', opts.goal)
      if (opts.include_hidden !== undefined) params.set('include_hidden', String(opts.include_hidden))
      if (opts.repo) params.set('repo', opts.repo)
      const qs = params.toString()
      const path = opts.pr_number !== undefined
        ? `/v1/projects/${encodeURIComponent(pid)}/prs/${opts.pr_number}/diff-tour${qs ? `?${qs}` : ''}`
        : `/v1/projects/${encodeURIComponent(pid)}/prs/diff-tour${qs ? `?${qs}` : ''}`
      const raw = await requestPrReviewEngine<PrDiffTourResult>(deps.handle(), 'GET', path)
      return normalizePrDiffTourResult(raw)
    },

    async markPrHunkRead(rawPid, rawInput) {
      const pid = assertPrReviewProjectId(rawPid)
      const input = sanitizeReadPrHunkInput(rawInput)
      const bridge = deps.api?.()
      if (typeof bridge?.markPrHunkRead === 'function') {
        return bridge.markPrHunkRead(pid, input)
      }
      return requestPrReviewEngine<PrMarkHunkReadResult>(
        deps.handle(),
        'POST',
        `/v1/projects/${encodeURIComponent(pid)}/prs/hunks/read`,
        {
          ...input,
          project_id: pid
        }
      )
    }
  }
}

/** Helper để `M4.3-int` nối các kênh IPC G038 (Ưu tiên PR & Tour đọc diff gắn SHA) vào `main/features/graph/ipc.ts`. */
export function registerPrReviewHelperIpc(
  ctx: Pick<IpcContext, 'on' | 'handle' | 'api'> & { rootOf?: IpcContext['rootOf'] }
): PrReviewService {
  const service = createPrReviewService({
    handle: ctx.handle,
    api: ctx.api
  })
  const ensureRegistered = async (pid: unknown): Promise<string> => {
    const safePid = assertPrReviewProjectId(pid)
    if (ctx.rootOf) await ctx.rootOf(safePid)
    return safePid
  }
  ctx.on('prs:triage', async (pid: unknown, opts?: unknown) =>
    service.triagePrs(await ensureRegistered(pid), opts)
  )
  ctx.on('prs:impact', async (pid: unknown, prNumber: unknown, opts?: unknown) =>
    service.getPrImpact(await ensureRegistered(pid), prNumber, opts)
  )
  ctx.on('prs:diff-tour', async (pid: unknown, prNumberOrOpts?: unknown, opts?: unknown) => {
    const safePid = await ensureRegistered(pid)
    if (typeof prNumberOrOpts === 'number') {
      const merged = opts && typeof opts === 'object' && !Array.isArray(opts)
        ? { ...(opts as Record<string, unknown>), pr_number: prNumberOrOpts }
        : { pr_number: prNumberOrOpts }
      return service.getPrDiffTour(safePid, merged)
    }
    return service.getPrDiffTour(safePid, prNumberOrOpts)
  })
  ctx.on('prs:mark-hunk-read', async (pid: unknown, input: unknown) =>
    service.markPrHunkRead(await ensureRegistered(pid), input)
  )
  return service
}
