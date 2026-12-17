import type {
  GitBusFactorArea,
  GitChangeCouplingPair,
  GitCommitItem,
  GitHistoryData,
  GitHotspotItem,
  GitRewindSnapshotItem
} from '@nexgraph/contracts/m4-views'
import { shell } from 'electron'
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
  return Math.max(1, Math.min(1000, Math.trunc(raw)))
}

const EMPTY_HISTORY: GitHistoryData = {
  has_git: false,
  head_sha: null,
  branch: null,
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

/**
 * Ánh xạ payload `/git/hotspots` của Engine sang hợp đồng `GitHistoryData` của thẻ Lịch sử.
 * Engine là nguồn duy nhất (cùng dữ liệu với công cụ MCP `git_hotspots`); main chỉ lọc lại
 * đường dẫn nhạy cảm bằng `isProtectedRel` làm lớp bảo vệ thứ hai.
 */
export function mapEngineGitHistory(engine: EngineGitHotspotsPayload | null): GitHistoryData {
  if (!engine?.has_git) return { ...EMPTY_HISTORY, branch: engine?.branch ?? null }
  const allowed = (rel: string | undefined | null): rel is string => Boolean(rel) && !isProtectedRel(rel as string)

  const commits: GitCommitItem[] = engine.timeline.map((t) => ({
    sha: t.sha,
    short_sha: t.short_sha,
    author: t.author,
    timestamp: t.timestamp,
    subject: t.message,
    files_changed: t.files_changed,
    insertions: t.insertions,
    deletions: t.deletions
  }))

  const hotspots: GitHotspotItem[] = engine.hotspots
    .filter((h) => allowed(h.file))
    .map((h) => ({
      file: h.file,
      commits: h.commits_count,
      complexity: h.complexity,
      score: h.hotspot_score,
      churn: h.churn,
      insertions: h.insertions,
      deletions: h.deletions,
      authors_count: h.authors_count,
      primary_author: h.top_authors?.[0] ?? null,
      last_changed_at: h.last_modified || null,
      line: 1,
      confidence: 'EXTRACTED' as const
    }))

  const busFactor: GitBusFactorArea[] = engine.bus_factor.map((a) => ({
    area: a.area,
    total_commits: a.total_commits ?? 0,
    files_count: a.files_count,
    primary_owner: a.primary_author,
    primary_share_pct: a.primary_share_pct,
    contributors_count: a.contributors_count,
    at_risk: a.at_risk,
    contributors: (a.contributors ?? []).map((c) => ({ author: c.author, commits: c.commits, share_pct: c.share_pct })),
    ...(a.files?.length ? { files: a.files.filter(allowed) } : {})
  }))

  const changeCoupling: GitChangeCouplingPair[] = engine.change_coupling
    .filter((p) => allowed(p.file_a) && allowed(p.file_b))
    .map((p) => ({
      file_a: p.file_a,
      file_b: p.file_b,
      co_changes: p.co_changes,
      commits_a: p.commits_a,
      commits_b: p.commits_b,
      coupling_pct: p.coupling_pct ?? p.support_pct,
      confidence: 'EXTRACTED' as const
    }))

  const snapshots = engine.snapshots.map((s) => ({ id: s.id, commit_sha: s.commit_sha, created_at: s.created_at }))
  const rewindTimeline: GitRewindSnapshotItem[] = engine.snapshots.map((s) => ({
    snapshot: { id: s.id, commit_sha: s.commit_sha, created_at: s.created_at },
    label: s.short_sha,
    blocks_count: s.blocks_count,
    links_count: s.links_count,
    delta: s.delta_from_previous ?? null
  }))

  return {
    has_git: true,
    head_sha: engine.head_sha,
    branch: engine.branch ?? null,
    commits,
    hotspots,
    bus_factor: busFactor,
    change_coupling: changeCoupling,
    snapshots,
    rewind_timeline: rewindTimeline,
    stats: {
      total_commits: commits.length,
      total_authors: engine.stats?.contributors ?? 0,
      total_files: engine.stats?.files ?? hotspots.length,
      hotspot_count: hotspots.length,
      at_risk_areas: busFactor.filter((a) => a.at_risk).length,
      coupling_pairs: changeCoupling.length,
      snapshots_count: snapshots.length
    },
    confidence: 'EXTRACTED',
    evidence: (engine.evidence ?? []).filter((e) => allowed(e.file))
  }
}

/** Source control trong gốc dự án. Viết thông điệp commit bằng AI nằm ở tính năng agent (`git:suggest-message`). */
export function registerGitIpc(ctx: IpcContext): void {
  const { on, onTrusted, api, rootOf } = ctx
  onTrusted('history:get', async (pid: string, opts?: { maxCommits?: number; lang?: 'vi' | 'en' }) => {
    const safePid = assertProjectId(pid)
    const maxCommits = safeMaxCommits(opts?.maxCommits)
    const lang = opts?.lang === 'en' ? 'en' : 'vi'
    return mapEngineGitHistory(await api().getGitHotspots(safePid, { maxCommits, lang }))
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
