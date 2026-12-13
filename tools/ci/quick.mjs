#!/usr/bin/env node
// tools/ci/quick.mjs — lệnh test nhanh cục bộ cho thay đổi nhỏ (TEST-03).
//
// Chọn tập kiểm thử theo tập tệp đổi so với nhánh cơ sở bằng classify() của changes.mjs
// (không viết lại logic phân loại). Bao phủ tệp chưa commit: untracked, staged, đổi đang có
// (kể cả đổi tên — lấy tên mới), và các commit local (3 chấm kể từ merge-base với base).
//
// Nguyên tắc an toàn (cùng triết lý changes.mjs): không xác định được phạm vi (lỗi git,
// thiếu base) thì chạy ĐỦ, không để phạm vi trống "qua xanh" giả. Chỉ khi MỌI lệnh git đều
// thành công và không có tệp đổi mới in "cây sạch": không chạy test. `package` không bao giờ
// chạy ở máy (đóng gói + smoke bộ cài chỉ trên CI tag/dispatch).
//
// Không chạy app; giới hạn ≤ 2 worker (pytest -n 2, vitest --maxWorkers 2). Thoát theo mã lỗi
// của lệnh test nếu có lệnh thất bại (không nuốt lỗi).
//
// Dùng:
//   node tools/ci/quick.mjs                # chọn theo diff rồi chạy
//   node tools/ci/quick.mjs --dry-run      # chỉ in kế hoạch, không chạy
//   node tools/ci/quick.mjs --all          # chạy đủ (engine full + desktop full)
//   QUICK_BASE=<ref> node tools/ci/quick.mjs   # nhánh cơ sở tường minh cho commit local
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ALL, classify } from './changes.mjs'

export const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Env cho lệnh con: gỡ PYTHONPATH/PYTHONHOME để không import nhầm gói của shell cha. */
export function cleanEnv() {
  const env = { ...process.env }
  delete env.PYTHONPATH
  delete env.PYTHONHOME
  return env
}

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return { ok: r.status === 0 && !r.error, out: (r.stdout || '').trim(), code: r.status }
}

const linesOf = (text) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)

/** Nhánh cơ sở để tính commit local: QUICK_BASE rõ, rồi upstream, rồi origin/main/main. */
export function resolveBase(cwd = process.cwd()) {
  const explicit = (process.env.QUICK_BASE || '').trim()
  if (explicit) return { base: explicit, ok: true }
  const up = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], cwd)
  if (up.ok && up.out && up.out !== 'HEAD') return { base: up.out, ok: true }
  for (const cand of ['origin/main', 'main']) {
    const mb = git(['merge-base', 'HEAD', cand], cwd)
    if (mb.ok && mb.out.trim()) return { base: cand, ok: true }
  }
  return { base: null, ok: false }
}

/** Tập tệp đổi cục bộ (untracked + staged + đổi đang có + commit local). `ok=false` khi lỗi git. */
export function collectChangedFiles({ base = null, cwd = process.cwd() } = {}) {
  const files = new Set()
  let error = null
  const add = (r, what) => {
    if (!r.ok) {
      error = error || `không chạy được git ${what}`
      return
    }
    for (const f of linesOf(r.out)) files.add(f)
  }
  add(git(['ls-files', '--others', '--exclude-standard'], cwd), 'ls-files --others')
  add(git(['diff', '--cached', '--name-only', '--diff-filter=ACMRTUXB'], cwd), 'diff --cached')
  add(git(['diff', '--name-only', '--diff-filter=ACMRTUXB'], cwd), 'diff')
  if (base) {
    // Ba chấm: chỉ commit local kể từ merge-base (không đếm commit mới của nhánh base).
    add(git(['diff', '--name-only', '--diff-filter=ACMRTUXB', `${base}...HEAD`], cwd), `diff ${base}...HEAD`)
  }
  return { files: [...files].sort(), ok: !error, error }
}

/** Các lệnh test cục bộ tương ứng một bộ nhu cầu; `package` không chạy ở máy. */
export function buildCommands(needs) {
  const cmds = []
  if (needs.engine === 'full') {
    cmds.push({ label: 'engine (pytest full)', cmd: 'uv', args: ['run', '--locked', 'pytest', '-q', '-n', '2'], cwd: join(root, 'engine') })
  } else if (needs.engine === 'docs') {
    cmds.push({ label: 'engine (chỉ nhóm đọc tài liệu)', cmd: 'uv', args: ['run', '--locked', 'pytest', 'tests/indexing/test_docs_secrets.py', '-q'], cwd: join(root, 'engine') })
  }
  if (needs.desktop) {
    cmds.push({ label: 'desktop (vitest)', cmd: 'pnpm', args: ['--filter', '@nexgraph/desktop', 'exec', 'vitest', 'run', '--maxWorkers', '2'], cwd: root })
  }
  return cmds
}

function describe(needs) {
  const engine = { full: 'full (pytest -n 2)', docs: 'chỉ test_docs_secrets.py', skip: 'no-op (không tệp engine đọc)' }[needs.engine]
  const desktop = needs.desktop ? 'chạy vitest (≤ 2 worker)' : 'no-op'
  const pkg = needs.package ? 'đóng gói + smoke (chỉ CI tag/dispatch, không chạy ở máy)' : 'no-op'
  return { engine, desktop, package: pkg }
}

function runCommand(c) {
  const r = spawnSync(c.cmd, c.args, { cwd: c.cwd, stdio: 'inherit', env: cleanEnv() })
  return { code: r.status == null ? 1 : r.status, error: r.error }
}

export function main(argv = process.argv.slice(2)) {
  const dryRun = argv.includes('--dry-run')
  const all = argv.includes('--all')
  let scope
  if (all) {
    scope = { mode: 'all', needs: { ...ALL }, files: [], base: '(đủ)' }
  } else {
    const { base, ok: baseOk } = resolveBase(root)
    const col = collectChangedFiles({ base: baseOk ? base : null, cwd: root })
    if (!baseOk) scope = { mode: 'all', needs: { ...ALL }, files: col.files, base: null, reason: 'không xác định được nhánh cơ sở → chạy đủ' }
    else if (!col.ok) scope = { mode: 'all', needs: { ...ALL }, files: col.files, base, reason: col.error }
    else if (col.files.length === 0) scope = { mode: 'clean', needs: classify([]) /* ALL */, files: [], base }
    else scope = { mode: 'diff', needs: classify(col.files), files: col.files, base }
  }

  const d = describe(scope.needs)
  console.log(`Phạm vi (${scope.mode === 'clean' ? 'cây sạch' : scope.mode === 'all' ? 'đủ' : 'theo diff'}):`)
  if (scope.reason) console.log(`  lý do: ${scope.reason}`)
  console.log(`  base: ${scope.base ?? '(không có)'}`)
  if (scope.mode === 'diff' || scope.mode === 'all') {
    console.log(`  engine:   ${d.engine}`)
    console.log(`  desktop:  ${d.desktop}`)
    console.log(`  package:  ${d.package}`)
  }
  if (scope.files.length) console.log(`  ${scope.files.length} tệp đổi: ${scope.files.slice(0, 12).join(', ')}${scope.files.length > 12 ? '…' : ''}`)
  if (scope.mode === 'clean') console.log('  (cây sạch, không có tệp đổi → không chạy test)')

  const cmds = buildCommands(scope.needs)
  if (dryRun) {
    if (cmds.length) {
      console.log('Sẽ chạy (dry-run, không thực thi):')
      for (const c of cmds) console.log(`  - ${c.label}: ${c.cmd} ${c.args.join(' ')}`)
    } else if (scope.mode !== 'clean') {
      console.log('  - không có test cần chạy (toàn no-op)')
    }
    return 0
  }
  if (scope.mode === 'clean') return 0
  if (!cmds.length) return 0
  let failed = 0
  for (const c of cmds) {
    console.log(`\n===== ${c.label} =====`)
    const r = runCommand(c)
    if (r.error || r.code !== 0) {
      failed = r.code || 1
      console.error(`\n${c.label} thất bại (exit ${r.code ?? '?'})${r.error ? `: ${r.error.message}` : ''}`)
    }
  }
  return failed
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main()
}
