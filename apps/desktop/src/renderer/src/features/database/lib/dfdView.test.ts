import { describe, expect, it } from 'vitest'
import { flowTable, sampleDfd, sampleDfdLevel0, sampleDfdLevel2 } from './flowFixtures'
import {
  buildDfdView,
  DFD_ENTRY_CAP,
  DFD_PADDING,
  DFD_PROCESS_BOX,
  DFD_PROCESS_CAP,
  DFD_STORE_BOX,
  edgeRuns,
  isDatabaseStore,
  layoutDfd,
  processSourceLabel,
  processTitle,
  storeTitle
} from './dfdView'

const ALL = (names: string[]) => new Set(names.map((n) => `db:public.${n}`))
const everything = ALL(['orders', 'customers', 'audit_log'])

describe('buildDfdView', () => {
  const dfd = sampleDfd()

  it('không lọc thì giữ mọi tiến trình, kho và đường nối', () => {
    const view = buildDfdView(dfd, { visibleTableIds: everything })
    expect(view.processes.map((p) => p.id)).toEqual(['proc:block:api', 'proc:dir:jobs'])
    expect(view.stores.map((s) => s.label).sort()).toEqual(['audit_log', 'customers', 'orders'])
    expect(view.edges).toHaveLength(4)
    expect(view.externals.map((e) => e.kind)).toEqual(['route', 'cli'])
    expect(view.processesTotal).toBe(2)
    expect(view.storesTotal).toBe(3)
  })

  it('bộ lọc bảng cắt kho, bỏ tiến trình không còn nối tới kho nào và tác nhân của nó', () => {
    const view = buildDfdView(dfd, { visibleTableIds: ALL(['audit_log']) })
    expect(view.processes.map((p) => p.id)).toEqual(['proc:dir:jobs'])
    expect(view.stores.map((s) => s.label)).toEqual(['audit_log'])
    expect(view.externals.map((e) => e.kind)).toEqual(['cli'])
    expect(view.entries.map((e) => e.to)).toEqual(['proc:dir:jobs'])
    expect(buildDfdView(dfd, { visibleTableIds: new Set() }).processes).toEqual([])
  })

  it('giới hạn tiến trình và kho, giữ các cái đông luồng nhất và bỏ đường nối ra ngoài tập đã giữ', () => {
    const view = buildDfdView(dfd, { visibleTableIds: everything, processCap: 1, storeCap: 1 })
    expect(view.processes.map((p) => p.id)).toEqual(['proc:block:api'])
    // orders có 1 + 2 luồng nên thắng customers (1 luồng).
    expect(view.stores.map((s) => s.label)).toEqual(['orders'])
    expect(view.edges.every((e) => e.store === 'db:public.orders' && e.process === 'proc:block:api')).toBe(true)
    expect(view.processesTotal).toBe(2)
    expect(view.storesTotal).toBe(3)
    expect(view.externals.map((e) => e.kind)).toEqual(['route'])
  })

  it('kho xếp theo trọng tâm các tiến trình nối với nó để đường nối ít cắt nhau', () => {
    const view = buildDfdView(dfd, { visibleTableIds: everything })
    expect(view.stores.map((s) => s.label)).toEqual(['orders', 'customers', 'audit_log'])
    const swapped = sampleDfd({ stores: [flowTable('audit_log'), flowTable('customers'), flowTable('orders')] })
    expect(buildDfdView(swapped, { visibleTableIds: everything }).stores.map((s) => s.label)).toEqual(['customers', 'orders', 'audit_log'])
  })
})

describe('DFD mức 0 và mức 2', () => {
  it('mức 0 giữ kho "cả CSDL" dù bộ lọc bảng loại hết bảng, vì kho đó không phải một bảng', () => {
    const dfd = sampleDfdLevel0()
    const view = buildDfdView(dfd, { visibleTableIds: new Set() })
    expect(view.processes.map((p) => p.id)).toEqual(['proc:system'])
    expect(view.stores.map((s) => s.id)).toEqual(['db:*'])
    expect(view.edges).toHaveLength(2)
    expect(view.tableCount).toBe(3)
    expect(view.externals.map((e) => e.kind)).toEqual(['route', 'cli'])
  })

  it('mức 1 vẫn lọc theo bảng nên cùng bộ lọc rỗng làm mất mọi tiến trình', () => {
    expect(buildDfdView(sampleDfd(), { visibleTableIds: new Set() }).processes).toEqual([])
  })

  it('mức 2 lọc theo bảng như mức 1 và chỉ giữ tiến trình còn nối tới một kho thấy được', () => {
    const dfd = sampleDfdLevel2()
    const onlyOrders = buildDfdView(dfd, { visibleTableIds: new Set(['db:public.orders']) })
    expect(onlyOrders.processes.map((p) => p.label)).toEqual(['place_order', 'list_orders'])
    const onlyCustomers = buildDfdView(dfd, { visibleTableIds: new Set(['db:public.customers']) })
    expect(onlyCustomers.processes.map((p) => p.label)).toEqual(['place_order'])
  })

  it('giới hạn tiến trình rộng hơn ở mức 2 (xem đủ điểm vào) và view báo đúng giới hạn đã áp', () => {
    expect(DFD_ENTRY_CAP).toBeGreaterThan(DFD_PROCESS_CAP)
    const entries = Array.from({ length: DFD_ENTRY_CAP + 5 }, (_, i) => ({
      id: `proc:entry:${i}`,
      label: `h${i}`,
      source: 'entry' as const,
      flows: 1,
      tables: 1,
      kinds: ['route' as const],
      file: 'src/app.py',
      line: i + 1
    }))
    const base = sampleDfdLevel2()
    const dfd = sampleDfdLevel2({
      processes: entries,
      entries: entries.map((p) => ({ from: 'ext:route', to: p.id, flows: 1 })),
      flows: entries.map((p) => ({ ...base.flows[2], id: `${p.id}>db:public.orders:read`, process: p.id }))
    })
    const view = buildDfdView(dfd, { visibleTableIds: new Set(['db:public.orders']) })
    expect(view.processes).toHaveLength(DFD_ENTRY_CAP)
    expect(view.processesTotal).toBe(DFD_ENTRY_CAP + 5)
    expect(view.processCap).toBe(DFD_ENTRY_CAP)
    const level1 = buildDfdView(sampleDfd(), { visibleTableIds: everything })
    expect(level1.processCap).toBe(DFD_PROCESS_CAP)
  })

  it('kho gom nói rõ số bảng thật; bảng thường giữ tên rút gọn', () => {
    const [database] = sampleDfdLevel0().stores
    expect(isDatabaseStore(database)).toBe(true)
    expect(storeTitle(database, 3)).toBe('Cơ sở dữ liệu (3 bảng)')
    expect(isDatabaseStore(flowTable('orders'))).toBe(false)
    expect(storeTitle(flowTable('orders'), 3)).toBe('orders')
  })

  it('tên và nguồn của tiến trình hệ thống và điểm vào', () => {
    expect(processTitle({ label: '', source: 'system' })).toBe('Hệ thống')
    expect(processTitle({ label: 'place_order', source: 'entry' })).toBe('place_order')
    expect(processSourceLabel('system')).toBe('toàn hệ thống')
    expect(processSourceLabel('entry')).toBe('điểm vào')
  })

  it('bố cục mức 0 và mức 2 dùng cùng ba cột nên không cần nhánh riêng', () => {
    const level0 = layoutDfd(buildDfdView(sampleDfdLevel0(), { visibleTableIds: new Set() }))
    expect(level0.processes).toHaveLength(1)
    expect(level0.stores).toHaveLength(1)
    expect(level0.edges).toHaveLength(2)
    const level2 = layoutDfd(buildDfdView(sampleDfdLevel2(), { visibleTableIds: new Set(['db:public.orders', 'db:public.customers']) }))
    expect(level2.processes).toHaveLength(2)
    expect(level2.edges).toHaveLength(3)
  })
})

describe('nhãn tiến trình và hướng mũi tên', () => {
  it('tiến trình ở gốc dự án có nhãn rỗng nên có tên thay thế; nguồn tên nói rõ khối hay thư mục', () => {
    expect(processTitle({ label: '', source: 'root' })).toBe('(gốc dự án)')
    expect(processTitle({ label: 'api', source: 'block' })).toBe('api')
    expect(processSourceLabel('block')).toBe('khối kiến trúc')
    expect(processSourceLabel('directory')).toBe('thư mục')
    expect(processSourceLabel('root')).toBe('gốc dự án')
  })

  it('đọc đi từ kho tới tiến trình; ghi và di trú đi từ tiến trình tới kho', () => {
    expect(edgeRuns('read')).toBe('store-to-process')
    expect(edgeRuns('write')).toBe('process-to-store')
    expect(edgeRuns('migrate')).toBe('process-to-store')
  })
})

describe('layoutDfd', () => {
  const view = buildDfdView(sampleDfd(), { visibleTableIds: everything })
  const layout = layoutDfd(view)

  it('ba cột từ trái sang phải: tác nhân, tiến trình, kho dữ liệu', () => {
    const maxExt = Math.max(...layout.externals.map((b) => b.x + b.w))
    expect(layout.processes.every((b) => b.x > maxExt)).toBe(true)
    expect(layout.stores.every((b) => b.x > layout.processes[0].x + DFD_PROCESS_BOX.w)).toBe(true)
    expect(layout.width).toBe(layout.stores[0].x + DFD_STORE_BOX.w + DFD_PADDING)
    expect(layout.height).toBeGreaterThanOrEqual(DFD_PADDING * 2 + DFD_PROCESS_BOX.h)
  })

  it('hộp trong một cột không chồng nhau', () => {
    for (const boxes of [layout.externals, layout.processes, layout.stores]) {
      for (let i = 1; i < boxes.length; i++) expect(boxes[i].y).toBeGreaterThanOrEqual(boxes[i - 1].y + boxes[i - 1].h)
    }
  })

  it('mũi tên luôn ở cuối đường: ghi kết thúc ở kho, đọc kết thúc ở tiến trình', () => {
    const proc = layout.processes.find((b) => b.item.id === 'proc:block:api')
    const store = layout.stores.find((b) => b.item.id === 'db:public.orders')
    if (!proc || !store) throw new Error('thiếu hộp')
    const write = layout.edges.find((e) => e.edge.id === 'proc:block:api>db:public.orders:write')
    const read = layout.edges.find((e) => e.edge.id === 'proc:block:api>db:public.orders:read')
    // Cặp này có hai đường nên lệch ±6px quanh tâm hộp: đường ghi (đầu tiên) lệch lên, đường đọc lệch xuống.
    expect(write?.path.startsWith(`M ${proc.x + proc.w} ${proc.y + proc.h / 2 - 6} `)).toBe(true)
    expect(write?.path.endsWith(` ${store.x} ${store.y + store.h / 2 - 6}`)).toBe(true)
    expect(read?.path.startsWith(`M ${store.x} ${store.y + store.h / 2 + 6} `)).toBe(true)
    expect(read?.path.endsWith(` ${proc.x + proc.w} ${proc.y + proc.h / 2 + 6}`)).toBe(true)
  })

  it('cặp tiến trình–kho vừa đọc vừa ghi tách hai đường song song để thấy cả hai mũi tên', () => {
    const pair = layout.edges.filter((e) => e.edge.store === 'db:public.orders' && e.edge.process === 'proc:block:api')
    expect(pair).toHaveLength(2)
    expect(pair[0].labelY).not.toBe(pair[1].labelY)
    const single = layout.edges.find((e) => e.edge.store === 'db:public.customers')
    const proc = layout.processes.find((b) => b.item.id === 'proc:block:api')
    if (!single || !proc) throw new Error('thiếu')
    expect(single.path.startsWith(`M ${proc.x + proc.w} ${proc.y + proc.h / 2} `)).toBe(true)
  })

  it('đường vào nối đúng tác nhân với tiến trình của nó', () => {
    expect(layout.entries).toHaveLength(2)
    const first = layout.entries.find((e) => e.entry.to === 'proc:dir:jobs')
    const ext = layout.externals.find((b) => b.item.id === 'ext:cli')
    const proc = layout.processes.find((b) => b.item.id === 'proc:dir:jobs')
    if (!first || !ext || !proc) throw new Error('thiếu')
    expect(first.path.startsWith(`M ${ext.x + ext.w} ${ext.y + ext.h / 2} `)).toBe(true)
    expect(first.path.endsWith(` ${proc.x} ${proc.y + proc.h / 2}`)).toBe(true)
  })

  it('chế độ rỗng vẫn cho kích thước hợp lệ', () => {
    const empty = layoutDfd(buildDfdView(sampleDfd(), { visibleTableIds: new Set() }))
    expect(empty.processes).toEqual([])
    expect(empty.width).toBeGreaterThan(0)
    expect(empty.height).toBeGreaterThan(0)
  })
})
