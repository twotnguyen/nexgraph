// Hình dạng JSON v1 của engine (xem roadmap, "Hình dạng JSON v1"). Đổi ở đây thì đổi cả engine/api/serialize.py.
export type NodeKind =
  | 'repository' | 'package' | 'directory' | 'file' | 'module' | 'class' | 'mixin' | 'enum' | 'extension'
  | 'function' | 'method' | 'test' | 'widget' | 'screen' | 'route' | 'document' | 'concept'
  | 'type' | 'variable' | 'table' | 'resource' | 'config_key'

export interface GraphNode {
  id: string
  kind: NodeKind
  label: string
  qualified_name: string
  language: string | null
  file: string | null
  line_start: number | null
  line_end: number | null
  is_test: boolean
  origin: string
  signature: string | null
  community: null
  /** ID tương thích Graphify (SQLite v10, không UNIQUE; giữ `id` chuẩn bất biến). */
  id_graphify?: string | null
  /** Cộng đồng Leiden của nút (SQLite v10 `nut.ma_khoi`); null khi chưa phân cụm hoặc bị lọc theo mô hình. */
  community_id?: number | null
  /** Nhãn cộng đồng đã đồng bộ (AI/người dùng duyệt); null khi chưa có nhãn. */
  community_label?: string | null
  /** Dòng khớp trong tệp test khi tra cứu qua text fallback (G003 / tests-for). */
  match_line?: number | null
  /** Thông tin trích xuất một phần khi tệp gặp lỗi cú pháp cục bộ (G004 / A03). */
  partial_extraction?: PartialExtractionInfo | null
}

/** Thông tin nút chi tiết trả về từ `get_node` (G004). */
export interface GraphNodeDetail extends GraphNode {
  hyperedge_count?: number
  hyperedges?: Hyperedge[]
  partial_extraction?: PartialExtractionInfo | null
}

export interface Evidence {
  file: string | null
  line: number
  col: number | null
}

export type EdgeControlLabel = 'await' | 'maybe' | 'loop' | 'await_loop' | 'maybe_loop'

export interface GraphEdge {
  id: number
  source: string
  target: string
  type: string
  subtype: string | null
  confidence: 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS'
  confidence_score: number
  origin: string
  evidence: Evidence | null
  /** Giải thích ngữ nghĩa mức cạnh (SQLite v10 `canh.giai_thich`). */
  rationale?: string | null
  /** Thứ tự lời gọi trong thân hàm (SQLite v10 `canh.thu_tu_goi`). */
  call_order?: number | null
  /** Nhãn luồng điều khiển (SQLite v10 `canh.nhan_dieu_khien`). */
  control_label?: EdgeControlLabel | null
}

/** Siêu cạnh 3NF nối nhiều nút thành viên (SQLite v10 `sieu_canh`, mở rộng vai trò M3 `G022`). */
export interface Hyperedge {
  id: string
  label: string
  relation: string
  nodes: string[]
  confidence: 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS'
  confidence_score: number
  origin: string
  /** Nguồn nguyên gốc (`sieu_canh.nguon`, G022 B11). */
  nguon?: string | null
  /** Thành viên kèm vai trò (`sieu_canh_thanh_vien.vai_tro`, G022 B11). */
  members?: Array<{
    node_id: string
    vai_tro: string | null
    label?: string | null
  }>
  rationale?: string | null
  file?: string | null
}

export interface Neighborhood {
  nodes: GraphNode[]
  edges: GraphEdge[]
  truncated: boolean
  total?: number | null
  next_cursor?: string | null
  has_more?: boolean
  hidden_count?: number
}

export interface NeighborQuery {
  node: string
  types?: string[]
  relations?: string[]
  direction?: 'in' | 'out' | 'both'
  depth?: number
  limit?: number
  cursor?: string | null
  cross_check?: boolean
  view?: 'database' | string
}

/** `running`: job tổng quát (clone, ingest…) của `JobManager.start_task`. */
export type JobState = 'queued' | 'structure' | 'resolve' | 'running' | 'waiting_llm' | 'done' | 'error' | 'cancelled'

export interface Job {
  job_id: string
  /** `null` với job không gắn dự án (clone). */
  project_id: string | null
  state: JobState
  files_done: number
  files_total: number
  message: string | null
  /** `index` | `clone` | `ingest` | … */
  kind?: string
  result?: Record<string, unknown> | null
}

/** Nguồn tải từ URL của một dự án (`<data_dir>/sources/<pid>/`), trong graph là `file`. */
export interface SourceItem {
  name: string
  file: string
  size: number
  added_at: number
  url: string | null
}

export interface ProjectSummary {
  project_id: string
  path: string
  name: string
  storage: 'in_project' | 'app_dir'
  is_git?: boolean
  last_indexed_at?: number | null
  last_index_commit?: string | null
  /** Lỗi đọc lần lập chỉ mục cuối trong graph.db (M3); null/undefined = bình thường. */
  last_index_error?: string | null
}

export interface PartialExtractionInfo {
  error_line: number | null
  symbols_extracted: number
  warning: string
}

export interface CoverageSummary {
  candidates: number | null
  included: number
  partial: number
  excluded: number
  unindexed: number
  skipped: number
  failed: number
  coverage_pct: number | null
  unresolved_refs: number
}

export interface ParseErrorItem {
  file: string
  language: string
  phase: string
  line?: number | null
  error_line?: number | null
  location?: string
  kind: string
  message?: string
  detail?: string | null
  remediation?: string
}

export interface ParseErrorsSummary {
  total: number
  by_kind?: Record<string, number>
  by_language?: Record<string, number>
  groups?: unknown[]
  files: ParseErrorItem[]
}

export interface CodeSlice {
  file: string
  start: number
  end: number
  text: string
  language: string | null
  stale: boolean
  /** Engine mới: `true` khi trả cả tệp dài hơn MAX_CODE_LINES mà bị cắt ở cuối (REV-21). */
  truncated?: boolean
  partial_extraction?: PartialExtractionInfo | null
}

export interface GraphStats {
  files: number
  nodes_by_kind: Record<string, number>
  edges_by_type: Record<string, number>
  languages: Record<string, number>
  unresolved: number
  /** Số tham chiếu thất bại trong `tham_chieu_chua_phan_giai` (W2.3). */
  unresolved_ref_count?: number
  /** Tỉ lệ lời gọi đã phân giải thành công trong khoảng [0, 1] (W2.3). */
  call_resolution_rate?: number | null
  /** Tổng số siêu cạnh trong `sieu_canh` (SQLite v10). */
  hyperedges?: number
  indexed_at?: number | null
  index_commit?: string | null
  head_commit?: string | null
  changed_files?: number | null
  stale?: boolean
  pipeline_mismatch?: boolean
  resolution_config_changed?: boolean
  stale_reasons?: string[]
  changed_file_paths?: string[]
  coverage?: CoverageSummary
  parse_errors?: ParseErrorsSummary | ParseErrorItem[]
  unmapped_files?: string[]
  generic_languages?: string[]
  /** Thống kê sức khỏe chỉ mục ngữ nghĩa (`graph_stats(sections='retrieval_health')`, G024 D07). */
  retrieval_health?: Record<string, unknown> | null
}

/** Bí danh tương thích cho `GraphStats` (W2.3). */
export type ProjectStats = GraphStats

export interface SearchExplain {
  total?: number
  matched_terms?: string[]
  breakdown?: Record<string, number>
  [key: string]: unknown
}

export interface SearchHit {
  node: GraphNode
  score: number
  partial_extraction?: PartialExtractionInfo | null
  explain?: SearchExplain | null
}

export interface CrossCheckEnclosing {
  name?: string | null
  kind?: string | null
}

export interface CrossCheckPayload {
  target?: GraphNode
  graph_caller_count?: number
  graph_calls?: Array<{
    caller?: GraphNode | null
    file?: string | null
    line?: number | null
    edge_id?: number | null
    confidence?: string | null
    category?: string
  }>
  text_only?: Array<{
    file: string
    line: number
    text?: string
    enclosing?: string | CrossCheckEnclosing | null
    category?: string
  }>
  aliases?: Array<{
    alias?: string
    target?: string
    file?: string | null
    line?: number | null
    text?: string
    enclosing?: string | CrossCheckEnclosing | null
    kind?: string
    [key: string]: unknown
  }>
  unresolved?: Array<{
    file?: string | null
    line?: number | null
    column?: number | null
    ref_name?: string
    ref_type?: string
    status?: string
    caller_id?: string
    caller_label?: string
    text?: string
    enclosing?: string | CrossCheckEnclosing | null
    category?: string
    [key: string]: unknown
  }>
  comments?: Array<{
    file?: string | null
    line?: number | null
    text?: string
    enclosing?: string | CrossCheckEnclosing | null
    category?: string
    counts_as_caller?: boolean
    [key: string]: unknown
  }>
  strings?: Array<{
    file?: string | null
    line?: number | null
    text?: string
    enclosing?: string | CrossCheckEnclosing | null
    category?: string
    counts_as_caller?: boolean
    [key: string]: unknown
  }>
  config?: Array<{
    file?: string | null
    line?: number | null
    key?: string
    category?: string
    value_redacted?: boolean
    [key: string]: unknown
  }>
  non_caller_count?: number
  summary?: Record<string, number>
  [key: string]: unknown
}

export interface CallersOptions {
  node: string
  depth?: number
  limit?: number
  crossCheck?: boolean
}

export interface CallersResult {
  nodes: GraphNode[]
  edges: GraphEdge[]
  truncated: boolean
  total: number
  cross_check?: CrossCheckPayload | null
  [key: string]: unknown
}

export type AstRewriteAction = 'rewrite' | 'rename' | 'move'

export interface AstRewriteRuleRef {
  id: string
  version?: number
  kind: 'allowed' | 'forbidden' | 'required' | 'orphan' | 'reachable' | string
  [key: string]: unknown
}

export interface AstRewriteRuleSetInput {
  id?: string
  version?: number
  rule_set_hash?: string
  rules: readonly AstRewriteRuleRef[] | readonly object[]
}

export interface AstRewriteArchViolation {
  stable_id: string
  rule_id: string
  rule_kind: 'allowed' | 'forbidden' | 'required' | 'orphan' | 'reachable' | string
  severity: 'error' | 'warning' | 'info' | string
  granularity: 'file' | 'folder' | 'block'
  message: string
  reason?: string | null
  from_id?: string | null
  to_id?: string | null
  from_file?: string | null
  to_file?: string | null
  from_folder?: string | null
  to_folder?: string | null
  from_block?: string | null
  to_block?: string | null
  edge_id?: number | string | null
  line?: number | null
}

export interface AstRewritePreviewHunk {
  hunk_id: string
  file: string
  start_line: number
  end_line: number
  old_lines: string[]
  new_lines: string[]
  hunk_digest: string
  eol: 'CRLF' | 'LF' | 'MIXED' | string
  group_id: string
  before_sha256: string
  after_sha256: string
  diff_text?: string
  ambiguity_reason?: string | null
}

export interface AstRewriteRequiredGroup {
  group_id: string
  reason: string
  hunk_ids: string[]
  files: string[]
  must_apply_together: true
  dependent_on?: string[]
}

export interface AstRewriteConflictWarning {
  kind:
    | 'name_collision'
    | 'ambiguous_match'
    | 'ambiguous_reference'
    | 'stale_revision'
    | 'protected_path'
    | 'cycle_introduced'
    | 'unverified_reference'
    | string
  file?: string | null
  line?: number | null
  symbol?: string | null
  detail: string
  blocking: boolean
}

export interface AstRewriteParseIssue {
  file: string
  line: number
  column?: number | null
  message: string
  kind: 'syntax_error' | 'unresolved_import' | 'placeholder_leftover' | string
}

export interface AstRewritePreviewResult {
  /** Xem trước tái cấu trúc chỉ chạy trong RAM, tuyệt đối không ghi lên đĩa. */
  in_memory_only: true
  files_written: 0
  action: AstRewriteAction
  base_revision: string | null
  target: string
  replacement?: string | null
  new_name?: string | null
  move_to?: string | null
  blocked: boolean
  block_reason?: string | null
  hunks: AstRewritePreviewHunk[]
  required_groups: AstRewriteRequiredGroup[]
  file_hashes_before: Record<string, { sha256: string; eol: 'CRLF' | 'LF' | 'MIXED' | string }>
  parse_issues: AstRewriteParseIssue[]
  arch_violations: AstRewriteArchViolation[]
  new_cycles: { files: string[]; size: number }[]
  warnings: AstRewriteConflictWarning[]
  summary: {
    files_touched: number
    hunks_count: number
    groups_count: number
    blocking_issues: number
  }
}

/** Tuỳ chọn tìm kiếm cấu trúc AST (W4.1), CST/Rules (G023) và xem trước tái cấu trúc trong RAM (G039 G08). */
export interface AstSearchOptions {
  /** Ngôn ngữ đích (tên engine chấp nhận); vắng = suy từ mẫu/tệp. */
  lang?: string | null
  limit?: number
  timeoutS?: number
  captures?: boolean
  context?: number
  excludePattern?: string | null
  mode?: 'pattern' | 'ast' | 'cst' | 'rules' | 'rewrite_preview'
  action?: AstRewriteAction
  target?: string
  replacement?: string
  new_name?: string
  move_to?: string
  rule_set?: AstRewriteRuleSetInput
  scope_files?: string[]
  expected_revision?: string
}

export interface AstSearchMatch {
  file: string
  line: number
  column: number
  end_line: number | null
  end_column: number | null
  text: string
  captures?: Record<string, string | string[]>
  context_before?: Array<{ line: number; text: string }>
  context_after?: Array<{ line: number; text: string }>
}

export interface AstSearchResult {
  matches: AstSearchMatch[]
  truncated: boolean
  lang: string | null
  elapsed_s: number
  mode?: 'pattern' | 'ast' | 'cst' | 'rules' | 'rewrite_preview'
  rewrite_preview?: AstRewritePreviewResult | null
}

export type BlockKind = 'directory' | 'package' | 'community' | 'file' | 'group'

export type ArchViewName = 'blocks' | 'features' | 'folder' | 'logic' | 'capability' | 'swimlane' | 'c4' | 'atlas'

export interface ArchViewOptions {
  parent?: string
  view?: ArchViewName
  focus?: string | null
}

export interface ArchBlock {
  id: string
  label: string
  kind: BlockKind
  size: number
  symbols: number
  drillable: boolean
  view?: ArchViewName
  files?: string[]
  description?: string | null
  layer?: string | null
}

export interface ArchLink {
  from: string
  to: string
  count: number
  types: Record<string, number>
}

export interface ArchSnapshotSummary {
  id: number
  commit_sha: string
  created_at: number
}

export interface ArchView {
  parent: { id: string; label: string } | null
  blocks: ArchBlock[]
  links: ArchLink[]
  view?: ArchViewName
  focus?: Record<string, unknown> | null
  /** Mã commit 40 ký tự gắn với ảnh chụp kiến trúc hiện tại (W2.5). */
  commit_sha?: string | null
  /** Danh sách ảnh chụp kiến trúc đã lưu (`anh_chup_kien_truc`, tối đa 20 bản). */
  snapshots?: ArchSnapshotSummary[]
}

export interface CommunityViewInfo {
  id: string
  label: string
  size: number
  cohesion: number
  file_count: number
}

export interface CommunityBoundaryEdge {
  source_file: string
  target_file: string
  count: number
  type?: string
  types?: Record<string, number>
  source_community?: string | null
  source_community_label?: string | null
  target_community?: string | null
  target_community_label?: string | null
  [key: string]: unknown
}

export interface CommunityBoundary {
  incoming: CommunityBoundaryEdge[]
  outgoing: CommunityBoundaryEdge[]
  incoming_count: number
  outgoing_count: number
  neighbor_communities: Array<{ id: string; label: string; edge_count: number }>
}

export interface CommunityViewNode {
  id: string
  kind: NodeKind
  label: string
  qualified_name: string
  file: string | null
  line_start: number | null
  line_end: number | null
  community: string | null
  language?: string | null
  is_test?: boolean
  origin?: string
  signature?: string | null
  [key: string]: unknown
}

export interface CommunityRepresentative {
  file: string
  block_id: string
  degree: number
  symbols: number
}

export interface CommunityViewResult {
  community: CommunityViewInfo
  nodes: CommunityViewNode[]
  representatives: CommunityRepresentative[]
  truncated: boolean
  boundary?: CommunityBoundary
  [key: string]: unknown
}

export interface ArchDeltaOptions {
  base?: string
  head?: string
  scope?: string
}

export interface ArchDeltaRenameCandidate {
  old_path: string
  new_path: string
  old_symbol?: string | null
  new_symbol?: string | null
  confidence: 'unique' | 'ambiguous' | string
  evidence?: string | null
}

export interface ArchDeltaLink {
  from: string
  to: string
  count: number
  types: Record<string, number>
  is_reverse: boolean
  creates_cycle: boolean
}

export interface ArchDeltaChangedBlock {
  id: string
  label: string
  kind: BlockKind
  old_size: number
  new_size: number
  old_symbols: number
  new_symbols: number
}

export interface ArchDeltaChangedLink {
  from: string
  to: string
  old_count: number
  new_count: number
  delta: number
  types: Record<string, number>
}

export interface ArchDeltaSummary {
  added_blocks: number
  removed_blocks: number
  changed_blocks: number
  added_links: number
  removed_links: number
  changed_links: number
  new_reverse_links: number
  new_cycle_links: number
}

/** Khác biệt kiến trúc tất định giữa hai mốc commit/snapshot (W2.5 / M4 G036 G07). */
export interface ArchDelta {
  base_commit: string | null
  head_commit: string | null
  base_sha?: string | null
  head_sha?: string | null
  status?: 'ok' | 'no_git' | 'not_repo' | 'partial' | 'missing_snapshot' | string
  partial_reason?: string | null
  scope?: string | null
  base_source: 'snapshot' | 'git_show' | 'empty'
  head_source: 'current' | 'snapshot'
  renames?: ArchDeltaRenameCandidate[]
  added_blocks: ArchBlock[]
  removed_blocks: ArchBlock[]
  changed_blocks: ArchDeltaChangedBlock[]
  added_links: ArchDeltaLink[]
  removed_links: ArchLink[]
  changed_links: ArchDeltaChangedLink[]
  new_reverse_links: ArchDeltaLink[]
  new_cycle_link: boolean
  new_cycle_links?: ArchDeltaLink[]
  symbol_changes?: Array<{
    status: 'added' | 'removed' | 'modified' | 'moved' | 'renamed'
    label: string
    qualified_name?: string
    file?: string | null
    old_file?: string | null
    block_id?: string | null
  }>
  capability_changes?: Array<{
    capability: string
    status: 'added' | 'removed' | 'changed'
    detail?: string
  }>
  summary: ArchDeltaSummary
}

export interface ArchEvidence {
  edge: GraphEdge
  file: string
  line: number
  source_label?: string
  target_label?: string
  target_file?: string
}

export type ArchPatternConfidence = 'high' | 'medium' | 'low'

export interface ArchLayerSummary {
  id: string
  label: string
  role: string
  files: number
  symbols: number
  sample_paths: string[]
  block_ids: string[]
}

export interface ArchLayerFlow {
  from_layer: string
  to_layer: string
  edge_count: number
  is_violation: boolean
}

export interface ArchPattern {
  primary_id: string
  primary_name: string
  confidence: ArchPatternConfidence
  score: number
  summary: string
  secondary_tags: string[]
  frameworks: string[]
  layers: ArchLayerSummary[]
  layer_flows: ArchLayerFlow[]
  violations_count: number
  evidence: { label: string; path: string; reason: string }[]
}

export interface PreflightSubdir {
  path: string
  files: number
  loc: number
  estimated_seconds: number
}

export interface PreflightLanguageStats {
  files: number
  loc: number
  bytes: number
}

export interface PreflightHeavyFile {
  path: string
  bytes: number
  loc: number
  language: string
  reason: string
}

export interface PreflightLongLineFile {
  path: string
  bytes: number
  max_line_bytes: number
  avg_bytes_per_line: number
  language: string
  reason: string
}

export interface PreflightGeneratedDir {
  path: string
  files: number
  bytes: number
  reason: string
}

export interface PreflightPhaseEstimate {
  phase: string
  files: number
  loc: number
  estimated_seconds: number
  estimated_ram_mb: number
  estimated_chunks?: number
}

export interface ScanPreflight {
  total_files: number
  total_loc: number
  total_bytes: number
  estimated_seconds: number
  estimated_ram_mb: number
  suggested_subdirs: PreflightSubdir[]
  language_breakdown: Record<string, PreflightLanguageStats>
  heavy_files?: PreflightHeavyFile[]
  long_line_files?: PreflightLongLineFile[]
  generated_dirs?: PreflightGeneratedDir[]
  exclusion_reasons?: Record<string, number>
  excluded_count?: number
  policy_enforced?: boolean
  phase_estimates?: Record<string, PreflightPhaseEstimate>
  scope_snapshot?: { digest?: string; effective_files?: number; policy_enforced?: boolean }
}

export interface ScanOptions {
  subdir?: string
  exclude?: string[]
  policyExclude?: string[]
  includeGlobs?: string[]
  includeDocs?: boolean
  includeMedia?: boolean
  includeConfig?: boolean
  includeImages?: boolean
}

export interface ScanInfo {
  files: number
  by_language: Record<string, number>
  large: boolean
  threshold: number
  top_dirs: { path: string; files: number }[]
  unreadable_paths?: string[]
  unreadable_count?: number
  preflight?: ScanPreflight
}

/** Bí danh tương thích cho kết quả `/scan` (W1.4). */
export type ScanResult = ScanInfo

export type ChangeStatus = 'M' | 'A' | 'D' | 'R'

export interface ChangedFile {
  path: string
  status: ChangeStatus
  old_path: string | null
}

export interface ImpactedNode {
  node: GraphNode
  score: number
  hops: number
}

export interface StructuralRemovedSymbol {
  node_id: string
  label: string
  qualified_name: string
  kind: string
  file: string | null
  line_start: number | null
}

export interface StructuralRenamedSymbol {
  old_node_id: string
  new_node_id: string
  old_label: string
  new_label: string
  kind: string
  file: string | null
}

export interface StructuralDanglingCaller {
  caller_id: string
  caller_label: string
  caller_file: string | null
  line: number | null
  target_id: string
  target_label: string
  target_file: string | null
}

export interface StructuralDanglingImporter {
  importer_file: string
  target_file: string
  line: number | null
}

export interface StructuralSignatureChange {
  node_id: string
  label: string
  qualified_name: string
  file: string | null
  line_start: number | null
  old_signature: string | null
  new_signature: string | null
}

export interface StructuralParseError {
  file: string
  kind: string
  message: string
  line: number | null
}

/** Khác biệt cấu trúc sau khi sửa mã nguồn (W2.2). */
export interface StructuralDelta {
  touched_files: string[]
  removed_symbols: StructuralRemovedSymbol[]
  renamed_symbols: StructuralRenamedSymbol[]
  dangling_callers: StructuralDanglingCaller[]
  dangling_importers: StructuralDanglingImporter[]
  signature_changes: StructuralSignatureChange[]
  new_import_cycles: { files: string[]; size: number }[]
  parse_errors: StructuralParseError[]
  suppressed_files: string[]
  elapsed_ms: number
}

export type RiskLevel = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'

/** Tóm tắt rủi ro 4 bậc kèm các trục thiếu dữ liệu tường minh (`unused_axes`, W2.3). */
export interface RiskSummary {
  level: RiskLevel
  direct: number
  impacted: number
  flows: number
  modules: number
  unused_axes: string[]
}

/** Cặp tệp thường sửa cùng nhau theo lịch sử Git (Zimmermann 2005, W2.4 / M4 G036 G03). */
export interface GitCouplingPair {
  file_a: string
  file_b: string
  co_changes: number
  changes_a: number
  changes_b: number
  coupling: number
  max_denom?: number
  coupling_max?: number
  cross_cluster?: boolean
  window?: string | null
  shared_commits?: Array<{ sha: string; subject: string; timestamp?: number | string }>
}

/** Kết quả `GET /changes`: vùng đổi, vùng ảnh hưởng, test liên quan, test gap, structural delta, rủi ro và git coupling. */
export interface Changes {
  base: 'git_head' | 'last_index'
  base_commit: string | null
  note: string | null
  changed_files: ChangedFile[]
  changed_nodes: GraphNode[]
  impacted: ImpactedNode[]
  tests: GraphNode[]
  test_gaps: GraphNode[]
  truncated: boolean
  structural_delta?: StructuralDelta | null
  risk_summary?: RiskSummary | null
  git_coupling?: GitCouplingPair[]
  cochange_status?: 'ok' | 'no_git' | 'not_repo' | 'insufficient_history' | 'shallow_clone' | string
}

/** Bí danh tương thích cho `Changes` (Wave 2). */
export type ChangesResult = Changes

export type VerifyLayerStatus = 'pass' | 'warn' | 'fail' | 'skipped'

/** Chẩn đoán biên dịch/kiểu lấy từ LSP trong Desktop để gửi lên tầng 2 của Verification (2D). */
export interface VerifyLspDiagnostic {
  file: string
  line: number
  column?: number | null
  end_line?: number | null
  severity: 'error' | 'warning' | 'info' | 'hint'
  message: string
  source?: string | null
  code?: string | number | null
}

export interface VerifyOptions {
  files?: string[]
  includeHttp?: boolean
  claims?: (Record<string, unknown> | string)[]
  include_hunks?: boolean
  sections?: ('doc_drift' | 'taint_delta' | 'caller_snapshots' | 'signature_diff' | string)[] | string
  scope?: 'working' | 'session' | string
  base?: string
  head?: string
}

/** Báo cáo Deterministic Verification 4 lớp (`POST /v1/projects/{id}/verify`, 2D). */
export interface VerificationReport {
  ok: boolean
  status: 'pass' | 'warn' | 'fail'
  elapsed_ms: number
  structural_delta: {
    status: VerifyLayerStatus
    issue_count: number
    data: StructuralDelta
  }
  lsp_diagnostics: {
    status: VerifyLayerStatus
    error_count: number
    warning_count: number
    items: VerifyLspDiagnostic[]
  }
  architecture_rules: {
    status: VerifyLayerStatus
    new_cycles: { files: string[]; size: number }[]
    new_reverse_links: ArchDeltaLink[]
    total_cycles: number
  }
  targeted_tests: {
    status: VerifyLayerStatus
    tests: GraphNode[]
    test_gaps: GraphNode[]
    changed_count: number
    impacted_count: number
  }
  risk_summary: RiskSummary
  claims?: Record<string, unknown>[]
  claim_verification?: Record<string, unknown>
}

export interface RefreshResult {
  status: 'ok' | 'skipped'
  reason: 'index_running' | 'refresh_running' | 'not_indexed' | 'pipeline_mismatch' | null
  added: number
  changed: number
  removed: number
  seconds: number
}

export type EngineEvent =
  | ({ type: 'job_progress' } & Job)
  | { type: 'graph_updated'; project_id: string }
  | { type: 'changes_updated'; project_id: string }

// --- F10 đợt 1: báo cáo, truy vấn, export (hình dạng JSON của engine) ---------------------------

export interface ReportCommunity {
  id: string
  label: string
  size: number
  cohesion: number
}

/** `GET /report`: surprising/questions mang nhãn (Graphify chỉ trả nhãn, không trả id nút). */
/** Thẻ "Giải thích": cạnh vào/ra theo loại, tối đa `limit` node mỗi nhóm, phần còn lại đếm theo tệp. */
export interface ExplainGroup {
  direction: 'in' | 'out'
  type: string
  total: number
  nodes: GraphNode[]
  more_by_file: { file: string | null; count: number }[]
}

export interface NodeExplain {
  node: GraphNode
  degree: number
  community: { id: string; label: string } | null
  groups: ExplainGroup[]
}

/** Thân một mục tài liệu (đã che secret). */
export interface DocSection {
  node: GraphNode
  file: string
  start: number
  end: number
  text: string
  truncated: boolean
  stale: boolean
  /** Chi tiết đóng góp theo từng nguồn tài liệu (`get_section(include_contributions=True)`, G030 H10). */
  contributions?: Array<{
    source_id: string
    source_name: string
    content_hash: string
    location_kind: string
    location_label: string
    shared_with_sources: string[]
    exclusive: boolean
  }>
}

export interface GraphFreshness {
  indexed_at: number | null
  index_commit: string | null
  head_commit: string | null
  changed_files: number | null
  stale: boolean
  pipeline_mismatch?: boolean
  resolution_config_changed?: boolean
  stale_reasons?: string[]
  changed_file_paths?: string[]
}

export interface MultigraphExample {
  source: string
  target: string
  edge_count: number
  relations: string[]
  lines: number[]
}

/** Chẩn đoán đa cạnh & toàn vẹn tính bằng SQL trực tiếp trên `graph.db` (Trụ cột 1). */
export interface MultigraphDiagnostics {
  schema_version: number
  node_count: number
  raw_edge_count: number
  hyperedge_count: number
  self_loop_edges: number
  unverified_node_count: number
  unresolved_ref_count: number
  parse_error_count: number
  directed_unique_endpoint_pairs: number
  directed_same_endpoint_collapsed_edges: number
  undirected_unique_endpoint_pairs: number
  undirected_same_endpoint_collapsed_edges: number
  same_endpoint_group_count: number
  relation_variant_groups: number
  source_location_variant_groups: number
  top_examples: MultigraphExample[]
}

export interface HealthBreakdownAxis {
  score: number
  penalty: number
  weight: number
}

export interface HealthAntiPattern {
  kind: string
  severity: 'high' | 'medium' | 'low'
  title: string
  message: string
  file?: string | null
  line?: number | null
  node_id?: string | null
  files?: string[]
}

/** Điểm sức khỏe kiến trúc offline 0–100 (`GET /report/health`, W2.4). */
export interface HealthScore {
  score: number
  grade: 'A' | 'B' | 'C' | 'D' | 'F'
  metrics: {
    total_files: number
    total_symbols: number
    cycle_count: number
    cycle_file_ratio: number
    avg_cohesion: number
    god_node_count: number
    god_node_ratio: number
    orphan_module_count: number
    orphan_module_ratio: number
    dead_code_count: number
    dead_code_ratio: number
  }
  breakdown: {
    cycles: HealthBreakdownAxis
    cohesion: HealthBreakdownAxis
    god_nodes: HealthBreakdownAxis
    orphan_modules: HealthBreakdownAxis
    dead_code: HealthBreakdownAxis
  }
  anti_patterns: HealthAntiPattern[]
}

export interface DeadCodeItem {
  node_id: string
  label: string
  qualified_name: string
  kind: NodeKind | string
  file: string | null
  line_start: number | null
  line_end: number | null
  reason: string
}

/** Báo cáo mã chết 5 lượt lọc (`GET /report/dead-code`, W2.4 / M4 G035 F09). */
export interface DeadCodeReport {
  items: DeadCodeItem[]
  total: number
  scanned_symbols: number
  filtered_out: {
    tests_and_entrypoints: number
    exported: number
    overrides: number
    implements_and_builtins: number
  }
  candidates?: DeadCodeItem[]
  exempted?: Array<DeadCodeItem & { exemption_reason: string; detail?: string | null }>
  cloneClusters?: Array<{
    cluster_id: string
    similarity: number
    exact: boolean
    normalized_hash?: string
    token_count?: number
    members: Array<{
      node_id: string
      label: string
      file: string | null
      line_start: number | null
      line_end: number | null
      snippet_preview?: string | null
    }>
  }>
  mode?: 'summary' | 'full' | string
}

export interface GraphReport {
  god_nodes: { node: GraphNode; degree: number }[]
  communities: ReportCommunity[]
  surprising: { source: string; target: string; source_files: string[]; relation: string; why: string }[]
  questions: { question: string; why: string }[]
  benchmark: { corpus_tokens: number; graph_tokens: number; reduction: number } | null
  truncated: boolean
  /** Phần phụ không dựng được (ví dụ benchmark); rỗng/undefined = không có cảnh báo. */
  warnings?: string[]
  cycles: ImportCycles
  freshness: GraphFreshness
  /** Lỗ hổng tri thức: node cô lập (không có cạnh ngoài cấu trúc chứa) và cạnh AMBIGUOUS. */
  gaps: { isolated: { total: number; nodes: GraphNode[] }; ambiguous_edges: { total: number; edges: GraphEdge[] } }
  /** Kiểm toán đa cạnh & toàn vẹn đồ thị (Trụ cột 1). */
  diagnostics?: MultigraphDiagnostics
  /** Tổng số siêu cạnh & danh sách siêu cạnh trong đồ thị (Trụ cột 1). */
  hyperedge_count?: number
  hyperedges?: Hyperedge[]
}

/** Độ tin cậy của đường đi = hop yếu nhất; score null khi EXTRACTED. */
export interface PathConfidence {
  level: 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS'
  score: number | null
  hop: number
}

export interface PathAlternative {
  source?: string
  target?: string
  node_ids?: string[]
  edge_ids?: number[]
  nodes?: GraphNode[]
  edges: GraphEdge[]
  confidence?: PathConfidence | null
  hops?: number
}

export interface PathResult {
  nodes: GraphNode[]
  edges: GraphEdge[]
  unconnected: string[]
  confidence?: PathConfidence | null
  paths?: PathAlternative[]
  alternatives?: PathAlternative[]
}

export interface IncompatibleCall {
  caller_id: string
  caller_label: string
  caller_file: string | null
  line: number | null
  callee_id: string
  callee_label: string
  callee_file: string | null
  callee_signature: string | null
  compatibility_status: CompatibilityStatus
  compatibility_reason: string | null
  caller_arg_count: number | null
  callee_min_args: number | null
  callee_max_args: number | null
}

export type ImpactAnchorKind = 'symbol' | 'diff_line' | 'diff_hunk'
export type ImpactDiffScope = 'staged' | 'unstaged' | 'both'

export interface ImpactAnchor {
  kind: ImpactAnchorKind
  node_id?: string
  file?: string
  line?: number
  start_line?: number
  end_line?: number
  side?: 'left' | 'right'
  ref?: string
  base_ref?: string
}

export interface ImpactOfOptions {
  anchor?: ImpactAnchor
  diffScope?: ImpactDiffScope
}

export interface NodeImpact {
  node: GraphNode | null
  impacted: ImpactedNode[]
  tests: TestsForTestItem[]
  truncated: boolean
  incompatible_calls?: IncompatibleCall[]
  anchor?: ImpactAnchor | null
  diff_scope?: ImpactDiffScope | Record<string, unknown> | null
  risk_level?: string | null
  summary?: Record<string, unknown> | null
  cursor?: { file?: string | null; ref?: string | null; side?: 'left' | 'right'; line?: number | null } | null
  symbol?: Record<string, unknown> | GraphNode | null
  test_status?: 'linked_tests' | 'no_linked_tests' | 'insufficient_test_index' | string | null
  coverage?: Record<string, unknown> | null
  missing_base_snapshot?: boolean
  warning?: string | null
  allow_live_fallback_option?: boolean
}

export type CompatibilityStatus = 'confirmed_break' | 'needs_review' | 'distance_only' | 'compatible'

export interface AffectedOptions {
  seed: string | string[]
  relation_filter?: string | string[] | null
  depth?: number
  exclude_hubs?: boolean
  exclude_hubs_percentile?: number | null
  include_http?: boolean
}

export interface AffectedHit {
  node: GraphNode
  depth: number
  via_relation: string
  via_file: string | null
  via_line: number | null
  via_target_id?: string | null
  path_ids?: string[]
  confidence: string | null
  compatibility_status?: CompatibilityStatus | null
  compatibility_reason?: string | null
  caller_arg_count?: number | null
  callee_min_args?: number | null
  callee_max_args?: number | null
  callee_signature?: string | null
}

export interface AffectedResult {
  seeds: GraphNode[]
  hits: AffectedHit[]
  total: number
  depth: number
  relations: string[]
  exclude_hubs: boolean
  ambiguous?: GraphNode[]
  not_found?: string[]
  truncated: boolean
}

export interface AskOptions {
  depth?: number
  budget?: number
  mode?: 'bfs' | 'dfs'
}

export interface PathsOptions {
  maxHops?: number
  directed?: boolean
  alternatives?: number
  relations?: string[] | string
  direction?: 'out' | 'in' | 'both'
}

export interface ExplainOptions {
  limit?: number
}

export interface AskResult {
  seeds: GraphNode[]
  nodes: GraphNode[]
  edges: GraphEdge[]
  flows?: FlowSummary[]
  truncated: boolean
  /** Câu hỏi là đúng tên của nhiều node ở nhiều tệp: engine không chọn bừa, trả mỗi tệp một ứng viên. */
  ambiguous?: GraphNode[]
}

export type ReadingOrderGoal = 'learn' | 'debug' | 'modify'

export interface FeatureLessonReturnAnchor {
  feature_id?: string | null
  flow_id?: number | null
  step?: number | null
  node_id?: string | null
  file?: string | null
  line?: number | null
  line_start?: number | null
  line_end?: number | null
}

export interface TourStep {
  order: number
  step?: number
  kind: 'entry' | 'flow' | 'community' | 'hub' | 'tests' | string
  title: string
  body: string
  node: GraphNode | null
  flow_id: number | null
  block_id: string | null
  file?: string | null
  line_start?: number | null
  line_end?: number | null
  purpose?: string | null
  return_anchor?: FeatureLessonReturnAnchor | string | null
  node_id?: string | null
  goal?: ReadingOrderGoal | string | null
}

export interface MapNode {
  id: string
  label: string
  kind: 'directory' | 'file'
  files: number
  symbols: number
  community: number | null
  /** Tên cộng đồng AI đã đồng bộ từ `nhan_cum` (`[MIN-P2a]`). */
  community_label?: string | null
  drillable: boolean
}
export interface MapEdge { source: string; target: string; weight: number; types: Record<string, number> }
export interface ProjectMap {
  parent: { id: string; label: string } | null
  nodes: MapNode[]
  edges: MapEdge[]
  truncated: boolean
  totals: { files: number; nodes: number }
  /** Ánh xạ mã cộng đồng → nhãn AI đã đồng bộ (`[MIN-P2a]`). */
  community_labels?: Record<string, string>
  /** Tệp chưa có nút đồ thị (G004 / A03 blind spots). */
  unmapped_files?: string[]
}
export type CycleDependencyKind = 'runtime' | 'type_only' | 'deferred' | 'unknown'

export interface CycleEdgeDetail {
  edge_id?: number
  source: string
  target: string
  source_node_id?: string
  target_node_id?: string
  type?: string
  subtype?: string | null
  dependency_kind?: CycleDependencyKind
  file?: string | null
  line?: number | null
  col?: number | null
  missing_reason?: string | null
  breaks_scc?: boolean
  cycles_broken?: number
  reason?: string | null
}

export interface SimpleCycleDetail {
  node_chain: string[]
  edge_chain: CycleEdgeDetail[]
  length: number
  has_type_only?: boolean
  has_deferred?: boolean
}

export interface CycleItem {
  files: string[]
  members?: string[]
  size: number
  node_chain?: string[]
  edge_chain?: CycleEdgeDetail[]
  edges?: CycleEdgeDetail[]
  simple_cycles?: SimpleCycleDetail[]
  cut_candidates?: CycleEdgeDetail[]
}

export interface CycleOptions {
  limit?: number
  scope?: 'file' | 'module' | 'symbol'
  relations?: string[] | string
  excludeEdges?: Array<string | [string, string]>
  includeDetails?: boolean
  partialScan?: boolean
}

export interface ImportCycles {
  cycles: CycleItem[]
  total: number
  scope?: 'file' | 'module' | 'symbol'
  relations?: string[]
  is_partial?: boolean
  partial_scan?: boolean
  partial_reasons?: string[]
  status?: string
  summary?: string
  cut_candidates?: CycleEdgeDetail[]
}

export type FlowKind = 'main' | 'route' | 'cli' | 'event' | 'root'

export interface FlowSummary {
  id: number
  name: string
  kind: FlowKind
  detail: string | null
  entry: GraphNode
  steps: number
  files: number
  depth: number
  criticality: number
  truncated: boolean
}

export interface FlowGuardInfo {
  condition: string
  expression?: string
  negated?: boolean
  kind?: string
  line?: number | null
  branch?: string
}

export interface FlowEffectInfo {
  category: 'http' | 'db' | 'io' | 'event' | string
  detail: string
  line?: number | null
  statusCode?: number | null
  status_code?: number | null
}

export interface FlowParallelGroupInfo {
  group_id: string
  kind: string
  line_start?: number
  line_end?: number
  ordered?: boolean
}

export interface FlowCallSite {
  order: number
  line: number
  col: number
  start_byte: number
  target_name: string
  target_id?: string | null
  control_label?: EdgeControlLabel | null
  guards?: FlowGuardInfo[]
  guard_expression?: string | null
  effects?: FlowEffectInfo[]
  parallel_group?: FlowParallelGroupInfo | null
  missing_reason?: string | null
}

export type FlowBoundaryReason =
  | 'cycle'
  | 'dynamic_call'
  | 'external_library'
  | 'polymorphic_unresolved'
  | 'parse_error'
  | 'max_depth'
  | 'terminal_return'

export interface FlowBoundaryCandidate {
  id?: string | null
  label: string
  kind?: string | null
  file?: string | null
  line_start?: number | null
  line?: number | null
  col?: number | null
}

export interface FlowBoundary {
  reason: FlowBoundaryReason
  step_order?: number | null
  depth?: number | null
  node_id?: string | null
  node_label?: string | null
  label?: string | null
  file?: string | null
  target_id?: string | null
  target_label?: string | null
  line?: number | null
  col?: number | null
  max_depth?: number | null
  detail?: string | null
  message?: string | null
  candidates?: FlowBoundaryCandidate[]
}

export interface FlowCodeOrderCallSite {
  order: number
  step_order: number
  caller_id: string | null
  caller_label?: string | null
  caller_file?: string | null
  target_id: string
  target_name: string
  line: number | null
  col: number | null
  start_byte: number | null
  control_label?: EdgeControlLabel | null
  edge_type?: string | null
  confidence?: GraphEdge['confidence'] | null
  source?: 'ast' | 'db' | string
}

export interface EdgeEvidenceChainItem {
  edge_id?: number
  edge_type?: string | null
  source_id?: string
  target_id?: string
  source_file?: string | null
  line?: number | null
  col?: number | null
  call_order?: number | null
  control_label?: EdgeControlLabel | null
  resolution_method?: string | null
  confidence?: GraphEdge['confidence'] | null
  confidence_score?: number | null
  origin?: string | null
  rationale?: string | null
  missing_reason?: string | null
}

export interface EdgeEvidenceDetail {
  source_id?: string
  target_id?: string
  edge_count?: number
  source_file?: string | null
  file?: string | null
  line?: number | null
  col?: number | null
  resolution_method?: string | null
  confidence?: GraphEdge['confidence'] | null
  confidence_score?: number | null
  rationale?: string | null
  missing_reason?: string | null
  origin?: string | null
  edge_type?: string | null
  source_label?: string | null
  target_label?: string | null
  resolution_chain?: EdgeEvidenceChainItem[]
}

export interface FlowStep {
  order: number
  depth: number
  node: GraphNode
  caller: string | null
  line: number | null
  display_label?: string
  caller_label?: string | null
  /** Đường dẫn tệp của hàm gọi khi engine cung cấp trực tiếp. */
  caller_file?: string | null
  source_file?: string | null
  col?: number | null
  /** Thứ tự lời gọi trong thân hàm gọi (W3.4); null khi engine không suy được. */
  call_order?: number | null
  /** Nhãn luồng điều khiển của lời gọi (W3.4). */
  control_label?: EdgeControlLabel | null
  /** Số lần lời gọi lặp lại tại cùng bước (×N khi > 1). */
  repeat_count?: number
  /** Loại cạnh tạo bước này trong luồng. */
  edge_type?: string | null
  /** Độ tin cậy của cạnh tạo bước (W3.4). */
  confidence?: 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS' | null
  confidence_score?: number | null
  resolution_method?: string | null
  rationale?: string | null
  missing_reason?: string | null
  /** Danh sách vị trí gọi cụ thể trong thân hàm gọi (G003 / C02). */
  call_sites?: FlowCallSite[]
  guards?: FlowGuardInfo[]
  guard_expression?: string | null
  effects?: FlowEffectInfo[]
  parallel_group?: FlowParallelGroupInfo | null
  /** `true` khi tệp nguồn trên đĩa lệch mã băm so với lần lập chỉ mục. */
  revision_mismatch?: boolean
  boundary?: FlowBoundary | null
  boundaries?: FlowBoundary[]
}

export interface TestsForPath {
  test_id: string
  via_caller?: string | null
  node_chain: string[]
  relations?: string[]
  hops?: number
}

export interface TestsForTestItem extends GraphNode {
  test_id?: string
  evidence_type?: 'direct' | 'via_caller' | 'import_only' | 'text_match' | string
  confidence?: number
  via_caller?: string | null
  hops?: number
  edge_chain?: Array<Record<string, unknown>>
  node_chain?: string[]
  secondary_paths?: Array<Record<string, unknown>>
}

export interface TestsForResult {
  node_id: string
  tests: TestsForTestItem[]
  source?: 'graph' | 'text_search' | 'none'
  status?: 'linked_tests' | 'no_linked_tests' | 'insufficient_test_index' | string
  coverage?: Record<string, unknown> | null
  should_run_full_suite?: boolean
  should_run_full_reason?: string | null
  paths?: TestsForPath[]
}

export type TopoOrderDirection = 'execution' | 'build'
export type TopoOrderScope = 'file' | 'module' | 'symbol'

export interface TopoOrderOptions {
  goal?: ReadingOrderGoal
  flow_id?: number
  scope?: TopoOrderScope
  direction?: TopoOrderDirection
  excludeTypeOnly?: boolean
  excludeEdges?: Array<string | [string, string]>
  relations?: string[] | string
}

export interface TopoOrderItem {
  id: string
  label: string
  kind: string
  file: string | null
  depth: number
  in_cycle: boolean
  scc_id?: number | null
  score?: number | null
  rationale?: string | null
  line?: number | null
  step_kind?: string | null
}

/** Thứ tự đọc topo hai chiều (W3.1): execution Gốc → Lá, build Lá → Gốc. */
export interface TopoOrderResult {
  order: TopoOrderDirection
  direction?: TopoOrderDirection
  scope?: TopoOrderScope
  goal?: ReadingOrderGoal | null
  flow_id?: number | null
  items: TopoOrderItem[]
  total: number
  truncated: boolean
  scc_count: number
}

export interface FlowList {
  flows: FlowSummary[]
  total: number
  truncated: boolean
}

export interface FlowDetail {
  flow: FlowSummary
  steps: FlowStep[]
  view?: 'bfs' | 'code_order' | 'cross_service' | 'motifs' | 'runtime_diff'
  call_sites?: FlowCodeOrderCallSite[]
  revision_mismatch?: boolean
  boundaries?: FlowBoundary[]
  runtime?: Record<string, unknown>
}

export interface FlowQuery {
  q?: string
  kind?: FlowKind
  node?: string
  limit?: number
  offset?: number
}

export type ExportFormat =
  | 'html' | 'callflow_html' | 'tree_html' | 'canvas' | 'obsidian' | 'wiki' | 'svg' | 'graphml' | 'cypher' | 'json' | 'markdown'
  | 'mermaid' | 'svg_deterministic' | 'static_site'
  | 'handout' | 'pdf' | 'gexf'

export type ExportScope = { kind: 'all' } | { kind: 'community'; value: string } | { kind: 'node'; value: string }

export type ExportIdMode = 'nexgraph' | 'graphify'

export interface ExportOptions {
  /** Chế độ ID khi xuất `graph.json` (tương thích 1:1 công cụ ngoài, Trụ cột 1). */
  idMode?: ExportIdMode
  /** Bật cổng chất lượng fail-closed trên Engine (G032 I04). */
  qualityGate?: boolean
  /** Ép áp dụng SourcePolicy khi xuất (G032 I05). */
  enforcePolicy?: boolean
}

export interface ExportResult {
  files: string[]
  truncated: boolean
  /** Số cạnh song song đã gộp khi hạ bậc sang đồ thị đơn cạnh (Trụ cột 1). */
  collapsed_edges?: number
}

export type MergeDriverState = 'no_git' | 'off' | 'on' | 'outdated'

/** Trạng thái bộ gộp Git 3-way opt-in cho tệp `graph.json` (Trụ cột 1). */
export interface GitMergeDriverStatus {
  status: MergeDriverState
  /** Danh sách tệp `graph.json` (ở mọi thư mục con) đang được git theo dõi (`git ls-files`). */
  trackedPaths: string[]
  /** Danh sách đường dẫn đang gắn `merge=nexgraph-json` trong `.gitattributes`. */
  configuredPaths: string[]
  /** Chuỗi lệnh driver trong `.git/config` cục bộ (nếu đã cài). */
  driver: string | null
}

export interface PushRequest {
  target: 'neo4j' | 'falkordb'
  uri: string
  user?: string
  password?: string
  scope: ExportScope
}

export interface PushResult {
  nodes: number
  edges: number
  truncated: boolean
}

export type WhisperModelName = 'tiny' | 'base' | 'small' | 'medium' | 'large-v3'

export interface WhisperModelInfo {
  name: WhisperModelName
  sizeMb: number
  bundled: boolean
  installed: boolean
  isDefault: boolean
  path: string | null
  sha256: string
  downloadable: boolean
}

/** Cấu hình dự án `.graphifyrc` (5 khoá chuẩn CH-07 / CH-19). */
export interface GraphifyRcConfig {
  languages: Record<string, string>
  viz_node_limit?: number | null
  query_budget?: number | null
  query_depth?: number | null
  demote_docs?: boolean | null
}

/** Trạng thái File Watcher theo dự án (CH-19). */
export interface WatcherStatus {
  watching: boolean
  paused: boolean
}

export interface CloneOptions {
  branch?: string
  depth?: number
}

export interface SourceAddOptions {
  author?: string
  contributor?: string
}

export interface IndexScopeSnapshot {
  projectId?: string
  subdir?: string | null
  exclude?: readonly string[]
  includeGlobs?: readonly string[]
  includeDocs?: boolean | null
  includeMedia?: boolean | null
  includeImages?: boolean | null
  includeConfig?: boolean | null
  graphifyCompat?: boolean | null
  force?: boolean
  workers?: number | null
  precisionMode?: 'standard' | 'scip'
  preflightDigest?: string | null
}

export interface ScipFallbackInfo {
  code: string
  message: string
  fallbackParser: 'tree-sitter'
  previousHash: string | null
}

export interface IndexStartResult {
  jobId: string
  scipFallback?: ScipFallbackInfo
}

/** Tuỳ chọn lập chỉ mục đầy đủ (F10, W2, 1D): mẫu bỏ qua, tài liệu, audio/video, tệp cấu hình, số tiến trình, index lại từ đầu, model Whisper. */
export interface IndexOptions {
  subdir?: string
  exclude?: string[]
  /** Mẫu loại trừ thuộc SourcePolicy AI cần nhớ dính theo dự án (đồng bộ với `ScanOptions.policyExclude`). */
  policyExclude?: string[]
  includeGlobs?: string[]
  includeDocs?: boolean
  includeMedia?: boolean
  includeImages?: boolean
  includeConfig?: boolean
  /** Chế độ tương thích Graphify (P1): dùng pipeline Graphify ngay cả với dự án TS/JS/Python/C#. */
  graphifyCompat?: boolean
  workers?: number
  force?: boolean
  /** Model faster-whisper (mặc định `small` INT8; hỗ trợ `tiny` | `base` | `small` | `medium` | `large-v3`). */
  whisperModel?: WhisperModelName
  /** Nguồn bổ sung (W11). DSN PostgreSQL không đi qua đây: main giữ trong kho khoá và tự gắn vào request. */
  sources?: IndexSources
  /** Chế độ chính xác SCIP (W4.2): `scip` chạy overlay trình biên dịch khi có sẵn index.scip, mặc định `standard`. */
  precisionMode?: 'standard' | 'scip'
  /** Đường dẫn tệp `.scip` protobuf có sẵn (A07): bỏ qua `scip-typescript` (0 lần spawn). */
  existingScipPath?: string
  /** Khi `true`, lỗi sinh/đọc SCIP báo fallback về parser Tree-sitter chuẩn thay vì chặn job. */
  scipFallbackToStandard?: boolean
  /** Snapshot phạm vi bất biến chốt lúc xác nhận hộp thoại Index (A05). */
  scopeSnapshot?: IndexScopeSnapshot | Record<string, unknown>
}

export interface IndexSources {
  postgres?: boolean
  cargo?: boolean
  manifests?: boolean
  scipFiles?: string[]
  mcpFiles?: string[]
}

export interface AiSettings {
  runtime?: 'nex'
  freeTier?: boolean
  baseUrl: string
  model: string
  hasKey: boolean
  provider?: string
  accountId?: string
  /** Runtime Nex đang gửi tới điểm đến chọn trong khối tài khoản Nex (consent riêng, không theo model Pi). */
  nexDestination?: boolean
}
export interface Citation {
  raw: string
  file: string
  start: number
  end: number
  valid: boolean
  reason: null | 'file_not_found' | 'out_of_range'
  /** W1.1: xác minh khoảng dòng có khớp khoảng dòng symbol trong đồ thị hay không (tuỳ chọn). */
  symbolMatched?: boolean | null
  symbolLabel?: string | null
  symbolRange?: [number, number] | null
  /** G003: SHA-256 hex của đoạn mã lúc xác minh ban đầu để phát hiện lệch dòng khi bấm. */
  snippet_hash?: string | null
}

export type VerifyCitationClickResult =
  | { ok: true }
  | { ok: false; reason: 'revoked' | 'stale' | 'missing'; message: string }
export interface CitationMetrics {
  /** Tỉ lệ trích dẫn hợp lệ trên tổng số trích dẫn trong câu trả lời (0..1). */
  precision: number
  /** Tỉ lệ mệnh đề kỹ thuật có kèm trích dẫn hợp lệ trên tổng số mệnh đề cần dẫn chứng (0..1). */
  recall: number
  verifiedCount: number
  totalCitations: number
  citedClaims: number
  totalClaims: number
  symbolVerifiedCount: number
  symbolMismatches: string[]
}
export interface ContextItem { node: GraphNode; score: number; reasons: string[]; code: { file: string; start: number; end: number; text: string } | null }
export interface ContextPack {
  items: ContextItem[]
  flows: FlowSummary[]
  tokens: number
  truncated: boolean
  mode?: string
  group_by?: string | null
  groups?: unknown[]
  explanation?: Record<string, unknown> | null
  explain?: Record<string, unknown> | null
  budget_breakdown?: Record<string, unknown> | null
}

/** Bộ nhớ làm việc (W10 / W2.1 bi-temporal). `kind`, `outcome` và `trang_thai` giữ đúng giá trị trong CSDL. */
export type MemoryKind = 'lesson' | 'decision' | 'incident' | 'owner'
export type RatingOutcome = 'huu_ich' | 'ngo_cut' | 'da_sua'
export type MemoryStatus = 'hieu_luc' | 'can_ra_lai' | 'het_hieu_luc'

export interface MemoryItem {
  id: number
  kind: MemoryKind | 'danh_gia'
  text: string
  node_ids: string[]
  missing_node_ids: string[]
  outcome: RatingOutcome | null
  created_at: number
  source: 'nguoi_dung' | 'tro_ly' | 'mcp'
  question?: string
  answer?: string
  correction?: string
  /** Thời điểm (epoch giây) bắt đầu hiệu lực thực tế trên trục nghiệp vụ (SQLite v13 `ky_uc.valid_at`, G030 H07). */
  valid_at?: number | null
  /** Mã commit khi ghi nhớ có hiệu lực (W2.1). */
  valid_from_commit?: string | null
  /** Thời điểm (epoch giây) hết hiệu lực trên trục nghiệp vụ (W2.1). */
  invalid_at?: number | null
  /** Thời điểm (epoch giây) bị thay thế/hết hạn trên trục hệ thống (W2.1). */
  expired_at?: number | null
  /** ID ghi nhớ mới thay thế bản ghi này (W2.1). */
  superseded_by?: number | null
  /** Trạng thái vòng đời: `hieu_luc` | `can_ra_lai` | `het_hieu_luc` (W2.1). */
  trang_thai?: MemoryStatus
  /** `true` khi mã nguồn neo vào ghi nhớ đã đổi và cần người dùng rà lại (W2.1). */
  needs_review?: boolean
}

export interface MemoryAddOptions {
  /** ID ghi nhớ cũ bị thay thế bởi bản ghi mới (W2.1). */
  supersedesId?: number | null
}

export interface MemoryAddResult {
  id: number
  created: boolean
  node_ids?: string[]
  valid_from_commit?: string | null
  trang_thai?: MemoryStatus
  superseded_by?: number | null
}

export interface MemoryPatch {
  text?: string
  trang_thai?: MemoryStatus
  /** `true` xác nhận ghi nhớ vẫn đúng → chuyển về `hieu_luc` ở commit hiện tại. */
  confirm?: boolean
}

export interface MemoryDeleteResult {
  deleted: boolean
  id: number
  trang_thai?: MemoryStatus
  invalid_at?: number | null
  expired_at?: number | null
}

export interface LessonEntry { node: string; score: number; n?: number; pos?: number; neg?: number; verdict?: 'useful' | 'dead end' | 'even'; last?: string }
export interface MemoryQuery {
  node?: string
  q?: string
  /** Hỗ trợ lọc theo nhiều nút neo (tuỳ chọn). */
  nodeIds?: string[]
  /** Bao gồm cả các phiên bản cũ đã `het_hieu_luc` (W2.1). */
  includeHistory?: boolean
  limit?: number
  /** Mốc thời gian hiệu lực nghiệp vụ (epoch giây, G030 H07). */
  as_of?: number | null
  /** Mốc thời gian hệ thống biết (epoch giây, G030 H07). */
  known_at?: number | null
  /** Phạm vi truy hồi: `memory` (mặc định), `investigation`, `annotations`, `lessons` hoặc `all`. */
  scope?: 'memory' | 'investigation' | 'annotations' | 'lessons' | 'all'
}

export interface MemoryRecall {
  memories: MemoryItem[]
  investigations?: Record<string, unknown>[]
  annotations?: Record<string, unknown>[]
  scope?: 'memory' | 'investigation' | 'annotations' | 'lessons' | 'all'
  node_id?: string; node_exists?: boolean
  lesson?: (LessonEntry & { status: 'preferred' | 'tentative' | 'contested' }) | null
}
export interface Lessons {
  total: number; min_corroboration: number
  counts: { useful: number; dead_end: number; corrected: number; unmarked: number }
  preferred: LessonEntry[]; tentative: LessonEntry[]; contested: LessonEntry[]
  dead_ends: { question: string; nodes: string[]; date: string }[]
  corrections: { question: string; correction: string; date: string }[]
  labels: Record<string, string>
}
export interface AnswerRating { question: string; answer: string; outcome: RatingOutcome; correction?: string; citations: { file: string; line: number }[] }

/** Graph chung nhiều repo (W8). */
export interface GlobalMember {
  project_id: string
  /** `null` khi dự án đã bị gỡ khỏi ứng dụng. */
  name: string | null
  path: string | null
  added_at: number
  /** `false` khi dự án đã gỡ, mất thư mục hoặc chưa có đồ thị: bị bỏ qua khi tìm và xem chung. */
  available: boolean
}

export interface GlobalSearchHit extends SearchHit {
  project_id: string
  project_name: string
}

export interface GlobalGraph {
  projects: { project_id: string; name: string }[]
  /** Id nút dạng `<project_id>::<id nút>`. */
  nodes: (GraphNode & { project_id: string })[]
  edges: (GraphEdge & { cross_repo?: boolean })[]
  /** Siêu cạnh gộp đã gắn tiền tố repo (SQLite v10 / Trụ cột 1). */
  hyperedges?: Hyperedge[]
  truncated: boolean
  skipped: string[]
}

export interface GlobalExportResult {
  files: string[]
  nodes: number
  edges: number
  truncated: boolean
  skipped: string[]
}

/** Pull request của GitHub (W7). Nhãn theo thứ tự ưu tiên của bộ phân loại. */
export type PrStatusLabel = 'WRONG-BASE' | 'CI-FAIL' | 'CHANGES-REQ' | 'DRAFT' | 'STALE' | 'PENDING' | 'APPROVED' | 'READY' | 'CLOSED' | 'MERGED'
export interface PrAvailability { available: boolean; reason: 'gh_missing' | 'gh_auth' | 'not_github' | 'gh_timeout' | 'gh_failed' | null; repo: string | null; default_branch: string | null }
export interface PrInfo {
  number: number; title: string; branch: string; base: string; author: string; draft: boolean
  review: string | null; ci: 'SUCCESS' | 'FAILURE' | 'PENDING' | 'NONE'; updated_at: string; days_old: number
  status: PrStatusLabel; url: string | null
}
export interface PrListItem extends PrInfo { files: string[]; nodes_affected: number }
/** Xung đột = cùng tệp hoặc cùng nút đổi; `related` = số nút chung trong vùng ảnh hưởng (chỉ để xếp hạng). */
export interface PrConflict {
  a: number
  b: number
  files: string[]
  nodes: number
  related: number
  sameCluster?: boolean
  sharedHunks?: number
}
export interface PrFilterOptions {
  state?: 'open' | 'closed' | 'all'
  base?: string
  wrongBase?: boolean
  limit?: number
}

export interface PrList { repo: string | null; default_branch: string; base: string; state?: 'open' | 'closed' | 'all'; prs: PrListItem[]; conflicts: PrConflict[]; conflicts_truncated: boolean; truncated: boolean }
/** Một nút ở dự án khác (graph chung, W8) phụ thuộc symbol mà PR đổi (`analysis/global_graph/link.py`). */
export type PrCrossRepoHit = {
  project_id: string
  node_id: string
  /** Symbol của dự án hiện tại mà nút kia gọi tới / cùng kiểu. */
  via: string
  direction?: string
  type?: string
  subtype?: string | null
  file?: string | null
  line?: number | null
}

export interface PrDetail {
  pr: PrInfo
  changed_files: { path: string; status: 'M' | 'A' | 'D' | 'R'; old_path: string | null }[]
  changed_nodes: GraphNode[]
  impacted: ImpactedNode[]
  tests: GraphNode[]
  test_gaps: GraphNode[]
  stale_docs: { node: GraphNode; symbols: string[] }[]
  unreferenced: { node: GraphNode; heuristic: true }[]
  test_selection: { files: string[]; commands: string[]; run_all: boolean; reasons: string[] }
  /** Tác động sang repo khác khi dự án nằm trong graph chung; `null` khi chưa có graph chung. */
  cross_repo: PrCrossRepoHit[] | null
  comment: string
  truncated: boolean
}

// ----- Phân tích ngữ nghĩa bằng AI (W9) -----
export type SemanticTarget = 'docs' | 'images' | 'deep' | 'labels' | 'dedup' | 'pr_triage' | 'code_semantic'
/** Chế độ ngữ nghĩa mã nguồn opt-in (W3.6): tắt mặc định; local_full chỉ loopback, cloud_skeleton chỉ gửi khung chữ ký. */
export type CodeSemanticMode = 'off' | 'local_full' | 'cloud_skeleton'
/** Tuỳ chọn chạy ngữ nghĩa mã nguồn kèm theo từng lệnh start/estimate; vắng thì lấy từ cài đặt dự án. */
export interface SemanticRunOptions {
  codeSemanticMode?: CodeSemanticMode
  codeSemanticConsent?: boolean
}
export type SemanticProvider = 'openai_compat' | 'anthropic' | 'gemini'
/** Cấu hình AI theo dự án (engine `ai_theo_du_an`): mặc định tắt. `app` = đường A, `direct` = đường B. */
export interface ProjectAiSettings {
  enabled: boolean
  transport: 'direct' | 'app' | null
  model: string | null
  /** Giao thức REST đường B (`openai_compat` | `anthropic` | `gemini`); vắng thì tự suy từ nhà cung cấp đang chọn. */
  provider?: SemanticProvider | null
  /** Opt-in ghi sổ chi phí ước tính `.nexgraph/cost.json` ở đường B (1B). */
  trackCost?: boolean
  /** Chế độ ngữ nghĩa mã nguồn đã lưu theo dự án (W3.6); vắng = `off`. Chỉ main lưu, engine nhận theo từng lệnh chạy. */
  codeSemanticMode?: CodeSemanticMode
  /** Đồng ý gửi ngữ nghĩa mã nguồn đã lưu theo dự án (W3.6); vắng = chưa đồng ý. */
  codeSemanticConsent?: boolean
}
export interface SemanticEstimate {
  files: string[]; chunks: number; cached_chunks: number; input_tokens: number; output_tokens: number
  /** Model sẽ dùng thật nếu chạy bây giờ (`provider / model`), do main điền; `null` khi chưa chọn model. */
  model?: string | null
}
/** Định tuyến mô hình theo vai trò (W3.6): model nền nhẹ cho tác vụ nền, model đã chọn của tài khoản cho Chat/Kế hoạch/Sửa. */
export interface ModelRoutingConfig {
  /** Model chỉ định cho Chat/Kế hoạch/Sửa (id trong nhà cung cấp đang chọn); null = dùng lựa chọn hiện tại của tài khoản. */
  chatModel: string | null
  /** Model chỉ định cho tác vụ nền (ngữ nghĩa W9, tường thuật) trên đường B; null = dùng model đang chọn. */
  backgroundModel: string | null
  /** Ghi đè nhanh theo dự án: nhà cung cấp + model (chỉ áp dụng khi nhà cung cấp khớp lựa chọn hiện tại). */
  projectOverrides?: Record<string, { provider: string; model: string }>
  /** Ngưỡng cảnh báo vượt cửa sổ ngữ cảnh khi chọn model local; vắng = ngưỡng tối thiểu mặc định. */
  ollamaContextWarningTokens?: number
}

/** Cấu hình định tuyến kèm cảnh báo cửa sổ ngữ cảnh tính tại main cho model đang chọn. */
export interface ModelRoutingView extends ModelRoutingConfig {
  ollamaWarning: string | null
}

/** Mục tiêu tường thuật AI tuỳ chọn (W3.6), tắt mặc định. */
export type NarrativeTarget = 'tour_narrative' | 'overview_narrative' | 'arch_labels'

export interface NarrativeCitation {
  node_id?: string | null
  file?: string | null
  line?: number | null
  end_line?: number | null
  label?: string | null
  raw?: string | null
  /** Chỉ true khi trích dẫn khớp nút/tệp thật trong SQLite (engine kiểm chứng; main kiểm lại trước khi trả renderer). */
  verified: boolean
}

export interface NarrativeSection {
  title: string
  body: string
  citations: NarrativeCitation[]
}

/** Kết quả tường thuật đã kiểm chứng trích dẫn trên SQLite (W3.6). */
export interface NarrativeResult {
  target: NarrativeTarget
  lang: string
  commit_sha: string | null
  cached: boolean
  text: string
  sections: NarrativeSection[]
  labels: Record<string, string>
  citations: NarrativeCitation[]
  evidence_ratio: { verified: number; total: number }
}

export interface NarrativeOptions {
  lang?: 'vi' | 'en'
  noCache?: boolean
  maxTokensBudget?: number
}

export interface SemanticResult {
  target: SemanticTarget
  nodes_added: number
  edges_added: number
  labels: Record<string, string>
  merged: number
  triage: { number: number; priority: number; action: string }[] | null
  errors: { chunk_id: string; files: string[]; message: string }[]
  usage: { input_tokens: number; output_tokens: number }
  chunks: { total: number; cached: number; sent: number; done: number; failed: number; skipped_budget: number }
}

export interface FocusBackEntry {
  nodeId: string
  label: string
  siteKey: string | null
  line: number | null
  col: number | null
}

export interface FocusSelectionState {
  nodeId: string
  siteKey: string | null
  line: number | null
  col: number | null
}

// --- M2 Wave 1 Contracts (G009, G010, G011, G012) -----------------------------------------------

export interface ScipStatsResult {
  present: boolean
  scip_files?: number
  edges_added?: number
  occurrences?: number
  partial_index?: boolean
  compilers?: string[]
  documents?: number
  roles?: Record<string, number>
  [key: string]: unknown
}

export interface ImplementationArity {
  min_args: number | null
  max_args: number | null
  is_variadic?: boolean
}

export interface ImplementationOverload {
  node_id: string
  signature: string | null
  line: number | null
  arity: ImplementationArity
}

export interface ImplementationCandidate {
  node: GraphNode | null
  file: string | null
  line: number | null
  line_end?: number | null
  signature?: string | null
  sources?: string[]
  via?: string[]
  arity?: ImplementationArity | null
  arity_compatible?: boolean
  resolution_level?: string
  guaranteed_runtime_execution?: boolean
  confidence?: GraphEdge['confidence'] | null
}

export interface ImplementationsComparison {
  graph_count: number
  scip_count: number
  lsp_count: number
  overlap_count: number
  only_graph: string[]
  only_scip: string[]
  only_lsp: string[]
}

export interface ImplementationsResult {
  target: { node: GraphNode | null; arity?: ImplementationArity | unknown; overloads?: ImplementationOverload[] } | GraphNode | null
  candidates: ImplementationCandidate[]
  overloads?: ImplementationOverload[]
  incompatible_arity?: ImplementationCandidate[]
  lsp_enabled?: boolean
  comparison?: ImplementationsComparison
  all_execute_at_runtime?: boolean
  note?: string | null
  implementations?: ImplementationCandidate[]
  total?: number
  [key: string]: unknown
}

export interface SemanticTwinBlock {
  id: string
  index: number
  kind: string
  file: string | null
  line_start: number
  line_end: number
  summary: string
  guards?: Array<{ condition: string; expression?: string; negated?: boolean; kind?: string; line?: number | null }>
  guard_expression?: string | null
  effects?: Array<{ category: string; detail: string; line?: number | null; status_code?: number | null }>
  callees?: string[]
  caller_ids?: string[]
  provenance?: string
}

export interface SemanticTwinData {
  node_id?: string
  label?: string
  kind?: string
  file: string | null
  line_start?: number | null
  line_end?: number | null
  revision?: string | null
  stale?: boolean
  missing_reason?: string | null
  provenance: 'deterministic'
  deterministic?: {
    provenance?: 'deterministic'
    label?: string
    signature?: string | null
    docstring?: string | null
    caller_ids?: string[]
    callee_ids?: string[]
    summary: string
    blocks: SemanticTwinBlock[]
  }
  twins?: SemanticTwinData[]
  blocks?: SemanticTwinBlock[]
  ai_summary?: {
    present: boolean
    provenance: 'nex_optional'
    label?: string
    text?: string | null
    model?: string | null
  } | null
}

export interface SymbolProfileData {
  resolved: boolean
  ambiguous?: boolean
  candidates?: (GraphNode & { has_real_location?: boolean; summary_only?: boolean })[]
  node?: GraphNode & { has_real_location?: boolean; summary_only?: boolean; summary_kind?: string | null }
  has_real_location?: boolean
  summary_only?: boolean
  summary_kind?: string | null
  reading_level?: string
  intent?: string | null
  depth?: number | null
  reachable_from_entries?: Array<{
    flow_id: number
    flow_name: string
    entry_kind: string
    entry_id: string
    entry_label: string
    entry_file?: string | null
    depth: number
    reason: string
  }>
  exports?: Array<{ id: string; label: string; kind: string; file?: string | null; relation?: string }>
  callers?: Array<{ node: GraphNode; line?: number | null; edge_type?: string; confidence?: string }>
  data_touches?: Array<{ id: string; label: string; kind: string; file?: string | null; relation?: string; line?: number | null }>
  authors?: Array<{ author: string; commits: number; last_timestamp?: number | null; source?: string }>
  vcs_source?: string | null
  duplicates?: GraphNode[]
}

export interface FileOutlineSymbol {
  name: string
  kind: number | string
  range: { start: { line: number; character: number }; end: { line: number; character: number } }
  selectionRange: { start: { line: number; character: number }; end: { line: number; character: number } }
  children?: FileOutlineSymbol[]
}

export interface FileOutlineResult {
  path: string
  kind: 'outline'
  source: 'cst' | string
  supported: boolean
  revision: string
  offset: number
  limit: number
  total: number
  truncated: boolean
  next_offset: number | null
  redacted: boolean
  symbols: FileOutlineSymbol[]
}

export interface FileGrepMatch {
  file: string
  line: number
  text: string
  enclosing?: { name: string; kind?: string | number; trail?: Array<{ name: string; kind?: string | number }> } | null
}

export interface FileGrepResult {
  matches: FileGrepMatch[]
  truncated: boolean
  files_scanned: number
}

export interface ContextExcerptInput {
  id?: string
  anchor_id?: string
  file: string
  start_line?: number
  end_line?: number
  start?: number
  end?: number
  line?: number
  focus_line?: number
  revision?: string
  label?: string
}

export interface ContextRequestOptions {
  sections?: string[] | string
  excerpts?: ContextExcerptInput[]
  offset?: number
  byteBudget?: number
  mode?: 'keyword' | 'semantic' | 'hybrid' | 'entity' | 'topic' | 'text'
  groupBy?: 'flow' | 'community' | null
  explain?: boolean
  exclude?: string[]
  tokenBudget?: number
  measuredTokens?: Record<string, number>
  selectionItems?: unknown[]
  historyTokens?: number
  toolOutputTokens?: number
  view?: 'default' | 'chunks'
}
