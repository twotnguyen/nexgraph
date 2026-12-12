import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Graph from 'graphology'
import forceAtlas2 from 'graphology-layout-forceatlas2'
import type Sigma from 'sigma'
import type { MapEdge, MapNode } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { DIFF_BADGE_HEX, type DiffBadgeKind } from '../../shared/lib/diffOverlay'
import { useThemeId } from '../../shared/lib/useTheme'
import { communityColor, edgeSize, nodeSize, PALETTE } from './mapStyle'

export const FA2_ITERATIONS = 100
export const labelThresholdFor = (nodeCount: number): number => (nodeCount <= 50 ? 0 : 6)
const fa2IterationsFor = (nodeCount: number): number => (nodeCount > 3000 ? 30 : nodeCount > 1000 ? 60 : FA2_ITERATIONS)
const TOKEN_PALETTE = ['--blue', '--teal', '--violet', '--magenta', '--amber', '--green', '--orange', '--blue', '--orange', '--color-muted']
const edgeId = (source: string, target: string) => `${source}\0${target}`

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

interface Props {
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
  onNodeClick: (id: string) => void
  onEdgeClick: (source: string, target: string) => void
  onStageClick: () => void
  /** Gọi khi không khởi tạo được WebGL. */
  onUnsupported: () => void
}

/** Toàn bộ mã sigma/graphology của thẻ Bản đồ và Graph chung nằm ở đây (jsdom không có WebGL nên các test khác mock component này). */
export function SigmaView({
  nodes,
  edges,
  visibleEdges = edges,
  dimmed,
  diffHighlights,
  focusNodeId = null,
  showCommunityHulls,
  onNodeClick,
  onEdgeClick,
  onStageClick,
  onUnsupported
}: Props) {
  const theme = useThemeId()
  const box = useRef<HTMLDivElement>(null)
  const hullCanvasRef = useRef<HTMLCanvasElement>(null)
  const [initializing, setInitializing] = useState(true)
  const hasCommunities = useMemo(() => {
    const set = new Set<number>()
    for (const n of nodes) {
      if (n.community != null) set.add(n.community)
    }
    return set.size > 0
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
  const focusRef = useRef(focusNodeId)
  focusRef.current = focusNodeId
  const sigmaRef = useRef<Sigma | null>(null)
  const graphRef = useRef<Graph | null>(null)
  const colorsRef = useRef<ReturnType<typeof colorsFor> | null>(null)
  const visible = useRef(new Map<string, { weight: number; isHttp: boolean }>())
  const edgeMeta = useMemo(
    () => new Map(visibleEdges.map((e) => [edgeId(e.source, e.target), { weight: e.weight, isHttp: Boolean(e.types.HTTP_CALLS || e.types.HANDLES) }])),
    [visibleEdges]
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
    if (w === 0 || h === 0 || !hullsEnabledRef.current || !sigma || !graph || typeof sigma.graphToViewport !== 'function') {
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

    const groups = new Map<number, Point2D[]>()
    graph.forEachNode((nodeId, attrs) => {
      if (dimmedRef.current?.has(nodeId)) return
      const cid = attrs.community as number | null | undefined
      if (cid == null) return
      const vp = sigma.graphToViewport({ x: Number(attrs.x ?? 0), y: Number(attrs.y ?? 0) })
      if (!Number.isFinite(vp.x) || !Number.isFinite(vp.y)) return
      const bucket = groups.get(cid) ?? []
      bucket.push({ x: vp.x, y: vp.y })
      groups.set(cid, bucket)
    })

    const palette = colorsRef.current?.palette ?? PALETTE
    const fallback = colorsRef.current?.edge ?? '#8693a4'
    for (const [cid, pts] of groups.entries()) {
      if (pts.length === 0) continue
      const color = communityColor(cid, palette, fallback)
      ctx.save()
      ctx.fillStyle = color
      ctx.strokeStyle = color
      if (pts.length === 1) {
        ctx.beginPath()
        ctx.arc(pts[0].x, pts[0].y, 24, 0, Math.PI * 2)
        ctx.globalAlpha = 0.12
        ctx.fill()
        ctx.globalAlpha = 0.35
        ctx.lineWidth = 1.25
        ctx.stroke()
      } else if (pts.length === 2) {
        ctx.beginPath()
        ctx.moveTo(pts[0].x, pts[0].y)
        ctx.lineTo(pts[1].x, pts[1].y)
        ctx.lineCap = 'round'
        ctx.lineWidth = 34
        ctx.globalAlpha = 0.12
        ctx.stroke()
      } else {
        const hull = padConvexHull(computeConvexHull(pts), 22)
        if (hull.length >= 3) {
          ctx.beginPath()
          ctx.moveTo(hull[0].x, hull[0].y)
          for (let i = 1; i < hull.length; i++) ctx.lineTo(hull[i].x, hull[i].y)
          ctx.closePath()
          ctx.lineJoin = 'round'
          ctx.globalAlpha = 0.12
          ctx.fill()
          ctx.globalAlpha = 0.42
          ctx.lineWidth = 1.5
          ctx.stroke()
        }
      }
      ctx.restore()
    }
  }, [])

  useEffect(() => {
    if (!box.current) return
    setInitializing(true)
    const graph = new Graph({ type: 'directed', multi: false })
    graphRef.current = graph
    nodes.forEach((n, i) => {
      const angle = (2 * Math.PI * i) / Math.max(nodes.length, 1)
      const ring = 1 + (n.community ?? 0) % 10
      graph.addNode(n.id, {
        x: Math.cos(angle) * ring,
        y: Math.sin(angle) * ring,
        size: nodeSize(n.files),
        label: n.label,
        community: n.community,
        color: communityColor(n.community)
      })
    })
    const edgeKey = new Map<string, [string, string]>()
    for (const e of edges) {
      if (!graph.hasNode(e.source) || !graph.hasNode(e.target) || graph.hasDirectedEdge(e.source, e.target)) continue
      const k = graph.addDirectedEdge(e.source, e.target, { size: edgeSize(e.weight) })
      edgeKey.set(k, [e.source, e.target])
    }
    if (graph.order > 1) forceAtlas2.assign(graph, { iterations: fa2IterationsFor(graph.order), settings: forceAtlas2.inferSettings(graph) })

    let cancelled = false
    const smallGraph = nodes.length <= 50
    const labelRenderedSizeThreshold = labelThresholdFor(nodes.length)
    // sigma nạp lúc chạy: nó đọc WebGL2RenderingContext ngay khi import nên không thể import tĩnh (jsdom, build không có WebGL).
    void Promise.all([import('sigma'), import('sigma/rendering')]).then(([{ default: SigmaCtor }, { drawDiscNodeLabel }]) => {
      if (cancelled || !box.current) return
      const colors = colorsFor(box.current)
      colorsRef.current = colors
      let sigma: Sigma
      try {
        let hovered: string | null = null
        sigma = new SigmaCtor(graph, box.current, {
          renderEdgeLabels: false,
          labelRenderedSizeThreshold,
          labelDensity: smallGraph ? 1 : 0.25,
          labelGridCellSize: smallGraph ? 40 : 80,
          stagePadding: 56,
          enableEdgeEvents: true,
          labelColor: { color: colors.text },
          // Nhãn khi rê chuột: sigma mặc định vẽ nền trắng, không hợp theme tối → vẽ nền bằng màu bề mặt.
          defaultDrawNodeHover: (ctx, data, settings) => {
            if (!data.label) return
            ctx.font = `${settings.labelWeight} ${settings.labelSize}px ${settings.labelFont}`
            const h = Math.max(settings.labelSize + 8, data.size * 2 + 4)
            ctx.fillStyle = colorsRef.current?.surface ?? colors.surface
            ctx.shadowColor = 'rgba(0, 0, 0, 0.35)'
            ctx.shadowBlur = 8
            ctx.beginPath()
            ctx.roundRect(data.x - data.size - 2, data.y - h / 2, ctx.measureText(data.label).width + data.size * 2 + 12, h, 6)
            ctx.fill()
            ctx.shadowBlur = 0
            drawDiscNodeLabel(ctx, data, settings)
          },
          nodeReducer: (node, data) => {
            const focused = focusRef.current === node
            const diff = diffRef.current?.[node]
            const near = hovered && (node === hovered || graph.hasEdge(hovered, node) || graph.hasEdge(node, hovered))
            const off = !focused && ((dimmedRef.current?.has(node) ?? false) || (hovered != null && !near))
            const palette = colorsRef.current ?? colors
            if (focused) return { ...data, color: palette.focus, size: Math.max((data.size as number) ?? 6, 9), forceLabel: true, zIndex: 2 }
            if (diff && !off) {
              return { ...data, color: DIFF_BADGE_HEX[diff], size: Math.max((data.size as number) ?? 6, 7.5), forceLabel: smallGraph || diff === 'gap' || diff === 'changed', zIndex: 1 }
            }
            const color = communityColor(graph.getNodeAttribute(node, 'community'), palette.palette, palette.edge)
            return off ? { ...data, color: palette.muted, label: null, forceLabel: false } : { ...data, color, ...(smallGraph ? { forceLabel: true } : {}) }
          },
          edgeReducer: (edge, data) => {
            const [s, t] = edgeKey.get(edge) ?? ['', '']
            const meta = visible.current.get(edgeId(s, t))
            const off = meta === undefined || (dimmedRef.current?.has(s) ?? false) || (dimmedRef.current?.has(t) ?? false) ||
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
        sigma.on('clickNode', ({ node }) => cb.current.onNodeClick(node))
        sigma.on('clickEdge', ({ edge }) => {
          const ends = edgeKey.get(edge)
          if (ends) cb.current.onEdgeClick(ends[0], ends[1])
        })
        sigma.on('clickStage', () => cb.current.onStageClick())
        sigma.on('afterRender', drawHulls)
      } catch {
        setInitializing(false)
        cb.current.onUnsupported()
        return
      }
      sigmaRef.current = sigma
      setInitializing(false)
      drawHulls()
    }).catch(() => {
      if (!cancelled) {
        setInitializing(false)
        cb.current.onUnsupported()
      }
    })
    return () => {
      cancelled = true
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
  }, [nodes, edges, drawHulls])

  useEffect(() => {
    void dimmed
    void diffHighlights
    void edgeMeta
    void focusNodeId
    void hullsEnabled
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
  }, [dimmed, diffHighlights, edgeMeta, focusNodeId, hullsEnabled, drawHulls])

  useEffect(() => {
    void theme
    if (!box.current) return
    const colors = colorsFor(box.current)
    colorsRef.current = colors
    sigmaRef.current?.setSetting('labelColor', { color: colors.text })
    sigmaRef.current?.scheduleRefresh()
    drawHulls()
  }, [theme, drawHulls])

  const zoomIn = () => { void sigmaRef.current?.getCamera().animatedZoom({ factor: 1.5, duration: 180 }) }
  const zoomOut = () => { void sigmaRef.current?.getCamera().animatedUnzoom({ factor: 1.5, duration: 180 }) }
  const fitView = () => { void sigmaRef.current?.getCamera().animatedReset({ duration: 200 }) }

  return (
    <div className="map-stage">
      <canvas ref={hullCanvasRef} className="map-hull-canvas" data-testid="community-hulls-canvas" data-active={hullsEnabled ? '1' : '0'} aria-hidden="true" />
      <div ref={box} className="map-canvas" data-testid="sigma" />
      {initializing && (
        <div className="map-loading" role="status" aria-label={tr('Đang khởi tạo bản đồ…')}>
          <span className="map-spinner" aria-hidden="true" />
          <span>{tr('Đang khởi tạo bản đồ…')}</span>
        </div>
      )}
      {!initializing && (
        <div className="map-controls" role="group" aria-label={tr('Điều khiển thu phóng bản đồ')}>
          {hasCommunities && showCommunityHulls === undefined && (
            <button
              type="button"
              className={`map-control-hulls${hullsEnabled ? ' active' : ''}`}
              aria-pressed={hullsEnabled}
              title={tr('Bật hoặc tắt bao lồi bán trong suốt quanh từng cộng đồng Leiden')}
              onClick={() => setLocalHulls((v) => !v)}
            >
              {tr('Vùng cộng đồng')}
            </button>
          )}
          <button type="button" aria-label={tr('Phóng to')} title={tr('Phóng to')} onClick={zoomIn}>+</button>
          <button type="button" aria-label={tr('Thu nhỏ')} title={tr('Thu nhỏ')} onClick={zoomOut}>−</button>
          <button type="button" className="map-control-fit" aria-label={tr('Vừa màn hình')} title={tr('Vừa màn hình')} onClick={fitView}>
            {tr('Vừa màn hình')}
          </button>
        </div>
      )}
    </div>
  )
}
