// @vitest-environment jsdom
// NG-UI-2: chế độ Đồ thị/Cây/Luồng gọi, chỉ giữ trang đang xem, đồng bộ theme, panel nút đã chọn.
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GraphPageSelection, GraphPagesStatus } from '@nexgraph/contracts/graph-pages'
import { setLocale } from '../../shared/lib/locale'
import { setTheme } from '../../shared/lib/useTheme'
import { GraphPagesView } from './GraphPagesView'

const status = (over: Partial<GraphPagesStatus> = {}): GraphPagesStatus => ({
  dir: '/tmp/demo/.nexgraph', graph: true, tree: true, callflow: 'demo-callflow.html', wiki: [],
  partition: 'nexgraph-pages', preload: 'file:///preload/graphPage.js', ...over
})

let listeners: ((selection: GraphPageSelection) => void)[] = []

beforeEach(() => {
  listeners = []
  ;(window as unknown as { nexgraph: unknown }).nexgraph = {
    graphPages: { onNodeSelected: (cb: (s: GraphPageSelection) => void) => { listeners.push(cb); return () => { listeners = listeners.filter((l) => l !== cb) } } }
  }
})
afterEach(() => setLocale('vi'))

const frame = (): HTMLElement & { send: ReturnType<typeof vi.fn> } => {
  const el = document.querySelector('webview') as (HTMLElement & { send: ReturnType<typeof vi.fn> }) | null
  if (!el) throw new Error('không có webview')
  if (!el.send) el.send = vi.fn()
  return el
}

describe('chế độ xem trang đồ thị', () => {
  it('mặc định mở trang Đồ thị khi có graph.html', () => {
    render(<GraphPagesView projectId="pid-1" status={status()} revision={0} />)
    expect(screen.getByRole('tab', { name: 'Đồ thị' }).getAttribute('aria-selected')).toBe('true')
    expect(frame().getAttribute('src')).toBe('nxpage://pid-1/graph.html')
    expect(frame().getAttribute('partition')).toBe('nexgraph-pages')
    expect(frame().getAttribute('preload')).toBe('file:///preload/graphPage.js')
  })

  it('F3: chưa có bộ trang nhưng có mốc dựng lỗi → báo chưa sẵn sàng, không mở khung rỗng', () => {
    render(<GraphPagesView projectId="pid-1" status={status({ graph: false, tree: false, callflow: null, stale: true })} revision={0} />)
    expect(screen.getByRole('status')).toHaveTextContent(/bộ trang gần nhất/)
    expect(document.querySelector('webview')).toBeNull()
  })

  it('chỉ hiện chế độ có tệp và luôn chỉ giữ một khung nhúng', async () => {
    const first = render(<GraphPagesView projectId="pid-1" status={status({ graph: false, callflow: null })} revision={0} />)
    const tabs = within(first.container).getAllByRole('tab').map((el) => el.textContent)
    expect(tabs).toEqual(['Cây'])
    expect(first.container.querySelector('webview')?.getAttribute('src')).toBe('nxpage://pid-1/GRAPH_TREE.html')
    first.unmount()

    const { container } = render(<GraphPagesView projectId="pid-1" status={status()} revision={0} />)
    expect(container.querySelectorAll('webview')).toHaveLength(1)
    await act(async () => { within(container).getAllByRole('tab').find((el) => el.textContent === 'Luồng gọi')?.click() })
    expect(container.querySelectorAll('webview')).toHaveLength(1)
    expect(container.querySelector('webview')?.getAttribute('src')).toBe('nxpage://pid-1/demo-callflow.html')
  })

  it('đổi theme và ngôn ngữ app → gửi cả theme lẫn locale cho trang, kể cả khi dom-ready', async () => {
    render(<GraphPagesView projectId="pid-1" status={status()} revision={0} />)
    const el = frame()
    act(() => { setTheme('dark') })
    await waitFor(() => expect(el.send).toHaveBeenCalledWith('nxpage:theme', 'dark'))
    el.send.mockClear()
    act(() => { el.dispatchEvent(new Event('dom-ready')) })
    expect(el.send).toHaveBeenCalledWith('nxpage:theme', 'dark')
    expect(el.send).toHaveBeenCalledWith('nxpage:locale', 'vi')
    el.send.mockClear()
    act(() => { setTheme('light') })
    await waitFor(() => expect(el.send).toHaveBeenCalledWith('nxpage:theme', 'light'))
    act(() => { setLocale('en') })
    await waitFor(() => expect(el.send).toHaveBeenCalledWith('nxpage:locale', 'en'))
  })

  it('panel nhỏ hiện nút + tệp: dòng sau khi trang gửi lựa chọn, bỏ qua dự án khác', async () => {
    render(<GraphPagesView projectId="pid-1" status={status()} revision={0} />)
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-2', id: 'x', label: 'Sai', sourceFile: null, sourceLine: null, sourceLocation: null, via: null, community: null, memberCount: null })) })
    expect(screen.queryByRole('status', { name: 'Nút đã chọn' })).toBeNull()
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: 'a.ts::run#function', label: 'run()', sourceFile: 'src/a.ts', sourceLine: 12, sourceLocation: 'src/a.ts:12', via: 'showInfo', community: null, memberCount: null })) })
    const panel = screen.getByRole('status', { name: 'Nút đã chọn' })
    expect(panel.textContent).toContain('run()')
    expect(panel.textContent).toContain('src/a.ts:12')
    // GUI-08: không lộ chuỗi debug 'Chọn qua showInfo'.
    expect(panel.textContent).not.toContain('Chọn qua')
    expect(panel.textContent).not.toContain('showInfo')
    act(() => { screen.getByRole('button', { name: 'Đóng nút đã chọn' }).click() })
    expect(screen.queryByRole('status', { name: 'Nút đã chọn' })).toBeNull()
  })

  it('panel có 3 hành động: Mở mã đúng tệp:dòng, Vùng ảnh hưởng đúng node, Hỏi Nex điền câu hỏi', async () => {
    const onOpenCode = vi.fn()
    const onImpact = vi.fn()
    const onAsk = vi.fn()
    render(<GraphPagesView projectId="pid-1" status={status()} revision={0} onOpenCode={onOpenCode} onImpact={onImpact} onAsk={onAsk} />)
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: 'a.ts::run#function', label: 'run()', sourceFile: 'src/a.ts', sourceLine: 12, sourceLocation: 'src/a.ts:12', via: 'showInfo', community: null, memberCount: null })) })
    await userEvent.click(screen.getByRole('button', { name: 'Mở mã' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/a.ts', 12)
    await userEvent.click(screen.getByRole('button', { name: 'Vùng ảnh hưởng' }))
    expect(onImpact).toHaveBeenCalledWith('a.ts::run#function')
    await userEvent.click(screen.getByRole('button', { name: 'Hỏi Nex' }))
    expect(onAsk).toHaveBeenCalledWith(expect.stringContaining('run()'))
    expect(onAsk).toHaveBeenCalledWith(expect.stringContaining('src/a.ts:12'))
  })

  it('nút không có tệp thật (nguồn ảo/ngoài dự án) → tắt Mở mã', () => {
    render(<GraphPagesView projectId="pid-1" status={status()} revision={0} onOpenCode={vi.fn()} onImpact={vi.fn()} onAsk={vi.fn()} />)
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: 'nguon://cargo#x', label: 'x', sourceFile: 'nguon://cargo', sourceLine: null, sourceLocation: null, via: 'showInfo', community: null, memberCount: null })) })
    expect((screen.getByRole('button', { name: 'Mở mã' }) as HTMLButtonElement).disabled).toBe(true)
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: 'abs', label: 'abs', sourceFile: '/etc/passwd', sourceLine: 1, sourceLocation: '/etc/passwd:1', via: 'showInfo', community: null, memberCount: null })) })
    expect((screen.getByRole('button', { name: 'Mở mã' }) as HTMLButtonElement).disabled).toBe(true)
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: 'no-file', label: 'no file', sourceFile: null, sourceLine: null, sourceLocation: null, via: 'showInfo', community: null, memberCount: null })) })
    expect((screen.getByRole('button', { name: 'Mở mã' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('EN: nhãn 3 hành động', () => {
    setLocale('en')
    render(<GraphPagesView projectId="pid-1" status={status()} revision={0} onOpenCode={vi.fn()} onImpact={vi.fn()} onAsk={vi.fn()} />)
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: 'a', label: 'a', sourceFile: 'src/a.ts', sourceLine: 1, sourceLocation: 'src/a.ts:1', via: null, community: null, memberCount: null })) })
    expect(screen.getByRole('button', { name: 'Open code' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Impact' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Ask Nex' })).toBeTruthy()
  })

  it('chọn nút cộng đồng → "Mở cộng đồng" mở đồ thị thành viên, quay lại trang tổng', async () => {
    const { container } = render(<GraphPagesView projectId="pid-1" status={status()} revision={0} onOpenCode={vi.fn()} onImpact={vi.fn()} onAsk={vi.fn()} />)
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: '12', label: 'Thanh toán', sourceFile: null, sourceLine: null, sourceLocation: null, via: 'showInfo', community: 12, memberCount: 44 })) })
    await userEvent.click(screen.getByRole('button', { name: 'Mở cộng đồng' }))
    expect(container.querySelector('webview')?.getAttribute('src')).toBe('nxpage://pid-1/community.html?c=12')
    expect(screen.getByText('Cộng đồng: Thanh toán')).toBeTruthy()
    expect(screen.queryByRole('status', { name: 'Nút đã chọn' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: '← Quay lại trang tổng' }))
    expect(container.querySelector('webview')?.getAttribute('src')).toBe('nxpage://pid-1/graph.html')
    expect(screen.queryByRole('button', { name: '← Quay lại trang tổng' })).toBeNull()
  })

  it('nút thường không có "Mở cộng đồng"; nút cộng đồng tắt Vùng ảnh hưởng', () => {
    render(<GraphPagesView projectId="pid-1" status={status()} revision={0} onOpenCode={vi.fn()} onImpact={vi.fn()} onAsk={vi.fn()} />)
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: 'a', label: 'a', sourceFile: 'src/a.ts', sourceLine: 1, sourceLocation: 'src/a.ts:1', via: null, community: 3, memberCount: null })) })
    expect(screen.queryByRole('button', { name: 'Mở cộng đồng' })).toBeNull()
    expect((screen.getByRole('button', { name: 'Vùng ảnh hưởng' }) as HTMLButtonElement).disabled).toBe(false)
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: '12', label: 'C12', sourceFile: null, sourceLine: null, sourceLocation: null, via: 'showInfo', community: 12, memberCount: 44 })) })
    expect((screen.getByRole('button', { name: 'Vùng ảnh hưởng' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('trong trang cộng đồng: chọn hàm → 3 hành động vẫn chạy; đổi chế độ thì về trang tổng', async () => {
    const onOpenCode = vi.fn()
    render(<GraphPagesView projectId="pid-1" status={status()} revision={0} onOpenCode={onOpenCode} onImpact={vi.fn()} onAsk={vi.fn()} />)
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: '12', label: 'Thanh toán', sourceFile: null, sourceLine: null, sourceLocation: null, via: 'showInfo', community: 12, memberCount: 44 })) })
    await userEvent.click(screen.getByRole('button', { name: 'Mở cộng đồng' }))
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: 'fn-1', label: 'charge()', sourceFile: 'src/pay.ts', sourceLine: 9, sourceLocation: 'src/pay.ts:9', via: 'showInfo', community: 12, memberCount: null })) })
    await userEvent.click(screen.getByRole('button', { name: 'Mở mã' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/pay.ts', 9)
    await userEvent.click(screen.getByRole('tab', { name: 'Cây' }))
    expect(screen.queryByRole('button', { name: '← Quay lại trang tổng' })).toBeNull()
    expect(document.querySelector('webview')?.getAttribute('src')).toBe('nxpage://pid-1/GRAPH_TREE.html')
  })

  it('đổi ngôn ngữ khi đang mở → nhãn chế độ và panel đổi ngay', async () => {
    render(<GraphPagesView projectId="pid-1" status={status()} revision={0} onOpenCode={vi.fn()} onImpact={vi.fn()} onAsk={vi.fn()} />)
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: 'a', label: 'a', sourceFile: 'src/a.ts', sourceLine: 1, sourceLocation: 'src/a.ts:1', via: null, community: null, memberCount: null })) })
    expect(screen.getByRole('tab', { name: 'Đồ thị' })).toBeTruthy()
    act(() => { setLocale('en') })
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Graph' })).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Mở mã' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Open code' })).toBeTruthy()
  })

  it('EN: nhãn mở cộng đồng và quay lại', async () => {
    setLocale('en')
    render(<GraphPagesView projectId="pid-1" status={status()} revision={0} onOpenCode={vi.fn()} onImpact={vi.fn()} onAsk={vi.fn()} />)
    act(() => { listeners.forEach((cb) => cb({ projectId: 'pid-1', id: '12', label: 'Payments', sourceFile: null, sourceLine: null, sourceLocation: null, via: null, community: 12, memberCount: 44 })) })
    await userEvent.click(screen.getByRole('button', { name: 'Open community' }))
    expect(screen.getByText('Community: Payments')).toBeTruthy()
    expect(screen.getByRole('button', { name: '← Back to overview' })).toBeTruthy()
  })

  it('không có trang nào → không vẽ khung nhúng (giao diện cũ giữ nguyên)', () => {
    const { container } = render(<GraphPagesView projectId="pid-1" status={status({ graph: false, tree: false, callflow: null })} revision={0} />)
    expect(container.querySelector('webview')).toBeNull()
    expect(screen.queryAllByRole('tab')).toHaveLength(0)
  })

  it('EN: nhãn chế độ và panel có bản tiếng Anh', () => {
    setLocale('en')
    render(<GraphPagesView projectId="pid-1" status={status()} revision={0} />)
    expect(screen.getByRole('tab', { name: 'Graph' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Tree' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Call flow' })).toBeTruthy()
  })

  it('wiki rỗng: không có tab Wiki, giao diện cũ nguyên vẹn', () => {
    render(<GraphPagesView projectId="pid-1" status={status({ wiki: [] })} revision={0} />)
    expect(screen.queryByRole('tab', { name: 'Wiki' })).toBeNull()
    expect(screen.queryByLabelText('Trang wiki')).toBeNull()
    expect(screen.getByRole('tab', { name: 'Đồ thị' }).getAttribute('aria-selected')).toBe('true')
  })

  it('wiki không rỗng: tab Wiki mở trong cùng khung, chọn trang đổi src nhưng vẫn một khung', async () => {
    const { container } = render(<GraphPagesView projectId="pid-1"
      status={status({ wiki: ['demo-wiki/index.html', 'demo-wiki/auth.html'] })} revision={0} />)
    expect(screen.getByRole('tab', { name: 'Wiki' })).toBeTruthy()
    await userEvent.click(screen.getByRole('tab', { name: 'Wiki' }))
    expect(screen.getByRole('tab', { name: 'Wiki' }).getAttribute('aria-selected')).toBe('true')
    expect(container.querySelectorAll('webview')).toHaveLength(1)
    expect(frame().getAttribute('src')).toBe('nxpage://pid-1/demo-wiki%2Findex.html')
    expect(frame().getAttribute('partition')).toBe('nexgraph-pages')
    expect(frame().getAttribute('preload')).toBe('file:///preload/graphPage.js')

    await userEvent.selectOptions(screen.getByLabelText('Trang wiki'), 'demo-wiki/auth.html')
    expect(container.querySelectorAll('webview')).toHaveLength(1)
    expect(frame().getAttribute('src')).toBe('nxpage://pid-1/demo-wiki%2Fauth.html')
  })

  it('chỉ có wiki (không có trang đồ thị): mặc định mở trang wiki đầu tiên', () => {
    render(<GraphPagesView projectId="pid-1"
      status={status({ graph: false, tree: false, callflow: null, wiki: ['demo-wiki/index.html'] })} revision={0} />)
    expect(screen.getByRole('tab', { name: 'Wiki' }).getAttribute('aria-selected')).toBe('true')
    expect(frame().getAttribute('src')).toBe('nxpage://pid-1/demo-wiki%2Findex.html')
  })

  it('EN: tab Wiki và ô chọn trang wiki', async () => {
    setLocale('en')
    render(<GraphPagesView projectId="pid-1" status={status({ wiki: ['demo-wiki/index.html'] })} revision={0} />)
    await userEvent.click(screen.getByRole('tab', { name: 'Wiki' }))
    expect(screen.getByLabelText('Wiki page')).toBeTruthy()
  })

  it('G019: Escape đóng panel nút đã chọn, trả focus về nút chế độ và xử lý lỗi tải trang không làm mất tệp', async () => {
    render(<GraphPagesView projectId="pid-1" status={status({ nexDiagrams: ['nex-arch-1234abcd.html'] })} revision={0} onOpenCode={vi.fn()} />)
    const graphTab = screen.getByRole('tab', { name: 'Đồ thị' })
    graphTab.focus()

    act(() => {
      listeners.forEach((cb) => cb({
        projectId: 'pid-1',
        id: 'node-1',
        label: 'src/never-use-label-as-path.ts',
        sourceFile: null,
        sourceLine: null,
        sourceLocation: null,
        via: 'diagram-node-id',
        community: null,
        memberCount: null
      }))
    })
    expect(screen.getByRole('status', { name: 'Nút đã chọn' })).toBeInTheDocument()
    expect((screen.getByRole('button', { name: 'Mở mã' }) as HTMLButtonElement).disabled).toBe(true)

    fireEventEscape(document)
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Nút đã chọn' })).toBeNull())
    expect(document.activeElement).toBe(graphTab)

    // Bỏ qua sự kiện có id rỗng
    act(() => {
      listeners.forEach((cb) => cb({
        projectId: 'pid-1',
        id: '   ',
        label: 'bad',
        sourceFile: 'src/a.ts',
        sourceLine: 1,
        sourceLocation: 'src/a.ts:1',
        via: 'diagram-node-id',
        community: null,
        memberCount: null
      }))
    })
    expect(screen.queryByRole('status', { name: 'Nút đã chọn' })).toBeNull()

    // Báo lỗi khi webview không tải được (trừ ERR_ABORTED -3)
    const el = frame()
    act(() => {
      const ev = new Event('did-fail-load') as Event & { errorCode?: number }
      ev.errorCode = -3
      el.dispatchEvent(ev)
    })
    expect(screen.queryByRole('alert')).toBeNull()

    act(() => {
      const ev = new Event('did-fail-load') as Event & { errorCode?: number }
      ev.errorCode = -2
      el.dispatchEvent(ev)
    })
    expect(screen.getByRole('alert')).toHaveTextContent('Tệp gốc được giữ nguyên')
  })

  it('G017 H03: hiển thị wiki cục bộ ngoại tuyến, đánh dấu cũ đúng trang phụ thuộc, điều hướng wikilink/backlink và góc nhìn theo mục tiêu', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const localWiki = {
      offline: true,
      project_name: 'demo',
      pages: [
        {
          community: { id: 'com:1', label: 'Xác thực', size: 4, cohesion: 0.9, file_count: 2 },
          offline: true,
          synopsis: 'Cụm xác thực kiểm tra token và phiên người dùng.',
          files: [{ path: 'src/auth/login.py', symbols: 3, degree: 4 }],
          exports: [{ id: 'src/auth/login.py::verify_token#function', label: 'verify_token', kind: 'function', file: 'src/auth/login.py', line_start: 10 }],
          dependencies: { incoming: [], outgoing: [], incoming_count: 1, outgoing_count: 0 },
          adrs: [{ id: 'ky_uc:1', kind: 'decision', title: 'ADR-01: Dùng HS256', content: 'Kiểm tra chữ ký mỗi request.' }],
          blind_spots: [{ kind: 'unresolved_ref', file: 'src/auth/login.py', line: 22, ref_name: 'ext.verify' }],
          wikilinks: [],
          backlinks: [{ source_id: 'com:2', source_label: 'Đặt hàng', edge_count: 2 }],
          stale: true,
          stale_files: ['src/auth/login.py'],
          goal_views: {
            learn: { title: 'Thứ tự đọc để nắm phân hệ', steps: ['src/auth/login.py::verify_token#function'] },
            debug: { title: 'Điểm mù và luồng gọi ra biên', steps: ['src/auth/login.py'] },
            modify: { title: 'Phụ thuộc ngược trước khi sửa', steps: ['com:2'] }
          }
        },
        {
          community: { id: 'com:2', label: 'Đặt hàng', size: 3, cohesion: 0.8, file_count: 1 },
          offline: true,
          synopsis: 'Cụm xử lý giỏ hàng độc lập.',
          files: [{ path: 'src/orders/cart.py', symbols: 2, degree: 1 }],
          exports: [],
          dependencies: { incoming: [], outgoing: [], incoming_count: 0, outgoing_count: 1 },
          adrs: [],
          blind_spots: [],
          wikilinks: [{ target_id: 'com:1', target_label: 'Xác thực', edge_count: 2 }],
          backlinks: [],
          stale: false,
          stale_files: [],
          goal_views: {
            learn: { title: 'Thứ tự đọc để nắm phân hệ', steps: ['src/orders/cart.py'] },
            debug: { title: 'Điểm mù và luồng gọi ra biên', steps: [] },
            modify: { title: 'Phụ thuộc ngược trước khi sửa', steps: [] }
          }
        }
      ],
      glossary: [{ term: 'verify_token', kind: 'function', definition: 'Xác thực token JWT' }]
    }

    render(
      <GraphPagesView
        projectId="pid-1"
        status={status({ graph: false, tree: false, callflow: null, wiki: [] })}
        localWiki={localWiki}
        revision={0}
        onOpenCode={onOpenCode}
      />
    )

    const wikiRegion = screen.getByRole('region', { name: 'Wiki cục bộ theo cụm' })
    expect(within(wikiRegion).getByText(/Cụm xác thực kiểm tra token/)).toBeInTheDocument()
    expect(within(wikiRegion).getByRole('status')).toHaveTextContent('Trang cũ (stale): phụ thuộc tệp đã thay đổi (src/auth/login.py)')
    expect(within(wikiRegion).getByText('ADR-01: Dùng HS256')).toBeInTheDocument()
    expect(within(wikiRegion).getByText(/ext\.verify/)).toBeInTheDocument()

    // Bấm export mở mã nguồn
    await user.click(within(wikiRegion).getByRole('button', { name: /verify_token · function/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/auth/login.py', 10)

    // Đổi góc nhìn theo mục tiêu + bật chú giải tùy chọn
    await user.click(within(wikiRegion).getByRole('button', { name: 'Sửa mã' }))
    expect(within(wikiRegion).getByText('Phụ thuộc ngược trước khi sửa')).toBeInTheDocument()
    await user.click(within(wikiRegion).getByRole('button', { name: 'Chú giải tùy chọn' }))
    expect(within(wikiRegion).getByText(/Xác thực token JWT/)).toBeInTheDocument()

    // Bấm backlink chuyển sang cụm Đặt hàng (không bị đánh dấu stale)
    await user.click(within(wikiRegion).getByRole('button', { name: /← Đặt hàng \(2\)/ }))
    expect(within(wikiRegion).getByText('Cụm xử lý giỏ hàng độc lập.')).toBeInTheDocument()
    expect(within(wikiRegion).queryByText(/Trang cũ \(stale\)/)).toBeNull()

    // Bấm wikilink quay lại cụm Xác thực
    await user.click(within(wikiRegion).getByRole('button', { name: /\[\[Xác thực\]\] \(2\)/ }))
    expect(within(wikiRegion).getByText(/Cụm xác thực kiểm tra token/)).toBeInTheDocument()
  })

  it('Wave 3: hiển thị banner role=alert khi tải localWiki thất bại', async () => {
    const loadLocalWiki = vi.fn(async () => {
      throw new Error('Không đọc được wiki cục bộ')
    })
    render(
      <GraphPagesView
        projectId="pid-1"
        status={status({ graph: false, tree: false, callflow: null, wiki: [] })}
        loadLocalWiki={loadLocalWiki}
        revision={0}
      />
    )
    expect(await screen.findByRole('alert')).toHaveTextContent('Không đọc được wiki cục bộ')
  })

  it('G017 H03: làm mới localWiki khi revision đổi sau watcher re-index mà không lỗi UI', async () => {
    const loadLocalWiki = vi.fn()
      .mockResolvedValueOnce({
        offline: true,
        pages: [{
          community: { id: 'com:1', label: 'Xác thực', size: 2, cohesion: 0.9, file_count: 1 },
          offline: true,
          synopsis: 'Trước sửa',
          files: [{ path: 'src/auth.ts', symbols: 2, degree: 1 }],
          exports: [],
          dependencies: { incoming: [], outgoing: [], incoming_count: 0, outgoing_count: 0 },
          adrs: [],
          blind_spots: [],
          wikilinks: [],
          backlinks: [],
          stale: true,
          stale_files: ['src/auth.ts']
        }]
      })
      .mockResolvedValueOnce({
        offline: true,
        pages: [{
          community: { id: 'com:1', label: 'Xác thực', size: 2, cohesion: 0.9, file_count: 1 },
          offline: true,
          synopsis: 'Sau re-index',
          files: [{ path: 'src/auth.ts', symbols: 2, degree: 1 }],
          exports: [],
          dependencies: { incoming: [], outgoing: [], incoming_count: 0, outgoing_count: 0 },
          adrs: [],
          blind_spots: [],
          wikilinks: [],
          backlinks: [],
          stale: false,
          stale_files: []
        }]
      })

    const view = render(
      <GraphPagesView
        projectId="pid-1"
        status={status({ graph: false, tree: false, callflow: null, wiki: [] })}
        loadLocalWiki={loadLocalWiki}
        revision={0}
      />
    )
    expect(await screen.findByText('Trước sửa')).toBeInTheDocument()
    expect(screen.getByText(/Trang cũ \(stale\)/)).toBeInTheDocument()

    view.rerender(
      <GraphPagesView
        projectId="pid-1"
        status={status({ graph: false, tree: false, callflow: null, wiki: [] })}
        loadLocalWiki={loadLocalWiki}
        revision={1}
      />
    )
    expect(await screen.findByText('Sau re-index')).toBeInTheDocument()
    expect(screen.queryByText(/Trang cũ \(stale\)/)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

function fireEventEscape(target: Document): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
}
