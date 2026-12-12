import { useEffect, useMemo, useRef, useState } from 'react'
import Graph from 'graphology'
import forceAtlas2 from 'graphology-layout-forceatlas2'
import type Sigma from 'sigma'
import type { MapEdge, MapNode } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { useThemeId } from '../../shared/lib/useTheme'
import { communityColor, edgeSize, nodeSize, PALETTE } from './mapStyle'

export const FA2_ITERATIONS = 100
export const labelThresholdFor = (nodeCount: number): number => (nodeCount <= 50 ? 0 : 6)
const fa2IterationsFor = (nodeCount: number): number => (nodeCount > 3000 ? 30 : nodeCount > 1000 ? 60 : FA2_ITERATIONS)
const TOKEN_PALETTE = ['--blue', '--teal', '--violet', '--magenta', '--amber', '--green', '--orange', '--blue', '--orange', '--color-muted']
const edgeId = (source: string, target: string) => `${source}\0${target}`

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
  /** Nút được tô nổi và đưa camera tới (dùng cho kết quả tìm kiếm ở GlobalViewScreen). */
  focusNodeId?: string | null
  onNodeClick: (id: string) => void
  onEdgeClick: (source: string, target: string) => void
  onStageClick: () => void
  /** Gọi khi không khởi tạo được WebGL. */
  onUnsupported: () => void
}

/** Toàn bộ mã sigma/graphology của thẻ Bản đồ và Graph chung nằm ở đây (jsdom không có WebGL nên các test khác mock component này). */
export function SigmaView({ nodes, edges, visibleEdges = edges, dimmed, focusNodeId = null, onNodeClick, onEdgeClick, onStageClick, onUnsupported }: Props) {
  const theme = useThemeId()
  const box = useRef<HTMLDivElement>(null)
  const [initializing, setInitializing] = useState(true)
  const cb = useRef({ onNodeClick, onEdgeClick, onStageClick, onUnsupported })
  cb.current = { onNodeClick, onEdgeClick, onStageClick, onUnsupported }
  const dimmedRef = useRef(dimmed)
  dimmedRef.current = dimmed
  const focusRef = useRef(focusNodeId)
  focusRef.current = focusNodeId
  const sigmaRef = useRef<Sigma | null>(null)
  const colorsRef = useRef<ReturnType<typeof colorsFor> | null>(null)
  const visible = useRef(new Map<string, { weight: number; isHttp: boolean }>())
  const edgeMeta = useMemo(
    () => new Map(visibleEdges.map((e) => [edgeId(e.source, e.target), { weight: e.weight, isHttp: Boolean(e.types.HTTP_CALLS || e.types.HANDLES) }])),
    [visibleEdges]
  )
  visible.current = edgeMeta

  useEffect(() => {
    if (!box.current) return
    setInitializing(true)
    const graph = new Graph({ type: 'directed', multi: false })
    nodes.forEach((n, i) => {
      const angle = (2 * Math.PI * i) / Math.max(nodes.length, 1)
      const ring = 1 + (n.community ?? 0) % 10
      graph.addNode(n.id, { x: Math.cos(angle) * ring, y: Math.sin(angle) * ring, size: nodeSize(n.files),
        label: n.label, community: n.community, color: communityColor(n.community) })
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
            const near = hovered && (node === hovered || graph.hasEdge(hovered, node) || graph.hasEdge(node, hovered))
            const off = !focused && ((dimmedRef.current?.has(node) ?? false) || (hovered != null && !near))
            const palette = colorsRef.current ?? colors
            if (focused) return { ...data, color: palette.focus, size: Math.max((data.size as number) ?? 6, 9), forceLabel: true, zIndex: 2 }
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
          } })
        sigma.on('enterNode', ({ node }) => { hovered = node; sigma.refresh() })
        sigma.on('leaveNode', () => { hovered = null; sigma.refresh() })
        sigma.on('clickNode', ({ node }) => cb.current.onNodeClick(node))
        sigma.on('clickEdge', ({ edge }) => {
          const ends = edgeKey.get(edge)
          if (ends) cb.current.onEdgeClick(ends[0], ends[1])
        })
        sigma.on('clickStage', () => cb.current.onStageClick())
      } catch {
        setInitializing(false)
        cb.current.onUnsupported()
        return
      }
      sigmaRef.current = sigma
      setInitializing(false)
    }).catch(() => {
      if (!cancelled) {
        setInitializing(false)
        cb.current.onUnsupported()
      }
    })
    return () => {
      cancelled = true
      sigmaRef.current?.kill()
      sigmaRef.current = null
    }
  }, [nodes, edges])

  useEffect(() => {
    void dimmed
    void edgeMeta
    void focusNodeId
    const sigma = sigmaRef.current
    if (!sigma) return
    sigma.refresh()
    if (focusNodeId) {
      const display = sigma.getNodeDisplayData(focusNodeId)
      if (display) void sigma.getCamera().animate({ x: display.x, y: display.y, ratio: 0.35 }, { duration: 220 })
    }
  }, [dimmed, edgeMeta, focusNodeId])

  useEffect(() => {
    void theme
    if (!box.current) return
    const colors = colorsFor(box.current)
    colorsRef.current = colors
    sigmaRef.current?.setSetting('labelColor', { color: colors.text })
    sigmaRef.current?.scheduleRefresh()
  }, [theme])

  const zoomIn = () => { void sigmaRef.current?.getCamera().animatedZoom({ factor: 1.5, duration: 180 }) }
  const zoomOut = () => { void sigmaRef.current?.getCamera().animatedUnzoom({ factor: 1.5, duration: 180 }) }
  const fitView = () => { void sigmaRef.current?.getCamera().animatedReset({ duration: 200 }) }

  return (
    <div className="map-stage">
      <div ref={box} className="map-canvas" data-testid="sigma" />
      {initializing && (
        <div className="map-loading" role="status" aria-label={tr('Đang khởi tạo bản đồ…')}>
          <span className="map-spinner" aria-hidden="true" />
          <span>{tr('Đang khởi tạo bản đồ…')}</span>
        </div>
      )}
      {!initializing && (
        <div className="map-controls" role="group" aria-label={tr('Điều khiển thu phóng bản đồ')}>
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
