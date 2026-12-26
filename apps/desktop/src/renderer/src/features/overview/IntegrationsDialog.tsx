import { useEffect, useRef, useState } from 'react'
import { AGENT_IDS, type AgentId, type IntegrationOptions, type IntegrationPlan, type IntegrationScope } from '@nexgraph/contracts/integration-types'
import type { DetectedAgent } from '@nexgraph/contracts/runtime-agents'
import type { ProjectSummary } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'

const STRICT_AGENTS: AgentId[] = ['claude', 'codebuddy'] // nền tảng có hook PreToolUse
const errMsg = (e: unknown): Message => errorMsg(e)
const WRITES = new Set<IntegrationPlan['status']>(['new', 'add', 'update', 'remove', 'delete'])

function invalidMessage(p: IntegrationPlan, removing: boolean): string {
  if (removing) return vi.integration.removeInvalid
  if (p.part === 'skill') return vi.integration.skillExisting
  return p.path.endsWith('.toml') ? vi.integration.codexExisting : vi.integrate.invalid
}

function statusLabel(p: IntegrationPlan, removing: boolean): string {
  if (removing) return vi.integration.removeStatus[p.status] ?? ''
  if (p.status === 'up_to_date') return vi.integrate.upToDate
  return p.status === 'new' ? vi.integrate.fresh : p.status === 'invalid' ? '' : vi.integrate.existing
}

function buildPlanOpts(hasStrict: boolean, strict: boolean, scope: IntegrationScope, includeReferences: boolean): IntegrationOptions | undefined {
  const opts: IntegrationOptions = {}
  if (hasStrict) opts.strict = strict
  if (scope === 'user') opts.scope = 'user'
  if (includeReferences) opts.includeReferences = true
  return Object.keys(opts).length > 0 ? opts : undefined
}

function buildRemoveOpts(scope: IntegrationScope, includeReferences: boolean): IntegrationOptions | undefined {
  const opts: IntegrationOptions = {}
  if (scope === 'user') opts.scope = 'user'
  if (includeReferences) opts.includeReferences = true
  return Object.keys(opts).length > 0 ? opts : undefined
}

function detectedStatus(d: DetectedAgent): string {
  if (!d.installed) return d.unknown ? vi.integration.detectUnknown : vi.integration.detectMissing
  return d.nexgraphConfigured ? vi.integration.detectConnected : vi.integration.detectInstalled
}

export function IntegrationsDialog({ project, onClose, initialAgent = 'claude' }: {
  project: ProjectSummary
  onClose: () => void
  initialAgent?: AgentId
}) {
  const [agent, setAgent] = useState<AgentId>(initialAgent)
  const [scope, setScope] = useState<IntegrationScope>('project')
  const [includeReferences, setIncludeReferences] = useState(false)
  const [strict, setStrict] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [plans, setPlans] = useState<IntegrationPlan[] | null>(null)
  const [done, setDone] = useState<Message[] | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [detected, setDetected] = useState<DetectedAgent[] | null>(null)
  const [detecting, setDetecting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [detectError, setDetectError] = useState<Message | null>(null)
  const busyRef = useRef(false)
  busyRef.current = busy
  const hasStrict = STRICT_AGENTS.includes(agent)
  const planOpts = buildPlanOpts(hasStrict, strict, scope, includeReferences)
  const removeOpts = buildRemoveOpts(scope, includeReferences)

  const reloadDetected = async (refresh: boolean): Promise<void> => {
    setDetecting(true)
    setDetectError(null)
    try {
      const list = await window.nexgraph.integrations.detectAgents(project.project_id, refresh ? { refresh: true } : undefined)
      setDetected(Array.isArray(list) ? list : [])
    } catch (e) {
      setDetectError(errMsg(e))
    } finally {
      setDetecting(false)
    }
  }
  const connectDetected = async (d: DetectedAgent): Promise<void> => {
    if (busyRef.current) return
    setBusy(true)
    setDetectError(null)
    try {
      await window.nexgraph.mcp.apply(d.id, project.project_id, { scope: 'project' })
      setAgent(d.id)
      setScope('project')
      setRemoving(false)
      setDone([msg('Đã nối NexGraph cho {ten}', { ten: d.ten })])
      const [list, refreshedPlans] = await Promise.all([
        window.nexgraph.integrations.detectAgents(project.project_id, { refresh: true }),
        window.nexgraph.mcp.plan(d.id, project.project_id, buildPlanOpts(STRICT_AGENTS.includes(d.id), strict, 'project', includeReferences))
      ])
      setDetected(Array.isArray(list) ? list : [])
      setPlans(refreshedPlans)
    } catch (e) {
      setDetectError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    let alive = true
    setDetecting(true)
    window.nexgraph.integrations.detectAgents(project.project_id)
      .then((list) => { if (alive) { setDetected(Array.isArray(list) ? list : []); setDetectError(null) } })
      .catch((e: unknown) => { if (alive) setDetectError(errMsg(e)) })
      .finally(() => { if (alive) setDetecting(false) })
    return () => { alive = false }
  }, [project.project_id])

  useEffect(() => {
    let alive = true
    setPlans(null)
    setCopied(null)
    setError(null)
    const opts = buildPlanOpts(hasStrict, strict, scope, includeReferences)
    const rmOpts = buildRemoveOpts(scope, includeReferences)
    const pending = removing
      ? (rmOpts ? window.nexgraph.mcp.planRemove(agent, project.project_id, rmOpts) : window.nexgraph.mcp.planRemove(agent, project.project_id))
      : window.nexgraph.mcp.plan(agent, project.project_id, opts)
    pending.then((p) => alive && setPlans(p)).catch((e) => alive && setError(errMsg(e)))
    return () => { alive = false }
  }, [agent, project.project_id, removing, strict, hasStrict, scope, includeReferences])

  // MIN-F15-preview: người dùng có thể sửa tệp ở editor khác rồi quay lại. Focus lại cửa sổ thì lấy lại
  // bản xem trước, lặng lẽ (giữ bản đang hiện tới khi có bản mới, lỗi thì bỏ qua).
  useEffect(() => {
    let alive = true
    const reload = () => {
      if (busyRef.current) return
      const opts = buildPlanOpts(hasStrict, strict, scope, includeReferences)
      const rmOpts = buildRemoveOpts(scope, includeReferences)
      const pending = removing
        ? (rmOpts ? window.nexgraph.mcp.planRemove(agent, project.project_id, rmOpts) : window.nexgraph.mcp.planRemove(agent, project.project_id))
        : window.nexgraph.mcp.plan(agent, project.project_id, opts)
      pending.then((p) => alive && setPlans(p)).catch(() => {})
    }
    window.addEventListener('focus', reload)
    return () => { alive = false; window.removeEventListener('focus', reload) }
  }, [agent, project.project_id, removing, strict, hasStrict, scope, includeReferences])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const pick = (next: AgentId) => { setAgent(next); setRemoving(false); setDone(null) }
  const run = async () => {
    if (busyRef.current) return
    setBusy(true)
    setError(null)
    try {
      const p = removing
        ? (removeOpts ? await window.nexgraph.mcp.remove(agent, project.project_id, removeOpts) : await window.nexgraph.mcp.remove(agent, project.project_id))
        : await window.nexgraph.mcp.apply(agent, project.project_id, planOpts)
      const written = p.filter((x) => WRITES.has(x.status))
      setDone(removing ? [msg('Đã gỡ NexGraph khỏi các tệp trên')] : written.map((x) => msg('Đã ghi {path}', { path: x.path })))
      // Sau khi ghi/gỡ, mọi phần không invalid đều đã khớp đĩa.
      setPlans(p.map((x) => (WRITES.has(x.status) ? { ...x, status: 'up_to_date' } : x)))
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const copy = async (p: IntegrationPlan) => {
    setError(null)
    try {
      await navigator.clipboard.writeText(p.snippet)
      setCopied(p.path + p.part)
    } catch (e) {
      setError(errMsg(e))
    }
  }

  const mainPlans = plans?.filter((p) => !p.referenceName) ?? null
  const referencePlans = plans?.filter((p) => !!p.referenceName) ?? []
  const pendingWrites = plans?.filter((p) => WRITES.has(p.status)) ?? []
  const updating = !removing && pendingWrites.length > 0 && pendingWrites.every((p) => p.status === 'update')
  return (
    <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div role="dialog" aria-modal="true" aria-label={vi.integrate.title} className="modal">
        <header><h2>{vi.integrate.title}</h2><button type="button" aria-label={vi.integrate.close} onClick={onClose}><Icon name="close" size={14} /></button></header>
        <section className="agent-detection" aria-label={vi.integration.detectedTitle}>
          <div className="row">
            <b>{vi.integration.detectedTitle}</b>
            <button type="button" disabled={detecting} onClick={() => void reloadDetected(true)}>
              {detecting ? vi.integration.detecting : vi.integration.redetect}
            </button>
          </div>
          {detected && detected.length > 0 && (
            <ul className="agent-detect-list">
              {detected.map((d) => (
                <li key={d.id} className="agent-detect-row" aria-label={d.ten}>
                  <span><b>{d.ten}</b> <small className="muted">{detectedStatus(d)}</small></span>
                  {d.installed && !d.nexgraphConfigured && (
                    <button type="button" disabled={busy} onClick={() => void connectDetected(d)}>{vi.integration.connect}</button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {detectError && <p role="alert" className="error">{msgText(detectError)}</p>}
        </section>
        <label className="row">
          <span>{vi.integrate.agentLabel}</span>
          <select aria-label={vi.integrate.agentLabel} value={agent} onChange={(e) => pick(e.target.value as AgentId)}>
            {AGENT_IDS.map((id) => <option key={id} value={id}>{vi.integrate.agents[id]}</option>)}
          </select>
        </label>
        <div className="row integration-scope" role="radiogroup" aria-label={tr('Phạm vi cài đặt')}>
          <span>{tr('Phạm vi')}</span>
          <label className="small">
            <input type="radio" name="integration-scope" checked={scope === 'project'} onChange={() => { setScope('project'); setDone(null) }} />
            <span>{tr('Dự án')}</span>
          </label>
          <label className="small">
            <input type="radio" name="integration-scope" checked={scope === 'user'} onChange={() => { setScope('user'); setDone(null) }} />
            <span>{tr('Toàn người dùng (user-global)')}</span>
          </label>
        </div>
        {!removing && (
          <label className="row small">
            <input type="checkbox" checked={includeReferences} onChange={(e) => { setIncludeReferences(e.target.checked); setDone(null) }} />
            <span>{tr('Gồm tài liệu tham chiếu tiến dần (references/*.md)')}</span>
          </label>
        )}
        {hasStrict && !removing && (
          <label className="row small">
            <input type="checkbox" checked={strict} onChange={(e) => setStrict(e.target.checked)} />
            <span>{vi.integration.strict}</span>
          </label>
        )}
        {removing && <p><b>{vi.integration.willRemove}</b></p>}
        {mainPlans?.map((p) => (
          <section key={p.part + p.path} aria-label={vi.integration.parts[p.part]}>
            <h3>{vi.integration.parts[p.part]}</h3>
            <p>{!removing && <b>{vi.integrate.willWrite} </b>}<span className="mono">{p.path}</span></p>
            {statusLabel(p, removing) && <p className="muted">{statusLabel(p, removing)}</p>}
            {p.status === 'invalid' ? (
              <>
                <p role="alert" className="error">{invalidMessage(p, removing)}</p>
                <button type="button" onClick={() => void copy(p)}>{copied === p.path + p.part ? vi.integrate.copied : vi.integration.copyPart}</button>
              </>
            ) : (p.status === 'remove' || (!removing && p.status !== 'up_to_date')) && <pre className="mono">{p.after}</pre>}
          </section>
        ))}
        {referencePlans.length > 0 && (
          <section className="integration-references" aria-label={tr('Tài liệu tham chiếu tiến dần (references/*.md)')}>
            <h3>{tr('Tài liệu tham chiếu tiến dần ({n} tệp)', { n: referencePlans.length })}</h3>
            {referencePlans.map((p) => (
              <details key={p.path} className="integration-ref-item">
                <summary className="mono">
                  {p.referenceName} <span className="muted small">({statusLabel(p, removing) || p.status})</span>
                </summary>
                <p className="mono muted small">{p.path}</p>
                {p.status === 'invalid' ? (
                  <>
                    <p role="alert" className="error">{invalidMessage(p, removing)}</p>
                    <button type="button" onClick={() => void copy(p)}>{copied === p.path + p.part ? vi.integrate.copied : vi.integration.copyPart}</button>
                  </>
                ) : p.after && <pre className="mono">{p.after}</pre>}
              </details>
            ))}
          </section>
        )}
        {agent === 'codex' && <p className="muted small">{vi.integration.codexTrusted}</p>}
        {agent === 'opencode' && <p className="muted small">{vi.chat.openCodeHint}</p>}
        {done && <p role="status">{done.map(msgText).join(' · ')}</p>}
        {error && <p role="alert" className="error">{msgText(error)}</p>}
        <p className="muted small">{removing ? vi.integration.sharedNote : vi.integrate.note}</p>
        <footer>
          <button type="button" disabled={busy} onClick={() => { setRemoving(!removing); setDone(null) }}>{removing ? vi.integration.back : vi.integration.remove}</button>
          <button type="button" className="primary" disabled={busy || !plans || pendingWrites.length === 0} onClick={() => void run()}>
            {removing ? vi.integration.confirmRemove : updating ? vi.integrate.update : vi.integrate.writeAll}
          </button>
        </footer>
      </div>
    </div>
  )
}
