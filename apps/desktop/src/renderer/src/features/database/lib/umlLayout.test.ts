import { describe, expect, it, vi } from 'vitest'
import type { DbConceptualEntity, DbConceptualRelationship, DbTable, DbTableKind } from '@nexgraph/contracts/db-types'
import {
  buildUmlFlow,
  layoutUml,
  measureUmlClass,
  umlMultiplicity,
  UML_HEADER_H,
  UML_MAX_ROWS,
  UML_MORE_H,
  UML_NODE_W,
  UML_PAD_B,
  UML_ROW_H
} from './umlLayout'

function entity(id: string, key: string[], attributes: string[], kind: DbTableKind = 'table'): DbConceptualEntity {
  const name = id.replace('db:public.', '')
  return { id, label: name, schema: 'public', full_name: `public.${name}`, kind, key, attributes }
}

function table(id: string, columns: [string, string][]): DbTable {
  const name = id.replace('db:public.', '')
  return {
    id,
    node_id: id,
    schema: 'public',
    name,
    full_name: `public.${name}`,
    kind: 'table',
    source: 'sql',
    file: 'db/schema.sql',
    line_start: 1,
    line_end: 9,
    description: null,
    columns: columns.map(([n, t], order) => ({
      id: `${id}.${n}`,
      name: n,
      data_type: t,
      is_pk: n === 'id',
      is_fk: false,
      is_unique: false,
      is_nullable: true,
      default_value: null,
      order
    })),
    indexes: [],
    has_cascade_in: false
  }
}

const orders = entity('db:public.orders', ['id'], ['total', 'note', 'mystery'])
const customers = entity('db:public.customers', ['id'], ['email'])
const tables = new Map<string, DbTable>([
  [
    'db:public.orders',
    table('db:public.orders', [['id', 'uuid'], ['total', 'numeric(10,2)'], ['note', ' text '], ['mystery', 'UNKNOWN']])
  ],
  ['db:public.customers', table('db:public.customers', [['id', 'uuid'], ['email', 'varchar(255)']])]
])

describe('umlMultiplicity', () => {
  it('viết gọn bản số ERD theo ký pháp UML', () => {
    expect(umlMultiplicity('1..1')).toBe('1')
    expect(umlMultiplicity('0..*')).toBe('*')
    expect(umlMultiplicity('0..1')).toBe('0..1')
    expect(umlMultiplicity('1..*')).toBe('1..*')
    expect(umlMultiplicity('2..5')).toBe('2..5')
  })
})

describe('measureUmlClass', () => {
  it('khoá trước, thuộc tính sau, kèm kiểu; kiểu unknown thì để trống', () => {
    const measured = measureUmlClass(orders, tables)
    expect(measured.rows).toEqual([
      { name: 'id', type: 'uuid', isKey: true },
      { name: 'total', type: 'numeric(10,2)', isKey: false },
      { name: 'note', type: 'text', isKey: false },
      { name: 'mystery', type: '', isKey: false }
    ])
    expect(measured.hiddenCount).toBe(0)
    expect(measured.width).toBe(UML_NODE_W)
    expect(measured.height).toBe(UML_HEADER_H + 4 * UML_ROW_H + UML_PAD_B)
  })

  it('gộp phần thừa thành dòng "thêm" và tính cả dòng đó vào chiều cao', () => {
    const wide = entity('db:public.wide', ['id'], Array.from({ length: 12 }, (_, i) => `c${i}`))
    const measured = measureUmlClass(wide, new Map())
    expect(measured.rows).toHaveLength(UML_MAX_ROWS)
    expect(measured.hiddenCount).toBe(13 - UML_MAX_ROWS)
    expect(measured.height).toBe(UML_HEADER_H + UML_MAX_ROWS * UML_ROW_H + UML_MORE_H + UML_PAD_B)
  })

  it('không có bảng để tra thì vẫn có thuộc tính, chỉ thiếu kiểu; lớp rỗng vẫn cao một dòng', () => {
    expect(measureUmlClass(customers, new Map()).rows.map((r) => r.type)).toEqual(['', ''])
    expect(measureUmlClass(entity('db:public.empty', [], []), new Map()).height).toBe(UML_HEADER_H + UML_ROW_H + UML_PAD_B)
  })
})

const rel: DbConceptualRelationship = {
  id: 'rel:orders>customers',
  from: 'db:public.orders',
  to: 'db:public.customers',
  from_card: '0..*',
  to_card: '1..1',
  kind: 'one_to_many',
  via: 'customer_id',
  junction: null,
  on_delete: 'NO ACTION',
  self_reference: false,
  inferred: false
}

describe('layoutUml', () => {
  it('đưa kích thước đo theo UML (không phải ERD) cho ELK và trả hộp có cùng kích thước', async () => {
    const runner = vi.fn(async (graph: { children?: { id: string; width?: number; height?: number }[] }) => ({
      ...graph,
      children: (graph.children ?? []).map((c, i) => ({ ...c, x: i * 400, y: 10 }))
    }))
    const boxes = await layoutUml([orders, customers], [rel], tables, [], runner as never)
    const sent = runner.mock.calls[0][0] as { children: { id: string; width: number; height: number }[] }
    expect(sent.children.find((c) => c.id === orders.id)).toMatchObject({
      width: UML_NODE_W,
      height: UML_HEADER_H + 4 * UML_ROW_H + UML_PAD_B
    })
    expect(boxes[customers.id]).toEqual({ x: 400, y: 10, width: UML_NODE_W, height: UML_HEADER_H + 2 * UML_ROW_H + UML_PAD_B })
  })

  it('không có thực thể thì không gọi ELK', async () => {
    const runner = vi.fn()
    expect(await layoutUml([], [], tables, [], runner as never)).toEqual({})
    expect(runner).not.toHaveBeenCalled()
  })
})

describe('buildUmlFlow', () => {
  const boxes = {
    [orders.id]: { x: 0, y: 0, width: UML_NODE_W, height: 140 },
    [customers.id]: { x: 400, y: 0, width: UML_NODE_W, height: 100 }
  }

  it('tạo nút umlClass và dây ký pháp uml, tô điểm nhấn cho thực thể đang chọn', () => {
    const flow = buildUmlFlow({ entities: [orders, customers], relationships: [rel], boxes, selectedId: orders.id, tablesById: tables })
    expect(flow.nodes.map((n) => [n.id, n.type, (n.data as { selected: boolean }).selected])).toEqual([
      [orders.id, 'umlClass', true],
      [customers.id, 'umlClass', false]
    ])
    expect(flow.edges).toHaveLength(1)
    expect(flow.edges[0]).toMatchObject({ type: 'conceptualRel', source: orders.id, target: customers.id, sourceHandle: 'sr', targetHandle: 'tl' })
    expect(flow.edges[0].data).toMatchObject({ notation: 'uml', highlighted: true, fromLabel: 'orders', toLabel: 'customers' })
  })

  it('bỏ nút chưa được đặt và dây có đầu thiếu', () => {
    const flow = buildUmlFlow({
      entities: [orders, customers],
      relationships: [rel],
      boxes: { [orders.id]: boxes[orders.id] },
      selectedId: null,
      tablesById: tables
    })
    expect(flow.nodes.map((n) => n.id)).toEqual([orders.id])
    expect(flow.edges).toEqual([])
  })
})
