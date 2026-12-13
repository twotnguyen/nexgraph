import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { summarize } from '../../../tools/ci/changes.mjs'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const read = (path: string) => readFileSync(join(repoRoot, path), 'utf8')
const ci = read('.github/workflows/ci.yml')
const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> }

/** Thuộc tính cấp job (if/needs/...) trong ci.yml theo dòng thụt lề YAML. */
function jobProperty(text: string, job: string, prop: string): string | null {
  const lines = text.split(/\r?\n/)
  const jobRe = new RegExp(`^  ${job}:\\s*$`)
  const start = lines.findIndex((line) => jobRe.test(line))
  if (start < 0) return null
  const propRe = new RegExp(`^    ${prop}:\\s*(.*)$`)
  for (let k = start + 1; k < lines.length; k++) {
    if (/^\s{0,2}[A-Za-z0-9_-]+:\s*$/.test(lines[k]) && !/^\s{4}/.test(lines[k])) break
    const m = propRe.exec(lines[k])
    if (m) return m[1].trim()
  }
  return null
}

describe('tools/ci/changes.mjs: summarize phân biệt job thật và no-op', () => {
  it('chạy đủ ghi rõ engine/desktop/package đều thật', () => {
    const s = summarize({ engine: 'full', desktop: true, package: true })
    expect(s).toContain('chạy đủ')
    expect(s).toContain('chạy test')
    expect(s).toContain('đóng gói + smoke')
    expect(s).not.toContain('no-op')
  })

  it('toàn no-op ghi rõ no-op ở mọi phần (không nhầm với chạy qua xanh)', () => {
    const s = summarize({ engine: 'skip', desktop: false, package: false })
    expect(s.match(/no-op/g)?.length).toBe(3)
  })
})

describe('.github/workflows/ci.yml: ma trận sự kiện local/PR/main/schedule/manual/tag', () => {
  it('có đủ trigger: push main+tag, pull_request, workflow_dispatch và schedule', () => {
    expect(ci).toContain('schedule:')
    expect(ci).toContain('cron:')
    expect(ci).toContain("branches: [main]")
    expect(ci).toContain("tags: ['v*']")
    expect(ci).toContain('pull_request:')
    expect(ci).toContain('workflow_dispatch:')
  })

  it('chọn phạm vi: PR theo --files, mọi sự kiện khác (main/tag/schedule/dispatch) theo --all', () => {
    expect(ci).toContain('node tools/ci/changes.mjs --files')
    expect(ci).toContain('node tools/ci/changes.mjs --all')
  })

  it('e2e và package chỉ chạy khi tag v* hoặc workflow_dispatch (lịch không publish)', () => {
    for (const job of ['e2e', 'e2e-windows', 'package']) {
      const cond = jobProperty(ci, job, 'if')
      expect(cond, job).toContain('refs/tags/v')
      expect(cond, job).toContain('workflow_dispatch')
      expect(cond, job).not.toContain('schedule')
    }
  })

  it('release chỉ chạy khi tag v*, và chờ đủ kiểm lõi + package smoke 2 OS + module-rules', () => {
    expect(jobProperty(ci, 'release', 'if')).toContain('refs/tags/v')
    const needs = jobProperty(ci, 'release', 'needs') || ''
    for (const gate of ['version-check', 'lint', 'engine', 'desktop', 'package', 'module-rules']) {
      expect(needs, gate).toContain(gate)
    }
  })
})

describe('package.json: lệnh local test:quick/test:full rõ ràng', () => {
  it('có test:quick, test:quick:plan (dry-run) và test:full (chạy đủ ≤2 worker)', () => {
    expect(pkg.scripts['test:quick']).toBe('node tools/ci/quick.mjs')
    expect(pkg.scripts['test:quick:plan']).toContain('--dry-run')
    expect(pkg.scripts['test:full']).toContain('--all')
  })
})
