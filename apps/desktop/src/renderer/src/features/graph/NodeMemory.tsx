import { useEffect, useState, type FormEvent } from 'react'
import type { GraphNode, MemoryItem, MemoryKind, MemoryQuery, MemoryRecall, SearchHit } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { errorMsg } from '../../shared/lib/errorText'

const KINDS: MemoryKind[] = ['lesson', 'decision', 'incident', 'owner']
const MAX_ANCHORS = 50

/** Mục "Ghi nhớ" của Inspector: bộ nhớ hai trục thời gian (W2.1), tìm ghi nhớ toàn dự án, neo nhiều nút, xác nhận/thay thế/xoá mềm và xem lịch sử. */
export function NodeMemory({ projectId, nodeId }: { projectId: string; nodeId: string }) {
  const [data, setData] = useState<MemoryRecall | null>(null)
  const [includeHistory, setIncludeHistory] = useState(false)
  const [searchDraft, setSearchDraft] = useState('')
  const [activeQuery, setActiveQuery] = useState('')
  const [kind, setKind] = useState<MemoryKind>('lesson')
  const [text, setText] = useState('')
  const [superseding, setSuperseding] = useState<MemoryItem | null>(null)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [extraNodes, setExtraNodes] = useState<GraphNode[]>([])
  const [anchorQuery, setAnchorQuery] = useState('')
  const [anchorHits, setAnchorHits] = useState<SearchHit[]>([])
  const [showAnchorPicker, setShowAnchorPicker] = useState(false)
  const [note, setNote] = useState<Message | null>(null)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    void reload
    let alive = true
    const req: MemoryQuery = activeQuery
      ? (includeHistory ? { q: activeQuery, includeHistory: true } : { q: activeQuery })
      : (includeHistory ? { node: nodeId, includeHistory: true } : { node: nodeId })
    window.nexgraph.memory.recall(projectId, req)
      .then((r) => alive && setData(r))
      .catch(() => alive && setData({ memories: [] }))
    return () => { alive = false }
  }, [projectId, nodeId, activeQuery, includeHistory, reload])

  useEffect(() => {
    void projectId
    void nodeId
    setNote(null)
    setText('')
    setSuperseding(null)
    setIncludeHistory(false)
    setExtraNodes([])
    setAnchorQuery('')
    setAnchorHits([])
    setShowAnchorPicker(false)
    setSearchDraft('')
    setActiveQuery('')
  }, [projectId, nodeId])

  useEffect(() => {
    const q = anchorQuery.trim()
    if (!showAnchorPicker || !q) {
      setAnchorHits([])
      return
    }
    let alive = true
    window.nexgraph.graph.search(projectId, q, { limit: 8 })
      .then((hits) => {
        if (!alive) return
        const existing = new Set([nodeId, ...extraNodes.map((n) => n.id)])
        setAnchorHits(hits.filter((h) => !existing.has(h.node.id)))
      })
      .catch(() => { if (alive) setAnchorHits([]) })
    return () => { alive = false }
  }, [projectId, nodeId, anchorQuery, showAnchorPicker, extraNodes])

  const submitSearch = (e: FormEvent) => {
    e.preventDefault()
    setActiveQuery(searchDraft.trim())
  }

  const clearSearch = () => {
    setSearchDraft('')
    setActiveQuery('')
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
    }
  }

  return (
    <section className="node-memory">
      <h4>{vi.memory.nodeTitle}</h4>
      <div className="memory-tabs" role="tablist" aria-label={tr('Chế độ xem ghi nhớ')}>
        <button type="button" role="tab" aria-selected={!includeHistory} onClick={() => setIncludeHistory(false)}>
          {tr('Hiện hành')}
        </button>
        <button type="button" role="tab" aria-selected={includeHistory} onClick={() => setIncludeHistory(true)}>
          {tr('Lịch sử')}
        </button>
      </div>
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
      {!activeQuery && data?.lesson && <p className="small">{vi.memory.nodeLesson[data.lesson.status]}</p>}
      {data && data.memories.length === 0 && (
        <p className="muted small">{activeQuery ? tr('Không tìm thấy ghi nhớ nào khớp.') : vi.memory.nodeEmpty}</p>
      )}
      {data && data.memories.length > 0 && (
        <ul>
          {data.memories.map((m) => {
            const needsReview = m.trang_thai === 'can_ra_lai' || m.needs_review === true
            const expired = m.trang_thai === 'het_hieu_luc'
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
        <textarea aria-label={vi.memory.textLabel} placeholder={tr('Ghi chú kiến trúc, quyết định hoặc lưu ý cho nút này…')} rows={2} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} />
        <button type="submit" disabled={!text.trim()}>{superseding ? tr('Lưu bản thay thế') : vi.memory.add}</button>
      </form>
      {note && <p role="status" className="small">{msgText(note)}</p>}
    </section>
  )
}
