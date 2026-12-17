import type { ViewConfidence, ViewEvidenceItem } from './view-shell'

/** Chế độ hiển thị con trong thẻ Màn hình & Giao diện (M3). */
export type ScreensSubView = 'storyboard' | 'components' | 'state' | 'journeys'

/** Tham chiếu lời gọi API phát sinh từ một màn hình hoặc widget. */
export interface ScreenApiCallRef {
  id?: string
  method?: string | null
  path?: string | null
  route_id?: string | null
  label?: string
  file?: string | null
  line?: number | null
  confidence?: ViewConfidence
}

/** Một màn hình / trang / route UI được trích xuất từ frontend hoặc mobile. */
export interface ScreenItem {
  id: string
  name: string
  route?: string | null
  path?: string | null
  framework?: string | null
  params?: string[]
  apis_called?: (string | ScreenApiCallRef)[]
  states_used?: string[]
  components?: string[]
  file?: string | null
  line?: number | null
  confidence?: ViewConfidence
  description?: string | null
}

/** Cạnh chuyển màn hình (`NAVIGATES_TO`) trong Storyboard. */
export interface ScreenNavEdge {
  id?: string
  source: string
  target: string
  label?: string | null
  trigger?: string | null
  params?: string[]
  file?: string | null
  line?: number | null
  confidence?: ViewConfidence
}

/** Dữ liệu Storyboard màn hình & điều hướng (M3). */
export interface ScreensStoryboardData {
  screens: ScreenItem[]
  edges?: ScreenNavEdge[]
  frameworks?: string[]
  supported_frameworks?: string[]
  stats?: {
    total_screens?: number
    total_routes?: number
    total_nav_edges?: number
    apis_linked?: number
    states_used?: number
  }
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
}

/** Nút trong cây phân cấp Component / Widget kèm số LOC để dựng Treemap. */
export interface ComponentTreeNode {
  id: string
  name: string
  kind?: string | null
  framework?: string | null
  file?: string | null
  line?: number | null
  loc?: number
  self_loc?: number
  usages?: number
  props?: string[]
  states?: string[]
  children?: ComponentTreeNode[]
  confidence?: ViewConfidence
}

/** Bản ghi phẳng cho bảng hoặc danh sách tìm kiếm Component / Widget. */
export interface ComponentFlatItem {
  id: string
  name: string
  kind?: string | null
  framework?: string | null
  parent_id?: string | null
  file?: string | null
  line?: number | null
  loc: number
  self_loc?: number
  usages: number
  props?: string[]
  depth?: number
}

/** Dữ liệu Cây Component & Treemap (M3). */
export interface ComponentTreeData {
  tree: ComponentTreeNode[]
  flat?: ComponentFlatItem[]
  total_loc?: number
  total_components?: number
  stats?: {
    total_components?: number
    total_loc?: number
    max_depth?: number
    top_component?: string | null
  }
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
}

/** Tham chiếu nơi đọc hoặc ghi vào state store. */
export interface StateReaderWriterRef {
  id?: string
  label: string
  kind?: string | null
  file?: string | null
  line?: number | null
  action?: string | null
}

/** Store / BLoC / Provider / Redux Slice quản lý trạng thái UI. */
export interface StateStoreItem {
  id: string
  name: string
  framework?: string | null
  kind?: string | null
  file?: string | null
  line?: number | null
  actions?: string[]
  fields?: string[]
  readers?: (string | StateReaderWriterRef)[]
  writers?: (string | StateReaderWriterRef)[]
  confidence?: ViewConfidence
}

/** Chuỗi luồng sự kiện: Bấm → handler → state → API → re-render. */
export interface StateEventFlow {
  id: string
  label?: string | null
  trigger: string
  handler?: string | null
  state_store?: string | null
  state_mutation?: string | null
  api_call?: string | null
  rerender_target?: string | null
  file?: string | null
  line?: number | null
  confidence?: ViewConfidence
}

/** Dữ liệu State Management & chuỗi sự kiện (M3). */
export interface StateManagementData {
  stores: StateStoreItem[]
  event_flows?: StateEventFlow[]
  frameworks?: string[]
  stats?: {
    total_stores?: number
    total_readers?: number
    total_writers?: number
    total_event_flows?: number
  }
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
}

/** Một bước trong luồng người dùng đầu-cuối (Screen → Action → API → DB Table). */
export interface UserJourneyStep {
  order?: number
  kind: 'screen' | 'navigate' | 'action' | 'api' | 'handler' | 'state' | 'db' | string
  id?: string
  label: string
  detail?: string | null
  method?: string | null
  path?: string | null
  table?: string | null
  file?: string | null
  line?: number | null
  target_tab?: string | null
  confidence?: ViewConfidence
}

/** Một luồng người dùng đầu-cuối kết nối UI tới API và bảng cơ sở dữ liệu. */
export interface UserJourneyItem {
  id: string
  name: string
  screen_id?: string | null
  screen_name?: string | null
  framework?: string | null
  steps: UserJourneyStep[]
  apis?: string[]
  tables?: string[]
  confidence?: ViewConfidence
}

/** Dữ liệu Luồng người dùng đầu-cuối (M3). */
export interface UserJourneysData {
  journeys: UserJourneyItem[]
  stats?: {
    total_journeys?: number
    total_steps?: number
    apis_reached?: number
    tables_reached?: number
  }
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
}

/** Gói dữ liệu tổng hợp cho thẻ Màn hình & Giao diện (M3). */
export interface ScreensBundleData {
  storyboard?: ScreensStoryboardData
  components?: ComponentTreeData
  state?: StateManagementData
  journeys?: UserJourneysData
  supported_frameworks?: string[]
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
}

/** Cổng tải dữ liệu `window.nexgraph.screens` từ preload/IPC. */
export interface ScreensClientBridge {
  bundle?: (projectId: string, lang?: 'vi' | 'en') => Promise<ScreensBundleData>
  storyboard?: (projectId: string, lang?: 'vi' | 'en') => Promise<ScreensStoryboardData>
  components?: (projectId: string, lang?: 'vi' | 'en') => Promise<ComponentTreeData>
  state?: (projectId: string, lang?: 'vi' | 'en') => Promise<StateManagementData>
  journeys?: (projectId: string, lang?: 'vi' | 'en') => Promise<UserJourneysData>
}
