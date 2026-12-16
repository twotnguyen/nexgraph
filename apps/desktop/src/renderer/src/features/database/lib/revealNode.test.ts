import { describe, expect, it } from 'vitest'
import { revealCenter } from './revealNode'

const size = { width: 1000, height: 600 }
const viewport = { x: 0, y: 0, zoom: 1 }
const node = (x: number, y: number) => ({ x, y, width: 200, height: 100 })

describe('revealCenter', () => {
  it('nút đã nằm trong phần nhìn thấy thì không dời khung', () => {
    expect(revealCenter({ node: node(100, 100), viewport, size, insetRight: 340 })).toBeNull()
  })

  it('nút bị bảng thông tin nổi che thì đưa vào giữa phần còn lại', () => {
    expect(revealCenter({ node: node(700, 100), viewport, size, insetRight: 340 })).toEqual({ x: 800 + 170, y: 150 })
    expect(revealCenter({ node: node(700, 100), viewport, size, insetRight: 0 })).toBeNull()
  })

  it('nút ngoài khung theo chiều dọc cũng được đưa vào', () => {
    expect(revealCenter({ node: node(100, 900), viewport, size, insetRight: 0 })).toEqual({ x: 200, y: 950 })
  })

  it('phần che được quy đổi theo mức phóng', () => {
    expect(revealCenter({ node: node(1500, 100), viewport: { x: 0, y: 0, zoom: 0.5 }, size, insetRight: 340 })).toEqual({ x: 1600 + 340, y: 150 })
  })

  it('nút cao hơn khung và đang phủ kín khung thì không dời', () => {
    expect(revealCenter({ node: { x: 100, y: -200, width: 200, height: 1200 }, viewport, size, insetRight: 0 })).toBeNull()
  })

  it('khung chưa có kích thước thì không làm gì', () => {
    expect(revealCenter({ node: node(5000, 5000), viewport, size: { width: 0, height: 0 }, insetRight: 0 })).toBeNull()
  })
})
