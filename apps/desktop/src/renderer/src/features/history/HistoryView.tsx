import type { ArchDelta, ArchDeltaOptions, ArchSnapshotSummary } from '@nexgraph/contracts/graph-types'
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
import { useCallback, useEffect, useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatDate, formatNumber, getLocale } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { CanvasState } from '../../shared/ui/CanvasState'
import { Icon } from '../../shared/ui/icons'
import { ViewShell, breakablePath, type ViewAskContext } from '../../shared/ui/ViewShell'
import './history-view.css'

export type HistorySubView = 'timeline' | 'hotspots' | 'bus_factor' | 'coupling' | 'rewind'

interface HistoryBridge {
  history?: {
    get?: (projectId: string, opts?: { maxCommits?: number; lang?: 'vi' | 'en' }) => Promise<GitHistoryData>
  }
  arch?: {
    delta?: (projectId: string, opts?: ArchDeltaOptions) => Promise<ArchDelta>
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
  /** Bộ nạp lịch sử Git tuỳ chọn; mặc định gọi `window.nexgraph.history.get(projectId)`. */
  loadHistory?: (projectId: string) => Promise<GitHistoryData>
  /** Bộ nạp delta kiến trúc giữa hai mốc snapshot/commit cho chế độ Tua lại Kiến trúc. */
  loadDelta?: (projectId: string, opts?: ArchDeltaOptions) => Promise<ArchDelta>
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

interface NormalizedRewindStep {
  snapshot: ArchSnapshotSummary
  label: string
  blocksCount?: number
  linksCount?: number
  delta?: ArchDelta | null
}

/**
 * Thẻ Lịch sử Git & Tua lại Kiến trúc (M4):
 * - Timeline Commit (lọc theo tác giả & tìm kiếm)
 * - Heatmap Hotspot (`freq × complexity` với thanh cường độ & mở mã nguồn)
 * - Bus Factor & Sở hữu (cảnh báo khi 1 người giữ > 75%)
 * - Change Coupling (cặp tệp hay thay đổi cùng nhau)
 * - Tua lại Kiến trúc (slider/stepper qua các mốc `anh_chup_kien_truc` + diff cấu trúc).
 */
export function HistoryView({
  projectId,
  projectName,
  revision = 0,
  initialSubView,
  data: injectedData,
  loadHistory,
  loadDelta,
  onOpenCode,
  onOpenTab,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExport,
  onCrossLink,
  onReindex
}: HistoryViewProps) {
  const [fetchedData, setFetchedData] = useState<GitHistoryData | null>(injectedData ?? null)
  const [loading, setLoading] = useState(injectedData === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [subView, setSubView] = useState<HistorySubView>(initialSubView ?? 'timeline')
  const [authorFilter, setAuthorFilter] = useState<string>('ALL')
  const [query, setQuery] = useState('')
  const [expandedCommitSha, setExpandedCommitSha] = useState<string | null>(null)

  const [rewindIndex, setRewindIndex] = useState<number>(0)
  const [fetchedDeltas, setFetchedDeltas] = useState<Record<string, ArchDelta>>({})
  const [deltaLoadingKey, setDeltaLoadingKey] = useState<string | null>(null)
  const [deltaError, setDeltaError] = useState<Message | null>(null)

  const [pinned, setPinned] = useState(false)
  const [busyAction, setBusyAction] = useState<'export' | 'pin' | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)

  useEffect(() => {
    if (injectedData !== undefined) {
      setFetchedData(injectedData)
      setLoading(false)
      setError(null)
      return
    }
    void revision
    void reloadSeq
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as HistoryBridge | undefined) : undefined
    const bridgeGet = bridge?.history?.get
    const loader = loadHistory ?? (bridgeGet ? (pid: string) => bridgeGet(pid, { lang: getLocale() }) : undefined)
    if (!loader) {
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    void loader(projectId)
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
  }, [projectId, revision, reloadSeq, injectedData, loadHistory])

  const historyData = injectedData !== undefined ? injectedData : fetchedData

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
    ? `${prevRewindStep?.snapshot.commit_sha ?? 'empty'}->${activeRewindStep.snapshot.commit_sha}`
    : null

  useEffect(() => {
    if (subView !== 'rewind' || !activeRewindStep || !activeDeltaKey) return
    if (activeRewindStep.delta || fetchedDeltas[activeDeltaKey]) return
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as HistoryBridge | undefined) : undefined
    const deltaLoader = loadDelta ?? bridge?.arch?.delta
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

  const sortedHotspots = useMemo(() => {
    if (!historyData) return []
    const needle = query.trim().toLowerCase()
    return [...historyData.hotspots]
      .filter((h) => {
        if (authorFilter !== 'ALL' && h.primary_author && h.primary_author !== authorFilter) return false
        if (authorFilter !== 'ALL' && !h.primary_author) return false
        if (!needle) return true
        return h.file.toLowerCase().includes(needle) || (h.primary_author ?? '').toLowerCase().includes(needle)
      })
      .sort((a, b) => b.score - a.score || b.commits - a.commits)
  }, [historyData, authorFilter, query])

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

  if (loading) {
    return (
      <ViewShell viewId="history" title={tr('Lịch sử Git')}>
        <CanvasState kind="loading" message={tr('Đang phân tích lịch sử commit và hotspot…')} />
      </ViewShell>
    )
  }

  if (error) {
    return (
      <ViewShell viewId="history" title={tr('Lịch sử Git')}>
        <CanvasState kind="error" message={msgText(error)} onRetry={() => setReloadSeq((n) => n + 1)} />
      </ViewShell>
    )
  }

  const isNonGit = !historyData || !historyData.has_git

  const toolbar = !isNonGit && (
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
          <span className="history-subtab-count">{historyData.commits.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'hotspots'}
          className="history-subtab"
          onClick={() => setSubView('hotspots')}
        >
          <span>{tr('Heatmap Hotspot')}</span>
          <span className="history-subtab-count">{historyData.hotspots.length}</span>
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
          <span className="history-subtab-count">{historyData.change_coupling.length}</span>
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
      </div>

      {subView !== 'rewind' && (
        <div className="history-filters">
          {subView !== 'coupling' && authors.length > 0 && (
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
          <input
            type="search"
            className="history-search"
            aria-label={tr('Tìm commit, tác giả hoặc đường dẫn tệp')}
            placeholder={tr('Tìm commit, tác giả, tệp…')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}
    </div>
  )

  return (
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
      {historyData && !isNonGit && (
        <div className="history-root">
          {notice && (
            <p className="history-notice" role="status">
              {msgText(notice)}
            </p>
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
                          <th>{tr('Tác giả chính')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sortedHotspots.map((hotspot: GitHotspotItem, idx: number) => {
                          const ratio = Math.min(1, Math.max(0, hotspot.score / maxHotspotScore))
                          const pct = Math.max(6, Math.round(ratio * 100))
                          const tone = heatTone(ratio)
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
                              </td>
                              <td className="history-num">{formatNumber(hotspot.commits)}</td>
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
                          <th>{tr('Cùng thay đổi')}</th>
                          <th>{tr('Mức độ liên kết')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredCoupling.map((pair: GitChangeCouplingPair) => {
                          const pct = Math.min(100, Math.max(0, Math.round(pair.coupling_pct)))
                          return (
                            <tr key={`${pair.file_a}::${pair.file_b}`}>
                              <td className="history-file-cell">
                                <button
                                  type="button"
                                  className="history-file-link"
                                  title={pair.file_a}
                                  onClick={() => onOpenCode(pair.file_a, 1)}
                                >
                                  {breakablePath(pair.file_a)}
                                </button>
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
                              </td>
                              <td className="history-num">{formatNumber(pair.co_changes)}</td>
                              <td>
                                <div className="history-heat-cell">
                                  <div className="history-heat-track" aria-hidden="true">
                                    <div className="history-heat-fill is-coupling" style={{ width: `${Math.max(6, pct)}%` }} />
                                  </div>
                                  <span className="history-num">{pct}%</span>
                                </div>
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
        </div>
      )}
    </ViewShell>
  )
}
