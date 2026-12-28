import type { AtlasEdgeEvidence, AtlasStopScene } from '@nexgraph/contracts/m5-extensions'
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { tr } from '../../i18n/strings'
import { registerActiveLocalShortcuts } from '../../shared/lib/viewShortcuts'
import {
  type Atlas3DGeometry,
  type AtlasNode3DLayout,
  type AtlasProjectedPoint,
  projectAtlas3DPoint
} from './atlasLayout'
import { PALETTE } from './mapStyle'

export interface Atlas3DCameraHandle {
  zoomIn: () => void
  zoomOut: () => void
  zoomReset: () => void
  fitView: () => void
  resetView: () => void
}

export interface Atlas3DCanvasProps {
  geometry: Atlas3DGeometry
  edges: readonly AtlasEdgeEvidence[]
  selectedNodeId: string | null
  selectedEdgeKey: string | null
  sceneFocusIds: ReadonlySet<string>
  activeScene: AtlasStopScene | null
  reducedMotion: boolean
  onSelectNode: (nodeId: string) => void
  onSelectEdge: (edge: AtlasEdgeEvidence, key: string) => void
  edgeKeyOf: (edge: AtlasEdgeEvidence) => string
  /** Callback đăng ký phần tử canvas để tính năng xuất video WebM ghi hình trực tiếp từ góc nhìn 3D. */
  onCanvasReady?: (canvas: HTMLCanvasElement | null) => void
  /** Callback đăng ký điều khiển camera 3D cho phím tắt Zoom/Fit/Reset dùng chung. */
  onCameraApiReady?: (api: Atlas3DCameraHandle | null) => void
  /** Khi đang quay video WebM: cho phép điều khiển góc quay từ bên ngoài theo tiến độ cảnh. */
  externalCamera?: { yaw: number; pitch: number; zoom: number } | null
}

function clusterColor(index: number): string {
  return PALETTE[((index % PALETTE.length) + PALETTE.length) % PALETTE.length]
}

interface HitTargetNode {
  kind: 'node'
  id: string
  x: number
  y: number
  r: number
  z: number
}

interface HitTargetEdge {
  kind: 'edge'
  edge: AtlasEdgeEvidence
  key: string
  x: number
  y: number
  r: number
  z: number
}

/**
 * Khung chiếu Atlas 3D tương tác thuần Canvas 2D + phép chiếu phối cảnh (0 thư viện GPL, 0 GSAP, 0 CDN).
 * - Giữ 100% cùng tập ID nút và cảnh `stop_scenes` với Atlas 2D & Danh sách.
 * - Hỗ trợ kéo chuột xoay yaw/pitch, cuộn/nút thu phóng, phím mũi tên và nhấp chọn nút/cạnh.
 * - Tôn trọng `prefers-reduced-motion` (tắt nội suy/hoạt cảnh tự xoay) và dọn sạch 100% RAF/listener khi đóng.
 */
export function Atlas3DCanvas({
  geometry,
  edges,
  selectedNodeId,
  selectedEdgeKey,
  sceneFocusIds,
  activeScene,
  reducedMotion,
  onSelectNode,
  onSelectEdge,
  edgeKeyOf,
  onCanvasReady,
  onCameraApiReady,
  externalCamera = null
}: Atlas3DCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const canvasStageRef = useRef<HTMLDivElement | null>(null)
  const hitTargetsRef = useRef<Array<HitTargetNode | HitTargetEdge>>([])
  const dragRef = useRef<{ active: boolean; moved: boolean; startX: number; startY: number; startYaw: number; startPitch: number }>({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    startYaw: 0.45,
    startPitch: 0.32
  })

  const [yaw, setYaw] = useState(0.45)
  const [pitch, setPitch] = useState(0.32)
  const [zoom, setZoom] = useState(1)
  const [isDragging, setIsDragging] = useState(false)
  const [themeRev, setThemeRev] = useState(0)
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 760, height: 420 })

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const obs = new MutationObserver(() => setThemeRev((v) => v + 1))
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] })
    return () => obs.disconnect()
  }, [])

  const activeYaw = externalCamera ? externalCamera.yaw : yaw
  const activePitch = externalCamera ? externalCamera.pitch : pitch
  const activeZoom = externalCamera ? externalCamera.zoom : zoom

  useEffect(() => {
    onCanvasReady?.(canvasRef.current)
    return () => {
      onCanvasReady?.(null)
    }
  }, [onCanvasReady])

  useEffect(() => {
    if (!onCameraApiReady) return
    onCameraApiReady({
      zoomIn: () => setZoom((z) => Number(Math.min(2.2, z + 0.15).toFixed(2))),
      zoomOut: () => setZoom((z) => Number(Math.max(0.55, z - 0.15).toFixed(2))),
      zoomReset: () => setZoom(1),
      fitView: () => setZoom(1),
      resetView: () => {
        setYaw(0.45)
        setPitch(0.32)
        setZoom(1)
      }
    })
    return () => onCameraApiReady(null)
  }, [onCameraApiReady])

  useEffect(() => {
    return registerActiveLocalShortcuts([
      { key: 'arrowleft', title: tr('Xoay camera 3D sang trái'), category: 'Atlas3DCanvas', scope: 'Atlas3DCanvas' },
      { key: 'arrowright', title: tr('Xoay camera 3D sang phải'), category: 'Atlas3DCanvas', scope: 'Atlas3DCanvas' },
      { key: 'arrowup', title: tr('Xoay camera 3D lên'), category: 'Atlas3DCanvas', scope: 'Atlas3DCanvas' },
      { key: 'arrowdown', title: tr('Xoay camera 3D xuống'), category: 'Atlas3DCanvas', scope: 'Atlas3DCanvas' }
    ])
  }, [])

  useEffect(() => {
    const el = canvasStageRef.current
    if (!el) return
    const updateSize = () => {
      const rect = el.getBoundingClientRect()
      const w = Math.max(320, Math.min(2400, Math.round(rect.width || 760)))
      const h = Math.max(320, Math.min(540, Math.round(rect.height || 420)))
      setStageSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
    }
    updateSize()
    if (typeof ResizeObserver === 'undefined') return
    const obs = new ResizeObserver(updateSize)
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  // Khi chuyển cảnh `stop_scenes`, xoay camera hướng mặt trước về trọng tâm của cảnh mà không đổi tập ID.
  useEffect(() => {
    if (!activeScene || activeScene.focus_node_ids.length === 0 || externalCamera) return
    let sumX = 0
    let sumZ = 0
    let count = 0
    for (const fid of activeScene.focus_node_ids) {
      const n = geometry.nodeById.get(fid)
      if (!n) continue
      sumX += n.x3d
      sumZ += n.z3d
      count += 1
    }
    if (count === 0) return
    const cx = sumX / count
    const cz = sumZ / count
    if (Math.hypot(cx, cz) > 1) {
      const targetYaw = Math.atan2(cx, -cz)
      setYaw(Number(targetYaw.toFixed(3)))
    }
  }, [activeScene, externalCamera, geometry.nodeById])

  const renderFrame = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    void themeRev

    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1
    const width = stageSize.width
    const height = stageSize.height
    const targetW = Math.round(width * dpr)
    const targetH = Math.round(height * dpr)
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }

    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const cs = typeof window !== 'undefined' ? window.getComputedStyle(canvas) : null
    const bgColor = cs?.getPropertyValue('--color-surface').trim() || '#141821'
    const textColor = cs?.getPropertyValue('--color-text').trim() || '#e6edf3'
    const mutedColor = cs?.getPropertyValue('--color-muted').trim() || '#8b949e'
    const borderColor = cs?.getPropertyValue('--color-border').trim() || '#2f3848'
    const greenColor = cs?.getPropertyValue('--green').trim() || '#2ea043'
    const amberColor = cs?.getPropertyValue('--amber').trim() || '#d29922'
    const blueColor = cs?.getPropertyValue('--blue').trim() || '#58a6ff'
    const magentaColor = cs?.getPropertyValue('--magenta').trim() || '#f778ba'
    const tealColor = cs?.getPropertyValue('--teal').trim() || '#39c5cf'

    ctx.fillStyle = bgColor
    ctx.fillRect(0, 0, width, height)

    const cam = { yaw: activeYaw, pitch: activePitch, zoom: activeZoom, width, height: Math.round(height * 0.94) }
    const projectedMap = new Map<string, { node: AtlasNode3DLayout; pt: AtlasProjectedPoint }>()
    const spread = geometry.nodes.length > 40 ? 1.38 : 1.12
    for (const node of geometry.nodes) {
      projectedMap.set(node.id, {
        node,
        pt: projectAtlas3DPoint(node.x3d * spread, node.y3d * 1.1, node.z3d * spread, cam)
      })
    }

    // Vẽ mặt phẳng tham chiếu tầng kiến trúc nhẹ để làm rõ độ sâu 3D.
    const layerYValues = new Map<string, number>()
    for (const n of geometry.nodes) {
      if (!layerYValues.has(n.layer)) layerYValues.set(n.layer, n.y3d)
    }
    ctx.save()
    ctx.strokeStyle = borderColor
    ctx.globalAlpha = 0.28
    ctx.lineWidth = 1
    ctx.setLineDash([4, 4])
    for (const [layerName, ly] of layerYValues.entries()) {
      ctx.beginPath()
      const ringSteps = 28
      const ringR = 210
      for (let i = 0; i <= ringSteps; i++) {
        const a = (2 * Math.PI * i) / ringSteps
        const pt = projectAtlas3DPoint(Math.cos(a) * ringR, ly, Math.sin(a) * ringR, cam)
        if (i === 0) ctx.moveTo(pt.x, pt.y)
        else ctx.lineTo(pt.x, pt.y)
      }
      ctx.stroke()
      const lblPt = projectAtlas3DPoint(-ringR - 14, ly, 0, cam)
      ctx.save()
      ctx.globalAlpha = 0.65
      ctx.fillStyle = mutedColor
      ctx.font = '600 10px sans-serif'
      ctx.fillText(layerName, Math.max(8, Math.min(width - 96, lblPt.x)), Math.max(14, Math.min(height - 8, lblPt.y)))
      ctx.restore()
    }
    ctx.restore()

    const hitTargets: Array<HitTargetNode | HitTargetEdge> = []

    // Vẽ cạnh kèm marker bằng chứng (✓ / ?), sắp từ xa đến gần theo độ sâu trung bình.
    const drawableEdges = edges
      .map((edge) => {
        const s = projectedMap.get(edge.source)
        const t = projectedMap.get(edge.target)
        if (!s || !t) return null
        return {
          edge,
          key: edgeKeyOf(edge),
          s,
          t,
          avgZ: (s.pt.z + t.pt.z) / 2
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => b.avgZ - a.avgZ)

    for (const item of drawableEdges) {
      const { edge, key, s, t } = item
      const isSelected = selectedEdgeKey === key
      const isIncident = selectedNodeId !== null && (edge.source === selectedNodeId || edge.target === selectedNodeId)
      const stroke = isSelected ? blueColor : edge.has_evidence ? tealColor : amberColor

      ctx.save()
      ctx.beginPath()
      ctx.moveTo(s.pt.x, s.pt.y)
      ctx.lineTo(t.pt.x, t.pt.y)
      ctx.strokeStyle = stroke
      ctx.lineWidth = isSelected ? 2.8 : isIncident ? 2.1 : Math.min(2.6, 1.1 + Math.log2(1 + edge.weight) * 0.45)
      ctx.globalAlpha = isSelected || isIncident ? 0.95 : 0.62
      if (!edge.has_evidence) ctx.setLineDash([5, 4])
      ctx.stroke()
      ctx.restore()

      const mx = (s.pt.x + t.pt.x) / 2
      const my = (s.pt.y + t.pt.y) / 2
      const mr = Math.max(6, Math.min(9, 7 * ((s.pt.scale + t.pt.scale) / 2)))
      ctx.save()
      ctx.beginPath()
      ctx.arc(mx, my, mr, 0, Math.PI * 2)
      ctx.fillStyle = edge.has_evidence ? greenColor : amberColor
      ctx.fill()
      ctx.strokeStyle = bgColor
      ctx.lineWidth = 1.4
      ctx.stroke()
      ctx.fillStyle = '#ffffff'
      ctx.font = '700 9px sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(edge.has_evidence ? '✓' : '?', mx, my + 0.5)
      ctx.restore()

      hitTargets.push({ kind: 'edge', edge, key, x: mx, y: my, r: mr + 4, z: item.avgZ })
    }

    // Painter's algorithm: vẽ nút từ xa (z lớn) đến gần (z nhỏ) với kích thước và độ trong suốt theo chiều sâu.
    const sortedNodes = [...projectedMap.values()].sort((a, b) => b.pt.z - a.pt.z)
    const labelCandidates: Array<{ node: AtlasNode3DLayout; pt: AtlasProjectedPoint; r: number; isSelected: boolean; isFocused: boolean }> = []

    for (const { node, pt } of sortedNodes) {
      const isSelected = selectedNodeId === node.id
      const isFocused = sceneFocusIds.has(node.id)
      const r = Math.max(5.5, Math.min(22, node.radius * pt.scale * 1.05))
      const depthAlpha = Math.max(0.45, Math.min(1, 0.9 - pt.z / 950))
      const fill = isSelected ? magentaColor : clusterColor(node.colorIndex)

      ctx.save()
      ctx.globalAlpha = isSelected || isFocused ? 1 : depthAlpha
      if (isSelected || isFocused) {
        ctx.beginPath()
        ctx.arc(pt.x, pt.y, r + 5, 0, Math.PI * 2)
        ctx.strokeStyle = isSelected ? magentaColor : blueColor
        ctx.lineWidth = 2.2
        if (isFocused && !isSelected) ctx.setLineDash([4, 3])
        ctx.stroke()
        ctx.setLineDash([])
      }

      ctx.beginPath()
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2)
      ctx.fillStyle = fill
      ctx.fill()
      ctx.strokeStyle = bgColor
      ctx.lineWidth = 1.6
      ctx.stroke()
      ctx.restore()

      labelCandidates.push({ node, pt, r, isSelected, isFocused })
      hitTargets.push({ kind: 'node', id: node.id, x: pt.x, y: pt.y, r: r + 5, z: pt.z })
    }

    // Vẽ nhãn chữ với kiểm tra chống đè AABB: ưu tiên nút chọn, nút trọng tâm cảnh, sau đó tới nút nổi bật nhất (0 đè chữ!).
    const orderedLabels = [...labelCandidates].sort((a, b) => {
      if (a.isSelected !== b.isSelected) return a.isSelected ? -1 : 1
      if (a.isFocused !== b.isFocused) return a.isFocused ? -1 : 1
      if (b.node.radius !== a.node.radius) return b.node.radius - a.node.radius
      return a.pt.z - b.pt.z
    })
    const placedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = []
    const maxLabels = sortedNodes.length <= 24 ? sortedNodes.length : 18
    for (const item of orderedLabels) {
      if (placedBoxes.length >= maxLabels && !item.isSelected) break
      const rawLbl = item.node.label.includes('/') ? item.node.label.split('/').slice(-1)[0] : item.node.label
      const shortLbl = rawLbl.length > 24 ? `${rawLbl.slice(0, 22)}…` : rawLbl
      const fontSize = Math.max(10, Math.min(12, Math.round(11 * item.pt.scale)))
      ctx.save()
      ctx.font = `${item.isSelected || item.isFocused ? '700' : '500'} ${fontSize}px sans-serif`
      const tw = ctx.measureText(shortLbl).width
      const x1 = item.pt.x - tw / 2 - 5
      const y1 = item.pt.y + item.r + 3
      const x2 = x1 + tw + 10
      const y2 = y1 + fontSize + 5
      const outOfBounds = x1 < 6 || x2 > width - 6 || y1 < 44 || y2 > height - 36
      const collides = !item.isSelected && placedBoxes.some((b) => !(x2 < b.x1 || x1 > b.x2 || y2 < b.y1 || y1 > b.y2))
      if (!outOfBounds && !collides) {
        placedBoxes.push({ x1, y1, x2, y2 })
        ctx.fillStyle = bgColor
        ctx.globalAlpha = 0.84
        ctx.fillRect(x1, y1, x2 - x1, y2 - y1)
        ctx.globalAlpha = 1
        ctx.fillStyle = textColor
        ctx.textAlign = 'center'
        ctx.textBaseline = 'top'
        ctx.fillText(shortLbl, item.pt.x, y1 + 2)
      }
      ctx.restore()
    }

    // Dải tiêu đề cảnh đang phát ngay trên khung canvas (giúp video WebM thể hiện rõ tiêu đề cảnh).
    if (activeScene) {
      ctx.save()
      ctx.fillStyle = 'rgba(15, 20, 30, 0.72)'
      ctx.fillRect(10, height - 34, Math.min(width - 20, 380), 24)
      ctx.fillStyle = '#e6edf3'
      ctx.font = '600 11px sans-serif'
      ctx.textAlign = 'left'
      ctx.textBaseline = 'middle'
      ctx.fillText(`${activeScene.title} (${activeScene.scene_id})`, 18, height - 22)
      ctx.restore()
    }

    ctx.restore()
    hitTargetsRef.current = hitTargets
  }, [activePitch, activeScene, activeYaw, activeZoom, edgeKeyOf, edges, geometry.nodes, sceneFocusIds, selectedEdgeKey, selectedNodeId, stageSize.height, stageSize.width, themeRev])

  useEffect(() => {
    let rafId = 0
    if (reducedMotion || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      renderFrame()
      return undefined
    }
    rafId = window.requestAnimationFrame(() => {
      renderFrame()
    })
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId)
    }
  }, [reducedMotion, renderFrame])

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (externalCamera) return
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      startYaw: yaw,
      startPitch: pitch
    }
    setIsDragging(true)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // jsdom không hỗ trợ setPointerCapture
    }
  }

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current.active) return
    const dx = e.clientX - dragRef.current.startX
    const dy = e.clientY - dragRef.current.startY
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      dragRef.current.moved = true
    }
    setYaw(Number((dragRef.current.startYaw + dx * 0.008).toFixed(3)))
    setPitch(Number(Math.max(-1.15, Math.min(1.15, dragRef.current.startPitch + dy * 0.008)).toFixed(3)))
  }

  const handlePointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const wasMoved = dragRef.current.moved
    dragRef.current.active = false
    setIsDragging(false)
    if (wasMoved) return

    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top

    // Ưu tiên chọn nút gần camera nhất (z nhỏ nhất), sau đó tới marker cạnh.
    const hits = hitTargetsRef.current
      .filter((t) => Math.hypot(t.x - x, t.y - y) <= t.r)
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'node' ? -1 : 1
        return a.z - b.z
      })
    const best = hits[0]
    if (!best) return
    if (best.kind === 'node') onSelectNode(best.id)
    else onSelectEdge(best.edge, best.key)
  }

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onNativeWheel = (e: WheelEvent) => {
      if (externalCamera) return
      e.preventDefault()
      const delta = e.deltaY > 0 ? -0.1 : 0.1
      setZoom((z) => Number(Math.max(0.55, Math.min(2.2, z + delta)).toFixed(2)))
    }
    canvas.addEventListener('wheel', onNativeWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onNativeWheel)
  }, [externalCamera])

  const handleKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    if (externalCamera) return
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      e.stopPropagation()
      setYaw((v) => Number((v - 0.18).toFixed(3)))
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      e.stopPropagation()
      setYaw((v) => Number((v + 0.18).toFixed(3)))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      e.stopPropagation()
      setPitch((v) => Number(Math.max(-1.15, v - 0.14).toFixed(3)))
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      e.stopPropagation()
      setPitch((v) => Number(Math.min(1.15, v + 0.14).toFixed(3)))
    } else if ((e.key === '+' || e.key === '=') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      e.stopPropagation()
      setZoom((z) => Number(Math.min(2.2, z + 0.15).toFixed(2)))
    } else if (e.key === '-' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      e.stopPropagation()
      setZoom((z) => Number(Math.max(0.55, z - 0.15).toFixed(2)))
    } else if (e.key === '0' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      e.stopPropagation()
      setZoom(1)
    } else if ((e.key === 'r' || e.key === 'R') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      e.stopPropagation()
      setYaw(0.45)
      setPitch(0.32)
      setZoom(1)
    }
  }

  const sortedAccessibleNodes = useMemo(
    () => [...geometry.nodes].sort((a, b) => a.id.localeCompare(b.id)),
    [geometry.nodes]
  )

  return (
    <div style={wrapperStyle} data-testid="atlas-3d-stage">
      <div ref={canvasStageRef} style={canvasStageStyle}>
        <div style={controlsOverlayStyle}>
          <span className="small muted" style={hintPillStyle}>
            {tr('Kéo để xoay 3D · Phím mũi tên · {layers} tầng', { layers: geometry.layers.length })}
          </span>
          <div role="group" aria-label={tr('Điều khiển camera Atlas 3D')} style={btnGroupStyle}>
            <button
              type="button"
              style={ctrlBtnStyle}
              aria-label={tr('Xoay trái 3D')}
              onClick={() => setYaw((v) => Number((v - 0.25).toFixed(3)))}
            >
              ⟲
            </button>
            <button
              type="button"
              style={ctrlBtnStyle}
              aria-label={tr('Xoay phải 3D')}
              onClick={() => setYaw((v) => Number((v + 0.25).toFixed(3)))}
            >
              ⟳
            </button>
            <button
              type="button"
              style={ctrlBtnStyle}
              aria-label={tr('Phóng to Atlas 3D')}
              onClick={() => setZoom((z) => Number(Math.min(2.2, z + 0.2).toFixed(2)))}
            >
              +
            </button>
            <button
              type="button"
              style={ctrlBtnStyle}
              aria-label={tr('Thu nhỏ Atlas 3D')}
              onClick={() => setZoom((z) => Number(Math.max(0.55, z - 0.2).toFixed(2)))}
            >
              −
            </button>
            <button
              type="button"
              style={ctrlBtnStyle}
              onClick={() => {
                setYaw(0.45)
                setPitch(0.32)
                setZoom(1)
              }}
            >
              {tr('Đặt lại góc nhìn')}
            </button>
          </div>
        </div>

        <canvas
          ref={canvasRef}
          data-testid="atlas-3d-canvas"
          role="img"
          tabIndex={0}
          aria-label={tr('Sơ đồ Atlas 3D phân tầng theo cụm')}
          data-yaw={activeYaw}
          data-pitch={activePitch}
          data-zoom={activeZoom}
          style={{ position: 'absolute', inset: 0, display: 'block', width: '100%', height: '100%', cursor: isDragging ? 'grabbing' : 'grab', touchAction: 'none' }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={() => { dragRef.current.active = false; setIsDragging(false) }}
          onKeyDown={handleKeyDown}
        />
      </div>

      {/* Lớp nút tương tác ẩn thị giác gọn cho bàn phím & đối chiếu cùng tập ID nút giữa 2D / 3D / Danh sách */}
      <div
        role="group"
        aria-label={tr('Các nút trong Atlas 3D')}
        style={a11yBarStyle}
      >
        {sortedAccessibleNodes.map((node) => {
          const isSelected = selectedNodeId === node.id
          return (
            <button
              key={`3d-node:${node.id}`}
              type="button"
              data-node-id={node.id}
              aria-pressed={isSelected}
              style={a11yChipStyle(isSelected)}
              onClick={() => onSelectNode(node.id)}
            >
              {node.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

const wrapperStyle: CSSProperties = {
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  width: '100%',
  overflow: 'hidden'
}

const canvasStageStyle: CSSProperties = {
  position: 'relative',
  width: '100%',
  height: 420,
  minHeight: 360,
  maxHeight: 520,
  flexShrink: 0,
  overflow: 'hidden'
}

const controlsOverlayStyle: CSSProperties = {
  position: 'absolute',
  top: 8,
  left: 8,
  right: 8,
  zIndex: 2,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  flexWrap: 'wrap',
  pointerEvents: 'none'
}

const hintPillStyle: CSSProperties = {
  pointerEvents: 'auto',
  padding: '3px 8px',
  borderRadius: 8,
  border: '1px solid var(--color-border)',
  background: 'var(--color-surface)'
}

const btnGroupStyle: CSSProperties = {
  pointerEvents: 'auto',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: 3,
  borderRadius: 8,
  border: '1px solid var(--color-border)',
  background: 'var(--color-surface)'
}

const ctrlBtnStyle: CSSProperties = {
  padding: '3px 8px',
  fontSize: 12,
  borderRadius: 6,
  border: '1px solid var(--color-border)',
  background: 'var(--panel-raised)',
  color: 'var(--color-text)',
  cursor: 'pointer'
}

const a11yBarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  flexWrap: 'wrap',
  padding: '6px 8px',
  borderTop: '1px solid var(--color-border)',
  background: 'var(--panel)',
  maxHeight: 68,
  overflowY: 'auto'
}

const a11yChipStyle = (selected: boolean): CSSProperties => ({
  padding: '2px 7px',
  fontSize: 11,
  borderRadius: 999,
  border: `1px solid ${selected ? 'var(--magenta)' : 'var(--color-border)'}`,
  background: selected ? 'var(--accent-soft)' : 'var(--color-surface)',
  color: 'var(--color-text)',
  fontWeight: selected ? 600 : 400,
  cursor: 'pointer'
})
