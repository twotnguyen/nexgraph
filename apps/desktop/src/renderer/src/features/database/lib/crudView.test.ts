import { describe, expect, it } from 'vitest'
import type { DbCrudCell, DbCrudMatrix, DbCrudOp, DbCrudRow, DbCrudTable } from '@nexgraph/contracts/db-types'
import {
  CRUD_COLUMN_CAP,
  CRUD_ROW_CAP,
  buildCrudView,
  cellAction,
  cellAriaLabel,
  isWeakCell,
  rowTitle
} from './crudView'

function table(name: string, covered: boolean, schema = 'public'): DbCrudTable {
  return { id: `db:${schema}.${name}`, label: name, full_name: `${schema}.${name}`, schema, kind: 'table', covered }
}

function cell(ops: DbCrudOp[], score = 0.8): DbCrudCell {
  return { ops, confidence: 'INFERRED', score, ref_count: 1, refs: [{ file: 'a.ts', line: 1, op: ops.join('') }] }
}

function row(id: string, cells: Record<string, DbCrudCell>, over: Partial<DbCrudRow> = {}): DbCrudRow {
  return { id, kind: 'file', label: id, file: id, line: null, block: null, members: 1, cells, ...over }
}

function matrix(tables: DbCrudTable[], rows: DbCrudRow[]): DbCrudMatrix {
  return {
    status: 'ready',
    group: 'file',
    tables,
    rows,
    truncated: false,
    stats: { tables: tables.length, tables_covered: 0, rows: rows.length, cells: 0, reads: 0, writes: 0, unclassified_writes: 0, test_refs_skipped: 0 }
  }
}

const ALL = (m: DbCrudMatrix) => new Set(m.tables.map((t) => t.id))

describe('buildCrudView', () => {
  const m = matrix(
    [table('User', true), table('Order', true), table('Tag', false)],
    [row('a.ts', { 'db:public.Order': cell(['C']) }), row('b.ts', { 'db:public.User': cell(['R']) })]
  )

  it('mặc định chỉ lấy bảng có mã truy cập và đếm bảng chưa phủ', () => {
    const view = buildCrudView(m, { visibleTableIds: ALL(m), showUncovered: false })
    expect(view.columns.map((t) => t.label)).toEqual(['User', 'Order'])
    expect(view.uncovered).toBe(1)
    expect(view.rows.map((r) => r.id)).toEqual(['a.ts', 'b.ts'])
  })

  it('bật showUncovered thêm cột chưa phủ nhưng vẫn giữ thứ tự của engine', () => {
    const view = buildCrudView(m, { visibleTableIds: ALL(m), showUncovered: true })
    expect(view.columns.map((t) => t.label)).toEqual(['User', 'Order', 'Tag'])
  })

  it('lọc theo bảng thu gọn cả cột lẫn hàng: hàng không chạm cột nào đang hiện thì bỏ', () => {
    const view = buildCrudView(m, { visibleTableIds: new Set(['db:public.User']), showUncovered: false })
    expect(view.columns.map((t) => t.label)).toEqual(['User'])
    expect(view.rows.map((r) => r.id)).toEqual(['b.ts'])
    expect(view.rowsTotal).toBe(1)
    expect(view.uncovered).toBe(0)
  })

  it('áp giới hạn hàng và cột nhưng vẫn báo tổng', () => {
    const tables = Array.from({ length: 70 }, (_, i) => table(`t${String(i).padStart(2, '0')}`, true))
    const rows = Array.from({ length: 230 }, (_, i) => row(`f${i}`, { [tables[i % 70].id]: cell(['R']) }))
    const big = matrix(tables, rows)
    const view = buildCrudView(big, { visibleTableIds: ALL(big), showUncovered: false })
    expect(view.columns).toHaveLength(CRUD_COLUMN_CAP)
    expect(view.columnsTotal).toBe(70)
    expect(view.rows).toHaveLength(CRUD_ROW_CAP)
    expect(view.rowsTotal).toBe(230)
  })
})

describe('nhãn ô', () => {
  it('cellAction phân biệt đọc, ghi và đọc-ghi; W tính là ghi', () => {
    expect(cellAction(['R'])).toBe('read')
    expect(cellAction(['C', 'U'])).toBe('write')
    expect(cellAction(['W'])).toBe('write')
    expect(cellAction(['C', 'R'])).toBe('readWrite')
  })

  it('cellAriaLabel nêu hàng, hành động, bảng và từng thao tác bằng lời', () => {
    const r = row('src/o.ts', {})
    expect(cellAriaLabel(r, table('Order', true), cell(['C', 'U']))).toBe('src/o.ts ghi vào Order: Tạo, Sửa')
    expect(cellAriaLabel(r, table('Order', true), cell(['R']))).toBe('src/o.ts đọc Order: Đọc')
    expect(cellAriaLabel(r, table('Order', true), cell(['C', 'R']))).toBe('src/o.ts đọc và ghi Order: Tạo, Đọc')
    // Ô yếu: trình đọc màn hình nghe được rằng chắc chắn thấp, không chỉ thấy dấu `~` trên mặt nút.
    expect(cellAriaLabel(r, table('Order', true), cell(['W'], 0.5))).toBe('src/o.ts ghi vào Order: Ghi chung (chưa phân loại được) (suy ra từ tên, chắc chắn thấp)')
  })

  it('rowTitle thay nhãn rỗng bằng mô tả theo loại hàng', () => {
    expect(rowTitle(row('x', {}, { label: 'src/a.ts' }))).toBe('src/a.ts')
    expect(rowTitle(row('x', {}, { label: '', kind: 'block' }))).toBe('(chưa thuộc khối kiến trúc nào)')
    expect(rowTitle(row('x', {}, { label: '', kind: 'file' }))).toBe('(không rõ tệp)')
  })

  it('isWeakCell: dưới 0,8 là chỉ khớp theo tên', () => {
    expect(isWeakCell(cell(['R'], 0.5))).toBe(true)
    expect(isWeakCell(cell(['R'], 0.8))).toBe(false)
  })
})
