import { getNodesBounds, getViewportForBounds, useReactFlow, useStoreApi } from '@xyflow/react'
import { useEffect, useRef } from 'react'

/** Bộ điều khiển nội bộ để mục "Vừa khung" trên toolbar gọi `fitView()` của React Flow (dùng chung cho các chế độ canvas). */
export function FitTrigger({ seq, insetRight = 0 }: { seq: number; insetRight?: number }) {
  const { fitView, setViewport, getNodes } = useReactFlow()
  const store = useStoreApi()
  const inset = useRef(insetRight)
  inset.current = insetRight
  // Chỉ phản ứng với lần bấm sau khi gắn: gắn lại (đổi chế độ, quay lại thẻ) không được phá khung nhìn vừa khôi phục.
  const handled = useRef(seq)
  useEffect(() => {
    if (seq === handled.current) return
    handled.current = seq
    const { width, height } = store.getState()
    const nodes = getNodes()
    if (inset.current > 0 && width > inset.current && height > 0 && nodes.length > 0) {
      const vp = getViewportForBounds(getNodesBounds(nodes), width - inset.current, height, 0.15, 2, 0.14)
      void setViewport(vp, { duration: 180 })
      return
    }
    void fitView({ padding: 0.14, duration: 180 })
  }, [seq, fitView, setViewport, getNodes, store])
  return null
}
