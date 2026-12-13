// @vitest-environment jsdom
import { render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { READABLE_ZOOM } from './lib/readableView'

const api = vi.hoisted(() => ({
  nodes: [] as { id: string; type?: string }[],
  edges: [] as { source: string; target: string }[],
  internal: {} as Record<string, { x: number; y: number; w?: number; h?: number; userW?: number; userH?: number }>,
  zoom: 0.3,
  setCenter: vi.fn()
}))

vi.mock('@xyflow/react', () => {
  const instance = {
    getNodes: () => api.nodes,
    getEdges: () => api.edges,
    getZoom: () => api.zoom,
    setCenter: api.setCenter,
    getInternalNode: (id: string) => {
      const n = api.internal[id]
      return n
        ? { internals: { positionAbsolute: { x: n.x, y: n.y } }, measured: { width: n.w, height: n.h }, width: n.userW, height: n.userH }
        : undefined
    }
  }
  return { useReactFlow: () => instance }
})

import { ReadableTrigger } from './ReadableTrigger'

beforeEach(() => {
  api.nodes = [
    { id: 'group', type: 'dbGroup' },
    { id: 'a', type: 'dbTable' },
    { id: 'b', type: 'dbTable' }
  ]
  api.edges = [{ source: 'a', target: 'b' }]
  api.internal = { a: { x: 100, y: 40, w: 200, h: 100 }, b: { x: 600, y: 300, w: 220, h: 60 }, group: { x: 0, y: 0, w: 900, h: 500 } }
  api.zoom = 0.3
  api.setCenter.mockReset()
})

describe('ReadableTrigger', () => {
  it('đưa bảng đang chọn vào giữa khung với mức phóng đọc được', () => {
    const { rerender } = render(<ReadableTrigger seq={0} selectedId="b" />)
    expect(api.setCenter).not.toHaveBeenCalled()
    rerender(<ReadableTrigger seq={1} selectedId="b" />)
    expect(api.setCenter).toHaveBeenCalledTimes(1)
    expect(api.setCenter).toHaveBeenCalledWith(600 + 110, 300 + 30, { zoom: READABLE_ZOOM, duration: 220 })
  })

  it('không chọn gì thì tới bảng nhiều quan hệ nhất, bỏ qua khung nhóm schema', () => {
    api.edges = [
      { source: 'a', target: 'b' },
      { source: 'a', target: 'a' }
    ]
    const { rerender } = render(<ReadableTrigger seq={0} selectedId={null} />)
    rerender(<ReadableTrigger seq={1} selectedId={null} />)
    expect(api.setCenter).toHaveBeenCalledWith(100 + 100, 40 + 50, expect.objectContaining({ zoom: READABLE_ZOOM }))
  })

  it('giữ mức phóng hiện tại nếu đã lớn hơn ngưỡng', () => {
    api.zoom = 1.5
    const { rerender } = render(<ReadableTrigger seq={0} selectedId="a" />)
    rerender(<ReadableTrigger seq={1} selectedId="a" />)
    expect(api.setCenter).toHaveBeenCalledWith(200, 90, expect.objectContaining({ zoom: 1.5 }))
  })

  it('dùng kích thước khai báo khi chưa đo được và toạ độ tuyệt đối của nút nằm trong nhóm', () => {
    api.internal.a = { x: 500, y: 500, userW: 100, userH: 40 }
    const { rerender } = render(<ReadableTrigger seq={0} selectedId="a" />)
    rerender(<ReadableTrigger seq={1} selectedId="a" />)
    expect(api.setCenter).toHaveBeenCalledWith(550, 520, expect.anything())
  })

  it('gắn vào với seq đã lớn hơn 0 (đổi chế độ canvas) thì không tự phóng; render lại cùng seq cũng không', () => {
    const { rerender } = render(<ReadableTrigger seq={4} selectedId="a" />)
    rerender(<ReadableTrigger seq={4} selectedId="b" />)
    expect(api.setCenter).not.toHaveBeenCalled()
    rerender(<ReadableTrigger seq={5} selectedId="b" />)
    expect(api.setCenter).toHaveBeenCalledTimes(1)
    rerender(<ReadableTrigger seq={5} selectedId="a" />)
    expect(api.setCenter).toHaveBeenCalledTimes(1)
  })

  it('canvas rỗng hoặc nút chưa có trong store của React Flow thì im lặng', () => {
    api.nodes = []
    const { rerender } = render(<ReadableTrigger seq={0} selectedId="a" />)
    rerender(<ReadableTrigger seq={1} selectedId="a" />)
    api.nodes = [{ id: 'z', type: 'dbTable' }]
    rerender(<ReadableTrigger seq={2} selectedId="z" />)
    expect(api.setCenter).not.toHaveBeenCalled()
  })
})
