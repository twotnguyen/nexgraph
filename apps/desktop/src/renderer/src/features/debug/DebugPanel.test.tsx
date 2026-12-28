// @vitest-environment jsdom

import type { DebugEvent } from '@nexgraph/contracts/api'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DebugPanel } from './DebugPanel'
import { setDebugProject, toggleBreakpoint, useDebugLayout } from './debugState'


// Bảng chỉ đăng ký sự kiện một lần; dùng chung handler để test thứ hai vẫn phát được sự kiện.
let emit: (event: DebugEvent) => void = () => {}
const onEvent = (handler: (event: DebugEvent) => void) => { emit = handler; return () => {} }
afterEach(() => vi.unstubAllGlobals())

it('bật tắt điểm dừng, tính watch và console theo frame đang dừng', async () => {

  const evaluate = vi.fn(async (expression: string) => ({ result: expression === 'items' ? '[1, 2, 3]' : '10', variablesReference: 0 }))
  const api = {
    adapterStatus: async () => ({ node: true, python: true }),
    configs: async () => [],
    onEvent,
    start: async () => {},
    setBreakpoints: vi.fn(async () => {}),
    stackTrace: async () => [{ id: 7, name: 'main', file: 'a.py', line: 4, column: 1 }],
    scopes: async () => [],
    evaluate
  }
  vi.stubGlobal('nexgraph', { debug: api })
  setDebugProject('panel-test')
  toggleBreakpoint('a.py', 4)
  const open = vi.fn()
  render(<DebugPanel projectId="panel-test" target="a.py" onOpenFile={open} />)
  fireEvent.click(screen.getByRole('button', { name: 'a.py:4' }))
  expect(open).toHaveBeenCalledWith('a.py', 4)
  fireEvent.click(screen.getByRole('checkbox', { name: 'Bật điểm dừng a.py:4' }))
  expect(screen.getByRole('checkbox', { name: 'Bật điểm dừng a.py:4' })).not.toBeChecked()
  fireEvent.change(screen.getByRole('textbox', { name: 'Thêm biểu thức theo dõi' }), { target: { value: 'total * 10' } })
  fireEvent.click(screen.getByRole('button', { name: 'Thêm biểu thức theo dõi' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Bắt đầu gỡ lỗi' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu gỡ lỗi' }))
  act(() => emit({ type: 'state', state: 'stopped', threadId: 1 }))
  await waitFor(() => expect(screen.getByText('total * 10')).toBeInTheDocument())
  await waitFor(() => expect(evaluate).toHaveBeenCalledWith('total * 10', 7, 'watch'))
  const consoleInput = screen.getByRole('textbox', { name: 'Tính biểu thức' })
  fireEvent.change(consoleInput, { target: { value: 'items' } })
  const form = consoleInput.closest('form')
  expect(form).not.toBeNull()
  if (form) fireEvent.submit(form)
  await waitFor(() => expect(screen.getByText(/\[1, 2, 3\]/)).toBeInTheDocument())
  fireEvent.keyDown(consoleInput, { key: 'ArrowUp' })
  expect(consoleInput).toHaveValue('items')
  act(() => emit({ type: 'state', state: 'terminated' }))
})

it('hiện module và nguồn đã tải, đồng thời báo lỗi khi danh sách rỗng', async () => {
  vi.stubGlobal('nexgraph', { debug: {
    adapterStatus: async () => ({ node: true, python: true }),
    configs: async () => [],
    onEvent,
    modules: async () => [{ id: 1, name: 'app-module', path: '/proj/app.js', version: '1.0' }],
    loadedSources: async () => [{ path: '/proj/main.js' }]
  } })
  setDebugProject('inventory-test')
  render(<DebugPanel projectId="inventory-test" target="app.js" onOpenFile={() => {}} />)
  act(() => emit({ type: 'state', state: 'stopped', threadId: 1 }))
  await waitFor(() => expect(screen.getByText(/app-module · 1\.0/)).toBeInTheDocument())
  await waitFor(() => expect(screen.getByText('/proj/main.js')).toBeInTheDocument())
  act(() => emit({ type: 'notice', target: 'loadedSources', text: 'Không lấy được nguồn đã tải: lỗi' }))
  await waitFor(() => expect(screen.getByText('Không lấy được nguồn đã tải: lỗi')).toBeInTheDocument())
  expect(screen.queryByText('/proj/main.js')).not.toBeInTheDocument()
  act(() => emit({ type: 'notice', target: 'modules', code: 'debug.modules_failed', detail: 'boom' }))
  await waitFor(() => expect(screen.getByText('Không lấy được modules: boom')).toBeInTheDocument())
  act(() => emit({ type: 'state', state: 'terminated' }))
})

it('giữ trạng thái thu gọn của section theo từng adapter/kind', () => {
  localStorage.removeItem('nexgraph.debug.layout.node')
  localStorage.removeItem('nexgraph.debug.layout.python')
  vi.stubGlobal('nexgraph', { debug: {
    adapterStatus: async () => ({ node: true, python: true }),
    configs: async () => [],
    onEvent,
    modules: async () => [],
    loadedSources: async () => []
  } })
  setDebugProject('layout-test')
  const view = render(<DebugPanel projectId="layout-test" target="a.js" onOpenFile={() => {}} />)
  expect(view.container.querySelector('.dbg-output')).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Thu gọn Bảng điều khiển gỡ lỗi' }))
  expect(view.container.querySelector('.dbg-output')).toBeNull()
  expect(localStorage.getItem('nexgraph.debug.layout.node')).toBe(JSON.stringify({ collapsed: { console: true }, heights: {} }))

  view.rerender(<DebugPanel projectId="layout-test" target="a.py" onOpenFile={() => {}} />)
  expect(view.container.querySelector('.dbg-output')).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Thu gọn Nguồn đã tải' }))
  expect(localStorage.getItem('nexgraph.debug.layout.python')).toBe(JSON.stringify({ collapsed: { sources: true }, heights: {} }))

  view.rerender(<DebugPanel projectId="layout-test" target="a.js" onOpenFile={() => {}} />)
  expect(view.container.querySelector('.dbg-output')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Mở rộng Bảng điều khiển gỡ lỗi' }))
  expect(view.container.querySelector('.dbg-output')).not.toBeNull()
  expect(localStorage.getItem('nexgraph.debug.layout.node')).toBe(JSON.stringify({ collapsed: {}, heights: {} }))
  expect(localStorage.getItem('nexgraph.debug.layout.python')).toBe(JSON.stringify({ collapsed: { sources: true }, heights: {} }))
  act(() => emit({ type: 'state', state: 'terminated' }))
})

it('lưu layout dạng {collapsed, heights} và đọc được state boolean cũ', () => {
  localStorage.removeItem('nexgraph.debug.layout.node')
  const view = renderHook(() => useDebugLayout('node'))
  act(() => view.result.current.toggle('console'))
  expect(JSON.parse(localStorage.getItem('nexgraph.debug.layout.node') ?? 'null')).toEqual({ collapsed: { console: true }, heights: {} })
  act(() => view.result.current.setHeight('console', 184))
  expect(JSON.parse(localStorage.getItem('nexgraph.debug.layout.node') ?? 'null')).toEqual({ collapsed: { console: true }, heights: { console: 184 } })
  expect(view.result.current.collapsed.console).toBe(true)
  expect(view.result.current.heights.console).toBe(184)

  localStorage.setItem('nexgraph.debug.layout.node', JSON.stringify({ stack: true, variables: false }))
  view.rerender()
  expect(view.result.current.collapsed).toEqual({ stack: true })
  expect(view.result.current.heights).toEqual({})

  localStorage.setItem('nexgraph.debug.layout.node', JSON.stringify({ collapsed: { sources: true }, heights: { sources: 208 } }))
  view.unmount()
  const reloaded = renderHook(() => useDebugLayout('node'))
  expect(reloaded.result.current.collapsed).toEqual({ sources: true })
  expect(reloaded.result.current.heights.sources).toBe(208)
})

it('resize section console bằng phím và lưu chiều cao theo kind', () => {
  localStorage.removeItem('nexgraph.debug.layout.node')
  vi.stubGlobal('nexgraph', { debug: {
    adapterStatus: async () => ({ node: true, python: true }),
    configs: async () => [],
    onEvent,
    modules: async () => [],
    loadedSources: async () => []
  } })
  setDebugProject('resize-test')
  render(<DebugPanel projectId="resize-test" target="a.js" onOpenFile={() => {}} />)
  const separator = screen.getByRole('separator', { name: 'Chiều cao Bảng điều khiển gỡ lỗi' })
  separator.focus()
  fireEvent.keyDown(separator, { key: 'ArrowUp' })
  expect(separator).toHaveAttribute('aria-valuenow', '184')
  expect(JSON.parse(localStorage.getItem('nexgraph.debug.layout.node') ?? 'null')).toEqual({ collapsed: {}, heights: { console: 184 } })
  expect(document.activeElement).toBe(separator)
  // GUI-05 & GUI-08: nhãn tiếng Việt và lớp .dbg-host giữ độ rộng tối thiểu cho ô Địa chỉ.
  expect(screen.getByRole('textbox', { name: 'Địa chỉ' })).toHaveClass('dbg-host')
  expect(screen.getByRole('heading', { name: 'Mô-đun' })).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Gắn vào tiến trình' })).toBeInTheDocument()
  act(() => emit({ type: 'state', state: 'terminated' }))
})

it('F06: điều tra traceback 4 bước, hiện badge Cắt cụt tại dòng phân cách và hỏi chọn khi 2 file trùng basename', async () => {
  vi.stubGlobal('nexgraph', { debug: {
    adapterStatus: async () => ({ node: true, python: true }),
    configs: async () => [],
    onEvent,
    modules: async () => [],
    loadedSources: async () => []
  } })
  setDebugProject('traceback-test')
  const openFile = vi.fn()
  const openFlow = vi.fn()
  const pinHypothesis = vi.fn(async () => {})
  const investigate = vi.fn(async (_pid: string, opts: { rawTraceback: string; selectedCandidates?: Record<number, string> }) => ({
    raw_truncated: false,
    separator_truncated: true,
    stale: false,
    revision: 'rev-abc',
    frames: [
      {
        index: 0,
        raw_line: 'at handle (handler.ts:42:5)',
        function_name: 'handle',
        file_raw: 'handler.ts',
        rel_path: null,
        line: 42,
        col: 5,
        in_project: true,
        ambiguous_basename: true,
        candidates: [
          { file: 'src/orders/handler.ts', line: 42, node_id: 'orders:handle', symbol_label: 'orders.handle', match_confidence: 'basename_ambiguous' as const },
          { file: 'src/users/handler.ts', line: 42, node_id: 'users:handle', symbol_label: 'users.handle', match_confidence: 'basename_ambiguous' as const }
        ],
        selected_candidate: opts.selectedCandidates?.[0]
          ? { file: opts.selectedCandidates[0], line: 42, node_id: 'users:handle', symbol_label: 'users.handle', match_confidence: 'exact' as const }
          : null,
        node_id: null,
        flow_ids: [7],
        stale: false
      },
      {
        index: 1,
        raw_line: 'at node:internal/process/task_queues:95:5',
        function_name: 'processTicksAndRejections',
        file_raw: '/usr/lib/node/internal.js',
        rel_path: null,
        line: 95,
        col: 5,
        in_project: false,
        ambiguous_basename: false,
        candidates: [],
        selected_candidate: null,
        node_id: null,
        flow_ids: [],
        stale: false
      }
    ],
    linked_flows: [7],
    linked_diagnostics: [
      {
        id: 'd1',
        file: 'src/users/handler.ts',
        range: { start_line: 42, start_col: 1, end_line: 42, end_col: 20 },
        severity: 'error' as const,
        rule_id: 'TS2345',
        message: 'Type mismatch',
        origins: ['lsp' as const],
        source_evidences: [],
        stale: false,
        working_tree_status: 'current' as const
      }
    ],
    suggested_checks: ['Kiểm tra null guard trước khi gọi handle()']
  }))

  render(
    <DebugPanel
      projectId="traceback-test"
      target="src/users/handler.ts"
      onOpenFile={openFile}
      onOpenFlow={openFlow}
      tracebackApi={{ investigate, pinHypothesis }}
    />
  )

  const tbToggle = screen.getByRole('button', { name: 'Điều tra Traceback' })
  expect(tbToggle).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(tbToggle)

  fireEvent.change(screen.getByRole('textbox', { name: 'Nội dung traceback' }), {
    target: { value: 'Error: boom\n--- cut ---\n  at handle (handler.ts:42:5)' }
  })
  fireEvent.click(screen.getByRole('button', { name: 'Phân tích traceback' }))

  await waitFor(() => expect(screen.getByText('Cắt cụt tại dòng phân cách')).toBeInTheDocument())
  expect(screen.getByText('[Ngoài dự án]')).toBeInTheDocument()
  // Frame trùng basename không được đoán bừa — chưa có nút Mở mã trước khi người dùng chọn
  expect(screen.queryByRole('button', { name: 'Mở mã' })).toBeNull()
  expect(screen.getByText(/Trùng tên tệp — vui lòng chọn đúng tệp/)).toBeInTheDocument()

  // Chọn src/users/handler.ts
  fireEvent.click(screen.getByRole('radio', { name: /src\/users\/handler\.ts:42/ }))
  await waitFor(() => expect(investigate).toHaveBeenLastCalledWith('traceback-test', {
    rawTraceback: 'Error: boom\n--- cut ---\n  at handle (handler.ts:42:5)',
    selectedCandidates: { 0: 'src/users/handler.ts' }
  }))

  const openCodeBtn = screen.getByRole('button', { name: 'Mở mã' })
  fireEvent.click(openCodeBtn)
  expect(openFile).toHaveBeenCalledWith('src/users/handler.ts', 42)

  // Bước 3: nhảy tới luồng liên quan
  fireEvent.click(screen.getByRole('button', { name: 'Luồng #7' }))
  expect(openFlow).toHaveBeenCalledWith(7)

  // Bước 4: kiểm tra gợi ý & ghim giả thuyết
  expect(screen.getByText('Kiểm tra null guard trước khi gọi handle()')).toBeInTheDocument()
  fireEvent.change(screen.getByRole('textbox', { name: 'Giả thuyết điều tra' }), {
    target: { value: 'Thiếu kiểm tra user trước khi xử lý' }
  })
  fireEvent.click(screen.getByRole('button', { name: 'Ghim giả thuyết' }))
  await waitFor(() => expect(pinHypothesis).toHaveBeenCalled())
  expect(screen.getByText(/Đã ghim giả thuyết: Thiếu kiểm tra user trước khi xử lý/)).toBeInTheDocument()
})

it('F05: hiển thị bảng diff tĩnh vs vết chạy và bảng adapter tách bạch unrecognized vs truncated trong DebugPanel', async () => {
  vi.stubGlobal('nexgraph', { debug: {
    adapterStatus: async () => ({ node: true, python: true }),
    configs: async () => [],
    onEvent,
    modules: async () => [],
    loadedSources: async () => []
  } })
  setDebugProject('diff-test')
  const runtimeDiff = vi.fn(async () => ({
    run_ids: ['R1'],
    graph_revision: 'rev-xyz',
    counts: {
      matched: 0,
      runtime_only: 1,
      static_unobserved: 0,
      stale_revision: 0,
      coverage_only: 0
    },
    items: [
      {
        source_node_id: 'fn:hot',
        target_node_id: 'fn:worker',
        file: 'src/hot.ts',
        line: 15,
        status: 'runtime_only' as const,
        signal_type: 'cpu_sample' as const,
        unit: 'samples',
        observed_value: 45,
        run_ids: ['R1']
      }
    ],
    adapters: [
      {
        format: 'otlp' as const,
        supported: false,
        signal_type: 'span' as const,
        has_call_stack: true,
        unit: 'spans',
        error_kind: 'unrecognized' as const,
        note: 'Thiếu resourceSpans'
      },
      {
        format: 'cpu_profile' as const,
        supported: true,
        signal_type: 'cpu_sample' as const,
        has_call_stack: true,
        unit: 'samples',
        error_kind: 'truncated' as const,
        note: 'Tệp profile bị cắt giữa chừng'
      }
    ]
  }))

  render(
    <DebugPanel
      projectId="diff-test"
      target="src/hot.ts"
      onOpenFile={() => {}}
      runtimeTraceApi={{ runtimeDiff }}
    />
  )

  const diffToggle = screen.getByRole('button', { name: 'So sánh vết chạy & Adapter' })
  expect(diffToggle).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(diffToggle)

  await waitFor(() => expect(screen.getByText(/45 samples \(mẫu CPU, không phải lượt gọi\)/)).toBeInTheDocument())
  expect(screen.getByText('Không nhận dạng được (unrecognized)')).toBeInTheDocument()
  expect(screen.getByText('Bị cắt cụt (truncated)')).toBeInTheDocument()
  expect(runtimeDiff).toHaveBeenCalledTimes(1)

  fireEvent.click(screen.getByRole('button', { name: 'Đối chiếu lại' }))
  await waitFor(() => expect(runtimeDiff).toHaveBeenCalledTimes(2))
})

it('nối đúng window.nexgraph.debug.tracebackInvestigate mặc định của preload và giữ flex-shrink: 0 cho các mục thu gọn', async () => {
  const tracebackInvestigate = vi.fn(async () => ({
    raw_truncated: false,
    separator_truncated: false,
    stale: false,
    revision: 'rev-1',
    frames: [
      {
        index: 0,
        raw_line: 'at run (src/app.ts:10:2)',
        function_name: 'run',
        file_raw: 'src/app.ts',
        rel_path: 'src/app.ts',
        line: 10,
        col: 2,
        in_project: true,
        ambiguous_basename: false,
        candidates: [],
        selected_candidate: null,
        node_id: 'fn:run',
        flow_ids: [],
        stale: false
      }
    ],
    linked_flows: [],
    linked_diagnostics: [],
    suggested_checks: ['Kiểm tra đầu vào hàm run()']
  }))

  vi.stubGlobal('nexgraph', {
    debug: {
      adapterStatus: async () => ({ node: true, python: true }),
      configs: async () => [],
      onEvent,
      modules: async () => [],
      loadedSources: async () => [],
      tracebackInvestigate
    }
  })

  setDebugProject('preload-traceback-test')
  const { container } = render(<DebugPanel projectId="preload-traceback-test" target="src/app.ts" onOpenFile={() => {}} />)

  // Kiểm tra B.3: các mục trực tiếp trong .debug-panel đều không bị nén âm / chồng chữ.
  const debugPanelEl = container.querySelector('.debug-panel') as HTMLElement
  expect(debugPanelEl).not.toBeNull()
  for (const child of Array.from(debugPanelEl.children)) {
    expect((child as HTMLElement).style.flexShrink).toBe('0')
  }

  fireEvent.click(screen.getByRole('button', { name: 'Điều tra Traceback' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Nội dung traceback' }), {
    target: { value: 'Error: x\n  at run (src/app.ts:10:2)' }
  })
  fireEvent.click(screen.getByRole('button', { name: 'Phân tích traceback' }))

  await waitFor(() => expect(tracebackInvestigate).toHaveBeenCalledWith('preload-traceback-test', {
    rawTraceback: 'Error: x\n  at run (src/app.ts:10:2)'
  }))
  expect(screen.getByText('Kiểm tra đầu vào hàm run()')).toBeInTheDocument()
})

it('G044: chọn biến chia sẻ @debug.snapshot, gửi 0 evaluate cho Nex và vô hiệu sau continue', async () => {
  const evaluate = vi.fn(async () => ({ result: 'nope', variablesReference: 0 }))
  const step = vi.fn(async () => {})
  const onSendDebugSnapshot = vi.fn()
  const onAskNex = vi.fn()

  vi.stubGlobal('nexgraph', {
    debug: {
      adapterStatus: async () => ({ node: true, python: true }),
      configs: async () => [],
      onEvent,
      modules: async () => [],
      loadedSources: async () => [],
      stackTrace: async () => [
        { id: 10, name: 'processItem', file: 'src/worker.py', line: 18, column: 1 }
      ],
      scopes: async () => [
        { name: 'Locals', variablesReference: 501, expensive: false }
      ],
      variables: async () => [
        { name: 'count', value: '5', type: 'int', variablesReference: 0 },
        { name: 'secretToken', value: 'tok-abc-123456', type: 'str', variablesReference: 0 }
      ],
      step,
      evaluate
    }
  })

  setDebugProject('g044-snapshot-panel')
  render(
    <DebugPanel
      projectId="g044-snapshot-panel"
      target="src/worker.py"
      onOpenFile={() => {}}
      onAskNex={onAskNex}
      onSendDebugSnapshot={onSendDebugSnapshot}
    />
  )

  const sendBtn = screen.getByRole('button', { name: 'Gửi snapshot cho Nex (@debug.snapshot)' })
  expect(sendBtn).toBeDisabled()

  act(() => emit({ type: 'state', state: 'stopped', threadId: 1 }))
  await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Chọn biến count cho snapshot' })).toBeInTheDocument())

  // Biến nhạy cảm được che sẵn ở giao diện, nhưng không tự đưa vào snapshot
  expect(screen.getByText('[REDACTED]')).toBeInTheDocument()
  expect(sendBtn).toBeDisabled()

  // Chọn duy nhất count
  fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn biến count cho snapshot' }))
  expect(sendBtn).toBeEnabled()
  fireEvent.click(sendBtn)

  await waitFor(() => expect(onSendDebugSnapshot).toHaveBeenCalledTimes(1))
  const [payload, prompt] = onSendDebugSnapshot.mock.calls[0]
  expect(payload).toMatchObject({
    mention: '@debug.snapshot',
    readOnly: true,
    evaluate_invoked: 0,
    shared_names: ['count'],
    invalidated: false
  })
  expect(payload.variables).toHaveLength(1)
  expect(payload.variables[0].name).toBe('count')
  expect(prompt).toContain('@debug.snapshot')
  expect(prompt).toContain('count')
  expect(prompt).not.toContain('secretToken')
  expect(onAskNex).toHaveBeenCalledWith(prompt, expect.objectContaining({ mode: 'ask', snapshot: payload }))
  expect(evaluate).not.toHaveBeenCalled()

  // Continue -> xoá sạch preview, biến và khoá nút gửi
  fireEvent.click(screen.getByRole('button', { name: 'Chạy tiếp' }))
  expect(step).toHaveBeenCalledWith('continue', 1)
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Chọn biến count cho snapshot' })).toBeNull())
  expect(sendBtn).toBeDisabled()
  expect(screen.getByText('Chỉ gửi @debug.snapshot khi đang dừng tại một frame.')).toBeInTheDocument()
  act(() => emit({ type: 'state', state: 'terminated' }))
})

it('G044: console tự làm mới khi có output, toolbar wrap khi dock hẹp và không nuốt lỗi adapter/biến con', async () => {
  const variables = vi.fn(async (ref: number) => {
    if (ref === 601) return [{ name: 'nested', value: '{...}', type: 'dict', variablesReference: 602 }]
    throw new Error('Không đọc được biến con từ adapter')
  })
  const installAdapter = vi.fn(async () => {})
  const adapterStatus = vi.fn(async () => ({ node: false, python: false }))

  vi.stubGlobal('nexgraph', {
    debug: {
      adapterStatus,
      installAdapter,
      configs: async () => [],
      onEvent,
      modules: async () => [],
      loadedSources: async () => [],
      stackTrace: async () => [{ id: 1, name: 'main', file: 'app.py', line: 5, column: 1 }],
      scopes: async () => [{ name: 'Locals', variablesReference: 601, expensive: false }],
      variables
    }
  })

  setDebugProject('g044-ux-errors')
  const { container } = render(<DebugPanel projectId="g044-ux-errors" target="app.py" onOpenFile={() => {}} />)

  // Toolbar tự wrap khi dock hẹp
  const toolbar = screen.getByRole('toolbar', { name: 'Điều khiển gỡ lỗi' })
  expect(toolbar.style.flexWrap).toBe('wrap')

  // Tách bước tải và bước giải nén/xác minh adapter: nếu adapterStatus vẫn false sau tải -> báo alert rõ ràng
  const downloadBtns = await screen.findAllByRole('button', { name: 'Tải về' })
  fireEvent.click(downloadBtns[0])
  await waitFor(() => expect(installAdapter).toHaveBeenCalledWith('python'))
  expect(await screen.findByRole('alert')).toHaveTextContent('giải nén hoặc xác minh chưa hoàn tất')

  // Output mới làm mới console ngay lập tức
  act(() => emit({ type: 'output', category: 'stdout', text: 'dòng log 1\n' }))
  const consoleEl = container.querySelector('.dbg-output') as HTMLPreElement
  expect(consoleEl.textContent).toContain('dòng log 1')
  act(() => emit({ type: 'output', category: 'stdout', text: 'dòng log 2\n' }))
  expect(consoleEl.textContent).toContain('dòng log 2')

  // Mở biến con bị lỗi -> hiển thị role="alert", không nuốt lỗi
  act(() => emit({ type: 'state', state: 'stopped', threadId: 1 }))
  const nestedBtn = await screen.findByRole('button', { name: /nested/ })
  fireEvent.click(nestedBtn)
  await waitFor(() => expect(screen.getByText(/Không đọc được biến con từ adapter/)).toBeInTheDocument())
  act(() => emit({ type: 'state', state: 'terminated' }))
})

it('Wave 2B: đồng bộ debugStatus, nối focus_console/send_snapshot/open_traceback/add_watch và shortcutHint', async () => {
  const { getActiveContext, runCommand, setBinding } = await import('../../shared/lib/commands')
  const { setActiveEditor } = await import('../editor/activeEditor')
  vi.stubGlobal('nexgraph', {
    debug: {
      adapterStatus: async () => ({ node: true, python: true }),
      configs: async () => [],
      onEvent,
      modules: async () => [],
      loadedSources: async () => [],
      stackTrace: async () => [{ id: 11, name: 'run', file: 'app.js', line: 3, column: 1 }],
      scopes: async () => [{ name: 'Locals', variablesReference: 701, expensive: false }],
      variables: async () => [{ name: 'userId', value: '42', type: 'number', variablesReference: 0 }],
      evaluate: async () => ({ result: '42', variablesReference: 0 })
    }
  })
  setDebugProject('w2b-debug-test')
  const onSendDebugSnapshot = vi.fn()
  render(<DebugPanel projectId="w2b-debug-test" target="app.js" onOpenFile={() => {}} onSendDebugSnapshot={onSendDebugSnapshot} />)

  expect(getActiveContext().debugStatus).toBe('idle')
  // debug.send_snapshot chỉ bật khi phiên gỡ lỗi đang tạm dừng (stopped)
  expect(runCommand('debug.send_snapshot')).toBe(false)
  act(() => emit({ type: 'state', state: 'stopped', threadId: 1 }))
  await waitFor(() => expect(getActiveContext().debugStatus).toBe('stopped'))
  expect(await screen.findByText('userId')).toBeInTheDocument()

  // debug.focus_console và custom event focus vào ô eval Debug Console
  const evalInput = screen.getByRole('textbox', { name: 'Tính biểu thức' })
  act(() => { expect(runCommand('debug.focus_console')).toBe(true) })
  await waitFor(() => expect(document.activeElement).toBe(evalInput))

  // debug.open_traceback mở khu vực Traceback
  const tbToggle = screen.getByRole('button', { name: 'Điều tra Traceback' })
  expect(tbToggle).toHaveAttribute('aria-expanded', 'false')
  act(() => { window.dispatchEvent(new CustomEvent('nexgraph:debug-open-traceback')) })
  expect(tbToggle).toHaveAttribute('aria-expanded', 'true')

  // debug.send_snapshot gửi snapshot sau khi chọn biến
  fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn biến userId cho snapshot' }))
  act(() => { expect(runCommand('debug.send_snapshot')).toBe(true) })
  await waitFor(() => expect(onSendDebugSnapshot).toHaveBeenCalledTimes(1))

  // debug.add_watch lấy vùng chọn editor hiện tại thêm vào Watch
  setActiveEditor({
    file: 'app.js',
    handle: {
      getValue: () => 'order.total',
      getSelection: () => ({ text: 'order.total', start: 1, end: 1 }),
      setValue: () => {},
      onChange: () => {},
      revealLines: () => {},
      setReadOnly: () => {},
      dispose: () => {}
    },
    text: () => 'order.total'
  })
  act(() => { expect(runCommand('debug.add_watch')).toBe(true) })
  await waitFor(() => expect(screen.getByText('order.total')).toBeInTheDocument())

  // shortcutHint ẩn ngoặc khi gỡ phím tắt
  act(() => setBinding('debug.step_over', ''))
  expect(screen.getByRole('button', { name: 'Bước qua' }).title).toBe('Bước qua')

  setBinding('debug.step_over', null)
  setActiveEditor(null)
  act(() => emit({ type: 'state', state: 'terminated' }))
  await waitFor(() => expect(getActiveContext().debugStatus).toBe('idle'))
})
