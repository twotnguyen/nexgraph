// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../test-utils'
import { NodeMemory } from './NodeMemory'

describe('NodeMemory', () => {
  it('hiện bài học và ghi nhớ của nút, thêm ghi nhớ tay rồi tải lại', async () => {
    const { api } = installNexgraph()
    vi.mocked(api.memory.recall).mockResolvedValue({
      node_id: 'a#file', node_exists: true, lesson: { status: 'tentative', node: 'a#file', n: 1, score: 1 },
      memories: [{ id: 1, kind: 'incident', text: 'Từng lỗi đăng nhập', node_ids: ['a#file', 'b#file'], missing_node_ids: ['b#file'],
        outcome: null, created_at: 0, source: 'mcp' }]
    })
    vi.mocked(api.memory.add).mockResolvedValueOnce({ id: 1, created: false })
    render(<NodeMemory projectId="p1" nodeId="a#file" />)
    expect(await screen.findByText('Mới được đánh giá hữu ích một lần')).toBeInTheDocument()
    expect(screen.getByText(/Từng lỗi đăng nhập/)).toHaveTextContent('1 nút không còn trong đồ thị')
    await userEvent.selectOptions(screen.getByLabelText('Loại ghi nhớ'), 'owner')
    await userEvent.type(screen.getByLabelText('Nội dung ghi nhớ'), 'Nhóm A')
    await userEvent.click(screen.getByRole('button', { name: 'Thêm ghi nhớ' }))
    expect(api.memory.add).toHaveBeenCalledWith('p1', 'owner', 'Nhóm A', ['a#file'])
    expect(await screen.findByRole('status')).toHaveTextContent('Đã có ghi nhớ này.')
    expect(api.memory.recall).toHaveBeenCalledTimes(2)
  })

  it('CH-11: tìm ghi nhớ toàn dự án bằng memory.recall({ q }) và xoá lọc', async () => {
    const recall = vi.fn(async (_pid: string, req: { node?: string; q?: string }) => {
      if (req.q) {
        return {
          memories: [{
            id: 2, kind: 'decision' as const, text: 'Dùng JWT thay cookie', node_ids: ['auth#file', 'login#file'],
            missing_node_ids: [], outcome: null, created_at: 0, source: 'nguoi_dung' as const
          }]
        }
      }
      return { node_id: 'a#file', node_exists: true, memories: [] }
    })
    installNexgraph({ memory: { recall } })
    render(<NodeMemory projectId="p1" nodeId="a#file" />)
    expect(await screen.findByText('Chưa có ghi nhớ nào cho nút này.')).toBeInTheDocument()

    await userEvent.type(screen.getByLabelText('Tìm ghi nhớ toàn dự án'), 'JWT')
    await userEvent.click(screen.getByRole('button', { name: 'Tìm' }))
    expect(recall).toHaveBeenLastCalledWith('p1', { q: 'JWT' })
    expect(await screen.findByText(/Dùng JWT thay cookie/)).toBeInTheDocument()
    expect(screen.getByText(/2 nút neo/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Xoá lọc' }))
    expect(recall).toHaveBeenLastCalledWith('p1', { node: 'a#file' })
  })

  it('CH-11: neo nhiều nút vào một ghi nhớ thông qua bộ chọn symbol', async () => {
    const search = vi.fn(async () => [{
      score: 1,
      node: {
        id: 'b#file', kind: 'function' as const, label: 'verifyToken', qualified_name: 'verifyToken',
        language: 'ts', file: 'src/auth.ts', line_start: 10, line_end: 20, is_test: false, origin: 'ast' as const,
        signature: null, community: null
      }
    }])
    const add = vi.fn(async () => ({ id: 9, created: true }))
    installNexgraph({ graph: { search }, memory: { add } })
    render(<NodeMemory projectId="p1" nodeId="a#file" />)

    await userEvent.click(screen.getByRole('button', { name: '+ Neo thêm nút' }))
    await userEvent.type(screen.getByLabelText('Tìm nút để neo thêm'), 'verify')
    await userEvent.click(await screen.findByRole('button', { name: /verifyToken/ }))
    expect(screen.getByRole('listitem')).toHaveTextContent('verifyToken')

    await userEvent.selectOptions(screen.getByLabelText('Loại ghi nhớ'), 'decision')
    await userEvent.type(screen.getByLabelText('Nội dung ghi nhớ'), 'Hai nút dùng chung phiên')
    await userEvent.click(screen.getByRole('button', { name: 'Thêm ghi nhớ' }))
    expect(add).toHaveBeenCalledWith('p1', 'decision', 'Hai nút dùng chung phiên', ['a#file', 'b#file'])
  })

  it('W2.1: bộ nhớ hai trục thời gian — badge Cần rà lại, Xác nhận vẫn đúng, Thay thế, Xoá mềm và tab Lịch sử', async () => {
    const staleMem = {
      id: 10, kind: 'decision' as const, text: 'Dùng Redis cache', node_ids: ['a#file'], missing_node_ids: [],
      outcome: null, created_at: 100, source: 'nguoi_dung' as const,
      valid_from_commit: 'abc1234567890', trang_thai: 'can_ra_lai' as const, needs_review: true
    }
    const expiredMem = {
      id: 5, kind: 'decision' as const, text: 'Bản cũ memcached', node_ids: ['a#file'], missing_node_ids: [],
      outcome: null, created_at: 50, source: 'nguoi_dung' as const,
      trang_thai: 'het_hieu_luc' as const, superseded_by: 10, needs_review: false
    }
    const recall = vi.fn(async (_pid: string, q: { includeHistory?: boolean }) => ({
      node_id: 'a#file', node_exists: true,
      memories: q.includeHistory ? [staleMem, expiredMem] : [staleMem]
    }))
    const update = vi.fn(async () => ({ ...staleMem, trang_thai: 'hieu_luc' as const, needs_review: false }))
    const remove = vi.fn(async () => ({ deleted: true, id: 10, trang_thai: 'het_hieu_luc' as const }))
    const add = vi.fn(async () => ({ id: 11, created: true }))
    installNexgraph({ memory: { recall, update, remove, add } })
    render(<NodeMemory projectId="p1" nodeId="a#file" />)

    expect(await screen.findByText('Cần rà lại (mã đã đổi)')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Xác nhận vẫn đúng' }))
    expect(update).toHaveBeenCalledWith('p1', 10, { confirm: true, trang_thai: 'hieu_luc' })

    await userEvent.click(screen.getByRole('button', { name: 'Thay thế' }))
    expect(screen.getByText('Đang tạo bản mới thay thế ghi nhớ #10')).toBeInTheDocument()
    const textarea = screen.getByLabelText('Nội dung ghi nhớ')
    await userEvent.clear(textarea)
    await userEvent.type(textarea, 'Chuyển sang SQLite cache')
    await userEvent.click(screen.getByRole('button', { name: 'Lưu bản thay thế' }))
    expect(add).toHaveBeenCalledWith('p1', 'decision', 'Chuyển sang SQLite cache', ['a#file'], { supersedesId: 10 })

    await userEvent.click(screen.getByRole('button', { name: 'Xoá ghi nhớ #10' }))
    expect(remove).toHaveBeenCalledWith('p1', 10)

    await userEvent.click(screen.getByRole('tab', { name: 'Lịch sử' }))
    expect(recall).toHaveBeenLastCalledWith('p1', { node: 'a#file', includeHistory: true })
    expect(await screen.findByText('Hết hiệu lực')).toBeInTheDocument()
    expect(screen.getByText(/Thay bởi #10/)).toBeInTheDocument()
  })
})
