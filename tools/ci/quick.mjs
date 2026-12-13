#!/usr/bin/env node
// tools/ci/quick.mjs — lệnh test nhanh cục bộ cho thay đổi nhỏ (TEST-03).
//
// Chọn tập lệnh kiểm thử theo tập tệp đổi cục bộ (untracked, staged, đổi đang có, commit local)
// rồi chạy **fast lane**: gom đủ CẢ HAI phía của rename và cả tệp bị xoá (git `-z --no-renames`),
// nhắm theo module (test sát sibling, thư mục pytest tương ứng) thay vì chạy ngay toàn bộ suite.
// Không chắc nhắm đúng thì **fallback chạy ĐỦ bảo thủ** — không để phạm vi trống "qua xanh" giả.
//
// Không chạy app; engine ≤ 2 worker, desktop `--maxWorkers 2`; không đóng gói (chỉ CI tag/dispatch).
// Chạy không qua shell và không spawn `.cmd` trực tiếp (Node `process.execPath` + `npm_execpath` khi có).
// Thất bại ở bất kỳ bước nào lan ra mã exit (không nuốt lỗi).
//
// Dùng:
//   pnpm test:quick                       # chọn theo diff rồi chạy (nên chạy qua pnpm để có npm_execpath)
//   node tools/ci/quick.mjs --dry-run     # chỉ in kế hoạch, không chạy
//   node tools/ci/quick.mjs --all         # = pnpm test:full
//   QUICK_BASE=<ref> pnpm test:quick      # nhánh cơ sở tường minh cho commit local
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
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

/** Node + pnpm (npm_execpath) để chạy pnpm không qua shell / không gọi `.cmd` trực tiếp. */
export function pnpmBin() {
  return {
    node: process.env.npm_node_execpath || process.execPath,
    pnpm: process.env.npm_execpath || '',
  }
}

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return { ok: r.status === 0 && !r.error, out: String(r.stdout || ''), code: r.status }
}

/** Tách đầu ra `-z` (NUL) của git — an toàn với tên tệp có khoảng trắng/unicode. */
const nul = (text) => text.split('\0').map((l) => l.trim()).filter(Boolean)

/** Nhánh cơ sở cho commit local: QUICK_BASE rõ, rồi upstream, rồi origin/main/main. */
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

/**
 * Tập tệp đổi cục bộ: untracked + staged + đổi đang có + commit local. Dùng `-z --no-renames` nên
 * rename xuất hiện đủ CẢ HAI path (xoá cũ + thêm mới) và tệp bị xoá (D) vẫn được gom — không bỏ sót.
 */
export function collectChangedFiles({ base = null, cwd = process.cwd() } = {}) {
  const files = new Set()
  let error = null
  const add = (r, what) => {
    if (!r.ok) {
      error = error || `không chạy được git ${what}`
      return
    }
    for (const f of nul(r.out)) files.add(f)
  }
  add(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd), 'ls-files --others')
  add(git(['diff', '--cached', '--name-only', '-z', '--no-renames'], cwd), 'diff --cached')
  add(git(['diff', '--name-only', '-z', '--no-renames'], cwd), 'diff')
  if (base) {
    // 3 chấm: chỉ commit local kể từ merge-base. `git log --name-only -z --no-renames` gom MỌI path
    // được chạm trong khoảng commit (rename CẢ HAI phía + tệp bị xoá + unicode), không như tree-diff bỏ pha trung gian.
    add(git(['log', '--name-only', '-z', '--no-renames', '--format=', `${base}...HEAD`], cwd), `log ${base}...HEAD`)
  }
  return { files: [...files].sort(), ok: !error, error }
}

// ---------------- fast lane: nhắm kiểm thử theo module ----------------

const APPS_DESKTOP = 'apps/desktop/'
const PACKAGES = 'packages/contracts/'
/** Các packet engine ánh xạ 1:1 src/<pkg> → tests/<pkg>. */
const ENGINE_MODULES = ['adapters', 'analysis', 'core', 'indexing', 'interfaces', 'pipeline', 'storage']

export function isDesktopTestFile(f) {
  return (
    f.startsWith(APPS_DESKTOP + 'test/') ||
    ((f.startsWith(APPS_DESKTOP) || f.startsWith(PACKAGES)) && /\.(test|spec)\.[cm]?[jt]sx?$/.test(f))
  )
}

function isDesktopSource(f) {
  return (f.startsWith(APPS_DESKTOP + 'src/') || f.startsWith(PACKAGES + 'src/')) && !isDesktopTestFile(f)
}

/** Tệp test sát cạnh tệp nguồn (cùng basename, đuôi .test/.spec .ts(.x)). */
export function siblingTestFor(f) {
  const dot = f.lastIndexOf('.')
  if (dot <= 0) return null
  const base = f.slice(0, dot)
  for (const ext of ['.test.ts', '.test.tsx', '.spec.ts', '.spec.tsx']) {
    const cand = base + ext
    if (existsSync(join(root, cand))) return cand
  }
  return null
}

/** Tệp config/CI mà nhóm test tổng hợp đọc (quét nội dung ci.yml/package.json/tools/ci). */
function isMetaInput(f) {
  return (
    f.startsWith('.github/') ||
    f.startsWith('tools/ci/') ||
    f.startsWith('tools/ci-action/') ||
    f === 'package.json' ||
    f === 'biome.json'
  )
}

/** Tệp thuộc phạm vi "chạy test desktop": source/test desktop, packages, config/CI, ảnh nghiệm thu. */
function isDesktopRelevant(f) {
  if (f.startsWith(APPS_DESKTOP) || f.startsWith(PACKAGES)) return true
  if (f.startsWith('.github/') || f.startsWith('tools/ci/') || f.startsWith('tools/ci-action/')) return true
  if (['package.json', 'biome.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'].includes(f)) return true
  if (/^tsconfig.*\.json$/.test(f)) return true
  if ((f.startsWith('docs/') || f.startsWith('design/')) && /\.(png|jpe?g|webp|gif|svg|ico|icns)$/i.test(f)) return true
  return false
}

/** Tệp thuộc phạm vi "chạy test engine": engine, design/database, version ở package.json, *.md. */
function isEngineRelevant(f) {
  if (f.startsWith('engine/') || f.startsWith('design/database/')) return true
  if (f === 'package.json' || f === 'apps/desktop/package.json') return true
  if (f.endsWith('.md')) return true
  return false
}

const META_TESTS = ['ci-changes.test.ts', 'ci-tier.test.ts', 'lint-script.test.ts', 'ci-action.test.ts']

/** Tập tệp test Vitest cần chạy cho một lần đổi desktop; `relevant=false` = không có tệp desktop (bỏ qua). */
export function desktopVitestTargets(files) {
  const relevant = files.some(isDesktopRelevant)
  const targets = new Set()
  const metaChanged = files.some(isMetaInput)
  const quickChanged = files.includes('tools/ci/quick.mjs') || files.includes('tools/ci/quick.d.mts')
  let full = false
  for (const f of files) {
    if (isDesktopTestFile(f)) targets.add(f)
    else if (isDesktopSource(f)) {
      const sib = siblingTestFor(f)
      if (sib) targets.add(sib)
      else full = true // tệp nguồn không có test sát → bảo thủ chạy đủ
    } else if (/^(apps\/desktop\/(package\.json|vitest\.config\.mts)|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig.*\.json)$/.test(f)) {
      full = true // cấu hình ảnh hưởng toàn bộ vitest → chạy đủ
    }
  }
  if (full) return { targets: [], full: true, relevant: true }
  if (metaChanged) for (const t of META_TESTS) targets.add(APPS_DESKTOP + 'test/' + t)
  if (quickChanged) targets.add(APPS_DESKTOP + 'test/quick.test.ts')
  return { targets: [...targets].sort(), full: false, relevant }
}

/** Tập mục tiêu pytest cho một lần đổi engine; `relevant=false` = không có tệp engine (bỏ qua). */
export function enginePytestTargets(files) {
  const relevant = files.some(isEngineRelevant)
  const targets = new Set()
  let full = false
  for (const f of files) {
    if (f === 'engine/tests/conftest.py' || f === 'engine/tests/support.py' || f === 'engine/tests/gh_fake.py' || f.startsWith('engine/tests/fixtures/')) {
      full = true
    } else if (f.startsWith('engine/tests/')) {
      targets.add(f.slice('engine/'.length)) // thân tệp relative với cwd engine
    } else if (f.startsWith('engine/src/nexgraph_engine/')) {
      const seg = f.slice('engine/src/nexgraph_engine/'.length).split('/')[0]
      if (ENGINE_MODULES.includes(seg)) targets.add(`tests/${seg}`)
      else full = true // cli.py/__init__ ở gốc src → bảo thủ đủ
    } else if (f.startsWith('design/database/')) {
      targets.add('../design/database/kiem_thu.py')
      targets.add('tests/core/test_schema.py')
    } else if (f.startsWith('engine/')) {
      full = true // pyproject/uv.lock/packaging → đủ
    }
  }
  if (full) return { targets: [], full: true, relevant: true }
  return { targets: [...targets].sort(), full: false, relevant }
}

// ---------------- lệnh (spec kind uv/pnpm/node, chạy không shell) ----------------

/** Lệnh test (fast lane) theo nhu cầu + tập tệp đổi. `package` không bao giờ chạy ở máy. */
export function buildCommands(needs, files = []) {
  const cmds = []
  const eng = enginePytestTargets(files)
  if (needs.engine === 'docs') {
    cmds.push({ label: 'engine (chỉ nhóm đọc tài liệu)', kind: 'uv', args: ['run', '--locked', 'pytest', 'tests/indexing/test_docs_secrets.py', '-q'], cwd: join(root, 'engine') })
  } else if (needs.engine === 'full' && eng.relevant) {
    if (!eng.full && eng.targets.length) {
      cmds.push({ label: `engine (targeted: ${eng.targets.join(', ')})`, kind: 'uv', args: ['run', '--locked', 'pytest', ...eng.targets, '-q'], cwd: join(root, 'engine') })
    } else {
      cmds.push({ label: 'engine (pytest full)', kind: 'uv', args: ['run', '--locked', 'pytest', '-q', '-n', '2'], cwd: join(root, 'engine') })
    }
  }
  const desk = desktopVitestTargets(files)
  if (desk.relevant) {
    if (!desk.full && desk.targets.length) {
      cmds.push({ label: `desktop (targeted: ${desk.targets.length} tệp test)`, kind: 'pnpm', args: ['--filter', '@nexgraph/desktop', 'exec', 'vitest', 'run', ...desk.targets, '--maxWorkers', '2'], cwd: root })
    } else {
      cmds.push({ label: 'desktop (vitest full)', kind: 'pnpm', args: ['--filter', '@nexgraph/desktop', 'exec', 'vitest', 'run', '--maxWorkers', '2'], cwd: root })
    }
  }
  return cmds
}

/** `pnpm test:full` (--all): đủ engine + SQLite + desktop + lint/typecheck/rules/licenses. */
export function fullCommands() {
  return [
    { label: 'engine (pytest full)', kind: 'uv', args: ['run', '--locked', 'pytest', '-q', '-n', '2'], cwd: join(root, 'engine') },
    { label: 'SQLite (kiem_thu.py)', kind: 'uv', args: ['run', '--locked', 'python', '-X', 'utf8', '../design/database/kiem_thu.py'], cwd: join(root, 'engine') },
    { label: 'desktop (vitest full)', kind: 'pnpm', args: ['--filter', '@nexgraph/desktop', 'exec', 'vitest', 'run', '--maxWorkers', '2'], cwd: root },
    { label: 'typecheck', kind: 'pnpm', args: ['typecheck'], cwd: root },
    { label: 'lint (ruff+mypy+biome)', kind: 'pnpm', args: ['lint'], cwd: root },
    { label: 'luật module (rules:strict)', kind: 'pnpm', args: ['rules:strict'], cwd: root },
    { label: 'kiểm giấy phép', kind: 'node', args: ['tools/ci/check-licenses.mjs'], cwd: root },
  ]
}

function runSpec(spec) {
  const env = cleanEnv()
  if (spec.kind === 'uv') return spawnSync('uv', spec.args, { cwd: spec.cwd, stdio: 'inherit', env })
  if (spec.kind === 'node') return spawnSync(process.execPath, spec.args, { cwd: spec.cwd, stdio: 'inherit', env })
  const { node, pnpm } = pnpmBin()
  if (pnpm) return spawnSync(node, [pnpm, ...spec.args], { cwd: spec.cwd, stdio: 'inherit', env })
  return spawnSync('pnpm', spec.args, { cwd: spec.cwd, stdio: 'inherit', env })
}

function describe(needs) {
  const engine = { full: 'engine (pytest)', docs: 'engine (chỉ đọc tài liệu)', skip: 'no-op' }[needs.engine]
  const desktop = needs.desktop ? 'desktop (vitest)' : 'no-op'
  const pkg = needs.package ? 'cần đóng gói (chỉ tag v*/dispatch, không chạy ở máy)' : 'no-op'
  return { engine, desktop, package: pkg }
}

export function main(argv = process.argv.slice(2)) {
  const dryRun = argv.includes('--dry-run')
  const all = argv.includes('--all')
  let scope
  if (all) {
    scope = { mode: 'all', needs: { ...ALL }, files: [] }
  } else {
    const { base, ok: baseOk } = resolveBase(root)
    const col = collectChangedFiles({ base: baseOk ? base : null, cwd: root })
    if (!baseOk) scope = { mode: 'all', needs: { ...ALL }, files: col.files, reason: 'không xác định được nhánh cơ sở → chạy đủ' }
    else if (!col.ok) scope = { mode: 'all', needs: { ...ALL }, files: col.files, reason: col.error }
    else if (col.files.length === 0) scope = { mode: 'clean', needs: classify([]) /* không dùng */, files: [] }
    else scope = { mode: 'diff', needs: classify(col.files), files: col.files }
  }

  console.log(`Phạm vi (${scope.mode === 'clean' ? 'cây sạch' : scope.mode === 'all' ? 'đủ (full)' : 'theo diff'}):`)
  if (scope.reason) {
    console.log(`  lý do: ${scope.reason}`)
  } else if (scope.mode === 'diff') {
    const d = describe(scope.needs)
    console.log(`  engine:   ${d.engine}`)
    console.log(`  desktop:  ${d.desktop}`)
    console.log(`  package:  ${d.package}`)
    if (scope.files.length) console.log(`  ${scope.files.length} tệp đổi: ${scope.files.slice(0, 12).join(', ')}${scope.files.length > 12 ? '…' : ''}`)
  }
  if (scope.mode === 'clean') {
    console.log('  (cây sạch, không có tệp đổi → không chạy test)')
    return 0
  }

  const cmds = scope.mode === 'all' ? fullCommands() : buildCommands(scope.needs, scope.files)
  if (dryRun) {
    if (cmds.length) {
      console.log(all ? 'Sẽ chạy (test:full, dry-run):' : 'Sẽ chạy (dry-run, không thực thi):')
      for (const c of cmds) console.log(`  - ${c.label}: ${c.args.join(' ')}`)
    } else {
      console.log('  - không có test cần chạy (toàn no-op)')
    }
    return 0
  }
  if (!cmds.length) return 0
  let failed = 0
  for (const c of cmds) {
    console.log(`\n===== ${c.label} =====`)
    const r = runSpec(c)
    if (r.error || r.status !== 0) {
      failed = r.status || 1
      console.error(`\n${c.label} thất bại (exit ${r.status == null ? '?' : r.status})${r.error ? `: ${r.error.message}` : ''}`)
    }
  }
  return failed
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main()
}
