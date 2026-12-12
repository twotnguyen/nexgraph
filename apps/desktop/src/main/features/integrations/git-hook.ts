// Copyright 2026 Safi Shamsi and the Graphify contributors (original Git hook installer in graphify/hooks.py)
// Copyright 2026 Nguyễn Ngọc Tình, Nguyễn Hoàng Tùng, Võ Thành Đông (NexGraph TypeScript port & modifications)
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Notice of modification (Apache-2.0 §4(b)):
// Ported and adapted from Graphify (`graphify/hooks.py`, v0.9.120, Apache-2.0; see
// `engine/third_party/graphify/NOTICE` and `NOTICE`), modified by NexGraph contributors (2026)
// for TypeScript execution via `execFileSync`, canonicalized dangling-symlink checks,
// non-shell hook guards, and NexGraph incremental refresh hooks.

import { execFileSync } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, isAbsolute } from 'node:path'
import type { GitMergeDriverStatus } from '@nexgraph/contracts/graph-types'
import type { EngineCommand } from '../../platform/engine/launcher'
import { safeProcessEnv } from '../../platform/process-env'
import { resolveInside } from '../../platform/project-fs'

export const BEGIN = '# >>> nexgraph >>>'
export const END = '# <<< nexgraph <<<'
export const HOOKS = ['post-commit', 'post-checkout', 'post-merge', 'post-rewrite'] as const
export type HookName = (typeof HOOKS)[number]
const BLOCKS_RE = new RegExp(`${BEGIN}\\n[\\s\\S]*?${END}\\n?`, 'g')
export type HookStatus = 'no_git' | 'off' | 'on' | 'outdated' | 'outside_repo'

export const MERGE_DRIVER_SECTION = 'merge.nexgraph-json'
export const MERGE_DRIVER_ATTR = 'merge=nexgraph-json'
export const MERGE_DRIVER_NAME = 'NexGraph 3-way semantic JSON merge driver'
export const MERGE_DRIVER_MARKER = '# nexgraph-merge-driver'
export const DEFAULT_GRAPH_JSON_REL_PATH = 'graphify-out/graph.json'

const ALLOWED_GIT_SUBCOMMANDS = new Set(['rev-parse', 'branch', 'ls-files', 'config'])
const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code })
const quote = (s: string): string => `'${s.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`
const SHELLS: Record<string, true> = { sh: true, bash: true, dash: true, ksh: true, zsh: true }

/** Chạy lệnh `git` trong danh sách cho phép (tắt `core.fsmonitor` & prompt, không chạy qua shell). */
function runSafeGit(cwd: string, subcommand: string, args: string[]): string {
  if (!ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    throw fail('unsupported_git_cmd', `Lệnh git không được phép: ${subcommand}`)
  }
  return execFileSync('git', ['-C', cwd, '-c', 'core.fsmonitor=', '-c', 'core.quotepath=off', subcommand, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    env: safeProcessEnv(process.env, {
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: 'false',
      SSH_ASKPASS: 'false',
      SSH_ASKPASS_REQUIRE: 'never',
      GCM_INTERACTIVE: 'Never'
    })
  })
}

function isShellHook(text: string): boolean {
  const shebang = text.match(/^#!\s*(\S+)(?:\s+(.*))?(?:\r?\n|$)/)
  if (!shebang) return false
  const interpreter = basename(shebang[1])
  if (Object.hasOwn(SHELLS, interpreter)) return true
  if (interpreter !== 'env') return false
  const parts = shebang[2]?.trim().split(/\s+/) ?? []
  if (parts[0] === '-S') parts.shift()
  return parts.length > 0 && Object.hasOwn(SHELLS, basename(parts[0]))
}

const isWithin = (child: string, parent: string): boolean => {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Chuẩn hoá đường dẫn thật cho thư mục có thể chưa tồn tại, chặn symlink (kể cả dangling symlink). */
function canonicalizeDir(target: string): string {
  const tail: string[] = []
  let cur = resolve(target)
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...tail.reverse())
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      let st: ReturnType<typeof lstatSync> | undefined
      try { st = lstatSync(cur) } catch { /* thành phần chưa có trên đĩa */ }
      if (st?.isSymbolicLink()) {
        throw fail('unsupported_hook_path', `Thư mục hook chứa liên kết tượng trưng treo (${cur}), NexGraph không ghi vào đó`)
      }
      const parent = dirname(cur)
      if (parent === cur) throw e
      tail.push(basename(cur))
      cur = parent
    }
  }
}

/** Kiểm tra tệp hook bằng `lstatSync` trực tiếp (không dùng `existsSync` trước) để bắt cả dangling symlink (SEC-04/H-02). */
function inspectHookFile(file: string, h: HookName): 'missing' | 'file' {
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw e
  }
  if (st.isSymbolicLink()) throw fail('unsupported_hook', `Hook ${h} là liên kết tượng trưng`)
  if (!st.isFile()) throw fail('unsupported_hook', `Hook ${h} không phải tệp thường`)
  return 'file'
}

type HooksDir = { dir: string; husky: boolean }

/**
 * Thư mục hook git thật sự chạy: theo core.hooksPath (Husky), worktree và thư mục con; `null` khi không phải kho git.
 * Như graphify hooks.py: Husky 9 (`<x>/_`, mặc định `.husky/_`) ghi vào `<x>/`; core.hooksPath ra ngoài kho thì từ chối.
 */
function hooksDir(projectPath: string): HooksDir | null {
  let out: string
  let root: string
  try {
    // native: Windows mở rộng tên 8.3 (RUNNER~1) để so được với đường dẫn dài mà git trả về.
    root = realpathSync.native(projectPath)
    out = execFileSync('git', ['-C', root, '-c', 'core.fsmonitor=', 'rev-parse', '--show-toplevel', '--git-common-dir', '--git-path', 'hooks'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: safeProcessEnv(process.env)
    })
  } catch {
    return null
  }
  const [top, common, hooks] = out.trim().split(/\r?\n/)
  if (!top || !common || !hooks) return null
  let rawDir = resolve(root, hooks)
  const husky = basename(rawDir) === '_'
  if (husky) rawDir = dirname(rawDir)
  const realTop = realpathSync.native(resolve(top))
  const realCommon = realpathSync.native(resolve(root, common))
  const dir = canonicalizeDir(rawDir)
  const commonHooks = canonicalizeDir(resolve(root, common, 'hooks'))
  const insideCommonHooks = dir === commonHooks && isWithin(commonHooks, realCommon)
  if (!isWithin(dir, realTop) && !insideCommonHooks) {
    throw fail('unsupported_hook_path', `core.hooksPath trỏ ra ngoài kho (${dir}), NexGraph không ghi vào đó`)
  }
  return { dir, husky }
}

const needDir = (projectPath: string): HooksDir => {
  const found = hooksDir(projectPath)
  if (!found) throw fail('no_git', 'Dự án không phải kho Git')
  return found
}

/** Nhánh đang checkout để hiện trên thanh tiêu đề; `null` khi không phải kho git, HEAD tách rời hoặc git lỗi. */
export function gitBranch(projectPath: string): string | null {
  try {
    return execFileSync('git', ['-C', projectPath, '-c', 'core.fsmonitor=', 'branch', '--show-current'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: safeProcessEnv(process.env)
    }).trim() || null
  } catch {
    return null
  }
}

/**
 * Chạy nền để lệnh git không chậm đi và không bao giờ thất bại vì NexGraph; luật bỏ qua nằm trong `refresh --hook`.
 * Trạng thái git (rebase/merge/cherry-pick, sequencer) phải chụp đồng bộ ở đây: khi engine khởi động xong thì git đã đi tiếp.
 * Mọi lệnh có thể lỗi đều nằm trong `if`/`|| :` vì Husky chạy tệp bằng `sh -e`.
 */
export function hookBlock(cmd: EngineCommand, projectPath: string, dataDir: string, hook: HookName): string {
  const argv = [cmd.command, ...cmd.args, 'refresh', '--project', projectPath, '--data-dir', dataDir, '--hook', hook].map(quote).join(' ')
  return `${BEGIN}
(
_ng_d=\${GIT_DIR:-$(git rev-parse --git-dir 2>/dev/null || :)}
NEXGRAPH_GIT_STATE= NEXGRAPH_SEQ_TODO= NEXGRAPH_HEAD_SUBJECT=
for _ng_f in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD; do
  if [ -n "$_ng_d" ] && [ -e "$_ng_d/$_ng_f" ]; then NEXGRAPH_GIT_STATE="$NEXGRAPH_GIT_STATE $_ng_f"; fi
done
if [ -n "$_ng_d" ] && [ -f "$_ng_d/sequencer/todo" ]; then
  NEXGRAPH_SEQ_TODO=$(grep . "$_ng_d/sequencer/todo" 2>/dev/null | head -n 2 || :)
  NEXGRAPH_HEAD_SUBJECT=$(git log -1 --format=%s 2>/dev/null || :)
fi
export NEXGRAPH_GIT_STATE NEXGRAPH_SEQ_TODO NEXGRAPH_HEAD_SUBJECT
${argv} "$@" </dev/null >/dev/null 2>&1 &
)
${END}
`
}

export function hookPreview(projectPath: string, cmd: EngineCommand, dataDir: string): string {
  const { dir } = needDir(projectPath)
  return HOOKS.map((h) => `${join(dir, h)}\n${hookBlock(cmd, projectPath, dataDir, h)}`).join('\n')
}

const readHook = (file: string): string | null => {
  try {
    const st = lstatSync(file)
    if (st.isSymbolicLink() || !st.isFile()) return null
    return readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    return null
  }
}
/** Khối của đúng dự án này (thư mục hook có thể dùng chung giữa worktree, thư mục con); khối cũ không ghi --project coi là của mình. */
const ownBlock = (text: string | null, projectPath: string): string | undefined => {
  const blocks = text?.match(BLOCKS_RE) ?? []
  return blocks.find((b) => b.includes(`'--project' ${quote(projectPath)} `)) ?? blocks.find((b) => !b.includes(`'--project' `))
}

export function hookStatus(projectPath: string, cmd: EngineCommand, dataDir: string): HookStatus {
  let found0: HooksDir | null
  try {
    found0 = hooksDir(projectPath)
  } catch (e) {
    if ((e as { code?: string }).code === 'unsupported_hook_path') return 'outside_repo'
    throw e
  }
  if (!found0) return 'no_git'
  const { dir } = found0
  const found = HOOKS.map((h) => ownBlock(readHook(join(dir, h)), projectPath))
  if (found.every((b) => b === undefined)) return 'off'
  return found.every((b, i) => b === hookBlock(cmd, projectPath, dataDir, HOOKS[i])) ? 'on' : 'outdated'
}

export function installHook(projectPath: string, cmd: EngineCommand, dataDir: string): void {
  const { dir, husky } = needDir(projectPath)
  const texts = HOOKS.map((h) => {
    const file = join(dir, h)
    // SEC-04/H-02: dùng lstatSync trực tiếp, không gọi existsSync trước để chặn cả dangling symlink.
    const kind = inspectHookFile(file, h)
    const text = kind === 'file' ? readFileSync(file, 'utf8') : null
    // Husky chạy tệp người dùng bằng `sh -e`, nên tệp không có shebang vẫn là shell.
    if (text !== null && !isShellHook(text) && !(husky && !text.startsWith('#!'))) throw fail('unsupported_hook', `Hook ${h} hiện có không dùng shell tương thích`)
    return text ?? '#!/bin/sh\n'
  })
  mkdirSync(dir, { recursive: true })
  HOOKS.forEach((h, i) => {
    const block = hookBlock(cmd, projectPath, dataDir, h)
    let text = texts[i]
    const own = ownBlock(text, projectPath)
    if (own) text = text.replace(own, () => block)
    else text = `${text.endsWith('\n') ? text : `${text}\n`}${block}`
    const file = join(dir, h)
    inspectHookFile(file, h)
    writeFileSync(file, text)
    chmodSync(file, 0o755)
  })
}

export function uninstallHook(projectPath: string): void {
  const found = hooksDir(projectPath)
  if (!found) return
  for (const h of HOOKS) {
    const file = join(found.dir, h)
    // SEC-04/H-02: kiểm tra symlink (kể cả dangling symlink) trước khi gỡ để không ghi/xoá qua symlink.
    const kind = inspectHookFile(file, h)
    if (kind === 'missing') continue
    const text = readFileSync(file, 'utf8')
    // Thư mục hook dùng chung giữa các worktree: chỉ gỡ khối của chính dự án này.
    const own = ownBlock(text, projectPath)
    if (!own) continue
    const rest = text.replace(own, '')
    if (rest.trim() === '' || rest.trim() === '#!/bin/sh') unlinkSync(file)
    else writeFileSync(file, rest)
  }
}

// ----- Opt-in 3-way Git merge-driver cho tệp `graph.json` (Trụ cột 1) -----

const CONTROL_CHAR_RE = /[\0\r\n]/
const UNSAFE_ATTR_PATH_RE = /[\0\s#!*?[\]]/

/**
 * Chuỗi lệnh `merge.nexgraph-json.driver` an toàn chống injection:
 * - Chặn ký tự điều khiển (`\0`, `\r`, `\n`).
 * - Escape `%` → `%%` để Git `strbuf_expand` không thay thế nhầm `%O`/`%A`/`%B` nằm trong đường dẫn binary.
 * - Bọc single-quote kiểu POSIX (triệt tiêu `$()`, backtick, `;`, `|`, `&`, `"`, `\\`).
 */
export function mergeDriverCommand(cmd: EngineCommand): string {
  const tokens = [cmd.command, ...cmd.args]
  if (!cmd.command || typeof cmd.command !== 'string') {
    throw fail('bad_param', 'Đường dẫn engine cho merge-driver không hợp lệ')
  }
  const quoted = tokens.map((token) => {
    if (typeof token !== 'string' || CONTROL_CHAR_RE.test(token)) {
      throw fail('bad_param', 'Tham số lệnh merge-driver chứa ký tự không hợp lệ')
    }
    return quote(token.replace(/%/g, '%%'))
  })
  return `${quoted.join(' ')} merge-driver %O %A %B`
}

function realGitProjectRoot(projectPath: string): string | null {
  try {
    const root = realpathSync.native(projectPath)
    const top = runSafeGit(root, 'rev-parse', ['--show-toplevel']).trim()
    return top ? root : null
  } catch {
    return null
  }
}

/** Phát hiện mọi tệp `graph.json` đang được Git theo dõi trong thư mục dự án (`git ls-files -z`). */
export function detectTrackedGraphJson(projectPath: string): string[] {
  const root = realGitProjectRoot(projectPath)
  if (!root) return []
  try {
    const raw = runSafeGit(root, 'ls-files', ['-z'])
    const found = new Set<string>()
    for (const entry of raw.split('\0')) {
      const normalized = entry.replace(/\\/g, '/')
      if (!normalized) continue
      if (normalized === 'graph.json' || normalized.endsWith('/graph.json')) found.add(normalized)
    }
    return [...found].sort()
  } catch {
    return []
  }
}

function normalizeGraphJsonRelPath(projectPath: string, relPath: string | undefined, trackedPaths: string[]): string {
  const raw = relPath === undefined ? (trackedPaths[0] ?? DEFAULT_GRAPH_JSON_REL_PATH) : relPath
  if (typeof raw !== 'string') {
    throw fail('bad_param', 'Đường dẫn tệp graph.json không hợp lệ')
  }
  const normalized = raw.replace(/\\/g, '/').replace(/^(\.\/)+/, '')
  if (!normalized || UNSAFE_ATTR_PATH_RE.test(normalized)) {
    throw fail('bad_param', `Đường dẫn tệp graph.json chứa ký tự không an toàn cho .gitattributes: ${raw}`)
  }
  if (normalized !== 'graph.json' && !normalized.endsWith('/graph.json')) {
    throw fail('bad_param', 'Bộ gộp 3-way chỉ áp dụng cho tệp graph.json')
  }
  // Khóa tuyệt đối trong gốc dự án (chặn `..`, đường dẫn tuyệt đối, symlink treo và thư mục nhạy cảm `.git`/`.nexgraph`/`.env`).
  resolveInside(projectPath, normalized)
  return normalized
}

function inspectGitAttributesFile(attrPath: string): 'missing' | 'file' {
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(attrPath)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw e
  }
  if (st.isSymbolicLink()) throw fail('unsupported_hook', 'Tệp .gitattributes là liên kết tượng trưng')
  if (!st.isFile()) throw fail('unsupported_hook', '.gitattributes không phải tệp thường')
  return 'file'
}

function parseGitAttributes(text: string): { keptLines: string[]; configuredPaths: string[]; hasManaged: boolean } {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const keptLines: string[] = []
  const configuredPaths: string[] = []
  let hasManaged = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === MERGE_DRIVER_MARKER) {
      hasManaged = true
      const next = lines[i + 1]
      if (next !== undefined) {
        const m = /^(\S+)\s+merge=nexgraph-json\s*$/.exec(next.trim())
        if (m) {
          if (!configuredPaths.includes(m[1])) configuredPaths.push(m[1])
          i++
        }
      }
      continue
    }
    if (line.includes(MERGE_DRIVER_MARKER)) {
      hasManaged = true
      const m = /^(\S+)\s+merge=nexgraph-json\b/.exec(line.trim())
      if (m && !configuredPaths.includes(m[1])) configuredPaths.push(m[1])
      continue
    }
    keptLines.push(line)
  }
  return { keptLines, configuredPaths, hasManaged }
}

function readLocalMergeDriver(root: string): string | null {
  try {
    const value = runSafeGit(root, 'config', ['--local', '--get', `${MERGE_DRIVER_SECTION}.driver`]).trim()
    return value || null
  } catch {
    return null
  }
}

/** Đọc trạng thái opt-in 3-way `merge-driver` cho `graph.json` và danh sách `graph.json` đang được git theo dõi. */
export function mergeDriverStatus(projectPath: string, cmd?: EngineCommand): GitMergeDriverStatus {
  const root = realGitProjectRoot(projectPath)
  if (!root) return { status: 'no_git', trackedPaths: [], configuredPaths: [], driver: null }
  const trackedPaths = detectTrackedGraphJson(root)
  const driver = readLocalMergeDriver(root)
  let configuredPaths: string[] = []
  try {
    const attrPath = resolveInside(root, '.gitattributes')
    if (inspectGitAttributesFile(attrPath) === 'file') {
      configuredPaths = parseGitAttributes(readFileSync(attrPath, 'utf8')).configuredPaths
    }
  } catch {
    configuredPaths = []
  }
  if (!driver && configuredPaths.length === 0) {
    return { status: 'off', trackedPaths, configuredPaths, driver: null }
  }
  const expectedDriver = cmd ? mergeDriverCommand(cmd) : null
  const matchesDriver = expectedDriver === null || driver === expectedDriver
  const status = driver && configuredPaths.length > 0 && matchesDriver ? 'on' : 'outdated'
  return { status, trackedPaths, configuredPaths, driver }
}

/**
 * Cài đặt opt-in 3-way `merge-driver` cho `graph.json`:
 * - Chỉ ghi `.git/config` cục bộ (`git config --local`), tuyệt đối không đụng global git config.
 * - Thêm khối đánh dấu `# nexgraph-merge-driver` vào `.gitattributes` (kiểm qua `resolveInside` & chặn symlink).
 */
export function installJsonMergeDriver(projectPath: string, cmd: EngineCommand, relPath?: string): GitMergeDriverStatus {
  const root = realGitProjectRoot(projectPath)
  if (!root) throw fail('no_git', 'Dự án không phải kho Git')
  const trackedPaths = detectTrackedGraphJson(root)
  const targetRelPath = normalizeGraphJsonRelPath(root, relPath, trackedPaths)
  const driver = mergeDriverCommand(cmd)
  const attrPath = resolveInside(root, '.gitattributes')
  const kind = inspectGitAttributesFile(attrPath)
  const existingText = kind === 'file' ? readFileSync(attrPath, 'utf8') : ''
  const { keptLines, configuredPaths } = parseGitAttributes(existingText)
  const nextPaths = configuredPaths.includes(targetRelPath) ? configuredPaths : [...configuredPaths, targetRelPath]
  const outLines = [...keptLines]
  for (const path of nextPaths) {
    outLines.push(MERGE_DRIVER_MARKER, `${path} ${MERGE_DRIVER_ATTR}`)
  }
  // Ghi cấu hình cục bộ trước rồi ghi `.gitattributes` (kiểm lại symlink để chống TOCTOU).
  runSafeGit(root, 'config', ['--local', `${MERGE_DRIVER_SECTION}.name`, MERGE_DRIVER_NAME])
  runSafeGit(root, 'config', ['--local', `${MERGE_DRIVER_SECTION}.driver`, driver])
  inspectGitAttributesFile(attrPath)
  writeFileSync(attrPath, `${outLines.join('\n')}\n`, 'utf8')
  return mergeDriverStatus(root, cmd)
}

/** Gỡ sạch cấu hình cục bộ `merge.nexgraph-json` và mọi khối `# nexgraph-merge-driver` trong `.gitattributes`. */
export function uninstallJsonMergeDriver(projectPath: string, cmd?: EngineCommand): GitMergeDriverStatus {
  const root = realGitProjectRoot(projectPath)
  if (!root) return { status: 'no_git', trackedPaths: [], configuredPaths: [], driver: null }
  try {
    runSafeGit(root, 'config', ['--local', '--remove-section', MERGE_DRIVER_SECTION])
  } catch {
    // Mục không tồn tại trong `.git/config` cục bộ: coi như đã sạch.
  }
  const attrPath = resolveInside(root, '.gitattributes')
  const kind = inspectGitAttributesFile(attrPath)
  if (kind === 'file') {
    const { keptLines, hasManaged } = parseGitAttributes(readFileSync(attrPath, 'utf8'))
    if (hasManaged) {
      inspectGitAttributesFile(attrPath)
      const rest = keptLines.join('\n')
      if (rest.trim() === '') unlinkSync(attrPath)
      else writeFileSync(attrPath, `${rest}\n`, 'utf8')
    }
  }
  return mergeDriverStatus(root, cmd)
}
