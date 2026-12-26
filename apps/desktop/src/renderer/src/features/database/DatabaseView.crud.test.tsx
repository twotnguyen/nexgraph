// @vitest-environment jsdom

import type {
  DbColumn,
  DbCrudCell,
  DbCrudMatrix,
  DbCrudOp,
  DbCrudRow,
  DbCrudTable,
  DbSchemaGraph,
  DbTable,
  DbTableUsage
} from '@nexgraph/contracts/db-types'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../test-utils'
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
  localStorage.clear()
})

function col(table: string, name: string, order: number): DbColumn {
  return {
    id: `db:${table}.${name}`,
    name,
    data_type: 'text',
    is_pk: name === 'id',
    is_fk: false,
    is_unique: false,
    is_nullable: name !== 'id',
    default_value: null,
    order
  }
}

function tbl(fullName: string): DbTable {
  const [schema, name] = fullName.split('.')
  return {
    id: `db:${fullName}`,
    node_id: null,
    schema,
    name,
    full_name: fullName,
    kind: 'table',
    source: 'sql',
    file: 'db/schema.sql',
    line_start: 1,
    line_end: 4,
    description: null,
    columns: [col(fullName, 'id', 0)],
    indexes: [],
    has_cascade_in: false
  }
}

const User = tbl('public.User')
const Order = tbl('public.Order')
const Tag = tbl('public.Tag')
const OrderTag = tbl('public.OrderTag')

const SCHEMA: DbSchemaGraph = {
  status: 'ready',
  schemas: ['public'],
  tables: [User, Order, Tag, OrderTag],
  relations: [],
  stats: { tables: 4, views: 0, columns: 4, foreign_keys: 0, cascade_edges: 0, sources_detected: ['sql'] }
}

function ct(name: string, covered: boolean): DbCrudTable {
  return { id: `db:public.${name}`, label: name, full_name: `public.${name}`, schema: 'public', kind: 'table', covered }
}

function cell(ops: DbCrudOp[], file: string, line: number, over: Partial<DbCrudCell> = {}): DbCrudCell {
  return {
    ops,
    confidence: 'INFERRED',
    score: 0.8,
    ref_count: 1,
    refs: [{ file, line, op: ops.join('') }],
    ...over
  }
}

function row(id: string, kind: string, label: string, file: string | null, cells: Record<string, DbCrudCell>, members = 1): DbCrudRow {
  return { id, kind, label, file, line: null, block: null, members, cells }
}

const STATS = { tables: 4, tables_covered: 2, rows: 2, cells: 3, reads: 2, writes: 1, unclassified_writes: 0, test_refs_skipped: 0 }

const BY_FILE: DbCrudMatrix = {
  status: 'ready',
  group: 'file',
  tables: [ct('User', true), ct('Order', true), ct('Tag', false), ct('OrderTag', false)],
  rows: [
    row(
      'file:src/orders/orders.service.ts',
      'file',
      'src/orders/orders.service.ts',
      'src/orders/orders.service.ts',
      {
        'db:public.Order': {
          ...cell(['C', 'U'], 'src/orders/orders.service.ts', 9),
          ref_count: 3,
          refs: [
            { file: 'src/orders/orders.service.ts', line: 9, op: 'C' },
            { file: 'src/orders/orders.service.ts', line: 21, op: 'U' }
          ]
        },
        'db:public.User': cell(['R'], 'src/orders/orders.service.ts', 4)
      },
      3
    ),
    row('file:src/users/users.service.ts', 'file', 'src/users/users.service.ts', 'src/users/users.service.ts', {
      'db:public.User': cell(['R'], 'src/users/users.service.ts', 7),
      'db:public.Order': cell(['W'], 'src/users/users.service.ts', 12, { score: 0.5 })
    })
  ],
  truncated: false,
  stats: STATS
}

const BY_FUNCTION: DbCrudMatrix = {
  ...BY_FILE,
  group: 'function',
  rows: [
    row('fn:place', 'method', 'place', 'src/orders/orders.service.ts', { 'db:public.Order': cell(['C'], 'src/orders/orders.service.ts', 9) }),
    row('fn:list', 'method', 'list', 'src/orders/orders.service.ts', { 'db:public.Order': cell(['R'], 'src/orders/orders.service.ts', 4) })
  ]
}

function usage(table: DbTable): DbTableUsage {
  return { table, orm_models: [], readers: [], writers: [], tests: [], delete_impact: { cascades_to: [], blocked_by: [], nullifies: [] } }
}

function mount(matrix: DbCrudMatrix | ((group?: string) => DbCrudMatrix) | Error = BY_FILE, onOpenCode = vi.fn()) {
  localStorage.setItem('nexgraph.db.mode:p1', 'crud')
  const database = {
    schema: vi.fn(async () => SCHEMA),
    diagnostics: vi.fn(async () => []),
    tableUsage: vi.fn(async (_pid: string, tableId: string) => usage(SCHEMA.tables.find((t) => t.id === tableId) ?? User)),
    crudMatrix: vi.fn(async (_pid: string, group?: string) => {
      if (matrix instanceof Error) throw matrix
      return typeof matrix === 'function' ? matrix(group) : matrix
    })
  }
  installNexgraph({ database })
  render(
    <div style={{ width: 1100, height: 700 }}>
      <DatabaseView projectId="p1" onOpenCode={onOpenCode} onOpenNode={() => {}} />
    </div>
  )
  return { database, onOpenCode }
}

async function table(): Promise<HTMLElement> {
  return screen.findByRole('table', { name: /Ma trận CRUD/ })
}

describe('DatabaseView: Ma trận CRUD', () => {
  it('chỉ có cột cho bảng có mã truy cập; mỗi ô có chữ cái thao tác và nhãn đọc được bằng lời', async () => {
    const { database } = mount()
    const matrix = await table()
    expect(database.crudMatrix).toHaveBeenCalledWith('p1', 'file')

    const headers = within(matrix).getAllByRole('columnheader').map((h) => h.textContent)
    expect(headers).toEqual(['Tệp', 'User', 'Order'])

    const ordersRow = within(matrix).getByRole('row', { name: /orders\.service\.ts/ })
    // Ghi mà dòng mã nói rõ loại thì có chữ cái cụ thể; hiển thị cách nhau bằng dấu cách.
    expect(within(ordersRow).getByRole('button', { name: 'src/orders/orders.service.ts ghi vào Order: Tạo, Sửa' })).toHaveTextContent('C U')
    expect(within(ordersRow).getByRole('button', { name: 'src/orders/orders.service.ts đọc User: Đọc' })).toHaveTextContent('R')
    expect(within(ordersRow).getByText('3 hàm')).toBeInTheDocument()
    expect(screen.getByText(/2 hàng · 2 bảng có mã truy cập · 3 ô/)).toBeInTheDocument()
    expect(screen.getByText(/2 bảng chưa có mã truy cập/)).toBeInTheDocument()
  })

  it('bấm một ô hiện đúng dòng mã bằng chứng và mở tệp tại dòng đó', async () => {
    const { onOpenCode } = mount()
    const matrix = await table()
    const user = userEvent.setup()
    await user.click(within(matrix).getByRole('button', { name: 'src/orders/orders.service.ts ghi vào Order: Tạo, Sửa' }))

    const detail = screen.getByRole('region', { name: 'Dòng mã tạo nên ô đang chọn' })
    expect(within(detail).getByText(/Tạo/)).toBeInTheDocument()
    expect(within(detail).getByText('Còn 1 dòng nữa không hiện ở đây.')).toBeInTheDocument()
    await user.click(within(detail).getByRole('button', { name: 'src/orders/orders.service.ts:21' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/orders/orders.service.ts', 21)

    // Bấm lại cùng ô thì đóng chi tiết.
    await user.click(within(matrix).getByRole('button', { name: 'src/orders/orders.service.ts ghi vào Order: Tạo, Sửa' }))
    expect(screen.queryByRole('region', { name: 'Dòng mã tạo nên ô đang chọn' })).toBeNull()
  })

  it('chi tiết ô nằm cạnh vùng cuộn của ma trận và Esc hoặc nút đóng tắt nó', async () => {
    mount()
    const matrix = await table()
    const user = userEvent.setup()
    const open = () => user.click(within(matrix).getByRole('button', { name: 'src/users/users.service.ts đọc User: Đọc' }))

    await open()
    const detail = screen.getByRole('region', { name: 'Dòng mã tạo nên ô đang chọn' })
    expect(detail.closest('.db-crud-scroll')).toBeNull()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('region', { name: 'Dòng mã tạo nên ô đang chọn' })).toBeNull()

    await open()
    await user.click(screen.getByRole('button', { name: 'Đóng chi tiết ô' }))
    expect(screen.queryByRole('region', { name: 'Dòng mã tạo nên ô đang chọn' })).toBeNull()
  })

  it('cột hàng chỉ hiện tên tệp, đường dẫn đầy đủ nằm ở tooltip', async () => {
    mount()
    const matrix = await table()
    const head = within(matrix).getByRole('rowheader', { name: /orders\.service\.ts/ })
    expect(head).toHaveTextContent('orders.service.ts')
    expect(head).not.toHaveTextContent('src/orders')
    expect(head.querySelector('[title*="src/orders/orders.service.ts"]') ?? head.closest('[title*="src/orders/orders.service.ts"]')).not.toBeNull()
  })

  it('Xoay trục đưa bảng thành hàng và tệp thành cột, ô giữ nguyên thao tác', async () => {
    mount()
    let matrix = await table()
    await userEvent.click(screen.getByRole('button', { name: 'Xoay trục' }))
    matrix = await table()
    const columns = within(matrix).getAllByRole('columnheader').map((h) => h.textContent ?? '')
    expect(columns.some((text) => text.includes('orders.service.ts'))).toBe(true)
    expect(columns.some((text) => text.includes('users.service.ts'))).toBe(true)
    const orderRow = within(matrix).getByRole('row', { name: /Order/ })
    expect(within(orderRow).getByRole('button', { name: 'src/orders/orders.service.ts ghi vào Order: Tạo, Sửa' })).toHaveTextContent('C U')
  })

  it('ghi không phân loại được hiện W kèm dấu "~" khi chỉ khớp theo tên, không bị đoán thành C/U/D', async () => {
    mount()
    const matrix = await table()
    const w = within(matrix).getByRole('button', { name: 'src/users/users.service.ts ghi vào Order: Ghi chung (chưa phân loại được) (suy ra từ tên, chắc chắn thấp)' })
    expect(w).toHaveTextContent('W~')
    expect(w.className).toContain('is-weak')
    expect(screen.getByRole('contentinfo', { name: 'Chú giải ma trận CRUD' })).toHaveTextContent('Suy ra từ tên, chắc chắn thấp')
  })

  it('đổi cách gộp hàng tải lại đúng nhóm; menu Xuất có CSV và xuất theo nhóm đang xem', async () => {
    const { database } = mount((group) => (group === 'function' ? BY_FUNCTION : BY_FILE))
    await table()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Hàm' }))
    await waitFor(() => expect(database.crudMatrix).toHaveBeenLastCalledWith('p1', 'function'))
    const matrix = await screen.findByRole('rowheader', { name: /place/ })
    expect(matrix).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Hàm' })).toHaveAttribute('aria-pressed', 'true')

    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    await user.click(screen.getByRole('menuitem', { name: /Ma trận CRUD \(bảng tính\)/ }))
    const exportMock = (window.nexgraph.database.export as unknown as ReturnType<typeof vi.fn>)
    await waitFor(() => expect(exportMock).toHaveBeenCalled())
    expect(exportMock.mock.calls[0][1]).toMatchObject({ format: 'csv', group: 'function' })
    expect(await screen.findByText('Đã xuất ma trận CRUD (CSV)')).toBeInTheDocument()
  })

  it('"Hiện cả bảng chưa có mã truy cập" thêm cột của bảng chưa phủ', async () => {
    mount()
    const matrix = await table()
    expect(within(matrix).queryByRole('button', { name: 'Tag' })).toBeNull()
    const user = userEvent.setup()
    await user.click(screen.getByRole('checkbox', { name: 'Hiện cả bảng chưa có mã truy cập' }))
    expect(within(matrix).getByRole('button', { name: 'Tag' })).toBeInTheDocument()
    expect(within(matrix).getByRole('button', { name: 'OrderTag' })).toBeInTheDocument()
  })

  it('ô tìm kiếm của toolbar thu gọn cột; bấm tên bảng mở Inspector', async () => {
    const { database } = mount()
    const matrix = await table()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), { target: { value: 'User' } })
    await waitFor(() => expect(within(matrix).queryByRole('button', { name: 'Order' })).toBeNull())
    expect(within(matrix).getByRole('button', { name: 'User' })).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(within(matrix).getByRole('button', { name: 'User' }))
    await waitFor(() => expect(document.querySelector('.db-inspector')).not.toBeNull())
    expect(database.tableUsage).toHaveBeenCalledWith('p1', 'db:public.User')
  })

  it('chưa có mã nào đọc/ghi bảng thì giải thích vì sao và gợi ý lập chỉ mục lại', async () => {
    mount({ ...BY_FILE, status: 'empty', rows: [], tables: BY_FILE.tables.map((t) => ({ ...t, covered: false })), stats: { ...STATS, tables_covered: 0, rows: 0, cells: 0 } })
    expect(await screen.findByText('Chưa có mã nguồn nào đọc hoặc ghi các bảng này')).toBeInTheDocument()
    expect(screen.getByText(/lập chỉ mục lại dự án/)).toBeInTheDocument()
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('lỗi tải hiện thông báo và nút thử lại gọi engine lần nữa', async () => {
    const { database } = mount(new Error('engine lỗi'))
    expect(await screen.findByRole('alert')).toHaveTextContent('engine lỗi')
    database.crudMatrix.mockImplementation(async () => BY_FILE)
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    await table()
    expect(database.crudMatrix).toHaveBeenCalledTimes(2)
  })

  it('vượt 200 hàng thì chỉ vẽ 200 và nói rõ còn ẩn bao nhiêu; engine cắt hàng thì có thông báo riêng', async () => {
    const many: DbCrudRow[] = Array.from({ length: 250 }, (_, i) =>
      row(`file:f${i}`, 'file', `src/f${String(i).padStart(3, '0')}.ts`, `src/f${i}.ts`, { 'db:public.Order': cell(['R'], `src/f${i}.ts`, 1) })
    )
    mount({ ...BY_FILE, rows: many, truncated: true, stats: { ...STATS, rows: 250 } })
    const matrix = await table()
    expect(within(matrix).getAllByRole('rowheader')).toHaveLength(200)
    expect(screen.getByText(/Đang hiện 200\/250 hàng và 2\/2 cột/)).toBeInTheDocument()
    expect(screen.getByText(/Engine chỉ trả phần đầu của ma trận/)).toBeInTheDocument()
  })

  it('báo số thao tác ghi chưa phân loại và số liên kết từ mã kiểm thử bị bỏ qua', async () => {
    mount({ ...BY_FILE, stats: { ...STATS, unclassified_writes: 2, test_refs_skipped: 5 } })
    await table()
    expect(screen.getByText(/2 thao tác ghi chưa phân loại được nên hiện là W/)).toBeInTheDocument()
    expect(screen.getByText(/đã bỏ qua 5 liên kết từ mã kiểm thử/)).toBeInTheDocument()
  })

  it('không có ô nào chạm bảng đang hiện (lọc quá chặt) thì có nút xoá bộ lọc', async () => {
    mount()
    await table()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), { target: { value: 'khong-co-bang-nay' } })
    expect(await screen.findByText('Không tìm thấy bảng hoặc cột phù hợp')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Xoá bộ lọc' }))
    await table()
  })

  it('E04: hiện cảnh báo DDL hỏng một phần không mất bảng hợp lệ và tách riêng bảng trùng tên ở khác schema', async () => {
    const publicOrders = tbl('public.orders')
    const analyticsOrders = tbl('analytics.orders')
    const auditTable = tbl('public.audit')
    const e04Schema: DbSchemaGraph = {
      status: 'ready',
      schemas: ['public', 'analytics'],
      tables: [publicOrders, analyticsOrders, auditTable],
      relations: [],
      ddl_warnings: [
        {
          file: 'db/migrations/002_broken_middle.sql',
          line: 14,
          message: 'Lỗi cú pháp gần CREATE TABL broken_stmt',
          partial_recovered: true
        }
      ],
      stats: { tables: 3, views: 0, columns: 3, foreign_keys: 0, cascade_edges: 0, sources_detected: ['sql'] }
    }
    const e04Matrix: DbCrudMatrix = {
      status: 'ready',
      group: 'file',
      tables: [
        { id: 'db:public.orders', label: 'orders', full_name: 'public.orders', schema: 'public', kind: 'table', covered: true },
        { id: 'db:analytics.orders', label: 'orders', full_name: 'analytics.orders', schema: 'analytics', kind: 'table', covered: true }
      ],
      rows: [
        row('file:src/orders/flowA.ts', 'file', 'src/orders/flowA.ts', 'src/orders/flowA.ts', {
          'db:public.orders': cell(['R', 'U'], 'src/orders/flowA.ts', 12)
        }),
        row('file:src/analytics/report.ts', 'file', 'src/analytics/report.ts', 'src/analytics/report.ts', {
          'db:analytics.orders': cell(['R'], 'src/analytics/report.ts', 8)
        })
      ],
      truncated: false,
      stats: { ...STATS, tables: 3, tables_covered: 2, rows: 2, cells: 2 }
    }

    localStorage.setItem('nexgraph.db.mode:p1', 'crud')
    const onOpenCode = vi.fn()
    const database = {
      schema: vi.fn(async () => e04Schema),
      diagnostics: vi.fn(async () => []),
      tableUsage: vi.fn(async (_pid: string, tableId: string) => usage(e04Schema.tables.find((t) => t.id === tableId) ?? publicOrders)),
      crudMatrix: vi.fn(async () => e04Matrix)
    }
    installNexgraph({ database })

    render(
      <div style={{ width: 1100, height: 700 }}>
        <DatabaseView projectId="p1" revision={15} onOpenCode={onOpenCode} onOpenNode={() => {}} />
      </div>
    )

    // Cảnh báo DDL hỏng một phần thu gọn mặc định (tránh bóp chiều cao ERD) và mở chi tiết khi bấm.
    const ddlSection = await screen.findByRole('region', { name: 'Cảnh báo phân tích DDL' })
    expect(ddlSection).toHaveTextContent('1 cảnh báo DDL hỏng một phần — các bảng hợp lệ vẫn được giữ nguyên')
    const toggleBtn = within(ddlSection).getByRole('button', { name: 'Xem chi tiết' })
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(toggleBtn)
    expect(ddlSection).toHaveTextContent('Giữ bảng hợp lệ')
    await userEvent.click(within(ddlSection).getByRole('button', { name: 'db/migrations/002_broken_middle.sql:14' }))
    expect(onOpenCode).toHaveBeenCalledWith('db/migrations/002_broken_middle.sql', 14)

    // Bảng trùng tên ở khác schema được tách rõ và mở đúng tableId khi bấm.
    const disambig = screen.getByRole('region', { name: 'Bảng trùng tên khác schema' })
    await userEvent.click(within(disambig).getByRole('button', { name: 'analytics.orders' }))
    await waitFor(() => expect(database.tableUsage).toHaveBeenCalledWith('p1', 'db:analytics.orders'))
  })

  it('E04: panel Hàm/Cột & SQL động phân biệt rõ đọc tĩnh vs SQL động, mở đúng cột/transaction và hỗ trợ thử lại khi lỗi', async () => {
    const publicOrders = tbl('public.orders')
    const auditTable = tbl('public.audit')
    const e04Schema: DbSchemaGraph = {
      status: 'ready',
      schemas: ['public', 'archive'],
      tables: [publicOrders, auditTable],
      relations: [],
      stats: { tables: 2, views: 0, columns: 2, foreign_keys: 0, cascade_edges: 0, sources_detected: ['sql', 'orm'] }
    }
    const fnMatrix: DbCrudMatrix = {
      status: 'ready',
      group: 'function',
      unresolved_dynamic_count: 1,
      tables: [
        { id: 'db:public.orders', label: 'orders', full_name: 'public.orders', schema: 'public', kind: 'table', covered: true },
        { id: 'db:public.audit', label: 'audit', full_name: 'public.audit', schema: 'public', kind: 'table', covered: true }
      ],
      rows: [
        row('fn:updateOrderStatus', 'function', 'updateOrderStatus', 'src/orders/orders.service.ts', {
          'db:public.orders': {
            ops: ['R', 'U'],
            confidence: 'EXTRACTED',
            score: 0.95,
            ref_count: 2,
            refs: [
              {
                file: 'src/orders/orders.service.ts',
                line: 15,
                op: 'R',
                source: 'orm',
                column: 'status',
                dynamic_sql: false,
                transaction: { id: 'tx-1', kind: 'transaction', file: 'src/orders/orders.service.ts', line_start: 10, line_end: 30 }
              },
              {
                file: 'src/orders/orders.service.ts',
                line: 22,
                op: 'U',
                source: 'sql',
                column: 'status',
                dynamic_sql: false
              }
            ]
          },
          'db:public.audit': {
            ops: ['C'],
            confidence: 'EXTRACTED',
            score: 0.9,
            ref_count: 1,
            refs: [
              {
                file: 'src/orders/orders.service.ts',
                line: 26,
                op: 'C',
                source: 'sql',
                column: 'action',
                schema_ambiguous: true,
                schema_candidates: ['public', 'archive']
              }
            ]
          }
        }),
        row('fn:runDynamicReport', 'function', 'runDynamicReport', 'src/orders/report.ts', {
          'db:public.orders': {
            ops: ['R'],
            confidence: 'AMBIGUOUS',
            score: 0.4,
            ref_count: 1,
            refs: [
              {
                file: 'src/orders/report.ts',
                line: 40,
                op: 'R',
                source: 'raw_dynamic',
                column: null,
                dynamic_sql: true
              }
            ]
          }
        })
      ],
      truncated: false,
      stats: { ...STATS, tables: 2, tables_covered: 2, rows: 2, cells: 3 }
    }

    const initialFileMatrix: DbCrudMatrix = {
      ...fnMatrix,
      group: 'file',
      rows: [
        row('file:src/orders/orders.service.ts', 'file', 'src/orders/orders.service.ts', 'src/orders/orders.service.ts', {
          'db:public.orders': cell(['R', 'U'], 'src/orders/orders.service.ts', 15),
          'db:public.audit': cell(['C'], 'src/orders/orders.service.ts', 26)
        })
      ]
    }

    localStorage.setItem('nexgraph.db.mode:p1', 'crud')
    const onOpenCode = vi.fn()
    const crudMatrix = vi
      .fn()
      .mockResolvedValueOnce(initialFileMatrix)
      .mockRejectedValueOnce(new Error('Không đọc được chi tiết E04'))
      .mockResolvedValueOnce(fnMatrix)

    installNexgraph({
      database: {
        schema: vi.fn(async () => e04Schema),
        diagnostics: vi.fn(async () => []),
        crudMatrix
      }
    })

    render(
      <div style={{ width: 1100, height: 700 }}>
        <DatabaseView projectId="p1" revision={16} onOpenCode={onOpenCode} onOpenNode={() => {}} />
      </div>
    )
    await table()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Hàm/Cột & SQL động' }))
    const e04Region = await screen.findByRole('region', { name: 'Chi tiết CRUD theo hàm, cột và SQL động' })
    expect(await within(e04Region).findByRole('alert')).toHaveTextContent('Không đọc được chi tiết E04')

    await user.click(within(e04Region).getByRole('button', { name: 'Thử lại' }))
    expect((await within(e04Region).findAllByText('updateOrderStatus')).length).toBe(3)
    expect(within(e04Region).getByText(/1 truy vấn SQL động chưa phân giải được đích tĩnh/)).toBeInTheDocument()
    expect(within(e04Region).getByText('SQL động · chưa phân giải')).toBeInTheDocument()
    expect(within(e04Region).getByText('ORM')).toBeInTheDocument()
    expect(within(e04Region).getByText('Schema mơ hồ: public, archive')).toBeInTheDocument()
    expect(within(e04Region).getAllByText('status').length).toBeGreaterThanOrEqual(2)

    // Lọc chỉ SQL động -> gồm cả truy vấn SQL động đã gắn ref và số chưa phân giải.
    await user.click(within(e04Region).getByRole('button', { name: /SQL động \(2\)/ }))
    expect(within(e04Region).getByText('runDynamicReport')).toBeInTheDocument()
    expect(within(e04Region).queryByText('updateOrderStatus')).toBeNull()

    // Bấm lại Tất cả rồi bấm transaction -> mở đúng dòng code transaction.
    await user.click(within(e04Region).getByRole('button', { name: /Tất cả \(5\)/ }))
    await user.click(within(e04Region).getByRole('button', { name: 'transaction L10' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/orders/orders.service.ts', 10, 30)
  })

  it('E04: lọc SQL động hiển thị danh sách unresolved_dynamic_queries khớp với bộ đếm cảnh báo', async () => {
    const e04Schema: DbSchemaGraph = {
      status: 'ready',
      schemas: ['public'],
      tables: [tbl('public.orders')],
      relations: [],
      stats: { tables: 1, views: 0, columns: 1, foreign_keys: 0, cascade_edges: 0, sources_detected: ['sql'] }
    }
    const fnMatrix: DbCrudMatrix = {
      status: 'ready',
      group: 'function',
      tables: [{ id: 'db:public.orders', label: 'orders', full_name: 'public.orders', schema: 'public', kind: 'table', covered: true }],
      unresolved_dynamic_count: 2,
      unresolved_dynamic_queries: [
        { file: 'backend/src/report.ts', line: 18, snippet: 'prisma.$queryRawUnsafe("SELECT * FROM " + tbl)' },
        { file: 'backend/src/admin.ts', line: 42, snippet: 'db.query(sql)' }
      ],
      rows: [
        row('fn:listOrders', 'function', 'listOrders', 'backend/src/orders.ts', {
          'db:public.orders': {
            ops: ['R'],
            confidence: 'EXTRACTED',
            score: 0.9,
            ref_count: 1,
            refs: [{ file: 'backend/src/orders.ts', line: 10, op: 'R', source: 'prisma', column: 'id' }]
          }
        })
      ],
      truncated: false,
      stats: { ...STATS, tables: 1, tables_covered: 1, rows: 1, cells: 1 }
    }

    localStorage.setItem('nexgraph.db.mode:p1', 'crud')
    const onOpenCode = vi.fn()
    installNexgraph({
      database: {
        schema: vi.fn(async () => e04Schema),
        diagnostics: vi.fn(async () => []),
        crudMatrix: vi.fn(async () => fnMatrix)
      }
    })

    render(
      <div style={{ width: 1100, height: 700 }}>
        <DatabaseView projectId="p1" revision={17} onOpenCode={onOpenCode} onOpenNode={() => {}} />
      </div>
    )
    await table()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Hàm/Cột & SQL động' }))
    const e04Region = await screen.findByRole('region', { name: 'Chi tiết CRUD theo hàm, cột và SQL động' })
    expect(within(e04Region).getByText(/2 truy vấn SQL động chưa phân giải/)).toBeInTheDocument()
    await user.click(within(e04Region).getByRole('button', { name: /SQL động \(2\)/ }))
    expect(within(e04Region).queryByText('listOrders')).toBeNull()
    await user.click(within(e04Region).getByRole('button', { name: 'backend/src/report.ts:18' }))
    expect(onOpenCode).toHaveBeenCalledWith('backend/src/report.ts', 18)
  })
})
