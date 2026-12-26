// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { must } from '../../test-utils'
import { CommandPaletteHost } from '../../app/layout/CommandPalette'
import { rankFiles } from '../ui/FileFinder'
import { KeymapEditor } from '../../features/settings/KeymapEditor'
import { COMMANDS, bindingFor, eventToStroke, formatKey, installKeymap, registerHandler, runCommand, setBinding, useCommand } from './commands'
import { fuzzyMatch } from './fuzzy'

function Probe({ onExport }: { onExport: () => void }) {
  useCommand('graph.export', onExport)
  useCommand('settings.open', () => {})
  return null
}

// jsdom không phải macOS: mod = Ctrl.
const press = (init: KeyboardEventInit & { code?: string }) => fireEvent.keyDown(document.body, init)
const E3_IDS = [
  'editor.toggle_bookmark', 'editor.next_bookmark', 'editor.previous_bookmark', 'editor.view_bookmarks',
  'editor.select_larger', 'editor.select_smaller', 'editor.next_syntax', 'editor.previous_syntax',
  'editor.call_hierarchy_incoming', 'editor.call_hierarchy_outgoing', 'editor.open_multibuffer'
] as const

describe('bảng lệnh và phím tắt', () => {
  let uninstall: () => void
  beforeEach(() => {
    localStorage.clear()
    setBinding('graph.export', null)
    setBinding('settings.open', null)
    uninstall = installKeymap()
  })
  afterEach(() => uninstall())

  it('mười một lệnh mới có handler khi đăng ký giả', () => {
    const registered = E3_IDS.map((id) => {
      const fn = vi.fn()
      return { id, fn, off: registerHandler(id, fn) }
    })
    try {
      for (const { id, fn } of registered) {
        expect(COMMANDS.some((command) => command.id === id), id).toBe(true)
        expect(runCommand(id), id).toBe(true)
        expect(fn).toHaveBeenCalledOnce()
      }
    } finally {
      for (const { off } of registered) off()
    }
  })

  it('phím mặc định không trùng và không có phím đơn nào nuốt hợp âm', () => {
    const keys = COMMANDS.map((command) => command.key).filter((key): key is string => !!key)
    expect(new Set(keys).size).toBe(keys.length)
    const singles = new Set(keys.filter((key) => !key.includes(' ')))
    expect(keys.filter((key) => key.includes(' ') && singles.has(key.split(' ')[0]))).toEqual([])
  })

  it('Ctrl+Shift+P mở bảng lệnh, gõ mờ không dấu rồi Enter chạy lệnh', () => {
    const exported = vi.fn()
    render(<><Probe onExport={exported} /><CommandPaletteHost /></>)
    press({ key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true })
    const input = screen.getByRole('combobox', { name: 'Bảng lệnh' })
    // Chỉ lệnh có handler ở màn hiện tại mới hiện.
    // editor.indentation_selector có handler toàn cục trong CommandPaletteHost nên cũng hiện ở đây.
    expect(screen.getAllByRole('option').map((o) => o.dataset.commandId).sort()).toEqual(['editor.indentation_selector', 'graph.export', 'settings.open'])
    fireEvent.change(input, { target: { value: 'xuat dt' } })
    expect(screen.getAllByRole('option')).toHaveLength(1)
    vi.useFakeTimers()
    fireEvent.keyDown(input, { key: 'Enter' })
    act(() => vi.runAllTimers())
    vi.useRealTimers()
    expect(exported).toHaveBeenCalledOnce()
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('ghi phím mới ở trang Phím tắt thì phím đó chạy lệnh; phím cũ bị gỡ khỏi lệnh khác', () => {
    const exported = vi.fn()
    render(<><Probe onExport={exported} /><KeymapEditor /></>)
    const row = must(document.querySelector('tr[data-command-id="graph.export"]'))
    fireEvent.click(must(row.querySelector('button')))
    const recorder = screen.getByRole('textbox', { name: 'Nhấn tổ hợp phím mới' })
    fireEvent.keyDown(recorder, { key: ',', code: 'Comma', ctrlKey: true })
    fireEvent.keyDown(recorder, { key: 'Enter' })
    expect(bindingFor('graph.export')).toBe('mod+,')
    expect(bindingFor('settings.open')).toBe('') // trước đó giữ mod+,
    press({ key: ',', code: 'Comma', ctrlKey: true })
    expect(exported).toHaveBeenCalledOnce()
    expect(JSON.parse(localStorage.getItem('nexgraph.keybindings') ?? 'null')).toEqual({ 'graph.export': 'mod+,', 'settings.open': '' })
  })

  it('hợp âm hai bước chỉ chạy khi bấm đủ hai phím', () => {
    const exported = vi.fn()
    setBinding('graph.export', 'mod+k mod+e')
    render(<Probe onExport={exported} />)
    press({ key: 'e', code: 'KeyE', ctrlKey: true })
    expect(exported).not.toHaveBeenCalled()
    press({ key: 'k', code: 'KeyK', ctrlKey: true })
    press({ key: 'e', code: 'KeyE', ctrlKey: true })
    expect(exported).toHaveBeenCalledOnce()
  })

  it('để terminal nhận Ctrl+K thay vì bắt đầu hợp âm toàn cục', () => {
    const exported = vi.fn()
    setBinding('graph.export', 'mod+k mod+e')
    render(<><Probe onExport={exported} /><section className="terminal-panel"><div className="terminal-view"><textarea aria-label="Terminal" /></div></section></>)
    const input = screen.getByRole('textbox', { name: 'Terminal' })
    expect(fireEvent.keyDown(input, { key: 'k', code: 'KeyK', ctrlKey: true })).toBe(true)
    press({ key: 'e', code: 'KeyE', ctrlKey: true })
    expect(exported).not.toHaveBeenCalled()
  })
})

describe('khớp mờ', () => {
  it('khớp dãy con không dấu và ưu tiên đầu từ', () => {
    expect(fuzzyMatch('cd', 'Mở cài đặt')?.positions).toEqual([3, 7])
    expect(fuzzyMatch('xyz', 'Mở cài đặt')).toBeNull()
    expect(must(fuzzyMatch('ws', 'WorkspaceScreen')).score).toBeGreaterThan(must(fuzzyMatch('ws', 'blowsup')).score)
  })

  it('tìm tệp ưu tiên khớp tên tệp hơn khớp thư mục', () => {
    const ranked = rankFiles(['app/main/index.ts', 'src/app.ts', 'docs/main.md'], 'main')
    expect(ranked[0].item).toBe('docs/main.md')
    expect(ranked.map((r) => r.item)).toContain('app/main/index.ts')
    expect(ranked[0].positions).toEqual([5, 6, 7, 8])
  })

  it('định dạng phím theo nền tảng', () => {
    expect(formatKey('mod+shift+p', true)).toBe('⌘⇧P')
    expect(formatKey('mod+k mod+t', false)).toBe('Ctrl+K Ctrl+T')
    expect(formatKey('mod+ctrl+i', false)).toBe('Ctrl+I')
    expect(eventToStroke({ key: 'Π', code: 'KeyP', metaKey: false, ctrlKey: true, altKey: true, shiftKey: false })).toBe('mod+alt+p')
  })

  it('bảng lệnh tìm được lệnh minimap bằng từ khoá tiếng Anh và không chặn Alt+ArrowLeft trong ô nhập', () => {
    const toggleMinimap = vi.fn()
    const navBack = vi.fn()
    const offMinimap = registerHandler('editor.toggle_minimap', toggleMinimap)
    const offNav = registerHandler('navigation.back', navBack)
    const uninstallMap = installKeymap()
    try {
      render(<><CommandPaletteHost /><input aria-label="Ô nhập thử" /></>)
      const box = screen.getByLabelText('Ô nhập thử')
      fireEvent.keyDown(box, { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true })
      expect(navBack).not.toHaveBeenCalled()

      fireEvent.keyDown(document.body, { key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true })
      const paletteInput = screen.getByRole('combobox', { name: 'Bảng lệnh' })
      fireEvent.change(paletteInput, { target: { value: 'minimap' } })
      const opts = screen.getAllByRole('option')
      expect(opts.some((o) => o.dataset.commandId === 'editor.toggle_minimap')).toBe(true)
    } finally {
      uninstallMap()
      offMinimap()
      offNav()
    }
  })
})
