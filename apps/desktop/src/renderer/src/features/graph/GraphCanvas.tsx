import { Background, Controls, ReactFlow, type Edge, type Node } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import type { GraphEdge, GraphNode, Neighborhood } from '@nexgraph/contracts/graph-types'
import { layoutDiagram } from '../architecture/layout/elkLayoutService'
import { tr, vi } from '../../i18n/strings'
import { useTheme } from '../../shared/lib/useTheme'
import { useLocale } from '../../shared/lib/locale'
import { AutoFit } from '../../shared/ui/AutoFit'
import { CanvasState } from '../../shared/ui/CanvasState'
import { BOX_H, BOX_W, dotEdge, dotEdgeTypes, dotNodeTypes, dotSize, radialLayout, type DotData } from '../../shared/ui/dotGraph'
import { HIGHLIGHT_COLORS, kindLabel, kindStyle, type HighlightKind } from './kindStyle'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'

const LIMIT = 2000 // không bao giờ vẽ quá ~2.000 nút (spec §5.9)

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

interface View { boxes: boolean; pos: Record<string, { x: number; y: number }>; size: Record<string, number>; edges: Edge[]; raw: Map<string, GraphNode>; truncated: boolean; total?: number | null }

/** Tâm thay thế khi không có nút gốc: nút có bậc cao nhất trong báo cáo, bỏ qua nút khái niệm (thư viện ngoài) nếu có nút mã. */
export async function fallbackRoot(projectId: string): Promise<string | null> {
  try {
    const gods = (await window.nexgraph.graph.report(projectId)).god_nodes ?? []
    return (gods.find((g) => g.node.kind !== 'concept') ?? gods[0])?.node.id ?? null
  } catch {
    return null // không có báo cáo: giữ lỗi gốc cho người dùng thấy
  }
}

export function GraphCanvas({ projectId, revision = 0, startNodeId, focusNodeId, onSelect, highlights, onNodeContextMenu, overlay, onClearOverlay, onBackToRoot, onPaneClick, hideBackToRoot, insetRight = 0 }: Props) {
  const theme = useTheme()
  const locale = useLocale()
  const [center, setCenter] = useState(focusNodeId ?? startNodeId)
  const [view, setView] = useState<View | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [retry, setRetry] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<string | null>(null) // nút đang rê chuột: làm nổi nó và láng giềng
  const focusNodeRef = useRef(focusNodeId)
  focusNodeRef.current = focusNodeId

  useEffect(() => {
    void projectId
    setCenter(focusNodeRef.current ?? startNodeId)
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
      setView({
        raw: new Map(hood.nodes.map((n) => [n.id, n])),
        truncated: 'truncated' in hood && hood.truncated === true,
        total: 'total' in hood && typeof hood.total === 'number' ? hood.total : null,
        boxes,
        pos,
        size,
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
  // Khi rê chuột vào một nút: nút đó, láng giềng và các cạnh nối giữ nguyên, phần còn lại mờ đi.
  const near = useMemo(() => {
    if (!hover || !view) return null
    const ids = new Set([hover])
    for (const e of view.edges) {
      if (e.source === hover) ids.add(e.target)
      if (e.target === hover) ids.add(e.source)
    }
    return ids
  }, [hover, view])
  const nodes = useMemo<Node<DotData>[]>(
    () => {
      void locale
      if (!view) return []
      const stepping = !!highlights && Object.values(highlights).some((v) => v === 'current' || v === 'visited')
      return [...view.raw.values()].map((n) => {
        // Ở thẻ Luồng (`current`/`visited`), chỉ tô đúng bước hiện tại và bước đã qua; bước sắp tới giữ trung tính.
        // Ở overlay đường đi / AI tô sáng, tô nổi mọi nút trong overlay nhưng vẫn ưu tiên highlight riêng (vd. `changed`).
        const h = highlights?.[n.id] ?? (overlay && !stepping ? 'current' : undefined)
        const size = view.boxes ? BOX_W : view.size[n.id]
        return {
          id: n.id,
          type: view.boxes ? 'box' : 'dot',
          className: near && !near.has(n.id) ? 'dim' : undefined,
          position: view.pos[n.id] ?? { x: 0, y: 0 },
          initialWidth: size,
          initialHeight: view.boxes ? BOX_H : size,
          data: {
            label: n.label, sub: kindLabel(n.kind), size,
            color: h ? HIGHLIGHT_COLORS[h] : kindStyle(n.kind).color,
            tag: h && h !== 'current' && h !== 'visited' ? vi.changes.tag[h] : undefined,
            strong: (!overlay && n.id === center) || (overlay != null && !stepping) || h === 'changed' || h === 'gap' || h === 'current'
          }
        }
      })
    },
    [view, highlights, center, near, overlay, locale]
  )
  const edges = useMemo<Edge[]>(
    () => (view && hover ? view.edges.map((e) => (e.source === hover || e.target === hover ? { ...e, className: 'lit' } : { ...e, className: 'dim' })) : view?.edges ?? []),
    [view, hover]
  )
  // Fix #9: khi nút trung tâm (god node) có hàng chục/hàng trăm cạnh, ẩn nhãn cạnh đồng loạt khi rê chuột
  // để tránh đám mây chữ đè nhau; cạnh vẫn nổi đậm và hiện nhãn khi rê trực tiếp lên cạnh đó.
  const denseHover = useMemo(() => {
    if (!view || !hover) return false
    let lit = 0
    for (const e of view.edges) {
      if (e.source === hover || e.target === hover) lit++
      if (lit > 12) return true
    }
    return false
  }, [view, hover])
  const toolbar = useMemo(
    () => {
      void locale
      const showBack = !hideBackToRoot && !(overlay && !onClearOverlay && !onBackToRoot)
      const showClear = Boolean(overlay && onClearOverlay)
      if (!showBack && !showClear) return null
      return (
        <div className="graph-toolbar">
          {showBack && <button type="button" onClick={() => { onClearOverlay?.(); setCenter(startNodeId); onBackToRoot?.() }}>{vi.graph.backToRoot}</button>}
          {showClear && <button type="button" onClick={onClearOverlay}>{vi.path.clear}</button>}
        </div>
      )
    },
    [startNodeId, overlay, onClearOverlay, onBackToRoot, hideBackToRoot, locale]
  )

  return (
    <div className="graph-canvas" ref={box} aria-busy={!view && !error}>
      {toolbar}
      {error && <CanvasState kind="error" message={msgText(error)} onRetry={() => setRetry((n) => n + 1)} />}
      {!view && !error && <CanvasState kind="loading" message={tr('Đang tải đồ thị…')} />}
      {view?.raw.size === 0 && <CanvasState kind="empty" message={tr('Không có nút trong vùng đã chọn.')} />}
      {view?.truncated && (
        <p role="status" className="muted">
          {view.total != null ? vi.graph.truncatedOf(view.raw.size, view.total) : vi.graph.truncated}
        </p>
      )}
      {view && view.raw.size > 0 && (
        <ReactFlow className="dot-graph" data-dense={denseHover || undefined} colorMode={theme} key={overlay ? 'overlay' : center} nodes={nodes} edges={edges} nodeTypes={dotNodeTypes} edgeTypes={dotEdgeTypes}
          onNodeMouseEnter={(_, n) => setHover(n.id)} onNodeMouseLeave={() => setHover(null)} onNodeClick={onNodeClick} onNodeContextMenu={onContextMenu} onPaneClick={onPaneClick}
          nodesDraggable={false} minZoom={0.2}>
          <Background />
          <Controls showInteractive={false} aria-label={tr('Điều khiển sơ đồ')} />
          <AutoFit insetRight={insetRight} />
        </ReactFlow>
      )}
    </div>
  )
}
