#!/usr/bin/env node
// tools/ci/quick.mjs — lệnh test nhanh cục bộ cho thay đổi nhỏ (TEST-03).
//
// Chọn tập lệnh kiểm thử theo tập tệp đổi cục bộ (untracked, staged, đổi đang có, commit local)
// rồi chạy **fast lane**: gom đủ CẢ HAI phía của rename và cả tệp bị xoá (git `-z --no-renames`),
// nhắm theo đồ thị import (`vitest related`) và thư mục pytest tương ứng thay vì chạy ngay toàn bộ suite.
// Không chắc nhắm đúng thì **fallback chạy ĐỦ bảo thủ** — không để phạm vi trống "qua xanh" giả.
//
// Không chạy app; số worker tự chọn theo số lõi (`QUICK_WORKERS=2` để hạ); không đóng gói (chỉ CI tag/dispatch).
// Chạy không qua shell và không spawn `.cmd` trực tiếp (Node `process.execPath` + `npm_execpath` khi có).
// Thất bại ở bất kỳ bước nào lan ra mã exit (không nuốt lỗi).
//
// Dùng:
//   pnpm test:quick                       # chọn theo diff rồi chạy (nên chạy qua pnpm để có npm_execpath)
//   node tools/ci/quick.mjs --dry-run     # chỉ in kế hoạch, không chạy
//   node tools/ci/quick.mjs --all         # = pnpm test:full
//   QUICK_BASE=<ref> pnpm test:quick      # nhánh cơ sở tường minh cho commit local
import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ALL, classify, gitDiffFromBase, splitNul, unknownFiles } from './changes.mjs'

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

/**
 * Lệnh thật để chạy pnpm không qua shell. Có `npm_execpath` trỏ tới pnpm → `node <pnpm.cjs>`.
 * Windows không có (chạy `node tools/ci/quick.mjs` trực tiếp): `pnpm` chỉ là `pnpm.cmd` nên spawn trần
 * lỗi ENOENT/EINVAL → thử `%APPDATA%\npm\node_modules\pnpm\bin\pnpm.cjs`, không có thì báo lỗi rõ (không đoán shell,
 * vì tên tệp trong đối số có thể chứa ký tự đặc biệt của cmd.exe).
 */
export function pnpmCommand(args, { env = process.env, platform = process.platform, exists = existsSync, nodePath = process.execPath } = {}) {
  const node = env.npm_node_execpath || nodePath
  const execpath = env.npm_execpath || ''
  if (execpath && /pnpm/i.test(basename(execpath.replaceAll('\\', '/')))) return { command: node, args: [execpath, ...args] }
  if (platform === 'win32') {
    const cjs = env.APPDATA ? `${env.APPDATA}\\npm\\node_modules\\pnpm\\bin\\pnpm.cjs` : ''
    if (cjs && exists(cjs)) return { command: node, args: [cjs, ...args] }
    return { error: 'Windows: không tìm thấy pnpm.cjs; hãy chạy qua `pnpm test:quick` (có npm_execpath).' }
  }
  return { command: 'pnpm', args }
}

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return { ok: r.status === 0 && !r.error, out: String(r.stdout || ''), code: r.status }
}

/** Ref có trỏ tới commit thật không (từ chối ref bắt đầu bằng `-`). */
function refExists(ref, cwd) {
  return !!ref && !ref.startsWith('-') && git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd).ok
}

/** Nhánh cơ sở cho commit local: QUICK_BASE rõ, rồi upstream, rồi origin/main/main. */
export function resolveBase(cwd = process.cwd()) {
  const explicit = (process.env.QUICK_BASE || '').trim()
  if (explicit) return { base: explicit, ok: true }
  const up = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], cwd)
  const upRef = up.out.trim() // chỉ trim ref (rev-parse in thêm newline), không đụng path ở nơi khác
  if (up.ok && upRef && upRef !== 'HEAD' && refExists(upRef, cwd)) return { base: upRef, ok: true }
  for (const cand of ['origin/main', 'main']) {
    if (!refExists(cand, cwd)) continue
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
    for (const f of splitNul(r.out)) files.add(f) // không trim path
  }
  add(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd), 'ls-files --others')
  add(git(['diff', '--cached', '--name-only', '-z', '--no-renames'], cwd), 'diff --cached')
  add(git(['diff', '--name-only', '-z', '--no-renames'], cwd), 'diff')
  if (base) {
    // Net diff merge-base(base, HEAD)→HEAD: không lẫn phía remote/base đã đi tiếp hay merge-resolution của base.
    // Ref sai/không có merge-base → error → main fallback chạy ĐỦ.
    const d = gitDiffFromBase(base, cwd)
    if (d.ok) for (const f of d.files) files.add(f)
    else error = error || `không lấy được diff so với ${base}: ${d.error}`
  }
  return { files: [...files].sort(), ok: !error, error }
}

// ---------------- fast lane: nhắm kiểm thử theo module ----------------

const APPS_DESKTOP = 'apps/desktop/'
const PACKAGES = 'packages/contracts/'
/** Các packet engine ánh xạ 1:1 src/<pkg> → tests/<pkg>. */
const ENGINE_MODULES = ['adapters', 'analysis', 'core', 'indexing', 'interfaces', 'pipeline', 'storage']
/** Tầng nền mà các module khác phụ thuộc: chỉ chạy test cùng tên sẽ sót hồi quy → chạy đủ engine. */
const ENGINE_FOUNDATION = ['core', 'storage']

export function isDesktopTestFile(f) {
  return (
    f.startsWith(APPS_DESKTOP + 'test/') ||
    ((f.startsWith(APPS_DESKTOP) || f.startsWith(PACKAGES)) && /\.(test|spec)\.[cm]?[jt]sx?$/.test(f))
  )
}

function isDesktopSource(f) {
  return (f.startsWith(APPS_DESKTOP + 'src/') || f.startsWith(PACKAGES + 'src/')) && !isDesktopTestFile(f)
}

const R = 'src/renderer/src/'
/**
 * Test đọc thẳng mã nguồn/CSS bằng `readFileSync` nên đồ thị import của `vitest related` không thấy:
 * phải liệt kê ở đây (đường dẫn theo cwd apps/desktop). Thêm test kiểu này thì thêm vào danh sách.
 */
export const SOURCE_GUARDS = [
  `${R}app/ipc-errors.test.ts`,
  `${R}i18n/keys.test.ts`,
  `${R}i18n/labels.test.ts`,
  `${R}i18n/plural.test.ts`,
  `${R}i18n/source-names.test.ts`,
  `${R}i18n/strings.test.ts`,
  `${R}shared/lib/errorText.test.ts`,
  'test/ipc-channels.test.ts',
]
export const CSS_GUARDS = ['test/monaco-overflow.test.ts']
const E2E_GUARDS = ['test/ci-tier.test.ts']

/** Số worker: mặc định để công cụ tự chọn theo số lõi; máy yếu đặt `QUICK_WORKERS=2`. */
export function workerLimit(env = process.env) {
  const value = (env.QUICK_WORKERS || '').trim()
  return /^[1-9]\d*$/.test(value) ? value : ''
}
const pytestWorkers = () => ['-n', workerLimit() || 'auto']
const vitestWorkers = () => (workerLimit() ? ['--maxWorkers', workerLimit()] : [])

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
/** Tệp dùng chung cho CẢ engine lẫn desktop: lockfile/workspace và workflow CI → chạy đủ hai suite. */
function isSharedInput(f) {
  return f === 'pnpm-lock.yaml' || f === 'pnpm-workspace.yaml' || f.startsWith('.github/workflows/')
}

function isEngineRelevant(f) {
  if (f.startsWith('engine/') || f.startsWith('design/database/')) return true
  if (isSharedInput(f)) return true
  if (f === 'package.json' || f === 'apps/desktop/package.json') return true
  if (f.endsWith('.md')) return true
  return false
}

const META_TESTS = ['ci-changes.test.ts', 'ci-tier.test.ts', 'lint-script.test.ts', 'ci-action.test.ts']

/** Tập tệp test Vitest cần chạy cho một lần đổi desktop; `relevant=false` = không có tệp desktop (bỏ qua). */
/**
 * Đường dẫn gốc repo → bộ lọc vitest hợp lệ khi chạy `pnpm --filter @nexgraph/desktop exec` (cwd = apps/desktop).
 * Vitest so bộ lọc với đường dẫn tương đối theo cwd đó: `apps/desktop/test/x.test.ts` KHÔNG khớp (`test/x.test.ts` mới khớp);
 * packages/contracts nằm ngoài root nên dùng `../../packages/...`.
 */
export function vitestPath(f) {
  return f.startsWith(APPS_DESKTOP) ? f.slice(APPS_DESKTOP.length) : `../../${f}`
}

const SPEC_RE = /\.(test|spec)\.[cm]?[jt]sx?$/
/** Tệp bắt buộc chạy đủ desktop: giấy phép đi kèm bộ cài do test desktop kiểm. */
const LICENSE_FILES = ['THIRD_PARTY_LICENSES.md', 'NOTICE', 'LICENSE']

/**
 * Chọn test desktop. `related=true`: `targets` gồm tệp nguồn + tệp test cho `vitest related` (chọn theo đồ thị import);
 * ngược lại `targets` là danh sách tệp test cho `vitest run`. Tệp không biết cách ánh xạ → `full`.
 */
export function desktopVitestTargets(files) {
  const relevant = files.some(isDesktopRelevant) || files.some((f) => LICENSE_FILES.includes(f))
  const sources = new Set()
  const tests = new Set()
  const guard = (list) => {
    for (const t of list) tests.add(t)
  }
  let full = files.some((f) => LICENSE_FILES.includes(f) || isSharedInput(f)) // lockfile/workspace/workflow dùng chung → desktop đủ
  for (const f of files) {
    const exists = existsSync(join(root, f))
    if (f.startsWith(APPS_DESKTOP + 'e2e/')) {
      guard(E2E_GUARDS)
      if (!SPEC_RE.test(f)) {
        if (exists) sources.add(vitestPath(f))
        else full = true
      }
    } else if (isDesktopTestFile(f)) {
      if (!SPEC_RE.test(f)) full = true // setup/helper dưới test/ không phải test: ảnh hưởng mọi test
      else if (exists) tests.add(vitestPath(f))
      // test đã bị xoá/đổi tên đi: không đưa đường dẫn không tồn tại cho vitest
    } else if (isDesktopSource(f)) {
      // contracts chủ yếu là kiểu (import type bị xoá khi chạy) nên đồ thị import không thấy → đủ.
      if (f.startsWith(PACKAGES) || !exists) full = true
      else if (f.endsWith('.css')) guard(CSS_GUARDS)
      else {
        sources.add(vitestPath(f))
        guard(SOURCE_GUARDS)
      }
    } else if (isDesktopRelevant(f) && !isMetaInput(f)) {
      full = true // cấu hình, script, tài nguyên, ảnh nghiệm thu… → chạy đủ
    }
  }
  if (full) return { targets: [], full: true, related: false, relevant: true }
  if (files.some(isMetaInput)) for (const t of META_TESTS) tests.add(vitestPath(APPS_DESKTOP + 'test/' + t))
  if (files.includes('tools/ci/quick.mjs') || files.includes('tools/ci/quick.d.mts') ||
      files.includes('tools/ci/changes.mjs')) tests.add('test/quick.test.ts')
  // F9: đổi/đổi tên/xoá bộ luật module phải chạy test đọc thẳng script đó (đồ thị import không thấy).
  if (files.includes('tools/ci/module-rules.mjs')) tests.add(vitestPath(APPS_DESKTOP + 'test/module-rules-script.test.ts'))
  // F9 mở rộng: đổi/đổi tên/xoá package.json gốc phải chạy test đọc thẳng script luật module.
  if (files.includes('package.json')) tests.add(vitestPath(APPS_DESKTOP + 'test/module-rules-script.test.ts'))
  return { targets: [...sources, ...tests].sort(), full: false, related: sources.size > 0, relevant }
}

/** Tập mục tiêu pytest cho một lần đổi engine; `relevant=false` = không có tệp engine (bỏ qua). */
export function enginePytestTargets(files) {
  const relevant = files.some(isEngineRelevant)
  const targets = new Set()
  let full = false
  /** Thư mục tồn tại gần nhất (trong engine/tests) của đường dẫn tương đối với engine; không có → `tests`. */
  const nearestDir = (rel) => {
    let d = rel
    while (d.includes('/')) {
      d = d.slice(0, d.lastIndexOf('/'))
      if (d.startsWith('tests') && existsSync(join(root, 'engine', d)) && statSync(join(root, 'engine', d)).isDirectory()) return d
    }
    return 'tests'
  }
  for (const f of files) {
    if (f === 'engine/tests/conftest.py' || f === 'engine/tests/support.py' || f === 'engine/tests/gh_fake.py' || f.startsWith('engine/tests/fixtures/')) {
      full = true
    } else if (f.startsWith('engine/tests/')) {
      const rel = f.slice('engine/'.length) // relative với cwd engine
      const name = rel.slice(rel.lastIndexOf('/') + 1)
      const isTest = /^test_.*\.py$|_test\.py$/.test(name)
      // Tệp test còn tồn tại → chính nó. Test đã xoá, conftest lồng nhau, tệp dữ liệu/helper → thư mục gần nhất còn tồn tại.
      if (isTest && existsSync(join(root, 'engine', rel))) targets.add(rel)
      else targets.add(nearestDir(rel))
    } else if (f.startsWith('engine/src/nexgraph_engine/')) {
      const seg = f.slice('engine/src/nexgraph_engine/'.length).split('/')[0]
      if (ENGINE_FOUNDATION.includes(seg)) full = true
      else if (ENGINE_MODULES.includes(seg) && existsSync(join(root, 'engine', 'tests', seg))) targets.add(`tests/${seg}`)
      else full = true // cli.py/__init__ ở gốc src hoặc module chưa có thư mục test → bảo thủ đủ
    } else if (f.startsWith('design/database/')) {
      // kiem_thu.py là script uv python riêng (xem needsSqlite/buildCommands), KHÔNG đưa vào pytest.
      if (existsSync(join(root, 'engine/tests/core/test_schema.py'))) targets.add('tests/core/test_schema.py')
      else full = true
    } else if (f.endsWith('.md')) {
      if (existsSync(join(root, 'engine/tests/indexing/test_docs_secrets.py'))) targets.add('tests/indexing/test_docs_secrets.py')
      else full = true
    } else if (f === 'package.json' || f === 'apps/desktop/package.json' || isSharedInput(f)) {
      full = true // version/lockfile/workflow dùng chung → engine đủ
    } else if (f.startsWith('engine/')) {
      full = true // pyproject/uv.lock/packaging → đủ
    }
  }
  if (full) return { targets: [], full: true, relevant: true }
  return { targets: [...targets].sort(), full: false, relevant }
}

/** Có đổi design/database → phải chạy kiem_thu.py như script `uv run python` riêng (không phải pytest). */
export function needsSqlite(files) {
  return files.some((f) => f.startsWith('design/database/') || isSharedInput(f))
}

// ---------------- lệnh (spec kind uv/pnpm/node, chạy không shell) ----------------

/** Lệnh test (fast lane) theo nhu cầu + tập tệp đổi. `package` không bao giờ chạy ở máy. */
export function buildCommands(needs, files = []) {
  // Đường dẫn chưa biết (needOf rơi về ALL): không được ra lệnh rỗng hay đánh mất kiểm nào → chạy đủ.
  if (unknownFiles(files).length) return fullCommands()
  const cmds = []
  const eng = enginePytestTargets(files)
  const engineCwd = join(root, 'engine')
  const sqliteCmd = { label: 'SQLite (kiem_thu.py)', kind: 'uv', args: ['run', '--locked', 'python', '-X', 'utf8', '../design/database/kiem_thu.py'], cwd: engineCwd }
  // Dựa vào tệp thật (eng.relevant), không vào needs.engine: input hỗn hợp không được mất engine/SQLite.
  if (eng.relevant) {
    if (!eng.full && eng.targets.length) {
      cmds.push({ label: `engine (targeted: ${eng.targets.join(', ')})`, kind: 'uv', args: ['run', '--locked', 'pytest', ...eng.targets, '-q', ...pytestWorkers()], cwd: engineCwd })
    } else {
      cmds.push({ label: 'engine (pytest full)', kind: 'uv', args: ['run', '--locked', 'pytest', '-q', ...pytestWorkers()], cwd: engineCwd })
    }
    // Cần SQLite thì luôn đưa lệnh vào; thiếu kiem_thu.py → lệnh THẤT BẠI (không âm thầm bỏ qua).
    if (needsSqlite(files)) cmds.push(sqliteCmd)
  } else if (needs.engine === 'docs') {
    cmds.push({ label: 'engine (chỉ nhóm đọc tài liệu)', kind: 'uv', args: ['run', '--locked', 'pytest', 'tests/indexing/test_docs_secrets.py', '-q'], cwd: engineCwd })
  }
  const desk = desktopVitestTargets(files)
  if (desk.relevant) {
    if (!desk.full && desk.targets.length) {
      // `related` không thấy test nào (tệp chỉ có kiểu) vẫn là hợp lệ; typecheck/CI kiểm phần đó.
      const mode = desk.related ? ['related', '--run', '--passWithNoTests'] : ['run']
      const label = desk.related ? 'desktop (test liên quan theo import)' : `desktop (targeted: ${desk.targets.length} tệp test)`
      cmds.push({ label, kind: 'pnpm', args: ['--filter', '@nexgraph/desktop', 'exec', 'vitest', ...mode, ...desk.targets, ...vitestWorkers()], cwd: root })
    } else {
      cmds.push({ label: 'desktop (vitest full)', kind: 'pnpm', args: ['--filter', '@nexgraph/desktop', 'exec', 'vitest', 'run', ...vitestWorkers()], cwd: root })
    }
  }
  return cmds
}

/** `pnpm test:full` (--all): đủ engine + SQLite + desktop + lint/typecheck/rules/licenses. */
export function fullCommands() {
  return [
    { label: 'engine (pytest full)', kind: 'uv', args: ['run', '--locked', 'pytest', '-q', ...pytestWorkers()], cwd: join(root, 'engine') },
    { label: 'SQLite (kiem_thu.py)', kind: 'uv', args: ['run', '--locked', 'python', '-X', 'utf8', '../design/database/kiem_thu.py'], cwd: join(root, 'engine') },
    { label: 'desktop (vitest full)', kind: 'pnpm', args: ['--filter', '@nexgraph/desktop', 'exec', 'vitest', 'run', ...vitestWorkers()], cwd: root },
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
  const p = pnpmCommand(spec.args)
  if (p.error) return { status: null, error: new Error(p.error) }
  return spawnSync(p.command, p.args, { cwd: spec.cwd, stdio: 'inherit', env })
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
    else {
      const unknown = unknownFiles(col.files)
      if (unknown.length) {
        scope = { mode: 'all', needs: { ...ALL }, files: col.files, reason: `đường dẫn chưa có luật (${unknown.slice(0, 5).join(', ')}${unknown.length > 5 ? '…' : ''}) → chạy đủ` }
      } else scope = { mode: 'diff', needs: classify(col.files), files: col.files }
    }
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
  // Báo lựa chọn THỰC (lệnh sẽ chạy), không chỉ phân loại, cả khi chạy thật lẫn dry-run.
  if (cmds.length) {
    console.log(dryRun ? (all ? 'Sẽ chạy (test:full, dry-run):' : 'Sẽ chạy (dry-run, không thực thi):') : 'Lựa chọn thực tế:')
    for (const c of cmds) console.log(`  - ${c.label}: ${c.args.join(' ')}`)
  } else {
    console.log('  - không có test cần chạy (toàn no-op)')
  }
  if (dryRun) return 0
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
