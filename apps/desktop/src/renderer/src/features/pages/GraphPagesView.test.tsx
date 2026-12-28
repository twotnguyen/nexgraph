// @vitest-environment jsdom
// NG-UI-2: chế độ Đồ thị/Cây/Luồng gọi, chỉ giữ trang đang xem, đồng bộ theme, panel nút đã chọn.

import type { DiagramIr, GraphPageSelection, GraphPagesStatus } from '@nexgraph/contracts/graph-pages'
import type { StoryFilmstripData } from '@nexgraph/contracts/m3-analysis'
import type { StudyPlanData } from '@nexgraph/contracts/m4-views'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../shared/lib/locale'
import { setTheme } from '../../shared/lib/useTheme'
import { buildDeterministicStoryFilmstrip, resolveSceneSourceAnchor, StoryFilmstrip } from '../study/StoryFilmstrip'
import { StudyView } from '../study/StudyView'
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

  it('G031 I02: @diagram.plan giữ ngân sách <= 9 nút / <= 12 cạnh, Direct Edit movable vs labels-only và lưu nháp .patch.json không tự áp dụng', async () => {
    const user = userEvent.setup()
    const onSaveDirectEdit = vi.fn()
    const nodes = Array.from({ length: 11 }, (_, idx) => ({
      id: `N${idx + 1}`,
      label: `Node ${idx + 1}`,
      file: `src/n${idx + 1}.ts`,
      line: idx + 1
    }))
    const edges = [
      { from: 'N1', to: 'N2', file: 'src/n1.ts', line: 5, has_evidence: true },
      { from: 'N2', to: 'N3', file: null, line: null, has_evidence: false }
    ]

    render(
      <GraphPagesView
        projectId="pid-1"
        status={status()}
        revision={0}
        enableDiagramStudio
        diagramGraphNodes={nodes}
        diagramGraphEdges={edges}
        initialDirectEditDraft={{
          diagram_id: 'diag-initial',
          mode: 'movable',
          label_overrides: { N1: 'Gateway Nháp' },
          node_positions: { N1: { x: 40, y: 80 } },
          updated_at: 1000
        }}
        onSaveDirectEdit={onSaveDirectEdit}
      />
    )

    const studio = screen.getByRole('region', { name: 'Lập kế hoạch và sửa sơ đồ (I02)' })
    // Không tự áp dụng nháp khi mở
    expect(within(studio).getByText(/chưa tự động áp dụng lên sơ đồ gốc/)).toBeInTheDocument()

    // Gợi ý sơ đồ kiến trúc (movable) -> cắt còn 9 nút, loại 1 cạnh thiếu nguồn
    await user.click(within(studio).getByRole('button', { name: 'Gợi ý sơ đồ (@diagram.plan)' }))
    expect(within(studio).getByText(/Ngân sách: 9\/9 nút · 1\/12 cạnh/)).toBeInTheDocument()
    expect(within(studio).getByText(/Cạnh thiếu nguồn chứng cứ bị loại \(1\)/)).toBeInTheDocument()

    const xInput = within(studio).getByLabelText('Toạ độ X của N1') as HTMLInputElement
    expect(xInput.disabled).toBe(false)
    await user.clear(xInput)
    await user.type(xInput, '150')

    const labelInput = within(studio).getByLabelText('Sửa nhãn nút N1') as HTMLInputElement
    await user.clear(labelInput)
    await user.type(labelInput, 'AuthGateway')

    await user.click(within(studio).getByRole('button', { name: 'Lưu nháp .patch.json' }))
    expect(onSaveDirectEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'movable',
        label_overrides: expect.objectContaining({ N1: 'AuthGateway' }),
        node_positions: expect.objectContaining({ N1: { x: 150, y: 0 } })
      })
    )
    expect(within(studio).getByLabelText('Nội dung .patch.json')).toHaveTextContent('AuthGateway')

    // Đổi sang Sequence -> labels-only khoá toạ độ X/Y
    await user.selectOptions(within(studio).getByLabelText('Loại sơ đồ (@diagram.plan)'), 'sequence')
    await user.click(within(studio).getByRole('button', { name: 'Gợi ý sơ đồ (@diagram.plan)' }))
    expect((within(studio).getByLabelText('Toạ độ X của N1') as HTMLInputElement).disabled).toBe(true)
  })

  it('G031 I03: đối sánh 4 định dạng, gom cặp đảo hướng, gắn neo thủ công cho nút mơ hồ và chặn Light-DOM', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const graphNodes = [
      { id: 'A', label: 'A', file: 'src/a.ts', line: 10 },
      { id: 'B', label: 'B', file: 'src/b.ts', line: 20 },
      { id: 'C', label: 'C', file: 'src/c.ts', line: 30 },
      { id: 'D', label: 'B', file: 'src/d.ts', line: 40 }
    ]
    const graphEdges = [
      { from: 'A', to: 'B', file: 'src/a.ts', line: 12 },
      { from: 'B', to: 'C', file: 'src/b.ts', line: 24 }
    ]

    render(
      <GraphPagesView
        projectId="pid-1"
        status={status()}
        revision={0}
        diagramGraphNodes={graphNodes}
        diagramGraphEdges={graphEdges}
        onOpenCode={onOpenCode}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Đối sánh sơ đồ' }))
    const diffRegion = screen.getByRole('region', { name: 'Đối sánh sơ đồ với mã (I03)' })
    const input = within(diffRegion).getByLabelText('Nội dung sơ đồ cần đối sánh')

    // Kiểm 1: Mermaid -> 1 matched, 1 reversed (gom nhóm), 1 ambiguous_node
    fireEvent.change(input, { target: { value: 'flowchart LR\n  A --> B\n  C --> B\n  orphan["B"]' } })
    await user.click(within(diffRegion).getByRole('button', { name: 'Đối sánh với mã' }))
    expect(within(diffRegion).getByRole('status')).toHaveTextContent('Khớp: 1 · Đảo hướng: 1 · Thiếu: 0 · Dư: 0 · Mơ hồ: 1')

    await user.click(within(diffRegion).getByRole('button', { name: /Mở bằng chứng \(src\/b\.ts:24\)/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/b.ts', 24)

    // Gắn neo thủ công cho nút mơ hồ -> hết mơ hồ
    await user.click(within(diffRegion).getByRole('button', { name: 'Gắn neo thủ công: D' }))
    expect(within(diffRegion).getByRole('status')).toHaveTextContent('Mơ hồ: 0')

    // Kiểm 2: SVG chứa Light-DOM <template shadowrootmode> + CSS url() -> bị chặn ngay
    await user.selectOptions(within(diffRegion).getByLabelText('Định dạng sơ đồ'), 'svg')
    fireEvent.change(input, {
      target: { value: '<svg xmlns="http://www.w3.org/2000/svg"><template shadowrootmode="open"></template></svg>' }
    })
    await user.click(within(diffRegion).getByRole('button', { name: 'Đối sánh với mã' }))
    expect(within(diffRegion).getByRole('alert')).toHaveTextContent('template_shadowrootmode')
  })

  it('G031 H05: StoryFilmstrip 3 cảnh 0-LLM, tắt hiệu ứng vẫn đọc đủ, bỏ qua cảnh mất đích & giữ nguyên tab M2', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onAskNex = vi.fn()
    const ir: DiagramIr = {
      id: 'diag-story',
      kind: 'architecture',
      revision: 'rev-10',
      nodes: [
        { id: 'n-entry', label: 'EntryController', file: 'src/entry.ts', line: 5 },
        { id: 'n-biz', label: 'OrderService', file: 'src/order.ts', line: 22 },
        { id: 'n-detail', label: 'OrderRepo', file: 'src/repo.ts', line: 44 }
      ],
      edges: [{ id: 'e1', from: 'n-entry', to: 'n-biz', has_evidence: true, source_file: 'src/entry.ts', source_line: 9 }],
      node_budget: 9,
      edge_budget: 12,
      truncated: false
    }

    const studyData: StudyPlanData = {
      understood_pct: 50,
      stages: [
        {
          id: 's1',
          order: 1,
          title: 'Tổng quan',
          description: 'Mở đầu toàn cảnh.',
          status: 'da_hieu',
          focus_nodes: [{ id: 'n-entry', label: 'EntryController', file: 'src/entry.ts', line: 5 }],
          quizzes: []
        },
        {
          id: 's2',
          order: 2,
          title: 'Nghiệp vụ',
          description: 'Luồng xử lý đơn.',
          status: 'dang_hoc',
          focus_nodes: [{ id: 'n-biz', label: 'OrderService', file: 'src/order.ts', line: 22 }],
          quizzes: []
        }
      ],
      glossary: [],
      challenges: [
        {
          id: 'ch-1',
          evidence_kind: 'route',
          title: 'Thử thách M2',
          prompt: 'Ai xử lý?',
          tooltip: 't',
          aria_label: 'a',
          evidence_clue: 'POST /x',
          hints: [{ level: 1, text: 'h1' }],
          choices: [{ node_id: 'n1', blind_label: 'A', clue: 'c' }],
          answer_node_id: 'n1',
          has_sufficient_evidence: true
        }
      ]
    }

    // Dựng 0-LLM hai lần phải tất định
    const f1 = buildDeterministicStoryFilmstrip(studyData, { projectId: 'pid-1', diagramIr: ir })
    const f2 = buildDeterministicStoryFilmstrip(studyData, { projectId: 'pid-1', diagramIr: ir })
    expect(f1.deterministic).toBe(true)
    expect(f1.scenes).toHaveLength(3)
    expect(f1).toEqual(f2)
    expect(f1.scenes[2].closing_summary).toContain('Kết mạch 0-LLM')

    // Kiểm tra StudyView vẫn giữ nguyên tab M2 (Thử thách, Điều tra) và mở StoryFilmstrip
    render(
      <StudyView
        projectId="pid-1"
        data={studyData}
        diagramIr={ir}
        investigations={[]}
        onOpenCode={onOpenCode}
        onAskNex={onAskNex}
      />
    )
    expect(screen.getByRole('tab', { name: /Thử thách/ })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /Điều tra/ })).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: /Câu chuyện/ }))
    const storySection = screen.getByRole('region', { name: /Filmstrip kể chuyện kiến trúc 3 cảnh/ })

    // Tắt hiệu ứng vẫn mở đủ nguồn & chuyển cảnh bằng bàn phím
    await user.click(within(storySection).getByRole('button', { name: 'Tắt hiệu ứng' }))
    expect(storySection.getAttribute('data-reduce-motion')).toBe('true')
    fireEvent.keyDown(storySection, { key: 'ArrowRight' })
    fireEvent.keyDown(storySection, { key: 'ArrowRight' })
    expect(within(storySection).getByLabelText('Điểm kết mạch cuối cảnh')).toBeInTheDocument()
    await user.click(within(storySection).getByRole('button', { name: /Mở mã nguồn/ }))
    expect(onOpenCode).toHaveBeenCalled()

    // Kiểm tra cảnh mất đích có nút bỏ qua và quay lại đúng vùng
    const missingStory = buildDeterministicStoryFilmstrip(studyData, { projectId: 'pid-1' })
    missingStory.scenes[0] = {
      ...missingStory.scenes[0],
      file: null,
      node_ids: [],
      target_missing: true,
      skip_available: true
    }
    render(
      <StoryFilmstrip
        projectId="pid-1"
        storyData={missingStory}
        defaultReduceMotion
        onOpenCode={onOpenCode}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Bỏ qua cảnh mất đích' }))
    expect(screen.getByRole('button', { name: 'Quay lại vùng trước' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Quay lại vùng trước' }))
    expect(screen.getByRole('button', { name: 'Bỏ qua cảnh mất đích' })).toBeInTheDocument()
  })

  it('G031 hotfix: StoryFilmstrip không bao giờ hiển thị [object Object] trên nút Mở mã nguồn và tải live IPC story có fallback sạch', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()

    expect(resolveSceneSourceAnchor('src/entry.ts', 5)).toEqual({ file: 'src/entry.ts', line: 5 })
    expect(resolveSceneSourceAnchor([{ file: 'src/a.ts', line: 7 }], 1)).toEqual({ file: 'src/a.ts', line: 7 })
    expect(resolveSceneSourceAnchor({ path: 'src/b.ts', line_start: 12 }, 1)).toEqual({ file: 'src/b.ts', line: 12 })
    expect(resolveSceneSourceAnchor({}, 1)).toEqual({ file: null, line: 1 })

    const liveStory: StoryFilmstripData = {
      project_id: 'pid-1',
      revision: 'rev-live',
      deterministic: true,
      ir_ids: ['diag-1'],
      scenes: [
        {
          id: 'sc-1',
          order: 1,
          kind: 'overview',
          title: 'Toàn cảnh live',
          narration: 'Cảnh 1 live',
          node_ids: ['src/orders/orders.controller.ts::createOrder#file'],
          file: 'src/orders/orders.controller.ts',
          line: 1,
          target_missing: false,
          skip_available: true
        },
        {
          id: 'sc-2',
          order: 2,
          kind: 'business',
          title: 'Nghiệp vụ',
          narration: 'Cảnh 2',
          node_ids: ['n2'],
          file: [{ file: 'src/orders/orders.service.ts', line: 9 }] as unknown as string,
          line: 1,
          target_missing: false,
          skip_available: true
        },
        {
          id: 'sc-3',
          order: 3,
          kind: 'detail',
          title: 'Chi tiết',
          narration: 'Cảnh 3',
          node_ids: ['n3'],
          file: null,
          line: null,
          target_missing: true,
          skip_available: true,
          closing_summary: 'Kết mạch live'
        }
      ]
    }

    ;(window as unknown as { nexgraph: unknown }).nexgraph = {
      graphPages: {
        onNodeSelected: () => () => {},
        story: vi.fn(async () => liveStory)
      }
    }

    render(
      <StudyView
        projectId="pid-1"
        data={{ understood_pct: 50, stages: [], glossary: [] }}
        onOpenCode={onOpenCode}
      />
    )

    const openBtn1 = await screen.findByRole('button', { name: 'Mở mã nguồn (src/orders/orders.controller.ts:1)' })
    expect(openBtn1.textContent).not.toContain('[object Object]')
    await user.click(openBtn1)
    expect(onOpenCode).toHaveBeenCalledWith('src/orders/orders.controller.ts', 1)

    // Cảnh 2 nhận mảng object ở runtime -> vẫn trích chuỗi file sạch, không [object Object]
    await user.click(screen.getByRole('button', { name: 'Cảnh sau' }))
    const openBtn2 = screen.getByRole('button', { name: 'Mở mã nguồn (src/orders/orders.service.ts:9)' })
    expect(openBtn2.textContent).not.toContain('[object Object]')
    await user.click(openBtn2)
    expect(onOpenCode).toHaveBeenCalledWith('src/orders/orders.service.ts', 9)
  })

  it('G031 hotfix: Excalidraw JSON hỏng báo lỗi rõ ràng, dịch nhãn diff tiếng Việt, nối live IPC và bắt lỗi cả 4 async handlers', async () => {
    const user = userEvent.setup()

    const diagramPlan = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'architecture',
        title: 'Live Plan',
        intent: 'Tổng quan',
        node_ids: ['N1'],
        coverage_pct: 100,
        warnings: [],
        ir: {
          id: 'diag-live-1',
          kind: 'architecture',
          intent: 'Tổng quan',
          nodes: [{ id: 'N1', label: 'Gateway', file: 'src/gw.ts', line: 1 }],
          edges: [],
          node_budget: 9,
          edge_budget: 12,
          truncated: false
        }
      })
      .mockRejectedValueOnce(new Error('Plan IPC thất bại'))

    const loadDirectEditDraft = vi.fn(async () => ({
      diagram_id: 'diag-live-1',
      mode: 'movable' as const,
      label_overrides: { N1: 'Gateway Draft' },
      updated_at: 100
    }))
    const saveDirectEditDraft = vi.fn().mockRejectedValueOnce(new Error('Save draft IPC thất bại'))
    const validateDiagram = vi.fn().mockRejectedValueOnce(new Error('Validate IPC thất bại'))
    const diagramDiff = vi
      .fn()
      .mockResolvedValueOnce({
        format: 'mermaid',
        revision: null,
        summary: { match: 0, reversed: 0, missing: 1, extra: 1, ambiguous: 0 },
        items: [
          { status: 'extra_in_diagram', diagram_source: 'X', diagram_target: 'Y' },
          { status: 'missing_in_diagram', graph_source_id: 'A', graph_target_id: 'B' }
        ]
      })
      .mockRejectedValueOnce(new Error('Diff IPC thất bại'))

    ;(window as unknown as { nexgraph: unknown }).nexgraph = {
      graphPages: {
        onNodeSelected: () => () => {},
        diagramPlan,
        loadDirectEditDraft,
        saveDirectEditDraft,
        validateDiagram,
        diagramDiff
      }
    }

    render(<GraphPagesView projectId="pid-1" status={status()} revision={0} enableDiagramStudio />)

    const studio = screen.getByRole('region', { name: 'Lập kế hoạch và sửa sơ đồ (I02)' })
    // 1. Gọi live diagramPlan + tự tải loadDirectEditDraft (không tự áp dụng)
    await user.click(within(studio).getByRole('button', { name: 'Gợi ý sơ đồ (@diagram.plan)' }))
    expect(diagramPlan).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(loadDirectEditDraft).toHaveBeenCalledWith('pid-1', 'diag-live-1'))
    expect(within(studio).getByText(/chưa tự động áp dụng/)).toBeInTheDocument()

    // 2. Lỗi ở handleRunPlan -> hiện role="alert"
    await user.click(within(studio).getByRole('button', { name: 'Gợi ý sơ đồ (@diagram.plan)' }))
    expect(within(studio).getByRole('alert')).toHaveTextContent('Plan IPC thất bại')

    // 3. Lỗi ở handleSaveSessionDraft -> hiện role="alert"
    await user.click(within(studio).getByRole('button', { name: 'Lưu nháp .patch.json' }))
    expect(within(studio).getByRole('alert')).toHaveTextContent('Save draft IPC thất bại')

    // 4. Lỗi ở handleValidateCurrentPlan -> hiện role="alert"
    await user.click(within(studio).getByRole('button', { name: 'Kiểm tra @diagram.validate' }))
    expect(within(studio).getByRole('alert')).toHaveTextContent('Validate IPC thất bại')

    // 5. Chuyển sang Đối sánh sơ đồ: dịch nhãn tiếng Việt thay vì raw [extra_in_diagram]
    await user.click(screen.getByRole('button', { name: 'Đối sánh sơ đồ' }))
    const diffRegion = screen.getByRole('region', { name: 'Đối sánh sơ đồ với mã (I03)' })
    const input = within(diffRegion).getByLabelText('Nội dung sơ đồ cần đối sánh')
    fireEvent.change(input, { target: { value: 'flowchart LR\n  X --> Y' } })
    await user.click(within(diffRegion).getByRole('button', { name: 'Đối sánh với mã' }))
    expect(diagramDiff).toHaveBeenCalledTimes(1)
    expect(within(diffRegion).getByText('[Dư trên sơ đồ]')).toBeInTheDocument()
    expect(within(diffRegion).getByText('[Thiếu trên sơ đồ]')).toBeInTheDocument()
    expect(diffRegion.textContent).not.toContain('extra_in_diagram')

    // 6. Lỗi ở handleRunCompare -> hiện role="alert"
    await user.click(within(diffRegion).getByRole('button', { name: 'Đối sánh với mã' }))
    expect(within(diffRegion).getByRole('alert')).toHaveTextContent('Diff IPC thất bại')

    // 7. Excalidraw JSON hỏng -> báo lỗi rõ ràng qua role="alert", không nuốt lỗi
    await user.selectOptions(within(diffRegion).getByLabelText('Định dạng sơ đồ'), 'excalidraw')
    fireEvent.change(input, { target: { value: '{broken json' } })
    await user.click(within(diffRegion).getByRole('button', { name: 'Đối sánh với mã' }))
    expect(within(diffRegion).getByRole('alert')).toHaveTextContent('JSON Excalidraw không hợp lệ')
  })

  it('Wave 2C: phím Shift+P, Shift+D, F, [ / ] và Escape theo tầng (FULLSCREEN -> INSPECTOR)', () => {
    const { container } = render(<GraphPagesView projectId="pid-1" status={status()} revision={0} />)
    const root = container.querySelector('.graph-pages') as HTMLElement
    expect(root).not.toBeNull()

    // ] chuyển từ Đồ thị -> Cây
    fireEvent.keyDown(root, { key: ']', code: 'BracketRight' })
    expect(screen.getByRole('tab', { name: 'Cây' })).toHaveAttribute('aria-selected', 'true')

    // Shift+P bật Kế hoạch sơ đồ, Shift+D chuyển sang Đối sánh sơ đồ
    fireEvent.keyDown(root, { key: 'P', code: 'KeyP', shiftKey: true })
    expect(screen.getByRole('region', { name: 'Lập kế hoạch và sửa sơ đồ (I02)' })).toBeInTheDocument()
    fireEvent.keyDown(root, { key: 'D', code: 'KeyD', shiftKey: true })
    expect(screen.getByRole('region', { name: 'Đối sánh sơ đồ với mã (I03)' })).toBeInTheDocument()
    fireEvent.keyDown(root, { key: 'D', code: 'KeyD', shiftKey: true })

    // Bật toàn khung (F) + mở panel nút đã chọn -> Esc lần 1 thoát toàn khung, Esc lần 2 đóng panel nút
    act(() => {
      listeners.forEach((cb) =>
        cb({
          projectId: 'pid-1',
          id: 'a.ts::run#function',
          label: 'run()',
          sourceFile: 'src/a.ts',
          sourceLine: 12,
          sourceLocation: 'src/a.ts:12',
          via: 'showInfo',
          community: null,
          memberCount: null
        })
      )
    })
    fireEvent.keyDown(root, { key: 'f', code: 'KeyF' })
    expect(root).toHaveClass('is-maximized')
    expect(screen.getByRole('status', { name: 'Nút đã chọn' })).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    expect(root).not.toHaveClass('is-maximized')
    expect(screen.getByRole('status', { name: 'Nút đã chọn' })).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    expect(screen.queryByRole('status', { name: 'Nút đã chọn' })).toBeNull()
  })
})

function fireEventEscape(target: Document): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
}
