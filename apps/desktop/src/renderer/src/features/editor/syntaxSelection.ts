import type { LspDocumentSymbol, LspPosition, LspRange } from '@nexgraph/contracts/api'
import type {
  CstInjectionRegion,
  CstNodeInfo,
  CstPosition,
  CstRange,
  CstScopeBinding,
  CstSelectionResult,
  CstSyntaxErrorNode
} from '@nexgraph/contracts/m3-analysis'

/** Mọi toạ độ trong module này là LSP: dòng và cột đều tính từ 0. */
const compare = (a: LspPosition, b: LspPosition) => a.line - b.line || a.character - b.character

export type OutlineSource = 'lsp' | 'cst' | 'summary'

export type OutlineSnapshot = {
  revision: string
  source: OutlineSource
  symbols: LspDocumentSymbol[]
  supported: boolean
  partial?: boolean
  errorLines?: number[]
  unsupportedLanguage?: string | null
}

/** Mã revision nhanh, tất định cho văn bản đang mở trong renderer (khớp giữa LSP và CST fallback). */
export function computeTextRevision(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  return `${text.length}:${h1.toString(16)}-${h2.toString(16)}`
}

/** Chuẩn hoá một khoảng LSP: không âm và luôn giữ `start <= end`. */
export function normalizeSymbolRange(range: LspRange): LspRange {
  const sLine = Math.max(0, Math.trunc(range.start.line))
  const sChar = Math.max(0, Math.trunc(range.start.character))
  const eLine = Math.max(0, Math.trunc(range.end.line))
  const eChar = Math.max(0, Math.trunc(range.end.character))
  const start: LspPosition = { line: sLine, character: sChar }
  const end: LspPosition = { line: eLine, character: eChar }
  return compare(start, end) <= 0 ? { start, end } : { start: end, end: start }
}

/** Chuẩn hoá toàn bộ cây symbol trước khi tìm kiếm, chọn mở rộng, breadcrumb hoặc folding. */
export function normalizeDocumentSymbols(symbols: readonly LspDocumentSymbol[]): LspDocumentSymbol[] {
  return symbols.map((sym) => ({
    ...sym,
    range: normalizeSymbolRange(sym.range),
    selectionRange: normalizeSymbolRange(sym.selectionRange ?? sym.range),
    children: sym.children?.length ? normalizeDocumentSymbols(sym.children) : []
  }))
}

/** Biên cuối cũng tính là nằm trong: Monaco đặt con trỏ ở cuối sau setSelection. */
export function positionInRange(range: LspRange, position: LspPosition): boolean {
  const norm = normalizeSymbolRange(range)
  return compare(position, norm.start) >= 0 && compare(position, norm.end) <= 0
}

const narrower = (a: LspRange, b: LspRange) => compare(a.start, b.start) > 0 ||
  (compare(a.start, b.start) === 0 && compare(a.end, b.end) < 0)

/** Node nhỏ nhất chứa con trỏ; không có symbol hoặc con trỏ ở ngoài cây thì trả null. */
export function smallestSymbolAt(symbols: readonly LspDocumentSymbol[], position: LspPosition): LspDocumentSymbol | null {
  let found: LspDocumentSymbol | null = null
  const visit = (list: readonly LspDocumentSymbol[]) => {
    for (const symbol of list) {
      const range = normalizeSymbolRange(symbol.range)
      if (positionInRange(range, position)) {
        if (!found || narrower(range, normalizeSymbolRange(found.range))) found = symbol
        visit(symbol.children ?? [])
      }
    }
  }
  visit(symbols)
  return found
}

/** Node bao ngoài gần nhất, vẫn chứa con trỏ; trả null khi đã ở gốc. */
export function largerSymbolAt(symbols: readonly LspDocumentSymbol[], current: LspDocumentSymbol, position: LspPosition): LspDocumentSymbol | null {
  let found: LspDocumentSymbol | null = null
  const currentRange = normalizeSymbolRange(current.range)
  const visit = (list: readonly LspDocumentSymbol[]) => {
    for (const symbol of list) {
      const range = normalizeSymbolRange(symbol.range)
      if (positionInRange(range, position) && narrower(currentRange, range) && (!found || narrower(range, normalizeSymbolRange(found.range)))) {
        found = symbol
      }
      visit(symbol.children ?? [])
    }
  }
  visit(symbols)
  return found
}

/** Đường dẫn từ ký hiệu ngoài cùng tới ký hiệu nhỏ nhất chứa con trỏ (dùng cho breadcrumb / folding / sticky scope). */
export function enclosingTrailAt(symbols: readonly LspDocumentSymbol[], position: LspPosition): LspDocumentSymbol[] {
  const leaf = smallestSymbolAt(symbols, position)
  if (!leaf) return []
  const trail: LspDocumentSymbol[] = [leaf]
  let parent = largerSymbolAt(symbols, leaf, position)
  while (parent) {
    trail.unshift(parent)
    parent = largerSymbolAt(symbols, parent, position)
  }
  return trail
}

/** Node trước đó trong history stack (lần thu hẹp gần nhất). */
export function previousFromHistory<T>(history: readonly T[]): T | null {
  return history.at(-1) ?? null
}

/** Anh/em cùng cha theo thứ tự nguồn; trả null khi không còn hướng đó. */
export function siblingSymbol(symbols: readonly LspDocumentSymbol[], current: LspDocumentSymbol, direction: 1 | -1): LspDocumentSymbol | null {
  let siblings: readonly LspDocumentSymbol[] = []
  let found = false
  const visit = (list: readonly LspDocumentSymbol[]) => {
    if (found) return
    if (list.some((symbol) => symbol === current)) { siblings = list; found = true; return }
    for (const symbol of list) visit(symbol.children ?? [])
  }
  visit(symbols)
  if (siblings.length === 0) return null
  const ordered = [...siblings].sort((a, b) => compare(a.range.start, b.range.start))
  return ordered[ordered.indexOf(current) + direction] ?? null
}

/** Luật UX (Zed 961ac220b8): chỉ đánh dấu đã áp độ sâu mở mặc định sau khi dữ liệu outline không rỗng đã tải thật. */
export function shouldApplyDefaultExpand(symbols: readonly LspDocumentSymbol[], alreadyApplied: boolean): boolean {
  return !alreadyApplied && symbols.length > 0
}

/**
 * Ưu tiên provider khớp đúng `expectedRevision`:
 * - Nếu LSP khớp revision (và có symbol hoặc file không có CST fallback) → dùng LSP.
 * - Ngược lại rơi về CST khớp revision (khi tắt LSP hoặc LSP lệch revision / lỗi).
 */
export function pickRevisionMatchedOutline(
  expectedRevision: string,
  candidates: readonly OutlineSnapshot[]
): OutlineSnapshot | null {
  const matched = candidates.filter((item) => item.revision === expectedRevision)
  if (matched.length === 0) return null
  const lsp = matched.find((item) => item.source === 'lsp' && item.symbols.length > 0)
  if (lsp) return lsp
  const cst = matched.find((item) => item.source === 'cst')
  if (cst) return cst
  return matched[0] ?? null
}

// --- Fallback CST/Structural Outline khi tắt LSP hoặc tệp có lỗi cục bộ ----

const LSP_KIND = {
  module: 2,
  class: 5,
  method: 6,
  field: 8,
  enum: 10,
  interface: 11,
  function: 12,
  variable: 13,
  constant: 14,
  struct: 23,
  type: 26
} as const

type RawScope = {
  name: string
  kind: number
  startLine: number
  startCol: number
  selStartCol: number
  endLine: number
  endCol: number
  indent: number
  children: LspDocumentSymbol[]
}

const mkSym = (
  name: string,
  kind: number,
  startLine: number,
  startCol: number,
  endLine: number,
  endCol: number,
  children: LspDocumentSymbol[] = [],
  selStartCol = startCol
): LspDocumentSymbol => {
  const safeEndLine = Math.max(startLine, endLine)
  const safeEndCol = safeEndLine === startLine ? Math.max(startCol + name.length, endCol) : Math.max(0, endCol)
  const range: LspRange = { start: { line: startLine, character: startCol }, end: { line: safeEndLine, character: safeEndCol } }
  return {
    name,
    kind,
    range,
    selectionRange: { start: { line: startLine, character: selStartCol }, end: { line: startLine, character: selStartCol + name.length } },
    children
  }
}

function fileExt(file: string): string {
  const base = file.split('/').pop() ?? file
  const dot = base.lastIndexOf('.')
  return dot >= 0 ? base.slice(dot).toLowerCase() : ''
}

function findBraceEnd(lines: string[], startIdx: number): { endLine: number; endCol: number; closed: boolean } {
  let depth = 0
  let seenBrace = false
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]
    for (let c = 0; c < line.length; c++) {
      const ch = line[c]
      if (ch === '{') { depth++; seenBrace = true }
      else if (ch === '}') {
        depth--
        if (seenBrace && depth <= 0) return { endLine: i, endCol: c + 1, closed: true }
      }
    }
    if (!seenBrace && i > startIdx) break
  }
  if (!seenBrace) return { endLine: startIdx, endCol: lines[startIdx]?.length ?? 0, closed: true }
  return { endLine: lines.length - 1, endCol: lines[lines.length - 1]?.length ?? 0, closed: false }
}

function buildPythonOutline(lines: string[]): { symbols: LspDocumentSymbol[]; errorLines: number[] } {
  const roots: LspDocumentSymbol[] = []
  const stack: RawScope[] = []
  const errorLines: number[] = []

  const flushToIndent = (indent: number, prevLine: number) => {
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      const popped = stack.pop()
      if (!popped) break
      const endLine = Math.max(popped.startLine, prevLine)
      const sym = mkSym(popped.name, popped.kind, popped.startLine, popped.startCol, endLine, lines[endLine]?.length ?? 0, popped.children, popped.selStartCol)
      if (stack.length > 0) stack[stack.length - 1].children.push(sym)
      else roots.push(sym)
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length

    // Multi-line `from x import (...)`
    const fromMatch = /^from\s+([\w.]+)\s+import\s+(.*)$/.exec(trimmed)
    if (fromMatch) {
      flushToIndent(indent, i - 1)
      let spec = fromMatch[2].trim()
      const startLine = i
      if (spec.startsWith('(') && !spec.includes(')')) {
        while (i + 1 < lines.length) {
          i++
          spec += ` ${lines[i].trim()}`
          if (lines[i].includes(')')) break
        }
      }
      const cleaned = spec.replace(/[()]/g, '')
      for (const part of cleaned.split(',')) {
        const name = part.split('#')[0].trim()
        if (!name) continue
        const sym = mkSym(name, LSP_KIND.module, startLine, indent, i, lines[i]?.length ?? 0)
        if (stack.length > 0) stack[stack.length - 1].children.push(sym)
        else roots.push(sym)
      }
      continue
    }

    const impMatch = /^import\s+(.+)$/.exec(trimmed)
    if (impMatch) {
      flushToIndent(indent, i - 1)
      for (const part of impMatch[1].split(',')) {
        const name = part.split('#')[0].trim()
        if (!name) continue
        const sym = mkSym(name, LSP_KIND.module, i, indent, i, raw.length)
        if (stack.length > 0) stack[stack.length - 1].children.push(sym)
        else roots.push(sym)
      }
      continue
    }

    const defMatch = /^(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/.exec(trimmed)
    if (defMatch) {
      flushToIndent(indent, i - 1)
      if (!trimmed.endsWith(':') && !/:\s*(?:#.*)?$/.test(trimmed) && !trimmed.includes('(')) {
        errorLines.push(i + 1)
      }
      const isClass = defMatch[1] === 'class'
      const inClass = stack.some((s) => s.kind === LSP_KIND.class)
      const col = raw.indexOf(defMatch[2])
      stack.push({
        name: defMatch[2],
        kind: isClass ? LSP_KIND.class : (inClass ? LSP_KIND.method : LSP_KIND.function),
        startLine: i,
        startCol: indent,
        selStartCol: Math.max(indent, col),
        endLine: i,
        endCol: raw.length,
        indent,
        children: []
      })
      continue
    }

    if (/^\s*(?:def|class)\b/.test(raw) && !defMatch) {
      errorLines.push(i + 1)
    }
    if (/^[)\]}]/.test(trimmed) || /=\s*$/.test(trimmed)) {
      errorLines.push(i + 1)
    }
  }

  flushToIndent(-1, Math.max(0, lines.length - 1))
  return { symbols: roots, errorLines }
}

function buildBraceOutline(lines: string[], lang: 'ts' | 'go' | 'rust' | 'cstyle'): { symbols: LspDocumentSymbol[]; errorLines: number[] } {
  const roots: LspDocumentSymbol[] = []
  const errorLines: number[] = []
  let goGroup: 'type' | 'const' | 'var' | null = null
  let inRustStructOrImpl: { sym: LspDocumentSymbol; endLine: number } | null = null
  let inTsClass: { sym: LspDocumentSymbol; endLine: number } | null = null

  const pushSym = (sym: LspDocumentSymbol, lineIdx: number) => {
    if (inTsClass && lineIdx > inTsClass.sym.range.start.line && lineIdx <= inTsClass.endLine) {
      inTsClass.sym.children = [...(inTsClass.sym.children ?? []), sym]
      return
    }
    if (inRustStructOrImpl && lineIdx > inRustStructOrImpl.sym.range.start.line && lineIdx <= inRustStructOrImpl.endLine) {
      inRustStructOrImpl.sym.children = [...(inRustStructOrImpl.sym.children ?? []), sym]
      return
    }
    roots.push(sym)
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue
    if (inTsClass && i > inTsClass.endLine) inTsClass = null
    if (inRustStructOrImpl && i > inRustStructOrImpl.endLine) inRustStructOrImpl = null

    if (/=\s*;/.test(trimmed)) errorLines.push(i + 1)

    if (lang === 'go') {
      if (goGroup && trimmed === ')') { goGroup = null; continue }
      const groupStart = /^(type|const|var)\s*\($/.exec(trimmed)
      if (groupStart) { goGroup = groupStart[1] as 'type' | 'const' | 'var'; continue }
      if (goGroup === 'type' || /^type\s+/.test(trimmed)) {
        const body = goGroup === 'type' ? trimmed : trimmed.replace(/^type\s+/, '')
        const tm = /^([A-Za-z_]\w*)\s+(.+)$/.exec(body)
        if (tm) {
          const isStruct = tm[2].startsWith('struct')
          const isIface = tm[2].startsWith('interface')
          const span = (isStruct || isIface) ? findBraceEnd(lines, i) : { endLine: i, endCol: raw.length, closed: true }
          if (!span.closed) errorLines.push(i + 1)
          const children: LspDocumentSymbol[] = []
          if (isStruct) {
            if (span.endLine === i) {
              const inlineBody = /\{([^}]*)\}/.exec(tm[2])?.[1] ?? ''
              for (const part of inlineBody.split(';').map((s) => s.trim()).filter(Boolean)) {
                const fm = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+\S+/.exec(part)
                if (fm) {
                  for (const fname of fm[1].split(',').map((s) => s.trim()).filter(Boolean)) {
                    children.push(mkSym(fname, LSP_KIND.field, i, Math.max(0, raw.indexOf(fname)), i, raw.length))
                  }
                }
              }
            } else {
              for (let j = i + 1; j < span.endLine; j++) {
                const fline = lines[j].trim()
                const fm = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+\S+/.exec(fline)
                if (fm) {
                  for (const fname of fm[1].split(',').map((s) => s.trim()).filter(Boolean)) {
                    children.push(mkSym(fname, LSP_KIND.field, j, Math.max(0, lines[j].indexOf(fname)), j, lines[j].length))
                  }
                }
              }
            }
          }
          roots.push(mkSym(tm[1], isStruct ? LSP_KIND.struct : isIface ? LSP_KIND.interface : LSP_KIND.type, i, Math.max(0, raw.indexOf(tm[1])), span.endLine, span.endCol, children))
          if (span.endLine > i) i = span.endLine
          continue
        }
      }
      if (goGroup === 'const' || goGroup === 'var' || /^(const|var)\s+/.test(trimmed)) {
        const isConst = goGroup === 'const' || trimmed.startsWith('const ')
        const body = goGroup ? trimmed : trimmed.replace(/^(const|var)\s+/, '')
        const left = body.split('=')[0].trim()
        const gm = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)(?:\s+\S.*)?$/.exec(left)
        const namesPart = gm ? gm[1] : left
        for (const vname of namesPart.split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z_]\w*$/.test(s))) {
          roots.push(mkSym(vname, isConst ? LSP_KIND.constant : LSP_KIND.variable, i, Math.max(0, raw.indexOf(vname)), i, raw.length))
        }
        continue
      }
      const fnm = /^func\s*(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*\(/.exec(trimmed)
      if (fnm) {
        const isMethod = /^func\s*\(/.test(trimmed)
        const span = findBraceEnd(lines, i)
        if (!span.closed) errorLines.push(i + 1)
        roots.push(mkSym(fnm[1], isMethod ? LSP_KIND.method : LSP_KIND.function, i, Math.max(0, raw.indexOf(fnm[1])), span.endLine, span.endCol))
        continue
      }
    }

    if (lang === 'rust') {
      const rustVis = /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?(?:async\s+)?/
      const rest = trimmed.replace(rustVis, '')
      const rfn = /^fn\s+([A-Za-z_]\w*)/.exec(rest)
      if (rfn) {
        const span = findBraceEnd(lines, i)
        if (!span.closed) errorLines.push(i + 1)
        pushSym(mkSym(rfn[1], inRustStructOrImpl ? LSP_KIND.method : LSP_KIND.function, i, Math.max(0, raw.indexOf(rfn[1])), span.endLine, span.endCol), i)
        continue
      }
      const rtype = /^type\s+([A-Za-z_]\w*)/.exec(rest)
      if (rtype) {
        roots.push(mkSym(rtype[1], LSP_KIND.type, i, Math.max(0, raw.indexOf(rtype[1])), i, raw.length))
        continue
      }
      const rconst = /^(const|static)\s+(?:mut\s+)?([A-Za-z_]\w*)/.exec(rest)
      if (rconst) {
        roots.push(mkSym(rconst[2], rconst[1] === 'const' ? LSP_KIND.constant : LSP_KIND.variable, i, Math.max(0, raw.indexOf(rconst[2])), i, raw.length))
        continue
      }
      const rblock = /^(struct|enum|trait|mod)\s+([A-Za-z_]\w*)/.exec(rest)
      if (rblock) {
        const span = findBraceEnd(lines, i)
        if (!span.closed) errorLines.push(i + 1)
        const k = rblock[1] === 'struct' ? LSP_KIND.struct : rblock[1] === 'enum' ? LSP_KIND.enum : rblock[1] === 'trait' ? LSP_KIND.interface : LSP_KIND.module
        const sym = mkSym(rblock[2], k, i, Math.max(0, raw.indexOf(rblock[2])), span.endLine, span.endCol)
        roots.push(sym)
        if (span.endLine > i) inRustStructOrImpl = { sym, endLine: span.endLine }
        continue
      }
      const rimpl = /^impl(?:<[^>]+>)?\s+(.+?)\s*\{/.exec(rest)
      if (rimpl) {
        const span = findBraceEnd(lines, i)
        if (!span.closed) errorLines.push(i + 1)
        const sym = mkSym(rimpl[1].trim(), LSP_KIND.class, i, Math.max(0, raw.indexOf('impl')), span.endLine, span.endCol)
        roots.push(sym)
        if (span.endLine > i) inRustStructOrImpl = { sym, endLine: span.endLine }
        continue
      }
    }

    if (lang === 'ts') {
      const tsBody = trimmed.replace(/^export\s+(?:default\s+)?/, '').replace(/^declare\s+/, '')
      const cls = /^(?:abstract\s+)?(class|interface|enum)\s+([A-Za-z_$][\w$]*)/.exec(tsBody)
      if (cls) {
        const span = findBraceEnd(lines, i)
        if (!span.closed) errorLines.push(i + 1)
        const k = cls[1] === 'interface' ? LSP_KIND.interface : cls[1] === 'enum' ? LSP_KIND.enum : LSP_KIND.class
        const sym = mkSym(cls[2], k, i, Math.max(0, raw.indexOf(cls[2])), span.endLine, span.endCol)
        roots.push(sym)
        if (span.endLine > i) inTsClass = { sym, endLine: span.endLine }
        continue
      }
      const tAlias = /^type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/.exec(tsBody)
      if (tAlias) {
        roots.push(mkSym(tAlias[1], LSP_KIND.type, i, Math.max(0, raw.indexOf(tAlias[1])), i, raw.length))
        continue
      }
      const fn = /^(?:async\s+)?function\s*(\*?)\s*([A-Za-z_$][\w$]*)\s*[<(]/.exec(tsBody)
      if (fn) {
        const span = findBraceEnd(lines, i)
        if (!span.closed) errorLines.push(i + 1)
        pushSym(mkSym(fn[2], LSP_KIND.function, i, Math.max(0, raw.indexOf(fn[2])), span.endLine, span.endCol), i)
        continue
      }
      const vfn = /^(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\s*\*|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.exec(tsBody)
      if (vfn) {
        const span = findBraceEnd(lines, i)
        if (!span.closed) errorLines.push(i + 1)
        pushSym(mkSym(vfn[2], LSP_KIND.function, i, Math.max(0, raw.indexOf(vfn[2])), span.endLine, span.endCol), i)
        continue
      }
      if (inTsClass && i > inTsClass.sym.range.start.line && i < inTsClass.endLine) {
        const mm = /^(?:public|private|protected|static|async|readonly|override|\s)*([A-Za-z_$][\w$]*)\s*\(/.exec(trimmed)
        if (mm && !['if', 'for', 'while', 'switch', 'catch', 'return'].includes(mm[1])) {
          const span = findBraceEnd(lines, i)
          pushSym(mkSym(mm[1], LSP_KIND.method, i, Math.max(0, raw.indexOf(mm[1])), span.endLine, span.endCol), i)
          continue
        }
      }
    }

    if (lang === 'cstyle') {
      const cls = /^(?:public|private|internal|abstract|sealed|static|\s)*(?:class|struct|interface|enum|record)\s+([A-Za-z_]\w*)/.exec(trimmed)
      if (cls) {
        const span = findBraceEnd(lines, i)
        if (!span.closed) errorLines.push(i + 1)
        const sym = mkSym(cls[1], LSP_KIND.class, i, Math.max(0, raw.indexOf(cls[1])), span.endLine, span.endCol)
        roots.push(sym)
        if (span.endLine > i) inTsClass = { sym, endLine: span.endLine }
        continue
      }
      const m = /^(?:public|private|protected|internal|static|async|override|virtual|final|\s)+[\w<>[\],.?]+\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed)
      if (m && !['if', 'for', 'while', 'switch', 'catch'].includes(m[1])) {
        const span = findBraceEnd(lines, i)
        pushSym(mkSym(m[1], inTsClass ? LSP_KIND.method : LSP_KIND.function, i, Math.max(0, raw.indexOf(m[1])), span.endLine, span.endCol), i)
      }
    }
  }

  return { symbols: roots, errorLines }
}

/**
 * Dựng outline CST/cấu trúc dự phòng khớp `revision` khi LSP tắt hoặc tệp chỉ lỗi cú pháp cục bộ.
 * Báo `supported: false` cho đuôi tệp chưa hỗ trợ.
 */
export function buildFallbackOutline(text: string, file: string, revision = computeTextRevision(text)): OutlineSnapshot {
  const ext = fileExt(file)
  const lines = text.replace(/\r\n?/g, '\n').split('\n')

  if (ext === '.py' || ext === '.pyi') {
    const { symbols, errorLines } = buildPythonOutline(lines)
    return { revision, source: 'cst', symbols: normalizeDocumentSymbols(symbols), supported: true, partial: errorLines.length > 0, errorLines }
  }
  if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    const { symbols, errorLines } = buildBraceOutline(lines, 'ts')
    return { revision, source: 'cst', symbols: normalizeDocumentSymbols(symbols), supported: true, partial: errorLines.length > 0, errorLines }
  }
  if (ext === '.go') {
    const { symbols, errorLines } = buildBraceOutline(lines, 'go')
    return { revision, source: 'cst', symbols: normalizeDocumentSymbols(symbols), supported: true, partial: errorLines.length > 0, errorLines }
  }
  if (ext === '.rs') {
    const { symbols, errorLines } = buildBraceOutline(lines, 'rust')
    return { revision, source: 'cst', symbols: normalizeDocumentSymbols(symbols), supported: true, partial: errorLines.length > 0, errorLines }
  }
  if (['.java', '.cs', '.dart', '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp'].includes(ext)) {
    const { symbols, errorLines } = buildBraceOutline(lines, 'cstyle')
    return { revision, source: 'cst', symbols: normalizeDocumentSymbols(symbols), supported: true, partial: errorLines.length > 0, errorLines }
  }

  return {
    revision,
    source: 'cst',
    symbols: [],
    supported: false,
    partial: false,
    errorLines: [],
    unsupportedLanguage: ext || 'unknown'
  }
}

// --- C07 · Cây CST hai chiều, ánh xạ UTF-16 ↔ byte, scope/name_child, injection & ERROR ---

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

export interface CstBufferIndex {
  revision: string
  totalBytes: number
  lineUtf16Starts: number[]
  lineUtf16Ends: number[]
  lineByteStarts: number[]
}

export interface CstSnapshot {
  file: string
  language: string
  revision: string
  supported: boolean
  partial: boolean
  root: CstNodeInfo
  errors: CstSyntaxErrorNode[]
  injections: CstInjectionRegion[]
  scopes: CstScopeBinding[]
  index: CstBufferIndex
  rawText: string
}

export interface CstNodeHighlight {
  role: 'scope' | 'name_child' | 'injection' | 'error' | 'node'
  label: string
  scopeId: string | null
  parentScopeId: string | null
  shadows: string | null
  shadowedBy: string | null
  injectionLanguage: string | null
}

function utf8ByteLengthOfCodePoint(cp: number): number {
  if (cp <= 0x7f) return 1
  if (cp <= 0x7ff) return 2
  if (cp <= 0xffff) return 3
  return 4
}

/**
 * Lập chỉ mục dòng ↔ UTF-16 ↔ byte UTF-8 trên đúng buffer & revision hiện tại.
 * Hỗ trợ an toàn surrogate pair (emoji 4 byte = 2 UTF-16 code units) và ký tự đa byte.
 */
export function buildCstBufferIndex(text: string, revision = computeTextRevision(text)): CstBufferIndex {
  const lineUtf16Starts: number[] = [0]
  const lineUtf16Ends: number[] = []
  const lineByteStarts: number[] = [0]

  let byteCount = 0
  let i = 0
  while (i < text.length) {
    const ch = text.charCodeAt(i)
    if (ch === 0x0d /* \r */) {
      lineUtf16Ends.push(i)
      byteCount += 1
      i += 1
      if (i < text.length && text.charCodeAt(i) === 0x0a /* \n */) {
        byteCount += 1
        i += 1
      }
      lineUtf16Starts.push(i)
      lineByteStarts.push(byteCount)
      continue
    }
    if (ch === 0x0a /* \n */) {
      lineUtf16Ends.push(i)
      byteCount += 1
      i += 1
      lineUtf16Starts.push(i)
      lineByteStarts.push(byteCount)
      continue
    }
    const cp = text.codePointAt(i) ?? ch
    const unitLen = cp > 0xffff ? 2 : 1
    byteCount += utf8ByteLengthOfCodePoint(cp)
    i += unitLen
  }
  lineUtf16Ends.push(text.length)

  return {
    revision,
    totalBytes: byteCount,
    lineUtf16Starts,
    lineUtf16Ends,
    lineByteStarts
  }
}

/** Không cắt đôi surrogate pair khi kẹp cột UTF-16 vào một dòng. */
function clampUtf16ColumnOnLine(text: string, lineStart: number, lineEnd: number, col: number): number {
  const lineLen = lineEnd - lineStart
  let clamped = Math.max(0, Math.min(lineLen, Math.trunc(col)))
  if (clamped > 0 && clamped < lineLen) {
    const prev = text.charCodeAt(lineStart + clamped - 1)
    const curr = text.charCodeAt(lineStart + clamped)
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      clamped -= 1
    }
  }
  return clamped
}

/** Đổi vị trí (line 0-based, utf16_col 0-based) sang byte offset UTF-8 trên cùng buffer. */
export function utf16PosToByteOffset(
  text: string,
  line: number,
  utf16Col: number,
  index: CstBufferIndex = buildCstBufferIndex(text)
): number {
  if (index.lineUtf16Starts.length === 0) return 0
  const safeLine = Math.max(0, Math.min(index.lineUtf16Starts.length - 1, Math.trunc(line)))
  const start = index.lineUtf16Starts[safeLine]
  const end = index.lineUtf16Ends[safeLine]
  const safeCol = clampUtf16ColumnOnLine(text, start, end, utf16Col)
  let bytes = index.lineByteStarts[safeLine]
  let i = start
  const target = start + safeCol
  while (i < target) {
    const cp = text.codePointAt(i) ?? text.charCodeAt(i)
    bytes += utf8ByteLengthOfCodePoint(cp)
    i += cp > 0xffff ? 2 : 1
  }
  return bytes
}

/** Tạo CstPosition chuẩn hóa cả UTF-16 và UTF-8 byte offset từ (line, utf16Col). */
export function toCstPosition(
  text: string,
  line: number,
  utf16Col: number,
  index: CstBufferIndex = buildCstBufferIndex(text)
): CstPosition {
  const safeLine = Math.max(0, Math.min(index.lineUtf16Starts.length - 1, Math.trunc(line)))
  const start = index.lineUtf16Starts[safeLine]
  const end = index.lineUtf16Ends[safeLine]
  const safeCol = clampUtf16ColumnOnLine(text, start, end, utf16Col)
  return {
    line: safeLine,
    utf16_col: safeCol,
    byte_offset: utf16PosToByteOffset(text, safeLine, safeCol, index)
  }
}

/** Đổi byte offset UTF-8 sang CstPosition (line, utf16_col, byte_offset) trên cùng buffer. */
export function byteOffsetToUtf16Pos(
  text: string,
  byteOffset: number,
  index: CstBufferIndex = buildCstBufferIndex(text)
): CstPosition {
  const clampedBytes = Math.max(0, Math.min(index.totalBytes, Math.trunc(byteOffset)))
  // Tìm nhị phân dòng chứa clampedBytes
  let lo = 0
  let hi = index.lineByteStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (index.lineByteStarts[mid] <= clampedBytes) lo = mid
    else hi = mid - 1
  }
  const line = lo
  const start = index.lineUtf16Starts[line]
  const end = index.lineUtf16Ends[line]
  let bytes = index.lineByteStarts[line]
  let i = start
  while (i < end && bytes < clampedBytes) {
    const cp = text.codePointAt(i) ?? text.charCodeAt(i)
    const charBytes = utf8ByteLengthOfCodePoint(cp)
    if (bytes + charBytes > clampedBytes) break
    bytes += charBytes
    i += cp > 0xffff ? 2 : 1
  }
  return {
    line,
    utf16_col: i - start,
    byte_offset: bytes
  }
}

export function toCstRange(
  text: string,
  startLine: number,
  startUtf16Col: number,
  endLine: number,
  endUtf16Col: number,
  index: CstBufferIndex = buildCstBufferIndex(text)
): CstRange {
  const a = toCstPosition(text, startLine, startUtf16Col, index)
  const b = toCstPosition(text, endLine, endUtf16Col, index)
  return a.byte_offset <= b.byte_offset ? { start: a, end: b } : { start: b, end: a }
}

export function cstRangeToLspRange(range: CstRange): LspRange {
  return {
    start: { line: range.start.line, character: range.start.utf16_col },
    end: { line: range.end.line, character: range.end.utf16_col }
  }
}

export function cstRangeToMonacoRange(range: CstRange): {
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
} {
  return {
    startLine: range.start.line + 1,
    startColumn: range.start.utf16_col + 1,
    endLine: range.end.line + 1,
    endColumn: range.end.utf16_col + 1
  }
}

/** Cắt lại đúng chuỗi gốc từ byte_offset để kiểm chứng vòng tròn UTF-16 ↔ byte sau khi sửa. */
export function sliceByCstRange(text: string, range: CstRange): string {
  const bytes = utf8Encoder.encode(text)
  const start = Math.max(0, Math.min(bytes.length, range.start.byte_offset))
  const end = Math.max(start, Math.min(bytes.length, range.end.byte_offset))
  return utf8Decoder.decode(bytes.subarray(start, end))
}

function cstLanguageOf(file: string): { id: string; supported: boolean } {
  const ext = fileExt(file)
  if (ext === '.py' || ext === '.pyi') return { id: 'python', supported: true }
  if (['.ts', '.mts', '.cts'].includes(ext)) return { id: 'typescript', supported: true }
  if (ext === '.tsx') return { id: 'tsx', supported: true }
  if (['.js', '.mjs', '.cjs'].includes(ext)) return { id: 'javascript', supported: true }
  if (ext === '.jsx') return { id: 'jsx', supported: true }
  if (ext === '.go') return { id: 'go', supported: true }
  if (ext === '.rs') return { id: 'rust', supported: true }
  if (ext === '.sol') return { id: 'solidity', supported: true }
  if (['.html', '.htm', '.svelte', '.vue'].includes(ext)) return { id: 'html', supported: true }
  if (['.java', '.cs', '.dart', '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp'].includes(ext)) return { id: 'cstyle', supported: true }
  if (['.md', '.markdown'].includes(ext)) return { id: 'markdown', supported: true }
  return { id: ext || 'unknown', supported: false }
}

function normalizeInjectionLang(tag: string): string {
  const lower = tag.trim().toLowerCase()
  if (lower === 'gql' || lower === 'graphql') return 'graphql'
  if (lower === 'ts') return 'typescript'
  if (lower === 'js') return 'javascript'
  if (lower === 'py') return 'python'
  return lower || 'text'
}

function extractInjections(
  text: string,
  parentLanguage: string,
  index: CstBufferIndex
): CstInjectionRegion[] {
  const regions: CstInjectionRegion[] = []

  // Tagged template literals: sql`...`, html`...`, css`...`, gql`...`, graphql`...`
  if (['typescript', 'tsx', 'javascript', 'jsx'].includes(parentLanguage)) {
    const tplRe = /\b(sql|html|css|gql|graphql)\s*`([^`]*)`/gi
    for (let m = tplRe.exec(text); m !== null; m = tplRe.exec(text)) {
      const tag = normalizeInjectionLang(m[1])
      const openEnd = text.indexOf('`', m.index)
      if (openEnd < 0) continue
      const contentStartUtf16 = openEnd + 1
      const startBytes = utf8Encoder.encode(text.slice(0, contentStartUtf16)).length
      const endBytes = startBytes + utf8Encoder.encode(m[2]).length
      const start = byteOffsetToUtf16Pos(text, startBytes, index)
      const end = byteOffsetToUtf16Pos(text, endBytes, index)
      regions.push({
        language: tag,
        parent_language: parentLanguage,
        range: { start, end },
        preview: m[2].trim().slice(0, 120)
      })
    }
  }

  // HTML / Svelte / Vue <script> and <style>
  if (parentLanguage === 'html') {
    const tagRe = /<(script|style)\b([^>]*)>([\s\S]*?)<\/\1>/gi
    for (let m = tagRe.exec(text); m !== null; m = tagRe.exec(text)) {
      const tagName = m[1].toLowerCase()
      const attrs = m[2]
      const body = m[3]
      const openEnd = m.index + m[0].indexOf('>') + 1
      const startBytes = utf8Encoder.encode(text.slice(0, openEnd)).length
      const endBytes = startBytes + utf8Encoder.encode(body).length
      const lang = tagName === 'style'
        ? 'css'
        : /lang\s*=\s*["']ts["']/i.test(attrs) ? 'typescript' : 'javascript'
      regions.push({
        language: lang,
        parent_language: parentLanguage,
        range: {
          start: byteOffsetToUtf16Pos(text, startBytes, index),
          end: byteOffsetToUtf16Pos(text, endBytes, index)
        },
        preview: body.trim().slice(0, 120)
      })
    }
  }

  // Markdown fenced code blocks: ```lang ... ```
  if (parentLanguage === 'markdown') {
    const fenceRe = /^```([A-Za-z0-9_+-]+)[ \t]*\r?\n([\s\S]*?)^```/gm
    for (let m = fenceRe.exec(text); m !== null; m = fenceRe.exec(text)) {
      const firstNewline = m[0].indexOf('\n')
      if (firstNewline < 0) continue
      const bodyStartUtf16 = m.index + firstNewline + 1
      const startBytes = utf8Encoder.encode(text.slice(0, bodyStartUtf16)).length
      const endBytes = startBytes + utf8Encoder.encode(m[2]).length
      regions.push({
        language: normalizeInjectionLang(m[1]),
        parent_language: parentLanguage,
        range: {
          start: byteOffsetToUtf16Pos(text, startBytes, index),
          end: byteOffsetToUtf16Pos(text, endBytes, index)
        },
        preview: m[2].trim().slice(0, 120)
      })
    }
  }

  return regions
}

function splitLinesPreservingOffsets(text: string): Array<{ line: number; text: string }> {
  const out: Array<{ line: number; text: string }> = []
  let lineStart = 0
  let lineIdx = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    if (ch === 0x0d || ch === 0x0a) {
      out.push({ line: lineIdx, text: text.slice(lineStart, i) })
      if (ch === 0x0d && text.charCodeAt(i + 1) === 0x0a) i += 1
      lineStart = i + 1
      lineIdx += 1
    }
  }
  out.push({ line: lineIdx, text: text.slice(lineStart) })
  return out
}

function findMatchingCloseLine(lines: Array<{ line: number; text: string }>, startIdx: number): { endLine: number; endCol: number; closed: boolean } {
  let depth = 0
  let seenBrace = false
  let inQuote: string | null = null
  for (let i = startIdx; i < lines.length; i++) {
    const raw = lines[i].text
    let escaped = false
    for (let c = 0; c < raw.length; c++) {
      const ch = raw[c]
      if (inQuote) {
        if (escaped) { escaped = false; continue }
        if (ch === '\\') { escaped = true; continue }
        if (ch === inQuote) inQuote = null
        continue
      }
      if (ch === '/' && raw[c + 1] === '/') break
      if (ch === '"' || ch === '\'' || ch === '`') { inQuote = ch; continue }
      if (ch === '{') { depth++; seenBrace = true }
      else if (ch === '}') {
        depth--
        if (seenBrace && depth <= 0) return { endLine: i, endCol: c + 1, closed: true }
      }
    }
    if (!seenBrace && i > startIdx) break
  }
  if (!seenBrace) {
    return { endLine: startIdx, endCol: lines[startIdx]?.text.length ?? 0, closed: true }
  }
  const lastIdx = Math.max(0, lines.length - 1)
  return { endLine: lastIdx, endCol: lines[lastIdx]?.text.length ?? 0, closed: false }
}

/**
 * Xoá nội dung bên trong comment/chuỗi bằng dấu cách (giữ nguyên độ dài UTF-16)
 * để khớp định danh/từ khoá mà không bị emoji trong chuỗi/comment làm lệch chỉ số.
 */
function maskStringsAndComments(raw: string, hashComment: boolean): string {
  const out: string[] = []
  let inQuote: string | null = null
  let escaped = false
  let i = 0
  while (i < raw.length) {
    const ch = raw[i]
    if (inQuote) {
      out.push(' ')
      if (escaped) { escaped = false }
      else if (ch === '\\') { escaped = true }
      else if (ch === inQuote) { inQuote = null }
      i += 1
      continue
    }
    if (hashComment && ch === '#') {
      while (i < raw.length) { out.push(' '); i += 1 }
      break
    }
    if (ch === '/' && raw[i + 1] === '/') {
      while (i < raw.length) { out.push(' '); i += 1 }
      break
    }
    if (ch === '/' && raw[i + 1] === '*') {
      out.push(' ', ' ')
      i += 2
      while (i < raw.length) {
        if (raw[i] === '*' && raw[i + 1] === '/') {
          out.push(' ', ' ')
          i += 2
          break
        }
        out.push(' ')
        i += 1
      }
      continue
    }
    if (ch === '"' || ch === '\'' || ch === '`') {
      inQuote = ch
      out.push(' ')
      i += 1
      continue
    }
    out.push(ch)
    i += 1
  }
  return out.join('')
}

/**
 * Dựng cây CST hai chiều hoàn chỉnh hỗ trợ:
 * - UTF-16 ↔ UTF-8 byte offset đồng nhất (an toàn khi có emoji/Unicode trước định danh)
 * - Scope & shadowing cha/con
 * - Định danh dự phòng `name_child` khi node không có trường `name`
 * - Vùng ngôn ngữ nhúng (`injection`)
 * - Nút `ERROR` / `MISSING` cục bộ trong khi vẫn giữ các nút anh em hợp lệ.
 */
export function buildCstSnapshot(
  text: string,
  file: string,
  revision = computeTextRevision(text)
): CstSnapshot {
  const index = buildCstBufferIndex(text, revision)
  const { id: language, supported } = cstLanguageOf(file)
  const lines = splitLinesPreservingOffsets(text)
  const lastLine = Math.max(0, lines.length - 1)
  const lastCol = lines[lastLine]?.text.length ?? 0

  const root: CstNodeInfo = {
    id: `cst:0:0:root`,
    type: language === 'python' ? 'module' : 'program',
    kind: 'scope',
    is_named: true,
    field_name: null,
    name_child: null,
    text_preview: file,
    range: toCstRange(text, 0, 0, lastLine, lastCol, index),
    scope: null,
    children: []
  }

  if (!supported) {
    return {
      file,
      language,
      revision,
      supported: false,
      partial: false,
      root,
      errors: [],
      injections: [],
      scopes: [],
      index,
      rawText: text
    }
  }

  let nextNodeSeq = 1
  let nextScopeSeq = 1
  const scopes: CstScopeBinding[] = []
  const errors: CstSyntaxErrorNode[] = []

  type ScopeFrame = {
    scopeId: string
    parentScopeId: string | null
    endLine: number
    indent: number
    node: CstNodeInfo
    bindings: Map<string, CstScopeBinding>
  }

  const rootFrame: ScopeFrame = {
    scopeId: 'scope:0',
    parentScopeId: null,
    endLine: lastLine,
    indent: -1,
    node: root,
    bindings: new Map()
  }
  const scopeStack: ScopeFrame[] = [rootFrame]

  const resolveOuterBinding = (name: string): CstScopeBinding | undefined => {
    for (let s = scopeStack.length - 1; s >= 0; s--) {
      const hit = scopeStack[s].bindings.get(name)
      if (hit) return hit
    }
    return undefined
  }

  const registerBinding = (
    name: string,
    kind: CstScopeBinding['kind'],
    declRange: CstRange,
    targetFrame: ScopeFrame = scopeStack[scopeStack.length - 1]
  ): CstScopeBinding => {
    const outer = targetFrame.parentScopeId !== null
      ? (() => {
          for (let s = scopeStack.length - 2; s >= 0; s--) {
            const hit = scopeStack[s].bindings.get(name)
            if (hit) return hit
          }
          return undefined
        })()
      : resolveOuterBinding(name)

    const binding: CstScopeBinding = {
      name,
      kind,
      scope_id: targetFrame.scopeId,
      parent_scope_id: targetFrame.parentScopeId,
      shadows: outer ? outer.scope_id : null,
      shadowed_by: null,
      declaration_range: declRange
    }
    if (outer && !outer.shadowed_by) {
      outer.shadowed_by = targetFrame.scopeId
    }
    targetFrame.bindings.set(name, binding)
    scopes.push(binding)
    return binding
  }

  const mkNode = (
    type: string,
    kind: string,
    startLine: number,
    startCol: number,
    endLine: number,
    endCol: number,
    opts: {
      isNamed?: boolean
      fieldName?: string | null
      nameChild?: string | null
      preview?: string | null
      scope?: CstScopeBinding | null
      children?: CstNodeInfo[]
    } = {}
  ): CstNodeInfo => ({
    id: `cst:${startLine}:${startCol}:${type}:${nextNodeSeq++}`,
    type,
    kind,
    is_named: opts.isNamed ?? true,
    field_name: opts.fieldName ?? null,
    name_child: opts.nameChild ?? null,
    text_preview: opts.preview ?? null,
    range: toCstRange(text, startLine, startCol, endLine, endCol, index),
    scope: opts.scope ?? null,
    children: opts.children ?? []
  })

  const pushToCurrentScope = (node: CstNodeInfo) => {
    const top = scopeStack[scopeStack.length - 1]
    top.node.children = [...(top.node.children ?? []), node]
  }

  const recordError = (kind: 'ERROR' | 'MISSING', lineIdx: number, startCol: number, endCol: number, rawSnippet: string, expected?: string | null) => {
    const range = toCstRange(text, lineIdx, startCol, lineIdx, endCol, index)
    const err: CstSyntaxErrorNode = {
      kind,
      range,
      text: rawSnippet.slice(0, 160),
      ...(expected !== undefined ? { expected } : {})
    }
    errors.push(err)
    pushToCurrentScope(
      mkNode(kind, 'error', lineIdx, startCol, lineIdx, endCol, {
        isNamed: false,
        preview: rawSnippet.slice(0, 120)
      })
    )
  }

  const isPython = language === 'python'

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].text
    const masked = maskStringsAndComments(raw, isPython)
    const trimmed = masked.trim()

    if (isPython) {
      if (trimmed) {
        const indent = raw.length - raw.trimStart().length
        while (scopeStack.length > 1 && scopeStack[scopeStack.length - 1].indent >= indent) {
          scopeStack.pop()
        }
      }
    } else {
      while (scopeStack.length > 1 && i > scopeStack[scopeStack.length - 1].endLine) {
        scopeStack.pop()
      }
    }

    if (!trimmed) continue

    if (isPython) {
      const defMatch = /^([ \t]*)(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)(?:\s*\(([^)]*)\))?/.exec(masked)
      if (defMatch) {
        const startCol = defMatch[1].length
        const isClass = defMatch[2] === 'class'
        const name = defMatch[3]
        const nameCol = defMatch[0].indexOf(name)
        const indent = raw.length - raw.trimStart().length

        // Tìm dòng kết thúc khối theo thụt lề Python
        let endLine = i
        for (let j = i + 1; j < lines.length; j++) {
          const nextRaw = lines[j].text
          if (!nextRaw.trim() || nextRaw.trim().startsWith('#')) continue
          const nextIndent = nextRaw.length - nextRaw.trimStart().length
          if (nextIndent <= indent) break
          endLine = j
        }
        const endCol = lines[endLine]?.text.length ?? raw.length

        const scopeId = `scope:${nextScopeSeq++}`
        const parentScopeId = scopeStack[scopeStack.length - 1].scopeId
        const declRange = toCstRange(text, i, nameCol, i, nameCol + name.length, index)
        const nameNode = mkNode('identifier', 'identifier', i, nameCol, i, nameCol + name.length, {
          fieldName: 'name',
          preview: name
        })
        const scopeBinding: CstScopeBinding = {
          name,
          kind: isClass ? 'class' : 'function',
          scope_id: scopeId,
          parent_scope_id: parentScopeId,
          shadows: resolveOuterBinding(name)?.scope_id ?? null,
          shadowed_by: null,
          declaration_range: declRange
        }
        const outer = resolveOuterBinding(name)
        if (outer && !outer.shadowed_by) outer.shadowed_by = scopeId
        scopeStack[scopeStack.length - 1].bindings.set(name, scopeBinding)
        scopes.push(scopeBinding)

        const fnNode = mkNode(
          isClass ? 'class_definition' : 'function_definition',
          'scope',
          i,
          startCol,
          endLine,
          endCol,
          {
            preview: raw.trim().slice(0, 120),
            scope: scopeBinding,
            children: [nameNode]
          }
        )
        pushToCurrentScope(fnNode)

        const frame: ScopeFrame = {
          scopeId,
          parentScopeId,
          endLine,
          indent,
          node: fnNode,
          bindings: new Map()
        }
        scopeStack.push(frame)

        // Tham số hàm nằm trong scope mới
        const paramsRaw = defMatch[4] ?? ''
        if (paramsRaw.trim()) {
          const paramsOffset = defMatch[0].indexOf('(') + 1
          const paramRe = /\b([A-Za-z_]\w*)\b/g
          for (let pm = paramRe.exec(paramsRaw); pm !== null; pm = paramRe.exec(paramsRaw)) {
            const pName = pm[1]
            if (pName === 'self' || pName === 'cls') continue
            const pCol = paramsOffset + pm.index
            const pRange = toCstRange(text, i, pCol, i, pCol + pName.length, index)
            const pBinding = registerBinding(pName, 'parameter', pRange, frame)
            frame.node.children = [
              ...(frame.node.children ?? []),
              mkNode('parameter', 'identifier', i, pCol, i, pCol + pName.length, {
                fieldName: 'name',
                preview: pName,
                scope: pBinding
              })
            ]
          }
        }

        if (!/:\s*$/.test(trimmed) && !trimmed.includes('(')) {
          recordError('MISSING', i, Math.max(0, raw.length - 1), raw.length, raw.trim(), ':')
        }
        continue
      }

      // Gán biến Python
      const pyAssign = /^([ \t]*)([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(.+)$/.exec(masked)
      if (pyAssign) {
        const startCol = pyAssign[1].length
        const vName = pyAssign[2]
        const nameCol = pyAssign[0].indexOf(vName, startCol)
        const vRange = toCstRange(text, i, nameCol, i, nameCol + vName.length, index)
        const vBinding = registerBinding(vName, 'variable', vRange)
        const idNode = mkNode('identifier', 'identifier', i, nameCol, i, nameCol + vName.length, {
          nameChild: vName,
          preview: vName,
          scope: vBinding
        })
        pushToCurrentScope(
          mkNode('assignment', 'declaration', i, startCol, i, raw.length, {
            nameChild: vName,
            preview: raw.trim().slice(0, 120),
            scope: vBinding,
            children: [idNode]
          })
        )
        continue
      }

      if (/^[ \t]*(?:def|class)\b/.test(masked) || /^[)\]}]/.test(trimmed) || /=\s*$/.test(trimmed) || /@{2,}|[;]{2,}/.test(trimmed)) {
        const col = Math.max(0, raw.length - raw.trimStart().length)
        recordError('ERROR', i, col, raw.length, raw.trim())
      }
      continue
    }

    // --- Nhóm ngôn ngữ dùng dấu ngoặc nhọn (TS/JS/Solidity/Go/Rust/C-style) ---
    // 1. Lỗi cú pháp rõ ràng trên dòng (không bỏ các anh em hợp lệ trước/sau)
    if (
      /=\s*;/.test(trimmed) ||
      /^(?:const|let|var)\s*=/.test(trimmed) ||
      /^(?:export\s+)?(?:async\s+)?function\s*(?:\([^)]*$|\(\s*$)/.test(trimmed) ||
      (scopeStack.length === 1 && /^[}\])]/.test(trimmed)) ||
      /^[^'"`]*[?]{3,}/.test(trimmed) ||
      /^@@@/.test(trimmed)
    ) {
      const col = Math.max(0, raw.length - raw.trimStart().length)
      recordError('ERROR', i, col, raw.length, raw.trim())
      continue
    }

    // 2. Solidity / fallback `name_child` cho node không có trường `name` (vd: `contract Vault { ... }`, `constructor(...)`, `modifier onlyOwner()`)
    if (language === 'solidity') {
      const solBlock = /^([ \t]*)(contract|interface|library|struct|modifier)\s+([A-Za-z_]\w*)/.exec(masked)
      if (solBlock) {
        const startCol = solBlock[1].length
        const kindKw = solBlock[2]
        const symName = solBlock[3]
        const nameCol = solBlock[0].indexOf(symName, startCol + kindKw.length)
        const span = findMatchingCloseLine(lines, i)
        if (!span.closed) recordError('MISSING', i, Math.max(0, raw.length - 1), raw.length, raw.trim(), '}')
        const scopeId = `scope:${nextScopeSeq++}`
        const parentScopeId = scopeStack[scopeStack.length - 1].scopeId
        const declRange = toCstRange(text, i, nameCol, i, nameCol + symName.length, index)
        const outer = resolveOuterBinding(symName)
        const scopeBinding: CstScopeBinding = {
          name: symName,
          kind: kindKw === 'struct' || kindKw === 'contract' || kindKw === 'interface' ? 'class' : 'function',
          scope_id: scopeId,
          parent_scope_id: parentScopeId,
          shadows: outer?.scope_id ?? null,
          shadowed_by: null,
          declaration_range: declRange
        }
        if (outer && !outer.shadowed_by) outer.shadowed_by = scopeId
        scopeStack[scopeStack.length - 1].bindings.set(symName, scopeBinding)
        scopes.push(scopeBinding)

        const childId = mkNode('identifier', 'identifier', i, nameCol, i, nameCol + symName.length, {
          fieldName: null,
          nameChild: symName,
          preview: symName,
          scope: scopeBinding
        })
        const blockNode = mkNode(`${kindKw}_declaration`, 'scope', i, startCol, span.endLine, span.endCol, {
          fieldName: null,
          nameChild: symName,
          preview: raw.trim().slice(0, 120),
          scope: scopeBinding,
          children: [childId]
        })
        pushToCurrentScope(blockNode)
        if (span.endLine > i) {
          scopeStack.push({
            scopeId,
            parentScopeId,
            endLine: span.endLine,
            indent: 0,
            node: blockNode,
            bindings: new Map()
          })
        }
        continue
      }
    }

    // 3. Khai báo class / interface / struct / enum / function / method
    const clsMatch = /^([ \t]*)(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(class|interface|enum|struct)\s+([A-Za-z_$][\w$]*)/.exec(masked)
    if (clsMatch) {
      const startCol = clsMatch[1].length
      const symName = clsMatch[3]
      const nameCol = clsMatch[0].indexOf(symName, startCol + clsMatch[2].length)
      const span = findMatchingCloseLine(lines, i)
      if (!span.closed) recordError('MISSING', i, Math.max(0, raw.length - 1), raw.length, raw.trim(), '}')
      const scopeId = `scope:${nextScopeSeq++}`
      const parentScopeId = scopeStack[scopeStack.length - 1].scopeId
      const declRange = toCstRange(text, i, nameCol, i, nameCol + symName.length, index)
      const outer = resolveOuterBinding(symName)
      const scopeBinding: CstScopeBinding = {
        name: symName,
        kind: 'class',
        scope_id: scopeId,
        parent_scope_id: parentScopeId,
        shadows: outer?.scope_id ?? null,
        shadowed_by: null,
        declaration_range: declRange
      }
      if (outer && !outer.shadowed_by) outer.shadowed_by = scopeId
      scopeStack[scopeStack.length - 1].bindings.set(symName, scopeBinding)
      scopes.push(scopeBinding)

      const nameNode = mkNode('type_identifier', 'identifier', i, nameCol, i, nameCol + symName.length, {
        fieldName: 'name',
        preview: symName,
        scope: scopeBinding
      })
      const clsNode = mkNode(`${clsMatch[2]}_declaration`, 'scope', i, startCol, span.endLine, span.endCol, {
        fieldName: 'name',
        preview: raw.trim().slice(0, 120),
        scope: scopeBinding,
        children: [nameNode]
      })
      pushToCurrentScope(clsNode)
      if (span.endLine > i) {
        scopeStack.push({
          scopeId,
          parentScopeId,
          endLine: span.endLine,
          indent: 0,
          node: clsNode,
          bindings: new Map()
        })
      }
      continue
    }

    const fnMatch = /^([ \t]*)(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\s*\*?|fn\s+|func\s*(?:\([^)]+\)\s*)?)([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\(([^)]*)\)/.exec(masked)
    if (fnMatch) {
      const startCol = fnMatch[1].length
      const fnName = fnMatch[2]
      const nameCol = fnMatch[0].indexOf(fnName, startCol)
      const span = findMatchingCloseLine(lines, i)
      if (!span.closed) recordError('MISSING', i, Math.max(0, raw.length - 1), raw.length, raw.trim(), '}')
      const scopeId = `scope:${nextScopeSeq++}`
      const parentScopeId = scopeStack[scopeStack.length - 1].scopeId
      const declRange = toCstRange(text, i, nameCol, i, nameCol + fnName.length, index)
      const outer = resolveOuterBinding(fnName)
      const scopeBinding: CstScopeBinding = {
        name: fnName,
        kind: 'function',
        scope_id: scopeId,
        parent_scope_id: parentScopeId,
        shadows: outer?.scope_id ?? null,
        shadowed_by: null,
        declaration_range: declRange
      }
      if (outer && !outer.shadowed_by) outer.shadowed_by = scopeId
      scopeStack[scopeStack.length - 1].bindings.set(fnName, scopeBinding)
      scopes.push(scopeBinding)

      const nameNode = mkNode('identifier', 'identifier', i, nameCol, i, nameCol + fnName.length, {
        fieldName: 'name',
        preview: fnName,
        scope: scopeBinding
      })
      const fnNode = mkNode('function_declaration', 'scope', i, startCol, span.endLine, span.endCol, {
        fieldName: 'name',
        preview: raw.trim().slice(0, 120),
        scope: scopeBinding,
        children: [nameNode]
      })
      pushToCurrentScope(fnNode)
      const frame: ScopeFrame = {
        scopeId,
        parentScopeId,
        endLine: span.endLine,
        indent: 0,
        node: fnNode,
        bindings: new Map()
      }
      scopeStack.push(frame)

      const paramsRaw = fnMatch[3] ?? ''
      if (paramsRaw.trim()) {
        const parenOffset = fnMatch[0].lastIndexOf('(') + 1
        for (const seg of paramsRaw.split(',')) {
          const segStart = paramsRaw.indexOf(seg)
          const pMatch = /^\s*([A-Za-z_$][\w$]*)/.exec(seg)
          if (!pMatch) continue
          const pName = pMatch[1]
          const pCol = parenOffset + segStart + pMatch[0].indexOf(pName)
          const pRange = toCstRange(text, i, pCol, i, pCol + pName.length, index)
          const pBinding = registerBinding(pName, 'parameter', pRange, frame)
          frame.node.children = [
            ...(frame.node.children ?? []),
            mkNode('required_parameter', 'identifier', i, pCol, i, pCol + pName.length, {
              fieldName: 'name',
              preview: pName,
              scope: pBinding
            })
          ]
        }
      }
      continue
    }

    // 4. Khai báo biến (`const` / `let` / `var`) — hỗ trợ nhiều khai báo trên cùng dòng (kể cả sau chuỗi/comment có emoji)
    const varScanRe = /(?:^|;)([ \t]*)(?:export[ \t]+)?(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)\b/g
    let matchedVar = false
    for (let vm = varScanRe.exec(masked); vm !== null; vm = varScanRe.exec(masked)) {
      matchedVar = true
      const sepOffset = vm[0].startsWith(';') ? 1 : 0
      const startCol = vm.index + sepOffset + vm[1].length
      const varName = vm[2]
      const nameCol = vm.index + vm[0].lastIndexOf(varName)
      const isArrow = /=>\s*\{/.test(masked.slice(startCol))
      const nextSemi = masked.indexOf(';', startCol)
      const singleLineEnd = nextSemi >= 0 ? nextSemi + 1 : raw.length
      const span = isArrow ? findMatchingCloseLine(lines, i) : { endLine: i, endCol: singleLineEnd, closed: true }
      if (!span.closed) recordError('MISSING', i, Math.max(0, raw.length - 1), raw.length, raw.trim(), '}')
      const varRange = toCstRange(text, i, nameCol, i, nameCol + varName.length, index)
      const varBinding = registerBinding(varName, isArrow ? 'function' : 'variable', varRange)
      const childIdent = mkNode('identifier', 'identifier', i, nameCol, i, nameCol + varName.length, {
        fieldName: null,
        nameChild: varName,
        preview: varName,
        scope: varBinding
      })
      const declEndCol = isArrow ? span.endCol : singleLineEnd
      const declNode = mkNode('lexical_declaration', isArrow ? 'scope' : 'declaration', i, startCol, span.endLine, declEndCol, {
        fieldName: null,
        nameChild: varName,
        preview: raw.slice(startCol, isArrow ? raw.length : declEndCol).trim().slice(0, 120),
        scope: varBinding,
        children: [childIdent]
      })
      pushToCurrentScope(declNode)
      if (isArrow && span.endLine > i) {
        const scopeId = `scope:${nextScopeSeq++}`
        scopeStack.push({
          scopeId,
          parentScopeId: scopeStack[scopeStack.length - 1].scopeId,
          endLine: span.endLine,
          indent: 0,
          node: declNode,
          bindings: new Map()
        })
      }
    }
    if (matchedVar) continue

    // 5. Block `{` mở scope cục bộ mới (vd: `if (...) {`, `{`)
    if (/\{\s*$/.test(trimmed) && !/^(?:import|export)\s*\{/.test(trimmed)) {
      const span = findMatchingCloseLine(lines, i)
      if (!span.closed) recordError('MISSING', i, Math.max(0, raw.length - 1), raw.length, raw.trim(), '}')
      if (span.endLine > i) {
        const startCol = raw.length - raw.trimStart().length
        const scopeId = `scope:${nextScopeSeq++}`
        const parentScopeId = scopeStack[scopeStack.length - 1].scopeId
        const blockNode = mkNode('statement_block', 'scope', i, startCol, span.endLine, span.endCol, {
          preview: raw.trim().slice(0, 120)
        })
        pushToCurrentScope(blockNode)
        scopeStack.push({
          scopeId,
          parentScopeId,
          endLine: span.endLine,
          indent: 0,
          node: blockNode,
          bindings: new Map()
        })
      }
    }
  }

  // Gắn vùng ngôn ngữ nhúng (`injection`) vào cây CST
  const injections = extractInjections(text, language, index)
  for (const inj of injections) {
    root.children = [
      ...(root.children ?? []),
      mkNode('injection_region', 'injection', inj.range.start.line, inj.range.start.utf16_col, inj.range.end.line, inj.range.end.utf16_col, {
        fieldName: inj.language,
        nameChild: inj.language,
        preview: inj.preview ?? inj.language
      })
    ]
  }

  return {
    file,
    language,
    revision,
    supported: true,
    partial: errors.length > 0,
    root,
    errors,
    injections,
    scopes,
    index,
    rawText: text
  }
}

function cstPositionInRange(range: CstRange, pos: LspPosition, text: string, index: CstBufferIndex): boolean {
  const byteOffset = utf16PosToByteOffset(text, pos.line, pos.character, index)
  return byteOffset >= range.start.byte_offset && byteOffset <= range.end.byte_offset
}

/**
 * Chọn hai chiều hướng Monaco → CST: từ vị trí con trỏ (dòng 0-based, cột UTF-16 0-based)
 * tìm nút CST nhỏ nhất chứa con trỏ, danh sách tổ tiên, scope, injection và lỗi cú pháp.
 */
export function selectCstNodeAtPosition(
  snapshot: CstSnapshot,
  position: LspPosition,
  expectedRevision?: string
): CstSelectionResult | null {
  if (expectedRevision !== undefined && snapshot.revision !== expectedRevision) {
    return null
  }
  let best: CstNodeInfo | null = null
  let bestAncestors: CstNodeInfo[] = []

  const visit = (node: CstNodeInfo, ancestors: CstNodeInfo[]) => {
    if (!cstPositionInRange(node.range, position, snapshot.rawText, snapshot.index)) return
    const bestSpan = best ? (best.range.end.byte_offset - best.range.start.byte_offset) : Number.POSITIVE_INFINITY
    const curSpan = node.range.end.byte_offset - node.range.start.byte_offset
    if (!best || curSpan <= bestSpan) {
      best = node
      bestAncestors = ancestors
    }
    for (const child of node.children ?? []) {
      visit(child, [...ancestors, node])
    }
  }
  visit(snapshot.root, [])

  return {
    file: snapshot.file,
    language: snapshot.language,
    revision: snapshot.revision,
    node: best,
    ancestors: bestAncestors,
    errors: snapshot.errors,
    injections: snapshot.injections,
    scopes: snapshot.scopes
  }
}

/**
 * Chọn hai chiều hướng CST → Monaco: từ `nodeId` trong cây CST trả lại khoảng chọn 1-based cho Monaco
 * kèm lát cắt chuỗi kiểm chứng đối xứng qua byte offset.
 */
export function selectCstNodeById(
  snapshot: CstSnapshot,
  nodeId: string
): {
  node: CstNodeInfo
  ancestors: CstNodeInfo[]
  lspRange: LspRange
  monacoRange: { startLine: number; startColumn: number; endLine: number; endColumn: number }
  text: string
} | null {
  const find = (node: CstNodeInfo, ancestors: CstNodeInfo[]): { node: CstNodeInfo; ancestors: CstNodeInfo[] } | null => {
    if (node.id === nodeId) return { node, ancestors }
    for (const child of node.children ?? []) {
      const hit = find(child, [...ancestors, node])
      if (hit) return hit
    }
    return null
  }
  const hit = find(snapshot.root, [])
  if (!hit) return null
  return {
    node: hit.node,
    ancestors: hit.ancestors,
    lspRange: cstRangeToLspRange(hit.node.range),
    monacoRange: cstRangeToMonacoRange(hit.node.range),
    text: sliceByCstRange(snapshot.rawText, hit.node.range)
  }
}

/** Phân biệt trực quan giữa `scope`, `name_child`, `injection` và `ERROR` trong cây CST. */
export function describeCstNodeHighlight(node: CstNodeInfo): CstNodeHighlight {
  if (node.kind === 'error' || node.type === 'ERROR' || node.type === 'MISSING') {
    return {
      role: 'error',
      label: node.text_preview ?? node.type,
      scopeId: null,
      parentScopeId: null,
      shadows: null,
      shadowedBy: null,
      injectionLanguage: null
    }
  }
  if (node.kind === 'injection' || node.type === 'injection_region') {
    return {
      role: 'injection',
      label: node.name_child ?? node.field_name ?? node.type,
      scopeId: null,
      parentScopeId: null,
      shadows: null,
      shadowedBy: null,
      injectionLanguage: node.field_name ?? node.name_child ?? null
    }
  }
  const hasNameChildFallback = !node.field_name && Boolean(node.name_child)
  if (hasNameChildFallback) {
    return {
      role: 'name_child',
      label: node.name_child ?? node.text_preview ?? node.type,
      scopeId: node.scope?.scope_id ?? null,
      parentScopeId: node.scope?.parent_scope_id ?? null,
      shadows: node.scope?.shadows ?? null,
      shadowedBy: node.scope?.shadowed_by ?? null,
      injectionLanguage: null
    }
  }
  if (node.kind === 'scope' || node.scope) {
    return {
      role: 'scope',
      label: node.scope?.name ?? node.text_preview ?? node.type,
      scopeId: node.scope?.scope_id ?? null,
      parentScopeId: node.scope?.parent_scope_id ?? null,
      shadows: node.scope?.shadows ?? null,
      shadowedBy: node.scope?.shadowed_by ?? null,
      injectionLanguage: null
    }
  }
  return {
    role: 'node',
    label: node.text_preview ?? node.type,
    scopeId: null,
    parentScopeId: null,
    shadows: null,
    shadowedBy: null,
    injectionLanguage: null
  }
}
