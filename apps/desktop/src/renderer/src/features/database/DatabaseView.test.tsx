// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { DbColumn, DbDiagnostic, DbSchemaGraph, DbTable, DbTableUsage } from '@nexgraph/contracts/db-types'
import { installNexgraph } from '../../test-utils'
import { setLocale } from '../../shared/lib/locale'

// Mock ELK Worker chạy trong jsdom với bố cục tất định (giữ nguyên nhóm schema & toạ độ tương đối).
vi.mock('../../shared/lib/elkWorker', () => ({
  runElkLayout: async (graph: { id: string; children?: { id: string; width?: number; height?: number; children?: { id: string; width?: number; height?: number }[] }[] }) => {
    let cursorX = 24
    const laidChildren = (graph.children ?? []).map((child) => {
      if (child.children && child.children.length > 0) {
        let innerY = 40
        let maxW = 260
        const kids = child.children.map((k) => {
          const w = k.width ?? 260
          const h = k.height ?? 140
          maxW = Math.max(maxW, w)
          const item = { ...k, x: 24, y: innerY, width: w, height: h }
          innerY += h + 32
          return item
        })
        const groupW = maxW + 48
        const groupH = innerY + 24
        const group = { ...child, x: cursorX, y: 24, width: groupW, height: groupH, children: kids }
        cursorX += groupW + 96
        return group
      }
      const w = child.width ?? 260
      const h = child.height ?? 140
      const item = { ...child, x: cursorX, y: 24, width: w, height: h }
      cursorX += w + 96
      return item
    })
    return { ...graph, children: laidChildren }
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

afterEach(() => {
  setLocale('vi')
  localStorage.clear()
})

const mkCol = (tableId: string, name: string, order: number, over: Partial<DbColumn> = {}): DbColumn => ({
  id: `${tableId}.${name}`,
  name,
  data_type: 'uuid',
  is_pk: false,
  is_fk: false,
  is_unique: false,
  is_nullable: false,
  default_value: null,
  order,
  ...over
})

const ordersTable: DbTable = {
  id: 'db:public.orders',
  node_id: 'db/schema.sql::orders#table',
  schema: 'public',
  name: 'orders',
  full_name: 'public.orders',
  kind: 'table',
  source: 'sql',
  file: 'db/schema.sql',
  line_start: 10,
  line_end: 24,
  description: null,
  columns: [
    mkCol('db:public.orders', 'id', 0, { is_pk: true }),
    mkCol('db:public.orders', 'customer_id', 1, { is_fk: true }),
    mkCol('db:public.orders', 'status', 2, { data_type: 'text' }),
    mkCol('db:public.orders', 'total', 3, { data_type: 'numeric(12,2)' }),
    mkCol('db:public.orders', 'currency', 4, { data_type: 'text' }),
    mkCol('db:public.orders', 'placed_at', 5, { data_type: 'timestamptz' }),
    mkCol('db:public.orders', 'updated_at', 6, { data_type: 'timestamptz' }),
    mkCol('db:public.orders', 'notes', 7, { data_type: 'text', is_nullable: true }),
    mkCol('db:public.orders', 'coupon_code', 8, { data_type: 'text', is_nullable: true }),
    mkCol('db:public.orders', 'channel', 9, { data_type: 'text', is_nullable: true }),
    mkCol('db:public.orders', 'shipping_fee', 10, { data_type: 'numeric(12,2)' })
  ],
  indexes: [{ name: 'idx_orders_customer_id', columns: ['customer_id'], is_unique: false }],
  has_cascade_in: false
}

const orderItemsTable: DbTable = {
  id: 'db:public.order_items',
  node_id: 'db/schema.sql::order_items#table',
  schema: 'public',
  name: 'order_items',
  full_name: 'public.order_items',
  kind: 'table',
  source: 'sql',
  file: 'db/schema.sql',
  line_start: 28,
  line_end: 42,
  description: null,
  columns: [
    mkCol('db:public.order_items', 'order_id', 0, { is_pk: true, is_fk: true }),
    mkCol('db:public.order_items', 'product_id', 1, { is_pk: true, is_fk: true }),
    mkCol('db:public.order_items', 'qty', 2, { data_type: 'integer' })
  ],
  indexes: [],
  has_cascade_in: true
}

const invoicesTable: DbTable = {
  id: 'db:billing.invoices',
  node_id: 'db/billing.sql::invoices#table',
  schema: 'billing',
  name: 'invoices',
  full_name: 'billing.invoices',
  kind: 'table',
  source: 'sql',
  file: 'db/billing.sql',
  line_start: 1,
  line_end: 15,
  description: null,
  columns: [
    mkCol('db:billing.invoices', 'id', 0, { is_pk: true }),
    mkCol('db:billing.invoices', 'order_id', 1, { is_fk: true }),
    mkCol('db:billing.invoices', 'issued_at', 2, { data_type: 'timestamptz' })
  ],
  indexes: [],
  has_cascade_in: false
}

const READY_SCHEMA: DbSchemaGraph = {
  status: 'ready',
  schemas: ['public', 'billing'],
  tables: [ordersTable, orderItemsTable, invoicesTable],
  relations: [
    {
      id: 'fk:items_order',
      source_table_id: orderItemsTable.id,
      source_column_id: 'db:public.order_items.order_id',
      source_column_name: 'order_id',
      target_table_id: ordersTable.id,
      target_column_id: 'db:public.orders.id',
      target_column_name: 'id',
      constraint_name: 'fk_items_order',
      on_delete: 'CASCADE',
      on_update: 'NO ACTION',
      file: 'db/schema.sql',
      line: 33
    },
    {
      id: 'fk:invoices_order',
      source_table_id: invoicesTable.id,
      source_column_id: 'db:billing.invoices.order_id',
      source_column_name: 'order_id',
      target_table_id: ordersTable.id,
      target_column_id: 'db:public.orders.id',
      target_column_name: 'id',
      constraint_name: 'fk_invoices_order',
      on_delete: 'RESTRICT',
      on_update: 'NO ACTION',
      file: 'db/billing.sql',
      line: 7
    }
  ],
  stats: {
    tables: 3,
    views: 0,
    columns: 17,
    foreign_keys: 2,
    cascade_edges: 1,
    sources_detected: ['sql']
  }
}

const ORDERS_USAGE: DbTableUsage = {
  table: ordersTable,
  orm_models: [{ node_id: 'src/models/order.ts::Order#class', label: 'Order', file: 'src/models/order.ts', line: 12 }],
  readers: [{ node_id: 'src/services/order.ts::getOrder#function', label: 'getOrder', file: 'src/services/order.ts', line: 28 }],
  writers: [{ node_id: 'src/services/order.ts::createOrder#function', label: 'createOrder', file: 'src/services/order.ts', line: 54 }],
  tests: [{ node_id: 'tests/order.test.ts::testCreateOrder#function', label: 'testCreateOrder', file: 'tests/order.test.ts', line: 9 }],
  delete_impact: {
    cascades_to: [{ table_id: orderItemsTable.id, full_name: 'public.order_items', depth: 1, via_column: 'order_id' }],
    blocked_by: [{ table_id: invoicesTable.id, full_name: 'billing.invoices', via_column: 'order_id' }],
    nullifies: [{ table_id: 'db:public.audit_logs', full_name: 'public.audit_logs', via_column: 'order_id' }]
  }
}

const DIAGNOSTICS: DbDiagnostic[] = [
  {
    id: 'diag:1',
    severity: 'warning',
    rule: 'missing_fk_index',
    title: 'Khoá ngoại billing.invoices.order_id thiếu chỉ mục',
    detail: 'Thêm chỉ mục cho order_id để tăng tốc JOIN và kiểm tra khoá ngoại khi xoá.',
    table_id: invoicesTable.id,
    column_name: 'order_id',
    file: 'db/billing.sql',
    line: 7
  },
  {
    id: 'diag:2',
    severity: 'error',
    rule: 'deep_cascade_chain',
    title: 'Chuỗi ON DELETE CASCADE sâu từ public.orders',
    detail: 'Xoá bản ghi tại public.orders sẽ xoá lan truyền qua nhiều bảng con.',
    table_id: ordersTable.id,
    file: 'db/schema.sql',
    line: 10
  }
]

describe('DatabaseView', () => {
  it('hiển thị trạng thái ready với nhóm schema, CASCADE header tint, chip PK+FK, Diagram Paper, bung cột, Inspector 4 tab và Xuất', async () => {
    const onOpenCode = vi.fn()
    const onOpenNode = vi.fn()
    const exportFn = vi.fn(async (_pid: string, opts?: { format?: 'html' | 'svg' | 'mermaid' | 'sql'; theme?: 'light' | 'dark' }) => ({
      path: '/Đồ án/xuất/demo-db-schema.html',
      format: opts?.format ?? 'html',
      bytes: 4096,
      tables: 3,
      theme: opts?.theme ?? 'light',
      files: ['/Đồ án/xuất/demo-db-schema.html'],
      content: '<html>offline</html>'
    }))

    installNexgraph({
      database: {
        schema: vi.fn(async () => READY_SCHEMA),
        diagnostics: vi.fn(async () => DIAGNOSTICS),
        tableUsage: vi.fn(async () => ORDERS_USAGE),
        export: exportFn
      }
    })

    render(
      <div style={{ width: 1100, height: 700 }}>
        <DatabaseView projectId="p1" onOpenCode={onOpenCode} onOpenNode={onOpenNode} />
      </div>
    )

    // Chờ các thẻ bảng & khung nhóm schema dựng xong.
    expect(await screen.findByText('public.orders')).toBeInTheDocument()
    expect(screen.getByText('public.order_items')).toBeInTheDocument()
    expect(screen.getByText('billing.invoices')).toBeInTheDocument()
    expect(document.querySelector('[data-schema-group="public"]')).not.toBeNull()
    expect(document.querySelector('[data-schema-group="billing"]')).not.toBeNull()

    // Chỉ bảng có has_cascade_in=true mang tint CASCADE trên header.
    expect(document.querySelector('[data-table-id="db:public.order_items"]')).toHaveAttribute('data-cascade-in', 'true')
    expect(document.querySelector('[data-table-id="db:public.orders"]')).not.toHaveAttribute('data-cascade-in')

    // Junction table order_items hiển thị đủ cả chip PK và FK trên cùng dòng cột order_id.
    const junctionRow = document.querySelector('[data-column-id="db:public.order_items.order_id"]')
    expect(junctionRow).not.toBeNull()
    expect(within(junctionRow as HTMLElement).getByText('PK')).toBeInTheDocument()
    expect(within(junctionRow as HTMLElement).getByText('FK')).toBeInTheDocument()

    // Thanh chú giải Editorial Precision hiện ở đáy canvas.
    expect(screen.getByText('Xoá lan truyền (CASCADE)')).toBeInTheDocument()

    // Bật chế độ Diagram Paper sáng sắc nét.
    await userEvent.click(screen.getByRole('button', { name: 'Hiển thị' }))
    const paperBtn = screen.getByRole('menuitemcheckbox', { name: 'Nền giấy' })
    expect(paperBtn).toHaveAttribute('aria-checked', 'false')
    await userEvent.click(paperBtn)
    expect(paperBtn).toHaveAttribute('aria-checked', 'true')
    await userEvent.keyboard('{Escape}')
    expect(document.querySelector('.db-view')).toHaveAttribute('data-paper-mode', 'true')

    // Bung cột bị thu gọn của public.orders (11 cột -> ẩn 3 cột -> bấm '+ 3 cột nữa' để hiện shipping_fee).
    expect(screen.queryByText('shipping_fee')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: '+ 3 cột nữa' }))
    expect(await screen.findByText('shipping_fee')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Thu gọn bớt cột' })).toBeInTheDocument()

    // Bấm vào bảng public.orders mở DbTableInspector với 4 tab con.
    fireEvent.click(screen.getByText('public.orders'))
    const inspector = await screen.findByRole('complementary', { name: 'Chi tiết bảng cơ sở dữ liệu' })
    expect(within(inspector).getByText('public.orders')).toBeInTheDocument()

    // Mô phỏng xoá là thẻ con riêng (cascades_to bậc 1, blocked_by, nullifies).
    expect(within(inspector).getByRole('tab', { name: 'Cột' })).toHaveAttribute('aria-selected', 'true')
    await userEvent.click(within(inspector).getByRole('tab', { name: 'Mô phỏng xoá' }))
    expect(await within(inspector).findByText(/Xoá lan truyền — ON DELETE CASCADE \(1\)/)).toBeInTheDocument()
    expect(within(inspector).getByText('Bậc 1')).toBeInTheDocument()
    expect(within(inspector).getByText(/Bị chặn xoá — RESTRICT \/ NO ACTION \(1\)/)).toBeInTheDocument()
    expect(within(inspector).getByText(/Đặt NULL \/ Mặc định \(1\)/)).toBeInTheDocument()

    // Tab 2: DB ↔ Code (ORM, readers, writers, tests) -> click mở mã nguồn.
    await userEvent.click(within(inspector).getByRole('tab', { name: 'DB ↔ Code' }))
    expect(await within(inspector).findByText('Order')).toBeInTheDocument()
    expect(within(inspector).getByText('getOrder')).toBeInTheDocument()
    expect(within(inspector).getByText('createOrder')).toBeInTheDocument()
    expect(within(inspector).getByText('testCreateOrder')).toBeInTheDocument()
    await userEvent.click(within(inspector).getByRole('button', { name: /getOrder/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/services/order.ts', 28)

    // Nút Xem ở Graph nhảy đúng node_id.
    await userEvent.click(within(inspector).getByRole('button', { name: 'Xem ở Graph' }))
    expect(onOpenNode).toHaveBeenCalledWith('db/schema.sql::orders#table')

    // Tab 3: Chẩn đoán Schema (mặc định lọc theo bảng -> chuyển sang Tất cả để xem đủ 2 chẩn đoán).
    await userEvent.click(within(inspector).getByRole('tab', { name: /Chẩn đoán/ }))
    expect(within(inspector).getByText('Chuỗi ON DELETE CASCADE sâu từ public.orders')).toBeInTheDocument()
    expect(within(inspector).queryByText('Khoá ngoại billing.invoices.order_id thiếu chỉ mục')).toBeNull()
    await userEvent.click(within(inspector).getByRole('button', { name: 'Tất cả (2)' }))
    // Chỉ nhóm nặng nhất mở sẵn; nhóm thiếu chỉ mục có thể đang gập.
    const indexGroup = within(inspector).getByRole('button', { name: /Khoá ngoại thiếu chỉ mục/ })
    if (indexGroup.getAttribute('aria-expanded') === 'false') await userEvent.click(indexGroup)
    expect(within(inspector).getByText('Khoá ngoại billing.invoices.order_id thiếu chỉ mục')).toBeInTheDocument()

    // Lọc schema & tìm kiếm bảng/cột (đóng inspector trước để kiểm tra rõ trên canvas).
    await userEvent.click(within(inspector).getByRole('button', { name: 'Đóng chi tiết bảng' }))
    await userEvent.click(screen.getByRole('button', { name: 'billing (1)' }))
    await waitFor(() => expect(document.querySelector('[data-table-id="db:public.orders"]')).toBeNull())
    expect(document.querySelector('[data-table-id="db:billing.invoices"]')).not.toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Tất cả (3)' }))
    await waitFor(() => expect(document.querySelector('[data-table-id="db:public.orders"]')).not.toBeNull())

    // Tìm kiếm theo tên cột (`issued_at` chỉ thuộc billing.invoices).
    const searchInput = screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' })
    await userEvent.type(searchInput, 'issued_at')
    await waitFor(() => expect(document.querySelector('[data-table-id="db:public.orders"]')).toBeNull())
    expect(document.querySelector('[data-table-id="db:billing.invoices"]')).not.toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Xoá từ khoá tìm kiếm' }))
    await waitFor(() => expect(document.querySelector('[data-table-id="db:public.orders"]')).not.toBeNull())

    // Menu Xuất sơ đồ -> xuất HTML ở chế độ Diagram Paper (theme: 'light') và hiện toast đường dẫn.
    await userEvent.click(screen.getByRole('button', { name: 'Xuất' }))
    await userEvent.click(screen.getByRole('menuitem', { name: /HTML độc lập/ }))
    await waitFor(() => expect(exportFn).toHaveBeenCalledWith('p1', { format: 'html', theme: 'light', lang: 'vi' }))
    expect(await screen.findByText('Đã xuất sơ đồ HTML')).toBeInTheDocument()
    expect(screen.getByText('/Đồ án/xuất/demo-db-schema.html')).toBeInTheDocument()
  }, 15_000)

  it('hiển thị Zero Dead-End needs_reindex kèm nút 1-click Index lại và tự tải lại khi xong', async () => {
    const start = vi.fn(async () => ({ jobId: 'j-db' }))
    const schema = vi
      .fn<() => Promise<DbSchemaGraph>>()
      .mockResolvedValueOnce({
        status: 'needs_reindex',
        schemas: [],
        tables: [],
        relations: [],
        stats: { tables: 0, views: 0, columns: 0, foreign_keys: 0, cascade_edges: 0, sources_detected: [] }
      })
      .mockResolvedValueOnce(READY_SCHEMA)

    const { emit } = installNexgraph({
      database: { schema },
      index: { start }
    })

    render(
      <div style={{ width: 900, height: 600 }}>
        <DatabaseView projectId="p1" onOpenCode={() => {}} onOpenNode={() => {}} />
      </div>
    )

    const cta = await screen.findByRole('button', { name: 'Index lại để phân tích Database Schema' })
    await userEvent.click(cta)
    expect(start).toHaveBeenCalledWith('p1', { force: true })

    act(() => {
      emit({ type: 'graph_updated', project_id: 'p1', reason: 'index' } as never)
    })

    expect(await screen.findByText('public.orders')).toBeInTheDocument()
  })

  it('hiển thị trạng thái trống (empty) nêu rõ các nguồn DB được hỗ trợ', async () => {
    installNexgraph({
      database: {
        schema: vi.fn(async () => ({
          status: 'empty' as const,
          schemas: [],
          tables: [],
          relations: [],
          stats: { tables: 0, views: 0, columns: 0, foreign_keys: 0, cascade_edges: 0, sources_detected: [] }
        }))
      }
    })

    render(
      <div style={{ width: 900, height: 600 }}>
        <DatabaseView projectId="p1" onOpenCode={() => {}} onOpenNode={() => {}} />
      </div>
    )

    expect(await screen.findByText('Chưa phát hiện bảng cơ sở dữ liệu trong dự án')).toBeInTheDocument()
    expect(screen.getByText('Prisma')).toBeInTheDocument()
    expect(screen.getByText('Mongoose')).toBeInTheDocument()
    expect(screen.getByText('Drift / sqflite')).toBeInTheDocument()
    expect(screen.getByText('SQLite')).toBeInTheDocument()
  })
})
