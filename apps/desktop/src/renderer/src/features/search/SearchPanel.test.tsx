// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NexGraphApi } from '@nexgraph/contracts/api'
import type { GraphNode, SearchHit } from '@nexgraph/contracts/graph-types'
import { setPlatformOverrideForTest } from '../../shared/lib/commands'
import { installNexgraph } from '../../test-utils'
import { SearchPanel } from './SearchPanel'

const gnode = (id: string, over: Partial<GraphNode> = {}): GraphNode => ({
  id, kind: 'method', label: (id.split('::').pop() ?? id).split('#')[0].split('.').pop() ?? id, qualified_name: id, language: 'dart', file: 'lib/a.dart',
  line_start: 12, line_end: 20, is_test: false, origin: 'ast', signature: null, community: null, ...over
})
const hit = (id: string, score = 1, over: Partial<GraphNode> = {}): SearchHit => ({ node: gnode(id, over), score })

// shouldAdvanceTime: để findBy*/waitFor của Testing Library (dùng setTimeout) không bị treo dưới đồng hồ giả
beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }))
afterEach(() => { vi.useRealTimers(); setPlatformOverrideForTest(null) })

const setup = (
  search: NexGraphApi['graph']['search'] = vi.fn(
    async (): Promise<SearchHit[]> => [hit('lib/a.dart::AuthService.login#method')]
  )
) => {
  installNexgraph({ graph: { search } })
  const onOpen = vi.fn()
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  render(<SearchPanel projectId="p1" onOpen={onOpen} />)
  return { search, onOpen, user }
}
const tick = (ms: number) => act(async () => void vi.advanceTimersByTime(ms))

describe('SearchPanel', () => {
  it('waits 200 ms after the last keystroke, then searches once', async () => {
    const { search, user } = setup()
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'login')
    expect(search).not.toHaveBeenCalled()
    await tick(120)
    expect(search).not.toHaveBeenCalled()  // chưa đủ 200 ms kể từ lần gõ cuối
    await tick(150)
    expect(search).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledWith('p1', 'login', { limit: 30 })
  })

  it('only searches for the final text when typing continues', async () => {
    const { search, user } = setup()
    const input = screen.getByLabelText('Tìm trong đồ thị')
    await user.type(input, 'lo')
    await tick(80)
    await user.type(input, 'gin')
    await tick(300)
    expect(search).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledWith('p1', 'login', { limit: 30 })
  })

  it('does not search blank text and clears the results', async () => {
    const { search, user } = setup()
    const input = screen.getByLabelText('Tìm trong đồ thị')
    await user.type(input, 'login')
    await tick(250)
    expect(await screen.findByText('login')).toBeInTheDocument()
    await user.clear(input)
    await user.type(input, '   ')
    await tick(250)
    expect(search).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('login')).not.toBeInTheDocument()
  })

  it('Tìm symbol mở tệp tại dòng của symbol, vẫn xem được trên graph (A3 #2)', async () => {
    installNexgraph({ graph: { search: vi.fn(async () => [hit('lib/a.dart::AuthService.login#method', 1, { line_start: 42 })]) } })
    const onOpen = vi.fn()
    const onOpenCode = vi.fn()
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<SearchPanel projectId="p1" onOpen={onOpen} onOpenCode={onOpenCode} />)
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'login')
    await tick(250)
    await user.click(await screen.findByRole('button', { name: /login/ }))
    expect(onOpenCode).toHaveBeenCalledWith('lib/a.dart', 42, 1)
    expect(onOpen).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Xem trên graph' }))
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'lib/a.dart::AuthService.login#method' }))
  })

  it('node nguồn ảo nguon:// chọn trên graph, không mở tab editor chết (review-50 M1)', async () => {
    const pkg = gnode('nguon://cargo::app#module', { kind: 'module', label: 'app', file: 'nguon://cargo', line_start: 1 })
    installNexgraph({ graph: { search: vi.fn(async () => [{ node: pkg, score: 1 }]) } })
    const onOpen = vi.fn()
    const onOpenCode = vi.fn()
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<SearchPanel projectId="p1" onOpen={onOpen} onOpenCode={onOpenCode} />)
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'app')
    await tick(250)
    await user.click(await screen.findByRole('button', { name: /app/ }))
    // Nguồn ảo không phải tệp trên đĩa: mở editor sẽ ra tab "Tệp không còn tồn tại".
    expect(onOpenCode).not.toHaveBeenCalled()
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'nguon://cargo::app#module' }))
    expect(screen.queryByRole('button', { name: 'Xem trên graph' })).toBeNull()
  })

  it('Enter mở tệp:dòng của kết quả đầu tiên khi có onOpenCode', async () => {
    installNexgraph({ graph: { search: vi.fn(async () => [hit('lib/a.dart::A.one#method', 1, { line_start: 7 })]) } })
    const onOpenCode = vi.fn()
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} onOpenCode={onOpenCode} />)
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'one')
    await tick(250)
    await screen.findByText('one')
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), '{Enter}')
    expect(onOpenCode).toHaveBeenCalledWith('lib/a.dart', 7, 1)
  })

  it('shows label, kind and file:line, and opens a result on click', async () => {
    const { onOpen, user } = setup()
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'login')
    await tick(250)
    const btn = await screen.findByRole('button', { name: /login/ })
    expect(btn).toHaveTextContent('Phương thức')
    expect(btn).toHaveTextContent('lib/a.dart:12')
    await user.click(btn)
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'lib/a.dart::AuthService.login#method' }))
  })

  it('Enter opens the first result', async () => {
    const { onOpen, user } = setup(vi.fn(async () => [hit('lib/a.dart::A.one#method'), hit('lib/a.dart::A.two#method')]))
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'a')
    await tick(250)
    await screen.findByText('one')
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), '{Enter}')
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'lib/a.dart::A.one#method' }))
  })

  it('does not open the previous result when Enter precedes the new debounced request', async () => {
    const search = vi.fn().mockImplementation(async (_project: string, q: string) => [hit(`lib/a.dart::A.${q}#method`)])
    const { onOpen, user } = setup(search)
    const input = screen.getByLabelText('Tìm trong đồ thị')
    await user.type(input, 'login')
    await tick(250)
    expect(screen.getByText('login')).toBeInTheDocument()
    await user.clear(input)
    await user.type(input, 'logout{Enter}')
    expect(onOpen).not.toHaveBeenCalled()
    expect(screen.queryByText('login')).not.toBeInTheDocument()
    await tick(250)
    expect(await screen.findByText('logout')).toBeInTheDocument()
  })

  it('shows "Không có kết quả" for an empty answer', async () => {
    const { user } = setup(vi.fn(async () => []))
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'zzz')
    await tick(250)
    expect(await screen.findByText('Không có kết quả')).toBeInTheDocument()
  })

  it('shows engine errors with role=alert', async () => {
    const { user } = setup(vi.fn(async () => { throw Object.assign(new Error('Cần ít nhất một từ'), { code: 'bad_param' }) }))
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), '***')
    await tick(250)
    expect(await screen.findByRole('alert')).toHaveTextContent('Cần ít nhất một từ')
  })

  it('ignores a late answer to an older query', async () => {
    let resolveFirst!: (v: SearchHit[]) => void
    const search = vi.fn()
      .mockImplementationOnce(() => new Promise<SearchHit[]>((r) => (resolveFirst = r)))
      .mockImplementationOnce(async () => [hit('lib/a.dart::New.item#method')])
    const { user } = setup(search)
    const input = screen.getByLabelText('Tìm trong đồ thị')
    await user.type(input, 'old')
    await tick(250)
    await user.clear(input)
    await user.type(input, 'new')
    await tick(250)
    expect(await screen.findByText('item')).toBeInTheDocument()
    await act(async () => resolveFirst([hit('lib/a.dart::Old.stale#method')]))
    await waitFor(() => expect(screen.queryByText('stale')).not.toBeInTheDocument())
    expect(screen.getByText('item')).toBeInTheDocument()
  })

  it('hỏi graph gọi ask và hiện hạt giống, cho xem trên graph', async () => {
    const seed = { id: 'lib/a.dart::login#function', kind: 'function' as const, label: 'login', qualified_name: 'login', language: 'dart',
      file: 'lib/a.dart', line_start: 1, line_end: 2, is_test: false, origin: 'ast', signature: null, community: null }
    const result = { seeds: [seed], nodes: [seed], edges: [], truncated: true }
    const { api } = installNexgraph({ graph: { ask: vi.fn(async () => result) } })
    const onShowSubgraph = vi.fn()
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} onShowSubgraph={onShowSubgraph} />)
    await user.click(screen.getByRole('radio', { name: 'Hỏi graph' }))
    await user.type(screen.getByLabelText('Câu hỏi cho graph'), 'login flow{Enter}')
    expect(api.graph.ask).toHaveBeenCalledWith('p1', 'login flow')
    expect(await screen.findByRole('button', { name: /login/ })).toBeInTheDocument()
    expect(screen.getByText(/ngân sách 2\.000 token/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Xem trên graph' }))
    expect(onShowSubgraph).toHaveBeenCalledWith({ nodes: [seed], edges: [] })
  })

  it('hỏi graph bằng tên trùng nhiều nút thì liệt kê ứng viên để chọn', async () => {
    const a = gnode('a/store.py::Store#class', { kind: 'class', label: 'Store', file: 'a/store.py' })
    const b = gnode('b/store.py::Store#class', { kind: 'class', label: 'Store', file: 'b/store.py' })
    installNexgraph({ graph: { ask: vi.fn(async () => ({ seeds: [], nodes: [], edges: [], truncated: false, ambiguous: [a, b] })) } })
    const onOpen = vi.fn()
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<SearchPanel projectId="p1" onOpen={onOpen} onShowSubgraph={vi.fn()} />)
    await user.click(screen.getByRole('radio', { name: 'Hỏi graph' }))
    await user.type(screen.getByLabelText('Câu hỏi cho graph'), 'Store{Enter}')
    expect(await screen.findByText(/trùng với 2 node/)).toBeInTheDocument()
    const choices = screen.getAllByRole('button', { name: /Store/ })
    expect(choices).toHaveLength(2)
    await user.click(choices[1])
    expect(onOpen).toHaveBeenCalledWith(b)
  })

  it('đang chờ chọn node trùng tên thì không hiện dòng "0 node, 0 cạnh liên quan" (A3 #9)', async () => {
    const a = gnode('a/helper.py::helper#function', { kind: 'function', label: 'helper', file: 'a/helper.py' })
    const b = gnode('b/helper.py::helper#function', { kind: 'function', label: 'helper', file: 'b/helper.py' })
    installNexgraph({ graph: { ask: vi.fn(async () => ({ seeds: [], nodes: [], edges: [], truncated: false, ambiguous: [a, b] })) } })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} onShowSubgraph={vi.fn()} />)
    await user.click(screen.getByRole('radio', { name: 'Hỏi graph' }))
    await user.type(screen.getByLabelText('Câu hỏi cho graph'), 'helper{Enter}')
    expect(await screen.findByText(/trùng với 2 node/)).toBeInTheDocument()
    expect(screen.queryByText('0 node, 0 cạnh liên quan')).toBeNull()
  })

  it('CH-10: lọc theo loại nút gửi kinds trong graph.search và xoá lọc bằng Tất cả', async () => {
    const { search, user } = setup()
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'auth')
    await tick(250)
    expect(search).toHaveBeenLastCalledWith('p1', 'auth', { limit: 30 })

    const fnChip = screen.getByRole('button', { name: 'Hàm' })
    const clsChip = screen.getByRole('button', { name: 'Lớp' })
    await user.click(fnChip)
    await user.click(clsChip)
    expect(fnChip).toHaveAttribute('aria-pressed', 'true')
    expect(clsChip).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('p1', 'auth', { limit: 30, kinds: ['function', 'class'] }))

    await user.click(screen.getByRole('button', { name: 'Tất cả' }))
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('p1', 'auth', { limit: 30 }))
  })

  it('CH-10: hỏi graph hỗ trợ mode DFS, depth, budget và mở thẳng bằng initialMode="ask"', async () => {
    const seed = gnode('lib/a.dart::login#function', { kind: 'function', label: 'login' })
    const ask = vi.fn(async () => ({ seeds: [seed], nodes: [seed], edges: [], truncated: true }))
    installNexgraph({ graph: { ask } })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<SearchPanel projectId="p1" initialMode="ask" modeRequest={1} onOpen={vi.fn()} onShowSubgraph={vi.fn()} />)

    await user.selectOptions(screen.getByLabelText('Chiến lược duyệt'), 'dfs')
    await user.selectOptions(screen.getByLabelText('Độ sâu'), '4')
    await user.selectOptions(screen.getByLabelText('Ngân sách token'), '4000')
    await user.type(screen.getByLabelText('Câu hỏi cho graph'), 'login flow{Enter}')

    expect(ask).toHaveBeenCalledWith('p1', 'login flow', { mode: 'dfs', depth: 4, budget: 4000 })
    expect(await screen.findByText('Đã cắt theo ngân sách 4.000 token')).toBeInTheDocument()
  })

  it('D01: bật Vì sao khớp gửi explain=true và hiển thị đóng góp RRF + trạng thái vector tắt', async () => {
    const search = vi.fn(async (_pid: string, _q: string, opts?: { explain?: boolean }) => [
      {
        ...hit('lib/a.dart::AuthService.login#method'),
        ...(opts?.explain ? {
          explain: {
            mode: 'keyword',
            ranks: { search: 1 },
            contributions: { search: 1 / 61 },
            reasons: ['search', 'exact_label'],
            compound_boost: 0.5,
            hub_degree: 3,
            hub_penalty: 0,
            tie_breaker: { rule: 'id_asc', id: 'lib/a.dart::AuthService.login#method' },
            vector_enabled: false
          }
        } : {})
      }
    ])
    const { user } = setup(search)
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'login')
    await tick(250)
    expect(search).toHaveBeenLastCalledWith('p1', 'login', { limit: 30 })

    await user.click(screen.getByRole('button', { name: 'Vì sao khớp' }))
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('p1', 'login', { limit: 30, explain: true }))
    const box = await screen.findByTestId('search-explain-box')
    expect(box).toHaveTextContent('search #1')
    expect(box).toHaveTextContent('Vector: tắt')
  })

  it('D03: Đối chiếu mã tách Graph CALLS, Text-only, Comment/Chuỗi không tăng caller và che giá trị config', async () => {
    const target = gnode('payments.py::pay#function', { kind: 'function', label: 'pay', file: 'payments.py', line_start: 1 })
    const caller = gnode('checkout.py::run#function', { kind: 'function', label: 'run', file: 'checkout.py', line_start: 4 })
    const neighbors = vi.fn(async () => ({
      nodes: [target, caller],
      edges: [{ id: 1, source: caller.id, target: target.id, type: 'CALLS', subtype: null, confidence: 'EXTRACTED' as const, confidence_score: 1, origin: 'ast', evidence: { file: 'checkout.py', line: 8, col: 4 } }],
      truncated: false
    }))
    const fileGrep = vi.fn(async () => ({
      matches: [
        { file: 'checkout.py', line: 8, text: 'pay(10)', enclosing: { name: 'run', kind: 'function' } },
        { file: 'checkout.py', line: 5, text: '# pay(comment)', enclosing: { name: 'run', kind: 'function' } },
        { file: 'checkout.py', line: 6, text: "msg = 'pay(str)'", enclosing: { name: 'run', kind: 'function' } },
        { file: 'legacy.py', line: 12, text: 'dynamic_pay(pay)', enclosing: { name: 'old_fn', kind: 'function' } },
        { file: 'config.yaml', line: 2, text: 'payment_handler: pay', enclosing: null },
        { file: 'config.yaml', line: 3, text: 'API_SECRET: pay_secret_999', enclosing: null }
      ],
      truncated: false,
      files_scanned: 3
    }))
    installNexgraph({
      graph: {
        search: vi.fn(async () => [{ node: target, score: 1 }]),
        callers: undefined as never,
        neighbors,
        fileGrep
      }
    })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} onOpenCode={vi.fn()} />)
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'pay')
    await tick(250)
    await user.click(await screen.findByRole('button', { name: 'Đối chiếu mã' }))

    const region = await screen.findByRole('region', { name: 'Đối chiếu văn bản và đồ thị' })
    expect(region).toHaveTextContent('Graph CALLS: 1')
    expect(region).toHaveTextContent('Text-only: 1')
    expect(region).toHaveTextContent('old_fn')
    expect(region).not.toHaveTextContent('[object Object]')
    expect(region).toHaveTextContent('Comment/Chuỗi: 2 (không tính caller)')
    expect(region).toHaveTextContent('Cấu hình (chỉ tên key): 1')
    expect(region).toHaveTextContent('payment_handler')
    expect(region).not.toHaveTextContent('pay_secret_999')
    expect(region).not.toHaveTextContent('API_SECRET')
  })

  it('D03 callers: hiển thị enclosing object từ grep(enclosing=True) không ra [object Object] và không fallback neighbors khi callers lỗi', async () => {
    const target = gnode('payments.py::pay#function', { kind: 'function', label: 'pay', file: 'payments.py', line_start: 1 })
    const neighbors = vi.fn(async () => ({ nodes: [target], edges: [], truncated: false }))
    const callers = vi.fn()
      .mockResolvedValueOnce({
        nodes: [target],
        edges: [],
        total: 0,
        truncated: false,
        cross_check: {
          target,
          graph_caller_count: 0,
          graph_calls: [],
          text_only: [{ file: 'legacy.py', line: 12, text: 'pay()', enclosing: { name: 'handlerObj', kind: 'function' } }],
          aliases: [],
          unresolved: [],
          comments: [],
          strings: [],
          config: [],
          non_caller_count: 0
        }
      })
      .mockRejectedValueOnce(new Error('callers endpoint failed'))

    installNexgraph({
      graph: {
        search: vi.fn(async () => [{ node: target, score: 1 }]),
        callers,
        neighbors
      }
    })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} onOpenCode={vi.fn()} />)
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'pay')
    await tick(250)

    await user.click(await screen.findByRole('button', { name: 'Đối chiếu mã' }))
    const region = await screen.findByRole('region', { name: 'Đối chiếu văn bản và đồ thị' })
    expect(region).toHaveTextContent('handlerObj')
    expect(region).not.toHaveTextContent('[object Object]')
    expect(neighbors).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Đối chiếu mã' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('callers endpoint failed')
    expect(neighbors).not.toHaveBeenCalled()
  })

  it('D04: Trình dựng mẫu AST tạo $ARG từ vùng chọn và hiển thị lỗi parse inline không xoá kết quả cũ', async () => {
    const astSearch = vi.fn()
      .mockResolvedValueOnce({
        matches: [{
          file: 'checkout.py', line: 8, column: 5, end_line: 8, end_column: 12, text: 'pay(10)',
          captures: { ARG: '10' },
          context_before: [{ line: 7, text: '# before' }],
          context_after: [{ line: 9, text: 'return True' }]
        }],
        truncated: false,
        lang: 'python',
        elapsed_s: 0.01
      })
      .mockRejectedValueOnce(new Error('Pattern ast-grep không hợp lệ'))
    installNexgraph({ graph: { astSearch } })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} onOpenCode={vi.fn()} />)

    await user.click(screen.getByRole('radio', { name: 'Mẫu AST' }))
    await user.type(screen.getByLabelText('Vùng chọn lời gọi'), 'pay(order.total)')
    await user.click(screen.getByRole('button', { name: 'Tạo mẫu ($ARG)' }))
    expect(screen.getByLabelText('Mẫu AST')).toHaveValue('pay($ARG)')

    await user.click(screen.getByRole('button', { name: 'Tìm theo mẫu AST' }))
    expect(await screen.findByText('pay(10)')).toBeInTheDocument()
    expect(screen.getByText('$ARG=10')).toBeInTheDocument()
    const loc = document.querySelector('.ast-loc') as HTMLElement | null
    const pos = document.querySelector('.ast-loc-pos') as HTMLElement | null
    expect(loc).not.toBeNull()
    expect(loc?.classList.contains('mono')).toBe(false)
    expect(loc?.style.display).toBe('flex')
    expect(pos?.textContent).toBe(':8:5')
    expect(pos?.style.flexShrink).toBe('0')

    // Nhập mẫu lỗi -> hiện lỗi inline nhưng kết quả hợp lệ trước đó vẫn còn nguyên.
    const patInput = screen.getByLabelText('Mẫu AST')
    await user.clear(patInput)
    await user.type(patInput, 'pay(((')
    await user.click(screen.getByRole('button', { name: 'Tìm theo mẫu AST' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Pattern ast-grep không hợp lệ')
    expect(screen.getByText('pay(10)')).toBeInTheDocument()
  })

  it('Wave 2B: Alt+M / Ctrl+Alt+M đổi vòng keyword → semantic → hybrid và Alt+[ / Alt+] chuyển trang lát cắt', async () => {
    const explore = vi.fn()
      .mockResolvedValueOnce({
        items: [hit('lib/a.dart::Page1#method')],
        next_cursor: 'cur-2',
        has_more: true,
        skipped_count: 0
      })
      .mockResolvedValueOnce({
        items: [hit('lib/a.dart::Page2#method')],
        next_cursor: null,
        has_more: false,
        skipped_count: 0
      })
    installNexgraph({
      graph: { search: vi.fn(async () => [hit('lib/a.dart::Auth#method')]) },
      semanticSearch: {
        status: vi.fn(async () => ({ available: true, model: 'test', download: null, index: { state: 'ready', count: 10, revision: '1', index_fingerprint: 'fp1' } })),
        onChanged: () => () => {},
        explore
      } as never
    })
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} />)
    const input = screen.getByLabelText('Tìm trong đồ thị')
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Ngữ nghĩa' })).toBeEnabled())

    // Windows: Alt+M đổi vòng keyword -> semantic -> hybrid -> keyword
    setPlatformOverrideForTest(false)
    fireEvent.keyDown(input, { key: 'm', code: 'KeyM', altKey: true })
    expect(screen.getByRole('radio', { name: 'Ngữ nghĩa' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.keyDown(input, { key: 'm', code: 'KeyM', altKey: true })
    expect(screen.getByRole('radio', { name: 'Kết hợp' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.keyDown(input, { key: 'm', code: 'KeyM', altKey: true })
    expect(screen.getByRole('radio', { name: 'Từ khoá' })).toHaveAttribute('aria-checked', 'true')

    // macOS: Ctrl+Alt+M đổi vòng chế độ
    setPlatformOverrideForTest(true)
    fireEvent.keyDown(input, { key: 'µ', code: 'KeyM', ctrlKey: true, altKey: true })
    expect(screen.getByRole('radio', { name: 'Ngữ nghĩa' })).toHaveAttribute('aria-checked', 'true')

    // Khoá lát cắt và chuyển trang bằng Alt+] / Alt+[
    setPlatformOverrideForTest(false)
    fireEvent.change(input, { target: { value: 'auth' } })
    fireEvent.click(screen.getByRole('button', { name: /Khoá lát cắt/ }))
    expect(await screen.findByText('Page1')).toBeInTheDocument()

    fireEvent.keyDown(input, { key: ']', code: 'BracketRight', altKey: true })
    expect(await screen.findByText('Page2')).toBeInTheDocument()

    fireEvent.keyDown(input, { key: '[', code: 'BracketLeft', altKey: true })
    expect(await screen.findByText('Page1')).toBeInTheDocument()
  })
})
