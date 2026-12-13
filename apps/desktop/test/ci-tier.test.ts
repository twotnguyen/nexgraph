import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { gitDiffFromBase, packageRuns, pickMode, summarize } from '../../../tools/ci/changes.mjs'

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

describe('changes.mjs: gitDiffFromBase gom đủ rename CẢ HAI phía và tệp bị xoá', () => {
  it('rename giữ tên cũ + tên mới; xoá vẫn xuất hiện; base lạ → ok=false', () => {
    const { dir, git } = makeRepo()
    try {
      writeFileSync(join(dir, 'keep.py'), 'x\n')
      git('add', '.')
      git('commit', '-m', 'A')
      const base = git('rev-parse', 'HEAD').trim()
      writeFileSync(join(dir, 'old.py'), 'x\n')
      writeFileSync(join(dir, 'gone.py'), 'x\n')
      git('add', '.')
      git('commit', '-m', 'B add')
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
})
