import { describe, expect, it } from 'vitest'
import type { DbDependencyEdge, DbDependencyOrder, DbDependencyTable } from '@nexgraph/contracts/db-types'
import { dependencyOrderToText, DEPENDENCY_TABLE_CAP, filterDependencyOrder } from './dependencyView'

function t(label: string, rank: number, over: Partial<DbDependencyTable> = {}): DbDependencyTable {
  const schema = over.schema ?? 'public'
  return {
    id: `db:${schema}.${label}`,
    label,
    schema,
    full_name: `${schema}.${label}`,
    kind: 'table',
    rank,
    fan_in: 0,
    fan_out: 0,
    in_cycle: false,
    cycle: null,
    self_reference: false,
    ...over
  }
}

function e(from: DbDependencyTable, to: DbDependencyTable): DbDependencyEdge {
  return { id: `dep:${from.id}>${to.id}`, from: from.id, to: to.id, columns: ['x'], on_delete: ['NO ACTION'], in_cycle: false }
}

function orderOf(tables: DbDependencyTable[], edges: DbDependencyEdge[], over: Partial<DbDependencyOrder> = {}): DbDependencyOrder {
  const ranks: string[][] = []
  for (const table of tables) (ranks[table.rank] ??= []).push(table.id)
  return {
    status: 'ready',
    tables,
    edges,
    ranks,
    create_order: tables.map((x) => x.id),
    drop_order: [...tables].reverse().map((x) => x.id),
    cycles: [],
    stats: { tables: tables.length, edges: edges.length, ranks: ranks.length, cycles: 0, self_references: 0, views_skipped: 0 },
    ...over
  }
}

const User = t('User', 0, { fan_in: 2 })
const Order = t('Order', 1, { fan_in: 1, fan_out: 1 })
const Cart = t('Cart', 1, { fan_out: 1 })
const Invoice = t('invoices', 2, { schema: 'billing', fan_out: 1 })
const ORDER = orderOf([User, Order, Cart, Invoice], [e(Order, User), e(Cart, User), e(Invoice, Order)])

describe('lọc góc nhìn Phụ thuộc', () => {
  it('không lọc thì giữ nguyên tất cả', () => {
    const view = filterDependencyOrder(ORDER, { schemaFilter: null, query: '', selectedId: null })
    expect(view.tables).toHaveLength(4)
    expect(view.edges).toHaveLength(3)
    expect([view.total, view.hidden]).toEqual([4, 0])
  })

  it('lọc theo schema và từ khoá; đường chỉ giữ khi cả hai đầu còn hiện', () => {
    const bySchema = filterDependencyOrder(ORDER, { schemaFilter: 'billing', query: '', selectedId: null })
    expect(bySchema.tables.map((x) => x.label)).toEqual(['invoices'])
    expect(bySchema.edges).toEqual([])
    const byQuery = filterDependencyOrder(ORDER, { schemaFilter: null, query: '  order ', selectedId: null })
    expect(byQuery.tables.map((x) => x.label)).toEqual(['Order'])
    expect(byQuery.edges).toEqual([])
    // "r" khớp User, Order, Cart nhưng không khớp billing.invoices: đường invoices -> Order biến mất cùng bảng đó.
    const partial = filterDependencyOrder(ORDER, { schemaFilter: null, query: 'r', selectedId: null })
    expect(partial.tables.map((x) => x.label)).toEqual(['User', 'Order', 'Cart'])
    expect(partial.edges.map((x) => x.from)).toEqual([Order.id, Cart.id])
    // Từ khoá khớp cả tên schema.
    expect(filterDependencyOrder(ORDER, { schemaFilter: null, query: 'billing', selectedId: null }).tables.map((x) => x.label)).toEqual(['invoices'])
  })

  it('hạng giữ nguyên theo toàn lược đồ khi lọc', () => {
    const view = filterDependencyOrder(ORDER, { schemaFilter: 'billing', query: '', selectedId: null })
    expect(view.tables[0].rank).toBe(2)
  })

  it('vượt giới hạn: lấy vùng lân cận của bảng đang chọn trước, rồi bảng nhiều bảng khác phụ thuộc nhất', () => {
    const hubs = Array.from({ length: 6 }, (_, i) => t(`H${i}`, 0, { fan_in: 10 - i }))
    const leaf = t('Leaf', 1)
    const far = t('Far', 0, { fan_in: 0 })
    const tables = [...hubs, leaf, far]
    const order = orderOf(tables, [e(leaf, hubs[5])])

    const noSelection = filterDependencyOrder(order, { schemaFilter: null, query: '', selectedId: null, cap: 3 })
    expect(noSelection.tables.map((x) => x.label).sort()).toEqual(['H0', 'H1', 'H2'])
    expect([noSelection.total, noSelection.hidden]).toEqual([8, 5])

    const focused = filterDependencyOrder(order, { schemaFilter: null, query: '', selectedId: leaf.id, cap: 3 })
    // Leaf và bảng cha H5 trước, chỗ còn lại lấy bảng nhiều phụ thuộc nhất (H0).
    expect(focused.tables.map((x) => x.label).sort()).toEqual(['H0', 'H5', 'Leaf'])
    expect(focused.edges.map((x) => x.id)).toEqual([e(leaf, hubs[5]).id])
  })

  it('giới hạn mặc định là 150 bảng', () => {
    expect(DEPENDENCY_TABLE_CAP).toBe(150)
    const many = Array.from({ length: 160 }, (_, i) => t(`T${i}`, 0))
    const view = filterDependencyOrder(orderOf(many, []), { schemaFilter: null, query: '', selectedId: null })
    expect([view.tables.length, view.hidden]).toEqual([150, 10])
  })
})

describe('bản sao chép thứ tự', () => {
  it('thứ tự tạo: đánh số, bảng cha trước', () => {
    expect(dependencyOrderToText(ORDER, 'create')).toBe(['Thứ tự tạo bảng (bảng cha trước)', '1. User', '2. Order', '3. Cart', '4. billing.invoices'].join('\n'))
  })

  it('thứ tự xoá: bảng con trước', () => {
    expect(dependencyOrderToText(ORDER, 'drop')).toBe(['Thứ tự xoá bảng (bảng con trước)', '1. billing.invoices', '2. Cart', '3. Order', '4. User'].join('\n'))
  })

  it('có vòng khoá ngoại thì thêm lưu ý tạo bảng rồi ALTER TABLE', () => {
    const a = t('A', 0, { in_cycle: true, cycle: 0 })
    const b = t('B', 0, { in_cycle: true, cycle: 0 })
    const text = dependencyOrderToText(orderOf([a, b], [e(a, b), e(b, a)], { cycles: [[a.id, b.id]] }), 'create')
    expect(text).toContain('Vòng khoá ngoại: A → B → A. Hãy tạo bảng trước rồi thêm ràng buộc khoá ngoại bằng ALTER TABLE.')
  })
})
