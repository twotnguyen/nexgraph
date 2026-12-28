// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ESCAPE_PRIORITY, getEscapeLayerCount, pushEscapeLayer, useEscapeLayer } from './escapeStack'

function LayerHarness({
  priority,
  enabled = true,
  onEscape
}: {
  priority: number
  enabled?: boolean
  onEscape: () => void
}) {
  useEscapeLayer(priority, enabled, onEscape)
  return null
}

describe('escapeStack (hàng đợi LIFO đóng đúng 1 lớp/lần nhấn)', () => {
  afterEach(() => {
    cleanup()
    expect(getEscapeLayerCount()).toBe(0)
  })

  it('xuất đúng 8 mức ESCAPE_PRIORITY tăng dần từ SIDEBAR_BLUR đến INLINE_EDIT', () => {
    expect(ESCAPE_PRIORITY).toEqual({
      INLINE_EDIT: 90,
      MENU: 80,
      DIALOG: 70,
      LIGHTBOX: 60,
      FULLSCREEN: 50,
      INSPECTOR: 40,
      OVERLAY: 30,
      SIDEBAR_BLUR: 20
    })
  })

  it('đóng đúng 1 lớp có độ ưu tiên cao nhất trên mỗi lần nhấn Esc', () => {
    const order: string[] = []
    let openDialog = true
    let openInspector = true
    let openFullscreen = true

    const { rerender } = render(
      <>
        <LayerHarness priority={ESCAPE_PRIORITY.INSPECTOR} enabled={openInspector} onEscape={() => { order.push('inspector'); openInspector = false }} />
        <LayerHarness priority={ESCAPE_PRIORITY.DIALOG} enabled={openDialog} onEscape={() => { order.push('dialog'); openDialog = false }} />
        <LayerHarness priority={ESCAPE_PRIORITY.FULLSCREEN} enabled={openFullscreen} onEscape={() => { order.push('fullscreen'); openFullscreen = false }} />
      </>
    )

    fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' })
    expect(order).toEqual(['dialog'])

    rerender(
      <>
        <LayerHarness priority={ESCAPE_PRIORITY.INSPECTOR} enabled={openInspector} onEscape={() => { order.push('inspector'); openInspector = false }} />
        <LayerHarness priority={ESCAPE_PRIORITY.DIALOG} enabled={openDialog} onEscape={() => { order.push('dialog'); openDialog = false }} />
        <LayerHarness priority={ESCAPE_PRIORITY.FULLSCREEN} enabled={openFullscreen} onEscape={() => { order.push('fullscreen'); openFullscreen = false }} />
      </>
    )
    fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' })
    expect(order).toEqual(['dialog', 'fullscreen'])

    rerender(
      <>
        <LayerHarness priority={ESCAPE_PRIORITY.INSPECTOR} enabled={openInspector} onEscape={() => { order.push('inspector'); openInspector = false }} />
        <LayerHarness priority={ESCAPE_PRIORITY.DIALOG} enabled={openDialog} onEscape={() => { order.push('dialog'); openDialog = false }} />
        <LayerHarness priority={ESCAPE_PRIORITY.FULLSCREEN} enabled={openFullscreen} onEscape={() => { order.push('fullscreen'); openFullscreen = false }} />
      </>
    )
    fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' })
    expect(order).toEqual(['dialog', 'fullscreen', 'inspector'])
  })

  it('trong cùng mức ưu tiên, lớp đăng ký sau cùng (LIFO) đóng trước', () => {
    const first = vi.fn()
    const second = vi.fn()
    const off1 = pushEscapeLayer(ESCAPE_PRIORITY.DIALOG, first)
    const off2 = pushEscapeLayer(ESCAPE_PRIORITY.DIALOG, second)
    try {
      fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' })
      expect(second).toHaveBeenCalledOnce()
      expect(first).not.toHaveBeenCalled()
    } finally {
      off2()
      off1()
    }
  })

  it('bỏ qua Shift+Esc, sự kiện đã preventDefault và khi focus ở [data-keymap-recorder]', () => {
    const onEscape = vi.fn()
    render(
      <>
        <LayerHarness priority={ESCAPE_PRIORITY.DIALOG} onEscape={onEscape} />
        <span data-keymap-recorder tabIndex={0} role="textbox" aria-label="Recorder" />
      </>
    )

    fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape', shiftKey: true })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Recorder' }), { key: 'Escape', code: 'Escape' })

    const blocked = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', cancelable: true })
    blocked.preventDefault()
    window.dispatchEvent(blocked)

    expect(onEscape).not.toHaveBeenCalled()

    fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' })
    expect(onEscape).toHaveBeenCalledOnce()
  })

  it('cập nhật callback handler qua re-render mà vẫn giữ nguyên thứ tự LIFO', () => {
    const calls: string[] = []
    const { rerender } = render(
      <>
        <LayerHarness priority={ESCAPE_PRIORITY.OVERLAY} onEscape={() => calls.push('old-bottom')} />
        <LayerHarness priority={ESCAPE_PRIORITY.OVERLAY} onEscape={() => calls.push('top')} />
      </>
    )
    rerender(
      <>
        <LayerHarness priority={ESCAPE_PRIORITY.OVERLAY} onEscape={() => calls.push('updated-bottom')} />
        <LayerHarness priority={ESCAPE_PRIORITY.OVERLAY} onEscape={() => calls.push('top')} />
      </>
    )
    fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' })
    expect(calls).toEqual(['top'])
  })
})
