import { createHash } from 'node:crypto'

export const DIAGRAM_LIMITS = Object.freeze({
  maxEdges: 500,
  maxSourceLength: 50_000,
  maxNodes: 500,
  maxCachedCoordinate: 100_000
})

export const SAFE_NODE_ID_RE = /^[A-Za-z0-9_.:/-]{1,256}$/

const FORBIDDEN_DIAGRAM_RE =
  /(?:<\s*\/?\s*(?:script|iframe)\b|\bon[a-z0-9_-]+\s*=|(?:javascript|vbscript)\s*:|data\s*:\s*text\/html|https?:\/\/)/i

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

export interface DiagramValidateInput {
  source: string
  allowedNodeIds?: readonly string[]
  allowedLocations?: Readonly<Record<string, string>>
}

export interface DiagramValidateResult {
  valid: boolean
  shortMessage: string | null
  line: number | null
  column: number | null
  allowedLocation: string | null
  edgeCount: number
  nodeIds: string[]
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
 * Helper `@diagram.validate`: kiểm tra cú pháp, giới hạn (`maxEdges`, `maxSourceLength`),
 * chống XSS/URL ngoài và ánh xạ click theo allowlist `node_id`.
 * Chỉ trả lỗi 1 dòng + vị trí cho phép, không bao giờ trả HTML thô.
 */
export function validateDiagramForAgent(input: DiagramValidateInput): DiagramValidateResult {
  const source = typeof input?.source === 'string' ? input.source : ''
  const allowedSet = input?.allowedNodeIds ? new Set(input.allowedNodeIds) : null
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
      nodeIds: []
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
      nodeIds: []
    }
  }

  const lines = source.split(/\r?\n/)
  let headerSeen = false
  let edgeCount = 0
  const nodeIds = extractMermaidNodeIds(source)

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
    nodeIds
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
