import type { C4Edge, C4Level, C4ModelData, C4Node, C4NodeKind } from '@nexgraph/contracts/m2-views'
import type {
  CreatePinnedReportInput,
  CrossLinkEntity,
  CrossLinkTarget,
  ViewConfidence,
  ViewEvidenceItem,
  ViewExportFormat,
  ViewSummaryData
} from '@nexgraph/contracts/view-shell'
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps
} from '@xyflow/react'
import { type CSSProperties, useCallback, useEffect, useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { useTheme } from '../../shared/lib/useTheme'
import { AutoFit } from '../../shared/ui/AutoFit'
import { CanvasState } from '../../shared/ui/CanvasState'
import { dotEdge, dotEdgeTypes, type Pt } from '../../shared/ui/dotGraph'
import { Icon } from '../../shared/ui/icons'
import { ViewShell, breakablePath, type ViewAskContext } from '../../shared/ui/ViewShell'
import { layoutDiagram } from '../architecture/layout/elkLayoutService'
import './c4-view.css'

interface C4Bridge {
  c4?: {
    get?: (projectId: string, level: C4Level) => Promise<C4ModelData>
  }
  report?: {
    pin?: (projectId: string, input: CreatePinnedReportInput) => Promise<unknown>
  }
  exporter?: {
    png?: (
      projectId: string,
      rect?: { x: number; y: number; width: number; height: number },
      options?: { mode?: string; hiRes?: boolean }
    ) => Promise<string | null>
  }
}

export interface C4ViewProps {
  projectId: string
  projectName?: string
  revision?: number
  initialLevel?: C4Level
  /** Dữ liệu truyền trực tiếp cho unit test hoặc preloaded state. */
  data?: C4ModelData | null
  /** Bộ nạp mô hình C4 theo cấp độ; mặc định gọi `window.nexgraph.c4.get(projectId, level)`. */
  loadC4?: (projectId: string, level: C4Level) => Promise<C4ModelData>
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onOpenNode?: (nodeId: string) => void
  onOpenTab?: (tabId: string) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExport?: (format: ViewExportFormat | 'plantuml', data: C4ModelData) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
}

const C4_LEVELS: readonly { id: C4Level; label: string; hint: string }[] = [
  { id: 'context', label: 'Context', hint: 'Hệ thống, tác nhân và dịch vụ ngoài' },
  { id: 'container', label: 'Container', hint: 'Ứng dụng, API, Worker, DB và Cache' },
  { id: 'component', label: 'Component', hint: 'Các khối và mô-đun bên trong hệ thống' }
]

const C4_KIND_BADGE: Record<C4NodeKind, { tag: string; toneClass: string; color: string }> = {
  person: { tag: '[Person]', toneClass: 'is-person', color: 'var(--violet)' },
  system: { tag: '[System]', toneClass: 'is-system', color: 'var(--blue)' },
  external: { tag: '[External]', toneClass: 'is-external', color: 'var(--amber)' },
  container: { tag: '[Container]', toneClass: 'is-container', color: 'var(--teal)' },
  database: { tag: '[Database]', toneClass: 'is-database', color: 'var(--green)' },
  component: { tag: '[Component]', toneClass: 'is-component', color: 'var(--blue)' }
}

const C4_EXPORT_FORMATS: readonly ViewExportFormat[] = ['mermaid', 'svg', 'png', 'markdown']
const C4_BOX_W = 224
const C4_BOX_H = 92

interface C4FlowNodeData extends Record<string, unknown> {
  label: string
  kind: C4NodeKind
  badge: string
  toneClass: string
  color: string
  technology?: string | null
  description?: string | null
  external?: boolean
  metaLine?: string
}

const hiddenHandleStyle: CSSProperties = { opacity: 0, left: '50%', top: '50%', pointerEvents: 'none' }

function C4BoxNode({ data, selected }: NodeProps<Node<C4FlowNodeData>>) {
  return (
    <div
      className={`c4-node ${data.toneClass}${selected ? ' is-selected' : ''}${data.external ? ' is-dashed' : ''}`}
      style={{ width: C4_BOX_W, minHeight: C4_BOX_H, '--c4-accent': data.color } as CSSProperties}
      title={data.description ? `${data.label} — ${data.description}` : data.label}
    >
      <Handle type="target" position={Position.Top} style={hiddenHandleStyle} isConnectable={false} />
      <Handle type="source" position={Position.Bottom} style={hiddenHandleStyle} isConnectable={false} />
      <div className="c4-node-head">
        <span className="c4-node-badge">{data.badge}</span>
        {data.technology && <span className="c4-node-tech">{data.technology}</span>}
      </div>
      <div className="c4-node-title">{data.label}</div>
      {data.description && <div className="c4-node-desc">{data.description}</div>}
      {data.metaLine && <div className="c4-node-meta">{data.metaLine}</div>}
    </div>
  )
}

const c4NodeTypes = { c4Box: C4BoxNode }

function safeC4Id(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_]/g, '_')
  return cleaned ? `n_${cleaned}` : 'n_item'
}

function escapeC4Text(value: string | null | undefined): string {
  return (value ?? '').replace(/["\r\n]+/g, ' ').trim()
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

interface NormalizedC4 {
  level: C4Level
  title?: string
  description?: string
  system_name?: string
  nodes: C4Node[]
  edges: C4Edge[]
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
  mermaid?: string
  plantuml?: string
}

function normalizeC4Model(raw: C4ModelData, activeLevel: C4Level): NormalizedC4 {
  const effectiveLevel = raw.levels ? activeLevel : (raw.level ?? activeLevel)
  const levelBucket = raw.levels?.[effectiveLevel]
  const rawMermaid = typeof raw.mermaid === 'string' ? raw.mermaid : raw.mermaid?.[effectiveLevel]
  const rawPlantuml = typeof raw.plantuml === 'string' ? raw.plantuml : raw.plantuml?.[effectiveLevel]
  return {
    level: effectiveLevel,
    title: raw.title ?? (raw.project_name ? `${raw.project_name} (${effectiveLevel})` : undefined),
    description: raw.description,
    system_name: raw.system_name ?? raw.project_name,
    nodes: levelBucket?.nodes ?? raw.nodes ?? [],
    edges: levelBucket?.edges ?? raw.edges ?? [],
    confidence: raw.confidence,
    evidence: raw.evidence,
    mermaid: rawMermaid,
    plantuml: rawPlantuml
  }
}

/** Sinh mã Mermaid C4 tất định (C4Context / C4Container / C4Component). */
export function buildC4Mermaid(rawModel: C4ModelData, activeLevel: C4Level = 'context'): string {
  const model = normalizeC4Model(rawModel, rawModel.level ?? activeLevel)
  if (model.mermaid?.trim()) return model.mermaid
  const header =
    model.level === 'context'
      ? 'C4Context'
      : model.level === 'container'
        ? 'C4Container'
        : 'C4Component'
  const lines: string[] = [
    header,
    `  title ${escapeC4Text(model.title || model.system_name || `C4 ${model.level}`)}`
  ]
  for (const node of model.nodes) {
    const nid = safeC4Id(node.id)
    const label = escapeC4Text(node.label)
    const tech = escapeC4Text(node.technology)
    const desc = escapeC4Text(node.description)
    if (node.kind === 'person') {
      lines.push(`  Person(${nid}, "${label}", "${desc}")`)
    } else if (node.kind === 'external') {
      lines.push(`  System_Ext(${nid}, "${label}", "${desc || tech}")`)
    } else if (node.kind === 'database') {
      lines.push(`  ContainerDb(${nid}, "${label}", "${tech || 'Database'}", "${desc}")`)
    } else if (node.kind === 'container') {
      lines.push(`  Container(${nid}, "${label}", "${tech || 'Service'}", "${desc}")`)
    } else if (node.kind === 'component') {
      lines.push(`  Component(${nid}, "${label}", "${tech || 'Module'}", "${desc}")`)
    } else {
      lines.push(`  System(${nid}, "${label}", "${desc || tech}")`)
    }
  }
  for (const edge of model.edges) {
    const src = safeC4Id(edge.source)
    const dst = safeC4Id(edge.target)
    const label = escapeC4Text(edge.label || 'uses')
    const tech = escapeC4Text(edge.technology || edge.protocol)
    lines.push(tech ? `  Rel(${src}, ${dst}, "${label}", "${tech}")` : `  Rel(${src}, ${dst}, "${label}")`)
  }
  return `${lines.join('\n')}\n`
}

/** Sinh mã PlantUML C4 tất định tương thích C4-PlantUML. */
export function buildC4PlantUml(rawModel: C4ModelData, activeLevel: C4Level = 'context'): string {
  const model = normalizeC4Model(rawModel, rawModel.level ?? activeLevel)
  if (model.plantuml?.trim()) return model.plantuml
  const includeFile =
    model.level === 'context'
      ? 'C4_Context.puml'
      : model.level === 'container'
        ? 'C4_Container.puml'
        : 'C4_Component.puml'
  const lines: string[] = [
    '@startuml',
    `!include ${includeFile}`,
    `title ${escapeC4Text(model.title || model.system_name || `C4 ${model.level}`)}`,
    ''
  ]
  for (const node of model.nodes) {
    const nid = safeC4Id(node.id)
    const label = escapeC4Text(node.label)
    const tech = escapeC4Text(node.technology)
    const desc = escapeC4Text(node.description)
    if (node.kind === 'person') {
      lines.push(`Person(${nid}, "${label}", "${desc}")`)
    } else if (node.kind === 'external') {
      lines.push(`System_Ext(${nid}, "${label}", "${desc || tech}")`)
    } else if (node.kind === 'database') {
      lines.push(`ContainerDb(${nid}, "${label}", "${tech || 'Database'}", "${desc}")`)
    } else if (node.kind === 'container') {
      lines.push(`Container(${nid}, "${label}", "${tech || 'Service'}", "${desc}")`)
    } else if (node.kind === 'component') {
      lines.push(`Component(${nid}, "${label}", "${tech || 'Module'}", "${desc}")`)
    } else {
      lines.push(`System(${nid}, "${label}", "${desc || tech}")`)
    }
  }
  if (model.edges.length > 0) lines.push('')
  for (const edge of model.edges) {
    const src = safeC4Id(edge.source)
    const dst = safeC4Id(edge.target)
    const label = escapeC4Text(edge.label || 'uses')
    const tech = escapeC4Text(edge.technology || edge.protocol)
    lines.push(tech ? `Rel(${src}, ${dst}, "${label}", "${tech}")` : `Rel(${src}, ${dst}, "${label}")`)
  }
  lines.push('@enduml')
  return `${lines.join('\n')}\n`
}

/** Sinh tài liệu Markdown cho mô hình C4. */
export function buildC4Markdown(rawModel: C4ModelData, activeLevel: C4Level = 'context'): string {
  const model = normalizeC4Model(rawModel, rawModel.level ?? activeLevel)
  const lines: string[] = [
    `# ${model.title || `C4 (${model.level})`}`,
    '',
    model.description || `${model.nodes.length} nodes · ${model.edges.length} relations`,
    '',
    '| ID | Tên | Loại | Công nghệ | Mô tả |',
    '| --- | --- | --- | --- | --- |'
  ]
  for (const n of model.nodes) {
    lines.push(
      `| \`${n.id}\` | ${n.label} | ${C4_KIND_BADGE[n.kind]?.tag ?? n.kind} | ${n.technology ?? '—'} | ${n.description ?? '—'} |`
    )
  }
  if (model.edges.length > 0) {
    lines.push('', '## Quan hệ', '', '| Nguồn | Đích | Nhãn | Giao thức / Công nghệ |', '| --- | --- | --- | --- |')
    for (const e of model.edges) {
      lines.push(`| \`${e.source}\` | \`${e.target}\` | ${e.label ?? '—'} | ${e.technology ?? e.protocol ?? '—'} |`)
    }
  }
  return `${lines.join('\n')}\n`
}

/** Sinh SVG tĩnh của sơ đồ C4 theo toạ độ ELK hoặc lưới fallback. */
export function buildC4Svg(rawModel: C4ModelData, positions: Record<string, Pt> = {}, activeLevel: C4Level = 'context'): string {
  const model = normalizeC4Model(rawModel, rawModel.level ?? activeLevel)
  const cols = Math.max(1, Math.min(3, model.nodes.length))
  const resolved: Record<string, Pt> = {}
  model.nodes.forEach((n, idx) => {
    resolved[n.id] = positions[n.id] ?? {
      x: 24 + (idx % cols) * (C4_BOX_W + 48),
      y: 56 + Math.floor(idx / cols) * (C4_BOX_H + 44)
    }
  })
  const maxX = Math.max(480, ...Object.values(resolved).map((p) => p.x + C4_BOX_W + 24))
  const maxY = Math.max(240, ...Object.values(resolved).map((p) => p.y + C4_BOX_H + 24))
  const edgesSvg = model.edges
    .map((e) => {
      const a = resolved[e.source]
      const b = resolved[e.target]
      if (!a || !b) return ''
      const x1 = a.x + C4_BOX_W / 2
      const y1 = a.y + C4_BOX_H / 2
      const x2 = b.x + C4_BOX_W / 2
      const y2 = b.y + C4_BOX_H / 2
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#8a93b8" stroke-width="1.5" />`
    })
    .join('')
  const nodesSvg = model.nodes
    .map((n) => {
      const p = resolved[n.id]
      const badge = C4_KIND_BADGE[n.kind]?.tag ?? `[${n.kind}]`
      return `<g transform="translate(${p.x},${p.y})"><rect width="${C4_BOX_W}" height="${C4_BOX_H}" rx="8" fill="#ffffff" stroke="#205eac" stroke-width="1.5" /><text x="10" y="20" font-family="monospace" font-size="10" fill="#506176">${escapeXml(badge)}</text><text x="10" y="42" font-family="sans-serif" font-size="13" font-weight="600" fill="#172536">${escapeXml(n.label)}</text><text x="10" y="62" font-family="monospace" font-size="11" fill="#08746d">${escapeXml(n.technology ?? '')}</text></g>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${maxX}" height="${maxY}" viewBox="0 0 ${maxX} ${maxY}"><rect width="100%" height="100%" fill="#f4f6f9" /><text x="20" y="30" font-family="sans-serif" font-size="15" font-weight="700" fill="#172536">${escapeXml(model.title || `C4 ${model.level}`)}</text>${edgesSvg}${nodesSvg}</svg>`
}

function triggerDownload(filename: string, content: string, mime: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

function formatNodeMeta(node: C4Node): string | undefined {
  const m = node.metrics
  if (!m) return undefined
  const parts: string[] = []
  if (m.files != null && m.files > 0) parts.push(`${formatNumber(m.files)} ${tr('tệp')}`)
  if (m.routes != null && m.routes > 0) parts.push(`${formatNumber(m.routes)} route`)
  if (m.tables != null && m.tables > 0) parts.push(`${formatNumber(m.tables)} ${tr('bảng')}`)
  return parts.length > 0 ? parts.join(' · ') : undefined
}

function edgeDisplayLabel(edge: C4Edge): string | undefined {
  const parts = [edge.label, edge.technology || edge.protocol].filter(Boolean)
  if (parts.length > 0) return parts.join(' · ')
  if (edge.edge_count != null && edge.edge_count > 0) return `${edge.edge_count}`
  return undefined
}

/**
 * Thẻ Kiến trúc C4 (M2): 3 mức Context → Container → Component.
 * Vẽ bằng React Flow + ELK (proOptions={{ hideAttribution: true }}) bên trong ViewShell.
 */
export function C4View({
  projectId,
  projectName,
  revision = 0,
  initialLevel = 'context',
  data: injectedData,
  loadC4,
  onOpenCode,
  onOpenNode,
  onOpenTab,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExport,
  onCrossLink,
  onReindex
}: C4ViewProps) {
  const theme = useTheme()
  const locale = useLocale()
  const [level, setLevel] = useState<C4Level>(injectedData?.level ?? initialLevel)
  const [fetchedData, setFetchedData] = useState<C4ModelData | null>(injectedData ?? null)
  const [loading, setLoading] = useState(injectedData === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [layout, setLayout] = useState<{ pos: Record<string, Pt>; routes: Record<string, Pt[]> } | null>(null)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [showExternalsOnly, setShowExternalsOnly] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [busyAction, setBusyAction] = useState<'export' | 'pin' | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)

  useEffect(() => {
    if (injectedData && !loadC4) {
      setFetchedData(injectedData)
      if (injectedData.level) setLevel(injectedData.level)
      setLoading(false)
      setError(null)
      return
    }
    void revision
    void reloadSeq
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as C4Bridge | undefined) : undefined
    const loader = loadC4 ?? bridge?.c4?.get
    if (!loader) {
      if (injectedData !== undefined) setFetchedData(injectedData)
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    void loader(projectId, level)
      .then((res) => {
        if (!alive) return
        setFetchedData(res)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setError(errorMsg(err))
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, level, revision, reloadSeq, injectedData, loadC4])

  const rawModel = loadC4 ? fetchedData : (injectedData !== undefined ? injectedData : fetchedData)
  const model = useMemo(
    () => (rawModel ? normalizeC4Model(rawModel, level) : null),
    [rawModel, level]
  )

  const visibleNodes = useMemo(() => {
    if (!model) return []
    if (!showExternalsOnly) return model.nodes
    return model.nodes.filter((n) => n.external || n.kind === 'external' || n.kind === 'database')
  }, [model, showExternalsOnly])

  const visibleNodeIds = useMemo(() => new Set(visibleNodes.map((n) => n.id)), [visibleNodes])

  const visibleEdges = useMemo(() => {
    if (!model) return []
    return model.edges.filter((e) => visibleNodeIds.has(e.source) && visibleNodeIds.has(e.target))
  }, [model, visibleNodeIds])

  useEffect(() => {
    if (visibleNodes.length === 0) {
      setLayout({ pos: {}, routes: {} })
      return
    }
    let alive = true
    void layoutDiagram(
      visibleNodes.map((n) => ({ id: n.id, width: C4_BOX_W, height: C4_BOX_H })),
      visibleEdges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
      'layered-down'
    )
      .then((res) => {
        if (alive) setLayout(res)
      })
      .catch(() => {
        if (!alive) return
        const fallbackPos: Record<string, Pt> = {}
        visibleNodes.forEach((n, idx) => {
          fallbackPos[n.id] = { x: (idx % 3) * (C4_BOX_W + 40), y: Math.floor(idx / 3) * (C4_BOX_H + 40) }
        })
        setLayout({ pos: fallbackPos, routes: {} })
      })
    return () => {
      alive = false
    }
  }, [visibleNodes, visibleEdges])

  const flowGraph = useMemo(() => {
    void locale
    if (!layout) return null
    const nodes: Node<C4FlowNodeData>[] = visibleNodes.map((n) => {
      const meta = C4_KIND_BADGE[n.kind] ?? C4_KIND_BADGE.component
      return {
        id: n.id,
        type: 'c4Box',
        selected: n.id === selectedNodeId,
        position: layout.pos[n.id] ?? { x: 0, y: 0 },
        initialWidth: C4_BOX_W,
        initialHeight: C4_BOX_H,
        data: {
          label: n.label,
          kind: n.kind,
          badge: meta.tag,
          toneClass: meta.toneClass,
          color: meta.color,
          technology: n.technology,
          description: n.description,
          external: Boolean(n.external || n.kind === 'external'),
          metaLine: formatNodeMeta(n)
        }
      }
    })
    const edges: Edge[] = visibleEdges.map((e) =>
      dotEdge({
        id: e.id,
        source: e.source,
        target: e.target,
        label: edgeDisplayLabel(e),
        points: layout.routes[e.id],
        dashed: Boolean(e.is_external)
      })
    )
    return { nodes, edges }
  }, [layout, locale, visibleNodes, visibleEdges, selectedNodeId])

  const selectedNode = useMemo(
    () => visibleNodes.find((n) => n.id === selectedNodeId) ?? null,
    [visibleNodes, selectedNodeId]
  )

  const summaryData: ViewSummaryData | undefined = useMemo(() => {
    if (!model) return undefined
    const externalCount = model.nodes.filter((n) => n.external || n.kind === 'external').length
    const dbCount = model.nodes.filter((n) => n.kind === 'database').length
    const levelLabel = C4_LEVELS.find((l) => l.id === model.level)?.label ?? model.level
    return {
      title: model.title || tr('Kiến trúc C4 ({level})', { level: levelLabel }),
      description:
        model.description ||
        tr('Sơ đồ C4 mức {level} gồm {nodes} thành phần và {edges} luồng phụ thuộc.', {
          level: levelLabel,
          nodes: formatNumber(model.nodes.length),
          edges: formatNumber(model.edges.length)
        }),
      confidence: model.confidence ?? (model.nodes.length > 0 ? 'INFERRED' : 'AMBIGUOUS'),
      metrics: [
        { id: 'c4_nodes', label: tr('Thành phần'), value: formatNumber(model.nodes.length), tone: 'blue' },
        { id: 'c4_edges', label: tr('Liên kết'), value: formatNumber(model.edges.length), tone: 'teal' },
        { id: 'c4_external', label: tr('Dịch vụ ngoài'), value: formatNumber(externalCount), tone: externalCount > 0 ? 'amber' : 'neutral' },
        { id: 'c4_db', label: tr('Cơ sở dữ liệu'), value: formatNumber(dbCount), tone: dbCount > 0 ? 'green' : 'neutral' }
      ]
    }
  }, [model])

  const evidenceItems: ViewEvidenceItem[] = useMemo(() => {
    if (!model) return []
    const items: ViewEvidenceItem[] = [...(model.evidence ?? [])]
    const seen = new Set(items.map((item) => `${item.file}:${item.line}`))
    for (const node of model.nodes) {
      if (!node.file) continue
      const key = `${node.file}:${node.line ?? 1}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        id: `c4:${node.id}`,
        file: node.file,
        line: node.line ?? 1,
        label: `${C4_KIND_BADGE[node.kind]?.tag ?? ''} ${node.label}`.trim(),
        snippet: node.technology ?? undefined,
        confidence: node.confidence ?? model.confidence
      })
    }
    return items
  }, [model])

  const handleExport = useCallback(
    async (format: ViewExportFormat | 'plantuml') => {
      if (!model || !rawModel) return
      setBusyAction('export')
      setNotice(null)
      try {
        if (onExport) {
          await onExport(format, rawModel)
          setNotice(msg('Đã xuất sơ đồ C4 ({format}).', { format: format.toUpperCase() }))
          return
        }
        const safeName = (projectName || 'nexgraph-c4').replace(/[^a-zA-Z0-9_-]+/g, '-')
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as C4Bridge | undefined) : undefined
        if (format === 'mermaid') {
          triggerDownload(`${safeName}-c4-${model.level}.mmd`, buildC4Mermaid(rawModel, model.level), 'text/plain;charset=utf-8')
          setNotice(msg('Đã xuất Mermaid C4 (.mmd).'))
        } else if (format === 'plantuml') {
          triggerDownload(`${safeName}-c4-${model.level}.puml`, buildC4PlantUml(rawModel, model.level), 'text/plain;charset=utf-8')
          setNotice(msg('Đã xuất PlantUML C4 (.puml).'))
        } else if (format === 'markdown') {
          triggerDownload(`${safeName}-c4-${model.level}.md`, buildC4Markdown(rawModel, model.level), 'text/markdown;charset=utf-8')
          setNotice(msg('Đã xuất tài liệu C4 Markdown (.md).'))
        } else if (format === 'svg') {
          triggerDownload(`${safeName}-c4-${model.level}.svg`, buildC4Svg(rawModel, layout?.pos, model.level), 'image/svg+xml;charset=utf-8')
          setNotice(msg('Đã xuất SVG sơ đồ C4.'))
        } else if (format === 'png') {
          const saved = await bridge?.exporter?.png?.(projectId, undefined, { mode: `c4-${model.level}`, hiRes: true })
          if (saved) setNotice(msg('Đã lưu ảnh: {path}', { path: saved }))
        }
      } finally {
        setBusyAction(null)
      }
    },
    [layout, model, onExport, projectId, projectName, rawModel]
  )

  const handlePin = useCallback(async () => {
    if (!model) return
    setBusyAction('pin')
    try {
      const payload: CreatePinnedReportInput = {
        view_id: 'c4',
        title: `C4 ${model.level}: ${model.nodes.length} nodes`,
        kind: 'diagram',
        data: {
          level: model.level,
          nodes: model.nodes.slice(0, 20).map((n) => ({
            id: n.id,
            label: n.label,
            kind: n.kind,
            technology: n.technology ?? null
          })),
          mermaid: buildC4Mermaid(model)
        }
      }
      if (onPinReport) {
        await onPinReport(payload)
      } else {
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as C4Bridge | undefined) : undefined
        await bridge?.report?.pin?.(projectId, payload)
      }
      setPinned(true)
      setNotice(msg('Đã ghim sơ đồ C4 vào Báo cáo.'))
    } finally {
      setBusyAction(null)
    }
  }, [model, onPinReport, projectId])

  const handleCrossLink = useCallback(
    (target: CrossLinkTarget, entity?: CrossLinkEntity) => {
      if (onCrossLink) onCrossLink(target, entity)
      else onOpenTab?.(target)
    },
    [onCrossLink, onOpenTab]
  )

  if (loading) {
    return (
      <ViewShell viewId="c4" title={tr('Kiến trúc C4')}>
        <CanvasState kind="loading" message={tr('Đang dựng mô hình kiến trúc C4…')} />
      </ViewShell>
    )
  }

  if (error) {
    return (
      <ViewShell viewId="c4" title={tr('Kiến trúc C4')}>
        <CanvasState kind="error" message={msgText(error)} onRetry={() => setReloadSeq((n) => n + 1)} />
      </ViewShell>
    )
  }

  const isEmpty = !model || model.nodes.length === 0

  const toolbar = (
    <div className="c4-toolbar">
      <div className="c4-level-tabs" role="tablist" aria-label={tr('Cấp độ sơ đồ C4')}>
        {C4_LEVELS.map((lv) => (
          <button
            key={lv.id}
            type="button"
            role="tab"
            aria-selected={level === lv.id}
            className="c4-level-tab"
            title={tr(lv.hint)}
            onClick={() => {
              setSelectedNodeId(null)
              setLevel(lv.id)
            }}
          >
            {lv.label}
          </button>
        ))}
      </div>

      {!isEmpty && (
        <>
          <button
            type="button"
            className="c4-filter-btn"
            aria-pressed={showExternalsOnly}
            onClick={() => setShowExternalsOnly((v) => !v)}
          >
            {tr('Chỉ dịch vụ ngoài & DB')}
          </button>
          <button
            type="button"
            className="c4-filter-btn"
            onClick={() => void handleExport('plantuml')}
          >
            PlantUML C4
          </button>
        </>
      )}
    </div>
  )

  return (
    <ViewShell
      viewId="c4"
      title={tr('Kiến trúc C4')}
      summary={summaryData}
      toolbar={toolbar}
      filters={{ level, showExternalsOnly }}
      entityIds={selectedNode ? [selectedNode.id] : visibleNodes.slice(0, 12).map((n) => n.id)}
      exportFormats={isEmpty ? undefined : C4_EXPORT_FORMATS}
      onExport={isEmpty ? undefined : (fmt) => void handleExport(fmt)}
      onAskNex={isEmpty ? undefined : onAskNex}
      onAskDraw={isEmpty ? undefined : onAskDraw}
      onPinReport={isEmpty ? undefined : () => void handlePin()}
      pinned={pinned}
      busyAction={busyAction}
      crossLinkEntity={
        selectedNode
          ? {
              id: selectedNode.node_id ?? selectedNode.id,
              label: selectedNode.label,
              kind: selectedNode.kind,
              file: selectedNode.file ?? undefined,
              line: selectedNode.line ?? undefined
            }
          : undefined
      }
      crossLinkTargets={['graph', 'flows', 'database', 'api', 'changes']}
      onCrossLink={onCrossLink || onOpenTab ? handleCrossLink : undefined}
      evidence={evidenceItems}
      onOpenCode={onOpenCode}
      empty={isEmpty}
      emptyGuide={{
        title: tr('Chưa dựng được mô hình C4'),
        reason: tr('Không tìm thấy đủ khối cấu trúc, container hoặc phụ thuộc ngoài để dựng sơ đồ C4 ở cấp độ này.'),
        supportedItems: ['Context (Person / System / External)', 'Container (Web / API / Worker / DB)', 'Component (Module / Block)'],
        supportedLabel: tr('Cấp độ C4 hỗ trợ'),
        actionLabel: onReindex ? tr('Quét lại dự án') : onOpenTab ? tr('Mở Kiến trúc') : undefined,
        onAction: onReindex ?? (onOpenTab ? () => onOpenTab('arch') : undefined)
      }}
    >
      {model && !isEmpty && (
        <div className="c4-root">
          {notice && (
            <p className="c4-notice" role="status">
              {msgText(notice)}
            </p>
          )}
          <div className="c4-stage">
            <div className="c4-canvas-wrap">
              {flowGraph ? (
                <ReactFlow
                  className="c4-flow dot-graph show-edge-labels"
                  colorMode={theme}
                  proOptions={{ hideAttribution: true }}
                  nodes={flowGraph.nodes}
                  edges={flowGraph.edges}
                  nodeTypes={c4NodeTypes}
                  edgeTypes={dotEdgeTypes}
                  minZoom={0.2}
                  nodesDraggable={false}
                  onNodeClick={(_, node) => setSelectedNodeId(node.id)}
                  onPaneClick={() => setSelectedNodeId(null)}
                >
                  <Background />
                  <Controls showInteractive={false} aria-label={tr('Điều khiển sơ đồ C4')} />
                  <AutoFit padding={0.12} resetKey={`${model.level}:${visibleNodes.length}:${showExternalsOnly}`} />
                </ReactFlow>
              ) : (
                <CanvasState kind="loading" message={tr('Đang sắp xếp bố cục C4…')} />
              )}
            </div>

            {selectedNode && (
              <aside className="c4-inspector" aria-label={tr('Chi tiết thành phần C4')}>
                <div className="c4-inspector-head">
                  <span className={`c4-inspector-badge ${C4_KIND_BADGE[selectedNode.kind]?.toneClass ?? ''}`}>
                    {C4_KIND_BADGE[selectedNode.kind]?.tag ?? `[${selectedNode.kind}]`}
                  </span>
                  <strong className="c4-inspector-title">{selectedNode.label}</strong>
                  {selectedNode.technology && <span className="c4-node-tech">{selectedNode.technology}</span>}
                  <button
                    type="button"
                    className="c4-inspector-close"
                    aria-label={tr('Đóng chi tiết')}
                    onClick={() => setSelectedNodeId(null)}
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
                {selectedNode.description && <p className="c4-inspector-desc">{selectedNode.description}</p>}
                <div className="c4-inspector-actions">
                  {selectedNode.file && (
                    <button
                      type="button"
                      className="c4-link-btn"
                      onClick={() => onOpenCode(selectedNode.file as string, selectedNode.line ?? 1)}
                    >
                      {breakablePath(selectedNode.file)}:{selectedNode.line ?? 1}
                    </button>
                  )}
                  {selectedNode.node_id && onOpenNode && (
                    <button
                      type="button"
                      className="c4-filter-btn"
                      onClick={() => onOpenNode(selectedNode.node_id as string)}
                    >
                      {tr('Mở trong Graph')}
                    </button>
                  )}
                </div>
              </aside>
            )}
          </div>
        </div>
      )}
    </ViewShell>
  )
}
