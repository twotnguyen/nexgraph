import type {
  MemoryAddResult,
  MemoryKind,
  MemoryRecall
} from '@nexgraph/contracts/graph-types'
import type {
  DiagramIr,
  StoryFilmstripData
} from '@nexgraph/contracts/m3-analysis'
import type {
  InvestigationEvidenceItem,
  InvestigationEvidenceRole,
  InvestigationQuestion,
  InvestigationRevisionPair,
  InvestigationStatus,
  SaveStudyInvestigationInput,
  StudyGlossaryEntry,
  StudyInvestigationItem,
  StudyLessonReturnState,
  StudyNavigationState,
  StudyPlanData,
  StudyProgressInput,
  StudyProgressResult,
  StudyQuizQuestion,
  StudyStage,
  StudyStageNodeRef,
  StudyStageStatus,
  StudySubView
} from '@nexgraph/contracts/m4-views'
import type {
  FeatureLesson,
  FeatureLessonReturnAnchor,
  FeatureLessonStep,
  ReadingOrderGoal
} from '@nexgraph/contracts/overview-api'
import type {
  CreatePinnedReportInput,
  CrossLinkEntity,
  CrossLinkTarget,
  ViewEvidenceItem,
  ViewExportFormat,
  ViewSummaryData
} from '@nexgraph/contracts/view-shell'
import { type Dispatch, type FormEvent, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { eventToStroke, resolveKeyContext, resolvePlatformKey } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { useViewShortcuts, type LocalShortcutMeta } from '../../shared/lib/viewShortcuts'
import { CanvasState } from '../../shared/ui/CanvasState'
import { Icon } from '../../shared/ui/icons'
import { breakablePath, type ViewAskContext, ViewShell } from '../../shared/ui/ViewShell'
import { StoryFilmstrip } from './StoryFilmstrip'
import './study-view.css'

export type { StudyLessonReturnState, StudyNavigationState, StudySubView }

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

type StudyPlanWithChallenges = StudyPlanData & {
  challenges?: BehaviorChallenge[] | null
  source_revision?: string | null
}

type LocalStudySubView = StudySubView

export type {
  InvestigationEvidenceItem,
  InvestigationEvidenceRole,
  InvestigationQuestion,
  InvestigationRevisionPair,
  InvestigationStatus,
  SaveStudyInvestigationInput,
  StudyInvestigationItem
}

interface InvestigationDraft {
  id?: string
  expectedVersion?: number
  title: string
  status: InvestigationStatus
  hypothesis: string
  oldContent: string
  newContent: string
  questions: InvestigationQuestion[]
  evidence: InvestigationEvidenceItem[]
  revisions: InvestigationRevisionPair[]
}

const INVESTIGATION_TEMPLATES: readonly {
  id: string
  label: string
  title: string
  hypothesis: string
  question: string
}[] = [
  {
    id: 'data_effect',
    label: 'Kiểm chứng lưu & hoàn tất dữ liệu',
    title: 'Kiểm chứng trạng thái lưu và hoàn tất nghiệp vụ',
    hypothesis: 'Thao tác save() chỉ xác nhận đã lưu bản ghi, chưa tự chứng minh bước tiếp theo đã hoàn tất.',
    question: 'Dòng save() có chứng minh đã hoàn tất bước nghiệp vụ phía sau hay không?'
  },
  {
    id: 'claim_audit',
    label: 'Kiểm chứng nhận định & phản chứng',
    title: 'Đối chiếu nhận định của Nex với mã nguồn',
    hypothesis: 'Cần tách vị trí trích dẫn hợp lệ khỏi bằng chứng ủng hộ hoặc phản chứng.',
    question: 'Bằng chứng nào ủng hộ và bằng chứng nào phản bác nhận định này?'
  },
  {
    id: 'flow_verify',
    label: 'Kiểm chứng nhánh điều kiện luồng',
    title: 'Kiểm tra điều kiện nhánh và điểm dừng của luồng',
    hypothesis: 'Xác minh điều kiện rẽ nhánh và tác dụng phụ trước khi kết luận hành vi.',
    question: 'Nhánh ngoại lệ hoặc guard nào có thể chặn luồng chạy tới đích?'
  }
]

function isInvestigationConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const status = 'status' in err ? Number((err as { status?: unknown }).status) : 0
  const code = 'code' in err ? String((err as { code?: unknown }).code) : ''
  const message = 'message' in err ? String((err as { message?: unknown }).message) : ''
  return (
    status === 409 ||
    code === 'conflict' ||
    code === 'version_conflict' ||
    code === 'investigation_conflict' ||
    /\b409\b|xung đột|conflict/i.test(message)
  )
}

function investigationStatusLabel(status: InvestigationStatus): string {
  if (status === 'verified') return tr('Đã xác minh')
  if (status === 'inconclusive') return tr('Chưa kết luận')
  if (status === 'closed') return tr('Đã đóng')
  return tr('Đang mở')
}

function draftFromInvestigation(item: StudyInvestigationItem): InvestigationDraft {
  return {
    id: item.id,
    expectedVersion: item.version,
    title: item.title,
    status: item.status,
    hypothesis: item.hypothesis,
    oldContent: item.old_content ?? item.hypothesis,
    newContent: item.new_content ?? item.hypothesis,
    questions: item.questions ?? [],
    evidence: item.evidence ?? [],
    revisions: item.revisions ?? []
  }
}

function emptyInvestigationDraft(): InvestigationDraft {
  return {
    title: '',
    status: 'open',
    hypothesis: '',
    oldContent: '',
    newContent: '',
    questions: [],
    evidence: [],
    revisions: []
  }
}

const CHALLENGE_EVIDENCE_LABELS: Record<ChallengeEvidenceKind, string> = {
  route: 'Route',
  event: 'Sự kiện',
  string: 'Chuỗi',
  test: 'Test',
  data: 'Dữ liệu',
  history: 'Lịch sử',
  relation: 'Quan hệ'
}

type LessonGoal = ReadingOrderGoal

const LESSON_GOALS: readonly { id: LessonGoal; label: string }[] = [
  { id: 'learn', label: 'Học' },
  { id: 'debug', label: 'Tìm lỗi' },
  { id: 'modify', label: 'Sửa mã' }
]

function normalizeLessonGoal(raw?: string | null): LessonGoal {
  if (raw === 'debug' || raw === 'modify') return raw
  return 'learn'
}

function formatReturnAnchor(
  anchor: FeatureLessonStep['return_anchor'],
  step: FeatureLessonStep,
  fallbackIndex: number
): string {
  if (typeof anchor === 'string' && anchor.trim()) return anchor.trim()
  if (anchor && typeof anchor === 'object') {
    const obj = anchor as FeatureLessonReturnAnchor
    const parts: string[] = []
    if (obj.feature_id) parts.push(obj.feature_id)
    if (typeof obj.step === 'number') parts.push(`#${obj.step}`)
    if (obj.file) parts.push(`${obj.file}:${obj.line ?? step.line_start}`)
    if (parts.length > 0) return parts.join(' · ')
  }
  return `${step.file}:${step.line_start} (#${step.step ?? step.order ?? fallbackIndex + 1})`
}

interface StudyBridge {
  study?: {
    get?: (projectId: string, lang?: 'vi' | 'en') => Promise<StudyPlanData>
    updateProgress?: (projectId: string, input: StudyProgressInput) => Promise<StudyPlanData | StudyProgressResult>
    gradeChallenge?: (
      projectId: string,
      challengeId: string,
      submittedNodeId: string,
      opts?: { currentRevision?: string; lang?: 'vi' | 'en' }
    ) => Promise<{ graded: boolean; correct: boolean | null; reason?: string | null }>
    listInvestigations?: (projectId: string) => Promise<StudyInvestigationItem[]>
    saveInvestigation?: (projectId: string, input: SaveStudyInvestigationInput) => Promise<StudyInvestigationItem>
    deleteInvestigation?: (projectId: string, investigationId: string) => Promise<void>
  }
  memory?: {
    recall?: (projectId: string, q: { node?: string; q?: string; limit?: number }) => Promise<MemoryRecall>
    add?: (
      projectId: string,
      kind: MemoryKind,
      text: string,
      nodeIds: string[]
    ) => Promise<MemoryAddResult>
  }
  report?: {
    pin?: (projectId: string, input: CreatePinnedReportInput) => Promise<unknown>
  }
  exporter?: {
    png?: (
      projectId: string,
      rect?: { x: number; y: number; width: number; height: number },
      options?: { mode?: string; hiRes?: boolean }
    ) => Promise<string | null>
  }
  graphPages?: {
    story?: (projectId: string, opts?: { parent?: string; focus?: string; lang?: 'vi' | 'en' }) => Promise<StoryFilmstripData>
  }
  graph?: {
    archStory?: (projectId: string, opts?: { parent?: string; focus?: string; lang?: 'vi' | 'en' }) => Promise<StoryFilmstripData>
  }
  arch?: {
    story?: (projectId: string, opts?: { parent?: string; focus?: string; lang?: 'vi' | 'en' }) => Promise<StoryFilmstripData>
  }
}

export interface StudyViewProps {
  projectId: string
  projectName?: string
  revision?: number
  currentSourceRevision?: string | null
  initialSubView?: LocalStudySubView
  navigationState?: StudyNavigationState
  onNavigationStateChange?: Dispatch<SetStateAction<StudyNavigationState>>
  /** Dữ liệu truyền trực tiếp cho unit test hoặc preloaded state. */
  data?: StudyPlanWithChallenges | null
  /** Chuỗi 3 cảnh kể chuyện kiến trúc 0-LLM (H05). */
  storyData?: StoryFilmstripData | null
  /** Bộ nạp câu chuyện 3 cảnh tuỳ chọn; mặc định gọi `graphPages.story` / `graph.archStory`. */
  loadStory?: (projectId: string, opts?: { lang?: 'vi' | 'en' }) => Promise<StoryFilmstripData>
  /** IR sơ đồ I02 dùng chung tập ID cho StoryFilmstrip (H05). */
  diagramIr?: DiagramIr | null
  /** Sổ điều tra H09 truyền trực tiếp hoặc tải qua callback. */
  investigations?: StudyInvestigationItem[] | null
  investigationRefreshKey?: number
  onLoadInvestigations?: (projectId: string) => Promise<StudyInvestigationItem[]>
  onSaveInvestigation?: (projectId: string, input: SaveStudyInvestigationInput) => Promise<StudyInvestigationItem>
  onDeleteInvestigation?: (projectId: string, investigationId: string) => Promise<void>
  /** Callback báo dữ liệu study vừa nạp xong (kèm `source_revision`). */
  onDataLoaded?: (data: StudyPlanWithChallenges) => void
  /** Bộ nạp lộ trình học tuỳ chọn; mặc định gọi `window.nexgraph.study.get(projectId, lang)`. */
  loadStudy?: (projectId: string, lang?: 'vi' | 'en') => Promise<StudyPlanWithChallenges>
  /** Bộ lưu tiến độ chặng học (`tien_do_hoc` trong `app.db`). */
  onUpdateProgress?: (
    projectId: string,
    input: StudyProgressInput
  ) => Promise<StudyPlanData | StudyProgressResult | undefined> | undefined
  /** Bộ chấm thử thách săn hành vi tuỳ chọn (nếu cần chấm từ server). */
  onGradeChallenge?: (
    challengeId: string,
    submittedNodeId: string,
    opts?: { currentRevision?: string; lang?: 'vi' | 'en' }
  ) => Promise<{ graded: boolean; correct: boolean | null; reason?: string | null }>
  /** Bộ nạp ghi nhớ `ky_uc` cho nút trọng tâm của chặng học. */
  loadNotes?: (projectId: string, nodeId?: string) => Promise<MemoryRecall>
  /** Bộ lưu ghi nhớ mới vào `ky_uc`. */
  addNote?: (
    projectId: string,
    kind: MemoryKind,
    text: string,
    nodeIds: string[]
  ) => Promise<MemoryAddResult>
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onOpenNode?: (nodeId: string) => void
  onOpenTab?: (tabId: string) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExport?: (format: ViewExportFormat, data: StudyPlanData) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
}

const STUDY_EXPORT_FORMATS: readonly ViewExportFormat[] = ['markdown', 'csv', 'svg', 'png']
const STAGE_STATUSES: readonly StudyStageStatus[] = ['chua_hoc', 'dang_hoc', 'da_hieu']
const NOTE_KINDS: readonly MemoryKind[] = ['lesson', 'decision', 'incident', 'owner']
const CHOICE_LETTERS = ['A', 'B', 'C', 'D'] as const

function statusLabel(status: StudyStageStatus): string {
  if (status === 'da_hieu') return tr('Đã hiểu')
  if (status === 'dang_hoc') return tr('Đang học')
  return tr('Chưa học')
}

function glossaryKindLabel(kind: string): string {
  if (kind === 'class') return tr('Lớp')
  if (kind === 'table') return tr('Bảng DB')
  if (kind === 'route') return 'Route'
  if (kind === 'screen') return tr('Màn hình')
  if (kind === 'function') return tr('Hàm')
  if (kind === 'module') return 'Module'
  if (kind === 'concept') return tr('Khái niệm')
  return kind
}

const FRAMEWORK_LABELS: Record<string, string> = {
  react_router: 'React Router',
  next_app: 'Next.js App Router',
  next_pages: 'Next.js Pages',
  flutter: 'Flutter',
  vue_router: 'Vue Router',
  angular: 'Angular Router',
  sveltekit: 'SvelteKit'
}

function extractJsonQuotedItems(rawList: string): string[] {
  const out: string[] = []
  const itemRe = /"((?:\\.|[^"\\])*)"/g
  let match = itemRe.exec(rawList)
  while (match !== null) {
    const val = match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
    if (val) out.push(val)
    match = itemRe.exec(rawList)
  }
  return out
}

function formatParsedGlossaryObject(parsed: Record<string, unknown>): string | null {
  const parts: string[] = []
  if (typeof parsed.framework === 'string' && parsed.framework) {
    parts.push(FRAMEWORK_LABELS[parsed.framework] ?? parsed.framework)
  }
  const routePath =
    (typeof parsed.route_path === 'string' && parsed.route_path) ||
    (typeof parsed.route === 'string' && parsed.route) ||
    (typeof parsed.path === 'string' && parsed.path) ||
    ''
  if (routePath) {
    parts.push(`${tr('Đường dẫn')}: ${routePath}`)
  }
  if (Array.isArray(parsed.params) && parsed.params.length > 0) {
    parts.push(`${tr('Tham số')}: ${parsed.params.map(String).join(', ')}`)
  }
  if (Array.isArray(parsed.apis_called) && parsed.apis_called.length > 0) {
    parts.push(tr('{n} API', { n: parsed.apis_called.length }))
  }
  if (Array.isArray(parsed.states_used) && parsed.states_used.length > 0) {
    parts.push(`State: ${parsed.states_used.slice(0, 3).map(String).join(', ')}`)
  }
  if (typeof parsed.title === 'string' && parsed.title) {
    parts.push(parsed.title)
  }
  if (typeof parsed.description === 'string' && parsed.description) {
    parts.push(parsed.description)
  }
  if (parts.length === 0) {
    const fallbackName =
      (typeof parsed.screen === 'string' && parsed.screen) ||
      (typeof parsed.component === 'string' && parsed.component) ||
      (typeof parsed.label === 'string' && parsed.label) ||
      ''
    if (fallbackName) parts.push(`${tr('Màn hình')}: ${fallbackName}`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

/**
 * Chuyển chuỗi mô tả JSON thô trên nút `screen` (vd `{"framework":"react_router","route_path":"/admin",...}`)
 * — kể cả khi chuỗi JSON từ engine bị cắt cụt thiếu dấu `}` cuối — thành mô tả ngắn gọn, dễ đọc.
 */
export function formatGlossarySummary(summary: string): string {
  const trimmed = summary.trim()
  if (!trimmed.startsWith('{')) return summary
  if (trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const formatted = formatParsedGlossaryObject(parsed)
        if (formatted) return formatted
      }
    } catch {
      // Rơi xuống nhánh trích xuất regex cho JSON cắt cụt / lỗi cú pháp nhẹ.
    }
  }
  if (!/^\{\s*"[A-Za-z0-9_]+"/.test(trimmed)) return summary

  const readStr = (keys: string): string | null => {
    const m = new RegExp(`"(?:${keys})"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`).exec(trimmed)
    return m ? m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim() : null
  }
  const readArr = (key: string): string[] => {
    const m = new RegExp(`"${key}"\\s*:\\s*\\[([^\\]]*)\\]`).exec(trimmed)
    return m ? extractJsonQuotedItems(m[1]) : []
  }

  const partial: Record<string, unknown> = {}
  const framework = readStr('framework')
  if (framework) partial.framework = framework
  const routePath = readStr('route_path|route|path')
  if (routePath) partial.route_path = routePath
  const params = readArr('params')
  if (params.length > 0) partial.params = params
  const apis = readArr('apis_called')
  if (apis.length > 0) partial.apis_called = apis
  const states = readArr('states_used')
  if (states.length > 0) partial.states_used = states
  const title = readStr('title')
  if (title) partial.title = title
  const description = readStr('description')
  if (description) partial.description = description
  const screen = readStr('screen|component|label')
  if (screen) partial.screen = screen

  return formatParsedGlossaryObject(partial) ?? summary
}

function computeUnderstoodPct(stages: readonly StudyStage[], serverPct?: number): number {
  if (typeof serverPct === 'number' && Number.isFinite(serverPct) && stages.length === 0) {
    return Math.min(100, Math.max(0, Math.round(serverPct)))
  }
  if (stages.length === 0) return 0
  const doneCount = stages.filter((s) => s.status === 'da_hieu').length
  return Math.round((doneCount / stages.length) * 100)
}

type StudyNodeRefWithNodeId = StudyStageNodeRef & { node_id?: string | null }

function realGraphNodeId(ref: StudyStageNodeRef): string | null {
  const raw = (ref as StudyNodeRefWithNodeId).node_id ?? ref.id
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

function escapeCsv(val: string | number | boolean | null | undefined): string {
  const s = val == null ? '' : String(val)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function triggerDownload(filename: string, content: string, mime: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

/** Sinh tài liệu Markdown cho lộ trình học dự án và bảng thuật ngữ. */
export function buildStudyMarkdown(data: StudyPlanData): string {
  const pct = computeUnderstoodPct(data.stages, data.understood_pct)
  const lines: string[] = [
    `# ${tr('Lộ trình học dự án')}`,
    '',
    `- **${tr('Tiến độ')}:** ${tr('Đã hiểu {pct}%', { pct })}`,
    `- **${tr('Số chặng')}:** ${data.stages.length}`,
    `- **${tr('Thuật ngữ')}:** ${data.glossary.length}`,
    ''
  ]

  for (const stage of data.stages) {
    lines.push(
      `## ${stage.order}. ${stage.title} [${statusLabel(stage.status)}]`,
      '',
      stage.description,
      ''
    )
    if (stage.focus_nodes && stage.focus_nodes.length > 0) {
      for (const node of stage.focus_nodes) {
        const loc = node.file ? ` (\`${node.file}:${node.line ?? 1}\`)` : ''
        lines.push(`- **${node.label}**${loc}${node.summary ? ` — ${node.summary}` : ''}`)
      }
      lines.push('')
    }
  }

  if (data.glossary.length > 0) {
    lines.push(
      `## ${tr('Bảng thuật ngữ')}`,
      '',
      '| Thuật ngữ | Loại | Mô tả | Vị trí |',
      '| --- | --- | --- | --- |'
    )
    for (const entry of data.glossary) {
      const loc = entry.file ? `${entry.file}:${entry.line ?? 1}` : '—'
      lines.push(`| \`${entry.term}\` | ${entry.kind} | ${entry.summary} | \`${loc}\` |`)
    }
    lines.push('')
  }

  return `${lines.join('\n')}\n`
}

/** Sinh CSV bảng thuật ngữ và tiến độ các chặng học. */
export function buildStudyCsv(data: StudyPlanData): string {
  const header = ['section', 'id', 'title_or_term', 'status_or_kind', 'score_or_summary', 'file', 'line']
  const rows: (string | number)[][] = []
  for (const s of data.stages) {
    rows.push(['stage', s.id, s.title, s.status, s.quiz_score ?? '', '', ''])
  }
  for (const g of data.glossary) {
    rows.push(['glossary', g.id, g.term, g.kind, g.summary, g.file ?? '', g.line ?? ''])
  }
  return `${[header, ...rows].map((r) => r.map(escapeCsv).join(',')).join('\n')}\n`
}

/** Sinh SVG tổng quan lộ trình các chặng học dự án. */
export function buildStudySvg(data: StudyPlanData): string {
  const stages = data.stages.slice(0, 8)
  const w = Math.max(520, stages.length * 165 + 40)
  const boxes = stages
    .map((s, idx) => {
      const x = 20 + idx * 160
      const stroke = s.status === 'da_hieu' ? '#177548' : s.status === 'dang_hoc' ? '#205eac' : '#8a9ab0'
      const fill = s.status === 'da_hieu' ? '#e2f2e7' : s.status === 'dang_hoc' ? '#e3effe' : '#f4f6f9'
      const title = s.title.length > 18 ? `${s.title.slice(0, 17)}…` : s.title
      return `<rect x="${x}" y="62" width="140" height="68" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="1.5" /><text x="${x + 10}" y="86" font-family="sans-serif" font-size="11.5" font-weight="700" fill="#172536">${escapeXml(`${s.order}. ${title}`)}</text><text x="${x + 10}" y="108" font-family="sans-serif" font-size="10.5" fill="${stroke}">${escapeXml(s.status)}</text>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="165" viewBox="0 0 ${w} 165"><rect width="100%" height="100%" fill="#ffffff" /><text x="20" y="34" font-family="sans-serif" font-size="15" font-weight="700" fill="#172536">Project Study Roadmap (${computeUnderstoodPct(data.stages, data.understood_pct)}%)</text>${boxes}</svg>`
}

/**
 * Thẻ Học dự án (M4):
 * - Thanh tiến độ `"Đã hiểu x%"` + danh sách kiểm tra các chặng (`chua_hoc | dang_hoc | da_hieu`)
 * - Trắc nghiệm tất định theo chặng (4 lựa chọn, phản hồi tức thì + giải thích + bằng chứng `onOpenCode`)
 * - Nút `"Hỏi Nex đặt thêm câu hỏi mở"` ở chế độ Ask
 * - Ghi chú theo nút/chặng lưu vào `ky_uc` (`memory.add` & `memory.recall`)
 * - Bảng thuật ngữ (Glossary) tìm kiếm được.
 */
export function StudyView({
  projectId,
  projectName,
  revision = 0,
  currentSourceRevision,
  initialSubView,
  navigationState: controlledNav,
  onNavigationStateChange,
  data: injectedData,
  storyData: injectedStoryData,
  loadStory,
  diagramIr,
  investigations: injectedInvestigations,
  investigationRefreshKey = 0,
  onLoadInvestigations,
  onSaveInvestigation,
  onDeleteInvestigation,
  onDataLoaded,
  loadStudy,
  onUpdateProgress,
  onGradeChallenge,
  loadNotes,
  addNote,
  onOpenCode,
  onOpenNode,
  onOpenTab,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExport,
  onCrossLink,
  onReindex
}: StudyViewProps) {
  const locale = useLocale()
  const [fetchedData, setFetchedData] = useState<StudyPlanWithChallenges | null>(injectedData ?? null)
  const [loading, setLoading] = useState(injectedData === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [fetchedStoryData, setFetchedStoryData] = useState<StoryFilmstripData | null>(injectedStoryData ?? null)
  const [storyNotice, setStoryNotice] = useState<Message | null>(null)

  const [internalNav, setInternalNav] = useState<StudyNavigationState>(() => ({
    subView: initialSubView ?? 'stages',
    selectedStageId: null,
    selectedFeatureKey: null,
    lessonGoal: 'learn',
    lessonStepIndex: 0,
    lessonReturnState: null
  }))
  const nav = controlledNav ?? internalNav
  const updateNav = useCallback<Dispatch<SetStateAction<StudyNavigationState>>>(
    (next) => {
      if (controlledNav === undefined) setInternalNav(next)
      onNavigationStateChange?.(next)
    },
    [controlledNav, onNavigationStateChange]
  )
  const subView = nav.subView
  const selectedStageId = nav.selectedStageId
  const selectedFeatureKey = nav.selectedFeatureKey
  const lessonGoal = nav.lessonGoal
  const lessonStepIndex = nav.lessonStepIndex
  const lessonReturnState = nav.lessonReturnState

  const [storyTabActive, setStoryTabActive] = useState<boolean>(false)
  const prevControlledSubViewRef = useRef<StudySubView | undefined>(controlledNav?.subView)
  useEffect(() => {
    if (controlledNav?.subView !== prevControlledSubViewRef.current) {
      prevControlledSubViewRef.current = controlledNav?.subView
      setStoryTabActive(false)
    }
  }, [controlledNav?.subView])

  const setSubView = useCallback(
    (next: LocalStudySubView) => {
      setStoryTabActive(false)
      updateNav((cur) => ({ ...cur, subView: next }))
    },
    [updateNav]
  )
  const setSelectedStageId = useCallback(
    (next: string | null) => {
      updateNav((cur) => ({ ...cur, selectedStageId: next }))
    },
    [updateNav]
  )
  const setLessonStepIndex = useCallback(
    (next: SetStateAction<number>) => {
      updateNav((cur) => ({
        ...cur,
        lessonStepIndex: typeof next === 'function' ? next(cur.lessonStepIndex) : next
      }))
    },
    [updateNav]
  )
  const [lessonRestoredNotice, setLessonRestoredNotice] = useState<Message | null>(null)
  const [statusOverrides, setStatusOverrides] = useState<Record<string, StudyStageStatus>>({})
  const [scoreOverrides, setScoreOverrides] = useState<Record<string, number>>({})
  const [serverUnderstoodPct, setServerUnderstoodPct] = useState<number | null>(null)
  const [selectedAnswers, setSelectedAnswers] = useState<Record<string, number>>({})

  // Bảng thuật ngữ (Glossary)
  const [glossaryQuery, setGlossaryQuery] = useState('')
  const [glossaryKind, setGlossaryKind] = useState<string>('ALL')

  // Thử thách săn hành vi (H04)
  const [challengeFilter, setChallengeFilter] = useState<'ALL' | ChallengeEvidenceKind>('ALL')
  const [selectedChallengeId, setSelectedChallengeId] = useState<string | null>(null)
  const [challengeHintLevels, setChallengeHintLevels] = useState<Record<string, number>>({})
  const [challengePickedNodeIds, setChallengePickedNodeIds] = useState<Record<string, string>>({})
  const [challengeResults, setChallengeResults] = useState<
    Record<string, { status: 'graded' | 'suspended'; correct: boolean | null; reason?: string | null }>
  >({})
  const [challengeRevealed, setChallengeRevealed] = useState<Record<string, boolean>>({})

  // Sổ điều tra (G018 H09)
  const [investigationsList, setInvestigationsList] = useState<StudyInvestigationItem[]>(
    () => injectedInvestigations ?? []
  )
  const [invLoading, setInvLoading] = useState(false)
  const [invLoadError, setInvLoadError] = useState<Message | null>(null)
  const [invSelectedId, setInvSelectedId] = useState<string | null>(
    () => injectedInvestigations?.[0]?.id ?? null
  )
  const [invDraft, setInvDraft] = useState<InvestigationDraft>(() =>
    injectedInvestigations?.[0] ? draftFromInvestigation(injectedInvestigations[0]) : emptyInvestigationDraft()
  )
  const [invTemplateId, setInvTemplateId] = useState<string>(INVESTIGATION_TEMPLATES[0].id)
  const [invQuestionText, setInvQuestionText] = useState('')
  const [invEvidenceRole, setInvEvidenceRole] = useState<'supporting' | 'contradicting'>('supporting')
  const [invEvidenceLabel, setInvEvidenceLabel] = useState('')
  const [invEvidenceFile, setInvEvidenceFile] = useState('')
  const [invEvidenceLine, setInvEvidenceLine] = useState('')
  const [invEvidenceNote, setInvEvidenceNote] = useState('')
  const [invSaveBusy, setInvSaveBusy] = useState(false)
  const [invConflictError, setInvConflictError] = useState<Message | null>(null)
  const [invLatestServer, setInvLatestServer] = useState<StudyInvestigationItem | null>(null)
  const [invValidationError, setInvValidationError] = useState<Message | null>(null)
  const [invReloadSeq, setInvReloadSeq] = useState(0)

  // Ghi chú theo nút (ky_uc)
  const [selectedNoteNodeId, setSelectedNoteNodeId] = useState<string>('')
  const [notesData, setNotesData] = useState<MemoryRecall | null>(null)
  const [notesLoading, setNotesLoading] = useState(false)
  const [notesError, setNotesError] = useState<Message | null>(null)
  const [noteKind, setNoteKind] = useState<MemoryKind>('lesson')
  const [noteText, setNoteText] = useState('')
  const [noteBusy, setNoteBusy] = useState(false)
  const [notesReloadSeq, setNotesReloadSeq] = useState(0)

  const [pinned, setPinned] = useState(false)
  const [busyAction, setBusyAction] = useState<'export' | 'pin' | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)
  const studyContainerRef = useRef<HTMLDivElement>(null)
  const glossarySearchRef = useRef<HTMLInputElement>(null)
  const pendingGlossaryFocusRef = useRef(false)
  const onDataLoadedRef = useRef(onDataLoaded)
  onDataLoadedRef.current = onDataLoaded

  useEffect(() => {
    if (injectedData !== undefined) {
      setFetchedData(injectedData)
      setLoading(false)
      setError(null)
      if (injectedData) onDataLoadedRef.current?.(injectedData)
      return
    }
    void revision
    void reloadSeq
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StudyBridge | undefined) : undefined
    const loader = loadStudy ?? bridge?.study?.get
    if (!loader) {
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    void loader(projectId, locale)
      .then((res) => {
        if (!alive) return
        setFetchedData(res)
        setStatusOverrides({})
        setScoreOverrides({})
        setServerUnderstoodPct(null)
        setLoading(false)
        onDataLoadedRef.current?.(res)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setError(errorMsg(err))
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, revision, reloadSeq, locale, injectedData, loadStudy])

  useEffect(() => {
    if (injectedStoryData !== undefined) {
      setFetchedStoryData(injectedStoryData)
      setStoryNotice(null)
      return
    }
    void revision
    void reloadSeq
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StudyBridge | undefined) : undefined
    const bridgeStory = bridge?.graphPages?.story ?? bridge?.graph?.archStory ?? bridge?.arch?.story
    const storyLoader = loadStory ?? bridgeStory
    if (!storyLoader) {
      setFetchedStoryData(null)
      setStoryNotice(null)
      return
    }
    let alive = true
    setStoryNotice(null)
    void storyLoader(projectId, { lang: locale })
      .then((res) => {
        if (!alive) return
        if (res && Array.isArray(res.scenes) && res.scenes.length > 0) {
          setFetchedStoryData(res)
          setStoryNotice(null)
        } else {
          setFetchedStoryData(null)
        }
      })
      .catch((err: unknown) => {
        if (!alive) return
        setFetchedStoryData(null)
        setStoryNotice(msg('Không tải được cảnh Story từ engine ({error}) — đang hiển thị bản 0-LLM nội bộ.', { error: errorMsg(err) }))
      })
    return () => {
      alive = false
    }
  }, [projectId, revision, reloadSeq, locale, injectedStoryData, loadStory])

  const rawStudyData = (injectedData !== undefined ? injectedData : fetchedData) as StudyPlanWithChallenges | null
  const challenges = useMemo(() => {
    const list = rawStudyData?.challenges
    return Array.isArray(list) ? list : []
  }, [rawStudyData])
  const filteredChallenges = useMemo(
    () => (challengeFilter === 'ALL' ? challenges : challenges.filter((c) => c.evidence_kind === challengeFilter)),
    [challenges, challengeFilter]
  )
  const activeChallenge = useMemo(
    () => filteredChallenges.find((c) => c.id === selectedChallengeId) ?? filteredChallenges[0] ?? null,
    [filteredChallenges, selectedChallengeId]
  )
  const effectiveSourceRevision = currentSourceRevision ?? rawStudyData?.source_revision ?? null
  const rawLessons = useMemo(() => {
    const list = rawStudyData?.feature_lessons ?? rawStudyData?.lessons
    return Array.isArray(list) ? list : []
  }, [rawStudyData])

  const featureLessonGroups = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string
        title: string
        rationale?: string | null
        byGoal: Partial<Record<LessonGoal, FeatureLesson>>
        firstLesson: FeatureLesson
      }
    >()
    for (const lesson of rawLessons) {
      const key = lesson.feature_id || lesson.id
      const existing = map.get(key)
      const g = normalizeLessonGoal(lesson.goal)
      if (!existing) {
        const byGoal: Partial<Record<LessonGoal, FeatureLesson>> = {}
        if (lesson.by_goal) {
          for (const goalKey of ['learn', 'debug', 'modify'] as const) {
            const goalSteps = lesson.by_goal[goalKey]
            if (Array.isArray(goalSteps) && goalSteps.length > 0) {
              byGoal[goalKey] = { ...lesson, goal: goalKey, steps: goalSteps }
            }
          }
        }
        if (Array.isArray(lesson.steps) && lesson.steps.length > 0 && !byGoal[g]) {
          byGoal[g] = lesson
        }
        map.set(key, {
          key,
          title: lesson.title,
          rationale: lesson.rationale ?? lesson.description ?? null,
          byGoal,
          firstLesson: lesson
        })
      } else {
        if (lesson.by_goal) {
          for (const goalKey of ['learn', 'debug', 'modify'] as const) {
            const goalSteps = lesson.by_goal[goalKey]
            if (Array.isArray(goalSteps) && goalSteps.length > 0) {
              existing.byGoal[goalKey] = { ...lesson, goal: goalKey, steps: goalSteps }
            }
          }
        }
        if (Array.isArray(lesson.steps) && lesson.steps.length > 0) {
          existing.byGoal[g] = lesson
        }
      }
    }
    return [...map.values()]
  }, [rawLessons])

  const activeFeatureGroup = useMemo(() => {
    if (featureLessonGroups.length === 0) return null
    if (selectedFeatureKey) {
      const hit = featureLessonGroups.find((g) => g.key === selectedFeatureKey)
      if (hit) return hit
    }
    return featureLessonGroups[0]
  }, [featureLessonGroups, selectedFeatureKey])

  const effectiveLessonGoal = useMemo<LessonGoal>(() => {
    if (!activeFeatureGroup) return lessonGoal
    if (activeFeatureGroup.byGoal[lessonGoal]?.steps?.length) return lessonGoal
    const fallbackGoal = (['learn', 'debug', 'modify'] as const).find((g) =>
      Boolean(activeFeatureGroup.byGoal[g]?.steps?.length)
    )
    return fallbackGoal ?? lessonGoal
  }, [activeFeatureGroup, lessonGoal])

  const activeLessonForGoal = useMemo(() => {
    if (!activeFeatureGroup) return null
    return activeFeatureGroup.byGoal[effectiveLessonGoal] ?? activeFeatureGroup.firstLesson
  }, [activeFeatureGroup, effectiveLessonGoal])

  const activeLessonSteps = useMemo(() => {
    const rawSteps = activeLessonForGoal?.steps ?? []
    return rawSteps.filter((s) => Boolean(s.file))
  }, [activeLessonForGoal])

  const safeLessonStepIndex =
    activeLessonSteps.length > 0 ? Math.min(lessonStepIndex, activeLessonSteps.length - 1) : 0
  const activeLessonStep = activeLessonSteps[safeLessonStepIndex] ?? null

  const handleSelectFeatureLesson = useCallback(
    (featureKey: string) => {
      updateNav((cur) => ({
        ...cur,
        selectedFeatureKey: featureKey,
        lessonStepIndex: 0
      }))
      setLessonRestoredNotice(null)
    },
    [updateNav]
  )

  const handleSelectLessonGoal = useCallback(
    (nextGoal: LessonGoal) => {
      // Reset step index safely on goal switch so old numeric index is never applied to a different goal's list.
      updateNav((cur) => ({
        ...cur,
        lessonGoal: nextGoal,
        lessonStepIndex: 0
      }))
      setLessonRestoredNotice(null)
    },
    [updateNav]
  )

  const handleOpenLessonCode = useCallback(
    (step: FeatureLessonStep, stepIdx: number) => {
      if (!activeFeatureGroup) return
      const start = Math.max(1, step.line_start || 1)
      const end = Math.max(start, step.line_end || start)
      const anchorLabel = formatReturnAnchor(step.return_anchor, step, stepIdx)
      updateNav((cur) => ({
        ...cur,
        subView: 'lessons',
        selectedFeatureKey: activeFeatureGroup.key,
        lessonGoal: effectiveLessonGoal,
        lessonStepIndex: stepIdx,
        lessonReturnState: {
          featureKey: activeFeatureGroup.key,
          goal: effectiveLessonGoal,
          stepIndex: stepIdx,
          anchorLabel,
          file: step.file,
          lineStart: start,
          lineEnd: end,
          nodeId: step.node_id ?? null
        }
      }))
      setLessonRestoredNotice(null)
      onOpenCode(step.file, start, end)
    },
    [activeFeatureGroup, effectiveLessonGoal, onOpenCode, updateNav]
  )

  const handleReturnToLessonStep = useCallback(() => {
    if (!lessonReturnState) return
    const targetReturn = lessonReturnState
    updateNav((cur) => ({
      ...cur,
      subView: 'lessons',
      selectedFeatureKey: targetReturn.featureKey,
      lessonGoal: targetReturn.goal,
      lessonStepIndex: targetReturn.stepIndex,
      lessonReturnState: null
    }))
    setLessonRestoredNotice(
      msg('Đã quay lại đúng bước {n}: {anchor}', {
        n: targetReturn.stepIndex + 1,
        anchor: targetReturn.anchorLabel
      })
    )
  }, [lessonReturnState, updateNav])

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const activeProjectIdRef = useRef(projectId)
  activeProjectIdRef.current = projectId
  const prevProjectIdRef = useRef(projectId)
  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return
    prevProjectIdRef.current = projectId
    setSelectedAnswers({})
    setStatusOverrides({})
    setScoreOverrides({})
    setServerUnderstoodPct(null)
    setSelectedChallengeId(null)
    setChallengeHintLevels({})
    setChallengePickedNodeIds({})
    setChallengeResults({})
    setChallengeRevealed({})
    setInvSelectedId(null)
    setInvDraft(emptyInvestigationDraft())
    setInvConflictError(null)
    setInvLatestServer(null)
    setInvValidationError(null)
    setStoryTabActive(false)
    updateNav({
      subView: initialSubView ?? 'stages',
      selectedStageId: null,
      selectedFeatureKey: null,
      lessonGoal: 'learn',
      lessonStepIndex: 0,
      lessonReturnState: null
    })
    setLessonRestoredNotice(null)
  }, [projectId, initialSubView, updateNav])

  const prevRefreshKeyRef = useRef(investigationRefreshKey)
  const prevInvProjectRef = useRef<string | null>(null)
  const prevInvActiveRef = useRef(false)
  const prevInvReloadSeqRef = useRef(invReloadSeq)
  const isInvestigationActive = subView === 'investigation'

  useEffect(() => {
    if (injectedInvestigations !== undefined) {
      const next = injectedInvestigations ?? []
      setInvestigationsList(next)
      setInvLoading(false)
      setInvLoadError(null)
      if (next.length > 0) {
        setInvSelectedId((cur) => (cur && next.some((item) => item.id === cur) ? cur : next[0].id))
      }
      return
    }
    const refreshTriggered = investigationRefreshKey !== prevRefreshKeyRef.current
    prevRefreshKeyRef.current = investigationRefreshKey
    const projectChanged = prevInvProjectRef.current !== projectId
    prevInvProjectRef.current = projectId
    const enteredInvestigation = isInvestigationActive && !prevInvActiveRef.current
    prevInvActiveRef.current = isInvestigationActive
    const reloadTriggered = invReloadSeq !== prevInvReloadSeqRef.current
    prevInvReloadSeqRef.current = invReloadSeq
    if (!projectChanged && !refreshTriggered && !enteredInvestigation && !reloadTriggered) {
      return
    }
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StudyBridge | undefined) : undefined
    const loader = onLoadInvestigations ?? bridge?.study?.listInvestigations
    if (!loader) {
      setInvLoading(false)
      return
    }
    let alive = true
    setInvLoading(true)
    setInvLoadError(null)
    void loader(projectId)
      .then((items) => {
        if (!alive) return
        setInvestigationsList(items)
        setInvLoading(false)
        if (items.length > 0) {
          if (refreshTriggered) {
            setInvSelectedId(items[0].id)
            setInvDraft(draftFromInvestigation(items[0]))
            setInvConflictError(null)
            setInvLatestServer(null)
            setInvValidationError(null)
          } else {
            setInvSelectedId((cur) => (cur && items.some((item) => item.id === cur) ? cur : items[0].id))
            setInvDraft((cur) => (cur.id || cur.title || cur.newContent ? cur : draftFromInvestigation(items[0])))
          }
        }
      })
      .catch((err: unknown) => {
        if (!alive) return
        setInvLoadError(errorMsg(err))
        setInvLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, injectedInvestigations, onLoadInvestigations, invReloadSeq, isInvestigationActive, investigationRefreshKey])

  const stages: StudyStage[] = useMemo(() => {
    if (!rawStudyData) return []
    return [...rawStudyData.stages]
      .sort((a, b) => a.order - b.order)
      .map((stage) => ({
        ...stage,
        status: statusOverrides[stage.id] ?? stage.status,
        quiz_score: scoreOverrides[stage.id] ?? stage.quiz_score ?? null
      }))
  }, [rawStudyData, statusOverrides, scoreOverrides])

  const understoodPct = useMemo(() => {
    if (Object.keys(statusOverrides).length === 0 && serverUnderstoodPct === null && rawStudyData) {
      return Math.min(100, Math.max(0, Math.round(rawStudyData.understood_pct)))
    }
    if (serverUnderstoodPct !== null) {
      return Math.min(100, Math.max(0, Math.round(serverUnderstoodPct)))
    }
    return computeUnderstoodPct(stages)
  }, [stages, statusOverrides, serverUnderstoodPct, rawStudyData])

  const activeStage = useMemo(() => {
    if (stages.length === 0) return null
    if (selectedStageId) {
      const hit = stages.find((s) => s.id === selectedStageId)
      if (hit) return hit
    }
    return stages.find((s) => s.status !== 'da_hieu') ?? stages[0]
  }, [stages, selectedStageId])

  const noteNodeCandidates = useMemo(() => {
    if (!activeStage) return []
    const refs = activeStage.focus_nodes ?? []
    const out: { id: string; label: string }[] = []
    const seen = new Set<string>()
    for (const ref of refs) {
      const nodeId = realGraphNodeId(ref)
      if (!nodeId || seen.has(nodeId)) continue
      seen.add(nodeId)
      out.push({ id: nodeId, label: ref.label })
    }
    return out
  }, [activeStage])

  const effectiveNoteNodeId = useMemo(() => {
    if (selectedNoteNodeId && noteNodeCandidates.some((c) => c.id === selectedNoteNodeId)) {
      return selectedNoteNodeId
    }
    return noteNodeCandidates[0]?.id ?? null
  }, [selectedNoteNodeId, noteNodeCandidates])

  useEffect(() => {
    void notesReloadSeq
    if (!activeStage) {
      setNotesData(null)
      setNotesError(null)
      return
    }
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StudyBridge | undefined) : undefined
    const bridgeRecall = bridge?.memory?.recall
    const recallFn =
      loadNotes ??
      (bridgeRecall
        ? (pid: string, nid?: string) =>
            bridgeRecall(pid, nid ? { node: nid } : { limit: 20 })
        : undefined)
    if (!recallFn) {
      setNotesData({ memories: [] })
      setNotesError(null)
      return
    }
    let alive = true
    setNotesLoading(true)
    setNotesError(null)
    void recallFn(projectId, effectiveNoteNodeId ?? undefined)
      .then((res) => {
        if (!alive) return
        setNotesData(res)
        setNotesError(null)
        setNotesLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setNotesData({ memories: [] })
        setNotesError(errorMsg(err))
        setNotesLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, activeStage, effectiveNoteNodeId, notesReloadSeq, loadNotes])

  const statusOverridesRef = useRef(statusOverrides)
  statusOverridesRef.current = statusOverrides
  const scoreOverridesRef = useRef(scoreOverrides)
  scoreOverridesRef.current = scoreOverrides

  const persistStageProgress = useCallback(
    async (stageId: string, nextStatus: StudyStageStatus, nextScore?: number | null) => {
      const hadPrevStatus = Object.hasOwn(statusOverridesRef.current, stageId)
      const prevStatusOverride = statusOverridesRef.current[stageId]
      const hadPrevScore = Object.hasOwn(scoreOverridesRef.current, stageId)
      const prevScoreOverride = scoreOverridesRef.current[stageId]

      setStatusOverrides((prev) => ({ ...prev, [stageId]: nextStatus }))
      if (typeof nextScore === 'number') {
        setScoreOverrides((prev) => ({ ...prev, [stageId]: nextScore }))
      }

      const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StudyBridge | undefined) : undefined
      const updater = onUpdateProgress ?? bridge?.study?.updateProgress
      if (!updater) {
        setServerUnderstoodPct(null)
        return
      }
      const expectedProjectId = projectId
      try {
        const res = await updater(expectedProjectId, {
          stage_id: stageId,
          status: nextStatus,
          ...(typeof nextScore === 'number' ? { quiz_score: nextScore } : {})
        })
        if (!mountedRef.current || activeProjectIdRef.current !== expectedProjectId) return
        if (res && typeof res === 'object' && 'understood_pct' in res && typeof res.understood_pct === 'number') {
          setServerUnderstoodPct(res.understood_pct)
        }
      } catch (err: unknown) {
        if (!mountedRef.current || activeProjectIdRef.current !== expectedProjectId) return
        setStatusOverrides((prev) => {
          if (hadPrevStatus && prevStatusOverride !== undefined) return { ...prev, [stageId]: prevStatusOverride }
          const next = { ...prev }
          delete next[stageId]
          return next
        })
        if (typeof nextScore === 'number') {
          setScoreOverrides((prev) => {
            if (hadPrevScore && prevScoreOverride !== undefined) return { ...prev, [stageId]: prevScoreOverride }
            const next = { ...prev }
            delete next[stageId]
            return next
          })
        }
        setNotice(msg('Không lưu được tiến độ học: {error}', { error: errorMsg(err) }))
      }
    },
    [onUpdateProgress, projectId]
  )

  const handleSelectQuizChoice = useCallback(
    (question: StudyQuizQuestion, choiceIndex: number, stage: StudyStage) => {
      const nextMap = { ...selectedAnswers, [question.id]: choiceIndex }
      setSelectedAnswers(nextMap)

      const allAnswered = stage.quizzes.every((q) => nextMap[q.id] !== undefined)
      if (allAnswered && stage.quizzes.length > 0) {
        const correct = stage.quizzes.filter((q) => nextMap[q.id] === q.correct_index).length
        const score = Math.round((correct / stage.quizzes.length) * 100)
        const nextStatus: StudyStageStatus =
          stage.status === 'chua_hoc' ? 'dang_hoc' : stage.status
        void persistStageProgress(stage.id, nextStatus, score)
      }
    },
    [persistStageProgress, selectedAnswers]
  )

  const handleAddNoteSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault()
      const clean = noteText.trim()
      if (!clean) return
      const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StudyBridge | undefined) : undefined
      const adder = addNote ?? bridge?.memory?.add
      if (!adder) {
        setNotice(msg('Chức năng lưu ghi nhớ chưa sẵn sàng.'))
        return
      }
      setNoteBusy(true)
      setNotice(null)
      try {
        const nodeIds = effectiveNoteNodeId ? [effectiveNoteNodeId] : []
        const result = await adder(projectId, noteKind, clean, nodeIds)
        if (result.created) {
          setNotice(msg('Đã lưu ghi nhớ vào ký ức đồ thị (ky_uc).'))
        } else {
          setNotice(msg('Đã có ghi nhớ này.'))
        }
        setNoteText('')
        setNotesReloadSeq((n) => n + 1)
      } catch (err: unknown) {
        setNotice(msg('Không lưu được ghi nhớ: {error}', { error: errorMsg(err) }))
      } finally {
        setNoteBusy(false)
      }
    },
    [addNote, effectiveNoteNodeId, noteKind, noteText, projectId]
  )

  const glossaryKinds = useMemo(() => {
    if (!rawStudyData) return []
    const set = new Set<string>()
    for (const entry of rawStudyData.glossary) set.add(entry.kind)
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [rawStudyData])

  const filteredGlossary = useMemo(() => {
    if (!rawStudyData) return []
    const needle = glossaryQuery.trim().toLowerCase()
    return rawStudyData.glossary.filter((entry: StudyGlossaryEntry) => {
      if (glossaryKind !== 'ALL' && entry.kind !== glossaryKind) return false
      if (!needle) return true
      const hay = [entry.term, entry.kind, entry.summary, entry.file ?? '']
      return hay.some((s) => s.toLowerCase().includes(needle))
    })
  }, [rawStudyData, glossaryKind, glossaryQuery])

  const doneStagesCount = useMemo(
    () => stages.filter((s) => s.status === 'da_hieu').length,
    [stages]
  )

  const summaryData: ViewSummaryData | undefined = useMemo(() => {
    if (!rawStudyData) return undefined
    const totalQuizzes = stages.reduce((acc, s) => acc + s.quizzes.length, 0)
    return {
      title: tr('Học dự án'),
      description: tr(
        'Lộ trình {stages} chặng ({done} chặng đã hiểu, {pct}%), {quizzes} câu hỏi kiểm tra và {glossary} mục thuật ngữ.',
        {
          stages: formatNumber(stages.length),
          done: formatNumber(doneStagesCount),
          pct: formatNumber(understoodPct),
          quizzes: formatNumber(totalQuizzes),
          glossary: formatNumber(rawStudyData.glossary.length)
        }
      ),
      confidence: rawStudyData.confidence ?? 'EXTRACTED',
      metrics: [
        {
          id: 'study_understood',
          label: tr('Tiến độ hiểu'),
          value: `${understoodPct}%`,
          tone: understoodPct >= 80 ? 'green' : understoodPct > 0 ? 'blue' : 'neutral'
        },
        {
          id: 'study_stages',
          label: tr('Chặng hoàn thành'),
          value: `${doneStagesCount}/${stages.length}`,
          tone: 'teal'
        },
        { id: 'study_quizzes', label: tr('Câu hỏi Quiz'), value: formatNumber(totalQuizzes), tone: 'violet' },
        { id: 'study_glossary', label: tr('Thuật ngữ'), value: formatNumber(rawStudyData.glossary.length), tone: 'amber' }
      ]
    }
  }, [doneStagesCount, rawStudyData, stages, understoodPct])

  const evidenceItems: ViewEvidenceItem[] = useMemo(() => {
    if (!rawStudyData) return []
    const items: ViewEvidenceItem[] = [...(rawStudyData.evidence ?? [])]
    const seen = new Set(items.map((item) => `${item.file}:${item.line}`))
    for (const stage of stages) {
      for (const ref of stage.focus_nodes ?? []) {
        if (!ref.file) continue
        const line = ref.line ?? 1
        const key = `${ref.file}:${line}`
        if (seen.has(key)) continue
        seen.add(key)
        items.push({
          id: `study:${stage.id}:${ref.label}`,
          file: ref.file,
          line,
          label: `${stage.title} · ${ref.label}`,
          snippet: ref.summary ?? undefined,
          confidence: 'EXTRACTED'
        })
      }
    }
    return items
  }, [rawStudyData, stages])

  const handleExport = useCallback(
    async (format: ViewExportFormat) => {
      if (!rawStudyData) return
      setBusyAction('export')
      setNotice(null)
      try {
        const snapshot: StudyPlanData = {
          ...rawStudyData,
          understood_pct: understoodPct,
          stages
        }
        if (onExport) {
          await onExport(format, snapshot)
          setNotice(msg('Đã xuất lộ trình học ({format}).', { format: format.toUpperCase() }))
          return
        }
        const safeName = (projectName || 'nexgraph-study').replace(/[^a-zA-Z0-9_-]+/g, '-')
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StudyBridge | undefined) : undefined
        if (format === 'markdown') {
          triggerDownload(`${safeName}-study.md`, buildStudyMarkdown(snapshot), 'text/markdown;charset=utf-8')
          setNotice(msg('Đã xuất lộ trình học Markdown (.md).'))
        } else if (format === 'csv') {
          triggerDownload(`${safeName}-study.csv`, buildStudyCsv(snapshot), 'text/csv;charset=utf-8')
          setNotice(msg('Đã xuất lộ trình học & thuật ngữ CSV (.csv).'))
        } else if (format === 'svg') {
          triggerDownload(`${safeName}-study.svg`, buildStudySvg(snapshot), 'image/svg+xml;charset=utf-8')
          setNotice(msg('Đã xuất SVG lộ trình học.'))
        } else if (format === 'png') {
          const saved = await bridge?.exporter?.png?.(projectId, undefined, { mode: 'study', hiRes: true })
          if (saved) setNotice(msg('Đã lưu ảnh: {path}', { path: saved }))
        }
      } catch (err: unknown) {
        setNotice(errorMsg(err))
      } finally {
        setBusyAction(null)
      }
    },
    [onExport, projectId, projectName, rawStudyData, stages, understoodPct]
  )

  const handlePin = useCallback(async () => {
    if (!rawStudyData) return
    setBusyAction('pin')
    setNotice(null)
    try {
      const payload: CreatePinnedReportInput = {
        view_id: 'study',
        title: `${tr('Học dự án')}: ${tr('Đã hiểu {pct}%', { pct: understoodPct })}`,
        kind: 'summary',
        data: {
          understood_pct: understoodPct,
          stages_done: doneStagesCount,
          stages_total: stages.length,
          glossary_count: rawStudyData.glossary.length,
          stages: stages.map((s) => ({
            id: s.id,
            title: s.title,
            status: s.status,
            quiz_score: s.quiz_score ?? null
          }))
        }
      }
      if (onPinReport) {
        await onPinReport(payload)
      } else {
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StudyBridge | undefined) : undefined
        await bridge?.report?.pin?.(projectId, payload)
      }
      setPinned(true)
      setNotice(msg('Đã ghim tiến độ học dự án vào Báo cáo.'))
    } catch (err: unknown) {
      setNotice(errorMsg(err))
    } finally {
      setBusyAction(null)
    }
  }, [doneStagesCount, onPinReport, projectId, rawStudyData, stages, understoodPct])

  const handleAskOpenQuestion = useCallback(() => {
    if (!onAskNex) return
    const focusLabels = (activeStage?.focus_nodes ?? []).slice(0, 5).map((n) => n.label)
    onAskNex({
      viewId: 'study',
      title: activeStage ? `${tr('Học dự án')} — ${activeStage.title}` : tr('Học dự án'),
      summary: tr(
        'Hãy đặt thêm 2–3 câu hỏi mở kiểm tra hiểu biết kiến trúc cho chặng "{stage}" (tiến độ hiện tại: {pct}%). Các nút trọng tâm: {nodes}.',
        {
          stage: activeStage?.title ?? tr('Tổng quan'),
          pct: understoodPct,
          nodes: focusLabels.join(', ') || projectName || projectId
        }
      ),
      filters: {
        mode: 'ask',
        stageId: activeStage?.id ?? '',
        understoodPct
      },
      entityIds: (activeStage?.focus_nodes ?? [])
        .map(realGraphNodeId)
        .filter((id): id is string => id !== null)
        .slice(0, 12)
    })
  }, [activeStage, onAskNex, projectId, projectName, understoodPct])

  const handleCrossLink = useCallback(
    (target: CrossLinkTarget, entity?: CrossLinkEntity) => {
      if (onCrossLink) onCrossLink(target, entity)
      else onOpenTab?.(target)
    },
    [onCrossLink, onOpenTab]
  )

  const handleAskChallengeHint = useCallback(
    (ch: BehaviorChallenge, hintLevel: number) => {
      if (!onAskNex) return
      // Tuyệt đối không đưa answer_label hay tên symbol đáp án vào prompt hỏi Nex
      onAskNex({
        viewId: 'study',
        title: ch.title,
        summary: tr('Đưa gợi ý mức {level} cho thử thách săn hành vi ({kind}): {prompt}. Chưa tiết lộ tên đáp án.', {
          level: hintLevel,
          kind: ch.evidence_kind,
          prompt: ch.prompt
        }),
        filters: {
          mode: 'ask',
          intent: 'study',
          challengeId: ch.id,
          evidenceKind: ch.evidence_kind,
          hintLevel
        },
        entityIds: []
      })
    },
    [onAskNex]
  )

  const isChallengeSuspended = useCallback(
    (ch: BehaviorChallenge): boolean => {
      if (ch.grading_suspended || ch.has_sufficient_evidence === false) return true
      if (ch.source_revision && effectiveSourceRevision && ch.source_revision !== effectiveSourceRevision) {
        return true
      }
      return false
    },
    [effectiveSourceRevision]
  )

  const handleSubmitChallenge = useCallback(
    async (ch: BehaviorChallenge) => {
      const picked = challengePickedNodeIds[ch.id]
      if (!picked) return
      if (isChallengeSuspended(ch)) {
        setChallengeResults((prev) => ({
          ...prev,
          [ch.id]: { status: 'suspended', correct: null, reason: 'source_revision_changed' }
        }))
        return
      }
      const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StudyBridge | undefined) : undefined
      const bridgeGrader = bridge?.study?.gradeChallenge
      const grader = onGradeChallenge
        ? (challengeId: string, submittedNodeId: string, opts?: { currentRevision?: string; lang?: 'vi' | 'en' }) =>
            onGradeChallenge(challengeId, submittedNodeId, opts)
        : bridgeGrader
          ? (challengeId: string, submittedNodeId: string, opts?: { currentRevision?: string; lang?: 'vi' | 'en' }) =>
              bridgeGrader(projectId, challengeId, submittedNodeId, opts)
          : undefined
      if (grader) {
        const expectedPid = projectId
        try {
          const gradeOpts = {
            ...(effectiveSourceRevision ? { currentRevision: effectiveSourceRevision } : {}),
            lang: locale
          }
          const res = await grader(ch.id, picked, gradeOpts)
          if (!mountedRef.current || activeProjectIdRef.current !== expectedPid) return
          if (!res.graded) {
            setChallengeResults((prev) => ({
              ...prev,
              [ch.id]: { status: 'suspended', correct: null, reason: res.reason ?? 'source_revision_changed' }
            }))
            return
          }
          setChallengeResults((prev) => ({
            ...prev,
            [ch.id]: { status: 'graded', correct: Boolean(res.correct), reason: null }
          }))
          setChallengeRevealed((prev) => ({ ...prev, [ch.id]: true }))
        } catch (err: unknown) {
          if (!mountedRef.current || activeProjectIdRef.current !== expectedPid) return
          setNotice(errorMsg(err))
        }
        return
      }
      setChallengeResults((prev) => ({
        ...prev,
        [ch.id]: { status: 'graded', correct: picked === ch.answer_node_id, reason: null }
      }))
      setChallengeRevealed((prev) => ({ ...prev, [ch.id]: true }))
    },
    [challengePickedNodeIds, effectiveSourceRevision, isChallengeSuspended, locale, onGradeChallenge, projectId]
  )

  const handleSelectInvestigation = useCallback((item: StudyInvestigationItem) => {
    setInvSelectedId(item.id)
    setInvDraft(draftFromInvestigation(item))
    setInvConflictError(null)
    setInvLatestServer(null)
    setInvValidationError(null)
  }, [])

  const handleStartNewInvestigation = useCallback((templateId?: string) => {
    const tpl = templateId ? INVESTIGATION_TEMPLATES.find((t) => t.id === templateId) : undefined
    setInvSelectedId(null)
    setInvConflictError(null)
    setInvLatestServer(null)
    setInvValidationError(null)
    if (tpl) {
      setInvDraft({
        title: tpl.title,
        status: 'open',
        hypothesis: tpl.hypothesis,
        oldContent: tpl.hypothesis,
        newContent: tpl.hypothesis,
        questions: [{ id: `q-${Date.now().toString(36)}`, text: tpl.question, open: true }],
        evidence: [],
        revisions: []
      })
    } else {
      setInvDraft(emptyInvestigationDraft())
    }
  }, [])

  const handleAddInvestigationQuestion = useCallback(() => {
    const clean = invQuestionText.trim()
    if (!clean) return
    setInvDraft((cur) => ({
      ...cur,
      questions: [...cur.questions, { id: `q-${Date.now().toString(36)}-${cur.questions.length + 1}`, text: clean, open: true }]
    }))
    setInvQuestionText('')
    setInvValidationError(null)
  }, [invQuestionText])

  const handleToggleInvestigationQuestion = useCallback((qid: string) => {
    setInvDraft((cur) => ({
      ...cur,
      questions: cur.questions.map((q) => (q.id === qid ? { ...q, open: !q.open } : q))
    }))
    setInvValidationError(null)
  }, [])

  const handleRemoveInvestigationQuestion = useCallback((qid: string) => {
    setInvDraft((cur) => ({
      ...cur,
      questions: cur.questions.filter((q) => q.id !== qid)
    }))
    setInvValidationError(null)
  }, [])

  const handleRemoveInvestigationEvidence = useCallback((evidenceId: string) => {
    setInvDraft((cur) => ({
      ...cur,
      evidence: cur.evidence.filter((ev) => ev.id !== evidenceId)
    }))
    setInvValidationError(null)
  }, [])

  const handleAddInvestigationEvidence = useCallback(() => {
    const cleanLabel = invEvidenceLabel.trim()
    if (!cleanLabel) return
    const parsedLine = invEvidenceLine.trim() ? Number(invEvidenceLine.trim()) : null
    const validLine = parsedLine !== null && Number.isSafeInteger(parsedLine) && parsedLine >= 1 ? parsedLine : null
    const newItem: InvestigationEvidenceItem = {
      id: `ev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      role: invEvidenceRole,
      label: cleanLabel,
      file: invEvidenceFile.trim() || null,
      line: validLine,
      note: invEvidenceNote.trim() || null
    }
    setInvDraft((cur) => ({
      ...cur,
      evidence: [...cur.evidence, newItem]
    }))
    setInvEvidenceLabel('')
    setInvEvidenceFile('')
    setInvEvidenceLine('')
    setInvEvidenceNote('')
    setInvValidationError(null)
  }, [invEvidenceFile, invEvidenceLabel, invEvidenceLine, invEvidenceNote, invEvidenceRole])

  const handleSaveInvestigationSubmit = useCallback(async () => {
    const cleanTitle = invDraft.title.trim()
    if (!cleanTitle) {
      setInvValidationError(msg('Vui lòng nhập tiêu đề điều tra.'))
      return
    }
    if (invDraft.status === 'verified' || invDraft.status === 'closed') {
      if (invDraft.questions.some((q) => q.open)) {
        setInvValidationError(msg('Còn câu hỏi mở — chưa thể đóng hoặc đánh dấu đã xác minh.'))
        return
      }
      if (invDraft.evidence.some((e) => e.role === 'contradicting')) {
        setInvValidationError(msg('Còn bằng chứng phản chứng — chưa thể đóng hoặc đánh dấu đã xác minh.'))
        return
      }
      if (!invDraft.evidence.some((e) => e.role === 'supporting')) {
        setInvValidationError(msg('Thiếu bằng chứng ủng hộ — chưa thể đóng hoặc đánh dấu đã xác minh.'))
        return
      }
    }
    setInvValidationError(null)
    setInvConflictError(null)
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StudyBridge | undefined) : undefined
    const saver = onSaveInvestigation ?? bridge?.study?.saveInvestigation
    const payload: SaveStudyInvestigationInput = {
      ...(invDraft.id ? { id: invDraft.id } : {}),
      title: cleanTitle,
      status: invDraft.status,
      ...(invDraft.expectedVersion !== undefined ? { expected_version: invDraft.expectedVersion } : {}),
      hypothesis: invDraft.hypothesis,
      questions: invDraft.questions,
      evidence: invDraft.evidence,
      old_content: invDraft.oldContent,
      new_content: invDraft.newContent
    }
    if (!saver) {
      const now = Date.now()
      const nextVersion = (invDraft.expectedVersion ?? 0) + 1
      const id = invDraft.id ?? `inv-${now.toString(36)}`
      const saved: StudyInvestigationItem = {
        id,
        project_id: projectId,
        title: cleanTitle,
        status: invDraft.status,
        version: nextVersion,
        updated_at: now,
        hypothesis: invDraft.hypothesis,
        questions: invDraft.questions,
        evidence: invDraft.evidence,
        old_content: invDraft.oldContent,
        new_content: invDraft.newContent,
        revisions: [
          ...invDraft.revisions,
          {
            version: nextVersion,
            oldContent: invDraft.oldContent,
            newContent: invDraft.newContent,
            updatedAt: now,
            actor: 'user'
          }
        ]
      }
      setInvestigationsList((cur) => [saved, ...cur.filter((item) => item.id !== id)])
      setInvSelectedId(id)
      setInvDraft(draftFromInvestigation(saved))
      setNotice(msg('Đã lưu sổ điều tra.'))
      return
    }
    setInvSaveBusy(true)
    const expectedPid = projectId
    try {
      const saved = await saver(expectedPid, payload)
      if (!mountedRef.current || activeProjectIdRef.current !== expectedPid) return
      setInvestigationsList((cur) => [saved, ...cur.filter((item) => item.id !== saved.id)])
      setInvSelectedId(saved.id)
      setInvDraft(draftFromInvestigation(saved))
      setInvLatestServer(null)
      setNotice(msg('Đã lưu sổ điều tra.'))
    } catch (err: unknown) {
      if (!mountedRef.current || activeProjectIdRef.current !== expectedPid) return
      if (isInvestigationConflictError(err)) {
        // H09: Giữ nguyên bản nháp trên UI khi gặp lỗi 409 xung đột version.
        setInvConflictError(
          msg('Xung đột phiên bản (409): Sổ điều tra đã thay đổi ở nơi khác. Bản nháp của bạn vẫn được giữ nguyên — hãy tải lại để so sánh trước khi lưu đè.')
        )
      } else {
        setNotice(errorMsg(err))
      }
    } finally {
      if (mountedRef.current) setInvSaveBusy(false)
    }
  }, [invDraft, onSaveInvestigation, projectId])

  const handleReloadLatestInvestigation = useCallback(async () => {
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StudyBridge | undefined) : undefined
    const loader = onLoadInvestigations ?? bridge?.study?.listInvestigations
    if (!loader) {
      setInvReloadSeq((n) => n + 1)
      return
    }
    try {
      const latestItems = await loader(projectId)
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return
      setInvestigationsList(latestItems)
      const matched = invDraft.id ? latestItems.find((item) => item.id === invDraft.id) : latestItems[0]
      if (matched) {
        setInvLatestServer(matched)
        setInvDraft((cur) => ({ ...cur, expectedVersion: matched.version }))
      }
    } catch (err: unknown) {
      setNotice(errorMsg(err))
    }
  }, [invDraft.id, onLoadInvestigations, projectId])

  const handleDeleteInvestigationItem = useCallback(
    async (investigationId: string) => {
      const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StudyBridge | undefined) : undefined
      const deleter = onDeleteInvestigation ?? bridge?.study?.deleteInvestigation
      try {
        if (deleter) await deleter(projectId, investigationId)
        setInvestigationsList((cur) => {
          const next = cur.filter((item) => item.id !== investigationId)
          if (invSelectedId === investigationId) {
            const fallback = next[0]
            setInvSelectedId(fallback?.id ?? null)
            setInvDraft(fallback ? draftFromInvestigation(fallback) : emptyInvestigationDraft())
          }
          return next
        })
        setInvConflictError(null)
        setInvLatestServer(null)
      } catch (err: unknown) {
        setNotice(errorMsg(err))
      }
    },
    [invSelectedId, onDeleteInvestigation, projectId]
  )

  const handleAskInvestigationNex = useCallback(() => {
    if (!onAskNex) return
    const openQuestions = invDraft.questions.filter((q) => q.open).map((q) => q.text)
    onAskNex({
      viewId: 'study',
      title: invDraft.title || tr('Sổ điều tra'),
      summary: tr(
        'Hỗ trợ điều tra câu hỏi mở (chế độ chỉ đọc): giả thuyết "{hypothesis}". Câu hỏi mở: {questions}',
        {
          hypothesis: invDraft.hypothesis || invDraft.title || projectName || projectId,
          questions: openQuestions.join('; ') || tr('Chưa rõ')
        }
      ),
      filters: {
        mode: 'ask',
        intent: 'investigation',
        investigationId: invDraft.id ?? ''
      },
      entityIds: []
    })
  }, [invDraft, onAskNex, projectId, projectName])

  const hasInvestigationContext = Boolean(
    injectedInvestigations !== undefined ||
      onLoadInvestigations ||
      onSaveInvestigation ||
      initialSubView === 'investigation' ||
      subView === 'investigation' ||
      investigationsList.length > 0
  )
  const effectiveStoryData = injectedStoryData !== undefined ? injectedStoryData : fetchedStoryData
  const hasStoryContext = Boolean(effectiveStoryData)

  const isEmpty =
    (!rawStudyData ||
      (stages.length === 0 && rawStudyData.glossary.length === 0 && featureLessonGroups.length === 0 && challenges.length === 0)) &&
    !hasInvestigationContext &&
    !hasStoryContext &&
    !storyTabActive

  const effectiveSubView: LocalStudySubView =
    subView === 'stages' && stages.length === 0 && featureLessonGroups.length > 0 && !initialSubView
      ? 'lessons'
      : subView === 'stages' && stages.length === 0 && featureLessonGroups.length === 0 && challenges.length > 0 && !initialSubView
        ? 'challenges'
        : subView
  const showStoryView = storyTabActive || (hasStoryContext && !rawStudyData?.stages.length && !rawStudyData?.glossary.length && !featureLessonGroups.length && !challenges.length && !hasInvestigationContext)

  type StudyTabKey = LocalStudySubView | 'story'
  const visibleStudyTabs = useMemo<StudyTabKey[]>(() => {
    const tabs: StudyTabKey[] = ['stages']
    if (featureLessonGroups.length > 0) tabs.push('lessons')
    if (challenges.length > 0) tabs.push('challenges')
    tabs.push('glossary', 'investigation', 'story')
    return tabs
  }, [featureLessonGroups.length, challenges.length])

  const activeTabKey: StudyTabKey = showStoryView ? 'story' : effectiveSubView

  const activateStudyTab = useCallback(
    (tab: StudyTabKey) => {
      if (tab === 'story') setStoryTabActive(true)
      else setSubView(tab)
    },
    [setSubView]
  )

  useEffect(() => {
    if (activeTabKey !== 'glossary' || !pendingGlossaryFocusRef.current) return
    pendingGlossaryFocusRef.current = false
    glossarySearchRef.current?.focus()
  }, [activeTabKey])

  const focusGlossarySearch = useCallback(() => {
    if (activeTabKey === 'glossary') {
      glossarySearchRef.current?.focus()
      return
    }
    pendingGlossaryFocusRef.current = true
    activateStudyTab('glossary')
  }, [activeTabKey, activateStudyTab])

  const studyLocalShortcuts = useMemo<LocalShortcutMeta[]>(() => {
    void locale
    return [
      { key: { win: 'alt+[', mac: 'ctrl+alt+[' }, title: tr('Bài học: Bước trước') },
      { key: { win: 'alt+]', mac: 'ctrl+alt+]' }, title: tr('Bài học: Bước sau') },
      { key: 'mod+enter', title: tr('Sổ điều tra: Lưu sổ điều tra') },
      { key: '1', title: tr('Quiz / Thử thách: Chọn đáp án 1–4') },
      { key: 'h', title: tr('Thử thách: Mở gợi ý tiếp theo') },
      { key: { win: 'home', mac: 'mod+arrowleft' }, title: tr('Câu chuyện: Về cảnh đầu tiên') },
      { key: { win: 'end', mac: 'mod+arrowright' }, title: tr('Câu chuyện: Tới cảnh cuối cùng') }
    ]
  }, [locale])

  useViewShortcuts(studyContainerRef, {
    enabled: !loading && !error && !isEmpty,
    scopeLabel: tr('Học dự án'),
    onLocalSearch: focusGlossarySearch,
    onSubtabPrev: () => {
      if (visibleStudyTabs.length <= 1) return
      const idx = visibleStudyTabs.indexOf(activeTabKey)
      const prevIdx = idx <= 0 ? visibleStudyTabs.length - 1 : idx - 1
      activateStudyTab(visibleStudyTabs[prevIdx])
    },
    onSubtabNext: () => {
      if (visibleStudyTabs.length <= 1) return
      const idx = visibleStudyTabs.indexOf(activeTabKey)
      const nextIdx = idx < 0 || idx >= visibleStudyTabs.length - 1 ? 0 : idx + 1
      activateStudyTab(visibleStudyTabs[nextIdx])
    },
    onSubtabIndex: (index) => {
      const target = visibleStudyTabs[index - 1]
      if (target) activateStudyTab(target)
    },
    onCustomKey: (stroke, event) => {
      if (activeTabKey === 'lessons' && activeLessonSteps.length > 0) {
        const prevStroke = resolvePlatformKey({ win: 'alt+[', mac: 'ctrl+alt+[' })
        const nextStroke = resolvePlatformKey({ win: 'alt+]', mac: 'ctrl+alt+]' })
        if (stroke === prevStroke) {
          setLessonStepIndex((i) => Math.max(0, i - 1))
          setLessonRestoredNotice(null)
          return true
        }
        if (stroke === nextStroke) {
          setLessonStepIndex((i) => Math.min(activeLessonSteps.length - 1, i + 1))
          setLessonRestoredNotice(null)
          return true
        }
      }
      if (activeTabKey === 'challenges' && activeChallenge) {
        if (stroke === '1' || stroke === '2' || stroke === '3' || stroke === '4') {
          const choice = activeChallenge.choices[Number(stroke) - 1]
          if (choice) {
            setChallengePickedNodeIds((prev) => ({ ...prev, [activeChallenge.id]: choice.node_id }))
            return true
          }
        }
        if (stroke === 'h') {
          setChallengeHintLevels((prev) => ({
            ...prev,
            [activeChallenge.id]: Math.min(3, (prev[activeChallenge.id] ?? 1) + 1)
          }))
          return true
        }
      }
      if (activeTabKey === 'stages' && activeStage && activeStage.quizzes.length > 0) {
        if (stroke === '1' || stroke === '2' || stroke === '3' || stroke === '4') {
          const choiceIdx = Number(stroke) - 1
          const targetEl = event.target instanceof Element ? event.target : null
          const focusedQuizId = targetEl?.closest<HTMLElement>('[data-quiz-id]')?.dataset.quizId
          const targetQuiz =
            (focusedQuizId ? activeStage.quizzes.find((q) => q.id === focusedQuizId) : undefined)
            ?? activeStage.quizzes.find((q) => selectedAnswers[q.id] === undefined)
            ?? activeStage.quizzes[0]
          if (targetQuiz && choiceIdx < targetQuiz.choices.length) {
            handleSelectQuizChoice(targetQuiz, choiceIdx, activeStage)
            return true
          }
        }
      }
      return false
    },
    localShortcuts: studyLocalShortcuts
  })

  const saveInvestigationRef = useRef(handleSaveInvestigationSubmit)
  saveInvestigationRef.current = handleSaveInvestigationSubmit

  useEffect(() => {
    if (loading || error || isEmpty || activeTabKey !== 'investigation') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (eventToStroke(event) !== 'mod+enter') return
      const targetEl = event.target instanceof Element ? event.target : null
      if (targetEl?.closest('[data-keymap-recorder]')) return
      const ctx = resolveKeyContext(event.target)
      if (ctx.dialogOpen || ctx.editorFocus || ctx.terminalFocus || ctx.agentFocus) return
      const container = studyContainerRef.current
      const inside = !!(container && targetEl && container.contains(targetEl))
      const onRoot = !targetEl || targetEl === document.body || targetEl === document.documentElement
      if (container && !inside && !onRoot) return
      if (!invSaveBusy) {
        event.preventDefault()
        event.stopPropagation()
        void saveInvestigationRef.current()
      }
    }
    window.addEventListener('keydown', onKeyDown, false)
    return () => window.removeEventListener('keydown', onKeyDown, false)
  }, [loading, error, isEmpty, activeTabKey, invSaveBusy])

  if (loading) {
    return (
      <ViewShell viewId="study" title={tr('Học dự án')}>
        <CanvasState kind="loading" message={tr('Đang dựng lộ trình học, quiz và bảng thuật ngữ…')} />
      </ViewShell>
    )
  }

  if (error) {
    return (
      <ViewShell viewId="study" title={tr('Học dự án')}>
        <CanvasState kind="error" message={msgText(error)} onRetry={() => setReloadSeq((n) => n + 1)} />
      </ViewShell>
    )
  }

  const toolbar = (
    <div className="study-toolbar">
      <div className="study-subtabs" role="tablist" aria-label={tr('Chế độ Học dự án')}>
        <button
          type="button"
          role="tab"
          aria-selected={!showStoryView && effectiveSubView === 'stages'}
          className="study-subtab"
          onClick={() => setSubView('stages')}
        >
          <span>{tr('Lộ trình & Quiz')}</span>
          <span className="study-subtab-count">{stages.length}</span>
        </button>
        {featureLessonGroups.length > 0 && (
          <button
            type="button"
            role="tab"
            aria-selected={!showStoryView && effectiveSubView === 'lessons'}
            className="study-subtab"
            onClick={() => setSubView('lessons')}
          >
            <span>{tr('Bài học chức năng')}</span>
            <span className="study-subtab-count">{featureLessonGroups.length}</span>
          </button>
        )}
        {challenges.length > 0 && (
          <button
            type="button"
            role="tab"
            aria-selected={!showStoryView && effectiveSubView === 'challenges'}
            className="study-subtab"
            onClick={() => setSubView('challenges')}
          >
            <span>{tr('Thử thách')}</span>
            <span className="study-subtab-count">{challenges.length}</span>
          </button>
        )}
        <button
          type="button"
          role="tab"
          aria-selected={!showStoryView && effectiveSubView === 'glossary'}
          className="study-subtab"
          onClick={() => setSubView('glossary')}
        >
          <span>{tr('Bảng thuật ngữ')}</span>
          <span className="study-subtab-count">{rawStudyData?.glossary.length ?? 0}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!showStoryView && effectiveSubView === 'investigation'}
          className="study-subtab"
          onClick={() => setSubView('investigation')}
        >
          <span>{tr('Điều tra')}</span>
          <span className="study-subtab-count">{investigationsList.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={showStoryView}
          className="study-subtab"
          onClick={() => setStoryTabActive(true)}
        >
          <span>{tr('Câu chuyện')}</span>
          <span className="study-subtab-count">{effectiveStoryData?.scenes.length ?? 3}</span>
        </button>
      </div>

      <div className="study-progress-inline">
        <span className="study-progress-text">{tr('Đã hiểu {pct}%', { pct: understoodPct })}</span>
        <div
          className="study-progress-track"
          role="progressbar"
          aria-label={tr('Tiến độ hiểu dự án')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={understoodPct}
        >
          <div className="study-progress-fill" style={{ width: `${understoodPct}%` }} />
        </div>
      </div>
    </div>
  )

  return (
    <div ref={studyContainerRef} style={{ display: 'contents' }}>
    <ViewShell
      viewId="study"
      title={tr('Học dự án')}
      summary={summaryData}
      toolbar={toolbar}
      filters={{ subView, stageId: activeStage?.id ?? '', understoodPct }}
      entityIds={(activeStage?.focus_nodes ?? [])
        .map(realGraphNodeId)
        .filter((id): id is string => id !== null)
        .slice(0, 10)}
      exportFormats={isEmpty ? undefined : STUDY_EXPORT_FORMATS}
      onExport={isEmpty ? undefined : (fmt) => void handleExport(fmt)}
      onAskNex={isEmpty ? undefined : onAskNex}
      onAskDraw={isEmpty ? undefined : onAskDraw}
      onPinReport={isEmpty ? undefined : () => void handlePin()}
      pinned={pinned}
      busyAction={busyAction}
      crossLinkTargets={['graph', 'flows', 'database', 'api', 'history']}
      onCrossLink={onCrossLink || onOpenTab ? handleCrossLink : undefined}
      evidence={evidenceItems}
      onOpenCode={onOpenCode}
      empty={isEmpty}
      emptyGuide={{
        title: tr('Chưa có dữ liệu lộ trình học'),
        reason: tr('Dự án chưa có đủ đồ thị symbol, luồng thực thi hoặc bảng dữ liệu để tạo chặng học và câu hỏi trắc nghiệm.'),
        supportedItems: ['Tour kiến trúc', 'Luồng thực thi', 'Lớp / Hàm / Route / Bảng DB', 'Docstring'],
        supportedLabel: tr('Nguồn dữ liệu tạo lộ trình'),
        actionLabel: onReindex ? tr('Lập chỉ mục lại') : onOpenTab ? tr('Mở Tổng quan') : undefined,
        onAction: onReindex ?? (onOpenTab ? () => onOpenTab('overview') : undefined),
        icon: 'spark'
      }}
    >
      {!isEmpty && (
        <div className="study-root">
          {notice && (
            <p className="study-notice" role="status">
              {msgText(notice)}
            </p>
          )}

          {!showStoryView && effectiveSubView === 'stages' && (
            <div className="study-layout">
              <aside className="study-rail" aria-label={tr('Danh sách chặng học')}>
                <div className="study-rail-head">
                  <h3>{tr('Các chặng học')}</h3>
                  <span className="study-muted">
                    {doneStagesCount}/{stages.length}
                  </span>
                </div>
                <ol className="study-stage-list">
                  {stages.map((stage) => {
                    const isSelected = activeStage?.id === stage.id
                    return (
                      <li
                        key={stage.id}
                        className={`study-stage-card is-${stage.status}${isSelected ? ' is-active' : ''}`}
                      >
                        <button
                          type="button"
                          className="study-stage-select"
                          aria-current={isSelected ? 'step' : undefined}
                          onClick={() => setSelectedStageId(stage.id)}
                        >
                          <span className="study-stage-order">{stage.order}</span>
                          <span className="study-stage-main">
                            <span className="study-stage-title">{stage.title}</span>
                            {typeof stage.quiz_score === 'number' && (
                              <span className="study-stage-meta">
                                <span className="study-score-pill">Quiz: {stage.quiz_score}%</span>
                              </span>
                            )}
                          </span>
                        </button>
                        <div
                          className="study-status-actions"
                          role="group"
                          aria-label={tr('Trạng thái chặng {title}', { title: stage.title })}
                        >
                          {STAGE_STATUSES.map((st) => (
                            <button
                              key={`${stage.id}:${st}`}
                              type="button"
                              className={`study-status-btn${stage.status === st ? ' is-selected' : ''}`}
                              aria-pressed={stage.status === st}
                              onClick={() => void persistStageProgress(stage.id, st, stage.quiz_score)}
                            >
                              {statusLabel(st)}
                            </button>
                          ))}
                        </div>
                      </li>
                    )
                  })}
                </ol>
              </aside>

              <div className="study-detail">
                {activeStage ? (
                  <>
                    <section className="study-card" aria-label={activeStage.title}>
                      <header className="study-detail-head">
                        <div>
                          <div className="study-detail-kicker">
                            <span>{tr('Chặng {n}', { n: activeStage.order })}</span>
                            {activeStage.estimated_minutes && (
                              <span>· ~{activeStage.estimated_minutes} {tr('phút')}</span>
                            )}
                          </div>
                          <h3 className="study-detail-title">{activeStage.title}</h3>
                        </div>
                        <span className={`study-status-badge is-${activeStage.status}`}>
                          {statusLabel(activeStage.status)}
                        </span>
                      </header>
                      <p className="study-detail-desc">{activeStage.description}</p>

                      {activeStage.focus_nodes && activeStage.focus_nodes.length > 0 && (
                        <div className="study-focus-section">
                          <h4>{tr('Thành phần trọng tâm')}</h4>
                          <ul className="study-focus-list">
                            {activeStage.focus_nodes.map((node) => {
                              const nodeId = realGraphNodeId(node)
                              const nodeFile = node.file
                              return (
                                <li key={`${activeStage.id}:focus:${nodeId ?? node.label}`} className="study-focus-item">
                                  <div className="study-focus-main">
                                    {onOpenNode && nodeId ? (
                                      <button
                                        type="button"
                                        className="study-node-btn"
                                        onClick={() => onOpenNode(nodeId)}
                                      >
                                        {node.label}
                                      </button>
                                    ) : nodeFile ? (
                                      <button
                                        type="button"
                                        className="study-node-btn"
                                        onClick={() => onOpenCode(nodeFile, node.line ?? 1)}
                                      >
                                        {node.label}
                                      </button>
                                    ) : (
                                      <strong className="study-focus-label">{node.label}</strong>
                                    )}
                                    {node.kind && <span className="study-kind-chip">{node.kind}</span>}
                                    {node.summary && node.summary !== nodeFile && (
                                      <span className="study-muted study-focus-summary">{node.summary}</span>
                                    )}
                                  </div>
                                  {nodeFile && (
                                    <button
                                      type="button"
                                      className="study-file-link"
                                      title={nodeFile}
                                      onClick={() => onOpenCode(nodeFile, node.line ?? 1)}
                                    >
                                      {breakablePath(nodeFile)}:{node.line ?? 1}
                                    </button>
                                  )}
                                </li>
                              )
                            })}
                          </ul>
                        </div>
                      )}
                    </section>

                    <section className="study-card" aria-label={tr('Kiểm tra nhanh (Quiz)')}>
                      <header className="study-card-head">
                        <div>
                          <h4>{tr('Kiểm tra nhanh (Quiz)')}</h4>
                          <p className="study-muted">
                            {tr('Câu hỏi sinh tất định từ đồ thị mã nguồn; chọn đáp án để xem giải thích và dẫn chứng.')}
                          </p>
                        </div>
                        {onAskNex && (
                          <button
                            type="button"
                            className="study-nex-btn"
                            onClick={handleAskOpenQuestion}
                          >
                            <Icon name="chat" size={14} />
                            <span>{tr('Hỏi Nex đặt thêm câu hỏi mở')}</span>
                          </button>
                        )}
                      </header>

                      {activeStage.quizzes.length === 0 ? (
                        <p className="study-muted">{tr('Chặng này chưa có câu hỏi trắc nghiệm.')}</p>
                      ) : (
                        <div className="study-quiz-list">
                          {activeStage.quizzes.map((q, qIdx) => {
                            const picked = selectedAnswers[q.id]
                            const isAnswered = picked !== undefined
                            const isCorrect = picked === q.correct_index
                            const evFile = q.file ?? q.evidence?.[0]?.file ?? null
                            const evLine = q.line ?? q.evidence?.[0]?.line ?? 1
                            return (
                              <article key={q.id} className="study-quiz-item" data-quiz-id={q.id}>
                                <p className="study-quiz-question">
                                  <span className="study-quiz-num">Q{qIdx + 1}.</span> {q.question}
                                </p>
                                <div className="study-quiz-choices" role="radiogroup" aria-label={q.question}>
                                  {q.choices.map((choiceText, cIdx) => {
                                    const letter = CHOICE_LETTERS[cIdx] ?? String(cIdx + 1)
                                    const isPicked = picked === cIdx
                                    const isRightChoice = cIdx === q.correct_index
                                    let stateClass = ''
                                    if (isAnswered) {
                                      if (isRightChoice) stateClass = 'is-correct'
                                      else if (isPicked) stateClass = 'is-wrong'
                                    }
                                    return (
                                      <button
                                        key={`${q.id}:c:${letter}:${choiceText}`}
                                        type="button"
                                        role="radio"
                                        aria-checked={isPicked}
                                        className={`study-quiz-choice ${stateClass}`}
                                        onClick={() => handleSelectQuizChoice(q, cIdx, activeStage)}
                                      >
                                        <span className="study-choice-letter">{letter}</span>
                                        <span className="study-choice-text">{choiceText}</span>
                                      </button>
                                    )
                                  })}
                                </div>
                                {isAnswered && (
                                  <div
                                    className={`study-quiz-feedback ${isCorrect ? 'is-correct' : 'is-wrong'}`}
                                    role="status"
                                  >
                                    <strong>
                                      {isCorrect ? tr('Chính xác!') : tr('Chưa đúng.')}
                                    </strong>{' '}
                                    <span>{q.explanation}</span>
                                    {evFile && (
                                      <button
                                        type="button"
                                        className="study-file-link"
                                        onClick={() => onOpenCode(evFile, evLine)}
                                      >
                                        {breakablePath(evFile)}:{evLine}
                                      </button>
                                    )}
                                  </div>
                                )}
                              </article>
                            )
                          })}
                        </div>
                      )}
                    </section>

                    <section className="study-card study-notes-card" aria-label={tr('Ghi chú theo nút (ky_uc)')}>
                      <header className="study-card-head">
                        <div>
                          <h4>{tr('Ghi chú học tập (ky_uc)')}</h4>
                          <p className="study-muted">
                            {tr('Lưu ghi chú cá nhân gắn vào nút trong đồ thị để đồng bộ với Inspector và trợ lý Nex.')}
                          </p>
                        </div>
                        {noteNodeCandidates.length > 1 && effectiveNoteNodeId && (
                          <select
                            className="study-select"
                            aria-label={tr('Chọn nút gắn ghi chú')}
                            value={effectiveNoteNodeId}
                            onChange={(e) => setSelectedNoteNodeId(e.target.value)}
                          >
                            {noteNodeCandidates.map((cand) => (
                              <option key={cand.id} value={cand.id}>
                                {cand.label}
                              </option>
                            ))}
                          </select>
                        )}
                      </header>

                      {notesLoading ? (
                        <p className="study-muted">{tr('Đang tải ghi nhớ…')}</p>
                      ) : notesError ? (
                        <p className="study-notice" role="alert">
                          {msgText(notesError)}
                        </p>
                      ) : notesData && notesData.memories.length > 0 ? (
                        <ul className="study-notes-list">
                          {notesData.memories.map((m) => (
                            <li key={m.id} className="study-note-item">
                              <span className="study-kind-chip">{vi.memory.kinds[m.kind] ?? m.kind}</span>
                              <span className="study-note-text">{m.text}</span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="study-muted">{tr('Chưa có ghi nhớ nào cho mục này.')}</p>
                      )}

                      <form className="study-note-form" onSubmit={(e) => void handleAddNoteSubmit(e)}>
                        <div className="study-note-form-row">
                          <select
                            className="study-select"
                            aria-label={vi.memory.kindLabel}
                            value={noteKind}
                            onChange={(e) => setNoteKind(e.target.value as MemoryKind)}
                          >
                            {NOTE_KINDS.map((k) => (
                              <option key={k} value={k}>
                                {vi.memory.kinds[k]}
                              </option>
                            ))}
                          </select>
                          <input
                            type="text"
                            className="study-note-input"
                            aria-label={tr('Nội dung ghi chú học tập')}
                            placeholder={tr('Ghi lại điều bạn vừa hiểu về chặng hoặc nút này…')}
                            value={noteText}
                            onChange={(e) => setNoteText(e.target.value)}
                          />
                          <button
                            type="submit"
                            className="study-note-submit"
                            disabled={noteBusy || !noteText.trim()}
                          >
                            {tr('Lưu ghi chú')}
                          </button>
                        </div>
                      </form>
                    </section>
                  </>
                ) : (
                  <p className="study-muted">{tr('Chọn một chặng học bên trái để bắt đầu.')}</p>
                )}
              </div>
            </div>
          )}

          {!showStoryView && effectiveSubView === 'lessons' && featureLessonGroups.length > 0 && (
            <section className="study-lessons-section" aria-label={tr('Bài học theo chức năng (ngoại tuyến)')}>
              <div className="study-lessons-layout">
                <aside className="study-rail" aria-label={tr('Danh sách chức năng')}>
                  <div className="study-rail-head">
                    <h3>{tr('Chức năng')}</h3>
                    <span className="study-muted">{featureLessonGroups.length}</span>
                  </div>
                  <ul className="study-stage-list">
                    {featureLessonGroups.map((group) => {
                      const active = activeFeatureGroup?.key === group.key
                      const stepsCount = (group.byGoal[lessonGoal] ?? group.firstLesson).steps?.length ?? 0
                      return (
                        <li
                          key={group.key}
                          className={`study-stage-card${active ? ' is-active' : ''}`}
                        >
                          <button
                            type="button"
                            className="study-stage-select"
                            aria-pressed={active}
                            onClick={() => handleSelectFeatureLesson(group.key)}
                          >
                            <span className="study-stage-main">
                              <span className="study-stage-title">{group.title}</span>
                              <span className="study-muted">{tr('{n} bước đọc mã', { n: stepsCount })}</span>
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </aside>

                <div className="study-detail">
                  {activeFeatureGroup && (
                    <section className="study-card" aria-label={activeFeatureGroup.title}>
                      <header className="study-detail-head">
                        <div>
                          <div className="study-detail-kicker">
                            <span>{tr('Bài học ngoại tuyến (H01)')}</span>
                            {activeLessonSteps.length > 0 && (
                              <span>
                                · {safeLessonStepIndex + 1}/{activeLessonSteps.length}
                              </span>
                            )}
                          </div>
                          <h3 className="study-detail-title">{activeLessonForGoal?.title ?? activeFeatureGroup.title}</h3>
                        </div>

                        <div className="study-lesson-goals" role="group" aria-label={tr('Mục tiêu bài học')}>
                          {LESSON_GOALS.map((g) => {
                            const hasGoal = Boolean(activeFeatureGroup.byGoal[g.id]?.steps?.length)
                            const active = effectiveLessonGoal === g.id && hasGoal
                            return (
                              <button
                                key={g.id}
                                type="button"
                                className={`study-pill-btn${active ? ' is-active' : ''}`}
                                aria-pressed={active}
                                disabled={!hasGoal}
                                title={!hasGoal ? tr('Chưa có bài học riêng cho mục tiêu này') : undefined}
                                onClick={() => handleSelectLessonGoal(g.id)}
                              >
                                {tr(g.label)}
                              </button>
                            )
                          })}
                        </div>
                      </header>

                      {(activeLessonForGoal?.rationale || activeFeatureGroup.rationale) && (
                        <p className="study-detail-desc">
                          {activeLessonForGoal?.rationale ?? activeFeatureGroup.rationale}
                        </p>
                      )}

                      {lessonReturnState && (
                        <div className="study-return-bar">
                          <span className="study-return-info">
                            {tr('Neo quay lại')}: <code>{lessonReturnState.anchorLabel}</code>
                          </span>
                          <button
                            type="button"
                            className="study-return-btn"
                            onClick={handleReturnToLessonStep}
                          >
                            {tr('Quay lại bước học')}
                          </button>
                        </div>
                      )}

                      {lessonRestoredNotice && (
                        <p className="study-notice">{msgText(lessonRestoredNotice)}</p>
                      )}

                      {activeLessonSteps.length === 0 ? (
                        <p className="study-muted">{tr('Chưa có bước vùng mã cho mục tiêu này.')}</p>
                      ) : (
                        <>
                          <ol className="study-lesson-steps" aria-label={tr('Các bước bài học chức năng')}>
                            {activeLessonSteps.map((step, idx) => {
                              const isCurrent = idx === safeLessonStepIndex
                              const stepOrder = step.step ?? step.order ?? idx + 1
                              const rangeText = `${step.file}:${step.line_start}–${step.line_end}`
                              return (
                                <li
                                  key={step.id ?? `${step.file}:${step.line_start}:${step.line_end}:${stepOrder}`}
                                  className={`study-lesson-step${isCurrent ? ' is-current' : ''}`}
                                  aria-current={isCurrent ? 'step' : undefined}
                                >
                                  <button
                                    type="button"
                                    className="study-lesson-step-btn"
                                    onClick={() => {
                                      setLessonStepIndex(idx)
                                      setLessonRestoredNotice(null)
                                    }}
                                  >
                                    <span className="study-stage-order">{stepOrder}</span>
                                    <span className="study-stage-main">
                                      <span className="study-stage-title">
                                        {step.label ?? step.title ?? step.file}
                                      </span>
                                      <span className="study-muted">{step.purpose}</span>
                                      <span className="study-lesson-range">{breakablePath(rangeText)}</span>
                                    </span>
                                  </button>
                                </li>
                              )
                            })}
                          </ol>

                          {activeLessonStep && (
                            <div className="study-lesson-active-card">
                              <div className="study-lesson-active-meta">
                                <strong>
                                  {activeLessonStep.label ?? activeLessonStep.title ?? activeLessonStep.file}
                                </strong>
                                <span className="study-kind-chip">
                                  {tr('Dòng {s}–{e}', {
                                    s: activeLessonStep.line_start,
                                    e: activeLessonStep.line_end
                                  })}
                                </span>
                                {activeLessonStep.node_id && (
                                  <code className="study-kind-chip">{activeLessonStep.node_id}</code>
                                )}
                              </div>
                              <p className="study-detail-desc">{activeLessonStep.purpose}</p>
                              <p className="study-muted">
                                {tr('Mỏ neo quay lại')}:{' '}
                                <code>
                                  {formatReturnAnchor(
                                    activeLessonStep.return_anchor,
                                    activeLessonStep,
                                    safeLessonStepIndex
                                  )}
                                </code>
                              </p>
                              <div className="study-lesson-actions">
                                <button
                                  type="button"
                                  className="study-note-submit"
                                  onClick={() => handleOpenLessonCode(activeLessonStep, safeLessonStepIndex)}
                                >
                                  {tr('Mở mã nguồn ({file}:{s}–{e})', {
                                    file: activeLessonStep.file,
                                    s: activeLessonStep.line_start,
                                    e: activeLessonStep.line_end
                                  })}
                                </button>
                                {onOpenNode && activeLessonStep.node_id && (
                                  <button
                                    type="button"
                                    className="study-pill-btn"
                                    onClick={() => onOpenNode(activeLessonStep.node_id as string)}
                                  >
                                    {tr('Xem nút trên đồ thị')}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="study-pill-btn"
                                  disabled={safeLessonStepIndex <= 0}
                                  onClick={() => {
                                    setLessonStepIndex((i) => Math.max(0, i - 1))
                                    setLessonRestoredNotice(null)
                                  }}
                                >
                                  {tr('Bước trước')}
                                </button>
                                <button
                                  type="button"
                                  className="study-pill-btn"
                                  disabled={safeLessonStepIndex >= activeLessonSteps.length - 1}
                                  onClick={() => {
                                    setLessonStepIndex((i) =>
                                      Math.min(activeLessonSteps.length - 1, i + 1)
                                    )
                                    setLessonRestoredNotice(null)
                                  }}
                                >
                                  {tr('Bước sau')}
                                </button>
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </section>
                  )}
                </div>
              </div>
            </section>
          )}

          {!showStoryView && effectiveSubView === 'challenges' && challenges.length > 0 && (
            <section className="study-lessons-section" aria-label={tr('Thử thách săn hành vi')}>
              <div className="study-glossary-controls" style={{ marginBottom: 10 }}>
                <div className="study-glossary-pills" role="group" aria-label={tr('Lọc theo nguồn bằng chứng')}>
                  <button
                    type="button"
                    className="study-pill-btn"
                    aria-pressed={challengeFilter === 'ALL'}
                    onClick={() => setChallengeFilter('ALL')}
                  >
                    {tr('Tất cả')} ({challenges.length})
                  </button>
                  {(['route', 'event', 'string', 'test', 'data', 'history', 'relation'] as const).map((kind) => {
                    const count = challenges.filter((c) => c.evidence_kind === kind).length
                    if (count === 0) return null
                    return (
                      <button
                        key={kind}
                        type="button"
                        className="study-pill-btn"
                        aria-pressed={challengeFilter === kind}
                        onClick={() => setChallengeFilter(kind)}
                      >
                        {tr(CHALLENGE_EVIDENCE_LABELS[kind])} ({count})
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="study-lessons-layout">
                <aside className="study-rail" aria-label={tr('Danh sách thử thách')}>
                  <div className="study-rail-head">
                    <h3>{tr('Thử thách hành vi')}</h3>
                    <span className="study-muted">{filteredChallenges.length}</span>
                  </div>
                  <ul className="study-stage-list">
                    {filteredChallenges.map((ch) => {
                      const isActive = activeChallenge?.id === ch.id
                      return (
                        <li key={ch.id} className={`study-stage-card${isActive ? ' is-active' : ''}`}>
                          <button
                            type="button"
                            className="study-stage-select"
                            aria-pressed={isActive}
                            aria-label={ch.aria_label}
                            title={ch.tooltip}
                            onClick={() => setSelectedChallengeId(ch.id)}
                          >
                            <span className="study-stage-main">
                              <span className="study-stage-title">{ch.title}</span>
                              <span className="study-kind-chip">{tr(CHALLENGE_EVIDENCE_LABELS[ch.evidence_kind])}</span>
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </aside>

                <div className="study-detail">
                  {activeChallenge && (() => {
                    const ch = activeChallenge
                    const hintLevel = challengeHintLevels[ch.id] ?? 1
                    const pickedId = challengePickedNodeIds[ch.id] ?? ''
                    const suspended = isChallengeSuspended(ch)
                    const result = challengeResults[ch.id]
                    const revealed = Boolean(challengeRevealed[ch.id])
                    const visibleHints = (ch.hints ?? []).filter((h) => h.level <= hintLevel)

                    return (
                      <section className="study-card" aria-label={ch.aria_label} title={ch.tooltip}>
                        <header className="study-detail-head">
                          <div>
                            <div className="study-detail-kicker">
                              <span>{tr(CHALLENGE_EVIDENCE_LABELS[ch.evidence_kind])}</span>
                              <span>· {tr('Gợi ý mức {n}/3', { n: hintLevel })}</span>
                            </div>
                            <h3 className="study-detail-title">{ch.title}</h3>
                          </div>
                          {onAskNex && (
                            <button
                              type="button"
                              className="study-nex-btn"
                              onClick={() => handleAskChallengeHint(ch, hintLevel)}
                            >
                              <Icon name="chat" size={14} />
                              <span>{tr('Hỏi Nex gợi ý')}</span>
                            </button>
                          )}
                        </header>

                        <p className="study-detail-desc">{ch.prompt}</p>

                        {suspended && (
                          <p className="study-notice" role="status">
                            {tr('Nguồn đã thay đổi hoặc chưa đủ bằng chứng — tạm ngừng tự chấm (không tính sai).')}
                          </p>
                        )}

                        <div className="study-focus-section">
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                            {[1, 2, 3].map((lvl) => (
                              <button
                                key={`hint-${lvl}`}
                                type="button"
                                className="study-pill-btn"
                                aria-pressed={hintLevel >= lvl}
                                onClick={() => setChallengeHintLevels((prev) => ({ ...prev, [ch.id]: lvl }))}
                              >
                                {tr('Gợi ý mức {n}', { n: lvl })}
                              </button>
                            ))}
                          </div>
                          <ul className="study-focus-list">
                            {visibleHints.map((h) => (
                              <li key={`${ch.id}:h:${h.level}`} className="study-focus-item">
                                <span className="study-muted">{h.text}</span>
                              </li>
                            ))}
                          </ul>
                        </div>

                        <div className="study-quiz-choices" role="radiogroup" aria-label={ch.aria_label}>
                          {ch.choices.map((choice) => {
                            const isPicked = pickedId === choice.node_id
                            const isRight = revealed && choice.node_id === ch.answer_node_id
                            const isWrong = revealed && result?.status === 'graded' && isPicked && !result.correct
                            const cls = isRight ? 'is-correct' : isWrong ? 'is-wrong' : ''
                            return (
                              <button
                                key={`${ch.id}:ch:${choice.node_id}`}
                                type="button"
                                role="radio"
                                aria-checked={isPicked}
                                aria-label={choice.blind_label}
                                title={choice.clue}
                                className={`study-quiz-choice ${cls}`}
                                onClick={() =>
                                  setChallengePickedNodeIds((prev) => ({ ...prev, [ch.id]: choice.node_id }))
                                }
                              >
                                <span className="study-choice-text">
                                  <strong>{choice.blind_label}</strong> — {choice.clue}
                                </span>
                              </button>
                            )
                          })}
                        </div>

                        <div className="study-lesson-actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                          <button
                            type="button"
                            className="study-note-submit"
                            disabled={!pickedId || suspended}
                            onClick={() => void handleSubmitChallenge(ch)}
                          >
                            {tr('Kiểm tra đáp án')}
                          </button>
                          <button
                            type="button"
                            className="study-pill-btn"
                            onClick={() => setChallengeRevealed((prev) => ({ ...prev, [ch.id]: true }))}
                          >
                            {tr('Mở đáp án kèm mã')}
                          </button>
                        </div>

                        {result && (
                          <div
                            className={`study-quiz-feedback ${
                              result.status === 'suspended' ? '' : result.correct ? 'is-correct' : 'is-wrong'
                            }`}
                            role="status"
                          >
                            {result.status === 'suspended'
                              ? tr('Tạm ngừng tự chấm do nguồn đã đổi hoặc thiếu bằng chứng.')
                              : result.correct
                                ? tr('Chính xác! Bạn đã xác định đúng hành vi theo ID.')
                                : tr('Chưa khớp với đáp án — hãy đối chiếu lại gợi ý và mã nguồn.')}
                          </div>
                        )}

                        {revealed && (
                          <div className="study-lesson-active-card" aria-label={tr('Đáp án và bằng chứng')}>
                            <div className="study-lesson-active-meta">
                              <strong>{ch.answer_label ?? ch.answer_node_id}</strong>
                              <code className="study-kind-chip">{ch.answer_node_id}</code>
                            </div>
                            {ch.explanation && <p className="study-detail-desc">{ch.explanation}</p>}
                            {ch.answer_file && (
                              <button
                                type="button"
                                className="study-file-link"
                                onClick={() => onOpenCode(ch.answer_file as string, ch.answer_line ?? 1)}
                              >
                                {breakablePath(ch.answer_file)}:{ch.answer_line ?? 1}
                              </button>
                            )}
                          </div>
                        )}
                      </section>
                    )
                  })()}
                </div>
              </div>
            </section>
          )}

          {!showStoryView && effectiveSubView === 'glossary' && rawStudyData && (
            <section className="study-glossary-section" aria-label={tr('Bảng thuật ngữ')}>
              <div className="study-glossary-controls">
                <input
                  ref={glossarySearchRef}
                  type="search"
                  className="study-search"
                  aria-label={tr('Tìm thuật ngữ trong dự án')}
                  placeholder={tr('Tìm tên lớp, bảng DB, route, mô tả…')}
                  value={glossaryQuery}
                  onChange={(e) => setGlossaryQuery(e.target.value)}
                />
                <div className="study-glossary-pills" role="group" aria-label={tr('Lọc theo loại thuật ngữ')}>
                  <button
                    type="button"
                    className="study-pill-btn"
                    aria-pressed={glossaryKind === 'ALL'}
                    onClick={() => setGlossaryKind('ALL')}
                  >
                    {tr('Tất cả')} ({rawStudyData.glossary.length})
                  </button>
                  {glossaryKinds.map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      className="study-pill-btn"
                      aria-pressed={glossaryKind === kind}
                      onClick={() => setGlossaryKind(kind)}
                    >
                      {glossaryKindLabel(kind)}
                    </button>
                  ))}
                </div>
              </div>

              {filteredGlossary.length === 0 ? (
                <p className="study-empty-inline">{tr('Không có thuật ngữ nào khớp từ khoá tìm kiếm.')}</p>
              ) : (
                <div className="study-glossary-grid">
                  {filteredGlossary.map((entry: StudyGlossaryEntry) => {
                    const entryFile = entry.file
                    return (
                      <article key={entry.id} className="study-glossary-card">
                        <header className="study-glossary-head">
                          <strong className="study-glossary-term">{entry.term}</strong>
                          <span className="study-kind-chip">{glossaryKindLabel(entry.kind)}</span>
                        </header>
                        <p className="study-glossary-summary">{formatGlossarySummary(entry.summary)}</p>
                        {entryFile && (
                          <button
                            type="button"
                            className="study-file-link"
                            title={entryFile}
                            onClick={() => onOpenCode(entryFile, entry.line ?? 1)}
                          >
                            {breakablePath(entryFile)}:{entry.line ?? 1}
                          </button>
                        )}
                      </article>
                    )
                  })}
                </div>
              )}
            </section>
          )}

          {!showStoryView && effectiveSubView === 'investigation' && (
            <section className="study-lessons-section" aria-label={tr('Sổ điều tra')}>
              <div className="study-lessons-layout">
                <aside className="study-rail" aria-label={tr('Danh sách điều tra')}>
                  <div className="study-rail-head">
                    <h3>{tr('Sổ điều tra')}</h3>
                    <span className="study-muted">{investigationsList.length}</span>
                  </div>
                  <div style={{ display: 'grid', gap: 6 }}>
                    <select
                      className="study-select"
                      aria-label={tr('Chọn mẫu điều tra')}
                      value={invTemplateId}
                      onChange={(e) => setInvTemplateId(e.target.value)}
                    >
                      {INVESTIGATION_TEMPLATES.map((tpl) => (
                        <option key={tpl.id} value={tpl.id}>
                          {tr(tpl.label)}
                        </option>
                      ))}
                    </select>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="study-pill-btn"
                        onClick={() => handleStartNewInvestigation(invTemplateId)}
                      >
                        {tr('Dùng mẫu')}
                      </button>
                      <button
                        type="button"
                        className="study-pill-btn"
                        onClick={() => handleStartNewInvestigation()}
                      >
                        {tr('Tạo mới')}
                      </button>
                    </div>
                  </div>
                  {invLoading ? (
                    <p className="study-muted">{tr('Đang tải sổ điều tra…')}</p>
                  ) : invLoadError ? (
                    <p className="study-notice" role="alert">{msgText(invLoadError)}</p>
                  ) : investigationsList.length === 0 ? (
                    <p className="study-muted">{tr('Chưa có mục điều tra nào.')}</p>
                  ) : (
                    <ul className="study-stage-list">
                      {investigationsList.map((item) => {
                        const active = invSelectedId === item.id
                        return (
                          <li key={item.id} className={`study-stage-card${active ? ' is-active' : ''}`}>
                            <button
                              type="button"
                              className="study-stage-select"
                              aria-pressed={active}
                              onClick={() => handleSelectInvestigation(item)}
                            >
                              <span className="study-stage-main">
                                <span className="study-stage-title">{item.title}</span>
                                <span className="study-stage-meta">
                                  <span className="study-kind-chip">{investigationStatusLabel(item.status)}</span>
                                  <span className="study-kind-chip">v{item.version}</span>
                                </span>
                              </span>
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </aside>

                <div className="study-detail">
                  <section className="study-card" aria-label={tr('Chi tiết điều tra')}>
                    <header className="study-detail-head">
                      <div>
                        <div className="study-detail-kicker">
                          <span>{tr('Điều tra giả thuyết & bằng chứng (H09)')}</span>
                          {invDraft.expectedVersion !== undefined && <span>· v{invDraft.expectedVersion}</span>}
                        </div>
                        <h3 className="study-detail-title">{invDraft.title || tr('Mục điều tra mới')}</h3>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {onAskNex && (
                          <button type="button" className="study-nex-btn" onClick={handleAskInvestigationNex}>
                            <Icon name="chat" size={14} />
                            <span>{tr('Hỏi Nex phần chưa rõ')}</span>
                          </button>
                        )}
                        {invDraft.id && (
                          <button
                            type="button"
                            className="study-pill-btn"
                            onClick={() => void handleDeleteInvestigationItem(invDraft.id as string)}
                          >
                            {tr('Xóa mục')}
                          </button>
                        )}
                      </div>
                    </header>

                    {invConflictError && (
                      <div className="study-quiz-feedback is-wrong" role="alert" style={{ display: 'grid', gap: 6 }}>
                        <strong>{msgText(invConflictError)}</strong>
                        <div style={{ display: 'flex', gap: 8 }}>
                          <button
                            type="button"
                            className="study-pill-btn"
                            onClick={() => void handleReloadLatestInvestigation()}
                          >
                            {tr('Tải lại bản mới nhất')}
                          </button>
                        </div>
                        {invLatestServer && (
                          <div style={{ fontSize: 11.5 }}>
                            <strong>{tr('Bản mới nhất trên hệ thống (v{v}):', { v: invLatestServer.version })}</strong>{' '}
                            <span>{invLatestServer.new_content ?? invLatestServer.hypothesis}</span>
                          </div>
                        )}
                      </div>
                    )}

                    {invValidationError && (
                      <p className="study-quiz-feedback is-wrong" role="alert">
                        {msgText(invValidationError)}
                      </p>
                    )}

                    <div style={{ display: 'grid', gap: 8 }}>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                        <input
                          type="text"
                          className="study-note-input"
                          aria-label={tr('Tiêu đề điều tra')}
                          placeholder={tr('Ví dụ: Dòng save() có chứng minh đã ghi danh?')}
                          value={invDraft.title}
                          onChange={(e) => setInvDraft((cur) => ({ ...cur, title: e.target.value }))}
                        />
                        <select
                          className="study-select"
                          aria-label={tr('Trạng thái điều tra')}
                          value={invDraft.status}
                          onChange={(e) =>
                            setInvDraft((cur) => ({ ...cur, status: e.target.value as InvestigationStatus }))
                          }
                        >
                          <option value="open">{tr('Đang mở')}</option>
                          <option value="inconclusive">{tr('Chưa kết luận')}</option>
                          <option value="verified">{tr('Đã xác minh')}</option>
                          <option value="closed">{tr('Đã đóng')}</option>
                        </select>
                      </div>

                      <textarea
                        rows={2}
                        aria-label={tr('Giả thuyết điều tra')}
                        placeholder={tr('Nhập giả thuyết hoặc nhận định cần kiểm chứng…')}
                        value={invDraft.hypothesis}
                        onChange={(e) => setInvDraft((cur) => ({ ...cur, hypothesis: e.target.value }))}
                        style={{ padding: 8, borderRadius: 6, border: '1px solid var(--color-border)' }}
                      />

                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
                        <div style={{ display: 'grid', gap: 4 }}>
                          <strong style={{ fontSize: 12 }}>{tr('Bản gốc')}</strong>
                          <textarea
                            rows={3}
                            aria-label={tr('Bản gốc')}
                            value={invDraft.oldContent}
                            onChange={(e) => setInvDraft((cur) => ({ ...cur, oldContent: e.target.value }))}
                            style={{ padding: 8, borderRadius: 6, border: '1px solid var(--color-border)' }}
                          />
                        </div>
                        <div style={{ display: 'grid', gap: 4 }}>
                          <strong style={{ fontSize: 12 }}>{tr('Bản hiệu đính')}</strong>
                          <textarea
                            rows={3}
                            aria-label={tr('Bản hiệu đính')}
                            value={invDraft.newContent}
                            onChange={(e) => setInvDraft((cur) => ({ ...cur, newContent: e.target.value }))}
                            style={{ padding: 8, borderRadius: 6, border: '1px solid var(--color-border)' }}
                          />
                        </div>
                      </div>

                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          className="study-note-submit"
                          disabled={invSaveBusy}
                          onClick={() => void handleSaveInvestigationSubmit()}
                        >
                          {invSaveBusy ? tr('Đang lưu…') : tr('Lưu sổ điều tra')}
                        </button>
                      </div>
                    </div>

                    <section aria-label={tr('Danh sách câu hỏi mở')} style={{ display: 'grid', gap: 6 }}>
                      <h4>
                        {tr('Câu hỏi mở')} ({invDraft.questions.filter((q) => q.open).length}/{invDraft.questions.length})
                      </h4>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <input
                          type="text"
                          className="study-note-input"
                          aria-label={tr('Thêm câu hỏi mở')}
                          placeholder={tr('Nhập câu hỏi cần làm rõ…')}
                          value={invQuestionText}
                          onChange={(e) => setInvQuestionText(e.target.value)}
                        />
                        <button type="button" className="study-pill-btn" onClick={handleAddInvestigationQuestion}>
                          {tr('Thêm câu hỏi')}
                        </button>
                      </div>
                      {invDraft.questions.length > 0 && (
                        <ul className="study-focus-list">
                          {invDraft.questions.map((q) => (
                            <li key={q.id} className="study-focus-item" style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                              <span>{q.text}</span>
                              <div style={{ display: 'flex', gap: 4, flex: 'none' }}>
                                <button
                                  type="button"
                                  className="study-pill-btn"
                                  aria-pressed={!q.open}
                                  onClick={() => handleToggleInvestigationQuestion(q.id)}
                                >
                                  {q.open ? tr('Đang mở') : tr('Đã giải đáp')}
                                </button>
                                <button
                                  type="button"
                                  className="study-pill-btn"
                                  aria-label={tr('Xoá câu hỏi {text}', { text: q.text })}
                                  onClick={() => handleRemoveInvestigationQuestion(q.id)}
                                >
                                  ×
                                </button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>

                    <section aria-label={tr('Bằng chứng ủng hộ và phản bác')} style={{ display: 'grid', gap: 8 }}>
                      <h4>{tr('Bằng chứng điều tra')}</h4>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        <select
                          className="study-select"
                          aria-label={tr('Vai trò bằng chứng')}
                          value={invEvidenceRole}
                          onChange={(e) =>
                            setInvEvidenceRole(e.target.value as 'supporting' | 'contradicting')
                          }
                        >
                          <option value="supporting">{tr('Ủng hộ')}</option>
                          <option value="contradicting">{tr('Phản chứng')}</option>
                        </select>
                        <input
                          type="text"
                          className="study-note-input"
                          aria-label={tr('Nhãn bằng chứng')}
                          placeholder={tr('Mô tả ngắn bằng chứng…')}
                          value={invEvidenceLabel}
                          onChange={(e) => setInvEvidenceLabel(e.target.value)}
                        />
                        <input
                          type="text"
                          className="study-search"
                          aria-label={tr('Tệp bằng chứng')}
                          placeholder="src/orders.ts"
                          value={invEvidenceFile}
                          onChange={(e) => setInvEvidenceFile(e.target.value)}
                        />
                        <input
                          type="number"
                          className="study-select"
                          aria-label={tr('Dòng bằng chứng')}
                          placeholder="12"
                          value={invEvidenceLine}
                          onChange={(e) => setInvEvidenceLine(e.target.value)}
                          style={{ width: 76 }}
                        />
                        <button type="button" className="study-pill-btn" onClick={handleAddInvestigationEvidence}>
                          {tr('Gắn bằng chứng')}
                        </button>
                      </div>

                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
                        <div aria-label={tr('Bằng chứng ủng hộ')}>
                          <strong style={{ fontSize: 12 }}>{tr('Ủng hộ')}</strong>
                          <ul className="study-focus-list">
                            {invDraft.evidence
                              .filter((ev) => ev.role === 'supporting')
                              .map((ev) => (
                                <li key={ev.id} className="study-focus-item">
                                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, width: '100%' }}>
                                    <span>{ev.label}</span>
                                    <button
                                      type="button"
                                      className="study-pill-btn"
                                      aria-label={tr('Gỡ bằng chứng {label}', { label: ev.label })}
                                      onClick={() => handleRemoveInvestigationEvidence(ev.id)}
                                    >
                                      ×
                                    </button>
                                  </div>
                                  {ev.file && (
                                    <button
                                      type="button"
                                      className="study-file-link"
                                      onClick={() => onOpenCode(ev.file as string, ev.line ?? 1)}
                                    >
                                      {breakablePath(ev.file)}:{ev.line ?? 1}
                                    </button>
                                  )}
                                </li>
                              ))}
                          </ul>
                        </div>
                        <div aria-label={tr('Bằng chứng phản bác')}>
                          <strong style={{ fontSize: 12 }}>{tr('Phản chứng')}</strong>
                          <ul className="study-focus-list">
                            {invDraft.evidence
                              .filter((ev) => ev.role === 'contradicting')
                              .map((ev) => (
                                <li key={ev.id} className="study-focus-item">
                                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, width: '100%' }}>
                                    <span>{ev.label}</span>
                                    <button
                                      type="button"
                                      className="study-pill-btn"
                                      aria-label={tr('Gỡ bằng chứng {label}', { label: ev.label })}
                                      onClick={() => handleRemoveInvestigationEvidence(ev.id)}
                                    >
                                      ×
                                    </button>
                                  </div>
                                  {ev.file && (
                                    <button
                                      type="button"
                                      className="study-file-link"
                                      onClick={() => onOpenCode(ev.file as string, ev.line ?? 1)}
                                    >
                                      {breakablePath(ev.file)}:{ev.line ?? 1}
                                    </button>
                                  )}
                                </li>
                              ))}
                          </ul>
                        </div>
                      </div>
                    </section>

                    {invDraft.revisions.length > 0 && (
                      <section aria-label={tr('Lịch sử hiệu đính')}>
                        <h4>{tr('Lịch sử hiệu đính')} ({invDraft.revisions.length})</h4>
                        <ul className="study-focus-list">
                          {invDraft.revisions.map((rev) => (
                            <li key={`rev-${rev.version}-${rev.updatedAt}`} className="study-focus-item">
                              <span className="mono" style={{ fontSize: 11 }}>
                                v{rev.version} · {rev.actor === 'nex' ? 'Nex' : tr('Người dùng')}
                              </span>
                              <span style={{ fontSize: 12 }}>
                                {tr('Bản gốc')}: {rev.oldContent || '—'} ↔ {tr('Bản hiệu đính')}: {rev.newContent || '—'}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </section>
                    )}
                  </section>
                </div>
              </div>
            </section>
          )}

          {showStoryView && (
            <StoryFilmstrip
              projectId={projectId}
              storyData={effectiveStoryData}
              studyData={rawStudyData}
              diagramIr={diagramIr}
              storyNotice={storyNotice}
              onOpenCode={onOpenCode}
              onOpenNode={onOpenNode}
              onAskNex={onAskNex}
            />
          )}
        </div>
      )}
    </ViewShell>
    </div>
  )
}
