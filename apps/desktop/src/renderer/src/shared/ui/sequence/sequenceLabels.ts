import type { DbAccessOp, DbSequenceMessage } from '@nexgraph/contracts/db-types'
import type { SequenceDetail, SequenceLifeline } from '@nexgraph/contracts/overview-api'
import { tr } from '../../../i18n/strings'

/** Động từ của thao tác trên mũi tên; chữ cái luôn đi kèm nên màu không phải tín hiệu duy nhất. */
export const ACCESS_VERB: Record<DbAccessOp, () => string> = {
  C: () => tr('tạo'),
  R: () => tr('đọc'),
  U: () => tr('sửa'),
  D: () => tr('xoá'),
  W: () => tr('ghi')
}

/** Thứ tự chữ cái khi nối nhiều thao tác. */
const OP_ORDER: readonly DbAccessOp[] = ['C', 'R', 'U', 'D', 'W']

/** `tạo (C)`, `sửa + xoá (U D)`; rỗng khi không có chữ cái (di trú lược đồ). */
export function opsLabel(ops: readonly DbAccessOp[]): string {
  const sorted = OP_ORDER.filter((op) => ops.includes(op))
  if (sorted.length === 0) return ''
  return `${sorted.map((op) => ACCESS_VERB[op]()).join(' + ')} (${sorted.join(' ')})`
}

/** Nhãn lifeline: "CSDL: orders", "CSDL" (lifeline gộp), còn lifeline mã là tên lớp, route hoặc tệp. */
export function lifelineLabel(life: SequenceLifeline): string {
  if (life.kind === 'code') return life.label
  return life.label ? `${tr('CSDL')}: ${life.label}` : tr('CSDL')
}

/** Nhãn mũi tên: tên hàm (kèm số bước ẩn) hoặc thao tác lên bảng (kèm tên bảng khi lifeline CSDL gộp nhiều bảng). */
export function messageLabel(message: DbSequenceMessage, mergedDb: boolean): string {
  if (message.kind === 'call') {
    return message.collapsed > 0
      ? `${message.label} · ${tr('+{count} bước ẩn', { count: message.collapsed })}`
      : message.label
  }
  const base = message.kind === 'migrate' ? tr('di trú lược đồ') : opsLabel(message.ops)
  const weak = message.weak ? ' ~' : ''
  return mergedDb && message.table_label ? `${base}${weak} · ${message.table_label}` : `${base}${weak}`
}

/** Câu đọc to cho một thông điệp: dùng cho `aria-label` và danh sách văn bản thay thế sơ đồ. */
export function messageSentence(
  message: DbSequenceMessage,
  lifelines: ReadonlyMap<string, SequenceLifeline>,
  mergedDb: boolean
): string {
  const from = lifelines.get(message.from)
  const to = lifelines.get(message.to)
  const where = message.file ? ` (${message.file}${message.line ? `:${message.line}` : ''})` : ''
  const weak = message.weak ? ` — ${tr('suy ra từ tên, chắc chắn thấp')}` : ''
  const target =
    message.kind === 'call' ? (to ? lifelineLabel(to) : '') : (message.table_label ?? (to ? lifelineLabel(to) : ''))
  return `${from ? lifelineLabel(from) : ''} → ${target}: ${messageLabel(message, mergedDb)}${where}${weak}`
}

function sanitizeMermaidId(id: string): string {
  return id.replace(/[^A-Za-z0-9_]/g, '_')
}

function sanitizeMermaidText(text: string): string {
  return text.replace(/[\r\n;]+/g, ' ').trim()
}

/** Sinh mã Mermaid `sequenceDiagram` thuần từ `SequenceDetail` (hỗ trợ cả luồng DB và HTTP route 0 bảng). */
export function sequenceToMermaid(detail: Pick<SequenceDetail, 'lifelines' | 'messages'>): string {
  const mergedDb = detail.lifelines.some((life) => life.id === 'D')
  const lines: string[] = ['sequenceDiagram']
  for (const life of detail.lifelines) {
    const pid = sanitizeMermaidId(life.id)
    const label = sanitizeMermaidText(lifelineLabel(life) || life.id)
    lines.push(`  participant ${pid} as ${label}`)
  }
  for (const msg of detail.messages) {
    const from = sanitizeMermaidId(msg.from)
    const to = sanitizeMermaidId(msg.to)
    const arrow = msg.weak ? '-->>' : '->>'
    const label = sanitizeMermaidText(messageLabel(msg, mergedDb) || 'call')
    lines.push(`  ${from}${arrow}${to}: ${label}`)
  }
  return `${lines.join('\n')}\n`
}
