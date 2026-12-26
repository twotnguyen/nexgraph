import type { CodeSemanticMode, Job, ProjectAiSettings, SemanticEstimate, SemanticProvider, SemanticResult, SemanticTarget } from '@nexgraph/contracts/graph-types'
import type {
  SemanticChunkProvenance,
  SemanticSearchStatus,
  VectorProvenanceStatus
} from '@nexgraph/contracts/semantic-search-types'
import { useCallback, useEffect, useRef, useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { waitJob } from '../../shared/lib/waitJob'
import { Icon } from '../../shared/ui/icons'

interface SemanticChunksPayload {
  chunks?: SemanticChunkProvenance[]
  items?: SemanticChunkProvenance[]
  total?: number
  model?: string | null
  unfolded_name?: string | null
  encoder_version?: string | null
  dim?: number | null
  schema_version?: number | null
  unverified_count?: number
  orphaned_count?: number
  incompatible_count?: number
}

type SemanticSearchInspectorApi = {
  status?: (projectId: string) => Promise<SemanticSearchStatus>
  onChanged?: (cb: (projectId: string) => void) => () => void
  chunks?: (
    projectId: string,
    opts?: { limit?: number; offset?: number; status?: VectorProvenanceStatus }
  ) => Promise<SemanticChunksPayload>
}

const DIRECT_PROVIDERS: readonly { id: SemanticProvider; label: () => string }[] = [
  { id: 'openai_compat', label: () => tr('OpenAI-compatible (/v1/chat/completions)') },
  { id: 'anthropic', label: () => tr('Anthropic Messages (/v1/messages)') },
  { id: 'gemini', label: () => tr('Google Gemini (generateContent)') }
]

const num = (n: number) => formatNumber(n)
const SHOWN_FILES = 50
const SHOWN_CHUNKS = 50
const TITLE_OF = (target: SemanticTarget | undefined): string | undefined =>
  target === 'labels' ? vi.semantic.labelsTitle : target === 'pr_triage' ? vi.semantic.triageTitle : undefined
const CONSENT_OF = (target: SemanticTarget | undefined): string | undefined =>
  target === 'labels' ? vi.semantic.consentLabels : target === 'pr_triage' ? vi.semantic.consentTriage : undefined

function formatLineRange(start: number | null, end: number | null): string {
  if (start !== null && end !== null) return tr('Dòng {start}..{end}', { start, end })
  if (start !== null) return tr('Dòng {start}..—', { start })
  if (end !== null) return tr('Dòng —..{end}', { end })
  return tr('Thiếu offset dòng')
}

function provenanceLabel(status: VectorProvenanceStatus): string {
  switch (status) {
    case 'verified':
      return tr('verified · Đã xác minh')
    case 'unverified':
      return tr('unverified · Chưa xác minh (kho cũ)')
    case 'orphaned':
      return tr('orphaned · Mồ côi (mất nguồn)')
    case 'incompatible_encoder':
      return tr('incompatible_encoder · Khác encoder')
  }
}

function provenanceDetailNote(status: VectorProvenanceStatus): string {
  switch (status) {
    case 'verified':
      return tr('Đầy đủ metadata provenance (hash tệp, biên dòng, phiên bản encoder) và nguồn đang có quyền.')
    case 'unverified':
      return tr('Bản ghi từ kho v1 cũ thiếu metadata provenance — vẫn mở và tra cứu được theo quy tắc absent evidence never refuses.')
    case 'orphaned':
      return tr('Nguồn gốc của đoạn này đã bị xoá hoặc thu hồi quyền — bị đánh dấu mồ côi và loại khỏi điểm gộp.')
    case 'incompatible_encoder':
      return tr('Vector nhúng bằng encoder/không gian khác model hiện tại — không trộn hạng thô.')
  }
}

interface Props {
  projectId: string
  /** Cố định target (nút "Đặt tên cụm bằng AI", "Xếp hạng bằng AI" ở tab PR); bỏ trống thì cho chọn docs/deep/images/dedup. */
  target?: SemanticTarget
  onClose: () => void
  onSettings?: (s: ProjectAiSettings) => void
}

/** Bật AI theo dự án (mặc định tắt), xem ước tính (tệp, khối, token) rồi mới chạy: đây là hộp thoại đồng ý của W9. */
export function SemanticDialog({ projectId, target: fixed, onClose, onSettings }: Props) {
  const [settings, setSettings] = useState<ProjectAiSettings | null>(null)
  const [transport, setTransport] = useState<'app' | 'direct'>('app')
  const [directProvider, setDirectProvider] = useState<SemanticProvider | null>(null)
  const [consent, setConsent] = useState(false)
  const [target, setTarget] = useState<SemanticTarget>(fixed ?? 'docs')
  const [estimate, setEstimate] = useState<SemanticEstimate | null>(null)
  const [job, setJob] = useState<Job | null>(null)
  const [result, setResult] = useState<SemanticResult | null>(null)
  /** Đường A: engine không cộng usage, main đếm token đã dùng và trả qua `semantic.usage`. */
  const [appUsage, setAppUsage] = useState<{ input_tokens: number; output_tokens: number } | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [busy, setBusy] = useState(false)
  const [noCache, setNoCache] = useState(false)
  const [codeMode, setCodeMode] = useState<CodeSemanticMode>('off')
  const [codeConsent, setCodeConsent] = useState(false)
  const [codeSaved, setCodeSaved] = useState(false)
  const [vectorStatus, setVectorStatus] = useState<SemanticSearchStatus | null>(null)
  const [chunksPayload, setChunksPayload] = useState<SemanticChunksPayload | null>(null)
  const [chunkFilter, setChunkFilter] = useState<'all' | VectorProvenanceStatus>('all')
  const [chunkOffset, setChunkOffset] = useState(0)
  const [selectedChunkKey, setSelectedChunkKey] = useState<string | null>(null)
  const [cachedAllVerifiedCount, setCachedAllVerifiedCount] = useState<number | null>(null)

  const onSettingsRef = useRef(onSettings)
  onSettingsRef.current = onSettings
  const apply = useCallback((s: ProjectAiSettings) => {
    setSettings(s)
    if (s.provider !== undefined) setDirectProvider(s.provider ?? null)
    setCodeMode(s.codeSemanticMode ?? 'off')
    setCodeConsent(s.codeSemanticConsent ?? false)
    onSettingsRef.current?.(s)
  }, [])
  useEffect(() => {
    let alive = true
    window.nexgraph.semantic.getSettings(projectId).then(
      (s) => { if (alive) apply(s) },
      (e) => { if (alive) setError(errorMsg(e)) }
    )
    return () => { alive = false }
  }, [projectId, apply])
  useEffect(() => {
    void projectId
    setChunkOffset(0)
    setChunkFilter('all')
    setSelectedChunkKey(null)
    setCachedAllVerifiedCount(null)
  }, [projectId])
  useEffect(() => {
    void projectId
    void target
    setResult(null)
    setAppUsage(null)
  }, [projectId, target])
  useEffect(() => {
    let live = true
    const semanticSearchApi = window.nexgraph?.semanticSearch as SemanticSearchInspectorApi | undefined
    const loadVectorInspector = (): void => {
      semanticSearchApi?.status?.(projectId)
        ?.then((st) => {
          if (live) setVectorStatus(st)
        })
        .catch(() => {
          /* Không chặn mở hộp thoại khi kho vector chưa sẵn sàng */
        })
      semanticSearchApi?.chunks?.(projectId, {
        limit: SHOWN_CHUNKS,
        offset: chunkOffset,
        ...(chunkFilter !== 'all' ? { status: chunkFilter } : {})
      })
        ?.then((payload) => {
          if (live && payload) {
            const normalizedChunks = Array.isArray(payload.chunks)
              ? payload.chunks
              : (Array.isArray(payload.items) ? payload.items : [])
            setChunksPayload({ ...payload, chunks: normalizedChunks })
            if (chunkFilter === 'all') {
              setCachedAllVerifiedCount(normalizedChunks.filter((c) => c.provenance_status === 'verified').length)
            }
          }
        })
        .catch(() => {
          /* Nguyên tắc absent evidence never refuses: thiếu endpoint chunk không gây lỗi giả */
        })
    }
    loadVectorInspector()
    const off = semanticSearchApi?.onChanged?.((pid) => {
      if (pid === projectId) loadVectorInspector()
    })
    return () => {
      live = false
      off?.()
    }
  }, [projectId, chunkFilter, chunkOffset])
  // Chỉ truyền opts ngữ nghĩa mã nguồn khi đã lưu chế độ khác `off`; luồng cũ giữ nguyên chữ ký gọi.
  const codeSemanticOpts = settings?.codeSemanticMode && settings.codeSemanticMode !== 'off'
    ? { codeSemanticMode: settings.codeSemanticMode, codeSemanticConsent: settings.codeSemanticConsent ?? false }
    : undefined
  useEffect(() => {
    void settings?.model
    if (!settings?.enabled) return
    let live = true
    setEstimate(null)
    setError(null)
    const opts = settings?.codeSemanticMode && settings.codeSemanticMode !== 'off'
      ? { codeSemanticMode: settings.codeSemanticMode, codeSemanticConsent: settings.codeSemanticConsent ?? false }
      : undefined
    const pending = opts
      ? window.nexgraph.semantic.estimate(projectId, target, noCache, opts)
      : window.nexgraph.semantic.estimate(projectId, target, noCache)
    pending.then((e) => live && setEstimate(e), (e) => live && setError(errorMsg(e)))
    return () => { live = false }
  }, [projectId, target, settings?.enabled, settings?.model, settings?.codeSemanticMode, settings?.codeSemanticConsent, noCache])

  const act = async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try { await fn() } catch (e) { setError(msg('Không chạy được: {error}', { error: errorMsg(e) })) } finally { setBusy(false) }
  }
  const enable = () => act(async () => apply(await window.nexgraph.semantic.setSettings(projectId, {
    enabled: true,
    transport,
    model: null,
    ...(transport === 'direct' && directProvider ? { provider: directProvider } : {})
  })))
  const changeDirectProvider = (next: SemanticProvider) => {
    setDirectProvider(next)
    if (settings?.enabled && settings.transport === 'direct') {
      void act(async () => apply(await window.nexgraph.semantic.setSettings(projectId, {
        enabled: true,
        transport: 'direct',
        model: settings.model,
        provider: next
      })))
    }
  }
  const agreeNewModel = () => act(async () => apply(await window.nexgraph.semantic.setSettings(projectId, {
    enabled: true,
    transport: settings?.transport ?? 'app',
    model: null,
    ...(settings?.transport === 'direct' && settings.provider ? { provider: settings.provider } : {})
  })))
  const disable = () => act(async () => apply(await window.nexgraph.semantic.setSettings(projectId, { enabled: false, transport: null, model: null })))
  const saveCodeSemantic = () => act(async () => {
    if (!settings) return
    apply(await window.nexgraph.semantic.setSettings(projectId, {
      ...settings, codeSemanticMode: codeMode, codeSemanticConsent: codeConsent
    }))
    setCodeSaved(true)
  })
  const run = () => act(async () => {
    setResult(null)
    setAppUsage(null)
    const { jobId } = codeSemanticOpts
      ? await window.nexgraph.semantic.start(projectId, target, undefined, noCache, codeSemanticOpts)
      : await window.nexgraph.semantic.start(projectId, target, undefined, noCache)
    try {
      const done = await waitJob(jobId, setJob, 500)
      const semantic = done.result as unknown as SemanticResult
      setResult(semantic)
      // Đường B: engine đã cộng usage. Đường A: engine trả 0, hỏi main số token đã đếm.
      if (semantic.usage.input_tokens === 0 && semantic.usage.output_tokens === 0) {
        setAppUsage(await window.nexgraph.semantic.usage(jobId))
      }
    } finally {
      setJob(null)
    }
  })
  const cancel = () => { if (job) void window.nexgraph.semantic.cancel(job.job_id).catch(() => {}) }

  const local = target === 'dedup'
  const empty = estimate !== null && estimate.chunks === 0 && !local
  // Hiện và đối chiếu model sẽ dùng thật (main điền lúc ước tính), không phải model đã lưu lúc bật AI.
  const model = estimate?.model ?? null
  const changed = !local && estimate !== null && model !== null && settings?.model !== model
  // Engine cộng usage cho đường B; đường A lấy số main đếm (nếu có) để vẫn hiện token sau khi chạy.
  const usage = result ? (result.usage.input_tokens > 0 || result.usage.output_tokens > 0 ? result.usage : appUsage) : null
  const chunksList = Array.isArray(chunksPayload?.chunks)
    ? chunksPayload.chunks
    : (Array.isArray(chunksPayload?.items) ? chunksPayload.items : [])
  const totalChunks = typeof chunksPayload?.total === 'number' ? chunksPayload.total : chunksList.length
  const unfoldedModel = vectorStatus?.model.unfolded_name
    ?? chunksPayload?.unfolded_name
    ?? vectorStatus?.model.ten
    ?? vectorStatus?.index.model
    ?? chunksPayload?.model
    ?? vectorStatus?.model.id
    ?? null
  const modelDim = chunksPayload?.dim ?? vectorStatus?.model.dim ?? null
  const vectorSchemaVersion = chunksPayload?.schema_version ?? vectorStatus?.index.schema_version ?? null
  const encoderVersion = vectorStatus?.model.encoder_version ?? chunksPayload?.encoder_version ?? null
  const unverifiedCount = chunksPayload?.unverified_count
    ?? vectorStatus?.index.unverified_count
    ?? chunksList.filter((c) => c.provenance_status === 'unverified').length
  const orphanedCount = chunksPayload?.orphaned_count
    ?? vectorStatus?.index.orphaned_count
    ?? chunksList.filter((c) => c.provenance_status === 'orphaned').length
  const incompatibleCount = chunksPayload?.incompatible_count
    ?? vectorStatus?.index.incompatible_count
    ?? chunksList.filter((c) => c.provenance_status === 'incompatible_encoder').length
  const verifiedCount = chunkFilter === 'all'
    ? chunksList.filter((c) => c.provenance_status === 'verified').length
    : (cachedAllVerifiedCount ?? Math.max(0, (vectorStatus?.index.embedded ?? totalChunks) - unverifiedCount - orphanedCount - incompatibleCount))
  const hasVectorInspector = Boolean(
    vectorStatus && (
      vectorStatus.enabled ||
      vectorStatus.index.embedded > 0 ||
      chunksList.length > 0 ||
      vectorStatus.model.unfolded_name ||
      vectorSchemaVersion !== null ||
      unverifiedCount > 0 ||
      orphanedCount > 0 ||
      incompatibleCount > 0
    )
  )
  const filteredChunks = chunkFilter === 'all'
    ? chunksList
    : chunksList.filter((c) => c.provenance_status === chunkFilter)
  const chunkKeyOf = (c: SemanticChunkProvenance): string =>
    `${c.node_id}::${c.line_start ?? 'na'}::${c.line_end ?? 'na'}::${c.provenance_status}`
  const selectedChunk = filteredChunks.find((c) => chunkKeyOf(c) === selectedChunkKey)
    ?? chunksList.find((c) => chunkKeyOf(c) === selectedChunkKey)
    ?? null
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || busy) return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [busy, onClose])
  return (
    <div className="modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose() }}>
      <div role="dialog" aria-modal="true" aria-label={(fixed && TITLE_OF(fixed)) || vi.semantic.title} className="modal">
        <header>
          <h2>{(fixed && TITLE_OF(fixed)) || vi.semantic.title}</h2>
          <button type="button" className="icon-button" aria-label={tr('Đóng')} disabled={busy} onClick={onClose}>
            <Icon name="close" size={14} />
          </button>
        </header>
        {settings && !fixed && (
          <fieldset>
            <legend>{vi.semantic.targetLabel}</legend>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 14px' }}>
              {(['docs', 'deep', 'images', 'dedup'] as const).map((t) => (
                <label key={t} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <input type="radio" name="target" checked={target === t} disabled={busy} onChange={() => setTarget(t)} /> {vi.semantic.targets[t]}
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {/* `dedup` chạy trên máy, không gửi gì: không đòi bật AI, chọn model hay đồng ý. */}
        {settings && !settings.enabled && !local && (
          <>
            <p>{vi.semantic.enableIntro}</p>
            <label><input type="radio" name="transport" checked={transport === 'app'} onChange={() => setTransport('app')} /> {vi.semantic.transportApp}</label>
            <label><input type="radio" name="transport" checked={transport === 'direct'} onChange={() => setTransport('direct')} /> {vi.semantic.transportDirect}</label>
            {transport === 'direct' && (
              <label className="field">
                <span>{tr('Giao thức REST trực tiếp')}</span>
                <select aria-label={tr('Giao thức REST trực tiếp')} value={directProvider ?? 'openai_compat'} disabled={busy}
                  onChange={(e) => setDirectProvider(e.target.value as SemanticProvider)}>
                  {DIRECT_PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.label()}</option>)}
                </select>
              </label>
            )}
            <label><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> {(fixed && CONSENT_OF(fixed)) || vi.semantic.consent}</label>
          </>
        )}
        {local && <p className="muted">{vi.semantic.sends[target]}</p>}
        {settings?.enabled && (
          <>
            {!local && settings.transport === 'direct' && (
              <label className="field">
                <span>{tr('Giao thức REST trực tiếp')}</span>
                <select aria-label={tr('Giao thức REST trực tiếp')} value={directProvider ?? settings.provider ?? 'openai_compat'} disabled={busy}
                  onChange={(e) => changeDirectProvider(e.target.value as SemanticProvider)}>
                  {DIRECT_PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.label()}</option>)}
                </select>
              </label>
            )}
            {estimate && !local && (model ? <p className="muted">{vi.semantic.provider(model)}</p> : <p className="inline-message warning">{vi.semantic.noModel}</p>)}
            {changed && <p role="alert" className="inline-message warning">{vi.semantic.modelChanged(settings.model ?? '—', model)}
              {' '}<button type="button" disabled={busy} onClick={() => void agreeNewModel()}>{vi.semantic.agreeNewModel}</button></p>}
            {!local && <p className="muted">{vi.semantic.sends[target]}</p>}
            {!local && <label><input type="checkbox" checked={noCache} disabled={busy} onChange={(e) => setNoCache(e.target.checked)} /> {vi.semantic.noCache}</label>}
            {!estimate && !error && <p className="muted">{vi.semantic.estimating}</p>}
            {estimate && !local && (
              <div role="status">
                <p>{vi.semantic.estimate(estimate.files.length, estimate.chunks, estimate.cached_chunks)}</p>
                <p>{vi.semantic.tokens(num(estimate.input_tokens), num(estimate.output_tokens))}</p>
                {estimate.files.length > 0 && (
                  <details>
                    <summary>{vi.semantic.filesLabel}</summary>
                    <ul className="mono">{estimate.files.slice(0, SHOWN_FILES).map((f) => <li key={f}>{f}</li>)}</ul>
                    {estimate.files.length > SHOWN_FILES && <p className="muted">{vi.semantic.more(estimate.files.length - SHOWN_FILES)}</p>}
                  </details>
                )}
              </div>
            )}
            {empty && <p className="inline-message">{vi.semantic.noFiles}</p>}
          </>
        )}
        {settings && (
          <fieldset className="code-semantic-block">
            <legend>{tr('Ngữ nghĩa mã nguồn')}</legend>
            <p className="muted small">{tr('Chế độ này chỉ gửi dữ liệu khi bạn chạy tác vụ ngữ nghĩa và đã đồng ý.')}</p>
            <label className="field">
              <span>{tr('Chế độ ngữ nghĩa mã nguồn')}</span>
              <select aria-label={tr('Chế độ ngữ nghĩa mã nguồn')} value={codeMode} disabled={busy}
                onChange={(e) => { setCodeMode(e.target.value as CodeSemanticMode); setCodeSaved(false) }}>
                <option value="off">{tr('Tắt')}</option>
                <option value="local_full">{tr('Toàn bộ mã trên máy này (local)')}</option>
                <option value="cloud_skeleton">{tr('Chỉ khung chữ ký gửi lên đám mây')}</option>
              </select>
            </label>
            <label>
              <input type="checkbox" checked={codeConsent} disabled={busy || codeMode === 'off'}
                onChange={(e) => { setCodeConsent(e.target.checked); setCodeSaved(false) }} />{' '}
              {tr('Đồng ý gửi ngữ nghĩa mã nguồn theo chế độ đã chọn')}
            </label>
            {codeSaved && <p role="status" className="inline-message">{tr('Đã lưu chế độ ngữ nghĩa mã nguồn.')}</p>}
            <div>
              <button type="button" disabled={busy || (codeMode !== 'off' && !codeConsent)} onClick={() => void saveCodeSemantic()}>
                {tr('Lưu chế độ ngữ nghĩa mã nguồn')}
              </button>
            </div>
          </fieldset>
        )}
        {hasVectorInspector && vectorStatus && (
          <section className="semantic-vector-inspector" aria-label={tr('Thanh tra chỉ mục vector (D07)')} data-testid="semantic-vector-inspector">
            <h3>{tr('Chỉ mục vector cục bộ & Provenance')}</h3>
            <div className="muted small">
              {unfoldedModel && (
                <p>
                  {tr('Model gốc (unfolded): {name}', { name: unfoldedModel })}
                  {modelDim !== null ? ` · ${tr('chiều: {dim}', { dim: modelDim })}` : ''}
                  {encoderVersion ? ` · ${tr('encoder: {ver}', { ver: encoderVersion })}` : ''}
                </p>
              )}
              <p>
                {vectorSchemaVersion !== null && <span>{tr('Schema kho vector: v{ver}', { ver: vectorSchemaVersion })} · </span>}
                <span>{tr('Đã nhúng: {done}/{total}', { done: vectorStatus.index.embedded, total: vectorStatus.index.total })}</span>
                {vectorStatus.index.index_fingerprint && (
                  <span className="mono" title={vectorStatus.index.index_fingerprint}>
                    {' · '}fingerprint {vectorStatus.index.index_fingerprint.slice(0, 12)}
                  </span>
                )}
              </p>
            </div>

            <div className="search-explain-pills" role="status" aria-label={tr('Thống kê provenance vector')}>
              <span className="search-explain-pill">{tr('verified: {n}', { n: verifiedCount })}</span>
              <span className="search-explain-pill">{tr('unverified: {n}', { n: unverifiedCount })}</span>
              <span className="search-explain-pill">{tr('orphaned: {n}', { n: orphanedCount })}</span>
              <span className="search-explain-pill">{tr('incompatible: {n}', { n: incompatibleCount })}</span>
            </div>

            {(vectorSchemaVersion === 1 || unverifiedCount > 0) && (
              <p role="status" className="inline-message warning" data-testid="semantic-unverified-notice">
                {tr('Kho v1 cũ thiếu metadata provenance ({n} bản ghi unverified): vẫn mở và tra cứu bình thường (absent evidence never refuses), không từ chối mở.', { n: unverifiedCount })}
              </p>
            )}
            {orphanedCount > 0 && (
              <p role="status" className="inline-message">
                {tr('{n} bản ghi mồ côi (orphaned — nguồn đã mất hoặc không còn quyền, loại khỏi điểm gộp).', { n: orphanedCount })}
              </p>
            )}
            {incompatibleCount > 0 && (
              <p role="status" className="inline-message">
                {tr('{n} bản ghi khác encoder (incompatible_encoder — không trộn hạng thô).', { n: incompatibleCount })}
              </p>
            )}

            {chunksList.length > 0 && (
              <>
                <div className="search-kind-chips" role="group" aria-label={tr('Lọc chunk theo trạng thái provenance')}>
                  {(['all', 'verified', 'unverified', 'orphaned', 'incompatible_encoder'] as const).map((statusKey) => (
                    <button
                      key={statusKey}
                      type="button"
                      className={`search-chip${chunkFilter === statusKey ? ' active' : ''}`}
                      aria-pressed={chunkFilter === statusKey}
                      onClick={() => {
                        setChunkFilter(statusKey)
                        setChunkOffset(0)
                      }}
                    >
                      {statusKey === 'all' ? tr('Tất cả chunk') : statusKey}
                    </button>
                  ))}
                </div>
                <ul className="search-results" aria-label={tr('Danh sách chunk đã nhúng')}>
                  {filteredChunks.slice(0, SHOWN_CHUNKS).map((chunk) => {
                    const key = chunkKeyOf(chunk)
                    const active = selectedChunk && chunkKeyOf(selectedChunk) === key
                    return (
                      <li key={key}>
                        <button
                          type="button"
                          className={`entry${active ? ' active' : ''}`}
                          onClick={() => setSelectedChunkKey(active ? null : key)}
                        >
                          <b className="mono">{chunk.node_id}</b>
                          <span className="muted small">
                            {' · '}{formatLineRange(chunk.line_start, chunk.line_end)}
                            {' · '}{tr('chiều: {dim}', { dim: chunk.dim })}
                            {typeof chunk.token_count === 'number' ? ` · ${chunk.token_count} token` : ''}
                            {chunk.overlap_range ? ` · ${tr('giao nhau {a}..{b}', { a: chunk.overlap_range[0], b: chunk.overlap_range[1] })}` : ''}
                          </span>
                          <span className="search-explain-pill">{provenanceLabel(chunk.provenance_status)}</span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
                {(chunkOffset > 0 || chunkOffset + chunksList.length < totalChunks) && (
                  <div className="row" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', marginTop: '6px' }}>
                    <button
                      type="button"
                      className="search-chip"
                      disabled={chunkOffset <= 0}
                      onClick={() => setChunkOffset((prev) => Math.max(0, prev - SHOWN_CHUNKS))}
                    >
                      {tr('Chunk trước')}
                    </button>
                    <span className="muted small">
                      {tr('{from}–{to} / {total}', {
                        from: chunksList.length > 0 ? chunkOffset + 1 : 0,
                        to: chunkOffset + chunksList.length,
                        total: totalChunks
                      })}
                    </span>
                    <button
                      type="button"
                      className="search-chip"
                      disabled={chunkOffset + chunksList.length >= totalChunks}
                      onClick={() => setChunkOffset((prev) => prev + SHOWN_CHUNKS)}
                    >
                      {tr('Chunk sau')}
                    </button>
                  </div>
                )}
                {selectedChunk && (
                  <div className="search-explain-box" data-testid="semantic-chunk-detail">
                    <strong>{selectedChunk.node_id}</strong>
                    <p className="muted small">{provenanceDetailNote(selectedChunk.provenance_status)}</p>
                    <p className="mono small">
                      {formatLineRange(selectedChunk.line_start, selectedChunk.line_end)}
                      {' · '}{tr('model: {m}', { m: selectedChunk.model ?? unfoldedModel ?? '—' })}
                      {' · '}{tr('chiều: {dim}', { dim: selectedChunk.dim })}
                    </p>
                    <p className="mono small">
                      {tr('file_hash: {hash}', { hash: selectedChunk.file_hash ?? tr('Thiếu') })}
                      {' · '}{tr('encoder: {ver}', { ver: selectedChunk.encoder_version ?? tr('Thiếu') })}
                    </p>
                  </div>
                )}
              </>
            )}
          </section>
        )}
        {job && <p role="status">{job.state === 'waiting_llm' ? vi.semantic.waiting : vi.semantic.running(job.files_done, job.files_total)}</p>}
        {result && (
          <div role="status" className="inline-message">
            {result.target === 'pr_triage' ? (result.triage?.length
              ? <ol>{result.triage.map((t) => <li key={t.number}>{vi.semantic.triageItem(t.number, t.priority, t.action)}</li>)}</ol>
              : <p>{vi.semantic.triageEmpty}</p>)
            : <p>{result.target === 'labels' ? vi.semantic.labelsDone(Object.keys(result.labels).length)
              : result.target === 'dedup' ? vi.semantic.merged(result.merged) : vi.semantic.done(result.nodes_added, result.edges_added)}</p>}
            {result.chunks.failed > 0 && <p>{vi.semantic.failedChunks(result.chunks.failed)}</p>}
            {usage && (usage.input_tokens > 0 || usage.output_tokens > 0) &&
              <p className="muted">{vi.semantic.cost(num(usage.input_tokens), num(usage.output_tokens))}</p>}
          </div>
        )}
        {error && <p role="alert" className="inline-message error">{msgText(error)}</p>}
        <footer>
          {settings?.enabled && !job && <button type="button" className="link" disabled={busy} onClick={() => void disable()}>{vi.semantic.disable}</button>}
          {job ? <button type="button" onClick={cancel}>{vi.semantic.cancel}</button>
            : <button type="button" onClick={onClose}>{vi.semantic.close}</button>}
          {settings && !settings.enabled && !local && <button type="button" className="primary" disabled={!consent || busy} onClick={() => void enable()}>{vi.semantic.enable}</button>}
          {settings && !settings.enabled && local && <button type="button" className="primary" disabled={busy} onClick={() => void run()}>{vi.semantic.runLocal}</button>}
          {/* `dedup` chạy trên máy kể cả khi AI đang bật: nhãn phải nói đúng là chạy cục bộ, không đòi đồng ý gửi đi. */}
          {settings?.enabled && !job && <button type="button" className="primary" disabled={busy || !estimate || empty || changed || (!local && !model)} onClick={() => void run()}>{local ? vi.semantic.runLocal : vi.semantic.run}</button>}
        </footer>
      </div>
    </div>
  )
}
