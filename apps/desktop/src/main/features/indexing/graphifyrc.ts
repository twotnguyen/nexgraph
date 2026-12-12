import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { GraphifyRcConfig } from '@nexgraph/contracts/graph-types'
import { resolveInside } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'

export const GRAPHIFYRC_FILENAME = '.graphifyrc'

const EXT_KEY_RE = /^\.?[A-Za-z0-9_+-]{1,16}$/
const LANG_VAL_RE = /^\.?[A-Za-z0-9_+#.-]{1,32}$/
const BOOL_MAP: Readonly<Record<string, boolean>> = {
  true: true, '1': true, yes: true, on: true,
  false: false, '0': false, no: false, off: false
}

const normalizeExtKey = (raw: string): string => {
  const trimmed = raw.trim().toLowerCase()
  return trimmed.startsWith('.') ? trimmed.slice(1) : trimmed
}

/**
 * Đọc nội dung `.graphifyrc` (định dạng `key=value`, bỏ qua chú thích `#` và dòng trống, hỗ trợ UTF-8 BOM).
 * Trả đủ 5 khoá chuẩn CH-07 / CH-19: `languages` (`language.<ext>`), `viz_node_limit`, `query_budget`,
 * `query_depth`, `demote_docs` (chấp nhận bí danh `query_demote_docs`).
 */
export function parseGraphifyRc(text: string): GraphifyRcConfig {
  const config: GraphifyRcConfig = { languages: {} }
  const clean = text.replace(/^\uFEFF/, '')
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
    if (key === 'viz_node_limit') {
      const n = Number(val)
      if (Number.isInteger(n) && n >= 0) config.viz_node_limit = n
    } else if (key === 'query_budget') {
      const n = Number(val)
      if (Number.isInteger(n) && n >= 1) config.query_budget = n
    } else if (key === 'query_depth') {
      const n = Number(val)
      if (Number.isInteger(n) && n >= 1 && n <= 6) config.query_depth = n
    } else if (key === 'demote_docs' || key === 'query_demote_docs') {
      const flag = BOOL_MAP[val.toLowerCase()]
      if (flag !== undefined) config.demote_docs = flag
    } else if (key.startsWith('language.')) {
      const ext = normalizeExtKey(key.slice('language.'.length))
      if (ext && EXT_KEY_RE.test(ext) && val && LANG_VAL_RE.test(val)) {
        config.languages[ext] = val.toLowerCase()
      }
    }
  }
  return config
}

/** Kiểm chứng & chuẩn hoá cấu hình `.graphifyrc` trước khi ghi. */
export function validateGraphifyRc(input: unknown): GraphifyRcConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new UserError('bad_param', 'Cấu hình .graphifyrc không hợp lệ.')
  }
  const raw = input as Record<string, unknown>
  const out: GraphifyRcConfig = { languages: {} }
  if (raw.viz_node_limit !== undefined && raw.viz_node_limit !== null) {
    if (typeof raw.viz_node_limit !== 'number' || !Number.isInteger(raw.viz_node_limit) || raw.viz_node_limit < 0 || raw.viz_node_limit > 1_000_000) {
      throw new UserError('bad_param', 'viz_node_limit phải là số nguyên không âm (0–1.000.000).')
    }
    out.viz_node_limit = raw.viz_node_limit
  }
  if (raw.query_budget !== undefined && raw.query_budget !== null) {
    if (typeof raw.query_budget !== 'number' || !Number.isInteger(raw.query_budget) || raw.query_budget < 1 || raw.query_budget > 1_000_000) {
      throw new UserError('bad_param', 'query_budget phải là số nguyên dương (1–1.000.000).')
    }
    out.query_budget = raw.query_budget
  }
  if (raw.query_depth !== undefined && raw.query_depth !== null) {
    if (typeof raw.query_depth !== 'number' || !Number.isInteger(raw.query_depth) || raw.query_depth < 1 || raw.query_depth > 6) {
      throw new UserError('bad_param', 'query_depth phải là số nguyên từ 1 đến 6.')
    }
    out.query_depth = raw.query_depth
  }
  if (raw.demote_docs !== undefined && raw.demote_docs !== null) {
    if (typeof raw.demote_docs !== 'boolean') {
      throw new UserError('bad_param', 'demote_docs phải là giá trị đúng/sai.')
    }
    out.demote_docs = raw.demote_docs
  }
  if (raw.languages !== undefined && raw.languages !== null) {
    if (typeof raw.languages !== 'object' || Array.isArray(raw.languages)) {
      throw new UserError('bad_param', 'Danh sách ánh xạ ngôn ngữ không hợp lệ.')
    }
    const entries = Object.entries(raw.languages as Record<string, unknown>)
    if (entries.length > 64) {
      throw new UserError('bad_param', 'Quá nhiều ánh xạ ngôn ngữ trong .graphifyrc (tối đa 64).')
    }
    for (const [k, v] of entries) {
      const ext = normalizeExtKey(k)
      if (!ext || !EXT_KEY_RE.test(ext)) {
        throw new UserError('bad_param', `Phần mở rộng không hợp lệ: ${k}`)
      }
      if (typeof v !== 'string' || !v.trim() || !LANG_VAL_RE.test(v.trim())) {
        throw new UserError('bad_param', `Ngôn ngữ đích không hợp lệ cho .${ext}`)
      }
      out.languages[ext] = v.trim().toLowerCase()
    }
  }
  return out
}

const KNOWN_KEY = (key: string): boolean =>
  key === 'viz_node_limit'
  || key === 'query_budget'
  || key === 'query_depth'
  || key === 'demote_docs'
  || key === 'query_demote_docs'
  || key.startsWith('language.')

/**
 * Tuần tự hoá `.graphifyrc` gọn sạch, giữ nguyên các chú thích và khoá tuỳ biến không thuộc 5 khoá chuẩn.
 */
export function serializeGraphifyRc(config: GraphifyRcConfig, existingText?: string | null): string {
  const valid = validateGraphifyRc(config)
  const preserved: string[] = []
  if (existingText) {
    for (const rawLine of existingText.replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      if (trimmed.startsWith('#')) {
        preserved.push(rawLine)
        continue
      }
      const eq = trimmed.indexOf('=')
      if (eq > 0 && KNOWN_KEY(trimmed.slice(0, eq).trim())) continue
      preserved.push(rawLine)
    }
  }
  const managed: string[] = []
  if (valid.viz_node_limit !== undefined && valid.viz_node_limit !== null) {
    managed.push(`viz_node_limit=${valid.viz_node_limit}`)
  }
  if (valid.query_budget !== undefined && valid.query_budget !== null) {
    managed.push(`query_budget=${valid.query_budget}`)
  }
  if (valid.query_depth !== undefined && valid.query_depth !== null) {
    managed.push(`query_depth=${valid.query_depth}`)
  }
  if (valid.demote_docs !== undefined && valid.demote_docs !== null) {
    managed.push(`demote_docs=${valid.demote_docs ? 'true' : 'false'}`)
  }
  for (const ext of Object.keys(valid.languages).sort()) {
    managed.push(`language.${ext}=${valid.languages[ext]}`)
  }
  const all = [...preserved, ...managed]
  return all.length > 0 ? `${all.join('\n')}\n` : ''
}

/** Đọc `.graphifyrc` an toàn qua `resolveInside` (chặn symlink / thoát khỏi gốc dự án). */
export function readProjectGraphifyRc(root: string): GraphifyRcConfig {
  const target = resolveInside(root, GRAPHIFYRC_FILENAME)
  if (!existsSync(target)) return { languages: {} }
  const st = lstatSync(target)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new UserError('outside_project', 'Tệp .graphifyrc không hợp lệ hoặc là symlink.')
  }
  return parseGraphifyRc(readFileSync(target, 'utf8'))
}

/** Ghi `.graphifyrc` nguyên tử an toàn qua `resolveInside` (chặn symlink / TOCTOU cơ bản). */
export function writeProjectGraphifyRc(root: string, config: GraphifyRcConfig): GraphifyRcConfig {
  const validated = validateGraphifyRc(config)
  const target = resolveInside(root, GRAPHIFYRC_FILENAME)
  let existing: string | null = null
  if (existsSync(target)) {
    const st = lstatSync(target)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new UserError('outside_project', 'Tệp .graphifyrc không hợp lệ hoặc là symlink.')
    }
    existing = readFileSync(target, 'utf8')
  }
  const content = serializeGraphifyRc(validated, existing)
  const tmp = join(dirname(target), `.graphifyrc.${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' })
    if (resolveInside(root, GRAPHIFYRC_FILENAME) !== target) {
      throw new UserError('outside_project', 'Đường dẫn .graphifyrc đã thay đổi trong lúc ghi.')
    }
    renameSync(tmp, target)
  } catch (err) {
    try { unlinkSync(tmp) } catch { /* đã xoá hoặc chưa tạo */ }
    throw err
  }
  return validated
}
