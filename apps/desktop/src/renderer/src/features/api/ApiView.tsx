import type {
  CrossServiceTraceView,
  DtoFieldDrift,
  DtoFieldDriftKind,
  RouteCatalogDriftSummary,
  RouteConsumerHop,
  RouteContractDetail
} from '@nexgraph/contracts/m3-screens'
import type { ObservedHttpDiffItem, ObservedHttpDiffReport } from '@nexgraph/contracts/m5-extensions'
import type {
  ApiRouteItem,
  ApiRouteSequence,
  ApiRoutesCatalog,
  ApiRouteTableTouch
} from '@nexgraph/contracts/overview-api'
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
import { Icon } from '../../shared/ui/icons'
import { SequenceDiagram } from '../../shared/ui/sequence/SequenceDiagram'
import { sequenceToMermaid } from '../../shared/ui/sequence/sequenceLabels'
import {
  breakablePath,
  ConfidenceBadge,
  CrossLinkMenu,
  type ViewAskContext,
  ViewShell
} from '../../shared/ui/ViewShell'
import { collectGlobalGuards, splitRouteMiddlewares } from './apiGuards'
import { ChannelInspector } from './ChannelInspector'
import {
  ObservedRoutesDiffPanel,
  type ObservedTraceImportPayload,
  type ObservedTraceRunSummary
} from './ObservedRoutesDiffPanel'
import './api-view.css'

export type ApiSubView = 'catalog' | 'sequence' | 'matrix' | 'channels' | 'observed'
const API_SUB_VIEWS: readonly ApiSubView[] = ['catalog', 'sequence', 'matrix', 'channels', 'observed']

export type ApiRouteItemWithContract = ApiRouteItem & {
  contract?: RouteContractDetail | null
  drifts?: DtoFieldDrift[]
  field_drifts?: DtoFieldDrift[]
  direct_consumers?: RouteConsumerHop[]
  indirect_consumers?: RouteConsumerHop[]
  status_codes?: number[]
  middleware_parser_supported?: boolean
  service_id?: string | null
  input_dto_fields?: Array<{ name: string; type: string | null }>
  output_dto_fields?: Array<{ name: string; type: string | null }>
}

export type ApiRoutesCatalogWithM3 = Omit<ApiRoutesCatalog, 'routes'> & {
  routes: ApiRouteItemWithContract[]
  drift?: RouteCatalogDriftSummary | null
  drift_summary?: RouteCatalogDriftSummary | null
  cross_service?: CrossServiceTraceView | null
}

export type ApiRouteSequenceWithContract = ApiRouteSequence & {
  contract?: RouteContractDetail | null
}

type SequenceLoadOpts = boolean | { full?: boolean; includeContract?: boolean }

interface ApiBridge {
  apiRoutes?: {
    list?: (
      projectId: string,
      opts?: { method?: string; module?: string; q?: string; limit?: number; drift?: boolean }
    ) => Promise<ApiRoutesCatalogWithM3>
    sequence?: (projectId: string, routeId: string, opts?: SequenceLoadOpts) => Promise<ApiRouteSequenceWithContract>
    contract?: (projectId: string, routeId: string) => Promise<RouteContractDetail | null>
    crossService?: (projectId: string) => Promise<CrossServiceTraceView>
    observedDiff?: (projectId: string, opts?: { runId?: string }) => Promise<ObservedHttpDiffReport | null>
    pickObservedTrace?: (projectId: string) => Promise<{ path: string; sizeBytes?: number } | null>
    importObservedTrace?: (projectId: string, req: ObservedTraceImportPayload) => Promise<ObservedHttpDiffReport>
    deleteObservedRun?: (projectId: string, runId: string) => Promise<{ run_id: string; deleted: boolean }>
    listObservedRuns?: (projectId: string) => Promise<ObservedTraceRunSummary[]>
    export?: (
      projectId: string,
      opts?: { format?: string; routeId?: string; full?: boolean }
    ) => Promise<{ content?: string; path?: string } | string | null>
  }
  flows?: {
    crossService?: (projectId: string) => Promise<CrossServiceTraceView>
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

export interface ApiViewProps {
  projectId: string
  projectName?: string
  revision?: number
  initialSubView?: ApiSubView
  /** Dữ liệu truyền trực tiếp cho unit test hoặc preloaded state. */
  catalog?: ApiRoutesCatalogWithM3 | null
  /** Dữ liệu kênh xuyên tiến trình truyền trực tiếp cho unit test hoặc preloaded state (G025 E03). */
  crossService?: CrossServiceTraceView | null
  /** Bộ nạp danh mục route tuỳ chọn. */
  loadCatalog?: (
    projectId: string,
    opts?: { method?: string; module?: string; q?: string; limit?: number; drift?: boolean }
  ) => Promise<ApiRoutesCatalogWithM3>
  /** Bộ nạp sơ đồ tuần tự cho một route. */
  loadSequence?: (
    projectId: string,
    routeId: string,
    opts?: SequenceLoadOpts
  ) => Promise<ApiRouteSequenceWithContract>
  /** Bộ nạp chi tiết contract/DTO drift của một route (tuỳ chọn). */
  loadRouteContract?: (projectId: string, routeId: string) => Promise<RouteContractDetail | null>
  /** Bộ nạp góc nhìn kênh xuyên tiến trình (G025 E03, tuỳ chọn). */
  loadCrossService?: (projectId: string) => Promise<CrossServiceTraceView>
  /** Dữ liệu đối chiếu HTTP runtime thực tế (M5 G043 E11). */
  observedDiff?: ObservedHttpDiffReport | null
  observedRuns?: ObservedTraceRunSummary[]
  loadObservedDiff?: (projectId: string, opts?: { runId?: string }) => Promise<ObservedHttpDiffReport | null>
  pickObservedTraceFile?: (projectId: string) => Promise<{ path: string; sizeBytes?: number } | null>
  importObservedTrace?: (projectId: string, req: ObservedTraceImportPayload) => Promise<ObservedHttpDiffReport>
  deleteObservedRun?: (projectId: string, runId: string) => Promise<{ run_id: string; deleted: boolean }>
  listObservedRuns?: (projectId: string) => Promise<ObservedTraceRunSummary[]>
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onOpenTab?: (tabId: string) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExport?: (
    format: ViewExportFormat,
    payload: { catalog: ApiRoutesCatalog; sequence: ApiRouteSequence | null }
  ) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
}

const HTTP_METHOD_FILTERS = ['ALL', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

const SUPPORTED_API_FRAMEWORKS = [
  'Express',
  'NestJS',
  'Fastify',
  'FastAPI',
  'Flask',
  'Django',
  'ASP.NET Core',
  'Spring Boot',
  'Go (Gin / Echo / Chi)',
  'Laravel',
  'Ruby on Rails',
  'Rust (Axum / Actix)'
]

const API_EXPORT_FORMATS: readonly ViewExportFormat[] = [
  'openapi',
  'markdown',
  'csv',
  'mermaid',
  'svg',
  'png'
]

function formatDtoList(dto: string | string[] | null | undefined): string {
  if (!dto) return ''
  return Array.isArray(dto) ? dto.join(', ') : dto
}

function tableDisplayLabel(entry: string | ApiRouteTableTouch): string {
  if (typeof entry === 'string') return entry
  const ops = entry.ops.length > 0 ? ` (${entry.ops.join('')})` : ''
  return `${entry.name || entry.full_name}${ops}`
}

function tableKey(entry: string | ApiRouteTableTouch): string {
  return typeof entry === 'string' ? entry : entry.id || entry.full_name
}

function routeSelectionKey(r: Pick<ApiRouteItem, 'id' | 'handler_id'>): string {
  return `${r.id}::${r.handler_id ?? ''}`
}

function getRouteDrifts(
  route: ApiRouteItemWithContract,
  catalogDrifts?: RouteCatalogDriftSummary | null,
  loadedContract?: RouteContractDetail | null
): DtoFieldDrift[] {
  if (loadedContract?.drifts?.length) return loadedContract.drifts
  if (route.contract?.drifts?.length) return route.contract.drifts
  const inlineDrifts = route.drifts ?? route.field_drifts
  if (inlineDrifts?.length) return inlineDrifts
  const summaryHit = catalogDrifts?.items?.find((it) => it.route_id === route.id)
  return summaryHit?.drifts ?? []
}

function getRouteConsumers(
  route: ApiRouteItemWithContract,
  loadedContract?: RouteContractDetail | null
): { direct: RouteConsumerHop[]; oneHop: RouteConsumerHop[] } {
  const directRaw = loadedContract?.direct_consumers ?? route.contract?.direct_consumers ?? route.direct_consumers
  const oneHopRaw = loadedContract?.indirect_consumers ?? route.contract?.indirect_consumers ?? route.indirect_consumers
  if (directRaw || oneHopRaw) {
    return {
      direct: (directRaw ?? []).filter((c) => c.hop_kind !== 'one_hop'),
      oneHop: [
        ...(directRaw ?? []).filter((c) => c.hop_kind === 'one_hop'),
        ...(oneHopRaw ?? [])
      ]
    }
  }
  return {
    direct: route.clients.map((cl) => ({
      consumer_id: cl.id,
      label: cl.label,
      file: cl.file,
      line: cl.line,
      hop_kind: 'direct' as const,
      method: cl.method ?? null,
      confidence: cl.confidence
    })),
    oneHop: []
  }
}

function driftKindLabel(kind: DtoFieldDriftKind): string {
  if (kind === 'type_changed') return tr('Lệch kiểu')
  if (kind === 'type_uninferable') return tr('Chưa suy ra kiểu')
  if (kind === 'added') return tr('Thêm trường')
  if (kind === 'removed') return tr('Thiếu trường')
  if (kind === 'nullable_changed') return tr('Đổi nullable')
  return kind
}

function methodClass(method: string): string {
  const m = method.toUpperCase()
  if (m === 'GET' || m === 'HEAD') return 'is-get'
  if (m === 'POST') return 'is-post'
  if (m === 'PUT' || m === 'PATCH') return 'is-put'
  if (m === 'DELETE') return 'is-delete'
  return ''
}

function escapeCsv(val: string | number | null | undefined): string {
  const s = val == null ? '' : String(val)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function escapeYamlStr(text: string): string {
  return `"${text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')}"`
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Sinh bản phác thảo OpenAPI 3.0 YAML tất định từ danh mục routes. */
export function buildOpenApiYaml(catalog: ApiRoutesCatalog, title = 'NexGraph API Draft'): string {
  const lines: string[] = [
    'openapi: 3.0.3',
    'info:',
    `  title: ${escapeYamlStr(title)}`,
    '  version: "0.1.0"',
    'paths:'
  ]
  if (catalog.routes.length === 0) {
    lines.push('  {}')
    return `${lines.join('\n')}\n`
  }
  const byPath = new Map<string, ApiRouteItem[]>()
  for (const r of catalog.routes) {
    const list = byPath.get(r.path) ?? []
    list.push(r)
    byPath.set(r.path, list)
  }
  for (const [routePath, items] of byPath) {
    lines.push(`  ${escapeYamlStr(routePath)}:`)
    for (const r of items) {
      const m = r.method.toLowerCase() === 'any' ? 'get' : r.method.toLowerCase()
      const inDto = formatDtoList(r.input_dto)
      const outDto = formatDtoList(r.output_dto)
      lines.push(`    ${m}:`)
      lines.push(`      operationId: ${escapeYamlStr(r.handler?.label || r.id)}`)
      if (r.controller_or_module) {
        lines.push('      tags:')
        lines.push(`        - ${escapeYamlStr(r.controller_or_module)}`)
      }
      if (inDto) {
        lines.push(`      x-input-dto: ${escapeYamlStr(inDto)}`)
      }
      if (outDto) {
        lines.push(`      x-output-dto: ${escapeYamlStr(outDto)}`)
      }
      lines.push('      responses:')
      lines.push('        "200":')
      lines.push(`          description: ${escapeYamlStr(outDto || 'OK')}`)
    }
  }
  return `${lines.join('\n')}\n`
}

/** Sinh báo cáo Markdown danh mục endpoint + endpoint mồ côi + lời gọi client không khớp. */
export function buildApiMarkdown(catalog: ApiRoutesCatalog): string {
  const lines: string[] = [
    `# ${tr('Danh mục API')}`,
    '',
    `- **${tr('Tổng endpoint')}:** ${catalog.stats.total_routes}`,
    `- **${tr('Đã nối client')}:** ${catalog.stats.matched_routes}`,
    `- **${tr('Endpoint mồ côi')}:** ${catalog.stats.orphan_routes}`,
    `- **${tr('Lời gọi client không khớp')}:** ${catalog.stats.unmatched_calls}`,
    ''
  ]
  if (catalog.routes.length > 0) {
    lines.push(
      `## ${tr('Danh sách Endpoint')}`,
      '',
      '| Method | Path | Handler | Module | DB Tables | Clients |',
      '| --- | --- | --- | --- | --- | ---: |'
    )
    for (const r of catalog.routes) {
      const handlerLoc = r.handler?.file ? `${r.handler.label} (${r.handler.file}:${r.handler.line ?? 1})` : (r.handler?.label ?? '—')
      const tablesStr = r.tables_touched.map(tableDisplayLabel).join(', ') || '—'
      lines.push(
        `| ${r.method} | \`${r.path}\` | ${handlerLoc} | ${r.controller_or_module ?? '—'} | ${tablesStr} | ${r.clients.length} |`
      )
    }
  }
  if (catalog.unmatched_client_calls.length > 0) {
    lines.push('', `## ${tr('Lời gọi không khớp route')}`, '')
    for (const c of catalog.unmatched_client_calls) {
      const who = c.caller_label ?? c.label ?? 'client'
      lines.push(`- \`${c.method} ${c.path}\` — ${who} (\`${c.file ?? '?'}:${c.line ?? 1}\`)`)
    }
  }
  return `${lines.join('\n')}\n`
}

/** Sinh CSV danh mục endpoint. */
export function buildApiCsv(catalog: ApiRoutesCatalog): string {
  const header = ['method', 'path', 'module', 'handler', 'file', 'line', 'middlewares', 'input_dto', 'output_dto', 'tables_touched', 'clients', 'confidence']
  const rows = catalog.routes.map((r) => [
    r.method,
    r.path,
    r.controller_or_module ?? '',
    r.handler?.label ?? '',
    r.handler?.file ?? r.file ?? '',
    String(r.handler?.line ?? r.line ?? ''),
    r.middlewares.join('; '),
    formatDtoList(r.input_dto),
    formatDtoList(r.output_dto),
    r.tables_touched.map(tableDisplayLabel).join('; '),
    String(r.clients.length),
    r.confidence
  ])
  return `${[header, ...rows].map((row) => row.map(escapeCsv).join(',')).join('\n')}\n`
}

/** Sinh SVG danh sách endpoint để xuất nhanh. */
export function buildApiSvg(catalog: ApiRoutesCatalog): string {
  const rows = catalog.routes.slice(0, 24)
  const truncated = catalog.routes.length > rows.length
  const height = Math.max(160, 72 + rows.length * 24 + (truncated ? 28 : 0))
  const body = rows
    .map((r, i) => {
      const y = 64 + i * 24
      return `<text x="20" y="${y}" font-family="monospace" font-size="12" fill="#205eac">${escapeXml(r.method)}</text><text x="90" y="${y}" font-family="monospace" font-size="12" fill="#172536">${escapeXml(r.path)}</text>`
    })
    .join('')
  const note = truncated
    ? `<text x="20" y="${64 + rows.length * 24 + 8}" font-family="sans-serif" font-size="11" fill="#64748b">+ ${catalog.routes.length - rows.length} more endpoints omitted</text>`
    : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="${height}" viewBox="0 0 720 ${height}"><rect width="100%" height="100%" fill="#ffffff"/><text x="20" y="34" font-size="16" font-weight="700" fill="#172536">API Catalog (${catalog.stats.total_routes} endpoints)</text>${body}${note}</svg>`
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
 * Thẻ API (M1) xây dựng trên ViewShell:
 * 1. Danh mục Endpoint (lọc method, module, tìm kiếm; nhóm theo controller/module)
 * 2. Sequence Diagram (Client -> Route -> Handler -> Service -> Repo -> DB, hỗ trợ 0 bảng & Thu gọn/Đầy đủ)
 * 3. Ma trận Client ↔ Endpoint (làm nổi Endpoint mồ côi & Lời gọi không khớp route).
 */
export function ApiView({
  projectId,
  projectName,
  revision = 0,
  initialSubView,
  catalog: injectedCatalog,
  crossService: injectedCrossService,
  loadCatalog,
  loadSequence,
  loadRouteContract,
  loadCrossService,
  observedDiff,
  observedRuns,
  loadObservedDiff,
  pickObservedTraceFile,
  importObservedTrace,
  deleteObservedRun,
  listObservedRuns,
  onOpenCode,
  onOpenTab,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExport,
  onCrossLink,
  onReindex
}: ApiViewProps) {
  const [fetchedCatalog, setFetchedCatalog] = useState<ApiRoutesCatalogWithM3 | null>(injectedCatalog ?? null)
  const [loading, setLoading] = useState(injectedCatalog === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [subView, setSubView] = useState<ApiSubView>(initialSubView ?? 'catalog')
  const [methodFilter, setMethodFilter] = useState<string>('ALL')
  const [moduleFilter, setModuleFilter] = useState<string>('ALL')
  const [onlyDriftFilter, setOnlyDriftFilter] = useState(false)
  const [query, setQuery] = useState('')
  const [groupByModule, setGroupByModule] = useState(true)

  const [selectedRouteKey, setSelectedRouteKey] = useState<string | null>(null)
  const [contractOpen, setContractOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const [loadedContract, setLoadedContract] = useState<RouteContractDetail | null>(null)
  const [contractError, setContractError] = useState<Message | null>(null)
  const [sequenceFull, setSequenceFull] = useState(false)
  const [sequenceData, setSequenceData] = useState<ApiRouteSequenceWithContract | null>(null)
  const [sequenceLoading, setSequenceLoading] = useState(false)
  const [sequenceError, setSequenceError] = useState<Message | null>(null)

  const [fetchedCrossService, setFetchedCrossService] = useState<CrossServiceTraceView | null>(
    injectedCrossService ?? null
  )
  const [crossServiceLoading, setCrossServiceLoading] = useState(false)
  const [crossServiceError, setCrossServiceError] = useState<Message | null>(null)

  const [pinned, setPinned] = useState(false)
  const [busyAction, setBusyAction] = useState<'export' | 'pin' | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)
  const [actionError, setActionError] = useState<Message | null>(null)
  const crossServiceReqRef = useRef(0)
  const sequenceReqRef = useRef(0)

  useEffect(() => {
    void revision
    void reloadSeq
    if (injectedCatalog !== undefined) {
      setFetchedCatalog(injectedCatalog)
      setLoading(false)
      setError(null)
      return
    }
    let alive = true
    const bridge = (typeof window !== 'undefined' ? (window.nexgraph as unknown as ApiBridge | undefined) : undefined)
    const loader = loadCatalog ?? bridge?.apiRoutes?.list
    if (!loader) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    void loader(projectId, { drift: true })
      .then((res) => {
        if (!alive) return
        setFetchedCatalog(res)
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
  }, [projectId, revision, reloadSeq, injectedCatalog, loadCatalog])

  const catalog = injectedCatalog !== undefined ? injectedCatalog : fetchedCatalog
  const catalogDrift = catalog?.drift ?? catalog?.drift_summary ?? null
  const effectiveCrossService = injectedCrossService ?? catalog?.cross_service ?? fetchedCrossService
  const totalCrossChannels =
    (effectiveCrossService?.channels.length ?? 0) + (effectiveCrossService?.unlinked_channels.length ?? 0)

  const fetchCrossService = useCallback(async () => {
    if (injectedCrossService !== undefined) return
    const bridge = (typeof window !== 'undefined' ? (window.nexgraph as unknown as ApiBridge | undefined) : undefined)
    const loader = loadCrossService ?? bridge?.apiRoutes?.crossService ?? bridge?.flows?.crossService
    if (!loader) return
    const reqId = ++crossServiceReqRef.current
    setCrossServiceLoading(true)
    setCrossServiceError(null)
    try {
      const res = await loader(projectId)
      if (crossServiceReqRef.current !== reqId) return
      setFetchedCrossService(res)
    } catch (err: unknown) {
      if (crossServiceReqRef.current !== reqId) return
      setCrossServiceError(errorMsg(err))
    } finally {
      if (crossServiceReqRef.current === reqId) setCrossServiceLoading(false)
    }
  }, [injectedCrossService, loadCrossService, projectId])

  useEffect(() => {
    if (subView !== 'channels' || injectedCrossService !== undefined || catalog?.cross_service) return
    void fetchCrossService()
  }, [subView, injectedCrossService, catalog?.cross_service, fetchCrossService])

  // Nếu dự án chỉ có client HTTP calls (frontend/mobile) mà không có server route, mặc định mở Ma trận để người dùng thấy ngay.
  useEffect(() => {
    if (initialSubView) return
    if (catalog && catalog.routes.length === 0 && catalog.unmatched_client_calls.length > 0) {
      setSubView('matrix')
    } else if ((!catalog || (catalog.routes.length === 0 && catalog.unmatched_client_calls.length === 0)) && totalCrossChannels > 0) {
      setSubView('channels')
    }
  }, [catalog, initialSubView, totalCrossChannels])

  const modules = useMemo(() => {
    if (!catalog) return []
    const set = new Set<string>(catalog.modules ?? Object.keys(catalog.stats.modules_breakdown ?? {}))
    for (const r of catalog.routes) {
      if (r.controller_or_module) set.add(r.controller_or_module)
    }
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [catalog])

  const availableMethods = useMemo(() => {
    if (!catalog) return ['ALL']
    const extras = [...new Set(catalog.routes.map((r) => r.method.toUpperCase()))].filter(
      (m) => !(HTTP_METHOD_FILTERS as readonly string[]).includes(m)
    )
    return [...HTTP_METHOD_FILTERS, ...extras.sort()]
  }, [catalog])

  const globalGuards = useMemo(() => (catalog ? collectGlobalGuards(catalog.routes) : []), [catalog])

  const routesWithDriftsCount = useMemo(() => {
    if (!catalog) return 0
    return catalog.routes.filter((r) => getRouteDrifts(r, catalogDrift).length > 0).length
  }, [catalog, catalogDrift])

  const filteredRoutes = useMemo(() => {
    if (!catalog) return []
    const needle = query.trim().toLowerCase()
    return catalog.routes.filter((r) => {
      if (methodFilter !== 'ALL' && r.method.toUpperCase() !== methodFilter) return false
      if (moduleFilter !== 'ALL' && (r.controller_or_module ?? '') !== moduleFilter) return false
      const drifts = getRouteDrifts(r, catalogDrift)
      if (onlyDriftFilter && drifts.length === 0) return false
      if (!needle) return true
      const hay = [
        r.method,
        r.path,
        r.controller_or_module ?? '',
        r.handler?.label ?? '',
        r.handler?.file ?? '',
        r.file ?? '',
        formatDtoList(r.input_dto),
        formatDtoList(r.output_dto),
        ...drifts.map((d) => `${d.field} ${d.expected_type ?? ''} ${d.actual_type ?? ''} ${d.drift_kind}`),
        ...r.middlewares,
        ...r.tables_touched.map(tableDisplayLabel)
      ]
      return hay.some((item) => item.toLowerCase().includes(needle))
    })
  }, [catalog, catalogDrift, methodFilter, moduleFilter, onlyDriftFilter, query])

  const groupedRoutes = useMemo(() => {
    if (!groupByModule) {
      return [{ moduleName: null as string | null, routes: filteredRoutes }]
    }
    const map = new Map<string, ApiRouteItemWithContract[]>()
    for (const r of filteredRoutes) {
      const key = r.controller_or_module || tr('Chưa phân nhóm')
      const list = map.get(key) ?? []
      list.push(r)
      map.set(key, list)
    }
    return [...map.entries()].map(([moduleName, routes]) => ({ moduleName, routes }))
  }, [filteredRoutes, groupByModule])

  const effectiveRouteKey = useMemo(() => {
    if (!catalog || catalog.routes.length === 0) return null
    if (selectedRouteKey && catalog.routes.some((r) => routeSelectionKey(r) === selectedRouteKey)) {
      return selectedRouteKey
    }
    const fallback = filteredRoutes[0] ?? catalog.routes[0]
    return fallback ? routeSelectionKey(fallback) : null
  }, [catalog, filteredRoutes, selectedRouteKey])

  const selectedRoute = useMemo(
    () => catalog?.routes.find((r) => routeSelectionKey(r) === effectiveRouteKey) ?? null,
    [catalog, effectiveRouteKey]
  )
  const effectiveRouteId = selectedRoute?.id ?? null

  useEffect(() => {
    setContractError(null)
    if (!effectiveRouteId || !selectedRoute) {
      setLoadedContract(null)
      return
    }
    if (selectedRoute.contract) {
      setLoadedContract(selectedRoute.contract)
      return
    }
    const bridge = (typeof window !== 'undefined' ? (window.nexgraph as unknown as ApiBridge | undefined) : undefined)
    const explicitLoader = loadRouteContract ?? bridge?.apiRoutes?.contract
    const seqFn = bridge?.apiRoutes?.sequence
    const seqFallback = contractOpen && seqFn
      ? (pid: string, routeId: string) =>
          seqFn(pid, routeId, { full: false, includeContract: true }).then((seq) => seq.contract ?? null)
      : undefined
    const loader = explicitLoader ?? seqFallback
    if (!loader) {
      setLoadedContract(null)
      return
    }
    let alive = true
    void loader(projectId, effectiveRouteId)
      .then((res) => {
        if (!alive) return
        setLoadedContract(res)
        setContractError(null)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setLoadedContract(null)
        setContractError(errorMsg(err))
      })
    return () => {
      alive = false
    }
  }, [effectiveRouteId, selectedRoute, loadRouteContract, contractOpen, projectId])

  const fetchRouteSequence = useCallback(
    async (routeId: string, full: boolean) => {
      const bridge = (typeof window !== 'undefined' ? (window.nexgraph as unknown as ApiBridge | undefined) : undefined)
      const loader = loadSequence ?? bridge?.apiRoutes?.sequence
      if (!loader) return
      const reqId = ++sequenceReqRef.current
      setSequenceLoading(true)
      setSequenceError(null)
      try {
        const res = await loader(projectId, routeId, { full, includeContract: true })
        if (sequenceReqRef.current !== reqId) return
        setSequenceData(res)
        if (res.contract) {
          setLoadedContract(res.contract)
          setContractError(null)
        }
      } catch (err: unknown) {
        if (sequenceReqRef.current !== reqId) return
        setSequenceError(errorMsg(err))
      } finally {
        if (sequenceReqRef.current === reqId) setSequenceLoading(false)
      }
    },
    [loadSequence, projectId]
  )

  useEffect(() => {
    if (subView !== 'sequence' || !effectiveRouteId) return
    void fetchRouteSequence(effectiveRouteId, sequenceFull)
  }, [subView, effectiveRouteId, sequenceFull, fetchRouteSequence])

  const handleInspectSequence = useCallback((routeKey: string) => {
    setSelectedRouteKey(routeKey)
    setSubView('sequence')
  }, [])

  const handleSelectObservedStaticRoute = useCallback(
    (routeNodeId: string, item: ObservedHttpDiffItem) => {
      const target = catalog?.routes.find(
        (r) =>
          r.id === routeNodeId ||
          (r.method.toUpperCase() === item.method.toUpperCase() && r.path === item.path_pattern)
      )
      if (!target) return
      setSelectedRouteKey(routeSelectionKey(target))
      setContractOpen(true)
      setSubView('catalog')
    },
    [catalog]
  )

  const orphanRoutes = useMemo(
    () => (catalog?.routes ?? []).filter((r) => r.clients.length === 0),
    [catalog]
  )
  const matchedRoutes = useMemo(
    () => (catalog?.routes ?? []).filter((r) => r.clients.length > 0),
    [catalog]
  )

  const summaryData: ViewSummaryData | undefined = useMemo(() => {
    if (!catalog) return undefined
    const stats = catalog.stats
    return {
      title: tr('Danh mục & Luồng API'),
      description: tr('{routes} endpoint HTTP ({matched} đã nối client, {orphan} mồ côi) và {unmatched} lời gọi chưa khớp.', {
        routes: formatNumber(stats.total_routes),
        matched: formatNumber(stats.matched_routes),
        orphan: formatNumber(stats.orphan_routes),
        unmatched: formatNumber(stats.unmatched_calls)
      }),
      confidence: stats.total_routes > 0 ? 'EXTRACTED' : 'INFERRED',
      metrics: [
        { id: 'total_routes', label: tr('Tổng Endpoint'), value: formatNumber(stats.total_routes), tone: 'blue' },
        { id: 'matched_routes', label: tr('Đã nối Client'), value: formatNumber(stats.matched_routes), tone: 'green' },
        { id: 'orphan_routes', label: tr('Endpoint mồ côi'), value: formatNumber(stats.orphan_routes), tone: stats.orphan_routes > 0 ? 'amber' : 'neutral' },
        { id: 'unmatched_calls', label: tr('Lời gọi không khớp'), value: formatNumber(stats.unmatched_calls), tone: stats.unmatched_calls > 0 ? 'danger' : 'neutral' }
      ]
    }
  }, [catalog])

  const evidenceItems: ViewEvidenceItem[] = useMemo(() => {
    if (!catalog) return []
    const items: ViewEvidenceItem[] = []
    for (const r of catalog.routes.slice(0, 60)) {
      const f = r.handler?.file ?? r.file
      const ln = r.handler?.line ?? r.line ?? 1
      if (!f) continue
      items.push({
        id: `route:${routeSelectionKey(r)}`,
        file: f,
        line: ln,
        label: `${r.method} ${r.path}`,
        snippet: r.handler?.label,
        confidence: r.confidence
      })
    }
    for (const c of catalog.unmatched_client_calls.slice(0, 40)) {
      if (!c.file) continue
      items.push({
        id: `client:${c.id}`,
        file: c.file,
        line: c.line ?? 1,
        label: `${c.method} ${c.path}`,
        snippet: c.caller_label ?? c.label,
        confidence: c.confidence
      })
    }
    return items
  }, [catalog])

  const handleCopyMermaid = useCallback(async () => {
    if (!sequenceData) return
    const mermaid = sequenceData.mermaid || sequenceToMermaid(sequenceData.detail)
    try {
      await navigator.clipboard.writeText(mermaid)
      setNotice(msg('Đã sao chép sơ đồ Mermaid vào clipboard.'))
    } catch {
      setNotice(msg('Không truy cập được clipboard.'))
    }
  }, [sequenceData])

  const handleExport = useCallback(
    async (format: ViewExportFormat) => {
      if (!catalog) return
      setBusyAction('export')
      setNotice(null)
      setActionError(null)
      try {
        if (onExport) {
          await onExport(format, { catalog, sequence: sequenceData })
          setNotice(msg('Đã xuất dữ liệu API ({format}).', { format: format.toUpperCase() }))
          return
        }
        const safeName = (projectName || 'nexgraph-api').replace(/[^a-zA-Z0-9_-]+/g, '-')
        const bridge = (typeof window !== 'undefined' ? (window.nexgraph as unknown as ApiBridge | undefined) : undefined)
        if (format === 'openapi') {
          const exported = await bridge?.apiRoutes?.export?.(projectId, {
            format: 'openapi',
            ...(methodFilter !== 'ALL' ? { method: methodFilter } : {}),
            ...(moduleFilter !== 'ALL' ? { module: moduleFilter } : {}),
            ...(query.trim() ? { q: query.trim() } : {})
          })
          const remoteYaml = typeof exported === 'string' ? exported : exported?.content
          const yaml = remoteYaml ?? buildOpenApiYaml({ ...catalog, routes: filteredRoutes }, projectName)
          triggerDownload(`${safeName}-openapi.yaml`, yaml, 'application/yaml;charset=utf-8')
          setNotice(msg('Đã xuất bản phác thảo OpenAPI 3.0 (.yaml).'))
        } else if (format === 'markdown') {
          triggerDownload(`${safeName}-api.md`, buildApiMarkdown(catalog), 'text/markdown;charset=utf-8')
          setNotice(msg('Đã xuất tài liệu API Markdown (.md).'))
        } else if (format === 'csv') {
          triggerDownload(`${safeName}-api.csv`, buildApiCsv(catalog), 'text/csv;charset=utf-8')
          setNotice(msg('Đã xuất bảng Endpoint CSV (.csv).'))
        } else if (format === 'mermaid') {
          const mmd = sequenceData
            ? (sequenceData.mermaid || sequenceToMermaid(sequenceData.detail))
            : 'sequenceDiagram\n  Note over Client,Server: Chọn một endpoint để xuất sequence\n'
          triggerDownload(`${safeName}-route-sequence.mmd`, mmd, 'text/plain;charset=utf-8')
          setNotice(msg('Đã xuất Mermaid sequence (.mmd).'))
        } else if (format === 'svg') {
          triggerDownload(`${safeName}-api.svg`, buildApiSvg(catalog), 'image/svg+xml;charset=utf-8')
          setNotice(msg('Đã xuất SVG danh mục API.'))
        } else if (format === 'png') {
          const saved = await bridge?.exporter?.png?.(projectId, undefined, { mode: 'api', hiRes: true })
          if (saved) setNotice(msg('Đã lưu ảnh: {path}', { path: saved }))
        }
      } catch (err: unknown) {
        setActionError(errorMsg(err))
      } finally {
        setBusyAction(null)
      }
    },
    [catalog, filteredRoutes, methodFilter, moduleFilter, onExport, projectId, projectName, query, sequenceData]
  )

  const handlePin = useCallback(async () => {
    if (!catalog) return
    setBusyAction('pin')
    setActionError(null)
    try {
      const payload: CreatePinnedReportInput = {
        view_id: 'api',
        title: `${tr('API')}: ${catalog.stats.total_routes} endpoints`,
        kind: 'table',
        data: {
          stats: catalog.stats,
          sample_routes: catalog.routes.slice(0, 15).map((r) => ({
            method: r.method,
            path: r.path,
            clients: r.clients.length,
            tables: r.tables_touched.map(tableDisplayLabel)
          }))
        }
      }
      if (onPinReport) {
        await onPinReport(payload)
      } else {
        const bridge = (typeof window !== 'undefined' ? (window.nexgraph as unknown as ApiBridge | undefined) : undefined)
        await bridge?.report?.pin?.(projectId, payload)
      }
      setPinned(true)
      setNotice(msg('Đã ghim danh mục API vào Báo cáo.'))
    } catch (err: unknown) {
      setActionError(errorMsg(err))
    } finally {
      setBusyAction(null)
    }
  }, [catalog, onPinReport, projectId])

  const handleCrossLink = useCallback(
    (target: CrossLinkTarget, entity?: CrossLinkEntity) => {
      if (onCrossLink) {
        onCrossLink(target, entity)
      } else if (onOpenTab) {
        onOpenTab(target)
      }
    },
    [onCrossLink, onOpenTab]
  )

  const canOpenSequence = Boolean(catalog && catalog.routes.length > 0)
  const navigableSubViews = useMemo(
    () => API_SUB_VIEWS.filter((sv) => sv !== 'sequence' || canOpenSequence),
    [canOpenSequence]
  )
  const hasStaticForSearch = Boolean(
    catalog && (catalog.routes.length > 0 || catalog.unmatched_client_calls.length > 0)
  )

  useEscapeLayer(ESCAPE_PRIORITY.INSPECTOR, contractOpen, () => setContractOpen(false))

  useViewShortcuts(rootRef, {
    enabled: !loading && !error,
    scopeLabel: 'API',
    onLocalSearch: () => {
      if (!hasStaticForSearch) return
      if (subView !== 'catalog') {
        setSubView('catalog')
        window.setTimeout(() => {
          searchInputRef.current?.focus()
          searchInputRef.current?.select()
        }, 0)
        return
      }
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    },
    onSubtabPrev: () => {
      const idx = navigableSubViews.indexOf(subView)
      const prev = navigableSubViews[(idx - 1 + navigableSubViews.length) % navigableSubViews.length]
      if (prev) setSubView(prev)
    },
    onSubtabNext: () => {
      const idx = navigableSubViews.indexOf(subView)
      const next = navigableSubViews[(idx + 1) % navigableSubViews.length]
      if (next) setSubView(next)
    },
    onSubtabIndex: (index) => {
      const target = API_SUB_VIEWS[index - 1]
      if (!target) return
      if (target === 'sequence' && !canOpenSequence) return
      setSubView(target)
    },
    onToggleAnomaly: () => {
      if (routesWithDriftsCount <= 0) return
      if (subView !== 'catalog') setSubView('catalog')
      setOnlyDriftFilter((v) => !v)
    },
    onToggleInspector: () => {
      if (!selectedRoute) return
      if (subView !== 'catalog') setSubView('catalog')
      setContractOpen((v) => !v)
    }
  })

  if (loading) {
    return (
      <ViewShell viewId="api" title={tr('API')}>
        <CanvasState kind="loading" message={tr('Đang tải danh mục endpoint HTTP…')} />
      </ViewShell>
    )
  }

  if (error) {
    return (
      <ViewShell viewId="api" title={tr('API')}>
        <CanvasState kind="error" message={msgText(error)} onRetry={() => setReloadSeq((n) => n + 1)} />
      </ViewShell>
    )
  }

  const observedCount = observedDiff?.items.length ?? 0
  const hasObservedData = observedDiff != null
  const hasStaticCatalogData = Boolean(
    catalog && (catalog.routes.length > 0 || catalog.unmatched_client_calls.length > 0)
  )
  const isEmpty =
    !hasStaticCatalogData &&
    totalCrossChannels === 0 &&
    !hasObservedData &&
    subView !== 'channels' &&
    subView !== 'observed'

  const toolbar = (
    <div className="api-toolbar">
      <div className="api-subtabs" role="tablist" aria-label={tr('Góc nhìn API')}>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'catalog'}
          className="api-subtab"
          onClick={() => setSubView('catalog')}
        >
          <span>{tr('Danh mục Endpoint')}</span>
          <span className="api-subtab-count">{catalog?.routes.length ?? 0}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'sequence'}
          className="api-subtab"
          disabled={!catalog || catalog.routes.length === 0}
          onClick={() => setSubView('sequence')}
        >
          <span>{tr('Sequence Diagram')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'matrix'}
          className="api-subtab"
          onClick={() => setSubView('matrix')}
        >
          <span>{tr('Ma trận Client ↔ Endpoint')}</span>
          {(orphanRoutes.length > 0 || (catalog?.unmatched_client_calls.length ?? 0) > 0) && (
            <span
              className="api-subtab-count is-warn"
              title={tr('{o} endpoint mồ côi · {u} lời gọi không khớp route', {
                o: orphanRoutes.length,
                u: catalog?.unmatched_client_calls.length ?? 0
              })}
            >
              {orphanRoutes.length + (catalog?.unmatched_client_calls.length ?? 0)}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'channels'}
          className="api-subtab"
          onClick={() => setSubView('channels')}
        >
          <span>{tr('Kênh')}</span>
          {totalCrossChannels > 0 && (
            <span className="api-subtab-count">{totalCrossChannels}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'observed'}
          className="api-subtab"
          onClick={() => setSubView('observed')}
        >
          <span>{tr('Quan sát HTTP')}</span>
          {observedCount > 0 && (
            <span className="api-subtab-count">{observedCount}</span>
          )}
        </button>
      </div>

      {subView === 'catalog' && hasStaticCatalogData && (
        <>
          <div className="api-method-pills" role="group" aria-label={tr('Lọc theo HTTP method')}>
            {availableMethods.map((m) => (
              <button
                key={m}
                type="button"
                className="api-pill-btn"
                aria-pressed={methodFilter === m}
                onClick={() => setMethodFilter(m)}
              >
                {m === 'ALL' ? tr('Tất cả') : m}
              </button>
            ))}
          </div>
          {modules.length > 0 && (
            <select
              className="api-select"
              aria-label={tr('Lọc theo controller hoặc module')}
              value={moduleFilter}
              onChange={(e) => setModuleFilter(e.target.value)}
            >
              <option value="ALL">{tr('Tất cả module')}</option>
              {modules.map((mod) => (
                <option key={mod} value={mod}>
                  {mod}
                </option>
              ))}
            </select>
          )}
          <input
            ref={searchInputRef}
            type="search"
            className="api-search"
            aria-label={tr('Tìm endpoint, handler, DTO hoặc bảng')}
            placeholder={tr('Tìm path, handler, DTO, bảng…')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {routesWithDriftsCount > 0 && (
            <button
              type="button"
              className="api-pill-btn"
              aria-pressed={onlyDriftFilter}
              onClick={() => setOnlyDriftFilter((v) => !v)}
            >
              {tr('Lệch DTO ({n})', { n: routesWithDriftsCount })}
            </button>
          )}
          <button
            type="button"
            className="api-pill-btn"
            aria-pressed={groupByModule}
            onClick={() => setGroupByModule((v) => !v)}
          >
            {tr('Nhóm theo module')}
          </button>
        </>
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
      viewId="api"
      title={tr('API')}
      summary={summaryData}
      toolbar={toolbar}
      filters={{ subView, method: methodFilter, module: moduleFilter, query }}
      entityIds={selectedRoute ? [selectedRoute.id] : catalog?.routes.slice(0, 10).map((r) => r.id)}
      exportFormats={isEmpty ? undefined : API_EXPORT_FORMATS}
      onExport={isEmpty ? undefined : (fmt) => void handleExport(fmt)}
      onAskNex={isEmpty ? undefined : onAskNex}
      onAskDraw={isEmpty ? undefined : onAskDraw}
      onPinReport={isEmpty ? undefined : () => void handlePin()}
      pinned={pinned}
      busyAction={busyAction}
      crossLinkTargets={['graph', 'flows', 'database', 'changes', 'history']}
      onCrossLink={onCrossLink || onOpenTab ? handleCrossLink : undefined}
      evidence={evidenceItems}
      onOpenCode={onOpenCode}
      empty={isEmpty}
      emptyGuide={{
        title: tr('Không phát hiện endpoint HTTP'),
        reason: tr(
          'Không phát hiện endpoint HTTP hoặc lời gọi API từ client trong đồ thị dự án này (có thể dự án là công cụ CLI, thư viện hoặc dùng cơ chế định tuyến chưa hỗ trợ).'
        ),
        supportedItems: catalog?.supported_frameworks ?? SUPPORTED_API_FRAMEWORKS,
        supportedLabel: tr('Framework & ngôn ngữ hỗ trợ'),
        actionLabel: onReindex ? tr('Quét lại dự án') : onOpenTab ? tr('Mở Graph') : undefined,
        onAction: onReindex ?? (onOpenTab ? () => onOpenTab('graph') : undefined)
      }}
    >
      {!isEmpty && (catalog || effectiveCrossService || hasObservedData || subView === 'observed') && (
        <div className="api-root">
          {actionError && (
            <p className="api-note is-warn" role="alert">
              {msgText(actionError)}
            </p>
          )}
          {notice && (
            <p className="api-note" role="status">
              {msgText(notice)}
            </p>
          )}

          {subView === 'catalog' && globalGuards.length > 0 && (
            <p className="api-global-guards">
              <span className="api-muted">{tr('Guard toàn cục (áp lên mọi endpoint):')}</span>
              {globalGuards.map((g) => (
                <span key={g} className="api-chip">
                  {g}
                </span>
              ))}
            </p>
          )}

          {subView === 'catalog' && hasStaticCatalogData && (
            groupedRoutes.length === 0 || filteredRoutes.length === 0 ? (
              <p className="api-note">
                {tr('Không có endpoint nào khớp bộ lọc hiện tại.')}
              </p>
            ) : (
              groupedRoutes.map((group) => (
                <section key={group.moduleName ?? 'flat'} className="api-group">
                  {group.moduleName && (
                    <header className="api-group-head">
                      <h3 className="api-group-title">{group.moduleName}</h3>
                      <span className="api-muted">
                        {tr('{n} endpoint', { n: group.routes.length })}
                      </span>
                    </header>
                  )}
                  <div className="api-table-wrap">
                    <table className="api-table">
                      <thead>
                        <tr>
                          <th>Method</th>
                          <th>Path</th>
                          <th>Handler</th>
                          <th>Middleware / Guard</th>
                          <th>DTO (In / Out)</th>
                          <th>{tr('Bảng DB')}</th>
                          <th>Clients</th>
                          <th>{tr('Tin cậy')}</th>
                          <th>{tr('Thao tác')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.routes.map((route) => {
                          const rowKey = routeSelectionKey(route)
                          const handlerFile = route.handler?.file ?? route.file
                          const handlerLine = route.handler?.line ?? route.line ?? 1
                          const dtoText = [formatDtoList(route.input_dto), formatDtoList(route.output_dto)]
                            .filter(Boolean)
                            .join(' → ')
                          const routeDrifts = getRouteDrifts(route, catalogDrift, rowKey === effectiveRouteKey ? loadedContract : null)
                          const changedDrifts = routeDrifts.filter((d) => d.drift_kind !== 'type_uninferable')
                          const uninferableDrifts = routeDrifts.filter((d) => d.drift_kind === 'type_uninferable')
                          return (
                            <tr
                              key={rowKey}
                              className={rowKey === effectiveRouteKey ? 'is-selected' : undefined}
                            >
                              <td>
                                <span className={`api-method ${methodClass(route.method)}`}>
                                  {route.method.toUpperCase()}
                                </span>
                              </td>
                              <td className="api-col-path">
                                <span className="api-path" title={route.path}>
                                  {breakablePath(route.path)}
                                </span>
                              </td>
                              <td>
                                {route.handler && (
                                  <span className="api-handler-name">{route.handler.label}</span>
                                )}
                                {handlerFile && (
                                  <button
                                    type="button"
                                    className="api-link-btn"
                                    title={`${handlerFile}:${handlerLine}`}
                                    aria-label={`${handlerFile}:${handlerLine}`}
                                    onClick={() => onOpenCode(handlerFile, handlerLine)}
                                  >
                                    {handlerFile.split(/[\\/]/).pop()}:{handlerLine}
                                  </button>
                                )}
                              </td>
                              <td>
                                {(() => {
                                  const { own, globalCount } = splitRouteMiddlewares(route.middlewares)
                                  if (own.length === 0 && globalCount === 0) {
                                    return <span className="api-muted">—</span>
                                  }
                                  return (
                                    <div className="api-chips">
                                      {own.map((mw) => (
                                        <span key={mw} className="api-chip">
                                          {mw}
                                        </span>
                                      ))}
                                      {globalCount > 0 && (
                                        <span
                                          className="api-chip is-global"
                                          title={tr('Guard toàn cục (áp lên mọi endpoint)')}
                                        >
                                          {tr('+{n} toàn cục', { n: globalCount })}
                                        </span>
                                      )}
                                    </div>
                                  )
                                })()}
                              </td>
                              <td className="api-col-dto">
                                <span className="api-dto">{dtoText || '—'}</span>
                                {changedDrifts.length > 0 && (
                                  <div className="api-chips" style={{ marginTop: 4 }}>
                                    <span className="api-chip is-orphan">
                                      {tr('{n} lệch DTO', { n: changedDrifts.length })}
                                    </span>
                                  </div>
                                )}
                                {uninferableDrifts.length > 0 && (
                                  <div className="api-chips" style={{ marginTop: 4 }}>
                                    <span className="api-chip is-global">
                                      {tr('{n} chưa suy ra kiểu', { n: uninferableDrifts.length })}
                                    </span>
                                  </div>
                                )}
                              </td>
                              <td>
                                {route.tables_touched.length > 0 ? (
                                  <div className="api-chips">
                                    {route.tables_touched.map((tbl) => (
                                      <span key={tableKey(tbl)} className="api-chip is-db">
                                        {tableDisplayLabel(tbl)}
                                      </span>
                                    ))}
                                  </div>
                                ) : (
                                  <span className="api-muted">—</span>
                                )}
                              </td>
                              <td>
                                {route.clients.length > 0 ? (
                                  <span className="api-chip">
                                    {tr('{n} client', { n: route.clients.length })}
                                  </span>
                                ) : (
                                  <span className="api-chip is-orphan" title={tr('Chưa có client nào trong dự án gọi endpoint này')}>
                                    {tr('Mồ côi')}
                                  </span>
                                )}
                              </td>
                              <td>
                                <ConfidenceBadge confidence={route.confidence} />
                              </td>
                              <td>
                                <div className="api-row-actions">
                                  <button
                                    type="button"
                                    className="api-seq-btn"
                                    title={tr('Xem contract & DTO drift')}
                                    aria-label={tr('Xem contract')}
                                    onClick={() => {
                                      setSelectedRouteKey(rowKey)
                                      setContractOpen((prev) => (rowKey === effectiveRouteKey ? !prev : true))
                                    }}
                                  >
                                    <span>Contract</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="api-seq-btn"
                                    title={tr('Xem sequence diagram')}
                                    aria-label={tr('Xem sequence diagram')}
                                    onClick={() => handleInspectSequence(rowKey)}
                                  >
                                    <Icon name="flows" size={12} />
                                    <span className="api-seq-label">Sequence</span>
                                  </button>
                                  {(onCrossLink || onOpenTab) && (
                                    <CrossLinkMenu
                                      entity={{
                                        id: route.id,
                                        label: `${route.method} ${route.path}`,
                                        kind: 'route',
                                        file: handlerFile ?? undefined,
                                        line: handlerLine
                                      }}
                                      targets={['graph', 'flows', 'database', 'changes']}
                                      onCrossLink={handleCrossLink}
                                      iconOnly
                                    />
                                  )}
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </section>
              ))
            )
          )}

          {subView === 'catalog' && selectedRoute && (() => {
            const activeContract = loadedContract ?? selectedRoute.contract ?? null
            const activeDrifts = getRouteDrifts(selectedRoute, catalogDrift, loadedContract)
            const { direct, oneHop } = getRouteConsumers(selectedRoute, loadedContract)
            const statusCodes = activeContract?.status_codes ?? selectedRoute.status_codes ?? []
            const mwSupported = activeContract?.middleware_parser_supported ?? selectedRoute.middleware_parser_supported
            const hasM3Detail =
              contractOpen ||
              contractError !== null ||
              activeContract !== null ||
              activeDrifts.length > 0 ||
              oneHop.length > 0 ||
              Boolean(selectedRoute.direct_consumers?.length) ||
              mwSupported === false ||
              statusCodes.length > 0
            if (!hasM3Detail) return null
            const inFields = activeContract?.input_dto_fields ?? selectedRoute.input_dto_fields ?? []
            const outFields = activeContract?.output_dto_fields ?? selectedRoute.output_dto_fields ?? []
            return (
              <section className="api-diag-card" aria-label={tr('Chi tiết Contract, DTO Drift & Consumer')}>
                <header className="api-diag-title" style={{ flexWrap: 'wrap' }}>
                  <div className="api-diag-item-main">
                    <span className={`api-method ${methodClass(selectedRoute.method)}`}>
                      {selectedRoute.method.toUpperCase()}
                    </span>
                    <span className="api-path">{selectedRoute.path}</span>
                    {statusCodes.length > 0 && (
                      <span className="api-chip">
                        HTTP {statusCodes.join(', ')}
                      </span>
                    )}
                    <span className="api-chip is-global">
                      {tr('Thiết kế & Contract tĩnh (M3 E02) — tách biệt khỏi observed HTTP traffic (M5)')}
                    </span>
                  </div>
                  <ConfidenceBadge confidence={activeContract?.confidence ?? selectedRoute.confidence} />
                </header>

                {contractError && (
                  <p className="api-note is-warn" role="alert">
                    {tr('Không tải được chi tiết contract/DTO: {err}', { err: msgText(contractError) })}
                  </p>
                )}

                {mwSupported === false && (
                  <p className="api-note is-warn" role="status">
                    {tr('Parser chưa hỗ trợ trích xuất middleware cho framework này — không kết luận thiếu middleware.')}
                  </p>
                )}

                {(inFields.length > 0 || outFields.length > 0) && (
                  <div className="api-matrix-grid">
                    {inFields.length > 0 && (
                      <div className="api-diag-card">
                        <span className="api-muted">{tr('Trường Input DTO')}</span>
                        <div className="api-chips">
                          {inFields.map((f) => (
                            <span key={`in:${f.name}`} className="api-chip">
                              {f.name}: {f.type ?? tr('chưa suy ra')}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {outFields.length > 0 && (
                      <div className="api-diag-card">
                        <span className="api-muted">{tr('Trường Output DTO')}</span>
                        <div className="api-chips">
                          {outFields.map((f) => (
                            <span key={`out:${f.name}`} className="api-chip">
                              {f.name}: {f.type ?? tr('chưa suy ra')}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <section className="api-diag-card is-orphan" aria-label={tr('So lệch kiểu Contract & DTO')}>
                  <h4 className="api-diag-title">
                    <span>{tr('So lệch kiểu Contract / DTO (drifts)')}</span>
                    <span className="api-chip is-orphan">{activeDrifts.length}</span>
                  </h4>
                  {activeDrifts.length > 0 ? (
                    <ul className="api-diag-list">
                      {activeDrifts.map((drift, idx) => (
                        <li
                          key={`${selectedRoute.id}:drift:${drift.field}:${drift.location}:${drift.drift_kind}:${idx}`}
                          className="api-diag-item"
                        >
                          <div className="api-diag-item-main">
                            <span className={`api-chip ${drift.drift_kind === 'type_uninferable' ? 'is-global' : 'is-orphan'}`}>
                              {driftKindLabel(drift.drift_kind)}
                            </span>
                            <strong>{drift.field}</strong>
                            <span className="api-chip">{drift.location}</span>
                            <span className="api-dto">
                              {drift.expected_type ?? tr('chưa suy ra')} → {drift.actual_type ?? tr('chưa suy ra')}
                            </span>
                          </div>
                          <div className="api-chips">
                            {drift.handler_file && (
                              <button
                                type="button"
                                className="api-link-btn"
                                onClick={() => onOpenCode(drift.handler_file as string, drift.handler_line ?? 1)}
                              >
                                Handler: {breakablePath(drift.handler_file)}:{drift.handler_line ?? 1}
                              </button>
                            )}
                            {drift.client_file && (
                              <button
                                type="button"
                                className="api-link-btn"
                                onClick={() => onOpenCode(drift.client_file as string, drift.client_line ?? 1)}
                              >
                                Client: {breakablePath(drift.client_file)}:{drift.client_line ?? 1}
                              </button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : contractError ? (
                    <p className="api-muted">{tr('Chưa thể xác định lệch kiểu DTO do lỗi tải contract.')}</p>
                  ) : (
                    <p className="api-muted">{tr('Không phát hiện lệch kiểu DTO tĩnh trên endpoint này.')}</p>
                  )}
                </section>

                <div className="api-matrix-grid">
                  <section className="api-diag-card" aria-label={tr('Consumer trực tiếp')}>
                    <h4 className="api-diag-title">
                      <span>{tr('Consumer trực tiếp')}</span>
                      <span className="api-chip">{direct.length}</span>
                    </h4>
                    {direct.length > 0 ? (
                      <ul className="api-diag-list">
                        {direct.map((c) => (
                          <li key={`direct:${c.consumer_id}:${c.file ?? ''}:${c.line ?? 0}`} className="api-diag-item">
                            <div className="api-diag-item-main">
                              <span className="api-chip is-db">direct</span>
                              <strong>{c.label}</strong>
                              {c.method && <span className="api-chip">{c.method}</span>}
                              {c.file && (
                                <button
                                  type="button"
                                  className="api-link-btn"
                                  onClick={() => onOpenCode(c.file as string, c.line ?? 1)}
                                >
                                  {breakablePath(c.file)}:{c.line ?? 1}
                                </button>
                              )}
                            </div>
                            <ConfidenceBadge confidence={c.confidence} />
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="api-muted">{tr('Chưa phát hiện consumer gọi trực tiếp.')}</p>
                    )}
                  </section>

                  <section className="api-diag-card" aria-label={tr('Consumer gián tiếp (1-hop)')}>
                    <h4 className="api-diag-title">
                      <span>{tr('Consumer gián tiếp (1-hop)')}</span>
                      <span className="api-chip">{oneHop.length}</span>
                    </h4>
                    {oneHop.length > 0 ? (
                      <ul className="api-diag-list">
                        {oneHop.map((c) => (
                          <li key={`1hop:${c.consumer_id}:${c.via_symbol ?? ''}:${c.line ?? 0}`} className="api-diag-item">
                            <div className="api-diag-item-main">
                              <span className="api-chip is-global">1-hop</span>
                              <strong>{c.label}</strong>
                              {c.via_symbol && (
                                <span className="api-muted">
                                  {tr('qua')} {c.via_symbol}
                                </span>
                              )}
                              {c.file && (
                                <button
                                  type="button"
                                  className="api-link-btn"
                                  onClick={() => onOpenCode(c.file as string, c.line ?? 1)}
                                >
                                  {breakablePath(c.file)}:{c.line ?? 1}
                                </button>
                              )}
                            </div>
                            <ConfidenceBadge confidence={c.confidence} />
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="api-muted">{tr('Không có consumer gián tiếp 1-hop.')}</p>
                    )}
                  </section>
                </div>
              </section>
            )
          })()}

          {subView === 'sequence' && (
            <section className="api-seq-panel" aria-label={tr('Sequence Diagram của Endpoint')}>
              <header className="api-seq-head">
                <div className="api-seq-route-pick">
                  {selectedRoute && (
                    <span className={`api-method ${methodClass(selectedRoute.method)}`}>
                      {selectedRoute.method.toUpperCase()}
                    </span>
                  )}
                  <select
                    className="api-select"
                    aria-label={tr('Chọn endpoint để xem Sequence Diagram')}
                    value={effectiveRouteKey ?? ''}
                    onChange={(e) => setSelectedRouteKey(e.target.value)}
                  >
                    {(catalog?.routes ?? []).map((r) => {
                      const optKey = routeSelectionKey(r)
                      return (
                        <option key={optKey} value={optKey}>
                          {`${r.method} ${r.path}${r.controller_or_module ? ` (${r.controller_or_module})` : ''}`}
                        </option>
                      )
                    })}
                  </select>
                </div>

                <div className="api-seq-controls">
                  <button
                    type="button"
                    className="api-pill-btn"
                    aria-pressed={sequenceFull}
                    onClick={() => setSequenceFull((f) => !f)}
                  >
                    {sequenceFull ? tr('Thu gọn') : tr('Đầy đủ')}
                  </button>
                  <button
                    type="button"
                    className="api-seq-btn"
                    disabled={!sequenceData}
                    onClick={() => void handleCopyMermaid()}
                  >
                    <Icon name="export" size={12} />
                    <span>{tr('Sao chép Mermaid')}</span>
                  </button>
                </div>
              </header>

              {sequenceLoading && <CanvasState kind="loading" message={tr('Đang dựng Sequence Diagram…')} />}
              {!sequenceLoading && sequenceError && (
                <CanvasState
                  kind="error"
                  message={msgText(sequenceError)}
                  onRetry={() => effectiveRouteId && void fetchRouteSequence(effectiveRouteId, sequenceFull)}
                />
              )}
              {!sequenceLoading && !sequenceError && sequenceData && (
                <>
                  {sequenceData.detail.stats.tables === 0 && (
                    <p className="api-note" role="status">
                      {tr('Endpoint này chạm 0 bảng DB (hiển thị chuỗi Client → Route → Handler / Service).')}
                    </p>
                  )}
                  <SequenceDiagram detail={sequenceData.detail} onOpenCode={onOpenCode} />
                </>
              )}
            </section>
          )}

          {subView === 'matrix' && (
            <div className="api-root">
              <div className="api-matrix-grid">
                <section className="api-diag-card is-orphan" aria-label={tr('Endpoint mồ côi')}>
                  <h3 className="api-diag-title">
                    <span>{tr('Endpoint mồ côi (chưa thấy client gọi)')}</span>
                    <span className="api-chip is-orphan">{orphanRoutes.length}</span>
                  </h3>
                  {orphanRoutes.length > 0 ? (
                    <ul className="api-diag-list">
                      {orphanRoutes.map((r) => {
                        const rowKey = routeSelectionKey(r)
                        const f = r.handler?.file ?? r.file
                        const ln = r.handler?.line ?? r.line ?? 1
                        return (
                          <li key={rowKey} className="api-diag-item">
                            <div className="api-diag-item-main">
                              <span className={`api-method ${methodClass(r.method)}`}>{r.method}</span>
                              <span className="api-path" title={r.path}>{r.path}</span>
                              {f && (
                                <button
                                  type="button"
                                  className="api-link-btn"
                                  onClick={() => onOpenCode(f, ln)}
                                >
                                  {breakablePath(f)}:{ln}
                                </button>
                              )}
                            </div>
                            <button
                              type="button"
                              className="api-seq-btn"
                              onClick={() => handleInspectSequence(rowKey)}
                            >
                              Sequence
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  ) : (
                    <p className="api-muted">{tr('Mọi endpoint đều đã có ít nhất một client gọi tới.')}</p>
                  )}
                </section>

                <section className="api-diag-card is-unmatched" aria-label={tr('Lời gọi không khớp route')}>
                  <h3 className="api-diag-title">
                    <span>{tr('Lời gọi không khớp route')}</span>
                    <span className="api-chip">{catalog?.unmatched_client_calls.length ?? 0}</span>
                  </h3>
                  {(catalog?.unmatched_client_calls.length ?? 0) > 0 ? (
                    <ul className="api-diag-list">
                      {(catalog?.unmatched_client_calls ?? []).map((c) => {
                        const callerText = c.caller_label ?? c.label ?? c.library ?? 'client'
                        return (
                          <li key={c.id} className="api-diag-item">
                            <div className="api-diag-item-main">
                              <span className={`api-method ${methodClass(c.method)}`}>{c.method}</span>
                              <span className="api-path">{c.path}</span>
                              <span className="api-muted">{callerText}</span>
                              {c.file && (
                                <button
                                  type="button"
                                  className="api-link-btn"
                                  onClick={() => onOpenCode(c.file as string, c.line ?? 1)}
                                >
                                  {breakablePath(c.file)}:{c.line ?? 1}
                                </button>
                              )}
                            </div>
                            <ConfidenceBadge confidence={c.confidence} reason={c.reason ?? undefined} />
                          </li>
                        )
                      })}
                    </ul>
                  ) : (
                    <p className="api-muted">{tr('Không có lời gọi HTTP nào từ client bị lệch route.')}</p>
                  )}
                </section>
              </div>

              <section className="api-group" aria-label={tr('Ma trận liên kết Client ↔ Endpoint')}>
                <header className="api-group-head">
                  <h3 className="api-group-title">{tr('Liên kết Client ↔ Endpoint đã khớp')}</h3>
                  <span className="api-muted">{tr('{n} endpoint', { n: matchedRoutes.length })}</span>
                </header>
                {matchedRoutes.length > 0 ? (
                  <div className="api-table-wrap">
                    <table className="api-table api-matrix-table">
                      <thead>
                        <tr>
                          <th>Endpoint</th>
                          <th>Handler</th>
                          <th>{tr('Client gọi tới')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {matchedRoutes.map((r) => {
                          const { direct, oneHop } = getRouteConsumers(r)
                          const hasExplicitHops = Boolean(
                            r.contract?.direct_consumers ||
                            r.contract?.indirect_consumers ||
                            r.direct_consumers ||
                            r.indirect_consumers
                          )
                          return (
                            <tr key={routeSelectionKey(r)}>
                              <td>
                                <div className="api-diag-item-main">
                                  <span className={`api-method ${methodClass(r.method)}`}>{r.method}</span>
                                  <span className="api-path">{r.path}</span>
                                </div>
                              </td>
                              <td>
                                {r.handler?.file ? (
                                  <button
                                    type="button"
                                    className="api-link-btn"
                                    onClick={() => onOpenCode(r.handler?.file as string, r.handler?.line ?? 1)}
                                  >
                                    {breakablePath(r.handler.file)}:{r.handler.line ?? 1}
                                  </button>
                                ) : (
                                  <span className="api-muted">{r.handler?.label ?? '—'}</span>
                                )}
                              </td>
                              <td>
                                {hasExplicitHops ? (
                                  <div className="api-chips">
                                    {direct.map((cl) => (
                                      <span key={`m-direct:${cl.consumer_id}`} className="api-chip is-db">
                                        {tr('Trực tiếp')}: {cl.label}
                                        {cl.file && (
                                          <button
                                            type="button"
                                            className="api-link-btn"
                                            style={{ marginLeft: 4 }}
                                            onClick={() => onOpenCode(cl.file as string, cl.line ?? 1)}
                                          >
                                            ({breakablePath(cl.file)}:{cl.line ?? 1})
                                          </button>
                                        )}
                                      </span>
                                    ))}
                                    {oneHop.map((cl) => (
                                      <span key={`m-1hop:${cl.consumer_id}`} className="api-chip is-global">
                                        1-hop: {cl.label}{cl.via_symbol ? ` (${tr('qua')} ${cl.via_symbol})` : ''}
                                        {cl.file && (
                                          <button
                                            type="button"
                                            className="api-link-btn"
                                            style={{ marginLeft: 4 }}
                                            onClick={() => onOpenCode(cl.file as string, cl.line ?? 1)}
                                          >
                                            ({breakablePath(cl.file)}:{cl.line ?? 1})
                                          </button>
                                        )}
                                      </span>
                                    ))}
                                  </div>
                                ) : (
                                  <div className="api-chips">
                                    {r.clients.map((cl) => (
                                      <span key={cl.id} className="api-chip">
                                        {cl.file ? (
                                          <button
                                            type="button"
                                            className="api-link-btn"
                                            onClick={() => onOpenCode(cl.file as string, cl.line ?? 1)}
                                          >
                                            {cl.label} ({breakablePath(cl.file)}:{cl.line ?? 1})
                                          </button>
                                        ) : (
                                          cl.label
                                        )}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="api-note">
                    {tr('Chưa có liên kết trực tiếp giữa client và server endpoint trong kho này.')}
                  </p>
                )}
              </section>
            </div>
          )}

          {subView === 'channels' && (
            <ChannelInspector
              data={effectiveCrossService}
              onOpenCode={onOpenCode}
              loading={crossServiceLoading}
              error={crossServiceError}
              onRetry={() => void fetchCrossService()}
            />
          )}

          {subView === 'observed' && (
            <ObservedRoutesDiffPanel
              projectId={projectId}
              currentRevision={catalog?.revision ?? null}
              report={observedDiff}
              runs={observedRuns}
              onLoadDiff={
                loadObservedDiff
                  ? (runId) => loadObservedDiff(projectId, runId ? { runId } : undefined)
                  : undefined
              }
              onPickTraceFile={
                pickObservedTraceFile ? () => pickObservedTraceFile(projectId) : undefined
              }
              onImportTrace={
                importObservedTrace ? (req) => importObservedTrace(projectId, req) : undefined
              }
              onDeleteRun={
                deleteObservedRun ? (runId) => deleteObservedRun(projectId, runId) : undefined
              }
              onListRuns={
                listObservedRuns ? () => listObservedRuns(projectId) : undefined
              }
              onSelectStaticRoute={handleSelectObservedStaticRoute}
              onAskNex={onAskNex}
            />
          )}
        </div>
      )}
    </ViewShell>
    </div>
  )
}
