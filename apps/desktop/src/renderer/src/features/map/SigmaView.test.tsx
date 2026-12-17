// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MapNode } from '@nexgraph/contracts/graph-types'

const camera = {
  animatedZoom: vi.fn(async () => {}),
  animatedUnzoom: vi.fn(async () => {}),
  animatedReset: vi.fn(async () => {})
}
const ctorSpy = vi.fn()

const sigmaOnSpy = vi.fn()
const graphToViewportSpy = vi.fn(({ x, y }: { x: number; y: number }) => ({ x: 100 + x * 40, y: 100 + y * 40 }))

vi.mock('sigma', () => ({
  default: class FakeSigma {
    constructor(graph: unknown, container: unknown, settings: Record<string, unknown>) {
      ctorSpy(graph, container, settings)
    }
    on = sigmaOnSpy
    off = vi.fn()
    refresh = vi.fn()
    scheduleRefresh = vi.fn()
    setSetting = vi.fn()
    graphToViewport = graphToViewportSpy
    getCamera = () => camera
    kill = vi.fn()
  }
}))

vi.mock('sigma/rendering', () => ({
  drawDiscNodeLabel: vi.fn()
}))

import { labelThresholdFor, SigmaView } from './SigmaView'

const node = (i: number): MapNode => ({
  id: `file:f${i}.py`, label: `f${i}.py`, kind: 'file', files: 1, symbols: 2, community: 0, drillable: false
})

afterEach(() => {
  cleanup()
  ctorSpy.mockClear()
  sigmaOnSpy.mockClear()
  graphToViewportSpy.mockClear()
  camera.animatedZoom.mockClear()
  camera.animatedUnzoom.mockClear()
  camera.animatedReset.mockClear()
  vi.restoreAllMocks()
})

describe('SigmaView (GUI-02)', () => {
  it('hạ labelRenderedSizeThreshold về 0 với đồ thị <= 50 nút và 6 với đồ thị lớn', () => {
    expect(labelThresholdFor(6)).toBe(0)
    expect(labelThresholdFor(50)).toBe(0)
    expect(labelThresholdFor(51)).toBe(6)
    expect(labelThresholdFor(300)).toBe(6)
  })

  it('hiện spinner khi khởi tạo, truyền ngưỡng nhãn = 0 và có cụm nút + / − / Vừa màn hình điều khiển camera', async () => {
    const nodes = [node(1), node(2), node(3)]
    render(
      <SigmaView
        nodes={nodes}
        edges={[{ source: 'file:f1.py', target: 'file:f2.py', weight: 1, types: { CALLS: 1 } }]}
        onNodeClick={vi.fn()}
        onEdgeClick={vi.fn()}
        onStageClick={vi.fn()}
        onUnsupported={vi.fn()}
      />
    )
    expect(screen.getByRole('status', { name: 'Đang khởi tạo bản đồ…' })).toBeInTheDocument()
    await waitFor(() => expect(ctorSpy).toHaveBeenCalledTimes(1))
    const settings = ctorSpy.mock.calls[0][2] as Record<string, unknown>
    expect(settings.labelRenderedSizeThreshold).toBe(0)
    expect(settings.stagePadding).toBeGreaterThanOrEqual(48)

    expect(screen.queryByRole('status', { name: 'Đang khởi tạo bản đồ…' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Phóng to' }))
    await userEvent.click(screen.getByRole('button', { name: 'Thu nhỏ' }))
    await userEvent.click(screen.getByRole('button', { name: 'Vừa màn hình' }))
    expect(camera.animatedZoom).toHaveBeenCalledTimes(1)
    expect(camera.animatedUnzoom).toHaveBeenCalledTimes(1)
    expect(camera.animatedReset).toHaveBeenCalledTimes(1)
  })

  it('bật Vùng cộng đồng vẽ bao lồi lên canvas 2D phía sau lớp Sigma', async () => {
    const fill = vi.fn()
    const stroke = vi.fn()
    const clearRect = vi.fn()
    const fakeCtx = {
      clearRect,
      setTransform: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      arc: vi.fn(),
      fill,
      stroke,
      fillStyle: '',
      strokeStyle: '',
      globalAlpha: 1,
      lineWidth: 1,
      lineJoin: 'miter',
      lineCap: 'butt'
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)

    const nodes = [node(1), node(2), node(3)]
    render(
      <SigmaView
        nodes={nodes}
        edges={[{ source: 'file:f1.py', target: 'file:f2.py', weight: 1, types: { CALLS: 1 } }]}
        onNodeClick={vi.fn()}
        onEdgeClick={vi.fn()}
        onStageClick={vi.fn()}
        onUnsupported={vi.fn()}
      />
    )
    await waitFor(() => expect(ctorSpy).toHaveBeenCalledTimes(1))

    const hullCanvas = screen.getByTestId('community-hulls-canvas')
    const sigmaBox = screen.getByTestId('sigma')
    expect(hullCanvas).toHaveAttribute('data-active', '0')
    expect(hullCanvas.compareDocumentPosition(sigmaBox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    const toggle = screen.getByRole('button', { name: 'Vùng cộng đồng' })
    await userEvent.click(toggle)

    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(hullCanvas).toHaveAttribute('data-active', '1')
    expect(graphToViewportSpy).toHaveBeenCalled()
    expect(fill).toHaveBeenCalled()
    expect(stroke).toHaveBeenCalled()
  })
})
