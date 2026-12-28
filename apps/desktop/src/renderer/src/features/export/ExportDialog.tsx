import type { ExportFormat, ExportScope } from '@nexgraph/contracts/graph-types'
import type {
  DiagramQualityGroup,
  DiagramQualityIssue,
  DiagramReviewResult,
  OfflineExportFormat,
  OfflineExportManifest
} from '@nexgraph/contracts/m3-analysis'
import { useCallback, useEffect, useRef, useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { formatNumber, getLocale } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'
import './export-dialog.css'

type Choice = ExportFormat | 'png' | 'neo4j' | 'falkordb'
type DensityOption = 'compact' | 'balanced' | 'detailed'
type DirectionOption = 'TB' | 'LR'

const LEGACY_FILE_FORMATS: ExportFormat[] = [
  'html',
  'callflow_html',
  'tree_html',
  'canvas',
  'obsidian',
  'wiki',
  'svg',
  'graphml',
  'cypher',
  'json',
  'markdown',
  'mermaid',
  'svg_deterministic',
  'static_site'
]

const M3_ONLY_FORMATS = new Set<Choice>(['handout', 'pdf', 'gexf'])

/** Đúng 7 định dạng xuất bản ngoại tuyến M3 (G032 I05). */
const M3_OFFLINE_CHOICES: readonly Choice[] = [
  'html',
  'handout',
  'pdf',
  'svg_deterministic',
  'graphml',
  'gexf',
  'obsidian'
]

const M3_OFFLINE_SET = new Set<Choice>(M3_OFFLINE_CHOICES)

const ALL_FILE_FORMATS: ExportFormat[] = [...LEGACY_FILE_FORMATS, 'handout', 'pdf', 'gexf']
const CHOICES: Choice[] = [...ALL_FILE_FORMATS, 'png', 'neo4j', 'falkordb']
const DEFAULT_URI = { neo4j: 'bolt://localhost:7687', falkordb: 'redis://localhost:6379' }

const QUALITY_GROUPS: readonly DiagramQualityGroup[] = ['content', 'geometry', 'readability', 'source']

type Done =
  | { kind: 'files'; files: string[]; truncated: boolean; collapsed_edges?: number }
  | { kind: 'push'; nodes: number; edges: number; truncated: boolean }
  | { kind: 'cancelled' }

export interface QualityCheckParams {
  scope: ExportScope
  format: Choice
  density: DensityOption
  direction: DirectionOption
  fontSize: number
  labelLimit: number
}

export interface QualityCheckOutput {
  review: DiagramReviewResult
  manifest?: OfflineExportManifest | null
}

type ExporterWithQualityBridge = typeof window.nexgraph.exporter & {
  qualityCheck?: (
    projectId: string,
    params: QualityCheckParams & { lang?: 'vi' | 'en'; expectedRevision?: string | null }
  ) => Promise<QualityCheckOutput>
  previewManifest?: (
    projectId: string,
    params: QualityCheckParams & { lang?: 'vi' | 'en' }
  ) => Promise<OfflineExportManifest>
  cancel?: (projectId: string) => Promise<boolean>
}

const OFFLINE_BUNDLE_FORMATS: readonly OfflineExportFormat[] = [
  'html',
  'handout',
  'pdf',
  'svg',
  'graphml',
  'gexf',
  'obsidian'
]

interface Props {
  projectId: string
  projectName: string
  revision?: string | number | null
  scope: ExportScope
  /** Nhãn hiển thị của phạm vi cộng đồng (tên cộng đồng); thiếu thì dùng id `com:<n>`. */
  scopeLabel?: string
  /** Định dạng chọn sẵn khi mở (mặc định HTML). */
  initialFormat?: ExportFormat
  /** Dữ liệu kiểm chất lượng I04 truyền từ ngoài (tuỳ chọn). */
  qualityReview?: DiagramReviewResult | null
  /** Bản xem trước manifest I05 truyền từ ngoài (tuỳ chọn). */
  exportManifest?: OfflineExportManifest | null
  /** Ép bật cổng fail-closed I04 kể cả khi chưa có cầu IPC riêng. */
  requireQualityGate?: boolean
  /** Bộ kiểm chất lượng I04 tuỳ chọn (test hoặc panel cha). */
  onRunQualityCheck?: (params: QualityCheckParams) => Promise<QualityCheckOutput>
  /** Nhảy tới đúng nhãn tràn / hộp đè / nút thiếu bằng chứng. */
  onJumpToIssue?: (issue: DiagramQualityIssue) => void
  /** Callback khi người dùng huỷ xuất giữa chừng. */
  onCancelExport?: () => void
  onClose: () => void
}

// Hai khung hình: React bỏ hộp thoại khỏi DOM rồi trình duyệt vẽ lại, sau đó mới chụp.
const nextFrame = () =>
  new Promise<void>((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r()) : setTimeout(r, 16)))

/** Phần tử nhận focus được trong hộp thoại, cùng bộ chọn với ConnectionDialog. */
const FOCUSABLE = 'button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]'

const scopeKeyOf = (scope: ExportScope): string => (scope.kind === 'all' ? 'all' : `${scope.kind}:${scope.value}`)

function formatChoiceText(c: Choice): [string, string] {
  const existing = vi.export.formats[c]
  if (existing) return existing
  if (c === 'handout') {
    return [tr('Handout học tập'), tr('Tài liệu học tập tự chứa, mở ngoại tuyến 0 CDN')]
  }
  if (c === 'pdf') {
    return [tr('PDF vector'), tr('Báo cáo vector ngoại tuyến, giữ nét chữ Việt')]
  }
  if (c === 'gexf') {
    return [tr('GEXF'), tr('Định dạng đồ thị có hướng mở bằng Gephi')]
  }
  return [c, '']
}

function qualityGroupLabel(group: DiagramQualityGroup): string {
  if (group === 'content') return tr('Nội dung')
  if (group === 'geometry') return tr('Hình học')
  if (group === 'readability') return tr('Khả năng đọc')
  return tr('Nguồn')
}

export function ExportDialog({
  projectId,
  projectName,
  revision: _displayRevision,
  scope: initialScope,
  scopeLabel: initialScopeLabel,
  initialFormat = 'html',
  qualityReview: controlledReview,
  exportManifest: controlledManifest,
  requireQualityGate = false,
  onRunQualityCheck,
  onJumpToIssue,
  onCancelExport,
  onClose
}: Props) {
  const [choice, setChoice] = useState<Choice>(initialFormat)
  const [scope, setScope] = useState<ExportScope>(initialScope)
  const [formatFilter, setFormatFilter] = useState<'all' | 'm3'>('all')
  const [density, setDensity] = useState<DensityOption>('balanced')
  const [direction, setDirection] = useState<DirectionOption>('TB')
  const [fontSize, setFontSize] = useState<number>(13)
  const [labelLimit, setLabelLimit] = useState<number>(36)
  const [busy, setBusy] = useState(false)
  const [capturing, setCapturing] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const [done, setDone] = useState<Done | null>(null)
  const [uri, setUri] = useState(DEFAULT_URI.neo4j)
  const [user, setUser] = useState('')
  const [password, setPassword] = useState('')
  const [graphifyIdMode, setGraphifyIdMode] = useState(false)
  const [fetchedReview, setFetchedReview] = useState<DiagramReviewResult | null>(null)
  const [fetchedManifest, setFetchedManifest] = useState<OfflineExportManifest | null>(null)
  const [reviewLoading, setReviewLoading] = useState(false)
  const [reviewError, setReviewError] = useState<Message | null>(null)
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null)
  const [gateRequested, setGateRequested] = useState(false)
  const exportAbortRef = useRef<AbortController | null>(null)
  const dialog = useRef<HTMLDivElement>(null)
  // `onClose` của chỗ dùng là arrow mới mỗi lần cha vẽ lại; giữ trong ref để effect focus chỉ chạy một lần.
  const close = useRef(onClose)
  close.current = onClose
  const cancelRef = useRef<() => void>(() => {})
  const busyRef = useRef(false)
  busyRef.current = busy
  const requestClose = useCallback(() => {
    if (busyRef.current) cancelRef.current()
    close.current()
  }, [])

  // Nhãn phạm vi lấy từ prop; state phải theo khi prop đổi, nếu không hộp thoại mở lại cho cộng đồng
  // khác vẫn xuất cộng đồng cũ (review #63, Important 2). So theo khoá chứ không theo identity object
  // (ProjectOverviewScreen truyền object mới mỗi lần vẽ).
  const scopeKey = scopeKeyOf(initialScope)
  const initialScopeRef = useRef(initialScope)
  initialScopeRef.current = initialScope
  useEffect(() => {
    void scopeKey
    setScope(initialScopeRef.current)
    setDone(null)
    setError(null)
  }, [scopeKey])

  useEscapeLayer(ESCAPE_PRIORITY.DIALOG, !capturing, requestClose)

  // Modal đúng nghĩa: đưa focus vào trong, giữ Tab trong hộp thoại, Escape đóng qua escapeStack và trả focus về nút đã mở.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusables = (): HTMLElement[] => Array.from(dialog.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])
    dialog.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab') return
      const controls = focusables()
      if (controls.length === 0) {
        e.preventDefault()
        return
      }
      const first = controls[0]
      const last = controls[controls.length - 1]
      // Focus lạc ra sau lưng (ca QA #63) thì kéo về đầu hộp thoại thay vì đi tiếp ra bảng cộng đồng.
      if (!dialog.current?.contains(document.activeElement)) {
        e.preventDefault()
        first.focus()
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  const exporterBridge = (
    typeof window !== 'undefined' ? window.nexgraph?.exporter : undefined
  ) as ExporterWithQualityBridge | undefined

  const hasQualityRunner = Boolean(onRunQualityCheck || exporterBridge?.qualityCheck)

  const activeReview = controlledReview !== undefined ? controlledReview : fetchedReview
  const activeManifest = controlledManifest !== undefined ? controlledManifest : fetchedManifest
  const lockedRevisionRef = useRef<string | null>(null)
  lockedRevisionRef.current = activeManifest?.revision ?? null

  const runQualityCheck = useCallback(async () => {
    setGateRequested(true)
    const bridgeQualityCheck = exporterBridge?.qualityCheck
    const bridgePreviewManifest = exporterBridge?.previewManifest
    const checkParams: QualityCheckParams & { lang?: 'vi' | 'en' } = {
      scope,
      format: choice,
      density,
      direction,
      fontSize,
      labelLimit,
      lang: getLocale()
    }
    const runner = onRunQualityCheck ?? (bridgeQualityCheck
      ? (params: QualityCheckParams) => bridgeQualityCheck(projectId, { ...checkParams, ...params })
      : null)
    if (!runner) {
      if (bridgePreviewManifest) {
        setReviewLoading(true)
        setReviewError(null)
        try {
          const manifest = await bridgePreviewManifest(projectId, checkParams)
          setFetchedManifest(manifest)
          setFetchedReview(manifest.quality_gate)
        } catch (err) {
          setReviewError(errorMsg(err))
        } finally {
          setReviewLoading(false)
        }
      }
      return
    }

    setReviewLoading(true)
    setReviewError(null)
    try {
      const out = await runner({
        scope,
        format: choice,
        density,
        direction,
        fontSize,
        labelLimit
      })
      setFetchedReview(out.review)
      if (out.manifest !== undefined) {
        setFetchedManifest(out.manifest ?? null)
      }
    } catch (err) {
      setReviewError(errorMsg(err))
    } finally {
      setReviewLoading(false)
    }
  }, [choice, density, direction, exporterBridge, fontSize, labelLimit, onRunQualityCheck, projectId, scope])

  useEffect(() => {
    if (controlledReview !== undefined) return
    if (!hasQualityRunner && !requireQualityGate) return
    let active = true
    const bridgeQualityCheck = exporterBridge?.qualityCheck
    const checkParams: QualityCheckParams & { lang?: 'vi' | 'en' } = {
      scope,
      format: choice,
      density,
      direction,
      fontSize,
      labelLimit,
      lang: getLocale()
    }
    const runner = onRunQualityCheck ?? (bridgeQualityCheck
      ? (params: QualityCheckParams) => bridgeQualityCheck(projectId, { ...checkParams, ...params })
      : null)
    if (!runner) return
    const timer = window.setTimeout(() => {
      if (!active) return
      setReviewLoading(true)
      setReviewError(null)
      void runner({
        scope,
        format: choice,
        density,
        direction,
        fontSize,
        labelLimit
      })
        .then((out) => {
          if (!active) return
          setFetchedReview(out.review)
          if (out.manifest !== undefined) setFetchedManifest(out.manifest ?? null)
        })
        .catch((err: unknown) => {
          if (!active) return
          setReviewError(errorMsg(err))
        })
        .finally(() => {
          if (active) setReviewLoading(false)
        })
    }, 150)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [choice, controlledReview, density, direction, exporterBridge, fontSize, hasQualityRunner, labelLimit, onRunQualityCheck, projectId, requireQualityGate, scope])

  const privateMarkerCount = Math.max(
    activeReview?.stats.private_marker_count ?? 0,
    activeManifest?.private_marker_count ?? 0
  )

  const gateActive = Boolean(
    requireQualityGate ||
      controlledReview !== undefined ||
      controlledManifest !== undefined ||
      hasQualityRunner ||
      gateRequested ||
      activeReview !== null ||
      activeManifest !== null ||
      M3_ONLY_FORMATS.has(choice)
  )

  const isFileExport = choice !== 'png' && choice !== 'neo4j' && choice !== 'falkordb'
  const strictlyGatedFormat = Boolean(
    requireQualityGate ||
      controlledReview !== undefined ||
      controlledManifest !== undefined ||
      M3_ONLY_FORMATS.has(choice) ||
      gateRequested
  )

  let bundleGateBlockMessage: Message | null = null
  if (isFileExport && (gateActive || privateMarkerCount > 0)) {
    if (privateMarkerCount > 0) {
      bundleGateBlockMessage = msg(
        'Đã chặn xuất ngoại tuyến: phát hiện {n} dấu vết dữ liệu riêng tư (privateMarkerCount > 0).',
        { n: privateMarkerCount }
      )
    } else if (reviewLoading || !activeReview) {
      bundleGateBlockMessage = msg('Chưa hoàn tất kiểm duyệt chất lượng (I04) — tạm khóa nút xuất ngoại tuyến.')
    } else if (activeReview.fail_closed_blocked) {
      bundleGateBlockMessage = msg(
        'Cổng fail-closed đang chặn xuất ngoại tuyến: còn lỗi nghiêm trọng cần xử lý trước.'
      )
    }
  }
  const bundleGateBlocked = bundleGateBlockMessage !== null
  // Lỗi tạm thời ở qualityCheck không khoá toàn bộ định dạng dữ liệu thuần (JSON, Markdown, Cypher, Mermaid...);
  // định dạng có cổng chất lượng bắt buộc và gói ngoại tuyến 7 định dạng vẫn fail-closed.
  const singleGateBlocked =
    privateMarkerCount > 0 ||
    (strictlyGatedFormat && bundleGateBlocked) ||
    Boolean(activeReview?.fail_closed_blocked)
  const gateBlockMessage = singleGateBlocked ? bundleGateBlockMessage : null

  const pick = (c: Choice) => {
    setChoice(c)
    setDone(null)
    setError(null)
    if (c === 'neo4j' || c === 'falkordb') setUri(DEFAULT_URI[c])
  }

  const run = async (work: (signal: AbortSignal) => Promise<Done | null>) => {
    const controller = new AbortController()
    exportAbortRef.current = controller
    setBusy(true)
    setError(null)
    setDone(null)
    try {
      const res = await work(controller.signal)
      if (controller.signal.aborted) {
        setDone({ kind: 'cancelled' })
      } else {
        setDone(res)
      }
    } catch (e) {
      if (controller.signal.aborted) {
        setDone({ kind: 'cancelled' })
      } else {
        setError(errorMsg(e))
      }
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null
      }
      setBusy(false)
    }
  }

  const cancelCurrentExport = () => {
    exportAbortRef.current?.abort()
    void exporterBridge?.cancel?.(projectId)?.catch(() => {})
    onCancelExport?.()
    setDone({ kind: 'cancelled' })
  }
  cancelRef.current = cancelCurrentExport

  const exportOfflineBundle = () =>
    run(async (signal) => {
      if (bundleGateBlocked) return null
      const offlineFn = exporterBridge?.offline
      if (!offlineFn) return null
      const dir = await window.nexgraph.exporter.pickDir(projectId)
      if (!dir || signal.aborted) return signal.aborted ? { kind: 'cancelled' } : null
      const expectedRevision = lockedRevisionRef.current
      const res = await offlineFn(projectId, {
        formats: [...OFFLINE_BUNDLE_FORMATS],
        outDir: dir,
        scope,
        lang: getLocale(),
        density,
        direction,
        fontSize,
        labelLimit,
        ...(expectedRevision ? { expectedRevision } : {})
      })
      if (signal.aborted || res.cancelled) return { kind: 'cancelled' }
      setFetchedManifest(res.manifest)
      setFetchedReview(res.manifest.quality_gate)
      const files = res.results.flatMap((entry) => entry.output_paths)
      return { kind: 'files', files, truncated: false }
    })

  const exportFiles = () =>
    run(async (signal) => {
      if (singleGateBlocked) return null
      const dir = await window.nexgraph.exporter.pickDir(projectId)
      if (!dir || signal.aborted) return signal.aborted ? { kind: 'cancelled' } : null
      // Tệp HTML callflow do engine sinh theo ngôn ngữ UI đang dùng; JSON hỗ trợ idMode='graphify'.
      const r = choice === 'json' && graphifyIdMode
        ? await window.nexgraph.exporter.run(projectId, 'json', scope, getLocale(), { idMode: 'graphify' })
        : await window.nexgraph.exporter.run(projectId, choice as ExportFormat, scope, getLocale())
      if (signal.aborted) return { kind: 'cancelled' }
      return { kind: 'files', ...r }
    })

  const savePng = () =>
    run(async (signal) => {
      setCapturing(true)
      try {
        await nextFrame()
        await nextFrame()
        if (signal.aborted) return { kind: 'cancelled' }
        const r = document.querySelector('.canvas-wrap, .db-canvas-area .react-flow, .screens-flow-canvas')?.getBoundingClientRect()
        const rect = r && r.width > 0 && r.height > 0
          ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
          : undefined
        const path = await window.nexgraph.exporter.png(projectId, rect)
        if (signal.aborted) return { kind: 'cancelled' }
        return path ? { kind: 'files', files: [path], truncated: false } : null
      } finally {
        setCapturing(false)
      }
    })

  const push = () =>
    run(async () => {
      const target = choice as 'neo4j' | 'falkordb'
      const r = await window.nexgraph.exporter.push(projectId, {
        target,
        uri,
        ...(user ? { user } : {}),
        ...(password ? { password } : {}),
        scope
      })
      return { kind: 'push', ...r }
    })

  const handleJumpToIssue = (issue: DiagramQualityIssue) => {
    setSelectedIssueId(issue.id)
    onJumpToIssue?.(issue)
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('nexgraph:jump-quality-issue', { detail: issue }))
    }
  }

  const isPush = choice === 'neo4j' || choice === 'falkordb'
  const scopeLabel =
    initialScope.kind === 'node'
      ? vi.export.scopeNode(initialScope.value)
      : initialScope.kind === 'community'
        ? vi.export.scopeCommunity(initialScopeLabel ?? initialScope.value)
        : null

  const visibleChoices = formatFilter === 'm3' ? M3_OFFLINE_CHOICES : CHOICES

  if (capturing) return null
  return (
    <div className="modal-backdrop">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label={vi.export.title(projectName)}
        className="modal export-dialog"
      >
        <header>
          <b>{vi.export.title(projectName)}</b>
          <button type="button" aria-label={vi.export.close} onClick={requestClose}><Icon name="close" size={14} /></button>
        </header>

        <div className="export-dialog-body">
        {scopeLabel && choice !== 'png' && (
          <fieldset className="export-scope">
            <legend>{vi.export.scope}</legend>
            <label><input type="radio" name="scope" checked={scope.kind !== 'all'} onChange={() => setScope(initialScope)} /> {scopeLabel}</label>
            <label><input type="radio" name="scope" checked={scope.kind === 'all'} onChange={() => setScope({ kind: 'all' })} /> {vi.export.scopeAll}</label>
          </fieldset>
        )}

        <fieldset>
          <legend>{vi.export.format}</legend>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '8px', alignItems: 'center' }}>
            <button
              type="button"
              aria-pressed={formatFilter === 'all'}
              onClick={() => setFormatFilter('all')}
            >
              {tr('Tất cả định dạng')}
            </button>
            <button
              type="button"
              aria-pressed={formatFilter === 'm3'}
              onClick={() => setFormatFilter('m3')}
            >
              {tr('7 định dạng ngoại tuyến')}
            </button>
          </div>
          <div
            className="export-formats"
            style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}
          >
            {visibleChoices.map((c) => {
              const [label, desc] = formatChoiceText(c)
              const isM3Offline = M3_OFFLINE_SET.has(c)
              return (
                <label
                  key={c}
                  className={choice === c ? 'active' : undefined}
                  style={{ flex: '1 1 175px', minWidth: 0, overflowWrap: 'anywhere' }}
                >
                  <input
                    type="radio"
                    name="format"
                    value={c}
                    aria-label={label}
                    checked={choice === c}
                    onChange={() => pick(c)}
                  />
                  <span>
                    <b>
                      {label}
                      {isM3Offline && (
                        <small
                          className="muted"
                          style={{ marginLeft: '6px', fontWeight: 500, whiteSpace: 'nowrap' }}
                        >
                          {c === 'html' ? tr('HTML tự chứa') : tr('Ngoại tuyến')}
                        </small>
                      )}
                    </b>
                    {desc && <small className="muted">{desc}</small>}
                  </span>
                </label>
              )
            })}
          </div>
        </fieldset>

        {choice === 'json' && (
          <label className="row small">
            <input type="checkbox" checked={graphifyIdMode} disabled={busy} onChange={(e) => setGraphifyIdMode(e.target.checked)} />
            <span>{tr('Dùng ID tương thích công cụ ngoài')}</span>
          </label>
        )}

        {isPush && (
          <div className="export-push">
            <label>{vi.export.uri}<input value={uri} onChange={(e) => setUri(e.target.value)} /></label>
            <label>{vi.export.user}<input value={user} onChange={(e) => setUser(e.target.value)} autoComplete="off" /></label>
            <label>{vi.export.password}<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" /></label>
            <p className="muted">{vi.export.passwordHint}</p>
          </div>
        )}

        {isFileExport && (
          <section
            aria-label={tr('Kiểm chất lượng sơ đồ và xem trước manifest')}
            style={{
              display: 'grid',
              gap: '8px',
              padding: '8px 10px',
              border: '1px solid var(--color-border)',
              borderRadius: '6px',
              minWidth: 0
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', justifyContent: 'space-between' }}>
              <b>{tr('Kiểm chất lượng 4 nhóm (I04) & Manifest (I05)')}</b>
              <button
                type="button"
                disabled={busy || reviewLoading}
                onClick={() => void runQualityCheck()}
              >
                {reviewLoading ? tr('Đang kiểm tra…') : tr('Kiểm chất lượng (I04)')}
              </button>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
              <label style={{ display: 'grid', gap: '2px', fontSize: '12px' }}>
                <span>{tr('Mật độ')}</span>
                <select
                  aria-label={tr('Mật độ')}
                  value={density}
                  disabled={busy}
                  onChange={(e) => setDensity(e.target.value as DensityOption)}
                >
                  <option value="compact">{tr('Gọn')}</option>
                  <option value="balanced">{tr('Cân bằng')}</option>
                  <option value="detailed">{tr('Chi tiết')}</option>
                </select>
              </label>

              <label style={{ display: 'grid', gap: '2px', fontSize: '12px' }}>
                <span>{tr('Hướng')}</span>
                <select
                  aria-label={tr('Hướng')}
                  value={direction}
                  disabled={busy}
                  onChange={(e) => setDirection(e.target.value as DirectionOption)}
                >
                  <option value="TB">{tr('Trên → Dưới (TB)')}</option>
                  <option value="LR">{tr('Trái → Phải (LR)')}</option>
                </select>
              </label>

              <label style={{ display: 'grid', gap: '2px', fontSize: '12px' }}>
                <span>{tr('Cỡ chữ')}</span>
                <input
                  type="number"
                  aria-label={tr('Cỡ chữ')}
                  min={10}
                  max={20}
                  value={fontSize}
                  disabled={busy}
                  onChange={(e) => setFontSize(Math.min(20, Math.max(10, Number(e.target.value) || 13)))}
                  style={{ width: '72px' }}
                />
              </label>

              <label style={{ display: 'grid', gap: '2px', fontSize: '12px' }}>
                <span>{tr('Giới hạn nhãn')}</span>
                <input
                  type="number"
                  aria-label={tr('Giới hạn nhãn')}
                  min={12}
                  max={120}
                  value={labelLimit}
                  disabled={busy}
                  onChange={(e) => setLabelLimit(Number(e.target.value) || 36)}
                  style={{ width: '80px' }}
                />
              </label>
            </div>

            {reviewError && <p role="alert" className="error">{msgText(reviewError)}</p>}

            {activeReview && (
              <div style={{ display: 'grid', gap: '6px', minWidth: 0 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {QUALITY_GROUPS.map((group) => {
                    const count = activeReview.issues.filter((i) => i.group === group).length
                    return (
                      <span
                        key={group}
                        className="muted"
                        style={{
                          padding: '2px 8px',
                          border: '1px solid var(--color-border)',
                          borderRadius: '999px',
                          fontSize: '12px'
                        }}
                      >
                        {qualityGroupLabel(group)}: {formatNumber(count)}
                      </span>
                    )
                  })}
                  <span
                    className={activeReview.measured_geometry ? 'muted' : 'warn'}
                    style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '12px' }}
                  >
                    {activeReview.measured_geometry ? tr('Hình học: đã đo') : tr('Chưa đo hình học')}
                  </span>
                  <span className="muted" style={{ padding: '2px 8px', fontSize: '12px' }}>
                    {tr('Khớp nguồn: {pct}%', { pct: formatNumber(activeReview.stats.source_match_pct) })}
                  </span>
                </div>

                {activeReview.issues.length > 0 && (
                  <ul
                    aria-label={tr('Danh sách lỗi chất lượng sơ đồ')}
                    style={{
                      margin: 0,
                      paddingLeft: '16px',
                      display: 'grid',
                      gap: '4px',
                      maxHeight: '140px',
                      overflowY: 'auto',
                      overflowWrap: 'anywhere'
                    }}
                  >
                    {activeReview.issues.map((issue) => (
                      <li
                        key={issue.id}
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: '6px',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          background: selectedIssueId === issue.id ? 'var(--accent-soft)' : undefined,
                          padding: '2px 4px',
                          borderRadius: '4px'
                        }}
                      >
                        <span style={{ flex: '1 1 240px', minWidth: 0, overflowWrap: 'anywhere', fontSize: '12px' }}>
                          <b>[{qualityGroupLabel(issue.group)}]</b> {issue.message}
                          {issue.file && (
                            <span className="muted">
                              {' '}({issue.file}{issue.line ? `:${issue.line}` : ''})
                            </span>
                          )}
                        </span>
                        <button
                          type="button"
                          aria-label={tr('Nhảy tới {label}', { label: issue.label ?? issue.code })}
                          onClick={() => handleJumpToIssue(issue)}
                        >
                          {tr('Tới vị trí lỗi')}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {activeManifest && (
              <div
                aria-label={tr('Xem trước manifest xuất ngoại tuyến')}
                style={{
                  display: 'grid',
                  gap: '4px',
                  padding: '6px 8px',
                  border: '1px dashed var(--color-border)',
                  borderRadius: '6px',
                  fontSize: '12px',
                  overflowWrap: 'anywhere'
                }}
              >
                <div>
                  <b>{tr('Manifest xuất ngoại tuyến')}</b> ·{' '}
                  <span className="mono">
                    revision: {activeManifest.revision ?? tr('chưa khóa')}
                  </span>
                </div>
                <div>
                  {tr('Sau lọc SourcePolicy: {nodes} nút (loại {excluded}) · {edges} cạnh · {notes} ghi chú', {
                    nodes: formatNumber(activeManifest.included_node_ids.length),
                    excluded: formatNumber(activeManifest.excluded_node_count),
                    edges: formatNumber(activeManifest.included_edge_count),
                    notes: formatNumber(activeManifest.included_annotation_ids.length)
                  })}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                  <span className="mono">privateMarkerCount: {formatNumber(activeManifest.private_marker_count)}</span>
                  <span>
                    {tr('Cảnh báo mạng ngoài: {count} CDN / yêu cầu mạng ngoài', {
                      count: formatNumber(activeManifest.external_network_requests)
                    })}
                  </span>
                </div>
              </div>
            )}
          </section>
        )}

        {gateBlockMessage && (
          <p role="alert" className="error" style={{ overflowWrap: 'anywhere' }}>
            {msgText(gateBlockMessage)}
          </p>
        )}
        {error && <p role="alert" className="error">{msgText(error)}</p>}
        {done?.kind === 'cancelled' && (
          <p role="status" className="warn">
            {tr('Đã huỷ xuất: tệp tạm đã được dọn và giữ nguyên tệp đích cũ (nếu có).')}
          </p>
        )}
        {done && done.kind !== 'cancelled' && done.truncated && <p className="warn">{vi.export.truncated}</p>}
        {done?.kind === 'files' && (done.collapsed_edges ?? 0) > 0 && (
          <p role="status" className="inline-message">
            {tr('Đã xuất graph.json (gộp {n} cạnh song song vào thuộc tính types; dữ liệu đầy đủ vẫn giữ nguyên trong SQLite)', {
              n: formatNumber(done.collapsed_edges ?? 0)
            })}
          </p>
        )}
        {done?.kind === 'files' && (
          <div className="export-done">
            <p>{vi.export.saved}</p>
            <ul>{done.files.map((f) => <li key={f} className="mono">{f}</li>)}</ul>
            <button type="button" onClick={() => void window.nexgraph.exporter.reveal(projectId, done.files[0]).catch((e) => setError(errorMsg(e)))}>{vi.export.reveal}</button>
          </div>
        )}
        {done?.kind === 'push' && <p className="export-done">{vi.export.pushed(done.nodes, done.edges)}</p>}
        </div>

        <footer>
          <button type="button" onClick={requestClose}>{vi.export.close}</button>
          {busy && isFileExport && (
            <button type="button" onClick={cancelCurrentExport}>
              {tr('Huỷ xuất')}
            </button>
          )}
          {isFileExport && exporterBridge?.offline && (
            <button
              type="button"
              disabled={busy || bundleGateBlocked}
              onClick={() => void exportOfflineBundle()}
            >
              {tr('Xuất bộ ngoại tuyến (7 định dạng)')}
            </button>
          )}
          <button
            type="button"
            className="primary"
            disabled={busy || singleGateBlocked || (isPush && !uri.trim())}
            onClick={() => void (isPush ? push() : choice === 'png' ? savePng() : exportFiles())}
          >
            {busy ? vi.export.running : isPush ? vi.export.push : choice === 'png' ? vi.export.png : vi.export.run}
          </button>
        </footer>
      </div>
    </div>
  )
}
