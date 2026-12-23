// @vitest-environment jsdom
import type { ProjectOverviewData } from '@nexgraph/contracts/overview-api'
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
})
