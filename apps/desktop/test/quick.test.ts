import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ALL } from '../../../tools/ci/changes.mjs'
import { buildCommands, cleanEnv, collectChangedFiles, resolveBase } from '../../../tools/ci/quick.mjs'

const rm = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'nexgraph-quick-'))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir } })
  git('init', '--initial-branch=main')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'NexGraph Test')
  return { dir, git }
}

describe('tools/ci/quick.mjs: collectChangedFiles bao phủ mọi dạng tệp đổi cục bộ', () => {
  it('untracked, staged và đổi đang có đều được gom; base rõ tính thêm commit local', () => {
    const { dir, git } = makeRepo()
    try {
      mkdirSync(join(dir, 'apps', 'desktop'), { recursive: true })
      writeFileSync(join(dir, 'a.txt'), 'a\n')
      git('add', 'a.txt')
      git('commit', '-m', 'init')

      // untracked
      writeFileSync(join(dir, 'untracked.ts'), 'x\n')
      // staged
      writeFileSync(join(dir, 'staged.ts'), 's\n')
      git('add', 'staged.ts')
      // modified (unstaged)
      writeFileSync(join(dir, 'a.txt'), 'a2\n')

      const got = collectChangedFiles({ base: 'main', cwd: dir })
      expect(got.ok).toBe(true)
      const set = new Set(got.files)
      expect(set.has('untracked.ts')).toBe(true)
      expect(set.has('staged.ts')).toBe(true)
      expect(set.has('a.txt')).toBe(true)
    } finally {
      rm(dir)
    }
  })

  it('đổi tên (staged) lấy tên mới, không lấy tên cũ đã mất', () => {
    const { dir, git } = makeRepo()
    try {
      writeFileSync(join(dir, 'old-name.ts'), 'x\n')
      git('add', 'old-name.ts')
      git('commit', '-m', 'init')
      git('mv', 'old-name.ts', 'new-name.ts')
      const got = collectChangedFiles({ base: null, cwd: dir })
      expect(got.ok).toBe(true)
      expect(got.files).toContain('new-name.ts')
      expect(got.files).not.toContain('old-name.ts')
    } finally {
      rm(dir)
    }
  })

  it('commit local trên nhánh con được tính theo 3 chấm so với base', () => {
    const { dir, git } = makeRepo()
    try {
      writeFileSync(join(dir, 'a.ts'), 'export const a = 1\n')
      git('add', 'a.ts')
      git('commit', '-m', 'init')
      git('switch', '-c', 'feat')
      writeFileSync(join(dir, 'a.ts'), 'export const a = 2\n')
      git('commit', '-am', 'thay đổi local')

      const withBase = collectChangedFiles({ base: 'main', cwd: dir })
      expect(withBase.files).toContain('a.ts')

      const noBase = collectChangedFiles({ base: null, cwd: dir })
      expect(noBase.ok).toBe(true)
      expect(noBase.files).toEqual([]) // cây sạch, không tệp chưa commit
    } finally {
      rm(dir)
    }
  })

  it('không phải kho git (lỗi git): ok=false để chạy ĐỦ, không qua xanh giả', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nexgraph-quick-notrepo-'))
    try {
      const got = collectChangedFiles({ base: null, cwd: dir })
      expect(got.ok).toBe(false)
      expect(got.error).toBeTruthy()
    } finally {
      rm(dir)
    }
  })
})

describe('tools/ci/quick.mjs: resolveBase', () => {
  it('QUICK_BASE rõ được ưu tiên; kho đơn lẻ không upstream/remote trả về không xác định', () => {
    const { dir } = makeRepo()
    try {
      const prev = process.env.QUICK_BASE
      process.env.QUICK_BASE = 'release/x'
      try {
        expect(resolveBase(dir)).toEqual({ base: 'release/x', ok: true })
      } finally {
        if (prev === undefined) delete process.env.QUICK_BASE
        else process.env.QUICK_BASE = prev
      }
      // kho vừa init: không @{upstream}, không origin/main/main → không xác định
      expect(resolveBase(dir).ok).toBe(false)
    } finally {
      rm(dir)
    }
  })
})

describe('tools/ci/quick.mjs: buildCommands ánh xạ nhu cầu sang lệnh test ≤2 worker, không chạy app', () => {
  it('chạy đủ (ALL): engine pytest -n 2 + desktop vitest --maxWorkers 2; package không có lệnh máy', () => {
    const cmds = buildCommands(ALL)
    expect(cmds.map((c) => c.label)).toEqual(['engine (pytest full)', 'desktop (vitest)'])
    expect(cmds[0].args).toEqual(['run', '--locked', 'pytest', '-q', '-n', '2'])
    expect(cmds[1].args).toEqual(['--filter', '@nexgraph/desktop', 'exec', 'vitest', 'run', '--maxWorkers', '2'])
    // không có lệnh nào gọi electron/dev/smoke
    for (const c of cmds) expect(c.args).not.toContain('dev')
  })

  it('chỉ tài liệu: engine chạy mỗi test_docs_secrets.py, không desktop', () => {
    const cmds = buildCommands({ engine: 'docs', desktop: false, package: false })
    expect(cmds.map((c) => c.label)).toEqual(['engine (chỉ nhóm đọc tài liệu)'])
    expect(cmds[0].args).toContain('tests/indexing/test_docs_secrets.py')
  })

  it('chỉ desktop: không engine, không package', () => {
    const cmds = buildCommands({ engine: 'skip', desktop: true, package: false })
    expect(cmds.map((c) => c.label)).toEqual(['desktop (vitest)'])
  })

  it('toàn no-op: không có lệnh nào', () => {
    expect(buildCommands({ engine: 'skip', desktop: false, package: false })).toEqual([])
  })
})

describe('tools/ci/quick.mjs: cleanEnv gỡ PYTHONPATH để không import nhầm gói', () => {
  it('env con không còn PYTHONPATH/PYTHONHOME', () => {
    const env = cleanEnv()
    expect(env.PYTHONPATH).toBeUndefined()
    expect(env.PYTHONHOME).toBeUndefined()
  })
})
