// Hợp đồng DTO TypeScript cho Mốc 5 (G040–G051).
// Chỉ định nghĩa kiểu dùng chung; mọi kênh IPC/HTTP sẽ nối đồng bộ ở M5.1-int / M5.2-int.

// =================================================================================================
// G040 (D08) · Đo hồi quy truy hồi & đánh giá offline
// =================================================================================================

export type EvalSplitName = 'dev' | 'holdout'

export interface EvalBootstrapCi95 {
  low: number
  high: number
  p_value?: number | null
  n: number
  seed?: number
}

export interface EvalDenominatorSummary {
  total_queries: number
  labeled_queries: number
  paired_queries: number
  excluded_missing_label: number
  error_queries: number
  timeout_queries: number
}

export interface EvalQueryDelta {
  query_id: string
  question: string
  split: EvalSplitName
  baseline_rank?: number | null
  candidate_rank?: number | null
  rank_delta?: number | null
  status: 'improved' | 'regressed' | 'unchanged' | 'missing_label' | 'error' | 'timeout'
  error_detail?: string | null
  top_hit_ids?: string[]
}

export interface EvalSplitMetrics {
  split: EvalSplitName
  method: string
  baseline_method?: string
  recall_at_k: Record<string, number | null>
  ndcg_at_k: Record<string, number | null>
  mrr: number | null
  avg_latency_ms?: number | null
  total_tokens?: number | null
  denominators: EvalDenominatorSummary
  bootstrap_ci_95?: Record<string, EvalBootstrapCi95 | null>
}

export interface EvalSummaryPayload {
  version: string
  revision: string | null
  model_version?: string | null
  created_at: number
  k_values: number[]
  splits: EvalSplitMetrics[]
  comparisons?: Array<{
    baseline: string
    candidate: string
    split: EvalSplitName
    regressed_queries: EvalQueryDelta[]
  }>
  tuning_approved: boolean
  deferral_reason?: string | null
}

// =================================================================================================
// G041 (D06, J09) · Truy vấn gộp batch_query (READ_ONLY) & danh mục công cụ @tools.catalog
// =================================================================================================

export type BatchQueryToolName =
  | 'search'
  | 'get_node'
  | 'get_neighbors'
  | 'get_impact'
  | 'trace_flow'
  | 'list_routes'
  | 'list_screens'
  | 'get_architecture'
  | 'recall'

export interface BatchQueryStep {
  id: string
  tool: BatchQueryToolName
  params: Record<string, unknown>
  depends_on?: string
  ref_field?: string
  limit?: number
}

export interface BatchQueryRequest {
  steps: BatchQueryStep[]
  token_budget?: number
  byte_budget?: number
  max_steps?: number
}

export interface BatchQueryStepResult {
  id: string
  tool: BatchQueryToolName
  status: 'ok' | 'truncated' | 'cancelled' | 'error' | 'denied'
  item_count: number
  bytes: number
  truncated: boolean
  items: unknown[]
  error?: { code: string; message: string } | null
}

export interface BatchQueryResult {
  steps: BatchQueryStepResult[]
  total_bytes: number
  estimated_tokens: number
  truncated: boolean
  cancelled: boolean
  stopped_at_step_id?: string | null
}

export type ToolCatalogEffect = 'read_only' | 'ask' | 'blocked'

export interface ToolCatalogEntry {
  name: string
  purpose: string
  effect: ToolCatalogEffect
  mode: 'ask' | 'plan' | 'edit'
  loaded_in_runtime: boolean
  aliases: string[]
  blocked_reason?: string | null
  parameters_summary?: string
  redacted_example?: unknown
}

// =================================================================================================
// G042 (E07) · Liên kết hợp đồng liên repo (global)
// =================================================================================================

export type GlobalContractProtocol = 'http' | 'grpc' | 'graphql' | 'websocket' | 'event' | 'rpc' | 'dto' | string

export interface GlobalContractItem {
  id: string
  protocol: GlobalContractProtocol
  namespace: string
  method: string
  path: string
  version: string
  provider_project_id: string
  consumer_project_ids: string[]
  status: 'matched' | 'candidate' | 'version_mismatch' | 'unmatched'
  evidence_kind: 'project_reference' | 'external_import' | 'scip_global' | 'http_contract'
  provider_index_age_ms?: number | null
  confidence: 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS'
}

export interface GlobalContractsResult {
  active_project_ids: string[]
  items: GlobalContractItem[]
  total: number
  next_cursor?: string | null
  has_more: boolean
  stale_warning?: string | null
}

// =================================================================================================
// G043 (E11) · Đối chiếu HTTP runtime thực tế (HAR / Playwright trace)
// =================================================================================================

export type ObservedHttpStatus = 'matched' | 'static_unobserved' | 'observed_only'

export interface ObservedHttpShapeMismatch {
  field_path: string
  declared_type?: string | null
  observed_type?: string | null
  kind: 'type_mismatch' | 'missing_in_observed' | 'extra_in_observed'
}

export interface ObservedHttpDiffItem {
  run_id: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | 'ALL'
  path_pattern: string
  status_code: number | null
  observed_count: number
  status: ObservedHttpStatus
  route_node_id?: string | null
  mismatches: ObservedHttpShapeMismatch[]
}

export interface ObservedHttpDiffReport {
  run_id: string
  format: 'har' | 'playwright_trace'
  revision: string | null
  items: ObservedHttpDiffItem[]
  counts: Record<ObservedHttpStatus, number>
  sanitized_secrets_dropped: true
}

// =================================================================================================
// G044 (F07) · Gỡ lỗi đồng bộ mã & đồ thị (@debug.snapshot)
// =================================================================================================

export interface DebugFrameGeneration {
  project_id: string
  session_id: string
  generation: number
  thread_id: number
  frame_id: number
  frame_name: string
  source_path?: string | null
  line?: number | null
}

export interface DebugVariableSlice {
  name: string
  type?: string | null
  value_preview: string
  scope_kind: 'local' | 'closure' | 'global' | string
  redacted: boolean
  truncated: boolean
  byte_length: number
}

export interface DebugSnapshotPayload {
  mention: '@debug.snapshot'
  readOnly: true
  evaluate_invoked: 0
  generation: DebugFrameGeneration
  variables: DebugVariableSlice[]
  shared_names: string[]
  invalidated: boolean
}

// =================================================================================================
// G045 (B12) · Architecture Atlas 2D & tùy chọn hiển thị nâng cao
// =================================================================================================

export interface AtlasNodeMetric {
  id: string
  label: string
  kind: string
  community_id?: string | null
  file_count: number
  symbol_count: number
  coupling_score?: number
  role?: string
  visible: boolean
}

export interface AtlasEdgeEvidence {
  source: string
  target: string
  relation: string
  weight: number
  has_evidence: boolean
  evidence_file?: string | null
  evidence_line?: number | null
}

export interface AtlasStopScene {
  scene_id: string
  title: string
  focus_node_ids: string[]
  hidden_reason?: string | null
}

export interface AtlasGraphPayload {
  view: 'atlas'
  mode: '2d' | '3d' | 'list'
  reduced_motion: boolean
  webgl_available: boolean
  nodes: AtlasNodeMetric[]
  edges: AtlasEdgeEvidence[]
  scenes: AtlasStopScene[]
  selected_hidden_reason?: string | null
}

// =================================================================================================
// G046 (E08) · Trích xuất Design Tokens & ánh xạ UI
// =================================================================================================

export type DesignTokenKind = 'color' | 'font_size' | 'spacing' | 'radius' | 'shadow' | 'other'

export interface DesignTokenDeclaration {
  file: string
  line: number
  scope_selector: string
  raw_value: string
  resolved_value?: string | null
  is_alias: boolean
  cycle_detected?: boolean
  cycle_reason?: string | null
  confidence: 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS'
}

export interface DesignTokenEntry {
  name: string
  kind: DesignTokenKind
  declarations: DesignTokenDeclaration[]
  usages: Array<{ file: string; line: number; component?: string | null }>
  overridden_in_scopes: string[]
  safe_preview_value?: string | null
}

export interface DesignTokensPayload {
  tokens: DesignTokenEntry[]
  cycles_stopped: number
  external_imports_blocked: number
  truncated: boolean
}

// =================================================================================================
// G047 (E09) · Release Manifests, Source Maps & ASAR Inspector
// =================================================================================================

export type ReleaseManifestFormat = 'oci' | 'gradle' | 'cargo' | 'python_wheel' | 'package_json' | 'source_map' | 'asar'

export interface ReleaseManifestEntry {
  bundle_path: string
  format: ReleaseManifestFormat
  package_name?: string | null
  version?: string | null
  status: 'mapped' | 'unmapped' | 'declared_only' | 'unreadable' | 'exceeds_limit'
  source_files: string[]
  warning?: string | null
}

export interface ReleaseManifestPayload {
  revision: string | null
  entries: ReleaseManifestEntry[]
  unmapped_count: number
  unreadable_count: number
  cancelled: boolean
  redacted_sources_content: true
}

// =================================================================================================
// G048 (E10) · Bảng CSV/TSV phân trang & SQLite ngoài chỉ đọc
// =================================================================================================

export type TabularFileFormat = 'csv' | 'tsv' | 'sqlite'

export interface TabularInspectInput {
  path: string
  format?: TabularFileFormat
  table?: string
  columns?: string[]
  offset?: number
  cursor?: string | null
  limit?: number
  sort_by?: string
  sort_dir?: 'asc' | 'desc'
  filter_column?: string
  filter_value?: string
}

export interface TabularColumnSchema {
  name: string
  data_type: string
  readable: boolean
  redacted_reason?: string | null
  max_cell_bytes?: number
}

export interface TabularInspectResult {
  path: string
  format: TabularFileFormat
  snapshot_id?: string | null
  columns: TabularColumnSchema[]
  readable_columns: string[]
  rows: Array<{
    row_id: string
    physical_line?: number | null
    physical_end_line?: number | null
    cells: Record<string, string | number | boolean | null>
  }>
  cell_byte_lengths: Record<string, number[]>
  byte_truncated: boolean
  next_page_cursor?: string | null
  continuation?: string | null
  match_count?: number | null
  error_code?: 'column-evaluation' | string
}

// =================================================================================================
// G049 (K04) · Phiếu hỏi cấu trúc & làm rõ (@session.form)
// =================================================================================================

export type AgentFormFieldKind = 'single_select' | 'multi_select' | 'text'

export interface AgentFormField {
  id: string
  label: string
  kind: AgentFormFieldKind
  required?: boolean
  options?: Array<{ value: string; label: string; description?: string }>
  placeholder?: string
  allowCustom?: boolean
}

export interface AgentFormRequest {
  request_id: string
  session_id: string
  turn_id: string
  idempotency_key: string
  title: string
  description?: string
  fields: AgentFormField[]
  status:
    | 'pending'
    | 'submitting'
    | 'answered'
    | 'skipped'
    | 'cancelled_with_note'
    | 'cancelled_silent'
    | 'expired'
    | 'interrupted'
  /** Trả lời phiếu hỏi tuyệt đối tách rời ApprovalGate, không bao giờ cấp quyền sửa/lệnh. */
  approval_granting: false
}

export interface AgentFormAnswer {
  request_id: string
  session_id: string
  turn_id: string
  idempotency_key: string
  outcome: 'answered' | 'skipped' | 'cancelled_with_note' | 'cancelled_silent'
  answers: Record<string, string | string[]>
  note?: string
  approval_granting: false
}

// =================================================================================================
// G050 (K08) · Subagent cô lập 3 tầng & tác vụ nền (@tasks.status)
// =================================================================================================

export type SubagentTaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unfollowed'

export interface SubagentTaskNode {
  task_id: string
  parent_task_id?: string | null
  owner_web_contents_id: number
  session_id: string
  depth: number
  title: string
  status: SubagentTaskStatus
  read_only: true
  following: boolean
  permission_intersection: string[]
  sources_read: string[]
  cost_usd?: number | null
  error?: string | null
  children: SubagentTaskNode[]
}

export interface SubagentTaskTree {
  session_id: string
  max_depth: number
  max_children: number
  subagent_enabled: boolean
  roots: SubagentTaskNode[]
}

// =================================================================================================
// G051 (K09) · Nhập giọng nói local-first (@composer.draft)
// =================================================================================================

export type VoiceTranscribeStatus =
  | 'idle'
  | 'requesting_mic'
  | 'recording'
  | 'transcribing'
  | 'draft_ready'
  | 'model_missing'
  | 'cancelled'
  | 'error'

export interface VoiceTranscribeResult {
  capture_id: string
  project_id: string
  session_id?: string | null
  status: VoiceTranscribeStatus
  transcript: string
  language?: string
  model_id: string
  duration_ms?: number
  deferred_unavailable?: boolean
  error_code?: string
  message?: string
  local_only: true
  temp_file_cleaned: true
  auto_sent: false
  logged_draft: false
}
