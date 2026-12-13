import { describe, expect, it } from 'vitest'
import { pickReadableTarget, READABLE_MAX_ZOOM, READABLE_ZOOM, readableZoom } from './readableView'

const nodes = [
  { id: 'group:public', type: 'dbGroup' },
  { id: 'a', type: 'dbTable' },
  { id: 'b', type: 'dbTable' },
  { id: 'c', type: 'dbTable' },
  { id: 'd', type: 'dbTable' }
]

describe('readableZoom', () => {
  it('nâng mức phóng quá nhỏ lên ngưỡng đọc được', () => {
    expect(readableZoom(0.2)).toBe(READABLE_ZOOM)
    expect(readableZoom(READABLE_ZOOM)).toBe(READABLE_ZOOM)
  })

  it('không thu nhỏ lại khi đã phóng to hơn ngưỡng', () => {
    expect(readableZoom(1.4)).toBe(1.4)
  })

  it('không vượt mức phóng tối đa và chịu được giá trị lạ', () => {
    expect(readableZoom(9)).toBe(READABLE_MAX_ZOOM)
    expect(readableZoom(Number.NaN)).toBe(READABLE_ZOOM)
    expect(readableZoom(Number.POSITIVE_INFINITY)).toBe(READABLE_ZOOM)
  })
})

describe('pickReadableTarget', () => {
  const edges = [
    { source: 'a', target: 'b' },
    { source: 'c', target: 'b' },
    { source: 'd', target: 'b' },
    { source: 'a', target: 'c' }
  ]

  it('ưu tiên bảng đang chọn', () => {
    expect(pickReadableTarget(nodes, edges, 'd')).toEqual({ id: 'd', reason: 'selected' })
  })

  it('không chọn gì thì lấy bảng nhiều quan hệ nhất', () => {
    expect(pickReadableTarget(nodes, edges, null)).toEqual({ id: 'b', reason: 'hub' })
  })

  it('bảng đang chọn không còn trên canvas (đã lọc mất) thì rơi về bảng nhiều quan hệ nhất', () => {
    expect(pickReadableTarget(nodes, edges, 'đã-bị-lọc')).toEqual({ id: 'b', reason: 'hub' })
  })

  it('khung nhóm schema không bao giờ là đích, kể cả khi đang "chọn"', () => {
    expect(pickReadableTarget(nodes, edges, 'group:public')).toEqual({ id: 'b', reason: 'hub' })
    expect(pickReadableTarget([{ id: 'group:public', type: 'dbGroup' }], [], null)).toBeNull()
  })

  it('hoà số quan hệ thì lấy bảng đứng trước; không có quan hệ nào thì lấy bảng đầu', () => {
    expect(pickReadableTarget(nodes, [{ source: 'c', target: 'd' }], null)).toEqual({ id: 'c', reason: 'hub' })
    expect(pickReadableTarget(nodes, [], null)).toEqual({ id: 'a', reason: 'first' })
  })

  it('tự tham chiếu và dây giữa các nút lạ không làm tăng số quan hệ', () => {
    expect(pickReadableTarget(nodes, [{ source: 'a', target: 'a' }], null)).toEqual({ id: 'a', reason: 'first' })
    const mixed = [{ source: 'a', target: 'a' }, { source: 'x', target: 'y' }, { source: 'd', target: 'c' }]
    expect(pickReadableTarget(nodes, mixed, null)).toEqual({ id: 'c', reason: 'hub' })
  })

  it('canvas rỗng thì không có đích', () => {
    expect(pickReadableTarget([], [], 'a')).toBeNull()
  })
})
