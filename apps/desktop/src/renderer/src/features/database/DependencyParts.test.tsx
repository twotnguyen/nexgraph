// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import { Position, ReactFlowProvider, type Edge, type EdgeProps, type Node, type NodeProps } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import type { DbDependencyEdge, DbDependencyTable } from '@nexgraph/contracts/db-types'
import { DependencyEdge, dependencyEdgeDescription } from './DependencyEdge'
import { DependencyBandNode, DependencyNode } from './DependencyNode'
import type { DepBandData, DepEdgeData, DepNodeData } from './lib/dependencyLayout'

function table(over: Partial<DbDependencyTable> = {}): DbDependencyTable {
  return {
    id: 'db:public.Order',
    label: 'Order',
    schema: 'public',
    full_name: 'public.Order',
    kind: 'table',
    rank: 1,
    fan_in: 3,
    fan_out: 1,
    in_cycle: false,
    cycle: null,
    self_reference: false,
    ...over
  }
}

function dep(over: Partial<DbDependencyEdge> = {}): DbDependencyEdge {
  return { id: 'dep:db:public.Order>db:public.User', from: 'db:public.Order', to: 'db:public.User', columns: ['userID'], on_delete: ['CASCADE', 'RESTRICT'], in_cycle: false, ...over }
}

function edgeData(edge: DbDependencyEdge, over: Partial<DepEdgeData> = {}): DepEdgeData {
  return { edge, highlighted: false, fromLabel: 'Order', toLabel: 'User', ...over }
}

function edgeProps(data: DepEdgeData | undefined): EdgeProps<Edge<DepEdgeData>> {
  return {
    id: 'e1',
    source: 'a',
    target: 'b',
    sourceX: 100,
    sourceY: 200,
    targetX: 100,
    targetY: 40,
    sourcePosition: Position.Top,
    targetPosition: Position.Bottom,
    data
  } as unknown as EdgeProps<Edge<DepEdgeData>>
}

describe('đường phụ thuộc', () => {
  it('mô tả cạnh bằng chữ: bảng con, cột khoá ngoại, bảng cha và hành vi xoá (không chỉ dựa vào màu)', () => {
    const data = edgeData(dep())
    expect(dependencyEdgeDescription(data)).toBe('Order.userID → User (ON DELETE CASCADE / RESTRICT)')
    const { container } = render(
      <svg>
        <DependencyEdge {...edgeProps(data)} />
      </svg>
    )
    expect(container.querySelector('title')?.textContent).toBe('Order.userID → User (ON DELETE CASCADE / RESTRICT)')
    expect(container.querySelector('.db-dep-edge')?.classList.contains('is-cycle')).toBe(false)
    expect(container.querySelector('.db-dep-cycle-label')).toBeNull()
  })

  it('cạnh trong vòng khoá ngoại: nét đứt, đánh dấu và nhãn CYCLE', () => {
    const { container } = render(
      <svg>
        <DependencyEdge {...edgeProps(edgeData(dep({ in_cycle: true })))} />
      </svg>
    )
    const group = container.querySelector('.db-dep-edge')
    expect(group?.classList.contains('is-cycle')).toBe(true)
    expect(group?.getAttribute('data-in-cycle')).toBe('true')
    expect(container.querySelector('.db-dep-cycle-label')?.textContent).toBe('CYCLE')
    expect(container.querySelector('path')?.getAttribute('style')).toContain('stroke-dasharray')
  })

  it('đường chạm bảng đang chọn được tô điểm nhấn và nét đậm hơn; cạnh thường không nét đứt', () => {
    const { container } = render(
      <svg>
        <DependencyEdge {...edgeProps(edgeData(dep(), { highlighted: true }))} />
      </svg>
    )
    expect(container.querySelector('.db-dep-edge')?.classList.contains('is-highlighted')).toBe(true)
    const style = container.querySelector('path')?.getAttribute('style') ?? ''
    expect(style).toContain('stroke-width: 2')
    expect(style).not.toContain('stroke-dasharray')
  })

  it('không có dữ liệu thì không vẽ gì', () => {
    const { container } = render(
      <svg>
        <DependencyEdge {...edgeProps(undefined)} />
      </svg>
    )
    expect(container.querySelector('.db-dep-edge')).toBeNull()
  })
})

function renderNode(data: DepNodeData) {
  return render(
    <ReactFlowProvider>
      <DependencyNode {...({ data, selected: false } as unknown as NodeProps<Node<DepNodeData>>)} />
    </ReactFlowProvider>
  )
}

describe('bảng trong sơ đồ phụ thuộc', () => {
  it('hiện tên và huy hiệu "N in"; mang hạng và id để kiểm thử và trình đọc màn hình', () => {
    const { container } = renderNode({ table: table(), selected: false })
    expect(screen.getByText('Order')).toBeInTheDocument()
    expect(screen.getByText('3 in')).toBeInTheDocument()
    const node = container.querySelector('.db-dep-node')
    expect(node?.getAttribute('data-rank')).toBe('1')
    expect(node?.getAttribute('data-table-id')).toBe('db:public.Order')
    expect(node?.getAttribute('title')).toBe('public.Order')
    expect(node?.classList.contains('is-selected')).toBe(false)
    expect(node?.classList.contains('is-cycle')).toBe(false)
  })

  it('bảng không ai phụ thuộc thì không có huy hiệu; tự tham chiếu có dấu ↺ kèm chú thích', () => {
    const { container } = renderNode({ table: table({ fan_in: 0, self_reference: true }), selected: false })
    expect(container.querySelector('.db-dep-badge')).toBeNull()
    expect(screen.getByLabelText('Tự tham chiếu (không phải vòng khoá ngoại)')).toHaveTextContent('↺')
  })

  it('bảng trong vòng khoá ngoại có nét đứt; bảng đang chọn được tô điểm nhấn', () => {
    const { container } = renderNode({ table: table({ in_cycle: true, cycle: 0 }), selected: true })
    const node = container.querySelector('.db-dep-node')
    expect(node?.classList.contains('is-cycle')).toBe(true)
    expect(node?.classList.contains('is-selected')).toBe(true)
  })

  it('có đủ tám điểm nối ẩn: bốn nguồn (bảng con) và bốn đích (bảng cha)', () => {
    const { container } = renderNode({ table: table(), selected: false })
    const ids = [...container.querySelectorAll('.react-flow__handle')].map((h) => h.getAttribute('data-handleid')).sort()
    expect(ids).toEqual(['sb', 'sl', 'sr', 'st', 'tb', 'tl', 'tr', 'tt'])
  })
})

describe('dải hạng', () => {
  function renderBand(data: DepBandData) {
    return render(<DependencyBandNode {...({ data } as unknown as NodeProps<Node<DepBandData>>)} />)
  }

  it('hạng 0 ghi rõ "tạo trước"; hạng khác chỉ ghi số hạng', () => {
    const first = renderBand({ rank: 0, count: 2 })
    expect(first.container.textContent).toBe('Hạng 0tạo trước')
    first.unmount()
    const second = renderBand({ rank: 2, count: 1 })
    expect(second.container.textContent).toBe('Hạng 2')
  })
})
