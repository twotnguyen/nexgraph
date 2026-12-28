// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LspCallHierarchyCall, LspCallHierarchyItem, LspDocumentSymbol, LspRange, NexGraphApi } from '@nexgraph/contracts/api'
import type { EditorHandle } from './monaco'
import type { ActiveEditor } from './activeEditor'
import { setLocale } from '../../shared/lib/locale'
import { COMMANDS, bindingFor, installKeymap, runCommand } from '../../shared/lib/commands'
import { localizeCommand } from '../../shared/lib/commandLabels'
import { tr } from '../../i18n/strings'
import { getEditorPrefs, setEditorPrefs } from '../../shared/lib/editorPrefs'
import { installNexgraph, must } from '../../test-utils'
import { EditorTools } from './EditorTools'

vi.mock('./monaco', () => ({ syncProjectModels: vi.fn(async () => {}), applyWorkspaceEdit: vi.fn(async () => {}) }))

function handle(): EditorHandle {
  return {
    getValue: () => 'one\ntwo\nthree', setValue: vi.fn(), onChange: vi.fn(), setReadOnly: vi.fn(), dispose: vi.fn(),
    revealLines: vi.fn(), getPosition: () => ({ line: 2, column: 3 }), getLineCount: () => 3,
    getScrollPosition: () => ({ top: 8, left: 4 }), previewPosition: vi.fn(), clearPreview: vi.fn(),
    setScrollPosition: vi.fn(), revealPosition: vi.fn(), getWordAtCursor: () => 'old', watchChanges: () => () => {}
  }
}
const props = (active: ActiveEditor) => ({ projectId: 'p1', editor: active, symbols: [], symbolsError: null,
  onOpen: vi.fn(), onDiagnostics: vi.fn(), onError: vi.fn() })

beforeEach(() => {
  localStorage.clear()
  setEditorPrefs({ lineNumbers: true, minimap: false, renderWhitespace: 'selection', stickyScroll: false, breadcrumbs: true,
    inlayHints: false, semanticHighlighting: false, codeLens: false, colorizeBrackets: false,
    autoSignatureHelp: false, inlineDiagnostics: true, hoverEnabled: true, cursorBlink: true,
    cursorShape: 'bar', currentLineHighlight: 'all', selectionHighlight: true })
})

describe('EditorTools', () => {
  it('previews go-to-line input and restores scroll on escape', () => {
    const active = { file: 'a.ts', handle: handle(), text: () => 'one\ntwo\nthree' }
    render(<EditorTools {...props(active)} />)
    act(() => runCommand('editor.goto_line'))
    expect(screen.getByText('Dòng hiện tại: 2 / 3 (cột 3)')).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText('Dòng[:cột] hoặc +/- số dòng'), { target: { value: '+1' } })
    expect(active.handle.previewPosition).toHaveBeenCalledWith(3)
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(active.handle.clearPreview).toHaveBeenCalled()
    expect(active.handle.setScrollPosition).toHaveBeenCalledWith({ top: 8, left: 4 })
  })

  it('reports rename errors in the dialog', async () => {
    const active = { file: 'a.ts', handle: handle(), text: () => 'one\ntwo\nthree' }
    installNexgraph()
    const api = window.nexgraph as NexGraphApi
    api.lsp = { rename: vi.fn(async () => { throw new Error('Không có ký hiệu') }) } as unknown as NexGraphApi['lsp']
    render(<EditorTools {...props(active)} />)
    act(() => runCommand('editor.rename'))
    fireEvent.click(screen.getByRole('button', { name: 'Đổi tên' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Không có ký hiệu')
  })

  describe('permalink', () => {
    const url = 'https://github.com/o/r/blob/abc/src/a.ts#L3-L5'
    const writeText = vi.fn(async (_text: string) => {})
    const setup = (result: () => Promise<{ url: string; published: boolean }>, selection: { text: string; start: number; end: number } | null) => {
      installNexgraph()
      const permalink = vi.fn(result)
      ;(window.nexgraph as NexGraphApi).git = { permalink } as unknown as NexGraphApi['git']
      const active = { file: 'src/a.ts', handle: { ...handle(), getSelection: () => selection }, text: () => 'one\ntwo\nthree' }
      const p = props(active)
      render(<EditorTools {...p} />)
      return { permalink, onError: p.onError }
    }
    beforeEach(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true }) })
    afterEach(() => { writeText.mockClear(); vi.restoreAllMocks() })

    it('copies the link of the selected lines and says nothing when HEAD is on the remote', async () => {
      const { permalink, onError } = setup(async () => ({ url, published: true }), { text: 'x', start: 3, end: 5 })
      act(() => runCommand('git.copy_permalink'))
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(url))
      expect(permalink).toHaveBeenCalledWith('p1', 'src/a.ts', 3, 5, 'one\ntwo\nthree')
      expect(onError).not.toHaveBeenCalled()
    })

    it('uses the cursor line without a selection, opens the link in the browser and warns when HEAD is unpublished', async () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null)
      const { permalink, onError } = setup(async () => ({ url, published: false }), null)
      act(() => runCommand('git.open_permalink'))
      await waitFor(() => expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer'))
      expect(permalink).toHaveBeenCalledWith('p1', 'src/a.ts', 2, 2, 'one\ntwo\nthree')
      expect(writeText).not.toHaveBeenCalled()
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ key: expect.stringContaining('chưa có trên remote') }))
    })

    it('shows the main-process error and neither copies nor opens anything', async () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null)
      const { onError } = setup(async () => { throw { code: 'unsupported_remote', message: 'Remote chưa được hỗ trợ' } }, null)
      act(() => runCommand('git.copy_permalink'))
      await waitFor(() => expect(onError).toHaveBeenCalledWith({ key: 'Remote chưa được hỗ trợ' }))
      expect(writeText).not.toHaveBeenCalled()
      expect(open).not.toHaveBeenCalled()
    })
  })

const lspRange = (sl: number, sc: number, el: number, ec: number): LspRange => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })

describe('EditorTools E3', () => {
  describe('chọn theo cây cú pháp', () => {
    const leaf = (name: string, sl: number, sc: number, ec: number): LspDocumentSymbol => ({
      name, kind: 13, range: lspRange(sl, sc, sl, ec), selectionRange: lspRange(sl, sc, sl, ec)
    })
    const inner: LspDocumentSymbol = {
      name: 'inner', kind: 6, range: lspRange(1, 0, 3, 0), selectionRange: lspRange(1, 0, 3, 0),
      children: [leaf('left', 1, 2, 8), leaf('right', 2, 2, 9)]
    }
    const symbols: LspDocumentSymbol[] = [{ name: 'outer', kind: 5, range: lspRange(0, 0, 4, 0), selectionRange: lspRange(0, 0, 4, 0), children: [inner] }]
    const setup = () => {
      let cursor = { line: 2, column: 5 }
      const selectRange = vi.fn((next: { startLine: number; startColumn: number; endLine: number; endColumn: number }) => {
        cursor = { line: next.startLine, column: next.startColumn }
      })
      const active = { file: 'a.ts', handle: { ...handle(), getPosition: () => cursor, selectRange } as EditorHandle, text: () => 'one\ntwo\nthree' }
      render(<EditorTools {...props(active)} symbols={symbols} />)
      return { selectRange, moveCursor: (line: number, column: number) => { cursor = { line, column } } }
    }

    it('mở rộng rồi thu hẹp và chuyển sang sibling', () => {
      const { selectRange } = setup()
      act(() => { runCommand('editor.select_larger') })
      expect(selectRange).toHaveBeenLastCalledWith({ startLine: 2, startColumn: 3, endLine: 2, endColumn: 9 })
      act(() => { runCommand('editor.select_larger') })
      expect(selectRange).toHaveBeenLastCalledWith({ startLine: 2, startColumn: 1, endLine: 4, endColumn: 1 })
      act(() => { runCommand('editor.select_smaller') })
      expect(selectRange).toHaveBeenLastCalledWith({ startLine: 2, startColumn: 1, endLine: 4, endColumn: 1 })
      act(() => { runCommand('editor.select_smaller') })
      expect(selectRange).toHaveBeenLastCalledWith({ startLine: 2, startColumn: 3, endLine: 2, endColumn: 9 })
      act(() => { runCommand('editor.next_syntax') })
      expect(selectRange).toHaveBeenLastCalledWith({ startLine: 3, startColumn: 3, endLine: 3, endColumn: 10 })
      act(() => { runCommand('editor.previous_syntax') })
      expect(selectRange).toHaveBeenLastCalledWith({ startLine: 2, startColumn: 3, endLine: 2, endColumn: 9 })
    })

    it('không chọn gì khi tệp không có cây cú pháp', () => {
      const selectRange = vi.fn()
      const active = { file: 'a.ts', handle: { ...handle(), selectRange } as EditorHandle, text: () => 'one\ntwo\nthree' }
      render(<EditorTools {...props(active)} />)
      act(() => { runCommand('editor.select_larger') })
      expect(selectRange).not.toHaveBeenCalled()
    })

    it('xoá history khi con trỏ rời khỏi vùng đã chọn', () => {
      const { selectRange, moveCursor } = setup()
      act(() => { runCommand('editor.select_larger') })
      moveCursor(1, 1)
      act(() => { runCommand('editor.select_smaller') })
      expect(selectRange).toHaveBeenCalledTimes(1)
    })

    it('C06: dùng CST fallback từ syntaxSelection khi tắt LSP (symbols=[]) để mở rộng vùng chọn', () => {
      let cursor = { line: 3, column: 7 }
      const selectRange = vi.fn((next: { startLine: number; startColumn: number; endLine: number; endColumn: number }) => {
        cursor = { line: next.startLine, column: next.startColumn }
      })
      const code = [
        'class Service {',
        '  run() {',
        '    return 1',
        '  }',
        '}'
      ].join('\n')
      const active = { file: 'service.ts', handle: { ...handle(), getPosition: () => cursor, selectRange } as EditorHandle, text: () => code }
      render(<EditorTools {...props(active)} symbols={[]} />)

      act(() => { runCommand('editor.select_larger') })
      expect(selectRange).toHaveBeenLastCalledWith({ startLine: 2, startColumn: 3, endLine: 4, endColumn: 4 })
      act(() => { runCommand('editor.select_larger') })
      expect(selectRange).toHaveBeenLastCalledWith({ startLine: 1, startColumn: 7, endLine: 5, endColumn: 2 })
    })
  })

  describe('phân cấp lời gọi', () => {
    afterEach(() => setLocale('vi'))
    const item = (name: string, file: string, line: number): LspCallHierarchyItem => ({
      name, kind: 6, file, range: lspRange(line, 0, line, 10), selectionRange: lspRange(line, 0, line, 10), data: { token: 'keep' }
    })
    const setup = () => {
      installNexgraph()
      const root = item('callee', 'src/b.ts', 2)
      const caller = item('caller', 'src/c.ts', 4)
      const prepare = vi.fn(async () => [root])
      const incoming = vi.fn(async (_p: string, _f: string, _t: string, _l: number, _c: number, _item: LspCallHierarchyItem): Promise<LspCallHierarchyCall[]> => [{ from: caller, fromRanges: [lspRange(4, 2, 4, 8)] }])
      const outgoing = vi.fn(async (): Promise<LspCallHierarchyCall[]> => [])
      const api = window.nexgraph as NexGraphApi
      api.lsp = { callHierarchyPrepare: prepare, callHierarchyIncoming: incoming, callHierarchyOutgoing: outgoing } as unknown as NexGraphApi['lsp']
      api.fs.read = vi.fn(async () => ({ text: 'root text', eol: '\n' as const, bom: false, mtimeMs: 1, version: 'initial', readOnly: false }))
      const active = { file: 'a.ts', handle: handle(), text: () => 'one\ntwo\nthree' }
      const p = props(active)
      render(<EditorTools {...p} />)
      return { ...p, root, caller, prepare, incoming, outgoing }
    }

    it('mở picker, gọi lại API khi đổi hướng, mở dòng đã chọn và đóng khi bấm lại cùng hướng', async () => {
      const { onOpen, root, prepare, incoming, outgoing } = setup()
      act(() => { runCommand('editor.call_hierarchy_incoming') })
      expect(await screen.findByRole('dialog', { name: 'Phân cấp lời gọi' })).toBeTruthy()
      expect(prepare).toHaveBeenCalledWith('p1', 'a.ts', 'one\ntwo\nthree', 2, 3)
      fireEvent.click(screen.getByText('callee'))
      expect(await screen.findByText('caller')).toBeTruthy()
      expect(incoming).toHaveBeenCalledWith('p1', 'src/b.ts', 'root text', 3, 1, root)
      expect(incoming.mock.calls[0][5]).toBe(root)

      act(() => { runCommand('editor.call_hierarchy_outgoing') })
      await waitFor(() => expect(outgoing).toHaveBeenCalledWith('p1', 'src/b.ts', 'root text', 3, 1, root))
      expect(screen.queryByText('caller')).toBeNull()
      act(() => { runCommand('editor.call_hierarchy_outgoing') })
      expect(screen.queryByRole('dialog', { name: 'Phân cấp lời gọi' })).toBeNull()

      act(() => { runCommand('editor.call_hierarchy_incoming') })
      fireEvent.click(await screen.findByText('callee'))
      fireEvent.click(await screen.findByText('caller'))
      expect(onOpen).toHaveBeenCalledWith('src/c.ts', 5, 3)
    })

    it('gộp nhiều lời gọi của cùng caller thành một dòng, giữ nguyên item.data', async () => {
      const { incoming, caller } = setup()
      incoming.mockResolvedValue([
        { from: caller, fromRanges: [lspRange(4, 2, 4, 8), lspRange(7, 3, 7, 9)] },
        { from: caller, fromRanges: [lspRange(9, 1, 9, 5)] }
      ])
      act(() => { runCommand('editor.call_hierarchy_incoming') })
      fireEvent.click(await screen.findByText('callee'))
      expect(await screen.findByText('caller — src/c.ts (3 lời gọi)')).toBeTruthy()
      expect(screen.getAllByRole('option')).toHaveLength(1)
      fireEvent.click(screen.getByRole('button', { name: 'Hiện lời gọi' }))
      await waitFor(() => expect(incoming).toHaveBeenLastCalledWith('p1', 'src/c.ts', 'root text', 5, 1, caller))
      expect(incoming.mock.calls[incoming.mock.calls.length - 1][5].data).toEqual({ token: 'keep' })
    })

    it('outgoing gán fromRanges vào tệp gốc và mở đúng dòng/cột', async () => {
      const { onOpen, outgoing } = setup()
      outgoing.mockResolvedValue([{ from: item('callee', 'src/lib.ts', 10), fromRanges: [lspRange(7, 4, 7, 9)] }])
      act(() => { runCommand('editor.call_hierarchy_outgoing') })
      fireEvent.click(await screen.findByText('callee'))
      const row = await screen.findByRole('option')
      expect(row.textContent).toContain('src/b.ts:8')
      fireEvent.click(row)
      expect(onOpen).toHaveBeenCalledWith('src/b.ts', 8, 5)
    })

    it('outgoing gộp nhiều lời gọi dưới tên tệp gốc', async () => {
      const { outgoing } = setup()
      outgoing.mockResolvedValue([{ from: item('callee', 'src/lib.ts', 10), fromRanges: [lspRange(7, 4, 7, 9), lspRange(9, 1, 9, 5)] }])
      act(() => { runCommand('editor.call_hierarchy_outgoing') })
      fireEvent.click(await screen.findByText('callee'))
      expect(await screen.findByText('callee — src/b.ts (2 lời gọi)')).toBeTruthy()
    })

    it('có bản Anh cho số lời gọi gộp', async () => {
      setLocale('en')
      const { incoming, caller } = setup()
      incoming.mockResolvedValue([{ from: caller, fromRanges: [lspRange(4, 2, 4, 8), lspRange(7, 3, 7, 9)] }])
      act(() => { runCommand('editor.call_hierarchy_incoming') })
      fireEvent.click(await screen.findByText('callee'))
      expect(await screen.findByText('caller — src/c.ts (2 calls)')).toBeTruthy()
    })

    it('nút Quay lại đi lên stack và Đổi hướng gọi API với đúng gốc', async () => {
      const { incoming, outgoing, root, caller } = setup()
      const outer = item('outer', 'src/d.ts', 12)
      incoming.mockImplementation(async (_p, _f, _t, _l, _c, requested) =>
        requested === root
          ? [{ from: caller, fromRanges: [lspRange(4, 2, 4, 8)] }]
          : [{ from: outer, fromRanges: [lspRange(12, 1, 12, 6)] }])
      act(() => { runCommand('editor.call_hierarchy_incoming') })
      fireEvent.click(await screen.findByText('callee'))
      expect(await screen.findByText('caller')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Hiện lời gọi' }))
      expect(await screen.findByText('outer')).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: 'Quay lại' }))
      await waitFor(() => expect(incoming).toHaveBeenLastCalledWith('p1', 'src/b.ts', 'root text', 3, 1, root))
      expect(await screen.findByText('caller')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Đổi hướng' }))
      await waitFor(() => expect(outgoing).toHaveBeenCalledWith('p1', 'src/b.ts', 'root text', 3, 1, root))
      act(() => { runCommand('hierarchy.back') })
      expect(await screen.findByText('callee')).toBeTruthy()
    })

    it('giữ chân picker và nút Quay lại khi drill-down rỗng', async () => {
      const { incoming, root, caller } = setup()
      incoming.mockImplementation(async (_p, _f, _t, _l, _c, requested) =>
        requested === root ? [{ from: caller, fromRanges: [lspRange(4, 2, 4, 8)] }] : [])
      act(() => { runCommand('editor.call_hierarchy_incoming') })
      fireEvent.click(await screen.findByText('callee'))
      expect(await screen.findByText('caller')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Hiện lời gọi' }))
      expect(await screen.findByText('Không có lời gọi vào.')).toBeTruthy()
      expect(screen.queryAllByRole('option')).toHaveLength(0)

      fireEvent.click(screen.getByRole('button', { name: 'Quay lại' }))
      await waitFor(() => expect(incoming).toHaveBeenLastCalledWith('p1', 'src/b.ts', 'root text', 3, 1, root))
      expect(await screen.findByText('caller')).toBeTruthy()
    })

    it('M1: phân cấp rỗng ở gốc không hiện chân 3 nút chết', async () => {
      installNexgraph()
      const api = window.nexgraph as NexGraphApi
      api.lsp = {
        callHierarchyPrepare: vi.fn(async () => []),
        callHierarchyIncoming: vi.fn(async () => []),
        callHierarchyOutgoing: vi.fn(async () => [])
      } as unknown as NexGraphApi['lsp']
      const active = { file: 'a.ts', handle: handle(), text: () => 'one\ntwo\nthree' }
      render(<EditorTools {...props(active)} />)
      act(() => { runCommand('editor.call_hierarchy_incoming') })
      expect(await screen.findByText('Không có ký hiệu gọi được tại con trỏ.')).toBeTruthy()
      expect(document.querySelector('.picker-footer')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Quay lại' })).toBeNull()
    })

    it('đổi hướng bằng phím tắt khi picker phân cấp đang mở', async () => {
      const { outgoing, root } = setup()
      act(() => { runCommand('editor.call_hierarchy_incoming') })
      const dialog = await screen.findByRole('dialog', { name: 'Phân cấp lời gọi' })
      // hierarchy.switch_direction được useCommand đăng ký trong useEffect; chờ flush để keymap thấy hợp âm ⌘K ⌘⇧H.
      await act(async () => {})
      const uninstall = installKeymap(window)
      try {
        fireEvent.keyDown(dialog, { key: 'k', code: 'KeyK', ctrlKey: true })
        fireEvent.keyDown(dialog, { key: 'H', code: 'KeyH', ctrlKey: true, shiftKey: true })
        await waitFor(() => expect(outgoing).toHaveBeenCalledWith('p1', 'src/b.ts', 'root text', 3, 1, root))
      } finally { uninstall() }
    })

    it('báo ngắn khi backend không hỗ trợ phân cấp lời gọi', () => {
      installNexgraph()
      const active = { file: 'a.ts', handle: handle(), text: () => 'one\ntwo\nthree' }
      const p = props(active)
      render(<EditorTools {...p} />)
      act(() => { runCommand('editor.call_hierarchy_incoming') })
      expect(p.onError).toHaveBeenCalledWith({ key: 'Phân cấp lời gọi không dùng được trong tệp này.' })
    })
  })
})

describe('EditorTools view commands', () => {
  const setup = (over: Partial<EditorHandle> = {}) => {
    const runAction = vi.fn(async (_id: string) => {})
    const active = { file: 'a.ts', handle: { ...handle(), runAction, ...over } as EditorHandle, text: () => 'one\ntwo\nthree' }
    return { ...props(active), runAction }
  }

  it('persists toggles issued from the command palette', () => {
    render(<EditorTools {...setup()} />)
    act(() => { runCommand('editor.toggle_minimap') })
    act(() => { runCommand('editor.toggle_whitespace') })
    act(() => { runCommand('editor.toggle_line_numbers') })
    expect(getEditorPrefs()).toMatchObject({ minimap: true, renderWhitespace: 'trailing', lineNumbers: false })
    expect(JSON.parse(localStorage.getItem('nexgraph.editor.preferences') ?? 'null')).toMatchObject({ minimap: true, renderWhitespace: 'trailing', lineNumbers: false })
  })

  it('runs the real Monaco multi-cursor and line actions', () => {
    const p = setup()
    render(<EditorTools {...p} />)
    const ids = ['editor.select_next_occurrence', 'editor.select_all_occurrences', 'editor.add_cursor_above', 'editor.add_cursor_below',
      'editor.move_line_up', 'editor.move_line_down', 'editor.duplicate_line', 'editor.toggle_comment']
    for (const id of ids) act(() => { runCommand(id) })
    expect(p.runAction.mock.calls.map(([id]) => id)).toEqual([
      'editor.action.addSelectionToNextFindMatch', 'editor.action.selectHighlights', 'editor.action.insertCursorAbove',
      'editor.action.insertCursorBelow', 'editor.action.moveLinesUpAction', 'editor.action.moveLinesDownAction',
      'editor.action.copyLinesDownAction', 'editor.action.commentLine'
    ])
  })

  it('copies the selection with common indentation removed and never edits the buffer', async () => {
    const writeText = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const setValue = vi.fn()
    const active = { file: 'a.ts', handle: { ...handle(), setValue, runAction: vi.fn(async () => {}),
      getSelection: () => ({ text: '    one\n      two\n\n    three', start: 1, end: 4 }) }, text: () => 'root text' }
    const p = props(active)
    render(<EditorTools {...p} />)
    act(() => { runCommand('editor.copy_and_trim') })
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('one\n  two\n\nthree'))
    expect(setValue).not.toHaveBeenCalled()
    expect(p.onError).not.toHaveBeenCalled()
  })

  it('copies the cursor line when nothing is selected', async () => {
    const writeText = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const active = { file: 'a.ts', handle: handle(), text: () => 'one\n      two\nthree' }
    render(<EditorTools {...props(active)} />)
    act(() => { runCommand('editor.copy_and_trim') })
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('two'))
  })

  it('reports clipboard failures from copy and trim', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => { throw new Error('Không có clipboard') }) }, configurable: true })
    const p = props({ file: 'a.ts', handle: handle(), text: () => 'one\ntwo\nthree' })
    render(<EditorTools {...p} />)
    act(() => { runCommand('editor.copy_and_trim') })
    await waitFor(() => expect(p.onError).toHaveBeenCalledWith({ key: 'Không có clipboard' }))
  })
  it('applies the new editor view commands and folds through real Monaco actions', () => {
    const h = { ...handle(), runAction: vi.fn(async () => {}) }
    const p = props({ file: 'a.ts', handle: h, text: () => 'one\ntwo\nthree' })
    render(<EditorTools {...p} />)
    act(() => runCommand('editor.toggle_auto_signature_help'))
    expect(getEditorPrefs().autoSignatureHelp).toBe(true)
    act(() => runCommand('editor.toggle_inline_diagnostics'))
    expect(getEditorPrefs().inlineDiagnostics).toBe(false)
    act(() => runCommand('editor.toggle_hover'))
    expect(getEditorPrefs().hoverEnabled).toBe(false)
    act(() => runCommand('editor.toggle_cursor_blink'))
    expect(getEditorPrefs().cursorBlink).toBe(false)
    act(() => runCommand('editor.toggle_selection_highlight'))
    expect(getEditorPrefs().selectionHighlight).toBe(false)
    act(() => runCommand('editor.set_cursor_shape'))
    expect(getEditorPrefs().cursorShape).toBe('block')
    act(() => runCommand('editor.toggle_current_line_highlight'))
    expect(getEditorPrefs().currentLineHighlight).toBe('none')
    act(() => runCommand('editor.toggle_fold_all'))
    expect(h.runAction).toHaveBeenLastCalledWith('editor.foldAll')
    act(() => runCommand('editor.toggle_fold_all'))
    expect(h.runAction).toHaveBeenLastCalledWith('editor.unfoldAll')
  })
  it('keeps fold state per editor handle across unmount and new handles', () => {
    const hA = { ...handle(), runAction: vi.fn(async () => {}) }
    const a = props({ file: 'a.ts', handle: hA, text: () => 'one\ntwo\nthree' })
    const mountedA = render(<EditorTools {...a} />)
    act(() => { runCommand('editor.toggle_fold_all') })
    expect(hA.runAction).toHaveBeenLastCalledWith('editor.foldAll')
    mountedA.unmount()
    const remountedA = render(<EditorTools {...a} />)
    act(() => { runCommand('editor.toggle_fold_all') })
    expect(hA.runAction).toHaveBeenLastCalledWith('editor.unfoldAll')
    remountedA.unmount()
    const hB = { ...handle(), runAction: vi.fn(async () => {}) }
    render(<EditorTools {...props({ file: 'b.ts', handle: hB, text: () => 'one\ntwo\nthree' })} />)
    act(() => { runCommand('editor.toggle_fold_all') })
    expect(hB.runAction).toHaveBeenLastCalledWith('editor.foldAll')
  })
})

describe('EditorTools đi đến khai báo và định nghĩa kiểu', () => {
  afterEach(() => setLocale('vi'))
  const setup = () => {
    installNexgraph()
    const active = { file: 'a.ts', handle: handle(), text: () => 'one\ntwo\nthree' }
    const p = props(active)
    render(<EditorTools {...p} />)
    const api = window.nexgraph as NexGraphApi
    const declaration = vi.fn(async () => [{ file: 'src/types.ts', line: 3, column: 14 }])
    const typeDefinition = vi.fn(async () => [
      { file: 'src/types.ts', line: 3, column: 14 },
      { file: 'src/model.ts', line: 9, column: 1 }
    ])
    api.lsp = { declaration, typeDefinition } as unknown as NexGraphApi['lsp']
    return { ...p, declaration, typeDefinition }
  }

  it('editor.declaration mở thẳng vị trí khai báo tại con trỏ', async () => {
    const { declaration, onOpen } = setup()
    act(() => { expect(runCommand('editor.declaration')).toBe(true) })
    await waitFor(() => expect(declaration).toHaveBeenCalledWith('p1', 'a.ts', 'one\ntwo\nthree', 2, 3))
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('src/types.ts', 3, 14))
  })

  it('editor.type_definition liệt kê các định nghĩa kiểu khi có nhiều hơn một', async () => {
    const { typeDefinition, onOpen } = setup()
    act(() => { expect(runCommand('editor.type_definition')).toBe(true) })
    expect(await screen.findByRole('dialog', { name: 'Định nghĩa kiểu' })).toBeTruthy()
    expect(typeDefinition).toHaveBeenCalledWith('p1', 'a.ts', 'one\ntwo\nthree', 2, 3)
    expect(screen.getAllByRole('option')).toHaveLength(2)
    fireEvent.click(screen.getByText('src/model.ts:9:1'))
    expect(onOpen).toHaveBeenCalledWith('src/model.ts', 9, 1)
  })

  it('báo khi không có khai báo hoặc định nghĩa kiểu', async () => {
    const { declaration, typeDefinition, onError } = setup()
    declaration.mockResolvedValue([])
    typeDefinition.mockResolvedValue([])
    act(() => { runCommand('editor.declaration') })
    await waitFor(() => expect(onError).toHaveBeenCalledWith({ key: 'Không tìm thấy khai báo.' }))
    act(() => { runCommand('editor.type_definition') })
    await waitFor(() => expect(onError).toHaveBeenCalledWith({ key: 'Không tìm thấy định nghĩa kiểu.' }))
  })

  it('có phím mặc định chuẩn hoá mới và bản Anh cho lệnh, picker, thông báo', () => {
    setup()
    // jsdom không phải macOS nên ctrl+alt+f12 chuẩn hoá về mod+alt+f12; các lệnh LSP/cú pháp/bookmark khớp đặc tả chuẩn hoá.
    expect(COMMANDS.find((command) => command.id === 'editor.declaration')?.key).toBe('ctrl+alt+f12')
    expect(bindingFor('editor.declaration')).toBe('mod+alt+f12')
    expect(bindingFor('editor.implementation')).toBe('mod+f12')
    expect(bindingFor('editor.references')).toBe('shift+f12')
    expect(bindingFor('editor.type_definition')).toBe('alt+shift+f12')
    expect(bindingFor('editor.call_hierarchy_incoming')).toBe('mod+k h')
    expect(bindingFor('editor.call_hierarchy_outgoing')).toBe('mod+k shift+h')
    expect(bindingFor('editor.select_larger')).toBe('alt+shift+arrowright')
    expect(bindingFor('editor.select_smaller')).toBe('alt+shift+arrowleft')
    expect(bindingFor('editor.next_syntax')).toBe('mod+k arrowdown')
    expect(bindingFor('editor.previous_syntax')).toBe('mod+k arrowup')
    expect(bindingFor('editor.next_bookmark')).toBe('alt+pagedown')
    expect(bindingFor('editor.previous_bookmark')).toBe('alt+pageup')
    setLocale('en')
    expect(localizeCommand(must(COMMANDS.find((command) => command.id === 'editor.declaration')))).toEqual({ title: 'Go to Declaration', category: 'Editor' })
    expect(localizeCommand(must(COMMANDS.find((command) => command.id === 'editor.type_definition')))).toEqual({ title: 'Go to Type Definition', category: 'Editor' })
    expect(tr('Khai báo')).toBe('Declarations')
    expect(tr('Định nghĩa kiểu')).toBe('Type definitions')
    expect(tr('Không tìm thấy khai báo.')).toBe('No declaration found.')
    expect(tr('Không tìm thấy định nghĩa kiểu.')).toBe('No type definition found.')
  })
})
})

describe('EditorTools: nhãn chốt lúc mount', () => {
  afterEach(() => setLocale('vi'))

  it('trạng thái picker ký hiệu trong dự án đổi ngay khi đổi ngôn ngữ', async () => {
    installNexgraph()
    const api = window.nexgraph as NexGraphApi
    api.lsp = { workspaceSymbols: vi.fn(() => new Promise(() => {})) } as unknown as NexGraphApi['lsp']
    render(<EditorTools {...props({ file: 'a.ts', handle: handle(), text: () => 'one\ntwo\nthree' })} />)
    act(() => { runCommand('editor.workspace_symbols') })
    expect(await screen.findByText('Đang tìm ký hiệu…')).toBeInTheDocument()
    act(() => setLocale('en'))
    expect(await screen.findByText('Finding symbols…')).toBeInTheDocument()
    act(() => setLocale('vi'))
    expect(await screen.findByText('Đang tìm ký hiệu…')).toBeInTheDocument()
  })
})


describe('EditorTools C09: bảng đối chiếu ứng viên triển khai (Graph vs LSP vs SCIP)', () => {
  afterEach(() => setLocale('vi'))

  it('hiển thị bảng đối chiếu Graph, LSP, SCIP, lọc và nhảy tới đúng tệp/dòng', async () => {
    installNexgraph()
    const api = window.nexgraph as NexGraphApi
    api.lsp = {
      implementation: vi.fn(async () => [
        { file: 'src/jwt_auth.ts', line: 12, column: 3 },
        { file: 'src/lsp_only.ts', line: 7, column: 1 }
      ])
    } as unknown as NexGraphApi['lsp']
    api.graph = {
      ...api.graph,
      locate: vi.fn(async () => ({
        node: {
          id: 'src/iauth.ts::AuthProvider.login()#method',
          kind: 'method',
          label: 'login',
          qualified_name: 'src/iauth.ts::AuthProvider.login()',
          language: 'typescript',
          file: 'src/iauth.ts',
          line_start: 2,
          line_end: 2,
          is_test: false,
          origin: 'ast',
          signature: 'login(user: string): boolean',
          community: null
        }
      })),
      neighbors: vi.fn(async () => ({
        nodes: [
          {
            id: 'src/jwt_auth.ts::JwtAuth.login()#method',
            kind: 'method',
            label: 'JwtAuth.login',
            qualified_name: 'src/jwt_auth.ts::JwtAuth.login()',
            language: 'typescript',
            file: 'src/jwt_auth.ts',
            line_start: 12,
            line_end: 14,
            is_test: false,
            origin: 'ast',
            signature: 'login(user: string)',
            community: null
          },
          {
            id: 'src/mock_auth.ts::MockAuth.login()#method',
            kind: 'method',
            label: 'MockAuth.login',
            qualified_name: 'src/mock_auth.ts::MockAuth.login()',
            language: 'typescript',
            file: 'src/mock_auth.ts',
            line_start: 5,
            line_end: 7,
            is_test: false,
            origin: 'resolver',
            signature: 'login(user: string)',
            community: null
          }
        ],
        edges: [
          {
            id: 1,
            source: 'src/jwt_auth.ts::JwtAuth.login()#method',
            target: 'src/iauth.ts::AuthProvider.login()#method',
            type: 'IMPLEMENTS',
            subtype: 'scip',
            confidence: 'EXTRACTED',
            confidence_score: 1,
            origin: 'ast',
            evidence: null
          },
          {
            id: 2,
            source: 'src/mock_auth.ts::MockAuth.login()#method',
            target: 'src/iauth.ts::AuthProvider.login()#method',
            type: 'IMPLEMENTS',
            subtype: 'di',
            confidence: 'INFERRED',
            confidence_score: 0.8,
            origin: 'resolver',
            evidence: null
          }
        ],
        truncated: false
      }))
    } as unknown as NexGraphApi['graph']

    const active = { file: 'src/iauth.ts', handle: handle(), text: () => 'interface AuthProvider {}' }
    const p = props(active)
    render(<EditorTools {...p} />)

    act(() => { runCommand('editor.implementation') })
    const dialog = await screen.findByRole('dialog', { name: 'Ứng viên triển khai' })
    expect(dialog).toBeInTheDocument()
    expect(screen.getByText('LSP: Bật')).toBeInTheDocument()
    expect(screen.getByText('src/jwt_auth.ts:12:3')).toBeInTheDocument()
    expect(screen.getByText('src/mock_auth.ts:5:1')).toBeInTheDocument()
    expect(screen.getByText('src/lsp_only.ts:7:1')).toBeInTheDocument()

    // Lọc ứng viên và mở tệp đích
    fireEvent.change(screen.getByLabelText('Lọc ứng viên triển khai'), { target: { value: 'mock_auth' } })
    expect(screen.queryByText('src/lsp_only.ts:7:1')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /MockAuth\.login/ }))
    expect(p.onOpen).toHaveBeenCalledWith('src/mock_auth.ts', 5, 1)
  })

  it('vẫn hiển thị ứng viên Graph/SCIP khi tắt LSP', async () => {
    installNexgraph()
    const api = window.nexgraph as NexGraphApi
    api.lsp = undefined
    api.graph = {
      ...api.graph,
      locate: vi.fn(async () => ({
        node: {
          id: 'src/iauth.ts::AuthProvider',
          kind: 'class',
          label: 'AuthProvider',
          qualified_name: 'src/iauth.ts::AuthProvider',
          language: 'typescript',
          file: 'src/iauth.ts',
          line_start: 1,
          line_end: 3,
          is_test: false,
          origin: 'ast',
          signature: null,
          community: null
        }
      })),
      neighbors: vi.fn(async () => ({
        nodes: [
          {
            id: 'src/sql_auth.ts::SqlAuth',
            kind: 'class',
            label: 'SqlAuth',
            qualified_name: 'src/sql_auth.ts::SqlAuth',
            language: 'typescript',
            file: 'src/sql_auth.ts',
            line_start: 4,
            line_end: 10,
            is_test: false,
            origin: 'resolver',
            signature: null,
            community: null
          }
        ],
        edges: [
          {
            id: 1,
            source: 'src/sql_auth.ts::SqlAuth',
            target: 'src/iauth.ts::AuthProvider',
            type: 'IMPLEMENTS',
            subtype: 'heritage.imported',
            confidence: 'INFERRED',
            confidence_score: 0.8,
            origin: 'resolver',
            evidence: null
          }
        ],
        truncated: false
      }))
    } as unknown as NexGraphApi['graph']

    const active = { file: 'src/iauth.ts', handle: handle(), text: () => 'interface AuthProvider {}' }
    render(<EditorTools {...props(active)} />)
    act(() => { runCommand('editor.implementation') })
    expect(await screen.findByText('LSP: Tắt (ngoại tuyến)')).toBeInTheDocument()
    expect(screen.getByText('src/sql_auth.ts:4:1')).toBeInTheDocument()
  })

  it('G010: đọc candidates từ graph.implementations và không nuốt lỗi đồ thị khi thất bại', async () => {
    installNexgraph()
    const api = window.nexgraph as NexGraphApi
    api.lsp = undefined
    const locateNode = {
      id: 'src/iauth.ts::AuthProvider',
      kind: 'class' as const,
      label: 'AuthProvider',
      qualified_name: 'src/iauth.ts::AuthProvider',
      language: 'typescript',
      file: 'src/iauth.ts',
      line_start: 1,
      line_end: 3,
      is_test: false,
      origin: 'ast',
      signature: null,
      community: null
    }
    const implementations = vi.fn(async () => ({
      target: { node: locateNode },
      candidates: [
        {
          node: { ...locateNode, id: 'src/di_auth.ts::DiAuth', label: 'DiAuth', file: 'src/di_auth.ts', line_start: 8 },
          file: 'src/di_auth.ts',
          line: 8,
          signature: 'login()',
          sources: ['di'],
          via: ['NestJS provider']
        }
      ],
      overloads: [],
      incompatible_arity: [],
      lsp_enabled: false,
      all_execute_at_runtime: false,
      note: null
    }))
    api.graph = {
      ...api.graph,
      locate: vi.fn(async () => ({ node: locateNode })),
      neighbors: vi.fn(async () => ({ nodes: [], edges: [], truncated: false })),
      implementations
    } as unknown as NexGraphApi['graph']

    const active = { file: 'src/iauth.ts', handle: handle(), text: () => 'interface AuthProvider {}' }
    const p = props(active)
    render(<EditorTools {...p} />)
    act(() => { runCommand('editor.implementation') })
    expect(await screen.findByText('src/di_auth.ts:8:1')).toBeInTheDocument()
    expect(implementations).toHaveBeenCalledWith('p1', { node: locateNode.id, line: 2 })

    // Khi graph.neighbors lỗi và không có LSP hit -> gọi onError(errorMsg(err)), không nuốt thành 'Không tìm thấy phần triển khai.'
    api.graph.neighbors = vi.fn(async () => { throw new Error('Graph index locked') })
    act(() => { runCommand('editor.implementation') })
    await waitFor(() => expect(p.onError).toHaveBeenCalledWith({ key: 'Graph index locked' }))
    expect(p.onError).not.toHaveBeenCalledWith({ key: 'Không tìm thấy phần triển khai.' })

    // Khi LSP có hit nhưng graph lỗi -> mở bảng cùng cảnh báo lỗi đồ thị
    api.lsp = {
      implementation: vi.fn(async () => [{ file: 'src/lsp_hit.ts', line: 3, column: 2 }])
    } as unknown as NexGraphApi['lsp']
    act(() => { runCommand('editor.implementation') })
    expect(await screen.findByText('src/lsp_hit.ts:3:2')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Graph index locked')
  })
})
