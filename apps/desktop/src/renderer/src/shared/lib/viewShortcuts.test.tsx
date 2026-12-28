// @vitest-environment jsdom
import { useRef } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerHandler, resetActiveContext, setPlatformOverrideForTest } from './commands'
import {
  getActiveLocalShortcuts,
  registerActiveLocalShortcuts,
  useActiveLocalShortcuts,
  useViewShortcuts,
  type ViewShortcutHandlers
} from './viewShortcuts'

function SampleView({ handlers }: { handlers: ViewShortcutHandlers }) {
  const ref = useRef<HTMLDivElement>(null)
  useViewShortcuts(ref, handlers)
  return (
    <div ref={ref} className="view-shell" data-testid="view-root" tabIndex={0}>
      <input aria-label="Ô lọc cục bộ" />
      <button type="button">Nút hành động</button>
    </div>
  )
}

function ActiveShortcutsProbe() {
  const items = useActiveLocalShortcuts()
  return <div data-testid="meta-count">{items.length}</div>
}

describe('viewShortcuts (Universal View Grammar & Cheatsheet metadata)', () => {
  let offs: (() => void)[] = []

  beforeEach(() => {
    setPlatformOverrideForTest(false)
    resetActiveContext()
  })

  afterEach(() => {
    cleanup()
    for (const off of offs) off()
    offs = []
    resetActiveContext()
    setPlatformOverrideForTest(null)
    expect(getActiveLocalShortcuts()).toEqual([])
  })

  it('kích hoạt đầy đủ Universal View Grammar theo event.code (an toàn Telex/VNI) và phím ? mở help.shortcuts', () => {
    const spies = {
      onFullscreen: vi.fn(),
      onZoomIn: vi.fn(),
      onZoomOut: vi.fn(),
      onZoomReset: vi.fn(),
      onFit: vi.fn(),
      onLocalSearch: vi.fn(),
      onOpenCode: vi.fn(),
      onResetView: vi.fn(),
      onCameraBack: vi.fn(),
      onSubtabPrev: vi.fn(),
      onSubtabNext: vi.fn(),
      onSubtabIndex: vi.fn(),
      onToggleInspector: vi.fn(),
      onToggleDiffDiag: vi.fn(),
      onToggleAnomaly: vi.fn(),
      onPagePrev: vi.fn(),
      onPageNext: vi.fn(),
      customT: vi.fn(),
      customShiftI: vi.fn()
    }
    const openHelp = vi.fn()
    offs.push(registerHandler('help.shortcuts', openHelp))

    render(
      <SampleView
        handlers={{
          scopeLabel: 'GraphCanvas',
          onFullscreen: spies.onFullscreen,
          onZoomIn: spies.onZoomIn,
          onZoomOut: spies.onZoomOut,
          onZoomReset: spies.onZoomReset,
          onFit: spies.onFit,
          onLocalSearch: spies.onLocalSearch,
          onOpenCode: spies.onOpenCode,
          onResetView: spies.onResetView,
          onCameraBack: spies.onCameraBack,
          onSubtabPrev: spies.onSubtabPrev,
          onSubtabNext: spies.onSubtabNext,
          onSubtabIndex: spies.onSubtabIndex,
          onToggleInspector: spies.onToggleInspector,
          onToggleDiffDiag: spies.onToggleDiffDiag,
          onToggleAnomaly: spies.onToggleAnomaly,
          onPagePrev: spies.onPagePrev,
          onPageNext: spies.onPageNext,
          onCustomKey: { t: spies.customT, 'shift+i': spies.customShiftI }
        }}
      />
    )
    const root = screen.getByTestId('view-root')

    fireEvent.keyDown(root, { key: 'f', code: 'KeyF' })
    fireEvent.keyDown(root, { key: '=', code: 'Equal' })
    fireEvent.keyDown(root, { key: '-', code: 'Minus' })
    fireEvent.keyDown(root, { key: '0', code: 'Digit0' })
    fireEvent.keyDown(root, { key: ')', code: 'Digit0', shiftKey: true })
    fireEvent.keyDown(root, { key: '/', code: 'Slash' })
    fireEvent.keyDown(root, { key: 'Enter', code: 'Enter' })
    fireEvent.keyDown(root, { key: 'r', code: 'KeyR' })
    fireEvent.keyDown(root, { key: 'Backspace', code: 'Backspace' })
    // Telex biến '[' -> 'ư', ']' -> 'ơ' nhưng event.code vẫn khớp!
    fireEvent.keyDown(root, { key: 'ư', code: 'BracketLeft' })
    fireEvent.keyDown(root, { key: 'ơ', code: 'BracketRight' })
    fireEvent.keyDown(root, { key: '3', code: 'Digit3', ctrlKey: true, altKey: true })
    fireEvent.keyDown(root, { key: 'i', code: 'KeyI' })
    fireEvent.keyDown(root, { key: 'd', code: 'KeyD' })
    fireEvent.keyDown(root, { key: 'x', code: 'KeyX' })
    fireEvent.keyDown(root, { key: 'ArrowLeft', code: 'ArrowLeft', shiftKey: true })
    fireEvent.keyDown(root, { key: 'PageDown', code: 'PageDown' })
    fireEvent.keyDown(root, { key: 't', code: 'KeyT' })
    fireEvent.keyDown(root, { key: 'I', code: 'KeyI', shiftKey: true })
    fireEvent.keyDown(root, { key: '?', code: 'Slash', shiftKey: true })

    expect(spies.onFullscreen).toHaveBeenCalledOnce()
    expect(spies.onZoomIn).toHaveBeenCalledOnce()
    expect(spies.onZoomOut).toHaveBeenCalledOnce()
    expect(spies.onZoomReset).toHaveBeenCalledOnce()
    expect(spies.onFit).toHaveBeenCalledOnce()
    expect(spies.onLocalSearch).toHaveBeenCalledOnce()
    expect(spies.onOpenCode).toHaveBeenCalledOnce()
    expect(spies.onResetView).toHaveBeenCalledOnce()
    expect(spies.onCameraBack).toHaveBeenCalledOnce()
    expect(spies.onSubtabPrev).toHaveBeenCalledOnce()
    expect(spies.onSubtabNext).toHaveBeenCalledOnce()
    expect(spies.onSubtabIndex).toHaveBeenCalledWith(3)
    expect(spies.onToggleInspector).toHaveBeenCalledOnce()
    expect(spies.onToggleDiffDiag).toHaveBeenCalledOnce()
    expect(spies.onToggleAnomaly).toHaveBeenCalledOnce()
    expect(spies.onPagePrev).toHaveBeenCalledOnce()
    expect(spies.onPageNext).toHaveBeenCalledOnce()
    expect(spies.customT).toHaveBeenCalledOnce()
    expect(spies.customShiftI).toHaveBeenCalledOnce()
    expect(openHelp).toHaveBeenCalledOnce()
  })

  it('trong ô lọc của view: chặn phím đơn nhưng vẫn cho Mod+F, Mod+Alt+1..9 và Mod+=/-/0/Shift+0 chạy', () => {
    const onFullscreen = vi.fn()
    const onLocalSearch = vi.fn()
    const onSubtabIndex = vi.fn()
    const onZoomIn = vi.fn()
    const onFit = vi.fn()

    render(
      <>
        <SampleView handlers={{ onFullscreen, onLocalSearch, onSubtabIndex, onZoomIn, onFit }} />
        <input aria-label="Ô nhập ngoài view" />
      </>
    )

    const localInput = screen.getByLabelText('Ô lọc cục bộ')
    fireEvent.keyDown(localInput, { key: 'f', code: 'KeyF' })
    expect(onFullscreen).not.toHaveBeenCalled()

    fireEvent.keyDown(localInput, { key: 'f', code: 'KeyF', ctrlKey: true })
    fireEvent.keyDown(localInput, { key: '5', code: 'Digit5', ctrlKey: true, altKey: true })
    fireEvent.keyDown(localInput, { key: '=', code: 'Equal', ctrlKey: true })
    fireEvent.keyDown(localInput, { key: ')', code: 'Digit0', ctrlKey: true, shiftKey: true })
    expect(onLocalSearch).toHaveBeenCalledOnce()
    expect(onSubtabIndex).toHaveBeenCalledWith(5)
    expect(onZoomIn).toHaveBeenCalledOnce()
    expect(onFit).toHaveBeenCalledOnce()

    // Ô input ngoài view không kích hoạt Mod+F của view
    const outsideInput = screen.getByLabelText('Ô nhập ngoài view')
    fireEvent.keyDown(outsideInput, { key: 'f', code: 'KeyF', ctrlKey: true })
    expect(onLocalSearch).toHaveBeenCalledOnce()
  })

  it('chặn hoàn toàn khi editorFocus, terminalFocus, dialogOpen, panel khác hoặc Enter trên button', () => {
    const onFullscreen = vi.fn()
    const onOpenCode = vi.fn()
    const { rerender } = render(
      <>
        <SampleView handlers={{ onFullscreen, onOpenCode }} />
        <div className="monaco-editor"><textarea aria-label="Monaco" /></div>
        <section className="terminal-panel"><div className="terminal-view"><textarea aria-label="Term" /></div></section>
        <div className="tree-view" role="tree" tabIndex={0} aria-label="Tree" />
      </>
    )

    fireEvent.keyDown(screen.getByLabelText('Monaco'), { key: 'f', code: 'KeyF' })
    fireEvent.keyDown(screen.getByLabelText('Term'), { key: 'f', code: 'KeyF' })
    fireEvent.keyDown(screen.getByRole('tree'), { key: 'f', code: 'KeyF' })
    fireEvent.keyDown(screen.getByRole('button', { name: 'Nút hành động' }), { key: 'Enter', code: 'Enter' })
    expect(onFullscreen).not.toHaveBeenCalled()
    expect(onOpenCode).not.toHaveBeenCalled()

    rerender(
      <>
        <SampleView handlers={{ onFullscreen, onOpenCode }} />
        <div role="dialog" aria-label="Modal" />
      </>
    )
    fireEvent.keyDown(screen.getByTestId('view-root'), { key: 'f', code: 'KeyF' })
    expect(onFullscreen).not.toHaveBeenCalled()
  })

  it('tự động đăng ký và dọn sạch metadata phím cục bộ cho Cheatsheet Modal', () => {
    const { unmount } = render(
      <>
        <ActiveShortcutsProbe />
        <SampleView
          handlers={{
            scopeLabel: 'DatabaseView',
            onFullscreen: vi.fn(),
            onToggleInspector: vi.fn(),
            localShortcuts: [{ key: 'p', title: 'Bật/tắt Nền giấy' }]
          }}
        />
      </>
    )

    const items = getActiveLocalShortcuts()
    expect(items.some((i) => i.key === 'f' && i.scope === 'DatabaseView')).toBe(true)
    expect(items.some((i) => i.key === 'i' && i.scope === 'DatabaseView')).toBe(true)
    expect(items.some((i) => i.key === 'p' && i.title === 'Bật/tắt Nền giấy')).toBe(true)
    expect(Number(screen.getByTestId('meta-count').textContent)).toBe(items.length)

    const extraOff = registerActiveLocalShortcuts([{ key: { win: 'alt+[', mac: 'ctrl+alt+[' }, title: 'Bước trước', scope: 'TourPanel' }])
    offs.push(extraOff)
    expect(getActiveLocalShortcuts().some((i) => i.scope === 'TourPanel')).toBe(true)

    extraOff()
    unmount()
    expect(getActiveLocalShortcuts()).toEqual([])
  })
})
