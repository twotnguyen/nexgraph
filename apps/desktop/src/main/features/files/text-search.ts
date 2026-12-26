import { posix } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { TextSearchQuery, TextSearchResult, TextReplaceResult } from '@nexgraph/contracts/api'
import { AgentFileScope } from '../agent/file-scope'
import { isProtectedRel, readProjectFile, writeProjectFile } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'

/** Thư mục sinh ra, không tìm trong đó (cùng danh sách với ô tìm tệp ⌘P). */
export const GENERATED_DIRS = ['.git/', '.nexgraph/', '.venv/', 'dist/', '.next/', '.cache/', '.turbo/', '__pycache__/']
const MAX_BYTES = 32 * 1024 * 1024
const MAX_MATCHES = 2_000

type WorkerInput = { mode: 'search' | 'replace'; files: { path: string; text: string }[]; query: TextSearchQuery; replacement?: string; limit: number }
type WorkerOutput = { invalid?: true; result?: TextSearchResult; replaced?: { path: string; text: string; count: number }[] }

// Chạy trong worker: regex do người dùng gõ có thể chạy rất lâu, không được chặn main.
function runInWorker(): void {
  const { parentPort, workerData } = require('node:worker_threads') as typeof import('node:worker_threads')
  const { mode, files, query, replacement, limit } = workerData as WorkerInput
  let regex: RegExp
  try {
    const source = query.regex ? query.query : query.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    regex = new RegExp(query.wholeWord ? `\\b(?:${source})\\b` : source, `g${query.caseSensitive ? '' : 'i'}mu`)
  } catch {
    parentPort?.postMessage({ invalid: true })
    return
  }
  if (mode === 'replace') {
    const template = replacement ?? ''
    const expandTemplate = (
      match: string,
      captures: (string | undefined)[],
      offset: number,
      whole: string,
      groups: Record<string, string | undefined> | undefined
    ): string => {
      if (!query.regex) return template
      return template.replace(/\$(?:\$|&|`|'|<([^>]+)>|(\d{1,2}))/g, (token, groupName?: string, indexStr?: string) => {
        if (token === '$$') return '$'
        if (token === '$&') return match
        if (token === '$`') return whole.slice(0, offset)
        if (token === "$'") return whole.slice(offset + match.length)
        if (groupName !== undefined) return groups && groupName in groups ? (groups[groupName] ?? '') : token
        if (indexStr !== undefined) {
          const n = Number(indexStr)
          if (n >= 1 && n <= captures.length) return captures[n - 1] ?? ''
          if (indexStr.length === 2) {
            const first = Number(indexStr[0])
            if (first >= 1 && first <= captures.length) return `${captures[first - 1] ?? ''}${indexStr[1]}`
          }
        }
        return token
      })
    }
    const replaced: { path: string; text: string; count: number }[] = []
    for (const file of files) {
      let count = 0
      regex.lastIndex = 0
      const nextText = file.text.replace(regex, (...args: unknown[]) => {
        const match = args[0] as string
        // Bỏ khớp rỗng giống chế độ search để hai chế độ luôn nhất quán 1-1.
        if (match.length === 0) return match
        count++
        const last = args[args.length - 1]
        const hasGroups = typeof last === 'object' && last !== null
        const groups = hasGroups ? (last as Record<string, string | undefined>) : undefined
        const whole = args[args.length - (hasGroups ? 2 : 1)] as string
        const offset = args[args.length - (hasGroups ? 3 : 2)] as number
        const captures = args.slice(1, args.length - (hasGroups ? 3 : 2)) as (string | undefined)[]
        return expandTemplate(match, captures, offset, whole, groups)
      })
      if (count) replaced.push({ path: file.path, text: nextText, count })
    }
    parentPort?.postMessage({ replaced })
    return
  }
  const out: TextSearchResult = { files: [], truncated: false }
  let total = 0
  for (const file of files) {
    const matches: TextSearchResult['files'][number]['matches'] = []
    const lines = file.text.split('\n')
    for (const [index, line] of lines.entries()) {
      regex.lastIndex = 0
      for (let m = regex.exec(line); m; m = regex.exec(line)) {
        if (m[0].length === 0) { regex.lastIndex++; continue }
        if (total >= limit) { out.truncated = true; break }
        total++
        matches.push({ line: index + 1, column: m.index + 1, length: m[0].length, preview: line.length > 300 ? line.slice(Math.max(0, m.index - 100), m.index + 200) : line, previewStart: line.length > 300 ? Math.max(0, m.index - 100) : 0 })
      }
      if (out.truncated) break
    }
    if (matches.length) out.files.push({ file: file.path, matches })
    if (out.truncated) break
  }
  parentPort?.postMessage({ result: out })
}

function inWorker(input: WorkerInput): Promise<WorkerOutput> {
  const worker = new Worker(`(${runInWorker.toString()})()`, { eval: true, workerData: input, env: {}, resourceLimits: { maxOldGenerationSizeMb: 512 } })
  // tsconfig chưa có lib es2024 (Promise.withResolvers).
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { void worker.terminate(); reject(new UserError('timeout', 'Tìm kiếm quá lâu, hãy thu hẹp mẫu hoặc phạm vi')) }, 5_000)
    worker.once('message', (data: WorkerOutput) => { clearTimeout(timer); void worker.terminate(); resolve(data) })
    worker.once('error', (error) => { clearTimeout(timer); reject(error) })
  })
}

const globs = (value: string | undefined) => (value ?? '').split(',').map((g) => g.trim().replace(/\\/g, '/')).filter(Boolean)
const matches = (path: string, glob: string) => posix.matchesGlob(path, glob.includes('/') ? glob : `**/${glob}`)

/** Đọc mọi tệp văn bản trong phạm vi (theo .gitignore, bỏ thư mục sinh ra và tệp được bảo vệ, lọc include/exclude). */
async function collect(root: string, query: TextSearchQuery, only?: Set<string>): Promise<{ files: { path: string; text: string }[]; truncated: boolean }> {
  const scope = new AgentFileScope(root, GENERATED_DIRS)
  const include = globs(query.include)
  const exclude = globs(query.exclude)
  const files: { path: string; text: string }[] = []
  let bytes = 0
  let truncated = false
  const limitState = { limited: false }
  for await (const entry of scope.entries(scope.entry('.'), true, limitState)) {
    const path = entry.relative
    if (entry.directory || isProtectedRel(path) || (only && !only.has(path))) continue
    if (include.length && !include.some((g) => matches(path, g))) continue
    if (exclude.some((g) => matches(path, g))) continue
    try {
      const data = scope.bytes(entry)
      if (data.includes(0)) continue
      if (bytes + data.length > MAX_BYTES) {
        truncated = true
        continue
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/\r\n?/g, '\n')
      bytes += data.length
      files.push({ path, text })
    } catch {
      // Không phải UTF-8 hoặc vừa đổi: bỏ qua.
    }
  }
  return { files, truncated: truncated || limitState.limited }
}

const invalid = () => new UserError('bad_param', 'Biểu thức chính quy không hợp lệ')

export async function searchText(root: string, query: TextSearchQuery): Promise<TextSearchResult> {
  if (!query.query) return { files: [], truncated: false }
  const collected = await collect(root, query)
  const out = await inWorker({ mode: 'search', files: collected.files, query, limit: MAX_MATCHES })
  if (out.invalid || !out.result) throw invalid()
  return { ...out.result, truncated: out.result.truncated || collected.truncated }
}

/** Thay trong các tệp được chọn; mỗi tệp ghi nguyên tử với phiên bản vừa đọc, tệp đổi giữa chừng thì bỏ qua. */
export async function replaceText(root: string, query: TextSearchQuery, replacement: string, files: string[]): Promise<TextReplaceResult> {
  const wanted = new Set(files.map((f) => f.replace(/\\/g, '/')))
  const collected = await collect(root, query, wanted)
  const out = await inWorker({ mode: 'replace', files: collected.files, query, replacement, limit: MAX_MATCHES })
  if (out.invalid || !out.replaced) throw invalid()
  const result: TextReplaceResult = { files: 0, replacements: 0, skipped: [] }
  for (const item of out.replaced) {
    try {
      const disk = await readProjectFile(root, item.path)
      if (disk.readOnly || disk.text.replace(/\r\n?/g, '\n') === item.text) { result.skipped.push(item.path); continue }
      await writeProjectFile(root, item.path, item.text, { eol: disk.eol, bom: disk.bom, expectedVersion: disk.version })
      result.files++
      result.replacements += item.count
    } catch {
      result.skipped.push(item.path)
    }
  }
  return result
}
