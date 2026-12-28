/**
 * Phần điều khiển khung nhìn dùng chung cho bốn chế độ canvas của thẻ Cơ sở dữ liệu: tự vừa khung khi chưa ai chạm vào sơ đồ,
 * khôi phục và ghi lại khung nhìn theo chế độ, "Vừa khung", "Vừa đọc được" và đưa bảng vừa chọn vào tầm nhìn nếu bị che.
 */
import { useOnViewportChange, useReactFlow, useStoreApi, type Viewport } from '@xyflow/react'
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { AutoFit } from '../../shared/ui/AutoFit'
import { FitTrigger } from './FitTrigger'
import { ReadableTrigger } from './ReadableTrigger'
import type { DbModeId } from './dbModes'
import { readDbViewport, saveDbViewport } from './lib/dbSession'
import { revealCenter } from './lib/revealNode'

export interface DbViewportApi {
  zoomIn: () => void
  zoomOut: () => void
  zoomReset: () => void
  fitView: () => void
}

export interface DbCanvasContextValue {
  projectId: string
  mode: DbModeId
  /** Đổi khi bộ lọc hoặc dữ liệu đổi: khung nhìn cũ không còn áp dụng. */
  viewKey: string
  /** Bề rộng (px) bị bảng thông tin nổi che ở mép phải khung vẽ. */
  insetRight: number
  /**
   * Khung vẽ đăng ký cách tạm thu cả sơ đồ vào tầm nhìn để chụp ảnh. Hàm đăng ký trả về hàm trả lại khung nhìn cũ;
   * `null` khi khung vẽ bị gỡ.
   */
  registerCapture?: (fit: (() => Promise<() => void>) | null) => void
  /** Khung vẽ đăng ký API thu phóng cho phím tắt Canvas Zoom dùng chung. */
  registerViewportApi?: (api: DbViewportApi | null) => void
}

const DbCanvasContext = createContext<DbCanvasContextValue | null>(null)

export const DbCanvasProvider = DbCanvasContext.Provider

function RevealSelected({ selectedId, insetRight }: { selectedId: string | null; insetRight: number }) {
  const flow = useReactFlow()
  const store = useStoreApi()
  const inset = useRef(insetRight)
  inset.current = insetRight
  const handled = useRef(selectedId)

  useEffect(() => {
    if (selectedId === handled.current) return
    handled.current = selectedId
    if (!selectedId) return
    const node = flow.getInternalNode(selectedId)
    if (!node) return
    const { width, height } = store.getState()
    const viewport = flow.getViewport()
    const target = revealCenter({
      node: {
        ...node.internals.positionAbsolute,
        width: node.measured.width ?? node.width ?? node.initialWidth ?? 0,
        height: node.measured.height ?? node.height ?? node.initialHeight ?? 0
      },
      viewport,
      size: { width, height },
      insetRight: inset.current
    })
    if (target) void flow.setCenter(target.x, target.y, { zoom: viewport.zoom, duration: 220 })
  }, [selectedId, flow, store])

  return null
}

function ViewportMemory({ projectId, mode, viewKey }: { projectId: string; mode: DbModeId; viewKey: string }) {
  const onEnd = useCallback(
    (viewport: Viewport) => saveDbViewport(projectId, mode, { ...viewport, key: viewKey }),
    [projectId, mode, viewKey]
  )
  useOnViewportChange({ onEnd })
  return null
}

function CaptureBridge({ register }: { register: NonNullable<DbCanvasContextValue['registerCapture']> }) {
  const flow = useReactFlow()
  useEffect(() => {
    register(async () => {
      const before = flow.getViewport()
      // `fitView` chỉ xong khi nút đã được đo; không để việc chụp treo theo nó.
      await Promise.race([flow.fitView({ padding: 0.08, maxZoom: 1.5, duration: 0 }), new Promise((resolve) => window.setTimeout(resolve, 600))])
      return () => void flow.setViewport(before, { duration: 0 })
    })
    return () => register(null)
  }, [flow, register])
  return null
}

function ViewportApiBridge({ register }: { register: NonNullable<DbCanvasContextValue['registerViewportApi']> }) {
  const flow = useReactFlow()
  useEffect(() => {
    register({
      zoomIn: () => { void flow.zoomIn({ duration: 120 }) },
      zoomOut: () => { void flow.zoomOut({ duration: 120 }) },
      zoomReset: () => { void flow.zoomTo(1, { duration: 120 }) },
      fitView: () => { void flow.fitView({ padding: 0.12, duration: 120 }) }
    })
    return () => register(null)
  }, [flow, register])
  return null
}

export function DbCanvasControls({ fitSeq, readableSeq, selectedId }: { fitSeq: number; readableSeq: number; selectedId: string | null }) {
  const context = useContext(DbCanvasContext)
  // Đọc một lần lúc gắn: những lần lưu sau đó là của chính khung vẽ này.
  const [initial] = useState(() => (context ? readDbViewport(context.projectId, context.mode, context.viewKey) : null))
  const insetRight = context?.insetRight ?? 0
  return (
    <>
      <AutoFit refit="until-user-moves" resetKey={context?.viewKey ?? ''} insetRight={insetRight} initialViewport={initial} />
      <FitTrigger seq={fitSeq} insetRight={insetRight} />
      <ReadableTrigger seq={readableSeq} selectedId={selectedId} insetRight={insetRight} />
      <RevealSelected selectedId={selectedId} insetRight={insetRight} />
      {context && <ViewportMemory projectId={context.projectId} mode={context.mode} viewKey={context.viewKey} />}
      {context?.registerCapture && <CaptureBridge register={context.registerCapture} />}
      {context?.registerViewportApi && <ViewportApiBridge register={context.registerViewportApi} />}
    </>
  )
}
