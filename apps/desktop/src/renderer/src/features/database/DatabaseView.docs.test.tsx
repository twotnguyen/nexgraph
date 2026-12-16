// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type {
  DbColumn,
  DbConceptualEntity,
  DbConceptualModel,
  DbDataDictionary,
  DbDictionaryTable,
  DbRelation,
  DbSchemaGraph,
  DbTable
} from '@nexgraph/contracts/db-types'
import { installNexgraph } from '../../test-utils'

// ELK chạy trong jsdom bằng bố cục tất định (cùng cách với DatabaseView.test.tsx).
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

const User = tbl('public.User', (t) => [col(t, 'id', 0, { is_pk: true, is_nullable: false }), col(t, 'email', 1, { is_unique: true })])
const Order = tbl('public.Order', (t) => [
  col(t, 'id', 0, { is_pk: true, is_nullable: false }),
  col(t, 'userID', 1, { is_fk: true, is_nullable: false }),
  col(t, 'status', 2, { default_value: "'pending'" })
])
const Tag = tbl('public.Tag', (t) => [col(t, 'id', 0, { is_pk: true, is_nullable: false })])
const OrderTag = tbl('public.OrderTag', (t) => [col(t, 'orderID', 0, { is_fk: true, is_nullable: false }), col(t, 'tagID', 1, { is_fk: true, is_nullable: false })])

const SCHEMA: DbSchemaGraph = {
  status: 'ready',
  schemas: ['public'],
  tables: [User, Order, Tag, OrderTag],
  relations: [rel('public.Order', 'userID', 'public.User'), rel('public.OrderTag', 'orderID', 'public.Order'), rel('public.OrderTag', 'tagID', 'public.Tag')],
  stats: { tables: 4, views: 0, columns: 8, foreign_keys: 3, cascade_edges: 0, sources_detected: ['sql'] }
}

function entity(name: string, key: string[], attributes: string[]): DbConceptualEntity {
  return { id: `db:public.${name}`, label: name, schema: 'public', full_name: `public.${name}`, kind: 'table', key, attributes }
}

const CONCEPTUAL: DbConceptualModel = {
  status: 'ready',
  entities: [entity('User', ['id'], ['email']), entity('Order', ['id'], ['status']), entity('Tag', ['id'], [])],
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
  stats: { entities: 3, relationships: 2, junctions: 1, inferred: 1 }
}

function dictTable(t: DbTable, over: Partial<DbDictionaryTable> = {}): DbDictionaryTable {
  return {
    id: t.id,
    schema: t.schema,
    name: t.name,
    full_name: t.full_name,
    kind: 'table',
    source: 'sql',
    source_file: 'db/schema.sql',
    line_start: 1,
    description: null,
    primary_key: t.columns.filter((c) => c.is_pk).map((c) => c.name),
    columns: t.columns.map((c) => ({
      name: c.name,
      data_type: c.data_type,
      nullable: c.is_nullable,
      default: c.default_value,
      is_pk: c.is_pk,
      is_fk: c.is_fk,
      is_unique: c.is_unique,
      key: [c.is_pk ? 'PK' : '', c.is_fk ? 'FK' : ''].filter(Boolean).join(', '),
      references: null
    })),
    indexes: [],
    foreign_key_count: 0,
    referenced_by: [],
    ...over
  }
}

const DICTIONARY: DbDataDictionary = {
  status: 'ready',
  tables: [
    dictTable(User, { referenced_by: [{ table_id: 'db:public.Order', table: 'Order', column: 'userID', on_delete: 'RESTRICT' }] }),
    {
      ...dictTable(Order, { foreign_key_count: 1, indexes: [{ name: 'idx_order_user', columns: ['userID'], is_unique: false }] }),
      columns: dictTable(Order).columns.map((c) =>
        c.name === 'userID' ? { ...c, references: { table_id: 'db:public.User', table: 'User', column: 'id', on_delete: 'RESTRICT' as const } } : c
      )
    },
    dictTable(Tag),
    dictTable(OrderTag)
  ],
  stats: { tables: 4, columns: 8 }
}

function mount(mode: string | null, over: Record<string, unknown> = {}) {
  if (mode) localStorage.setItem('nexgraph.db.mode:p1', mode)
  const database = {
    schema: vi.fn(async () => SCHEMA),
    diagnostics: vi.fn(async () => []),
    conceptual: vi.fn(async () => CONCEPTUAL),
    dictionary: vi.fn(async () => DICTIONARY),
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

describe('DatabaseView: các góc nhìn', () => {
  it('menu Tất cả góc nhìn có mười một chế độ chia ba nhóm Cấu trúc, Hành vi & mã nguồn và Tài liệu', async () => {
    mount(null)
    await userEvent.click(await screen.findByRole('button', { name: 'Tất cả góc nhìn' }))
    const menu = screen.getByRole('menu', { name: 'Tất cả góc nhìn' })
    expect(within(menu).getAllByRole('menuitemradio').map((t) => t.getAttribute('aria-label'))).toEqual([
      'ERD vật lý',
      'ERD khái niệm',
      'UML class',
      'Phụ thuộc',
      'Xoá dây chuyền',
      'Ma trận CRUD',
      'Luồng truy cập dữ liệu',
      'Luồng dữ liệu (DFD)',
      'Lược đồ quan hệ',
      'Từ điển dữ liệu',
      'Thống kê'
    ])
    expect(within(menu).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual(['Cấu trúc', 'Hành vi & mã nguồn', 'Tài liệu'])
  })

  it('chỉ tải dữ liệu riêng của góc nhìn khi người dùng mở nó', async () => {
    const database = mount(null)
    await screen.findByText('public.User')
    expect(database.conceptual).not.toHaveBeenCalled()
    expect(database.dictionary).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Tất cả góc nhìn' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Từ điển dữ liệu' }))
    await screen.findByRole('table')
    expect(database.dictionary).toHaveBeenCalledTimes(1)
    expect(database.conceptual).not.toHaveBeenCalled()
  })
})

describe('DatabaseView: Từ điển dữ liệu', () => {
  it('liệt kê bảng, mô tả cột với khoá và tham chiếu, và nhảy sang bảng được tham chiếu', async () => {
    mount('dictionary')
    const list = await screen.findByRole('navigation', { name: 'Danh sách bảng' })
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['User', 'Order', 'Tag', 'OrderTag'])

    await userEvent.click(within(list).getByRole('button', { name: 'Order' }))
    const table = await screen.findByRole('table')
    const userRow = within(table).getByRole('row', { name: /userID/ })
    expect(within(userRow).getByText('FK')).toBeInTheDocument()
    expect(within(userRow).getByText('Không')).toBeInTheDocument()
    const statusRow = within(table).getByRole('row', { name: /status/ })
    expect(within(statusRow).getByText("'pending'")).toBeInTheDocument()
    expect(screen.getByText('idx_order_user')).toBeInTheDocument()

    await userEvent.click(within(userRow).getByRole('button', { name: /User\.id/ }))
    expect(await screen.findByRole('heading', { name: 'public.User' })).toBeInTheDocument()
    expect(screen.getByText('Được tham chiếu bởi')).toBeInTheDocument()
  })

  it('ô tìm kiếm của toolbar lọc danh sách bảng và bỏ nút của chế độ canvas', async () => {
    mount('dictionary')
    await screen.findByRole('navigation', { name: 'Danh sách bảng' })
    expect(screen.queryByRole('button', { name: 'Hiển thị' })).toBeNull()

    await userEvent.type(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), 'tag')
    const list = screen.getByRole('navigation', { name: 'Danh sách bảng' })
    await waitFor(() => expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['Tag', 'OrderTag']))
  })

  it('góc nhìn tài liệu: menu Xuất không có nhóm sơ đồ và gọi engine đúng định dạng', async () => {
    const database = mount('dictionary')
    await screen.findByRole('navigation', { name: 'Danh sách bảng' })
    await userEvent.click(screen.getByRole('button', { name: 'Xuất' }))
    const menu = screen.getByRole('menu')
    expect(within(menu).queryByRole('group', { name: 'Sơ đồ đang xem' })).toBeNull()
    expect(within(menu).queryByRole('menuitem', { name: /SVG/ })).toBeNull()

    await userEvent.click(within(menu).getByRole('menuitem', { name: /Tài liệu Markdown/ }))
    expect(await screen.findByText('Đã xuất tài liệu Markdown')).toBeInTheDocument()
    expect(database.schema).toHaveBeenCalledTimes(1)
  })
})

describe('DatabaseView: menu xuất theo góc nhìn', () => {
  it('ERD vật lý có nhóm sơ đồ đang xem và nhóm tài liệu cả CSDL', async () => {
    mount('physical')
    await screen.findByText('public.User')
    await userEvent.click(screen.getByRole('button', { name: 'Xuất' }))
    const items = (name: string) => within(screen.getByRole('group', { name })).getAllByRole('menuitem').map((m) => m.textContent)
    expect(items('Sơ đồ đang xem')).toEqual(['Ảnh PNG (khung đang xem).png', 'HTML độc lập (offline).html', 'SVG vector (offline).svg', 'Mermaid erDiagram.mmd'])
    expect(items('Tài liệu cả CSDL')).toEqual([
      'Tài liệu Word (kèm chẩn đoán).docx',
      'Tài liệu Markdown (lược đồ quan hệ + từ điển).md',
      'SQL DDL.sql',
      'Ma trận CRUD (bảng tính).csv'
    ])
  })

  it('xuất PNG chụp đúng vùng sơ đồ ở 2x, giấu điều khiển trong lúc chụp rồi hiện lại', async () => {
    mount('physical')
    await screen.findByText('public.User')
    const canvas = document.querySelector('.db-body .react-flow')
    if (!canvas) throw new Error('thiếu khung vẽ')
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 10.4, top: 80, right: 610.2, bottom: 480 } as DOMRect)
    const hiddenDuringCapture: boolean[] = []
    const png = vi.fn(async () => {
      hiddenDuringCapture.push(document.querySelector('.db-view')?.classList.contains('is-capturing') ?? false)
      return '/exports/shop-physical.png'
    })
    window.nexgraph.exporter.png = png as typeof window.nexgraph.exporter.png

    await userEvent.click(screen.getByRole('button', { name: 'Xuất' }))
    await userEvent.click(screen.getByRole('menuitem', { name: /Ảnh PNG/ }))
    await waitFor(() => expect(png).toHaveBeenCalledWith('p1', { x: 10, y: 80, width: 601, height: 400 }, { mode: 'physical', hiRes: true }), { timeout: 2500 })
    expect(hiddenDuringCapture).toEqual([true])
    expect(await screen.findByText(/Đã lưu ảnh: \/exports\/shop-physical\.png/)).toBeInTheDocument()
    expect(document.querySelector('.db-view')).not.toHaveClass('is-capturing')
  })

  it('huỷ hộp thoại chọn nơi lưu lần đầu thì không báo đã xuất', async () => {
    const exportCall = vi.fn(async () => null)
    mount('dictionary', { export: exportCall })
    await screen.findByRole('navigation', { name: 'Danh sách bảng' })
    await userEvent.click(screen.getByRole('button', { name: 'Xuất' }))
    await userEvent.click(screen.getByRole('menuitem', { name: /Tài liệu Markdown/ }))
    await waitFor(() => expect(exportCall).toHaveBeenCalled())
    expect(screen.queryByText('Đã xuất tài liệu Markdown')).toBeNull()
  })

  it('ERD khái niệm có menu Hiển thị nhưng không xuất nhầm sơ đồ của ERD vật lý', async () => {
    mount('conceptual')
    await screen.findByText('Order')
    await userEvent.click(screen.getByRole('button', { name: 'Hiển thị' }))
    expect(screen.getByRole('menuitemcheckbox', { name: 'Nền giấy' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Vừa khung' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Vừa đọc được' })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByRole('button', { name: 'Xuất' }))
    expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: /SVG/ })).toBeNull()
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Markdown/ })).toBeInTheDocument()
  })
})

describe('DatabaseView: Lược đồ quan hệ', () => {
  it('mỗi bảng một dòng theo ký pháp giáo trình, bảng trung gian có nhãn và sao chép được toàn bộ', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    mount('relational')
    await screen.findAllByRole('listitem')
    // Nhãn bảng trung gian đến sau khi dữ liệu khái niệm tải xong.
    await waitFor(() =>
      expect(screen.getAllByRole('listitem').map((r) => r.textContent)).toEqual([
        'User(id, email)',
        'Order(id, #userID, status)',
        'Tag(id)',
        'OrderTag(#orderID, #tagID)bảng trung gian, suy ra từ cấu trúc'
      ])
    )

    await userEvent.click(screen.getByRole('button', { name: 'Sao chép tất cả' }))
    expect(writeText).toHaveBeenCalledWith(
      [
        'User(**id**, email)',
        'Order(**id**, #userID, status)',
        'Tag(**id**)',
        'OrderTag(#orderID, #tagID)  ← bảng trung gian, suy ra từ cấu trúc'
      ].join('\n')
    )
    expect(await screen.findByText('Đã sao chép 4 bảng')).toBeInTheDocument()
  })

  it('vẫn hiện lược đồ khi không tải được dữ liệu bảng trung gian (chỉ thiếu nhãn)', async () => {
    mount('relational', { conceptual: vi.fn(async () => { throw new Error('boom') }) })
    const rows = await screen.findAllByRole('listitem')
    expect(rows).toHaveLength(4)
    expect(rows[3].textContent).toBe('OrderTag(#orderID, #tagID)')
  })

  it('bấm tên bảng mở Inspector liên kết mã nguồn của bảng đó', async () => {
    mount('relational')
    await userEvent.click(await screen.findByRole('button', { name: 'Order' }))
    await waitFor(() => expect(document.querySelector('.db-inspector')).not.toBeNull())
  })
})

describe('DatabaseView: ERD khái niệm', () => {
  it('vẽ thực thể, gộp bảng trung gian và hiện chú giải bản số', async () => {
    const database = mount('conceptual')
    expect(await screen.findByText('Order')).toBeInTheDocument()
    expect(screen.getByText('User')).toBeInTheDocument()
    expect(screen.getByText('Tag')).toBeInTheDocument()
    expect(screen.queryByText('OrderTag')).toBeNull()
    expect(screen.getByRole('contentinfo', { name: 'Chú giải ERD khái niệm' })).toBeInTheDocument()
    expect(database.conceptual).toHaveBeenCalledTimes(1)
    // Khoá chính được đánh dấu để gạch chân.
    const keyRows = document.querySelectorAll('.db-concept-row.is-key')
    expect(keyRows.length).toBe(3)
  })

  it('lỗi tải hiện thông báo kèm Thử lại và phục hồi khi gọi lại thành công', async () => {
    const conceptual = vi.fn().mockRejectedValueOnce(new Error('engine down')).mockResolvedValue(CONCEPTUAL)
    mount('conceptual', { conceptual })
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(await screen.findByText('Order')).toBeInTheDocument()
    expect(conceptual).toHaveBeenCalledTimes(2)
  })

  it('vượt 150 thực thể thì chỉ vẽ 150 và báo số đang hiện', async () => {
    const many: DbConceptualModel = {
      ...CONCEPTUAL,
      entities: Array.from({ length: 151 }, (_, i) => entity(`T${i}`, ['id'], [])),
      relationships: [],
      junctions: []
    }
    mount('conceptual', { conceptual: vi.fn(async () => many) })
    const notice = await screen.findByText(/Đang hiện 150\/151 thực thể/)
    expect(notice).toBeInTheDocument()
    expect(document.querySelectorAll('.db-concept-node').length).toBeLessThanOrEqual(150)
  })

  it('bấm thực thể mở Inspector của bảng tương ứng', async () => {
    mount('conceptual')
    fireEvent.click(await screen.findByText('Order'))
    await waitFor(() => expect(document.querySelector('.db-inspector')).not.toBeNull())
  })
})

describe('DatabaseView: mô tả và enum trong Từ điển', () => {
  const withEnum: DbDataDictionary = {
    ...DICTIONARY,
    tables: DICTIONARY.tables.map((t) =>
      t.name !== 'Order'
        ? t
        : {
            ...t,
            columns: t.columns.map((c) =>
              c.name === 'status' ? { ...c, enum: 'OrderStatus', enum_values: ['pending', 'paid'], description: 'Trạng thái xử lý', default_origin: 'app' as const } : c
            )
          }
    )
  }

  function row(name: string): HTMLElement {
    const found = screen.getAllByRole('row').find((tr) => within(tr).queryByText(name) !== null)
    if (!found) throw new Error(`không thấy dòng ${name}`)
    return found
  }

  async function openOrder(over: Record<string, unknown> = {}) {
    const database = mount('dictionary', { dictionary: vi.fn(async () => withEnum), ...over })
    const list = await screen.findByRole('navigation', { name: 'Danh sách bảng' })
    await userEvent.click(within(list).getByRole('button', { name: 'Order' }))
    await screen.findByText('Trạng thái xử lý')
    return database
  }

  it('hiện mô tả từ mã, giá trị cho phép và ghi rõ mặc định do ứng dụng đặt', async () => {
    await openOrder()
    const status = row('status')
    expect(status).toHaveTextContent('pending')
    expect(status).toHaveTextContent('paid')
    expect(status).toHaveTextContent('(ứng dụng)')
    expect(within(status).getByText('từ mã')).toBeInTheDocument()
  })

  it('sửa mô tả cột: Enter lưu qua chú thích và hiện chữ người dùng nhập', async () => {
    const setAnnotation = vi.fn(async () => [{ kind: 'column_desc', key: 'public.Order.status', value: 'Đơn đang ở bước nào', updated_at: '' }])
    await openOrder({ setAnnotation })
    await userEvent.dblClick(screen.getByText('Trạng thái xử lý'))
    const input = await screen.findByRole('textbox')
    await userEvent.clear(input)
    await userEvent.type(input, 'Đơn đang ở bước nào{Enter}')
    await waitFor(() => expect(setAnnotation).toHaveBeenCalledWith('p1', 'column_desc', 'public.Order.status', 'Đơn đang ở bước nào'))
    expect(await screen.findByText('Đơn đang ở bước nào')).toBeInTheDocument()
    expect(within(row('status')).getByText('bạn nhập')).toBeInTheDocument()
  })

  it('Esc huỷ, không gọi lưu', async () => {
    const setAnnotation = vi.fn(async () => [])
    await openOrder({ setAnnotation })
    await userEvent.dblClick(screen.getByText('Trạng thái xử lý'))
    await userEvent.type(await screen.findByRole('textbox'), ' nháp{Escape}')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(setAnnotation).not.toHaveBeenCalled()
  })

  it('lưu lỗi thì báo lỗi và giữ nguyên chữ đã gõ', async () => {
    const setAnnotation = vi.fn(async () => Promise.reject(new Error('đĩa đầy')))
    await openOrder({ setAnnotation })
    await userEvent.dblClick(screen.getByText('Trạng thái xử lý'))
    const input = await screen.findByRole('textbox')
    await userEvent.clear(input)
    await userEvent.type(input, 'bản mới{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('đĩa đầy')
    expect(screen.getByRole('textbox')).toHaveValue('bản mới')
  })

  it('chú thích trỏ tới cột không còn thì nằm ở mục không còn khớp', async () => {
    mount('dictionary', {
      annotations: vi.fn(async () => [
        { kind: 'column_desc', key: 'public.Order.da_xoa', value: 'mô tả mồ côi', updated_at: '' },
        { kind: 'column_desc', key: 'public.Order.status', value: 'vẫn khớp', updated_at: '' }
      ])
    })
    expect(await screen.findByText(/Chú thích không còn khớp \(1\)/)).toBeInTheDocument()
  })
})
