import { useReactFlow } from '@xyflow/react'
import { useEffect } from 'react'

/** Bộ điều khiển nội bộ để nút "Vừa khung" trên toolbar gọi `fitView()` của React Flow (dùng chung cho các chế độ canvas). */
export function FitTrigger({ seq }: { seq: number }) {
  const { fitView } = useReactFlow()
  useEffect(() => {
    if (seq > 0) void fitView({ padding: 0.14, duration: 180 })
  }, [seq, fitView])
  return null
}
