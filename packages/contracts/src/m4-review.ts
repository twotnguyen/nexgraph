import type {
  ArchDelta,
  ArchDeltaOptions,
  ArchDeltaRenameCandidate,
  AstRewriteAction,
  AstRewriteArchViolation,
  AstRewriteConflictWarning,
  AstRewriteParseIssue,
  AstRewritePreviewHunk,
  AstRewritePreviewResult,
  AstRewriteRequiredGroup,
  AstSearchOptions,
  AstSearchResult,
  DeadCodeItem,
  GitCouplingPair,
  NodeKind,
  PrAvailability,
  PrListItem,
  RiskLevel,
  VerificationReport
} from './graph-types'
import type { TaintGap, TaintPath } from './m3-analysis'
import type { ViewConfidence, ViewEvidenceItem } from './view-shell'

export type {
  ArchDelta,
  ArchDeltaOptions,
  ArchDeltaRenameCandidate,
  AstRewriteAction,
  AstRewriteArchViolation,
  AstRewriteConflictWarning,
  AstRewriteParseIssue,
  AstRewritePreviewHunk,
  AstRewritePreviewResult,
  AstRewriteRequiredGroup,
  AstSearchOptions,
  AstSearchResult,
  GitCouplingPair
}

// =================================================================================================
// G035 · Đặt luật kiến trúc, so baseline và kiểm mã ít dùng / clone AST (B09, B10, F09)
// =================================================================================================

export type ArchRuleKind = 'allowed' | 'forbidden' | 'required' | 'orphan' | 'reachable'
export type ArchRuleGranularity = 'file' | 'folder' | 'block'
export type ArchRuleSeverity = 'error' | 'warning' | 'info'

export interface ArchRuleViaMatcher {
  path?: string
  pathNot?: string
  relation?: string
}

export interface ArchRuleModuleMatcher {
  path?: string
  pathNot?: string
}

export interface ArchRuleMatcher {
  path?: string
  pathNot?: string
  block?: string
  folder?: string
  layer?: string
  kind?: string
  via?: ArchRuleViaMatcher
  module?: ArchRuleModuleMatcher
}

export interface ArchRuleThreshold {
  maxEdges?: number
  maxCycleSize?: number
  maxFanOut?: number
  maxFanIn?: number
  maxInstability?: number
}

/** Một luật kiến trúc khai báo (không thực thi JS/config của repo; tự kiểm ReDoS với mọi regex). */
export interface ArchRuleItem {
  id: string
  version: number
  kind: ArchRuleKind
  severity?: ArchRuleSeverity
  name?: string
  comment?: string | null
  edge_types?: string[]
  /** Phân biệt cạnh trực tiếp bị cấm (vd `UI→DB`) với đường gián tiếp hợp lệ (`UI→Service→DB`). */
  direct_only?: boolean
  from?: ArchRuleMatcher
  to?: ArchRuleMatcher
  module?: ArchRuleMatcher
  via?: ArchRuleViaMatcher
  threshold?: ArchRuleThreshold
  enabled?: boolean
}

export interface ArchRuleScope {
  focus?: string | null
  reaches?: string | null
  collapsed?: string[]
  granularity?: ArchRuleGranularity[]
  include_indirect?: boolean
  files?: string[]
}

export interface ArchRuleSetPayload {
  id?: string
  project_id?: string
  version: number
  rule_set_hash?: string
  scope?: ArchRuleScope
  rules: ArchRuleItem[]
  updated_at?: number
}

export interface ArchRuleEvidenceEdge {
  edge_id?: number | string | null
  from: string
  to: string
  file?: string | null
  line?: number | null
  relation?: string
}

/** Một vi phạm luật kiến trúc ở đủ 3 cấp (`file`, `folder`, `block`) kèm `stable_id` bền qua đổi dòng. */
export interface ArchRuleViolation extends AstRewriteArchViolation {
  rule_kind: ArchRuleKind
  severity: ArchRuleSeverity
  granularity: ArchRuleGranularity
  evidence_path?: string[]
  evidence_edges?: ArchRuleEvidenceEdge[]
}

/** Bản ghi baseline lưu trong `app.db.moc_vi_pham_kien_truc` (G035 B10). */
export interface ArchBaselineRecord {
  id: string
  project_id: string
  rule_set_hash: string
  scope_digest: string
  scope: ArchRuleScope
  violations: ArchRuleViolation[]
  created_at: number
  updated_at: number
}

export type ArchBaselineInvalidatedReason =
  | 'rule_set_changed'
  | 'scope_narrowed'
  | 'scope_changed'
  | 'missing_baseline'
  | 'incomplete_scope'

export interface ArchRuleBaselineComparison {
  baseline_id?: string | null
  new: ArchRuleViolation[]
  existing: ArchRuleViolation[]
  resolved: ArchRuleViolation[]
  stale: boolean
  invalidatedReason: ArchBaselineInvalidatedReason | string | null
  can_reduce_debt?: boolean
}

export interface ArchRulesCheckResult {
  rule_set_hash: string
  scope_digest: string
  scope: ArchRuleScope
  violations: ArchRuleViolation[]
  baseline?: ArchRuleBaselineComparison | null
  regex_errors?: Array<{ rule_id: string; field: string; pattern: string; reason: string }>
  filtered_by_policy?: boolean
}

export type DeadCodeExemptionReason =
  | 'public_api'
  | 'reflection'
  | 'callback'
  | 'interface'
  | 'protocol'
  | 'test'
  | 'generated'
  | 'entrypoint'
  | 'override'
  | string

export interface DeadCodeCandidate extends DeadCodeItem {
  reachability_score?: number | null
  complexity?: number | null
  confidence?: ViewConfidence
}

export interface DeadCodeExemptedItem extends DeadCodeItem {
  exemption_reason: DeadCodeExemptionReason
  detail?: string | null
}

export interface AstCloneMember {
  node_id: string
  label: string
  kind?: NodeKind | string
  file: string | null
  line_start: number | null
  line_end: number | null
  snippet_preview?: string | null
}

export interface AstCloneCluster {
  cluster_id: string
  similarity: number
  exact: boolean
  normalized_hash?: string
  token_count?: number
  members: AstCloneMember[]
}

/** Kết quả rà soát mã ít dùng & cụm clone AST (G035 F09). */
export interface DeadCodeResult {
  candidates: DeadCodeCandidate[]
  exempted: DeadCodeExemptedItem[]
  cloneClusters: AstCloneCluster[]
  total: number
  scanned_symbols: number
  mode?: 'summary' | 'full' | string
  filtered_out?: {
    tests_and_entrypoints: number
    exported: number
    overrides: number
    implements_and_builtins: number
  }
}

// =================================================================================================
// G036 · Đồng thay đổi theo mẫu số max và Hotspot có cờ giới hạn lịch sử (G03, G07, G10)
// =================================================================================================

export interface CochangeCommitRef {
  sha: string
  short_sha?: string
  subject: string
  timestamp?: number | string
  author?: string
  files?: string[]
}

export interface CochangePartnerPair {
  file_a: string
  file_b: string
  co_changes: number
  changes_a: number
  changes_b: number
  max_denom: number
  /** `co_changes / max(changes_a, changes_b)` trong cùng cửa sổ commit. */
  coupling_max: number
  coupling_pct?: number
  cross_cluster?: boolean
  hidden_dependency?: boolean
  shared_commits?: CochangeCommitRef[]
}

export interface MissingCochangePartner {
  changed_file: string
  partner_file: string
  co_changes: number
  changes_changed: number
  changes_partner: number
  max_denom: number
  coupling_max: number
  shared_commits: CochangeCommitRef[]
  cross_cluster?: boolean
  /** Đồng thay đổi chỉ là gợi ý từ lịch sử Git, tuyệt đối không tự tạo cạnh phụ thuộc. */
  is_graph_edge: false
}

export interface CochangeResult {
  status?: 'ok' | 'no_git' | 'not_repo' | 'insufficient_history' | 'shallow_clone' | string
  reason?: string | null
  window?: {
    since?: string | null
    until?: string | null
    window_days?: number | null
    commit_count?: number
  }
  min_co_changes?: number
  min_coupling?: number
  pairs: CochangePartnerPair[]
  missing_partners: MissingCochangePartner[]
  coupling_max: number | null
  commits: CochangeCommitRef[]
}

export interface GitHotspot {
  file: string
  commits: number
  complexity: number
  score: number
  shallow_clone: boolean
  history_limited: boolean
  history_limit_reason?: string | null
  coupling_max?: number | null
  max_denom?: number | null
  churn?: number
  insertions?: number
  deletions?: number
  authors_count?: number
  primary_author?: string | null
  last_changed_at?: number | string | null
  line?: number | null
  role_summary?: Record<string, number>
  session_edits?: number
  community_id?: number | null
  community_label?: string | null
  trend?: 'up' | 'down' | 'flat' | null
  confidence?: ViewConfidence
}

// =================================================================================================
// G037 · Verify Changes mở rộng & Doc Drift hai phía (G04, G09)
// =================================================================================================

export interface VerifyHunkRef {
  file: string
  base_sha?: string | null
  head_sha?: string | null
  hunk_index?: number
  old_start: number
  old_lines: number
  new_start: number
  new_lines: number
  hunk_digest?: string
  header?: string
}

export interface VerifyCallerSnapshot {
  symbol_id: string
  symbol_label: string
  file: string | null
  line: number | null
  caller_id: string
  caller_label: string
  caller_file: string | null
  caller_line: number | null
  snapshot_side: 'base' | 'head'
  caller_still_exists: boolean
  target_removed: boolean
  pure_deletion?: boolean
  evidence?: ViewEvidenceItem | null
}

export interface VerifySignatureDiffItem {
  node_id: string
  label: string
  qualified_name?: string
  file: string | null
  line_start: number | null
  old_signature: string | null
  new_signature: string | null
  breaking_kind?:
    | 'arity_required_added'
    | 'keyword_changed'
    | 'async_changed'
    | 'return_changed'
    | 'removed'
    | 'dynamic_export_unknown'
    | 'spread_unknown'
    | string
  fail_closed?: boolean
  affected_callers?: VerifyCallerSnapshot[]
}

export interface VerifyTaintDelta {
  comparable: boolean
  incomparable_reason?: string | null
  rule_version?: string | null
  scope_base?: string | null
  scope_head?: string | null
  verdict_before?: string | null
  verdict_after?: string | null
  new_paths: TaintPath[]
  resolved_paths: TaintPath[]
  unchanged_count: number
  gaps?: TaintGap[]
}

export type DocDriftStatus = 'missing_target' | 'renamed' | 'unindexed' | 'conflict' | 'ok'
export type DocDriftKind = 'markdown_link' | 'symbol_ref' | 'diagram_ref' | 'yaml_json_key_drift'

export interface DocDriftYamlJsonKeyDrift {
  key_path: string
  change: 'added' | 'removed' | 'renamed' | 'type_changed' | string
  old_key_path?: string | null
  new_key_path?: string | null
  /** Tuyệt đối không đưa giá trị cấu hình/bí mật vào báo cáo sai lệch. */
  values_redacted: true
}

export interface DocDriftItem {
  id: string
  kind: DocDriftKind
  status: DocDriftStatus
  doc_file: string
  doc_line: number | null
  target_ref: string
  code_file?: string | null
  code_line?: number | null
  base_sha?: string | null
  head_sha?: string | null
  candidate_renamed_to?: string | null
  reason: string
  yaml_json_key_drift?: DocDriftYamlJsonKeyDrift | null
}

export interface DocDriftReport {
  base_sha?: string | null
  head_sha?: string | null
  comparable: boolean
  reason?: string | null
  items: DocDriftItem[]
  summary: {
    missing_target: number
    renamed: number
    unindexed: number
    conflict: number
    yaml_json_key_drift: number
  }
}

/** Báo cáo VerifyChanges mở rộng cho M4 (G037 G04/G09 & G039 K06). */
export interface VerifyChanges extends VerificationReport {
  base_sha?: string | null
  head_sha?: string | null
  scope?: 'working' | 'session' | string | null
  comparable?: boolean
  missing_sides_reason?: string | null
  hunks?: VerifyHunkRef[]
  caller_snapshots?: VerifyCallerSnapshot[]
  signature_diff?: VerifySignatureDiffItem[]
  taint_delta?: VerifyTaintDelta | null
  doc_drift?: DocDriftReport | null
}

// =================================================================================================
// G038 · Ưu tiên PR theo thành phần rủi ro & Tour đọc diff gắn SHA/digest (G05, G11)
// =================================================================================================

export type PrRiskFactor =
  | 'scope'
  | 'callers'
  | 'security_path'
  | 'tests'
  | 'overlap'
  | 'coverage'
  | 'unmeasured'
  | string

export interface PrRiskBreakdownItem {
  factor: PrRiskFactor
  label: string
  /** `null` khi yếu tố chưa đo được (tuyệt đối không gán rủi ro thấp khi thiếu dữ liệu). */
  contribution: number | null
  measured: boolean
  reason: string
  /** Chỉ chứa relative path trong gốc repo (`code-review-graph #1221`). */
  relative_paths?: string[]
  evidence?: ViewEvidenceItem[]
}

export interface PrConflictMatrixCell {
  pr_a: number
  pr_b: number
  sameCluster: boolean
  sharedHunks: number
  shared_files: string[]
  shared_clusters: Array<number | string>
  shared_hunk_digests?: string[]
  /** `true` khi hai PR chỉ nằm cùng cụm cộng đồng nhưng `sharedHunks === 0`. */
  advisory_only?: boolean
}

export interface PrTriageItem {
  pr: PrListItem
  priority_score: number | null
  priority_rank: number
  risk_level: RiskLevel | 'UNMEASURED'
  risk_breakdown: PrRiskBreakdownItem[]
  unmeasured_factors: string[]
  action: string
  arch_rule_violations?: ArchRuleViolation[]
  verify_summary?: Partial<VerifyChanges> | null
}

export interface PrTriageResult {
  repo: string | null
  base: string
  availability?: PrAvailability
  local_diff_available?: boolean
  items: PrTriageItem[]
  conflict_matrix: PrConflictMatrixCell[]
  truncated?: boolean
  warnings?: string[]
}

export type PrHunkKind = 'signature' | 'body' | 'format' | 'lockfile'
export type PrReviewGoal = 'impact' | 'correctness' | 'security' | 'tests'

export interface PrDiffTourHunk {
  hunk_id: string
  file_path: string
  old_path?: string | null
  kind: PrHunkKind
  goal_relevance?: PrReviewGoal[]
  order: number
  priority_score: number
  reason: string
  old_start: number
  old_lines: number
  new_start: number
  new_lines: number
  header?: string
  diff_text?: string
  hunk_digest: string
  read: boolean
  read_at?: number | null
  base_sha: string
  head_sha: string
  hidden_by_default?: boolean
  lockfile_package_deltas?: Array<{
    name: string
    old_version?: string | null
    new_version?: string | null
    ecosystem?: string
  }>
  reversed_edge?: boolean
  taint_related?: boolean
  arch_rule_ids?: string[]
  test_paths?: string[]
}

export interface PrDiffTourResult {
  pr_number?: number | null
  repo_key: string
  base_sha: string
  head_sha: string
  goal?: PrReviewGoal | string
  hunks: PrDiffTourHunk[]
  hidden_counts?: {
    format: number
    lockfile: number
  }
  read_count: number
  total_count: number
}

export interface ReadPrHunkInput {
  project_id?: string
  repo_key: string
  base_sha: string
  head_sha: string
  file_path: string
  hunk_digest: string
  read: boolean
}
