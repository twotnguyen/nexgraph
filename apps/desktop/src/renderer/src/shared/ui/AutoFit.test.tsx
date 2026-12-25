// @vitest-environment jsdom
import { fireEvent, render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const flow = vi.hoisted(() => ({
  state: {
    width: 800,
    height: 600,
    domNode: null as HTMLElement | null,
    nodeLookup: new Map([['a', { measured: { width: 100, height: 50 } }]])
  },
  fitView: vi.fn(),
  setViewport: vi.fn(),
  getNodes: () => []
}))

vi.mock('@xyflow/react', () => ({
  useStore: (selector: (state: typeof flow.state) => unknown) => selector(flow.state),
  useReactFlow: () => ({ fitView: flow.fitView, setViewport: flow.setViewport, getNodes: flow.getNodes }),
  getNodesBounds: () => ({ x: 0, y: 0, width: 1, height: 1 }),
  getViewportForBounds: () => ({ x: 0, y: 0, zoom: 1 })
}))

import { AutoFit } from './AutoFit'

beforeEach(() => {
  flow.state.width = 800
  flow.state.domNode = document.createElement('div')
  flow.fitView.mockClear()
  flow.setViewport.mockClear()
})

describe('AutoFit', () => {
  it('mặc định vừa khung lại mỗi khi khung đổi cỡ, kể cả sau khi người dùng chạm vào sơ đồ', () => {
    const view = render(<AutoFit />)
    expect(flow.fitView).toHaveBeenCalledTimes(1)
    fireEvent.pointerDown(flow.state.domNode as HTMLElement)
    flow.state.width = 600
    view.rerender(<AutoFit />)
    expect(flow.fitView).toHaveBeenCalledTimes(2)
  })

  it('until-user-moves: còn tự vừa khung khi chưa ai chạm, thôi hẳn sau khi người dùng cuộn hoặc bấm', () => {
    const view = render(<AutoFit refit="until-user-moves" />)
    expect(flow.fitView).toHaveBeenCalledTimes(1)
    flow.state.width = 700
    view.rerender(<AutoFit refit="until-user-moves" />)
    expect(flow.fitView).toHaveBeenCalledTimes(2)

    fireEvent.wheel(flow.state.domNode as HTMLElement)
    flow.state.width = 600
    view.rerender(<AutoFit refit="until-user-moves" />)
    expect(flow.fitView).toHaveBeenCalledTimes(2)
  })

  it('until-user-moves: đổi resetKey thì vừa khung lại', () => {
    const view = render(<AutoFit refit="until-user-moves" resetKey="a" />)
    fireEvent.pointerDown(flow.state.domNode as HTMLElement)
    view.rerender(<AutoFit refit="until-user-moves" resetKey="b" />)
    expect(flow.fitView).toHaveBeenCalledTimes(2)
  })

  it('until-user-moves: mở ngăn chi tiết (đổi insetRight) không tự dời khung nhìn', () => {
    const view = render(<AutoFit refit="until-user-moves" />)
    view.rerender(<AutoFit refit="until-user-moves" insetRight={340} />)
    expect(flow.fitView).toHaveBeenCalledTimes(1)
    expect(flow.setViewport).not.toHaveBeenCalled()
  })

  it('until-user-moves: có khung nhìn đã lưu thì khôi phục thay vì vừa khung', () => {
    const saved = { x: 12, y: 34, zoom: 0.7 }
    const view = render(<AutoFit refit="until-user-moves" initialViewport={saved} />)
    expect(flow.setViewport).toHaveBeenCalledWith(saved)
    flow.state.width = 500
    view.rerender(<AutoFit refit="until-user-moves" initialViewport={saved} />)
    expect(flow.fitView).not.toHaveBeenCalled()
  })

  it('until-user-moves: đổi resetKey cùng initialViewport mới thì khôi phục khung nhìn mới mà không fitView', () => {
    const saved1 = { x: 10, y: 20, zoom: 0.8 }
    const saved2 = { x: 40, y: 60, zoom: 1.25 }
    const view = render(<AutoFit refit="until-user-moves" resetKey="s1" initialViewport={saved1} />)
    expect(flow.setViewport).toHaveBeenLastCalledWith(saved1)
    flow.fitView.mockClear()
    view.rerender(<AutoFit refit="until-user-moves" resetKey="s2" initialViewport={saved2} />)
    expect(flow.setViewport).toHaveBeenLastCalledWith(saved2)
    expect(flow.fitView).not.toHaveBeenCalled()
  })
})
