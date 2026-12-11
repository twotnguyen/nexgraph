import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { tr } from '../../i18n/strings'
import { CHAT_WIDTH, setChatWidth, setToolsWidth, TOOLS_WIDTH, useChatWidth, useToolsWidth } from '../../shared/lib/layoutPrefs'

export interface WorkspaceShellProps {
  rail?: ReactNode
  sidebar?: ReactNode
  center: ReactNode
  dock?: ReactNode
  statusbar?: ReactNode
  children?: ReactNode
  dockSide?: 'left' | 'right'
  hidden?: boolean
  hosted?: boolean
  sidebarId?: string
  openDockId?: string
}

const SPLITTER_WIDTH = 6
const CENTER_MIN = 360
const clamp = (width: number, min: number, max: number) => Math.max(min, Math.min(max, width))

function ColumnSplitter({ label, controls, width, min, max, direction, onResize }: {
  label: string
  controls: string
  width: number
  min: number
  max: number
  direction: 1 | -1
  onResize: (width: number) => void
}) {
  const drag = useRef<{ id: number; x: number; width: number } | null>(null)
  const resize = (next: number) => {
    const bounded = clamp(next, min, max)
    if (bounded !== width) onResize(bounded)
  }
  return (
    <div className="ws-column-splitter" role="separator" aria-orientation="vertical" aria-label={label}
      aria-controls={controls} aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return
        drag.current = { id: event.pointerId, x: event.clientX, width }
        event.currentTarget.setPointerCapture(event.pointerId)
        event.currentTarget.focus()
      }}
      onPointerMove={(event) => {
        const start = drag.current
        if (start?.id === event.pointerId) resize(start.width + direction * (event.clientX - start.x))
      }}
      onLostPointerCapture={() => { drag.current = null }}
      onKeyDown={(event) => {
        const next = event.key === 'Home' ? min : event.key === 'End' ? max
          : event.key === 'ArrowLeft' ? width - 20 * direction : event.key === 'ArrowRight' ? width + 20 * direction : undefined
        if (next === undefined) return
        event.preventDefault()
        resize(next)
      }} />
  )
}

/** Khung năm vùng: mỗi vùng là một slot, dock đổi chỗ theo bên nhưng vẫn giữ thứ tự các slot còn lại. */
export function WorkspaceShell({ rail, sidebar, center, dock, statusbar, children, dockSide = 'right', hidden = false, hosted, sidebarId, openDockId }: WorkspaceShellProps) {
  const shell = useRef<HTMLDivElement>(null)
  const [space, setSpace] = useState(() => window.innerWidth)
  useLayoutEffect(() => {
    const element = shell.current
    if (!element) return
    const measure = () => { if (element.clientWidth) setSpace(element.clientWidth) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const savedTools = useToolsWidth()
  const savedChat = useChatWidth()
  const resizeTools = !!sidebar && !!sidebarId && space > 780
  const resizeChat = !!dock && !!openDockId && space >= 980
  const available = space - (rail ? 44 : 0) - CENTER_MIN
    - SPLITTER_WIDTH * (Number(resizeTools) + Number(resizeChat))
  // Khi cửa sổ thu nhỏ, thu Nex trước tới mức tối thiểu; không ghi đè độ rộng người dùng đã lưu.
  const toolsWidth = resizeTools
    ? clamp(savedTools ?? clamp(Math.round(space * 0.18), 194, 266), TOOLS_WIDTH.min, available - (resizeChat ? CHAT_WIDTH.min : 0))
    : 0
  const chatMax = Math.min(CHAT_WIDTH.max, available - toolsWidth)
  const chatWidth = resizeChat ? clamp(savedChat, CHAT_WIDTH.min, chatMax) : savedChat
  const chatSplitter = resizeChat && openDockId && (
    <ColumnSplitter label={tr('Độ rộng trợ lý AI')} controls={openDockId} direction={dockSide === 'left' ? 1 : -1}
      width={chatWidth} min={CHAT_WIDTH.min} max={chatMax} onResize={setChatWidth} />
  )
  const slot = (name: string, node: ReactNode) => node
    ? <div key={name} data-ws-part={name} className={`ws-part ws-part-${name}`}>{node}</div>
    : null
  return (
    <div ref={shell} className="workspace workspace-shell" data-hosted={hosted || undefined} data-chat-dock={dockSide}
      style={{
        '--ws-tools': resizeTools ? `${toolsWidth}px` : undefined,
        '--ws-chat': `${chatWidth}px`,
        '--ws-splitter': `${SPLITTER_WIDTH}px`,
        display: hidden ? 'none' : undefined
      } as CSSProperties}>
      {slot('rail', rail)}
      {dockSide === 'left' && slot('dock', dock)}
      {dockSide === 'left' && chatSplitter}
      {slot('sidebar', sidebar)}
      {resizeTools && sidebarId && (
        <ColumnSplitter label={tr('Độ rộng thanh bên')} controls={sidebarId} direction={1}
          width={toolsWidth} min={TOOLS_WIDTH.min}
          max={Math.min(TOOLS_WIDTH.max, available - (resizeChat ? chatWidth : 0))} onResize={setToolsWidth} />
      )}
      {slot('center', center)}
      {dockSide === 'right' && chatSplitter}
      {dockSide === 'right' && slot('dock', dock)}
      {slot('statusbar', statusbar)}
      {children}
    </div>
  )
}
