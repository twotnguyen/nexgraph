import { describe, expect, it } from 'vitest'
import { flowTable, sampleDfd } from './flowFixtures'
import {
  buildDfdView,
  DFD_PADDING,
  DFD_PROCESS_BOX,
  DFD_STORE_BOX,
  edgeRuns,
  layoutDfd,
  processSourceLabel,
  processTitle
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

describe('nhãn tiến trình và hướng mũi tên', () => {
  it('tiến trình ở gốc dự án có nhãn rỗng nên có tên thay thế; nguồn tên nói rõ khối hay thư mục', () => {
    expect(processTitle({ id: 'proc:root', label: '', source: 'root', flows: 1, tables: 1, kinds: [] })).toBe('(gốc dự án)')
    expect(processTitle({ id: 'p', label: 'api', source: 'block', flows: 1, tables: 1, kinds: [] })).toBe('api')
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
