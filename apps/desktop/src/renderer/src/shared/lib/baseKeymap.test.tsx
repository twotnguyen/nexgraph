// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KeymapEditor } from '../../features/settings/KeymapEditor'
import { BASE_KEYMAPS, type BaseKeymapId } from './baseKeymaps'
import {
  COMMANDS,
  MONACO_CHORD_STEP2,
  bindingFor,
  bindingSource,
  installKeymap,
  isCustomBinding,
  layerKeymap,
  registerHandler,
  resolvePlatformKey,
  scopesConflict,
  setBaseKeymap,
  setBinding,
  setPlatformOverrideForTest
} from './commands'

const press = (init: KeyboardEventInit & { code?: string }) => fireEvent.keyDown(document.body, init)
const resetKeymap = () => {
  setBaseKeymap('default')
  for (const command of COMMANDS) setBinding(command.id, null)
}

const EXPECTED_TERMINAL_SKIP_SHELL = [
  'command_palette.toggle', 'focus.next_part', 'focus.previous_part',
  'terminal.toggle', 'terminal.new', 'terminal.split_right', 'terminal.clear',
  'terminal.copy', 'terminal.paste', 'terminal.find', 'terminal.maximize',
  'terminal.next_tab', 'terminal.prev_tab', 'terminal.close_tab',
  'terminal.zoom_in', 'terminal.zoom_out', 'terminal.zoom_reset'
].sort()

const FORBIDDEN_APPKIT_CHORD_STEP2 = new Set([
  'mod+q', 'mod+h', 'mod+alt+h', 'mod+m', 'mod+a', 'mod+c', 'mod+x', 'mod+v', 'mod+z', 'mod+shift+z'
])

const FORBIDDEN_MAC_SYSTEM = new Set([
  'mod+alt+d', 'mod+alt+h', 'mod+h', 'mod+m', 'mod+q', 'mod+shift+/', 'alt+0',
  'ctrl+arrowup', 'ctrl+arrowdown', 'ctrl+arrowleft', 'ctrl+arrowright',
  'ctrl+shift+arrowleft', 'ctrl+shift+arrowright'
])

const FORBIDDEN_WIN_SYSTEM = new Set([
  'alt+f4', 'mod+alt+delete', 'mod+shift+escape', 'mod+alt+a',
  'mod+alt+arrowup', 'mod+alt+arrowdown', 'mod+alt+arrowleft', 'mod+alt+arrowright'
])

const WIN_TTY_PROTECTED = new Set([
  'mod+c', 'mod+d', 'mod+z', 'mod+r', 'mod+l', 'mod+k', 'mod+w', 'mod+u',
  'mod+a', 'mod+e', 'mod+p', 'mod+n', 'mod+b', 'mod+j', 'mod+o', 'mod+t'
])

describe('layerKeymap', () => {
  const defaults = { a: 'mod+1', b: 'mod+2', c: 'mod+3', none: '' }

  it('ưu tiên người dùng > base > mặc định và ghi lại lớp quyết định', () => {
    const map = layerKeymap(defaults, { a: 'mod+9', none: 'mod+7' }, { a: 'mod+8' })
    expect(map.get('a')).toEqual({ key: 'mod+8', source: 'user' })
    expect(map.get('none')).toEqual({ key: 'mod+7', source: 'base' })
    expect(map.get('b')).toEqual({ key: 'mod+2', source: 'default' })
  })

  it('lớp trên lấy phím thì lệnh không được liệt kê ở lớp đó bị bỏ phím, lệnh được dời sang phím khác thì không', () => {
    expect(layerKeymap(defaults, { a: 'mod+2' }, {}).get('b')).toEqual({ key: '', source: 'base' })
    expect(layerKeymap(defaults, { a: 'mod+2', b: 'mod+5' }, {}).get('b')).toEqual({ key: 'mod+5', source: 'base' })
    const map = layerKeymap(defaults, { a: 'mod+9' }, { c: 'mod+9' })
    expect(map.get('a')).toEqual({ key: '', source: 'user' })
    expect(map.get('c')).toEqual({ key: 'mod+9', source: 'user' })
  })

  it('bỏ qua lệnh không tồn tại, không để nó lấy phím của lệnh khác', () => {
    const map = layerKeymap(defaults, { gone: 'mod+1' }, { gone2: 'mod+2' })
    expect(map.get('a')).toEqual({ key: 'mod+1', source: 'default' })
    expect(map.get('b')).toEqual({ key: 'mod+2', source: 'default' })
    expect(map.has('gone')).toBe(false)
  })

  it('không tước phím của lệnh thuộc scope loại trừ khi cung cấp canConflict', () => {
    const map = layerKeymap(
      { globalCmd: 'mod+w', termCmd: 'mod+w', otherGlobal: '' },
      {},
      { otherGlobal: 'mod+w' },
      (a, b) => !(a === 'termCmd' || b === 'termCmd')
    )
    expect(map.get('globalCmd')).toEqual({ key: '', source: 'user' })
    expect(map.get('termCmd')).toEqual({ key: 'mod+w', source: 'default' })
    expect(map.get('otherGlobal')).toEqual({ key: 'mod+w', source: 'user' })
  })
})

describe('kiểm chứng toàn diện 8 cấu hình (4 Base Keymaps × Windows & macOS)', () => {
  const stroke = '(?:mod\\+)?(?:ctrl\\+)?(?:alt\\+)?(?:shift\\+)?[^+ ]+'
  const strokeRe = new RegExp(`^${stroke}(?: ${stroke})?$`)
  const matrix: Array<{ baseId: BaseKeymapId; isMac: boolean; label: string }> = []
  for (const baseId of Object.keys(BASE_KEYMAPS) as BaseKeymapId[]) {
    matrix.push({ baseId, isMac: false, label: `${baseId} / Windows` })
    matrix.push({ baseId, isMac: true, label: `${baseId} / macOS` })
  }

  afterEach(() => {
    setPlatformOverrideForTest(null)
    setBaseKeymap('default')
  })

  it('danh sách terminalSkipShell gồm chính xác 17 lệnh 1 bước, không chord và không chiếm phím TTY Windows', () => {
    const skipCmds = COMMANDS.filter((c) => c.terminalSkipShell)
    expect(skipCmds.map((c) => c.id).sort()).toEqual(EXPECTED_TERMINAL_SKIP_SHELL)
    for (const cmd of skipCmds) {
      const winKey = resolvePlatformKey(cmd.key, false)
      const macKey = resolvePlatformKey(cmd.key, true)
      expect(winKey, `${cmd.id} win`).not.toContain(' ')
      expect(macKey, `${cmd.id} mac`).not.toContain(' ')
      expect(WIN_TTY_PROTECTED.has(winKey), `${cmd.id} win TTY ${winKey}`).toBe(false)
      // Trên macOS mọi tổ hợp ctrl+<chữ> đều là TTY (ngoại trừ ctrl+` / ctrl+shift+` là toggle/new terminal).
      if (macKey.startsWith('ctrl+') && !macKey.endsWith('`')) {
        throw new Error(`Lệnh terminalSkipShell ${cmd.id} đụng TTY macOS: ${macKey}`)
      }
    }
  })

  it.each(matrix)('$label: 0 xung đột, 0 chord-prefix, 0 tước phím ngoài ý muốn, 0 đụng OS/AppKit/Monaco', ({ baseId, isMac }) => {
    setPlatformOverrideForTest(isMac)
    setBaseKeymap(baseId)

    const baseSpec = BASE_KEYMAPS[baseId].keys
    const cmdMap = new Map(COMMANDS.map((c) => [c.id, c]))

    // 1. Mọi ID trong base keymap đều tồn tại và đúng định dạng chuẩn (cho phép "" khi chủ ý gỡ phím).
    for (const [id, spec] of Object.entries(baseSpec)) {
      expect(cmdMap.has(id), id).toBe(true)
      const key = resolvePlatformKey(spec, isMac)
      if (key !== '') expect(key, id).toMatch(strokeRe)
    }

    // 2. Kiểm tra toàn bộ bảng phím đã giải quyết:
    const activeEntries = COMMANDS.map((cmd) => ({ cmd, key: bindingFor(cmd.id), source: bindingSource(cmd.id) }))
    for (const { cmd, key } of activeEntries) {
      if (!key) continue
      expect(key, `${cmd.id} format`).toMatch(strokeRe)

      // Không chiếm 6 hợp âm lõi Monaco
      if (key.startsWith('mod+k ')) {
        const step2 = key.slice('mod+k '.length)
        expect(MONACO_CHORD_STEP2.has(step2), `${cmd.id} chiếm Monaco chord ${key}`).toBe(false)
        // Không đụng AppKit Menu role ở bước 2 của chord trên macOS
        expect(FORBIDDEN_APPKIT_CHORD_STEP2.has(step2), `${cmd.id} đụng AppKit role ở bước 2: ${key}`).toBe(false)
      }

      // Bảo vệ phím OS theo nền tảng (loại trừ scope terminal riêng biệt với macOS mod+c/v/w/k)
      if (isMac) {
        if (cmd.scope !== 'terminal') {
          expect(FORBIDDEN_MAC_SYSTEM.has(key), `${cmd.id} đụng phím hệ thống macOS: ${key}`).toBe(false)
        }
      } else {
        expect(FORBIDDEN_WIN_SYSTEM.has(key), `${cmd.id} đụng phím hệ thống/Intel Windows: ${key}`).toBe(false)
      }
    }

    // 3. Không có hai lệnh giao scope nào trùng phím hoặc va chạm tiền tố hợp âm.
    const dupes: string[] = []
    const prefixHits: string[] = []
    for (let i = 0; i < activeEntries.length; i++) {
      const a = activeEntries[i]
      if (!a.key) continue
      for (let j = i + 1; j < activeEntries.length; j++) {
        const b = activeEntries[j]
        if (!b.key) continue
        if (!scopesConflict(a.cmd, b.cmd)) continue
        if (a.key === b.key) {
          dupes.push(`${a.cmd.id} == ${b.cmd.id} (${a.key})`)
        }
        if (!a.key.includes(' ') && b.key.startsWith(`${a.key} `)) {
          prefixHits.push(`${a.cmd.id} (${a.key}) nuốt ${b.cmd.id} (${b.key})`)
        } else if (!b.key.includes(' ') && a.key.startsWith(`${b.key} `)) {
          prefixHits.push(`${b.cmd.id} (${b.key}) nuốt ${a.cmd.id} (${a.key})`)
        }
      }
    }
    expect(dupes).toEqual([])
    expect(prefixHits).toEqual([])

    // 4. Không có lệnh nào bị tước phím ngoài ý muốn bởi base (ngoài các lệnh chủ ý đặt '' trong base như editor.peek_definition của JetBrains).
    const unintendedStrips = activeEntries
      .filter(({ cmd, key, source }) => key === '' && source === 'base' && !Object.hasOwn(baseSpec, cmd.id))
      .map(({ cmd }) => cmd.id)
    expect(unintendedStrips).toEqual([])
  })

  it('kiểm chứng chính xác các bản sửa đặc thù Win/Mac và JetBrains/VSCode/Sublime', () => {
    // Windows Default
    setPlatformOverrideForTest(false)
    setBaseKeymap('default')
    expect(bindingFor('navigation.back')).toBe('alt+arrowleft')
    expect(bindingFor('navigation.forward')).toBe('alt+arrowright')
    expect(bindingFor('editor.select_larger')).toBe('alt+shift+arrowright')
    expect(bindingFor('editor.select_smaller')).toBe('alt+shift+arrowleft')
    expect(bindingFor('editor.next_syntax')).toBe('mod+k arrowdown')
    expect(bindingFor('editor.previous_syntax')).toBe('mod+k arrowup')
    expect(bindingFor('editor.references')).toBe('shift+f12')
    expect(bindingFor('editor.implementation')).toBe('mod+f12')
    expect(bindingFor('editor.type_definition')).toBe('alt+shift+f12')
    expect(bindingFor('editor.toggle_soft_wrap')).toBe('alt+z')
    expect(bindingFor('dock.all')).toBe('mod+k z')
    expect(bindingFor('view.zoom_pane')).toBe('mod+k shift+z')
    expect(bindingFor('editor.call_hierarchy_incoming')).toBe('mod+k h')
    expect(bindingFor('editor.call_hierarchy_outgoing')).toBe('mod+k shift+h')
    expect(bindingFor('editor.open_multibuffer')).toBe('mod+k m')
    expect(bindingFor('git.stage_file')).toBe('mod+k shift+f')
    expect(bindingFor('editor.next_bookmark')).toBe('alt+pagedown')
    expect(bindingFor('editor.previous_bookmark')).toBe('alt+pageup')
    expect(bindingFor('tab.next')).toBe('mod+pagedown')
    expect(bindingFor('tab.previous')).toBe('mod+pageup')
    expect(bindingFor('tab.activate_0')).toBe('alt+0')
    expect(bindingFor('window.toggle_fullscreen')).toBe('f11')

    // macOS Default
    setPlatformOverrideForTest(true)
    expect(bindingFor('navigation.back')).toBe('ctrl+-')
    expect(bindingFor('navigation.forward')).toBe('ctrl+shift+-')
    expect(bindingFor('editor.select_larger')).toBe('mod+alt+shift+arrowright')
    expect(bindingFor('editor.select_smaller')).toBe('mod+alt+shift+arrowleft')
    expect(bindingFor('editor.next_bookmark')).toBe('mod+alt+arrowdown')
    expect(bindingFor('editor.previous_bookmark')).toBe('mod+alt+arrowup')
    expect(bindingFor('tab.next')).toBe('mod+alt+arrowright')
    expect(bindingFor('tab.previous')).toBe('mod+alt+arrowleft')
    expect(bindingFor('tab.activate_0')).toBe('ctrl+0')
    expect(bindingFor('window.toggle_fullscreen')).toBe('mod+ctrl+f')

    // JetBrains Windows: khôi phục đủ 9/9 tab Ctrl+1..9
    setPlatformOverrideForTest(false)
    setBaseKeymap('jetbrains')
    expect(bindingFor('explorer.toggle')).toBe('alt+1')
    expect(bindingFor('debug.toggle')).toBe('alt+5')
    expect(bindingFor('editor.diagnostics')).toBe('alt+6')
    expect(bindingFor('git_panel.toggle')).toBe('alt+9')
    for (let n = 1; n <= 9; n++) expect(bindingFor(`tab.activate_${n}`)).toBe(`mod+${n}`)
    expect(bindingFor('agent.ask_selection')).toBe('mod+k shift+q')
    expect(bindingFor('editor.definition')).toBe('mod+b')
    expect(bindingFor('dock.left')).toBe('mod+k mod+b')
    expect(bindingFor('editor.peek_definition')).toBe('')

    // JetBrains macOS
    setPlatformOverrideForTest(true)
    expect(bindingFor('explorer.toggle')).toBe('mod+1')
    expect(bindingFor('debug.toggle')).toBe('mod+5')
    expect(bindingFor('editor.diagnostics')).toBe('mod+6')
    expect(bindingFor('git_panel.toggle')).toBe('mod+9')
    for (let n = 1; n <= 9; n++) expect(bindingFor(`tab.activate_${n}`)).toBe(`ctrl+${n}`)

    // Sublime: không tước editor.implementation
    setBaseKeymap('sublime')
    expect(bindingFor('editor.implementation')).toBe('mod+f12')
    expect(bindingFor('editor.references')).toBe('shift+f12')

    // VS Code: bỏ override thừa editor.implementation, giữ agent.toggle
    setBaseKeymap('vscode')
    expect(bindingFor('editor.implementation')).toBe('mod+f12')
    expect(bindingSource('editor.implementation')).toBe('default')
    expect(bindingFor('agent.toggle')).toBe('mod+ctrl+i')
    setPlatformOverrideForTest(false)
    expect(bindingFor('agent.toggle')).toBe('mod+alt+i')
  })
})

describe('đổi base keymap trong phiên chạy', () => {
  let uninstall: () => void
  let off: (() => void)[] = []

  beforeEach(() => {
    localStorage.clear()
    setPlatformOverrideForTest(false)
    resetKeymap()
    uninstall = installKeymap()
  })

  afterEach(() => {
    cleanup()
    uninstall()
    off.forEach((remove) => remove())
    off = []
    resetKeymap()
    setPlatformOverrideForTest(null)
  })

  it('áp ngay: phím của lệnh đổi theo base và bấm được, phím cũ thôi chạy', () => {
    const implementation = vi.fn()
    off.push(registerHandler('editor.implementation', implementation))
    expect(bindingFor('editor.implementation')).toBe('mod+f12')
    expect(bindingSource('editor.implementation')).toBe('default')

    setBaseKeymap('jetbrains')
    expect(bindingFor('editor.implementation')).toBe('mod+alt+b')
    expect(bindingSource('editor.implementation')).toBe('base')
    expect(localStorage.getItem('nexgraph.keymap.base')).toBe('jetbrains')
    press({ key: 'F12', code: 'F12', ctrlKey: true })
    expect(implementation).not.toHaveBeenCalled()
    press({ key: 'b', code: 'KeyB', ctrlKey: true, altKey: true })
    expect(implementation).toHaveBeenCalledOnce()

    setBaseKeymap('default')
    expect(bindingFor('editor.implementation')).toBe('mod+f12')
  })

  it('phím người dùng sửa thắng base dù đổi base, Đặt lại về phím của base', () => {
    setBaseKeymap('jetbrains')
    expect(bindingFor('editor.goto_line')).toBe('mod+l')
    setBinding('editor.goto_line', 'mod+alt+g')
    expect(bindingFor('editor.goto_line')).toBe('mod+alt+g')
    expect(bindingSource('editor.goto_line')).toBe('user')

    setBaseKeymap('sublime')
    expect(bindingFor('editor.goto_line')).toBe('mod+alt+g')
    setBaseKeymap('jetbrains')
    expect(bindingFor('editor.goto_line')).toBe('mod+alt+g')

    setBinding('editor.goto_line', null)
    expect(bindingFor('editor.goto_line')).toBe('mod+l')
    expect(bindingSource('editor.goto_line')).toBe('base')
    setBaseKeymap('sublime')
    expect(bindingFor('editor.goto_line')).toBe('mod+g')
    expect(bindingSource('editor.goto_line')).toBe('default')
  })

  it('không đóng băng phím trùng phím của base: sửa đúng bằng phím base rồi đổi base vẫn theo base mới', () => {
    setBaseKeymap('jetbrains')
    setBinding('editor.implementation', 'mod+alt+b')
    expect(isCustomBinding('editor.implementation')).toBe(false)
    setBaseKeymap('default')
    expect(bindingFor('editor.implementation')).toBe('mod+f12')
  })

  it('người dùng lấy phím của base thì lệnh base đó mất phím', () => {
    setBaseKeymap('jetbrains')
    expect(bindingFor('explorer.toggle')).toBe('alt+1')
    setBinding('debug.toggle', 'alt+1')
    expect(bindingFor('debug.toggle')).toBe('alt+1')
    expect(bindingFor('explorer.toggle')).toBe('')
    setBinding('debug.toggle', null)
    expect(bindingFor('debug.toggle')).toBe('alt+5')
    expect(bindingFor('explorer.toggle')).toBe('')
    setBinding('explorer.toggle', null)
    expect(bindingFor('explorer.toggle')).toBe('alt+1')
  })

  it('khôi phục base đã lưu khi mở lại ứng dụng; giá trị lạ về mặc định', async () => {
    localStorage.setItem('nexgraph.keymap.base', 'jetbrains')
    vi.resetModules()
    expect((await import('./commands')).bindingFor('editor.goto_line')).toBe('mod+l')
    for (const bad of ['bogus', 'constructor', '__proto__']) {
      localStorage.setItem('nexgraph.keymap.base', bad)
      vi.resetModules()
      expect((await import('./commands')).bindingFor('editor.goto_line')).toBe('mod+g')
    }
  })

  it('trang Phím tắt: chọn base ở đầu trang, bảng và cột Nguồn đổi ngay; ghi phím mới thành Người dùng, Đặt lại về Base', () => {
    render(<KeymapEditor />)
    const row = () => {
      const el = document.querySelector<HTMLElement>('tr[data-command-id="agent.toggle"]')
      if (!el) throw new Error('missing agent.toggle row')
      return el
    }
    expect(within(row()).getByText('Ctrl+L')).toBeInTheDocument()
    expect(row().querySelector('.keymap-source')).toHaveTextContent('Mặc định')

    fireEvent.change(screen.getByLabelText('Bộ phím tắt nền'), { target: { value: 'vscode' } })
    expect(within(row()).getByText('Ctrl+Alt+I')).toBeInTheDocument()
    expect(row().querySelector('.keymap-source')).toHaveTextContent('Base')

    fireEvent.click(within(row()).getByRole('button', { name: 'Đổi' }))
    const recorder = screen.getByRole('textbox', { name: 'Nhấn tổ hợp phím mới' })
    fireEvent.keyDown(recorder, { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true })
    fireEvent.keyDown(recorder, { key: 'Enter' })
    expect(within(row()).getByText('Ctrl+Alt+K')).toBeInTheDocument()
    expect(row().querySelector('.keymap-source')).toHaveTextContent('Người dùng')

    fireEvent.click(within(row()).getByRole('button', { name: 'Đặt lại' }))
    expect(within(row()).getByText('Ctrl+Alt+I')).toBeInTheDocument()
    expect(row().querySelector('.keymap-source')).toHaveTextContent('Base')
  })
})
