// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { setLocale } from '../../../shared/lib/locale'
import { flowList, flowSummary, message, placeOrderDetail } from './flowFixtures'
import {
  FLOW_PAGE_SIZE,
  filterFlows,
  lifelineLabel,
  messageLabel,
  messageSentence,
  opsLabel,
  pageFlows,
  pageOfFlow
} from './flowView'

afterEach(() => setLocale('vi'))

const ids = (...names: string[]) => new Set(names.map((n) => `db:public.${n}`))

describe('opsLabel', () => {
  it('gộp động từ theo thứ tự C R U D W kèm chữ cái; rỗng khi không có thao tác', () => {
    expect(opsLabel(['C'])).toBe('tạo (C)')
    expect(opsLabel(['U', 'C'])).toBe('tạo + sửa (C U)')
    expect(opsLabel(['W'])).toBe('ghi (W)')
    expect(opsLabel([])).toBe('')
  })

  it('đổi theo ngôn ngữ', () => {
    setLocale('en')
    expect(opsLabel(['R', 'D'])).toBe('reads + deletes (R D)')
  })
})

describe('filterFlows', () => {
  const list = flowList([
    flowSummary(1, 'list_orders', ['orders'], { detail: 'GET /orders' }),
    flowSummary(2, 'place_order', ['orders', 'customers'], { block: 'api' }),
    flowSummary(3, 'purge', ['audit_log'], { kind: 'cli', file: 'jobs/purge.py' })
  ])
  const all = ids('orders', 'customers', 'audit_log')

  it('không lọc thì giữ nguyên thứ tự của engine', () => {
    expect(filterFlows(list, { visibleTableIds: all, kind: null, query: '' }).map((f) => f.id)).toEqual([1, 2, 3])
  })

  it('bộ lọc bảng của thanh công cụ: luồng phải chạm ít nhất một bảng còn hiện', () => {
    expect(filterFlows(list, { visibleTableIds: ids('audit_log'), kind: null, query: '' }).map((f) => f.id)).toEqual([3])
    expect(filterFlows(list, { visibleTableIds: ids('customers'), kind: null, query: '' }).map((f) => f.id)).toEqual([2])
    expect(filterFlows(list, { visibleTableIds: new Set(), kind: null, query: '' })).toEqual([])
  })

  it('lọc theo loại điểm vào và từ khoá (tên, tệp, khối, mô tả) không phân biệt hoa thường', () => {
    expect(filterFlows(list, { visibleTableIds: all, kind: 'cli', query: '' }).map((f) => f.id)).toEqual([3])
    expect(filterFlows(list, { visibleTableIds: all, kind: null, query: ' PURGE ' }).map((f) => f.id)).toEqual([3])
    expect(filterFlows(list, { visibleTableIds: all, kind: null, query: 'jobs/' }).map((f) => f.id)).toEqual([3])
    expect(filterFlows(list, { visibleTableIds: all, kind: null, query: 'api' }).map((f) => f.id)).toEqual([2])
    expect(filterFlows(list, { visibleTableIds: all, kind: null, query: 'get /orders' }).map((f) => f.id)).toEqual([1])
    expect(filterFlows(list, { visibleTableIds: all, kind: 'route', query: 'purge' })).toEqual([])
  })
})

describe('phân trang', () => {
  const flows = Array.from({ length: 45 }, (_, i) => flowSummary(i + 1, `f${i + 1}`, ['orders']))

  it('20 luồng mỗi trang, kẹp trang vào khoảng hợp lệ', () => {
    expect(FLOW_PAGE_SIZE).toBe(20)
    expect(pageFlows(flows, 0)).toMatchObject({ page: 0, pageCount: 3 })
    expect(pageFlows(flows, 0).items).toHaveLength(20)
    expect(pageFlows(flows, 2).items.map((f) => f.id)).toEqual([41, 42, 43, 44, 45])
    expect(pageFlows(flows, 99).page).toBe(2)
    expect(pageFlows(flows, -4).page).toBe(0)
    expect(pageFlows(flows, Number.NaN).page).toBe(0)
  })

  it('danh sách rỗng vẫn có một trang trống', () => {
    expect(pageFlows([], 3)).toEqual({ items: [], page: 0, pageCount: 1 })
  })

  it('pageOfFlow trả trang chứa luồng, 0 khi không có', () => {
    expect(pageOfFlow(flows, 1)).toBe(0)
    expect(pageOfFlow(flows, 21)).toBe(1)
    expect(pageOfFlow(flows, 45)).toBe(2)
    expect(pageOfFlow(flows, 999)).toBe(0)
    expect(pageOfFlow(flows, null)).toBe(0)
  })
})

describe('nhãn lifeline và thông điệp', () => {
  const detail = placeOrderDetail()
  const lifelines = new Map(detail.lifelines.map((l) => [l.id, l]))

  it('lifeline mã giữ tên; lifeline CSDL có tiền tố, bản gộp chỉ ghi CSDL', () => {
    expect(lifelineLabel(detail.lifelines[0])).toBe('app')
    expect(lifelineLabel(detail.lifelines[3])).toBe('CSDL: orders')
    expect(lifelineLabel({ id: 'D', kind: 'db', label: '', file: null, tables: ['a', 'b'] })).toBe('CSDL')
    setLocale('en')
    expect(lifelineLabel(detail.lifelines[3])).toBe('DB: orders')
  })

  it('mũi tên gọi hàm: tên hàm, kèm số bước ẩn khi thu gọn', () => {
    expect(messageLabel(detail.messages[0], false)).toBe('place_order_service()')
    expect(messageLabel(message(0, { label: 'save()', collapsed: 3 }), false)).toBe('save() · +3 bước ẩn')
  })

  it('mũi tên tới bảng: thao tác kèm chữ cái; "~" khi yếu; tên bảng khi lifeline CSDL gộp', () => {
    expect(messageLabel(detail.messages[2], false)).toBe('tạo (C)')
    expect(messageLabel(detail.messages[2], true)).toBe('tạo (C) · orders')
    const weak = message(0, { kind: 'read', ops: ['R'], table_label: 'tags', weak: true })
    expect(messageLabel(weak, false)).toBe('đọc (R) ~')
    expect(messageLabel(weak, true)).toBe('đọc (R) ~ · tags')
    expect(messageLabel(message(0, { kind: 'migrate', table_label: 'orders' }), false)).toBe('di trú lược đồ')
  })

  it('câu đọc to có người gửi, đích, thao tác, vị trí mã và cảnh báo yếu', () => {
    expect(messageSentence(detail.messages[1], lifelines, false)).toBe('service → repo: insert_order() (src/service.py:5)')
    expect(messageSentence(detail.messages[2], lifelines, false)).toBe('repo → orders: tạo (C) (src/repo.py:2)')
    const weak = message(0, { kind: 'read', from: 'L2', to: 'T:db:public.orders', ops: ['R'], table_label: 'orders', weak: true, file: null, line: null })
    expect(messageSentence(weak, lifelines, false)).toBe('repo → orders: đọc (R) ~ — suy ra từ tên, chắc chắn thấp')
    expect(messageSentence(message(0, { from: 'zz', to: 'yy', label: 'x()', file: 'a.py', line: null }), lifelines, false)).toBe(' → : x() (a.py)')
  })
})
