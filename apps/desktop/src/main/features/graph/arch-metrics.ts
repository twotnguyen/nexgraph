import type {
  CouplingMatrixCell,
  CouplingModuleMetric,
  CouplingReport,
  HyperedgeDetail,
  HyperedgeLayerData,
  HyperedgeMemberDetail,
  NodeHideSimulationResult,
  RoleGraphDirection,
  RoleMetricKind,
  RoleMetricsReport,
  RoleProjectionUnit
} from '@nexgraph/contracts/m3-analysis'
import { EngineApiError } from '../../platform/engine/api'
import type { EngineHandle } from '../../platform/engine/launcher'
import { ownerIdOf, type IpcContext } from '../../platform/ipc-context'

const ROLE_METRICS = new Set<RoleMetricKind>([
  'pagerank',
  'hits_hub',
  'hits_authority',
  'betweenness',
  'articulation',
  'bridge',
  'k_core',
  'onion',
  'disparity'
])

const PROJECTION_UNITS = new Set<RoleProjectionUnit>(['file', 'module', 'symbol', 'community'])
const GRAPH_DIRECTIONS = new Set<RoleGraphDirection>(['directed', 'undirected'])
const MAX_HIDDEN_SIMULATE_NODES = 200

export interface RoleMetricsQueryOptions {
  metric?: RoleMetricKind
  scope?: RoleProjectionUnit
  direction?: RoleGraphDirection
  parent?: string
  excludeHubs?: boolean
  excludeHubsPercentile?: number
  duplicateEdgePolicy?: string
  relations?: string[]
  limit?: number
  sampleCount?: number
  snapshotLabel?: string
}

export interface SimulateHideOptions {
  hiddenNodeIds: string[]
  scope?: RoleProjectionUnit
  direction?: RoleGraphDirection
  parent?: string
  duplicateEdgePolicy?: string
  relations?: string[]
}

export interface CouplingQueryOptions {
  scope?: RoleProjectionUnit
  parent?: string
  includeAbstractness?: boolean
  relations?: string[]
  maxSampleEdges?: number
  snapshotLabel?: string
}

export interface HyperedgeQueryOptions {
  projection?: RoleProjectionUnit
  parent?: string
  communityId?: string
  includeInferred?: boolean
  nguon?: string
  limit?: number
}

export function assertArchMetricsProjectId(pid: unknown): string {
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
  return val.trim()
}

function sanitizeRelations(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const items = raw.split(',').map((s) => s.trim()).filter(Boolean)
    return items.length ? items.slice(0, 32) : undefined
  }
  if (!Array.isArray(raw) || raw.length > 32) {
    throw new EngineApiError(400, 'bad_param', 'Danh sách quan hệ không hợp lệ')
  }
  const list = raw.map((item) => assertNonEmptyString(item, 'relation', 64))
  return list.length ? list : undefined
}

export function sanitizeRoleMetricsOpts(raw: unknown): RoleMetricsQueryOptions {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn chỉ số vai trò không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: RoleMetricsQueryOptions = {}
  if (rec.metric !== undefined && rec.metric !== null) {
    if (typeof rec.metric !== 'string' || !ROLE_METRICS.has(rec.metric as RoleMetricKind)) {
      throw new EngineApiError(400, 'bad_param', 'Thước đo vai trò không hợp lệ')
    }
    out.metric = rec.metric as RoleMetricKind
  }
  if (rec.scope !== undefined && rec.scope !== null) {
    if (typeof rec.scope !== 'string' || !PROJECTION_UNITS.has(rec.scope as RoleProjectionUnit)) {
      throw new EngineApiError(400, 'bad_param', 'Phép chiếu đơn vị nút không hợp lệ')
    }
    out.scope = rec.scope as RoleProjectionUnit
  }
  if (rec.direction !== undefined && rec.direction !== null) {
    if (typeof rec.direction !== 'string' || !GRAPH_DIRECTIONS.has(rec.direction as RoleGraphDirection)) {
      throw new EngineApiError(400, 'bad_param', 'Hướng đồ thị không hợp lệ')
    }
    out.direction = rec.direction as RoleGraphDirection
  }
  if (rec.parent !== undefined && rec.parent !== null) {
    out.parent = assertNonEmptyString(rec.parent, 'parent', 1024)
  }
  if (rec.excludeHubs !== undefined) {
    if (typeof rec.excludeHubs !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn excludeHubs không hợp lệ')
    }
    out.excludeHubs = rec.excludeHubs
  }
  if (rec.excludeHubsPercentile !== undefined && rec.excludeHubsPercentile !== null) {
    if (
      typeof rec.excludeHubsPercentile !== 'number' ||
      !Number.isFinite(rec.excludeHubsPercentile) ||
      rec.excludeHubsPercentile < 0 ||
      rec.excludeHubsPercentile > 100
    ) {
      throw new EngineApiError(400, 'bad_param', 'excludeHubsPercentile không hợp lệ')
    }
    out.excludeHubsPercentile = rec.excludeHubsPercentile
  }
  if (rec.duplicateEdgePolicy !== undefined && rec.duplicateEdgePolicy !== null) {
    out.duplicateEdgePolicy = assertNonEmptyString(rec.duplicateEdgePolicy, 'duplicateEdgePolicy', 32)
  }
  const relations = sanitizeRelations(rec.relations)
  if (relations) out.relations = relations
  if (rec.limit !== undefined && rec.limit !== null) {
    if (typeof rec.limit !== 'number' || !Number.isSafeInteger(rec.limit) || rec.limit < 1 || rec.limit > 2000) {
      throw new EngineApiError(400, 'bad_param', 'Giới hạn số nút chỉ số vai trò không hợp lệ')
    }
    out.limit = rec.limit
  }
  if (rec.sampleCount !== undefined && rec.sampleCount !== null) {
    if (typeof rec.sampleCount !== 'number' || !Number.isSafeInteger(rec.sampleCount) || rec.sampleCount < 1 || rec.sampleCount > 5000) {
      throw new EngineApiError(400, 'bad_param', 'Số mẫu xấp xỉ không hợp lệ')
    }
    out.sampleCount = rec.sampleCount
  }
  if (rec.snapshotLabel !== undefined && rec.snapshotLabel !== null) {
    out.snapshotLabel = assertNonEmptyString(rec.snapshotLabel, 'snapshotLabel', 128)
  }
  return out
}

export function sanitizeSimulateHideOpts(raw: unknown): SimulateHideOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Thiếu danh sách nút ẩn mô phỏng')
  }
  const rec = raw as Record<string, unknown>
  if (!Array.isArray(rec.hiddenNodeIds) || rec.hiddenNodeIds.length > MAX_HIDDEN_SIMULATE_NODES) {
    throw new EngineApiError(400, 'bad_param', 'Danh sách nút ẩn mô phỏng không hợp lệ')
  }
  const hiddenNodeIds = [...new Set(rec.hiddenNodeIds.map((id) => assertNonEmptyString(id, 'hiddenNodeId', 1024)))]
  const out: SimulateHideOptions = { hiddenNodeIds }
  if (rec.scope !== undefined && rec.scope !== null) {
    if (typeof rec.scope !== 'string' || !PROJECTION_UNITS.has(rec.scope as RoleProjectionUnit)) {
      throw new EngineApiError(400, 'bad_param', 'Phép chiếu mô phỏng không hợp lệ')
    }
    out.scope = rec.scope as RoleProjectionUnit
  }
  if (rec.direction !== undefined && rec.direction !== null) {
    if (typeof rec.direction !== 'string' || !GRAPH_DIRECTIONS.has(rec.direction as RoleGraphDirection)) {
      throw new EngineApiError(400, 'bad_param', 'Hướng mô phỏng không hợp lệ')
    }
    out.direction = rec.direction as RoleGraphDirection
  }
  if (rec.parent !== undefined && rec.parent !== null) {
    out.parent = assertNonEmptyString(rec.parent, 'parent', 1024)
  }
  if (rec.duplicateEdgePolicy !== undefined && rec.duplicateEdgePolicy !== null) {
    out.duplicateEdgePolicy = assertNonEmptyString(rec.duplicateEdgePolicy, 'duplicateEdgePolicy', 32)
  }
  const relations = sanitizeRelations(rec.relations)
  if (relations) out.relations = relations
  return out
}

export function sanitizeCouplingOpts(raw: unknown): CouplingQueryOptions {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn ma trận DSM không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: CouplingQueryOptions = {}
  if (rec.scope !== undefined && rec.scope !== null) {
    if (typeof rec.scope !== 'string' || !PROJECTION_UNITS.has(rec.scope as RoleProjectionUnit)) {
      throw new EngineApiError(400, 'bad_param', 'Phép chiếu ma trận DSM không hợp lệ')
    }
    out.scope = rec.scope as RoleProjectionUnit
  }
  if (rec.parent !== undefined && rec.parent !== null) {
    out.parent = assertNonEmptyString(rec.parent, 'parent', 1024)
  }
  if (rec.includeAbstractness !== undefined) {
    if (typeof rec.includeAbstractness !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn includeAbstractness không hợp lệ')
    }
    out.includeAbstractness = rec.includeAbstractness
  }
  const relations = sanitizeRelations(rec.relations)
  if (relations) out.relations = relations
  if (rec.maxSampleEdges !== undefined && rec.maxSampleEdges !== null) {
    if (typeof rec.maxSampleEdges !== 'number' || !Number.isSafeInteger(rec.maxSampleEdges) || rec.maxSampleEdges < 1 || rec.maxSampleEdges > 500) {
      throw new EngineApiError(400, 'bad_param', 'maxSampleEdges không hợp lệ')
    }
    out.maxSampleEdges = rec.maxSampleEdges
  }
  if (rec.snapshotLabel !== undefined && rec.snapshotLabel !== null) {
    out.snapshotLabel = assertNonEmptyString(rec.snapshotLabel, 'snapshotLabel', 128)
  }
  return out
}

export function sanitizeHyperedgesOpts(raw: unknown): HyperedgeQueryOptions {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn siêu cạnh không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const out: HyperedgeQueryOptions = {}
  if (rec.projection !== undefined && rec.projection !== null) {
    if (typeof rec.projection !== 'string' || !PROJECTION_UNITS.has(rec.projection as RoleProjectionUnit)) {
      throw new EngineApiError(400, 'bad_param', 'Phép chiếu siêu cạnh không hợp lệ')
    }
    out.projection = rec.projection as RoleProjectionUnit
  }
  if (rec.parent !== undefined && rec.parent !== null) {
    out.parent = assertNonEmptyString(rec.parent, 'parent', 1024)
  }
  if (rec.communityId !== undefined && rec.communityId !== null) {
    out.communityId = assertNonEmptyString(rec.communityId, 'communityId', 256)
  }
  if (rec.includeInferred !== undefined) {
    if (typeof rec.includeInferred !== 'boolean') {
      throw new EngineApiError(400, 'bad_param', 'Tuỳ chọn includeInferred không hợp lệ')
    }
    out.includeInferred = rec.includeInferred
  }
  if (rec.nguon !== undefined && rec.nguon !== null) {
    out.nguon = assertNonEmptyString(rec.nguon, 'nguon', 128)
  }
  if (rec.limit !== undefined && rec.limit !== null) {
    if (typeof rec.limit !== 'number' || !Number.isSafeInteger(rec.limit) || rec.limit < 1 || rec.limit > 1000) {
      throw new EngineApiError(400, 'bad_param', 'Giới hạn siêu cạnh không hợp lệ')
    }
    out.limit = rec.limit
  }
  return out
}

/**
 * Chuẩn hoá báo cáo Coupling/DSM (B08):
 * - Bắt buộc `instability === null` khi `ca + ce === 0` (nút cô lập không bao giờ hiển thị `I = 0`).
 * - Giữ quy ước dấu `from_minus_to` (`ΔI = I(from) - I(to)`), và `null` nếu một đầu chưa xác định.
 */
export function normalizeCouplingReport(raw: CouplingReport): CouplingReport {
  const instabilityById = new Map<string, number | null>()
  const modules: CouplingModuleMetric[] = (raw.modules ?? []).map((m) => {
    const ca = Number.isFinite(m.ca) ? Math.max(0, Math.floor(m.ca)) : 0
    const ce = Number.isFinite(m.ce) ? Math.max(0, Math.floor(m.ce)) : 0
    const denom = ca + ce
    const instability = denom === 0 ? null : (typeof m.instability === 'number' && Number.isFinite(m.instability) ? m.instability : ce / denom)
    instabilityById.set(m.id, instability)
    return {
      ...m,
      ca,
      ce,
      instability
    }
  })

  const normalizeCell = (c: CouplingMatrixCell): CouplingMatrixCell => {
    const iFrom = instabilityById.get(c.from) ?? null
    const iTo = instabilityById.get(c.to) ?? null
    const delta = iFrom !== null && iTo !== null ? iFrom - iTo : null
    const violation = delta !== null ? delta < 0 : Boolean(c.sdp_violation && iFrom !== null && iTo !== null)
    return {
      ...c,
      instability_delta: delta,
      sdp_violation: violation
    }
  }

  const cells = (raw.cells ?? []).map(normalizeCell)
  const sdpViolations = cells.filter((c) => c.sdp_violation)

  return {
    ...raw,
    delta_convention: raw.delta_convention || 'from_minus_to',
    modules,
    cells,
    sdp_violations: sdpViolations
  }
}

/**
 * Chuẩn hoá báo cáo chỉ số vai trò (B07): bảo toàn `null` (không biến phần chưa tính hoặc bị huỷ thành `0`).
 */
export function normalizeRoleMetricsReport(raw: RoleMetricsReport): RoleMetricsReport {
  return {
    ...raw,
    nodes: (raw.nodes ?? []).map((n) => ({
      ...n,
      pagerank: typeof n.pagerank === 'number' && Number.isFinite(n.pagerank) ? n.pagerank : null,
      hits_hub: typeof n.hits_hub === 'number' && Number.isFinite(n.hits_hub) ? n.hits_hub : null,
      hits_authority: typeof n.hits_authority === 'number' && Number.isFinite(n.hits_authority) ? n.hits_authority : null,
      betweenness: typeof n.betweenness === 'number' && Number.isFinite(n.betweenness) ? n.betweenness : null,
      k_core: typeof n.k_core === 'number' && Number.isFinite(n.k_core) ? n.k_core : null,
      onion_layer: typeof n.onion_layer === 'number' && Number.isFinite(n.onion_layer) ? n.onion_layer : null,
      percentile: typeof n.percentile === 'number' && Number.isFinite(n.percentile) ? n.percentile : null
    })),
    bridges: raw.bridges ?? [],
    articulation_points: raw.articulation_points ?? []
  }
}

/**
 * Chuẩn hoá lớp siêu cạnh (B11): giữ nguyên thành viên kèm `vai_tro` và `nguon`,
 * không bao giờ tự bung siêu cạnh 3+ nút thành tập cạnh `CALLS` đôi.
 */
export function normalizeHyperedgeLayer(raw: HyperedgeLayerData): HyperedgeLayerData {
  const hyperedges: HyperedgeDetail[] = (raw.hyperedges ?? []).map((he) => {
    const nguon = (typeof he.nguon === 'string' && he.nguon.trim()) || he.origin || 'extracted'
    const members: HyperedgeMemberDetail[] = (he.members ?? []).map((m) => ({
      ...m,
      vai_tro: typeof m.vai_tro === 'string' && m.vai_tro.trim() ? m.vai_tro.trim() : null
    }))
    return {
      ...he,
      nguon,
      inferred: Boolean(he.inferred || he.confidence === 'INFERRED' || nguon === 'inferred'),
      members
    }
  })

  return {
    ...raw,
    hyperedges,
    hulls: (raw.hulls ?? []).map((h) => ({
      ...h,
      render_mode: h.node_ids.length >= 3 ? h.render_mode : 'table'
    }))
  }
}

type AbortReason = 'timeout' | 'cancelled' | null

class ArchMetricsCancelledSignal extends Error {
  constructor() {
    super('Phép tính chỉ số đã bị huỷ.')
    this.name = 'ArchMetricsCancelledSignal'
  }
}

function cancelledRoleMetricsReport(opts: RoleMetricsQueryOptions): RoleMetricsReport {
  return {
    meta: {
      graph_direction: opts.direction ?? 'directed',
      projection_unit: opts.scope ?? 'file',
      scope: opts.scope ?? 'file',
      duplicate_edge_policy: (opts.duplicateEdgePolicy as 'collapse' | 'sum_weight' | 'preserve') ?? 'collapse',
      approximated: false,
      sample_count: opts.sampleCount ?? null,
      iterations: null,
      converged: null,
      budget_exhausted: false,
      hub_excluded: Boolean(opts.excludeHubs),
      snapshot_label: opts.snapshotLabel ?? null,
      cancelled: true
    },
    metric: opts.metric ?? 'pagerank',
    total_nodes: 0,
    total_edges: 0,
    nodes: [],
    bridges: [],
    articulation_points: [],
    max_k_core: null,
    max_onion_layer: null
  }
}

function cancelledSimulateHideResult(opts: SimulateHideOptions): NodeHideSimulationResult {
  return {
    hidden_node_ids: opts.hiddenNodeIds,
    components_before: 0,
    components_after: 0,
    broken_edges: 0,
    disconnected_node_ids: [],
    meta: {
      graph_direction: opts.direction ?? 'undirected',
      projection_unit: opts.scope ?? 'file',
      scope: opts.scope ?? 'file',
      duplicate_edge_policy: (opts.duplicateEdgePolicy as 'collapse' | 'sum_weight' | 'preserve') ?? 'collapse',
      approximated: false,
      sample_count: null,
      iterations: null,
      converged: null,
      budget_exhausted: false,
      hub_excluded: false,
      cancelled: true
    }
  }
}

function cancelledCouplingReport(opts: CouplingQueryOptions): CouplingReport {
  return {
    scope: opts.scope ?? 'module',
    delta_convention: 'from_minus_to',
    modules: [],
    cells: [],
    sdp_violations: [],
    snapshot_label: opts.snapshotLabel ?? null,
    cancelled: true
  }
}

function cancelledHyperedgeLayer(opts: HyperedgeQueryOptions): HyperedgeLayerData & { cancelled: true } {
  return {
    projection: opts.projection ?? 'file',
    total_before_filter: 0,
    total_after_filter: 0,
    hyperedges: [],
    hulls: [],
    cancelled: true
  }
}

async function requestEngine<T>(
  handle: EngineHandle,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  getAbortReason?: () => AbortReason
): Promise<T> {
  try {
    const res = await fetch(`${handle.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${handle.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal
    })
    if (!res.ok) {
      let code = 'http_error'
      let message = `Engine trả về ${res.status} cho ${path}`
      try {
        const parsed = (await res.json()) as { error?: { code?: string; message?: string } }
        code = parsed.error?.code ?? code
        message = parsed.error?.message ?? message
      } catch {
        /* Thân phản hồi không phải JSON */
      }
      throw new EngineApiError(res.status, code, message)
    }
    return (await res.json()) as T
  } catch (error: unknown) {
    if (error instanceof EngineApiError) throw error
    const isAbort = Boolean(signal?.aborted) || (error instanceof Error && error.name === 'AbortError')
    if (isAbort) {
      if (getAbortReason?.() === 'timeout') {
        throw new EngineApiError(504, 'engine_timeout', 'Phép tính chỉ số quá thời gian phản hồi.')
      }
      throw new ArchMetricsCancelledSignal()
    }
    if (error instanceof TypeError) {
      throw new EngineApiError(503, 'engine_unavailable', 'Không kết nối được engine.')
    }
    throw error
  }
}

export interface ArchMetricsService {
  getRoleMetrics(pid: string, opts?: RoleMetricsQueryOptions, ownerKey?: string | number): Promise<RoleMetricsReport>
  simulateHideNodes(pid: string, opts: SimulateHideOptions, ownerKey?: string | number): Promise<NodeHideSimulationResult>
  getCoupling(pid: string, opts?: CouplingQueryOptions, ownerKey?: string | number): Promise<CouplingReport>
  getHyperedges(pid: string, opts?: HyperedgeQueryOptions, ownerKey?: string | number): Promise<HyperedgeLayerData>
  cancel(pid: string, kind?: 'metrics' | 'coupling' | 'hyperedges' | 'simulate', ownerKey?: string | number): boolean
}

export function createArchMetricsService(getHandle: () => EngineHandle): ArchMetricsService {
  const inflight = new Map<string, { controller: AbortController; reason: AbortReason }>()
  const inflightKey = (prefix: string, projectId: string, ownerKey?: string | number): string =>
    ownerKey === undefined ? `${prefix}:${projectId}` : `${prefix}:${projectId}:${ownerKey}`

  const trackSignal = (
    key: string,
    timeoutMs: number
  ): { signal: AbortSignal; getAbortReason: () => AbortReason; done: () => void } => {
    const prev = inflight.get(key)
    if (prev) {
      prev.reason = 'cancelled'
      prev.controller.abort()
      inflight.delete(key)
    }
    const controller = new AbortController()
    const entry: { controller: AbortController; reason: AbortReason } = { controller, reason: null }
    const timer = setTimeout(() => {
      entry.reason = 'timeout'
      controller.abort()
    }, timeoutMs)
    inflight.set(key, entry)
    return {
      signal: controller.signal,
      getAbortReason: () => entry.reason,
      done: () => {
        clearTimeout(timer)
        if (inflight.get(key) === entry) inflight.delete(key)
      }
    }
  }

  return {
    async getRoleMetrics(pid, opts = {}, ownerKey) {
      const projectId = assertArchMetricsProjectId(pid)
      const safe = sanitizeRoleMetricsOpts(opts)
      const params = new URLSearchParams()
      if (safe.metric) params.set('metric', safe.metric)
      if (safe.scope) params.set('scope', safe.scope)
      if (safe.direction) params.set('direction', safe.direction)
      if (safe.parent) params.set('parent', safe.parent)
      if (safe.excludeHubs !== undefined) params.set('exclude_hubs', String(safe.excludeHubs))
      if (safe.excludeHubsPercentile !== undefined) params.set('exclude_hubs_percentile', String(safe.excludeHubsPercentile))
      if (safe.duplicateEdgePolicy) params.set('duplicate_edge_policy', safe.duplicateEdgePolicy)
      if (safe.relations?.length) params.set('relations', safe.relations.join(','))
      if (safe.limit !== undefined) params.set('limit', String(safe.limit))
      if (safe.sampleCount !== undefined) params.set('sample_count', String(safe.sampleCount))
      if (safe.snapshotLabel) params.set('snapshot_label', safe.snapshotLabel)
      const qs = params.toString()
      const { signal, getAbortReason, done } = trackSignal(inflightKey('metrics', projectId, ownerKey), 30_000)
      try {
        const raw = await requestEngine<RoleMetricsReport>(
          getHandle(),
          'GET',
          `/v1/projects/${encodeURIComponent(projectId)}/map/metrics${qs ? `?${qs}` : ''}`,
          undefined,
          signal,
          getAbortReason
        )
        return normalizeRoleMetricsReport(raw)
      } catch (error: unknown) {
        if (error instanceof ArchMetricsCancelledSignal) return cancelledRoleMetricsReport(safe)
        throw error
      } finally {
        done()
      }
    },

    async simulateHideNodes(pid, opts, ownerKey) {
      const projectId = assertArchMetricsProjectId(pid)
      const safe = sanitizeSimulateHideOpts(opts)
      const { signal, getAbortReason, done } = trackSignal(inflightKey('simulate', projectId, ownerKey), 20_000)
      try {
        return await requestEngine<NodeHideSimulationResult>(
          getHandle(),
          'POST',
          `/v1/projects/${encodeURIComponent(projectId)}/map/simulate-hide`,
          {
            hidden_node_ids: safe.hiddenNodeIds,
            ...(safe.scope ? { scope: safe.scope } : {}),
            ...(safe.direction ? { direction: safe.direction } : {}),
            ...(safe.parent ? { parent: safe.parent } : {}),
            ...(safe.duplicateEdgePolicy ? { duplicate_edge_policy: safe.duplicateEdgePolicy } : {}),
            ...(safe.relations ? { relations: safe.relations } : {})
          },
          signal,
          getAbortReason
        )
      } catch (error: unknown) {
        if (error instanceof ArchMetricsCancelledSignal) return cancelledSimulateHideResult(safe)
        throw error
      } finally {
        done()
      }
    },

    async getCoupling(pid, opts = {}, ownerKey) {
      const projectId = assertArchMetricsProjectId(pid)
      const safe = sanitizeCouplingOpts(opts)
      const params = new URLSearchParams()
      if (safe.scope) params.set('scope', safe.scope)
      if (safe.parent) params.set('parent', safe.parent)
      if (safe.includeAbstractness !== undefined) params.set('include_abstractness', String(safe.includeAbstractness))
      if (safe.relations?.length) params.set('relations', safe.relations.join(','))
      if (safe.maxSampleEdges !== undefined) params.set('max_sample_edges', String(safe.maxSampleEdges))
      if (safe.snapshotLabel) params.set('snapshot_label', safe.snapshotLabel)
      const qs = params.toString()
      const { signal, getAbortReason, done } = trackSignal(inflightKey('coupling', projectId, ownerKey), 30_000)
      try {
        const raw = await requestEngine<CouplingReport>(
          getHandle(),
          'GET',
          `/v1/projects/${encodeURIComponent(projectId)}/architecture/coupling${qs ? `?${qs}` : ''}`,
          undefined,
          signal,
          getAbortReason
        )
        return normalizeCouplingReport(raw)
      } catch (error: unknown) {
        if (error instanceof ArchMetricsCancelledSignal) return cancelledCouplingReport(safe)
        throw error
      } finally {
        done()
      }
    },

    async getHyperedges(pid, opts = {}, ownerKey) {
      const projectId = assertArchMetricsProjectId(pid)
      const safe = sanitizeHyperedgesOpts(opts)
      const params = new URLSearchParams()
      if (safe.projection) params.set('projection', safe.projection)
      if (safe.parent) params.set('parent', safe.parent)
      if (safe.communityId) params.set('community_id', safe.communityId)
      if (safe.includeInferred !== undefined) params.set('include_inferred', String(safe.includeInferred))
      if (safe.nguon) params.set('nguon', safe.nguon)
      if (safe.limit !== undefined) params.set('limit', String(safe.limit))
      const qs = params.toString()
      const { signal, getAbortReason, done } = trackSignal(inflightKey('hyperedges', projectId, ownerKey), 20_000)
      try {
        const raw = await requestEngine<HyperedgeLayerData>(
          getHandle(),
          'GET',
          `/v1/projects/${encodeURIComponent(projectId)}/hyperedges${qs ? `?${qs}` : ''}`,
          undefined,
          signal,
          getAbortReason
        )
        return normalizeHyperedgeLayer(raw)
      } catch (error: unknown) {
        if (error instanceof ArchMetricsCancelledSignal) return cancelledHyperedgeLayer(safe)
        throw error
      } finally {
        done()
      }
    },

    cancel(pid, kind, ownerKey) {
      const projectId = assertArchMetricsProjectId(pid)
      const prefixes = kind ? [kind] : (['metrics', 'coupling', 'hyperedges', 'simulate'] as const)
      let aborted = false
      for (const p of prefixes) {
        if (ownerKey !== undefined) {
          const key = inflightKey(p, projectId, ownerKey)
          const entry = inflight.get(key)
          if (entry) {
            entry.reason = 'cancelled'
            entry.controller.abort()
            inflight.delete(key)
            aborted = true
          }
          continue
        }
        const base = `${p}:${projectId}`
        for (const [key, entry] of [...inflight.entries()]) {
          if (key === base || key.startsWith(`${base}:`)) {
            entry.reason = 'cancelled'
            entry.controller.abort()
            inflight.delete(key)
            aborted = true
          }
        }
      }
      return aborted
    }
  }
}

/** Helper để `M3.1-int` đăng ký các kênh IPC chỉ số kiến trúc & siêu cạnh trong `main/features/graph/ipc.ts`. */
export function registerArchMetricsIpc(ctx: Pick<IpcContext, 'on' | 'handle'> & Partial<Pick<IpcContext, 'onFrom'>>): void {
  const service = createArchMetricsService(ctx.handle)
  if (typeof ctx.onFrom === 'function') {
    ctx.onFrom('graph:arch-metrics', (owner, pid: unknown, opts?: unknown) =>
      service.getRoleMetrics(assertArchMetricsProjectId(pid), sanitizeRoleMetricsOpts(opts), ownerIdOf(owner))
    )
    ctx.onFrom('graph:simulate-hide', (owner, pid: unknown, opts: unknown) =>
      service.simulateHideNodes(assertArchMetricsProjectId(pid), sanitizeSimulateHideOpts(opts), ownerIdOf(owner))
    )
    ctx.onFrom('graph:coupling', (owner, pid: unknown, opts?: unknown) =>
      service.getCoupling(assertArchMetricsProjectId(pid), sanitizeCouplingOpts(opts), ownerIdOf(owner))
    )
    ctx.onFrom('graph:hyperedges', (owner, pid: unknown, opts?: unknown) =>
      service.getHyperedges(assertArchMetricsProjectId(pid), sanitizeHyperedgesOpts(opts), ownerIdOf(owner))
    )
    ctx.onFrom('graph:arch-metrics-cancel', async (owner, pid: unknown, kind?: 'metrics' | 'coupling' | 'hyperedges' | 'simulate') =>
      ({ cancelled: service.cancel(assertArchMetricsProjectId(pid), kind, ownerIdOf(owner)) })
    )
    return
  }
  ctx.on('graph:arch-metrics', (pid: unknown, opts?: unknown) =>
    service.getRoleMetrics(assertArchMetricsProjectId(pid), sanitizeRoleMetricsOpts(opts))
  )
  ctx.on('graph:simulate-hide', (pid: unknown, opts: unknown) =>
    service.simulateHideNodes(assertArchMetricsProjectId(pid), sanitizeSimulateHideOpts(opts))
  )
  ctx.on('graph:coupling', (pid: unknown, opts?: unknown) =>
    service.getCoupling(assertArchMetricsProjectId(pid), sanitizeCouplingOpts(opts))
  )
  ctx.on('graph:hyperedges', (pid: unknown, opts?: unknown) =>
    service.getHyperedges(assertArchMetricsProjectId(pid), sanitizeHyperedgesOpts(opts))
  )
  ctx.on('graph:arch-metrics-cancel', async (pid: unknown, kind?: 'metrics' | 'coupling' | 'hyperedges' | 'simulate') =>
    ({ cancelled: service.cancel(assertArchMetricsProjectId(pid), kind) })
  )
}
