// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import { Position, ReactFlowProvider, type Edge, type EdgeProps, type Node, type NodeProps } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import type { DbConceptualEntity, DbConceptualRelationship } from '@nexgraph/contracts/db-types'
import { ConceptualRelEdge } from './ConceptualRelEdge'
import { UmlClassNode } from './UmlClassNode'
import type { ConceptualEdgeData } from './lib/conceptualLayout'
import type { UmlClassData } from './lib/umlLayout'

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

function renderEdge(rel: DbConceptualRelationship, notation: ConceptualEdgeData['notation']) {
  const data: ConceptualEdgeData = { relationship: rel, selfLoop: false, highlighted: false, fromLabel: 'Order', toLabel: 'User', notation }
  const props = {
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
  return render(
    <svg>
      <ConceptualRelEdge {...props} />
    </svg>
  )
}

describe('đường kết hợp UML', () => {
  it('đổi bản số sang ký pháp UML ở nhãn hai đầu và ở mô tả đường nối', () => {
    const { container } = renderEdge(relationship(), 'uml')
    expect(container.querySelector('[data-end="from"]')?.textContent).toBe('*')
    expect(container.querySelector('[data-end="to"]')?.textContent).toBe('1')
    expect(container.querySelector('title')?.textContent).toBe('Order * — 1 User')
  })

  it('giữ 0..1 nguyên văn, N-N hai đầu đều là *', () => {
    const { container } = renderEdge(relationship({ from_card: '0..1', to_card: '0..1' }), 'uml')
    expect(container.querySelector('[data-end="from"]')?.textContent).toBe('0..1')
    expect(container.querySelector('[data-end="to"]')?.textContent).toBe('0..1')
    const nn = renderEdge(relationship({ kind: 'many_to_many', from_card: '0..*', to_card: '0..*', via: 'OrderTag', inferred: true }), 'uml')
    expect([...nn.container.querySelectorAll('.db-concept-card')].map((n) => n.textContent)).toEqual(['*', '*'])
  })

  it('ký pháp erd (hoặc không khai báo) giữ nguyên 1..1 và 0..*', () => {
    for (const notation of ['erd', undefined] as const) {
      const { container, unmount } = renderEdge(relationship(), notation)
      expect(container.querySelector('[data-end="from"]')?.textContent).toBe('0..*')
      expect(container.querySelector('[data-end="to"]')?.textContent).toBe('1..1')
      unmount()
    }
  })
})

describe('lớp UML của một bảng', () => {
  const entity: DbConceptualEntity = {
    id: 'db:public.Order',
    label: 'Order',
    schema: 'public',
    full_name: 'public.Order',
    kind: 'table',
    key: ['id'],
    attributes: ['status']
  }

  function renderNode(data: UmlClassData) {
    return render(
      <ReactFlowProvider>
        <UmlClassNode {...({ data, selected: false } as unknown as NodeProps<Node<UmlClassData>>)} />
      </ReactFlowProvider>
    )
  }

  it('tiền kiểu, tên lớp, thuộc tính kèm kiểu và {PK} cho khoá chính', () => {
    const { container } = renderNode({
      entity,
      rows: [
        { name: 'id', type: 'uuid', isKey: true },
        { name: 'status', type: 'varchar(20)', isKey: false },
        { name: 'note', type: '', isKey: false }
      ],
      hiddenCount: 0,
      selected: false
    })
    expect(container.querySelector('.db-uml-stereo')?.textContent).toBe('«table»')
    expect(screen.getByText('Order').getAttribute('title')).toBe('public.Order')
    const rows = [...container.querySelectorAll('.db-uml-row')].map((li) => li.textContent)
    expect(rows).toEqual(['+id : uuid {PK}', '+status : varchar(20)', '+note'])
    expect(container.querySelectorAll('.db-uml-row.is-key')).toHaveLength(1)
    expect(container.querySelector('.db-uml-more')).toBeNull()
  })

  it('có thuộc tính bị ẩn thì thêm "+ N thuộc tính nữa"; view mang tiền kiểu «view»; chọn thì tô điểm nhấn', () => {
    const { container } = renderNode({ entity: { ...entity, kind: 'view' }, rows: [{ name: 'id', type: 'uuid', isKey: true }], hiddenCount: 5, selected: true })
    expect(screen.getByText('+ 5 thuộc tính nữa')).toBeInTheDocument()
    expect(container.querySelector('.db-uml-stereo')?.textContent).toBe('«view»')
    expect(container.querySelector('.db-uml-node')?.classList.contains('is-selected')).toBe(true)
  })

  it('lớp chưa có cột nào hiện dòng báo thay vì ngăn thuộc tính rỗng', () => {
    const { container } = renderNode({ entity: { ...entity, key: [], attributes: [] }, rows: [], hiddenCount: 0, selected: false })
    expect(screen.getByText('Chưa có thông tin cột')).toBeInTheDocument()
    expect(container.querySelector('.db-uml-rows')).toBeNull()
  })
})
