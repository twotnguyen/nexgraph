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
import { openFileFromMenu } from '../../fileMenuActions'
import { WorkspaceScreen } from '../WorkspaceScreen'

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
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; constructor() {} })
})

beforeEach(() => {
  localStorage.setItem('nexgraph.chat.dock', 'right')
})

afterEach(() => {
  vi.restoreAllMocks()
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
