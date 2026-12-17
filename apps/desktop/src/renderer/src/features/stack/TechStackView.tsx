import type {
  TechCategory,
  TechDependencyItem,
  TechRadarRing,
  TechStackData
} from '@nexgraph/contracts/m2-views'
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
import { formatNumber } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { CanvasState } from '../../shared/ui/CanvasState'
import { ViewShell, breakablePath, type ViewAskContext } from '../../shared/ui/ViewShell'
import './stack-view.css'

interface StackBridge {
  stack?: {
    get?: (projectId: string) => Promise<TechStackData>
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

export interface TechStackViewProps {
  projectId: string
  projectName?: string
  revision?: number
  /** Dữ liệu truyền trực tiếp cho unit test hoặc preloaded state. */
  data?: TechStackData | null
  /** Bộ nạp tuỳ chọn; mặc định gọi `window.nexgraph.stack.get(projectId)`. */
  loadTechStack?: (projectId: string) => Promise<TechStackData>
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onOpenTab?: (tabId: string) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExport?: (format: ViewExportFormat, data: TechStackData) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
}

export type StackDisplayMode = 'all' | 'table' | 'radar'

const RADAR_RINGS: readonly {
  ring: TechRadarRing
  hint: string
  toneClass: string
  color: string
  innerR: number
  outerR: number
}[] = [
  { ring: 'Adopt', hint: 'Dùng phổ biến, có lockfile và import thực tế', toneClass: 'is-adopt', color: '#177548', innerR: 18, outerR: 62 },
  { ring: 'Trial', hint: 'Đang dùng thử hoặc số lượng import còn ít', toneClass: 'is-trial', color: '#205eac', innerR: 66, outerR: 106 },
  { ring: 'Assess', hint: 'Chỉ có trong dev/test hoặc cần đánh giá thêm', toneClass: 'is-assess', color: '#8a530a', innerR: 110, outerR: 146 },
  { ring: 'Hold', hint: 'Khai báo trong manifest nhưng không thấy import thực tế', toneClass: 'is-hold', color: '#ac2636', innerR: 150, outerR: 184 }
]

const CATEGORY_LABELS: Record<TechCategory | string, string> = {
  web: 'Web / API',
  orm_db: 'ORM & DB',
  ui: 'UI / Giao diện',
  state: 'Quản lý trạng thái',
  test: 'Kiểm thử',
  build_cli: 'Build & CLI',
  security_auth: 'Bảo mật & Auth',
  ai_ml: 'AI / ML',
  observability: 'Giám sát & Log',
  other: 'Khác'
}

const SUPPORTED_MANIFESTS = [
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'pubspec.yaml',
  '*.csproj',
  'pom.xml',
  'build.gradle(.kts)',
  'go.mod',
  'Cargo.toml',
  'composer.json',
  'Gemfile',
  'Package.swift'
]

const STACK_EXPORT_FORMATS: readonly ViewExportFormat[] = ['markdown', 'csv', 'svg', 'png']

function categoryLabel(cat: string): string {
  const raw = CATEGORY_LABELS[cat]
  return raw ? tr(raw) : cat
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

interface NormalizedDep {
  id: string
  name: string
  ecosystem: string
  version: string | null
  resolved_version?: string | null
  license?: string | null
  category: string
  dev_only: boolean
  manifest_path: string
  line?: number | null
  import_count: number
  unused_declared: boolean
  usage_tracked: boolean
  radar_ring: TechRadarRing
  radar_reason?: string | null
  sample_files?: string[]
}

interface NormalizedStackData {
  manifests: TechStackData['manifests']
  dependencies: NormalizedDep[]
  ecosystems: string[]
  categories: string[]
  supported_manifests?: string[]
  stats: {
    total_manifests: number
    total_dependencies: number
    unused_declared: number
    ecosystems: Record<string, number>
  }
  confidence?: TechStackData['confidence']
  evidence?: TechStackData['evidence']
}

const USAGE_UNTRACKED_HINT =
  'Trình quản lý gói tự nạp thư viện này (Bundler/Composer), không đếm được số tệp import.'

function normalizeDep(d: TechDependencyItem, idx: number): NormalizedDep {
  const manifestPath = d.manifest_path ?? d.manifest_file ?? ''
  return {
    id: d.id ?? `${d.ecosystem}:${d.name}:${manifestPath}:${idx}`,
    name: d.name,
    ecosystem: d.ecosystem,
    version: d.version,
    resolved_version: d.resolved_version,
    license: d.license,
    category: d.category,
    dev_only: Boolean(d.dev_only ?? d.is_dev),
    manifest_path: manifestPath,
    line: d.line,
    import_count: d.import_count ?? d.import_files_count ?? 0,
    unused_declared: d.unused_declared,
    usage_tracked: d.usage_tracked !== false,
    radar_ring: d.radar_ring,
    radar_reason: d.radar_reason,
    sample_files: d.sample_files ?? d.importing_files
  }
}

function normalizeTechStack(raw: TechStackData): NormalizedStackData {
  const dependencies = raw.dependencies.map(normalizeDep)

  const ecoMap: Record<string, number> = {}
  if (raw.stats.ecosystems && !Array.isArray(raw.stats.ecosystems)) {
    Object.assign(ecoMap, raw.stats.ecosystems)
  } else {
    for (const d of dependencies) {
      ecoMap[d.ecosystem] = (ecoMap[d.ecosystem] ?? 0) + 1
    }
  }
  const ecoList = Array.isArray(raw.stats.ecosystems)
    ? raw.stats.ecosystems
    : (raw.ecosystems ?? Object.keys(ecoMap))

  return {
    manifests: raw.manifests,
    dependencies,
    ecosystems: ecoList,
    categories: raw.categories ?? [],
    supported_manifests: raw.supported_manifests,
    stats: {
      total_manifests: raw.stats.total_manifests ?? raw.stats.manifests_count ?? raw.manifests.length,
      total_dependencies: raw.stats.total_dependencies ?? raw.stats.total_deps ?? dependencies.length,
      unused_declared: raw.stats.unused_declared ?? raw.stats.unused_count ?? dependencies.filter((d) => d.unused_declared).length,
      ecosystems: ecoMap
    },
    confidence: raw.confidence,
    evidence: raw.evidence
  }
}

/** Sinh Markdown báo cáo Tech Stack & Tech Radar. */
export function buildStackMarkdown(rawData: TechStackData): string {
  const data = normalizeTechStack(rawData)
  const lines: string[] = [
    `# ${tr('Tech Stack & Phụ thuộc')}`,
    '',
    `- **${tr('Số manifest')}:** ${data.stats.total_manifests}`,
    `- **${tr('Tổng thư viện')}:** ${data.stats.total_dependencies}`,
    `- **${tr('Chưa thấy import (unused_declared)')}:** ${data.stats.unused_declared}`,
    '',
    '| Thư viện | Hệ sinh thái | Phiên bản | Giấy phép | Nhóm | Import | Tech Radar | Ghi chú |',
    '| --- | --- | --- | --- | --- | ---: | --- | --- |'
  ]
  for (const d of data.dependencies) {
    const ver = d.resolved_version ? `${d.version ?? ''} (→ ${d.resolved_version})`.trim() : (d.version ?? '—')
    const note = d.unused_declared ? 'unused_declared' : d.dev_only ? 'dev' : 'active'
    lines.push(
      `| \`${d.name}\` | ${d.ecosystem} | ${ver} | ${d.license ?? '—'} | ${categoryLabel(d.category)} | ${d.import_count} | ${d.radar_ring} | ${note} |`
    )
  }
  return `${lines.join('\n')}\n`
}

/** Sinh CSV danh sách phụ thuộc. */
export function buildStackCsv(rawData: TechStackData): string {
  const data = normalizeTechStack(rawData)
  const header = [
    'name',
    'ecosystem',
    'version',
    'resolved_version',
    'license',
    'category',
    'import_count',
    'unused_declared',
    'radar_ring',
    'manifest_path'
  ]
  const rows = data.dependencies.map((d) => [
    d.name,
    d.ecosystem,
    d.version ?? '',
    d.resolved_version ?? '',
    d.license ?? '',
    d.category,
    d.import_count,
    d.unused_declared,
    d.radar_ring,
    d.manifest_path
  ])
  return `${[header, ...rows].map((row) => row.map(escapeCsv).join(',')).join('\n')}\n`
}

const RADAR_MAX_LABELS = 10

interface RadarBlip {
  dep: NormalizedDep
  x: number
  y: number
  color: string
}

/**
 * Chọn tham lam các blip được gắn nhãn cố định: ưu tiên thư viện import nhiều, bỏ nhãn đè lên nhãn đã chọn
 * hoặc tràn khỏi khung 400×400 (ước lượng 5.6px mỗi ký tự mono 9px).
 */
export function pickRadarLabels(
  blips: ReadonlyArray<{ dep: { id: string; name: string; import_count: number }; x: number; y: number }>,
  max: number
): Set<string> {
  const chosen = new Set<string>()
  const boxes: Array<[number, number, number, number]> = []
  const ordered = [...blips].sort((a, b) => b.dep.import_count - a.dep.import_count)
  for (const b of ordered) {
    if (chosen.size >= max) break
    const x1 = b.x - 6
    const x2 = b.x + 8 + b.dep.name.length * 5.6
    const y1 = b.y - 8
    const y2 = b.y + 6
    if (x2 > 400) continue
    if (boxes.some(([a1, b1, a2, b2]) => x1 < a2 && a1 < x2 && y1 < b2 && b1 < y2)) continue
    boxes.push([x1, y1, x2, y2])
    chosen.add(b.dep.id)
  }
  return chosen
}

function computeRadarBlips(rawDeps: readonly TechDependencyItem[]): RadarBlip[] {
  const deps = rawDeps.map(normalizeDep)
  const cx = 200
  const cy = 200
  const byRing = new Map<TechRadarRing, NormalizedDep[]>()
  for (const r of RADAR_RINGS) byRing.set(r.ring, [])
  for (const dep of deps) {
    const list = byRing.get(dep.radar_ring) ?? byRing.get('Assess')
    list?.push(dep)
  }

  const blips: RadarBlip[] = []
  for (const ringMeta of RADAR_RINGS) {
    const items = byRing.get(ringMeta.ring) ?? []
    const count = items.length
    if (count === 0) continue
    const midR = (ringMeta.innerR + ringMeta.outerR) / 2
    const spreadR = Math.max(4, (ringMeta.outerR - ringMeta.innerR) * 0.28)
    items.forEach((dep, idx) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * idx) / count + (idx % 2 === 0 ? 0.14 : -0.14)
      const r = midR + ((idx % 3) - 1) * (spreadR * 0.65)
      blips.push({
        dep,
        x: Math.round((cx + r * Math.cos(angle)) * 10) / 10,
        y: Math.round((cy + r * Math.sin(angle)) * 10) / 10,
        color: ringMeta.color
      })
    })
  }
  return blips
}

/** Sinh SVG biểu đồ Tech Radar 4 vòng để xuất nhanh. */
export function buildStackRadarSvg(deps: readonly TechDependencyItem[]): string {
  const blips = computeRadarBlips(deps.slice(0, 48))
  const circles = RADAR_RINGS.map(
    (r) =>
      `<circle cx="200" cy="200" r="${r.outerR}" fill="none" stroke="${r.color}" stroke-opacity="0.35" stroke-width="1.5" /><text x="204" y="${200 - r.outerR + 14}" font-family="sans-serif" font-size="11" font-weight="700" fill="${r.color}">${r.ring}</text>`
  ).join('')
  const dots = blips
    .map(
      (b) =>
        `<circle cx="${b.x}" cy="${b.y}" r="5" fill="${b.color}" /><text x="${b.x + 8}" y="${b.y + 3}" font-family="monospace" font-size="9.5" fill="#172536">${escapeXml(b.dep.name)}</text>`
    )
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="460" height="400" viewBox="0 0 460 400"><rect width="100%" height="100%" fill="#ffffff" />${circles}<line x1="200" y1="12" x2="200" y2="388" stroke="#ccd7e3" stroke-dasharray="4 4" /><line x1="12" y1="200" x2="388" y2="200" stroke="#ccd7e3" stroke-dasharray="4 4" />${dots}</svg>`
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
 * Thẻ Tech Stack & Phụ thuộc (M2):
 * - Bảng thư viện (phiên bản, giấy phép, nhóm, số tệp import, cảnh báo `unused_declared`)
 * - Biểu đồ + lưới Tech Radar 4 vòng (`Adopt` / `Trial` / `Assess` / `Hold`)
 * - Bộ lọc theo hệ sinh thái, nhóm chức năng, chỉ xem chưa dùng và tìm kiếm.
 */
export function TechStackView({
  projectId,
  projectName,
  revision = 0,
  data: injectedData,
  loadTechStack,
  onOpenCode,
  onOpenTab,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExport,
  onCrossLink,
  onReindex
}: TechStackViewProps) {
  const [fetchedData, setFetchedData] = useState<TechStackData | null>(injectedData ?? null)
  const [loading, setLoading] = useState(injectedData === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [displayMode, setDisplayMode] = useState<StackDisplayMode>('all')
  const [ecosystemFilter, setEcosystemFilter] = useState<string>('ALL')
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL')
  const [ringFilter, setRingFilter] = useState<TechRadarRing | 'ALL'>('ALL')
  const [unusedOnly, setUnusedOnly] = useState(false)
  const [query, setQuery] = useState('')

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
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StackBridge | undefined) : undefined
    const loader = loadTechStack ?? bridge?.stack?.get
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
  }, [projectId, revision, reloadSeq, injectedData, loadTechStack])

  const rawStackData = injectedData !== undefined ? injectedData : fetchedData
  const stackData = useMemo(() => (rawStackData ? normalizeTechStack(rawStackData) : null), [rawStackData])

  const ecosystems = useMemo(() => {
    if (!stackData) return []
    const set = new Set<string>(stackData.ecosystems ?? Object.keys(stackData.stats.ecosystems ?? {}))
    for (const d of stackData.dependencies) set.add(d.ecosystem)
    for (const m of stackData.manifests) set.add(m.ecosystem)
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [stackData])

  const categories = useMemo(() => {
    if (!stackData) return []
    const set = new Set<string>(stackData.categories ?? [])
    for (const d of stackData.dependencies) set.add(d.category)
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [stackData])

  const filteredDeps = useMemo(() => {
    if (!stackData) return []
    const needle = query.trim().toLowerCase()
    return stackData.dependencies.filter((d) => {
      if (ecosystemFilter !== 'ALL' && d.ecosystem !== ecosystemFilter) return false
      if (categoryFilter !== 'ALL' && d.category !== categoryFilter) return false
      if (ringFilter !== 'ALL' && d.radar_ring !== ringFilter) return false
      if (unusedOnly && !d.unused_declared) return false
      if (!needle) return true
      const hay = [
        d.name,
        d.ecosystem,
        d.version ?? '',
        d.resolved_version ?? '',
        d.license ?? '',
        d.category,
        categoryLabel(d.category),
        d.manifest_path
      ]
      return hay.some((item) => item.toLowerCase().includes(needle))
    })
  }, [stackData, ecosystemFilter, categoryFilter, ringFilter, unusedOnly, query])

  const radarGroups = useMemo(() => {
    return RADAR_RINGS.map((meta) => ({
      ...meta,
      items: filteredDeps.filter((d) => d.radar_ring === meta.ring)
    }))
  }, [filteredDeps])

  const radarBlips = useMemo(() => computeRadarBlips(filteredDeps.slice(0, 48)), [filteredDeps])
  // Chỉ gắn nhãn cố định cho các thư viện dùng nhiều nhất; còn lại hiện nhãn khi rê chuột để tránh chồng chữ.
  const labeledBlipIds = useMemo(() => pickRadarLabels(radarBlips, RADAR_MAX_LABELS), [radarBlips])

  const summaryData: ViewSummaryData | undefined = useMemo(() => {
    if (!stackData) return undefined
    const stats = stackData.stats
    const ecoCount = Object.keys(stats.ecosystems ?? {}).length || ecosystems.length
    return {
      title: tr('Tech stack & Phụ thuộc'),
      description: tr(
        '{deps} thư viện từ {manifests} tệp manifest ({ecosystems} hệ sinh thái), trong đó {unused} thư viện khai báo chưa thấy import.',
        {
          deps: formatNumber(stats.total_dependencies),
          manifests: formatNumber(stats.total_manifests),
          ecosystems: formatNumber(ecoCount),
          unused: formatNumber(stats.unused_declared)
        }
      ),
      confidence: stackData.confidence ?? (stats.total_dependencies > 0 ? 'EXTRACTED' : 'INFERRED'),
      metrics: [
        { id: 'stack_manifests', label: tr('Manifest'), value: formatNumber(stats.total_manifests), tone: 'blue' },
        { id: 'stack_deps', label: tr('Thư viện'), value: formatNumber(stats.total_dependencies), tone: 'teal' },
        {
          id: 'stack_unused',
          label: tr('Chưa dùng'),
          value: formatNumber(stats.unused_declared),
          tone: stats.unused_declared > 0 ? 'amber' : 'green'
        },
        { id: 'stack_ecosystems', label: tr('Hệ sinh thái'), value: formatNumber(ecoCount), tone: 'violet' }
      ]
    }
  }, [stackData, ecosystems.length])

  const evidenceItems: ViewEvidenceItem[] = useMemo(() => {
    if (!stackData) return []
    const items: ViewEvidenceItem[] = [...(stackData.evidence ?? [])]
    const seen = new Set(items.map((item) => `${item.file}:${item.line}`))
    for (const m of stackData.manifests) {
      const key = `${m.path}:1`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        id: `manifest:${m.path}`,
        file: m.path,
        line: 1,
        label: `${m.ecosystem} (${m.kind})`,
        snippet: m.lockfile_path ? `lockfile: ${m.lockfile_path}` : undefined,
        confidence: 'EXTRACTED'
      })
    }
    return items
  }, [stackData])

  const handleExport = useCallback(
    async (format: ViewExportFormat) => {
      if (!rawStackData || !stackData) return
      setBusyAction('export')
      setNotice(null)
      try {
        if (onExport) {
          await onExport(format, rawStackData)
          setNotice(msg('Đã xuất dữ liệu Tech stack ({format}).', { format: format.toUpperCase() }))
          return
        }
        const safeName = (projectName || 'nexgraph-stack').replace(/[^a-zA-Z0-9_-]+/g, '-')
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StackBridge | undefined) : undefined
        if (format === 'markdown') {
          triggerDownload(`${safeName}-tech-stack.md`, buildStackMarkdown(rawStackData), 'text/markdown;charset=utf-8')
          setNotice(msg('Đã xuất Tech stack Markdown (.md).'))
        } else if (format === 'csv') {
          triggerDownload(`${safeName}-tech-stack.csv`, buildStackCsv(rawStackData), 'text/csv;charset=utf-8')
          setNotice(msg('Đã xuất bảng phụ thuộc CSV (.csv).'))
        } else if (format === 'svg') {
          triggerDownload(`${safeName}-tech-radar.svg`, buildStackRadarSvg(filteredDeps), 'image/svg+xml;charset=utf-8')
          setNotice(msg('Đã xuất SVG Tech Radar.'))
        } else if (format === 'png') {
          const saved = await bridge?.exporter?.png?.(projectId, undefined, { mode: 'stack', hiRes: true })
          if (saved) setNotice(msg('Đã lưu ảnh: {path}', { path: saved }))
        }
      } finally {
        setBusyAction(null)
      }
    },
    [filteredDeps, onExport, projectId, projectName, rawStackData, stackData]
  )

  const handlePin = useCallback(async () => {
    if (!stackData) return
    setBusyAction('pin')
    try {
      const payload: CreatePinnedReportInput = {
        view_id: 'stack',
        title: `${tr('Tech stack')}: ${stackData.stats.total_dependencies} ${tr('thư viện')}`,
        kind: 'table',
        data: {
          stats: stackData.stats,
          manifests: stackData.manifests.map((m) => m.path),
          top_dependencies: stackData.dependencies.slice(0, 20).map((d) => ({
            name: d.name,
            version: d.version,
            category: d.category,
            radar_ring: d.radar_ring,
            import_count: d.import_count,
            unused_declared: d.unused_declared
          }))
        }
      }
      if (onPinReport) {
        await onPinReport(payload)
      } else {
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StackBridge | undefined) : undefined
        await bridge?.report?.pin?.(projectId, payload)
      }
      setPinned(true)
      setNotice(msg('Đã ghim Tech stack vào Báo cáo.'))
    } finally {
      setBusyAction(null)
    }
  }, [onPinReport, projectId, stackData])

  const handleCrossLink = useCallback(
    (target: CrossLinkTarget, entity?: CrossLinkEntity) => {
      if (onCrossLink) onCrossLink(target, entity)
      else onOpenTab?.(target)
    },
    [onCrossLink, onOpenTab]
  )

  if (loading) {
    return (
      <ViewShell viewId="stack" title={tr('Tech stack & Phụ thuộc')}>
        <CanvasState kind="loading" message={tr('Đang quét manifest và thống kê phụ thuộc…')} />
      </ViewShell>
    )
  }

  if (error) {
    return (
      <ViewShell viewId="stack" title={tr('Tech stack & Phụ thuộc')}>
        <CanvasState kind="error" message={msgText(error)} onRetry={() => setReloadSeq((n) => n + 1)} />
      </ViewShell>
    )
  }

  const isEmpty = !stackData || (stackData.manifests.length === 0 && stackData.dependencies.length === 0)

  const toolbar = !isEmpty && (
    <div className="stack-toolbar">
      <div className="stack-mode-tabs" role="tablist" aria-label={tr('Chế độ hiển thị Tech stack')}>
        <button
          type="button"
          role="tab"
          aria-selected={displayMode === 'all'}
          className="stack-mode-tab"
          onClick={() => setDisplayMode('all')}
        >
          {tr('Tất cả')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={displayMode === 'table'}
          className="stack-mode-tab"
          onClick={() => setDisplayMode('table')}
        >
          {tr('Bảng phụ thuộc')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={displayMode === 'radar'}
          className="stack-mode-tab"
          onClick={() => setDisplayMode('radar')}
        >
          Tech Radar
        </button>
      </div>

      {ecosystems.length > 0 && (
        <select
          className="stack-select"
          aria-label={tr('Lọc theo hệ sinh thái')}
          value={ecosystemFilter}
          onChange={(e) => setEcosystemFilter(e.target.value)}
        >
          <option value="ALL">{tr('Mọi hệ sinh thái')}</option>
          {ecosystems.map((eco) => (
            <option key={eco} value={eco}>
              {eco}
            </option>
          ))}
        </select>
      )}

      {categories.length > 0 && (
        <select
          className="stack-select"
          aria-label={tr('Lọc theo nhóm chức năng')}
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
        >
          <option value="ALL">{tr('Mọi nhóm chức năng')}</option>
          {categories.map((cat) => (
            <option key={cat} value={cat}>
              {categoryLabel(cat)}
            </option>
          ))}
        </select>
      )}

      <button
        type="button"
        className="stack-toggle-btn"
        aria-pressed={unusedOnly}
        onClick={() => setUnusedOnly((v) => !v)}
      >
        {tr('Chỉ xem chưa dùng')} ({stackData.stats.unused_declared})
      </button>

      <input
        type="search"
        className="stack-search"
        aria-label={tr('Tìm thư viện, giấy phép hoặc manifest')}
        placeholder={tr('Tìm thư viện, giấy phép…')}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
    </div>
  )

  return (
    <ViewShell
      viewId="stack"
      title={tr('Tech stack & Phụ thuộc')}
      summary={summaryData}
      toolbar={toolbar}
      filters={{ displayMode, ecosystem: ecosystemFilter, category: categoryFilter, ring: ringFilter, unusedOnly, query }}
      entityIds={filteredDeps.slice(0, 12).map((d) => d.id)}
      exportFormats={isEmpty ? undefined : STACK_EXPORT_FORMATS}
      onExport={isEmpty ? undefined : (fmt) => void handleExport(fmt)}
      onAskNex={isEmpty ? undefined : onAskNex}
      onAskDraw={isEmpty ? undefined : onAskDraw}
      onPinReport={isEmpty ? undefined : () => void handlePin()}
      pinned={pinned}
      busyAction={busyAction}
      crossLinkTargets={['graph', 'database', 'api', 'changes']}
      onCrossLink={onCrossLink || onOpenTab ? handleCrossLink : undefined}
      evidence={evidenceItems}
      onOpenCode={onOpenCode}
      empty={isEmpty}
      emptyGuide={{
        title: tr('Không phát hiện manifest phụ thuộc'),
        reason: tr('Không tìm thấy tệp khai báo thư viện hoặc gói phụ thuộc hợp lệ trong thư mục dự án (100% quét cục bộ, không gọi registry mạng).'),
        supportedItems: stackData?.supported_manifests ?? SUPPORTED_MANIFESTS,
        supportedLabel: tr('Manifest & Lockfile hỗ trợ'),
        actionLabel: onReindex ? tr('Quét lại dự án') : onOpenTab ? tr('Mở Tổng quan') : undefined,
        onAction: onReindex ?? (onOpenTab ? () => onOpenTab('overview') : undefined)
      }}
    >
      {stackData && !isEmpty && (
        <div className="stack-root">
          {notice && (
            <p className="stack-notice" role="status">
              {msgText(notice)}
            </p>
          )}

          {stackData.manifests.length > 0 && (
            <div className="stack-manifests" aria-label={tr('Danh sách tệp manifest')}>
              {stackData.manifests.map((m) => (
                <button
                  key={m.path}
                  type="button"
                  className="stack-manifest-chip"
                  title={m.lockfile_path ? `Lockfile: ${m.lockfile_path}` : m.path}
                  onClick={() => onOpenCode(m.path, 1)}
                >
                  <span className="stack-manifest-eco">{m.ecosystem}</span>
                  <span>{breakablePath(m.path)}</span>
                  {m.has_lockfile && <span className="stack-lock-tag">lock</span>}
                </button>
              ))}
            </div>
          )}

          {(displayMode === 'all' || displayMode === 'radar') && (
            <section className="stack-radar-section" aria-label="Tech Radar">
              <div className="stack-radar-head">
                <h3 className="stack-section-title">Tech Radar</h3>
                <div className="stack-ring-pills" role="group" aria-label={tr('Lọc theo vòng Tech Radar')}>
                  <button
                    type="button"
                    className="stack-ring-pill"
                    aria-pressed={ringFilter === 'ALL'}
                    onClick={() => setRingFilter('ALL')}
                  >
                    {tr('Tất cả')} ({filteredDeps.length})
                  </button>
                  {radarGroups.map((g) => (
                    <button
                      key={g.ring}
                      type="button"
                      className={`stack-ring-pill ${g.toneClass}`}
                      aria-pressed={ringFilter === g.ring}
                      onClick={() => setRingFilter((cur) => (cur === g.ring ? 'ALL' : g.ring))}
                    >
                      {g.ring} ({g.items.length})
                    </button>
                  ))}
                </div>
              </div>

              <div className="stack-radar-layout">
                <div className="stack-radar-svg-wrap">
                  <svg
                    className="stack-radar-svg"
                    viewBox="0 0 400 400"
                    role="img"
                    aria-label={tr('Biểu đồ Tech Radar phân tầng Adopt, Trial, Assess, Hold')}
                  >
                    {[...RADAR_RINGS].reverse().map((r) => (
                      <circle
                        key={r.ring}
                        cx="200"
                        cy="200"
                        r={r.outerR}
                        className={`stack-radar-circle ${r.toneClass}`}
                      />
                    ))}
                    <line x1="200" y1="14" x2="200" y2="386" className="stack-radar-axis" />
                    <line x1="14" y1="200" x2="386" y2="200" className="stack-radar-axis" />
                    {RADAR_RINGS.map((r) => (
                      <text
                        key={`label-${r.ring}`}
                        x="204"
                        y={200 - r.outerR + 14}
                        className={`stack-radar-ring-label ${r.toneClass}`}
                      >
                        {r.ring}
                      </text>
                    ))}
                    {radarBlips.map((b) => (
                      <g
                        key={`blip-${b.dep.id}`}
                        className={
                          labeledBlipIds.has(b.dep.id) ? 'stack-radar-blip is-labeled' : 'stack-radar-blip'
                        }
                        onClick={() => setQuery(b.dep.name)}
                      >
                        <title>{`${b.dep.name} (${b.dep.radar_ring}) — ${b.dep.import_count} import`}</title>
                        <circle cx={b.x} cy={b.y} r="5.5" fill={b.color} />
                        <text x={b.x + 8} y={b.y + 3} className="stack-radar-blip-text">
                          {b.dep.name}
                        </text>
                      </g>
                    ))}
                  </svg>
                </div>

                <div className="stack-radar-grid">
                  {radarGroups.map((g) => (
                    <article key={g.ring} className={`stack-radar-card ${g.toneClass}`}>
                      <header className="stack-radar-card-head">
                        <span className={`stack-ring-badge ${g.toneClass}`}>{g.ring}</span>
                        <span className="stack-muted">{formatNumber(g.items.length)}</span>
                      </header>
                      <p className="stack-radar-card-hint">{tr(g.hint)}</p>
                      {g.items.length === 0 ? (
                        <p className="stack-muted">{tr('Không có mục nào')}</p>
                      ) : (
                        <ul className="stack-radar-list">
                          {g.items.slice(0, 12).map((dep) => (
                            <li key={dep.id} className="stack-radar-list-item">
                              <button
                                type="button"
                                className="stack-link-btn"
                                onClick={() => onOpenCode(dep.manifest_path, dep.line ?? 1)}
                              >
                                {dep.name}
                              </button>
                              <span className="stack-muted">
                                {dep.resolved_version || dep.version || '—'}
                                {dep.usage_tracked ? ` · ${dep.import_count} import` : ''}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </article>
                  ))}
                </div>
              </div>
            </section>
          )}

          {(displayMode === 'all' || displayMode === 'table') && (
            <section className="stack-table-card" aria-label={tr('Bảng thư viện phụ thuộc')}>
              {filteredDeps.length === 0 ? (
                <p className="stack-notice">{tr('Không có thư viện nào khớp bộ lọc hiện tại.')}</p>
              ) : (
                <div className="stack-table-wrap">
                  <table className="stack-table">
                    <thead>
                      <tr>
                        <th>{tr('Thư viện')}</th>
                        <th>{tr('Phiên bản')}</th>
                        <th>{tr('Giấy phép')}</th>
                        <th>{tr('Nhóm')}</th>
                        <th>{tr('Số tệp import')}</th>
                        <th>Tech Radar</th>
                        <th>Manifest</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredDeps.map((dep) => (
                        <tr key={dep.id} className={dep.unused_declared ? 'is-unused' : undefined}>
                          <td>
                            <div className="stack-lib-cell">
                              <span className="stack-lib-name">{dep.name}</span>
                              <span className="stack-eco-pill">{dep.ecosystem}</span>
                              {dep.dev_only && <span className="stack-dev-pill">dev</span>}
                              {dep.unused_declared && (
                                <span className="stack-unused-badge">unused_declared</span>
                              )}
                            </div>
                          </td>
                          <td className="stack-mono">
                            {dep.version ?? '—'}
                            {dep.resolved_version && dep.resolved_version !== dep.version && (
                              <span className="stack-resolved"> ({dep.resolved_version})</span>
                            )}
                          </td>
                          <td>
                            {dep.license ? (
                              <span className="stack-license-badge">{dep.license}</span>
                            ) : (
                              <span className="stack-muted">—</span>
                            )}
                          </td>
                          <td>
                            <span className="stack-cat-badge">{categoryLabel(dep.category)}</span>
                          </td>
                          <td className="stack-num">
                            {dep.usage_tracked ? (
                              formatNumber(dep.import_count)
                            ) : (
                              <span className="stack-muted" title={tr(USAGE_UNTRACKED_HINT)}>
                                —
                              </span>
                            )}
                          </td>
                          <td>
                            <span
                              className={`stack-ring-badge is-${dep.radar_ring.toLowerCase()}`}
                              title={dep.radar_reason ?? undefined}
                            >
                              {dep.radar_ring}
                            </span>
                          </td>
                          <td>
                            <button
                              type="button"
                              className="stack-link-btn"
                              onClick={() => onOpenCode(dep.manifest_path, dep.line ?? 1)}
                            >
                              {breakablePath(dep.manifest_path)}
                              {dep.line ? `:${dep.line}` : ''}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </ViewShell>
  )
}
