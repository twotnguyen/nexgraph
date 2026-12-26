import type {
  ObservedHttpDiffItem,
  ObservedHttpDiffReport,
  ObservedHttpShapeMismatch,
  ObservedHttpStatus
} from '@nexgraph/contracts/m5-extensions'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { CanvasState } from '../../shared/ui/CanvasState'
import { Icon } from '../../shared/ui/icons'
import { breakablePath, type ViewAskContext } from '../../shared/ui/ViewShell'

export interface ObservedTraceImportPayload {
  run_id: string
  file_path: string
  format?: 'har' | 'playwright_trace'
  opt_in: true
  replace_run?: boolean
}

export interface ObservedTraceRunSummary {
  run_id: string
  format: 'har' | 'playwright_trace'
  imported_at?: number
  observation_count?: number
  revision?: string | null
}

export interface ObservedRoutesDiffPanelProps {
  projectId: string
  currentRevision?: string | null
  report?: ObservedHttpDiffReport | null
  runs?: ObservedTraceRunSummary[]
  loading?: boolean
  error?: Message | string | null
  onLoadDiff?: (runId?: string) => Promise<ObservedHttpDiffReport | null>
  onPickTraceFile?: () => Promise<{ path: string; sizeBytes?: number } | null>
  onImportTrace?: (req: ObservedTraceImportPayload) => Promise<ObservedHttpDiffReport>
  onDeleteRun?: (runId: string) => Promise<{ run_id: string; deleted: boolean }>
  onListRuns?: () => Promise<ObservedTraceRunSummary[]>
  onSelectStaticRoute?: (routeNodeId: string, item: ObservedHttpDiffItem) => void
  onAskNex?: (context: ViewAskContext) => void
}

type StatusFilterValue = 'ALL' | ObservedHttpStatus
type TraceErrorKind =
  | 'unrecognized'
  | 'truncated'
  | 'zip_limit'
  | 'protected_path'
  | 'too_large'
  | 'opt_in_required'
  | 'invalid_input'
  | 'generic'

interface ObservedApiBridge {
  apiRoutes?: {
    observedDiff?: (projectId: string, opts?: { runId?: string }) => Promise<ObservedHttpDiffReport | null>
    pickObservedTrace?: (projectId: string) => Promise<{ path: string; sizeBytes?: number } | null>
    importObservedTrace?: (projectId: string, req: ObservedTraceImportPayload) => Promise<ObservedHttpDiffReport>
    deleteObservedRun?: (projectId: string, runId: string) => Promise<{ run_id: string; deleted: boolean }>
    listObservedRuns?: (projectId: string) => Promise<ObservedTraceRunSummary[]>
  }
}

const STATUS_FILTER_ORDER: readonly StatusFilterValue[] = [
  'ALL',
  'matched',
  'static_unobserved',
  'observed_only'
]

const PROTECTED_SEGMENTS = new Set([
  '.git',
  '.nexgraph',
  '.opencode',
  '.npmrc',
  '.netrc',
  '.ssh',
  '.aws',
  '.kube'
])

const PROTECTED_PREFIXES = [
  '.env',
  'credentials',
  'kubeconfig',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa'
]

const SAFE_RUN_ID_RE = /^[A-Za-z0-9._:@+-]{1,128}$/

function isProtectedPathClient(relPath: string): boolean {
  return relPath
    .toLowerCase()
    .split(/[/\\]/)
    .some(
      (seg) =>
        PROTECTED_SEGMENTS.has(seg) ||
        seg.endsWith('.pem') ||
        seg.endsWith('.key') ||
        seg.endsWith('.kubeconfig') ||
        PROTECTED_PREFIXES.some((prefix) => seg.startsWith(prefix))
    )
}

function validateTraceInputsFailClosed(
  rawPath: string,
  rawRunId: string
): { filePath: string; runId: string } | { kind: TraceErrorKind; message: Message } {
  const runId = rawRunId.trim()
  if (!runId || runId.startsWith('-') || runId.includes('..') || !SAFE_RUN_ID_RE.test(runId)) {
    return {
      kind: 'invalid_input',
      message: msg('Mã run_id không hợp lệ (chỉ nhận 1–128 ký tự A-Z, 0-9, ., _, :, @, +, -).')
    }
  }
  const trimmedPath = rawPath.trim()
  if (!trimmedPath || /[\u0000-\u001f\u007f]/.test(trimmedPath)) {
    return {
      kind: 'invalid_input',
      message: msg('Vui lòng chọn hoặc nhập đường dẫn tệp trace (.har hoặc .zip) trong dự án.')
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmedPath) || trimmedPath.startsWith('/') || trimmedPath.startsWith('\\')) {
    return {
      kind: 'protected_path',
      message: msg('Đường dẫn tệp trace phải là đường dẫn tương đối nằm trong dự án.')
    }
  }
  const normalized = trimmedPath.replace(/\\/g, '/').replace(/^\.\/+/, '')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some((s) => s === '..' || s === '.') || normalized.includes(':')) {
    return {
      kind: 'protected_path',
      message: msg('Từ chối đường dẫn trace thoát khỏi thư mục dự án.')
    }
  }
  const cleanRel = segments.join('/')
  if (isProtectedPathClient(cleanRel)) {
    return {
      kind: 'protected_path',
      message: msg('Từ chối tệp trace thuộc đường dẫn được bảo vệ ({path}).', { path: cleanRel })
    }
  }
  const lower = cleanRel.toLowerCase()
  if (!lower.endsWith('.har') && !lower.endsWith('.zip')) {
    return {
      kind: 'unrecognized',
      message: msg('Định dạng tệp trace không hợp lệ: chỉ nhận .har (HAR 1.2) hoặc .zip (Playwright Trace).')
    }
  }
  return { filePath: cleanRel, runId }
}

function classifyTraceError(err: unknown): { kind: TraceErrorKind; detail: Message } {
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code).toLowerCase() : ''
  const rawMessage =
    err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : String(err)
  const lowered = `${code} ${rawMessage}`.toLowerCase()

  if (lowered.includes('zstd') || lowered.includes('window_ceiling') || lowered.includes('decompressed') || lowered.includes('zip bomb')) {
    return { kind: 'zip_limit', detail: errorMsg(err) }
  }
  if (lowered.includes('truncated') || lowered.includes('unexpected end') || lowered.includes('cắt cụt') || lowered.includes('eof')) {
    return { kind: 'truncated', detail: errorMsg(err) }
  }
  if (lowered.includes('unrecognized') || lowered.includes('not a zip') || lowered.includes('không nhận dạng')) {
    return { kind: 'unrecognized', detail: errorMsg(err) }
  }
  if (lowered.includes('protected') || lowered.includes('outside_project') || lowered.includes('symlink') || lowered.includes('bảo vệ')) {
    return { kind: 'protected_path', detail: errorMsg(err) }
  }
  if (lowered.includes('too_large') || lowered.includes('quá lớn') || lowered.includes('32 mib')) {
    return { kind: 'too_large', detail: errorMsg(err) }
  }
  if (lowered.includes('opt_in')) {
    return { kind: 'opt_in_required', detail: errorMsg(err) }
  }
  return { kind: 'generic', detail: errorMsg(err) }
}

function traceErrorHeadline(kind: TraceErrorKind): string {
  switch (kind) {
    case 'unrecognized':
      return tr('Lỗi định dạng trace (unrecognized) — đã từ chối fail-closed')
    case 'truncated':
      return tr('Tệp trace bị cắt cụt hoặc hỏng (truncated) — đã từ chối fail-closed')
    case 'zip_limit':
      return tr('Vượt ngưỡng giải nén an toàn (Zstd/ZIP ceiling) — đã chặn fail-closed')
    case 'protected_path':
      return tr('Đường dẫn tệp bị chặn bởi chính sách bảo mật — đã từ chối fail-closed')
    case 'too_large':
      return tr('Tệp trace vượt giới hạn dung lượng 32 MiB — đã từ chối fail-closed')
    case 'opt_in_required':
      return tr('Thiếu xác nhận opt-in tường minh — chưa nạp dữ liệu')
    case 'invalid_input':
      return tr('Tham số tệp trace hoặc run_id không hợp lệ')
    case 'generic':
      return tr('Không thể xử lý trace HTTP (fail-closed)')
  }
}

function statusLabel(status: StatusFilterValue): string {
  switch (status) {
    case 'ALL':
      return tr('Tất cả')
    case 'matched':
      return tr('Khớp tĩnh & runtime')
    case 'static_unobserved':
      return tr('Chưa thấy ở runtime')
    case 'observed_only':
      return tr('Chỉ thấy ở runtime')
  }
}

function statusChipClass(status: ObservedHttpStatus): string {
  if (status === 'matched') return 'api-chip is-db'
  if (status === 'static_unobserved') return 'api-chip is-global'
  return 'api-chip is-orphan'
}

function methodBadgeClass(method: string): string {
  const m = method.toUpperCase()
  if (m === 'GET' || m === 'HEAD') return 'is-get'
  if (m === 'POST') return 'is-post'
  if (m === 'PUT' || m === 'PATCH') return 'is-put'
  if (m === 'DELETE') return 'is-delete'
  return ''
}

function mismatchKindLabel(kind: ObservedHttpShapeMismatch['kind']): string {
  switch (kind) {
    case 'type_mismatch':
      return tr('Lệch kiểu')
    case 'missing_in_observed':
      return tr('Thiếu ở runtime')
    case 'extra_in_observed':
      return tr('Phát sinh ở runtime')
  }
}

function computeStatusCounts(report: ObservedHttpDiffReport | null): Record<ObservedHttpStatus, number> {
  if (!report) {
    return { matched: 0, static_unobserved: 0, observed_only: 0 }
  }
  const derived: Record<ObservedHttpStatus, number> = {
    matched: 0,
    static_unobserved: 0,
    observed_only: 0
  }
  for (const item of report.items) {
    derived[item.status] = (derived[item.status] ?? 0) + 1
  }
  return {
    matched: typeof report.counts?.matched === 'number' ? report.counts.matched : derived.matched,
    static_unobserved:
      typeof report.counts?.static_unobserved === 'number'
        ? report.counts.static_unobserved
        : derived.static_unobserved,
    observed_only:
      typeof report.counts?.observed_only === 'number' ? report.counts.observed_only : derived.observed_only
  }
}

function buildAskNexForObservedItem(
  item: ObservedHttpDiffItem,
  report: ObservedHttpDiffReport
): ViewAskContext {
  const mismatchLines = item.mismatches.map(
    (m) =>
      `${m.field_path} (${m.kind}: khai báo=${m.declared_type ?? 'không rõ'}, thực tế=${m.observed_type ?? 'không rõ'})`
  )
  const summary =
    mismatchLines.length > 0
      ? `Đối chiếu HTTP runtime (${report.format}, run_id=${report.run_id}) cho ${item.method} ${item.path_pattern}: phát hiện ${mismatchLines.length} sai lệch schema (${mismatchLines.join('; ')}). Trường nào trong response khác với DTO khai báo?`
      : `Đối chiếu HTTP runtime (${report.format}, run_id=${report.run_id}) cho ${item.method} ${item.path_pattern} (trạng thái=${item.status}, status_code=${item.status_code ?? '—'}, lượt=${item.observed_count}).`
  return {
    viewId: 'api',
    title: tr('Quan sát HTTP: {method} {path}', { method: item.method, path: item.path_pattern }),
    summary,
    filters: {
      subView: 'observed',
      run_id: report.run_id,
      status: item.status
    },
    ...(item.route_node_id ? { entityIds: [item.route_node_id] } : {})
  }
}

/**
 * Bảng đối chiếu HTTP runtime thực tế (HAR / Playwright Trace) với danh mục API tĩnh (M5 G043 E11).
 * - Lọc 3 nhóm: `matched`, `static_unobserved`, `observed_only`
 * - Hiển thị huy hiệu `Đã lược bỏ query/header/cookie`
 * - Từ chối fail-closed & hiển thị rõ lỗi trace (`unrecognized`, `truncated`, `zip_limit`, `protected_path`)
 * - Cho phép xóa riêng từng `run_id` mà không ảnh hưởng route tĩnh.
 */
function getObservedBridge(): ObservedApiBridge['apiRoutes'] {
  if (typeof window === 'undefined') return undefined
  return (window.nexgraph as unknown as ObservedApiBridge | undefined)?.apiRoutes
}

export function ObservedRoutesDiffPanel({
  projectId,
  currentRevision = null,
  report: controlledReport,
  runs: controlledRuns,
  loading: controlledLoading = false,
  error: controlledError = null,
  onLoadDiff,
  onPickTraceFile,
  onImportTrace,
  onDeleteRun,
  onListRuns,
  onSelectStaticRoute,
  onAskNex
}: ObservedRoutesDiffPanelProps) {
  const effectiveLoadDiff = useCallback(
    async (runId?: string): Promise<ObservedHttpDiffReport | null> => {
      if (onLoadDiff) return onLoadDiff(runId)
      const fn = getObservedBridge()?.observedDiff
      if (!fn) return null
      return fn(projectId, runId ? { runId } : undefined)
    },
    [onLoadDiff, projectId]
  )

  const initialBridge = getObservedBridge()
  const hasLoadDiff = Boolean(onLoadDiff || initialBridge?.observedDiff)
  const hasPickFile = Boolean(onPickTraceFile || initialBridge?.pickObservedTrace)
  const hasListRuns = Boolean(onListRuns || initialBridge?.listObservedRuns)

  const [localReport, setLocalReport] = useState<ObservedHttpDiffReport | null>(controlledReport ?? null)
  const [localRuns, setLocalRuns] = useState<ObservedTraceRunSummary[]>(controlledRuns ?? [])
  const [loadingDiff, setLoadingDiff] = useState(false)
  const [traceError, setTraceError] = useState<{ kind: TraceErrorKind; detail: Message } | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)

  const [statusFilter, setStatusFilter] = useState<StatusFilterValue>('ALL')
  const [methodFilter, setMethodFilter] = useState<string>('ALL')
  const [onlyMismatches, setOnlyMismatches] = useState(false)
  const [query, setQuery] = useState('')

  const [filePath, setFilePath] = useState('')
  const [format, setFormat] = useState<'' | 'har' | 'playwright_trace'>('')
  const [runIdInput, setRunIdInput] = useState('http-run-1')
  const [replaceRun, setReplaceRun] = useState(true)
  const [optInConfirmed, setOptInConfirmed] = useState(false)
  const [importing, setImporting] = useState(false)
  const [deletingRunId, setDeletingRunId] = useState<string | null>(null)

  useEffect(() => {
    if (controlledReport !== undefined) {
      setLocalReport(controlledReport)
    }
  }, [controlledReport])

  useEffect(() => {
    if (controlledRuns !== undefined) {
      setLocalRuns(controlledRuns)
    }
  }, [controlledRuns])

  const refreshRuns = useCallback(async () => {
    const loader = onListRuns ?? (() => {
      const fn = getObservedBridge()?.listObservedRuns
      return fn ? fn(projectId) : Promise.resolve([])
    })
    if (!onListRuns && !getObservedBridge()?.listObservedRuns) return
    try {
      const next = await loader()
      setLocalRuns(next)
    } catch (err: unknown) {
      setTraceError(classifyTraceError(err))
    }
  }, [onListRuns, projectId])

  const diffReqRef = useRef(0)

  useEffect(() => {
    void projectId
    diffReqRef.current += 1
    if (controlledReport === undefined) setLocalReport(null)
    if (controlledRuns === undefined) setLocalRuns([])
    setTraceError(null)
  }, [projectId, controlledReport, controlledRuns])

  const loadDiffForRun = useCallback(
    async (targetRunId?: string) => {
      if (!hasLoadDiff) return
      const reqId = ++diffReqRef.current
      setLoadingDiff(true)
      setTraceError(null)
      try {
        const res = await effectiveLoadDiff(targetRunId)
        if (diffReqRef.current !== reqId) return
        setLocalReport(res)
      } catch (err: unknown) {
        if (diffReqRef.current !== reqId) return
        setTraceError(classifyTraceError(err))
      } finally {
        if (diffReqRef.current === reqId) setLoadingDiff(false)
      }
    },
    [hasLoadDiff, effectiveLoadDiff]
  )

  useEffect(() => {
    if (controlledRuns === undefined && hasListRuns) {
      void refreshRuns()
    }
  }, [controlledRuns, hasListRuns, refreshRuns])

  useEffect(() => {
    if (controlledReport !== undefined) return
    if (hasLoadDiff) {
      void loadDiffForRun()
      return
    }
    setTraceError({
      kind: 'generic',
      detail: msg('Không khả dụng dịch vụ đối chiếu HTTP runtime (thiếu bridge observedDiff).')
    })
  }, [controlledReport, hasLoadDiff, loadDiffForRun])

  const activeReport = localReport
  const displayRuns = useMemo(() => {
    const map = new Map<string, ObservedTraceRunSummary>()
    for (const r of localRuns) {
      map.set(r.run_id, r)
    }
    if (activeReport && !map.has(activeReport.run_id)) {
      map.set(activeReport.run_id, {
        run_id: activeReport.run_id,
        format: activeReport.format,
        observation_count: activeReport.items.length,
        revision: activeReport.revision
      })
    }
    return [...map.values()]
  }, [localRuns, activeReport])

  const counts = useMemo(() => computeStatusCounts(activeReport), [activeReport])
  const totalCount = counts.matched + counts.static_unobserved + counts.observed_only
  const mismatchItemCount = useMemo(
    () => (activeReport?.items ?? []).filter((it) => it.mismatches.length > 0).length,
    [activeReport]
  )

  const availableMethods = useMemo(() => {
    const base = ['ALL']
    if (!activeReport) return base
    const seen = new Set<string>()
    for (const it of activeReport.items) {
      seen.add(it.method.toUpperCase())
    }
    return [...base, ...[...seen].sort()]
  }, [activeReport])

  const filteredItems = useMemo(() => {
    if (!activeReport) return []
    const needle = query.trim().toLowerCase()
    return activeReport.items.filter((item) => {
      if (statusFilter !== 'ALL' && item.status !== statusFilter) return false
      if (methodFilter !== 'ALL' && item.method.toUpperCase() !== methodFilter) return false
      if (onlyMismatches && item.mismatches.length === 0) return false
      if (!needle) return true
      const hay = [
        item.method,
        item.path_pattern,
        item.run_id,
        item.status_code != null ? String(item.status_code) : '',
        ...item.mismatches.map((m) => `${m.field_path} ${m.declared_type ?? ''} ${m.observed_type ?? ''} ${m.kind}`)
      ]
      return hay.some((s) => s.toLowerCase().includes(needle))
    })
  }, [activeReport, statusFilter, methodFilter, onlyMismatches, query])

  const itemKeys = useMemo(() => {
    const seen = new Map<string, number>()
    return filteredItems.map((item) => {
      const base = `${item.run_id}:${item.method}:${item.path_pattern}:${item.status_code ?? 'null'}:${item.status}`
      const n = (seen.get(base) ?? 0) + 1
      seen.set(base, n)
      return `${base}#${n}`
    })
  }, [filteredItems])

  const handlePickFile = async () => {
    const bridgePick = getObservedBridge()?.pickObservedTrace
    const picker = onPickTraceFile ?? (bridgePick ? () => bridgePick(projectId) : undefined)
    if (!picker) {
      setTraceError({
        kind: 'generic',
        detail: msg('Hộp thoại chọn tệp trace HTTP chưa được kết nối trong kênh IPC.')
      })
      return
    }
    setTraceError(null)
    setNotice(null)
    try {
      const picked = await picker()
      if (!picked) return
      setFilePath(picked.path)
      setOptInConfirmed(false)
      const lower = picked.path.toLowerCase()
      if (lower.endsWith('.har')) setFormat('har')
      else if (lower.endsWith('.zip')) setFormat('playwright_trace')
    } catch (err: unknown) {
      setTraceError(classifyTraceError(err))
    }
  }

  const handleImport = async () => {
    setNotice(null)
    if (!optInConfirmed) {
      setTraceError({
        kind: 'opt_in_required',
        detail: msg('Vui lòng đánh dấu xác nhận opt-in trước khi nạp tệp trace HTTP.')
      })
      return
    }
    const validated = validateTraceInputsFailClosed(filePath, runIdInput)
    if ('kind' in validated) {
      setTraceError({ kind: validated.kind, detail: validated.message })
      return
    }
    const bridgeImport = getObservedBridge()?.importObservedTrace
    const importer = onImportTrace ?? (bridgeImport ? (req: ObservedTraceImportPayload) => bridgeImport(projectId, req) : undefined)
    if (!importer) {
      setTraceError({
        kind: 'generic',
        detail: msg('Kênh nạp trace HTTP chưa được kết nối với Engine.')
      })
      return
    }
    const resolvedFormat: 'har' | 'playwright_trace' =
      format || (validated.filePath.toLowerCase().endsWith('.zip') ? 'playwright_trace' : 'har')

    setImporting(true)
    setTraceError(null)
    try {
      const imported = await importer({
        run_id: validated.runId,
        file_path: validated.filePath,
        format: resolvedFormat,
        opt_in: true,
        replace_run: replaceRun
      })
      setLocalReport(imported)
      setOptInConfirmed(false)
      setStatusFilter('ALL')
      setLocalRuns((prev) => {
        const rest = prev.filter((r) => r.run_id !== imported.run_id)
        return [
          {
            run_id: imported.run_id,
            format: imported.format,
            imported_at: Date.now(),
            observation_count: imported.items.length,
            revision: imported.revision
          },
          ...rest
        ]
      })
      setNotice(
        msg('Đã nạp {count} quan sát HTTP đã lọc cho run_id "{runId}".', {
          count: formatNumber(imported.items.length),
          runId: imported.run_id
        })
      )
    } catch (err: unknown) {
      setTraceError(classifyTraceError(err))
    } finally {
      setImporting(false)
    }
  }

  const handleDeleteRun = async (targetRunId: string) => {
    const bridgeDelete = getObservedBridge()?.deleteObservedRun
    const deleter = onDeleteRun ?? (bridgeDelete ? (id: string) => bridgeDelete(projectId, id) : undefined)
    if (!deleter) {
      setTraceError({
        kind: 'generic',
        detail: msg('Kênh xóa lần chạy HTTP chưa được kết nối với Engine.')
      })
      return
    }
    setDeletingRunId(targetRunId)
    setTraceError(null)
    setNotice(null)
    try {
      await deleter(targetRunId)
      const remaining = localRuns.filter((r) => r.run_id !== targetRunId)
      setLocalRuns(remaining)
      if (activeReport?.run_id === targetRunId) {
        if (hasLoadDiff && remaining.length > 0) {
          await loadDiffForRun(remaining[0].run_id)
        } else {
          setLocalReport(null)
        }
      }
      setNotice(
        msg('Đã xóa dữ liệu quan sát của run_id "{runId}". Danh mục route tĩnh được giữ nguyên.', {
          runId: targetRunId
        })
      )
    } catch (err: unknown) {
      setTraceError(classifyTraceError(err))
    } finally {
      setDeletingRunId(null)
    }
  }

  const effectiveErrorMessage =
    controlledError != null
      ? typeof controlledError === 'string'
        ? controlledError
        : msgText(controlledError)
      : null

  const revisionMismatch = Boolean(
    currentRevision &&
      activeReport?.revision &&
      currentRevision.trim() !== '' &&
      activeReport.revision.trim() !== '' &&
      currentRevision !== activeReport.revision
  )

  return (
    <div className="api-root" style={{ minWidth: 0 }}>
      {/* Khối nhập trace HTTP (Opt-in, chỉ đọc .har / .zip trong dự án) */}
      <section
        className="api-diag-card"
        aria-label={tr('Nạp trace HTTP runtime (Opt-in)')}
        style={{ minWidth: 0 }}
      >
        <header className="api-diag-title" style={{ flexWrap: 'wrap' }}>
          <div className="api-diag-item-main" style={{ minWidth: 0 }}>
            <span>{tr('Đối chiếu HTTP runtime thực tế (HAR / Playwright Trace)')}</span>
            <span className="api-chip is-db" data-testid="observed-sanitized-badge">
              {tr('Đã lược bỏ query/header/cookie')}
            </span>
          </div>
          <span className="api-muted">
            {tr('Chỉ đọc tệp người dùng chọn; không tự động thu mạng')}
          </span>
        </header>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            minWidth: 0
          }}
        >
          <input
            type="text"
            className="api-search"
            style={{ flex: '1 1 240px', maxWidth: '100%', minWidth: 0 }}
            aria-label={tr('Đường dẫn tệp trace HTTP')}
            placeholder={tr('Ví dụ: traces/e2e.har hoặc traces/playwright-trace.zip')}
            value={filePath}
            onChange={(e) => {
              setFilePath(e.target.value)
              setOptInConfirmed(false)
            }}
          />
          {hasPickFile && (
            <button type="button" className="api-seq-btn" onClick={() => void handlePickFile()}>
              {tr('Chọn tệp…')}
            </button>
          )}
          <select
            className="api-select"
            aria-label={tr('Định dạng trace HTTP')}
            value={format}
            onChange={(e) => setFormat(e.target.value as '' | 'har' | 'playwright_trace')}
          >
            <option value="">{tr('Tự động (.har / .zip)')}</option>
            <option value="har">HAR 1.2 (.har)</option>
            <option value="playwright_trace">Playwright Trace (.zip)</option>
          </select>
          <input
            type="text"
            className="api-select"
            style={{ width: 150, minWidth: 110 }}
            aria-label={tr('Mã lần chạy (run_id)')}
            placeholder="run_id"
            value={runIdInput}
            onChange={(e) => setRunIdInput(e.target.value)}
          />
        </div>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            minWidth: 0
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={optInConfirmed}
                onChange={(e) => setOptInConfirmed(e.target.checked)}
              />
              <span>{tr('Tôi xác nhận nạp tệp trace đã lược bỏ bí mật cho run_id này')}</span>
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={replaceRun}
                onChange={(e) => setReplaceRun(e.target.checked)}
              />
              <span>{tr('Ghi đè nếu trùng run_id')}</span>
            </label>
          </div>

          <button
            type="button"
            className="primary"
            disabled={importing || !optInConfirmed || !filePath.trim() || !runIdInput.trim()}
            onClick={() => void handleImport()}
          >
            {importing ? tr('Đang nạp & lọc…') : tr('Nạp trace HTTP')}
          </button>
        </div>

        {/* Quản lý & xóa theo run_id */}
        {displayRuns.length > 0 && (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 6,
              paddingTop: 8,
              borderTop: '1px solid var(--color-border)',
              minWidth: 0
            }}
            role="region"
            aria-label={tr('Danh sách run_id đã nạp')}
          >
            <span className="api-muted">{tr('Lần chạy đã nạp:')}</span>
            {displayRuns.map((run) => {
              const isSelected = activeReport?.run_id === run.run_id
              return (
                <div
                  key={run.run_id}
                  data-observed-run-id={run.run_id}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '2px 6px',
                    border: `1px solid ${isSelected ? 'var(--blue)' : 'var(--color-border)'}`,
                    borderRadius: 6,
                    background: isSelected ? 'var(--accent-soft)' : 'var(--panel)'
                  }}
                >
                  <button
                    type="button"
                    className="api-link-btn"
                    style={{ color: isSelected ? 'var(--blue)' : 'var(--color-text)', fontWeight: 600 }}
                    onClick={() => void loadDiffForRun(run.run_id)}
                  >
                    {run.run_id}
                  </button>
                  <span className="api-muted">
                    {run.format === 'playwright_trace' ? 'Playwright' : 'HAR'}
                  </span>
                  <button
                    type="button"
                    className="api-seq-btn"
                    style={{ height: 20, padding: '0 6px', fontSize: 11 }}
                    disabled={deletingRunId === run.run_id}
                    aria-label={tr('Xóa lần chạy {runId}', { runId: run.run_id })}
                    onClick={() => void handleDeleteRun(run.run_id)}
                  >
                    {deletingRunId === run.run_id ? tr('Đang xóa…') : tr('Xóa')}
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Thông báo lỗi fail-closed & trạng thái */}
      {(traceError || effectiveErrorMessage) && (
        <div
          role="alert"
          data-error-kind={traceError?.kind ?? 'generic'}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            padding: '9px 12px',
            border: '1px solid color-mix(in srgb, var(--color-error-red) 55%, var(--color-border))',
            borderLeft: '3px solid var(--color-error-red)',
            borderRadius: 6,
            background: 'var(--error-soft)',
            color: 'var(--color-error-red)',
            fontSize: 12,
            minWidth: 0
          }}
        >
          <strong>{traceError ? traceErrorHeadline(traceError.kind) : tr('Lỗi tải dữ liệu đối chiếu HTTP')}</strong>
          <span style={{ color: 'var(--color-text)', overflowWrap: 'anywhere' }}>
            {traceError ? msgText(traceError.detail) : effectiveErrorMessage}
          </span>
        </div>
      )}

      {notice && (
        <p className="api-note" role="status">
          {msgText(notice)}
        </p>
      )}

      {(controlledLoading || loadingDiff) && (
        <CanvasState kind="loading" message={tr('Đang đối chiếu request runtime với API tĩnh…')} />
      )}

      {!controlledLoading && !loadingDiff && !activeReport && !traceError && !effectiveErrorMessage && (
        <section className="api-diag-card" aria-label={tr('Trạng thái quan sát HTTP')}>
          <p className="api-muted" style={{ margin: 0 }}>
            {tr('Chưa có dữ liệu quan sát HTTP nào được nạp. Chọn tệp .har hoặc .zip (Playwright Trace) và xác nhận opt-in ở trên để đối chiếu với danh mục API tĩnh.')}
          </p>
        </section>
      )}

      {!controlledLoading && !loadingDiff && activeReport && (
        <section className="api-group" aria-label={tr('Kết quả đối chiếu HTTP tĩnh và runtime')} style={{ minWidth: 0 }}>
          <header className="api-group-head" style={{ flexWrap: 'wrap' }}>
            <div className="api-diag-item-main" style={{ minWidth: 0 }}>
              <h3 className="api-group-title">
                {tr('Đối chiếu HTTP · {runId}', { runId: activeReport.run_id })}
              </h3>
              <span className="api-chip">
                {activeReport.format === 'playwright_trace' ? 'Playwright Trace' : 'HAR 1.2'}
              </span>
              {activeReport.revision && (
                <span className="api-chip" title={activeReport.revision}>
                  rev: {activeReport.revision.slice(0, 10)}
                </span>
              )}
              {activeReport.sanitized_secrets_dropped && (
                <span className="api-chip is-db">
                  {tr('Đã lược bỏ query/header/cookie')}
                </span>
              )}
            </div>
            <span className="api-muted">
              {tr('{shown} / {total} endpoint', {
                shown: formatNumber(filteredItems.length),
                total: formatNumber(totalCount)
              })}
            </span>
          </header>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              padding: 12,
              minWidth: 0
            }}
          >
            {revisionMismatch && (
              <p className="api-note is-warn" role="status">
                {tr('Cảnh báo revision: trace thuộc {traceRev}, đồ thị hiện tại ở {curRev}.', {
                  traceRev: activeReport.revision?.slice(0, 10) ?? '—',
                  curRev: currentRevision?.slice(0, 10) ?? '—'
                })}
              </p>
            )}

            {/* Thanh lọc 3 nhóm + method + tìm kiếm */}
            <div className="api-toolbar" style={{ minWidth: 0 }}>
              <div
                className="api-method-pills"
                role="group"
                aria-label={tr('Lọc trạng thái đối chiếu HTTP')}
              >
                {STATUS_FILTER_ORDER.map((status) => {
                  const count = status === 'ALL' ? totalCount : counts[status]
                  return (
                    <button
                      key={status}
                      type="button"
                      className="api-pill-btn"
                      aria-pressed={statusFilter === status}
                      onClick={() => setStatusFilter(status)}
                    >
                      <span>{statusLabel(status)}</span>
                      <span>({formatNumber(count)})</span>
                    </button>
                  )
                })}
              </div>

              {availableMethods.length > 2 && (
                <select
                  className="api-select"
                  aria-label={tr('Lọc HTTP method quan sát')}
                  value={methodFilter}
                  onChange={(e) => setMethodFilter(e.target.value)}
                >
                  {availableMethods.map((m) => (
                    <option key={m} value={m}>
                      {m === 'ALL' ? tr('Tất cả method') : m}
                    </option>
                  ))}
                </select>
              )}

              <input
                type="search"
                className="api-search"
                aria-label={tr('Tìm path hoặc trường schema quan sát')}
                placeholder={tr('Tìm path mẫu, mã HTTP hoặc tên trường…')}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />

              {mismatchItemCount > 0 && (
                <button
                  type="button"
                  className="api-pill-btn"
                  aria-pressed={onlyMismatches}
                  onClick={() => setOnlyMismatches((v) => !v)}
                >
                  {tr('Chỉ hiện lệch schema ({n})', { n: formatNumber(mismatchItemCount) })}
                </button>
              )}
            </div>

            {(statusFilter === 'static_unobserved' || counts.static_unobserved > 0) && (
              <p className="api-note" role="status">
                {tr('Lưu ý: Endpoint "Chưa thấy ở runtime" không phải là mã chết — chỉ có nghĩa mẫu trace hiện tại chưa đi qua nhánh này.')}
              </p>
            )}

            {filteredItems.length === 0 ? (
              <p className="api-note">
                {tr('Không có endpoint quan sát nào khớp bộ lọc hiện tại.')}
              </p>
            ) : (
              <div
                className="api-table-wrap ord-table-wrap"
                style={{ minWidth: 0, maxWidth: '100%', overflowX: 'auto' }}
              >
                <table
                  className="api-table"
                  style={{ width: '100%', minWidth: 0 }}
                  aria-label={tr('Bảng đối chiếu route tĩnh và HTTP runtime')}
                >
                  <thead>
                    <tr>
                      <th style={{ padding: '6px 7px', whiteSpace: 'nowrap' }}>Method</th>
                      <th style={{ padding: '6px 7px', whiteSpace: 'nowrap' }}>{tr('Path mẫu')}</th>
                      <th style={{ padding: '6px 7px', whiteSpace: 'nowrap' }}>{tr('Trạng thái')}</th>
                      <th style={{ padding: '6px 6px', whiteSpace: 'nowrap' }}>Status</th>
                      <th style={{ padding: '6px 6px', whiteSpace: 'nowrap' }}>{tr('Số lượt')}</th>
                      <th style={{ padding: '6px 7px', whiteSpace: 'nowrap' }}>{tr('Sai lệch schema')}</th>
                      <th style={{ padding: '6px 8px', width: '1%', whiteSpace: 'nowrap' }}>{tr('Thao tác')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredItems.map((item, idx) => {
                      const rowKey = itemKeys[idx]
                      return (
                        <tr key={rowKey} data-observed-status={item.status}>
                          <td style={{ padding: '6px 7px', whiteSpace: 'nowrap' }}>
                            <span
                              className={`api-method ${methodBadgeClass(item.method)}`}
                              style={{ minWidth: 44, padding: '0 5px' }}
                            >
                              {item.method}
                            </span>
                          </td>
                          <td className="api-col-path" style={{ padding: '6px 7px', minWidth: 100 }}>
                            <span className="api-path" title={item.path_pattern}>
                              {breakablePath(item.path_pattern)}
                            </span>
                          </td>
                          <td style={{ padding: '6px 7px' }}>
                            <span
                              className={statusChipClass(item.status)}
                              style={{ whiteSpace: 'normal', textAlign: 'center', lineHeight: 1.25 }}
                            >
                              {statusLabel(item.status)}
                            </span>
                          </td>
                          <td style={{ padding: '6px 6px', whiteSpace: 'nowrap' }}>
                            <span className="api-chip">
                              {item.status_code != null ? item.status_code : '—'}
                            </span>
                          </td>
                          <td style={{ padding: '6px 6px', whiteSpace: 'nowrap' }}>
                            {formatNumber(item.observed_count)}
                          </td>
                          <td className="api-col-dto" style={{ padding: '6px 7px', minWidth: 90 }}>
                            {item.mismatches.length === 0 ? (
                              <span className="api-muted">—</span>
                            ) : (
                              <div className="api-chips">
                                {item.mismatches.map((mm) => (
                                  <span
                                    key={`${rowKey}:${mm.field_path}:${mm.kind}`}
                                    className="api-chip is-orphan"
                                    style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}
                                    title={`${mm.field_path}: ${mm.declared_type ?? '—'} → ${mm.observed_type ?? '—'}`}
                                  >
                                    <strong>{mm.field_path}</strong>
                                    <span> · {mismatchKindLabel(mm.kind)}</span>
                                    {(mm.declared_type || mm.observed_type) && (
                                      <span>
                                        : {mm.declared_type ?? '?'} → {mm.observed_type ?? '?'}
                                      </span>
                                    )}
                                  </span>
                                ))}
                              </div>
                            )}
                          </td>
                          <td style={{ padding: '6px 8px', width: '1%', whiteSpace: 'nowrap' }}>
                            <div
                              className="api-row-actions"
                              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}
                            >
                              {item.route_node_id && onSelectStaticRoute && (
                                <button
                                  type="button"
                                  className="api-seq-btn"
                                  style={{ flexShrink: 0, padding: '0 6px' }}
                                  onClick={() => onSelectStaticRoute(item.route_node_id as string, item)}
                                >
                                  <span>{tr('Mở DTO')}</span>
                                </button>
                              )}
                              {onAskNex && (
                                <button
                                  type="button"
                                  className="api-seq-btn"
                                  style={{ flexShrink: 0 }}
                                  title={tr('Hỏi Nex')}
                                  aria-label={tr('Hỏi Nex về {method} {path}', {
                                    method: item.method,
                                    path: item.path_pattern
                                  })}
                                  onClick={() => onAskNex(buildAskNexForObservedItem(item, activeReport))}
                                >
                                  <span style={{ display: 'inline-flex', flexShrink: 0 }}>
                                    <Icon name="chat" size={12} />
                                  </span>
                                  <span className="api-seq-label">{tr('Hỏi Nex')}</span>
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  )
}
