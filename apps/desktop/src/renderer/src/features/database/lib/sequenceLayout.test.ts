import { describe, expect, it } from 'vitest'
import { message, placeOrderDetail } from './flowFixtures'
import {
  layoutSequence,
  SEQ_COLUMN_WIDTH,
  SEQ_FOOT_PADDING,
  SEQ_HEAD_GAP,
  SEQ_HEAD_HEIGHT,
  SEQ_PADDING_X,
  SEQ_ROW_HEIGHT,
  truncateLabel
} from './sequenceLayout'

describe('truncateLabel', () => {
  it('giữ nhãn vừa chỗ, cắt nhãn dài bằng dấu …, không bao giờ trả chuỗi dài hơn giới hạn', () => {
    expect(truncateLabel('abc', 10)).toBe('abc')
    expect(truncateLabel('abcdefghij', 10)).toBe('abcdefghij')
    expect(truncateLabel('abcdefghijk', 10)).toBe('abcdefghi…')
    expect(truncateLabel('abcdefghijk', 10)).toHaveLength(10)
    expect(truncateLabel('abc', 1)).toBe('…')
    expect(truncateLabel('abc', 0)).toBe('…')
    expect(truncateLabel('abc', 2)).toBe('a…')
  })
})

describe('layoutSequence', () => {
  const layout = layoutSequence(placeOrderDetail())

  it('mỗi lifeline một cột đều nhau và kích thước vừa đủ nội dung', () => {
    expect(layout.lifelines.map((l) => l.cx)).toEqual([0, 1, 2, 3, 4].map((i) => SEQ_PADDING_X + i * SEQ_COLUMN_WIDTH + SEQ_COLUMN_WIDTH / 2))
    expect(layout.width).toBe(SEQ_PADDING_X * 2 + 5 * SEQ_COLUMN_WIDTH)
    const firstRow = SEQ_HEAD_HEIGHT + SEQ_HEAD_GAP
    expect(layout.lifelineTop).toBe(SEQ_HEAD_HEIGHT)
    expect(layout.lifelineBottom).toBe(firstRow + 5 * SEQ_ROW_HEIGHT)
    expect(layout.height).toBe(layout.lifelineBottom + SEQ_FOOT_PADDING)
    expect(layout.lifelines[3]).toMatchObject({ kind: 'db', label: 'CSDL: orders' })
  })

  it('thông điệp xếp từ trên xuống theo thứ tự, mũi tên đi từ cột gửi tới cột nhận', () => {
    const [m0, m1, m2] = layout.messages
    expect(layout.messages.map((m) => m.y)).toEqual([0, 1, 2, 3, 4].map((i) => SEQ_HEAD_HEIGHT + SEQ_HEAD_GAP + i * SEQ_ROW_HEIGHT + SEQ_ROW_HEIGHT / 2))
    expect([m0.x1, m0.x2]).toEqual([layout.lifelines[0].cx, layout.lifelines[1].cx])
    expect([m2.x1, m2.x2]).toEqual([layout.lifelines[2].cx, layout.lifelines[3].cx])
    expect(m1.self).toBe(false)
    expect(m0.labelAnchor).toBe('middle')
    expect(m0.labelX).toBe((m0.x1 + m0.x2) / 2)
    expect(m2).toMatchObject({ kind: 'write', label: 'tạo (C)', file: 'src/repo.py', line: 2, weak: false })
  })

  it('thông điệp gửi cho chính nó vẽ vòng bên phải, nhãn bắt đầu sau vòng', () => {
    const detail = placeOrderDetail({ messages: [message(0, { from: 'L1', to: 'L1', label: 'helper()' })] })
    const [m] = layoutSequence(detail).messages
    expect(m.self).toBe(true)
    expect(m.x1).toBe(m.x2)
    expect(m.labelAnchor).toBe('start')
    expect(m.labelX).toBeGreaterThan(m.x1)
  })

  it('nhãn dài bị cắt vừa khoảng giữa hai lifeline nhưng nhãn đầy đủ vẫn giữ cho tooltip', () => {
    const long = 'a_really_long_function_name_that_cannot_fit_between_two_columns()'
    const [m] = layoutSequence(placeOrderDetail({ messages: [message(0, { label: long })] })).messages
    expect(m.label).toBe(long)
    expect(m.shown.endsWith('…')).toBe(true)
    expect(m.shown.length).toBeLessThan(long.length)
  })

  it('lifeline CSDL gộp: mergedDb bật và nhãn mũi tên có tên bảng', () => {
    const detail = placeOrderDetail({
      lifelines: [
        { id: 'L0', kind: 'code', label: 'app', file: null },
        { id: 'D', kind: 'db', label: '', file: null, tables: ['db:public.orders', 'db:public.customers'] }
      ],
      messages: [message(0, { kind: 'read', from: 'L0', to: 'D', ops: ['R'], table_label: 'orders' })]
    })
    const merged = layoutSequence(detail)
    expect(merged.mergedDb).toBe(true)
    expect(merged.messages[0].label).toBe('đọc (R) · orders')
    expect(layout.mergedDb).toBe(false)
  })

  it('lifeline CSDL gộp chỉ còn một bảng vẫn là gộp (nhận biết theo id, không theo số bảng)', () => {
    const detail = placeOrderDetail({
      lifelines: [
        { id: 'L0', kind: 'code', label: 'app', file: null },
        { id: 'D', kind: 'db', label: '', file: null, tables: ['db:public.orders'] }
      ],
      messages: [message(0, { kind: 'write', from: 'L0', to: 'D', ops: ['U'], table_label: 'orders' })]
    })
    const one = layoutSequence(detail)
    expect(one.mergedDb).toBe(true)
    expect(one.messages[0].label).toBe('sửa (U) · orders')
    // Lifeline riêng của một bảng thì không gộp, nhãn mũi tên không lặp tên bảng.
    const single = layoutSequence(placeOrderDetail({ lifelines: placeOrderDetail().lifelines, messages: placeOrderDetail().messages }))
    expect(single.mergedDb).toBe(false)
  })

  it('luồng không có thông điệp vẫn có một hàng để đường sống không bị dẹt', () => {
    const empty = layoutSequence(placeOrderDetail({ lifelines: [], messages: [] }))
    expect(empty.width).toBe(SEQ_PADDING_X * 2 + SEQ_COLUMN_WIDTH)
    expect(empty.lifelineBottom).toBe(SEQ_HEAD_HEIGHT + SEQ_HEAD_GAP + SEQ_ROW_HEIGHT)
  })
})
