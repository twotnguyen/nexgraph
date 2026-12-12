import { useCallback, useEffect, useRef, useState } from 'react'
import type { CodeSemanticMode, Job, ProjectAiSettings, SemanticEstimate, SemanticProvider, SemanticResult, SemanticTarget } from '@nexgraph/contracts/graph-types'
import { waitJob } from '../../shared/lib/waitJob'
import { formatNumber } from '../../shared/lib/locale'
import { tr, vi } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { errorMsg } from '../../shared/lib/errorText'

const DIRECT_PROVIDERS: readonly { id: SemanticProvider; label: () => string }[] = [
  { id: 'openai_compat', label: () => tr('OpenAI-compatible (/v1/chat/completions)') },
  { id: 'anthropic', label: () => tr('Anthropic Messages (/v1/messages)') },
  { id: 'gemini', label: () => tr('Google Gemini (generateContent)') }
]

const num = (n: number) => formatNumber(n)
const SHOWN_FILES = 50
const TITLE_OF = (target: SemanticTarget | undefined): string | undefined =>
  target === 'labels' ? vi.semantic.labelsTitle : target === 'pr_triage' ? vi.semantic.triageTitle : undefined
const CONSENT_OF = (target: SemanticTarget | undefined): string | undefined =>
  target === 'labels' ? vi.semantic.consentLabels : target === 'pr_triage' ? vi.semantic.consentTriage : undefined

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
    window.nexgraph.semantic.getSettings(projectId).then(apply, (e) => setError(errorMsg(e)))
  }, [projectId, apply])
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
  return (
    <div className="modal-backdrop">
      <div role="dialog" aria-modal="true" aria-label={(fixed && TITLE_OF(fixed)) || vi.semantic.title} className="modal">
        <h2>{(fixed && TITLE_OF(fixed)) || vi.semantic.title}</h2>
        {settings && !fixed && (
          <fieldset>
            <legend>{vi.semantic.targetLabel}</legend>
            {(['docs', 'deep', 'images', 'dedup'] as const).map((t) => (
              <label key={t}><input type="radio" name="target" checked={target === t} disabled={busy} onChange={() => setTarget(t)} /> {vi.semantic.targets[t]}</label>
            ))}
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
