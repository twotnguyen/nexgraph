import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, mkdir, readFile, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isProtectedRel, isWithin } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'
import { git } from './repo'

const SAFE_PROJECT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const COMMIT_SENTINEL = '\x1e'
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const DEFAULT_MAX_COMMITS = 500
const DEFAULT_MAX_HOTSPOTS = 200
const DEFAULT_MAX_COUPLING = 100
const DEFAULT_MAX_COUPLING_FILES = 40

export interface GitAnalyticsCommit {
  sha: string
  shortSha: string
  author: string
  time: number
  date: string
  subject: string
  filesChanged: number
  insertions: number
  deletions: number
}

export interface GitTimelineBucket {
  date: string
  commits: number
  insertions: number
  deletions: number
  authors: number
}

export interface GitFileHotspot {
  path: string
  commits: number
  insertions: number
  deletions: number
  churn: number
  authors: number
  lastModified: number
  score: number
}

export interface GitContributorStat {
  author: string
  commits: number
  share: number
  insertions: number
  deletions: number
  filesTouched: number
  topFiles: string[]
}

export interface GitChangeCoupling {
  fileA: string
  fileB: string
  coChanges: number
  commitsA: number
  commitsB: number
  support: number
  confidence: number
}

export interface GitAnalyticsData {
  hasGit: boolean
  headSha: string | null
  branch: string | null
  totalCommits: number
  busFactor: number
  timeline: GitTimelineBucket[]
  commits: GitAnalyticsCommit[]
  hotspots: GitFileHotspot[]
  contributors: GitContributorStat[]
  coupling: GitChangeCoupling[]
  generatedAt: number
}

export interface GitAnalyticsCacheEnvelope {
  headSha: string
  root: string
  generatedAt: number
  data: GitAnalyticsData
}

export interface AnalyzeGitHistoryOptions {
  root: string
  dataDir?: string
  projectId?: string
  maxCommits?: number
  maxHotspots?: number
  maxCoupling?: number
  maxCouplingFilesPerCommit?: number
  now?: () => number
}

interface ParsedNumstatFile {
  path: string
  insertions: number
  deletions: number
}

interface ParsedCommitRecord {
  sha: string
  author: string
  time: number
  subject: string
  files: ParsedNumstatFile[]
}

function assertValidProjectId(projectId: string): void {
  if (
    typeof projectId !== 'string' ||
    !SAFE_PROJECT_ID_RE.test(projectId) ||
    projectId === '.' ||
    projectId === '..'
  ) {
    throw new UserError('bad_param', 'Mã dự án không hợp lệ.')
  }
}

function normalizePosixRel(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, '/')
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/')) return null
  if (/^[A-Za-z]:/.test(normalized)) return null
  const parts = normalized.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) return null
  if (isProtectedRel(normalized)) return null
  return normalized
}

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function canonicalRootPath(root: string): Promise<string> {
  try {
    return await realpath(root)
  } catch {
    return resolve(root)
  }
}

async function ensureSafeCacheDir(dataDir: string, projectId: string): Promise<string> {
  assertValidProjectId(projectId)
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new UserError('bad_param', 'Thư mục dữ liệu không hợp lệ.')
  }
  await mkdir(dataDir, { recursive: true })
  const dataDirStat = await lstatOrNull(dataDir)
  if (!dataDirStat || dataDirStat.isSymbolicLink() || !dataDirStat.isDirectory()) {
    throw new UserError('outside_project', 'Thư mục dữ liệu ứng dụng không hợp lệ.')
  }
  const realDataDir = await realpath(dataDir)
  const cacheBase = join(realDataDir, 'cache')
  if (!isWithin(realDataDir, cacheBase)) {
    throw new UserError('outside_project', 'Đường dẫn bộ đệm không an toàn.')
  }
  const cacheStat = await lstatOrNull(cacheBase)
  if (cacheStat) {
    if (cacheStat.isSymbolicLink() || !cacheStat.isDirectory()) {
      throw new UserError('outside_project', 'Thư mục bộ đệm không hợp lệ.')
    }
  } else {
    await mkdir(cacheBase, { recursive: true })
  }
  const projectCacheDir = join(cacheBase, projectId)
  if (!isWithin(cacheBase, projectCacheDir)) {
    throw new UserError('outside_project', 'Đường dẫn bộ đệm dự án không an toàn.')
  }
  const projectStat = await lstatOrNull(projectCacheDir)
  if (projectStat) {
    if (projectStat.isSymbolicLink() || !projectStat.isDirectory()) {
      throw new UserError('outside_project', 'Thư mục bộ đệm dự án không hợp lệ.')
    }
  } else {
    await mkdir(projectCacheDir, { recursive: true })
  }
  const realProjectCacheDir = await realpath(projectCacheDir)
  if (!isWithin(realDataDir, realProjectCacheDir)) {
    throw new UserError('outside_project', 'Thư mục bộ đệm thoát ra ngoài vùng dữ liệu.')
  }
  return realProjectCacheDir
}

export function gitAnalyticsCachePath(dataDir: string, projectId: string): string {
  assertValidProjectId(projectId)
  return join(dataDir, 'cache', projectId, 'git-history.json')
}

async function readCacheEnvelope(
  dataDir: string,
  projectId: string,
  headSha: string,
  canonicalRoot: string
): Promise<GitAnalyticsData | null> {
  try {
    assertValidProjectId(projectId)
    const dataStat = await lstatOrNull(dataDir)
    if (!dataStat || dataStat.isSymbolicLink() || !dataStat.isDirectory()) return null
    const realDataDir = await realpath(dataDir)
    const cacheDir = join(realDataDir, 'cache', projectId)
    if (!isWithin(realDataDir, cacheDir)) return null
    const dirStat = await lstatOrNull(cacheDir)
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null
    const filePath = join(cacheDir, 'git-history.json')
    if (!isWithin(cacheDir, filePath)) return null
    const fileStat = await lstatOrNull(filePath)
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) return null

    const parsed = JSON.parse(await readFile(filePath, 'utf8')) as Partial<GitAnalyticsCacheEnvelope>
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.headSha !== headSha ||
      parsed.root !== canonicalRoot ||
      !parsed.data ||
      typeof parsed.data !== 'object'
    ) {
      return null
    }
    return sanitizeCachedData(parsed.data)
  } catch {
    return null
  }
}

/** Bảo vệ kép khi đọc từ cache: mọi đường dẫn trong cache vẫn phải qua `isProtectedRel`. */
function sanitizeCachedData(data: GitAnalyticsData): GitAnalyticsData {
  return {
    ...data,
    hotspots: Array.isArray(data.hotspots)
      ? data.hotspots.filter((h) => h && typeof h.path === 'string' && normalizePosixRel(h.path) !== null)
      : [],
    contributors: Array.isArray(data.contributors)
      ? data.contributors.map((c) => ({
          ...c,
          topFiles: Array.isArray(c.topFiles)
            ? c.topFiles.filter((f) => typeof f === 'string' && normalizePosixRel(f) !== null)
            : []
        }))
      : [],
    coupling: Array.isArray(data.coupling)
      ? data.coupling.filter(
          (pair) =>
            pair &&
            typeof pair.fileA === 'string' &&
            typeof pair.fileB === 'string' &&
            normalizePosixRel(pair.fileA) !== null &&
            normalizePosixRel(pair.fileB) !== null
        )
      : []
  }
}

async function writeCacheEnvelope(
  dataDir: string,
  projectId: string,
  envelope: GitAnalyticsCacheEnvelope
): Promise<void> {
  const safeDir = await ensureSafeCacheDir(dataDir, projectId)
  const targetFile = join(safeDir, 'git-history.json')
  const existing = await lstatOrNull(targetFile)
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new UserError('outside_project', 'Tệp bộ đệm lịch sử Git không an toàn.')
  }
  const tmpFile = join(safeDir, `.git-history.json.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(tmpFile, JSON.stringify(envelope), 'utf8')
    const recheck = await lstatOrNull(targetFile)
    if (recheck && (recheck.isSymbolicLink() || !recheck.isFile())) {
      throw new UserError('outside_project', 'Tệp bộ đệm lịch sử Git không an toàn.')
    }
    await rename(tmpFile, targetFile)
  } catch (error) {
    await unlink(tmpFile).catch(() => {})
    throw error
  }
}

/** Xoá bộ đệm lịch sử Git của dự án (dùng cho `ctx.onProjectRemove`). */
export async function clearGitAnalyticsCache(dataDir: string, projectId: string): Promise<void> {
  assertValidProjectId(projectId)
  if (typeof dataDir !== 'string' || !dataDir.trim()) return
  const dataStat = await lstatOrNull(dataDir)
  if (!dataStat || dataStat.isSymbolicLink() || !dataStat.isDirectory()) return
  const realDataDir = await realpath(dataDir)
  const cacheDir = join(realDataDir, 'cache')
  const cacheStat = await lstatOrNull(cacheDir)
  if (!cacheStat || cacheStat.isSymbolicLink() || !cacheStat.isDirectory()) return
  const projectDir = join(cacheDir, projectId)
  if (!isWithin(cacheDir, projectDir)) {
    throw new UserError('outside_project', 'Đường dẫn bộ đệm không hợp lệ.')
  }
  const projectStat = await lstatOrNull(projectDir)
  if (!projectStat) return
  if (projectStat.isSymbolicLink() || !projectStat.isDirectory()) {
    throw new UserError('outside_project', 'Thư mục bộ đệm dự án không an toàn.')
  }
  const targetFile = join(projectDir, 'git-history.json')
  const fileStat = await lstatOrNull(targetFile)
  if (fileStat) {
    if (fileStat.isSymbolicLink()) {
      throw new UserError('outside_project', 'Tệp bộ đệm dự án không an toàn.')
    }
    await unlink(targetFile).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
  await rmdir(projectDir).catch(() => {})
}

function emptyAnalytics(hasGit: boolean, branch: string | null, generatedAt: number): GitAnalyticsData {
  return {
    hasGit,
    headSha: null,
    branch,
    totalCommits: 0,
    busFactor: 0,
    timeline: [],
    commits: [],
    hotspots: [],
    contributors: [],
    coupling: [],
    generatedAt
  }
}

function isCommitHeaderToken(token: string | undefined): string | null {
  if (!token) return null
  const trimmed = token.replace(/^[\r\n]+/, '')
  if (!trimmed.startsWith(COMMIT_SENTINEL)) return null
  const sha = trimmed.slice(COMMIT_SENTINEL.length)
  return SHA_RE.test(sha) ? sha : null
}

/** Phân tích đầu ra `git log -z --numstat` (NUL-delimited, giữ nguyên ký tự Unicode và khoảng trắng). */
export function parseGitNumstatLog(raw: string): ParsedCommitRecord[] {
  if (!raw) return []
  const fields = raw.split('\0')
  const commits: ParsedCommitRecord[] = []
  let i = 0

  while (i < fields.length) {
    const sha = isCommitHeaderToken(fields[i])
    if (!sha) {
      i++
      continue
    }
    const author = (fields[i + 1] ?? '').trim() || 'Unknown'
    const rawTime = fields[i + 2] ?? '0'
    const time = Number.isFinite(Number(rawTime)) ? Math.trunc(Number(rawTime)) : 0
    const subject = fields[i + 3] ?? ''
    i += 4

    const files: ParsedNumstatFile[] = []
    while (i < fields.length) {
      const token = fields[i]
      if (isCommitHeaderToken(token)) break
      if (!token || /^[\r\n]+$/.test(token)) {
        i++
        continue
      }
      const match = /^[\r\n]*(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(token)
      if (!match) {
        i++
        continue
      }
      const insertions = match[1] === '-' ? 0 : Number(match[1])
      const deletions = match[2] === '-' ? 0 : Number(match[2])
      let filePath = match[3]
      if (!filePath) {
        const oldPath = fields[++i] ?? ''
        const newPath = fields[++i] ?? ''
        filePath = newPath || oldPath
      }
      i++
      const safeRel = normalizePosixRel(filePath)
      if (!safeRel) continue
      files.push({ path: safeRel, insertions, deletions })
    }

    commits.push({ sha, author, time, subject, files })
  }

  return commits
}

function isoDateUtc(epochSeconds: number): string {
  if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) return '1970-01-01'
  return new Date(epochSeconds * 1000).toISOString().slice(0, 10)
}

function computeBusFactor(sortedContributors: GitContributorStat[], totalCommits: number): number {
  if (totalCommits <= 0 || sortedContributors.length === 0) return 0
  const threshold = Math.ceil(totalCommits * 0.5)
  let cumulative = 0
  let count = 0
  for (const contributor of sortedContributors) {
    cumulative += contributor.commits
    count++
    if (cumulative >= threshold) return count
  }
  return count
}

function buildAnalyticsFromCommits(
  parsed: ParsedCommitRecord[],
  headSha: string,
  branch: string | null,
  generatedAt: number,
  maxHotspots: number,
  maxCoupling: number,
  maxCouplingFilesPerCommit: number
): GitAnalyticsData {
  const totalCommits = parsed.length
  const commits: GitAnalyticsCommit[] = []
  const timelineMap = new Map<string, { commits: number; insertions: number; deletions: number; authors: Set<string> }>()
  const fileMap = new Map<
    string,
    { commits: number; insertions: number; deletions: number; authors: Set<string>; lastModified: number }
  >()
  const authorMap = new Map<
    string,
    { commits: number; insertions: number; deletions: number; fileCounts: Map<string, number> }
  >()
  const pairCounts = new Map<string, number>()

  for (const commit of parsed) {
    const date = isoDateUtc(commit.time)
    let commitInsertions = 0
    let commitDeletions = 0
    const uniqueFiles = new Set<string>()

    let authorEntry = authorMap.get(commit.author)
    if (!authorEntry) {
      authorEntry = { commits: 0, insertions: 0, deletions: 0, fileCounts: new Map() }
      authorMap.set(commit.author, authorEntry)
    }
    authorEntry.commits++

    for (const file of commit.files) {
      commitInsertions += file.insertions
      commitDeletions += file.deletions
      uniqueFiles.add(file.path)

      let fileEntry = fileMap.get(file.path)
      if (!fileEntry) {
        fileEntry = { commits: 0, insertions: 0, deletions: 0, authors: new Set(), lastModified: commit.time }
        fileMap.set(file.path, fileEntry)
      }
      fileEntry.commits++
      fileEntry.insertions += file.insertions
      fileEntry.deletions += file.deletions
      fileEntry.authors.add(commit.author)
      if (commit.time > fileEntry.lastModified) fileEntry.lastModified = commit.time

      authorEntry.insertions += file.insertions
      authorEntry.deletions += file.deletions
      authorEntry.fileCounts.set(file.path, (authorEntry.fileCounts.get(file.path) ?? 0) + 1)
    }

    commits.push({
      sha: commit.sha,
      shortSha: commit.sha.slice(0, 8),
      author: commit.author,
      time: commit.time,
      date,
      subject: commit.subject,
      filesChanged: uniqueFiles.size,
      insertions: commitInsertions,
      deletions: commitDeletions
    })

    let dayEntry = timelineMap.get(date)
    if (!dayEntry) {
      dayEntry = { commits: 0, insertions: 0, deletions: 0, authors: new Set() }
      timelineMap.set(date, dayEntry)
    }
    dayEntry.commits++
    dayEntry.insertions += commitInsertions
    dayEntry.deletions += commitDeletions
    dayEntry.authors.add(commit.author)

    if (uniqueFiles.size >= 2 && uniqueFiles.size <= maxCouplingFilesPerCommit) {
      const sortedFiles = [...uniqueFiles].sort((a, b) => a.localeCompare(b))
      for (let i = 0; i < sortedFiles.length; i++) {
        for (let j = i + 1; j < sortedFiles.length; j++) {
          const key = `${sortedFiles[i]}\0${sortedFiles[j]}`
          pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1)
        }
      }
    }
  }

  const timeline: GitTimelineBucket[] = [...timelineMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, bucket]) => ({
      date,
      commits: bucket.commits,
      insertions: bucket.insertions,
      deletions: bucket.deletions,
      authors: bucket.authors.size
    }))

  const hotspots: GitFileHotspot[] = [...fileMap.entries()]
    .map(([path, entry]) => {
      const churn = entry.insertions + entry.deletions
      return {
        path,
        commits: entry.commits,
        insertions: entry.insertions,
        deletions: entry.deletions,
        churn,
        authors: entry.authors.size,
        lastModified: entry.lastModified,
        score: entry.commits * Math.max(1, churn)
      }
    })
    .sort((a, b) => b.score - a.score || b.commits - a.commits || a.path.localeCompare(b.path))
    .slice(0, maxHotspots)

  const contributors: GitContributorStat[] = [...authorMap.entries()]
    .map(([author, entry]) => {
      const topFiles = [...entry.fileCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 5)
        .map(([path]) => path)
      return {
        author,
        commits: entry.commits,
        share: totalCommits > 0 ? Number((entry.commits / totalCommits).toFixed(4)) : 0,
        insertions: entry.insertions,
        deletions: entry.deletions,
        filesTouched: entry.fileCounts.size,
        topFiles
      }
    })
    .sort((a, b) => b.commits - a.commits || a.author.localeCompare(b.author))

  const busFactor = computeBusFactor(contributors, totalCommits)

  const coupling: GitChangeCoupling[] = [...pairCounts.entries()]
    .map(([key, coChanges]) => {
      const sep = key.indexOf('\0')
      const fileA = key.slice(0, sep)
      const fileB = key.slice(sep + 1)
      const commitsA = fileMap.get(fileA)?.commits ?? coChanges
      const commitsB = fileMap.get(fileB)?.commits ?? coChanges
      const denom = Math.max(1, Math.min(commitsA, commitsB))
      return {
        fileA,
        fileB,
        coChanges,
        commitsA,
        commitsB,
        support: totalCommits > 0 ? Number((coChanges / totalCommits).toFixed(4)) : 0,
        confidence: Number((coChanges / denom).toFixed(4))
      }
    })
    .sort((a, b) => b.coChanges - a.coChanges || b.confidence - a.confidence || a.fileA.localeCompare(b.fileA))
    .slice(0, maxCoupling)

  return {
    hasGit: true,
    headSha,
    branch,
    totalCommits,
    busFactor,
    timeline,
    commits,
    hotspots,
    contributors,
    coupling,
    generatedAt
  }
}

function sameFsPath(left: string, right: string): boolean {
  const normLeft = resolve(left)
  const normRight = resolve(right)
  return process.platform === 'win32'
    ? normLeft.toLowerCase() === normRight.toLowerCase()
    : normLeft === normRight
}

/**
 * Phân tích lịch sử Git cục bộ (timeline, hotspot/churn, bus factor, change coupling),
 * lọc mọi đường dẫn qua `isProtectedRel` và lưu bộ đệm theo `(headSha, root)` tại
 * `<dataDir>/cache/<projectId>/git-history.json`.
 */
export async function analyzeGitHistory(options: AnalyzeGitHistoryOptions): Promise<GitAnalyticsData> {
  const now = options.now ?? (() => Date.now())
  const maxCommits = Math.max(1, Math.min(2000, Math.trunc(options.maxCommits ?? DEFAULT_MAX_COMMITS)))
  const maxHotspots = Math.max(1, Math.min(1000, Math.trunc(options.maxHotspots ?? DEFAULT_MAX_HOTSPOTS)))
  const maxCoupling = Math.max(1, Math.min(500, Math.trunc(options.maxCoupling ?? DEFAULT_MAX_COUPLING)))
  const maxCouplingFilesPerCommit = Math.max(
    2,
    Math.min(200, Math.trunc(options.maxCouplingFilesPerCommit ?? DEFAULT_MAX_COUPLING_FILES))
  )

  const rootStat = await lstatOrNull(options.root)
  if (!rootStat || !rootStat.isDirectory()) {
    return emptyAnalytics(false, null, now())
  }

  const canonicalRoot = await canonicalRootPath(options.root)
  const dotGitStat = await lstatOrNull(join(canonicalRoot, '.git'))
  if (!dotGitStat) {
    return emptyAnalytics(false, null, now())
  }

  let toplevelRaw: string
  try {
    toplevelRaw = (await git(options.root, ['rev-parse', '--show-toplevel'])).trim()
  } catch (error) {
    if (/not a git repository/i.test((error as Error).message)) {
      return emptyAnalytics(false, null, now())
    }
    throw error
  }
  if (!toplevelRaw) {
    return emptyAnalytics(false, null, now())
  }
  const realToplevel = await canonicalRootPath(toplevelRaw)
  if (!sameFsPath(realToplevel, canonicalRoot)) {
    return emptyAnalytics(false, null, now())
  }

  const [branchRaw, headRaw] = await Promise.all([
    git(options.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { okCodes: [1] }),
    git(options.root, ['rev-parse', '--verify', '-q', 'HEAD'], { okCodes: [1] })
  ])
  const branch = branchRaw.trim() || null
  const headSha = headRaw.trim() || null
  if (!headSha) {
    return emptyAnalytics(true, branch, now())
  }

  const useCache = Boolean(options.dataDir && options.projectId)
  if (useCache && options.dataDir && options.projectId) {
    const cached = await readCacheEnvelope(options.dataDir, options.projectId, headSha, canonicalRoot)
    if (cached) return cached
  }

  const rawLog = await git(options.root, [
    'log',
    '-z',
    '--find-renames',
    '--relative',
    '-n',
    String(maxCommits),
    `--format=${COMMIT_SENTINEL}%H%x00%an%x00%at%x00%s%x00`,
    '--numstat',
    '--',
    '.'
  ])

  const parsed = parseGitNumstatLog(rawLog)
  const generatedAt = now()
  const data = buildAnalyticsFromCommits(
    parsed,
    headSha,
    branch,
    generatedAt,
    maxHotspots,
    maxCoupling,
    maxCouplingFilesPerCommit
  )

  if (useCache && options.dataDir && options.projectId) {
    await writeCacheEnvelope(options.dataDir, options.projectId, {
      headSha,
      root: canonicalRoot,
      generatedAt,
      data
    })
  }

  return data
}
