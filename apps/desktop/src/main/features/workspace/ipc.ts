import type {
  CreatePinnedReportInput,
  PinnedReportItem,
  PinnedReportKind,
  TabPrefItem
} from '@nexgraph/contracts/view-shell'
import type { IpcContext } from '../../platform/ipc-context'
import { UserError } from '../../platform/user-error'

const VALID_ID_RE = /^[a-z0-9_-]{1,64}$/
const VALID_PIN_KINDS = new Set<PinnedReportKind>(['summary', 'table', 'diagram', 'metrics', 'evidence'])
const MAX_TAB_PREFS = 64
const MAX_PIN_DATA_BYTES = 512 * 1024

/**
 * Cổng tối thiểu tới engine cho tuỳ chọn thẻ và mục ghim báo cáo (`app.db` v6).
 * Tách riêng interface để `workspace/ipc.ts` biên dịch độc lập trước khi `api.ts` được nối.
 */
export interface WorkspaceEnginePort {
  getTabPrefs(pid: string): Promise<{ items: TabPrefItem[] }>
  saveTabPrefs(pid: string, items: TabPrefItem[]): Promise<{ items: TabPrefItem[] }>
  listPins(pid: string): Promise<{ items: PinnedReportItem[] }>
  pinReport(pid: string, input: CreatePinnedReportInput): Promise<PinnedReportItem>
  unpinReport(pid: string, pinId: number): Promise<{ deleted: true; id: number }>
}

function assertProjectId(pid: unknown): string {
  if (
    typeof pid !== 'string' ||
    !pid.trim() ||
    pid.length > 128 ||
    pid.includes('/') ||
    pid.includes('\\') ||
    pid.includes('..') ||
    pid.includes('\0')
  ) {
    throw new UserError('bad_param', 'Mã dự án không hợp lệ.')
  }
  return pid
}

function validateTabPrefs(rawItems: unknown): TabPrefItem[] {
  if (!Array.isArray(rawItems) || rawItems.length > MAX_TAB_PREFS) {
    throw new UserError('bad_param', 'Danh sách tuỳ chọn thẻ không hợp lệ.')
  }
  const seen = new Set<string>()
  const normalized: TabPrefItem[] = []
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new UserError('bad_param', 'Mục tuỳ chọn thẻ không hợp lệ.')
    }
    const item = raw as Record<string, unknown>
    if (
      typeof item.id !== 'string' ||
      !VALID_ID_RE.test(item.id) ||
      typeof item.pinned !== 'boolean' ||
      typeof item.hidden !== 'boolean' ||
      typeof item.order !== 'number' ||
      !Number.isInteger(item.order) ||
      item.order < 0 ||
      item.order > 1000
    ) {
      throw new UserError('bad_param', 'Thuộc tính tuỳ chọn thẻ không hợp lệ.')
    }
    if (seen.has(item.id)) {
      throw new UserError('bad_param', `Trùng mã thẻ: ${item.id}`)
    }
    seen.add(item.id)
    normalized.push({ id: item.id, pinned: item.pinned, hidden: item.hidden, order: item.order })
  }
  if (normalized.length > 0 && !normalized.some((item) => !item.hidden)) {
    throw new UserError('bad_param', 'Phải giữ ít nhất một thẻ hiển thị.')
  }
  return normalized
}

function validatePinInput(raw: unknown): CreatePinnedReportInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('bad_param', 'Dữ liệu ghim báo cáo không hợp lệ.')
  }
  const obj = raw as Record<string, unknown>
  const viewId = typeof obj.view_id === 'string' ? obj.view_id.trim() : ''
  if (!VALID_ID_RE.test(viewId)) {
    throw new UserError('bad_param', 'Mã góc nhìn (view_id) không hợp lệ.')
  }
  const title = typeof obj.title === 'string' ? obj.title.trim() : ''
  if (title.length < 1 || title.length > 255) {
    throw new UserError('bad_param', 'Tiêu đề mục ghim phải từ 1 đến 255 ký tự.')
  }
  if (typeof obj.kind !== 'string' || !VALID_PIN_KINDS.has(obj.kind as PinnedReportKind)) {
    throw new UserError('bad_param', 'Loại mục ghim báo cáo không hợp lệ.')
  }
  if (!obj.data || typeof obj.data !== 'object' || Array.isArray(obj.data)) {
    throw new UserError('bad_param', 'Dữ liệu JSON của mục ghim phải là đối tượng.')
  }
  let serialized: string
  try {
    serialized = JSON.stringify(obj.data)
  } catch {
    throw new UserError('bad_param', 'Dữ liệu mục ghim không tuần tự hoá được sang JSON.')
  }
  if (!serialized || Buffer.byteLength(serialized, 'utf8') > MAX_PIN_DATA_BYTES) {
    throw new UserError('bad_param', 'Dữ liệu mục ghim vượt quá giới hạn kích thước.')
  }
  return {
    view_id: viewId,
    title,
    kind: obj.kind as PinnedReportKind,
    data: obj.data as Record<string, unknown>
  }
}

function assertPinId(pinId: unknown): number {
  if (typeof pinId !== 'number' || !Number.isSafeInteger(pinId) || pinId <= 0) {
    throw new UserError('bad_param', 'Mã mục ghim không hợp lệ.')
  }
  return pinId
}

/** Kênh IPC cho cấu hình thẻ không gian làm việc và các mục ghim vào Báo cáo. */
export function registerWorkspaceIpc(ctx: IpcContext, getEngine?: () => WorkspaceEnginePort): void {
  const { onTrusted } = ctx
  const engine = getEngine ?? (() => ctx.api() as unknown as WorkspaceEnginePort)

  onTrusted('workspace:tab-prefs', async (pid: string) => {
    return engine().getTabPrefs(assertProjectId(pid))
  })
  onTrusted('workspace:save-tab-prefs', async (pid: string, items: TabPrefItem[]) => {
    return engine().saveTabPrefs(assertProjectId(pid), validateTabPrefs(items))
  })
  onTrusted('report:pins', async (pid: string) => {
    return engine().listPins(assertProjectId(pid))
  })
  onTrusted('report:pin', async (pid: string, input: CreatePinnedReportInput) => {
    return engine().pinReport(assertProjectId(pid), validatePinInput(input))
  })
  onTrusted('report:unpin', async (pid: string, pinId: number) => {
    return engine().unpinReport(assertProjectId(pid), assertPinId(pinId))
  })
}
