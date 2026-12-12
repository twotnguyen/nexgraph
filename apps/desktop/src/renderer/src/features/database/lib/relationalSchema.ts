import type { DbRelation, DbTable } from '@nexgraph/contracts/db-types'

/**
 * Lược đồ quan hệ theo ký pháp giáo trình: `SinhVien(MaSV, HoTen, #MaLop)`; khoá chính in đậm (`**MaSV**`),
 * khoá ngoại có tiền tố `#`, cột vừa là khoá chính vừa là khoá ngoại thì cả hai (`**#MaSV**`).
 * Cùng ký pháp với `render_db_markdown` của engine (`analysis/export/db_docs.py`); hai bên có test dùng chung một ví dụ.
 */
export interface RelationalAttr {
  name: string
  isPk: boolean
  isFk: boolean
}

export interface RelationalRow {
  tableId: string
  /** Tên hiển thị: tên bảng, hoặc `schema.bảng` khi schema không phải mặc định. */
  label: string
  attrs: RelationalAttr[]
  /** Bảng trung gian (suy ra từ cấu trúc). */
  junction: boolean
}

const DEFAULT_SCHEMAS = new Set(['public', 'main', 'default', 'dbo'])

export function relationalLabel(table: Pick<DbTable, 'schema' | 'name' | 'full_name'>): string {
  return DEFAULT_SCHEMAS.has(table.schema) ? table.name : table.full_name
}

export function buildRelationalRows(
  tables: readonly DbTable[],
  relations: readonly DbRelation[],
  junctionIds: ReadonlySet<string>
): RelationalRow[] {
  const fkColumnIds = new Set(relations.map((rel) => rel.source_column_id))
  return tables.map((table) => ({
    tableId: table.id,
    label: relationalLabel(table),
    junction: junctionIds.has(table.id),
    attrs: [...table.columns]
      .sort((a, b) => a.order - b.order)
      .map((col) => ({ name: col.name, isPk: col.is_pk, isFk: col.is_fk || fkColumnIds.has(col.id) }))
  }))
}

export function relationalAttrText(attr: RelationalAttr): string {
  const name = attr.isFk ? `#${attr.name}` : attr.name
  return attr.isPk ? `**${name}**` : name
}

export function relationalRowText(row: RelationalRow): string {
  return `${row.label}(${row.attrs.map(relationalAttrText).join(', ')})`
}

/** Văn bản thuần để dán vào báo cáo: mỗi bảng một dòng, bảng trung gian kèm chú thích. */
export function relationalToText(rows: readonly RelationalRow[], junctionNote: string): string {
  return rows.map((row) => (row.junction ? `${relationalRowText(row)}  ← ${junctionNote}` : relationalRowText(row))).join('\n')
}
