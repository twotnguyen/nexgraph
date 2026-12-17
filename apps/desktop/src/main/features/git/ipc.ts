import type {
  GitBusFactorArea,
  GitChangeCouplingPair,
  GitCommitItem,
  GitHistoryData,
  GitHotspotItem,
  GitRewindSnapshotItem
} from '@nexgraph/contracts/m4-views'
import { shell } from 'electron'
import { analyzeGitHistory, clearGitAnalyticsCache, type GitAnalyticsData } from './analytics'
import { gitCommitDiff, gitCommitFiles, gitHistory } from './history'
import { gitApplyHunk, gitHunks } from './hunks'
import { gitPermalink } from './permalink'
import { gitBranches, gitRemote, gitRestore, gitStashAction, gitStashes, gitStashSave, gitSwitchBranch } from './operations'
import { gitBlame, gitCommit, gitDiffSides, gitStage, gitStatus, gitUnstage } from './repo'
import { gitWorktreeAdd, gitWorktreeRemove, gitWorktrees } from './worktree'
import type { EngineGitHotspotsPayload } from '../../platform/engine/api'
import type { IpcContext } from '../../platform/ipc-context'
import { isProtectedRel } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'

const SAFE_PID_RE = /^[A-Za-z0-9._-]{1,128}$/

function assertProjectId(pid: unknown): string {
  if (typeof pid !== 'string' || !SAFE_PID_RE.test(pid) || pid === '.' || pid === '..') {
    throw new UserError('bad_param', 'Mã dự án không hợp lệ.')
  }
  return pid
}

function safeMaxCommits(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  return Math.max(1, Math.min(2000, Math.trunc(raw)))
}

function mergeGitHistoryData(
  analytics: GitAnalyticsData,
  engine: EngineGitHotspotsPayload | null
): GitHistoryData {
  const hasGit = analytics.hasGit || Boolean(engine?.has_git)
  if (!hasGit) {
    return {
      has_git: false,
      head_sha: null,
      branch: analytics.branch,
      commits: [],
      hotspots: [],
      bus_factor: [],
      change_coupling: [],
      snapshots: [],
      rewind_timeline: [],
      stats: {
        total_commits: 0,
        total_authors: 0,
        total_files: 0,
        hotspot_count: 0,
        at_risk_areas: 0,
        coupling_pairs: 0,
        snapshots_count: 0
      },
      confidence: 'EXTRACTED',
      evidence: []
    }
  }

  const engineHotspotMap = new Map<string, EngineGitHotspotsPayload['hotspots'][number]>()
  for (const h of engine?.hotspots ?? []) {
    if (h.file && !isProtectedRel(h.file)) {
      engineHotspotMap.set(h.file, h)
    }
  }

  const commits: GitCommitItem[] =
    analytics.commits.length > 0
      ? analytics.commits.map((c) => ({
          sha: c.sha,
          short_sha: c.shortSha,
          author: c.author,
          timestamp: c.time,
          subject: c.subject,
          files_changed: c.filesChanged,
          insertions: c.insertions,
          deletions: c.deletions
        }))
      : (engine?.timeline ?? []).map((t) => ({
          sha: t.sha,
          short_sha: t.short_sha,
          author: t.author,
          timestamp: t.timestamp,
          subject: t.message,
          files_changed: t.files_changed
        }))

  let hotspots: GitHotspotItem[]
  if (analytics.hotspots.length > 0) {
    hotspots = analytics.hotspots
      .filter((h) => !isProtectedRel(h.path))
      .map((h) => {
        const eng = engineHotspotMap.get(h.path)
        const complexity = eng?.complexity ?? 1
        const score = Number((h.commits * complexity + h.churn * 0.05).toFixed(2))
        return {
          file: h.path,
          commits: h.commits,
          complexity,
          score,
          churn: h.churn,
          insertions: h.insertions,
          deletions: h.deletions,
          authors_count: h.authors,
          primary_author: eng?.top_authors?.[0] ?? null,
          last_changed_at: h.lastModified,
          line: 1,
          confidence: 'EXTRACTED' as const
        }
      })
      .sort((a, b) => b.score - a.score || b.commits - a.commits || a.file.localeCompare(b.file))
  } else {
    hotspots = [...engineHotspotMap.values()].map((h) => ({
      file: h.file,
      commits: h.commits_count,
      complexity: h.complexity,
      score: h.hotspot_score,
      churn: h.churn,
      primary_author: h.top_authors?.[0] ?? null,
      last_changed_at: h.last_modified,
      line: 1,
      confidence: 'EXTRACTED' as const
    }))
  }

  let busFactor: GitBusFactorArea[]
  if (engine?.bus_factor && engine.bus_factor.length > 0) {
    const totalRepoCommits = analytics.totalCommits > 0 ? analytics.totalCommits : commits.length
    const contribCommitsByAuthor = new Map(analytics.contributors.map((c) => [c.author, c.commits]))
    const areaHotspotStats = new Map<string, { sumCommits: number; files: string[] }>()
    for (const h of hotspots) {
      const slash = h.file.lastIndexOf('/')
      const areaKey = slash >= 0 ? h.file.slice(0, slash) : '(root)'
      const cur = areaHotspotStats.get(areaKey) ?? { sumCommits: 0, files: [] }
      cur.sumCommits += h.commits
      cur.files.push(h.file)
      areaHotspotStats.set(areaKey, cur)
    }
    busFactor = engine.bus_factor.map((area) => {
      const stats = areaHotspotStats.get(area.area)
      const areaCommits = stats
        ? totalRepoCommits > 0
          ? Math.min(totalRepoCommits, stats.sumCommits)
          : stats.sumCommits
        : totalRepoCommits
      const authorCommits = contribCommitsByAuthor.get(area.primary_author)
      const primaryCommits =
        authorCommits !== undefined
          ? Math.min(areaCommits, authorCommits)
          : areaCommits > 0
            ? Math.max(1, Math.round((areaCommits * area.primary_share_pct) / 100))
            : 0
      return {
        area: area.area,
        total_commits: areaCommits,
        files_count: area.files_count,
        primary_owner: area.primary_author,
        primary_share_pct: area.primary_share_pct,
        contributors_count: area.contributors_count,
        at_risk: Boolean(area.at_risk || area.primary_share_pct > 75),
        contributors: [
          {
            author: area.primary_author,
            commits: primaryCommits,
            share_pct: area.primary_share_pct
          }
        ],
        ...(stats?.files.length ? { files: stats.files } : {})
      }
    })
  } else if (analytics.contributors.length > 0) {
    const primary = analytics.contributors[0]
    const primaryPct = Number((primary.share * 100).toFixed(1))
    busFactor = [
      {
        area: '(repo)',
        total_commits: analytics.totalCommits,
        primary_owner: primary.author,
        primary_share_pct: primaryPct,
        contributors_count: analytics.contributors.length,
        at_risk: analytics.contributors.length <= 1 || primaryPct > 75,
        contributors: analytics.contributors.map((c) => ({
          author: c.author,
          commits: c.commits,
          share_pct: Number((c.share * 100).toFixed(1))
        }))
      }
    ]
  } else {
    busFactor = []
  }

  const changeCoupling: GitChangeCouplingPair[] =
    analytics.coupling.length > 0
      ? analytics.coupling
          .filter((pair) => !isProtectedRel(pair.fileA) && !isProtectedRel(pair.fileB))
          .map((pair) => ({
            file_a: pair.fileA,
            file_b: pair.fileB,
            co_changes: pair.coChanges,
            commits_a: pair.commitsA,
            commits_b: pair.commitsB,
            coupling_pct: Number((pair.confidence * 100).toFixed(1)),
            confidence: 'EXTRACTED' as const
          }))
      : (engine?.change_coupling ?? [])
          .filter((pair) => !isProtectedRel(pair.file_a) && !isProtectedRel(pair.file_b))
          .map((pair) => ({
            file_a: pair.file_a,
            file_b: pair.file_b,
            co_changes: pair.co_changes,
            coupling_pct: pair.support_pct,
            confidence: 'EXTRACTED' as const
          }))

  const rawSnapshots = engine?.snapshots ?? []
  const snapshots = rawSnapshots.map((s) => ({
    id: s.id,
    commit_sha: s.commit_sha,
    created_at: s.created_at
  }))
  const rewindTimeline: GitRewindSnapshotItem[] = rawSnapshots.map((s) => ({
    snapshot: {
      id: s.id,
      commit_sha: s.commit_sha,
      created_at: s.created_at
    },
    label: s.short_sha,
    blocks_count: s.blocks_count,
    links_count: s.links_count,
    delta: s.delta_from_previous ?? null
  }))

  const atRiskAreas = busFactor.filter((a) => a.at_risk || a.primary_share_pct > 75).length
  return {
    has_git: true,
    head_sha: analytics.headSha ?? engine?.head_sha ?? null,
    branch: analytics.branch ?? null,
    commits,
    hotspots,
    bus_factor: busFactor,
    change_coupling: changeCoupling,
    snapshots,
    rewind_timeline: rewindTimeline,
    stats: {
      total_commits: commits.length,
      total_authors: analytics.contributors.length || (engine?.stats?.contributors ?? 0),
      total_files: hotspots.length,
      hotspot_count: hotspots.length,
      at_risk_areas: atRiskAreas,
      coupling_pairs: changeCoupling.length,
      snapshots_count: snapshots.length
    },
    confidence: 'EXTRACTED',
    evidence: engine?.evidence ?? hotspots.slice(0, 12).map((h) => ({ file: h.file, line: 1, label: h.file }))
  }
}

/** Source control trong gốc dự án. Viết thông điệp commit bằng AI nằm ở tính năng agent (`git:suggest-message`). */
export function registerGitIpc(ctx: IpcContext): void {
  const { on, onTrusted, onProjectRemove, api, rootOf, dataDir } = ctx
  onProjectRemove(async (pid) => {
    if (SAFE_PID_RE.test(pid) && pid !== '.' && pid !== '..') {
      await clearGitAnalyticsCache(dataDir, pid)
    }
  })
  onTrusted('history:get', async (pid: string, opts?: { maxCommits?: number; lang?: 'vi' | 'en' }) => {
    const safePid = assertProjectId(pid)
    const root = await rootOf(safePid)
    const maxCommits = safeMaxCommits(opts?.maxCommits)
    const lang = opts?.lang === 'en' ? 'en' : 'vi'
    const [analytics, engineData] = await Promise.all([
      analyzeGitHistory({ root, dataDir, projectId: safePid, maxCommits }),
      api().getGitHotspots(safePid, { maxCommits, lang }).catch(() => null)
    ])
    return mergeGitHistoryData(analytics, engineData)
  })
  on('git:status', async (pid: string) => gitStatus(await rootOf(pid)))
  on('git:stage', async (pid: string, files: string[]) => gitStage(await rootOf(pid), files))
  on('git:unstage', async (pid: string, files: string[]) => gitUnstage(await rootOf(pid), files))
  on('git:commit', async (pid: string, message: string, amend: boolean, coAuthors?: string[]) => gitCommit(await rootOf(pid), message, amend === true, coAuthors ?? []))
  on('git:diff', async (pid: string, file: string, staged: boolean, base?: string) => gitDiffSides(await rootOf(pid), file, staged === true, base))
  on('git:blame', async (pid: string, file: string) => gitBlame(await rootOf(pid), file))
  on('git:restore', async (pid: string, file: string) => gitRestore(await rootOf(pid), file, (path) => shell.trashItem(path)))
  on('git:branches', async (pid: string) => gitBranches(await rootOf(pid)))
  on('git:switch-branch', async (pid: string, name: string, create: boolean) => gitSwitchBranch(await rootOf(pid), name, create === true))
  on('git:remote', async (pid: string, op: 'fetch' | 'pull' | 'push') => gitRemote(await rootOf(pid), op))
  on('git:history', async (pid: string, all: boolean) => gitHistory(await rootOf(pid), all === true))
  on('git:commit-files', async (pid: string, sha: string) => gitCommitFiles(await rootOf(pid), sha))
  on('git:commit-diff', async (pid: string, sha: string, file: string, from?: string) => gitCommitDiff(await rootOf(pid), sha, file, from))
  on('git:hunks', async (pid: string, file: string, staged: boolean) => gitHunks(await rootOf(pid), file, staged === true))
  on('git:apply-hunk', async (pid: string, file: string, staged: boolean, id: string) => gitApplyHunk(await rootOf(pid), file, staged === true, id))
  on('git:stashes', async (pid: string) => gitStashes(await rootOf(pid)))
  on('git:stash-save', async (pid: string, message: string) => gitStashSave(await rootOf(pid), message))
  on('git:stash-action', async (pid: string, ref: string, action: 'apply' | 'pop' | 'drop') => gitStashAction(await rootOf(pid), ref, action))
  on('git:worktrees', async (pid: string) => {
    const list = await gitWorktrees(await rootOf(pid))
    for (const wt of list) ctx.approveProjectPath(wt.path)
    return list
  })
  on('git:worktree-add', async (pid: string, branch: string, existing: boolean) => {
    const wtPath = await gitWorktreeAdd(await rootOf(pid), branch, existing === true)
    ctx.approveProjectPath(wtPath)
    return wtPath
  })
  on('git:worktree-remove', async (pid: string, path: string) => gitWorktreeRemove(await rootOf(pid), path))
  on('git:permalink', async (pid: string, file: string, start?: number, end?: number, text?: string) => gitPermalink(await rootOf(pid), file, start, end, text))
}
