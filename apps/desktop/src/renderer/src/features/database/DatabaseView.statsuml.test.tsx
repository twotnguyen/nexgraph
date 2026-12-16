// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type {
  DbColumn,
  DbConceptualEntity,
  DbConceptualModel,
  DbDiagnostic,
  DbRelation,
  DbSchemaGraph,
  DbTable
} from '@nexgraph/contracts/db-types'
import { installNexgraph } from '../../test-utils'

// ELK chạy trong jsdom bằng bố cục tất định (cùng cách với DatabaseView.docs.test.tsx).
vi.mock('../../shared/lib/elkWorker', () => ({
  runElkLayout: async (graph: { children?: { id: string; width?: number; height?: number }[] }) => {
    let x = 24
    const children = (graph.children ?? []).map((child) => {
      const w = child.width ?? 260
      const h = child.height ?? 140
      const laid = { ...child, x, y: 24, width: w, height: h }
      x += w + 144
      return laid
    })
    return { ...graph, children }
  }
}))

// Ghi lại những gì vỏ truyền cho bộ điều khiển "Vừa đọc được" (phần phóng thật do React Flow làm, đã có test riêng).
const readable = vi.hoisted(() => ({ calls: [] as { seq: number; selectedId: string | null }[] }))
vi.mock('./ReadableTrigger', () => ({
  ReadableTrigger: (props: { seq: number; selectedId: string | null }) => {
    readable.calls.push({ seq: props.seq, selectedId: props.selectedId })
    return null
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
  readable.calls.length = 0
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

function tbl(fullName: string, cols: (t: string) => DbColumn[], over: Partial<DbTable> = {}): DbTable {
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
    has_cascade_in: false,
    ...over
  }
}

function rel(source: string, column: string, target: string): DbRelation {
  return {
    id: `fk:${source}.${column}->${target}.id`,
    source_table_id: `db:${source}`,
    source_column_id: `db:${source}.${column}`,
    source_column_name: column,
    target_table_id: `db:${target}`,
    target_column_id: `db:${target}.id`,
    target_column_name: 'id',
    constraint_name: null,
    on_delete: 'RESTRICT',
    on_update: 'NO ACTION',
    file: 'db/schema.sql',
    line: 2
  }
}

const User = tbl('public.User', (t) => [col(t, 'id', 0, { is_pk: true, data_type: 'uuid' }), col(t, 'email', 1, { data_type: 'varchar(255)' })])
const Order = tbl('public.Order', (t) => [
  col(t, 'id', 0, { is_pk: true, data_type: 'uuid' }),
  col(t, 'userID', 1, { is_fk: true, data_type: 'uuid' }),
  col(t, 'status', 2)
])
const Tag = tbl('public.Tag', (t) => [col(t, 'id', 0, { is_pk: true })])
const OrderTag = tbl('public.OrderTag', (t) => [col(t, 'orderID', 0, { is_fk: true }), col(t, 'tagID', 1, { is_fk: true })])
const Audit = tbl('public.Audit', (t) => [col(t, 'message', 0), col(t, 'at', 1)])
const VReport = tbl('public.v_report', (t) => [col(t, 'total', 0)], { kind: 'view' })

const SCHEMA: DbSchemaGraph = {
  status: 'ready',
  schemas: ['public'],
  tables: [User, Order, Tag, OrderTag, Audit, VReport],
  relations: [rel('public.Order', 'userID', 'public.User'), rel('public.OrderTag', 'orderID', 'public.Order'), rel('public.OrderTag', 'tagID', 'public.Tag')],
  stats: { tables: 5, views: 1, columns: 12, foreign_keys: 3, cascade_edges: 0, sources_detected: ['sql'] }
}

function entity(name: string, key: string[], attributes: string[]): DbConceptualEntity {
  return { id: `db:public.${name}`, label: name, schema: 'public', full_name: `public.${name}`, kind: 'table', key, attributes }
}

const CONCEPTUAL: DbConceptualModel = {
  status: 'ready',
  entities: [entity('User', ['id'], ['email']), entity('Order', ['id'], ['status']), entity('Tag', ['id'], []), entity('Audit', [], ['message', 'at'])],
  relationships: [
    {
      id: 'rel:Order>User',
      from: 'db:public.Order',
      to: 'db:public.User',
      from_card: '0..*',
      to_card: '1..1',
      kind: 'one_to_many',
      via: 'userID',
      junction: null,
      on_delete: 'RESTRICT',
      self_reference: false,
      inferred: false
    },
    {
      id: 'rel:Order>Tag:OrderTag',
      from: 'db:public.Order',
      to: 'db:public.Tag',
      from_card: '0..*',
      to_card: '0..*',
      kind: 'many_to_many',
      via: 'OrderTag',
      junction: 'db:public.OrderTag',
      on_delete: null,
      self_reference: false,
      inferred: true
    }
  ],
  junctions: [{ table: 'db:public.OrderTag', label: 'OrderTag', joins: ['db:public.Order', 'db:public.Tag'], via: ['orderID', 'tagID'] }],
  stats: { entities: 4, relationships: 2, junctions: 1, inferred: 1 }
}

const REPEATING: DbDiagnostic = {
  id: 'diag:repeating_columns:public.Audit.msg',
  severity: 'info',
  rule: 'repeating_columns',
  title: 'Bảng public.Audit có nhóm cột lặp «msg»',
  detail: 'Các cột `msg1`, `msg2` cùng tên gốc.',
  table_id: 'db:public.Audit',
  column_name: 'msg1',
  file: 'db/schema.sql',
  line: 1
}

function mount(mode: string, over: Record<string, unknown> = {}) {
  localStorage.setItem('nexgraph.db.mode:p1', mode)
  const database = {
    schema: vi.fn(async () => SCHEMA),
    diagnostics: vi.fn(async () => []),
    conceptual: vi.fn(async () => CONCEPTUAL),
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

/** Cùng lược đồ nhưng Order và OrderTag nằm ở schema `sales`, để lọc theo schema còn đúng hai bảng đó. */
const TWO_SCHEMAS: DbSchemaGraph = {
  ...SCHEMA,
  schemas: ['public', 'sales'],
  tables: SCHEMA.tables.map((t) => (t.name === 'Order' || t.name === 'OrderTag' ? { ...t, schema: 'sales' } : t))
}

function tiles(): Record<string, string> {
  return Object.fromEntries(
    [...document.querySelectorAll('.db-stats-tile')].map((tile) => [tile.querySelector('dt')?.textContent ?? '', tile.querySelector('dd')?.textContent ?? ''])
  )
}

function card(title: string): HTMLElement {
  return screen.getByRole('region', { name: title })
}

describe('DatabaseView: Thống kê', () => {
  it('con số tổng quan và các bảng xếp hạng tính từ lược đồ đã tải, không gọi thêm engine', async () => {
    const database = mount('stats')
    await screen.findByRole('region', { name: 'Thống kê lược đồ' })
    expect(tiles()).toEqual({
      Bảng: '5',
      View: '1',
      Cột: '11',
      'Khoá ngoại': '3',
      'Khoá ngoại có chỉ mục': expect.stringMatching(/^\d\/3$/),
      'Chỉ mục': expect.any(String),
      Enum: '0',
      'Cột trung bình mỗi bảng': '2',
      'Bảng không có khoá chính': '2',
      'Bảng đứng riêng': '1'
    })
    expect(within(card('Bảng nhiều cột nhất')).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Order3',
      'Audit2',
      'OrderTag2',
      'User2',
      'Tag1'
    ])
    expect(within(card('Được tham chiếu nhiều nhất')).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Order1', 'Tag1', 'User1'])
    expect(within(card('Tham chiếu nhiều bảng nhất')).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['OrderTag2', 'Order1'])
    expect(within(card('Bảng đứng riêng')).getAllByRole('button').map((b) => b.textContent)).toEqual(['Audit'])
    expect(within(card('Bảng không có khoá chính')).getAllByRole('button').map((b) => b.textContent)).toEqual(['Audit', 'OrderTag'])
    expect(database.conceptual).not.toHaveBeenCalled()
    // Góc nhìn tài liệu: không có Nền giấy, Vừa khung, Vừa đọc được.
    expect(screen.queryByRole('button', { name: 'Vừa khung' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Vừa đọc được' })).toBeNull()
  })

  it('bấm tên bảng chọn bảng và mở Inspector; bảng đang chọn được đánh dấu', async () => {
    mount('stats')
    await screen.findByRole('region', { name: 'Thống kê lược đồ' })
    await userEvent.click(within(card('Bảng nhiều cột nhất')).getByRole('button', { name: 'Order' }))
    expect(await screen.findByRole('heading', { name: 'public.Order' })).toBeInTheDocument()
    await waitFor(() => {
      expect(document.querySelectorAll('.db-stats-bar.is-selected')).toHaveLength(3)
    })
    expect(within(card('Được tham chiếu nhiều nhất')).getByText('Order').closest('li')?.classList.contains('is-selected')).toBe(true)
  })

  it('lọc theo schema thì thống kê chỉ tính bảng của schema đó; không có ô tìm kiếm', async () => {
    mount('stats', { schema: vi.fn(async () => TWO_SCHEMAS) })
    await screen.findByRole('region', { name: 'Thống kê lược đồ' })
    expect(screen.queryByRole('searchbox', { name: 'Tìm bảng hoặc cột' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'sales (2)' }))
    await waitFor(() => expect(tiles().Bảng).toBe('2'))
    // Order trỏ tới User còn User nằm ngoài phạm vi: chỉ tính khoá ngoại OrderTag -> Order.
    expect(tiles()['Khoá ngoại']).toBe('1')

    await userEvent.click(screen.getByRole('button', { name: 'Tất cả (6)' }))
    await waitFor(() => expect(tiles().Bảng).toBe('5'))
  })
})

describe('DatabaseView: UML class', () => {
  it('mỗi bảng là một lớp có tiền kiểu, thuộc tính kèm kiểu và {PK}; bảng trung gian N-N thu gọn khỏi danh sách lớp', async () => {
    const database = mount('uml')
    await screen.findByText('Order')
    expect(database.conceptual).toHaveBeenCalledTimes(1)
    const order = document.querySelector('.db-uml-node[data-entity-id="db:public.Order"]') as HTMLElement
    expect(order.querySelector('.db-uml-stereo')?.textContent).toBe('«table»')
    // Khoá ngoại userID không lặp thành thuộc tính (đã là đường kết hợp); cột không biết kiểu vẫn dùng kiểu engine báo.
    expect([...order.querySelectorAll('.db-uml-row')].map((li) => li.textContent)).toEqual(['+id : string {PK}', '+status : string'])
    const user = document.querySelector('.db-uml-node[data-entity-id="db:public.User"]') as HTMLElement
    expect([...user.querySelectorAll('.db-uml-row')].map((li) => li.textContent)).toEqual(['+id : string {PK}', '+email : string'])
    // Chuyển sang kiểu SQL thì hiện kiểu engine báo.
    await userEvent.click(screen.getByRole('button', { name: 'SQL' }))
    await waitFor(() => {
      const node = document.querySelector('.db-uml-node[data-entity-id="db:public.User"]') as HTMLElement
      expect([...node.querySelectorAll('.db-uml-row')].map((li) => li.textContent)).toEqual(['+id : uuid {PK}', '+email : varchar(255)'])
    })
    // Bảng trung gian không thành lớp riêng.
    expect(document.querySelector('.db-uml-node[data-entity-id="db:public.OrderTag"]')).toBeNull()
  })

  it('bấm lớp mở Inspector của bảng; có Nền giấy, Vừa khung và Vừa đọc được; chú giải nói rõ không có phương thức', async () => {
    mount('uml')
    await screen.findByText('Order')
    await userEvent.click(screen.getByRole('button', { name: 'Hiển thị' }))
    expect(screen.getByRole('menuitemcheckbox', { name: 'Nền giấy' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Vừa khung' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Vừa đọc được' })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(screen.getByRole('contentinfo', { name: 'Chú giải UML class' })).toHaveTextContent('Không có phương thức')
    fireEvent.click(screen.getByText('Order'))
    expect(await screen.findByRole('heading', { name: 'public.Order' })).toBeInTheDocument()
    expect(document.querySelector('.db-uml-node.is-selected')?.getAttribute('data-entity-id')).toBe('db:public.Order')
  })

  it('lọc không còn lớp nào thì có trạng thái trống và Xoá bộ lọc', async () => {
    mount('uml')
    await screen.findByText('Order')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), { target: { value: 'không-có-bảng-nào' } })
    expect(await screen.findByText('Không có lớp phù hợp')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Xoá bộ lọc' }))
    await screen.findByText('Order')
    expect(document.querySelectorAll('.db-uml-node').length).toBeGreaterThan(0)
  })

  it('vượt 150 lớp thì báo số đang hiện, và chọn một lớp kéo lớp liền kề đang bị ẩn vào vùng nhìn', async () => {
    const pairs = Array.from({ length: 75 }, (_, i) => String(i).padStart(2, '0'))
    const names = [...pairs.flatMap((n) => [`P${n}a`, `P${n}b`]), 'Zx']
    const link = (from: string, to: string) => ({
      ...CONCEPTUAL.relationships[0],
      id: `rel:${from}>${to}`,
      from: `db:public.${from}`,
      to: `db:public.${to}`
    })
    const many: DbConceptualModel = {
      ...CONCEPTUAL,
      entities: names.map((n) => entity(n, ['id'], [])),
      relationships: [...pairs.map((n) => link(`P${n}a`, `P${n}b`)), link('Zx', 'P00a')],
      junctions: []
    }
    mount('uml', { conceptual: vi.fn(async () => many) })
    expect(await screen.findByText(/Đang hiện 150\/151 lớp/)).toBeInTheDocument()
    await waitFor(() => expect(document.querySelectorAll('.db-uml-node')).toHaveLength(150))
    // Chưa chọn gì: bảng nhiều quan hệ trước, hoà thì theo tên, nên Zx (xếp cuối) bị ẩn.
    expect(document.querySelector('.db-uml-node[data-entity-id="db:public.Zx"]')).toBeNull()
    expect(document.querySelector('.db-uml-node[data-entity-id="db:public.P74b"]')).not.toBeNull()

    fireEvent.click(screen.getByText('P00a'))
    await waitFor(() => expect(document.querySelector('.db-uml-node[data-entity-id="db:public.Zx"]')).not.toBeNull())
    // Vẫn đúng 150 lớp: lớp thế chỗ là lớp cuối bảng xếp hạng.
    await waitFor(() => expect(document.querySelector('.db-uml-node[data-entity-id="db:public.P74b"]')).toBeNull())
    expect(document.querySelectorAll('.db-uml-node')).toHaveLength(150)
  })

  it('lỗi tải mô hình hiện thông báo lỗi có nút Thử lại', async () => {
    const conceptual = vi.fn().mockRejectedValueOnce(new Error('engine tắt')).mockResolvedValue(CONCEPTUAL)
    mount('uml', { conceptual })
    expect(await screen.findByText(/engine tắt/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Thử lại/ }))
    await screen.findByText('Order')
    expect(conceptual).toHaveBeenCalledTimes(2)
  })
})

describe('DatabaseView: nút Vừa đọc được', () => {
  const modes: { mode: string; ready: () => Promise<unknown> }[] = [
    { mode: 'physical', ready: () => screen.findByText('public.Order') },
    { mode: 'conceptual', ready: () => screen.findByText('Order') },
    { mode: 'uml', ready: () => screen.findByText('Order') }
  ]

  for (const { mode, ready } of modes) {
    it(`${mode}: mỗi lần bấm tăng seq của bộ điều khiển, kèm bảng đang chọn`, async () => {
      mount(mode)
      await ready()
      await waitFor(() => expect(readable.calls.length).toBeGreaterThan(0))
      expect(readable.calls.every((call) => call.seq === 0)).toBe(true)

      const readableFit = async () => {
        await userEvent.click(screen.getByRole('button', { name: 'Hiển thị' }))
        await userEvent.click(screen.getByRole('menuitem', { name: 'Vừa đọc được' }))
      }
      await readableFit()
      await waitFor(() => expect(readable.calls.at(-1)).toEqual({ seq: 1, selectedId: null }))
      await readableFit()
      await waitFor(() => expect(readable.calls.at(-1)?.seq).toBe(2))

      fireEvent.click(screen.getByText(mode === 'physical' ? 'public.Order' : 'Order'))
      await waitFor(() => expect(readable.calls.at(-1)).toEqual({ seq: 2, selectedId: 'db:public.Order' }))
    })
  }

  it('không có ở góc nhìn tài liệu (Thống kê, Từ điển) vì không có canvas để phóng', async () => {
    mount('stats')
    await screen.findByRole('region', { name: 'Thống kê lược đồ' })
    expect(screen.queryByRole('button', { name: 'Vừa đọc được' })).toBeNull()
  })
})

describe('DatabaseView: gợi ý chuẩn hoá trong Chẩn đoán', () => {
  it('gợi ý mức info của engine hiện trong danh sách chẩn đoán như các luật khác', async () => {
    mount('physical', { diagnostics: vi.fn(async () => [REPEATING]) })
    await screen.findByText('public.Order')
    await userEvent.click(screen.getByRole('button', { name: /Chẩn đoán/ }))
    await userEvent.click(await screen.findByText('Bảng public.Audit có nhóm cột lặp «msg»'))
    expect(screen.getByText('Các cột `msg1`, `msg2` cùng tên gốc.')).toBeInTheDocument()
  })
})

function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
}

describe('DatabaseView: sao chép Markdown và Mermaid để đưa vào báo cáo', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard')
  })

  it('Thống kê: nút Sao chép Markdown chép đúng số liệu đang hiện và báo đã chép', async () => {
    const writeText = vi.fn(async () => {})
    stubClipboard(writeText)
    mount('stats')
    await screen.findByRole('region', { name: 'Thống kê lược đồ' })
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép Markdown' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const text = (writeText.mock.calls[0] as unknown as [string])[0]
    expect(text.startsWith('## Thống kê lược đồ\n')).toBe(true)
    expect(text).toContain('| Bảng | 5 |')
    expect(text).toContain('| Khoá ngoại | 3 |')
    expect(text).toContain('### Bảng nhiều cột nhất')
    expect(await screen.findByText('Đã sao chép thống kê')).toBeInTheDocument()
  })

  it('Thống kê: bản chép theo phạm vi đang lọc, không phải toàn lược đồ', async () => {
    const writeText = vi.fn(async () => {})
    stubClipboard(writeText)
    mount('stats', { schema: vi.fn(async () => TWO_SCHEMAS) })
    await screen.findByRole('region', { name: 'Thống kê lược đồ' })
    fireEvent.click(screen.getByRole('button', { name: 'sales (2)' }))
    await waitFor(() => expect(tiles().Bảng).toBe('2'))
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép Markdown' }))
    await waitFor(() => expect(writeText).toHaveBeenCalled())
    const text = (writeText.mock.calls[0] as unknown as [string])[0]
    expect(text).toContain('| Bảng | 2 |')
    expect(text).not.toContain('| Bảng | 5 |')
  })

  it('Thống kê: clipboard bị chặn thì báo lỗi, không báo đã chép', async () => {
    stubClipboard(vi.fn(async () => Promise.reject(new Error('clipboard bị chặn'))))
    mount('stats')
    await screen.findByRole('region', { name: 'Thống kê lược đồ' })
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép Markdown' }))
    expect(await screen.findByText(/clipboard bị chặn/)).toBeInTheDocument()
    expect(screen.queryByText('Đã sao chép thống kê')).toBeNull()
  })

  it('UML class: nút Sao chép Mermaid chép classDiagram của các lớp đang hiện, đủ cột kèm kiểu', async () => {
    const writeText = vi.fn(async () => {})
    stubClipboard(writeText)
    mount('uml')
    await screen.findByText('Order')
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép Mermaid' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const text = (writeText.mock.calls[0] as unknown as [string])[0]
    expect(text.startsWith('classDiagram\n')).toBe(true)
    expect(text).toContain('  class User {\n    <<table>>\n    +string id PK\n    +string email\n  }')
    expect(text).toContain('  User "1" -- "*" Order : userID')
    expect(text).toContain('  Order "*" .. "*" Tag : OrderTag')
    // Khoá ngoại là đường nối nên không lặp thành thuộc tính của lớp.
    expect(text).not.toMatch(/\+\w+ userID/)
    expect(await screen.findByText('Đã sao chép Mermaid')).toBeInTheDocument()
  })

  it('UML class: lọc bớt lớp thì bản chép cũng bớt theo, đường nối tới lớp bị lọc biến mất', async () => {
    const writeText = vi.fn(async () => {})
    stubClipboard(writeText)
    mount('uml')
    await screen.findByText('Order')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), { target: { value: 'Audit' } })
    await waitFor(() => expect(document.querySelectorAll('.db-uml-node').length).toBe(1))
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép Mermaid' }))
    await waitFor(() => expect(writeText).toHaveBeenCalled())
    const text = (writeText.mock.calls[0] as unknown as [string])[0]
    expect(text).toContain('class Audit {')
    expect(text).not.toContain('class Order')
    expect(text).not.toContain('--')
  })

  it('UML class: clipboard bị chặn thì báo lỗi', async () => {
    stubClipboard(vi.fn(async () => Promise.reject(new Error('không ghi được clipboard'))))
    mount('uml')
    await screen.findByText('Order')
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép Mermaid' }))
    expect(await screen.findByText(/không ghi được clipboard/)).toBeInTheDocument()
    expect(screen.queryByText('Đã sao chép Mermaid')).toBeNull()
  })
})

describe('DatabaseView: thông báo xuất tự tắt', () => {
  const TIMEOUT = 10_000
  const armed = new Map<number, () => void>()

  // Chặn riêng đồng hồ 10 giây của thông báo để điều khiển được thời điểm tắt mà không phải chờ thật hay dùng giả lập đồng hồ toàn cục.
  function interceptToastTimer() {
    armed.clear()
    let nextId = 90_000
    const realSet = window.setTimeout.bind(window)
    const realClear = window.clearTimeout.bind(window)
    vi.spyOn(window, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === TIMEOUT) {
        nextId += 1
        armed.set(nextId, fn)
        return nextId
      }
      return realSet(fn, ms, ...rest)
    }) as unknown as typeof window.setTimeout)
    vi.spyOn(window, 'clearTimeout').mockImplementation(((id?: number) => {
      if (id !== undefined && armed.has(id)) {
        armed.delete(id)
        return
      }
      realClear(id)
    }) as typeof window.clearTimeout)
  }

  async function exportMarkdown(over: Record<string, unknown> = {}) {
    interceptToastTimer()
    mount('stats', over)
    await screen.findByRole('region', { name: 'Thống kê lược đồ' })
    await userEvent.click(screen.getByRole('button', { name: 'Xuất' }))
    await userEvent.click(screen.getByRole('menuitem', { name: /Tài liệu Markdown/ }))
  }

  afterEach(() => {
    vi.restoreAllMocks()
    armed.clear()
  })

  it('thông báo thành công tự tắt sau 10 giây', async () => {
    await exportMarkdown()
    expect(await screen.findByText('Đã xuất tài liệu Markdown')).toBeInTheDocument()
    expect(armed.size).toBe(1)
    act(() => {
      for (const fn of armed.values()) fn()
    })
    await waitFor(() => expect(screen.queryByText('Đã xuất tài liệu Markdown')).toBeNull())
  })

  it('rê chuột vào thông báo thì dừng đồng hồ, rời ra thì chạy lại', async () => {
    await exportMarkdown()
    const toast = (await screen.findByText('Đã xuất tài liệu Markdown')).closest('.db-toast') as HTMLElement
    expect(armed.size).toBe(1)
    fireEvent.mouseEnter(toast)
    await waitFor(() => expect(armed.size).toBe(0))
    fireEvent.mouseLeave(toast)
    await waitFor(() => expect(armed.size).toBe(1))
  })

  it('đưa tiêu điểm bàn phím vào nút trong thông báo cũng dừng đồng hồ', async () => {
    await exportMarkdown()
    const toast = (await screen.findByText('Đã xuất tài liệu Markdown')).closest('.db-toast') as HTMLElement
    fireEvent.focus(toast)
    await waitFor(() => expect(armed.size).toBe(0))
    fireEvent.blur(toast)
    await waitFor(() => expect(armed.size).toBe(1))
  })

  it('thông báo lỗi không tự tắt', async () => {
    await exportMarkdown({ export: vi.fn(async () => Promise.reject(new Error('đĩa đầy'))) })
    expect(await screen.findByRole('alert')).toHaveTextContent('đĩa đầy')
    expect(armed.size).toBe(0)
  })

  it('thông báo mới sau khi tắt lại có đồng hồ riêng, không bị kẹt ở trạng thái tạm dừng', async () => {
    await exportMarkdown()
    const toast = (await screen.findByText('Đã xuất tài liệu Markdown')).closest('.db-toast') as HTMLElement
    fireEvent.mouseEnter(toast)
    await waitFor(() => expect(armed.size).toBe(0))
    await userEvent.click(screen.getByRole('button', { name: 'Đóng thông báo' }))
    await waitFor(() => expect(screen.queryByText('Đã xuất tài liệu Markdown')).toBeNull())
    await userEvent.click(screen.getByRole('button', { name: 'Xuất' }))
    await userEvent.click(screen.getByRole('menuitem', { name: /Tài liệu Markdown/ }))
    expect(await screen.findByText('Đã xuất tài liệu Markdown')).toBeInTheDocument()
    await waitFor(() => expect(armed.size).toBe(1))
  })
})
