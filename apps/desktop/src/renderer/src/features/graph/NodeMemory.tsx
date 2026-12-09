import { useEffect, useState, type FormEvent } from 'react'
import type { MemoryKind, MemoryRecall } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { errorMsg } from '../../shared/lib/errorText'

const KINDS: MemoryKind[] = ['lesson', 'decision', 'incident', 'owner']
/** Mục "Ghi nhớ" của Inspector: bài học từ đánh giá, ghi nhớ neo vào nút và ô thêm ghi nhớ tay. */
export function NodeMemory({ projectId, nodeId }: { projectId: string; nodeId: string }) {
  const [data, setData] = useState<MemoryRecall | null>(null)
  const [kind, setKind] = useState<MemoryKind>('lesson')
  const [text, setText] = useState('')
  const [note, setNote] = useState<Message | null>(null)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    void reload
    let alive = true
    window.nexgraph.memory.recall(projectId, { node: nodeId })
      .then((r) => alive && setData(r))
      .catch(() => alive && setData({ memories: [] }))
    return () => { alive = false }
  }, [projectId, nodeId, reload])
  useEffect(() => {
    void projectId
    void nodeId
    setNote(null)
    setText('')
  }, [projectId, nodeId])

  const add = async (e: FormEvent) => {
    e.preventDefault()
    setNote(null)
    try {
      const r = await window.nexgraph.memory.add(projectId, kind, text, [nodeId])
      if (!r.created) setNote(msg('Đã có ghi nhớ này.'))
      setText('')
      setReload((n) => n + 1)
    } catch (err) {
      setNote(msg('Không lưu được: {error}', { error: errorMsg(err) }))
    }
  }

  return (
    <section className="node-memory">
      <h4>{vi.memory.nodeTitle}</h4>
      {data?.lesson && <p className="small">{vi.memory.nodeLesson[data.lesson.status]}</p>}
      {data && data.memories.length === 0 && <p className="muted small">{vi.memory.nodeEmpty}</p>}
      {data && data.memories.length > 0 && (
        <ul>
          {data.memories.map((m) => (
            <li key={m.id}>
              <b>{vi.memory.kinds[m.kind]}</b>{m.outcome ? ` (${m.outcome === 'huu_ich' ? vi.memory.useful : m.outcome === 'ngo_cut' ? vi.memory.deadEnd : vi.memory.corrected})` : ''}: {m.text}
              {m.correction && <span className="muted"> → {m.correction}</span>}
              {m.missing_node_ids.length > 0 && <span className="muted small"> · {vi.memory.missingNodes(m.missing_node_ids.length)}</span>}
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={(e) => void add(e)}>
        <select aria-label={vi.memory.kindLabel} value={kind} onChange={(e) => setKind(e.target.value as MemoryKind)}>
          {KINDS.map((k) => <option key={k} value={k}>{vi.memory.kinds[k]}</option>)}
        </select>
        <textarea aria-label={vi.memory.textLabel} placeholder={tr('Ghi chú kiến trúc, quyết định hoặc lưu ý cho nút này…')} rows={2} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} />
        <button type="submit" disabled={!text.trim()}>{vi.memory.add}</button>
      </form>
      {note && <p role="status" className="small">{msgText(note)}</p>}
    </section>
  )
}
