// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { installNexgraph, project } from '../../../test-utils'

const crash = vi.hoisted(() => ({
  tree: false,
  map: false,
  agent: false,
  terminal: false
}))

vi.mock('../../../features/architecture/layout/elkLayoutService', async () => ({
  layoutDiagram: async (nodes: { id: string }[]) => ({
    pos: Object.fromEntries(nodes.map((n, i) => [n.id, { x: i * 220, y: 0 }])),
    routes: {}
  })
}))

vi.mock('../../../features/tree/TreeView', () => ({
  TreeView: () => {
    if (crash.tree) throw new Error('Lỗi render cây tệp')
    return <div>Cây tệp ổn định</div>
  }
}))

vi.mock('../../../features/map/MapView', () => ({
  MapView: () => {
    if (crash.map) throw new Error('Lỗi render bản đồ')
    return <div>Bản đồ ổn định</div>
  }
}))

vi.mock('../../../features/agent/AgentPanel', () => ({
  AgentPanel: () => {
    if (crash.agent) throw new Error('Lỗi render trợ lý AI')
    return <aside className="chat">Trợ lý AI ổn định</aside>
  }
}))

vi.mock('../../../features/terminal/TerminalPanel', () => ({
  TerminalPanel: ({ hidden }: { hidden?: boolean }) => {
    if (crash.terminal) throw new Error('Lỗi render terminal')
    return <div role="region" aria-label="Terminal" hidden={hidden}>Terminal ổn định</div>
  }
}))

vi.mock('../../../features/editor/monaco', () => ({
  languageFor: () => 'typescript',
  createMirror: () => null,
  createEditor: vi.fn()
}))

import { WorkspaceScreen } from '../WorkspaceScreen'
import { runCommand } from '../../../shared/lib/commands'

beforeAll(() => {
  class RO { observe() {} unobserve() {} disconnect() {} }
  vi.stubGlobal('ResizeObserver', RO)
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; constructor() {} })
})

beforeEach(() => {
  crash.tree = false
  crash.map = false
  crash.agent = false
  crash.terminal = false
  localStorage.setItem('nexgraph.chat.dock', 'right')
  installNexgraph()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('WorkspaceScreen ErrorBoundary theo từng pane', () => {
  it('lỗi ở thanh bên trái không làm sập vùng giữa và khung trợ lý AI, bấm Thử lại sẽ khôi phục', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    crash.tree = true
    render(<WorkspaceScreen project={project()} />)

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Vùng Duyệt tệp gặp sự cố hiển thị')
    expect(alert).toHaveTextContent('Lỗi render cây tệp')
    // Các pane khác vẫn sống bình thường.
    expect(screen.getByRole('tab', { name: 'Kiến trúc', selected: true })).toBeInTheDocument()
    expect(screen.getByText('Trợ lý AI ổn định')).toBeInTheDocument()

    crash.tree = false
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Cây tệp ổn định')).toBeInTheDocument()
  })

  it('lỗi ở vùng giữa không làm sập thanh bên và trợ lý AI; bấm Thử lại hoặc đổi thẻ đều khôi phục', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    crash.map = true
    render(<WorkspaceScreen project={project()} />)

    await userEvent.click(screen.getByRole('tab', { name: 'Bản đồ' }))
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Vùng Vùng làm việc chính gặp sự cố hiển thị')
    expect(alert).toHaveTextContent('Lỗi render bản đồ')
    expect(screen.getByText('Cây tệp ổn định')).toBeInTheDocument()
    expect(screen.getByText('Trợ lý AI ổn định')).toBeInTheDocument()

    // Bấm Thử lại khôi phục lại Bản đồ.
    crash.map = false
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Bản đồ ổn định')).toBeInTheDocument()

    // Nếu lỗi lại rồi người dùng chuyển sang thẻ khác: resetKey tự đặt lại ranh giới lỗi.
    crash.map = true
    await userEvent.click(screen.getByRole('tab', { name: 'Kiến trúc' }))
    await userEvent.click(screen.getByRole('tab', { name: 'Bản đồ' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Lỗi render bản đồ')
    await userEvent.click(screen.getByRole('tab', { name: 'Kiến trúc' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('lỗi ở khung trợ lý AI bên phải không làm sập thanh bên và vùng giữa, bấm Thử lại khôi phục', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    crash.agent = true
    render(<WorkspaceScreen project={project()} />)

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Vùng Trợ lý AI gặp sự cố hiển thị')
    expect(alert).toHaveTextContent('Lỗi render trợ lý AI')
    expect(screen.getByText('Cây tệp ổn định')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Kiến trúc', selected: true })).toBeInTheDocument()

    crash.agent = false
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Trợ lý AI ổn định')).toBeInTheDocument()
  })

  it('lỗi ở panel dưới (Terminal) không làm sập các pane còn lại và bấm Thử lại khôi phục', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    crash.terminal = true
    render(<WorkspaceScreen project={project()} />)

    act(() => { expect(runCommand('terminal.toggle')).toBe(true) })
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Vùng Terminal gặp sự cố hiển thị')
    expect(alert).toHaveTextContent('Lỗi render terminal')
    expect(screen.getByText('Cây tệp ổn định')).toBeInTheDocument()
    expect(screen.getByText('Trợ lý AI ổn định')).toBeInTheDocument()

    crash.terminal = false
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Terminal ổn định')).toBeInTheDocument()
  })
})
