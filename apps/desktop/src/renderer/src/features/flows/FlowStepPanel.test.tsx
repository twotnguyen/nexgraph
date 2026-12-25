// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FlowStep, GraphNode, TestsForResult } from '@nexgraph/contracts/graph-types'
import { setLocale } from '../../shared/lib/locale'
import { installNexgraph } from '../../test-utils'
import { FlowStepPanel } from './FlowStepPanel'

const makeNode = (id: string, label: string, file = 'src/app.py', lineStart = 10, lineEnd = 20): GraphNode => ({
  id,
  kind: 'function',
  label,
  qualified_name: label,
  language: 'typescript',
  file,
  line_start: lineStart,
  line_end: lineEnd,
  is_test: false,
  origin: 'ast',
  signature: null,
  community: null
})

const step = (label: string): FlowStep => ({
  order: 1, depth: 0, caller: null, line: 3,
  node: makeNode(`${label}#function`, label)
})

const props = {
  steps: [step('run')], currentIndex: 0, onSelectStep: () => {}, onOpenCode: () => {}, onOpenNode: () => {},
  codeSlice: 'def run():\n    pass'
}

describe('FlowStepPanel — dấu hiệu đoạn mã bị cắt (UI-TRUNC)', () => {
  afterEach(() => setLocale('vi'))

  it('không hiện dòng cắt khi engine trả đủ đoạn', () => {
    render(<FlowStepPanel {...props} />)
    expect(screen.queryByText('Đã cắt bớt — mở tệp để xem đầy đủ')).not.toBeInTheDocument()
  })

  it('hiện dòng cắt khi CodeSlice.truncated = true', () => {
    render(<FlowStepPanel {...props} codeTruncated />)
    expect(screen.getByRole('status')).toHaveTextContent('Đã cắt bớt — mở tệp để xem đầy đủ')
  })

  it('bản Anh dùng câu tương ứng', () => {
    setLocale('en')
    render(<FlowStepPanel {...props} codeTruncated />)
    expect(screen.getByRole('status')).toHaveTextContent('Truncated — open the file to see it in full')
  })
})

describe('FlowStepPanel — call sites, Mở dòng gọi vs Mở định nghĩa và Xem test liên quan (G003)', () => {
  const callerStep: FlowStep = {
    order: 0,
    depth: 0,
    caller: null,
    line: null,
    node: makeNode('orders.controller.ts::confirmPayment#method', 'confirmPayment', 'src/apps/orders/orders.controller.ts', 31, 39)
  }

  const serviceStep: FlowStep = {
    order: 1,
    depth: 1,
    caller: callerStep.node.id,
    caller_label: 'OrdersController.confirmPayment',
    line: 37,
    repeat_count: 2,
    node: makeNode('orders.service.ts::confirmPayment#method', 'confirmPayment', 'src/apps/orders/orders.service.ts', 85, 130),
    call_sites: [
      { order: 0, line: 37, col: 12, start_byte: 410, target_name: 'confirmPayment', target_id: 'orders.service.ts::confirmPayment#method', control_label: 'await' },
      { order: 1, line: 42, col: 16, start_byte: 520, target_name: 'confirmPayment', target_id: 'orders.service.ts::confirmPayment#method', control_label: 'maybe' }
    ]
  }

  it('tách Mở dòng gọi vs Mở định nghĩa, chọn call site #2 và giữ neo quay lại dòng gọi', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onSelectStep = vi.fn()
    installNexgraph()

    render(
      <FlowStepPanel
        projectId="p1"
        steps={[callerStep, serviceStep]}
        currentIndex={1}
        onSelectStep={onSelectStep}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
      />
    )

    // Bấm vị trí gọi thứ 2 -> mở caller file đúng line/col của site #2
    await user.click(screen.getByRole('button', { name: /#2 · confirmPayment · L42:16/ }))
    expect(onOpenCode).toHaveBeenLastCalledWith('src/apps/orders/orders.controller.ts', 42, undefined, 16)

    // Nút Mở dòng gọi dùng site đang chọn
    await user.click(screen.getByRole('button', { name: 'Mở dòng gọi' }))
    expect(onOpenCode).toHaveBeenLastCalledWith('src/apps/orders/orders.controller.ts', 42, undefined, 16)

    // Nút Mở định nghĩa mở callee tại line_start..line_end và giữ nút Quay lại dòng gọi
    await user.click(screen.getByRole('button', { name: 'Mở định nghĩa' }))
    expect(onOpenCode).toHaveBeenLastCalledWith('src/apps/orders/orders.service.ts', 85, 130)

    await user.click(screen.getByRole('button', { name: 'Quay lại dòng gọi' }))
    expect(onSelectStep).toHaveBeenCalledWith(1)
    expect(onOpenCode).toHaveBeenLastCalledWith('src/apps/orders/orders.controller.ts', 42, undefined, 16)
  })

  it('không dựng thẻ call site giả từ repeat_count; revision_mismatch hoặc thiếu call_sites hiện thông báo + Mở mã', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    installNexgraph()

    const mismatchStep: FlowStep = {
      ...serviceStep,
      repeat_count: 4,
      revision_mismatch: true
    }
    const { rerender } = render(
      <FlowStepPanel
        projectId="p1"
        steps={[callerStep, mismatchStep]}
        currentIndex={1}
        onSelectStep={() => {}}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
      />
    )

    expect(screen.getByText(/lệch phiên bản lập chỉ mục/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /L37:12/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Mở mã' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/apps/orders/orders.controller.ts', 37, undefined, undefined)

    // Trường hợp thiếu call_sites nhưng repeat_count = 3 -> vẫn chỉ hiển thị bước gộp + Mở mã, không nhân bản 3 thẻ giả
    const absentSitesStep: FlowStep = {
      order: 1,
      depth: 1,
      caller: callerStep.node.id,
      line: 37,
      repeat_count: 3,
      node: serviceStep.node
    }
    rerender(
      <FlowStepPanel
        projectId="p1"
        steps={[callerStep, absentSitesStep]}
        currentIndex={1}
        onSelectStep={() => {}}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
      />
    )
    expect(screen.getByText(/Chưa có danh sách vị trí gọi chi tiết/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Vị trí gọi trong hàm gọi')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mở mã' })).toBeInTheDocument()
  })

  it('không trùng key khi bước có cùng order + node.id nhưng khác line', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const s1: FlowStep = { order: 1, depth: 1, caller: callerStep.node.id, line: 37, node: serviceStep.node }
      const s2: FlowStep = { order: 1, depth: 1, caller: callerStep.node.id, line: 42, node: serviceStep.node }
      render(
        <FlowStepPanel
          projectId="p1"
          steps={[callerStep, s1, s2]}
          currentIndex={1}
          onSelectStep={() => {}}
          onOpenCode={() => {}}
          onOpenNode={() => {}}
        />
      )
      const duplicateKeyCalls = errSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === 'string' && arg.includes('same key'))
      )
      expect(duplicateKeyCalls).toEqual([])
    } finally {
      errSpy.mockRestore()
    }
  })

  it('Xem test liên quan hiển thị nhãn Đồ thị vs Tìm kiếm văn bản và loại bỏ phản hồi cũ khi đổi bước', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    let resolveSlow!: (res: TestsForResult) => void
    const testsFor = vi.fn((_pid: string, nodeId: string) => {
      if (nodeId === callerStep.node.id) {
        return new Promise<TestsForResult>((resolve) => { resolveSlow = resolve })
      }
      return Promise.resolve<TestsForResult>({
        node_id: nodeId,
        source: 'text_search',
        tests: [{
          ...makeNode('orders.service.spec.ts::idempotency#test', 'kiểm thử Idempotency', 'src/apps/orders/orders.service.spec.ts', 164, 180),
          kind: 'test',
          is_test: true
        }]
      })
    })
    installNexgraph({ graph: { testsFor } })

    const { rerender } = render(
      <FlowStepPanel
        projectId="p1"
        steps={[callerStep, serviceStep]}
        currentIndex={0}
        onSelectStep={() => {}}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
      />
    )

    // Bấm Xem test liên quan ở bước 0 (chưa resolve), rồi chuyển nhanh sang bước 1
    await user.click(screen.getByRole('button', { name: 'Xem test liên quan' }))
    rerender(
      <FlowStepPanel
        projectId="p1"
        steps={[callerStep, serviceStep]}
        currentIndex={1}
        onSelectStep={() => {}}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
      />
    )

    // Giải phóng phản hồi cũ của bước 0 -> phải bị bỏ qua
    resolveSlow({
      node_id: callerStep.node.id,
      source: 'graph',
      tests: [{ ...makeNode('stale.spec.ts::t#test', 'stale test', 'stale.spec.ts', 1, 5), kind: 'test', is_test: true }]
    })
    await waitFor(() => expect(screen.queryByText(/stale\.spec\.ts/)).not.toBeInTheDocument())

    // Bấm Xem test liên quan ở bước 1 -> hiện nhãn "Tìm kiếm văn bản" và tệp spec, không khẳng định test pass
    await user.click(screen.getByRole('button', { name: 'Xem test liên quan' }))
    expect(await screen.findByText('Tìm kiếm văn bản')).toBeInTheDocument()
    expect(screen.getByText(/Chưa chạy test/)).toBeInTheDocument()
    expect(screen.queryByText(/passed|đạt/i)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /src\/apps\/orders\/orders\.service\.spec\.ts:164/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/apps/orders/orders.service.spec.ts', 164, 180)
  })

  it('gắn nhãn "Đồ thị" khi source === graph', async () => {
    const user = userEvent.setup()
    installNexgraph({
      graph: {
        testsFor: vi.fn(async (_pid: string, nodeId: string) => ({
          node_id: nodeId,
          source: 'graph' as const,
          tests: [{
            ...makeNode('orders.service.spec.ts::t#test', 'confirmPayment spec', 'src/apps/orders/orders.service.spec.ts', 164, 175),
            kind: 'test' as const,
            is_test: true
          }]
        }))
      }
    })

    render(
      <FlowStepPanel
        projectId="p1"
        steps={[callerStep, serviceStep]}
        currentIndex={1}
        onSelectStep={() => {}}
        onOpenCode={() => {}}
        onOpenNode={() => {}}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Xem test liên quan' }))
    expect(await screen.findByText('Đồ thị')).toBeInTheDocument()
  })

  it('giữ nguyên returnAnchor và site đã chọn khi nạp lại steps của cùng flowId', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    installNexgraph()

    const view = render(
      <FlowStepPanel
        projectId="p1"
        flowId={7}
        steps={[callerStep, serviceStep]}
        currentIndex={1}
        onSelectStep={() => {}}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
      />
    )

    await user.click(screen.getByRole('button', { name: /#2 · confirmPayment · L42:16/ }))
    expect(screen.getByRole('button', { name: 'Quay lại dòng gọi' })).toBeInTheDocument()

    // Giả lập nạp lại mảng steps mới cho cùng flowId = 7
    view.rerender(
      <FlowStepPanel
        projectId="p1"
        flowId={7}
        steps={[{ ...callerStep }, { ...serviceStep }]}
        currentIndex={1}
        onSelectStep={() => {}}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
      />
    )
    expect(screen.getByRole('button', { name: 'Quay lại dòng gọi' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /#2 · confirmPayment · L42:16/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('handleOpenMergedCode ghép đúng file:line của caller vs callee và testsFor ưu tiên match_line + báo lỗi rõ', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const testsFor = vi.fn()
      .mockRejectedValueOnce({ code: 'unknown_node', message: 'Không có nút' })
      .mockResolvedValueOnce({ node_id: 'other-node', source: 'graph', tests: [] })
      .mockResolvedValueOnce({
        node_id: serviceStep.node.id,
        source: 'text_search',
        tests: [{
          ...makeNode('orders.service.spec.ts::idempotency#test', 'idempotency', 'src/apps/orders/orders.service.spec.ts', 100, 190),
          kind: 'test' as const,
          is_test: true,
          match_line: 164
        }]
      })
    installNexgraph({ graph: { testsFor } })

    const noCallerFileStep: FlowStep = {
      order: 1,
      depth: 1,
      caller: 'missing-caller',
      line: 37,
      revision_mismatch: true,
      node: serviceStep.node
    }

    render(
      <FlowStepPanel
        projectId="p1"
        flowId={7}
        steps={[noCallerFileStep]}
        currentIndex={0}
        onSelectStep={() => {}}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
        codeError="Không đọc được đoạn mã"
      />
    )

    // Hiển thị codeError khi không có codeSlice
    expect(screen.getByRole('alert')).toHaveTextContent('Không đọc được đoạn mã')

    // Mở mã khi không có callerFile phải mở callee tại node.line_start..node.line_end (không dùng caller line/col)
    await user.click(screen.getByRole('button', { name: 'Mở mã' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/apps/orders/orders.service.ts', 85, 130)

    // testsFor lỗi IPC object -> hiện alert
    await user.click(screen.getByRole('button', { name: 'Xem test liên quan' }))
    expect(await screen.findByText('Không có nút')).toBeInTheDocument()

    // testsFor sai node_id -> hiện cảnh báo không khớp
    await user.click(screen.getByRole('button', { name: 'Xem test liên quan' }))
    expect(await screen.findByText(/không khớp nút đang chọn/)).toBeInTheDocument()

    // testsFor có match_line -> mở đúng dòng match_line (164)
    await user.click(screen.getByRole('button', { name: 'Xem test liên quan' }))
    await user.click(await screen.findByRole('button', { name: /orders\.service\.spec\.ts:164/ }))
    expect(onOpenCode).toHaveBeenLastCalledWith('src/apps/orders/orders.service.spec.ts', 164, 190)
  })

  it('nút Mở mã bị vô hiệu khi thiếu cả callerFile:line lẫn node.file', () => {
    installNexgraph()
    const noLocationStep: FlowStep = {
      order: 1,
      depth: 1,
      caller: callerStep.node.id,
      line: null,
      revision_mismatch: true,
      node: { ...makeNode('virtual#node', 'virtual'), file: null, line_start: null, line_end: null }
    }
    const callerWithoutFile: FlowStep = {
      ...callerStep,
      node: { ...callerStep.node, file: 'src/caller.ts' }
    }
    render(
      <FlowStepPanel
        projectId="p1"
        steps={[callerWithoutFile, noLocationStep]}
        currentIndex={1}
        onSelectStep={() => {}}
        onOpenCode={() => {}}
        onOpenNode={() => {}}
      />
    )
    expect(screen.getByRole('button', { name: 'Mở mã' })).toBeDisabled()
  })
})

describe('FlowStepPanel — C02 Theo mã, C04 Boundary Cards & C12 Edge Evidence', () => {
  const callerNode = makeNode('orders.controller.ts::confirm#method', 'confirm', 'src/orders.controller.ts', 10, 40)
  const svcNode = makeNode('orders.service.ts::pay#method', 'pay', 'src/orders.service.ts', 50, 90)
  const step0: FlowStep = { order: 0, depth: 0, caller: null, line: null, node: callerNode }
  const step1: FlowStep = {
    order: 1,
    depth: 1,
    caller: callerNode.id,
    caller_label: 'OrdersController.confirm',
    line: 18,
    repeat_count: 3,
    edge_type: 'CALLS',
    confidence: 'EXTRACTED',
    confidence_score: 1,
    node: svcNode,
    call_sites: [
      { order: 0, line: 18, col: 10, start_byte: 210, target_name: 'pay', control_label: 'await' },
      { order: 1, line: 27, col: 14, start_byte: 340, target_name: 'pay', control_label: 'maybe' }
    ]
  }

  it('C02: chuyển sang chế độ Theo mã, mở đúng (line, col) call site #2 và không nhân bản repeat_count', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onSelectStep = vi.fn()
    installNexgraph()

    const mergedStep: FlowStep = {
      order: 2,
      depth: 1,
      caller: callerNode.id,
      caller_label: 'OrdersController.confirm',
      line: 33,
      repeat_count: 4,
      node: makeNode('orders.service.ts::audit#method', 'audit', 'src/orders.service.ts', 95, 110)
    }

    render(
      <FlowStepPanel
        projectId="p1"
        steps={[step0, step1, mergedStep]}
        currentIndex={0}
        onSelectStep={onSelectStep}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
      />
    )

    await user.click(screen.getByRole('tab', { name: 'Theo mã' }))
    expect(screen.getByRole('button', { name: /OrdersController\.confirm → pay · L18:10/ })).toBeInTheDocument()
    const site2Btn = screen.getByRole('button', { name: /OrdersController\.confirm → pay · L27:14/ })
    await user.click(site2Btn)
    expect(onSelectStep).toHaveBeenCalledWith(1)
    expect(onOpenCode).toHaveBeenLastCalledWith('src/orders.controller.ts', 27, undefined, 14)

    // Bước thiếu call_sites dù repeat_count = 4 chỉ hiện 1 thẻ gộp + Mở mã, không dựng 4 thẻ giả
    expect(screen.getAllByText(/OrdersController\.confirm → audit/)).toHaveLength(1)
    expect(screen.getByText(/×4/)).toBeInTheDocument()
  })

  it('C04: hiển thị đầy đủ các loại boundary card, danh sách ứng viên (không tự chọn) và nút Mở mã / Tìm triển khai', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onOpenNode = vi.fn()
    const search = vi.fn(async () => [
      { node: makeNode('impl/stripe.ts::StripeGateway.charge#method', 'StripeGateway.charge', 'src/impl/stripe.ts', 12, 30), score: 1 }
    ])
    installNexgraph({ graph: { search } })

    render(
      <FlowStepPanel
        projectId="p1"
        steps={[step0, step1]}
        currentIndex={1}
        onSelectStep={() => {}}
        onOpenCode={onOpenCode}
        onOpenNode={onOpenNode}
        boundaries={[
          {
            reason: 'polymorphic_unresolved',
            label: 'PaymentGateway.charge',
            message: 'Có nhiều triển khai hợp lệ cho interface PaymentGateway.',
            file: 'src/orders.service.ts',
            line: 72,
            col: 12,
            node_id: 'payment.ts::PaymentGateway#class',
            candidates: [
              { id: 'stripe#method', label: 'StripeGateway.charge', file: 'src/impl/stripe.ts', line: 12 },
              { id: 'vnpay#method', label: 'VnPayGateway.charge', file: 'src/impl/vnpay.ts', line: 20 }
            ]
          },
          {
            reason: 'dynamic_call',
            label: 'handlers[kind]()',
            file: 'src/orders.service.ts',
            line: 80
          },
          {
            reason: 'cycle',
            node_id: callerNode.id
          },
          {
            reason: 'external_library',
            label: 'stripe.charges.create'
          },
          {
            reason: 'parse_error',
            file: 'src/broken.ts',
            line: 15
          },
          {
            reason: 'max_depth',
            depth: 3
          },
          {
            reason: 'terminal_return',
            file: 'src/orders.service.ts',
            line: 88
          }
        ]}
      />
    )

    const region = screen.getByRole('region', { name: 'Điểm dừng của luồng' })
    expect(region).toHaveTextContent('polymorphic_unresolved')
    expect(region).toHaveTextContent('dynamic_call')
    expect(region).toHaveTextContent('cycle')
    expect(region).toHaveTextContent('external_library')
    expect(region).toHaveTextContent('parse_error')
    expect(region).toHaveTextContent('max_depth')
    expect(region).toHaveTextContent('terminal_return')

    // Không tự chọn một ứng viên; cả 2 ứng viên đều hiển thị và không tự gọi onOpenCode
    expect(onOpenCode).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /StripeGateway\.charge · src\/impl\/stripe\.ts:12/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /VnPayGateway\.charge · src\/impl\/vnpay\.ts:20/ })).toBeInTheDocument()

    // Bấm Mở mã trên boundary card đầu tiên
    const polyCard = region.querySelector('[data-boundary-reason="polymorphic_unresolved"]') as HTMLElement
    await user.click(polyCard.querySelector('button:nth-of-type(1)') ? Array.from(polyCard.querySelectorAll('button')).find((b) => b.textContent === 'Mở mã') as HTMLElement : polyCard)
    expect(onOpenCode).toHaveBeenCalledWith('src/orders.service.ts', 72, undefined, 12)

    // Bấm Tìm triển khai trên boundary card đầu tiên
    const findBtn = Array.from(polyCard.querySelectorAll('button')).find((b) => b.textContent === 'Tìm triển khai') as HTMLElement
    await user.click(findBtn)
    expect(search).toHaveBeenCalledWith('p1', 'PaymentGateway.charge', { limit: 10 })
  })

  it('C12: mở Bằng chứng cạnh từ FlowStepPanel và không bịa dòng khi thiếu line', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    installNexgraph()

    const inferredStepNoLine: FlowStep = {
      order: 1,
      depth: 1,
      caller: callerNode.id,
      caller_label: 'OrdersController.confirm',
      line: null,
      edge_type: 'INFERRED_CALL',
      confidence: 'INFERRED',
      confidence_score: 0.65,
      node: svcNode
    }

    render(
      <FlowStepPanel
        projectId="p1"
        steps={[step0, inferredStepNoLine]}
        currentIndex={1}
        onSelectStep={() => {}}
        onOpenCode={onOpenCode}
        onOpenNode={() => {}}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Bằng chứng cạnh' }))
    const drawer = await screen.findByRole('region', { name: 'Bằng chứng cạnh' })
    expect(drawer).toHaveTextContent('Chưa có dòng bằng chứng')
    expect(drawer).toHaveTextContent(/chưa có dòng bằng chứng trực tiếp/i)
    expect(drawer.querySelector('button.link')).toBeNull()
  })

  it('không bịa confidence/origin khi FlowStep thiếu siêu dữ liệu và giữ loading riêng từng boundary card khi bấm đồng thời', async () => {
    const user = userEvent.setup()
    let resolveA!: (hits: { node: GraphNode; score: number }[]) => void
    let resolveB!: (hits: { node: GraphNode; score: number }[]) => void
    const search = vi.fn((_pid: string, q: string) => {
      if (q.includes('PaymentGateway')) {
        return new Promise<{ node: GraphNode; score: number }[]>((r) => { resolveA = r })
      }
      return new Promise<{ node: GraphNode; score: number }[]>((r) => { resolveB = r })
    })
    installNexgraph({ graph: { search } })

    const stepMissingMeta: FlowStep = {
      order: 1,
      depth: 1,
      caller: callerNode.id,
      caller_label: 'OrdersController.confirm',
      line: 25,
      node: svcNode
    }

    render(
      <FlowStepPanel
        projectId="p1"
        flowId={7}
        steps={[step0, stepMissingMeta]}
        currentIndex={1}
        onSelectStep={() => {}}
        onOpenCode={() => {}}
        onOpenNode={() => {}}
        boundaries={[
          { reason: 'polymorphic_unresolved', label: 'PaymentGateway.charge', file: 'src/a.ts', line: 10 },
          { reason: 'polymorphic_unresolved', label: 'Mailer.send', file: 'src/b.ts', line: 20 }
        ]}
      />
    )

    // Không bịa EXTRACTED / ast trong Bằng chứng cạnh
    await user.click(screen.getByRole('button', { name: 'Bằng chứng cạnh' }))
    const drawer = await screen.findByRole('region', { name: 'Bằng chứng cạnh' })
    expect(drawer).not.toHaveTextContent('EXTRACTED')
    expect(within(drawer).getByText('Chưa rõ')).toBeInTheDocument()

    // Bấm đồng thời Tìm triển khai trên card A và card B
    const region = screen.getByRole('region', { name: 'Điểm dừng của luồng' })
    const findButtons = within(region).getAllByRole('button', { name: 'Tìm triển khai' })
    await user.click(findButtons[0])
    await user.click(findButtons[1])

    resolveB([{ node: makeNode('src/mail.ts::SmtpMailer#class', 'SmtpMailer', 'src/mail.ts', 1, 20), score: 1 }])
    resolveA([{ node: makeNode('src/stripe.ts::StripeGateway#class', 'StripeGateway', 'src/stripe.ts', 1, 20), score: 1 }])

    expect(await within(region).findByRole('button', { name: /StripeGateway/ })).toBeInTheDocument()
    expect(await within(region).findByRole('button', { name: /SmtpMailer/ })).toBeInTheDocument()
    await waitFor(() => expect(within(region).queryByText('Đang tìm triển khai…')).not.toBeInTheDocument())
  })
})
