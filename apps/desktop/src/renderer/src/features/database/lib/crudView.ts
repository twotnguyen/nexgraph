import type { DbCrudCell, DbCrudMatrix, DbCrudOp, DbCrudRow, DbCrudTable } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'

/** Giới hạn chế độ khám phá (kế hoạch mục 3.4): 200 hàng × 60 cột; vượt thì chỉ vẽ phần đầu và nói rõ còn ẩn bao nhiêu. */
export const CRUD_ROW_CAP = 200
export const CRUD_COLUMN_CAP = 60

/** Dưới ngưỡng này, liên kết chỉ khớp theo tên (không neo ORM/SQL) nên ô được gắn nhãn "suy ra, chắc chắn thấp". */
export const CRUD_WEAK_SCORE = 0.8

export const CRUD_OPS: readonly DbCrudOp[] = ['C', 'R', 'U', 'D', 'W']

/** Nghĩa của từng chữ cái, dùng cho chú giải và tooltip (hàm để đổi theo ngôn ngữ ngay lúc vẽ). */
export const CRUD_OP_LABEL: Record<DbCrudOp, () => string> = {
  C: () => tr('Tạo'),
  R: () => tr('Đọc'),
  U: () => tr('Sửa'),
  D: () => tr('Xoá'),
  W: () => tr('Ghi chung (chưa phân loại được)')
}

export interface CrudViewOptions {
  /** Id các bảng còn lại sau bộ lọc tìm kiếm và schema của thanh công cụ. */
  visibleTableIds: ReadonlySet<string>
  /** Hiện cả bảng chưa có mã nào truy cập (mặc định ẩn để ma trận không loãng). */
  showUncovered: boolean
  rowCap?: number
  columnCap?: number
}

export interface CrudView {
  columns: DbCrudTable[]
  rows: DbCrudRow[]
  /** Số cột/hàng thoả bộ lọc trước khi áp giới hạn. */
  columnsTotal: number
  rowsTotal: number
  /** Số bảng thoả bộ lọc nhưng chưa có mã nào truy cập (ẩn khi `showUncovered` tắt). */
  uncovered: number
}

/**
 * Chọn cột và hàng để vẽ. Hàng không chạm cột nào đang hiện thì bỏ, nên lọc theo schema hay từ khoá cũng thu gọn cả hàng
 * lẫn cột. Thứ tự giữ nguyên như engine trả (cột theo lược đồ, hàng theo tệp/tên) để ma trận không "nhảy" khi lọc.
 */
export function buildCrudView(matrix: DbCrudMatrix, options: CrudViewOptions): CrudView {
  const rowCap = options.rowCap ?? CRUD_ROW_CAP
  const columnCap = options.columnCap ?? CRUD_COLUMN_CAP
  const inFilter = matrix.tables.filter((t) => options.visibleTableIds.has(t.id))
  const uncovered = inFilter.filter((t) => !t.covered).length
  const wanted = inFilter.filter((t) => t.covered || options.showUncovered)
  const columns = wanted.slice(0, columnCap)
  const columnIds = new Set(wanted.map((t) => t.id))
  const rows = matrix.rows.filter((row) => Object.keys(row.cells).some((tableId) => columnIds.has(tableId)))
  return { columns, rows: rows.slice(0, rowCap), columnsTotal: wanted.length, rowsTotal: rows.length, uncovered }
}

/** Tên hiển thị của hàng: hàng gộp không rõ tệp/khối có nhãn rỗng thì nói thẳng thay vì để ô trống. */
export function rowTitle(row: DbCrudRow): string {
  if (row.label) return row.label
  return row.kind === 'block' ? tr('(chưa thuộc khối kiến trúc nào)') : tr('(không rõ tệp)')
}

/** Tên ngắn để vẽ ở đầu hàng: hàng theo tệp chỉ hiện tên tệp (đường dẫn đầy đủ để ở tooltip). */
export function rowShortTitle(row: DbCrudRow): string {
  if (row.kind !== 'file' || !row.label) return rowTitle(row)
  return fileName(row.label)
}

export function fileName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1) || path
}

export type CrudAction = 'read' | 'write' | 'readWrite'

export function cellAction(ops: readonly DbCrudOp[]): CrudAction {
  const reads = ops.includes('R')
  const writes = ops.some((op) => op !== 'R')
  if (reads && writes) return 'readWrite'
  return writes ? 'write' : 'read'
}

/** Nhãn đọc cho trình đọc màn hình, ví dụ "OrdersService ghi vào Order: Tạo, Sửa" (không chỉ dựa vào màu hay chữ cái). */
export function cellAriaLabel(row: DbCrudRow, table: DbCrudTable, cell: DbCrudCell): string {
  const action = cellAction(cell.ops)
  const verb = action === 'read' ? tr('đọc') : action === 'write' ? tr('ghi vào') : tr('đọc và ghi')
  const label = tr('{row} {action} {table}: {ops}', {
    row: rowTitle(row),
    action: verb,
    table: table.label,
    ops: cell.ops.map((op) => CRUD_OP_LABEL[op]()).join(', ')
  })
  // `aria-label` thay nội dung nút, nên dấu `~` trên mặt nút không tới được trình đọc màn hình nếu không nói thành lời.
  return isWeakCell(cell) ? tr('{label} (suy ra từ tên, chắc chắn thấp)', { label }) : label
}

export function isWeakCell(cell: DbCrudCell): boolean {
  return cell.score < CRUD_WEAK_SCORE
}
