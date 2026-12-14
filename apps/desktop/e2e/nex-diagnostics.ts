import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Chẩn đoán lỗi khởi động sidecar Nex CHỈ cho E2E (không đụng mã production). Nguyên tắc: không bao giờ in stderr thô.
 * Chỉ xuất: loại lỗi (category) suy ra từ stderr, exit code, signal, thời gian sống và số byte stderr.
 */

export type NexFailureCategory =
  | 'sqlite-locked-or-migration'
  | 'permission'
  | 'port-in-use'
  | 'missing-file'
  | 'config-invalid'
  | 'plugin'
  | 'network'
  | 'crash-or-oom'
  | 'empty-stderr'
  | 'unclassified'

const CATEGORY_RULES: ReadonlyArray<readonly [Exclude<NexFailureCategory, 'empty-stderr' | 'unclassified'>, RegExp]> = [
  ['sqlite-locked-or-migration', /database is locked|sqlite_busy|sqlite|migrat|drizzle|database disk image/i],
  ['port-in-use', /eaddrinuse|address already in use/i],
  ['permission', /eacces|eperm|permission denied|operation not permitted/i],
  ['missing-file', /enoent|no such file|cannot find (?:module|file)/i],
  ['plugin', /plugin/i],
  ['config-invalid', /config|invalid|unexpected token|zod|schema|json|parse/i],
  ['network', /enotfound|econnrefused|etimedout|fetch failed|getaddrinfo/i],
  ['crash-or-oom', /out of memory|segmentation|panic|illegal instruction|fatal error|stack overflow/i]
]

/** Phân loại stderr thành MỘT nhãn cố định; không trả lại bất kỳ ký tự nào của stderr. */
export function classifyNexFailure(stderr: string): NexFailureCategory {
  if (!stderr.trim()) return 'empty-stderr'
  for (const [category, pattern] of CATEGORY_RULES) if (pattern.test(stderr)) return category
  return 'unclassified'
}

export type NexChildReport = {
  pid: number
  exitCode: number | null
  signal: string | null
  lifetimeMs: number | null
  stderrBytes: number
  category: NexFailureCategory
}

export const formatNexChildReport = (r: NexChildReport): string =>
  `pid=${r.pid} exit=${r.exitCode ?? 'chưa thoát/bị kill'} signal=${r.signal ?? 'none'} sống=${r.lifetimeMs ?? '?'}ms stderr=${r.stderrBytes}B loại=${r.category}`

/**
 * Mã wrapper (CommonJS) đặt thay `NEX_OPENCODE_BIN`: chạy ĐÚNG binary thật với cùng argv/env mà app truyền,
 * chuyển tiếp stdout/stderr nguyên vẹn, giữ đuôi stderr (≤ 64 KiB) CHỈ trong bộ nhớ của wrapper để phân loại,
 * rồi khi con đóng (sự kiện `close`, pipe đã xả hết) chỉ ghi JSON đã sanitize {pid, code, signal, lifetimeMs,
 * stderrBytes, category}. Không bao giờ ghi stderr thô ra đĩa. Không đổi hành vi của binary.
 */
export function nexWrapperSource(shebang: string, realBin: string, diagDir: string): string {
  const rules = JSON.stringify(CATEGORY_RULES.map(([category, pattern]) => [category, pattern.source, pattern.flags]))
  return `${shebang}
'use strict'
const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const REAL = ${JSON.stringify(realBin)}
const DIR = ${JSON.stringify(diagDir)}
const RULES = ${rules}.map(([category, source, flags]) => [category, new RegExp(source, flags)])
const LIMIT = 65536
const startedAt = Date.now()
let tail = Buffer.alloc(0)
let stderrBytes = 0
let done = false
const classify = (text) => {
  if (!text.trim()) return 'empty-stderr'
  for (const [category, pattern] of RULES) if (pattern.test(text)) return category
  return 'unclassified'
}
const child = spawn(REAL, process.argv.slice(2), { stdio: ['ignore', 'pipe', 'pipe'], env: process.env, windowsHide: true })
child.stdout.on('data', (c) => { process.stdout.write(c) })
child.stderr.on('data', (c) => {
  process.stderr.write(c)
  stderrBytes += c.length
  tail = Buffer.concat([tail, c])
  if (tail.length > LIMIT) tail = tail.subarray(tail.length - LIMIT)
})
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => {
  try { child.kill(s) } catch {}
  // Con không đóng kịp thì wrapper tự thoát (qua finish, có done-guard) để không mồ côi giữ pipe/port/SQLite.
  setTimeout(() => finish(null, s), 1500).unref()
})
const finish = (code, signal) => {
  if (done) return
  done = true
  const category = classify(tail.toString('utf8'))
  try { writeFileSync(join(DIR, 'exit-' + process.pid + '.json'), JSON.stringify({ pid: process.pid, code, signal, lifetimeMs: Date.now() - startedAt, stderrBytes, category })) } catch {}
  process.exit(code === null ? 1 : code)
}
child.on('error', () => finish(127, null))
child.on('close', (code, signal) => finish(code, signal))
`
}

/** Ghi wrapper thực thi được (POSIX). Trả null nếu không hỗ trợ (Windows không spawn được script không phải .exe). */
export function installNexWrapper(diagDir: string, realBin: string, nodePath: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'win32') return null
  const shebang = /\s/.test(nodePath) ? '#!/usr/bin/env node' : `#!${nodePath}`
  const file = join(diagDir, 'opencode')
  writeFileSync(file, nexWrapperSource(shebang, realBin, diagDir), { mode: 0o755 })
  chmodSync(file, 0o755)
  return file
}

/** Đọc báo cáo đã sanitize của mọi tiến trình Nex mà wrapper đã bao. Không ném lỗi nếu thiếu thư mục/tệp hỏng. */
export function readNexChildReports(diagDir: string | null): NexChildReport[] {
  if (!diagDir || !existsSync(diagDir)) return []
  const pids = new Set<number>()
  for (const name of readdirSync(diagDir)) {
    const m = /^exit-(\d+)\.json$/.exec(name)
    if (m) pids.add(Number(m[1]))
  }
  const known = new Set<string>([...CATEGORY_RULES.map(([category]) => category), 'empty-stderr', 'unclassified'])
  return [...pids].sort((a, b) => a - b).map((pid) => {
    let exit: { code?: number | null; signal?: string | null; lifetimeMs?: number; stderrBytes?: number; category?: string } = {}
    try { exit = JSON.parse(readFileSync(join(diagDir, `exit-${pid}.json`), 'utf8')) } catch { /* chưa thoát hoặc bị kill */ }
    return {
      pid,
      exitCode: typeof exit.code === 'number' ? exit.code : null,
      signal: typeof exit.signal === 'string' ? exit.signal : null,
      lifetimeMs: typeof exit.lifetimeMs === 'number' ? exit.lifetimeMs : null,
      stderrBytes: typeof exit.stderrBytes === 'number' ? exit.stderrBytes : 0,
      category: typeof exit.category === 'string' && known.has(exit.category) ? (exit.category as NexFailureCategory) : classifyNexFailure('')
    }
  })
}

/**
 * Alert Trợ lý AI chỉ tính là lỗi KHỞI ĐỘNG khi: (1) mới xuất hiện so với ảnh chụp trước lúc gửi, (2) không phải
 * thông báo từ chối thao tác có chủ đích của kịch bản, (3) khớp thông báo lỗi tiến trình Nex.
 */
const NEX_STARTUP_ERROR = /Tiến trình Nex|Không chạy được tiến trình Nex|Đã dừng tiến trình Nex|runtime Nex/i
const EXPECTED_REJECTION = /Đã từ chối thao tác/i

export function newStartupErrors(current: readonly string[], baseline: readonly string[] = []): string[] {
  return current.filter((text) => !baseline.includes(text) && !EXPECTED_REJECTION.test(text) && NEX_STARTUP_ERROR.test(text))
}
