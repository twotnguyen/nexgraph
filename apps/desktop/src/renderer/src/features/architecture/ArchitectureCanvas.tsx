import { Background, Controls, ReactFlow, type Edge, type Node } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react'
import type { ArchBlock, ArchEvidence, ArchLink, ArchPattern, ArchView } from '@nexgraph/contracts/graph-types'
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
  const current = crumbs[crumbs.length - 1].id

  useEffect(() => { onParentChange?.(current ?? undefined) }, [current, onParentChange])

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
    return {
      nodes: laid.view.blocks.map((b) => {
        const isMatch = matchedBlocks ? matchedBlocks.has(b.id) : false
        const isDimmed = matchedBlocks !== null && !isMatch
        return {
          id: b.id,
          type: 'box',
          selected: b.id === initialParent,
          className: matchedBlocks ? (isMatch ? 'arch-block-match' : 'arch-block-dimmed') : undefined,
          style: matchedBlocks ? { opacity: isDimmed ? 0.3 : 1 } : undefined,
          position: laid.pos[b.id] ?? { x: 0, y: 0 },
          initialWidth: BOX_W,
          initialHeight: BOX_H,
          data: {
            label: b.label,
            sub: b.id === 'file:__(graphify-external)' ? tr('Ngoài dự án') : vi.arch.files(b.size),
            color: isMatch && activeLayer ? layerColor(activeLayer.role) : blockColor(b.kind),
            strong: isMatch,
            size: BOX_W,
            dashed: b.kind === 'group'
          }
        }
      }),
      edges: laid.view.links.map((l) => {
        const edge = dotEdge({
          id: `${l.from}->${l.to}`, source: l.from, target: l.to, label: String(l.count), width: 1 + Math.min(1.5, Math.log2(l.count + 1) / 3),
          points: laid.routes[`${l.from}->${l.to}`]
        })
        const edgeDimmed = matchedBlocks !== null && !matchedBlocks.has(l.from) && !matchedBlocks.has(l.to)
        return edgeDimmed ? { ...edge, className: 'arch-edge-dimmed' } : edge
      })
    }
  }, [laid, initialParent, locale, activeLayer, resolvedPattern])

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
