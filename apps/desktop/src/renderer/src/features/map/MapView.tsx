import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ArchEvidence, Changes, GraphStats, ImportCycles, MapNode, ProjectMap } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { buildFileDiffMap, diffKindForBlockId, summarizeFileDiffMap, type DiffBadgeKind } from '../../shared/lib/diffOverlay'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { EvidencePopover } from '../architecture/EvidencePopover'
import { CanvasState } from '../../shared/ui/CanvasState'
import { TopoOrderPanel } from '../../shared/ui/TopoOrderPanel'
import { CyclesPopover } from './CyclesPopover'
import { AtlasCanvas } from './AtlasCanvas'
import { resolveMapNodeId } from './mapStyle'
import { SigmaView } from './SigmaView'
import './map-layout-fixes.css'

const DETAIL = 400
const EVIDENCE_LIMIT = 50

interface Props {
  projectId: string
  revision?: number
  /** Trạng thái thay đổi/ảnh hưởng hiện tại để đẩy Diff Overlay toàn cục lên bản đồ (W3.2). */
  changes?: Changes | null
  onOpenNode: (nodeId: string) => void
  onOpenCode: (file: string, line: number) => void
  onOpenArch?: (blockId: string) => void
}

interface Crumb { id: string | null; label?: string }
interface EvidenceState { source: string; target: string; weight: number; items: ArchEvidence[]; loading: boolean; error: Message | null }

/** `dir:src` -> `src#directory`, `file:a.py` -> `a.py#file` (id nút của thẻ Graph). */
export const graphNodeId = (mapId: string): string => {
  const [kind, ...rest] = mapId.split(':')
  return `${rest.join(':')}#${kind === 'dir' ? 'directory' : 'file'}`
}

const inNode = (node: MapNode, file: string): boolean => {
  const path = node.id.slice(node.id.indexOf(':') + 1)
  return node.kind === 'file' ? file === path : file.startsWith(`${path}/`)
}

export function MapView({ projectId, revision = 0, changes = null, onOpenNode, onOpenCode, onOpenArch }: Props) {
  // Nhãn dịch đọc lúc render (breadcrumb gốc, tiêu đề bằng chứng), không giữ chuỗi đã dịch trong state.
  useLocale()
  const [crumbs, setCrumbs] = useState<Crumb[]>([{ id: null }])
  const [data, setData] = useState<ProjectMap | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [retry, setRetry] = useState(0)
  const [selected, setSelected] = useState<MapNode | null>(null)
  const [types, setTypes] = useState({ IMPORTS: true, CALLS: true })
  const [minWeight, setMinWeight] = useState(1)
  const [communityFilter, setCommunityFilter] = useState<number | null>(null)
  const [diffOverlayOn, setDiffOverlayOn] = useState(true)
  const [cycles, setCycles] = useState<ImportCycles | null>(null)
  const [cyclesError, setCyclesError] = useState<Message | null>(null)
  const [stats, setStats] = useState<GraphStats | null>(null)
  const [statsError, setStatsError] = useState<Message | null>(null)
  const [showCycles, setShowCycles] = useState(false)
  const [showTopo, setShowTopo] = useState(false)
  const [showBlindSpots, setShowBlindSpots] = useState(false)
  const [activeCycle, setActiveCycle] = useState<number | null>(null)
  const [simulatedCycleEdges, setSimulatedCycleEdges] = useState<string[]>([])
  const [evidence, setEvidence] = useState<EvidenceState | null>(null)
  const evidenceRequest = useRef(0)
  const prevProjectIdRef = useRef(projectId)
  const [unsupported, setUnsupported] = useState(false)
  const [viewMode, setViewMode] = useState<'sigma' | 'atlas'>('sigma')
  const [atlasSelectedId, setAtlasSelectedId] = useState<string | null>(null)
  const projectChanged = prevProjectIdRef.current !== projectId
  const parent = projectChanged ? null : crumbs[crumbs.length - 1].id

  useEffect(() => {
    prevProjectIdRef.current = projectId
  }, [projectId])

  useEffect(() => {
    void revision
    void retry
    let alive = true
    setData(null)
    setError(null)
    setSelected(null)
    setCommunityFilter(null)
    setSimulatedCycleEdges([])
    evidenceRequest.current += 1
    setEvidence(null)
    window.nexgraph.graph.map(projectId, { parent: parent ?? undefined, detail: DETAIL })
      .then((m) => alive && setData(m))
      .catch((e) => alive && setError(errorMsg(e)))
    return () => {
      alive = false
      evidenceRequest.current += 1
    }
  }, [projectId, parent, revision, retry])

  useEffect(() => {
    void projectId
    setCrumbs([{ id: null }])
    setCycles(null)
    setCyclesError(null)
    setStats(null)
    setStatsError(null)
    setShowCycles(false)
    setShowBlindSpots(false)
    setActiveCycle(null)
    setSimulatedCycleEdges([])
    setAtlasSelectedId(null)
  }, [projectId])

  useEffect(() => {
    void revision
    void retry
    let alive = true
    setCyclesError(null)
    setStatsError(null)
    window.nexgraph.graph
      .cycles(projectId, { limit: 20, includeDetails: true })
      .then((c) => {
        if (!alive) return
        setCycles(c)
        setCyclesError(null)
      })
      .catch((e: unknown) => {
        if (!alive) return
        setCycles(null)
        setCyclesError(errorMsg(e))
      })
    const statsCall = window.nexgraph.graph.stats?.(projectId)
    if (statsCall) {
      statsCall
        .then((s) => {
          if (!alive) return
          setStats(s)
          setStatsError(null)
        })
        .catch((e: unknown) => {
          if (!alive) return
          setStatsError(errorMsg(e))
        })
    }
    return () => { alive = false }
  }, [projectId, revision, retry])

  const unmappedFiles = useMemo(() => {
    const combined = [...(data?.unmapped_files ?? []), ...(stats?.unmapped_files ?? [])]
    return [...new Set(combined)]
  }, [data?.unmapped_files, stats?.unmapped_files])

  const weightedEdges = useMemo(() => (data?.edges ?? []).flatMap((e) => {
    const weight = Object.entries(e.types)
      .filter(([t]) => (t === 'IMPORTS' || t === 'CALLS' ? types[t] : true))
      .reduce((a, [, n]) => a + n, 0)
    return weight > 0 ? [{ ...e, weight }] : []
  }), [data, types])
  const maxWeight = useMemo(() => Math.max(1, ...weightedEdges.map((e) => e.weight)), [weightedEdges])
  const minimum = Math.min(minWeight, maxWeight)
  const excludedCycleEdgePairs = useMemo(() => {
    const out = new Set<string>()
    if (!cycles || simulatedCycleEdges.length === 0) return out
    const excludedKeys = new Set(simulatedCycleEdges)
    for (const c of cycles.cycles) {
      const ext = c as { edges?: Array<{ edge_id?: number; source: string; target: string }>; edge_chain?: Array<{ edge_id?: number; source: string; target: string }>; files: string[] }
      const list: Array<{ edge_id?: number; source: string; target: string }> =
        ext.edges ?? ext.edge_chain ?? ext.files.map((f, idx) => ({ source: f, target: ext.files[(idx + 1) % ext.files.length] }))
      for (const e of list) {
        const k = e.edge_id != null ? `id:${e.edge_id}` : `${e.source}->${e.target}`
        if (excludedKeys.has(k)) {
          out.add(`${e.source}\0${e.target}`)
        }
      }
    }
    return out
  }, [cycles, simulatedCycleEdges])
  const edges = useMemo(() => {
    const filtered = weightedEdges.filter((e) => e.weight >= minimum)
    if (excludedCycleEdgePairs.size === 0 || !data) return filtered
    const nodeMap = new Map(data.nodes.map((n) => [n.id, n]))
    return filtered.filter((e) => {
      const srcNode = nodeMap.get(e.source)
      const dstNode = nodeMap.get(e.target)
      if (!srcNode || !dstNode) return true
      for (const pair of excludedCycleEdgePairs) {
        const [srcFile, dstFile] = pair.split('\0')
        if (inNode(srcNode, srcFile) && inNode(dstNode, dstFile)) return false
      }
      return true
    })
  }, [weightedEdges, minimum, excludedCycleEdgePairs, data])

  const communities = useMemo(() => {
    if (!data) return [] as { id: number; label: string; count: number }[]
    const map = new Map<number, { label: string; count: number }>()
    for (const n of data.nodes) {
      if (n.community == null) continue
      const prev = map.get(n.community)
      const label = n.community_label ?? data.community_labels?.[String(n.community)] ?? vi.map.community(n.community)
      map.set(n.community, { label: prev?.label ?? label, count: (prev?.count ?? 0) + 1 })
    }
    return [...map.entries()]
      .map(([id, meta]) => ({ id, ...meta }))
      .sort((a, b) => b.count - a.count || a.id - b.id)
  }, [data])

  const dimmed = useMemo(() => {
    if (!data) return undefined
    const hasCycle = activeCycle != null && cycles != null && Boolean(cycles.cycles[activeCycle]?.files)
    const hasCommunity = communityFilter !== null
    if (!hasCycle && !hasCommunity) return undefined
    const cycleFiles = hasCycle ? cycles?.cycles[activeCycle ?? -1]?.files ?? null : null
    return new Set(
      data.nodes
        .filter((n) => {
          if (cycleFiles && !cycleFiles.some((f) => inNode(n, f))) return true
          if (hasCommunity && n.community !== communityFilter) return true
          return false
        })
        .map((n) => n.id)
    )
  }, [activeCycle, cycles, communityFilter, data])

  const fileDiffMap = useMemo(() => buildFileDiffMap(changes), [changes])
  const diffSummary = useMemo(() => summarizeFileDiffMap(fileDiffMap), [fileDiffMap])
  const diffHighlights = useMemo<Record<string, DiffBadgeKind> | undefined>(() => {
    if (!data || !diffOverlayOn || fileDiffMap.size === 0) return undefined
    const out: Record<string, DiffBadgeKind> = {}
    for (const n of data.nodes) {
      const kind = diffKindForBlockId(n.id, fileDiffMap)
      if (kind) out[n.id] = kind
    }
    return Object.keys(out).length > 0 ? out : undefined
  }, [data, diffOverlayOn, fileDiffMap])

  const onEdgeClick = useCallback((source: string, target: string) => {
    const weight =
      edges.find((e) => e.source === source && e.target === target)?.weight ??
      data?.edges.find((e) => e.source === source && e.target === target)?.weight ??
      0
    const request = ++evidenceRequest.current
    setEvidence({ source, target, weight, items: [], loading: true, error: null })
    window.nexgraph.graph.archEvidence(projectId, source, target, EVIDENCE_LIMIT)
      .then((items) => request === evidenceRequest.current && setEvidence((cur) => cur && { ...cur, items, loading: false }))
      .catch((e) => request === evidenceRequest.current && setEvidence((cur) => cur && { ...cur, loading: false, error: errorMsg(e) }))
  }, [data, edges, projectId])

  const onNodeClick = useCallback((id: string) => {
    if (!data) {
      setSelected(null)
      return
    }
    const resolved = resolveMapNodeId(id, data.nodes)
    setSelected(resolved ? data.nodes.find((n) => n.id === resolved) ?? null : null)
  }, [data])
  const drill = (n: MapNode) => setCrumbs((c) => [...c, { id: n.id, label: n.label }])
  const nodeLabel = (id: string): string => data?.nodes.find((n) => n.id === id)?.label ?? id

  const communityCount = communities.length

  return (
    <div
      className="map-view"
      aria-busy={!data && !error}
      style={viewMode === 'atlas' ? { display: 'flex', flexDirection: 'column', overflow: 'hidden' } : undefined}
    >
      <div
        className="map-toolbar"
        style={
          viewMode === 'atlas'
            ? { position: 'static', flexWrap: 'wrap', padding: '10px 10px 6px', pointerEvents: 'auto', flexShrink: 0 }
            : undefined
        }
      >
        <nav className="breadcrumb" aria-label={vi.map.breadcrumb}>
          {crumbs.map((c, i) => (
            <span key={`${c.id}-${i}`}>
              {i > 0 && ' › '}
              <button type="button" disabled={i === crumbs.length - 1} onClick={() => setCrumbs(crumbs.slice(0, i + 1))}>{c.label ?? vi.map.root}</button>
            </span>
          ))}
        </nav>
        {viewMode !== 'atlas' && (
          <>
            <fieldset className="map-types">
              <legend>{vi.map.edgeTypes}</legend>
              {(['IMPORTS', 'CALLS'] as const).map((t) => (
                <label key={t}><input type="checkbox" checked={types[t]} onChange={(e) => setTypes({ ...types, [t]: e.target.checked })} /> {t}</label>
              ))}
            </fieldset>
            <span className="map-weight">
              <label>{vi.map.minWeight}
                <input type="range" min={1} max={maxWeight} value={minimum} onChange={(e) => setMinWeight(Number(e.target.value))} />
              </label>
              <span className="map-weight-val" aria-hidden="true">{minimum}</span>
            </span>
            {communities.length > 0 && (
              <label className="map-community-filter">
                <select
                  aria-label={tr('Lọc theo cộng đồng Leiden')}
                  value={communityFilter ?? ''}
                  onChange={(e) => setCommunityFilter(e.target.value === '' ? null : Number(e.target.value))}
                >
                  <option value="">{tr('Mọi cộng đồng ({n})', { n: communities.length })}</option>
                  {communities.map((c) => (
                    <option key={c.id} value={c.id}>{`${c.label} (${c.count})`}</option>
                  ))}
                </select>
              </label>
            )}
            {diffSummary.total > 0 && (
              <button
                type="button"
                className={`badge diff-overlay-toggle${diffOverlayOn ? ' active' : ''}`}
                aria-pressed={diffOverlayOn}
                onClick={() => setDiffOverlayOn((v) => !v)}
              >
                {tr('Phủ thay đổi ({n})', { n: diffSummary.total })}
              </button>
            )}
            {cycles && cycles.total > 0 && (
              <button type="button" className="badge" onClick={() => setShowCycles(!showCycles)}>{vi.map.cycles(cycles.total)}</button>
            )}
            {unmappedFiles.length > 0 && (
              <button
                type="button"
                className={`badge map-blindspot-toggle${showBlindSpots ? ' active' : ''}`}
                aria-pressed={showBlindSpots}
                onClick={() => setShowBlindSpots((v) => !v)}
              >
                {tr('Điểm mù ({n})', { n: formatNumber(unmappedFiles.length) })}
              </button>
            )}
            <button
              type="button"
              className={`badge topo-toggle-btn${showTopo ? ' active' : ''}`}
              aria-pressed={showTopo}
              onClick={() => setShowTopo((v) => !v)}
            >
              {tr('Thứ tự đọc Topo')}
            </button>
          </>
        )}
        <div className="segmented" role="group" aria-label={tr('Chế độ bản đồ')} style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
          <button
            type="button"
            className={viewMode === 'sigma' ? 'active' : undefined}
            aria-pressed={viewMode === 'sigma'}
            style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
            onClick={() => setViewMode('sigma')}
          >
            {tr('Bản đồ')}
          </button>
          <button
            type="button"
            className={viewMode === 'atlas' ? 'active' : undefined}
            aria-pressed={viewMode === 'atlas'}
            style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
            onClick={() => setViewMode('atlas')}
          >
            {tr('Atlas 2D')}
          </button>
        </div>
      </div>
      {viewMode !== 'atlas' && showBlindSpots && unmappedFiles.length > 0 && (
        <section className="map-blindspot-panel" role="region" aria-label={tr('Tệp chưa có nút đồ thị (Điểm mù)')}>
          <header className="map-blindspot-head">
            <div>
              <strong>{tr('Điểm mù bản đồ ({n} tệp)', { n: formatNumber(unmappedFiles.length) })}</strong>
              <p className="muted small">
                {tr('Các tệp này chưa tạo nút trong đồ thị nên không được vẽ nút giả trên bản đồ.')}
              </p>
            </div>
            <button
              type="button"
              className="ws-icon-button"
              aria-label={tr('Đóng bảng điểm mù')}
              onClick={() => setShowBlindSpots(false)}
            >
              ×
            </button>
          </header>
          <ul className="map-blindspot-list">
            {unmappedFiles.map((filePath) => (
              <li key={filePath}>
                <button
                  type="button"
                  className="link mono map-blindspot-file"
                  title={filePath}
                  onClick={() => onOpenCode(filePath, 1)}
                >
                  {filePath}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {viewMode !== 'atlas' && showTopo && (
        <TopoOrderPanel
          projectId={projectId}
          revision={revision}
          onOpenNode={onOpenNode}
          onOpenCode={onOpenCode}
          onClose={() => setShowTopo(false)}
        />
      )}
      {viewMode !== 'atlas' && diffOverlayOn && diffSummary.total > 0 && (
        <div className="diff-overlay-legend" role="status" aria-label={tr('Chú giải lớp phủ thay đổi')}>
          {diffSummary.changed > 0 && <span className="diff-pill is-changed">{tr('Đổi')}: {diffSummary.changed}</span>}
          {diffSummary.impacted > 0 && <span className="diff-pill is-impacted">{tr('Ảnh hưởng')}: {diffSummary.impacted}</span>}
          {diffSummary.test > 0 && <span className="diff-pill is-test">{tr('Test')}: {diffSummary.test}</span>}
          {diffSummary.gap > 0 && <span className="diff-pill is-gap">{tr('Thiếu test')}: {diffSummary.gap}</span>}
        </div>
      )}
      {error && <CanvasState kind="error" message={msgText(error)} onRetry={() => setRetry((n) => n + 1)} />}
      {!data && !error && <CanvasState kind="loading" message={tr('Đang tải bản đồ…')} />}
      {viewMode === 'atlas' && data ? (
        <div style={{ flex: '1 1 auto', minHeight: 0, position: 'relative', overflowY: 'auto', overflowX: 'hidden' }}>
          <AtlasCanvas
            projectId={projectId}
            mapData={data}
            selectedNodeId={atlasSelectedId}
            onSelectNode={(id) => {
              setAtlasSelectedId(id)
              setSelected(id ? data.nodes.find((n) => n.id === id) ?? null : null)
            }}
            onOpenNode={(id) => onOpenNode(id.includes('#') ? id : graphNodeId(id))}
            onOpenCode={onOpenCode}
            onOpenArch={onOpenArch}
            onBackToMap={() => setViewMode('sigma')}
          />
        </div>
      ) : data && (
      <>
      {showCycles && cycles && (
        <CyclesPopover
          data={cycles}
          active={activeCycle}
          onPick={setActiveCycle}
          projectId={projectId}
          onOpenCode={onOpenCode}
          onOpenNode={onOpenNode}
          onSimulationChange={setSimulatedCycleEdges}
          onClose={() => setShowCycles(false)}
        />
      )}
      {data.nodes.length === 0 ? <p className="muted map-empty">{vi.map.empty}</p>
        : unsupported ? (
          <div className="canvas-state" data-state="error">
            <div className="canvas-state-content">
              <p role="alert">{vi.map.noWebgl}</p>
              {onOpenArch && <button type="button" onClick={() => onOpenArch(parent ?? '')}>{vi.map.openArch}</button>}
            </div>
          </div>
        )
        : <SigmaView
            projectId={projectId}
            nodes={data.nodes}
            edges={data.edges}
            visibleEdges={edges}
            dimmed={dimmed}
            diffHighlights={diffHighlights}
            onNodeClick={onNodeClick}
            onEdgeClick={onEdgeClick}
            onStageClick={() => setSelected(null)}
            onUnsupported={() => setUnsupported(true)}
          />}
      <p role="status" className="map-status muted">
        {(() => {
          const virtualExtCount = data.nodes.filter(
            (n) =>
              n.id === 'file:__(graphify-external)' ||
              n.id.startsWith('file:nguon://') ||
              n.label === '__(graphify-external)'
          ).length
          const realFiles = virtualExtCount > 0 ? Math.max(0, data.totals.files - virtualExtCount) : data.totals.files
          return (
            <>
              {vi.map.status(data.totals.nodes, realFiles)}
              {virtualExtCount > 0 ? ` (${tr('+{n} ngoài dự án', { n: virtualExtCount })})` : ''}
            </>
          )
        })()}
        {data.truncated ? ` · ${vi.map.truncated}` : ''}
        {cyclesError ? ` · ${tr('Không đọc được vòng phụ thuộc: {err}', { err: msgText(cyclesError) })}` : ''}
        {statsError ? ` · ${tr('Không đọc được danh sách điểm mù: {err}', { err: msgText(statsError) })}` : ''}
      </p>
      {data.nodes.length > 0 && !unsupported && (
        <span className="map-hint muted" aria-hidden="true">
          {communityCount > 0 ? `${communityCount} ${tr('Cộng đồng').toLowerCase()} · ` : ''}{tr('Cuộn để phóng to · Bấm nút để xem chi tiết')}
        </span>
      )}
      {selected && (
        <aside className="inspector" aria-label={selected.label}>
          <h3>{selected.label}</h3>
          <p>{vi.map.nodeMeta(selected.files, selected.symbols)}</p>
          {selected.community != null && (
            <p>
              {selected.community_label
                ?? data.community_labels?.[String(selected.community)]
                ?? vi.map.community(selected.community)}
            </p>
          )}
          {diffHighlights?.[selected.id] && (
            <p className={`diff-pill is-${diffHighlights[selected.id]}`}>
              {vi.changes.tag[diffHighlights[selected.id]]}
            </p>
          )}
          {selected.drillable && <button type="button" className="primary" onClick={() => drill(selected)}>{vi.map.drill}</button>}
          <button type="button" onClick={() => onOpenNode(graphNodeId(selected.id))}>{vi.map.openGraph}</button>
          {onOpenArch && <button type="button" onClick={() => onOpenArch(selected.id)}>{vi.map.openArch}</button>}
        </aside>
      )}
      {evidence && (
        <EvidencePopover title={vi.map.edgeTitle(nodeLabel(evidence.source), nodeLabel(evidence.target), evidence.weight)} items={evidence.items} loading={evidence.loading} error={evidence.error}
          onOpenNode={onOpenNode} onOpenCode={onOpenCode} onClose={() => { evidenceRequest.current += 1; setEvidence(null) }} />
      )}
      </>
      )}
    </div>
  )
}
