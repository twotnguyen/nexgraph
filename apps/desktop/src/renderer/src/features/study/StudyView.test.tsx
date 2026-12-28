// @vitest-environment jsdom
import type { MemoryRecall } from '@nexgraph/contracts/graph-types'
import type { StudyNavigationState, StudyPlanData } from '@nexgraph/contracts/m4-views'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setPlatformOverrideForTest } from '../../shared/lib/commands'
import {
  StudyView,
  buildStudyCsv,
  buildStudyMarkdown,
  buildStudySvg,
  formatGlossarySummary
} from './StudyView'

afterEach(() => {
  setPlatformOverrideForTest(null)
})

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

  it('G017 H04: thử thách săn hành vi che tên symbol khỏi text/tooltip/aria-label/hint1, mở gợi ý từng mức và tạm ngừng chấm khi đổi revision', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onAskNex = vi.fn()
    const dataWithChallenges = {
      ...sampleStudy(),
      source_revision: 'rev:1:abc',
      challenges: [
        {
          id: 'ch-route-1',
          evidence_kind: 'route' as const,
          title: 'Săn hành vi từ Route / Endpoint',
          prompt: 'Thành phần nào xử lý trực tiếp route HTTP `POST /checkout`?',
          tooltip: 'Thử thách hành vi (route) — xác định thành phần xử lý qua bằng chứng',
          aria_label: 'Săn hành vi từ Route / Endpoint: Route POST /checkout',
          evidence_clue: 'Route POST /checkout',
          hints: [
            { level: 1, text: 'Gợi ý hành vi (route): Route `POST /checkout`' },
            { level: 2, text: 'Tìm function trong `src/routes/`.' },
            { level: 3, text: 'Mở `src/routes/checkout.ts` quanh dòng 42.' }
          ],
          choices: [
            { node_id: 'src/routes/checkout.ts::secretChargeHandler#function', blind_label: 'Ứng viên A', clue: 'Ứng viên A · function tại `src/routes/` (dòng 42)' },
            { node_id: 'src/routes/health.ts::ping#function', blind_label: 'Ứng viên B', clue: 'Ứng viên B · function tại `src/routes/` (dòng 5)' }
          ],
          answer_node_id: 'src/routes/checkout.ts::secretChargeHandler#function',
          answer_label: 'secretChargeHandler',
          answer_file: 'src/routes/checkout.ts',
          answer_line: 42,
          explanation: '`secretChargeHandler` xử lý route POST /checkout.',
          source_revision: 'rev:1:abc',
          has_sufficient_evidence: true
        }
      ]
    }

    const view = render(
      <StudyView
        projectId="p1"
        data={dataWithChallenges}
        currentSourceRevision="rev:1:abc"
        onOpenCode={onOpenCode}
        onAskNex={onAskNex}
      />
    )

    await user.click(screen.getByRole('tab', { name: /Thử thách/ }))
    const region = screen.getByRole('region', { name: 'Thử thách săn hành vi' })

    // Trước khi mở đáp án: tên symbol đáp án `secretChargeHandler` KHÔNG được xuất hiện ở text, title hay aria-label!
    expect(region.textContent).not.toContain('secretChargeHandler')
    const allAttrs = Array.from(region.querySelectorAll('[title], [aria-label]'))
      .flatMap((el) => [el.getAttribute('title') ?? '', el.getAttribute('aria-label') ?? ''])
      .join(' ')
    expect(allAttrs).not.toContain('secretChargeHandler')
    expect(within(region).getByText('Gợi ý hành vi (route): Route `POST /checkout`')).toBeInTheDocument()

    // Mở gợi ý mức 3 & hỏi Nex gợi ý không lộ đáp án
    await user.click(within(region).getByRole('button', { name: 'Gợi ý mức 3' }))
    expect(within(region).getByText(/src\/routes\/checkout\.ts/)).toBeInTheDocument()
    await user.click(within(region).getByRole('button', { name: 'Hỏi Nex gợi ý' }))
    expect(onAskNex).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: expect.objectContaining({ intent: 'study', challengeId: 'ch-route-1', hintLevel: 3 }),
        summary: expect.not.stringContaining('secretChargeHandler')
      })
    )

    // Chọn đúng ứng viên theo ID và kiểm tra đáp án + mở mã nguồn
    await user.click(within(region).getByRole('radio', { name: 'Ứng viên A' }))
    await user.click(within(region).getByRole('button', { name: 'Kiểm tra đáp án' }))
    expect(within(region).getByText(/Chính xác!/)).toBeInTheDocument()
    expect(within(region).getByText('secretChargeHandler')).toBeInTheDocument()
    await user.click(within(region).getByRole('button', { name: /checkout\.ts/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/routes/checkout.ts', 42)

    // Khi source revision thay đổi -> tạm ngừng tự chấm, không tính sai
    view.rerender(
      <StudyView
        projectId="p1"
        data={dataWithChallenges}
        currentSourceRevision="rev:2:new"
        onOpenCode={onOpenCode}
        onAskNex={onAskNex}
      />
    )
    expect(within(region).getByText(/tạm ngừng tự chấm/)).toBeInTheDocument()
    expect(within(region).getByRole('button', { name: 'Kiểm tra đáp án' })).toBeDisabled()
  })

  it('Wave 3: không nuốt lỗi khi recall, export, pin hoặc gradeChallenge reject', async () => {
    const user = userEvent.setup()
    const loadNotes = vi.fn(async () => {
      throw new Error('recall failed')
    })
    const onExport = vi.fn(async () => {
      throw new Error('export failed')
    })
    const onPinReport = vi.fn(async () => {
      throw new Error('pin failed')
    })
    const onGradeChallenge = vi.fn(async () => {
      throw new Error('grade failed')
    })

    const dataWithChallenge = {
      ...sampleStudy(),
      challenges: [
        {
          id: 'ch-1',
          evidence_kind: 'route' as const,
          title: 'Route challenge',
          prompt: 'Ai xử lý /pay?',
          tooltip: 'tooltip',
          aria_label: 'Route challenge',
          evidence_clue: 'POST /pay',
          hints: [{ level: 1, text: 'Hint 1' }],
          choices: [{ node_id: 'n1', blind_label: 'Ứng viên A', clue: 'clue' }],
          answer_node_id: 'n1',
          has_sufficient_evidence: true
        }
      ]
    }

    render(
      <StudyView
        projectId="p1"
        data={dataWithChallenge}
        loadNotes={loadNotes}
        onExport={onExport}
        onPinReport={onPinReport}
        onGradeChallenge={onGradeChallenge}
        onOpenCode={vi.fn()}
      />
    )

    // recall reject -> hiện role="alert" trong thẻ ghi chú
    expect(await screen.findByRole('alert')).toHaveTextContent('recall failed')

    // export reject -> hiện lỗi qua notice
    await user.click(screen.getByRole('button', { name: /Xuất/ }))
    await user.click(screen.getByRole('menuitem', { name: /Markdown/i }))
    expect(await screen.findByText('export failed')).toBeInTheDocument()

    // pin reject -> hiện lỗi qua notice
    await user.click(screen.getByRole('button', { name: /Ghim vào Báo cáo/i }))
    expect(await screen.findByText('pin failed')).toBeInTheDocument()

    // gradeChallenge reject -> hiện lỗi qua notice
    await user.click(screen.getByRole('tab', { name: /Thử thách/ }))
    await user.click(screen.getByRole('radio', { name: 'Ứng viên A' }))
    await user.click(screen.getByRole('button', { name: 'Kiểm tra đáp án' }))
    expect(await screen.findByText('grade failed')).toBeInTheDocument()
  })

  it('G017 H04: truyền currentRevision + lang vào onGradeChallenge và báo onDataLoaded khi tải xong', async () => {
    const user = userEvent.setup()
    const onDataLoaded = vi.fn()
    const onGradeChallenge = vi.fn(async () => ({
      graded: true,
      correct: true,
      reason: null
    }))

    const loadedData: StudyPlanData = {
      ...sampleStudy(),
      source_revision: 'rev-server-42',
      challenges: [
        {
          id: 'ch-rev',
          evidence_kind: 'route',
          title: 'Route check',
          prompt: 'Ai xử lý /orders?',
          tooltip: 'tooltip',
          aria_label: 'Route check',
          evidence_clue: 'GET /orders',
          hints: [{ level: 1, text: 'Hint 1' }],
          choices: [{ node_id: 'n-orders', blind_label: 'Ứng viên A', clue: 'clue' }],
          answer_node_id: 'n-orders',
          source_revision: 'rev-server-42',
          has_sufficient_evidence: true
        }
      ]
    }

    render(
      <StudyView
        projectId="p1"
        loadStudy={vi.fn(async () => loadedData)}
        currentSourceRevision="rev-server-42"
        onDataLoaded={onDataLoaded}
        onGradeChallenge={onGradeChallenge}
        onOpenCode={vi.fn()}
      />
    )

    await waitFor(() => expect(onDataLoaded).toHaveBeenCalledWith(loadedData))
    await user.click(screen.getByRole('tab', { name: /Thử thách/ }))
    await user.click(screen.getByRole('radio', { name: 'Ứng viên A' }))
    await user.click(screen.getByRole('button', { name: 'Kiểm tra đáp án' }))

    expect(onGradeChallenge).toHaveBeenCalledWith('ch-rev', 'n-orders', {
      currentRevision: 'rev-server-42',
      lang: 'vi'
    })
  })

  it('G018 H09: Học › Điều tra chọn mẫu, thêm câu hỏi mở, gắn bằng chứng ủng hộ/phản chứng, xem Bản gốc ↔ Bản hiệu đính và chặn đóng khi thiếu chứng cứ', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onSaveInvestigation = vi.fn(async (_pid, input) => ({
      id: input.id ?? 'inv-new',
      project_id: 'p1',
      title: input.title,
      status: input.status,
      version: (input.expected_version ?? 0) + 1,
      updated_at: 2_000,
      hypothesis: input.hypothesis,
      questions: input.questions,
      evidence: input.evidence,
      old_content: input.old_content,
      new_content: input.new_content,
      revisions: [
        {
          version: (input.expected_version ?? 0) + 1,
          oldContent: input.old_content,
          newContent: input.new_content,
          updatedAt: 2_000,
          actor: 'user' as const
        }
      ]
    }))

    render(
      <StudyView
        projectId="p1"
        data={sampleStudy()}
        investigations={[]}
        onSaveInvestigation={onSaveInvestigation}
        onOpenCode={onOpenCode}
      />
    )

    await user.click(screen.getByRole('tab', { name: /Điều tra/ }))
    const region = screen.getByRole('region', { name: 'Sổ điều tra' })

    // Chọn mẫu điều tra
    await user.selectOptions(within(region).getByRole('combobox', { name: 'Chọn mẫu điều tra' }), 'data_effect')
    await user.click(within(region).getByRole('button', { name: 'Dùng mẫu' }))
    expect(within(region).getByRole('textbox', { name: 'Tiêu đề điều tra' })).toHaveValue(
      'Kiểm chứng trạng thái lưu và hoàn tất nghiệp vụ'
    )

    // Gắn bằng chứng ủng hộ và phản chứng
    await user.selectOptions(within(region).getByRole('combobox', { name: 'Vai trò bằng chứng' }), 'supporting')
    await user.type(within(region).getByRole('textbox', { name: 'Nhãn bằng chứng' }), 'order.save() lưu đơn')
    await user.type(within(region).getByRole('textbox', { name: 'Tệp bằng chứng' }), 'src/orders.ts')
    await user.type(within(region).getByRole('spinbutton', { name: 'Dòng bằng chứng' }), '12')
    await user.click(within(region).getByRole('button', { name: 'Gắn bằng chứng' }))

    await user.selectOptions(within(region).getByRole('combobox', { name: 'Vai trò bằng chứng' }), 'contradicting')
    await user.type(within(region).getByRole('textbox', { name: 'Nhãn bằng chứng' }), 'Test chỉ kiểm retry')
    await user.type(within(region).getByRole('textbox', { name: 'Tệp bằng chứng' }), 'src/orders.spec.ts')
    await user.type(within(region).getByRole('spinbutton', { name: 'Dòng bằng chứng' }), '40')
    await user.click(within(region).getByRole('button', { name: 'Gắn bằng chứng' }))

    await user.click(within(region).getByRole('button', { name: /orders\.spec\.ts:40/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/orders.spec.ts', 40)

    // Chỉnh Bản hiệu đính, thử chuyển verified khi vẫn còn câu hỏi mở -> phải chặn!
    const revisedBox = within(region).getByRole('textbox', { name: 'Bản hiệu đính' })
    await user.clear(revisedBox)
    await user.type(revisedBox, 'Bản hiệu đính: order.save() chưa chứng minh đã ghi danh.')
    await user.selectOptions(within(region).getByRole('combobox', { name: 'Trạng thái điều tra' }), 'verified')
    await user.click(within(region).getByRole('button', { name: 'Lưu sổ điều tra' }))

    expect(await within(region).findByRole('alert')).toHaveTextContent(/Còn câu hỏi mở/)
    expect(onSaveInvestigation).not.toHaveBeenCalled()

    // Giữ trạng thái inconclusive -> lưu thành công và hiện lịch sử Bản gốc ↔ Bản hiệu đính
    await user.selectOptions(within(region).getByRole('combobox', { name: 'Trạng thái điều tra' }), 'inconclusive')
    await user.click(within(region).getByRole('button', { name: 'Lưu sổ điều tra' }))

    await waitFor(() => expect(onSaveInvestigation).toHaveBeenCalledTimes(1))
    expect(within(region).getByRole('region', { name: 'Lịch sử hiệu đính' })).toHaveTextContent(/Bản gốc:.*Bản hiệu đính:/)
  })

  it('G018 H09: lỗi 409 xung đột version giữ nguyên bản nháp trên UI và cho tải lại bản mới nhất', async () => {
    const user = userEvent.setup()
    const existing = {
      id: 'inv-409',
      project_id: 'p1',
      title: 'Sổ điều tra v1',
      status: 'open' as const,
      version: 1,
      updated_at: 1_000,
      hypothesis: 'Giả thuyết v1',
      questions: [{ id: 'q1', text: 'Câu hỏi mở 1', open: true }],
      evidence: [],
      old_content: 'Nội dung v1',
      new_content: 'Nội dung v1',
      revisions: []
    }
    const onLoadInvestigations = vi.fn(async () => [
      { ...existing, version: 2, new_content: 'Nội dung mới từ phiên khác (v2)' }
    ])
    const onSaveInvestigation = vi.fn(async () => {
      throw Object.assign(new Error('409 version conflict'), { status: 409, code: 'conflict' })
    })

    render(
      <StudyView
        projectId="p1"
        data={sampleStudy()}
        initialSubView="investigation"
        investigations={[existing]}
        onLoadInvestigations={onLoadInvestigations}
        onSaveInvestigation={onSaveInvestigation}
        onOpenCode={vi.fn()}
      />
    )

    const region = screen.getByRole('region', { name: 'Sổ điều tra' })
    const revisedBox = within(region).getByRole('textbox', { name: 'Bản hiệu đính' })
    await user.clear(revisedBox)
    await user.type(revisedBox, 'Bản nháp đang sửa của tôi')
    await user.click(within(region).getByRole('button', { name: 'Lưu sổ điều tra' }))

    // Hiện cảnh báo xung đột 409 và giữ nguyên bản nháp trên UI
    expect(await within(region).findByRole('alert')).toHaveTextContent(/Xung đột phiên bản \(409\)/)
    expect(within(region).getByRole('textbox', { name: 'Bản hiệu đính' })).toHaveValue('Bản nháp đang sửa của tôi')

    // Bấm tải lại bản mới nhất -> vẫn giữ nguyên bản nháp đang sửa để người dùng so sánh
    await user.click(within(region).getByRole('button', { name: 'Tải lại bản mới nhất' }))
    expect(await within(region).findByText(/Nội dung mới từ phiên khác \(v2\)/)).toBeInTheDocument()
    expect(within(region).getByRole('textbox', { name: 'Bản hiệu đính' })).toHaveValue('Bản nháp đang sửa của tôi')
  })

  it('H09 review: chặn đóng verified khi còn bằng chứng phản chứng và hợp nhất điều hướng investigation qua StudyNavigationState', async () => {
    const user = userEvent.setup()
    const onSaveInvestigation = vi.fn()
    const withContradiction = {
      id: 'inv-contra',
      title: 'Kiểm tra nhánh lỗi',
      status: 'open' as const,
      version: 1,
      updated_at: 100,
      hypothesis: 'Hàm hoàn tất luôn',
      questions: [{ id: 'q1', text: 'Đã xử lý lỗi?', open: false }],
      evidence: [
        { id: 'ev1', role: 'supporting' as const, label: 'src/a.ts:1' },
        { id: 'ev2', role: 'contradicting' as const, label: 'src/a.ts:5' }
      ],
      old_content: 'A',
      new_content: 'B',
      revisions: []
    }

    let currentNav: StudyNavigationState = {
      subView: 'challenges',
      selectedStageId: null,
      selectedFeatureKey: null,
      lessonGoal: 'learn',
      lessonStepIndex: 0,
      lessonReturnState: null
    }
    const setNav = vi.fn((next: StudyNavigationState | ((prev: StudyNavigationState) => StudyNavigationState)) => {
      currentNav = typeof next === 'function' ? next(currentNav) : next
    })

    const { rerender, unmount } = render(
      <StudyView
        projectId="p1"
        data={sampleStudy()}
        navigationState={currentNav}
        onNavigationStateChange={setNav}
        investigations={[withContradiction]}
        onLoadInvestigations={async () => [withContradiction]}
        onSaveInvestigation={onSaveInvestigation}
        onOpenCode={vi.fn()}
      />
    )

    // Khi đang ở challenges, chuyển navigationState sang investigation (như WorkspaceScreen khi tạo câu hỏi điều tra) phải mở thẳng Điều tra
    currentNav = { ...currentNav, subView: 'investigation' }
    rerender(
      <StudyView
        projectId="p1"
        data={sampleStudy()}
        navigationState={currentNav}
        onNavigationStateChange={setNav}
        investigations={[withContradiction]}
        onLoadInvestigations={async () => [withContradiction]}
        onSaveInvestigation={onSaveInvestigation}
        onOpenCode={vi.fn()}
      />
    )

    const region = await screen.findByRole('region', { name: 'Sổ điều tra' })
    const statusSelect = within(region).getByRole('combobox', { name: 'Trạng thái điều tra' })
    await user.selectOptions(statusSelect, 'verified')
    await user.click(within(region).getByRole('button', { name: 'Lưu sổ điều tra' }))

    expect(await within(region).findByRole('alert')).toHaveTextContent(/Còn bằng chứng phản chứng/)
    expect(onSaveInvestigation).not.toHaveBeenCalled()

    // Unmount rồi mount lại với navigationState giữ nguyên 'investigation'
    unmount()
    render(
      <StudyView
        projectId="p1"
        data={sampleStudy()}
        navigationState={currentNav}
        onNavigationStateChange={setNav}
        investigations={[withContradiction]}
        onLoadInvestigations={async () => [withContradiction]}
        onSaveInvestigation={onSaveInvestigation}
        onOpenCode={vi.fn()}
      />
    )
    expect(await screen.findByRole('region', { name: 'Sổ điều tra' })).toBeInTheDocument()
  })

  it('J03->H09 UI wiring: chuyển từ challenges sang investigation và tăng investigationRefreshKey tự tải lại onLoadInvestigations', async () => {
    const newItem = {
      id: 'inv-from-chat',
      title: 'Hàm enroll() đã ghi DB?',
      status: 'open' as const,
      version: 1,
      updated_at: 200,
      hypothesis: 'Hàm enroll() đã ghi DB?',
      questions: [{ id: 'q1', text: 'Hàm enroll() đã ghi DB?', open: true }],
      evidence: [],
      old_content: '',
      new_content: 'Hàm enroll() đã ghi DB?',
      revisions: []
    }
    const onLoadInvestigations = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([newItem])

    let nav: StudyNavigationState = {
      subView: 'challenges',
      selectedStageId: null,
      selectedFeatureKey: null,
      lessonGoal: 'learn',
      lessonStepIndex: 0,
      lessonReturnState: null
    }

    const { rerender } = render(
      <StudyView
        projectId="p1"
        data={sampleStudy()}
        navigationState={nav}
        investigationRefreshKey={0}
        onLoadInvestigations={onLoadInvestigations}
        onOpenCode={vi.fn()}
      />
    )

    await waitFor(() => expect(onLoadInvestigations).toHaveBeenCalledTimes(1))
    const invTab = screen.getByRole('tab', { name: /Điều tra/ })
    expect(invTab).toHaveTextContent('0')

    // Người dùng bấm "Tạo câu hỏi điều tra" từ Chat khi StudyView đang mở ở challenges
    nav = { ...nav, subView: 'investigation' }
    rerender(
      <StudyView
        projectId="p1"
        data={sampleStudy()}
        navigationState={nav}
        investigationRefreshKey={1}
        onLoadInvestigations={onLoadInvestigations}
        onOpenCode={vi.fn()}
      />
    )

    await waitFor(() => expect(onLoadInvestigations).toHaveBeenCalledTimes(2))
    const region = await screen.findByRole('region', { name: 'Sổ điều tra' })
    expect(within(region).getByRole('textbox', { name: 'Tiêu đề điều tra' })).toHaveValue('Hàm enroll() đã ghi DB?')
    expect(screen.getByRole('tab', { name: /Điều tra/ })).toHaveTextContent('1')
  })

  it('VQA2-P2-01: formatGlossarySummary chuyển chuỗi JSON màn hình (kể cả JSON cắt cụt) thành mô tả dễ đọc', () => {
    const raw = JSON.stringify({
      framework: 'react_router',
      route_path: '/admin/dashboard',
      params: ['id'],
      apis_called: ['GET /admin/stats', 'GET /admin/users'],
      states_used: ['AuthContext', 'ToastContext']
    })
    const formatted = formatGlossarySummary(raw)
    expect(formatted).toContain('React Router')
    expect(formatted).toContain('/admin/dashboard')
    expect(formatted).not.toContain('{"framework"')
    expect(formatGlossarySummary('Mô tả thuần văn bản')).toBe('Mô tả thuần văn bản')

    // Chuỗi JSON từ engine bị cắt cụt thiếu dấu `}` đóng cuối (vd. ActiveTourPage)
    const truncated =
      '{"framework": "react_router", "route_path": "/guide/active-tour", "screen": "ActiveTourPage", "unresolved_navigation": [{"expression": "/guide/tours/id", "file": "frontend/src/pages/guide/ActiveTourPage.ts'
    const formattedTruncated = formatGlossarySummary(truncated)
    expect(formattedTruncated).toBe('React Router · Đường dẫn: /guide/active-tour')
    expect(formattedTruncated).not.toContain('{')
  })

  it('phím tắt StudyView & StoryFilmstrip: [ / ], Ctrl+Alt+1..6, / & Mod+F, Alt+[/] (Win) & ⌃⌥[/] (Mac), Ctrl+Enter lưu điều tra, Quiz/Challenge 1-4 & H, Story ⌘←/⌘→', async () => {
    setPlatformOverrideForTest(false)
    const onSaveInvestigation = vi.fn(async (_pid: string, input) => ({
      id: 'inv-saved',
      project_id: 'p1',
      title: input.title,
      status: input.status,
      version: 1,
      updated_at: Date.now(),
      hypothesis: input.hypothesis ?? '',
      questions: input.questions ?? [],
      evidence: input.evidence ?? [],
      old_content: input.old_content ?? '',
      new_content: input.new_content ?? '',
      revisions: []
    }))

    const fullStudy = {
      ...sampleStudy(),
      feature_lessons: [
        {
          id: 'lesson-auth',
          feature_id: 'auth',
          title: 'Luồng xác thực',
          goal: 'learn' as const,
          steps: [
            { step: 1, file: 'src/auth/controller.ts', line_start: 1, line_end: 20, purpose: 'Điểm vào đăng nhập', label: 'AuthController' },
            { step: 2, file: 'src/auth/service.ts', line_start: 10, line_end: 40, purpose: 'Kiểm tra mật khẩu', label: 'AuthService' }
          ]
        }
      ],
      challenges: [
        {
          id: 'ch-1',
          evidence_kind: 'route' as const,
          title: 'Săn route đặt hàng',
          prompt: 'Đâu là handler POST /orders?',
          tooltip: 'Thử thách route',
          aria_label: 'Săn route đặt hàng',
          evidence_clue: 'POST /orders',
          hints: [
            { level: 1, text: 'Gợi ý 1: xem tầng controller' },
            { level: 2, text: 'Gợi ý 2: tìm thư mục orders' },
            { level: 3, text: 'Gợi ý 3: OrdersController.create' }
          ],
          choices: [
            { node_id: 'n1', blind_label: 'Ứng viên A', clue: 'src/a.ts' },
            { node_id: 'n2', blind_label: 'Ứng viên B', clue: 'src/orders.ts' }
          ],
          answer_node_id: 'n2'
        }
      ]
    }

    render(
      <StudyView
        projectId="p1"
        data={fullStudy}
        investigations={[]}
        onSaveInvestigation={onSaveInvestigation}
        onOpenCode={vi.fn()}
      />
    )

    // 1. Tab stages (Quiz): bấm phím 2 chọn đáp án B ('OrderRepo' -> Chính xác!).
    fireEvent.keyDown(document.body, { key: '2', code: 'Digit2' })
    expect(screen.getByText('Chính xác!')).toBeInTheDocument()

    // 2. Chuyển 6 thẻ bằng ] / [ và Ctrl+Alt+1..6.
    fireEvent.keyDown(document.body, { key: ']', code: 'BracketRight' })
    expect(screen.getByRole('tab', { name: /Bài học chức năng/ })).toHaveAttribute('aria-selected', 'true')

    // 3. Tab Bài học (H01): Alt+] bước sau, Alt+[ bước trước (Windows); ⌃⌥] / ⌃⌥[ trên macOS.
    expect(screen.getByText('· 1/2')).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: ']', code: 'BracketRight', altKey: true })
    expect(screen.getByText('· 2/2')).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: '[', code: 'BracketLeft', altKey: true })
    expect(screen.getByText('· 1/2')).toBeInTheDocument()

    setPlatformOverrideForTest(true)
    fireEvent.keyDown(document.body, { key: '‘', code: 'BracketRight', ctrlKey: true, altKey: true })
    expect(screen.getByText('· 2/2')).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: '“', code: 'BracketLeft', ctrlKey: true, altKey: true })
    expect(screen.getByText('· 1/2')).toBeInTheDocument()
    setPlatformOverrideForTest(false)

    // 4. Ctrl+Alt+3 -> Thử thách (H04): phím 2 chọn ứng viên 2, phím H mở gợi ý mức 2 rồi mức 3.
    fireEvent.keyDown(document.body, { key: '3', code: 'Digit3', ctrlKey: true, altKey: true })
    expect(screen.getByRole('tab', { name: /Thử thách/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(document.body, { key: '2', code: 'Digit2' })
    expect(screen.getByRole('radio', { name: 'Ứng viên B' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByText('Gợi ý 2: tìm thư mục orders')).not.toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: 'h', code: 'KeyH' })
    expect(screen.getByText('Gợi ý 2: tìm thư mục orders')).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: 'h', code: 'KeyH' })
    expect(screen.getByText('Gợi ý 3: OrdersController.create')).toBeInTheDocument()

    // 5. / chuyển sang Bảng thuật ngữ và focus ô tìm thuật ngữ.
    fireEvent.keyDown(document.body, { key: '/', code: 'Slash' })
    expect(screen.getByRole('tab', { name: /Bảng thuật ngữ/ })).toHaveAttribute('aria-selected', 'true')
    const glossaryInput = screen.getByRole('searchbox', { name: 'Tìm thuật ngữ trong dự án' })
    expect(glossaryInput).toHaveFocus()

    // 6. Ctrl+Alt+5 -> Sổ điều tra (H09): gõ tiêu đề và bấm Ctrl+Enter ngay trong ô input để lưu.
    fireEvent.keyDown(glossaryInput, { key: '5', code: 'Digit5', ctrlKey: true, altKey: true })
    expect(screen.getByRole('tab', { name: /Điều tra/ })).toHaveAttribute('aria-selected', 'true')
    const titleInput = screen.getByRole('textbox', { name: 'Tiêu đề điều tra' })
    await userEvent.type(titleInput, 'Kiểm tra luồng lưu đơn')
    fireEvent.keyDown(titleInput, { key: 'Enter', code: 'Enter', ctrlKey: true })
    await waitFor(() => expect(onSaveInvestigation).toHaveBeenCalledWith('p1', expect.objectContaining({ title: 'Kiểm tra luồng lưu đơn' })))

    // 7. Ctrl+Alt+6 -> Câu chuyện (StoryFilmstrip): ⌘→ nhảy cảnh cuối (3/3), ⌘← nhảy cảnh đầu (1/3).
    fireEvent.keyDown(document.body, { key: '6', code: 'Digit6', ctrlKey: true, altKey: true })
    expect(screen.getByRole('tab', { name: /Câu chuyện/ })).toHaveAttribute('aria-selected', 'true')
    const filmstrip = screen.getByRole('region', { name: /Filmstrip kể chuyện/ })
    expect(within(filmstrip).getByText('· 1/3')).toBeInTheDocument()
    fireEvent.keyDown(filmstrip, { key: 'ArrowRight', code: 'ArrowRight', metaKey: true })
    expect(within(filmstrip).getByText('· 3/3')).toBeInTheDocument()
    fireEvent.keyDown(filmstrip, { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true })
    expect(within(filmstrip).getByText('· 1/3')).toBeInTheDocument()
    fireEvent.keyDown(filmstrip, { key: 'ArrowRight', code: 'ArrowRight' })
    expect(within(filmstrip).getByText('· 2/3')).toBeInTheDocument()
    // [ quay về tab trước đó (Điều tra).
    fireEvent.keyDown(document.body, { key: '[', code: 'BracketLeft' })
    expect(screen.getByRole('tab', { name: /Điều tra/ })).toHaveAttribute('aria-selected', 'true')
  })
})
