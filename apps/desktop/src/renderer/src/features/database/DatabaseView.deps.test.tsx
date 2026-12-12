// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type {
  DbColumn,
  DbDependencyEdge,
  DbDependencyOrder,
  DbDependencyTable,
  DbRelation,
  DbSchemaGraph,
  DbTable,
  DbTableUsage
} from '@nexgraph/contracts/db-types'
import { installNexgraph } from '../../test-utils'

// ELK chỉ còn dùng cho ERD vật lý; chạy trong jsdom bằng bố cục tất định (cùng cách với DatabaseView.test.tsx).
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

afterEach(() => {
  localStorage.clear()
  Reflect.deleteProperty(navigator, 'clipboard')
})

function col(table: string, name: string, order: number, over: Partial<DbColumn> = {}): DbColumn {
  return {
    id: `db:${table}.${name}`,
    name,
    data_type: 'text',
    is_pk: false,
    is_fk: false,
    is_unique: false,
    is_nullable: true,
    default_value: null,
    order,
    ...over
  }
}

function tbl(fullName: string, cols: (t: string) => DbColumn[]): DbTable {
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
    columns: cols(fullName),
    indexes: [],
    has_cascade_in: false
  }
}

function rel(source: string, column: string, target: string, onDelete: DbRelation['on_delete'] = 'RESTRICT'): DbRelation {
  return {
    id: `fk:${source}.${column}->${target}.id`,
    source_table_id: `db:${source}`,
    source_column_id: `db:${source}.${column}`,
    source_column_name: column,
    target_table_id: `db:${target}`,
    target_column_id: `db:${target}.id`,
    target_column_name: 'id',
    constraint_name: null,
    on_delete: onDelete,
    on_update: 'NO ACTION',
    file: 'db/schema.sql',
    line: 2
  }
}

const User = tbl('public.User', (t) => [col(t, 'id', 0, { is_pk: true, is_nullable: false }), col(t, 'email', 1)])
const Order = tbl('public.Order', (t) => [col(t, 'id', 0, { is_pk: true, is_nullable: false }), col(t, 'userID', 1, { is_fk: true, is_nullable: false })])
const Tag = tbl('public.Tag', (t) => [col(t, 'id', 0, { is_pk: true, is_nullable: false })])
const OrderTag = tbl('public.OrderTag', (t) => [col(t, 'orderID', 0, { is_fk: true, is_nullable: false }), col(t, 'tagID', 1, { is_fk: true, is_nullable: false })])

const SCHEMA: DbSchemaGraph = {
  status: 'ready',
  schemas: ['public'],
  tables: [User, Order, Tag, OrderTag],
  relations: [rel('public.Order', 'userID', 'public.User'), rel('public.OrderTag', 'orderID', 'public.Order', 'CASCADE'), rel('public.OrderTag', 'tagID', 'public.Tag', 'CASCADE')],
  stats: { tables: 4, views: 0, columns: 6, foreign_keys: 3, cascade_edges: 2, sources_detected: ['sql'] }
}

function depTable(name: string, rank: number, fanIn: number, fanOut: number, over: Partial<DbDependencyTable> = {}): DbDependencyTable {
  return {
    id: `db:public.${name}`,
    label: name,
    schema: 'public',
    full_name: `public.${name}`,
    kind: 'table',
    rank,
    fan_in: fanIn,
    fan_out: fanOut,
    in_cycle: false,
    cycle: null,
    self_reference: false,
    ...over
  }
}

function depEdge(from: string, to: string, columns: string[], over: Partial<DbDependencyEdge> = {}): DbDependencyEdge {
  return { id: `dep:db:public.${from}>db:public.${to}`, from: `db:public.${from}`, to: `db:public.${to}`, columns, on_delete: ['RESTRICT'], in_cycle: false, ...over }
}

const ORDER: DbDependencyOrder = {
  status: 'ready',
  tables: [depTable('Tag', 0, 1, 0), depTable('User', 0, 1, 0), depTable('Order', 1, 1, 1), depTable('OrderTag', 2, 0, 2)],
  edges: [depEdge('Order', 'User', ['userID']), depEdge('OrderTag', 'Order', ['orderID'], { on_delete: ['CASCADE'] }), depEdge('OrderTag', 'Tag', ['tagID'], { on_delete: ['CASCADE'] })],
  ranks: [['db:public.Tag', 'db:public.User'], ['db:public.Order'], ['db:public.OrderTag']],
  create_order: ['db:public.Tag', 'db:public.User', 'db:public.Order', 'db:public.OrderTag'],
  drop_order: ['db:public.OrderTag', 'db:public.Order', 'db:public.Tag', 'db:public.User'],
  cycles: [],
  stats: { tables: 4, edges: 3, ranks: 3, cycles: 0, self_references: 0, views_skipped: 0 }
}

function cycleOrder(): DbDependencyOrder {
  const a = depTable('cycle_a', 0, 1, 1, { in_cycle: true, cycle: 0 })
  const b = depTable('cycle_b', 0, 1, 1, { in_cycle: true, cycle: 0 })
  return {
    status: 'ready',
    tables: [a, b],
    edges: [depEdge('cycle_a', 'cycle_b', ['b_id'], { in_cycle: true }), depEdge('cycle_b', 'cycle_a', ['a_id'], { in_cycle: true })],
    ranks: [[a.id, b.id]],
    create_order: [a.id, b.id],
    drop_order: [a.id, b.id],
    cycles: [[a.id, b.id]],
    stats: { tables: 2, edges: 2, ranks: 1, cycles: 1, self_references: 0, views_skipped: 0 }
  }
}

function usage(table: DbTable, impact: Partial<DbTableUsage['delete_impact']>): DbTableUsage {
  return { table, orm_models: [], readers: [], writers: [], tests: [], delete_impact: { cascades_to: [], blocked_by: [], nullifies: [], ...impact } }
}

const ORDER_USAGE = usage(Order, {
  cascades_to: [{ table_id: 'db:public.OrderTag', full_name: 'public.OrderTag', via_column: 'orderID', depth: 1, parent_id: 'db:public.Order', on_delete: 'CASCADE' }]
})

function mount(mode: string | null, over: Record<string, unknown> = {}) {
  if (mode) localStorage.setItem('nexgraph.db.mode:p1', mode)
  const database = {
    schema: vi.fn(async () => SCHEMA),
    diagnostics: vi.fn(async () => []),
    dependencyOrder: vi.fn(async () => ORDER),
    tableUsage: vi.fn(async (_pid: string, tableId: string) => (tableId === 'db:public.Order' ? ORDER_USAGE : usage(Tag, {}))),
    ...over
  }
  installNexgraph({ database })
  render(
    <div style={{ width: 1100, height: 700 }}>
      <DatabaseView projectId="p1" onOpenCode={() => {}} onOpenNode={() => {}} />
    </div>
  )
  return database
}

/** Chờ bảng hiện trên sơ đồ: React Flow dựng nút sau lượt render đầu của chế độ. */
async function findNode(name: string): Promise<HTMLElement> {
  return waitFor(() => {
    const el = document.querySelector<HTMLElement>(`.db-dep-node[data-table-id="db:public.${name}"]`)
    if (!el) throw new Error(`không thấy bảng ${name} trên sơ đồ`)
    return el
  })
}

/** Chờ sơ đồ có đúng số bảng và số dải mong đợi. */
async function expectDiagram(tables: number, bands: number): Promise<void> {
  await waitFor(() => {
    expect(document.querySelectorAll('.db-dep-node')).toHaveLength(tables)
    expect(document.querySelectorAll('.db-dep-band')).toHaveLength(bands)
  })
}

function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
}

describe('DatabaseView: Phụ thuộc và thứ tự', () => {
  it('vẽ mỗi hạng một dải, bảng nằm đúng dải của hạng và có huy hiệu số bảng phụ thuộc', async () => {
    const database = mount('dependency')
    expect(await screen.findByText(/4 bảng · 3 hạng · 0 vòng khoá ngoại/)).toBeInTheDocument()
    expect(database.dependencyOrder).toHaveBeenCalledTimes(1)
    expect(database.dependencyOrder).toHaveBeenCalledWith('p1')

    await expectDiagram(4, 3)
    const ranks = [...document.querySelectorAll('.db-dep-band')].map((b) => b.getAttribute('data-rank'))
    expect(ranks).toEqual(['0', '1', '2'])
    expect(document.querySelector('.db-dep-band[data-rank="0"]')?.textContent).toBe('Hạng 0tạo trước')
    expect((await findNode('User')).getAttribute('data-rank')).toBe('0')
    const order = await findNode('Order')
    expect(order.getAttribute('data-rank')).toBe('1')
    expect((await findNode('OrderTag')).getAttribute('data-rank')).toBe('2')
    expect(within(order).getByText('1 in')).toBeInTheDocument()
    expect(within(await findNode('OrderTag')).queryByText(/ in$/)).toBeNull()
    expect(screen.getByRole('contentinfo', { name: 'Chú giải phụ thuộc và thứ tự' })).toBeInTheDocument()
  })

  it('có danh sách thứ tự tạo bảng bằng nút để dùng không cần sơ đồ', async () => {
    mount('dependency')
    await screen.findByText(/4 bảng · 3 hạng/)
    const items = [...document.querySelectorAll('.db-dep-list li')]
    expect(items.map((li) => li.querySelector('button')?.textContent)).toEqual(['Tag', 'User', 'Order', 'OrderTag'])
    expect(items[3].textContent).toContain('Hạng 2')
  })

  it('bấm bảng mở Inspector và hiện hạng, số bảng phụ thuộc; "Xem trong ERD vật lý" chuyển sang ERD với bảng đó đang chọn', async () => {
    mount('dependency')
    await screen.findByText(/4 bảng · 3 hạng/)
    fireEvent.click(await findNode('Order'))
    await waitFor(() => expect(document.querySelector('.db-inspector')).not.toBeNull())
    const summary = document.querySelector('.db-dep-selected')
    expect(summary?.textContent).toContain('Order')
    expect(summary?.textContent).toContain('Hạng 1')
    expect(summary?.textContent).toContain('1 bảng phụ thuộc vào bảng này')
    expect(summary?.textContent).toContain('Phụ thuộc 1 bảng')

    await userEvent.click(screen.getByRole('button', { name: 'Xem trong ERD vật lý' }))
    expect(await screen.findByRole('tab', { name: 'ERD vật lý', selected: true })).toBeInTheDocument()
    expect(await screen.findByText('public.User')).toBeInTheDocument()
    expect(document.querySelector('.db-inspector')).not.toBeNull()
  })

  it('nháy đúp bảng cũng nhảy sang ERD vật lý', async () => {
    mount('dependency')
    await screen.findByText(/4 bảng · 3 hạng/)
    fireEvent.doubleClick(await findNode('Tag'))
    expect(await screen.findByRole('tab', { name: 'ERD vật lý', selected: true })).toBeInTheDocument()
  })

  it('sao chép thứ tự tạo và thứ tự xoá bằng văn bản đánh số, báo số bảng đã sao chép', async () => {
    const writeText = vi.fn(async (_text: string) => {})
    stubClipboard(writeText)
    mount('dependency')
    await screen.findByText(/4 bảng · 3 hạng/)

    await userEvent.click(screen.getByRole('button', { name: 'Sao chép thứ tự tạo' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    expect(writeText.mock.calls[0]).toEqual(['Thứ tự tạo bảng (bảng cha trước)\n1. Tag\n2. User\n3. Order\n4. OrderTag'])
    expect(await screen.findByText('Đã sao chép 4 bảng')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Sao chép thứ tự xoá' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2))
    expect(writeText.mock.calls[1]).toEqual(['Thứ tự xoá bảng (bảng con trước)\n1. OrderTag\n2. Order\n3. Tag\n4. User'])
  })

  it('sao chép thất bại thì báo lỗi bằng thông báo, không im lặng', async () => {
    stubClipboard(vi.fn(async () => Promise.reject(new Error('clipboard bị chặn'))))
    mount('dependency')
    await screen.findByText(/4 bảng · 3 hạng/)
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép thứ tự tạo' }))
    expect(await screen.findByText(/clipboard bị chặn/)).toBeInTheDocument()
  })

  it('có vòng khoá ngoại thì báo rõ các bảng trong vòng và cách xử lý bằng ALTER TABLE', async () => {
    mount('dependency', { dependencyOrder: vi.fn(async () => cycleOrder()) })
    const summary = await screen.findByText(/Có 1 vòng khoá ngoại/)
    expect(summary.tagName).toBe('SUMMARY')
    expect(summary.textContent).toContain('cycle_a → cycle_b → cycle_a')
    // Thu gọn thành một dòng; cách xử lý nằm trong phần mở ra của cùng khối.
    const details = summary.closest('details')
    expect(details?.open).toBe(false)
    expect(details?.textContent).toContain('ALTER TABLE')
    expect(screen.getByText(/2 bảng · 1 hạng · 1 vòng khoá ngoại/)).toBeInTheDocument()
    expect((await findNode('cycle_a')).classList.contains('is-cycle')).toBe(true)
    expect((await findNode('cycle_b')).classList.contains('is-cycle')).toBe(true)
  })

  it('không có khoá ngoại thì nói rõ vì sao mọi bảng ở hạng 0', async () => {
    const flat: DbDependencyOrder = {
      ...ORDER,
      tables: [depTable('Tag', 0, 0, 0), depTable('User', 0, 0, 0)],
      edges: [],
      ranks: [['db:public.Tag', 'db:public.User']],
      create_order: ['db:public.Tag', 'db:public.User'],
      drop_order: ['db:public.Tag', 'db:public.User'],
      stats: { tables: 2, edges: 0, ranks: 1, cycles: 0, self_references: 0, views_skipped: 0 }
    }
    mount('dependency', { dependencyOrder: vi.fn(async () => flat) })
    expect(await screen.findByText('Chưa có khoá ngoại giữa các bảng nên mọi bảng đều ở hạng 0.')).toBeInTheDocument()
    await expectDiagram(2, 1)
  })

  it('vượt 150 bảng thì chỉ vẽ 150 và báo số đang hiện', async () => {
    const many = Array.from({ length: 151 }, (_, i) => depTable(`T${String(i).padStart(3, '0')}`, 0, 0, 0))
    const big: DbDependencyOrder = {
      status: 'ready',
      tables: many,
      edges: [],
      ranks: [many.map((t) => t.id)],
      create_order: many.map((t) => t.id),
      drop_order: many.map((t) => t.id),
      cycles: [],
      stats: { tables: 151, edges: 0, ranks: 1, cycles: 0, self_references: 0, views_skipped: 0 }
    }
    mount('dependency', { dependencyOrder: vi.fn(async () => big) })
    expect(await screen.findByText(/Đang hiện 150\/151 bảng/)).toBeInTheDocument()
    await expectDiagram(150, 1)
  })

  it('tìm không ra bảng nào thì hiện trạng thái trống với nút Xoá bộ lọc', async () => {
    mount('dependency')
    await screen.findByText(/4 bảng · 3 hạng/)
    await userEvent.type(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), 'không-có-bảng-này')
    expect(await screen.findByText('Không tìm thấy bảng hoặc cột phù hợp')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Xoá bộ lọc' }))
    await expectDiagram(4, 3)
  })

  it('lỗi tải hiện thông báo kèm Thử lại và phục hồi khi gọi lại thành công', async () => {
    const dependencyOrder = vi.fn().mockRejectedValueOnce(new Error('engine down')).mockResolvedValue(ORDER)
    mount('dependency', { dependencyOrder })
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(await screen.findByText(/4 bảng · 3 hạng/)).toBeInTheDocument()
    expect(dependencyOrder).toHaveBeenCalledTimes(2)
  })
})

describe('DatabaseView: Xoá dây chuyền', () => {
  it('chọn sẵn bảng được nhiều bảng khác trỏ tới nhất, dựng cây theo ON DELETE và nêu kết luận', async () => {
    const database = mount('cascade')
    expect(await screen.findByText('Kết luận: xoá được; kéo theo xoá bản ghi ở OrderTag.')).toBeInTheDocument()
    expect(database.tableUsage).toHaveBeenCalledWith('p1', 'db:public.Order')
    expect(screen.getByRole('combobox', { name: 'Bảng gốc' })).toHaveValue('db:public.Order')

    const tree = screen.getByRole('group', { name: 'Cây xoá dây chuyền của Order' })
    expect(within(tree).getByText('Xoá 1 bản ghi Order')).toBeInTheDocument()
    const item = tree.querySelector('.db-cascade-item')
    expect(item?.getAttribute('data-action')).toBe('cascade')
    expect(item?.querySelector('.db-cascade-tag')?.textContent).toBe('CASCADE')
    expect(item?.querySelector('.db-cascade-target')?.textContent).toBe('OrderTag.orderID')
    expect(screen.getByText('Xoá theo (CASCADE): 1')).toBeInTheDocument()
    expect(screen.getByText('Chặn xoá: 0')).toBeInTheDocument()
    expect(database.dependencyOrder).not.toHaveBeenCalled()
  })

  it('đổi bảng gốc thì tải lại mô phỏng; bảng không ai trỏ tới nói rõ xoá không ảnh hưởng nơi khác', async () => {
    const database = mount('cascade')
    await screen.findByText(/kéo theo xoá bản ghi ở OrderTag/)
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Bảng gốc' }), 'db:public.Tag')
    expect(await screen.findByText('Kết luận: xoá được; không ảnh hưởng bảng nào khác.')).toBeInTheDocument()
    expect(database.tableUsage).toHaveBeenLastCalledWith('p1', 'db:public.Tag')
    expect(screen.getByText('Không có bảng nào tham chiếu tới bảng này, nên xoá không ảnh hưởng nơi khác.')).toBeInTheDocument()
  })

  it('RESTRICT hiện ✕ và chữ "chặn xoá" (không chỉ màu) và kết luận là không xoá được', async () => {
    const blocked = usage(Order, {
      blocked_by: [{ table_id: 'db:public.OrderTag', full_name: 'public.OrderTag', via_column: 'orderID', parent_id: 'db:public.Order', on_delete: 'RESTRICT' }],
      nullifies: [{ table_id: 'db:public.User', full_name: 'public.User', via_column: 'lastOrderID', parent_id: 'db:public.Order', on_delete: 'SET NULL' }]
    })
    mount('cascade', { tableUsage: vi.fn(async () => blocked) })
    expect(await screen.findByText('Kết luận: không xoá được khi còn bản ghi ở OrderTag tham chiếu tới.')).toBeInTheDocument()
    const items = [...document.querySelectorAll('.db-cascade-item')]
    // Thứ tự: chặn xoá trước, rồi đặt NULL.
    expect(items.map((i) => i.getAttribute('data-action'))).toEqual(['blocked', 'nullify'])
    expect(items[0].textContent).toContain('RESTRICT')
    expect(items[0].textContent).toContain('✕')
    expect(items[0].textContent).toContain('chặn xoá')
    expect(items[1].querySelector('.db-cascade-tag')?.textContent).toBe('SET NULL')
  })

  it('bấm tên bảng con mở Inspector của bảng đó', async () => {
    mount('cascade')
    await screen.findByText(/kéo theo xoá bản ghi ở OrderTag/)
    expect(document.querySelector('.db-inspector')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'OrderTag.orderID' }))
    await waitFor(() => expect(document.querySelector('.db-inspector')).not.toBeNull())
  })

  it('nút ↳ đặt bảng con làm gốc mới và tải lại mô phỏng', async () => {
    const database = mount('cascade')
    await screen.findByText(/kéo theo xoá bản ghi ở OrderTag/)
    await userEvent.click(screen.getByRole('button', { name: 'Xem xoá dây chuyền bắt đầu từ OrderTag' }))
    await waitFor(() => expect(database.tableUsage).toHaveBeenLastCalledWith('p1', 'db:public.OrderTag'))
    expect(screen.getByRole('combobox', { name: 'Bảng gốc' })).toHaveValue('db:public.OrderTag')
  })

  it('sao chép cây thành văn bản nhánh thụt lề kèm kết luận', async () => {
    const writeText = vi.fn(async (_text: string) => {})
    stubClipboard(writeText)
    mount('cascade')
    await screen.findByText(/kéo theo xoá bản ghi ở OrderTag/)
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép cây' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const text = writeText.mock.calls[0][0]
    expect(text).toContain('Xoá 1 bản ghi Order')
    expect(text).toContain('└─ CASCADE → OrderTag.orderID')
    expect(text).toContain('Kết luận: xoá được; kéo theo xoá bản ghi ở OrderTag.')
    expect(await screen.findByText('Đã sao chép cây xoá dây chuyền')).toBeInTheDocument()
  })

  it('lỗi mô phỏng hiện thông báo kèm Thử lại và phục hồi', async () => {
    const tableUsage = vi.fn().mockRejectedValueOnce(new Error('engine down')).mockResolvedValue(ORDER_USAGE)
    mount('cascade', { tableUsage })
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(await screen.findByText(/kéo theo xoá bản ghi ở OrderTag/)).toBeInTheDocument()
    expect(tableUsage).toHaveBeenCalledTimes(2)
  })

  it('lọc hết bảng thì hiện trạng thái trống, không gọi mô phỏng', async () => {
    const database = mount('cascade')
    await screen.findByText(/kéo theo xoá bản ghi ở OrderTag/)
    const calls = database.tableUsage.mock.calls.length
    await userEvent.type(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), 'không-có-bảng-này')
    expect(await screen.findByText('Không tìm thấy bảng hoặc cột phù hợp')).toBeInTheDocument()
    expect(database.tableUsage.mock.calls.length).toBe(calls)
  })
})
