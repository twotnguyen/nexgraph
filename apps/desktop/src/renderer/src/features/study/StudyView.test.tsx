// @vitest-environment jsdom
import type { MemoryRecall } from '@nexgraph/contracts/graph-types'
import type { StudyPlanData } from '@nexgraph/contracts/m4-views'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  StudyView,
  buildStudyCsv,
  buildStudyMarkdown,
  buildStudySvg
} from './StudyView'

function sampleStudy(): StudyPlanData {
  return {
    project_id: 'p1',
    project_name: 'demo',
    understood_pct: 50,
    stages_total: 2,
    stages_done: 1,
    stages: [
      {
        id: 'stage-overview',
        order: 1,
        title: 'Tổng quan & Điểm vào',
        description: 'Nắm các điểm vào chính của hệ thống.',
        status: 'da_hieu',
        quiz_score: 100,
        estimated_minutes: 5,
        focus_nodes: [
          {
            id: 'src/main.ts::bootstrap#function',
            label: 'bootstrap',
            kind: 'function',
            file: 'src/main.ts',
            line: 12,
            summary: 'Khởi động ứng dụng NestJS'
          }
        ],
        quizzes: [
          {
            id: 'q1',
            question: 'Hàm nào khởi động ứng dụng?',
            choices: ['bootstrap', 'login', 'migrate', 'shutdown'],
            correct_index: 0,
            explanation: 'bootstrap() tạo app và lắng nghe cổng HTTP.',
            file: 'src/main.ts',
            line: 12
          }
        ]
      },
      {
        id: 'stage-data',
        order: 2,
        title: 'Tầng Dữ liệu',
        description: 'Tìm hiểu các bảng và repository chính.',
        status: 'chua_hoc',
        estimated_minutes: 8,
        focus_nodes: [
          {
            id: 'src/orders/order.repo.ts::OrderRepo#class',
            label: 'OrderRepo',
            kind: 'class',
            file: 'src/orders/order.repo.ts',
            line: 7,
            summary: 'Quản lý bảng orders'
          }
        ],
        quizzes: [
          {
            id: 'q2',
            question: 'Class nào chịu trách nhiệm truy vấn bảng orders?',
            choices: ['AuthGuard', 'OrderRepo', 'RouterModule', 'HealthController'],
            correct_index: 1,
            explanation: 'OrderRepo thực hiện các truy vấn SELECT/INSERT lên bảng orders.',
            file: 'src/orders/order.repo.ts',
            line: 7
          }
        ]
      }
    ],
    glossary: [
      {
        id: 'g1',
        term: 'OrderRepo',
        kind: 'class',
        summary: 'Repository quản lý đơn hàng và thanh toán.',
        file: 'src/orders/order.repo.ts',
        line: 7
      },
      {
        id: 'g2',
        term: 'orders',
        kind: 'table',
        summary: 'Bảng lưu thông tin đơn hàng người dùng.',
        file: 'migrations/001_init.sql',
        line: 22
      }
    ],
    confidence: 'EXTRACTED'
  }
}

describe('StudyView', () => {
  it('hiển thị EmptyStateGuide khi dự án chưa có chặng học hay thuật ngữ', () => {
    const empty: StudyPlanData = {
      understood_pct: 0,
      stages: [],
      glossary: []
    }
    render(<StudyView projectId="p1" data={empty} onOpenCode={vi.fn()} />)
    expect(screen.getByRole('heading', { name: 'Chưa có dữ liệu lộ trình học' })).toBeInTheDocument()
  })

  it('cập nhật tiến độ "Đã hiểu x%" và trạng thái chặng học khi người dùng đánh dấu hoàn thành', async () => {
    const user = userEvent.setup()
    const onUpdateProgress = vi.fn(async (_pid, input) => ({
      stage_id: input.stage_id,
      status: input.status,
      understood_pct: input.status === 'da_hieu' ? 100 : 50,
      updated_at: Date.now()
    }))

    render(
      <StudyView
        projectId="p1"
        data={sampleStudy()}
        onUpdateProgress={onUpdateProgress}
        onOpenCode={vi.fn()}
      />
    )

    expect(screen.getByText('Đã hiểu 50%')).toBeInTheDocument()
    const stageGroup = screen.getByRole('group', { name: /Trạng thái chặng Tầng Dữ liệu/ })
    await user.click(within(stageGroup).getByRole('button', { name: 'Đã hiểu' }))

    expect(onUpdateProgress).toHaveBeenCalledWith('p1', {
      stage_id: 'stage-data',
      status: 'da_hieu'
    })
    expect(screen.getByText('Đã hiểu 100%')).toBeInTheDocument()
  })

  it('trả lời Quiz cho phản hồi tức thì, mở mã nguồn bằng chứng và gọi Ask Nex ở chế độ hỏi mở', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onAskNex = vi.fn()
    const onUpdateProgress = vi.fn()

    render(
      <StudyView
        projectId="p1"
        data={sampleStudy()}
        onUpdateProgress={onUpdateProgress}
        onOpenCode={onOpenCode}
        onAskNex={onAskNex}
      />
    )

    // Default active stage is first incomplete stage: stage-data
    expect(screen.getByText(/Class nào chịu trách nhiệm truy vấn bảng orders/)).toBeInTheDocument()

    // Click wrong choice first -> instant feedback
    await user.click(screen.getByRole('radio', { name: /AuthGuard/ }))
    expect(screen.getByText('Chưa đúng.')).toBeInTheDocument()

    // Click correct choice -> instant feedback + evidence + persists score
    await user.click(screen.getByRole('radio', { name: /OrderRepo/ }))
    expect(screen.getByText('Chính xác!')).toBeInTheDocument()
    expect(onUpdateProgress).toHaveBeenCalledWith('p1', {
      stage_id: 'stage-data',
      status: 'dang_hoc',
      quiz_score: 100
    })

    // Click evidence link in quiz feedback
    const feedback = screen.getByRole('status')
    await user.click(within(feedback).getByRole('button', { name: /order\.repo\.ts/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/orders/order.repo.ts', 7)

    // Ask Nex open question button
    await user.click(screen.getByRole('button', { name: /Hỏi Nex đặt thêm câu hỏi mở/ }))
    expect(onAskNex).toHaveBeenCalledWith(
      expect.objectContaining({
        viewId: 'study',
        filters: expect.objectContaining({ mode: 'ask', stageId: 'stage-data' })
      })
    )
  })

  it('tải và thêm ghi chú nút vào ký ức ky_uc', async () => {
    const user = userEvent.setup()
    const loadNotes = vi.fn(
      async (): Promise<MemoryRecall> => ({
        memories: [
          {
            id: 11,
            kind: 'lesson',
            text: 'OrderRepo tách biệt transaction đọc/ghi.',
            node_ids: ['src/orders/order.repo.ts::OrderRepo#class'],
            missing_node_ids: [],
            outcome: null,
            created_at: 1_760_000_000,
            source: 'nguoi_dung'
          }
        ]
      })
    )
    const addNote = vi.fn(async () => ({ id: 12, created: true }))

    render(
      <StudyView
        projectId="p1"
        data={sampleStudy()}
        loadNotes={loadNotes}
        addNote={addNote}
        onOpenCode={vi.fn()}
      />
    )

    expect(await screen.findByText('OrderRepo tách biệt transaction đọc/ghi.')).toBeInTheDocument()
    expect(loadNotes).toHaveBeenCalledWith('p1', 'src/orders/order.repo.ts::OrderRepo#class')

    await user.type(screen.getByRole('textbox', { name: /Nội dung ghi chú học tập/ }), 'Cần chú ý khoá ngoại tới users')
    await user.click(screen.getByRole('button', { name: 'Lưu ghi chú' }))

    expect(addNote).toHaveBeenCalledWith(
      'p1',
      'lesson',
      'Cần chú ý khoá ngoại tới users',
      ['src/orders/order.repo.ts::OrderRepo#class']
    )
  })

  it('Bảng thuật ngữ tìm kiếm, lọc theo loại và mở tệp nguồn', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const data = sampleStudy()
    render(<StudyView projectId="p1" data={data} onOpenCode={onOpenCode} />)

    await user.click(screen.getByRole('tab', { name: /Bảng thuật ngữ/ }))
    const region = screen.getByRole('region', { name: 'Bảng thuật ngữ' })
    expect(within(region).getByText('OrderRepo')).toBeInTheDocument()
    expect(within(region).getByText('orders')).toBeInTheDocument()

    // Filter by kind = table
    await user.click(within(region).getByRole('button', { name: 'Bảng DB' }))
    expect(within(region).getByText('orders')).toBeInTheDocument()
    expect(within(region).queryByText('OrderRepo')).not.toBeInTheDocument()

    // Reset filter and search
    await user.click(within(region).getByRole('button', { name: /Tất cả/ }))
    await user.type(within(region).getByRole('searchbox'), 'OrderRepo')
    expect(within(region).getByText('OrderRepo')).toBeInTheDocument()
    expect(within(region).queryByText('orders')).not.toBeInTheDocument()

    await user.click(within(region).getByRole('button', { name: /order\.repo\.ts/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/orders/order.repo.ts', 7)

    expect(buildStudyMarkdown(data)).toContain('Đã hiểu 50%')
    expect(buildStudyCsv(data)).toContain('glossary,g1,OrderRepo,class')
    expect(buildStudySvg(data)).toContain('<svg')
  })

  it('không truyền node_id giả khi thiếu node_id thật: mở mã nguồn và lưu ghi chú với node_ids rỗng', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onOpenNode = vi.fn()
    const addNote = vi.fn(async () => ({ id: 20, created: true }))
    const loadNotes = vi.fn(async (): Promise<MemoryRecall> => ({ memories: [] }))

    const data: StudyPlanData = {
      understood_pct: 0,
      stages: [
        {
          id: 'du_lieu',
          order: 4,
          title: 'Dữ liệu & Lược đồ',
          description: 'Các bảng dữ liệu chưa gắn nút đồ thị.',
          status: 'chua_hoc',
          focus_nodes: [
            {
              label: 'public.invoices',
              kind: 'table',
              file: 'migrations/002_invoices.sql',
              line: 14,
              node_id: null
            } as unknown as StudyPlanData['stages'][number]['focus_nodes'] extends (infer U)[] | undefined ? U : never
          ],
          quizzes: []
        }
      ],
      glossary: []
    }

    render(
      <StudyView
        projectId="p1"
        data={data}
        loadNotes={loadNotes}
        addNote={addNote}
        onOpenCode={onOpenCode}
        onOpenNode={onOpenNode}
      />
    )

    expect(loadNotes).toHaveBeenCalledWith('p1', undefined)
    await user.click(screen.getByRole('button', { name: 'public.invoices' }))
    expect(onOpenNode).not.toHaveBeenCalled()
    expect(onOpenCode).toHaveBeenCalledWith('migrations/002_invoices.sql', 14)

    await user.type(screen.getByRole('textbox', { name: /Nội dung ghi chú học tập/ }), 'Ghi chú không neo nút')
    await user.click(screen.getByRole('button', { name: 'Lưu ghi chú' }))
    expect(addNote).toHaveBeenCalledWith('p1', 'lesson', 'Ghi chú không neo nút', [])
  })
})
