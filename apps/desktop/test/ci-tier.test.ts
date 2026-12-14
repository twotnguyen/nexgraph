import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { gitDiffFromBase, packageRuns, pickMode, summarize } from '../../../tools/ci/changes.mjs'
import { classifyNexFailure, formatNexChildReport, installNexWrapper, newStartupErrors, readNexChildReports } from '../e2e/nex-diagnostics'
import { evaluateCritical, isMainModule, REQUIRED_CRITICAL } from '../e2e/verify-critical.mjs'

const REPO_ROOT = join(__dirname, '..', '..', '..')
const E2E_DIR = join(__dirname, '..', 'e2e')
const CI_YML = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')

/** Tách thân từng job trong `jobs:` theo thụt lề 2 khoảng trắng (không cần thư viện YAML). */
function jobBlocks(yml: string): Record<string, string> {
  const jobs = yml.slice(yml.indexOf('\njobs:\n') + 1)
  const out: Record<string, string> = {}
  let name = ''
  for (const line of jobs.split('\n')) {
    const m = /^ {2}([a-z0-9-]+):\s*$/.exec(line)
    if (m) { name = m[1]; out[name] = ''; continue }
    if (name) out[name] += `${line}\n`
  }
  return out
}
const JOBS = jobBlocks(CI_YML)
const needsOf = (job: string): string[] => {
  const m = /^ {4}needs:\s*\[([^\]]*)\]/m.exec(JOBS[job] ?? '')
  return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : []
}

const rm = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'nexgraph-tier-'))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir } })
  git('init', '--initial-branch=main')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'NexGraph Test')
  return { dir, git }
}

describe('changes.mjs: package thật hay chỉ đánh dấu, theo sự kiện', () => {
  it('packageRuns: chỉ tag v* hoặc workflow_dispatch', () => {
    expect(packageRuns('workflow_dispatch', 'refs/heads/main')).toBe(true)
    expect(packageRuns('push', 'refs/tags/v1.2.3')).toBe(true)
    expect(packageRuns('push', 'refs/heads/main')).toBe(false)
    expect(packageRuns('schedule', 'refs/heads/main')).toBe(false)
    expect(packageRuns('pull_request', 'refs/pull/1/merge')).toBe(false)
  })

  it('summarize không báo "đóng gói thật" khi chỉ classify.package (pkgRuns=false)', () => {
    expect(summarize({ engine: 'skip', desktop: false, package: true }, false)).toContain('chỉ chạy khi tag')
    expect(summarize({ engine: 'skip', desktop: false, package: true }, true)).toContain('đóng gói + smoke')
    expect(summarize({ engine: 'skip', desktop: false, package: false }, true).match(/no-op/g)?.length).toBe(3)
  })
})

describe('changes.mjs: pickMode — ma trận sự kiện local/PR/main/rename/schedule/manual/failure', () => {
  it('PR có danh sách hợp lệ → files; trống/vượt hạn → all', () => {
    expect(pickMode('pull_request', { hasFiles: true })).toBe('files')
    expect(pickMode('pull_request', { hasFiles: false })).toBe('all')
    expect(pickMode('pull_request', { hasFiles: true, overLimit: true })).toBe('all')
  })

  it('push main có SHA successful hợp lệ → base; thiếu → all (failure/force/lạ)', () => {
    expect(pickMode('push', { hasBase: true })).toBe('base')
    expect(pickMode('push', { hasBase: false })).toBe('all')
  })

  it('schedule/manual/tag → all (tag push không có base)', () => {
    expect(pickMode('schedule')).toBe('all')
    expect(pickMode('workflow_dispatch')).toBe('all')
    expect(pickMode('push', { hasBase: false })).toBe('all')
  })
})

describe('TEST-04: cổng release fail-closed theo ma trận ci.yml', () => {
  it('release giữ needs cũ và thêm e2e + e2e-windows; không chờ e2e-observation/audit', () => {
    const needs = needsOf('release')
    for (const job of ['version-check', 'lint', 'engine', 'desktop', 'package', 'module-rules', 'e2e', 'e2e-windows']) {
      expect(needs).toContain(job)
    }
    expect(needs).not.toContain('e2e-observation')
    expect(needs).not.toContain('audit')
  })

  it('chỉ publish khi push tag v* (không workflow_dispatch/schedule/PR)', () => {
    const cond = /^ {4}if:\s*(.+)$/m.exec(JOBS.release ?? '')?.[1] ?? ''
    expect(cond).toContain("github.event_name == 'push'")
    expect(cond).toContain("startsWith(github.ref, 'refs/tags/v')")
    expect(cond).not.toMatch(/workflow_dispatch|schedule|pull_request/)
  })

  it('release có cổng cuối từ chối mọi needs không "success" và thiếu job bắt buộc', () => {
    expect(JOBS.release).toContain('toJSON(needs)')
    expect(JOBS.release).toContain('result !== "success"')
    expect(JOBS.release).toContain('"e2e","e2e-windows"')
  })

  it('e2e 2 OS chạy trên tag, lịch và manual; critical fail-closed qua verify-critical, không continue-on-error', () => {
    for (const job of ['e2e', 'e2e-windows']) {
      const body = JOBS[job] ?? ''
      expect(body).toContain("startsWith(github.ref, 'refs/tags/v')")
      expect(body).toContain("github.event_name == 'workflow_dispatch'")
      expect(body).toContain("github.event_name == 'schedule'")
      expect(body).toContain('--grep @critical')
      expect(body).toContain('verify-critical.mjs')
      expect(body).not.toContain('@observation')
      expect(body).not.toMatch(/^ {4}continue-on-error:/m)
      expect(body).not.toMatch(/Playwright[^\n]*\n(?:[^\n]*\n){0,3}\s+continue-on-error:\s*true/)
    }
  })

  it('e2e-observation chạy riêng 2 OS, không chặn run nhưng vẫn báo lỗi', () => {
    const body = JOBS['e2e-observation'] ?? ''
    expect(body).toMatch(/^ {4}continue-on-error:\s*true/m)
    expect(body).toContain('--grep @observation')
    expect(body).not.toContain('@critical')
    expect(body).toContain('macos-latest')
    expect(body).toContain('windows-latest')
    expect(body).toContain('::error')
    expect(body).toContain('upload-artifact')
  })

  it('không tăng retry/timeout né: workflow không đặt --retries và Playwright config giữ retries ≤ 1', () => {
    expect(CI_YML).not.toMatch(/--retries/)
    const cfg = readFileSync(join(__dirname, '..', 'playwright.config.ts'), 'utf8')
    expect(cfg).toMatch(/retries:\s*process\.env\.CI \? 1 : 0/)
    expect(cfg).toMatch(/workers:\s*1/)
  })

  it('báo cáo JSON không bao giờ nằm ở gốc artifact (tránh thành asset release)', () => {
    expect(CI_YML).toMatch(/PLAYWRIGHT_JSON_OUTPUT_NAME:\s*test-results\/reports\//)
    expect(CI_YML).not.toMatch(/PLAYWRIGHT_JSON_OUTPUT_NAME:[ \t]*(?![ \t]|test-results\/reports\/)/)
  })

  it('mỗi job critical đọc đúng tệp JSON mà bước Playwright (cwd apps/desktop) ghi ra', () => {
    for (const job of ['e2e', 'e2e-windows']) {
      const body = JOBS[job] ?? ''
      const written = /PLAYWRIGHT_JSON_OUTPUT_NAME:\s*(test-results\/reports\/\S+\.json)/.exec(body)?.[1]
      const verified = /verify-critical\.mjs\s+(\S+\.json)/.exec(body)?.[1]
      expect(written, `${job}: thiếu PLAYWRIGHT_JSON_OUTPUT_NAME`).toBeTruthy()
      expect(verified, `${job}: thiếu đối số verify-critical`).toBe(`apps/desktop/${written}`)
    }
  })
})

describe('TEST-04: phân vùng E2E (@critical / @observation) phủ đủ và không chồng lấn', () => {
  const specs = readdirSync(E2E_DIR).filter((f) => f.endsWith('.spec.ts'))
  const entries = specs.flatMap((file) => {
    const src = readFileSync(join(E2E_DIR, file), 'utf8')
    return [...src.matchAll(/^test\('\[([A-Z0-9-]+)\][^\n]*\{ tag: '(@[a-z]+)' \}/gm)].map((m) => ({ file, id: m[1], tag: m[2] }))
  })

  it('mỗi tệp spec có đúng ≥1 test gắn ID + đúng 1 tag hợp lệ, không test nào thiếu tag', () => {
    for (const file of specs) {
      const src = readFileSync(join(E2E_DIR, file), 'utf8')
      const total = [...src.matchAll(/^test\(/gm)].length
      expect(total, `${file} phải có test`).toBeGreaterThan(0)
      expect(entries.filter((e) => e.file === file).length, `${file}: mọi test cần [ID] + tag`).toBe(total)
    }
    for (const e of entries) expect(['@critical', '@observation']).toContain(e.tag)
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length)
  })

  it('tập @critical trong mã == REQUIRED_CRITICAL của cổng (không lệch, không thiếu)', () => {
    const critical = entries.filter((e) => e.tag === '@critical').map((e) => e.id).sort()
    expect(critical).toEqual([...REQUIRED_CRITICAL].sort())
  })

  it('critical gồm trích dẫn, editor lưu/impact, duyệt/từ chối/hoàn tác, smoke lõi, cold start Nex, chặn mạng ngoài của webview', () => {
    for (const id of ['E2E-NEX-CITE', 'E2E-EDITOR-IMPACT', 'E2E-NEX-EDIT', 'E2E-CORE-SMOKE', 'E2E-NEX-COLDSTART', 'E2E-WEBVIEW']) {
      expect(REQUIRED_CRITICAL).toContain(id)
    }
    // Chặn mạng ngoài là ràng buộc bảo mật, không được hạ xuống quan sát.
    expect(entries.find((e) => e.id === 'E2E-WEBVIEW')?.tag).toBe('@critical')
  })

  it('spec Nex không dùng destructuring rỗng và luôn đóng mock server qua withNexApp', () => {
    for (const file of ['agent-nex-citations.spec.ts', 'agent-nex-edit-approval.spec.ts']) {
      const src = readFileSync(join(E2E_DIR, file), 'utf8')
      expect(src, file).not.toMatch(/async \(\{\}\)/)
      expect(src, file).toContain('withNexApp(')
      expect(src, file).not.toContain('startLoopbackLlm(')
    }
    expect(readFileSync(join(E2E_DIR, 'nex-runtime-preflight.spec.ts'), 'utf8')).not.toMatch(/async \(\{\}\)/)
  })

  it('spec editor không còn locator `.tabs` mơ hồ cho 2 tablist', () => {
    const src = readFileSync(join(E2E_DIR, 'editor-impact.spec.ts'), 'utf8')
    expect(src).not.toMatch(/page\.locator\('\.tabs'\)/)
  })
})

describe('TEST-04: verify-critical fail-closed (negative)', () => {
  // Hình dạng theo JSON reporter của Playwright: test.status/expectedStatus + results[] mỗi attempt.
  const attempt = (status: string, retry = 0) => ({
    workerIndex: 0, parallelIndex: 0, status, duration: 1200, errors: [] as unknown[], stdout: [] as unknown[], stderr: [] as unknown[],
    retry, startTime: '2026-12-13T00:00:00.000Z', annotations: [] as unknown[], attachments: [] as unknown[]
  })
  type Outcome = 'expected' | 'unexpected' | 'skipped' | 'flaky' | 'failExpected' | 'noResults' | 'twoPassed' | 'unknownExpected'
  const realTest = (outcome: Outcome) => {
    const base = { timeout: 240_000, annotations: [] as unknown[], projectId: '', projectName: '' }
    switch (outcome) {
      case 'expected': return { ...base, expectedStatus: 'passed', status: 'expected', results: [attempt('passed')] }
      case 'unexpected': return { ...base, expectedStatus: 'passed', status: 'unexpected', results: [attempt('failed'), attempt('failed', 1)] }
      case 'skipped': return { ...base, expectedStatus: 'skipped', status: 'skipped', results: [attempt('skipped')] }
      case 'flaky': return { ...base, expectedStatus: 'passed', status: 'flaky', results: [attempt('failed'), attempt('passed', 1)] }
      // test.fail(): Playwright coi "đỏ như kỳ vọng" là status 'expected' → phải bị chặn bằng expectedStatus.
      case 'failExpected': return { ...base, expectedStatus: 'failed', status: 'expected', results: [attempt('failed')] }
      case 'noResults': return { ...base, expectedStatus: 'passed', status: 'expected', results: [] }
      case 'twoPassed': return { ...base, expectedStatus: 'passed', status: 'expected', results: [attempt('passed'), attempt('passed', 1)] }
      case 'unknownExpected': return { timeout: 240_000, annotations: [] as unknown[], status: 'expected', results: [attempt('passed')] }
    }
  }
  const spec = (id: string, outcome: Outcome, tags = ['critical']) => ({
    title: `[${id}] x`, ok: outcome === 'expected', tags, tests: [realTest(outcome)], id: id.toLowerCase(), file: 'x.spec.ts', line: 1, column: 1
  })
  const okReport = () => ({
    config: {}, errors: [] as unknown[], stats: {},
    suites: [{ title: 'x.spec.ts', file: 'x.spec.ts', line: 0, column: 0, specs: REQUIRED_CRITICAL.map((id) => spec(id, 'expected')) }]
  })

  it('đủ critical đạt → không lỗi', () => {
    expect(evaluateCritical(okReport())).toEqual([])
  })

  it('mọi dạng "không thật sự passed ngay lần đầu" → đỏ: failed, skipped, flaky, test.fail, không kết quả, >1 attempt, thiếu expectedStatus', () => {
    for (const outcome of ['unexpected', 'skipped', 'flaky', 'failExpected', 'noResults', 'twoPassed', 'unknownExpected'] as const) {
      const report = okReport()
      report.suites[0].specs[1] = spec(REQUIRED_CRITICAL[1], outcome)
      const problems = evaluateCritical(report)
      expect(problems.join('\n'), outcome).toContain(`critical ${REQUIRED_CRITICAL[1]} KHÔNG ĐẠT`)
      expect(problems.length, outcome).toBe(1)
    }
  })

  it('CLI: exit 0 khi đạt; exit 1 khi thiếu/hỏng/không đạt; exit 2 khi thiếu đối số', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nexgraph-verify-'))
    const script = join(__dirname, '..', 'e2e', 'verify-critical.mjs')
    const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
    try {
      const good = join(dir, 'good.json')
      writeFileSync(good, JSON.stringify(okReport()))
      const bad = okReport()
      bad.suites[0].specs[0] = spec(REQUIRED_CRITICAL[0], 'failExpected')
      const badFile = join(dir, 'bad.json')
      writeFileSync(badFile, JSON.stringify(bad))
      const corrupt = join(dir, 'corrupt.json')
      writeFileSync(corrupt, '{ không phải json')

      expect(run(good).status).toBe(0)
      expect(run(good).stdout).toContain(`${REQUIRED_CRITICAL.length}/${REQUIRED_CRITICAL.length}`)
      const failed = run(badFile)
      expect(failed.status).toBe(1)
      expect(failed.stderr).toContain('KHÔNG ĐẠT')
      expect(run(corrupt).status).toBe(1)
      expect(run(join(dir, 'khong-co.json')).status).toBe(1)
      expect(run().status).toBe(2)
    } finally {
      rm(dir)
    }
  })

  it('isMainModule: so đường dẫn đã chuẩn hoá, không phân biệt hoa/thường và dấu gạch trên Windows', () => {
    expect(isMainModule('file:///repo/apps/desktop/e2e/verify-critical.mjs', '/repo/apps/desktop/e2e/verify-critical.mjs', 'linux')).toBe(true)
    expect(isMainModule('file:///repo/a.mjs', '/repo/b.mjs', 'linux')).toBe(false)
    expect(isMainModule('file:///repo/a.mjs', undefined, 'linux')).toBe(false)
    const url = 'file:///D:/a/nexgraph/nexgraph/apps/desktop/e2e/verify-critical.mjs'
    expect(isMainModule(url, 'D:\\a\\nexgraph\\nexgraph\\apps\\desktop\\e2e\\verify-critical.mjs', 'win32')).toBe(true)
    expect(isMainModule(url, 'd:/a/NexGraph/nexgraph/apps/desktop/e2e/verify-critical.mjs', 'win32')).toBe(true)
    expect(isMainModule(url, 'D:\\a\\other\\verify-critical.mjs', 'win32')).toBe(false)
  })

  it('thiếu 1 critical (hoặc mất tag) → đỏ', () => {
    const report = okReport()
    report.suites[0].specs.pop()
    expect(evaluateCritical(report).join('\n')).toContain('THIẾU critical')
    const untagged = okReport()
    untagged.suites[0].specs[0] = spec(REQUIRED_CRITICAL[0], 'expected', ['observation'])
    expect(evaluateCritical(untagged).join('\n')).toContain('THIẾU critical')
  })

  it('báo cáo rỗng/hỏng, lỗi toàn cục, critical lạ chưa đăng ký → đỏ', () => {
    expect(evaluateCritical(null)).not.toEqual([])
    expect(evaluateCritical({ suites: [] }).length).toBe(REQUIRED_CRITICAL.length)
    expect(evaluateCritical({ ...okReport(), errors: [{ message: 'boom' }] }).join('\n')).toContain('lỗi toàn cục')
    const extra = okReport()
    extra.suites[0].specs.push(spec('E2E-NEW-UNREGISTERED', 'expected'))
    expect(evaluateCritical(extra).join('\n')).toContain('chưa đăng ký')
  })

  it('đọc được suite lồng nhau', () => {
    const nested = { errors: [], suites: [{ suites: [{ specs: REQUIRED_CRITICAL.map((id) => spec(id, 'expected')) }] }] }
    expect(evaluateCritical(nested)).toEqual([])
  })
})

describe('TEST-04: chẩn đoán sidecar Nex chỉ xuất loại lỗi + exit info (không stderr thô)', () => {
  it('classifyNexFailure phân loại và không trả lại nội dung stderr', () => {
    expect(classifyNexFailure('')).toBe('empty-stderr')
    expect(classifyNexFailure('Error: SQLITE_BUSY: database is locked')).toBe('sqlite-locked-or-migration')
    expect(classifyNexFailure('EADDRINUSE: address already in use')).toBe('port-in-use')
    expect(classifyNexFailure('EACCES: permission denied, mkdir')).toBe('permission')
    expect(classifyNexFailure('ENOENT: no such file or directory')).toBe('missing-file')
    expect(classifyNexFailure('Configuration is invalid at opencode.json')).toBe('config-invalid')
    expect(classifyNexFailure('xyz')).toBe('unclassified')
  })

  it('newStartupErrors: bỏ alert cũ (baseline) và từ chối chủ đích; chỉ giữ lỗi khởi động Nex mới', () => {
    const rejected = 'Đã từ chối thao tác'
    const startup = 'Tiến trình Nex thoát trước khi sẵn sàng'
    expect(newStartupErrors([rejected])).toEqual([])
    expect(newStartupErrors([startup], [startup])).toEqual([])
    expect(newStartupErrors([rejected, startup], [rejected])).toEqual([startup])
    expect(newStartupErrors([rejected, startup])).toEqual([startup])
    expect(newStartupErrors(['Lỗi không liên quan tới khởi động'])).toEqual([])
  })

  it('wrapper chuyển tiếp nguyên vẹn, ghi exit code + loại lỗi, báo cáo không lộ stderr/secret', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nexgraph-wrap-'))
    try {
      if (process.platform === 'win32') {
        expect(installNexWrapper(dir, 'x', process.execPath)).toBeNull()
        return
      }
      const real = join(dir, 'real.sh')
      const secret = 'abcdefghijklmnopqrstuvwxyz0123456789ABCD'
      writeFileSync(real, `#!/bin/sh\necho hello-out\necho "SQLITE_BUSY database is locked token=${secret}" >&2\nexit 3\n`, { mode: 0o755 })
      const diag = mkdtempSync(join(dir, 'diag-'))
      const wrapper = installNexWrapper(diag, real, process.execPath)
      expect(wrapper).not.toBeNull()
      const run = spawnSync(wrapper as string, ['serve', '--port', '0'], { encoding: 'utf8' })
      expect(run.status).toBe(3)
      expect(run.stdout).toContain('hello-out')
      expect(run.stderr).toContain('database is locked')
      const reports = readNexChildReports(diag)
      expect(reports).toHaveLength(1)
      expect(reports[0]).toMatchObject({ exitCode: 3, signal: null, category: 'sqlite-locked-or-migration' })
      const line = formatNexChildReport(reports[0])
      expect(line).toContain('exit=3')
      expect(line).toContain('loại=sqlite-locked-or-migration')
      expect(line).not.toContain(secret)
      expect(line).not.toContain('database is locked')
    } finally {
      rm(dir)
    }
  })
})

describe('changes.mjs: gitDiffFromBase gom đủ rename CẢ HAI phía và tệp bị xoá', () => {
  it('rename giữ tên cũ + tên mới; xoá vẫn xuất hiện; base lạ → ok=false', () => {
    const { dir, git } = makeRepo()
    try {
      // old.py/gone.py có sẵn ở base: net diff từ base mới thấy cả hai phía rename và tệp xoá.
      writeFileSync(join(dir, 'keep.py'), 'x\n')
      writeFileSync(join(dir, 'old.py'), 'x\n')
      writeFileSync(join(dir, 'gone.py'), 'x\n')
      git('add', '.')
      git('commit', '-m', 'A')
      const base = git('rev-parse', 'HEAD').trim()
      writeFileSync(join(dir, 'keep.py'), 'y\n')
      git('add', '.')
      git('commit', '-m', 'B sửa')
      git('mv', 'old.py', 'new.py')
      git('rm', 'gone.py')
      git('commit', '-m', 'C rename+delete')

      const res = gitDiffFromBase(base, dir)
      expect(res.ok).toBe(true)
      expect(res.files).toEqual(expect.arrayContaining(['old.py', 'new.py', 'gone.py']))

      expect(gitDiffFromBase('không-tồn-tại', dir).ok).toBe(false)
    } finally {
      rm(dir)
    }
  })

  it('net diff từ merge-base: không lẫn thay đổi phía base; ref lỗi/option-injection → ok=false; path không bị trim', () => {
    const { dir, git } = makeRepo()
    try {
      writeFileSync(join(dir, 'keep.py'), 'x\n')
      git('add', '.')
      git('commit', '-m', 'A')
      git('switch', '-c', 'feat')
      writeFileSync(join(dir, ' tên có cách.py'), 'x\n')
      git('add', '.')
      git('commit', '-m', 'feat')
      git('switch', 'main')
      writeFileSync(join(dir, 'main-only.py'), 'x\n')
      git('add', '.')
      git('commit', '-m', 'main tiếp')
      git('switch', 'feat')

      expect(gitDiffFromBase('main', dir)).toEqual({ files: [' tên có cách.py'], ok: true })
      expect(gitDiffFromBase('--output=x', dir).ok).toBe(false)
      expect(gitDiffFromBase('', dir).ok).toBe(false)
      // Xoá/tạo rồi xoá lại trong khoảng commit: chỉ net diff (tệp không còn khác base thì không có mặt).
      writeFileSync(join(dir, 'tmp.py'), 'x\n')
      git('add', '.')
      git('commit', '-m', 'thêm')
      git('rm', 'tmp.py')
      git('commit', '-m', 'xoá lại')
      expect(gitDiffFromBase('main', dir).files).not.toContain('tmp.py')
    } finally {
      rm(dir)
    }
  })
})
