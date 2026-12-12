// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { GraphNode, PrDetail, PrList, PrListItem } from '@nexgraph/contracts/graph-types'
import { installNexgraph } from '../../test-utils'
import { PrsView } from './PrsView'

const gnode = (id: string, label: string, file = 'util.py'): GraphNode => ({ id, kind: 'function', label, qualified_name: label,
  language: 'python', file, line_start: 1, line_end: 2, is_test: false, origin: 'ast', signature: null, community: null })

const pr = (number: number, status: PrListItem['status'], over: Partial<PrListItem> = {}): PrListItem => ({
  number, title: `PR ${number}`, branch: `f${number}`, base: 'main', author: 'an', draft: false, review: null, ci: 'SUCCESS',
  updated_at: '2026-11-20T00:00:00Z', days_old: 1, status, url: null, files: ['util.py'], nodes_affected: 3, ...over
})

const list: PrList = { repo: 'acme/demo', default_branch: 'main', base: 'main', truncated: false,
  prs: [pr(6, 'APPROVED'), pr(8, 'READY'), pr(9, 'MERGED')], conflicts: [{ a: 6, b: 8, files: ['util.py'], nodes: 2, related: 5 }],
  conflicts_truncated: true }

const detail: PrDetail = {
  pr: pr(8, 'READY'), changed_files: [{ path: 'util.py', status: 'M', old_path: null }],
  changed_nodes: [gnode('util.py::helper#function', 'helper')],
  impacted: [{ node: gnode('main.py::step#method', 'step', 'main.py'), score: 0.8, hops: 1 }],
  tests: [], test_gaps: [gnode('main.py::run#function', 'run', 'main.py')],
  stale_docs: [{ node: { ...gnode('README.md::Demo#document', 'Demo', 'README.md'), kind: 'document' }, symbols: ['helper'] }],
  unreferenced: [{ node: gnode('util.py::orphan#function', 'orphan'), heuristic: true }],
  test_selection: { files: ['test_util.py'], commands: ['python -m pytest test_util.py'], run_all: true, reasons: ['1 symbol đổi chưa tìm được test'] },
  cross_repo: null, comment: '## Review cục bộ: PR #8', truncated: false
}

describe('PrsView', () => {
  it('nút Xếp hạng bằng AI mở hộp thoại đồng ý với target pr_triage', async () => {
    const { api } = installNexgraph({ prs: { list: vi.fn(async () => list) } })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xếp hạng bằng AI' }))
    expect(await screen.findByRole('dialog', { name: 'Xếp hạng pull request bằng AI' })).toBeInTheDocument()
    expect(api.semantic.getSettings).toHaveBeenCalledWith('p1')
  })

  it('liệt kê PR với nhãn và xung đột', async () => {
    installNexgraph({ prs: { list: vi.fn(async () => list) } })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    expect(await screen.findByText('Đã duyệt')).toBeInTheDocument()
    expect(screen.getByText('Sẵn sàng')).toBeInTheDocument()
    expect(screen.getByText('#6 và #8')).toBeInTheDocument()
    expect(screen.getByText('cùng tệp: util.py')).toBeInTheDocument()
    expect(screen.getByText('5 nút chung trong vùng ảnh hưởng')).toBeInTheDocument()
    expect(screen.getByText('Chỉ hiện các cặp xung đột đáng chú ý nhất.')).toBeInTheDocument()
    expect(screen.getByText('Đã merge')).toBeInTheDocument()
  })

  it('chọn PR hiện review, mở nút và sao chép nhận xét', async () => {
    const detailFn = vi.fn(async () => detail)
    installNexgraph({ prs: { list: vi.fn(async () => list), detail: detailFn } })
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const onOpenNode = vi.fn()
    render(<PrsView projectId="p1" onOpenNode={onOpenNode} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xem review của PR #8' }))
    expect(detailFn).toHaveBeenCalledWith('p1', 8)
    expect(await screen.findByText('Tài liệu có thể đã cũ')).toBeInTheDocument()
    expect(screen.getByText('Code có thể không còn ai gọi (heuristic)')).toBeInTheDocument()
    expect(screen.getByText(/Chưa chắc chắn, nên chạy toàn bộ test/)).toBeInTheDocument()
    expect(screen.getByText('python -m pytest test_util.py')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'orphan' }))
    expect(onOpenNode).toHaveBeenCalledWith('util.py::orphan#function')
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép nhận xét' }))
    expect(writeText).toHaveBeenCalledWith('## Review cục bộ: PR #8')
    expect(await screen.findByText('Đã sao chép')).toBeInTheDocument()
  })

  it('[MIN-P2c] tác động sang repo khác: danh sách rỗng ghi một câu, có phần tử thì liệt kê — không in JSON thô', async () => {
    const hit = { project_id: 'p2', node_id: 'app.ts::useHelper#function', via: 'util.py::helper#function', direction: 'in', type: 'CALLS', subtype: null, file: 'app.ts', line: 7 }
    const detailFn = vi.fn().mockResolvedValueOnce({ ...detail, cross_repo: [] }).mockResolvedValueOnce({ ...detail, cross_repo: [hit] })
    installNexgraph({ prs: { list: vi.fn(async () => list), detail: detailFn } })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xem review của PR #8' }))
    expect(await screen.findByText('Không có nút nào ở dự án khác trong graph chung phụ thuộc thay đổi này.')).toBeInTheDocument()
    expect(screen.queryByText('[]')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Xem review của PR #6' }))
    expect(await screen.findByText('app.ts::useHelper#function')).toBeInTheDocument()
    expect(screen.getByText('dự án p2 · phụ thuộc util.py::helper#function · app.ts:7')).toBeInTheDocument()
  })

  it('hiện lỗi gh có nút thử lại', async () => {
    const listFn = vi.fn().mockRejectedValueOnce({ code: 'gh_auth', message: 'GitHub CLI chưa đăng nhập' }).mockResolvedValueOnce(list)
    installNexgraph({ prs: { list: listFn } })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('GitHub CLI chưa đăng nhập')
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(await screen.findByText('Đã duyệt')).toBeInTheDocument()
  })

  it('CH-19: lọc pull request theo state, base và wrongBase', async () => {
    const listFn = vi.fn(async () => list)
    installNexgraph({ prs: { list: listFn } })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    expect(await screen.findByText('Đã duyệt')).toBeInTheDocument()
    expect(listFn).toHaveBeenLastCalledWith('p1')

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái PR' }), 'closed')
    expect(listFn).toHaveBeenLastCalledWith('p1', { state: 'closed' })

    await userEvent.type(await screen.findByRole('textbox', { name: 'Lọc theo nhánh gốc' }), 'develop')
    await userEvent.click(screen.getByRole('button', { name: 'Áp dụng' }))
    expect(listFn).toHaveBeenLastCalledWith('p1', { state: 'closed', base: 'develop' })

    await userEvent.click(await screen.findByRole('checkbox', { name: 'Chỉ sai nhánh gốc' }))
    expect(listFn).toHaveBeenLastCalledWith('p1', { state: 'closed', base: 'develop', wrongBase: true })
  })

  it('W2.5: nút So với nhánh gốc trong review PR gọi arch.delta với nhánh base của PR', async () => {
    const deltaFn = vi.fn(async () => ({
      base_commit: 'a'.repeat(40), head_commit: 'b'.repeat(40),
      base_source: 'git_show' as const, head_source: 'current' as const,
      added_blocks: [], removed_blocks: [], changed_blocks: [], added_links: [], removed_links: [], changed_links: [],
      new_reverse_links: [], new_cycle_link: true,
      summary: { added_blocks: 2, removed_blocks: 0, changed_blocks: 1, added_links: 3, removed_links: 1, changed_links: 0, new_reverse_links: 1, new_cycle_links: 1 }
    }))
    installNexgraph({ prs: { list: vi.fn(async () => list), detail: vi.fn(async () => detail) }, arch: { delta: deltaFn } })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xem review của PR #8' }))
    await userEvent.click(await screen.findByRole('button', { name: 'So với nhánh gốc' }))
    expect(deltaFn).toHaveBeenCalledWith('p1', { base: 'main' })
    const deltaBar = await screen.findByRole('region', { name: 'Khác biệt kiến trúc PR' })
    expect(deltaBar).toHaveTextContent('+2 khối · +3 cạnh')
    expect(deltaBar).toHaveTextContent('Phát sinh vòng phụ thuộc mới')
  })
})
