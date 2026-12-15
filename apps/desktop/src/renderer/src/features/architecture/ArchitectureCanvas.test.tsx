// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NexGraphApi } from '@nexgraph/contracts/api'
import type { ArchEvidence, ArchView } from '@nexgraph/contracts/graph-types'
import { installNexgraph } from '../../test-utils'
import { setLocale } from '../../shared/lib/locale'

afterEach(() => setLocale('vi'))

vi.mock('./layout/elkLayoutService', async () => ({
  layoutDiagram: async (nodes: { id: string; width: number }[]) => {
    let x = 0
    const pos = Object.fromEntries(nodes.map((n) => {
      const point = { x, y: 0 }
      x += n.width + 48
      return [n.id, point]
    }))
    return { pos, routes: {} }
  }
}))

import { ArchitectureCanvas } from './ArchitectureCanvas'

beforeAll(() => {
  class RO { observe() {} unobserve() {} disconnect() {} }
  vi.stubGlobal('ResizeObserver', RO)
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
})

const block = (id: string, label: string, kind: ArchView['blocks'][number]['kind'] = 'directory', size = 3) =>
  ({ id, label, kind, size, symbols: size * 4, drillable: kind !== 'file' })
const ROOT: ArchView = {
  parent: null,
  blocks: [block('dir:lib', 'lib', 'package', 8), block('dir:test', 'test', 'directory', 1),
           block('file:lib/a.dart', 'a.dart', 'file', 1), block('more:', 'Khác (9 mục)', 'group', 18)],
  links: [{ from: 'dir:test', to: 'dir:lib', count: 3, types: { CALLS: 2, IMPORTS: 1 } },
          { from: 'dir:lib', to: 'file:lib/a.dart', count: 1, types: { IMPORTS: 1 } }]
}
const CHILD = (id: string): ArchView => ({ parent: { id, label: id.split('/').pop() ?? id }, blocks: [block('file:lib/x.dart', 'x.dart', 'file', 1)], links: [] })
const ev = (line: number): ArchEvidence => ({ file: 'lib/a.dart', line, edge: { id: line, source: 'lib/a.dart::A.run#method', target: 'lib/b.dart#file',
  type: 'CALLS', subtype: null, confidence: 'INFERRED', confidence_score: 0.9, origin: 'resolver', evidence: { file: 'lib/a.dart', line, col: 0 } } })

function setup(over: Partial<NexGraphApi['graph']> = {}, onParentChange?: (parent?: string) => void) {
  const architecture = vi.fn(async (_p: string, parent?: string) => (parent ? CHILD(parent) : ROOT))
  const archEvidence = vi.fn(async () => [ev(12), ev(30)])
  installNexgraph({ graph: { architecture, archEvidence, ...over } })
  const onOpenNode = vi.fn()
  render(<div style={{ width: 900, height: 600 }}><ArchitectureCanvas projectId="p1" onOpenNode={onOpenNode} onParentChange={onParentChange} /></div>)
  return { architecture, archEvidence, onOpenNode }
}
const nodeByText = (text: string) => screen.getByText(text, { selector: '.react-flow__node b' })

describe('ArchitectureCanvas', () => {
  it('reflows sibling blocks on expand and collapse', async () => {
    setup()
    const expand = await screen.findByRole('button', { name: 'Mở rộng khối lib tại chỗ' })
    const sibling = () => nodeByText('test').closest<HTMLElement>('.react-flow__node')?.style.transform
    const before = sibling()
    await userEvent.click(expand)
    await screen.findByText('x.dart')
    await waitFor(() => expect(sibling()).not.toBe(before))
    await userEvent.click(screen.getByRole('button', { name: 'Thu gọn khối lib' }))
    await waitFor(() => expect(sibling()).toBe(before))
  })

  it('filters and sorts relations without changing the graph', async () => {
    setup()
    const list = await screen.findByRole('list', { name: 'Quan hệ giữa các khối' })
    const links = () => within(list).getAllByRole('button')
    expect(links()[0]).toHaveTextContent('test → lib')
    await userEvent.click(screen.getByRole('button', { name: 'Sắp xếp theo tên' }))
    expect(links()[0]).toHaveTextContent('lib → a.dart')
    await userEvent.type(screen.getByRole('searchbox'), 'TEST')
    expect(links()).toHaveLength(1)
    expect(links()[0]).toHaveTextContent('test → lib')
    expect(nodeByText('a.dart')).toBeInTheDocument()
  })

  it('hiện attribution của React Flow đúng giấy phép', async () => {
    setup()
    await screen.findByText('lib', { selector: '.react-flow__node b' })
    const attribution = document.querySelector('.react-flow__attribution')
    expect(attribution).not.toBeNull()
    expect(attribution).toHaveTextContent('React Flow')
  })

  it('mở tệp từ bản đồ tại thư mục chứa và chọn đúng khối tệp', async () => {
    const architecture = vi.fn(async () => CHILD('dir:lib'))
    installNexgraph({ graph: { architecture } })
    render(<ArchitectureCanvas projectId="p1" initialParent="file:lib/x.dart" onOpenNode={() => {}} />)
    await screen.findByText('x.dart', { selector: '.react-flow__node b' })
    expect(architecture).toHaveBeenCalledWith('p1', 'dir:lib')
    expect(nodeByText('x.dart').closest('.react-flow__node')).toHaveClass('selected')
  })

  it('renders one node per block, the legend, and one relation per link with its count', async () => {
    setup()
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))
    expect(screen.getByText('Mũi tên = quan hệ có thật trong code')).toBeInTheDocument()
    expect(screen.getByText('Số trên mũi tên = số bằng chứng')).toBeInTheDocument()
    const rel = screen.getByRole('list', { name: 'Quan hệ giữa các khối' })
    expect(within(rel).getAllByRole('button')).toHaveLength(2)
    expect(within(rel).getByRole('button', { name: /test.*lib/ })).toHaveTextContent('3')
    expect(screen.getByText('8 tệp')).toBeInTheDocument()
  })

  it('drills into a directory block, extends the breadcrumb and can go back', async () => {
    const onParentChange = vi.fn()
    const { architecture } = setup({}, onParentChange)
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))
    fireEvent.click(nodeByText('lib'))
    await waitFor(() => expect(architecture).toHaveBeenLastCalledWith('p1', 'dir:lib'))
    expect(onParentChange).toHaveBeenLastCalledWith('dir:lib')
    const crumbs = screen.getByRole('navigation', { name: 'Đường dẫn khối' })
    await waitFor(() => expect(within(crumbs).getAllByRole('button')).toHaveLength(2))
    await userEvent.click(within(crumbs).getByRole('button', { name: 'Dự án' }))
    await waitFor(() => expect(architecture).toHaveBeenLastCalledWith('p1', undefined))
    expect(onParentChange).toHaveBeenLastCalledWith(undefined)
    expect(within(crumbs).getAllByRole('button')).toHaveLength(1)
  })

  it('opens the file node for a file block instead of drilling', async () => {
    const { architecture, onOpenNode } = setup()
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))
    fireEvent.click(nodeByText('a.dart'))
    expect(onOpenNode).toHaveBeenCalledWith('lib/a.dart#file')
    expect(architecture).toHaveBeenCalledTimes(1)
  })

  it('drills into a "Khác" group block', async () => {
    const { architecture } = setup()
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))
    fireEvent.click(nodeByText('Khác (9 mục)'))
    await waitFor(() => expect(architecture).toHaveBeenLastCalledWith('p1', 'more:'))
  })

  it('opens the evidence popover for a relation and opens a node from it', async () => {
    const { archEvidence, onOpenNode } = setup()
    const rel = await screen.findByRole('list', { name: 'Quan hệ giữa các khối' })
    await userEvent.click(within(rel).getByRole('button', { name: /test.*lib/ }))
    expect(archEvidence).toHaveBeenCalledWith('p1', 'dir:test', 'dir:lib', 50)
    const dialog = await screen.findByRole('dialog', { name: 'Bằng chứng' })
    expect(within(dialog).getByRole('button', { name: /lib\/a\.dart:12/ })).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: /lib\/a\.dart:30/ }))
    expect(onOpenNode).toHaveBeenCalledWith('lib/a.dart::A.run#method')
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('shows a hint when there are no blocks', async () => {
    setup({ architecture: vi.fn(async () => ({ parent: null, blocks: [], links: [] })) })
    expect(await screen.findByText('Chưa có dữ liệu, hãy lập chỉ mục')).toBeInTheDocument()
  })

  it('shows engine errors instead of a blank screen', async () => {
    setup({ architecture: vi.fn(async () => { throw Object.assign(new Error('Không có khối dir:x'), { code: 'unknown_block' }) }) })
    expect(await screen.findByRole('alert')).toHaveTextContent('Không có khối dir:x')
  })

  it('shows evidence errors inside the popover', async () => {
    setup({ archEvidence: vi.fn(async () => { throw Object.assign(new Error('Không có khối'), { code: 'unknown_block' }) }) })
    const rel = await screen.findByRole('list', { name: 'Quan hệ giữa các khối' })
    await userEvent.click(within(rel).getAllByRole('button')[0])
    expect(await within(await screen.findByRole('dialog')).findByRole('alert')).toHaveTextContent('Không có khối')
  })

  it('đổi ngôn ngữ áp dụng ngay cho breadcrumb và phụ đề số tệp, không gọi lại engine', async () => {
    const { architecture } = setup()
    expect(await screen.findByText('8 tệp')).toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Đường dẫn khối' })).toHaveTextContent('Dự án')
    act(() => setLocale('en'))
    expect(await screen.findByText('8 files')).toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Block path' })).toHaveTextContent('Project')
    expect(architecture).toHaveBeenCalledTimes(1)
    act(() => setLocale('vi'))
    expect(await screen.findByText('8 tệp')).toBeInTheDocument()
  })

  it('breadcrumb đã drill giữ tên thư mục khi đổi ngôn ngữ', async () => {
    setup()
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))
    fireEvent.click(nodeByText('lib'))
    const crumbs = await screen.findByRole('navigation', { name: 'Đường dẫn khối' })
    await waitFor(() => expect(within(crumbs).getAllByRole('button')).toHaveLength(2))
    act(() => setLocale('en'))
    expect(screen.getByRole('navigation', { name: 'Block path' })).toHaveTextContent('Project › lib')
  })

  it('thanh lọc theo tầng tô sáng khối thuộc tầng và làm mờ các khối còn lại', async () => {
    const pattern = {
      primary_id: 'layered_ntier',
      primary_name: 'Layered (N-Tier)',
      confidence: 'high' as const,
      score: 0.88,
      summary: 'Phân tầng rõ ràng.',
      secondary_tags: [],
      frameworks: ['Flutter'],
      layers: [
        { id: 'layer:application', label: 'Ứng dụng & Dịch vụ', role: 'application', files: 8, symbols: 24, sample_paths: ['lib/a.dart'], block_ids: ['dir:lib', 'file:lib/a.dart'] },
        { id: 'layer:tests', label: 'Kiểm thử', role: 'tests', files: 1, symbols: 4, sample_paths: ['test/a_test.dart'], block_ids: ['dir:test'] }
      ],
      layer_flows: [],
      violations_count: 0,
      evidence: []
    }
    setup({ archPattern: vi.fn(async () => pattern) })
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))
    const select = await screen.findByRole('combobox', { name: 'Lọc theo tầng mô hình' })
    await userEvent.selectOptions(select, 'layer:application')

    expect(nodeByText('lib').closest('.react-flow__node')).toHaveClass('arch-block-match')
    expect(nodeByText('test').closest('.react-flow__node')).toHaveClass('arch-block-dimmed')
    expect(nodeByText('test').closest('.react-flow__node')).toHaveStyle({ opacity: '0.3' })

    // Chọn "Tất cả" để bỏ lọc.
    await userEvent.selectOptions(select, '')
    expect(nodeByText('test').closest('.react-flow__node')).not.toHaveClass('arch-block-dimmed')
  })

  it('thanh điều khiển nằm trên khung vẽ, không chung lớp với sơ đồ và danh sách quan hệ', async () => {
    setup()
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))
    const top = document.querySelector('.arch-top') as HTMLElement
    const stage = document.querySelector('.arch-stage') as HTMLElement
    expect(top).toContainElement(screen.getByRole('navigation', { name: 'Đường dẫn khối' }))
    expect(top).toContainElement(screen.getByRole('button', { name: 'So với commit/nhánh gốc' }))
    expect(top).toContainElement(screen.getByRole('region', { name: 'Nhãn khối AI' }))
    expect(stage).toContainElement(screen.getByRole('list', { name: 'Quan hệ giữa các khối' }))
    expect(stage).toContainElement(document.querySelector<HTMLElement>('.react-flow'))
    expect(stage).toContainElement(screen.getByText('Mũi tên = quan hệ có thật trong code'))
  })

  it('việc ít dùng nằm trong "Thêm" và chú giải trong "?"; bấm ra ngoài hoặc Escape thì đóng', async () => {
    setup()
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))
    const more = screen.getByText('Thêm').closest('details') as HTMLDetailsElement
    const help = screen.getByText('?').closest('details') as HTMLDetailsElement
    expect(more.open).toBe(false)
    expect(more).toContainElement(screen.getByRole('button', { name: 'So với commit/nhánh gốc' }))
    expect(help).toContainElement(screen.getByText('Số trên mũi tên = số bằng chứng'))

    await userEvent.click(screen.getByText('Thêm'))
    expect(more.open).toBe(true)
    await userEvent.keyboard('{Escape}')
    expect(more.open).toBe(false)

    await userEvent.click(screen.getByText('?'))
    expect(help.open).toBe(true)
    await userEvent.click(screen.getByRole('navigation', { name: 'Đường dẫn khối' }))
    expect(help.open).toBe(false)
  })

  it('W2.5: bật chế độ So với commit/nhánh gốc gọi arch.delta và tô khối mới/xoá + cảnh báo vòng mới', async () => {
    const deltaFn = vi.fn(async () => ({
      base_commit: '1111111111111111111111111111111111111111',
      head_commit: '2222222222222222222222222222222222222222',
      base_source: 'snapshot' as const,
      head_source: 'current' as const,
      added_blocks: [block('dir:lib', 'lib', 'package', 8)],
      removed_blocks: [block('dir:legacy', 'legacy', 'directory', 2)],
      changed_blocks: [],
      added_links: [{ from: 'dir:test', to: 'dir:lib', count: 3, types: { CALLS: 3 }, is_reverse: true, creates_cycle: true }],
      removed_links: [],
      changed_links: [],
      new_reverse_links: [{ from: 'dir:test', to: 'dir:lib', count: 3, types: { CALLS: 3 }, is_reverse: true, creates_cycle: true }],
      new_cycle_link: true,
      summary: { added_blocks: 1, removed_blocks: 1, changed_blocks: 0, added_links: 1, removed_links: 0, changed_links: 0, new_reverse_links: 1, new_cycle_links: 1 }
    }))
    installNexgraph({
      graph: { architecture: vi.fn(async () => ROOT), archEvidence: vi.fn(async () => []) },
      arch: { delta: deltaFn }
    })
    render(<div style={{ width: 900, height: 600 }}><ArchitectureCanvas projectId="p1" onOpenNode={vi.fn()} /></div>)
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))

    await userEvent.click(screen.getByRole('button', { name: 'So với commit/nhánh gốc' }))
    expect(deltaFn).toHaveBeenCalledWith('p1', undefined)
    const bar = await screen.findByRole('region', { name: 'Khác biệt kiến trúc' })
    expect(bar).toHaveTextContent('+1 khối · +1 cạnh')
    expect(bar).toHaveTextContent('-1 khối · -0 cạnh')
    expect(bar).toHaveTextContent('Phát sinh vòng phụ thuộc mới')
    expect(bar).toHaveTextContent('1 cạnh ngược chiều mới')
    expect(nodeByText('lib').closest('.react-flow__node')).toHaveClass('arch-delta-added')
    expect(nodeByText('legacy').closest('.react-flow__node')).toHaveClass('arch-delta-removed')

    await userEvent.click(screen.getByRole('button', { name: 'Đóng so sánh' }))
    expect(screen.queryByRole('region', { name: 'Khác biệt kiến trúc' })).not.toBeInTheDocument()
  })
})
