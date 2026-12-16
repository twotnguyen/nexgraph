import { tr } from '../../../i18n/strings'
import type { DbStats, DbStatsSummary, StatsList, StatsRanking } from './statsView'

/**
 * Nội dung chữ của góc nhìn Thống kê: ô tổng quan và các thẻ xếp hạng/danh sách. Tách khỏi giao diện để màn hình và bản sao
 * chép Markdown dùng đúng một bộ tiêu đề, ghi chú và câu "trống", không lệch nhau khi sửa chữ.
 */

export interface StatsTile {
  label: string
  value: string
}

export type StatsSection =
  | { kind: 'bars'; title: string; note: string; empty: string; ranking: StatsRanking }
  | { kind: 'list'; title: string; note: string; empty: string; list: StatsList }

export function statsTiles(summary: DbStatsSummary): StatsTile[] {
  const tiles: StatsTile[] = [{ label: tr('Bảng'), value: String(summary.tables) }]
  if (summary.views > 0) tiles.push({ label: tr('View'), value: String(summary.views) })
  tiles.push(
    { label: tr('Cột'), value: String(summary.columns) },
    { label: tr('Khoá ngoại'), value: String(summary.foreignKeys) },
    { label: tr('Khoá ngoại có chỉ mục'), value: summary.foreignKeys > 0 ? `${summary.indexedForeignKeys}/${summary.foreignKeys}` : '0' },
    { label: tr('Chỉ mục'), value: String(summary.indexes) },
    { label: tr('Enum'), value: String(summary.enums) },
    { label: tr('Cột trung bình mỗi bảng'), value: String(summary.avgColumns) },
    { label: tr('Bảng không có khoá chính'), value: String(summary.withoutPk) }
  )
  if (summary.standalone > 0) tiles.push({ label: tr('Bảng đứng riêng'), value: String(summary.standalone) })
  return tiles
}

/** Câu thay cho các ô đã bỏ vì bằng 0; rỗng khi không bỏ ô nào. */
export function statsZeroNote(summary: DbStatsSummary): string {
  const parts: string[] = []
  if (summary.views === 0) parts.push(tr('Không có view nào.'))
  if (summary.standalone === 0 && summary.tables > 0) parts.push(tr('Không có bảng nào đứng riêng.'))
  return parts.join(' ')
}

export function statsSections(stats: DbStats): StatsSection[] {
  const noFk = tr('Chưa có khoá ngoại nào nối các bảng trong phạm vi này.')
  return [
    {
      kind: 'bars',
      title: tr('Bảng nhiều cột nhất'),
      note: tr('Số cột của mỗi bảng. Bảng quá rộng thường gánh nhiều việc cùng lúc.'),
      empty: tr('Chưa có bảng nào có cột.'),
      ranking: stats.mostColumns
    },
    {
      kind: 'bars',
      title: tr('Được tham chiếu nhiều nhất'),
      note: tr('Số bảng khác có khoá ngoại trỏ tới bảng này: thường là bảng trung tâm của lược đồ.'),
      empty: noFk,
      ranking: stats.mostReferenced
    },
    {
      kind: 'bars',
      title: tr('Tham chiếu nhiều bảng nhất'),
      note: tr('Số bảng khác mà bảng này có khoá ngoại trỏ tới: càng nhiều càng phụ thuộc.'),
      empty: noFk,
      ranking: stats.mostReferencing
    },
    {
      kind: 'list',
      title: tr('Bảng đứng riêng'),
      note: tr('Không có khoá ngoại đi hay đến bảng khác trong phạm vi đang xem.'),
      empty: tr('Mọi bảng đều nối với ít nhất một bảng khác.'),
      list: stats.standalone
    },
    {
      kind: 'list',
      title: tr('Bảng không có khoá chính'),
      note: tr('Nên kiểm tra: không có khoá chính thì khó xác định từng dòng của bảng.'),
      empty: tr('Mọi bảng đều có khoá chính.'),
      list: stats.withoutPk
    }
  ]
}
