#!/usr/bin/env node
// Chọn phần CI cần chạy theo danh sách tệp đổi (job `changes` của .github/workflows/ci.yml).
//
// Nguyên tắc: chỉ BỎ phần việc khi chắc tệp đổi không ảnh hưởng tới nó; đường dẫn chưa biết/hỏng/lỗi
// thì chạy đủ (`--all`). Job bắt buộc (engine, desktop) không bị bỏ, chỉ bỏ các bước nặng, để mọi sự
// kiện luôn có đủ kết quả.
//
// Chọn phạm vi theo sự kiện (CI-03):
//   - pull_request: theo danh sách tệp của PR (`--files`, lấy từ gh api). Lỗi lấy danh sách hoặc
//     PR > 3000 tệp → `--all`.
//   - push main: `--base <sha>` = SHA của lượt push main THÀNH CÔNG gần nhất của đúng workflow này.
//     Shell (job changes) kiểm `git merge-base --is-ancestor <sha> HEAD` trước khi dùng; thiếu base,
//     lỗi API, lịch sử lạ/force-push, quá hạn → `--all`. KHÔNG tin `event.before` khi cancel-in-progress.
//   - tag v*, schedule, workflow_dispatch: `--all` (chạy đủ).
//
// `package` chỉ thực sự CHẠY khi tag v* hoặc workflow_dispatch; `classify(...).package` chỉ ĐÁNH DẤU
// "tệp này cần đóng gói", không tự chạy (tên ghi rõ trong summarize theo sự kiện). Chỉ ảnh trong docs/
// và design/, fixture E2E, và các tệp config/CI là đầu vào chéo của test (đã kiểm khi viết luật).
//
// Dùng: node tools/ci/changes.mjs --files <tệp danh sách> | --base <sha> | --all
//   Ghi engine=full|docs|skip, desktop|package=true|false vào $GITHUB_OUTPUT (nếu có) và in JSON.
import { appendFileSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

export const ALL = Object.freeze({ engine: 'full', desktop: true, package: true })

const ENGINE_LEVEL = { skip: 0, docs: 1, full: 2 }

/** Tệp chỉ có tác dụng khi đóng gói: cấu hình electron-builder, spec PyInstaller, runtime Nex ghim,
 *  script kiểm/smoke bộ cài, đường smoke trong main process. Chỉ được DÙNG khi tag v* / dispatch. */
const PACKAGING = [
  /^engine\/packaging\//,
  /^engine\/(pyproject\.toml|uv\.lock)$/,
  /^apps\/desktop\/(electron-builder\.yml|nex-runtime\.json)$/,
  /^apps\/desktop\/build\//,
  /^apps\/desktop\/scripts\//,
  /^apps\/desktop\/src\/main\/app\/smoke[^/]*\.ts$/,
]
const DOC_DESIGN_IMAGE = /\.(png|jpe?g|webp|gif|svg|ico|icns)$/i
const need = (engine, desktop, pkg) => ({ engine, desktop, package: pkg })

/** Phần CI một tệp cần. Thứ tự luật quan trọng: luật cụ thể trước, tệp lạ rơi về ALL. */
function needOf(file) {
  const f = file.replaceAll('\\', '/')
  const md = f.endsWith('.md')
  const base = (() => {
    if (f.startsWith('.github/') || f.startsWith('tools/ci/')) return ALL
    // Đi kèm bộ cài (extraResources), không phải tài liệu thường.
    if (['THIRD_PARTY_LICENSES.md', 'NOTICE', 'LICENSE'].includes(f)) return need('docs', true, true)
    if (f.startsWith('engine/tests/fixtures/')) return need('full', true, false)
    if (f.startsWith('engine/tests/')) return need('full', false, false)
    if (f.startsWith('design/database/')) return need('full', false, false)
    if ((f.startsWith('apps/desktop/') || f.startsWith('packages/')) && (f.includes('/test/') || /\.test\.[cm]?[jt]sx?$/.test(f))) {
      return need('skip', true, false)
    }
    if (f.startsWith('apps/desktop/src/renderer/')) return need('skip', true, false)
    if (f === 'apps/desktop/package.json') return ALL
    if (['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'].includes(f)) return ALL
    if (PACKAGING.some((re) => re.test(f))) {
      if (f.startsWith('engine/packaging/')) return need('skip', false, true)
      // Dependency của engine: đổi cả test lẫn bộ cài (PyInstaller thiếu hidden import).
      if (f.startsWith('engine/')) return need('full', true, true)
      return need('skip', true, true)
    }
    if (f.startsWith('apps/desktop/') || f.startsWith('packages/')) return need('skip', true, false)
    if (md) return need('docs', false, false)
    if (f.startsWith('engine/')) return need('full', true, false)
    // Chỉ ảnh trong docs/ và design/ là đầu vào test desktop (agent-images.test.ts đọc ảnh nghiệm thu và logo).
    // Tệp dữ liệu/sơ đồ không phải ảnh (.json, .html, .css, .js, .csv…) không ảnh hưởng engine hay desktop.
    if (f.startsWith('docs/') || f.startsWith('design/')) {
      return need('skip', DOC_DESIGN_IMAGE.test(f), false)
    }
    return ALL
  })()
  // Mọi .md đều là đầu vào của test_docs_secrets.
  return md && base.engine === 'skip' ? { ...base, engine: 'docs' } : base
}

/** Danh sách tệp đổi từ `<base>..HEAD`: dùng `git log --name-only -z --no-renames` để gom MỌI path
 *  được chạm trong khoảng commit (rename CẢ HAI phía + tệp bị xoá + unicode), không như tree-diff
 *  (`git diff base..HEAD`) chỉ thấy thay đổi net và bỏ rename/delete xảy ra sau base. */
export function gitDiffFromBase(base, cwd = process.cwd()) {
  const r = spawnSync('git', ['log', '--name-only', '-z', '--no-renames', '--format=', `${base}..HEAD`], { cwd, encoding: 'utf8' })
  if (r.status !== 0 || r.error) {
    return { files: [], ok: false, error: r.error?.message || `git log exit ${r.status}` }
  }
  const seen = new Set()
  for (const p of String(r.stdout || '').split('\0')) {
    const f = p.trim()
    if (f) seen.add(f)
  }
  return { files: [...seen].sort(), ok: true }
}

/** `package` có chạy thật hay chỉ "được đánh dấu": chỉ tag v* hoặc dispatch mới đóng gói. */
export function packageRuns(event = process.env.EVENT, ref = process.env.GITHUB_REF) {
  return event === 'workflow_dispatch' || /^refs\/tags\/v/.test(ref || '')
}

/** Quyết định phạm vi theo sự kiện (song song với shell của job `changes`):
 *  PR có danh sách tệp hợp lệ → `--files`; push main có SHA successful hợp lệ → `--base`; còn lại → `--all`. */
export function pickMode(event, { hasFiles = false, overLimit = false, hasBase = false } = {}) {
  if (event === 'pull_request') return hasFiles && !overLimit ? 'files' : 'all'
  if (event === 'push') return hasBase ? 'base' : 'all'
  return 'all' // schedule, workflow_dispatch, tag (push tag không có base vì job chỉ lấy base cho main)
}

/** Tóm tắt phạm vi cho GITHUB_STEP_SUMMARY: phân biệt job thật chạy test và no-op (bị bỏ vì
 *  không có tệp ảnh hưởng), báo package theo điều kiện thực của sự kiện (không báo "chạy" nếu chỉ classify). */
export function summarize(result, pkgRuns = false) {
  const engine = result.engine === 'full' ? 'chạy đủ (pytest + kiem_thu.py)'
    : result.engine === 'docs' ? 'chỉ nhóm đọc tài liệu (test_docs_secrets.py)'
    : 'no-op (không tệp engine đọc)'
  const pkg = !result.package ? 'no-op'
    : pkgRuns ? 'đóng gói + smoke bộ cài (thật)'
    : 'cần đóng gói — chỉ chạy khi tag v*/dispatch'
  return [
    '## Phạm vi CI theo tệp đổi',
    '',
    '| Phần | Phạm vi |',
    '|---|---|',
    `| engine | ${engine} |`,
    `| desktop | ${result.desktop ? 'chạy test (vitest + smoke checkout)' : 'no-op'} |`,
    `| package | ${pkg} |`,
  ].join('\n')
}

/** Hợp phần CI cần của mọi tệp. Không có danh sách (lỗi API, PR rỗng) thì chạy tất cả. */
export function classify(files) {
  if (!Array.isArray(files) || files.length === 0) return { ...ALL }
  const out = need('skip', false, false)
  for (const file of files) {
    const n = needOf(file)
    if (ENGINE_LEVEL[n.engine] > ENGINE_LEVEL[out.engine]) out.engine = n.engine
    out.desktop ||= n.desktop
    out.package ||= n.package
  }
  return out
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const at = args.indexOf('--files')
  const bi = args.indexOf('--base')
  let result = { ...ALL }
  let pkgRuns = packageRuns()
  if (at >= 0 && !args.includes('--all')) {
    try {
      result = classify(readFileSync(args[at + 1], 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean))
    } catch (error) {
      console.error(`Không đọc được danh sách tệp, chạy tất cả: ${error.message}`)
    }
  } else if (bi >= 0 && !args.includes('--all')) {
    const d = gitDiffFromBase(args[bi + 1])
    if (d.ok && d.files.length) result = classify(d.files)
    else {
      console.error(`Diff so với base ${args[bi + 1]} rỗng/không chạy được, chạy tất cả`)
    }
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(result).map(([k, v]) => `${k}=${v}\n`).join(''))
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summarize(result, pkgRuns)}\n`)
  }
  console.log(JSON.stringify(result))
}
