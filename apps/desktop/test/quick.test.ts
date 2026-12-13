import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ALL } from '../../../tools/ci/changes.mjs'
import {
  buildCommands,
  cleanEnv,
  collectChangedFiles,
  desktopVitestTargets,
  enginePytestTargets,
  fullCommands,
  pnpmBin,
  resolveBase,
  siblingTestFor,
} from '../../../tools/ci/quick.mjs'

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

describe('quick.mjs: collectChangedFiles gom đủ mọi dạng, kể cả rename CẢ HAI phía và xoá', () => {
  it('untracked, staged, đổi đang có và tên tệp unicode đều được gom', () => {
    const { dir, git } = makeRepo()
    try {
      writeFileSync(join(dir, 'a.txt'), 'a\n')
      git('add', 'a.txt')
      git('commit', '-m', 'init')
      writeFileSync(join(dir, 'untracked.ts'), 'x\n')
      writeFileSync(join(dir, 'tệp-đặc-biệt.ts'), 'u\n') // unicode, giữ nguyên qua `-z`
      git('add', 'tệp-đặc-biệt.ts')
      writeFileSync(join(dir, 'a.txt'), 'a2\n') // modified (unstaged)

      const got = collectChangedFiles({ base: null, cwd: dir })
      expect(got.ok).toBe(true)
      const set = new Set(got.files)
      expect(set.has('untracked.ts')).toBe(true)
      expect(set.has('tệp-đặc-biệt.ts')).toBe(true)
      expect(set.has('a.txt')).toBe(true)
    } finally {
      rm(dir)
    }
  })

  it('đổi tên (staged) giữ ĐỦ tên cũ và tên mới (không bỏ xoá)', () => {
    const { dir, git } = makeRepo()
    try {
      writeFileSync(join(dir, 'old-name.ts'), 'x\n')
      git('add', 'old-name.ts')
      git('commit', '-m', 'init')
      git('mv', 'old-name.ts', 'new-name.ts')
      const got = collectChangedFiles({ base: null, cwd: dir })
      expect(got.ok).toBe(true)
      expect(got.files).toContain('new-name.ts')
      expect(got.files).toContain('old-name.ts')
    } finally {
      rm(dir)
    }
  })

  it('xoá tệp (D) vẫn được gom, không bị --diff-filter loại bỏ', () => {
    const { dir, git } = makeRepo()
    try {
      writeFileSync(join(dir, 'gone.ts'), 'x\n')
      git('add', 'gone.ts')
      git('commit', '-m', 'init')
      git('rm', 'gone.ts')
      const got = collectChangedFiles({ base: null, cwd: dir })
      expect(got.files).toContain('gone.ts')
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
      git('switch', '-c', 'feat', '--discard-changes')
      writeFileSync(join(dir, 'a.ts'), 'export const a = 2\n')
      git('commit', '-am', 'thay đổi local')
      expect(collectChangedFiles({ base: 'main', cwd: dir }).files).toContain('a.ts')
      expect(collectChangedFiles({ base: null, cwd: dir }).files).toEqual([])
    } finally {
      rm(dir)
    }
  })

  it('không phải kho git: ok=false để fallback chạy ĐỦ, không "qua xanh" giả', () => {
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

describe('quick.mjs: resolveBase và env chạy không shell', () => {
  it('QUICK_BASE rõ được ưu tiên; kho đơn lẻ trả về không xác định', () => {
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
      expect(resolveBase(dir).ok).toBe(false)
    } finally {
      rm(dir)
    }
  })

  it('cleanEnv gỡ PYTHONPATH/PYTHONHOME; pnpmBin dùng node + npm_execpath', () => {
    const env = cleanEnv()
    expect(env.PYTHONPATH).toBeUndefined()
    expect(env.PYTHONHOME).toBeUndefined()
    expect(pnpmBin().node).toBeTruthy()
  })
})

describe('quick.mjs: fast lane nhắm theo module thay vì chạy toàn bộ', () => {
  it('engine src/<pkg> → thư mục tests/<pkg> (relative với cwd engine); tệp test → chính nó', () => {
    expect(enginePytestTargets(['engine/src/nexgraph_engine/indexing/doc_loaders.py']))
      .toEqual({ targets: ['tests/indexing'], full: false, relevant: true })
    expect(enginePytestTargets(['engine/tests/interfaces/test_mcp.py']))
      .toEqual({ targets: ['tests/interfaces/test_mcp.py'], full: false, relevant: true })
  })

  it('engine chung/chưa chắc chắn → fallback đủ (conftest, uv.lock, cli.py gốc src)', () => {
    expect(enginePytestTargets(['engine/tests/conftest.py']).full).toBe(true)
    expect(enginePytestTargets(['engine/uv.lock']).full).toBe(true)
    expect(enginePytestTargets(['engine/src/nexgraph_engine/cli.py']).full).toBe(true)
  })

  it('design/database → kiem_thu.py + test_schema (hợp đồng lược đồ)', () => {
    const r = enginePytestTargets(['design/database/graph-v7.sql'])
    expect(r.full).toBe(false)
    expect(r.targets).toEqual(expect.arrayContaining(['../design/database/kiem_thu.py', 'tests/core/test_schema.py']))
  })

  it('1 file renderer có test sát → chạy mỗi test sát đó, KHÔNG chạy 292', () => {
    const src = 'apps/desktop/src/renderer/src/features/chat/CitationText.tsx'
    expect(siblingTestFor(src)).toBe('apps/desktop/src/renderer/src/features/chat/CitationText.test.tsx')
    const r = desktopVitestTargets([src])
    expect(r.full).toBe(false)
    expect(r.targets).toEqual(['apps/desktop/src/renderer/src/features/chat/CitationText.test.tsx'])
  })

  it('tệp nguồn không có test sát → fallback chạy đủ (không false green)', () => {
    expect(desktopVitestTargets(['apps/desktop/src/renderer/src/features/xyz/NoTest.tsx']).full).toBe(true)
    expect(desktopVitestTargets(['apps/desktop/vitest.config.mts']).full).toBe(true)
  })

  it('đổi config/CI → chạy nhóm test tổng hợp, không chạy toàn bộ desktop', () => {
    const r = desktopVitestTargets(['tools/ci/quick.mjs'])
    expect(r.full).toBe(false)
    for (const t of ['ci-changes.test.ts', 'ci-tier.test.ts', 'lint-script.test.ts', 'ci-action.test.ts', 'quick.test.ts']) {
      expect(r.targets, t).toContain(`apps/desktop/test/${t}`)
    }
  })
})

describe('quick.mjs: buildCommands => spec kind uv/pnpm/node, ≤2 worker, không chạy app', () => {
  it('engine đổi module: 1 lệnh targeted engine, KHÔNG kéo desktop (không chạy 292 vitest)', () => {
    const cmds = buildCommands(ALL, ['engine/src/nexgraph_engine/indexing/x.py'])
    expect(cmds).toHaveLength(1)
    expect(cmds[0].kind).toBe('uv')
    expect(cmds[0].label).toContain('targeted')
    expect(cmds[0].args.join(' ')).toContain('tests/indexing')
  })

  it('engine cần đủ (uv.lock): 1 lệnh pytest -n 2, không desktop', () => {
    const cmds = buildCommands({ engine: 'full', desktop: false, package: false }, ['engine/uv.lock'])
    expect(cmds).toHaveLength(1)
    expect(cmds[0].kind).toBe('uv')
    expect(cmds[0].args).toContain('pytest')
    expect(cmds[0].args).toContain('2')
  })

  it('1 file renderer: 1 lệnh desktop vitest targeted --maxWorkers 2, không `dev`', () => {
    const cmds = buildCommands({ engine: 'skip', desktop: true, package: false }, ['apps/desktop/src/renderer/src/features/chat/CitationText.tsx'])
    expect(cmds).toHaveLength(1)
    expect(cmds[0].kind).toBe('pnpm')
    expect(cmds[0].args.join(' ')).toContain('CitationText.test.tsx')
    expect(cmds[0].args).toContain('--maxWorkers')
    expect(cmds[0].args).not.toContain('dev')
  })

  it('renderer không có test sát → fallback desktop full (không false green)', () => {
    const cmds = buildCommands({ engine: 'skip', desktop: true, package: false }, ['apps/desktop/src/renderer/src/features/xyz/NoTest.tsx'])
    expect(cmds).toHaveLength(1)
    expect(cmds[0].kind).toBe('pnpm')
    expect(cmds[0].label).toContain('full')
  })

  it('chỉ tài liệu: 1 lệnh test_docs_secrets.py, không desktop', () => {
    const cmds = buildCommands({ engine: 'docs', desktop: false, package: false }, ['docs/a.md'])
    expect(cmds).toHaveLength(1)
    expect(cmds[0].args.join(' ')).toContain('test_docs_secrets.py')
  })

  it('toàn no-op: không có lệnh nào', () => {
    expect(buildCommands({ engine: 'skip', desktop: false, package: false }, ['docs/data/summary.csv'])).toEqual([])
  })
})

describe('quick.mjs: fullCommands (test:full) gồm đủ SQLite + lint/typecheck/rules/licenses', () => {
  it('có kiem_thu.py, pytest -n 2, typecheck, lint, rules:strict, check-licenses', () => {
    const cmds = fullCommands()
    const kinds = new Set(cmds.map((c) => c.kind))
    expect(kinds).toEqual(new Set(['uv', 'pnpm', 'node']))
    expect(cmds.some((c) => c.args.some((a) => a.endsWith('kiem_thu.py')))).toBe(true)
    expect(cmds.some((c) => c.args.includes('pytest') && c.args.includes('2'))).toBe(true)
    expect(cmds.some((c) => c.args.includes('typecheck'))).toBe(true)
    expect(cmds.some((c) => c.args.includes('lint'))).toBe(true)
    expect(cmds.some((c) => c.args.includes('rules:strict'))).toBe(true)
    expect(cmds.some((c) => c.args.some((a) => a.endsWith('check-licenses.mjs')))).toBe(true)
  })
})
