import { createHash } from 'node:crypto'
import type { DiagramValidateResult as ContractDiagramValidateResult } from '@nexgraph/contracts/graph-pages'
import type {
  DiagramDiffItem,
  DiagramDiffResult,
  DiagramInputFormat
} from '@nexgraph/contracts/m3-analysis'

export const DIAGRAM_LIMITS = Object.freeze({
  maxEdges: 500,
  maxSourceLength: 50_000,
  maxNodes: 500,
  maxCachedCoordinate: 100_000,
  maxInputBytes: 512 * 1024
})

export const SAFE_NODE_ID_RE = /^[A-Za-z0-9_.:/-]{1,256}$/

const INLINE_EVENT_HANDLER_RE =
  /(?:<[A-Za-z][^>]*\bon[a-z][a-z0-9_-]*\s*=|\bon(?:abort|afterprint|animation(?:end|iteration|start)|auxclick|before(?:input|print|toggle|unload)|blur|cancel|canplay(?:through)?|change|click|close|contextmenu|copy|cuechange|cut|dblclick|drag(?:end|enter|leave|over|start)?|drop|durationchange|emptied|ended|error|focus(?:in|out)?|formdata|fullscreenchange|gotpointercapture|hashchange|input|invalid|key(?:down|press|up)|load(?:eddata|edmetadata|end|start)?|lostpointercapture|message|mouse(?:down|enter|leave|move|out|over|up)|offline|online|pagehide|pageshow|paste|pause|play(?:ing)?|pointer(?:cancel|down|enter|leave|move|out|over|up)|popstate|progress|ratechange|reset|resize|scroll|search|seek(?:ed|ing)|select|stalled|storage|submit|suspend|timeupdate|toggle|touch(?:cancel|end|move|start)|transition(?:cancel|end|run|start)|unload|volumechange|waiting|wheel)\s*=)/i

const FORBIDDEN_DIAGRAM_RE =
  /(?:<\s*\/?\s*(?:script|iframe)\b|<\s*template\b[^>]*\bshadowroot(?:mode)?\b|(?:javascript|vbscript)\s*:|data\s*:\s*text\/html|\burl\s*\(|@import\b|(?:^|[^a-z0-9_-])(?:-webkit-)?image-set\s*\(|https?:\/\/)/i

const STANDARD_XMLNS_RE =
  /\bxmlns(?::[a-z0-9_-]+)?\s*=\s*(?:"https?:\/\/(?:www\.w3\.org\/(?:2000\/svg|1999\/xlink|1999\/xhtml|2001\/XMLSchema(?:-instance)?)|schemas\.xmlsoap\.org\/[^"]*)"|'https?:\/\/(?:www\.w3\.org\/(?:2000\/svg|1999\/xlink|1999\/xhtml|2001\/XMLSchema(?:-instance)?)|schemas\.xmlsoap\.org\/[^']*)')/gi

const MERMAID_HEADER_RE =
  /^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|quadrantChart|requirementDiagram|gitGraph|mindmap|timeline|sankey-beta|xychart-beta|block-beta|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|architecture-beta|packet-beta|kanban)\b/i

const EDGE_OP_RE =
  /(?:<-->|<<-->>|-->|-\.->|==>|->>|-->>|---|--x|--o|\.\.>|<\|--|\*--|o--|\.\.\|>)/g

const CLICK_LINE_RE = /^\s*click\s+([^\s]+)(?:\s+(.*))?$/i
const HTML_TAG_RE = /<[^>]*>/g
const LINE_COL_RE = /(?:on\s+line\s+|at\s+line\s+|line\s+)(\d+)(?:\s*(?:,?\s*col(?:umn)?\s*|:)\s*(\d+))?/i
const COLON_LINE_COL_RE = /\b(\d+):(\d+)\b/
const RESERVED_KEYWORDS = new Set([
  'flowchart',
  'graph',
  'LR',
  'TD',
  'TB',
  'RL',
  'BT',
  'subgraph',
  'end',
  'classDef',
  'class',
  'style',
  'linkStyle',
  'click',
  'direction',
  'participant',
  'actor',
  'note',
  'loop',
  'alt',
  'else',
  'opt',
  'par',
  'and',
  'rect',
  'title',
  'accTitle',
  'accDescr'
])

export interface MermaidErrorInfo {
  shortMessage: string
  line: number | null
  column: number | null
}

export interface DiagramValidateEdgeInput {
  from: string
  to: string
  has_evidence?: boolean
  source_file?: string | null
  source_line?: number | null
}

export interface DiagramValidateInput {
  source: string
  allowedNodeIds?: readonly string[]
  allowedLocations?: Readonly<Record<string, string>>
  edges?: readonly DiagramValidateEdgeInput[]
}

export interface DiagramValidateResult extends ContractDiagramValidateResult {}

export interface StaticDiagramNode {
  id: string
  label: string
}

export interface StaticDiagramEdge {
  from: string
  to: string
  label?: string | null
}

export interface StaticDiagramParseResult {
  nodes: StaticDiagramNode[]
  edges: StaticDiagramEdge[]
  securityViolations: string[]
  duplicateAttributes: string[]
  truncated: boolean
}

export interface GraphDiffNodeRef {
  id: string
  label: string
  file?: string | null
  line?: number | null
}

export interface GraphDiffEdgeRef {
  from: string
  to: string
  file?: string | null
  line?: number | null
}

export interface CompareDiagramInput {
  format: DiagramInputFormat
  content: string
  revision?: string | null
  graphNodes: readonly GraphDiffNodeRef[]
  graphEdges: readonly GraphDiffEdgeRef[]
  manualBindings?: Readonly<Record<string, string>>
}

export interface CachedDiagramNode {
  id: string
  x: number
  y: number
  width: number
  height: number
}

export interface CachedDiagramEdge {
  from: string
  to: string
  points?: { x: number; y: number }[]
}

export interface ValidatedDiagramLayout {
  width: number
  height: number
  nodes: CachedDiagramNode[]
  edges: CachedDiagramEdge[]
}

export interface PinnedDiagramCompatibility {
  compatible: boolean
  legacy: boolean
  scriptHash: string | null
  mermaidSource: string | null
  reason: string | null
}

/** Tính token CSP `'sha256-...'` cho một khối script inline (chuẩn hoá LF). */
export function scriptSha256Token(scriptBody: string): string {
  const normalized = scriptBody.replace(/\r\n?/g, '\n')
  const digest = createHash('sha256').update(normalized, 'utf8').digest('base64')
  return `'sha256-${digest}'`
}

/** Chuẩn hoá lỗi Mermaid thành đúng 1 dòng có `line:col` (loại bỏ HTML thô). */
export function formatMermaidErrorOneLine(
  error: unknown,
  explicitLine?: number | null,
  explicitColumn?: number | null
): MermaidErrorInfo {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Lỗi cú pháp sơ đồ Mermaid'
  const oneLineBase = raw.replace(HTML_TAG_RE, '').replace(/\s+/g, ' ').trim() || 'Lỗi cú pháp sơ đồ Mermaid'
  let line = typeof explicitLine === 'number' && Number.isInteger(explicitLine) && explicitLine > 0 ? explicitLine : null
  let column =
    typeof explicitColumn === 'number' && Number.isInteger(explicitColumn) && explicitColumn > 0 ? explicitColumn : null

  if (line === null) {
    const m = LINE_COL_RE.exec(oneLineBase)
    if (m) {
      line = Number(m[1])
      if (m[2]) column = Number(m[2])
    } else {
      const colonMatch = COLON_LINE_COL_RE.exec(oneLineBase)
      if (colonMatch) {
        line = Number(colonMatch[1])
        column = Number(colonMatch[2])
      }
    }
  }

  let shortMessage = oneLineBase
  if (line !== null) {
    const locTag = column !== null ? `${line}:${column}` : `${line}:1`
    const hasLineWord = new RegExp(`\\bline\\s+${line}\\b`, 'i').test(shortMessage)
    if (!shortMessage.includes(locTag) && (!hasLineWord || column !== null)) {
      shortMessage = `${shortMessage} (${locTag})`
    }
  }
  if (shortMessage.length > 220) {
    shortMessage = `${shortMessage.slice(0, 219).trimEnd()}…`
  }
  return { shortMessage, line, column }
}

/** Đếm số cạnh trong nguồn Mermaid. */
export function countMermaidEdges(source: string): number {
  const matches = source.match(EDGE_OP_RE)
  return matches ? matches.length : 0
}

/** Trích các node_id an toàn từ nguồn Mermaid (không dùng nhãn làm ID hay đường dẫn). */
export function extractMermaidNodeIds(source: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('%%')) continue
    for (const match of line.matchAll(
      /(?:^|\s|-->|-\.->|==>|->>|-->>|---)\s*([A-Za-z][A-Za-z0-9_.:-]{0,127})(?=\s*(?:\[|\(|\{|$|-->|-\.->|==>|->>|-->>|---))/g
    )) {
      const id = match[1]
      if (!RESERVED_KEYWORDS.has(id) && SAFE_NODE_ID_RE.test(id) && !seen.has(id)) {
        seen.add(id)
        out.push(id)
      }
    }
  }
  return out
}

function unclosedDelimiterColumn(line: string): number | null {
  let inDouble = false
  let bracketDepth = 0
  let parenDepth = 0
  let braceDepth = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"' && line[i - 1] !== '\\') {
      inDouble = !inDouble
      continue
    }
    if (inDouble) continue
    if (ch === '[') bracketDepth++
    else if (ch === ']') bracketDepth--
    else if (ch === '(') parenDepth++
    else if (ch === ')') parenDepth--
    else if (ch === '{') braceDepth++
    else if (ch === '}') braceDepth--
    if (bracketDepth < 0 || parenDepth < 0 || braceDepth < 0) return i + 1
  }
  if (inDouble || bracketDepth !== 0 || parenDepth !== 0 || braceDepth !== 0) {
    return line.length || 1
  }
  return null
}

/**
 * Quét vi phạm hợp đồng Light-DOM và HTML/SVG nguy hiểm:
 * `<template shadowrootmode>`, CSS `url()`/`@import`/`image-set()`, `<script>`, `<iframe>`, `on*=`, `javascript:`, DTD/XXE, URL ngoài.
 */
export function scanLightDomSecurity(source: string, opts?: { allowStandardXmlns?: boolean }): string[] {
  if (typeof source !== 'string' || !source) return []
  const violations: string[] = []
  const add = (code: string): void => {
    if (!violations.includes(code)) violations.push(code)
  }
  const normalizedComments = source.replace(/\/\*[\s\S]*?\*\//g, '')
  if (/<\s*template\b[^>]*\bshadowroot(?:mode)?\b/i.test(source) || /\bshadowrootmode\s*=/i.test(source)) {
    add('template_shadowrootmode')
  }
  if (/\burl\s*\(/i.test(normalizedComments)) {
    add('css_url')
  }
  if (/@import\b/i.test(normalizedComments)) {
    add('css_import')
  }
  if (/(?:^|[^a-z0-9_-])(?:-webkit-)?image-set\s*\(/i.test(normalizedComments)) {
    add('css_image_set')
  }
  if (/<\s*\/?\s*script\b/i.test(source)) {
    add('script_tag')
  }
  if (/<\s*\/?\s*iframe\b/i.test(source)) {
    add('iframe_tag')
  }
  if (INLINE_EVENT_HANDLER_RE.test(source)) {
    add('inline_event_handler')
  }
  if (/(?:javascript|vbscript)\s*:/i.test(source)) {
    add('javascript_uri')
  }
  if (/data\s*:\s*text\/html/i.test(source)) {
    add('data_html_uri')
  }
  if (/<!ENTITY\b/i.test(source) || /<!DOCTYPE\b[^>]*(?:\[|\b(?:SYSTEM|PUBLIC)\b)/i.test(source)) {
    add('xml_dtd_entity')
  }
  const urlCheckText = opts?.allowStandardXmlns ? source.replace(STANDARD_XMLNS_RE, '') : source
  if (/https?:\/\//i.test(urlCheckText) || /\b(?:href|src|xlink:href)\s*=\s*["']\s*\/\//i.test(urlCheckText)) {
    add('external_url')
  }
  return violations
}

/**
 * Bắt thuộc tính trùng tên trên cùng phần tử HTML/SVG (chống HTML parser vs DOM mismatch, `verify-route-strip.py:87`).
 */
export function findDuplicateAttributes(source: string): string[] {
  if (typeof source !== 'string' || !source.includes('<')) return []
  const duplicates: string[] = []
  const addDup = (entry: string): void => {
    if (!duplicates.includes(entry)) duplicates.push(entry)
  }
  let i = 0
  const len = source.length
  while (i < len) {
    const lt = source.indexOf('<', i)
    if (lt < 0) break
    if (source.startsWith('<!--', lt)) {
      const closeComment = source.indexOf('-->', lt + 4)
      i = closeComment >= 0 ? closeComment + 3 : len
      continue
    }
    const nextChar = source[lt + 1] ?? ''
    if (!/[A-Za-z]/.test(nextChar)) {
      i = lt + 1
      continue
    }
    let pos = lt + 1
    while (pos < len && /[A-Za-z0-9:-]/.test(source[pos])) pos++
    const tagName = source.slice(lt + 1, pos).toLowerCase()
    const boundary = source[pos] ?? ''
    if (boundary && !/[\s/>]/.test(boundary)) {
      i = pos
      continue
    }
    const seen = new Set<string>()
    while (pos < len) {
      while (pos < len && /[\s/]/.test(source[pos])) pos++
      if (pos >= len) break
      const ch = source[pos]
      if (ch === '>') {
        pos++
        break
      }
      if (ch === '<') {
        break
      }
      const attrStart = pos
      while (pos < len && /[A-Za-z0-9_.:-]/.test(source[pos])) pos++
      if (pos === attrStart) {
        pos++
        continue
      }
      const attrName = source.slice(attrStart, pos).toLowerCase()
      if (seen.has(attrName)) {
        addDup(`${tagName}:${attrName}`)
      } else {
        seen.add(attrName)
      }
      while (pos < len && /\s/.test(source[pos])) pos++
      if (source[pos] === '=') {
        pos++
        while (pos < len && /\s/.test(source[pos])) pos++
        const quote = source[pos]
        if (quote === '"' || quote === "'") {
          pos++
          while (pos < len && source[pos] !== quote) pos++
          if (pos < len && source[pos] === quote) pos++
        } else {
          while (pos < len && !/[\s><]/.test(source[pos])) pos++
        }
      }
    }
    i = pos
  }
  return duplicates
}

function findFirstViolationLocation(lines: string[], checkFn: (text: string) => boolean): { line: number; column: number } {
  for (let i = 0; i < lines.length; i++) {
    if (checkFn(lines[i])) {
      const col = Math.max(1, lines[i].search(/\S/) + 1)
      return { line: i + 1, column: col }
    }
  }
  return { line: 1, column: 1 }
}

/**
 * Helper `@diagram.validate`: kiểm tra cú pháp, giới hạn (`maxEdges`, `maxSourceLength`),
 * chống Light-DOM / thuộc tính trùng tên / XSS / URL ngoài và ánh xạ click theo allowlist `node_id`.
 * Chỉ trả lỗi 1 dòng + vị trí cho phép, không bao giờ trả HTML thô.
 */
export function validateDiagramForAgent(input: DiagramValidateInput): DiagramValidateResult {
  const source = typeof input?.source === 'string' ? input.source : ''
  const allowedSet = input?.allowedNodeIds ? new Set(input.allowedNodeIds) : null
  const rejectedEdges = Array.isArray(input?.edges)
    ? input.edges.filter((edge) => !edge.has_evidence && !edge.source_file).length
    : 0
  const allowedLocationFor = (line: number, column: number, nodeId?: string): string => {
    const fromNode = nodeId && input?.allowedLocations?.[nodeId]
    return fromNode ? `${fromNode} (${line}:${column})` : `line ${line}:${column}`
  }

  if (!source.trim()) {
    const err = formatMermaidErrorOneLine('Nội dung sơ đồ Mermaid rỗng', 1, 1)
    return {
      valid: false,
      shortMessage: err.shortMessage,
      line: err.line,
      column: err.column,
      allowedLocation: allowedLocationFor(1, 1),
      edgeCount: 0,
      nodeIds: [],
      ...(rejectedEdges > 0 ? { rejectedEdges } : {})
    }
  }

  if (source.length > DIAGRAM_LIMITS.maxSourceLength) {
    const err = formatMermaidErrorOneLine(
      `Nguồn sơ đồ vượt giới hạn ${DIAGRAM_LIMITS.maxSourceLength} ký tự (${source.length})`,
      1,
      1
    )
    return {
      valid: false,
      shortMessage: err.shortMessage,
      line: err.line,
      column: err.column,
      allowedLocation: allowedLocationFor(1, 1),
      edgeCount: 0,
      nodeIds: [],
      ...(rejectedEdges > 0 ? { rejectedEdges } : {})
    }
  }

  const lines = source.split(/\r?\n/)
  const nodeIds = extractMermaidNodeIds(source)
  const lightDomViolations = scanLightDomSecurity(source)
  const duplicateAttributes = findDuplicateAttributes(source)
  if (lightDomViolations.length > 0 || duplicateAttributes.length > 0) {
    const loc = findFirstViolationLocation(
      lines,
      (lineText) => scanLightDomSecurity(lineText).length > 0 || findDuplicateAttributes(lineText).length > 0
    )
    const msg =
      duplicateAttributes.length > 0
        ? `Sơ đồ chứa thuộc tính trùng tên không an toàn (${duplicateAttributes[0]})`
        : 'Sơ đồ vi phạm chính sách Light-DOM hoặc chứa thẻ/URL không được phép'
    const err = formatMermaidErrorOneLine(msg, loc.line, loc.column)
    return {
      valid: false,
      shortMessage: err.shortMessage,
      line: err.line,
      column: err.column,
      allowedLocation: allowedLocationFor(loc.line, loc.column),
      edgeCount: 0,
      nodeIds,
      ...(lightDomViolations.length > 0 ? { lightDomViolations } : {}),
      ...(duplicateAttributes.length > 0 ? { duplicateAttributes } : {}),
      ...(rejectedEdges > 0 ? { rejectedEdges } : {})
    }
  }

  let headerSeen = false
  let edgeCount = 0

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1
    const rawLine = lines[i]
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('%%')) continue

    if (FORBIDDEN_DIAGRAM_RE.test(rawLine)) {
      const col = Math.max(1, rawLine.search(FORBIDDEN_DIAGRAM_RE) + 1)
      const err = formatMermaidErrorOneLine('Sơ đồ chứa thẻ hoặc URL ngoài không được phép', lineNum, col)
      return {
        valid: false,
        shortMessage: err.shortMessage,
        line: err.line,
        column: err.column,
        allowedLocation: allowedLocationFor(lineNum, col),
        edgeCount,
        nodeIds
      }
    }

    if (!headerSeen) {
      if (!MERMAID_HEADER_RE.test(trimmed)) {
        const col = Math.max(1, rawLine.search(/\S/) + 1)
        const err = formatMermaidErrorOneLine('Thiếu khai báo loại sơ đồ Mermaid hợp lệ', lineNum, col)
        return {
          valid: false,
          shortMessage: err.shortMessage,
          line: err.line,
          column: err.column,
          allowedLocation: allowedLocationFor(lineNum, col),
          edgeCount,
          nodeIds
        }
      }
      headerSeen = true
      continue
    }

    const clickMatch = CLICK_LINE_RE.exec(rawLine)
    if (clickMatch) {
      const targetId = clickMatch[1].replace(/^["']|["']$/g, '')
      const rest = (clickMatch[2] ?? '').trim()
      const col = Math.max(1, rawLine.indexOf(clickMatch[1]) + 1)
      if (!SAFE_NODE_ID_RE.test(targetId) || (allowedSet && !allowedSet.has(targetId))) {
        const err = formatMermaidErrorOneLine(`Liên kết click chứa node_id không hợp lệ: ${targetId}`, lineNum, col)
        return {
          valid: false,
          shortMessage: err.shortMessage,
          line: err.line,
          column: err.column,
          allowedLocation: allowedLocationFor(lineNum, col),
          edgeCount,
          nodeIds
        }
      }
      if (rest && (/[\\/]/.test(rest) || /^(?:https?:|javascript:|href\b)/i.test(rest))) {
        const err = formatMermaidErrorOneLine(
          'Chỉ cho phép liên kết theo node_id, không dùng đường dẫn tệp hay URL trong click',
          lineNum,
          col
        )
        return {
          valid: false,
          shortMessage: err.shortMessage,
          line: err.line,
          column: err.column,
          allowedLocation: allowedLocationFor(lineNum, col, targetId),
          edgeCount,
          nodeIds
        }
      }
    }

    const badCol = unclosedDelimiterColumn(trimmed)
    if (badCol !== null) {
      const err = formatMermaidErrorOneLine('Dấu ngoặc hoặc chuỗi trong sơ đồ chưa đóng khớp', lineNum, badCol)
      return {
        valid: false,
        shortMessage: err.shortMessage,
        line: err.line,
        column: err.column,
        allowedLocation: allowedLocationFor(lineNum, badCol),
        edgeCount,
        nodeIds
      }
    }

    edgeCount += countMermaidEdges(rawLine)
    if (edgeCount > DIAGRAM_LIMITS.maxEdges) {
      const err = formatMermaidErrorOneLine(
        `Sơ đồ vượt giới hạn ${DIAGRAM_LIMITS.maxEdges} cạnh`,
        lineNum,
        1
      )
      return {
        valid: false,
        shortMessage: err.shortMessage,
        line: err.line,
        column: err.column,
        allowedLocation: allowedLocationFor(lineNum, 1),
        edgeCount,
        nodeIds
      }
    }
  }

  if (!headerSeen) {
    const err = formatMermaidErrorOneLine('Thiếu khai báo loại sơ đồ Mermaid hợp lệ', 1, 1)
    return {
      valid: false,
      shortMessage: err.shortMessage,
      line: err.line,
      column: err.column,
      allowedLocation: allowedLocationFor(1, 1),
      edgeCount,
      nodeIds
    }
  }

  return {
    valid: true,
    shortMessage: null,
    line: null,
    column: null,
    allowedLocation: null,
    edgeCount,
    nodeIds,
    ...(rejectedEdges > 0 ? { rejectedEdges } : {})
  }
}

const isBoundedCoord = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= DIAGRAM_LIMITS.maxCachedCoordinate

const isPositiveSize = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= DIAGRAM_LIMITS.maxCachedCoordinate

/**
 * Kiểm biên cứng cho layout cache (kiểu `gitdiagram/layout-check.ts`):
 * kiểm tra kiểu, kích thước hữu hạn, số nút/cạnh và allowlist `node_id`.
 */
export function validateCachedDiagramLayout(
  raw: unknown,
  allowedNodeIds?: ReadonlySet<string>
): ValidatedDiagramLayout | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (!isPositiveSize(obj.width) || !isPositiveSize(obj.height)) return null
  if (!Array.isArray(obj.nodes) || obj.nodes.length > DIAGRAM_LIMITS.maxNodes) return null
  if (obj.edges !== undefined && (!Array.isArray(obj.edges) || obj.edges.length > DIAGRAM_LIMITS.maxEdges)) {
    return null
  }

  const seenIds = new Set<string>()
  const nodes: CachedDiagramNode[] = []
  for (const item of obj.nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const n = item as Record<string, unknown>
    if (
      typeof n.id !== 'string' ||
      !SAFE_NODE_ID_RE.test(n.id) ||
      n.id === '__proto__' ||
      n.id === 'constructor' ||
      n.id === 'prototype' ||
      seenIds.has(n.id)
    ) {
      return null
    }
    if (allowedNodeIds && !allowedNodeIds.has(n.id)) return null
    if (!isBoundedCoord(n.x) || !isBoundedCoord(n.y) || !isPositiveSize(n.width) || !isPositiveSize(n.height)) {
      return null
    }
    seenIds.add(n.id)
    nodes.push({ id: n.id, x: n.x, y: n.y, width: n.width, height: n.height })
  }

  const edges: CachedDiagramEdge[] = []
  for (const item of Array.isArray(obj.edges) ? obj.edges : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const e = item as Record<string, unknown>
    if (typeof e.from !== 'string' || typeof e.to !== 'string') return null
    if (!seenIds.has(e.from) || !seenIds.has(e.to)) return null
    if (allowedNodeIds && (!allowedNodeIds.has(e.from) || !allowedNodeIds.has(e.to))) return null
    let points: { x: number; y: number }[] | undefined
    if (e.points !== undefined) {
      if (!Array.isArray(e.points) || e.points.length > 64) return null
      points = []
      for (const pt of e.points) {
        if (!pt || typeof pt !== 'object' || Array.isArray(pt)) return null
        const p = pt as Record<string, unknown>
        if (!isBoundedCoord(p.x) || !isBoundedCoord(p.y)) return null
        points.push({ x: p.x, y: p.y })
      }
    }
    edges.push(points ? { from: e.from, to: e.to, points } : { from: e.from, to: e.to })
  }

  return { width: obj.width, height: obj.height, nodes, edges }
}

const decodeBasicEntities = (text: string): string =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')

export const PINNED_NEX_INLINE_SCRIPT = [
  '(function () {',
  "  if (typeof mermaid === 'undefined') return;",
  "  var SAFE_ID = /^[A-Za-z0-9_.:/-]{1,256}$/;",
  '  var nodeMap = Object.create(null);',
  "  var card = document.querySelector('.nx-diagram-card');",
  "  var rawList = card ? card.getAttribute('data-node-ids') : null;",
  '  if (rawList) {',
  '    try {',
  '      var parsed = JSON.parse(rawList);',
  '      if (Array.isArray(parsed)) {',
  '        for (var i = 0; i < parsed.length; i++) {',
  "          var nid = typeof parsed[i] === 'string' ? parsed[i] : '';",
  "          if (nid && nid !== '__proto__' && nid !== 'constructor' && nid !== 'prototype' && !nid.includes('..') && !nid.includes('://') && SAFE_ID.test(nid)) nodeMap[nid] = nid;",
  '        }',
  '      }',
  '    } catch (e) {}',
  '  }',
  '  function resolveAllowlistedId(raw) {',
  "    if (typeof raw !== 'string' || !raw) return null;",
  '    if (Object.prototype.hasOwnProperty.call(nodeMap, raw)) return nodeMap[raw];',
  '    var m = /^(?:mermaid-\\d+-)?(?:flowchart|node|state|class|er)-(.+?)-\\d+$/.exec(raw);',
  '    if (m && Object.prototype.hasOwnProperty.call(nodeMap, m[1])) return nodeMap[m[1]];',
  '    return null;',
  '  }',
  '  function bindSvgNodes() {',
  "    var els = document.querySelectorAll('.mermaid svg g.node[id], .mermaid svg [data-node-id], .mermaid svg [data-id], .mermaid svg [id]');",
  '    for (var i = 0; i < els.length; i++) {',
  '      var el = els[i];',
  "      var raw = el.getAttribute('data-node-id') || el.getAttribute('data-id') || el.getAttribute('id') || '';",
  '      var id = resolveAllowlistedId(raw);',
  '      if (!id) continue;',
  "      el.setAttribute('data-node-id', id);",
  '      nodeMap[raw] = id;',
  "      if (el.style) el.style.cursor = 'pointer';",
  '    }',
  '  }',
  "  document.addEventListener('click', function (ev) {",
  "    var t = ev.target && ev.target.closest ? ev.target.closest('[data-node-id], [data-id], g.node[id], [id]') : null;",
  '    if (!t) return;',
  "    var raw = t.getAttribute('data-node-id') || t.getAttribute('data-id') || t.getAttribute('id') || '';",
  '    var id = resolveAllowlistedId(raw);',
  "    if (id && window.nexgraphPage && typeof window.nexgraphPage.openNode === 'function') {",
  '      window.nexgraphPage.openNode(id);',
  '    }',
  '  });',
  `  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false, flowchart: { htmlLabels: false }, maxEdges: ${DIAGRAM_LIMITS.maxEdges}, maxTextSize: ${DIAGRAM_LIMITS.maxSourceLength}, deterministicIds: false });`,
  "  mermaid.run({ querySelector: '.mermaid' }).then(bindSvgNodes).catch(function () {});",
  '})();'
].join('\n')

/** Script inline của trang ghim cũ (trước khi khoá SHA-256 CSP). */
export const LEGACY_PINNED_INLINE_SCRIPT =
  "\n    if (typeof mermaid !== 'undefined') {\n      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false });\n      mermaid.run({ querySelector: '.mermaid' }).catch(function () {});\n    }\n  "

const SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
const PRE_MERMAID_RE = /<pre\b[^>]*\bclass\s*=\s*["'][^"']*\bmermaid\b[^"']*["'][^>]*>([\s\S]*?)<\/pre>/i
const EXTERNAL_URL_RE = /https?:\/\//i

export const PINNED_NEX_SCRIPT_HASH = scriptSha256Token(PINNED_NEX_INLINE_SCRIPT)

export function buildPinnedDiagramCsp(scriptHash: string = PINNED_NEX_SCRIPT_HASH): string {
  return [
    "default-src 'none'",
    `script-src 'self' ${scriptHash}`,
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'"
  ].join('; ')
}

export const PINNED_NEX_PAGE_CSP = buildPinnedDiagramCsp(PINNED_NEX_SCRIPT_HASH)

/**
 * Kiểm tra tương thích & an toàn cho cả trang ghim mới lẫn trang ghim cũ (`nex-*.html`):
 * - Không có URL mạng ngoài (`http://`/`https://`).
 * - Chỉ chứa `<script src="/_libs/mermaid-*.min.js">` và tối đa 1 script khởi tạo Mermaid đã biết.
 * - Nguồn Mermaid nằm trong giới hạn và không chứa liên kết/script độc hại.
 * Trang ghim cũ không tương thích sẽ được giữ nguyên trên đĩa (không ghi đè hàng loạt).
 */
export function validatePinnedDiagramFile(
  html: string,
  opts: { currentInlineScript: string; allowedNodeIds?: ReadonlySet<string> }
): PinnedDiagramCompatibility {
  if (typeof html !== 'string' || !html.trim()) {
    return { compatible: false, legacy: false, scriptHash: null, mermaidSource: null, reason: 'Tệp sơ đồ rỗng' }
  }
  if (EXTERNAL_URL_RE.test(html)) {
    return {
      compatible: false,
      legacy: true,
      scriptHash: null,
      mermaidSource: null,
      reason: 'Trang ghim chứa URL mạng ngoài không được phép ở chế độ offline'
    }
  }
  const lightDomIssues = scanLightDomSecurity(html, { allowStandardXmlns: true }).filter(
    (code) => code !== 'script_tag'
  )
  const dupAttrs = findDuplicateAttributes(html)
  if (lightDomIssues.length > 0 || dupAttrs.length > 0) {
    return {
      compatible: false,
      legacy: true,
      scriptHash: null,
      mermaidSource: null,
      reason:
        dupAttrs.length > 0
          ? `Trang ghim chứa thuộc tính trùng tên không an toàn (${dupAttrs[0]})`
          : `Trang ghim vi phạm chính sách Light-DOM (${lightDomIssues.join(', ')})`
    }
  }

  let inlineCount = 0
  let matchedCurrent = false
  let matchedLegacy = false
  let scriptHash: string | null = null
  const currentNorm = opts.currentInlineScript.replace(/\r\n?/g, '\n')
  const legacyNorm = LEGACY_PINNED_INLINE_SCRIPT.replace(/\r\n?/g, '\n')

  for (const match of html.matchAll(SCRIPT_TAG_RE)) {
    const attrs = match[1] ?? ''
    const body = (match[2] ?? '').replace(/\r\n?/g, '\n')
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs)
    if (srcMatch) {
      const src = srcMatch[1] ?? srcMatch[2] ?? ''
      if (!/^\/_libs\/mermaid-[A-Za-z0-9._-]+\.js$/.test(src)) {
        return {
          compatible: false,
          legacy: true,
          scriptHash: null,
          mermaidSource: null,
          reason: 'Trang ghim trỏ script không hợp lệ'
        }
      }
      continue
    }
    inlineCount++
    if (inlineCount > 1) {
      return {
        compatible: false,
        legacy: true,
        scriptHash: null,
        mermaidSource: null,
        reason: 'Trang ghim chứa nhiều khối script inline bất thường'
      }
    }
    if (body === currentNorm) {
      matchedCurrent = true
      scriptHash = scriptSha256Token(body)
    } else if (body === legacyNorm || body.trim() === legacyNorm.trim()) {
      matchedLegacy = true
      scriptHash = scriptSha256Token(body)
    } else {
      return {
        compatible: false,
        legacy: true,
        scriptHash: null,
        mermaidSource: null,
        reason: 'Script inline của trang ghim cũ không khớp chữ ký an toàn'
      }
    }
  }

  const preMatch = PRE_MERMAID_RE.exec(html)
  if (!preMatch) {
    return {
      compatible: false,
      legacy: matchedLegacy,
      scriptHash,
      mermaidSource: null,
      reason: 'Trang ghim thiếu khối sơ đồ Mermaid hợp lệ'
    }
  }

  const mermaidSource = decodeBasicEntities(preMatch[1]).trim()
  const checked = validateDiagramForAgent({
    source: mermaidSource,
    allowedNodeIds: opts.allowedNodeIds ? [...opts.allowedNodeIds] : undefined
  })
  if (!checked.valid) {
    return {
      compatible: false,
      legacy: matchedLegacy,
      scriptHash,
      mermaidSource,
      reason: checked.shortMessage ?? 'Sơ đồ trong trang ghim vượt giới hạn hoặc không hợp lệ'
    }
  }

  return {
    compatible: matchedCurrent || matchedLegacy || inlineCount === 0,
    legacy: matchedLegacy && !matchedCurrent,
    scriptHash,
    mermaidSource,
    reason: null
  }
}

function parseTagAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  let pos = 0
  const len = rawAttrs.length
  while (pos < len) {
    while (pos < len && /[\s/]/.test(rawAttrs[pos])) pos++
    if (pos >= len) break
    const nameStart = pos
    while (pos < len && /[A-Za-z0-9_.:-]/.test(rawAttrs[pos])) pos++
    if (pos === nameStart) {
      pos++
      continue
    }
    const name = rawAttrs.slice(nameStart, pos).toLowerCase()
    while (pos < len && /\s/.test(rawAttrs[pos])) pos++
    let value = ''
    if (rawAttrs[pos] === '=') {
      pos++
      while (pos < len && /\s/.test(rawAttrs[pos])) pos++
      const q = rawAttrs[pos]
      if (q === '"' || q === "'") {
        pos++
        const vStart = pos
        while (pos < len && rawAttrs[pos] !== q) pos++
        value = rawAttrs.slice(vStart, pos)
        if (rawAttrs[pos] === q) pos++
      } else {
        const vStart = pos
        while (pos < len && !/\s/.test(rawAttrs[pos])) pos++
        value = rawAttrs.slice(vStart, pos)
      }
    }
    if (!(name in attrs)) {
      attrs[name] = value
    }
  }
  return attrs
}

function unquoteLabel(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function parseMermaidEndpointToken(token: string): StaticDiagramNode | null {
  let clean = token.trim()
  if (!clean) return null
  // Loại bỏ nhãn cạnh kiểu `|text|` ở đầu token nếu còn sót sau split.
  clean = clean.replace(/^\|[^|]*\|\s*/, '').trim()
  const match =
    /^([A-Za-z0-9_.:-]+)\s*(?:\[\[([^\]]*)\]\]|\[\(([^)]*)\)\]|\(\(([^)]*)\)\)|\(\[([^\]]*)\]\)|\[([^\]]*)\]|\(([^)]*)\)|\{([^}]*)\})?$/.exec(
      clean
    )
  if (!match) return null
  const id = match[1]
  if (RESERVED_KEYWORDS.has(id) || !SAFE_NODE_ID_RE.test(id)) return null
  const rawLabel =
    match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? match[7] ?? match[8] ?? ''
  const label = rawLabel ? unquoteLabel(rawLabel) : id
  return { id, label: label || id }
}

function parseStaticMermaid(content: string): {
  nodes: StaticDiagramNode[]
  edges: StaticDiagramEdge[]
  truncated: boolean
} {
  const nodesMap = new Map<string, StaticDiagramNode>()
  const edges: StaticDiagramEdge[] = []
  let truncated = false

  const registerNode = (node: StaticDiagramNode | null): void => {
    if (!node) return
    if (nodesMap.size >= DIAGRAM_LIMITS.maxNodes && !nodesMap.has(node.id)) {
      truncated = true
      return
    }
    const existing = nodesMap.get(node.id)
    if (!existing) {
      nodesMap.set(node.id, node)
    } else if (existing.label === existing.id && node.label !== node.id) {
      nodesMap.set(node.id, { id: node.id, label: node.label })
    }
  }

  let headerSeen = false
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('%%')) continue
    if (!headerSeen && MERMAID_HEADER_RE.test(trimmed)) {
      headerSeen = true
      continue
    }
    if (/^(?:subgraph|end|classDef|class|style|linkStyle|click|direction|accTitle|accDescr)\b/i.test(trimmed)) {
      continue
    }
    const seqMatch = /^([A-Za-z0-9_.:-]+)\s*(?:->>|-->>|-->|-\.->)\s*([A-Za-z0-9_.:-]+)\s*:\s*(.*)$/.exec(trimmed)
    if (seqMatch) {
      const fromNode = { id: seqMatch[1], label: seqMatch[1] }
      const toNode = { id: seqMatch[2], label: seqMatch[2] }
      registerNode(fromNode)
      registerNode(toNode)
      if (edges.length < DIAGRAM_LIMITS.maxEdges) {
        edges.push({ from: fromNode.id, to: toNode.id, label: seqMatch[3].trim() || null })
      } else {
        truncated = true
      }
      continue
    }

    const edgeSplitRe =
      /\s*(?:--+\s*[^-\n>][^-\n>]*\s*--+>|<-->|<<-->>|-->\|[^|]*\||-->|-\.->\|[^|]*\||-\.->|==>\|[^|]*\||==>|---|--x|--o|\.\.>)\s*/g
    const parts = trimmed.split(edgeSplitRe)
    if (parts.length >= 2) {
      const parsedParts = parts.map((p) => parseMermaidEndpointToken(p))
      for (const n of parsedParts) registerNode(n)
      for (let i = 0; i + 1 < parsedParts.length; i++) {
        const left = parsedParts[i]
        const right = parsedParts[i + 1]
        if (!left || !right) continue
        if (edges.length < DIAGRAM_LIMITS.maxEdges) {
          edges.push({ from: left.id, to: right.id })
        } else {
          truncated = true
        }
      }
      continue
    }

    const single = parseMermaidEndpointToken(trimmed)
    registerNode(single)
  }

  return { nodes: [...nodesMap.values()], edges, truncated }
}

function parseStaticDrawio(content: string): {
  nodes: StaticDiagramNode[]
  edges: StaticDiagramEdge[]
  truncated: boolean
} {
  const nodesMap = new Map<string, StaticDiagramNode>()
  const edges: StaticDiagramEdge[] = []
  let truncated = false

  const tagRe = /<(\/?)(object|UserObject|mxCell)\b([^>]*)>/gi
  let activeWrapper: Record<string, string> | null = null
  for (const match of content.matchAll(tagRe)) {
    const isClose = match[1] === '/'
    const tag = match[2].toLowerCase()
    const rawAttrs = match[3] ?? ''
    if (tag === 'object' || tag === 'userobject') {
      if (isClose) {
        activeWrapper = null
      } else {
        activeWrapper = parseTagAttributes(rawAttrs)
        if (rawAttrs.trim().endsWith('/')) activeWrapper = null
      }
      continue
    }
    if (isClose) continue
    const cell = parseTagAttributes(rawAttrs)
    const id = (cell['data-node-id'] || activeWrapper?.['data-node-id'] || cell.id || activeWrapper?.id || '').trim()
    const rawLabel =
      cell.value || activeWrapper?.label || activeWrapper?.value || cell.label || id
    const label = decodeBasicEntities(rawLabel).replace(/<[^>]*>/g, '').trim() || id

    if (cell.vertex === '1' && id) {
      if (nodesMap.size >= DIAGRAM_LIMITS.maxNodes) {
        truncated = true
      } else if (!nodesMap.has(id)) {
        nodesMap.set(id, { id, label })
      }
    } else if (cell.edge === '1' && cell.source && cell.target) {
      if (edges.length >= DIAGRAM_LIMITS.maxEdges) {
        truncated = true
      } else {
        edges.push({
          from: cell.source.trim(),
          to: cell.target.trim(),
          ...(label && label !== id ? { label } : {})
        })
      }
    }
  }

  return { nodes: [...nodesMap.values()], edges, truncated }
}

function measureJsonDepth(value: unknown, maxDepth: number, depth = 0): boolean {
  if (depth > maxDepth) return false
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!measureJsonDepth(item, maxDepth, depth + 1)) return false
    }
    return true
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (!measureJsonDepth(v, maxDepth, depth + 1)) return false
    }
  }
  return true
}

function parseStaticExcalidraw(content: string): {
  nodes: StaticDiagramNode[]
  edges: StaticDiagramEdge[]
  securityViolations: string[]
  truncated: boolean
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return { nodes: [], edges: [], securityViolations: [], truncated: false }
  }
  if (!measureJsonDepth(parsed, 64) || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { nodes: [], edges: [], securityViolations: ['invalid_excalidraw_json'], truncated: false }
  }
  const elements = (parsed as Record<string, unknown>).elements
  if (!Array.isArray(elements)) {
    return { nodes: [], edges: [], securityViolations: [], truncated: false }
  }

  const boundTextByContainer = new Map<string, string>()
  const elementToNodeId = new Map<string, string>()
  const nodesMap = new Map<string, StaticDiagramNode>()
  const edges: StaticDiagramEdge[] = []
  const securityViolations: string[] = []
  let truncated = false

  for (const rawEl of elements) {
    if (!rawEl || typeof rawEl !== 'object' || Array.isArray(rawEl)) continue
    const el = rawEl as Record<string, unknown>
    if (el.isDeleted === true) continue
    if (el.type === 'text' && typeof el.containerId === 'string' && typeof el.text === 'string') {
      boundTextByContainer.set(el.containerId, el.text.trim())
    }
  }

  for (const rawEl of elements) {
    if (!rawEl || typeof rawEl !== 'object' || Array.isArray(rawEl)) continue
    const el = rawEl as Record<string, unknown>
    if (el.isDeleted === true) continue
    const elId = typeof el.id === 'string' ? el.id.trim() : ''
    const type = typeof el.type === 'string' ? el.type : ''
    const customData =
      el.customData && typeof el.customData === 'object' && !Array.isArray(el.customData)
        ? (el.customData as Record<string, unknown>)
        : null
    const explicitNodeId = typeof customData?.node_id === 'string' ? customData.node_id.trim() : ''
    const textVal = typeof el.text === 'string' ? el.text : typeof el.label === 'string' ? el.label : ''
    if (textVal) {
      for (const v of scanLightDomSecurity(textVal)) {
        if (!securityViolations.includes(v)) securityViolations.push(v)
      }
    }

    if (type !== 'arrow' && type !== 'line' && type !== 'freedraw') {
      if (type === 'text' && typeof el.containerId === 'string' && el.containerId) continue
      const nodeId = explicitNodeId || elId
      if (!nodeId) continue
      if (elId) elementToNodeId.set(elId, nodeId)
      const label = (boundTextByContainer.get(elId) || textVal || nodeId).trim()
      if (nodesMap.size >= DIAGRAM_LIMITS.maxNodes) {
        truncated = true
      } else if (!nodesMap.has(nodeId)) {
        nodesMap.set(nodeId, { id: nodeId, label })
      }
    }
  }

  for (const rawEl of elements) {
    if (!rawEl || typeof rawEl !== 'object' || Array.isArray(rawEl)) continue
    const el = rawEl as Record<string, unknown>
    if (el.isDeleted === true) continue
    const type = typeof el.type === 'string' ? el.type : ''
    if (type !== 'arrow' && type !== 'line') continue
    const startBinding =
      el.startBinding && typeof el.startBinding === 'object' && !Array.isArray(el.startBinding)
        ? (el.startBinding as Record<string, unknown>)
        : null
    const endBinding =
      el.endBinding && typeof el.endBinding === 'object' && !Array.isArray(el.endBinding)
        ? (el.endBinding as Record<string, unknown>)
        : null
    const fromElId = typeof startBinding?.elementId === 'string' ? startBinding.elementId.trim() : ''
    const toElId = typeof endBinding?.elementId === 'string' ? endBinding.elementId.trim() : ''
    if (!fromElId || !toElId) continue
    const from = elementToNodeId.get(fromElId) ?? fromElId
    const to = elementToNodeId.get(toElId) ?? toElId
    if (edges.length >= DIAGRAM_LIMITS.maxEdges) {
      truncated = true
    } else {
      edges.push({ from, to })
    }
  }

  return { nodes: [...nodesMap.values()], edges, securityViolations, truncated }
}

function parseStaticSvg(content: string): {
  nodes: StaticDiagramNode[]
  edges: StaticDiagramEdge[]
  truncated: boolean
} {
  const nodesMap = new Map<string, StaticDiagramNode>()
  const edges: StaticDiagramEdge[] = []
  let truncated = false
  let anonCounter = 0

  const groupRe = /<g\b([^>]*)>([\s\S]*?)<\/g>/gi
  for (const match of content.matchAll(groupRe)) {
    const attrs = parseTagAttributes(match[1] ?? '')
    const inner = match[2] ?? ''
    const from = attrs['data-from'] || attrs['data-source'] || attrs['data-edge-from']
    const to = attrs['data-to'] || attrs['data-target'] || attrs['data-edge-to']
    if (from && to) {
      if (edges.length < DIAGRAM_LIMITS.maxEdges) edges.push({ from: from.trim(), to: to.trim() })
      else truncated = true
      continue
    }
    const id = (attrs['data-node-id'] || attrs['data-id'] || attrs.id || '').trim()
    const textMatch = /<text\b[^>]*>([\s\S]*?)<\/text>/i.exec(inner)
    const textVal = textMatch ? decodeBasicEntities(textMatch[1].replace(/<[^>]*>/g, '')).trim() : ''
    const label = textVal || attrs['data-label'] || attrs['aria-label'] || id
    if (!id && !textVal) continue
    const finalId = id || `__svg_node_${++anonCounter}`
    if (nodesMap.size >= DIAGRAM_LIMITS.maxNodes) {
      truncated = true
    } else if (!nodesMap.has(finalId)) {
      nodesMap.set(finalId, { id: finalId, label: label || finalId })
    }
  }

  // Bắt các phần tử cạnh và nút độc lập ngoài `<g>`
  const contentWithoutGroups = content.replace(groupRe, '')
  for (const match of contentWithoutGroups.matchAll(/<(?:path|line|rect|circle|ellipse|polygon|text)\b([^>]*)(?:\/>|>([\s\S]*?)<\/(?:path|line|rect|circle|ellipse|polygon|text)>)/gi)) {
    const attrs = parseTagAttributes(match[1] ?? '')
    const innerText = match[2] ? decodeBasicEntities(match[2].replace(/<[^>]*>/g, '')).trim() : ''
    const from = attrs['data-from'] || attrs['data-source'] || attrs['data-edge-from']
    const to = attrs['data-to'] || attrs['data-target'] || attrs['data-edge-to']
    if (from && to) {
      if (edges.length < DIAGRAM_LIMITS.maxEdges) edges.push({ from: from.trim(), to: to.trim() })
      else truncated = true
      continue
    }
    const idAttr = (attrs['data-node-id'] || attrs['data-id'] || attrs.id || '').trim()
    const edgeTitleMatch = /^([A-Za-z0-9_.:-]+)\s*->\s*([A-Za-z0-9_.:-]+)$/.exec(idAttr.replace(/^edge:/, ''))
    if (edgeTitleMatch) {
      if (edges.length < DIAGRAM_LIMITS.maxEdges) {
        edges.push({ from: edgeTitleMatch[1], to: edgeTitleMatch[2] })
      } else {
        truncated = true
      }
      continue
    }
    const label = innerText || attrs['data-label'] || attrs['aria-label'] || idAttr
    if (!idAttr && !innerText) continue
    const finalId = idAttr || `__svg_node_${++anonCounter}`
    if (nodesMap.size >= DIAGRAM_LIMITS.maxNodes) {
      truncated = true
    } else if (!nodesMap.has(finalId)) {
      nodesMap.set(finalId, { id: finalId, label: label || finalId })
    }
  }

  return { nodes: [...nodesMap.values()], edges, truncated }
}

/**
 * Đọc tĩnh 4 định dạng (`mermaid`, `drawio`, `excalidraw`, `svg`) trong giới hạn kích thước và kiểm bảo mật
 * Light-DOM + thuộc tính trùng tên trước khi đối sánh.
 */
export function parseStaticDiagram(format: DiagramInputFormat, content: string): StaticDiagramParseResult {
  if (typeof content !== 'string' || !content.trim()) {
    return { nodes: [], edges: [], securityViolations: [], duplicateAttributes: [], truncated: false }
  }
  if (
    content.length > DIAGRAM_LIMITS.maxSourceLength ||
    Buffer.byteLength(content, 'utf8') > DIAGRAM_LIMITS.maxInputBytes
  ) {
    return {
      nodes: [],
      edges: [],
      securityViolations: ['size_limit_exceeded'],
      duplicateAttributes: [],
      truncated: true
    }
  }

  const allowStandardXmlns = format === 'svg' || format === 'drawio'
  const securityViolations = scanLightDomSecurity(content, { allowStandardXmlns })
  const duplicateAttributes = format === 'excalidraw' ? [] : findDuplicateAttributes(content)
  if (securityViolations.length > 0 || duplicateAttributes.length > 0) {
    return { nodes: [], edges: [], securityViolations, duplicateAttributes, truncated: false }
  }

  if (format === 'mermaid') return { ...parseStaticMermaid(content), securityViolations: [], duplicateAttributes: [] }
  if (format === 'drawio') return { ...parseStaticDrawio(content), securityViolations: [], duplicateAttributes: [] }
  if (format === 'excalidraw') {
    const res = parseStaticExcalidraw(content)
    return { ...res, duplicateAttributes: [] }
  }
  return { ...parseStaticSvg(content), securityViolations: [], duplicateAttributes: [] }
}

/**
 * Đối sánh hai chiều giữa sơ đồ nhập (`mermaid` | `drawio` | `excalidraw` | `svg`) và đồ thị nguồn:
 * - Chặn Light-DOM / thuộc tính trùng tên / script / URL ngoài trước khi phân tích.
 * - Ghép nút theo ID có chứng cứ hoặc `manualBindings`; nhãn trùng (>=2 ứng viên) giữ ở `ambiguous_node`, không tự nối theo text.
 * - Gom cặp thiếu + dư ngược chiều thành MỘT mục `reversed` (không đếm hai lần) kèm bằng chứng hai phía.
 * - Không bao giờ thêm cạnh vào đồ thị khi đọc hình.
 */
export function compareDiagramWithGraph(input: CompareDiagramInput): DiagramDiffResult {
  const revision = input.revision ?? null
  const parsed = parseStaticDiagram(input.format, input.content)
  const combinedViolations = [
    ...parsed.securityViolations,
    ...parsed.duplicateAttributes.map((attr) => `duplicate_attribute:${attr}`)
  ]
  if (combinedViolations.length > 0) {
    return {
      format: input.format,
      revision,
      summary: { match: 0, reversed: 0, missing: 0, extra: 0, ambiguous: 0 },
      items: [],
      security_blocked: true,
      security_violations: combinedViolations
    }
  }

  const graphNodeById = new Map<string, GraphDiffNodeRef>()
  const graphNodesByLabel = new Map<string, GraphDiffNodeRef[]>()
  for (const node of input.graphNodes) {
    graphNodeById.set(node.id, node)
    const key = node.label.trim().toLowerCase()
    const list = graphNodesByLabel.get(key)
    if (list) list.push(node)
    else graphNodesByLabel.set(key, [node])
  }

  const resolvedDiagramNodeIds = new Map<string, string | null>()
  const items: DiagramDiffItem[] = []
  let ambiguousCount = 0

  for (const dNode of parsed.nodes) {
    if (graphNodeById.has(dNode.id)) {
      resolvedDiagramNodeIds.set(dNode.id, dNode.id)
      continue
    }
    const manualId = input.manualBindings?.[dNode.id] ?? input.manualBindings?.[dNode.label]
    if (manualId && graphNodeById.has(manualId)) {
      resolvedDiagramNodeIds.set(dNode.id, manualId)
      continue
    }
    const labelMatches = graphNodesByLabel.get(dNode.label.trim().toLowerCase()) ?? []
    if (labelMatches.length >= 2) {
      resolvedDiagramNodeIds.set(dNode.id, null)
      ambiguousCount++
      items.push({
        status: 'ambiguous_node',
        diagram_source: dNode.id,
        label: dNode.label,
        candidate_node_ids: labelMatches.map((m) => m.id),
        note: `Nhãn "${dNode.label}" trùng với ${labelMatches.length} nút trong đồ thị; cần gắn neo thủ công.`
      })
    } else if (labelMatches.length === 1) {
      resolvedDiagramNodeIds.set(dNode.id, labelMatches[0].id)
    } else {
      resolvedDiagramNodeIds.set(dNode.id, null)
    }
  }

  const graphEdgeMap = new Map<string, GraphDiffEdgeRef>()
  for (const edge of input.graphEdges) {
    const key = `${edge.from}\0${edge.to}`
    if (!graphEdgeMap.has(key)) graphEdgeMap.set(key, edge)
  }

  const diagramEdgeMap = new Map<string, { from: string; to: string; dFrom: string; dTo: string }>()
  for (const dEdge of parsed.edges) {
    const gFrom = resolvedDiagramNodeIds.get(dEdge.from) ?? (graphNodeById.has(dEdge.from) ? dEdge.from : null)
    const gTo = resolvedDiagramNodeIds.get(dEdge.to) ?? (graphNodeById.has(dEdge.to) ? dEdge.to : null)
    if (!gFrom || !gTo) {
      items.push({
        status: 'extra_in_diagram',
        diagram_source: dEdge.from,
        diagram_target: dEdge.to,
        note: 'Cạnh trên sơ đồ có đầu cuối chưa gắn được nút đồ thị hợp lệ.'
      })
      continue
    }
    const key = `${gFrom}\0${gTo}`
    if (!diagramEdgeMap.has(key)) {
      diagramEdgeMap.set(key, { from: gFrom, to: gTo, dFrom: dEdge.from, dTo: dEdge.to })
    }
  }

  const matchedKeys = new Set<string>()
  const missingEdges: GraphDiffEdgeRef[] = []
  let matchCount = 0

  for (const [key, gEdge] of graphEdgeMap) {
    if (diagramEdgeMap.has(key)) {
      matchedKeys.add(key)
      matchCount++
      items.push({
        status: 'matched',
        diagram_source: diagramEdgeMap.get(key)?.dFrom ?? gEdge.from,
        diagram_target: diagramEdgeMap.get(key)?.dTo ?? gEdge.to,
        graph_source_id: gEdge.from,
        graph_target_id: gEdge.to,
        evidence_file: gEdge.file ?? null,
        evidence_line: gEdge.line ?? null
      })
    } else {
      missingEdges.push(gEdge)
    }
  }

  const extraEdgeMap = new Map<string, { from: string; to: string; dFrom: string; dTo: string }>()
  for (const [key, dEdge] of diagramEdgeMap) {
    if (!matchedKeys.has(key)) extraEdgeMap.set(key, dEdge)
  }

  let reversedCount = 0
  let missingCount = 0
  for (const mEdge of missingEdges) {
    const revKey = `${mEdge.to}\0${mEdge.from}`
    const revDiagram = extraEdgeMap.get(revKey)
    if (revDiagram) {
      extraEdgeMap.delete(revKey)
      reversedCount++
      items.push({
        status: 'reversed',
        diagram_source: revDiagram.dFrom,
        diagram_target: revDiagram.dTo,
        graph_source_id: mEdge.from,
        graph_target_id: mEdge.to,
        evidence_file: mEdge.file ?? null,
        evidence_line: mEdge.line ?? null,
        note: `Cạnh đảo hướng: sơ đồ vẽ ${revDiagram.dFrom} → ${revDiagram.dTo}, mã nguồn là ${mEdge.from} → ${mEdge.to}.`
      })
    } else {
      missingCount++
      items.push({
        status: 'missing_in_diagram',
        graph_source_id: mEdge.from,
        graph_target_id: mEdge.to,
        evidence_file: mEdge.file ?? null,
        evidence_line: mEdge.line ?? null
      })
    }
  }

  const extraCount = extraEdgeMap.size + items.filter((it) => it.status === 'extra_in_diagram').length
  for (const extra of extraEdgeMap.values()) {
    items.push({
      status: 'extra_in_diagram',
      diagram_source: extra.dFrom,
      diagram_target: extra.dTo,
      graph_source_id: extra.from,
      graph_target_id: extra.to
    })
  }

  return {
    format: input.format,
    revision,
    summary: {
      match: matchCount,
      reversed: reversedCount,
      missing: missingCount,
      extra: extraCount,
      ambiguous: ambiguousCount
    },
    items
  }
}
