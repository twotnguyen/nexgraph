// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { StrictMode, type ReactNode } from 'react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GraphNode, Neighborhood } from '@nexgraph/contracts/graph-types'
import { emptyChanges, installNexgraph, must, project } from '../../test-utils'
import { buildExcerpts, consumePendingMultiBuffer, requestMultiBuffer } from '../../features/editor/multiBuffer'
import { toggleBookmark } from '../../features/editor/bookmarks'
import { recordNavigation } from '../../features/editor/navigationHistory'
import { NotificationCenter, clearNotifications, notify } from '../../shared/ui/NotificationCenter'
import { WORKBENCH_PANELS, getWorkbenchPanel } from '../workbenchPanels'
import { setChatDock } from '../../shared/lib/layoutPrefs'

vi.mock('../../features/architecture/layout/elkLayoutService', async () => ({
  layoutDiagram: async (nodes: { id: string }[]) => ({ pos: Object.fromEntries(nodes.map((n, i) => [n.id, { x: i * 220, y: 0 }])), routes: {} })
}))

vi.mock('../../features/map/MapView', () => ({
  MapView: ({ onOpenArch }: { onOpenArch?: (blockId: string) => void }) => (
    <button type="button" onClick={() => onOpenArch?.('dir:src')}>Mở kiến trúc từ bản đồ</button>
  )
}))

vi.mock('../../features/pages/GraphPagesView', () => ({
  GraphPagesView: () => <div>Trang đồ thị nhúng</div>
}))

// jsdom không chạy Monaco: thay bằng <textarea> có giao diện EditorHandle.
const revealLines = vi.hoisted(() => vi.fn())
vi.mock('../../features/editor/monaco', () => ({
  languageFor: () => 'dart',
  // Khung chia đôi dùng view thứ hai trên cùng model; jsdom chỉ cần handle đủ hàm.
  createMirror: () => ({ setVim: () => {}, setReadOnly: () => {}, onDisposeModel: () => {}, dispose: () => {} }),
  createEditor: (el: HTMLElement, opts: { value: string }) => {
    const ta = document.createElement('textarea')
    ta.value = opts.value
    ta.setAttribute('aria-label', 'editor')
    el.appendChild(ta)
    return {
      getValue: () => ta.value, setValue: (v: string) => { ta.value = v },
      onChange: (cb: () => void) => ta.addEventListener('input', cb), revealLines, dispose: () => ta.remove(),
      setReadOnly: (value: boolean) => { ta.readOnly = value },
    }
  }
}))

import { WorkspaceScreen } from './WorkspaceScreen'
import { useWorkspaceGraph } from './workspace/useWorkspaceGraph'
import { WorkbenchBar } from '../layout/WorkbenchBar'
import { WorkspaceTabsProvider, reconcileTabPrefs, toggleMainTabHidden, toggleMainTabPin } from './workspace/workspaceTabsStore'
import { installKeymap, runCommand } from '../../shared/lib/commands'
import { setLocale, useLocale } from '../../shared/lib/locale'

/** App thật đăng ký useLocale rồi dựng lại các màn trong render của nó; test màn lẻ dùng render-prop để giống. */
function LocaleHost({ render }: { render: () => ReactNode }) {
  useLocale()
  return <>{render()}</>
}

beforeAll(() => {
  class RO { observe() {} unobserve() {} disconnect() {} }
  vi.stubGlobal('ResizeObserver', RO)
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
})
// Các test cũ mô tả kiểu 2 (khung chat bên phải, mở sẵn); test kiểu Wu tự xoá khoá này.
beforeEach(() => localStorage.setItem('nexgraph.chat.dock', 'right'))
// App cài bộ phân phối phím; ở đây màn được render riêng nên tự cài.
beforeAll(() => installKeymap())
afterEach(() => { consumePendingMultiBuffer(); setLocale('vi') })

const gnode = (id: string, label = id): GraphNode => ({
  id, kind: 'method', label, qualified_name: id, language: 'dart', file: 'lib/a.dart', line_start: 3, line_end: 9,
  is_test: false, origin: 'ast', signature: null, community: null
})
const flowEl = () => waitFor(() => {
  const el = document.querySelector('.react-flow')
  expect(el).not.toBeNull()
  return el as HTMLElement
})
const hood = (center: string): Neighborhood => ({ nodes: [gnode(center, 'login')], edges: [], truncated: false })

function setup() {
  const neighbors = vi.fn(async (_p: string, q: { node: string }) => hood(q.node))
  const search = vi.fn(async () => [{ node: gnode('lib/a.dart::AuthService.login#method', 'login'), score: 2 }])
  installNexgraph({ graph: { neighbors, search, report: vi.fn(async () => ({
    god_nodes: [], communities: [], surprising: [], questions: [], cycles: { cycles: [], total: 0 }, freshness: { indexed_at: null, index_commit: null, head_commit: null, changed_files: 0, stale: false }, gaps: { isolated: { total: 0, nodes: [] }, ambiguous_edges: { total: 0, edges: [] } }, benchmark: null, truncated: false
  })) } })
  render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
  return { neighbors, search }
}

const activeViewers = () => Array.from(document.querySelectorAll<HTMLElement>('.code-viewer'))
  .filter((el) => el.style.display !== 'none')

describe('WorkspaceScreen', () => {
  it('Ctrl+L ẩn panel trợ lý nhưng giữ bản nháp và lượt đang chạy', async () => {
    installNexgraph({ ai: {
      getSettings: vi.fn(async () => ({ provider: 'example', baseUrl: 'https://api.example.com/v1', model: 'm1', hasKey: true })),
      hasConsent: vi.fn(async () => true)
    }, agent: { prompt: vi.fn(() => new Promise<void>(() => {})) } })
    const view = render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    const toggle = screen.getByRole('button', { name: 'Ẩn/hiện trợ lý AI' })
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    const box = await screen.findByPlaceholderText(/Hỏi về dự án/)
    await userEvent.type(box, 'bản nháp')
    await userEvent.keyboard('{Control>}l{/Control}')
    expect(box.closest('aside')).not.toBeVisible()
    await userEvent.click(toggle)
    expect(await screen.findByPlaceholderText(/Hỏi về dự án/)).toHaveValue('bản nháp')

    await userEvent.type(box, '{Enter}')
    expect(await screen.findByRole('button', { name: 'Dừng' })).toBeInTheDocument()
    await userEvent.click(toggle)
    await userEvent.click(toggle)
    expect(await screen.findByRole('button', { name: 'Dừng' })).toBeInTheDocument()
    view.unmount()
  })

  it('mở kiến trúc từ bản đồ giữ block đang chọn', async () => {
    const architecture = vi.fn(async () => ({ parent: null, blocks: [], links: [] }))
    installNexgraph({ graph: { architecture } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await userEvent.click(screen.getByRole('tab', { name: 'Bản đồ' }))
    await userEvent.click(screen.getByRole('button', { name: 'Mở kiến trúc từ bản đồ' }))
    await waitFor(() => expect(architecture).toHaveBeenCalledWith('p1', 'dir:src'))
  })

  describe('thẻ mặc định Tổng quan không bị cướp sang Sơ đồ khi có trang đồ thị', () => {
    const pages = { dir: '/Đồ án/demo/.nexgraph', graph: true, tree: true, callflow: null, partition: 'nexgraph-pages', preload: 'file:///preload/graphPage.js' }
    function installPages() {
      installNexgraph({ graph: { architecture: vi.fn(async () => ({ parent: null, blocks: [], links: [] })) } })
      let resolve!: (status: typeof pages) => void
      const status = vi.fn(() => new Promise<typeof pages>((done) => { resolve = done }))
      ;(window as unknown as { nexgraph: Record<string, unknown> }).nexgraph.graphPages = { status }
      return { publish: () => act(async () => { resolve(pages) }) }
    }

    it('giữ nguyên thẻ Tổng quan mặc định khi trạng thái trang đồ thị trả về', async () => {
      const { publish } = installPages()
      render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
      await publish()
      await act(async () => { await new Promise((done) => setTimeout(done, 20)) })
      expect(screen.getByRole('tab', { name: 'Tổng quan' })).toHaveAttribute('aria-selected', 'true')
      expect(screen.queryByText('Trang đồ thị nhúng')).toBeNull()
    })

    it('không cướp thẻ Kiến trúc khi người dùng đã đi thẻ khác rồi quay lại', async () => {
      const { publish } = installPages()
      render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
      await userEvent.click(screen.getByRole('tab', { name: 'Bản đồ' }))
      await publish() // trạng thái trang về muộn, lúc người dùng đang ở Bản đồ
      await userEvent.click(await screen.findByRole('tab', { name: 'Kiến trúc' }))
      await act(async () => { await new Promise((done) => setTimeout(done, 20)) })
      expect(screen.getByRole('tab', { name: 'Kiến trúc' })).toHaveAttribute('aria-selected', 'true')
      expect(screen.queryByText('Trang đồ thị nhúng')).toBeNull()
    })

    it('[SMOKE-dev-arch] bấm Kiến trúc khi đang ở Kiến trúc cũng là đã chọn: trạng thái trang về muộn không chuyển sang Sơ đồ', async () => {
      const { publish } = installPages()
      render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
      await userEvent.click(screen.getByRole('tab', { name: 'Kiến trúc' }))
      await publish()
      await act(async () => { await new Promise((done) => setTimeout(done, 20)) })
      expect(screen.getByRole('tab', { name: 'Kiến trúc' })).toHaveAttribute('aria-selected', 'true')
    })
  })

  it('mục Tham quan của thanh hoạt động mở panel và nạp chuyến tham quan', async () => {
    const tour = vi.fn(async () => ({ steps: [] }))
    installNexgraph({ graph: { tour } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await userEvent.click(screen.getByRole('button', { name: 'Tham quan' }))
    expect(tour).toHaveBeenCalledWith('p1', 'vi')
    expect(await screen.findByText(/Chưa đủ dữ liệu/)).toBeInTheDocument()
  })

  it('tab Pull request chỉ hiện khi gh dùng được', async () => {
    const status = vi.fn(async () => ({ available: true, reason: null, repo: 'acme/demo', default_branch: 'main' }))
    const list = vi.fn(async () => ({ repo: 'acme/demo', default_branch: 'main', base: 'main', prs: [], conflicts: [], conflicts_truncated: false, truncated: false }))
    installNexgraph({ prs: { status, list } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.click(await screen.findByRole('tab', { name: 'Pull request' }))
    expect(await screen.findByText('Không có pull request nào đang mở.')).toBeInTheDocument()
    expect(status).toHaveBeenCalledWith('p1')
  })

  it('ẩn tab Pull request khi thiếu gh', async () => {
    const { api } = installNexgraph()
    render(<WorkspaceScreen project={project()} />)
    await waitFor(() => expect(api.prs.status).toHaveBeenCalled())
    expect(screen.queryByRole('tab', { name: 'Pull request' })).not.toBeInTheDocument()
  })

  it('mở Kiến trúc ở giữa, cây tệp bên trái; trợ lý kiểu Wu thay chỗ cây tệp và chuyển được sang phải', async () => {
    // Đã lưu 'left' thì tôn trọng kiểu Wu: khung chat đóng sẵn, nhường chỗ cây tệp.
    localStorage.setItem('nexgraph.chat.dock', 'left')
    setup()
    expect(document.querySelector<HTMLElement>('.workspace-shell')?.dataset.chatDock).toBe('left')
    expect(localStorage.getItem('nexgraph.chat.dock')).toBe('left')
    expect(screen.getByRole('tab', { name: 'Tổng quan', selected: true })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Graph', selected: false })).toBeInTheDocument()
    expect(screen.getByRole('complementary', { name: 'Duyệt tệp' })).toBeVisible()
    expect(screen.queryByRole('complementary', { name: 'Trợ lý AI' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Trợ lý AI', pressed: false }))
    expect(screen.getByRole('complementary', { name: 'Trợ lý AI' })).toBeVisible()
    expect(screen.queryByRole('complementary', { name: 'Duyệt tệp' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Thêm thao tác' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Chuyển khung chat sang phải' }))
    expect(screen.getByRole('complementary', { name: 'Duyệt tệp' })).toBeVisible()
    expect(screen.getByRole('complementary', { name: 'Trợ lý AI' })).toBeVisible()
    expect(localStorage.getItem('nexgraph.chat.dock')).toBe('right')
    localStorage.removeItem('nexgraph.chat.dock')
  })

  it('lần đầu vào workspace chưa có tuỳ chọn: trợ lý AI mở sẵn bên phải và không ghi vào localStorage', () => {
    localStorage.removeItem('nexgraph.chat.dock')
    setup()
    expect(document.querySelector<HTMLElement>('.workspace-shell')?.dataset.chatDock).toBe('right')
    expect(screen.getByRole('complementary', { name: 'Trợ lý AI' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Ẩn/hiện trợ lý AI' })).toHaveAttribute('aria-pressed', 'true')
    expect(localStorage.getItem('nexgraph.chat.dock')).toBeNull()
  })

  it('mở cấu hình MCP của OpenCode từ panel trợ lý', async () => {
    const plan = vi.fn(async () => [{ agent: 'opencode' as const, part: 'mcp' as const, path: 'opencode.json', exists: false,
      status: 'new' as const, after: '{}', snippet: '{}' }])
    installNexgraph({ mcp: { plan } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Thêm thao tác' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Kết nối Nex' }))
    expect(plan).toHaveBeenCalledWith('opencode', 'p1', undefined)
    expect(within(screen.getByRole('dialog')).getByRole('combobox', { name: 'Trợ lý' })).toHaveValue('opencode')
  })

  it('dùng phím mũi tên, Home và End để chuyển và đưa focus vào thẻ tương ứng', async () => {
    setup()
    const tab = screen.getByRole('tab', { name: 'Tổng quan' })
    tab.focus()
    await userEvent.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: 'Kiến trúc', selected: true })).toHaveFocus()
    await userEvent.keyboard('{End}')
    expect(screen.getByRole('tab', { name: 'Nâng cấp', selected: true })).toHaveFocus()
    await userEvent.keyboard('{Home}')
    expect(tab).toHaveFocus()
    expect(screen.getByRole('tabpanel', { name: 'Tổng quan' })).toBeInTheDocument()
    screen.getByRole('tab', { name: 'Graph' }).focus()
    await userEvent.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: 'Báo cáo', selected: true })).toHaveFocus()
  })

  it('mở tệp từ thanh Duyệt tệp bằng bàn phím, không buộc qua thẻ Graph', async () => {
    const file = { ...gnode('lib/a.dart#file', 'a.dart'), kind: 'file' as const, line_start: 1 }
    const child = { id: 1, source: '.#repository', target: file.id, type: 'CONTAINS' as const, evidence: null,
      subtype: null, confidence: 'EXTRACTED' as const, confidence_score: 1, origin: 'ast' as const }
    const neighbors = vi.fn(async () => ({ nodes: [file], edges: [child], truncated: false }))
    installNexgraph({ graph: { neighbors } })
    render(<WorkspaceScreen project={project()} />)
    const item = await screen.findByRole('treeitem', { name: 'a.dart' })
    item.focus()
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByRole('tab', { name: 'a.dart', selected: true })).toBeInTheDocument()
    expect(await screen.findByLabelText('editor')).toBeInTheDocument()
  })

  it('initialTab="tree" mở cột duyệt tệp và giữ editor đã mở cùng bản nháp (không tạo thẻ Cây trên thanh tab)', async () => {
    const folder = { ...gnode('lib#directory', 'lib'), file: 'lib', kind: 'directory' as const }
    const file = { ...gnode('lib/a.dart#file', 'a.dart'), kind: 'file' as const, line_start: 1 }
    const child = (source: string, target: string) => ({ id: 1, source, target, type: 'CONTAINS' as const, evidence: null,
      subtype: null, confidence: 'EXTRACTED' as const, confidence_score: 1, origin: 'ast' as const })
    const neighbors = vi.fn(async (_pid: string, query: { node: string }) => query.node === '.#repository'
      ? { nodes: [folder], edges: [child('.#repository', folder.id)], truncated: false }
      : { nodes: [file], edges: [child(folder.id, file.id)], truncated: false })
    installNexgraph({ graph: { neighbors } })
    render(<WorkspaceScreen project={project()} initialTab="tree" />)
    const sidebar = screen.getByRole('complementary', { name: 'Duyệt tệp' })
    expect(screen.queryByRole('tab', { name: 'Cây' })).not.toBeInTheDocument()
    await userEvent.click(await within(sidebar).findByText('lib'))
    await userEvent.click(await within(sidebar).findByText('a.dart'))
    const editor = await within(screen.getByRole('tabpanel', { name: 'a.dart' })).findByLabelText('editor')
    expect(within(sidebar).getByRole('treeitem', { name: 'a.dart', selected: true })).toBeVisible()
    // GUI-01: chỉ 1 thẻ duy nhất (chế độ xem trước, không sinh trùng 'Xem trước a.dart').
    expect(screen.queryByRole('tab', { name: 'Xem trước a.dart' })).not.toBeInTheDocument()
    const tab = screen.getByRole('tab', { name: 'a.dart', selected: true })
    expect(tab.closest('.file-tab')).toHaveAttribute('data-preview', 'true')
    await userEvent.type(editor, 'nháp')
    expect(editor).toBeVisible()
    // Sửa nội dung tự thăng cấp thẻ xem trước thành thẻ thường.
    expect(tab.closest('.file-tab')).not.toHaveAttribute('data-preview')
    expect(within(sidebar).getByRole('treeitem', { name: 'lib', expanded: true })).toBeVisible()
    expect(editor).toHaveValue('nháp')
    expect(screen.getByRole('complementary', { name: 'Duyệt tệp' })).toBeVisible()
  })

  it('xem trước markdown chỉ active một code-viewer và không sinh trùng thẻ README.md', async () => {
    const entries = [{ path: 'README.md', name: 'README.md', kind: 'file' as const }]
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.click(await screen.findByRole('treeitem', { name: 'README.md' }))
    expect(await screen.findByRole('tab', { name: 'Xem trước README.md', selected: true })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'README.md' })).not.toBeInTheDocument()
    expect(activeViewers()).toHaveLength(1)
    expect(activeViewers()[0]).toHaveClass('markdown-preview')
  })

  it('GUI-01: bấm 1 lần thay thế 1 thẻ xem trước duy nhất, bấm đúp ghim thành thẻ thường, bật Thêm tệp đang mở', async () => {
    const entries = [
      { path: 'a.dart', name: 'a.dart', kind: 'file' as const },
      { path: 'b.dart', name: 'b.dart', kind: 'file' as const }
    ]
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.click(await screen.findByRole('treeitem', { name: 'a.dart' }))
    expect(await screen.findByRole('tab', { name: 'a.dart', selected: true })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Xem trước a.dart' })).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'a.dart' }).closest('.file-tab')).toHaveAttribute('data-preview', 'true')
    // Nút Thêm tệp đang mở hoạt động ngay trên thẻ đang xem trước.
    expect(screen.getByRole('button', { name: 'Thêm tệp đang mở' })).toBeEnabled()
    const viewers = activeViewers()
    expect(viewers).toHaveLength(1)
    expect(viewers[0]).not.toHaveClass('markdown-preview')
    expect(within(viewers[0]).getByLabelText('editor')).toBeInTheDocument()

    // Bấm 1 lần tệp khác thay thế thẻ xem trước cũ — không chồng chất thẻ.
    await userEvent.click(screen.getByRole('treeitem', { name: 'b.dart' }))
    expect(screen.getByRole('tab', { name: 'b.dart', selected: true })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'a.dart' })).not.toBeInTheDocument()

    // Bấm đúp ghim thành thẻ thường, sau đó bấm 1 lần a.dart sẽ giữ cả 2 thẻ.
    await userEvent.dblClick(screen.getByRole('treeitem', { name: 'b.dart' }))
    expect(screen.getByRole('tab', { name: 'b.dart' }).closest('.file-tab')).not.toHaveAttribute('data-preview')
    await userEvent.click(screen.getByRole('treeitem', { name: 'a.dart' }))
    expect(screen.getByRole('tab', { name: 'b.dart' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'a.dart', selected: true })).toBeInTheDocument()
  })

  it('double-click file trong cây bỏ thẻ xem trước zombie', async () => {
    const entries = [{ path: 'a.dart', name: 'a.dart', kind: 'file' as const }]
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.dblClick(await screen.findByRole('treeitem', { name: 'a.dart' }))
    expect(await screen.findByRole('tab', { name: 'a.dart', selected: true })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Xem trước a.dart' })).not.toBeInTheDocument()
  })

  it('lệnh view:tree của Code-OSS mở cây bên trái và giao việc mở tệp cho editor của nền', async () => {
    const file = { ...gnode('lib/a.dart#file', 'a.dart'), kind: 'file' as const, line_start: 1 }
    const child = { id: 1, source: '.#repository', target: file.id, type: 'CONTAINS' as const, evidence: null,
      subtype: null, confidence: 'EXTRACTED' as const, confidence_score: 1, origin: 'ast' as const }
    const { api } = installNexgraph({ graph: { neighbors: vi.fn(async () => ({ nodes: [file], edges: [child], truncated: false })) } })
    let handle!: (name: string, arg?: unknown) => void
    const openFile = vi.fn(async () => {})
    window.nexgraph.host = { folder: '/demo', openFile, onCommand: (callback) => { handle = callback; return () => {} }, emit: vi.fn(async () => {}) }
    render(<WorkspaceScreen project={project()} initialCommand={{ name: 'view:tree' }} />)
    const sidebar = await screen.findByRole('complementary', { name: 'Duyệt tệp' })
    act(() => handle('view:tree'))
    expect(screen.queryByRole('tab', { name: 'Cây' })).not.toBeInTheDocument()
    await userEvent.click(await within(sidebar).findByRole('treeitem', { name: 'a.dart' }))
    expect(openFile).toHaveBeenCalledWith('lib/a.dart', 1, undefined)
    expect(api.fs.read).not.toHaveBeenCalled()
    expect(sidebar).toBeVisible()
  })

  it('nạp lại sơ đồ đang mở từ công bố đồ thị của đúng dự án', async () => {
    const block = (label: string) => ({ id: 'dir:src', label, kind: 'directory' as const, size: 1, symbols: 1, drillable: true })
    const architecture = vi.fn()
      .mockResolvedValueOnce({ parent: null, links: [], blocks: [block('Trước cập nhật')] })
      .mockResolvedValueOnce({ parent: null, links: [], blocks: [block('Sau cập nhật')] })
    const { emit } = installNexgraph({ graph: { architecture } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.click(screen.getByRole('tab', { name: 'Kiến trúc' }))
    expect(await screen.findByText('Trước cập nhật')).toBeInTheDocument()
    act(() => emit({ type: 'graph_updated', project_id: 'p2' }))
    expect(architecture).toHaveBeenCalledTimes(1)
    act(() => emit({ type: 'graph_updated', project_id: 'p1' }))
    expect(await screen.findByText('Sau cập nhật')).toBeInTheDocument()
    expect(screen.queryByText('Trước cập nhật')).not.toBeInTheDocument()
  })

  it('mở yêu cầu panel từ Code-OSS một lần và giữ thanh hoạt động ở nền', async () => {
    installNexgraph()
    window.nexgraph.host = { folder: '/demo', openFile: vi.fn(async () => {}), onCommand: vi.fn(() => () => {}), emit: vi.fn(async () => {}) }
    render(<StrictMode><WorkspaceScreen project={project()} initialCommand={{ name: 'panel:search' }} /></StrictMode>)
    expect(await screen.findByLabelText('Tìm trong đồ thị', { selector: 'input' })).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Thanh hoạt động' })).not.toBeInTheDocument()
  })

  it('toggles the search panel from the activity bar', async () => {
    setup()
    const btn = screen.getByRole('button', { name: 'Tìm trong đồ thị' })
    expect(btn).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(btn)
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(btn)
    expect(btn).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByLabelText('Tìm trong đồ thị', { selector: 'input' })).not.toBeInTheDocument()
    await userEvent.click(btn)
    expect(screen.getByLabelText('Tìm trong đồ thị', { selector: 'input' })).toBeInTheDocument()
  })

  it('Tìm symbol mở mã tệp:dòng của kết quả, nút phụ vẫn mở node trên Graph (A3 #2)', async () => {
    const { neighbors } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Tìm trong đồ thị' }))
    await userEvent.type(screen.getByLabelText('Tìm trong đồ thị', { selector: 'input' }), 'login')
    const result = await screen.findByRole('button', { name: /lib\/a\.dart:3/ }, { timeout: 2000 })
    fireEvent.click(result)
    // Mở đúng tệp trong editor, không đổi sang tab Graph.
    expect(await screen.findByRole('tab', { name: 'a.dart', selected: true })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Graph', selected: true })).not.toBeInTheDocument()
    // Đường xem trên graph vẫn còn ở nút phụ.
    fireEvent.click(screen.getByRole('button', { name: 'Xem trên graph' }))
    expect(screen.getByRole('tab', { name: 'Graph', selected: true })).toBeInTheDocument()
    await waitFor(() => expect(neighbors).toHaveBeenCalledWith('p1', expect.objectContaining({ node: 'lib/a.dart::AuthService.login#method' })))
    expect(await screen.findByText('lib/a.dart:3–9')).toBeInTheDocument() // NodeInspector của nút đã chọn
  })
})

describe('WorkspaceScreen: changes', () => {
  const changes = emptyChanges({
    changed_files: [{ path: 'lib/a.dart', status: 'M', old_path: null }],
    changed_nodes: [gnode('lib/a.dart::AuthService.login#method', 'login')],
    impacted: [{ node: gnode('lib/b.dart::build#method', 'build'), score: 1, hops: 1 }]
  })

  it('watches the project folder while mounted and stops on unmount', async () => {
    const { api } = installNexgraph()
    const { unmount } = render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await waitFor(() => expect(api.watch.start).toHaveBeenCalledTimes(1))
    expect(api.watch.start).toHaveBeenCalledWith('p1')
    unmount()
    expect(api.watch.stop).toHaveBeenCalledWith('p1')
  })

  it('opens the Vùng ảnh hưởng panel and jumps to the Graph tab with the node highlighted', async () => {
    const neighbors = vi.fn(async (_p: string, q: { node: string }) => ({ nodes: [gnode(q.node, 'build')], edges: [], truncated: false }))
    const { api } = installNexgraph({ graph: { changes: vi.fn(async () => changes), neighbors } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await userEvent.click(screen.getByRole('button', { name: 'Vùng ảnh hưởng' }))
    const impacted = await screen.findByRole('region', { name: 'Vùng ảnh hưởng' })
    expect(api.graph.changes).toHaveBeenCalled()
    await userEvent.click(within(impacted).getByRole('button', { name: /build/ }))
    expect(screen.getByRole('tab', { name: 'Graph', selected: true })).toBeInTheDocument()
    await waitFor(() => expect(neighbors).toHaveBeenCalledWith('p1', expect.objectContaining({ node: 'lib/b.dart::build#method' })))
    expect(await screen.findByText('ảnh hưởng')).toBeInTheDocument()
  })
})

describe('WorkspaceScreen: editor tabs', () => {
  const read = () => vi.fn(async () => ({ text: 'one\ntwo\nthree', eol: '\n' as const, bom: false, mtimeMs: 1, version: 'initial', readOnly: false }))

  async function openFromSearch(over: Parameters<typeof installNexgraph>[0] = {}) {
    const code = read()
    const neighbors = vi.fn(async (_p: string, q: { node: string }) => hood(q.node))
    const search = vi.fn(async () => [{ node: gnode('lib/a.dart::AuthService.login#method', 'login'), score: 2 }])
    const { api } = installNexgraph({ ...over, fs: { read: code }, graph: { neighbors, search } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await userEvent.click(screen.getByRole('button', { name: 'Tìm trong đồ thị' }))
    await userEvent.type(screen.getByLabelText('Tìm trong đồ thị', { selector: 'input' }), 'login')
    await userEvent.click(await screen.findByText('login'))
    // Kết quả chính mở mã; nút phụ vẫn chọn node trên graph để lấy NodeInspector.
    await userEvent.click(await screen.findByRole('button', { name: 'Xem trên graph' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Mở mã' }))
    return { api, code }
  }

  it('lệnh quay lại/đi tới mở lại đúng tệp và dòng đã điều hướng', async () => {
    recordNavigation('p1', { file: 'a.ts', line: 2, column: 1 })
    recordNavigation('p1', { file: 'b.ts', line: 7, column: 4 })
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries: [], truncated: false })), read: read() } })
    render(<WorkspaceScreen project={project()} />)
    act(() => { runCommand('navigation.back') })
    expect(await screen.findByRole('tab', { name: 'a.ts', selected: true })).toBeTruthy()
    await waitFor(() => expect(revealLines).toHaveBeenCalledWith(2, undefined))

    revealLines.mockClear()
    act(() => { runCommand('navigation.forward') })
    expect(await screen.findByRole('tab', { name: 'b.ts', selected: true })).toBeTruthy()
    await waitFor(() => expect(revealLines).toHaveBeenCalledWith(7, undefined))
  })

  it('chuyển thẻ theo lần dùng gần nhất, ghim và mở lại thẻ đã đóng', async () => {
    localStorage.removeItem('nexgraph.recentFiles:p1')
    const entries = ['a.ts', 'b.ts', 'c.ts'].map((name) => ({ path: name, name, kind: 'file' as const }))
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    render(<WorkspaceScreen project={project()} />)
    for (const name of ['a.ts', 'b.ts', 'c.ts']) await userEvent.dblClick(await screen.findByRole('treeitem', { name }))
    fireEvent.keyDown(document, { key: 'Tab', ctrlKey: true })
    expect(screen.getByRole('tab', { name: 'b.ts', selected: true })).toBeInTheDocument()
    fireEvent.keyUp(window, { key: 'Control' })
    fireEvent.contextMenu(screen.getByRole('tab', { name: 'b.ts' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Ghim thẻ' }))
    fireEvent.contextMenu(screen.getByRole('tab', { name: 'c.ts' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Đóng thẻ khác' }))
    expect(screen.getByRole('tab', { name: 'b.ts' })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'a.ts' })).toBeNull()
    fireEvent.keyDown(document, { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true })
    expect(screen.getByRole('tab', { name: 'a.ts', selected: true })).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem('nexgraph.recentFiles:p1') ?? '[]')[0]).toBe('a.ts')
  })
  it('Ctrl+1 và Alt+0 chọn thẻ đầu và thẻ cuối', async () => {
    const entries = ['a.ts', 'b.ts', 'c.ts'].map((name) => ({ path: name, name, kind: 'file' as const }))
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    render(<WorkspaceScreen project={project()} />)
    for (const name of ['a.ts', 'b.ts', 'c.ts']) await userEvent.dblClick(await screen.findByRole('treeitem', { name }))
    fireEvent.keyDown(document, { key: '1', code: 'Digit1', ctrlKey: true })
    expect(screen.getByRole('tab', { name: 'a.ts', selected: true })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: '0', code: 'Digit0', altKey: true })
    expect(screen.getByRole('tab', { name: 'c.ts', selected: true })).toBeInTheDocument()
  })
  it('kéo thả thay đổi thứ tự các thẻ tệp', async () => {
    const entries = ['a.ts', 'b.ts', 'c.ts'].map((name) => ({ path: name, name, kind: 'file' as const }))
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    render(<WorkspaceScreen project={project()} />)
    for (const name of ['a.ts', 'b.ts', 'c.ts']) await userEvent.dblClick(await screen.findByRole('treeitem', { name }))
    const tabNames = () => Array.from(document.querySelectorAll<HTMLElement>('.ws-tabs .file-tab .tab-name')).map((node) => node.textContent?.trim() ?? '').filter((name) => !name.startsWith('Xem trước'))
    expect(tabNames()).toEqual(['a.ts', 'b.ts', 'c.ts'])
    const data: Record<string, string> = {}
    const dataTransfer = {
      setData: (type: string, value: string) => { data[type] = value },
      getData: (type: string) => data[type] ?? '', effectAllowed: '', dropEffect: ''
    }
    fireEvent.dragStart(screen.getByRole('tab', { name: 'a.ts' }).closest('.file-tab') as HTMLElement, { dataTransfer })
    fireEvent.dragOver(screen.getByRole('tab', { name: 'c.ts' }).closest('.file-tab') as HTMLElement, { dataTransfer })
    fireEvent.drop(screen.getByRole('tab', { name: 'c.ts' }).closest('.file-tab') as HTMLElement, { dataTransfer })
    expect(tabNames()).toEqual(['b.ts', 'c.ts', 'a.ts'])
  })
  it('thứ tự hàng: Tổng quan + đường dẫn trên cùng, tính năng ở giữa, tệp đang mở ở hàng riêng bên dưới', async () => {
    const entries = [{ path: 'a.ts', name: 'a.ts', kind: 'file' as const }]
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    render(<WorkspaceScreen project={project()} onBack={() => {}} />)
    expect(await screen.findByRole('tab', { name: 'Kiến trúc' })).toBeInTheDocument()
    const head = document.querySelector('.ws-head') as HTMLElement
    expect(within(head).getByRole('button', { name: '← Tổng quan' })).toBeInTheDocument()
    expect(head.querySelector('.ws-path')?.textContent).toContain('demo')
    // Chưa mở tệp nào: chỉ có hàng tính năng, không có hàng thẻ tệp.
    expect(document.querySelector('.ws-file-row')).toBeNull()
    await userEvent.dblClick(await screen.findByRole('treeitem', { name: 'a.ts' }))
    expect(await screen.findByRole('tab', { name: 'a.ts', selected: true })).toBeInTheDocument()
    const featureTabs = document.querySelector('.ws-feature-tabs') as HTMLElement
    const fileTabs = document.querySelector('.ws-file-tabs') as HTMLElement
    expect(featureTabs).not.toBeNull()
    expect(fileTabs).not.toBeNull()
    // Tệp mở nằm ở hàng dưới, không ngang hàng với các tính năng.
    expect(within(fileTabs).getByRole('tab', { name: 'a.ts' })).toBeInTheDocument()
    expect(within(featureTabs).queryByRole('tab', { name: 'a.ts' })).toBeNull()
    expect(within(featureTabs).getByRole('tab', { name: 'Kiến trúc' })).toBeInTheDocument()
    expect(within(fileTabs).queryByRole('tab', { name: 'Kiến trúc' })).toBeNull()
    // Thứ tự DOM: header (Tổng quan + đường dẫn) → hàng tính năng → hàng tệp → nội dung.
    const panel = screen.getByRole('tabpanel', { name: 'a.ts' })
    expect(head.compareDocumentPosition(featureTabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(featureTabs.compareDocumentPosition(fileTabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(fileTabs.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
  it('hàng Tổng quan + đường dẫn portal lên thanh trên cùng cùng hàng với project/nhánh khi có WorkbenchBar', async () => {
    installNexgraph()
    const tree = (hidden = false) => (
      <div style={{ width: 1000, height: 700 }}>
        <WorkbenchBar project={project()} />
        <WorkspaceScreen project={project()} onBack={() => {}} hidden={hidden} />
      </div>
    )
    const view = render(tree())
    expect(await screen.findByRole('tab', { name: 'Kiến trúc' })).toBeInTheDocument()
    const bar = document.querySelector('.workbench-bar') as HTMLElement
    await waitFor(() => expect(bar.querySelector('.workbench-branch')?.textContent).toContain('main'))
    // ← Tổng quan + đường dẫn nằm trong thanh trên cùng, cùng hàng với project/nhánh.
    const head = bar.querySelector('[data-workbench-center-actions] .ws-head') as HTMLElement
    expect(head).not.toBeNull()
    expect(within(head).getByRole('button', { name: '← Tổng quan' })).toBeInTheDocument()
    expect(head.querySelector('.ws-path')?.textContent).toContain('demo')
    expect(document.querySelector('.workspace-shell .ws-head')).toBeNull()
    // Hàng tính năng vẫn ở đầu vùng giữa, dưới thanh trên cùng.
    expect(document.querySelector('.workspace-shell .ws-feature-tabs')).not.toBeNull()
    // Workspace đang ẩn (màn khác phủ lên): hàng Tổng quan về lại inline trong vùng giữa đã ẩn,
    // không nằm lại trên thanh trên cùng.
    view.rerender(tree(true))
    expect(document.querySelector('.workbench-bar .ws-head')).toBeNull()
    expect(document.querySelector('.workspace-shell .ws-head')).not.toBeNull()
  })
  it('chữ Tổng quan thẳng hàng với chữ Kiến trúc bên dưới khi portal lên thanh trên cùng', async () => {
    // jsdom không có layout thật: giả lập rect để “Tổng quan” ở x=100, chữ thẻ đầu tiên ở x=150;
    // canh thẳng dòng phải bù đúng 50px vào padding-left của vùng chứa trên thanh trên cùng.
    const rect = (left: number): DOMRect => ({
      x: left, y: 0, width: left === 0 ? 0 : 10, height: left === 0 ? 0 : 10,
      top: 0, right: left + 10, bottom: 10, left, toJSON: () => ({})
    } as DOMRect)
    const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList?.contains('ws-back-text')) return rect(100)
      if (this.tagName === 'SPAN' && this.closest('.ws-feature-tabs')) return rect(150)
      return rect(0)
    })
    try {
      installNexgraph()
      render(<div style={{ width: 1000, height: 700 }}><WorkbenchBar project={project()} /><WorkspaceScreen project={project()} onBack={() => {}} /></div>)
      expect(await screen.findByRole('tab', { name: 'Kiến trúc' })).toBeInTheDocument()
      const slot = document.querySelector<HTMLElement>('[data-workbench-center-actions]') as HTMLElement
      await waitFor(() => expect(slot.style.paddingLeft).toBe('50px'))
    } finally {
      spy.mockRestore()
    }
  })
  it('click giữa đóng đúng thẻ tệp', async () => {
    const entries = ['a.ts', 'b.ts', 'c.ts'].map((name) => ({ path: name, name, kind: 'file' as const }))
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    render(<WorkspaceScreen project={project()} />)
    for (const name of ['a.ts', 'b.ts', 'c.ts']) await userEvent.dblClick(await screen.findByRole('treeitem', { name }))
    fireEvent(screen.getByRole('tab', { name: 'b.ts' }), new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    expect(screen.queryByRole('tab', { name: 'b.ts' })).toBeNull()
    expect(screen.getByRole('tab', { name: 'a.ts' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'c.ts' })).toBeInTheDocument()
  })
  it('nút khoá và lệnh editor.toggle_read_only bật/tắt chế độ chỉ đọc thật', async () => {
    const entries = [{ path: 'a.ts', name: 'a.ts', kind: 'file' as const }]
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })), read: read() } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.dblClick(await screen.findByRole('treeitem', { name: 'a.ts' }))
    const editor = await within(screen.getByRole('tabpanel', { name: 'a.ts' })).findByLabelText('editor')
    expect((editor as HTMLTextAreaElement).readOnly).toBe(false)
    await userEvent.click(screen.getByRole('button', { name: 'Khóa chỉ đọc a.ts' }))
    expect((editor as HTMLTextAreaElement).readOnly).toBe(true)
    expect(screen.getByRole('button', { name: 'Bỏ khóa chỉ đọc a.ts' })).toHaveAttribute('aria-pressed', 'true')
    act(() => { runCommand('editor.toggle_read_only') })
    expect((editor as HTMLTextAreaElement).readOnly).toBe(false)
  })
  it('readOnly từ đĩa không bật nút khoá và không ghi đè khoá của người dùng', async () => {
    let disk = { text: 'one\ntwo\nthree', eol: '\n' as const, bom: false, mtimeMs: 1, version: 'ro-1', readOnly: true }
    const code = vi.fn(async () => disk)
    const entries = [{ path: 'a.ts', name: 'a.ts', kind: 'file' as const }]
    const { emit } = installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })), read: code } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.dblClick(await screen.findByRole('treeitem', { name: 'a.ts' }))
    const editor = await within(screen.getByRole('tabpanel', { name: 'a.ts' })).findByLabelText('editor')
    expect((editor as HTMLTextAreaElement).readOnly).toBe(true)
    expect(screen.getByRole('button', { name: 'Khóa chỉ đọc a.ts' })).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(screen.getByRole('button', { name: 'Khóa chỉ đọc a.ts' }))
    expect(screen.getByRole('button', { name: 'Bỏ khóa chỉ đọc a.ts' })).toHaveAttribute('aria-pressed', 'true')
    disk = { ...disk, version: 'ro-2', readOnly: false }
    await act(async () => { emit({ type: 'changes_updated', project_id: 'p1' }) })
    await waitFor(() => expect(code.mock.calls.length).toBeGreaterThan(1))
    expect(screen.getByRole('button', { name: 'Bỏ khóa chỉ đọc a.ts' })).toHaveAttribute('aria-pressed', 'true')
    expect((editor as HTMLTextAreaElement).readOnly).toBe(true)
  })
  it('đổi tên tệp đang khoá thì khoá theo path mới', async () => {
    let entries = [{ path: 'old.ts', name: 'old.ts', kind: 'file' as const }]
    const list = vi.fn(async () => ({ entries, truncated: false }))
    const rename = vi.fn(async (_pid: string, _from: string, to: string) => { entries = [{ path: to, name: to, kind: 'file' }] })
    installNexgraph({ fs: { list, rename, trash: vi.fn(async () => {}), createFile: vi.fn(async () => {}) } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.click(await screen.findByRole('treeitem', { name: 'old.ts' }))
    await userEvent.click(screen.getByRole('button', { name: 'Khóa chỉ đọc old.ts' }))
    expect(screen.getByRole('button', { name: 'Bỏ khóa chỉ đọc old.ts' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'old.ts' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Đổi tên' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Đổi tên' }), { target: { value: 'new.ts' } })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Đổi tên' }), { key: 'Enter' })
    expect(await screen.findByRole('button', { name: 'Bỏ khóa chỉ đọc new.ts' })).toHaveAttribute('aria-pressed', 'true')
  })
  it('đóng rồi mở lại cùng path thì khoá được xoá', async () => {
    const entries = [{ path: 'a.ts', name: 'a.ts', kind: 'file' as const }]
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })), read: read() } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.click(await screen.findByRole('treeitem', { name: 'a.ts' }))
    await userEvent.click(screen.getByRole('button', { name: 'Khóa chỉ đọc a.ts' }))
    expect(screen.getByRole('button', { name: 'Bỏ khóa chỉ đọc a.ts' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: 'Đóng a.ts' }))
    expect(screen.queryByRole('button', { name: 'Bỏ khóa chỉ đọc a.ts' })).toBeNull()
    await userEvent.click(screen.getByRole('treeitem', { name: 'a.ts' }))
    expect(screen.getByRole('button', { name: 'Khóa chỉ đọc a.ts' })).toHaveAttribute('aria-pressed', 'false')
  })
  it('cây đổi tên và xoá cập nhật thẻ đang mở', async () => {
    let entries = [{ path: 'old.ts', name: 'old.ts', kind: 'file' as const }]
    const list = vi.fn(async () => ({ entries, truncated: false }))
    const rename = vi.fn(async (_pid: string, _from: string, to: string) => { entries = [{ path: to, name: to, kind: 'file' }] })
    const trash = vi.fn(async () => { entries = [] })
    installNexgraph({ fs: { list, createFile: vi.fn(), rename, trash } })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<WorkspaceScreen project={project()} />)
    await userEvent.click(await screen.findByRole('treeitem', { name: 'old.ts' }))
    const row = screen.getByRole('treeitem', { name: 'old.ts' })
    fireEvent.contextMenu(row)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Đổi tên' }))
    const input = screen.getByRole('textbox', { name: 'Đổi tên' })
    fireEvent.change(input, { target: { value: 'new.ts' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByRole('tab', { name: 'new.ts', selected: true })).toBeInTheDocument()
    const renamed = await screen.findByRole('treeitem', { name: 'new.ts' })
    renamed.focus()
    fireEvent.keyDown(renamed, { key: 'Delete' })
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'new.ts' })).toBeNull())
    confirm.mockRestore()
  })


  it('Ctrl+B và Ctrl+J ẩn hiện panel trái và terminal', () => {
    installNexgraph()
    render(<WorkspaceScreen project={project()} />)
    expect(screen.getByRole('complementary', { name: 'Duyệt tệp' })).toBeVisible()
    fireEvent.keyDown(document, { key: 'b', code: 'KeyB', ctrlKey: true })
    expect(screen.queryByRole('complementary', { name: 'Duyệt tệp' })).toBeNull()
    fireEvent.keyDown(document, { key: 'b', code: 'KeyB', ctrlKey: true })
    expect(screen.getByRole('complementary', { name: 'Duyệt tệp' })).toBeVisible()
    fireEvent.keyDown(document, { key: 'j', code: 'KeyJ', ctrlKey: true })
    expect(screen.getByRole('region', { name: 'Terminal' })).toBeVisible()
    fireEvent.keyDown(document, { key: 'j', code: 'KeyJ', ctrlKey: true })
    expect(screen.queryByRole('region', { name: 'Terminal' })).toBeNull()
  })

  it('sends the pinned unsaved editor snapshot and flushes dirty metadata before AI inference', async () => {
    const target = { runtime: 'nex' as const, provider: 'openai', baseUrl: 'https://api.openai.com/v1', accountId: 'account-a' }
    const prompt = vi.fn(async () => {})
    const { api } = await openFromSearch({ ai: {
      getSettings: vi.fn(async () => ({ ...target, model: 'test-model', hasKey: false })), hasConsent: vi.fn(async () => true)
    }, agent: { prompt } })
    const editor = await screen.findByLabelText('editor')
    fireEvent.input(editor, { target: { value: 'draft\nselected source' } })
    const attach = screen.getByRole('button', { name: 'Thêm tệp đang mở' })
    await waitFor(() => expect(attach).toBeEnabled())
    await userEvent.click(attach)
    fireEvent.input(editor, { target: { value: 'later unsent changes' } })
    await userEvent.type(screen.getByPlaceholderText(/Hỏi về dự án/), 'Explain this draft{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalledWith('p1', 'Explain this draft', target, { context: [{
      kind: 'file', file: 'lib/a.dart', start: 1, end: 2, text: 'draft\nselected source', version: 'initial', dirty: true
    }] }))
    expect(api.agent.editorState).toHaveBeenLastCalledWith('p1', [{ file: 'lib/a.dart', version: 'initial', dirty: true }])
    expect(vi.mocked(api.agent.editorState).mock.invocationCallOrder.at(-1)).toBeLessThan(prompt.mock.invocationCallOrder[0])
    expect(editor).toHaveValue('later unsent changes')
  })

  it('resizes the AI pane with the keyboard and keeps the width when reopening chat', async () => {
    await openFromSearch()
    const handle = screen.getByRole('separator', { name: 'Độ rộng trợ lý AI' })
    fireEvent.keyDown(handle, { key: 'Home' })
    const before = Number(handle.getAttribute('aria-valuenow'))
    const next = String(Math.min(Number(handle.getAttribute('aria-valuemax')), before + 20))
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(handle).toHaveAttribute('aria-valuenow', next)
    // Khi khung chat đang mở nhưng focus ngoài chat: Ctrl+L lần 1 đưa focus vào ô soạn, lần 2 mới đóng.
    fireEvent.keyDown(document, { key: 'l', ctrlKey: true })
    expect(screen.getByPlaceholderText(/Hỏi về dự án/)).toHaveFocus()
    fireEvent.keyDown(document, { key: 'l', ctrlKey: true })
    expect(screen.queryByRole('separator', { name: 'Độ rộng trợ lý AI' })).toBeNull()
    fireEvent.keyDown(document, { key: 'l', ctrlKey: true })
    expect(screen.getByRole('separator', { name: 'Độ rộng trợ lý AI' })).toHaveAttribute('aria-valuenow', next)
  })

  it('opens a file tab from the inspector, once per file, and closes back to the previous tab', async () => {
    const { code } = await openFromSearch()
    expect(await screen.findByRole('tab', { name: 'a.dart', selected: true })).toBeInTheDocument()
    expect(code).toHaveBeenCalledWith('p1', 'lib/a.dart')
    expect(await screen.findByLabelText('editor')).toHaveValue('one\ntwo\nthree')
    await userEvent.click(screen.getByRole('tab', { name: 'Graph' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Mở mã' }))
    expect(screen.getAllByRole('tab', { name: 'a.dart' })).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: 'Đóng a.dart' }))
    expect(screen.queryByRole('tab', { name: 'a.dart' })).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Graph', selected: true })).toBeInTheDocument()
  })

  it('opens code at the evidence line from the architecture arrow list', async () => {
    const evidence = [{ file: 'lib/a.dart', line: 2, edge: { id: 1, source: 'lib/a.dart::A.run#method', target: 'lib/b.dart::B.go#method', type: 'CALLS',
      subtype: null, confidence: 'INFERRED' as const, confidence_score: 0.9, origin: 'resolver', evidence: { file: 'lib/a.dart', line: 2, col: 0 } } }]
    installNexgraph({ fs: { read: read() }, graph: {
      architecture: vi.fn(async () => ({ parent: null, links: [{ from: 'dir:lib', to: 'dir:test', count: 1, types: { CALLS: 1 } }],
        blocks: [{ id: 'dir:lib', label: 'lib', kind: 'directory' as const, size: 1, symbols: 1, drillable: true },
                 { id: 'dir:test', label: 'test', kind: 'directory' as const, size: 1, symbols: 1, drillable: true }] })),
      archEvidence: vi.fn(async () => evidence)
    } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await userEvent.click(screen.getByRole('tab', { name: 'Kiến trúc' }))
    await userEvent.click(await screen.findByRole('button', { name: /lib → test/ }))
    await userEvent.click(await screen.findByRole('button', { name: /lib\/a\.dart:2/ }))
    expect(await screen.findByRole('tab', { name: 'a.dart', selected: true })).toBeInTheDocument()
    await waitFor(() => expect(revealLines).toHaveBeenCalledWith(2, undefined))
  })

  it('đóng thẻ chưa lưu thì hỏi xác nhận; huỷ thì giữ thẻ, đồng ý thì đóng', async () => {
    await openFromSearch()
    await userEvent.type(await screen.findByLabelText('editor'), 'x')
    expect(document.querySelector('.dirty-dot')).not.toBeNull()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    await userEvent.click(screen.getByRole('button', { name: 'Đóng a.dart' }))
    expect(confirm).toHaveBeenCalledWith('a.dart có thay đổi chưa lưu. Đóng và bỏ các thay đổi này?')
    expect(screen.getByRole('tab', { name: 'a.dart' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Đóng a.dart' }))
    expect(screen.queryByRole('tab', { name: 'a.dart' })).not.toBeInTheDocument()
    confirm.mockRestore()
  })

  it('còn tệp chưa lưu thì chặn beforeunload; lưu/không sửa thì không chặn', async () => {
    const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented }
    await openFromSearch()
    expect(unload()).toBe(false)
    await userEvent.type(await screen.findByLabelText('editor'), 'x')
    expect(unload()).toBe(true)
  })

  it('rời workspace thì đóng phiên agent của dự án', () => {
    const { api } = installNexgraph()
    const view = render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    expect(api.agent.close).not.toHaveBeenCalled()
    view.unmount()
    expect(api.agent.close).toHaveBeenCalledWith('p1')
  })

  it('đổi sang thẻ khác rồi quay lại vẫn giữ nội dung đang sửa và dấu ●', async () => {
    await openFromSearch()
    const ta = await screen.findByLabelText('editor')
    await userEvent.type(ta, 'x')
    await userEvent.click(screen.getByRole('tab', { name: 'Graph' }))
    expect(ta).not.toBeVisible()
    expect(document.querySelector('.dirty-dot')).not.toBeNull()
    await userEvent.click(screen.getByRole('tab', { name: 'a.dart' }))
    expect(screen.getByLabelText('editor')).toBe(ta)
    expect(ta).toBeVisible()
    expect(ta).toHaveValue('one\ntwo\nthreex')
  })

  it('rời dự án khi còn tệp chưa lưu thì hỏi; huỷ thì ở lại', async () => {
    const neighbors = vi.fn(async (_p: string, q: { node: string }) => hood(q.node))
    const search = vi.fn(async () => [{ node: gnode('lib/a.dart::AuthService.login#method', 'login'), score: 2 }])
    installNexgraph({ fs: { read: read() }, graph: { neighbors, search } })
    const onBack = vi.fn()
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} onBack={onBack} /></div>)
    await userEvent.click(screen.getByRole('button', { name: 'Tìm trong đồ thị' }))
    await userEvent.type(screen.getByLabelText('Tìm trong đồ thị', { selector: 'input' }), 'login')
    await userEvent.click(await screen.findByText('login'))
    await userEvent.type(await screen.findByLabelText('editor'), 'x')
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    await userEvent.click(screen.getByRole('button', { name: /Dự án|Quay lại|←/ }))
    expect(confirm).toHaveBeenCalledWith('Còn 1 tệp có thay đổi chưa lưu. Rời khỏi dự án và bỏ các thay đổi này?')
    expect(onBack).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: /Dự án|Quay lại|←/ }))
    expect(onBack).toHaveBeenCalledTimes(1)
    confirm.mockRestore()
  })

  it('đóng thẻ sạch thì không hỏi', async () => {
    await openFromSearch()
    await screen.findByLabelText('editor')
    const confirm = vi.spyOn(window, 'confirm')
    await userEvent.click(screen.getByRole('button', { name: 'Đóng a.dart' }))
    expect(confirm).not.toHaveBeenCalled()
    confirm.mockRestore()
  })

  it('opens the export dialog scoped to the whole project from the Kiến trúc tab', async () => {
    setup()
    await userEvent.click(screen.getByRole('tab', { name: 'Kiến trúc' }))
    await userEvent.click(screen.getByRole('button', { name: 'Xuất…' }))
    expect(screen.getByRole('dialog', { name: 'Xuất đồ thị: demo' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Toàn bộ dự án')).toBeNull() // phạm vi đã là toàn bộ
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Xuất đồ thị: demo' })).toBeNull()
  })

  it('tìm đường: không nối được thì báo và không vẽ cạnh', async () => {
    const a = gnode('lib/a.dart::A.run#method', 'run')
    const b = gnode('lib/b.dart::B.go#method', 'go')
    const paths = vi.fn(async () => ({ nodes: [a, b], edges: [], unconnected: [b.id] }))
    const search = vi.fn(async (_p: string, q: string) => [{ node: q.startsWith('go') ? b : a, score: 1 }])
    installNexgraph({ graph: { neighbors: vi.fn(async (_p: string, q: { node: string }) => ({ nodes: [q.node === b.id ? b : a], edges: [], truncated: false })), search, paths } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await userEvent.click(screen.getByRole('button', { name: 'Tìm trong đồ thị' }))
    await userEvent.type(screen.getByLabelText('Tìm trong đồ thị', { selector: 'input' }), 'run')
    fireEvent.click(await screen.findByRole('button', { name: /run/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Xem trên graph' })) // chọn node trên graph, không mở mã
    const nodeLabel = await within(await flowEl()).findByText('run')
    fireEvent.contextMenu(nodeLabel)
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Tìm đường tới…' }))
    expect(screen.getByRole('status', { name: 'Chế độ chọn đích' })).toHaveTextContent('Bấm node đích')
    const box = screen.getByLabelText('Tìm trong đồ thị', { selector: 'input' })
    await userEvent.clear(box)
    await userEvent.type(box, 'go')
    fireEvent.click(await screen.findByRole('button', { name: /go/ }))
    await waitFor(() => expect(paths).toHaveBeenCalledWith('p1', [a.id, b.id], { maxHops: 4, directed: true, alternatives: 5 }))
    expect(await screen.findByText('Không tìm thấy liên kết trực tiếp trong graph')).toBeInTheDocument()
    expect(document.querySelectorAll('.react-flow__edge')).toHaveLength(0)
  })

  it('vùng ảnh hưởng tô node bị ảnh hưởng và mở panel ảnh hưởng', async () => {
    const a = gnode('lib/a.dart::A.run#method', 'run')
    const c = gnode('lib/c.dart::C.use#method', 'use')
    const impactOf = vi.fn(async () => ({ node: a, impacted: [{ node: c, score: 1, hops: 1 }], tests: [], truncated: false }))
    installNexgraph({ graph: { neighbors: vi.fn(async () => ({ nodes: [a, c], edges: [], truncated: false })),
      search: vi.fn(async () => [{ node: a, score: 1 }]), impactOf } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await userEvent.click(screen.getByRole('button', { name: 'Tìm trong đồ thị' }))
    await userEvent.type(screen.getByLabelText('Tìm trong đồ thị', { selector: 'input' }), 'run')
    fireEvent.click(await screen.findByRole('button', { name: /run/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Xem trên graph' }))
    const flow = await flowEl()
    fireEvent.contextMenu(await within(flow).findByText('run'))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Vùng ảnh hưởng nếu sửa' }))
    expect(impactOf).toHaveBeenCalledWith('p1', a.id)
    expect(await screen.findByText('Ảnh hưởng nếu sửa run')).toBeInTheDocument()
    await waitFor(() => expect(within(flow).getByText('ảnh hưởng')).toBeInTheDocument())
  })

  it('đổi ngôn ngữ áp dụng ngay cho nhãn thẻ workspace', async () => {
    installNexgraph()
    render(<div style={{ width: 1000, height: 700 }}><LocaleHost render={() => <WorkspaceScreen project={project()} />} /></div>)
    expect(await screen.findByRole('tab', { name: 'Kiến trúc' })).toBeInTheDocument()
    act(() => setLocale('en'))
    expect(await screen.findByRole('tab', { name: 'Architecture' })).toBeInTheDocument()
  })

  it('tab Báo cáo: câu hỏi gợi ý chạy Hỏi graph và chuyển sang Graph; Xuất Markdown chọn sẵn markdown', async () => {
    const a = gnode('lib/a.dart::A.run#method', 'run')
    const ask = vi.fn(async () => ({ seeds: [a], nodes: [a], edges: [], truncated: false }))
    const report = vi.fn(async () => ({ god_nodes: [], communities: [], surprising: [], cycles: { cycles: [], total: 0 }, freshness: { indexed_at: null, index_commit: null, head_commit: null, changed_files: 0, stale: false }, gaps: { isolated: { total: 0, nodes: [] }, ambiguous_edges: { total: 0, edges: [] } }, benchmark: null, truncated: false,
      questions: [{ question: 'run làm gì?', why: '' }] }))
    installNexgraph({ graph: { ask, report } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Tổng quan', 'Kiến trúc', 'Kiến trúc C4', 'API', 'Tech stack', 'Hạ tầng & Cấu hình', 'Màn hình', 'Bản đồ', 'Luồng', 'Cơ sở dữ liệu', 'Graph', 'Báo cáo', 'Lịch sử', 'Học dự án', 'Nâng cấp'
    ])
    await userEvent.click(screen.getByRole('tab', { name: 'Cơ sở dữ liệu' }))
    expect(await screen.findByText('Chưa phát hiện bảng cơ sở dữ liệu trong dự án')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('tab', { name: 'Nâng cấp' }))
    expect(await screen.findByText('Cố vấn nâng cấp dự án')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('tab', { name: 'Báo cáo' }))
    await userEvent.click(screen.getByRole('button', { name: 'Xuất Markdown' }))
    expect(screen.getByLabelText('Báo cáo Markdown')).toBeChecked()
    await userEvent.keyboard('{Escape}')
    await userEvent.click(await screen.findByRole('button', { name: 'run làm gì?' }))
    expect(ask).toHaveBeenCalledWith('p1', 'run làm gì?')
    expect(await screen.findByRole('tab', { name: 'Graph', selected: true })).toBeInTheDocument()
    expect(await within(await flowEl()).findByText('run')).toBeInTheDocument()
  })

  it('tab Báo cáo: nút xuất ở dòng cộng đồng mở hộp thoại với phạm vi cộng đồng và xuất đúng scope', async () => {
    const report = vi.fn(async () => ({ god_nodes: [], communities: [{ id: 'com:0', label: 'Xác thực', size: 7, cohesion: 0.42 }], surprising: [], cycles: { cycles: [], total: 0 }, freshness: { indexed_at: null, index_commit: null, head_commit: null, changed_files: 0, stale: false }, gaps: { isolated: { total: 0, nodes: [] }, ambiguous_edges: { total: 0, edges: [] } }, benchmark: null, truncated: false, questions: [] }))
    const run = vi.fn(async () => ({ files: ['/Đồ án/xuất/demo-graph.json'], truncated: false }))
    installNexgraph({ graph: { report }, exporter: { run } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await userEvent.click(screen.getByRole('tab', { name: 'Báo cáo' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Xuất cộng đồng Xác thực' }))
    expect(screen.getByRole('dialog', { name: 'Xuất đồ thị: demo' })).toBeInTheDocument()
    const scopeGroup = screen.getByRole('group', { name: 'Phạm vi' })
    expect(within(scopeGroup).getByRole('radio', { name: 'Cộng đồng Xác thực' })).toBeChecked()
    expect(within(scopeGroup).getByRole('radio', { name: 'Toàn bộ dự án' })).not.toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Chọn thư mục và xuất' }))
    expect(run).toHaveBeenCalledWith('p1', 'html', { kind: 'community', value: 'com:0' }, 'vi')
  })

  it('tab Báo cáo: mở xuất cộng đồng khác khi hộp thoại đang mở thì xuất đúng cộng đồng mới (review #63, Important 2)', async () => {
    const report = vi.fn(async () => ({ god_nodes: [], communities: [
      { id: 'com:0', label: 'go', size: 4, cohesion: 0.5 },
      { id: 'com:1', label: 'java', size: 6, cohesion: 0.7 }
    ], surprising: [], cycles: { cycles: [], total: 0 }, freshness: { indexed_at: null, index_commit: null, head_commit: null, changed_files: 0, stale: false }, gaps: { isolated: { total: 0, nodes: [] }, ambiguous_edges: { total: 0, edges: [] } }, benchmark: null, truncated: false, questions: [] }))
    const run = vi.fn(async () => ({ files: ['/Đồ án/xuất/demo-graph.json'], truncated: false }))
    installNexgraph({ graph: { report }, exporter: { run } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await userEvent.click(screen.getByRole('tab', { name: 'Báo cáo' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Xuất cộng đồng go' }))
    expect(within(screen.getByRole('dialog', { name: 'Xuất đồ thị: demo' })).getByRole('radio', { name: 'Cộng đồng go' })).toBeChecked()
    // Không đóng hộp thoại mà mở thẳng cộng đồng khác (đường bàn phím của QA #63).
    await userEvent.click(screen.getByRole('button', { name: 'Xuất cộng đồng java' }))
    const dialog = screen.getByRole('dialog', { name: 'Xuất đồ thị: demo' })
    expect(within(dialog).getByRole('radio', { name: 'Cộng đồng java' })).toBeChecked()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Chọn thư mục và xuất' }))
    expect(run).toHaveBeenCalledWith('p1', 'html', { kind: 'community', value: 'com:1' }, 'vi')
  })

  it('câu hỏi gợi ý lỗi hoặc không khớp vẫn báo trên tab Graph', async () => {
    const ask = vi.fn().mockRejectedValueOnce({ code: 'bad_param', message: 'Câu hỏi không có từ nào tìm được' })
      .mockResolvedValueOnce({ seeds: [], nodes: [], edges: [], truncated: false })
    const report = vi.fn(async () => ({ god_nodes: [], communities: [], surprising: [], cycles: { cycles: [], total: 0 }, freshness: { indexed_at: null, index_commit: null, head_commit: null, changed_files: 0, stale: false }, gaps: { isolated: { total: 0, nodes: [] }, ambiguous_edges: { total: 0, edges: [] } }, benchmark: null, truncated: false,
      questions: [{ question: 'q1?', why: '' }] }))
    installNexgraph({ graph: { ask, report, neighbors: vi.fn(async () => ({ nodes: [], edges: [], truncated: false })) } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await userEvent.click(screen.getByRole('tab', { name: 'Báo cáo' }))
    await userEvent.click(await screen.findByRole('button', { name: 'q1?' }))
    expect(await screen.findByText('Câu hỏi không có từ nào tìm được')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Graph', selected: true })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('tab', { name: 'Báo cáo' }))
    await userEvent.click(await screen.findByRole('button', { name: 'q1?' }))
    expect(await screen.findByText('Không tìm thấy node nào khớp câu hỏi')).toBeInTheDocument()
  })
})
describe('WorkspaceScreen: multibuffer', () => {
  it('mở thẻ nhiều đoạn từ request và giữ thẻ tệp gốc khi đóng thẻ đó', async () => {
    const file = { ...gnode('lib/a.dart#file', 'a.dart'), kind: 'file' as const, line_start: 1 }
    const child = { id: 1, source: '.#repository', target: file.id, type: 'CONTAINS' as const, evidence: null,
      subtype: null, confidence: 'EXTRACTED' as const, confidence_score: 1, origin: 'ast' as const }
    installNexgraph({ graph: { neighbors: vi.fn(async () => ({ nodes: [file], edges: [child], truncated: false })) } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    const item = await screen.findByRole('treeitem', { name: 'a.dart' })
    item.focus()
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByRole('tab', { name: 'a.dart', selected: true })).toBeInTheDocument()

    act(() => requestMultiBuffer({ id: 'm1', title: 'Hai đoạn', excerpts: buildExcerpts([
      { file: 'lib/a.dart', line: 2 }, { file: 'lib/b.dart', line: 5 }
    ]) }))
    expect(await screen.findByRole('tab', { name: 'Hai đoạn', selected: true })).toBeInTheDocument()
    const pane = screen.getByRole('tabpanel', { name: 'Hai đoạn' })
    expect(within(pane).getByLabelText('lib/a.dart:1-4')).toBeInTheDocument()
    expect(within(pane).getByLabelText('lib/b.dart:3-7')).toBeInTheDocument()
    const multi = must(pane.querySelector<HTMLElement>('.multi-buffer'))
    expect(await within(multi).findAllByLabelText('editor')).toHaveLength(2)

    await userEvent.click(screen.getByRole('button', { name: 'Đóng Hai đoạn' }))
    expect(screen.queryByRole('tab', { name: 'Hai đoạn' })).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'a.dart' })).toBeInTheDocument()
  })

  it('chỉ thẻ nhiều đoạn đang chọn được hiện; đổi thẻ thì đoạn mã ẩn hẳn và không chặn trình soạn thảo bên dưới', async () => {
    const file = { ...gnode('lib/a.dart#file', 'a.dart'), kind: 'file' as const, line_start: 1 }
    const child = { id: 1, source: '.#repository', target: file.id, type: 'CONTAINS' as const, evidence: null,
      subtype: null, confidence: 'EXTRACTED' as const, confidence_score: 1, origin: 'ast' as const }
    installNexgraph({ graph: { neighbors: vi.fn(async () => ({ nodes: [file], edges: [child], truncated: false })) } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    const item = await screen.findByRole('treeitem', { name: 'a.dart' })
    item.focus()
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByRole('tab', { name: 'a.dart', selected: true })).toBeInTheDocument()
    const fileEditor = await screen.findByLabelText('editor') // lúc này mới có editor của tệp a.dart

    act(() => requestMultiBuffer({ id: 'm1', title: 'Thẻ một', excerpts: buildExcerpts([{ file: 'lib/b.dart', line: 5 }, { file: 'lib/c.dart', line: 9 }]) }))
    expect(await screen.findByRole('tab', { name: 'Thẻ một', selected: true })).toBeInTheDocument()
    act(() => requestMultiBuffer({ id: 'm2', title: 'Thẻ hai', excerpts: buildExcerpts([{ file: 'lib/d.dart', line: 2 }, { file: 'lib/e.dart', line: 6 }]) }))
    expect(await screen.findByRole('tab', { name: 'Thẻ hai', selected: true })).toBeInTheDocument()
    const pane = screen.getByRole('tabpanel', { name: 'Thẻ hai' })
    const [first, second] = Array.from(pane.querySelectorAll<HTMLElement>('.multi-buffer'))

    // jsdom không có bố cục nên không dò được phần tử nằm đè: thẻ ẩn phải là display:none thì mới không còn lớp nào đè hay chặn nhấp chuột.
    // Thẻ hai đang chọn: chỉ nó hiện và nhận được nhấp chuột; thẻ một và tệp gốc ẩn.
    expect(first).toHaveStyle({ display: 'none' })
    expect(second).toHaveStyle({ display: 'flex' })
    expect(within(first).getByLabelText('lib/b.dart:3-7')).not.toBeVisible()
    expect(within(second).getByLabelText('lib/d.dart:1-4')).toBeVisible()
    expect(fileEditor).not.toBeVisible()
    const [picked] = await within(second).findAllByLabelText('editor')
    expect(picked).toBeVisible()
    await userEvent.click(picked)
    expect(picked).toHaveFocus()

    // Chọn thẻ một: hai thẻ đổi vai.
    await userEvent.click(screen.getByRole('tab', { name: 'Thẻ một' }))
    expect(first).toHaveStyle({ display: 'flex' })
    expect(second).toHaveStyle({ display: 'none' })
    expect(within(first).getByLabelText('lib/b.dart:3-7')).toBeVisible()
    expect(within(second).getByLabelText('lib/d.dart:1-4')).not.toBeVisible()

    // Về thẻ tệp: cả hai thẻ nhiều đoạn ẩn hẳn (tiêu đề đoạn cũng biến mất), editor của tệp hiện và nhận được nhấp chuột.
    await userEvent.click(screen.getByRole('tab', { name: 'a.dart' }))
    expect(first).toHaveStyle({ display: 'none' })
    expect(second).toHaveStyle({ display: 'none' })
    expect(within(first).getByLabelText('lib/b.dart:3-7')).not.toBeVisible()
    expect(within(second).getByLabelText('lib/d.dart:1-4')).not.toBeVisible()
    expect(fileEditor).toBeVisible()
    await userEvent.click(fileEditor)
    expect(fileEditor).toHaveFocus()
  })

  it('lệnh Xem dấu trang và Mở multibuffer dựng thẻ nhiều đoạn từ dấu trang và tệp đang mở', async () => {
    const file = { ...gnode('lib/a.dart#file', 'a.dart'), kind: 'file' as const, line_start: 1 }
    const child = { id: 1, source: '.#repository', target: file.id, type: 'CONTAINS' as const, evidence: null,
      subtype: null, confidence: 'EXTRACTED' as const, confidence_score: 1, origin: 'ast' as const }
    installNexgraph({ graph: { neighbors: vi.fn(async () => ({ nodes: [file], edges: [child], truncated: false })) } })
    const demo = project({ project_id: 'p-bookmarks' }) // dự án riêng để dấu trang không dính sang test khác
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={demo} /></div>)
    const item = await screen.findByRole('treeitem', { name: 'a.dart' })
    item.focus()
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByRole('tab', { name: 'a.dart', selected: true })).toBeInTheDocument()
    // Workspace đang mount nhận và xoá request ngay (getPendingMultiBuffer() luôn rỗng), nên kiểm qua thẻ đã dựng.
    const run = (id: string) => act(() => { expect(runCommand(id)).toBe(true) })

    run('editor.open_multibuffer')
    expect(await screen.findByRole('tab', { name: 'Nhiều đoạn mã', selected: true })).toBeInTheDocument()
    expect(within(screen.getByRole('tabpanel', { name: 'Nhiều đoạn mã' })).getByLabelText('lib/a.dart:1-3')).toBeInTheDocument()

    run('editor.view_bookmarks')
    expect(await screen.findByText('Không có dấu trang nào trong dự án này.')).toBeInTheDocument()

    act(() => { toggleBookmark(demo.project_id, 'lib/a.dart', 2); toggleBookmark(demo.project_id, 'lib/b.dart', 5) })
    run('editor.view_bookmarks')
    expect(await screen.findByRole('tab', { name: 'Dấu trang', selected: true })).toBeInTheDocument()
    const pane = screen.getByRole('tabpanel', { name: 'Dấu trang' })
    const marks = must(within(pane).getByLabelText('lib/a.dart:1-4').closest<HTMLElement>('.multi-buffer'))
    expect(within(marks).getByLabelText('lib/b.dart:3-7')).toBeInTheDocument()
    // G012: dùng mergeExcerpts giữ lại neo gốc (Mở neo ...)
    expect(within(marks).getByRole('button', { name: /Mở neo lib\/a\.dart:1-4/ })).toBeInTheDocument()
    expect(await within(marks).findAllByLabelText('editor')).toHaveLength(2)
  })
})
describe('WorkspaceScreen: dock và trung tâm thông báo', () => {
  it('notify tăng badge, nút × xoá một thông báo và lệnh clear xoá hết', async () => {
    act(() => clearNotifications())
    render(<><div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div><NotificationCenter /></>)
    const bell = screen.getByRole('button', { name: 'Thông báo' })
    expect(within(bell).queryByText('1')).not.toBeInTheDocument()
    act(() => { notify('Thông báo A'); notify('Thông báo B') })
    expect(within(bell).getByText('2')).toBeInTheDocument()
    act(() => { expect(runCommand('notifications.toggle')).toBe(true) })
    const panel = screen.getByRole('dialog', { name: 'Trung tâm thông báo' })
    expect(within(panel).getByText('Thông báo A')).toBeInTheDocument()
    await userEvent.click(within(panel).getAllByRole('button', { name: 'Đóng thông báo' })[0])
    expect(within(bell).getByText('1')).toBeInTheDocument()
    expect(screen.queryByText('Thông báo A')).not.toBeInTheDocument()
    act(() => { expect(runCommand('notification.clear')).toBe(true) })
    expect(within(bell).queryByText('1')).not.toBeInTheDocument()
    act(() => { runCommand('notifications.toggle'); clearNotifications() })
  })

  it('UI-REFRESH-ERR: lỗi refresh nền hiện toast + thông báo rõ, lỗi lặp không spam', async () => {
    act(() => clearNotifications())
    const { emitWatchError, emitWatchRecovered } = installNexgraph()
    render(<><div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div><NotificationCenter /></>)
    const bell = screen.getByRole('button', { name: 'Thông báo' })
    expect(within(bell).queryByText('1')).not.toBeInTheDocument()
    // Dự án khác thì bỏ qua.
    act(() => emitWatchError({ projectId: 'p-khac', message: 'disk I/O error' }))
    expect(screen.queryByText(/disk I\/O error/)).not.toBeInTheDocument()
    act(() => emitWatchError({ projectId: 'p1', message: 'Lỗi nội bộ engine. Xem log để biết chi tiết.' }))
    expect(await screen.findByText(/Cập nhật đồ thị sau khi tệp thay đổi bị lỗi/)).toBeInTheDocument()
    expect(screen.getByText(/Lỗi nội bộ engine\. Xem log để biết chi tiết\. Đồ thị/)).toBeInTheDocument()
    expect(screen.queryByText(/\.\. Đồ thị/)).not.toBeInTheDocument()
    expect(within(bell).getByText('1')).toBeInTheDocument()
    // Cùng lỗi lặp lại: không thêm thông báo thứ hai.
    act(() => emitWatchError({ projectId: 'p1', message: 'Lỗi nội bộ engine. Xem log để biết chi tiết.' }))
    expect(within(bell).getByText('1')).toBeInTheDocument()
    // Dự án khác khôi phục thì không đụng cảnh báo của dự án này.
    act(() => emitWatchRecovered('p-khac'))
    expect(screen.getByText(/Cập nhật đồ thị sau khi tệp thay đổi bị lỗi/)).toBeInTheDocument()
    // Refresh thành công trở lại: main gửi watch:ok → toast + mục thông báo cũ biến mất.
    act(() => emitWatchRecovered('p1'))
    expect(screen.queryByText(/Cập nhật đồ thị sau khi tệp thay đổi bị lỗi/)).not.toBeInTheDocument()
    expect(within(bell).queryByText('1')).not.toBeInTheDocument()
  })

  it('M3: đổi ngôn ngữ giữa lúc có cảnh báo và lúc khôi phục vẫn gỡ được cảnh báo', async () => {
    act(() => clearNotifications())
    const { emitWatchError, emitWatchRecovered } = installNexgraph()
    render(<><div style={{ width: 1000, height: 700 }}><LocaleHost render={() => <WorkspaceScreen project={project()} />} /></div><NotificationCenter /></>)
    const bell = screen.getByRole('button', { name: 'Thông báo' })
    act(() => emitWatchError({ projectId: 'p1', message: 'Lỗi nội bộ engine. Xem log để biết chi tiết.' }))
    expect(await screen.findByText(/Cập nhật đồ thị sau khi tệp thay đổi bị lỗi/)).toBeInTheDocument()
    expect(within(bell).getByText('1')).toBeInTheDocument()
    // Đổi ngôn ngữ khi cảnh báo đang hiện: câu đổi theo, không chốt chuỗi lúc nhận sự kiện.
    act(() => setLocale('en'))
    expect(screen.getByText(/Background graph refresh failed after files changed/)).toBeInTheDocument()
    // Khôi phục sau khi đã đổi ngôn ngữ: vẫn phải gỡ đúng cảnh báo (trước đây so chuỗi đã dịch nên trượt).
    act(() => emitWatchRecovered('p1'))
    expect(screen.queryByText(/Background graph refresh failed after files changed/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Cập nhật đồ thị sau khi tệp thay đổi bị lỗi/)).not.toBeInTheDocument()
    expect(within(bell).queryByText('1')).not.toBeInTheDocument()
  })

  it('thao tác thật trong Workspace (Xem dấu trang) làm badge chuông tăng', async () => {
    act(() => clearNotifications())
    installNexgraph()
    render(<><div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project({ project_id: 'p-badge' })} /></div><NotificationCenter /></>)
    const bell = screen.getByRole('button', { name: 'Thông báo' })
    expect(within(bell).queryByText('1')).not.toBeInTheDocument()
    act(() => { expect(runCommand('editor.view_bookmarks')).toBe(true) })
    expect(await screen.findByText('Không có dấu trang nào trong dự án này.')).toBeInTheDocument()
    expect(within(bell).getByText('1')).toBeInTheDocument()
    act(() => { expect(runCommand('notifications.toggle')).toBe(true) })
    expect(within(screen.getByRole('dialog', { name: 'Trung tâm thông báo' })).getByText('Không có dấu trang nào trong dự án này.')).toBeInTheDocument()
    act(() => { runCommand('notifications.toggle'); clearNotifications() })
  })

  it('dock.right đổi bên phải và dock.all ẩn rồi khôi phục các bảng', async () => {
    localStorage.setItem('nexgraph.chat.dock', 'left')
    setup()
    expect(screen.queryByRole('complementary', { name: 'Trợ lý AI' })).not.toBeInTheDocument()
    act(() => { expect(runCommand('dock.right')).toBe(true) })
    await waitFor(() => expect(localStorage.getItem('nexgraph.chat.dock')).toBe('right'))
    expect(screen.getByRole('complementary', { name: 'Trợ lý AI' })).toBeVisible()
    act(() => { runCommand('dock.right') })
    expect(screen.queryByRole('complementary', { name: 'Trợ lý AI' })).not.toBeInTheDocument()
    act(() => { runCommand('dock.right'); expect(runCommand('dock.all')).toBe(true) })
    expect(screen.queryByRole('complementary', { name: 'Duyệt tệp' })).not.toBeInTheDocument()
    act(() => { expect(runCommand('dock.all')).toBe(true) })
    expect(screen.getByRole('complementary', { name: 'Duyệt tệp' })).toBeInTheDocument()
  })

  it('dock.all bỏ snapshot khi panel đổi trong lúc dock ẩn', () => {
    setup()
    expect(screen.getByRole('complementary', { name: 'Duyệt tệp' })).toBeVisible()
    act(() => { expect(runCommand('dock.all')).toBe(true) })
    expect(screen.queryByRole('complementary', { name: 'Duyệt tệp' })).toBeNull()
    act(() => { expect(runCommand('project_search.toggle')).toBe(true) })
    expect(screen.getByRole('complementary', { name: 'Tìm trong tệp' })).toBeVisible()
    act(() => { expect(runCommand('dock.all')).toBe(true) })
    expect(screen.queryByRole('complementary', { name: 'Duyệt tệp' })).toBeNull()
    expect(screen.queryByRole('complementary', { name: 'Tìm trong tệp' })).toBeNull()
    act(() => { expect(runCommand('dock.all')).toBe(true) })
    expect(screen.getByRole('complementary', { name: 'Tìm trong tệp' })).toBeVisible()
  })

  it('view.zoom_pane cũng ẩn bảng terminal', () => {
    setup()
    act(() => { expect(runCommand('terminal.toggle')).toBe(true) })
    expect(screen.getByRole('region', { name: 'Terminal' })).toBeVisible()
    act(() => { expect(runCommand('view.zoom_pane')).toBe(true) })
    expect(screen.queryByRole('region', { name: 'Terminal' })).toBeNull()
    act(() => { runCommand('view.zoom_pane') })
    expect(screen.getByRole('region', { name: 'Terminal' })).toBeVisible()
  })

  it('picker.reopen mở lại picker gần nhất: task rồi file finder', async () => {
    installNexgraph()
    Object.assign(window.nexgraph, { tasks: {
      list: vi.fn(async () => [{ label: 'build', command: 'dart build', type: 'shell' }]),
      resolve: vi.fn(async (_p: string, t: unknown) => t)
    } })
    render(<WorkspaceScreen project={project()} />)
    act(() => { expect(runCommand('task.spawn')).toBe(true) })
    expect(await screen.findByRole('dialog', { name: 'Chạy task' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Chạy task' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Chạy task' })).toBeNull())
    act(() => { expect(runCommand('picker.reopen')).toBe(true) })
    expect(await screen.findByRole('dialog', { name: 'Chạy task' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Chạy task' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Chạy task' })).toBeNull())

    act(() => { expect(runCommand('file.new')).toBe(true) })
    expect(await screen.findByRole('dialog', { name: 'Tìm tệp' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Tìm tệp' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Tìm tệp' })).toBeNull())
    act(() => { expect(runCommand('picker.reopen')).toBe(true) })
    expect(await screen.findByRole('dialog', { name: 'Tìm tệp' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Chạy task' })).toBeNull()
  })

  it('BUG-UI-03: nút Dự án ở đường dẫn khối mở danh sách dự án', async () => {
    const onOpenProjects = vi.fn()
    installNexgraph()
    render(<WorkspaceScreen project={project()} onOpenProjects={onOpenProjects} />)
    await userEvent.click(screen.getByRole('tab', { name: 'Kiến trúc' }))
    const crumbs = await screen.findByRole('navigation', { name: 'Đường dẫn khối' })
    await userEvent.click(within(crumbs).getByRole('button', { name: 'Dự án' }))
    expect(onOpenProjects).toHaveBeenCalledTimes(1)
  })

  it('MIN-54: đi tới nguồn ảo bằng lịch sử không mở tab chết mà báo rõ', async () => {
    installNexgraph()
    render(<WorkspaceScreen project={project()} />)
    // Mọi surface (inspector, flow, impact…) đều gọi chung openCode; nguồn ảo không có tệp trên đĩa.
    recordNavigation('p1', { file: 'a.ts', line: 1, column: 1 })
    recordNavigation('p1', { file: 'nguon://cargo:1', line: 1, column: 1 })
    act(() => { expect(runCommand('navigation.back')).toBe(true) })
    act(() => { expect(runCommand('navigation.forward')).toBe(true) })
    expect(screen.queryByRole('tab', { name: /cargo/ })).toBeNull()
    expect(await screen.findByText(/Nguồn ảo/)).toBeInTheDocument()
  })

  it('BUG-UI-01: chia đôi editor ngay từ thẻ xem trước vừa bấm trong cây', async () => {
    const entries = [{ path: 'a.ts', name: 'a.ts', kind: 'file' as const }]
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.click(await screen.findByRole('treeitem', { name: 'a.ts' }))
    // Bấm cây mở thẻ xem trước (1 thẻ duy nhất có data-preview); lệnh chia đôi phải chạy ngay.
    expect(screen.getByRole('tab', { name: 'a.ts' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'a.ts' }).closest('.file-tab')).toHaveAttribute('data-preview', 'true')
    const canvas = () => document.querySelector('.canvas-wrap') as HTMLElement
    expect(canvas().getAttribute('data-split')).toBeNull()

    act(() => { expect(runCommand('editor.split_up')).toBe(true) })
    expect(canvas().getAttribute('data-split')).toBe('up')
    expect(canvas().querySelectorAll('.editor-side')).toHaveLength(1)
    // MIN-43 M1: thẻ xem trước được thăng cấp thành tab thường sau khi chia đôi (như VS Code).
    expect(screen.getByRole('tab', { name: 'a.ts' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'a.ts' }).closest('.file-tab')).not.toHaveAttribute('data-preview')
    // Bấm lại đúng hướng đang chia thì bỏ chia đôi.
    act(() => { expect(runCommand('editor.split_up')).toBe(true) })
    expect(canvas().getAttribute('data-split')).toBeNull()
  })

  it('MIN-43 M3: chia đôi từ tab tệp thật (nhánh activeFile) vẫn chạy và không đổi thẻ đang chọn', async () => {
    const entries = [{ path: 'a.ts', name: 'a.ts', kind: 'file' as const }]
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.click(await screen.findByRole('treeitem', { name: 'a.ts' }))
    // Bấm vào thẻ tệp thật để rời thẻ xem trước: đây là nhánh `activeFile` của splitTo.
    await userEvent.click(screen.getByRole('tab', { name: 'a.ts' }))
    expect(screen.getByRole('tab', { name: 'a.ts' })).toHaveAttribute('aria-selected', 'true')
    const canvas = () => document.querySelector('.canvas-wrap') as HTMLElement
    act(() => { expect(runCommand('editor.split_right')).toBe(true) })
    expect(canvas().getAttribute('data-split')).toBe('right')
    expect(canvas().querySelectorAll('.editor-side')).toHaveLength(1)
    expect(screen.getByRole('tab', { name: 'a.ts' })).toHaveAttribute('aria-selected', 'true')
  })

  it('chia đôi trên rồi sang phải đổi trục, terminal vẫn nằm ngoài khung chia đôi', async () => {
    const entries = [{ path: 'a.ts', name: 'a.ts', kind: 'file' as const }]
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.click(await screen.findByRole('treeitem', { name: 'a.ts' }))
    const canvas = () => document.querySelector('.canvas-wrap') as HTMLElement
    expect(canvas().getAttribute('data-split')).toBeNull()

    act(() => { expect(runCommand('editor.split_up')).toBe(true) })
    expect(canvas().getAttribute('data-split')).toBe('up')
    expect(canvas().querySelectorAll('.editor-side')).toHaveLength(1)
    act(() => { expect(runCommand('terminal.toggle')).toBe(true) })
    const terminal = screen.getByRole('region', { name: 'Terminal' })

    act(() => { expect(runCommand('editor.split_right')).toBe(true) })
    expect(canvas().getAttribute('data-split')).toBe('right')
    // Terminal là anh em của khung chia đôi trong cột center, không nằm trong canvas-wrap:
    // đổi trục chia đôi không được kéo terminal theo (lỗi cũ: terminal dính trục dọc).
    expect(canvas().contains(terminal)).toBe(false)
    expect(terminal.parentElement?.classList.contains('center')).toBe(true)
    expect(canvas().querySelectorAll('.code-viewer.editor-tab')).toHaveLength(2)
  })

  it('các lệnh bố cục, tiêu điểm và chia đôi 4 hướng đều có handler', async () => {
    const entries = [{ path: 'a.ts', name: 'a.ts', kind: 'file' as const }]
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    render(<WorkspaceScreen project={project()} />)
    // Trên thẻ tổng quan không hiện thanh thao tác nhanh của editor để tránh chật thanh tiêu đề.
    expect(screen.queryByRole('toolbar', { name: 'Thao tác nhanh' })).toBeNull()
    await userEvent.dblClick(await screen.findByRole('treeitem', { name: 'a.ts' }))
    expect(screen.getByRole('toolbar', { name: 'Thao tác nhanh' })).toBeInTheDocument()
    for (const id of ['view.zoom_pane', 'view.centered_layout', 'focus.next_part', 'focus.previous_part',
      'picker.reopen', 'editor.split_up', 'editor.split_down', 'editor.split_left', 'editor.split_right']) {
      act(() => { expect(runCommand(id)).toBe(true) })
    }
    expect(document.querySelector('.workspace .center')).toHaveStyle({ maxWidth: '960px' })
  })
  it('file.new và file.open_recent mở bộ tìm tệp kèm danh sách gần đây', async () => {
    localStorage.setItem('nexgraph.recentFiles:p1', JSON.stringify(['lib/recent.dart']))
    installNexgraph({ fs: { files: vi.fn(async () => ({ files: ['lib/recent.dart'], truncated: false })) } })
    render(<WorkspaceScreen project={project()} />)
    act(() => { expect(runCommand('file.open_recent')).toBe(true) })
    const dialog = await screen.findByRole('dialog', { name: 'Tìm tệp' })
    expect(within(dialog).getByText('recent.dart')).toBeInTheDocument()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Tìm tệp' })).toBeNull())
    act(() => { expect(runCommand('file.new')).toBe(true) })
    expect(await screen.findByRole('dialog', { name: 'Tìm tệp' })).toBeInTheDocument()
  })

  it('file.save_all lưu từng tệp đang dirty, không bỏ qua tệp còn lại khi một tệp lỗi', async () => {
    const entries = ['a.ts', 'b.ts'].map((name) => ({ path: name, name, kind: 'file' as const }))
    const read = vi.fn(async () => ({ text: 'one\n', eol: '\n' as const, bom: false, mtimeMs: 1, version: 'v1', readOnly: false }))
    const write = vi.fn(async (_pid: string, file: string) => {
      if (file === 'b.ts') throw new Error('lỗi ghi')
      return { mtimeMs: 2, version: 'v2' }
    })
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })), read, write } })
    render(<WorkspaceScreen project={project()} />)
    for (const name of ['a.ts', 'b.ts']) await userEvent.dblClick(await screen.findByRole('treeitem', { name }))
    const editors = await screen.findAllByLabelText('editor')
    expect(editors).toHaveLength(2)
    fireEvent.input(editors[0], { target: { value: 'one\nx' } })
    fireEvent.input(editors[1], { target: { value: 'one\ny' } })
    await waitFor(() => expect(screen.getAllByText('Chưa lưu')).toHaveLength(2))
    act(() => { expect(runCommand('file.save_all')).toBe(true) })
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2))
    expect(write).toHaveBeenCalledWith('p1', 'a.ts', 'one\nx', expect.objectContaining({ expectedVersion: 'v1' }))
    expect(write).toHaveBeenCalledWith('p1', 'b.ts', 'one\ny', expect.objectContaining({ expectedVersion: 'v1' }))
  })

  it('GUI-06: không gọi ai.getSettings/agent.snapshot khi mới mở Workspace cho tới khi tương tác AI', async () => {
    const { api } = installNexgraph()
    render(<WorkspaceScreen project={project()} />)
    expect(screen.getByRole('complementary', { name: 'Trợ lý AI' })).toBeVisible()
    expect(api.ai.getSettings).not.toHaveBeenCalled()
    expect(api.agent.snapshot).not.toHaveBeenCalled()
    await userEvent.click(screen.getByPlaceholderText(/Hỏi về dự án/))
    await waitFor(() => expect(api.ai.getSettings).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(api.agent.snapshot).toHaveBeenCalledWith('p1'))
  })

  it('GUI-06: giữ nguyên danh sách thẻ Monaco đang mở theo projectId khi rời Workspace sang Tổng quan rồi quay lại', async () => {
    const entries = [
      { path: 'a.ts', name: 'a.ts', kind: 'file' as const },
      { path: 'b.ts', name: 'b.ts', kind: 'file' as const }
    ]
    installNexgraph({ fs: { list: vi.fn(async () => ({ entries, truncated: false })) } })
    const { rerender } = render(
      <WorkspaceTabsProvider>
        <WorkspaceScreen project={project()} />
      </WorkspaceTabsProvider>
    )
    await userEvent.dblClick(await screen.findByRole('treeitem', { name: 'a.ts' }))
    await userEvent.dblClick(screen.getByRole('treeitem', { name: 'b.ts' }))
    expect(screen.getByRole('tab', { name: 'a.ts' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'b.ts', selected: true })).toBeInTheDocument()
    // Giả lập bấm ← Tổng quan (unmount WorkspaceScreen) rồi quay lại Workspace.
    rerender(<WorkspaceTabsProvider><div data-testid="overview">Tổng quan</div></WorkspaceTabsProvider>)
    expect(screen.getByTestId('overview')).toBeInTheDocument()
    rerender(
      <WorkspaceTabsProvider>
        <WorkspaceScreen project={project()} initialTab="arch" />
      </WorkspaceTabsProvider>
    )
    expect(screen.getByRole('tab', { name: 'a.ts' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'b.ts' })).toBeInTheDocument()
  })

  it('file.save_as lưu bản mới, mở thẻ path mới và đóng thẻ cũ', async () => {
    const read = vi.fn(async (_pid: string, path: string) => {
      if (path === 'a.ts') return { text: 'one\n', eol: '\n' as const, bom: false, mtimeMs: 1, version: 'v1', readOnly: false }
      throw Object.assign(new Error('missing'), { code: 'file_not_found' })
    })
    const write = vi.fn(async () => ({ mtimeMs: 2, version: 'v2' }))
    installNexgraph({ fs: {
      list: vi.fn(async () => ({ entries: [{ path: 'a.ts', name: 'a.ts', kind: 'file' as const }], truncated: false })), read, write
    } })
    render(<WorkspaceScreen project={project()} />)
    await userEvent.click(await screen.findByRole('treeitem', { name: 'a.ts' }))
    fireEvent.input(await screen.findByLabelText('editor'), { target: { value: 'one\nchanged' } })
    act(() => { expect(runCommand('file.save_as')).toBe(true) })
    await userEvent.type(await screen.findByRole('combobox', { name: 'Lưu thành…' }), 'b.ts')
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByRole('tab', { name: 'b.ts', selected: true })).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'a.ts' })).toBeNull())
    expect(write).toHaveBeenCalledWith('p1', 'b.ts', 'one\nchanged', expect.objectContaining({ expectedVersion: null }))
  })

  it('workspace dựng từ shell: đúng 4 slot và registry mở được các panel cũ', async () => {
    installNexgraph()
    const view = render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    const parts = () => Array.from(view.container.querySelectorAll<HTMLElement>('.workspace-shell > [data-ws-part]')).map((el) => el.dataset.wsPart)
    expect(parts()).toEqual(['rail', 'sidebar', 'center', 'dock'])
    const rail = screen.getByRole('navigation', { name: 'Thanh hoạt động' })
    for (const entry of WORKBENCH_PANELS.filter((panel) => panel.group !== 'dock' && panel.id !== 'diagnostics')) {
      expect(within(rail).getByRole('button', { name: entry.title() })).toBeInTheDocument()
    }
    const explorer = must(getWorkbenchPanel('explorer'))
    expect(screen.getByRole('complementary', { name: explorer.title() })).toBeInTheDocument()
    await userEvent.click(within(rail).getByRole('button', { name: explorer.title() }))
    expect(screen.queryByRole('complementary', { name: explorer.title() })).not.toBeInTheDocument()
    await userEvent.click(within(rail).getByRole('button', { name: explorer.title() }))
    expect(screen.getByRole('complementary', { name: explorer.title() })).toBeInTheDocument()
    for (const id of ['find', 'git', 'debug', 'search', 'changes']) {
      const entry = must(getWorkbenchPanel(id))
      await userEvent.click(within(rail).getByRole('button', { name: entry.title() }))
      expect(screen.getByRole('complementary', { name: entry.title() })).toBeInTheDocument()
    }
    act(() => { setChatDock('left') })
    expect(parts()).toEqual(['rail', 'dock', 'center'])
    view.unmount()
  })

  it('chip Mô hình kiến trúc trên header mở popover, chuyển sang tab Kiến trúc theo tầng và gửi câu hỏi cho Nex', async () => {
    const archPattern = vi.fn(async () => ({
      primary_id: 'feature_modular',
      primary_name: 'Feature-based Modular',
      confidence: 'high' as const,
      score: 0.91,
      summary: 'Mã nguồn chia theo các mô-đun tính năng.',
      secondary_tags: ['Monorepo'],
      frameworks: ['React'],
      layers: [
        { id: 'layer:features', label: 'Mô-đun tính năng', role: 'features', files: 6, symbols: 20, sample_paths: ['src/features/auth/a.ts'], block_ids: ['dir:src/features'] },
        { id: 'layer:shared', label: 'Dùng chung & Cấu hình', role: 'shared', files: 2, symbols: 5, sample_paths: ['src/shared/http.ts'], block_ids: ['dir:src/shared'] }
      ],
      layer_flows: [{ from_layer: 'layer:features', to_layer: 'layer:shared', edge_count: 4, is_violation: false }],
      violations_count: 0,
      evidence: []
    }))
    const architecture = vi.fn(async () => ({
      parent: null,
      blocks: [
        { id: 'dir:src/features', label: 'features', kind: 'directory' as const, size: 6, symbols: 20, drillable: true },
        { id: 'dir:src/shared', label: 'shared', kind: 'directory' as const, size: 2, symbols: 5, drillable: true }
      ],
      links: [{ from: 'dir:src/features', to: 'dir:src/shared', count: 4, types: { IMPORTS: 4 } }]
    }))
    installNexgraph({ graph: { archPattern, architecture } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} initialTab="map" /></div>)

    const chip = await screen.findByRole('button', { name: 'Mô hình kiến trúc: Feature-based Modular' })
    await userEvent.click(chip)
    const dialog = screen.getByRole('dialog', { name: 'Mô hình kiến trúc' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Mô-đun tính năng' }))

    // Nhảy về tab Kiến trúc và tô sáng đúng tầng đã chọn.
    expect(screen.getByRole('tab', { name: 'Kiến trúc', selected: true })).toBeInTheDocument()
    const select = await screen.findByRole('combobox', { name: 'Lọc theo tầng mô hình' })
    await waitFor(() => expect(within(select).getByRole<HTMLOptionElement>('option', { name: /Mô-đun tính năng/ }).selected).toBe(true))

    // Bấm "Hỏi Nex về kiến trúc" mở khung trợ lý AI với câu hỏi điền sẵn.
    await userEvent.click(chip)
    await userEvent.click(screen.getByRole('button', { name: 'Hỏi Nex về kiến trúc' }))
    const input = await screen.findByPlaceholderText(/Hỏi về dự án/)
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toContain('Feature-based Modular'))
  })

  it('Wave 1 (1C + CH-10): lệnh graph.* mở đúng hành động và pick-banner gửi maxHops + directed cho graph.paths', async () => {
    const fromNode = gnode('lib/a.dart::AuthService.login#method', 'login')
    const toNode = gnode('lib/b.dart::TokenService.sign#method', 'sign')
    const search = vi.fn(async (_pid: string, q: string) =>
      q === 'sign' ? [{ node: toNode, score: 2 }] : [{ node: fromNode, score: 2 }]
    )
    const neighbors = vi.fn(async (_p: string, q: { node: string }) => hood(q.node))
    const paths = vi.fn(async () => ({
      nodes: [fromNode, toNode],
      edges: [],
      unconnected: [],
      confidence: { level: 'EXTRACTED' as const, score: null, hop: 1 }
    }))
    const recluster = vi.fn(async () => ({ communities: 5 }))
    const { api } = installNexgraph({
      graph: { search, neighbors, paths, recluster },
      mcp: { plan: vi.fn(async () => []) }
    })
    const onReindex = vi.fn()
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} onReindex={onReindex} /></div>)

    // 1. Lệnh graph.recluster
    act(() => { expect(runCommand('graph.recluster')).toBe(true) })
    await waitFor(() => expect(recluster).toHaveBeenCalledWith('p1'))

    // 2. Lệnh graph.ask mở SearchPanel ở chế độ Hỏi graph
    act(() => { expect(runCommand('graph.ask')).toBe(true) })
    expect(await screen.findByLabelText('Câu hỏi cho graph')).toBeInTheDocument()

    // 3. Lệnh graph.integrations mở hộp thoại Tích hợp trợ lý AI
    act(() => { expect(runCommand('graph.integrations')).toBe(true) })
    expect(await screen.findByRole('dialog', { name: 'Tích hợp trợ lý AI' })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')

    // 4. Lệnh graph.verify mở panel Vùng ảnh hưởng và tự chạy kiểm chứng 4 lớp
    act(() => { expect(runCommand('graph.verify')).toBe(true) })
    expect(await screen.findByRole('complementary', { name: 'Vùng ảnh hưởng' })).toBeInTheDocument()
    expect(api.graph.changes).toHaveBeenCalled()
    await waitFor(() => expect(api.verify.run).toHaveBeenCalledWith('p1'))

    // 5. Chọn nút nguồn -> chạy graph.shortest_path -> chỉnh maxHops=6, directed=false -> chọn đích -> gọi graph.paths với options
    await userEvent.click(screen.getByRole('button', { name: 'Tìm trong đồ thị' }))
    await userEvent.click(screen.getByRole('radio', { name: 'Tìm symbol' }))
    const searchBox = screen.getByLabelText('Tìm trong đồ thị', { selector: 'input' })
    await userEvent.type(searchBox, 'login')
    await screen.findByRole('button', { name: /lib\/a\.dart:3/ }, { timeout: 2000 })
    await userEvent.click(screen.getByRole('button', { name: 'Xem trên graph' }))
    await waitFor(() => expect(neighbors).toHaveBeenCalled())

    act(() => { expect(runCommand('graph.shortest_path')).toBe(true) })
    const banner = await screen.findByRole('status', { name: 'Chế độ chọn đích' })
    await userEvent.selectOptions(within(banner).getByRole('combobox', { name: 'Số bước tối đa' }), '6')
    await userEvent.click(within(banner).getByRole('checkbox', { name: 'Có hướng' }))

    await userEvent.clear(searchBox)
    await userEvent.type(searchBox, 'sign')
    const signBtn = await screen.findByRole('button', { name: /sign/ }, { timeout: 2000 })
    await userEvent.click(signBtn)
    await waitFor(() => expect(paths).toHaveBeenCalledWith('p1', [fromNode.id, toNode.id], { maxHops: 6, directed: false, alternatives: 5 }))
  })

  it('nối tỷ lệ phân giải lời gọi và số chưa phân giải từ graph.stats xuống ChangesPanel', async () => {
    installNexgraph({
      graph: {
        stats: vi.fn(async () => ({
          files: 12, nodes_by_kind: {}, edges_by_type: {}, languages: {}, unresolved: 4,
          call_resolution_rate: 0.96, unresolved_ref_count: 4
        }))
      }
    })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await userEvent.click(screen.getByRole('button', { name: 'Vùng ảnh hưởng' }))
    const panel = await screen.findByRole('complementary', { name: 'Vùng ảnh hưởng' })
    expect(await within(panel).findByText(/Tỷ lệ phân giải lời gọi: 96% · 4 chưa phân giải/)).toBeInTheDocument()
  })
})

describe('WorkspaceScreen: M0 main tab preferences & overflow menu', () => {
  afterEach(() => {
    localStorage.removeItem('nexgraph.tabPrefs:p1')
  })

  it('reconcileTabPrefs giữ cấu hình hợp lệ, bỏ qua ID lạ, hiện thẻ mới và giữ ít nhất 1 thẻ hiển thị', () => {
    const saved = [
      { id: 'graph', pinned: true, hidden: false, order: 0 },
      { id: 'legacy_removed', pinned: false, hidden: false, order: 1 },
      { id: 'arch', pinned: false, hidden: true, order: 2 }
    ]
    const merged = reconcileTabPrefs(saved, ['arch', 'map', 'graph', 'report'], ['arch', 'map', 'graph', 'report'])
    expect(merged.map((t) => t.id)).toEqual(['graph', 'arch', 'map', 'report'])
    expect(merged.find((t) => t.id === 'arch')?.hidden).toBe(true)
    expect(merged.find((t) => t.id === 'map')?.hidden).toBe(false)
    expect(merged.find((t) => t.id === 'report')?.hidden).toBe(false)

    // Không cho ẩn thẻ hiển thị cuối cùng
    const almostEmpty = reconcileTabPrefs(
      [
        { id: 'arch', pinned: false, hidden: true, order: 0 },
        { id: 'map', pinned: false, hidden: false, order: 1 }
      ],
      ['arch', 'map'],
      ['arch', 'map']
    )
    const afterAttemptHideLast = toggleMainTabHidden(almostEmpty, 'map', ['arch', 'map'])
    expect(afterAttemptHideLast.find((t) => t.id === 'map')?.hidden).toBe(false)

    // Ghim đẩy thẻ lên đầu và tự bỏ ẩn
    const pinned = toggleMainTabPin(almostEmpty, 'arch')
    expect(pinned[0]).toMatchObject({ id: 'arch', pinned: true, hidden: false })
  })

  it('menu » mở qua portal, ẩn/ghim/kéo thả/đặt lại thẻ và lưu qua workspace.saveTabPrefs', async () => {
    const saveTabPrefs = vi.fn(async (_pid: string, items: { id: string; pinned: boolean; hidden: boolean; order: number }[]) => ({ items }))
    installNexgraph({ workspace: { saveTabPrefs } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)

    // Công tắc mức chi tiết hiển thị đã bị gỡ hoàn toàn
    expect(screen.queryByRole('group', { name: 'Mức chi tiết hiển thị' })).toBeNull()

    // Mở menu »
    const overflowBtn = screen.getByRole('button', { name: 'Quản lý thẻ & thẻ ẩn' })
    await userEvent.click(overflowBtn)
    const dialog = await screen.findByRole('dialog', { name: 'Quản lý thẻ' })
    expect(dialog.parentElement).toBe(document.body)

    // Ẩn thẻ đang chọn (Tổng quan) -> tự chuyển sang thẻ hiển thị đầu tiên còn lại (Kiến trúc)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ẩn Tổng quan' }))
    expect(screen.queryByRole('tab', { name: 'Tổng quan' })).toBeNull()
    expect(screen.getByRole('tab', { name: 'Kiến trúc', selected: true })).toBeInTheDocument()
    await waitFor(() => expect(saveTabPrefs).toHaveBeenCalled())

    // Ghim thẻ Graph -> lên đầu thanh thẻ
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ghim Graph' }))
    const featureTabs = Array.from(document.querySelectorAll<HTMLElement>('.ws-feature-tabs [role="tab"]'))
      .map((el) => el.dataset.tabId)
    expect(featureTabs[0]).toBe('graph')

    // Ẩn tới khi chỉ còn 1 thẻ -> nút Ẩn của thẻ cuối bị vô hiệu hoá
    for (const label of ['Ẩn Kiến trúc', 'Ẩn Kiến trúc C4', 'Ẩn API', 'Ẩn Tech stack', 'Ẩn Hạ tầng & Cấu hình', 'Ẩn Màn hình', 'Ẩn Bản đồ', 'Ẩn Luồng', 'Ẩn Cơ sở dữ liệu', 'Ẩn Báo cáo', 'Ẩn Lịch sử', 'Ẩn Học dự án', 'Ẩn Nâng cấp']) {
      await userEvent.click(within(dialog).getByRole('button', { name: label }))
    }
    expect(within(dialog).getByRole('button', { name: 'Ẩn Graph' })).toBeDisabled()

    // Đặt lại mặc định -> khôi phục đủ thẻ
    await userEvent.click(within(dialog).getByRole('button', { name: 'Đặt lại mặc định' }))
    expect(screen.getByRole('tab', { name: 'Tổng quan' })).toBeInTheDocument()
  })

  it('M3: chọn thẻ Màn hình gọi screens.bundle và hiển thị ScreensView', async () => {
    const bundle = vi.fn(async () => ({
      storyboard: {
        screens: [{ id: 'scr:home', name: 'HomeScreen', route: '/home', framework: 'React Router', params: [], apis_called: [], states_used: ['useAuthStore'], file: 'src/HomeScreen.tsx', line: 10 }],
        edges: [],
        frameworks: ['React Router'],
        confidence: 'EXTRACTED' as const
      },
      components: { tree: [], flat: [], total_loc: 0, total_components: 0 },
      state: { stores: [], event_flows: [] },
      journeys: { journeys: [] },
      confidence: 'EXTRACTED' as const
    }))
    installNexgraph({ screens: { bundle } })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)

    await userEvent.click(screen.getByRole('tab', { name: 'Màn hình' }))
    await waitFor(() => expect(bundle).toHaveBeenCalledWith('p1', { lang: 'vi', sections: 'props', includeEvents: true }))
    expect(await screen.findByRole('article', { name: 'HomeScreen' })).toBeInTheDocument()
  })

  it('M4: chọn thẻ Lịch sử gọi history.get và chọn thẻ Học dự án gọi study.get', async () => {
    const historyGet = vi.fn(async () => ({
      has_git: true,
      head_sha: 'abc1234',
      branch: 'main',
      commits: [
        {
          sha: 'abc1234567890',
          short_sha: 'abc1234',
          author: 'Alice',
          timestamp: 1_760_000_000,
          subject: 'feat: initial history commit',
          files_changed: 2
        }
      ],
      hotspots: [
        {
          file: 'src/orders.ts',
          commits: 5,
          complexity: 4,
          score: 20,
          primary_author: 'Alice'
        }
      ],
      bus_factor: [],
      change_coupling: [],
      snapshots: [],
      rewind_timeline: [],
      confidence: 'EXTRACTED' as const,
      evidence: []
    }))
    const studyGet = vi.fn(async () => ({
      project_id: 'p1',
      project_name: 'demo',
      understood_pct: 20,
      stages_total: 1,
      stages_done: 0,
      stages: [
        {
          id: 'tong_quan',
          order: 1,
          title: 'Tổng quan hệ thống',
          description: 'Khám phá kiến trúc tổng thể.',
          status: 'dang_hoc' as const,
          focus_nodes: [],
          quizzes: []
        }
      ],
      glossary: [],
      confidence: 'EXTRACTED' as const,
      evidence: []
    }))
    installNexgraph({
      history: { get: historyGet },
      study: { get: studyGet }
    })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)

    await userEvent.click(screen.getByRole('tab', { name: 'Lịch sử' }))
    await waitFor(() => expect(historyGet).toHaveBeenCalledWith('p1', { lang: expect.any(String) }))
    expect(await screen.findByText('feat: initial history commit')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('tab', { name: 'Học dự án' }))
    await waitFor(() => expect(studyGet).toHaveBeenCalledWith('p1', 'vi'))
    expect(await screen.findByRole('heading', { name: 'Tổng quan hệ thống' })).toBeInTheDocument()
  })

  it('G004 A04: header Workspace hiện huy hiệu độ mới, mở popover chi tiết và bấm đường dẫn mở tệp trong editor', async () => {
    const statsFn = vi.fn(async () => ({
      files: 5,
      nodes_by_kind: { file: 5 },
      edges_by_type: {},
      languages: { typescript: 5 },
      unresolved: 0,
      indexed_at: 1_700_000_000,
      stale: true,
      changed_files: 1,
      stale_reasons: ['uncommitted_edits'],
      changed_file_paths: ['src/pay.ts']
    }))
    installNexgraph({
      graph: { stats: statsFn }
    })
    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)

    const head = document.querySelector('.ws-head') as HTMLElement
    const badge = await within(head).findByRole('button', { name: 'Đồ thị đã cũ' })
    await userEvent.click(badge)
    const dialog = screen.getByRole('dialog', { name: 'Chi tiết độ mới của đồ thị' })
    expect(dialog).toHaveTextContent('Có thay đổi chưa lập chỉ mục trên đĩa')
    await userEvent.click(within(dialog).getByRole('button', { name: 'src/pay.ts' }))
    expect(await screen.findByRole('tab', { name: 'pay.ts', selected: true })).toBeInTheDocument()
  })

  it('G008 J02: Esc ưu tiên huỷ pathFrom trước, rồi huỷ highlightFlow đang chờ + xoá overlay + phục hồi nút chọn', async () => {
    const nRoot = gnode('.#repository', 'root')
    const n1 = gnode('src/a.ts::fn1#function', 'fn1')
    const n2 = gnode('src/b.ts::fn2#function', 'fn2')
    const neighbors = vi.fn(async (_p: string, q: { node: string }) => ({
      nodes: q.node === '.#repository' ? [nRoot, n1] : [n1, n2],
      edges: [],
      truncated: false
    }))
    let resolvePaths!: (val: { nodes: GraphNode[]; edges: never[]; unconnected: never[] }) => void
    const locate = vi.fn(async (_p: string, file: string) => ({ node: file === 'a.ts' ? n1 : n2 }))
    const paths = vi.fn(() => new Promise<{ nodes: GraphNode[]; edges: never[]; unconnected: never[] }>((r) => { resolvePaths = r }))
    let emitAgent!: (pid: string, e: import('@nexgraph/contracts/agent-types').AgentEvent) => void
    const installed = installNexgraph({
      ai: {
        getSettings: vi.fn(async () => ({ runtime: 'nex' as const, provider: 'openai', baseUrl: 'https://api.example.com/v1', model: 'm1', hasKey: true })),
        hasConsent: vi.fn(async () => true)
      },
      agent: {
        prompt: vi.fn(async (pid: string) => {
          emitAgent(pid, {
            type: 'done',
            text: 'Xem [[a.ts:1]] và [[b.ts:2]]',
            citations: [
              { raw: '[[a.ts:1]]', file: 'a.ts', start: 1, end: 1, valid: true, reason: null },
              { raw: '[[b.ts:2]]', file: 'b.ts', start: 2, end: 2, valid: true, reason: null }
            ]
          })
        })
      },
      graph: { neighbors, locate, paths, report: vi.fn(async () => ({
        god_nodes: [], communities: [], surprising: [], questions: [], cycles: { cycles: [], total: 0 },
        freshness: { indexed_at: null, index_commit: null, head_commit: null, changed_files: 0, stale: false },
        gaps: { isolated: { total: 0, nodes: [] }, ambiguous_edges: { total: 0, edges: [] } }, benchmark: null, truncated: false
      })) }
    })
    emitAgent = installed.emitAgent

    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} initialTab="graph" /></div>)

    // Chọn n1 trên đồ thị
    fireEvent.click(await screen.findByText('fn1'))
    await waitFor(() => expect(screen.getByText('lib/a.dart:3–9')).toBeInTheDocument())

    // Bật pathFrom -> nhấn Esc -> chỉ hủy pathFrom, vẫn giữ n1 đang chọn
    act(() => { runCommand('graph.shortest_path') })
    expect(await screen.findByRole('status', { name: 'Chế độ chọn đích' })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Chế độ chọn đích' })).toBeNull())
    expect(screen.getByText('lib/a.dart:3–9')).toBeInTheDocument()

    // Bấm "Tô luồng trên graph" trong khi paths đang pending -> nhấn Esc hủy request đang chờ và giữ nguyên n1
    const chatBox = await screen.findByPlaceholderText(/Hỏi về dự án/)
    await userEvent.type(chatBox, 'truy vết{Enter}')
    const highlightBtn = await screen.findByRole('button', { name: 'Tô luồng trên graph' })
    await userEvent.click(highlightBtn)
    await waitFor(() => expect(paths).toHaveBeenCalledTimes(1))

    fireEvent.keyDown(document, { key: 'Escape' })
    // Ngay cả khi paths resolve muộn sau Esc thì overlay cũng không được bật lên
    await act(async () => { resolvePaths({ nodes: [n1, n2], edges: [], unconnected: [] }) })
    expect(screen.queryByRole('button', { name: 'Bỏ tô' })).toBeNull()
    expect(screen.getByText('lib/a.dart:3–9')).toBeInTheDocument()
  })

  it('G008: Esc huỷ highlightFlow đang chạy theo token lượt chat nhưng KHÔNG làm kẹt showSubgraph / highlightFromChat kế tiếp', () => {
    installNexgraph()
    const setTab = vi.fn()
    const setFeedback = vi.fn()
    const { result } = renderHook(() => useWorkspaceGraph({
      projectId: 'p1',
      hidden: false,
      tab: 'graph',
      setTab,
      setPanel: vi.fn(),
      nextOpenSeq: () => 1,
      setFeedback
    }))

    // Giả lập highlightFlow từ chat phát begin-highlight với token rồi người dùng nhấn Esc huỷ sớm
    act(() => {
      window.dispatchEvent(new CustomEvent('nexgraph:begin-highlight', { detail: { projectId: 'p1', token: 'chat:p1:1' } }))
    })
    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' })
    })

    // Nếu token cũ bị huỷ lỡ gọi highlightFromChat thì bỏ qua, nhưng showSubgraph (không có chat token) vẫn hiển thị bình thường!
    const nLate = gnode('late', 'Late')
    const nSubgraph = gnode('sub1', 'SubgraphNode')
    act(() => {
      result.current.highlightFromChat([nLate], [], null, { highlightToken: 'chat:p1:1' })
    })
    expect(result.current.overlay).toBeNull()

    act(() => {
      result.current.highlightFromChat([nSubgraph], [], null)
    })
    expect(result.current.overlay?.nodes.map((n) => n.id)).toEqual(['sub1'])
  })

  it('G011 & G012: nối source CST xuống OutlinePanel và truyền props Semantic Twin xuống SplitEditor', async () => {
    const semanticTwin = vi.fn(async () => ({
      file: 'lib/a.dart',
      revision: 'rev-1',
      stale: false,
      provenance: 'deterministic' as const,
      twins: [
        {
          node_id: 'lib/a.dart::run#function',
          label: 'run',
          file: 'lib/a.dart',
          revision: 'rev-1',
          stale: false,
          provenance: 'deterministic' as const,
          deterministic: {
            summary: 'Chạy luồng chính',
            blocks: [
              { id: 'twin:1', index: 1, kind: 'call', file: 'lib/a.dart', line_start: 2, line_end: 4, summary: 'Gọi helper()' }
            ]
          }
        }
      ],
      blocks: [
        { id: 'twin:1', index: 1, kind: 'call', file: 'lib/a.dart', line_start: 2, line_end: 4, summary: 'Gọi helper()' }
      ]
    }))
    installNexgraph({
      fs: {
        list: vi.fn(async () => ({ entries: [{ path: 'lib/a.dart', name: 'a.dart', kind: 'file' as const }], truncated: false })),
        read: vi.fn(async () => ({ text: 'class Service {\n  void run() {}\n}', eol: '\n' as const, bom: false, mtimeMs: 1, version: 'v1', readOnly: false }))
      },
      graph: { semanticTwin }
    })

    render(<div style={{ width: 1000, height: 700 }}><WorkspaceScreen project={project()} /></div>)
    await userEvent.dblClick(await screen.findByRole('treeitem', { name: 'a.dart' }))
    const editorBox = await screen.findByLabelText('editor')

    // G012: OutlinePanel nhận source='cst' khi fallback CST (không có LSP)
    await userEvent.click(screen.getByRole('button', { name: 'Ký hiệu tệp' }))
    const outlinePanel = await screen.findByRole('complementary', { name: 'Ký hiệu tệp' })
    expect(within(outlinePanel).getByText('CST')).toBeInTheDocument()

    // G011: chia đôi mở SplitEditor với isDirty + onRevealRange truyền từ WorkspaceMainViews
    act(() => { expect(runCommand('editor.split_right')).toBe(true) })
    await waitFor(() => expect(semanticTwin).toHaveBeenCalledWith('p1', { file: 'lib/a.dart' }))

    // Sửa bộ đệm làm isDirty=true -> SplitEditor chuyển data-sync-state="frozen"
    fireEvent.input(editorBox, { target: { value: 'class Service {\n  void run() { return }\n}' } })
    const sidePane = must(document.querySelector<HTMLElement>('.editor-side[data-mirror-file="lib/a.dart"]'))
    expect(sidePane).toHaveAttribute('data-sync-state', 'frozen')

    // Chuyển sang tab Giải mã thấy banner đóng băng từ isDirty
    await userEvent.click(within(sidePane).getByRole('tab', { name: 'Giải mã' }))
    expect(within(sidePane).getByTestId('twin-sync-frozen')).toBeInTheDocument()
  })

  it('M3.3-int: ExportDialog trong WorkspaceDialogs không truyền Git SHA làm expectedRevision và onJumpToIssue nhảy thẳng tới mã nguồn', async () => {
    const cleanReview = {
      revision: 'rev:run-9:abcdef0123456789',
      measured_geometry: true,
      fail_closed_blocked: true,
      issues: [
        {
          id: 'iss-jump-1',
          group: 'source' as const,
          severity: 'error' as const,
          code: 'missing_evidence',
          message: 'Thiếu neo nguồn tại src/app.ts:4',
          file: 'src/app.ts',
          line: 4,
          label: 'appHandler'
        }
      ],
      stats: {
        source_match_pct: 50,
        simplified_edges: 0,
        hidden_nodes: 0,
        overlapping_labels: 0,
        clipped_labels: 0,
        private_marker_count: 0
      },
      fix_suggestions: []
    }
    const qualityCheck = vi.fn(async () => ({ review: cleanReview }))
    const read = vi.fn(async () => ({
      text: 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4\n',
      eol: '\n' as const,
      bom: false,
      mtimeMs: 1,
      version: 'v1',
      readOnly: false
    }))
    installNexgraph({
      fs: { read },
      exporter: { qualityCheck }
    })

    render(
      <div style={{ width: 1000, height: 700 }}>
        <WorkspaceScreen project={project({ last_index_commit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' })} />
      </div>
    )
    await userEvent.click(screen.getByRole('button', { name: 'Xuất…' }))
    await waitFor(() => expect(qualityCheck).toHaveBeenCalled())
    expect((qualityCheck.mock.calls[0] as unknown[])[1]).not.toHaveProperty('expectedRevision')

    const jumpBtn = await screen.findByRole('button', { name: /Nhảy tới appHandler/ })
    await userEvent.click(jumpBtn)

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Xuất đồ thị: demo' })).toBeNull())
    expect(await screen.findByLabelText('editor')).toBeInTheDocument()
  })
})
