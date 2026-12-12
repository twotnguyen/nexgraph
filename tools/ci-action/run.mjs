#!/usr/bin/env node
// Reusable GitHub Action: phân tích NexGraph cho pull request và đăng/cập nhật một comment.
//
// Chỉ Node builtins + fetch toàn cục. Các lệnh CLI được gọi là lệnh THẬT của thin CLI
// `nexgraph` (engine/src/nexgraph_engine/interfaces/cli.py, entrypoint trong engine/pyproject.toml):
//   index . --json                    -> JSON một dòng {status, project, graph_db, files, nodes, ...}
//   diagnose . --json                 -> JSON một dòng {status, files, nodes, edges, stale, warnings, ...}
//   impact <tệp> --project . --json   -> JSON một đối tượng (vùng ảnh hưởng ngược của nút/tệp)
// CLI không có lệnh riêng cho "test gaps" hay "stale docs": dữ kiện nằm trong JSON của
// `impact` không-đích (tests/test_gaps) và `diagnose` (stale/warnings), nên action ghi rõ
// "không áp dụng" cho mục đó thay vì giả lập lệnh.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const COMMENT_MARKER = '<!-- nexgraph-action -->'
const CAP_BYTES = 64 * 1024
const DEFAULT_TIMEOUT_MS = 60_000
const MAX_IMPACT_FILES = 10
const MAX_LISTED_FILES = 100
// Nhánh/tag/ref đơn giản: chữ số/chữ mở đầu, rồi chữ, số, `.` `_` `-` `/`. Chặn mọi ký tự
// shell/chọn phương án (`;`, khoảng trắng, `$`, backtick, `..` để lẩn phạm vi...).
const BASE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/]*$/

export function isValidBaseRef(ref) {
  return (
    typeof ref === 'string' &&
    ref.length > 0 &&
    ref.length <= 255 &&
    BASE_REF_RE.test(ref) &&
    !ref.includes('..') &&
    !ref.includes('//') &&
    !ref.endsWith('/') &&
    !ref.endsWith('.')
  )
}

function firstLine(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
}

/** Chạy tiến trình không qua shell, thu stdout/stderr (cap từng luồng), timeout thì kill. */
function runProcess(command, argv, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, cap = CAP_BYTES, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, argv, { cwd, env: env || process.env, shell: false })
    const chunks = { stdout: [], stderr: [] }
    const sizes = { stdout: 0, stderr: 0 }
    let truncated = false
    let timedOut = false
    let settled = false
    const collect = (key) => (data) => {
      if (sizes[key] + data.length > cap) {
        const room = cap - sizes[key]
        if (room > 0) chunks[key].push(data.subarray(0, room))
        truncated = true
      } else {
        chunks[key].push(data)
        sizes[key] += data.length
      }
    }
    child.stdout.on('data', collect('stdout'))
    child.stderr.on('data', collect('stderr'))
    let killTimer = null
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000)
    }, timeoutMs)
    const finish = (code, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      resolve({
        code,
        stdout: Buffer.concat(chunks.stdout).toString('utf8'),
        stderr: Buffer.concat(chunks.stderr).toString('utf8'),
        timedOut,
        truncated,
        ...(error ? { error } : {}),
      })
    }
    child.on('error', (err) => finish(null, err.message))
    child.on('close', (code) => finish(timedOut ? null : code))
  })
}

/**
 * Tệp đổi so với `baseRef` trong kho git tại `cwd` (`git diff --name-only <baseRef>`).
 * baseRef validate bằng regex trước khi vào argv; lỗi git thì throw để main ghi chú.
 */
export async function changedFiles(baseRef, cwd = process.cwd()) {
  if (!isValidBaseRef(baseRef)) {
    throw new TypeError(`base ref không hợp lệ: ${baseRef}`)
  }
  const res = await runProcess('git', ['diff', '--name-only', '--no-ext-diff', baseRef], {
    cwd,
    timeoutMs: 30_000,
    cap: 1024 * 1024,
  })
  if (res.error) throw new Error(`git diff: ${res.error}`)
  if (res.code !== 0) {
    throw new Error(`git diff exit ${res.code}: ${firstLine(res.stderr) || firstLine(res.stdout)}`)
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

/**
 * Chạy thin CLI `nexgraph`. Ưu tiên: `cliBin` (env NEXGRAPH_CLI_BIN) — nếu trỏ tới tệp .js/.mjs/.cjs
 * thì chạy qua `node` hiện tại; không thì `uv run --project <cliDir> nexgraph` khi có cliDir;
 * cuối cùng là binary `nexgraph` trên PATH. Không throw vì exit code: trả {code, stdout, stderr,...}.
 */
export async function runCli(args, { cliBin, cliDir, cwd = process.cwd(), timeoutMs = DEFAULT_TIMEOUT_MS, env } = {}) {
  const environ = env || process.env
  const bin = cliBin ?? environ.NEXGRAPH_CLI_BIN ?? ''
  const dir = cliDir ?? environ.INPUT_CLI_DIR ?? ''
  if (bin) {
    if (/\.(?:m|c)?js$/i.test(bin)) {
      return runProcess(process.execPath, [bin, ...args], { cwd, timeoutMs, env: environ })
    }
    return runProcess(bin, args, { cwd, timeoutMs, env: environ })
  }
  if (dir) {
    return runProcess('uv', ['run', '--project', dir, 'nexgraph', ...args], { cwd, timeoutMs, env: environ })
  }
  return runProcess('nexgraph', args, { cwd, timeoutMs, env: environ })
}

export function composeComment({ title, sections = [], marker = COMMENT_MARKER } = {}) {
  const lines = [marker, '']
  if (title) lines.push(`## ${title}`, '')
  for (const section of sections) {
    const body = String(section.body || '').trim()
    if (!body) continue
    lines.push(`### ${section.heading}`, '', body, '')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
}

async function assertOk(res, what) {
  if (res.ok) return
  let detail = ''
  try {
    detail = firstLine(await res.text())
  } catch {
    detail = ''
  }
  throw new Error(`${what} thất bại (HTTP ${res.status})${detail ? `: ${detail}` : ''}`)
}

/** Tìm comment cũ chứa marker trên PR rồi PATCH, chưa có thì POST mới. */
export async function postOrUpdateComment({
  apiBase = 'https://api.github.com',
  repo,
  prNumber,
  token,
  body,
  fetchFn = globalThis.fetch,
  marker = COMMENT_MARKER,
} = {}) {
  const base = `${String(apiBase).replace(/\/+$/, '')}/repos/${repo}`
  const headers = ghHeaders(token)
  const listRes = await fetchFn(`${base}/issues/${prNumber}/comments?per_page=100`, { headers })
  await assertOk(listRes, 'GET comments')
  const comments = await listRes.json()
  const existing = Array.isArray(comments)
    ? comments.find((c) => typeof c?.body === 'string' && c.body.includes(marker))
    : undefined
  if (existing) {
    const res = await fetchFn(`${base}/issues/comments/${existing.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ body }),
    })
    await assertOk(res, 'PATCH comment')
    return { action: 'updated', id: existing.id }
  }
  const res = await fetchFn(`${base}/issues/${prNumber}/comments`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body }),
  })
  await assertOk(res, 'POST comment')
  let id
  try {
    id = (await res.json())?.id
  } catch {
    id = undefined
  }
  return { action: 'created', id }
}

function parseJson(text) {
  try {
    return JSON.parse(String(text).trim())
  } catch {
    return null
  }
}

function cliErrorLine(res) {
  if (res.error) return res.error
  if (res.timedOut) return 'hết thời gian chờ (timeout)'
  return firstLine(res.stderr) || firstLine(res.stdout) || `exit ${res.code}`
}

function diagnoseBody(res) {
  if (res.code !== 0) return `lỗi khi chạy: ${cliErrorLine(res)}`
  const obj = parseJson(res.stdout)
  if (!obj || typeof obj !== 'object') return firstLine(res.stdout) || '(không có đầu ra)'
  const lines = [
    `- files: ${obj.files ?? '-'}, nodes: ${obj.nodes ?? '-'}, edges: ${obj.edges ?? '-'}`,
    `- stale: ${obj.stale ?? '-'}, import_cycles: ${obj.import_cycles ?? '-'}, orphan_nodes: ${obj.orphan_nodes ?? '-'}`,
  ]
  if (Array.isArray(obj.warnings) && obj.warnings.length) {
    lines.push(`- warnings: ${obj.warnings.length}`)
    for (const warning of obj.warnings) lines.push(`  - ${warning}`)
  }
  return lines.join('\n')
}

function impactEntryLabel(item) {
  if (typeof item === 'string') return item
  return item?.node?.label ?? item?.label ?? item?.name ?? item?.id ?? item?.node?.id ?? ''
}

function impactBodyFor(file, res) {
  if (res.code !== 0) return `- \`${file}\`: lỗi khi chạy: ${cliErrorLine(res)}`
  const obj = parseJson(res.stdout)
  if (!obj || typeof obj !== 'object') return `- \`${file}\`: ${firstLine(res.stdout) || '(không có đầu ra)'}`
  const parts = []
  for (const key of ['impacted', 'tests', 'test_gaps', 'changed_nodes']) {
    if (Array.isArray(obj[key])) parts.push(`${key}: ${obj[key].length}`)
  }
  if (Array.isArray(obj.impacted) && obj.impacted.length) {
    const names = obj.impacted.map(impactEntryLabel).filter(Boolean).slice(0, 5)
    if (names.length) parts.push(`vd. ${names.join(', ')}`)
  }
  if (!parts.length && typeof obj.status === 'string') parts.push(`status: ${obj.status}`)
  return `- \`${file}\`: ${parts.join('; ') || firstLine(res.stdout) || '(không có đầu ra)'}`
}

function timeoutFromEnv(env) {
  const value = Number.parseInt(env.NEXGRAPH_ACTION_TIMEOUT_MS || '', 10)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS
}

export async function main(env = process.env, cwd = process.cwd()) {
  const dryRun = (env.INPUT_DRY_RUN || '').toLowerCase() === 'true'
  const timeoutMs = timeoutFromEnv(env)
  const cliDir = env.INPUT_CLI_DIR || ''
  const cliBin = env.NEXGRAPH_CLI_BIN || undefined
  const baseRef = env.INPUT_BASE_REF || env.GITHUB_BASE_REF || ''

  let files = []
  let gitError = ''
  try {
    files = await changedFiles(baseRef, cwd)
  } catch (err) {
    gitError = `Không lấy được danh sách tệp đổi so với \`${baseRef || '(trống)'}\`: ${err.message}`
  }

  const sections = []
  const fileLines = files.slice(0, MAX_LISTED_FILES).map((file) => `- \`${file}\``)
  if (files.length > MAX_LISTED_FILES) fileLines.push(`- … và ${files.length - MAX_LISTED_FILES} tệp nữa`)
  sections.push({
    heading: 'Changed files',
    body: [gitError && `> ${gitError}`, fileLines.join('\n') || (!gitError && '(không có tệp nào đổi)')].filter(Boolean).join('\n'),
  })

  const run = (args, ms = timeoutMs) => runCli(args, { cliBin, cliDir, cwd, timeoutMs: ms, env })

  // diagnose/impact cần đồ thị đã lập chỉ mục; checkout PR thường chưa có .nexgraph/graph.db.
  if (!existsSync(join(cwd, '.nexgraph', 'graph.db'))) {
    const res = await run(['index', '.', '--json'], timeoutMs * 3)
    sections.push({
      heading: 'Index',
      body: res.code === 0 ? firstLine(res.stdout) || 'ok' : `lỗi khi chạy: ${cliErrorLine(res)}`,
    })
  }

  sections.push({ heading: 'Diagnose', body: diagnoseBody(await run(['diagnose', '.', '--json'])) })

  if (files.length) {
    const lines = []
    for (const file of files.slice(0, MAX_IMPACT_FILES)) {
      lines.push(impactBodyFor(file, await run(['impact', file, '--project', '.', '--json'])))
    }
    if (files.length > MAX_IMPACT_FILES) {
      lines.push(`_Chỉ phân tích ${MAX_IMPACT_FILES} tệp đầu; còn ${files.length - MAX_IMPACT_FILES} tệp chưa chạy._`)
    }
    sections.push({ heading: 'Impact', body: lines.join('\n') })
  } else {
    sections.push({ heading: 'Impact', body: 'không áp dụng (không có tệp đổi nào để phân tích)' })
  }

  sections.push({
    heading: 'Test gaps / stale docs',
    body: 'không áp dụng — CLI chưa có lệnh riêng cho mục này (dữ kiện test_gaps nằm trong `nexgraph impact` không-đích, độ stale nằm trong `nexgraph diagnose` ở trên).',
  })

  const body = composeComment({ title: 'NexGraph PR analysis', sections })
  if (dryRun) {
    console.log(body)
    return 0
  }

  const repo = env.INPUT_REPOSITORY || env.GITHUB_REPOSITORY || ''
  const prMatch = /^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF || '')
  const prNumber = Number(env.INPUT_PR_NUMBER || (prMatch && prMatch[1]) || 0) || undefined
  const token = env.INPUT_GITHUB_TOKEN || env.GITHUB_TOKEN || ''
  if (!token || !repo || !prNumber) {
    throw new Error('thiếu github-token, repository hoặc số PR (env INPUT_GITHUB_TOKEN/GITHUB_REPOSITORY/GITHUB_REF)')
  }
  const result = await postOrUpdateComment({
    apiBase: env.GITHUB_API_URL || 'https://api.github.com',
    repo,
    prNumber,
    token,
    body,
  })
  console.log(`NexGraph action: ${result.action} comment ${result.id ?? ''}`.trim())
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(`nexgraph-action: ${err.message}`)
      process.exitCode = 1
    })
}
