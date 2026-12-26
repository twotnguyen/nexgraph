import type {
  AstRuleCategory,
  AstRuleDefinition,
  AstRuleDiagnostic,
  AstRuleExemption,
  AstRuleScanResult,
  AstRuleSeverity,
  AstRuleTestCase,
  AstRuleTestOutcome
} from '@nexgraph/contracts/m3-analysis'
import type { CSSProperties } from 'react'
import { useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import './editor-tools.css'

const MAX_YAML_BYTES = 64 * 1024
const MAX_YAML_LINES = 500
const ALLOWED_SEVERITIES = new Set<AstRuleSeverity>(['error', 'warning', 'info', 'hint'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const FORBIDDEN_YAML_PATTERNS = [
  /!!js\//i,
  /!\s*tag:yaml\.org,2002:js\b/i,
  /!!(?:python|ruby|perl|java|php)\//i,
  /<script\b/i
]

const SUPPORTED_STUDIO_LANGUAGES = new Set([
  'typescript',
  'tsx',
  'javascript',
  'jsx',
  'python',
  'go',
  'rust',
  'java',
  'csharp',
  'dart',
  'solidity'
])

export interface ParsedRuleSet {
  rules: AstRuleDefinition[]
  ruleErrors: Array<{ rule_id: string; error: string }>
}

type YamlNode = string | number | boolean | null | YamlNode[] | { [key: string]: YamlNode }

function stripInlineComment(line: string): string {
  let quote: string | null = null
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line.trimEnd()
}

function parseScalar(raw: string): string | number | boolean | null {
  const s = raw.trim()
  if (s === '' || s === 'null' || s === '~') return null
  if (s === 'true') return true
  if (s === 'false') return false
  if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) || (s.startsWith('\'') && s.endsWith('\'') && s.length >= 2)) {
    const inner = s.slice(1, -1)
    return s.startsWith('"')
      ? inner.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      : inner.replace(/''/g, '\'')
  }
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s)
  return s
}

function checkYamlSecurity(yamlText: string): string | null {
  if (new TextEncoder().encode(yamlText).length > MAX_YAML_BYTES) {
    return tr('YAML vượt quá giới hạn kích thước an toàn (64 KiB).')
  }
  const lines = yamlText.split(/\r?\n/)
  if (lines.length > MAX_YAML_LINES) {
    return tr('YAML vượt quá giới hạn 500 dòng.')
  }
  for (const pat of FORBIDDEN_YAML_PATTERNS) {
    if (pat.test(yamlText)) {
      return tr('Từ chối cấu hình có thẻ hoặc biểu thức thực thi JS không an toàn.')
    }
  }
  return null
}

/**
 * Parser YAML tĩnh có giới hạn cho định nghĩa luật AST (tuyệt đối không dùng eval/JS runtime).
 */
function parseYamlDocumentSafe(docText: string): YamlNode {
  const rawLines = docText.replace(/\r\n?/g, '\n').split('\n')
  const items: Array<{ indent: number; content: string }> = []
  for (const raw of rawLines) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue
    const cleaned = stripInlineComment(raw)
    if (!cleaned.trim()) continue
    const indent = cleaned.length - cleaned.trimStart().length
    items.push({ indent, content: cleaned.trimStart() })
  }
  if (items.length === 0) return {}

  let pos = 0

  const parseBlock = (minIndent: number): YamlNode => {
    if (pos >= items.length) return null
    if (items[pos].content.startsWith('- ') || items[pos].content === '-') {
      return parseList(items[pos].indent)
    }
    return parseMap(minIndent)
  }

  const parseList = (listIndent: number): YamlNode[] => {
    const out: YamlNode[] = []
    while (pos < items.length) {
      const cur = items[pos]
      if (cur.indent < listIndent) break
      if (cur.indent > listIndent) {
        throw new Error(tr('Thụt lề danh sách YAML không hợp lệ.'))
      }
      if (!cur.content.startsWith('- ') && cur.content !== '-') break
      const rest = cur.content.slice(1).trimStart()
      pos++
      if (!rest) {
        if (pos < items.length && items[pos].indent > listIndent) {
          out.push(parseBlock(items[pos].indent))
        } else {
          out.push(null)
        }
        continue
      }
      const colonIdx = findKeyColon(rest)
      if (colonIdx > 0) {
        const key = rest.slice(0, colonIdx).trim()
        if (FORBIDDEN_KEYS.has(key)) throw new Error(tr('Từ khoá YAML không hợp lệ: {key}', { key }))
        const valStr = rest.slice(colonIdx + 1).trim()
        const obj: Record<string, YamlNode> = Object.create(null) as Record<string, YamlNode>
        if (valStr) {
          obj[key] = parseScalar(valStr)
        } else if (pos < items.length && items[pos].indent > listIndent + 1) {
          obj[key] = parseBlock(items[pos].indent)
        } else {
          obj[key] = null
        }
        if (pos < items.length && items[pos].indent > listIndent) {
          const extra = parseMap(items[pos].indent)
          for (const [ek, ev] of Object.entries(extra)) obj[ek] = ev
        }
        out.push(obj)
      } else {
        out.push(parseScalar(rest))
      }
    }
    return out
  }

  const findKeyColon = (text: string): number => {
    let quote: string | null = null
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (quote) {
        if (ch === quote && text[i - 1] !== '\\') quote = null
        continue
      }
      if (ch === '"' || ch === '\'') { quote = ch; continue }
      if (ch === ':' && (i + 1 === text.length || text[i + 1] === ' ' || text[i + 1] === '\t')) {
        return i
      }
    }
    return -1
  }

  const parseMap = (mapIndent: number): Record<string, YamlNode> => {
    const obj: Record<string, YamlNode> = Object.create(null) as Record<string, YamlNode>
    while (pos < items.length) {
      const cur = items[pos]
      if (cur.indent < mapIndent) break
      if (cur.content.startsWith('- ') || cur.content === '-') break
      const colonIdx = findKeyColon(cur.content)
      if (colonIdx <= 0) {
        throw new Error(tr('Dòng YAML thiếu dấu ":" hợp lệ: {line}', { line: cur.content }))
      }
      const key = cur.content.slice(0, colonIdx).trim().replace(/^['"]|['"]$/g, '')
      if (!key || FORBIDDEN_KEYS.has(key)) {
        throw new Error(tr('Khoá YAML không hợp lệ: {key}', { key: key || '(rỗng)' }))
      }
      const valPart = cur.content.slice(colonIdx + 1).trim()
      pos++
      if (valPart === '|' || valPart === '>') {
        const blockLines: string[] = []
        const blockIndent = pos < items.length ? items[pos].indent : cur.indent + 2
        while (pos < items.length && items[pos].indent >= blockIndent) {
          blockLines.push(items[pos].content)
          pos++
        }
        obj[key] = blockLines.join(valPart === '|' ? '\n' : ' ')
      } else if (valPart) {
        obj[key] = parseScalar(valPart)
      } else if (pos < items.length && items[pos].indent > cur.indent) {
        obj[key] = parseBlock(items[pos].indent)
      } else {
        obj[key] = null
      }
    }
    return obj
  }

  return parseBlock(items[0].indent)
}

function validatePatternSyntax(pattern: string): string | null {
  if (!pattern.trim()) return tr('Pattern AST không được rỗng.')
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
  const closing: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
  const stack: string[] = []
  let quote: string | null = null
  let escaped = false
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (quote) {
      if (escaped) { escaped = false; continue }
      if (ch === '\\') { escaped = true; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === '\'' || ch === '`') { quote = ch; continue }
    if (ch in pairs) stack.push(ch)
    else if (ch in closing) {
      if (stack.length === 0 || stack[stack.length - 1] !== closing[ch]) {
        return tr('Pattern AST có dấu ngoặc "{ch}" không khớp.', { ch })
      }
      stack.pop()
    }
  }
  if (quote) return tr('Pattern AST có chuỗi {q}...{q} chưa đóng.', { q: quote })
  if (stack.length > 0) return tr('Pattern AST thiếu ngoặc đóng cho "{ch}".', { ch: stack[stack.length - 1] })
  return null
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null
}

function extractPatternFromRuleNode(ruleObj: Record<string, unknown>): string | null {
  if (typeof ruleObj.pattern === 'string' && ruleObj.pattern.trim()) return ruleObj.pattern.trim()
  for (const key of ['all', 'any'] as const) {
    const list = ruleObj[key]
    if (Array.isArray(list)) {
      for (const item of list) {
        const rec = asRecord(item)
        if (rec) {
          const found = extractPatternFromRuleNode(rec)
          if (found) return found
        }
      }
    }
  }
  return null
}

function normalizeRuleObject(raw: Record<string, unknown>, fallbackIndex: number): { rule?: AstRuleDefinition; error?: { rule_id: string; error: string } } {
  const idRaw = typeof raw.id === 'string' ? raw.id.trim() : ''
  const ruleId = idRaw || `rule-${fallbackIndex + 1}`
  if (!idRaw) {
    return { error: { rule_id: ruleId, error: tr('Thiếu trường bắt buộc "id".') } }
  }
  const languageRaw = typeof raw.language === 'string' ? raw.language.trim().toLowerCase() : ''
  if (!languageRaw || !SUPPORTED_STUDIO_LANGUAGES.has(languageRaw)) {
    return { error: { rule_id: ruleId, error: tr('Ngôn ngữ không hợp lệ hoặc chưa hỗ trợ: {lang}', { lang: languageRaw || '(trống)' }) } }
  }
  const versionRaw = raw.version !== undefined && raw.version !== null ? String(raw.version).trim() : ''
  if (!versionRaw) {
    return { error: { rule_id: ruleId, error: tr('Luật AST phải khai báo "version" rõ ràng.') } }
  }
  const severityRaw = typeof raw.severity === 'string' ? raw.severity.trim().toLowerCase() as AstRuleSeverity : 'warning'
  if (!ALLOWED_SEVERITIES.has(severityRaw)) {
    return { error: { rule_id: ruleId, error: tr('Mức độ severity không hợp lệ: {sev}', { sev: String(raw.severity) }) } }
  }
  const category = (typeof raw.category === 'string' && raw.category.trim() ? raw.category.trim().toLowerCase() : 'custom') as AstRuleCategory
  const message = typeof raw.message === 'string' && raw.message.trim() ? raw.message.trim() : ''
  if (!message) {
    return { error: { rule_id: ruleId, error: tr('Thiếu trường "message" mô tả lỗi.') } }
  }

  const ruleNode = asRecord(raw.rule)
  const topPattern = typeof raw.pattern === 'string' ? raw.pattern.trim() : null
  const primaryPattern = ruleNode ? extractPatternFromRuleNode(ruleNode) : topPattern
  if (!primaryPattern) {
    return { error: { rule_id: ruleId, error: tr('Thiếu "pattern" hoặc khối "rule.pattern".') } }
  }
  const patternErr = validatePatternSyntax(primaryPattern)
  if (patternErr) {
    return { error: { rule_id: ruleId, error: patternErr } }
  }

  const exemptions: AstRuleExemption[] = []
  if (Array.isArray(raw.exemptions)) {
    for (let idx = 0; idx < raw.exemptions.length; idx++) {
      const ex = asRecord(raw.exemptions[idx])
      if (!ex) continue
      const reason = typeof ex.reason === 'string' ? ex.reason.trim() : ''
      if (!reason) {
        return { error: { rule_id: ruleId, error: tr('Ngoại lệ #{n} thiếu lý do bắt buộc ("reason").', { n: idx + 1 }) } }
      }
      exemptions.push({
        id: typeof ex.id === 'string' && ex.id.trim() ? ex.id.trim() : `${ruleId}-ex-${idx + 1}`,
        rule_id: ruleId,
        file: typeof ex.file === 'string' ? ex.file.trim() : null,
        line: typeof ex.line === 'number' ? Math.max(1, Math.trunc(ex.line)) : null,
        reason,
        expires_at: typeof ex.expires_at === 'string' ? ex.expires_at.trim() : null
      })
    }
  }

  const testCases: AstRuleTestCase[] = []
  const rawTests = Array.isArray(raw.test_cases) ? raw.test_cases : Array.isArray(raw.tests) ? raw.tests : []
  for (let idx = 0; idx < rawTests.length; idx++) {
    const tc = asRecord(rawTests[idx])
    if (!tc || typeof tc.code !== 'string') continue
    testCases.push({
      name: typeof tc.name === 'string' && tc.name.trim() ? tc.name.trim() : `case-${idx + 1}`,
      code: tc.code,
      expect_match: tc.expect_match !== false,
      language: typeof tc.language === 'string' ? tc.language.trim() : languageRaw
    })
  }

  return {
    rule: {
      id: ruleId,
      language: languageRaw,
      severity: severityRaw,
      category,
      version: versionRaw,
      message,
      pattern: primaryPattern,
      rule: ruleNode,
      exemptions,
      test_cases: testCases
    }
  }
}

/**
 * Parse một hoặc nhiều luật YAML AST (ngăn cách bởi `---` hoặc mảng YAML).
 * Một luật lỗi chỉ đi vào `ruleErrors`, các luật hợp lệ còn lại vẫn được giữ nguyên.
 */
export function parseAstRuleYaml(yamlText: string): ParsedRuleSet {
  const secErr = checkYamlSecurity(yamlText)
  if (secErr) {
    return { rules: [], ruleErrors: [{ rule_id: 'yaml', error: secErr }] }
  }
  const docs = yamlText.split(/^\s*---\s*$/m).map((d) => d.trim()).filter(Boolean)
  if (docs.length === 0) {
    return { rules: [], ruleErrors: [{ rule_id: 'yaml', error: tr('Nội dung YAML luật AST rỗng.') }] }
  }

  const rules: AstRuleDefinition[] = []
  const ruleErrors: Array<{ rule_id: string; error: string }> = []
  let seq = 0

  for (const doc of docs) {
    try {
      const parsed = parseYamlDocumentSafe(doc)
      const list = Array.isArray(parsed) ? parsed : [parsed]
      for (const entry of list) {
        const rec = asRecord(entry)
        if (!rec) {
          ruleErrors.push({ rule_id: `rule-${seq + 1}`, error: tr('Cấu trúc luật phải là object YAML.') })
          seq++
          continue
        }
        const res = normalizeRuleObject(rec, seq)
        seq++
        if (res.rule) rules.push(res.rule)
        else if (res.error) ruleErrors.push(res.error)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : tr('YAML không hợp lệ')
      ruleErrors.push({ rule_id: `doc-${seq + 1}`, error: msg })
      seq++
    }
  }

  return { rules, ruleErrors }
}

/**
 * Che nội dung chuỗi & comment thành khoảng trắng (giữ nguyên dòng và cột UTF-16)
 * để tránh bắt nhầm lời gọi nằm trong chuỗi văn bản (ví dụ `"eval(x)"` ở ví dụ âm).
 */
function maskNonCodeRegions(code: string, isPython: boolean): string {
  const out: string[] = []
  let inQuote: string | null = null
  let escaped = false
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    if (ch === '\n' || ch === '\r') {
      if (inQuote && inQuote !== '`') inQuote = null
      out.push(ch)
      i++
      continue
    }
    if (inQuote) {
      out.push(' ')
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === inQuote) inQuote = null
      i++
      continue
    }
    if (isPython && ch === '#') {
      while (i < code.length && code[i] !== '\n' && code[i] !== '\r') {
        out.push(' ')
        i++
      }
      continue
    }
    if (!isPython && ch === '/' && code[i + 1] === '/') {
      while (i < code.length && code[i] !== '\n' && code[i] !== '\r') {
        out.push(' ')
        i++
      }
      continue
    }
    if (!isPython && ch === '/' && code[i + 1] === '*') {
      out.push(' ', ' ')
      i += 2
      while (i < code.length) {
        if (code[i] === '*' && code[i + 1] === '/') {
          out.push(' ', ' ')
          i += 2
          break
        }
        out.push(code[i] === '\n' || code[i] === '\r' ? code[i] : ' ')
        i++
      }
      continue
    }
    if (ch === '"' || ch === '\'' || ch === '`') {
      inQuote = ch
      out.push(' ')
      i++
      continue
    }
    out.push(ch)
    i++
  }
  return out.join('')
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileAstPatternRegex(pattern: string): { regex: RegExp; captures: string[]; literalPattern: boolean } {
  const literalPattern = /^["'`].*["'`]$/.test(pattern.trim())
  const tokens: string[] = []
  const captures: string[] = []
  const tokenRe = /\$\$\$([A-Z_][A-Z0-9_]*)|\$([A-Z_][A-Z0-9_]*)|\s+/g
  let last = 0

  for (let m = tokenRe.exec(pattern); m !== null; m = tokenRe.exec(pattern)) {
    if (m.index > last) {
      tokens.push(escapeRegexLiteral(pattern.slice(last, m.index)))
    }
    if (m[1]) {
      captures.push(m[1])
      tokens.push(`([^;{}]*?)`)
    } else if (m[2]) {
      captures.push(m[2])
      tokens.push(`([^,);\\n]+?)`)
    } else {
      tokens.push(`\\s+`)
    }
    last = m.index + m[0].length
  }
  if (last < pattern.length) {
    tokens.push(escapeRegexLiteral(pattern.slice(last)))
  }

  const startsWord = /^[A-Za-z_$]/.test(pattern.trim())
  const endsWord = /[A-Za-z0-9_$]$/.test(pattern.trim())
  const body = `${startsWord ? '\\b' : ''}${tokens.join('')}${endsWord ? '\\b' : ''}`
  return { regex: new RegExp(body, 'g'), captures, literalPattern }
}

function lineColAtOffset(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset)
  const lines = before.split('\n')
  return {
    line: lines.length,
    column: (lines[lines.length - 1]?.length ?? 0) + 1
  }
}

export function matchAstPatternInText(
  code: string,
  pattern: string,
  language: string,
  ruleNode?: Record<string, unknown> | null
): Array<{ line: number; column: number; end_line: number; end_column: number; matched_text: string; captures: Record<string, string> }> {
  const { regex, captures, literalPattern } = compileAstPatternRegex(pattern)
  const isPython = language === 'python'
  const searchTarget = literalPattern ? code : maskNonCodeRegions(code, isPython)
  const notNode = ruleNode ? asRecord(ruleNode.not) : null
  const notPattern = notNode && typeof notNode.pattern === 'string' ? notNode.pattern.trim() : null
  const insideNode = ruleNode ? asRecord(ruleNode.inside) : null
  const insidePattern = insideNode && typeof insideNode.pattern === 'string' ? insideNode.pattern.trim() : null

  const out: Array<{ line: number; column: number; end_line: number; end_column: number; matched_text: string; captures: Record<string, string> }> = []
  for (let m = regex.exec(searchTarget); m !== null; m = regex.exec(searchTarget)) {
    if (m[0].length === 0) {
      regex.lastIndex += 1
      continue
    }
    const rawMatched = code.slice(m.index, m.index + m[0].length)
    if (notPattern) {
      const { regex: notRe } = compileAstPatternRegex(notPattern)
      if (notRe.test(rawMatched)) continue
    }
    if (insidePattern) {
      const { regex: inRe } = compileAstPatternRegex(insidePattern)
      const enclosingChunk = searchTarget.slice(Math.max(0, m.index - 200), m.index + m[0].length + 200)
      if (!inRe.test(enclosingChunk)) continue
    }
    const startPos = lineColAtOffset(code, m.index)
    const endPos = lineColAtOffset(code, m.index + m[0].length)
    const capMap: Record<string, string> = {}
    for (let i = 0; i < captures.length; i++) {
      const capName = captures[i]
      if (capName && capName !== '_' && typeof m[i + 1] === 'string') {
        capMap[capName] = m[i + 1].trim()
      }
    }
    out.push({
      line: startPos.line,
      column: startPos.column,
      end_line: endPos.line,
      end_column: endPos.column,
      matched_text: rawMatched.slice(0, 200),
      captures: capMap
    })
  }
  return out
}

function findMatchingExemption(
  rule: AstRuleDefinition,
  file: string,
  line: number,
  extraExemptions: readonly AstRuleExemption[]
): AstRuleExemption | null {
  const all = [...(rule.exemptions ?? []), ...extraExemptions]
  for (const ex of all) {
    if (ex.rule_id !== rule.id || !ex.reason.trim()) continue
    if (ex.file && ex.file !== file) continue
    if (ex.line !== undefined && ex.line !== null && ex.line !== line) continue
    return ex
  }
  return null
}

/**
 * Chạy đánh giá tập luật YAML AST trên cặp ví dụ dương/âm và các ngoại lệ cục bộ.
 */
export function evaluateRuleStudio(opts: {
  yamlText: string
  positiveCode: string
  negativeCode: string
  categoryFilter?: AstRuleCategory | 'all'
  extraExemptions?: readonly AstRuleExemption[]
  positiveFile?: string
  negativeFile?: string
}): AstRuleScanResult {
  const started = performance.now()
  const { rules, ruleErrors } = parseAstRuleYaml(opts.yamlText)
  const categoryFilter = opts.categoryFilter ?? 'all'
  const extraExemptions = opts.extraExemptions ?? []
  const posFile = opts.positiveFile ?? 'example.positive.ts'
  const negFile = opts.negativeFile ?? 'example.negative.ts'

  const filteredRules = categoryFilter === 'all'
    ? rules
    : rules.filter((r) => r.category === categoryFilter)

  const findings: AstRuleDiagnostic[] = []
  const exemptedFindings: AstRuleDiagnostic[] = []
  const testOutcomes: AstRuleTestOutcome[] = []

  for (const rule of filteredRules) {
    const pattern = rule.pattern ?? ''
    const posHits = matchAstPatternInText(opts.positiveCode, pattern, rule.language, rule.rule)
    const negHits = matchAstPatternInText(opts.negativeCode, pattern, rule.language, rule.rule)

    testOutcomes.push({
      rule_id: rule.id,
      case_name: tr('Ví dụ dương (phải bắt lỗi)'),
      passed: posHits.length > 0,
      expected_match: true,
      actual_matches: posHits.length
    })
    testOutcomes.push({
      rule_id: rule.id,
      case_name: tr('Ví dụ âm (không được bắt nhầm)'),
      passed: negHits.length === 0,
      expected_match: false,
      actual_matches: negHits.length
    })

    for (const tc of rule.test_cases ?? []) {
      const hits = matchAstPatternInText(tc.code, pattern, tc.language ?? rule.language, rule.rule)
      testOutcomes.push({
        rule_id: rule.id,
        case_name: tc.name,
        passed: tc.expect_match ? hits.length > 0 : hits.length === 0,
        expected_match: tc.expect_match,
        actual_matches: hits.length
      })
    }

    for (const [file, hits] of [[posFile, posHits], [negFile, negHits]] as const) {
      for (const hit of hits) {
        const ex = findMatchingExemption(rule, file, hit.line, extraExemptions)
        const diag: AstRuleDiagnostic = {
          rule_id: rule.id,
          severity: rule.severity,
          category: rule.category,
          file,
          line: hit.line,
          column: hit.column,
          end_line: hit.end_line,
          end_column: hit.end_column,
          message: rule.message,
          matched_text: hit.matched_text,
          exempted: Boolean(ex),
          exemption_reason: ex?.reason ?? null,
          captures: hit.captures
        }
        if (ex) exemptedFindings.push(diag)
        else findings.push(diag)
      }
    }
  }

  return {
    mode: 'rules',
    rules_evaluated: filteredRules.length,
    rules_failed: ruleErrors.length,
    files_scanned: 2,
    findings,
    exempted_findings: exemptedFindings,
    rule_errors: ruleErrors,
    test_outcomes: testOutcomes,
    truncated: false,
    elapsed_s: Math.max(0, (performance.now() - started) / 1000)
  }
}

export interface RulePreset {
  id: string
  label: string
  yaml: string
  positiveCode: string
  negativeCode: string
}

export const RULE_STUDIO_PRESETS: readonly RulePreset[] = [
  {
    id: 'sast-no-eval',
    label: 'SAST · Chặn gọi eval()',
    yaml: `id: no-eval-call
language: typescript
severity: error
category: sast
version: "1.0.0"
message: "Không dùng eval() trên dữ liệu chưa kiểm soát."
rule:
  pattern: eval($ARG)`,
    positiveCode: `export function runUnsafe(userInput: string) {\n  return eval(userInput)\n}`,
    negativeCode: `export function describeRule() {\n  const example = "eval(userInput)"\n  return example\n}`
  },
  {
    id: 'smell-empty-catch',
    label: 'Mùi mã · Khối catch rỗng',
    yaml: `id: no-empty-catch
language: typescript
severity: warning
category: smell
version: "1.0.0"
message: "Không nuốt lỗi âm thầm trong khối catch rỗng."
rule:
  pattern: catch ($ERR) {}`,
    positiveCode: `try { parseData() } catch (err) {}`,
    negativeCode: `try { parseData() } catch (err) { reportError(err) }`
  },
  {
    id: 'partial-error-demo',
    label: 'Mẫu gồm 1 luật đúng + 1 luật lỗi',
    yaml: `id: valid-dangerous-call
language: typescript
severity: error
category: sast
version: "1.0.0"
message: "Phát hiện lời gọi dangerousCall()."
rule:
  pattern: dangerousCall($ARG)
---
id: broken-rule-syntax
language: typescript
severity: error
category: sast
version: ""
message: "Luật lỗi thiếu version và ngoặc không khớp"
rule:
  pattern: brokenCall($ARG`,
    positiveCode: `export function execute(x: string) {\n  return dangerousCall(x)\n}`,
    negativeCode: `export const doc = "dangerousCall(x)"`
  }
]

export interface RuleStudioPanelProps {
  projectId?: string
  initialPresetId?: string
  onOpenLocation?: (file: string, line: number, column?: number) => void
}

const fieldLabelStyle: CSSProperties = {
  display: 'block',
  width: '100%'
}

const fieldCaptionStyle: CSSProperties = {
  display: 'block',
  marginBottom: 4
}

const fieldTextareaStyle: CSSProperties = {
  display: 'block',
  width: '100%',
  boxSizing: 'border-box',
  resize: 'vertical',
  fontFamily: 'var(--font-mono, monospace)',
  fontSize: 11.5,
  lineHeight: 1.45,
  padding: '6px 8px',
  overflowX: 'auto',
  whiteSpace: 'pre'
}

export function RuleStudioPanel({ projectId, initialPresetId, onOpenLocation }: RuleStudioPanelProps) {
  const initial = RULE_STUDIO_PRESETS.find((p) => p.id === initialPresetId) ?? RULE_STUDIO_PRESETS[0]
  const [yamlText, setYamlText] = useState(initial.yaml)
  const [positiveCode, setPositiveCode] = useState(initial.positiveCode)
  const [negativeCode, setNegativeCode] = useState(initial.negativeCode)
  const [categoryFilter, setCategoryFilter] = useState<AstRuleCategory | 'all'>('all')
  const [exemptions, setExemptions] = useState<AstRuleExemption[]>([])
  const [exemptionTarget, setExemptionTarget] = useState<{ rule_id: string; file: string; line: number } | null>(null)
  const [exemptionReason, setExemptionReason] = useState('')
  const [exemptionError, setExemptionError] = useState<Message | null>(null)
  const [projectMatches, setProjectMatches] = useState<Array<{
    file: string
    line: number
    column: number
    text: string
    rule_id?: string
    severity?: AstRuleSeverity
    message?: string
    exempted?: boolean
    exemption_reason?: string | null
  }> | null>(null)
  const [projectRuleErrors, setProjectRuleErrors] = useState<Array<{ rule_id: string; error: string }>>([])
  const [projectScanMeta, setProjectScanMeta] = useState<{
    rulesEvaluated: number
    rulesFailed: number
    filesScanned: number
    exemptedCount: number
    testOutcomes: AstRuleTestOutcome[]
  } | null>(null)
  const [projectScanError, setProjectScanError] = useState<Message | null>(null)
  const [scanningProject, setScanningProject] = useState(false)

  const result = useMemo(
    () =>
      evaluateRuleStudio({
        yamlText,
        positiveCode,
        negativeCode,
        categoryFilter,
        extraExemptions: exemptions
      }),
    [yamlText, positiveCode, negativeCode, categoryFilter, exemptions]
  )

  const parsedRuleSet = useMemo(() => parseAstRuleYaml(yamlText), [yamlText])
  const parsedFirstRule = parsedRuleSet.rules[0] ?? null

  const applyPreset = (presetId: string) => {
    const found = RULE_STUDIO_PRESETS.find((p) => p.id === presetId)
    if (!found) return
    setYamlText(found.yaml)
    setPositiveCode(found.positiveCode)
    setNegativeCode(found.negativeCode)
    setExemptionTarget(null)
    setExemptionError(null)
    setProjectMatches(null)
    setProjectRuleErrors([])
    setProjectScanMeta(null)
    setProjectScanError(null)
  }

  const submitExemption = () => {
    if (!exemptionTarget) return
    const reason = exemptionReason.trim()
    if (!reason) {
      setExemptionError(msg('Phải nhập lý do cụ thể khi đánh dấu ngoại lệ.'))
      return
    }
    const next: AstRuleExemption = {
      id: `local-ex-${exemptionTarget.rule_id}-${exemptionTarget.file}-${exemptionTarget.line}`,
      rule_id: exemptionTarget.rule_id,
      file: exemptionTarget.file,
      line: exemptionTarget.line,
      reason
    }
    setExemptions((prev) => [
      ...prev.filter((item) => !(item.rule_id === next.rule_id && item.file === next.file && item.line === next.line)),
      next
    ])
    setExemptionTarget(null)
    setExemptionReason('')
    setExemptionError(null)
  }

  const removeExemption = (id: string) => {
    setExemptions((prev) => prev.filter((item) => item.id !== id))
  }

  const evaluateRulesApi = window.nexgraph?.lsp?.evaluateRules
  const astSearchApi = window.nexgraph?.graph?.astSearch
  const hasProjectEvaluator = Boolean(
    projectId && (typeof evaluateRulesApi === 'function' || typeof astSearchApi === 'function')
  )

  const scanProjectReadOnly = async () => {
    const evalApi = window.nexgraph?.lsp?.evaluateRules
    const astApi = window.nexgraph?.graph?.astSearch
    if (!projectId) return

    if (typeof evalApi === 'function') {
      const rulesToRun = parsedRuleSet.rules.map((rule) => ({
        ...rule,
        exemptions: [
          ...(rule.exemptions ?? []),
          ...exemptions.filter((ex) => ex.rule_id === rule.id)
        ],
        test_cases: [
          ...(rule.test_cases ?? []),
          { name: 'positive_studio', code: positiveCode, expect_match: true, language: rule.language },
          { name: 'negative_studio', code: negativeCode, expect_match: false, language: rule.language }
        ]
      }))
      if (rulesToRun.length === 0) {
        setProjectScanError(
          parsedRuleSet.ruleErrors[0]?.error
            ? msg(parsedRuleSet.ruleErrors[0].error)
            : msg('Không có luật YAML AST hợp lệ để đối chiếu trên dự án.')
        )
        return
      }
      setScanningProject(true)
      setProjectScanError(null)
      try {
        const distinctLangs = new Set(rulesToRun.map((r) => r.language))
        const res = await evalApi(projectId, {
          rules: rulesToRun,
          ...(distinctLangs.size === 1 ? { lang: [...distinctLangs][0] } : {}),
          ...(categoryFilter !== 'all' ? { category: categoryFilter } : {}),
          limit: 100,
          runTests: true
        })
        setProjectMatches(
          res.findings.map((finding) => ({
            file: finding.file,
            line: finding.line,
            column: finding.column,
            text: finding.matched_text || finding.message,
            rule_id: finding.rule_id,
            severity: finding.severity,
            message: finding.message,
            exempted: finding.exempted,
            exemption_reason: finding.exemption_reason ?? null
          }))
        )
        setProjectRuleErrors([...parsedRuleSet.ruleErrors, ...(res.rule_errors ?? [])])
        setProjectScanMeta({
          rulesEvaluated: res.rules_evaluated,
          rulesFailed: res.rules_failed + parsedRuleSet.ruleErrors.length,
          filesScanned: res.files_scanned,
          exemptedCount: res.exempted_findings.length,
          testOutcomes: res.test_outcomes ?? []
        })
      } catch (err) {
        setProjectScanError(errorMsg(err))
      } finally {
        setScanningProject(false)
      }
      return
    }

    if (typeof astApi !== 'function' || !parsedFirstRule?.pattern) return
    setScanningProject(true)
    setProjectScanError(null)
    try {
      const res = await astApi(projectId, parsedFirstRule.pattern, {
        lang: parsedFirstRule.language,
        limit: 50
      })
      setProjectMatches(res.matches)
      setProjectRuleErrors(parsedRuleSet.ruleErrors)
      setProjectScanMeta(null)
    } catch (err) {
      setProjectScanError(errorMsg(err))
    } finally {
      setScanningProject(false)
    }
  }

  const exemptionYamlSuggestion = useMemo(() => {
    if (exemptions.length === 0) return ''
    const lines = ['exemptions:']
    for (const ex of exemptions) {
      lines.push(`  - rule_id: ${ex.rule_id}`)
      if (ex.file) lines.push(`    file: ${ex.file}`)
      if (ex.line !== undefined && ex.line !== null) lines.push(`    line: ${ex.line}`)
      lines.push(`    reason: "${ex.reason.replace(/"/g, '\\"')}"`)
    }
    return lines.join('\n')
  }, [exemptions])

  return (
    <section className="rule-studio-panel" aria-label={tr('Studio thử luật YAML AST')}>
      <header className="rule-studio-head">
        <div>
          <h3>{tr('Thử luật YAML AST')}</h3>
          <p className="muted small">
            {tr('Chạy kiểm chứng tĩnh trên cặp ví dụ dương/âm; chỉ xem và gợi ý ngoại lệ cục bộ, không thực thi JS.')}
          </p>
        </div>
        <div className="rule-studio-toolbar">
          <label className="small">
            {tr('Mẫu luật')}{' '}
            <select
              aria-label={tr('Chọn mẫu luật')}
              onChange={(e) => applyPreset(e.target.value)}
              defaultValue={initial.id}
            >
              {RULE_STUDIO_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
          </label>
          <label className="small">
            {tr('Nhóm')}{' '}
            <select
              aria-label={tr('Lọc theo nhóm luật')}
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as AstRuleCategory | 'all')}
            >
              <option value="all">{tr('Tất cả')}</option>
              <option value="sast">SAST</option>
              <option value="smell">{tr('Mùi mã')}</option>
              <option value="design">{tr('Thiết kế')}</option>
              <option value="custom">{tr('Tuỳ chỉnh')}</option>
            </select>
          </label>
          {hasProjectEvaluator && (
            <button
              type="button"
              disabled={(!parsedFirstRule?.pattern && typeof evaluateRulesApi !== 'function') || scanningProject}
              onClick={() => void scanProjectReadOnly()}
            >
              {scanningProject ? tr('Đang quét dự án…') : tr('Đối chiếu trên dự án (chỉ đọc)')}
            </button>
          )}
        </div>
      </header>

      <div className="rule-studio-stats small" role="status">
        <span>{tr('Luật hợp lệ: {n}', { n: result.rules_evaluated })}</span>
        <span> · {tr('Luật lỗi: {n}', { n: result.rules_failed })}</span>
        <span> · {tr('Phát hiện: {n}', { n: result.findings.length })}</span>
        <span> · {tr('Ngoại lệ: {n}', { n: result.exempted_findings.length })}</span>
      </div>

      {result.rule_errors.length > 0 && (
        <div className="rule-studio-errors" role="alert" aria-label={tr('Lỗi khai báo luật AST')}>
          <strong>{tr('Lỗi khai báo luật (rule_errors)')}</strong>
          <ul>
            {result.rule_errors.map((err) => (
              <li key={`${err.rule_id}:${err.error}`}>
                <code>{err.rule_id}</code>: {err.error}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="rule-studio-editors" style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
        <label className="rule-studio-field" style={fieldLabelStyle}>
          <span className="small" style={fieldCaptionStyle}>{tr('Định nghĩa luật YAML')}</span>
          <textarea
            aria-label={tr('Định nghĩa luật YAML')}
            rows={10}
            wrap="off"
            style={fieldTextareaStyle}
            value={yamlText}
            onChange={(e) => setYamlText(e.target.value)}
          />
        </label>
        <div className="rule-studio-examples" style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
          <label className="rule-studio-field" style={fieldLabelStyle}>
            <span className="small" style={fieldCaptionStyle}>{tr('Ví dụ dương (phải bắt lỗi)')}</span>
            <textarea
              aria-label={tr('Ví dụ dương')}
              rows={4}
              wrap="off"
              style={fieldTextareaStyle}
              value={positiveCode}
              onChange={(e) => setPositiveCode(e.target.value)}
            />
          </label>
          <label className="rule-studio-field" style={fieldLabelStyle}>
            <span className="small" style={fieldCaptionStyle}>{tr('Ví dụ âm (hợp lệ, không bắt nhầm)')}</span>
            <textarea
              aria-label={tr('Ví dụ âm')}
              rows={4}
              wrap="off"
              style={fieldTextareaStyle}
              value={negativeCode}
              onChange={(e) => setNegativeCode(e.target.value)}
            />
          </label>
        </div>
      </div>

      {(result.test_outcomes ?? []).length > 0 && (
        <div className="rule-studio-outcomes">
          <strong className="small">{tr('Kết quả cặp ví dụ')}</strong>
          <ul>
            {(result.test_outcomes ?? []).map((outcome) => (
              <li key={`${outcome.rule_id}:${outcome.case_name}`}>
                <span className={outcome.passed ? 'rule-pass' : 'rule-fail'}>
                  {outcome.passed ? '✓' : '✗'}
                </span>{' '}
                <code>{outcome.rule_id}</code> · {outcome.case_name} ({tr('khớp {n}', { n: outcome.actual_matches })})
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="rule-studio-findings">
        <strong className="small">{tr('Phát hiện áp dụng')} ({result.findings.length})</strong>
        {result.findings.length === 0 ? (
          <p className="muted small">{tr('Không có phát hiện chưa miễn trừ.')}</p>
        ) : (
          <ul>
            {result.findings.map((finding) => (
              <li key={`${finding.rule_id}:${finding.file}:${finding.line}:${finding.column}`}>
                <span>
                  <code>{finding.rule_id}</code> [{finding.severity}] {finding.file}:{finding.line}:{finding.column} — {finding.message}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setExemptionTarget({ rule_id: finding.rule_id, file: finding.file, line: finding.line })
                    setExemptionReason('')
                    setExemptionError(null)
                  }}
                >
                  {tr('Đánh dấu ngoại lệ')}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {exemptionTarget && (
        <div className="rule-studio-exemption-form" role="region" aria-label={tr('Thêm ngoại lệ có lý do')}>
          <strong className="small">
            {tr('Gợi ý ngoại lệ cho {rule} tại {file}:{line}', {
              rule: exemptionTarget.rule_id,
              file: exemptionTarget.file,
              line: exemptionTarget.line
            })}
          </strong>
          <input
            type="text"
            aria-label={tr('Lý do ngoại lệ')}
            placeholder={tr('Nhập lý do miễn trừ (bắt buộc)…')}
            value={exemptionReason}
            onChange={(e) => {
              setExemptionReason(e.target.value)
              if (exemptionError) setExemptionError(null)
            }}
          />
          {exemptionError && <p role="alert" className="editor-tool-error small">{msgText(exemptionError)}</p>}
          <div className="editor-tool-actions">
            <button type="button" onClick={() => setExemptionTarget(null)}>{tr('Huỷ')}</button>
            <button type="button" onClick={submitExemption}>{tr('Xác nhận ngoại lệ')}</button>
          </div>
        </div>
      )}

      {result.exempted_findings.length > 0 && (
        <div className="rule-studio-exempted">
          <strong className="small">{tr('Đã đánh dấu ngoại lệ (chỉ gợi ý cục bộ)')} ({result.exempted_findings.length})</strong>
          <ul>
            {result.exempted_findings.map((finding) => {
              const matching = exemptions.find(
                (e) => e.rule_id === finding.rule_id && e.file === finding.file && e.line === finding.line
              )
              return (
                <li key={`ex:${finding.rule_id}:${finding.file}:${finding.line}:${finding.column}`}>
                  <span>
                    <code>{finding.rule_id}</code> {finding.file}:{finding.line} — {tr('Lý do: {reason}', { reason: finding.exemption_reason ?? '' })}
                  </span>
                  {matching && (
                    <button type="button" onClick={() => removeExemption(matching.id)}>
                      {tr('Bỏ ngoại lệ')}
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
          {exemptionYamlSuggestion && (
            <pre className="small mono" aria-label={tr('YAML ngoại lệ gợi ý')}>
              {exemptionYamlSuggestion}
            </pre>
          )}
        </div>
      )}

      {projectScanError && (
        <p role="alert" className="editor-tool-error small">{msgText(projectScanError)}</p>
      )}
      {projectMatches && (
        <div className="rule-studio-project-matches">
          <strong className="small">{tr('Đối chiếu trên dự án')} ({projectMatches.length})</strong>
          {projectScanMeta && (
            <>
              <p className="muted small" role="status">
                {tr('Đã quét {files} tệp · {rules} luật hợp lệ · {failed} luật lỗi · {exempted} ngoại lệ', {
                  files: projectScanMeta.filesScanned,
                  rules: projectScanMeta.rulesEvaluated,
                  failed: projectScanMeta.rulesFailed,
                  exempted: projectScanMeta.exemptedCount
                })}
              </p>
              {projectScanMeta.testOutcomes.length > 0 && (
                <ul className="small">
                  {projectScanMeta.testOutcomes.map((tc) => (
                    <li key={`proj-tc:${tc.rule_id}:${tc.case_name}`}>
                      {tc.passed ? '✓' : '✗'} <code>{tc.rule_id}</code> · {tc.case_name} ({tc.actual_matches})
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          {projectRuleErrors.length > 0 && (
            <div className="rule-studio-errors" role="alert">
              <ul>
                {projectRuleErrors.map((err) => (
                  <li key={`proj-err:${err.rule_id}:${err.error}`}>
                    <code>{err.rule_id}</code>: {err.error}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <ul>
            {projectMatches.map((hit) => (
              <li key={`proj:${hit.rule_id ?? ''}:${hit.file}:${hit.line}:${hit.column}`}>
                {onOpenLocation ? (
                  <button type="button" onClick={() => onOpenLocation(hit.file, hit.line, hit.column)}>
                    {hit.rule_id ? `[${hit.rule_id}] ` : ''}{hit.file}:{hit.line}:{hit.column} — {hit.text}
                  </button>
                ) : (
                  <span>{hit.rule_id ? `[${hit.rule_id}] ` : ''}{hit.file}:{hit.line}:{hit.column} — {hit.text}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
