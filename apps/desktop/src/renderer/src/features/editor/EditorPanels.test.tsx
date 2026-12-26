// @vitest-environment jsdom

import type { LspDiagnosticsEvent, LspDocumentSymbol, LspRange } from '@nexgraph/contracts/api'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../shared/lib/locale'
import type { ActiveEditor } from './activeEditor'
import { startDiagnostics } from './diagnostics'
import { DiagnosticsPanel, OutlinePanel } from './EditorPanels'

const range = (startLine: number, endLine: number): LspRange => ({
  start: { line: startLine, character: 0 }, end: { line: endLine, character: 0 }
})
const symbol = (name: string, startLine: number, endLine: number, children: LspDocumentSymbol[] = []): LspDocumentSymbol => ({
  name, kind: 5, range: range(startLine, endLine), selectionRange: range(startLine, endLine), children
})
function editorAt(file: string, line: number): { editor: ActiveEditor; cursor: (line: number, column: number) => void; off: () => void } {
  let cursor: (line: number, column: number) => void = () => {}
  const off = vi.fn()
  const editor: ActiveEditor = {
    file, text: () => '', handle: {
      getValue: () => '', setValue: vi.fn(), onChange: vi.fn(), setReadOnly: vi.fn(), dispose: vi.fn(),
      revealLines: vi.fn(), revealPosition: vi.fn(),
      getPosition: () => ({ line, column: 1 }),
      onCursor: (cb) => { cursor = cb; return off }
    }
  }
  return { editor, cursor: (nextLine, column) => cursor(nextLine, column), off }
}

const symbols = [symbol('outer', 0, 4, [symbol('childFn', 1, 3)]), symbol('zzz', 10, 12)]

beforeEach(() => setLocale('vi'))

describe('OutlinePanel', () => {
  it('filters symbols and clears the filter', () => {
    const { editor } = editorAt('a.ts', 30)
    render(<OutlinePanel editor={editor} symbols={symbols} error={null} />)
    fireEvent.change(screen.getByLabelText('Tìm ký hiệu'), { target: { value: 'childFn' } })
    expect(screen.queryByRole('button', { name: 'zzz' })).toBeNull()
    expect(screen.getByRole('button', { name: 'childFn' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Xóa bộ lọc' }))
    expect(screen.getByRole('button', { name: 'zzz' })).toBeTruthy()
  })

  it('pins the active editor and unpins back to the live one', () => {
    const first = editorAt('a.ts', 30)
    const second = editorAt('b.ts', 30)
    const secondSymbols = [symbol('secondFn', 0, 4)]
    const view = render(<OutlinePanel editor={first.editor} symbols={symbols} error={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Ghim editor' }))
    expect(screen.getByRole('button', { name: 'Bỏ ghim' }).getAttribute('aria-pressed')).toBe('true')
    view.rerender(<OutlinePanel editor={second.editor} symbols={secondSymbols} error={null} />)
    expect(screen.getByRole('button', { name: 'outer' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'secondFn' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Bỏ ghim' }))
    expect(screen.getByRole('button', { name: 'secondFn' })).toBeTruthy()
  })

  it('collapses and expands every symbol', () => {
    const { editor } = editorAt('a.ts', 30)
    render(<OutlinePanel editor={editor} symbols={symbols} error={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Thu gọn tất cả' }))
    expect(screen.queryByRole('button', { name: 'childFn' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Mở rộng tất cả' }))
    expect(screen.getByRole('button', { name: 'childFn' })).toBeTruthy()
  })

  it('reveals the symbol under the cursor and reopens its ancestors', () => {
    const { editor, cursor } = editorAt('a.ts', 30)
    render(<OutlinePanel editor={editor} symbols={symbols} error={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Thu gọn tất cả' }))
    act(() => cursor(2, 1))
    const active = screen.getByRole('button', { name: 'childFn' })
    expect(active.className).toContain('outline-active')
    expect(active.getAttribute('data-symbol-key')).toContain('childFn')
  })

  it('disposes the cursor subscription when the editor changes or unmounts', () => {
    const first = editorAt('a.ts', 30)
    const second = editorAt('b.ts', 30)
    const view = render(<OutlinePanel editor={first.editor} symbols={symbols} error={null} />)
    view.rerender(<OutlinePanel editor={second.editor} symbols={symbols} error={null} />)
    expect(first.off).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(second.off).toHaveBeenCalledTimes(1)
  })

  it('scrolls to the active symbol after reopening its collapsed group', () => {
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    const { editor, cursor } = editorAt('a.ts', 30)
    render(<OutlinePanel editor={editor} symbols={symbols} error={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Thu gọn tất cả' }))
    act(() => cursor(2, 1))
    expect(screen.getByRole('button', { name: 'childFn' }).className).toContain('outline-active')
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
  })

  it('keeps a branch collapsed when the cursor stays in the same symbol', () => {
    const { editor, cursor } = editorAt('a.ts', 30)
    render(<OutlinePanel editor={editor} symbols={symbols} error={null} />)
    act(() => cursor(2, 1))
    fireEvent.click(screen.getByRole('button', { name: 'Thu gọn outer' }))
    expect(screen.queryByRole('button', { name: 'childFn' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Mở rộng outer' }).getAttribute('aria-expanded')).toBe('false')
  })

  it('reveals the picked symbol in the editor', () => {
    const { editor } = editorAt('a.ts', 30)
    render(<OutlinePanel editor={editor} symbols={symbols} error={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'childFn' }))
    expect(editor.handle.revealPosition).toHaveBeenCalledWith(2, 1)
  })

  it('C06 UX: không nhảy preview outline khi chỉ hover chuột và chỉ áp độ sâu mở mặc định sau khi outline có dữ liệu', () => {
    const { editor } = editorAt('a.ts', 30)
    const nested = [symbol('outer', 0, 10, [symbol('inner', 1, 9, [symbol('leaf', 2, 5)])])]
    const view = render(<OutlinePanel editor={editor} symbols={[]} error={null} source="cst" defaultExpandDepth={1} />)

    // Lúc outline còn rỗng -> chưa đánh dấu đã áp defaultExpand; khi tải xong có dữ liệu -> thu gọn tầng >= 1
    expect(screen.getByText('Không có ký hiệu trong tệp.')).toBeTruthy()
    view.rerender(<OutlinePanel editor={editor} symbols={nested} error={null} source="cst" defaultExpandDepth={1} />)
    expect(screen.getByRole('button', { name: 'outer' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'inner' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'leaf' })).toBeNull()

    // Hover chuột không được nhảy hay reveal vị trí trong editor
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'inner' }))
    fireEvent.mouseOver(screen.getByRole('button', { name: 'inner' }))
    expect(editor.handle.revealPosition).not.toHaveBeenCalled()
    expect(editor.handle.revealLines).not.toHaveBeenCalled()
  })

  it('G06: affordance dòng trong EditorPanels điều hướng vùng sửa, mở ảnh hưởng nhanh và giữ con trỏ khi đóng', async () => {
    const hunks = vi.fn(async () => [
      { id: 'h1', header: '@@ -5,3 +5,3 @@', oldStart: 5, newStart: 5 },
      { id: 'h2', header: '@@ -20,2 +20,2 @@', oldStart: 20, newStart: 20 }
    ])
    const locate = vi.fn(async () => ({
      node: {
        id: 'a.ts::outer#class', kind: 'class', label: 'outer', qualified_name: 'outer',
        language: 'typescript', file: 'a.ts', line_start: 1, line_end: 10,
        is_test: false, origin: 'ast', signature: null, community: null
      }
    }))
    const impactOf = vi.fn(async () => ({
      node: { id: 'a.ts::outer#class' },
      impacted: [{ node: { id: 'b.ts::use#function', label: 'use' }, score: 1, hops: 1 }],
      tests: [{ id: 't1', label: 'testOuter', file: 'a.test.ts', line_start: 4 }],
      truncated: false
    }))
    const testsFor = vi.fn(async () => ({
      node_id: 'a.ts::outer#class',
      source: 'graph',
      tests: [{ id: 't1', label: 'testOuter', file: 'a.test.ts', line_start: 4 }]
    }))
    Object.assign(window, { nexgraph: { git: { hunks }, graph: { locate, impactOf, testsFor } } })

    const { editor, cursor } = editorAt('a.ts', 6)
    const onOpenDiff = vi.fn()
    render(<OutlinePanel editor={editor} symbols={symbols} error={null} projectId="p1" onOpenDiff={onOpenDiff} />)

    await screen.findByRole('button', { name: 'Vùng sửa sau' })
    expect(screen.getByRole('status')).toHaveTextContent('Đang ở vùng sửa @@ -5,3 +5,3 @@')

    // Nhảy sang vùng sửa sau
    fireEvent.click(screen.getByRole('button', { name: 'Vùng sửa sau' }))
    expect(editor.handle.revealPosition).toHaveBeenCalledWith(20, 1)
    act(() => cursor(20, 1))
    expect(screen.getByTestId('editor-cursor-line').textContent).toContain('a.ts:20')

    // Mở ảnh hưởng nhanh rồi đóng -> giữ nguyên tọa độ con trỏ dòng 20
    fireEvent.click(screen.getByRole('button', { name: 'Mở ảnh hưởng nhanh' }))
    const overlay = await screen.findByRole('region', { name: 'Ảnh hưởng tại dòng hiện tại' })
    expect(overlay).toHaveTextContent('1 nút bị ảnh hưởng')
    expect(overlay).toHaveTextContent('testOuter')

    fireEvent.click(screen.getByRole('button', { name: 'Đóng' }))
    expect(screen.queryByRole('region', { name: 'Ảnh hưởng tại dòng hiện tại' })).toBeNull()
    expect(screen.getByTestId('editor-cursor-line').textContent).toContain('a.ts:20')

    fireEvent.click(screen.getByRole('button', { name: 'Xem diff' }))
    expect(onOpenDiff).toHaveBeenCalledWith('a.ts', 20)
  })

  it('EditorLineAffordance phân biệt insufficient_test_index vs no_linked_tests và hiện role=alert khi API lỗi', async () => {
    const hunks = vi.fn(async () => [])
    const locate = vi.fn(async () => ({
      node: {
        id: 'a.ts::outer#class', kind: 'class', label: 'outer', qualified_name: 'outer',
        language: 'typescript', file: 'a.ts', line_start: 1, line_end: 10,
        is_test: false, origin: 'ast', signature: null, community: null
      }
    }))
    const impactOf = vi.fn(async () => ({ node: null, impacted: [], tests: [], truncated: false }))
    const testsFor = vi.fn()
      .mockResolvedValueOnce({ node_id: 'a.ts::outer#class', status: 'insufficient_test_index', tests: [] })
      .mockResolvedValueOnce({ node_id: 'a.ts::outer#class', status: 'no_linked_tests', tests: [] })
      .mockRejectedValueOnce(new Error('testsFor boom'))

    Object.assign(window, { nexgraph: { git: { hunks }, graph: { locate, impactOf, testsFor } } })
    const { editor, cursor } = editorAt('a.ts', 1)
    render(<OutlinePanel editor={editor} symbols={symbols} error={null} projectId="p1" />)

    fireEvent.click(screen.getByRole('button', { name: 'Mở ảnh hưởng nhanh' }))
    const overlay = await screen.findByRole('region', { name: 'Ảnh hưởng tại dòng hiện tại' })
    expect(await within(overlay).findByText(/Chỉ mục test chưa đủ độ phủ/)).toBeInTheDocument()

    act(() => cursor(3, 1))
    expect(await within(overlay).findByText('Chưa tìm thấy test liên kết trực tiếp.')).toBeInTheDocument()

    act(() => cursor(4, 1))
    expect(await within(overlay).findByRole('alert')).toHaveTextContent('testsFor boom')
  })
})

describe('DiagnosticsPanel', () => {
  let emit: (event: LspDiagnosticsEvent) => void = () => {}
  let stop: () => void = () => {}
  let open = vi.fn(async () => {})

  beforeEach(() => {
    localStorage.clear()
    open = vi.fn(async () => {})
    const close = vi.fn(async () => {})
    Object.assign(window, { nexgraph: {
      fs: { read: vi.fn(async () => ({ text: 'nội dung từ đĩa' })) },
      lsp: { onDiagnostics: (cb: (event: LspDiagnosticsEvent) => void) => { emit = cb; return () => {} }, open, close }
    } })
    stop = startDiagnostics()
  })
  afterEach(() => stop())

  it('acknowledges a diagnostic and keeps it acknowledged after reload', () => {
    act(() => emit({ projectId: 'p1', file: 'ack.ts', diagnostics: [
      { range: range(4, 4), severity: 1, message: 'Lỗi đầu' },
      { range: range(8, 8), severity: 2, message: 'Cảnh báo sau' }
    ] }))
    const view = render(<DiagnosticsPanel projectId="p1" onOpen={vi.fn()} />)
    expect(within(screen.getByRole('list', { name: 'Chưa xem' })).getByText('Lỗi: Lỗi đầu')).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: 'Đã xem' })[0])
    const unseen = screen.getByRole('list', { name: 'Chưa xem' })
    expect(within(unseen).queryByText('Lỗi: Lỗi đầu')).toBeNull()
    expect(within(unseen).getByText('Cảnh báo: Cảnh báo sau')).toBeTruthy()
    expect(within(screen.getByRole('list', { name: 'Đã xem' })).getByText('Lỗi: Lỗi đầu')).toBeTruthy()
    expect(screen.getByRole('heading', { name: /ack\.ts/ }).textContent).toContain('(1)')
    expect(JSON.parse(localStorage.getItem('nexgraph.diagnostics.ack:p1') ?? '[]')).toEqual(['ack.ts:4'])

    view.unmount()
    render(<DiagnosticsPanel projectId="p1" onOpen={vi.fn()} />)
    expect(within(screen.getByRole('list', { name: 'Chưa xem' })).queryByText('Lỗi: Lỗi đầu')).toBeNull()
    expect(within(screen.getByRole('list', { name: 'Đã xem' })).getByText('Lỗi: Lỗi đầu')).toBeTruthy()
  })
  it('ẩn và hiện cảnh báo bằng nút toggle', () => {
    act(() => emit({ projectId: 'p1', file: 'warn.ts', diagnostics: [
      { range: range(1, 1), severity: 1, message: 'Lỗi giữ lại' },
      { range: range(2, 2), severity: 2, message: 'Cảnh báo ẩn' }
    ] }))
    render(<DiagnosticsPanel projectId="p1" onOpen={vi.fn()} />)
    const toggle = screen.getByRole('button', { name: 'Bao gồm cảnh báo' })
    expect(screen.getByText('Cảnh báo: Cảnh báo ẩn')).toBeTruthy()
    fireEvent.click(toggle)
    expect(screen.queryByText('Cảnh báo: Cảnh báo ẩn')).toBeNull()
    expect(screen.getByText('Lỗi: Lỗi giữ lại')).toBeTruthy()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(toggle)
    expect(screen.getByText('Cảnh báo: Cảnh báo ẩn')).toBeTruthy()
  })

  it('refresh mở lại đúng tệp của project hiện tại', async () => {
    act(() => {
      emit({ projectId: 'p1', file: 'a.ts', diagnostics: [{ range: range(0, 0), severity: 1, message: 'Lỗi A' }] })
      emit({ projectId: 'p2', file: 'b.ts', diagnostics: [{ range: range(0, 0), severity: 1, message: 'Lỗi B' }] })
    })
    render(<DiagnosticsPanel projectId="p1" onOpen={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới chẩn đoán' }))
    await waitFor(() => expect(open).toHaveBeenCalledWith('p1', 'a.ts', 'nội dung từ đĩa'))
    expect(open).not.toHaveBeenCalledWith('p2', 'b.ts', expect.anything())
  })

  it('F08: nối lsp.unifiedDiagnostics, lọc theo nguồn không mất bằng chứng nguồn khác, báo lỗi rõ và giữ nút không gãy dòng', async () => {
    const unifiedDiagnostics = vi.fn(async () => ({
      scope: 'project',
      revision: 'rev-1',
      items: [
        {
          id: 'diag-shared',
          file: 'src/app.ts',
          range: { start_line: 10, start_col: 5, end_line: 10, end_col: 18 },
          severity: 'error' as const,
          rule_id: 'no-eval',
          message: 'Cấm gọi eval()',
          origins: ['parser' as const, 'lint' as const],
          source_evidences: [
            { origin: 'parser' as const, rule_id: 'no-eval', message: 'Parser: eval()', severity: 'error' as const },
            { origin: 'lint' as const, rule_id: 'no-eval', message: 'Lint: eval()', severity: 'warning' as const }
          ],
          stale: false,
          working_tree_status: 'current' as const
        },
        {
          id: 'diag-sarif',
          file: 'src/db.ts',
          range: { start_line: 4, start_col: 1, end_line: 4, end_col: 12 },
          severity: 'warning' as const,
          rule_id: 'sql-inj',
          message: 'Cảnh báo SARIF',
          origins: ['sarif' as const],
          source_evidences: [
            { origin: 'sarif' as const, rule_id: 'sql-inj', message: 'Cảnh báo SARIF', severity: 'warning' as const }
          ],
          stale: false,
          working_tree_status: 'current' as const
        }
      ],
      counts_by_origin: { parser: 1, lint: 1, sarif: 1 },
      counts_by_severity: { error: 1, warning: 1, info: 0, hint: 0 },
      adapter_limitations: [],
      truncated: false
    }))

    Object.assign(window, {
      nexgraph: {
        fs: { read: vi.fn(async () => ({ text: '' })) },
        lsp: { onDiagnostics: () => () => {}, open: vi.fn(async () => {}), close: vi.fn(async () => {}), unifiedDiagnostics }
      }
    })

    const onOpen = vi.fn()
    render(<DiagnosticsPanel projectId="p1" onOpen={onOpen} />)

    await waitFor(() => expect(unifiedDiagnostics).toHaveBeenCalledWith('p1'))
    const sharedText = await screen.findByText(/Cấm gọi eval\(\)/)
    const sharedLi = sharedText.closest('li')
    expect(sharedLi?.getAttribute('data-origins')).toBe('parser,lint')
    expect(screen.getByText(/Xác nhận bởi 2 nguồn/)).toBeInTheDocument()

    // Kiểm tra kiểu nút thanh công cụ không bị bẻ chữ "Làm mới"
    const refreshBtn = screen.getByRole('button', { name: 'Làm mới chẩn đoán' })
    const warnBtn = screen.getByRole('button', { name: 'Bao gồm cảnh báo' })
    const studioBtn = screen.getByRole('button', { name: 'Rule Studio AST' })
    expect(refreshBtn.style.whiteSpace).toBe('nowrap')
    expect(warnBtn.style.whiteSpace).toBe('nowrap')
    expect(studioBtn.style.whiteSpace).toBe('nowrap')
    expect(refreshBtn.style.border).toBeTruthy()
    expect(refreshBtn.parentElement?.style.gap).toBe('6px')

    // Bấm lọc theo Parser: giữ nguyên origins "parser,lint" và ẩn item chỉ có SARIF
    fireEvent.click(screen.getByRole('button', { name: 'Parser (1)' }))
    expect(screen.getByText(/Cấm gọi eval\(\)/).closest('li')?.getAttribute('data-origins')).toBe('parser,lint')
    expect(screen.queryByText(/Cảnh báo SARIF/)).toBeNull()

    // Bấm vào lỗi -> mở đúng dòng:cột 1-based
    fireEvent.click(screen.getByText(/Cấm gọi eval\(\)/).closest('button') as HTMLButtonElement)
    expect(onOpen).toHaveBeenCalledWith('src/app.ts', 10, 5)

    // Báo lỗi rõ ràng nếu unifiedDiagnostics thất bại khi Làm mới
    unifiedDiagnostics.mockRejectedValueOnce(new Error('unifiedDiagnostics boom'))
    await act(async () => {
      fireEvent.click(refreshBtn)
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('unifiedDiagnostics boom')
  })

  it('B05A-02: khử trùng lặp 2× lỗi LSP và tính lại bộ đếm nguồn chính xác', async () => {
    const unifiedDiagnostics = vi.fn(async () => ({
      scope: 'project',
      revision: 'rev-1',
      items: [
        {
          id: 'diag-lsp-1',
          file: 'backend/src/demo-ide-fixtures.ts',
          range: { start_line: 24, start_col: 14, end_line: 24, end_col: 30 },
          severity: 'error' as const,
          rule_id: '2322',
          message: "Type 'string' is not assignable to type 'number'.",
          origins: ['lsp' as const],
          source_evidences: [
            { origin: 'lsp' as const, rule_id: '2322', message: "Type 'string' is not assignable to type 'number'.", severity: 'error' as const }
          ],
          stale: false,
          working_tree_status: 'current' as const
        },
        {
          id: 'diag-lsp-1-dup',
          file: 'backend\\src\\demo-ide-fixtures.ts',
          range: { start_line: 24, start_col: 14, end_line: 24, end_col: 14 },
          severity: 'error' as const,
          rule_id: 'TS2322',
          message: "Type 'string' is not assignable to type 'number'.",
          origins: ['lsp' as const],
          source_evidences: [
            { origin: 'lsp' as const, rule_id: 'TS2322', message: "Type 'string' is not assignable to type 'number'.", severity: 'error' as const }
          ],
          stale: false,
          working_tree_status: 'current' as const
        }
      ],
      counts_by_origin: { lsp: 2 },
      counts_by_severity: { error: 2, warning: 0, info: 0, hint: 0 },
      adapter_limitations: [],
      truncated: false
    }))

    Object.assign(window, {
      nexgraph: {
        fs: { read: vi.fn(async () => ({ text: '' })) },
        lsp: { onDiagnostics: () => () => {}, open: vi.fn(async () => {}), close: vi.fn(async () => {}), unifiedDiagnostics }
      }
    })

    render(<DiagnosticsPanel projectId="p-dedupe" onOpen={vi.fn()} />)
    expect(await screen.findByRole('button', { name: 'LSP (1)' })).toBeInTheDocument()
    const rows = screen.getAllByText(/Type 'string' is not assignable to type 'number'\./)
    expect(rows).toHaveLength(1)
  })
})
