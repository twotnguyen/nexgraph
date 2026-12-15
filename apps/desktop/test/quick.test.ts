import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { ALL, classify } from '../../../tools/ci/changes.mjs'
import {
  buildCommands,
  cleanEnv,
  collectChangedFiles,
  desktopVitestTargets,
  enginePytestTargets,
  fullCommands,
  needsSqlite,
  pnpmBin,
  pnpmCommand,
  resolveBase,
  CSS_GUARDS,
  SOURCE_GUARDS,
  workerLimit,
  vitestPath,
} from '../../../tools/ci/quick.mjs'

const rm = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })

// F10: QUICK_WORKERS của người chạy test:full không được rò vào các ca so sánh lệnh; ca có cấu hình
// tự đặt và khôi phục giá trị gốc.
const originalQuickWorkers = process.env.QUICK_WORKERS
beforeEach(() => {
  delete process.env.QUICK_WORKERS
})
afterAll(() => {
  if (originalQuickWorkers === undefined) delete process.env.QUICK_WORKERS
  else process.env.QUICK_WORKERS = originalQuickWorkers
})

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

  it('base đã đi tiếp: chỉ net diff từ merge-base, không lẫn thay đổi bên base; rename commit giữ cả hai path', () => {
    const { dir, git } = makeRepo()
    try {
      writeFileSync(join(dir, 'old.ts'), 'x\n')
      git('add', 'old.ts')
      git('commit', '-m', 'init')
      git('switch', '-c', 'feat')
      git('mv', 'old.ts', 'new.ts')
      git('commit', '-m', 'rename local')
      git('switch', 'main')
      writeFileSync(join(dir, 'only-on-main.ts'), 'y\n')
      git('add', 'only-on-main.ts')
      git('commit', '-m', 'main đi tiếp')
      git('switch', 'feat')
      const got = collectChangedFiles({ base: 'main', cwd: dir })
      expect(got.ok).toBe(true)
      expect(got.files).toEqual(['new.ts', 'old.ts'])
    } finally {
      rm(dir)
    }
  })

  it('tên tệp có khoảng trắng đầu không bị trim; ref lỗi/bắt đầu bằng "-" → ok=false (fallback đủ)', () => {
    const { dir, git } = makeRepo()
    try {
      writeFileSync(join(dir, 'a.txt'), 'a\n')
      git('add', 'a.txt')
      git('commit', '-m', 'init')
      writeFileSync(join(dir, ' lead space.ts'), 'u\n')
      expect(collectChangedFiles({ base: null, cwd: dir }).files).toContain(' lead space.ts')
      expect(collectChangedFiles({ base: 'khong-co-ref', cwd: dir }).ok).toBe(false)
      expect(collectChangedFiles({ base: '--output=/tmp/x', cwd: dir }).ok).toBe(false)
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

  it.each(['core', 'storage'])('engine src/%s là tầng nền → chạy đủ engine, không kéo desktop', (seg) => {
    const file = `engine/src/nexgraph_engine/${seg}/x.py`
    expect(enginePytestTargets([file])).toEqual({ targets: [], full: true, relevant: true })
    const cmds = buildCommands(classify([file]), [file])
    expect(cmds).toHaveLength(1)
    expect(cmds[0].args).toEqual(['run', '--locked', 'pytest', '-q', '-n', 'auto'])
  })

  it('design/database → test_schema trong pytest; kiem_thu.py KHÔNG nằm trong đích pytest', () => {
    const r = enginePytestTargets(['design/database/graph-v7.sql'])
    expect(r.full).toBe(false)
    expect(r.targets).toEqual(['tests/core/test_schema.py'])
    expect(needsSqlite(['design/database/graph-v7.sql'])).toBe(true)
    expect(needsSqlite(['engine/src/nexgraph_engine/core/x.py'])).toBe(false)
  })

  it('tệp nguồn → vitest related (theo import) + test đọc mã nguồn, KHÔNG chạy toàn bộ', () => {
    const src = 'apps/desktop/src/renderer/src/features/chat/CitationText.tsx'
    const r = desktopVitestTargets([src])
    expect(r).toMatchObject({ full: false, related: true })
    // Đường dẫn tương đối theo cwd của `pnpm --filter @nexgraph/desktop exec` (apps/desktop), không có tiền tố apps/desktop/.
    expect(r.targets).toContain('src/renderer/src/features/chat/CitationText.tsx')
    expect(r.targets).toEqual(expect.arrayContaining(SOURCE_GUARDS))
    const cmd = buildCommands(classify([src]), [src])[0]
    expect(cmd.args.slice(3, 6)).toEqual(['vitest', 'related', '--run'])
  })

  it('đổi CSS → chỉ nhóm guard CSS', () => {
    const r = desktopVitestTargets(['apps/desktop/src/renderer/src/styles.css'])
    expect(r).toMatchObject({ full: false, related: false })
    expect(r.targets).toEqual([...CSS_GUARDS].sort())
  })

  it('mọi test trong danh sách guard đều còn tồn tại', () => {
    for (const t of [...SOURCE_GUARDS, ...CSS_GUARDS]) expect(existsSync(join(__dirname, '..', t)), t).toBe(true)
  })

  it('tệp nguồn đã xoá, contracts, cấu hình, script, hoặc lẫn với tệp nguồn → chạy đủ', () => {
    const ok = 'apps/desktop/src/renderer/src/App.tsx'
    for (const f of [
      'apps/desktop/src/renderer/src/features/xyz/DaXoa.tsx',
      'packages/contracts/src/api.ts',
      'apps/desktop/vitest.config.mts',
      'apps/desktop/scripts/check-installer.mjs',
    ]) {
      expect(desktopVitestTargets([f]).full, f).toBe(true)
      expect(desktopVitestTargets([ok, f]).full, f).toBe(true)
    }
  })

  it('số worker mặc định: để công cụ tự chọn, lệnh không ép worker', () => {
    expect(workerLimit({})).toBe('')
    const files = ['engine/tests/pipeline/test_x.py', 'apps/desktop/src/renderer/src/app/x.ts']
    const cmds = buildCommands(classify(files), files)
    const pytest = cmds.find((c) => c.kind === 'uv')
    expect(pytest?.args).toEqual(expect.arrayContaining(['-n', 'auto']))
    expect(cmds.find((c) => c.kind === 'pnpm' && c.args.includes('vitest'))?.args).not.toContain('--maxWorkers')
  })

  it('QUICK_WORKERS=2: lệnh thật nhận giới hạn; giá trị sai bị bỏ qua và giá trị gốc được khôi phục', () => {
    expect(workerLimit({ QUICK_WORKERS: '2' })).toBe('2')
    expect(workerLimit({ QUICK_WORKERS: '0; rm' })).toBe('')
    const files = ['engine/tests/pipeline/test_x.py', 'apps/desktop/src/renderer/src/app/x.ts']
    process.env.QUICK_WORKERS = '2'
    try {
      const cmds = buildCommands(classify(files), files)
      expect(cmds.find((c) => c.kind === 'uv')?.args).toEqual(expect.arrayContaining(['-n', '2']))
      expect(cmds.find((c) => c.kind === 'pnpm' && c.args.includes('vitest'))?.args).toEqual(
        expect.arrayContaining(['--maxWorkers', '2'])
      )
    } finally {
      if (originalQuickWorkers === undefined) delete process.env.QUICK_WORKERS
      else process.env.QUICK_WORKERS = originalQuickWorkers
    }
  })

  it('F9: đổi/đổi tên/xoá tools/ci/module-rules.mjs, changes.mjs và package.json chọn đúng test', () => {
    for (const files of [
      ['tools/ci/module-rules.mjs'],
      ['tools/ci/module-rules.mjs', 'tools/ci/module-rules-next.mjs'],
    ]) {
      const r = desktopVitestTargets(files)
      expect(r.full, files.join(',')).toBe(false)
      expect(r.targets, files.join(',')).toContain('test/module-rules-script.test.ts')
    }
    for (const files of [
      ['tools/ci/changes.mjs'],
      ['tools/ci/changes.mjs', 'tools/ci/changes-next.mjs'],
    ]) {
      const r = desktopVitestTargets(files)
      expect(r.full, files.join(',')).toBe(false)
      expect(r.targets, files.join(',')).toContain('test/quick.test.ts')
      const cmds = buildCommands(classify(files), files)
      expect(cmds.find((c) => c.kind === 'pnpm' && c.args.includes('vitest'))?.args, files.join(',')).toContain('test/quick.test.ts')
    }
    for (const files of [
      ['package.json'],
      ['package.json', 'package.next.json'],
    ]) {
      const r = desktopVitestTargets(files)
      expect(r.full, files.join(',')).toBe(false)
      expect(r.targets, files.join(',')).toContain('test/module-rules-script.test.ts')
      if (files.length === 1) {
        const cmds = buildCommands(classify(files), files)
        const vitest = cmds.find((c) => c.kind === 'pnpm' && c.args.includes('vitest'))
        expect(vitest?.args, files.join(',')).toContain('test/module-rules-script.test.ts')
        expect(vitest?.args, files.join(',')).not.toContain('--shard')
      }
    }
  })

  it('F9: kết hợp thay đổi changes.mjs với source desktop vẫn chọn quick.test.ts + test liên quan', () => {
    const files = ['tools/ci/changes.mjs', 'apps/desktop/src/renderer/src/features/database/lib/useDbData.ts']
    const r = desktopVitestTargets(files)
    expect(r).toMatchObject({ full: false, related: true })
    expect(r.targets).toContain('test/quick.test.ts')
    expect(r.targets).toContain('src/renderer/src/features/database/lib/useDbData.ts')
  })

  it('đổi config/CI → chạy nhóm test tổng hợp, không chạy toàn bộ desktop', () => {
    const r = desktopVitestTargets(['tools/ci/quick.mjs'])
    expect(r.full).toBe(false)
    for (const t of ['ci-changes.test.ts', 'ci-tier.test.ts', 'lint-script.test.ts', 'ci-action.test.ts', 'quick.test.ts']) {
      expect(r.targets, t).toContain(`test/${t}`)
    }
  })
})

describe('quick.mjs: đích nhắm phải tồn tại và hợp lệ (xoá/conftest lồng/helper/contracts)', () => {
  it('test engine đã xoá hoặc conftest lồng nhau: thư mục còn tồn tại, không đường dẫn ma', () => {
    expect(enginePytestTargets(['engine/tests/core/test_da_xoa_zzz.py']).targets).toEqual(['tests/core'])
    expect(enginePytestTargets(['engine/tests/core/conftest.py']).targets).toEqual(['tests/core'])
    expect(enginePytestTargets(['engine/tests/khong_ton_tai_zzz/conftest.py']).targets).toEqual(['tests'])
  })

  it('module src chưa có thư mục test → chạy đủ (không đưa tests/<seg> ma)', () => {
    expect(enginePytestTargets(['engine/src/nexgraph_engine/adapters/x.py']).targets.every((t) => t.startsWith('tests/'))).toBe(true)
  })

  it('md + engine src: giữ CẢ test module lẫn test_docs_secrets; package.json gốc → engine đủ', () => {
    const r = enginePytestTargets(['engine/src/nexgraph_engine/analysis/x.py', 'docs/a.md'])
    expect(r.targets).toEqual(['tests/analysis', 'tests/indexing/test_docs_secrets.py'])
    expect(enginePytestTargets(['package.json', 'docs/a.md']).full).toBe(true)
    expect(enginePytestTargets(['engine/README.md']).full).toBe(false)
  })

  it('desktop: test đã xoá không thành đích; helper dưới test/ → đủ; contracts dùng ../../', () => {
    const gone = desktopVitestTargets(['apps/desktop/test/zzz-da-xoa.test.ts'])
    expect(gone.targets).toEqual([])
    expect(gone.relevant).toBe(true)
    expect(desktopVitestTargets(['apps/desktop/test/setup.ts']).full).toBe(true)
    expect(vitestPath('packages/contracts/src/a.test.ts')).toBe('../../packages/contracts/src/a.test.ts')
    expect(vitestPath('apps/desktop/test/a.test.ts')).toBe('test/a.test.ts')
    expect(desktopVitestTargets(['LICENSE']).full).toBe(true)
  })

  it('test desktop đã xoá + đích duy nhất rỗng → buildCommands rơi về vitest full, không pass đường dẫn ma', () => {
    const cmds = buildCommands(classify(['apps/desktop/test/zzz-da-xoa.test.ts']), ['apps/desktop/test/zzz-da-xoa.test.ts'])
    expect(cmds).toHaveLength(1)
    expect(cmds[0].label).toContain('full')
    expect(cmds[0].args.join(' ')).not.toContain('zzz-da-xoa')
  })
})

describe('quick.mjs: đường dẫn chưa biết và thay đổi hỗn hợp không mất kiểm', () => {
  it('đường dẫn lạ → fullCommands (không rỗng), cả khi lẫn tệp khác', () => {
    const labels = (cmds: { label: string }[]) => cmds.map((c) => c.label)
    expect(labels(buildCommands(ALL, ['newdir/x.txt']))).toEqual(labels(fullCommands()))
    expect(labels(buildCommands(ALL, ['docs/a.md', 'newdir/x.txt']))).toEqual(labels(fullCommands()))
    expect(labels(buildCommands(ALL, ['a\\b.ts']))).toEqual(labels(fullCommands()))
  })

  it('design/database: kiem_thu.py là lệnh `uv run python` RIÊNG, pytest không nhận nó', () => {
    const cmds = buildCommands(classify(['design/database/graph-v7.sql']), ['design/database/graph-v7.sql'])
    const pytest = cmds.find((c) => c.args.includes('pytest'))
    const sqlite = cmds.find((c) => c.args.includes('python'))
    expect(pytest?.args.some((a) => a.endsWith('kiem_thu.py'))).toBe(false)
    expect(pytest?.args).toContain('tests/core/test_schema.py')
    expect(sqlite?.kind).toBe('uv')
    expect(sqlite?.args.some((a) => a.endsWith('kiem_thu.py'))).toBe(true)
    expect(sqlite?.args).not.toContain('pytest')
  })

  it('hỗn hợp renderer + md: có CẢ lệnh desktop lẫn test_docs_secrets', () => {
    const files = ['apps/desktop/src/renderer/src/features/chat/CitationText.tsx', 'docs/a.md']
    const cmds = buildCommands(classify(files), files)
    expect(cmds.map((c) => c.kind).sort()).toEqual(['pnpm', 'uv'])
    expect(cmds.find((c) => c.kind === 'uv')?.args).toContain('tests/indexing/test_docs_secrets.py')
  })
})

describe('quick.mjs: tệp dùng chung kích hoạt CẢ HAI suite, không mất engine/SQLite', () => {
  const kindsOf = (files: string[]) => {
    const cmds = buildCommands(classify(files), files)
    return {
      cmds,
      hasEngine: cmds.some((c) => c.args.includes('pytest')),
      hasSqlite: cmds.some((c) => c.args.some((a) => a.endsWith('kiem_thu.py'))),
      hasDesktop: cmds.some((c) => c.kind === 'pnpm'),
    }
  }

  it.each(['pnpm-lock.yaml', 'pnpm-workspace.yaml', '.github/workflows/ci.yml'])('%s → engine + SQLite + desktop', (f) => {
    const r = kindsOf([f])
    expect(r.hasEngine, 'engine').toBe(true)
    expect(r.hasSqlite, 'sqlite').toBe(true)
    expect(r.hasDesktop, 'desktop').toBe(true)
    expect(enginePytestTargets([f]).full).toBe(true)
    expect(needsSqlite([f])).toBe(true)
  })

  // Không chỉ "có lệnh pnpm" (meta test cũng là pnpm): phải là desktop ĐỦ, engine ĐỦ và SQLite riêng.
  it.each(['pnpm-lock.yaml', 'pnpm-workspace.yaml', '.github/workflows/ci.yml'])('%s → desktop vitest FULL + engine pytest FULL + SQLite', (f) => {
    expect(desktopVitestTargets([f])).toEqual({ targets: [], full: true, related: false, relevant: true })
    const { cmds } = kindsOf([f])
    const desktop = cmds.filter((c) => c.kind === 'pnpm')
    expect(desktop).toHaveLength(1)
    expect(desktop[0].label).toContain('full')
    expect(desktop[0].args).not.toContain('test/ci-changes.test.ts')
    expect(desktop[0].args.some((a) => /\.test\.[cm]?[jt]sx?$/.test(a))).toBe(false)
    const pytest = cmds.filter((c) => c.args.includes('pytest'))
    expect(pytest).toHaveLength(1)
    expect(pytest[0].label).toContain('full')
    expect(pytest[0].args).toEqual(['run', '--locked', 'pytest', '-q', '-n', 'auto'])
    const sqlite = cmds.filter((c) => c.args.some((a) => a.endsWith('kiem_thu.py')))
    expect(sqlite).toHaveLength(1)
    expect(sqlite[0].kind).toBe('uv')
  })

  it('.gitignore (đường dẫn chưa biết) → full: đủ engine, SQLite, desktop và kiểm lint/license', () => {
    const labels = buildCommands(ALL, ['.gitignore']).map((c) => c.label)
    expect(labels).toEqual(fullCommands().map((c) => c.label))
    expect(labels.some((l) => l.includes('SQLite'))).toBe(true)
    expect(labels.some((l) => l.includes('desktop'))).toBe(true)
  })

  it('hỗn hợp engine + design/database + renderer: giữ pytest, SQLite RIÊNG và desktop; needs.engine=skip không làm mất', () => {
    const files = ['design/database/graph-v7.sql', 'apps/desktop/src/renderer/src/features/chat/CitationText.tsx']
    const forced = buildCommands({ engine: 'skip', desktop: true, package: false }, files)
    expect(forced.some((c) => c.args.includes('pytest'))).toBe(true)
    expect(forced.some((c) => c.args.some((a) => a.endsWith('kiem_thu.py')))).toBe(true)
    expect(forced.some((c) => c.kind === 'pnpm')).toBe(true)
  })

  it('kiem_thu.py được yêu cầu: lệnh SQLite luôn có (thiếu tệp thì lệnh thất bại, không bị bỏ qua)', () => {
    const cmds = buildCommands(classify(['design/database/graph-v7.sql']), ['design/database/graph-v7.sql'])
    const sqlite = cmds.find((c) => c.args.some((a) => a.endsWith('kiem_thu.py')))
    expect(sqlite).toBeDefined()
    expect(sqlite?.kind).toBe('uv')
  })

  it('đầu vào đơn giản vẫn nhắm đích: engine module → 1 lệnh, renderer → 1 lệnh test liên quan', () => {
    expect(buildCommands(ALL, ['engine/src/nexgraph_engine/indexing/x.py'])).toHaveLength(1)
    const d = buildCommands(ALL, ['apps/desktop/src/renderer/src/features/chat/CitationText.tsx'])
    expect(d).toHaveLength(1)
    expect(d[0].label).toContain('liên quan')
  })
})

interface CiStep {
  name: string
  cond: string
  run: string
  env: Record<string, string>
}

/** Bóc các bước của job `desktop` (không cần thư viện YAML): chuẩn hoá CRLF, bỏ dòng chú thích, chỉ giữ bước có `run:`. */
function desktopSteps(yml: string): CiStep[] {
  const lines = yml
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
  const start = lines.findIndex((l) => /^ {2}desktop:\s*$/.test(l))
  if (start < 0) return []
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}\S/.test(lines[i])) {
      end = i
      break
    }
  }
  const unquote = (v: string) => v.trim().replace(/^(['"])(.*)\1$/, '$2')
  const steps: string[][] = []
  for (const l of lines.slice(start + 1, end)) {
    if (/^ {6}- /.test(l)) steps.push([l.replace(/^( {6})- /, '$1  ')])
    else if (steps.length) steps[steps.length - 1].push(l)
  }
  const out: CiStep[] = []
  for (const body of steps) {
    const step: CiStep = { name: '', cond: '', run: '', env: {} }
    for (let i = 0; i < body.length; i++) {
      const m = /^ {8}([\w-]+):\s*(.*)$/.exec(body[i])
      if (!m) continue
      const [, key, rawVal] = m
      const nested: string[] = []
      while (i + 1 < body.length && (/^ {9,}\S/.test(body[i + 1]) || body[i + 1].trim() === '')) nested.push(body[++i])
      if (key === 'name') step.name = unquote(rawVal)
      else if (key === 'if') step.cond = rawVal.trim()
      else if (key === 'run') {
        step.run = /^[|>][+-]?$/.test(rawVal.trim()) ? nested.map((x) => x.trim()).filter(Boolean).join('\n') : unquote(rawVal)
      } else if (key === 'env') {
        for (const n of nested) {
          const e = /^\s+([\w-]+):\s*(.*)$/.exec(n)
          if (e) step.env[e[1]] = unquote(e[2])
        }
      }
    }
    if (step.run) out.push(step)
  }
  return out
}

describe('ci.yml: chọn phạm vi và coverage đúng sự kiện', () => {
  const ci = readFileSync(join(__dirname, '../../../.github/workflows/ci.yml'), 'utf8')

  const desktopVitest = (yml: string) => desktopSteps(yml).filter((s) => /\bvitest\s+run\b/.test(s.run))
  const noCoverage = (yml: string) => desktopVitest(yml).filter((s) => !/--coverage\b/.test(s.run))
  const withCoverage = (yml: string) => desktopVitest(yml).filter((s) => /--coverage\b/.test(s.run))
  const brokenCoverage = (yml: string) => desktopSteps(yml).filter((s) => /\btest\s+--\s+--coverage\b/.test(s.run))

  it('không dùng `test -- --coverage` (không bật coverage); coverage qua `exec vitest run --coverage`', () => {
    expect(brokenCoverage(ci)).toEqual([])
    const cov = withCoverage(ci)
    expect(cov).toHaveLength(1)
    expect(cov[0].run).toBe('pnpm --filter @nexgraph/desktop exec vitest run --coverage')
    expect(cov[0].cond).toMatch(/schedule[\s\S]*workflow_dispatch[\s\S]*refs\/tags\/v/)
    expect(cov[0].cond).toContain("needs.changes.outputs.desktop == 'true'")
  })

  it('PR/main thường chạy Vitest không coverage; NEXGRAPH_E2E giữ ở cả hai bước', () => {
    const plain = noCoverage(ci)
    expect(plain).toHaveLength(1)
    expect(plain[0].run).toBe('pnpm --filter @nexgraph/desktop exec vitest run --shard=${{ matrix.shard }}/2')
    expect(plain[0].cond).toContain("needs.changes.outputs.desktop == 'true'")
    expect(plain[0].cond).toContain("github.event_name != 'schedule'")
    expect(plain[0].cond).toContain("github.event_name != 'workflow_dispatch'")
    expect(plain[0].cond).toContain("!startsWith(github.ref, 'refs/tags/v')")
    // Mỗi biến thể (không coverage + coverage) đều phải tự có NEXGRAPH_E2E='1' trong env của chính nó.
    for (const s of desktopVitest(ci)) expect(s.env.NEXGRAPH_E2E, s.run).toBe('1')
    expect(desktopVitest(ci)).toHaveLength(2)
  })

  it('kiểm tra ngữ nghĩa bỏ qua chú thích/CRLF: comment nhắc `test -- --coverage` không gây lỗi giả', () => {
    const doc = [
      'jobs:',
      '  desktop:',
      '    steps:',
      '      # `pnpm test -- --coverage` KHÔNG bật coverage',
      '      - name: Vitest (không coverage)',
      "        if: needs.changes.outputs.desktop == 'true'",
      '        run: pnpm --filter @nexgraph/desktop exec vitest run',
      '        env:',
      "          NEXGRAPH_E2E: '1'",
      '',
    ].join('\r\n')
    expect(brokenCoverage(doc)).toEqual([])
    expect(noCoverage(doc)).toHaveLength(1)
    expect(noCoverage(doc)[0].env.NEXGRAPH_E2E).toBe('1')
  })

  it('phản ví dụ: lệnh THẬT `pnpm test -- --coverage` (một dòng hay khối) và thiếu env đều bị bắt', () => {
    const bad = [
      'jobs:',
      '  desktop:',
      '    steps:',
      '      - name: hỏng',
      '        run: pnpm test -- --coverage',
      '      - name: hỏng khối',
      '        run: |',
      '          echo x',
      '          pnpm --filter @nexgraph/desktop test -- --coverage',
      '      - name: thiếu env',
      '        run: pnpm --filter @nexgraph/desktop exec vitest run --coverage',
      '',
    ].join('\n')
    expect(brokenCoverage(bad)).toHaveLength(2)
    expect(withCoverage(bad)[0].env.NEXGRAPH_E2E).toBeUndefined()
  })

  it('force-push main luôn --all (bỏ base.txt dù SHA cũ là tổ tiên)', () => {
    expect(ci).toContain('FORCED: ${{ github.event.forced }}')
    expect(ci).toMatch(/"\$FORCED" = true[\s\S]*rm -f "\$RUNNER_TEMP\/base\.txt"/)
  })

  it('tên tệp PR chứa CR/LF → thay bằng đường dẫn lạ để rơi về full', () => {
    expect(ci).toContain('unsafe-delimiter-path')
    expect(classify(['unsafe-delimiter-path'])).toEqual(ALL)
  })
})

describe('quick.mjs: pnpmCommand không qua shell, kể cả Windows', () => {
  it('có npm_execpath của pnpm → node + pnpm.cjs; npm_execpath không phải pnpm bị bỏ qua', () => {
    const a = pnpmCommand(['x'], { env: { npm_execpath: '/u/pnpm.cjs' }, platform: 'linux', nodePath: 'node' })
    expect(a).toEqual({ command: 'node', args: ['/u/pnpm.cjs', 'x'] })
    const b = pnpmCommand(['x'], { env: { npm_execpath: '/u/npm-cli.js' }, platform: 'linux', nodePath: 'node' })
    expect(b).toEqual({ command: 'pnpm', args: ['x'] })
  })

  it('Windows không có npm_execpath: dùng pnpm.cjs nếu có, nếu không báo lỗi rõ thay vì spawn pnpm.cmd', () => {
    const found = pnpmCommand(['x'], { env: { APPDATA: 'C:\\A' }, platform: 'win32', exists: () => true, nodePath: 'node.exe' })
    expect(found.command).toBe('node.exe')
    expect(found.args?.[0]).toContain('pnpm.cjs')
    const missing = pnpmCommand(['x'], { env: {}, platform: 'win32', exists: () => false })
    expect(missing.error).toBeTruthy()
    expect(missing.command).toBeUndefined()
  })
})

describe('quick.mjs: buildCommands => spec kind uv/pnpm/node, worker tự chọn, không chạy app', () => {
  it('engine đổi module: 1 lệnh targeted engine, KHÔNG kéo desktop (không chạy 292 vitest)', () => {
    const cmds = buildCommands(ALL, ['engine/src/nexgraph_engine/indexing/x.py'])
    expect(cmds).toHaveLength(1)
    expect(cmds[0].kind).toBe('uv')
    expect(cmds[0].label).toContain('targeted')
    expect(cmds[0].args.join(' ')).toContain('tests/indexing')
    expect(cmds[0].args.slice(-2)).toEqual(['-n', 'auto'])
  })

  it('engine cần đủ (uv.lock): 1 lệnh pytest -n auto, không desktop', () => {
    const cmds = buildCommands({ engine: 'full', desktop: false, package: false }, ['engine/uv.lock'])
    expect(cmds).toHaveLength(1)
    expect(cmds[0].kind).toBe('uv')
    expect(cmds[0].args).toContain('pytest')
    expect(cmds[0].args.slice(-2)).toEqual(['-n', 'auto'])
  })

  it('1 file renderer: 1 lệnh vitest related, không ép số worker, không `dev`', () => {
    const cmds = buildCommands({ engine: 'skip', desktop: true, package: false }, ['apps/desktop/src/renderer/src/features/chat/CitationText.tsx'])
    expect(cmds).toHaveLength(1)
    expect(cmds[0].kind).toBe('pnpm')
    expect(cmds[0].args).toContain('related')
    expect(cmds[0].args).not.toContain('--maxWorkers')
    expect(cmds[0].args).not.toContain('dev')
  })

  it('renderer đã xoá/đổi tên → fallback desktop full (không false green)', () => {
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
  it('có kiem_thu.py, pytest -n auto, typecheck, lint, rules:strict, check-licenses', () => {
    const cmds = fullCommands()
    const kinds = new Set(cmds.map((c) => c.kind))
    expect(kinds).toEqual(new Set(['uv', 'pnpm', 'node']))
    expect(cmds.some((c) => c.args.some((a) => a.endsWith('kiem_thu.py')))).toBe(true)
    expect(cmds.some((c) => c.args.includes('pytest') && c.args.includes('auto'))).toBe(true)
    expect(cmds.some((c) => c.args.includes('typecheck'))).toBe(true)
    expect(cmds.some((c) => c.args.includes('lint'))).toBe(true)
    expect(cmds.some((c) => c.args.includes('rules:strict'))).toBe(true)
    expect(cmds.some((c) => c.args.some((a) => a.endsWith('check-licenses.mjs')))).toBe(true)
  })
})
