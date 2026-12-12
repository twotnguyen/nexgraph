import { useEffect, useState, type FormEvent } from 'react'
import { SemanticDialog } from '../overview/SemanticDialog'
import type { ArchDelta, GraphNode, PrDetail, PrFilterOptions, PrList } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { errorMsg } from '../../shared/lib/errorText'
import { CanvasState } from '../../shared/ui/CanvasState'

type Props = { projectId: string; onOpenNode: (id: string) => void }

const loc = (n: GraphNode) => (n.file ? (n.line_start ? `${n.file}:${n.line_start}` : n.file) : '')

function NodeItems({ nodes, onOpenNode }: { nodes: GraphNode[]; onOpenNode: (id: string) => void }) {
  return (
    <ul className="report-list">
      {nodes.map((n) => (
        <li key={n.id}>
          <button type="button" className="link" onClick={() => onOpenNode(n.id)}>{n.label}</button>
          <span className="mono muted small">{loc(n)}</span>
        </li>
      ))}
    </ul>
  )
}

function Review({ projectId, d, onOpenNode }: { projectId: string; d: PrDetail; onOpenNode: (id: string) => void }) {
  const [copied, setCopied] = useState<Message | null>(null)
  const [showDelta, setShowDelta] = useState(false)
  const [archDelta, setArchDelta] = useState<ArchDelta | null>(null)
  const [deltaBusy, setDeltaBusy] = useState(false)
  const [deltaErr, setDeltaErr] = useState<Message | null>(null)
  const sel = d.test_selection
  const copy = () => void navigator.clipboard.writeText(d.comment).then(() => setCopied(msg('Đã sao chép'))).catch(() => setCopied(msg('Không truy cập được clipboard')))

  useEffect(() => {
    void projectId
    void d.pr.number
    setShowDelta(false)
    setArchDelta(null)
    setDeltaErr(null)
  }, [projectId, d.pr.number])

  const toggleDelta = async () => {
    if (showDelta) {
      setShowDelta(false)
      return
    }
    setShowDelta(true)
    if (archDelta || !window.nexgraph.arch?.delta) return
    setDeltaBusy(true)
    setDeltaErr(null)
    try {
      setArchDelta(await window.nexgraph.arch.delta(projectId, { base: d.pr.base }))
    } catch (e) {
      setDeltaErr(errorMsg(e))
    } finally {
      setDeltaBusy(false)
    }
  }

  return (
    <section aria-label={vi.prs.review(d.pr.number)}>
      <header className="report-head">
        <h3>{vi.prs.review(d.pr.number)}</h3>
        <button type="button" onClick={() => void toggleDelta()}>
          {showDelta ? tr('Ẩn khác biệt kiến trúc') : tr('So với nhánh gốc')}
        </button>
        <button type="button" onClick={copy}>{vi.prs.copy}</button>
        {copied && <span role="status" className="muted small">{msgText(copied)}</span>}
      </header>
      {showDelta && (
        <div className="arch-delta-bar" role="region" aria-label={tr('Khác biệt kiến trúc PR')}>
          {deltaBusy && <span className="muted">{tr('Đang so sánh kiến trúc…')}</span>}
          {deltaErr && <span role="alert" className="error">{msgText(deltaErr)}</span>}
          {archDelta && !deltaBusy && (
            <>
              <span className="arch-delta-pill is-added">+{archDelta.summary.added_blocks} {tr('khối')} · +{archDelta.summary.added_links} {tr('cạnh')}</span>
              <span className="arch-delta-pill is-removed">-{archDelta.summary.removed_blocks} {tr('khối')} · -{archDelta.summary.removed_links} {tr('cạnh')}</span>
              <span className="arch-delta-pill is-changed">~{archDelta.summary.changed_blocks} {tr('khối')} · ~{archDelta.summary.changed_links} {tr('cạnh')}</span>
              {archDelta.new_cycle_link && <span className="arch-delta-pill is-cycle">{tr('Phát sinh vòng phụ thuộc mới')}</span>}
              {archDelta.summary.new_reverse_links > 0 && (
                <span className="arch-delta-pill is-cycle">{tr('{n} cạnh ngược chiều mới', { n: archDelta.summary.new_reverse_links })}</span>
              )}
            </>
          )}
        </div>
      )}
      <p><b>{d.pr.title}</b> <span className="muted small">{vi.prs.meta(d.pr.author, d.pr.branch, d.pr.base)}</span></p>
      <p className="muted small">{vi.prs.notPosted}</p>
      {d.truncated && <p className="warn">{vi.prs.truncatedDetail}</p>}

      <h4>{vi.prs.changedFiles(d.changed_files.length)}</h4>
      <ul className="report-list">
        {d.changed_files.map((f) => <li key={f.path} className="mono small">{`${f.status} ${f.old_path ? `${f.old_path} → ` : ''}${f.path}`}</li>)}
      </ul>

      <h4>{vi.prs.impacted(d.impacted.length)}</h4>
      {d.impacted.length === 0 && <p className="muted">{vi.prs.noImpact}</p>}
      <ul className="report-list">
        {d.impacted.slice(0, 30).map((i) => (
          <li key={i.node.id}>
            <button type="button" className="link" onClick={() => onOpenNode(i.node.id)}>{i.node.label}</button>
            <span className="mono muted small">{`${loc(i.node)} · ${i.score.toFixed(2)} · ${i.hops}`}</span>
          </li>
        ))}
      </ul>

      {d.test_gaps.length > 0 && <><h4>{vi.prs.testGaps}</h4><NodeItems nodes={d.test_gaps} onOpenNode={onOpenNode} /></>}
      {d.stale_docs.length > 0 && <>
        <h4>{vi.prs.staleDocs}</h4>
        <ul className="report-list">
          {d.stale_docs.map((s) => (
            <li key={s.node.id}>
              <button type="button" className="link" onClick={() => onOpenNode(s.node.id)}>{s.node.label}</button>
              <span className="mono muted small">{loc(s.node)}</span>
              <span className="muted small">{vi.prs.staleDoc(s.symbols.join(', '))}</span>
            </li>
          ))}
        </ul>
      </>}
      {d.unreferenced.length > 0 && <>
        <h4>{vi.prs.unreferenced}</h4>
        <p className="muted small">{vi.prs.unreferencedHint}</p>
        <NodeItems nodes={d.unreferenced.map((u) => u.node)} onOpenNode={onOpenNode} />
      </>}

      <h4>{vi.prs.tests}</h4>
      {sel.run_all && <p className="warn">{vi.prs.runAll} {sel.reasons.join('; ')}</p>}
      {sel.commands.map((c) => <pre key={c} className="mono small">{c}</pre>)}
      {!sel.run_all && sel.commands.length === 0 && <p className="muted">{vi.prs.noTests}</p>}
      {d.cross_repo != null && <>
        <h4>{vi.prs.crossRepo}</h4>
        {d.cross_repo.length === 0 ? <p className="muted">{vi.prs.noCrossRepo}</p> : (
          <ul className="report-list">
            {d.cross_repo.map((hit) => (
              <li key={`${hit.project_id}|${hit.node_id}|${hit.via}`}>
                <span className="mono small">{hit.node_id}</span>
                <span className="muted small">{vi.prs.crossRepoHit(hit.project_id, hit.via, hit.file ? `${hit.file}${hit.line ? `:${hit.line}` : ''}` : '')}</span>
              </li>
            ))}
          </ul>
        )}
      </>}
    </section>
  )
}

export function PrsView({ projectId, onOpenNode }: Props) {
  const [list, setList] = useState<PrList | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [retry, setRetry] = useState(0)
  const [picked, setPicked] = useState<number | null>(null)
  const [detail, setDetail] = useState<PrDetail | null>(null)
  const [detailError, setDetailError] = useState<Message | null>(null)
  const [triage, setTriage] = useState(false)
  const [prState, setPrState] = useState<'open' | 'closed' | 'all'>('open')
  const [baseDraft, setBaseDraft] = useState('')
  const [baseFilter, setBaseFilter] = useState('')
  const [wrongBaseOnly, setWrongBaseOnly] = useState(false)

  useEffect(() => {
    void retry
    let alive = true
    setList(null)
    setError(null)
    setPicked(null)
    setDetail(null)
    const isDefault = prState === 'open' && !baseFilter && !wrongBaseOnly
    const opts: PrFilterOptions | undefined = isDefault
      ? undefined
      : {
          state: prState,
          ...(baseFilter ? { base: baseFilter } : {}),
          ...(wrongBaseOnly ? { wrongBase: true } : {})
        }
    const req = opts ? window.nexgraph.prs.list(projectId, opts) : window.nexgraph.prs.list(projectId)
    req.then((r) => alive && setList(r)).catch((e) => alive && setError(errorMsg(e)))
    return () => { alive = false }
  }, [projectId, retry, prState, baseFilter, wrongBaseOnly])

  const applyBase = (e: FormEvent) => {
    e.preventDefault()
    setBaseFilter(baseDraft.trim())
  }

  useEffect(() => {
    if (picked == null) return
    let alive = true
    setDetail(null)
    setDetailError(null)
    window.nexgraph.prs.detail(projectId, picked).then((r) => alive && setDetail(r)).catch((e) => alive && setDetailError(errorMsg(e)))
    return () => { alive = false }
  }, [projectId, picked])

  if (error) return <CanvasState kind="error" message={msgText(error)} onRetry={() => setRetry((n) => n + 1)} />
  if (!list) return <CanvasState kind="loading" message={vi.prs.loading} />

  return (
    <div className="report-view">
      <header className="report-head">
        <h2>{vi.prs.title}</h2>
        <span className="muted small">{vi.prs.base(list.repo ?? '', list.base)}</span>
        {list.prs.length > 0 && <button type="button" onClick={() => setTriage(true)}>{vi.prs.triageAi}</button>}
      </header>
      <form className="prs-filters" role="search" aria-label={tr('Lọc pull request')} onSubmit={applyBase}>
        <label className="prs-filter-item">
          <span>{tr('Trạng thái')}</span>
          <select aria-label={tr('Trạng thái PR')} value={prState}
            onChange={(e) => setPrState(e.target.value as 'open' | 'closed' | 'all')}>
            <option value="open">{tr('Đang mở')}</option>
            <option value="closed">{tr('Đã đóng')}</option>
            <option value="all">{tr('Tất cả')}</option>
          </select>
        </label>
        <label className="prs-filter-item">
          <span>{tr('Nhánh gốc')}</span>
          <input type="text" aria-label={tr('Lọc theo nhánh gốc')} placeholder={list.default_branch || 'main'}
            value={baseDraft} onChange={(e) => setBaseDraft(e.target.value)} />
        </label>
        <button type="submit">{tr('Áp dụng')}</button>
        <label className="prs-filter-item">
          <input type="checkbox" checked={wrongBaseOnly} onChange={(e) => setWrongBaseOnly(e.target.checked)} />
          <span>{tr('Chỉ sai nhánh gốc')}</span>
        </label>
      </form>
      {triage && <SemanticDialog projectId={projectId} target="pr_triage" onClose={() => setTriage(false)} />}
      {list.truncated && <p className="warn">{vi.prs.truncated}</p>}
      <section>
        {list.prs.length === 0 ? <p className="muted">{prState === 'open' && !baseFilter && !wrongBaseOnly ? vi.prs.empty : tr('Không có pull request nào khớp bộ lọc.')}</p> : (
          <table>
            <thead><tr><th>{vi.prs.colNumber}</th><th>{vi.prs.colTitle}</th><th>{vi.prs.colStatus}</th><th>{vi.prs.colCi}</th><th>{vi.prs.colAge}</th><th>{vi.prs.colImpact}</th></tr></thead>
            <tbody>
              {list.prs.map((p) => (
                <tr key={p.number} aria-selected={picked === p.number}>
                  <td className="mono">#{p.number}</td>
                  <td><button type="button" className="link" aria-label={vi.prs.select(p.number)} onClick={() => setPicked(p.number)}>{p.title}</button>
                    <span className="muted small"> {p.author}</span></td>
                  <td><span className="kind" title={p.status}>{vi.prs.status[p.status] ?? p.status}</span></td>
                  <td className="mono small">{p.ci}</td>
                  <td className="muted small">{vi.prs.days(p.days_old)}</td>
                  <td className="mono">{p.nodes_affected}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {list.conflicts.length > 0 && (
        <section>
          <h3>{vi.prs.conflictsTitle}</h3>
          <p className="muted small">{vi.prs.conflictsHint}</p>
          {list.conflicts_truncated && <p className="warn">{vi.prs.conflictsTruncated}</p>}
          <ul className="report-list">
            {list.conflicts.map((c) => (
              <li key={`${c.a}-${c.b}`}>
                <b className="mono">{vi.prs.conflict(c.a, c.b)}</b>
                {c.files.length > 0 && <span className="mono muted small">{vi.prs.conflictFiles(c.files.join(', '))}</span>}
                {c.nodes > 0 && <span className="muted small">{vi.prs.conflictNodes(c.nodes)}</span>}
                {c.related > 0 && <span className="muted small">{vi.prs.conflictRelated(c.related)}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {picked != null && detailError && <CanvasState kind="error" message={msgText(detailError)} />}
      {picked != null && !detail && !detailError && <CanvasState kind="loading" message={vi.prs.detailLoading(picked)} />}
      {detail && <Review projectId={projectId} d={detail} onOpenNode={onOpenNode} />}
    </div>
  )
}
