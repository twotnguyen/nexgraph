/**
 * Trạng thái của thẻ Cơ sở dữ liệu theo từng dự án, sống suốt phiên chạy app. Thẻ bị gỡ khỏi cây React mỗi khi người dùng
 * sang thẻ khác (mở mã, xem đồ thị), nên lựa chọn, bộ lọc và khung nhìn phải nằm ngoài component để quay lại còn nguyên.
 * Không ghi xuống đĩa: mở lại app là bắt đầu từ đầu (riêng chế độ đang xem vẫn nhớ qua `dbModes`).
 */
import type {
  DbCrudGroup,
  DbDfdLevel,
  DbDiagnostic,
  DbSchemaGraph
} from '@nexgraph/contracts/db-types'

export type DbInspectorTab = 'columns' | 'delete' | 'code' | 'diagnostics'

export interface DbViewportSnapshot {
  x: number
  y: number
  zoom: number
  /** Khoá bộ lọc + phiên bản dữ liệu lúc ghi: khác khoá thì khung nhìn cũ không còn đúng với sơ đồ. */
  key: string
}

export interface DbCrudCell {
  rowId: string
  tableId: string
}

export interface DbSessionState {
  selectedTableId: string | null
  selectedRelationId: string | null
  inspectorOpen: boolean
  inspectorTab: DbInspectorTab
  query: string
  schemaFilter: string | null
  expandedTables: readonly string[]
  crudGroup: DbCrudGroup
  crudCell: DbCrudCell | null
  flowId: number | null
  flowFull: boolean
  dfdLevel: DbDfdLevel
  dfdProcessId: string | null
}

export interface DbCachedData {
  revision: number
  schema: DbSchemaGraph
  diagnostics: DbDiagnostic[]
}

interface Entry {
  state: DbSessionState
  /** Theo id chế độ (`DbModeId`); để `string` vì tệp này cũng được nạp từ cấu hình kiểm thử không bật JSX. */
  viewports: Partial<Record<string, DbViewportSnapshot>>
  data: DbCachedData | null
}

/** Số dự án gần nhất được giữ bản đệm dữ liệu; lựa chọn (vài chuỗi) thì giữ cho mọi dự án. */
export const DB_DATA_CACHE_LIMIT = 5

// Map giữ thứ tự chèn: mục vừa dùng được đưa về cuối, mục đầu là mục lâu không dùng nhất.
const sessions = new Map<string, Entry>()

function emptyState(): DbSessionState {
  return {
    selectedTableId: null,
    selectedRelationId: null,
    inspectorOpen: false,
    inspectorTab: 'columns',
    query: '',
    schemaFilter: null,
    expandedTables: [],
    crudGroup: 'file',
    crudCell: null,
    flowId: null,
    flowFull: false,
    dfdLevel: 1,
    dfdProcessId: null
  }
}

function entryOf(projectId: string): Entry {
  const found = sessions.get(projectId)
  if (found) {
    sessions.delete(projectId)
    sessions.set(projectId, found)
    return found
  }
  const created: Entry = { state: emptyState(), viewports: {}, data: null }
  sessions.set(projectId, created)
  return created
}

export function readDbSession(projectId: string): DbSessionState {
  return { ...entryOf(projectId).state }
}

export function patchDbSession(projectId: string, patch: Partial<DbSessionState>): void {
  const entry = entryOf(projectId)
  entry.state = { ...entry.state, ...patch }
}

export function readDbViewport(projectId: string, mode: string, key: string): DbViewportSnapshot | null {
  const snapshot = entryOf(projectId).viewports[mode]
  return snapshot && snapshot.key === key ? snapshot : null
}

export function saveDbViewport(projectId: string, mode: string, snapshot: DbViewportSnapshot): void {
  entryOf(projectId).viewports[mode] = snapshot
}

export function readDbData(projectId: string, revision: number): DbCachedData | null {
  const data = entryOf(projectId).data
  return data && data.revision === revision ? data : null
}

export function writeDbData(projectId: string, data: DbCachedData): void {
  entryOf(projectId).data = data
  const withData = [...sessions.values()].filter((entry) => entry.data !== null)
  for (const stale of withData.slice(0, Math.max(0, withData.length - DB_DATA_CACHE_LIMIT))) stale.data = null
}

/** Phần lựa chọn còn hợp lệ với lược đồ vừa tải: bảng, quan hệ hay schema đã biến mất thì bỏ. */
export function reconcileSelection(
  state: Pick<DbSessionState, 'selectedTableId' | 'selectedRelationId' | 'inspectorOpen' | 'schemaFilter'>,
  schema: DbSchemaGraph
): Pick<DbSessionState, 'selectedTableId' | 'selectedRelationId' | 'inspectorOpen' | 'schemaFilter'> {
  const hasTable = state.selectedTableId !== null && schema.tables.some((table) => table.id === state.selectedTableId)
  const lostTable = state.selectedTableId !== null && !hasTable
  return {
    selectedTableId: hasTable ? state.selectedTableId : null,
    selectedRelationId:
      !lostTable && schema.relations.some((rel) => rel.id === state.selectedRelationId) ? state.selectedRelationId : null,
    inspectorOpen: lostTable ? false : state.inspectorOpen,
    schemaFilter: state.schemaFilter !== null && schema.schemas.includes(state.schemaFilter) ? state.schemaFilter : null
  }
}

/** Chỉ dùng cho kiểm thử: các ca kiểm thử chung một module nên phải bắt đầu từ phiên trống. */
export function resetDbSessions(): void {
  sessions.clear()
}
