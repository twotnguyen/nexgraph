/**
 * Token dùng chung cho mọi góc nhìn của thẻ Cơ sở dữ liệu, theo tinh thần `diagram-design`:
 * một điểm nhấn (`--db-accent`), còn lại là mực và xám.
 *
 * Màu thật nằm ở biến CSS `--db-*` trong `database.css` (đổi theo nền tối và Diagram Paper). Tệp này chỉ gom
 * *tên* biến và id đầu mũi tên SVG để `DbMarkerDefs`, `DbFkEdge` và các góc nhìn sau này không lặp chuỗi ma thuật.
 */
export type DbArrowKind = 'muted' | 'cascade' | 'warn'

export const DB_ARROWS: Readonly<Record<DbArrowKind, { id: string; colorVar: string }>> = {
  muted: { id: 'db-arrow-muted', colorVar: '--db-muted' },
  cascade: { id: 'db-arrow-cascade', colorVar: '--db-accent' },
  warn: { id: 'db-arrow-warn', colorVar: '--db-warn' }
}

/** Giá trị cho thuộc tính `markerEnd` của một đường SVG. */
export function dbArrowUrl(kind: DbArrowKind): string {
  return `url(#${DB_ARROWS[kind].id})`
}
