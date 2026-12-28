// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { FlowDetail, FlowList, GraphNode } from '@nexgraph/contracts/graph-types'
import { installNexgraph } from '../../test-utils'
import type { FlowReturnAnchor } from './FlowStepPanel'
import { FlowsView } from './FlowsView'

vi.mock('../graph/GraphCanvas', () => ({
  GraphCanvas: ({
    overlay,
    highlights
  }: {
    overlay?: { nodes: GraphNode[]; edges: Array<{ confidence?: string | null; origin?: string | null }> }
    highlights?: Record<string, string>
  }) => (
    <div
      data-testid="canvas"
      data-nodes={overlay?.nodes.length ?? 0}
      data-first-edge-confidence={String(overlay?.edges?.[0]?.confidence ?? 'null')}
      data-first-edge-origin={String(overlay?.edges?.[0]?.origin ?? 'null')}
      data-current={Object.entries(highlights ?? {}).find(([, v]) => v === 'current')?.[0]}
    />
  )
}))

const node = (id: string, label = id): GraphNode => ({
  id,
  kind: 'function',
  label,
  qualified_name: label,
  language: 'python',
  file: 'app.py',
  line_start: 1,
  line_end: 10,
  is_test: false,
  origin: 'ast',
  signature: null,
  community: null
})

const list: FlowList = {
  flows: [
    {
      id: 7,
      name: 'login',
      kind: 'route',
      detail: 'app.post("/auth/login")',
      entry: node('app.py::login#function', 'login'),
      steps: 3,
      files: 2,
      depth: 2,
      criticality: 0.8,
      truncated: false
    }
  ],
  total: 1,
  truncated: false
}

const detail: FlowDetail = {
  flow: list.flows[0],
  steps: [
    { order: 0, depth: 0, node: node('app.py::login#function', 'login'), caller: null, line: null },
    {
      order: 1,
      depth: 1,
      node: { ...node('service.py::login_user#function', 'login_user'), file: 'service.py', line_start: 4, line_end: 7 },
      caller: 'app.py::login#function',
      line: 9
    },
    {
      order: 2,
      depth: 2,
      node: { ...node('repo.py::find_user#function', 'find_user'), file: 'repo.py', line_start: 2, line_end: 4 },
      caller: 'service.py::login_user#function',
      line: 5
    }
  ]
}

const slice = { file: 'service.py', start: 2, end: 10, text: 'def login_user(): pass', language: 'python', stale: false }

describe('FlowsView', () => {
  it('tự chọn luồng đầu tiên khi mở, vẽ đúng bước và tô bước hiện tại', async () => {
    const onOpenCode = vi.fn()
    const onSelectedFlowChange = vi.fn()
    const { api } = installNexgraph({
      graph: {
        flows: vi.fn(async () => list),
        flow: vi.fn(async () => detail),
        code: vi.fn(async () => slice)
      }
    })
    render(<FlowsView projectId="p1" onOpenCode={onOpenCode} onOpenNode={() => {}} onSelectedFlowChange={onSelectedFlowChange} />)

    await waitFor(() => expect(api.graph.flow).toHaveBeenCalledWith('p1', 7, {
      view: 'bfs',
      include_boundaries: true,
      include_guards: true,
      include_effects: true
    }))

    const canvas = await screen.findByTestId('canvas')
    expect(canvas.dataset.nodes).toBe('3')
    expect(canvas.dataset.current).toBe('app.py::login#function')
    await waitFor(() => expect(onSelectedFlowChange).toHaveBeenLastCalledWith(7))

    await userEvent.click(screen.getByRole('button', { name: 'Sau' }))
    expect(screen.getByTestId('canvas').dataset.current).toBe('service.py::login_user#function')
    expect(screen.getByText(/được gọi từ login, dòng 9/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Mở dòng gọi' }))
    expect(onOpenCode).toHaveBeenLastCalledWith('app.py', 9, undefined, 1)

    await userEvent.click(screen.getByRole('button', { name: 'Mở định nghĩa' }))
    expect(onOpenCode).toHaveBeenLastCalledWith('service.py', 4, 7)
  })

  it('giữ thông báo trống khi dự án chưa có luồng nào', async () => {
    installNexgraph({
      graph: {
        flows: vi.fn(async () => ({ flows: [], total: 0, truncated: false }))
      }
    })
    render(<FlowsView projectId="p1" onOpenCode={() => {}} onOpenNode={() => {}} />)
    expect(await screen.findByText('Chọn một luồng ở danh sách bên trái.')).toBeInTheDocument()
  })

  it('đổi initialFlowId khi đã mount thì tải luồng mới', async () => {
    const flows: FlowList = {
      ...list,
      flows: [
        list.flows[0],
        { ...list.flows[0], id: 8, name: 'logout' }
      ],
      total: 2
    }
    const flow = vi.fn(async (_projectId: string, id: number) => ({ ...detail, flow: { ...detail.flow, id } }))
    installNexgraph({ graph: { flows: vi.fn(async () => flows), flow } })
    const view = render(<FlowsView projectId="p1" initialFlowId={7} onOpenCode={() => {}} onOpenNode={() => {}} />)
    await waitFor(() => expect(flow).toHaveBeenCalledWith('p1', 7, {
      view: 'bfs',
      include_boundaries: true,
      include_guards: true,
      include_effects: true
    }))

    view.rerender(<FlowsView projectId="p1" initialFlowId={8} onOpenCode={() => {}} onOpenNode={() => {}} />)
    await waitFor(() => expect(flow).toHaveBeenCalledWith('p1', 8, {
      view: 'bfs',
      include_boundaries: true,
      include_guards: true,
      include_effects: true
    }))
  })

  it('tải trang tiếp theo theo bộ lọc hiện tại và bỏ kết quả cũ khi bộ lọc đổi', async () => {
    let resolveMore: (value: FlowList) => void = () => {}
    const flows = vi.fn((_projectId: string, opts?: { q?: string; kind?: string; limit?: number; offset?: number }) => {
      if (opts?.offset === 1) return new Promise<FlowList>((resolve) => { resolveMore = resolve })
      if (opts?.q === 'logout') return Promise.resolve({ flows: [{ ...list.flows[0], id: 8, name: 'logout' }], total: 1, truncated: false })
      return Promise.resolve({ ...list, truncated: true })
    })
    installNexgraph({ graph: { flows } })
    render(<FlowsView projectId="p1" onOpenCode={() => {}} onOpenNode={() => {}} />)
    await screen.findByText('login')
    await userEvent.click(screen.getByRole('button', { name: 'Xem thêm' }))
    expect(flows).toHaveBeenLastCalledWith('p1', { q: undefined, kind: undefined, limit: 50, offset: 1 })

    await userEvent.type(screen.getByPlaceholderText('Tìm luồng…'), 'logout')
    resolveMore({ flows: [{ ...list.flows[0], id: 9, name: 'stale' }], total: 2, truncated: false })
    expect(await screen.findByText('logout')).toBeInTheDocument()
    expect(screen.queryByText('stale')).toBeNull()
    expect(flows).toHaveBeenLastCalledWith('p1', { q: 'logout', kind: undefined, limit: 50 })
  })

  it('lỗi tải luồng hiện role=alert với message của lỗi', async () => {
    installNexgraph({
      graph: {
        flows: vi.fn(async () => {
          throw new Error('Không có mạng')
        })
      }
    })
    render(<FlowsView projectId="p1" onOpenCode={() => {}} onOpenNode={() => {}} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Không có mạng')
  })

  it('W2.6: hiện huy hiệu HTTP cho bước route/handler trong luồng xuyên dịch vụ', async () => {
    const httpDetail: FlowDetail = {
      flow: list.flows[0],
      steps: [
        { order: 0, depth: 0, node: node('web.ts::submitOrder#function', 'submitOrder'), caller: null, line: null },
        { order: 1, depth: 1, node: { ...node('__route__POST__/orders', 'POST /orders'), kind: 'route' }, caller: 'web.ts::submitOrder#function', line: 12 },
        { order: 2, depth: 2, node: node('orders.controller.ts::createOrder#method', 'createOrder'), caller: '__route__POST__/orders', line: 24 }
      ]
    }
    installNexgraph({ graph: { flows: vi.fn(async () => list), flow: vi.fn(async () => httpDetail), code: vi.fn(async () => slice) } })
    render(<FlowsView projectId="p1" onOpenCode={() => {}} onOpenNode={() => {}} />)
    await userEvent.click(await screen.findByRole('button', { name: /login/ }))
    const badges = await screen.findAllByText('HTTP')
    expect(badges.length).toBeGreaterThanOrEqual(2)
  })

  it('chặn phản hồi codeSlice cũ khi bấm bước nhanh và hỗ trợ Xem test liên quan', async () => {
    let resolveStep0!: (v: typeof slice) => void
    const code = vi.fn((_pid: string, file: string) => {
      if (file === 'app.py') {
        return new Promise<typeof slice>((resolve) => { resolveStep0 = resolve })
      }
      return Promise.resolve({ ...slice, file: 'service.py', text: 'def login_user(): return True' })
    })
    const testsFor = vi.fn(async (_pid: string, nodeId: string) => ({
      node_id: nodeId,
      source: 'graph' as const,
      tests: [{ ...node('test_auth.py::test_login#test', 'test_login'), file: 'test_auth.py', line_start: 12, line_end: 20, kind: 'test' as const, is_test: true }]
    }))
    installNexgraph({
      graph: {
        flows: vi.fn(async () => list),
        flow: vi.fn(async () => detail),
        code,
        testsFor
      }
    })

    render(<FlowsView projectId="p1" onOpenCode={() => {}} onOpenNode={() => {}} />)
    await userEvent.click(await screen.findByRole('button', { name: /login/ }))
    await screen.findByTestId('canvas')

    // Bước 0 đang chờ code('app.py'), chuyển ngay sang bước 1 -> tải service.py
    await userEvent.click(screen.getByRole('button', { name: 'Sau' }))
    expect(await screen.findByText('def login_user(): return True')).toBeInTheDocument()

    // Phản hồi chậm của bước 0 về sau -> phải bị loại bỏ, không ghi đè codeSlice của bước 1
    resolveStep0({ ...slice, file: 'app.py', text: 'STALE_STEP_0_CODE' })
    await waitFor(() => expect(screen.queryByText('STALE_STEP_0_CODE')).not.toBeInTheDocument())
    expect(screen.getByText('def login_user(): return True')).toBeInTheDocument()

    // Bấm Xem test liên quan từ FlowsView
    await userEvent.click(screen.getByRole('button', { name: 'Xem test liên quan' }))
    expect(testsFor).toHaveBeenCalledWith('p1', 'service.py::login_user#function')
    expect(await screen.findByText('Đồ thị')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /test_auth\.py:12/ })).toBeInTheDocument()
  })

  it('hiển thị codeError khi graph.code thất bại và giữ flow/step/site/returnAnchor khi unmount rồi remount', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const twoSiteDetail: FlowDetail = {
      flow: list.flows[0],
      steps: [
        detail.steps[0],
        {
          ...detail.steps[1],
          call_sites: [
            { order: 0, line: 9, col: 4, start_byte: 100, target_name: 'login_user' },
            { order: 1, line: 15, col: 8, start_byte: 180, target_name: 'login_user' }
          ]
        }
      ]
    }

    installNexgraph({
      graph: {
        flows: vi.fn(async () => list),
        flow: vi.fn(async () => twoSiteDetail),
        code: vi.fn(async () => {
          throw { code: 'file_not_found', message: 'Không tìm thấy tệp' }
        })
      }
    })

    let flowId: number | undefined
    let stepIdx = 0
    let siteByStep: Record<number, number> = {}
    let anchor: FlowReturnAnchor | null = null

    const view = render(
      <FlowsView
        projectId="p1"
        initialFlowId={flowId}
        selectedStepIndex={stepIdx}
        selectedSiteByStep={siteByStep}
        returnAnchor={anchor}
        onSelectedFlowIdChange={(id) => { flowId = id ?? undefined }}
        onSelectedStepChange={(idx) => { stepIdx = idx }}
        onSelectedSiteByStepChange={(next) => { siteByStep = next }}
        onReturnAnchorChange={(next) => { anchor = next }}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
      />
    )

    await user.click(await screen.findByRole('button', { name: /login/ }))
    await screen.findByTestId('canvas')
    // Lỗi code() được hiển thị thay vì nuốt im lặng
    expect(await screen.findByRole('alert')).toHaveTextContent('Không tìm thấy tệp')

    // Chuyển sang bước 1, chọn call site #2 -> tạo returnAnchor và gọi onOpenCode
    await user.click(screen.getByRole('button', { name: 'Sau' }))
    stepIdx = 1
    view.rerender(
      <FlowsView
        projectId="p1"
        initialFlowId={flowId}
        selectedStepIndex={stepIdx}
        selectedSiteByStep={siteByStep}
        returnAnchor={anchor}
        onSelectedFlowIdChange={(id) => { flowId = id ?? undefined }}
        onSelectedStepChange={(idx) => { stepIdx = idx }}
        onSelectedSiteByStepChange={(next) => { siteByStep = next }}
        onReturnAnchorChange={(next) => { anchor = next }}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
      />
    )

    await user.click(screen.getByRole('button', { name: /#2 · login_user · L15:8/ }))
    expect(onOpenCode).toHaveBeenLastCalledWith('app.py', 15, undefined, 8)
    expect(anchor).toMatchObject({ flowId: 7, stepIndex: 1, callerFile: 'app.py', line: 15, col: 8 })

    // Giả lập unmount khi chuyển sang tab editor rồi remount lại tab Luồng
    view.unmount()
    render(
      <FlowsView
        projectId="p1"
        initialFlowId={flowId}
        openRequest={1}
        selectedStepIndex={stepIdx}
        selectedSiteByStep={siteByStep}
        returnAnchor={anchor}
        onSelectedFlowIdChange={(id) => { flowId = id ?? undefined }}
        onSelectedStepChange={(idx) => { stepIdx = idx }}
        onSelectedSiteByStepChange={(next) => { siteByStep = next }}
        onReturnAnchorChange={(next) => { anchor = next }}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
      />
    )

    expect(await screen.findByRole('button', { name: 'Quay lại dòng gọi' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /#2 · login_user · L15:8/ })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'Quay lại dòng gọi' }))
    expect(onOpenCode).toHaveBeenLastCalledWith('app.py', 15, undefined, 8)
  })

  it('C02 & C04: chuyển đổi Theo mã và hiển thị boundary cards từ chi tiết luồng', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const detailedFlow = {
      flow: list.flows[0],
      steps: [
        detail.steps[0],
        {
          ...detail.steps[1],
          call_sites: [
            { order: 0, line: 9, col: 4, start_byte: 100, target_name: 'login_user' },
            { order: 1, line: 15, col: 8, start_byte: 180, target_name: 'login_user' }
          ]
        }
      ],
      boundaries: [
        {
          reason: 'dynamic_call' as const,
          label: 'dispatch[handler]()',
          file: 'service.py',
          line: 22,
          col: 5,
          candidates: [
            { id: 'h1', label: 'handleA', file: 'handlers.py', line: 10 },
            { id: 'h2', label: 'handleB', file: 'handlers.py', line: 25 }
          ]
        }
      ]
    }
    const flow = vi.fn(async () => detailedFlow as unknown as FlowDetail)
    installNexgraph({
      graph: {
        flows: vi.fn(async () => list),
        flow,
        code: vi.fn(async () => slice)
      }
    })

    render(<FlowsView projectId="p1" onOpenCode={onOpenCode} onOpenNode={() => {}} />)
    await user.click(await screen.findByRole('button', { name: /login/ }))
    await screen.findByTestId('canvas')
    expect(flow).toHaveBeenCalledWith('p1', 7, {
      view: 'bfs',
      include_boundaries: true,
      include_guards: true,
      include_effects: true
    })

    // Boundary card hiện ở cuối FlowStepPanel kèm đủ ứng viên
    const boundaries = await screen.findByRole('region', { name: 'Điểm dừng của luồng' })
    expect(boundaries).toHaveTextContent('dynamic_call')
    expect(boundaries).toHaveTextContent('handleA · handlers.py:10')
    expect(boundaries).toHaveTextContent('handleB · handlers.py:25')

    // Chuyển sang chế độ Theo mã -> gọi lại graph.flow với view='code_order', include_boundaries=true và bấm vị trí gọi #2
    await user.click(screen.getByRole('tab', { name: 'Theo mã' }))
    await waitFor(() => expect(flow).toHaveBeenLastCalledWith('p1', 7, {
      view: 'code_order',
      include_boundaries: true,
      include_guards: true,
      include_effects: true
    }))
    await user.click(screen.getByRole('button', { name: /login → login_user · L15:8/ }))
    expect(onOpenCode).toHaveBeenLastCalledWith('app.py', 15, undefined, 8)
  })

  it('G011: truyền guards, guardExpression, effects, parallelGroup, missingReason và onSelectLine xuống FlowPlayer', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const guardedDetail: FlowDetail = {
      flow: list.flows[0],
      steps: [
        detail.steps[0],
        {
          ...detail.steps[1],
          caller_file: 'app.py',
          guards: [{ condition: 'user.active', expression: 'user.active', line: 8 }],
          guard_expression: 'user.active',
          effects: [{ category: 'db', detail: 'INSERT sessions', line: 11 }],
          parallel_group: { group_id: 'pg-1', kind: 'Promise.all' },
          missing_reason: 'ast_parse_error'
        }
      ]
    }
    installNexgraph({
      graph: {
        flows: vi.fn(async () => list),
        flow: vi.fn(async () => guardedDetail),
        code: vi.fn(async () => slice)
      }
    })
    render(<FlowsView projectId="p1" onOpenCode={onOpenCode} onOpenNode={() => {}} />)
    await user.click(await screen.findByRole('button', { name: /login/ }))
    await screen.findByTestId('canvas')

    await user.click(screen.getByRole('button', { name: 'Sau' }))
    expect(await screen.findByText(/Song song · Promise\.all/)).toBeInTheDocument()
    expect(screen.getByText(/Lùi về thứ tự mã: ast_parse_error/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Điều kiện: user\.active/ }))
    expect(onOpenCode).toHaveBeenLastCalledWith('app.py', 8)

    await user.click(screen.getByRole('button', { name: /Tác dụng phụ \(DB\): INSERT sessions/ }))
    expect(onOpenCode).toHaveBeenLastCalledWith('app.py', 11)
  })

  it('không bịa confidence/origin khi bước luồng thiếu siêu dữ liệu cạnh', async () => {
    const user = userEvent.setup()
    installNexgraph({
      graph: {
        flows: vi.fn(async () => list),
        flow: vi.fn(async () => detail),
        code: vi.fn(async () => slice)
      }
    })
    render(<FlowsView projectId="p1" onOpenCode={() => {}} onOpenNode={() => {}} />)
    await user.click(await screen.findByRole('button', { name: /login/ }))
    const canvas = await screen.findByTestId('canvas')
    expect(canvas).toHaveAttribute('data-first-edge-confidence', 'null')
    expect(canvas).toHaveAttribute('data-first-edge-origin', 'null')
  })

  it('Wave 2C: phím tắt toàn cục FlowsView hoạt động ngoài .player-bar (←/→/Home/End/,/./M/C///Enter)', async () => {
    const onOpenCode = vi.fn()
    const flowMock = vi.fn(async () => detail)
    installNexgraph({
      graph: {
        flows: vi.fn(async () => list),
        flow: flowMock,
        code: vi.fn(async () => slice)
      }
    })
    render(<FlowsView projectId="p1" onOpenCode={onOpenCode} onOpenNode={() => {}} />)
    const canvas = await screen.findByTestId('canvas')
    expect(canvas.dataset.current).toBe('app.py::login#function')

    // ArrowRight / End / Home hoạt động khi focus trên canvas/toàn view
    fireEvent.keyDown(canvas, { key: 'ArrowRight', code: 'ArrowRight' })
    expect(screen.getByTestId('canvas').dataset.current).toBe('service.py::login_user#function')

    fireEvent.keyDown(canvas, { key: 'End', code: 'End' })
    expect(screen.getByTestId('canvas').dataset.current).toBe('repo.py::find_user#function')

    fireEvent.keyDown(canvas, { key: 'Home', code: 'Home' })
    expect(screen.getByTestId('canvas').dataset.current).toBe('app.py::login#function')

    // M đổi giữa BFS và Thứ tự mã
    fireEvent.keyDown(canvas, { key: 'm', code: 'KeyM' })
    await waitFor(() =>
      expect(flowMock).toHaveBeenLastCalledWith('p1', 7, expect.objectContaining({ view: 'code_order' }))
    )
    const reloadedCanvas = await screen.findByTestId('canvas')

    // Enter mở mã bước đang chọn
    fireEvent.keyDown(reloadedCanvas, { key: 'Enter', code: 'Enter' })
    expect(onOpenCode).toHaveBeenCalledWith('app.py', 1, 10)

    // / focus ô lọc danh sách luồng
    fireEvent.keyDown(reloadedCanvas, { key: '/', code: 'Slash' })
    expect(document.activeElement).toBeInstanceOf(HTMLInputElement)
  })
})
