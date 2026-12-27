import type {
  RuntimeAdapterCapability,
  RuntimeDiffStatus,
  RuntimeSignalType,
  RuntimeStaticDiffItem,
  RuntimeStaticDiffResult,
  RuntimeTraceDeleteResult,
  RuntimeTraceFormat,
  RuntimeTraceImportPreview,
  RuntimeTraceImportRequest,
  RuntimeTraceImportResult,
  RuntimeTraceRun
} from '@nexgraph/contracts/m3-analysis'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { type Message, msg, msgText } from '../../shared/lib/messages'

export interface RuntimeTracePreviewView extends RuntimeTraceImportPreview {
  redacted_secret_count?: number
  commit_mismatch?: boolean
  current_head_sha?: string | null
}

export interface RuntimeTracePanelApi {
  pickFile?: (projectId: string) => Promise<{ path: string; sizeBytes: number } | null>
  preview?: (
    projectId: string,
    opts: { filePath: string; format?: RuntimeTraceFormat; headCommitSha?: string | null; runId?: string }
  ) => Promise<RuntimeTracePreviewView>
  importTrace?: (projectId: string, req: RuntimeTraceImportRequest) => Promise<RuntimeTraceImportResult>
  listRuns?: (projectId: string) => Promise<RuntimeTraceRun[]>
  deleteRun?: (projectId: string, runId: string) => Promise<RuntimeTraceDeleteResult>
  runtimeDiff?: (
    projectId: string,
    opts?: { runIds?: string[]; status?: RuntimeDiffStatus; flowId?: number }
  ) => Promise<RuntimeStaticDiffResult>
}

const TRACE_FORMAT_OPTIONS: ReadonlyArray<{ value: '' | RuntimeTraceFormat; label: string }> = [
  { value: '', label: 'Tự động nhận diện' },
  { value: 'nexgraph_json', label: 'NexGraph Trace JSON' },
  { value: 'coverage_py', label: 'coverage.py JSON' },
  { value: 'istanbul', label: 'Istanbul / NYC JSON' },
  { value: 'v8', label: 'V8 Coverage JSON' },
  { value: 'cpu_profile', label: 'CPU Profile (.cpuprofile)' },
  { value: 'pprof', label: 'pprof' },
  { value: 'har', label: 'HTTP Archive (HAR)' },
  { value: 'otlp', label: 'OpenTelemetry (OTLP)' }
]

const DIFF_STATUS_FILTER_ORDER: ReadonlyArray<'all' | RuntimeDiffStatus> = [
  'all',
  'matched',
  'runtime_only',
  'static_unobserved',
  'stale_revision',
  'coverage_only'
]

function diffStatusLabel(status: 'all' | RuntimeDiffStatus): string {
  switch (status) {
    case 'all':
      return tr('Tất cả')
    case 'matched':
      return tr('Đã xác nhận khớp')
    case 'runtime_only':
      return tr('Chỉ thấy lúc chạy')
    case 'static_unobserved':
      return tr('Tĩnh chưa quan sát')
    case 'stale_revision':
      return tr('Trace đã cũ')
    case 'coverage_only':
      return tr('Chỉ phủ dòng')
  }
}

function signalTypeLabel(signal: RuntimeSignalType | null | undefined): string {
  switch (signal) {
    case 'call_count':
      return tr('Số lượt gọi')
    case 'line_coverage':
      return tr('Phủ dòng')
    case 'cpu_sample':
      return tr('Mẫu CPU')
    case 'http_request':
      return tr('Yêu cầu HTTP')
    case 'span':
      return tr('Span truy vết')
    default:
      return tr('Không xác định')
  }
}

function adapterErrorLabel(errorKind: RuntimeAdapterCapability['error_kind']): string {
  if (errorKind === 'unrecognized') return tr('Không nhận dạng được (unrecognized)')
  if (errorKind === 'truncated') return tr('Bị cắt cụt (truncated)')
  return tr('Bình thường')
}

function resolveRuntimeTraceApi(override?: RuntimeTracePanelApi): RuntimeTracePanelApi {
  if (override) return override
  const win = (window as unknown as {
    nexgraph?: {
      debug?: Record<string, unknown>
      graph?: Record<string, unknown>
    }
  }).nexgraph
  const dbg = win?.debug ?? {}
  const gr = win?.graph ?? {}
  const pickFn = (...candidates: unknown[]) =>
    candidates.find((fn) => typeof fn === 'function')
  return {
    pickFile: pickFn(dbg.runtimeTracePick, dbg.pickRuntimeTraceFile) as RuntimeTracePanelApi['pickFile'],
    preview: pickFn(dbg.runtimeTracePreview, dbg.previewRuntimeTrace) as RuntimeTracePanelApi['preview'],
    importTrace: pickFn(dbg.runtimeTraceImport, dbg.importRuntimeTrace) as RuntimeTracePanelApi['importTrace'],
    listRuns: pickFn(dbg.runtimeTraceRuns, dbg.listRuntimeTraceRuns) as RuntimeTracePanelApi['listRuns'],
    deleteRun: pickFn(dbg.runtimeTraceDelete, dbg.deleteRuntimeTraceRun) as RuntimeTracePanelApi['deleteRun'],
    runtimeDiff: pickFn(dbg.runtimeDiff, gr.runtimeDiff) as RuntimeTracePanelApi['runtimeDiff']
  }
}

function formatObservedDisplay(item: RuntimeStaticDiffItem): string {
  if (item.status === 'coverage_only' || item.signal_type === 'line_coverage') {
    const base = item.observed_value != null ? `${item.observed_value} ${item.unit ?? 'lines'}` : (item.unit ?? 'lines')
    return tr('{value} (chưa rõ số lượt gọi)', { value: base })
  }
  if (item.signal_type === 'cpu_sample') {
    const base = item.observed_value != null ? `${item.observed_value} ${item.unit ?? 'samples'}` : (item.unit ?? 'samples')
    return tr('{value} (mẫu CPU, không phải lượt gọi)', { value: base })
  }
  if (item.observed_value == null) return '—'
  return item.unit ? `${item.observed_value} ${item.unit}` : String(item.observed_value)
}

export interface RuntimeStaticDiffSectionProps {
  diff: RuntimeStaticDiffResult | null
  loading?: boolean
  error?: Message | null
  onRefresh?: () => void
  onOpenFile?: (file: string, line: number) => void
}

const RT_DIFF_CSS = `
.rt-diff-section {
  container-type: inline-size;
  container-name: rt-diff;
  min-width: 0;
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
}
.rt-diff-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
  margin-bottom: 6px;
  min-width: 0;
}
.rt-diff-head-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.rt-diff-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 8px;
  min-width: 0;
}
.rt-diff-filters .btn-action {
  max-width: 100%;
  white-space: normal;
  text-align: left;
  line-height: 1.3;
}
.rt-diff-table-wrap {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow-x: auto;
  margin-bottom: 10px;
}
.rt-diff-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.rt-diff-table thead tr {
  text-align: left;
  border-bottom: 1px solid var(--color-border);
}
.rt-diff-table th,
.rt-diff-table td {
  padding: 4px 6px;
  vertical-align: top;
}
.rt-diff-table tbody tr {
  border-bottom: 1px solid var(--color-border);
}
.rt-diff-status-cell {
  white-space: nowrap;
}
.rt-status-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--panel-raised, var(--panel));
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.35;
  max-width: 100%;
}
.rt-diff-link-btn {
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
  text-align: left;
}
@container rt-diff (max-width: 480px) {
  .rt-diff-table-wrap {
    overflow-x: hidden;
  }
  .rt-diff-table,
  .rt-diff-table tbody,
  .rt-diff-table tr,
  .rt-diff-table td {
    display: block;
    width: 100%;
    max-width: 100%;
    box-sizing: border-box;
  }
  .rt-diff-table thead {
    display: none;
  }
  .rt-diff-table tbody tr {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 7px 8px;
    margin-bottom: 6px;
    border: 1px solid var(--color-border);
    border-radius: 7px;
    background: var(--panel);
  }
  .rt-diff-table tbody td {
    padding: 0;
    border: 0;
    min-width: 0;
    white-space: normal;
    overflow-wrap: anywhere;
    word-break: break-word;
    font-size: 11.5px;
    line-height: 1.35;
  }
  .rt-diff-table tbody td[data-label]::before {
    content: attr(data-label) ': ';
    color: var(--color-muted);
    font-size: 10.5px;
    font-weight: 600;
  }
}
`

export function RuntimeStaticDiffSection({
  diff,
  loading = false,
  error = null,
  onRefresh,
  onOpenFile
}: RuntimeStaticDiffSectionProps) {
  const [statusFilter, setStatusFilter] = useState<'all' | RuntimeDiffStatus>('all')

  const filteredItems = useMemo(() => {
    const items = diff?.items ?? []
    if (statusFilter === 'all') return items
    return items.filter((item) => item.status === statusFilter)
  }, [diff, statusFilter])

  const totalCount = diff
    ? Object.values(diff.counts).reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0)
    : 0

  const itemKeys = useMemo(() => {
    const seen = new Map<string, number>()
    return filteredItems.map((item) => {
      const base = `${item.status}:${item.source_node_id ?? 'none'}:${item.target_node_id ?? 'none'}:${item.file ?? 'nofile'}:${item.line ?? 0}`
      const n = (seen.get(base) ?? 0) + 1
      seen.set(base, n)
      return `${base}#${n}`
    })
  }, [filteredItems])

  return (
    <section aria-label={tr('So sánh dự đoán tĩnh và vết chạy thực tế')} className="rt-diff-section">
      <style>{RT_DIFF_CSS}</style>
      <div className="rt-diff-head">
        <strong>{tr('So sánh tĩnh vs vết chạy thực tế')}</strong>
        <div className="rt-diff-head-meta">
          {diff?.graph_revision && (
            <span className="muted small" title={diff.graph_revision}>
              {tr('Revision: {rev}', { rev: diff.graph_revision.slice(0, 10) })}
            </span>
          )}
          {onRefresh && (
            <button type="button" className="btn-action" disabled={loading} onClick={onRefresh}>
              {loading ? tr('Đang đối chiếu…') : tr('Đối chiếu lại')}
            </button>
          )}
        </div>
      </div>

      {error && (
        <p role="alert" className="dbg-error" style={{ margin: '4px 0' }}>
          {msgText(error)}
        </p>
      )}

      {!diff && !loading && !error && (
        <p className="muted small" style={{ margin: '4px 0' }}>
          {tr('Chưa có dữ liệu so sánh tĩnh và vết chạy.')}
        </p>
      )}

      {diff && (
        <>
          <div role="group" aria-label={tr('Lọc trạng thái so sánh vết chạy')} className="rt-diff-filters">
            {DIFF_STATUS_FILTER_ORDER.map((status) => {
              const count = status === 'all' ? totalCount : (diff.counts[status] ?? 0)
              return (
                <button
                  key={status}
                  type="button"
                  className={`btn-action${statusFilter === status ? ' current' : ''}`}
                  aria-pressed={statusFilter === status}
                  onClick={() => setStatusFilter(status)}
                >
                  {diffStatusLabel(status)} ({count})
                </button>
              )
            })}
          </div>

          {filteredItems.length === 0 ? (
            <p className="muted small" style={{ margin: '4px 0 8px' }}>
              {tr('Không có mục nào khớp bộ lọc hiện tại.')}
            </p>
          ) : (
            <div className="rt-diff-table-wrap">
              <table aria-label={tr('Bảng diff dự đoán tĩnh và vết chạy thực tế')} className="rt-diff-table">
                <thead>
                  <tr>
                    <th>{tr('Trạng thái')}</th>
                    <th>{tr('Liên kết / Vị trí')}</th>
                    <th>{tr('Tín hiệu & Đơn vị')}</th>
                    <th>{tr('Lần chạy')}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredItems.map((item, idx) => (
                    <tr key={itemKeys[idx]} data-diff-status={item.status}>
                      <td className="rt-diff-status-cell">
                        <span className="rt-status-badge">{diffStatusLabel(item.status)}</span>
                        {item.stale_reason && (
                          <div className="muted small">{item.stale_reason}</div>
                        )}
                      </td>
                      <td data-label={tr('Liên kết / Vị trí')}>
                        <div>
                          {item.source_node_id || item.target_node_id
                            ? `${item.source_node_id ?? '?'} → ${item.target_node_id ?? '?'}`
                            : tr('(Vị trí dòng)')}
                        </div>
                        {item.file && (() => {
                          const itemFile = item.file
                          return onOpenFile ? (
                            <button
                              type="button"
                              className="btn-link small rt-diff-link-btn"
                              onClick={() => onOpenFile(itemFile, item.line ?? 1)}
                            >
                              {itemFile}{item.line != null ? `:${item.line}` : ''}
                            </button>
                          ) : (
                            <span className="muted small">
                              {itemFile}{item.line != null ? `:${item.line}` : ''}
                            </span>
                          )
                        })()}
                      </td>
                      <td data-label={tr('Tín hiệu & Đơn vị')}>
                        <div>{signalTypeLabel(item.signal_type)}</div>
                        <div className="muted small">{formatObservedDisplay(item)}</div>
                      </td>
                      <td data-label={tr('Lần chạy')}>
                        {item.run_ids.length > 0 ? item.run_ids.join(', ') : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {diff.adapters.length > 0 && (
            <div className="rt-diff-table-wrap">
              <h4 style={{ margin: '6px 0 4px', fontSize: 12 }}>{tr('Bảng trạng thái Adapter')}</h4>
              <table aria-label={tr('Bảng trạng thái Adapter vết chạy')} className="rt-diff-table">
                <thead>
                  <tr>
                    <th>{tr('Định dạng')}</th>
                    <th>{tr('Hỗ trợ')}</th>
                    <th>{tr('Tín hiệu')}</th>
                    <th>{tr('Call stack')}</th>
                    <th>{tr('Đơn vị')}</th>
                    <th>{tr('Phân loại lỗi')}</th>
                  </tr>
                </thead>
                <tbody>
                  {diff.adapters.map((adapter) => (
                    <tr key={adapter.format} data-adapter-format={adapter.format} data-error-kind={adapter.error_kind ?? 'ok'}>
                      <td data-label={tr('Định dạng')}>
                        <code>{adapter.format}</code>
                        {adapter.note && <div className="muted small">{adapter.note}</div>}
                      </td>
                      <td data-label={tr('Hỗ trợ')}>
                        {adapter.supported ? tr('Có hỗ trợ') : tr('Chưa hỗ trợ')}
                      </td>
                      <td data-label={tr('Tín hiệu')}>{signalTypeLabel(adapter.signal_type)}</td>
                      <td data-label={tr('Call stack')}>{adapter.has_call_stack ? tr('Có') : tr('Không')}</td>
                      <td data-label={tr('Đơn vị')}>{adapter.unit ?? '—'}</td>
                      <td data-label={tr('Phân loại lỗi')}>{adapterErrorLabel(adapter.error_kind)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  )
}

export interface RuntimeTraceImportPanelProps {
  projectId: string
  currentCommitSha?: string | null
  api?: RuntimeTracePanelApi
  onOpenFile?: (file: string, line: number) => void
  onRunsChanged?: (runs: RuntimeTraceRun[]) => void
}

export function RuntimeTraceImportPanel({
  projectId,
  currentCommitSha = null,
  api: apiOverride,
  onOpenFile,
  onRunsChanged
}: RuntimeTraceImportPanelProps) {
  const api = useMemo(() => resolveRuntimeTraceApi(apiOverride), [apiOverride])
  const [filePath, setFilePath] = useState('')
  const [format, setFormat] = useState<'' | RuntimeTraceFormat>('')
  const [runId, setRunId] = useState('run-1')
  const [replaceRun, setReplaceRun] = useState(true)
  const [preview, setPreview] = useState<RuntimeTracePreviewView | null>(null)
  const [optInConfirmed, setOptInConfirmed] = useState(false)
  const [importResult, setImportResult] = useState<RuntimeTraceImportResult | null>(null)
  const [runs, setRuns] = useState<RuntimeTraceRun[]>([])
  const [diff, setDiff] = useState<RuntimeStaticDiffResult | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [importing, setImporting] = useState(false)
  const [loadingRuns, setLoadingRuns] = useState(false)
  const [loadingDiff, setLoadingDiff] = useState(false)
  const [deletingRunId, setDeletingRunId] = useState<string | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [diffError, setDiffError] = useState<Message | null>(null)

  const refreshRuns = useCallback(async () => {
    if (!api.listRuns) return
    setLoadingRuns(true)
    setError(null)
    try {
      const list = await api.listRuns(projectId)
      setRuns(list)
      onRunsChanged?.(list)
    } catch (e) {
      setError(errorMsg(e))
    } finally {
      setLoadingRuns(false)
    }
  }, [api, projectId, onRunsChanged])

  const refreshDiff = useCallback(async () => {
    if (!api.runtimeDiff) return
    setLoadingDiff(true)
    setDiffError(null)
    try {
      const res = await api.runtimeDiff(projectId)
      setDiff(res)
    } catch (e) {
      setDiffError(errorMsg(e))
    } finally {
      setLoadingDiff(false)
    }
  }, [api, projectId])

  useEffect(() => {
    void refreshRuns()
  }, [refreshRuns])

  const handlePickFile = async () => {
    if (!api.pickFile) {
      setError(msg('Hộp thoại chọn tệp vết chạy chưa sẵn sàng.'))
      return
    }
    setError(null)
    try {
      const picked = await api.pickFile(projectId)
      if (!picked) return
      setFilePath(picked.path)
      setPreview(null)
      setOptInConfirmed(false)
      setImportResult(null)
    } catch (e) {
      setError(errorMsg(e))
    }
  }

  const handlePreview = async () => {
    const trimmedPath = filePath.trim()
    if (!trimmedPath) {
      setError(msg('Vui lòng chọn hoặc nhập đường dẫn tệp vết chạy trong dự án.'))
      return
    }
    if (!api.preview) {
      setError(msg('Chức năng xem trước vết chạy chưa sẵn sàng.'))
      return
    }
    setPreviewing(true)
    setError(null)
    setPreview(null)
    setOptInConfirmed(false)
    setImportResult(null)
    try {
      const res = await api.preview(projectId, {
        filePath: trimmedPath,
        ...(format ? { format } : {}),
        headCommitSha: currentCommitSha,
        runId: runId.trim() || undefined
      })
      setPreview(res)
      if (!format) setFormat(res.format)
    } catch (e) {
      setError(errorMsg(e))
    } finally {
      setPreviewing(false)
    }
  }

  const handleConfirmImport = async () => {
    const trimmedRunId = runId.trim()
    const trimmedPath = filePath.trim()
    if (!preview || !optInConfirmed || !trimmedRunId || !trimmedPath) return
    if (!api.importTrace) {
      setError(msg('Chức năng nạp vết chạy chưa sẵn sàng.'))
      return
    }
    setImporting(true)
    setError(null)
    try {
      const res = await api.importTrace(projectId, {
        run_id: trimmedRunId,
        file_path: trimmedPath,
        opt_in: true,
        ...(format ? { format } : {}),
        replace_run: replaceRun
      })
      setImportResult(res)
      setOptInConfirmed(false)
      await refreshRuns()
      if (api.runtimeDiff) {
        await refreshDiff()
      }
    } catch (e) {
      setError(errorMsg(e))
    } finally {
      setImporting(false)
    }
  }

  const handleDeleteRun = async (targetRunId: string) => {
    if (!api.deleteRun) {
      setError(msg('Chức năng xóa vết chạy chưa sẵn sàng.'))
      return
    }
    setDeletingRunId(targetRunId)
    setError(null)
    try {
      await api.deleteRun(projectId, targetRunId)
      setRuns((prev) => {
        const next = prev.filter((item) => item.run_id !== targetRunId)
        onRunsChanged?.(next)
        return next
      })
      if (api.runtimeDiff) {
        await refreshDiff()
      }
    } catch (e) {
      setError(errorMsg(e))
    } finally {
      setDeletingRunId(null)
    }
  }

  const commitMismatch = Boolean(
    preview && (
      preview.commit_mismatch ||
      (preview.commit_sha && currentCommitSha && preview.commit_sha !== currentCommitSha)
    )
  )
  const redactedCount = preview
    ? Math.max(
        preview.redacted_secret_count ?? 0,
        preview.skipped_items.filter((item) => item.reason === 'secret_redacted').length
      )
    : 0

  const skippedKeys = useMemo(() => {
    const counts = new Map<string, number>()
    return (preview?.skipped_items ?? []).map((item) => {
      const base = `${item.reason}:${item.detail ?? ''}`
      const n = (counts.get(base) ?? 0) + 1
      counts.set(base, n)
      return `${base}#${n}`
    })
  }, [preview])

  const sampleKeys = useMemo(() => {
    const counts = new Map<string, number>()
    return (preview?.sample_observations ?? []).map((obs) => {
      const base = `${obs.run_id}:${obs.file ?? ''}:${obs.line ?? 0}:${obs.source_node_id ?? ''}:${obs.target_node_id ?? ''}:${obs.signal_type}`
      const n = (counts.get(base) ?? 0) + 1
      counts.set(base, n)
      return `${base}#${n}`
    })
  }, [preview])

  return (
    <div className="runtime-trace-panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <header>
        <h3 style={{ margin: '0 0 4px', fontSize: 13 }}>{tr('Nạp vết chạy (Opt-in)')}</h3>
        <p className="muted small" style={{ margin: 0 }}>
          {tr('Chỉ đọc tệp trong dự án khi bạn chọn tệp, xem trước và bấm xác nhận theo từng run_id. Không tự động nạp khi quét hay làm mới.')}
        </p>
      </header>

      {error && (
        <p role="alert" className="dbg-error" style={{ margin: 0 }}>
          {msgText(error)}
        </p>
      )}

      {/* Bước 1: Chọn tệp & định danh run */}
      <section aria-label={tr('Bước 1: Chọn tệp vết chạy')} style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 8, border: '1px solid var(--color-border)', borderRadius: 6 }}>
        <strong style={{ fontSize: 12 }}>{tr('Bước 1 · Chọn tệp và mã lần chạy (run_id)')}</strong>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            aria-label={tr('Đường dẫn tệp vết chạy')}
            placeholder={tr('Ví dụ: coverage.json hoặc trace.json')}
            value={filePath}
            onChange={(e) => {
              setFilePath(e.target.value)
              setPreview(null)
              setOptInConfirmed(false)
            }}
            style={{ flex: '1 1 200px', minWidth: 160 }}
          />
          {api.pickFile && (
            <button type="button" className="btn-action" onClick={() => void handlePickFile()}>
              {tr('Chọn tệp…')}
            </button>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
            <span>{tr('Định dạng')}</span>
            <select
              aria-label={tr('Định dạng vết chạy')}
              value={format}
              onChange={(e) => {
                setFormat(e.target.value as '' | RuntimeTraceFormat)
                setPreview(null)
                setOptInConfirmed(false)
              }}
            >
              {TRACE_FORMAT_OPTIONS.map((opt) => (
                <option key={opt.value || 'auto'} value={opt.value}>
                  {tr(opt.label)}
                </option>
              ))}
            </select>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
            <span>{tr('run_id')}</span>
            <input
              aria-label={tr('Mã lần chạy (run_id)')}
              value={runId}
              onChange={(e) => setRunId(e.target.value)}
              style={{ width: 120 }}
            />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={replaceRun}
              onChange={(e) => setReplaceRun(e.target.checked)}
            />
            <span>{tr('Ghi đè nếu trùng run_id')}</span>
          </label>
          <button
            type="button"
            className="btn-action"
            disabled={previewing || !filePath.trim()}
            onClick={() => void handlePreview()}
          >
            {previewing ? tr('Đang xem trước…') : tr('Xem trước')}
          </button>
        </div>
      </section>

      {/* Bước 2: Xem trước số quan sát / cảnh báo lệch commit_sha / che bí mật */}
      {preview && (
        <section aria-label={tr('Bước 2: Xem trước vết chạy')} style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 8, border: '1px solid var(--color-border)', borderRadius: 6 }}>
          <strong style={{ fontSize: 12 }}>{tr('Bước 2 · Xem trước dữ liệu trước khi nạp')}</strong>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, fontSize: 12 }}>
            <span>{tr('Định dạng: {fmt}', { fmt: preview.format })}</span>
            <span>{tr('Tín hiệu: {sig}', { sig: signalTypeLabel(preview.signal_type) })}</span>
            <span>{tr('Số quan sát: {count}', { count: preview.observation_count })}</span>
            <span>{tr('Nút khớp: {count}', { count: preview.matched_nodes })}</span>
            <span title={preview.source_fingerprint}>
              {tr('Fingerprint: {sha}', { sha: preview.source_fingerprint.slice(0, 12) })}
            </span>
          </div>

          {commitMismatch && (
            <div role="alert" style={{ padding: '6px 8px', borderRadius: 4, border: '1px solid var(--warning, #d97706)', fontSize: 12 }}>
              {tr('Cảnh báo lệch commit_sha: vết chạy ở {traceSha}, đồ thị hiện tại ở {headSha}.', {
                traceSha: preview.commit_sha ?? '—',
                headSha: currentCommitSha ?? preview.current_head_sha ?? '—'
              })}
            </div>
          )}

          {!preview.commit_sha && (
            <div role="status" className="muted small">
              {tr('Vết chạy không có commit_sha để đối chiếu phiên bản đồ thị.')}
            </div>
          )}

          {redactedCount > 0 && (
            <div role="status" style={{ padding: '6px 8px', borderRadius: 4, border: '1px solid var(--color-border)', fontSize: 12 }}>
              {tr('Đã che {count} trường bí mật (token, secret, password, api_key…) trước khi xem trước và lưu.', {
                count: redactedCount
              })}
            </div>
          )}

          {(preview.signal_type === 'line_coverage' || preview.signal_type === 'cpu_sample') && (
            <div role="status" className="muted small">
              {tr('Lưu ý: dữ liệu phủ dòng hoặc mẫu CPU không được suy diễn thành số lần gọi hàm.')}
            </div>
          )}

          {preview.skipped_items.length > 0 && (
            <div>
              <div className="small" style={{ fontWeight: 600 }}>{tr('Mục bị bỏ qua / che ({count})', { count: preview.skipped_items.length })}</div>
              <ul style={{ margin: '4px 0 0', paddingLeft: 16, fontSize: 12 }}>
                {preview.skipped_items.map((item, idx) => (
                  <li key={skippedKeys[idx]}>
                    <code>{item.reason}</code>{item.detail ? `: ${item.detail}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {preview.sample_observations.length > 0 && (
            <div>
              <div className="small" style={{ fontWeight: 600 }}>{tr('Mẫu quan sát ({count})', { count: preview.sample_observations.length })}</div>
              <ul style={{ margin: '4px 0 0', paddingLeft: 16, fontSize: 12 }}>
                {preview.sample_observations.map((obs, idx) => (
                  <li key={sampleKeys[idx]}>
                    {obs.source_node_id || obs.target_node_id
                      ? `${obs.source_node_id ?? '?'} → ${obs.target_node_id ?? '?'}`
                      : (obs.file ?? tr('(không rõ tệp)'))}
                    {obs.line != null ? `:${obs.line}` : ''} · {obs.count} {obs.unit} ({signalTypeLabel(obs.signal_type)})
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Bước 3: Bấm xác nhận opt-in nạp theo run_id */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 6, borderTop: '1px solid var(--color-border)' }}>
            <strong style={{ fontSize: 12 }}>{tr('Bước 3 · Xác nhận nạp (Opt-in)')}</strong>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={optInConfirmed}
                onChange={(e) => setOptInConfirmed(e.target.checked)}
              />
              <span>{tr('Tôi xác nhận nạp tệp vết chạy này vào đồ thị theo mã run_id')}</span>
            </label>
            <div>
              <button
                type="button"
                className="primary"
                disabled={importing || !optInConfirmed || !runId.trim()}
                onClick={() => void handleConfirmImport()}
              >
                {importing ? tr('Đang nạp…') : tr('Xác nhận nạp theo run_id')}
              </button>
            </div>
          </div>
        </section>
      )}

      {importResult && (
        <div role="status" style={{ padding: '6px 8px', borderRadius: 4, border: '1px solid var(--color-border)', fontSize: 12 }}>
          {tr('Đã nạp run {runId}: {obs} quan sát, +{edges} cạnh mới, bỏ qua {skipped}.', {
            runId: importResult.run.run_id,
            obs: importResult.observations_recorded,
            edges: importResult.edges_added,
            skipped: importResult.skipped_count
          })}
        </div>
      )}

      {/* Quản lý danh sách run & xóa riêng từng run_id */}
      <section aria-label={tr('Danh sách lần chạy đã nạp')} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <strong style={{ fontSize: 12 }}>{tr('Danh sách run đã nạp ({count})', { count: runs.length })}</strong>
          <div style={{ display: 'flex', gap: 6 }}>
            {api.runtimeDiff && (
              <button type="button" className="btn-action" disabled={loadingDiff} onClick={() => void refreshDiff()}>
                {loadingDiff ? tr('Đang so sánh…') : tr('So sánh tĩnh vs thực tế')}
              </button>
            )}
            {api.listRuns && (
              <button type="button" className="btn-action" disabled={loadingRuns} onClick={() => void refreshRuns()}>
                {tr('Làm mới')}
              </button>
            )}
          </div>
        </div>
        {runs.length === 0 ? (
          <p className="muted small" style={{ margin: 0 }}>{tr('Chưa có lần chạy nào được nạp.')}</p>
        ) : (
          <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 4 }}>
            {runs.map((run) => (
              <li
                key={run.run_id}
                data-run-id={run.run_id}
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 8px', border: '1px solid var(--color-border)', borderRadius: 4, fontSize: 12 }}
              >
                <div style={{ minWidth: 0 }}>
                  <div>
                    <b>{run.run_id}</b> · <span>{run.format}</span> · <span>{signalTypeLabel(run.signal_type)}</span>
                  </div>
                  <div className="muted small">
                    {run.observation_count != null ? tr('{count} quan sát', { count: run.observation_count }) : ''}
                    {run.commit_sha ? ` · ${run.commit_sha.slice(0, 10)}` : ''}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-action"
                  disabled={deletingRunId === run.run_id}
                  aria-label={tr('Xóa lần chạy {runId}', { runId: run.run_id })}
                  onClick={() => void handleDeleteRun(run.run_id)}
                >
                  {deletingRunId === run.run_id ? tr('Đang xóa…') : tr('Xóa')}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {diff && (
        <RuntimeStaticDiffSection
          diff={diff}
          loading={loadingDiff}
          error={diffError}
          onRefresh={() => void refreshDiff()}
          onOpenFile={onOpenFile}
        />
      )}
    </div>
  )
}
