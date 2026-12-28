import type {
  FeatureGroup,
  FeatureGroupCrossRef,
  FeatureGroupDbEdge,
  FeatureGroupEntryRef,
  FeatureGroupFlowRef,
  OverviewArchPatternSummary,
  OverviewCentralFile,
  OverviewEntryPoint,
  OverviewLanguageStat,
  OverviewPreviewCard,
  OverviewReadingOrder,
  OverviewReadingOrderItem,
  ProjectKind,
  ProjectOverviewData,
  ReadingOrderGoal,
  UngroupedOverview,
  UngroupedOverviewEdge,
  UngroupedOverviewFile
} from '@nexgraph/contracts/overview-api'
import type {
  ArchPattern,
  GraphFreshness,
  GraphStats,
  TopoOrderDirection,
  TopoOrderItem,
  TopoOrderResult
} from '@nexgraph/contracts/graph-types'
import type {
  CreatePinnedReportInput,
  CrossLinkEntity,
  CrossLinkTarget,
  ViewConfidence,
  ViewEvidenceItem,
  ViewExportFormat,
  ViewMetricItem,
  ViewSummaryData
} from '@nexgraph/contracts/view-shell'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { formatNumber } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import { CanvasState } from '../../shared/ui/CanvasState'
import { Icon, type IconName } from '../../shared/ui/icons'
import { NarrativeCard } from '../../shared/ui/NarrativeCard'
import { ConfidenceBadge, ViewShell, breakablePath, type ViewAskContext } from '../../shared/ui/ViewShell'
import {
  COVERAGE_GROUPS,
  coveragePercentLabel,
  emitGraphRefreshed,
  filterParseErrorsByGroup,
  GRAPH_REFRESHED_EVENT,
  normalizeParseErrors,
  parseErrorKindLabel,
  skippedRefreshMessage,
  type CoverageGroupKey
} from '../changes/coverageHelpers'
import { FreshnessStatus } from '../changes/FreshnessStatus'
import './project-overview.css'

type OverviewGoal = ReadingOrderGoal

type OverviewDataWithCompat = ProjectOverviewData & {
  ungroupedOverview?: UngroupedOverview | null
  start_here?: (NonNullable<ProjectOverviewData['start_here']> & {
    ungroupedOverview?: UngroupedOverview | null
  })
}

const OVERVIEW_GOALS: readonly { id: OverviewGoal; label: string; rationale: string }[] = [
  {
    id: 'learn',
    label: 'Học',
    rationale: 'Ưu tiên điểm khởi động, tài liệu tổng quan và các điểm vào chính để nắm luồng kiến trúc.'
  },
  {
    id: 'debug',
    label: 'Tìm lỗi',
    rationale: 'Ưu tiên điểm chạm có lỗi phân tích, tệp vừa thay đổi và các route/nhánh xử lý dễ phát sinh sự cố.'
  },
  {
    id: 'modify',
    label: 'Sửa mã',
    rationale: 'Ưu tiên thành phần có nhiều nơi gọi, nền tảng phụ thuộc và vùng đã có kiểm thử bao phủ trước khi sửa.'
  }
]

const PREVIEW_CARD_STATUS_LABELS: Record<string, () => string> = {
  empty: () => tr('Trống'),
  unavailable: () => tr('Chưa khả dụng'),
  partial: () => tr('Một phần'),
  stale: () => tr('Cần cập nhật'),
  pending: () => tr('Đang xử lý'),
  error: () => tr('Lỗi')
}

function previewCardStatusLabel(status: string): string {
  const key = status.trim().toLowerCase()
  return PREVIEW_CARD_STATUS_LABELS[key]?.() ?? tr(status)
}

/** Gắn khoá React duy nhất cho danh sách có thể chứa mục trùng `node_id` mà không dùng chỉ số mảng. */
function withUniqueKeys<T>(items: readonly T[], baseKey: (item: T) => string): Array<{ key: string; item: T }> {
  const seen = new Map<string, number>()
  return items.map((item) => {
    const base = baseKey(item)
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return { key: count === 1 ? base : `${base}#dup${count}`, item }
  })
}

function normalizeFeatureGroups(data: OverviewDataWithCompat): FeatureGroup[] {
  const raw = data.feature_groups ?? data.start_here?.feature_groups
  return Array.isArray(raw) ? raw : []
}

function resolveExplicitUngrouped(data: OverviewDataWithCompat): UngroupedOverview | null {
  return (
    data.ungrouped_overview ??
    data.ungroupedOverview ??
    data.start_here?.ungrouped_overview ??
    data.start_here?.ungroupedOverview ??
    null
  )
}

function hasExplicitFeatureGroupsArray(data: OverviewDataWithCompat): boolean {
  return Array.isArray(data.feature_groups) || Array.isArray(data.start_here?.feature_groups)
}

function collectGroupCanonicalIds(group: FeatureGroup): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (id?: string | null) => {
    const trimmed = typeof id === 'string' ? id.trim() : ''
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  push(group.entry?.node_id ?? group.entry?.id)
  for (const ep of group.entry_points ?? []) push(ep.node_id ?? ep.id)
  for (const r of group.routes ?? []) push(r.node_id ?? r.id)
  for (const s of group.screens ?? []) push(s.node_id ?? s.id)
  for (const n of group.nodes ?? []) push(n.node_id ?? n.id)
  for (const id of group.node_ids ?? []) push(id)
  for (const id of group.shared_node_ids ?? []) push(id)
  return out
}

function edgeTypesSummary(edge: UngroupedOverviewEdge): string {
  if (Array.isArray(edge.types) && edge.types.length > 0) return edge.types.join(', ')
  if (edge.types && typeof edge.types === 'object' && !Array.isArray(edge.types)) {
    const keys = Object.keys(edge.types)
    if (keys.length > 0) return keys.join(', ')
  }
  return edge.relation ?? edge.type ?? tr('liên kết')
}

function readingOrderFromData(
  data: OverviewDataWithCompat,
  goal: OverviewGoal
): { rationale: string | null; items: OverviewReadingOrderItem[] } | null {
  const map = data.reading_orders ?? data.start_here?.reading_orders
  const raw = map?.[goal]
  if (!raw) return null
  if (Array.isArray(raw)) {
    return { rationale: null, items: raw }
  }
  const orderObj = raw as OverviewReadingOrder
  return { rationale: orderObj.rationale ?? null, items: Array.isArray(orderObj.items) ? orderObj.items : [] }
}

function rankEntriesByGoal(
  entries: readonly OverviewEntryPoint[],
  goal: OverviewGoal,
  centralFiles: readonly OverviewCentralFile[],
  parseErrorFiles: ReadonlySet<string>,
  changedFiles: ReadonlySet<string>,
  hasTests: boolean
): OverviewReadingOrderItem[] {
  const degreeByFile = new Map<string, number>()
  for (const cf of centralFiles) {
    degreeByFile.set(cf.file, Math.max(degreeByFile.get(cf.file) ?? 0, cf.degree))
  }

  const scored = entries.map((ep, idx) => {
    const id = ep.node_id ?? ep.id ?? `${ep.label}:${idx}`
    const file = ep.file ?? ''
    let priority = 50
    let rationale = ''

    if (goal === 'learn') {
      if (ep.kind === 'main' || ep.kind === 'root') priority = 0
      else if (ep.kind === 'route' || ep.kind === 'screen') priority = 10
      else if (ep.kind === 'public_api') priority = 15
      else priority = 25
      rationale = ep.detail
        ? `${ep.kind} · ${ep.detail}`
        : tr('Điểm bắt đầu đọc ({kind})', { kind: ep.kind })
    } else if (goal === 'debug') {
      const hasParseErr = file ? parseErrorFiles.has(file) : false
      const isChanged = file ? changedFiles.has(file) : false
      if (hasParseErr) {
        priority = 0
        rationale = tr('Có cảnh báo phân tích cú pháp tại tệp nguồn')
      } else if (isChanged) {
        priority = 5
        rationale = tr('Tệp có thay đổi chưa đồng bộ mới nhất')
      } else if (ep.kind === 'route' || ep.kind === 'event') {
        priority = 15
        rationale = tr('Điểm vào xử lý yêu cầu / sự kiện dễ chạm lỗi')
      } else {
        priority = 30
        rationale = tr('Kiểm tra nhánh gọi từ {kind}', { kind: ep.kind })
      }
    } else {
      const degree = file ? (degreeByFile.get(file) ?? 0) : 0
      if (degree > 0) {
        priority = Math.max(0, 20 - Math.min(degree, 20))
        rationale = tr('Tệp trung tâm ({n} liên kết){test}', {
          n: degree,
          test: hasTests ? tr(' · có bộ test đối chiếu') : ''
        })
      } else if (hasTests) {
        priority = 22
        rationale = tr('Kiểm tra phạm vi ảnh hưởng và test trước khi sửa')
      } else {
        priority = 35
        rationale = tr('Đọc callers liên quan trước khi thay đổi')
      }
    }

    return {
      ep,
      idx,
      id,
      file,
      priority,
      rationale
    }
  })

  if (goal !== 'learn') {
    scored.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority
      if (a.idx !== b.idx) return a.idx - b.idx
      const fileCmp = a.file.localeCompare(b.file)
      if (fileCmp !== 0) return fileCmp
      return a.id.localeCompare(b.id)
    })
  }

  return scored.map((s) => ({
    id: s.ep.id,
    node_id: s.ep.node_id ?? s.ep.id,
    label: s.ep.label,
    kind: s.ep.kind,
    file: s.ep.file,
    line: s.ep.line,
    revision: s.ep.revision ?? null,
    detail: s.ep.detail ?? null,
    rationale: s.rationale
  }))
}

interface OverviewBridge {
  overview?: {
    get?: (projectId: string) => Promise<ProjectOverviewData>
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
}

export interface ProjectOverviewTabProps {
  projectId: string
  projectName?: string
  revision?: number
  /** Dữ liệu truyền trực tiếp (ưu tiên dùng trong unit test hoặc preloaded state). */
  data?: ProjectOverviewData | null
  /** Thống kê độ phủ & độ mới truyền trực tiếp (tuỳ chọn; mặc định gọi `graph.stats`). */
  stats?: GraphStats | null
  /** Bộ nạp tuỳ chọn; mặc định gọi `window.nexgraph.overview.get(projectId)`. */
  loadOverview?: (projectId: string) => Promise<ProjectOverviewData>
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onOpenTab: (tabId: string) => void
  onOpenTour?: () => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExport?: (format: ViewExportFormat, data: ProjectOverviewData) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
}

const PROJECT_TYPE_LABELS: Record<ProjectKind, string> = {
  backend: 'Backend / API',
  web: 'Ứng dụng Web',
  mobile: 'Ứng dụng Di động',
  desktop: 'Ứng dụng Desktop',
  cli: 'Công cụ CLI',
  library: 'Thư viện / SDK',
  monorepo: 'Monorepo',
  unknown: 'Dự án mã nguồn'
}

const LANG_COLORS = [
  'var(--blue)',
  'var(--teal)',
  'var(--violet)',
  'var(--orange)',
  'var(--green)',
  'var(--magenta)',
  'var(--amber)'
]

const PREVIEW_TONE_BY_TAB: Record<string, { tone: string; icon: IconName }> = {
  arch: { tone: 'var(--blue)', icon: 'arch' },
  api: { tone: 'var(--teal)', icon: 'plug' },
  database: { tone: 'var(--green)', icon: 'database' },
  flows: { tone: 'var(--magenta)', icon: 'flows' },
  map: { tone: 'var(--teal)', icon: 'map' },
  graph: { tone: 'var(--violet)', icon: 'graph' },
  report: { tone: 'var(--amber)', icon: 'report' },
  upgrades: { tone: 'var(--violet)', icon: 'upgrades' },
  pages: { tone: 'var(--orange)', icon: 'pages' },
  c4: { tone: 'var(--blue)', icon: 'arch' },
  stack: { tone: 'var(--teal)', icon: 'cluster' },
  infra: { tone: 'var(--orange)', icon: 'sliders' },
  screens: { tone: 'var(--orange)', icon: 'pages' },
  history: { tone: 'var(--amber)', icon: 'history' },
  study: { tone: 'var(--green)', icon: 'spark' },
  learn: { tone: 'var(--green)', icon: 'spark' }
}

const OVERVIEW_EXPORT_FORMATS: readonly ViewExportFormat[] = ['markdown', 'csv', 'png', 'svg']

function archConfidenceToView(confidence?: string | null): ViewConfidence {
  if (confidence === 'high') return 'EXTRACTED'
  if (confidence === 'medium') return 'INFERRED'
  return 'AMBIGUOUS'
}

interface NormalizedOverview {
  projectType: ProjectKind
  projectTypeLabel: string
  languages: (OverviewLanguageStat & { pctValue: number })[]
  frameworks: string[]
  archPattern: {
    name: string
    confidence: string
    summary: string
    secondaryTags: string[]
  } | null
  health: {
    score: number
    grade: 'A' | 'B' | 'C' | 'D' | 'F'
    scopeNote: string
  } | null
  entryPoints: OverviewEntryPoint[]
  centralFiles: OverviewCentralFile[]
  previewCards: OverviewPreviewCard[]
}

function isFullArchPattern(p: ArchPattern | OverviewArchPatternSummary): p is ArchPattern {
  return 'primary_name' in p
}

function normalizeOverview(data: ProjectOverviewData): NormalizedOverview {
  const projectType = data.project_type ?? data.identity?.project_type ?? 'unknown'
  const projectTypeLabel =
    data.project_type_label ?? tr(PROJECT_TYPE_LABELS[projectType] ?? PROJECT_TYPE_LABELS.unknown)
  const rawLangs = data.languages ?? data.identity?.languages ?? []
  const languages = rawLangs.map((l) => ({
    ...l,
    pctValue: l.percent ?? l.pct ?? 0
  }))
  const frameworks = data.frameworks ?? data.identity?.frameworks ?? []
  const rawArch = data.arch_pattern ?? data.identity?.arch_pattern ?? null
  const archPattern = rawArch
    ? isFullArchPattern(rawArch)
      ? {
          name: rawArch.primary_name,
          confidence: rawArch.confidence,
          summary: rawArch.summary,
          secondaryTags: rawArch.secondary_tags
        }
      : {
          name: rawArch.label || rawArch.pattern,
          confidence: rawArch.confidence,
          summary: rawArch.summary,
          secondaryTags: []
        }
    : null

  const rawHealth =
    data.health ??
    (data.metrics.health_score != null
      ? {
          score: data.metrics.health_score,
          grade: data.metrics.health_grade ?? ('C' as const),
          scope_note: data.metrics.health_scope_note
        }
      : null)
  const scopeNote =
    data.health_scope_note ??
    rawHealth?.scope_note ??
    data.metrics.health_scope_note ??
    tr('Điểm sức khoẻ offline (5 trục: vòng phụ thuộc, độ gắn kết cụm, god nodes, module mồ côi, mã chết) tính từ đồ thị SQLite.')

  const health = rawHealth
    ? {
        score: rawHealth.score,
        grade: rawHealth.grade,
        scopeNote
      }
    : null

  const entryPoints = data.entry_points ?? data.start_here?.entry_points ?? []
  const centralFiles = data.central_files ?? data.start_here?.central_files ?? []

  return {
    projectType,
    projectTypeLabel,
    languages,
    frameworks,
    archPattern,
    health,
    entryPoints,
    centralFiles,
    previewCards: data.preview_cards
  }
}

function resolveCardTabId(card: OverviewPreviewCard): string {
  return card.tabId ?? card.tab ?? card.id ?? 'arch'
}

function escapeCsv(val: string | number | null | undefined): string {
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

/** Dựng nội dung Markdown tóm tắt hồ sơ dự án để xuất ngoại tuyến. */
export function buildOverviewMarkdown(data: ProjectOverviewData): string {
  const norm = normalizeOverview(data)
  const lines: string[] = [
    `# ${data.project_name || tr('Tổng quan dự án')}`,
    '',
    `- **${tr('Loại dự án')}:** ${norm.projectTypeLabel}`,
    `- **${tr('Framework')}:** ${norm.frameworks.length > 0 ? norm.frameworks.join(', ') : tr('Không phát hiện')}`,
    `- **${tr('Kiến trúc')}:** ${norm.archPattern?.name ?? tr('Chưa xác định')}`
  ]
  if (norm.health) {
    lines.push(
      `- **${tr('Điểm sức khoẻ')}:** ${norm.health.score}/100 (${norm.health.grade})${norm.health.scopeNote ? ` — ${norm.health.scopeNote}` : ''}`
    )
  }
  lines.push(
    '',
    `## ${tr('Chỉ số mã nguồn')}`,
    '',
    `| ${tr('Chỉ số')} | ${tr('Giá trị')} |`,
    '| --- | ---: |',
    `| ${tr('Tệp')} | ${data.metrics.files} |`,
    `| LOC | ${data.metrics.loc} |`,
    `| ${tr('Hàm / Phương thức')} | ${data.metrics.functions} |`,
    `| Endpoint API | ${data.metrics.routes} |`,
    `| ${tr('Bảng DB')} | ${data.metrics.tables} |`,
    `| ${tr('Màn hình')} | ${data.metrics.screens} |`,
    `| Tests | ${data.metrics.tests} |`
  )
  if (norm.languages.length > 0) {
    lines.push('', `## ${tr('Ngôn ngữ theo LOC')}`, '', `| ${tr('Ngôn ngữ')} | ${tr('Tệp')} | LOC | % |`, '| --- | ---: | ---: | ---: |')
    for (const lang of norm.languages) {
      lines.push(`| ${lang.language} | ${lang.files} | ${lang.loc} | ${lang.pctValue.toFixed(1)}% |`)
    }
  }
  if (norm.entryPoints.length > 0) {
    lines.push('', `## ${tr('Điểm vào chính')}`, '')
    for (const ep of norm.entryPoints) {
      lines.push(`- \`${ep.label}\` (${ep.kind}) — \`${ep.file ?? '?'}:${ep.line ?? 1}\``)
    }
  }
  if (norm.centralFiles.length > 0) {
    lines.push('', `## ${tr('Tệp trung tâm')}`, '')
    for (const cf of norm.centralFiles.slice(0, 5)) {
      lines.push(`- \`${cf.file}\` (${cf.degree} ${tr('liên kết')})`)
    }
  }
  return `${lines.join('\n')}\n`
}

/** Dựng bảng CSV ngôn ngữ và chỉ số tổng quan. */
export function buildOverviewCsv(data: ProjectOverviewData): string {
  const norm = normalizeOverview(data)
  const rows: string[][] = [
    ['section', 'key', 'files', 'loc', 'percent_or_value'],
    ['metric', 'files', String(data.metrics.files), '', String(data.metrics.files)],
    ['metric', 'loc', '', String(data.metrics.loc), String(data.metrics.loc)],
    ['metric', 'functions', '', '', String(data.metrics.functions)],
    ['metric', 'routes', '', '', String(data.metrics.routes)],
    ['metric', 'tables', '', '', String(data.metrics.tables)],
    ['metric', 'screens', '', '', String(data.metrics.screens)],
    ['metric', 'tests', '', '', String(data.metrics.tests)]
  ]
  for (const lang of norm.languages) {
    rows.push(['language', lang.language, String(lang.files), String(lang.loc), `${lang.pctValue.toFixed(1)}%`])
  }
  return `${rows.map((r) => r.map(escapeCsv).join(',')).join('\n')}\n`
}

/** Dựng SVG tóm tắt hồ sơ dự án để xuất vector ngoại tuyến. */
export function buildOverviewSvg(data: ProjectOverviewData): string {
  const norm = normalizeOverview(data)
  const title = escapeXml(data.project_name || 'NexGraph Project Overview')
  const typeLabel = escapeXml(norm.projectTypeLabel)
  const langs = norm.languages.slice(0, 6)
  const langBars = langs
    .map((l, idx) => {
      const y = 132 + idx * 24
      const w = Math.max(8, Math.round((l.pctValue / 100) * 380))
      return `<text x="24" y="${y}" font-size="12" fill="#172536">${escapeXml(l.language)} (${l.pctValue.toFixed(1)}%)</text><rect x="200" y="${y - 11}" width="${w}" height="12" rx="3" fill="#205eac" />`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="${Math.max(220, 160 + langs.length * 24)}" viewBox="0 0 640 ${Math.max(220, 160 + langs.length * 24)}"><rect width="100%" height="100%" fill="#ffffff" /><text x="24" y="36" font-size="20" font-weight="700" fill="#172536">${title}</text><text x="24" y="58" font-size="13" fill="#506176">${typeLabel} · ${data.metrics.files} files · ${data.metrics.loc} LOC · ${data.metrics.routes} routes · ${data.metrics.tables} tables</text>${langBars}</svg>`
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

/**
 * Thẻ Tổng quan dự án (M1) dựng trên ViewShell 3 tầng:
 * 1. SummaryStrip + ActionBar (Xuất, Hỏi Nex, Nhờ Nex vẽ, Ghim vào Báo cáo, Xem trong)
 * 2. Identity Card + "Bắt đầu đọc từ đâu" + Preview Cards Grid
 * 3. EvidenceDrawer chứa điểm vào & tệp trung tâm.
 */
export function ProjectOverviewTab({
  projectId,
  projectName,
  revision = 0,
  data: injectedData,
  stats: injectedStats,
  loadOverview,
  onOpenCode,
  onOpenTab,
  onOpenTour,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExport,
  onCrossLink,
  onReindex
}: ProjectOverviewTabProps) {
  const instanceId = useId()
  const [fetched, setFetched] = useState<ProjectOverviewData | null>(injectedData ?? null)
  const [fetchedStats, setFetchedStats] = useState<GraphStats | null>(injectedStats ?? null)
  const [loading, setLoading] = useState(injectedData === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [statsError, setStatsError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [pinned, setPinned] = useState(false)
  const [busyAction, setBusyAction] = useState<'export' | 'pin' | null>(null)
  const [statusNotice, setStatusNotice] = useState<Message | null>(null)
  const [actionError, setActionError] = useState<Message | null>(null)
  const [selectedCoverageGroup, setSelectedCoverageGroup] = useState<CoverageGroupKey | null>(null)
  const [refreshingGraph, setRefreshingGraph] = useState(false)
  const [refreshError, setRefreshError] = useState<Message | null>(null)
  const [selectedFeatureId, setSelectedFeatureId] = useState<string | null>(null)
  const [readingGoal, setReadingGoal] = useState<OverviewGoal>('learn')
  const [topoFallback, setTopoFallback] = useState<{ goal: OverviewGoal; items: TopoOrderItem[] } | null>(null)
  const [topoError, setTopoError] = useState<Message | null>(null)
  const statsReqRef = useRef(0)
  const refreshReqRef = useRef(0)
  const topoReqRef = useRef(0)

  const loadStats = useCallback(() => {
    if (injectedStats !== undefined) return
    const statsFn = typeof window !== 'undefined' ? window.nexgraph?.graph?.stats : undefined
    if (!statsFn) return
    const req = ++statsReqRef.current
    void statsFn(projectId)
      .then((res) => {
        if (req !== statsReqRef.current) return
        setFetchedStats(res)
        setStatsError(null)
      })
      .catch((err: unknown) => {
        if (req !== statsReqRef.current) return
        setStatsError(errorMsg(err))
      })
  }, [projectId, injectedStats])

  useEffect(() => {
    void projectId
    void revision
    void reloadSeq
    if (injectedStats !== undefined) {
      setFetchedStats(injectedStats)
      setStatsError(null)
      return
    }
    loadStats()
  }, [projectId, revision, reloadSeq, injectedStats, loadStats])

  useEffect(() => {
    void projectId
    setStatsError(null)
    setRefreshingGraph(false)
    setRefreshError(null)
    setSelectedCoverageGroup(null)
    setSelectedFeatureId(null)
    setReadingGoal('learn')
    setTopoFallback(null)
    setTopoError(null)
    setPinned(false)
    setStatusNotice(null)
    setActionError(null)
    if (injectedStats === undefined) setFetchedStats(null)
    if (injectedData === undefined) setFetched(null)
    return () => {
      statsReqRef.current++
      refreshReqRef.current++
      topoReqRef.current++
    }
  }, [projectId, injectedStats, injectedData])

  useEffect(() => {
    if (injectedStats !== undefined) return
    const onRefreshed = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId?: string; source?: string }>).detail
      if (!detail || detail.projectId !== projectId || detail.source === instanceId) return
      loadStats()
      setReloadSeq((n) => n + 1)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(GRAPH_REFRESHED_EVENT, onRefreshed)
    }
    const onEvent = typeof window !== 'undefined' ? window.nexgraph?.index?.onEvent : undefined
    const offEvent = onEvent?.((event) => {
      if (event.project_id !== projectId) return
      if (event.type === 'job_progress') {
        if (event.state === 'queued' || event.state === 'structure' || event.state === 'resolve' || event.state === 'running' || event.state === 'waiting_llm') {
          setRefreshingGraph(true)
          setRefreshError(null)
        } else if (event.state === 'cancelled') {
          refreshReqRef.current++
          setRefreshingGraph(false)
        } else if (event.state === 'error') {
          refreshReqRef.current++
          setRefreshingGraph(false)
          setRefreshError(event.message ? errorMsg(event.message) : msg('Lập chỉ mục thất bại'))
        } else if (event.state === 'done') {
          refreshReqRef.current++
          setRefreshingGraph(false)
          setRefreshError(null)
          loadStats()
          setReloadSeq((n) => n + 1)
        }
      } else if (event.type === 'graph_updated') {
        refreshReqRef.current++
        setRefreshingGraph(false)
        setRefreshError(null)
        loadStats()
        setReloadSeq((n) => n + 1)
      }
    })
    return () => {
      offEvent?.()
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(GRAPH_REFRESHED_EVENT, onRefreshed)
      }
    }
  }, [projectId, injectedStats, loadStats, instanceId])

  const handleRefreshGraph = useCallback(async () => {
    const refreshFn = typeof window !== 'undefined' ? window.nexgraph?.index?.refresh : undefined
    if (!refreshFn) {
      onReindex?.()
      return
    }
    const req = ++refreshReqRef.current
    setRefreshingGraph(true)
    setRefreshError(null)
    try {
      const res = await refreshFn(projectId)
      if (req !== refreshReqRef.current) return
      if (res?.status === 'ok') {
        loadStats()
        setReloadSeq((n) => n + 1)
        emitGraphRefreshed(projectId, instanceId)
      } else if (res?.status === 'skipped') {
        setRefreshError(skippedRefreshMessage(res.reason))
      }
    } catch (err: unknown) {
      if (req !== refreshReqRef.current) return
      setRefreshError(errorMsg(err))
    } finally {
      if (req === refreshReqRef.current) setRefreshingGraph(false)
    }
  }, [projectId, loadStats, onReindex, instanceId])

  useEffect(() => {
    void revision
    void reloadSeq
    if (injectedData !== undefined) {
      setFetched(injectedData)
      setLoading(false)
      setError(null)
      return
    }
    let alive = true
    const bridge = (typeof window !== 'undefined' ? (window.nexgraph as unknown as OverviewBridge | undefined) : undefined)
    const loader = loadOverview ?? bridge?.overview?.get
    if (!loader) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    void loader(projectId)
      .then((res) => {
        if (!alive) return
        setFetched(res)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setError(errorMsg(err))
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, revision, reloadSeq, injectedData, loadOverview])

  const data = injectedData !== undefined ? injectedData : fetched
  const extData = data as OverviewDataWithCompat | null
  const norm = useMemo(() => (data ? normalizeOverview(data) : null), [data])
  const featureGroups = useMemo(() => (extData ? normalizeFeatureGroups(extData) : []), [extData])
  const explicitUngrouped = useMemo(() => (extData ? resolveExplicitUngrouped(extData) : null), [extData])
  const explicitFeatureArray = useMemo(() => (extData ? hasExplicitFeatureGroupsArray(extData) : false), [extData])
  const hasExplicitReadingOrder = useMemo(
    () => (extData ? readingOrderFromData(extData, readingGoal) !== null : false),
    [extData, readingGoal]
  )

  useEffect(() => {
    void revision
    if (!data || hasExplicitReadingOrder) {
      setTopoFallback(null)
      setTopoError(null)
      return
    }
    const topoFn = typeof window !== 'undefined' ? window.nexgraph?.graph?.topoOrder : undefined
    if (typeof topoFn !== 'function') {
      setTopoFallback(null)
      setTopoError(null)
      return
    }
    const req = ++topoReqRef.current
    const direction: TopoOrderDirection = readingGoal === 'modify' ? 'build' : 'execution'
    setTopoError(null)
    void topoFn(projectId, direction, 24, { goal: readingGoal })
      .then((res: TopoOrderResult) => {
        if (req !== topoReqRef.current) return
        setTopoFallback({ goal: readingGoal, items: res?.items ?? [] })
        setTopoError(null)
      })
      .catch((err: unknown) => {
        if (req !== topoReqRef.current) return
        setTopoFallback(null)
        setTopoError(errorMsg(err))
      })
  }, [projectId, revision, readingGoal, data, hasExplicitReadingOrder])

  const summaryData: ViewSummaryData | undefined = useMemo(() => {
    if (!data || !norm) return undefined
    const topLang = norm.languages[0]?.language
    const metrics: ViewMetricItem[] = [
      { id: 'files', label: tr('Tệp'), value: formatNumber(data.metrics.files), tone: 'blue' },
      { id: 'loc', label: 'LOC', value: formatNumber(data.metrics.loc), tone: 'teal' },
      { id: 'functions', label: tr('Hàm'), value: formatNumber(data.metrics.functions), tone: 'violet' },
      { id: 'routes', label: 'Routes', value: formatNumber(data.metrics.routes), tone: 'blue' },
      { id: 'tables', label: tr('Bảng DB'), value: formatNumber(data.metrics.tables), tone: 'green' },
      { id: 'screens', label: tr('Màn hình'), value: formatNumber(data.metrics.screens), tone: 'orange' },
      { id: 'tests', label: 'Tests', value: formatNumber(data.metrics.tests), tone: 'amber' }
    ]
    if (norm.health) {
      metrics.push({
        id: 'health',
        label: tr('Sức khoẻ'),
        value: `${norm.health.score}/100 (${norm.health.grade})`,
        hint: norm.health.scopeNote,
        tone: norm.health.score >= 80 ? 'green' : norm.health.score >= 60 ? 'amber' : 'danger'
      })
    }
    const fwPart = norm.frameworks.length > 0 ? ` · ${norm.frameworks.slice(0, 4).join(', ')}` : ''
    const langPart = topLang ? ` · ${tr('Chính')}: ${topLang}` : ''
    return {
      title: projectName || data.project_name || tr('Tổng quan dự án'),
      description: `${norm.projectTypeLabel}${langPart}${fwPart}`,
      metrics,
      confidence: data.confidence ?? 'EXTRACTED'
    }
  }, [data, norm, projectName])

  const evidenceItems: ViewEvidenceItem[] = useMemo(() => {
    if (!data || !norm) return []
    if (data.evidence && data.evidence.length > 0) return data.evidence
    const items: ViewEvidenceItem[] = []
    for (const ep of norm.entryPoints) {
      if (!ep.file) continue
      items.push({
        id: `ep:${ep.id ?? ep.node_id ?? ep.label}`,
        file: ep.file,
        line: ep.line ?? 1,
        label: `${ep.label} (${ep.kind})`,
        snippet: ep.detail ?? undefined,
        confidence: 'EXTRACTED'
      })
    }
    for (const cf of norm.centralFiles.slice(0, 5)) {
      items.push({
        id: `cf:${cf.id ?? cf.file}`,
        file: cf.file,
        line: 1,
        label: cf.label || cf.file,
        snippet: tr('{n} liên kết', { n: cf.degree }),
        confidence: 'EXTRACTED'
      })
    }
    return items
  }, [data, norm])

  const handleExport = useCallback(
    async (format: ViewExportFormat) => {
      if (!data) return
      setBusyAction('export')
      setStatusNotice(null)
      setActionError(null)
      try {
        if (onExport) {
          await onExport(format, data)
          setStatusNotice(msg('Đã xuất hồ sơ dự án ({format}).', { format: format.toUpperCase() }))
          return
        }
        const safeName = (projectName || data.project_name || 'nexgraph-project').replace(/[^a-zA-Z0-9_-]+/g, '-')
        if (format === 'markdown') {
          triggerDownload(`${safeName}-overview.md`, buildOverviewMarkdown(data), 'text/markdown;charset=utf-8')
          setStatusNotice(msg('Đã xuất Markdown hồ sơ dự án.'))
        } else if (format === 'csv') {
          triggerDownload(`${safeName}-overview.csv`, buildOverviewCsv(data), 'text/csv;charset=utf-8')
          setStatusNotice(msg('Đã xuất CSV hồ sơ dự án.'))
        } else if (format === 'svg') {
          triggerDownload(`${safeName}-overview.svg`, buildOverviewSvg(data), 'image/svg+xml;charset=utf-8')
          setStatusNotice(msg('Đã xuất SVG hồ sơ dự án.'))
        } else if (format === 'png') {
          const bridge = (window.nexgraph as unknown as OverviewBridge | undefined)
          const saved = await bridge?.exporter?.png?.(projectId, undefined, { mode: 'overview', hiRes: true })
          if (saved) setStatusNotice(msg('Đã lưu ảnh: {path}', { path: saved }))
        }
      } catch (err: unknown) {
        setStatusNotice(null)
        setActionError(errorMsg(err))
      } finally {
        setBusyAction(null)
      }
    },
    [data, onExport, projectId, projectName]
  )

  const handlePin = useCallback(async () => {
    if (!data || !norm) return
    setBusyAction('pin')
    setActionError(null)
    try {
      const payload: CreatePinnedReportInput = {
        view_id: 'overview',
        title: `${tr('Tổng quan')}: ${projectName || data.project_name || projectId}`,
        kind: 'summary',
        data: {
          project_type: norm.projectType,
          frameworks: norm.frameworks,
          metrics: data.metrics,
          health: norm.health,
          languages: norm.languages.slice(0, 6)
        }
      }
      if (onPinReport) {
        await onPinReport(payload)
      } else {
        const bridge = (window.nexgraph as unknown as OverviewBridge | undefined)
        await bridge?.report?.pin?.(projectId, payload)
      }
      setPinned(true)
      setStatusNotice(msg('Đã ghim Tổng quan vào Báo cáo.'))
    } catch (err: unknown) {
      setStatusNotice(null)
      setActionError(errorMsg(err))
    } finally {
      setBusyAction(null)
    }
  }, [data, norm, onPinReport, projectId, projectName])

  const handleCrossLink = useCallback(
    (target: CrossLinkTarget, entity?: CrossLinkEntity) => {
      if (onCrossLink) {
        onCrossLink(target, entity)
      } else {
        onOpenTab(target)
      }
    },
    [onCrossLink, onOpenTab]
  )

  const stats = injectedStats !== undefined ? injectedStats : fetchedStats
  const freshness: GraphFreshness | null = useMemo(() => {
    if (!stats) return null
    if (
      stats.indexed_at === undefined &&
      stats.stale === undefined &&
      stats.changed_files === undefined &&
      !stats.resolution_config_changed
    ) {
      return null
    }
    return {
      indexed_at: stats.indexed_at ?? null,
      index_commit: stats.index_commit ?? null,
      head_commit: stats.head_commit ?? null,
      changed_files: stats.changed_files ?? null,
      stale: Boolean(stats.stale),
      pipeline_mismatch: stats.pipeline_mismatch,
      resolution_config_changed: stats.resolution_config_changed,
      stale_reasons: stats.stale_reasons,
      changed_file_paths: stats.changed_file_paths
    }
  }, [stats])

  const coverage = stats?.coverage ?? null
  const parseErrors = useMemo(() => normalizeParseErrors(stats?.parse_errors), [stats?.parse_errors])
  const unmappedFiles = stats?.unmapped_files ?? []
  const coveragePctText = coverage ? coveragePercentLabel(coverage) : null
  const selectedErrors = useMemo(
    () => (selectedCoverageGroup ? filterParseErrorsByGroup(parseErrors, selectedCoverageGroup) : []),
    [parseErrors, selectedCoverageGroup]
  )
  const selectedUnmapped = useMemo(() => {
    if (selectedCoverageGroup !== 'unindexed') return []
    const seen = new Set(selectedErrors.map((e) => e.file))
    return unmappedFiles.filter((f) => !seen.has(f))
  }, [selectedCoverageGroup, selectedErrors, unmappedFiles])

  const activeFeature = useMemo(() => {
    if (featureGroups.length === 0) return null
    if (selectedFeatureId) {
      const hit = featureGroups.find((g) => g.id === selectedFeatureId)
      if (hit) return hit
    }
    return featureGroups[0]
  }, [featureGroups, selectedFeatureId])

  const sharedGroupsByFeature = useMemo(() => {
    const idMap = new Map<string, string[]>()
    for (const fg of featureGroups) {
      idMap.set(fg.id, collectGroupCanonicalIds(fg))
    }
    const result = new Map<string, FeatureGroupCrossRef[]>()
    for (const fg of featureGroups) {
      if (fg.cross_references && fg.cross_references.length > 0) {
        result.set(fg.id, fg.cross_references)
        continue
      }
      const mine = new Set(idMap.get(fg.id) ?? [])
      const refs: FeatureGroupCrossRef[] = []
      for (const other of featureGroups) {
        if (other.id === fg.id) continue
        const shared = (idMap.get(other.id) ?? []).filter((nid) => mine.has(nid))
        if (shared.length > 0) {
          refs.push({ group_id: other.id, group_name: other.name, shared_node_ids: shared })
        }
      }
      result.set(fg.id, refs)
    }
    return result
  }, [featureGroups])

  const ungroupedFallback: UngroupedOverview | null = useMemo(() => {
    if (featureGroups.length > 0 || !data || !norm) return null
    if (explicitUngrouped) return explicitUngrouped
    if (explicitFeatureArray || (norm.entryPoints.length === 0 && norm.centralFiles.length === 0 && data.metrics.files > 0)) {
      const files: UngroupedOverviewFile[] = norm.centralFiles.slice(0, 5).map((cf) => ({
        file: cf.file,
        language: cf.language ?? null,
        loc: cf.loc ?? null,
        symbols: cf.symbols ?? null,
        degree: cf.degree
      }))
      return {
        reason: tr('Chưa nhận diện được nhóm chức năng rõ ràng; hiển thị các tệp đã quét và cạnh liên tệp thực tế.'),
        files,
        edges: []
      }
    }
    return null
  }, [featureGroups.length, data, norm, explicitUngrouped, explicitFeatureArray])

  const parseErrorFileSet = useMemo(() => new Set(parseErrors.map((e) => e.file)), [parseErrors])
  const changedFileSet = useMemo(() => new Set(freshness?.changed_file_paths ?? []), [freshness])

  const activeReadingOrder = useMemo(() => {
    if (!data || !norm) return { rationale: '', items: [] as OverviewReadingOrderItem[], source: 'entries' as const }
    const dedupeItems = (items: readonly OverviewReadingOrderItem[]): OverviewReadingOrderItem[] => {
      const seen = new Set<string>()
      const out: OverviewReadingOrderItem[] = []
      for (const item of items) {
        const key = `${item.label}\0${item.file ?? ''}\0${item.line ?? ''}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push(item)
      }
      return out
    }
    const goalMeta = OVERVIEW_GOALS.find((g) => g.id === readingGoal) ?? OVERVIEW_GOALS[0]
    const explicit = extData ? readingOrderFromData(extData, readingGoal) : null
    if (explicit && explicit.items.length > 0) {
      return {
        rationale: explicit.rationale || tr(goalMeta.rationale),
        items: dedupeItems(explicit.items),
        source: 'reading_orders' as const
      }
    }
    if (topoFallback && topoFallback.goal === readingGoal && topoFallback.items.length > 0) {
      const rankedTopo: OverviewReadingOrderItem[] = topoFallback.items.map((item) => ({
        id: item.id,
        node_id: item.id,
        label: item.label,
        kind: item.step_kind ?? item.kind,
        file: item.file,
        line: item.line ?? 1,
        rationale:
          item.rationale ??
          (item.in_cycle
            ? tr('Thuộc cụm phụ thuộc vòng (depth {d})', { d: item.depth })
            : tr('Thứ tự topo depth {d}', { d: item.depth })),
        score: item.score ?? null,
        depth: item.depth,
        in_cycle: item.in_cycle
      }))
      return {
        rationale: tr(goalMeta.rationale),
        items: dedupeItems(rankedTopo),
        source: 'topo' as const
      }
    }
    return {
      rationale: tr(goalMeta.rationale),
      items: dedupeItems(
        rankEntriesByGoal(
          norm.entryPoints,
          readingGoal,
          norm.centralFiles,
          parseErrorFileSet,
          changedFileSet,
          data.metrics.tests > 0
        )
      ),
      source: 'entries' as const
    }
  }, [data, norm, extData, readingGoal, topoFallback, parseErrorFileSet, changedFileSet])

  const rootRef = useRef<HTMLDivElement | null>(null)

  useEscapeLayer(ESCAPE_PRIORITY.INSPECTOR, Boolean(selectedCoverageGroup), () => setSelectedCoverageGroup(null))

  useViewShortcuts(rootRef, {
    enabled: !loading && !error,
    scopeLabel: 'Tổng quan dự án',
    onSubtabPrev: () => {
      const idx = OVERVIEW_GOALS.findIndex((g) => g.id === readingGoal)
      const prev = OVERVIEW_GOALS[(idx - 1 + OVERVIEW_GOALS.length) % OVERVIEW_GOALS.length]
      if (prev) setReadingGoal(prev.id)
    },
    onSubtabNext: () => {
      const idx = OVERVIEW_GOALS.findIndex((g) => g.id === readingGoal)
      const next = OVERVIEW_GOALS[(idx + 1) % OVERVIEW_GOALS.length]
      if (next) setReadingGoal(next.id)
    },
    onSubtabIndex: (index) => {
      const target = OVERVIEW_GOALS[index - 1]
      if (target) setReadingGoal(target.id)
    }
  })

  if (loading) {
    return (
      <ViewShell viewId="overview" title={tr('Tổng quan dự án')}>
        <CanvasState kind="loading" message={tr('Đang tổng hợp hồ sơ dự án…')} />
      </ViewShell>
    )
  }

  if (error) {
    return (
      <ViewShell viewId="overview" title={tr('Tổng quan dự án')}>
        <CanvasState kind="error" message={msgText(error)} onRetry={() => setReloadSeq((n) => n + 1)} />
      </ViewShell>
    )
  }

  const hasCoverageFiles = Boolean(
    coverage &&
    ((coverage.candidates != null && coverage.candidates > 0) ||
      coverage.included > 0 ||
      coverage.partial > 0 ||
      coverage.failed > 0 ||
      coverage.unindexed > 0)
  )
  const hasUngroupedFiles = Boolean(
    explicitUngrouped &&
    (explicitUngrouped.files.length > 0 ||
      (explicitUngrouped.total_files ?? 0) > 0 ||
      explicitUngrouped.edges.length > 0)
  )
  const isEmpty =
    !data ||
    !norm ||
    (data.metrics.files === 0 &&
      norm.languages.length === 0 &&
      norm.entryPoints.length === 0 &&
      featureGroups.length === 0 &&
      !hasUngroupedFiles &&
      !hasCoverageFiles)
  const hasNarrativeApi = typeof window !== 'undefined' && typeof window.nexgraph?.semantic?.narrative === 'function'
  const canRefreshIndex = typeof window !== 'undefined' && typeof window.nexgraph?.index?.refresh === 'function'

  // Thanh tiêu đề Workspace luôn hiện huy hiệu `✓ Đồ thị đồng bộ`; ở Overview chỉ hiện FreshnessStatus
  // khi đồ thị cần chú ý (đã cũ, chưa rõ trạng thái, đang cập nhật hoặc có lỗi) để tránh lặp đôi huy hiệu xanh.
  const showOverviewFreshness = Boolean(
    freshness && (freshness.stale || freshness.changed_files === null || refreshingGraph || refreshError)
  )

  const headerExtras = !isEmpty && (norm?.health || showOverviewFreshness) ? (
    <>
      {norm?.health && (
        <span className="po-health-pill" data-grade={norm.health.grade} title={norm.health.scopeNote}>
          <span>{tr('Điểm sức khoẻ')}:</span>
          <strong>{`${norm.health.score}/100 · ${norm.health.grade}`}</strong>
        </span>
      )}
      {showOverviewFreshness && freshness && (
        <FreshnessStatus
          freshness={freshness}
          refreshing={refreshingGraph}
          refreshError={refreshError}
          onRefresh={canRefreshIndex ? handleRefreshGraph : undefined}
          onReindex={onReindex}
          onOpenCode={(file, line) => onOpenCode(file, line)}
        />
      )}
    </>
  ) : undefined

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minWidth: 0, minHeight: 0, flex: 1 }}
    >
    <ViewShell
      viewId="overview"
      title={tr('Tổng quan dự án')}
      summary={isEmpty ? undefined : summaryData}
      headerExtra={headerExtras}
      aiSlot={
        !isEmpty && hasNarrativeApi ? (
          <NarrativeCard
            projectId={projectId}
            target="overview_narrative"
            title={tr('Tóm tắt bằng AI')}
            triggerLabel={tr('Giải thích bằng AI')}
            onOpenCode={(file, line) => onOpenCode(file, line)}
            compact
          />
        ) : undefined
      }
      exportFormats={isEmpty ? undefined : OVERVIEW_EXPORT_FORMATS}
      onExport={isEmpty ? undefined : (fmt) => void handleExport(fmt)}
      onAskNex={isEmpty ? undefined : onAskNex}
      onAskDraw={isEmpty ? undefined : onAskDraw}
      onPinReport={isEmpty ? undefined : () => void handlePin()}
      pinned={pinned}
      busyAction={busyAction}
      crossLinkTargets={['graph', 'flows', 'database', 'api', 'changes', 'history']}
      onCrossLink={handleCrossLink}
      evidence={evidenceItems}
      onOpenCode={onOpenCode}
      empty={isEmpty}
      emptyGuide={{
        title: tr('Chưa có hồ sơ tổng quan dự án'),
        reason: tr('Dự án chưa được lập chỉ mục hoặc chưa có tệp mã nguồn nào trong đồ thị SQLite.'),
        supportedItems: ['TypeScript / JS', 'Python', 'Dart / Flutter', 'Java / Kotlin', 'Go', 'C#', 'Rust', 'PHP', 'Ruby'],
        actionLabel: onReindex ? tr('Lập chỉ mục dự án') : undefined,
        onAction: onReindex,
        secondaryActionLabel: onOpenTour ? tr('Mở Tour') : undefined,
        onSecondaryAction: onOpenTour
      }}
    >
      {data && norm && !isEmpty && (
        <div className="po-root">
          {actionError && (
            <p className="po-error-banner" role="alert">
              {msgText(actionError)}
            </p>
          )}
          {statusNotice && (
            <p className="po-export-notice" role="status">
              {msgText(statusNotice)}
            </p>
          )}
          {norm.health?.scopeNote && (
            <p className="po-scope-note" title={norm.health.scopeNote}>
              {norm.health.scopeNote}
            </p>
          )}
          {statsError && (
            <p className="po-scope-note" role="status">
              {tr('Không đọc được số liệu độ phủ/độ mới: {err}', { err: msgText(statsError) })}
            </p>
          )}

          {/* Dải độ phủ lập chỉ mục & chi tiết lỗi phân tích (A03) */}
          {coverage && (
            <section className="po-panel po-coverage-panel" aria-label={tr('Độ phủ lập chỉ mục')}>
              <header className="po-panel-head">
                <div className="po-coverage-title-row">
                  <h3 className="po-panel-title">{tr('Độ phủ lập chỉ mục')}</h3>
                  <span className="po-coverage-candidates">
                    {coverage.candidates != null
                      ? tr('{n} tệp ứng viên', { n: formatNumber(coverage.candidates) })
                      : tr('Ứng viên: Chưa xác định')}
                  </span>
                  {coveragePctText !== null && (
                    <span className="po-coverage-pct">{coveragePctText}</span>
                  )}
                </div>
                <span
                  className="po-unresolved-pill"
                  title={tr('Số lời gọi chưa nối được — tách biệt hoàn toàn với tệp lỗi')}
                >
                  {tr('Tham chiếu gọi chưa nối: {n}', { n: formatNumber(coverage.unresolved_refs) })}
                </span>
              </header>

              <div className="po-coverage-strip" role="group" aria-label={tr('Nhóm trạng thái tệp')}>
                {COVERAGE_GROUPS.map((group) => {
                  const count = coverage[group.key]
                  const active = selectedCoverageGroup === group.key
                  return (
                    <button
                      key={group.key}
                      type="button"
                      className="po-coverage-chip"
                      data-tone={group.tone}
                      aria-pressed={active}
                      onClick={() => setSelectedCoverageGroup((cur) => (cur === group.key ? null : group.key))}
                    >
                      <span className="po-coverage-chip-label">{group.label()}</span>{' '}
                      <strong className="po-coverage-chip-count">{formatNumber(count)}</strong>
                    </button>
                  )
                })}
              </div>

              {selectedCoverageGroup && (
                <div className="po-coverage-drill" role="region" aria-label={tr('Danh sách tệp theo nhóm độ phủ')}>
                  <div className="po-coverage-drill-head">
                    <strong>
                      {COVERAGE_GROUPS.find((g) => g.key === selectedCoverageGroup)?.label()}:{' '}
                      {formatNumber(coverage[selectedCoverageGroup])}
                    </strong>
                    <button
                      type="button"
                      className="po-link-btn"
                      onClick={() => setSelectedCoverageGroup(null)}
                    >
                      {tr('Đóng')}
                    </button>
                  </div>

                  {selectedErrors.length > 0 || selectedUnmapped.length > 0 ? (
                    <ul className="po-error-list">
                      {selectedErrors.map((err, idx) => (
                        <li key={`${err.file}:${err.line ?? 0}:${err.kind}:${idx}`} className="po-error-row">
                          <div className="po-error-main">
                            <button
                              type="button"
                              className="po-file-btn"
                              title={err.line != null ? `${err.file}:${err.line}` : err.file}
                              onClick={() => onOpenCode(err.file, err.line ?? 1)}
                            >
                              {breakablePath(err.file)}
                              {err.line != null ? `:${err.line}` : ''}
                            </button>
                            <div className="po-error-tags">
                              <span className="po-chip">{err.language}</span>
                              <span className="po-chip">{err.phase}</span>
                              <span className="po-chip">{parseErrorKindLabel(err.kind)}</span>
                            </div>
                          </div>
                          <p className="po-error-msg">{err.message}</p>
                          {err.remediation && (
                            <p className="po-error-remediation">{tr('Hướng xử lý: {text}', { text: err.remediation })}</p>
                          )}
                        </li>
                      ))}
                      {selectedUnmapped.map((file) => (
                        <li key={`unmapped:${file}`} className="po-error-row">
                          <div className="po-error-main">
                            <button
                              type="button"
                              className="po-file-btn"
                              title={file}
                              onClick={() => onOpenCode(file, 1)}
                            >
                              {breakablePath(file)}
                            </button>
                            <span className="po-chip">{tr('Chưa có nút trong đồ thị')}</span>
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="po-scope-note">
                      {tr('Không có chi tiết lỗi phân tích cho nhóm "{group}" ({n} tệp).', {
                        group: COVERAGE_GROUPS.find((g) => g.key === selectedCoverageGroup)?.label() ?? selectedCoverageGroup,
                        n: formatNumber(coverage[selectedCoverageGroup])
                      })}
                    </p>
                  )}
                </div>
              )}
            </section>
          )}

          {/* Thẻ danh tính dự án + Mô hình kiến trúc */}
          <section className="po-identity-grid" aria-label={tr('Danh tính và kiến trúc dự án')}>
            <article className="po-panel">
              <header className="po-panel-head">
                <h3 className="po-panel-title">{tr('Danh tính & Ngôn ngữ')}</h3>
                <span className="po-type-badge">
                  <Icon name="folder" size={12} />
                  <span>{norm.projectTypeLabel}</span>
                </span>
              </header>

              {norm.languages.length > 0 ? (
                <>
                  <div
                    className="po-lang-bar"
                    role="img"
                    aria-label={tr('Tỉ lệ LOC theo ngôn ngữ: {summary}', {
                      summary: norm.languages.map((l) => `${l.language} ${l.pctValue.toFixed(1)}%`).join(', ')
                    })}
                  >
                    {norm.languages.map((lang, idx) => (
                      <span
                        key={lang.language}
                        className="po-lang-seg"
                        style={{
                          width: `${Math.max(lang.pctValue, 1)}%`,
                          background: LANG_COLORS[idx % LANG_COLORS.length]
                        }}
                        title={`${lang.language}: ${lang.pctValue.toFixed(1)}% (${formatNumber(lang.loc)} LOC · ${lang.files} ${tr('tệp')})`}
                      />
                    ))}
                  </div>
                  <ul className="po-lang-legend">
                    {norm.languages.map((lang, idx) => (
                      <li key={lang.language} className="po-lang-item">
                        <span
                          className="po-lang-swatch"
                          style={{ background: LANG_COLORS[idx % LANG_COLORS.length] }}
                          aria-hidden="true"
                        />
                        <span>{lang.language}</span>
                        <span className="po-lang-pct">{`${lang.pctValue.toFixed(1)}%`}</span>
                        <span className="po-lang-meta">{`(${formatNumber(lang.loc)} LOC)`}</span>
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <p className="po-scope-note">{tr('Chưa có thống kê LOC theo ngôn ngữ.')}</p>
              )}

              {norm.frameworks.length > 0 && (
                <div className="po-chips" aria-label={tr('Framework phát hiện được')}>
                  {norm.frameworks.map((fw) => (
                    <span key={fw} className="po-chip is-framework">
                      {fw}
                    </span>
                  ))}
                </div>
              )}
            </article>

            <article className="po-panel">
              <header className="po-panel-head">
                <h3 className="po-panel-title">{tr('Mô hình kiến trúc')}</h3>
                {norm.archPattern && (
                  <ConfidenceBadge confidence={archConfidenceToView(norm.archPattern.confidence)} />
                )}
              </header>
              {norm.archPattern ? (
                <>
                  <p className="po-arch-name">{norm.archPattern.name}</p>
                  {norm.archPattern.summary && (
                    <p className="po-arch-summary">{norm.archPattern.summary}</p>
                  )}
                  {norm.archPattern.secondaryTags.length > 0 && (
                    <div className="po-chips">
                      {norm.archPattern.secondaryTags.map((tag) => (
                        <span key={tag} className="po-chip">
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="po-arch-links">
                    <button type="button" className="po-link-btn" onClick={() => onOpenTab('arch')}>
                      <Icon name="arch" size={13} />
                      <span>{tr('Mở Kiến trúc')}</span>
                    </button>
                    <button type="button" className="po-link-btn" onClick={() => onOpenTab('c4')}>
                      <Icon name="cluster" size={13} />
                      <span>{tr('Xem Mô hình')}</span>
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p className="po-arch-summary">
                    {tr('Chưa đủ tín hiệu phân tầng để kết luận mô hình kiến trúc.')}
                  </p>
                  <div className="po-arch-links">
                    <button type="button" className="po-link-btn" onClick={() => onOpenTab('arch')}>
                      <Icon name="arch" size={13} />
                      <span>{tr('Mở Kiến trúc')}</span>
                    </button>
                  </div>
                </>
              )}
            </article>
          </section>

          {/* Chức năng chính (A01) — luôn đứng trước danh sách điểm vào; fallback ungroupedOverview khi vắng nhóm */}
          {featureGroups.length > 0 && activeFeature && (
            <section className="po-panel po-features-panel" aria-label={tr('Chức năng chính')}>
              <header className="po-panel-head">
                <div>
                  <h3 className="po-panel-title">{tr('Chức năng chính')}</h3>
                  <p className="po-scope-note">
                    {tr('Chọn một chức năng để xem điểm vào, luồng, bảng DB liên kết thật và lý do phân nhóm.')}
                  </p>
                </div>
                <span className="po-row-badge">
                  {tr('{n} chức năng', { n: formatNumber(featureGroups.length) })}
                </span>
              </header>

              <div className="po-features-layout">
                <div className="po-feature-cards" role="list" aria-label={tr('Danh sách chức năng chính')}>
                  {featureGroups.map((fg) => {
                    const selected = fg.id === activeFeature.id
                    const groupEntries = fg.entry_points ?? (fg.entry ? [fg.entry] : [])
                    const groupTables = fg.db_edges ?? fg.tables ?? []
                    return (
                      <button
                        key={fg.id}
                        type="button"
                        className={`po-feature-card${selected ? ' is-selected' : ''}`}
                        aria-pressed={selected}
                        onClick={() => setSelectedFeatureId(fg.id)}
                      >
                        <div className="po-feature-card-head">
                          <strong className="po-feature-card-title">{fg.name}</strong>
                          {fg.package && <span className="po-chip">{fg.package}</span>}
                        </div>
                        {(fg.summary || fg.rationale) && (
                          <p className="po-feature-card-summary">{fg.summary || fg.rationale}</p>
                        )}
                        <div className="po-feature-card-meta">
                          <span>{tr('{n} điểm vào', { n: groupEntries.length })}</span>
                          <span>
                            {groupTables.length > 0
                              ? tr('{n} bảng DB', { n: groupTables.length })
                              : tr('DB: Chưa xác định')}
                          </span>
                          {typeof fg.file_count === 'number' && (
                            <span>{tr('{n} tệp', { n: fg.file_count })}</span>
                          )}
                        </div>
                      </button>
                    )
                  })}
                </div>

                <div className="po-feature-detail" role="region" aria-label={tr('Chi tiết chức năng')}>
                  {(() => {
                    const rawEntries: FeatureGroupEntryRef[] = [
                      ...(activeFeature.entry ? [activeFeature.entry] : []),
                      ...(activeFeature.entry_points ?? [])
                    ]
                    const seenEntryKeys = new Set<string>()
                    const entries: FeatureGroupEntryRef[] = []
                    for (const ep of rawEntries) {
                      const k = ep.node_id ?? ep.id ?? `${ep.label}:${ep.file ?? ''}:${ep.line ?? ''}`
                      if (seenEntryKeys.has(k)) continue
                      seenEntryKeys.add(k)
                      entries.push(ep)
                    }
                    const rawBaseFlows: FeatureGroupFlowRef[] = [
                      ...(activeFeature.flow ? [activeFeature.flow] : []),
                      ...(activeFeature.flows ?? [])
                    ]
                    const baseFlows: FeatureGroupFlowRef[] = []
                    const seenFlowKeys = new Set<string>()
                    const seenFlowIds = new Set<string>()
                    for (const fl of rawBaseFlows) {
                      const fid = fl.flow_id ?? fl.id
                      const k = fid !== undefined && fid !== null ? `id:${String(fid)}` : `lbl:${fl.name ?? fl.label ?? ''}:${fl.file ?? ''}:${fl.line ?? ''}`
                      if (seenFlowKeys.has(k)) continue
                      seenFlowKeys.add(k)
                      if (fid !== undefined && fid !== null) seenFlowIds.add(String(fid))
                      baseFlows.push(fl)
                    }
                    const flows: FeatureGroupFlowRef[] = [
                      ...baseFlows,
                      ...(activeFeature.flow_ids ?? [])
                        .filter((fid) => Number.isFinite(fid) && !seenFlowIds.has(String(fid)))
                        .map((fid) => ({ id: fid, flow_id: fid, name: tr('Luồng #{n}', { n: fid }) }))
                    ]
                    const routes = activeFeature.routes ?? []
                    const screens = activeFeature.screens ?? []
                    const rawDbEdges: FeatureGroupDbEdge[] = [
                      ...(activeFeature.db_edges ?? []),
                      ...(activeFeature.tables ?? []).map((t) =>
                        typeof t === 'string' ? { table: t, name: t } : t
                      )
                    ]
                    const seenDbKeys = new Set<string>()
                    const dbEdges: FeatureGroupDbEdge[] = []
                    for (const db of rawDbEdges) {
                      const tblName = db.full_name ?? db.table ?? db.name ?? String(db.id ?? '')
                      const dbFile = db.source_file ?? db.file ?? ''
                      const k = `${tblName}:${dbFile}:${db.line ?? 0}`
                      if (seenDbKeys.has(k)) continue
                      seenDbKeys.add(k)
                      dbEdges.push(db)
                    }
                    const crossRefs = sharedGroupsByFeature.get(activeFeature.id) ?? []
                    const canonicalIds = collectGroupCanonicalIds(activeFeature)

                    return (
                      <>
                        <div className="po-feature-detail-head">
                          <div>
                            <h4 className="po-feature-detail-title">{activeFeature.name}</h4>
                            {activeFeature.package && (
                              <span className="po-lang-meta">{tr('Gói')}: {activeFeature.package}</span>
                            )}
                          </div>
                          {activeFeature.confidence && (
                            <ConfidenceBadge confidence={archConfidenceToView(activeFeature.confidence)} />
                          )}
                        </div>

                        {activeFeature.rationale && (
                          <p className="po-feature-rationale">
                            <strong>{tr('Lý do phân nhóm')}:</strong> {activeFeature.rationale}
                          </p>
                        )}

                        <div className="po-feature-detail-grid">
                          <div className="po-feature-detail-block">
                            <h5 className="po-subhead">{tr('Điểm vào & Ký hiệu')}</h5>
                            {entries.length > 0 || screens.length > 0 ? (
                              <ul className="po-list">
                                {withUniqueKeys(entries, (ep) => ep.node_id ?? ep.id ?? `${ep.label}:${ep.file ?? ''}:${ep.line ?? ''}`).map(({ key, item: ep }) => {
                                  const canonicalId = ep.node_id ?? ep.id ?? null
                                  return (
                                    <li
                                      key={key}
                                      className="po-row"
                                      data-node-id={canonicalId ?? undefined}
                                    >
                                      <div className="po-row-main">
                                        <span className="po-row-title">{ep.label}</span>
                                        {ep.file && (
                                          <button
                                            type="button"
                                            className="po-file-btn"
                                            onClick={() => onOpenCode(ep.file as string, ep.line ?? 1)}
                                          >
                                            {breakablePath(ep.file)}:{ep.line ?? 1}
                                          </button>
                                        )}
                                        {canonicalId && (
                                          <code className="po-node-id-pill">{canonicalId}</code>
                                        )}
                                      </div>
                                      {ep.kind && <span className="po-row-badge">{ep.kind}</span>}
                                    </li>
                                  )
                                })}
                                {withUniqueKeys(screens, (sc) => sc.node_id ?? sc.id ?? `${sc.label}:${sc.file ?? ''}`).map(({ key, item: sc }) => {
                                  const canonicalId = sc.node_id ?? sc.id ?? null
                                  return (
                                    <li
                                      key={key}
                                      className="po-row"
                                      data-node-id={canonicalId ?? undefined}
                                    >
                                      <div className="po-row-main">
                                        <span className="po-row-title">{sc.label}</span>
                                        {sc.file && (
                                          <button
                                            type="button"
                                            className="po-file-btn"
                                            onClick={() => onOpenCode(sc.file as string, sc.line ?? 1)}
                                          >
                                            {breakablePath(sc.file)}:{sc.line ?? 1}
                                          </button>
                                        )}
                                        {canonicalId && (
                                          <code className="po-node-id-pill">{canonicalId}</code>
                                        )}
                                      </div>
                                      <span className="po-row-badge">screen</span>
                                    </li>
                                  )
                                })}
                              </ul>
                            ) : (
                              <p className="po-scope-note">{tr('Chưa xác định')}</p>
                            )}
                          </div>

                          <div className="po-feature-detail-block">
                            <h5 className="po-subhead">{tr('Luồng & Route')}</h5>
                            {flows.length > 0 || routes.length > 0 ? (
                              <ul className="po-list">
                                {withUniqueKeys(flows, (fl) => `flow:${String(fl.flow_id ?? fl.id ?? fl.name ?? fl.label ?? fl.file ?? '')}`).map(({ key, item: fl }) => {
                                  const fid = fl.flow_id ?? fl.id
                                  const label = fl.name ?? fl.label ?? tr('Luồng #{n}', { n: String(fid ?? key) })
                                  return (
                                    <li key={key} className="po-row">
                                      <div className="po-row-main">
                                        <span className="po-row-title">{label}</span>
                                        {fl.file && (
                                          <button
                                            type="button"
                                            className="po-file-btn"
                                            onClick={() => onOpenCode(fl.file as string, fl.line ?? 1)}
                                          >
                                            {breakablePath(fl.file)}:{fl.line ?? 1}
                                          </button>
                                        )}
                                      </div>
                                      <button
                                        type="button"
                                        className="po-link-btn"
                                        onClick={() =>
                                          handleCrossLink('flows', { kind: 'flow', id: String(fid ?? label), label })
                                        }
                                      >
                                        <span>{fl.steps ? tr('{n} bước', { n: fl.steps }) : tr('Mở Luồng')}</span>
                                      </button>
                                    </li>
                                  )
                                })}
                                {withUniqueKeys(routes, (rt) => {
                                  const rid = rt.node_id ?? rt.id ?? `${rt.method ?? 'ANY'}:${rt.path ?? ''}:${rt.file ?? ''}:${rt.line ?? ''}`
                                  return `route:${rid}`
                                }).map(({ key, item: rt }) => {
                                  const rid = rt.node_id ?? rt.id ?? `${rt.method ?? 'ANY'}:${rt.path ?? ''}`
                                  const title = [rt.method, rt.path].filter(Boolean).join(' ') || rt.label || rid
                                  return (
                                    <li key={key} className="po-row" data-node-id={rt.node_id ?? rt.id ?? undefined}>
                                      <div className="po-row-main">
                                        <span className="po-row-title">{title}</span>
                                        {rt.file && (
                                          <button
                                            type="button"
                                            className="po-file-btn"
                                            onClick={() => onOpenCode(rt.file as string, rt.line ?? 1)}
                                          >
                                            {breakablePath(rt.file)}:{rt.line ?? 1}
                                          </button>
                                        )}
                                      </div>
                                      <span className="po-row-badge">route</span>
                                    </li>
                                  )
                                })}
                              </ul>
                            ) : (
                              <p className="po-scope-note">{tr('Chưa xác định')}</p>
                            )}
                          </div>

                          <div className="po-feature-detail-block">
                            <h5 className="po-subhead">{tr('Cơ sở dữ liệu (cạnh thật)')}</h5>
                            {dbEdges.length > 0 ? (
                              <ul className="po-list">
                                {withUniqueKeys(dbEdges, (db) => {
                                  const tblName = db.full_name ?? db.table ?? db.name ?? String(db.id ?? '')
                                  const dbFile = db.source_file ?? db.file ?? ''
                                  return `db:${tblName}:${dbFile}:${db.line ?? 0}`
                                }).map(({ key, item: db }) => {
                                  const tblName = db.full_name ?? db.table ?? db.name ?? String(db.id ?? key)
                                  const opsLabel =
                                    db.ops && db.ops.length > 0
                                      ? db.ops.join(', ')
                                      : (db.op ?? db.relation ?? 'DB')
                                  const dbFile = db.source_file ?? db.file
                                  return (
                                    <li key={key} className="po-row">
                                      <div className="po-row-main">
                                        <span className="po-row-title">{tblName}</span>
                                        {dbFile && (
                                          <button
                                            type="button"
                                            className="po-file-btn"
                                            onClick={() => onOpenCode(dbFile, db.line ?? 1)}
                                          >
                                            {breakablePath(dbFile)}:{db.line ?? 1}
                                          </button>
                                        )}
                                      </div>
                                      <span className="po-row-badge">{opsLabel}</span>
                                    </li>
                                  )
                                })}
                              </ul>
                            ) : (
                              <p className="po-scope-note">{tr('Chưa xác định')}</p>
                            )}
                          </div>
                        </div>

                        {(crossRefs.length > 0 || canonicalIds.length > 0) && (
                          <div className="po-feature-crossrefs">
                            {crossRefs.length > 0 && (
                              <div className="po-chips">
                                <span className="po-lang-meta">{tr('Dùng chung nút với')}:</span>
                                {withUniqueKeys(crossRefs, (ref) => ref.group_id).map(({ key, item: ref }) => (
                                  <button
                                    key={key}
                                    type="button"
                                    className="po-link-btn"
                                    onClick={() => setSelectedFeatureId(ref.group_id)}
                                  >
                                    <span>{ref.group_name}</span>
                                    {ref.shared_node_ids && ref.shared_node_ids.length > 0 && (
                                      <code className="po-node-id-pill">{ref.shared_node_ids[0]}</code>
                                    )}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    )
                  })()}
                </div>
              </div>
            </section>
          )}

          {featureGroups.length === 0 && ungroupedFallback && (
            <section className="po-panel po-ungrouped-panel" aria-label={tr('Tổng quan chưa phân nhóm (ungroupedOverview)')}>
              <header className="po-panel-head">
                <div>
                  <h3 className="po-panel-title">{tr('Chức năng chính · Tổng quan tệp & liên kết')}</h3>
                  {ungroupedFallback.reason && (
                    <p className="po-scope-note">{ungroupedFallback.reason}</p>
                  )}
                </div>
                <span className="po-row-badge">
                  {tr('{f} tệp · {e} cạnh', {
                    f: formatNumber(ungroupedFallback.total_files ?? ungroupedFallback.files.length),
                    e: formatNumber(ungroupedFallback.total_edges ?? ungroupedFallback.edges.length)
                  })}
                </span>
              </header>

              <div className="po-reading-grid">
                <div>
                  <h4 className="po-subhead">{tr('Tệp đã quét')}</h4>
                  {ungroupedFallback.files.length > 0 ? (
                    <ul className="po-list">
                      {withUniqueKeys(ungroupedFallback.files, (item) => (typeof item === 'string' ? item : item.file)).map(({ key, item }) => {
                        const fileObj = typeof item === 'string' ? { file: item } : item
                        return (
                          <li key={key} className="po-row">
                            <div className="po-row-main">
                              <button
                                type="button"
                                className="po-file-btn"
                                onClick={() => onOpenCode(fileObj.file, 1)}
                              >
                                {breakablePath(fileObj.file)}
                              </button>
                              {(fileObj.language || fileObj.symbols != null || fileObj.loc != null) && (
                                <span className="po-lang-meta">
                                  {[
                                    fileObj.language,
                                    fileObj.loc != null ? `${formatNumber(fileObj.loc)} LOC` : null,
                                    fileObj.symbols != null ? tr('{n} ký hiệu', { n: fileObj.symbols }) : null
                                  ]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </span>
                              )}
                            </div>
                            {fileObj.degree != null && (
                              <span className="po-row-badge">{tr('{n} liên kết', { n: fileObj.degree })}</span>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  ) : (
                    <p className="po-scope-note">{tr('Chưa có tệp mã nguồn trong phạm vi quét.')}</p>
                  )}
                </div>

                <div>
                  <h4 className="po-subhead">{tr('Cạnh liên tệp thực tế')}</h4>
                  {ungroupedFallback.edges.length > 0 ? (
                    <ul className="po-list">
                      {withUniqueKeys(ungroupedFallback.edges, (edge) => {
                        const src = edge.source_file ?? edge.source ?? ''
                        const dst = edge.target_file ?? edge.target ?? ''
                        return `${src}->${dst}:${edgeTypesSummary(edge)}`
                      }).map(({ key, item: edge }) => {
                        const src = edge.source_file ?? edge.source ?? ''
                        const dst = edge.target_file ?? edge.target ?? ''
                        const label = edgeTypesSummary(edge)
                        return (
                          <li key={key} className="po-row">
                            <div className="po-row-main">
                              <div className="po-edge-pair">
                                {src && (
                                  <button
                                    type="button"
                                    className="po-file-btn"
                                    onClick={() => onOpenCode(src, edge.line ?? 1)}
                                  >
                                    {breakablePath(src)}
                                  </button>
                                )}
                                <span className="po-lang-meta" aria-hidden="true">→</span>
                                {dst && (
                                  <button
                                    type="button"
                                    className="po-file-btn"
                                    onClick={() => onOpenCode(dst, 1)}
                                  >
                                    {breakablePath(dst)}
                                  </button>
                                )}
                              </div>
                            </div>
                            <span className="po-row-badge">
                              {edge.count != null ? `${label} (${edge.count})` : label}
                            </span>
                          </li>
                        )
                      })}
                    </ul>
                  ) : (
                    <p className="po-scope-note">{tr('Chưa có cạnh liên tệp trong đồ thị.')}</p>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* Bắt đầu đọc từ đâu + bộ chọn mục tiêu A02 */}
          <section className="po-panel" aria-label={tr('Bắt đầu đọc từ đâu')}>
            <header className="po-panel-head">
              <div className="po-reading-title-group">
                <h3 className="po-panel-title">{tr('Bắt đầu đọc từ đâu')}</h3>
                <div className="po-goal-selector" role="group" aria-label={tr('Bắt đầu đọc theo mục tiêu')}>
                  {OVERVIEW_GOALS.map((goal) => {
                    const active = readingGoal === goal.id
                    return (
                      <button
                        key={goal.id}
                        type="button"
                        className={`po-goal-btn${active ? ' is-active' : ''}`}
                        aria-pressed={active}
                        onClick={() => setReadingGoal(goal.id)}
                      >
                        {tr(goal.label)}
                      </button>
                    )
                  })}
                </div>
              </div>
              {onOpenTour && (
                <button type="button" className="po-link-btn" onClick={onOpenTour}>
                  <Icon name="flows" size={13} />
                  <span>{tr('Mở Tour')}</span>
                </button>
              )}
            </header>

            {activeReadingOrder.rationale && (
              <p className="po-goal-rationale">{activeReadingOrder.rationale}</p>
            )}
            {topoError && !hasExplicitReadingOrder && (
              <p role="alert" className="po-error-banner">
                {tr('Không tải được thứ tự đọc từ engine: {error}', { error: msgText(topoError) })}
              </p>
            )}

            <div className="po-reading-grid">
              <div>
                <h4 className="po-subhead">{tr('Điểm vào thực thi')}</h4>
                {activeReadingOrder.items.length > 0 ? (
                  <ul className="po-list">
                    {withUniqueKeys(activeReadingOrder.items, (item) => item.node_id ?? item.id ?? `${item.label}:${item.file ?? ''}`).map(({ key, item }) => {
                      const canonicalId = item.node_id ?? item.id ?? null
                      const kindLabel = item.step_kind ?? item.kind ?? 'entry'
                      return (
                        <li
                          key={key}
                          className="po-row"
                          data-node-id={canonicalId ?? undefined}
                        >
                          <div className="po-row-main">
                            <span className="po-row-title" title={item.detail ?? item.label}>
                              {item.label}
                            </span>
                            {item.file && (
                              <button
                                type="button"
                                className="po-file-btn"
                                title={`${item.file}:${item.line ?? 1}`}
                                onClick={() => onOpenCode(item.file as string, item.line ?? 1)}
                              >
                                {breakablePath(item.file)}:{item.line ?? 1}
                              </button>
                            )}
                            {item.revision && (
                              <span className="po-lang-meta" title={item.revision}>
                                {item.revision}
                              </span>
                            )}
                            {item.rationale && readingGoal !== 'learn' && (
                              <span className="po-lang-meta">{item.rationale}</span>
                            )}
                          </div>
                          <span className="po-row-badge">{kindLabel}</span>
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="po-scope-note">{tr('Chưa phát hiện điểm vào rõ ràng.')}</p>
                )}
              </div>

              <div>
                <h4 className="po-subhead">{tr('Top 5 tệp trung tâm')}</h4>
                {norm.centralFiles.length > 0 ? (
                  <ul className="po-list">
                    {withUniqueKeys(norm.centralFiles.slice(0, 5), (cf) => cf.id ?? cf.file).map(({ key, item: cf }) => (
                      <li key={key} className="po-row">
                        <div className="po-row-main">
                          <button
                            type="button"
                            className="po-file-btn"
                            title={cf.file}
                            onClick={() => onOpenCode(cf.file, 1)}
                          >
                            {breakablePath(cf.file)}
                          </button>
                          {(cf.community || cf.language) && (
                            <span className="po-lang-meta">{cf.community ?? cf.language}</span>
                          )}
                        </div>
                        <span className="po-row-badge">
                          {tr('{n} liên kết', { n: cf.degree })}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="po-scope-note">{tr('Chưa có tệp trung tâm nổi bật.')}</p>
                )}
              </div>
            </div>
          </section>

          {/* Lưới thẻ xem trước các góc nhìn */}
          {norm.previewCards.length > 0 && (
            <section aria-label={tr('Các góc nhìn phân tích')}>
              <h3 className="po-subhead">{tr('Khám phá nhanh các góc nhìn')}</h3>
              <div className="po-preview-grid">
                {norm.previewCards.map((card) => {
                  const tabId = resolveCardTabId(card)
                  const title = card.title ?? card.label ?? tabId
                  const description = card.description ?? card.summary
                  const visual = PREVIEW_TONE_BY_TAB[tabId] ?? { tone: 'var(--blue)', icon: 'graph' as IconName }
                  return (
                    <button
                      key={tabId}
                      type="button"
                      className="po-preview-card"
                      style={{ '--po-card-tone': visual.tone } as CSSProperties}
                      disabled={card.available === false}
                      onClick={() => onOpenTab(tabId)}
                    >
                      <div className="po-preview-head">
                        <Icon name={visual.icon} size={15} />
                        <span className="po-preview-title">{title}</span>
                        {card.count != null && (
                          <span className="po-preview-count">{formatNumber(card.count)}</span>
                        )}
                      </div>
                      {description && <p className="po-preview-desc">{description}</p>}
                      {card.status && card.status !== 'ready' && (
                        <span className="po-preview-status">{previewCardStatusLabel(card.status)}</span>
                      )}
                    </button>
                  )
                })}
              </div>
            </section>
          )}
        </div>
      )}
    </ViewShell>
    </div>
  )
}
