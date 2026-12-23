// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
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
