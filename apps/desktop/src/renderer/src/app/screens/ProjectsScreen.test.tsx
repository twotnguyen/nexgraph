// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { installNexgraph, project } from '../../test-utils'
import { ProjectsScreen } from './ProjectsScreen'

describe('ProjectsScreen', () => {
  it('picks a folder, opens the project and reports it', async () => {
    const { api } = installNexgraph()
    const onOpened = vi.fn()
    render(<ProjectsScreen engineReady onOpened={onOpened} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mở thư mục…' }))
    await waitFor(() => expect(onOpened).toHaveBeenCalledWith(project()))
    expect(api.project.open).toHaveBeenCalledWith('/Đồ án/demo')
  })

  it('does nothing when the dialog is cancelled', async () => {
    const { api } = installNexgraph({ project: { pickFolder: vi.fn(async () => null) } })
    const onOpened = vi.fn()
    render(<ProjectsScreen engineReady onOpened={onOpened} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mở thư mục…' }))
    expect(api.project.open).not.toHaveBeenCalled()
    expect(onOpened).not.toHaveBeenCalled()
  })

  it('shows an error message when opening fails', async () => {
    installNexgraph({ project: { open: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'bad_path' }) }) } })
    render(<ProjectsScreen engineReady onOpened={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mở thư mục…' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Không mở được thư mục này')
  })

  it('disables opening while the engine is not ready', () => {
    installNexgraph()
    render(<ProjectsScreen engineReady={false} onOpened={() => {}} />)
    expect(screen.getByRole('button', { name: 'Mở thư mục…' })).toBeDisabled()
    expect(screen.getByText('Engine chưa sẵn sàng, vui lòng đợi…')).toBeInTheDocument()
  })

  it('lists recent projects and opens one by clicking it', async () => {
    const recent = [project({ name: 'bookstore', path: '/a/bookstore' }), project({ project_id: 'p2', name: 'ứng dụng', path: '/b/ứng dụng' })]
    const { api } = installNexgraph({ project: { list: vi.fn(async () => recent) } })
    const onOpened = vi.fn()
    render(<ProjectsScreen engineReady onOpened={onOpened} />)
    await userEvent.click(await screen.findByRole('button', { name: /^ứng dụng/ }))
    expect(api.project.open).toHaveBeenCalledWith('/b/ứng dụng')
  })

  it('shows the last index date and distinguishes unindexed projects', async () => {
    const timestamp = 1_700_000_000
    installNexgraph({ project: { list: vi.fn(async () => [
      project({ name: 'Đã có đồ thị', last_indexed_at: timestamp }),
      project({ project_id: 'p2', name: 'Dự án mới', last_indexed_at: null })
    ]) } })
    render(<ProjectsScreen engineReady onOpened={() => {}} />)
    const indexed = await screen.findByRole('button', { name: /^Đã có đồ thị/ })
    expect(indexed.querySelector('time')).toHaveAttribute('datetime', new Date(timestamp * 1000).toISOString())
    expect(screen.getByRole('button', { name: /^Dự án mới/ })).toHaveTextContent('Chưa lập chỉ mục')
  })

  it('only removes a recent item after confirmation', async () => {
    const item = project({ name: 'ứng dụng' })
    const remove = vi.fn(async () => {})
    installNexgraph({ project: { list: vi.fn(async () => [item]), remove } })
    render(<ProjectsScreen engineReady onOpened={() => {}} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Gỡ ứng dụng khỏi danh sách' }))
    const dialog = await screen.findByRole('dialog', { name: 'Gỡ dự án khỏi danh sách' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }))
    expect(remove).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Gỡ ứng dụng khỏi danh sách' }))
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Gỡ dự án' }))
    expect(remove).toHaveBeenCalledWith(item.project_id)
    expect(await screen.findByText('Đã gỡ ứng dụng khỏi danh sách gần đây.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^ứng dụng/ })).not.toBeInTheDocument()
  })

  it('opens a project from a GitHub URL after the clone job finishes', async () => {
    const cloned = project({ project_id: 'p9', name: 'repo-1a2b3c4d', path: '/data/clones/repo-1a2b3c4d' })
    const { api } = installNexgraph({
      index: { status: vi.fn(async () => ({ job_id: 'c1', project_id: null, kind: 'clone', state: 'done' as const,
        files_done: 2, files_total: 2, message: null, result: { project: cloned } })) }
    })
    const onOpened = vi.fn()
    render(<ProjectsScreen engineReady onOpened={onOpened} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mở từ URL…' }))
    await userEvent.type(screen.getByLabelText('URL kho mã GitHub hoặc GitLab'), 'https://github.com/owner/repo')
    await userEvent.click(screen.getByRole('button', { name: 'Tải về và mở' }))
    await waitFor(() => expect(onOpened).toHaveBeenCalledWith(cloned))
    expect(api.sources.clone).toHaveBeenCalledWith('https://github.com/owner/repo')
  })

  it('shows the engine error when the URL is rejected', async () => {
    installNexgraph({ sources: { clone: vi.fn(async () => { throw { code: 'bad_url', message: 'Chỉ nhận URL https://github.com' } }) } })
    render(<ProjectsScreen engineReady onOpened={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Mở từ URL…' }))
    await userEvent.type(screen.getByLabelText('URL kho mã GitHub hoặc GitLab'), 'https://example.com/a/b')
    await userEvent.click(screen.getByRole('button', { name: 'Tải về và mở' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Chỉ nhận URL https://github.com')
  })

  it('adds a recent project to the shared graph and removes a member', async () => {
    const a = project({ project_id: 'pa', name: 'thư viện', path: '/a' })
    const b = project({ project_id: 'pb', name: 'ứng dụng', path: '/b' })
    const members = vi.fn(async () => [{ project_id: 'pa', name: 'thư viện', path: '/a', added_at: 1, available: true }])
    const { api } = installNexgraph({ project: { list: vi.fn(async () => [a, b]) }, globalGraph: { list: members } })
    render(<ProjectsScreen engineReady onOpened={() => {}} onOpenGlobal={() => {}} />)
    const group = await screen.findByRole('region', { name: 'Graph chung' })
    expect(await within(group).findByRole('checkbox', { name: 'thư viện' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Thêm thư viện vào graph chung' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Thêm ứng dụng vào graph chung' }))
    expect(api.globalGraph.add).toHaveBeenCalledWith('pb')
    await userEvent.click(within(group).getByRole('button', { name: 'Gỡ thư viện khỏi graph chung' }))
    expect(api.globalGraph.remove).toHaveBeenCalledWith('pa')
  })

  it('opens the combined view with the selected members', async () => {
    const members = [
      { project_id: 'pa', name: 'thư viện', path: '/a', added_at: 1, available: true },
      { project_id: 'pb', name: 'ứng dụng', path: '/b', added_at: 2, available: true },
      { project_id: 'pc', name: null, path: null, added_at: 3, available: false }
    ]
    installNexgraph({ globalGraph: { list: vi.fn(async () => members) } })
    const onOpenGlobal = vi.fn()
    render(<ProjectsScreen engineReady onOpened={() => {}} onOpenGlobal={onOpenGlobal} />)
    const group = await screen.findByRole('region', { name: 'Graph chung' })
    const view = within(group).getByRole('button', { name: 'Xem chung' })
    await within(group).findByRole('checkbox', { name: 'thư viện' })
    expect(view).toBeDisabled()
    await userEvent.click(within(group).getByRole('checkbox', { name: 'thư viện' }))
    await userEvent.click(within(group).getByRole('checkbox', { name: 'ứng dụng' }))
    expect(within(group).getByRole('checkbox', { name: /Không còn dùng được/ })).toBeDisabled()
    await userEvent.click(view)
    expect(onOpenGlobal).toHaveBeenCalledWith(['pa', 'pb'])
  })

  it('cảnh báo khi không đọc được lần lập chỉ mục cuối của dự án', async () => {
    installNexgraph({ project: { list: vi.fn(async () => [project({
      name: 'Hỏng', last_indexed_at: null, last_index_error: 'Không đọc được lần lập chỉ mục cuối (DatabaseError: bad)'
    })]) } })
    render(<ProjectsScreen engineReady onOpened={() => {}} />)
    const row = await screen.findByRole('button', { name: /^Hỏng/ })
    expect(row).toHaveTextContent('Không đọc được lần lập chỉ mục cuối')
    expect(row.querySelector('[role="status"]')).toHaveAttribute('title', 'Không đọc được lần lập chỉ mục cuối (DatabaseError: bad)')
  })

  it('tìm kiếm không dấu, lọc theo trạng thái index, sắp xếp tên A–Z và hỗ trợ Ctrl+F', async () => {
    const recent = [
      project({ project_id: 'p1', name: 'zeta-api', path: '/work/zeta-api', last_indexed_at: 1_700_000_200 }),
      project({ project_id: 'p2', name: 'Ứng dụng bán hàng', path: '/work/shop-app', last_indexed_at: null }),
      project({ project_id: 'p3', name: 'alpha-core', path: '/lib/alpha-core', last_indexed_at: 1_700_000_100 })
    ]
    installNexgraph({ project: { list: vi.fn(async () => recent) } })
    render(<ProjectsScreen engineReady onOpened={() => {}} />)

    await screen.findByRole('button', { name: /^zeta-api/ })
    const search = screen.getByRole('searchbox', { name: 'Tìm dự án' })

    // Ctrl+F đưa tiêu điểm vào ô tìm kiếm.
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true })
    expect(search).toHaveFocus()

    // Tìm tiếng Việt không dấu khớp dự án có dấu.
    await userEvent.type(search, 'ung dung')
    expect(screen.getByRole('button', { name: /^Ứng dụng bán hàng/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^zeta-api/ })).not.toBeInTheDocument()

    // Xóa tìm kiếm và kiểm tra lọc trạng thái.
    await userEvent.click(screen.getByRole('button', { name: 'Xóa tìm kiếm' }))
    const filterGroup = screen.getByRole('group', { name: 'Lọc dự án theo trạng thái' })
    await userEvent.click(within(filterGroup).getByRole('button', { name: /Đã index/ }))
    expect(screen.getByRole('button', { name: /^zeta-api/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^alpha-core/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Ứng dụng bán hàng/ })).not.toBeInTheDocument()

    await userEvent.click(within(filterGroup).getByRole('button', { name: /Chưa index/ }))
    expect(screen.getByRole('button', { name: /^Ứng dụng bán hàng/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^zeta-api/ })).not.toBeInTheDocument()

    // Lọc không khớp hiện nút đặt lại bộ lọc.
    await userEvent.type(search, 'khong-ton-tai')
    expect(screen.getByText('Không tìm thấy dự án nào khớp bộ lọc.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Đặt lại bộ lọc' }))
    expect(screen.getByRole('button', { name: /^zeta-api/ })).toBeInTheDocument()

    // Sắp xếp theo tên A–Z đặt alpha-core lên đầu.
    await userEvent.selectOptions(screen.getByLabelText('Sắp xếp dự án'), 'name')
    const cards = screen.getAllByRole('listitem').map((li) => li.textContent ?? '')
    const projectCardTexts = cards.filter((t) => /alpha-core|zeta-api|Ứng dụng bán hàng/.test(t))
    expect(projectCardTexts[0]).toContain('alpha-core')
    expect(projectCardTexts[2]).toContain('zeta-api')
  })

  it('kéo thả thư mục bật overlay data-dragging và gọi project.openDropped', async () => {
    const droppedProject = project({ project_id: 'p-drop', name: 'dropped-repo', path: '/tmp/dropped-repo' })
    const openDropped = vi.fn(async () => droppedProject)
    installNexgraph({ project: { openDropped } })
    const onOpened = vi.fn()
    const { container } = render(<ProjectsScreen engineReady onOpened={onOpened} />)

    const main = container.querySelector('main.projects-hub') as HTMLElement
    expect(main).not.toBeNull()
    const fakeFolder = new File([''], 'dropped-repo', { type: '' })
    const dt = { types: ['Files'], files: [fakeFolder], dropEffect: 'none' }

    fireEvent.dragEnter(main, { dataTransfer: dt })
    expect(main).toHaveAttribute('data-dragging', 'true')
    expect(screen.getByText('Thả thư mục mã nguồn vào đây để mở')).toBeInTheDocument()

    fireEvent.drop(main, { dataTransfer: dt })
    expect(main).not.toHaveAttribute('data-dragging')
    await waitFor(() => expect(openDropped).toHaveBeenCalledWith(fakeFolder))
    expect(onOpened).toHaveBeenCalledWith(droppedProject)
  })

  it('không báo lỗi khi người dùng huỷ xác nhận thư mục kéo thả (openDropped trả null)', async () => {
    const openDropped = vi.fn(async () => null)
    installNexgraph({ project: { openDropped } })
    const onOpened = vi.fn()
    const { container } = render(<ProjectsScreen engineReady onOpened={onOpened} />)

    const main = container.querySelector('main.projects-hub') as HTMLElement
    const fakeFolder = new File([''], 'cancelled-repo', { type: '' })
    fireEvent.drop(main, { dataTransfer: { types: ['Files'], files: [fakeFolder] } })

    await waitFor(() => expect(openDropped).toHaveBeenCalledWith(fakeFolder))
    expect(onOpened).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('hiện thẻ cảnh báo lỗi Engine cùng nút Khởi động lại engine khi engineStatus lỗi', async () => {
    installNexgraph()
    const onRestartEngine = vi.fn()
    render(
      <ProjectsScreen
        engineReady={false}
        engineStatus={{ state: 'error', message: 'Không tìm thấy Python 3', restartable: true }}
        onRestartEngine={onRestartEngine}
        onOpened={() => {}}
      />
    )

    expect(screen.getByText('Engine chưa sẵn sàng, vui lòng đợi…')).toBeInTheDocument()
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Engine gặp lỗi khi khởi động')
    expect(alert).toHaveTextContent('Không tìm thấy Python 3')

    await userEvent.click(screen.getByRole('button', { name: 'Khởi động lại engine' }))
    expect(onRestartEngine).toHaveBeenCalledTimes(1)
  })

  it('hiển thị hướng dẫn 3 bước khi danh sách dự án trống và mở thư mục từ nút CTA', async () => {
    const { api } = installNexgraph({ project: { list: vi.fn(async () => []) } })
    const onOpened = vi.fn()
    render(<ProjectsScreen engineReady onOpened={onOpened} />)

    expect(await screen.findByText('Bắt đầu với NexGraph trong 3 bước')).toBeInTheDocument()
    expect(screen.getByText('Chưa có dự án nào. Hãy mở một thư mục mã nguồn.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Mở thư mục dự án đầu tiên' }))
    await waitFor(() => expect(onOpened).toHaveBeenCalledWith(project()))
    expect(api.project.pickFolder).toHaveBeenCalledTimes(1)
  })

  it('hiển thị trạng thái Git/Nex AI trên SystemReadinessBar (passive), phân biệt đúng kết nối thật và bỏ qua im lặng khi API lỗi', async () => {
    const getSettings = vi.fn(async () => ({ baseUrl: '', model: 'gpt-5', hasKey: true }))
    installNexgraph({
      engine: { tools: vi.fn(async () => ({ git: true })) },
      ai: { getSettings }
    })
    const onOpenSettings = vi.fn()
    const { unmount } = render(
      <ProjectsScreen
        engineReady
        engineStatus={{ state: 'ready', engineVersion: '0.2.0', vendorCommit: 'abc' }}
        onOpenSettings={onOpenSettings}
        onOpened={() => {}}
      />
    )
    expect(screen.getByText('Engine: sẵn sàng (v0.2.0)')).toBeInTheDocument()
    expect(await screen.findByText('Git sẵn sàng')).toBeInTheDocument()
    expect(await screen.findByText('Nex AI: đã kết nối')).toBeInTheDocument()
    expect(getSettings).toHaveBeenCalledWith({ passive: true })
    unmount()

    // Cloud provider chưa có key và không phải freeTier không báo "đã kết nối".
    installNexgraph({
      ai: { getSettings: vi.fn(async () => ({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', hasKey: false, nexDestination: true })) }
    })
    const { unmount: unmountCloudNoKey } = render(<ProjectsScreen engineReady onOpened={() => {}} onOpenSettings={onOpenSettings} />)
    expect(await screen.findByRole('button', { name: 'Kết nối AI →' })).toBeInTheDocument()
    expect(screen.queryByText('Nex AI: đã kết nối')).not.toBeInTheDocument()
    unmountCloudNoKey()

    // Local loopback (Ollama) có model và không cần key vẫn báo "đã kết nối".
    installNexgraph({
      ai: { getSettings: vi.fn(async () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3', hasKey: false })) }
    })
    const { unmount: unmountLocal } = render(<ProjectsScreen engineReady onOpened={() => {}} onOpenSettings={onOpenSettings} />)
    expect(await screen.findByText('Nex AI: đã kết nối')).toBeInTheDocument()
    unmountLocal()

    // Bắt lỗi im lặng nếu engine.tools / ai.getSettings bị từ chối.
    installNexgraph({
      engine: { tools: vi.fn(async () => { throw new Error('offline') }) },
      ai: { getSettings: vi.fn(async () => { throw new Error('offline') }) }
    })
    render(<ProjectsScreen engineReady onOpened={() => {}} onOpenSettings={onOpenSettings} />)
    await waitFor(() => expect(screen.getByText('Bắt đầu với NexGraph trong 3 bước')).toBeInTheDocument())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
