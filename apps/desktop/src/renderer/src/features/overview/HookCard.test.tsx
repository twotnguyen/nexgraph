// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { installNexgraph, project } from '../../test-utils'
import { HookCard } from './HookCard'

const PREVIEW = ['post-commit', 'post-checkout', 'post-merge', 'post-rewrite'].map((n) => `/p/.git/hooks/${n}\n# >>> nexgraph >>>`).join('\n')
const setup = (status: 'no_git' | 'off' | 'on' | 'outdated' | 'outside_repo') => {
  const h = installNexgraph({ hook: { status: vi.fn(async () => status), preview: vi.fn(async () => PREVIEW) } })
  render(<HookCard project={project()} />)
  return h
}

describe('HookCard', () => {
  it('off: hiện "Chưa bật"; bấm thì có xem trước và nút Bật gọi install', async () => {
    const { api } = setup('off')
    expect(await screen.findByText('Chưa bật')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Tự cập nhật theo Git/ }))
    expect(await screen.findByText(/\/p\/\.git\/hooks\/post-rewrite/)).toBeInTheDocument()
    expect(screen.getByText(/post-commit, post-checkout, post-merge, post-rewrite/)).toBeInTheDocument()
    expect(screen.getByText(/đổi nhánh, merge và rebase/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Bật' }))
    expect(api.hook.install).toHaveBeenCalledWith(expect.any(String))
  })

  it('on: hiện nút Tắt gọi uninstall', async () => {
    const { api } = setup('on')
    await userEvent.click(await screen.findByRole('button', { name: /Tự cập nhật theo Git/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Tắt' }))
    expect(api.hook.uninstall).toHaveBeenCalled()
  })

  it('no_git: thẻ vô hiệu với câu noGit', async () => {
    setup('no_git')
    expect(await screen.findByText('Dự án không phải kho Git')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Tự cập nhật theo Git/ })).toBeDisabled()
  })

  it('outdated: hiện câu cần cài lại', async () => {
    setup('outdated')
    expect(await screen.findByText('Hook cũ, thiếu hoặc đường dẫn engine đã đổi, cần cài lại')).toBeInTheDocument()
  })

  it('outside_repo: câu dễ hiểu, thẻ vô hiệu, không hiện lỗi kỹ thuật', async () => {
    setup('outside_repo')
    expect(await screen.findByText(/core.hooksPath trỏ ra ngoài kho/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Tự cập nhật theo Git/ })).toBeDisabled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('Wave 2: hiện danh sách graph.json đang theo dõi và bật/tắt bộ gộp Git 3-way opt-in', async () => {
    const installMergeDriver = vi.fn(async () => ({
      status: 'on' as const, trackedPaths: ['graphify-out/graph.json'], configuredPaths: ['graphify-out/graph.json'], driver: 'nexgraph-engine merge-driver %O %A %B'
    }))
    const uninstallMergeDriver = vi.fn(async () => ({
      status: 'off' as const, trackedPaths: ['graphify-out/graph.json'], configuredPaths: [], driver: null
    }))
    installNexgraph({
      hook: {
        status: vi.fn(async () => 'off' as const),
        preview: vi.fn(async () => PREVIEW),
        mergeDriverStatus: vi.fn(async () => ({
          status: 'off' as const, trackedPaths: ['graphify-out/graph.json'], configuredPaths: [], driver: null
        })),
        installMergeDriver,
        uninstallMergeDriver
      }
    })
    render(<HookCard project={project()} />)
    await userEvent.click(await screen.findByRole('button', { name: /Tự cập nhật theo Git/ }))
    expect(await screen.findByText('graphify-out/graph.json')).toBeInTheDocument()

    const sw = screen.getByRole('switch', { name: 'Cài bộ gộp Git 3-way cho graph.json' })
    expect(sw).toHaveAttribute('aria-checked', 'false')
    await userEvent.click(sw)
    expect(installMergeDriver).toHaveBeenCalledWith('p1', 'graphify-out/graph.json')
    expect(sw).toHaveAttribute('aria-checked', 'true')

    await userEvent.click(sw)
    expect(uninstallMergeDriver).toHaveBeenCalledWith('p1')
    expect(sw).toHaveAttribute('aria-checked', 'false')
  })
})
