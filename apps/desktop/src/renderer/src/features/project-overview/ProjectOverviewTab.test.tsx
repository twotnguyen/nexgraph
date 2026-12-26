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
      // p2 đã đồng bộ (không hiện trùng nút "Đồ thị đồng bộ" của thanh tiêu đề Workspace),
      // và stats cũ (stale: true) của p1 tuyệt đối không được ghi đè sang p2.
      await waitFor(() => expect(statsFn).toHaveBeenCalledWith('p2'))
      expect(screen.queryByRole('button', { name: 'Đồ thị đã cũ' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Đồ thị đồng bộ' })).not.toBeInTheDocument()
    } finally {
      Object.assign(window, { nexgraph: prev })
    }
  })

  it('G005 A01: hiển thị "Chức năng chính" trước danh sách điểm vào, chỉ cập nhật detail pane khi bấm, giữ nguyên node_id dùng chung và hiện "Chưa xác định" khi thiếu cạnh DB thật', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onOpenTab = vi.fn()
    const payload = sampleOverview({
      feature_groups: [
        {
          id: 'fg-orders',
          name: 'Đặt hàng & Thanh toán',
          package: 'apps/orders',
          confidence: 'high',
          rationale: 'Gom từ route /orders và luồng thanh toán.',
          file_count: 4,
          entry_points: [
            {
              node_id: 'src/orders/orders.controller.ts::create#method',
              label: 'OrdersController.create',
              kind: 'route',
              file: 'src/orders/orders.controller.ts',
              line: 28
            },
            {
              node_id: 'src/shared/auth.guard.ts::canActivate#method',
              label: 'AuthGuard.canActivate',
              kind: 'guard',
              file: 'src/shared/auth.guard.ts',
              line: 10
            }
          ],
          flows: [
            {
              flow_id: 12,
              name: 'Flow confirmPayment',
              steps: 5,
              file: 'src/orders/orders.service.ts',
              line: 85
            }
          ],
          tables: [
            {
              id: 1,
              full_name: 'public.orders',
              ops: ['SELECT', 'UPDATE'],
              source_file: 'src/orders/orders.repo.ts',
              line: 40
            }
          ],
          cross_references: [
            {
              group_id: 'fg-users',
              group_name: 'Quản lý người dùng',
              shared_node_ids: ['src/shared/auth.guard.ts::canActivate#method']
            }
          ]
        },
        {
          id: 'fg-users',
          name: 'Quản lý người dùng',
          package: 'apps/users',
          confidence: 'medium',
          rationale: 'Gom từ endpoint /users.',
          entry_points: [
            {
              node_id: 'src/shared/auth.guard.ts::canActivate#method',
              label: 'AuthGuard.canActivate',
              kind: 'guard',
              file: 'src/shared/auth.guard.ts',
              line: 10
            }
          ],
          tables: [],
          cross_references: [
            {
              group_id: 'fg-orders',
              group_name: 'Đặt hàng & Thanh toán',
              shared_node_ids: ['src/shared/auth.guard.ts::canActivate#method']
            }
          ]
        }
      ]
    } as Partial<ProjectOverviewData>)

    render(
      <ProjectOverviewTab
        projectId="p1"
        data={payload}
        onOpenCode={onOpenCode}
        onOpenTab={onOpenTab}
      />
    )

    const featuresRegion = screen.getByRole('region', { name: 'Chức năng chính' })
    const startHereRegion = screen.getByRole('region', { name: 'Bắt đầu đọc từ đâu' })
    expect(
      Boolean(featuresRegion.compareDocumentPosition(startHereRegion) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true)

    const detail = within(featuresRegion).getByRole('region', { name: 'Chi tiết chức năng' })
    expect(within(detail).getByText('public.orders')).toBeInTheDocument()
    expect(within(detail).getByText('SELECT, UPDATE')).toBeInTheDocument()
    expect(within(detail).getAllByText('src/shared/auth.guard.ts::canActivate#method').length).toBeGreaterThanOrEqual(2)

    // Bấm sang card chức năng thứ 2 -> chỉ cập nhật detail pane, giữ nguyên canonical node_id dùng chung và hiện DB "Chưa xác định"
    const cardsList = within(featuresRegion).getByRole('list', { name: 'Danh sách chức năng chính' })
    await user.click(within(cardsList).getByRole('button', { name: /Quản lý người dùng/ }))
    expect(onOpenTab).not.toHaveBeenCalled()
    expect(within(detail).getByText('Gom từ endpoint /users.')).toBeInTheDocument()
    expect(within(detail).getAllByText('Chưa xác định').length).toBeGreaterThanOrEqual(2)
    const sharedNodes = within(detail).getAllByText('src/shared/auth.guard.ts::canActivate#method')
    expect(sharedNodes.length).toBeGreaterThanOrEqual(1)

    await user.click(within(detail).getByRole('button', { name: /src\/shared\/auth\.guard\.ts:10/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/shared/auth.guard.ts', 10)
  })

  it('G005 A01: khi vắng feature_groups, hiển thị fallback ungroupedOverview với tệp đã quét và cạnh liên tệp bấm mở mã được', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const payload = sampleOverview({
      project_type: 'library',
      entry_points: [],
      central_files: [],
      feature_groups: [],
      ungrouped_overview: {
        reason: 'Thư viện không có route; hiển thị tệp công khai và cạnh phụ thuộc thật.',
        files: [
          { file: 'src/index.ts', language: 'TypeScript', loc: 120, symbols: 6, degree: 4 },
          { file: 'src/parser.ts', language: 'TypeScript', loc: 240, symbols: 9, degree: 3 }
        ],
        edges: [
          { source_file: 'src/index.ts', target_file: 'src/parser.ts', types: ['IMPORTS', 'CALLS'], count: 3, line: 4 }
        ]
      }
    } as Partial<ProjectOverviewData>)

    render(
      <ProjectOverviewTab
        projectId="p1"
        data={payload}
        onOpenCode={onOpenCode}
        onOpenTab={vi.fn()}
      />
    )

    const ungrouped = screen.getByRole('region', { name: /ungroupedOverview/ })
    expect(within(ungrouped).getByText(/Thư viện không có route/)).toBeInTheDocument()
    expect(within(ungrouped).getByText('IMPORTS, CALLS (3)')).toBeInTheDocument()

    const fileButtons = within(ungrouped).getAllByRole('button', { name: /src\/index\.ts/ })
    await user.click(fileButtons[0])
    expect(onOpenCode).toHaveBeenCalledWith('src/index.ts', 1)

    const parserButtons = within(ungrouped).getAllByRole('button', { name: /src\/parser\.ts/ })
    await user.click(parserButtons[0])
    expect(onOpenCode).toHaveBeenCalledWith('src/parser.ts', 1)
  })

  it('G005 A02: bộ chọn mục tiêu "Bắt đầu đọc" (Học / Tìm lỗi / Sửa mã) đổi thứ tự và lý do mà không đổi ID gốc, hỗ trợ topoOrder fallback', async () => {
    const user = userEvent.setup()
    const payload = sampleOverview({
      reading_orders: {
        learn: {
          rationale: 'Đọc từ điểm vào chính xuống service.',
          items: [
            { node_id: 'id:bootstrap', label: 'bootstrap', kind: 'main', file: 'src/main.ts', line: 12 }
          ]
        },
        debug: {
          rationale: 'Kiểm tra điểm lỗi ở parser trước.',
          items: [
            { node_id: 'id:parser', label: 'parseOrder', kind: 'function', file: 'src/parser.ts', line: 44, rationale: 'Có lỗi parse_partial' }
          ]
        },
        modify: {
          rationale: 'Đọc nơi có test và nhiều caller.',
          items: [
            { node_id: 'id:bootstrap', label: 'bootstrap', kind: 'main', file: 'src/main.ts', line: 12, rationale: 'Được 8 nơi gọi' }
          ]
        }
      }
    } as Partial<ProjectOverviewData>)

    render(
      <ProjectOverviewTab
        projectId="p1"
        data={payload}
        onOpenCode={vi.fn()}
        onOpenTab={vi.fn()}
      />
    )

    const startRegion = screen.getByRole('region', { name: 'Bắt đầu đọc từ đâu' })
    expect(within(startRegion).getByText('Đọc từ điểm vào chính xuống service.')).toBeInTheDocument()
    const firstItemLearn = within(startRegion).getByText('bootstrap').closest('li')
    expect(firstItemLearn).toHaveAttribute('data-node-id', 'id:bootstrap')

    await user.click(within(startRegion).getByRole('button', { name: 'Tìm lỗi' }))
    expect(within(startRegion).getByText('Kiểm tra điểm lỗi ở parser trước.')).toBeInTheDocument()
    expect(within(startRegion).getByText('parseOrder')).toBeInTheDocument()

    await user.click(within(startRegion).getByRole('button', { name: 'Sửa mã' }))
    expect(within(startRegion).getByText('Đọc nơi có test và nhiều caller.')).toBeInTheDocument()
    const itemModify = within(startRegion).getByText('bootstrap').closest('li')
    expect(itemModify).toHaveAttribute('data-node-id', 'id:bootstrap')

    // Kiểm tra topoOrder fallback khi không có reading_orders
    const topoOrder = vi.fn(async (_pid: string, order: 'execution' | 'build') => ({
      order,
      items: [
        { id: 'topo:core', label: order === 'build' ? 'CoreUtil' : 'AppEntry', kind: 'file', file: 'src/core.ts', depth: 0, in_cycle: false, scc_id: null }
      ],
      total: 1,
      truncated: false,
      scc_count: 0
    }))
    const prev = window.nexgraph
    Object.assign(window, { nexgraph: { graph: { topoOrder } } })
    try {
      render(
        <ProjectOverviewTab
          projectId="p2"
          data={sampleOverview()}
          onOpenCode={vi.fn()}
          onOpenTab={vi.fn()}
        />
      )
      await waitFor(() => expect(topoOrder).toHaveBeenCalledWith('p2', 'execution', 24, { goal: 'learn' }))
      expect(await screen.findByText('AppEntry')).toBeInTheDocument()
      const s2 = screen.getAllByRole('region', { name: 'Bắt đầu đọc từ đâu' })[1]
      await user.click(within(s2).getByRole('button', { name: 'Sửa mã' }))
      await waitFor(() => expect(topoOrder).toHaveBeenCalledWith('p2', 'build', 24, { goal: 'modify' }))
      const coreItem = (await within(s2).findByText('CoreUtil')).closest('li')
      expect(coreItem).toHaveAttribute('data-node-id', 'topo:core')
    } finally {
      Object.assign(window, { nexgraph: prev })
    }
  })

  it('đọc FeatureGroup.flow_ids thành mục Luồng bấm mở được và hiển thị lỗi khi topoOrder thất bại', async () => {
    const user = userEvent.setup()
    const onCrossLink = vi.fn()
    const topoOrder = vi.fn(async () => {
      throw new Error('topo service unavailable')
    })
    const prev = window.nexgraph
    Object.assign(window, { nexgraph: { graph: { topoOrder } } })
    try {
      const data = {
        ...sampleOverview(),
        feature_groups: [
          {
            id: 'fg-payments',
            name: 'Thanh toán',
            flow_ids: [11, 12],
            entry_points: [{ label: 'pay()', file: 'src/pay.ts', line: 10 }]
          }
        ]
      } as ProjectOverviewData

      render(
        <ProjectOverviewTab
          projectId="p-flow-ids"
          data={data}
          onOpenCode={vi.fn()}
          onOpenTab={vi.fn()}
          onCrossLink={onCrossLink}
        />
      )

      const detail = screen.getByRole('region', { name: 'Chi tiết chức năng' })
      expect(within(detail).getByText('Luồng #11')).toBeInTheDocument()
      expect(within(detail).getByText('Luồng #12')).toBeInTheDocument()
      const openBtns = within(detail).getAllByRole('button', { name: 'Mở Luồng' })
      expect(openBtns).toHaveLength(2)

      await user.click(openBtns[0])
      expect(onCrossLink).toHaveBeenCalledWith('flows', { kind: 'flow', id: '11', label: 'Luồng #11' })

      const startRegion = screen.getByRole('region', { name: 'Bắt đầu đọc từ đâu' })
      expect(await within(startRegion).findByRole('alert')).toHaveTextContent(/topo service unavailable/i)
    } finally {
      Object.assign(window, { nexgraph: prev })
    }
  })

  it('B01-02 & B01-04: kho trống hiện emptyGuide (không chấm điểm sức khoẻ), dịch trạng thái "empty" và không trùng React key khi route lặp node_id', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const emptyData = {
        project_id: 'p-empty',
        project_name: 'empty-project',
        metrics: { files: 0, loc: 0, functions: 0, routes: 0, tables: 0, screens: 0, tests: 0, health_score: 94, health_grade: 'A' },
        languages: [],
        entry_points: [],
        central_files: [],
        preview_cards: [{ id: 'api', title: 'API', status: 'empty' }]
      } as unknown as ProjectOverviewData
      const emptyStats = {
        files: 0,
        nodes_by_kind: {},
        edges_by_type: {},
        coverage: { candidates: 0, included: 0, partial: 0, excluded: 0, unindexed: 0, skipped: 0, failed: 0, coverage_pct: null, unresolved_refs: 0 }
      } as unknown as Parameters<typeof ProjectOverviewTab>[0]['stats']

      const { rerender } = render(
        <ProjectOverviewTab projectId="p-empty" data={emptyData} stats={emptyStats} onOpenCode={vi.fn()} onOpenTab={vi.fn()} />
      )
      expect(screen.getByText('Chưa có hồ sơ tổng quan dự án')).toBeInTheDocument()
      expect(screen.queryByText(/94\/100/)).toBeNull()

      const dupRoutesData = {
        project_id: 'p-dup',
        project_name: 'TravelConnectVN',
        metrics: { files: 10, loc: 500, functions: 20, routes: 2, tables: 0, screens: 0, tests: 0 },
        languages: [{ language: 'typescript', files: 10, loc: 500 }],
        entry_points: [],
        central_files: [],
        preview_cards: [{ id: 'database', title: 'Cơ sở dữ liệu', status: 'empty' }],
        feature_groups: [
          {
            id: 'fg-acc',
            name: 'Accommodations',
            routes: [
              { node_id: 'acc#route', method: 'GET', path: '/accommodations', file: 'acc.ts', line: 10 },
              { node_id: 'acc#route', method: 'GET', path: '/accommodations', file: 'acc.ts', line: 20 }
            ]
          }
        ]
      } as unknown as ProjectOverviewData

      rerender(<ProjectOverviewTab projectId="p-dup" data={dupRoutesData} onOpenCode={vi.fn()} onOpenTab={vi.fn()} />)
      expect(screen.getByText('Trống')).toBeInTheDocument()
      expect(screen.queryByText('empty')).toBeNull()
      const dupWarnings = errSpy.mock.calls.filter((args) => args.some((a) => typeof a === 'string' && a.includes('same key')))
      expect(dupWarnings).toEqual([])
    } finally {
      errSpy.mockRestore()
    }
  })
})
