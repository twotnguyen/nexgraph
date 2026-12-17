// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { DbSchemaGraph, DbTable } from '@nexgraph/contracts/db-types'
import { installNexgraph } from '../../test-utils'

vi.mock('../../shared/lib/elkWorker', () => ({
  runElkLayout: async (graph: { children?: { id: string; width?: number; height?: number; children?: { id: string; width?: number; height?: number }[] }[] }) => {
    let x = 24
    const children = (graph.children ?? []).map((child) => {
      const w = child.width ?? 260
      const h = child.height ?? 140
      const kids = (child.children ?? []).map((k, i) => ({ ...k, x: 24, y: 40 + i * 172, width: k.width ?? 260, height: k.height ?? 140 }))
      const laid = { ...child, x, y: 24, width: w + 48, height: h + 80, children: kids }
      x += w + 144
      return laid
    })
    return { ...graph, children }
  }
}))

import { DatabaseView } from './DatabaseView'

beforeAll(() => {
  class RO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', RO)
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
})

afterEach(() => localStorage.clear())

function table(name: string): DbTable {
  return {
    id: `db:public.${name}`,
    node_id: null,
    schema: 'public',
    name,
    full_name: `public.${name}`,
    kind: 'table',
    source: 'sql',
    file: 'db/schema.sql',
    line_start: 1,
    line_end: 4,
    description: null,
    columns: [
      { id: `db:public.${name}.id`, name: 'id', data_type: 'uuid', is_pk: true, is_fk: false, is_unique: false, is_nullable: false, default_value: null, order: 0 },
      { id: `db:public.${name}.issued_at`, name: 'issued_at', data_type: 'date', is_pk: false, is_fk: false, is_unique: false, is_nullable: true, default_value: null, order: 1 }
    ],
    indexes: [],
    has_cascade_in: false
  }
}

function schemaOf(names: string[]): DbSchemaGraph {
  return {
    status: 'ready',
    schemas: ['public'],
    tables: names.map(table),
    relations: [],
    stats: { tables: names.length, views: 0, columns: names.length * 2, foreign_keys: 0, cascade_edges: 0, sources_detected: ['sql'] }
  }
}

function mount(schema: DbSchemaGraph, revision = 1) {
  installNexgraph({ database: { schema: vi.fn(async () => schema), diagnostics: vi.fn(async () => []) } })
  return render(<DatabaseView projectId="p1" revision={revision} onOpenCode={() => {}} onOpenNode={() => {}} />)
}

const inspectorName = { name: 'Chi tiết bảng cơ sở dữ liệu' }

describe('DatabaseView: rời thẻ rồi quay lại', () => {
  it('giữ bảng đang chọn, thẻ con của bảng thông tin và từ khoá tìm kiếm', async () => {
    const schema = schemaOf(['orders', 'users'])
    const first = mount(schema)
    fireEvent.click(await screen.findByText('public.orders'))
    await userEvent.click(within(await screen.findByRole('complementary', inspectorName)).getByRole('tab', { name: 'DB ↔ Code' }))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), { target: { value: 'order' } })
    first.unmount()

    mount(schema)
    const inspector = await screen.findByRole('complementary', inspectorName)
    expect(within(inspector).getByRole('heading', { name: 'public.orders' })).toBeInTheDocument()
    expect(within(inspector).getByRole('tab', { name: 'DB ↔ Code' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' })).toHaveValue('order')
  })

  it('cùng phiên bản đồ thị thì hiện ngay từ bản đệm, không qua màn hình đang tải', async () => {
    const schema = schemaOf(['orders'])
    const first = mount(schema)
    await screen.findByText('public.orders')
    first.unmount()

    mount(schema)
    expect(screen.queryByText('Đang tải lược đồ cơ sở dữ liệu…')).toBeNull()
    expect(screen.getByRole('toolbar', { name: 'Công cụ sơ đồ cơ sở dữ liệu' })).toBeInTheDocument()
  })

  it('bảng bị xoá sau khi lập chỉ mục lại thì bỏ chọn', async () => {
    const first = mount(schemaOf(['orders', 'users']))
    fireEvent.click(await screen.findByText('public.orders'))
    await screen.findByRole('complementary', inspectorName)
    first.unmount()

    mount(schemaOf(['users']), 2)
    await screen.findByText('public.users')
    await waitFor(() => expect(screen.queryByRole('complementary', inspectorName)).toBeNull())
  })
})

describe('DatabaseView: toàn khung', () => {
  const view = () => document.querySelector('.db-view') as HTMLElement

  it('F bật, Esc thoát trước khi đóng bảng thông tin', async () => {
    mount(schemaOf(['orders']))
    fireEvent.click(await screen.findByText('public.orders'))
    await screen.findByRole('complementary', inspectorName)

    fireEvent.keyDown(document.body, { key: 'f' })
    expect(view()).toHaveClass('is-fullscreen')
    expect(screen.getByText('Đã bật toàn khung. Nhấn Esc để thoát.')).toBeInTheDocument()

    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(view()).not.toHaveClass('is-fullscreen')
    expect(screen.getByRole('complementary', inspectorName)).toBeInTheDocument()

    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('complementary', inspectorName)).toBeNull()
  })

  it('không bắt F khi đang gõ chữ, khi giữ phím bổ trợ hay khi tiêu điểm ở ngoài thẻ', async () => {
    mount(schemaOf(['orders']))
    await screen.findByText('public.orders')
    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), { key: 'f' })
    fireEvent.keyDown(document.body, { key: 'f', ctrlKey: true })
    const outside = document.body.appendChild(document.createElement('button'))
    fireEvent.keyDown(outside, { key: 'f' })
    outside.remove()
    expect(view()).not.toHaveClass('is-fullscreen')
  })

  it('Esc khi menu đang mở chỉ đóng menu', async () => {
    mount(schemaOf(['orders']))
    await screen.findByText('public.orders')
    fireEvent.click(screen.getByRole('button', { name: 'Toàn khung' }))
    expect(view()).toHaveClass('is-fullscreen')
    await userEvent.click(screen.getByRole('button', { name: 'Xuất' }))
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(view()).toHaveClass('is-fullscreen')
  })
})

describe('DatabaseView: bảng thông tin nổi', () => {
  const view = () => document.querySelector('.db-view') as HTMLElement

  it('chỉnh độ rộng bằng phím, nhớ theo máy, và thu nhỏ thành dải rồi mở lại', async () => {
    mount(schemaOf(['orders']))
    const tableNode = await screen.findByText('public.orders')
    expect(view().style.getPropertyValue('--db-obscured')).toBe('0px')
    fireEvent.click(tableNode)
    const handle = await screen.findByRole('separator', { name: 'Chiều rộng bảng thông tin' })
    expect(handle).toHaveAttribute('aria-valuenow', '340')
    expect(view().style.getPropertyValue('--db-obscured')).toBe('340px')
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(handle).toHaveAttribute('aria-valuenow', '360')
    expect(view().style.getPropertyValue('--db-obscured')).toBe('360px')
    expect(localStorage.getItem('nexgraph.db.inspectorWidth')).toBe('360')
    fireEvent.keyDown(handle, { key: 'End' })
    expect(handle).toHaveAttribute('aria-valuenow', '560')
    expect(view().style.getPropertyValue('--db-obscured')).toBe('560px')

    await userEvent.click(screen.getByRole('button', { name: 'Thu nhỏ bảng thông tin' }))
    expect(screen.queryByRole('tablist', { name: 'Mục chi tiết bảng' })).toBeNull()
    expect(view().style.getPropertyValue('--db-obscured')).toBe('40px')
    await userEvent.click(screen.getByRole('button', { name: 'Mở rộng bảng thông tin' }))
    expect(screen.getByRole('tablist', { name: 'Mục chi tiết bảng' })).toBeInTheDocument()
    expect(view().style.getPropertyValue('--db-obscured')).toBe('560px')
  })
})

describe('DatabaseView: tìm kiếm', () => {
  it('nói rõ bao nhiêu bảng khớp và tô sáng cột khớp', async () => {
    mount(schemaOf(['orders', 'users']))
    await screen.findByText('public.orders')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), { target: { value: 'issued' } })
    expect(await screen.findByText('2/2 khớp')).toBeInTheDocument()
    await waitFor(() => {
      const matched = [...document.querySelectorAll('.db-table-row.is-match')].map((row) => row.getAttribute('data-column-id'))
      expect(matched).toEqual(['db:public.orders.issued_at', 'db:public.users.issued_at'])
    })
  })

  it('chỉ có một schema thì không hiện bộ lọc schema', async () => {
    mount(schemaOf(['orders']))
    await screen.findByText('public.orders')
    expect(screen.queryByRole('group', { name: 'Lọc theo schema' })).toBeNull()
  })
})
