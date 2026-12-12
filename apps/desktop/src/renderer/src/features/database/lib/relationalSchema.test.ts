import { describe, expect, it } from 'vitest'
import type { DbColumn, DbRelation, DbTable } from '@nexgraph/contracts/db-types'
import {
  buildRelationalRows,
  relationalAttrText,
  relationalLabel,
  relationalRowText,
  relationalToText
} from './relationalSchema'

function col(table: string, name: string, order: number, over: Partial<DbColumn> = {}): DbColumn {
  return {
    id: `db:${table}.${name}`,
    name,
    data_type: 'text',
    is_pk: false,
    is_fk: false,
    is_unique: false,
    is_nullable: true,
    default_value: null,
    order,
    ...over
  }
}

function table(fullName: string, columns: (name: string, order: number) => DbColumn[]): DbTable {
  const [schema, name] = fullName.split('.')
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
    columns: columns(fullName, 0),
    indexes: [],
    has_cascade_in: false
  }
}

function fk(source: string, column: string): DbRelation {
  return {
    id: `fk:${source}.${column}`,
    source_table_id: `db:${source}`,
    source_column_id: `db:${source}.${column}`,
    source_column_name: column,
    target_table_id: 'db:public.User',
    target_column_id: 'db:public.User.id',
    target_column_name: 'id',
    constraint_name: null,
    on_delete: 'NO ACTION',
    on_update: 'NO ACTION',
    file: null,
    line: null
  }
}

// Cùng ví dụ với test_db_views.py::test_markdown_relational_schema_marks_keys_and_junction_tables.
const order = table('public.Order', (t) => [
  col(t, 'status', 3),
  col(t, 'id', 0, { is_pk: true }),
  col(t, 'userID', 1),
  col(t, 'couponID', 2, { is_fk: true })
])

describe('lược đồ quan hệ', () => {
  it('in đậm khoá chính, gắn # cho khoá ngoại và giữ thứ tự cột theo `order`', () => {
    const [row] = buildRelationalRows([order], [fk('public.Order', 'userID')], new Set())
    expect(relationalRowText(row)).toBe('Order(**id**, #userID, #couponID, status)')
  })

  it('nhận khoá ngoại từ quan hệ dù cột chưa gắn cờ is_fk, và cột vừa PK vừa FK có cả hai dấu', () => {
    expect(relationalAttrText({ name: 'userID', isPk: true, isFk: true })).toBe('**#userID**')
    expect(relationalAttrText({ name: 'note', isPk: false, isFk: false })).toBe('note')
  })

  it('bảng ngoài schema mặc định hiện kèm tên schema', () => {
    expect(relationalLabel({ schema: 'billing', name: 'invoices', full_name: 'billing.invoices' })).toBe('billing.invoices')
    expect(relationalLabel({ schema: 'public', name: 'orders', full_name: 'public.orders' })).toBe('orders')
  })

  it('đánh dấu bảng trung gian và thêm chú thích khi sao chép', () => {
    const link = table('public.ProductCategory', (t) => [col(t, 'productID', 0, { is_fk: true }), col(t, 'categoryID', 1, { is_fk: true })])
    const rows = buildRelationalRows([order, link], [], new Set([link.id]))
    expect(rows.map((r) => r.junction)).toEqual([false, true])
    // Không truyền quan hệ nào nên `userID` chỉ là cột thường; `couponID` có cờ is_fk.
    expect(relationalToText(rows, 'bảng trung gian')).toBe(
      'Order(**id**, userID, #couponID, status)\nProductCategory(#productID, #categoryID)  ← bảng trung gian'
    )
  })
})
