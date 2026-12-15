import { getNodesBounds, getViewportForBounds, useReactFlow, useStore } from '@xyflow/react'
import { useCallback, useEffect } from 'react'

/**
 * `fitView` ban đầu của React Flow chạy khi khung chưa có kích thước và nút chưa đo, nên thu phóng sai (kẹt ở mức
 * tối đa). Căn lại khi khung đã có kích thước và mọi nút đã được đo. Không dùng `useNodesInitialized` vì với nút
 * dựng sẵn kích thước (`initialWidth`) nó không bao giờ thành `true` ở bản Electron thật.
 * Khi `insetRight > 0` (drawer chi tiết nút đang mở bên phải — GUI-03), trừ vùng drawer để nhãn không bị đè.
 */
export function AutoFit({ insetRight = 0, padding = 0.15 }: { insetRight?: number; padding?: number }) {
  const ready = useStore(
    (s) =>
      s.width > 0 &&
      s.height > 0 &&
      s.nodeLookup.size > 0 &&
      Array.from(s.nodeLookup.values()).every((n) => !!n.measured.width && !!n.measured.height)
  )
  // Khung vẽ đổi cỡ sau lần vừa đầu (cột Các bước hiện ra, kéo cửa sổ, mở/đóng drawer) thì vừa lại.
  const width = useStore((s) => s.width)
  const height = useStore((s) => s.height)
  const { fitView, setViewport, getNodes } = useReactFlow()

  const applyFit = useCallback(() => {
    if (insetRight > 0 && width > 0 && height > 0) {
      const nodes = getNodes()
      if (nodes.length > 0) {
        const bounds = getNodesBounds(nodes)
        const effectiveWidth = Math.max(Math.round(width * 0.45), width - insetRight)
        const vp = getViewportForBounds(bounds, effectiveWidth, height, 0.2, 2, padding)
        void setViewport(vp, { duration: 160 })
        return
      }
    }
    void fitView({ padding })
  }, [insetRight, padding, width, height, getNodes, setViewport, fitView])

  useEffect(() => {
    if (ready) applyFit()
  }, [ready, applyFit])
  return null
}
