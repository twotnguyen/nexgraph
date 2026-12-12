import { describe, expect, it } from 'vitest'
import type { ElkNode } from 'elkjs/lib/elk-api'
import type { DbConceptualEntity, DbConceptualRelationship } from '@nexgraph/contracts/db-types'
import {
  CONCEPT_HEADER_H,
  CONCEPT_MAX_ROWS,
  CONCEPT_MORE_H,
  CONCEPT_NODE_W,
  CONCEPT_PAD_B,
  CONCEPT_ROW_H,
  buildConceptualElkGraph,
  buildConceptualFlow,
  layoutConceptual,
  measureEntity,
  pickHandles
} from './conceptualLayout'

function entity(name: string, key: string[], attributes: string[]): DbConceptualEntity {
  return { id: `db:public.${name}`, label: name, schema: 'public', full_name: `public.${name}`, kind: 'table', key, attributes }
}

function rel(from: string, to: string, over: Partial<DbConceptualRelationship> = {}): DbConceptualRelationship {
  return {
    id: `rel:${from}>${to}`,
    from: `db:public.${from}`,
    to: `db:public.${to}`,
    from_card: '0..*',
    to_card: '1..1',
    kind: 'one_to_many',
    via: 'x',
    junction: null,
    on_delete: null,
    self_reference: from === to,
    inferred: false,
    ...over
  }
}

describe('đo kích thước thực thể', () => {
  it('khoá hiện trước thuộc tính, chiều cao theo số dòng', () => {
    const m = measureEntity(entity('User', ['id'], ['email', 'name']))
    expect(m.rows).toEqual([
      { name: 'id', isKey: true },
      { name: 'email', isKey: false },
      { name: 'name', isKey: false }
    ])
    expect(m.hiddenCount).toBe(0)
    expect(m.width).toBe(CONCEPT_NODE_W)
    expect(m.height).toBe(CONCEPT_HEADER_H + 3 * CONCEPT_ROW_H + CONCEPT_PAD_B)
  })

  it('quá nhiều thuộc tính thì cắt ở giới hạn dòng và thêm một dòng "nữa"', () => {
    const attrs = Array.from({ length: 12 }, (_, i) => `a${i}`)
    const m = measureEntity(entity('Wide', ['id'], attrs))
    expect(m.rows).toHaveLength(CONCEPT_MAX_ROWS)
    expect(m.hiddenCount).toBe(13 - CONCEPT_MAX_ROWS)
    expect(m.height).toBe(CONCEPT_HEADER_H + CONCEPT_MAX_ROWS * CONCEPT_ROW_H + CONCEPT_MORE_H + CONCEPT_PAD_B)
  })

  it('thực thể không có cột vẫn có chiều cao dương', () => {
    expect(measureEntity(entity('Empty', [], [])).height).toBeGreaterThan(CONCEPT_HEADER_H)
  })
})

describe('bố cục ELK', () => {
  const user = entity('User', ['id'], [])
  const order = entity('Order', ['id'], [])

  it('dựng đồ thị ELK vuông góc, bỏ cạnh tự tham chiếu và cạnh trỏ ra ngoài tập', () => {
    const sizes = new Map([user, order].map((e) => [e.id, measureEntity(e)]))
    const graph = buildConceptualElkGraph([user, order], [rel('Order', 'User'), rel('Order', 'Order'), rel('Order', 'Ghost')], sizes)
    expect(graph.layoutOptions?.['elk.edgeRouting']).toBe('ORTHOGONAL')
    expect(graph.children?.map((c) => c.id)).toEqual([user.id, order.id])
    expect(graph.edges).toEqual([{ id: 'rel:Order>User', sources: [order.id], targets: [user.id] }])
  })

  it('trả toạ độ do ELK tính, kèm kích thước đã đo; rỗng thì không gọi ELK', async () => {
    let calls = 0
    const runner = async (graph: ElkNode): Promise<ElkNode> => {
      calls += 1
      return { ...graph, children: (graph.children ?? []).map((c, i) => ({ ...c, x: i * 400, y: 10 })) }
    }
    expect(await layoutConceptual([], [], runner)).toEqual({})
    expect(calls).toBe(0)
    const boxes = await layoutConceptual([user, order], [rel('Order', 'User')], runner)
    expect(boxes[order.id]).toMatchObject({ x: 400, y: 10, width: CONCEPT_NODE_W })
  })
})

describe('chọn cạnh gắn dây', () => {
  const left = { x: 0, width: 200 }
  const right = { x: 400, width: 200 }
  it('bên trái nối sang bên phải và ngược lại', () => {
    expect(pickHandles(left, right, false)).toEqual({ sourceHandle: 'sr', targetHandle: 'tl' })
    expect(pickHandles(right, left, false)).toEqual({ sourceHandle: 'sl', targetHandle: 'tr' })
  })
  it('cùng cột hoặc tự tham chiếu thì cùng nối ở bên phải', () => {
    expect(pickHandles(left, { x: 100, width: 200 }, false)).toEqual({ sourceHandle: 'sr', targetHandle: 'tr' })
    expect(pickHandles(left, left, true)).toEqual({ sourceHandle: 'sr', targetHandle: 'tr' })
  })
})

describe('phần tử React Flow', () => {
  const user = entity('User', ['id'], ['email'])
  const order = entity('Order', ['id'], [])
  const boxes = {
    [user.id]: { x: 0, y: 0, width: CONCEPT_NODE_W, height: 100 },
    [order.id]: { x: 400, y: 0, width: CONCEPT_NODE_W, height: 100 }
  }

  it('mỗi thực thể một node, mỗi quan hệ một cạnh, đánh dấu thực thể đang chọn và cạnh liên quan', () => {
    const flow = buildConceptualFlow({
      entities: [user, order],
      relationships: [rel('User', 'Order')],
      boxes,
      selectedId: user.id
    })
    expect(flow.nodes.map((n) => [n.id, n.type, (n.data as { selected: boolean }).selected])).toEqual([
      [user.id, 'conceptualEntity', true],
      [order.id, 'conceptualEntity', false]
    ])
    const [edge] = flow.edges
    expect(edge).toMatchObject({ type: 'conceptualRel', source: user.id, target: order.id, sourceHandle: 'sr', targetHandle: 'tl' })
    expect((edge.data as { highlighted: boolean }).highlighted).toBe(true)
  })

  it('bỏ qua phần tử thiếu toạ độ thay vì vẽ ở gốc', () => {
    const flow = buildConceptualFlow({ entities: [user, order], relationships: [rel('User', 'Order')], boxes: { [user.id]: boxes[user.id] }, selectedId: null })
    expect(flow.nodes).toHaveLength(1)
    expect(flow.edges).toHaveLength(0)
  })
})
