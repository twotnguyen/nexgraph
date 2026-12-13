import { tr } from '../../../i18n/strings'
import { statsSections, statsTiles } from './statsSections'
import type { DbStats } from './statsView'

/** Tên bảng đặt trong ô bảng Markdown: dấu `|` sẽ vỡ cột nên được escape. */
function cell(text: string): string {
  return text.replace(/\|/g, '\\|')
}

function cappedNote(shown: number, total: number): string | null {
  return total > shown ? tr('Hiện {shown}/{total} bảng.', { shown, total, totalCount: total }) : null
}

/**
 * Thống kê dạng Markdown để dán vào báo cáo: bảng chỉ số, rồi mỗi thẻ một đề mục (xếp hạng là bảng hai cột, danh sách là gạch đầu
 * dòng). Cùng nội dung và cùng giới hạn top 10 với màn hình, kể cả dòng "Hiện x/y bảng." khi danh sách bị cắt.
 */
export function statsToMarkdown(stats: DbStats): string {
  const lines: string[] = [`## ${tr('Thống kê lược đồ')}`, '', `| ${tr('Chỉ số')} | ${tr('Giá trị')} |`, '| --- | ---: |']
  for (const tile of statsTiles(stats.summary)) lines.push(`| ${cell(tile.label)} | ${tile.value} |`)

  for (const section of statsSections(stats)) {
    lines.push('', `### ${section.title}`, '', `_${section.note}_`, '')
    const rows = section.kind === 'bars' ? section.ranking.rows : section.list.rows
    const total = section.kind === 'bars' ? section.ranking.total : section.list.total
    if (rows.length === 0) {
      lines.push(section.empty)
      continue
    }
    if (section.kind === 'bars') {
      lines.push(`| ${tr('Bảng')} | ${tr('Giá trị')} |`, '| --- | ---: |')
      for (const row of rows) lines.push(`| ${cell(row.label)} | ${row.value} |`)
    } else {
      for (const row of rows) lines.push(`- ${cell(row.label)}`)
    }
    const capped = cappedNote(rows.length, total)
    if (capped) lines.push('', capped)
  }
  return `${lines.join('\n')}\n`
}
