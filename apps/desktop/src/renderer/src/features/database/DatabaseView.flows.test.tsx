// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type {
  DbAccessFlowDetail,
  DbAccessFlowList,
  DbColumn,
  DbDfd,
  DbSchemaGraph,
  DbTable,
  DbTableUsage
} from '@nexgraph/contracts/db-types'
import { installNexgraph } from '../../test-utils'
import { DatabaseView } from './DatabaseView'
import { FLOW_PAGE_SIZE } from './lib/flowView'
import { flowList, flowSummary, message, placeOrderDetail, sampleDfd, sampleDfdLevel0, sampleDfdLevel2 } from './lib/flowFixtures'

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

function col(table: string, name: string): DbColumn {
  return { id: `db:${table}.${name}`, name, data_type: 'text', is_pk: name === 'id', is_fk: false, is_unique: false, is_nullable: name !== 'id', default_value: null, order: 0 }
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
    columns: [col(fullName, 'id')],
    indexes: [],
    has_cascade_in: false
  }
}

const SCHEMA: DbSchemaGraph = {
  status: 'ready',
  schemas: ['public'],
  tables: [tbl('public.orders'), tbl('public.customers'), tbl('public.audit_log')],
  relations: [],
  stats: { tables: 3, views: 0, columns: 3, foreign_keys: 0, cascade_edges: 0, sources_detected: ['sql'] }
}

const LIST: DbAccessFlowList = flowList([
  flowSummary(1, 'list_orders', ['orders'], { detail: 'GET /orders', file: 'src/app.py', line: 14 }),
  flowSummary(2, 'place_order', ['orders', 'customers'], { reads: 0, writes: 2, block: 'api', file: 'src/app.py', line: 9 }),
  flowSummary(3, 'purge', ['audit_log'], { kind: 'cli', reads: 0, writes: 1, file: 'jobs/purge.py', line: 4 })
])

function usage(table: DbTable): DbTableUsage {
  return { table, orm_models: [], readers: [], writers: [], tests: [], delete_impact: { cascades_to: [], blocked_by: [], nullifies: [] } }
}

interface Over {
  list?: DbAccessFlowList | Error
  detail?: (flowId: number, full?: boolean) => DbAccessFlowDetail
  /** Một sơ đồ cố định, một lỗi, hoặc hàm chọn sơ đồ theo mức (và tiến trình) mà giao diện xin. */
  dfd?: DbDfd | Error | ((level: number, processId?: string) => DbDfd)
  onOpenCode?: (file: string, line?: number) => void
}

function mount(mode: 'flows' | 'dfd', over: Over = {}) {
  localStorage.setItem('nexgraph.db.mode:p1', mode)
  const onOpenCode = over.onOpenCode ?? vi.fn<(file: string, line?: number) => void>()
  const database = {
    schema: vi.fn(async () => SCHEMA),
    diagnostics: vi.fn(async () => []),
    tableUsage: vi.fn(async (_pid: string, tableId: string) => usage(SCHEMA.tables.find((t) => t.id === tableId) ?? SCHEMA.tables[0])),
    accessFlows: vi.fn(async () => {
      const list = over.list ?? LIST
      if (list instanceof Error) throw list
      return list
    }),
    accessFlow: vi.fn(async (_pid: string, flowId: number, full?: boolean) =>
      over.detail ? over.detail(flowId, full) : placeOrderDetail({ flow: LIST.flows.find((f) => f.id === flowId) ?? LIST.flows[0], compact: full !== true })
    ),
    dfd: vi.fn(async (_pid: string, level = 1, processId?: string) => {
      const dfd = over.dfd ?? sampleDfd()
      if (dfd instanceof Error) throw dfd
      return typeof dfd === 'function' ? dfd(level, processId) : dfd
    })
  }
  installNexgraph({ database })
  const view = (projectId: string) => (
    <div style={{ width: 1100, height: 700 }}>
      <DatabaseView projectId={projectId} onOpenCode={onOpenCode} onOpenNode={() => {}} />
    </div>
  )
  const { rerender } = render(view('p1'))
  return { database, onOpenCode, switchProject: (projectId: string) => rerender(view(projectId)) }
}

const exportMock = () => window.nexgraph.database.export as unknown as ReturnType<typeof vi.fn>

async function diagram(name = /Sơ đồ tuần tự luồng place_order/): Promise<HTMLElement> {
  return screen.findByRole('img', { name })
}

describe('DatabaseView: Luồng truy cập dữ liệu', () => {
  it('liệt kê luồng chạm bảng, tự chọn luồng đầu tiên và vẽ sơ đồ tuần tự của nó', async () => {
    const { database } = mount('flows')
    const list = await screen.findByRole('navigation', { name: 'Danh sách luồng' })
    expect(within(list).getAllByRole('button').map((b) => b.querySelector('.db-flow-name')?.textContent)).toEqual(['list_orders', 'place_order', 'purge'])
    await waitFor(() => expect(database.accessFlow).toHaveBeenCalledWith('p1', 1, false))
    expect(within(list).getByRole('button', { name: /list_orders/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByText(/3 luồng chạm bảng · 3 bảng được chạm/)).toBeInTheDocument()
  })

  it('dự án lớn: engine trả đủ 1000 luồng (giới hạn), giao diện hiện đủ, báo bị cắt và tìm theo tên thu hẹp lại', async () => {
    const flows = Array.from({ length: 1000 }, (_, i) =>
      flowSummary(i + 1, `handler_${i}`, ['orders'], { file: `src/mod${i % 80}/handler.ts`, line: i + 1, criticality: 1 - i / 1000 })
    )
    const big = flowList(flows, {
      truncated: true,
      stats: { flows_total: 1600, flows_with_access: 1600, tables: 80, tables_touched: 1, by_kind: { route: 1600, cli: 0, event: 0, main: 0, root: 0 } }
    })
    mount('flows', { list: big })
    const list = await screen.findByRole('navigation', { name: 'Danh sách luồng' })
    // Danh sách phân trang nên 1000 luồng không biến thành 1000 nút trong DOM.
    const itemsOnPage = () => list.querySelectorAll('.db-flow-item').length
    expect(itemsOnPage()).toBe(FLOW_PAGE_SIZE)
    expect(within(list).getByRole('status')).toHaveTextContent(`Trang 1/${Math.ceil(1000 / FLOW_PAGE_SIZE)}`)
    expect(screen.getByText('Engine chỉ trả 1000 luồng quan trọng nhất; hãy lọc theo điểm vào hoặc tìm theo tên.')).toBeInTheDocument()
    expect(screen.getByText(/1000 luồng chạm bảng/)).toBeInTheDocument()
    fireEvent.click(within(list).getByRole('button', { name: 'Sau' }))
    expect(within(list).getByRole('status')).toHaveTextContent(`Trang 2/${Math.ceil(1000 / FLOW_PAGE_SIZE)}`)
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm luồng' }), { target: { value: 'handler_99' } })
    // handler_99 và handler_990..handler_999: 11 luồng nằm gọn trong một trang, hết nút phân trang.
    await waitFor(() => expect(itemsOnPage()).toBe(11))
    expect(within(list).queryByRole('status')).toBeNull()
  })

  it('bấm luồng khác tải sơ đồ của luồng đó; mũi tên tới bảng luôn có chữ thao tác và bản chữ liệt kê từng thông điệp', async () => {
    const { database } = mount('flows')
    const list = await screen.findByRole('navigation', { name: 'Danh sách luồng' })
    await userEvent.setup().click(within(list).getByRole('button', { name: /place_order/ }))
    await waitFor(() => expect(database.accessFlow).toHaveBeenLastCalledWith('p1', 2, false))

    const svg = await diagram()
    expect(svg).toHaveAttribute('aria-label', 'Sơ đồ tuần tự luồng place_order: 5 lifeline, 5 thông điệp')
    expect(within(svg as unknown as HTMLElement).getByText('tạo (C)')).toBeInTheDocument()
    expect(within(svg as unknown as HTMLElement).getByText('sửa (U)')).toBeInTheDocument()
    expect([...svg.querySelectorAll('.db-seq-head-text')].map((t) => t.textContent)).toEqual(['app', 'service', 'repo', 'CSDL: orders', 'CSDL: customers'])

    const steps = document.querySelectorAll('.db-seq-steps li')
    expect([...steps].map((li) => li.firstElementChild?.textContent)).toEqual([
      'app → service: place_order_service() (src/app.py:10)',
      'service → repo: insert_order() (src/service.py:5)',
      'repo → orders: tạo (C) (src/repo.py:2)',
      'service → repo: bump_customer() (src/service.py:6)',
      'repo → customers: sửa (U) (src/repo.py:6)'
    ])
  })

  it('bấm mũi tên hoặc dòng trong bản chữ mở đúng tệp tại đúng dòng; điểm vào cũng mở được', async () => {
    const { onOpenCode } = mount('flows')
    await userEvent.setup().click(await screen.findByRole('button', { name: /place_order/ }))
    const svg = await diagram()
    const arrows = svg.querySelectorAll('.db-seq-msg')
    expect(arrows).toHaveLength(5)
    fireEvent.click(arrows[2])
    expect(onOpenCode).toHaveBeenLastCalledWith('src/repo.py', 2)
    fireEvent.click(arrows[0])
    expect(onOpenCode).toHaveBeenLastCalledWith('src/app.py', 10)

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Mở src/service.py:6' }))
    expect(onOpenCode).toHaveBeenLastCalledWith('src/service.py', 6)
    const panel = screen.getByRole('region', { name: 'Sơ đồ tuần tự của luồng place_order' })
    await user.click(within(panel).getByRole('button', { name: 'src/app.py:9' }))
    expect(onOpenCode).toHaveBeenLastCalledWith('src/app.py', 9)
  })

  it('chế độ gọn có ghi chú và "Hiện đủ" tải lại không giới hạn; "Hiện gọn" quay lại', async () => {
    const compact = placeOrderDetail({
      lifelines: [
        { id: 'L0', kind: 'code', label: 'app', file: 'src/app.py' },
        { id: 'L1', kind: 'code', label: 'repo', file: 'src/repo.py' },
        { id: 'D', kind: 'db', label: '', file: null, tables: ['db:public.orders', 'db:public.customers'] }
      ],
      messages: [
        message(0, { from: 'L0', to: 'L1', label: 'save()', collapsed: 2 }),
        message(1, { kind: 'write', from: 'L1', to: 'D', ops: ['C'], table: 'db:public.orders', table_label: 'orders', file: 'src/repo.py', line: 2 })
      ],
      truncated: true,
      stats: { messages_total: 20, messages_shown: 2, messages_hidden: 18, lifelines_shown: 3, tables: 2, steps_total: 9, access_steps: 2 }
    })
    const { database } = mount('flows', {
      detail: (id, full) => (full ? placeOrderDetail({ compact: false, stats: { ...placeOrderDetail().stats, messages_shown: 20 } }) : { ...compact, flow: LIST.flows.find((f) => f.id === id) ?? LIST.flows[0] })
    })
    expect(await screen.findByText(/Đang hiện gọn: tối đa 5 lifeline và 12 thông điệp/)).toBeInTheDocument()
    expect(screen.getByText(/Còn 18 thông điệp ở cuối luồng chưa hiện/)).toBeInTheDocument()
    expect(screen.getByText('save() · +2 bước ẩn')).toBeInTheDocument()
    // Lifeline CSDL gộp: tên bảng nằm ở nhãn mũi tên.
    expect(screen.getByText('tạo (C) · orders')).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Hiện đủ' }))
    await waitFor(() => expect(database.accessFlow).toHaveBeenLastCalledWith('p1', 1, true))
    expect(await screen.findByText('Đang hiện đủ 20 thông điệp, không giới hạn lifeline.')).toBeInTheDocument()
    expect(screen.queryByText(/Đang hiện gọn/)).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Hiện gọn' }))
    await waitFor(() => expect(database.accessFlow).toHaveBeenLastCalledWith('p1', 1, false))
  })

  it('sơ đồ đã đủ trong giới hạn thì không có ghi chú gọn và không có nút Hiện đủ', async () => {
    mount('flows')
    await diagram(/Sơ đồ tuần tự luồng/)
    expect(screen.queryByText(/Đang hiện gọn/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Hiện đủ' })).toBeNull()
  })

  it('menu Xuất có Mermaid sequence và xuất đúng luồng đang xem cùng chế độ gọn/đủ', async () => {
    mount('flows')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /place_order/ }))
    await diagram()
    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    await user.click(screen.getByRole('menuitem', { name: /Mermaid sequenceDiagram/ }))
    await waitFor(() => expect(exportMock()).toHaveBeenCalled())
    expect(exportMock().mock.calls[0][1]).toMatchObject({ format: 'mermaid-seq', flow_id: 2, full: false })
    expect(await screen.findByText('Đã xuất sơ đồ tuần tự (Mermaid)')).toBeInTheDocument()
  })

  it('hiện method và đường dẫn dưới tên luồng; lọc nhanh theo method khi có hơn một method', async () => {
    mount('flows', {
      list: flowList([
        flowSummary(1, 'list_orders', ['orders'], { detail: 'GET /orders' }),
        flowSummary(2, 'place_order', ['orders'], { detail: 'POST /orders' })
      ])
    })
    expect(await screen.findByText('GET /orders')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'POST' }))
    await waitFor(() => expect(screen.queryByText('GET /orders')).toBeNull())
    expect(screen.getByText('POST /orders')).toBeInTheDocument()
  })

  it('Mở rộng phóng sơ đồ ra toàn khung và Thu lại trả về', async () => {
    mount('flows')
    await diagram(/Sơ đồ tuần tự luồng/)
    await userEvent.click(screen.getByRole('button', { name: 'Mở rộng' }))
    expect(document.querySelector('.db-view')).toHaveClass('is-fullscreen')
    await userEvent.click(screen.getByRole('button', { name: 'Thu lại' }))
    expect(document.querySelector('.db-view')).not.toHaveClass('is-fullscreen')
  })

  it('menu Xuất bị khoá khi chưa có luồng nào để xuất', async () => {
    mount('flows', { list: flowList([]) })
    await screen.findByText('Dự án chưa có luồng nào để lần theo')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Xuất' }))
    expect(screen.getByRole('menuitem', { name: /Mermaid sequenceDiagram/ })).toBeDisabled()
  })

  it('lọc theo loại điểm vào và từ khoá; không còn luồng nào thì có nút xoá bộ lọc', async () => {
    mount('flows')
    const list = await screen.findByRole('navigation', { name: 'Danh sách luồng' })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /Lệnh CLI \(1\)/ }))
    expect(within(list).getAllByRole('button')).toHaveLength(1)
    expect(within(list).getByRole('button', { name: /purge/ })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Tất cả' }))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm luồng' }), { target: { value: 'jobs/' } })
    expect(within(list).getAllByRole('button')).toHaveLength(1)
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm luồng' }), { target: { value: 'không-có-luồng-này' } })
    expect(await screen.findByText('Không tìm thấy luồng phù hợp')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Xoá bộ lọc' }))
    expect(await screen.findByRole('navigation', { name: 'Danh sách luồng' })).toBeInTheDocument()
  })

  it('ô tìm kiếm của toolbar thu gọn danh sách theo bảng; chọn luồng khác khi luồng đang xem bị lọc mất', async () => {
    const { database } = mount('flows')
    await screen.findByRole('navigation', { name: 'Danh sách luồng' })
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), { target: { value: 'audit' } })
    await waitFor(() => expect(database.accessFlow).toHaveBeenLastCalledWith('p1', 3, false))
    const list = screen.getByRole('navigation', { name: 'Danh sách luồng' })
    expect(within(list).getAllByRole('button')).toHaveLength(1)
  })

  it('phân trang 20 luồng mỗi trang', async () => {
    const many = Array.from({ length: 45 }, (_, i) => flowSummary(i + 1, `flow_${String(i + 1).padStart(2, '0')}`, ['orders']))
    mount('flows', { list: flowList(many) })
    const list = await screen.findByRole('navigation', { name: 'Danh sách luồng' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(20)
    expect(within(list).getByText('Trang 1/3')).toBeInTheDocument()
    expect(within(list).getByRole('button', { name: 'Trước' })).toBeDisabled()
    const user = userEvent.setup()
    await user.click(within(list).getByRole('button', { name: 'Sau' }))
    await user.click(within(list).getByRole('button', { name: 'Sau' }))
    expect(within(list).getAllByRole('listitem')).toHaveLength(5)
    expect(within(list).getByText('Trang 3/3')).toBeInTheDocument()
    expect(within(list).getByRole('button', { name: 'Sau' })).toBeDisabled()
  })

  it('bấm tên bảng của luồng mở Inspector của bảng đó', async () => {
    const { database } = mount('flows')
    const tables = await screen.findByRole('list', { name: 'Bảng luồng này chạm tới' })
    await userEvent.setup().click(within(tables).getByRole('button', { name: 'orders' }))
    await waitFor(() => expect(document.querySelector('.db-inspector')).not.toBeNull())
    expect(database.tableUsage).toHaveBeenCalledWith('p1', 'db:public.orders')
  })

  it('giải thích rõ hai lý do rỗng và không coi là lỗi', async () => {
    mount('flows', { list: flowList([]) })
    expect(await screen.findByText('Dự án chưa có luồng nào để lần theo')).toBeInTheDocument()
    expect(screen.getByText(/lập chỉ mục lại dự án/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('có luồng nhưng không hàm nào chạm bảng thì nói thẳng và gợi ý Ma trận CRUD', async () => {
    mount('flows', { list: { ...flowList([]), reason: 'no_links', stats: { ...flowList([]).stats, flows_total: 4 } } })
    expect(await screen.findByText('Chưa có luồng nào đọc hoặc ghi bảng')).toBeInTheDocument()
    expect(screen.getByText(/Thử Ma trận CRUD/)).toBeInTheDocument()
  })

  it('lỗi tải danh sách hiện thông báo và nút thử lại gọi engine lần nữa', async () => {
    const { database } = mount('flows', { list: new Error('engine lỗi') })
    expect(await screen.findByRole('alert')).toHaveTextContent('engine lỗi')
    database.accessFlows.mockImplementation(async () => LIST)
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    await screen.findByRole('navigation', { name: 'Danh sách luồng' })
    expect(database.accessFlows).toHaveBeenCalledTimes(2)
  })

  it('lỗi tải sơ đồ của một luồng chỉ hiện trong khung sơ đồ, danh sách vẫn dùng được', async () => {
    const { database } = mount('flows')
    await screen.findByRole('navigation', { name: 'Danh sách luồng' })
    database.accessFlow.mockImplementationOnce(async () => {
      throw new Error('luồng đã biến mất')
    })
    await userEvent.setup().click(screen.getByRole('button', { name: /purge/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('luồng đã biến mất')
    expect(screen.getByRole('navigation', { name: 'Danh sách luồng' })).toBeInTheDocument()
  })

  it('nói rõ khi engine cắt danh sách luồng hoặc luồng gốc bị cắt độ sâu, và đếm luồng không chạm bảng', async () => {
    const list = flowList([flowSummary(1, 'deep', ['orders'], { truncated: true })], {
      truncated: true,
      stats: { ...flowList([]).stats, flows_total: 9, flows_with_access: 1, tables: 3, tables_touched: 1, by_kind: { route: 1, cli: 0, event: 0, main: 0, root: 0 } }
    })
    mount('flows', { list })
    expect(await screen.findByText(/Engine chỉ trả 1000 luồng quan trọng nhất/)).toBeInTheDocument()
    expect(screen.getByText(/8 luồng khác không chạm bảng nào/)).toBeInTheDocument()
    expect(await screen.findByText(/Luồng gọi hàm gốc bị cắt ở giới hạn độ sâu/)).toBeInTheDocument()
  })

  it('đổi dự án bỏ luồng đang chọn của dự án cũ để dự án mới không xin sơ đồ của mã luồng không tồn tại', async () => {
    const { database, switchProject } = mount('flows')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /place_order/ }))
    await waitFor(() => expect(database.accessFlow).toHaveBeenLastCalledWith('p1', 2, false))

    localStorage.setItem('nexgraph.db.mode:p2', 'flows')
    switchProject('p2')
    await waitFor(() => expect(database.accessFlows).toHaveBeenCalledWith('p2'))
    await waitFor(() => expect(database.accessFlow).toHaveBeenLastCalledWith('p2', 1, false))
    expect(database.accessFlow.mock.calls.filter(([pid]) => pid === 'p2').every(([, id]) => id === 1)).toBe(true)
  })
})

describe('DatabaseView: Luồng dữ liệu (DFD)', () => {
  it('vẽ tác nhân, tiến trình và kho dữ liệu; tác nhân luôn ghi "suy ra từ loại điểm vào"', async () => {
    const { database } = mount('dfd')
    const svg = await screen.findByRole('group', { name: /Sơ đồ luồng dữ liệu: 2 tiến trình, 3 kho dữ liệu/ })
    expect(database.dfd).toHaveBeenCalledWith('p1')
    const scope = within(svg as unknown as HTMLElement)
    expect(scope.getByText('Máy khách HTTP')).toBeInTheDocument()
    expect(scope.getByText('Người dùng dòng lệnh')).toBeInTheDocument()
    expect(scope.getAllByText('suy ra từ loại điểm vào')).toHaveLength(2)
    expect(scope.getByRole('button', { name: /api — 3 luồng/ })).toBeInTheDocument()
    expect(scope.getByRole('button', { name: 'Kho dữ liệu orders' })).toBeInTheDocument()
    expect(screen.getByText(/2 tiến trình · 3 kho dữ liệu · 4 luồng chạm bảng/)).toBeInTheDocument()
    expect(screen.getByText(/Tác nhân ngoài chỉ là loại điểm vào \(suy ra/)).toBeInTheDocument()
  })

  it('chữ cái thao tác nằm trên đường nối, hướng mũi tên theo đọc/ghi và liên kết yếu có "~"', async () => {
    mount('dfd')
    const svg = await screen.findByRole('group', { name: /Sơ đồ luồng dữ liệu:/ })
    const edges = [...svg.querySelectorAll('.db-dfd-edge')]
    const byTitle = (re: RegExp) => edges.find((e) => re.test(e.querySelector('title')?.textContent ?? ''))
    expect(byTitle(/tạo \(C\): orders/)?.getAttribute('class')).toContain('is-write')
    expect(byTitle(/đọc \(R\): orders/)?.getAttribute('class')).toContain('is-read')
    expect(byTitle(/sửa \(U\): customers/)?.getAttribute('class')).toContain('is-weak')
    expect(byTitle(/sửa \(U\): customers/)?.querySelector('text')?.textContent).toBe('U ~')
    expect(byTitle(/tạo \(C\): orders/)?.querySelector('text')?.textContent).toBe('C')
    expect(byTitle(/ghi \(W\): audit_log/)?.querySelector('text')?.textContent).toBe('W')
  })

  it('bấm một tiến trình làm nổi đường nối của nó, mở danh sách luồng dữ liệu kèm dòng mã; bấm lại bỏ chọn', async () => {
    const { onOpenCode } = mount('dfd')
    const svg = await screen.findByRole('group', { name: /Sơ đồ luồng dữ liệu:/ })
    const user = userEvent.setup()
    const jobs = within(svg as unknown as HTMLElement).getByRole('button', { name: /jobs — 1 luồng/ })
    await user.click(jobs)
    expect(jobs).toHaveAttribute('aria-pressed', 'true')
    const dimmed = [...svg.querySelectorAll('.db-dfd-edge.is-dim')]
    expect(dimmed).toHaveLength(3)
    const detail = screen.getByRole('region', { name: 'Các luồng dữ liệu của tiến trình đang chọn' })
    expect(within(detail).getByText(/ghi \(W\): audit_log/)).toBeInTheDocument()
    await user.click(within(detail).getByRole('button', { name: 'jobs/purge.py:4' }))
    expect(onOpenCode).toHaveBeenCalledWith('jobs/purge.py', 4)

    await user.click(jobs)
    expect(jobs).toHaveAttribute('aria-pressed', 'false')
    expect(svg.querySelectorAll('.db-dfd-edge.is-dim')).toHaveLength(0)
    expect(screen.queryByRole('region', { name: 'Các luồng dữ liệu của tiến trình đang chọn' })).toBeNull()
  })

  it('điều khiển bằng bàn phím: Enter chọn tiến trình, Space mở Inspector của kho', async () => {
    const { database } = mount('dfd')
    const svg = await screen.findByRole('group', { name: /Sơ đồ luồng dữ liệu:/ })
    const api = within(svg as unknown as HTMLElement).getByRole('button', { name: /api — 3 luồng/ })
    fireEvent.keyDown(api, { key: 'Enter' })
    expect(api).toHaveAttribute('aria-pressed', 'true')
    fireEvent.keyDown(api, { key: 'a' })
    expect(api).toHaveAttribute('aria-pressed', 'true')
    fireEvent.keyDown(within(svg as unknown as HTMLElement).getByRole('button', { name: 'Kho dữ liệu orders' }), { key: ' ' })
    await waitFor(() => expect(database.tableUsage).toHaveBeenCalledWith('p1', 'db:public.orders'))
  })

  it('xuất PNG chụp cả sơ đồ DFD trên lớp phủ tạm, không chỉ phần đang hiện trong vùng cuộn', async () => {
    mount('dfd')
    await screen.findByRole('group', { name: /Sơ đồ luồng dữ liệu/ })
    const staged: boolean[] = []
    const png = vi.fn(async () => {
      staged.push(document.querySelector('.db-capture-stage svg.db-dfd-svg') !== null)
      return null
    })
    window.nexgraph.exporter.png = png as typeof window.nexgraph.exporter.png
    await userEvent.click(screen.getByRole('button', { name: 'Xuất' }))
    await userEvent.click(screen.getByRole('menuitem', { name: /Ảnh PNG/ }))
    await waitFor(() => expect(png).toHaveBeenCalledWith('p1', expect.objectContaining({ x: 0, y: 0 }), { mode: 'dfd', hiRes: true, scale: expect.any(Number) }), { timeout: 2500 })
    expect(staged).toEqual([true])
    await waitFor(() => expect(document.querySelector('.db-capture-stage')).toBeNull())
  })

  it('menu Xuất có Mermaid DFD', async () => {
    mount('dfd')
    await screen.findByRole('group', { name: /Sơ đồ luồng dữ liệu:/ })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    expect(screen.queryByRole('menuitem', { name: /Mermaid sequenceDiagram/ })).toBeNull()
    await user.click(screen.getByRole('menuitem', { name: /Mermaid DFD/ }))
    await waitFor(() => expect(exportMock()).toHaveBeenCalled())
    const options = exportMock().mock.calls[0][1]
    expect(options).toMatchObject({ format: 'mermaid-dfd' })
    expect(options).not.toHaveProperty('flow_id')
    expect(await screen.findByText('Đã xuất DFD (Mermaid)')).toBeInTheDocument()
  })

  it('bản chữ nêu từng tiến trình, tác nhân kích hoạt (suy ra) và các luồng đọc ghi', async () => {
    mount('dfd')
    await screen.findByRole('group', { name: /Sơ đồ luồng dữ liệu:/ })
    const items = [...document.querySelectorAll('.db-dfd-text li')].map((li) => li.textContent)
    expect(items[0]).toContain('api')
    expect(items[0]).toContain('được kích hoạt bởi Máy khách HTTP (suy ra từ loại điểm vào)')
    expect(items[0]).toContain('tạo (C): orders')
    expect(items[0]).toContain('sửa (U): customers (suy ra từ tên, chắc chắn thấp)')
    expect(items[1]).toContain('jobs')
    expect(items[1]).toContain('Người dùng dòng lệnh')
  })

  it('bộ lọc bảng của toolbar thu gọn sơ đồ; lọc hết thì có nút xoá bộ lọc', async () => {
    mount('dfd')
    await screen.findByRole('group', { name: /Sơ đồ luồng dữ liệu:/ })
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), { target: { value: 'audit' } })
    await screen.findByRole('group', { name: /1 tiến trình, 1 kho dữ liệu/ })
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm bảng hoặc cột' }), { target: { value: 'khong-co-bang-nay' } })
    expect(await screen.findByText('Không tìm thấy bảng hoặc tiến trình phù hợp')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Xoá bộ lọc' }))
    await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })
  })

  it('vượt giới hạn 12 tiến trình thì chỉ vẽ 12 và nói rõ còn ẩn bao nhiêu', async () => {
    const processes = Array.from({ length: 15 }, (_, i) => ({ id: `proc:block:b${i}`, label: `b${i}`, source: 'block' as const, flows: 20 - i, tables: 1, kinds: ['route' as const], file: null, line: null }))
    const dfd = sampleDfd({
      processes,
      entries: processes.map((p) => ({ from: 'ext:route', to: p.id, flows: 1 })),
      flows: processes.map((p) => ({ id: `${p.id}>db:public.orders:read`, process: p.id, store: 'db:public.orders', direction: 'read' as const, flows: 1, ops: ['R' as const], ref_count: 1, refs: [], weak: false }))
    })
    mount('dfd', { dfd })
    await screen.findByRole('group', { name: /12 tiến trình, 1 kho dữ liệu/ })
    expect(screen.getByText(/Đang hiện 12\/15 tiến trình và 1\/1 kho dữ liệu/)).toBeInTheDocument()
  })

  it('tiến trình ở gốc dự án có tên thay thế', async () => {
    const dfd = sampleDfd({ processes: [{ id: 'proc:root', label: '', source: 'root', flows: 2, tables: 1, kinds: ['main'], file: null, line: null }], entries: [{ from: 'ext:main', to: 'proc:root', flows: 2 }], externals: [{ id: 'ext:main', kind: 'main', flows: 2, inferred: true }], flows: [{ id: 'proc:root>db:public.orders:read', process: 'proc:root', store: 'db:public.orders', direction: 'read', flows: 2, ops: ['R'], ref_count: 1, refs: [], weak: false }] })
    mount('dfd', { dfd })
    const svg = await screen.findByRole('group', { name: /Sơ đồ luồng dữ liệu:/ })
    expect(within(svg as unknown as HTMLElement).getByRole('button', { name: /\(gốc dự án\) — 2 luồng/ })).toBeInTheDocument()
  })

  it('rỗng thì giải thích; lỗi tải có nút thử lại', async () => {
    mount('dfd', { dfd: sampleDfd({ status: 'empty', reason: 'no_flows', processes: [], flows: [], stores: [], entries: [], externals: [] }) })
    expect(await screen.findByText('Dự án chưa có luồng nào để dựng sơ đồ')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: /Sơ đồ luồng dữ liệu:/ })).toBeNull()
  })

  it('có luồng nhưng không chạm bảng thì nói thẳng', async () => {
    mount('dfd', { dfd: sampleDfd({ status: 'empty', reason: 'no_links', processes: [], flows: [], stores: [], entries: [], externals: [] }) })
    expect(await screen.findByText('Chưa có luồng nào đọc hoặc ghi bảng')).toBeInTheDocument()
  })

  it('lỗi tải hiện thông báo và nút thử lại gọi engine lần nữa', async () => {
    const { database } = mount('dfd', { dfd: new Error('engine lỗi') })
    expect(await screen.findByRole('alert')).toHaveTextContent('engine lỗi')
    database.dfd.mockImplementation(async () => sampleDfd())
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    await screen.findByRole('group', { name: /Sơ đồ luồng dữ liệu:/ })
    expect(database.dfd).toHaveBeenCalledTimes(2)
  })
})

const byLevel = (level: number) => (level === 0 ? sampleDfdLevel0() : level === 2 ? sampleDfdLevel2() : sampleDfd())

describe('DatabaseView: DFD nhiều cấp', () => {
  const levelPill = (name: RegExp) => screen.getByRole('button', { name })

  it('mức 1 là mặc định, gọi engine như trước và mức 2 bị khoá tới khi chọn một tiến trình', async () => {
    const { database } = mount('dfd', { dfd: byLevel })
    await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })
    expect(database.dfd).toHaveBeenCalledWith('p1')
    expect(levelPill(/Mức 1 · Tiến trình/)).toHaveAttribute('aria-pressed', 'true')
    expect(levelPill(/Mức 2 · Điểm vào/)).toBeDisabled()
    const svg = screen.getByRole('group', { name: /Sơ đồ luồng dữ liệu:/ }) as unknown as HTMLElement
    fireEvent.click(within(svg).getByRole('button', { name: /api — 3 luồng/ }))
    expect(levelPill(/Mức 2 · Điểm vào/)).toBeEnabled()
  })

  it('mức 0: một hệ thống và một kho "cả CSDL" không mở được Inspector, bộ lọc bảng không áp dụng', async () => {
    const { database } = mount('dfd', { dfd: byLevel })
    await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })
    await userEvent.setup().click(levelPill(/Mức 0 · Ngữ cảnh/))
    const svg = (await screen.findByRole('group', { name: /1 tiến trình, 1 kho dữ liệu/ })) as unknown as HTMLElement
    expect(database.dfd).toHaveBeenLastCalledWith('p1', 0)
    expect(within(svg).getByRole('img', { name: 'Hệ thống — 4 luồng' })).toBeInTheDocument()
    const store = within(svg).getByRole('img', { name: 'Kho dữ liệu Cơ sở dữ liệu (3 bảng)' })
    fireEvent.click(store)
    expect(database.tableUsage).not.toHaveBeenCalled()
    expect(screen.getByText('Toàn hệ thống · 3 bảng · 4 luồng chạm bảng')).toBeInTheDocument()
    expect(levelPill(/Mức 2 · Điểm vào/)).toBeDisabled()
    // Mức 0 chỉ có một kho gom nên không có gì để tìm: ô tìm kiếm ẩn đi.
    expect(screen.queryByRole('searchbox', { name: 'Tìm bảng hoặc cột' })).toBeNull()
  })

  it('chia nhỏ một tiến trình thành điểm vào: đường dẫn, mở mã đúng dòng và quay về mức 1', async () => {
    const { database, onOpenCode } = mount('dfd', { dfd: byLevel })
    const user = userEvent.setup()
    const level1 = (await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })) as unknown as HTMLElement
    fireEvent.click(within(level1).getByRole('button', { name: /api — 3 luồng/ }))
    await user.click(screen.getByRole('button', { name: 'Chia nhỏ thành điểm vào (mức 2)' }))

    const level2 = (await screen.findByRole('group', { name: /2 tiến trình, 2 kho dữ liệu/ })) as unknown as HTMLElement
    expect(database.dfd).toHaveBeenLastCalledWith('p1', 2, 'proc:block:api')
    expect(levelPill(/Mức 2 · Điểm vào/)).toHaveAttribute('aria-pressed', 'true')
    const trail = screen.getByRole('navigation', { name: 'Đường dẫn mức DFD' })
    expect(trail).toHaveTextContent('api')
    expect(within(level2).getByRole('button', { name: /place_order — 1 luồng/ })).toBeInTheDocument()
    fireEvent.click(within(level2).getByRole('button', { name: /place_order — 1 luồng/ }))
    const link = screen.getByRole('button', { name: 'src/app.py:8' })
    await user.click(link)
    expect(onOpenCode).toHaveBeenCalledWith('src/app.py', 8)
    // Ở mức 2 không còn nút chia nhỏ tiếp: điểm vào đã là mức chi tiết nhất.
    expect(screen.queryByRole('button', { name: 'Chia nhỏ thành điểm vào (mức 2)' })).toBeNull()

    await user.click(within(trail).getByRole('button', { name: 'Về mức 1' }))
    await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })
    expect(database.dfd).toHaveBeenLastCalledWith('p1')
  })

  it('tiến trình của mức 2 không còn (lỗi tải) thì tự về mức 1 thay vì kẹt ở lỗi', async () => {
    const { database } = mount('dfd', {
      dfd: (level) => {
        if (level === 2) throw new Error('unknown_process')
        return sampleDfd()
      }
    })
    const user = userEvent.setup()
    const svg = (await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })) as unknown as HTMLElement
    fireEvent.click(within(svg).getByRole('button', { name: /api — 3 luồng/ }))
    await user.click(screen.getByRole('button', { name: 'Chia nhỏ thành điểm vào (mức 2)' }))
    await waitFor(() => expect(database.dfd).toHaveBeenCalledWith('p1', 2, 'proc:block:api'))
    await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(levelPill(/Mức 1 · Tiến trình/)).toHaveAttribute('aria-pressed', 'true')
  })

  it('đổi dự án trả về mức 1 và không xin mức 0/2 của dự án cũ', async () => {
    const { database, switchProject } = mount('dfd', { dfd: byLevel })
    await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })
    await userEvent.setup().click(levelPill(/Mức 0 · Ngữ cảnh/))
    await screen.findByRole('group', { name: /1 tiến trình, 1 kho dữ liệu/ })
    database.dfd.mockClear()
    localStorage.setItem('nexgraph.db.mode:p2', 'dfd')
    switchProject('p2')
    await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })
    // Đổi dự án có thể tải lại sơ đồ nhiều lần (đồ thị cập nhật), nhưng không lần nào mang mức hay tiến trình của dự án cũ.
    expect(database.dfd.mock.calls.length).toBeGreaterThan(0)
    for (const call of database.dfd.mock.calls) expect(call).toEqual(['p2'])
  })

  it('menu Xuất Mermaid DFD gửi đúng mức đang xem', async () => {
    mount('dfd', { dfd: byLevel })
    const user = userEvent.setup()
    await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })
    const exportDfd = async () => {
      await user.click(screen.getByRole('button', { name: 'Xuất' }))
      await user.click(screen.getByRole('menuitem', { name: /Mermaid DFD/ }))
      await waitFor(() => expect(exportMock()).toHaveBeenCalled())
      const options = exportMock().mock.calls.at(-1)?.[1]
      exportMock().mockClear()
      return options
    }
    expect(await exportDfd()).not.toHaveProperty('dfd_level')
    await user.click(levelPill(/Mức 0 · Ngữ cảnh/))
    await screen.findByRole('group', { name: /1 tiến trình, 1 kho dữ liệu/ })
    expect(await exportDfd()).toMatchObject({ format: 'mermaid-dfd', dfd_level: 0 })
    await user.click(levelPill(/Mức 1 · Tiến trình/))
    const level1 = (await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })) as unknown as HTMLElement
    fireEvent.click(within(level1).getByRole('button', { name: /api — 3 luồng/ }))
    await user.click(levelPill(/Mức 2 · Điểm vào/))
    await screen.findByRole('group', { name: /2 tiến trình, 2 kho dữ liệu/ })
    expect(await exportDfd()).toMatchObject({ format: 'mermaid-dfd', dfd_level: 2, process_id: 'proc:block:api' })
  })
})
