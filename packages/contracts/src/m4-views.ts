import type { ArchDelta, ArchSnapshotSummary } from './graph-types'
import type {
  ArchBaselineRecord,
  ArchRuleBaselineComparison,
  ArchRuleItem,
  ArchRuleSetPayload,
  ArchRuleViolation,
  ArchRulesCheckResult,
  CochangeResult,
  DeadCodeResult,
  DocDriftItem,
  DocDriftReport,
  GitHotspot,
  PrDiffTourHunk,
  PrDiffTourResult,
  PrTriageResult,
  ReadPrHunkInput,
  VerifyChanges
} from './m4-review'
import type { FeatureLesson, ReadingOrderGoal } from './overview-api'
import type { ViewConfidence, ViewEvidenceItem } from './view-shell'

export type {
  ArchBaselineRecord,
  ArchRuleBaselineComparison,
  ArchRuleItem,
  ArchRuleSetPayload,
  ArchRuleViolation,
  ArchRulesCheckResult,
  ArchSnapshotSummary,
  CochangeResult,
  DeadCodeResult,
  DocDriftItem,
  DocDriftReport,
  GitHotspot,
  PrDiffTourHunk,
  PrDiffTourResult,
  PrTriageResult,
  ReadPrHunkInput,
  VerifyChanges
}

// --- Git History & Architecture Time Rewind (M4) -------------------------------------------------

/** Một commit trong dòng thời gian Git (đã lọc qua SourcePolicy / isProtectedRel). */
export interface GitCommitItem {
  sha: string
  short_sha?: string
  author: string
  email?: string | null
  /** Epoch giây hoặc mili-giây hoặc chuỗi ISO từ engine/git. */
  timestamp: number | string
  subject: string
  files_changed?: number
  insertions?: number
  deletions?: number
  refs?: string | null
  files?: string[]
}

/** Điểm nóng thay đổi (Hotspot = tần suất commit × độ phức tạp). */
export interface GitHotspotItem {
  file: string
  commits: number
  complexity: number
  /** Điểm nóng tổng hợp (`commits × complexity`). */
  score: number
  churn?: number
  insertions?: number
  deletions?: number
  authors_count?: number
  primary_author?: string | null
  last_changed_at?: number | string | null
  line?: number | null
  confidence?: ViewConfidence
  shallow_clone?: boolean
  history_limited?: boolean
  history_limit_reason?: string | null
  coupling_max?: number | null
  max_denom?: number | null
  role_summary?: Record<string, number>
  session_edits?: number
  community_id?: number | null
  community_label?: string | null
  trend?: 'up' | 'down' | 'flat' | null
}

/** Đóng góp của một tác giả trong một khu vực mã nguồn. */
export interface GitBusFactorContributor {
  author: string
  commits: number
  /** Tỉ lệ đóng góp (0–100). */
  share_pct: number
  lines_changed?: number
}

/** Quyền sở hữu & rủi ro Bus Factor theo thư mục/module. */
export interface GitBusFactorArea {
  area: string
  total_commits: number
  files_count?: number
  primary_owner: string
  /** Tỉ lệ sở hữu của người đóng góp chính (0–100). */
  primary_share_pct: number
  contributors_count: number
  /** `true` khi chỉ có 1 người sở hữu chính > 75% số commit. */
  at_risk: boolean
  contributors: GitBusFactorContributor[]
  files?: string[]
}

/** Cặp tệp thường xuyên thay đổi cùng nhau trong lịch sử commit (Change Coupling). */
export interface GitChangeCouplingPair {
  file_a: string
  file_b: string
  co_changes: number
  commits_a?: number
  commits_b?: number
  /** Tỉ lệ đồng biến động (0–100). */
  coupling_pct: number
  max_denom?: number
  coupling_max?: number
  cross_cluster?: boolean
  hidden_dependency?: boolean
  shared_commits?: Array<{ sha: string; subject: string; timestamp?: number | string }>
  confidence?: ViewConfidence
}

/** Một mốc ảnh chụp kiến trúc kèm biến động cấu trúc cho tính năng Tua lại Kiến trúc. */
export interface GitRewindSnapshotItem {
  snapshot: ArchSnapshotSummary
  label?: string | null
  blocks_count?: number
  links_count?: number
  delta?: ArchDelta | null
}

export interface GitHistoryStats {
  total_commits?: number
  total_authors?: number
  total_files?: number
  hotspot_count?: number
  at_risk_areas?: number
  coupling_pairs?: number
  snapshots_count?: number
  window_days?: number
}

/** Dữ liệu tổng hợp cho thẻ Lịch sử Git & Tua lại Kiến trúc (M4). */
export interface GitHistoryData {
  has_git: boolean
  reason?: string | null
  head_sha?: string | null
  branch?: string | null
  shallow_clone?: boolean
  history_limited?: boolean
  history_limit_reason?: string | null
  window?: string | null
  commits: GitCommitItem[]
  hotspots: GitHotspotItem[]
  bus_factor: GitBusFactorArea[]
  change_coupling: GitChangeCouplingPair[]
  cochange?: CochangeResult | null
  snapshots?: ArchSnapshotSummary[]
  rewind_timeline?: GitRewindSnapshotItem[]
  stats?: GitHistoryStats
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
}

// --- Project Study & Quiz & Glossary (M4) --------------------------------------------------------

/** Trạng thái học của một chặng trong `app.db` (`tien_do_hoc.trang_thai`). */
export type StudyStageStatus = 'chua_hoc' | 'dang_hoc' | 'da_hieu'

/** Tham chiếu nút/tệp trọng tâm trong một chặng học. */
export interface StudyStageNodeRef {
  id?: string
  label: string
  kind?: string | null
  file?: string | null
  line?: number | null
  summary?: string | null
}

/** Câu hỏi trắc nghiệm tất định từ đồ thị (4 lựa chọn + giải thích + bằng chứng). */
export interface StudyQuizQuestion {
  id: string
  stage_id?: string
  question: string
  choices: string[]
  /** Bí danh thô từ Engine JSON trước khi `EngineApi` chuẩn hoá sang `choices`. */
  options?: string[]
  correct_index: number
  explanation: string
  file?: string | null
  line?: number | null
  evidence?: ViewEvidenceItem[]
  confidence?: ViewConfidence
}

/** Một chặng trong lộ trình học dự án (Tổng quan → Điểm vào → Luồng chính → Dữ liệu → Nâng cao). */
export interface StudyStage {
  id: string
  order: number
  title: string
  subtitle?: string | null
  description: string
  status: StudyStageStatus
  quiz_score?: number | null
  updated_at?: number | null
  estimated_minutes?: number
  focus_nodes?: StudyStageNodeRef[]
  /** Bí danh thô từ Engine JSON trước khi `EngineApi` chuẩn hoá sang `focus_nodes`. */
  items?: StudyStageNodeRef[]
  quizzes: StudyQuizQuestion[]
  /** Bí danh thô từ Engine JSON trước khi `EngineApi` chuẩn hoá sang `quizzes`. */
  quiz?: StudyQuizQuestion[]
  evidence?: ViewEvidenceItem[]
}

/** Mục từ điển thuật ngữ trích xuất từ lớp, bảng DB, route và docstring. */
export interface StudyGlossaryEntry {
  id: string
  term: string
  kind: 'class' | 'table' | 'route' | 'function' | 'module' | 'concept' | string
  summary: string
  /** Bí danh thô từ Engine JSON trước khi `EngineApi` chuẩn hoá sang `summary`. */
  definition?: string
  file?: string | null
  line?: number | null
  node_id?: string | null
  confidence?: ViewConfidence
}

/** Đầu vào cập nhật tiến độ chặng học xuống `app.db` (`tien_do_hoc`). */
export interface StudyProgressInput {
  stage_id: string
  status: StudyStageStatus
  quiz_score?: number | null
}

/** Bản ghi tiến độ từng chặng do Engine `PUT /study/progress` trả về. */
export interface StudyProgressItemRecord {
  stage_id: string
  status: StudyStageStatus
  quiz_score?: number | null
  updated_at?: number | null
}

/** Kết quả trả về sau khi lưu tiến độ học (đã chuẩn hoá ở Desktop và tương thích trường tổng hợp từ Engine). */
export interface StudyProgressResult {
  stage_id: string
  status: StudyStageStatus
  quiz_score?: number | null
  understood_pct: number
  updated_at: number
  items?: StudyProgressItemRecord[]
  total_stages?: number
  completed_stages?: number
  in_progress_stages?: number
}

export type StudySubView = 'stages' | 'glossary' | 'lessons' | 'challenges' | 'investigation'

export type InvestigationStatus = 'open' | 'inconclusive' | 'resolved' | 'verified' | 'closed'

export type InvestigationEvidenceRole = 'supporting' | 'contradicting' | 'unknown'

export interface InvestigationEvidenceItem {
  id: string
  role: InvestigationEvidenceRole
  label: string
  file?: string | null
  line?: number | null
  endLine?: number | null
  nodeId?: string | null
  note?: string | null
}

export interface InvestigationQuestion {
  id: string
  text: string
  open: boolean
}

export interface InvestigationClaimItem {
  claimId: string
  text: string
  role: InvestigationEvidenceRole
  anchorValid: boolean
  claimSupported: boolean
  evidenceIds: string[]
  note?: string | null
}

export interface InvestigationRevisionPair {
  version: number
  oldContent: string
  newContent: string
  updatedAt: number
  actor: 'user' | 'nex'
  note?: string | null
}

export interface StudyInvestigationItem {
  id: string
  project_id?: string
  session_id?: string | null
  title: string
  status: InvestigationStatus
  version: number
  created_at?: number
  updated_at: number
  shared?: boolean
  hypothesis: string
  claims?: InvestigationClaimItem[]
  questions: InvestigationQuestion[]
  evidence: InvestigationEvidenceItem[]
  revisions: InvestigationRevisionPair[]
  old_content?: string
  new_content?: string
}

export interface SaveStudyInvestigationInput {
  id?: string
  title: string
  status: InvestigationStatus
  expected_version?: number
  session_id?: string | null
  shared?: boolean
  hypothesis: string
  claims?: InvestigationClaimItem[]
  questions: InvestigationQuestion[]
  evidence: InvestigationEvidenceItem[]
  old_content: string
  new_content: string
  actor?: 'user' | 'nex'
  note?: string | null
}

export type ChallengeEvidenceKind = 'route' | 'event' | 'string' | 'test' | 'data' | 'history' | 'relation'

export interface BehaviorChallengeHint {
  level: number
  text: string
}

export interface BehaviorChallengeChoice {
  node_id: string
  blind_label: string
  clue: string
  kind?: string
}

export interface BehaviorChallenge {
  id: string
  evidence_kind: ChallengeEvidenceKind
  title: string
  prompt: string
  tooltip: string
  aria_label: string
  evidence_clue: string
  hints: BehaviorChallengeHint[]
  choices: BehaviorChallengeChoice[]
  answer_node_id: string
  answer_label?: string
  answer_file?: string
  answer_line?: number
  explanation?: string
  source_revision?: string
  file_hash?: string
  has_sufficient_evidence?: boolean
  grading_suspended?: boolean
}

export interface GradeChallengeResult {
  challenge_id?: string | null
  status: 'graded' | 'grading_suspended' | string
  graded: boolean
  correct: boolean | null
  reason?: string | null
  answer?: {
    node_id: string
    label: string
    file?: string | null
    line_start?: number | null
    line_end?: number | null
  } | null
  explanation?: string
}

export type TrailRebindStatus = 'bound' | 'rebound' | 'ambiguous' | 'missing'

export interface TrailCandidate {
  node_id: string
  label: string
  file: string
  kind: string
  line_start?: number | null
  line_end?: number | null
  scope?: string
  content_digest?: string
}

export interface TrailBranchCondition {
  control_label: string
  edge_type?: string
  line?: number | null
}

export interface TrailStopBoundary {
  reason: string
  ref_name?: string | null
  ref_type?: string | null
  line?: number | null
  detail?: string | null
}

export interface SavedTrailStep {
  step_id: string
  order: number
  title: string
  notes?: string
  file?: string | null
  kind?: string
  name?: string
  node_id?: string | null
  line_start?: number | null
  line_end?: number | null
  rebind_status?: TrailRebindStatus
  rebind_reason?: string | null
  candidates?: TrailCandidate[]
  anchor?: Record<string, unknown>
  branch_condition?: TrailBranchCondition | null
  stop_boundary?: TrailStopBoundary | null
}

export interface SavedTrail {
  id: string
  project_id: string
  title: string
  steps: SavedTrailStep[]
  current_step: number
  path: string[]
  viewport?: Record<string, unknown>
  filters?: Record<string, unknown>
  anchors?: Record<string, unknown>[]
  notes?: string
  revision: number
  updated_at: number
  user_edited_at: number
  needs_resolution?: boolean
  ambiguous_count?: number
  missing_count?: number
  graph_revision?: string
}

export interface SaveTrailPayload {
  id?: string
  project_id?: string
  title: string
  steps: SavedTrailStep[]
  current_step: number
  path: string[]
  viewport?: Record<string, unknown>
  filters?: Record<string, unknown>
  anchors?: Record<string, unknown>[]
  notes?: string
  expected_revision?: number
  base_user_edited_at?: number
  user_edited_at?: number
}

export interface StudyLessonReturnState {
  featureKey: string
  goal: ReadingOrderGoal
  stepIndex: number
  anchorLabel: string
  file: string
  lineStart: number
  lineEnd: number
  nodeId: string | null
}

export interface StudyNavigationState {
  subView: StudySubView
  selectedStageId: string | null
  selectedFeatureKey: string | null
  lessonGoal: ReadingOrderGoal
  lessonStepIndex: number
  lessonReturnState: StudyLessonReturnState | null
}

/** Dữ liệu lộ trình học dự án, quiz, tiến độ và bảng thuật ngữ (M4). */
export interface StudyPlanData {
  project_id?: string
  project_name?: string
  /** Phần trăm chặng đã hiểu (0–100). */
  understood_pct: number
  stages_total?: number
  stages_done?: number
  /** Đối tượng tổng hợp tiến độ thô do Engine `GET /study` trả về. */
  progress?: {
    total_stages: number
    completed_stages: number
    in_progress_stages?: number
    understood_pct: number
  }
  stages: StudyStage[]
  glossary: StudyGlossaryEntry[]
  feature_lessons?: FeatureLesson[] | null
  lessons?: FeatureLesson[] | null
  challenges?: BehaviorChallenge[] | null
  source_revision?: string | null
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
}

// --- Comprehensive Pinned Report Bundle Export (M4) ----------------------------------------------

/** Định dạng xuất gói báo cáo tổng hợp từ các mục đã ghim (M4). */
export type ReportBundleExportFormat = 'html' | 'docx' | 'pdf'

/** Phản hồi HTTP thô từ Engine `GET /v1/projects/{id}/report/bundle` (`html` | `docx`). */
export interface EngineReportBundleResponse {
  format: 'html' | 'docx'
  filename: string
  content: string | null
  content_base64: string | null
  pins_count: number
}

/** Kết quả xuất gói báo cáo tổng hợp (HTML / DOCX / PDF) sau khi Main lưu đĩa. */
export interface ReportBundleExportResult {
  format: ReportBundleExportFormat
  path?: string | null
  filename?: string
  bytes?: number
  pinned_count?: number
  /** Bí danh thô từ Engine (`pins_count`) khi đối chiếu không qua tầng lưu tệp. */
  pins_count?: number
  content?: string
  content_base64?: string | null
  cancelled?: boolean
}
