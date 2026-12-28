// NG-UI-2: chế độ xem các trang HTML do pipeline đồ thị sinh ra trong `<root>/.nexgraph/`.
// Mỗi lúc chỉ giữ MỘT khung nhúng (spike A3: 3 trang cùng sống ~1 GB RAM).

import type {
  DiagramValidateInput,
  DiagramValidateResult,
  GraphPageSelection,
  GraphPagesStatus
} from '@nexgraph/contracts/graph-pages'
import { canOpenPageSource, communityPageUrl, GRAPH_PAGE_LOCALE_CHANNEL, GRAPH_PAGE_THEME_CHANNEL, graphPageUrl, wikiPageUrl } from '@nexgraph/contracts/graph-pages'
import type {
  DiagramDiffItem,
  DiagramDiffResult,
  DiagramDiffStatus,
  DiagramDirectEditMode,
  DiagramDirectEditPatch,
  DiagramInputFormat,
  DiagramIr,
  DiagramIrEdge,
  DiagramIrNode,
  DiagramKind,
  DiagramPlanSuggestion
} from '@nexgraph/contracts/m3-analysis'
import { createElement, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { tr, vi } from '../../i18n/strings'
import { formatKey } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { useLocale } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { useTheme } from '../../shared/lib/useTheme'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import './graph-pages.css'

type Mode = 'graph' | 'tree' | 'callflow' | 'wiki' | 'nex'
type WikiViewSubMode = 'html' | 'guide'
export type LocalWikiGoal = 'learn' | 'debug' | 'modify'

export interface LocalWikiPage {
  community: {
    id: string
    label: string
    slug?: string
    size: number
    cohesion: number
    file_count: number
  }
  offline: boolean
  synopsis: string
  files: Array<{ path: string; symbols: number; degree: number; has_parse_error?: boolean }>
  exports: Array<{ id: string; label: string; kind: string; file: string; line_start: number; line_end?: number; signature?: string | null }>
  dependencies: {
    incoming: Array<Record<string, unknown>>
    outgoing: Array<Record<string, unknown>>
    neighbor_communities?: Array<{ id: string; label: string; edge_count: number }>
    incoming_count: number
    outgoing_count: number
  }
  adrs: Array<{ id: string; kind: string; title: string; content: string; file?: string | null }>
  blind_spots: Array<{ kind: string; file?: string | null; line?: number; ref_name?: string; label?: string; detail?: string }>
  wikilinks: Array<{ target_id: string; target_label: string; edge_count: number }>
  backlinks: Array<{ source_id: string; source_label: string; edge_count: number }>
  depends_on_files?: string[]
  stale: boolean
  stale_files?: string[]
  goal_views?: Record<LocalWikiGoal, { title: string; steps: string[] }>
}

export interface LocalWikiData {
  offline: boolean
  project_name?: string
  lang?: string
  pages: LocalWikiPage[]
  stale_pages?: string[]
  glossary?: Array<{ term: string; kind: string; definition: string; file?: string | null; line?: number | null }>
}

interface LocalWikiBridge {
  graphPages?: {
    localWiki?: (projectId: string) => Promise<LocalWikiData>
    diagramPlan?: (
      projectId: string,
      req: { intent?: string; kind?: DiagramKind; lang?: 'vi' | 'en' }
    ) => Promise<DiagramPlanSuggestion>
    validateDiagram?: (projectId: string, input: DiagramValidateInput) => Promise<DiagramValidateResult>
    saveDirectEditDraft?: (
      projectId: string,
      diagramId: string,
      patch: DiagramDirectEditPatch
    ) => Promise<{ saved: true; updatedAt: number }>
    loadDirectEditDraft?: (projectId: string, diagramId: string) => Promise<DiagramDirectEditPatch | null>
    diagramDiff?: (
      projectId: string,
      req: {
        diagramSource: string
        diagramFormat?: DiagramInputFormat
        scopeNodeIds?: string[]
        manualBindings?: Record<string, string>
      }
    ) => Promise<DiagramDiffResult>
  }
}

function diffStatusLabel(status: DiagramDiffStatus): string {
  switch (status) {
    case 'matched':
      return tr('Khớp')
    case 'reversed':
      return tr('Đảo hướng')
    case 'missing_in_diagram':
      return tr('Thiếu trên sơ đồ')
    case 'extra_in_diagram':
      return tr('Dư trên sơ đồ')
    case 'ambiguous_node':
      return tr('Nút mơ hồ')
    case 'unverified':
      return tr('Chưa kiểm chứng')
    default:
      return String(status)
  }
}

/** Nhãn ngắn của trang wiki từ đường dẫn tương đối (`<tên>-wiki/<tệp>.html`). */
const wikiLabel = (file: string): string => file.split('/').pop()?.replace(/\.html$/, '') ?? file

/** Nhãn đọc được của sơ đồ Nex từ tên tệp `nex-<slug>-<hash>.html`. */
const nexDiagramLabel = (file: string): string =>
  file.replace(/^nex-/, '').replace(/-[0-9a-f]{8}\.html$/, '').replace(/\.html$/, '') || file

const BALANCED_NODE_BUDGET = 9
const BALANCED_EDGE_BUDGET = 12
const SEQUENTIAL_KINDS = new Set<DiagramKind>(['sequence', 'timeline', 'story'])

const DIAGRAM_KIND_OPTIONS: ReadonlyArray<{ kind: DiagramKind; label: string }> = [
  { kind: 'architecture', label: 'Kiến trúc (Cấu trúc · movable)' },
  { kind: 'c4', label: 'C4 (Cấu trúc · movable)' },
  { kind: 'erd', label: 'ERD (Cấu trúc · movable)' },
  { kind: 'state', label: 'Trạng thái (Cấu trúc · movable)' },
  { kind: 'flowchart', label: 'Luồng quan hệ (Cấu trúc · movable)' },
  { kind: 'investigation', label: 'Điều tra (Cấu trúc · movable)' },
  { kind: 'custom', label: 'Tuỳ chỉnh (Cấu trúc · movable)' },
  { kind: 'sequence', label: 'Trình tự (Sequence · chỉ sửa nhãn)' },
  { kind: 'timeline', label: 'Dòng thời gian (Timeline · chỉ sửa nhãn)' },
  { kind: 'story', label: 'Câu chuyện (Story · chỉ sửa nhãn)' }
]

const DIAGRAM_FORMAT_OPTIONS: ReadonlyArray<{ format: DiagramInputFormat; label: string }> = [
  { format: 'mermaid', label: 'Mermaid' },
  { format: 'drawio', label: 'draw.io' },
  { format: 'excalidraw', label: 'Excalidraw' },
  { format: 'svg', label: 'SVG' }
]

function editModeForKind(kind: DiagramKind): DiagramDirectEditMode {
  return SEQUENTIAL_KINDS.has(kind) ? 'labels' : 'movable'
}

function stableClientHash(input: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function findClientDuplicateAttrs(source: string): string[] {
  if (!source.includes('<')) return []
  const dups: string[] = []
  let i = 0
  while (i < source.length) {
    const lt = source.indexOf('<', i)
    if (lt < 0) break
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4)
      i = end >= 0 ? end + 3 : source.length
      continue
    }
    if (!/[A-Za-z]/.test(source[lt + 1] ?? '')) {
      i = lt + 1
      continue
    }
    let pos = lt + 1
    while (pos < source.length && /[A-Za-z0-9:-]/.test(source[pos])) pos++
    const tag = source.slice(lt + 1, pos).toLowerCase()
    const seen = new Set<string>()
    while (pos < source.length) {
      while (pos < source.length && /[\s/]/.test(source[pos])) pos++
      if (pos >= source.length || source[pos] === '>' || source[pos] === '<') {
        if (source[pos] === '>') pos++
        break
      }
      const start = pos
      while (pos < source.length && /[A-Za-z0-9_.:-]/.test(source[pos])) pos++
      if (pos === start) {
        pos++
        continue
      }
      const attr = source.slice(start, pos).toLowerCase()
      if (seen.has(attr) && !dups.includes(`${tag}:${attr}`)) dups.push(`${tag}:${attr}`)
      seen.add(attr)
      while (pos < source.length && /\s/.test(source[pos])) pos++
      if (source[pos] === '=') {
        pos++
        while (pos < source.length && /\s/.test(source[pos])) pos++
        const q = source[pos]
        if (q === '"' || q === "'") {
          pos++
          while (pos < source.length && source[pos] !== q) pos++
          if (source[pos] === q) pos++
        } else {
          while (pos < source.length && !/[\s><]/.test(source[pos])) pos++
        }
      }
    }
    i = pos
  }
  return dups
}

function humanizeWikiText(raw: string): string {
  // Đổi ID route thô kiểu `src/apps/a.controller.ts::__route__GET__/access/check/{}#route` -> `GET /access/check/{} (a.controller.ts)`
  let out = raw.replace(
    /(?:([-A-Za-z0-9_./\\]+\.[A-Za-z0-9]+)::)?__route__(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|WS|ANY)__([^\s`#)]+?)(?:#route)?(?=$|[\s`),.;\]])/g,
    (_m, filePath: string | undefined, method: string, routePath: string) => {
      const base = filePath ? filePath.replace(/\\/g, '/').split('/').pop() : ''
      return base ? `${method} ${routePath} (${base})` : `${method} ${routePath}`
    }
  )
  // Đổi ID symbol thô kiểu `src/a.ts::Foo.bar#method` -> `Foo.bar (a.ts)`
  out = out.replace(
    /([-A-Za-z0-9_./\\]+\.[A-Za-z0-9]+)::([A-Za-z0-9_.$]+)#(?:method|function|class|interface|type|const|var|table|screen|widget|file)\b/g,
    (_m, filePath: string, symbol: string) => {
      const base = filePath.replace(/\\/g, '/').split('/').pop() ?? filePath
      return `${symbol} (${base})`
    }
  )
  return out
}

function renderWikiInlineCode(text?: string | null): ReactNode {
  if (!text) return text ?? ''
  const humanized = humanizeWikiText(text)
  if (!humanized.includes('`')) return humanized
  const parts = humanized.split(/`([^`]+)`/g)
  let offset = 0
  return parts.map((part, index) => {
    const start = offset
    offset += part.length + 1
    return index % 2 === 1 ? <code key={`${start}:${part}`} className="mono">{part}</code> : part
  })
}

const CLIENT_INLINE_EVENT_HANDLER_RE =
  /<\s*[a-z][a-z0-9:-]*\b[^>]*\bon[a-z]{3,24}\s*=|\bon(?:click|dblclick|mousedown|mouseup|mouseover|mouseout|mousemove|mouseenter|mouseleave|keydown|keyup|keypress|load|error|focus|blur|change|input|submit|reset|scroll|resize|wheel|drag|drop|copy|cut|paste|contextmenu|touchstart|touchend|pointerdown|pointerup|animationstart|transitionend|toggle)\s*=/i

function sanitizeMermaidLabel(label: string): string {
  return label.replace(/[\r\n]+/g, ' ').replace(/"/g, "'").trim() || 'node'
}

function scanClientDiagramSecurity(format: DiagramInputFormat, content: string): string[] {
  const issues: string[] = []
  const noComments = content.replace(/\/\*[\s\S]*?\*\//g, '')
  if (/<\s*template\b[^>]*\bshadowroot(?:mode)?\b/i.test(content) || /\bshadowrootmode\s*=/i.test(content)) {
    issues.push('template_shadowrootmode')
  }
  if (/\burl\s*\(/i.test(noComments)) issues.push('css_url')
  if (/@import\b/i.test(noComments)) issues.push('css_import')
  if (/(?:^|[^a-z0-9_-])(?:-webkit-)?image-set\s*\(/i.test(noComments)) issues.push('css_image_set')
  if (/<\s*\/?\s*script\b/i.test(content)) issues.push('script_tag')
  if (/<\s*\/?\s*iframe\b/i.test(content)) issues.push('iframe_tag')
  if (CLIENT_INLINE_EVENT_HANDLER_RE.test(content)) issues.push('inline_event_handler')
  if (/(?:javascript|vbscript)\s*:/i.test(content)) issues.push('javascript_uri')
  const allowXmlns = format === 'svg' || format === 'drawio'
  const urlMasked = allowXmlns
    ? content.replace(
        /\bxmlns(?::[a-z0-9_-]+)?\s*=\s*(?:"https?:\/\/(?:www\.w3\.org\/(?:2000\/svg|1999\/xlink)|schemas\.xmlsoap\.org\/[^"]*)"|'https?:\/\/(?:www\.w3\.org\/(?:2000\/svg|1999\/xlink)|schemas\.xmlsoap\.org\/[^']*)')/gi,
        ''
      )
    : content
  if (/https?:\/\//i.test(urlMasked)) issues.push('external_url')
  if (format !== 'excalidraw') {
    for (const dup of findClientDuplicateAttrs(content)) issues.push(`duplicate_attribute:${dup}`)
  }
  return issues
}

function buildClientDiagramPlan(opts: {
  intent: string
  kind: DiagramKind
  nodes: ReadonlyArray<{ id: string; label: string; file?: string | null; line?: number | null }>
  edges: ReadonlyArray<{ from: string; to: string; file?: string | null; line?: number | null; has_evidence?: boolean }>
}): DiagramPlanSuggestion {
  const sortedNodes = [...opts.nodes].sort((a, b) => a.id.localeCompare(b.id))
  const keptNodes: DiagramIrNode[] = sortedNodes.slice(0, BALANCED_NODE_BUDGET).map((n) => ({
    id: n.id,
    label: n.label,
    source_node_id: n.id,
    file: n.file ?? null,
    line: n.line ?? null
  }))
  const keptSet = new Set(keptNodes.map((n) => n.id))
  const acceptedEdges: DiagramIrEdge[] = []
  const rejectedEdges: DiagramIrEdge[] = []
  for (const e of [...opts.edges].sort((a, b) => `${a.from}->${a.to}`.localeCompare(`${b.from}->${b.to}`))) {
    if (!keptSet.has(e.from) || !keptSet.has(e.to)) continue
    const hasEvidence = Boolean((e.has_evidence ?? Boolean(e.file)) && e.file)
    const irEdge: DiagramIrEdge = {
      id: `edge-${stableClientHash(`${opts.kind}:${e.from}->${e.to}`)}`,
      from: e.from,
      to: e.to,
      has_evidence: hasEvidence,
      is_hypothesis: !hasEvidence,
      source_file: e.file ?? null,
      source_line: e.line ?? null
    }
    if (!hasEvidence) {
      rejectedEdges.push(irEdge)
    } else if (acceptedEdges.length < BALANCED_EDGE_BUDGET) {
      acceptedEdges.push(irEdge)
    }
  }
  const irId = `diag-${stableClientHash(`${opts.kind}:${opts.intent}:${keptNodes.map((n) => n.id).join(',')}`)}`
  const ir: DiagramIr = {
    id: irId,
    kind: opts.kind,
    intent: opts.intent.trim() || opts.kind,
    nodes: keptNodes,
    edges: acceptedEdges,
    ...(rejectedEdges.length > 0 ? { rejected_edges: rejectedEdges } : {}),
    node_budget: BALANCED_NODE_BUDGET,
    edge_budget: BALANCED_EDGE_BUDGET,
    truncated: sortedNodes.length > BALANCED_NODE_BUDGET || opts.edges.length > BALANCED_EDGE_BUDGET
  }
  const warnings: string[] = []
  if (sortedNodes.length > BALANCED_NODE_BUDGET) {
    warnings.push(tr('Đã thu gọn còn {n}/{total} nút theo ngân sách 9 nút / 12 cạnh.', { n: BALANCED_NODE_BUDGET, total: sortedNodes.length }))
  }
  if (rejectedEdges.length > 0) {
    warnings.push(tr('Đã loại {n} cạnh thiếu nguồn chứng cứ.', { n: rejectedEdges.length }))
  }
  return {
    kind: opts.kind,
    title: opts.intent.trim() || opts.kind,
    intent: opts.intent.trim() || opts.kind,
    node_ids: keptNodes.map((n) => n.id),
    coverage_pct: sortedNodes.length === 0 ? 100 : Math.round((keptNodes.length / sortedNodes.length) * 100),
    warnings,
    ir
  }
}

function compareDiagramClient(opts: {
  format: DiagramInputFormat
  content: string
  graphNodes: ReadonlyArray<{ id: string; label: string; file?: string | null; line?: number | null }>
  graphEdges: ReadonlyArray<{ from: string; to: string; file?: string | null; line?: number | null }>
  manualBindings?: Readonly<Record<string, string>>
}): DiagramDiffResult {
  const securityViolations = scanClientDiagramSecurity(opts.format, opts.content)
  if (securityViolations.length > 0) {
    return {
      format: opts.format,
      revision: null,
      summary: { match: 0, reversed: 0, missing: 0, extra: 0, ambiguous: 0 },
      items: [],
      security_blocked: true,
      security_violations: securityViolations
    }
  }
  const parsedNodes = new Map<string, { id: string; label: string }>()
  const parsedEdges: Array<{ from: string; to: string }> = []
  if (opts.format === 'mermaid') {
    for (const line of opts.content.split(/\r?\n/)) {
      const t = line.trim()
      if (!t || /^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|erDiagram)\b/i.test(t) || t.startsWith('%%')) continue
      const parts = t.split(/\s*(?:-->|-\.->|==>|->>|-->>|---)\s*/)
      const extract = (tok: string) => {
        const m = /^([A-Za-z0-9_.:-]+)(?:\[(?:"([^"]*)"|'([^']*)'|([^\]]*))\])?/.exec(tok.trim())
        if (!m) return null
        return { id: m[1], label: (m[2] ?? m[3] ?? m[4] ?? m[1]).trim() }
      }
      if (parts.length >= 2) {
        const left = extract(parts[0])
        const right = extract(parts[1])
        if (left) parsedNodes.set(left.id, left)
        if (right) parsedNodes.set(right.id, right)
        if (left && right) parsedEdges.push({ from: left.id, to: right.id })
      } else {
        const single = extract(t)
        if (single) parsedNodes.set(single.id, single)
      }
    }
  } else if (opts.format === 'drawio') {
    for (const m of opts.content.matchAll(/<mxCell\b([^>]*)>/gi)) {
      const attrs = m[1] ?? ''
      const getAttr = (name: string) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs)
      const id = getAttr('id')?.[1] ?? getAttr('id')?.[2] ?? ''
      const val = getAttr('value')?.[1] ?? getAttr('value')?.[2] ?? id
      if (/\bvertex\s*=\s*["']1["']/i.test(attrs) && id) parsedNodes.set(id, { id, label: val || id })
      if (/\bedge\s*=\s*["']1["']/i.test(attrs)) {
        const src = getAttr('source')?.[1] ?? getAttr('source')?.[2] ?? ''
        const tgt = getAttr('target')?.[1] ?? getAttr('target')?.[2] ?? ''
        if (src && tgt) parsedEdges.push({ from: src, to: tgt })
      }
    }
  } else if (opts.format === 'excalidraw') {
    let parsedDoc: unknown
    try {
      parsedDoc = JSON.parse(opts.content)
    } catch (err: unknown) {
      return {
        format: opts.format,
        revision: null,
        summary: { match: 0, reversed: 0, missing: 0, extra: 0, ambiguous: 0 },
        items: [],
        security_blocked: true,
        security_violations: [
          tr('JSON Excalidraw không hợp lệ: {detail}', {
            detail: err instanceof Error ? err.message : 'SyntaxError'
          })
        ]
      }
    }
    if (
      !parsedDoc ||
      typeof parsedDoc !== 'object' ||
      Array.isArray(parsedDoc) ||
      !Array.isArray((parsedDoc as { elements?: unknown }).elements)
    ) {
      return {
        format: opts.format,
        revision: null,
        summary: { match: 0, reversed: 0, missing: 0, extra: 0, ambiguous: 0 },
        items: [],
        security_blocked: true,
        security_violations: [tr('JSON Excalidraw không hợp lệ: thiếu mảng elements.')]
      }
    }
    const doc = parsedDoc as { elements: Array<Record<string, unknown>> }
    for (const el of doc.elements) {
      if (!el || typeof el !== 'object') continue
      const id = typeof el.id === 'string' ? el.id : ''
      const type = typeof el.type === 'string' ? el.type : ''
      if (type === 'arrow' || type === 'line') {
        const s = (el.startBinding as { elementId?: string } | undefined)?.elementId
        const t = (el.endBinding as { elementId?: string } | undefined)?.elementId
        if (s && t) parsedEdges.push({ from: s, to: t })
      } else if (id) {
        const lbl = typeof el.text === 'string' ? el.text : typeof el.label === 'string' ? el.label : id
        parsedNodes.set(id, { id, label: lbl })
      }
    }
  } else {
    let idx = 0
    for (const m of opts.content.matchAll(/<g\b([^>]*)>([\s\S]*?)<\/g>/gi)) {
      const attrs = m[1] ?? ''
      const inner = m[2] ?? ''
      const getAttr = (name: string) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs)
      const from = getAttr('data-from')?.[1] ?? getAttr('data-source')?.[1]
      const to = getAttr('data-to')?.[1] ?? getAttr('data-target')?.[1]
      if (from && to) {
        parsedEdges.push({ from, to })
        continue
      }
      const id = getAttr('data-node-id')?.[1] ?? getAttr('id')?.[1] ?? `__svg_${++idx}`
      const tm = /<text\b[^>]*>([\s\S]*?)<\/text>/i.exec(inner)
      const lbl = (tm?.[1] ?? id).replace(/<[^>]*>/g, '').trim()
      parsedNodes.set(id, { id, label: lbl || id })
    }
  }

  const byId = new Map(opts.graphNodes.map((n) => [n.id, n]))
  const byLabel = new Map<string, typeof opts.graphNodes[number][]>()
  for (const n of opts.graphNodes) {
    const k = n.label.trim().toLowerCase()
    const list = byLabel.get(k)
    if (list) list.push(n)
    else byLabel.set(k, [n])
  }

  const resolved = new Map<string, string | null>()
  const items: DiagramDiffItem[] = []
  let ambiguous = 0
  for (const dn of parsedNodes.values()) {
    if (byId.has(dn.id)) {
      resolved.set(dn.id, dn.id)
      continue
    }
    const manual = opts.manualBindings?.[dn.id] ?? opts.manualBindings?.[dn.label]
    if (manual && byId.has(manual)) {
      resolved.set(dn.id, manual)
      continue
    }
    const cands = byLabel.get(dn.label.trim().toLowerCase()) ?? []
    if (cands.length >= 2) {
      resolved.set(dn.id, null)
      ambiguous++
      items.push({
        status: 'ambiguous_node',
        diagram_source: dn.id,
        label: dn.label,
        candidate_node_ids: cands.map((c) => c.id),
        note: tr('Nhãn trùng lặp; cần chọn nút đích thủ công.')
      })
    } else if (cands.length === 1) {
      resolved.set(dn.id, cands[0].id)
    } else {
      resolved.set(dn.id, null)
    }
  }

  const gMap = new Map(opts.graphEdges.map((e) => [`${e.from}\0${e.to}`, e]))
  const dMap = new Map<string, { from: string; to: string; dFrom: string; dTo: string }>()
  for (const de of parsedEdges) {
    const gf = resolved.get(de.from) ?? (byId.has(de.from) ? de.from : null)
    const gt = resolved.get(de.to) ?? (byId.has(de.to) ? de.to : null)
    if (gf && gt) dMap.set(`${gf}\0${gt}`, { from: gf, to: gt, dFrom: de.from, dTo: de.to })
    else items.push({ status: 'extra_in_diagram', diagram_source: de.from, diagram_target: de.to })
  }

  let match = 0
  let reversed = 0
  let missing = 0
  const missingList: typeof opts.graphEdges[number][] = []
  const extraMap = new Map(dMap)
  for (const [k, ge] of gMap) {
    const hit = dMap.get(k)
    if (hit) {
      match++
      extraMap.delete(k)
      items.push({
        status: 'matched',
        diagram_source: hit.dFrom,
        diagram_target: hit.dTo,
        graph_source_id: ge.from,
        graph_target_id: ge.to,
        evidence_file: ge.file ?? null,
        evidence_line: ge.line ?? null
      })
    } else {
      missingList.push(ge)
    }
  }
  for (const me of missingList) {
    const revK = `${me.to}\0${me.from}`
    const rev = extraMap.get(revK)
    if (rev) {
      extraMap.delete(revK)
      reversed++
      items.push({
        status: 'reversed',
        diagram_source: rev.dFrom,
        diagram_target: rev.dTo,
        graph_source_id: me.from,
        graph_target_id: me.to,
        evidence_file: me.file ?? null,
        evidence_line: me.line ?? null
      })
    } else {
      missing++
      items.push({
        status: 'missing_in_diagram',
        graph_source_id: me.from,
        graph_target_id: me.to,
        evidence_file: me.file ?? null,
        evidence_line: me.line ?? null
      })
    }
  }
  const extra = extraMap.size + items.filter((it) => it.status === 'extra_in_diagram').length
  for (const ex of extraMap.values()) {
    items.push({
      status: 'extra_in_diagram',
      diagram_source: ex.dFrom,
      diagram_target: ex.dTo,
      graph_source_id: ex.from,
      graph_target_id: ex.to
    })
  }
  return {
    format: opts.format,
    revision: null,
    summary: { match, reversed, missing, extra, ambiguous },
    items
  }
}

interface Props {
  projectId: string
  status: GraphPagesStatus
  /** Tăng khi đồ thị được cập nhật: dựng lại khung nhúng để đọc tệp mới. */
  revision: number
  /** Dữ liệu wiki cục bộ theo cụm (ngoại tuyến, H03). */
  localWiki?: LocalWikiData | null
  loadLocalWiki?: (projectId: string) => Promise<LocalWikiData>
  /** G031 I02: IR sơ đồ ban đầu hoặc danh sách nút/cạnh để gợi ý `@diagram.plan` và Direct Edit `.patch.json`. */
  initialDiagramIr?: DiagramIr | null
  initialDirectEditDraft?: DiagramDirectEditPatch | null
  diagramGraphNodes?: ReadonlyArray<{ id: string; label: string; file?: string | null; line?: number | null }>
  diagramGraphEdges?: ReadonlyArray<{ from: string; to: string; file?: string | null; line?: number | null; has_evidence?: boolean }>
  onPlanDiagram?: (input: { intent: string; kind: DiagramKind }) => Promise<DiagramPlanSuggestion> | DiagramPlanSuggestion
  onValidateDiagram?: (source: string) => Promise<DiagramValidateResult> | DiagramValidateResult
  onSaveDirectEdit?: (patch: DiagramDirectEditPatch) => Promise<void> | void
  /** G031 I03: đối sánh 4 định dạng (`Mermaid`, `draw.io`, `Excalidraw`, `SVG`). */
  initialDiagramDiff?: DiagramDiffResult | null
  onCompareDiagram?: (input: {
    format: DiagramInputFormat
    content: string
    manualBindings?: Record<string, string>
  }) => Promise<DiagramDiffResult> | DiagramDiffResult
  enableDiagramStudio?: boolean
  /** NG-ACT-1: mở tệp:dòng bằng lệnh mở tệp hiện có của app. */
  onOpenCode?: (file: string, line: number) => void
  onOpenNode?: (nodeId: string) => void
  /** NG-ACT-1: mở màn ảnh hưởng hiện có cho node. */
  onImpact?: (id: string) => void
  /** NG-ACT-1: điền câu hỏi kèm ngữ cảnh nút vào ô chat của agent (không tự gửi). */
  onAsk?: (text: string) => void
}

interface FrameElement extends HTMLElement {
  send?: (channel: string, ...args: unknown[]) => void
  executeJavaScript?: (code: string) => Promise<unknown>
}

/** NG-ACT-1/3: câu hỏi gửi agent có đủ ngữ cảnh (nút + tệp:dòng, hoặc cộng đồng + số thành viên). */
const askText = (selection: GraphPageSelection): string => selection.memberCount !== null
  ? tr('Tóm tắt cộng đồng "{label}" ({count} thành phần) trong đồ thị này.', { label: selection.label, count: selection.memberCount })
  : selection.sourceLocation
    ? tr('Giải thích nút "{label}" ({source}) trong đồ thị này.', { label: selection.label, source: selection.sourceLocation })
    : tr('Giải thích nút "{label}" trong đồ thị này.', { label: selection.label })

export function GraphPagesView({
  projectId,
  status,
  revision,
  localWiki: injectedLocalWiki,
  loadLocalWiki,
  initialDiagramIr,
  initialDirectEditDraft,
  diagramGraphNodes,
  diagramGraphEdges,
  onPlanDiagram,
  onValidateDiagram,
  onSaveDirectEdit,
  initialDiagramDiff,
  onCompareDiagram,
  enableDiagramStudio,
  onOpenCode,
  onOpenNode,
  onImpact,
  onAsk
}: Props) {
  const theme = useTheme()
  // Nhãn chế độ đọc qua `vi` (Proxy không tự phát lại): subscribe locale để đổi ngôn ngữ là đổi nhãn ngay.
  const locale = useLocale()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const frameRef = useRef<FrameElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const [selection, setSelection] = useState<GraphPageSelection | null>(null)
  const [maximized, setMaximized] = useState(false)
  const [frameError, setFrameError] = useState<Message | null>(null)
  const [frameLoading, setFrameLoading] = useState(false)
  const [studioBusy, setStudioBusy] = useState(false)
  const studioReqRef = useRef(0)
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  // NG-ACT-3: đang xem đồ thị thành viên của một cộng đồng (null = trang tổng).
  const [community, setCommunity] = useState<{ id: number; name: string } | null>(null)
  const [fetchedLocalWiki, setFetchedLocalWiki] = useState<LocalWikiData | null>(injectedLocalWiki ?? null)
  const [localWikiError, setLocalWikiError] = useState<Message | null>(null)
  const [selectedWikiCommunityId, setSelectedWikiCommunityId] = useState<string>('')
  const [wikiGoal, setWikiGoal] = useState<LocalWikiGoal>('learn')
  const [showWikiGlossary, setShowWikiGlossary] = useState(false)

  // G031 I02 & I03: Trạng thái bảng Kế hoạch sơ đồ / Direct Edit (.patch.json) và Đối sánh 4 định dạng.
  const [studioTab, setStudioTab] = useState<'none' | 'plan' | 'diff'>(() =>
    initialDiagramDiff ? 'diff' : initialDiagramIr || enableDiagramStudio ? 'plan' : 'none'
  )
  const [planKind, setPlanKind] = useState<DiagramKind>(initialDiagramIr?.kind ?? 'architecture')
  const [planIntent, setPlanIntent] = useState<string>(initialDiagramIr?.intent ?? 'Tổng quan kiến trúc')
  const [planSuggestion, setPlanSuggestion] = useState<DiagramPlanSuggestion | null>(() =>
    initialDiagramIr
      ? {
          kind: initialDiagramIr.kind,
          title: initialDiagramIr.intent ?? initialDiagramIr.id,
          intent: initialDiagramIr.intent ?? initialDiagramIr.id,
          node_ids: initialDiagramIr.nodes.map((n) => n.id),
          coverage_pct: 100,
          warnings: [],
          ir: initialDiagramIr
        }
      : null
  )
  const [pendingDraft, setPendingDraft] = useState<DiagramDirectEditPatch | null>(
    initialDirectEditDraft ?? null
  )
  const [appliedDraft, setAppliedDraft] = useState<DiagramDirectEditPatch | null>(null)
  const [draftLabels, setDraftLabels] = useState<Record<string, string>>({})
  const [draftPositions, setDraftPositions] = useState<Record<string, { x: number; y: number }>>({})
  const [draftStatusMsg, setDraftStatusMsg] = useState<Message | null>(null)
  const [validateMessage, setValidateMessage] = useState<Message | null>(null)
  const [studioError, setStudioError] = useState<Message | null>(null)

  const [diffFormat, setDiffFormat] = useState<DiagramInputFormat>(initialDiagramDiff?.format ?? 'mermaid')
  const [diffContent, setDiffContent] = useState<string>('')
  const [diffResult, setDiffResult] = useState<DiagramDiffResult | null>(initialDiagramDiff ?? null)
  const [manualBindings, setManualBindings] = useState<Record<string, string>>({})

  useEffect(() => {
    void projectId
    studioReqRef.current += 1
    setSelectedWikiCommunityId('')
    setWikiGoal('learn')
    setShowWikiGlossary(false)
    setAppliedDraft(null)
    setDraftLabels({})
    setDraftPositions({})
    setDraftStatusMsg(null)
    setValidateMessage(null)
    setStudioError(null)
    setStudioBusy(false)
    setManualBindings({})
    setPendingDraft(initialDirectEditDraft ?? null)
    setDiffContent('')
    setDiffResult(initialDiagramDiff ?? null)
    setPlanSuggestion(
      initialDiagramIr
        ? {
            kind: initialDiagramIr.kind,
            title: initialDiagramIr.intent ?? initialDiagramIr.id,
            intent: initialDiagramIr.intent ?? initialDiagramIr.id,
            node_ids: initialDiagramIr.nodes.map((n) => n.id),
            coverage_pct: 100,
            warnings: [],
            ir: initialDiagramIr
          }
        : null
    )
    return () => {
      studioReqRef.current += 1
    }
  }, [projectId, initialDiagramIr, initialDirectEditDraft, initialDiagramDiff])

  useEffect(() => {
    if (studioTab !== 'none') setSelection(null)
  }, [studioTab])

  useEffect(() => {
    void revision
    if (injectedLocalWiki !== undefined) {
      setFetchedLocalWiki(injectedLocalWiki)
      setLocalWikiError(null)
      return
    }
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as LocalWikiBridge | undefined) : undefined
    const loader = loadLocalWiki ?? bridge?.graphPages?.localWiki
    if (!loader) {
      setFetchedLocalWiki(null)
      setLocalWikiError(null)
      return
    }
    let alive = true
    setLocalWikiError(null)
    void loader(projectId)
      .then((res) => {
        if (!alive) return
        setFetchedLocalWiki(res)
        setLocalWikiError(null)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setFetchedLocalWiki(null)
        setLocalWikiError(errorMsg(err))
      })
    return () => { alive = false }
  }, [projectId, revision, injectedLocalWiki, loadLocalWiki])

  const localWikiData = injectedLocalWiki !== undefined ? injectedLocalWiki : fetchedLocalWiki
  const localWikiPages = localWikiData?.pages ?? []
  const hasLocalWiki = localWikiPages.length > 0

  const wikiFiles = status.wiki ?? []
  const hasAnyWiki = wikiFiles.length > 0 || hasLocalWiki
  const [wikiSubMode, setWikiSubMode] = useState<WikiViewSubMode>(wikiFiles.length > 0 ? 'html' : 'guide')
  useEffect(() => {
    if (wikiFiles.length === 0 && hasLocalWiki) setWikiSubMode('guide')
    else if (wikiFiles.length > 0 && !hasLocalWiki) setWikiSubMode('html')
  }, [wikiFiles.length, hasLocalWiki])

  const nexFiles = status.nexDiagrams ?? []
  const modes = useMemo(() => {
    void locale
    return [
      ...(status.graph ? [{ id: 'graph' as const, file: 'graph.html', label: vi.workspace.pagesGraph }] : []),
      ...(status.tree ? [{ id: 'tree' as const, file: 'GRAPH_TREE.html', label: vi.workspace.pagesTree }] : []),
      ...(status.callflow ? [{ id: 'callflow' as const, file: status.callflow, label: vi.workspace.pagesCallflow }] : [])
    ]
  }, [status.graph, status.tree, status.callflow, locale])

  const [page, setPage] = useState<Mode>(
    modes[0]?.id ?? (hasAnyWiki ? 'wiki' : nexFiles.length > 0 ? 'nex' : 'graph')
  )
  const [wikiFile, setWikiFile] = useState<string>(wikiFiles[0] ?? '')
  const [nexFile, setNexFile] = useState<string>(nexFiles[0] ?? '')
  const active = modes.find((item) => item.id === page) ?? modes[0]
  const currentWikiFile = wikiFiles.includes(wikiFile) ? wikiFile : wikiFiles[0] ?? ''
  const currentNexFile = nexFiles.includes(nexFile) ? nexFile : nexFiles[0] ?? ''
  const isWiki = page === 'wiki' && hasAnyWiki
  const isNex = page === 'nex' && nexFiles.length > 0
  const activeWikiPage =
    localWikiPages.find((p) => p.community.id === selectedWikiCommunityId) ?? localWikiPages[0] ?? null

  // Đồ thị cập nhật hoặc đổi dự án: trang cũ có thể không còn — quay về chế độ còn tệp.
  useEffect(() => {
    if (page === 'wiki') {
      if (!hasAnyWiki) {
        if (modes[0]) setPage(modes[0].id)
        else if (nexFiles.length > 0) setPage('nex')
      }
      return
    }
    if (page === 'nex') {
      if (nexFiles.length === 0) {
        if (modes[0]) setPage(modes[0].id)
        else if (hasAnyWiki) setPage('wiki')
      }
      return
    }
    if (!modes.some((item) => item.id === page)) {
      if (modes[0]) setPage(modes[0].id)
      else if (hasAnyWiki) setPage('wiki')
      else if (nexFiles.length > 0) setPage('nex')
    }
  }, [modes, page, hasAnyWiki, nexFiles.length])
  useEffect(() => {
    void page
    void currentWikiFile
    void currentNexFile
    void revision
    void projectId
    setSelection(null)
    setCommunity(null)
    setFrameError(null)
  }, [page, currentWikiFile, currentNexFile, revision, projectId])

  const sendAppearance = useCallback(() => {
    const frame = frameRef.current
    if (!frame) return
    if (typeof frame.send === 'function') {
      try {
        frame.send(GRAPH_PAGE_THEME_CHANNEL, theme)
        frame.send(GRAPH_PAGE_LOCALE_CHANNEL, locale)
      } catch {
        // Khung chưa dom-ready: sự kiện dom-ready sẽ gửi lại.
      }
    }
    if (typeof frame.executeJavaScript === 'function') {
      const safeTheme = theme === 'light' ? 'light' : 'dark'
      const isLight = safeTheme === 'light'
      try {
        void frame
          .executeJavaScript(
            `(() => { try { document.documentElement.dataset.theme = '${safeTheme}'; document.documentElement.classList.toggle('nx-light', ${isLight}); document.documentElement.classList.toggle('nx-dark', ${!isLight}); if (typeof window.applyTheme === 'function') window.applyTheme('${safeTheme}'); } catch {} })()`
          )
          ?.catch?.(() => {})
      } catch {
        // Bỏ qua nếu webview chưa gắn webContents.
      }
    }
  }, [theme, locale])
  useEffect(() => { sendAppearance() }, [sendAppearance])
  useEffect(() => {
    void page
    void currentWikiFile
    void currentNexFile
    void revision
    void community?.id
    void studioTab
    void wikiSubMode
    setFrameError(null)
    const frame = frameRef.current
    if (!frame || studioTab !== 'none' || (isWiki && wikiSubMode === 'guide')) {
      setFrameLoading(false)
      return
    }
    const isLiveWebview = typeof frame.send === 'function' || typeof frame.executeJavaScript === 'function'
    if (isLiveWebview) setFrameLoading(true)
    const fallbackTimer = isLiveWebview ? window.setTimeout(() => setFrameLoading(false), 6000) : null
    const onReady = () => {
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer)
      setFrameLoading(false)
      setFrameError(null)
      sendAppearance()
    }
    const onFailLoad = (event: Event) => {
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer)
      setFrameLoading(false)
      const detail = event as Event & { errorCode?: number }
      // Mã -3 là ERR_ABORTED khi người dùng chuyển tab nhanh trước khi trang cũ tải xong.
      if (detail.errorCode === -3) return
      setFrameError(msg('Không thể tải trang sơ đồ. Tệp gốc được giữ nguyên.'))
    }
    frame.addEventListener('dom-ready', onReady)
    frame.addEventListener('did-finish-load', onReady)
    frame.addEventListener('did-fail-load', onFailLoad)
    return () => {
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer)
      frame.removeEventListener('dom-ready', onReady)
      frame.removeEventListener('did-finish-load', onReady)
      frame.removeEventListener('did-fail-load', onFailLoad)
    }
  }, [sendAppearance, page, currentWikiFile, currentNexFile, revision, community?.id, studioTab, wikiSubMode, isWiki])

  // Panel nhỏ của app (NG-UI-3): nút vừa chọn trong trang + tệp:dòng từ engine.
  useEffect(() => {
    const api = window.nexgraph?.graphPages
    if (!api?.onNodeSelected) return
    return api.onNodeSelected((picked) => {
      if (picked.projectId !== projectId || typeof picked.id !== 'string' || !picked.id.trim()) return
      if (!previousFocusRef.current) {
        previousFocusRef.current = document.activeElement as HTMLElement | null
      }
      setSelection(picked)
    })
  }, [projectId])

  const closeSelection = useCallback(() => {
    setSelection(null)
    const target = previousFocusRef.current ?? rootRef.current?.querySelector<HTMLElement>('.graph-pages-mode.active')
    previousFocusRef.current = null
    target?.focus?.()
  }, [])

  useEscapeLayer(ESCAPE_PRIORITY.FULLSCREEN, maximized, () => setMaximized(false))
  useEscapeLayer(ESCAPE_PRIORITY.INSPECTOR, Boolean(selection), closeSelection)

  const selectionCanOpen =
    canOpenPageSource(selection?.sourceFile) && typeof selection?.id === 'string' && selection.id.trim().length > 0

  const availablePageModes = useMemo<Mode[]>(() => {
    const list: Mode[] = modes.map((m) => m.id)
    if (hasAnyWiki) list.push('wiki')
    if (nexFiles.length > 0) list.push('nex')
    return list
  }, [hasAnyWiki, modes, nexFiles.length])

  useViewShortcuts(rootRef, {
    scopeLabel: 'Sơ đồ & Trang',
    onFullscreen: () => setMaximized((v) => !v),
    onSubtabPrev: () => {
      if (availablePageModes.length <= 1) return
      const curIdx = availablePageModes.indexOf(page)
      const prev = availablePageModes[(curIdx - 1 + availablePageModes.length) % availablePageModes.length]
      if (prev) {
        setStudioTab('none')
        setPage(prev)
      }
    },
    onSubtabNext: () => {
      if (availablePageModes.length <= 1) return
      const curIdx = availablePageModes.indexOf(page)
      const next = availablePageModes[(curIdx + 1) % availablePageModes.length]
      if (next) {
        setStudioTab('none')
        setPage(next)
      }
    },
    onSubtabIndex: (index) => {
      const target = availablePageModes[index - 1]
      if (target) {
        setStudioTab('none')
        setPage(target)
      }
    },
    onCameraBack: community
      ? () => {
          setCommunity(null)
          setSelection(null)
        }
      : undefined,
    onOpenCode:
      selection && selectionCanOpen && selection.sourceFile && onOpenCode
        ? () => onOpenCode(selection.sourceFile as string, selection.sourceLine ?? 1)
        : undefined,
    onCustomKey: {
      'shift+p': () => setStudioTab((cur) => (cur === 'plan' ? 'none' : 'plan')),
      'shift+d': () => setStudioTab((cur) => (cur === 'diff' ? 'none' : 'diff'))
    },
    localShortcuts: [
      { key: 'shift+p', title: tr('Kế hoạch sơ đồ (@diagram.plan)') },
      { key: 'shift+d', title: tr('Đối sánh sơ đồ') }
    ]
  })

  const effectiveIr = planSuggestion?.ir ?? initialDiagramIr ?? null
  const activeDirectEditMode = editModeForKind(effectiveIr?.kind ?? planKind)

  useEffect(() => {
    if (studioTab !== 'plan' || initialDirectEditDraft !== undefined || !effectiveIr?.id) return
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as LocalWikiBridge | undefined) : undefined
    const loader = bridge?.graphPages?.loadDirectEditDraft
    if (!loader) return
    let alive = true
    void loader(projectId, effectiveIr.id)
      .then((draft) => {
        if (!alive) return
        if (draft) setPendingDraft(draft)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setStudioError(errorMsg(err))
      })
    return () => { alive = false }
  }, [studioTab, initialDirectEditDraft, effectiveIr?.id, projectId])

  const handleRunPlan = useCallback(async () => {
    const req = ++studioReqRef.current
    const targetProjectId = projectId
    setStudioBusy(true)
    setStudioError(null)
    setValidateMessage(null)
    try {
      const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as LocalWikiBridge | undefined) : undefined
      if (onPlanDiagram) {
        const res = await onPlanDiagram({ intent: planIntent, kind: planKind })
        if (req !== studioReqRef.current || projectIdRef.current !== targetProjectId) return
        setPlanSuggestion(res)
        return
      }
      if (bridge?.graphPages?.diagramPlan) {
        const res = await bridge.graphPages.diagramPlan(targetProjectId, {
          intent: planIntent,
          kind: planKind,
          lang: locale
        })
        if (req !== studioReqRef.current || projectIdRef.current !== targetProjectId) return
        setPlanSuggestion(res)
        return
      }
      const fallbackNodes =
        diagramGraphNodes && diagramGraphNodes.length > 0
          ? diagramGraphNodes
          : (effectiveIr?.nodes ?? []).map((n) => ({
              id: n.id,
              label: n.label,
              file: n.file ?? null,
              line: n.line ?? null
            }))
      const fallbackEdges =
        diagramGraphEdges && diagramGraphEdges.length > 0
          ? diagramGraphEdges
          : (effectiveIr?.edges ?? []).map((e) => ({
              from: e.from,
              to: e.to,
              file: e.source_file ?? null,
              line: e.source_line ?? null,
              has_evidence: e.has_evidence
            }))
      setPlanSuggestion(
        buildClientDiagramPlan({
          intent: planIntent,
          kind: planKind,
          nodes: fallbackNodes,
          edges: fallbackEdges
        })
      )
    } catch (err: unknown) {
      if (req === studioReqRef.current && projectIdRef.current === targetProjectId) {
        setStudioError(errorMsg(err))
      }
    } finally {
      if (req === studioReqRef.current && projectIdRef.current === targetProjectId) {
        setStudioBusy(false)
      }
    }
  }, [diagramGraphEdges, diagramGraphNodes, effectiveIr, locale, onPlanDiagram, planIntent, planKind, projectId])

  const handleSaveSessionDraft = useCallback(async () => {
    const req = ++studioReqRef.current
    const targetProjectId = projectId
    setStudioBusy(true)
    setStudioError(null)
    try {
      const diagramId = effectiveIr?.id ?? `diag-${planKind}`
      const mode = activeDirectEditMode
      const patch: DiagramDirectEditPatch = {
        diagram_id: diagramId,
        mode,
        ...(effectiveIr?.revision ? { base_revision: effectiveIr.revision } : {}),
        ...(mode === 'movable' && Object.keys(draftPositions).length > 0 ? { node_positions: draftPositions } : {}),
        ...(Object.keys(draftLabels).length > 0 ? { label_overrides: draftLabels } : {}),
        updated_at: Date.now()
      }
      const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as LocalWikiBridge | undefined) : undefined
      if (onSaveDirectEdit) {
        await onSaveDirectEdit(patch)
      } else if (bridge?.graphPages?.saveDirectEditDraft) {
        await bridge.graphPages.saveDirectEditDraft(targetProjectId, diagramId, patch)
      }
      if (req !== studioReqRef.current || projectIdRef.current !== targetProjectId) return
      setAppliedDraft(patch)
      setPendingDraft(null)
      setDraftStatusMsg(msg('Đã lưu nháp phiên (.patch.json) — không ghi đè tệp hay IR gốc.'))
    } catch (err: unknown) {
      if (req === studioReqRef.current && projectIdRef.current === targetProjectId) {
        setStudioError(errorMsg(err))
      }
    } finally {
      if (req === studioReqRef.current && projectIdRef.current === targetProjectId) {
        setStudioBusy(false)
      }
    }
  }, [activeDirectEditMode, draftLabels, draftPositions, effectiveIr, onSaveDirectEdit, planKind, projectId])

  const handleApplyPendingDraft = useCallback(() => {
    if (!pendingDraft) return
    setStudioError(null)
    setDraftLabels(pendingDraft.label_overrides ?? {})
    setDraftPositions(activeDirectEditMode === 'movable' ? pendingDraft.node_positions ?? {} : {})
    setAppliedDraft(pendingDraft)
    setPendingDraft(null)
    setDraftStatusMsg(msg('Đã áp dụng bản nháp phiên vào chế độ xem trước (nguồn gốc vẫn giữ nguyên).'))
  }, [activeDirectEditMode, pendingDraft])

  const handleValidateCurrentPlan = useCallback(async () => {
    const req = ++studioReqRef.current
    const targetProjectId = projectId
    setStudioBusy(true)
    setStudioError(null)
    try {
      const nodes = effectiveIr?.nodes ?? []
      const edges = effectiveIr?.edges ?? []
      const isSequence = (effectiveIr?.kind ?? planKind) === 'sequence'
      const mermaidLines = isSequence
        ? [
            'sequenceDiagram',
            ...nodes.map((n) => `  participant ${n.id} as ${sanitizeMermaidLabel(draftLabels[n.id] ?? n.label)}`),
            ...edges.map((e) => `  ${e.from}->>${e.to}: ${sanitizeMermaidLabel(e.label ?? 'call')}`)
          ].join('\n')
        : [
            'flowchart TD',
            ...nodes.map((n) => `  ${n.id}["${sanitizeMermaidLabel(draftLabels[n.id] ?? n.label)}"]`),
            ...edges.map((e) => `  ${e.from} --> ${e.to}`)
          ].join('\n')
      const secIssues = scanClientDiagramSecurity('mermaid', mermaidLines)
      if (secIssues.length > 0) {
        setValidateMessage(msg('Chặn xuất sơ đồ do vi phạm bảo mật: {issues}', { issues: secIssues.join(', ') }))
        return
      }
      const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as LocalWikiBridge | undefined) : undefined
      const bridgeValidate = bridge?.graphPages?.validateDiagram
      const validator =
        onValidateDiagram ??
        (bridgeValidate
          ? (source: string) =>
              bridgeValidate(targetProjectId, {
                source,
                allowedNodeIds: nodes.map((n) => n.id)
              })
          : undefined)
      if (validator) {
        const res = await validator(mermaidLines)
        if (req !== studioReqRef.current || projectIdRef.current !== targetProjectId) return
        setValidateMessage(
          res.valid
            ? msg('Hợp lệ ({n} cạnh) — sẵn sàng ghim hoặc xuất.', { n: res.edgeCount })
            : res.shortMessage ?? msg('Sơ đồ không hợp lệ.')
        )
        return
      }
      setValidateMessage(msg('Hợp lệ ({n} cạnh) — sẵn sàng ghim hoặc xuất.', { n: edges.length }))
    } catch (err: unknown) {
      if (req === studioReqRef.current && projectIdRef.current === targetProjectId) {
        setStudioError(errorMsg(err))
      }
    } finally {
      if (req === studioReqRef.current && projectIdRef.current === targetProjectId) {
        setStudioBusy(false)
      }
    }
  }, [draftLabels, effectiveIr, onValidateDiagram, planKind, projectId])

  const handleRunCompare = useCallback(
    async (overrideBindings?: Record<string, string>) => {
      const req = ++studioReqRef.current
      const targetProjectId = projectId
      setStudioBusy(true)
      setStudioError(null)
      try {
        const bindings = overrideBindings ?? manualBindings
        if (onCompareDiagram) {
          const res = await onCompareDiagram({
            format: diffFormat,
            content: diffContent,
            manualBindings: bindings
          })
          if (req !== studioReqRef.current || projectIdRef.current !== targetProjectId) return
          setDiffResult(res)
          return
        }
        const preCheck = compareDiagramClient({
          format: diffFormat,
          content: diffContent,
          graphNodes: diagramGraphNodes ?? [],
          graphEdges: diagramGraphEdges ?? [],
          manualBindings: bindings
        })
        if (preCheck.security_blocked) {
          setDiffResult(preCheck)
          return
        }
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as LocalWikiBridge | undefined) : undefined
        if (bridge?.graphPages?.diagramDiff && (!diagramGraphNodes || diagramGraphNodes.length === 0)) {
          const liveRes = await bridge.graphPages.diagramDiff(targetProjectId, {
            diagramSource: diffContent,
            diagramFormat: diffFormat,
            ...(Object.keys(bindings).length > 0 ? { manualBindings: bindings } : {})
          })
          if (req !== studioReqRef.current || projectIdRef.current !== targetProjectId) return
          setDiffResult(liveRes)
          return
        }
        setDiffResult(preCheck)
      } catch (err: unknown) {
        if (req === studioReqRef.current && projectIdRef.current === targetProjectId) {
          setStudioError(errorMsg(err))
        }
      } finally {
        if (req === studioReqRef.current && projectIdRef.current === targetProjectId) {
          setStudioBusy(false)
        }
      }
    },
    [diagramGraphEdges, diagramGraphNodes, diffContent, diffFormat, manualBindings, onCompareDiagram, projectId]
  )

  const hasStudioContext = Boolean(enableDiagramStudio || initialDiagramIr || initialDiagramDiff || studioTab !== 'none')

  if (!active && !isWiki && !isNex && !hasStudioContext) {
    // F3: chưa có bộ trang hoàn chỉnh nhưng lần dựng trước thất bại — báo chưa sẵn sàng thay vì trang trống.
    if (!status.stale && !localWikiError) return null
    return (
      <div className="graph-pages">
        {status.stale && <p role="status" className="stale-banner">{vi.workspace.pagesStale}</p>}
        {localWikiError && <p role="alert" className="stale-banner">{msgText(localWikiError)}</p>}
      </div>
    )
  }
  return (
    <div className={`graph-pages${maximized ? ' is-maximized' : ''}`} ref={rootRef} tabIndex={-1}>
      <div className="graph-pages-modes">
        <div role="tablist" aria-label={vi.workspace.pagesModes} style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          {modes.map((item) => {
            const isActiveMode = studioTab === 'none' && !isWiki && !isNex && item.id === active?.id
            return (
              <button key={item.id} type="button" role="tab" aria-selected={isActiveMode}
                className={`graph-pages-mode${isActiveMode ? ' active' : ''}`} onClick={() => { setStudioTab('none'); setPage(item.id) }}>
                {item.label}
              </button>
            )
          })}
          {hasAnyWiki && (
            <button type="button" role="tab" aria-selected={studioTab === 'none' && isWiki}
              className={`graph-pages-mode${studioTab === 'none' && isWiki ? ' active' : ''}`} onClick={() => { setStudioTab('none'); setPage('wiki') }}>
              {vi.workspace.pagesWiki}
            </button>
          )}
          {nexFiles.length > 0 && (
            <button type="button" role="tab" aria-selected={studioTab === 'none' && isNex}
              className={`graph-pages-mode${studioTab === 'none' && isNex ? ' active' : ''}`} onClick={() => { setStudioTab('none'); setPage('nex') }}>
              {tr('Sơ đồ Nex')}
            </button>
          )}
        </div>
        <button
          type="button"
          className={`graph-pages-mode${studioTab === 'plan' ? ' active' : ''}`}
          aria-pressed={studioTab === 'plan'}
          title={`${tr('Kế hoạch sơ đồ')} (${formatKey('shift+p')})`}
          onClick={() => setStudioTab((cur) => (cur === 'plan' ? 'none' : 'plan'))}
        >
          {tr('Kế hoạch sơ đồ')}
        </button>
        <button
          type="button"
          className={`graph-pages-mode${studioTab === 'diff' ? ' active' : ''}`}
          aria-pressed={studioTab === 'diff'}
          title={`${tr('Đối sánh sơ đồ')} (${formatKey('shift+d')})`}
          onClick={() => setStudioTab((cur) => (cur === 'diff' ? 'none' : 'diff'))}
        >
          {tr('Đối sánh sơ đồ')}
        </button>
        <button
          type="button"
          className={`graph-pages-mode${maximized ? ' active' : ''}`}
          aria-pressed={maximized}
          title={`${tr('Toàn khung')} (${formatKey('f')})`}
          onClick={() => setMaximized((v) => !v)}
        >
          {maximized ? tr('Thu nhỏ') : tr('Toàn khung')}
        </button>
        <span className="graph-pages-scope-note muted"
          title={tr('Sơ đồ chỉ gồm nút mã nguồn và tài liệu tham gia phân tích (không gồm kho mã và thư mục), nên số nút có thể nhỏ hơn tổng CSDL ở Tổng quan.')}>
          {tr('Chỉ gồm nút mã & tài liệu')}
        </span>
      </div>
      {status.stale && <p role="status" className="stale-banner">{vi.workspace.pagesStale}</p>}
      {frameError && <p role="alert" className="stale-banner">{msgText(frameError)}</p>}
      {localWikiError && <p role="alert" className="stale-banner">{msgText(localWikiError)}</p>}
      {isWiki && (
        <div className="graph-pages-wiki-bar">
          {wikiFiles.length > 0 && (
            <label>{vi.workspace.pagesWikiPage}
              <select aria-label={vi.workspace.pagesWikiPage} value={currentWikiFile} onChange={(e) => {
                setWikiSubMode('html')
                setWikiFile(e.target.value)
              }}>
                {wikiFiles.map((file) => (
                  <option key={file} value={file}>{wikiLabel(file)}</option>
                ))}
              </select>
            </label>
          )}
          {hasLocalWiki && (
            <>
              <label>{tr('Cụm wiki (ngoại tuyến)')}
                <select
                  aria-label={tr('Cụm wiki')}
                  value={activeWikiPage?.community.id ?? ''}
                  onChange={(e) => {
                    setSelectedWikiCommunityId(e.target.value)
                    setWikiSubMode('guide')
                  }}
                >
                  {localWikiPages.map((wp) => (
                    <option key={wp.community.id} value={wp.community.id}>
                      {wp.community.label}{wp.stale ? ` (${tr('Cũ')})` : ''}
                    </option>
                  ))}
                </select>
              </label>
              {wikiFiles.length > 0 && (
                <button
                  type="button"
                  className="graph-pages-back"
                  aria-pressed={wikiSubMode === 'guide'}
                  onClick={() => setWikiSubMode((m) => (m === 'guide' ? 'html' : 'guide'))}
                >
                  {wikiSubMode === 'guide' ? tr('Xem trang HTML') : tr('Xem hướng dẫn cụm')}
                </button>
              )}
            </>
          )}
        </div>
      )}
      {isNex && (
        <div className="graph-pages-wiki-bar">
          <label>{tr('Sơ đồ đã ghim')}
            <select aria-label={tr('Sơ đồ đã ghim')} value={currentNexFile} onChange={(e) => setNexFile(e.target.value)}>
              {nexFiles.map((file) => (
                <option key={file} value={file}>{nexDiagramLabel(file)}</option>
              ))}
            </select>
          </label>
        </div>
      )}
      {community && (
        <div className="graph-pages-community-bar">
          <button type="button" className="graph-pages-back" onClick={() => { setCommunity(null); setSelection(null) }}>
            {vi.workspace.pagesBackOverview}
          </button>
          <span className="graph-pages-community-name">{tr('Cộng đồng: {name}', { name: community.name })}</span>
        </div>
      )}
      <div className="graph-pages-body">
        {studioTab === 'plan' ? (
          <section className="graph-pages-local-wiki" aria-label={tr('Lập kế hoạch và sửa sơ đồ (I02)')} style={{ padding: 14, overflow: 'auto', height: '100%' }}>
            <header style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
              <div>
                <h3 style={{ margin: 0 }}>{tr('Gợi ý dạng sơ đồ (@diagram.plan) & Direct Edit')}</h3>
                <span className="muted small">
                  {activeDirectEditMode === 'movable'
                    ? tr('Chế độ Direct Edit: Di chuyển & Nhãn (movable)')
                    : tr('Chế độ Direct Edit: Chỉ sửa nhãn (labels)')}
                </span>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <select
                  aria-label={tr('Loại sơ đồ (@diagram.plan)')}
                  value={planKind}
                  onChange={(e) => setPlanKind(e.target.value as DiagramKind)}
                >
                  {DIAGRAM_KIND_OPTIONS.map((opt) => (
                    <option key={opt.kind} value={opt.kind}>{tr(opt.label)}</option>
                  ))}
                </select>
                <input
                  type="text"
                  aria-label={tr('Ý định sơ đồ')}
                  value={planIntent}
                  onChange={(e) => setPlanIntent(e.target.value)}
                  placeholder={tr('Ví dụ: Luồng xác thực người dùng…')}
                />
                <button type="button" className="graph-pages-action" disabled={studioBusy} onClick={() => void handleRunPlan()}>
                  {tr('Gợi ý sơ đồ (@diagram.plan)')}
                </button>
              </div>
            </header>

            {pendingDraft && (
              <div className="stale-banner" role="status" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 10 }}>
                <span>{tr('Phát hiện bản nháp phiên (.patch.json) chưa tự động áp dụng lên sơ đồ gốc.')}</span>
                <button type="button" className="graph-pages-action" onClick={handleApplyPendingDraft}>
                  {tr('Áp dụng nháp')}
                </button>
                <button type="button" className="graph-pages-action" onClick={() => setPendingDraft(null)}>
                  {tr('Bỏ nháp')}
                </button>
              </div>
            )}

            {studioError && <p role="alert" className="stale-banner">{msgText(studioError)}</p>}
            {draftStatusMsg && <p role="status" className="stale-banner">{msgText(draftStatusMsg)}</p>}
            {validateMessage && <p role="status" className="stale-banner">{msgText(validateMessage)}</p>}

            {effectiveIr && (
              <div style={{ display: 'grid', gap: 10 }}>
                <div className="small muted">
                  {tr('ID: {id} · Ngân sách: {nodes}/{maxNodes} nút · {edges}/{maxEdges} cạnh', {
                    id: effectiveIr.id,
                    nodes: effectiveIr.nodes.length,
                    maxNodes: effectiveIr.node_budget,
                    edges: effectiveIr.edges.length,
                    maxEdges: effectiveIr.edge_budget
                  })}
                </div>
                {(planSuggestion?.warnings ?? []).map((w) => (
                  <p key={w} className="small muted" style={{ margin: 0 }}>{w}</p>
                ))}
                {(effectiveIr.rejected_edges?.length ?? 0) > 0 && (
                  <div className="graph-pages-wiki-section">
                    <h4>{tr('Cạnh thiếu nguồn chứng cứ bị loại ({n})', { n: effectiveIr.rejected_edges?.length ?? 0 })}</h4>
                    <ul>
                      {(effectiveIr.rejected_edges ?? []).map((re) => (
                        <li key={re.id} className="small mono">
                          {re.from} → {re.to} ({tr('thiếu neo nguồn')})
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="graph-pages-wiki-section">
                  <h4>{tr('Chỉnh sửa trực tiếp theo phiên (.patch.json)')}</h4>
                  <div style={{ display: 'grid', gap: 8 }}>
                    {effectiveIr.nodes.map((node) => {
                      const pos = draftPositions[node.id] ?? { x: 0, y: 0 }
                      return (
                        <div key={node.id} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                          <code className="small">{node.id}</code>
                          <input
                            type="text"
                            aria-label={tr('Sửa nhãn nút {id}', { id: node.id })}
                            value={draftLabels[node.id] ?? node.label}
                            onChange={(e) => setDraftLabels((cur) => ({ ...cur, [node.id]: e.target.value }))}
                          />
                          <label className="small">
                            X
                            <input
                              type="number"
                              aria-label={tr('Toạ độ X của {id}', { id: node.id })}
                              disabled={activeDirectEditMode === 'labels'}
                              value={pos.x}
                              onChange={(e) =>
                                setDraftPositions((cur) => ({
                                  ...cur,
                                  [node.id]: { x: Number(e.target.value) || 0, y: pos.y }
                                }))
                              }
                              style={{ width: 72, marginLeft: 4 }}
                            />
                          </label>
                          <label className="small">
                            Y
                            <input
                              type="number"
                              aria-label={tr('Toạ độ Y của {id}', { id: node.id })}
                              disabled={activeDirectEditMode === 'labels'}
                              value={pos.y}
                              onChange={(e) =>
                                setDraftPositions((cur) => ({
                                  ...cur,
                                  [node.id]: { x: pos.x, y: Number(e.target.value) || 0 }
                                }))
                              }
                              style={{ width: 72, marginLeft: 4 }}
                            />
                          </label>
                          {node.file && canOpenPageSource(node.file) && onOpenCode && (
                            <button
                              type="button"
                              className="graph-pages-action"
                              onClick={() => onOpenCode(node.file as string, node.line ?? 1)}
                            >
                              {tr('Mở mã')}
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  <button type="button" className="graph-pages-action" disabled={studioBusy} onClick={() => void handleSaveSessionDraft()}>
                    {tr('Lưu nháp .patch.json')}
                  </button>
                  <button type="button" className="graph-pages-action" disabled={studioBusy} onClick={() => void handleValidateCurrentPlan()}>
                    {tr('Kiểm tra @diagram.validate')}
                  </button>
                </div>
                {appliedDraft && (
                  <pre className="small mono" aria-label={tr('Nội dung .patch.json')}>
                    {JSON.stringify(appliedDraft, null, 2)}
                  </pre>
                )}
              </div>
            )}
          </section>
        ) : studioTab === 'diff' ? (
          <section className="graph-pages-local-wiki" aria-label={tr('Đối sánh sơ đồ với mã (I03)')} style={{ padding: 14, overflow: 'auto', height: '100%' }}>
            <header style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{tr('Đối sánh 4 định dạng sơ đồ với mã nguồn')}</h3>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <select
                  aria-label={tr('Định dạng sơ đồ')}
                  value={diffFormat}
                  onChange={(e) => setDiffFormat(e.target.value as DiagramInputFormat)}
                >
                  {DIAGRAM_FORMAT_OPTIONS.map((opt) => (
                    <option key={opt.format} value={opt.format}>{opt.label}</option>
                  ))}
                </select>
                <button type="button" className="graph-pages-action" disabled={studioBusy} onClick={() => void handleRunCompare()}>
                  {tr('Đối sánh với mã')}
                </button>
                {onAsk && diffResult && (
                  <button
                    type="button"
                    className="graph-pages-action"
                    onClick={() =>
                      onAsk(
                        tr('Giải thích sai khác sơ đồ ({format}): {match} khớp, {reversed} đảo hướng, {ambiguous} nút mơ hồ.', {
                          format: diffResult.format,
                          match: diffResult.summary.match,
                          reversed: diffResult.summary.reversed,
                          ambiguous: diffResult.summary.ambiguous
                        })
                      )
                    }
                  >
                    {tr('Hỏi Nex về sai khác')}
                  </button>
                )}
              </div>
            </header>

            <textarea
              rows={5}
              aria-label={tr('Nội dung sơ đồ cần đối sánh')}
              value={diffContent}
              onChange={(e) => setDiffContent(e.target.value)}
              placeholder={tr('Dán mã Mermaid, XML draw.io, JSON Excalidraw hoặc SVG đã lọc…')}
              style={{ width: '100%', marginBottom: 10 }}
            />

            {studioError && <p role="alert" className="stale-banner">{msgText(studioError)}</p>}

            {diffResult?.security_blocked && (
              <div role="alert" className="stale-banner">
                <strong>{tr('Đã chặn sơ đồ không an toàn (Light-DOM / Parser mismatch):')}</strong>{' '}
                {(diffResult.security_violations ?? []).join(', ')}
              </div>
            )}

            {diffResult && !diffResult.security_blocked && (
              <div style={{ display: 'grid', gap: 10 }}>
                <div role="status" className="small">
                  {tr('Khớp: {match} · Đảo hướng: {reversed} · Thiếu: {missing} · Dư: {extra} · Mơ hồ: {ambiguous}', {
                    match: diffResult.summary.match,
                    reversed: diffResult.summary.reversed,
                    missing: diffResult.summary.missing,
                    extra: diffResult.summary.extra,
                    ambiguous: diffResult.summary.ambiguous
                  })}
                </div>
                <ul style={{ display: 'grid', gap: 6, listStyle: 'none', padding: 0, margin: 0 }}>
                  {diffResult.items.map((item) => (
                    <li
                      key={`${item.status}:${item.graph_source_id ?? item.diagram_source ?? ''}:${item.graph_target_id ?? item.diagram_target ?? ''}:${item.label ?? ''}`}
                      className="graph-pages-wiki-section"
                    >
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                        <strong>[{diffStatusLabel(item.status)}]</strong>
                        {item.status === 'reversed' && (
                          <span>
                            {tr('Đảo hướng gom nhóm: sơ đồ {ds} → {dt} vs mã {gs} → {gt}', {
                              ds: item.diagram_source ?? '',
                              dt: item.diagram_target ?? '',
                              gs: item.graph_source_id ?? '',
                              gt: item.graph_target_id ?? ''
                            })}
                          </span>
                        )}
                        {item.status === 'matched' && (
                          <span>
                            {item.graph_source_id} → {item.graph_target_id}
                          </span>
                        )}
                        {item.status === 'ambiguous_node' && (
                          <span>
                            {tr('Nút trùng nhãn mơ hồ: "{label}"', { label: item.label ?? item.diagram_source ?? '' })}
                          </span>
                        )}
                        {(item.status === 'missing_in_diagram' || item.status === 'extra_in_diagram') && (
                          <span>
                            {item.graph_source_id ?? item.diagram_source} → {item.graph_target_id ?? item.diagram_target}
                          </span>
                        )}
                        {item.evidence_file && canOpenPageSource(item.evidence_file) && onOpenCode && (
                          <button
                            type="button"
                            className="graph-pages-action"
                            onClick={() => onOpenCode(item.evidence_file as string, item.evidence_line ?? 1)}
                          >
                            {tr('Mở bằng chứng ({file}:{line})', {
                              file: item.evidence_file,
                              line: item.evidence_line ?? 1
                            })}
                          </button>
                        )}
                        {item.status === 'ambiguous_node' && (item.candidate_node_ids?.length ?? 0) > 0 && (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            {(item.candidate_node_ids ?? []).map((candId) => (
                              <button
                                key={candId}
                                type="button"
                                className="graph-pages-action"
                                onClick={() => {
                                  const key = item.diagram_source ?? item.label ?? ''
                                  const nextBindings = { ...manualBindings, [key]: candId }
                                  setManualBindings(nextBindings)
                                  void handleRunCompare(nextBindings)
                                }}
                              >
                                {tr('Gắn neo thủ công: {id}', { id: candId })}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        ) : isWiki && wikiSubMode === 'guide' && activeWikiPage ? (
          <section className="graph-pages-local-wiki" aria-label={tr('Wiki cục bộ theo cụm')} style={{ padding: 14, overflow: 'auto', height: '100%' }}>
            <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10 }}>
              <div>
                <h3 style={{ margin: 0 }}>{activeWikiPage.community.label}</h3>
                <span className="muted small">
                  {tr('{files} tệp · {exports} exports · Ngoại tuyến (không LLM)', {
                    files: activeWikiPage.files.length,
                    exports: activeWikiPage.exports.length
                  })}
                </span>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }} role="group" aria-label={tr('Góc nhìn wiki theo mục tiêu')}>
                {([
                  { id: 'learn' as const, label: tr('Học') },
                  { id: 'debug' as const, label: tr('Tìm lỗi') },
                  { id: 'modify' as const, label: tr('Sửa mã') }
                ]).map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    className={`graph-pages-action${wikiGoal === g.id ? ' active' : ''}`}
                    aria-pressed={wikiGoal === g.id}
                    onClick={() => setWikiGoal(g.id)}
                  >
                    {g.label}
                  </button>
                ))}
                {(localWikiData?.glossary?.length ?? 0) > 0 && (
                  <button
                    type="button"
                    className="graph-pages-action"
                    aria-pressed={showWikiGlossary}
                    onClick={() => setShowWikiGlossary((v) => !v)}
                  >
                    {tr('Chú giải tùy chọn')}
                  </button>
                )}
              </div>
            </header>

            {activeWikiPage.stale && (
              <p role="status" className="stale-banner">
                {tr('Trang cũ (stale): phụ thuộc tệp đã thay đổi ({files})', {
                  files: (activeWikiPage.stale_files ?? []).join(', ')
                })}
              </p>
            )}

            <p>{renderWikiInlineCode(activeWikiPage.synopsis)}</p>

            {activeWikiPage.goal_views?.[wikiGoal] && (
              <div className="graph-pages-wiki-section">
                <h4>{activeWikiPage.goal_views[wikiGoal].title}</h4>
                <ul>
                  {activeWikiPage.goal_views[wikiGoal].steps.map((st) => {
                    const matchedFile = activeWikiPage.files.find((f) => st.includes(f.path))
                    return (
                      <li key={`${wikiGoal}:${st}`} className="small">
                        {matchedFile && onOpenCode ? (
                          <button
                            type="button"
                            className="link mono small"
                            style={{ padding: 0, textAlign: 'left' }}
                            onClick={() => onOpenCode(matchedFile.path, 1)}
                          >
                            {renderWikiInlineCode(st)}
                          </button>
                        ) : (
                          <span className="mono">{renderWikiInlineCode(st)}</span>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}

            <div className="graph-pages-wiki-section">
              <h4>{tr('Tệp thành viên ({n})', { n: activeWikiPage.files.length })}</h4>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {activeWikiPage.files.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    className="graph-pages-action mono"
                    onClick={() => onOpenCode?.(f.path, 1)}
                  >
                    {f.path} ({f.symbols})
                  </button>
                ))}
              </div>
            </div>

            {activeWikiPage.exports.length > 0 && (
              <div className="graph-pages-wiki-section">
                <h4>{tr('Exports ({n})', { n: activeWikiPage.exports.length })}</h4>
                <ul>
                  {activeWikiPage.exports.map((ex) => (
                    <li key={ex.id}>
                      <button
                        type="button"
                        className="graph-pages-action mono"
                        onClick={() => onOpenCode ? onOpenCode(ex.file, ex.line_start) : onOpenNode?.(ex.id)}
                      >
                        {humanizeWikiText(ex.label)} · {ex.kind} ({ex.file}:{ex.line_start})
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {activeWikiPage.adrs.length > 0 && (
              <div className="graph-pages-wiki-section">
                <h4>{tr('Quyết định kiến trúc & ADR ({n})', { n: activeWikiPage.adrs.length })}</h4>
                <ul>
                  {activeWikiPage.adrs.map((adr) => (
                    <li key={adr.id}>
                      <strong>{adr.title}</strong> — <span className="muted small">{renderWikiInlineCode(adr.content)}</span>
                      {adr.file && canOpenPageSource(adr.file) && onOpenCode && (
                        <>
                          {' '}
                          <button type="button" className="link mono small" onClick={() => onOpenCode(adr.file as string, 1)}>
                            ({adr.file})
                          </button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {activeWikiPage.blind_spots.length > 0 && (
              <div className="graph-pages-wiki-section">
                <h4>{tr('Vùng mù ({n})', { n: activeWikiPage.blind_spots.length })}</h4>
                <ul>
                  {activeWikiPage.blind_spots.map((bs) => (
                    <li key={`${bs.kind}:${bs.file ?? ''}:${bs.line ?? 0}:${bs.ref_name ?? bs.label ?? ''}`} className="small">
                      [{bs.kind}] {renderWikiInlineCode(bs.ref_name ?? bs.label ?? bs.detail ?? '')}{' '}
                      {bs.file && canOpenPageSource(bs.file) && onOpenCode ? (
                        <button type="button" className="link mono small" onClick={() => onOpenCode(bs.file as string, bs.line ?? 1)}>
                          ({bs.file}{bs.line ? `:${bs.line}` : ''})
                        </button>
                      ) : bs.file ? (
                        `(${bs.file}${bs.line ? `:${bs.line}` : ''})`
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="graph-pages-wiki-section">
              <h4>{tr('Liên kết đi (Wikilinks: {n})', { n: activeWikiPage.wikilinks.length })}</h4>
              {activeWikiPage.wikilinks.length === 0 ? (
                <p className="muted small">{tr('Không có liên kết đi tới cụm khác.')}</p>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {activeWikiPage.wikilinks.map((wl) => (
                    <button
                      key={wl.target_id}
                      type="button"
                      className="graph-pages-action"
                      onClick={() => setSelectedWikiCommunityId(wl.target_id)}
                    >
                      [[{wl.target_label}]] ({wl.edge_count})
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="graph-pages-wiki-section">
              <h4>{tr('Liên kết ngược (Backlinks: {n})', { n: activeWikiPage.backlinks.length })}</h4>
              {activeWikiPage.backlinks.length === 0 ? (
                <p className="muted small">{tr('Chưa có cụm khác trỏ về cụm này.')}</p>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {activeWikiPage.backlinks.map((bl) => (
                    <button
                      key={bl.source_id}
                      type="button"
                      className="graph-pages-action"
                      onClick={() => setSelectedWikiCommunityId(bl.source_id)}
                    >
                      ← {bl.source_label} ({bl.edge_count})
                    </button>
                  ))}
                </div>
              )}
            </div>

            {showWikiGlossary && (localWikiData?.glossary?.length ?? 0) > 0 && (
              <div className="graph-pages-wiki-section">
                <h4>{tr('Chú giải thuật ngữ')}</h4>
                <ul>
                  {(localWikiData?.glossary ?? []).map((g, idx) => (
                    <li key={`${g.term}-${idx}`} className="small">
                      <strong>{g.term}</strong> ({g.kind}): {g.definition}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        ) : (
          <>
            {frameLoading && (
              <div
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  top: 10,
                  left: '50%',
                  transform: 'translateX(-50%)',
                  zIndex: 5,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '5px 12px',
                  borderRadius: 999,
                  border: '1px solid var(--color-border)',
                  background: 'var(--color-surface)',
                  color: 'var(--color-muted)',
                  fontSize: 12,
                  pointerEvents: 'none'
                }}
              >
                <span className="canvas-spinner" />
                <span>{tr('Đang dựng trang sơ đồ…')}</span>
              </div>
            )}
            {createElement('webview', {
              key: `${isNex ? `nex:${currentNexFile}` : isWiki ? `wiki:${currentWikiFile}` : active?.id ?? page}:${community?.id ?? ''}:${revision}`,
              ref: (element: FrameElement | null) => { frameRef.current = element },
              className: 'graph-pages-frame',
              src: community ? communityPageUrl(projectId, community.id)
                : isNex ? graphPageUrl(projectId, currentNexFile)
                  : isWiki ? wikiPageUrl(projectId, currentWikiFile)
                    : graphPageUrl(projectId, active?.file ?? ''),
              partition: status.partition,
              preload: status.preload,
              webpreferences: 'sandbox=yes, contextIsolation=yes, nodeIntegration=no',
              title: community ? tr('Cộng đồng: {name}', { name: community.name })
                : isNex ? `${tr('Sơ đồ Nex')}: ${nexDiagramLabel(currentNexFile)}`
                  : isWiki ? `${vi.workspace.pagesWiki}: ${wikiLabel(currentWikiFile)}`
                    : active?.label ?? page
            })}
          </>
        )}
        {selection && (
          <aside role="status" aria-label={vi.workspace.pagesSelection} className="graph-pages-selection">
            <div className="graph-pages-selection-head">
              <strong>{selection.label}</strong>
              <button type="button" aria-label={vi.workspace.pagesCloseSelection} title={vi.workspace.pagesCloseSelection}
                onClick={() => setSelection(null)}>×</button>
            </div>
            <dl>
              <dt>{vi.workspace.pagesId}</dt>
              <dd className="mono">{selection.id}</dd>
              <dt>{vi.workspace.pagesSource}</dt>
              <dd className="mono">{selection.sourceLocation ?? vi.workspace.pagesNoSource}</dd>
            </dl>
            <div className="graph-pages-actions" role="group" aria-label={vi.workspace.pagesActions}>
              <button type="button" className="graph-pages-action"
                disabled={!selectionCanOpen || !onOpenCode}
                title={selectionCanOpen ? undefined : vi.workspace.pagesOpenCodeDisabled}
                onClick={() => { if (selection.sourceFile && onOpenCode) onOpenCode(selection.sourceFile, selection.sourceLine ?? 1) }}>
                {vi.workspace.pagesOpenCode}
              </button>
              <button type="button" className="graph-pages-action" disabled={!onImpact || selection.memberCount !== null} onClick={() => onImpact?.(selection.id)}>
                {vi.workspace.pagesImpact}
              </button>
              <button type="button" className="graph-pages-action" disabled={!onAsk} onClick={() => onAsk?.(askText(selection))}>
                {vi.workspace.pagesAskNex}
              </button>
              {selection.memberCount !== null && (
                <button type="button" className="graph-pages-action graph-pages-open-community"
                  onClick={() => {
                    const id = selection.community ?? Number(selection.id)
                    if (!Number.isInteger(id) || id < 0) return
                    setCommunity({ id, name: selection.label })
                    setSelection(null)
                  }}>
                  {vi.workspace.pagesOpenCommunity}
                </button>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
