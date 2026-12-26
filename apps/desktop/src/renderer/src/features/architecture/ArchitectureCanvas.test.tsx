// @vitest-environment jsdom

import type { NexGraphApi } from '@nexgraph/contracts/api'
import type { ArchEvidence, ArchView } from '@nexgraph/contracts/graph-types'
import type { CouplingReport, HyperedgeLayerData } from '@nexgraph/contracts/m3-analysis'
import type { ArchRulesCheckResult } from '@nexgraph/contracts/m4-review'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../shared/lib/locale'
import { installNexgraph } from '../../test-utils'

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

import { ArchitectureCanvas, computeArchEdgeSetHash } from './ArchitectureCanvas'
import { buildCapabilityProjection, canonicalBlockId } from './CapabilityLens'
import { computeLocalCouplingReport, layoutScatterLabels } from './CouplingDsmMatrix'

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

  it('ẩn attribution của React Flow bằng proOptions.hideAttribution', async () => {
    setup()
    await screen.findByText('lib', { selector: '.react-flow__node b' })
    expect(document.querySelector('.react-flow__attribution')).toBeNull()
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

  it('B01/B03: giữ nguyên instance ReactFlow khi mở rộng/đổi góc nhìn, 1 ID canonical cho dịch vụ dùng chung, giữ ungrouped và báo rõ khi thiếu ở góc nhìn mới', async () => {
    const user = userEvent.setup()
    const multiView: ArchView = {
      parent: null,
      blocks: [
        block('dir:auth', 'auth', 'directory', 3),
        block('dir:payment', 'payment', 'directory', 3),
        block('dir:shared', 'shared', 'directory', 2),
        block('dir:misc', 'misc', 'directory', 1),
        block('more:', 'Khác (2 mục)', 'group', 2)
      ],
      links: [
        { from: 'dir:auth', to: 'dir:shared', count: 2, types: { CALLS: 2 } },
        { from: 'dir:payment', to: 'dir:shared', count: 1, types: { IMPORTS: 1 } }
      ]
    }
    const proj = buildCapabilityProjection(multiView.blocks, multiView.links)
    expect(proj.sharedServices.find((s) => s.nodeId === 'dir:shared')?.groups).toEqual(['cap:auth', 'cap:payment'])
    expect(proj.ungroupedBlockIds).toEqual(['dir:misc', 'more:'])
    expect(canonicalBlockId('cap:auth::dir:shared')).toBe('dir:shared')
    const hashBefore = computeArchEdgeSetHash(multiView.links)

    installNexgraph({
      graph: {
        architecture: vi.fn(async (_p: string, parent?: string) => (parent ? CHILD(parent) : multiView)),
        archEvidence: vi.fn(async () => [])
      }
    })
    render(<div style={{ width: 900, height: 600 }}><ArchitectureCanvas projectId="p1" onOpenNode={vi.fn()} /></div>)
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(5))

    const rfEl = document.querySelector('.react-flow')
    expect(rfEl).not.toBeNull()

    // Chọn khối overflow `more:` bằng Shift+Click để không drill ngay
    const moreNode = nodeByText('Khác (2 mục)')
    fireEvent.click(moreNode, { shiftKey: true })

    // Đổi sang góc nhìn Năng lực: ReactFlow KHÔNG remount, dịch vụ dùng chung `shared` chỉ có 1 nút canonical, `Chưa phân nhóm` hiện trong dropdown
    const lensSelect = screen.getByRole('combobox', { name: 'Chuyển góc nhìn kiến trúc' })
    await user.selectOptions(lensSelect, 'capability')
    expect(document.querySelector('.react-flow')).toBe(rfEl)
    expect(screen.getAllByText('shared', { selector: '.react-flow__node b' })).toHaveLength(1)
    expect(screen.getByText(/2 nhóm/)).toBeInTheDocument()
    const capSelect = screen.getByRole('combobox', { name: 'Lăng kính năng lực' })
    expect(within(capSelect).getByRole('option', { name: /Chưa phân nhóm/ })).toBeInTheDocument()

    // Đổi sang góc nhìn Swimlane: ReactFlow vẫn giữ nguyên instance
    await user.selectOptions(lensSelect, 'swimlane')
    expect(document.querySelector('.react-flow')).toBe(rfEl)

    // Đổi sang góc nhìn C4 (không có khối `more:`): hiện lý do rõ ràng + nút Quay lại vị trí trước, không tự đoán nhãn gần nhất
    await user.selectOptions(lensSelect, 'c4')
    expect(document.querySelector('.react-flow')).toBe(rfEl)
    const notice = await screen.findByRole('status')
    expect(notice).toHaveTextContent(/Không tìm thấy đối tượng/)
    await user.click(within(notice).getByRole('button', { name: 'Quay lại vị trí trước' }))

    expect((lensSelect as HTMLSelectElement).value).toBe('swimlane')
    expect(computeArchEdgeSetHash(multiView.links)).toBe(hashBefore)
  })

  it('StrictMode: chuyển cap:ungrouped và c4 với node đang chọn không lỗi Maximum update depth, handleCameraBack khôi phục selectedBlockId', async () => {
    const user = userEvent.setup()
    const multiView: ArchView = {
      parent: null,
      blocks: [
        block('dir:auth', 'auth', 'directory', 3),
        block('dir:misc', 'misc', 'directory', 1),
        block('more:', 'Khác (2 mục)', 'group', 2)
      ],
      links: [{ from: 'dir:auth', to: 'dir:misc', count: 1, types: { CALLS: 1 } }]
    }
    installNexgraph({
      graph: {
        architecture: vi.fn(async (_p: string, parent?: string) => (parent ? CHILD(parent) : multiView)),
        archEvidence: vi.fn(async () => [])
      }
    })
    render(
      <StrictMode>
        <div style={{ width: 900, height: 600 }}>
          <ArchitectureCanvas projectId="p1" onOpenNode={vi.fn()} />
        </div>
      </StrictMode>
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(3))

    fireEvent.click(nodeByText('Khác (2 mục)'), { shiftKey: true })
    await waitFor(() => expect(nodeByText('Khác (2 mục)').closest('.react-flow__node')).toHaveClass('selected'))

    const capSelect = screen.getByRole('combobox', { name: 'Lăng kính năng lực' })
    await user.selectOptions(capSelect, 'cap:ungrouped')

    const lensSelect = screen.getByRole('combobox', { name: 'Chuyển góc nhìn kiến trúc' })
    await user.selectOptions(lensSelect, 'c4')
    const notice = await screen.findByRole('status')
    expect(notice).toHaveTextContent(/Không tìm thấy đối tượng/)

    await user.click(within(notice).getByRole('button', { name: 'Quay lại vị trí trước' }))
    expect((lensSelect as HTMLSelectElement).value).toBe('folder')
    expect(nodeByText('Khác (2 mục)').closest('.react-flow__node')).toHaveClass('selected')
  })

  it('kịch bản UI thật: chọn dir:src/common/logger -> cap:ungrouped -> c4 -> Quay lại -> khoan dir:src/apps với onParentChange inline không gây Maximum update depth exceeded', async () => {
    const user = userEvent.setup()
    const realReproView: ArchView = {
      parent: null,
      blocks: [
        block('dir:src/common/logger', 'logger', 'directory', 3),
        block('dir:src/apps', 'apps', 'directory', 5),
        block('more:', 'Khác (2 mục)', 'group', 2)
      ],
      links: [{ from: 'dir:src/apps', to: 'dir:src/common/logger', count: 2, types: { CALLS: 2 } }]
    }
    const appsChildren: ArchView = {
      parent: { id: 'dir:src/apps', label: 'apps' },
      blocks: [block('file:src/apps/main.ts', 'main.ts', 'file', 1)],
      links: []
    }
    const architecture = vi.fn(async (_p: string, parent?: string) => (
      parent === 'dir:src/apps' ? appsChildren : parent ? CHILD(parent) : realReproView
    ))
    installNexgraph({
      graph: { architecture, archEvidence: vi.fn(async () => []) }
    })

    const onParentSpy = vi.fn()
    render(
      <StrictMode>
        <div style={{ width: 900, height: 600 }}>
          <ArchitectureCanvas
            projectId="p1"
            onOpenNode={vi.fn()}
            onParentChange={(p) => onParentSpy(p)}
          />
        </div>
      </StrictMode>
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(3))

    // 1. Chọn 1 node (logger) ở góc nhìn folder
    fireEvent.click(nodeByText('logger'), { shiftKey: true })
    await waitFor(() => expect(nodeByText('logger').closest('.react-flow__node')).toHaveClass('selected'))

    // 2. Chọn cap:ungrouped -> chuyển sang c4 -> bấm Quay lại
    await user.selectOptions(screen.getByRole('combobox', { name: 'Lăng kính năng lực' }), 'cap:ungrouped')
    const lensSelect = screen.getByRole('combobox', { name: 'Chuyển góc nhìn kiến trúc' })
    await user.selectOptions(lensSelect, 'c4')
    await user.click(await screen.findByRole('button', { name: 'Quay lại' }))
    expect((lensSelect as HTMLSelectElement).value).toBe('folder')
    await waitFor(() => expect(nodeByText('logger').closest('.react-flow__node')).toHaveClass('selected'))

    // 3. Bấm khoan vào dir:src/apps -> không lặp StoreUpdater / Maximum update depth exceeded
    fireEvent.click(nodeByText('apps'))
    await waitFor(() => expect(architecture).toHaveBeenLastCalledWith('p1', 'dir:src/apps'))
    expect(await screen.findByText('main.ts', { selector: '.react-flow__node b' })).toBeInTheDocument()
    expect(onParentSpy).toHaveBeenLastCalledWith('dir:src/apps')
  })

  it('sau Quay lại với top.selection === null hoặc click lại cùng node đang chọn vẫn chọn được node khác bình thường', async () => {
    const user = userEvent.setup()
    const multiView: ArchView = {
      parent: null,
      blocks: [
        block('dir:src/common/logger', 'logger', 'directory', 3),
        block('dir:src/apps', 'apps', 'directory', 5)
      ],
      links: [{ from: 'dir:src/apps', to: 'dir:src/common/logger', count: 1, types: { CALLS: 1 } }]
    }
    installNexgraph({
      graph: { architecture: vi.fn(async () => multiView), archEvidence: vi.fn(async () => []) }
    })
    render(
      <StrictMode>
        <div style={{ width: 900, height: 600 }}>
          <ArchitectureCanvas projectId="p1" onOpenNode={vi.fn()} />
        </div>
      </StrictMode>
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(2))

    // Chưa chọn node nào (selection === null) -> đổi sang c4 -> Quay lại -> chọn node logger bình thường
    const lensSelect = screen.getByRole('combobox', { name: 'Chuyển góc nhìn kiến trúc' })
    await user.selectOptions(lensSelect, 'c4')
    await user.click(await screen.findByRole('button', { name: 'Quay lại' }))
    fireEvent.click(nodeByText('logger'), { shiftKey: true })
    await waitFor(() => expect(nodeByText('logger').closest('.react-flow__node')).toHaveClass('selected'))

    // Click lại chính node logger đang chọn -> sau đó chọn sang node apps vẫn cập nhật selection bình thường
    fireEvent.click(nodeByText('logger'), { shiftKey: true })
    fireEvent.click(nodeByText('apps'), { shiftKey: true })
    await waitFor(() => expect(nodeByText('apps').closest('.react-flow__node')).toHaveClass('selected'))
  })

  it('B06: bật Thứ tự đọc theo phụ thuộc, đổi Thực thi <-> Xây dựng và mở mã bước hiện tại', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const topoView: ArchView = {
      parent: null,
      blocks: [
        block('file:a.ts', 'a.ts', 'file', 1),
        block('file:b.ts', 'b.ts', 'file', 1),
        block('file:c.ts', 'c.ts', 'file', 1),
        block('file:d.ts', 'd.ts', 'file', 1),
        block('file:e.ts', 'e.ts', 'file', 1)
      ],
      links: [
        { from: 'file:a.ts', to: 'file:b.ts', count: 1, types: { IMPORTS: 1 } },
        { from: 'file:b.ts', to: 'file:c.ts', count: 1, types: { IMPORTS: 1 } },
        { from: 'file:a.ts', to: 'file:d.ts', count: 1, types: { IMPORTS: 1 } },
        { from: 'file:d.ts', to: 'file:c.ts', count: 1, types: { IMPORTS: 1 } }
      ]
    }
    installNexgraph({
      graph: { architecture: vi.fn(async () => topoView), archEvidence: vi.fn(async () => []) }
    })

    render(
      <div style={{ width: 900, height: 600 }}>
        <ArchitectureCanvas projectId="p1" onOpenNode={vi.fn()} onOpenCode={onOpenCode} />
      </div>
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(5))

    await user.click(screen.getByRole('button', { name: 'Thứ tự đọc' }))
    const bar = await screen.findByRole('region', { name: 'Thứ tự đọc theo phụ thuộc' })
    expect(bar).toHaveTextContent('Bước 1/5: a.ts · Lớp 0')

    // Bước tiếp tới b.ts (Lớp 1) và mở mã bước hiện tại
    await user.click(within(bar).getByRole('button', { name: 'Bước tiếp' }))
    expect(bar).toHaveTextContent('Bước 2/5: b.ts · Lớp 1')
    await user.click(within(bar).getByRole('button', { name: 'Mở mã bước hiện tại' }))
    expect(onOpenCode).toHaveBeenCalledWith('b.ts', 1)

    // Đổi sang Xây dựng (Nền -> Trên): đặt c.ts (Lớp 2) trước b.ts/d.ts rồi tới a.ts
    await user.click(within(bar).getByRole('button', { name: 'Xây dựng (Nền → Trên)' }))
    expect(bar).toHaveTextContent(/Bước 1\/5: (c\.ts|e\.ts)/)
    await user.click(within(bar).getByRole('button', { name: 'Mở mã bước hiện tại' }))
    expect(onOpenCode).toHaveBeenLastCalledWith(expect.stringMatching(/^(c|e)\.ts$/), 1)
  })

  it('G014 B06: bật Ẩn cạnh import type (mô phỏng) gọi topoOrder với excludeTypeOnly: true và hiện thứ tự C -> B -> D -> A', async () => {
    const user = userEvent.setup()
    const topoOrder = vi.fn(async (_pid: string, _order: string, _limit?: number, opts?: { excludeTypeOnly?: boolean }) => ({
      order: 'execution' as const,
      items: opts?.excludeTypeOnly
        ? [
            { id: 'file:C.ts', label: 'C', kind: 'file', file: 'C.ts', depth: 0, in_cycle: false },
            { id: 'file:B.ts', label: 'B', kind: 'file', file: 'B.ts', depth: 1, in_cycle: false },
            { id: 'file:D.ts', label: 'D', kind: 'file', file: 'D.ts', depth: 1, in_cycle: false },
            { id: 'file:A.ts', label: 'A', kind: 'file', file: 'A.ts', depth: 2, in_cycle: false }
          ]
        : [
            { id: 'file:A.ts', label: 'A', kind: 'file', file: 'A.ts', depth: 0, in_cycle: true, scc_id: 0 },
            { id: 'file:B.ts', label: 'B', kind: 'file', file: 'B.ts', depth: 0, in_cycle: true, scc_id: 0 },
            { id: 'file:C.ts', label: 'C', kind: 'file', file: 'C.ts', depth: 0, in_cycle: true, scc_id: 0 },
            { id: 'file:D.ts', label: 'D', kind: 'file', file: 'D.ts', depth: 0, in_cycle: true, scc_id: 0 }
          ],
      total: 4,
      truncated: false,
      scc_count: opts?.excludeTypeOnly ? 0 : 1
    }))

    installNexgraph({
      graph: {
        architecture: vi.fn(async () => ROOT),
        archEvidence: vi.fn(async () => []),
        topoOrder
      }
    })

    render(
      <div style={{ width: 900, height: 600 }}>
        <ArchitectureCanvas
          projectId="p1"
          onOpenNode={vi.fn()}
          topoExcludeEdges={[['A.ts', 'D.ts']]}
        />
      </div>
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))

    await user.click(screen.getByRole('button', { name: 'Thứ tự đọc' }))
    const bar = await screen.findByRole('region', { name: 'Thứ tự đọc theo phụ thuộc' })
    await waitFor(() =>
      expect(topoOrder).toHaveBeenCalledWith('p1', 'execution', 200, {
        scope: 'file',
        direction: 'execution',
        excludeEdges: [['A.ts', 'D.ts']]
      })
    )
    expect(within(bar).getByText('Trong vòng phụ thuộc')).toBeInTheDocument()

    const toggle = within(bar).getByRole('checkbox', { name: /Ẩn cạnh import type \(mô phỏng\)/ })
    await user.click(toggle)
    await waitFor(() =>
      expect(topoOrder).toHaveBeenLastCalledWith('p1', 'execution', 200, {
        scope: 'file',
        direction: 'execution',
        excludeTypeOnly: true,
        excludeEdges: [['A.ts', 'D.ts']]
      })
    )
    expect(within(bar).getByLabelText('Danh sách thứ tự đọc')).toHaveTextContent('C → B → D → A')
    expect(within(bar).queryByText('Trong vòng phụ thuộc')).not.toBeInTheDocument()
  })

  it('khi topoOrder báo lỗi, chỉ hiện role="alert" và không rơi xuống fallback deriveCanvasTopoOrder', async () => {
    const user = userEvent.setup()
    installNexgraph({
      graph: {
        architecture: vi.fn(async () => ROOT),
        archEvidence: vi.fn(async () => []),
        topoOrder: vi.fn(async () => { throw new Error('Lỗi tính topo từ engine') })
      }
    })
    render(
      <div style={{ width: 900, height: 600 }}>
        <ArchitectureCanvas projectId="p1" onOpenNode={vi.fn()} />
      </div>
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))

    await user.click(screen.getByRole('button', { name: 'Thứ tự đọc' }))
    const bar = await screen.findByRole('region', { name: 'Thứ tự đọc theo phụ thuộc' })
    expect(await within(bar).findByRole('alert')).toHaveTextContent('Lỗi tính topo từ engine')
    expect(within(bar).queryByLabelText('Danh sách thứ tự đọc')).toBeNull()
    expect(within(bar).queryByText(/Bước 1\//)).toBeNull()
    expect(within(bar).queryByText('Chưa có bước để đọc.')).toBeNull()
  })

  it('G022 B08: Ma trận DSM đúng hướng hàng → cột, Z cô lập hiện Không xác định (không 0), đánh dấu vi phạm SDP và mở bằng chứng', async () => {
    const user = userEvent.setup()
    const dsmView: ArchView = {
      parent: null,
      blocks: [
        block('dir:P', 'P', 'directory', 1),
        block('dir:Q', 'Q', 'directory', 1),
        block('dir:R', 'R', 'directory', 1),
        block('dir:T', 'T', 'directory', 1),
        block('dir:Z', 'Z', 'directory', 1)
      ],
      links: [
        { from: 'dir:P', to: 'dir:Q', count: 1, types: { CALLS: 1 } },
        { from: 'dir:Q', to: 'dir:R', count: 2, types: { IMPORTS: 2 } },
        { from: 'dir:Q', to: 'dir:T', count: 1, types: { CALLS: 1 } }
      ]
    }
    const local = computeLocalCouplingReport(dsmView.blocks, dsmView.links, 'module')
    const qMetric = local.modules.find((m) => m.id === 'dir:Q')
    const zMetric = local.modules.find((m) => m.id === 'dir:Z')
    expect(qMetric?.ca).toBe(1)
    expect(qMetric?.ce).toBe(2)
    expect(qMetric?.instability).toBeCloseTo(2 / 3, 6)
    expect(zMetric?.instability).toBeNull()

    // Bổ sung báo cáo có 1 cặp vi phạm SDP rõ ràng (R ổn định hơn Q hoặc P→Q khi I(P)=1, I(Q)=2/3)
    // Ở đồ thị P→Q (I(P)=1, I(Q)=2/3) hợp lệ; thêm trường hợp kiểm vi phạm SDP qua couplingReport
    const reportWithViolation: CouplingReport = {
      scope: 'module',
      delta_convention: 'from_minus_to',
      modules: [
        { id: 'dir:P', label: 'P', ca: 0, ce: 1, instability: 1 },
        { id: 'dir:Q', label: 'Q', ca: 1, ce: 2, instability: 2 / 3 },
        { id: 'dir:R', label: 'R', ca: 2, ce: 0, instability: 0 },
        { id: 'dir:T', label: 'T', ca: 1, ce: 1, instability: 0.5 },
        { id: 'dir:Z', label: 'Z', ca: 0, ce: 0, instability: null }
      ],
      cells: [
        { from: 'dir:P', to: 'dir:Q', edge_count: 1, types: { CALLS: 1 }, instability_delta: 1 / 3, sdp_violation: false },
        { from: 'dir:Q', to: 'dir:R', edge_count: 2, types: { IMPORTS: 2 }, instability_delta: 2 / 3, sdp_violation: false },
        { from: 'dir:Q', to: 'dir:T', edge_count: 1, types: { CALLS: 1 }, instability_delta: 1 / 6, sdp_violation: false },
        { from: 'dir:R', to: 'dir:T', edge_count: 1, types: { CALLS: 1 }, instability_delta: -0.5, sdp_violation: true }
      ],
      sdp_violations: [
        { from: 'dir:R', to: 'dir:T', edge_count: 1, types: { CALLS: 1 }, instability_delta: -0.5, sdp_violation: true }
      ]
    }

    const archEvidence = vi.fn(async () => [ev(12)])
    installNexgraph({
      graph: { architecture: vi.fn(async () => dsmView), archEvidence }
    })

    render(
      <div style={{ width: 1000, height: 640 }}>
        <ArchitectureCanvas projectId="p1" onOpenNode={vi.fn()} couplingReport={reportWithViolation} />
      </div>
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(5))

    await user.click(screen.getByRole('button', { name: 'Ma trận DSM' }))
    const dsmRegion = await screen.findByRole('region', { name: 'Ma trận phụ thuộc DSM & độ ổn định (B08)' })

    // Kiểm Z cô lập hiển thị Chưa rõ (aria-label Không xác định), tuyệt đối không hiển thị 0
    const zInstCell = within(dsmRegion).getByTestId('instability-dir:Z')
    expect(zInstCell).toHaveTextContent('Chưa rõ')
    expect(zInstCell).toHaveAttribute('aria-label', 'Không xác định')
    expect(within(dsmRegion).getByTestId('ca-dir:Q')).toHaveTextContent('1')
    expect(within(dsmRegion).getByTestId('ce-dir:Q')).toHaveTextContent('2')

    // Ô Q → R có cạnh, còn ô ngược R → Q giữ trống ('—')
    const qrCell = within(dsmRegion).getByRole('button', { name: 'Q → R (2)' })
    expect(qrCell).toHaveAttribute('data-sdp-violation', 'false')
    expect(within(dsmRegion).getByLabelText('R → Q: 0')).toHaveTextContent('—')

    // Ô R → T đánh dấu vi phạm SDP không chỉ dựa vào màu
    const rtCell = within(dsmRegion).getByRole('button', { name: /R → T \(1\) · Vi phạm SDP/ })
    expect(rtCell).toHaveAttribute('data-sdp-violation', 'true')
    expect(rtCell).toHaveTextContent('⚠SDP')

    // Bấm ô Q → R mở đúng EvidencePopover với archEvidence('p1', 'dir:Q', 'dir:R', 50)
    await user.click(qrCell)
    expect(archEvidence).toHaveBeenCalledWith('p1', 'dir:Q', 'dir:R', 50)
    expect(await screen.findByRole('dialog', { name: 'Bằng chứng' })).toBeInTheDocument()

    // Đóng popover và kiểm chế độ Biểu đồ phân tán tách riêng Z (I = Không xác định)
    await user.keyboard('{Escape}')
    await user.click(within(dsmRegion).getByRole('button', { name: 'Biểu đồ phân tán' }))
    const undefAside = within(dsmRegion).getByRole('complementary', { name: 'Module chưa xác định độ bất ổn' })
    expect(undefAside).toHaveTextContent('Z · Không xác định (Ca=0, Ce=0)')
  })

  it('G022 B11: lớp vùng bao siêu cạnh giữ nguyên vai_tro, nguon, nhóm chung và không tự nhân thành cạnh gọi đôi', async () => {
    const user = userEvent.setup()
    const baseView: ArchView = {
      parent: null,
      blocks: [
        block('dir:P', 'P', 'directory', 1),
        block('dir:Q', 'Q', 'directory', 1),
        block('dir:R', 'R', 'directory', 1),
        block('dir:T', 'T', 'directory', 1)
      ],
      links: [{ from: 'dir:P', to: 'dir:Q', count: 1, types: { CALLS: 1 } }]
    }
    const hashBefore = computeArchEdgeSetHash(baseView.links)
    const hyperedgeData: HyperedgeLayerData = {
      projection: 'module',
      total_before_filter: 2,
      total_after_filter: 2,
      hyperedges: [
        {
          id: 'he:1',
          label: 'Chuỗi xử lý đơn',
          relation: 'PARTICIPATES_IN',
          nodes: ['dir:P', 'dir:Q', 'dir:R'],
          confidence: 'EXTRACTED',
          confidence_score: 0.95,
          origin: 'extracted',
          nguon: 'extracted',
          inferred: false,
          shared_with_hyperedges: ['he:2'],
          members: [
            { node_id: 'dir:P', label: 'P', vai_tro: 'nhận đầu vào' },
            { node_id: 'dir:Q', label: 'Q', vai_tro: 'điều phối' },
            { node_id: 'dir:R', label: 'R', vai_tro: 'lưu trữ' }
          ]
        },
        {
          id: 'he:2',
          label: 'Nhánh cảnh báo',
          relation: 'NOTIFY_GROUP',
          nodes: ['dir:Q', 'dir:T'],
          confidence: 'INFERRED',
          confidence_score: 0.72,
          origin: 'inferred',
          nguon: 'inferred',
          inferred: true,
          shared_with_hyperedges: ['he:1'],
          members: [
            { node_id: 'dir:Q', label: 'Q', vai_tro: 'phát sự kiện' },
            { node_id: 'dir:T', label: 'T', vai_tro: null }
          ]
        }
      ],
      hulls: [
        { hyperedge_id: 'he:1', label: 'Chuỗi xử lý đơn', node_ids: ['dir:P', 'dir:Q', 'dir:R'], render_mode: 'hull' },
        { hyperedge_id: 'he:2', label: 'Nhánh cảnh báo', node_ids: ['dir:Q', 'dir:T'], render_mode: 'table' }
      ]
    }

    installNexgraph({
      graph: { architecture: vi.fn(async () => baseView), archEvidence: vi.fn(async () => []) }
    })

    render(
      <div style={{ width: 960, height: 600 }}>
        <ArchitectureCanvas projectId="p1" onOpenNode={vi.fn()} hyperedgeData={hyperedgeData} />
      </div>
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))
    const relList = screen.getByRole('list', { name: 'Quan hệ giữa các khối' })
    expect(within(relList).getAllByRole('button')).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: 'Siêu cạnh (2)' }))
    const heRegion = await screen.findByRole('region', { name: 'Lớp siêu cạnh' })
    expect(heRegion).toHaveTextContent('Chuỗi xử lý đơn')
    expect(heRegion).toHaveTextContent('Vai trò: điều phối · extracted')
    expect(heRegion).toHaveTextContent('Nhánh cảnh báo')
    expect(heRegion).toHaveTextContent('Chưa gán vai trò · inferred')
    expect(heRegion).toHaveTextContent('Bảng nhóm nhỏ (<3 nút)')

    // Mở lớp siêu cạnh tự đóng ngăn Quan hệ để không mở đồng thời 2 aside bóp canvas
    expect(screen.queryByRole('list', { name: 'Quan hệ giữa các khối' })).toBeNull()

    // Bật lại Quan hệ sẽ đóng lớp siêu cạnh và không biến siêu cạnh 3 nút thành cạnh gọi đôi
    await user.click(screen.getByRole('button', { name: 'Quan hệ · 1' }))
    expect(screen.queryByRole('region', { name: 'Lớp siêu cạnh' })).toBeNull()
    expect(within(screen.getByRole('list', { name: 'Quan hệ giữa các khối' })).getAllByRole('button')).toHaveLength(1)
    expect(computeArchEdgeSetHash(baseView.links)).toBe(hashBefore)
  })

  it('G022 B11/B08: hyperedges lỗi thật hiện role="alert" và layoutScatterLabels tránh chồng nhãn ở Ca+Ce thấp', async () => {
    const user = userEvent.setup()
    const clustered = [
      { id: 'm1', label: 'auth', ca: 1, ce: 1, instability: 0.5 },
      { id: 'm2', label: 'access', ca: 1, ce: 1, instability: 0.5 },
      { id: 'm3', label: 'apps', ca: 1, ce: 1, instability: 0.5 }
    ]
    const placed = layoutScatterLabels(clustered, 2)
    const visibleLabels = placed.filter((p) => p.showLabel)
    expect(visibleLabels.length).toBe(3)
    const yValues = new Set(visibleLabels.map((p) => p.ly))
    expect(yValues.size).toBeGreaterThan(1)

    installNexgraph({
      graph: {
        architecture: vi.fn(async () => ROOT),
        archEvidence: vi.fn(async () => []),
        hyperedges: vi.fn(async () => {
          throw new Error('hyperedges architecture error')
        })
      }
    })
    render(
      <div style={{ width: 960, height: 600 }}>
        <ArchitectureCanvas projectId="p1" onOpenNode={vi.fn()} />
      </div>
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))
    await user.click(screen.getByRole('button', { name: 'Siêu cạnh' }))
    const heRegion = await screen.findByRole('region', { name: 'Lớp siêu cạnh' })
    expect(await within(heRegion).findByRole('alert')).toHaveTextContent('hyperedges architecture error')
    expect(within(heRegion).queryByText(/Chưa có siêu cạnh nào/)).toBeNull()
  })

  it('G035 B09/B10: tab Luật kiến trúc phân nhóm 3 cấp (Tệp/Thư mục/Khối), đối chiếu baseline 4 nhóm và cảnh báo khi stale', async () => {
    const user = userEvent.setup()
    const hashA = 'a'.repeat(64)
    const scopeDigestA = 'b'.repeat(64)
    const validResult: ArchRulesCheckResult = {
      rule_set_hash: hashA,
      scope_digest: scopeDigestA,
      scope: { granularity: ['file', 'folder', 'block'] },
      violations: [
        {
          stable_id: 'v-file-1',
          rule_id: 'forbid-ui-to-db-direct',
          rule_kind: 'forbidden',
          severity: 'error',
          granularity: 'file',
          message: 'src/ui/home.ts → src/db/repo.ts vi phạm luật cấm',
          from_file: 'src/ui/home.ts',
          to_file: 'src/db/repo.ts'
        },
        {
          stable_id: 'v-folder-1',
          rule_id: 'forbid-ui-to-db-direct',
          rule_kind: 'forbidden',
          severity: 'warning',
          granularity: 'folder',
          message: 'src/ui → src/db vi phạm luật cấm',
          from_folder: 'src/ui',
          to_folder: 'src/db'
        },
        {
          stable_id: 'v-block-1',
          rule_id: 'forbid-ui-to-db-direct',
          rule_kind: 'forbidden',
          severity: 'error',
          granularity: 'block',
          message: 'UI2 → DB vi phạm luật cấm mới',
          from_block: 'UI2',
          to_block: 'DB'
        }
      ],
      baseline: {
        baseline_id: 'base-1',
        new: [
          {
            stable_id: 'v-block-1',
            rule_id: 'forbid-ui-to-db-direct',
            rule_kind: 'forbidden',
            severity: 'error',
            granularity: 'block',
            message: 'UI2 → DB vi phạm luật cấm mới',
            from_block: 'UI2',
            to_block: 'DB'
          }
        ],
        existing: [
          {
            stable_id: 'v-file-1',
            rule_id: 'forbid-ui-to-db-direct',
            rule_kind: 'forbidden',
            severity: 'error',
            granularity: 'file',
            message: 'src/ui/home.ts → src/db/repo.ts vi phạm luật cấm',
            from_file: 'src/ui/home.ts',
            to_file: 'src/db/repo.ts'
          }
        ],
        resolved: [
          {
            stable_id: 'v-old-1',
            rule_id: 'forbid-ui-to-db-direct',
            rule_kind: 'forbidden',
            severity: 'info',
            granularity: 'folder',
            message: 'src/legacy → src/db đã được gỡ',
            from_folder: 'src/legacy',
            to_folder: 'src/db'
          }
        ],
        stale: false,
        invalidatedReason: null,
        can_reduce_debt: true
      }
    }
    const staleResult: ArchRulesCheckResult = {
      ...validResult,
      baseline: {
        baseline_id: 'base-1',
        new: [],
        existing: [],
        resolved: [],
        stale: true,
        invalidatedReason: 'scope_narrowed',
        can_reduce_debt: false
      },
      regex_errors: [
        {
          rule_id: 'bad-req',
          field: 'via.pathNot',
          pattern: '(a+)+$',
          reason: 'Nguy cơ ReDoS'
        }
      ]
    }
    const onOpenCode = vi.fn()
    const checkArchRules = vi.fn()
      .mockResolvedValueOnce(validResult)
      .mockResolvedValueOnce(staleResult)
    installNexgraph({
      graph: {
        architecture: vi.fn(async () => ROOT),
        archEvidence: vi.fn(async () => []),
        checkArchRules
      } as unknown as Partial<NexGraphApi['graph']>
    })

    render(
      <div style={{ width: 1024, height: 700 }}>
        <ArchitectureCanvas projectId="p1" onOpenNode={vi.fn()} onOpenCode={onOpenCode} />
      </div>
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))

    await user.click(screen.getByRole('button', { name: 'Luật kiến trúc' }))
    const panel = await screen.findByRole('region', { name: 'Luật kiến trúc & Baseline' })
    await user.click(within(panel).getByRole('button', { name: 'Chạy thử luật' }))

    const groups4 = await within(panel).findByRole('group', { name: 'So sánh baseline 4 nhóm' })
    expect(within(groups4).getByRole('button', { name: /Mới/ })).toHaveTextContent('1')
    expect(within(groups4).getByRole('button', { name: /Tồn đọng/ })).toHaveTextContent('1')
    expect(within(groups4).getByRole('button', { name: /Đã hết/ })).toHaveTextContent('1')
    expect(within(groups4).getByRole('button', { name: /Lỗi thời/ })).toHaveTextContent('Không')

    const granBar = within(panel).getByRole('group', { name: 'Lọc theo cấp độ vi phạm' })
    expect(within(granBar).getByRole('button', { name: /Tệp/ })).toHaveTextContent('1')
    expect(within(granBar).getByRole('button', { name: /Thư mục/ })).toHaveTextContent('1')
    expect(within(granBar).getByRole('button', { name: /Khối/ })).toHaveTextContent('1')

    await user.click(within(panel).getByRole('button', { name: 'src/ui/home.ts' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/ui/home.ts', 1)

    // Lần kiểm thứ 2: baseline bị thu hẹp scope -> stale + regex_errors -> không được báo "0 vi phạm mới"
    await user.click(within(panel).getByRole('button', { name: 'Chạy thử luật' }))
    const staleWarn = await within(panel).findByRole('alert', { name: 'Cảnh báo baseline lỗi thời' })
    expect(staleWarn).toHaveTextContent('scope_narrowed')
    expect(within(groups4).getByRole('button', { name: /Mới/ })).toHaveTextContent('Chưa so được')
    expect(within(groups4).getByRole('button', { name: /Mới/ })).not.toHaveTextContent(/^Mới0$/)
    expect(within(panel).getByRole('alert', { name: 'Cảnh báo RegExp / ReDoS' })).toHaveTextContent('via.pathNot')
    expect(within(panel).getByRole('button', { name: 'Lưu baseline' })).toBeDisabled()
  })

  it('G035 B09/B10: hoạt động an toàn ở chế độ xem trước cục bộ khi chưa nối checkArchRules IPC', async () => {
    const user = userEvent.setup()
    const archView: ArchView = {
      parent: null,
      blocks: [
        block('dir:ui', 'ui', 'directory', 2),
        block('dir:service', 'service', 'directory', 2),
        block('dir:db', 'db', 'directory', 2)
      ],
      links: [
        { from: 'dir:ui', to: 'dir:service', count: 1, types: { CALLS: 1 } },
        { from: 'dir:service', to: 'dir:db', count: 1, types: { CALLS: 1 } },
        { from: 'dir:ui', to: 'dir:db', count: 1, types: { CALLS: 1 } }
      ]
    }
    installNexgraph({
      graph: {
        architecture: vi.fn(async () => archView),
        archEvidence: vi.fn(async () => [])
      }
    })

    render(
      <div style={{ width: 960, height: 640 }}>
        <ArchitectureCanvas projectId="p1" onOpenNode={vi.fn()} />
      </div>
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(3))

    await user.click(screen.getByRole('button', { name: 'Luật kiến trúc' }))
    const panel = await screen.findByRole('region', { name: 'Luật kiến trúc & Baseline' })
    await user.click(within(panel).getByRole('button', { name: 'Chạy thử luật' }))

    expect(await within(panel).findByText(/chế độ xem trước cục bộ/)).toBeInTheDocument()
    const list = within(panel).getByRole('list', { name: 'Danh sách vi phạm luật kiến trúc' })
    expect(list).toHaveTextContent('ui → db vi phạm luật cấm')
  })

  it('G035: hiện cảnh báo khi getArchRules lỗi, gọi onOpenDiagnostics khi bấm Mở chẩn đoán và bắt ReDoS trong from.block', async () => {
    const user = userEvent.setup()
    const onOpenDiagnostics = vi.fn()
    const onOpenTab = vi.fn()
    installNexgraph({
      graph: {
        architecture: vi.fn(async () => ROOT),
        archEvidence: vi.fn(async () => []),
        getArchRules: vi.fn(async () => {
          throw new Error('Không đọc được luat_kien_truc')
        })
      } as unknown as Partial<NexGraphApi['graph']>
    })

    render(
      <div style={{ width: 960, height: 640 }}>
        <ArchitectureCanvas
          projectId="p1"
          onOpenNode={vi.fn()}
          onOpenTab={onOpenTab}
          onOpenDiagnostics={onOpenDiagnostics}
          archRuleSet={{
            version: 1,
            rules: [
              {
                id: 'redos-block-rule',
                version: 1,
                kind: 'forbidden',
                severity: 'error',
                name: 'Kiểm ReDoS từ block',
                from: { block: '(a+)+$' },
                to: { folder: 'db' }
              }
            ]
          }}
        />
      </div>
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(4))

    await user.click(screen.getByRole('button', { name: 'Luật kiến trúc' }))
    const panel = await screen.findByRole('region', { name: 'Luật kiến trúc & Baseline' })
    const loadAlert = await within(panel).findByRole('alert', { name: 'Lỗi tải bộ luật đã lưu' })
    expect(loadAlert).toHaveTextContent('Không đọc được luat_kien_truc')

    await user.click(within(panel).getByRole('button', { name: 'Mở chẩn đoán' }))
    expect(onOpenDiagnostics).toHaveBeenCalledTimes(1)
    expect(onOpenTab).not.toHaveBeenCalled()

    await user.click(within(panel).getByRole('button', { name: 'Chạy thử luật' }))
    const regexAlert = await within(panel).findByRole('alert', { name: 'Cảnh báo RegExp / ReDoS' })
    expect(regexAlert).toHaveTextContent('from.block')
  })
})
