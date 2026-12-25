/** Biến vùng chọn lời gọi thành mẫu ast-grep (`$ARG` / `$ARG1, $ARG2`) để sửa và tìm (D04). */

export interface BuiltAstPattern {
  pattern: string
  captures: string[]
  valid: boolean
  errorKey?: string
}

function splitCallArgs(rawArgs: string): string[] {
  const args: string[] = []
  let cur = ''
  let depthParen = 0
  let depthBrack = 0
  let depthBrace = 0
  let quote: string | null = null
  let escaped = false

  for (let i = 0; i < rawArgs.length; i++) {
    const ch = rawArgs[i]
    if (quote !== null) {
      cur += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '(') depthParen++
    else if (ch === ')' && depthParen > 0) depthParen--
    else if (ch === '[') depthBrack++
    else if (ch === ']' && depthBrack > 0) depthBrack--
    else if (ch === '{') depthBrace++
    else if (ch === '}' && depthBrace > 0) depthBrace--
    else if (ch === ',' && depthParen === 0 && depthBrack === 0 && depthBrace === 0) {
      const part = cur.trim()
      if (part) args.push(part)
      cur = ''
      continue
    }
    cur += ch
  }
  const tail = cur.trim()
  if (tail) args.push(tail)
  return args
}

function hasBalancedDelimiters(text: string): boolean {
  let paren = 0
  let brack = 0
  let brace = 0
  let quote: string | null = null
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote !== null) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(') paren++
    else if (ch === ')') paren--
    else if (ch === '[') brack++
    else if (ch === ']') brack--
    else if (ch === '{') brace++
    else if (ch === '}') brace--
    if (paren < 0 || brack < 0 || brace < 0) return false
  }
  return quote === null && paren === 0 && brack === 0 && brace === 0
}

export function buildAstPatternFromSelection(selection: string): BuiltAstPattern {
  const raw = selection.trim()
  if (!raw) {
    return { pattern: '', captures: [], valid: false, errorKey: 'Hãy dán hoặc chọn đoạn mã lời gọi để tạo mẫu AST' }
  }
  if (!hasBalancedDelimiters(raw)) {
    return { pattern: raw, captures: [], valid: false, errorKey: 'Đoạn mã chọn chưa cân bằng ngoặc hoặc dấu nháy' }
  }
  const cleaned = raw.replace(/;+\s*$/, '').trim()
  const openIdx = cleaned.indexOf('(')
  const closeIdx = cleaned.lastIndexOf(')')
  if (openIdx > 0 && closeIdx > openIdx && cleaned.slice(closeIdx + 1).trim() === '') {
    const callee = cleaned.slice(0, openIdx).trimEnd()
    const inner = cleaned.slice(openIdx + 1, closeIdx).trim()
    if (!inner) {
      return { pattern: `${callee}()`, captures: [], valid: true }
    }
    const args = splitCallArgs(inner)
    if (args.length <= 1) {
      return { pattern: `${callee}($ARG)`, captures: ['ARG'], valid: true }
    }
    const captures = args.map((_, i) => `ARG${i + 1}`)
    return {
      pattern: `${callee}(${captures.map((c) => `$${c}`).join(', ')})`,
      captures,
      valid: true
    }
  }
  const vars = Array.from(new Set(cleaned.match(/\$\$?\$?[A-Z_][A-Z0-9_]*/g) ?? []))
    .map((m) => m.replace(/^\$+/, ''))
    .filter((v) => v && v !== '_')
  return { pattern: cleaned, captures: vars, valid: true }
}
