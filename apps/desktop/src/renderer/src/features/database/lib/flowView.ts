import type {
  DbAccessFlowList,
  DbAccessFlowSummary,
  DbAccessOp,
  DbFlowKind,
  DbSequenceLifeline,
  DbSequenceMessage
} from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'

/** Kế hoạch mục 3.2: danh sách luồng phân trang 20 dòng. */
export const FLOW_PAGE_SIZE = 20

export const FLOW_KINDS: readonly DbFlowKind[] = ['route', 'cli', 'event', 'main', 'root']

/** Loại điểm vào của luồng (nhãn ngắn trên danh sách và bộ lọc). */
export const FLOW_KIND_LABEL: Record<DbFlowKind, () => string> = {
  route: () => tr('Route HTTP'),
  cli: () => tr('Lệnh CLI'),
  event: () => tr('Sự kiện'),
  main: () => tr('Hàm main'),
  root: () => tr('Gốc chương trình')
}

/**
 * Tác nhân ngoài của DFD, suy ra từ loại điểm vào (kế hoạch mục 3.2). Đây không phải tên nghiệp vụ nên giao diện luôn kèm
 * lời nhắc "suy ra từ loại điểm vào".
 */
export const EXTERNAL_LABEL: Record<DbFlowKind, () => string> = {
  route: () => tr('Máy khách HTTP'),
  cli: () => tr('Người dùng dòng lệnh'),
  event: () => tr('Nguồn sự kiện'),
  main: () => tr('Người dùng'),
  root: () => tr('Người dùng')
}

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

const HTTP_METHOD = /(?:^|[^A-Za-z])@?(get|post|put|patch|delete|head|options)(?=$|[^A-Za-z])/i

/** Phương thức HTTP của một luồng route, đọc từ mô tả điểm vào (`POST /sign-up`, `@Post('sign-up')`); không rõ thì `null`. */
export function flowMethod(flow: Pick<DbAccessFlowSummary, 'kind' | 'detail'>): string | null {
  if (flow.kind !== 'route' || !flow.detail) return null
  return HTTP_METHOD.exec(flow.detail)?.[1].toUpperCase() ?? null
}

export interface FlowFilter {
  /** Id các bảng còn lại sau bộ lọc tìm kiếm và schema của thanh công cụ. */
  visibleTableIds: ReadonlySet<string>
  kind: DbFlowKind | null
  query: string
}

/** Luồng phải chạm ít nhất một bảng đang hiện (lọc schema hay từ khoá bảng cũng thu gọn danh sách), đúng loại và khớp từ khoá. */
export function filterFlows(list: DbAccessFlowList, filter: FlowFilter): DbAccessFlowSummary[] {
  const needle = filter.query.trim().toLowerCase()
  return list.flows.filter((flow) => {
    if (filter.kind && flow.kind !== filter.kind) return false
    if (!flow.tables.some((id) => filter.visibleTableIds.has(id))) return false
    if (!needle) return true
    return [flow.name, flow.file ?? '', flow.block ?? '', flow.detail ?? ''].some((text) => text.toLowerCase().includes(needle))
  })
}

export interface FlowPage {
  items: DbAccessFlowSummary[]
  /** Trang đang xem sau khi kẹp vào khoảng hợp lệ (danh sách ngắn lại thì không rơi vào trang trống). */
  page: number
  pageCount: number
}

export function pageFlows(flows: readonly DbAccessFlowSummary[], page: number, size = FLOW_PAGE_SIZE): FlowPage {
  const pageCount = Math.max(1, Math.ceil(flows.length / size))
  const safe = Math.min(Math.max(0, Math.trunc(page) || 0), pageCount - 1)
  return { items: flows.slice(safe * size, (safe + 1) * size), page: safe, pageCount }
}

/** Trang chứa luồng `flowId` (để danh sách tự cuộn tới luồng đang chọn); 0 khi không có. */
export function pageOfFlow(flows: readonly DbAccessFlowSummary[], flowId: number | null, size = FLOW_PAGE_SIZE): number {
  const index = flowId === null ? -1 : flows.findIndex((flow) => flow.id === flowId)
  return index < 0 ? 0 : Math.floor(index / size)
}

/** Nhãn lifeline: "CSDL: orders", "CSDL" (lifeline gộp), còn lifeline mã là tên lớp hoặc tệp. */
export function lifelineLabel(life: DbSequenceLifeline): string {
  if (life.kind === 'code') return life.label
  return life.label ? `${tr('CSDL')}: ${life.label}` : tr('CSDL')
}

/** Nhãn mũi tên: tên hàm (kèm số bước ẩn) hoặc thao tác lên bảng (kèm tên bảng khi lifeline CSDL gộp nhiều bảng). */
export function messageLabel(message: DbSequenceMessage, mergedDb: boolean): string {
  if (message.kind === 'call') {
    return message.collapsed > 0 ? `${message.label} · ${tr('+{count} bước ẩn', { count: message.collapsed })}` : message.label
  }
  const base = message.kind === 'migrate' ? tr('di trú lược đồ') : opsLabel(message.ops)
  const weak = message.weak ? ' ~' : ''
  return mergedDb && message.table_label ? `${base}${weak} · ${message.table_label}` : `${base}${weak}`
}

/** Câu đọc to cho một thông điệp: dùng cho `aria-label` và danh sách văn bản thay thế sơ đồ. */
export function messageSentence(
  message: DbSequenceMessage,
  lifelines: ReadonlyMap<string, DbSequenceLifeline>,
  mergedDb: boolean
): string {
  const from = lifelines.get(message.from)
  const to = lifelines.get(message.to)
  const where = message.file ? ` (${message.file}${message.line ? `:${message.line}` : ''})` : ''
  const weak = message.weak ? ` — ${tr('suy ra từ tên, chắc chắn thấp')}` : ''
  const target = message.kind === 'call' ? (to ? lifelineLabel(to) : '') : (message.table_label ?? (to ? lifelineLabel(to) : ''))
  return `${from ? lifelineLabel(from) : ''} → ${target}: ${messageLabel(message, mergedDb)}${where}${weak}`
}
