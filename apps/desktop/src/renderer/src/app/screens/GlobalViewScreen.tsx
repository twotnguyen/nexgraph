import { useEffect, useMemo, useRef, useState } from 'react'
import type { GlobalGraph, GlobalSearchHit } from '@nexgraph/contracts/graph-types'
import { GraphCanvas } from '../../features/graph/GraphCanvas'
import { kindLabel } from '../../features/graph/kindStyle'
import { Icon } from '../../shared/ui/icons'
import { tr, vi } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import './global-view.css'
import { errorMsg } from '../../shared/lib/errorText'

const LIMIT = 300 // overlay xếp lớp bằng ELK: giữ đồ thị gộp vừa phải

interface Props {
  projectIds: string[]
  onBack: () => void
}

/** "Xem chung" (W8): đồ thị gộp chỉ đọc của nhiều dự án trong graph chung, tìm kiếm chung và xuất graph.json gộp. */
export function GlobalViewScreen({ projectIds, onBack }: Props) {
  const [graph, setGraph] = useState<GlobalGraph | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<GlobalSearchHit[] | null>(null)
  const [focus, setFocus] = useState<string | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)
  const [exporting, setExporting] = useState(false)
  const key = projectIds.join(',')
  const projectIdsRef = useRef(projectIds)
  projectIdsRef.current = projectIds

  useEffect(() => {
    void key
    let alive = true
    setGraph(null)
    setError(null)
    window.nexgraph.globalGraph.graph(projectIdsRef.current, LIMIT).then(
      (g) => { if (alive) setGraph(g) },
      (err: unknown) => { if (alive) setError(errorMsg(err)) })
    return () => { alive = false }
  }, [key])

  async function search() {
    if (!q.trim()) return
    setError(null)
    try {
      const found = await window.nexgraph.globalGraph.search(q.trim(), 50, projectIds)
      setHits(found.filter((h) => projectIds.includes(h.project_id)))
    } catch (err) {
      setError(errorMsg(err))
    }
  }

  async function exportMerged() {
    setExporting(true)
    setError(null)
    try {
      const r = await window.nexgraph.globalGraph.export(projectIds)
      if (r) setNotice(msg('Đã xuất {file}', { file: r.files[0] }))
    } catch (err) {
      setError(errorMsg(err))
    } finally {
      setExporting(false)
    }
  }

  async function copyGlobalMcp() {
    setError(null)
    try {
      const { stdio } = await window.nexgraph.mcp.globalConfig()
      await navigator.clipboard.writeText(stdio)
      setNotice(msg('Đã sao chép cấu hình MCP toàn cục (--global --data-dir)'))
    } catch (err) {
      setError(errorMsg(err))
    }
  }

  // Cùng một đối tượng giữa các lần vẽ: GraphCanvas xếp lại bố cục mỗi khi overlay đổi.
  const overlay = useMemo(() => graph && { nodes: graph.nodes, edges: graph.edges }, [graph])
  const names = graph?.projects.map((p) => p.name).join(', ')
  const cross = graph?.edges.filter((e) => e.cross_repo).length ?? 0
  return (
    <main className="screen global-wu">
      <header className="global-head">
        <button type="button" className="global-back" onClick={onBack}>{vi.globalGraph.back}</button>
        <Icon name="graph" size={14} />
        <h1>{vi.globalGraph.view}</h1>
        <span className="global-names" title={names}>{names ? `${names} · ${vi.globalGraph.readOnly}` : vi.globalGraph.readOnly}</span>
        <span className="global-count">{graph ? vi.globalGraph.crossEdges(cross) : vi.globalGraph.loading}</span>
        <button type="button" className="global-export" onClick={() => void copyGlobalMcp()}>
          <Icon name="plug" size={14} /> {tr('Sao chép cấu hình MCP toàn cục (--global --data-dir)')}
        </button>
        <button type="button" className="global-export" disabled={exporting || !graph} onClick={() => void exportMerged()}>
          <Icon name="export" size={14} /> {vi.globalGraph.export}
        </button>
      </header>
      <div className="global-body">
        <aside className="global-side">
          <form role="search" onSubmit={(e) => { e.preventDefault(); void search() }}>
            <label className="global-search"><Icon name="search" size={14} />
              <input type="search" aria-label={vi.globalGraph.search} placeholder={vi.globalGraph.searchPlaceholder}
                value={q} onChange={(e) => setQ(e.target.value)} />
            </label>
          </form>
          {error && <p role="alert" className="inline-message error">{msgText(error)}</p>}
          {notice && <p role="status" className="inline-message">{msgText(notice)}</p>}
          {graph?.truncated && <p className="global-note">{vi.globalGraph.truncated}</p>}
          {graph && graph.skipped.length > 0 && <p className="global-note">{vi.globalGraph.skipped(graph.skipped.length)}</p>}
          {hits && hits.length === 0 && <p className="global-note">{vi.globalGraph.noHits}</p>}
          {hits && hits.length > 0 && (
            <ul className="global-hits">
              {hits.map((h) => {
                const id = `${h.project_id}::${h.node.id}`
                return (
                  <li key={id}>
                    <button type="button" aria-current={focus === id || undefined} onClick={() => setFocus(id)}>
                      <b>{h.node.label}</b>
                      <span className="mono">{h.project_name} · {h.node.file ?? kindLabel(h.node.kind)}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </aside>
        <div className="global-canvas">
          {overlay && <GraphCanvas projectId={key} startNodeId="" overlay={overlay}
            highlights={focus ? { [focus]: 'current' } : undefined} />}
        </div>
      </div>
    </main>
  )
}
