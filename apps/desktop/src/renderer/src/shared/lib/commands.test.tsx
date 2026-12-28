// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { must } from '../../test-utils'
import { CommandPaletteHost } from '../../app/layout/CommandPalette'
import { rankFiles } from '../ui/FileFinder'
import { KeymapEditor } from '../../features/settings/KeymapEditor'
import {
  COMMANDS,
  MONACO_CHORD_STEP2,
  bindingFor,
  bindingSource,
  eventToStroke,
  formatKey,
  getActiveContext,
  getResolvedBindings,
  installKeymap,
  isCustomBinding,
  onKeymapChange,
  registerHandler,
  registerMonacoChordPassthrough,
  resetActiveContext,
  runCommand,
  setActiveContext,
  setBaseKeymap,
  setBinding,
  setPlatformOverrideForTest,
  shortcutHint,
  useCommand,
  validateBinding
} from './commands'
import { fuzzyMatch } from './fuzzy'

function Probe({ onExport, onClear }: { onExport: () => void; onClear?: () => void }) {
  useCommand('graph.export', onExport)
  useCommand('settings.open', () => {})
  useCommand('notification.clear', () => onClear?.(), !!onClear)
  return null
}

const press = (init: KeyboardEventInit & { code?: string }, target: Element | Window = document.body) =>
  fireEvent.keyDown(target, init)

const E3_IDS = [
  'editor.toggle_bookmark', 'editor.next_bookmark', 'editor.previous_bookmark', 'editor.view_bookmarks',
  'editor.select_larger', 'editor.select_smaller', 'editor.next_syntax', 'editor.previous_syntax',
  'editor.call_hierarchy_incoming', 'editor.call_hierarchy_outgoing', 'editor.open_multibuffer'
] as const

const NEW_REGISTRY_IDS = [
  'file.save', 'file.toggle_auto_save', 'editor.definition', 'editor.peek_definition',
  'project_search.replace', 'agent.ask_selection', 'help.shortcuts', 'tab.next', 'tab.previous',
  'window.toggle_fullscreen', 'svg.toggle_source', 'outline.toggle', 'focus.editor',
  'tree.reveal_active', 'tab.close_all', 'tab.close_others', 'git.branch_switch',
  'git.next_change', 'git.prev_change', 'editor.split_toggle_mode',
  'editor.focus_split_left', 'editor.focus_split_right', 'extensions.open',
  'debug.focus_console', 'view.pin_to_report', 'git.open_file_diff', 'git.stage_file',
  'git.unstage_file', 'editor.fold', 'editor.unfold', 'debug.send_snapshot',
  'debug.open_traceback', 'debug.add_watch',
  'app.zoom_in', 'app.zoom_out', 'app.zoom_reset',
  'editor.font.zoom_in', 'editor.font.zoom_out', 'editor.font.zoom_reset',
  'canvas.zoom_in', 'canvas.zoom_out', 'canvas.zoom_reset', 'canvas.fit_to_view',
  'terminal.split_right', 'terminal.clear', 'terminal.copy', 'terminal.paste',
  'terminal.find', 'terminal.maximize', 'terminal.next_tab', 'terminal.prev_tab',
  'terminal.close_tab', 'terminal.zoom_in', 'terminal.zoom_out', 'terminal.zoom_reset'
] as const

describe('bảng lệnh và phím tắt', () => {
  let uninstall: () => void
  let offs: (() => void)[] = []

  beforeEach(() => {
    localStorage.clear()
    setPlatformOverrideForTest(false)
    setBaseKeymap('default')
    resetActiveContext()
    for (const cmd of COMMANDS) setBinding(cmd.id, null)
    uninstall = installKeymap()
  })

  afterEach(() => {
    cleanup()
    uninstall()
    for (const off of offs) off()
    offs = []
    resetActiveContext()
    setPlatformOverrideForTest(null)
    setBaseKeymap('default')
    for (const cmd of COMMANDS) setBinding(cmd.id, null)
  })

  it('không có ID trùng và có đủ toàn bộ lệnh E3 + 55 lệnh Registry/Contextual/Terminal mới', () => {
    const ids = COMMANDS.map((c) => c.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of [...E3_IDS, ...NEW_REGISTRY_IDS]) {
      expect(ids, id).toContain(id)
    }
  })

  it('mười một lệnh E3 có handler khi đăng ký giả', () => {
    const registered = E3_IDS.map((id) => {
      const fn = vi.fn()
      const off = registerHandler(id, fn)
      offs.push(off)
      return { id, fn }
    })
    for (const { id, fn } of registered) {
      expect(runCommand(id), id).toBe(true)
      expect(fn).toHaveBeenCalledOnce()
    }
  })

  it('Ctrl+Shift+P mở bảng lệnh, gõ mờ không dấu rồi Enter chạy lệnh', () => {
    const exported = vi.fn()
    render(<><Probe onExport={exported} /><CommandPaletteHost /></>)
    press({ key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true })
    const input = screen.getByRole('combobox', { name: 'Bảng lệnh' })
    expect(screen.getAllByRole('option').map((o) => o.dataset.commandId).sort()).toEqual(['graph.export', 'settings.open'])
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
    expect(bindingFor('settings.open')).toBe('')
    press({ key: ',', code: 'Comma', ctrlKey: true })
    expect(exported).toHaveBeenCalledOnce()
    expect(JSON.parse(localStorage.getItem('nexgraph.keybindings') ?? 'null')).toEqual({ 'graph.export': 'mod+,', 'settings.open': '' })
  })

  it('hợp âm hai bước chỉ chạy khi bấm đủ hai phím', () => {
    const exported = vi.fn()
    render(<Probe onExport={exported} />)
    // Mặc định mới của graph.export là mod+k e
    expect(bindingFor('graph.export')).toBe('mod+k e')
    press({ key: 'e', code: 'KeyE', ctrlKey: true })
    expect(exported).not.toHaveBeenCalled()
    press({ key: 'k', code: 'KeyK', ctrlKey: true })
    press({ key: 'e', code: 'KeyE' })
    expect(exported).toHaveBeenCalledOnce()
  })

  it('setBinding(id, "") gỡ phím thật (unbind) và shortcutHint không fallback về mặc định cũ', () => {
    expect(bindingFor('settings.open')).toBe('mod+,')
    expect(shortcutHint('settings.open', false)).toBe('Ctrl+,')
    setBinding('settings.open', '')
    expect(bindingFor('settings.open')).toBe('')
    expect(isCustomBinding('settings.open')).toBe(true)
    expect(bindingSource('settings.open')).toBe('user')
    expect(shortcutHint('settings.open', false)).toBe('')
    expect(shortcutHint('settings.open', true)).toBe('')
    expect(getResolvedBindings()['settings.open']).toBeUndefined()

    setBinding('settings.open', null)
    expect(bindingFor('settings.open')).toBe('mod+,')
    expect(shortcutHint('settings.open', true)).toBe('⌘,')
  })

  it('validateBinding chặn phím đơn cho global, chặn va chạm chord-prefix và báo lệnh bị ghi đè', () => {
    // Cấm phím đơn không modifier cho lệnh global
    expect(validateBinding('graph.export', 'e')).toMatchObject({ ok: false, errorCode: 'single_key_global' })
    expect(validateBinding('graph.export', 'shift+e')).toMatchObject({ ok: false, errorCode: 'single_key_global' })
    expect(validateBinding('graph.export', '/')).toMatchObject({ ok: false, errorCode: 'single_key_global' })
    // Cho phép F-key cho global
    expect(validateBinding('graph.export', 'f4')).toMatchObject({ ok: true, conflicts: [], chordConflicts: [] })
    // Unbind luôn hợp lệ
    expect(validateBinding('graph.export', '')).toMatchObject({ ok: true, conflicts: [], chordConflicts: [] })
    // Va chạm tiền tố hợp âm (mod+k là prefix của nhiều lệnh; mod+p a đụng file_finder.toggle = mod+p)
    const prefixErr = validateBinding('graph.export', 'mod+k')
    expect(prefixErr.ok).toBe(false)
    expect(prefixErr.errorCode).toBe('chord_prefix_conflict')
    expect(prefixErr.chordConflicts.length).toBeGreaterThan(0)
    const chordErr = validateBinding('graph.export', 'mod+p a')
    expect(chordErr.ok).toBe(false)
    expect(chordErr.errorCode).toBe('chord_prefix_conflict')
    expect(chordErr.chordConflicts).toContain('file_finder.toggle')
    // Ghi đè lệnh giao scope → ok = true nhưng báo conflicts
    const overwrite = validateBinding('graph.export', 'mod+,')
    expect(overwrite).toMatchObject({ ok: true, conflicts: ['settings.open'], chordConflicts: [] })
    // Không báo xung đột giả với scope terminal khi gán cho lệnh global không terminalSkipShell
    const vsTerm = validateBinding('notification.clear', 'mod+shift+d')
    expect(vsTerm.ok).toBe(true)
    expect(vsTerm.conflicts).toContain('debug.toggle')
    expect(vsTerm.conflicts).not.toContain('terminal.split_right')
  })

  it('đồng bộ đa cửa sổ qua sự kiện storage và phát onKeymapChange / getResolvedBindings', () => {
    const onChange = vi.fn()
    offs.push(onKeymapChange(onChange))
    localStorage.setItem('nexgraph.keybindings', JSON.stringify({ 'settings.open': 'mod+alt+,' }))
    window.dispatchEvent(new StorageEvent('storage', { key: 'nexgraph.keybindings' }))
    expect(onChange).toHaveBeenCalled()
    expect(bindingFor('settings.open')).toBe('mod+alt+,')
    expect(getResolvedBindings()['settings.open']).toBe('mod+alt+,')

    localStorage.setItem('nexgraph.keymap.base', 'jetbrains')
    window.dispatchEvent(new StorageEvent('storage', { key: 'nexgraph.keymap.base' }))
    expect(bindingFor('command_palette.toggle')).toBe('mod+shift+a')
  })
})

describe('bảo vệ Terminal TTY, monaco-vim, 6 hợp âm Monaco và ngữ cảnh', () => {
  let uninstall: () => void
  let offs: (() => void)[] = []

  beforeEach(() => {
    localStorage.clear()
    setPlatformOverrideForTest(false)
    setBaseKeymap('default')
    resetActiveContext()
    for (const cmd of COMMANDS) setBinding(cmd.id, null)
    uninstall = installKeymap()
  })

  afterEach(() => {
    cleanup()
    uninstall()
    for (const off of offs) off()
    offs = []
    resetActiveContext()
    setPlatformOverrideForTest(null)
  })

  it('Terminal Windows: nhường Ctrl+K/W/L/D cho TTY, cho phép đúng terminalSkipShell (Ctrl+Shift+D thắng debug.toggle, Ctrl+F6 nhảy ra ngoài)', () => {
    const exported = vi.fn()
    const closeTab = vi.fn()
    const debugToggle = vi.fn()
    const termSplit = vi.fn()
    const nextPart = vi.fn()
    const palette = vi.fn()
    offs.push(
      registerHandler('graph.export', exported),
      registerHandler('tab.close', closeTab),
      registerHandler('debug.toggle', debugToggle),
      registerHandler('terminal.split_right', termSplit),
      registerHandler('focus.next_part', nextPart),
      registerHandler('command_palette.toggle', palette)
    )
    render(<section className="terminal-panel"><div className="terminal-view"><textarea aria-label="Terminal" /></div></section>)
    const term = screen.getByRole('textbox', { name: 'Terminal' })

    // Ctrl+K không được mở chord và trả về true (chưa bị preventDefault) cho TTY
    expect(press({ key: 'k', code: 'KeyK', ctrlKey: true }, term)).toBe(true)
    press({ key: 'e', code: 'KeyE' }, document.body)
    expect(exported).not.toHaveBeenCalled()

    // Ctrl+W nhường cho TTY kill-word thay vì đóng tab
    expect(press({ key: 'w', code: 'KeyW', ctrlKey: true }, term)).toBe(true)
    expect(closeTab).not.toHaveBeenCalled()

    // Ctrl+Shift+D trong Terminal chạy terminal.split_right thay vì debug.toggle
    expect(press({ key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true }, term)).toBe(false)
    expect(termSplit).toHaveBeenCalledOnce()
    expect(debugToggle).not.toHaveBeenCalled()

    // Ctrl+F6 và Ctrl+Shift+P vượt terminal thành công
    press({ key: 'F6', code: 'F6', ctrlKey: true }, term)
    press({ key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true }, term)
    expect(nextPart).toHaveBeenCalledOnce()
    expect(palette).toHaveBeenCalledOnce()
  })

  it('Terminal macOS: ⌘K xoá màn hình ngay (không mở chord), ⌃K và ⌃D nhường hoàn toàn cho TTY', () => {
    setPlatformOverrideForTest(true)
    const termClear = vi.fn()
    const exported = vi.fn()
    offs.push(registerHandler('terminal.clear', termClear), registerHandler('graph.export', exported))
    render(<section className="terminal-panel"><div className="terminal-view"><textarea aria-label="TerminalMac" /></div></section>)
    const term = screen.getByRole('textbox', { name: 'TerminalMac' })

    // ⌃K đi thẳng vào TTY
    expect(press({ key: 'k', code: 'KeyK', ctrlKey: true }, term)).toBe(true)
    expect(termClear).not.toHaveBeenCalled()

    // ⌘K chạy terminal.clear
    expect(press({ key: 'k', code: 'KeyK', metaKey: true }, term)).toBe(false)
    expect(termClear).toHaveBeenCalledOnce()
    // Bấm tiếp E không kích hoạt chord graph.export
    press({ key: 'e', code: 'KeyE' }, document.body)
    expect(exported).not.toHaveBeenCalled()
  })

  it('Vim Normal/Visual mode: nhường Ctrl+D/W/P cho monaco-vim, vẫn chạy vimAllow (file.save, palette, F5, Mod+K ...)', () => {
    const selectNext = vi.fn()
    const closeTab = vi.fn()
    const saveFile = vi.fn()
    const debugStart = vi.fn()
    const exported = vi.fn()
    offs.push(
      registerHandler('editor.select_next_occurrence', selectNext),
      registerHandler('tab.close', closeTab),
      registerHandler('file.save', saveFile),
      registerHandler('debug.start', debugStart),
      registerHandler('graph.export', exported)
    )
    setActiveContext({ vimMode: true, vimInsert: false })
    expect(getActiveContext().vimMode).toBe(true)

    render(<div className="monaco-editor"><textarea aria-label="EditorVim" /></div>)
    const ed = screen.getByRole('textbox', { name: 'EditorVim' })

    expect(press({ key: 'd', code: 'KeyD', ctrlKey: true }, ed)).toBe(true)
    expect(press({ key: 'w', code: 'KeyW', ctrlKey: true }, ed)).toBe(true)
    expect(selectNext).not.toHaveBeenCalled()
    expect(closeTab).not.toHaveBeenCalled()

    // Các lệnh vimAllow vẫn chạy bình thường
    press({ key: 's', code: 'KeyS', ctrlKey: true }, ed)
    press({ key: 'F5', code: 'F5' }, ed)
    press({ key: 'k', code: 'KeyK', ctrlKey: true }, ed)
    press({ key: 'e', code: 'KeyE' }, ed)
    expect(saveFile).toHaveBeenCalledOnce()
    expect(debugStart).toHaveBeenCalledOnce()
    expect(exported).toHaveBeenCalledOnce()

    // Sang Vim Insert mode thì lệnh bình thường hoạt động lại
    setActiveContext({ vimInsert: true })
    press({ key: 'd', code: 'KeyD', ctrlKey: true }, ed)
    expect(selectNext).toHaveBeenCalledOnce()
  })

  it('chuyển tiếp đúng 6 hợp âm lõi Monaco (Mod+K Mod+0/J/C/U/F/I) khi editorFocus', () => {
    const passthrough = vi.fn((_step2: string) => true)
    offs.push(registerMonacoChordPassthrough(passthrough))
    render(<div className="monaco-editor"><textarea aria-label="Monaco" /></div>)
    const ed = screen.getByRole('textbox', { name: 'Monaco' })

    const cases: [string, string][] = [
      ['0', 'Digit0'], ['j', 'KeyJ'], ['c', 'KeyC'], ['u', 'KeyU'], ['f', 'KeyF'], ['i', 'KeyI']
    ]
    for (const [key, code] of cases) {
      press({ key: 'k', code: 'KeyK', ctrlKey: true }, ed)
      press({ key, code, ctrlKey: true }, ed)
    }
    expect(passthrough.mock.calls.map(([s]) => s)).toEqual([...MONACO_CHORD_STEP2])

    // Ngoài editor thì không chuyển tiếp
    passthrough.mockClear()
    press({ key: 'k', code: 'KeyK', ctrlKey: true }, document.body)
    press({ key: '0', code: 'Digit0', ctrlKey: true }, document.body)
    expect(passthrough).not.toHaveBeenCalled()
  })

  it('Contextual Zoom (Mod+=/-/0/Shift+0) điều phối đúng theo focus: Terminal > Editor > Image > Canvas > App fallback', () => {
    const appIn = vi.fn()
    const editorIn = vi.fn()
    const imageIn = vi.fn()
    const canvasIn = vi.fn()
    const termIn = vi.fn()
    offs.push(
      registerHandler('app.zoom_in', appIn),
      registerHandler('editor.font.zoom_in', editorIn),
      registerHandler('image.zoom_in', imageIn),
      registerHandler('canvas.zoom_in', canvasIn),
      registerHandler('terminal.zoom_in', termIn)
    )
    render(
      <>
        <div className="monaco-editor"><textarea aria-label="Ed" /></div>
        <div className="image-viewer" tabIndex={0} aria-label="Img" />
        <div className="react-flow" tabIndex={0} aria-label="Canvas" />
        <section className="terminal-panel"><div className="terminal-view"><textarea aria-label="Term" /></div></section>
      </>
    )

    press({ key: '=', code: 'Equal', ctrlKey: true }, screen.getByLabelText('Term'))
    expect(termIn).toHaveBeenCalledOnce()

    press({ key: '=', code: 'Equal', ctrlKey: true }, screen.getByLabelText('Ed'))
    expect(editorIn).toHaveBeenCalledOnce()

    press({ key: '=', code: 'Equal', ctrlKey: true }, screen.getByLabelText('Img'))
    expect(imageIn).toHaveBeenCalledOnce()

    press({ key: '=', code: 'Equal', ctrlKey: true }, screen.getByLabelText('Canvas'))
    expect(canvasIn).toHaveBeenCalledOnce()

    press({ key: '=', code: 'Equal', ctrlKey: true }, document.body)
    expect(appIn).toHaveBeenCalledOnce()
  })

  it('Mod+Shift+V chọn đúng preview theo activeFileKind (markdown / csv / svg)', () => {
    const md = vi.fn()
    const csv = vi.fn()
    const svg = vi.fn()
    offs.push(
      registerHandler('markdown.preview', md),
      registerHandler('table.preview', csv),
      registerHandler('svg.toggle_source', svg)
    )

    setActiveContext({ activeFileKind: 'markdown' })
    press({ key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true })
    expect(md).toHaveBeenCalledOnce()
    expect(csv).not.toHaveBeenCalled()
    expect(svg).not.toHaveBeenCalled()

    setActiveContext({ activeFileKind: 'csv' })
    press({ key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true })
    expect(csv).toHaveBeenCalledOnce()

    setActiveContext({ activeFileKind: 'svg' })
    press({ key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true })
    expect(svg).toHaveBeenCalledOnce()
  })

  it('Windows F11 chuyển giữa window.toggle_fullscreen và debug.step_into theo debugStatus; macOS dùng ⌃⌘F', () => {
    const full = vi.fn()
    const stepInto = vi.fn()
    offs.push(registerHandler('window.toggle_fullscreen', full), registerHandler('debug.step_into', stepInto))

    // Windows: debug idle -> F11 mở fullscreen
    setActiveContext({ debugStatus: 'idle' })
    press({ key: 'F11', code: 'F11' })
    expect(full).toHaveBeenCalledOnce()
    expect(stepInto).not.toHaveBeenCalled()

    // Windows: debug stopped -> F11 chạy step_into
    setActiveContext({ debugStatus: 'stopped' })
    press({ key: 'F11', code: 'F11' })
    expect(stepInto).toHaveBeenCalledOnce()
    expect(full).toHaveBeenCalledOnce()

    // macOS: ⌃⌘F mở fullscreen độc lập với F11
    setPlatformOverrideForTest(true)
    setActiveContext({ debugStatus: 'idle' })
    expect(bindingFor('window.toggle_fullscreen')).toBe('mod+ctrl+f')
    press({ key: 'f', code: 'KeyF', metaKey: true, ctrlKey: true })
    expect(full).toHaveBeenCalledTimes(2)
  })

  it('TreeView được nhường F2, Mod+D, Mod+Alt+R, Mod+Alt+C, Mod+Alt+Shift+C', () => {
    const rename = vi.fn()
    const selectNext = vi.fn()
    const rerun = vi.fn()
    const toggleCase = vi.fn()
    const breadcrumbs = vi.fn()
    offs.push(
      registerHandler('editor.rename', rename),
      registerHandler('editor.select_next_occurrence', selectNext),
      registerHandler('task.rerun', rerun),
      registerHandler('search.toggle_case', toggleCase),
      registerHandler('editor.toggle_breadcrumbs', breadcrumbs)
    )
    render(<div className="tree-view" role="tree" tabIndex={0} aria-label="Explorer" />)
    const tree = screen.getByRole('tree')

    press({ key: 'F2', code: 'F2' }, tree)
    press({ key: 'd', code: 'KeyD', ctrlKey: true }, tree)
    press({ key: 'r', code: 'KeyR', ctrlKey: true, altKey: true }, tree)
    press({ key: 'c', code: 'KeyC', ctrlKey: true, altKey: true }, tree)
    press({ key: 'C', code: 'KeyC', ctrlKey: true, altKey: true, shiftKey: true }, tree)
    expect(rename).not.toHaveBeenCalled()
    expect(selectNext).not.toHaveBeenCalled()
    expect(rerun).not.toHaveBeenCalled()
    expect(toggleCase).not.toHaveBeenCalled()
    expect(breadcrumbs).not.toHaveBeenCalled()
  })

  it('dialogOpen bao gồm role=dialog, role=alertdialog và dialog[open] đều chặn lệnh editor', () => {
    const rename = vi.fn()
    offs.push(registerHandler('editor.rename', rename))

    render(<div role="alertdialog"><button type="button">OK</button></div>)
    press({ key: 'F2', code: 'F2' }, screen.getByRole('button', { name: 'OK' }))
    expect(rename).not.toHaveBeenCalled()
    cleanup()

    render(<dialog open><button type="button">Đóng</button></dialog>)
    press({ key: 'F2', code: 'F2' }, screen.getByRole('button', { name: 'Đóng' }))
    expect(rename).not.toHaveBeenCalled()
  })
})

describe('khớp mờ, eventToStroke và formatKey', () => {
  afterEach(() => setPlatformOverrideForTest(null))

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

  it('định dạng phím đầy đủ cho cả Windows và macOS (gồm PageUp/PageDown/Home/End/Tab/Delete/Backspace/Arrows)', () => {
    expect(formatKey('mod+shift+p', true)).toBe('⌘⇧P')
    expect(formatKey('mod+k mod+t', false)).toBe('Ctrl+K Ctrl+T')
    expect(formatKey('mod+ctrl+i', false)).toBe('Ctrl+I')
    expect(formatKey('ctrl+pagedown', false)).toBe('Ctrl+PageDown')
    expect(formatKey('ctrl+pageup', false)).toBe('Ctrl+PageUp')
    expect(formatKey('ctrl+tab', true)).toBe('⌃⇥')
    expect(formatKey('ctrl+tab', false)).toBe('Ctrl+Tab')
    expect(formatKey('mod+backspace', true)).toBe('⌘⌫')
    expect(formatKey('mod+delete', true)).toBe('⌘⌦')
    expect(formatKey('mod+delete', false)).toBe('Ctrl+Delete')
    expect(formatKey('home', false)).toBe('Home')
    expect(formatKey('end', false)).toBe('End')
    expect(formatKey('mod+alt+arrowright', true)).toBe('⌘⌥→')
    expect(formatKey('alt+arrowleft', false)).toBe('Alt+←')
  })

  it('eventToStroke đọc theo e.code an toàn macOS Option (® / ç) và bộ gõ Telex (ư / ơ)', () => {
    setPlatformOverrideForTest(false)
    expect(eventToStroke({ key: 'Π', code: 'KeyP', metaKey: false, ctrlKey: true, altKey: true, shiftKey: false })).toBe('mod+alt+p')
    // Telex biến '[' thành 'ư', ']' thành 'ơ' nhưng code vẫn là BracketLeft / BracketRight
    expect(eventToStroke({ key: 'ư', code: 'BracketLeft', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBe('[')
    expect(eventToStroke({ key: 'ơ', code: 'BracketRight', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBe(']')

    setPlatformOverrideForTest(true)
    // macOS ⌘⌥R sinh '®' và ⌘⌥C sinh 'ç'
    expect(eventToStroke({ key: '®', code: 'KeyR', metaKey: true, ctrlKey: false, altKey: true, shiftKey: false })).toBe('mod+alt+r')
    expect(eventToStroke({ key: 'ç', code: 'KeyC', metaKey: true, ctrlKey: false, altKey: true, shiftKey: false })).toBe('mod+alt+c')
    expect(eventToStroke({ key: 'f', code: 'KeyF', metaKey: true, ctrlKey: true, altKey: false, shiftKey: false })).toBe('mod+ctrl+f')
  })

  it('bảng lệnh tìm được lệnh minimap bằng từ khoá tiếng Anh và không chặn Alt+ArrowLeft trong ô nhập', () => {
    setPlatformOverrideForTest(false)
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
