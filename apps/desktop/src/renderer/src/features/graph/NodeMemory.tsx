import type { GraphNode, MemoryItem, MemoryKind, MemoryQuery, MemoryRecall, SearchHit } from '@nexgraph/contracts/graph-types'
import type { AnchorAnnotation } from '@nexgraph/contracts/m3-analysis'
import { type CSSProperties, type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatDate } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { type LineAnnotationBridge, LineAnnotationGutter } from './LineAnnotationGutter'

const KINDS: MemoryKind[] = ['lesson', 'decision', 'incident', 'owner']
const MAX_ANCHORS = 50
const NON_FILE_ANNOTATION_KINDS = new Set<string>(['repository', 'directory', 'folder', 'community'])

function normalizeAnnotatableRelPath(
  relPath: string | null | undefined,
  nodeId: string,
  nodeKind?: string
): string | null {
  if (nodeKind && NON_FILE_ANNOTATION_KINDS.has(nodeKind)) return null
  let candidate = relPath?.trim() ?? ''
  if (!candidate) {
    const idx = nodeId.indexOf('#')
    if (idx > 0 && nodeId.slice(0, idx).includes('.')) {
      candidate = nodeId.slice(0, idx)
    }
  }
  const cleaned = candidate.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!cleaned || cleaned === 'unknown' || cleaned.startsWith('/')) return null
  if (cleaned.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return null
  return cleaned
}

function toEpochSeconds(dateStr: string): number | null {
  const trimmed = dateStr.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null
}

function formatEpochShort(ts: number | null | undefined): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
  const ms = ts < 1_000_000_000_000 ? ts * 1000 : ts
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return String(ts)
  return formatDate(d, { year: 'numeric', month: '2-digit', day: '2-digit' })
}

const metaChipStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '1px 6px',
  border: '1px solid var(--color-border)',
  borderRadius: 999,
  background: 'var(--panel)',
  color: 'var(--color-muted)',
  fontSize: 10.5,
  whiteSpace: 'nowrap'
}

/** Mục "Ghi nhớ" của Inspector: bộ nhớ hai trục thời gian (`as_of × known_at`), tìm ghi nhớ toàn dự án, neo nhiều nút, ghi chú neo dòng (H06), xác nhận/thay thế/xoá mềm và xem lịch sử. */
export function NodeMemory({
  projectId,
  nodeId,
  nodeKind,
  relPath,
  line = 1,
  onJumpToLine
}: {
  projectId: string
  nodeId: string
  nodeKind?: GraphNode['kind']
  relPath?: string | null
  line?: number
  onJumpToLine?: (relPath: string, line: number) => void
}) {
  const [data, setData] = useState<MemoryRecall | null>(null)
  const [recallError, setRecallError] = useState<Message | null>(null)
  const [tab, setTab] = useState<'active' | 'history' | 'annotations'>('active')
  const [searchDraft, setSearchDraft] = useState('')
  const [activeQuery, setActiveQuery] = useState('')
  const [kind, setKind] = useState<MemoryKind>('lesson')
  const [text, setText] = useState('')
  const [superseding, setSuperseding] = useState<MemoryItem | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [extraNodes, setExtraNodes] = useState<GraphNode[]>([])
  const [anchorQuery, setAnchorQuery] = useState('')
  const [anchorHits, setAnchorHits] = useState<SearchHit[]>([])
  const [showAnchorPicker, setShowAnchorPicker] = useState(false)
  const [note, setNote] = useState<Message | null>(null)
  const [reload, setReload] = useState(0)

  // H07: hai trục thời gian as_of (Hiệu lực) × known_at (Thời điểm biết)
  const [biTemporalOpen, setBiTemporalOpen] = useState(false)
  const [asOfDraft, setAsOfDraft] = useState('')
  const [knownAtDraft, setKnownAtDraft] = useState('')
  const [appliedAsOf, setAppliedAsOf] = useState<number | null>(null)
  const [appliedKnownAt, setAppliedKnownAt] = useState<number | null>(null)
  const noteInputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const onFocusMemory = () => {
      setTab('active')
      requestAnimationFrame(() => {
        noteInputRef.current?.focus()
      })
    }
    window.addEventListener('nexgraph:graph-focus-memory', onFocusMemory)
    return () => window.removeEventListener('nexgraph:graph-focus-memory', onFocusMemory)
  }, [])

  const includeHistory = tab === 'history'

  useEffect(() => {
    void reload
    if (tab === 'annotations') return
    let alive = true
    const req: MemoryQuery = activeQuery
      ? (includeHistory ? { q: activeQuery, includeHistory: true } : { q: activeQuery })
      : (includeHistory ? { node: nodeId, includeHistory: true } : { node: nodeId })
    if (appliedAsOf !== null) req.as_of = appliedAsOf
    if (appliedKnownAt !== null) req.known_at = appliedKnownAt

    setRecallError(null)
    window.nexgraph.memory.recall(projectId, req)
      .then((r) => {
        if (!alive) return
        setData(r)
        setRecallError(null)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setData({ memories: [] })
        setRecallError(errorMsg(err))
      })
    return () => { alive = false }
  }, [projectId, nodeId, activeQuery, includeHistory, tab, appliedAsOf, appliedKnownAt, reload])

  useEffect(() => {
    void projectId
    void nodeId
    setNote(null)
    setRecallError(null)
    setText('')
    setSuperseding(null)
    setTab('active')
    setExtraNodes([])
    setAnchorQuery('')
    setAnchorHits([])
    setShowAnchorPicker(false)
    setSearchDraft('')
    setActiveQuery('')
    setBiTemporalOpen(false)
    setAsOfDraft('')
    setKnownAtDraft('')
    setAppliedAsOf(null)
    setAppliedKnownAt(null)
  }, [projectId, nodeId])

  useEffect(() => {
    const q = anchorQuery.trim()
    if (!showAnchorPicker || !q) {
      setAnchorHits([])
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      window.nexgraph.graph.search(projectId, q, { limit: 8 })
        .then((hits) => {
          if (!alive) return
          const existing = new Set([nodeId, ...extraNodes.map((n) => n.id)])
          setAnchorHits(hits.filter((h) => !existing.has(h.node.id)))
        })
        .catch(() => { if (alive) setAnchorHits([]) })
    }, 200)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [projectId, nodeId, anchorQuery, showAnchorPicker, extraNodes])

  const submitSearch = (e: FormEvent) => {
    e.preventDefault()
    setActiveQuery(searchDraft.trim())
  }

  const clearSearch = () => {
    setSearchDraft('')
    setActiveQuery('')
  }

  const applyBiTemporalFilter = (e: FormEvent) => {
    e.preventDefault()
    setAppliedAsOf(toEpochSeconds(asOfDraft))
    setAppliedKnownAt(toEpochSeconds(knownAtDraft))
  }

  const resetBiTemporalFilter = () => {
    setAsOfDraft('')
    setKnownAtDraft('')
    setAppliedAsOf(null)
    setAppliedKnownAt(null)
  }

  const addAnchor = (node: GraphNode) => {
    if (node.id === nodeId || extraNodes.some((n) => n.id === node.id)) return
    if (extraNodes.length + 1 >= MAX_ANCHORS) return
    setExtraNodes((prev) => [...prev, node])
    setAnchorQuery('')
    setAnchorHits([])
  }

  const removeAnchor = (id: string) => {
    setExtraNodes((prev) => prev.filter((n) => n.id !== id))
  }

  const confirmValid = async (m: MemoryItem) => {
    setBusyId(m.id)
    setNote(null)
    try {
      await window.nexgraph.memory.update(projectId, m.id, { confirm: true, trang_thai: 'hieu_luc' })
      setNote(msg('Đã xác nhận ghi nhớ vẫn đúng ở commit hiện tại.'))
      setReload((n) => n + 1)
    } catch (err) {
      setNote(msg('Không cập nhật được: {error}', { error: errorMsg(err) }))
    } finally {
      setBusyId(null)
    }
  }

  const startSupersede = (m: MemoryItem) => {
    setSuperseding(m)
    if (m.kind !== 'danh_gia') setKind(m.kind)
    setText(m.text)
    setNote(null)
  }

  const softDelete = async (m: MemoryItem) => {
    setBusyId(m.id)
    setNote(null)
    try {
      await window.nexgraph.memory.remove(projectId, m.id)
      setNote(msg('Đã chuyển ghi nhớ sang hết hiệu lực.'))
      setReload((n) => n + 1)
    } catch (err) {
      setNote(msg('Không xoá được: {error}', { error: errorMsg(err) }))
    } finally {
      setBusyId(null)
    }
  }

  const add = async (e: FormEvent) => {
    e.preventDefault()
    if (submitting || !text.trim()) return
    setSubmitting(true)
    setNote(null)
    const nodeIds = [nodeId, ...extraNodes.map((n) => n.id)]
    try {
      const r = superseding
        ? await window.nexgraph.memory.add(projectId, kind, text, nodeIds, { supersedesId: superseding.id })
        : await window.nexgraph.memory.add(projectId, kind, text, nodeIds)
      if (!r.created) setNote(msg('Đã có ghi nhớ này.'))
      else if (superseding) setNote(msg('Đã tạo bản ghi mới thay thế ghi nhớ #{id}.', { id: superseding.id }))
      setText('')
      setSuperseding(null)
      setExtraNodes([])
      setShowAnchorPicker(false)
      setReload((n) => n + 1)
    } catch (err) {
      setNote(msg('Không lưu được: {error}', { error: errorMsg(err) }))
    } finally {
      setSubmitting(false)
    }
  }

  const derivedRelPath = useMemo(
    () => normalizeAnnotatableRelPath(relPath, nodeId, nodeKind),
    [relPath, nodeId, nodeKind]
  )

  const loadNodeAnnotations = useCallback(
    async (
      pid: string,
      opts: { relPath?: string; nodeId?: string; includePrivate?: boolean }
    ): Promise<AnchorAnnotation[]> => {
      const bridge =
        typeof window !== 'undefined' ? (window.nexgraph as unknown as LineAnnotationBridge | undefined) : undefined
      const listApi = bridge?.memory?.annotationsList
      if (listApi) {
        const items = await listApi(pid, { nodeId, includePrivate: opts.includePrivate ?? true })
        return Array.isArray(items) ? items : []
      }
      const r = await window.nexgraph.memory.recall(pid, { node: nodeId, scope: 'annotations' })
      return Array.isArray(r.annotations) ? (r.annotations as unknown as AnchorAnnotation[]) : []
    },
    [nodeId]
  )

  const hasBiTemporalActive = appliedAsOf !== null || appliedKnownAt !== null

  return (
    <section className="node-memory">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <h4>{vi.memory.nodeTitle}</h4>
        {tab !== 'annotations' && (
          <button
            type="button"
            className="link small"
            aria-expanded={biTemporalOpen}
            onClick={() => setBiTemporalOpen((v) => !v)}
          >
            {tr('Mốc 2 trục')}
          </button>
        )}
      </div>

      <div className="memory-tabs" role="tablist" aria-label={tr('Chế độ xem ghi nhớ')}>
        <button type="button" role="tab" aria-selected={tab === 'active'} onClick={() => setTab('active')}>
          {tr('Hiện hành')}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'history'} onClick={() => setTab('history')}>
          {tr('Lịch sử')}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'annotations'} onClick={() => setTab('annotations')}>
          {tr('Ghi chú dòng')}
        </button>
      </div>

      {tab === 'annotations' ? (
        derivedRelPath ? (
          <LineAnnotationGutter
            key={`${projectId}:${nodeId}`}
            projectId={projectId}
            relPath={derivedRelPath}
            line={line}
            nodeId={nodeId}
            onLoadAnnotations={loadNodeAnnotations}
            onJumpToLine={onJumpToLine}
          />
        ) : (
          <p className="muted small" style={{ margin: 0 }}>
            {tr('Ghi chú dòng chỉ áp dụng cho nút gắn với tệp mã nguồn. Hãy chọn một tệp hoặc ký hiệu để xem và tạo ghi chú dòng.')}
          </p>
        )
      ) : (
        <>
          {biTemporalOpen && (
            <form
              onSubmit={applyBiTemporalFilter}
              aria-label={tr('Bộ lọc hai trục thời gian')}
              style={{
                display: 'grid',
                gap: 6,
                marginBottom: 8,
                padding: 8,
                border: '1px solid var(--color-border)',
                borderRadius: 6,
                background: 'var(--panel)'
              }}
            >
              <label style={{ display: 'grid', gap: 2, fontSize: 11.5 }}>
                <span>{tr('Hiệu lực tại (as_of)')}</span>
                <input
                  type="date"
                  aria-label={tr('Hiệu lực tại (as_of)')}
                  value={asOfDraft}
                  onChange={(e) => setAsOfDraft(e.target.value)}
                />
              </label>
              <label style={{ display: 'grid', gap: 2, fontSize: 11.5 }}>
                <span>{tr('Thời điểm biết (known_at)')}</span>
                <input
                  type="date"
                  aria-label={tr('Thời điểm biết (known_at)')}
                  value={knownAtDraft}
                  onChange={(e) => setKnownAtDraft(e.target.value)}
                />
              </label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <button type="submit" className="small">
                  {tr('Áp dụng mốc')}
                </button>
                {hasBiTemporalActive && (
                  <button type="button" className="link small" onClick={resetBiTemporalFilter}>
                    {tr('Xoá mốc thời gian')}
                  </button>
                )}
              </div>
            </form>
          )}

          {hasBiTemporalActive && (
            <p className="muted small" role="status">
              {tr('Đang lọc hai trục: as_of={asOf} · known_at={knownAt}', {
                asOf: appliedAsOf != null ? formatEpochShort(appliedAsOf) : tr('Mọi lúc'),
                knownAt: appliedKnownAt != null ? formatEpochShort(appliedKnownAt) : tr('Mọi lúc')
              })}
            </p>
          )}

          <form className="memory-search-form" onSubmit={submitSearch}>
            <input
              type="search"
              aria-label={tr('Tìm ghi nhớ toàn dự án')}
              placeholder={tr('Tìm ghi nhớ toàn dự án…')}
              value={searchDraft}
              onChange={(e) => {
                setSearchDraft(e.target.value)
                if (e.target.value === '' && activeQuery) setActiveQuery('')
              }}
            />
            <button type="submit" disabled={!searchDraft.trim()}>{tr('Tìm')}</button>
            {activeQuery && <button type="button" className="link" onClick={clearSearch}>{tr('Xoá lọc')}</button>}
          </form>
          {activeQuery && (
            <p className="muted small">
              {tr('Kết quả ghi nhớ toàn dự án cho “{query}”', { query: activeQuery })}
            </p>
          )}
          {recallError && (
            <p role="alert" className="error small">{msgText(recallError)}</p>
          )}
          {!activeQuery && data?.lesson && <p className="small">{vi.memory.nodeLesson[data.lesson.status]}</p>}
          {data && data.memories.length === 0 && !recallError && (
            <p className="muted small">{activeQuery ? tr('Không tìm thấy ghi nhớ nào khớp.') : vi.memory.nodeEmpty}</p>
          )}
          {data && data.memories.length > 0 && (
            <ul>
              {data.memories.map((m) => {
                const needsReview = m.trang_thai === 'can_ra_lai' || m.needs_review === true
                const expired = m.trang_thai === 'het_hieu_luc'
                const validAtText = formatEpochShort(m.valid_at)
                const knownAtText = formatEpochShort(m.created_at)
                return (
                  <li key={m.id}>
                    <b>{vi.memory.kinds[m.kind]}</b>
                    {m.outcome ? ` (${m.outcome === 'huu_ich' ? vi.memory.useful : m.outcome === 'ngo_cut' ? vi.memory.deadEnd : vi.memory.corrected})` : ''}: {m.text}
                    {m.correction && <span className="muted"> → {m.correction}</span>}
                    {needsReview && <> <span className="memory-review-badge">{tr('Cần rà lại (mã đã đổi)')}</span></>}
                    {expired && <> <span className="memory-expired-badge">{tr('Hết hiệu lực')}</span></>}
                    {m.valid_from_commit && <span className="mono muted small"> · {m.valid_from_commit.slice(0, 7)}</span>}
                    {m.superseded_by != null && <span className="muted small"> · {tr('Thay bởi #{id}', { id: m.superseded_by })}</span>}
                    {m.node_ids.length > 1 && <span className="muted small"> · {tr('{n} nút neo', { n: m.node_ids.length })}</span>}
                    {m.missing_node_ids.length > 0 && <span className="muted small"> · {vi.memory.missingNodes(m.missing_node_ids.length)}</span>}
                    {(m.valid_at !== undefined || knownAtText) && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 3 }}>
                        {m.valid_at !== undefined && (
                          <span style={metaChipStyle}>
                            {validAtText
                              ? tr('Hiệu lực: {date}', { date: validAtText })
                              : tr('Hiệu lực: Chưa xác định')}
                          </span>
                        )}
                        {knownAtText && (
                          <span style={metaChipStyle}>
                            {tr('Biết lúc: {date}', { date: knownAtText })}
                          </span>
                        )}
                      </div>
                    )}
                    {!expired && (
                      <div className="memory-item-actions">
                        {needsReview && (
                          <button type="button" className="link small" disabled={busyId === m.id} onClick={() => void confirmValid(m)}>
                            {tr('Xác nhận vẫn đúng')}
                          </button>
                        )}
                        <button type="button" className="link small" disabled={busyId === m.id} onClick={() => startSupersede(m)}>
                          {tr('Thay thế')}
                        </button>
                        <button type="button" className="link small" aria-label={tr('Xoá ghi nhớ #{id}', { id: m.id })} disabled={busyId === m.id} onClick={() => void softDelete(m)}>
                          {tr('Xoá')}
                        </button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
          <form onSubmit={(e) => void add(e)}>
            {superseding && (
              <div className="memory-supersede-banner" role="status">
                <span>{tr('Đang tạo bản mới thay thế ghi nhớ #{id}', { id: superseding.id })}</span>
                <button type="button" className="link small" onClick={() => { setSuperseding(null); setText('') }}>{tr('Huỷ thay thế')}</button>
              </div>
            )}
            <select aria-label={vi.memory.kindLabel} value={kind} onChange={(e) => setKind(e.target.value as MemoryKind)}>
              {KINDS.map((k) => <option key={k} value={k}>{vi.memory.kinds[k]}</option>)}
            </select>
            <div className="memory-anchors">
              <button type="button" className="link small" onClick={() => setShowAnchorPicker((v) => !v)}>
                {showAnchorPicker ? tr('Ẩn chọn nút neo') : tr('+ Neo thêm nút')}
              </button>
              {extraNodes.length > 0 && (
                <div className="memory-anchor-chips" role="list" aria-label={tr('Các nút được neo thêm')}>
                  {extraNodes.map((n) => (
                    <span key={n.id} role="listitem" className="memory-anchor-chip">
                      <span className="mono">{n.label}</span>
                      <button type="button" aria-label={tr('Bỏ neo {label}', { label: n.label })} onClick={() => removeAnchor(n.id)}>×</button>
                    </span>
                  ))}
                </div>
              )}
              {showAnchorPicker && (
                <div className="memory-anchor-picker">
                  <input
                    type="search"
                    aria-label={tr('Tìm nút để neo thêm')}
                    placeholder={tr('Tìm symbol để neo cùng…')}
                    value={anchorQuery}
                    onChange={(e) => setAnchorQuery(e.target.value)}
                  />
                  {anchorHits.length > 0 && (
                    <ul className="memory-anchor-hits">
                      {anchorHits.map(({ node }) => (
                        <li key={node.id}>
                          <button type="button" className="link" onClick={() => addAnchor(node)}>
                            {node.label}{node.file ? ` (${node.file})` : ''}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
            <textarea ref={noteInputRef} aria-label={vi.memory.textLabel} placeholder={tr('Ghi chú kiến trúc, quyết định hoặc lưu ý cho nút này…')} rows={2} maxLength={4000} disabled={submitting} value={text} onChange={(e) => setText(e.target.value)} />
            <button type="submit" disabled={submitting || !text.trim()}>{superseding ? tr('Lưu bản thay thế') : vi.memory.add}</button>
          </form>
          {note && <p role="status" className="small">{msgText(note)}</p>}
        </>
      )}
    </section>
  )
}
