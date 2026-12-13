#!/usr/bin/env node
// Chọn phần CI cần chạy cho một PR theo danh sách tệp đổi (job `changes` của .github/workflows/ci.yml).
//
// Nguyên tắc: chỉ BỎ phần việc khi chắc tệp đổi không ảnh hưởng tới nó; đường dẫn chưa biết thì chạy đủ.
// Push lên main và tag luôn chạy đủ (job truyền `--all`), nên thứ lọt qua bộ lọc của PR vẫn bị bắt
// ngay trên commit merge. Job bắt buộc (engine, desktop) không bị bỏ, chỉ bỏ các bước nặng, để 6 check
// của ruleset `main-guard` luôn có kết quả.
//
// `package` (đóng gói + smoke bộ cài, 7–11 phút) KHÔNG còn là check bắt buộc của PR (CI-02, Tình đồng ý
// 27/11/2026): PR chỉ đóng gói khi đổi tệp chuyên về đóng gói (PACKAGING) hoặc dependency; mọi commit
// trên main vẫn đóng gói, release vẫn chờ package xanh.
//
// Đầu vào của test nằm ngoài thư mục của chính nó (đã kiểm khi viết luật):
//   - engine/tests/indexing/test_docs_secrets.py quét MỌI tệp *.md của repo  → .md bật engine 'docs'
//   - engine/tests/core/test_schema.py và design/database/kiem_thu.py đọc design/database/* → engine 'full'
//   - engine/tests/repo/test_version_consistency.py đọc package.json gốc và của desktop
//   - test desktop đọc .github/workflows/ci.yml, tools/ci/*, engine/tests/fixtures/** (E2E),
//     ảnh trong docs/ và design/ (agent-images.test.ts)                         → chỉ tệp ảnh ở đó bật desktop
//
// Dùng: node tools/ci/changes.mjs --files <tệp danh sách> | --all
//   Ghi engine=full|docs|skip, desktop|package=true|false vào $GITHUB_OUTPUT (nếu có) và in JSON.
import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const ALL = Object.freeze({ engine: 'full', desktop: true, package: true })

const ENGINE_LEVEL = { skip: 0, docs: 1, full: 2 }

/** Tệp chỉ có tác dụng khi đóng gói: cấu hình electron-builder, spec PyInstaller, runtime Nex ghim,
 *  script kiểm/smoke bộ cài, đường smoke trong main process. Đổi những tệp này thì PR đóng gói. */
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

/** Tóm tắt phạm vi cho GITHUB_STEP_SUMMARY: phân biệt job thật chạy test và no-op (bị bỏ vì
 *  không có tệp ảnh hưởng), để người xem CI không nhầm no-op với "chạy qua xanh". */
export function summarize(result) {
  const engine = result.engine === 'full' ? 'chạy đủ (pytest + kiem_thu.py)'
    : result.engine === 'docs' ? 'chỉ nhóm đọc tài liệu (test_docs_secrets.py)'
    : 'no-op (không tệp engine đọc)'
  return [
    '## Phạm vi CI theo tệp đổi',
    '',
    '| Phần | Phạm vi |',
    '|---|---|',
    `| engine | ${engine} |`,
    `| desktop | ${result.desktop ? 'chạy test (vitest + smoke checkout)' : 'no-op'} |`,
    `| package | ${result.package ? 'đóng gói + smoke bộ cài' : 'no-op'} |`,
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
  let result = { ...ALL }
  if (!args.includes('--all') && at >= 0) {
    try {
      result = classify(readFileSync(args[at + 1], 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean))
    } catch (error) {
      console.error(`Không đọc được danh sách tệp, chạy tất cả: ${error.message}`)
    }
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(result).map(([k, v]) => `${k}=${v}\n`).join(''))
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summarize(result)}\n`)
  }
  console.log(JSON.stringify(result))
}
