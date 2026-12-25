// @vitest-environment jsdom

import type { FlowDetail, FlowList, FlowSummary, GraphNode } from '@nexgraph/contracts/graph-types'
import type { FlowMotifsComparisonResult } from '@nexgraph/contracts/m3-analysis'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../test-utils'
import { FlowMotifsPanel } from './FlowMotifsPanel'
import { FlowsView } from './FlowsView'

vi.mock('../graph/GraphCanvas', () => ({
  GraphCanvas: () => <div data-testid="canvas" />
}))

const mkNode = (id: string, label: string, file = 'src/orders.ts', line = 10, isTest = false): GraphNode => ({
  id,
  kind: 'function',
  label,
  qualified_name: label,
  language: 'typescript',
  file,
  line_start: line,
  line_end: line + 8,
  is_test: isTest,
  origin: 'ast',
  signature: null,
  community: null
})

const FLOW_LIST: FlowList = {
  flows: [
    {
      id: 1,
      name: 'flowA_updateOrder',
      kind: 'route',
      detail: 'POST /orders/:id/status',
      entry: mkNode('src/orders.ts::flowA#function', 'flowA_updateOrder', 'src/orders.ts', 1),
      steps: 4,
      files: 2,
      depth: 2,
      criticality: 0.9,
      truncated: false
    },
    {
      id: 2,
      name: 'flowB_readOrder',
      kind: 'route',
      detail: 'GET /orders/:id',
      entry: mkNode('src/orders.ts::flowB#function', 'flowB_readOrder', 'src/orders.ts', 40),
      steps: 3,
      files: 2,
      depth: 2,
      criticality: 0.7,
      truncated: false
    }
  ],
  total: 2,
  truncated: false
}

const DETAIL_A: FlowDetail = {
  flow: FLOW_LIST.flows[0],
  steps: [
    { order: 0, depth: 0, node: mkNode('src/utils/logger.ts::logStart#function', 'logStart', 'src/utils/logger.ts', 3), caller: null, line: null },
    {
      order: 1,
      depth: 1,
      node: mkNode('src/repo.ts::findOrder#function', 'findOrder', 'src/repo.ts', 12),
      caller: 'src/utils/logger.ts::logStart#function',
      line: 12,
      effects: [{ category: 'db', detail: 'SELECT orders', line: 15 }]
    } as FlowDetail['steps'][number],
    {
      order: 2,
      depth: 2,
      node: mkNode('src/repo.ts::updateStatus#function', 'updateStatus', 'src/repo.ts', 30),
      caller: 'src/repo.ts::findOrder#function',
      line: 30,
      effects: [{ category: 'db', detail: 'UPDATE orders.status', line: 34 }]
    } as FlowDetail['steps'][number],
    {
      order: 3,
      depth: 2,
      node: mkNode('src/audit.ts::writeAudit#function', 'writeAudit', 'src/audit.ts', 8),
      caller: 'src/repo.ts::updateStatus#function',
      line: 8,
      effects: [{ category: 'db', detail: 'INSERT audit', line: 10 }]
    } as FlowDetail['steps'][number]
  ]
}

const DETAIL_B: FlowDetail = {
  flow: FLOW_LIST.flows[1],
  steps: [
    { order: 0, depth: 0, node: mkNode('src/utils/logger.ts::logStart#function', 'logStart', 'src/utils/logger.ts', 3), caller: null, line: null },
    {
      order: 1,
      depth: 1,
      node: mkNode('src/repo.ts::findOrder#function', 'findOrderRenamed', 'src/repo.ts', 12),
      caller: 'src/utils/logger.ts::logStart#function',
      line: 12,
      effects: [{ category: 'db', detail: 'SELECT orders', line: 15 }]
    } as FlowDetail['steps'][number],
    {
      order: 2,
      depth: 2,
      // Trùng nhãn hiển thị nhưng khác node_id -> KHÔNG được ghép sai thành dùng chung.
      node: mkNode('src/archive/repo.ts::otherUpdate#function', 'updateStatus', 'src/archive/repo.ts', 50, true),
      caller: 'src/repo.ts::findOrder#function',
      line: 50,
      effects: [{ category: 'db', detail: 'SELECT archive', line: 52 }]
    } as FlowDetail['steps'][number]
  ]
}

describe('FlowMotifsPanel (C11)', () => {
  it('so sánh 2 luồng khi chưa có API motifs riêng (fallback graph.flow), tô đoạn chung theo node_id và đánh dấu phân kỳ', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onOpenNode = vi.fn()

    installNexgraph({
      graph: {
        flow: vi.fn(async (_pid: string, id: number) => (id === 1 ? DETAIL_A : DETAIL_B))
      }
    })

    render(
      <FlowMotifsPanel
        projectId="p1"
        flows={FLOW_LIST.flows}
        initialFlowAId={1}
        onOpenCode={onOpenCode}
        onOpenNode={onOpenNode}
      />
    )

    // Luôn nhấn mạnh chỉ tương đồng cấu trúc suy luận.
    expect(await screen.findByText('Chỉ tương đồng cấu trúc suy luận')).toBeInTheDocument()

    // Đoạn chung gồm logStart + findOrder (khớp bằng node_id dù flow B đổi nhãn hiển thị thành findOrderRenamed).
    const motifBtn = await screen.findByRole('button', { name: /Đoạn chung #1 \(2 bước · A1–A2 ↔ B1–B2\)/ })
    await user.click(motifBtn)

    const colA = screen.getByRole('region', { name: /Luồng A:/ })
    const colB = screen.getByRole('region', { name: /Luồng B:/ })
    expect(within(colA).getAllByText('Dùng chung').length).toBe(2)
    expect(within(colB).getAllByText('Dùng chung').length).toBe(2)

    // Bước thứ 3 (updateStatus vs otherUpdate có cùng nhãn 'updateStatus' nhưng khác node_id) phải bị đánh dấu Phân kỳ, không ghép sai!
    const divRegion = screen.getByRole('region', { name: 'Điểm phân kỳ' })
    expect(divRegion).toHaveTextContent('A#3 ↔ B#3')
    expect(within(colA).getByText('updateStatus').closest('li')).toHaveAttribute('data-motif-state', 'divergent')

    // Lọc Ẩn utility và Ẩn test hoạt động chính xác.
    await user.click(screen.getByRole('checkbox', { name: 'Ẩn utility' }))
    expect(within(colA).queryByText('logStart')).toBeNull()
    await user.click(screen.getByRole('checkbox', { name: 'Ẩn test' }))
    expect(within(colB).queryByText('updateStatus')).toBeNull()

    // Mở mã và xem nút ở graph.
    await user.click(within(colA).getByRole('button', { name: 'src/audit.ts:8' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/audit.ts', 8)
    await user.click(within(colA).getAllByRole('button', { name: 'Xem ở Graph' })[0])
    expect(onOpenNode).toHaveBeenCalled()
  })

  it('ưu tiên dùng kết quả từ trace(view=motifs, compare) nếu engine M3.2 đã nối và hiện lỗi + thử lại khi thất bại', async () => {
    const user = userEvent.setup()
    const motifsPayload: FlowMotifsComparisonResult = {
      flow_a_id: 1,
      flow_b_id: 2,
      flow_a_name: 'flowA_updateOrder',
      flow_b_name: 'flowB_readOrder',
      steps_a: [
        { order: 0, node_id: 'n1', label: 'loadOrder', op: 'read', file: 'src/orders.ts', line: 10 },
        { order: 1, node_id: 'n2', label: 'writeAudit', op: 'create', file: 'src/audit.ts', line: 20 }
      ],
      steps_b: [
        { order: 0, node_id: 'n1', label: 'loadOrder', op: 'read', file: 'src/orders.ts', line: 10 }
      ],
      shared_subsequences: [
        {
          id: 'm-1',
          steps_a_range: [0, 0],
          steps_b_range: [0, 0],
          length: 1,
          shared_steps: [{ order: 0, node_id: 'n1', label: 'loadOrder', op: 'read', file: 'src/orders.ts', line: 10 }],
          shared_objects: ['orders'],
          state_changes: [],
          inferred_similarity_only: true
        }
      ],
      first_divergence: {
        step_index_a: 1,
        step_index_b: 0,
        reason: 'Luồng A ghi audit, luồng B chỉ đọc.'
      },
      divergences: [
        {
          step_index_a: 1,
          step_index_b: 0,
          reason: 'Luồng A ghi audit, luồng B chỉ đọc.'
        }
      ],
      truncated: false,
      limits: { max_steps: 200, max_pairs: 50 }
    }

    const trace = vi
      .fn()
      .mockRejectedValueOnce(new Error('Mất kết nối trace'))
      .mockResolvedValueOnce(motifsPayload)

    installNexgraph({ graph: { trace } })

    render(
      <FlowMotifsPanel
        projectId="p1"
        flows={FLOW_LIST.flows}
        initialFlowAId={1}
        onOpenCode={() => {}}
        onOpenNode={() => {}}
      />
    )

    expect(await screen.findByRole('alert')).toHaveTextContent('Mất kết nối trace')
    await user.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(await screen.findByText('Luồng A ghi audit, luồng B chỉ đọc.')).toBeInTheDocument()
    expect(trace).toHaveBeenCalledTimes(2)
  })

  it('FlowsView chuyển sang chế độ So sánh 2 luồng và truyền danh sách luồng đầy đủ', async () => {
    const user = userEvent.setup()
    installNexgraph({
      graph: {
        flows: vi.fn(async () => FLOW_LIST),
        flow: vi.fn(async (_pid: string, id: number) => (id === 1 ? DETAIL_A : DETAIL_B))
      }
    })

    render(<FlowsView projectId="p1" onOpenCode={() => {}} onOpenNode={() => {}} />)
    await screen.findByText('flowA_updateOrder')

    await user.click(screen.getByRole('tab', { name: 'So sánh 2 luồng' }))
    expect(await screen.findByText('Chỉ tương đồng cấu trúc suy luận')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: /Đoạn chung #1/ })).toBeInTheDocument())
  })

  it('báo rõ khi dự án có ít hơn 2 luồng', async () => {
    const single: FlowSummary[] = [FLOW_LIST.flows[0]]
    render(
      <FlowMotifsPanel
        projectId="p1"
        flows={single}
        onOpenCode={() => {}}
        onOpenNode={() => {}}
      />
    )
    expect(await screen.findByText(/Cần ít nhất 2 luồng để so sánh/)).toBeInTheDocument()
  })
})
