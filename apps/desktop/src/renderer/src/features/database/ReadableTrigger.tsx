import { useReactFlow } from '@xyflow/react'
import { useEffect, useRef } from 'react'
import { pickReadableTarget, readableZoom } from './lib/readableView'

/**
 * Bộ điều khiển nội bộ cho nút "Vừa đọc được" (cùng kiểu `FitTrigger`): mỗi lần `seq` tăng, phóng tới mức chữ đọc được
 * và đưa bảng đang chọn (hoặc bảng nhiều quan hệ nhất khi chưa chọn) vào giữa khung.
 * Chỉ phản ứng với thay đổi SAU khi gắn: đổi sang chế độ canvas khác không tự phóng vào một bảng.
 */
export function ReadableTrigger({ seq, selectedId }: { seq: number; selectedId: string | null }) {
  const flow = useReactFlow()
  const handled = useRef(seq)
  const selected = useRef(selectedId)
  selected.current = selectedId

  useEffect(() => {
    if (seq === handled.current) return
    handled.current = seq
    const target = pickReadableTarget(flow.getNodes(), flow.getEdges(), selected.current)
    if (!target) return
    const node = flow.getInternalNode(target.id)
    if (!node) return
    const { x, y } = node.internals.positionAbsolute
    const width = node.measured.width ?? node.width ?? node.initialWidth ?? 0
    const height = node.measured.height ?? node.height ?? node.initialHeight ?? 0
    void flow.setCenter(x + width / 2, y + height / 2, { zoom: readableZoom(flow.getZoom()), duration: 220 })
  }, [seq, flow])

  return null
}
