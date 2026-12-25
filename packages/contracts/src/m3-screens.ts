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

/** Tham chiếu thuộc tính (props) của một màn hình hoặc component (G025 E01). */
export interface ScreenPropDef {
  name: string
  type?: string | null
  required?: boolean
  default_value?: string | null
  source_file?: string | null
  line?: number | null
}

/** Ràng buộc sự kiện UI → handler → state/API (G025 E01, gồm cả markup Svelte/JSX/Dart). */
export interface ScreenEventBinding {
  name: string
  event_type: string
  handler?: string | null
  handler_node_id?: string | null
  api_call_id?: string | null
  file?: string | null
  line?: number | null
  conditional?: string | null
  scope_kind?: 'jsx' | 'svelte_markup' | 'template' | 'dart' | string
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
  props_detail?: ScreenPropDef[]
  events?: ScreenEventBinding[]
  render_conditions?: string[]
  unresolved_navigation?: Array<{
    expression: string
    reason: 'dynamic_target' | 'unresolved' | string
    file?: string | null
    line?: number | null
  }>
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
  dynamic?: boolean
  unresolved?: boolean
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
  props_detail?: ScreenPropDef[]
  events?: ScreenEventBinding[]
  render_conditions?: string[]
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

export type ScreensClientQueryOpts =
  | 'vi'
  | 'en'
  | { lang?: 'vi' | 'en'; sections?: string[] | string; includeEvents?: boolean }

/** Cổng tải dữ liệu `window.nexgraph.screens` từ preload/IPC. */
export interface ScreensClientBridge {
  bundle?: (projectId: string, opts?: ScreensClientQueryOpts) => Promise<ScreensBundleData>
  storyboard?: (projectId: string, opts?: ScreensClientQueryOpts) => Promise<ScreensStoryboardData>
  components?: (projectId: string, opts?: ScreensClientQueryOpts) => Promise<ComponentTreeData>
  state?: (projectId: string, lang?: 'vi' | 'en') => Promise<StateManagementData>
  journeys?: (projectId: string, lang?: 'vi' | 'en') => Promise<UserJourneysData>
}

// =================================================================================================
// G025 · Mở rộng Route Contract/DTO Drift (E02) & 6 loại Kênh Xuyên Tiến trình (E03)
// =================================================================================================

export type DtoFieldDriftKind =
  | 'type_changed'
  | 'type_uninferable'
  | 'added'
  | 'removed'
  | 'nullable_changed'

export interface DtoFieldDrift {
  field: string
  location: 'request' | 'response' | 'params'
  expected_type: string | null
  actual_type: string | null
  drift_kind: DtoFieldDriftKind
  handler_file?: string | null
  handler_line?: number | null
  client_file?: string | null
  client_line?: number | null
}

export interface RouteConsumerHop {
  consumer_id: string
  label: string
  file: string | null
  line: number | null
  /** Tách rõ consumer gọi trực tiếp với consumer gián tiếp 1-hop (`G025 E02`). */
  hop_kind: 'direct' | 'one_hop'
  via_symbol?: string | null
  method?: string | null
  confidence: ViewConfidence
}

export interface RouteContractDetail {
  route_id: string
  method: string
  pattern: string
  framework?: string | null
  service_id?: string | null
  middlewares: Array<{ name: string; file?: string | null; line?: number | null }>
  middleware_parser_supported: boolean
  input_dto_fields: Array<{ name: string; type: string | null }>
  output_dto_fields: Array<{ name: string; type: string | null }>
  status_codes: number[]
  drifts: DtoFieldDrift[]
  direct_consumers: RouteConsumerHop[]
  indirect_consumers: RouteConsumerHop[]
  confidence: ViewConfidence
}

export interface RouteCatalogDriftSummary {
  routes_with_drift: number
  total_drifts: number
  uninferable_types: number
  items: Array<{
    route_id: string
    method: string
    path: string
    drifts: DtoFieldDrift[]
  }>
}

/** Đúng 6 loại kênh xuyên tiến trình của M3 G025 E03 (tách biệt với M5 E11). */
export type CrossServiceChannelType =
  | 'ipc_invoke'
  | 'ipc_event'
  | 'graphql'
  | 'grpc'
  | 'queue_topic'
  | 'websocket'

export interface ChannelEndpointRef {
  id: string
  role: 'sender' | 'receiver' | 'responder'
  symbol_id?: string | null
  label: string
  service_namespace?: string | null
  file: string | null
  line: number | null
  confidence: ViewConfidence
}

export interface CrossServiceChannelItem {
  id: string
  channel_type: CrossServiceChannelType
  key_label: string
  namespace?: string | null
  /** `true` với event một chiều (`ipc_event`, pub/sub emit): tuyệt đối không vẽ cạnh trả về giả. */
  one_way: boolean
  has_response_edge: boolean
  senders: ChannelEndpointRef[]
  receivers: ChannelEndpointRef[]
  schema_ref?: string | null
  missing_consumers?: string[]
  blocking_points?: string[]
  confidence: ViewConfidence
  ipc_channel?: string | null
  graphql_operation_type?: 'query' | 'mutation' | 'subscription' | null
  graphql_operation?: string | null
  graphql_field?: string | null
  grpc_package?: string | null
  grpc_service?: string | null
  grpc_method?: string | null
  queue_system?: string | null
  queue_topic?: string | null
  ws_connection?: string | null
  ws_event?: string | null
}

export interface CrossServiceChannelProtocolStatus {
  channel_type: CrossServiceChannelType
  supported: boolean
  detected_count: number
  unlinked_count: number
  missing_adapter_reason?: string | null
}

export interface CrossServiceTraceView {
  view: 'cross_service'
  channels: CrossServiceChannelItem[]
  unlinked_channels: CrossServiceChannelItem[]
  protocol_status: CrossServiceChannelProtocolStatus[]
  confidence: ViewConfidence
  evidence?: ViewEvidenceItem[]
}
