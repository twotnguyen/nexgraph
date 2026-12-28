import type {
  ArchBlock,
  ArchDelta,
  ArchEvidence,
  ArchLink,
  ArchPattern,
  ArchView,
  Changes,
  FlowSummary,
  TopoOrderDirection,
  TopoOrderItem,
  TopoOrderOptions,
  TopoOrderResult,
  TopoOrderScope
} from '@nexgraph/contracts/graph-types'
import type { PatternCompareData } from '@nexgraph/contracts/m2-views'
import type { CouplingReport, HyperedgeDetail, HyperedgeLayerData } from '@nexgraph/contracts/m3-analysis'
import type { ArchRuleSetPayload, ArchRulesCheckResult } from '@nexgraph/contracts/m4-review'
import type { CreatePinnedReportInput, CrossLinkEntity, CrossLinkTarget, ViewExportFormat } from '@nexgraph/contracts/view-shell'
import { Background, Controls, type Edge, type Node, ReactFlow, useReactFlow, useStore, type Viewport } from '@xyflow/react'
import { type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { useCommand } from '../../shared/lib/commands'
import { buildFileDiffMap, DIFF_BADGE_COLORS, diffKindForBlockId, summarizeFileDiffMap } from '../../shared/lib/diffOverlay'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { useLocale } from '../../shared/lib/locale'
import { type Message, msgText } from '../../shared/lib/messages'
import { useTheme } from '../../shared/lib/useTheme'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import { AutoFit } from '../../shared/ui/AutoFit'
import { CanvasState } from '../../shared/ui/CanvasState'
import { BOX_H, BOX_W, type DotData, dotEdge, dotEdgeTypes, dotNodeTypes } from '../../shared/ui/dotGraph'
import { NarrativeCard } from '../../shared/ui/NarrativeCard'
import type { ViewAskContext } from '../../shared/ui/ViewShell'
import { isBlockInLayer, layerColor, useArchPattern } from './archPatternModel'
import { ArchRulesPanel } from './ArchRulesPanel'
import { blockColor } from './blockStyle'
import { buildCapabilityProjection, CapabilityLens, canonicalBlockId } from './CapabilityLens'
import { CouplingDsmMatrix } from './CouplingDsmMatrix'
import { EvidencePopover } from './EvidencePopover'
import { layoutDiagram } from './layout/elkLayoutService'
import { PatternCompareView } from './PatternCompareView'
import { useDismiss } from './useDismiss'
import './archPattern.css'

export type ArchLensMode = 'folder' | 'logic' | 'capability' | 'swimlane' | 'c4'

const SWIMLANE_ROLES = ['presentation', 'application', 'domain', 'data', 'infrastructure', 'tests', 'ungrouped'] as const

function swimlaneRoleOf(b: ArchBlock, pattern: ArchPattern | null): string {
  if (pattern) {
    const layer = pattern.layers.find((l) => isBlockInLayer(b.id, l, pattern.layers))
    if (layer && SWIMLANE_ROLES.includes(layer.role as (typeof SWIMLANE_ROLES)[number])) {
      return layer.role
    }
  }
  const hay = `${b.id} ${b.label}`.toLowerCase()
  if (/\b(test|spec|__tests__)\b/.test(hay)) return 'tests'
  if (/\b(screen|page|view|widget|ui|component|controller|route|api)\b/.test(hay)) return 'presentation'
  if (/\b(service|usecase|application|handler|workflow|auth)\b/.test(hay)) return 'application'
  if (/\b(domain|entity|model|core|schema)\b/.test(hay)) return 'domain'
  if (/\b(repo|repository|store|db|database|sql|migration)\b/.test(hay)) return 'data'
  if (/\b(infra|adapter|config|queue|worker|client)\b/.test(hay)) return 'infrastructure'
  return 'ungrouped'
}

export function computeArchEdgeSetHash(links: readonly ArchLink[]): string {
  return links
    .map((l) => {
      const types = Object.entries(l.types ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}:${v}`)
        .join(',')
      return `${canonicalBlockId(l.from)}->${canonicalBlockId(l.to)}[${types}]`
    })
    .sort()
    .join('|')
}

function isTypeOnlyArchLink(link: ArchLink): boolean {
  const keys = Object.keys(link.types ?? {})
  if (keys.length === 0) return false
  return keys.every((k) => {
    const low = k.trim().toLowerCase()
    return k === 'USES_TYPE' || low === 'type_only' || low === 'import_type' || low.includes('type_only')
  })
}

function isExcludedArchLink(
  link: ArchLink,
  excludedPairs: ReadonlySet<string>
): boolean {
  if (excludedPairs.size === 0) return false
  const strip = (id: string) => id.replace(/^(?:file|dir|pkg|com):/, '')
  const candidates = [
    `${link.from}->${link.to}`,
    `${strip(link.from)}->${strip(link.to)}`
  ]
  return candidates.some((key) => excludedPairs.has(key))
}

function deriveCanvasTopoOrder(
  blocks: readonly ArchBlock[],
  links: readonly ArchLink[],
  direction: TopoOrderDirection,
  opts?: { excludeTypeOnly?: boolean; excludeEdges?: Array<string | [string, string]> }
): TopoOrderResult {
  const byId = new Map<string, ArchBlock>()
  for (const b of blocks) byId.set(b.id, b)
  const compareIds = (a: string, b: string): number => {
    const ba = byId.get(a)
    const bb = byId.get(b)
    if (!ba || !bb) return a.localeCompare(b)
    return ba.label.localeCompare(bb.label) || a.localeCompare(b)
  }
  const excludedPairs = new Set<string>()
  for (const entry of opts?.excludeEdges ?? []) {
    if (typeof entry === 'string') {
      const normalized = entry.includes('->') ? entry : entry.includes('|') ? entry.replace('|', '->') : entry
      excludedPairs.add(normalized.trim())
    } else if (Array.isArray(entry) && entry.length >= 2) {
      excludedPairs.add(`${String(entry[0]).trim()}->${String(entry[1]).trim()}`)
    }
  }
  const orderedIds = [...byId.keys()].sort(compareIds)
  const succ = new Map<string, string[]>()
  for (const id of orderedIds) succ.set(id, [])
  for (const l of links) {
    if (opts?.excludeTypeOnly && isTypeOnlyArchLink(l)) continue
    if (isExcludedArchLink(l, excludedPairs)) continue
    if (l.from !== l.to && byId.has(l.from) && byId.has(l.to)) {
      const list = succ.get(l.from)
      if (list && !list.includes(l.to)) list.push(l.to)
    }
  }
  for (const list of succ.values()) list.sort(compareIds)

  // Tarjan SCC lặp -> ngưng tụ DAG -> Kahn topo theo chiều execution (u -> v: u trước v).
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const comps: string[][] = []
  let counter = 0
  for (const root of orderedIds) {
    if (index.has(root)) continue
    const work: Array<{ id: string; i: number }> = [{ id: root, i: 0 }]
    while (work.length > 0) {
      const top = work[work.length - 1]
      const neighbors = succ.get(top.id) ?? []
      if (top.i === 0) {
        index.set(top.id, counter)
        low.set(top.id, counter)
        counter += 1
        stack.push(top.id)
        onStack.add(top.id)
      }
      let descended = false
      while (top.i < neighbors.length) {
        const nxt = neighbors[top.i]
        top.i += 1
        if (!index.has(nxt)) {
          work.push({ id: nxt, i: 0 })
          descended = true
          break
        }
        if (onStack.has(nxt)) {
          const curLow = low.get(top.id) ?? counter
          const nxtIdx = index.get(nxt) ?? counter
          low.set(top.id, Math.min(curLow, nxtIdx))
        }
      }
      if (descended) continue
      if (low.get(top.id) === index.get(top.id)) {
        const comp: string[] = []
        while (stack.length > 0) {
          const m = stack.pop()
          if (m === undefined) break
          onStack.delete(m)
          comp.push(m)
          if (m === top.id) break
        }
        comp.sort(compareIds)
        comps.push(comp)
      }
      work.pop()
      if (work.length > 0) {
        const parent = work[work.length - 1]
        const pLow = low.get(parent.id) ?? counter
        const cLow = low.get(top.id) ?? counter
        low.set(parent.id, Math.min(pLow, cLow))
      }
    }
  }

  const compOf = new Map<string, number>()
  comps.forEach((c, idx) => {
    for (const id of c) compOf.set(id, idx)
  })
  const dagSucc = comps.map(() => new Set<number>())
  const indeg = comps.map(() => 0)
  for (const [u, targets] of succ.entries()) {
    const cu = compOf.get(u)
    if (cu === undefined) continue
    for (const v of targets) {
      const cv = compOf.get(v)
      if (cv !== undefined && cu !== cv && !dagSucc[cu].has(cv)) {
        dagSucc[cu].add(cv)
        indeg[cv] += 1
      }
    }
  }

  const compDepth = comps.map(() => 0)
  const ready = comps.map((_, idx) => idx).filter((idx) => indeg[idx] === 0)
  const sortReady = () => {
    ready.sort((a, b) => compareIds(comps[a][0] ?? '', comps[b][0] ?? ''))
  }
  sortReady()
  const executionIds: string[] = []
  const depthById = new Map<string, number>()
  while (ready.length > 0) {
    const cur = ready.shift()
    if (cur === undefined) break
    for (const id of comps[cur]) {
      executionIds.push(id)
      depthById.set(id, compDepth[cur])
    }
    for (const nxt of dagSucc[cur]) {
      compDepth[nxt] = Math.max(compDepth[nxt], compDepth[cur] + 1)
      indeg[nxt] -= 1
      if (indeg[nxt] === 0) ready.push(nxt)
    }
    sortReady()
  }

  const seq = direction === 'execution' ? executionIds : [...executionIds].reverse()
  const sccIds = new Map<number, number>()
  let nextSccId = 0
  const items: TopoOrderItem[] = []
  for (const id of seq) {
    const b = byId.get(id)
    const cIdx = compOf.get(id)
    if (!b || cIdx === undefined) continue
    const inCycle = comps[cIdx].length >= 2
    if (inCycle && !sccIds.has(cIdx)) sccIds.set(cIdx, nextSccId++)
    items.push({
      id: b.id,
      label: b.label,
      kind: b.kind,
      file: b.kind === 'file' && b.id.startsWith('file:') ? b.id.slice('file:'.length) : (b.files?.[0] ?? null),
      depth: depthById.get(id) ?? 0,
      in_cycle: inCycle,
      scc_id: inCycle ? (sccIds.get(cIdx) ?? null) : null
    })
  }
  return { order: direction, items, total: items.length, truncated: false, scc_count: sccIds.size }
}

const EVIDENCE_LIMIT = 50
const BLOCK_ICONS = { directory: 'folder', package: 'arch', file: 'pages', community: 'cluster', group: 'more' } as const
const CONTAINER_PAD_X = 16
const CONTAINER_HEADER_H = 54

interface Crumb { id: string | null; label?: string }
interface Props {
  projectId: string
  projectName?: string
  revision?: number
  /** Trạng thái thay đổi/ảnh hưởng để phủ Diff Overlay toàn cục lên khối kiến trúc (W3.2). */
  changes?: Changes | null
  onOpenNode: (nodeId: string) => void
  onOpenCode?: (file: string, line: number) => void
  initialParent?: string
  onParentChange?: (parent?: string) => void
  /** Bấm mốc "Dự án" ở gốc đường dẫn khối: về danh sách dự án. Không có thì mốc gốc khoá như cũ. */
  onOpenProjects?: () => void
  /** Kết quả nhận diện mô hình kiến trúc từ Workspace (nếu bỏ trống, tự tải qua engine). */
  pattern?: ArchPattern | null
  /** ID tầng mô hình cần tô sáng sẵn khi chuyển từ Tổng quan hoặc popover header. */
  initialLayerId?: string | null
  onLayerChange?: (layerId: string | null) => void
  onOpenTab?: (tabId: string) => void
  onOpenDiagnostics?: () => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExportCompare?: (format: ViewExportFormat, data: PatternCompareData) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
  /** Thứ tự đọc topo truyền sẵn từ bên ngoài (dự phòng hoặc trước khi nối IPC đầy đủ). */
  topoOrder?: TopoOrderResult | null
  topoScope?: TopoOrderScope
  topoExcludeEdges?: Array<string | [string, string]>
  /** Báo cáo DSM/độ ổn định B08 truyền sẵn (tùy chọn). */
  couplingReport?: CouplingReport | null
  /** Dữ liệu siêu cạnh B11 truyền sẵn (tùy chọn). */
  hyperedgeData?: HyperedgeLayerData | null
  /** Bộ luật kiến trúc G035 truyền sẵn (tùy chọn). */
  archRuleSet?: ArchRuleSetPayload | null
  /** Kết quả kiểm luật kiến trúc G035 truyền sẵn (tùy chọn). */
  archRulesResult?: ArchRulesCheckResult | null
}

interface OptionalHyperedgesApi {
  hyperedges?: (pid: string, opts?: { projection?: string }) => Promise<HyperedgeLayerData>
}
interface Pt { x: number; y: number }
interface Laid { view: ArchView; pos: Record<string, Pt>; routes: Record<string, Pt[]> }
interface EvidenceState { link: ArchLink; items: ArchEvidence[]; loading: boolean; error: Message | null }

interface Cluster extends Laid { width: number; height: number }

async function arrange(view: ArchView, groups: Record<string, Cluster> = {}): Promise<Laid> {
  const layout = await layoutDiagram(
    view.blocks.map(({ id }) => ({ id, width: groups[id]?.width ?? BOX_W, height: groups[id]?.height ?? BOX_H })),
    view.links.map(({ from, to }) => ({ id: `${from}->${to}`, source: from, target: to })),
    'layered-down'
  )
  return { view, ...layout }
}

async function arrangeCluster(view: ArchView): Promise<Cluster> {
  const layout = await arrange(view)
  const points = Object.values(layout.routes).flat()
  const width = Math.max(BOX_W, ...Object.values(layout.pos).map(p => p.x + BOX_W), ...points.map(p => p.x))
  const height = Math.max(BOX_H, ...Object.values(layout.pos).map(p => p.y + BOX_H), ...points.map(p => p.y))
  return { ...layout, width: width + 2 * CONTAINER_PAD_X, height: height + CONTAINER_HEADER_H + 16 }
}

interface ArchCameraSnapshot {
  lens: ArchLensMode
  crumbs: Crumb[]
  viewport: Viewport
  zoom: number
  center: string | null
  focus: string | null
  filters: {
    activeLayerId: string | null
    activeCapId: string | null
  }
  selection: string | null
  edgeSetHash: string
}

interface ArchViewportApi {
  getViewport: () => Viewport
  zoomIn: () => void
  zoomOut: () => void
  zoomReset: () => void
  fitView: () => void
}

function ArchViewportBridge({
  onReady,
  restoreViewport
}: {
  onReady: (api: ArchViewportApi | null) => void
  restoreViewport: (Viewport & { seq: number }) | null
}) {
  const { getViewport, setViewport, zoomIn, zoomOut, zoomTo, fitView } = useReactFlow()
  useEffect(() => {
    onReady({
      getViewport,
      zoomIn: () => { void zoomIn({ duration: 120 }) },
      zoomOut: () => { void zoomOut({ duration: 120 }) },
      zoomReset: () => { void zoomTo(1, { duration: 120 }) },
      fitView: () => { void fitView({ padding: 0.12, duration: 120 }) }
    })
    return () => onReady(null)
  }, [getViewport, zoomIn, zoomOut, zoomTo, fitView, onReady])
  useEffect(() => {
    if (!restoreViewport) return
    void setViewport({ x: restoreViewport.x, y: restoreViewport.y, zoom: restoreViewport.zoom })
  }, [restoreViewport, setViewport])
  return null
}

function ZoomLevel() {
  const percent = useStore(s => Math.round(s.transform[2] * 100))
  const { zoomTo } = useReactFlow()
  return <button type="button" className="arch-zoom nopan" title={tr('Đặt lại thu phóng 100%')} onClick={() => void zoomTo(1)}>{percent}%</button>
}

export function ArchitectureCanvas({
  projectId,
  projectName,
  revision = 0,
  changes = null,
  onOpenNode,
  onOpenCode,
  initialParent,
  onParentChange,
  onOpenProjects,
  pattern,
  initialLayerId,
  onLayerChange,
  onOpenTab,
  onOpenDiagnostics,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExportCompare,
  onCrossLink,
  onReindex,
  topoOrder,
  topoScope: initialTopoScope,
  topoExcludeEdges,
  couplingReport,
  hyperedgeData,
  archRuleSet,
  archRulesResult
}: Props) {
  const theme = useTheme()
  // Nhãn tiếng Việt/Anh đọc lúc render: không chốt nhãn đã dịch trong state hay deps của effect tải dữ liệu.
  const locale = useLocale()
  const [archMode, setArchMode] = useState<'blocks' | 'compare' | 'coupling' | 'rules'>('blocks')
  const [archLens, setArchLens] = useState<ArchLensMode>('folder')
  const fetchedPattern = useArchPattern(projectId, revision, pattern === undefined)
  const resolvedPattern = pattern === undefined ? fetchedPattern.pattern : pattern
  const [activeLayerId, setActiveLayerId] = useState<string | null>(initialLayerId ?? null)
  const [activeCapId, setActiveCapId] = useState<string | null>(null)
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(() =>
    initialParent?.startsWith('file:') ? canonicalBlockId(initialParent) : null
  )
  const selectedBlockIdRef = useRef<string | null>(selectedBlockId)
  selectedBlockIdRef.current = selectedBlockId
  const pendingSelectionSyncRef = useRef<string | null | undefined>(undefined)
  const onParentChangeRef = useRef(onParentChange)
  onParentChangeRef.current = onParentChange
  const [cameraStack, setCameraStack] = useState<ArchCameraSnapshot[]>([])
  const [restoreViewport, setRestoreViewport] = useState<(Viewport & { seq: number }) | null>(null)
  const restoreSeqRef = useRef(0)
  const restoringFiltersRef = useRef(false)
  const viewportApiRef = useRef<ArchViewportApi | null>(null)
  const handleViewportReady = useCallback((api: ArchViewportApi | null) => {
    viewportApiRef.current = api
  }, [])
  const relationsSearchRef = useRef<HTMLInputElement>(null)
  const [compareViolationsSig, setCompareViolationsSig] = useState(0)
  const [flows, setFlows] = useState<FlowSummary[]>([])
  const [view, setView] = useState<ArchView | null>(null)
  const [groups, setGroups] = useState<Record<string, Cluster>>({})
  const activeView = useRef<ArchView | null>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const [maximized, setMaximized] = useState(false)
  useEscapeLayer(ESCAPE_PRIORITY.FULLSCREEN, maximized, () => setMaximized(false))
  const [narrow, setNarrow] = useState(false)
  const [panel, setPanel] = useState<boolean | null>(null)
  const [query, setQuery] = useState('')
  const [hovered, setHovered] = useState<string | null>(null)
  const [byName, setByName] = useState(false)
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < 900))
    if (canvas.current) observer.observe(canvas.current)
    return () => observer.disconnect()
  }, [])
  const [expandingIds, setExpandingIds] = useState<Set<string>>(() => new Set())
  const [diffOverlayOn, setDiffOverlayOn] = useState(true)
  const [topoMode, setTopoMode] = useState(false)
  const [topoDirection, setTopoDirection] = useState<TopoOrderDirection>('execution')
  const [topoScope, setTopoScope] = useState<TopoOrderScope>(initialTopoScope ?? 'file')
  const [topoExcludeTypeOnly, setTopoExcludeTypeOnly] = useState(false)
  const [topoStepIndex, setTopoStepIndex] = useState(0)
  const [fetchedTopo, setFetchedTopo] = useState<TopoOrderResult | null>(null)
  const [topoLoading, setTopoLoading] = useState(false)
  const [topoError, setTopoError] = useState<Message | null>(null)
  const [hyperedgesOn, setHyperedgesOn] = useState(false)
  const [fetchedHyperedges, setFetchedHyperedges] = useState<(HyperedgeLayerData & { cancelled?: boolean }) | null>(null)
  const [hyperedgeLoading, setHyperedgeLoading] = useState(false)
  const [hyperedgeError, setHyperedgeError] = useState<Message | null>(null)

  useEffect(() => {
    if (!hyperedgesOn || hyperedgeData !== undefined) {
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
    graphApi.hyperedges(projectId, { projection: 'module' })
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
  }, [hyperedgesOn, hyperedgeData, projectId])

  const resolvedHyperedges = useMemo<HyperedgeDetail[]>(
    () => (hyperedgeData ?? fetchedHyperedges)?.hyperedges ?? [],
    [hyperedgeData, fetchedHyperedges]
  )

  useEffect(() => {
    if (initialLayerId !== undefined) setActiveLayerId(initialLayerId)
  }, [initialLayerId])
  const selectLayer = (layerId: string | null): void => {
    setActiveLayerId(layerId)
    onLayerChange?.(layerId)
  }
  const activeLayer = resolvedPattern?.layers.find((layer) => layer.id === activeLayerId) ?? null
  const initialDirectory = initialParent?.startsWith('file:')
    ? (initialParent.slice(5).includes('/') ? `dir:${initialParent.slice(5, initialParent.lastIndexOf('/'))}` : undefined)
    : initialParent
  const [crumbs, setCrumbs] = useState<Crumb[]>([{ id: null }, ...(initialDirectory ? [{ id: initialDirectory, label: initialDirectory }] : [])])
  const [laid, setLaid] = useState<(Laid & { groups: Record<string, Cluster> }) | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Message | null>(null)
  const [retry, setRetry] = useState(0)
  const [evidence, setEvidence] = useState<EvidenceState | null>(null)
  const [deltaMode, setDeltaMode] = useState(false)
  const [deltaBase, setDeltaBase] = useState('')
  const [delta, setDelta] = useState<ArchDelta | null>(null)
  const [deltaLoading, setDeltaLoading] = useState(false)
  const [deltaError, setDeltaError] = useState<Message | null>(null)
  const moreRef = useDismiss()
  const helpRef = useDismiss()
  const current = crumbs[crumbs.length - 1].id

  useEffect(() => { onParentChangeRef.current?.(current ?? undefined) }, [current])

  useEffect(() => {
    void revision
    let alive = true
    const readFlows = window.nexgraph?.graph?.flows
    if (typeof readFlows !== 'function') {
      setFlows([])
      return
    }
    readFlows(projectId, { limit: 30 })
      .then((res) => alive && setFlows(res?.flows ?? []))
      .catch(() => alive && setFlows([]))
    return () => { alive = false }
  }, [projectId, revision])

  useEffect(() => {
    void revision
    if (!deltaMode || !window.nexgraph.arch?.delta) {
      setDelta(null)
      setDeltaError(null)
      setDeltaLoading(false)
      return
    }
    let alive = true
    setDeltaLoading(true)
    setDeltaError(null)
    const opts = deltaBase.trim() ? { base: deltaBase.trim() } : undefined
    window.nexgraph.arch.delta(projectId, opts)
      .then((d) => alive && setDelta(d))
      .catch((err: unknown) => alive && setDeltaError(errorMsg(err)))
      .finally(() => alive && setDeltaLoading(false))
    return () => { alive = false }
  }, [projectId, revision, deltaMode, deltaBase])

  const prevScopeRef = useRef<{ projectId: string; revision: number }>({ projectId, revision })
  const prevProjectIdRef = useRef(projectId)
  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return
    prevProjectIdRef.current = projectId
    const nextDir = initialParent?.startsWith('file:')
      ? (initialParent.slice(5).includes('/') ? `dir:${initialParent.slice(5, initialParent.lastIndexOf('/'))}` : undefined)
      : initialParent
    setCrumbs([{ id: null }, ...(nextDir ? [{ id: nextDir, label: nextDir }] : [])])
    cameraStackRef.current = []
    setCameraStack([])
    setRestoreViewport(null)
    setSelectedBlockId(initialParent?.startsWith('file:') ? canonicalBlockId(initialParent) : null)
    setArchLens('folder')
    setArchMode('blocks')
    setActiveLayerId(initialLayerId ?? null)
    setActiveCapId(null)
    setDeltaMode(false)
    setDeltaBase('')
    setDelta(null)
    setDeltaError(null)
    setTopoMode(false)
    setTopoStepIndex(0)
    setFetchedTopo(null)
    setTopoError(null)
    setHyperedgesOn(false)
    setFetchedHyperedges(null)
    setHyperedgeError(null)
    setPanel(null)
    setEvidence(null)
  }, [projectId, initialParent, initialLayerId])
  useEffect(() => {
    void initialParent
    void retry
    const scopeChanged = prevScopeRef.current.projectId !== projectId || prevScopeRef.current.revision !== revision
    prevScopeRef.current = { projectId, revision }
    let alive = true
    if (scopeChanged) {
      setLaid(null)
    }
    setLoading(true)
    setHovered(null)
    setError(null)
    setEvidence(null)
    activeView.current = null
    setView(null)
    setGroups({})
    setQuery('')
    setExpandingIds(new Set())
    if (restoringFiltersRef.current) {
      restoringFiltersRef.current = false
    } else {
      setActiveCapId(null)
    }
    window.nexgraph.graph.architecture(projectId, current ?? undefined)
      .then(result => {
        if (!alive) return
        activeView.current = result
        setView(result)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setLaid(null)
        setError(errorMsg(err))
        setLoading(false)
      })
    return () => { alive = false }
  }, [projectId, current, initialParent, revision, retry])

  // Cập nhật khối con và tuyến cạnh cùng lúc để không vẽ khối mới trên bố cục cũ.
  useEffect(() => {
    if (!view) return
    let alive = true
    arrange(view, groups)
      .then(result => { if (alive) { setHovered(null); setLaid({ ...result, groups }); setLoading(false) } })
      .catch((err: unknown) => { if (alive) { setLaid(null); setError(errorMsg(err)); setLoading(false) } })
    return () => { alive = false }
  }, [view, groups])

  // Mở rộng / thu gọn khối trực tiếp tại chỗ (W3.5), giữ song song đường breadcrumb & EvidencePopover.
  const toggleExpandBlock = useCallback((block: ArchBlock) => {
    if (!block.drillable || !view) return
    setGroups((prev) => {
      if (block.id in prev) {
        const next = { ...prev }
        delete next[block.id]
        return next
      }
      return prev
    })
    if (block.id in groups || expandingIds.has(block.id)) return
    setExpandingIds((prev) => new Set(prev).add(block.id))
    window.nexgraph.graph
      .architecture(projectId, block.id)
      .then(arrangeCluster)
      .then((childView) => {
        if (view !== activeView.current) return
        setGroups((prev) => ({ ...prev, [block.id]: childView }))
      })
      .catch((err: unknown) => view === activeView.current && setError(errorMsg(err)))
      .finally(() => {
        if (view !== activeView.current) return
        setExpandingIds((prev) => {
          const next = new Set(prev)
          next.delete(block.id)
          return next
        })
      })
  }, [projectId, view, groups, expandingIds])

  const capabilityProjection = useMemo(() => {
    void locale
    return laid ? buildCapabilityProjection(laid.view.blocks, laid.view.links, flows) : null
  }, [laid, flows, locale])
  const capabilities = capabilityProjection?.groups ?? []
  const ungroupedCapGroup = capabilityProjection?.ungroupedGroup ?? null
  const activeCapability = useMemo(
    () => (
      activeCapId === ungroupedCapGroup?.id
        ? ungroupedCapGroup
        : capabilities.find((c) => c.id === activeCapId) ?? null
    ),
    [capabilities, ungroupedCapGroup, activeCapId]
  )
  const sharedCapabilityMap = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const s of capabilityProjection?.sharedServices ?? []) {
      map.set(s.nodeId, s.groups)
    }
    return map
  }, [capabilityProjection])

  const edgeSetHash = useMemo(
    () => (laid ? computeArchEdgeSetHash(laid.view.links) : ''),
    [laid]
  )

  const cameraStackRef = useRef<ArchCameraSnapshot[]>(cameraStack)
  cameraStackRef.current = cameraStack

  const pushCameraSnapshot = useCallback((overrides?: Partial<ArchCameraSnapshot>) => {
    const vp = viewportApiRef.current?.getViewport() ?? { x: 0, y: 0, zoom: 1 }
    const snap: ArchCameraSnapshot = {
      lens: archLens,
      crumbs: [...crumbs],
      viewport: vp,
      zoom: vp.zoom,
      center: current,
      focus: selectedBlockId,
      filters: { activeLayerId, activeCapId },
      selection: selectedBlockId,
      edgeSetHash,
      ...overrides
    }
    const next = [...cameraStackRef.current.slice(-29), snap]
    cameraStackRef.current = next
    setCameraStack(next)
  }, [archLens, crumbs, current, selectedBlockId, activeLayerId, activeCapId, edgeSetHash])

  const handleLensChange = useCallback((nextLens: ArchLensMode) => {
    if (nextLens === archLens) return
    pushCameraSnapshot()
    setRestoreViewport(null)
    setArchLens(nextLens)
  }, [archLens, pushCameraSnapshot])

  const handleCameraBack = useCallback(() => {
    const stack = cameraStackRef.current
    if (stack.length === 0) return
    const top = stack[stack.length - 1]
    const nextStack = stack.slice(0, -1)
    cameraStackRef.current = nextStack
    setCameraStack(nextStack)
    restoringFiltersRef.current = top.center !== current
    setArchLens(top.lens)
    setCrumbs(top.crumbs)
    setActiveLayerId(top.filters.activeLayerId)
    onLayerChange?.(top.filters.activeLayerId)
    setActiveCapId(top.filters.activeCapId)
    if (top.selection !== null && top.selection !== selectedBlockIdRef.current) {
      pendingSelectionSyncRef.current = top.selection
    } else {
      pendingSelectionSyncRef.current = undefined
    }
    setSelectedBlockId(top.selection)
    setRestoreViewport({ ...top.viewport, seq: ++restoreSeqRef.current })
  }, [onLayerChange, current])

  useEffect(() => {
    void revision
    if (!topoMode || topoOrder !== undefined) {
      setTopoLoading(false)
      setTopoError(null)
      return
    }
    const readTopo = window.nexgraph?.graph?.topoOrder
    if (typeof readTopo !== 'function') {
      setFetchedTopo(null)
      setTopoLoading(false)
      setTopoError(null)
      return
    }
    let alive = true
    setTopoLoading(true)
    setTopoError(null)
    const topoOpts: TopoOrderOptions = {
      scope: topoScope,
      direction: topoDirection,
      ...(topoExcludeTypeOnly ? { excludeTypeOnly: true } : {}),
      ...(topoExcludeEdges && topoExcludeEdges.length > 0 ? { excludeEdges: topoExcludeEdges } : {})
    }
    readTopo(projectId, topoDirection, 200, topoOpts)
      .then((res) => {
        if (alive) setFetchedTopo(res)
      })
      .catch((err: unknown) => {
        if (alive) {
          setFetchedTopo(null)
          setTopoError(errorMsg(err))
        }
      })
      .finally(() => {
        if (alive) setTopoLoading(false)
      })
    return () => { alive = false }
  }, [projectId, revision, topoMode, topoDirection, topoScope, topoExcludeTypeOnly, topoExcludeEdges, topoOrder])

  const resolvedTopo = useMemo<TopoOrderResult | null>(() => {
    if (!topoMode) return null
    if (topoError !== null) return null
    const external = topoOrder !== undefined ? topoOrder : (fetchedTopo && fetchedTopo.items.length > 0 ? fetchedTopo : null)
    if (external) {
      const items = external.order === topoDirection ? external.items : [...external.items].reverse()
      return { ...external, order: topoDirection, items }
    }
    if (!laid) return null
    return deriveCanvasTopoOrder(laid.view.blocks, laid.view.links, topoDirection, {
      excludeTypeOnly: topoExcludeTypeOnly,
      excludeEdges: topoExcludeEdges
    })
  }, [topoMode, topoError, topoOrder, fetchedTopo, topoDirection, topoExcludeTypeOnly, topoExcludeEdges, laid])

  const topoItems = resolvedTopo?.items ?? []
  const safeTopoIndex = topoItems.length > 0 ? Math.min(topoStepIndex, topoItems.length - 1) : 0
  const activeTopoStep = topoMode && topoItems.length > 0 ? topoItems[safeTopoIndex] : null

  const openCurrentTopoStep = useCallback(
    (item: TopoOrderItem) => {
      if (item.file && onOpenCode) {
        onOpenCode(item.file, item.line ?? 1)
        return
      }
      if (item.id.startsWith('file:') && onOpenCode) {
        onOpenCode(item.id.slice('file:'.length), item.line ?? 1)
        return
      }
      if (item.file) {
        onOpenNode(`${item.file}#file`)
        return
      }
      onOpenNode(item.id)
    },
    [onOpenCode, onOpenNode]
  )

  const fileDiffMap = useMemo(() => buildFileDiffMap(changes), [changes])
  const diffSummary = useMemo(() => summarizeFileDiffMap(fileDiffMap), [fileDiffMap])

  // `laid` chỉ giữ dữ liệu; nhãn (kể cả phụ đề "N tệp") dựng ở đây để đổi ngôn ngữ là đổi ngay, không gọi lại engine.
  const graph = useMemo(() => {
    void locale
    if (!laid) return null
    const groups = laid.groups

    // Trong góc nhìn C4, ẩn khối gộp `group` (Khác) để chỉ chiếu các thành phần kiến trúc thật;
    // các góc nhìn khác giữ đầy đủ mọi khối (kể cả `ungroupedOverview`).
    const visibleBlocks = archLens === 'c4'
      ? laid.view.blocks.filter((b) => b.kind !== 'group')
      : laid.view.blocks
    const visibleBlockIds = new Set(visibleBlocks.map((b) => canonicalBlockId(b.id)))
    const ungroupedBlockSet = new Set(capabilityProjection?.ungroupedBlockIds ?? [])

    const swimlanePos: Record<string, Pt> = {}
    if (archLens === 'swimlane') {
      const lanes = new Map<string, ArchBlock[]>()
      for (const b of visibleBlocks) {
        const role = swimlaneRoleOf(b, resolvedPattern)
        const list = lanes.get(role) ?? []
        list.push(b)
        lanes.set(role, list)
      }
      let laneX = 0
      for (const role of SWIMLANE_ROLES) {
        const items = lanes.get(role)
        if (!items || items.length === 0) continue
        let laneWidth = BOX_W
        let cursorY = 0
        for (const b of items) {
          const dims = groups[b.id] ?? { width: BOX_W, height: BOX_H }
          swimlanePos[b.id] = { x: laneX, y: cursorY }
          laneWidth = Math.max(laneWidth, dims.width)
          cursorY += dims.height + 36
        }
        laneX += laneWidth + 72
      }
    }

    const matchedByLayer = activeLayer && resolvedPattern
      ? new Set(visibleBlocks.filter((b) => isBlockInLayer(b.id, activeLayer, resolvedPattern.layers)).map((b) => b.id))
      : null
    const matchedByCap = activeCapability ? new Set(activeCapability.blockIds) : null
    const matchedBlocks = matchedByLayer && matchedByCap
      ? new Set([...matchedByLayer].filter((id) => matchedByCap.has(id)))
      : (matchedByLayer ?? matchedByCap)

    const activeDelta = deltaMode ? delta : null
    const addedBlocks = new Set(activeDelta?.added_blocks.map((b) => b.id) ?? [])
    const changedBlocks = new Set(activeDelta?.changed_blocks.map((b) => b.id) ?? [])
    const addedLinks = new Map((activeDelta?.added_links ?? []).map((l) => [`${l.from}->${l.to}`, l]))
    const changedLinks = new Map((activeDelta?.changed_links ?? []).map((l) => [`${l.from}->${l.to}`, l]))

    const baseNodes: Node<DotData>[] = []
    const childNodes: Node<DotData>[] = []
    const childEdges: Edge[] = []
    const seenCanonicalIds = new Set<string>()

    for (const b of visibleBlocks) {
      const cid = canonicalBlockId(b.id)
      // Đảm bảo cùng 1 dịch vụ thuộc nhiều nhóm năng lực chỉ xuất hiện đúng 1 nút canonical trên canvas.
      if (seenCanonicalIds.has(cid)) continue
      seenCanonicalIds.add(cid)

      const cluster = groups[b.id]
      const childView = cluster?.view
      const isExpanded = Boolean(childView)
      const isMatch = matchedBlocks ? matchedBlocks.has(b.id) : false
      const isDimmed = matchedBlocks !== null && !isMatch
      const isAdded = addedBlocks.has(b.id)
      const isChanged = changedBlocks.has(b.id)
      const diffKind = !activeDelta && diffOverlayOn ? diffKindForBlockId(b.id, fileDiffMap) : null
      const isTopoStep = Boolean(
        activeTopoStep &&
        (activeTopoStep.id === b.id ||
          (activeTopoStep.file && (b.id === `file:${activeTopoStep.file}` || b.files?.includes(activeTopoStep.file))))
      )
      const deltaClass = isAdded ? 'arch-delta-added' : isChanged ? 'arch-delta-changed' : ''
      const diffClass = diffKind ? `arch-diff-${diffKind}` : ''
      const layerClass = matchedBlocks ? (isMatch ? 'arch-block-match' : 'arch-block-dimmed') : (isTopoStep ? 'arch-block-match' : '')
      const className = [layerClass, deltaClass, diffClass, isExpanded ? 'arch-container-expanded' : ''].filter(Boolean).join(' ') || undefined
      const layer = resolvedPattern?.layers.find(l => isBlockInLayer(b.id, l, resolvedPattern.layers))
      const color = isAdded
        ? 'var(--green)'
        : isChanged
          ? 'var(--amber)'
          : diffKind
            ? DIFF_BADGE_COLORS[diffKind]
            : isMatch && activeLayer ? layerColor(activeLayer.role) : layer ? layerColor(layer.role) : blockColor(b.kind)
      const sharedGroups = sharedCapabilityMap.get(cid)
      const capTag = archLens === 'capability'
        ? (sharedGroups && sharedGroups.length >= 2
            ? tr('{n} nhóm', { n: sharedGroups.length })
            : ungroupedBlockSet.has(cid)
              ? tr('chưa phân nhóm')
              : undefined)
        : archLens === 'c4'
          ? (b.kind === 'package' ? 'Container' : 'Component')
          : archLens === 'logic' && ungroupedBlockSet.has(cid) && b.kind !== 'community'
            ? tr('chưa phân nhóm')
            : undefined
      const tag = isAdded ? tr('mới') : isChanged ? tr('đổi') : diffKind ? vi.changes.tag[diffKind] : capTag

      const dims = cluster ?? { width: BOX_W, height: BOX_H }
      const isSelected = selectedBlockId ? cid === selectedBlockId : b.id === initialParent

      baseNodes.push({
        id: b.id,
        type: 'box',
        selected: isSelected,
        className,
        style: {
          ...(matchedBlocks ? { opacity: isDimmed ? 0.3 : 1 } : {}),
          ...(isExpanded ? { width: dims.width, height: dims.height } : {})
        },
        position: swimlanePos[b.id] ?? laid.pos[b.id] ?? { x: 0, y: 0 },
        initialWidth: dims.width,
        initialHeight: dims.height,
        data: {
          label: b.label,
          icon: BLOCK_ICONS[b.kind],
          sub: b.id === 'file:__(graphify-external)' ? tr('Ngoài dự án') : vi.arch.files(b.size),
          color,
          tag,
          strong: isSelected || isMatch || isTopoStep || isAdded || isChanged || diffKind === 'changed' || diffKind === 'gap',
          size: dims.width,
          width: dims.width,
          height: dims.height,
          expanded: isExpanded,
          expandLabel: isExpanded ? tr('Thu gọn khối {name}', { name: b.label }) : tr('Mở rộng khối {name} tại chỗ', { name: b.label }),
          onToggleExpand: b.drillable ? () => toggleExpandBlock(b) : undefined,
          dashed: b.kind === 'group'
        }
      })

      if (childView) {
        const origin = swimlanePos[b.id] ?? laid.pos[b.id] ?? { x: 0, y: 0 }
        childView.blocks.forEach((child) => {
          const point = cluster.pos[child.id]
          const childDiff = !activeDelta && diffOverlayOn ? diffKindForBlockId(child.id, fileDiffMap) : null
          childNodes.push({
            id: `${b.id}::child::${child.id}`,
            type: 'box',
            parentId: b.id,
            extent: 'parent',
            className: ['arch-expanded-child', childDiff ? `arch-diff-${childDiff}` : ''].filter(Boolean).join(' '),
            position: {
              x: CONTAINER_PAD_X + point.x,
              y: CONTAINER_HEADER_H + point.y
            },
            initialWidth: BOX_W,
            initialHeight: BOX_H,
            data: {
              label: child.label,
              icon: BLOCK_ICONS[child.kind],
              sub: vi.arch.files(child.size),
              color: childDiff ? DIFF_BADGE_COLORS[childDiff] : blockColor(child.kind),
              tag: childDiff ? vi.changes.tag[childDiff] : undefined,
              size: BOX_W,
              dashed: child.kind === 'group'
            }
          })
        })
        for (const cl of childView.links) {
          childEdges.push(
            dotEdge({
              id: `${b.id}::child-edge::${cl.from}->${cl.to}`,
              source: `${b.id}::child::${cl.from}`,
              target: `${b.id}::child::${cl.to}`,
              points: cluster.routes[`${cl.from}->${cl.to}`]?.map(p => ({
                x: origin.x + CONTAINER_PAD_X + p.x, y: origin.y + CONTAINER_HEADER_H + p.y
              })),
              label: String(cl.count)
            })
          )
        }
      }
    }

    const maxY = Math.max(0, ...baseNodes.map(n => n.position.y + (n.initialHeight ?? BOX_H)))
    const removedNodes: Node<DotData>[] = (activeDelta?.removed_blocks ?? [])
      .filter((b) => !visibleBlockIds.has(b.id))
      .map((b, idx) => ({
        id: b.id,
        type: 'box',
        selected: false,
        className: 'arch-delta-removed',
        position: { x: idx * (BOX_W + 32), y: maxY + 56 },
        initialWidth: BOX_W,
        initialHeight: BOX_H,
        data: {
          label: b.label,
          sub: vi.arch.files(b.size),
          color: 'var(--color-error-red)',
          tag: tr('đã xoá'),
          strong: false,
          size: BOX_W,
          dashed: true
        }
      }))

    const baseEdges = laid.view.links
      .filter((l) => visibleBlockIds.has(l.from) && visibleBlockIds.has(l.to))
      .map((l) => {
        const key = `${l.from}->${l.to}`
        const added = addedLinks.get(key)
        const changed = changedLinks.get(key)
        const isCycleOrRev = Boolean(added && (added.creates_cycle || added.is_reverse))
        const edgeLabel = added
          ? `${l.count}${added.creates_cycle ? ` · ${tr('vòng mới')}` : added.is_reverse ? ` · ${tr('ngược chiều')}` : ` · ${tr('mới')}`}`
          : changed
            ? `${l.count} (${changed.delta >= 0 ? '+' : ''}${changed.delta})`
            : String(l.count)
        const edge = dotEdge({
          id: key,
          source: l.from,
          target: l.to,
          label: edgeLabel,
          width: 1 + Math.min(1.5, Math.log2(l.count + 1) / 3),
          points: archLens === 'swimlane' ? undefined : laid.routes[key],
          ...(isCycleOrRev
            ? { color: 'var(--color-error-red)', markerColor: '#dc2626', strong: true }
            : added
              ? { color: 'var(--green)', markerColor: '#16a34a', strong: true }
              : changed
                ? { color: 'var(--amber)', markerColor: '#d97706', strong: true }
                : {})
        })
        const edgeDimmed = matchedBlocks !== null && (!matchedBlocks.has(l.from) || !matchedBlocks.has(l.to))
        const deltaEdgeClass = isCycleOrRev ? 'arch-delta-cycle' : added ? 'arch-delta-added' : changed ? 'arch-delta-changed' : ''
        const className = [edgeDimmed ? 'arch-edge-dimmed' : '', deltaEdgeClass].filter(Boolean).join(' ')
        return className ? { ...edge, className } : edge
      })

    const allNodeIds = new Set([...visibleBlockIds, ...removedNodes.map((n) => n.id)])
    const existingEdgeKeys = new Set(laid.view.links.map((l) => `${l.from}->${l.to}`))
    const removedEdges = (activeDelta?.removed_links ?? [])
      .filter((l) => allNodeIds.has(l.from) && allNodeIds.has(l.to) && !existingEdgeKeys.has(`${l.from}->${l.to}`))
      .map((l) => ({
        ...dotEdge({
          id: `removed:${l.from}->${l.to}`,
          source: l.from,
          target: l.to,
          label: `${l.count} · ${tr('đã xoá')}`,
          color: 'var(--color-error-red)',
          markerColor: '#dc2626',
          dashed: true
        }),
        className: 'arch-delta-removed'
      }))

    return {
      nodes: [...baseNodes, ...childNodes, ...removedNodes],
      edges: [...baseEdges, ...childEdges, ...removedEdges],
      visibleBlockIds
    }
  }, [laid, initialParent, locale, archLens, selectedBlockId, activeLayer, activeCapability, capabilityProjection, sharedCapabilityMap, resolvedPattern, deltaMode, delta, diffOverlayOn, fileDiffMap, toggleExpandBlock, activeTopoStep])

  const edges = useMemo(() => {
    if (!hovered) return graph?.edges
    return graph?.edges.map(edge => edge.source === hovered || edge.target === hovered
      ? { ...edge, className: `${edge.className ?? ''} arch-linked` }
      : edge)
  }, [graph, hovered])

  const missingSelection = Boolean(
    selectedBlockId &&
    laid &&
    graph &&
    !graph.visibleBlockIds.has(selectedBlockId)
  )

  const openEvidence = useCallback(
    (link: ArchLink) => {
      setEvidence({ link, items: [], loading: true, error: null })
      window.nexgraph.graph
        .archEvidence(projectId, link.from, link.to, EVIDENCE_LIMIT)
        .then((items) => setEvidence((cur) => (cur?.link === link ? { link, items, loading: false, error: null } : cur)))
        .catch((err: Error) => setEvidence((cur) => (cur?.link === link ? { link, items: [], loading: false, error: errorMsg(err) } : cur)))
    },
    [projectId]
  )

  useEffect(() => {
    void selectedBlockId
    void graph
    pendingSelectionSyncRef.current = undefined
  }, [selectedBlockId, graph])

  const handleSelectionChange = useCallback(({ nodes: selectedNodes }: { nodes: Node[] }) => {
    if (selectedNodes.length === 0) {
      pendingSelectionSyncRef.current = undefined
      return
    }
    if (selectedNodes.length !== 1) return
    const next = canonicalBlockId(selectedNodes[0].id)
    if (pendingSelectionSyncRef.current !== undefined) {
      if (next === pendingSelectionSyncRef.current) {
        pendingSelectionSyncRef.current = undefined
      }
      return
    }
    if (next !== selectedBlockIdRef.current) {
      setSelectedBlockId(next)
    }
  }, [])

  const onNodeClick = (event: MouseEvent, n: Node): void => {
    if (n.id.includes('::child::')) {
      const [parentId, childId] = n.id.split('::child::')
      const child = laid?.groups[parentId]?.view.blocks.find((x) => x.id === childId)
      if (!child) return
      const childCid = canonicalBlockId(child.id)
      if (childCid !== selectedBlockIdRef.current) {
        pendingSelectionSyncRef.current = childCid
      } else {
        pendingSelectionSyncRef.current = undefined
      }
      setSelectedBlockId(childCid)
      if (event.ctrlKey || event.metaKey || event.shiftKey) return
      if (child.kind === 'file') onOpenNode(`${child.id.slice('file:'.length)}#file`)
      else if (child.drillable) {
        pushCameraSnapshot({ selection: childCid })
        setRestoreViewport(null)
        setCrumbs((c) => [...c, { id: child.id, label: child.label }])
      }
      return
    }
    const b = laid?.view.blocks.find((x) => x.id === n.id)
    if (!b) return
    const cid = canonicalBlockId(b.id)
    if (cid !== selectedBlockIdRef.current) {
      pendingSelectionSyncRef.current = cid
    } else {
      pendingSelectionSyncRef.current = undefined
    }
    setSelectedBlockId(cid)
    if (event.ctrlKey || event.metaKey || event.shiftKey) return
    if (b.kind === 'file') onOpenNode(`${b.id.slice('file:'.length)}#file`)
    else if (b.drillable) {
      pushCameraSnapshot({ selection: cid })
      setRestoreViewport(null)
      setCrumbs((c) => [...c, { id: b.id, label: b.label }])
    }
  }
  const onEdgeClick = (_: unknown, e: Edge): void => {
    if (e.id.includes('::child-edge::')) {
      const [parentId, edgeKey] = e.id.split('::child-edge::')
      const link = laid?.groups[parentId]?.view.links.find((l) => `${l.from}->${l.to}` === edgeKey)
      if (link) openEvidence(link)
      return
    }
    const link = laid?.view.links.find((l) => `${l.from}->${l.to}` === e.id)
    if (link) openEvidence(link)
  }
  const labelOf = (id: string): string => {
    const direct = laid?.view.blocks.find((b: ArchBlock) => b.id === id)?.label
    if (direct) return direct
    for (const { view } of Object.values(laid?.groups ?? {})) {
      const found = view.blocks.find((b) => b.id === id)?.label
      if (found) return found
    }
    return id
  }

  const showRelations = panel ?? !narrow
  const links = (laid?.view.links ?? []).filter(l =>
    `${labelOf(l.from)} → ${labelOf(l.to)}`.toLowerCase().includes(query.trim().toLowerCase())
  )
  links.sort((a, b) => byName
    ? labelOf(a.from).localeCompare(labelOf(b.from)) || labelOf(a.to).localeCompare(labelOf(b.to))
    : b.count - a.count)
  const evidenceLinksCount = laid ? laid.view.links.filter((l) => l.count > 0).length : 0
  const totalLinksCount = laid ? laid.view.links.length : 0

  const ARCH_MODES: readonly ('blocks' | 'compare' | 'coupling' | 'rules')[] = ['blocks', 'compare', 'coupling', 'rules']
  const handleZoomIn = useCallback(() => { viewportApiRef.current?.zoomIn() }, [])
  const handleZoomOut = useCallback(() => { viewportApiRef.current?.zoomOut() }, [])
  const handleZoomReset = useCallback(() => { viewportApiRef.current?.zoomReset() }, [])
  const handleFitView = useCallback(() => { viewportApiRef.current?.fitView() }, [])

  useCommand('canvas.zoom_in', handleZoomIn, archMode === 'blocks' && Boolean(laid))
  useCommand('canvas.zoom_out', handleZoomOut, archMode === 'blocks' && Boolean(laid))
  useCommand('canvas.zoom_reset', handleZoomReset, archMode === 'blocks' && Boolean(laid))
  useCommand('canvas.fit_to_view', handleFitView, archMode === 'blocks' && Boolean(laid))

  const hasOpenInspector = archMode === 'blocks' && !evidence && (hyperedgesOn || topoMode || (showRelations && totalLinksCount > 0))
  useEscapeLayer(ESCAPE_PRIORITY.INSPECTOR, hasOpenInspector, () => {
    if (hyperedgesOn) {
      setHyperedgesOn(false)
      return
    }
    if (topoMode) {
      setTopoMode(false)
      return
    }
    setPanel(false)
  })

  useViewShortcuts(canvas, {
    scopeLabel: 'ArchitectureCanvas',
    onFullscreen: () => setMaximized((v) => !v),
    onZoomIn: archMode === 'blocks' ? handleZoomIn : undefined,
    onZoomOut: archMode === 'blocks' ? handleZoomOut : undefined,
    onZoomReset: archMode === 'blocks' ? handleZoomReset : undefined,
    onFit: archMode === 'blocks' ? handleFitView : undefined,
    onSubtabPrev: () => {
      const idx = ARCH_MODES.indexOf(archMode)
      setArchMode(ARCH_MODES[(idx - 1 + ARCH_MODES.length) % ARCH_MODES.length])
    },
    onSubtabNext: () => {
      const idx = ARCH_MODES.indexOf(archMode)
      setArchMode(ARCH_MODES[(idx + 1) % ARCH_MODES.length])
    },
    onSubtabIndex: (num) => {
      const next = ARCH_MODES[num - 1]
      if (next) setArchMode(next)
    },
    onToggleInspector: () => {
      if (archMode !== 'blocks' || totalLinksCount === 0) return
      const next = !evidence && !(showRelations && !hyperedgesOn)
      setPanel(next)
      setEvidence(null)
      if (next) {
        setHyperedgesOn(false)
        setTopoMode(false)
      }
    },
    onToggleDiffDiag: () => {
      if (archMode === 'blocks' && diffSummary.total > 0 && !deltaMode) setDiffOverlayOn((v) => !v)
    },
    onToggleAnomaly: () => {
      if (archMode === 'compare') setCompareViolationsSig((n) => n + 1)
    },
    onCameraBack: () => {
      if (cameraStack.length > 0) handleCameraBack()
      else if (crumbs.length > 1) setCrumbs((cs) => cs.slice(0, -1))
    },
    onResetView: () => {
      setCrumbs([{ id: null }])
      setCameraStack([])
      setRestoreViewport(null)
      setGroups({})
      setActiveLayerId(null)
      onLayerChange?.(null)
      setActiveCapId(null)
      viewportApiRef.current?.fitView()
    },
    onLocalSearch: () => {
      if (archMode !== 'blocks' || totalLinksCount === 0) return
      if (!showRelations || hyperedgesOn || evidence) {
        setPanel(true)
        setEvidence(null)
        setHyperedgesOn(false)
        setTopoMode(false)
        requestAnimationFrame(() => {
          relationsSearchRef.current?.focus()
          relationsSearchRef.current?.select()
        })
      } else {
        relationsSearchRef.current?.focus()
        relationsSearchRef.current?.select()
      }
    }
  })

  return (
    <div ref={canvas} tabIndex={-1} data-shortcut-scope="canvas" className="arch-canvas" data-maximized={maximized || undefined} aria-busy={loading && !error}>
      {/* Mọi thanh điều khiển nằm trong dòng chảy phía trên khung vẽ để không đè lên nhau hay lên sơ đồ. */}
      <div className="arch-top">
        <div className="arch-top-row">
          <div className="arch-mode-switch" role="group" aria-label={tr('Chế độ xem kiến trúc')}>
            <button
              type="button"
              className="arch-mode-btn"
              aria-pressed={archMode === 'blocks'}
              onClick={() => setArchMode('blocks')}
            >
              {tr('Sơ đồ khối')}
            </button>
            <button
              type="button"
              className="arch-mode-btn"
              aria-pressed={archMode === 'compare'}
              onClick={() => setArchMode('compare')}
            >
              {tr('So sánh mô hình')}
            </button>
            <button
              type="button"
              className="arch-mode-btn"
              aria-pressed={archMode === 'coupling'}
              onClick={() => setArchMode('coupling')}
            >
              {tr('Ma trận DSM')}
            </button>
            <button
              type="button"
              className="arch-mode-btn"
              aria-pressed={archMode === 'rules'}
              onClick={() => setArchMode('rules')}
            >
              {tr('Luật kiến trúc')}
            </button>
          </div>
          {archMode === 'blocks' && (
            <nav className="breadcrumb" aria-label={vi.arch.breadcrumb}>
              {crumbs.map((c, i) => {
                const last = i === crumbs.length - 1
                // Mốc gốc "Dự án" là mức trên cùng: đang ở gốc mà có handler thì mở danh sách dự án,
                // không có thì khoá (đừng để nút trông bấm được mà không làm gì).
                const openProjects = last && c.id === null ? onOpenProjects : undefined
                return (
                  <span key={`${c.id}-${i}`}>
                    {i > 0 && <span className="muted"> › </span>}
                    <button type="button" disabled={last && !openProjects}
                      onClick={() => { if (openProjects) openProjects(); else if (!last) setCrumbs((cs) => cs.slice(0, i + 1)) }}>{c.label ?? vi.arch.root}</button>
                  </span>
                )
              })}
            </nav>
          )}
          {archMode === 'blocks' && laid && (
            <div className="arch-tools">
              <label className="arch-filter">
                <span>{tr('Góc nhìn')}</span>
                <select
                  aria-label={tr('Chuyển góc nhìn kiến trúc')}
                  value={archLens}
                  onChange={(e) => handleLensChange(e.target.value as ArchLensMode)}
                >
                  <option value="folder">{tr('Thư mục')}</option>
                  <option value="logic">{tr('Logic')}</option>
                  <option value="capability">{tr('Năng lực')}</option>
                  <option value="swimlane">{tr('Làn ngang')}</option>
                  <option value="c4">C4</option>
                </select>
              </label>
              {cameraStack.length > 0 && (
                <button type="button" className="arch-tool-btn" onClick={handleCameraBack}>
                  {tr('Quay lại')}
                </button>
              )}
              {resolvedPattern && resolvedPattern.layers.length > 0 && laid.view.blocks.length > 0 && (
                <label className="arch-filter">
                  <span>{tr('Tầng')}</span>
                  <select aria-label={tr('Lọc theo tầng mô hình')} title={resolvedPattern.primary_name}
                    value={activeLayerId ?? ''} onChange={(e) => selectLayer(e.target.value || null)}>
                    <option value="">{tr('Tất cả')}</option>
                    {resolvedPattern.layers.map((layer) => (
                      <option key={layer.id} value={layer.id}>{`${layer.label} (${layer.files})`}</option>
                    ))}
                  </select>
                </label>
              )}
              {laid.view.blocks.length > 0 && (
                <CapabilityLens
                  capabilities={capabilities}
                  ungroupedGroup={ungroupedCapGroup}
                  activeId={activeCapId}
                  onSelect={setActiveCapId}
                />
              )}
              {totalLinksCount > 0 && (
                <button type="button" className="arch-tool-btn" aria-expanded={!!evidence || (showRelations && !hyperedgesOn)}
                  onClick={() => {
                    const next = !evidence && !(showRelations && !hyperedgesOn)
                    setPanel(next)
                    setEvidence(null)
                    if (next) {
                      setHyperedgesOn(false)
                      setTopoMode(false)
                    }
                  }}>
                  {tr('Quan hệ')} · {totalLinksCount}
                </button>
              )}
              <button
                type="button"
                className="arch-tool-btn"
                aria-pressed={topoMode}
                onClick={() => {
                  setTopoMode((v) => {
                    const next = !v
                    if (next) {
                      setPanel(false)
                      setEvidence(null)
                      setHyperedgesOn(false)
                    }
                    return next
                  })
                }}
              >
                {tr('Thứ tự đọc')}
              </button>
              <button
                type="button"
                className="arch-tool-btn"
                aria-pressed={hyperedgesOn}
                onClick={() => {
                  setHyperedgesOn((v) => {
                    const next = !v
                    if (next) {
                      setPanel(false)
                      setEvidence(null)
                      setTopoMode(false)
                    }
                    return next
                  })
                }}
              >
                {resolvedHyperedges.length > 0 ? tr('Siêu cạnh ({n})', { n: resolvedHyperedges.length }) : tr('Siêu cạnh')}
              </button>
              <button type="button" className="arch-tool-btn" aria-label={tr('Phóng to sơ đồ')} aria-pressed={maximized}
                title={maximized ? tr('Thu nhỏ sơ đồ') : tr('Phóng to sơ đồ')} onClick={() => setMaximized(!maximized)}>
                ⛶
              </button>
              {diffSummary.total > 0 && !deltaMode && (
                <button
                  type="button"
                  className="arch-tool-btn"
                  aria-pressed={diffOverlayOn}
                  title={tr('Phủ thay đổi ({n})', { n: diffSummary.total })}
                  onClick={() => setDiffOverlayOn((v) => !v)}
                >
                  {tr('Thay đổi ({n})', { n: diffSummary.total })}
                </button>
              )}
              <details className="arch-pop arch-more" ref={moreRef}>
                <summary className="arch-tool-btn">{tr('Thêm')}</summary>
                <div className="arch-pop-body">
                  <button type="button" className="arch-tool-btn" aria-pressed={deltaMode}
                    onClick={() => { setDeltaMode((v) => !v); if (moreRef.current) moreRef.current.open = false }}>
                    {tr('So với commit/nhánh gốc')}
                  </button>
                  <NarrativeCard
                    projectId={projectId}
                    target="arch_labels"
                    title={tr('Nhãn khối AI')}
                    triggerLabel={tr('Tạo nhãn khối bằng AI')}
                    onOpenNode={onOpenNode}
                    onOpenCode={onOpenCode}
                    compact
                  />
                </div>
              </details>
            </div>
          )}
        </div>
        {archMode === 'blocks' && topoMode && (
          <div className="arch-delta-bar arch-topo-bar" role="region" aria-label={tr('Thứ tự đọc theo phụ thuộc')}>
            <div className="arch-mode-switch" role="group" aria-label={tr('Chiều thứ tự đọc')}>
              <button
                type="button"
                className="arch-mode-btn"
                aria-pressed={topoDirection === 'execution'}
                onClick={() => { setTopoDirection('execution'); setTopoStepIndex(0) }}
              >
                {tr('Thực thi (Entry → Lá)')}
              </button>
              <button
                type="button"
                className="arch-mode-btn"
                aria-pressed={topoDirection === 'build'}
                onClick={() => { setTopoDirection('build'); setTopoStepIndex(0) }}
              >
                {tr('Xây dựng (Nền → Trên)')}
              </button>
            </div>
            <label className="arch-filter">
              <span>{tr('Phạm vi')}</span>
              <select
                aria-label={tr('Phạm vi thứ tự đọc')}
                value={topoScope}
                onChange={(e) => { setTopoScope(e.target.value as TopoOrderScope); setTopoStepIndex(0) }}
              >
                <option value="file">{tr('Tệp')}</option>
                <option value="module">{tr('Module')}</option>
                <option value="symbol">{tr('Ký hiệu')}</option>
              </select>
            </label>
            <label className="arch-topo-exclude">
              <input
                type="checkbox"
                checked={topoExcludeTypeOnly}
                onChange={(e) => { setTopoExcludeTypeOnly(e.target.checked); setTopoStepIndex(0) }}
              />
              <span>{tr('Ẩn cạnh import type (mô phỏng)')}</span>
            </label>
            {topoLoading && <span className="muted">{tr('Đang tính thứ tự đọc…')}</span>}
            {topoError && <span role="alert" className="error">{msgText(topoError)}</span>}
            {activeTopoStep && (
              <>
                <button
                  type="button"
                  className="arch-tool-btn"
                  disabled={safeTopoIndex <= 0}
                  onClick={() => setTopoStepIndex((i) => Math.max(0, i - 1))}
                >
                  {tr('Bước trước')}
                </button>
                <span className="arch-delta-pill">
                  {tr('Bước {i}/{n}', { i: safeTopoIndex + 1, n: topoItems.length })}: <strong>{activeTopoStep.label}</strong>
                  {' · '}
                  {tr('Lớp {d}', { d: activeTopoStep.depth })}
                </span>
                {activeTopoStep.in_cycle && (
                  <span className="arch-delta-pill is-cycle">{tr('Trong vòng phụ thuộc')}</span>
                )}
                <button
                  type="button"
                  className="arch-tool-btn"
                  disabled={safeTopoIndex >= topoItems.length - 1}
                  onClick={() => setTopoStepIndex((i) => Math.min(topoItems.length - 1, i + 1))}
                >
                  {tr('Bước tiếp')}
                </button>
                <button
                  type="button"
                  className="arch-tool-btn"
                  onClick={() => openCurrentTopoStep(activeTopoStep)}
                >
                  {tr('Mở mã bước hiện tại')}
                </button>
                <span className="arch-topo-sequence muted small" aria-label={tr('Danh sách thứ tự đọc')}>
                  {topoItems.map((it) => it.label).join(' → ')}
                </span>
              </>
            )}
            {!topoLoading && !topoError && topoItems.length === 0 && (
              <span className="muted">{tr('Chưa có bước để đọc.')}</span>
            )}
          </div>
        )}
        {archMode === 'blocks' && deltaMode && (
          <div className="arch-delta-bar" role="region" aria-label={tr('Khác biệt kiến trúc')}>
            {laid?.view.snapshots && laid.view.snapshots.length > 0 && (
              <select aria-label={tr('Mốc so sánh kiến trúc')} value={deltaBase} onChange={(e) => setDeltaBase(e.target.value)}>
                <option value="">{tr('Mốc gần nhất (tự động)')}</option>
                {laid.view.snapshots.map((snap) => (
                  <option key={snap.id} value={snap.commit_sha}>{snap.commit_sha.slice(0, 7)}</option>
                ))}
              </select>
            )}
            <button type="button" className="arch-tool-btn" onClick={() => setDeltaMode(false)}>{tr('Đóng so sánh')}</button>
            {deltaLoading && <span className="muted">{tr('Đang so sánh kiến trúc…')}</span>}
            {deltaError && <span role="alert" className="error">{msgText(deltaError)}</span>}
            {delta && !deltaLoading && (
              <>
                {delta.base_commit && <span className="mono muted">{delta.base_commit.slice(0, 7)} → {delta.head_commit?.slice(0, 7) ?? 'HEAD'}</span>}
                <span className="arch-delta-pill is-added">+{delta.summary.added_blocks} {tr('khối')} · +{delta.summary.added_links} {tr('cạnh')}</span>
                <span className="arch-delta-pill is-removed">-{delta.summary.removed_blocks} {tr('khối')} · -{delta.summary.removed_links} {tr('cạnh')}</span>
                <span className="arch-delta-pill is-changed">~{delta.summary.changed_blocks} {tr('khối')} · ~{delta.summary.changed_links} {tr('cạnh')}</span>
                {delta.new_cycle_link && <span className="arch-delta-pill is-cycle">{tr('Phát sinh vòng phụ thuộc mới')}</span>}
                {delta.summary.new_reverse_links > 0 && (
                  <span className="arch-delta-pill is-cycle">{tr('{n} cạnh ngược chiều mới', { n: delta.summary.new_reverse_links })}</span>
                )}
              </>
            )}
          </div>
        )}
      </div>
      {archMode === 'compare' ? (
        <div className="arch-compare-host">
          <PatternCompareView
            projectId={projectId}
            projectName={projectName}
            revision={revision}
            toggleViolationsSignal={compareViolationsSig}
            onOpenCode={(file, line) => onOpenCode?.(file, line ?? 1)}
            onOpenTab={onOpenTab}
            onLayerSelect={(layerId) => selectLayer(layerId)}
            onAskNex={onAskNex}
            onAskDraw={onAskDraw}
            onPinReport={onPinReport}
            onExport={onExportCompare}
            onCrossLink={onCrossLink}
            onReindex={onReindex}
          />
        </div>
      ) : archMode === 'coupling' ? (
        <div className="arch-stage">
          <CouplingDsmMatrix
            projectId={projectId}
            blocks={laid?.view.blocks ?? []}
            links={laid?.view.links ?? []}
            parent={current ?? undefined}
            report={couplingReport}
            onSelectCell={(cell) =>
              openEvidence({
                from: cell.from,
                to: cell.to,
                count: cell.edge_count,
                types: cell.types
              })
            }
            onSelectModule={(moduleId) => {
              const cid = canonicalBlockId(moduleId)
              if (cid !== selectedBlockIdRef.current) {
                pendingSelectionSyncRef.current = cid
              } else {
                pendingSelectionSyncRef.current = undefined
              }
              setSelectedBlockId(cid)
              setEvidence(null)
              setArchMode('blocks')
            }}
          />
          {evidence && (
            <EvidencePopover
              title={`${labelOf(evidence.link.from)} → ${labelOf(evidence.link.to)}`}
              items={evidence.items}
              loading={evidence.loading}
              error={evidence.error}
              onOpenNode={onOpenNode}
              onOpenCode={onOpenCode}
              onClose={() => setEvidence(null)}
            />
          )}
        </div>
      ) : archMode === 'rules' ? (
        <div className="arch-compare-host">
          <ArchRulesPanel
            projectId={projectId}
            revision={revision}
            blocks={laid?.view.blocks ?? []}
            links={laid?.view.links ?? []}
            pattern={resolvedPattern}
            onOpenNode={onOpenNode}
            onOpenCode={onOpenCode}
            onOpenTab={onOpenTab}
            onOpenDiagnostics={onOpenDiagnostics}
            initialRuleSet={archRuleSet}
            initialResult={archRulesResult}
          />
        </div>
      ) : (
      <div className="arch-stage">
        <div className="arch-drawing">
          <div className="legend muted">
            {!deltaMode && diffOverlayOn && diffSummary.total > 0 && (
              <div className="diff-overlay-legend" role="status" aria-label={tr('Chú giải lớp phủ thay đổi')}>
                {diffSummary.changed > 0 && <span className="diff-pill is-changed">{tr('Đổi')}: {diffSummary.changed}</span>}
                {diffSummary.impacted > 0 && <span className="diff-pill is-impacted">{tr('Ảnh hưởng')}: {diffSummary.impacted}</span>}
                {diffSummary.test > 0 && <span className="diff-pill is-test">{tr('Test')}: {diffSummary.test}</span>}
                {diffSummary.gap > 0 && <span className="diff-pill is-gap">{tr('Thiếu test')}: {diffSummary.gap}</span>}
              </div>
            )}
            <details className="arch-pop arch-help" ref={helpRef}>
              <summary className="arch-tool-btn" aria-label={tr('Chú giải')} title={tr('Chú giải')}>?</summary>
              <div className="arch-pop-body">
                <span>{vi.arch.legendArrow}</span>
                <span>{vi.arch.legendCount}</span>
                {totalLinksCount > 0 && (
                  <span className="arch-evidence-ratio">
                    {tr('Kết nối — {x}/{y} có bằng chứng', { x: evidenceLinksCount, y: totalLinksCount })}
                  </span>
                )}
              </div>
            </details>
          </div>
          {missingSelection && selectedBlockId && (
            <div className="arch-delta-bar" role="status" aria-live="polite">
              <span>
                {tr('Không tìm thấy đối tượng "{id}" trong góc nhìn {lens}.', {
                  id: labelOf(selectedBlockId),
                  lens: archLens
                })}
              </span>
              {cameraStack.length > 0 && (
                <button type="button" className="arch-tool-btn" onClick={handleCameraBack}>
                  {tr('Quay lại vị trí trước')}
                </button>
              )}
            </div>
          )}
          {error && <CanvasState kind="error" message={msgText(error)} onRetry={() => setRetry((n) => n + 1)} />}
          {!laid && !error && <CanvasState kind="loading" message={tr('Đang tải kiến trúc…')} />}
          {laid?.view.blocks.length === 0 && !error && <CanvasState kind="empty" message={vi.arch.empty} />}
          {laid && laid.view.blocks.length > 0 && graph && (
            <ReactFlow
              className={deltaMode ? 'dot-graph show-edge-labels' : 'dot-graph'}
              colorMode={theme}
              nodes={graph.nodes}
              edges={edges}
              onNodeMouseEnter={(_, node) => setHovered(node.id)}
              onNodeMouseLeave={() => setHovered(null)}
              nodeTypes={dotNodeTypes}
              edgeTypes={dotEdgeTypes}
              minZoom={0.2}
              onNodeClick={onNodeClick}
              onEdgeClick={onEdgeClick}
              onSelectionChange={handleSelectionChange}
              nodesDraggable={false}
              proOptions={{ hideAttribution: true }}
            >
              <Background />
              <Controls showInteractive={false} aria-label={tr('Điều khiển sơ đồ')} />
              <ZoomLevel />
              <ArchViewportBridge onReady={handleViewportReady} restoreViewport={restoreViewport} />
              <AutoFit
                padding={0.12}
                refit="until-user-moves"
                resetKey={restoreViewport ? `restore:${restoreViewport.seq}` : `${current ?? 'root'}:${archLens}:${Object.keys(laid.groups).sort().join(',')}`}
                initialViewport={restoreViewport}
              />
            </ReactFlow>
          )}
        </div>
        {!evidence && showRelations && !hyperedgesOn && totalLinksCount > 0 && (
          <aside className="arch-relations">
            <div className="arch-search">
              <input ref={relationsSearchRef} type="search" aria-label={tr('Tìm quan hệ')} placeholder={tr('Tìm quan hệ')} value={query} onChange={e => setQuery(e.target.value)} />
              <button type="button" className="arch-tool-btn" aria-label={tr('Sắp xếp theo tên')} aria-pressed={byName}
                onClick={() => setByName(!byName)}>{byName ? 'A–Z' : '9–1'}</button>
            </div>
            {links.length === 0 && <p className="muted">{tr('Không có kết quả')}</p>}
            <ul className="relations" aria-label={vi.arch.relations}>
              {links.map((l) => (
                <li key={`${l.from}->${l.to}`}>
                  <button type="button" onClick={() => openEvidence(l)}>
                    {`${labelOf(l.from)} → ${labelOf(l.to)}`} <b>{l.count}</b>
                  </button>
                </li>
              ))}
            </ul>
          </aside>
        )}
        {hyperedgesOn && !evidence && (
          <aside
            className="arch-relations"
            role="region"
            aria-label={tr('Lớp siêu cạnh')}
            style={{ padding: '10px 12px', gap: 8, overflow: 'auto' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
              <strong>{tr('Vùng bao siêu cạnh ({n})', { n: resolvedHyperedges.length })}</strong>
              <button type="button" className="arch-tool-btn" aria-label={tr('Đóng lớp siêu cạnh')} onClick={() => setHyperedgesOn(false)}>
                ×
              </button>
            </div>
            {hyperedgeLoading && <p className="muted small" style={{ margin: 0 }}>{tr('Đang tải siêu cạnh…')}</p>}
            {hyperedgeError && <p role="alert" className="error small" style={{ margin: 0 }}>{msgText(hyperedgeError)}</p>}
            {!hyperedgeLoading && !hyperedgeError && fetchedHyperedges?.cancelled && (
              <p role="status" className="muted small" style={{ margin: 0 }}>
                {tr('Yêu cầu tải siêu cạnh đã bị huỷ.')}
              </p>
            )}
            {!hyperedgeLoading && !hyperedgeError && !fetchedHyperedges?.cancelled && resolvedHyperedges.length === 0 ? (
              <p className="muted small" style={{ margin: 0 }}>
                {tr('Chưa có siêu cạnh nào trong phạm vi kiến trúc hiện tại.')}
              </p>
            ) : resolvedHyperedges.length > 0 ? (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 8 }}>
                {resolvedHyperedges.map((he) => {
                  const members = he.members && he.members.length > 0
                    ? he.members
                    : he.nodes.map((nid) => ({ node_id: nid, vai_tro: null, label: nid }))
                  const nguon = he.nguon || he.origin || 'extracted'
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
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                        <strong>{he.label}</strong>
                        <span className="small muted">{he.inferred ? tr('Suy luận') : tr('Trích xuất')} · {nguon}</span>
                      </div>
                      <div className="small muted">
                        {tr('Quan hệ: {rel} · {mode}', {
                          rel: he.relation,
                          mode: members.length < 3 ? tr('Bảng nhóm nhỏ (<3 nút)') : tr('Vùng bao đa giác')
                        })}
                      </div>
                      {he.shared_with_hyperedges && he.shared_with_hyperedges.length > 0 && (
                        <div className="small muted">{tr('Giao với: {list}', { list: he.shared_with_hyperedges.join(', ') })}</div>
                      )}
                      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 3 }}>
                        {members.map((m) => (
                          <li key={`${he.id}:${m.node_id}`} style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                            <button type="button" className="link small" onClick={() => onOpenNode(m.node_id)}>
                              {m.label ?? m.node_id}
                            </button>
                            <span className="small muted">
                              {m.vai_tro ? `${tr('Vai trò')}: ${m.vai_tro}` : tr('Chưa gán vai trò')} · {nguon}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </aside>
        )}
        {evidence && (
          <EvidencePopover
            title={`${labelOf(evidence.link.from)} → ${labelOf(evidence.link.to)}`}
            items={evidence.items}
            loading={evidence.loading}
            error={evidence.error}
            onOpenNode={onOpenNode}
            onOpenCode={onOpenCode}
            onClose={() => setEvidence(null)}
          />
        )}
      </div>
      )}
    </div>
  )
}
