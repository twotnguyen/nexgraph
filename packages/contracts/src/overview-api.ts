import type {
  DbAccessFlowDetail,
  DbAccessFlowSummary,
  DbFlowKind,
  DbSequenceLifeline
} from './db-types'
import type { ArchPattern, FeatureLessonReturnAnchor, ReadingOrderGoal } from './graph-types'
import type { ViewConfidence, ViewEvidenceItem } from './view-shell'

export type { FeatureLessonReturnAnchor, ReadingOrderGoal }

/** Loại dự án được nhận diện tất định ở tầng Overview. */
export type ProjectKind =
  | 'backend'
  | 'web'
  | 'mobile'
  | 'desktop'
  | 'cli'
  | 'library'
  | 'monorepo'
  | 'unknown'

/** Thống kê ngôn ngữ lập trình kèm số tệp, LOC và tỉ trọng %. */
export interface OverviewLanguageStat {
  language: string
  files: number
  loc: number
  bytes?: number
  percent?: number
  pct?: number
}

/** Điểm vào thực thi nổi bật dùng cho mục "Bắt đầu đọc từ đâu". */
export interface OverviewEntryPoint {
  id?: string
  node_id?: string
  label: string
  qualified_name?: string
  kind: string
  detail?: string | null
  file: string | null
  line: number | null
  revision?: string | null
}

/** Tệp trung tâm có độ liên kết cao nhất trong đồ thị. */
export interface OverviewCentralFile {
  id?: string
  file: string
  label?: string
  language?: string
  degree: number
  loc?: number | null
  symbols?: number
  community?: string | null
}

/** Thẻ xem trước dẫn nhanh sang một góc nhìn phân tích trong workspace. */
export interface OverviewPreviewCard {
  id?: string
  tab?: string
  tabId?: string
  title?: string
  label?: string
  description?: string
  summary?: string
  count?: number | null
  status?: string | null
  available?: boolean
}

/** Nhóm chỉ số tổng hợp của dự án cho SummaryStrip (hỗ trợ cả health_* nhúng từ engine). */
export interface OverviewMetrics {
  files: number
  loc: number
  functions: number
  routes: number
  tables: number
  screens: number
  tests: number
  health_score?: number
  health_grade?: 'A' | 'B' | 'C' | 'D' | 'F'
  health_scope_note?: string
}

export interface OverviewArchPatternSummary {
  pattern: string
  label: string
  confidence: string
  summary: string
  score: number
  violations_count: number
}

export interface FeatureGroupEntryRef {
  id?: string
  node_id?: string | null
  label: string
  kind?: string | null
  file?: string | null
  line?: number | null
  detail?: string | null
}

export interface FeatureGroupRouteRef {
  id?: string
  node_id?: string | null
  method?: string | null
  path?: string | null
  label?: string | null
  file?: string | null
  line?: number | null
}

export interface FeatureGroupScreenRef {
  id?: string
  node_id?: string | null
  label: string
  file?: string | null
  line?: number | null
}

export interface FeatureGroupFlowRef {
  id?: number | string
  flow_id?: number | null
  name?: string | null
  label?: string | null
  steps?: number | null
  file?: string | null
  line?: number | null
}

export interface FeatureGroupDbEdge {
  id?: string | number
  node_id?: string | null
  table?: string | null
  full_name?: string | null
  name?: string | null
  op?: string | null
  ops?: string[]
  relation?: string | null
  source_file?: string | null
  file?: string | null
  line?: number | null
}

export interface FeatureGroupNodeRef {
  node_id?: string | null
  id?: string | null
  label: string
  kind?: string | null
  file?: string | null
  line?: number | null
  role?: string | null
}

export interface FeatureGroupCrossRef {
  group_id: string
  group_name: string
  shared_node_ids?: string[]
}

export interface FeatureGroup {
  id: string
  name: string
  kind?: string | null
  summary?: string | null
  rationale?: string | null
  package?: string | null
  confidence?: string | null
  file_count?: number | null
  entry?: FeatureGroupEntryRef | null
  entry_points?: FeatureGroupEntryRef[]
  routes?: FeatureGroupRouteRef[]
  screens?: FeatureGroupScreenRef[]
  flow?: FeatureGroupFlowRef | null
  flows?: FeatureGroupFlowRef[]
  flow_ids?: number[]
  tables?: (string | FeatureGroupDbEdge)[]
  db_edges?: FeatureGroupDbEdge[]
  tests?: FeatureGroupNodeRef[]
  nodes?: FeatureGroupNodeRef[]
  node_ids?: string[]
  shared_node_ids?: string[]
  cross_references?: FeatureGroupCrossRef[]
}

export interface UngroupedOverviewFile {
  file: string
  language?: string | null
  loc?: number | null
  symbols?: number | null
  degree?: number | null
}

export interface UngroupedOverviewEdge {
  source?: string | null
  target?: string | null
  source_file?: string | null
  target_file?: string | null
  types?: string[] | Record<string, number> | null
  relation?: string | null
  type?: string | null
  count?: number | null
  line?: number | null
}

export interface UngroupedOverview {
  reason?: string | null
  files: (string | UngroupedOverviewFile)[]
  edges: UngroupedOverviewEdge[]
  total_files?: number
  total_edges?: number
}

export interface OverviewReadingOrderItem {
  id?: string
  node_id?: string
  label: string
  kind?: string
  step_kind?: string | null
  file?: string | null
  line?: number | null
  revision?: string | null
  rationale?: string | null
  score?: number | null
  detail?: string | null
  depth?: number
  in_cycle?: boolean
}

export interface OverviewReadingOrder {
  goal?: ReadingOrderGoal | string
  rationale?: string | null
  items: OverviewReadingOrderItem[]
}

export interface OverviewPackageBudget {
  available_entries: number
  allocated: number
  files: number
}

export interface FeatureLessonStep {
  id?: string
  step?: number
  order?: number
  title?: string | null
  label?: string | null
  phase?: string | null
  kind?: string | null
  file: string
  line_start: number
  line_end: number
  purpose: string
  return_anchor?: FeatureLessonReturnAnchor | string | null
  node_id?: string | null
}

export interface FeatureLesson {
  id: string
  feature_id?: string | null
  flow_id?: number | null
  title: string
  goal?: ReadingOrderGoal | string | null
  rationale?: string | null
  description?: string | null
  ephemeral?: boolean
  steps?: FeatureLessonStep[]
  by_goal?: Partial<Record<ReadingOrderGoal, FeatureLessonStep[]>>
}

/** Dữ liệu hồ sơ dự án trả về cho thẻ Tổng quan dự án (M1). Hỗ trợ cả shape phẳng lẫn shape phân nhóm từ engine `build_overview`. */
export interface ProjectOverviewData {
  project_id?: string
  project_name?: string
  project_type?: ProjectKind
  project_type_label?: string
  languages?: OverviewLanguageStat[]
  frameworks?: string[]
  arch_pattern?: ArchPattern | OverviewArchPatternSummary | null
  identity?: {
    project_type: ProjectKind
    languages: OverviewLanguageStat[]
    frameworks: string[]
    arch_pattern: OverviewArchPatternSummary | null
  }
  metrics: OverviewMetrics
  health?: {
    score: number
    grade: 'A' | 'B' | 'C' | 'D' | 'F'
    scope_note?: string
  } | null
  health_scope_note?: string
  entry_points?: OverviewEntryPoint[]
  central_files?: OverviewCentralFile[]
  start_here?: {
    entry_points: OverviewEntryPoint[]
    central_files: OverviewCentralFile[]
    recommended_tour_available?: boolean
    package_budgets?: Record<string, OverviewPackageBudget> | null
    feature_groups?: FeatureGroup[] | null
    ungrouped_overview?: UngroupedOverview | null
    reading_orders?: Partial<Record<ReadingOrderGoal, OverviewReadingOrder | OverviewReadingOrderItem[]>> | null
  }
  feature_groups?: FeatureGroup[] | null
  ungrouped_overview?: UngroupedOverview | null
  reading_orders?: Partial<Record<ReadingOrderGoal, OverviewReadingOrder | OverviewReadingOrderItem[]>> | null
  goal?: ReadingOrderGoal
  reading_order?: OverviewReadingOrderItem[]
  preview_cards: OverviewPreviewCard[]
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
}

/** Phương thức HTTP chuẩn hoá của route/client call. */
export type ApiHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | 'ANY'

export interface ApiRouteHandler {
  id: string
  label: string
  file: string | null
  line: number | null
}

export interface ApiRouteClientRef {
  id: string
  label: string
  file: string | null
  line: number | null
  method?: string | null
  url?: string | null
  confidence: 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS'
}

export interface ApiRouteTableTouch {
  id: string
  name: string
  full_name: string
  ops: string[]
}

/** Một endpoint HTTP được trích xuất từ mã nguồn backend/server. */
export interface ApiRouteItem {
  id: string
  handler_id?: string | null
  method: ApiHttpMethod | string
  path: string
  route_key: string
  framework?: string
  handler: ApiRouteHandler | null
  controller_or_module: string | null
  middlewares: string[]
  input_dto: string | string[] | null
  output_dto: string | string[] | null
  tables_touched: (string | ApiRouteTableTouch)[]
  clients: ApiRouteClientRef[]
  confidence: 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS'
  file: string | null
  line: number | null
  revision?: string | null
}

/** Lời gọi HTTP từ client (frontend/mobile) chưa khớp được endpoint server nào trong kho. */
export interface ApiUnmatchedClientCall {
  id: string
  caller_id?: string | null
  caller_label?: string
  label?: string
  method: string
  path: string
  route_key?: string | null
  library?: string
  file: string | null
  line: number | null
  confidence: 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS'
  reason?: string | null
}

export interface ApiRoutesSummaryStats {
  total_routes: number
  matched_routes: number
  orphan_routes: number
  unmatched_calls: number
  methods_breakdown: Record<string, number>
  modules_breakdown?: Record<string, number>
}

/** Danh mục endpoint HTTP + ma trận client ↔ endpoint (M1). */
export interface ApiRoutesCatalog {
  routes: ApiRouteItem[]
  unmatched_client_calls: ApiUnmatchedClientCall[]
  modules?: string[]
  truncated?: boolean
  supported_frameworks?: string[]
  revision?: string | null
  stats: ApiRoutesSummaryStats
}

export type SequenceLifelineRole = 'client' | 'route' | 'handler' | 'service' | 'repo' | 'db'

export interface SequenceLifeline extends DbSequenceLifeline {
  role?: SequenceLifelineRole
}

/**
 * Chi tiết sơ đồ tuần tự dùng chung giữa DatabaseView (`DbAccessFlowDetail`) và ApiView (`kind: 'http' | 'code'`).
 * Hỗ trợ đầy đủ route chạm 0 bảng (`tables: []`, `stats.tables === 0`).
 */
export type SequenceDetail = Omit<DbAccessFlowDetail, 'flow' | 'lifelines'> & {
  flow: Omit<DbAccessFlowSummary, 'kind'> & { kind: DbFlowKind | 'http' | 'code' }
  lifelines: SequenceLifeline[]
}

export interface ApiRouteSequenceMeta {
  id: string
  method: string
  path: string
  controller_or_module: string | null
  file: string | null
  line: number | null
}

/** Kết quả truy vết sơ đồ tuần tự của một HTTP route (Client -> Route -> Handler -> Service -> Repo -> DB). */
export interface ApiRouteSequence {
  route: ApiRouteItem | ApiRouteSequenceMeta
  detail: SequenceDetail
  mermaid?: string
}

/** Kết quả xuất danh mục API (OpenAPI 3.0 YAML hoặc Markdown) từ engine. */
export interface ApiRoutesExportResult {
  format: 'openapi' | 'markdown'
  content: string
  filename: string
}
