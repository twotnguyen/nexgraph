import type { MapEdge, MapNode } from '@nexgraph/contracts/graph-types'
import type { HyperedgeDetail, HyperedgeLayerData, RoleMetricsReport } from '@nexgraph/contracts/m3-analysis'
import Graph from 'graphology'
import type { CSSProperties, KeyboardEvent } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type Sigma from 'sigma'
import { tr } from '../../i18n/strings'
import { useCommand } from '../../shared/lib/commands'
import { DIFF_BADGE_HEX, type DiffBadgeKind } from '../../shared/lib/diffOverlay'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { useLocale } from '../../shared/lib/locale'
import { type Message, msgText } from '../../shared/lib/messages'
import { useThemeId } from '../../shared/lib/useTheme'
import {
  computeSigmaEdgeHash,
  computeSigmaLayout,
  FA2_ITERATIONS,
  fa2IterationsFor,
  type SigmaLayoutKind,
  type SigmaLayoutRequest,
  type SigmaLayoutResponse
} from './fa2Worker'
import { communityColor, edgeSize, nodeSize, PALETTE, resolveMapNodeId } from './mapStyle'
import { RoleMetricsPanel } from './RoleMetricsPanel'

export { FA2_ITERATIONS, fa2IterationsFor, computeSigmaEdgeHash, resolveMapNodeId }
export type { SigmaLayoutKind, SigmaLayoutRequest, SigmaLayoutResponse }
export const labelThresholdFor = (nodeCount: number): number => (nodeCount <= 18 ? 0 : nodeCount <= 50 ? 5 : 7)
const TOKEN_PALETTE = ['--blue', '--teal', '--violet', '--magenta', '--amber', '--green', '--orange', '--blue', '--orange', '--color-muted']
const edgeId = (source: string, target: string) => `${source}\0${target}`

function conciseSigmaLabel(label: string): string {
  const cleaned = label.replace(/\\/g, '/')
  if (cleaned.length <= 24) return cleaned
  const segs = cleaned.split('/').filter(Boolean)
  if (segs.length >= 2) {
    const tail = `${segs[segs.length - 2]}/${segs[segs.length - 1]}`
    if (tail.length <= 26) return tail
    const base = segs[segs.length - 1]
    return base.length <= 26 ? base : `${base.slice(0, 23)}…`
  }
  return `${cleaned.slice(0, 23)}…`
}

type WorkerLayoutHandle = {
  promise: Promise<SigmaLayoutResponse>
  terminate: () => void
}

function runLayoutInWorker(req: SigmaLayoutRequest): WorkerLayoutHandle {
  if (typeof Worker === 'undefined') {
    return {
      promise: Promise.resolve().then(() => computeSigmaLayout(req)),
      terminate: () => {}
    }
  }
  let worker: Worker | null = null
  const cleanup = () => {
    worker?.terminate()
    worker = null
  }
  const promise = new Promise<SigmaLayoutResponse>((resolve) => {
    try {
      worker = new Worker(new URL('./fa2Worker.ts', import.meta.url), { type: 'module' })
    } catch {
      resolve(computeSigmaLayout(req))
      return
    }
    worker.onmessage = (event: MessageEvent<SigmaLayoutResponse>) => {
      const data = event.data
      cleanup()
      resolve(data)
    }
    worker.onerror = () => {
      cleanup()
      resolve(computeSigmaLayout(req))
    }
    try {
      worker.postMessage(req)
    } catch {
      cleanup()
      resolve(computeSigmaLayout(req))
    }
  })
  return { promise, terminate: cleanup }
}

export interface Point2D {
  x: number
  y: number
}

/**
 * Tính bao lồi 2D theo thuật toán Andrew's Monotone Chain (O(n log n), clean-room 100%).
 * Trả về các đỉnh bao lồi theo thứ tự ngược chiều kim đồng hồ.
 */
export function computeConvexHull(points: readonly Point2D[]): Point2D[] {
  if (points.length <= 2) return [...points]
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y)
  const cross = (o: Point2D, a: Point2D, b: Point2D): number =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)

  const lower: Point2D[] = []
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop()
    }
    lower.push(p)
  }
  const upper: Point2D[] = []
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i]
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop()
    }
    upper.push(p)
  }
  lower.pop()
  upper.pop()
  return [...lower, ...upper]
}

/** Nới rộng đa giác bao lồi ra ngoài quanh tâm để bao trọn bán kính nút. */
export function padConvexHull(hull: readonly Point2D[], padding = 20): Point2D[] {
  if (hull.length === 0) return []
  const cx = hull.reduce((sum, p) => sum + p.x, 0) / hull.length
  const cy = hull.reduce((sum, p) => sum + p.y, 0) / hull.length
  return hull.map((p) => {
    const dx = p.x - cx
    const dy = p.y - cy
    const len = Math.hypot(dx, dy) || 1
    return { x: p.x + (dx / len) * padding, y: p.y + (dy / len) * padding }
  })
}

function colorsFor(el: HTMLElement) {
  const styles = getComputedStyle(el)
  const token = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback
  return {
    palette: TOKEN_PALETTE.map((name, i) => token(name, PALETTE[i])),
    muted: token('--track', '#e3e8ef'),
    text: token('--color-text', '#202838'),
    surface: token('--color-surface', '#ffffff'),
    edge: token('--color-muted', '#8693a4'),
    httpEdge: token('--teal', '#0e9f9f'),
    focus: token('--magenta', '#e23d94')
  }
}

interface OptionalHyperedgesApi {
  hyperedges?: (pid: string, opts?: { projection?: string }) => Promise<HyperedgeLayerData>
}

export interface SigmaViewHandle {
  zoomIn: () => void
  zoomOut: () => void
  zoomReset: () => void
  fitView: () => void
  toggleHulls: () => void
  toggleHyperedges: () => void
  toggleRoles: () => void
  toggleTableMode: () => void
  setTableMode: (on: boolean) => void
  isTableMode: () => boolean
}

interface Props {
  projectId?: string
  nodes: MapNode[]
  edges: MapEdge[]
  visibleEdges?: MapEdge[]
  /** Nút bị làm mờ (vd. nút không chứa tệp của vòng phụ thuộc đang chọn). */
  dimmed?: Set<string>
  /** Lớp phủ Diff Overlay (changed / impacted / test / gap) lên từng nút trên Sigma WebGL. */
  diffHighlights?: Record<string, DiffBadgeKind>
  /** Nút được tô nổi và đưa camera tới (dùng cho kết quả tìm kiếm ở GlobalViewScreen). */
  focusNodeId?: string | null
  /** Công tắc vẽ bao lồi cộng đồng Leiden (nếu bỏ trống, tự quản lý công tắc nội bộ). */
  showCommunityHulls?: boolean
  /** Báo cáo chỉ số vai trò B07 truyền sẵn (tùy chọn). */
  roleMetricsReport?: RoleMetricsReport | null
  /** Dữ liệu lớp siêu cạnh B11 truyền sẵn (tùy chọn). */
  hyperedgeData?: HyperedgeLayerData | null
  hyperedges?: HyperedgeDetail[]
  showHyperedges?: boolean
  /** Thuật toán bố cục ban đầu trong ES-module Worker (`force` | `tree` | `circles` | `noverlap`). */
  initialLayout?: SigmaLayoutKind
  /** Bật dạng bảng bàn phím ngay khi mount (dùng khi xoay vòng chế độ bằng phím V từ MapView). */
  initialTableMode?: boolean
  /** Đăng ký API điều khiển cho MapView (zoom/fit/hulls/hyperedges/roles/table). */
  onControlsReady?: (api: SigmaViewHandle | null) => void
  /** Bộ chạy layout tuỳ chọn (mặc định dùng Vite ES-module Worker, cho phép test tiêm mock bất đồng bộ). */
  layoutRunner?: (req: SigmaLayoutRequest) => Promise<SigmaLayoutResponse>
  onNodeClick: (id: string) => void
  onEdgeClick: (source: string, target: string) => void
  onStageClick: () => void
  /** Gọi khi không khởi tạo được WebGL. */
  onUnsupported: () => void
}

interface SigmaKeyboardTableProps {
  nodes: readonly MapNode[]
  edges: readonly MapEdge[]
  selectedId: string | null
  anchoredIds: ReadonlySet<string>
  hiddenNodeIds?: ReadonlySet<string>
  hyperedgeMemberships?: ReadonlyMap<string, Array<{ label: string; vai_tro: string | null; nguon: string }>>
  onToggleAnchor: (id: string) => void
  onToggleHideNode?: (id: string) => void
  onSelectNode: (id: string) => void
  onSelectEdge: (source: string, target: string) => void
}

/** Bảng truy cập bằng bàn phím thay thế WebGL cho người dùng không dùng WebGL hoặc chỉ dùng bàn phím (B02/B03). */
export function SigmaKeyboardTable({
  nodes,
  edges,
  selectedId,
  anchoredIds,
  hiddenNodeIds,
  hyperedgeMemberships,
  onToggleAnchor,
  onToggleHideNode,
  onSelectNode,
  onSelectEdge
}: SigmaKeyboardTableProps) {
  const [activeRow, setActiveRow] = useState(0)
  const rowRefs = useRef<(HTMLTableRowElement | null)[]>([])

  useEffect(() => {
    setActiveRow((cur) => (nodes.length === 0 ? 0 : Math.min(cur, nodes.length - 1)))
  }, [nodes.length])

  const onRowKeyDown = (idx: number, nodeId: string, e: KeyboardEvent<HTMLTableRowElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      const next = Math.min(nodes.length - 1, idx + 1)
      setActiveRow(next)
      rowRefs.current[next]?.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      const prev = Math.max(0, idx - 1)
      setActiveRow(prev)
      rowRefs.current[prev]?.focus()
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onSelectNode(nodeId)
    }
  }

  return (
    <div
      className="map-keyboard-table"
      role="region"
      aria-label={tr('Bảng bản đồ bàn phím')}
      style={{
        position: 'absolute',
        inset: 0,
        overflow: 'auto',
        background: 'var(--color-surface)',
        padding: '54px 16px 96px',
        zIndex: 4
      }}
    >
      <table role="grid" aria-label={tr('Danh sách nút bản đồ')} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
        <thead>
          <tr>
            <th style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{tr('Nút')}</th>
            <th style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{tr('Loại')}</th>
            <th style={{ textAlign: 'right', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{tr('Tệp')}</th>
            <th style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{tr('Cộng đồng')}</th>
            <th style={{ textAlign: 'right', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{tr('Thao tác')}</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((n, idx) => {
            const selected = selectedId === n.id
            const anchored = anchoredIds.has(n.id)
            const hiddenSim = hiddenNodeIds?.has(n.id) ?? false
            const heBadges = hyperedgeMemberships?.get(n.id) ?? []
            return (
              <tr
                key={n.id}
                ref={(el) => { rowRefs.current[idx] = el }}
                tabIndex={idx === activeRow ? 0 : -1}
                aria-selected={selected}
                data-hidden-sim={hiddenSim ? '1' : '0'}
                onKeyDown={(e) => onRowKeyDown(idx, n.id, e)}
                onClick={() => { setActiveRow(idx); onSelectNode(n.id) }}
                style={{
                  cursor: 'pointer',
                  opacity: hiddenSim ? 0.6 : 1,
                  background: selected ? 'color-mix(in srgb, var(--blue) 12%, transparent)' : undefined
                }}
              >
                <td style={{ padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>
                  <strong style={{ textDecoration: hiddenSim ? 'line-through' : undefined }}>{n.label}</strong>
                  {hiddenSim && <span className="small muted" style={{ marginLeft: 6 }}>{tr('[Đang ẩn mô phỏng]')}</span>}
                  {heBadges.length > 0 && (
                    <div className="small muted">
                      {heBadges.map((b) => `${b.label} (${b.vai_tro ?? tr('Chưa gán vai trò')} · ${b.nguon})`).join('; ')}
                    </div>
                  )}
                </td>
                <td style={{ padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{n.kind}</td>
                <td style={{ padding: '6px 8px', textAlign: 'right', borderBottom: '1px solid var(--color-border)' }}>{n.files}</td>
                <td style={{ padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>
                  {n.community_label ?? (n.community != null ? tr('Cụm {n}', { n: n.community }) : '—')}
                </td>
                <td style={{ padding: '6px 8px', textAlign: 'right', borderBottom: '1px solid var(--color-border)', display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                  {onToggleHideNode && (
                    <button
                      type="button"
                      className="arch-tool-btn"
                      aria-pressed={hiddenSim}
                      onClick={(e) => { e.stopPropagation(); onToggleHideNode(n.id) }}
                    >
                      {hiddenSim ? tr('Hiện lại') : tr('Ẩn mô phỏng')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="arch-tool-btn"
                    aria-pressed={anchored}
                    onClick={(e) => { e.stopPropagation(); onToggleAnchor(n.id) }}
                  >
                    {anchored ? tr('Bỏ neo') : tr('Neo nhãn')}
                  </button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {edges.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <strong className="small">{tr('Liên kết ({n})', { n: edges.length })}</strong>
          <ul style={{ listStyle: 'none', padding: 0, margin: '6px 0 0', display: 'grid', gap: 4 }}>
            {edges.slice(0, 100).map((e) => (
              <li key={`${e.source}->${e.target}`}>
                <button
                  type="button"
                  className="link small"
                  onClick={() => onSelectEdge(e.source, e.target)}
                >
                  {`${e.source} → ${e.target} (${e.weight})`}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

/** Toàn bộ mã sigma/graphology của thẻ Bản đồ và Graph chung nằm ở đây (jsdom không có WebGL nên các test khác mock component này). */
export function SigmaView({
  projectId,
  nodes,
  edges,
  visibleEdges = edges,
  dimmed,
  diffHighlights,
  focusNodeId = null,
  showCommunityHulls,
  roleMetricsReport,
  hyperedgeData,
  hyperedges: externalHyperedges,
  showHyperedges,
  initialLayout = 'force',
  initialTableMode = false,
  onControlsReady,
  layoutRunner,
  onNodeClick,
  onEdgeClick,
  onStageClick,
  onUnsupported
}: Props) {
  const theme = useThemeId()
  const locale = useLocale()
  const box = useRef<HTMLDivElement>(null)
  const hullCanvasRef = useRef<HTMLCanvasElement>(null)
  const [initializing, setInitializing] = useState(true)
  const [layout, setLayout] = useState<SigmaLayoutKind>(initialLayout)
  const [layoutError, setLayoutError] = useState<Message | null>(null)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(focusNodeId)
  const [anchoredLabels, setAnchoredLabels] = useState<Set<string>>(() => new Set())
  const [collapsedCommunities, setCollapsedCommunities] = useState<Set<number>>(() => new Set())
  const [tableMode, setTableMode] = useState(initialTableMode)
  const tableModeRef = useRef(tableMode)
  tableModeRef.current = tableMode
  useEffect(() => {
    setTableMode(initialTableMode)
  }, [initialTableMode])
  const [showRolePanel, setShowRolePanel] = useState(false)
  const [simulatedHiddenIds, setSimulatedHiddenIds] = useState<Set<string>>(() => new Set())
  const [localHyperedgesOpen, setLocalHyperedgesOpen] = useState(false)
  const [fetchedHyperedges, setFetchedHyperedges] = useState<(HyperedgeLayerData & { cancelled?: boolean }) | null>(null)
  const [hyperedgeLoading, setHyperedgeLoading] = useState(false)
  const [hyperedgeError, setHyperedgeError] = useState<Message | null>(null)
  const hyperedgesEnabled = showHyperedges ?? localHyperedgesOpen
  const hyperedgesEnabledRef = useRef(hyperedgesEnabled)
  hyperedgesEnabledRef.current = hyperedgesEnabled

  const prevProjectIdRef = useRef(projectId)
  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return
    prevProjectIdRef.current = projectId
    setFetchedHyperedges(null)
    setHyperedgeError(null)
    setCollapsedCommunities(new Set())
    setAnchoredLabels(new Set())
    setSimulatedHiddenIds(new Set())
    setSelectedNodeId(null)
    setShowRolePanel(false)
    setLocalHyperedgesOpen(false)
    setLayoutError(null)
  }, [projectId])

  useEffect(() => {
    if (focusNodeId !== null) setSelectedNodeId(focusNodeId)
  }, [focusNodeId])

  const hasCommunities = useMemo(() => {
    const set = new Set<number>()
    for (const n of nodes) {
      if (n.community != null) set.add(n.community)
    }
    return set.size > 0
  }, [nodes])
  const allCommunityIds = useMemo(() => {
    const set = new Set<number>()
    for (const n of nodes) {
      if (n.community != null) set.add(n.community)
    }
    return [...set].sort((a, b) => a - b)
  }, [nodes])
  const [localHulls, setLocalHulls] = useState(false)
  const hullsEnabled = showCommunityHulls ?? localHulls
  const hullsEnabledRef = useRef(hullsEnabled)
  hullsEnabledRef.current = hullsEnabled

  const cb = useRef({ onNodeClick, onEdgeClick, onStageClick, onUnsupported })
  cb.current = { onNodeClick, onEdgeClick, onStageClick, onUnsupported }
  const dimmedRef = useRef(dimmed)
  dimmedRef.current = dimmed
  const diffRef = useRef(diffHighlights)
  diffRef.current = diffHighlights
  const focusRef = useRef(focusNodeId ?? selectedNodeId)
  focusRef.current = focusNodeId ?? selectedNodeId
  const anchoredRef = useRef(anchoredLabels)
  anchoredRef.current = anchoredLabels
  const simulatedHiddenRef = useRef(simulatedHiddenIds)
  simulatedHiddenRef.current = simulatedHiddenIds

  useEffect(() => {
    if (!hyperedgesEnabled || hyperedgeData !== undefined || externalHyperedges !== undefined || !projectId) {
      setHyperedgeLoading(false)
      setHyperedgeError(null)
      return
    }
    const graphApi = (window as { nexgraph?: { graph?: OptionalHyperedgesApi } }).nexgraph?.graph
    if (typeof graphApi?.hyperedges !== 'function') {
      setHyperedgeLoading(false)
      setHyperedgeError(null)
      return
    }
    let alive = true
    setHyperedgeLoading(true)
    setHyperedgeError(null)
    graphApi.hyperedges(projectId, { projection: 'file' })
      .then((res) => {
        if (!alive) return
        setFetchedHyperedges(res as HyperedgeLayerData & { cancelled?: boolean })
        setHyperedgeError(null)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setFetchedHyperedges(null)
        setHyperedgeError(errorMsg(err))
      })
      .finally(() => {
        if (alive) setHyperedgeLoading(false)
      })
    return () => { alive = false }
  }, [hyperedgesEnabled, hyperedgeData, externalHyperedges, projectId])

  const resolvedHyperedges = useMemo<HyperedgeDetail[]>(() => {
    if (hyperedgeData) return hyperedgeData.hyperedges
    if (externalHyperedges) return externalHyperedges
    if (fetchedHyperedges) return fetchedHyperedges.hyperedges
    return []
  }, [hyperedgeData, externalHyperedges, fetchedHyperedges])
  const resolvedHyperedgesRef = useRef(resolvedHyperedges)
  resolvedHyperedgesRef.current = resolvedHyperedges

  const hyperedgeMemberships = useMemo(() => {
    const map = new Map<string, Array<{ label: string; vai_tro: string | null; nguon: string }>>()
    if (!hyperedgesEnabled) return map
    for (const he of resolvedHyperedges) {
      const nguon = he.nguon || he.origin || 'extracted'
      if (he.members && he.members.length > 0) {
        for (const m of he.members) {
          const resolvedId = resolveMapNodeId(m.node_id, nodes) ?? m.node_id
          const list = map.get(resolvedId) ?? []
          list.push({ label: he.label, vai_tro: m.vai_tro ?? null, nguon })
          map.set(resolvedId, list)
        }
      } else {
        for (const nid of he.nodes) {
          const resolvedId = resolveMapNodeId(nid, nodes) ?? nid
          const list = map.get(resolvedId) ?? []
          list.push({ label: he.label, vai_tro: null, nguon })
          map.set(resolvedId, list)
        }
      }
    }
    return map
  }, [hyperedgesEnabled, resolvedHyperedges, nodes])
  const isDraggingRef = useRef(false)
  const generationRef = useRef(0)
  const sigmaRef = useRef<Sigma | null>(null)
  const graphRef = useRef<Graph | null>(null)
  const colorsRef = useRef<ReturnType<typeof colorsFor> | null>(null)

  // Gộp cụm cộng đồng khi bật chế độ thu gọn cụm, vẫn bảo toàn edgeHash gốc của tập cạnh dữ liệu.
  const rawEdgeHash = useMemo(() => computeSigmaEdgeHash(edges), [edges])
  const displayData = useMemo(() => {
    void locale
    if (collapsedCommunities.size === 0) {
      return { nodes, edges, visibleEdges }
    }
    const clusterIdFor = (cid: number) => `com:${cid}`
    const nodeToTarget = new Map<string, string>()
    const clusterBuckets = new Map<number, { files: number; symbols: number; label: string }>()
    const outNodes: MapNode[] = []

    for (const n of nodes) {
      if (n.community != null && collapsedCommunities.has(n.community)) {
        const cid = n.community
        const targetId = clusterIdFor(cid)
        nodeToTarget.set(n.id, targetId)
        const prev = clusterBuckets.get(cid)
        clusterBuckets.set(cid, {
          files: (prev?.files ?? 0) + n.files,
          symbols: (prev?.symbols ?? 0) + n.symbols,
          label: prev?.label ?? n.community_label ?? tr('Cụm {n}', { n: cid })
        })
      } else {
        nodeToTarget.set(n.id, n.id)
        outNodes.push(n)
      }
    }
    for (const [cid, meta] of clusterBuckets.entries()) {
      outNodes.push({
        id: clusterIdFor(cid),
        label: meta.label,
        kind: 'directory',
        files: meta.files,
        symbols: meta.symbols,
        community: cid,
        community_label: meta.label,
        drillable: true
      })
    }

    const collapseEdges = (srcEdges: readonly MapEdge[]): MapEdge[] => {
      const agg = new Map<string, MapEdge>()
      for (const e of srcEdges) {
        const s = nodeToTarget.get(e.source) ?? e.source
        const t = nodeToTarget.get(e.target) ?? e.target
        if (s === t) continue
        const key = `${s}\0${t}`
        const prev = agg.get(key)
        if (!prev) {
          agg.set(key, { source: s, target: t, weight: e.weight, types: { ...e.types } })
        } else {
          const mergedTypes = { ...prev.types }
          for (const [k, v] of Object.entries(e.types)) {
            mergedTypes[k] = (mergedTypes[k] ?? 0) + v
          }
          agg.set(key, { source: s, target: t, weight: prev.weight + e.weight, types: mergedTypes })
        }
      }
      return [...agg.values()]
    }

    return {
      nodes: outNodes,
      edges: collapseEdges(edges),
      visibleEdges: collapseEdges(visibleEdges)
    }
  }, [nodes, edges, visibleEdges, collapsedCommunities, locale])

  const displayNodesRef = useRef(displayData.nodes)
  displayNodesRef.current = displayData.nodes

  const visible = useRef(new Map<string, { weight: number; isHttp: boolean }>())
  const edgeMeta = useMemo(
    () => new Map(displayData.visibleEdges.map((e) => [edgeId(e.source, e.target), { weight: e.weight, isHttp: Boolean(e.types.HTTP_CALLS || e.types.HANDLES) }])),
    [displayData.visibleEdges]
  )
  visible.current = edgeMeta

  const drawHulls = useCallback(() => {
    const canvas = hullCanvasRef.current
    const container = box.current
    const sigma = sigmaRef.current
    const graph = graphRef.current
    if (!canvas || !container) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const w = container.clientWidth || 0
    const h = container.clientHeight || 0
    if (w === 0 || h === 0 || (!hullsEnabledRef.current && !hyperedgesEnabledRef.current) || !sigma || !graph || typeof sigma.graphToViewport !== 'function') {
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      return
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const targetW = Math.round(w * dpr)
    const targetH = Math.round(h * dpr)
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)

    const palette = colorsRef.current?.palette ?? PALETTE
    const fallback = colorsRef.current?.edge ?? '#8693a4'

    if (hullsEnabledRef.current) {
      const groups = new Map<number, Point2D[]>()
      graph.forEachNode((nodeId, attrs) => {
        if (dimmedRef.current?.has(nodeId) || simulatedHiddenRef.current.has(nodeId)) return
        const cid = attrs.community as number | null | undefined
        if (cid == null) return
        const vp = sigma.graphToViewport({ x: Number(attrs.x ?? 0), y: Number(attrs.y ?? 0) })
        if (!Number.isFinite(vp.x) || !Number.isFinite(vp.y)) return
        const bucket = groups.get(cid) ?? []
        bucket.push({ x: vp.x, y: vp.y })
        groups.set(cid, bucket)
      })

      for (const [cid, pts] of groups.entries()) {
        if (pts.length === 0) continue
        const color = communityColor(cid, palette, fallback)
        ctx.save()
        ctx.fillStyle = color
        ctx.strokeStyle = color
        if (pts.length === 1) {
          ctx.beginPath()
          ctx.arc(pts[0].x, pts[0].y, 24, 0, Math.PI * 2)
          ctx.globalAlpha = 0.14
          ctx.fill()
          ctx.globalAlpha = 0.42
          ctx.lineWidth = 1.25
          ctx.stroke()
        } else if (pts.length === 2) {
          ctx.beginPath()
          ctx.moveTo(pts[0].x, pts[0].y)
          ctx.lineTo(pts[1].x, pts[1].y)
          ctx.lineCap = 'round'
          ctx.lineWidth = 34
          ctx.globalAlpha = 0.16
          ctx.stroke()
        } else {
          const hull = padConvexHull(computeConvexHull(pts), 22)
          if (hull.length >= 3) {
            ctx.beginPath()
            ctx.moveTo(hull[0].x, hull[0].y)
            for (let i = 1; i < hull.length; i++) ctx.lineTo(hull[i].x, hull[i].y)
            ctx.closePath()
            ctx.lineJoin = 'round'
            ctx.globalAlpha = 0.14
            ctx.fill()
            ctx.globalAlpha = 0.48
            ctx.lineWidth = 1.5
            ctx.stroke()
          }
        }
        ctx.restore()
      }
    }

    if (hyperedgesEnabledRef.current) {
      resolvedHyperedgesRef.current.forEach((he, idx) => {
        const memberIds = he.members && he.members.length > 0 ? he.members.map((m) => m.node_id) : he.nodes
        const pts: Point2D[] = []
        const seenResolved = new Set<string>()
        for (const rawNid of memberIds) {
          const nid = graph.hasNode(rawNid) ? rawNid : resolveMapNodeId(rawNid, displayNodesRef.current)
          if (!nid || seenResolved.has(nid) || simulatedHiddenRef.current.has(nid) || !graph.hasNode(nid)) continue
          seenResolved.add(nid)
          const vp = sigma.graphToViewport({
            x: Number(graph.getNodeAttribute(nid, 'x') ?? 0),
            y: Number(graph.getNodeAttribute(nid, 'y') ?? 0)
          })
          if (Number.isFinite(vp.x) && Number.isFinite(vp.y)) pts.push({ x: vp.x, y: vp.y })
        }
        if (pts.length < 2) return
        const color = palette[idx % palette.length] ?? fallback
        ctx.save()
        ctx.strokeStyle = color
        ctx.fillStyle = color
        ctx.setLineDash(he.inferred ? [4, 4] : [8, 4])
        if (pts.length === 2) {
          ctx.beginPath()
          ctx.moveTo(pts[0].x, pts[0].y)
          ctx.lineTo(pts[1].x, pts[1].y)
          ctx.lineCap = 'round'
          ctx.lineWidth = 28
          ctx.globalAlpha = 0.12
          ctx.stroke()
        } else {
          const hull = padConvexHull(computeConvexHull(pts), 28)
          if (hull.length >= 3) {
            ctx.beginPath()
            ctx.moveTo(hull[0].x, hull[0].y)
            for (let i = 1; i < hull.length; i++) ctx.lineTo(hull[i].x, hull[i].y)
            ctx.closePath()
            ctx.lineJoin = 'round'
            ctx.globalAlpha = 0.1
            ctx.fill()
            ctx.globalAlpha = 0.72
            ctx.lineWidth = 1.75
            ctx.stroke()
          }
        }
        ctx.restore()
      })
    }
  }, [])

  const activeWorkerTerminateRef = useRef<(() => void) | null>(null)
  const runLayout = useCallback(
    (req: SigmaLayoutRequest) => {
      activeWorkerTerminateRef.current?.()
      activeWorkerTerminateRef.current = null
      if (layoutRunner) return layoutRunner(req)
      const handle = runLayoutInWorker(req)
      activeWorkerTerminateRef.current = handle.terminate
      return handle.promise.finally(() => {
        if (activeWorkerTerminateRef.current === handle.terminate) {
          activeWorkerTerminateRef.current = null
        }
      })
    },
    [layoutRunner]
  )
  const layoutRef = useRef(layout)
  layoutRef.current = layout
  const lastAppliedLayoutRef = useRef<SigmaLayoutKind>(layout)
  const runLayoutRef = useRef(runLayout)
  runLayoutRef.current = runLayout

  useEffect(() => {
    if (!box.current) return
    setInitializing(true)
    setLayoutError(null)
    const graph = new Graph({ type: 'directed', multi: false })
    graphRef.current = graph
    const dNodes = displayData.nodes
    const dEdges = displayData.edges
    const layoutNodesInput = dNodes.map((n, i) => {
      const angle = (2 * Math.PI * i) / Math.max(dNodes.length, 1)
      const ring = 1 + (n.community ?? 0) % 10
      const x = Math.cos(angle) * ring
      const y = Math.sin(angle) * ring
      const size = nodeSize(n.files)
      graph.addNode(n.id, {
        x,
        y,
        size,
        label: conciseSigmaLabel(n.label),
        fullLabel: n.label,
        community: n.community,
        color: communityColor(n.community)
      })
      return { id: n.id, size, community: n.community ?? null, x, y }
    })
    const edgeKey = new Map<string, [string, string]>()
    const layoutEdgesInput: SigmaLayoutRequest['edges'] = []
    for (const e of dEdges) {
      if (!graph.hasNode(e.source) || !graph.hasNode(e.target) || graph.hasDirectedEdge(e.source, e.target)) continue
      const k = graph.addDirectedEdge(e.source, e.target, { size: edgeSize(e.weight) })
      edgeKey.set(k, [e.source, e.target])
      layoutEdgesInput.push({ source: e.source, target: e.target, weight: e.weight })
    }

    const gen = ++generationRef.current
    const initialLayout = layoutRef.current
    lastAppliedLayoutRef.current = initialLayout
    const expectedEdgeHash = computeSigmaEdgeHash(layoutEdgesInput)
    const layoutPromise = graph.order > 1
      ? runLayoutRef.current({
          generation: gen,
          layout: initialLayout,
          nodeIds: layoutNodesInput.map((n) => n.id),
          nodes: layoutNodesInput,
          edges: layoutEdgesInput
        })
      : Promise.resolve<SigmaLayoutResponse>({
          generation: gen,
          layout: initialLayout,
          positions: Object.fromEntries(layoutNodesInput.map((n) => [n.id, { x: n.x, y: n.y }])),
          edgeHash: expectedEdgeHash
        })

    let cancelled = false
    const smallGraph = dNodes.length <= 18
    const labelRenderedSizeThreshold = labelThresholdFor(dNodes.length)
    let resizeObserver: ResizeObserver | null = null
    let postMountRaf = 0

    const syncCanvasSize = () => {
      const current = sigmaRef.current
      if (!current || cancelled) return
      if (typeof current.resize === 'function') current.resize()
      current.refresh()
      drawHulls()
    }
    if (typeof ResizeObserver !== 'undefined' && box.current) {
      resizeObserver = new ResizeObserver(() => {
        syncCanvasSize()
      })
      resizeObserver.observe(box.current)
    }
    window.addEventListener('resize', syncCanvasSize)

    const endDrag = () => {
      if (!isDraggingRef.current) return
      isDraggingRef.current = false
      sigmaRef.current?.scheduleRefresh()
    }
    window.addEventListener('mouseup', endDrag)
    window.addEventListener('pointerup', endDrag)

    // sigma nạp lúc chạy: nó đọc WebGL2RenderingContext ngay khi import nên không thể import tĩnh (jsdom, build không có WebGL).
    void Promise.all([layoutPromise, import('sigma'), import('sigma/rendering')]).then(
      ([layoutRes, { default: SigmaCtor }, { drawDiscNodeLabel }]) => {
        if (cancelled || !box.current) return
        if (layoutRes.generation === generationRef.current && layoutRes.edgeHash === expectedEdgeHash) {
          for (const [id, pt] of Object.entries(layoutRes.positions)) {
            if (graph.hasNode(id) && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
              graph.setNodeAttribute(id, 'x', pt.x)
              graph.setNodeAttribute(id, 'y', pt.y)
            }
          }
        }
        const colors = colorsFor(box.current)
        colorsRef.current = colors
        let sigma: Sigma
        try {
          let hovered: string | null = null
          sigma = new SigmaCtor(graph, box.current, {
            renderEdgeLabels: false,
            labelRenderedSizeThreshold,
            labelDensity: smallGraph ? 0.85 : 0.28,
            labelGridCellSize: smallGraph ? 68 : 110,
            stagePadding: 72,
            enableEdgeEvents: true,
            labelColor: { color: colors.text },
            // Nhãn khi rê chuột: sigma mặc định vẽ nền trắng, không hợp theme tối → vẽ nền bằng màu bề mặt và hiện tên đầy đủ.
            defaultDrawNodeHover: (ctx, data, settings) => {
              const hoverLabel = (typeof data.fullLabel === 'string' && data.fullLabel) ? data.fullLabel : data.label
              if (!hoverLabel) return
              const hoverData = hoverLabel === data.label ? data : { ...data, label: hoverLabel }
              ctx.font = `${settings.labelWeight} ${settings.labelSize}px ${settings.labelFont}`
              const h = Math.max(settings.labelSize + 8, hoverData.size * 2 + 4)
              ctx.fillStyle = colorsRef.current?.surface ?? colors.surface
              ctx.shadowColor = 'rgba(0, 0, 0, 0.35)'
              ctx.shadowBlur = 8
              ctx.beginPath()
              ctx.roundRect(hoverData.x - hoverData.size - 2, hoverData.y - h / 2, ctx.measureText(hoverLabel).width + hoverData.size * 2 + 12, h, 6)
              ctx.fill()
              ctx.shadowBlur = 0
              drawDiscNodeLabel(ctx, hoverData, settings)
            },
            nodeReducer: (node, data) => {
              if (simulatedHiddenRef.current.has(node)) return { ...data, hidden: true }
              const focused = focusRef.current === node
              const anchored = anchoredRef.current.has(node)
              const diff = diffRef.current?.[node]
              const near = hovered && (node === hovered || graph.hasEdge(hovered, node) || graph.hasEdge(node, hovered))
              const off = !focused && !anchored && ((dimmedRef.current?.has(node) ?? false) || (hovered != null && !near))
              const palette = colorsRef.current ?? colors
              if (focused) return { ...data, color: palette.focus, size: Math.max((data.size as number) ?? 6, 9), forceLabel: true, zIndex: 2 }
              if (diff && !off) {
                return { ...data, color: DIFF_BADGE_HEX[diff], size: Math.max((data.size as number) ?? 6, 7.5), forceLabel: smallGraph || anchored || diff === 'gap' || diff === 'changed', zIndex: 1 }
              }
              const color = communityColor(graph.getNodeAttribute(node, 'community'), palette.palette, palette.edge)
              return off
                ? { ...data, color: palette.muted, label: null, forceLabel: false }
                : { ...data, color, ...(smallGraph || anchored ? { forceLabel: true } : {}) }
            },
            edgeReducer: (edge, data) => {
              const [s, t] = edgeKey.get(edge) ?? ['', '']
              const meta = visible.current.get(edgeId(s, t))
              const dragHide = isDraggingRef.current && hovered == null && meta != null && meta.weight <= 1 && s !== focusRef.current && t !== focusRef.current
              const simHidden = simulatedHiddenRef.current.has(s) || simulatedHiddenRef.current.has(t)
              const off = meta === undefined || dragHide || simHidden || (dimmedRef.current?.has(s) ?? false) || (dimmedRef.current?.has(t) ?? false) ||
                (hovered != null && s !== hovered && t !== hovered)
              const palette = colorsRef.current ?? colors
              return off ? { ...data, hidden: true } : {
                ...data,
                size: meta.isHttp ? Math.max(edgeSize(meta.weight), 2.2) : edgeSize(meta.weight),
                color: meta.isHttp ? palette.httpEdge : palette.edge
              }
            }
          })
          sigma.on('enterNode', ({ node }) => { hovered = node; sigma.refresh() })
          sigma.on('leaveNode', () => { hovered = null; sigma.refresh() })
          sigma.on('downNode', () => { isDraggingRef.current = true; sigma.scheduleRefresh() })
          sigma.on('downStage', () => { isDraggingRef.current = true; sigma.scheduleRefresh() })
          sigma.on('clickNode', ({ node }) => {
            setSelectedNodeId(node)
            cb.current.onNodeClick(node)
          })
          sigma.on('clickEdge', ({ edge }) => {
            const ends = edgeKey.get(edge)
            if (ends) cb.current.onEdgeClick(ends[0], ends[1])
          })
          sigma.on('clickStage', () => {
            setSelectedNodeId(null)
            cb.current.onStageClick()
          })
          sigma.on('afterRender', drawHulls)
        } catch {
          setInitializing(false)
          cb.current.onUnsupported()
          return
        }
        sigmaRef.current = sigma
        setInitializing(false)
        if (typeof sigma.resize === 'function') sigma.resize()
        drawHulls()
        if (typeof window.requestAnimationFrame === 'function') {
          postMountRaf = window.requestAnimationFrame(() => syncCanvasSize())
        }
      }
    ).catch(() => {
      if (!cancelled) {
        setInitializing(false)
        cb.current.onUnsupported()
      }
    })
    return () => {
      cancelled = true
      if (postMountRaf) window.cancelAnimationFrame(postMountRaf)
      resizeObserver?.disconnect()
      window.removeEventListener('resize', syncCanvasSize)
      activeWorkerTerminateRef.current?.()
      activeWorkerTerminateRef.current = null
      window.removeEventListener('mouseup', endDrag)
      window.removeEventListener('pointerup', endDrag)
      const currentSigma = sigmaRef.current
      if (currentSigma && typeof currentSigma.off === 'function') {
        currentSigma.off('afterRender', drawHulls)
      }
      currentSigma?.kill()
      sigmaRef.current = null
      graphRef.current = null
      // Giải phóng hoàn toàn bitmap của canvas bao lồi để không rò rỉ bộ nhớ GPU/RAM.
      const canvas = hullCanvasRef.current
      if (canvas) {
        canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
        canvas.width = 0
        canvas.height = 0
      }
    }
  }, [displayData, drawHulls])

  // Đổi thuật toán bố cục trên đồ thị hiện tại: huỷ thế hệ cũ, không ghi đè selection hay tập cạnh.
  const firstLayoutEffect = useRef(true)
  useEffect(() => {
    if (firstLayoutEffect.current) {
      firstLayoutEffect.current = false
      return
    }
    if (initializing) return
    const graph = graphRef.current
    const sigma = sigmaRef.current
    if (!graph || !sigma || graph.order <= 1) return
    if (layout === lastAppliedLayoutRef.current) {
      setLayoutError(null)
      return
    }

    const gen = ++generationRef.current
    const layoutNodesInput = displayData.nodes.map((n) => ({
      id: n.id,
      size: nodeSize(n.files),
      community: n.community ?? null,
      x: Number(graph.hasNode(n.id) ? graph.getNodeAttribute(n.id, 'x') : 0),
      y: Number(graph.hasNode(n.id) ? graph.getNodeAttribute(n.id, 'y') : 0)
    }))
    const layoutEdgesInput = displayData.edges
      .filter((e) => graph.hasNode(e.source) && graph.hasNode(e.target))
      .map((e) => ({ source: e.source, target: e.target, weight: e.weight }))
    const expectedEdgeHash = computeSigmaEdgeHash(layoutEdgesInput)

    let cancelled = false
    setLayoutError(null)
    void runLayout({
      generation: gen,
      layout,
      nodeIds: layoutNodesInput.map((n) => n.id),
      nodes: layoutNodesInput,
      edges: layoutEdgesInput
    }).then((res) => {
      if (cancelled || res.generation !== generationRef.current) return
      if (res.edgeHash !== expectedEdgeHash) return
      lastAppliedLayoutRef.current = res.layout
      for (const [id, pt] of Object.entries(res.positions)) {
        if (graph.hasNode(id) && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
          graph.setNodeAttribute(id, 'x', pt.x)
          graph.setNodeAttribute(id, 'y', pt.y)
        }
      }
      sigma.refresh()
      drawHulls()
    }).catch((err: unknown) => {
      if (!cancelled && gen === generationRef.current) {
        setLayoutError(errorMsg(err))
      }
    })
    return () => {
      cancelled = true
      activeWorkerTerminateRef.current?.()
      activeWorkerTerminateRef.current = null
    }
  }, [layout, displayData, runLayout, drawHulls, initializing])

  useEffect(() => {
    void dimmed
    void diffHighlights
    void edgeMeta
    void focusNodeId
    void hullsEnabled
    void hyperedgesEnabled
    void resolvedHyperedges
    void simulatedHiddenIds
    void anchoredLabels
    const sigma = sigmaRef.current
    if (!sigma) {
      drawHulls()
      return
    }
    sigma.refresh()
    drawHulls()
    if (focusNodeId) {
      const display = typeof sigma.getNodeDisplayData === 'function' ? sigma.getNodeDisplayData(focusNodeId) : null
      if (display) void sigma.getCamera().animate({ x: display.x, y: display.y, ratio: 0.35 }, { duration: 220 })
    }
  }, [dimmed, diffHighlights, edgeMeta, focusNodeId, hullsEnabled, hyperedgesEnabled, resolvedHyperedges, simulatedHiddenIds, anchoredLabels, drawHulls])

  useEffect(() => {
    void theme
    if (!box.current) return
    const colors = colorsFor(box.current)
    colorsRef.current = colors
    sigmaRef.current?.setSetting('labelColor', { color: colors.text })
    sigmaRef.current?.scheduleRefresh()
    drawHulls()
  }, [theme, drawHulls])

  const zoomIn = useCallback(() => { void sigmaRef.current?.getCamera().animatedZoom({ factor: 1.5, duration: 180 }) }, [])
  const zoomOut = useCallback(() => { void sigmaRef.current?.getCamera().animatedUnzoom({ factor: 1.5, duration: 180 }) }, [])
  const zoomReset = useCallback(() => { void sigmaRef.current?.getCamera().animate({ ratio: 1 }, { duration: 180 }) }, [])
  const fitView = useCallback(() => { void sigmaRef.current?.getCamera().animatedReset({ duration: 200 }) }, [])

  const toggleHulls = useCallback(() => {
    if (showCommunityHulls === undefined && hasCommunities) {
      setLocalHulls((v) => !v)
    }
  }, [showCommunityHulls, hasCommunities])

  const toggleHyperedges = useCallback(() => {
    if (showHyperedges === undefined) {
      setLocalHyperedgesOpen((v) => {
        const next = !v
        if (next) setShowRolePanel(false)
        return next
      })
    }
  }, [showHyperedges])

  const toggleRoles = useCallback(() => {
    setShowRolePanel((v) => {
      const next = !v
      if (next && showHyperedges === undefined) setLocalHyperedgesOpen(false)
      return next
    })
  }, [showHyperedges])

  useEffect(() => {
    if (!onControlsReady) return
    onControlsReady({
      zoomIn,
      zoomOut,
      zoomReset,
      fitView,
      toggleHulls,
      toggleHyperedges,
      toggleRoles,
      toggleTableMode: () => setTableMode((v) => !v),
      setTableMode: (on) => setTableMode(on),
      isTableMode: () => tableModeRef.current
    })
    return () => onControlsReady(null)
  }, [onControlsReady, zoomIn, zoomOut, zoomReset, fitView, toggleHulls, toggleHyperedges, toggleRoles])

  useCommand('canvas.zoom_in', zoomIn, !onControlsReady)
  useCommand('canvas.zoom_out', zoomOut, !onControlsReady)
  useCommand('canvas.zoom_reset', zoomReset, !onControlsReady)
  useCommand('canvas.fit_to_view', fitView, !onControlsReady)

  useEscapeLayer(ESCAPE_PRIORITY.INSPECTOR, showRolePanel, () => setShowRolePanel(false))
  useEscapeLayer(ESCAPE_PRIORITY.OVERLAY, showHyperedges === undefined && localHyperedgesOpen, () => setLocalHyperedgesOpen(false))
  const toggleAnchorTarget = (targetId: string | null) => {
    if (!targetId) return
    setAnchoredLabels((prev) => {
      const next = new Set(prev)
      if (next.has(targetId)) next.delete(targetId)
      else next.add(targetId)
      return next
    })
  }
  const activeSelectionId = focusNodeId ?? selectedNodeId
  const allCollapsed = hasCommunities && allCommunityIds.every((cid) => collapsedCommunities.has(cid))
  const toggleCollapseClusters = () => {
    setCollapsedCommunities(allCollapsed ? new Set() : new Set(allCommunityIds))
  }

  const toggleSimulateHideNode = useCallback((nodeId: string) => {
    const resolved = resolveMapNodeId(nodeId, displayNodesRef.current)
    setSimulatedHiddenIds((prev) => {
      const next = new Set(prev)
      const currentlyHidden = next.has(nodeId) || (resolved !== null && next.has(resolved))
      if (currentlyHidden) {
        next.delete(nodeId)
        if (resolved) next.delete(resolved)
      } else {
        next.add(nodeId)
        if (resolved) next.add(resolved)
      }
      return next
    })
  }, [])
  const handleSelectResolvedNode = useCallback((rawId: string) => {
    const resolved = resolveMapNodeId(rawId, displayNodesRef.current) ?? rawId
    setSelectedNodeId(resolved)
    cb.current.onNodeClick(resolved)
  }, [])
  const resetSimulatedHide = useCallback(() => setSimulatedHiddenIds(new Set()), [])
  const controlBtnStyle: CSSProperties = { whiteSpace: 'nowrap', flexShrink: 0 }

  return (
    <div className="map-stage sigma-container" data-shortcut-scope="canvas" data-layout={layout} data-edge-hash={rawEdgeHash}>
      <canvas
        ref={hullCanvasRef}
        className="map-hull-canvas"
        data-testid="community-hulls-canvas"
        data-active={hullsEnabled || hyperedgesEnabled ? '1' : '0'}
        data-hyperedges-active={hyperedgesEnabled ? '1' : '0'}
        aria-hidden="true"
      />
      <div ref={box} className="map-canvas" data-testid="sigma" />
      {tableMode && (
        <SigmaKeyboardTable
          nodes={displayData.nodes}
          edges={displayData.visibleEdges}
          selectedId={activeSelectionId}
          anchoredIds={anchoredLabels}
          hiddenNodeIds={simulatedHiddenIds}
          hyperedgeMemberships={hyperedgeMemberships}
          onToggleAnchor={(id) => toggleAnchorTarget(id)}
          onToggleHideNode={toggleSimulateHideNode}
          onSelectNode={(id) => { setSelectedNodeId(id); onNodeClick(id) }}
          onSelectEdge={onEdgeClick}
        />
      )}
      {(showRolePanel || hyperedgesEnabled) && (
        <div
          className="map-panels-dock"
          style={{
            position: 'absolute',
            top: 92,
            left: 12,
            right: 12,
            bottom: 100,
            zIndex: 6,
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 10,
            pointerEvents: 'none',
            overflow: 'auto'
          }}
        >
          {showRolePanel && (
            <div
              style={{
                pointerEvents: 'auto',
                flex: '0 1 580px',
                width: 'min(580px, 100%)',
                maxWidth: '100%',
                maxHeight: '100%',
                minWidth: 0,
                display: 'flex',
                flexDirection: 'column'
              }}
            >
              <RoleMetricsPanel
                projectId={projectId}
                nodes={displayData.nodes}
                edges={displayData.visibleEdges}
                report={roleMetricsReport}
                hiddenNodeIds={simulatedHiddenIds}
                onToggleHideNode={toggleSimulateHideNode}
                onResetHiddenNodes={resetSimulatedHide}
                onSelectNode={handleSelectResolvedNode}
                onSelectEdge={onEdgeClick}
                onClose={() => setShowRolePanel(false)}
              />
            </div>
          )}
          {hyperedgesEnabled && (
            <section
              role="region"
              aria-label={tr('Lớp siêu cạnh')}
              style={{
                pointerEvents: 'auto',
                flex: '1 1 280px',
                maxWidth: 380,
                maxHeight: '100%',
                marginLeft: showRolePanel ? undefined : 'auto',
                overflow: 'auto',
                padding: '10px 12px',
                background: 'var(--panel-raised, var(--color-surface))',
                border: '1px solid var(--color-border)',
                borderRadius: 10,
                fontSize: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                minWidth: 0
              }}
            >
              <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <div>
                  <strong>{tr('Vùng bao siêu cạnh ({n})', { n: resolvedHyperedges.length })}</strong>
                  {hyperedgeData && (
                    <div className="small muted">
                      {tr('Hiển thị {after}/{before} siêu cạnh', {
                        after: hyperedgeData.total_after_filter,
                        before: hyperedgeData.total_before_filter
                      })}
                    </div>
                  )}
                </div>
                {showHyperedges === undefined && (
                  <button
                    type="button"
                    className="arch-tool-btn"
                    aria-label={tr('Đóng lớp siêu cạnh')}
                    onClick={() => setLocalHyperedgesOpen(false)}
                  >
                    ×
                  </button>
                )}
              </header>
              {hyperedgeLoading && <p className="muted small" style={{ margin: 0 }}>{tr('Đang tải siêu cạnh…')}</p>}
              {hyperedgeError && <p role="alert" className="error small" style={{ margin: 0 }}>{msgText(hyperedgeError)}</p>}
              {!hyperedgeLoading && !hyperedgeError && fetchedHyperedges?.cancelled && (
                <p role="status" className="muted small" style={{ margin: 0 }}>
                  {tr('Yêu cầu tải siêu cạnh đã bị huỷ.')}
                </p>
              )}
              {!hyperedgeLoading && !hyperedgeError && !fetchedHyperedges?.cancelled && resolvedHyperedges.length === 0 ? (
                <p className="muted small" style={{ margin: 0 }}>
                  {tr('Chưa có siêu cạnh nào trong phạm vi bản đồ hiện tại.')}
                </p>
              ) : null}
              {resolvedHyperedges.length > 0 && (
                <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 8 }}>
                  {resolvedHyperedges.map((he) => {
                    const members = he.members && he.members.length > 0
                      ? he.members
                      : he.nodes.map((nid) => ({ node_id: nid, vai_tro: null, label: nid }))
                    const nguon = he.nguon || he.origin || 'extracted'
                    const smallGroup = members.length < 3
                    return (
                      <li
                        key={he.id}
                        data-hyperedge-id={he.id}
                        style={{
                          padding: '8px 10px',
                          border: `1px ${he.inferred ? 'dashed' : 'solid'} var(--color-border)`,
                          borderRadius: 8,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 4
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, alignItems: 'center' }}>
                          <strong>{he.label}</strong>
                          <span className="small muted">
                            {he.inferred ? tr('Suy luận') : tr('Trích xuất')} · {nguon}
                          </span>
                        </div>
                        <div className="small muted">
                          {tr('Quan hệ: {rel} · {mode}', {
                            rel: he.relation,
                            mode: smallGroup ? tr('Bảng nhóm nhỏ (<3 nút)') : tr('Vùng bao đa giác')
                          })}
                        </div>
                        {he.shared_with_hyperedges && he.shared_with_hyperedges.length > 0 && (
                          <div className="small muted">
                            {tr('Giao với: {list}', { list: he.shared_with_hyperedges.join(', ') })}
                          </div>
                        )}
                        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 3 }}>
                          {members.map((m) => (
                            <li key={`${he.id}:${m.node_id}`} style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                              <button
                                type="button"
                                className="link small"
                                style={{ textAlign: 'left', overflowWrap: 'anywhere' }}
                                onClick={() => handleSelectResolvedNode(m.node_id)}
                              >
                                {m.label ?? m.node_id}
                              </button>
                              <span className="small muted" style={{ whiteSpace: 'nowrap' }}>
                                {m.vai_tro ? `${tr('Vai trò')}: ${m.vai_tro}` : tr('Chưa gán vai trò')} · {nguon}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          )}
        </div>
      )}
      {layoutError && (
        <p role="alert" className="map-layout-error error">
          {msgText(layoutError)}
        </p>
      )}
      {initializing && (
        <div className="map-loading" role="status" aria-label={tr('Đang khởi tạo bản đồ…')}>
          <span className="map-spinner" aria-hidden="true" />
          <span>{tr('Đang khởi tạo bản đồ…')}</span>
        </div>
      )}
      {!initializing && (
        <div
          className="map-controls"
          role="group"
          aria-label={tr('Điều khiển thu phóng bản đồ')}
          style={{
            left: 12,
            right: 12,
            bottom: 46,
            width: 'fit-content',
            maxWidth: 'calc(100% - 24px)',
            marginLeft: 'auto',
            flexWrap: 'wrap',
            justifyContent: 'flex-end',
            gap: 4,
            padding: '4px 6px'
          }}
        >
          <select
            aria-label={tr('Thuật toán bố cục')}
            value={layout}
            style={{ minWidth: 88, height: 26, padding: '0 6px', fontSize: 12, flexShrink: 0 }}
            onChange={(e) => { setLayoutError(null); setLayout(e.target.value as SigmaLayoutKind) }}
          >
            <option value="force">Force</option>
            <option value="tree">Tree</option>
            <option value="circles">Circles</option>
            <option value="noverlap">Noverlap</option>
          </select>
          <button
            type="button"
            style={controlBtnStyle}
            aria-pressed={activeSelectionId ? anchoredLabels.has(activeSelectionId) : anchoredLabels.size > 0}
            disabled={!activeSelectionId && anchoredLabels.size === 0}
            title={tr('Neo nhãn nút đang chọn')}
            onClick={() => {
              if (activeSelectionId) toggleAnchorTarget(activeSelectionId)
              else setAnchoredLabels(new Set())
            }}
          >
            {tr('Neo nhãn')}
          </button>
          {hasCommunities && (
            <button
              type="button"
              style={controlBtnStyle}
              aria-pressed={allCollapsed}
              title={tr('Gộp hoặc mở các cụm cộng đồng')}
              onClick={toggleCollapseClusters}
            >
              {allCollapsed ? tr('Mở cụm') : tr('Gộp cụm')}
            </button>
          )}
          <button
            type="button"
            style={controlBtnStyle}
            aria-pressed={tableMode}
            title={tr('Chuyển sang bảng bàn phím không cần WebGL')}
            onClick={() => setTableMode((v) => !v)}
          >
            {tr('Dạng bảng')}
          </button>
          {hasCommunities && showCommunityHulls === undefined && (
            <button
              type="button"
              style={controlBtnStyle}
              className={`map-control-hulls${hullsEnabled ? ' active' : ''}`}
              aria-pressed={hullsEnabled}
              title={tr('Bật hoặc tắt bao lồi bán trong suốt quanh từng cộng đồng Leiden')}
              onClick={() => setLocalHulls((v) => !v)}
            >
              {tr('Vùng cộng đồng')}
            </button>
          )}
          <button
            type="button"
            style={controlBtnStyle}
            aria-pressed={showRolePanel}
            title={tr('Mở bảng chỉ số vai trò & điểm nối (B07)')}
            onClick={() => {
              setShowRolePanel((v) => {
                const next = !v
                if (next && showHyperedges === undefined) setLocalHyperedgesOpen(false)
                return next
              })
            }}
          >
            {tr('Vai trò')}
          </button>
          {showHyperedges === undefined && (
            <button
              type="button"
              style={controlBtnStyle}
              aria-pressed={hyperedgesEnabled}
              title={tr('Bật hoặc tắt lớp vùng bao siêu cạnh (B11)')}
              onClick={() => {
                setLocalHyperedgesOpen((v) => {
                  const next = !v
                  if (next) setShowRolePanel(false)
                  return next
                })
              }}
            >
              {resolvedHyperedges.length > 0 ? tr('Siêu cạnh ({n})', { n: resolvedHyperedges.length }) : tr('Siêu cạnh')}
            </button>
          )}
          <button type="button" style={controlBtnStyle} aria-label={tr('Phóng to')} title={tr('Phóng to')} onClick={zoomIn}>+</button>
          <button type="button" style={controlBtnStyle} aria-label={tr('Thu nhỏ')} title={tr('Thu nhỏ')} onClick={zoomOut}>−</button>
          <button type="button" style={controlBtnStyle} className="map-control-fit" aria-label={tr('Vừa màn hình')} title={tr('Vừa màn hình')} onClick={fitView}>
            {tr('Vừa màn hình')}
          </button>
        </div>
      )}
    </div>
  )
}
