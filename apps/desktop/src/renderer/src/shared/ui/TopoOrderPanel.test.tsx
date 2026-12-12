// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TopoOrderItem } from '@nexgraph/contracts/graph-types'
import { installNexgraph } from '../../test-utils'
import { setLocale } from '../lib/locale'
import { TopoOrderPanel } from './TopoOrderPanel'

const item = (id: string, label: string, over: Partial<TopoOrderItem> = {}): TopoOrderItem => ({
  id, label, kind: 'file', file: `${id}.py`, depth: 0, in_cycle: false, ...over
})

const execItems = [item('main', 'Điểm vào main'), item('util', 'Tiện ích vòng', { depth: 1, in_cycle: true, scc_id: 3 })]
const buildItems = [item('util', 'Tiện ích vòng', { depth: 1, in_cycle: true, scc_id: 3 }), item('main', 'Điểm vào main')]

afterEach(() => setLocale('vi'))

describe('TopoOrderPanel', () => {
  it('hiện các mục theo thứ tự thực thi, bấm mục thì mở nút, rồi đổi sang chiều dựng', async () => {
    const topoOrder = vi.fn(async (_p: string, order: 'execution' | 'build') => ({
      order,
      items: order === 'execution' ? execItems : buildItems,
      total: 2, truncated: false, scc_count: 1
    }))
    const { api } = installNexgraph({ graph: { topoOrder } })
    const onOpenNode = vi.fn()
    render(<TopoOrderPanel projectId="p1" onOpenNode={onOpenNode} onOpenCode={vi.fn()} />)

    expect(await screen.findByText('Điểm vào main')).toBeInTheDocument()
    expect(screen.getByText('Tiện ích vòng')).toBeInTheDocument()
    expect(screen.getByText('vòng')).toBeInTheDocument()
    expect(screen.getByText(/1 cụm vòng phụ thuộc/)).toBeInTheDocument()
    expect(api.graph.topoOrder).toHaveBeenCalledWith('p1', 'execution', 200)

    await userEvent.click(screen.getByRole('button', { name: /Điểm vào main/ }))
    expect(onOpenNode).toHaveBeenCalledWith('main')

    await userEvent.click(screen.getByRole('button', { name: 'Xây dựng (Lá → Gốc)' }))
    expect(await screen.findByText('Tiện ích vòng')).toBeInTheDocument()
    expect(api.graph.topoOrder).toHaveBeenLastCalledWith('p1', 'build', 200)
    // Thứ tự dựng đảo ngược: mục đầu danh sách là nút sẽ dựng trước.
    const list = screen.getByRole('list')
    expect(list.querySelector('li')?.textContent).toContain('Tiện ích vòng')
  })

  it('API vắng thì hiện trạng thái trống thay vì lỗi', async () => {
    const { api } = installNexgraph()
    Reflect.deleteProperty(api.graph, 'topoOrder')
    render(<TopoOrderPanel projectId="p1" onOpenNode={vi.fn()} />)
    expect(await screen.findByText('Chưa có nút để sắp xếp thứ tự đọc.')).toBeInTheDocument()
  })
})
