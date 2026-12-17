/** Mục tiêu điều hướng chéo giữa các góc nhìn phân tích trong NexGraph (M0). */
export type CrossLinkTarget = 'graph' | 'flows' | 'database' | 'api' | 'changes' | 'history'

/** Metadata nhãn & ánh xạ thẻ cho CrossLinkMenu. */
export interface CrossLinkTargetMeta {
  target: CrossLinkTarget
  label: string
  /** Tên tab/panel đích trong không gian làm việc. */
  workspaceDestination: string
}

export const CROSS_LINK_TARGETS: readonly CrossLinkTargetMeta[] = [
  { target: 'graph', label: 'Graph', workspaceDestination: 'graph' },
  { target: 'flows', label: 'Luồng', workspaceDestination: 'flows' },
  { target: 'database', label: 'DB', workspaceDestination: 'database' },
  { target: 'api', label: 'API', workspaceDestination: 'api' },
  { target: 'changes', label: 'Ảnh hưởng', workspaceDestination: 'changes' },
  { target: 'history', label: 'Lịch sử', workspaceDestination: 'history' }
]

/** Độ tin cậy hiển thị trên giao diện góc nhìn (3 mức đồ thị + nguồn AI). */
export type ViewConfidence = 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS' | 'AI'

/** Định dạng xuất chuẩn dùng chung trong ViewActionBar. */
export type ViewExportFormat =
  | 'png'
  | 'svg'
  | 'mermaid'
  | 'markdown'
  | 'csv'
  | 'openapi'
  | 'html'
  | 'docx'
  | 'pdf'

export type ViewMetricTone =
  | 'neutral'
  | 'blue'
  | 'green'
  | 'amber'
  | 'violet'
  | 'teal'
  | 'magenta'
  | 'orange'
  | 'danger'

export interface ViewMetricItem {
  id: string
  label: string
  value: string | number
  hint?: string
  tone?: ViewMetricTone
}

export interface ViewEvidenceItem {
  id?: string
  file: string
  line: number
  endLine?: number
  label?: string
  snippet?: string
  confidence?: ViewConfidence
}

export interface ViewSummaryData {
  title?: string
  description: string
  metrics: readonly ViewMetricItem[]
  confidence?: ViewConfidence
  confidenceReason?: string
}

export interface CrossLinkEntity {
  id?: string
  label?: string
  kind?: string
  file?: string
  line?: number
  extra?: Record<string, string | number | boolean>
}

/** Tuỳ chọn hiển thị, ghim và thứ tự thẻ WorkspaceTab (lưu trong app.db `tuy_chon_the`). */
export interface TabPrefItem {
  id: string
  pinned: boolean
  hidden: boolean
  order: number
}

export type PinnedReportKind = 'summary' | 'table' | 'diagram' | 'metrics' | 'evidence'

/** Mục phân tích được ghim vào Báo cáo dự án (lưu trong app.db `bao_cao_ghim`). */
export interface PinnedReportItem {
  id: number
  project_id: string
  view_id: string
  title: string
  kind: PinnedReportKind
  data: Record<string, unknown>
  created_at: number
}

export interface CreatePinnedReportInput {
  view_id: string
  title: string
  kind: PinnedReportKind
  data: Record<string, unknown>
}
