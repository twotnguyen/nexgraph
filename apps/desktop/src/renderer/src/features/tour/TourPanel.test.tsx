// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GraphNode, TourStep } from '@nexgraph/contracts/graph-types'
import { installNexgraph } from '../../test-utils'
import { setLocale } from '../../shared/lib/locale'
import { TourPanel } from './TourPanel'

const node = (id: string): GraphNode => ({ id, kind: 'file', label: id, qualified_name: id, language: null, file: id, line_start: null, line_end: null,
  is_test: false, origin: 'ast', signature: null, community: null })
const steps: TourStep[] = [
  { order: 1, kind: 'entry', title: 'Điểm khởi động', body: 'main bắt đầu', node: node('a.py#file'), flow_id: 7, block_id: null },
  { order: 2, kind: 'community', title: 'Cụm lõi', body: '3 tệp', node: node('b.py#file'), flow_id: null, block_id: 'com:3' },
  { order: 3, kind: 'hub', title: 'Điểm nóng: f', body: '5 nơi gọi', node: node('c.py::f#function'), flow_id: null, block_id: null }
]
const handlers = () => ({ onOpenFlow: vi.fn(), onOpenNode: vi.fn(), onOpenArch: vi.fn() })
const setup = (tour: (p: string) => Promise<{ steps: TourStep[] }>) => {
  installNexgraph({ graph: { tour } })
  const h = handlers()
  render(<TourPanel projectId="p1" projectName="demo" {...h} />)
  return h
}

describe('TourPanel', () => {
  afterEach(() => { setLocale('vi') })

  it('DESK-LANG: tải tour theo ngôn ngữ giao diện và tải lại khi đổi ngôn ngữ', async () => {
    setLocale('vi')
    const en: TourStep[] = steps.map((s, i) => ({ ...s, title: `EN step ${i + 1}`, body: `EN body ${i + 1}` }))
    const tour = vi.fn(async (_p: string, lang?: 'vi' | 'en') => ({ steps: lang === 'en' ? en : steps }))
    installNexgraph({ graph: { tour } })
    render(<TourPanel projectId="p1" projectName="demo" {...handlers()} />)
    expect(await screen.findByText('Tham quan demo · 3 bước')).toBeInTheDocument()
    expect(tour).toHaveBeenLastCalledWith('p1', 'vi')

    act(() => setLocale('en'))
    expect(await screen.findByText('Tour of demo · 3 steps')).toBeInTheDocument()
    expect(await screen.findByText('EN step 1')).toBeInTheDocument()
    expect(tour).toHaveBeenLastCalledWith('p1', 'en')
  })

  it('hiện tiêu đề, các bước; bước đầu là bước hiện tại và mở luồng của nó', async () => {
    const h = setup(vi.fn(async () => ({ steps })))
    expect(await screen.findByText('Tham quan demo · 3 bước')).toBeInTheDocument()
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Điểm khởi động')
    expect(h.onOpenFlow).toHaveBeenCalledWith(7)
  })

  it('"Bước sau" chuyển bước và mở đúng đích; bước cuối đổi nút thành "Xem lại từ đầu"', async () => {
    const h = setup(vi.fn(async () => ({ steps })))
    await userEvent.click(await screen.findByRole('button', { name: 'Bước sau' }))
    expect(h.onOpenArch).toHaveBeenCalledWith('com:3')
    await userEvent.click(screen.getByRole('button', { name: 'Bước sau' }))
    expect(h.onOpenNode).toHaveBeenCalledWith('c.py::f#function')
    await userEvent.click(screen.getByRole('button', { name: 'Xem lại từ đầu' }))
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Điểm khởi động')
  })

  it('bấm thẳng vào một bước thì nhảy tới bước đó; "Bước trước" bị vô hiệu ở bước 1', async () => {
    const h = setup(vi.fn(async () => ({ steps })))
    await screen.findByText('Tham quan demo · 3 bước')
    expect(screen.getByRole('button', { name: 'Bước trước' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: /Điểm nóng/ }))
    expect(h.onOpenNode).toHaveBeenCalledWith('c.py::f#function')
    expect(screen.getByRole('button', { name: 'Bước trước' })).toBeEnabled()
  })

  it('không có bước nào: hiện câu empty', async () => {
    setup(vi.fn(async () => ({ steps: [] })))
    expect(await screen.findByText(/Chưa đủ dữ liệu/)).toBeInTheDocument()
  })

  it('lỗi tải: role=alert', async () => {
    setup(vi.fn(async () => { throw { code: 'not_indexed', message: 'Chưa lập chỉ mục' } }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Chưa lập chỉ mục')
  })

  it('Wave 3: nút mở bảng Topo và thẻ Giải thích bằng AI (chưa bấm thì chưa gọi narrative)', async () => {
    const { api } = installNexgraph({ graph: { tour: vi.fn(async () => ({ steps })) } })
    render(<TourPanel projectId="p1" projectName="demo" {...handlers()} />)
    await screen.findByText('Tham quan demo · 3 bước')
    expect(api.semantic.narrative).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Thứ tự đọc Topo' }))
    expect(await screen.findByText('Chưa có nút để sắp xếp thứ tự đọc.')).toBeInTheDocument()
    expect(api.graph.topoOrder).toHaveBeenCalledWith('p1', 'execution', 200)

    await userEvent.click(screen.getByRole('button', { name: 'Giải thích bằng AI' }))
    await waitFor(() => expect(api.semantic.narrative).toHaveBeenCalledWith('p1', 'tour_narrative', { lang: 'vi', noCache: false }))
  })

  it('M0: mặc định hiện tất cả bước bất kể loại và lọc cục bộ theo kind', async () => {
    const withAllKinds: TourStep[] = [
      ...steps,
      { order: 4, kind: 'flow', title: 'Luồng đăng nhập', body: 'flow', node: null, flow_id: 9, block_id: null },
      { order: 5, kind: 'tests', title: 'Kiểm thử liên quan', body: 'test', node: null, flow_id: null, block_id: null }
    ]
    const h = setup(vi.fn(async () => ({ steps: withAllKinds })))
    expect(await screen.findByText('Tham quan demo · 5 bước')).toBeInTheDocument()
    expect(screen.getByText('Luồng đăng nhập')).toBeInTheDocument()
    expect(screen.getByText('Kiểm thử liên quan')).toBeInTheDocument()
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Điểm khởi động')

    await userEvent.click(screen.getByRole('button', { name: /Kiểm thử\s*1/ }))
    expect(screen.getByText('Tham quan demo · 1 bước')).toBeInTheDocument()
    expect(screen.getByText('Kiểm thử liên quan')).toBeInTheDocument()
    expect(screen.queryByText('Điểm khởi động')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: /Cụm\s*1/ }))
    expect(screen.getByText('Tham quan demo · 1 bước')).toBeInTheDocument()
    expect(screen.getByText('Cụm lõi')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /Tất cả\s*5/ }))
    expect(screen.getByText('Tham quan demo · 5 bước')).toBeInTheDocument()
    expect(screen.getByText('Điểm khởi động')).toBeInTheDocument()
    expect(h.onOpenFlow).toHaveBeenCalledWith(7)
  })

  it('G005 H01: mở vùng mã theo từng bước bài học tạm thời, quay lại đúng bước và reset chỉ số khi đổi mục tiêu', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const lessonSteps = [
      {
        order: 1,
        kind: 'entry' as const,
        goal: 'learn',
        title: 'Controller confirmPayment',
        body: 'Nhận yêu cầu xác nhận',
        purpose: 'Đọc điểm vào controller',
        file: 'src/orders/orders.controller.ts',
        line_start: 31,
        line_end: 39,
        return_anchor: 'fg-orders#1',
        node_id: 'n-ctrl',
        node: node('src/orders/orders.controller.ts'),
        flow_id: null,
        block_id: null
      },
      {
        order: 2,
        kind: 'flow' as const,
        goal: 'learn',
        title: 'Service confirmPayment',
        body: 'Xử lý nghiệp vụ',
        purpose: 'Kiểm tra idempotency ở dòng 85–130',
        file: 'src/orders/orders.service.ts',
        line_start: 85,
        line_end: 130,
        return_anchor: 'fg-orders#2',
        node_id: 'n-svc',
        node: node('src/orders/orders.service.ts'),
        flow_id: null,
        block_id: null
      },
      {
        order: 1,
        kind: 'tests' as const,
        goal: 'debug',
        title: 'Spec idempotency',
        body: 'Test gọi lần 2',
        purpose: 'Đối chiếu test case dòng 164–180',
        file: 'src/orders/orders.service.spec.ts',
        line_start: 164,
        line_end: 180,
        return_anchor: 'fg-orders:debug#1',
        node_id: 'n-test',
        node: node('src/orders/orders.service.spec.ts'),
        flow_id: null,
        block_id: null
      }
    ] as unknown as TourStep[]

    installNexgraph({ graph: { tour: vi.fn(async () => ({ steps: lessonSteps })) } })
    const h = handlers()
    render(<TourPanel projectId="p1" projectName="demo" {...h} onOpenCode={onOpenCode} />)

    await screen.findByText('Tham quan demo · 3 bước')
    await user.click(screen.getByRole('button', { name: 'Học' }))
    expect(screen.getByText('1 / 2')).toBeInTheDocument()

    // Tiến tới bước 2 rồi mở đúng vùng dòng
    await user.click(screen.getByRole('button', { name: 'Bước sau' }))
    expect(screen.getByText('2 / 2')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Mở vùng mã \(src\/orders\/orders\.service\.ts:85–130\)/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/orders/orders.service.ts', 85, 130)

    // Đổi sang mục tiêu Tìm lỗi -> reset về 1 / 1 (không giữ index 1 cũ)
    await user.click(screen.getByRole('button', { name: 'Tìm lỗi' }))
    expect(screen.getByText('1 / 1')).toBeInTheDocument()
    expect(screen.getByText('Spec idempotency')).toBeInTheDocument()

    // Quay lại đúng bước đã neo
    await user.click(screen.getByRole('button', { name: 'Quay lại bước học' }))
    expect(screen.getByText('2 / 2')).toBeInTheDocument()
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Service confirmPayment')
  })
})
