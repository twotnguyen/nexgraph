// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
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

  it('G017 H02: lưu lộ trình vào Thanh hành trình, chọn lại neo mơ hồ, fail-closed khi thiếu neo và hiển thị G011/G006', async () => {
    const user = userEvent.setup()
    const enrichedSteps = [
      {
        ...steps[0],
        branch_condition: { control_label: 'maybe', edge_type: 'CALLS', line: 12 },
        stop_boundary: { reason: 'unresolved_reference', ref_name: 'cb()', line: 18 }
      },
      steps[1]
    ]
    const ambiguousTrail = {
      id: 'trail-1',
      project_id: 'p1',
      title: 'Hành trình đã lưu',
      steps: [
        {
          step_id: 's1',
          order: 1,
          title: 'Bước 1',
          notes: 'Ghi chú giữ nguyên',
          file: 'src/a.py',
          node_id: null,
          rebind_status: 'ambiguous' as const,
          candidates: [
            { node_id: 'src/copy1.py::fn#function', label: 'fn (copy 1)', file: 'src/copy1.py', kind: 'function', line_start: 4 },
            { node_id: 'src/copy2.py::fn#function', label: 'fn (copy 2)', file: 'src/copy2.py', kind: 'function', line_start: 9 }
          ]
        },
        {
          step_id: 's2',
          order: 2,
          title: 'Bước 2',
          notes: 'Ghi chú bước 2',
          file: 'src/b.py',
          node_id: null,
          rebind_status: 'missing' as const,
          rebind_reason: 'unknown_syntax_coverage'
        }
      ],
      current_step: 0,
      path: ['s1', 's2'],
      notes: 'Ghi chú chung',
      revision: 1,
      updated_at: 1000,
      user_edited_at: 1000,
      needs_resolution: true
    }

    const onSaveTrail = vi.fn(async (_pid, payload) => ({
      ...payload,
      id: 'trail-new',
      revision: 1,
      updated_at: 2000,
      user_edited_at: 2000
    }))
    const onResolveTrailStep = vi.fn(async (_pid, _tid, idx, nodeId) => ({
      ...ambiguousTrail,
      steps: ambiguousTrail.steps.map((st, i) =>
        i === idx ? { ...st, node_id: nodeId, rebind_status: 'bound' as const, candidates: [] } : st
      ),
      needs_resolution: true
    }))

    installNexgraph({ graph: { tour: vi.fn(async () => ({ steps: enrichedSteps })) } })
    const h = handlers()
    render(
      <TourPanel
        projectId="p1"
        projectName="demo"
        {...h}
        trails={[ambiguousTrail]}
        onSaveTrail={onSaveTrail}
        onResolveTrailStep={onResolveTrailStep}
      />
    )

    expect(await screen.findByText('Nhánh điều kiện: maybe')).toBeInTheDocument()
    expect(screen.getByText('Điểm dừng: Tham chiếu chưa phân giải (cb())')).toBeInTheDocument()
    expect(screen.queryByText(/\(G011\)|\(G006\)|unresolved_reference/)).toBeNull()

    // Mở hành trình mơ hồ: không tự nhảy bừa, hiện danh sách ứng viên để chọn
    h.onOpenNode.mockClear()
    await user.click(screen.getByRole('button', { name: /Hành trình đã lưu \(2\) · Cần chọn lại/ }))
    expect(h.onOpenNode).not.toHaveBeenCalled()
    expect(screen.getByRole('status', { name: 'Chọn lại neo mơ hồ' })).toBeInTheDocument()

    // Chọn ứng viên 2 -> gọi resolve và mở đúng node đó
    await user.click(screen.getByRole('button', { name: 'fn (copy 2) (src/copy2.py:9)' }))
    expect(onResolveTrailStep).toHaveBeenCalledWith('p1', 'trail-1', 0, 'src/copy2.py::fn#function')
    expect(h.onOpenNode).toHaveBeenCalledWith('src/copy2.py::fn#function')

    // Bước 2 bị missing (unknown_syntax_coverage) -> hiện thông báo fail-closed
    await user.click(screen.getByRole('button', { name: 'Bước sau' }))
    expect(screen.getByText(/chưa thể tự gắn lại \(unknown_syntax_coverage\)/)).toBeInTheDocument()

    // Lưu hành trình mới với tên và ghi chú
    await user.clear(screen.getByRole('textbox', { name: 'Tên hành trình' }))
    await user.type(screen.getByRole('textbox', { name: 'Tên hành trình' }), 'Lộ trình kiểm chứng')
    await user.clear(screen.getByRole('textbox', { name: 'Ghi chú hành trình' }))
    await user.type(screen.getByRole('textbox', { name: 'Ghi chú hành trình' }), 'Ghi chú mới')
    await user.click(screen.getByRole('button', { name: /Lưu hành trình|Cập nhật hành trình/ }))
    expect(onSaveTrail).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        id: 'trail-1',
        title: 'Lộ trình kiểm chứng',
        notes: 'Ghi chú mới',
        expected_revision: 1,
        base_user_edited_at: 1000
      })
    )
  })

  it('Wave 3: gửi expected_revision/base_user_edited_at khi cập nhật, báo xung đột 409 trail_conflict không ghi đè và không nuốt lỗi trails/resolve/delete', async () => {
    const user = userEvent.setup()
    const baseTrail = {
      id: 'trail-opt',
      project_id: 'p1',
      title: 'Hành trình gốc',
      steps: [
        {
          step_id: 's1',
          order: 1,
          title: 'Bước 1',
          notes: '',
          file: 'src/a.py',
          node_id: null,
          rebind_status: 'ambiguous' as const,
          candidates: [
            { node_id: 'n1', label: 'fn1', file: 'src/a.py', kind: 'function', line_start: 10 }
          ]
        }
      ],
      current_step: 0,
      path: ['s1'],
      notes: 'Ghi chú gốc',
      revision: 4,
      updated_at: 1500,
      user_edited_at: 1450,
      needs_resolution: true
    }

    // 1. listTrails reject -> hiện lỗi vào trailNotice
    installNexgraph({ graph: { tour: vi.fn(async () => ({ steps })) } })
    const failingLoad = vi.fn(async () => {
      throw new Error('Không tải được danh sách lộ trình')
    })
    const view = render(
      <TourPanel
        projectId="p1"
        projectName="demo"
        {...handlers()}
        onLoadTrails={failingLoad}
      />
    )
    expect(await screen.findByText('Không tải được danh sách lộ trình')).toBeInTheDocument()
    view.unmount()

    // 2. Cập nhật gặp 409 trail_conflict, resolve reject, delete reject -> không nuốt lỗi và không ghi đè
    const onSaveTrail = vi.fn(async () => {
      throw { status: 409, code: 'trail_conflict', message: 'Lộ trình đã thay đổi (revision=5, expected=4)' }
    })
    const onResolveTrailStep = vi.fn(async () => {
      throw { status: 409, code: 'trail_conflict', message: 'Conflict on resolve' }
    })
    const onDeleteTrail = vi.fn(async () => {
      throw new Error('Không thể xoá lộ trình')
    })

    installNexgraph({ graph: { tour: vi.fn(async () => ({ steps })) } })
    render(
      <TourPanel
        projectId="p1"
        projectName="demo"
        {...handlers()}
        trails={[baseTrail]}
        onSaveTrail={onSaveTrail}
        onResolveTrailStep={onResolveTrailStep}
        onDeleteTrail={onDeleteTrail}
      />
    )

    await user.click(await screen.findByRole('button', { name: /Hành trình gốc \(1\)/ }))

    // Cập nhật -> gửi expected_revision & base_user_edited_at, bị 409 -> hiện cảnh báo xung đột, giữ nguyên hành trình gốc
    await user.click(screen.getByRole('button', { name: 'Cập nhật hành trình' }))
    expect(onSaveTrail).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        id: 'trail-opt',
        expected_revision: 4,
        base_user_edited_at: 1450
      })
    )
    expect(await screen.findByText('Lộ trình học đã thay đổi ở nơi khác; hãy tải lại trước khi lưu đè.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Hành trình gốc \(1\)/ })).toBeInTheDocument()

    // Resolve reject -> hiện thông báo xung đột
    await user.click(screen.getByRole('button', { name: 'fn1 (src/a.py:10)' }))
    expect(await screen.findByText('Lộ trình học đã thay đổi ở nơi khác; hãy tải lại trước khi lưu đè.')).toBeInTheDocument()

    // Delete reject -> hiện lỗi và vẫn giữ item trong danh sách
    await user.click(screen.getByRole('button', { name: 'Xoá hành trình Hành trình gốc' }))
    expect(await screen.findByText('Không thể xoá lộ trình')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Hành trình gốc \(1\)/ })).toBeInTheDocument()
  })

  it('G017 H02: gọi listTrails với { rebind: true } khi mở và khi revision đổi; giữ/nhận content_digest khi lưu', async () => {
    const user = userEvent.setup()
    const listTrails = vi.fn(async () => [])
    const saveTrail = vi.fn(async (_pid: string, payload: import('./TourPanel').SaveTrailPayload) => ({
      ...payload,
      id: 'trail-saved',
      project_id: 'p1',
      steps: payload.steps.map((st, idx) => ({
        ...st,
        anchor: {
          ...(st.anchor ?? {}),
          node_id: st.node_id ?? null,
          content_digest: `sha256:server-${idx}`
        }
      })),
      revision: 1,
      updated_at: 2000,
      user_edited_at: 2000
    }))

    installNexgraph({
      graph: { tour: vi.fn(async () => ({ steps })) },
      study: { listTrails, saveTrail }
    })

    const h = handlers()
    const view = render(<TourPanel projectId="p1" projectName="demo" revision={0} {...h} />)
    await screen.findByText('Tham quan demo · 3 bước')
    await waitFor(() => expect(listTrails).toHaveBeenCalledWith('p1', { rebind: true }))

    // Khi revision đổi sau re-index -> tự gọi lại listTrails(projectId, { rebind: true })
    view.rerender(<TourPanel projectId="p1" projectName="demo" revision={1} {...h} />)
    await waitFor(() => expect(listTrails).toHaveBeenCalledTimes(2))
    expect(listTrails).toHaveBeenLastCalledWith('p1', { rebind: true })

    // Lưu bước mới chưa có content_digest ở client -> không gửi anchor rỗng digest để server tính digest và trả lại
    await user.type(screen.getByRole('textbox', { name: 'Tên hành trình' }), 'Lộ trình mới')
    await user.click(screen.getByRole('button', { name: 'Lưu hành trình' }))
    await waitFor(() => expect(saveTrail).toHaveBeenCalledTimes(1))
    const firstPayload = saveTrail.mock.calls[0][1]
    expect(firstPayload.anchors).toBeUndefined()
    expect(firstPayload.steps[0].anchor).toBeUndefined()

    // Lưu lại lần 2 sau khi đã nhận content_digest từ server -> gửi kèm content_digest
    await user.click(screen.getByRole('button', { name: 'Cập nhật hành trình' }))
    await waitFor(() => expect(saveTrail).toHaveBeenCalledTimes(2))
    const secondPayload = saveTrail.mock.calls[1][1]
    expect(secondPayload.steps[0].anchor).toEqual(
      expect.objectContaining({ content_digest: 'sha256:server-0' })
    )
    expect(secondPayload.anchors?.[0]).toEqual(
      expect.objectContaining({ content_digest: 'sha256:server-0' })
    )

    // Không tự gọi lại listTrails khi parent re-render với callback onLoadTrails mới mà projectId/revision không đổi
    const onLoadTrails1 = vi.fn(async () => [])
    const onLoadTrails2 = vi.fn(async () => [])
    const rerenderView = render(<TourPanel projectId="p2" projectName="demo" revision={0} {...h} onLoadTrails={onLoadTrails1} />)
    await waitFor(() => expect(onLoadTrails1).toHaveBeenCalledWith('p2', { rebind: true }))
    rerenderView.rerender(<TourPanel projectId="p2" projectName="demo" revision={0} {...h} onLoadTrails={onLoadTrails2} />)
    expect(onLoadTrails2).not.toHaveBeenCalled()
  })

  it('Wave 2C: phím Alt+[/] chuyển bước Tour khi focus ở trong TourPanel và bỏ qua khi focus ngoài', async () => {
    const h = setup(vi.fn(async () => ({ steps })))
    expect(await screen.findByText('Tham quan demo · 3 bước')).toBeInTheDocument()
    const panel = document.querySelector('.tour-panel') as HTMLElement
    expect(panel).not.toBeNull()

    // Focus ngoài panel -> không chuyển bước
    fireEvent.keyDown(document.body, { key: ']', code: 'BracketRight', altKey: true })
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Điểm khởi động')

    // Focus bên trong TourPanel -> Alt+] tiến tới bước 2, Alt+[ quay lại bước 1
    panel.focus()
    fireEvent.keyDown(panel, { key: ']', code: 'BracketRight', altKey: true })
    expect(h.onOpenArch).toHaveBeenCalledWith('com:3')
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Cụm lõi')

    fireEvent.keyDown(panel, { key: '[', code: 'BracketLeft', altKey: true })
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Điểm khởi động')
  })
})
