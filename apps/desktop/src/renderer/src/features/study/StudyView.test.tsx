// @vitest-environment jsdom
import type { MemoryRecall } from '@nexgraph/contracts/graph-types'
import type { StudyNavigationState, StudyPlanData } from '@nexgraph/contracts/m4-views'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useRef, useState } from 'react'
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

  it('G005 H01: học từng bước theo vùng mã của chức năng ngoại tuyến, mở đúng dải dòng, quay lại đúng bước và reset chỉ số khi đổi mục tiêu', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onOpenNode = vi.fn()
    const dataWithLessons: StudyPlanData = {
      understood_pct: 0,
      stages: [],
      glossary: [],
      feature_lessons: [
        {
          id: 'lesson-orders-learn',
          feature_id: 'fg-orders',
          title: 'Luồng xác nhận thanh toán',
          goal: 'learn',
          rationale: 'Đọc từ controller qua service.',
          steps: [
            {
              step: 1,
              node_id: 'src/orders/orders.controller.ts::confirmPayment#method',
              label: 'confirmPayment (Controller)',
              file: 'src/orders/orders.controller.ts',
              line_start: 31,
              line_end: 39,
              purpose: 'Tiếp nhận POST /:id/confirm-payment',
              return_anchor: { feature_id: 'fg-orders', step: 1, file: 'src/orders/orders.controller.ts', line: 31 }
            },
            {
              step: 2,
              node_id: 'src/orders/orders.service.ts::confirmPayment#method',
              label: 'confirmPayment (Service)',
              file: 'src/orders/orders.service.ts',
              line_start: 85,
              line_end: 130,
              purpose: 'Kiểm tra idempotency và lưu đơn hàng',
              return_anchor: { feature_id: 'fg-orders', step: 2, file: 'src/orders/orders.service.ts', line: 85 }
            }
          ]
        },
        {
          id: 'lesson-orders-debug',
          feature_id: 'fg-orders',
          title: 'Gỡ lỗi xác nhận thanh toán',
          goal: 'debug',
          rationale: 'Kiểm tra nhánh trả về sớm và lưu DB.',
          steps: [
            {
              step: 1,
              node_id: 'src/orders/orders.service.ts::guardIdempotency#method',
              label: 'Idempotency guard',
              file: 'src/orders/orders.service.ts',
              line_start: 95,
              line_end: 98,
              purpose: 'Nhánh thoát sớm khi đơn đã thanh toán',
              return_anchor: 'fg-orders:debug#1'
            },
            {
              step: 2,
              node_id: 'src/orders/orders.service.spec.ts::idempotencyTest#test',
              label: 'Idempotency spec',
              file: 'src/orders/orders.service.spec.ts',
              line_start: 164,
              line_end: 180,
              purpose: 'Kiểm chứng idempotency lần gọi 2',
              return_anchor: 'fg-orders:debug#2'
            }
          ]
        }
      ]
    } as StudyPlanData

    render(
      <StudyView
        projectId="p1"
        data={dataWithLessons}
        onOpenCode={onOpenCode}
        onOpenNode={onOpenNode}
      />
    )

    // Tự mở tab Bài học chức năng khi stages rỗng, hoạt động offline không cần Nex
    const section = screen.getByRole('region', { name: /Bài học theo chức năng/ })
    expect(within(section).getByText('· 1/2')).toBeInTheDocument()

    // Sang bước 2 của mục tiêu Học và mở mã đúng dải dòng 85-130
    await user.click(within(section).getByRole('button', { name: 'Bước sau' }))
    expect(within(section).getByText('· 2/2')).toBeInTheDocument()
    await user.click(within(section).getByRole('button', { name: /Mở mã nguồn \(src\/orders\/orders\.service\.ts:85–130\)/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/orders/orders.service.ts', 85, 130)

    // Đổi sang mục tiêu Tìm lỗi -> phải reset chỉ số bước về 1/2 (không mang chỉ số bước 2 sang danh sách mục tiêu khác)
    await user.click(within(section).getByRole('button', { name: 'Tìm lỗi' }))
    expect(within(section).getByText('· 1/2')).toBeInTheDocument()
    expect(within(section).getAllByText('Nhánh thoát sớm khi đơn đã thanh toán').length).toBeGreaterThanOrEqual(1)

    // Bấm "Quay lại bước học" -> quay về đúng mục tiêu Học và đúng bước 2 đã neo
    await user.click(within(section).getByRole('button', { name: 'Quay lại bước học' }))
    expect(within(section).getByText('· 2/2')).toBeInTheDocument()
    expect(within(section).getByText(/Đã quay lại đúng bước 2/)).toBeInTheDocument()

    // Không chứa các tính năng G017 ngoài phạm vi (lộ trình lưu/wiki)
    expect(within(section).queryByRole('button', { name: /Lưu lộ trình|Tạo wiki/i })).not.toBeInTheDocument()
  })

  it('G005 H01: vô hiệu hoá nút mục tiêu chưa có bài học riêng thay vì hiển thị nhầm bài học learn', () => {
    const singleGoalData: StudyPlanData = {
      understood_pct: 0,
      stages: [],
      glossary: [],
      feature_lessons: [
        {
          id: 'lesson-only-learn',
          feature_id: 'fg-auth',
          title: 'Xác thực người dùng',
          goal: 'learn',
          by_goal: {
            learn: [
              {
                step: 1,
                label: 'loginHandler',
                file: 'src/auth.ts',
                line_start: 10,
                line_end: 20,
                purpose: 'Nhận yêu cầu đăng nhập'
              }
            ]
          }
        }
      ]
    } as StudyPlanData

    render(
      <StudyView
        projectId="p1"
        data={singleGoalData}
        onOpenCode={vi.fn()}
        onOpenNode={vi.fn()}
      />
    )

    const goalsGroup = screen.getByRole('group', { name: 'Mục tiêu bài học' })
    expect(within(goalsGroup).getByRole('button', { name: 'Học' })).toBeEnabled()
    expect(within(goalsGroup).getByRole('button', { name: 'Tìm lỗi' })).toBeDisabled()
    expect(within(goalsGroup).getByRole('button', { name: 'Sửa mã' })).toBeDisabled()
  })

  it('G005 H01 unmount/remount: giữ subView=lessons, feature, goal, bước học và Quay lại bước học khi chuyển sang Monaco rồi quay lại; reset khi đổi projectId', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const mixedData: StudyPlanData = {
      ...sampleStudy(),
      feature_lessons: [
        {
          id: 'lesson-orders',
          feature_id: 'fg-orders',
          title: 'Đặt hàng',
          goal: 'learn',
          by_goal: {
            learn: [
              {
                step: 1,
                label: 'ordersInit',
                file: 'src/orders.ts',
                line_start: 1,
                line_end: 10,
                purpose: 'Khởi tạo đơn'
              }
            ]
          }
        },
        {
          id: 'lesson-payments',
          feature_id: 'fg-payments',
          title: 'Thanh toán',
          goal: 'learn',
          by_goal: {
            learn: [
              {
                step: 1,
                label: 'payLearn',
                file: 'src/pay.ts',
                line_start: 5,
                line_end: 15,
                purpose: 'Luồng thanh toán cơ bản'
              }
            ],
            debug: [
              {
                step: 1,
                label: 'payGuard',
                file: 'src/pay.ts',
                line_start: 20,
                line_end: 28,
                purpose: 'Kiểm tra chữ ký webhook'
              },
              {
                step: 2,
                label: 'payCommit',
                file: 'src/pay.ts',
                line_start: 40,
                line_end: 55,
                purpose: 'Ghi giao dịch thanh toán'
              }
            ]
          }
        }
      ]
    }

    const initialNav = (): StudyNavigationState => ({
      subView: 'stages',
      selectedStageId: null,
      selectedFeatureKey: null,
      lessonGoal: 'learn',
      lessonStepIndex: 0,
      lessonReturnState: null
    })

    function WorkspaceStudyHarness({ pid, showStudy }: { pid: string; showStudy: boolean }) {
      const [nav, setNav] = useState<StudyNavigationState>(initialNav)
      const prevPid = useRef(pid)
      useEffect(() => {
        if (prevPid.current === pid) return
        prevPid.current = pid
        setNav(initialNav())
      }, [pid])
      if (!showStudy) return <div data-testid="monaco-tab">Monaco editor</div>
      return (
        <StudyView
          projectId={pid}
          data={mixedData}
          navigationState={nav}
          onNavigationStateChange={setNav}
          onOpenCode={onOpenCode}
          onOpenNode={vi.fn()}
        />
      )
    }

    const view = render(<WorkspaceStudyHarness pid="p1" showStudy />)
    // Chuyển sang Bài học chức năng -> chọn Thanh toán -> Tìm lỗi -> bước 2 -> Mở mã nguồn
    await user.click(screen.getByRole('tab', { name: /Bài học chức năng/ }))
    const lessonsSection = screen.getByRole('region', { name: /Bài học theo chức năng/ })
    await user.click(within(lessonsSection).getByRole('button', { name: /Thanh toán/ }))
    await user.click(within(lessonsSection).getByRole('button', { name: 'Tìm lỗi' }))
    await user.click(within(lessonsSection).getByRole('button', { name: 'Bước sau' }))
    expect(within(lessonsSection).getByText('· 2/2')).toBeInTheDocument()

    await user.click(within(lessonsSection).getByRole('button', { name: /Mở mã nguồn \(src\/pay\.ts:40–55\)/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/pay.ts', 40, 55)

    // Giả lập chuyển sang tab Monaco (unmount StudyView), rồi quay lại tab Học dự án (remount StudyView)
    view.rerender(<WorkspaceStudyHarness pid="p1" showStudy={false} />)
    expect(screen.getByTestId('monaco-tab')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /Bài học theo chức năng/ })).not.toBeInTheDocument()

    view.rerender(<WorkspaceStudyHarness pid="p1" showStudy />)
    expect(screen.getByRole('tab', { name: /Bài học chức năng/ })).toHaveAttribute('aria-selected', 'true')
    const remounted = screen.getByRole('region', { name: /Bài học theo chức năng/ })
    expect(within(remounted).getByRole('button', { name: /Thanh toán/ })).toHaveAttribute('aria-pressed', 'true')
    expect(within(remounted).getByRole('button', { name: 'Tìm lỗi' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(remounted).getByText('· 2/2')).toBeInTheDocument()
    expect(within(remounted).getByRole('button', { name: 'Quay lại bước học' })).toBeInTheDocument()

    // Bấm "Quay lại bước học" -> giữ đúng bước 2 và xoá lessonReturnState
    await user.click(within(remounted).getByRole('button', { name: 'Quay lại bước học' }))
    expect(within(remounted).getByText('· 2/2')).toBeInTheDocument()
    expect(within(remounted).getByText(/Đã quay lại đúng bước 2/)).toBeInTheDocument()
    expect(within(remounted).queryByRole('button', { name: 'Quay lại bước học' })).not.toBeInTheDocument()

    // Đổi projectId -> reset toàn bộ state lifted về mặc định ('stages')
    view.rerender(<WorkspaceStudyHarness pid="p2" showStudy />)
    expect(screen.getByRole('tab', { name: /Lộ trình & Quiz/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('region', { name: /Bài học theo chức năng/ })).not.toBeInTheDocument()
  })
})
