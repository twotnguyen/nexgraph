// @vitest-environment jsdom
import type { ArchDelta, MemoryRecall } from '@nexgraph/contracts/graph-types'
import type { GitHistoryData } from '@nexgraph/contracts/m4-views'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  buildHistoryCsv,
  buildHistoryMarkdown,
  buildHistorySvg,
  diffBiTemporalSnapshots,
  evaluateBiTemporalMemory,
  HistoryView,
  type LessonsWithProvenance
} from './HistoryView'

function sampleDelta(over: Partial<ArchDelta> = {}): ArchDelta {
  return {
    base_commit: '1111111aaaaaaa',
    head_commit: '2222222bbbbbbb',
    base_source: 'snapshot',
    head_source: 'snapshot',
    added_blocks: [{ id: 'b:billing', label: 'billing', kind: 'directory', size: 4, symbols: 18, drillable: true }],
    removed_blocks: [],
    changed_blocks: [
      { id: 'b:auth', label: 'auth', kind: 'directory', old_size: 5, new_size: 7, old_symbols: 20, new_symbols: 29 }
    ],
    added_links: [
      { from: 'b:billing', to: 'b:auth', count: 3, types: { CALLS: 3 }, is_reverse: false, creates_cycle: false }
    ],
    removed_links: [],
    changed_links: [],
    new_reverse_links: [],
    new_cycle_link: false,
    new_cycle_links: [],
    summary: {
      added_blocks: 1,
      removed_blocks: 0,
      changed_blocks: 1,
      added_links: 1,
      removed_links: 0,
      changed_links: 0,
      new_reverse_links: 0,
      new_cycle_links: 0
    },
    ...over
  }
}

function sampleHistory(): GitHistoryData {
  return {
    has_git: true,
    head_sha: '3333333ccccccc',
    branch: 'main',
    commits: [
      {
        sha: '3333333ccccccc',
        author: 'An Nguyen',
        timestamp: 1_760_000_000,
        subject: 'feat(billing): add invoice webhook',
        files_changed: 2,
        insertions: 48,
        deletions: 12,
        refs: 'HEAD -> main',
        files: ['src/billing/webhook.service.ts', 'src/auth/guard.ts']
      },
      {
        sha: '2222222bbbbbbb',
        author: 'Binh Tran',
        timestamp: 1_759_900_000,
        subject: 'fix(auth): validate refresh token',
        files_changed: 1,
        insertions: 19,
        deletions: 6,
        files: ['src/auth/token.service.ts']
      }
    ],
    hotspots: [
      {
        file: 'src/auth/guard.ts',
        commits: 5,
        complexity: 10,
        score: 50,
        authors_count: 2,
        primary_author: 'Binh Tran',
        line: 1
      },
      {
        file: 'src/billing/webhook.service.ts',
        commits: 14,
        complexity: 25,
        score: 350,
        authors_count: 1,
        primary_author: 'An Nguyen',
        line: 1
      }
    ],
    bus_factor: [
      {
        area: 'src/billing',
        total_commits: 20,
        primary_owner: 'An Nguyen',
        primary_share_pct: 90,
        contributors_count: 1,
        at_risk: true,
        contributors: [{ author: 'An Nguyen', commits: 18, share_pct: 90 }],
        files: ['src/billing/webhook.service.ts']
      },
      {
        area: 'src/auth',
        total_commits: 16,
        primary_owner: 'Binh Tran',
        primary_share_pct: 50,
        contributors_count: 3,
        at_risk: false,
        contributors: [
          { author: 'Binh Tran', commits: 8, share_pct: 50 },
          { author: 'An Nguyen', commits: 8, share_pct: 50 }
        ]
      }
    ],
    change_coupling: [
      {
        file_a: 'src/billing/webhook.service.ts',
        file_b: 'src/auth/guard.ts',
        co_changes: 9,
        coupling_pct: 82
      }
    ],
    rewind_timeline: [
      {
        snapshot: { id: 1, commit_sha: '1111111aaaaaaa', created_at: 1_759_000_000 },
        label: '1111111',
        blocks_count: 3,
        links_count: 4,
        delta: null
      },
      {
        snapshot: { id: 2, commit_sha: '2222222bbbbbbb', created_at: 1_759_900_000 },
        label: '2222222',
        blocks_count: 4,
        links_count: 5,
        delta: sampleDelta()
      },
      {
        snapshot: { id: 3, commit_sha: '3333333ccccccc', created_at: 1_760_000_000 },
        label: '3333333',
        blocks_count: 5,
        links_count: 7,
        delta: sampleDelta({
          base_commit: '2222222bbbbbbb',
          head_commit: '3333333ccccccc',
          added_blocks: [{ id: 'b:audit', label: 'audit', kind: 'directory', size: 2, symbols: 9, drillable: false }],
          summary: {
            added_blocks: 1,
            removed_blocks: 0,
            changed_blocks: 0,
            added_links: 2,
            removed_links: 0,
            changed_links: 0,
            new_reverse_links: 0,
            new_cycle_links: 0
          }
        })
      }
    ],
    stats: {
      total_commits: 2,
      total_authors: 2,
      total_files: 3,
      hotspot_count: 2,
      at_risk_areas: 1,
      coupling_pairs: 1,
      snapshots_count: 3
    },
    confidence: 'EXTRACTED'
  }
}

describe('HistoryView', () => {
  it('hiển thị EmptyStateGuide khi thư mục không phải kho Git', () => {
    const nonGit: GitHistoryData = {
      has_git: false,
      reason: 'not_git_repo',
      commits: [],
      hotspots: [],
      bus_factor: [],
      change_coupling: []
    }
    render(<HistoryView projectId="p1" data={nonGit} onOpenCode={vi.fn()} />)
    expect(screen.getByRole('heading', { name: 'Thư mục chưa dùng Git' })).toBeInTheDocument()
    expect(screen.getByText(/Không phát hiện kho Git/)).toBeInTheDocument()
  })

  it('Timeline Commit lọc theo tác giả, từ khoá và mở tệp khi bấm', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    render(<HistoryView projectId="p1" data={sampleHistory()} onOpenCode={onOpenCode} />)

    expect(screen.getByText('feat(billing): add invoice webhook')).toBeInTheDocument()
    expect(screen.getByText('fix(auth): validate refresh token')).toBeInTheDocument()

    // Filter by author
    await user.selectOptions(screen.getByRole('combobox', { name: /tác giả/i }), 'An Nguyen')
    expect(screen.getByText('feat(billing): add invoice webhook')).toBeInTheDocument()
    expect(screen.queryByText('fix(auth): validate refresh token')).not.toBeInTheDocument()

    // Reset author and filter by search
    await user.selectOptions(screen.getByRole('combobox', { name: /tác giả/i }), 'ALL')
    await user.type(screen.getByRole('searchbox'), 'refresh token')
    expect(screen.getByText('fix(auth): validate refresh token')).toBeInTheDocument()
    expect(screen.queryByText('feat(billing): add invoice webhook')).not.toBeInTheDocument()

    // Clear search and expand commit files
    await user.clear(screen.getByRole('searchbox'))
    await user.click(screen.getByRole('button', { name: /Xem 2 tệp/ }))
    await user.click(screen.getByRole('button', { name: /webhook\.service\.ts/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/billing/webhook.service.ts', 1)
  })

  it('Heatmap Hotspot sắp xếp giảm dần theo score và mở mã khi bấm tệp', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    render(<HistoryView projectId="p1" data={sampleHistory()} onOpenCode={onOpenCode} />)

    await user.click(screen.getByRole('tab', { name: /Heatmap Hotspot/ }))
    const region = screen.getByRole('region', { name: 'Heatmap Hotspot' })
    const rows = within(region).getAllByRole('row')
    // Row 0 = header, Row 1 = score 350, Row 2 = score 50
    expect(rows[1]).toHaveTextContent('350')
    expect(rows[2]).toHaveTextContent('50')

    await user.click(within(region).getByRole('button', { name: /webhook\.service\.ts/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/billing/webhook.service.ts', 1)
  })

  it('Bus Factor & Change Coupling hiển thị cảnh báo rủi ro (>75%) và cặp đồng biến động', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    render(<HistoryView projectId="p1" data={sampleHistory()} onOpenCode={onOpenCode} />)

    await user.click(screen.getByRole('tab', { name: /Bus Factor/ }))
    const busRegion = screen.getByRole('region', { name: /Bus Factor/ })
    expect(within(busRegion).getByText('Rủi ro Bus Factor (>75%)')).toBeInTheDocument()
    expect(within(busRegion).getByText('Phân tán tốt')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: /Change Coupling/ }))
    const couplingRegion = screen.getByRole('region', { name: 'Change Coupling' })
    expect(within(couplingRegion).getByText('82%')).toBeInTheDocument()
    await user.click(within(couplingRegion).getByRole('button', { name: /guard\.ts/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/auth/guard.ts', 1)
  })

  it('Tua lại Kiến trúc (Time Rewind) kéo slider / bấm stepper qua các snapshot và gọi loadDelta khi thiếu delta', async () => {
    const user = userEvent.setup()
    const loadDelta = vi.fn(async () =>
      sampleDelta({
        base_commit: null,
        head_commit: '1111111aaaaaaa',
        added_blocks: [{ id: 'b:core', label: 'core', kind: 'directory', size: 3, symbols: 10, drillable: true }],
        summary: {
          added_blocks: 1,
          removed_blocks: 0,
          changed_blocks: 0,
          added_links: 0,
          removed_links: 0,
          changed_links: 0,
          new_reverse_links: 0,
          new_cycle_links: 0
        }
      })
    )
    render(
      <HistoryView
        projectId="p1"
        data={sampleHistory()}
        loadDelta={loadDelta}
        onOpenCode={vi.fn()}
      />
    )

    await user.click(screen.getByRole('tab', { name: /Tua lại Kiến trúc/ }))
    // Latest snapshot (index 2: 3333333) shows 'audit' block
    expect(screen.getByText('audit')).toBeInTheDocument()

    // Step backward to index 1 (2222222): shows 'billing' block
    await user.click(screen.getByRole('button', { name: 'Mốc trước' }))
    expect(screen.getByText('billing')).toBeInTheDocument()

    // Slider to index 0 (1111111, delta null -> triggers loadDelta)
    const slider = screen.getByRole('slider', { name: /Chọn mốc thời gian kiến trúc/ })
    fireEvent.change(slider, { target: { value: '0' } })
    expect(await screen.findByText('core')).toBeInTheDocument()
    expect(loadDelta).toHaveBeenCalledWith('p1', { base: undefined, head: '1111111aaaaaaa' })
  })

  it('hỗ trợ Ask Nex, Ask Draw, Pin to Report và bộ xuất Markdown/CSV/SVG', async () => {
    const user = userEvent.setup()
    const onAskNex = vi.fn()
    const onAskDraw = vi.fn()
    const onPinReport = vi.fn()
    const onExport = vi.fn()
    const data = sampleHistory()

    render(
      <HistoryView
        projectId="p1"
        data={data}
        onOpenCode={vi.fn()}
        onAskNex={onAskNex}
        onAskDraw={onAskDraw}
        onPinReport={onPinReport}
        onExport={onExport}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Hỏi Nex' }))
    expect(onAskNex).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'history' }))

    await user.click(screen.getByRole('button', { name: 'Nhờ Nex vẽ' }))
    expect(onAskDraw).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'history' }))

    await user.click(screen.getByRole('button', { name: 'Ghim vào Báo cáo' }))
    expect(onPinReport).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'history' }))

    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    await user.click(screen.getByRole('menuitem', { name: 'Markdown (.md)' }))
    expect(onExport).toHaveBeenCalledWith('markdown', data)

    expect(buildHistoryMarkdown(data)).toContain('src/billing/webhook.service.ts')
    expect(buildHistoryCsv(data)).toContain('src/billing/webhook.service.ts,14,25,350')
    expect(buildHistorySvg(data)).toContain('<svg')
  })

  it('G030 H07: hai trục as_of × known_at khớp [(7,8,A),(7,11,B),(3,11,A)] và không đánh dấu sai bản cũ thiếu valid_at', async () => {
    const day = (n: number) => Math.floor(Date.parse(`2026-12-${String(n).padStart(2, '0')}T00:00:00Z`) / 1000)
    const decA = {
      id: 1,
      kind: 'decision' as const,
      text: 'Quyết định A (HS256)',
      node_ids: ['auth#file'],
      missing_node_ids: [],
      outcome: null,
      created_at: day(1),
      valid_at: day(1),
      invalid_at: day(5),
      expired_at: day(10),
      superseded_by: 2,
      source: 'nguoi_dung' as const,
      trang_thai: 'het_hieu_luc' as const
    }
    const decB = {
      id: 2,
      kind: 'decision' as const,
      text: 'Quyết định B (EdDSA)',
      node_ids: ['auth#file'],
      missing_node_ids: [],
      outcome: null,
      created_at: day(10),
      valid_at: day(5),
      invalid_at: null,
      expired_at: null,
      superseded_by: null,
      source: 'nguoi_dung' as const,
      trang_thai: 'hieu_luc' as const
    }
    const legacy = {
      id: 3,
      kind: 'lesson' as const,
      text: 'Bài học cũ thiếu valid_at',
      node_ids: ['legacy#file'],
      missing_node_ids: [],
      outcome: null,
      created_at: day(1),
      valid_at: null,
      source: 'nguoi_dung' as const,
      trang_thai: 'hieu_luc' as const
    }

    // Kiểm ma trận [(7,8,A), (7,11,B), (3,11,A)]
    expect(evaluateBiTemporalMemory([decA, decB], day(7), day(8)).map((m) => m.id)).toEqual([1])
    expect(evaluateBiTemporalMemory([decA, decB], day(7), day(11)).map((m) => m.id)).toEqual([2])
    expect(evaluateBiTemporalMemory([decA, decB], day(3), day(11)).map((m) => m.id)).toEqual([1])
    // Bản ghi cũ thiếu valid_at không bị loại sai ở (as_of=7, known_at=8)
    expect(evaluateBiTemporalMemory([legacy], day(7), day(8)).map((m) => m.id)).toEqual([3])

    const diff = diffBiTemporalSnapshots([decA], [decB])
    expect(diff.superseded).toHaveLength(1)
    expect(diff.superseded[0].from.id).toBe(1)
    expect(diff.superseded[0].to.id).toBe(2)

    const memRecall: MemoryRecall = { memories: [decA, decB, legacy] }
    const user = userEvent.setup()
    render(
      <HistoryView
        projectId="p1"
        data={sampleHistory()}
        initialSubView="memory"
        memoryData={memRecall}
        onOpenCode={vi.fn()}
      />
    )

    expect(await screen.findByText('Mốc hiệu lực: Chưa xác định')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Đối chiếu cặp A vs B' }))
    fireEvent.change(screen.getByLabelText('Mốc A as_of'), { target: { value: '2026-12-07' } })
    fireEvent.change(screen.getByLabelText('Mốc A known_at'), { target: { value: '2026-12-08' } })
    fireEvent.change(screen.getByLabelText('Mốc B as_of'), { target: { value: '2026-12-07' } })
    fireEvent.change(screen.getByLabelText('Mốc B known_at'), { target: { value: '2026-12-11' } })

    const cmpRegion = screen.getByRole('region', { name: 'Đối chiếu hai cặp mốc thời gian A và B' })
    expect(await within(cmpRegion).findByText(/Quyết định thay thế A → B/)).toBeInTheDocument()
  })

  it('G030 H08: tab Bài học hiển thị bằng chứng nguồn sau lọc SourcePolicy và giữ tranh chấp', async () => {
    const lessons: LessonsWithProvenance = {
      total: 4,
      min_corroboration: 2,
      counts: { useful: 2, dead_end: 1, corrected: 1, unmarked: 0 },
      preferred: [{ node: 'auth#fn', score: 1.9, n: 2, pos: 2, neg: 0, verdict: 'useful' }],
      tentative: [],
      contested: [{ node: 'cache#fn', score: 0.1, n: 2, pos: 1, neg: 1, verdict: 'even' }],
      dead_ends: [{ question: 'Dùng eval?', nodes: ['auth#fn'], date: '2026-12-07' }],
      corrections: [{ question: 'Cổng?', correction: '9333', date: '2026-12-08' }],
      labels: { 'auth#fn': 'verifyJwt', 'cache#fn': 'cacheLookup' },
      independent_sources: 2,
      evidence: {
        'auth#fn': [{ question: 'Verify token bằng EdDSA?', date: '2026-12-07', outcome: 'useful' }],
        'cache#fn': [{ question: 'Nên giữ TTL 60s?', date: '2026-12-08', outcome: 'dead_end' }]
      }
    }

    const onCrossLink = vi.fn()
    const user = userEvent.setup()
    render(
      <HistoryView
        projectId="p1"
        data={sampleHistory()}
        initialSubView="lessons"
        lessonsData={lessons}
        onOpenCode={vi.fn()}
        onCrossLink={onCrossLink}
      />
    )

    const region = screen.getByRole('region', { name: 'Lớp bài học và bằng chứng nguồn' })
    const indepLabel = within(region).getByText('Nguồn độc lập (khử trùng hash)')
    expect(indepLabel.parentElement).toHaveTextContent('2')
    expect(within(region).getByText(/Đã lọc SourcePolicy/)).toBeInTheDocument()
    expect(within(region).getByText(/Verify token bằng EdDSA\?/)).toBeInTheDocument()
    expect(within(region).getByText(/Giữ nguyên các nhận xét trái chiều theo nguồn độc lập/)).toBeInTheDocument()

    await user.click(within(region).getAllByRole('button', { name: 'verifyJwt' })[0])
    expect(onCrossLink).toHaveBeenCalledWith('graph', { id: 'auth#fn' })
  })

  it('G030 H07: mở tab Trí nhớ (2 trục) với ô tìm kiếm trống vẫn truyền known_at mặc định, không báo lỗi thiếu query', async () => {
    const loadMemory = vi.fn(async () => ({
      memories: [
        {
          id: 99,
          kind: 'decision' as const,
          text: 'Dùng SQLite WAL mode',
          node_ids: ['db#file'],
          missing_node_ids: [],
          outcome: null,
          created_at: 1_700_000_000,
          valid_at: 1_700_000_000,
          source: 'nguoi_dung' as const,
          trang_thai: 'hieu_luc' as const
        }
      ]
    }))

    render(
      <HistoryView
        projectId="p1"
        data={sampleHistory()}
        initialSubView="memory"
        loadMemory={loadMemory}
        onOpenCode={vi.fn()}
      />
    )

    expect(await screen.findByText('Dùng SQLite WAL mode')).toBeInTheDocument()
    expect(loadMemory).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        includeHistory: true,
        scope: 'memory',
        known_at: expect.any(Number)
      })
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
