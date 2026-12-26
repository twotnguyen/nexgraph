import { useEffect, useMemo, useRef, useState } from 'react'
import type { GlobalGraph, GlobalSearchHit, MapEdge, MapNode } from '@nexgraph/contracts/graph-types'
import { GraphCanvas } from '../../features/graph/GraphCanvas'
import { GlobalContractsPanel } from '../../features/graph/GlobalContractsPanel'
import { kindLabel } from '../../features/graph/kindStyle'
import { SigmaView } from '../../features/map/SigmaView'
import { Icon } from '../../shared/ui/icons'
import { breakablePath } from '../../shared/ui/ViewShell'
import { tr, vi } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import './global-view.css'
import { errorMsg } from '../../shared/lib/errorText'

const FALLBACK_ELK_LIMIT = 300
const isHttpType = (t: string): boolean => t === 'HTTP_CALLS' || t === 'HANDLES'

interface Props {
  projectIds: string[]
  onBack: () => void
}

/** "Xem chung" (W8 + Wave 2 2D): đồ thị gộp đa kho WebGL Sigma (không giới hạn 300 nút), nổi bật cạnh HTTP_CALLS/HANDLES xuyên repo. */
export function GlobalViewScreen({ projectIds, onBack }: Props) {
  const [graph, setGraph] = useState<GlobalGraph | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<GlobalSearchHit[] | null>(null)
  const [focus, setFocus] = useState<string | null>(null)
  const [selectedEdge, setSelectedEdge] = useState<{ source: string; target: string } | null>(null)
  const [crossOnly, setCrossOnly] = useState(false)
  const [httpOnly, setHttpOnly] = useState(false)
  const [webglUnsupported, setWebglUnsupported] = useState(false)
  const [globalTab, setGlobalTab] = useState<'graph' | 'contracts'>('graph')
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
    setFocus(null)
    setSelectedEdge(null)
    window.nexgraph.globalGraph.graph(projectIdsRef.current).then(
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

  const projectNames = useMemo(() => new Map((graph?.projects ?? []).map((p) => [p.project_id, p.name])), [graph])
  const projectIndex = useMemo(() => new Map((graph?.projects ?? []).map((p, idx) => [p.project_id, idx])), [graph])

  const mapNodes = useMemo<MapNode[]>(() => {
    if (!graph) return []
    return graph.nodes.map((n) => ({
      id: n.id,
      label: n.label,
      kind: 'file',
      files: 1,
      symbols: 1,
      community: projectIndex.get(n.project_id) ?? null,
      drillable: false
    }))
  }, [graph, projectIndex])

  const aggregatedEdges = useMemo(() => {
    if (!graph) return { all: [] as MapEdge[], filtered: [] as MapEdge[] }
    const pack = (edges: typeof graph.edges): MapEdge[] => {
      const byPair = new Map<string, MapEdge>()
      for (const e of edges) {
        const k = `${e.source}\0${e.target}`
        const existing = byPair.get(k)
        if (existing) {
          existing.weight += 1
          existing.types[e.type] = (existing.types[e.type] ?? 0) + 1
        } else {
          byPair.set(k, { source: e.source, target: e.target, weight: 1, types: { [e.type]: 1 } })
        }
      }
      return [...byPair.values()]
    }
    const all = pack(graph.edges)
    const filteredRaw = graph.edges.filter((e) => {
      if (crossOnly && !e.cross_repo) return false
      if (httpOnly && !isHttpType(e.type)) return false
      return true
    })
    return { all, filtered: crossOnly || httpOnly ? pack(filteredRaw) : all }
  }, [graph, crossOnly, httpOnly])

  const fallbackOverlay = useMemo(() => {
    if (!graph) return null
    const kept = graph.nodes.slice(0, FALLBACK_ELK_LIMIT)
    const keptIds = new Set(kept.map((n) => n.id))
    const edges = graph.edges.filter((e) => keptIds.has(e.source) && keptIds.has(e.target) && (!crossOnly || e.cross_repo) && (!httpOnly || isHttpType(e.type)))
    return { nodes: kept, edges }
  }, [graph, crossOnly, httpOnly])

  const focusedNode = useMemo(
    () => (focus && graph ? graph.nodes.find((n) => n.id === focus || `${n.project_id}::${n.id}` === focus) ?? null : null),
    [focus, graph]
  )
  const focusedEdgeDetails = useMemo(() => {
    if (!selectedEdge || !graph) return []
    return graph.edges.filter((e) => e.source === selectedEdge.source && e.target === selectedEdge.target)
  }, [selectedEdge, graph])

  const names = graph?.projects.map((p) => p.name).join(', ')
  const cross = graph?.edges.filter((e) => e.cross_repo).length ?? 0
  const httpCount = graph?.edges.filter((e) => isHttpType(e.type)).length ?? 0
  return (
    <main className="screen global-wu">
      <header
        className="global-head"
        style={{ flexWrap: 'wrap', gap: '6px 8px', padding: '4px 8px' }}
      >
        <button type="button" className="global-back" style={{ whiteSpace: 'nowrap' }} onClick={onBack}>{vi.globalGraph.back}</button>
        <Icon name="graph" size={14} />
        <h1 style={{ whiteSpace: 'nowrap' }}>{vi.globalGraph.view}</h1>
        <span className="global-names" style={{ flex: '1 1 140px', minWidth: 0 }} title={names}>{names ? `${names} · ${vi.globalGraph.readOnly}` : vi.globalGraph.readOnly}</span>
        {graph && (
          <span className="global-count" style={{ whiteSpace: 'nowrap' }}>
            {tr('{n} nút', { n: formatNumber(graph.nodes.length) })} · {vi.globalGraph.crossEdges(cross)}
          </span>
        )}
        {!graph && <span className="global-count" style={{ whiteSpace: 'nowrap' }}>{vi.globalGraph.loading}</span>}
        {httpCount > 0 && (
          <span className="global-http-badge" style={{ whiteSpace: 'nowrap' }}>{tr('{n} cạnh HTTP', { n: formatNumber(httpCount) })}</span>
        )}
        <div
          className="global-tabs"
          role="tablist"
          aria-label={tr('Chế độ Xem chung')}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
        >
          <button
            type="button"
            role="tab"
            className="global-export"
            aria-selected={globalTab === 'graph'}
            style={{
              whiteSpace: 'nowrap',
              ...(globalTab === 'graph'
                ? { background: 'var(--accent-soft)', color: 'var(--blue)', fontWeight: 600 }
                : {})
            }}
            onClick={() => setGlobalTab('graph')}
          >
            {tr('Đồ thị liên repo')}
          </button>
          <button
            type="button"
            role="tab"
            className="global-export"
            aria-selected={globalTab === 'contracts'}
            style={{
              whiteSpace: 'nowrap',
              ...(globalTab === 'contracts'
                ? { background: 'var(--accent-soft)', color: 'var(--blue)', fontWeight: 600 }
                : {})
            }}
            onClick={() => setGlobalTab('contracts')}
          >
            {tr('Hợp đồng liên repo')}
          </button>
        </div>
        <button type="button" className="global-export" style={{ whiteSpace: 'nowrap' }} onClick={() => void copyGlobalMcp()}>
          <Icon name="plug" size={14} /> {tr('Sao chép cấu hình MCP toàn cục (--global --data-dir)')}
        </button>
        <button type="button" className="global-export" style={{ whiteSpace: 'nowrap' }} disabled={exporting || !graph} onClick={() => void exportMerged()}>
          <Icon name="export" size={14} /> {vi.globalGraph.export}
        </button>
      </header>
      {globalTab === 'contracts' ? (
        <div className="global-body global-contracts-body" style={{ flexDirection: 'column', overflow: 'auto', padding: 12, gap: 8, minWidth: 0 }}>
          {error && <p role="alert" className="inline-message error">{msgText(error)}</p>}
          {notice && <p role="status" className="inline-message">{msgText(notice)}</p>}
          <GlobalContractsPanel
            projectIds={projectIds}
            projectNames={projectNames}
            onSelectContract={(item) => {
              const pid = item.provider_project_id
              if (pid && graph) {
                const candidate =
                  graph.nodes.find((n) => n.project_id === pid && (n.label === item.path || n.label.includes(item.path))) ??
                  graph.nodes.find((n) => n.project_id === pid)
                if (candidate) {
                  setFocus(`${pid}::${candidate.id}`)
                  setGlobalTab('graph')
                }
              }
            }}
            onAskContract={(item) => {
              setNotice(msg('Hợp đồng {label} ({protocol})', {
                label: item.path || item.id,
                protocol: item.protocol
              }))
            }}
          />
        </div>
      ) : (
      <div className="global-body">
        <aside className="global-side">
          <form role="search" onSubmit={(e) => { e.preventDefault(); void search() }}>
            <label className="global-search"><Icon name="search" size={14} />
              <input type="search" aria-label={vi.globalGraph.search} placeholder={vi.globalGraph.searchPlaceholder}
                value={q} onChange={(e) => setQ(e.target.value)} />
            </label>
          </form>
          <div className="global-filters" role="group" aria-label={tr('Lọc cạnh đồ thị chung')}>
            <label className="small">
              <input type="checkbox" checked={crossOnly} onChange={(e) => setCrossOnly(e.target.checked)} />
              {' '}{tr('Chỉ cạnh liên repo')}
            </label>
            <label className="small">
              <input type="checkbox" checked={httpOnly} onChange={(e) => setHttpOnly(e.target.checked)} />
              {' '}{tr('Chỉ cạnh HTTP')}
            </label>
          </div>
          {error && <p role="alert" className="inline-message error">{msgText(error)}</p>}
          {notice && <p role="status" className="inline-message">{msgText(notice)}</p>}
          {graph?.truncated && <p className="global-note">{vi.globalGraph.truncated}</p>}
          {graph && graph.skipped.length > 0 && <p className="global-note">{vi.globalGraph.skipped(graph.skipped.length)}</p>}
          {focusedNode && (
            <section className="global-detail" aria-label={tr('Chi tiết nút đang chọn')}>
              <b>{focusedNode.label}</b>
              <span className="muted small">
                {projectNames.get(focusedNode.project_id) ?? focusedNode.project_id} · {kindLabel(focusedNode.kind)}
              </span>
              {focusedNode.file && (
                <span className="mono muted small global-detail-path" title={`${focusedNode.file}${focusedNode.line_start ? `:${focusedNode.line_start}` : ''}`}>
                  {breakablePath(focusedNode.file)}{focusedNode.line_start ? `:${focusedNode.line_start}` : ''}
                </span>
              )}
            </section>
          )}
          {focusedEdgeDetails.length > 0 && (
            <section className="global-detail" aria-label={tr('Chi tiết cạnh đang chọn')}>
              {focusedEdgeDetails.map((e) => (
                <div key={`${e.id}:${e.type}`} className="global-edge-row">
                  <span className={isHttpType(e.type) ? 'flow-http-badge' : 'kind'}>
                    {isHttpType(e.type) ? `HTTP · ${e.type}` : e.type}
                  </span>
                  {e.cross_repo && <span className="muted small">{tr('Liên repo')}</span>}
                </div>
              ))}
            </section>
          )}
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
          {graph && !webglUnsupported && (
            <SigmaView
              nodes={mapNodes}
              edges={aggregatedEdges.all}
              visibleEdges={aggregatedEdges.filtered}
              focusNodeId={focus}
              onNodeClick={(id) => { setFocus(id); setSelectedEdge(null) }}
              onEdgeClick={(source, target) => setSelectedEdge({ source, target })}
              onStageClick={() => { setFocus(null); setSelectedEdge(null) }}
              onUnsupported={() => setWebglUnsupported(true)}
            />
          )}
          {graph && webglUnsupported && fallbackOverlay && (
            <GraphCanvas
              projectId={key}
              startNodeId=""
              overlay={fallbackOverlay}
              highlights={focus ? { [focus]: 'current' } : undefined}
            />
          )}
        </div>
      </div>
      )}
    </main>
  )
}
