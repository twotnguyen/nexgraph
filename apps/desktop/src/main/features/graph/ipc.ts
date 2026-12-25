import type {
  AffectedOptions, AnswerRating, ArchDeltaOptions, ArchViewName, ArchViewOptions, AskOptions, AstRewriteAction, AstRewritePreviewResult, AstRewriteRuleSetInput, AstSearchOptions, AstSearchResult, CallersOptions, CloneOptions, ContextExcerptInput, ContextRequestOptions, CycleOptions, ExplainOptions, FlowQuery, ImpactAnchor, ImpactDiffScope, ImpactOfOptions, MemoryAddOptions, MemoryKind,
  MemoryPatch, MemoryQuery, MemoryStatus, NeighborQuery, PathsOptions, PrFilterOptions, ReadingOrderGoal, SourceAddOptions, TopoOrderDirection, TopoOrderOptions, TopoOrderScope,
  VerifyOptions
} from '@nexgraph/contracts/graph-types'
import type {
  AstRuleDefinition,
  C4ProjectionMode,
  DiagramInputFormat
} from '@nexgraph/contracts/m3-analysis'
import type { C4Level } from '@nexgraph/contracts/m2-views'
import { app, dialog } from 'electron'
import { EngineApiError } from '../../platform/engine/api'
import type { IpcContext } from '../../platform/ipc-context'
import { isProtectedRel, resolveInside } from '../../platform/project-fs'
import { normalizeArchDeltaPayload } from '../git/history-delta-ipc'
import { registerVerifyChangesHelperIpc } from '../indexing/verify-changes-helpers'
import { collectProjectLspDiagnostics } from '../lsp/ipc'
import { registerArchMetricsIpc } from './arch-metrics'
import { registerArchRulesIpc, sanitizeDeadCodeOpts } from './arch-rules-ipc'
import { registerMemoryG030Ipc } from './memory-ipc'
import { registerPrReviewHelperIpc } from './prs-review-helpers'
import { registerTaintIpc } from './taint-ipc'

const MEMORY_STATUSES = new Set<MemoryStatus>(['hieu_luc', 'can_ra_lai', 'het_hieu_luc'])
const MAX_AFFECTED_SEEDS = 100
const MAX_AFFECTED_RELATIONS = 32

function assertProjectId(pid: unknown): string {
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

function assertNonEmptyString(val: unknown, label: string, maxLen = 1024): string {
  if (typeof val !== 'string' || !val.trim() || val.includes('\0') || val.length > maxLen) {
    throw new EngineApiError(400, 'bad_param', `${label} không hợp lệ`)
  }
  return val
}

function sanitizeAffectedOpts(opts: unknown): AffectedOptions {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn truy vấn affected không hợp lệ')
  }
  const raw = opts as Record<string, unknown>
  let seed: string | string[]
  if (typeof raw.seed === 'string') {
    seed = assertNonEmptyString(raw.seed, 'Hạt giống affected')
  } else if (Array.isArray(raw.seed) && raw.seed.length > 0 && raw.seed.length <= MAX_AFFECTED_SEEDS) {
    seed = raw.seed.map((item) => assertNonEmptyString(item, 'Hạt giống affected'))
  } else {
    throw new EngineApiError(400, 'bad_param', 'Hạt giống affected không hợp lệ')
  }

  let depth = 3
  if (raw.depth !== undefined && raw.depth !== null) {
    if (typeof raw.depth !== 'number' || !Number.isFinite(raw.depth)) {
      throw new EngineApiError(400, 'bad_param', 'Độ sâu affected không hợp lệ')
    }
    depth = Math.min(3, Math.max(1, Math.floor(raw.depth)))
  }

  let relation_filter: string | string[] | null | undefined
  if (raw.relation_filter !== undefined) {
    if (raw.relation_filter === null) {
      relation_filter = null
    } else if (typeof raw.relation_filter === 'string') {
      relation_filter = assertNonEmptyString(raw.relation_filter, 'Bộ lọc quan hệ', 256)
    } else if (Array.isArray(raw.relation_filter) && raw.relation_filter.length <= MAX_AFFECTED_RELATIONS) {
      relation_filter = raw.relation_filter.map((item) => assertNonEmptyString(item, 'Bộ lọc quan hệ', 64))
    } else {
      throw new EngineApiError(400, 'bad_param', 'Bộ lọc quan hệ affected không hợp lệ')
    }
  }

  let exclude_hubs: boolean | undefined
  if (raw.exclude_hubs !== undefined) {
    if (typeof raw.exclude_hubs !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn exclude_hubs không hợp lệ')
    }
    exclude_hubs = raw.exclude_hubs
  }

  let exclude_hubs_percentile: number | null | undefined
  if (raw.exclude_hubs_percentile !== undefined) {
    if (raw.exclude_hubs_percentile === null) {
      exclude_hubs_percentile = null
    } else if (
      typeof raw.exclude_hubs_percentile !== 'number' ||
      !Number.isFinite(raw.exclude_hubs_percentile) ||
      raw.exclude_hubs_percentile < 0 ||
      raw.exclude_hubs_percentile > 100
    ) {
      throw new EngineApiError(400, 'bad_param', 'Ngưỡng phân vị exclude_hubs không hợp lệ')
    } else {
      exclude_hubs_percentile = raw.exclude_hubs_percentile
    }
  }

  let include_http: boolean | undefined
  if (raw.include_http !== undefined) {
    if (typeof raw.include_http !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn include_http không hợp lệ')
    }
    include_http = raw.include_http
  }

  return {
    seed,
    depth,
    ...(relation_filter !== undefined ? { relation_filter } : {}),
    ...(exclude_hubs !== undefined ? { exclude_hubs } : {}),
    ...(exclude_hubs_percentile !== undefined ? { exclude_hubs_percentile } : {}),
    ...(include_http !== undefined ? { include_http } : {})
  }
}

const SAFE_DELTA_REF_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/+\-~^]{1,256}$/

function sanitizeArchDeltaRef(raw: unknown, label: string): string {
  if (typeof raw !== 'string') throw new EngineApiError(400, 'invalid_ref', `${label} không hợp lệ`)
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock') ||
    !SAFE_DELTA_REF_RE.test(trimmed)
  ) {
    throw new EngineApiError(400, 'invalid_ref', `${label} không hợp lệ hoặc có ký tự bị cấm`)
  }
  return trimmed
}

function sanitizeArchDeltaOpts(opts?: ArchDeltaOptions): ArchDeltaOptions | undefined {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) return undefined
  const out: ArchDeltaOptions = {}
  if (opts.base !== undefined && opts.base !== null && (typeof opts.base !== 'string' || opts.base.trim())) {
    out.base = sanitizeArchDeltaRef(opts.base, 'Mốc base')
  }
  if (opts.head !== undefined && opts.head !== null && (typeof opts.head !== 'string' || opts.head.trim())) {
    out.head = sanitizeArchDeltaRef(opts.head, 'Mốc head')
  }
  if (opts.scope !== undefined && opts.scope !== null) {
    if (typeof opts.scope !== 'string') throw new EngineApiError(400, 'bad_param', 'Phạm vi scope không hợp lệ')
    const sc = opts.scope.trim()
    if (sc) {
      if (sc.length > 512 || sc.includes('\0') || sc.replace(/\\/g, '/').split('/').some((s) => s === '..')) {
        throw new EngineApiError(400, 'bad_param', 'Phạm vi scope không hợp lệ')
      }
      out.scope = sc
    }
  }
  return Object.keys(out).length ? out : undefined
}

const READING_GOALS = new Set<ReadingOrderGoal>(['learn', 'debug', 'modify'])
const TOPO_SCOPES = new Set<TopoOrderScope>(['file', 'module', 'symbol'])
const PATH_DIRECTIONS = new Set(['out', 'in', 'both'])

function sanitizeExcludeEdgesOpt(raw: unknown): Array<string | [string, string]> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length > 200) {
    throw new EngineApiError(400, 'bad_param', 'Danh sách excludeEdges không hợp lệ')
  }
  const out: Array<string | [string, string]> = []
  for (const entry of raw) {
    if (typeof entry === 'string') {
      out.push(assertNonEmptyString(entry, 'excludeEdge', 1024))
    } else if (Array.isArray(entry) && entry.length === 2) {
      out.push([assertNonEmptyString(entry[0], 'excludeEdge[0]', 1024), assertNonEmptyString(entry[1], 'excludeEdge[1]', 1024)])
    } else {
      throw new EngineApiError(400, 'bad_param', 'Phần tử excludeEdges không hợp lệ')
    }
  }
  return out.length ? out : undefined
}

function sanitizeRelationsOpt(raw: unknown): string[] | string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed || undefined
  }
  if (Array.isArray(raw) && raw.length <= 32) {
    const list = raw.map((item) => assertNonEmptyString(item, 'relation', 64))
    return list.length ? list : undefined
  }
  throw new EngineApiError(400, 'bad_param', 'Tham số relations không hợp lệ')
}

function sanitizePathsOpts(raw: unknown): PathsOptions | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn paths không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: PathsOptions = {}
  if (rec.maxHops !== undefined && rec.maxHops !== null) {
    if (typeof rec.maxHops !== 'number' || !Number.isSafeInteger(rec.maxHops) || rec.maxHops < 1 || rec.maxHops > 6) {
      throw new EngineApiError(400, 'bad_param', 'maxHops không hợp lệ')
    }
    out.maxHops = rec.maxHops
  }
  if (rec.directed !== undefined) {
    if (typeof rec.directed !== 'boolean') throw new EngineApiError(400, 'bad_param', 'directed không hợp lệ')
    out.directed = rec.directed
  }
  if (rec.alternatives !== undefined && rec.alternatives !== null) {
    if (typeof rec.alternatives !== 'number' || !Number.isSafeInteger(rec.alternatives) || rec.alternatives < 1 || rec.alternatives > 5) {
      throw new EngineApiError(400, 'bad_param', 'alternatives phải trong khoảng 1..5')
    }
    out.alternatives = rec.alternatives
  }
  const relations = sanitizeRelationsOpt(rec.relations)
  if (relations !== undefined) out.relations = relations
  if (rec.direction !== undefined && rec.direction !== null) {
    if (typeof rec.direction !== 'string' || !PATH_DIRECTIONS.has(rec.direction)) {
      throw new EngineApiError(400, 'bad_param', 'direction đường đi không hợp lệ')
    }
    out.direction = rec.direction as PathsOptions['direction']
  }
  return Object.keys(out).length ? out : undefined
}

function sanitizeCyclesOpts(raw: unknown): number | CycleOptions | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new EngineApiError(400, 'bad_param', 'limit chu trình không hợp lệ')
    return Math.min(100, Math.max(1, Math.floor(raw)))
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn cycles không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: CycleOptions = {}
  if (rec.limit !== undefined && rec.limit !== null) {
    if (typeof rec.limit !== 'number' || !Number.isFinite(rec.limit)) {
      throw new EngineApiError(400, 'bad_param', 'limit chu trình không hợp lệ')
    }
    out.limit = Math.min(100, Math.max(1, Math.floor(rec.limit)))
  }
  if (rec.scope !== undefined && rec.scope !== null) {
    if (typeof rec.scope !== 'string' || !TOPO_SCOPES.has(rec.scope as TopoOrderScope)) {
      throw new EngineApiError(400, 'bad_param', 'scope chu trình không hợp lệ')
    }
    out.scope = rec.scope as CycleOptions['scope']
  }
  const relations = sanitizeRelationsOpt(rec.relations)
  if (relations !== undefined) out.relations = relations
  const excludeEdges = sanitizeExcludeEdgesOpt(rec.excludeEdges)
  if (excludeEdges !== undefined) out.excludeEdges = excludeEdges
  if (rec.includeDetails !== undefined) {
    if (typeof rec.includeDetails !== 'boolean') throw new EngineApiError(400, 'bad_param', 'includeDetails không hợp lệ')
    out.includeDetails = rec.includeDetails
  }
  if (rec.partialScan !== undefined) {
    if (typeof rec.partialScan !== 'boolean') throw new EngineApiError(400, 'bad_param', 'partialScan không hợp lệ')
    out.partialScan = rec.partialScan
  }
  return Object.keys(out).length ? out : undefined
}

function sanitizeTopoOrder(order: unknown, limit: unknown): { order: TopoOrderDirection; limit: number } {
  if (order !== 'execution' && order !== 'build') {
    throw new EngineApiError(400, 'bad_param', 'Thứ tự đọc phải là execution hoặc build')
  }
  const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : 200
  return { order, limit: Math.min(2000, Math.max(1, n)) }
}

function sanitizeTopoOpts(opts: unknown): TopoOrderOptions | undefined {
  if (opts === undefined || opts === null) return undefined
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn thứ tự đọc không hợp lệ')
  }
  const raw = opts as Record<string, unknown>
  const out: TopoOrderOptions = {}
  if (raw.goal !== undefined && raw.goal !== null) {
    if (typeof raw.goal !== 'string' || !READING_GOALS.has(raw.goal as ReadingOrderGoal)) {
      throw new EngineApiError(400, 'bad_param', 'Mục tiêu đọc phải là learn, debug hoặc modify')
    }
    out.goal = raw.goal as ReadingOrderGoal
  }
  if (raw.flow_id !== undefined && raw.flow_id !== null) {
    if (typeof raw.flow_id !== 'number' || !Number.isSafeInteger(raw.flow_id) || raw.flow_id < 1) {
      throw new EngineApiError(400, 'bad_param', 'flow_id không hợp lệ')
    }
    out.flow_id = raw.flow_id
  }
  if (raw.scope !== undefined && raw.scope !== null) {
    if (typeof raw.scope !== 'string' || !TOPO_SCOPES.has(raw.scope as TopoOrderScope)) {
      throw new EngineApiError(400, 'bad_param', 'scope thứ tự đọc không hợp lệ')
    }
    out.scope = raw.scope as TopoOrderScope
  }
  if (raw.direction !== undefined && raw.direction !== null) {
    if (raw.direction !== 'execution' && raw.direction !== 'build') {
      throw new EngineApiError(400, 'bad_param', 'direction thứ tự đọc phải là execution hoặc build')
    }
    out.direction = raw.direction
  }
  if (raw.excludeTypeOnly !== undefined) {
    if (typeof raw.excludeTypeOnly !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'excludeTypeOnly không hợp lệ')
    }
    out.excludeTypeOnly = raw.excludeTypeOnly
  }
  const excludeEdges = sanitizeExcludeEdgesOpt(raw.excludeEdges)
  if (excludeEdges !== undefined) out.excludeEdges = excludeEdges
  const relations = sanitizeRelationsOpt(raw.relations)
  if (relations !== undefined) out.relations = relations
  return Object.keys(out).length ? out : undefined
}

function sanitizeFlowOpts(
  opts: unknown
): {
  view?: 'bfs' | 'code_order' | 'cross_service' | 'motifs' | 'runtime_diff'
  include_boundaries?: boolean
  depth?: number
  include_guards?: boolean
  include_effects?: boolean
  includeRuntime?: boolean
  runId?: string
  compare?: number
} | undefined {
  if (opts === undefined || opts === null) return undefined
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn luồng không hợp lệ')
  }
  const raw = opts as Record<string, unknown>
  const out: {
    view?: 'bfs' | 'code_order' | 'cross_service' | 'motifs' | 'runtime_diff'
    include_boundaries?: boolean
    depth?: number
    include_guards?: boolean
    include_effects?: boolean
    includeRuntime?: boolean
    runId?: string
    compare?: number
  } = {}
  if (raw.view !== undefined && raw.view !== null) {
    if (
      raw.view !== 'bfs' &&
      raw.view !== 'code_order' &&
      raw.view !== 'cross_service' &&
      raw.view !== 'motifs' &&
      raw.view !== 'runtime_diff'
    ) {
      throw new EngineApiError(400, 'bad_param', 'Chế độ xem luồng phải là bfs, code_order, cross_service, motifs hoặc runtime_diff')
    }
    out.view = raw.view
  }
  if (raw.include_boundaries !== undefined && raw.include_boundaries !== null) {
    if (typeof raw.include_boundaries !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn include_boundaries không hợp lệ')
    }
    out.include_boundaries = raw.include_boundaries
  }
  if (raw.depth !== undefined && raw.depth !== null) {
    if (typeof raw.depth !== 'number' || !Number.isSafeInteger(raw.depth) || raw.depth < 1 || raw.depth > 20) {
      throw new EngineApiError(400, 'bad_param', 'Độ sâu luồng không hợp lệ')
    }
    out.depth = raw.depth
  }
  if (raw.include_guards !== undefined && raw.include_guards !== null) {
    if (typeof raw.include_guards !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn include_guards không hợp lệ')
    }
    out.include_guards = raw.include_guards
  }
  if (raw.include_effects !== undefined && raw.include_effects !== null) {
    if (typeof raw.include_effects !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn include_effects không hợp lệ')
    }
    out.include_effects = raw.include_effects
  }
  if (raw.includeRuntime !== undefined && raw.includeRuntime !== null) {
    if (typeof raw.includeRuntime !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn includeRuntime không hợp lệ')
    }
    out.includeRuntime = raw.includeRuntime
  }
  if (raw.runId !== undefined && raw.runId !== null) {
    out.runId = assertNonEmptyString(raw.runId, 'runId', 128)
  }
  if (raw.compare !== undefined && raw.compare !== null) {
    if (typeof raw.compare !== 'number' || !Number.isSafeInteger(raw.compare) || raw.compare < 1) {
      throw new EngineApiError(400, 'bad_param', 'compare flow_id không hợp lệ')
    }
    out.compare = raw.compare
  }
  return Object.keys(out).length ? out : undefined
}

function sanitizeSectionsOpt(raw: unknown): string[] | string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed || undefined
  }
  if (Array.isArray(raw)) {
    const list = raw
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0 && x.length <= 64)
      .map((x) => x.trim())
    return list.length ? list : undefined
  }
  throw new EngineApiError(400, 'bad_param', 'Tham số sections không hợp lệ')
}

function sanitizeStatsOpts(opts: unknown): { sections?: string[] | string } | undefined {
  if (opts === undefined || opts === null) return undefined
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn stats không hợp lệ')
  }
  const sections = sanitizeSectionsOpt((opts as Record<string, unknown>).sections)
  return sections !== undefined ? { sections } : undefined
}

function sanitizeNodeOpts(
  opts: unknown
): { sections?: string[] | string; anchor?: string; readingLevel?: 'plain' | 'technical' } | undefined {
  if (opts === undefined || opts === null) return undefined
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn get_node không hợp lệ')
  }
  const raw = opts as Record<string, unknown>
  const out: { sections?: string[] | string; anchor?: string; readingLevel?: 'plain' | 'technical' } = {}
  const sections = sanitizeSectionsOpt(raw.sections)
  if (sections !== undefined) out.sections = sections
  if (raw.anchor !== undefined && raw.anchor !== null) {
    out.anchor = assertNonEmptyString(raw.anchor, 'Neo nút')
  }
  if (raw.readingLevel !== undefined && raw.readingLevel !== null) {
    if (raw.readingLevel !== 'plain' && raw.readingLevel !== 'technical') {
      throw new EngineApiError(400, 'bad_param', 'readingLevel phải là plain hoặc technical')
    }
    out.readingLevel = raw.readingLevel
  }
  return Object.keys(out).length ? out : undefined
}

function sanitizeImplementationOpts(opts: unknown): { node: string; line?: number; argCount?: number } {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new EngineApiError(400, 'bad_param', 'Thiếu thông tin truy vấn implementations')
  }
  const raw = opts as Record<string, unknown>
  const node = assertNonEmptyString(raw.node, 'Mã nút')
  const out: { node: string; line?: number; argCount?: number } = { node }
  if (raw.line !== undefined && raw.line !== null) {
    if (typeof raw.line !== 'number' || !Number.isSafeInteger(raw.line) || raw.line < 1) {
      throw new EngineApiError(400, 'bad_param', 'Số dòng không hợp lệ')
    }
    out.line = raw.line
  }
  if (raw.argCount !== undefined && raw.argCount !== null) {
    if (typeof raw.argCount !== 'number' || !Number.isSafeInteger(raw.argCount) || raw.argCount < 0) {
      throw new EngineApiError(400, 'bad_param', 'Số tham số không hợp lệ')
    }
    out.argCount = raw.argCount
  }
  return out
}

function sanitizeSemanticTwinOpts(opts: unknown): { nodeId?: string; file?: string } {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new EngineApiError(400, 'bad_param', 'Thiếu nodeId hoặc file cho Semantic Twin')
  }
  const raw = opts as Record<string, unknown>
  const nodeId = typeof raw.nodeId === 'string' && raw.nodeId.trim() ? raw.nodeId.trim() : undefined
  const file = typeof raw.file === 'string' && raw.file.trim() ? raw.file.trim() : undefined
  if (Boolean(nodeId) === Boolean(file) || nodeId?.includes('\0') || file?.includes('\0')) {
    throw new EngineApiError(400, 'bad_param', 'Phải cung cấp đúng một trong hai: nodeId hoặc file')
  }
  return nodeId ? { nodeId } : { file }
}

function sanitizeSymbolProfileOpts(
  opts: unknown
): { nodeId?: string; label?: string; file?: string; kind?: string; anchor?: string; readingLevel?: 'plain' | 'technical' } {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new EngineApiError(400, 'bad_param', 'Thiếu tham số symbol profile')
  }
  const raw = opts as Record<string, unknown>
  const out: { nodeId?: string; label?: string; file?: string; kind?: string; anchor?: string; readingLevel?: 'plain' | 'technical' } = {}
  if (raw.nodeId !== undefined && raw.nodeId !== null) out.nodeId = assertNonEmptyString(raw.nodeId, 'nodeId')
  if (raw.label !== undefined && raw.label !== null) out.label = assertNonEmptyString(raw.label, 'label', 256)
  if (raw.file !== undefined && raw.file !== null) out.file = assertNonEmptyString(raw.file, 'file', 2048)
  if (raw.kind !== undefined && raw.kind !== null) out.kind = assertNonEmptyString(raw.kind, 'kind', 64)
  if (raw.anchor !== undefined && raw.anchor !== null) out.anchor = assertNonEmptyString(raw.anchor, 'anchor')
  if (raw.readingLevel !== undefined && raw.readingLevel !== null) {
    if (raw.readingLevel !== 'plain' && raw.readingLevel !== 'technical') {
      throw new EngineApiError(400, 'bad_param', 'readingLevel không hợp lệ')
    }
    out.readingLevel = raw.readingLevel
  }
  if (!out.nodeId && !out.label && !out.anchor) {
    throw new EngineApiError(400, 'bad_param', 'Cần nodeId, anchor hoặc label cho symbol profile')
  }
  return out
}

function sanitizeOutlineOpts(opts: unknown): { offset?: number; limit?: number } | undefined {
  if (opts === undefined || opts === null) return undefined
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn outline không hợp lệ')
  }
  const raw = opts as Record<string, unknown>
  const out: { offset?: number; limit?: number } = {}
  if (raw.offset !== undefined && raw.offset !== null) {
    if (typeof raw.offset !== 'number' || !Number.isSafeInteger(raw.offset) || raw.offset < 0) {
      throw new EngineApiError(400, 'bad_param', 'offset outline không hợp lệ')
    }
    out.offset = raw.offset
  }
  if (raw.limit !== undefined && raw.limit !== null) {
    if (typeof raw.limit !== 'number' || !Number.isSafeInteger(raw.limit) || raw.limit < 1 || raw.limit > 1000) {
      throw new EngineApiError(400, 'bad_param', 'limit outline không hợp lệ')
    }
    out.limit = raw.limit
  }
  return Object.keys(out).length ? out : undefined
}

function sanitizeFileGrepOpts(
  opts: unknown
): { pattern: string; path?: string; include?: string; literal?: boolean; caseSensitive?: boolean; limit?: number; enclosing?: boolean } {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new EngineApiError(400, 'bad_param', 'Thiếu tham số grep')
  }
  const raw = opts as Record<string, unknown>
  const out: { pattern: string; path?: string; include?: string; literal?: boolean; caseSensitive?: boolean; limit?: number; enclosing?: boolean } = {
    pattern: assertNonEmptyString(raw.pattern, 'pattern', 500)
  }
  if (raw.path !== undefined && raw.path !== null) out.path = assertNonEmptyString(raw.path, 'path', 2048)
  if (raw.include !== undefined && raw.include !== null) out.include = assertNonEmptyString(raw.include, 'include', 256)
  if (typeof raw.literal === 'boolean') out.literal = raw.literal
  if (typeof raw.caseSensitive === 'boolean') out.caseSensitive = raw.caseSensitive
  if (typeof raw.enclosing === 'boolean') out.enclosing = raw.enclosing
  if (raw.limit !== undefined && raw.limit !== null) {
    if (typeof raw.limit !== 'number' || !Number.isSafeInteger(raw.limit) || raw.limit < 1 || raw.limit > 500) {
      throw new EngineApiError(400, 'bad_param', 'limit grep không hợp lệ')
    }
    out.limit = raw.limit
  }
  return out
}

function sanitizeContextOpts(opts: unknown): (ContextRequestOptions & { nodeId?: string; file?: string; limit?: number }) | undefined {
  if (opts === undefined || opts === null) return undefined
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn ngữ cảnh không hợp lệ')
  }
  const raw = opts as Record<string, unknown>
  const out: ContextRequestOptions & { nodeId?: string; file?: string; limit?: number } = {}
  const sections = sanitizeSectionsOpt(raw.sections)
  if (sections !== undefined) out.sections = sections
  if (raw.excerpts !== undefined && raw.excerpts !== null) {
    if (!Array.isArray(raw.excerpts) || raw.excerpts.length > 200) {
      throw new EngineApiError(400, 'bad_param', 'Danh sách excerpts không hợp lệ')
    }
    const items: ContextExcerptInput[] = []
    for (const item of raw.excerpts) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new EngineApiError(400, 'bad_param', 'Phần tử excerpt không hợp lệ')
      }
      const rec = item as Record<string, unknown>
      const file = assertNonEmptyString(rec.file, 'excerpt.file', 2048)
      const cleaned: ContextExcerptInput = { file }
      if (typeof rec.id === 'string' && rec.id.trim()) cleaned.id = rec.id.trim()
      if (typeof rec.anchor_id === 'string' && rec.anchor_id.trim()) cleaned.anchor_id = rec.anchor_id.trim()
      if (typeof rec.revision === 'string' && rec.revision.trim()) cleaned.revision = rec.revision.trim()
      if (typeof rec.label === 'string' && rec.label.trim()) cleaned.label = rec.label.trim()
      for (const k of ['start_line', 'end_line', 'start', 'end', 'line', 'focus_line'] as const) {
        const val = rec[k]
        if (val !== undefined && val !== null) {
          if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1) {
            throw new EngineApiError(400, 'bad_param', `excerpt.${k} không hợp lệ`)
          }
          cleaned[k] = val
        }
      }
      items.push(cleaned)
    }
    out.excerpts = items
  }
  if (raw.offset !== undefined && raw.offset !== null) {
    if (typeof raw.offset !== 'number' || !Number.isSafeInteger(raw.offset) || raw.offset < 0) {
      throw new EngineApiError(400, 'bad_param', 'offset không hợp lệ')
    }
    out.offset = raw.offset
  }
  if (raw.byteBudget !== undefined && raw.byteBudget !== null) {
    if (typeof raw.byteBudget !== 'number' || !Number.isSafeInteger(raw.byteBudget) || raw.byteBudget < 100 || raw.byteBudget > 1_000_000) {
      throw new EngineApiError(400, 'bad_param', 'byteBudget không hợp lệ')
    }
    out.byteBudget = raw.byteBudget
  }
  if (raw.mode !== undefined && raw.mode !== null) {
    if (
      raw.mode !== 'keyword' &&
      raw.mode !== 'semantic' &&
      raw.mode !== 'hybrid' &&
      raw.mode !== 'entity' &&
      raw.mode !== 'topic' &&
      raw.mode !== 'text'
    ) {
      throw new EngineApiError(400, 'bad_param', 'mode tìm kiếm không hợp lệ')
    }
    out.mode = raw.mode
  }
  if (raw.groupBy !== undefined && raw.groupBy !== null) {
    if (raw.groupBy !== 'flow' && raw.groupBy !== 'community') {
      throw new EngineApiError(400, 'bad_param', 'groupBy không hợp lệ')
    }
    out.groupBy = raw.groupBy
  }
  if (raw.explain !== undefined) {
    if (typeof raw.explain !== 'boolean') throw new EngineApiError(400, 'bad_param', 'explain không hợp lệ')
    out.explain = raw.explain
  }
  if (raw.exclude !== undefined && raw.exclude !== null) {
    if (!Array.isArray(raw.exclude) || raw.exclude.length > 200) {
      throw new EngineApiError(400, 'bad_param', 'exclude không hợp lệ')
    }
    out.exclude = raw.exclude.map((entry) => assertNonEmptyString(entry, 'exclude', 512))
  }
  if (raw.tokenBudget !== undefined && raw.tokenBudget !== null) {
    if (typeof raw.tokenBudget !== 'number' || !Number.isSafeInteger(raw.tokenBudget) || raw.tokenBudget < 100 || raw.tokenBudget > 2_000_000) {
      throw new EngineApiError(400, 'bad_param', 'tokenBudget không hợp lệ')
    }
    out.tokenBudget = raw.tokenBudget
  }
  if (raw.measuredTokens !== undefined && raw.measuredTokens !== null) {
    if (typeof raw.measuredTokens !== 'object' || Array.isArray(raw.measuredTokens)) {
      throw new EngineApiError(400, 'bad_param', 'measuredTokens không hợp lệ')
    }
    const measured: Record<string, number> = {}
    for (const [key, val] of Object.entries(raw.measuredTokens as Record<string, unknown>)) {
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 10_000_000) {
        throw new EngineApiError(400, 'bad_param', 'measuredTokens không hợp lệ')
      }
      measured[key] = Math.floor(val)
    }
    out.measuredTokens = measured
  }
  for (const field of ['historyTokens', 'toolOutputTokens'] as const) {
    const value = raw[field]
    if (value !== undefined && value !== null) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10_000_000) {
        throw new EngineApiError(400, 'bad_param', `${field} không hợp lệ`)
      }
      out[field] = Math.floor(value)
    }
  }
  if (raw.selectionItems !== undefined && raw.selectionItems !== null) {
    if (!Array.isArray(raw.selectionItems) || raw.selectionItems.length > 100) {
      throw new EngineApiError(400, 'bad_param', 'selectionItems không hợp lệ')
    }
    out.selectionItems = raw.selectionItems
  }
  if (raw.view !== undefined && raw.view !== null) {
    if (raw.view !== 'default' && raw.view !== 'chunks') {
      throw new EngineApiError(400, 'bad_param', 'view ngữ cảnh không hợp lệ')
    }
    out.view = raw.view
  }
  if (raw.nodeId !== undefined && raw.nodeId !== null) {
    out.nodeId = assertNonEmptyString(raw.nodeId, 'nodeId', 1024)
  }
  if (raw.file !== undefined && raw.file !== null) {
    out.file = assertNonEmptyString(raw.file, 'file', 2048)
  }
  if (raw.limit !== undefined && raw.limit !== null) {
    if (typeof raw.limit !== 'number' || !Number.isSafeInteger(raw.limit) || raw.limit < 1 || raw.limit > 500) {
      throw new EngineApiError(400, 'bad_param', 'limit ngữ cảnh không hợp lệ')
    }
    out.limit = raw.limit
  }
  return Object.keys(out).length ? out : undefined
}

function sanitizeEdgeEvidenceOpts(opts: unknown): { sourceId: string; targetId: string; line?: number } {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new EngineApiError(400, 'bad_param', 'Thiếu thông tin cạnh cần lấy bằng chứng')
  }
  const raw = opts as Record<string, unknown>
  if (
    typeof raw.sourceId !== 'string' || !raw.sourceId.trim() || raw.sourceId.length > 1024 ||
    typeof raw.targetId !== 'string' || !raw.targetId.trim() || raw.targetId.length > 1024
  ) {
    throw new EngineApiError(400, 'bad_param', 'Mã nút nguồn/đích không hợp lệ')
  }
  let line: number | undefined
  if (raw.line !== undefined && raw.line !== null) {
    if (typeof raw.line !== 'number' || !Number.isSafeInteger(raw.line) || raw.line < 1) {
      throw new EngineApiError(400, 'bad_param', 'Số dòng bằng chứng không hợp lệ')
    }
    line = raw.line
  }
  return { sourceId: raw.sourceId, targetId: raw.targetId, ...(line !== undefined ? { line } : {}) }
}

type SanitizedAstSearch = {
  pattern: string
  lang?: string
  limit: number
  timeoutS: number
  captures?: boolean
  context?: number
  excludePattern?: string
  mode?: 'pattern' | 'ast' | 'cst' | 'rules' | 'rewrite_preview'
  file?: string
  line?: number
  utf16Col?: number
  byteOffset?: number
  bufferVersion?: string | number
  rules?: AstRuleDefinition[] | string[]
  runTests?: boolean
  category?: string
  textOverride?: string
  action?: AstRewriteAction
  target?: string
  replacement?: string
  new_name?: string
  move_to?: string
  rule_set?: AstRewriteRuleSetInput
  scope_files?: string[]
  expected_revision?: string
}

function assertSafeProjectRelPath(raw: unknown, label: string, maxLen = 1024): string {
  const val = assertNonEmptyString(raw, label, maxLen)
  const normalized = val.replace(/\\/g, '/')
  if (normalized.startsWith('/') || normalized.includes(':') || normalized.split('/').some((seg) => seg === '..')) {
    throw new EngineApiError(400, 'bad_param', `${label} không hợp lệ`)
  }
  if (isProtectedRel(normalized)) {
    throw new EngineApiError(403, 'protected_path', 'Tệp hoặc thư mục được bảo vệ')
  }
  return normalized
}

function filterRewritePreviewResult(res: AstSearchResult): AstSearchResult {
  const safeMatches = Array.isArray(res.matches)
    ? res.matches.filter((m) => !m.file || !isProtectedRel(m.file))
    : []
  if (!res.rewrite_preview || typeof res.rewrite_preview !== 'object') {
    return { ...res, matches: safeMatches }
  }
  const rp = res.rewrite_preview
  const hunks = (Array.isArray(rp.hunks) ? rp.hunks : []).filter((h) => !isProtectedRel(h.file))
  const allowedHunkIds = new Set(hunks.map((h) => h.hunk_id))
  const required_groups = (Array.isArray(rp.required_groups) ? rp.required_groups : [])
    .map((g) => ({
      ...g,
      hunk_ids: (Array.isArray(g.hunk_ids) ? g.hunk_ids : []).filter((id) => allowedHunkIds.has(id)),
      files: (Array.isArray(g.files) ? g.files : []).filter((f) => !isProtectedRel(f))
    }))
    .filter((g) => g.hunk_ids.length > 0 || g.files.length > 0)
  const file_hashes_before: AstRewritePreviewResult['file_hashes_before'] = {}
  if (rp.file_hashes_before && typeof rp.file_hashes_before === 'object') {
    for (const [k, v] of Object.entries(rp.file_hashes_before)) {
      if (!isProtectedRel(k)) file_hashes_before[k] = v
    }
  }
  const parse_issues = (Array.isArray(rp.parse_issues) ? rp.parse_issues : []).filter((p) => !isProtectedRel(p.file))
  const arch_violations = (Array.isArray(rp.arch_violations) ? rp.arch_violations : []).filter(
    (v) => (!v.from_file || !isProtectedRel(v.from_file)) && (!v.to_file || !isProtectedRel(v.to_file))
  )
  const new_cycles = (Array.isArray(rp.new_cycles) ? rp.new_cycles : []).filter(
    (c) => Array.isArray(c.files) && c.files.every((f) => !isProtectedRel(f))
  )
  const warnings = (Array.isArray(rp.warnings) ? rp.warnings : []).filter((w) => !w.file || !isProtectedRel(w.file))
  const rawConflicts = (rp as unknown as { conflicts?: AstRewritePreviewResult['warnings'] }).conflicts
  const conflicts = Array.isArray(rawConflicts)
    ? rawConflicts.filter((w) => !w.file || !isProtectedRel(w.file))
    : undefined
  const touchedFiles = new Set(hunks.map((h) => h.file))
  const blockingIssues =
    parse_issues.length +
    arch_violations.filter((v) => v.severity === 'error').length +
    new_cycles.length +
    warnings.filter((w) => w.blocking).length
  const filteredPreview: AstRewritePreviewResult & { conflicts?: AstRewritePreviewResult['warnings'] } = {
    ...rp,
    hunks,
    required_groups,
    file_hashes_before,
    parse_issues,
    arch_violations,
    new_cycles,
    warnings,
    ...(conflicts !== undefined ? { conflicts } : {}),
    summary: {
      files_touched: touchedFiles.size,
      hunks_count: hunks.length,
      groups_count: required_groups.length,
      blocking_issues: blockingIssues
    }
  }
  return {
    ...res,
    matches: safeMatches,
    rewrite_preview: filteredPreview
  }
}

function sanitizeAstSearch(pattern: unknown, opts?: unknown): SanitizedAstSearch {
  const o = opts && typeof opts === 'object' && !Array.isArray(opts) ? (opts as Record<string, unknown>) : undefined
  let mode: SanitizedAstSearch['mode']
  if (o?.mode !== undefined && o?.mode !== null) {
    if (
      o.mode !== 'pattern' &&
      o.mode !== 'ast' &&
      o.mode !== 'cst' &&
      o.mode !== 'rules' &&
      o.mode !== 'rewrite_preview'
    ) {
      throw new EngineApiError(400, 'bad_param', 'Chế độ tìm kiếm AST không hợp lệ')
    }
    mode = o.mode
  }
  if (typeof pattern !== 'string' || pattern.includes('\0') || pattern.length > 2000) {
    throw new EngineApiError(400, 'bad_param', 'Mẫu AST không hợp lệ')
  }
  const hasRewriteTarget = mode === 'rewrite_preview' && typeof o?.target === 'string' && Boolean(o.target.trim())
  if (!pattern.trim() && mode !== 'cst' && mode !== 'rules' && !hasRewriteTarget) {
    throw new EngineApiError(400, 'bad_param', 'Mẫu AST không hợp lệ')
  }
  let lang: string | undefined
  if (o?.lang !== undefined && o?.lang !== null) {
    if (typeof o.lang !== 'string' || o.lang.trim().length > 32) {
      throw new EngineApiError(400, 'bad_param', 'Ngôn ngữ tìm AST không hợp lệ')
    }
    lang = o.lang.trim() || undefined
  }
  const limitRaw = typeof o?.limit === 'number' && Number.isFinite(o.limit) ? Math.floor(o.limit) : 200
  const timeoutRaw = typeof o?.timeoutS === 'number' && Number.isFinite(o.timeoutS) ? o.timeoutS : 5
  const captures = o?.captures === true ? true : undefined
  const context = typeof o?.context === 'number' && Number.isFinite(o.context)
    ? Math.min(20, Math.max(0, Math.floor(o.context)))
    : undefined
  let excludePattern: string | undefined
  if (o?.excludePattern !== undefined && o?.excludePattern !== null) {
    if (typeof o.excludePattern !== 'string' || o.excludePattern.includes('\0') || o.excludePattern.length > 1024) {
      throw new EngineApiError(400, 'bad_param', 'Mẫu loại trừ AST không hợp lệ')
    }
    excludePattern = o.excludePattern.trim() || undefined
  }
  const out: SanitizedAstSearch = {
    pattern: pattern.trim(),
    lang,
    limit: Math.min(1000, Math.max(1, limitRaw)),
    timeoutS: Math.min(30, Math.max(0, timeoutRaw)),
    ...(captures !== undefined ? { captures } : {}),
    ...(context !== undefined && context > 0 ? { context } : {}),
    ...(excludePattern ? { excludePattern } : {}),
    ...(mode ? { mode } : {})
  }
  if (o?.file !== undefined && o?.file !== null) {
    out.file = assertNonEmptyString(o.file, 'file', 2048)
  }
  for (const [k, minVal, maxVal] of [
    ['line', 1, 1_000_000],
    ['utf16Col', 0, 100_000],
    ['byteOffset', 0, 50_000_000]
  ] as const) {
    const val = o?.[k]
    if (val !== undefined && val !== null) {
      if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < minVal || val > maxVal) {
        throw new EngineApiError(400, 'bad_param', `${k} AST không hợp lệ`)
      }
      out[k] = val
    }
  }
  if (o?.bufferVersion !== undefined && o?.bufferVersion !== null) {
    const bv = o.bufferVersion
    if (typeof bv === 'number') {
      if (!Number.isSafeInteger(bv) || bv < 0 || bv > 1_000_000_000) {
        throw new EngineApiError(400, 'bad_param', 'bufferVersion AST không hợp lệ')
      }
      out.bufferVersion = bv
    } else if (typeof bv === 'string') {
      out.bufferVersion = assertNonEmptyString(bv, 'bufferVersion', 128)
    } else {
      throw new EngineApiError(400, 'bad_param', 'bufferVersion AST không hợp lệ')
    }
  }
  if (o?.rules !== undefined && o?.rules !== null) {
    if (!Array.isArray(o.rules) || o.rules.length > 200) {
      throw new EngineApiError(400, 'bad_param', 'Danh sách rules AST không hợp lệ')
    }
    out.rules = o.rules as AstRuleDefinition[] | string[]
  }
  if (o?.runTests !== undefined) {
    if (typeof o.runTests !== 'boolean') throw new EngineApiError(400, 'bad_param', 'runTests không hợp lệ')
    out.runTests = o.runTests
  }
  if (o?.category !== undefined && o?.category !== null) {
    out.category = assertNonEmptyString(o.category, 'category', 64)
  }
  if (o?.textOverride !== undefined && o?.textOverride !== null) {
    if (typeof o.textOverride !== 'string' || o.textOverride.includes('\0') || o.textOverride.length > 512_000) {
      throw new EngineApiError(400, 'bad_param', 'textOverride không hợp lệ')
    }
    out.textOverride = o.textOverride
  }
  if (o?.action !== undefined && o?.action !== null) {
    if (o.action !== 'rewrite' && o.action !== 'rename' && o.action !== 'move') {
      throw new EngineApiError(400, 'bad_param', 'Hành động rewrite_preview không hợp lệ')
    }
    out.action = o.action
  }
  if (o?.target !== undefined && o?.target !== null) {
    if (typeof o.target !== 'string' || o.target.includes('\0') || o.target.length > 2000) {
      throw new EngineApiError(400, 'bad_param', 'target rewrite_preview không hợp lệ')
    }
    out.target = o.target.trim()
  }
  if (o?.replacement !== undefined && o?.replacement !== null) {
    if (typeof o.replacement !== 'string' || o.replacement.includes('\0') || o.replacement.length > 4000) {
      throw new EngineApiError(400, 'bad_param', 'replacement rewrite_preview không hợp lệ')
    }
    out.replacement = o.replacement
  }
  if (o?.new_name !== undefined && o?.new_name !== null) {
    out.new_name = assertNonEmptyString(o.new_name, 'new_name', 512).trim()
  }
  if (o?.move_to !== undefined && o?.move_to !== null) {
    out.move_to = assertSafeProjectRelPath(o.move_to, 'move_to', 1024)
  }
  if (o?.rule_set !== undefined && o?.rule_set !== null) {
    if (typeof o.rule_set !== 'object') {
      throw new EngineApiError(400, 'bad_param', 'rule_set rewrite_preview không hợp lệ')
    }
    out.rule_set = o.rule_set as AstRewriteRuleSetInput
  }
  if (o?.scope_files !== undefined && o?.scope_files !== null) {
    if (!Array.isArray(o.scope_files) || o.scope_files.length > 500) {
      throw new EngineApiError(400, 'bad_param', 'scope_files rewrite_preview không hợp lệ')
    }
    out.scope_files = o.scope_files.map((item) => assertSafeProjectRelPath(item, 'scope_files', 1024))
  }
  if (o?.expected_revision !== undefined && o?.expected_revision !== null) {
    out.expected_revision = assertNonEmptyString(o.expected_revision, 'expected_revision', 128).trim()
  }
  return out
}

const ARCH_VIEW_NAMES = new Set<ArchViewName | 'story' | 'deployment'>([
  'blocks',
  'features',
  'folder',
  'logic',
  'capability',
  'swimlane',
  'c4',
  'atlas',
  'story',
  'deployment'
])

function sanitizeArchOpts(
  raw: unknown
): string | (Omit<ArchViewOptions, 'view'> & {
  view?: ArchViewName | 'story' | 'deployment'
  projection?: C4ProjectionMode
  level?: C4Level
  sections?: string[] | string
  scope?: string
  lang?: 'vi' | 'en'
  detail?: number
  mode?: '2d' | '3d' | 'list'
  webglAvailable?: boolean
  reducedMotion?: boolean
  selectedId?: string
  sceneId?: string
  communityFilter?: string
  relationFilter?: string
  searchQuery?: string
  evidenceOnly?: boolean
}) | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') return raw
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn kiến trúc không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: Omit<ArchViewOptions, 'view'> & {
    view?: ArchViewName | 'story' | 'deployment'
    projection?: C4ProjectionMode
    level?: C4Level
    sections?: string[] | string
    scope?: string
    lang?: 'vi' | 'en'
    detail?: number
    mode?: '2d' | '3d' | 'list'
    webglAvailable?: boolean
    reducedMotion?: boolean
    selectedId?: string
    sceneId?: string
    communityFilter?: string
    relationFilter?: string
    searchQuery?: string
    evidenceOnly?: boolean
  } = {}
  if (rec.parent !== undefined && rec.parent !== null) {
    out.parent = assertNonEmptyString(rec.parent, 'parent', 1024)
  }
  if (rec.view !== undefined && rec.view !== null) {
    if (typeof rec.view !== 'string' || !ARCH_VIEW_NAMES.has(rec.view as ArchViewName | 'story' | 'deployment')) {
      throw new EngineApiError(400, 'bad_param', 'Góc nhìn kiến trúc không hợp lệ')
    }
    out.view = rec.view as ArchViewName | 'story' | 'deployment'
  }
  if (rec.projection !== undefined && rec.projection !== null) {
    if (rec.projection !== 'structure' && rec.projection !== 'sequence' && rec.projection !== 'deployment') {
      throw new EngineApiError(400, 'bad_param', 'Chế độ chiếu kiến trúc không hợp lệ')
    }
    out.projection = rec.projection
  }
  if (rec.level !== undefined && rec.level !== null) {
    if (rec.level !== 'context' && rec.level !== 'container' && rec.level !== 'component') {
      throw new EngineApiError(400, 'bad_param', 'Cấp độ C4 không hợp lệ')
    }
    out.level = rec.level
  }
  if (rec.focus !== undefined && rec.focus !== null) {
    out.focus = assertNonEmptyString(rec.focus, 'focus', 1024)
  }
  const sections = sanitizeSectionsOpt(rec.sections)
  if (sections !== undefined) out.sections = sections
  if (rec.scope !== undefined && rec.scope !== null) {
    out.scope = assertNonEmptyString(rec.scope, 'scope', 64)
  }
  if (rec.lang !== undefined && rec.lang !== null) {
    if (rec.lang !== 'vi' && rec.lang !== 'en') {
      throw new EngineApiError(400, 'bad_param', 'lang kiến trúc không hợp lệ')
    }
    out.lang = rec.lang
  }
  if (rec.detail !== undefined && rec.detail !== null) {
    if (typeof rec.detail !== 'number' || !Number.isSafeInteger(rec.detail) || rec.detail < 1 || rec.detail > 2000) {
      throw new EngineApiError(400, 'bad_param', 'detail kiến trúc không hợp lệ')
    }
    out.detail = rec.detail
  }
  if (rec.mode !== undefined && rec.mode !== null) {
    if (rec.mode !== '2d' && rec.mode !== '3d' && rec.mode !== 'list') {
      throw new EngineApiError(400, 'bad_param', 'Chế độ hiển thị Atlas không hợp lệ')
    }
    out.mode = rec.mode
  }
  if (rec.webglAvailable !== undefined) {
    if (typeof rec.webglAvailable !== 'boolean') throw new EngineApiError(400, 'bad_param', 'webglAvailable không hợp lệ')
    out.webglAvailable = rec.webglAvailable
  }
  if (rec.reducedMotion !== undefined) {
    if (typeof rec.reducedMotion !== 'boolean') throw new EngineApiError(400, 'bad_param', 'reducedMotion không hợp lệ')
    out.reducedMotion = rec.reducedMotion
  }
  if (rec.selectedId !== undefined && rec.selectedId !== null) {
    out.selectedId = assertNonEmptyString(rec.selectedId, 'selectedId', 512)
  }
  if (rec.sceneId !== undefined && rec.sceneId !== null) {
    out.sceneId = assertNonEmptyString(rec.sceneId, 'sceneId', 128)
  }
  if (rec.communityFilter !== undefined && rec.communityFilter !== null) {
    out.communityFilter = assertNonEmptyString(rec.communityFilter, 'communityFilter', 512)
  }
  if (rec.relationFilter !== undefined && rec.relationFilter !== null) {
    out.relationFilter = assertNonEmptyString(rec.relationFilter, 'relationFilter', 512)
  }
  if (rec.searchQuery !== undefined && rec.searchQuery !== null) {
    if (typeof rec.searchQuery !== 'string' || rec.searchQuery.includes('\0') || rec.searchQuery.length > 256) {
      throw new EngineApiError(400, 'bad_param', 'searchQuery Atlas không hợp lệ')
    }
    if (rec.searchQuery.trim()) out.searchQuery = rec.searchQuery.trim()
  }
  if (rec.evidenceOnly !== undefined) {
    if (typeof rec.evidenceOnly !== 'boolean') throw new EngineApiError(400, 'bad_param', 'evidenceOnly không hợp lệ')
    out.evidenceOnly = rec.evidenceOnly
  }
  return Object.keys(out).length ? out : undefined
}

function sanitizeCallersOpts(raw: unknown): CallersOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Thiếu tham số callers')
  }
  const rec = raw as Record<string, unknown>
  const node = assertNonEmptyString(rec.node, 'node', 1024)
  const out: CallersOptions = { node }
  if (rec.depth !== undefined && rec.depth !== null) {
    if (typeof rec.depth !== 'number' || !Number.isFinite(rec.depth)) {
      throw new EngineApiError(400, 'bad_param', 'depth không hợp lệ')
    }
    out.depth = Math.min(3, Math.max(1, Math.floor(rec.depth)))
  }
  if (rec.limit !== undefined && rec.limit !== null) {
    if (typeof rec.limit !== 'number' || !Number.isFinite(rec.limit)) {
      throw new EngineApiError(400, 'bad_param', 'limit không hợp lệ')
    }
    out.limit = Math.min(500, Math.max(1, Math.floor(rec.limit)))
  }
  if (rec.crossCheck !== undefined) {
    if (typeof rec.crossCheck !== 'boolean') throw new EngineApiError(400, 'bad_param', 'crossCheck không hợp lệ')
    out.crossCheck = rec.crossCheck
  }
  return out
}

type SanitizedImpactOpts = ImpactOfOptions & {
  includeCochange?: boolean
  scope?: string
  window?: string
  files?: string[]
  minCoChanges?: number
  minCoupling?: number
}

function sanitizeImpactOpts(raw: unknown): SanitizedImpactOpts | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn impact không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: SanitizedImpactOpts = {}
  if (rec.anchor !== undefined && rec.anchor !== null) {
    if (typeof rec.anchor !== 'object' || Array.isArray(rec.anchor)) {
      throw new EngineApiError(400, 'bad_param', 'anchor impact không hợp lệ')
    }
    const a = rec.anchor as Record<string, unknown>
    if (a.kind !== 'symbol' && a.kind !== 'diff_line' && a.kind !== 'diff_hunk') {
      throw new EngineApiError(400, 'bad_param', 'Loại neo impact không hợp lệ')
    }
    const anchor: ImpactAnchor = { kind: a.kind }
    if (a.node_id !== undefined && a.node_id !== null) anchor.node_id = assertNonEmptyString(a.node_id, 'anchor.node_id', 1024)
    if (a.file !== undefined && a.file !== null) anchor.file = assertNonEmptyString(a.file, 'anchor.file', 2048)
    if (a.side !== undefined && a.side !== null) {
      if (a.side !== 'left' && a.side !== 'right') {
        throw new EngineApiError(400, 'bad_param', 'anchor.side không hợp lệ')
      }
      anchor.side = a.side
    }
    if (a.ref !== undefined && a.ref !== null) anchor.ref = assertNonEmptyString(a.ref, 'anchor.ref', 256)
    if (a.base_ref !== undefined && a.base_ref !== null) anchor.base_ref = assertNonEmptyString(a.base_ref, 'anchor.base_ref', 256)
    for (const numField of ['line', 'start_line', 'end_line'] as const) {
      const val = a[numField]
      if (val !== undefined && val !== null) {
        if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1) {
          throw new EngineApiError(400, 'bad_param', `anchor.${numField} không hợp lệ`)
        }
        anchor[numField] = val
      }
    }
    out.anchor = anchor
  }
  if (rec.diffScope !== undefined && rec.diffScope !== null) {
    if (rec.diffScope !== 'staged' && rec.diffScope !== 'unstaged' && rec.diffScope !== 'both') {
      throw new EngineApiError(400, 'bad_param', 'diffScope không hợp lệ')
    }
    out.diffScope = rec.diffScope as ImpactDiffScope
  }
  const incCo = rec.includeCochange ?? rec.include_cochange
  if (incCo !== undefined) {
    if (typeof incCo !== 'boolean') throw new EngineApiError(400, 'bad_param', 'includeCochange không hợp lệ')
    out.includeCochange = incCo
  }
  if (rec.scope !== undefined && rec.scope !== null) {
    const sc = assertNonEmptyString(rec.scope, 'scope', 512)
    if (sc.replace(/\\/g, '/').split('/').some((s) => s === '..')) {
      throw new EngineApiError(400, 'bad_param', 'Phạm vi scope không hợp lệ')
    }
    out.scope = sc
  }
  if (rec.window !== undefined && rec.window !== null) {
    const w = assertNonEmptyString(rec.window, 'window', 64)
    if (w.startsWith('-')) throw new EngineApiError(400, 'bad_param', 'window không hợp lệ')
    out.window = w
  }
  if (rec.files !== undefined && rec.files !== null) {
    if (!Array.isArray(rec.files) || rec.files.length > 200) {
      throw new EngineApiError(400, 'bad_param', 'files impact không hợp lệ')
    }
    out.files = rec.files.map((item) => {
      const cleaned = assertNonEmptyString(item, 'files', 1024).replace(/\\/g, '/').replace(/^\.\//, '')
      if (!cleaned || cleaned.startsWith('/') || cleaned.split('/').some((s) => s === '..' || s === '.') || isProtectedRel(cleaned)) {
        throw new EngineApiError(403, 'protected_path', 'Đường dẫn tệp bị từ chối')
      }
      return cleaned
    })
  }
  const minCo = rec.minCoChanges ?? rec.min_co_changes
  if (minCo !== undefined && minCo !== null) {
    if (typeof minCo !== 'number' || !Number.isSafeInteger(minCo) || minCo < 1 || minCo > 100) {
      throw new EngineApiError(400, 'bad_param', 'minCoChanges không hợp lệ')
    }
    out.minCoChanges = minCo
  }
  const minCpl = rec.minCoupling ?? rec.min_coupling
  if (minCpl !== undefined && minCpl !== null) {
    if (typeof minCpl !== 'number' || !Number.isFinite(minCpl) || minCpl < 0 || minCpl > 1) {
      throw new EngineApiError(400, 'bad_param', 'minCoupling không hợp lệ')
    }
    out.minCoupling = minCpl
  }
  return Object.keys(out).length ? out : undefined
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

/** Truy vấn đồ thị qua engine, cùng nguồn ngoài (W6), bộ nhớ làm việc (W10), graph chung (W8), pull request (W7) và Verification 4 lớp (2D). */
export function registerGraphIpc(ctx: IpcContext): void {
  const { on, onFrom, onTrusted, api, getWindow, rootOf } = ctx
  registerArchMetricsIpc(ctx)
  registerArchRulesIpc(ctx)
  registerTaintIpc(ctx)
  registerMemoryG030Ipc(ctx)
  registerPrReviewHelperIpc(ctx)
  const verifyService = registerVerifyChangesHelperIpc(ctx)
  on('graph:stats', (pid: string, opts?: unknown) => {
    const safeOpts = sanitizeStatsOpts(opts)
    return safeOpts ? api().stats(assertProjectId(pid), safeOpts) : api().stats(pid)
  })
  on('graph:neighbors', (pid: string, q: NeighborQuery) => {
    if (q && typeof q === 'object' && q.view !== undefined && q.view !== null && q.view !== 'database') {
      throw new EngineApiError(400, 'bad_param', 'view lân cận không hợp lệ')
    }
    return api().neighbors(pid, q)
  })
  on('graph:node', (pid: string, id: string, opts?: unknown) => {
    const safeOpts = sanitizeNodeOpts(opts)
    return safeOpts ? api().getNode(assertProjectId(pid), id, safeOpts) : api().getNode(pid, id)
  })
  on('graph:implementations', (pid: string, opts: unknown) =>
    api().implementations(assertProjectId(pid), sanitizeImplementationOpts(opts)))
  on('graph:scip', (pid: string) => api().scipStats(assertProjectId(pid)))
  on('graph:code', (pid: string, file: string, start?: number, end?: number) => api().code(pid, file, start, end))
  on('graph:search', (pid: string, q: string, opts?: { kinds?: string[]; limit?: number; explain?: boolean }) => api().search(pid, q, opts))
  on('graph:callers', (pid: unknown, opts: unknown) => api().callers(assertProjectId(pid), sanitizeCallersOpts(opts)))
  on('graph:architecture', (pid: string, parent?: unknown) => api().architecture(pid, sanitizeArchOpts(parent)))
  on('graph:community', (pid: unknown, cid: unknown, opts?: unknown) => {
    const projectId = assertProjectId(pid)
    const safeCid = assertNonEmptyString(cid, 'cid', 256)
    if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn cộng đồng không hợp lệ')
    }
    const rec = (opts ?? {}) as Record<string, unknown>
    const out: { limit?: number; includeBoundary?: boolean; sections?: string[] | string } = {}
    if (rec.includeBoundary === true) out.includeBoundary = true
    if (rec.limit !== undefined && rec.limit !== null) {
      if (typeof rec.limit !== 'number' || !Number.isSafeInteger(rec.limit) || rec.limit < 1 || rec.limit > 2000) {
        throw new EngineApiError(400, 'bad_param', 'limit cộng đồng không hợp lệ')
      }
      out.limit = rec.limit
    }
    const sections = sanitizeSectionsOpt(rec.sections)
    if (sections !== undefined) out.sections = sections
    return api().community(projectId, safeCid, Object.keys(out).length ? out : undefined)
  })
  on('graph:arch-evidence', (pid: string, from: string, to: string, limit?: number) => api().archEvidence(pid, from, to, limit))
  on('graph:arch-pattern', (pid: string, lang?: 'vi' | 'en') => api().archPattern(pid, lang))
  on('arch:delta', async (pid: string, opts?: ArchDeltaOptions) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    const raw = await api().archDelta(safePid, sanitizeArchDeltaOpts(opts))
    return normalizeArchDeltaPayload(raw as unknown as Record<string, unknown>)
  })
  onTrusted('arch:pattern-compare', (pid: string, lang?: unknown) => {
    const safeLang: 'vi' | 'en' = lang === 'en' ? 'en' : 'vi'
    return api().getPatternCompare(pid, safeLang)
  })
  on('engine:tools', () => api().tools())
  on('graph:report', (pid: string, lang?: 'vi' | 'en') => api().report(pid, lang))
  on('report:health', (pid: string) => api().reportHealth(pid))
  on('report:dead-code', (pid: string, opts?: unknown) =>
    api().reportDeadCode(assertProjectId(pid), opts !== undefined ? sanitizeDeadCodeOpts(opts) : undefined)
  )
  onFrom('verify:run', async (owner, pid: string, opts?: VerifyOptions & { includeHunks?: boolean }) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    const lspDiagnostics = collectProjectLspDiagnostics(safePid, owner)
    return verifyService.runVerify(safePid, opts, lspDiagnostics)
  })
  on('graph:explain', (pid: string, nodeId: string, opts?: ExplainOptions) => api().explain(pid, nodeId, opts))
  on('graph:section', (pid: string, nodeId: string, opts?: unknown) => {
    if (opts !== undefined && opts !== null) {
      if (typeof opts !== 'object' || Array.isArray(opts)) {
        throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn section không hợp lệ')
      }
      const includeContributions = (opts as Record<string, unknown>).includeContributions === true
      return api().section(assertProjectId(pid), nodeId, includeContributions ? { includeContributions: true } : undefined)
    }
    return api().section(pid, nodeId)
  })
  on('graph:paths', (pid: string, ids: string[], o?: PathsOptions) => {
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > 10) {
      throw new EngineApiError(400, 'bad_param', 'Danh sách nút tìm đường đi không hợp lệ')
    }
    const safeIds = ids.map((id) => assertNonEmptyString(id, 'node_id', 1024))
    return api().paths(assertProjectId(pid), safeIds, sanitizePathsOpts(o))
  })
  on('graph:impact-of', (pid: string, nodeId?: string, opts?: unknown) => {
    const safeOpts = sanitizeImpactOpts(opts)
    if (!safeOpts) return api().impactOf(pid, nodeId)
    const safeNodeId = typeof nodeId === 'string' && nodeId.trim() ? nodeId.trim() : undefined
    if (!safeNodeId && !safeOpts.anchor && !safeOpts.includeCochange && !safeOpts.files?.length) {
      throw new EngineApiError(400, 'bad_param', 'Thiếu nút hoặc neo impact')
    }
    return api().impactOf(assertProjectId(pid), safeNodeId, safeOpts)
  })
  on('graph:affected', (pid: unknown, opts: unknown) => api().affected(assertProjectId(pid), sanitizeAffectedOpts(opts)))
  on('graph:tests-for', (pid: string, nodeId: string, opts?: unknown) => {
    if (typeof pid !== 'string' || !pid.trim() || typeof nodeId !== 'string' || !nodeId.trim()) {
      throw new EngineApiError(400, 'bad_param', 'Thiếu mã dự án hoặc mã nút')
    }
    const includePaths = Boolean(opts && typeof opts === 'object' && (opts as Record<string, unknown>).includePaths === true)
    return includePaths ? api().testsFor(pid, nodeId, { includePaths: true }) : api().testsFor(pid, nodeId)
  })
  on('graph:ask', (pid: string, q: string, o?: AskOptions) => api().ask(pid, q, o))
  on('graph:recluster', (pid: string) => api().recluster(pid))
  on('graph:flows', (pid: string, opts?: FlowQuery) => api().flows(pid, opts))
  on('graph:flow', (pid: string, flowId: number, opts?: unknown) => {
    if (typeof flowId !== 'number' || !Number.isSafeInteger(flowId) || flowId < 1) {
      throw new EngineApiError(400, 'bad_param', 'flow_id không hợp lệ')
    }
    return api().flow(pid, flowId, sanitizeFlowOpts(opts))
  })
  on('graph:flow-motifs', (pid: unknown, opts: unknown) => {
    const projectId = assertProjectId(pid)
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
      throw new EngineApiError(400, 'bad_param', 'Thiếu tham số so sánh motif luồng')
    }
    const rec = opts as Record<string, unknown>
    if (typeof rec.flowAId !== 'number' || !Number.isSafeInteger(rec.flowAId) || rec.flowAId < 1) {
      throw new EngineApiError(400, 'bad_param', 'flowAId không hợp lệ')
    }
    const out: { flowAId: number; flowBId?: number; hideUtility?: boolean; hideTest?: boolean; minLength?: number } = {
      flowAId: rec.flowAId
    }
    if (rec.flowBId !== undefined && rec.flowBId !== null) {
      if (typeof rec.flowBId !== 'number' || !Number.isSafeInteger(rec.flowBId) || rec.flowBId < 1) {
        throw new EngineApiError(400, 'bad_param', 'flowBId không hợp lệ')
      }
      out.flowBId = rec.flowBId
    }
    if (rec.hideUtility !== undefined) {
      if (typeof rec.hideUtility !== 'boolean') throw new EngineApiError(400, 'bad_param', 'hideUtility không hợp lệ')
      out.hideUtility = rec.hideUtility
    }
    if (rec.hideTest !== undefined) {
      if (typeof rec.hideTest !== 'boolean') throw new EngineApiError(400, 'bad_param', 'hideTest không hợp lệ')
      out.hideTest = rec.hideTest
    }
    if (rec.minLength !== undefined && rec.minLength !== null) {
      if (typeof rec.minLength !== 'number' || !Number.isSafeInteger(rec.minLength) || rec.minLength < 1 || rec.minLength > 50) {
        throw new EngineApiError(400, 'bad_param', 'minLength không hợp lệ')
      }
      out.minLength = rec.minLength
    }
    return api().flowMotifs(projectId, out)
  })
  on('graph:trace', (pid: unknown, opts?: unknown) => {
    const projectId = assertProjectId(pid)
    if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn trace không hợp lệ')
    }
    const rec = (opts ?? {}) as Record<string, unknown>
    const out: Parameters<ReturnType<typeof api>['traceFlow']>[1] = {}
    if (rec.flowId !== undefined && rec.flowId !== null) {
      if (typeof rec.flowId !== 'number' || !Number.isSafeInteger(rec.flowId) || rec.flowId < 1) {
        throw new EngineApiError(400, 'bad_param', 'flowId trace không hợp lệ')
      }
      out.flowId = rec.flowId
    }
    if (rec.entry !== undefined && rec.entry !== null) out.entry = assertNonEmptyString(rec.entry, 'entry', 1024)
    if (typeof rec.includeHttp === 'boolean') out.includeHttp = rec.includeHttp
    if (rec.view !== undefined && rec.view !== null) out.view = assertNonEmptyString(rec.view, 'view', 64)
    if (typeof rec.includeBoundaries === 'boolean') out.includeBoundaries = rec.includeBoundaries
    if (rec.depth !== undefined && rec.depth !== null) {
      if (typeof rec.depth !== 'number' || !Number.isSafeInteger(rec.depth) || rec.depth < 1 || rec.depth > 20) {
        throw new EngineApiError(400, 'bad_param', 'depth trace không hợp lệ')
      }
      out.depth = rec.depth
    }
    if (typeof rec.includeGuards === 'boolean') out.includeGuards = rec.includeGuards
    if (typeof rec.includeEffects === 'boolean') out.includeEffects = rec.includeEffects
    if (typeof rec.includeRuntime === 'boolean') out.includeRuntime = rec.includeRuntime
    if (rec.runId !== undefined && rec.runId !== null) out.runId = assertNonEmptyString(rec.runId, 'runId', 128)
    if (rec.compare !== undefined && rec.compare !== null) {
      if (typeof rec.compare !== 'number' || !Number.isSafeInteger(rec.compare) || rec.compare < 1) {
        throw new EngineApiError(400, 'bad_param', 'compare flow_id trace không hợp lệ')
      }
      out.compare = rec.compare
    }
    return api().traceFlow(projectId, out)
  })
  on('graph:arch-story', (pid: unknown, opts?: unknown) => {
    const projectId = assertProjectId(pid)
    if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn arch story không hợp lệ')
    }
    const rec = (opts ?? {}) as Record<string, unknown>
    const out: { parent?: string; focus?: string; lang?: 'vi' | 'en' } = {}
    if (rec.parent !== undefined && rec.parent !== null) out.parent = assertNonEmptyString(rec.parent, 'parent', 1024)
    if (rec.focus !== undefined && rec.focus !== null) out.focus = assertNonEmptyString(rec.focus, 'focus', 1024)
    if (rec.lang !== undefined && rec.lang !== null) {
      if (rec.lang !== 'vi' && rec.lang !== 'en') throw new EngineApiError(400, 'bad_param', 'lang không hợp lệ')
      out.lang = rec.lang
    }
    return api().archStory(projectId, out)
  })
  on('graph:semantic-twin', (pid: string, opts: unknown) =>
    api().semanticTwin(assertProjectId(pid), sanitizeSemanticTwinOpts(opts)))
  on('graph:symbol-profile', (pid: string, opts: unknown) =>
    api().symbolProfile(assertProjectId(pid), sanitizeSymbolProfileOpts(opts)))
  on('graph:file-outline', (pid: string, path: unknown, opts?: unknown) =>
    api().fileOutline(assertProjectId(pid), assertNonEmptyString(path, 'path', 2048), sanitizeOutlineOpts(opts)))
  on('graph:file-grep', (pid: string, opts: unknown) =>
    api().fileGrep(assertProjectId(pid), sanitizeFileGrepOpts(opts)))
  on('graph:tour', (pid: string, lang?: 'vi' | 'en') => api().tour(pid, lang))
  on('graph:locate', (pid: string, file: string, line: number) => api().locate(pid, file, line))
  on('graph:context', (pid: string, q: string, budget?: number, opts?: unknown) => {
    const safeOpts = sanitizeContextOpts(opts)
    return safeOpts ? api().context(assertProjectId(pid), q, budget, safeOpts) : api().context(pid, q, budget)
  })
  on('graph:map', (pid: string, o?: { parent?: string; detail?: number; includeHyperedges?: boolean }) =>
    api().map(assertProjectId(pid), o)
  )
  on('graph:cycles', (pid: string, opts?: unknown) => api().cycles(assertProjectId(pid), sanitizeCyclesOpts(opts)))
  on('graph:topo-order', (pid: string, order: TopoOrderDirection, limit?: number, opts?: unknown) => {
    const t = sanitizeTopoOrder(order, limit)
    return api().topoOrder(pid, t.order, t.limit, sanitizeTopoOpts(opts))
  })
  on('graph:edge-evidence', (pid: string, opts: unknown) => api().edgeEvidence(pid, sanitizeEdgeEvidenceOpts(opts)))
  on('graph:evidence', (pid: string, opts: unknown) => {
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
      throw new EngineApiError(400, 'bad_param', 'Tham số bằng chứng không hợp lệ')
    }
    const rec = opts as Record<string, unknown>
    const fromBlock = typeof rec.fromBlock === 'string' && rec.fromBlock.trim() ? rec.fromBlock.trim() : undefined
    const toBlock = typeof rec.toBlock === 'string' && rec.toBlock.trim() ? rec.toBlock.trim() : undefined
    const hasBlocks = fromBlock !== undefined || toBlock !== undefined
    const hasEdge = rec.edge !== undefined
    const hasClaim = rec.claim !== undefined
    const hasDiagramDiff = rec.view === 'diagram_diff' || rec.diagramSource !== undefined
    const selected = Number(hasBlocks) + Number(hasEdge) + Number(hasClaim) + Number(hasDiagramDiff)
    if (selected !== 1) {
      throw new EngineApiError(
        400,
        'bad_param',
        'Chỉ cung cấp đúng một trong bốn: (fromBlock, toBlock), edge, claim hoặc diagram_diff'
      )
    }
    const limit = typeof rec.limit === 'number' && Number.isSafeInteger(rec.limit)
      ? Math.max(1, Math.min(200, rec.limit))
      : undefined
    if (hasDiagramDiff) {
      if (rec.view !== undefined && rec.view !== 'diagram_diff') {
        throw new EngineApiError(400, 'bad_param', 'view bằng chứng không hợp lệ')
      }
      const diagramSource = assertNonEmptyString(rec.diagramSource, 'diagramSource', 200_000)
      let diagramFormat: DiagramInputFormat | undefined
      if (rec.diagramFormat !== undefined && rec.diagramFormat !== null) {
        if (
          rec.diagramFormat !== 'mermaid' &&
          rec.diagramFormat !== 'drawio' &&
          rec.diagramFormat !== 'excalidraw' &&
          rec.diagramFormat !== 'svg'
        ) {
          throw new EngineApiError(400, 'bad_param', 'diagramFormat không hợp lệ')
        }
        diagramFormat = rec.diagramFormat
      }
      let scopeNodeIds: string[] | undefined
      if (rec.scopeNodeIds !== undefined && rec.scopeNodeIds !== null) {
        if (!Array.isArray(rec.scopeNodeIds) || rec.scopeNodeIds.length > 500) {
          throw new EngineApiError(400, 'bad_param', 'scopeNodeIds không hợp lệ')
        }
        scopeNodeIds = rec.scopeNodeIds.map((id) => assertNonEmptyString(id, 'scopeNodeId', 1024))
      }
      return api().evidence(assertProjectId(pid), {
        view: 'diagram_diff',
        diagramSource,
        ...(diagramFormat ? { diagramFormat } : {}),
        ...(scopeNodeIds ? { scopeNodeIds } : {}),
        ...(limit ? { limit } : {})
      })
    }
    if (hasBlocks) {
      if (!fromBlock || !toBlock) {
        throw new EngineApiError(400, 'bad_param', 'Cần cả fromBlock và toBlock')
      }
      return api().evidence(assertProjectId(pid), { fromBlock, toBlock, ...(limit ? { limit } : {}) })
    }
    if (hasEdge) {
      return api().evidence(assertProjectId(pid), {
        edge: sanitizeEdgeEvidenceOpts(rec.edge),
        ...(limit ? { limit } : {})
      })
    }
    const claim = rec.claim
    if (typeof claim === 'string') {
      if (!claim.trim()) throw new EngineApiError(400, 'bad_param', 'claim không được rỗng')
      return api().evidence(assertProjectId(pid), { claim: claim.trim(), ...(limit ? { limit } : {}) })
    }
    if (claim && typeof claim === 'object' && !Array.isArray(claim)) {
      return api().evidence(assertProjectId(pid), {
        claim: claim as Record<string, unknown>,
        ...(limit ? { limit } : {})
      })
    }
    throw new EngineApiError(400, 'bad_param', 'claim không hợp lệ')
  })
  on('graph:ast-search', async (pid: string, pattern: unknown, opts?: AstSearchOptions) => {
    const projectId = assertProjectId(pid)
    const t = sanitizeAstSearch(pattern, opts)
    if (t.file || t.scope_files?.length || t.move_to || (t.action === 'move' && t.target)) {
      const root = await rootOf(projectId)
      if (t.file) resolveInside(root, t.file)
      if (t.move_to) resolveInside(root, t.move_to)
      if (t.scope_files) {
        for (const sf of t.scope_files) resolveInside(root, sf)
      }
      if (t.action === 'move' && t.target) {
        const safeTarget = assertSafeProjectRelPath(t.target, 'target', 1024)
        resolveInside(root, safeTarget)
      }
    }
    const result = await api().astSearch(projectId, t.pattern, {
      lang: t.lang,
      limit: t.limit,
      timeoutS: t.timeoutS,
      ...(t.captures !== undefined ? { captures: t.captures } : {}),
      ...(t.context !== undefined ? { context: t.context } : {}),
      ...(t.excludePattern ? { excludePattern: t.excludePattern } : {}),
      ...(t.mode ? { mode: t.mode } : {}),
      ...(t.file ? { file: t.file } : {}),
      ...(t.line !== undefined ? { line: t.line } : {}),
      ...(t.utf16Col !== undefined ? { utf16Col: t.utf16Col } : {}),
      ...(t.byteOffset !== undefined ? { byteOffset: t.byteOffset } : {}),
      ...(t.bufferVersion !== undefined ? { bufferVersion: t.bufferVersion as never } : {}),
      ...(t.rules !== undefined ? { rules: t.rules } : {}),
      ...(t.runTests !== undefined ? { runTests: t.runTests } : {}),
      ...(t.category ? { category: t.category } : {}),
      ...(t.textOverride !== undefined ? { textOverride: t.textOverride } : {}),
      ...(t.action ? { action: t.action } : {}),
      ...(t.target !== undefined ? { target: t.target } : {}),
      ...(t.replacement !== undefined ? { replacement: t.replacement } : {}),
      ...(t.new_name !== undefined ? { new_name: t.new_name } : {}),
      ...(t.move_to !== undefined ? { move_to: t.move_to } : {}),
      ...(t.rule_set !== undefined ? { rule_set: t.rule_set } : {}),
      ...(t.scope_files !== undefined ? { scope_files: t.scope_files } : {}),
      ...(t.expected_revision !== undefined ? { expected_revision: t.expected_revision } : {})
    })
    return filterRewritePreviewResult(result)
  })

  const BATCH_ALLOWED_TOOLS = new Set([
    'search',
    'get_node',
    'get_neighbors',
    'get_impact',
    'trace_flow',
    'list_routes',
    'list_screens',
    'get_architecture',
    'recall'
  ])
  const BATCH_FORBIDDEN_KEYS = new Set([
    'cypher',
    'sql',
    'script',
    'code',
    'eval',
    'expr',
    'expression',
    'command',
    'cmd',
    'shell',
    'project_path',
    'repository',
    'repositories',
    'global_graph',
    '__proto__',
    'constructor',
    'prototype'
  ])
  const assertSafeBatchParams = (params: unknown, depth = 0): Record<string, unknown> => {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new EngineApiError(400, 'bad_param', 'Tham số params của bước batch_query phải là object')
    }
    if (depth > 4) {
      throw new EngineApiError(400, 'bad_param', 'Tham số params lồng quá sâu trong batch_query')
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
      const lowered = k.trim().toLowerCase()
      if (!lowered || lowered.length > 64 || BATCH_FORBIDDEN_KEYS.has(lowered)) {
        throw new EngineApiError(400, 'bad_param', `Tham số không được phép trong batch_query: ${k}`)
      }
      if ((lowered === 'file' || lowered === 'path') && typeof v === 'string') {
        const clean = v.trim().replace(/\\/g, '/')
        if (clean.includes('..') || clean.startsWith('/') || isProtectedRel(clean)) {
          throw new EngineApiError(403, 'protected_path', 'Đường dẫn tệp bị bảo vệ hoặc không hợp lệ')
        }
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = assertSafeBatchParams(v, depth + 1)
      } else {
        out[k] = v
      }
    }
    return out
  }
  on('graph:batch-query', async (pid: unknown, rawReq: unknown) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    if (!rawReq || typeof rawReq !== 'object' || Array.isArray(rawReq)) {
      throw new EngineApiError(400, 'bad_param', 'Yêu cầu batch_query phải là JSON object')
    }
    const rec = rawReq as Record<string, unknown>
    for (const k of Object.keys(rec)) {
      if (!['steps', 'token_budget', 'byte_budget', 'max_steps', 'compact'].includes(k)) {
        throw new EngineApiError(400, 'bad_param', `Trường không hỗ trợ trong batch_query: ${k}`)
      }
    }
    let maxSteps = 10
    if (rec.max_steps !== undefined && rec.max_steps !== null) {
      if (typeof rec.max_steps !== 'number' || !Number.isSafeInteger(rec.max_steps) || rec.max_steps < 1 || rec.max_steps > 10) {
        throw new EngineApiError(400, 'bad_param', 'max_steps phải là số nguyên trong [1, 10]')
      }
      maxSteps = rec.max_steps
    }
    let tokenBudget: number | undefined
    if (rec.token_budget !== undefined && rec.token_budget !== null) {
      if (typeof rec.token_budget !== 'number' || !Number.isSafeInteger(rec.token_budget) || rec.token_budget < 1 || rec.token_budget > 524_288) {
        throw new EngineApiError(400, 'bad_param', 'token_budget không hợp lệ')
      }
      tokenBudget = rec.token_budget
    }
    let byteBudget: number | undefined
    if (rec.byte_budget !== undefined && rec.byte_budget !== null) {
      if (typeof rec.byte_budget !== 'number' || !Number.isSafeInteger(rec.byte_budget) || rec.byte_budget < 1 || rec.byte_budget > 2_097_152) {
        throw new EngineApiError(400, 'bad_param', 'byte_budget không hợp lệ')
      }
      byteBudget = rec.byte_budget
    }
    const compact = typeof rec.compact === 'boolean' ? rec.compact : undefined
    if (!Array.isArray(rec.steps) || rec.steps.length === 0 || rec.steps.length > maxSteps) {
      throw new EngineApiError(400, 'bad_param', `steps phải có từ 1 đến ${maxSteps} bước`)
    }
    const seenIds = new Set<string>()
    const steps: Array<{ id: string; tool: import('@nexgraph/contracts/m5-extensions').BatchQueryToolName; params: Record<string, unknown>; depends_on?: string; ref_field?: string; limit?: number }> = []
    for (let i = 0; i < rec.steps.length; i++) {
      const rawStep = rec.steps[i]
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
        throw new EngineApiError(400, 'bad_param', `Bước #${i + 1} không hợp lệ`)
      }
      const s = rawStep as Record<string, unknown>
      const id = assertNonEmptyString(s.id, `steps[${i}].id`, 128)
      if (seenIds.has(id)) {
        throw new EngineApiError(400, 'bad_param', `Trùng id bước trong batch_query: ${id}`)
      }
      seenIds.add(id)
      const tool = typeof s.tool === 'string' ? s.tool.trim() : ''
      if (!tool) throw new EngineApiError(400, 'bad_param', `Thiếu tên tool ở bước ${id}`)
      if (tool === 'batch_query' || tool === 'nexgraph_batch_query' || !BATCH_ALLOWED_TOOLS.has(tool)) {
        throw new EngineApiError(400, 'forbidden_tool', `Công cụ ${tool} không nằm trong danh sách đọc được phép của batch_query`)
      }
      const params = assertSafeBatchParams(s.params ?? {})
      const dependsOn = typeof s.depends_on === 'string' && s.depends_on.trim() ? assertNonEmptyString(s.depends_on, `steps[${i}].depends_on`, 128) : undefined
      const refField = typeof s.ref_field === 'string' && s.ref_field.trim() ? assertNonEmptyString(s.ref_field, `steps[${i}].ref_field`, 128) : undefined
      if (refField && !dependsOn) {
        throw new EngineApiError(400, 'bad_param', `ref_field ở bước ${id} yêu cầu có depends_on`)
      }
      let limit: number | undefined
      if (s.limit !== undefined && s.limit !== null) {
        if (typeof s.limit !== 'number' || !Number.isSafeInteger(s.limit) || s.limit < 1 || s.limit > 2000) {
          throw new EngineApiError(400, 'bad_param', `limit ở bước ${id} không hợp lệ`)
        }
        limit = s.limit
      }
      steps.push({
        id,
        tool: tool as import('@nexgraph/contracts/m5-extensions').BatchQueryToolName,
        params,
        ...(dependsOn ? { depends_on: dependsOn } : {}),
        ...(refField ? { ref_field: refField } : {}),
        ...(limit !== undefined ? { limit } : {})
      })
    }
    return api().batchQuery(safePid, {
      steps,
      ...(tokenBudget !== undefined ? { token_budget: tokenBudget } : {}),
      ...(byteBudget !== undefined ? { byte_budget: byteBudget } : {}),
      ...(rec.max_steps !== undefined ? { max_steps: maxSteps } : {}),
      ...(compact !== undefined ? { compact } : {})
    })
  })

  // Nguồn ngoài thư mục (W6): engine kiểm URL (chỉ GitHub/GitLab khi clone; guard SSRF khi tải).
  on('sources:clone', async (url: string, opts?: CloneOptions) => ({ jobId: (await api().cloneProject(url, opts)).job_id }))
  on('sources:list', (pid: string) => api().listSources(pid))
  on('sources:add', async (pid: string, url: string, opts?: SourceAddOptions) => ({ jobId: (await api().addSource(pid, url, opts)).job_id }))
  on('sources:remove', (pid: string, name: string) => api().removeSource(pid, name))

  // Bộ nhớ làm việc (W10 / W2.1 bi-temporal): mọi ghi đi qua engine, engine giữ khoá ghi của dự án.
  on('memory:recall', (pid: string, q: MemoryQuery) => {
    const safeQ = q && typeof q === 'object' ? { ...q } : {}
    if (
      safeQ.scope !== undefined &&
      safeQ.scope !== 'memory' &&
      safeQ.scope !== 'investigation' &&
      safeQ.scope !== 'annotations' &&
      safeQ.scope !== 'lessons' &&
      safeQ.scope !== 'all'
    ) {
      throw new EngineApiError(400, 'bad_param', 'Phạm vi truy hồi không hợp lệ')
    }
    if (safeQ.as_of !== undefined && safeQ.as_of !== null) {
      if (typeof safeQ.as_of !== 'number' || !Number.isFinite(safeQ.as_of) || safeQ.as_of < 0) {
        throw new EngineApiError(400, 'bad_param', 'Mốc as_of không hợp lệ')
      }
      safeQ.as_of = Math.floor(safeQ.as_of)
    }
    if (safeQ.known_at !== undefined && safeQ.known_at !== null) {
      if (typeof safeQ.known_at !== 'number' || !Number.isFinite(safeQ.known_at) || safeQ.known_at < 0) {
        throw new EngineApiError(400, 'bad_param', 'Mốc known_at không hợp lệ')
      }
      safeQ.known_at = Math.floor(safeQ.known_at)
    }
    return api().recallMemory(assertProjectId(pid), safeQ)
  })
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
  on('global:contracts', async (rawQuery: unknown) => {
    if (!rawQuery || typeof rawQuery !== 'object' || Array.isArray(rawQuery)) {
      throw new EngineApiError(400, 'bad_param', 'Tham số truy vấn hợp đồng liên repo không hợp lệ')
    }
    const rec = rawQuery as Record<string, unknown>
    if (!Array.isArray(rec.projectIds) || rec.projectIds.length > 100) {
      throw new EngineApiError(400, 'bad_param', 'Danh sách projectIds không hợp lệ')
    }
    const safeProjectIds = rec.projectIds.map((pid) => assertProjectId(pid))
    await Promise.all(safeProjectIds.map((pid) => rootOf(pid)))
    const limit = typeof rec.limit === 'number' && Number.isSafeInteger(rec.limit)
      ? Math.max(1, Math.min(200, rec.limit))
      : undefined
    const protocol = typeof rec.protocol === 'string' && rec.protocol.trim() ? rec.protocol.trim().slice(0, 64) : undefined
    const repoId = typeof rec.repoId === 'string' && rec.repoId.trim() ? assertProjectId(rec.repoId.trim()) : undefined
    const status = typeof rec.status === 'string' && rec.status.trim() ? rec.status.trim().slice(0, 64) : undefined
    const cursor = typeof rec.cursor === 'string' && rec.cursor.trim() ? rec.cursor.trim().slice(0, 512) : undefined
    const q = typeof rec.q === 'string' && rec.q.trim() && !rec.q.includes('\0') ? rec.q.trim().slice(0, 256) : undefined
    const includeUnmatched = typeof rec.includeUnmatched === 'boolean' ? rec.includeUnmatched : undefined
    const res = await api().getGlobalContracts({
      projectIds: safeProjectIds,
      ...(protocol ? { protocol } : {}),
      ...(repoId ? { repoId } : {}),
      ...(status ? { status } : {}),
      ...(cursor ? { cursor } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(includeUnmatched !== undefined ? { includeUnmatched } : {}),
      ...(q ? { q } : {})
    })
    return {
      ...res,
      items: (Array.isArray(res.items) ? res.items : []).filter((item) => {
        const extra = item as unknown as { provider?: { file?: string }; consumer?: { file?: string } }
        return (!extra.provider?.file || !isProtectedRel(extra.provider.file)) &&
          (!extra.consumer?.file || !isProtectedRel(extra.consumer.file))
      })
    }
  })
  on('global:contract-detail', async (contractId: unknown, rawQuery?: unknown) => {
    const safeId = assertNonEmptyString(contractId, 'contractId', 256)
    let safeProjectIds: string[] | undefined
    if (rawQuery !== undefined && rawQuery !== null) {
      if (typeof rawQuery !== 'object' || Array.isArray(rawQuery)) {
        throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn chi tiết hợp đồng không hợp lệ')
      }
      const rec = rawQuery as Record<string, unknown>
      if (rec.projectIds !== undefined && rec.projectIds !== null) {
        if (!Array.isArray(rec.projectIds) || rec.projectIds.length > 100) {
          throw new EngineApiError(400, 'bad_param', 'Danh sách projectIds không hợp lệ')
        }
        safeProjectIds = rec.projectIds.map((pid) => assertProjectId(pid))
        await Promise.all(safeProjectIds.map((pid) => rootOf(pid)))
      }
    }
    const item = await api().getGlobalContractDetail(safeId, safeProjectIds)
    const extra = item as unknown as { provider?: { file?: string }; consumer?: { file?: string } } | null | undefined
    if (extra && ((extra.provider?.file && isProtectedRel(extra.provider.file)) || (extra.consumer?.file && isProtectedRel(extra.consumer.file)))) {
      throw new EngineApiError(403, 'protected_path', 'Hợp đồng nằm trong đường dẫn được bảo vệ')
    }
    return item
  })
  // Pull request (W7): engine gọi `gh` chỉ đọc; số PR được engine kiểm lại.
  on('prs:status', (pid: string) => api().prStatus(pid))
  on('prs:list', (pid: string, opts?: PrFilterOptions) => api().listPrs(pid, opts))
  on('prs:detail', (pid: string, n: number) => api().prDetail(pid, n))
}
