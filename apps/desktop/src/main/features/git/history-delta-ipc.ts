import type { ArchDelta, ArchDeltaRenameCandidate, CochangeCommitRef, CochangePartnerPair, CochangeResult, MissingCochangePartner } from '@nexgraph/contracts/m4-review'
import type {
  GitBusFactorArea,
  GitChangeCouplingPair,
  GitCommitItem,
  GitHistoryData,
  GitHotspotItem,
  GitRewindSnapshotItem
} from '@nexgraph/contracts/m4-views'
import { type EngineApi, EngineApiError } from '../../platform/engine/api'
import type { EngineHandle } from '../../platform/engine/launcher'
import type { IpcContext } from '../../platform/ipc-context'
import { isProtectedRel } from '../../platform/project-fs'

const SAFE_PID_RE = /^[A-Za-z0-9._-]{1,128}$/
const SAFE_GIT_REF_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/+\-~^]{1,256}$/
const SAFE_WINDOW_RE = /^(?!-)[A-Za-z0-9._\-\s:/+]{1,64}$/
const MAX_SCOPE_LEN = 512
const MAX_COCHANGE_FILES = 200

export interface ArchDeltaRequestOpts {
  scope?: string
  base?: string
  head?: string
}

export interface GitHotspotsRequestOpts {
  scope?: string
  window?: string
  maxCommits?: number
  lang?: 'vi' | 'en'
}

export interface CochangePartnersRequestOpts {
  scope?: string
  window?: string
  node?: string
  diffScope?: string
  files?: string[]
  minCoChanges?: number
  minCoupling?: number
  includeHttp?: boolean
}

export function assertHistoryProjectId(pid: unknown): string {
  if (typeof pid !== 'string' || !SAFE_PID_RE.test(pid) || pid === '.' || pid === '..') {
    throw new EngineApiError(400, 'bad_param', 'Mã dự án không hợp lệ.')
  }
  return pid
}

export function validateGitRef(raw: unknown, label = 'Git ref'): string {
  if (typeof raw !== 'string') {
    throw new EngineApiError(400, 'invalid_ref', `${label} không hợp lệ.`)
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
    throw new EngineApiError(400, 'invalid_ref', `${label} không hợp lệ hoặc có ký tự bị cấm.`)
  }
  return trimmed
}

export function sanitizeOptionalGitRef(raw: unknown, label = 'Git ref'): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string' && !raw.trim()) return undefined
  return validateGitRef(raw, label)
}

export function sanitizeScope(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') {
    throw new EngineApiError(400, 'bad_param', 'Phạm vi so sánh không hợp lệ.')
  }
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.length > MAX_SCOPE_LEN || trimmed.includes('\0')) {
    throw new EngineApiError(400, 'bad_param', 'Phạm vi so sánh không hợp lệ.')
  }
  const normalized = trimmed.replace(/\\/g, '/')
  if (normalized.split('/').some((seg) => seg === '..')) {
    throw new EngineApiError(400, 'bad_param', 'Phạm vi không được chứa tham chiếu ra ngoài thư mục dự án.')
  }
  return trimmed
}

export function sanitizeWindow(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') {
    throw new EngineApiError(400, 'bad_param', 'Cửa sổ thời gian không hợp lệ.')
  }
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.includes('\0') || !SAFE_WINDOW_RE.test(trimmed)) {
    throw new EngineApiError(400, 'bad_param', 'Cửa sổ thời gian không hợp lệ.')
  }
  return trimmed
}

function sanitizeRelFile(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0') || raw.length > 1024) {
    throw new EngineApiError(400, 'bad_param', 'Đường dẫn tệp không hợp lệ.')
  }
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!cleaned || cleaned.startsWith('/') || cleaned.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new EngineApiError(400, 'bad_param', 'Đường dẫn tương đối không hợp lệ.')
  }
  if (isProtectedRel(cleaned)) {
    throw new EngineApiError(403, 'protected_path', 'Đường dẫn nằm trong danh sách bảo vệ.')
  }
  return cleaned
}

export function sanitizeArchDeltaOpts(raw: unknown): ArchDeltaRequestOpts {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn so sánh kiến trúc không hợp lệ.')
  }
  const rec = raw as Record<string, unknown>
  const scope = sanitizeScope(rec.scope)
  const base = sanitizeOptionalGitRef(rec.base, 'Mốc base')
  const head = sanitizeOptionalGitRef(rec.head, 'Mốc head')
  return {
    ...(scope ? { scope } : {}),
    ...(base ? { base } : {}),
    ...(head ? { head } : {})
  }
}

export function sanitizeGitHotspotsOpts(raw: unknown): GitHotspotsRequestOpts {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn lịch sử Git không hợp lệ.')
  }
  const rec = raw as Record<string, unknown>
  const scope = sanitizeScope(rec.scope)
  const window = sanitizeWindow(rec.window)
  let maxCommits: number | undefined
  if (rec.maxCommits !== undefined && rec.maxCommits !== null) {
    if (typeof rec.maxCommits !== 'number' || !Number.isFinite(rec.maxCommits)) {
      throw new EngineApiError(400, 'bad_param', 'maxCommits không hợp lệ.')
    }
    maxCommits = Math.max(1, Math.min(2000, Math.trunc(rec.maxCommits)))
  }
  const lang = rec.lang === 'en' ? 'en' : rec.lang === 'vi' ? 'vi' : undefined
  return {
    ...(scope ? { scope } : {}),
    ...(window ? { window } : {}),
    ...(maxCommits !== undefined ? { maxCommits } : {}),
    ...(lang ? { lang } : {})
  }
}

export function sanitizeCochangeOpts(raw: unknown): CochangePartnersRequestOpts {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn đồng thay đổi không hợp lệ.')
  }
  const rec = raw as Record<string, unknown>
  const out: CochangePartnersRequestOpts = {}
  const scope = sanitizeScope(rec.scope)
  if (scope) out.scope = scope
  const window = sanitizeWindow(rec.window)
  if (window) out.window = window
  if (rec.node !== undefined && rec.node !== null) {
    if (typeof rec.node !== 'string' || !rec.node.trim() || rec.node.includes('\0') || rec.node.length > 1024) {
      throw new EngineApiError(400, 'bad_param', 'Mã nút không hợp lệ.')
    }
    out.node = rec.node.trim()
  }
  if (rec.diffScope !== undefined && rec.diffScope !== null) {
    if (typeof rec.diffScope !== 'string' || !rec.diffScope.trim() || rec.diffScope.includes('\0') || rec.diffScope.length > 2048) {
      throw new EngineApiError(400, 'bad_param', 'diffScope không hợp lệ.')
    }
    out.diffScope = rec.diffScope.trim()
  }
  if (rec.files !== undefined && rec.files !== null) {
    if (!Array.isArray(rec.files) || rec.files.length > MAX_COCHANGE_FILES) {
      throw new EngineApiError(400, 'bad_param', 'Danh sách tệp không hợp lệ.')
    }
    out.files = rec.files.map(sanitizeRelFile)
  }
  if (rec.minCoChanges !== undefined && rec.minCoChanges !== null) {
    if (typeof rec.minCoChanges !== 'number' || !Number.isSafeInteger(rec.minCoChanges) || rec.minCoChanges < 1 || rec.minCoChanges > 100) {
      throw new EngineApiError(400, 'bad_param', 'minCoChanges không hợp lệ.')
    }
    out.minCoChanges = rec.minCoChanges
  }
  if (rec.minCoupling !== undefined && rec.minCoupling !== null) {
    if (typeof rec.minCoupling !== 'number' || !Number.isFinite(rec.minCoupling) || rec.minCoupling < 0 || rec.minCoupling > 1) {
      throw new EngineApiError(400, 'bad_param', 'minCoupling không hợp lệ.')
    }
    out.minCoupling = rec.minCoupling
  }
  if (rec.includeHttp !== undefined) {
    if (typeof rec.includeHttp !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'includeHttp không hợp lệ.')
    }
    out.includeHttp = rec.includeHttp
  }
  return out
}

function isAllowedRel(rel: unknown): rel is string {
  return typeof rel === 'string' && rel.length > 0 && !isProtectedRel(rel)
}

function extractRelFromRef(ref: string): string {
  const m = /^(?:file|dir|directory|folder|module|package|pkg):(.+)$/i.exec(ref)
  return m ? m[1] : ref
}

function isAllowedBlockRef(ref: unknown): boolean {
  if (typeof ref !== 'string' || !ref.trim()) return false
  const rel = extractRelFromRef(ref.trim())
  return rel.length > 0 && !isProtectedRel(rel)
}

function sanitizeBlockItem(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const block = raw as Record<string, unknown>
  if (!isAllowedBlockRef(block.id)) return null
  if (typeof block.label === 'string' && block.label.trim() && isProtectedRel(block.label.trim())) {
    return null
  }
  if (Array.isArray(block.files)) {
    const safeFiles = block.files.filter((f): f is string => isAllowedRel(f))
    if (block.files.length > 0 && safeFiles.length === 0) return null
    if (safeFiles.length !== block.files.length) {
      return { ...block, files: safeFiles }
    }
  }
  return block
}

function isAllowedDeltaLink(link: unknown): boolean {
  if (!link || typeof link !== 'object' || Array.isArray(link)) return false
  const rec = link as Record<string, unknown>
  return isAllowedBlockRef(rec.from) && isAllowedBlockRef(rec.to)
}

function normalizeCommitRef(raw: Record<string, unknown>): CochangeCommitRef {
  const sha = typeof raw.sha === 'string' ? raw.sha : ''
  const files = Array.isArray(raw.files) ? raw.files.filter(isAllowedRel) : undefined
  return {
    sha,
    ...(typeof raw.short_sha === 'string' ? { short_sha: raw.short_sha } : { short_sha: sha.slice(0, 7) }),
    subject: typeof raw.subject === 'string' ? raw.subject : (typeof raw.message === 'string' ? raw.message : ''),
    ...(typeof raw.timestamp === 'number' || typeof raw.timestamp === 'string' ? { timestamp: raw.timestamp } : {}),
    ...(typeof raw.author === 'string' ? { author: raw.author } : {}),
    ...(files ? { files } : {})
  }
}

export function normalizeArchDeltaPayload(raw: Record<string, unknown>): ArchDelta & { comparable?: boolean } {
  const rawRenames = Array.isArray(raw.renames) ? (raw.renames as Record<string, unknown>[]) : undefined
  const renames: ArchDeltaRenameCandidate[] | undefined = rawRenames
    ? rawRenames
        .filter((r) => isAllowedRel(r.old_path) && isAllowedRel(r.new_path))
        .map((r) => ({
          old_path: String(r.old_path),
          new_path: String(r.new_path),
          old_symbol: typeof r.old_symbol === 'string' ? r.old_symbol : null,
          new_symbol: typeof r.new_symbol === 'string' ? r.new_symbol : null,
          confidence: typeof r.confidence === 'string' ? r.confidence : 'unique',
          evidence: typeof r.evidence === 'string' ? r.evidence : null
        }))
    : undefined

  const filterBlocks = (arr: unknown): ArchDelta['added_blocks'] =>
    Array.isArray(arr)
      ? (arr.map(sanitizeBlockItem).filter((b): b is Record<string, unknown> => b !== null) as unknown as ArchDelta['added_blocks'])
      : []

  const filterLinks = <T>(arr: unknown): T[] =>
    Array.isArray(arr) ? (arr.filter(isAllowedDeltaLink) as T[]) : []

  const addedBlocks = filterBlocks(raw.added_blocks)
  const removedBlocks = filterBlocks(raw.removed_blocks)
  const changedBlocks = filterBlocks(raw.changed_blocks) as unknown as ArchDelta['changed_blocks']
  const addedLinks = filterLinks<ArchDelta['added_links'][number]>(raw.added_links)
  const removedLinks = filterLinks<ArchDelta['removed_links'][number]>(raw.removed_links)
  const changedLinks = filterLinks<ArchDelta['changed_links'][number]>(raw.changed_links)
  const newReverseLinks = filterLinks<NonNullable<ArchDelta['new_reverse_links']>[number]>(raw.new_reverse_links)
  const hasCycleLinksArray = Array.isArray(raw.new_cycle_links)
  const newCycleLinks = filterLinks<NonNullable<ArchDelta['new_cycle_links']>[number]>(raw.new_cycle_links)
  const rawSummary = (raw.summary && typeof raw.summary === 'object' ? raw.summary : {}) as Record<string, unknown>

  const rawSymbolChanges = Array.isArray(raw.symbol_changes) ? (raw.symbol_changes as Record<string, unknown>[]) : undefined
  const symbolChanges = rawSymbolChanges
    ? rawSymbolChanges
        .filter((item) => (item.file == null || isAllowedRel(item.file)) && (item.old_file == null || isAllowedRel(item.old_file)))
        .map((item) => ({
          status: (typeof item.status === 'string' ? item.status : 'modified') as 'added' | 'removed' | 'modified' | 'moved' | 'renamed',
          label: String(item.label ?? ''),
          ...(typeof item.qualified_name === 'string' ? { qualified_name: item.qualified_name } : {}),
          file: typeof item.file === 'string' ? item.file : null,
          old_file: typeof item.old_file === 'string' ? item.old_file : null,
          block_id: typeof item.block_id === 'string' ? item.block_id : null
        }))
    : undefined

  const newCycleLink = hasCycleLinksArray ? newCycleLinks.length > 0 : Boolean(raw.new_cycle_link)

  return {
    base_commit: typeof raw.base_commit === 'string' ? raw.base_commit : null,
    head_commit: typeof raw.head_commit === 'string' ? raw.head_commit : null,
    base_sha: typeof raw.base_sha === 'string' ? raw.base_sha : (typeof raw.base_commit === 'string' ? raw.base_commit : null),
    head_sha: typeof raw.head_sha === 'string' ? raw.head_sha : (typeof raw.head_commit === 'string' ? raw.head_commit : null),
    status: typeof raw.status === 'string' ? raw.status : 'ok',
    ...(typeof raw.comparable === 'boolean' ? { comparable: raw.comparable } : {}),
    partial_reason: typeof raw.partial_reason === 'string' ? raw.partial_reason : null,
    scope: typeof raw.scope === 'string' ? raw.scope : null,
    base_source: (raw.base_source === 'snapshot' || raw.base_source === 'git_show' ? raw.base_source : 'empty'),
    head_source: (raw.head_source === 'snapshot' ? 'snapshot' : 'current'),
    ...(renames !== undefined ? { renames } : {}),
    added_blocks: addedBlocks,
    removed_blocks: removedBlocks,
    changed_blocks: changedBlocks,
    added_links: addedLinks,
    removed_links: removedLinks,
    changed_links: changedLinks,
    new_reverse_links: newReverseLinks,
    new_cycle_link: newCycleLink,
    new_cycle_links: newCycleLinks,
    ...(symbolChanges !== undefined ? { symbol_changes: symbolChanges } : {}),
    ...(Array.isArray(raw.capability_changes) ? { capability_changes: raw.capability_changes as ArchDelta['capability_changes'] } : {}),
    summary: {
      added_blocks: addedBlocks.length,
      removed_blocks: removedBlocks.length,
      changed_blocks: changedBlocks.length,
      added_links: addedLinks.length,
      removed_links: removedLinks.length,
      changed_links: changedLinks.length,
      new_reverse_links: newReverseLinks.length,
      new_cycle_links: hasCycleLinksArray
        ? newCycleLinks.length
        : (typeof rawSummary.new_cycle_links === 'number' ? rawSummary.new_cycle_links : 0)
    }
  }
}

export function normalizeCochangePayload(raw: Record<string, unknown>): CochangeResult {
  const source =
    raw.cochange && typeof raw.cochange === 'object' && !Array.isArray(raw.cochange)
      ? (raw.cochange as Record<string, unknown>)
      : raw

  const rawPairs = Array.isArray(source.pairs) ? (source.pairs as Record<string, unknown>[]) : []
  const pairs: CochangePartnerPair[] = rawPairs
    .filter((p) => isAllowedRel(p.file_a) && isAllowedRel(p.file_b))
    .map((p) => {
      const changesA = typeof p.changes_a === 'number' ? p.changes_a : 0
      const changesB = typeof p.changes_b === 'number' ? p.changes_b : 0
      const maxDenom = typeof p.max_denom === 'number' ? p.max_denom : Math.max(changesA, changesB)
      const coChanges = typeof p.co_changes === 'number' ? p.co_changes : 0
      const couplingMax =
        typeof p.coupling_max === 'number'
          ? p.coupling_max
          : typeof p.coupling === 'number'
            ? p.coupling
            : maxDenom > 0
              ? Number((coChanges / maxDenom).toFixed(4))
              : 0
      return {
        file_a: String(p.file_a),
        file_b: String(p.file_b),
        co_changes: coChanges,
        changes_a: changesA,
        changes_b: changesB,
        max_denom: maxDenom,
        coupling_max: couplingMax,
        ...(typeof p.coupling_pct === 'number' ? { coupling_pct: p.coupling_pct } : {}),
        ...(typeof p.cross_cluster === 'boolean' ? { cross_cluster: p.cross_cluster } : {}),
        ...(typeof p.hidden_dependency === 'boolean' ? { hidden_dependency: p.hidden_dependency } : {}),
        ...(Array.isArray(p.shared_commits)
          ? { shared_commits: (p.shared_commits as Record<string, unknown>[]).map(normalizeCommitRef) }
          : {})
      }
    })

  const rawMissing = Array.isArray(source.missing_partners) ? (source.missing_partners as Record<string, unknown>[]) : []
  const missingPartners: MissingCochangePartner[] = rawMissing
    .filter((m) => isAllowedRel(m.changed_file) && isAllowedRel(m.partner_file))
    .map((m) => {
      const changesChanged = typeof m.changes_changed === 'number' ? m.changes_changed : 0
      const changesPartner = typeof m.changes_partner === 'number' ? m.changes_partner : 0
      const maxDenom = typeof m.max_denom === 'number' ? m.max_denom : Math.max(changesChanged, changesPartner)
      const coChanges = typeof m.co_changes === 'number' ? m.co_changes : 0
      const couplingMax =
        typeof m.coupling_max === 'number'
          ? m.coupling_max
          : maxDenom > 0
            ? Number((coChanges / maxDenom).toFixed(4))
            : 0
      return {
        changed_file: String(m.changed_file),
        partner_file: String(m.partner_file),
        co_changes: coChanges,
        changes_changed: changesChanged,
        changes_partner: changesPartner,
        max_denom: maxDenom,
        coupling_max: couplingMax,
        shared_commits: Array.isArray(m.shared_commits)
          ? (m.shared_commits as Record<string, unknown>[]).map(normalizeCommitRef)
          : [],
        ...(typeof m.cross_cluster === 'boolean' ? { cross_cluster: m.cross_cluster } : {}),
        is_graph_edge: false
      }
    })

  const rawCommits = Array.isArray(source.commits) ? (source.commits as Record<string, unknown>[]) : []
  const commits = rawCommits.map(normalizeCommitRef)
  const rawWindow = source.window && typeof source.window === 'object' ? (source.window as Record<string, unknown>) : undefined

  return {
    status: typeof source.status === 'string' ? source.status : 'ok',
    reason: typeof source.reason === 'string' ? source.reason : null,
    ...(rawWindow
      ? {
          window: {
            since: typeof rawWindow.since === 'string' ? rawWindow.since : null,
            until: typeof rawWindow.until === 'string' ? rawWindow.until : null,
            window_days: typeof rawWindow.window_days === 'number' ? rawWindow.window_days : null,
            ...(typeof rawWindow.commit_count === 'number' ? { commit_count: rawWindow.commit_count } : {})
          }
        }
      : {}),
    ...(typeof source.min_co_changes === 'number' ? { min_co_changes: source.min_co_changes } : {}),
    ...(typeof source.min_coupling === 'number' ? { min_coupling: source.min_coupling } : {}),
    pairs,
    missing_partners: missingPartners,
    coupling_max:
      typeof source.coupling_max === 'number'
        ? source.coupling_max
        : pairs.length > 0
          ? pairs[0].coupling_max
          : null,
    commits
  }
}

export function normalizeGitHotspotsPayload(raw: Record<string, unknown>): GitHistoryData {
  if (!raw.has_git) {
    return {
      has_git: false,
      reason: typeof raw.reason === 'string' ? raw.reason : null,
      head_sha: null,
      branch: typeof raw.branch === 'string' ? raw.branch : null,
      shallow_clone: Boolean(raw.shallow_clone),
      history_limited: Boolean(raw.history_limited),
      history_limit_reason: typeof raw.history_limit_reason === 'string' ? raw.history_limit_reason : null,
      window: typeof raw.window === 'string' ? raw.window : null,
      commits: [],
      hotspots: [],
      bus_factor: [],
      change_coupling: [],
      snapshots: [],
      rewind_timeline: [],
      stats: {
        total_commits: 0,
        total_authors: 0,
        total_files: 0,
        hotspot_count: 0,
        at_risk_areas: 0,
        coupling_pairs: 0,
        snapshots_count: 0
      },
      confidence: 'EXTRACTED',
      evidence: []
    }
  }

  const rawTimeline = Array.isArray(raw.timeline)
    ? (raw.timeline as Record<string, unknown>[])
    : Array.isArray(raw.commits)
      ? (raw.commits as Record<string, unknown>[])
      : []

  const commits: GitCommitItem[] = rawTimeline.map((t) => ({
    sha: String(t.sha ?? ''),
    ...(typeof t.short_sha === 'string' ? { short_sha: t.short_sha } : {}),
    author: String(t.author ?? 'unknown'),
    timestamp: (typeof t.timestamp === 'number' || typeof t.timestamp === 'string' ? t.timestamp : ''),
    subject: String(t.subject ?? t.message ?? ''),
    ...(typeof t.files_changed === 'number' ? { files_changed: t.files_changed } : {}),
    ...(typeof t.insertions === 'number' ? { insertions: t.insertions } : {}),
    ...(typeof t.deletions === 'number' ? { deletions: t.deletions } : {}),
    ...(Array.isArray(t.files) ? { files: t.files.filter(isAllowedRel) } : {})
  }))

  const rawHotspots = Array.isArray(raw.hotspots) ? (raw.hotspots as Record<string, unknown>[]) : []
  const topShallow = Boolean(raw.shallow_clone)
  const topLimited = Boolean(raw.history_limited)
  const topLimitReason = typeof raw.history_limit_reason === 'string' ? raw.history_limit_reason : null

  const hotspots: GitHotspotItem[] = rawHotspots
    .filter((h) => isAllowedRel(h.file))
    .map((h) => {
      const topAuthors = Array.isArray(h.top_authors) ? h.top_authors.map(String) : []
      return {
        file: String(h.file),
        commits: typeof h.commits === 'number' ? h.commits : Number(h.commits_count ?? 0),
        complexity: Number(h.complexity ?? 1),
        score: typeof h.score === 'number' ? h.score : Number(h.hotspot_score ?? 0),
        ...(typeof h.churn === 'number' ? { churn: h.churn } : {}),
        ...(typeof h.insertions === 'number' ? { insertions: h.insertions } : {}),
        ...(typeof h.deletions === 'number' ? { deletions: h.deletions } : {}),
        ...(typeof h.authors_count === 'number' ? { authors_count: h.authors_count } : {}),
        primary_author:
          typeof h.primary_author === 'string'
            ? h.primary_author
            : (topAuthors[0] ?? null),
        last_changed_at:
          typeof h.last_changed_at === 'number' || typeof h.last_changed_at === 'string'
            ? h.last_changed_at
            : (typeof h.last_modified === 'string' && h.last_modified ? h.last_modified : null),
        line: typeof h.line === 'number' ? h.line : 1,
        confidence: 'EXTRACTED' as const,
        shallow_clone: typeof h.shallow_clone === 'boolean' ? h.shallow_clone : topShallow,
        history_limited: typeof h.history_limited === 'boolean' ? h.history_limited : topLimited,
        history_limit_reason: typeof h.history_limit_reason === 'string' ? h.history_limit_reason : topLimitReason,
        coupling_max: typeof h.coupling_max === 'number' ? h.coupling_max : null,
        max_denom: typeof h.max_denom === 'number' ? h.max_denom : null,
        ...(h.role_summary && typeof h.role_summary === 'object' ? { role_summary: h.role_summary as Record<string, number> } : {}),
        ...(typeof h.session_edits === 'number' ? { session_edits: h.session_edits } : {}),
        ...(typeof h.community_id === 'number' || h.community_id === null ? { community_id: h.community_id } : {}),
        ...(typeof h.community_label === 'string' || h.community_label === null ? { community_label: h.community_label } : {}),
        ...(h.trend === 'up' || h.trend === 'down' || h.trend === 'flat' || h.trend === null ? { trend: h.trend } : {})
      }
    })

  const rawBus = Array.isArray(raw.bus_factor) ? (raw.bus_factor as Record<string, unknown>[]) : []
  const busFactor: GitBusFactorArea[] = rawBus.map((a) => ({
    area: String(a.area ?? ''),
    total_commits: typeof a.total_commits === 'number' ? a.total_commits : 0,
    ...(typeof a.files_count === 'number' ? { files_count: a.files_count } : {}),
    primary_owner: String(a.primary_owner ?? a.primary_author ?? ''),
    primary_share_pct: Number(a.primary_share_pct ?? 0),
    contributors_count: Number(a.contributors_count ?? 0),
    at_risk: Boolean(a.at_risk),
    contributors: Array.isArray(a.contributors)
      ? (a.contributors as Record<string, unknown>[]).map((c) => ({
          author: String(c.author ?? ''),
          commits: Number(c.commits ?? 0),
          share_pct: Number(c.share_pct ?? 0)
        }))
      : [],
    ...(Array.isArray(a.files) ? { files: a.files.filter(isAllowedRel) } : {})
  }))

  const rawCoupling = Array.isArray(raw.change_coupling) ? (raw.change_coupling as Record<string, unknown>[]) : []
  const changeCoupling: GitChangeCouplingPair[] = rawCoupling
    .filter((p) => isAllowedRel(p.file_a) && isAllowedRel(p.file_b))
    .map((p) => {
      const commitsA = typeof p.commits_a === 'number' ? p.commits_a : undefined
      const commitsB = typeof p.commits_b === 'number' ? p.commits_b : undefined
      const coChanges = Number(p.co_changes ?? 0)
      const maxDenom =
        typeof p.max_denom === 'number'
          ? p.max_denom
          : commitsA !== undefined && commitsB !== undefined
            ? Math.max(commitsA, commitsB)
            : undefined
      const couplingMax =
        typeof p.coupling_max === 'number'
          ? p.coupling_max
          : maxDenom && maxDenom > 0
            ? Number((coChanges / maxDenom).toFixed(4))
            : undefined
      return {
        file_a: String(p.file_a),
        file_b: String(p.file_b),
        co_changes: coChanges,
        ...(commitsA !== undefined ? { commits_a: commitsA } : {}),
        ...(commitsB !== undefined ? { commits_b: commitsB } : {}),
        coupling_pct: Number(p.coupling_pct ?? p.support_pct ?? 0),
        ...(maxDenom !== undefined ? { max_denom: maxDenom } : {}),
        ...(couplingMax !== undefined ? { coupling_max: couplingMax } : {}),
        ...(typeof p.cross_cluster === 'boolean' ? { cross_cluster: p.cross_cluster } : {}),
        ...(typeof p.hidden_dependency === 'boolean' ? { hidden_dependency: p.hidden_dependency } : {}),
        ...(Array.isArray(p.shared_commits)
          ? {
              shared_commits: (p.shared_commits as Record<string, unknown>[]).map((c) => ({
                sha: String(c.sha ?? ''),
                subject: String(c.subject ?? c.message ?? ''),
                ...(typeof c.timestamp === 'number' || typeof c.timestamp === 'string' ? { timestamp: c.timestamp } : {})
              }))
            }
          : {}),
        confidence: 'EXTRACTED' as const
      }
    })

  const rawSnapshots = Array.isArray(raw.snapshots) ? (raw.snapshots as Record<string, unknown>[]) : []
  const snapshots = rawSnapshots.map((s) => ({
    id: Number(s.id ?? 0),
    commit_sha: String(s.commit_sha ?? ''),
    created_at: Number(s.created_at ?? 0)
  }))
  const rewindTimeline: GitRewindSnapshotItem[] = Array.isArray(raw.rewind_timeline)
    ? (raw.rewind_timeline as GitRewindSnapshotItem[])
    : rawSnapshots.map((s) => ({
        snapshot: {
          id: Number(s.id ?? 0),
          commit_sha: String(s.commit_sha ?? ''),
          created_at: Number(s.created_at ?? 0)
        },
        label: typeof s.short_sha === 'string' ? s.short_sha : String(s.commit_sha ?? '').slice(0, 7),
        ...(typeof s.blocks_count === 'number' ? { blocks_count: s.blocks_count } : {}),
        ...(typeof s.links_count === 'number' ? { links_count: s.links_count } : {}),
        delta:
          s.delta_from_previous && typeof s.delta_from_previous === 'object'
            ? normalizeArchDeltaPayload(s.delta_from_previous as Record<string, unknown>)
            : null
      }))

  const rawStats = raw.stats && typeof raw.stats === 'object' ? (raw.stats as Record<string, unknown>) : {}
  const rawEvidence = Array.isArray(raw.evidence) ? (raw.evidence as Array<{ file?: string; line?: number; label?: string }>) : []
  const cochange =
    raw.cochange && typeof raw.cochange === 'object' && !Array.isArray(raw.cochange)
      ? normalizeCochangePayload(raw.cochange as Record<string, unknown>)
      : null

  return {
    has_git: true,
    head_sha: typeof raw.head_sha === 'string' ? raw.head_sha : null,
    branch: typeof raw.branch === 'string' ? raw.branch : null,
    shallow_clone: topShallow || hotspots.some((h) => h.shallow_clone === true),
    history_limited: topLimited || hotspots.some((h) => h.history_limited === true),
    history_limit_reason: topLimitReason,
    window: typeof raw.window === 'string' ? raw.window : null,
    commits,
    hotspots,
    bus_factor: busFactor,
    change_coupling: changeCoupling,
    ...(cochange ? { cochange } : {}),
    snapshots,
    rewind_timeline: rewindTimeline,
    stats: {
      total_commits: typeof rawStats.total_commits === 'number' ? rawStats.total_commits : commits.length,
      total_authors: typeof rawStats.total_authors === 'number' ? rawStats.total_authors : Number(rawStats.contributors ?? 0),
      total_files: typeof rawStats.total_files === 'number' ? rawStats.total_files : Number(rawStats.files ?? hotspots.length),
      hotspot_count: typeof rawStats.hotspot_count === 'number' ? rawStats.hotspot_count : hotspots.length,
      at_risk_areas: typeof rawStats.at_risk_areas === 'number' ? rawStats.at_risk_areas : busFactor.filter((a) => a.at_risk).length,
      coupling_pairs: typeof rawStats.coupling_pairs === 'number' ? rawStats.coupling_pairs : changeCoupling.length,
      snapshots_count: typeof rawStats.snapshots_count === 'number' ? rawStats.snapshots_count : snapshots.length,
      ...(typeof rawStats.window_days === 'number' ? { window_days: rawStats.window_days } : {})
    },
    confidence: 'EXTRACTED',
    evidence: rawEvidence
      .filter((e) => isAllowedRel(e.file))
      .map((e) => ({
        file: String(e.file),
        line: typeof e.line === 'number' ? e.line : 1,
        label: typeof e.label === 'string' ? e.label : undefined
      }))
  }
}

async function requestEngine<T>(
  handle: EngineHandle,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  timeoutMs = 30_000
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

export interface HistoryDeltaService {
  getArchDelta(pid: string, opts?: ArchDeltaRequestOpts): Promise<ArchDelta>
  getGitHotspots(pid: string, opts?: GitHotspotsRequestOpts): Promise<GitHistoryData>
  getCochangePartners(pid: string, opts?: CochangePartnersRequestOpts): Promise<CochangeResult>
}

type HistoryDeltaEngineBridge = Partial<EngineApi>

export function createHistoryDeltaService(
  depsOrHandle: (() => EngineHandle) | { handle: () => EngineHandle; api?: () => HistoryDeltaEngineBridge }
): HistoryDeltaService {
  const getHandle = typeof depsOrHandle === 'function' ? depsOrHandle : depsOrHandle.handle
  const getApi = typeof depsOrHandle === 'function' ? undefined : depsOrHandle.api

  return {
    async getArchDelta(pid, opts = {}) {
      const projectId = assertHistoryProjectId(pid)
      const safe = sanitizeArchDeltaOpts(opts)
      const bridge = getApi?.()
      if (typeof bridge?.archDelta === 'function') {
        const raw = await bridge.archDelta(projectId, safe)
        return normalizeArchDeltaPayload(raw as unknown as Record<string, unknown>)
      }
      const params = new URLSearchParams()
      if (safe.scope) params.set('scope', safe.scope)
      if (safe.base) params.set('base', safe.base)
      if (safe.head) params.set('head', safe.head)
      const qs = params.toString()
      const raw = await requestEngine<Record<string, unknown>>(
        getHandle(),
        'GET',
        `/v1/projects/${encodeURIComponent(projectId)}/architecture/delta${qs ? `?${qs}` : ''}`
      )
      return normalizeArchDeltaPayload(raw)
    },

    async getGitHotspots(pid, opts = {}) {
      const projectId = assertHistoryProjectId(pid)
      const safe = sanitizeGitHotspotsOpts(opts)
      const bridge = getApi?.()
      if (typeof bridge?.getGitHotspots === 'function') {
        const raw = await bridge.getGitHotspots(projectId, safe)
        return normalizeGitHotspotsPayload(raw as unknown as Record<string, unknown>)
      }
      const params = new URLSearchParams()
      if (safe.scope) params.set('scope', safe.scope)
      if (safe.window) params.set('window', safe.window)
      if (safe.maxCommits !== undefined) params.set('max_commits', String(safe.maxCommits))
      if (safe.lang) params.set('lang', safe.lang)
      const qs = params.toString()
      const raw = await requestEngine<Record<string, unknown>>(
        getHandle(),
        'GET',
        `/v1/projects/${encodeURIComponent(projectId)}/git/hotspots${qs ? `?${qs}` : ''}`
      )
      return normalizeGitHotspotsPayload(raw)
    },

    async getCochangePartners(pid, opts = {}) {
      const projectId = assertHistoryProjectId(pid)
      const safe = sanitizeCochangeOpts(opts)
      const bridge = getApi?.()
      if (safe.node || safe.diffScope) {
        const body: Record<string, unknown> = {
          include_cochange: true
        }
        if (safe.node) body.node = safe.node
        if (safe.diffScope) body.diff_scope = safe.diffScope
        if (safe.scope) body.scope = safe.scope
        if (safe.window) body.window = safe.window
        if (safe.files?.length) body.files = safe.files
        if (safe.minCoChanges !== undefined) body.min_co_changes = safe.minCoChanges
        if (safe.minCoupling !== undefined) body.min_coupling = safe.minCoupling
        if (safe.includeHttp !== undefined) body.include_http = safe.includeHttp
        const raw = await requestEngine<Record<string, unknown>>(
          getHandle(),
          'POST',
          `/v1/projects/${encodeURIComponent(projectId)}/impact`,
          body
        )
        return normalizeCochangePayload(raw)
      }

      if (typeof bridge?.getCochange === 'function') {
        const raw = await bridge.getCochange(projectId, safe)
        return normalizeCochangePayload(raw as unknown as Record<string, unknown>)
      }

      const body: Record<string, unknown> = {}
      if (safe.files?.length) body.files = safe.files
      if (safe.scope) body.scope = safe.scope
      if (safe.window) body.window = safe.window
      if (safe.minCoChanges !== undefined) body.min_co_changes = safe.minCoChanges
      if (safe.minCoupling !== undefined) body.min_coupling = safe.minCoupling
      const raw = await requestEngine<Record<string, unknown>>(
        getHandle(),
        'POST',
        `/v1/projects/${encodeURIComponent(projectId)}/cochange`,
        body
      )
      return normalizeCochangePayload(raw)
    }
  }
}

/** Helper để `M4.1-int` nối các kênh IPC G036 vào `main/features/git/ipc.ts`. */
export function registerHistoryDeltaIpc(
  ctx: Pick<IpcContext, 'on' | 'onTrusted' | 'handle'> & { api?: IpcContext['api']; rootOf?: IpcContext['rootOf'] }
): void {
  const service = createHistoryDeltaService({ handle: ctx.handle, api: ctx.api })
  const ensureRegistered = async (pid: unknown): Promise<string> => {
    const safePid = assertHistoryProjectId(pid)
    if (ctx.rootOf) await ctx.rootOf(safePid)
    return safePid
  }
  ctx.onTrusted('git:arch-delta', async (pid: unknown, opts?: unknown) =>
    service.getArchDelta(await ensureRegistered(pid), sanitizeArchDeltaOpts(opts))
  )
  ctx.onTrusted('git:hotspots', async (pid: unknown, opts?: unknown) =>
    service.getGitHotspots(await ensureRegistered(pid), sanitizeGitHotspotsOpts(opts))
  )
  ctx.onTrusted('git:cochange-partners', async (pid: unknown, opts?: unknown) =>
    service.getCochangePartners(await ensureRegistered(pid), sanitizeCochangeOpts(opts))
  )
}
