import type { GraphEdge, GraphNode, Hyperedge, NodeKind } from './graph-types'
import type { ViewConfidence, ViewEvidenceItem } from './view-shell'

// =================================================================================================
// G022 · Điểm nối, độ ổn định và siêu cạnh (B07, B08, B11)
// =================================================================================================

export type RoleMetricKind =
  | 'pagerank'
  | 'hits_hub'
  | 'hits_authority'
  | 'betweenness'
  | 'articulation'
  | 'bridge'
  | 'k_core'
  | 'onion'
  | 'disparity'

export type RoleGraphDirection = 'directed' | 'undirected'
export type RoleProjectionUnit = 'file' | 'module' | 'symbol' | 'community'

export interface RoleMetricComputationMeta {
  graph_direction: RoleGraphDirection
  projection_unit: RoleProjectionUnit
  scope: string
  duplicate_edge_policy: 'collapse' | 'sum_weight' | 'preserve'
  approximated: boolean
  sample_count: number | null
  iterations: number | null
  converged: boolean | null
  budget_exhausted: boolean
  hub_excluded: boolean
  snapshot_label?: string | null
  cancelled?: boolean
}

export interface NodeRoleMetricsItem {
  node_id: string
  label: string
  kind?: NodeKind | string
  file: string | null
  degree: number
  in_degree: number
  out_degree: number
  pagerank: number | null
  hits_hub: number | null
  hits_authority: number | null
  betweenness: number | null
  is_articulation_point: boolean
  k_core: number | null
  onion_layer: number | null
  percentile: number | null
  rank: number
}

export interface RoleBridgeEdge {
  source: string
  target: string
  source_label?: string | null
  target_label?: string | null
  relation?: string | null
  weight: number
  is_bridge: boolean
  disparity_alpha?: number | null
  disparity_retained?: boolean
}

export interface NodeHideSimulationResult {
  hidden_node_ids: string[]
  components_before: number
  components_after: number
  broken_edges: number
  disconnected_node_ids: string[]
  meta: RoleMetricComputationMeta
}

export interface RoleMetricsReport {
  meta: RoleMetricComputationMeta
  metric: RoleMetricKind
  total_nodes: number
  total_edges: number
  nodes: NodeRoleMetricsItem[]
  bridges: RoleBridgeEdge[]
  articulation_points: string[]
  max_k_core: number | null
  max_onion_layer: number | null
  disparity_retained_edges?: number | null
  disparity_total_edges?: number | null
}

/** Độ ổn định & liên kết hướng theo khối/module (G022 B08). `instability` luôn `null` khi `ca + ce === 0`. */
export interface CouplingModuleMetric {
  id: string
  label: string
  ca: number
  ce: number
  /** `ce / (ca + ce)` hoặc `null` khi mẫu số bằng 0 (không tự gán 0 cho nút cô lập). */
  instability: number | null
  abstractness?: number | null
  distance_from_main_sequence?: number | null
  file_count?: number
  symbol_count?: number
}

/** Ô ma trận phụ thuộc DSM đúng hướng hàng (`from`) → cột (`to`). */
export interface CouplingMatrixCell {
  from: string
  to: string
  edge_count: number
  types: Record<string, number>
  /** `instability(from) - instability(to)` khi cả hai xác định; `null` nếu một đầu chưa xác định. */
  instability_delta: number | null
  /** Vi phạm Stable Dependencies Principle (`I(from) < I(to)`). */
  sdp_violation: boolean
  sample_edges?: Array<{ file: string | null; line: number | null; relation: string }>
}

export interface CouplingReport {
  scope: RoleProjectionUnit | string
  delta_convention: 'from_minus_to' | string
  modules: CouplingModuleMetric[]
  cells: CouplingMatrixCell[]
  sdp_violations: CouplingMatrixCell[]
  snapshot_label?: string | null
  cancelled?: boolean
}

/** Thành viên siêu cạnh kèm vai trò (`vai_tro`, G022 B11). */
export interface HyperedgeMemberDetail {
  node_id: string
  label?: string | null
  kind?: NodeKind | string | null
  file?: string | null
  line?: number | null
  /** Vai trò của nút trong siêu cạnh (`sieu_canh_thanh_vien.vai_tro`). */
  vai_tro: string | null
}

export interface HyperedgeDetail extends Hyperedge {
  /** Nguồn tạo siêu cạnh (`sieu_canh.nguon`: `extracted` | `inferred` | tên trình trích xuất). */
  nguon: string
  members: HyperedgeMemberDetail[]
  inferred: boolean
  shared_with_hyperedges?: string[]
  evidence?: ViewEvidenceItem[]
}

export interface HyperedgeLayerData {
  projection: RoleProjectionUnit | string
  total_before_filter: number
  total_after_filter: number
  hyperedges: HyperedgeDetail[]
  hulls: Array<{
    hyperedge_id: string
    label: string
    node_ids: string[]
    render_mode: 'hull' | 'table'
  }>
}

// =================================================================================================
// G023 · Cây cú pháp CST, thử luật AST và hợp nhất chẩn đoán (C07, D05, F08) + Traceback (G029 F06)
// =================================================================================================

export interface CstPosition {
  /** Dòng 0-based (theo LSP/Monaco-offset chuẩn hoá; hiển thị cộng 1 khi cần). */
  line: number
  /** Cột tính theo UTF-16 code units (không lệch sau emoji/ký tự đa byte). */
  utf16_col: number
  /** Offset byte UTF-8 trong cùng phiên bản buffer. */
  byte_offset: number
}

export interface CstRange {
  start: CstPosition
  end: CstPosition
}

export interface CstScopeBinding {
  name: string
  kind: 'variable' | 'parameter' | 'function' | 'class' | 'import' | 'property' | string
  scope_id: string
  parent_scope_id: string | null
  shadowed_by?: string | null
  shadows?: string | null
  declaration_range?: CstRange | null
}

export interface CstInjectionRegion {
  language: string
  parent_language: string
  range: CstRange
  preview?: string | null
}

export interface CstSyntaxErrorNode {
  kind: 'ERROR' | 'MISSING'
  range: CstRange
  text: string
  expected?: string | null
}

export interface CstNodeInfo {
  id: string
  type: string
  kind: string
  is_named: boolean
  field_name?: string | null
  /** Định danh dự phòng khi node không có trường `name` (kiểu `name_child`). */
  name_child?: string | null
  text_preview?: string | null
  range: CstRange
  scope?: CstScopeBinding | null
  children?: CstNodeInfo[]
}

export interface CstSelectionResult {
  file: string
  language: string
  revision: string | null
  buffer_version?: string | number | null
  node: CstNodeInfo | null
  ancestors: CstNodeInfo[]
  errors: CstSyntaxErrorNode[]
  injections: CstInjectionRegion[]
  scopes: CstScopeBinding[]
}

export interface CstQueryResult {
  file: string | null
  language: string | null
  mode: 'cst'
  captures: Array<{
    capture: string
    node: CstNodeInfo
    scope?: CstScopeBinding | null
  }>
  errors: CstSyntaxErrorNode[]
  scopes: CstScopeBinding[]
  truncated: boolean
  elapsed_s: number
}

export type AstRuleCategory = 'sast' | 'smell' | 'design' | 'custom' | string
export type AstRuleSeverity = 'error' | 'warning' | 'info' | 'hint'

export interface AstRuleExemption {
  id: string
  rule_id: string
  file?: string | null
  line?: number | null
  reason: string
  expires_at?: string | null
}

export interface AstRuleTestCase {
  name: string
  code: string
  expect_match: boolean
  language?: string | null
}

export interface AstRuleDefinition {
  id: string
  language: string
  severity: AstRuleSeverity
  category: AstRuleCategory
  version: string
  message: string
  pattern?: string | null
  rule?: Record<string, unknown> | null
  exemptions?: AstRuleExemption[]
  test_cases?: AstRuleTestCase[]
  fixtures_dir?: string | null
}

export interface AstRuleTestOutcome {
  rule_id: string
  case_name: string
  passed: boolean
  expected_match: boolean
  actual_matches: number
  error?: string | null
}

export interface AstRuleDiagnostic {
  rule_id: string
  severity: AstRuleSeverity
  category: AstRuleCategory
  file: string
  line: number
  column: number
  end_line?: number | null
  end_column?: number | null
  message: string
  matched_text?: string | null
  exempted: boolean
  exemption_reason?: string | null
  captures?: Record<string, string | string[]>
}

export interface AstRuleScanResult {
  mode: 'rules'
  rules_evaluated: number
  rules_failed: number
  files_scanned: number
  findings: AstRuleDiagnostic[]
  exempted_findings: AstRuleDiagnostic[]
  rule_errors: Array<{ rule_id: string; error: string }>
  test_outcomes?: AstRuleTestOutcome[]
  truncated: boolean
  elapsed_s: number
}

export type DiagnosticOrigin = 'lsp' | 'scip' | 'parser' | 'ast_rule' | 'sarif' | 'lint'
export type DiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint'

export interface DiagnosticRange {
  start_line: number
  start_col: number
  end_line: number
  end_col: number
}

export interface DiagnosticEvidenceOrigin {
  origin: DiagnosticOrigin
  rule_id: string | null
  code?: string | number | null
  message: string
  severity: DiagnosticSeverity
  revision?: string | null
  stale?: boolean
  raw_uri?: string | null
}

export interface UnifiedDiagnosticItem {
  id: string
  file: string
  range: DiagnosticRange
  severity: DiagnosticSeverity
  rule_id: string | null
  message: string
  /** Mọi nguồn cùng xác nhận lỗi này tại cùng vị trí & rule (không đánh mất xuất xứ khi gộp). */
  origins: DiagnosticOrigin[]
  source_evidences: DiagnosticEvidenceOrigin[]
  enclosing_symbol?: {
    id?: string | null
    label: string
    kind?: string | null
  } | null
  stale: boolean
  working_tree_status: 'current' | 'stale' | 'out_of_scope'
}

export interface UnifiedDiagnosticsResult {
  scope: string
  revision: string | null
  items: UnifiedDiagnosticItem[]
  counts_by_origin: Partial<Record<DiagnosticOrigin, number>>
  counts_by_severity: Record<DiagnosticSeverity, number>
  adapter_limitations: Array<{
    origin: DiagnosticOrigin
    available: boolean
    reason?: string | null
  }>
  truncated: boolean
}

export interface TracebackFrameCandidate {
  file: string
  line: number
  node_id?: string | null
  symbol_label?: string | null
  match_confidence: 'exact' | 'basename_ambiguous' | 'unmatched'
}

export interface TracebackFrame {
  index: number
  raw_line: string
  function_name?: string | null
  file_raw?: string | null
  rel_path?: string | null
  line?: number | null
  col?: number | null
  in_project: boolean
  ambiguous_basename: boolean
  candidates: TracebackFrameCandidate[]
  selected_candidate?: TracebackFrameCandidate | null
  node_id?: string | null
  flow_ids?: number[]
  stale: boolean
}

export interface TracebackInvestigationResult {
  raw_truncated: boolean
  separator_truncated: boolean
  frames: TracebackFrame[]
  linked_flows: number[]
  linked_diagnostics: UnifiedDiagnosticItem[]
  suggested_checks: string[]
  stale: boolean
  revision: string | null
}

// =================================================================================================
// G026 · So đoạn luồng dùng chung (C11)
// =================================================================================================

export interface FlowMotifStep {
  order: number
  node_id: string
  label: string
  object_id?: string | null
  object_label?: string | null
  op: 'read' | 'write' | 'create' | 'update' | 'delete' | 'call' | 'state_change' | string
  file?: string | null
  line?: number | null
  is_utility?: boolean
  is_test?: boolean
  inferred?: boolean
}

export interface FlowSharedSubsequence {
  id: string
  steps_a_range: [number, number]
  steps_b_range: [number, number]
  length: number
  shared_steps: FlowMotifStep[]
  shared_objects: string[]
  state_changes: string[]
  /** Luôn `true`: giống chuỗi không tự suy ra cạnh gọi mới trong đồ thị. */
  inferred_similarity_only: true
}

export interface FlowDivergencePoint {
  step_index_a: number
  step_index_b: number
  reason: string
  step_a?: FlowMotifStep | null
  step_b?: FlowMotifStep | null
}

export interface FlowMotifsComparisonResult {
  flow_a_id: number
  flow_b_id: number
  flow_a_name: string
  flow_b_name: string
  steps_a: FlowMotifStep[]
  steps_b: FlowMotifStep[]
  shared_subsequences: FlowSharedSubsequence[]
  first_divergence: FlowDivergencePoint | null
  divergences: FlowDivergencePoint[]
  truncated: boolean
  limits: {
    max_steps: number
    max_pairs: number
  }
}

// =================================================================================================
// G027 · Chiếu C4, Hạ tầng/CI (không lộ giá trị biến) & Sử dụng Dependency (B13, E05, E06)
// =================================================================================================

export type C4ProjectionMode = 'structure' | 'sequence' | 'deployment'

export interface C4ProjectionLink {
  c4_node_id: string
  static_node_id?: string | null
  provenance: 'declared' | 'inferred' | 'observed'
  flow_ids?: number[]
  deployment_ids?: string[]
  route_ids?: string[]
}

export interface C4ProjectionData {
  projection: C4ProjectionMode
  level: 'context' | 'container' | 'component'
  links: C4ProjectionLink[]
  unobserved_runtime: boolean
  missing_manifests: boolean
}

/** Tham chiếu biến môi trường hạ tầng/CI — TUYỆT ĐỐI không chứa trường giá trị (`value`). */
export interface EnvVarRef {
  key: string
  source_file: string
  line: number | null
  source_kind: 'ci_workflow' | 'compose' | 'k8s' | 'helm_values' | 'iac' | 'code' | 'env_example' | string
  defined_in_example: boolean
  value_redacted: true
}

export interface HelmValuesLink {
  chart_path: string
  template_file: string
  values_file: string
  value_key: string
  line?: number | null
  resolved_key?: string | null
}

export interface OciArtifactRef {
  image: string
  tag?: string | null
  digest?: string | null
  artifact_type?: string | null
  subject?: string | null
  build_context?: string | null
  workflow_file?: string | null
  workflow_job?: string | null
  namespace?: string | null
  workload_name?: string | null
  origin: 'manifest' | 'ci_workflow' | 'inferred'
}

export interface InfraDeploymentView {
  artifacts: OciArtifactRef[]
  helm_links: HelmValuesLink[]
  env_refs: EnvVarRef[]
  entry_traces: Array<{
    workload_id: string
    namespace?: string | null
    workflow_file?: string | null
    entry_node_id?: string | null
    provenance: 'declared' | 'inferred' | 'observed'
  }>
  security_note: string
}

export type TechUsageKind = 'direct_import' | 're_export' | 'lockfile_only' | 'dynamic_import' | 'unknown'

export interface TechDeprecationNotice {
  package_name: string
  ecosystem: string
  current_version: string | null
  deprecated_api?: string | null
  reason: string
  migration_hint?: string | null
  version_source: string
  affected_callers: Array<{
    node_id?: string | null
    file: string
    line?: number | null
  }>
}

export interface TechPackageUsageDetail {
  name: string
  ecosystem: string
  workspace?: string | null
  version: string | null
  dependency_kind: 'runtime' | 'dev' | 'peer' | 'optional' | string
  usage_kind: TechUsageKind
  import_sites: Array<{
    file: string
    line: number
    symbol?: string | null
    via_reexport?: boolean
  }>
  reexport_chains?: string[][]
  lockfile_only_note?: string | null
  deprecations: TechDeprecationNotice[]
}

export interface TechStackUsageReport {
  packages: TechPackageUsageDetail[]
  deprecations: TechDeprecationNotice[]
  truncated: boolean
}

// =================================================================================================
// G028 · Lần dữ liệu (Taint), Cắt lát mã (Slice) & Mô phỏng làm sạch (F01, F02, F03)
// =================================================================================================

export type TaintVerdict = 'FOUND' | 'NO_FLOW' | 'UNKNOWN'

export type TaintStepKind =
  | 'source'
  | 'definition'
  | 'read'
  | 'assign'
  | 'call'
  | 'param_pass'
  | 'return'
  | 'property_access'
  | 'sanitizer'
  | 'sink'
  | 'unknown_boundary'

export interface TaintTraceStep {
  order: number
  kind: TaintStepKind
  file: string
  line: number
  col?: number | null
  node_id?: string | null
  binding_name?: string | null
  property_path?: string[] | null
  /** Thuộc tính/đường dẫn đã được làm sạch riêng lẻ (vd `obj.a` sạch trong khi `obj.b` vẫn bẩn). */
  exclusions?: string[]
  reason?: string | null
  branch_condition?: string | null
  in_model: boolean
}

export interface TaintPath {
  id: string
  source_line: number
  sink_line: number
  steps: TaintTraceStep[]
  sanitizers_hit: string[]
  exclusions_preserved: string[]
  reaches_sink: boolean
  branch_reason?: string | null
}

export interface TaintGap {
  kind: 'out_of_model_call' | 'dynamic_dispatch' | 'budget_exhausted' | 'missing_cfg' | 'alias_limit' | string
  file?: string | null
  line?: number | null
  symbol?: string | null
  detail: string
}

export interface TaintTraceResult {
  verdict: TaintVerdict
  scope: string
  paths: TaintPath[]
  gaps: TaintGap[]
  budget: {
    max_depth: number
    max_paths: number
    exhausted: boolean
  }
  simulated: boolean
}

export type TaintSliceDirection = 'backward' | 'forward' | 'both'

export interface TaintCfgNode {
  id: string
  label: string
  kind: 'entry' | 'block' | 'branch' | 'loop' | 'return' | 'exit' | string
  file: string
  line_start: number
  line_end: number
  dominator_id?: string | null
  post_dominator_id?: string | null
}

export interface TaintCfgEdge {
  from: string
  to: string
  kind: 'unconditional' | 'true' | 'false' | 'loop_back' | 'return' | 'exception' | string
}

export interface TaintSliceResult {
  anchor: {
    file: string
    line: number
    col?: number | null
    binding_name?: string | null
    scope_id?: string | null
  }
  direction: TaintSliceDirection
  included_lines: number[]
  excluded_lines: number[]
  definitions: TaintTraceStep[]
  usages: TaintTraceStep[]
  control_conditions: Array<{
    line: number
    condition: string
    branch?: string | null
  }>
  cfg_nodes?: TaintCfgNode[]
  cfg_edges?: TaintCfgEdge[]
  partial_cfg: boolean
  missing_reason?: string | null
}

export interface TaintWhatIfSanitizerRule {
  id: string
  function_name: string
  signature?: string | null
  clears_property_paths?: string[]
  enabled: boolean
}

export interface TaintSimulationResult {
  simulated: true
  baseline_verdict: TaintVerdict
  simulated_verdict: TaintVerdict
  applied_rules: TaintWhatIfSanitizerRule[]
  baseline_path_ids: string[]
  remaining_paths: TaintPath[]
  eliminated_path_ids: string[]
  gaps: TaintGap[]
  disclaimer: string
}

// =================================================================================================
// G029 · Nhập vết chạy theo run_id & So sánh tĩnh vs chạy thật (F04, F05)
// =================================================================================================

export type RuntimeTraceFormat =
  | 'nexgraph_json'
  | 'coverage_py'
  | 'istanbul'
  | 'v8'
  | 'cpu_profile'
  | 'pprof'
  | 'har'
  | 'otlp'

export type RuntimeSignalType =
  | 'call_count'
  | 'line_coverage'
  | 'cpu_sample'
  | 'http_request'
  | 'span'

export interface RuntimeTraceRun {
  ma_lan_chay?: number
  run_id: string
  format: RuntimeTraceFormat
  signal_type: RuntimeSignalType
  /** SHA-256 hex (64 ký tự) của tệp vết chạy nguồn. */
  source_fingerprint: string
  commit_sha: string | null
  imported_at: number
  observation_count?: number
  unit?: string | null
}

export interface RuntimeTraceObservation {
  ma_quan_sat?: number
  run_id: string
  source_node_id: string | null
  target_node_id: string | null
  file: string | null
  line: number | null
  col: number | null
  signal_type: RuntimeSignalType
  unit: string
  count: number
}

export interface RuntimeTraceImportPreview {
  format: RuntimeTraceFormat
  signal_type: RuntimeSignalType
  source_fingerprint: string
  commit_sha: string | null
  observation_count: number
  matched_nodes: number
  skipped_items: Array<{ reason: string; detail?: string | null }>
  sample_observations: RuntimeTraceObservation[]
}

export interface RuntimeTraceImportRequest {
  run_id: string
  file_path: string
  /** Mặc định `false`; phải bật tường minh từ thao tác người dùng. */
  opt_in: boolean
  format?: RuntimeTraceFormat
  replace_run?: boolean
}

export interface RuntimeTraceImportResult {
  run: RuntimeTraceRun
  observations_recorded: number
  edges_added: number
  skipped_count: number
}

export interface RuntimeTraceDeleteResult {
  run_id: string
  deleted: boolean
  observations_removed: number
}

export type RuntimeDiffStatus =
  | 'matched'
  | 'runtime_only'
  | 'static_unobserved'
  | 'stale_revision'
  | 'coverage_only'

export interface RuntimeAdapterCapability {
  format: RuntimeTraceFormat
  supported: boolean
  signal_type: RuntimeSignalType | null
  has_call_stack: boolean
  unit: string | null
  error_kind?: 'unrecognized' | 'truncated' | null
  note?: string | null
}

export interface RuntimeStaticDiffItem {
  source_node_id: string | null
  target_node_id: string | null
  file: string | null
  line: number | null
  status: RuntimeDiffStatus
  signal_type: RuntimeSignalType | null
  unit: string | null
  observed_value: number | null
  run_ids: string[]
  stale_reason?: string | null
}

export interface RuntimeStaticDiffResult {
  run_ids: string[]
  graph_revision: string | null
  items: RuntimeStaticDiffItem[]
  counts: Record<RuntimeDiffStatus, number>
  adapters: RuntimeAdapterCapability[]
}

// =================================================================================================
// G030 · Ghi chú neo bền & Đóng góp tài liệu ngoài (H06, H10)
// =================================================================================================

export type AnchorRebindStatus = 'bound' | 'ambiguous' | 'unbound'

export interface AnchorAnnotation {
  id: string
  project_id: string
  rel_path: string
  line: number
  node_id: string | null
  content_digest: string
  body: string
  /** `false` = riêng tư (không bao giờ vào `recall()` mặc định hay prompt Nex). */
  shared: boolean
  rebind_status: AnchorRebindStatus
  author: 'user' | 'nex_pinned'
  created_at: number
  updated_at: number
  candidates?: Array<{
    node_id?: string | null
    line: number
    preview?: string | null
  }>
}

export interface DocContributionItem {
  source_id: string
  source_name: string
  content_hash: string
  location_kind: 'page' | 'image' | 'table' | 'cell' | 'heading' | 'chunk' | string
  location_label: string
  shared_with_sources: string[]
  exclusive: boolean
}

// =================================================================================================
// G031 & G032 · Story filmstrip, IR/Direct Edit, Diagram Diff, Quality Gate 4 nhóm & 7-format Export
// =================================================================================================

export type DiagramKind =
  | 'architecture'
  | 'sequence'
  | 'state'
  | 'erd'
  | 'investigation'
  | 'c4'
  | 'flowchart'
  | 'timeline'
  | 'story'
  | 'custom'

export type DiagramDirectEditMode = 'movable' | 'labels'

export interface DiagramIrNode {
  id: string
  label: string
  kind?: string
  source_node_id?: string | null
  file?: string | null
  line?: number | null
  group_id?: string | null
}

export interface DiagramIrEdge {
  id: string
  from: string
  to: string
  label?: string | null
  inferred?: boolean
  has_evidence: boolean
  is_hypothesis?: boolean
  source_file?: string | null
  source_line?: number | null
}

export interface DiagramIr {
  id: string
  kind: DiagramKind
  intent?: string | null
  revision?: string | null
  nodes: DiagramIrNode[]
  edges: DiagramIrEdge[]
  rejected_edges?: DiagramIrEdge[]
  node_budget: number
  edge_budget: number
  truncated: boolean
}

export interface DiagramDirectEditPatch {
  diagram_id: string
  mode: DiagramDirectEditMode
  base_revision?: string | null
  node_positions?: Record<string, { x: number; y: number }>
  label_overrides?: Record<string, string>
  updated_at: number
}

export interface DiagramPlanSuggestion {
  kind: DiagramKind
  title: string
  intent: string
  node_ids: string[]
  coverage_pct: number
  warnings: string[]
  ir?: DiagramIr
}

export type DiagramInputFormat = 'mermaid' | 'drawio' | 'excalidraw' | 'svg'

export type DiagramDiffStatus =
  | 'matched'
  | 'reversed'
  | 'missing_in_diagram'
  | 'extra_in_diagram'
  | 'ambiguous_node'
  | 'unverified'

export interface DiagramDiffItem {
  status: DiagramDiffStatus
  diagram_source?: string | null
  diagram_target?: string | null
  graph_source_id?: string | null
  graph_target_id?: string | null
  label?: string | null
  candidate_node_ids?: string[]
  evidence_file?: string | null
  evidence_line?: number | null
  note?: string | null
}

export interface DiagramDiffResult {
  format: DiagramInputFormat
  revision: string | null
  summary: {
    match: number
    reversed: number
    missing: number
    extra: number
    ambiguous: number
  }
  items: DiagramDiffItem[]
  security_blocked?: boolean
  security_violations?: string[]
}

export type StorySceneKind = 'overview' | 'business' | 'detail' | 'closing'

export interface StoryScene {
  id: string
  order: number
  kind: StorySceneKind
  title: string
  narration: string
  node_ids: string[]
  edge_ids?: string[]
  file?: string | null
  line?: number | null
  target_missing: boolean
  skip_available: boolean
  closing_summary?: string | null
}

export interface StoryFilmstripData {
  project_id?: string
  revision: string | null
  deterministic: boolean
  scenes: StoryScene[]
  ir_ids: string[]
  warnings?: string[]
}

/** 4 nhóm kiểm tra chất lượng sơ đồ (G032 I04). */
export type DiagramQualityGroup = 'content' | 'geometry' | 'readability' | 'source'
export type DiagramQualitySeverity = 'error' | 'warning' | 'info'

export interface DiagramQualityIssue {
  id: string
  group: DiagramQualityGroup
  severity: DiagramQualitySeverity
  code: string
  message: string
  node_id?: string | null
  label?: string | null
  file?: string | null
  line?: number | null
  bounds?: { x: number; y: number; width: number; height: number } | null
  fix_hint?: string | null
}

export interface DiagramReviewResult {
  revision: string | null
  measured_geometry: boolean
  /** `true` khi cổng fail-closed chặn xuất (còn lỗi bảo mật, rò dữ liệu riêng, URL ngoài hoặc tràn nhãn chưa xử lý). */
  fail_closed_blocked: boolean
  issues: DiagramQualityIssue[]
  stats: {
    source_match_pct: number
    simplified_edges: number
    hidden_nodes: number
    overlapping_labels: number
    clipped_labels: number
    private_marker_count: number
  }
  fix_suggestions: string[]
}

/** Đúng 7 định dạng xuất bản ngoại tuyến của G032 I05 (tương thích con với `ExportFormat`). */
export type OfflineExportFormat = 'html' | 'handout' | 'pdf' | 'svg' | 'graphml' | 'gexf' | 'obsidian'

export interface OfflineExportManifest {
  revision: string | null
  scope: 'all' | 'community' | 'node'
  scope_value?: string | null
  included_node_ids: string[]
  included_edge_count: number
  excluded_node_count: number
  included_annotation_ids: string[]
  private_marker_count: number
  external_network_requests: 0
  quality_gate: DiagramReviewResult
}

export interface OfflineExportFormatResult {
  format: OfflineExportFormat
  output_paths: string[]
  bytes: number
  roundtrip_verified?: boolean
  nodes_read_back?: number | null
  edges_read_back?: number | null
  error?: string | null
}

export interface OfflineExportRunResult {
  manifest: OfflineExportManifest
  results: OfflineExportFormatResult[]
  cancelled: boolean
  destination_preserved: boolean
}

export interface M3GraphReadinessMeta {
  nodes?: GraphNode[]
  edges?: GraphEdge[]
  confidence?: ViewConfidence
}
