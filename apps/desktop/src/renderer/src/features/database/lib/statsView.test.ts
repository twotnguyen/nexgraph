import { describe, expect, it } from 'vitest'
import type { DbRelation, DbTable } from '@nexgraph/contracts/db-types'
import { buildDbStats, STATS_TOP_N } from './statsView'

function table(fullName: string, columns: string[], over: Partial<DbTable> & { pk?: string } = {}): DbTable {
  const [schema, name] = fullName.split('.')
  const { pk = 'id', ...rest } = over
  return {
    id: `db:${fullName}`,
    node_id: null,
    schema,
    name,
    full_name: fullName,
    kind: 'table',
    source: 'sql',
    file: null,
    line_start: null,
    line_end: null,
    description: null,
    columns: columns.map((c, order) => ({
      id: `db:${fullName}.${c}`,
      name: c,
      data_type: 'text',
      is_pk: c === pk,
      is_fk: false,
      is_unique: false,
      is_nullable: true,
      default_value: null,
      order
    })),
    indexes: [],
    has_cascade_in: false,
    ...rest
  }
}

function fk(source: string, target: string, column = 'x'): DbRelation {
  return {
    id: `fk:${source}.${column}->${target}`,
    source_table_id: `db:${source}`,
    source_column_id: `db:${source}.${column}`,
    source_column_name: column,
    target_table_id: `db:${target}`,
    target_column_id: `db:${target}.id`,
    target_column_name: 'id',
    constraint_name: null,
    on_delete: 'NO ACTION',
    on_update: 'NO ACTION',
    file: null,
    line: null
  }
}

const tables = [
  table('public.users', ['id', 'email', 'name']),
  table('public.orders', ['id', 'user_id', 'coupon_id', 'status', 'total']),
  table('public.items', ['id', 'order_id', 'sku']),
  table('public.coupons', ['id', 'code']),
  table('public.audit', ['message', 'at'], { pk: '' }),
  table('public.v_report', ['user', 'total'], { kind: 'view', pk: '' }),
  table('billing.invoices', ['id', 'order_id'])
]
const relations = [
  fk('public.orders', 'public.users', 'user_id'),
  fk('public.orders', 'public.coupons', 'coupon_id'),
  fk('public.items', 'public.orders', 'order_id'),
  fk('billing.invoices', 'public.orders', 'order_id'),
  fk('public.users', 'public.users', 'invited_by') // tự tham chiếu
]

describe('buildDbStats', () => {
  const stats = buildDbStats(tables, relations)

  it('tổng quan: view tách riêng, trung bình cột chỉ tính bảng, đếm bảng không khoá chính và bảng đứng riêng', () => {
    expect(stats.summary).toEqual({
      tables: 6,
      views: 1,
      columns: 3 + 5 + 3 + 2 + 2 + 2 + 2,
      foreignKeys: 5,
      avgColumns: Math.round(((3 + 5 + 3 + 2 + 2 + 2) / 6) * 10) / 10,
      withoutPk: 1,
      standalone: 1,
      enums: 0,
      indexes: 0,
      indexedForeignKeys: 0
    })
  })

  it('bảng nhiều cột nhất: giảm dần, hoà thì theo tên, bỏ view', () => {
    expect(stats.mostColumns.rows.map((r) => [r.label, r.value])).toEqual([
      ['orders', 5],
      ['items', 3],
      ['users', 3],
      ['audit', 2],
      ['billing.invoices', 2],
      ['coupons', 2]
    ])
    expect(stats.mostColumns.total).toBe(6)
  })

  it('được tham chiếu nhiều nhất: đếm bảng khác nhau, tự tham chiếu không tính', () => {
    expect(stats.mostReferenced.rows.map((r) => [r.label, r.value])).toEqual([
      ['orders', 2],
      ['coupons', 1],
      ['users', 1]
    ])
    expect(stats.mostReferenced.total).toBe(3)
  })

  it('tham chiếu nhiều bảng nhất', () => {
    expect(stats.mostReferencing.rows.map((r) => [r.label, r.value])).toEqual([
      ['orders', 2],
      ['billing.invoices', 1],
      ['items', 1]
    ])
  })

  it('bảng đứng riêng và bảng không khoá chính được liệt kê theo tên; view không bao giờ xuất hiện', () => {
    expect(stats.standalone.rows.map((r) => r.label)).toEqual(['audit'])
    expect(stats.withoutPk.rows.map((r) => r.label)).toEqual(['audit'])
    const all = [stats.mostColumns, stats.mostReferenced, stats.mostReferencing, stats.standalone, stats.withoutPk]
    expect(all.flatMap((s) => s.rows).some((r) => r.label === 'v_report')).toBe(false)
  })

  it('nhãn bỏ schema mặc định nhưng giữ schema khác để không nhập nhằng', () => {
    expect(stats.mostColumns.rows.some((r) => r.label === 'billing.invoices')).toBe(true)
    expect(stats.mostColumns.rows.some((r) => r.label === 'orders')).toBe(true)
  })

  it('khoá ngoại ghép (nhiều cột cùng trỏ một bảng) chỉ tính một lần', () => {
    const composite = buildDbStats(tables, [fk('public.items', 'public.orders', 'a'), fk('public.items', 'public.orders', 'b')])
    expect(composite.mostReferenced.rows).toEqual([{ tableId: 'db:public.orders', label: 'orders', value: 1 }])
    expect(composite.summary.foreignKeys).toBe(2)
  })

  it('quan hệ trỏ ra ngoài phạm vi đang xem bị bỏ, và bảng khi đó đứng riêng', () => {
    const scoped = buildDbStats([tables[1]], relations)
    expect(scoped.summary.foreignKeys).toBe(0)
    expect(scoped.standalone.rows.map((r) => r.label)).toEqual(['orders'])
    expect(scoped.mostReferenced.rows).toEqual([])
  })

  it('cắt ở STATS_TOP_N nhưng vẫn báo tổng số để giao diện nói còn bảng bị ẩn', () => {
    const many = Array.from({ length: STATS_TOP_N + 5 }, (_, i) => table(`public.t${String(i).padStart(2, '0')}`, ['id', ...Array(i).fill('c').map((c, j) => `${c}${j}`)]))
    const result = buildDbStats(many, [])
    expect(result.mostColumns.rows).toHaveLength(STATS_TOP_N)
    expect(result.mostColumns.total).toBe(STATS_TOP_N + 5)
    expect(result.mostColumns.rows[0].label).toBe('t14')
    expect(result.standalone.rows).toHaveLength(STATS_TOP_N)
    expect(result.standalone.total).toBe(STATS_TOP_N + 5)
  })

  it('khoá ngoại tính là có chỉ mục khi cột của nó đứng đầu một chỉ mục hoặc là UNIQUE', () => {
    const items = table('public.items', ['id', 'order_id', 'sku'])
    const indexed = { ...items, indexes: [{ name: 'i1', columns: ['order_id', 'sku'], is_unique: false }] }
    const trailing = { ...items, indexes: [{ name: 'i1', columns: ['sku', 'order_id'], is_unique: false }] }
    const unique = { ...items, columns: items.columns.map((col) => (col.name === 'order_id' ? { ...col, is_unique: true } : col)) }
    const rels = [fk('public.items', 'public.orders', 'order_id')]
    const count = (child: (typeof tables)[number]) => buildDbStats([child, tables[1]], rels).summary.indexedForeignKeys
    expect(count(items)).toBe(0)
    expect(count(indexed)).toBe(1)
    expect(count(trailing)).toBe(0)
    expect(count(unique)).toBe(1)
  })

  it('lược đồ rỗng cho số liệu 0 và không chia cho 0', () => {
    const empty = buildDbStats([], [])
    expect(empty.summary).toEqual({ tables: 0, views: 0, columns: 0, foreignKeys: 0, avgColumns: 0, withoutPk: 0, standalone: 0, enums: 0, indexes: 0, indexedForeignKeys: 0 })
    expect(empty.mostColumns).toEqual({ rows: [], total: 0 })
  })
})
