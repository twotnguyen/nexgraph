import type { DbSequenceMessage } from '@nexgraph/contracts/db-types'
import type { SequenceDetail, SequenceLifelineRole } from '@nexgraph/contracts/overview-api'
import { lifelineLabel, messageLabel } from './sequenceLabels'

/**
 * Bố cục sơ đồ tuần tự tự vẽ bằng SVG (lưới cột × hàng, hàm thuần nên kiểm thử được không cần DOM).
 */
export const SEQ_COLUMN_WIDTH = 168
export const SEQ_PADDING_X = 20
export const SEQ_HEAD_HEIGHT = 46
export const SEQ_HEAD_GAP = 30
export const SEQ_ROW_HEIGHT = 46
export const SEQ_FOOT_PADDING = 22
/** Độ rộng ước lượng của một ký tự nhãn (px) để cắt nhãn dài vừa khoảng giữa hai lifeline. */
const CHAR_WIDTH = 6.6
const SELF_LOOP_WIDTH = 44

export interface SeqLifelineBox {
  id: string
  kind: 'code' | 'db'
  role?: SequenceLifelineRole
  /** Nhãn đầy đủ (dùng cho `<title>`/tooltip) và nhãn đã cắt vừa hộp. */
  label: string
  shown: string
  /** Nhãn bẻ thành tối đa hai dòng để vẽ trong hộp. */
  lines: string[]
  /** Hoành độ tâm cột. */
  cx: number
  boxX: number
  boxWidth: number
}

export interface SeqMessageGeom {
  index: number
  kind: DbSequenceMessage['kind']
  from: string
  to: string
  y: number
  x1: number
  x2: number
  self: boolean
  /** Nhãn đầy đủ và nhãn đã cắt vừa khoảng giữa hai lifeline. */
  label: string
  shown: string
  labelX: number
  labelAnchor: 'start' | 'middle'
  file: string | null
  line: number | null
  /** Liên kết chỉ khớp theo tên (chắc chắn thấp): vẽ nét đứt. */
  weak: boolean
}

export interface SeqLayout {
  width: number
  height: number
  lifelines: SeqLifelineBox[]
  messages: SeqMessageGeom[]
  /** Toạ độ y đầu và cuối của đường sống. */
  lifelineTop: number
  lifelineBottom: number
  /** Có lifeline CSDL gộp nhiều bảng: nhãn thông điệp tới CSDL phải kèm tên bảng. */
  mergedDb: boolean
}

export function truncateLabel(text: string, maxChars: number): string {
  if (maxChars <= 1) return '…'
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(1, maxChars - 1))}…`
}

/** Bẻ tên lifeline thành tối đa hai dòng, ưu tiên ngắt sau dấu `.`, `_`, `:`, khoảng trắng hoặc trước chữ hoa. */
export function wrapLabel(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text]
  const head = text.slice(0, maxChars + 1)
  let cut = -1
  for (let i = 1; i < head.length; i += 1) {
    if (/[\s._:/-]/.test(text[i - 1]) || (/[A-Z]/.test(text[i]) && /[a-z0-9]/.test(text[i - 1]))) cut = i
  }
  if (cut < Math.ceil(maxChars / 3)) cut = maxChars
  return [text.slice(0, cut).trimEnd(), truncateLabel(text.slice(cut).trimStart(), maxChars)]
}

export function layoutSequence(detail: Pick<SequenceDetail, 'lifelines' | 'messages'>): SeqLayout {
  // Engine gộp mọi bảng vào lifeline `D` khi quá 5 lifeline (kể cả khi chỉ còn một bảng): tên bảng phải nằm ở nhãn mũi tên.
  const mergedDb = detail.lifelines.some((life) => life.id === 'D')
  const boxWidth = SEQ_COLUMN_WIDTH - 24
  const boxChars = Math.floor((boxWidth - 16) / CHAR_WIDTH)
  const lifelines: SeqLifelineBox[] = detail.lifelines.map((life, i) => {
    const cx = SEQ_PADDING_X + i * SEQ_COLUMN_WIDTH + SEQ_COLUMN_WIDTH / 2
    const label = lifelineLabel(life)
    return {
      id: life.id,
      kind: life.kind,
      ...(life.role ? { role: life.role } : {}),
      label,
      shown: truncateLabel(label, boxChars),
      lines: wrapLabel(label, boxChars),
      cx,
      boxX: cx - boxWidth / 2,
      boxWidth
    }
  })
  const centre = new Map(lifelines.map((life) => [life.id, life.cx]))
  const lifelineTop = SEQ_HEAD_HEIGHT
  const firstRow = SEQ_HEAD_HEIGHT + SEQ_HEAD_GAP
  const messages: SeqMessageGeom[] = detail.messages.map((message, i) => {
    const y = firstRow + i * SEQ_ROW_HEIGHT + SEQ_ROW_HEIGHT / 2
    const a = centre.get(message.from) ?? 0
    const b = centre.get(message.to) ?? a
    const self = message.from === message.to
    const label = messageLabel(message, mergedDb)
    const span = self ? SEQ_COLUMN_WIDTH - SELF_LOOP_WIDTH - 12 : Math.abs(b - a) - 14
    return {
      index: message.index,
      kind: message.kind,
      from: message.from,
      to: message.to,
      y,
      x1: a,
      x2: self ? a : b,
      self,
      label,
      shown: truncateLabel(label, Math.floor(span / CHAR_WIDTH)),
      labelX: self ? a + SELF_LOOP_WIDTH + 8 : (a + b) / 2,
      labelAnchor: self ? 'start' : 'middle',
      file: message.file,
      line: message.line,
      weak: message.weak
    }
  })
  const width = SEQ_PADDING_X * 2 + Math.max(1, lifelines.length) * SEQ_COLUMN_WIDTH
  const lifelineBottom = firstRow + Math.max(1, messages.length) * SEQ_ROW_HEIGHT
  return { width, height: lifelineBottom + SEQ_FOOT_PADDING, lifelines, messages, lifelineTop, lifelineBottom, mergedDb }
}
