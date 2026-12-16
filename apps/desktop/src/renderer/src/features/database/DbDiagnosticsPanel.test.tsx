// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DbDiagnostic } from '@nexgraph/contracts/db-types'
import { DbDiagnosticsPanel } from './DbDiagnosticsPanel'

const DIAGNOSTICS = [
  {
    id: 'idx-1',
    rule: 'missing_fk_index',
    severity: 'warning',
    table_id: 'db:public.orders',
    title: 'orders.user_id thiếu chỉ mục',
    detail: '',
    fix: { kind: 'sql', snippet: 'CREATE INDEX idx_orders_user_id ON orders (user_id);' }
  },
  {
    id: 'idx-2',
    rule: 'missing_fk_index',
    severity: 'warning',
    table_id: 'db:public.items',
    title: 'items.order_id thiếu chỉ mục',
    detail: '',
    fix: { kind: 'sql', snippet: 'CREATE INDEX idx_items_order_id ON items (order_id);' }
  },
  { id: 'unused-1', rule: 'unused_table', severity: 'info', table_id: 'db:public.audit', title: 'audit chưa được dùng', detail: '' }
] as unknown as DbDiagnostic[]

function mount() {
  render(<DbDiagnosticsPanel diagnostics={DIAGNOSTICS} currentTableId={null} tablesById={new Map()} onSelectTable={() => {}} onOpenCode={() => {}} />)
}

describe('DbDiagnosticsPanel', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard')
  })

  it('chỉ nhóm nặng nhất mở sẵn; lọc mức độ đưa nhóm còn lại lên', async () => {
    mount()
    expect(screen.getByText('orders.user_id thiếu chỉ mục')).toBeInTheDocument()
    expect(screen.queryByText('audit chưa được dùng')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Gợi ý (1)' }))
    expect(screen.getByText('audit chưa được dùng')).toBeInTheDocument()
    expect(screen.queryByText('orders.user_id thiếu chỉ mục')).toBeNull()
  })

  it('lọc theo bảng', async () => {
    mount()
    await userEvent.type(screen.getByRole('searchbox', { name: 'Lọc chẩn đoán theo bảng' }), 'items')
    expect(screen.getByText('items.order_id thiếu chỉ mục')).toBeInTheDocument()
    expect(screen.queryByText('orders.user_id thiếu chỉ mục')).toBeNull()
  })

  it('Sao chép cách sửa chép đúng đoạn của mục; Sao chép tất cả chép cả nhóm', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    mount()
    await user.click(screen.getByText('orders.user_id thiếu chỉ mục'))
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await user.click(screen.getByRole('button', { name: 'Sao chép cách sửa' }))
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('CREATE INDEX idx_orders_user_id ON orders (user_id);'))
    await user.click(screen.getByRole('button', { name: 'Sao chép tất cả cách sửa' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2))
    const all = writeText.mock.calls[1][0]
    expect(all).toContain('CREATE INDEX idx_orders_user_id ON orders (user_id);')
    expect(all).toContain('CREATE INDEX idx_items_order_id ON items (order_id);')
  })
})
