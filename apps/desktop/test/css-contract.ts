// Hợp đồng CSS cho desktop (task TEST-02D): bóc cú pháp thành mô hình cấu trúc thay vì
// regex khoá nguyên văn. Chịu được kiểu trích dẫn, khoảng trắng, thứ tự rule và thụt lề —
// guard CSS vì thế không "dễ vỡ" khi đổi format mà ý nghĩa hành vi vẫn giữ nguyên.
// Chỉ dùng `node:*` và chuỗi thuần, chạy cả trong môi trường `test` lẫn `src/renderer`.

/** Một khai báo `property: value` đã gọn khoảng trắng; `property` đã hạ chữ hoa. */
export interface Declaration {
  property: string
  value: string
}

/** Một luật `selector { … }` (selector gọn khoảng trắng). */
export interface Rule {
  selector: string
  declarations: Declaration[]
}

/** Một khối at-rule `@media`, `@keyframes`, `@container`, … */
export interface AtRule {
  /** Từ khoá sau `@`, đã hạ chữ hoa: `media`, `keyframes`, `container`, … */
  atKeyword: string
  /** Phần còn lại của prelude sau từ khoá, đã gọn khoảng trắng. */
  prelude: string
  rules: Rule[]
  atRules: AtRule[]
}

/** Kết quả bóc một đoạn CSS gồm các luật và at-rule ở một mức. */
export interface CssDoc {
  rules: Rule[]
  atRules: AtRule[]
}

export function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

interface Block {
  prelude: string
  body: string
}

/**
 * Bóc các khối `prelude { body }` ở cùng một mức, bỏ qua chuỗi ký tự và khối lồng.
 * Điều này cho phép đọc luật bên trong `@media` một cách cấu trúc, không phụ thuộc
 * khoảng trắng hay thứ tự xuất hiện.
 */
function scanBlocks(src: string): Block[] {
  const blocks: Block[] = []
  let depth = 0
  let quote: string | null = null
  let preludeStart = 0
  let open = -1
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '{') {
      if (depth === 0) open = i
      depth += 1
      continue
    }
    if (ch === '}') {
      if (depth === 0) continue
      depth -= 1
      if (depth === 0 && open >= 0) {
        blocks.push({ prelude: src.slice(preludeStart, open), body: src.slice(open + 1, i) })
        open = -1
        preludeStart = i + 1
      }
    }
  }
  return blocks
}

/** Tách chuỗi theo ký tự `sep`, bỏ qua các ký tự bên trong chuỗi/nháy và ngoặc tròn/vuông. */
function splitOn(text: string, sep: string): string[] {
  const parts: string[] = []
  let start = 0
  let paren = 0
  let bracket = 0
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '(') paren += 1
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === sep && paren === 0 && bracket === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

/** Tìm dấu `:` đầu tiên ngoài chuỗi/nháy và ngoài ngoặc — ngăn cách property với value. */
function findColon(text: string): number {
  let paren = 0
  let bracket = 0
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '(') paren += 1
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === ':' && paren === 0 && bracket === 0) return i
  }
  return -1
}

function parseDeclarations(body: string): Declaration[] {
  const out: Declaration[] = []
  for (const chunk of splitOn(body, ';')) {
    const colon = findColon(chunk)
    if (colon < 0) continue
    const property = normalizeWhitespace(chunk.slice(0, colon)).toLowerCase()
    if (!property) continue
    const value = normalizeWhitespace(chunk.slice(colon + 1))
    out.push({ property, value })
  }
  return out
}

function parseRule(block: Block): Rule {
  return { selector: normalizeWhitespace(block.prelude), declarations: parseDeclarations(block.body) }
}

function parseAtRule(block: Block): AtRule {
  const prelude = normalizeWhitespace(block.prelude)
  const match = /^@([-\w]+)\s*(.*)$/.exec(prelude)
  const atKeyword = (match?.[1] ?? '').toLowerCase()
  const rest = match?.[2] ?? ''
  const children = parseBlocks(block.body)
  return { atKeyword, prelude: rest, rules: children.rules, atRules: children.atRules }
}

function parseBlocks(src: string): CssDoc {
  const rules: Rule[] = []
  const atRules: AtRule[] = []
  for (const block of scanBlocks(src)) {
    const prelude = block.prelude.trimStart()
    if (prelude.startsWith('@')) atRules.push(parseAtRule(block))
    else rules.push(parseRule(block))
  }
  return { rules, atRules }
}

/** Bóc CSS thành mô hình cấu trúc (đã bỏ comment). */
export function parseCss(css: string): CssDoc {
  return parseBlocks(stripComments(css))
}

/** Giá trị khai báo (bản cuối thắng, đúng cascade trong cùng một luật). */
export function valueOf(rule: Rule | undefined, property: string): string | undefined {
  if (!rule) return undefined
  const key = property.toLowerCase()
  let value: string | undefined
  for (const declaration of rule.declarations) {
    if (declaration.property === key) value = declaration.value
  }
  return value
}

/** Mọi luật kể cả luật nằm trong các at-rule lồng nhau (duyệt sâu). */
export function collectRules(doc: CssDoc): Rule[] {
  const out: Rule[] = []
  const walk = (rules: Rule[], atRules: AtRule[]): void => {
    for (const rule of rules) out.push(rule)
    for (const at of atRules) walk(at.rules, at.atRules)
  }
  walk(doc.rules, doc.atRules)
  return out
}

/** At-rule đầu tiên (duyệt sâu) khớp từ khoá và prelude. */
export function findAtRule(doc: CssDoc, atKeyword: string, preludePattern: RegExp): AtRule | undefined {
  for (const at of doc.atRules) {
    if (at.atKeyword === atKeyword && preludePattern.test(at.prelude)) return at
    const nested = findAtRule({ rules: [], atRules: at.atRules }, atKeyword, preludePattern)
    if (nested) return nested
  }
  return undefined
}

/** Tách selector nhóm comma thành các selector con, bỏ qua dấu phẩy trong `:is()`, `[…]`, chuỗi. */
export function splitSelectorList(selector: string): string[] {
  const parts: string[] = []
  let paren = 0
  let bracket = 0
  let start = 0
  let quote: string | null = null
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '(') paren += 1
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === ',' && paren === 0 && bracket === 0) {
      parts.push(selector.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(selector.slice(start).trim())
  return parts.filter(Boolean)
}
