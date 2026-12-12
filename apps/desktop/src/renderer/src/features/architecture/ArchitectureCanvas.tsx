import { Background, Controls, ReactFlow, type Edge, type Node } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react'
import type { ArchBlock, ArchDelta, ArchEvidence, ArchLink, ArchPattern, ArchView } from '@nexgraph/contracts/graph-types'
import { layoutDiagram } from './layout/elkLayoutService'
import { tr, vi } from '../../i18n/strings'
import { useLocale } from '../../shared/lib/locale'
import { useTheme } from '../../shared/lib/useTheme'
import { AutoFit } from '../../shared/ui/AutoFit'
import { CanvasState } from '../../shared/ui/CanvasState'
import { BOX_H, BOX_W, dotEdge, dotEdgeTypes, dotNodeTypes } from '../../shared/ui/dotGraph'
import { blockColor } from './blockStyle'
import { EvidencePopover } from './EvidencePopover'
import { isBlockInLayer, layerColor, useArchPattern } from './archPatternModel'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import './archPattern.css'

const EVIDENCE_LIMIT = 50

interface Crumb { id: string | null; label?: string }
interface Props { projectId: string; revision?: number; onOpenNode: (nodeId: string) => void; onOpenCode?: (file: string, line: number) => void; initialParent?: string; onParentChange?: (parent?: string) => void
  /** Bấm mốc "Dự án" ở gốc đường dẫn khối: về danh sách dự án. Không có thì mốc gốc khoá như cũ. */
  onOpenProjects?: () => void
  /** Kết quả nhận diện mô hình kiến trúc từ Workspace (nếu bỏ trống, tự tải qua engine). */
  pattern?: ArchPattern | null
  /** ID tầng mô hình cần tô sáng sẵn khi chuyển từ Tổng quan hoặc popover header. */
  initialLayerId?: string | null
  onLayerChange?: (layerId: string | null) => void }
interface Pt { x: number; y: number }
interface Laid { view: ArchView; pos: Record<string, Pt>; routes: Record<string, Pt[]> }
interface EvidenceState { link: ArchLink; items: ArchEvidence[]; loading: boolean; error: Message | null }

export function ArchitectureCanvas({ projectId, revision = 0, onOpenNode, onOpenCode, initialParent, onParentChange, onOpenProjects, pattern, initialLayerId, onLayerChange }: Props) {
  const theme = useTheme()
  // Nhãn tiếng Việt/Anh đọc lúc render: không chốt nhãn đã dịch trong state hay deps của effect tải dữ liệu.
  const locale = useLocale()
  const fetchedPattern = useArchPattern(projectId, revision, pattern === undefined)
  const resolvedPattern = pattern === undefined ? fetchedPattern.pattern : pattern
  const [activeLayerId, setActiveLayerId] = useState<string | null>(initialLayerId ?? null)
  useEffect(() => {
    if (initialLayerId !== undefined) setActiveLayerId(initialLayerId)
  }, [initialLayerId])
  const selectLayer = (layerId: string | null): void => {
    setActiveLayerId(layerId)
    onLayerChange?.(layerId)
  }
  const activeLayer = resolvedPattern?.layers.find((layer) => layer.id === activeLayerId) ?? null
  const initialDirectory = initialParent?.startsWith('file:')
    ? (initialParent.slice(5).includes('/') ? `dir:${initialParent.slice(5, initialParent.lastIndexOf('/'))}` : undefined)
    : initialParent
  const [crumbs, setCrumbs] = useState<Crumb[]>([{ id: null }, ...(initialDirectory ? [{ id: initialDirectory, label: initialDirectory }] : [])])
  const [laid, setLaid] = useState<Laid | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [retry, setRetry] = useState(0)
  const [evidence, setEvidence] = useState<EvidenceState | null>(null)
  const [deltaMode, setDeltaMode] = useState(false)
  const [deltaBase, setDeltaBase] = useState('')
  const [delta, setDelta] = useState<ArchDelta | null>(null)
  const [deltaLoading, setDeltaLoading] = useState(false)
  const [deltaError, setDeltaError] = useState<Message | null>(null)
  const current = crumbs[crumbs.length - 1].id

  useEffect(() => { onParentChange?.(current ?? undefined) }, [current, onParentChange])

  useEffect(() => {
    void revision
    if (!deltaMode || !window.nexgraph.arch?.delta) {
      setDelta(null)
      setDeltaError(null)
      setDeltaLoading(false)
      return
    }
    let alive = true
    setDeltaLoading(true)
    setDeltaError(null)
    const opts = deltaBase.trim() ? { base: deltaBase.trim() } : undefined
    window.nexgraph.arch.delta(projectId, opts)
      .then((d) => alive && setDelta(d))
      .catch((err: unknown) => alive && setDeltaError(errorMsg(err)))
      .finally(() => alive && setDeltaLoading(false))
    return () => { alive = false }
  }, [projectId, revision, deltaMode, deltaBase])

  useEffect(() => {
    void initialParent
    void revision
    void retry
    let alive = true
    setLaid(null)
    setError(null)
    setEvidence(null)
    ;(async () => {
      const view = await window.nexgraph.graph.architecture(projectId, current ?? undefined)
      // Sơ đồ khối: ô xếp theo lớp từ trên xuống, thẳng hàng; cạnh đi vuông góc theo tuyến ELK tính nên không cắt qua ô.
      const { pos, routes } = await layoutDiagram(
        view.blocks.map((b) => ({ id: b.id, width: BOX_W, height: BOX_H })),
        view.links.map((l) => ({ id: `${l.from}->${l.to}`, source: l.from, target: l.to })),
        'layered-down'
      )
      if (!alive) return
      setLaid({ view, pos, routes })
    })().catch((err: unknown) => alive && setError(errorMsg(err)))
    return () => {
      alive = false
    }
  }, [projectId, current, initialParent, revision, retry])

  // `laid` chỉ giữ dữ liệu; nhãn (kể cả phụ đề "N tệp") dựng ở đây để đổi ngôn ngữ là đổi ngay, không gọi lại engine.
  const graph = useMemo(() => {
    void locale
    if (!laid) return null
    const matchedBlocks = activeLayer && resolvedPattern
      ? new Set(laid.view.blocks.filter((b) => isBlockInLayer(b.id, activeLayer, resolvedPattern.layers)).map((b) => b.id))
      : null
    const activeDelta = deltaMode ? delta : null
    const addedBlocks = new Set(activeDelta?.added_blocks.map((b) => b.id) ?? [])
    const changedBlocks = new Set(activeDelta?.changed_blocks.map((b) => b.id) ?? [])
    const addedLinks = new Map((activeDelta?.added_links ?? []).map((l) => [`${l.from}->${l.to}`, l]))
    const changedLinks = new Map((activeDelta?.changed_links ?? []).map((l) => [`${l.from}->${l.to}`, l]))

    const baseNodes = laid.view.blocks.map((b) => {
      const isMatch = matchedBlocks ? matchedBlocks.has(b.id) : false
      const isDimmed = matchedBlocks !== null && !isMatch
      const isAdded = addedBlocks.has(b.id)
      const isChanged = changedBlocks.has(b.id)
      const deltaClass = isAdded ? 'arch-delta-added' : isChanged ? 'arch-delta-changed' : ''
      const layerClass = matchedBlocks ? (isMatch ? 'arch-block-match' : 'arch-block-dimmed') : ''
      const className = [layerClass, deltaClass].filter(Boolean).join(' ') || undefined
      const color = isAdded
        ? 'var(--green)'
        : isChanged
          ? 'var(--amber)'
          : isMatch && activeLayer ? layerColor(activeLayer.role) : blockColor(b.kind)
      const tag = isAdded ? tr('mới') : isChanged ? tr('đổi') : undefined
      return {
        id: b.id,
        type: 'box',
        selected: b.id === initialParent,
        className,
        style: matchedBlocks ? { opacity: isDimmed ? 0.3 : 1 } : undefined,
        position: laid.pos[b.id] ?? { x: 0, y: 0 },
        initialWidth: BOX_W,
        initialHeight: BOX_H,
        data: {
          label: b.label,
          sub: b.id === 'file:__(graphify-external)' ? tr('Ngoài dự án') : vi.arch.files(b.size),
          color,
          tag,
          strong: isMatch || isAdded || isChanged,
          size: BOX_W,
          dashed: b.kind === 'group'
        }
      }
    })

    const existingIds = new Set(laid.view.blocks.map((b) => b.id))
    const maxY = Math.max(0, ...Object.values(laid.pos).map((p) => p.y))
    const removedNodes = (activeDelta?.removed_blocks ?? [])
      .filter((b) => !existingIds.has(b.id))
      .map((b, idx) => ({
        id: b.id,
        type: 'box',
        selected: false,
        className: 'arch-delta-removed',
        position: { x: idx * (BOX_W + 32), y: maxY + BOX_H + 56 },
        initialWidth: BOX_W,
        initialHeight: BOX_H,
        data: {
          label: b.label,
          sub: vi.arch.files(b.size),
          color: 'var(--color-error-red)',
          tag: tr('đã xoá'),
          strong: false,
          size: BOX_W,
          dashed: true
        }
      }))

    const baseEdges = laid.view.links.map((l) => {
      const key = `${l.from}->${l.to}`
      const added = addedLinks.get(key)
      const changed = changedLinks.get(key)
      const isCycleOrRev = Boolean(added && (added.creates_cycle || added.is_reverse))
      const edgeLabel = added
        ? `${l.count}${added.creates_cycle ? ` · ${tr('vòng mới')}` : added.is_reverse ? ` · ${tr('ngược chiều')}` : ` · ${tr('mới')}`}`
        : changed
          ? `${l.count} (${changed.delta >= 0 ? '+' : ''}${changed.delta})`
          : String(l.count)
      const edge = dotEdge({
        id: key,
        source: l.from,
        target: l.to,
        label: edgeLabel,
        width: 1 + Math.min(1.5, Math.log2(l.count + 1) / 3),
        points: laid.routes[key],
        ...(isCycleOrRev
          ? { color: 'var(--color-error-red)', markerColor: '#dc2626', strong: true }
          : added
            ? { color: 'var(--green)', markerColor: '#16a34a', strong: true }
            : changed
              ? { color: 'var(--amber)', markerColor: '#d97706', strong: true }
              : {})
      })
      const edgeDimmed = matchedBlocks !== null && !matchedBlocks.has(l.from) && !matchedBlocks.has(l.to)
      const deltaEdgeClass = isCycleOrRev ? 'arch-delta-cycle' : added ? 'arch-delta-added' : changed ? 'arch-delta-changed' : ''
      const className = [edgeDimmed ? 'arch-edge-dimmed' : '', deltaEdgeClass].filter(Boolean).join(' ')
      return className ? { ...edge, className } : edge
    })

    const allNodeIds = new Set([...existingIds, ...removedNodes.map((n) => n.id)])
    const existingEdgeKeys = new Set(laid.view.links.map((l) => `${l.from}->${l.to}`))
    const removedEdges = (activeDelta?.removed_links ?? [])
      .filter((l) => allNodeIds.has(l.from) && allNodeIds.has(l.to) && !existingEdgeKeys.has(`${l.from}->${l.to}`))
      .map((l) => ({
        ...dotEdge({
          id: `removed:${l.from}->${l.to}`,
          source: l.from,
          target: l.to,
          label: `${l.count} · ${tr('đã xoá')}`,
          color: 'var(--color-error-red)',
          markerColor: '#dc2626',
          dashed: true
        }),
        className: 'arch-delta-removed'
      }))

    return {
      nodes: [...baseNodes, ...removedNodes],
      edges: [...baseEdges, ...removedEdges]
    }
  }, [laid, initialParent, locale, activeLayer, resolvedPattern, deltaMode, delta])

  const openEvidence = useCallback(
    (link: ArchLink) => {
      setEvidence({ link, items: [], loading: true, error: null })
      window.nexgraph.graph
        .archEvidence(projectId, link.from, link.to, EVIDENCE_LIMIT)
        .then((items) => setEvidence((cur) => (cur?.link === link ? { link, items, loading: false, error: null } : cur)))
        .catch((err: Error) => setEvidence((cur) => (cur?.link === link ? { link, items: [], loading: false, error: errorMsg(err) } : cur)))
    },
    [projectId]
  )

  const onNodeClick = (_: unknown, n: Node): void => {
    const b = laid?.view.blocks.find((x) => x.id === n.id)
    if (!b) return
    if (b.kind === 'file') onOpenNode(`${b.id.slice('file:'.length)}#file`)
    else if (b.drillable) setCrumbs((c) => [...c, { id: b.id, label: b.label }])
  }
  const onEdgeClick = (_: unknown, e: Edge): void => {
    const link = laid?.view.links.find((l) => `${l.from}->${l.to}` === e.id)
    if (link) openEvidence(link)
  }
  const labelOf = (id: string): string => laid?.view.blocks.find((b: ArchBlock) => b.id === id)?.label ?? id

  return (
    <div className="arch-canvas" aria-busy={!laid && !error}>
      <nav className="breadcrumb" aria-label={vi.arch.breadcrumb}>
        {crumbs.map((c, i) => {
          const last = i === crumbs.length - 1
          // Mốc gốc "Dự án" là mức trên cùng: đang ở gốc mà có handler thì mở danh sách dự án,
          // không có thì khoá (đừng để nút trông bấm được mà không làm gì).
          const openProjects = last && c.id === null ? onOpenProjects : undefined
          return (
            <span key={`${c.id}-${i}`}>
              {i > 0 && <span className="muted"> › </span>}
              <button type="button" disabled={last && !openProjects}
                onClick={() => { if (openProjects) openProjects(); else if (!last) setCrumbs((cs) => cs.slice(0, i + 1)) }}>{c.label ?? vi.arch.root}</button>
            </span>
          )
        })}
      </nav>
      {laid && (
        <div className="arch-delta-controls">
          <button
            type="button"
            className="arch-layer-filter-btn"
            aria-pressed={deltaMode}
            onClick={() => setDeltaMode((v) => !v)}
          >
            {tr('So với commit/nhánh gốc')}
          </button>
        </div>
      )}
      {deltaMode && (
        <div className="arch-delta-bar" role="region" aria-label={tr('Khác biệt kiến trúc')}>
          {laid?.view.snapshots && laid.view.snapshots.length > 0 && (
            <select aria-label={tr('Mốc so sánh kiến trúc')} value={deltaBase} onChange={(e) => setDeltaBase(e.target.value)}>
              <option value="">{tr('Mốc gần nhất (tự động)')}</option>
              {laid.view.snapshots.map((snap) => (
                <option key={snap.id} value={snap.commit_sha}>{snap.commit_sha.slice(0, 7)}</option>
              ))}
            </select>
          )}
          {deltaLoading && <span className="muted">{tr('Đang so sánh kiến trúc…')}</span>}
          {deltaError && <span role="alert" className="error">{msgText(deltaError)}</span>}
          {delta && !deltaLoading && (
            <>
              {delta.base_commit && <span className="mono muted">{delta.base_commit.slice(0, 7)} → {delta.head_commit?.slice(0, 7) ?? 'HEAD'}</span>}
              <span className="arch-delta-pill is-added">+{delta.summary.added_blocks} {tr('khối')} · +{delta.summary.added_links} {tr('cạnh')}</span>
              <span className="arch-delta-pill is-removed">-{delta.summary.removed_blocks} {tr('khối')} · -{delta.summary.removed_links} {tr('cạnh')}</span>
              <span className="arch-delta-pill is-changed">~{delta.summary.changed_blocks} {tr('khối')} · ~{delta.summary.changed_links} {tr('cạnh')}</span>
              {delta.new_cycle_link && <span className="arch-delta-pill is-cycle">{tr('Phát sinh vòng phụ thuộc mới')}</span>}
              {delta.summary.new_reverse_links > 0 && (
                <span className="arch-delta-pill is-cycle">{tr('{n} cạnh ngược chiều mới', { n: delta.summary.new_reverse_links })}</span>
              )}
            </>
          )}
        </div>
      )}
      {resolvedPattern && resolvedPattern.layers.length > 0 && laid && laid.view.blocks.length > 0 && (
        <div className="arch-layer-bar" role="toolbar" aria-label={tr('Lọc theo tầng mô hình')}>
          <span className="arch-layer-bar-label">{resolvedPattern.primary_name}</span>
          <button
            type="button"
            className="arch-layer-filter-btn"
            aria-pressed={activeLayerId === null}
            onClick={() => selectLayer(null)}
          >
            {tr('Tất cả')}
          </button>
          {resolvedPattern.layers.map((layer) => {
            const pressed = activeLayerId === layer.id
            return (
              <button
                key={layer.id}
                type="button"
                className="arch-layer-filter-btn"
                style={{ '--layer-c': layerColor(layer.role) } as CSSProperties}
                aria-pressed={pressed}
                title={vi.arch.files(layer.files)}
                onClick={() => selectLayer(pressed ? null : layer.id)}
              >
                <span className="arch-layer-dot" />
                <span>{layer.label}</span>
                <span className="muted">{layer.files}</span>
              </button>
            )
          })}
        </div>
      )}
      <div className="legend muted"><span>{vi.arch.legendArrow}</span><span>{vi.arch.legendCount}</span></div>
      {error && <CanvasState kind="error" message={msgText(error)} onRetry={() => setRetry((n) => n + 1)} />}
      {!laid && !error && <CanvasState kind="loading" message={tr('Đang tải kiến trúc…')} />}
      {laid?.view.blocks.length === 0 && !error && <CanvasState kind="empty" message={vi.arch.empty} />}
      {laid && laid.view.links.length > 0 && (
        <ul className="relations" aria-label={vi.arch.relations}>
          {laid.view.links.map((l) => (
            <li key={`${l.from}->${l.to}`}>
              <button type="button" onClick={() => openEvidence(l)}>
                {`${labelOf(l.from)} → ${labelOf(l.to)}`} <b>{l.count}</b>
              </button>
            </li>
          ))}
        </ul>
      )}
      {laid && laid.view.blocks.length > 0 && graph && (
        <ReactFlow className="dot-graph show-edge-labels" colorMode={theme} key={current ?? 'root'} nodes={graph.nodes} edges={graph.edges} nodeTypes={dotNodeTypes} edgeTypes={dotEdgeTypes} minZoom={0.2} onNodeClick={onNodeClick} onEdgeClick={onEdgeClick}
                   nodesDraggable={false}>
          <Background />
          <Controls showInteractive={false} aria-label={tr('Điều khiển sơ đồ')} />
          <AutoFit />
        </ReactFlow>
      )}
      {evidence && (
        <EvidencePopover
          title={`${labelOf(evidence.link.from)} → ${labelOf(evidence.link.to)}`}
          items={evidence.items}
          loading={evidence.loading}
          error={evidence.error}
          onOpenNode={onOpenNode}
          onOpenCode={onOpenCode}
          onClose={() => setEvidence(null)}
        />
      )}
    </div>
  )
}
