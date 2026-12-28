import { Background, Controls, MarkerType, ReactFlow, useReactFlow, type Edge, type Node, type Viewport } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type Dispatch, type KeyboardEvent, type MouseEvent, type SetStateAction } from 'react'
import type {
  FlowCodeOrderCallSite,
  FocusBackEntry,
  FocusSelectionState,
  GraphEdge,
  GraphNode,
  Neighborhood,
  NodeExplain,
  NodeKind
} from '@nexgraph/contracts/graph-types'
import { escapeDisplayIdentifier, formatSnippetWithPathAnchor } from '@nexgraph/contracts/text-sanitize'
import { layoutDiagram } from '../architecture/layout/elkLayoutService'
import { tr, vi } from '../../i18n/strings'
import { useTheme } from '../../shared/lib/useTheme'
import { useLocale } from '../../shared/lib/locale'
import { AutoFit } from '../../shared/ui/AutoFit'
import { CanvasState } from '../../shared/ui/CanvasState'
import { BOX_H, BOX_W, dotEdge, dotEdgeTypes, dotNodeTypes, dotSize, radialLayout, type DotData } from '../../shared/ui/dotGraph'
import { HIGHLIGHT_COLORS, kindLabel, kindStyle, type HighlightKind } from './kindStyle'
import { CodeCardBoard, FocusPinnedCodeCard, type FocusCallSiteItem } from './CodeCardNode'
import { EdgeEvidenceDrawer, type GraphEdgeWithEvidence } from './NodeInspector'
import { isVirtualSource } from './virtualSource'
import { useCommand } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { msgText, type Message } from '../../shared/lib/messages'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import './graph-layout.css'

const LIMIT = 2000 // không bao giờ vẽ quá ~2.000 nút (spec §5.9)
const FOCUS_COL_PAGE_SIZE = 8
const INCOMING_COLOR = '#06b6d4'
const OUTGOING_COLOR = '#a855f7'

export type { FocusBackEntry, FocusSelectionState }

type ConfidenceLevel = GraphEdge['confidence']
const CONFIDENCE_LEVELS: readonly ConfidenceLevel[] = ['EXTRACTED', 'INFERRED', 'AMBIGUOUS']

type NodeWithCommunity = GraphNode & {
  community?: number | null
  community_id?: number | null
  community_label?: string | null
}

const nodeCommunityId = (n: GraphNode): number | null => {
  const ext = n as NodeWithCommunity
  if (typeof ext.community_id === 'number') return ext.community_id
  if (typeof ext.community === 'number') return ext.community
  return null
}

const nodeCommunityLabel = (n: GraphNode): string | null => {
  const ext = n as NodeWithCommunity
  return typeof ext.community_label === 'string' && ext.community_label.trim() ? ext.community_label : null
}

export interface OverlayPageData {
  pageIndex: number
  nodes: GraphNode[]
  edges: GraphEdge[]
  note: string | null
}

export interface GraphOverlayPayload {
  nodes: GraphNode[]
  edges: GraphEdge[]
  pages?: OverlayPageData[]
  pageIndex?: number
  totalIds?: number
}

export interface GraphViewportHandle {
  getViewport: () => Viewport
  zoomIn?: () => void
  zoomOut?: () => void
  zoomReset?: () => void
  fitView?: () => void
}

export interface GraphCameraSnapshot {
  seq: number
  center: string
  viewport: Viewport
  zoom: number
  focusMode: boolean
  focusOverrideId: string | null
  isolatedNodeId: string | null
  selection: string | null
  filters: {
    kinds: string[]
    edgeTypes: string[]
    confidence: ConfidenceLevel[]
    community: number | null
  }
  edgeSetHash: string
}

export function computeGraphEdgeSetHash(
  edges: readonly { id: number; source: string; target: string; type: string }[]
): string {
  return edges
    .map((e) => `${e.source}->${e.target}:${e.type}:${e.id}`)
    .sort()
    .join('|')
}

interface Props {
  projectId: string
  revision?: number
  startNodeId: string
  /** Khi đổi sang một id khác null thì chuyển tâm sang nút đó (dùng khi mở kết quả tìm kiếm). */
  focusNodeId?: string | null
  onSelect?: (node: GraphNode) => void
  /** G008 (J01): gửi danh sách nút đang đa chọn để mở khung soạn Nex với thẻ `kind: 'view'`. */
  onAskSelection?: (nodes: GraphNode[]) => void
  /** Nút cần tô theo vùng ảnh hưởng (id -> loại); vắng mặt thì giao diện như cũ. */
  highlights?: Record<string, HighlightKind>
  /** Chuột phải trên nút (toạ độ màn hình). */
  onNodeContextMenu?: (node: GraphNode, x: number, y: number) => void
  /** Vùng con cần vẽ thay cho láng giềng (đường đi, kết quả Hỏi graph); cạnh được tô nổi. */
  overlay?: GraphOverlayPayload | null
  onOverlayPageChange?: (pageIndex: number) => void
  onViewportReady?: (api: GraphViewportHandle | null) => void
  restoreViewport?: (Viewport & { seq: number }) | null
  onClearOverlay?: () => void
  onBackToRoot?: () => void
  onPaneClick?: () => void
  onOpenCode?: (file: string, line: number, lineEnd?: number, column?: number) => void
  /** Trả danh sách cạnh vừa nạp để NodeInspector hiển thị độ tin cậy từng cạnh. */
  onEdgesLoaded?: (edges: GraphEdge[]) => void
  hideBackToRoot?: boolean
  /** Vùng trống bên phải cần chừa lại cho drawer chi tiết nút (GUI-03). */
  insetRight?: number
  /** Trạng thái chế độ Tập trung 3 cột có thể nâng lên cấp workspace để giữ qua chuyển tab Monaco (`C01`). */
  focusMode?: boolean
  onFocusModeChange?: Dispatch<SetStateAction<boolean>>
  focusBackStack?: FocusBackEntry[]
  onFocusBackStackChange?: Dispatch<SetStateAction<FocusBackEntry[]>>
  focusSelection?: FocusSelectionState | null
  onFocusSelectionChange?: Dispatch<SetStateAction<FocusSelectionState | null>>
}

const isHttpEdgeType = (type: string): boolean => type === 'HTTP_CALLS' || type === 'HANDLES'

const formatEdgeLabel = (type: string, ai: boolean): string => {
  const base = type === 'HTTP_CALLS' ? 'HTTP · CALLS' : type === 'HANDLES' ? 'HTTP · HANDLES' : type
  return ai ? `${base} · AI` : base
}

const toFlowEdges = (edges: GraphEdge[], strong: boolean, routes: Record<string, { x: number; y: number }[]> = {}): Edge[] =>
  edges.map((e) => {
    // Cạnh do AI suy luận (W9): nét đứt màu khác và nhãn "AI" để không lẫn với cạnh có bằng chứng.
    const ai = e.origin === 'llm'
    const http = isHttpEdgeType(e.type)
    const edge = dotEdge({
      id: String(e.id),
      source: e.source,
      target: e.target,
      label: formatEdgeLabel(e.type, ai),
      strong,
      points: routes[String(e.id)],
      ...(http ? { color: 'var(--teal)', markerColor: '#0e9f9f', width: strong ? 2.4 : 1.8 } : {})
    })
    const classes = [ai ? 'ai-inferred' : '', http ? 'http-edge' : ''].filter(Boolean).join(' ')
    return classes ? { ...edge, className: classes } : edge
  })

/** Cỡ từng nút theo số cạnh của nó trong vùng đang vẽ. */
function sizes(nodes: GraphNode[], edges: GraphEdge[]): Record<string, number> {
  const degree: Record<string, number> = {}
  for (const e of edges) {
    degree[e.source] = (degree[e.source] ?? 0) + 1
    degree[e.target] = (degree[e.target] ?? 0) + 1
  }
  const max = Math.max(1, ...Object.values(degree))
  return Object.fromEntries(nodes.map((n) => [n.id, dotSize((degree[n.id] ?? 0) / max)]))
}

interface View {
  boxes: boolean
  pos: Record<string, { x: number; y: number }>
  size: Record<string, number>
  edges: Edge[]
  rawEdges: GraphEdgeWithEvidence[]
  raw: Map<string, GraphNode>
  truncated: boolean
  total?: number | null
}

/** Tâm thay thế khi không có nút gốc: nút có bậc cao nhất trong báo cáo, bỏ qua nút khái niệm (thư viện ngoài) nếu có nút mã. */
export async function fallbackRoot(projectId: string): Promise<string | null> {
  try {
    const gods = (await window.nexgraph.graph.report(projectId)).god_nodes ?? []
    return (gods.find((g) => g.node.kind !== 'concept') ?? gods[0])?.node.id ?? null
  } catch {
    return null // không có báo cáo: giữ lỗi gốc cho người dùng thấy
  }
}

function GraphViewportBridge({
  onViewportReady,
  restoreViewport
}: {
  onViewportReady?: (api: GraphViewportHandle | null) => void
  restoreViewport?: (Viewport & { seq: number }) | null
}) {
  const { getViewport, setViewport, zoomIn, zoomOut, zoomTo, fitView } = useReactFlow()
  useEffect(() => {
    onViewportReady?.({
      getViewport,
      zoomIn: () => { void zoomIn({ duration: 120 }) },
      zoomOut: () => { void zoomOut({ duration: 120 }) },
      zoomReset: () => { void zoomTo(1, { duration: 120 }) },
      fitView: () => { void fitView({ padding: 0.14, duration: 120 }) }
    })
    return () => onViewportReady?.(null)
  }, [getViewport, zoomIn, zoomOut, zoomTo, fitView, onViewportReady])
  useEffect(() => {
    if (!restoreViewport) return
    void setViewport({ x: restoreViewport.x, y: restoreViewport.y, zoom: restoreViewport.zoom })
  }, [restoreViewport, setViewport])
  return null
}

export function GraphCanvas({
  projectId,
  revision = 0,
  startNodeId,
  focusNodeId,
  onSelect,
  onAskSelection,
  highlights,
  onNodeContextMenu,
  overlay,
  onOverlayPageChange,
  onViewportReady,
  restoreViewport,
  onClearOverlay,
  onBackToRoot,
  onPaneClick,
  onOpenCode,
  onEdgesLoaded,
  hideBackToRoot,
  insetRight = 0,
  focusMode: controlledFocusMode,
  onFocusModeChange,
  focusBackStack: controlledFocusBackStack,
  onFocusBackStackChange,
  focusSelection: controlledFocusSelection,
  onFocusSelectionChange
}: Props) {
  const theme = useTheme()
  const locale = useLocale()
  const [center, setCenter] = useState(focusNodeId ?? startNodeId)
  const [view, setView] = useState<View | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Message | null>(null)
  const [retry, setRetry] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<string | null>(null) // nút đang rê chuột: làm nổi chiều vào (cyan) & chiều ra (tím)
  const [internalFocusMode, setInternalFocusMode] = useState(false) // chế độ Tập trung 3 cột [Gọi tới] | [Mã đang chọn] | [Được gọi]
  const [focusOverrideId, setFocusOverrideId] = useState<string | null>(null)
  const [internalFocusBackStack, setInternalFocusBackStack] = useState<FocusBackEntry[]>([])
  const [internalFocusSelection, setInternalFocusSelection] = useState<FocusSelectionState | null>(null)
  const focusMode = controlledFocusMode !== undefined ? controlledFocusMode : internalFocusMode
  const focusBackStack = controlledFocusBackStack !== undefined ? controlledFocusBackStack : internalFocusBackStack
  const focusSelection = controlledFocusSelection !== undefined ? controlledFocusSelection : internalFocusSelection

  const setFocusMode = useCallback<Dispatch<SetStateAction<boolean>>>(
    (next) => {
      if (controlledFocusMode === undefined) setInternalFocusMode(next)
      onFocusModeChange?.(next)
    },
    [controlledFocusMode, onFocusModeChange]
  )
  const setFocusBackStack = useCallback<Dispatch<SetStateAction<FocusBackEntry[]>>>(
    (next) => {
      if (controlledFocusBackStack === undefined) setInternalFocusBackStack(next)
      onFocusBackStackChange?.(next)
    },
    [controlledFocusBackStack, onFocusBackStackChange]
  )
  const setFocusSelection = useCallback<Dispatch<SetStateAction<FocusSelectionState | null>>>(
    (next) => {
      if (controlledFocusSelection === undefined) setInternalFocusSelection(next)
      onFocusSelectionChange?.(next)
    },
    [controlledFocusSelection, onFocusSelectionChange]
  )

  const [callerLimit, setCallerLimit] = useState(FOCUS_COL_PAGE_SIZE)
  const [calleeLimit, setCalleeLimit] = useState(FOCUS_COL_PAGE_SIZE)
  const [focusExplain, setFocusExplain] = useState<NodeExplain | null>(null)
  const [focusExplainError, setFocusExplainError] = useState<Message | null>(null)
  const [focusExplainLimit, setFocusExplainLimit] = useState<number | null>(null)
  const [focusNavError, setFocusNavError] = useState<Message | null>(null)
  const [focusFlowSites, setFocusFlowSites] = useState<FlowCodeOrderCallSite[]>([])
  const [focusCode, setFocusCode] = useState<{ text: string | null; start: number; loading: boolean; error: Message | null; warning: string | null }>({
    text: null,
    start: 1,
    loading: false,
    error: null,
    warning: null
  })
  const [selectedEdge, setSelectedEdge] = useState<{
    edge: GraphEdgeWithEvidence
    sourceNode?: GraphNode | null
    targetNode?: GraphNode | null
  } | null>(null)
  const [codeCardsMode, setCodeCardsMode] = useState(false)
  const [kindFilter, setKindFilter] = useState<Set<string>>(() => new Set())
  const [edgeTypeFilter, setEdgeTypeFilter] = useState<Set<string>>(() => new Set())
  const [confidenceFilter, setConfidenceFilter] = useState<Set<ConfidenceLevel>>(() => new Set())
  const [communityFilter, setCommunityFilter] = useState<number | null>(null)
  const [multiSelectMode, setMultiSelectMode] = useState(false)
  const [multiSelectedIds, setMultiSelectedIds] = useState<string[]>([])
  const [localOverlayPage, setLocalOverlayPage] = useState(0)
  const [focusCopied, setFocusCopied] = useState(false)
  const [isolatedNodeId, setIsolatedNodeId] = useState<string | null>(null)
  const [listMode, setListMode] = useState(false)
  const [maximized, setMaximized] = useState(false)
  const [cameraStack, setCameraStack] = useState<GraphCameraSnapshot[]>([])
  const [internalRestoreViewport, setInternalRestoreViewport] = useState<(Viewport & { seq: number }) | null>(null)
  const restoreSeqRef = useRef(0)
  const pendingSelectIdRef = useRef<string | null>(null)
  const internalViewportRef = useRef<GraphViewportHandle | null>(null)
  const listRowRefs = useRef<(HTMLButtonElement | null)[]>([])
  const handleInternalViewportReady = useCallback(
    (api: GraphViewportHandle | null) => {
      internalViewportRef.current = api
      onViewportReady?.(api)
    },
    [onViewportReady]
  )
  const focusNodeRef = useRef(focusNodeId)
  focusNodeRef.current = focusNodeId
  const onEdgesLoadedRef = useRef(onEdgesLoaded)
  onEdgesLoadedRef.current = onEdgesLoaded
  const onSelectRef = useRef(onSelect)
  onSelectRef.current = onSelect
  const focusCodeReqRef = useRef(0)
  const focusExplainReqRef = useRef(0)
  const focusNodeReqRef = useRef(0)
  const focusFlowSitesReqRef = useRef(0)
  const focusCopyTimerRef = useRef<number | null>(null)
  const mountedRef = useRef(true)
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const prevScopeRef = useRef<{ projectId: string; startNodeId: string }>({ projectId, startNodeId })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      focusNodeReqRef.current += 1
      focusFlowSitesReqRef.current += 1
      if (focusCopyTimerRef.current !== null) {
        window.clearTimeout(focusCopyTimerRef.current)
        focusCopyTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    const prev = prevScopeRef.current
    const scopeChanged = prev.projectId !== projectId || prev.startNodeId !== startNodeId
    prevScopeRef.current = { projectId, startNodeId }
    focusNodeReqRef.current += 1
    setFocusNavError(null)
    if (!scopeChanged) return
    setCenter(focusNodeRef.current ?? startNodeId)
    setView(null)
    setLoading(true)
    setFocusMode(false)
    setFocusOverrideId(null)
    setFocusBackStack([])
    setFocusSelection(null)
    setSelectedEdge(null)
    setCodeCardsMode(false)
    setKindFilter(new Set())
    setEdgeTypeFilter(new Set())
    setConfidenceFilter(new Set())
    setCommunityFilter(null)
    setMultiSelectMode(false)
    setMultiSelectedIds([])
    setIsolatedNodeId(null)
    setCameraStack([])
    setInternalRestoreViewport(null)
    pendingSelectIdRef.current = null
  }, [startNodeId, projectId, setFocusMode, setFocusBackStack, setFocusSelection])
  useEffect(() => {
    if (focusNodeId) {
      setCenter(focusNodeId)
      setFocusOverrideId(null)
      setIsolatedNodeId(null)
    }
  }, [focusNodeId])
  useEffect(() => {
    void overlay
    setSelectedEdge(null)
    if (overlay?.pageIndex !== undefined) setLocalOverlayPage(overlay.pageIndex)
    else setLocalOverlayPage(0)
  }, [overlay])

  const activeOverlayPageIndex = overlay?.pageIndex ?? localOverlayPage
  const effectiveOverlay = useMemo(() => {
    if (!overlay) return null
    if (overlay.pages && overlay.pages.length > 0 && overlay.pageIndex === undefined) {
      const clamped = Math.max(0, Math.min(localOverlayPage, overlay.pages.length - 1))
      const page = overlay.pages[clamped]
      if (page) return { nodes: page.nodes, edges: page.edges }
    }
    return overlay
  }, [overlay, localOverlayPage])
  // Có overlay thì không dùng tâm: bước Luồng đổi focus không được dựng lại đồ thị (mất zoom, chạy lại ELK).
  const hoodCenter = effectiveOverlay ? null : center

  useEffect(() => {
    void revision
    void retry
    let alive = true
    setLoading(true)
    setError(null)
    setHover(null)
    ;(async () => {
      let hood: Neighborhood | { nodes: GraphNode[]; edges: GraphEdge[] }
      try {
        hood = effectiveOverlay ?? (await window.nexgraph.graph.neighbors(projectId, { node: hoodCenter ?? '', depth: 1, limit: LIMIT }))
      } catch (err) {
        // Đồ thị nhập từ Graphify không có nút gốc `.#repository`: lấy nút trung tâm nhất (ưu tiên nút mã) làm tâm.
        if (effectiveOverlay || hoodCenter !== startNodeId || (err as { code?: string } | null)?.code !== 'unknown_node') throw err
        const hub = await fallbackRoot(projectId)
        if (!hub) throw err
        if (alive) setCenter(hub)
        return
      }
      const size = sizes(hood.nodes, hood.edges)
      const boxes = effectiveOverlay != null
      let pos: Record<string, { x: number; y: number }>
      let routes: Record<string, { x: number; y: number }[]> = {}
      if (boxes) {
        // Chuỗi bước/đường đi: ô chữ nhật xếp lớp, cạnh đi vuông góc. Khung cao hơn rộng thì xếp từ trên xuống.
        const isTall = !!box.current && box.current.clientHeight > box.current.clientWidth
        ;({ pos, routes } = await layoutDiagram(
          hood.nodes.map((n) => ({ id: n.id, width: BOX_W, height: BOX_H })),
          hood.edges.map((e) => ({ id: String(e.id), source: e.source, target: e.target })),
          isTall ? 'layered-down' : 'layered'
        ))
      } else {
        // Mạng láng giềng: nút tâm ở giữa, láng giềng cách đều trên vòng tròn; cùng loại đứng cạnh nhau.
        const order = [...hood.nodes].sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label)).map((n) => n.id)
        const rootNode = hoodCenter && hood.nodes.some((n) => n.id === hoodCenter) ? hoodCenter : order[0]
        const at = radialLayout(order, rootNode)
        pos = Object.fromEntries(order.map((id) => [id, { x: at[id].x - size[id] / 2, y: at[id].y - size[id] / 2 }]))
      }
      if (!alive) return
      onEdgesLoadedRef.current?.(hood.edges)
      const nextRaw = new Map(hood.nodes.map((n) => [n.id, n]))
      setView({
        raw: nextRaw,
        truncated: 'truncated' in hood && hood.truncated === true,
        total: 'total' in hood && typeof hood.total === 'number' ? hood.total : null,
        boxes,
        pos,
        size,
        rawEdges: hood.edges as GraphEdgeWithEvidence[],
        edges: toFlowEdges(hood.edges, effectiveOverlay != null, routes)
      })
      setMultiSelectedIds((prev) => {
        if (prev.length === 0) return prev
        const pruned = prev.filter((id) => nextRaw.has(id))
        return pruned.length === prev.length ? prev : pruned
      })
      if (pendingSelectIdRef.current) {
        const pendingNode = nextRaw.get(pendingSelectIdRef.current)
        if (pendingNode) {
          pendingSelectIdRef.current = null
          onSelectRef.current?.(pendingNode)
        }
      }
      setLoading(false)
    })().catch((err: unknown) => {
      if (!alive) return
      setView(null)
      setError(errorMsg(err))
      setLoading(false)
    })
    return () => {
      alive = false
    }
  }, [projectId, hoodCenter, startNodeId, effectiveOverlay, revision, retry])

  const rawEdgeHash = useMemo(() => (view ? computeGraphEdgeSetHash(view.rawEdges) : ''), [view])

  const cameraStackRef = useRef(cameraStack)
  cameraStackRef.current = cameraStack

  const pushCameraSnapshot = useCallback(
    (overrides?: Partial<GraphCameraSnapshot>) => {
      const vp = internalViewportRef.current?.getViewport() ?? { x: 0, y: 0, zoom: 1 }
      const snap: GraphCameraSnapshot = {
        seq: ++restoreSeqRef.current,
        center,
        viewport: vp,
        zoom: vp.zoom,
        focusMode,
        focusOverrideId,
        isolatedNodeId,
        selection: focusOverrideId ?? center,
        filters: {
          kinds: [...kindFilter],
          edgeTypes: [...edgeTypeFilter],
          confidence: [...confidenceFilter],
          community: communityFilter
        },
        edgeSetHash: rawEdgeHash,
        ...overrides
      }
      const next = [...cameraStackRef.current.slice(-29), snap]
      cameraStackRef.current = next
      setCameraStack(next)
    },
    [center, focusMode, focusOverrideId, isolatedNodeId, kindFilter, edgeTypeFilter, confidenceFilter, communityFilter, rawEdgeHash]
  )

  const handleCameraBack = useCallback(() => {
    const stack = cameraStackRef.current
    if (stack.length === 0) return
    const top = stack[stack.length - 1]
    const nextStack = stack.slice(0, -1)
    cameraStackRef.current = nextStack
    setCameraStack(nextStack)
    setCenter(top.center)
    setFocusMode(top.focusMode)
    setFocusOverrideId(top.focusOverrideId)
    setIsolatedNodeId(top.isolatedNodeId)
    setKindFilter(new Set(top.filters.kinds))
    setEdgeTypeFilter(new Set(top.filters.edgeTypes))
    setConfidenceFilter(new Set(top.filters.confidence))
    setCommunityFilter(top.filters.community)
    setInternalRestoreViewport({ ...top.viewport, seq: ++restoreSeqRef.current })
    const targetSelectId = top.selection ?? top.center
    const restoredNode = view?.raw.get(targetSelectId)
    if (restoredNode) {
      pendingSelectIdRef.current = null
      onSelect?.(restoredNode)
    } else {
      pendingSelectIdRef.current = targetSelectId
    }
  }, [setFocusMode, view, onSelect])

  const onNodeClick = useCallback(
    (e: MouseEvent, n: Node) => {
      const raw = view?.raw.get(n.id)
      if (!raw) return
      pendingSelectIdRef.current = null
      if (multiSelectMode || e.ctrlKey || e.metaKey || e.shiftKey) {
        setMultiSelectedIds((prev) => (prev.includes(n.id) ? prev.filter((id) => id !== n.id) : [...prev, n.id]))
        return
      }
      onSelect?.(raw)
      if (!effectiveOverlay && n.id !== center) {
        pushCameraSnapshot({ selection: center })
        setInternalRestoreViewport(null)
        setIsolatedNodeId(null)
        setHover(null)
        setCenter(n.id)
      }
    },
    [view, onSelect, effectiveOverlay, multiSelectMode, center, pushCameraSnapshot]
  )
  const onEdgeClick = useCallback(
    (_: unknown, edge: Edge) => {
      if (!view) return
      const rawEdge = view.rawEdges.find((e) => String(e.id) === edge.id)
      if (!rawEdge) return
      setSelectedEdge({
        edge: rawEdge,
        sourceNode: view.raw.get(rawEdge.source) ?? null,
        targetNode: view.raw.get(rawEdge.target) ?? null
      })
    },
    [view]
  )
  const handleSelectionChange = useCallback(({ nodes: selectedNodes }: { nodes: Node[] }) => {
    if (selectedNodes.length > 1) {
      const nextIds = selectedNodes.map((item) => item.id)
      setMultiSelectedIds((prev) =>
        prev.length === nextIds.length && prev.every((id, i) => id === nextIds[i]) ? prev : nextIds
      )
    }
  }, [])
  const onContextMenu = useCallback(
    (e: MouseEvent, n: Node) => {
      const raw = view?.raw.get(n.id)
      if (!raw || !onNodeContextMenu) return
      e.preventDefault()
      onNodeContextMenu(raw, e.clientX, e.clientY)
    },
    [view, onNodeContextMenu]
  )

  const activeFocusId = useMemo(() => {
    if (!view) return null
    if (focusOverrideId && view.raw.has(focusOverrideId)) return focusOverrideId
    if (focusNodeId && view.raw.has(focusNodeId)) return focusNodeId
    if (view.raw.has(center)) return center
    return view.raw.keys().next().value ?? null
  }, [view, focusOverrideId, focusNodeId, center])

  const activeFocusNode = useMemo(
    () => (view && activeFocusId ? view.raw.get(activeFocusId) ?? null : null),
    [view, activeFocusId]
  )

  // Reset phân trang cột Focus khi đổi nút đang tập trung hoặc tắt chế độ Tập trung.
  useEffect(() => {
    void activeFocusId
    void focusMode
    setCallerLimit(FOCUS_COL_PAGE_SIZE)
    setCalleeLimit(FOCUS_COL_PAGE_SIZE)
    setFocusExplain(null)
    setFocusExplainError(null)
    setFocusExplainLimit(null)
    setFocusNavError(null)
    setFocusFlowSites([])
  }, [activeFocusId, focusMode])

  // Tải explain bổ sung cho 3 cột Tập trung khi nút bị cắt bớt hoặc người dùng bấm Xem thêm.
  useEffect(() => {
    if (!focusMode || !activeFocusId || typeof window === 'undefined' || !window.nexgraph?.graph?.explain) {
      return
    }
    if (!view?.truncated && focusExplainLimit == null) return
    const req = ++focusExplainReqRef.current
    let alive = true
    setFocusExplainError(null)
    const opts = focusExplainLimit != null ? { limit: focusExplainLimit } : undefined
    window.nexgraph.graph.explain(projectId, activeFocusId, opts)
      .then((res) => {
        if (alive && req === focusExplainReqRef.current) {
          setFocusExplain(res)
          setFocusExplainError(null)
        }
      })
      .catch((err) => {
        if (alive && req === focusExplainReqRef.current) {
          setFocusExplain(null)
          setFocusExplainError(errorMsg(err))
        }
      })
    return () => {
      alive = false
      focusExplainReqRef.current += 1
    }
  }, [focusMode, projectId, activeFocusId, view?.truncated, focusExplainLimit])

  // Nếu neighbors chỉ trả 1 cạnh tóm tắt cho (activeFocusId -> target), kiểm tra thêm flow `code_order` call_sites để không mất nhiều vị trí gọi cùng hàm.
  useEffect(() => {
    if (!focusMode || !activeFocusId || !view || typeof window === 'undefined') {
      setFocusFlowSites([])
      return
    }
    const flowsFn = window.nexgraph?.graph?.flows
    const flowFn = window.nexgraph?.graph?.flow
    if (typeof flowsFn !== 'function' || typeof flowFn !== 'function') {
      setFocusFlowSites([])
      return
    }
    const outCounts = new Map<string, number>()
    for (const e of view.rawEdges) {
      if (e.source === activeFocusId && e.evidence?.line != null) {
        outCounts.set(e.target, (outCounts.get(e.target) ?? 0) + 1)
      }
    }
    if (outCounts.size === 0 || ![...outCounts.values()].some((count) => count === 1)) {
      setFocusFlowSites([])
      return
    }
    const req = ++focusFlowSitesReqRef.current
    let alive = true
    void flowsFn(projectId, { node: activeFocusId, limit: 5 })
      .then(async (list) => {
        if (!alive || req !== focusFlowSitesReqRef.current || !list?.flows?.length) return
        const collected: FlowCodeOrderCallSite[] = []
        for (const summary of list.flows.slice(0, 3)) {
          try {
            const detail = await flowFn(projectId, summary.id, { view: 'code_order' })
            if (!alive || req !== focusFlowSitesReqRef.current) return
            if (Array.isArray(detail.call_sites)) {
              for (const cs of detail.call_sites) {
                if (cs.caller_id === activeFocusId && cs.line != null && cs.line > 0) {
                  collected.push(cs)
                }
              }
            }
            for (const step of detail.steps ?? []) {
              if (step.caller === activeFocusId && Array.isArray(step.call_sites)) {
                for (const cs of step.call_sites) {
                  if (cs.line != null && cs.line > 0) {
                    collected.push({
                      order: cs.order,
                      step_order: step.order,
                      caller_id: activeFocusId,
                      caller_label: step.caller_label ?? null,
                      caller_file: step.caller_file ?? step.source_file ?? null,
                      target_id: step.node.id,
                      target_name: step.display_label ?? step.node.label,
                      line: cs.line,
                      col: cs.col ?? 1,
                      start_byte: cs.start_byte ?? null,
                      control_label: cs.control_label ?? step.control_label ?? null,
                      edge_type: step.edge_type ?? null,
                      confidence: step.confidence ?? null
                    })
                  }
                }
              }
            }
          } catch {
            // Bỏ qua lỗi flow phụ trợ; dữ liệu neighbors vẫn hiển thị bình thường.
          }
        }
        if (alive && req === focusFlowSitesReqRef.current) {
          setFocusFlowSites(collected)
        }
      })
      .catch(() => {
        if (alive && req === focusFlowSitesReqRef.current) setFocusFlowSites([])
      })
    return () => {
      alive = false
      focusFlowSitesReqRef.current += 1
    }
  }, [focusMode, projectId, activeFocusId, view])

  // Tải đoạn mã cho cột giữa của chế độ Tập trung 3 cột (`C01`).
  useEffect(() => {
    const req = ++focusCodeReqRef.current
    if (!focusMode || !activeFocusNode) {
      setFocusCode({ text: null, start: 1, loading: false, error: null, warning: null })
      return
    }
    if (!activeFocusNode.file || isVirtualSource(activeFocusNode.file) || typeof window === 'undefined' || !window.nexgraph?.graph?.code) {
      setFocusCode({
        text: null,
        start: activeFocusNode.line_start ?? 1,
        loading: false,
        error: null,
        warning: activeFocusNode.partial_extraction?.warning ?? null
      })
      return
    }
    let alive = true
    const start = Math.max(1, activeFocusNode.line_start ?? 1)
    const end = Math.max(start + 24, activeFocusNode.line_end ?? start + 24)
    setFocusCode({
      text: null,
      start,
      loading: true,
      error: null,
      warning: activeFocusNode.partial_extraction?.warning ?? null
    })
    Promise.resolve(window.nexgraph.graph.code(projectId, activeFocusNode.file, start, end))
      .then((slice) => {
        if (!alive || req !== focusCodeReqRef.current) return
        if (!slice) {
          setFocusCode({ text: null, start, loading: false, error: null, warning: activeFocusNode.partial_extraction?.warning ?? null })
          return
        }
        setFocusCode({
          text: slice.text,
          start: slice.start,
          loading: false,
          error: null,
          warning: slice.partial_extraction?.warning ?? activeFocusNode.partial_extraction?.warning ?? null
        })
      })
      .catch((err) => {
        if (!alive || req !== focusCodeReqRef.current) return
        setFocusCode({
          text: null,
          start,
          loading: false,
          error: errorMsg(err),
          warning: activeFocusNode.partial_extraction?.warning ?? null
        })
      })
    return () => {
      alive = false
      focusCodeReqRef.current += 1
    }
  }, [focusMode, projectId, activeFocusNode])

  // Thống kê trực tiếp (live counts) cho thanh lọc trên canvas (W3.1).
  const filterCounts = useMemo(() => {
    const kinds = new Map<NodeKind, number>()
    const edgeTypes = new Map<string, number>()
    const confidences = new Map<ConfidenceLevel, number>()
    const communities = new Map<number, { count: number; label: string | null }>()
    if (!view) return { kinds, edgeTypes, confidences, communities }
    for (const n of view.raw.values()) {
      kinds.set(n.kind, (kinds.get(n.kind) ?? 0) + 1)
      const cid = nodeCommunityId(n)
      if (cid !== null) {
        const prev = communities.get(cid)
        communities.set(cid, {
          count: (prev?.count ?? 0) + 1,
          label: prev?.label ?? nodeCommunityLabel(n)
        })
      }
    }
    for (const e of view.rawEdges) {
      edgeTypes.set(e.type, (edgeTypes.get(e.type) ?? 0) + 1)
      if (e.confidence) confidences.set(e.confidence, (confidences.get(e.confidence) ?? 0) + 1)
    }
    return { kinds, edgeTypes, confidences, communities }
  }, [view])

  const hasActiveFilter = kindFilter.size > 0 || edgeTypeFilter.size > 0 || confidenceFilter.size > 0 || communityFilter !== null
  const clearFilters = useCallback(() => {
    setKindFilter(new Set())
    setEdgeTypeFilter(new Set())
    setConfidenceFilter(new Set())
    setCommunityFilter(null)
  }, [])

  const toggleKind = (kind: string) =>
    setKindFilter((prev) => {
      const next = new Set(prev)
      if (next.has(kind)) next.delete(kind)
      else next.add(kind)
      return next
    })
  const toggleEdgeType = (type: string) =>
    setEdgeTypeFilter((prev) => {
      const next = new Set(prev)
      if (next.has(type)) next.delete(type)
      else next.add(type)
      return next
    })
  const toggleConfidence = (conf: ConfidenceLevel) =>
    setConfidenceFilter((prev) => {
      const next = new Set(prev)
      if (next.has(conf)) next.delete(conf)
      else next.add(conf)
      return next
    })

  // Lọc nút & cạnh theo bộ lọc trực tiếp + chế độ Tập trung 1-click (giữ đủ hai chiều A ↔ B và tự gọi đệ quy).
  const filtered = useMemo(() => {
    if (!view) return null
    const rawEdgeById = new Map(view.rawEdges.map((e) => [String(e.id), e]))

    let keptNodes = [...view.raw.values()].filter((n) => {
      if (kindFilter.size > 0 && !kindFilter.has(n.kind)) return false
      if (communityFilter !== null && nodeCommunityId(n) !== communityFilter) return false
      return true
    })
    let keptNodeIds = new Set(keptNodes.map((n) => n.id))

    let keptEdges = view.edges.filter((edge) => {
      if (!keptNodeIds.has(edge.source) || !keptNodeIds.has(edge.target)) return false
      const raw = rawEdgeById.get(edge.id)
      if (!raw) return true
      if (edgeTypeFilter.size > 0 && !edgeTypeFilter.has(raw.type)) return false
      if (confidenceFilter.size > 0 && (!raw.confidence || !confidenceFilter.has(raw.confidence))) return false
      return true
    })

    // Nếu lọc theo cạnh (loại cạnh / độ tin cậy) thì chỉ giữ các nút tham gia cạnh khớp (cùng nút tâm).
    if (edgeTypeFilter.size > 0 || confidenceFilter.size > 0) {
      const linked = new Set<string>()
      if (activeFocusId && keptNodeIds.has(activeFocusId)) linked.add(activeFocusId)
      for (const e of keptEdges) {
        linked.add(e.source)
        linked.add(e.target)
      }
      keptNodes = keptNodes.filter((n) => linked.has(n.id))
      keptNodeIds = new Set(keptNodes.map((n) => n.id))
    }

    // Nếu cô lập một nút (`Cô lập`), chỉ giữ nút đó và láng giềng 1-hop trực tiếp mà không làm thay đổi rawEdges.
    if (isolatedNodeId && keptNodeIds.has(isolatedNodeId)) {
      const isoSet = new Set<string>([isolatedNodeId])
      for (const e of keptEdges) {
        if (e.source === isolatedNodeId) isoSet.add(e.target)
        if (e.target === isolatedNodeId) isoSet.add(e.source)
      }
      keptNodes = keptNodes.filter((n) => isoSet.has(n.id))
      keptNodeIds = new Set(keptNodes.map((n) => n.id))
      keptEdges = keptEdges.filter((e) => e.source === isolatedNodeId || e.target === isolatedNodeId)
    }

    // Chế độ Tập trung: [Callers] ──▶ [Active] ──▶ [Callees], giữ cả A ↔ B và đệ quy A → A.
    let focusPos: Record<string, { x: number; y: number }> | null = null
    let focusSummary: { callers: number; deps: number; activeLabel: string } | null = null
    if (focusMode && activeFocusId && keptNodeIds.has(activeFocusId)) {
      const callers: string[] = []
      const deps: string[] = []
      const seenCallers = new Set<string>()
      const seenDeps = new Set<string>()
      for (const e of keptEdges) {
        if (e.target === activeFocusId && !seenCallers.has(e.source)) {
          seenCallers.add(e.source)
          callers.push(e.source)
        }
        if (e.source === activeFocusId && !seenDeps.has(e.target)) {
          seenDeps.add(e.target)
          deps.push(e.target)
        }
      }
      const focusSet = new Set([activeFocusId, ...callers, ...deps])
      keptNodes = keptNodes.filter((n) => focusSet.has(n.id))
      keptEdges = keptEdges.filter((e) => (e.source === activeFocusId && focusSet.has(e.target)) || (e.target === activeFocusId && focusSet.has(e.source)))
      focusPos = {}
      const positions = focusPos
      const colStepY = 76
      const leftOnly = callers.filter((id) => id !== activeFocusId)
      const callerStartY = -((leftOnly.length - 1) * colStepY) / 2
      leftOnly.forEach((id, idx) => { positions[id] = { x: 0, y: callerStartY + idx * colStepY } })
      positions[activeFocusId] = { x: 260, y: 0 }
      const depRight = deps.filter((id) => id !== activeFocusId && !seenCallers.has(id))
      const depStartY = -((depRight.length - 1) * colStepY) / 2
      depRight.forEach((id, idx) => { positions[id] = { x: 520, y: depStartY + idx * colStepY } })
      focusSummary = {
        callers: callers.length,
        deps: deps.length,
        activeLabel: escapeDisplayIdentifier(view.raw.get(activeFocusId)?.label ?? activeFocusId)
      }
    }

    return { keptNodes, keptEdges, keptNodeIds, focusPos, focusSummary }
  }, [view, kindFilter, edgeTypeFilter, confidenceFilter, communityFilter, isolatedNodeId, activeFocusId, focusMode])

  useEffect(() => {
    if (hover && (!filtered || !filtered.keptNodeIds.has(hover))) {
      setHover(null)
    }
  }, [hover, filtered])

  // Dữ liệu cho chế độ đọc Tập trung 3 cột (`C01`): giữ nguyên hai chiều A ↔ B, đệ quy và danh sách nhiều call sites.
  const focusColumns = useMemo(() => {
    if (!focusMode || !view || !filtered || !activeFocusId) return null
    // Lọc trực tiếp từ `view.rawEdges` (không đi qua `Map(e.id)`) để bảo toàn mọi call-site cạnh riêng biệt
    // kể cả khi nhiều lời gọi cùng hàm chia sẻ `id` hoặc chỉ khác `(line, col, control_label)`.
    const keptRawEdges = view.rawEdges.filter((e) => {
      if (!filtered.keptNodeIds.has(e.source) || !filtered.keptNodeIds.has(e.target)) return false
      if (edgeTypeFilter.size > 0 && !edgeTypeFilter.has(e.type)) return false
      if (confidenceFilter.size > 0 && (!e.confidence || !confidenceFilter.has(e.confidence))) return false
      return e.source === activeFocusId || e.target === activeFocusId
    })

    interface FocusColumnEntry {
      key: string
      nodeId: string
      node: GraphNode | null
      label: string
      edge: GraphEdgeWithEvidence
      line: number | null
      col: number | null
      isSelf: boolean
      isMutual: boolean
    }

    const callerEntries: FocusColumnEntry[] = []
    const calleeEntries: FocusColumnEntry[] = []
    const callerNodeIds = new Set<string>()
    const calleeNodeIds = new Set<string>()

    for (const e of keptRawEdges) {
      if (e.target === activeFocusId) callerNodeIds.add(e.source)
      if (e.source === activeFocusId) calleeNodeIds.add(e.target)
    }

    const sortedEdges = [...keptRawEdges].sort((a, b) => {
      const ao = a.call_order ?? Number.MAX_SAFE_INTEGER
      const bo = b.call_order ?? Number.MAX_SAFE_INTEGER
      if (ao !== bo) return ao - bo
      const al = a.evidence?.line ?? Number.MAX_SAFE_INTEGER
      const bl = b.evidence?.line ?? Number.MAX_SAFE_INTEGER
      if (al !== bl) return al - bl
      const ac = a.evidence?.col ?? Number.MAX_SAFE_INTEGER
      const bc = b.evidence?.col ?? Number.MAX_SAFE_INTEGER
      if (ac !== bc) return ac - bc
      return a.id - b.id
    })

    const seenCallerKeys = new Set<string>()
    const seenCalleeKeys = new Set<string>()
    const expandedOutTargets = new Set<string>()

    const pushCalleeSite = (
      e: GraphEdgeWithEvidence,
      line: number | null,
      col: number | null,
      controlLabel: GraphEdge['control_label'] | null = e.control_label ?? null,
      orderOverride?: number | null
    ) => {
      const siteIdentity = `${e.source}->${e.target}:${line ?? ''}:${col ?? ''}:${controlLabel ?? ''}:${e.type}`
      if (seenCalleeKeys.has(siteIdentity)) return
      seenCalleeKeys.add(siteIdentity)
      const dstNode = view.raw.get(e.target) ?? null
      const entryEdge: GraphEdgeWithEvidence = {
        ...e,
        control_label: controlLabel ?? e.control_label ?? null,
        call_order: orderOverride ?? e.call_order ?? null,
        evidence: e.evidence
          ? { ...e.evidence, line: line ?? e.evidence.line, col: col ?? e.evidence.col }
          : (line != null ? { file: activeFocusNode?.file ?? dstNode?.file ?? '', line, col: col ?? 1 } : null)
      }
      calleeEntries.push({
        key: `out:${e.id}:${siteIdentity}`,
        nodeId: e.target,
        node: dstNode,
        label: e.target_label ?? dstNode?.label ?? e.target,
        edge: entryEdge,
        line,
        col,
        isSelf: e.target === activeFocusId,
        isMutual: e.target !== activeFocusId && callerNodeIds.has(e.target)
      })
    }

    for (const e of sortedEdges) {
      if (e.target === activeFocusId) {
        const srcNode = view.raw.get(e.source) ?? null
        const siteIdentity = `${e.source}->${e.target}:${e.evidence?.line ?? ''}:${e.evidence?.col ?? ''}:${e.control_label ?? ''}:${e.type}`
        if (!seenCallerKeys.has(siteIdentity)) {
          seenCallerKeys.add(siteIdentity)
          callerEntries.push({
            key: `in:${e.id}:${siteIdentity}`,
            nodeId: e.source,
            node: srcNode,
            label: e.source_label ?? srcNode?.label ?? e.source,
            edge: e,
            line: e.evidence?.line ?? null,
            col: e.evidence?.col ?? null,
            isSelf: e.source === activeFocusId,
            isMutual: e.source !== activeFocusId && calleeNodeIds.has(e.source)
          })
        }
      }
      if (e.source === activeFocusId) {
        const embeddedSites = (e as GraphEdgeWithEvidence & {
          call_sites?: Array<{ line?: number | null; col?: number | null; control_label?: GraphEdge['control_label'] | null; order?: number | null }>
        }).call_sites
        if (Array.isArray(embeddedSites) && embeddedSites.length > 0) {
          expandedOutTargets.add(e.target)
          for (const cs of embeddedSites) {
            pushCalleeSite(
              e,
              cs.line ?? e.evidence?.line ?? null,
              cs.col ?? e.evidence?.col ?? null,
              cs.control_label ?? e.control_label ?? null,
              cs.order ?? e.call_order ?? null
            )
          }
        } else {
          pushCalleeSite(e, e.evidence?.line ?? null, e.evidence?.col ?? null)
        }
      }
    }

    // Bổ sung call_sites từ flow `code_order` nếu neighbors chỉ trả 1 cạnh cho cặp (caller -> callee).
    for (const cs of focusFlowSites) {
      if (cs.caller_id !== activeFocusId || expandedOutTargets.has(cs.target_id)) continue
      const baseEdge = sortedEdges.find((e) => e.source === activeFocusId && e.target === cs.target_id)
      if (!baseEdge) continue
      pushCalleeSite(
        baseEdge,
        cs.line,
        cs.col,
        (cs.control_label as GraphEdge['control_label'] | null | undefined) ?? baseEdge.control_label ?? null,
        cs.order
      )
    }

    // Bổ sung từ explain nếu neighbors bị cắt bớt hoặc người dùng mở rộng trang.
    if (focusExplain) {
      for (const g of focusExplain.groups) {
        const list = g.direction === 'in' ? callerEntries : calleeEntries
        const seen = new Set(list.map((item) => item.nodeId))
        for (const n of g.nodes) {
          const nodeCallSites = (n as GraphNode & {
            call_sites?: Array<{ line?: number | null; col?: number | null; control_label?: GraphEdge['control_label'] | null; order?: number | null }>
          }).call_sites
          if (g.direction === 'out' && Array.isArray(nodeCallSites) && nodeCallSites.length > 0) {
            const baseEdge = sortedEdges.find((e) => e.source === activeFocusId && e.target === n.id) ?? {
              id: -(list.length + 1),
              source: activeFocusId,
              target: n.id,
              type: g.type,
              subtype: null,
              confidence: 'INFERRED' as const,
              confidence_score: 0.7,
              origin: n.origin ?? 'resolver',
              evidence: null,
              source_label: activeFocusNode?.label ?? activeFocusId,
              target_label: n.label
            }
            for (const cs of nodeCallSites) {
              pushCalleeSite(
                baseEdge,
                cs.line ?? null,
                cs.col ?? null,
                cs.control_label ?? baseEdge.control_label ?? null,
                cs.order ?? null
              )
            }
            seen.add(n.id)
            continue
          }
          if (seen.has(n.id)) continue
          seen.add(n.id)
          const syntheticEdge: GraphEdgeWithEvidence = {
            id: -(list.length + 1),
            source: g.direction === 'out' ? activeFocusId : n.id,
            target: g.direction === 'out' ? n.id : activeFocusId,
            type: g.type,
            subtype: null,
            confidence: 'INFERRED',
            confidence_score: 0.7,
            origin: n.origin ?? 'resolver',
            evidence: null,
            source_label: g.direction === 'out' ? (activeFocusNode?.label ?? activeFocusId) : n.label,
            target_label: g.direction === 'out' ? n.label : (activeFocusNode?.label ?? activeFocusId)
          }
          list.push({
            key: `explain:${g.direction}:${g.type}:${n.id}`,
            nodeId: n.id,
            node: n,
            label: n.label,
            edge: syntheticEdge,
            line: null,
            col: null,
            isSelf: n.id === activeFocusId,
            isMutual: g.direction === 'in' ? calleeNodeIds.has(n.id) : callerNodeIds.has(n.id)
          })
        }
      }
    }

    const callSites: FocusCallSiteItem[] = calleeEntries
      .filter((entry) => entry.line != null && entry.line > 0)
      .map((entry, idx) => ({
        key: entry.key,
        order: entry.edge.call_order ?? idx,
        line: entry.line as number,
        col: entry.col && entry.col > 0 ? entry.col : 1,
        targetId: entry.nodeId,
        targetLabel: entry.label,
        controlLabel: entry.edge.control_label ?? null,
        edge: entry.edge
      }))

    const explainMoreIn = Boolean(focusExplain?.groups.some((g) => g.direction === 'in' && (g.total > g.nodes.length || g.more_by_file.length > 0)))
    const explainMoreOut = Boolean(focusExplain?.groups.some((g) => g.direction === 'out' && (g.total > g.nodes.length || g.more_by_file.length > 0)))

    return {
      callers: callerEntries,
      callees: calleeEntries,
      callSites,
      hasMoreCallers: callerEntries.length > callerLimit || (explainMoreIn && focusExplainLimit == null),
      hasMoreCallees: calleeEntries.length > calleeLimit || (explainMoreOut && focusExplainLimit == null)
    }
  }, [focusMode, view, filtered, edgeTypeFilter, confidenceFilter, activeFocusId, activeFocusNode, focusExplain, focusFlowSites, callerLimit, calleeLimit, focusExplainLimit])

  const activeFocusSelection = focusSelection && focusSelection.nodeId === activeFocusId ? focusSelection : null

  const focusNodeById = useCallback(
    async (
      targetId: string,
      fallbackNode?: GraphNode | null,
      openCodeAt?: { line?: number; lineEnd?: number; col?: number },
      backEntry?: FocusBackEntry | null
    ) => {
      const req = ++focusNodeReqRef.current
      const expectedProjectId = projectId
      setFocusNavError(null)
      let resolved = fallbackNode ?? view?.raw.get(targetId) ?? null
      if (!resolved && typeof window !== 'undefined' && window.nexgraph?.graph?.node) {
        try {
          resolved = await window.nexgraph.graph.node(expectedProjectId, targetId)
        } catch (err) {
          if (mountedRef.current && req === focusNodeReqRef.current && projectIdRef.current === expectedProjectId) {
            setFocusNavError(errorMsg(err))
          }
          return
        }
        if (!mountedRef.current || req !== focusNodeReqRef.current || projectIdRef.current !== expectedProjectId) {
          return
        }
      }
      if (backEntry) {
        setFocusBackStack((prev) => [...prev, backEntry])
      }
      if (!overlay) setCenter(targetId)
      setFocusOverrideId(targetId)
      if (resolved) {
        onSelect?.(resolved)
        if (openCodeAt && resolved.file && !isVirtualSource(resolved.file) && onOpenCode) {
          onOpenCode(resolved.file, openCodeAt.line ?? resolved.line_start ?? 1, openCodeAt.lineEnd ?? resolved.line_end ?? undefined, openCodeAt.col)
        }
      }
    },
    [view, projectId, overlay, onSelect, onOpenCode, setFocusBackStack]
  )

  const handleSelectFocusCallSite = useCallback(
    (site: FocusCallSiteItem) => {
      if (!activeFocusId) return
      setFocusSelection({
        nodeId: activeFocusId,
        siteKey: site.key,
        line: site.line,
        col: site.col
      })
      if (activeFocusNode) onSelect?.(activeFocusNode)
      if (activeFocusNode?.file && !isVirtualSource(activeFocusNode.file)) {
        onOpenCode?.(activeFocusNode.file, site.line, undefined, site.col)
      }
    },
    [activeFocusId, activeFocusNode, onSelect, onOpenCode, setFocusSelection]
  )

  const handleOpenFocusDefinition = useCallback(
    (targetId: string, site?: FocusCallSiteItem) => {
      const backEntry: FocusBackEntry | null = activeFocusId && activeFocusNode
        ? {
            nodeId: activeFocusId,
            label: activeFocusNode.label,
            siteKey: site?.key ?? activeFocusSelection?.siteKey ?? null,
            line: site?.line ?? activeFocusSelection?.line ?? null,
            col: site?.col ?? activeFocusSelection?.col ?? null
          }
        : null
      const targetNode = view?.raw.get(targetId)
        ?? focusColumns?.callees.find((c) => c.nodeId === targetId)?.node
        ?? focusColumns?.callers.find((c) => c.nodeId === targetId)?.node
        ?? null
      void focusNodeById(
        targetId,
        targetNode,
        {
          line: targetNode?.line_start ?? 1,
          lineEnd: targetNode?.line_end ?? undefined
        },
        backEntry
      )
    },
    [activeFocusId, activeFocusNode, activeFocusSelection, view, focusColumns, focusNodeById]
  )

  const handleFocusGoBack = useCallback(async () => {
    if (focusBackStack.length === 0) return
    const last = focusBackStack[focusBackStack.length - 1]
    const req = ++focusNodeReqRef.current
    const expectedProjectId = projectId
    setFocusNavError(null)
    let targetNode = view?.raw.get(last.nodeId) ?? null
    if (!targetNode && typeof window !== 'undefined' && window.nexgraph?.graph?.node) {
      try {
        targetNode = await window.nexgraph.graph.node(expectedProjectId, last.nodeId)
      } catch (err) {
        if (mountedRef.current && req === focusNodeReqRef.current && projectIdRef.current === expectedProjectId) {
          setFocusNavError(errorMsg(err))
        }
        return
      }
      if (!mountedRef.current || req !== focusNodeReqRef.current || projectIdRef.current !== expectedProjectId) {
        return
      }
    }
    setFocusBackStack((prev) => {
      if (prev.length === 0) return prev
      const top = prev[prev.length - 1]
      if (top.nodeId !== last.nodeId || top.siteKey !== last.siteKey || top.line !== last.line || top.col !== last.col) {
        return prev
      }
      return prev.slice(0, -1)
    })
    if (!overlay) setCenter(last.nodeId)
    setFocusOverrideId(last.nodeId)
    setFocusSelection({
      nodeId: last.nodeId,
      siteKey: last.siteKey,
      line: last.line,
      col: last.col
    })
    if (targetNode) {
      onSelect?.(targetNode)
      if (targetNode.file && !isVirtualSource(targetNode.file) && last.line != null) {
        onOpenCode?.(targetNode.file, last.line, undefined, last.col ?? undefined)
      }
    }
  }, [focusBackStack, view, projectId, overlay, onSelect, onOpenCode, setFocusBackStack, setFocusSelection])

  // Khi rê chuột vào một nút: phân tách chiều vào (cyan #06b6d4) và chiều ra (tím #a855f7).
  const hoverState = useMemo(() => {
    if (!hover || !filtered) return null
    const incoming = new Set<string>()
    const outgoing = new Set<string>()
    for (const e of filtered.keptEdges) {
      if (e.target === hover && e.source !== hover) incoming.add(e.source)
      if (e.source === hover && e.target !== hover) outgoing.add(e.target)
    }
    return { incoming, outgoing }
  }, [hover, filtered])

  const hoverNodeInfo = useMemo(() => {
    if (!hover || !view || !hoverState) return null
    const node = view.raw.get(hover)
    if (!node) return null
    return {
      node,
      inCount: hoverState.incoming.size,
      outCount: hoverState.outgoing.size,
      community: nodeCommunityLabel(node) ?? (nodeCommunityId(node) !== null ? vi.map.community(nodeCommunityId(node) as number) : null)
    }
  }, [hover, view, hoverState])

  const nodes = useMemo<Node<DotData>[]>(() => {
    void locale
    if (!view || !filtered) return []
    const stepping = !!highlights && Object.values(highlights).some((v) => v === 'current' || v === 'visited')
    const useBoxes = view.boxes || (focusMode && filtered.focusPos != null)
    return filtered.keptNodes.map((n) => {
      // Ở thẻ Luồng (`current`/`visited`), chỉ tô đúng bước hiện tại và bước đã qua; bước sắp tới giữ trung tính.
      // Ở overlay đường đi / AI tô sáng, tô nổi mọi nút trong overlay nhưng vẫn ưu tiên highlight riêng (vd. `changed`).
      const h = highlights?.[n.id] ?? (effectiveOverlay && !stepping ? 'current' : undefined)
      const size = useBoxes ? BOX_W : view.size[n.id]
      let hoverClass: string | undefined
      if (hoverState && hover) {
        if (n.id === hover) hoverClass = 'hover-active'
        else if (hoverState.incoming.has(n.id) && hoverState.outgoing.has(n.id)) hoverClass = 'hover-both'
        else if (hoverState.incoming.has(n.id)) hoverClass = 'hover-in'
        else if (hoverState.outgoing.has(n.id)) hoverClass = 'hover-out'
        else hoverClass = 'dim'
      }
      const isMultiSelected = multiSelectedIds.includes(n.id)
      const focusColor = hoverClass === 'hover-in'
        ? INCOMING_COLOR
        : hoverClass === 'hover-out'
          ? OUTGOING_COLOR
          : h ? HIGHLIGHT_COLORS[h] : kindStyle(n.kind).color
      return {
        id: n.id,
        type: useBoxes ? 'box' : 'dot',
        className: [hoverClass, isMultiSelected ? 'multi-selected' : ''].filter(Boolean).join(' ') || undefined,
        selected: isMultiSelected,
        position: filtered.focusPos?.[n.id] ?? view.pos[n.id] ?? { x: 0, y: 0 },
        initialWidth: size,
        initialHeight: useBoxes ? BOX_H : size,
        data: {
          label: escapeDisplayIdentifier(n.label),
          sub: kindLabel(n.kind),
          size,
          color: focusColor,
          tag: h && h !== 'current' && h !== 'visited' ? vi.changes.tag[h] : undefined,
          strong: (!effectiveOverlay && n.id === center) || (effectiveOverlay != null && !stepping) || h === 'changed' || h === 'gap' || h === 'current' || n.id === hover || isMultiSelected
        }
      }
    })
  }, [view, filtered, highlights, center, hover, hoverState, effectiveOverlay, locale, focusMode, multiSelectedIds])

  const edges = useMemo<Edge[]>(() => {
    if (!filtered) return []
    if (!hover) return filtered.keptEdges
    return filtered.keptEdges.map((e) => {
      if (e.target === hover) {
        return {
          ...e,
          className: [e.className, 'lit', 'lit-in'].filter(Boolean).join(' '),
          style: { ...e.style, stroke: INCOMING_COLOR, strokeWidth: 2.2 },
          markerEnd: { type: MarkerType.ArrowClosed, markerUnits: 'userSpaceOnUse', width: 11, height: 11, color: INCOMING_COLOR }
        }
      }
      if (e.source === hover) {
        return {
          ...e,
          className: [e.className, 'lit', 'lit-out'].filter(Boolean).join(' '),
          style: { ...e.style, stroke: OUTGOING_COLOR, strokeWidth: 2.2 },
          markerEnd: { type: MarkerType.ArrowClosed, markerUnits: 'userSpaceOnUse', width: 11, height: 11, color: OUTGOING_COLOR }
        }
      }
      return { ...e, className: [e.className, 'dim'].filter(Boolean).join(' ') }
    })
  }, [filtered, hover])

  // Fix #9: khi nút trung tâm (god node) có hàng chục/hàng trăm cạnh, ẩn nhãn cạnh đồng loạt khi rê chuột
  // để tránh đám mây chữ đè nhau; cạnh vẫn nổi đậm và hiện nhãn khi rê trực tiếp lên cạnh đó.
  const denseHover = useMemo(() => {
    if (!filtered || !hover) return false
    let lit = 0
    for (const e of filtered.keptEdges) {
      if (e.source === hover || e.target === hover) lit++
      if (lit > 12) return true
    }
    return false
  }, [filtered, hover])

  const seedCardNode = useMemo(() => {
    if (!view || !activeFocusId) return null
    return view.raw.get(activeFocusId) ?? null
  }, [view, activeFocusId])

  const multiSelectedNodes = useMemo(() => {
    if (!view || multiSelectedIds.length === 0) return []
    return multiSelectedIds.map((id) => view.raw.get(id)).filter((n): n is GraphNode => Boolean(n))
  }, [view, multiSelectedIds])

  const changeOverlayPage = useCallback((nextIndex: number) => {
    if (!overlay?.pages || overlay.pages.length === 0) return
    const clamped = Math.max(0, Math.min(nextIndex, overlay.pages.length - 1))
    if (onOverlayPageChange) onOverlayPageChange(clamped)
    else setLocalOverlayPage(clamped)
  }, [overlay, onOverlayPageChange])

  const copyFocusCodeWithPath = useCallback(() => {
    if (!activeFocusNode?.file || focusCode.text == null) return
    const lines = focusCode.text.split('\n')
    const formatted = formatSnippetWithPathAnchor({
      file: activeFocusNode.file,
      start: focusCode.start,
      end: focusCode.start + Math.max(0, lines.length - 1),
      text: focusCode.text
    })
    void navigator.clipboard?.writeText?.(formatted).then(() => {
      if (mountedRef.current) {
        setFocusCopied(true)
        if (focusCopyTimerRef.current !== null) window.clearTimeout(focusCopyTimerRef.current)
        focusCopyTimerRef.current = window.setTimeout(() => {
          focusCopyTimerRef.current = null
          if (mountedRef.current) setFocusCopied(false)
        }, 1800)
      }
    }).catch(() => {})
  }, [activeFocusNode, focusCode.start, focusCode.text])

  const toolbar = useMemo(() => {
    void locale
    const showBack = !hideBackToRoot && !(overlay && !onClearOverlay && !onBackToRoot)
    const showClear = Boolean(overlay && onClearOverlay)
    const showInteractive = !hideBackToRoot && Boolean(view && view.raw.size > 0)
    const hasOverlayPages = Boolean(overlay?.pages && overlay.pages.length > 1)
    if (!showBack && !showClear && !showInteractive && !hasOverlayPages) return null
    return (
      <div className="graph-toolbar">
        {showBack && (
          <button
            type="button"
            onClick={() => {
              onClearOverlay?.()
              setFocusMode(false)
              setFocusOverrideId(null)
              setFocusBackStack([])
              setFocusSelection(null)
              setSelectedEdge(null)
              setCodeCardsMode(false)
              setMultiSelectedIds([])
              setIsolatedNodeId(null)
              setCameraStack([])
              setInternalRestoreViewport(null)
              setCenter(startNodeId)
              onBackToRoot?.()
            }}
          >
            {vi.graph.backToRoot}
          </button>
        )}
        {cameraStack.length > 0 && !hideBackToRoot && (
          <button
            type="button"
            title={tr('Khôi phục vị trí camera, bộ lọc và lựa chọn trước đó')}
            onClick={handleCameraBack}
          >
            {tr('Trở về vùng trước')}
          </button>
        )}
        {showClear && <button type="button" onClick={onClearOverlay}>{vi.path.clear}</button>}
        {hasOverlayPages && overlay?.pages && (
          <div className="graph-overlay-pager" role="region" aria-label={tr('Phân trang tô luồng')}>
            <span className="muted small tabular-num">
              {tr('Trang {current}/{total} ({nodes} nút)', {
                current: activeOverlayPageIndex + 1,
                total: overlay.pages.length,
                nodes: overlay.totalIds ?? overlay.nodes.length
              })}
            </span>
            <button
              type="button"
              disabled={activeOverlayPageIndex <= 0}
              onClick={() => changeOverlayPage(activeOverlayPageIndex - 1)}
            >
              {tr('Trang trước')}
            </button>
            <button
              type="button"
              disabled={activeOverlayPageIndex >= overlay.pages.length - 1}
              onClick={() => changeOverlayPage(activeOverlayPageIndex + 1)}
            >
              {tr('Trang tiếp')}
            </button>
          </div>
        )}
        {showInteractive && (
          <button
            type="button"
            aria-pressed={focusMode}
            title={tr('Đọc tập trung 3 cột [Gọi tới] | [Mã đang chọn] | [Được gọi]')}
            onClick={() => {
              pushCameraSnapshot()
              setInternalRestoreViewport(null)
              setCodeCardsMode(false)
              setFocusMode((v) => !v)
            }}
          >
            {tr('Tập trung')}
          </button>
        )}
        {showInteractive && activeFocusId && (
          <button
            type="button"
            aria-pressed={isolatedNodeId !== null}
            title={tr('Cô lập nút đang chọn và láng giềng 1 vòng')}
            onClick={() => {
              if (isolatedNodeId === null) {
                pushCameraSnapshot({ selection: activeFocusId })
                setInternalRestoreViewport(null)
                setIsolatedNodeId(activeFocusId)
              } else {
                setIsolatedNodeId(null)
              }
            }}
          >
            {isolatedNodeId ? tr('Bỏ cô lập') : tr('Cô lập')}
          </button>
        )}
        {showInteractive && (
          <button
            type="button"
            aria-pressed={listMode}
            title={tr('Danh sách nút và liên kết điều khiển bằng bàn phím')}
            onClick={() => setListMode((v) => !v)}
          >
            {tr('Dạng danh sách')}
          </button>
        )}
        {showInteractive && onAskSelection && (
          <button
            type="button"
            aria-pressed={multiSelectMode}
            title={tr('Chọn nhiều nút để hỏi Nex')}
            onClick={() => setMultiSelectMode((v) => !v)}
          >
            {tr('Chọn nhiều')}
          </button>
        )}
        {multiSelectedNodes.length > 0 && onAskSelection && (
          <>
            <button
              type="button"
              onClick={() => onAskSelection(multiSelectedNodes)}
            >
              {tr('Hỏi tại đây ({n})', { n: multiSelectedNodes.length })}
            </button>
            <button
              type="button"
              onClick={() => setMultiSelectedIds([])}
            >
              {tr('Bỏ chọn')}
            </button>
          </>
        )}
        {showInteractive && seedCardNode && (
          <button
            type="button"
            aria-pressed={codeCardsMode}
            title={tr('Mở chế độ thẻ mã tương tác (tối đa 6 thẻ)')}
            onClick={() => setCodeCardsMode((v) => !v)}
          >
            {tr('Thẻ mã')}
          </button>
        )}
      </div>
    )
  }, [startNodeId, overlay, activeOverlayPageIndex, changeOverlayPage, onClearOverlay, onBackToRoot, hideBackToRoot, locale, view, focusMode, codeCardsMode, seedCardNode, setFocusMode, setFocusBackStack, setFocusSelection, onAskSelection, multiSelectMode, multiSelectedNodes, cameraStack.length, handleCameraBack, pushCameraSnapshot, activeFocusId, isolatedNodeId, listMode])

  const showFilterBar = !hideBackToRoot && !codeCardsMode && Boolean(view && view.raw.size > 0)
  const shortcutsEnabled = !hideBackToRoot

  const handleZoomIn = useCallback(() => { internalViewportRef.current?.zoomIn?.() }, [])
  const handleZoomOut = useCallback(() => { internalViewportRef.current?.zoomOut?.() }, [])
  const handleZoomReset = useCallback(() => { internalViewportRef.current?.zoomReset?.() }, [])
  const handleFitView = useCallback(() => { internalViewportRef.current?.fitView?.() }, [])

  useCommand('canvas.zoom_in', handleZoomIn, Boolean(view))
  useCommand('canvas.zoom_out', handleZoomOut, Boolean(view))
  useCommand('canvas.zoom_reset', handleZoomReset, Boolean(view))
  useCommand('canvas.fit_to_view', handleFitView, Boolean(view))

  useEscapeLayer(ESCAPE_PRIORITY.FULLSCREEN, maximized, () => setMaximized(false))
  useEscapeLayer(ESCAPE_PRIORITY.INSPECTOR, Boolean(selectedEdge), () => setSelectedEdge(null))
  useEscapeLayer(ESCAPE_PRIORITY.OVERLAY, codeCardsMode, () => setCodeCardsMode(false))

  const handleResetToRoot = useCallback(() => {
    onClearOverlay?.()
    setFocusMode(false)
    setFocusOverrideId(null)
    setFocusBackStack([])
    setFocusSelection(null)
    setSelectedEdge(null)
    setCodeCardsMode(false)
    setMultiSelectedIds([])
    setIsolatedNodeId(null)
    setCameraStack([])
    setInternalRestoreViewport(null)
    setCenter(startNodeId)
    onBackToRoot?.()
    internalViewportRef.current?.fitView?.()
  }, [onClearOverlay, setFocusMode, setFocusBackStack, setFocusSelection, startNodeId, onBackToRoot])

  const hasOverlayPages = Boolean(overlay?.pages && overlay.pages.length > 1)

  useViewShortcuts(box, {
    enabled: shortcutsEnabled,
    scopeLabel: 'GraphCanvas',
    onFullscreen: () => setMaximized((v) => !v),
    onZoomIn: handleZoomIn,
    onZoomOut: handleZoomOut,
    onZoomReset: handleZoomReset,
    onFit: handleFitView,
    onCameraBack: () => {
      if (focusMode && focusBackStack.length > 0) {
        void handleFocusGoBack()
      } else if (cameraStack.length > 0) {
        handleCameraBack()
      }
    },
    onResetView: handleResetToRoot,
    onOpenCode: () => {
      if (activeFocusNode?.file && !isVirtualSource(activeFocusNode.file) && onOpenCode) {
        onOpenCode(activeFocusNode.file, Math.max(1, activeFocusNode.line_start ?? 1), activeFocusNode.line_end ?? undefined)
      }
    },
    onToggleInspector: () => {
      const inspectorOpen = insetRight > 0 || Boolean(document.querySelector('aside.inspector:not(.is-empty)'))
      if (inspectorOpen) {
        onPaneClick?.()
      } else if (activeFocusNode) {
        onSelect?.(activeFocusNode)
      }
    },
    onPagePrev: hasOverlayPages && activeOverlayPageIndex > 0
      ? () => changeOverlayPage(activeOverlayPageIndex - 1)
      : undefined,
    onPageNext: hasOverlayPages && overlay?.pages && activeOverlayPageIndex < overlay.pages.length - 1
      ? () => changeOverlayPage(activeOverlayPageIndex + 1)
      : undefined,
    onCustomKey: {
      'shift+i': () => {
        if (!activeFocusId) return
        if (isolatedNodeId === null) {
          pushCameraSnapshot({ selection: activeFocusId })
          setInternalRestoreViewport(null)
          setIsolatedNodeId(activeFocusId)
        } else {
          setIsolatedNodeId(null)
        }
      },
      t: () => {
        if (!view || view.raw.size === 0) return
        pushCameraSnapshot()
        setInternalRestoreViewport(null)
        setCodeCardsMode(false)
        setFocusMode((v) => !v)
      },
      c: () => {
        if (seedCardNode) setCodeCardsMode((v) => !v)
      },
      l: () => {
        if (view && view.raw.size > 0) setListMode((v) => !v)
      },
      s: () => {
        if (view && view.raw.size > 0) setMultiSelectMode((v) => !v)
      },
      a: () => {
        if (!onAskSelection) return
        const targets = multiSelectedNodes.length > 0 ? multiSelectedNodes : activeFocusNode ? [activeFocusNode] : []
        if (targets.length > 0) onAskSelection(targets)
      },
      n: () => {
        if (activeFocusNode) {
          onSelect?.(activeFocusNode)
          window.setTimeout(() => {
            window.dispatchEvent(new Event('nexgraph:graph-focus-memory'))
          }, 0)
        }
      },
      b: () => {
        if (selectedEdge) {
          setSelectedEdge(null)
          return
        }
        if (!view || view.rawEdges.length === 0) return
        const matchingEdge = (activeFocusId
          ? view.rawEdges.find((e) => e.source === activeFocusId || e.target === activeFocusId)
          : null) ?? view.rawEdges[0]
        if (matchingEdge) {
          setSelectedEdge({
            edge: matchingEdge,
            sourceNode: view.raw.get(matchingEdge.source) ?? null,
            targetNode: view.raw.get(matchingEdge.target) ?? null
          })
        }
      }
    },
    localShortcuts: [
      { key: 'shift+i', title: tr('Cô lập nút đang chọn (1 vòng)'), scope: 'GraphCanvas' },
      { key: 't', title: tr('Chế độ Tập trung 3 cột'), scope: 'GraphCanvas' },
      { key: 'c', title: tr('Bật/tắt Thẻ mã (Code Cards)'), scope: 'GraphCanvas' },
      { key: 'l', title: tr('Chuyển dạng Danh sách'), scope: 'GraphCanvas' },
      { key: 's', title: tr('Chế độ Chọn nhiều nút'), scope: 'GraphCanvas' },
      { key: 'a', title: tr('Hỏi AI Nex về các nút đang chọn'), scope: 'GraphCanvas' },
      { key: 'n', title: tr('Ghi nhớ / ghi chú cho nút'), scope: 'GraphCanvas' },
      { key: 'b', title: tr('Mở bằng chứng cạnh'), scope: 'GraphCanvas' }
    ]
  })

  if (codeCardsMode && view && seedCardNode) {
    return (
      <div className={`graph-canvas${maximized ? ' is-maximized' : ''}`} data-shortcut-scope="canvas" tabIndex={-1} ref={box}>
        <CodeCardBoard
          projectId={projectId}
          seedNode={seedCardNode}
          graphNodes={view.raw}
          graphEdges={view.rawEdges}
          onOpenCode={onOpenCode}
          onSelectNode={onSelect}
          onClose={() => setCodeCardsMode(false)}
        />
      </div>
    )
  }

  const canvasStyle = insetRight > 0 ? ({ '--graph-inset-right': `${insetRight}px` } as CSSProperties) : undefined
  const lastBackEntry = focusBackStack.length > 0 ? focusBackStack[focusBackStack.length - 1] : null

  return (
    <div className={`graph-canvas${maximized ? ' is-maximized' : ''}`} data-shortcut-scope="canvas" tabIndex={-1} ref={box} style={canvasStyle} aria-busy={loading && !error}>
      {toolbar}
      {showFilterBar && (
        <div className="graph-filter-bar" role="toolbar" aria-label={tr('Bộ lọc đồ thị')}>
          <div className="graph-filter-group">
            {filterCounts.kinds.size > 0 && (
              <button
                type="button"
                className={`graph-filter-chip${kindFilter.size === 0 ? ' active' : ''}`}
                aria-pressed={kindFilter.size === 0}
                onClick={() => setKindFilter(new Set())}
              >
                <span>{tr('Tất cả')}</span>
                <span className="graph-filter-count tabular-num">{view?.raw.size ?? 0}</span>
              </button>
            )}
            {[...filterCounts.kinds.entries()].map(([kind, count]) => {
              const active = kindFilter.has(kind)
              return (
                <button
                  key={`k:${kind}`}
                  type="button"
                  className={`graph-filter-chip${active ? ' active' : ''}`}
                  aria-pressed={active}
                  onClick={() => toggleKind(kind)}
                >
                  <span>{kindLabel(kind)}</span>
                  <span className="graph-filter-count tabular-num">{count}</span>
                </button>
              )
            })}
          </div>
          {filterCounts.edgeTypes.size > 0 && (
            <div className="graph-filter-group">
              {[...filterCounts.edgeTypes.entries()].map(([type, count]) => {
                const active = edgeTypeFilter.has(type)
                return (
                  <button
                    key={`e:${type}`}
                    type="button"
                    className={`graph-filter-chip mono${active ? ' active' : ''}`}
                    aria-pressed={active}
                    onClick={() => toggleEdgeType(type)}
                  >
                    <span>{type}</span>
                    <span className="graph-filter-count tabular-num">{count}</span>
                  </button>
                )
              })}
            </div>
          )}
          {filterCounts.confidences.size > 0 && (
            <div className="graph-filter-group">
              {CONFIDENCE_LEVELS.filter((lvl) => (filterCounts.confidences.get(lvl) ?? 0) > 0).map((lvl) => {
                const count = filterCounts.confidences.get(lvl) ?? 0
                const active = confidenceFilter.has(lvl)
                return (
                  <button
                    key={`c:${lvl}`}
                    type="button"
                    className={`graph-filter-chip is-${lvl.toLowerCase()}${active ? ' active' : ''}`}
                    aria-pressed={active}
                    onClick={() => toggleConfidence(lvl)}
                  >
                    <span>{lvl}</span>
                    <span className="graph-filter-count tabular-num">{count}</span>
                  </button>
                )
              })}
            </div>
          )}
          {filterCounts.communities.size > 0 && (
            <label className="graph-filter-community">
              <select
                aria-label={tr('Lọc theo cộng đồng Leiden')}
                value={communityFilter ?? ''}
                onChange={(e) => setCommunityFilter(e.target.value === '' ? null : Number(e.target.value))}
              >
                <option value="">{tr('Mọi cộng đồng ({n})', { n: filterCounts.communities.size })}</option>
                {[...filterCounts.communities.entries()]
                  .sort((a, b) => b[1].count - a[1].count || a[0] - b[0])
                  .map(([cid, meta]) => (
                    <option key={cid} value={cid}>
                      {(meta.label ?? vi.map.community(cid))} ({meta.count})
                    </option>
                  ))}
              </select>
            </label>
          )}
          {hasActiveFilter && (
            <button type="button" className="graph-filter-reset link small" onClick={clearFilters}>
              {tr('Xoá bộ lọc')}
            </button>
          )}
        </div>
      )}
      {filtered?.focusSummary && (
        <div
          className="graph-focus-banner"
          role="status"
        >
          <span className="focus-in">{tr('Gọi tới ({n})', { n: filtered.focusSummary.callers })}</span>
          <span aria-hidden="true"> ──▶ </span>
          <strong>{filtered.focusSummary.activeLabel}</strong>
          <span aria-hidden="true"> ──▶ </span>
          <span className="focus-out">{tr('Phụ thuộc ({n})', { n: filtered.focusSummary.deps })}</span>
          {activeFocusNode?.file && focusCode.text != null && (
            <button type="button" className="btn-action" style={{ marginLeft: 8 }} onClick={copyFocusCodeWithPath}>
              {focusCopied ? tr('Đã sao chép') : tr('Sao chép kèm đường dẫn')}
            </button>
          )}
        </div>
      )}
      {focusMode && (focusExplainError || focusNavError) && (
        <p role="alert" className="error small" style={{ margin: '6px 10px 0' }}>
          {msgText((focusNavError ?? focusExplainError) as Message)}
        </p>
      )}
      {focusMode && focusColumns && activeFocusNode && (
        <section
          className="focus-three-column-board"
          aria-label={tr('Đọc tập trung 3 cột')}
        >
          <section
            className="focus-col focus-col-callers"
            aria-label={tr('Gọi tới')}
            style={{ display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'auto', border: '1px solid var(--color-border)', borderRadius: 8, padding: 8, gap: 6 }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong className="focus-in small">{tr('Gọi tới ({n})', { n: focusColumns.callers.length })}</strong>
            </div>
            {focusColumns.callers.length === 0 ? (
              <p className="muted small">{tr('Không có hàm gọi tới.')}</p>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
                {focusColumns.callers.slice(0, callerLimit).map((item) => (
                  <li key={item.key} style={{ display: 'grid', gap: 3, padding: '6px 8px', borderRadius: 6, border: '1px solid var(--color-border)' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
                      <button
                        type="button"
                        className="link"
                        onClick={() => {
                          const backEntry: FocusBackEntry | null = activeFocusId && activeFocusNode
                            ? {
                                nodeId: activeFocusId,
                                label: activeFocusNode.label,
                                siteKey: activeFocusSelection?.siteKey ?? null,
                                line: activeFocusSelection?.line ?? null,
                                col: activeFocusSelection?.col ?? null
                              }
                            : null
                          void focusNodeById(item.nodeId, item.node, undefined, backEntry)
                        }}
                      >
                        {item.label}
                      </button>
                      {item.isMutual && <span className="flow-control-badge">A ↔ B</span>}
                      {item.isSelf && <span className="flow-control-badge">{tr('Đệ quy')}</span>}
                    </div>
                    <div className="muted small mono" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                      <span>{item.edge.type}</span>
                      {item.line != null && <span>{`L${item.line}${item.col ? `:${item.col}` : ''}`}</span>}
                      {item.edge.confidence && (
                        <span className={`confidence-badge is-${item.edge.confidence.toLowerCase()}`}>{item.edge.confidence}</span>
                      )}
                      <button
                        type="button"
                        className="link small"
                        onClick={() => setSelectedEdge({
                          edge: item.edge,
                          sourceNode: item.node,
                          targetNode: activeFocusNode
                        })}
                      >
                        {tr('Bằng chứng')}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {focusColumns.hasMoreCallers && (
              <button
                type="button"
                className="btn-action"
                onClick={() => {
                  setCallerLimit((n) => n + FOCUS_COL_PAGE_SIZE)
                  if (focusExplainLimit == null && focusExplain?.groups.some((g) => g.direction === 'in' && g.total > g.nodes.length)) {
                    setFocusExplainLimit(200)
                  }
                }}
              >
                {tr('Xem thêm')}
              </button>
            )}
          </section>

          <FocusPinnedCodeCard
            node={activeFocusNode}
            code={focusCode.text}
            startLine={focusCode.start}
            loading={focusCode.loading}
            error={focusCode.error}
            callSites={focusColumns.callSites}
            selectedSiteKey={activeFocusSelection?.siteKey ?? null}
            highlightedLine={activeFocusSelection?.line ?? null}
            highlightedCol={activeFocusSelection?.col ?? null}
            partialExtractionWarning={focusCode.warning}
            canGoBack={focusBackStack.length > 0}
            backLabel={lastBackEntry ? `${lastBackEntry.label}${lastBackEntry.line != null ? ` (L${lastBackEntry.line}:${lastBackEntry.col ?? 1})` : ''}` : null}
            onSelectCallSite={handleSelectFocusCallSite}
            onOpenDefinition={handleOpenFocusDefinition}
            onGoBack={() => { void handleFocusGoBack() }}
            onOpenCode={onOpenCode}
            onInspectEdge={(edge) => setSelectedEdge({
              edge,
              sourceNode: activeFocusNode,
              targetNode: view?.raw.get(edge.target) ?? null
            })}
          />

          <section
            className="focus-col focus-col-callees"
            aria-label={tr('Được gọi')}
            style={{ display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'auto', border: '1px solid var(--color-border)', borderRadius: 8, padding: 8, gap: 6 }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong className="focus-out small">{tr('Được gọi ({n})', { n: focusColumns.callees.length })}</strong>
            </div>
            {focusColumns.callees.length === 0 ? (
              <p className="muted small">{tr('Không có hàm được gọi.')}</p>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
                {focusColumns.callees.slice(0, calleeLimit).map((item, idx) => {
                  const callSite: FocusCallSiteItem | undefined = item.line != null && item.line > 0
                    ? {
                        key: item.key,
                        order: item.edge.call_order ?? idx,
                        line: item.line,
                        col: item.col && item.col > 0 ? item.col : 1,
                        targetId: item.nodeId,
                        targetLabel: item.label,
                        controlLabel: item.edge.control_label ?? null,
                        edge: item.edge
                      }
                    : undefined
                  return (
                    <li key={item.key} style={{ display: 'grid', gap: 3, padding: '6px 8px', borderRadius: 6, border: '1px solid var(--color-border)' }}>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
                        {callSite ? (
                          <button
                            type="button"
                            className={`link${activeFocusSelection?.siteKey === callSite.key ? ' current' : ''}`}
                            aria-pressed={activeFocusSelection?.siteKey === callSite.key}
                            onClick={() => handleSelectFocusCallSite(callSite)}
                          >
                            {`#${idx + 1} · ${item.label} · L${callSite.line}:${callSite.col}`}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="link"
                            onClick={() => handleOpenFocusDefinition(item.nodeId)}
                          >
                            {item.label}
                          </button>
                        )}
                        {item.isMutual && <span className="flow-control-badge">A ↔ B</span>}
                        {item.isSelf && <span className="flow-control-badge">{tr('Đệ quy')}</span>}
                      </div>
                      <div className="muted small mono" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                        <span>{item.edge.type}</span>
                        {item.edge.confidence && (
                          <span className={`confidence-badge is-${item.edge.confidence.toLowerCase()}`}>{item.edge.confidence}</span>
                        )}
                        <button
                          type="button"
                          className="link small"
                          onClick={() => handleOpenFocusDefinition(item.nodeId, callSite)}
                        >
                          {tr('Mở định nghĩa')}
                        </button>
                        <button
                          type="button"
                          className="link small"
                          onClick={() => setSelectedEdge({
                            edge: item.edge,
                            sourceNode: activeFocusNode,
                            targetNode: item.node
                          })}
                        >
                          {tr('Bằng chứng')}
                        </button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
            {focusColumns.hasMoreCallees && (
              <button
                type="button"
                className="btn-action"
                onClick={() => {
                  setCalleeLimit((n) => n + FOCUS_COL_PAGE_SIZE)
                  if (focusExplainLimit == null && focusExplain?.groups.some((g) => g.direction === 'out' && (g.total > g.nodes.length || g.more_by_file.length > 0))) {
                    setFocusExplainLimit(200)
                  }
                }}
              >
                {tr('Xem thêm')}
              </button>
            )}
          </section>
        </section>
      )}
      {hoverNodeInfo && (
        <div className="graph-hover-card" role="tooltip">
          <div className="graph-hover-head">
            <strong>{escapeDisplayIdentifier(hoverNodeInfo.node.label)}</strong>
            <span className="kind" style={{ color: kindStyle(hoverNodeInfo.node.kind).color }}>{kindLabel(hoverNodeInfo.node.kind)}</span>
          </div>
          {hoverNodeInfo.node.file && (
            <div className="mono muted small">
              {escapeDisplayIdentifier(hoverNodeInfo.node.file)}{hoverNodeInfo.node.line_start ? `:${hoverNodeInfo.node.line_start}` : ''}
            </div>
          )}
          {hoverNodeInfo.community && <div className="muted small">{escapeDisplayIdentifier(hoverNodeInfo.community)}</div>}
          <div className="graph-hover-dirs small">
            <span className="hover-dir-in">← {tr('{n} gọi tới', { n: hoverNodeInfo.inCount })}</span>
            <span className="hover-dir-out">→ {tr('{n} phụ thuộc', { n: hoverNodeInfo.outCount })}</span>
          </div>
        </div>
      )}
      {selectedEdge && (
        <div
          className="inspector edge-evidence-overlay"
          style={{
            left: 'auto',
            right: Math.max(16, insetRight + 16),
            top: 'auto',
            bottom: 16,
            width: 320,
            maxHeight: '55%',
            overflow: 'auto',
            zIndex: 14
          }}
        >
          <EdgeEvidenceDrawer
            projectId={projectId}
            edge={selectedEdge.edge}
            sourceNode={selectedEdge.sourceNode}
            targetNode={selectedEdge.targetNode}
            onOpenCode={onOpenCode}
            onClose={() => setSelectedEdge(null)}
          />
        </div>
      )}
      {error && <CanvasState kind="error" message={msgText(error)} onRetry={() => setRetry((n) => n + 1)} />}
      {!view && !error && <CanvasState kind="loading" message={tr('Đang tải đồ thị…')} />}
      {view?.raw.size === 0 && <CanvasState kind="empty" message={tr('Không có nút trong vùng đã chọn.')} />}
      {view && view.raw.size > 0 && filtered && filtered.keptNodes.length === 0 && (
        <div className="canvas-state" data-state="empty">
          <div className="canvas-state-content">
            <p>{tr('Không có nút nào khớp bộ lọc hiện tại.')}</p>
            {hasActiveFilter && <button type="button" onClick={clearFilters}>{tr('Xoá bộ lọc')}</button>}
          </div>
        </div>
      )}
      {view?.truncated && (
        <p role="status" className="muted">
          {view.total != null ? vi.graph.truncatedOf(view.raw.size, view.total) : vi.graph.truncated}
        </p>
      )}
      {view && filtered && filtered.keptNodes.length > 0 && listMode && (
        <section
          className="graph-keyboard-list"
          role="region"
          aria-label={tr('Danh sách đồ thị bàn phím')}
          style={{
            padding: '10px 14px',
            borderBottom: '1px solid var(--color-border)',
            background: 'var(--color-surface)',
            maxHeight: 220,
            overflow: 'auto'
          }}
        >
          <ul role="listbox" aria-label={tr('Các nút trong lát cắt')} style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 4 }}>
            {filtered.keptNodes.map((n, idx) => (
              <li key={n.id}>
                <button
                  type="button"
                  ref={(el) => { listRowRefs.current[idx] = el }}
                  role="option"
                  aria-selected={n.id === activeFocusId}
                  className="link"
                  onKeyDown={(e: KeyboardEvent<HTMLButtonElement>) => {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault()
                      listRowRefs.current[Math.min(filtered.keptNodes.length - 1, idx + 1)]?.focus()
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault()
                      listRowRefs.current[Math.max(0, idx - 1)]?.focus()
                    }
                  }}
                  onClick={() => {
                    onSelect?.(n)
                    if (!effectiveOverlay && n.id !== center) {
                      pushCameraSnapshot({ selection: center })
                      setInternalRestoreViewport(null)
                      setCenter(n.id)
                    }
                  }}
                >
                  {`${escapeDisplayIdentifier(n.label)} · ${kindLabel(n.kind)}`}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {view && filtered && filtered.keptNodes.length > 0 && (
        <ReactFlow
          className="dot-graph"
          data-dense={denseHover || undefined}
          data-edge-hash={rawEdgeHash}
          colorMode={theme}
          nodes={nodes}
          edges={edges}
          nodeTypes={dotNodeTypes}
          edgeTypes={dotEdgeTypes}
          onNodeMouseEnter={(_, n) => setHover(n.id)}
          onNodeMouseLeave={() => setHover(null)}
          onNodeClick={onNodeClick}
          onEdgeClick={onEdgeClick}
          onNodeContextMenu={onContextMenu}
          onSelectionChange={handleSelectionChange}
          onPaneClick={() => {
            setSelectedEdge(null)
            onPaneClick?.()
          }}
          nodesDraggable={false}
          minZoom={0.2}
          proOptions={{ hideAttribution: true }}
        >
          <Background />
          <Controls showInteractive={false} aria-label={tr('Điều khiển sơ đồ')} />
          <GraphViewportBridge onViewportReady={handleInternalViewportReady} restoreViewport={internalRestoreViewport ?? restoreViewport} />
          {(() => {
            const activeRestore = internalRestoreViewport ?? restoreViewport
            if (activeRestore) {
              return (
                <AutoFit
                  insetRight={insetRight}
                  refit="until-user-moves"
                  resetKey={`restore:${activeRestore.seq}`}
                  initialViewport={activeRestore}
                />
              )
            }
            return (
              <AutoFit
                insetRight={insetRight}
                refit="until-user-moves"
                resetKey={`${effectiveOverlay ? 'overlay' : center}:${focusMode ? 'focus' : 'full'}:${isolatedNodeId ?? 'all'}`}
              />
            )
          })()}
        </ReactFlow>
      )}
    </div>
  )
}
