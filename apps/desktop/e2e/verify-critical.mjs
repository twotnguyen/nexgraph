#!/usr/bin/env node
// Cổng fail-closed cho E2E @critical (TEST-04): đọc báo cáo JSON của Playwright và chỉ cho qua khi MỌI kịch bản
// critical bắt buộc đều CÓ trong báo cáo và đạt ngay lần chạy chính thức: status 'expected' VÀ expectedStatus 'passed'
// VÀ đúng 1 attempt 'passed' (không skipped/fixme/test.fail, không flaky/retry-mới-xanh).
// Thiếu báo cáo, báo cáo hỏng, thiếu/trùng/skipped/flaky/failed, hay có spec @critical lạ chưa đăng ký đều → exit 1.
// Dùng: node apps/desktop/e2e/verify-critical.mjs <playwright-report.json>
import { readFileSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Mã kịch bản critical bắt buộc (khớp `[ID]` trong tiêu đề spec). Thêm spec @critical mới = thêm vào đây. */
export const REQUIRED_CRITICAL = [
  'E2E-CORE-SMOKE', // smoke cốt lõi: mở dự án, index, tìm, mở tệp, sửa
  'E2E-EDITOR-IMPACT', // editor lưu + Vùng ảnh hưởng
  'E2E-WEBVIEW', // render nxpage:// trong <webview> và chặn mạng ngoài (bảo mật: không CDN)
  'E2E-NEX-COLDSTART', // runtime Nex cold start cô lập
  'E2E-NEX-CITE', // lazy-start + kiểm chứng trích dẫn thật/giả
  'E2E-NEX-EDIT' // duyệt / từ chối / hoàn tác
]

function collectSpecs(suites, out = []) {
  for (const suite of suites ?? []) {
    for (const spec of suite.specs ?? []) out.push(spec)
    collectSpecs(suite.suites, out)
  }
  return out
}

/** Lỗi của MỘT test (một project) trong spec critical; rỗng = đạt đúng chuẩn. */
function testProblems(id, t) {
  const results = Array.isArray(t.results) ? t.results : []
  const seen = results.map((r) => r?.status).join(',') || 'không có kết quả'
  const problems = []
  if (t.status !== 'expected') problems.push(`status=${t.status}`)
  if (t.expectedStatus !== 'passed') problems.push(`expectedStatus=${t.expectedStatus} (phải là passed; cấm skip/fixme/test.fail)`)
  if (results.length === 0) problems.push('không có kết quả chạy')
  else if (results.length > 1) problems.push(`${results.length} attempt (critical phải đạt ngay lần đầu, không retry)`)
  if (results.some((r) => r?.status !== 'passed')) problems.push('có attempt không ở trạng thái passed')
  return problems.length > 0 ? [`critical ${id} KHÔNG ĐẠT: ${problems.join('; ')} (kết quả: ${seen})`] : []
}

/** Trả danh sách lỗi (rỗng = đạt). Hàm thuần để test được. */
export function evaluateCritical(report, required = REQUIRED_CRITICAL) {
  const problems = []
  if (!report || typeof report !== 'object') return ['Báo cáo Playwright không hợp lệ']
  if (Array.isArray(report.errors) && report.errors.length > 0) {
    problems.push(`Playwright báo ${report.errors.length} lỗi toàn cục (cấu hình/import/worker)`)
  }
  const specs = collectSpecs(report.suites)
  // JSON reporter bỏ dấu '@' khỏi tag; chấp nhận cả hai dạng.
  const critical = specs.filter((spec) => (spec.tags ?? []).some((tag) => tag === 'critical' || tag === '@critical'))
  const idOf = (spec) => /^\[([A-Z0-9-]+)\]/.exec(spec.title)?.[1]

  for (const id of required) {
    const found = critical.filter((spec) => idOf(spec) === id)
    if (found.length === 0) {
      problems.push(`THIẾU critical ${id} (không có trong báo cáo hoặc mất tag @critical)`)
      continue
    }
    if (found.length > 1) problems.push(`TRÙNG critical ${id} (${found.length} spec)`)
    for (const spec of found) {
      const tests = spec.tests ?? []
      if (tests.length === 0) problems.push(`critical ${id} không có test nào chạy`)
      for (const t of tests) problems.push(...testProblems(id, t))
    }
  }
  for (const spec of critical) {
    const id = idOf(spec)
    if (!id || !required.includes(id)) problems.push(`spec @critical chưa đăng ký trong REQUIRED_CRITICAL: "${spec.title}"`)
  }
  return problems
}

/**
 * Có đang chạy như CLI không? So đường dẫn đã resolve (không so URL thô) và không phân biệt hoa/thường trên Windows,
 * vì `process.argv[1]` có thể là `C:\a\b.mjs`/`c:/a/b.mjs` còn `import.meta.url` là `file:///C:/a/b.mjs`.
 */
export function isMainModule(metaUrl, argv1, platform = process.platform) {
  if (!argv1) return false
  const win = platform === 'win32'
  const path = win ? win32 : posix
  const norm = (p) => (win ? p.replaceAll('\\', '/').toLowerCase() : p)
  try {
    return norm(path.resolve(fileURLToPath(metaUrl, { windows: win }))) === norm(path.resolve(argv1))
  } catch {
    return false
  }
}

function main() {
  const file = process.argv[2]
  if (!file) {
    console.error('::error::Thiếu đường dẫn báo cáo JSON Playwright')
    process.exit(2)
  }
  let report
  try {
    report = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    console.error(`::error::Không đọc được báo cáo critical (${file}): ${error instanceof Error ? error.message : error}`)
    process.exit(1)
  }
  const problems = evaluateCritical(report)
  if (problems.length > 0) {
    for (const p of problems) console.error(`::error::${p}`)
    process.exit(1)
  }
  console.log(`E2E critical OK: ${REQUIRED_CRITICAL.length}/${REQUIRED_CRITICAL.length} kịch bản đạt.`)
}

if (isMainModule(import.meta.url, process.argv[1])) main()
