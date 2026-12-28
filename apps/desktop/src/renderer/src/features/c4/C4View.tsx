import type { C4Edge, C4Level, C4ModelData, C4Node, C4NodeKind } from '@nexgraph/contracts/m2-views'
import type { C4ProjectionData, C4ProjectionLink, C4ProjectionMode } from '@nexgraph/contracts/m3-analysis'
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
  BaseEdge,
  Controls,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  Handle,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
  useReactFlow
} from '@xyflow/react'
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { useCommand } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { useTheme } from '../../shared/lib/useTheme'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import { AutoFit } from '../../shared/ui/AutoFit'
import { CanvasState } from '../../shared/ui/CanvasState'
import { DotEdge, dotEdge, type Pt, roundedPath } from '../../shared/ui/dotGraph'
import { Icon } from '../../shared/ui/icons'
import { breakablePath, type ViewAskContext, ViewShell } from '../../shared/ui/ViewShell'
import { layoutDiagram } from '../architecture/layout/elkLayoutService'
import './c4-view.css'

interface C4Bridge {
  c4?: {
    get?: (
      projectId: string,
      levelOrOpts?: C4Level | { level?: C4Level; lang?: 'vi' | 'en'; projection?: C4ProjectionMode },
      lang?: 'vi' | 'en'
    ) => Promise<C4ModelDataWithM3>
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

export type C4NodeWithM3 = C4Node & {
  namespace?: string | null
  provenance?: C4ProjectionLink['provenance']
  deployment_ids?: string[]
  flow_ids?: number[]
  route_ids?: string[]
}

export type C4ModelDataWithM3 = Omit<C4ModelData, 'nodes' | 'levels'> & {
  nodes?: C4NodeWithM3[]
  levels?: Partial<Record<C4Level, { nodes: C4NodeWithM3[]; edges: C4Edge[] }>>
  projections?: Partial<Record<C4ProjectionMode, C4ProjectionData>>
}

export interface C4ViewProps {
  projectId: string
  projectName?: string
  revision?: number
  initialLevel?: C4Level
  initialProjection?: C4ProjectionMode
  /** Dữ liệu truyền trực tiếp cho unit test hoặc preloaded state. */
  data?: C4ModelDataWithM3 | null
  /** Bộ nạp mô hình C4 theo cấp độ & phép chiếu; mặc định gọi `window.nexgraph.c4.get(projectId, { level, lang, projection })`. */
  loadC4?: (projectId: string, level: C4Level, projection?: C4ProjectionMode) => Promise<C4ModelDataWithM3>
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

const C4_PROJECTIONS: readonly { id: C4ProjectionMode; label: string; hint: string }[] = [
  { id: 'structure', label: 'Cấu trúc', hint: 'Sơ đồ cấu trúc C4 tĩnh theo cấp độ' },
  { id: 'sequence', label: 'Trình tự', hint: 'Nối khối C4 với luồng xử lý và route nghiệp vụ' },
  { id: 'deployment', label: 'Triển khai', hint: 'Nối khối C4 với namespace, container và workload triển khai' }
]

const PROVENANCE_META: Record<C4ProjectionLink['provenance'], { label: string; tone: string }> = {
  declared: { label: 'Khai báo', tone: 'var(--green)' },
  inferred: { label: 'Suy luận', tone: 'var(--amber)' },
  observed: { label: 'Quan sát', tone: 'var(--blue)' }
}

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
  namespace?: string | null
  provenanceLabel?: string | null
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
      <div className="c4-node-head" style={{ flexWrap: 'wrap' }}>
        <span className="c4-node-badge">{data.badge}</span>
        {data.namespace && <span className="c4-node-tech">ns:{data.namespace}</span>}
        {data.technology && <span className="c4-node-tech">{data.technology}</span>}
      </div>
      <div className="c4-node-title">{data.label}</div>
      {data.description && <div className="c4-node-desc">{data.description}</div>}
      {(data.metaLine || data.provenanceLabel) && (
        <div className="c4-node-meta">
          {[data.metaLine, data.provenanceLabel].filter(Boolean).join(' · ')}
        </div>
      )}
    </div>
  )
}

interface C4NodeRect {
  x: number
  y: number
  w: number
  h: number
}

function c4LabelOverlapArea(cx: number, cy: number, hw: number, hh: number, rects: readonly C4NodeRect[]): number {
  const pad = 6
  let overlap = 0
  for (const r of rects) {
    const ox = Math.min(cx + hw, r.x + r.w + pad) - Math.max(cx - hw, r.x - pad)
    const oy = Math.min(cy + hh, r.y + r.h + pad) - Math.max(cy - hh, r.y - pad)
    if (ox > 0 && oy > 0) overlap += ox * oy
  }
  return overlap
}

/** Chọn điểm đặt nhãn cạnh C4 không đè lên bất kỳ khung nút nào (ưu tiên giữa đoạn dài nhất). */
export function pickSafeC4EdgeLabelPoint(
  points: readonly Pt[],
  label: string,
  nodeRects: readonly C4NodeRect[]
): Pt {
  const segs: Array<{ a: Pt; b: Pt; len: number }> = []
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]
    const b = points[i + 1]
    segs.push({ a, b, len: Math.hypot(b.x - a.x, b.y - a.y) })
  }
  segs.sort((s1, s2) => s2.len - s1.len)
  const fallback: Pt = segs[0]
    ? { x: (segs[0].a.x + segs[0].b.x) / 2, y: (segs[0].a.y + segs[0].b.y) / 2 }
    : (points[0] ?? { x: 0, y: 0 })
  if (!label || nodeRects.length === 0 || segs.length === 0) return fallback

  const hw = Math.max(24, label.length * 3.1 + 8)
  const hh = 11
  const candidates: Pt[] = []
  for (const seg of segs) {
    if (seg.len < 16) continue
    for (const t of [0.5, 0.35, 0.65, 0.25, 0.75]) {
      candidates.push({
        x: seg.a.x + (seg.b.x - seg.a.x) * t,
        y: seg.a.y + (seg.b.y - seg.a.y) * t
      })
    }
  }
  const bestSeg = segs[0]
  if (bestSeg) {
    const mx = (bestSeg.a.x + bestSeg.b.x) / 2
    const my = (bestSeg.a.y + bestSeg.b.y) / 2
    candidates.push(
      { x: mx + hw + 10, y: my },
      { x: mx - hw - 10, y: my },
      { x: mx, y: my - hh - 10 },
      { x: mx, y: my + hh + 10 }
    )
  }

  let best = fallback
  let bestScore = Number.POSITIVE_INFINITY
  for (const pt of candidates) {
    const score = c4LabelOverlapArea(pt.x, pt.y, hw, hh, nodeRects)
    if (score === 0) return pt
    if (score < bestScore) {
      bestScore = score
      best = pt
    }
  }
  return best
}

function C4RoutedEdge(props: EdgeProps) {
  const data = props.data as { points?: Pt[]; labelPoint?: Pt } | undefined
  const points = data?.points
  if (!points || points.length < 2) return <DotEdge {...props} />
  let labelPt = data?.labelPoint
  if (!labelPt) {
    let at = 0
    let longest = -1
    for (let i = 0; i < points.length - 1; i++) {
      const len = Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y)
      if (len > longest) {
        longest = len
        at = i
      }
    }
    labelPt = { x: (points[at].x + points[at + 1].x) / 2, y: (points[at].y + points[at + 1].y) / 2 }
  }
  const labelText = typeof props.label === 'string' ? props.label : ''
  return (
    <>
      <BaseEdge id={props.id} path={roundedPath(points)} markerEnd={props.markerEnd} style={props.style} />
      {labelText && (
        <EdgeLabelRenderer>
          <div
            className="c4-edge-label nodrag nopan"
            style={{
              transform: `translate(-50%, -50%) translate(${labelPt.x}px, ${labelPt.y}px)`
            }}
          >
            {labelText}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  )
}

const c4NodeTypes = { c4Box: C4BoxNode }
const c4EdgeTypes = { dot: DotEdge, routed: C4RoutedEdge }

interface C4ViewportApi {
  zoomIn: () => void
  zoomOut: () => void
  zoomReset: () => void
  fitView: () => void
}

function C4ViewportBridge({ onReady }: { onReady: (api: C4ViewportApi | null) => void }) {
  const { zoomIn, zoomOut, zoomTo, fitView } = useReactFlow()
  useEffect(() => {
    onReady({
      zoomIn: () => { void zoomIn({ duration: 120 }) },
      zoomOut: () => { void zoomOut({ duration: 120 }) },
      zoomReset: () => { void zoomTo(1, { duration: 120 }) },
      fitView: () => { void fitView({ padding: 0.14, duration: 120 }) }
    })
    return () => onReady(null)
  }, [zoomIn, zoomOut, zoomTo, fitView, onReady])
  return null
}

function safeC4Id(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_]/g, '_')
  return cleaned ? `n_${cleaned}` : 'n_item'
}

function createC4IdMapper(nodes: readonly C4Node[]): (rawId: string) => string {
  const used = new Set<string>()
  const map = new Map<string, string>()
  for (const node of nodes) {
    const base = safeC4Id(node.id)
    let candidate = base
    let seq = 2
    while (used.has(candidate)) {
      candidate = `${base}_${seq}`
      seq += 1
    }
    used.add(candidate)
    map.set(node.id, candidate)
  }
  return (rawId: string) => map.get(rawId) ?? safeC4Id(rawId)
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
  nodes: C4NodeWithM3[]
  edges: C4Edge[]
  projection?: C4ProjectionMode
  projection_data?: C4ProjectionData | null
  projections?: Partial<Record<C4ProjectionMode, C4ProjectionData>>
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
  mermaid?: string
  plantuml?: string
}

function normalizeC4Model(raw: C4ModelDataWithM3, activeLevel: C4Level): NormalizedC4 {
  const effectiveLevel = raw.levels ? activeLevel : (raw.level ?? activeLevel)
  const levelBucket = raw.levels?.[effectiveLevel]
  const rawMermaid = typeof raw.mermaid === 'string' ? raw.mermaid : raw.mermaid?.[effectiveLevel]
  const rawPlantuml = typeof raw.plantuml === 'string' ? raw.plantuml : raw.plantuml?.[effectiveLevel]
  return {
    level: effectiveLevel,
    title: raw.title ?? (raw.project_name ? `${raw.project_name} (${effectiveLevel})` : undefined),
    description: raw.description,
    system_name: raw.system_name ?? raw.project_name,
    nodes: (levelBucket?.nodes ?? raw.nodes ?? []) as C4NodeWithM3[],
    edges: levelBucket?.edges ?? raw.edges ?? [],
    projection: raw.projection,
    projection_data: raw.projection_data,
    projections: raw.projections,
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
  const idOf = createC4IdMapper(model.nodes)
  const lines: string[] = [
    header,
    `  title ${escapeC4Text(model.title || model.system_name || `C4 ${model.level}`)}`
  ]
  for (const node of model.nodes) {
    const nid = idOf(node.id)
    const label = escapeC4Text(node.namespace ? `${node.label} [${node.namespace}]` : node.label)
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
    const src = idOf(edge.source)
    const dst = idOf(edge.target)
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
  const idOf = createC4IdMapper(model.nodes)
  const lines: string[] = [
    '@startuml',
    `!include ${includeFile}`,
    `title ${escapeC4Text(model.title || model.system_name || `C4 ${model.level}`)}`,
    ''
  ]
  for (const node of model.nodes) {
    const nid = idOf(node.id)
    const label = escapeC4Text(node.namespace ? `${node.label} [${node.namespace}]` : node.label)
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
    const src = idOf(edge.source)
    const dst = idOf(edge.target)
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
  const label = edge.label?.trim()
  const tech = (edge.technology || edge.protocol)?.trim()
  if (label && tech) {
    // Tránh lặp kiểu "3 (IMPORTS) · IMPORTS" hoặc "HTTP · HTTP".
    if (label.toLowerCase().includes(tech.toLowerCase())) return label
    if (tech.toLowerCase().includes(label.toLowerCase())) return tech
    return `${label} · ${tech}`
  }
  if (label) return label
  if (tech) return tech
  if (edge.edge_count != null && edge.edge_count > 0) return `${edge.edge_count}`
  return undefined
}

function resolveProjectionData(
  rawModel: C4ModelDataWithM3 | null,
  projection: C4ProjectionMode,
  activeLevel: C4Level
): C4ProjectionData | null {
  if (!rawModel) return null
  const fromMap = rawModel.projections?.[projection]
  if (fromMap && (!fromMap.level || fromMap.level === activeLevel)) return fromMap
  const single = rawModel.projection_data
  if (single && single.projection === projection && (!single.level || single.level === activeLevel)) {
    return single
  }
  return null
}

function linkMatchesNode(link: C4ProjectionLink, node: C4NodeWithM3): boolean {
  if (link.c4_node_id === node.id) return true
  if (link.static_node_id && node.node_id && link.static_node_id === node.node_id) {
    return true
  }
  return false
}

function inferNodeNamespace(node: C4NodeWithM3): string | null {
  if (typeof node.namespace === 'string' && node.namespace.trim()) return node.namespace.trim()
  return null
}

function summarizeProjectionMeta(
  projection: C4ProjectionMode,
  link: C4ProjectionLink | undefined,
  node: C4NodeWithM3
): { metaLine?: string; provenanceLabel?: string } {
  const provenance = link?.provenance ?? node.provenance
  const provenanceLabel = provenance ? tr(PROVENANCE_META[provenance].label) : undefined
  if (projection === 'structure') {
    return { metaLine: formatNodeMeta(node), provenanceLabel }
  }
  if (projection === 'sequence') {
    const flows = link?.flow_ids ?? node.flow_ids ?? []
    const routes = link?.route_ids ?? node.route_ids ?? []
    const parts: string[] = []
    if (flows.length > 0) parts.push(`${formatNumber(flows.length)} ${tr('luồng')}`)
    if (routes.length > 0) parts.push(`${formatNumber(routes.length)} route`)
    return { metaLine: parts.join(' · ') || formatNodeMeta(node), provenanceLabel }
  }
  const deploys = link?.deployment_ids ?? node.deployment_ids ?? []
  const metaLine = deploys.length > 0 ? `${formatNumber(deploys.length)} deploy` : formatNodeMeta(node)
  return { metaLine, provenanceLabel }
}

/**
 * Thẻ Kiến trúc C4 (M2 & M3 B13): 3 mức Context → Container → Component và 3 phép chiếu Cấu trúc / Trình tự / Triển khai.
 * Vẽ bằng React Flow + ELK (proOptions={{ hideAttribution: true }}) bên trong ViewShell.
 */
export function C4View({
  projectId,
  projectName,
  revision = 0,
  initialLevel = 'context',
  initialProjection,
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
  const [projection, setProjection] = useState<C4ProjectionMode>(
    initialProjection ?? injectedData?.projection ?? 'structure'
  )
  const [fetchedData, setFetchedData] = useState<C4ModelDataWithM3 | null>(injectedData ?? null)
  const [loading, setLoading] = useState(injectedData === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [layout, setLayout] = useState<{ pos: Record<string, Pt>; routes: Record<string, Pt[]> } | null>(null)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [showExternalsOnly, setShowExternalsOnly] = useState(false)
  const [maximized, setMaximized] = useState(false)
  const [expandedProjRows, setExpandedProjRows] = useState<ReadonlySet<string>>(() => new Set())
  const [projFitTick, setProjFitTick] = useState(0)
  const [pinned, setPinned] = useState(false)
  const [busyAction, setBusyAction] = useState<'export' | 'pin' | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)
  const [actionError, setActionError] = useState<Message | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const viewportApiRef = useRef<C4ViewportApi | null>(null)
  const handleViewportReady = useCallback((api: C4ViewportApi | null) => {
    viewportApiRef.current = api
  }, [])
  const mountedRef = useRef(true)
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const prevProjectIdRef = useRef(projectId)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return
    prevProjectIdRef.current = projectId
    if (injectedData === undefined || loadC4) setFetchedData(null)
    setLayout(null)
    setSelectedNodeId(null)
    setShowExternalsOnly(false)
    setExpandedProjRows(new Set())
    setPinned(false)
    setNotice(null)
    setActionError(null)
  }, [projectId, injectedData, loadC4])

  // Khi mở/đóng bảng Chiếu (Sequence/Deployment), đợi layout hoàn tất rồi gọi AutoFit để không cắt nút đáy hay đè Controls.
  useEffect(() => {
    void projection
    let raf1 = 0
    let raf2 = 0
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setProjFitTick((n) => n + 1))
    })
    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
    }
  }, [projection])

  useEffect(() => {
    if (injectedData !== undefined && !loadC4) {
      setFetchedData(injectedData)
      if (injectedData?.level) setLevel(injectedData.level)
      if (!initialProjection && injectedData?.projection) setProjection(injectedData.projection)
      setLoading(false)
      setError(null)
    }
  }, [injectedData, initialProjection, loadC4])

  useEffect(() => {
    if (injectedData !== undefined && !loadC4) return
    void revision
    void reloadSeq
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as C4Bridge | undefined) : undefined
    const bridgeGet = bridge?.c4?.get
    if (!loadC4 && !bridgeGet) {
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    const request = loadC4
      ? (projection === 'structure' ? loadC4(projectId, level) : loadC4(projectId, level, projection))
      : bridgeGet?.(projectId, { level, lang: locale, projection })
    if (!request) {
      setLoading(false)
      return
    }
    void request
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
  }, [projectId, level, projection, locale, revision, reloadSeq, injectedData, loadC4])

  const rawModel = loadC4 ? fetchedData : (injectedData !== undefined ? injectedData : fetchedData)
  const model = useMemo(
    () => (rawModel ? normalizeC4Model(rawModel, level) : null),
    [rawModel, level]
  )

  const activeProjectionData = useMemo(
    () => resolveProjectionData(rawModel ?? null, projection, model?.level ?? level),
    [rawModel, projection, model?.level, level]
  )

  const projectionLinkByNodeId = useMemo(() => {
    const map = new Map<string, C4ProjectionLink>()
    if (!model || !activeProjectionData) return map
    for (const node of model.nodes) {
      const matched = activeProjectionData.links.find((link) => linkMatchesNode(link, node))
      if (matched) map.set(node.id, matched)
    }
    return map
  }, [model, activeProjectionData])

  const duplicateLabels = useMemo(() => {
    const counts = new Map<string, number>()
    for (const n of model?.nodes ?? []) {
      counts.set(n.label, (counts.get(n.label) ?? 0) + 1)
    }
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([label]) => label))
  }, [model])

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
      'c4-down'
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
      const link = projectionLinkByNodeId.get(n.id)
      const ns = inferNodeNamespace(n)
      const disambiguator = !ns && duplicateLabels.has(n.label) ? n.id : null
      const projMeta = summarizeProjectionMeta(projection, link, n)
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
          technology: disambiguator ? `${n.technology ? `${n.technology} · ` : ''}${disambiguator}` : n.technology,
          namespace: ns,
          provenanceLabel: projMeta.provenanceLabel,
          description: n.description,
          external: Boolean(n.external || n.kind === 'external'),
          metaLine: projMeta.metaLine
        }
      }
    })
    const nodeRects: C4NodeRect[] = nodes.map((n) => ({
      x: n.position.x,
      y: n.position.y,
      w: C4_BOX_W,
      h: C4_BOX_H
    }))
    const edges: Edge[] = visibleEdges.map((e) => {
      const label = edgeDisplayLabel(e)
      const pts = layout.routes[e.id]
      const base = dotEdge({
        id: e.id,
        source: e.source,
        target: e.target,
        label,
        points: pts,
        dashed: Boolean(e.is_external)
      })
      if (pts && pts.length >= 2 && label) {
        return {
          ...base,
          data: {
            ...(base.data ?? {}),
            labelPoint: pickSafeC4EdgeLabelPoint(pts, label, nodeRects)
          }
        }
      }
      return base
    })
    return { nodes, edges }
  }, [layout, locale, visibleNodes, visibleEdges, selectedNodeId, projectionLinkByNodeId, duplicateLabels, projection])

  const selectedNode = useMemo(
    () => visibleNodes.find((n) => n.id === selectedNodeId) ?? null,
    [visibleNodes, selectedNodeId]
  )

  const selectedProjectionLink = useMemo(
    () => (selectedNode ? projectionLinkByNodeId.get(selectedNode.id) ?? null : null),
    [selectedNode, projectionLinkByNodeId]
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
    const seen = new Set(items.map((item) => `${item.file}:${item.line}:${item.label ?? ''}`))
    for (const node of model.nodes) {
      if (!node.file) continue
      const label = `${C4_KIND_BADGE[node.kind]?.tag ?? ''} ${node.namespace ? `[${node.namespace}] ` : ''}${node.label}`.trim()
      const key = `${node.file}:${node.line ?? 1}:${label}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        id: `c4:${node.id}`,
        file: node.file,
        line: node.line ?? 1,
        label,
        snippet: node.technology ?? undefined,
        confidence: node.confidence ?? model.confidence
      })
    }
    return items
  }, [model])

  const handleExport = useCallback(
    async (format: ViewExportFormat | 'plantuml') => {
      if (!model || !rawModel) return
      const targetProjectId = projectId
      setBusyAction('export')
      setNotice(null)
      setActionError(null)
      try {
        if (onExport) {
          await onExport(format, rawModel)
          if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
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
          const saved = await bridge?.exporter?.png?.(targetProjectId, undefined, { mode: `c4-${model.level}`, hiRes: true })
          if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
          if (saved) setNotice(msg('Đã lưu ảnh: {path}', { path: saved }))
        }
      } catch (err: unknown) {
        if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
        setNotice(null)
        setActionError(errorMsg(err))
      } finally {
        if (mountedRef.current && projectIdRef.current === targetProjectId) setBusyAction(null)
      }
    },
    [layout, model, onExport, projectId, projectName, rawModel]
  )

  const handlePin = useCallback(async () => {
    if (!model) return
    const targetProjectId = projectId
    setBusyAction('pin')
    setActionError(null)
    try {
      const payload: CreatePinnedReportInput = {
        view_id: 'c4',
        title: `C4 ${model.level}: ${model.nodes.length} nodes`,
        kind: 'diagram',
        data: {
          level: model.level,
          projection,
          nodes: model.nodes.slice(0, 20).map((n) => ({
            id: n.id,
            label: n.label,
            namespace: n.namespace ?? null,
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
        await bridge?.report?.pin?.(targetProjectId, payload)
      }
      if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
      setPinned(true)
      setNotice(msg('Đã ghim sơ đồ C4 vào Báo cáo.'))
    } catch (err: unknown) {
      if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
      setNotice(null)
      setActionError(errorMsg(err))
    } finally {
      if (mountedRef.current && projectIdRef.current === targetProjectId) setBusyAction(null)
    }
  }, [model, onPinReport, projectId, projection])

  const handleCrossLink = useCallback(
    (target: CrossLinkTarget, entity?: CrossLinkEntity) => {
      if (onCrossLink) onCrossLink(target, entity)
      else onOpenTab?.(target)
    },
    [onCrossLink, onOpenTab]
  )

  const handleZoomIn = useCallback(() => { viewportApiRef.current?.zoomIn() }, [])
  const handleZoomOut = useCallback(() => { viewportApiRef.current?.zoomOut() }, [])
  const handleZoomReset = useCallback(() => { viewportApiRef.current?.zoomReset() }, [])
  const handleFitView = useCallback(() => { viewportApiRef.current?.fitView() }, [])

  const hasModel = Boolean(model && model.nodes.length > 0)
  useCommand('canvas.zoom_in', handleZoomIn, hasModel)
  useCommand('canvas.zoom_out', handleZoomOut, hasModel)
  useCommand('canvas.zoom_reset', handleZoomReset, hasModel)
  useCommand('canvas.fit_to_view', handleFitView, hasModel)

  useEscapeLayer(ESCAPE_PRIORITY.FULLSCREEN, maximized, () => setMaximized(false))
  useEscapeLayer(ESCAPE_PRIORITY.INSPECTOR, Boolean(selectedNodeId), () => setSelectedNodeId(null))

  useViewShortcuts(rootRef, {
    scopeLabel: 'C4View',
    onFullscreen: () => setMaximized((v) => !v),
    onZoomIn: handleZoomIn,
    onZoomOut: handleZoomOut,
    onZoomReset: handleZoomReset,
    onFit: handleFitView,
    onResetView: handleFitView,
    onSubtabPrev: () => {
      const idx = C4_LEVELS.findIndex((lv) => lv.id === level)
      const prev = C4_LEVELS[(idx - 1 + C4_LEVELS.length) % C4_LEVELS.length]
      setSelectedNodeId(null)
      setLevel(prev.id)
    },
    onSubtabNext: () => {
      const idx = C4_LEVELS.findIndex((lv) => lv.id === level)
      const next = C4_LEVELS[(idx + 1) % C4_LEVELS.length]
      setSelectedNodeId(null)
      setLevel(next.id)
    },
    onSubtabIndex: (num) => {
      const target = C4_LEVELS[num - 1]
      if (!target) return
      setSelectedNodeId(null)
      setLevel(target.id)
    },
    onToggleInspector: () => {
      if (selectedNodeId) setSelectedNodeId(null)
      else if (visibleNodes[0]) setSelectedNodeId(visibleNodes[0].id)
    },
    onOpenCode: () => {
      if (selectedNode?.file) onOpenCode(selectedNode.file, selectedNode.line ?? 1)
    }
  })

  if (loading && !model) {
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
    <div className="c4-toolbar" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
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
          <div className="c4-level-tabs" role="tablist" aria-label={tr('Phép chiếu C4')}>
            {C4_PROJECTIONS.map((proj) => (
              <button
                key={proj.id}
                type="button"
                role="tab"
                aria-selected={projection === proj.id}
                className="c4-level-tab"
                title={tr(proj.hint)}
                onClick={() => setProjection(proj.id)}
              >
                {tr(proj.label)}
              </button>
            ))}
          </div>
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
    <div
      ref={rootRef}
      tabIndex={-1}
      data-shortcut-scope="canvas"
      className={`c4-shell-wrap${maximized ? ' is-maximized' : ''}`}
      data-maximized={maximized || undefined}
    >
    <ViewShell
      viewId="c4"
      title={tr('Kiến trúc C4')}
      summary={summaryData}
      toolbar={toolbar}
      filters={{ level, projection, showExternalsOnly }}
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
              label: selectedNode.namespace ? `${selectedNode.label} (${selectedNode.namespace})` : selectedNode.label,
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
        <div className="c4-root" aria-busy={loading}>
          {loading && (
            <p className="c4-notice" role="status">
              {tr('Đang dựng mô hình kiến trúc C4…')}
            </p>
          )}
          {actionError && (
            <p
              className="c4-notice"
              role="alert"
              style={{ borderColor: 'var(--color-error-red)', color: 'var(--color-error-red)' }}
            >
              {msgText(actionError)}
            </p>
          )}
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
                  edgeTypes={c4EdgeTypes}
                  minZoom={0.2}
                  nodesDraggable={false}
                  onNodeClick={(_, node) => setSelectedNodeId(node.id)}
                  onPaneClick={() => setSelectedNodeId(null)}
                >
                  <Background />
                  <Controls showInteractive={false} aria-label={tr('Điều khiển sơ đồ C4')} />
                  <C4ViewportBridge onReady={handleViewportReady} />
                  <AutoFit
                    padding={projection !== 'structure' ? 0.22 : 0.14}
                    resetKey={`${model.level}:${projection}:${visibleNodes.length}:${showExternalsOnly}:${projFitTick}`}
                  />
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
                  {selectedNode.namespace && <span className="c4-node-tech">ns:{selectedNode.namespace}</span>}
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
                <div className="c4-node-meta">
                  ID: <code>{selectedNode.id}</code>
                  {selectedNode.node_id ? ` · static: ${selectedNode.node_id}` : ''}
                </div>
                {selectedNode.description && <p className="c4-inspector-desc">{selectedNode.description}</p>}
                {(selectedProjectionLink || selectedNode.provenance) && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5 }}>
                    <div>
                      <span style={{ color: 'var(--color-muted)' }}>{tr('Xuất xứ')}: </span>
                      <strong>
                        {tr(PROVENANCE_META[selectedProjectionLink?.provenance ?? selectedNode.provenance ?? 'declared'].label)}
                      </strong>
                    </div>
                    {(selectedProjectionLink?.flow_ids ?? selectedNode.flow_ids)?.length ? (
                      <div>
                        <span style={{ color: 'var(--color-muted)' }}>{tr('Luồng')}: </span>
                        {(selectedProjectionLink?.flow_ids ?? selectedNode.flow_ids ?? []).map((fid) => `#${fid}`).join(', ')}
                      </div>
                    ) : null}
                    {(selectedProjectionLink?.route_ids ?? selectedNode.route_ids)?.length ? (
                      <div>
                        <span style={{ color: 'var(--color-muted)' }}>Routes: </span>
                        {(selectedProjectionLink?.route_ids ?? selectedNode.route_ids ?? []).join(', ')}
                      </div>
                    ) : null}
                    {(selectedProjectionLink?.deployment_ids ?? selectedNode.deployment_ids)?.length ? (
                      <div>
                        <span style={{ color: 'var(--color-muted)' }}>{tr('Triển khai')}: </span>
                        {(selectedProjectionLink?.deployment_ids ?? selectedNode.deployment_ids ?? []).join(', ')}
                      </div>
                    ) : null}
                  </div>
                )}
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
                  <button
                    type="button"
                    className="c4-filter-btn"
                    onClick={() => setProjection(projection === 'sequence' ? 'deployment' : 'sequence')}
                  >
                    {projection === 'sequence' ? tr('Xem triển khai') : tr('Xem trình tự')}
                  </button>
                  {onOpenTab && (
                    <button
                      type="button"
                      className="c4-filter-btn"
                      onClick={() => onOpenTab('infra')}
                    >
                      {tr('Mở Hạ tầng')}
                    </button>
                  )}
                </div>
              </aside>
            )}
          </div>

          {projection !== 'structure' && (
            <section
              aria-label={tr('Chi tiết chiếu C4')}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                padding: '10px 12px',
                border: '1px solid var(--color-border)',
                borderRadius: 8,
                background: 'var(--color-surface)',
                minWidth: 0
              }}
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <strong style={{ fontSize: 13 }}>
                  {projection === 'sequence' ? tr('Chiếu Trình tự nghiệp vụ (Sequence)') : tr('Chiếu Triển khai & Namespace (Deployment)')}
                </strong>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {(onCrossLink || onOpenTab) && projection === 'sequence' && (
                    <button
                      type="button"
                      className="c4-filter-btn"
                      onClick={() => handleCrossLink('flows', selectedNode ? { id: selectedNode.node_id ?? selectedNode.id, label: selectedNode.label } : undefined)}
                    >
                      {tr('Mở Luồng')}
                    </button>
                  )}
                  {onOpenTab && projection === 'deployment' && (
                    <button
                      type="button"
                      className="c4-filter-btn"
                      onClick={() => onOpenTab('infra')}
                    >
                      {tr('Mở Hạ tầng')}
                    </button>
                  )}
                </div>
              </div>

              {projection === 'deployment' && activeProjectionData?.missing_manifests && (
                <p className="c4-notice" role="note">
                  {tr('Chưa có manifest triển khai — không suy đoán hạ tầng từ tên thư mục.')}
                </p>
              )}
              {activeProjectionData?.unobserved_runtime && (
                <p className="c4-notice" role="note">
                  {tr('Chưa có vết chạy quan sát — liên kết đang dựa trên khai báo và suy luận tĩnh.')}
                </p>
              )}
              {!activeProjectionData && (
                <p className="c4-notice" role="note">
                  {projection === 'deployment'
                    ? tr('Chưa có dữ liệu chiếu triển khai cho cấp độ này; chưa có manifest không suy đoán từ tên thư mục.')
                    : tr('Chưa có dữ liệu chiếu trình tự cho cấp độ này.')}
                </p>
              )}

              <div style={{ width: '100%', overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{tr('Thành phần')}</th>
                      <th style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>Namespace / ID</th>
                      <th style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{tr('Xuất xứ')}</th>
                      <th style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>
                        {projection === 'sequence' ? tr('Luồng & Route') : tr('Vị trí triển khai')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleNodes.map((node) => {
                      const link = projectionLinkByNodeId.get(node.id)
                      const provenance = link?.provenance ?? node.provenance
                      const ns = inferNodeNamespace(node)
                      const flows = link?.flow_ids ?? node.flow_ids ?? []
                      const routes = link?.route_ids ?? node.route_ids ?? []
                      const deploys = link?.deployment_ids ?? node.deployment_ids ?? []
                      const hasTargets = projection === 'sequence' ? (flows.length > 0 || routes.length > 0) : deploys.length > 0
                      if (activeProjectionData && !link && !hasTargets) return null
                      const seqTargets = projection === 'sequence'
                        ? [...flows.map((f) => `flow#${f}`), ...routes]
                        : deploys
                      const isExpanded = expandedProjRows.has(node.id)
                      const MAX_VISIBLE_TARGETS = 8
                      const shownTargets = isExpanded ? seqTargets : seqTargets.slice(0, MAX_VISIBLE_TARGETS)
                      const hiddenCount = Math.max(0, seqTargets.length - shownTargets.length)
                      return (
                        <tr
                          key={`proj-row:${node.id}`}
                          style={node.id === selectedNodeId ? { background: 'var(--accent-soft)' } : undefined}
                        >
                          <td
                            style={{
                              padding: '6px 8px',
                              borderBottom: '1px solid color-mix(in srgb, var(--color-border) 55%, transparent)',
                              minWidth: 130,
                              whiteSpace: 'nowrap'
                            }}
                          >
                            <button
                              type="button"
                              className="c4-link-btn"
                              style={{ whiteSpace: 'nowrap', overflowWrap: 'normal' }}
                              onClick={() => setSelectedNodeId(node.id)}
                            >
                              {node.label}
                            </button>
                          </td>
                          <td style={{ padding: '6px 8px', borderBottom: '1px solid color-mix(in srgb, var(--color-border) 55%, transparent)', fontFamily: 'var(--font-mono)', fontSize: 11, whiteSpace: 'nowrap' }}>
                            {ns ? <span className="c4-node-tech">ns:{ns}</span> : null}{' '}
                            <code>{node.id}</code>
                          </td>
                          <td style={{ padding: '6px 8px', borderBottom: '1px solid color-mix(in srgb, var(--color-border) 55%, transparent)', whiteSpace: 'nowrap' }}>
                            {provenance ? tr(PROVENANCE_META[provenance].label) : '—'}
                          </td>
                          <td style={{ padding: '6px 8px', borderBottom: '1px solid color-mix(in srgb, var(--color-border) 55%, transparent)', fontFamily: 'var(--font-mono)', fontSize: 11, overflowWrap: 'anywhere' }}>
                            {shownTargets.length > 0 ? shownTargets.join(', ') : '—'}
                            {hiddenCount > 0 && (
                              <>
                                {' '}
                                <button
                                  type="button"
                                  className="c4-link-btn"
                                  style={{ display: 'inline', fontSize: 11 }}
                                  onClick={() =>
                                    setExpandedProjRows((prev) => {
                                      const next = new Set(prev)
                                      next.add(node.id)
                                      return next
                                    })
                                  }
                                >
                                  {tr('+{n} mục khác', { n: hiddenCount })}
                                </button>
                              </>
                            )}
                            {isExpanded && seqTargets.length > MAX_VISIBLE_TARGETS && (
                              <>
                                {' '}
                                <button
                                  type="button"
                                  className="c4-link-btn"
                                  style={{ display: 'inline', fontSize: 11 }}
                                  onClick={() =>
                                    setExpandedProjRows((prev) => {
                                      const next = new Set(prev)
                                      next.delete(node.id)
                                      return next
                                    })
                                  }
                                >
                                  {tr('Thu gọn')}
                                </button>
                              </>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}
    </ViewShell>
    </div>
  )
}
