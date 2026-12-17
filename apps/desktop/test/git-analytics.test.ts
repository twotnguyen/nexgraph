import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  type GitAnalyticsCacheEnvelope,
  analyzeGitHistory,
  clearGitAnalyticsCache,
  gitAnalyticsCachePath,
  parseGitNumstatLog
} from '../src/main/features/git/analytics'

const rm = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })

let workspace: string
let repo: string
let root: string
let dataDir: string

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
const headOf = (cwd: string) => sh(cwd, 'rev-parse', 'HEAD').trim()

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'ng-git-analytics-'))
  repo = join(workspace, 'repo')
  root = repo
  dataDir = join(workspace, 'engine-data')
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })

  sh(repo, 'init', '-q', '-b', 'main')
  sh(repo, 'config', 'core.autocrlf', 'false')
  sh(repo, 'config', 'core.eol', 'lf')
  sh(repo, 'config', 'user.email', 'alice@example.com')
  sh(repo, 'config', 'user.name', 'Alice')

  writeFileSync(join(root, 'src/core.ts'), 'export const a = 1\nexport const b = 2\n')
  writeFileSync(join(root, 'src/helper.ts'), 'export const h = () => 1\n')
  writeFileSync(join(root, '.env'), 'SECRET_KEY=super-secret\n')
  writeFileSync(join(root, 'id_rsa'), 'PRIVATE KEY')
  sh(repo, 'add', '--all')
  sh(repo, 'commit', '-q', '-m', 'init core')

  sh(repo, 'config', 'user.email', 'bob@example.com')
  sh(repo, 'config', 'user.name', 'Bob')
  writeFileSync(join(root, 'src/core.ts'), 'export const a = 10\nexport const b = 2\nexport const c = 3\n')
  writeFileSync(join(root, 'src/helper.ts'), 'export const h = () => 2\n')
  writeFileSync(join(root, '.env.local'), 'TOKEN=abc\n')
  writeFileSync(join(root, 'certs.pem'), 'CERT')
  sh(repo, 'add', '--all')
  sh(repo, 'commit', '-q', '-m', 'update core and helper')
})

afterEach(() => rm(workspace))

describe('git analytics & cache', () => {
  it('trích xuất timeline, hotspots, contributors/busFactor, coupling và lọc sạch đường dẫn nhạy cảm (.env*, key)', async () => {
    const result = await analyzeGitHistory({
      root,
      dataDir,
      projectId: 'proj-1',
      now: () => 1_700_000_000_000
    })

    expect(result.hasGit).toBe(true)
    expect(result.headSha).toBe(headOf(repo))
    expect(result.branch).toBe('main')
    expect(result.totalCommits).toBe(2)
    expect(result.commits).toHaveLength(2)
    expect(result.timeline.length).toBeGreaterThanOrEqual(1)

    const hotspotPaths = result.hotspots.map((h) => h.path)
    expect(hotspotPaths).toEqual(expect.arrayContaining(['src/core.ts', 'src/helper.ts']))
    expect(hotspotPaths).not.toContain('.env')
    expect(hotspotPaths).not.toContain('.env.local')
    expect(hotspotPaths).not.toContain('id_rsa')
    expect(hotspotPaths).not.toContain('certs.pem')

    const core = result.hotspots.find((h) => h.path === 'src/core.ts')
    expect(core).toMatchObject({ commits: 2, authors: 2 })
    expect(core?.insertions).toBeGreaterThanOrEqual(3)
    expect(core?.churn).toBeGreaterThan(0)

    expect(result.contributors.map((c) => c.author).sort()).toEqual(['Alice', 'Bob'])
    expect(result.busFactor).toBe(1)
    for (const contributor of result.contributors) {
      expect(contributor.topFiles).not.toContain('.env')
      expect(contributor.topFiles).not.toContain('.env.local')
      expect(contributor.topFiles).not.toContain('id_rsa')
    }

    expect(result.coupling).toEqual([
      expect.objectContaining({
        fileA: 'src/core.ts',
        fileB: 'src/helper.ts',
        coChanges: 2,
        commitsA: 2,
        commitsB: 2,
        support: 1,
        confidence: 1
      })
    ])

    const cacheFile = gitAnalyticsCachePath(dataDir, 'proj-1')
    expect(existsSync(cacheFile)).toBe(true)
    const rawCache = readFileSync(cacheFile, 'utf8')
    expect(rawCache).not.toContain('.env')
    expect(rawCache).not.toContain('id_rsa')
    expect(rawCache).not.toContain('certs.pem')
  })

  it('trả về hasGit: false cho thư mục không phải Git và hasGit: true / 0 commit cho kho trống', async () => {
    const plainDir = join(workspace, 'plain')
    mkdirSync(plainDir, { recursive: true })
    const plain = await analyzeGitHistory({ root: plainDir, dataDir, projectId: 'plain-1' })
    expect(plain.hasGit).toBe(false)
    expect(plain.headSha).toBeNull()
    expect(plain.totalCommits).toBe(0)
    expect(plain.hotspots).toEqual([])
    expect(existsSync(gitAnalyticsCachePath(dataDir, 'plain-1'))).toBe(false)

    const emptyRepo = join(workspace, 'empty-repo')
    mkdirSync(emptyRepo, { recursive: true })
    sh(emptyRepo, 'init', '-q', '-b', 'main')
    const empty = await analyzeGitHistory({ root: emptyRepo, dataDir, projectId: 'empty-1' })
    expect(empty.hasGit).toBe(true)
    expect(empty.headSha).toBeNull()
    expect(empty.branch).toBe('main')
    expect(empty.totalCommits).toBe(0)
  })

  it('không leo lên kho Git cha khi phân tích thư mục con không có .git (nested-non-git)', async () => {
    const nestedDir = join(root, 'nested-non-git')
    mkdirSync(nestedDir, { recursive: true })
    writeFileSync(join(nestedDir, 'index.ts'), 'export const nested = true\n')
    sh(repo, 'add', '--all')
    sh(repo, 'commit', '-q', '-m', 'add nested subdir file in parent repo')

    const nestedResult = await analyzeGitHistory({
      root: nestedDir,
      dataDir,
      projectId: 'nested-non-git-1'
    })
    expect(nestedResult.hasGit).toBe(false)
    expect(nestedResult.headSha).toBeNull()
    expect(nestedResult.branch).toBeNull()
    expect(nestedResult.totalCommits).toBe(0)
    expect(nestedResult.hotspots).toEqual([])
    expect(existsSync(gitAnalyticsCachePath(dataDir, 'nested-non-git-1'))).toBe(false)
  })

  it('dùng lại cache khi headSha & root khớp, ghi đè nguyên tử khi có commit mới và dọn qua clearGitAnalyticsCache', async () => {
    const first = await analyzeGitHistory({
      root,
      dataDir,
      projectId: 'proj-cache',
      now: () => 111_000
    })
    expect(first.generatedAt).toBe(111_000)

    const cacheFile = gitAnalyticsCachePath(dataDir, 'proj-cache')
    const env1 = JSON.parse(readFileSync(cacheFile, 'utf8')) as GitAnalyticsCacheEnvelope
    expect(env1.headSha).toBe(first.headSha)
    expect(env1.generatedAt).toBe(111_000)

    // Cùng headSha + root: trả bản cache với generatedAt cũ dù `now` đổi.
    const hit = await analyzeGitHistory({
      root,
      dataDir,
      projectId: 'proj-cache',
      now: () => 222_000
    })
    expect(hit.generatedAt).toBe(111_000)
    expect(hit.headSha).toBe(first.headSha)

    // Tạo commit mới → headSha đổi → cập nhật cache nguyên tử.
    writeFileSync(join(root, 'src/core.ts'), 'export const a = 99\n')
    sh(repo, 'add', '--all')
    sh(repo, 'commit', '-q', '-m', 'third commit')
    const newHead = headOf(repo)
    expect(newHead).not.toBe(first.headSha)

    const refreshed = await analyzeGitHistory({
      root,
      dataDir,
      projectId: 'proj-cache',
      now: () => 333_000
    })
    expect(refreshed.headSha).toBe(newHead)
    expect(refreshed.totalCommits).toBe(3)
    expect(refreshed.generatedAt).toBe(333_000)

    const env2 = JSON.parse(readFileSync(cacheFile, 'utf8')) as GitAnalyticsCacheEnvelope
    expect(env2.headSha).toBe(newHead)
    expect(env2.data.totalCommits).toBe(3)

    // Xoá cache và kiểm tra tính idempotent.
    await clearGitAnalyticsCache(dataDir, 'proj-cache')
    expect(existsSync(cacheFile)).toBe(false)
    await expect(clearGitAnalyticsCache(dataDir, 'proj-cache')).resolves.toBeUndefined()
  })

  it('xử lý đúng tên tệp Unicode có dấu tiếng Việt và khoảng trắng, cũng như rename -z', async () => {
    const unicodePath = 'src/Báo cáo/Tổng hợp dữ liệu.ts'
    const renamedPath = 'src/Báo cáo/Tổng hợp dữ liệu v2.ts'
    mkdirSync(join(root, 'src/Báo cáo'), { recursive: true })
    writeFileSync(join(root, unicodePath), 'export const title = "Báo cáo"\n')
    sh(repo, 'add', '--all')
    sh(repo, 'commit', '-q', '-m', 'thêm tệp Unicode')

    sh(repo, 'mv', unicodePath, renamedPath)
    sh(repo, 'commit', '-q', '-m', 'đổi tên tệp Unicode')

    const result = await analyzeGitHistory({ root })
    const paths = result.hotspots.map((h) => h.path)
    expect(paths).toContain(unicodePath)
    expect(paths).toContain(renamedPath)
  })

  it('parseGitNumstatLog xử lý NUL-delimited rename, binary và từ chối path traversal / .env', () => {
    const sha = 'a'.repeat(40)
    const raw = [
      `\x1e${sha}`,
      'An Đỗ',
      '1700000000',
      'cập nhật',
      '',
      '\n10\t2\tsrc/tệp chính.ts',
      '-\t-\tassets/logo.png',
      '5\t1\t.env.production',
      '3\t0\t../secret.txt',
      '4\t2\t',
      'src/cũ.ts',
      'src/mới.ts',
      ''
    ].join('\0')

    const parsed = parseGitNumstatLog(raw)
    expect(parsed).toHaveLength(1)
    expect(parsed[0].files).toEqual([
      { path: 'src/tệp chính.ts', insertions: 10, deletions: 2 },
      { path: 'assets/logo.png', insertions: 0, deletions: 0 },
      { path: 'src/mới.ts', insertions: 4, deletions: 2 }
    ])
  })

  it('từ chối projectId không hợp lệ để chặn path traversal trong thư mục cache', async () => {
    await expect(
      analyzeGitHistory({ root, dataDir, projectId: '../escape' })
    ).rejects.toMatchObject({ code: 'bad_param' })
    await expect(clearGitAnalyticsCache(dataDir, '../escape')).rejects.toMatchObject({ code: 'bad_param' })
  })
})
