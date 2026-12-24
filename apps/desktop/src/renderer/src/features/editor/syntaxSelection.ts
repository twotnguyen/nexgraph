import type { LspDocumentSymbol, LspPosition, LspRange } from '@nexgraph/contracts/api'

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
