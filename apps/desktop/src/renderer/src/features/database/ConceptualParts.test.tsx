// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import { Position, ReactFlowProvider, type EdgeProps, type Edge, type Node, type NodeProps } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import type { DbConceptualEntity, DbConceptualRelationship } from '@nexgraph/contracts/db-types'
import { ConceptualEntityNode } from './ConceptualEntityNode'
import { ConceptualRelEdge, relationshipLabel } from './ConceptualRelEdge'
import type { ConceptualEdgeData, ConceptualEntityData } from './lib/conceptualLayout'

function relationship(over: Partial<DbConceptualRelationship> = {}): DbConceptualRelationship {
  return {
    id: 'rel:1',
    from: 'db:public.Order',
    to: 'db:public.User',
    from_card: '0..*',
    to_card: '1..1',
    kind: 'one_to_many',
    via: 'userID',
    junction: null,
    on_delete: 'RESTRICT',
    self_reference: false,
    inferred: false,
    ...over
  }
}

function edgeProps(data: ConceptualEdgeData): EdgeProps<Edge<ConceptualEdgeData>> {
  return {
    id: 'e1',
    source: 'a',
    target: 'b',
    sourceX: 0,
    sourceY: 40,
    targetX: 300,
    targetY: 120,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    data
  } as unknown as EdgeProps<Edge<ConceptualEdgeData>>
}

function edgeData(rel: DbConceptualRelationship, over: Partial<ConceptualEdgeData> = {}): ConceptualEdgeData {
  return { relationship: rel, selfLoop: false, highlighted: false, fromLabel: 'Order', toLabel: 'User', ...over }
}

describe('đường quan hệ ERD khái niệm', () => {
  it('ghi bản số ở hai đầu đúng phía và tên cột khoá ngoại ở giữa', () => {
    const { container } = render(
      <svg>
        <ConceptualRelEdge {...edgeProps(edgeData(relationship()))} />
      </svg>
    )
    const from = container.querySelector('[data-end="from"]')
    const to = container.querySelector('[data-end="to"]')
    expect(from?.textContent).toBe('0..*')
    expect(to?.textContent).toBe('1..1')
    // Đầu bắt đầu ở bên phải bảng con nên nhãn lệch sang phải; đầu đến ở bên trái bảng cha nên lệch sang trái.
    expect(from?.getAttribute('text-anchor')).toBe('start')
    expect(to?.getAttribute('text-anchor')).toBe('end')
    expect(screen.getByText('userID')).toBeInTheDocument()
    expect(container.querySelector('title')?.textContent).toBe('Order 0..* — 1..1 User')
  })

  it('quan hệ N-N suy ra: nét đứt và nhãn "suy ra" nêu bảng trung gian', () => {
    const nn = relationship({ kind: 'many_to_many', from_card: '0..*', to_card: '0..*', via: 'OrderTag', junction: 'db:public.OrderTag', inferred: true })
    const { container } = render(
      <svg>
        <ConceptualRelEdge {...edgeProps(edgeData(nn))} />
      </svg>
    )
    expect(screen.getByText('qua OrderTag (suy ra)')).toBeInTheDocument()
    expect(container.querySelector('.db-concept-edge')?.classList.contains('is-inferred')).toBe(true)
    expect(container.querySelector('path')?.getAttribute('style')).toContain('stroke-dasharray')
  })

  it('đường nối vào thực thể đang chọn được tô điểm nhấn', () => {
    const { container } = render(
      <svg>
        <ConceptualRelEdge {...edgeProps(edgeData(relationship(), { highlighted: true }))} />
      </svg>
    )
    expect(container.querySelector('.db-concept-edge')?.classList.contains('is-highlighted')).toBe(true)
  })

  it('không có dữ liệu thì không vẽ gì', () => {
    const { container } = render(
      <svg>
        <ConceptualRelEdge {...({ ...edgeProps(edgeData(relationship())), data: undefined } as unknown as EdgeProps<Edge<ConceptualEdgeData>>)} />
      </svg>
    )
    expect(container.querySelector('.db-concept-edge')).toBeNull()
  })

  it('nhãn giữa đường là tên cột với quan hệ khai báo', () => {
    expect(relationshipLabel(edgeData(relationship()))).toBe('userID')
  })
})

describe('thực thể ERD khái niệm', () => {
  const entity: DbConceptualEntity = {
    id: 'db:public.Order',
    label: 'Order',
    schema: 'public',
    full_name: 'public.Order',
    kind: 'table',
    key: ['id'],
    attributes: ['status']
  }

  function renderNode(data: ConceptualEntityData) {
    return render(
      <ReactFlowProvider>
        <ConceptualEntityNode {...({ data, selected: false } as unknown as NodeProps<Node<ConceptualEntityData>>)} />
      </ReactFlowProvider>
    )
  }

  it('khoá chính gạch chân, thuộc tính thường không; không có dòng cho khoá ngoại', () => {
    const { container } = renderNode({
      entity,
      rows: [
        { name: 'id', isKey: true },
        { name: 'status', isKey: false }
      ],
      hiddenCount: 0,
      selected: false
    })
    expect(screen.getByText('Order')).toBeInTheDocument()
    expect(container.querySelector('.db-concept-row.is-key')?.textContent).toBe('id')
    expect(container.querySelectorAll('.db-concept-row')).toHaveLength(2)
    expect(container.querySelector('.db-concept-more')).toBeNull()
  })

  it('có thuộc tính bị ẩn thì thêm dòng "+ N thuộc tính nữa"; view có nhãn loại; chọn thì tô điểm nhấn', () => {
    const { container } = renderNode({
      entity: { ...entity, kind: 'view' },
      rows: [{ name: 'id', isKey: true }],
      hiddenCount: 7,
      selected: true
    })
    expect(screen.getByText('+ 7 thuộc tính nữa')).toBeInTheDocument()
    expect(screen.getByText('VIEW')).toBeInTheDocument()
    expect(container.querySelector('.db-concept-node')?.classList.contains('is-selected')).toBe(true)
  })
})
