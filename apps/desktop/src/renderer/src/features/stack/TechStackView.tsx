import type {
  TechCategory,
  TechDependencyItem,
  TechRadarRing,
  TechStackData
} from '@nexgraph/contracts/m2-views'
import type {
  TechDeprecationNotice,
  TechPackageUsageDetail,
  TechUsageKind
} from '@nexgraph/contracts/m3-analysis'
import type {
  ReleaseManifestEntry,
  ReleaseManifestPayload
} from '@nexgraph/contracts/m5-extensions'
import type {
  CreatePinnedReportInput,
  CrossLinkEntity,
  CrossLinkTarget,
  ViewEvidenceItem,
  ViewExportFormat,
  ViewSummaryData
} from '@nexgraph/contracts/view-shell'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { formatNumber } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import { CanvasState } from '../../shared/ui/CanvasState'
import { breakablePath, type ViewAskContext, ViewShell } from '../../shared/ui/ViewShell'
import { ReleaseManifestPanel } from './ReleaseManifestPanel'
import './stack-view.css'

type TechStackDataWithRelease = TechStackData & {
  release_manifest?: ReleaseManifestPayload | null
}

interface StackBridge {
  stack?: {
    get?: (projectId: string, opts?: unknown) => Promise<TechStackDataWithRelease>
    releaseManifest?: (projectId: string) => Promise<ReleaseManifestPayload | null>
    inspectArchive?: (projectId: string, relPath: string) => Promise<ReleaseManifestEntry | null>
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
  initialDisplayMode?: StackDisplayMode
  /** Dữ liệu truyền trực tiếp cho unit test hoặc preloaded state. */
  data?: TechStackDataWithRelease | null
  /** Dữ liệu đối chiếu bản phát hành truyền trực tiếp (G047 E09). */
  releaseManifest?: ReleaseManifestPayload | null
  /** Bộ nạp tuỳ chọn; mặc định gọi `window.nexgraph.stack.get(projectId)`. */
  loadTechStack?: (projectId: string) => Promise<TechStackDataWithRelease>
  /** Bộ nạp tuỳ chọn cho metadata bản phát hành (G047 E09). */
  loadReleaseManifest?: (projectId: string) => Promise<ReleaseManifestPayload | null>
  /** Đọc tĩnh header archive/source map theo đường dẫn tương đối trong dự án. */
  onInspectArchive?: (relPath: string, opts?: { signal?: AbortSignal }) => Promise<ReleaseManifestEntry | null>
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onOpenTab?: (tabId: string) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExport?: (format: ViewExportFormat, data: TechStackData) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
}

export type StackDisplayMode = 'all' | 'table' | 'radar' | 'release'

const USAGE_KIND_ORDER: readonly TechUsageKind[] = [
  'direct_import',
  'lockfile_only',
  're_export',
  'dynamic_import',
  'unknown'
]

const USAGE_KIND_META: Record<TechUsageKind, { label: string; ringTone: string }> = {
  direct_import: { label: 'Đã dùng (imported)', ringTone: 'is-adopt' },
  lockfile_only: { label: 'Chỉ trong lockfile', ringTone: 'is-assess' },
  re_export: { label: 'Re-export', ringTone: 'is-trial' },
  dynamic_import: { label: 'Động', ringTone: 'is-hold' },
  unknown: { label: 'Chưa xác định', ringTone: '' }
}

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
  workspace?: string | null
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
  usage_kind: TechUsageKind
  import_sites: TechPackageUsageDetail['import_sites']
  reexported_from: string[]
  reexport_chains: string[][]
  lockfile_only_note?: string | null
  deprecations: TechDeprecationNotice[]
  radar_ring: TechRadarRing
  radar_reason?: string | null
  sample_files?: string[]
  confidence?: TechDependencyItem['confidence']
}

interface NormalizedStackData {
  manifests: TechStackData['manifests']
  dependencies: NormalizedDep[]
  deprecations: TechDeprecationNotice[]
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

function usageDetailKey(ecosystem: string, name: string, workspace?: string | null): string {
  return `${ecosystem.toLowerCase()}::${name.toLowerCase()}::${(workspace ?? '').toLowerCase()}`
}

function inferUsageKind(d: TechDependencyItem, detail?: TechPackageUsageDetail): TechUsageKind {
  if (d.usage_kind) return d.usage_kind
  if (detail?.usage_kind) return detail.usage_kind
  if (d.reexported_from && d.reexported_from.length > 0) return 're_export'
  if ((d.import_count ?? d.import_files_count ?? 0) > 0) return 'direct_import'
  return 'unknown'
}

function normalizeDep(
  d: TechDependencyItem,
  idx: number,
  detailLookup: Map<string, TechPackageUsageDetail>
): NormalizedDep {
  const manifestPath = d.manifest_path ?? d.manifest_file ?? ''
  const detail =
    detailLookup.get(usageDetailKey(d.ecosystem, d.name, d.workspace)) ??
    detailLookup.get(usageDetailKey(d.ecosystem, d.name, null))
  const sampleFiles = d.sample_files ?? d.importing_files
  const importSites: TechPackageUsageDetail['import_sites'] =
    detail?.import_sites && detail.import_sites.length > 0
      ? detail.import_sites
      : (sampleFiles ?? []).map((file) => ({ file, line: 1 }))
  const usageKind = inferUsageKind(d, detail)
  const deprecations = [
    ...(d.deprecations ?? []),
    ...(detail?.deprecations ?? [])
  ].filter((depNotice) => Boolean(depNotice.version_source?.trim()))

  return {
    id: d.id ?? `${d.ecosystem}:${d.name}:${manifestPath}:${idx}`,
    name: d.name,
    ecosystem: d.ecosystem,
    workspace: d.workspace ?? detail?.workspace ?? null,
    version: d.version,
    resolved_version: d.resolved_version,
    license: d.license,
    category: d.category,
    dev_only: Boolean(d.dev_only ?? d.is_dev),
    manifest_path: manifestPath,
    line: d.line,
    import_count: d.import_count ?? d.import_files_count ?? importSites.length,
    unused_declared: d.unused_declared,
    usage_tracked: d.usage_tracked !== false,
    usage_kind: usageKind,
    import_sites: importSites,
    reexported_from: d.reexported_from ?? [],
    reexport_chains: detail?.reexport_chains ?? [],
    lockfile_only_note: detail?.lockfile_only_note ?? null,
    deprecations,
    radar_ring: d.radar_ring,
    radar_reason: d.radar_reason,
    sample_files: sampleFiles,
    confidence: d.confidence
  }
}

function normalizeTechStack(raw: TechStackData): NormalizedStackData {
  const detailLookup = new Map<string, TechPackageUsageDetail>()
  for (const detail of raw.usage_details ?? []) {
    detailLookup.set(usageDetailKey(detail.ecosystem, detail.name, detail.workspace), detail)
    const fallbackKey = usageDetailKey(detail.ecosystem, detail.name, null)
    if (!detailLookup.has(fallbackKey)) detailLookup.set(fallbackKey, detail)
  }

  const dependencies = raw.dependencies.map((d, idx) => normalizeDep(d, idx, detailLookup))

  // Chỉ giữ cảnh báo deprecation khi có nguồn phiên bản hợp lệ (E06 Bước 02).
  const depSeen = new Set<string>()
  const deprecations: TechDeprecationNotice[] = []
  const collectDeprecations = (list: readonly TechDeprecationNotice[] | undefined) => {
    for (const item of list ?? []) {
      if (!item.version_source?.trim()) continue
      const k = `${item.ecosystem}|${item.package_name}|${item.deprecated_api ?? ''}|${item.version_source}`
      if (depSeen.has(k)) continue
      depSeen.add(k)
      deprecations.push(item)
    }
  }
  collectDeprecations(raw.deprecations)
  for (const detail of raw.usage_details ?? []) collectDeprecations(detail.deprecations)
  for (const dep of dependencies) collectDeprecations(dep.deprecations)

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
    deprecations,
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
const RADAR_LABEL_MAX_CHARS = 16

function formatRadarBlipLabel(name: string): string {
  return name.length > RADAR_LABEL_MAX_CHARS ? `${name.slice(0, RADAR_LABEL_MAX_CHARS - 1)}…` : name
}

interface RadarBlip {
  dep: NormalizedDep
  x: number
  y: number
  color: string
}

/**
 * Chọn tham lam các blip được gắn nhãn cố định: ưu tiên thư viện import nhiều, tránh đè lên tên vòng
 * (Adopt/Trial/Assess/Hold), tránh đè lên chấm hoặc nhãn khác và không tràn khỏi khung 400×400.
 */
export function pickRadarLabels(
  blips: ReadonlyArray<{ dep: { id: string; name: string; import_count: number }; x: number; y: number }>,
  max: number
): Set<string> {
  const chosen = new Set<string>()
  const boxes: Array<[number, number, number, number]> = RADAR_RINGS.map((r) => [
    194,
    200 - r.outerR + 2,
    260,
    200 - r.outerR + 19
  ])
  const ordered = [...blips].sort((a, b) => b.dep.import_count - a.dep.import_count)
  for (const b of ordered) {
    if (chosen.size >= max) break
    const text = formatRadarBlipLabel(b.dep.name)
    const width = text.length * 6.8 + 8
    const alignLeft = b.x > 245
    const x1 = alignLeft ? b.x - 8 - width : b.x + 6
    const x2 = alignLeft ? b.x - 6 : b.x + 8 + width
    const y1 = b.y - 9
    const y2 = b.y + 7
    if (x1 < 6 || x2 > 394 || y1 < 6 || y2 > 394) continue
    if (boxes.some(([a1, b1, a2, b2]) => x1 - 3 < a2 && a1 < x2 + 3 && y1 - 3 < b2 && b1 < y2 + 3)) continue
    boxes.push([x1, y1, x2, y2])
    chosen.add(b.dep.id)
  }
  return chosen
}

function computeRadarBlips(rawDeps: readonly TechDependencyItem[]): RadarBlip[] {
  const emptyLookup = new Map<string, TechPackageUsageDetail>()
  const deps = rawDeps.map((d, idx) => normalizeDep(d, idx, emptyLookup))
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
    const spreadR = Math.max(5, (ringMeta.outerR - ringMeta.innerR) * 0.34)
    // Phân bổ góc né dải nhãn tên vòng ở góc 12h (-π/2.. -π/2 + 0.38 rad) để giảm đè chữ.
    const startAngle = -Math.PI / 2 + 0.42
    const spanAngle = 2 * Math.PI - 0.56
    items.forEach((dep, idx) => {
      const fraction = count === 1 ? 0.25 : idx / count
      const angle = startAngle + spanAngle * fraction
      const track = count <= 4 ? 0 : ((idx % 3) - 1) * (spreadR * 0.72)
      const r = Math.min(ringMeta.outerR - 6, Math.max(ringMeta.innerR + 6, midR + track))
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
  const labeled = pickRadarLabels(blips, Math.min(20, Math.max(RADAR_MAX_LABELS, blips.length)))
  const circles = RADAR_RINGS.map(
    (r) =>
      `<circle cx="200" cy="200" r="${r.outerR}" fill="none" stroke="${r.color}" stroke-opacity="0.35" stroke-width="1.5" /><text x="204" y="${200 - r.outerR + 14}" font-family="sans-serif" font-size="11" font-weight="700" fill="${r.color}">${r.ring}</text>`
  ).join('')
  const dots = blips
    .map((b) => `<circle cx="${b.x}" cy="${b.y}" r="5" fill="${b.color}" />`)
    .join('')
  const labels = blips
    .filter((b) => labeled.has(b.dep.id))
    .map((b) => {
      const alignLeft = b.x > 245
      const x = alignLeft ? b.x - 8 : b.x + 8
      const anchor = alignLeft ? 'end' : 'start'
      return `<text x="${x}" y="${b.y + 3}" text-anchor="${anchor}" font-family="monospace" font-size="9.5" fill="#172536" stroke="#ffffff" stroke-width="3" stroke-linejoin="round" paint-order="stroke">${escapeXml(formatRadarBlipLabel(b.dep.name))}</text>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="460" height="400" viewBox="0 0 460 400"><rect width="100%" height="100%" fill="#ffffff" />${circles}<line x1="200" y1="12" x2="200" y2="388" stroke="#ccd7e3" stroke-dasharray="4 4" /><line x1="12" y1="200" x2="388" y2="200" stroke="#ccd7e3" stroke-dasharray="4 4" /><g>${dots}</g><g>${labels}</g></svg>`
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
 * Thẻ Tech Stack & Phụ thuộc (M2 & M3 E06):
 * - Bảng thư viện (phiên bản, giấy phép, nhóm, phân loại sử dụng, số tệp import, cảnh báo `unused_declared`)
 * - Biểu đồ + lưới Tech Radar 4 vòng + phân loại `Đã dùng (imported)` / `Chỉ trong lockfile` / `Re-export` / `Động`
 * - Danh sách deprecation có nguồn phiên bản và nhảy tới caller thực tế.
 */
export function TechStackView({
  projectId,
  projectName,
  revision = 0,
  initialDisplayMode = 'all',
  data: injectedData,
  releaseManifest: injectedReleaseManifest,
  loadTechStack,
  loadReleaseManifest,
  onInspectArchive,
  onOpenCode,
  onOpenTab,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExport,
  onCrossLink,
  onReindex
}: TechStackViewProps) {
  const [fetchedData, setFetchedData] = useState<TechStackDataWithRelease | null>(injectedData ?? null)
  const [loading, setLoading] = useState(injectedData === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [displayMode, setDisplayMode] = useState<StackDisplayMode>(initialDisplayMode)
  const [ecosystemFilter, setEcosystemFilter] = useState<string>('ALL')
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL')
  const [ringFilter, setRingFilter] = useState<TechRadarRing | 'ALL'>('ALL')
  const [usageFilter, setUsageFilter] = useState<TechUsageKind | 'ALL'>('ALL')
  const [unusedOnly, setUnusedOnly] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedDepId, setSelectedDepId] = useState<string | null>(null)
  const [hoveredBlipId, setHoveredBlipId] = useState<string | null>(null)

  const [fetchedRelease, setFetchedRelease] = useState<ReleaseManifestPayload | null>(
    injectedReleaseManifest ?? null
  )
  const [releaseLoading, setReleaseLoading] = useState(false)
  const [releaseError, setReleaseError] = useState<Message | null>(null)
  const [releaseReloadSeq, setReleaseReloadSeq] = useState(0)
  const [selectedPackagePath, setSelectedPackagePath] = useState<string | null>(null)
  const [inspectedEntry, setInspectedEntry] = useState<ReleaseManifestEntry | null>(null)
  const [inspectingArchive, setInspectingArchive] = useState(false)
  const inspectAbortRef = useRef<AbortController | null>(null)

  const [pinned, setPinned] = useState(false)
  const [busyAction, setBusyAction] = useState<'export' | 'pin' | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)
  const [actionError, setActionError] = useState<Message | null>(null)

  useEffect(() => {
    void projectId
    void revision
    inspectAbortRef.current?.abort()
    inspectAbortRef.current = null
    setSelectedPackagePath(null)
    setInspectedEntry(null)
    setInspectingArchive(false)
    setReleaseError(null)
    setNotice(null)
    setActionError(null)
    setPinned(false)
  }, [projectId, revision])

  useEffect(() => {
    void projectId
    setEcosystemFilter('ALL')
    setCategoryFilter('ALL')
    setRingFilter('ALL')
    setUsageFilter('ALL')
    setUnusedOnly(false)
    setQuery('')
    setSelectedDepId(null)
    setHoveredBlipId(null)
    setReleaseReloadSeq(0)
    if (injectedReleaseManifest === undefined) setFetchedRelease(null)
  }, [projectId, injectedReleaseManifest])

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

  const embeddedRelease = rawStackData?.release_manifest ?? null
  const baseReleaseManifest =
    injectedReleaseManifest !== undefined
      ? injectedReleaseManifest
      : (embeddedRelease ?? fetchedRelease)

  useEffect(() => {
    void revision
    if (injectedReleaseManifest !== undefined) {
      setFetchedRelease(injectedReleaseManifest)
      setReleaseLoading(false)
      setReleaseError(null)
      return
    }
    if (embeddedRelease) return
    if (displayMode !== 'release' && releaseReloadSeq === 0) return

    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StackBridge | undefined) : undefined
    const stackGet = bridge?.stack?.get
    const releaseLoader =
      loadReleaseManifest ??
      bridge?.stack?.releaseManifest ??
      (stackGet
        ? (pid: string) =>
            stackGet(pid, { sections: ['release_manifest'] })
              .then((res) => res?.release_manifest ?? null)
        : undefined)

    if (!releaseLoader) {
      setReleaseLoading(false)
      return
    }

    let alive = true
    setReleaseLoading(true)
    setReleaseError(null)
    void releaseLoader(projectId)
      .then((res) => {
        if (!alive) return
        setFetchedRelease(res ?? null)
        setReleaseLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setReleaseError(errorMsg(err))
        setReleaseLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, revision, displayMode, releaseReloadSeq, injectedReleaseManifest, embeddedRelease, loadReleaseManifest])

  const effectiveReleaseManifest = useMemo<ReleaseManifestPayload | null>(() => {
    if (!baseReleaseManifest && !inspectedEntry) return null
    const baseEntries = baseReleaseManifest?.entries ?? []
    const entries = inspectedEntry
      ? [inspectedEntry, ...baseEntries.filter((e) => e.bundle_path !== inspectedEntry.bundle_path)]
      : baseEntries
    return {
      revision: baseReleaseManifest?.revision ?? null,
      entries,
      unmapped_count: entries.filter((e) => e.status === 'unmapped').length,
      unreadable_count: entries.filter((e) => e.status === 'unreadable' || e.status === 'exceeds_limit').length,
      cancelled: Boolean(baseReleaseManifest?.cancelled),
      redacted_sources_content: true
    }
  }, [baseReleaseManifest, inspectedEntry])

  const handleInspectArchivePath = useCallback(
    async (relPath: string) => {
      const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as StackBridge | undefined) : undefined
      const bridgeInspect = bridge?.stack?.inspectArchive
      const inspector =
        onInspectArchive ??
        (bridgeInspect ? (path: string) => bridgeInspect(projectId, path) : undefined)
      if (!inspector) return
      inspectAbortRef.current?.abort()
      const controller = new AbortController()
      inspectAbortRef.current = controller
      setInspectingArchive(true)
      setReleaseError(null)
      setSelectedPackagePath(relPath)
      try {
        const result = await inspector(relPath, { signal: controller.signal })
        if (controller.signal.aborted) return
        if (result) {
          setInspectedEntry(result)
        }
      } catch (err: unknown) {
        if (!controller.signal.aborted) {
          setReleaseError(errorMsg(err))
        }
      } finally {
        if (inspectAbortRef.current === controller) {
          inspectAbortRef.current = null
          setInspectingArchive(false)
        }
      }
    },
    [onInspectArchive, projectId]
  )

  const handleCancelInspectArchive = useCallback(() => {
    inspectAbortRef.current?.abort()
    inspectAbortRef.current = null
    setInspectingArchive(false)
  }, [])

  const handleClearInspectPackage = useCallback(() => {
    inspectAbortRef.current?.abort()
    inspectAbortRef.current = null
    setInspectingArchive(false)
    setSelectedPackagePath(null)
    setInspectedEntry(null)
    setReleaseError(null)
  }, [])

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

  const usageCounts = useMemo(() => {
    const counts: Record<TechUsageKind, number> = {
      direct_import: 0,
      lockfile_only: 0,
      re_export: 0,
      dynamic_import: 0,
      unknown: 0
    }
    for (const d of stackData?.dependencies ?? []) {
      counts[d.usage_kind] = (counts[d.usage_kind] ?? 0) + 1
    }
    return counts
  }, [stackData])

  const baseFilteredDeps = useMemo(() => {
    if (!stackData) return []
    const needle = query.trim().toLowerCase()
    return stackData.dependencies.filter((d) => {
      if (ecosystemFilter !== 'ALL' && d.ecosystem !== ecosystemFilter) return false
      if (categoryFilter !== 'ALL' && d.category !== categoryFilter) return false
      if (usageFilter !== 'ALL' && d.usage_kind !== usageFilter) return false
      if (unusedOnly && !d.unused_declared) return false
      if (!needle) return true
      const hay = [
        d.name,
        d.ecosystem,
        d.workspace ?? '',
        d.version ?? '',
        d.resolved_version ?? '',
        d.license ?? '',
        d.category,
        categoryLabel(d.category),
        USAGE_KIND_META[d.usage_kind].label,
        d.manifest_path,
        ...d.import_sites.map((s) => `${s.file}:${s.line} ${s.symbol ?? ''}`)
      ]
      return hay.some((item) => item.toLowerCase().includes(needle))
    })
  }, [stackData, ecosystemFilter, categoryFilter, usageFilter, unusedOnly, query])

  const filteredDeps = useMemo(() => {
    if (ringFilter === 'ALL') return baseFilteredDeps
    return baseFilteredDeps.filter((d) => d.radar_ring === ringFilter)
  }, [baseFilteredDeps, ringFilter])

  const filteredDeprecations = useMemo(() => {
    if (!stackData) return []
    const needle = query.trim().toLowerCase()
    return stackData.deprecations.filter((dep) => {
      if (ecosystemFilter !== 'ALL' && dep.ecosystem !== ecosystemFilter) return false
      if (!needle) return true
      return [
        dep.package_name,
        dep.ecosystem,
        dep.deprecated_api ?? '',
        dep.reason,
        dep.migration_hint ?? '',
        dep.version_source,
        ...dep.affected_callers.map((c) => `${c.file}:${c.line ?? 1}`)
      ].some((item) => item.toLowerCase().includes(needle))
    })
  }, [stackData, ecosystemFilter, query])

  const selectedDep = useMemo(
    () => (stackData?.dependencies.find((d) => d.id === selectedDepId) ?? null),
    [stackData, selectedDepId]
  )

  const radarGroups = useMemo(() => {
    return RADAR_RINGS.map((meta) => ({
      ...meta,
      items: baseFilteredDeps.filter((d) => d.radar_ring === meta.ring)
    }))
  }, [baseFilteredDeps])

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
    for (const d of stackData.dependencies) {
      for (const site of d.import_sites.slice(0, 2)) {
        const key = `${site.file}:${site.line}`
        if (seen.has(key)) continue
        seen.add(key)
        items.push({
          id: `use:${d.id}:${key}`,
          file: site.file,
          line: site.line,
          label: `${d.name} (${tr(USAGE_KIND_META[d.usage_kind].label)})`,
          snippet: site.symbol ?? undefined,
          confidence: d.confidence ?? 'EXTRACTED'
        })
      }
    }
    for (const relEntry of effectiveReleaseManifest?.entries ?? []) {
      for (const src of relEntry.source_files.slice(0, 3)) {
        const key = `${src}:1`
        if (seen.has(key)) continue
        seen.add(key)
        items.push({
          id: `release:${relEntry.bundle_path}:${src}`,
          file: src,
          line: 1,
          label: `${relEntry.bundle_path} (${relEntry.format})`,
          snippet: relEntry.package_name ?? undefined,
          confidence: relEntry.status === 'mapped' ? 'EXTRACTED' : 'INFERRED'
        })
      }
    }
    return items
  }, [stackData, effectiveReleaseManifest])

  const handleExport = useCallback(
    async (format: ViewExportFormat) => {
      if (!rawStackData || !stackData) return
      setBusyAction('export')
      setNotice(null)
      setActionError(null)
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
      } catch (err: unknown) {
        setNotice(null)
        setActionError(errorMsg(err))
      } finally {
        setBusyAction(null)
      }
    },
    [filteredDeps, onExport, projectId, projectName, rawStackData, stackData]
  )

  const handlePin = useCallback(async () => {
    if (!stackData) return
    setBusyAction('pin')
    setActionError(null)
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
            usage_kind: d.usage_kind,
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
    } catch (err: unknown) {
      setNotice(null)
      setActionError(errorMsg(err))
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

  const STACK_MODES: readonly StackDisplayMode[] = ['all', 'table', 'radar', 'release']

  useEscapeLayer(ESCAPE_PRIORITY.INSPECTOR, Boolean(selectedDepId), () => setSelectedDepId(null))

  useViewShortcuts(rootRef, {
    enabled: !loading && !error,
    scopeLabel: 'Tech Stack',
    onLocalSearch: () => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    },
    onSubtabPrev: () => {
      const idx = STACK_MODES.indexOf(displayMode)
      setDisplayMode(STACK_MODES[(idx - 1 + STACK_MODES.length) % STACK_MODES.length])
    },
    onSubtabNext: () => {
      const idx = STACK_MODES.indexOf(displayMode)
      setDisplayMode(STACK_MODES[(idx + 1) % STACK_MODES.length])
    },
    onSubtabIndex: (index) => {
      const target = STACK_MODES[index - 1]
      if (target) setDisplayMode(target)
    },
    onToggleAnomaly: () => setUnusedOnly((v) => !v),
    onToggleInspector: () => {
      if (selectedDepId) setSelectedDepId(null)
      else if (filteredDeps.length > 0) setSelectedDepId(filteredDeps[0].id)
    }
  })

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

  const hasStackData = Boolean(stackData && (stackData.manifests.length > 0 || stackData.dependencies.length > 0))
  const hasReleaseEntries = Boolean(effectiveReleaseManifest && effectiveReleaseManifest.entries.length > 0)
  const isEmpty = !hasStackData && !hasReleaseEntries && displayMode !== 'release'

  const toolbar = (
    <div className="stack-toolbar" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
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
        <button
          type="button"
          role="tab"
          aria-selected={displayMode === 'release'}
          className="stack-mode-tab"
          onClick={() => setDisplayMode('release')}
        >
          {tr('Bản phát hành')}
          {effectiveReleaseManifest && effectiveReleaseManifest.entries.length > 0
            ? ` (${formatNumber(effectiveReleaseManifest.entries.length)})`
            : ''}
        </button>
      </div>

      {hasStackData && ecosystems.length > 0 && (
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

      {hasStackData && categories.length > 0 && (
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

      {hasStackData && stackData && (
        <button
          type="button"
          className="stack-toggle-btn"
          aria-pressed={unusedOnly}
          onClick={() => setUnusedOnly((v) => !v)}
        >
          {tr('Chỉ xem chưa dùng')} ({stackData.stats.unused_declared})
        </button>
      )}

      {hasStackData && (
        <input
          ref={searchInputRef}
          type="search"
          className="stack-search"
          aria-label={tr('Tìm thư viện, giấy phép hoặc manifest')}
          placeholder={tr('Tìm thư viện, giấy phép…')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
    </div>
  )

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minWidth: 0, minHeight: 0, flex: 1 }}
    >
    <ViewShell
      viewId="stack"
      title={tr('Tech stack & Phụ thuộc')}
      summary={summaryData}
      toolbar={toolbar}
      filters={{
        displayMode,
        ecosystem: ecosystemFilter,
        category: categoryFilter,
        ring: ringFilter,
        usage: usageFilter,
        unusedOnly,
        query
      }}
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
      {!isEmpty && (
        <div className="stack-root">
          {actionError && (
            <p
              className="stack-notice"
              role="alert"
              style={{ borderColor: 'var(--color-error-red)', color: 'var(--color-error-red)' }}
            >
              {msgText(actionError)}
            </p>
          )}
          {notice && (
            <p className="stack-notice" role="status">
              {msgText(notice)}
            </p>
          )}

          {stackData && stackData.manifests.length > 0 && displayMode !== 'release' && (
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

          {stackData && (displayMode === 'all' || displayMode === 'radar') && (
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
                    {tr('Tất cả')} ({baseFilteredDeps.length})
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

              <div
                className="stack-ring-pills"
                role="group"
                aria-label={tr('Phân loại sử dụng thực tế')}
                style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}
              >
                <button
                  type="button"
                  className="stack-ring-pill"
                  aria-pressed={usageFilter === 'ALL'}
                  onClick={() => setUsageFilter('ALL')}
                >
                  {tr('Mọi mức dùng')} ({stackData.dependencies.length})
                </button>
                {USAGE_KIND_ORDER.filter((kind) => kind !== 'unknown' || usageCounts.unknown > 0).map((kind) => {
                  const meta = USAGE_KIND_META[kind]
                  return (
                    <button
                      key={kind}
                      type="button"
                      className={`stack-ring-pill ${meta.ringTone}`}
                      aria-pressed={usageFilter === kind}
                      onClick={() => setUsageFilter((cur) => (cur === kind ? 'ALL' : kind))}
                    >
                      {tr(meta.label)} ({usageCounts[kind] ?? 0})
                    </button>
                  )
                })}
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
                    <g className="stack-radar-dots">
                      {radarBlips.map((b) => (
                        <g
                          key={`blip-${b.dep.id}`}
                          className={
                            labeledBlipIds.has(b.dep.id) ? 'stack-radar-blip is-labeled' : 'stack-radar-blip'
                          }
                          onClick={() => setSelectedDepId(b.dep.id)}
                          onMouseEnter={() => setHoveredBlipId(b.dep.id)}
                          onMouseLeave={() => setHoveredBlipId((cur) => (cur === b.dep.id ? null : cur))}
                        >
                          <title>{`${b.dep.name} (${b.dep.radar_ring}) — ${b.dep.import_count} import`}</title>
                          <circle cx={b.x} cy={b.y} r="5" fill={b.color} />
                        </g>
                      ))}
                    </g>
                    <g className="stack-radar-labels" aria-hidden="true">
                      {radarBlips
                        .filter((b) => labeledBlipIds.has(b.dep.id) || hoveredBlipId === b.dep.id)
                        .map((b) => {
                          const alignLeft = b.x > 245
                          return (
                            <text
                              key={`blip-label-${b.dep.id}`}
                              x={alignLeft ? b.x - 8 : b.x + 8}
                              y={b.y + 3}
                              textAnchor={alignLeft ? 'end' : 'start'}
                              className="stack-radar-blip-text is-visible"
                            >
                              {formatRadarBlipLabel(b.dep.name)}
                            </text>
                          )
                        })}
                    </g>
                  </svg>
                  {filteredDeps.length > 48 && (
                    <p className="stack-muted" style={{ margin: '6px 0 0', textAlign: 'center' }}>
                      {tr('Hiển thị 48/{total} thư viện trên Radar — xem đủ ở bảng bên dưới.', { total: formatNumber(filteredDeps.length) })}
                    </p>
                  )}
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
                                title={dep.name}
                                style={{
                                  flex: '1 1 120px',
                                  minWidth: 0,
                                  maxWidth: '100%',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  overflowWrap: 'normal'
                                }}
                                onClick={() => setSelectedDepId(dep.id)}
                              >
                                {dep.name}
                              </button>
                              <span className="stack-muted">
                                {tr(USAGE_KIND_META[dep.usage_kind].label)}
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

          {selectedDep && (
            <section
              className="stack-radar-section"
              aria-label={tr('Chi tiết caller & sử dụng thư viện')}
            >
              <div className="stack-radar-head">
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  <h3 className="stack-section-title">{selectedDep.name}</h3>
                  <span className="stack-eco-pill">{selectedDep.ecosystem}</span>
                  {selectedDep.workspace && <span className="stack-eco-pill">ws:{selectedDep.workspace}</span>}
                  <span className={`stack-ring-badge ${USAGE_KIND_META[selectedDep.usage_kind].ringTone}`}>
                    {tr(USAGE_KIND_META[selectedDep.usage_kind].label)}
                  </span>
                </div>
                <button
                  type="button"
                  className="stack-toggle-btn"
                  onClick={() => setSelectedDepId(null)}
                >
                  {tr('Đóng chi tiết')}
                </button>
              </div>

              {selectedDep.usage_kind === 'lockfile_only' && (
                <p className="stack-notice" role="note">
                  {selectedDep.lockfile_only_note ||
                    tr('Chỉ xuất hiện trong lockfile — thiếu bằng chứng dùng tĩnh không đủ để tự gỡ package.')}
                </p>
              )}
              {selectedDep.usage_kind === 'dynamic_import' && (
                <p className="stack-notice" role="note">
                  {tr('Thư viện được nạp qua import động — chưa xác định đầy đủ tất cả điểm gọi tĩnh.')}
                </p>
              )}

              {(selectedDep.reexport_chains.length > 0 || selectedDep.reexported_from.length > 0) && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', fontSize: 12 }}>
                  <span className="stack-muted">{tr('Chuỗi re-export')}:</span>
                  {selectedDep.reexport_chains.map((chain) => (
                    <span key={`chain:${chain.join('->')}`} className="stack-eco-pill">
                      {chain.join(' → ')}
                    </span>
                  ))}
                  {selectedDep.reexported_from.map((src) => (
                    <span key={`reexp:${src}`} className="stack-eco-pill">
                      {src}
                    </span>
                  ))}
                </div>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <strong style={{ fontSize: 12 }}>{tr('Điểm gọi / import thực tế (Callers)')}</strong>
                {selectedDep.import_sites.length === 0 ? (
                  <p className="stack-muted">{tr('Chưa ghi nhận điểm import trực tiếp trong tệp mã.')}</p>
                ) : (
                  <ul className="stack-radar-list">
                    {selectedDep.import_sites.map((site, idx) => (
                      <li key={`${site.file}:${site.line}:${idx}`} className="stack-radar-list-item">
                        <button
                          type="button"
                          className="stack-link-btn"
                          onClick={() => onOpenCode(site.file, site.line)}
                        >
                          {breakablePath(site.file)}:{site.line}
                        </button>
                        <span className="stack-muted">
                          {[site.symbol, site.via_reexport ? 'via re-export' : null].filter(Boolean).join(' · ') || 'import'}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {selectedDep.manifest_path && (
                <div>
                  <button
                    type="button"
                    className="stack-link-btn"
                    onClick={() => onOpenCode(selectedDep.manifest_path, selectedDep.line ?? 1)}
                  >
                    {tr('Mở manifest')}: {breakablePath(selectedDep.manifest_path)}
                    {selectedDep.line ? `:${selectedDep.line}` : ''}
                  </button>
                </div>
              )}
            </section>
          )}

          {filteredDeprecations.length > 0 && (
            <section className="stack-radar-section" aria-label={tr('Cảnh báo Deprecation')}>
              <div className="stack-radar-head">
                <h3 className="stack-section-title">{tr('Cảnh báo Deprecation & Lộ trình di chuyển')}</h3>
                <span className="stack-count">{formatNumber(filteredDeprecations.length)}</span>
              </div>
              <div className="stack-table-wrap">
                <table className="stack-table">
                  <thead>
                    <tr>
                      <th>{tr('Thư viện / API')}</th>
                      <th>{tr('Lý do & Gợi ý')}</th>
                      <th>{tr('Nguồn phiên bản')}</th>
                      <th>{tr('Caller bị ảnh hưởng')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredDeprecations.map((noticeItem, idx) => (
                      <tr key={`${noticeItem.ecosystem}:${noticeItem.package_name}:${noticeItem.deprecated_api ?? ''}:${idx}`}>
                        <td>
                          <div className="stack-lib-cell">
                            <span
                              className="stack-lib-name"
                              title={noticeItem.package_name}
                              style={{
                                maxWidth: 220,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap'
                              }}
                            >
                              {noticeItem.package_name}
                            </span>
                            <span className="stack-eco-pill">{noticeItem.ecosystem}</span>
                            {noticeItem.current_version && (
                              <span className="stack-dev-pill">{noticeItem.current_version}</span>
                            )}
                            {noticeItem.deprecated_api && (
                              <code className="stack-unused-badge">{noticeItem.deprecated_api}</code>
                            )}
                          </div>
                        </td>
                        <td>
                          <div>{noticeItem.reason}</div>
                          {noticeItem.migration_hint && (
                            <div className="stack-muted">{noticeItem.migration_hint}</div>
                          )}
                        </td>
                        <td>
                          <span className="stack-eco-pill">{noticeItem.version_source}</span>
                        </td>
                        <td>
                          {noticeItem.affected_callers.length === 0 ? (
                            <span className="stack-muted">—</span>
                          ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                              {noticeItem.affected_callers.map((caller, cIdx) => (
                                <button
                                  key={`${caller.file}:${caller.line ?? cIdx}`}
                                  type="button"
                                  className="stack-link-btn"
                                  onClick={() => onOpenCode(caller.file, caller.line ?? 1)}
                                >
                                  {breakablePath(caller.file)}
                                  {caller.line ? `:${caller.line}` : ''}
                                </button>
                              ))}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {stackData && (displayMode === 'all' || displayMode === 'table') && (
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
                        <th>{tr('Phân loại dùng')}</th>
                        <th>{tr('Giấy phép')}</th>
                        <th>{tr('Nhóm')}</th>
                        <th>{tr('Số tệp import')}</th>
                        <th>Tech Radar</th>
                        <th>Manifest</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredDeps.map((dep) => {
                        const usageMeta = USAGE_KIND_META[dep.usage_kind]
                        return (
                          <tr key={dep.id} className={dep.unused_declared ? 'is-unused' : undefined}>
                            <td>
                              <div className="stack-lib-cell">
                                <button
                                  type="button"
                                  className="stack-link-btn"
                                  title={dep.name}
                                  style={{
                                    maxWidth: 240,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                    overflowWrap: 'normal'
                                  }}
                                  onClick={() => setSelectedDepId(dep.id)}
                                >
                                  <span className="stack-lib-name">{dep.name}</span>
                                </button>
                                <span className="stack-eco-pill">{dep.ecosystem}</span>
                                {dep.workspace && <span className="stack-eco-pill">ws:{dep.workspace}</span>}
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
                              <span className={`stack-ring-badge ${usageMeta.ringTone}`}>
                                {tr(usageMeta.label)}
                              </span>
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
                              {dep.import_sites.length > 0 ? (
                                <button
                                  type="button"
                                  className="stack-link-btn"
                                  onClick={() => setSelectedDepId(dep.id)}
                                >
                                  {formatNumber(dep.import_count)} ({tr('caller')})
                                </button>
                              ) : dep.usage_tracked ? (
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
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {(displayMode === 'release' ||
            (displayMode === 'all' &&
              (Boolean(effectiveReleaseManifest &&
                (effectiveReleaseManifest.entries.length > 0 || effectiveReleaseManifest.cancelled)) ||
                releaseError !== null ||
                selectedPackagePath !== null))) && (
            <ReleaseManifestPanel
              projectId={projectId}
              data={effectiveReleaseManifest}
              loading={releaseLoading}
              error={releaseError}
              selectedPackagePath={selectedPackagePath}
              inspecting={inspectingArchive}
              onOpenCode={onOpenCode}
              onRetry={() => setReleaseReloadSeq((n) => n + 1)}
              onInspectPath={
                onInspectArchive ||
                Boolean(
                  typeof window !== 'undefined' &&
                    (window.nexgraph as unknown as StackBridge | undefined)?.stack?.inspectArchive
                )
                  ? handleInspectArchivePath
                  : undefined
              }
              onClearPackage={selectedPackagePath || inspectedEntry ? handleClearInspectPackage : undefined}
              onCancelInspect={inspectingArchive ? handleCancelInspectArchive : undefined}
              onAskNex={onAskNex}
              searchQuery={query}
              hideSearch
            />
          )}
        </div>
      )}
    </ViewShell>
    </div>
  )
}
