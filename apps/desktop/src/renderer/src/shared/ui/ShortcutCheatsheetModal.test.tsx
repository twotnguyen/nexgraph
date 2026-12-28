// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  formatKey,
  resetActiveContext,
  setActiveContext,
  setBaseKeymap,
  setBinding,
  setPlatformOverrideForTest
} from '../lib/commands'
import { ESCAPE_PRIORITY, pushEscapeLayer } from '../lib/escapeStack'
import { setLocale } from '../lib/locale'
import { registerActiveLocalShortcuts } from '../lib/viewShortcuts'
import { ShortcutCheatsheetModal } from './ShortcutCheatsheetModal'

describe('ShortcutCheatsheetModal', () => {
  beforeEach(() => {
    localStorage.clear()
    setBaseKeymap('default')
    setBinding('settings.open', null)
    setBinding('graph.export', null)
    setPlatformOverrideForTest(false)
    setLocale('vi')
    resetActiveContext()
  })

  afterEach(() => {
    setBaseKeymap('default')
    setBinding('settings.open', null)
    setBinding('graph.export', null)
    setPlatformOverrideForTest(null)
    setLocale('vi')
    resetActiveContext()
  })

  it('hiển thị 2 cột: phím cục bộ/ngữ cảnh tại đây và phím toàn cục theo nhóm (Win & Mac)', () => {
    const offLocal = registerActiveLocalShortcuts([
      { key: 'f', title: 'Bật/tắt toàn khung', scope: 'GraphCanvas' },
      { key: 'shift+i', title: 'Cô lập 1 vòng', scope: 'GraphCanvas' }
    ])
    setActiveContext({ activeView: 'graph' })
    try {
      const view = render(<ShortcutCheatsheetModal open onClose={vi.fn()} onEditShortcut={vi.fn()} />)
      const dialog = screen.getByRole('dialog', { name: 'Bảng tra cứu nhanh phím tắt' })
      const col1 = within(dialog).getByRole('region', { name: 'Khả dụng ngay tại đây' })
      const col2 = within(dialog).getByRole('region', { name: 'Phím tắt toàn cục theo nhóm' })

      // Cột 1 gồm phím cục bộ + lệnh theo ngữ cảnh Graph/Canvas
      expect(within(col1).getByText('Bật/tắt toàn khung')).toBeInTheDocument()
      expect(within(col1).getByText('Cô lập 1 vòng')).toBeInTheDocument()
      expect(col1.querySelector('[data-command-id="canvas.zoom_in"]')).not.toBeNull()
      expect(col1.querySelector('[data-command-id="graph.export"]')).not.toBeNull()

      // Cột 2 hiển thị phím toàn cục theo Windows mặc định
      const settingsBtn = col2.querySelector('[data-command-id="settings.open"]')
      expect(settingsBtn).not.toBeNull()
      expect(settingsBtn?.querySelector('kbd')).toHaveTextContent('Ctrl+,')

      // Chuyển sang macOS & Base Keymap VS Code: phản ánh động ngay
      act(() => {
        setPlatformOverrideForTest(true)
        setBaseKeymap('vscode')
      })
      view.rerender(<ShortcutCheatsheetModal open onClose={vi.fn()} onEditShortcut={vi.fn()} />)
      expect(col2.querySelector('[data-command-id="settings.open"] kbd')).toHaveTextContent('⌘,')
      expect(col2.querySelector('[data-command-id="agent.toggle"] kbd')).toHaveTextContent(formatKey('mod+ctrl+i', true))

      // Ghi đè của người dùng phản ánh ngay
      act(() => { setBinding('settings.open', 'mod+alt+,') })
      expect(col2.querySelector('[data-command-id="settings.open"] kbd')).toHaveTextContent('⌘⌥,')
    } finally {
      offLocal()
    }
  })

  it('lọc tìm nhanh trên cả 2 cột và hỗ trợ đổi ngôn ngữ VI/EN', () => {
    const offLocal = registerActiveLocalShortcuts([
      { key: 'f', title: 'Bật/tắt toàn khung', scope: 'DatabaseView' }
    ])
    setLocale('en')
    try {
      render(<ShortcutCheatsheetModal open onClose={vi.fn()} onEditShortcut={vi.fn()} />)
      const dialog = screen.getByRole('dialog', { name: 'Keyboard Shortcuts Cheatsheet' })
      expect(within(dialog).getByText('Toggle Fullscreen View')).toBeInTheDocument()
      const search = within(dialog).getByRole('searchbox', { name: 'Filter shortcuts' })
      fireEvent.change(search, { target: { value: 'export' } })
      expect(dialog.querySelector('[data-command-id="graph.export"]')).not.toBeNull()
      expect(dialog.querySelector('[data-command-id="settings.open"]')).toBeNull()
    } finally {
      offLocal()
    }
  })

  it('bấm vào một lệnh Registry gọi onEditShortcut(commandId)', () => {
    const onEdit = vi.fn()
    render(<ShortcutCheatsheetModal open onClose={vi.fn()} onEditShortcut={onEdit} />)
    const btn = document.querySelector<HTMLButtonElement>('[data-command-id="graph.export"]')
    expect(btn).not.toBeNull()
    if (!btn) throw new Error('missing graph.export button')
    fireEvent.click(btn)
    expect(onEdit).toHaveBeenCalledWith('graph.export')
  })

  it('đóng bằng Esc theo hàng đợi useEscapeLayer(DIALOG) và bẫy focus Tab/Shift+Tab', () => {
    const onClose = vi.fn()
    render(<ShortcutCheatsheetModal open onClose={onClose} onEditShortcut={vi.fn()} />)
    const dialog = screen.getByRole('dialog')
    const closeBtn = screen.getByRole('button', { name: 'Đóng bảng phím tắt' })
    const search = screen.getByRole('searchbox', { name: 'Lọc nhanh phím tắt' })
    expect(search).toHaveFocus()

    // Focus trap: Shift+Tab từ phần tử đầu tiên vòng xuống phần tử cuối
    closeBtn.focus()
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })
    const focusables = dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)')
    expect(document.activeElement).toBe(focusables[focusables.length - 1])

    // Tab từ phần tử cuối vòng về phần tử đầu
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(document.activeElement).toBe(focusables[0])

    // Lớp ưu tiên cao hơn (MENU) ăn Esc trước, sau đó Esc thứ 2 mới đóng Cheatsheet
    const onMenuClose = vi.fn()
    const popMenu = pushEscapeLayer(ESCAPE_PRIORITY.MENU, () => {
      onMenuClose()
      popMenu()
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onMenuClose).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
  })
})
