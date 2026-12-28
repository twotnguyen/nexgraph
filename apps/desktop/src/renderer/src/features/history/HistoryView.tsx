import type {
  ArchDelta,
  ArchDeltaOptions,
  ArchSnapshotSummary,
  LessonEntry,
  Lessons,
  MemoryItem,
  MemoryKind,
  MemoryQuery,
  MemoryRecall
} from '@nexgraph/contracts/graph-types'
import type { CochangeResult } from '@nexgraph/contracts/m4-review'
import type {
  GitBusFactorArea,
  GitChangeCouplingPair,
  GitCommitItem,
  GitHistoryData,
  GitHotspotItem
} from '@nexgraph/contracts/m4-views'
import type {
  CreatePinnedReportInput,
  CrossLinkEntity,
  CrossLinkTarget,
  ViewEvidenceItem,
  ViewExportFormat,
  ViewSummaryData
} from '@nexgraph/contracts/view-shell'
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatDate, formatNumber, getLocale } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import { CanvasState } from '../../shared/ui/CanvasState'
import { Icon } from '../../shared/ui/icons'
import { breakablePath, type ViewAskContext, ViewShell } from '../../shared/ui/ViewShell'
import { CochangePartnerList } from '../changes/CochangePartnerList'
import { BranchPicker } from '../git/BranchPicker'
import { ArchDeltaCompareView, type ArchDeltaRefOption, type ArchDeltaScopeOption } from './ArchDeltaCompareView'
import './history-view.css'

export type HistorySubView = 'timeline' | 'hotspots' | 'bus_factor' | 'coupling' | 'rewind' | 'compare' | 'memory' | 'lessons'

export type HistoryLoadOptions = {
  maxCommits?: number
  lang?: 'vi' | 'en'
  scope?: string
  window?: string
}

export type BiTemporalMemoryRecord = MemoryItem & {
  valid_at_unknown?: boolean
}

export interface LessonsEvidenceEntry {
  question: string
  date: string
  outcome: string
}

export interface LessonsWithProvenance extends Lessons {
  by_community?: Record<string, unknown>
  evidence?: Record<string, LessonsEvidenceEntry[]>
  independent_sources?: number
}

interface HistoryBridge {
  history?: {
    get?: (projectId: string, opts?: HistoryLoadOptions) => Promise<GitHistoryData>
  }
  arch?: {
    delta?: (projectId: string, opts?: ArchDeltaOptions) => Promise<ArchDelta>
  }
  git?: {
    archDelta?: (projectId: string, opts?: ArchDeltaOptions) => Promise<ArchDelta>
    hotspots?: (projectId: string, opts?: HistoryLoadOptions) => Promise<GitHistoryData>
    cochangePartners?: (projectId: string, opts?: { scope?: string; window?: string }) => Promise<CochangeResult>
  }
  memory?: {
    recall?: (projectId: string, query: MemoryQuery) => Promise<MemoryRecall>
    recallBiTemporal?: (projectId: string, query: MemoryQuery) => Promise<MemoryRecall>
    lessons?: (projectId: string) => Promise<LessonsWithProvenance>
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

export interface HistoryViewProps {
  projectId: string
  projectName?: string
  revision?: number
  initialSubView?: HistorySubView
  /** Dữ liệu truyền trực tiếp cho unit test hoặc preloaded state. */
  data?: GitHistoryData | null
  /** Dữ liệu đồng thay đổi (`missing_partners`) truyền trực tiếp cho test hoặc preloaded state (G03). */
  cochangeData?: CochangeResult | null
  /** Dữ liệu trí nhớ hai trục truyền trực tiếp cho test hoặc preloaded state (H07). */
  memoryData?: MemoryRecall | null
  /** Dữ liệu bài học truyền trực tiếp cho test hoặc preloaded state (H08). */
  lessonsData?: LessonsWithProvenance | null
  /** Bộ nạp lịch sử Git tuỳ chọn; mặc định gọi `window.nexgraph.history.get(projectId)`. */
  loadHistory?: (projectId: string, opts?: HistoryLoadOptions) => Promise<GitHistoryData>
  /** Bộ nạp delta kiến trúc giữa hai mốc snapshot/commit cho chế độ Tua lại & So sánh 2 mốc. */
  loadDelta?: (projectId: string, opts?: ArchDeltaOptions) => Promise<ArchDelta>
  /** Bộ nạp trí nhớ hai trục tuỳ chọn; mặc định gọi `window.nexgraph.memory.recall`. */
  loadMemory?: (projectId: string, query: MemoryQuery) => Promise<MemoryRecall>
  /** Bộ nạp bài học tuỳ chọn; mặc định gọi `window.nexgraph.memory.lessons`. */
  loadLessons?: (projectId: string) => Promise<LessonsWithProvenance>
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onOpenTab?: (tabId: string) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExport?: (format: ViewExportFormat, data: GitHistoryData) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
}

const HISTORY_EXPORT_FORMATS: readonly ViewExportFormat[] = ['markdown', 'csv', 'svg', 'png']
const HISTORY_SUBVIEWS: readonly HistorySubView[] = ['timeline', 'hotspots', 'bus_factor', 'coupling', 'rewind', 'compare', 'memory', 'lessons']

const SUPPORTED_GIT_ITEMS = ['Git >= 2.20', '.git/', 'git log -z', 'anh_chup_kien_truc']

function toDateValue(ts: number | string): Date {
  if (typeof ts === 'string') return new Date(ts)
  // Giá trị < 1e12 là epoch giây (graph.db / git); >= 1e12 là epoch mili-giây.
  const ms = ts > 0 && ts < 1_000_000_000_000 ? ts * 1000 : ts
  return new Date(ms)
}

function formatCommitWhen(ts: number | string): string {
  const d = toDateValue(ts)
  if (Number.isNaN(d.getTime())) return String(ts)
  return formatDate(d, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function shortSha(sha: string, explicit?: string): string {
  if (explicit) return explicit
  return sha.length > 7 ? sha.slice(0, 7) : sha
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

function heatTone(ratio: number): 'low' | 'mid' | 'high' | 'critical' {
  if (ratio >= 0.75) return 'critical'
  if (ratio >= 0.5) return 'high'
  if (ratio >= 0.25) return 'mid'
  return 'low'
}

/** Sinh tài liệu Markdown tổng hợp Lịch sử Git, Hotspot, Bus Factor & Change Coupling. */
export function buildHistoryMarkdown(data: GitHistoryData): string {
  const sortedHotspots = [...data.hotspots].sort((a, b) => b.score - a.score)
  const atRiskAreas = data.bus_factor.filter((a) => a.at_risk || a.primary_share_pct > 75)
  const lines: string[] = [
    `# ${tr('Lịch sử Git & Tiến hoá kiến trúc')}`,
    '',
    `- **${tr('Tổng commit')}:** ${data.stats?.total_commits ?? data.commits.length}`,
    `- **${tr('Hotspot')}:** ${sortedHotspots.length}`,
    `- **${tr('Khu vực rủi ro Bus Factor')}:** ${atRiskAreas.length}`,
    `- **${tr('Cặp tệp đồng biến động')}:** ${data.change_coupling.length}`,
    ''
  ]

  if (sortedHotspots.length > 0) {
    lines.push(
      `## ${tr('Heatmap Hotspot (tần suất × độ phức tạp)')}`,
      '',
      '| Tệp | Commit | Độ phức tạp | Điểm nóng | Tác giả chính |',
      '| --- | ---: | ---: | ---: | --- |'
    )
    for (const h of sortedHotspots.slice(0, 30)) {
      lines.push(
        `| \`${h.file}\` | ${h.commits} | ${h.complexity} | ${h.score} | ${h.primary_author ?? '—'} |`
      )
    }
    lines.push('')
  }

  if (data.bus_factor.length > 0) {
    lines.push(
      `## ${tr('Bus Factor & Sở hữu')}`,
      '',
      '| Khu vực | Chủ sở hữu chính | Tỉ lệ | Số người đóng góp | Rủi ro |',
      '| --- | --- | ---: | ---: | --- |'
    )
    for (const area of data.bus_factor) {
      const risk = area.at_risk || area.primary_share_pct > 75 ? 'AT_RISK' : 'OK'
      lines.push(
        `| \`${area.area}\` | ${area.primary_owner} | ${Math.round(area.primary_share_pct)}% | ${area.contributors_count} | ${risk} |`
      )
    }
    lines.push('')
  }

  if (data.change_coupling.length > 0) {
    lines.push(
      `## ${tr('Change Coupling (đồng biến động)')}`,
      '',
      '| Tệp A | Tệp B | Số lần cùng đổi | Tỉ lệ |',
      '| --- | --- | ---: | ---: |'
    )
    for (const p of data.change_coupling.slice(0, 30)) {
      lines.push(`| \`${p.file_a}\` | \`${p.file_b}\` | ${p.co_changes} | ${Math.round(p.coupling_pct)}% |`)
    }
    lines.push('')
  }

  return `${lines.join('\n')}\n`
}

/** Sinh CSV danh sách Hotspot theo công thức tần suất × độ phức tạp. */
export function buildHistoryCsv(data: GitHistoryData): string {
  const header = ['file', 'commits', 'complexity', 'score', 'churn', 'authors_count', 'primary_author']
  const sorted = [...data.hotspots].sort((a, b) => b.score - a.score)
  const rows = sorted.map((h) => [
    h.file,
    h.commits,
    h.complexity,
    h.score,
    h.churn ?? (h.insertions ?? 0) + (h.deletions ?? 0),
    h.authors_count ?? '',
    h.primary_author ?? ''
  ])
  return `${[header, ...rows].map((row) => row.map(escapeCsv).join(',')).join('\n')}\n`
}

/** Sinh SVG biểu đồ Heatmap Hotspot ngang để xuất nhanh. */
export function buildHistorySvg(data: GitHistoryData): string {
  const top = [...data.hotspots].sort((a, b) => b.score - a.score).slice(0, 12)
  const maxScore = Math.max(1, ...top.map((h) => h.score))
  const height = Math.max(160, 72 + top.length * 28)
  const bars = top
    .map((h, idx) => {
      const y = 60 + idx * 28
      const barW = Math.max(12, Math.round((h.score / maxScore) * 280))
      const ratio = h.score / maxScore
      const fill = ratio >= 0.75 ? '#ac2636' : ratio >= 0.5 ? '#a84a13' : ratio >= 0.25 ? '#8a530a' : '#08746d'
      const label = h.file.length > 42 ? `…${h.file.slice(-41)}` : h.file
      return `<text x="18" y="${y + 13}" font-family="monospace" font-size="11" fill="#172536">${escapeXml(label)}</text><rect x="330" y="${y + 2}" width="${barW}" height="14" rx="4" fill="${fill}" /><text x="${338 + barW}" y="${y + 13}" font-family="monospace" font-size="11" fill="#506176">${h.score}</text>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="680" height="${height}" viewBox="0 0 680 ${height}"><rect width="100%" height="100%" fill="#ffffff" /><text x="18" y="34" font-family="sans-serif" font-size="15" font-weight="700" fill="#172536">Git Hotspot Heatmap (${top.length} files)</text>${bars}</svg>`
}

/**
 * Đánh giá tập quyết định tri thức tại cặp mốc hai trục nửa mở (`as_of` × `known_at`, H07):
 * - Trục hệ thống (`known_at`): `created_at <= known_at`.
 * - Trước `expired_at` (`known_at < expired_at`), thay thế/hết hạn chưa được ghi nhận nên giữ bản ghi nếu `valid_at <= as_of`.
 * - Từ `expired_at` trở đi (`known_at >= expired_at`), bản ghi chỉ còn hiệu lực nếu `as_of` nằm trong `[valid_at, invalid_at)`.
 * - Bản ghi cũ thiếu `valid_at` (`null`/`undefined`) không bị đánh dấu sai hay suy đoán ngày hiệu lực.
 */
export function evaluateBiTemporalMemory(
  items: readonly BiTemporalMemoryRecord[],
  asOf: number | null,
  knownAt: number | null
): BiTemporalMemoryRecord[] {
  return items.filter((item) => {
    if (knownAt !== null && item.created_at > knownAt) {
      return false
    }
    const validAt = typeof item.valid_at === 'number' && Number.isFinite(item.valid_at) ? item.valid_at : null
    if (asOf !== null && validAt !== null && asOf < validAt) {
      return false
    }
    const expiredAt = typeof item.expired_at === 'number' && Number.isFinite(item.expired_at) ? item.expired_at : null
    const invalidAt = typeof item.invalid_at === 'number' && Number.isFinite(item.invalid_at) ? item.invalid_at : null
    const knownExpired = expiredAt !== null && (knownAt === null || knownAt >= expiredAt)
    if (knownExpired) {
      if (invalidAt !== null) {
        return asOf !== null && asOf < invalidAt
      }
      return false
    }
    if (expiredAt === null && invalidAt !== null && asOf !== null && asOf >= invalidAt) {
      return false
    }
    if (asOf === null && knownAt === null && item.trang_thai === 'het_hieu_luc') {
      return false
    }
    return true
  })
}

export interface BiTemporalSnapshotDiff {
  onlyA: BiTemporalMemoryRecord[]
  onlyB: BiTemporalMemoryRecord[]
  superseded: Array<{ from: BiTemporalMemoryRecord; to: BiTemporalMemoryRecord }>
  unchanged: BiTemporalMemoryRecord[]
}

/** Đối chiếu kết quả trí nhớ giữa Mốc A và Mốc B (H07). */
export function diffBiTemporalSnapshots(
  itemsA: readonly BiTemporalMemoryRecord[],
  itemsB: readonly BiTemporalMemoryRecord[]
): BiTemporalSnapshotDiff {
  const byIdA = new Map(itemsA.map((item) => [item.id, item]))
  const byIdB = new Map(itemsB.map((item) => [item.id, item]))
  const supersededIdsA = new Set<number>()
  const supersededIdsB = new Set<number>()
  const superseded: Array<{ from: BiTemporalMemoryRecord; to: BiTemporalMemoryRecord }> = []

  for (const a of itemsA) {
    if (a.superseded_by != null && byIdB.has(a.superseded_by) && !byIdB.has(a.id)) {
      const target = byIdB.get(a.superseded_by)
      if (target) {
        superseded.push({ from: a, to: target })
        supersededIdsA.add(a.id)
        supersededIdsB.add(target.id)
      }
    }
  }

  const unchanged = itemsA.filter((a) => byIdB.has(a.id))
  const onlyA = itemsA.filter((a) => !byIdB.has(a.id) && !supersededIdsA.has(a.id))
  const onlyB = itemsB.filter((b) => !byIdA.has(b.id) && !supersededIdsB.has(b.id))
  return { onlyA, onlyB, superseded, unchanged }
}

function formatAxisDate(ts: number | null | undefined): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
  const ms = ts < 1_000_000_000_000 ? ts * 1000 : ts
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return String(ts)
  return formatDate(d, { year: 'numeric', month: '2-digit', day: '2-digit' })
}

function toInputDateValue(ts: number | null): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
  const ms = ts < 1_000_000_000_000 ? ts * 1000 : ts
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  return d.toISOString().slice(0, 10)
}

function parseAxisInput(val: string): number | null {
  const trimmed = val.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  const ms = Date.parse(`${trimmed}T23:59:59Z`)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}

function memoryKindLabel(kind: MemoryKind | 'danh_gia'): string {
  if (kind === 'decision') return tr('Quyết định')
  if (kind === 'lesson') return tr('Bài học')
  if (kind === 'incident') return tr('Sự cố')
  if (kind === 'owner') return tr('Phụ trách')
  return tr('Đánh giá')
}

function lessonVerdictLabel(verdict?: LessonEntry['verdict']): string {
  if (verdict === 'useful') return tr('Hữu ích')
  if (verdict === 'dead end') return tr('Ngõ cụt')
  return tr('Ngang nhau')
}

const biTemporalCardStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: '10px 12px',
  border: '1px solid var(--color-border)',
  borderRadius: 8,
  background: 'var(--color-surface)'
}

const biTemporalChipStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '1px 7px',
  border: '1px solid var(--color-border)',
  borderRadius: 999,
  background: 'var(--panel)',
  color: 'var(--color-muted)',
  fontSize: 10.5,
  whiteSpace: 'nowrap'
}

interface NormalizedRewindStep {
  snapshot: ArchSnapshotSummary
  label: string
  blocksCount?: number
  linksCount?: number
  delta?: ArchDelta | null
}

/**
 * Thẻ Lịch sử Git, Trí nhớ Hai trục & Tua lại Kiến trúc (M4 + G030):
 * - Timeline Commit (lọc theo tác giả & tìm kiếm)
 * - Heatmap Hotspot (`freq × complexity` với thanh cường độ & mở mã nguồn)
 * - Bus Factor & Sở hữu (cảnh báo khi 1 người giữ > 75%)
 * - Change Coupling (cặp tệp hay thay đổi cùng nhau)
 * - Tua lại Kiến trúc (slider/stepper qua các mốc `anh_chup_kien_truc` + diff cấu trúc)
 * - Trí nhớ 2 trục (`as_of` Hiệu lực × `known_at` Thời điểm biết, so sánh A vs B)
 * - Bài học (`lessons` sau lọc `SourcePolicy`, bằng chứng nguồn & tranh chấp).
 */
export function HistoryView({
  projectId,
  projectName,
  revision = 0,
  initialSubView,
  data: injectedData,
  cochangeData: injectedCochangeData,
  memoryData: injectedMemoryData,
  lessonsData: injectedLessonsData,
  loadHistory,
  loadDelta,
  loadMemory,
  loadLessons,
  onOpenCode,
  onOpenTab,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExport,
  onCrossLink,
  onReindex
}: HistoryViewProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [fetchedData, setFetchedData] = useState<GitHistoryData | null>(injectedData ?? null)
  const [loading, setLoading] = useState(injectedData === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [subView, setSubView] = useState<HistorySubView>(initialSubView ?? 'timeline')
  const [authorFilter, setAuthorFilter] = useState<string>('ALL')
  const [query, setQuery] = useState('')
  const [expandedCommitSha, setExpandedCommitSha] = useState<string | null>(null)
  const [expandedCouplingKey, setExpandedCouplingKey] = useState<string | null>(null)

  // G036 G10: Bộ lọc scope & window cho Hotspot / Coupling
  const [hotspotScope, setHotspotScope] = useState<string>('')
  const [hotspotWindow, setHotspotWindow] = useState<string>('default')

  const [rewindIndex, setRewindIndex] = useState<number>(0)
  const [fetchedDeltas, setFetchedDeltas] = useState<Record<string, ArchDelta>>({})
  const [deltaLoadingKey, setDeltaLoadingKey] = useState<string | null>(null)
  const [deltaError, setDeltaError] = useState<Message | null>(null)

  // G036 G07: So sánh 2 mốc kiến trúc (3 cột Trước / Thay đổi / Sau)
  const [compareBaseRef, setCompareBaseRef] = useState<string>('HEAD~1')
  const [compareHeadRef, setCompareHeadRef] = useState<string>('HEAD')
  const [compareScope, setCompareScope] = useState<string>('')
  const [compareDelta, setCompareDelta] = useState<ArchDelta | null>(null)
  const [compareDeltaLoading, setCompareDeltaLoading] = useState(false)
  const [compareDeltaError, setCompareDeltaError] = useState<Message | null>(null)
  const [showBranchComparePicker, setShowBranchComparePicker] = useState(false)
  const [fetchedCochange, setFetchedCochange] = useState<CochangeResult | null>(null)
  const [cochangeError, setCochangeError] = useState<Message | null>(null)
  const [cochangeReloadSeq, setCochangeReloadSeq] = useState(0)
  const lastAutoCompareKeyRef = useRef<string | null>(null)
  const compareSeqRef = useRef<number>(0)
  const prevCompareProjectRef = useRef<string>(projectId)

  useEffect(() => () => {
    compareSeqRef.current += 1
  }, [])

  const [knownMemoryTicks, setKnownMemoryTicks] = useState<{ validTicks: number[]; knownTicks: number[] }>({
    validTicks: [],
    knownTicks: []
  })

  useEffect(() => {
    if (prevCompareProjectRef.current === projectId) return
    prevCompareProjectRef.current = projectId
    setHotspotScope('')
    setHotspotWindow('default')
    setAuthorFilter('ALL')
    setQuery('')
    setExpandedCommitSha(null)
    setExpandedCouplingKey(null)
    setRewindIndex(0)
    setFetchedDeltas({})
    setDeltaLoadingKey(null)
    setDeltaError(null)
    setCompareDelta(null)
    setCompareDeltaLoading(false)
    setCompareDeltaError(null)
    setFetchedCochange(null)
    setCochangeError(null)
    setAsOfTs(null)
    setKnownAtTs(null)
    setKnownMemoryTicks({ validTicks: [], knownTicks: [] })
    setPinned(false)
    setNotice(null)
    lastAutoCompareKeyRef.current = null
    compareSeqRef.current += 1
  }, [projectId])

  // H07: trạng thái Trí nhớ hai trục (as_of × known_at)
  const [fetchedMemory, setFetchedMemory] = useState<MemoryRecall | null>(injectedMemoryData ?? null)
  const [memoryLoading, setMemoryLoading] = useState(false)
  const [memoryError, setMemoryError] = useState<Message | null>(null)
  const [memoryKindFilter, setMemoryKindFilter] = useState<'ALL' | MemoryKind | 'danh_gia'>('ALL')
  const [asOfTs, setAsOfTs] = useState<number | null>(null)
  const [knownAtTs, setKnownAtTs] = useState<number | null>(null)
  const [compareMode, setCompareMode] = useState(false)
  const [compareAsOfA, setCompareAsOfA] = useState<number | null>(null)
  const [compareKnownAtA, setCompareKnownAtA] = useState<number | null>(null)
  const [compareAsOfB, setCompareAsOfB] = useState<number | null>(null)
  const [compareKnownAtB, setCompareKnownAtB] = useState<number | null>(null)
  const [compareResultA, setCompareResultA] = useState<BiTemporalMemoryRecord[] | null>(null)
  const [compareResultB, setCompareResultB] = useState<BiTemporalMemoryRecord[] | null>(null)
  const [compareError, setCompareError] = useState<Message | null>(null)

  // H08: trạng thái Lớp bài học sau lọc SourcePolicy
  const [fetchedLessons, setFetchedLessons] = useState<LessonsWithProvenance | null>(injectedLessonsData ?? null)
  const [lessonsLoading, setLessonsLoading] = useState(false)
  const [lessonsError, setLessonsError] = useState<Message | null>(null)
  const [lessonFilter, setLessonFilter] = useState<'all' | 'preferred' | 'tentative' | 'contested' | 'dead_ends' | 'corrections'>('all')

  const [pinned, setPinned] = useState(false)
  const [busyAction, setBusyAction] = useState<'export' | 'pin' | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)

  useEffect(() => {
    const hasFilterQuery = Boolean(hotspotScope) || hotspotWindow !== 'default'
    if (injectedData !== undefined && !(loadHistory && hasFilterQuery)) {
      setFetchedData(injectedData)
      setLoading(false)
      setError(null)
      return
    }
    void revision
    void reloadSeq
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as HistoryBridge | undefined) : undefined
    const bridgeGet = bridge?.git?.hotspots ?? bridge?.history?.get
    const loader =
      loadHistory ??
      (bridgeGet
        ? (pid: string, opts?: HistoryLoadOptions) => bridgeGet(pid, { lang: getLocale(), ...opts })
        : undefined)
    if (!loader) {
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    const reqOpts: HistoryLoadOptions | undefined = hasFilterQuery
      ? {
          ...(hotspotScope ? { scope: hotspotScope } : {}),
          ...(hotspotWindow !== 'default' ? { window: hotspotWindow } : {})
        }
      : undefined
    void (reqOpts ? loader(projectId, reqOpts) : loader(projectId))
      .then((res) => {
        if (!alive) return
        setFetchedData(res)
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
  }, [projectId, revision, reloadSeq, injectedData, loadHistory, hotspotScope, hotspotWindow])

  const historyData = injectedData !== undefined && !hotspotScope && hotspotWindow === 'default'
    ? injectedData
    : (fetchedData ?? injectedData ?? null)

  // Nạp dữ liệu Trí nhớ hai trục (H07) khi mở subtab `memory`
  useEffect(() => {
    void reloadSeq
    if (injectedMemoryData !== undefined) {
      setFetchedMemory(injectedMemoryData)
      setMemoryLoading(false)
      setMemoryError(null)
      return
    }
    if (subView !== 'memory') return
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as HistoryBridge | undefined) : undefined
    const recallLoader = loadMemory ?? bridge?.memory?.recallBiTemporal ?? bridge?.memory?.recall
    if (!recallLoader) return
    let alive = true
    setMemoryLoading(true)
    setMemoryError(null)
    // Khi ô tìm kiếm trống và chưa chọn as_of/known_at, truyền known_at = hiện tại để Engine trả
    // toàn bộ tri thức đã biết tới thời điểm này mà không báo lỗi "Cần query hoặc node_id".
    const effectiveKnownAt =
      knownAtTs !== null ? knownAtTs : (asOfTs === null ? Math.floor(Date.now() / 1000) : null)
    const req: MemoryQuery = {
      includeHistory: true,
      scope: 'memory',
      ...(asOfTs !== null ? { as_of: asOfTs } : {}),
      ...(effectiveKnownAt !== null ? { known_at: effectiveKnownAt } : {})
    }
    void recallLoader(projectId, req)
      .then((res) => {
        if (!alive) return
        setFetchedMemory(res)
        setMemoryLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setMemoryError(errorMsg(err))
        setMemoryLoading(false)
      })
    return () => {
      alive = false
    }
  }, [subView, projectId, reloadSeq, injectedMemoryData, loadMemory, asOfTs, knownAtTs])

  // Nạp so sánh Mốc A vs Mốc B khi bật chế độ đối chiếu
  useEffect(() => {
    if (subView !== 'memory' || !compareMode) return
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as HistoryBridge | undefined) : undefined
    const recallLoader = loadMemory ?? bridge?.memory?.recallBiTemporal ?? bridge?.memory?.recall
    if (injectedMemoryData !== undefined && !loadMemory) {
      const baseList = (injectedMemoryData?.memories ?? []) as BiTemporalMemoryRecord[]
      setCompareResultA(evaluateBiTemporalMemory(baseList, compareAsOfA, compareKnownAtA))
      setCompareResultB(evaluateBiTemporalMemory(baseList, compareAsOfB, compareKnownAtB))
      setCompareError(null)
      return
    }
    if (!recallLoader) return
    let alive = true
    setCompareError(null)
    const nowTs = Math.floor(Date.now() / 1000)
    const knownA = compareKnownAtA !== null ? compareKnownAtA : (compareAsOfA === null ? nowTs : null)
    const knownB = compareKnownAtB !== null ? compareKnownAtB : (compareAsOfB === null ? nowTs : null)
    void Promise.all([
      recallLoader(projectId, {
        includeHistory: true,
        scope: 'memory',
        ...(compareAsOfA !== null ? { as_of: compareAsOfA } : {}),
        ...(knownA !== null ? { known_at: knownA } : {})
      }),
      recallLoader(projectId, {
        includeHistory: true,
        scope: 'memory',
        ...(compareAsOfB !== null ? { as_of: compareAsOfB } : {}),
        ...(knownB !== null ? { known_at: knownB } : {})
      })
    ])
      .then(([resA, resB]) => {
        if (!alive) return
        setCompareResultA((resA.memories ?? []) as BiTemporalMemoryRecord[])
        setCompareResultB((resB.memories ?? []) as BiTemporalMemoryRecord[])
      })
      .catch((err: unknown) => {
        if (!alive) return
        setCompareError(errorMsg(err))
      })
    return () => {
      alive = false
    }
  }, [
    subView,
    compareMode,
    projectId,
    injectedMemoryData,
    loadMemory,
    compareAsOfA,
    compareKnownAtA,
    compareAsOfB,
    compareKnownAtB
  ])

  // Nạp dữ liệu Bài học sau lọc SourcePolicy (H08) khi mở subtab `lessons`
  useEffect(() => {
    void reloadSeq
    if (injectedLessonsData !== undefined) {
      setFetchedLessons(injectedLessonsData)
      setLessonsLoading(false)
      setLessonsError(null)
      return
    }
    if (subView !== 'lessons') return
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as HistoryBridge | undefined) : undefined
    const lessonsLoader = loadLessons ?? bridge?.memory?.lessons
    if (!lessonsLoader) return
    let alive = true
    setLessonsLoading(true)
    setLessonsError(null)
    void lessonsLoader(projectId)
      .then((res) => {
        if (!alive) return
        setFetchedLessons(res)
        setLessonsLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setLessonsError(errorMsg(err))
        setLessonsLoading(false)
      })
    return () => {
      alive = false
    }
  }, [subView, projectId, reloadSeq, injectedLessonsData, loadLessons])

  const memoryData = injectedMemoryData !== undefined ? injectedMemoryData : fetchedMemory
  const lessonsData = injectedLessonsData !== undefined ? injectedLessonsData : fetchedLessons

  const allMemoryRecords = useMemo(
    () => (memoryData?.memories ?? []) as BiTemporalMemoryRecord[],
    [memoryData]
  )

  // Tích luỹ mốc thời gian đã thấy theo projectId để khi lọc as_of/known_at thanh trượt không bị co hẹp phạm vi.
  useEffect(() => {
    if (allMemoryRecords.length === 0) return
    setKnownMemoryTicks((prev) => {
      const validSet = new Set<number>(prev.validTicks)
      const knownSet = new Set<number>(prev.knownTicks)
      for (const m of allMemoryRecords) {
        if (typeof m.valid_at === 'number' && Number.isFinite(m.valid_at)) validSet.add(m.valid_at)
        if (typeof m.invalid_at === 'number' && Number.isFinite(m.invalid_at)) validSet.add(m.invalid_at)
        if (typeof m.created_at === 'number' && Number.isFinite(m.created_at) && m.created_at > 0) knownSet.add(m.created_at)
        if (typeof m.expired_at === 'number' && Number.isFinite(m.expired_at)) knownSet.add(m.expired_at)
      }
      if (validSet.size === prev.validTicks.length && knownSet.size === prev.knownTicks.length) return prev
      return {
        validTicks: [...validSet].sort((a, b) => a - b),
        knownTicks: [...knownSet].sort((a, b) => a - b)
      }
    })
  }, [allMemoryRecords])

  // Trích toàn bộ các mốc thời gian phân biệt để kéo thanh trượt 2 trục as_of × known_at
  const memoryAxisTicks = useMemo(() => {
    const validSet = new Set<number>(knownMemoryTicks.validTicks)
    const knownSet = new Set<number>(knownMemoryTicks.knownTicks)
    for (const m of allMemoryRecords) {
      if (typeof m.valid_at === 'number' && Number.isFinite(m.valid_at)) validSet.add(m.valid_at)
      if (typeof m.invalid_at === 'number' && Number.isFinite(m.invalid_at)) validSet.add(m.invalid_at)
      if (typeof m.created_at === 'number' && Number.isFinite(m.created_at) && m.created_at > 0) knownSet.add(m.created_at)
      if (typeof m.expired_at === 'number' && Number.isFinite(m.expired_at)) knownSet.add(m.expired_at)
    }
    return {
      validTicks: [...validSet].sort((a, b) => a - b),
      knownTicks: [...knownSet].sort((a, b) => a - b)
    }
  }, [allMemoryRecords, knownMemoryTicks])

  const sliderTickIndex = (ticks: readonly number[], ts: number | null): number => {
    if (ticks.length === 0) return 0
    if (ts === null) return ticks.length - 1
    const idx = ticks.findIndex((t) => t >= ts)
    return idx === -1 ? ticks.length - 1 : idx
  }

  const visibleMemoryRecords = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const baseList =
      injectedMemoryData !== undefined && !loadMemory
        ? evaluateBiTemporalMemory(allMemoryRecords, asOfTs, knownAtTs)
        : allMemoryRecords
    return baseList.filter((m) => {
      if (memoryKindFilter !== 'ALL' && m.kind !== memoryKindFilter) return false
      if (!needle) return true
      return (
        m.text.toLowerCase().includes(needle) ||
        (m.correction ?? '').toLowerCase().includes(needle) ||
        m.node_ids.some((nid) => nid.toLowerCase().includes(needle))
      )
    })
  }, [allMemoryRecords, injectedMemoryData, loadMemory, asOfTs, knownAtTs, memoryKindFilter, query])

  const memoryConflictNodes = useMemo(() => {
    const byNode = new Map<string, number>()
    for (const m of visibleMemoryRecords) {
      if (m.kind !== 'decision' || m.trang_thai === 'het_hieu_luc') continue
      for (const nid of m.node_ids) {
        byNode.set(nid, (byNode.get(nid) ?? 0) + 1)
      }
    }
    return [...byNode.entries()].filter(([, count]) => count > 1).map(([nid]) => nid)
  }, [visibleMemoryRecords])

  const compareDiff = useMemo(() => {
    if (!compareMode || !compareResultA || !compareResultB) return null
    return diffBiTemporalSnapshots(compareResultA, compareResultB)
  }, [compareMode, compareResultA, compareResultB])

  const rewindSteps: NormalizedRewindStep[] = useMemo(() => {
    if (!historyData) return []
    const items: NormalizedRewindStep[] = []
    if (historyData.rewind_timeline && historyData.rewind_timeline.length > 0) {
      for (const item of historyData.rewind_timeline) {
        items.push({
          snapshot: item.snapshot,
          label: item.label || shortSha(item.snapshot.commit_sha),
          blocksCount: item.blocks_count,
          linksCount: item.links_count,
          delta: item.delta ?? null
        })
      }
    } else if (historyData.snapshots && historyData.snapshots.length > 0) {
      for (const snap of historyData.snapshots) {
        items.push({
          snapshot: snap,
          label: shortSha(snap.commit_sha),
          delta: null
        })
      }
    }
    return [...items].sort((a, b) => a.snapshot.created_at - b.snapshot.created_at || a.snapshot.id - b.snapshot.id)
  }, [historyData])

  // Mặc định đặt con trỏ slider ở mốc mới nhất mỗi khi nạp dữ liệu snapshot mới.
  useEffect(() => {
    if (rewindSteps.length > 0) {
      setRewindIndex(rewindSteps.length - 1)
    } else {
      setRewindIndex(0)
    }
  }, [rewindSteps.length])

  const clampedRewindIndex = rewindSteps.length > 0 ? Math.min(Math.max(0, rewindIndex), rewindSteps.length - 1) : 0
  const activeRewindStep = rewindSteps[clampedRewindIndex] ?? null
  const prevRewindStep = clampedRewindIndex > 0 ? rewindSteps[clampedRewindIndex - 1] : null

  const activeDeltaKey = activeRewindStep
    ? `${projectId}::${prevRewindStep?.snapshot.commit_sha ?? 'empty'}->${activeRewindStep.snapshot.commit_sha}`
    : null

  useEffect(() => {
    if (subView !== 'rewind' || !activeRewindStep || !activeDeltaKey) return
    if (activeRewindStep.delta || fetchedDeltas[activeDeltaKey]) return
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as HistoryBridge | undefined) : undefined
    const deltaLoader = loadDelta ?? bridge?.git?.archDelta ?? bridge?.arch?.delta
    if (!deltaLoader) return

    let alive = true
    setDeltaLoadingKey(activeDeltaKey)
    setDeltaError(null)
    void deltaLoader(projectId, {
      base: prevRewindStep?.snapshot.commit_sha,
      head: activeRewindStep.snapshot.commit_sha
    })
      .then((delta) => {
        if (!alive) return
        setFetchedDeltas((prev) => ({ ...prev, [activeDeltaKey]: delta }))
        setDeltaLoadingKey((cur) => (cur === activeDeltaKey ? null : cur))
      })
      .catch((err: unknown) => {
        if (!alive) return
        setDeltaError(errorMsg(err))
        setDeltaLoadingKey((cur) => (cur === activeDeltaKey ? null : cur))
      })
    return () => {
      alive = false
    }
  }, [subView, activeRewindStep, prevRewindStep, activeDeltaKey, fetchedDeltas, loadDelta, projectId])

  const activeDelta = activeRewindStep?.delta ?? (activeDeltaKey ? fetchedDeltas[activeDeltaKey] ?? null : null)

  const authors = useMemo(() => {
    if (!historyData) return []
    const set = new Set<string>()
    for (const c of historyData.commits) {
      if (c.author) set.add(c.author)
    }
    for (const a of historyData.bus_factor) {
      if (a.primary_owner) set.add(a.primary_owner)
      for (const contrib of a.contributors) {
        if (contrib.author) set.add(contrib.author)
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [historyData])

  const filteredCommits = useMemo(() => {
    if (!historyData) return []
    const needle = query.trim().toLowerCase()
    return historyData.commits.filter((c) => {
      if (authorFilter !== 'ALL' && c.author !== authorFilter) return false
      if (!needle) return true
      const hay = [c.sha, c.short_sha ?? '', c.author, c.subject, ...(c.files ?? [])]
      return hay.some((s) => s.toLowerCase().includes(needle))
    })
  }, [historyData, authorFilter, query])

  const availableScopes = useMemo<ArchDeltaScopeOption[]>(() => {
    if (!historyData) return []
    const safePrefixRe = /^[A-Za-z0-9._/-]{1,256}$/
    const out: ArchDeltaScopeOption[] = []
    const seen = new Set<string>()
    const addScopePrefix = (rawPrefix: string) => {
      const cleaned = rawPrefix.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      if (
        !cleaned ||
        cleaned === '(root)' ||
        cleaned.startsWith('-') ||
        cleaned.split('/').some((seg) => seg === '..' || seg === '.') ||
        !safePrefixRe.test(cleaned) ||
        seen.has(cleaned)
      ) {
        return
      }
      seen.add(cleaned)
      out.push({ value: cleaned, label: cleaned })
    }
    for (const area of historyData.bus_factor) {
      if (area.area) addScopePrefix(area.area)
    }
    for (const h of historyData.hotspots) {
      const normalized = h.file.replace(/\\/g, '/')
      const slashIdx = normalized.lastIndexOf('/')
      if (slashIdx > 0) {
        const dir = normalized.slice(0, slashIdx)
        addScopePrefix(dir)
        const topSlash = dir.indexOf('/')
        if (topSlash > 0) {
          addScopePrefix(dir.slice(0, topSlash))
        }
      }
    }
    return out.sort((a, b) => a.label.localeCompare(b.label))
  }, [historyData])

  const hotspotScopeOptions = useMemo<ArchDeltaScopeOption[]>(() => {
    if (!historyData) return availableScopes
    const out = [...availableScopes]
    const seen = new Set(out.map((item) => item.value))
    for (const h of historyData.hotspots) {
      if (typeof h.community_id === 'number' && Number.isSafeInteger(h.community_id) && h.community_id >= 0) {
        const comVal = `com:${h.community_id}`
        if (!seen.has(comVal)) {
          seen.add(comVal)
          const comTitle = h.community_label ? `${tr('Cụm')} ${h.community_id}: ${h.community_label}` : `${tr('Cụm')} ${h.community_id}`
          out.push({ value: comVal, label: comTitle })
        }
      }
    }
    return out
  }, [availableScopes, historyData])

  const availableCompareRefs = useMemo<ArchDeltaRefOption[]>(() => {
    const out: ArchDeltaRefOption[] = [
      { ref: 'HEAD', label: 'HEAD', kind: 'branch' },
      { ref: 'HEAD~1', label: 'HEAD~1', kind: 'commit' }
    ]
    const seen = new Set<string>(['HEAD', 'HEAD~1'])
    if (historyData?.branch && !seen.has(historyData.branch)) {
      seen.add(historyData.branch)
      out.push({ ref: historyData.branch, label: historyData.branch, kind: 'branch' })
    }
    for (const step of rewindSteps) {
      const sha = step.snapshot.commit_sha
      if (!sha || seen.has(sha)) continue
      seen.add(sha)
      out.push({ ref: sha, label: `${step.label} (${tr('Snapshot')})`, kind: 'snapshot' })
    }
    for (const c of historyData?.commits ?? []) {
      if (!c.sha || seen.has(c.sha)) continue
      seen.add(c.sha)
      out.push({ ref: c.sha, label: `${shortSha(c.sha, c.short_sha)} · ${c.subject}`, kind: 'commit' })
    }
    return out
  }, [historyData, rewindSteps])

  const runArchCompare = useCallback(
    async (opts: { base: string; head: string; scope?: string }) => {
      const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as HistoryBridge | undefined) : undefined
      const deltaLoader = loadDelta ?? bridge?.git?.archDelta ?? bridge?.arch?.delta
      if (!deltaLoader) return
      const seq = ++compareSeqRef.current
      lastAutoCompareKeyRef.current = `${projectId}::${opts.base}->${opts.head}::${opts.scope ?? ''}`
      setCompareDeltaLoading(true)
      setCompareDeltaError(null)
      try {
        const res = await deltaLoader(projectId, {
          ...(opts.base ? { base: opts.base } : {}),
          ...(opts.head ? { head: opts.head } : {}),
          ...(opts.scope ? { scope: opts.scope } : {})
        })
        if (compareSeqRef.current !== seq) return
        setCompareDelta(res)
      } catch (err: unknown) {
        if (compareSeqRef.current !== seq) return
        setCompareDelta(null)
        setCompareDeltaError(errorMsg(err))
      } finally {
        if (compareSeqRef.current === seq) setCompareDeltaLoading(false)
      }
    },
    [loadDelta, projectId]
  )

  useEffect(() => {
    if (subView !== 'compare') return
    if (compareDelta || compareDeltaLoading || compareDeltaError) return
    const defaultHead = rewindSteps.at(-1)?.snapshot.commit_sha ?? historyData?.head_sha ?? 'HEAD'
    const defaultBase = rewindSteps.at(-2)?.snapshot.commit_sha ?? 'HEAD~1'
    const effectiveBase = compareBaseRef || defaultBase
    const effectiveHead = compareHeadRef || defaultHead
    setCompareBaseRef((cur) => cur || defaultBase)
    setCompareHeadRef((cur) => cur || defaultHead)
    const cachedKey = `${projectId}::${defaultBase}->${defaultHead}`
    if (fetchedDeltas[cachedKey]) {
      setCompareDelta(fetchedDeltas[cachedKey])
      return
    }
    const attemptKey = `${projectId}::${effectiveBase}->${effectiveHead}::${compareScope}`
    if (lastAutoCompareKeyRef.current === attemptKey) return
    lastAutoCompareKeyRef.current = attemptKey
    void runArchCompare({
      base: effectiveBase,
      head: effectiveHead,
      ...(compareScope ? { scope: compareScope } : {})
    })
  }, [
    subView,
    projectId,
    compareDelta,
    compareDeltaLoading,
    compareDeltaError,
    rewindSteps,
    historyData?.head_sha,
    fetchedDeltas,
    runArchCompare,
    compareBaseRef,
    compareHeadRef,
    compareScope
  ])

  const sortedHotspots = useMemo(() => {
    if (!historyData) return []
    const needle = query.trim().toLowerCase()
    return [...historyData.hotspots]
      .filter((h) => {
        if (hotspotScope) {
          if (hotspotScope.startsWith('com:')) {
            const targetCid = Number(hotspotScope.slice('com:'.length))
            if (h.community_id !== targetCid) return false
          } else {
            const normFile = h.file.replace(/\\/g, '/')
            if (normFile !== hotspotScope && !normFile.startsWith(`${hotspotScope}/`)) {
              return false
            }
          }
        }
        if (authorFilter !== 'ALL' && h.primary_author && h.primary_author !== authorFilter) return false
        if (authorFilter !== 'ALL' && !h.primary_author) return false
        if (!needle) return true
        return (
          h.file.toLowerCase().includes(needle) ||
          (h.primary_author ?? '').toLowerCase().includes(needle) ||
          (h.community_label ?? '').toLowerCase().includes(needle)
        )
      })
      .sort((a, b) => b.score - a.score || b.commits - a.commits)
  }, [historyData, hotspotScope, authorFilter, query])

  const isShallowOrLimited = useMemo(() => {
    if (!historyData) return false
    return Boolean(
      historyData.shallow_clone ||
      historyData.history_limited ||
      historyData.hotspots.some((h) => h.shallow_clone || h.history_limited)
    )
  }, [historyData])

  const historyLimitReason = useMemo(() => {
    if (!historyData) return null
    return (
      historyData.history_limit_reason ||
      historyData.hotspots.find((h) => h.history_limit_reason)?.history_limit_reason ||
      null
    )
  }, [historyData])

  useEffect(() => {
    if (subView !== 'coupling' || injectedData !== undefined || injectedCochangeData !== undefined || historyData?.cochange) {
      return
    }
    void cochangeReloadSeq
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as HistoryBridge | undefined) : undefined
    const cochangeLoader = bridge?.git?.cochangePartners
    if (typeof cochangeLoader !== 'function') return
    let alive = true
    setCochangeError(null)
    const safeCouplingScope = hotspotScope && /^[A-Za-z0-9._/-]{1,256}$/.test(hotspotScope) ? hotspotScope : undefined
    void cochangeLoader(projectId, {
      ...(safeCouplingScope ? { scope: safeCouplingScope } : {}),
      ...(hotspotWindow !== 'default' ? { window: hotspotWindow } : {})
    })
      .then((res) => {
        if (!alive) return
        setFetchedCochange(res)
        setCochangeError(null)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setCochangeError(errorMsg(err))
      })
    return () => {
      alive = false
    }
  }, [
    subView,
    projectId,
    cochangeReloadSeq,
    injectedData,
    injectedCochangeData,
    historyData?.cochange,
    hotspotScope,
    hotspotWindow
  ])

  const effectiveCochange = injectedCochangeData !== undefined ? injectedCochangeData : (historyData?.cochange ?? fetchedCochange)

  const maxHotspotScore = useMemo(
    () => Math.max(1, ...sortedHotspots.map((h) => h.score)),
    [sortedHotspots]
  )

  const filteredBusFactor = useMemo(() => {
    if (!historyData) return []
    const needle = query.trim().toLowerCase()
    return [...historyData.bus_factor]
      .filter((area) => {
        if (
          authorFilter !== 'ALL' &&
          area.primary_owner !== authorFilter &&
          !area.contributors.some((c) => c.author === authorFilter)
        ) {
          return false
        }
        if (!needle) return true
        const hay = [
          area.area,
          area.primary_owner,
          ...area.contributors.map((c) => c.author),
          ...(area.files ?? [])
        ]
        return hay.some((s) => s.toLowerCase().includes(needle))
      })
      .sort((a, b) => {
        const riskA = a.at_risk || a.primary_share_pct > 75 ? 1 : 0
        const riskB = b.at_risk || b.primary_share_pct > 75 ? 1 : 0
        return riskB - riskA || b.total_commits - a.total_commits
      })
  }, [historyData, authorFilter, query])

  const filteredCoupling = useMemo(() => {
    if (!historyData) return []
    const needle = query.trim().toLowerCase()
    return [...historyData.change_coupling]
      .filter((pair) => {
        if (!needle) return true
        return pair.file_a.toLowerCase().includes(needle) || pair.file_b.toLowerCase().includes(needle)
      })
      .sort((a, b) => b.coupling_pct - a.coupling_pct || b.co_changes - a.co_changes)
  }, [historyData, query])

  const atRiskCount = useMemo(
    () =>
      historyData?.stats?.at_risk_areas ??
      (historyData?.bus_factor ?? []).filter((a) => a.at_risk || a.primary_share_pct > 75).length,
    [historyData]
  )

  const summaryData: ViewSummaryData | undefined = useMemo(() => {
    if (!historyData || !historyData.has_git) return undefined
    const totalCommits = historyData.stats?.total_commits ?? historyData.commits.length
    const totalHotspots = historyData.stats?.hotspot_count ?? historyData.hotspots.length
    const totalCoupling = historyData.stats?.coupling_pairs ?? historyData.change_coupling.length
    const totalSnapshots = historyData.stats?.snapshots_count ?? rewindSteps.length
    return {
      title: tr('Lịch sử Git & Tiến hoá kiến trúc'),
      description: tr(
        '{commits} commit gần đây, {hotspots} điểm nóng thay đổi, {risk} khu vực rủi ro Bus Factor và {snapshots} mốc kiến trúc.',
        {
          commits: formatNumber(totalCommits),
          hotspots: formatNumber(totalHotspots),
          risk: formatNumber(atRiskCount),
          snapshots: formatNumber(totalSnapshots)
        }
      ),
      confidence: historyData.confidence ?? 'EXTRACTED',
      metrics: [
        { id: 'git_commits', label: tr('Commit'), value: formatNumber(totalCommits), tone: 'blue' },
        { id: 'git_hotspots', label: tr('Hotspot'), value: formatNumber(totalHotspots), tone: totalHotspots > 0 ? 'orange' : 'neutral' },
        {
          id: 'git_bus_risk',
          label: tr('Rủi ro Bus Factor'),
          value: formatNumber(atRiskCount),
          tone: atRiskCount > 0 ? 'danger' : 'green'
        },
        { id: 'git_coupling', label: tr('Cặp đồng biến động'), value: formatNumber(totalCoupling), tone: 'violet' },
        { id: 'git_snapshots', label: tr('Mốc kiến trúc'), value: formatNumber(totalSnapshots), tone: 'teal' }
      ]
    }
  }, [historyData, atRiskCount, rewindSteps.length])

  const evidenceItems: ViewEvidenceItem[] = useMemo(() => {
    if (!historyData || !historyData.has_git) return []
    const items: ViewEvidenceItem[] = [...(historyData.evidence ?? [])]
    const seen = new Set(items.map((item) => `${item.file}:${item.line}`))
    for (const h of sortedHotspots.slice(0, 25)) {
      const line = h.line ?? 1
      const key = `${h.file}:${line}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        id: `hotspot:${h.file}`,
        file: h.file,
        line,
        label: tr('Hotspot ({score})', { score: h.score }),
        snippet: `${h.commits} commits × ${h.complexity}`,
        confidence: h.confidence ?? 'EXTRACTED'
      })
    }
    return items
  }, [historyData, sortedHotspots])

  const handleExport = useCallback(
    async (format: ViewExportFormat) => {
      if (!historyData) return
      setBusyAction('export')
      setNotice(null)
      try {
        if (onExport) {
          await onExport(format, historyData)
          setNotice(msg('Đã xuất dữ liệu Lịch sử Git ({format}).', { format: format.toUpperCase() }))
          return
        }
        const safeName = (projectName || 'nexgraph-history').replace(/[^a-zA-Z0-9_-]+/g, '-')
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as HistoryBridge | undefined) : undefined
        if (format === 'markdown') {
          triggerDownload(`${safeName}-history.md`, buildHistoryMarkdown(historyData), 'text/markdown;charset=utf-8')
          setNotice(msg('Đã xuất báo cáo Lịch sử Git Markdown (.md).'))
        } else if (format === 'csv') {
          triggerDownload(`${safeName}-hotspots.csv`, buildHistoryCsv(historyData), 'text/csv;charset=utf-8')
          setNotice(msg('Đã xuất bảng Hotspot CSV (.csv).'))
        } else if (format === 'svg') {
          triggerDownload(`${safeName}-hotspots.svg`, buildHistorySvg(historyData), 'image/svg+xml;charset=utf-8')
          setNotice(msg('Đã xuất SVG Heatmap Hotspot.'))
        } else if (format === 'png') {
          const saved = await bridge?.exporter?.png?.(projectId, undefined, { mode: 'history', hiRes: true })
          if (saved) setNotice(msg('Đã lưu ảnh: {path}', { path: saved }))
        }
      } catch (err: unknown) {
        setNotice(errorMsg(err))
      } finally {
        setBusyAction(null)
      }
    },
    [historyData, onExport, projectId, projectName]
  )

  const handlePin = useCallback(async () => {
    if (!historyData) return
    setBusyAction('pin')
    try {
      const payload: CreatePinnedReportInput = {
        view_id: 'history',
        title: `${tr('Lịch sử Git')}: ${sortedHotspots.length} hotspot · ${atRiskCount} ${tr('rủi ro Bus Factor')}`,
        kind: 'metrics',
        data: {
          branch: historyData.branch ?? null,
          head_sha: historyData.head_sha ?? null,
          total_commits: historyData.stats?.total_commits ?? historyData.commits.length,
          at_risk_areas: atRiskCount,
          top_hotspots: sortedHotspots.slice(0, 10).map((h) => ({
            file: h.file,
            commits: h.commits,
            complexity: h.complexity,
            score: h.score
          })),
          bus_factor_risks: historyData.bus_factor
            .filter((a) => a.at_risk || a.primary_share_pct > 75)
            .map((a) => ({ area: a.area, owner: a.primary_owner, share_pct: a.primary_share_pct }))
        }
      }
      if (onPinReport) {
        await onPinReport(payload)
      } else {
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as HistoryBridge | undefined) : undefined
        await bridge?.report?.pin?.(projectId, payload)
      }
      setPinned(true)
      setNotice(msg('Đã ghim Lịch sử Git vào Báo cáo.'))
    } catch (err: unknown) {
      setNotice(errorMsg(err))
    } finally {
      setBusyAction(null)
    }
  }, [atRiskCount, historyData, onPinReport, projectId, sortedHotspots])

  const handleCrossLink = useCallback(
    (target: CrossLinkTarget, entity?: CrossLinkEntity) => {
      if (onCrossLink) onCrossLink(target, entity)
      else onOpenTab?.(target)
    },
    [onCrossLink, onOpenTab]
  )

  useViewShortcuts(containerRef, {
    scopeLabel: 'HistoryView',
    onSubtabPrev: () => {
      setSubView((cur) => {
        const idx = HISTORY_SUBVIEWS.indexOf(cur)
        return HISTORY_SUBVIEWS[(idx - 1 + HISTORY_SUBVIEWS.length) % HISTORY_SUBVIEWS.length] ?? 'timeline'
      })
    },
    onSubtabNext: () => {
      setSubView((cur) => {
        const idx = HISTORY_SUBVIEWS.indexOf(cur)
        return HISTORY_SUBVIEWS[(idx + 1) % HISTORY_SUBVIEWS.length] ?? 'timeline'
      })
    },
    onSubtabIndex: (index) => {
      const target = HISTORY_SUBVIEWS[index - 1]
      if (target) setSubView(target)
    },
    onPagePrev: () => {
      if (subView === 'rewind' && rewindSteps.length > 0) {
        setRewindIndex((i) => Math.max(0, Math.min(rewindSteps.length - 1, i) - 1))
      }
    },
    onPageNext: () => {
      if (subView === 'rewind' && rewindSteps.length > 0) {
        setRewindIndex((i) => Math.min(rewindSteps.length - 1, Math.max(0, i) + 1))
      }
    },
    onLocalSearch: () => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }
  })

  if (loading && !historyData) {
    return (
      <ViewShell viewId="history" title={tr('Lịch sử Git')}>
        <CanvasState kind="loading" message={tr('Đang phân tích lịch sử commit và hotspot…')} />
      </ViewShell>
    )
  }

  if (error && !historyData) {
    return (
      <ViewShell viewId="history" title={tr('Lịch sử Git')}>
        <CanvasState kind="error" message={msgText(error)} onRetry={() => setReloadSeq((n) => n + 1)} />
      </ViewShell>
    )
  }

  const isNonGitRepo = !historyData || !historyData.has_git
  const isKnowledgeSubView = subView === 'memory' || subView === 'lessons'
  const isNonGit = isNonGitRepo && !isKnowledgeSubView
  const effectiveCommitsCount = historyData?.commits.length ?? 0
  const effectiveHotspotsCount = historyData?.hotspots.length ?? 0
  const effectiveCouplingCount = historyData?.change_coupling.length ?? 0

  const toolbar = (
    <div className="history-toolbar">
      <div className="history-subtabs" role="tablist" aria-label={tr('Góc nhìn Lịch sử Git')}>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'timeline'}
          className="history-subtab"
          onClick={() => setSubView('timeline')}
        >
          <span>{tr('Timeline Commit')}</span>
          <span className="history-subtab-count">{effectiveCommitsCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'hotspots'}
          className="history-subtab"
          onClick={() => setSubView('hotspots')}
        >
          <span>{tr('Heatmap Hotspot')}</span>
          <span className="history-subtab-count">{effectiveHotspotsCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'bus_factor'}
          className="history-subtab"
          onClick={() => setSubView('bus_factor')}
        >
          <span>{tr('Bus Factor & Sở hữu')}</span>
          {atRiskCount > 0 && <span className="history-subtab-count is-warn">{atRiskCount}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'coupling'}
          className="history-subtab"
          onClick={() => setSubView('coupling')}
        >
          <span>{tr('Change Coupling')}</span>
          <span className="history-subtab-count">{effectiveCouplingCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'rewind'}
          className="history-subtab"
          onClick={() => setSubView('rewind')}
        >
          <span>{tr('Tua lại Kiến trúc')}</span>
          <span className="history-subtab-count">{rewindSteps.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'compare'}
          className="history-subtab"
          onClick={() => setSubView('compare')}
        >
          <span>{tr('So sánh 2 mốc')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'memory'}
          className="history-subtab"
          onClick={() => setSubView('memory')}
        >
          <span>{tr('Trí nhớ (2 trục)')}</span>
          <span className="history-subtab-count">{visibleMemoryRecords.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'lessons'}
          className="history-subtab"
          onClick={() => setSubView('lessons')}
        >
          <span>{tr('Bài học')}</span>
          <span className="history-subtab-count">{lessonsData?.total ?? 0}</span>
        </button>
      </div>

      {!isNonGit && subView !== 'rewind' && subView !== 'compare' && subView !== 'lessons' && (
        <div className="history-filters">
          {subView !== 'coupling' && subView !== 'memory' && authors.length > 0 && (
            <select
              className="history-select"
              aria-label={tr('Lọc theo tác giả')}
              value={authorFilter}
              onChange={(e) => setAuthorFilter(e.target.value)}
            >
              <option value="ALL">{tr('Mọi tác giả')}</option>
              {authors.map((author) => (
                <option key={author} value={author}>
                  {author}
                </option>
              ))}
            </select>
          )}
          {subView === 'memory' && (
            <select
              className="history-select"
              aria-label={tr('Lọc loại tri thức')}
              value={memoryKindFilter}
              onChange={(e) => setMemoryKindFilter(e.target.value as 'ALL' | MemoryKind | 'danh_gia')}
            >
              <option value="ALL">{tr('Mọi loại')}</option>
              <option value="decision">{tr('Quyết định')}</option>
              <option value="lesson">{tr('Bài học')}</option>
              <option value="incident">{tr('Sự cố')}</option>
              <option value="owner">{tr('Phụ trách')}</option>
              <option value="danh_gia">{tr('Đánh giá')}</option>
            </select>
          )}
          <input
            ref={searchInputRef}
            type="search"
            className="history-search"
            aria-label={tr('Tìm commit, tác giả hoặc đường dẫn tệp')}
            placeholder={subView === 'memory' ? tr('Tìm quyết định, node hoặc nội dung…') : tr('Tìm commit, tác giả, tệp…')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}
    </div>
  )

  return (
    <div ref={containerRef} style={{ display: 'contents' }}>
    <ViewShell
      viewId="history"
      title={tr('Lịch sử Git')}
      summary={summaryData}
      toolbar={toolbar}
      filters={{ subView, author: authorFilter, query }}
      entityIds={sortedHotspots.slice(0, 10).map((h) => h.file)}
      exportFormats={isNonGit ? undefined : HISTORY_EXPORT_FORMATS}
      onExport={isNonGit ? undefined : (fmt) => void handleExport(fmt)}
      onAskNex={isNonGit ? undefined : onAskNex}
      onAskDraw={isNonGit ? undefined : onAskDraw}
      onPinReport={isNonGit ? undefined : () => void handlePin()}
      pinned={pinned}
      busyAction={busyAction}
      crossLinkTargets={['graph', 'flows', 'changes', 'database', 'api']}
      onCrossLink={onCrossLink || onOpenTab ? handleCrossLink : undefined}
      evidence={evidenceItems}
      onOpenCode={onOpenCode}
      empty={isNonGit}
      emptyGuide={{
        title: tr('Thư mục chưa dùng Git'),
        reason: tr(
          'Không phát hiện kho Git (.git) hoặc công cụ git trên máy nên chưa thể dựng dòng thời gian commit, hotspot, bus factor và change coupling.'
        ),
        supportedItems: SUPPORTED_GIT_ITEMS,
        supportedLabel: tr('Yêu cầu & nguồn dữ liệu hỗ trợ'),
        actionLabel: onReindex ? tr('Kiểm tra lại') : onOpenTab ? tr('Mở Tổng quan') : undefined,
        onAction: onReindex ?? (onOpenTab ? () => onOpenTab('overview') : undefined),
        icon: 'history'
      }}
    >
      {!isNonGit && (
        <div className="history-root" aria-busy={loading}>
          {notice && (
            <p className="history-notice" role="status">
              {msgText(notice)}
            </p>
          )}
          {error && (
            <div
              className="history-notice is-error"
              role="alert"
              style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
            >
              <span>{msgText(error)}</span>
              <button type="button" className="history-step-btn" onClick={() => setReloadSeq((n) => n + 1)}>
                {tr('Thử lại')}
              </button>
            </div>
          )}

          {subView === 'timeline' && (
            <section className="history-section" aria-label={tr('Timeline Commit')}>
              {filteredCommits.length === 0 ? (
                <p className="history-empty-inline">{tr('Không có commit nào khớp bộ lọc.')}</p>
              ) : (
                <ol className="history-timeline">
                  {filteredCommits.map((commit: GitCommitItem) => {
                    const isExpanded = expandedCommitSha === commit.sha
                    const files = commit.files ?? []
                    return (
                      <li key={commit.sha} className="history-commit-item">
                        <div className="history-commit-rail" aria-hidden="true">
                          <span className="history-commit-dot" />
                        </div>
                        <div className="history-commit-card">
                          <div className="history-commit-head">
                            <span className="history-sha-pill" title={commit.sha}>
                              {shortSha(commit.sha, commit.short_sha)}
                            </span>
                            {commit.refs && <span className="history-ref-pill">{commit.refs}</span>}
                            <strong className="history-commit-subject">{commit.subject}</strong>
                            <span className="history-commit-when">{formatCommitWhen(commit.timestamp)}</span>
                          </div>
                          <div className="history-commit-meta">
                            <span className="history-author-chip">{commit.author}</span>
                            {typeof commit.files_changed === 'number' && (
                              <span className="history-meta-stat">
                                {tr('{n} tệp', { n: formatNumber(commit.files_changed) })}
                              </span>
                            )}
                            {(typeof commit.insertions === 'number' || typeof commit.deletions === 'number') && (
                              <span className="history-diff-stat">
                                <span className="is-add">+{formatNumber(commit.insertions ?? 0)}</span>
                                <span className="is-del">-{formatNumber(commit.deletions ?? 0)}</span>
                              </span>
                            )}
                            {files.length > 0 && (
                              <button
                                type="button"
                                className="history-expand-btn"
                                aria-expanded={isExpanded}
                                onClick={() => setExpandedCommitSha((cur) => (cur === commit.sha ? null : commit.sha))}
                              >
                                {isExpanded ? tr('Ẩn danh sách tệp') : tr('Xem {n} tệp', { n: files.length })}
                              </button>
                            )}
                          </div>
                          {isExpanded && files.length > 0 && (
                            <ul className="history-commit-files">
                              {files.map((filePath) => (
                                <li key={`${commit.sha}:${filePath}`}>
                                  <button
                                    type="button"
                                    className="history-file-link"
                                    title={filePath}
                                    onClick={() => onOpenCode(filePath, 1)}
                                  >
                                    {breakablePath(filePath)}
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ol>
              )}
            </section>
          )}

          {subView === 'hotspots' && (
            <section className="history-section" aria-label={tr('Heatmap Hotspot')}>
              <div className="history-filters" style={{ justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  <select
                    className="history-select"
                    aria-label={tr('Phạm vi Hotspot (scope)')}
                    value={hotspotScope}
                    onChange={(e) => setHotspotScope(e.target.value)}
                  >
                    <option value="">{tr('Mọi phạm vi')}</option>
                    {hotspotScopeOptions.map((sc) => (
                      <option key={sc.value} value={sc.value}>
                        {sc.label}
                      </option>
                    ))}
                  </select>
                  <select
                    className="history-select"
                    aria-label={tr('Cửa sổ thời gian (window)')}
                    value={hotspotWindow}
                    onChange={(e) => setHotspotWindow(e.target.value)}
                  >
                    <option value="default">{tr('Cửa sổ mặc định')}</option>
                    <option value="30d">{tr('30 ngày gần nhất')}</option>
                    <option value="90d">{tr('90 ngày gần nhất')}</option>
                    <option value="180d">{tr('6 tháng gần nhất')}</option>
                    <option value="365d">{tr('1 năm gần nhất')}</option>
                    <option value="all">{tr('Toàn bộ lịch sử')}</option>
                  </select>
                </div>
                <span className="history-muted">
                  {tr('Số commit phản ánh tần suất đổi mã, không quy trách nhiệm cá nhân.')}
                </span>
              </div>

              {isShallowOrLimited && (
                <div
                  role="status"
                  className="history-notice"
                  style={{
                    borderColor: 'color-mix(in srgb, var(--amber) 45%, var(--color-border))',
                    background: 'var(--amber-soft)',
                    color: 'var(--amber)'
                  }}
                >
                  <strong>{tr('Shallow clone · Lịch sử bị giới hạn')}</strong>:{' '}
                  {historyLimitReason ??
                    tr('Kho Git hiện chỉ có một phần lịch sử commit nên tần suất đổi và coupling_max có thể chưa đầy đủ.')}
                </div>
              )}

              {sortedHotspots.length === 0 ? (
                <p className="history-empty-inline">{tr('Chưa có dữ liệu hotspot phù hợp.')}</p>
              ) : (
                <div className="history-table-card">
                  <div className="history-table-wrap">
                    <table className="history-table">
                      <thead>
                        <tr>
                          <th>#</th>
                          <th>{tr('Tệp mã nguồn')}</th>
                          <th>{tr('Tần suất')}</th>
                          <th>{tr('Độ phức tạp')}</th>
                          <th>{tr('Mức độ nóng (freq × complexity)')}</th>
                          <th>{tr('coupling_max')}</th>
                          <th>{tr('Vai trò / Phiên')}</th>
                          <th>{tr('Tác giả chính')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sortedHotspots.map((hotspot: GitHotspotItem, idx: number) => {
                          const ratio = Math.min(1, Math.max(0, hotspot.score / maxHotspotScore))
                          const pct = Math.max(6, Math.round(ratio * 100))
                          const tone = heatTone(ratio)
                          const roles = hotspot.role_summary
                            ? Object.entries(hotspot.role_summary)
                                .slice(0, 3)
                                .map(([role, count]) => `${role}: ${count}`)
                                .join(', ')
                            : ''
                          return (
                            <tr key={hotspot.file}>
                              <td className="history-num">{idx + 1}</td>
                              <td className="history-file-cell">
                                <button
                                  type="button"
                                  className="history-file-link"
                                  title={hotspot.file}
                                  onClick={() => onOpenCode(hotspot.file, hotspot.line ?? 1)}
                                >
                                  {breakablePath(hotspot.file)}
                                </button>
                                {hotspot.community_label && (
                                  <div className="history-muted">{hotspot.community_label}</div>
                                )}
                              </td>
                              <td className="history-num">
                                {formatNumber(hotspot.commits)}
                                {hotspot.trend && (
                                  <span className="history-muted">
                                    {' '}
                                    {hotspot.trend === 'up' ? '↑' : hotspot.trend === 'down' ? '↓' : '→'}
                                  </span>
                                )}
                              </td>
                              <td className="history-num">{formatNumber(hotspot.complexity)}</td>
                              <td>
                                <div className="history-heat-cell">
                                  <div className="history-heat-track" aria-hidden="true">
                                    <div
                                      className={`history-heat-fill is-${tone}`}
                                      style={{ width: `${pct}%` }}
                                    />
                                  </div>
                                  <span className={`history-heat-score is-${tone}`}>
                                    {formatNumber(hotspot.score)}
                                  </span>
                                </div>
                              </td>
                              <td className="history-num">
                                {typeof hotspot.coupling_max === 'number' ? (
                                  <span>
                                    {hotspot.coupling_max.toFixed(2)}
                                    {typeof hotspot.max_denom === 'number' ? (
                                      <span className="history-muted"> (mẫu {hotspot.max_denom})</span>
                                    ) : null}
                                  </span>
                                ) : (
                                  <span className="history-muted">—</span>
                                )}
                              </td>
                              <td>
                                {roles || typeof hotspot.session_edits === 'number' ? (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                    {roles && <span className="history-muted">{roles}</span>}
                                    {typeof hotspot.session_edits === 'number' && (
                                      <span className="history-muted">
                                        {tr('Phiên: {n} sửa', { n: formatNumber(hotspot.session_edits) })}
                                      </span>
                                    )}
                                  </div>
                                ) : (
                                  <span className="history-muted">—</span>
                                )}
                              </td>
                              <td>
                                <span className="history-muted">{hotspot.primary_author ?? '—'}</span>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </section>
          )}

          {subView === 'bus_factor' && (
            <section className="history-section" aria-label={tr('Bus Factor & Sở hữu')}>
              <p className="history-notice">
                {tr('Số liệu phản ánh mức tập trung thay đổi theo lịch sử commit; không dùng để quy trách nhiệm cá nhân.')}
              </p>
              {filteredBusFactor.length === 0 ? (
                <p className="history-empty-inline">{tr('Chưa có dữ liệu sở hữu theo khu vực.')}</p>
              ) : (
                <div className="history-bus-grid">
                  {filteredBusFactor.map((area: GitBusFactorArea) => {
                    const isRisk = area.at_risk || area.primary_share_pct > 75
                    return (
                      <article
                        key={area.area}
                        className={`history-bus-card${isRisk ? ' is-at-risk' : ''}`}
                      >
                        <header className="history-bus-head">
                          <div className="history-bus-title-wrap">
                            <h3 className="history-bus-area">{breakablePath(area.area)}</h3>
                            <span className="history-muted">
                              {tr('{commits} commit · {n} người đóng góp', {
                                commits: formatNumber(area.total_commits),
                                n: formatNumber(area.contributors_count)
                              })}
                            </span>
                          </div>
                          {isRisk ? (
                            <span className="history-risk-badge is-danger">
                              {tr('Rủi ro Bus Factor (>75%)')}
                            </span>
                          ) : (
                            <span className="history-risk-badge is-safe">{tr('Phân tán tốt')}</span>
                          )}
                        </header>

                        <div className="history-bus-owner-row">
                          <span className="history-muted">{tr('Sở hữu chính')}:</span>
                          <strong>{area.primary_owner}</strong>
                          <span className="history-num">{Math.round(area.primary_share_pct)}%</span>
                        </div>

                        <div className="history-bus-bar" aria-hidden="true">
                          <div
                            className={`history-bus-bar-fill${isRisk ? ' is-danger' : ''}`}
                            style={{ width: `${Math.min(100, Math.max(4, Math.round(area.primary_share_pct)))}%` }}
                          />
                        </div>

                        {area.contributors.length > 0 && (
                          <ul className="history-contrib-list">
                            {area.contributors.slice(0, 5).map((contrib) => (
                              <li key={`${area.area}:${contrib.author}`} className="history-contrib-row">
                                <span className="history-contrib-name">{contrib.author}</span>
                                <span className="history-contrib-stats">
                                  {formatNumber(contrib.commits)} ({Math.round(contrib.share_pct)}%)
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}

                        {area.files && area.files.length > 0 && (
                          <div className="history-area-files">
                            {area.files.slice(0, 4).map((f) => (
                              <button
                                key={`${area.area}:file:${f}`}
                                type="button"
                                className="history-file-chip"
                                onClick={() => onOpenCode(f, 1)}
                              >
                                {breakablePath(f)}
                              </button>
                            ))}
                          </div>
                        )}
                      </article>
                    )
                  })}
                </div>
              )}
            </section>
          )}

          {subView === 'coupling' && (
            <section className="history-section" aria-label={tr('Change Coupling')}>
              {isShallowOrLimited && (
                <div
                  role="status"
                  className="history-notice"
                  style={{
                    borderColor: 'color-mix(in srgb, var(--amber) 45%, var(--color-border))',
                    background: 'var(--amber-soft)',
                    color: 'var(--amber)'
                  }}
                >
                  <strong>{tr('Shallow clone · Lịch sử bị giới hạn')}</strong>:{' '}
                  {historyLimitReason ?? tr('Cặp đồng thay đổi chỉ tính trên các commit hiện có trong kho.')}
                </div>
              )}

              {filteredCoupling.length === 0 ? (
                <p className="history-empty-inline">{tr('Chưa phát hiện cặp tệp thường xuyên đổi cùng nhau.')}</p>
              ) : (
                <div className="history-table-card">
                  <div className="history-table-wrap">
                    <table className="history-table">
                      <thead>
                        <tr>
                          <th>{tr('Tệp A')}</th>
                          <th>{tr('Tệp B')}</th>
                          <th>{tr('co_changes')}</th>
                          <th>{tr('coupling_max (mẫu số max)')}</th>
                          <th>{tr('Mức độ liên kết')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredCoupling.map((pair: GitChangeCouplingPair) => {
                          const pairKey = `${pair.file_a}::${pair.file_b}`
                          const pct = Math.min(100, Math.max(0, Math.round(pair.coupling_pct)))
                          const maxDenom =
                            pair.max_denom ??
                            (pair.commits_a !== undefined && pair.commits_b !== undefined
                              ? Math.max(pair.commits_a, pair.commits_b)
                              : undefined)
                          const couplingMax =
                            pair.coupling_max ??
                            (maxDenom && maxDenom > 0 ? Number((pair.co_changes / maxDenom).toFixed(4)) : undefined)
                          const barPct =
                            couplingMax !== undefined
                              ? Math.min(100, Math.max(0, Math.round(couplingMax * 100)))
                              : pct
                          const sharedCommits = pair.shared_commits ?? []
                          const isCommitsOpen = expandedCouplingKey === pairKey
                          return (
                            <tr key={pairKey}>
                              <td className="history-file-cell">
                                <button
                                  type="button"
                                  className="history-file-link"
                                  title={pair.file_a}
                                  onClick={() => onOpenCode(pair.file_a, 1)}
                                >
                                  {breakablePath(pair.file_a)}
                                </button>
                                {typeof pair.commits_a === 'number' && (
                                  <div className="history-muted">{tr('{n} commit', { n: formatNumber(pair.commits_a) })}</div>
                                )}
                              </td>
                              <td className="history-file-cell">
                                <button
                                  type="button"
                                  className="history-file-link"
                                  title={pair.file_b}
                                  onClick={() => onOpenCode(pair.file_b, 1)}
                                >
                                  {breakablePath(pair.file_b)}
                                </button>
                                {typeof pair.commits_b === 'number' && (
                                  <div className="history-muted">{tr('{n} commit', { n: formatNumber(pair.commits_b) })}</div>
                                )}
                              </td>
                              <td className="history-num">
                                <span>{formatNumber(pair.co_changes)}</span>
                                {pair.cross_cluster && (
                                  <div className="history-risk-badge is-warn" style={{ marginTop: 3 }}>
                                    {tr('Vượt cụm')}
                                  </div>
                                )}
                              </td>
                              <td className="history-num">
                                {couplingMax !== undefined ? (
                                  <div>
                                    <span>{couplingMax.toFixed(2)}</span>
                                    {maxDenom !== undefined && (
                                      <div className="history-muted">
                                        {pair.co_changes}/{maxDenom}
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <span className="history-muted">—</span>
                                )}
                              </td>
                              <td>
                                <div
                                  className="history-heat-cell"
                                  title={
                                    couplingMax !== undefined && pct !== barPct
                                      ? tr('Theo mẫu số max: {max}% (theo mẫu số min: {min}%)', { max: barPct, min: pct })
                                      : undefined
                                  }
                                >
                                  <div className="history-heat-track" aria-hidden="true">
                                    <div className="history-heat-fill is-coupling" style={{ width: `${Math.max(6, barPct)}%` }} />
                                  </div>
                                  <span className="history-num">{barPct}%</span>
                                </div>
                                {sharedCommits.length > 0 && (
                                  <div style={{ marginTop: 4 }}>
                                    <button
                                      type="button"
                                      className="history-expand-btn"
                                      aria-expanded={isCommitsOpen}
                                      onClick={() => setExpandedCouplingKey((cur) => (cur === pairKey ? null : pairKey))}
                                    >
                                      {isCommitsOpen
                                        ? tr('Ẩn commit chung')
                                        : tr('Xem {n} commit chung', { n: sharedCommits.length })}
                                    </button>
                                    {isCommitsOpen && (
                                      <ul className="history-commit-files" style={{ marginTop: 4 }}>
                                        {sharedCommits.map((sc) => (
                                          <li key={`${pairKey}:${sc.sha}`}>
                                            <span className="history-sha-pill">{shortSha(sc.sha)}</span>{' '}
                                            <span>{sc.subject}</span>
                                          </li>
                                        ))}
                                      </ul>
                                    )}
                                  </div>
                                )}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {(effectiveCochange || cochangeError) && (
                <CochangePartnerList
                  data={effectiveCochange}
                  error={cochangeError}
                  onOpenCode={(file, line) => onOpenCode(file, line)}
                  onReload={() => setCochangeReloadSeq((n) => n + 1)}
                />
              )}
            </section>
          )}

          {subView === 'rewind' && (
            <section className="history-section history-rewind" aria-label={tr('Tua lại Kiến trúc')}>
              {rewindSteps.length === 0 ? (
                <p className="history-empty-inline">
                  {tr('Chưa có ảnh chụp kiến trúc (anh_chup_kien_truc). Hãy lập chỉ mục dự án qua các commit để theo dõi biến động cấu trúc.')}
                </p>
              ) : (
                <>
                  <div className="history-rewind-controls">
                    <div className="history-rewind-head">
                      <div>
                        <h3 className="history-section-title">{tr('Dòng thời gian ảnh chụp kiến trúc')}</h3>
                        {activeRewindStep && (
                          <p className="history-muted">
                            {tr('Mốc {idx}/{total}: commit {sha} · {when}', {
                              idx: clampedRewindIndex + 1,
                              total: rewindSteps.length,
                              sha: shortSha(activeRewindStep.snapshot.commit_sha),
                              when: formatCommitWhen(activeRewindStep.snapshot.created_at)
                            })}
                          </p>
                        )}
                      </div>
                      <div className="history-rewind-steppers">
                        <button
                          type="button"
                          className="history-step-btn"
                          disabled={clampedRewindIndex <= 0}
                          onClick={() => setRewindIndex((i) => Math.max(0, i - 1))}
                        >
                          <Icon name="back" size={13} />
                          <span>{tr('Mốc trước')}</span>
                        </button>
                        <button
                          type="button"
                          className="history-step-btn"
                          disabled={clampedRewindIndex >= rewindSteps.length - 1}
                          onClick={() => setRewindIndex((i) => Math.min(rewindSteps.length - 1, i + 1))}
                        >
                          <span>{tr('Mốc sau')}</span>
                          <Icon name="chevron" size={13} />
                        </button>
                        {activeRewindStep && (
                          <button
                            type="button"
                            className="history-step-btn"
                            onClick={() => {
                              setCompareBaseRef(prevRewindStep?.snapshot.commit_sha ?? 'HEAD~1')
                              setCompareHeadRef(activeRewindStep.snapshot.commit_sha)
                              setCompareDelta(activeDelta ?? null)
                              setCompareDeltaError(null)
                              setSubView('compare')
                            }}
                          >
                            <span>{tr('Mở so sánh 3 cột')}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="history-slider-row">
                      <input
                        type="range"
                        className="history-rewind-slider"
                        aria-label={tr('Chọn mốc thời gian kiến trúc')}
                        min={0}
                        max={Math.max(0, rewindSteps.length - 1)}
                        step={1}
                        value={clampedRewindIndex}
                        onChange={(e) => setRewindIndex(Number(e.target.value))}
                      />
                    </div>

                    <div className="history-rewind-ticks" role="list" aria-label={tr('Các mốc commit kiến trúc')}>
                      {rewindSteps.map((step, idx) => (
                        <button
                          key={`${step.snapshot.id}:${step.snapshot.commit_sha}`}
                          type="button"
                          role="listitem"
                          className={`history-rewind-tick${idx === clampedRewindIndex ? ' is-active' : ''}`}
                          aria-pressed={idx === clampedRewindIndex}
                          onClick={() => setRewindIndex(idx)}
                        >
                          <span className="history-sha-pill">{step.label}</span>
                          <span className="history-tick-date">{formatCommitWhen(step.snapshot.created_at)}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  {deltaLoadingKey && deltaLoadingKey === activeDeltaKey && (
                    <CanvasState kind="loading" message={tr('Đang tính biến động kiến trúc tại mốc đã chọn…')} />
                  )}
                  {deltaError && !activeDelta && (
                    <p className="history-notice is-error" role="alert">
                      {msgText(deltaError)}
                    </p>
                  )}

                  {activeDelta ? (
                    <div className="history-delta-panel">
                      <div className="history-delta-summary">
                        <div className="history-delta-kpi is-add">
                          <strong>+{formatNumber(activeDelta.summary.added_blocks)}</strong>
                          <span>{tr('Khối thêm')}</span>
                        </div>
                        <div className="history-delta-kpi is-del">
                          <strong>-{formatNumber(activeDelta.summary.removed_blocks)}</strong>
                          <span>{tr('Khối xoá')}</span>
                        </div>
                        <div className="history-delta-kpi is-mod">
                          <strong>~{formatNumber(activeDelta.summary.changed_blocks)}</strong>
                          <span>{tr('Khối đổi')}</span>
                        </div>
                        <div className="history-delta-kpi is-add">
                          <strong>+{formatNumber(activeDelta.summary.added_links)}</strong>
                          <span>{tr('Liên kết thêm')}</span>
                        </div>
                        <div className="history-delta-kpi is-del">
                          <strong>-{formatNumber(activeDelta.summary.removed_links)}</strong>
                          <span>{tr('Liên kết xoá')}</span>
                        </div>
                        <div
                          className={`history-delta-kpi${
                            activeDelta.summary.new_cycle_links > 0 || activeDelta.summary.new_reverse_links > 0
                              ? ' is-warn'
                              : ''
                          }`}
                        >
                          <strong>
                            {formatNumber(activeDelta.summary.new_reverse_links + activeDelta.summary.new_cycle_links)}
                          </strong>
                          <span>{tr('Vòng / ngược chiều mới')}</span>
                        </div>
                      </div>

                      <div className="history-delta-lists">
                        {activeDelta.added_blocks.length > 0 && (
                          <div className="history-delta-card">
                            <h4>{tr('Khối kiến trúc mới (+{n})', { n: activeDelta.added_blocks.length })}</h4>
                            <ul>
                              {activeDelta.added_blocks.map((b) => (
                                <li key={`add-b:${b.id}`}>
                                  <span className="history-delta-tag is-add">+</span>
                                  <strong>{b.label}</strong>
                                  <span className="history-muted">
                                    ({b.size} {tr('tệp')} · {b.symbols} symbol)
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {activeDelta.removed_blocks.length > 0 && (
                          <div className="history-delta-card">
                            <h4>{tr('Khối đã gỡ (-{n})', { n: activeDelta.removed_blocks.length })}</h4>
                            <ul>
                              {activeDelta.removed_blocks.map((b) => (
                                <li key={`rem-b:${b.id}`}>
                                  <span className="history-delta-tag is-del">-</span>
                                  <strong>{b.label}</strong>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {activeDelta.changed_blocks.length > 0 && (
                          <div className="history-delta-card">
                            <h4>{tr('Khối biến động (~{n})', { n: activeDelta.changed_blocks.length })}</h4>
                            <ul>
                              {activeDelta.changed_blocks.map((b) => (
                                <li key={`chg-b:${b.id}`}>
                                  <span className="history-delta-tag is-mod">~</span>
                                  <strong>{b.label}</strong>
                                  <span className="history-muted">
                                    {b.old_size} → {b.new_size} {tr('tệp')} ({b.old_symbols} → {b.new_symbols} symbol)
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {activeDelta.added_links.length > 0 && (
                          <div className="history-delta-card">
                            <h4>{tr('Liên kết mới (+{n})', { n: activeDelta.added_links.length })}</h4>
                            <ul>
                              {activeDelta.added_links.map((l) => (
                                <li key={`add-l:${l.from}->${l.to}`}>
                                  <span className="history-delta-tag is-add">+</span>
                                  <span className="history-mono">
                                    {l.from} → {l.to}
                                  </span>
                                  <span className="history-muted">({l.count})</span>
                                  {l.creates_cycle && <span className="history-risk-badge is-danger">{tr('Tạo vòng')}</span>}
                                  {l.is_reverse && <span className="history-risk-badge is-warn">{tr('Ngược chiều')}</span>}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {activeDelta.added_blocks.length === 0 &&
                          activeDelta.removed_blocks.length === 0 &&
                          activeDelta.changed_blocks.length === 0 &&
                          activeDelta.added_links.length === 0 &&
                          activeDelta.removed_links.length === 0 && (
                            <p className="history-empty-inline">
                              {tr('Không có thay đổi khối/liên kết kiến trúc ở mốc này so với mốc trước.')}
                            </p>
                          )}
                      </div>
                    </div>
                  ) : (
                    activeRewindStep && (
                      <div className="history-delta-panel">
                        <p className="history-empty-inline">
                          {tr('Mốc ảnh chụp #{id} tại commit {sha}', {
                            id: activeRewindStep.snapshot.id,
                            sha: shortSha(activeRewindStep.snapshot.commit_sha)
                          })}
                          {typeof activeRewindStep.blocksCount === 'number'
                            ? ` · ${activeRewindStep.blocksCount} ${tr('khối')}`
                            : ''}
                          {typeof activeRewindStep.linksCount === 'number'
                            ? ` · ${activeRewindStep.linksCount} ${tr('liên kết')}`
                            : ''}
                        </p>
                      </div>
                    )
                  )}
                </>
              )}
            </section>
          )}

          {subView === 'compare' && (
            <section className="history-section" aria-label={tr('So sánh 2 mốc')}>
              <ArchDeltaCompareView
                projectId={projectId}
                delta={compareDelta}
                loading={compareDeltaLoading}
                error={compareDeltaError}
                baseRef={compareBaseRef}
                headRef={compareHeadRef}
                scope={compareScope}
                availableRefs={availableCompareRefs}
                availableScopes={availableScopes}
                onBaseRefChange={setCompareBaseRef}
                onHeadRefChange={setCompareHeadRef}
                onScopeChange={setCompareScope}
                onCompare={(opts) => {
                  void runArchCompare(opts)
                }}
                onOpenBranchComparePicker={() => setShowBranchComparePicker(true)}
                onOpenCode={(file, line) => onOpenCode(file, line)}
              />
              {showBranchComparePicker && (
                <BranchPicker
                  projectId={projectId}
                  mode="compare"
                  initialBase={compareBaseRef}
                  initialHead={compareHeadRef}
                  commits={historyData?.commits}
                  onClose={() => setShowBranchComparePicker(false)}
                  onCompare={(selection) => {
                    setCompareBaseRef(selection.base)
                    setCompareHeadRef(selection.head)
                    void runArchCompare({
                      base: selection.base,
                      head: selection.head,
                      ...(compareScope ? { scope: compareScope } : {})
                    })
                  }}
                />
              )}
            </section>
          )}

          {subView === 'memory' && (
            <section className="history-section" aria-label={tr('Trí nhớ hai trục thời gian')}>
              <div className="history-rewind-controls">
                <div className="history-rewind-head">
                  <div>
                    <h3 className="history-section-title">{tr('Truy vấn tri thức hai trục: Hiệu lực (as_of) × Thời điểm biết (known_at)')}</h3>
                    <p className="history-muted">
                      {tr('Kiểm tra quyết định nào đang có hiệu lực tại ngày as_of theo tri thức hệ thống đã biết tại ngày known_at.')}
                    </p>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    <button
                      type="button"
                      className="history-step-btn"
                      aria-pressed={compareMode}
                      onClick={() => {
                        setCompareMode((v) => !v)
                        if (compareAsOfA === null && asOfTs !== null) setCompareAsOfA(asOfTs)
                        if (compareKnownAtA === null && knownAtTs !== null) setCompareKnownAtA(knownAtTs)
                      }}
                    >
                      {compareMode ? tr('Đóng đối chiếu A vs B') : tr('Đối chiếu cặp A vs B')}
                    </button>
                    {(asOfTs !== null || knownAtTs !== null) && (
                      <button
                        type="button"
                        className="history-step-btn"
                        onClick={() => {
                          setAsOfTs(null)
                          setKnownAtTs(null)
                        }}
                      >
                        {tr('Đặt lại hiện tại')}
                      </button>
                    )}
                  </div>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
                    gap: 10
                  }}
                >
                  <div style={biTemporalCardStyle}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                      <strong style={{ fontSize: 12 }}>{tr('Trục Hiệu lực (as_of)')}</strong>
                      <span className="mono muted" style={{ fontSize: 11 }}>
                        {asOfTs !== null ? formatAxisDate(asOfTs) : tr('Mọi lúc')}
                      </span>
                    </div>
                    {memoryAxisTicks.validTicks.length > 0 && (
                      <input
                        type="range"
                        className="history-rewind-slider"
                        aria-label={tr('Thanh trượt mốc hiệu lực as_of')}
                        min={0}
                        max={memoryAxisTicks.validTicks.length - 1}
                        step={1}
                        value={sliderTickIndex(memoryAxisTicks.validTicks, asOfTs)}
                        onChange={(e) => {
                          const idx = Number(e.target.value)
                          setAsOfTs(memoryAxisTicks.validTicks[idx] ?? null)
                        }}
                      />
                    )}
                    <input
                      type="date"
                      aria-label={tr('Chọn ngày hiệu lực as_of')}
                      value={toInputDateValue(asOfTs)}
                      onChange={(e) => setAsOfTs(parseAxisInput(e.target.value))}
                    />
                  </div>

                  <div style={biTemporalCardStyle}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                      <strong style={{ fontSize: 12 }}>{tr('Trục Thời điểm biết (known_at)')}</strong>
                      <span className="mono muted" style={{ fontSize: 11 }}>
                        {knownAtTs !== null ? formatAxisDate(knownAtTs) : tr('Mọi lúc')}
                      </span>
                    </div>
                    {memoryAxisTicks.knownTicks.length > 0 && (
                      <input
                        type="range"
                        className="history-rewind-slider"
                        aria-label={tr('Thanh trượt thời điểm biết known_at')}
                        min={0}
                        max={memoryAxisTicks.knownTicks.length - 1}
                        step={1}
                        value={sliderTickIndex(memoryAxisTicks.knownTicks, knownAtTs)}
                        onChange={(e) => {
                          const idx = Number(e.target.value)
                          setKnownAtTs(memoryAxisTicks.knownTicks[idx] ?? null)
                        }}
                      />
                    )}
                    <input
                      type="date"
                      aria-label={tr('Chọn ngày hệ thống biết known_at')}
                      value={toInputDateValue(knownAtTs)}
                      onChange={(e) => setKnownAtTs(parseAxisInput(e.target.value))}
                    />
                  </div>
                </div>

                {compareMode && (
                  <div
                    role="region"
                    aria-label={tr('Đối chiếu hai cặp mốc thời gian A và B')}
                    style={{
                      display: 'grid',
                      gap: 10,
                      paddingTop: 8,
                      borderTop: '1px solid var(--color-border)'
                    }}
                  >
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
                        gap: 10
                      }}
                    >
                      <div style={biTemporalCardStyle}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong style={{ fontSize: 12 }}>{tr('Mốc A')}</strong>
                          <button
                            type="button"
                            className="link small"
                            onClick={() => {
                              setCompareAsOfA(asOfTs)
                              setCompareKnownAtA(knownAtTs)
                            }}
                          >
                            {tr('Lấy từ mốc hiện tại')}
                          </button>
                        </div>
                        <label style={{ display: 'grid', gap: 2, fontSize: 11.5 }}>
                          <span>{tr('A · Hiệu lực (as_of)')}</span>
                          <input
                            type="date"
                            aria-label={tr('Mốc A as_of')}
                            value={toInputDateValue(compareAsOfA)}
                            onChange={(e) => setCompareAsOfA(parseAxisInput(e.target.value))}
                          />
                        </label>
                        <label style={{ display: 'grid', gap: 2, fontSize: 11.5 }}>
                          <span>{tr('A · Thời điểm biết (known_at)')}</span>
                          <input
                            type="date"
                            aria-label={tr('Mốc A known_at')}
                            value={toInputDateValue(compareKnownAtA)}
                            onChange={(e) => setCompareKnownAtA(parseAxisInput(e.target.value))}
                          />
                        </label>
                      </div>

                      <div style={biTemporalCardStyle}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong style={{ fontSize: 12 }}>{tr('Mốc B')}</strong>
                          <button
                            type="button"
                            className="link small"
                            onClick={() => {
                              setCompareAsOfB(asOfTs)
                              setCompareKnownAtB(knownAtTs)
                            }}
                          >
                            {tr('Lấy từ mốc hiện tại')}
                          </button>
                        </div>
                        <label style={{ display: 'grid', gap: 2, fontSize: 11.5 }}>
                          <span>{tr('B · Hiệu lực (as_of)')}</span>
                          <input
                            type="date"
                            aria-label={tr('Mốc B as_of')}
                            value={toInputDateValue(compareAsOfB)}
                            onChange={(e) => setCompareAsOfB(parseAxisInput(e.target.value))}
                          />
                        </label>
                        <label style={{ display: 'grid', gap: 2, fontSize: 11.5 }}>
                          <span>{tr('B · Thời điểm biết (known_at)')}</span>
                          <input
                            type="date"
                            aria-label={tr('Mốc B known_at')}
                            value={toInputDateValue(compareKnownAtB)}
                            onChange={(e) => setCompareKnownAtB(parseAxisInput(e.target.value))}
                          />
                        </label>
                      </div>
                    </div>

                    {compareError && (
                      <p role="alert" className="history-notice is-error">
                        {msgText(compareError)}
                      </p>
                    )}

                    {compareDiff && (
                      <div className="history-delta-lists">
                        <div className="history-delta-card">
                          <h4>{tr('Kết quả tại Mốc A ({n})', { n: compareResultA?.length ?? 0 })}</h4>
                          {compareResultA && compareResultA.length > 0 ? (
                            <ul>
                              {compareResultA.map((m) => (
                                <li key={`cmpA:${m.id}`}>
                                  <span style={biTemporalChipStyle}>{memoryKindLabel(m.kind)}</span>
                                  <span>{m.text}</span>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p className="history-muted">{tr('Không có quyết định nào tại Mốc A.')}</p>
                          )}
                        </div>
                        <div className="history-delta-card">
                          <h4>{tr('Kết quả tại Mốc B ({n})', { n: compareResultB?.length ?? 0 })}</h4>
                          {compareResultB && compareResultB.length > 0 ? (
                            <ul>
                              {compareResultB.map((m) => (
                                <li key={`cmpB:${m.id}`}>
                                  <span style={biTemporalChipStyle}>{memoryKindLabel(m.kind)}</span>
                                  <span>{m.text}</span>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p className="history-muted">{tr('Không có quyết định nào tại Mốc B.')}</p>
                          )}
                        </div>
                        {compareDiff.superseded.length > 0 && (
                          <div className="history-delta-card">
                            <h4>{tr('Quyết định thay thế A → B ({n})', { n: compareDiff.superseded.length })}</h4>
                            <ul>
                              {compareDiff.superseded.map(({ from, to }) => (
                                <li key={`sup:${from.id}->${to.id}`}>
                                  <span className="history-delta-tag is-mod">~</span>
                                  <span>
                                    #{from.id} ({from.text}) → #{to.id} ({to.text})
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {memoryLoading && (
                <CanvasState kind="loading" message={tr('Đang truy vấn trí nhớ hai trục thời gian…')} />
              )}
              {memoryError && (
                <p role="alert" className="history-notice is-error">
                  {msgText(memoryError)}
                </p>
              )}

              {memoryConflictNodes.length > 0 && (
                <div className="history-notice is-error" role="status">
                  {tr('Phát hiện xung đột quyết định đang cùng hiệu lực tại {n} nút: {nodes}', {
                    n: memoryConflictNodes.length,
                    nodes: memoryConflictNodes.slice(0, 3).join(', ')
                  })}
                </div>
              )}

              {!memoryLoading && visibleMemoryRecords.length === 0 ? (
                <p className="history-empty-inline">
                  {tr('Không có bản ghi tri thức nào khớp cặp mốc thời gian và bộ lọc hiện tại.')}
                </p>
              ) : (
                <ul
                  style={{
                    listStyle: 'none',
                    margin: 0,
                    padding: 0,
                    display: 'grid',
                    gap: 8
                  }}
                >
                  {visibleMemoryRecords.map((m) => {
                    const validAtMissing = m.valid_at == null || m.valid_at_unknown === true
                    const isExpired = m.trang_thai === 'het_hieu_luc'
                    const needsReview = m.trang_thai === 'can_ra_lai' || m.needs_review === true
                    return (
                      <li key={m.id} style={biTemporalCardStyle}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                          <span style={biTemporalChipStyle}>{memoryKindLabel(m.kind)}</span>
                          {isExpired ? (
                            <span className="history-risk-badge is-danger">{tr('Hết hiệu lực')}</span>
                          ) : needsReview ? (
                            <span className="history-risk-badge is-warn">{tr('Cần rà lại')}</span>
                          ) : (
                            <span className="history-risk-badge is-safe">{tr('Hiệu lực')}</span>
                          )}
                          <span style={biTemporalChipStyle}>
                            {validAtMissing
                              ? tr('Mốc hiệu lực: Chưa xác định')
                              : tr('Hiệu lực: {date}', { date: formatAxisDate(m.valid_at) })}
                          </span>
                          <span style={biTemporalChipStyle}>
                            {tr('Biết lúc: {date}', { date: formatAxisDate(m.created_at) || String(m.created_at) })}
                          </span>
                          {m.invalid_at != null && (
                            <span style={biTemporalChipStyle}>
                              {tr('Hết hiệu lực lúc: {date}', { date: formatAxisDate(m.invalid_at) })}
                            </span>
                          )}
                          {m.expired_at != null && (
                            <span style={biTemporalChipStyle}>
                              {tr('Hệ thống ghi nhận thay thế: {date}', { date: formatAxisDate(m.expired_at) })}
                            </span>
                          )}
                          {m.superseded_by != null && (
                            <span className="mono muted" style={{ fontSize: 11 }}>
                              {tr('Thay bởi #{id}', { id: m.superseded_by })}
                            </span>
                          )}
                        </div>
                        <p style={{ margin: 0, fontSize: 13 }}>{m.text}</p>
                        {m.correction && (
                          <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                            → {m.correction}
                          </p>
                        )}
                        {m.node_ids.length > 0 && (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                            {m.node_ids.map((nid) => (
                              <button
                                key={`${m.id}:${nid}`}
                                type="button"
                                className="history-file-chip"
                                onClick={() => handleCrossLink('graph', { id: nid })}
                              >
                                {nid}
                              </button>
                            ))}
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          )}

          {subView === 'lessons' && (
            <section className="history-section" aria-label={tr('Lớp bài học và bằng chứng nguồn')}>
              {lessonsLoading && (
                <CanvasState kind="loading" message={tr('Đang tổng hợp bài học từ các phản hồi đã lọc SourcePolicy…')} />
              )}
              {lessonsError && (
                <div className="history-notice is-error" role="alert">
                  <span>{msgText(lessonsError)}</span>
                  <button
                    type="button"
                    className="link small"
                    style={{ marginLeft: 8 }}
                    onClick={() => setReloadSeq((n) => n + 1)}
                  >
                    {tr('Thử lại')}
                  </button>
                </div>
              )}

              {!lessonsLoading && !lessonsError && !lessonsData && (
                <p className="history-empty-inline">{tr('Chưa có dữ liệu bài học.')}</p>
              )}

              {lessonsData && (
                <>
                  <div className="history-delta-summary">
                    <div className="history-delta-kpi">
                      <strong>{formatNumber(lessonsData.total)}</strong>
                      <span>{tr('Tổng phản hồi (đã lọc)')}</span>
                    </div>
                    <div className="history-delta-kpi is-add">
                      <strong>{formatNumber(lessonsData.counts.useful)}</strong>
                      <span>{tr('Hữu ích')}</span>
                    </div>
                    <div className="history-delta-kpi is-del">
                      <strong>{formatNumber(lessonsData.counts.dead_end)}</strong>
                      <span>{tr('Ngõ cụt')}</span>
                    </div>
                    <div className="history-delta-kpi is-mod">
                      <strong>{formatNumber(lessonsData.counts.corrected)}</strong>
                      <span>{tr('Đã sửa')}</span>
                    </div>
                    {typeof lessonsData.independent_sources === 'number' && (
                      <div className="history-delta-kpi">
                        <strong>{formatNumber(lessonsData.independent_sources)}</strong>
                        <span>{tr('Nguồn độc lập (khử trùng hash)')}</span>
                      </div>
                    )}
                  </div>

                  <div
                    role="group"
                    aria-label={tr('Lọc nhóm bài học')}
                    style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}
                  >
                    {(
                      [
                        ['all', tr('Tất cả')],
                        ['preferred', tr('Nguồn tin cậy ({n})', { n: lessonsData.preferred.length })],
                        ['tentative', tr('Mới thấy hữu ích ({n})', { n: lessonsData.tentative.length })],
                        ['contested', tr('Trái chiều ({n})', { n: lessonsData.contested.length })],
                        ['dead_ends', tr('Ngõ cụt ({n})', { n: lessonsData.dead_ends.length })],
                        ['corrections', tr('Đã sửa ({n})', { n: lessonsData.corrections.length })]
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={lessonFilter === key}
                        className={`history-rewind-tick${lessonFilter === key ? ' is-active' : ''}`}
                        onClick={() => setLessonFilter(key)}
                      >
                        {label}
                      </button>
                    ))}
                    <span className="history-risk-badge is-safe" style={{ marginLeft: 'auto' }}>
                      {tr('Đã lọc SourcePolicy · ngưỡng {k}×', { k: lessonsData.min_corroboration })}
                    </span>
                  </div>

                  {lessonsData.total === 0 && (
                    <p className="history-empty-inline">
                      {tr('Chưa có bài học nào sau lọc SourcePolicy.')}
                    </p>
                  )}

                  {(
                    [
                      ['preferred', tr('Nguồn tin cậy'), lessonsData.preferred, 'is-safe'],
                      ['tentative', tr('Mới thấy hữu ích'), lessonsData.tentative, 'is-warn'],
                      ['contested', tr('Có ý kiến trái chiều (giữ cả hai phía nguồn)'), lessonsData.contested, 'is-danger']
                    ] as const
                  ).map(([groupKey, groupTitle, entries, badgeTone]) => {
                    if (lessonFilter !== 'all' && lessonFilter !== groupKey) return null
                    if (entries.length === 0) return null
                    return (
                      <div key={groupKey} className="history-delta-card">
                        <h4>{groupTitle} ({entries.length})</h4>
                        <ul style={{ display: 'grid', gap: 8 }}>
                          {entries.map((entry) => {
                            const evList = lessonsData.evidence?.[entry.node] ?? []
                            return (
                              <li
                                key={`${groupKey}:${entry.node}`}
                                style={{
                                  display: 'flex',
                                  flexDirection: 'column',
                                  alignItems: 'stretch',
                                  gap: 4,
                                  padding: '6px 8px',
                                  border: '1px solid var(--color-border)',
                                  borderRadius: 6,
                                  background: 'var(--panel)'
                                }}
                              >
                                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                                  <button
                                    type="button"
                                    className="history-file-link"
                                    onClick={() => handleCrossLink('graph', { id: entry.node })}
                                  >
                                    {lessonsData.labels[entry.node] ?? entry.node}
                                  </button>
                                  <span className={`history-risk-badge ${badgeTone}`}>
                                    {lessonVerdictLabel(entry.verdict)}
                                  </span>
                                  <span style={biTemporalChipStyle}>
                                    {tr('Điểm: {score}', { score: entry.score.toFixed(2) })}
                                  </span>
                                  {entry.n != null && (
                                    <span style={biTemporalChipStyle}>
                                      {tr('{n} phản hồi', { n: entry.n })}
                                    </span>
                                  )}
                                  {(entry.pos != null || entry.neg != null) && (
                                    <span style={biTemporalChipStyle}>
                                      +{entry.pos ?? 0} / -{entry.neg ?? 0}
                                    </span>
                                  )}
                                </div>
                                {groupKey === 'contested' && (
                                  <p className="muted" style={{ margin: 0, fontSize: 11.5 }}>
                                    {tr('Giữ nguyên các nhận xét trái chiều theo nguồn độc lập; không tự sửa cạnh mã.')}
                                  </p>
                                )}
                                {evList.length > 0 && (
                                  <ul style={{ margin: '2px 0 0', paddingLeft: 16, display: 'grid', gap: 2 }}>
                                    {evList.map((ev, idx) => (
                                      <li key={`${entry.node}:ev:${idx}`} style={{ fontSize: 11.5 }}>
                                        <span>[{ev.outcome}] {ev.question}</span>
                                        {ev.date && <span className="muted"> · {ev.date.slice(0, 10)}</span>}
                                      </li>
                                    ))}
                                  </ul>
                                )}
                              </li>
                            )
                          })}
                        </ul>
                      </div>
                    )
                  })}

                  {(lessonFilter === 'all' || lessonFilter === 'dead_ends') && lessonsData.dead_ends.length > 0 && (
                    <div className="history-delta-card">
                      <h4>{tr('Ngõ cụt đã ghi nhận ({n})', { n: lessonsData.dead_ends.length })}</h4>
                      <ul>
                        {lessonsData.dead_ends.map((d, idx) => (
                          <li key={`de:${idx}:${d.question}`}>
                            <span>{d.question}</span>
                            {d.date && <span className="muted"> · {d.date.slice(0, 10)}</span>}
                            {d.nodes.map((nid) => (
                              <button
                                key={`de:${idx}:${nid}`}
                                type="button"
                                className="history-file-chip"
                                onClick={() => handleCrossLink('graph', { id: nid })}
                              >
                                {lessonsData.labels[nid] ?? nid}
                              </button>
                            ))}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {(lessonFilter === 'all' || lessonFilter === 'corrections') && lessonsData.corrections.length > 0 && (
                    <div className="history-delta-card">
                      <h4>{tr('Câu trả lời đã hiệu đính ({n})', { n: lessonsData.corrections.length })}</h4>
                      <ul>
                        {lessonsData.corrections.map((c, idx) => (
                          <li key={`cor:${idx}:${c.question}`}>
                            <strong>{c.question}</strong>
                            <span>→ {c.correction}</span>
                            {c.date && <span className="muted"> · {c.date.slice(0, 10)}</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </section>
          )}
        </div>
      )}
    </ViewShell>
    </div>
  )
}
