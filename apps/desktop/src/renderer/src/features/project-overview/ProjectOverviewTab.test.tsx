// @vitest-environment jsdom
import type { ProjectOverviewData } from '@nexgraph/contracts/overview-api'
import type { GraphStats } from '@nexgraph/contracts/graph-types'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  ProjectOverviewTab,
  buildOverviewCsv,
  buildOverviewMarkdown,
  buildOverviewSvg
} from './ProjectOverviewTab'

function sampleOverview(over: Partial<ProjectOverviewData> = {}): ProjectOverviewData {
  return {
    project_id: 'p1',
    project_name: 'ecommerce-backend',
    project_type: 'backend',
    languages: [
      { language: 'TypeScript', files: 42, loc: 4200, percent: 75 },
      { language: 'SQL', files: 8, loc: 1400, percent: 25 }
    ],
    frameworks: ['NestJS', 'Prisma'],
    arch_pattern: {
      primary_id: 'layered_mvc',
      primary_name: 'Layered Architecture (NestJS)',
      confidence: 'high',
      score: 0.9,
      summary: 'Controller -> Service -> Repository',
      secondary_tags: ['REST API'],
      frameworks: ['NestJS'],
      layers: [],
      layer_flows: [],
      violations_count: 0,
      evidence: []
    },
    metrics: {
      files: 50,
      loc: 5600,
      functions: 184,
      routes: 18,
      tables: 9,
      screens: 0,
      tests: 24
    },
    health: {
      score: 88,
      grade: 'B',
      scope_note: 'Điểm 5 trục offline (vòng import, gắn kết cụm, god nodes, cô lập, mã chết).'
    },
    health_scope_note: 'Điểm 5 trục offline (vòng import, gắn kết cụm, god nodes, cô lập, mã chết).',
    entry_points: [
      { id: 'ep-main', label: 'bootstrap', kind: 'main', file: 'src/main.ts', line: 12 },
      { id: 'ep-orders', label: 'OrdersController.create', kind: 'route', detail: 'POST /orders', file: 'src/orders/orders.controller.ts', line: 28 }
    ],
    central_files: [
      { id: 'cf-1', file: 'src/orders/orders.service.ts', label: 'orders.service.ts', degree: 19, community: 'orders' },
      { id: 'cf-2', file: 'src/prisma/prisma.service.ts', label: 'prisma.service.ts', degree: 16 },
      { id: 'cf-3', file: 'src/auth/auth.guard.ts', label: 'auth.guard.ts', degree: 11 },
      { id: 'cf-4', file: 'src/users/users.service.ts', label: 'users.service.ts', degree: 9 },
      { id: 'cf-5', file: 'src/common/logger.ts', label: 'logger.ts', degree: 7 },
      { id: 'cf-6', file: 'src/extra/ignored.ts', label: 'ignored.ts', degree: 2 }
    ],
    preview_cards: [
      { tabId: 'arch', title: 'Kiến trúc', description: 'Các khối và chiều phụ thuộc', count: 6, status: 'Layered' },
      { tabId: 'api', title: 'API', description: 'Danh mục endpoint & sequence', count: 18 },
      { tabId: 'database', title: 'Cơ sở dữ liệu', description: 'ERD & truy vết bảng', count: 9 }
    ],
    confidence: 'EXTRACTED',
    ...over
  }
}

describe('ProjectOverviewTab', () => {
  it('hiển thị loading, lỗi kèm retry, và trạng thái rỗng khi chưa lập chỉ mục', async () => {
    const user = userEvent.setup()
    let rejectFirst!: (err: Error) => void
    const loadOverview = vi
      .fn<(pid: string) => Promise<ProjectOverviewData>>()
      .mockImplementationOnce(
        () =>
          new Promise<ProjectOverviewData>((_res, rej) => {
            rejectFirst = rej
          })
      )
      .mockResolvedValueOnce(
        sampleOverview({
          languages: [],
          frameworks: [],
          entry_points: [],
          central_files: [],
          preview_cards: [],
          metrics: { files: 0, loc: 0, functions: 0, routes: 0, tables: 0, screens: 0, tests: 0 }
        })
      )

    render(
      <ProjectOverviewTab
        projectId="p1"
        loadOverview={loadOverview}
        onOpenCode={vi.fn()}
        onOpenTab={vi.fn()}
        onReindex={vi.fn()}
      />
    )

    expect(screen.getByText(/Đang tổng hợp/)).toBeInTheDocument()
    rejectFirst(new Error('Không kết nối được engine'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Không kết nối được engine')

    await user.click(screen.getByRole('button', { name: 'Thử lại' }))
    await waitFor(() => expect(loadOverview).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('heading', { name: /Chưa có hồ sơ/ })).toBeInTheDocument()
  })

  it('hiển thị danh tính, phân bổ % LOC, health scope note, top 5 tệp trung tâm, tour và preview cards', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onOpenTab = vi.fn()
    const onOpenTour = vi.fn()

    render(
      <ProjectOverviewTab
        projectId="p1"
        projectName="ecommerce-backend"
        data={sampleOverview()}
        onOpenCode={onOpenCode}
        onOpenTab={onOpenTab}
        onOpenTour={onOpenTour}
      />
    )

    // SummaryStrip & health_scope_note
    expect(screen.getByText('5.600')).toBeInTheDocument()
    expect(screen.getByText('88/100 (B)')).toBeInTheDocument()
    expect(screen.getByText(/Điểm 5 trục offline/)).toBeInTheDocument()

    // Identity: language bar + frameworks + arch pattern
    expect(screen.getByRole('img', { name: /TypeScript 75\.0%, SQL 25\.0%/ })).toBeInTheDocument()
    expect(screen.getByText('NestJS')).toBeInTheDocument()
    expect(screen.getByText('Prisma')).toBeInTheDocument()
    expect(screen.getByText('Layered Architecture (NestJS)')).toBeInTheDocument()

    // Entry point & Top 5 central files (6th item excluded)
    expect(screen.queryByText(/ignored\.ts/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /src\/main\.ts:12/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/main.ts', 12)

    await user.click(screen.getByRole('button', { name: /src\/orders\/orders\.service\.ts/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/orders/orders.service.ts', 1)

    // Tour & Preview card navigation & Arch link
    await user.click(screen.getByRole('button', { name: /Mở Tour/ }))
    expect(onOpenTour).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: /Mở Kiến trúc/ }))
    expect(onOpenTab).toHaveBeenCalledWith('arch')

    await user.click(screen.getByRole('button', { name: /Danh mục endpoint & sequence/ }))
    expect(onOpenTab).toHaveBeenCalledWith('api')
  })

  it('hỗ trợ Hỏi Nex, Nhờ Nex vẽ, Ghim vào Báo cáo và Export (Markdown/CSV/SVG)', async () => {
    const user = userEvent.setup()
    const onAskNex = vi.fn()
    const onAskDraw = vi.fn()
    const onPinReport = vi.fn()
    const onExport = vi.fn()
    const data = sampleOverview()

    render(
      <ProjectOverviewTab
        projectId="p1"
        projectName="ecommerce-backend"
        data={data}
        onOpenCode={vi.fn()}
        onOpenTab={vi.fn()}
        onAskNex={onAskNex}
        onAskDraw={onAskDraw}
        onPinReport={onPinReport}
        onExport={onExport}
      />
    )

    await user.click(screen.getByRole('button', { name: /Hỏi Nex/ }))
    expect(onAskNex).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'overview', title: 'ecommerce-backend' }))

    await user.click(screen.getByRole('button', { name: /Nhờ Nex vẽ/ }))
    expect(onAskDraw).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'overview' }))

    await user.click(screen.getByRole('button', { name: /Ghim vào Báo cáo/ }))
    expect(onPinReport).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'overview', kind: 'summary' }))
    expect(await screen.findByRole('button', { name: /Đã ghim vào Báo cáo/ })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    const menu = screen.getByRole('menu')
    await user.click(within(menu).getByRole('menuitem', { name: /Markdown/ }))
    expect(onExport).toHaveBeenCalledWith('markdown', data)

    // Verify deterministic export builders
    expect(buildOverviewMarkdown(data)).toContain('TypeScript')
    expect(buildOverviewCsv(data)).toContain('language,TypeScript,42,4200,75.0%')
    expect(buildOverviewSvg(data)).toContain('<svg')
  })

  it('tương thích shape phân nhóm trực tiếp từ engine build_overview (identity, start_here, pct)', () => {
    const onOpenTab = vi.fn()
    const enginePayload: ProjectOverviewData = {
      project_id: 'p1',
      project_name: 'nest-shop',
      identity: {
        project_type: 'backend',
        languages: [{ language: 'TypeScript', files: 12, loc: 900, pct: 100 }],
        frameworks: ['NestJS'],
        arch_pattern: {
          pattern: 'layered',
          label: 'Layered MVC',
          confidence: 'high',
          summary: 'Tách lớp rõ ràng',
          score: 0.92,
          violations_count: 0
        }
      },
      metrics: {
        files: 12,
        loc: 900,
        functions: 30,
        routes: 6,
        tables: 3,
        screens: 0,
        tests: 4,
        health_score: 91,
        health_grade: 'A',
        health_scope_note: 'Điểm 5 trục SQLite'
      },
      start_here: {
        entry_points: [{ node_id: 'n1', label: 'main', kind: 'main', file: 'src/main.ts', line: 5 }],
        central_files: [{ file: 'src/app.module.ts', degree: 8 }],
        recommended_tour_available: true
      },
      preview_cards: [{ id: 'api', label: 'API', status: 'ready', count: 6, summary: '6 endpoint' }]
    }

    render(
      <ProjectOverviewTab
        projectId="p1"
        data={enginePayload}
        onOpenCode={vi.fn()}
        onOpenTab={onOpenTab}
      />
    )

    expect(screen.getByText('Layered MVC')).toBeInTheDocument()
    expect(screen.getByText('91/100 (A)')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: /TypeScript 100\.0%/ })).toBeInTheDocument()
    expect(screen.getByText('6 endpoint')).toBeInTheDocument()
  })

  it('phân biệt hai handler trùng tên theo tệp và hiển thị revision khi có (G003)', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const payload = sampleOverview({
      entry_points: [
        {
          id: 'ep-ctrl',
          label: 'confirmPayment',
          kind: 'route',
          detail: 'POST /orders/:id/confirm-payment',
          file: 'src/apps/orders/orders.controller.ts',
          line: 31,
          revision: 'rev-ctrl-1'
        },
        {
          id: 'ep-pay',
          label: 'confirmPayment',
          kind: 'route',
          detail: 'POST /payments/confirm',
          file: 'src/apps/payments/payments.controller.ts',
          line: 18,
          revision: 'rev-pay-2'
        }
      ]
    })

    render(
      <ProjectOverviewTab
        projectId="p1"
        data={payload}
        onOpenCode={onOpenCode}
        onOpenTab={vi.fn()}
      />
    )

    expect(screen.getAllByText('confirmPayment')).toHaveLength(2)
    expect(screen.getByText('rev-ctrl-1')).toBeInTheDocument()
    expect(screen.getByText('rev-pay-2')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /src\/apps\/orders\/orders\.controller\.ts:31/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/apps/orders/orders.controller.ts', 31)
    await user.click(screen.getByRole('button', { name: /src\/apps\/payments\/payments\.controller\.ts:18/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/apps/payments/payments.controller.ts', 18)
  })

  it('G004 A03: dải độ phủ tách biệt số tệp với unresolved_refs, ẩn % khi không rõ mẫu số và lọc danh sách lỗi theo nhóm', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const stats: GraphStats = {
      files: 10,
      nodes_by_kind: { file: 10 },
      edges_by_type: { CALLS: 20 },
      languages: { python: 5, typescript: 5 },
      unresolved: 14,
      unresolved_ref_count: 14,
      coverage: {
        candidates: 15,
        included: 8,
        partial: 2,
        excluded: 2,
        unindexed: 1,
        skipped: 1,
        failed: 1,
        coverage_pct: 66.7,
        unresolved_refs: 14
      },
      parse_errors: [
        {
          file: 'src/broken_partial.py',
          language: 'python',
          phase: 'extract',
          line: 42,
          kind: 'parse_partial',
          message: 'SyntaxError near line 42',
          remediation: 'Kiểm tra dấu ngoặc ở dòng 42'
        },
        {
          file: 'src/unreadable.ts',
          language: 'typescript',
          phase: 'read',
          line: null,
          kind: 'parse_unusable',
          message: 'Cannot parse file',
          remediation: 'Sửa lỗi cú pháp nghiêm trọng'
        }
      ],
      unmapped_files: ['assets/notes.txt']
    }

    render(
      <ProjectOverviewTab
        projectId="p1"
        data={sampleOverview()}
        stats={stats}
        onOpenCode={onOpenCode}
        onOpenTab={vi.fn()}
      />
    )

    const covSection = screen.getByRole('region', { name: 'Độ phủ lập chỉ mục' })
    expect(within(covSection).getByText('66.7%')).toBeInTheDocument()
    expect(within(covSection).getByText('Tham chiếu gọi chưa nối: 14')).toBeInTheDocument()
    // failed = 1 (không cộng thêm 14 unresolved_refs)
    expect(within(covSection).getByRole('button', { name: /Lỗi 1/ })).toBeInTheDocument()
    expect(within(covSection).getByRole('button', { name: /Một phần 2/ })).toBeInTheDocument()

    // Bấm nhóm Một phần -> hiện đúng parse_partial kèm ngôn ngữ, pha, file:line, hướng xử lý
    await user.click(within(covSection).getByRole('button', { name: /Một phần 2/ }))
    expect(within(covSection).getByText('SyntaxError near line 42')).toBeInTheDocument()
    expect(within(covSection).getByText(/Kiểm tra dấu ngoặc ở dòng 42/)).toBeInTheDocument()
    expect(within(covSection).queryByText('Cannot parse file')).not.toBeInTheDocument()

    await user.click(within(covSection).getByRole('button', { name: /src\/broken_partial\.py:42/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/broken_partial.py', 42)

    // Bấm nhóm Chưa lập chỉ mục -> hiện unmapped_files và mở được mã
    await user.click(within(covSection).getByRole('button', { name: /Chưa lập chỉ mục 1/ }))
    await user.click(within(covSection).getByRole('button', { name: /assets\/notes\.txt/ }))
    expect(onOpenCode).toHaveBeenCalledWith('assets/notes.txt', 1)
  })

  it('G004 A03: không hiển thị % độ phủ khi candidates = 0 hoặc coverage_pct = null', () => {
    const unknownStats: GraphStats = {
      files: 3,
      nodes_by_kind: { file: 3 },
      edges_by_type: {},
      languages: { python: 3 },
      unresolved: 0,
      coverage: {
        candidates: 0,
        included: 3,
        partial: 0,
        excluded: 0,
        unindexed: 0,
        skipped: 0,
        failed: 0,
        coverage_pct: null,
        unresolved_refs: 0
      }
    }

    render(
      <ProjectOverviewTab
        projectId="p1"
        data={sampleOverview()}
        stats={unknownStats}
        onOpenCode={vi.fn()}
        onOpenTab={vi.fn()}
      />
    )

    const covSection = screen.getByRole('region', { name: 'Độ phủ lập chỉ mục' })
    expect(covSection.textContent).not.toContain('%')
  })

  it('G004 sửa P0: chấp nhận parse_errors dạng object từ engine ({ total, files: [{ error_line, detail }] }) và candidates = null', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const engineStats: GraphStats = {
      files: 4,
      nodes_by_kind: { file: 4 },
      edges_by_type: {},
      languages: { python: 4 },
      unresolved: 2,
      coverage: {
        candidates: null,
        included: 3,
        partial: 1,
        excluded: 0,
        unindexed: 0,
        skipped: 0,
        failed: 0,
        coverage_pct: null,
        unresolved_refs: 2
      },
      parse_errors: {
        total: 1,
        by_kind: { parse_partial: 1 },
        by_language: { python: 1 },
        groups: [],
        files: [
          {
            file: 'src/engine_partial.py',
            language: 'python',
            phase: 'ast',
            error_line: 19,
            location: 'src/engine_partial.py:19',
            kind: 'parse_partial',
            detail: 'Unexpected indent at line 19',
            remediation: 'Kiểm tra cú pháp tại dòng 19'
          }
        ]
      }
    }

    render(
      <ProjectOverviewTab
        projectId="p1"
        data={sampleOverview()}
        stats={engineStats}
        onOpenCode={onOpenCode}
        onOpenTab={vi.fn()}
      />
    )

    const covSection = screen.getByRole('region', { name: 'Độ phủ lập chỉ mục' })
    expect(within(covSection).getByText('Ứng viên: Chưa xác định')).toBeInTheDocument()
    expect(covSection.textContent).not.toContain('%')

    await user.click(within(covSection).getByRole('button', { name: /Một phần 1/ }))
    expect(within(covSection).getByText('Unexpected indent at line 19')).toBeInTheDocument()
    expect(within(covSection).getByText(/Kiểm tra cú pháp tại dòng 19/)).toBeInTheDocument()
    await user.click(within(covSection).getByRole('button', { name: /src\/engine_partial\.py:19/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/engine_partial.py', 19)
  })

  it('G004 sửa: reset stats/refreshError và bỏ qua stats cũ khi đổi projectId', async () => {
    let resolveP1!: (v: GraphStats) => void
    const statsFn = vi.fn()
      .mockImplementationOnce(() => new Promise<GraphStats>((res) => { resolveP1 = res }))
      .mockResolvedValueOnce({
        files: 2,
        nodes_by_kind: { file: 2 },
        edges_by_type: {},
        languages: { typescript: 2 },
        unresolved: 0,
        indexed_at: 1_700_000_200,
        stale: false,
        changed_files: 0
      })

    const prev = window.nexgraph
    Object.assign(window, {
      nexgraph: {
        graph: { stats: statsFn },
        index: { refresh: vi.fn(), onEvent: vi.fn(() => () => {}) }
      }
    })
    try {
      const view = render(
        <ProjectOverviewTab projectId="p1" data={sampleOverview()} onOpenCode={vi.fn()} onOpenTab={vi.fn()} />
      )
      view.rerender(
        <ProjectOverviewTab projectId="p2" data={sampleOverview()} onOpenCode={vi.fn()} onOpenTab={vi.fn()} />
      )
      resolveP1({
        files: 99,
        nodes_by_kind: {},
        edges_by_type: {},
        languages: {},
        unresolved: 0,
        indexed_at: 1_700_000_000,
        stale: true,
        changed_files: 3
      })
      expect(await screen.findByRole('button', { name: 'Đồ thị đồng bộ' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Đồ thị đã cũ' })).not.toBeInTheDocument()
    } finally {
      Object.assign(window, { nexgraph: prev })
    }
  })
})
