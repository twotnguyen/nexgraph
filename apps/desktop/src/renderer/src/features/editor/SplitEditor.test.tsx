// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runCommand, setBinding } from '../../shared/lib/commands'
import { setLocale } from '../../shared/lib/locale'
import { installNexgraph, must } from '../../test-utils'
import { setActiveEditor } from './activeEditor'
import { SplitEditor, type SemanticTwinData } from './SplitEditor'

const mirrors = vi.hoisted(() => ({ createMirror: vi.fn() }))
vi.mock('./monaco', () => ({ createMirror: mirrors.createMirror }))
const prefs = vi.hoisted(() => ({ vim: false }))
vi.mock('../../shared/lib/editorPrefs', async (importOriginal) => ({ ...(await importOriginal()), useVimMode: () => prefs.vim }))

const mirror = () => ({ focus: vi.fn(), setVim: vi.fn(), setReadOnly: vi.fn(), onDisposeModel: vi.fn(), dispose: vi.fn() })

beforeEach(() => {
  prefs.vim = false
  mirrors.createMirror.mockReset()
  mirrors.createMirror.mockReturnValue(mirror())
  setLocale('vi')
})
afterEach(() => { setLocale('vi'); setBinding('editor.split_right', null); setActiveEditor(null) })

it('mở mirror ở chế độ chỉ đọc và áp cả khi toggle sau khi đã mở', () => {
  const view = render(<SplitEditor projectId="p1" file="src/a.ts" locked onClose={vi.fn()} />)
  expect(mirrors.createMirror).toHaveBeenCalledWith(expect.anything(), 'src/a.ts', 'p1', true)
  const handle = mirrors.createMirror.mock.results[0].value
  view.rerender(<SplitEditor projectId="p1" file="src/a.ts" locked={false} onClose={vi.fn()} />)
  expect(handle.setReadOnly).toHaveBeenCalledWith(false)
  view.rerender(<SplitEditor projectId="p1" file="src/a.ts" locked onClose={vi.fn()} />)
  expect(handle.setReadOnly).toHaveBeenLastCalledWith(true)
})

it('bật Vim mode thì mirror.setVim nhận node trạng thái', () => {
  prefs.vim = true
  render(<SplitEditor projectId="p1" file="src/a.ts" onClose={vi.fn()} />)
  const handle = mirrors.createMirror.mock.results[0].value
  expect(handle.setVim).toHaveBeenLastCalledWith(expect.any(HTMLElement))
})

it('giữ dấu \\ trong nhãn tiếng Anh của nút đóng khung chia đôi', () => {
  setLocale('en')
  render(<SplitEditor projectId="p1" file="src/a.ts" onClose={vi.fn()} />)
  expect(screen.getByRole('button', { name: 'Close split pane' }).title).toMatch(/^Close split pane \((⌘|Ctrl\+)\\\)$/)
})

const sampleTwin = (): SemanticTwinData => ({
  node_id: 'src/pay.ts::confirmPayment#function',
  file: 'src/pay.ts',
  revision: 'rev-1',
  stale: false,
  provenance: 'deterministic',
  deterministic: {
    provenance: 'deterministic',
    signature: 'confirmPayment(paid: boolean, course: boolean)',
    docstring: 'Xác nhận thanh toán khóa học.',
    caller_ids: ['src/routes.ts::postPay#function'],
    summary: 'Tóm tắt tất định',
    blocks: [
      {
        id: 'twin:1',
        index: 1,
        kind: 'early_exit',
        file: 'src/pay.ts',
        line_start: 2,
        line_end: 3,
        summary: 'Nếu paid thì return sớm.',
        guard_expression: 'paid'
      },
      {
        id: 'twin:2',
        index: 2,
        kind: 'call',
        file: 'src/pay.ts',
        line_start: 4,
        line_end: 6,
        summary: 'Khi thỏa !paid && course: Gọi enroll().',
        guard_expression: '!paid && course'
      }
    ]
  },
  ai_summary: {
    present: true,
    provenance: 'nex_optional',
    text: 'Diễn giải bổ sung của Nex.',
    model: 'nex-test'
  }
})

it('đồng bộ cuộn/tô dòng theo (file, line_start, line_end) và tách nhãn phần của Nex', () => {
  const onRevealRange = vi.fn()
  const { container } = render(
    <SplitEditor
      projectId="p1"
      file="src/pay.ts"
      mode="twin"
      twin={sampleTwin()}
      indexedRevision="rev-1"
      currentRevision="rev-1"
      activeLine={5}
      onRevealRange={onRevealRange}
      onClose={vi.fn()}
    />
  )

  expect(container.querySelector('[data-provenance="deterministic"]')).toBeInTheDocument()
  expect(container.querySelector('[data-provenance="nex_optional"]')).toHaveTextContent('Diễn giải bổ sung của Nex.')
  expect(screen.getByText(/src\/routes\.ts::postPay#function/)).toBeInTheDocument()

  // activeLine=5 khớp khối twin:2 (L4-L6)
  expect(container.querySelector('[data-block-id="twin:2"]')).toHaveAttribute('data-active', 'true')
  expect(container.querySelector('[data-block-id="twin:1"]')).toHaveAttribute('data-active', 'false')

  // Bấm khối 1 -> mở đúng dải (src/pay.ts, 2, 3)
  const block1 = container.querySelector('[data-block-id="twin:1"]')
  expect(block1).toBeTruthy()
  if (block1) fireEvent.click(block1)
  expect(onRevealRange).toHaveBeenCalledWith('src/pay.ts', 2, 3)
})

it('đóng băng đồng bộ highlight khi bộ đệm chưa lưu bị lệch revision và không tự gửi sang Nex', () => {
  const onRevealRange = vi.fn()
  const onSendToNex = vi.fn()
  const { container, rerender } = render(
    <SplitEditor
      projectId="p1"
      file="src/pay.ts"
      mode="twin"
      twin={sampleTwin()}
      indexedRevision="rev-1"
      currentRevision="rev-2"
      isDirty
      activeLine={5}
      onRevealRange={onRevealRange}
      onSendToNex={onSendToNex}
      onClose={vi.fn()}
    />
  )

  expect(screen.getByTestId('twin-sync-frozen')).toBeInTheDocument()
  expect(screen.getByTestId('twin-dirty-no-push')).toBeInTheDocument()
  expect(container.querySelector('[data-block-id="twin:2"]')).toHaveAttribute('data-active', 'false')
  expect(container.querySelector('[data-block-id="twin:1"]')).toBeDisabled()

  const askBtn = screen.getByRole('button', { name: 'Hỏi Nex về đoạn đã chọn' })
  expect(askBtn).toBeDisabled()
  fireEvent.click(askBtn)
  expect(onSendToNex).not.toHaveBeenCalled()
  expect(onRevealRange).not.toHaveBeenCalled()

  // Chỉ khi người dùng chủ động chọn đoạn mã mới cho phép gửi đoạn đã chọn sang Nex
  rerender(
    <SplitEditor
      projectId="p1"
      file="src/pay.ts"
      mode="twin"
      twin={sampleTwin()}
      indexedRevision="rev-1"
      currentRevision="rev-2"
      isDirty
      activeLine={5}
      selectedRange={{ file: 'src/pay.ts', lineStart: 4, lineEnd: 6, text: 'if (course) enroll()' }}
      onRevealRange={onRevealRange}
      onSendToNex={onSendToNex}
      onClose={vi.fn()}
    />
  )
  const enabledAskBtn = screen.getByRole('button', { name: 'Hỏi Nex về đoạn đã chọn' })
  expect(enabledAskBtn).toBeEnabled()
  fireEvent.click(enabledAskBtn)
  expect(onSendToNex).toHaveBeenCalledWith({
    file: 'src/pay.ts',
    lineStart: 4,
    lineEnd: 6,
    text: 'if (course) enroll()'
  })
})

it('G011: dựng tab Giải mã và các khối tất định từ payload { file, revision, stale, provenance, twins, blocks }', async () => {
  const onRevealRange = vi.fn()
  const semanticTwin = vi.fn(async () => ({
    file: 'src/pay.ts',
    revision: 'rev-1',
    stale: false,
    provenance: 'deterministic' as const,
    twins: [sampleTwin()],
    blocks: sampleTwin().deterministic?.blocks ?? []
  }))
  installNexgraph({ graph: { semanticTwin } })

  const { container } = render(
    <SplitEditor
      projectId="p1"
      file="src/pay.ts"
      activeLine={5}
      onRevealRange={onRevealRange}
      onClose={vi.fn()}
    />
  )

  await waitFor(() => expect(semanticTwin).toHaveBeenCalledWith('p1', { file: 'src/pay.ts' }))
  const twinTab = await screen.findByRole('tab', { name: 'Giải mã' })
  fireEvent.click(twinTab)

  expect(container.querySelector('[data-block-id="twin:2"]')).toHaveAttribute('data-active', 'true')
  fireEvent.click(must(container.querySelector('[data-block-id="twin:1"]')))
  expect(onRevealRange).toHaveBeenCalledWith('src/pay.ts', 2, 3)
})

it('G011: hiển thị role=alert khi graph.semanticTwin thất bại thay vì nuốt lỗi', async () => {
  installNexgraph({
    graph: {
      semanticTwin: vi.fn(async () => { throw new Error('Twin service unavailable') })
    }
  })

  render(<SplitEditor projectId="p1" file="src/pay.ts" onClose={vi.fn()} />)
  expect(await screen.findByRole('alert')).toHaveTextContent('Twin service unavailable')
})

it('VQA5A-P2-05: khử trùng lặp thẻ L29, khử lặp IO, IO, không dán nhãn comment là Thực thi và bỏ backtick thô', () => {
  const dirtyTwin: SemanticTwinData = {
    node_id: 'backend/src/main.ts::bootstrap#function',
    file: 'backend/src/main.ts',
    revision: 'rev-1',
    stale: false,
    provenance: 'deterministic',
    deterministic: {
      provenance: 'deterministic',
      signature: 'async function bootstrap()',
      caller_ids: [],
      summary: 'Bootstrap',
      blocks: [
        {
          id: 'b1',
          index: 1,
          kind: 'statement',
          file: 'backend/src/main.ts',
          line_start: 15,
          line_end: 15,
          summary: 'Thực thi `// Support for BigInt serialization` tại L15.'
        },
        {
          id: 'b9',
          index: 9,
          kind: 'call',
          file: 'backend/src/main.ts',
          line_start: 29,
          line_end: 29,
          summary: 'Gọi use, helmet tại L29.'
        },
        {
          id: 'b10',
          index: 10,
          kind: 'call',
          file: 'backend/src/main.ts',
          line_start: 29,
          line_end: 29,
          summary: 'Gọi use, helmet tại L29.'
        },
        {
          id: 'b12',
          index: 12,
          kind: 'call',
          file: 'backend/src/main.ts',
          line_start: 32,
          line_end: 34,
          summary: 'Gọi useStaticAssets, join, cwd tại L32. Tác dụng phụ: IO, IO.'
        }
      ]
    }
  }

  const { container } = render(
    <SplitEditor projectId="p1" file="backend/src/main.ts" mode="twin" twin={dirtyTwin} onClose={vi.fn()} />
  )

  const cards = container.querySelectorAll('.twin-block-card')
  expect(cards).toHaveLength(3)
  expect(cards[0]).toHaveTextContent('Ghi chú')
  expect(cards[0]).toHaveTextContent('Support for BigInt serialization')
  expect(cards[0].textContent).not.toContain('Thực thi')
  expect(cards[0].textContent).not.toContain('`')
  expect(cards[1]).toHaveTextContent('Gọi use, helmet tại L29.')
  expect(cards[2]).toHaveTextContent('Tác dụng phụ: IO.')
  expect(cards[2].textContent).not.toContain('IO, IO')
})

it('Wave 2B: nối editor.split_toggle_mode, editor.focus_split_left/right và shortcutHint', () => {
  const leftFocus = vi.fn()
  setActiveEditor({
    file: 'src/pay.ts',
    handle: { getValue: () => '', setValue: () => {}, onChange: () => {}, revealLines: () => {}, setReadOnly: () => {}, focus: leftFocus, dispose: () => {} },
    text: () => ''
  })
  const { container } = render(<SplitEditor projectId="p1" file="src/pay.ts" mode={undefined} twin={sampleTwin()} onClose={vi.fn()} />)
  const root = container.querySelector('.editor-side')
  expect(root).toHaveAttribute('data-split-mode', 'twin')
  act(() => { expect(runCommand('editor.split_toggle_mode')).toBe(true) })
  expect(root).toHaveAttribute('data-split-mode', 'mirror')
  const handle = mirrors.createMirror.mock.results[0].value
  act(() => { expect(runCommand('editor.focus_split_right')).toBe(true) })
  expect(handle.focus).toHaveBeenCalledOnce()
  act(() => { expect(runCommand('editor.focus_split_left')).toBe(true) })
  expect(leftFocus).toHaveBeenCalledOnce()

  act(() => setBinding('editor.split_right', ''))
  expect(screen.getByRole('button', { name: 'Đóng khung chia đôi' }).title).toBe('Đóng khung chia đôi')
})
