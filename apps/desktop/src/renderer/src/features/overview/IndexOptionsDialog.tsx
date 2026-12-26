import { useEffect, useRef, useState } from 'react'
import type { IndexOptions, WatcherStatus, WhisperModelInfo, WhisperModelName } from '@nexgraph/contracts/graph-types'
import type { SemanticSearchStatus } from '@nexgraph/contracts/semantic-search-types'
import { tr, vi } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { errorMsg } from '../../shared/lib/errorText'
import { Icon } from '../../shared/ui/icons'
import { GraphifyRcEditor } from './GraphifyRcEditor'

interface Props {
  projectId: string
  /** Đường dẫn không đọc được từ lần lập chỉ mục gần nhất (nếu có) để hiện cảnh báo ngay trong hộp thoại. */
  unreadablePaths?: string[]
  onSubmit: (opts: Required<Pick<IndexOptions, 'exclude' | 'includeDocs' | 'includeMedia' | 'includeImages' | 'includeConfig' | 'graphifyCompat' | 'force'>>
    & Pick<IndexOptions, 'includeGlobs' | 'scopeSnapshot' | 'workers' | 'sources' | 'whisperModel' | 'precisionMode'>) => void
  /** Callback tuỳ chọn nhận snapshot phạm vi bất biến tại thời điểm xác nhận (A05). */
  onConfirmSnapshot?: (snapshot: FrozenScopeSnapshot) => void
  onClose: () => void
}

export interface FrozenScopeSnapshot {
  readonly projectId: string
  readonly exclude: readonly string[]
  readonly includeGlobs: readonly string[]
  readonly includeDocs: boolean
  readonly includeMedia: boolean
  readonly includeImages: boolean
  readonly includeConfig: boolean
  readonly graphifyCompat: boolean
  readonly force: boolean
  readonly workers?: number
  readonly precisionMode: 'standard' | 'scip'
  readonly preflightDigest: string | null
}

interface ExtendedPreflightPhase {
  phase: string
  files: number
  loc: number
  estimated_seconds: number
  estimated_ram_mb: number
  estimated_chunks?: number
}

interface ExtendedHeavyFile {
  path: string
  bytes: number
  loc: number
  language: string
  reason: string
}

interface ExtendedLongLineFile {
  path: string
  bytes: number
  max_line_bytes: number
  avg_bytes_per_line: number
  language: string
  reason: string
}

interface ExtendedGeneratedDir {
  path: string
  files: number
  bytes: number
  reason: string
}

interface ExtendedPreflightData {
  total_files: number
  total_loc: number
  total_bytes: number
  estimated_seconds: number
  estimated_ram_mb: number
  heavy_files?: ExtendedHeavyFile[]
  long_line_files?: ExtendedLongLineFile[]
  generated_dirs?: ExtendedGeneratedDir[]
  exclusion_reasons?: Record<string, number>
  excluded_count?: number
  policy_enforced?: boolean
  phase_estimates?: Record<string, ExtendedPreflightPhase>
  scope_snapshot?: { digest?: string; effective_files?: number; policy_enforced?: boolean }
}

interface ExtendedScanData {
  files: number
  by_language: Record<string, number>
  large: boolean
  threshold: number
  top_dirs: { path: string; files: number }[]
  preflight?: ExtendedPreflightData
}

const DEFAULT_WHISPER_MODELS: WhisperModelInfo[] = [
  { name: 'small', sizeMb: 460, bundled: true, installed: true, isDefault: true, path: null, sha256: '', downloadable: false },
  { name: 'base', sizeMb: 145, bundled: false, installed: true, isDefault: false, path: null, sha256: '', downloadable: true },
  { name: 'tiny', sizeMb: 75, bundled: false, installed: true, isDefault: false, path: null, sha256: '', downloadable: true },
  { name: 'medium', sizeMb: 1500, bundled: false, installed: false, isDefault: false, path: null, sha256: '', downloadable: true },
  { name: 'large-v3', sizeMb: 3000, bundled: false, installed: false, isDefault: false, path: null, sha256: '', downloadable: true }
]

const lines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter(Boolean)

/** Danh sách đường dẫn sửa tay được, nút thêm mở hộp chọn tệp của main. */
function FileList({ label, add, kind, value, onChange }: { label: string; add: string; kind: 'scip' | 'mcp'; value: string; onChange: (v: string) => void }) {
  const pick = (): void => {
    window.nexgraph.indexSources.pickFile(kind).then((p) => { if (p) onChange(value.trim() ? `${value.trim()}\n${p}` : p) }).catch(() => {})
  }
  return (
    <label className="field">
      <span>{label}</span>
      <textarea aria-label={label} rows={2} className="mono" value={value} onChange={(e) => onChange(e.target.value)} />
      <button type="button" onClick={pick}>{add}</button>
    </label>
  )
}

export function IndexOptionsDialog({ projectId, unreadablePaths: initialUnreadablePaths = [], onSubmit, onConfirmSnapshot, onClose }: Props) {
  const [text, setText] = useState('')
  const [includeGlobsText, setIncludeGlobsText] = useState('')
  const [scanInfo, setScanInfo] = useState<ExtendedScanData | null>(null)
  const [scanError, setScanError] = useState<Message | null>(null)
  const [includeDocs, setDocs] = useState(false)
  const [includeMedia, setMedia] = useState(false)
  const [includeImages, setImages] = useState(false)
  const [includeConfig, setConfig] = useState(false)
  const [graphifyCompat, setGraphifyCompat] = useState(false)
  const [precisionMode, setPrecisionMode] = useState<'standard' | 'scip'>('standard')
  const [loadedPrecisionMode, setLoadedPrecisionMode] = useState<'standard' | 'scip'>('standard')
  const [force, setForce] = useState(false)
  const [workersText, setWorkers] = useState('')
  const [loadedHasWorkers, setLoadedHasWorkers] = useState(false)
  const [workersError, setWorkersError] = useState<Message | null>(null)
  const scanInitializedRef = useRef(false)
  const [whisperMissing, setWhisperMissing] = useState(false)
  const [pgMissing, setPgMissing] = useState(false)
  const [gwsStatus, setGwsStatus] = useState<boolean | null>(null)
  const [ytDlpStatus, setYtDlpStatus] = useState<boolean | null>(null)
  const [liveUnreadablePaths, setLiveUnreadablePaths] = useState<string[]>([])
  const [whisperModels, setWhisperModels] = useState<WhisperModelInfo[]>(DEFAULT_WHISPER_MODELS)
  const [whisperModel, setWhisperModel] = useState<WhisperModelName>('small')
  const [whisperModelTouched, setWhisperModelTouched] = useState(false)
  const [downloadingModel, setDownloadingModel] = useState<WhisperModelName | null>(null)
  const [whisperNote, setWhisperNote] = useState<Message | null>(null)
  const [whisperError, setWhisperError] = useState<Message | null>(null)
  const [watcher, setWatcher] = useState<WatcherStatus | null>(null)
  const [watcherBusy, setWatcherBusy] = useState(false)
  const [watcherError, setWatcherError] = useState<Message | null>(null)
  const [rcOpen, setRcOpen] = useState(false)
  const [postgres, setPostgres] = useState(false)
  const [dsn, setDsn] = useState('')
  const [hasDsn, setHasDsn] = useState(false)
  const [cargo, setCargo] = useState(false)
  const [manifests, setManifests] = useState(false)
  const [scipText, setScip] = useState('')
  const [mcpText, setMcp] = useState('')
  const [dsnError, setDsnError] = useState<Message | null>(null)
  const [semantic, setSemantic] = useState<SemanticSearchStatus | null>(null)
  const [semanticBusy, setSemanticBusy] = useState(false)
  const [semanticError, setSemanticError] = useState<Message | null>(null)
  useEffect(() => {
    let live = true
    // Lỗi khi dò công cụ không chặn: engine vẫn báo thiếu công cụ theo từng tệp khi index.
    window.nexgraph.engine.tools().then((t) => {
      if (!live) return
      setWhisperMissing(t.faster_whisper === false)
      setPgMissing(t.psycopg === false && t.pg8000 !== true)
      setGwsStatus(typeof t.gws === 'boolean' ? t.gws : null)
      setYtDlpStatus(typeof t.yt_dlp === 'boolean' ? t.yt_dlp : null)
    }).catch(() => {})
    window.nexgraph.index.listWhisperModels?.().then((models) => {
      if (live && Array.isArray(models) && models.length > 0) setWhisperModels(models)
    }).catch(() => {})
    window.nexgraph.watch.status?.(projectId).then((st) => {
      if (live) setWatcher(st)
    }).catch(() => {})
    const offEvents = window.nexgraph.index.onEvent((event) => {
      if (!live || event.project_id !== projectId || event.type !== 'job_progress' || event.state !== 'done') return
      const paths = Array.isArray(event.result?.unreadable_paths)
        ? event.result.unreadable_paths.filter((item): item is string => typeof item === 'string')
        : []
      if (paths.length > 0) setLiveUnreadablePaths(paths)
    })
    window.nexgraph.indexSources.hasDsn(projectId).then((v) => live && setHasDsn(v)).catch(() => {})
    // Mở lại hộp thoại phải thấy đúng lựa chọn mà nút "Index lại" sẽ dùng (A3 #7).
    window.nexgraph.index.options(projectId).then((o) => {
      if (!live || !o) return
      // Tệp nhớ có thể hỏng tay: sai kiểu thì bỏ trường đó, đừng để ném và mất cả lựa chọn đúng (review-50 M2).
      setText((Array.isArray(o.exclude) ? o.exclude : []).join('\n')); setDocs(o.includeDocs === true)
      setMedia(o.includeMedia === true); setImages(o.includeImages === true); setConfig(o.includeConfig === true)
      setGraphifyCompat(o.graphifyCompat === true)
      const loadedMode = o.precisionMode === 'scip' ? 'scip' : 'standard'
      setPrecisionMode(loadedMode)
      setLoadedPrecisionMode(loadedMode)
      const hasSavedWorkers = Number.isInteger(o.workers) && (o.workers as number) >= 1
      setWorkers(hasSavedWorkers ? String(o.workers) : '')
      setLoadedHasWorkers(hasSavedWorkers)
      if (o.whisperModel) {
        setWhisperModel(o.whisperModel)
        setWhisperModelTouched(true)
      }
    }).catch(() => {})
    window.nexgraph.indexSources.remembered(projectId).then((s) => {
      if (!live || !s) return
      setPostgres(!!s.postgres); setCargo(!!s.cargo); setManifests(!!s.manifests)
      setScip((s.scipFiles ?? []).join('\n')); setMcp((s.mcpFiles ?? []).join('\n'))
    }).catch(() => {})
    return () => { live = false; offEvents() }
  }, [projectId])
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const exclude = text.split('\n').map((l) => l.trim()).filter(Boolean)
  const includeGlobs = includeGlobsText.split('\n').map((l) => l.trim()).filter(Boolean)
  const trimmedWorkers = workersText.trim()
  const parsedWorkers = /^\d+$/.test(trimmedWorkers) ? Number.parseInt(trimmedWorkers, 10) : Number.NaN
  const workersValid = trimmedWorkers === '' || (Number.isInteger(parsedWorkers) && parsedWorkers >= 1 && parsedWorkers <= 64)
  const workers = parsedWorkers
  const scipFiles = lines(scipText)
  const mcpFiles = lines(mcpText)
  const usePostgres = postgres && !pgMissing
  // Luôn gửi tường minh: bỏ chọn hết là tắt nguồn đã nhớ (nút Index lại không gửi thì main dùng bản đã nhớ).
  const sources = { sources: { postgres: usePostgres, cargo, manifests, scipFiles, mcpFiles } }
  const needDsn = usePostgres && !hasDsn && !dsn.trim()

  useEffect(() => {
    let active = true
    const scanFn = window.nexgraph.index.scan
    if (!scanFn) return
    const runScan = (): void => {
      const nextExclude = text.split('\n').map((l) => l.trim()).filter(Boolean)
      const nextIncludeGlobs = includeGlobsText.split('\n').map((l) => l.trim()).filter(Boolean)
      setScanError(null)
      scanFn(projectId, {
        ...(nextExclude.length ? { exclude: nextExclude } : {}),
        ...(nextIncludeGlobs.length ? { includeGlobs: nextIncludeGlobs } : {}),
        includeDocs,
        includeMedia,
        includeImages,
        includeConfig
      })
        .then((res) => {
          if (active && res) {
            setScanError(null)
            setScanInfo(res as ExtendedScanData)
          }
        })
        .catch((err: unknown) => {
          if (active) setScanError(errorMsg(err))
        })
    }
    if (!scanInitializedRef.current) {
      scanInitializedRef.current = true
      runScan()
      return () => { active = false }
    }
    const timer = setTimeout(runScan, 180)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [projectId, text, includeGlobsText, includeDocs, includeMedia, includeImages, includeConfig])

  const submit = async (): Promise<void> => {
    if (!workersValid) {
      setWorkersError(msg('Số tiến trình phải là số nguyên từ 1 đến 64 (hoặc để trống để tự chọn).'))
      return
    }
    setWorkersError(null)
    // DSN đi thẳng xuống kho khoá của main; tuỳ chọn index chỉ mang cờ `postgres`.
    if (usePostgres && dsn.trim()) {
      try {
        await window.nexgraph.indexSources.saveDsn(projectId, dsn.trim())
      } catch (e) {
        setDsnError(msg('Không lưu được chuỗi kết nối: {error}', { error: errorMsg(e) }))
        return
      }
    }
    const includeWhisper = includeMedia || whisperModelTouched || whisperModel !== 'small'
    const workersField = workers >= 1 && workers <= 64
      ? { workers }
      : (trimmedWorkers === '' && loadedHasWorkers ? { workers: 0 } : {})
    const precisionField = precisionMode === 'scip' || loadedPrecisionMode === 'scip' ? { precisionMode } : {}
    const frozenSnapshot: FrozenScopeSnapshot = Object.freeze({
      projectId,
      exclude: Object.freeze([...exclude]),
      includeGlobs: Object.freeze([...includeGlobs]),
      includeDocs,
      includeMedia,
      includeImages,
      includeConfig,
      graphifyCompat,
      force,
      ...(workers >= 1 && workers <= 64 ? { workers } : {}),
      precisionMode,
      preflightDigest: scanInfo?.preflight?.scope_snapshot?.digest ?? null
    })
    onConfirmSnapshot?.(frozenSnapshot)
    onSubmit({ exclude, includeDocs, includeMedia, includeImages, includeConfig, graphifyCompat, force,
      ...(includeGlobs.length ? { includeGlobs } : {}),
      ...(scanInfo?.preflight?.scope_snapshot || includeGlobs.length ? { scopeSnapshot: frozenSnapshot } : {}),
      ...workersField,
      ...(includeWhisper ? { whisperModel } : {}),
      ...precisionField,
      ...sources })
  }
  const downloadWhisper = async (name: WhisperModelName): Promise<void> => {
    setDownloadingModel(name)
    setWhisperNote(null)
    setWhisperError(null)
    try {
      const updated = await window.nexgraph.index.downloadWhisperModel(name)
      setWhisperModels((prev) => prev.map((m) => (m.name === updated.name ? updated : m)))
      setWhisperNote(msg('Đã tải sẵn model Whisper {name}.', { name: updated.name }))
    } catch (e) {
      setWhisperError(errorMsg(e))
    } finally {
      setDownloadingModel(null)
    }
  }
  const toggleWatcher = async (): Promise<void> => {
    if (watcherBusy) return
    setWatcherBusy(true)
    setWatcherError(null)
    const nextPaused = !(watcher?.paused ?? false)
    try {
      const next = await window.nexgraph.watch.setPaused(projectId, nextPaused)
      setWatcher(next)
    } catch (e) {
      setWatcherError(errorMsg(e))
    } finally {
      setWatcherBusy(false)
    }
  }
  // H2: tìm kiếm ngữ nghĩa cục bộ — lấy trạng thái, theo dõi tiến độ nền, tải model/ bật tắt/ nhúng lại.
  useEffect(() => {
    let alive = true
    const load = (): void => {
      window.nexgraph.semanticSearch.status(projectId)
        .then((status) => { if (alive) setSemantic(status) })
        .catch(() => { /* engine chưa sẵn sàng: giữ trạng thái cũ */ })
    }
    load()
    const off = window.nexgraph.semanticSearch.onChanged((pid) => { if (pid === projectId) load() })
    return () => { alive = false; off() }
  }, [projectId])

  const semanticActive = !!semantic && (semantic.download.state === 'downloading' || semantic.index.state === 'running')
  useEffect(() => {
    if (!semanticActive) return
    let alive = true
    const timer = setInterval(() => {
      window.nexgraph.semanticSearch.status(projectId).then((st) => { if (alive) setSemantic(st) }).catch(() => {})
    }, 500)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [projectId, semanticActive])

  const semanticAction = async (action: () => Promise<SemanticSearchStatus>): Promise<void> => {
    setSemanticBusy(true)
    setSemanticError(null)
    try {
      setSemantic(await action())
    } catch (e) {
      setSemanticError(errorMsg(e))
    } finally {
      setSemanticBusy(false)
    }
  }
  const toggleSemantic = (): Promise<void> => semanticAction(() =>
    window.nexgraph.semanticSearch.configure(projectId, !(semantic?.enabled ?? false)))
  const downloadSemanticModel = (): Promise<void> => semanticAction(() => window.nexgraph.semanticSearch.startDownload(projectId))
  const cancelSemanticDownload = (): Promise<void> => semanticAction(() => window.nexgraph.semanticSearch.cancelDownload(projectId))
  const reindexSemantic = (force: boolean): Promise<void> => semanticAction(() => window.nexgraph.semanticSearch.startIndex(projectId, force))
  const forgetDsn = (): void => {
    setDsnError(null)
    window.nexgraph.indexSources.saveDsn(projectId, null)
      .then(() => setHasDsn(false))
      .catch((e) => setDsnError(msg('Không xoá được chuỗi kết nối: {error}', { error: errorMsg(e) })))
  }
  const unreadablePaths = liveUnreadablePaths.length > 0 ? liveUnreadablePaths : initialUnreadablePaths
  return (
    <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div role="dialog" aria-modal="true" aria-label={vi.overview.optionsTitle} className="modal">
        <header>
          <b>{vi.overview.optionsTitle}</b>
          <button type="button" aria-label={vi.export.close} onClick={onClose}><Icon name="close" size={14} /></button>
        </header>
        {unreadablePaths.length > 0 && (
          <div className="inline-message warning" role="status">
            <strong>{tr('{n} mục không đọc được trong lần lập chỉ mục gần nhất:', { n: unreadablePaths.length })}</strong>
            <ul className="mono small">
              {unreadablePaths.slice(0, 10).map((p) => <li key={p}>{p}</li>)}
            </ul>
            {unreadablePaths.length > 10 && <small className="muted">{tr('… và {n} đường dẫn khác', { n: unreadablePaths.length - 10 })}</small>}
          </div>
        )}
        <label className="field">
          <span>{vi.overview.excludeLabel}</span>
          <textarea aria-label={vi.overview.excludeLabel} rows={6} className="mono" placeholder={'build/\nvendor/\n*.g.dart'}
            value={text} onChange={(e) => setText(e.target.value)} />
          <small className="muted">{vi.overview.excludeHint}</small>
        </label>
        <label className="field">
          <span>{tr('Mẫu chỉ gồm (include globs)')}</span>
          <textarea aria-label={tr('Mẫu chỉ gồm (include globs)')} rows={2} className="mono" placeholder={'src/**\nlib/**'}
            value={includeGlobsText} onChange={(e) => setIncludeGlobsText(e.target.value)} />
          <small className="muted">{tr('Chính sách loại trừ (.gitignore / loại trừ đã lưu / tệp nhạy cảm) luôn thắng mẫu gồm.')}</small>
        </label>
        {scanError && (
          <p role="alert" className="error small" style={{ margin: 0 }}>
            {tr('Không quét được ước lượng phạm vi: {error}', { error: msgText(scanError) })}
          </p>
        )}
        {scanInfo && (
          <section className="preflight-preview" role="region" aria-label={tr('Xem trước phạm vi quét')}>
            <div className="row">
              <strong>{tr('Ước lượng phạm vi quét')}</strong>
              <span className="muted small tabular-num">
                {tr('{files} tệp', { files: scanInfo.preflight?.total_files ?? scanInfo.files })}
                {scanInfo.preflight ? ` · ${scanInfo.preflight.total_loc.toLocaleString()} LOC · ~${scanInfo.preflight.estimated_seconds}s · ~${scanInfo.preflight.estimated_ram_mb} MB RAM` : ''}
              </span>
            </div>
            {scanInfo.preflight?.phase_estimates && (
              <small className="muted">
                {tr('Pha 1 cấu trúc: ~{s1}s ({f1} tệp) · Pha 2 ngữ nghĩa: ~{s2}s ({f2} tệp)', {
                  s1: scanInfo.preflight.phase_estimates.structural?.estimated_seconds ?? scanInfo.preflight.estimated_seconds,
                  f1: scanInfo.preflight.phase_estimates.structural?.files ?? scanInfo.preflight.total_files,
                  s2: scanInfo.preflight.phase_estimates.semantic?.estimated_seconds ?? 0,
                  f2: scanInfo.preflight.phase_estimates.semantic?.files ?? 0
                })}
              </small>
            )}
            {scanInfo.preflight?.heavy_files && scanInfo.preflight.heavy_files.length > 0 && (
              <small className="muted">
                {tr('Tệp nặng ({n}): {items}', {
                  n: scanInfo.preflight.heavy_files.length,
                  items: scanInfo.preflight.heavy_files.slice(0, 3).map((h) => h.path).join(', ')
                })}
              </small>
            )}
            {scanInfo.preflight?.long_line_files && scanInfo.preflight.long_line_files.length > 0 && (
              <small className="muted">
                {tr('Tệp dòng dài ({n}): {items}', {
                  n: scanInfo.preflight.long_line_files.length,
                  items: scanInfo.preflight.long_line_files.slice(0, 3).map((l) => l.path).join(', ')
                })}
              </small>
            )}
            {scanInfo.preflight?.generated_dirs && scanInfo.preflight.generated_dirs.length > 0 && (
              <small className="muted">
                {tr('Thư mục mã sinh ({n}): {items}', {
                  n: scanInfo.preflight.generated_dirs.length,
                  items: scanInfo.preflight.generated_dirs.slice(0, 3).map((g) => g.path).join(', ')
                })}
              </small>
            )}
            {scanInfo.preflight?.exclusion_reasons && Object.keys(scanInfo.preflight.exclusion_reasons).length > 0 && (
              <small className="muted">
                {tr('Đã loại theo lý do: {reasons}', {
                  reasons: Object.entries(scanInfo.preflight.exclusion_reasons).map(([k, v]) => `${k}: ${v}`).join(' · ')
                })}
              </small>
            )}
          </section>
        )}
        <label className="field">
          <span>{vi.overview.workers}</span>
          <input type="number" min={1} max={64} aria-label={vi.overview.workers} placeholder={vi.overview.workersHint}
            value={workersText} onChange={(e) => { setWorkers(e.target.value); setWorkersError(null) }} />
          {workersError && <small role="alert" className="error">{msgText(workersError)}</small>}
        </label>
        <label><input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} /> {vi.overview.force}</label>
        <label><input type="checkbox" checked={graphifyCompat} onChange={(e) => setGraphifyCompat(e.target.checked)} /> {vi.overview.graphifyCompat}</label>
        <fieldset className="precision-mode">
          <legend>{vi.overview.precisionMode}</legend>
          <label><input type="radio" name="precisionMode" checked={precisionMode === 'standard'}
            onChange={() => setPrecisionMode('standard')} /> {vi.overview.precisionStandard}</label>
          <label><input type="radio" name="precisionMode" checked={precisionMode === 'scip'}
            onChange={() => setPrecisionMode('scip')} /> {vi.overview.precisionScip}</label>
          {precisionMode === 'scip' && <small className="muted">{vi.overview.precisionScipHint}</small>}
        </fieldset>
        <label><input type="checkbox" checked={includeConfig} onChange={(e) => setConfig(e.target.checked)} /> {vi.overview.includeConfig}</label>
        <label><input type="checkbox" checked={includeImages} onChange={(e) => setImages(e.target.checked)} /> {vi.overview.includeImages}</label>
        <label><input type="checkbox" checked={includeDocs}
          onChange={(e) => { setDocs(e.target.checked); if (!e.target.checked) setMedia(false) }} /> {vi.overview.includeDocs}</label>
        <label className={includeDocs && !whisperMissing ? undefined : 'muted'}><input type="checkbox" checked={includeMedia}
          disabled={!includeDocs || whisperMissing} onChange={(e) => setMedia(e.target.checked)} /> {vi.overview.includeMedia}</label>
        {!whisperMissing && (() => {
          const selectedModel = whisperModels.find((m) => m.name === whisperModel) ?? whisperModels[0]
          return (
            <div className="whisper-model-box">
              <label className="field">
                <span>{tr('Model Whisper (--whisper-model)')}</span>
                <div className="row">
                  <select aria-label={tr('Model Whisper')} value={whisperModel} disabled={downloadingModel !== null}
                    onChange={(e) => { setWhisperModel(e.target.value as WhisperModelName); setWhisperModelTouched(true); setWhisperNote(null); setWhisperError(null) }}>
                    {whisperModels.map((m) => (
                      <option key={m.name} value={m.name}>
                        {m.isDefault
                          ? tr('{name} INT8 (mặc định · ~{mb} MB)', { name: m.name, mb: m.sizeMb })
                          : m.installed
                            ? tr('{name} (~{mb} MB · đã sẵn sàng)', { name: m.name, mb: m.sizeMb })
                            : tr('{name} (~{mb} MB · tải On-Demand)', { name: m.name, mb: m.sizeMb })}
                      </option>
                    ))}
                  </select>
                  {selectedModel && !selectedModel.installed && selectedModel.downloadable && (
                    <button type="button" disabled={downloadingModel !== null} onClick={() => void downloadWhisper(selectedModel.name)}>
                      {downloadingModel === selectedModel.name
                        ? tr('Đang tải…')
                        : tr('Tải On-Demand (~{mb} MB)', { mb: selectedModel.sizeMb })}
                    </button>
                  )}
                </div>
                {selectedModel?.installed && (
                  <small className="muted">
                    {selectedModel.bundled ? tr('Đã đóng gói sẵn trong ứng dụng (offline).') : tr('Đã cài trong thư mục dữ liệu ứng dụng.')}
                  </small>
                )}
                {whisperNote && <small role="status" className="ok">{msgText(whisperNote)}</small>}
                {whisperError && <small role="alert" className="error">{msgText(whisperError)}</small>}
              </label>
            </div>
          )
        })()}
        {whisperMissing && <small className="muted">{vi.overview.needWhisper}</small>}
        {semantic && (
          <section className="semantic-search-box" aria-label={tr('Tìm kiếm ngữ nghĩa cục bộ')}>
            <div className="row switch-row">
              <button
                type="button"
                role="switch"
                aria-checked={semantic.enabled}
                aria-label={tr('Tìm kiếm ngữ nghĩa cục bộ')}
                disabled={semanticBusy}
                className={`switch${semantic.enabled ? ' on' : ''}`}
                onClick={() => void toggleSemantic()}
              ><span /></button>
              <span>
                {tr('Tìm kiếm ngữ nghĩa cục bộ')}{' '}
                <small className="muted">({semantic.enabled ? tr('Đang bật') : tr('Đang tắt (mặc định)')})</small>
              </span>
            </div>
            <small className="muted">
              {semantic.model.ten} · {tr('Giấy phép {license}', { license: semantic.model.license })} · ~{Math.round(semantic.model.size_bytes / (1024 * 1024))} MB · sha256 {semantic.model.sha256.slice(0, 12)}…
            </small>
            {!semantic.model.installed && semantic.download.state !== 'downloading' && (
              <div className="row">
                <button type="button" disabled={semanticBusy} onClick={() => void downloadSemanticModel()}>
                  {tr('Tải model ngữ nghĩa (~{mb} MB)', { mb: Math.round(semantic.model.size_bytes / (1024 * 1024)) })}
                </button>
              </div>
            )}
            {semantic.download.state === 'downloading' && (
              <div>
                <progress max={100} value={semantic.download.percent} aria-label={tr('Tiến độ tải model ngữ nghĩa')} />
                <small className="muted">{tr('Đang tải {file}… {percent}%', { file: semantic.download.file ?? '', percent: Math.round(semantic.download.percent) })}</small>{' '}
                <button type="button" onClick={() => void cancelSemanticDownload()}>{tr('Huỷ tải')}</button>
              </div>
            )}
            {semantic.model.installed && <small className="ok">{tr('Đã kiểm hash SHA-256 model ngữ nghĩa.')}</small>}
            {semantic.download.state === 'cancelled' && <small className="muted">{tr('Đã huỷ tải model.')}</small>}
            {semantic.download.state === 'error' && semantic.download.error && (
              <p role="alert" className="error">{tr('Lỗi tải model: {error}', { error: semantic.download.error })}</p>
            )}
            {semantic.enabled && (
              <div aria-label={tr('Tiến độ nhúng ngữ nghĩa')}>
                {semantic.index.state === 'running' && (
                  <>
                    <progress max={Math.max(1, semantic.index.total)} value={semantic.index.done} aria-label={tr('Tiến độ nhúng ngữ nghĩa')} />
                    <small className="muted">{tr('Đang nhúng ngữ nghĩa {done}/{total} nút…', { done: semantic.index.done, total: semantic.index.total })}</small>
                  </>
                )}
                {semantic.index.state === 'done' && (
                  <small className="muted">{tr('Đã nhúng {embedded}/{total} nút (lần cuối: {fresh} mới, {same} giữ nguyên, {removed} đã xoá).', { embedded: semantic.index.embedded, total: semantic.index.total, fresh: semantic.index.last_embedded, same: semantic.index.last_unchanged, removed: semantic.index.last_removed })}</small>
                )}
                {semantic.index.state === 'error' && (
                  <small role="alert" className="error">{tr('Nhúng ngữ nghĩa lỗi: {error}', { error: semantic.index.error ?? '' })}</small>
                )}
                {semantic.model.installed && semantic.index.state !== 'running' && (
                  <button type="button" disabled={semanticBusy} onClick={() => void reindexSemantic(semantic.index.state === 'error')}>{tr('Nhúng lại')}</button>
                )}
              </div>
            )}
            {semanticError && <p role="alert" className="error">{msgText(semanticError)}</p>}
          </section>
        )}
        {(gwsStatus !== null || ytDlpStatus !== null) && (
          <div className="tool-status-list" role="region" aria-label={tr('Trạng thái công cụ hỗ trợ')}>
            {gwsStatus !== null && (
              <small className={gwsStatus ? 'muted' : 'warn'}>
                {gwsStatus
                  ? tr('Google Workspace CLI (gws): Sẵn sàng (.gdoc/.gsheet/.gslides)')
                  : tr('Thiếu Google Workspace CLI (gws): tệp .gdoc/.gsheet/.gslides sẽ bị bỏ qua.')}
              </small>
            )}
            {ytDlpStatus !== null && (
              <small className={ytDlpStatus ? 'muted' : 'warn'}>
                {ytDlpStatus
                  ? tr('yt-dlp: Sẵn sàng (tải phụ đề/âm thanh YouTube)')
                  : tr('Thiếu yt-dlp: không tải được nguồn video YouTube.')}
              </small>
            )}
          </div>
        )}
        <div className="row switch-row watcher-toggle-row">
          <button
            type="button"
            role="switch"
            aria-checked={!(watcher?.paused ?? false)}
            aria-label={tr('Tự động theo dõi thay đổi tệp (File Watcher)')}
            disabled={watcherBusy}
            className={`switch${!(watcher?.paused ?? false) ? ' on' : ''}`}
            onClick={() => void toggleWatcher()}
          ><span /></button>
          <span>
            {tr('File Watcher tự động cập nhật đồ thị')}{' '}
            <small className="muted">({watcher?.paused ? tr('Đang tạm dừng') : tr('Đang bật')})</small>
          </span>
        </div>
        {watcherError && <small role="alert" className="error">{msgText(watcherError)}</small>}
        <small className="muted">{vi.overview.languageMapHint}</small>
        <div className="row">
          <button type="button" className="link" aria-expanded={rcOpen} onClick={() => setRcOpen((v) => !v)}>
            {rcOpen ? tr('Ẩn trình chỉnh sửa cấu hình dự án') : tr('Chỉnh sửa cấu hình ngôn ngữ & truy vấn…')}
          </button>
        </div>
        {rcOpen && <GraphifyRcEditor projectId={projectId} />}
        <details>
          <summary>{vi.overview.sourcesTitle}</summary>
          <small className="muted">{vi.overview.sourcesHint}</small>
          <label className={pgMissing ? 'muted' : undefined}><input type="checkbox" checked={usePostgres} disabled={pgMissing}
            onChange={(e) => setPostgres(e.target.checked)} /> {vi.overview.sourcePostgres}</label>
          {pgMissing && <small className="muted">{vi.overview.needPsycopg}</small>}
          {usePostgres && (
            <label className="field">
              <span>{vi.overview.dsnLabel}</span>
              <input type="password" autoComplete="off" className="mono" aria-label={vi.overview.dsnLabel}
                placeholder={vi.overview.dsnPlaceholder} value={dsn} onChange={(e) => setDsn(e.target.value)} />
              {hasDsn
                ? <small className="muted">{vi.overview.dsnSaved} <button type="button" onClick={forgetDsn}>{vi.overview.dsnForget}</button></small>
                : needDsn && <small className="muted">{vi.overview.needDsn}</small>}
              {dsnError && <small role="alert" className="error">{msgText(dsnError)}</small>}
            </label>
          )}
          <label><input type="checkbox" checked={cargo} onChange={(e) => setCargo(e.target.checked)} /> {vi.overview.sourceCargo}</label>
          <label><input type="checkbox" checked={manifests} onChange={(e) => setManifests(e.target.checked)} /> {vi.overview.sourceManifests}</label>
          <FileList label={vi.overview.scipLabel} add={vi.overview.scipAdd} kind="scip" value={scipText} onChange={setScip} />
          <FileList label={vi.overview.mcpLabel} add={vi.overview.mcpAdd} kind="mcp" value={mcpText} onChange={setMcp} />
          <small className="muted">{vi.overview.filesHint}</small>
        </details>
        <footer>
          <button type="button" onClick={onClose}>{vi.overview.cancel}</button>
          <button type="button" className="primary" disabled={needDsn} onClick={() => void submit()}>{vi.overview.reindexWithOptions}</button>
        </footer>
      </div>
    </div>
  )
}
