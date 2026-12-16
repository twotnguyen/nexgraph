/** Nhãn quan hệ trên ERD khái niệm: chữ người dùng đặt, không có thì một động từ suy từ loại quan hệ. */
import type { DbConceptualRelationship } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'

/** Khoá chú thích `relation_label`: ổn định qua các lần lập chỉ mục lại chừng nào hai bảng và cột khoá ngoại còn giữ tên. */
export function relationLabelKey(rel: DbConceptualRelationship): string {
  return `${rel.from}|${rel.via}|${rel.to}`
}

export function defaultRelationLabel(rel: DbConceptualRelationship): string {
  if (rel.kind === 'many_to_many') return tr('qua {table} (suy ra)', { table: rel.via })
  return tr('có')
}
