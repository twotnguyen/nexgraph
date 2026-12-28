// PR #49 (N1): mở nhiều cửa sổ — cửa sổ mới không được chiếm chỗ cửa sổ chính, và chỉ khi
// cửa sổ cuối đóng mới dọn agent/engine (trước đây đóng một cửa sổ là dọn của tất cả).
import { describe, expect, it, vi } from 'vitest'
import {
  applyWindowZoom,
  isWindowZoomAction,
  toggleWindowFullscreen,
  WINDOW_ZOOM_MAX,
  WINDOW_ZOOM_MIN,
  WindowSet
} from '../src/main/app/windows'

class FakeWindow {
  destroyed = false
  isDestroyed(): boolean { return this.destroyed }
}

describe('WindowSet', () => {
  it('cửa sổ chính là cửa sổ còn sống đầu tiên, cửa sổ mới không ghi đè', () => {
    const set = new WindowSet<FakeWindow>()
    const first = new FakeWindow()
    const second = new FakeWindow()
    set.add(first)
    set.add(second)
    expect(set.main()).toBe(first)
    expect(set.all()).toEqual([first, second])
    expect(set.size).toBe(2)
  })

  it('đóng cửa sổ chính thì chuyển sang cửa sổ còn sống, không báo rỗng', () => {
    const set = new WindowSet<FakeWindow>()
    const first = new FakeWindow()
    const second = new FakeWindow()
    set.add(first)
    set.add(second)
    first.destroyed = true
    expect(set.remove(first)).toEqual({ empty: false })
    expect(set.main()).toBe(second)
    expect(set.all()).toEqual([second])
  })

  it('đóng cửa sổ phụ không đổi cửa sổ chính', () => {
    const set = new WindowSet<FakeWindow>()
    const first = new FakeWindow()
    const second = new FakeWindow()
    set.add(first)
    set.add(second)
    second.destroyed = true
    expect(set.remove(second)).toEqual({ empty: false })
    expect(set.main()).toBe(first)
  })

  it('chỉ cửa sổ cuối đóng mới báo empty (mốc dọn agent)', () => {
    const set = new WindowSet<FakeWindow>()
    const first = new FakeWindow()
    const second = new FakeWindow()
    set.add(first)
    set.add(second)
    first.destroyed = true
    second.destroyed = true
    expect(set.remove(first)).toEqual({ empty: false })
    expect(set.remove(second)).toEqual({ empty: true })
    expect(set.main()).toBeNull()
    expect(set.all()).toEqual([])
  })
})

describe('window fullscreen & zoom helpers', () => {
  it('toggleWindowFullscreen đảo trạng thái toàn màn hình và bỏ qua cửa sổ đã huỷ', () => {
    let full = false
    const win = {
      destroyed: false,
      isDestroyed: () => win.destroyed,
      isFullScreen: () => full,
      setFullScreen: vi.fn((next: boolean) => { full = next })
    }
    expect(toggleWindowFullscreen(win)).toBe(true)
    expect(toggleWindowFullscreen(win)).toBe(false)
    win.destroyed = true
    expect(toggleWindowFullscreen(win)).toBe(false)
    expect(toggleWindowFullscreen(null)).toBe(false)
  })

  it('applyWindowZoom đổi zoom theo bước 0.5, đặt lại về 0 và kẹp trong biên an toàn', () => {
    expect(isWindowZoomAction('in')).toBe(true)
    expect(isWindowZoomAction('out')).toBe(true)
    expect(isWindowZoomAction('reset')).toBe(true)
    expect(isWindowZoomAction('other')).toBe(false)

    let level = 0
    const wc = {
      isDestroyed: () => false,
      getZoomLevel: () => level,
      setZoomLevel: vi.fn((next: number) => { level = next })
    }
    expect(applyWindowZoom(wc, 'in')).toBe(0.5)
    expect(applyWindowZoom(wc, 'in')).toBe(1)
    expect(applyWindowZoom(wc, 'out')).toBe(0.5)
    expect(applyWindowZoom(wc, 'reset')).toBe(0)

    level = WINDOW_ZOOM_MAX
    expect(applyWindowZoom(wc, 'in')).toBe(WINDOW_ZOOM_MAX)
    level = WINDOW_ZOOM_MIN
    expect(applyWindowZoom(wc, 'out')).toBe(WINDOW_ZOOM_MIN)
    expect(applyWindowZoom(null, 'in')).toBe(0)
  })
})
