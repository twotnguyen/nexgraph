import type { IndexOptions, WhisperModelName } from '@nexgraph/contracts/graph-types'
import { readJson, writeJson } from '../../platform/settings'

/** Lựa chọn của hộp thoại Index được nhớ theo dự án; `force` và `subdir` là của một lần chạy nên không dính. */
const STICKY = [
  'exclude',
  'policyExclude',
  'includeGlobs',
  'includeDocs',
  'includeMedia',
  'includeImages',
  'includeConfig',
  'graphifyCompat',
  'workers',
  'whisperModel',
  'precisionMode',
  'existingScipPath',
  'scipFallbackToStandard'
] as const
type Sticky = Pick<IndexOptions, (typeof STICKY)[number]>
const WHISPER_MODELS = new Set<WhisperModelName>(['tiny', 'base', 'small', 'medium', 'large-v3'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const isSticky = (key: string): key is (typeof STICKY)[number] => (STICKY as readonly string[]).includes(key)
const isSafePid = (pid: string): boolean => typeof pid === 'string' && pid.length > 0 && !FORBIDDEN_KEYS.has(pid)

/** Kiểu đúng của từng trường nhớ; tệp hỏng tay/sai phiên bản chỉ mất đúng trường đó (review-50 M2). */
const wellTyped = (key: (typeof STICKY)[number], value: unknown): boolean => {
  if (key === 'exclude' || key === 'policyExclude' || key === 'includeGlobs') {
    return Array.isArray(value) && value.every((item) => typeof item === 'string')
  }
  if (key === 'workers') return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 64
  if (key === 'whisperModel') return typeof value === 'string' && WHISPER_MODELS.has(value as WhisperModelName)
  if (key === 'precisionMode') return value === 'standard' || value === 'scip'
  if (key === 'existingScipPath') return typeof value === 'string'
  return typeof value === 'boolean'
}

const clean = (opts: IndexOptions | undefined): IndexOptions => {
  if (!opts) return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(opts)) if (value !== undefined) out[key] = value
  return out as IndexOptions
}

/**
 * Nhớ lựa chọn lập chỉ mục theo dự án (A3 #7): "Index lại" chỉ gửi `{}` nên nếu không nhớ,
 * engine rơi về mặc định và tài liệu/nguồn đã bật biến mất khỏi graph.
 * Nguồn bổ sung (W11) do `IndexSourceStore` giữ; ở đây chỉ các cờ của hộp thoại.
 */
export class IndexOptionsStore {
  constructor(private readonly file: string) {}

  remembered(pid: string): Sticky | null {
    if (!isSafePid(pid)) return null
    const all = readJson(this.file)
    if (!Object.hasOwn(all, pid)) return null
    const entry = all[pid]
    if (!entry || typeof entry !== 'object') return null
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
      if (isSticky(key) && value !== undefined && wellTyped(key, value)) out[key] = value
    }
    return Object.keys(out).length > 0 ? (out as Sticky) : null
  }

  forget(pid: string): void {
    if (!isSafePid(pid)) return
    const all = readJson(this.file)
    if (!Object.hasOwn(all, pid)) return
    delete all[pid]
    writeJson(this.file, all)
  }

  /** Ghi phần lựa chọn được gửi tường minh rồi trả `opts` đã trộn với bản nhớ (bản gửi thắng). */
  resolve(pid: string, opts?: IndexOptions): IndexOptions | undefined {
    if (!isSafePid(pid)) return opts
    const given = clean(opts)
    const rawEntries = Object.entries(given).filter(([key]) => isSticky(key))
    const saved = this.remembered(pid)
    const nextSaved: Record<string, unknown> = { ...(saved ?? {}) }
    const nextGiven: Record<string, unknown> = { ...given }
    let dirty = false
    for (const [key, value] of rawEntries) {
      dirty = true
      // Cho phép người dùng xoá `workers` (gửi 0 hoặc null) hoặc tắt `existingScipPath` (gửi rỗng/null).
      if (key === 'workers' && (value === null || value === 0)) {
        delete nextSaved.workers
        delete nextGiven.workers
      } else if (key === 'existingScipPath' && (value === null || value === '')) {
        delete nextSaved.existingScipPath
        delete nextGiven.existingScipPath
      } else if (value === null) {
        delete nextSaved[key]
        delete nextGiven[key]
      } else if (wellTyped(key as (typeof STICKY)[number], value)) {
        nextSaved[key] = value
      }
    }
    if (dirty) {
      writeJson(this.file, { ...readJson(this.file), [pid]: nextSaved })
    }
    if (!saved && !dirty) return opts
    const merged = { ...nextSaved, ...nextGiven }
    return Object.keys(merged).length > 0 ? (merged as IndexOptions) : {}
  }
}
