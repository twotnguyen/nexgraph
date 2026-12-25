import { getNodesBounds, getViewportForBounds, useReactFlow, useStore, type Viewport } from '@xyflow/react'
import { useCallback, useEffect, useRef } from 'react'

interface AutoFitProps {
  insetRight?: number
  padding?: number
  /**
   * `always` (mặc định): vừa khung lại mỗi khi khung đổi cỡ hoặc nút được đo lại.
   * `until-user-moves`: thôi vừa khung sau khi người dùng chạm vào sơ đồ (kéo, cuộn, bấm), để mức phóng họ chọn không bị phá;
   * đổi `resetKey` (bộ lọc, dữ liệu) thì vừa khung lại.
   */
  refit?: 'always' | 'until-user-moves'
  resetKey?: string
  /** Khung nhìn cần khôi phục thay cho lần vừa khung đầu tiên (chỉ với `until-user-moves`). */
  initialViewport?: Viewport | null
}

/**
 * `fitView` ban đầu của React Flow chạy khi khung chưa có kích thước và nút chưa đo, nên thu phóng sai (kẹt ở mức
 * tối đa). Căn lại khi khung đã có kích thước và mọi nút đã được đo. Không dùng `useNodesInitialized` vì với nút
 * dựng sẵn kích thước (`initialWidth`) nó không bao giờ thành `true` ở bản Electron thật.
 * `insetRight` là phần mép phải bị ngăn chi tiết che: trừ ra khi tính khung để nhãn không bị đè.
 */
export function AutoFit({ insetRight = 0, padding = 0.15, refit = 'always', resetKey = '', initialViewport = null }: AutoFitProps) {
  const ready = useStore(
    (s) =>
      s.width > 0 &&
      s.height > 0 &&
      s.nodeLookup.size > 0 &&
      Array.from(s.nodeLookup.values()).every((n) => !!n.measured.width && !!n.measured.height)
  )
  const width = useStore((s) => s.width)
  const height = useStore((s) => s.height)
  const domNode = useStore((s) => s.domNode)
  const { fitView, setViewport, getNodes } = useReactFlow()

  const keepsUserView = refit === 'until-user-moves'
  const held = useRef(keepsUserView && initialViewport !== null)
  const pending = useRef(keepsUserView ? initialViewport : null)
  const key = useRef(resetKey)
  const prevInitialViewport = useRef(initialViewport)
  if (key.current !== resetKey) {
    key.current = resetKey
    held.current = keepsUserView && initialViewport !== null
    pending.current = keepsUserView ? initialViewport : null
    prevInitialViewport.current = initialViewport
  } else if (keepsUserView && initialViewport !== prevInitialViewport.current) {
    prevInitialViewport.current = initialViewport
    if (initialViewport !== null) {
      held.current = true
      pending.current = initialViewport
    }
  }

  useEffect(() => {
    if (!keepsUserView || !domNode) return
    const hold = () => {
      held.current = true
    }
    const events = ['pointerdown', 'wheel', 'keydown'] as const
    for (const event of events) domNode.addEventListener(event, hold, { capture: true, passive: true })
    return () => {
      for (const event of events) domNode.removeEventListener(event, hold, { capture: true })
    }
  }, [keepsUserView, domNode])

  // Với `until-user-moves`, ngăn chi tiết mở hay đóng không phải lý do để vừa khung lại: đọc bề rộng che qua ref.
  const inset = useRef(insetRight)
  inset.current = insetRight
  const refitInset = keepsUserView ? 0 : insetRight

  const applyFit = useCallback(() => {
    void refitInset
    const cover = inset.current
    if (cover > 0 && width > 0 && height > 0) {
      const nodes = getNodes()
      if (nodes.length > 0) {
        const bounds = getNodesBounds(nodes)
        const effectiveWidth = Math.max(Math.round(width * 0.45), width - cover)
        const vp = getViewportForBounds(bounds, effectiveWidth, height, 0.2, 2, padding)
        void setViewport(vp, { duration: 160 })
        return
      }
    }
    void fitView({ padding })
  }, [refitInset, padding, width, height, getNodes, setViewport, fitView])

  useEffect(() => {
    void resetKey
    if (!ready) return
    if (pending.current) {
      void setViewport(pending.current)
      pending.current = null
      return
    }
    if (held.current) return
    applyFit()
  }, [ready, applyFit, resetKey, setViewport])
  return null
}
