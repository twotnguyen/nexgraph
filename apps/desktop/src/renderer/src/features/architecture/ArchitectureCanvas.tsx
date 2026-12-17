import { Background, Controls, ReactFlow, useReactFlow, useStore, type Edge, type Node } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ArchBlock, ArchDelta, ArchEvidence, ArchLink, ArchPattern, ArchView, Changes, FlowSummary } from '@nexgraph/contracts/graph-types'
import type { PatternCompareData } from '@nexgraph/contracts/m2-views'
import type { CreatePinnedReportInput, CrossLinkEntity, CrossLinkTarget, ViewExportFormat } from '@nexgraph/contracts/view-shell'
import { layoutDiagram } from './layout/elkLayoutService'
import { tr, vi } from '../../i18n/strings'
import { useLocale } from '../../shared/lib/locale'
import { buildFileDiffMap, DIFF_BADGE_COLORS, diffKindForBlockId, summarizeFileDiffMap } from '../../shared/lib/diffOverlay'
import { useTheme } from '../../shared/lib/useTheme'
import { AutoFit } from '../../shared/ui/AutoFit'
import { CanvasState } from '../../shared/ui/CanvasState'
import { NarrativeCard } from '../../shared/ui/NarrativeCard'
import type { ViewAskContext } from '../../shared/ui/ViewShell'
import { BOX_H, BOX_W, dotEdge, dotEdgeTypes, dotNodeTypes, type DotData } from '../../shared/ui/dotGraph'
import { blockColor } from './blockStyle'
import { CapabilityLens, buildCapabilities } from './CapabilityLens'
import { EvidencePopover } from './EvidencePopover'
import { PatternCompareView } from './PatternCompareView'
import { isBlockInLayer, layerColor, useArchPattern } from './archPatternModel'
import { useDismiss } from './useDismiss'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import './archPattern.css'

const EVIDENCE_LIMIT = 50
const BLOCK_ICONS = { directory: 'folder', package: 'arch', file: 'pages', community: 'cluster', group: 'more' } as const
const CONTAINER_PAD_X = 16
const CONTAINER_HEADER_H = 54

interface Crumb { id: string | null; label?: string }
interface Props {
  projectId: string
  projectName?: string
  revision?: number
  /** Trạng thái thay đổi/ảnh hưởng để phủ Diff Overlay toàn cục lên khối kiến trúc (W3.2). */
  changes?: Changes | null
  onOpenNode: (nodeId: string) => void
  onOpenCode?: (file: string, line: number) => void
  initialParent?: string
  onParentChange?: (parent?: string) => void
  /** Bấm mốc "Dự án" ở gốc đường dẫn khối: về danh sách dự án. Không có thì mốc gốc khoá như cũ. */
  onOpenProjects?: () => void
  /** Kết quả nhận diện mô hình kiến trúc từ Workspace (nếu bỏ trống, tự tải qua engine). */
  pattern?: ArchPattern | null
  /** ID tầng mô hình cần tô sáng sẵn khi chuyển từ Tổng quan hoặc popover header. */
  initialLayerId?: string | null
  onLayerChange?: (layerId: string | null) => void
  onOpenTab?: (tabId: string) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExportCompare?: (format: ViewExportFormat, data: PatternCompareData) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
}
interface Pt { x: number; y: number }
interface Laid { view: ArchView; pos: Record<string, Pt>; routes: Record<string, Pt[]> }
interface EvidenceState { link: ArchLink; items: ArchEvidence[]; loading: boolean; error: Message | null }

interface Cluster extends Laid { width: number; height: number }

async function arrange(view: ArchView, groups: Record<string, Cluster> = {}): Promise<Laid> {
  const layout = await layoutDiagram(
    view.blocks.map(({ id }) => ({ id, width: groups[id]?.width ?? BOX_W, height: groups[id]?.height ?? BOX_H })),
    view.links.map(({ from, to }) => ({ id: `${from}->${to}`, source: from, target: to })),
    'layered-down'
  )
  return { view, ...layout }
}

async function arrangeCluster(view: ArchView): Promise<Cluster> {
  const layout = await arrange(view)
  const points = Object.values(layout.routes).flat()
  const width = Math.max(BOX_W, ...Object.values(layout.pos).map(p => p.x + BOX_W), ...points.map(p => p.x))
  const height = Math.max(BOX_H, ...Object.values(layout.pos).map(p => p.y + BOX_H), ...points.map(p => p.y))
  return { ...layout, width: width + 2 * CONTAINER_PAD_X, height: height + CONTAINER_HEADER_H + 16 }
}

function ZoomLevel() {
  const percent = useStore(s => Math.round(s.transform[2] * 100))
  const { zoomTo } = useReactFlow()
  return <button type="button" className="arch-zoom nopan" title={tr('Đặt lại thu phóng 100%')} onClick={() => void zoomTo(1)}>{percent}%</button>
}

export function ArchitectureCanvas({
  projectId,
  projectName,
  revision = 0,
  changes = null,
  onOpenNode,
  onOpenCode,
  initialParent,
  onParentChange,
  onOpenProjects,
  pattern,
  initialLayerId,
  onLayerChange,
  onOpenTab,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExportCompare,
  onCrossLink,
  onReindex
}: Props) {
  const theme = useTheme()
  // Nhãn tiếng Việt/Anh đọc lúc render: không chốt nhãn đã dịch trong state hay deps của effect tải dữ liệu.
  const locale = useLocale()
  const [archMode, setArchMode] = useState<'blocks' | 'compare'>('blocks')
  const fetchedPattern = useArchPattern(projectId, revision, pattern === undefined)
  const resolvedPattern = pattern === undefined ? fetchedPattern.pattern : pattern
  const [activeLayerId, setActiveLayerId] = useState<string | null>(initialLayerId ?? null)
  const [activeCapId, setActiveCapId] = useState<string | null>(null)
  const [flows, setFlows] = useState<FlowSummary[]>([])
  const [view, setView] = useState<ArchView | null>(null)
  const [groups, setGroups] = useState<Record<string, Cluster>>({})
  const activeView = useRef<ArchView | null>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    if (!maximized) return
    const exit = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) setMaximized(false)
    }
    window.addEventListener('keydown', exit)
    return () => window.removeEventListener('keydown', exit)
  }, [maximized])
  const [narrow, setNarrow] = useState(false)
  const [panel, setPanel] = useState<boolean | null>(null)
  const [query, setQuery] = useState('')
  const [hovered, setHovered] = useState<string | null>(null)
  const [byName, setByName] = useState(false)
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < 900))
    if (canvas.current) observer.observe(canvas.current)
    return () => observer.disconnect()
  }, [])
  const [expandingIds, setExpandingIds] = useState<Set<string>>(() => new Set())
  const [diffOverlayOn, setDiffOverlayOn] = useState(true)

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
  const [laid, setLaid] = useState<(Laid & { groups: Record<string, Cluster> }) | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [retry, setRetry] = useState(0)
  const [evidence, setEvidence] = useState<EvidenceState | null>(null)
  const [deltaMode, setDeltaMode] = useState(false)
  const [deltaBase, setDeltaBase] = useState('')
  const [delta, setDelta] = useState<ArchDelta | null>(null)
  const [deltaLoading, setDeltaLoading] = useState(false)
  const [deltaError, setDeltaError] = useState<Message | null>(null)
  const moreRef = useDismiss()
  const helpRef = useDismiss()
  const current = crumbs[crumbs.length - 1].id

  useEffect(() => { onParentChange?.(current ?? undefined) }, [current, onParentChange])

  useEffect(() => {
    void revision
    let alive = true
    const readFlows = window.nexgraph?.graph?.flows
    if (typeof readFlows !== 'function') {
      setFlows([])
      return
    }
    readFlows(projectId, { limit: 30 })
      .then((res) => alive && setFlows(res?.flows ?? []))
      .catch(() => alive && setFlows([]))
    return () => { alive = false }
  }, [projectId, revision])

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
    setHovered(null)
    setError(null)
    setEvidence(null)
    activeView.current = null
    setView(null)
    setGroups({})
    setQuery('')
    setExpandingIds(new Set())
    setActiveCapId(null)
    window.nexgraph.graph.architecture(projectId, current ?? undefined)
      .then(result => {
        if (!alive) return
        activeView.current = result
        setView(result)
      })
      .catch((err: unknown) => alive && setError(errorMsg(err)))
    return () => { alive = false }
  }, [projectId, current, initialParent, revision, retry])

  // Cập nhật khối con và tuyến cạnh cùng lúc để không vẽ khối mới trên bố cục cũ.
  useEffect(() => {
    if (!view) return
    let alive = true
    arrange(view, groups)
      .then(result => { if (alive) { setHovered(null); setLaid({ ...result, groups }) } })
      .catch((err: unknown) => alive && setError(errorMsg(err)))
    return () => { alive = false }
  }, [view, groups])

  // Mở rộng / thu gọn khối trực tiếp tại chỗ (W3.5), giữ song song đường breadcrumb & EvidencePopover.
  const toggleExpandBlock = useCallback((block: ArchBlock) => {
    if (!block.drillable || !view) return
    setGroups((prev) => {
      if (block.id in prev) {
        const next = { ...prev }
        delete next[block.id]
        return next
      }
      return prev
    })
    if (block.id in groups || expandingIds.has(block.id)) return
    setExpandingIds((prev) => new Set(prev).add(block.id))
    window.nexgraph.graph
      .architecture(projectId, block.id)
      .then(arrangeCluster)
      .then((childView) => {
        if (view !== activeView.current) return
        setGroups((prev) => ({ ...prev, [block.id]: childView }))
      })
      .catch((err: unknown) => view === activeView.current && setError(errorMsg(err)))
      .finally(() => {
        if (view !== activeView.current) return
        setExpandingIds((prev) => {
          const next = new Set(prev)
          next.delete(block.id)
          return next
        })
      })
  }, [projectId, view, groups, expandingIds])

  const capabilities = useMemo(
    () => (laid ? buildCapabilities(laid.view.blocks, laid.view.links, flows) : []),
    [laid, flows]
  )
  const activeCapability = useMemo(
    () => capabilities.find((c) => c.id === activeCapId) ?? null,
    [capabilities, activeCapId]
  )

  const fileDiffMap = useMemo(() => buildFileDiffMap(changes), [changes])
  const diffSummary = useMemo(() => summarizeFileDiffMap(fileDiffMap), [fileDiffMap])

  // `laid` chỉ giữ dữ liệu; nhãn (kể cả phụ đề "N tệp") dựng ở đây để đổi ngôn ngữ là đổi ngay, không gọi lại engine.
  const graph = useMemo(() => {
    void locale
    if (!laid) return null
    const groups = laid.groups

    // Mặc định hiển thị đầy đủ mọi khối kiến trúc (bao gồm nhóm "Khác (...)"), giữ các bộ lọc tầng/năng lực cục bộ.
    const visibleBlocks = laid.view.blocks
    const visibleBlockIds = new Set(visibleBlocks.map((b) => b.id))

    const matchedByLayer = activeLayer && resolvedPattern
      ? new Set(visibleBlocks.filter((b) => isBlockInLayer(b.id, activeLayer, resolvedPattern.layers)).map((b) => b.id))
      : null
    const matchedByCap = activeCapability ? new Set(activeCapability.blockIds) : null
    const matchedBlocks = matchedByLayer && matchedByCap
      ? new Set([...matchedByLayer].filter((id) => matchedByCap.has(id)))
      : (matchedByLayer ?? matchedByCap)

    const activeDelta = deltaMode ? delta : null
    const addedBlocks = new Set(activeDelta?.added_blocks.map((b) => b.id) ?? [])
    const changedBlocks = new Set(activeDelta?.changed_blocks.map((b) => b.id) ?? [])
    const addedLinks = new Map((activeDelta?.added_links ?? []).map((l) => [`${l.from}->${l.to}`, l]))
    const changedLinks = new Map((activeDelta?.changed_links ?? []).map((l) => [`${l.from}->${l.to}`, l]))

    const baseNodes: Node<DotData>[] = []
    const childNodes: Node<DotData>[] = []
    const childEdges: Edge[] = []

    for (const b of visibleBlocks) {
      const cluster = groups[b.id]
      const childView = cluster?.view
      const isExpanded = Boolean(childView)
      const isMatch = matchedBlocks ? matchedBlocks.has(b.id) : false
      const isDimmed = matchedBlocks !== null && !isMatch
      const isAdded = addedBlocks.has(b.id)
      const isChanged = changedBlocks.has(b.id)
      const diffKind = !activeDelta && diffOverlayOn ? diffKindForBlockId(b.id, fileDiffMap) : null
      const deltaClass = isAdded ? 'arch-delta-added' : isChanged ? 'arch-delta-changed' : ''
      const diffClass = diffKind ? `arch-diff-${diffKind}` : ''
      const layerClass = matchedBlocks ? (isMatch ? 'arch-block-match' : 'arch-block-dimmed') : ''
      const className = [layerClass, deltaClass, diffClass, isExpanded ? 'arch-container-expanded' : ''].filter(Boolean).join(' ') || undefined
      const layer = resolvedPattern?.layers.find(l => isBlockInLayer(b.id, l, resolvedPattern.layers))
      const color = isAdded
        ? 'var(--green)'
        : isChanged
          ? 'var(--amber)'
          : diffKind
            ? DIFF_BADGE_COLORS[diffKind]
            : isMatch && activeLayer ? layerColor(activeLayer.role) : layer ? layerColor(layer.role) : blockColor(b.kind)
      const tag = isAdded ? tr('mới') : isChanged ? tr('đổi') : diffKind ? vi.changes.tag[diffKind] : undefined

      const dims = cluster ?? { width: BOX_W, height: BOX_H }

      baseNodes.push({
        id: b.id,
        type: 'box',
        selected: b.id === initialParent,
        className,
        style: {
          ...(matchedBlocks ? { opacity: isDimmed ? 0.3 : 1 } : {}),
          ...(isExpanded ? { width: dims.width, height: dims.height } : {})
        },
        position: laid.pos[b.id] ?? { x: 0, y: 0 },
        initialWidth: dims.width,
        initialHeight: dims.height,
        data: {
          label: b.label,
          icon: BLOCK_ICONS[b.kind],
          sub: b.id === 'file:__(graphify-external)' ? tr('Ngoài dự án') : vi.arch.files(b.size),
          color,
          tag,
          strong: isMatch || isAdded || isChanged || diffKind === 'changed' || diffKind === 'gap',
          size: dims.width,
          width: dims.width,
          height: dims.height,
          expanded: isExpanded,
          expandLabel: isExpanded ? tr('Thu gọn khối {name}', { name: b.label }) : tr('Mở rộng khối {name} tại chỗ', { name: b.label }),
          onToggleExpand: b.drillable ? () => toggleExpandBlock(b) : undefined,
          dashed: b.kind === 'group'
        }
      })

      if (childView) {
        const origin = laid.pos[b.id]
        childView.blocks.forEach((child) => {
          const point = cluster.pos[child.id]
          const childDiff = !activeDelta && diffOverlayOn ? diffKindForBlockId(child.id, fileDiffMap) : null
          childNodes.push({
            id: `${b.id}::child::${child.id}`,
            type: 'box',
            parentId: b.id,
            extent: 'parent',
            className: ['arch-expanded-child', childDiff ? `arch-diff-${childDiff}` : ''].filter(Boolean).join(' '),
            position: {
              x: CONTAINER_PAD_X + point.x,
              y: CONTAINER_HEADER_H + point.y
            },
            initialWidth: BOX_W,
            initialHeight: BOX_H,
            data: {
              label: child.label,
              icon: BLOCK_ICONS[child.kind],
              sub: vi.arch.files(child.size),
              color: childDiff ? DIFF_BADGE_COLORS[childDiff] : blockColor(child.kind),
              tag: childDiff ? vi.changes.tag[childDiff] : undefined,
              size: BOX_W,
              dashed: child.kind === 'group'
            }
          })
        })
        for (const cl of childView.links) {
          childEdges.push(
            dotEdge({
              id: `${b.id}::child-edge::${cl.from}->${cl.to}`,
              source: `${b.id}::child::${cl.from}`,
              target: `${b.id}::child::${cl.to}`,
              points: cluster.routes[`${cl.from}->${cl.to}`]?.map(p => ({
                x: origin.x + CONTAINER_PAD_X + p.x, y: origin.y + CONTAINER_HEADER_H + p.y
              })),
              label: String(cl.count)
            })
          )
        }
      }
    }

    const maxY = Math.max(0, ...baseNodes.map(n => n.position.y + (n.initialHeight ?? BOX_H)))
    const removedNodes: Node<DotData>[] = (activeDelta?.removed_blocks ?? [])
      .filter((b) => !visibleBlockIds.has(b.id))
      .map((b, idx) => ({
        id: b.id,
        type: 'box',
        selected: false,
        className: 'arch-delta-removed',
        position: { x: idx * (BOX_W + 32), y: maxY + 56 },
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

    const baseEdges = laid.view.links
      .filter((l) => visibleBlockIds.has(l.from) && visibleBlockIds.has(l.to))
      .map((l) => {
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
        const edgeDimmed = matchedBlocks !== null && (!matchedBlocks.has(l.from) || !matchedBlocks.has(l.to))
        const deltaEdgeClass = isCycleOrRev ? 'arch-delta-cycle' : added ? 'arch-delta-added' : changed ? 'arch-delta-changed' : ''
        const className = [edgeDimmed ? 'arch-edge-dimmed' : '', deltaEdgeClass].filter(Boolean).join(' ')
        return className ? { ...edge, className } : edge
      })

    const allNodeIds = new Set([...visibleBlockIds, ...removedNodes.map((n) => n.id)])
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
      nodes: [...baseNodes, ...childNodes, ...removedNodes],
      edges: [...baseEdges, ...childEdges, ...removedEdges]
    }
  }, [laid, initialParent, locale, activeLayer, activeCapability, resolvedPattern, deltaMode, delta, diffOverlayOn, fileDiffMap, toggleExpandBlock])

  const edges = useMemo(() => {
    if (!hovered) return graph?.edges
    return graph?.edges.map(edge => edge.source === hovered || edge.target === hovered
      ? { ...edge, className: `${edge.className ?? ''} arch-linked` }
      : edge)
  }, [graph, hovered])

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
    if (n.id.includes('::child::')) {
      const [parentId, childId] = n.id.split('::child::')
      const child = laid?.groups[parentId]?.view.blocks.find((x) => x.id === childId)
      if (!child) return
      if (child.kind === 'file') onOpenNode(`${child.id.slice('file:'.length)}#file`)
      else if (child.drillable) setCrumbs((c) => [...c, { id: child.id, label: child.label }])
      return
    }
    const b = laid?.view.blocks.find((x) => x.id === n.id)
    if (!b) return
    if (b.kind === 'file') onOpenNode(`${b.id.slice('file:'.length)}#file`)
    else if (b.drillable) setCrumbs((c) => [...c, { id: b.id, label: b.label }])
  }
  const onEdgeClick = (_: unknown, e: Edge): void => {
    if (e.id.includes('::child-edge::')) {
      const [parentId, edgeKey] = e.id.split('::child-edge::')
      const link = laid?.groups[parentId]?.view.links.find((l) => `${l.from}->${l.to}` === edgeKey)
      if (link) openEvidence(link)
      return
    }
    const link = laid?.view.links.find((l) => `${l.from}->${l.to}` === e.id)
    if (link) openEvidence(link)
  }
  const labelOf = (id: string): string => {
    const direct = laid?.view.blocks.find((b: ArchBlock) => b.id === id)?.label
    if (direct) return direct
    for (const { view } of Object.values(laid?.groups ?? {})) {
      const found = view.blocks.find((b) => b.id === id)?.label
      if (found) return found
    }
    return id
  }

  const showRelations = panel ?? !narrow
  const links = (laid?.view.links ?? []).filter(l =>
    `${labelOf(l.from)} → ${labelOf(l.to)}`.toLowerCase().includes(query.trim().toLowerCase())
  )
  links.sort((a, b) => byName
    ? labelOf(a.from).localeCompare(labelOf(b.from)) || labelOf(a.to).localeCompare(labelOf(b.to))
    : b.count - a.count)
  const evidenceLinksCount = laid ? laid.view.links.filter((l) => l.count > 0).length : 0
  const totalLinksCount = laid ? laid.view.links.length : 0

  return (
    <div ref={canvas} className="arch-canvas" data-maximized={maximized || undefined} aria-busy={!laid && !error}>
      {/* Mọi thanh điều khiển nằm trong dòng chảy phía trên khung vẽ để không đè lên nhau hay lên sơ đồ. */}
      <div className="arch-top">
        <div className="arch-top-row">
          <div className="arch-mode-switch" role="group" aria-label={tr('Chế độ xem kiến trúc')}>
            <button
              type="button"
              className="arch-mode-btn"
              aria-pressed={archMode === 'blocks'}
              onClick={() => setArchMode('blocks')}
            >
              {tr('Sơ đồ khối')}
            </button>
            <button
              type="button"
              className="arch-mode-btn"
              aria-pressed={archMode === 'compare'}
              onClick={() => setArchMode('compare')}
            >
              {tr('So sánh mô hình')}
            </button>
          </div>
          {archMode === 'blocks' && (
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
          )}
          {archMode === 'blocks' && laid && (
            <div className="arch-tools">
              {resolvedPattern && resolvedPattern.layers.length > 0 && laid.view.blocks.length > 0 && (
                <label className="arch-filter">
                  <span>{tr('Tầng')}</span>
                  <select aria-label={tr('Lọc theo tầng mô hình')} title={resolvedPattern.primary_name}
                    value={activeLayerId ?? ''} onChange={(e) => selectLayer(e.target.value || null)}>
                    <option value="">{tr('Tất cả')}</option>
                    {resolvedPattern.layers.map((layer) => (
                      <option key={layer.id} value={layer.id}>{`${layer.label} (${layer.files})`}</option>
                    ))}
                  </select>
                </label>
              )}
              {laid.view.blocks.length > 0 && <CapabilityLens capabilities={capabilities} activeId={activeCapId} onSelect={setActiveCapId} />}
              {totalLinksCount > 0 && (
                <button type="button" className="arch-tool-btn" aria-expanded={!!evidence || showRelations}
                  onClick={() => { setPanel(!evidence && !showRelations); setEvidence(null) }}>
                  {tr('Quan hệ')} · {totalLinksCount}
                </button>
              )}
              <button type="button" className="arch-tool-btn" aria-label={tr('Phóng to sơ đồ')} aria-pressed={maximized}
                title={maximized ? tr('Thu nhỏ sơ đồ') : tr('Phóng to sơ đồ')} onClick={() => setMaximized(!maximized)}>
                ⛶
              </button>
              {diffSummary.total > 0 && !deltaMode && (
                <button
                  type="button"
                  className="arch-tool-btn"
                  aria-pressed={diffOverlayOn}
                  title={tr('Phủ thay đổi ({n})', { n: diffSummary.total })}
                  onClick={() => setDiffOverlayOn((v) => !v)}
                >
                  {tr('Thay đổi ({n})', { n: diffSummary.total })}
                </button>
              )}
              <details className="arch-pop arch-more" ref={moreRef}>
                <summary className="arch-tool-btn">{tr('Thêm')}</summary>
                <div className="arch-pop-body">
                  <button type="button" className="arch-tool-btn" aria-pressed={deltaMode}
                    onClick={() => { setDeltaMode((v) => !v); if (moreRef.current) moreRef.current.open = false }}>
                    {tr('So với commit/nhánh gốc')}
                  </button>
                  <NarrativeCard
                    projectId={projectId}
                    target="arch_labels"
                    title={tr('Nhãn khối AI')}
                    triggerLabel={tr('Tạo nhãn khối bằng AI')}
                    onOpenNode={onOpenNode}
                    onOpenCode={onOpenCode}
                    compact
                  />
                </div>
              </details>
            </div>
          )}
        </div>
        {archMode === 'blocks' && deltaMode && (
          <div className="arch-delta-bar" role="region" aria-label={tr('Khác biệt kiến trúc')}>
            {laid?.view.snapshots && laid.view.snapshots.length > 0 && (
              <select aria-label={tr('Mốc so sánh kiến trúc')} value={deltaBase} onChange={(e) => setDeltaBase(e.target.value)}>
                <option value="">{tr('Mốc gần nhất (tự động)')}</option>
                {laid.view.snapshots.map((snap) => (
                  <option key={snap.id} value={snap.commit_sha}>{snap.commit_sha.slice(0, 7)}</option>
                ))}
              </select>
            )}
            <button type="button" className="arch-tool-btn" onClick={() => setDeltaMode(false)}>{tr('Đóng so sánh')}</button>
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
      </div>
      {archMode === 'compare' ? (
        <div className="arch-compare-host">
          <PatternCompareView
            projectId={projectId}
            projectName={projectName}
            revision={revision}
            onOpenCode={(file, line) => onOpenCode?.(file, line ?? 1)}
            onOpenTab={onOpenTab}
            onLayerSelect={(layerId) => selectLayer(layerId)}
            onAskNex={onAskNex}
            onAskDraw={onAskDraw}
            onPinReport={onPinReport}
            onExport={onExportCompare}
            onCrossLink={onCrossLink}
            onReindex={onReindex}
          />
        </div>
      ) : (
      <div className="arch-stage">
        <div className="arch-drawing">
          <div className="legend muted">
            {!deltaMode && diffOverlayOn && diffSummary.total > 0 && (
              <div className="diff-overlay-legend" role="status" aria-label={tr('Chú giải lớp phủ thay đổi')}>
                {diffSummary.changed > 0 && <span className="diff-pill is-changed">{tr('Đổi')}: {diffSummary.changed}</span>}
                {diffSummary.impacted > 0 && <span className="diff-pill is-impacted">{tr('Ảnh hưởng')}: {diffSummary.impacted}</span>}
                {diffSummary.test > 0 && <span className="diff-pill is-test">{tr('Test')}: {diffSummary.test}</span>}
                {diffSummary.gap > 0 && <span className="diff-pill is-gap">{tr('Thiếu test')}: {diffSummary.gap}</span>}
              </div>
            )}
            <details className="arch-pop arch-help" ref={helpRef}>
              <summary className="arch-tool-btn" aria-label={tr('Chú giải')} title={tr('Chú giải')}>?</summary>
              <div className="arch-pop-body">
                <span>{vi.arch.legendArrow}</span>
                <span>{vi.arch.legendCount}</span>
                {totalLinksCount > 0 && (
                  <span className="arch-evidence-ratio">
                    {tr('Kết nối — {x}/{y} có bằng chứng', { x: evidenceLinksCount, y: totalLinksCount })}
                  </span>
                )}
              </div>
            </details>
          </div>
          {error && <CanvasState kind="error" message={msgText(error)} onRetry={() => setRetry((n) => n + 1)} />}
          {!laid && !error && <CanvasState kind="loading" message={tr('Đang tải kiến trúc…')} />}
          {laid?.view.blocks.length === 0 && !error && <CanvasState kind="empty" message={vi.arch.empty} />}
          {laid && laid.view.blocks.length > 0 && graph && (
            <ReactFlow
              className={deltaMode ? 'dot-graph show-edge-labels' : 'dot-graph'}
              colorMode={theme}
              key={JSON.stringify([current, Object.keys(laid.groups)])}
              nodes={graph.nodes}
              edges={edges}
              onNodeMouseEnter={(_, node) => setHovered(node.id)}
              onNodeMouseLeave={() => setHovered(null)}
              nodeTypes={dotNodeTypes}
              edgeTypes={dotEdgeTypes}
              minZoom={0.2}
              onNodeClick={onNodeClick}
              onEdgeClick={onEdgeClick}
              nodesDraggable={false}
            >
              <Background />
              <Controls showInteractive={false} aria-label={tr('Điều khiển sơ đồ')} />
              <ZoomLevel />
              <AutoFit padding={0.05} />
            </ReactFlow>
          )}
        </div>
        {!evidence && showRelations && totalLinksCount > 0 && (
          <aside className="arch-relations">
            <div className="arch-search">
              <input type="search" aria-label={tr('Tìm quan hệ')} placeholder={tr('Tìm quan hệ')} value={query} onChange={e => setQuery(e.target.value)} />
              <button type="button" className="arch-tool-btn" aria-label={tr('Sắp xếp theo tên')} aria-pressed={byName}
                onClick={() => setByName(!byName)}>{byName ? 'A–Z' : '9–1'}</button>
            </div>
            {links.length === 0 && <p className="muted">{tr('Không có kết quả')}</p>}
            <ul className="relations" aria-label={vi.arch.relations}>
              {links.map((l) => (
                <li key={`${l.from}->${l.to}`}>
                  <button type="button" onClick={() => openEvidence(l)}>
                    {`${labelOf(l.from)} → ${labelOf(l.to)}`} <b>{l.count}</b>
                  </button>
                </li>
              ))}
            </ul>
          </aside>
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
      )}
    </div>
  )
}
