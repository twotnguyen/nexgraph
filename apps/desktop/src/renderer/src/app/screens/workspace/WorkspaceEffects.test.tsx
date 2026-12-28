// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { installNexgraph, project } from '../../../test-utils'

vi.mock('../../../features/architecture/layout/elkLayoutService', async () => ({
  layoutDiagram: async (nodes: { id: string }[]) => ({
    pos: Object.fromEntries(nodes.map((n, i) => [n.id, { x: i * 220, y: 0 }])),
    routes: {}
  })
}))

vi.mock('../../../features/map/MapView', () => ({
  MapView: () => <div>Bản đồ</div>
}))

vi.mock('../../../features/editor/monaco', () => ({
  languageFor: () => 'typescript',
  createMirror: () => ({ setVim: () => {}, setReadOnly: () => {}, onDisposeModel: () => {}, dispose: () => {} }),
  createEditor: (el: HTMLElement, opts: { value: string }) => {
    const ta = document.createElement('textarea')
    ta.value = opts.value
    ta.setAttribute('aria-label', 'editor')
    el.appendChild(ta)
    return {
      getValue: () => ta.value,
      setValue: (v: string) => { ta.value = v },
      onChange: (cb: () => void) => ta.addEventListener('input', cb),
      revealLines: () => {},
      dispose: () => ta.remove(),
      setReadOnly: (value: boolean) => { ta.readOnly = value }
    }
  }
}))

import * as debugState from '../../../features/debug/debugState'
import { getActiveContext, resetActiveContext, runCommand } from '../../../shared/lib/commands'
import { getEditorPrefs, setEditorPrefs } from '../../../shared/lib/editorPrefs'
import { openFileFromMenu } from '../../fileMenuActions'
import { WorkspaceScreen } from '../WorkspaceScreen'
import { classifyFileKind } from './types'
import { resetWorkspaceOverlayStoreForTest, setChatPlacement, useChatPlacement } from './useWorkspaceDockAndTasks'

const emptyReport = () => ({
  god_nodes: [],
  communities: [],
  surprising: [],
  questions: [],
  cycles: { cycles: [], total: 0 },
  freshness: { indexed_at: null, index_commit: null, head_commit: null, changed_files: 0, stale: false },
  gaps: { isolated: { total: 0, nodes: [] }, ambiguous_edges: { total: 0, edges: [] } },
  benchmark: null,
  truncated: false
})

beforeAll(() => {
  class RO { observe() {} unobserve() {} disconnect() {} }
  vi.stubGlobal('ResizeObserver', RO)
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
})

beforeEach(() => {
  localStorage.setItem('nexgraph.chat.dock', 'right')
})

afterEach(() => {
  vi.restoreAllMocks()
  resetActiveContext()
  resetWorkspaceOverlayStoreForTest()
})

describe('WorkspaceScreen useEffect dependency fixes', () => {
  it('host.onCommand chỉ đăng ký một lần theo đối tượng host, không gỡ/đăng ký lại mỗi lần render và luôn gọi handler mới nhất', async () => {
    installNexgraph({ graph: { report: vi.fn(async () => emptyReport()) } })
    let commandHandler: ((name: string, arg?: unknown) => void) | undefined
    const off1 = vi.fn()
    const onCommand1 = vi.fn((cb: (name: string, arg?: unknown) => void) => {
      commandHandler = cb
      return off1
    })
    const host1 = {
      folder: '/demo',
      openFile: vi.fn(async () => {}),
      onCommand: onCommand1,
      emit: vi.fn(async () => {})
    }
    window.nexgraph.host = host1

    const onBackFirst = vi.fn()
    const onBackSecond = vi.fn()
    const view = render(<WorkspaceScreen project={project()} onBack={onBackFirst} />)

    expect(onCommand1).toHaveBeenCalledTimes(1)
    expect(off1).not.toHaveBeenCalled()

    // Gây nhiều lần re-render (chuyển thẻ, đổi prop onBack): không được hủy và đăng ký lại onCommand.
    await userEvent.click(screen.getByRole('tab', { name: 'Bản đồ' }))
    await userEvent.click(screen.getByRole('tab', { name: 'Báo cáo' }))
    view.rerender(<WorkspaceScreen project={project()} onBack={onBackSecond} />)

    expect(onCommand1).toHaveBeenCalledTimes(1)
    expect(off1).not.toHaveBeenCalled()

    // Gọi lệnh từ host phải dùng onBack mới nhất (không bị stale closure).
    act(() => commandHandler?.('overview'))
    expect(onBackFirst).not.toHaveBeenCalled()
    expect(onBackSecond).toHaveBeenCalledTimes(1)

    // Khi dependency host đổi sang đối tượng mới: hủy đăng ký cũ và đăng ký mới đúng 1 lần.
    const off2 = vi.fn()
    const onCommand2 = vi.fn(() => off2)
    window.nexgraph.host = {
      folder: '/demo-2',
      openFile: vi.fn(async () => {}),
      onCommand: onCommand2,
      emit: vi.fn(async () => {})
    }
    view.rerender(<WorkspaceScreen project={project()} onBack={onBackSecond} />)
    expect(off1).toHaveBeenCalledTimes(1)
    expect(onCommand2).toHaveBeenCalledTimes(1)

    // Khi initialCommand đến sau: effect phụ thuộc [hosted, initialCommand] chạy đúng 1 lần.
    view.rerender(<WorkspaceScreen project={project()} onBack={onBackSecond} initialCommand={{ name: 'view:graph' }} />)
    expect(screen.getByRole('tab', { name: 'Graph', selected: true })).toBeInTheDocument()

    view.unmount()
    expect(off2).toHaveBeenCalledTimes(1)
  })

  it('setDebugOpener không bị dọn/đăng ký lại mỗi lần render, nhưng cập nhật đúng khi đổi dự án', async () => {
    const read = vi.fn(async () => ({ text: 'const x = 1\n', eol: '\n' as const, bom: false, mtimeMs: 1, version: 'v1', readOnly: false }))
    installNexgraph({ fs: { read }, graph: { report: vi.fn(async () => emptyReport()) } })
    const spy = vi.spyOn(debugState, 'setDebugOpener')

    const view = render(<WorkspaceScreen project={project({ project_id: 'p1' })} />)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(typeof spy.mock.calls[0][0]).toBe('function')

    // Chuyển thẻ và bật/tắt bảng gây re-render nhiều lần: setDebugOpener không được chạy lại.
    await userEvent.click(screen.getByRole('tab', { name: 'Bản đồ' }))
    await userEvent.click(screen.getByRole('tab', { name: 'Báo cáo' }))
    await userEvent.click(screen.getByRole('button', { name: 'Tìm trong đồ thị' }))
    expect(spy).toHaveBeenCalledTimes(1)

    // Khi đổi project_id (dependency openCode thay đổi): dọn opener cũ (null) và đăng ký opener mới gắn p2.
    view.rerender(<WorkspaceScreen project={project({ project_id: 'p2', name: 'demo-2', path: '/demo-2' })} />)
    expect(spy).toHaveBeenCalledTimes(3)
    expect(spy.mock.calls[1][0]).toBeNull()
    const openerForP2 = spy.mock.calls[2][0]
    expect(typeof openerForP2).toBe('function')

    // Gọi opener mới mở tệp phải đọc từ dự án p2.
    act(() => openerForP2?.('src/app.ts', 4))
    expect(await screen.findByRole('tab', { name: 'app.ts', selected: true })).toBeInTheDocument()
    await waitFor(() => expect(read).toHaveBeenCalledWith('p2', 'src/app.ts'))

    view.unmount()
    expect(spy).toHaveBeenLastCalledWith(null)
  })

  it('registerFileMenuActions cập nhật theo openCode khi đổi dự án', async () => {
    const read = vi.fn(async () => ({ text: 'export const ok = true\n', eol: '\n' as const, bom: false, mtimeMs: 1, version: 'v1', readOnly: false }))
    installNexgraph({ fs: { read } })
    const view = render(<WorkspaceScreen project={project({ project_id: 'p1' })} />)
    view.rerender(<WorkspaceScreen project={project({ project_id: 'p2', name: 'demo-2', path: '/demo-2' })} />)

    act(() => openFileFromMenu('/demo-2/src/menu.ts', 'src/menu.ts'))
    expect(await screen.findByRole('tab', { name: 'menu.ts', selected: true })).toBeInTheDocument()
    await waitFor(() => expect(read).toHaveBeenCalledWith('p2', 'src/menu.ts'))

    view.unmount()
  })
})

describe('Wave 2A Workspace global wiring, context sync & sidebar bridges', () => {
  it('classifyFileKind & setActiveContext đồng bộ chính xác theo view/file đang mở', async () => {
    expect(classifyFileKind('README.md')).toBe('markdown')
    expect(classifyFileKind('data.csv')).toBe('csv')
    expect(classifyFileKind('data.tsv')).toBe('csv')
    expect(classifyFileKind('logo.svg')).toBe('svg')
    expect(classifyFileKind('pic.png')).toBe('image')
    expect(classifyFileKind('app.sqlite')).toBe('sqlite')
    expect(classifyFileKind('src/index.ts')).toBe('code')
    expect(classifyFileKind(undefined)).toBeNull()

    const read = vi.fn(async () => ({ text: '# hello\n', eol: '\n' as const, bom: false, mtimeMs: 1, version: 'v1', readOnly: false }))
    installNexgraph({ fs: { read }, graph: { report: vi.fn(async () => emptyReport()) } })
    const view = render(<WorkspaceScreen project={project()} />)

    await waitFor(() => expect(getActiveContext().activeView).toBe('overview'))
    expect(getActiveContext().activeFileKind).toBeNull()

    act(() => { runCommand('view.database') })
    await waitFor(() => expect(getActiveContext().activeView).toBe('database'))

    act(() => openFileFromMenu('/demo/README.md', 'README.md'))
    await waitFor(() => expect(getActiveContext().activeFileKind).toBe('markdown'))
    expect(getActiveContext().activeView).toBeNull()

    act(() => openFileFromMenu('/demo/src/a.ts', 'src/a.ts'))
    await waitFor(() => expect(getActiveContext().activeFileKind).toBe('code'))

    view.unmount()
    expect(getActiveContext().activeView).toBeNull()
    expect(getActiveContext().activeFileKind).toBeNull()
  })

  it('nối đủ tab.next/previous/close_others/close_all, outline.toggle, fullscreen/zoom/auto-save & cầu sự kiện sidebar', async () => {
    const read = vi.fn(async () => ({ text: 'export const a = 1\n', eol: '\n' as const, bom: false, mtimeMs: 1, version: 'v1', readOnly: false }))
    const toggleFullscreen = vi.fn(async () => true)
    const zoom = vi.fn(async () => 0.5)
    const stage = vi.fn(async () => {})
    const unstage = vi.fn(async () => {})
    installNexgraph({
      fs: { read },
      window: { toggleFullscreen, zoom },
      git: { stage, unstage }
    })
    setEditorPrefs({ autoSave: 'off' })
    const view = render(<WorkspaceScreen project={project()} />)

    // Mở 3 thẻ tệp và kiểm duyệt tuần tự tab.next / tab.previous
    act(() => {
      openFileFromMenu('/demo/a.ts', 'a.ts')
      openFileFromMenu('/demo/b.ts', 'b.ts')
      openFileFromMenu('/demo/c.ts', 'c.ts')
    })
    expect(await screen.findByRole('tab', { name: 'c.ts', selected: true })).toBeInTheDocument()

    act(() => { runCommand('tab.next') })
    expect(screen.getByRole('tab', { name: 'a.ts', selected: true })).toBeInTheDocument()
    act(() => { runCommand('tab.previous') })
    expect(screen.getByRole('tab', { name: 'c.ts', selected: true })).toBeInTheDocument()

    // git.stage_file / git.unstage_file xử lý trực tiếp trên activeFile
    act(() => { runCommand('git.stage_file') })
    await waitFor(() => expect(stage).toHaveBeenCalledWith('p1', ['c.ts']))
    act(() => { runCommand('git.unstage_file') })
    await waitFor(() => expect(unstage).toHaveBeenCalledWith('p1', ['c.ts']))

    // tab.close_others giữ c.ts, đóng a.ts và b.ts; tab.close_all đóng nốt c.ts
    act(() => { runCommand('tab.close_others') })
    expect(screen.getByRole('tab', { name: 'c.ts', selected: true })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'a.ts' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'b.ts' })).toBeNull()

    act(() => { runCommand('tab.close_all') })
    expect(screen.queryByRole('tab', { name: 'c.ts' })).toBeNull()

    // outline.toggle, fullscreen, zoom, auto-save
    act(() => { runCommand('outline.toggle') })
    expect(await screen.findByRole('heading', { level: 2, name: 'Ký hiệu tệp' })).toBeInTheDocument()

    act(() => { runCommand('window.toggle_fullscreen') })
    expect(toggleFullscreen).toHaveBeenCalledOnce()
    act(() => { runCommand('app.zoom_in'); runCommand('app.zoom_out'); runCommand('app.zoom_reset') })
    expect(zoom).toHaveBeenNthCalledWith(1, 'in')
    expect(zoom).toHaveBeenNthCalledWith(2, 'out')
    expect(zoom).toHaveBeenNthCalledWith(3, 'reset')

    act(() => { runCommand('file.toggle_auto_save') })
    expect(getEditorPrefs().autoSave).toBe('afterDelay')

    // Cầu sự kiện sang các sidebar khi đang đóng -> mở panel + dispatch sự kiện qua rAF
    const received: string[] = []
    const events = [
      'nexgraph:open-project-replace',
      'nexgraph:reveal-active-file',
      'nexgraph:git-branch-switch',
      'nexgraph:debug-focus-console',
      'nexgraph:debug-open-traceback'
    ]
    const listeners = events.map((name) => {
      const fn = () => received.push(name)
      window.addEventListener(name, fn)
      return () => window.removeEventListener(name, fn)
    })
    try {
      act(() => { runCommand('project_search.replace') })
      await waitFor(() => expect(received).toContain('nexgraph:open-project-replace'))

      act(() => { runCommand('tree.reveal_active') })
      await waitFor(() => expect(received).toContain('nexgraph:reveal-active-file'))

      act(() => { runCommand('git.branch_switch') })
      await waitFor(() => expect(received).toContain('nexgraph:git-branch-switch'))

      act(() => { runCommand('debug.focus_console') })
      await waitFor(() => expect(received).toContain('nexgraph:debug-focus-console'))

      act(() => { runCommand('debug.open_traceback') })
      await waitFor(() => expect(received).toContain('nexgraph:debug-open-traceback'))
    } finally {
      for (const off of listeners) off()
      view.unmount()
    }
  })

  it('agent.toggle xử lý đúng 4 trạng thái (đóng→mở+focus, mở+ngoài→focus, mở+trong→đóng, center→dock+đóng) và focus.editor', async () => {
    installNexgraph()
    const focusEvents: number[] = []
    const onFocusComposer = () => focusEvents.push(Date.now())
    window.addEventListener('nexgraph:focus-agent-composer', onFocusComposer)
    const view = render(<WorkspaceScreen project={project()} />)
    try {
      const toggleBtn = screen.getByRole('button', { name: 'Ẩn/hiện trợ lý AI' })
      expect(toggleBtn).toHaveAttribute('aria-pressed', 'true')

      // Đang mở nhưng focus ở ngoài chat -> phát sự kiện focus composer, không đóng
      toggleBtn.focus()
      act(() => { runCommand('agent.toggle') })
      expect(focusEvents.length).toBeGreaterThanOrEqual(1)
      expect(toggleBtn).toHaveAttribute('aria-pressed', 'true')

      // Focus nằm trong chat -> agent.toggle đóng khung chat
      const composer = await screen.findByPlaceholderText(/Hỏi về dự án/)
      composer.focus()
      act(() => { runCommand('agent.toggle') })
      expect(toggleBtn).toHaveAttribute('aria-pressed', 'false')

      // Đang đóng -> agent.toggle mở lại & phát sự kiện focus composer
      const beforeReopen = focusEvents.length
      act(() => { runCommand('agent.toggle') })
      expect(toggleBtn).toHaveAttribute('aria-pressed', 'true')
      await waitFor(() => expect(focusEvents.length).toBeGreaterThan(beforeReopen))

      // Đang ở chế độ center -> thoát về dock & đóng
      act(() => { setChatPlacement('p1', 'center') })
      act(() => { runCommand('agent.toggle') })
      expect(toggleBtn).toHaveAttribute('aria-pressed', 'false')
      expect(useChatPlacement).toBeTypeOf('function')

      // focus.editor trả focus về vùng làm việc chính / editor
      act(() => { runCommand('focus.editor') })
      expect(document.activeElement).toBe(document.querySelector('.workspace-shell .canvas-wrap'))
    } finally {
      window.removeEventListener('nexgraph:focus-agent-composer', onFocusComposer)
      view.unmount()
    }
  })
})
