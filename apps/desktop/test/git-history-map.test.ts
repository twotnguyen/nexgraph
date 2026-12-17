import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ shell: { trashItem: vi.fn() } }))

import { mapEngineGitHistory } from '../src/main/features/git/ipc'
import type { EngineGitHotspotsPayload } from '../src/main/platform/engine/api'

const payload = (): EngineGitHotspotsPayload => ({
  has_git: true,
  head_sha: 'a'.repeat(40),
  branch: 'main',
  timeline: [
    { sha: 'b'.repeat(40), short_sha: 'bbbbbbb', author: 'Bob', timestamp: '2026-12-01T00:00:00+07:00', message: 'feat', files_changed: 2, insertions: 7, deletions: 3 }
  ],
  hotspots: [
    { file: 'src/a.ts', commits_count: 3, churn: 10, complexity: 4, hotspot_score: 12.5, last_modified: '2026-12-01', top_authors: ['Alice', 'Bob'], insertions: 8, deletions: 2, authors_count: 2 },
    { file: '.env', commits_count: 9, churn: 1, complexity: 1, hotspot_score: 99, last_modified: '', top_authors: ['Eve'] }
  ],
  bus_factor: [
    { area: 'src', files_count: 2, primary_author: 'Alice', primary_share_pct: 66.7, contributors_count: 2, at_risk: false, total_commits: 3, contributors: [{ author: 'Alice', commits: 2, share_pct: 66.7 }, { author: 'Bob', commits: 1, share_pct: 33.3 }], files: ['src/a.ts', '.env'] }
  ],
  change_coupling: [
    { file_a: 'src/a.ts', file_b: 'src/b.ts', co_changes: 3, support_pct: 50, commits_a: 3, commits_b: 4, coupling_pct: 100 },
    { file_a: '.env', file_b: 'src/a.ts', co_changes: 2, support_pct: 20 }
  ],
  snapshots: [{ id: 1, commit_sha: 'c'.repeat(40), short_sha: 'ccccccc', created_at: 1, blocks_count: 4, links_count: 5, delta_from_previous: null }],
  stats: { commits: 1, contributors: 2, files: 2 },
  evidence: [{ file: 'src/a.ts', line: 1, label: 'src/a.ts' }, { file: '.env', line: 1, label: '.env' }]
})

describe('mapEngineGitHistory', () => {
  it('ánh xạ đủ trường Engine sang GitHistoryData và lọc đường dẫn nhạy cảm', () => {
    const data = mapEngineGitHistory(payload())
    expect(data.has_git).toBe(true)
    expect(data.branch).toBe('main')
    expect(data.commits[0]).toMatchObject({ subject: 'feat', insertions: 7, deletions: 3, files_changed: 2 })
    expect(data.hotspots.map((h) => h.file)).toEqual(['src/a.ts'])
    expect(data.hotspots[0]).toMatchObject({ commits: 3, score: 12.5, authors_count: 2, primary_author: 'Alice' })
    expect(data.bus_factor[0]).toMatchObject({ total_commits: 3, primary_owner: 'Alice', files: ['src/a.ts'] })
    expect(data.bus_factor[0].contributors).toHaveLength(2)
    expect(data.change_coupling).toHaveLength(1)
    expect(data.change_coupling[0].coupling_pct).toBe(100)
    expect(data.evidence?.map((e) => e.file)).toEqual(['src/a.ts'])
    expect(data.rewind_timeline?.[0]).toMatchObject({ label: 'ccccccc', blocks_count: 4 })
    expect(data.stats).toMatchObject({ total_commits: 1, total_authors: 2, total_files: 2, hotspot_count: 1 })
  })

  it('trả cấu trúc rỗng khi dự án không có Git', () => {
    const data = mapEngineGitHistory({ ...payload(), has_git: false })
    expect(data.has_git).toBe(false)
    expect(data.commits).toEqual([])
    expect(data.hotspots).toEqual([])
  })

  it('dùng support_pct khi Engine cũ chưa có coupling_pct', () => {
    const p = payload()
    p.change_coupling = [{ file_a: 'x.ts', file_b: 'y.ts', co_changes: 2, support_pct: 40 }]
    expect(mapEngineGitHistory(p).change_coupling[0].coupling_pct).toBe(40)
  })
})
