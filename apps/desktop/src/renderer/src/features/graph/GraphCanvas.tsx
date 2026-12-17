import { Background, Controls, MarkerType, ReactFlow, type Edge, type Node } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react'
import type { GraphEdge, GraphNode, Neighborhood, NodeKind } from '@nexgraph/contracts/graph-types'
import { layoutDiagram } from '../architecture/layout/elkLayoutService'
import { tr, vi } from '../../i18n/strings'
import { useTheme } from '../../shared/lib/useTheme'
import { useLocale } from '../../shared/lib/locale'
import { AutoFit } from '../../shared/ui/AutoFit'
import { CanvasState } from '../../shared/ui/CanvasState'
import { BOX_H, BOX_W, dotEdge, dotEdgeTypes, dotNodeTypes, dotSize, radialLayout, type DotData } from '../../shared/ui/dotGraph'
import { HIGHLIGHT_COLORS, kindLabel, kindStyle, type HighlightKind } from './kindStyle'
import { CodeCardBoard } from './CodeCardNode'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'

const LIMIT = 2000 // không bao giờ vẽ quá ~2.000 nút (spec §5.9)
const INCOMING_COLOR = '#06b6d4'
const OUTGOING_COLOR = '#a855f7'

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

interface Props {
  projectId: string
  revision?: number
  startNodeId: string
  /** Khi đổi sang một id khác null thì chuyển tâm sang nút đó (dùng khi mở kết quả tìm kiếm). */
  focusNodeId?: string | null
  onSelect?: (node: GraphNode) => void
  /** Nút cần tô theo vùng ảnh hưởng (id -> loại); vắng mặt thì giao diện như cũ. */
  highlights?: Record<string, HighlightKind>
  /** Chuột phải trên nút (toạ độ màn hình). */
  onNodeContextMenu?: (node: GraphNode, x: number, y: number) => void
  /** Vùng con cần vẽ thay cho láng giềng (đường đi, kết quả Hỏi graph); cạnh được tô nổi. */
  overlay?: { nodes: GraphNode[]; edges: GraphEdge[] } | null
  onClearOverlay?: () => void
  onBackToRoot?: () => void
  onPaneClick?: () => void
  onOpenCode?: (file: string, line: number, lineEnd?: number) => void
  /** Trả danh sách cạnh vừa nạp để NodeInspector hiển thị độ tin cậy từng cạnh. */
  onEdgesLoaded?: (edges: GraphEdge[]) => void
  hideBackToRoot?: boolean
  /** Vùng trống bên phải cần chừa lại cho drawer chi tiết nút (GUI-03). */
  insetRight?: number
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
  rawEdges: GraphEdge[]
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

export function GraphCanvas({
  projectId,
  revision = 0,
  startNodeId,
  focusNodeId,
  onSelect,
  highlights,
  onNodeContextMenu,
  overlay,
  onClearOverlay,
  onBackToRoot,
  onPaneClick,
  onOpenCode,
  onEdgesLoaded,
  hideBackToRoot,
  insetRight = 0
}: Props) {
  const theme = useTheme()
  const locale = useLocale()
  const [center, setCenter] = useState(focusNodeId ?? startNodeId)
  const [view, setView] = useState<View | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [retry, setRetry] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<string | null>(null) // nút đang rê chuột: làm nổi chiều vào (cyan) & chiều ra (tím)
  const [focusMode, setFocusMode] = useState(false) // chế độ Tập trung 1-click [Callers] ──▶ [Active] ──▶ [Dependencies]
  const [codeCardsMode, setCodeCardsMode] = useState(false)
  const [kindFilter, setKindFilter] = useState<Set<string>>(() => new Set())
  const [edgeTypeFilter, setEdgeTypeFilter] = useState<Set<string>>(() => new Set())
  const [confidenceFilter, setConfidenceFilter] = useState<Set<ConfidenceLevel>>(() => new Set())
  const [communityFilter, setCommunityFilter] = useState<number | null>(null)
  const focusNodeRef = useRef(focusNodeId)
  focusNodeRef.current = focusNodeId
  const onEdgesLoadedRef = useRef(onEdgesLoaded)
  onEdgesLoadedRef.current = onEdgesLoaded

  useEffect(() => {
    void projectId
    setCenter(focusNodeRef.current ?? startNodeId)
    setFocusMode(false)
    setCodeCardsMode(false)
    setKindFilter(new Set())
    setEdgeTypeFilter(new Set())
    setConfidenceFilter(new Set())
    setCommunityFilter(null)
  }, [startNodeId, projectId])
  useEffect(() => {
    if (focusNodeId) setCenter(focusNodeId)
  }, [focusNodeId])
  // Có overlay thì không dùng tâm: bước Luồng đổi focus không được dựng lại đồ thị (mất zoom, chạy lại ELK).
  const hoodCenter = overlay ? null : center

  useEffect(() => {
    void revision
    void retry
    let alive = true
    setView(null)
    setError(null)
    setHover(null)
    ;(async () => {
      let hood: Neighborhood | { nodes: GraphNode[]; edges: GraphEdge[] }
      try {
        hood = overlay ?? (await window.nexgraph.graph.neighbors(projectId, { node: hoodCenter ?? '', depth: 1, limit: LIMIT }))
      } catch (err) {
        // Đồ thị nhập từ Graphify không có nút gốc `.#repository`: lấy nút trung tâm nhất (ưu tiên nút mã) làm tâm.
        if (overlay || hoodCenter !== startNodeId || (err as { code?: string } | null)?.code !== 'unknown_node') throw err
        const hub = await fallbackRoot(projectId)
        if (!hub) throw err
        if (alive) setCenter(hub)
        return
      }
      const size = sizes(hood.nodes, hood.edges)
      const boxes = overlay != null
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
      setView({
        raw: new Map(hood.nodes.map((n) => [n.id, n])),
        truncated: 'truncated' in hood && hood.truncated === true,
        total: 'total' in hood && typeof hood.total === 'number' ? hood.total : null,
        boxes,
        pos,
        size,
        rawEdges: hood.edges,
        edges: toFlowEdges(hood.edges, overlay != null, routes)
      })
    })().catch((err: unknown) => alive && setError(errorMsg(err)))
    return () => {
      alive = false
    }
  }, [projectId, hoodCenter, startNodeId, overlay, revision, retry])

  const onNodeClick = useCallback(
    (_: unknown, n: Node) => {
      const raw = view?.raw.get(n.id)
      if (raw) onSelect?.(raw)
      if (!overlay) setCenter(n.id)
    },
    [view, onSelect, overlay]
  )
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
    if (focusNodeId && view.raw.has(focusNodeId)) return focusNodeId
    if (view.raw.has(center)) return center
    return view.raw.keys().next().value ?? null
  }, [view, focusNodeId, center])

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
      confidences.set(e.confidence, (confidences.get(e.confidence) ?? 0) + 1)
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

  // Lọc nút & cạnh theo bộ lọc trực tiếp + chế độ Tập trung 1-click.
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
      if (confidenceFilter.size > 0 && !confidenceFilter.has(raw.confidence)) return false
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

    // Chế độ Tập trung 1-click: [Callers] ──▶ [Active] ──▶ [Dependencies]
    let focusPos: Record<string, { x: number; y: number }> | null = null
    let focusSummary: { callers: number; deps: number; activeLabel: string } | null = null
    if (focusMode && activeFocusId && keptNodeIds.has(activeFocusId)) {
      const callers: string[] = []
      const deps: string[] = []
      const seenCallers = new Set<string>()
      const seenDeps = new Set<string>()
      for (const e of keptEdges) {
        if (e.target === activeFocusId && e.source !== activeFocusId && !seenCallers.has(e.source)) {
          seenCallers.add(e.source)
          callers.push(e.source)
        }
        if (e.source === activeFocusId && e.target !== activeFocusId && !seenDeps.has(e.target)) {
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
      const callerStartY = -((callers.length - 1) * colStepY) / 2
      callers.forEach((id, idx) => { positions[id] = { x: 0, y: callerStartY + idx * colStepY } })
      positions[activeFocusId] = { x: 260, y: 0 }
      const depOnly = deps.filter((id) => !seenCallers.has(id))
      const depStartY = -((depOnly.length - 1) * colStepY) / 2
      depOnly.forEach((id, idx) => { positions[id] = { x: 520, y: depStartY + idx * colStepY } })
      focusSummary = {
        callers: callers.length,
        deps: deps.length,
        activeLabel: view.raw.get(activeFocusId)?.label ?? activeFocusId
      }
    }

    return { keptNodes, keptEdges, focusPos, focusSummary }
  }, [view, kindFilter, edgeTypeFilter, confidenceFilter, communityFilter, activeFocusId, focusMode])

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
      const h = highlights?.[n.id] ?? (overlay && !stepping ? 'current' : undefined)
      const size = useBoxes ? BOX_W : view.size[n.id]
      let hoverClass: string | undefined
      if (hoverState && hover) {
        if (n.id === hover) hoverClass = 'hover-active'
        else if (hoverState.incoming.has(n.id) && hoverState.outgoing.has(n.id)) hoverClass = 'hover-both'
        else if (hoverState.incoming.has(n.id)) hoverClass = 'hover-in'
        else if (hoverState.outgoing.has(n.id)) hoverClass = 'hover-out'
        else hoverClass = 'dim'
      }
      const focusColor = hoverClass === 'hover-in'
        ? INCOMING_COLOR
        : hoverClass === 'hover-out'
          ? OUTGOING_COLOR
          : h ? HIGHLIGHT_COLORS[h] : kindStyle(n.kind).color
      return {
        id: n.id,
        type: useBoxes ? 'box' : 'dot',
        className: hoverClass,
        position: filtered.focusPos?.[n.id] ?? view.pos[n.id] ?? { x: 0, y: 0 },
        initialWidth: size,
        initialHeight: useBoxes ? BOX_H : size,
        data: {
          label: n.label,
          sub: kindLabel(n.kind),
          size,
          color: focusColor,
          tag: h && h !== 'current' && h !== 'visited' ? vi.changes.tag[h] : undefined,
          strong: (!overlay && n.id === center) || (overlay != null && !stepping) || h === 'changed' || h === 'gap' || h === 'current' || n.id === hover
        }
      }
    })
  }, [view, filtered, highlights, center, hover, hoverState, overlay, locale, focusMode])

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

  const toolbar = useMemo(() => {
    void locale
    const showBack = !hideBackToRoot && !(overlay && !onClearOverlay && !onBackToRoot)
    const showClear = Boolean(overlay && onClearOverlay)
    const showInteractive = !hideBackToRoot && Boolean(view && view.raw.size > 0)
    if (!showBack && !showClear && !showInteractive) return null
    return (
      <div className="graph-toolbar">
        {showBack && <button type="button" onClick={() => { onClearOverlay?.(); setFocusMode(false); setCodeCardsMode(false); setCenter(startNodeId); onBackToRoot?.() }}>{vi.graph.backToRoot}</button>}
        {showClear && <button type="button" onClick={onClearOverlay}>{vi.path.clear}</button>}
        {showInteractive && (
          <button
            type="button"
            aria-pressed={focusMode}
            title={tr('Chỉ giữ [Gọi tới] ──▶ [Nút đang chọn] ──▶ [Phụ thuộc]')}
            onClick={() => { setCodeCardsMode(false); setFocusMode((v) => !v) }}
          >
            {tr('Tập trung')}
          </button>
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
  }, [startNodeId, overlay, onClearOverlay, onBackToRoot, hideBackToRoot, locale, view, focusMode, codeCardsMode, seedCardNode])

  const showFilterBar = !hideBackToRoot && !codeCardsMode && Boolean(view && view.raw.size > 0)

  if (codeCardsMode && view && seedCardNode) {
    return (
      <div className="graph-canvas" ref={box}>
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

  return (
    <div className="graph-canvas" ref={box} style={canvasStyle} aria-busy={!view && !error}>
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
        <div className="graph-focus-banner" role="status">
          <span className="focus-in">{tr('Gọi tới ({n})', { n: filtered.focusSummary.callers })}</span>
          <span aria-hidden="true"> ──▶ </span>
          <strong>{filtered.focusSummary.activeLabel}</strong>
          <span aria-hidden="true"> ──▶ </span>
          <span className="focus-out">{tr('Phụ thuộc ({n})', { n: filtered.focusSummary.deps })}</span>
        </div>
      )}
      {hoverNodeInfo && (
        <div className="graph-hover-card" role="tooltip">
          <div className="graph-hover-head">
            <strong>{hoverNodeInfo.node.label}</strong>
            <span className="kind" style={{ color: kindStyle(hoverNodeInfo.node.kind).color }}>{kindLabel(hoverNodeInfo.node.kind)}</span>
          </div>
          {hoverNodeInfo.node.file && (
            <div className="mono muted small">
              {hoverNodeInfo.node.file}{hoverNodeInfo.node.line_start ? `:${hoverNodeInfo.node.line_start}` : ''}
            </div>
          )}
          {hoverNodeInfo.community && <div className="muted small">{hoverNodeInfo.community}</div>}
          <div className="graph-hover-dirs small">
            <span className="hover-dir-in">← {tr('{n} gọi tới', { n: hoverNodeInfo.inCount })}</span>
            <span className="hover-dir-out">→ {tr('{n} phụ thuộc', { n: hoverNodeInfo.outCount })}</span>
          </div>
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
      {view && filtered && filtered.keptNodes.length > 0 && (
        <ReactFlow
          className="dot-graph"
          data-dense={denseHover || undefined}
          colorMode={theme}
          key={`${overlay ? 'overlay' : center}:${focusMode ? 'focus' : 'full'}`}
          nodes={nodes}
          edges={edges}
          nodeTypes={dotNodeTypes}
          edgeTypes={dotEdgeTypes}
          onNodeMouseEnter={(_, n) => setHover(n.id)}
          onNodeMouseLeave={() => setHover(null)}
          onNodeClick={onNodeClick}
          onNodeContextMenu={onContextMenu}
          onPaneClick={onPaneClick}
          nodesDraggable={false}
          minZoom={0.2}
        >
          <Background />
          <Controls showInteractive={false} aria-label={tr('Điều khiển sơ đồ')} />
          <AutoFit insetRight={insetRight} />
        </ReactFlow>
      )}
    </div>
  )
}
