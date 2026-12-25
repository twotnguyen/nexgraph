// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../shared/lib/locale'
import { CyclesPopover, type ExtendedImportCycles } from './CyclesPopover'

afterEach(() => setLocale('vi'))

describe('CyclesPopover (B05)', () => {
  it('mở file:line cho cạnh có bằng chứng, giải thích missing_reason khi thiếu và mô phỏng ẩn cạnh type_only', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onSimulationChange = vi.fn()

    const data: ExtendedImportCycles = {
      total: 1,
      cycles: [
        {
          files: ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
          size: 4,
          node_chain: ['a.ts', 'b.ts', 'c.ts', 'a.ts'],
          simple_cycles: [
            { node_chain: ['a.ts', 'b.ts', 'c.ts', 'a.ts'], edge_chain: [], length: 3, has_type_only: true },
            { node_chain: ['a.ts', 'd.ts', 'c.ts', 'a.ts'], edge_chain: [], length: 3, has_type_only: true }
          ],
          edges: [
            { edge_id: 1, source: 'a.ts', target: 'b.ts', dependency_kind: 'runtime', file: 'a.ts', line: 4, missing_reason: null },
            { edge_id: 2, source: 'b.ts', target: 'c.ts', dependency_kind: 'deferred', file: 'b.ts', line: 9, missing_reason: null },
            { edge_id: 3, source: 'c.ts', target: 'a.ts', dependency_kind: 'type_only', file: 'c.ts', line: 2, missing_reason: null },
            {
              edge_id: 4,
              source: 'a.ts',
              target: 'd.ts',
              dependency_kind: 'unknown',
              file: null,
              line: null,
              missing_reason: 'Thiếu vị trí file:line bằng chứng cho cạnh suy luận a.ts → d.ts.'
            },
            { edge_id: 5, source: 'd.ts', target: 'c.ts', dependency_kind: 'runtime', file: 'd.ts', line: 7, missing_reason: null }
          ],
          cut_candidates: [
            {
              edge_id: 3,
              source: 'c.ts',
              target: 'a.ts',
              dependency_kind: 'type_only',
              file: 'c.ts',
              line: 2,
              breaks_scc: true,
              reason: 'Cạnh chỉ dùng kiểu (type_only): ẩn không ảnh hưởng runtime.'
            }
          ]
        }
      ]
    }

    render(
      <CyclesPopover
        data={data}
        active={0}
        onPick={vi.fn()}
        onOpenCode={onOpenCode}
        onSimulationChange={onSimulationChange}
      />
    )

    // 1. Bấm cạnh có file:line -> mở đúng vị trí mã nguồn
    await user.click(screen.getByRole('button', { name: /a\.ts → b\.ts · a\.ts:4/ }))
    expect(onOpenCode).toHaveBeenCalledWith('a.ts', 4)

    // 2. Bấm cạnh thiếu file:line -> hiển thị missing_reason rõ ràng, không bịa dòng
    await user.click(screen.getByRole('button', { name: /^a\.ts → d\.ts/ }))
    const notices = screen.getAllByRole('status')
    expect(notices.some((n) => n.textContent?.includes('Thiếu vị trí file:line bằng chứng'))).toBe(true)

    // 3. Ẩn thử cạnh C->A (type_only) trong lớp mô phỏng -> hết vòng phụ thuộc, tắt mô phỏng khôi phục nguyên trạng
    await user.click(screen.getByRole('button', { name: 'Ẩn thử cạnh c.ts → a.ts' }))
    expect(onSimulationChange).toHaveBeenLastCalledWith(['id:3'])
    expect(screen.getByText(/Mô phỏng: đã hết vòng phụ thuộc/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Tắt mô phỏng' }))
    expect(onSimulationChange).toHaveBeenLastCalledWith([])
    expect(screen.queryByText(/Mô phỏng: đã hết vòng phụ thuộc/)).not.toBeInTheDocument()
  })

  it('không khẳng định hết vòng khi đồ thị chỉ quét một phần (is_partial)', () => {
    const data: ExtendedImportCycles = {
      total: 0,
      cycles: [],
      is_partial: true,
      summary: 'Chưa phát hiện chu trình trong phần đã quét; đồ thị mới quét một phần nên không thể khẳng định không có chu trình.'
    }
    render(<CyclesPopover data={data} active={null} onPick={vi.fn()} />)
    const status = within(screen.getByRole('dialog')).getByRole('status')
    expect(status).toHaveTextContent(/quét một phần/)
  })
})
