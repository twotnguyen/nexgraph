// @vitest-environment jsdom

import type { MapEdge, MapNode } from '@nexgraph/contracts/graph-types'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../test-utils'
import { computeSigmaEdgeHash, computeSigmaLayout, type SigmaLayoutRequest, type SigmaLayoutResponse } from './fa2Worker'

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
    graph: { getNodeAttribute: (id: string, k: string) => unknown }
    settings: Record<string, unknown>
    constructor(graph: { getNodeAttribute: (id: string, k: string) => unknown }, container: unknown, settings: Record<string, unknown>) {
      this.graph = graph
      this.settings = settings
      ctorSpy(graph, container, settings)
    }
    on = sigmaOnSpy
    off = vi.fn()
    resize = vi.fn()
    refresh = vi.fn()
    scheduleRefresh = vi.fn()
    setSetting = vi.fn()
    graphToViewport = graphToViewportSpy
    getNodeDisplayData = vi.fn(() => ({ x: 0.5, y: 0.5 }))
    getCamera = () => ({ ...camera, animate: vi.fn(async () => {}) })
    kill = vi.fn()
  }
}))

vi.mock('sigma/rendering', () => ({
  drawDiscNodeLabel: vi.fn()
}))

import { labelThresholdFor, resolveMapNodeId, SigmaView } from './SigmaView'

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
  it('LIVE-P0-04: nâng ngưỡng labelRenderedSizeThreshold theo mật độ nút (<=18: 0, 19..50: 5, >50: 7)', () => {
    expect(labelThresholdFor(6)).toBe(0)
    expect(labelThresholdFor(18)).toBe(0)
    expect(labelThresholdFor(19)).toBe(5)
    expect(labelThresholdFor(50)).toBe(5)
    expect(labelThresholdFor(51)).toBe(7)
    expect(labelThresholdFor(300)).toBe(7)
  })

  it('P0-02: resolveMapNodeId ánh xạ được file:/dir:, đường dẫn thô, symbol#kind và thư mục cha', () => {
    const mapNodes: MapNode[] = [
      { id: 'file:src/app.ts', label: 'app.ts', kind: 'file', files: 1, symbols: 3, community: 0, drillable: false },
      { id: 'dir:src/auth', label: 'auth', kind: 'directory', files: 4, symbols: 10, community: 1, drillable: true }
    ]
    expect(resolveMapNodeId('file:src/app.ts', mapNodes)).toBe('file:src/app.ts')
    expect(resolveMapNodeId('src/app.ts', mapNodes)).toBe('file:src/app.ts')
    expect(resolveMapNodeId('src/app.ts#file', mapNodes)).toBe('file:src/app.ts')
    expect(resolveMapNodeId('src\\app.ts::bootstrap#function', mapNodes)).toBe('file:src/app.ts')
    expect(resolveMapNodeId('src/auth/login.ts::signIn#function', mapNodes)).toBe('dir:src/auth')
    expect(resolveMapNodeId('other/unknown.ts', mapNodes)).toBeNull()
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

  it('B02: computeSigmaLayout chạy Force/Tree/Circles/Noverlap với tập cạnh bất biến', () => {
    const nodes = [
      { id: 'a', size: 6, community: 0 },
      { id: 'b', size: 5, community: 0 },
      { id: 'c', size: 5, community: 1 },
      { id: 'd', size: 4, community: null }
    ]
    const edges = [
      { source: 'a', target: 'b', weight: 2 },
      { source: 'b', target: 'c', weight: 1 },
      { source: 'c', target: 'd', weight: 1 }
    ]
    const hashes = new Set<string>()
    for (const layout of ['force', 'tree', 'circles', 'noverlap'] as const) {
      const res = computeSigmaLayout({ generation: 1, layout, nodeIds: nodes.map((n) => n.id), nodes, edges })
      hashes.add(res.edgeHash)
      expect(Object.keys(res.positions).sort()).toEqual(['a', 'b', 'c', 'd'])
      for (const pt of Object.values(res.positions)) {
        expect(Number.isFinite(pt.x)).toBe(true)
        expect(Number.isFinite(pt.y)).toBe(true)
      }
    }
    expect(hashes.size).toBe(1)
    expect([...hashes][0]).toBe(computeSigmaEdgeHash(edges))
  })

  it('test_late_layout_cannot_replace_selection: worker bố cục cũ trả về muộn không ghi đè bố cục mới hay selection', async () => {
    const user = userEvent.setup()
    const nodes = [node(1), node(2), node(3)]
    const edges = [{ source: 'file:f1.py', target: 'file:f2.py', weight: 1, types: { CALLS: 1 } }]

    const deferredTree: { req?: SigmaLayoutRequest; resolve?: (res: SigmaLayoutResponse) => void } = {}
    const runner = vi.fn((req: SigmaLayoutRequest) => {
      if (req.layout === 'tree') {
        return new Promise<SigmaLayoutResponse>((resolve) => {
          deferredTree.req = req
          deferredTree.resolve = resolve
        })
      }
      if (req.layout === 'circles') {
        return Promise.resolve<SigmaLayoutResponse>({
          generation: req.generation,
          layout: 'circles',
          positions: { 'file:f1.py': { x: 111, y: 111 }, 'file:f2.py': { x: 222, y: 222 }, 'file:f3.py': { x: 333, y: 333 } },
          edgeHash: computeSigmaEdgeHash(req.edges)
        })
      }
      return Promise.resolve(computeSigmaLayout(req))
    })

    const onNodeClick = vi.fn()
    render(
      <SigmaView
        nodes={nodes}
        edges={edges}
        focusNodeId="file:f2.py"
        layoutRunner={runner}
        onNodeClick={onNodeClick}
        onEdgeClick={vi.fn()}
        onStageClick={vi.fn()}
        onUnsupported={vi.fn()}
      />
    )
    await waitFor(() => expect(ctorSpy).toHaveBeenCalledTimes(1))
    const graphInstance = ctorSpy.mock.calls[0][0] as { getNodeAttribute: (id: string, k: string) => unknown }

    const layoutSelect = screen.getByRole('combobox', { name: 'Thuật toán bố cục' })
    // Yêu cầu layout1 (tree) nhưng chưa trả về ngay
    await user.selectOptions(layoutSelect, 'tree')
    expect(deferredTree.req?.layout).toBe('tree')

    // Chuyển tiếp sang layout2 (circles) và hoàn tất trước layout1
    await user.selectOptions(layoutSelect, 'circles')
    await waitFor(() => expect(graphInstance.getNodeAttribute('file:f1.py', 'x')).toBe(111))

    // Giờ layout1 (generation cũ) mới trả kết quả muộn với toạ độ -999 -> bị bỏ qua hoàn toàn
    await act(async () => {
      const req = deferredTree.req
      if (!req) throw new Error('expected deferred tree request')
      deferredTree.resolve?.({
        generation: req.generation,
        layout: 'tree',
        positions: { 'file:f1.py': { x: -999, y: -999 }, 'file:f2.py': { x: -999, y: -999 }, 'file:f3.py': { x: -999, y: -999 } },
        edgeHash: computeSigmaEdgeHash(req.edges)
      })
      await Promise.resolve()
    })

    expect(graphInstance.getNodeAttribute('file:f1.py', 'x')).toBe(111)
    const stage = document.querySelector('.map-stage') as HTMLElement
    expect(stage).toHaveAttribute('data-layout', 'circles')
    expect(stage).toHaveAttribute('data-edge-hash', computeSigmaEdgeHash(edges))
  })

  it('B02: hỗ trợ gộp/mở cụm, neo nhãn, ẩn cạnh phụ khi kéo và bảng fallback bàn phím', async () => {
    const user = userEvent.setup()
    const nodes: MapNode[] = [
      { id: 'file:a.py', label: 'a.py', kind: 'file', files: 1, symbols: 2, community: 0, community_label: 'Auth', drillable: false },
      { id: 'file:b.py', label: 'b.py', kind: 'file', files: 1, symbols: 2, community: 0, community_label: 'Auth', drillable: false },
      { id: 'file:c.py', label: 'c.py', kind: 'file', files: 1, symbols: 2, community: 1, community_label: 'Data', drillable: false }
    ]
    const edges: MapEdge[] = [
      { source: 'file:a.py', target: 'file:b.py', weight: 2, types: { CALLS: 2 } },
      { source: 'file:b.py', target: 'file:c.py', weight: 1, types: { IMPORTS: 1 } }
    ]
    const onNodeClick = vi.fn()
    render(
      <SigmaView
        nodes={nodes}
        edges={edges}
        focusNodeId="file:a.py"
        onNodeClick={onNodeClick}
        onEdgeClick={vi.fn()}
        onStageClick={vi.fn()}
        onUnsupported={vi.fn()}
      />
    )
    await waitFor(() => expect(ctorSpy).toHaveBeenCalledTimes(1))
    const hashBefore = (document.querySelector('.map-stage') as HTMLElement).dataset.edgeHash

    // 1. Neo nhãn cho nút đang focus
    const pinBtn = screen.getByRole('button', { name: 'Neo nhãn' })
    await user.click(pinBtn)
    expect(pinBtn).toHaveAttribute('aria-pressed', 'true')

    // 2. Ẩn cạnh phụ (weight <= 1) khi đang kéo (downStage -> mouseup)
    const settings = ctorSpy.mock.calls[0][2] as { edgeReducer: (edge: string, data: Record<string, unknown>) => Record<string, unknown> }
    const graphObj = ctorSpy.mock.calls[0][0] as { edges: () => string[] }
    const allEdgeKeys = graphObj.edges()
    const downStageHandler = sigmaOnSpy.mock.calls.find(([ev]) => ev === 'downStage')?.[1] as (() => void) | undefined
    expect(downStageHandler).toBeDefined()
    act(() => { downStageHandler?.() })
    const hiddenDuringDrag = allEdgeKeys.map((k) => settings.edgeReducer(k, {})).some((res) => res.hidden === true)
    expect(hiddenDuringDrag).toBe(true)
    act(() => { fireEvent.mouseUp(window) })
    const allVisibleAfterDrag = allEdgeKeys.map((k) => settings.edgeReducer(k, {})).every((res) => !res.hidden)
    expect(allVisibleAfterDrag).toBe(true)

    // 3. Gộp cụm -> 2 siêu nút com:0 và com:1, hash tập cạnh gốc giữ nguyên
    await user.click(screen.getByRole('button', { name: 'Gộp cụm' }))
    await waitFor(() => expect(ctorSpy).toHaveBeenCalledTimes(2))
    expect((document.querySelector('.map-stage') as HTMLElement).dataset.edgeHash).toBe(hashBefore)
    await user.click(screen.getByRole('button', { name: 'Mở cụm' }))
    await waitFor(() => expect(ctorSpy).toHaveBeenCalledTimes(3))

    // 4. Bảng bàn phím thay thế WebGL: ArrowDown + Enter chọn nút
    await user.click(screen.getByRole('button', { name: 'Dạng bảng' }))
    const grid = await screen.findByRole('grid', { name: 'Danh sách nút bản đồ' })
    const rows = within(grid).getAllByRole('row')
    // rows[0] là header, rows[1] là a.py, rows[2] là b.py
    rows[1].focus()
    fireEvent.keyDown(rows[1], { key: 'ArrowDown' })
    fireEvent.keyDown(rows[2], { key: 'Enter' })
    expect(onNodeClick).toHaveBeenCalledWith('file:b.py')
  })

  it('worker.terminate() được gọi khi unmount hoặc đổi layout, và postMessage lỗi fallback an toàn', async () => {
    const user = userEvent.setup()
    const workers: Array<{ terminate: ReturnType<typeof vi.fn>; postMessage: ReturnType<typeof vi.fn>; onmessage: ((ev: MessageEvent) => void) | null }> = []
    class FakeWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null
      onerror: ((ev: Event) => void) | null = null
      terminate = vi.fn()
      postMessage = vi.fn((req: SigmaLayoutRequest) => {
        if (req.layout === 'force') {
          queueMicrotask(() => {
            this.onmessage?.({ data: computeSigmaLayout(req) } as MessageEvent)
          })
        }
      })
      constructor() { workers.push(this) }
    }
    vi.stubGlobal('Worker', FakeWorker)
    try {
      const nodes = [node(1), node(2), node(3)]
      const edges = [{ source: 'file:f1.py', target: 'file:f2.py', weight: 1, types: { CALLS: 1 } }]
      const view = render(
        <SigmaView
          nodes={nodes}
          edges={edges}
          onNodeClick={vi.fn()}
          onEdgeClick={vi.fn()}
          onStageClick={vi.fn()}
          onUnsupported={vi.fn()}
        />
      )
      await waitFor(() => expect(ctorSpy).toHaveBeenCalledTimes(1))

      // Đổi layout sang tree (worker treo không reply) -> đổi tiếp sang circles -> worker của tree bị terminate()
      const select = screen.getByRole('combobox', { name: 'Thuật toán bố cục' })
      await user.selectOptions(select, 'tree')
      const treeWorker = workers[1]
      expect(treeWorker).toBeDefined()
      await user.selectOptions(select, 'circles')
      expect(treeWorker.terminate).toHaveBeenCalledTimes(1)

      // Unmount khi worker circles đang chạy -> worker của circles cũng bị terminate()
      const circlesWorker = workers[2]
      view.unmount()
      expect(circlesWorker.terminate).toHaveBeenCalledTimes(1)

      // postMessage ném lỗi -> terminate() + fallback synchronous computeSigmaLayout
      class ThrowingWorker {
        onmessage: ((ev: MessageEvent) => void) | null = null
        onerror: ((ev: Event) => void) | null = null
        terminate = vi.fn()
        postMessage = vi.fn(() => { throw new Error('postMessage failed') })
      }
      const throwingInstances: ThrowingWorker[] = []
      vi.stubGlobal('Worker', class extends ThrowingWorker {
        constructor() { super(); throwingInstances.push(this) }
      })
      render(
        <SigmaView
          nodes={nodes}
          edges={edges}
          onNodeClick={vi.fn()}
          onEdgeClick={vi.fn()}
          onStageClick={vi.fn()}
          onUnsupported={vi.fn()}
        />
      )
      await waitFor(() => expect(ctorSpy).toHaveBeenCalledTimes(2))
      expect(throwingInstances[0]?.terminate).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('chỉ cập nhật lastAppliedLayoutRef sau khi runLayout resolve thành công; lỗi hiện role=alert và không kẹt layout', async () => {
    const user = userEvent.setup()
    const nodes = [node(1), node(2), node(3)]
    const edges = [{ source: 'file:f1.py', target: 'file:f2.py', weight: 1, types: { CALLS: 1 } }]
    let failTree = true
    const runner = vi.fn((req: SigmaLayoutRequest) => {
      if (req.layout === 'tree' && failTree) {
        return Promise.reject(new Error('layout worker failed'))
      }
      if (req.layout === 'tree') {
        return Promise.resolve<SigmaLayoutResponse>({
          generation: req.generation,
          layout: 'tree',
          positions: { 'file:f1.py': { x: 444, y: 444 }, 'file:f2.py': { x: 555, y: 555 }, 'file:f3.py': { x: 666, y: 666 } },
          edgeHash: computeSigmaEdgeHash(req.edges)
        })
      }
      return Promise.resolve(computeSigmaLayout(req))
    })

    render(
      <SigmaView
        nodes={nodes}
        edges={edges}
        layoutRunner={runner}
        onNodeClick={vi.fn()}
        onEdgeClick={vi.fn()}
        onStageClick={vi.fn()}
        onUnsupported={vi.fn()}
      />
    )
    await waitFor(() => expect(ctorSpy).toHaveBeenCalledTimes(1))
    const graphInstance = ctorSpy.mock.calls[0][0] as { getNodeAttribute: (id: string, k: string) => unknown }

    const select = screen.getByRole('combobox', { name: 'Thuật toán bố cục' })
    await user.selectOptions(select, 'tree')
    expect(await screen.findByRole('alert')).toHaveTextContent('layout worker failed')

    // Vì tree thất bại, lastAppliedLayoutRef không bị kẹt ở 'tree': quay lại 'force' rồi chọn lại 'tree' thành công phải chạy lại runner và cập nhật vị trí.
    failTree = false
    await user.selectOptions(select, 'force')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    await user.selectOptions(select, 'tree')
    await waitFor(() => expect(graphInstance.getNodeAttribute('file:f1.py', 'x')).toBe(444))
  })

  it('G022 UI/lỗi: hyperedges lỗi thật hiện role="alert", dock xếp 2 panel không đè nhau và nút đáy giữ white-space: nowrap', async () => {
    const user = userEvent.setup()
    installNexgraph({
      graph: {
        hyperedges: vi.fn(async () => {
          throw new Error('hyperedges rpc failed')
        })
      }
    })
    const nodes = [node(1), node(2), node(3)]
    const edges = [{ source: 'file:f1.py', target: 'file:f2.py', weight: 1, types: { CALLS: 1 } }]
    render(
      <SigmaView
        projectId="p1"
        nodes={nodes}
        edges={edges}
        onNodeClick={vi.fn()}
        onEdgeClick={vi.fn()}
        onStageClick={vi.fn()}
        onUnsupported={vi.fn()}
      />
    )
    await waitFor(() => expect(ctorSpy).toHaveBeenCalledTimes(1))

    const controls = screen.getByRole('group', { name: 'Điều khiển thu phóng bản đồ' })
    expect(controls.style.flexWrap).toBe('wrap')
    expect(controls.style.bottom).toBe('46px')
    expect(within(controls).getByRole('combobox', { name: 'Thuật toán bố cục' }).style.minWidth).toBe('88px')
    expect(within(controls).getByRole('button', { name: 'Vùng cộng đồng' }).style.whiteSpace).toBe('nowrap')

    await user.click(within(controls).getByRole('button', { name: 'Vai trò' }))
    let dock = document.querySelector('.map-panels-dock') as HTMLElement
    expect(dock).not.toBeNull()
    expect(dock).toContainElement(screen.getByRole('region', { name: 'Phân tích vai trò & điểm nối (B07)' }))

    // Mở Siêu cạnh sẽ tự đóng Vai trò để không che kín bản đồ giữa màn hình.
    await user.click(within(controls).getByRole('button', { name: 'Siêu cạnh' }))
    dock = document.querySelector('.map-panels-dock') as HTMLElement
    expect(dock).not.toBeNull()
    expect(screen.queryByRole('region', { name: 'Phân tích vai trò & điểm nối (B07)' })).toBeNull()
    const heRegion = screen.getByRole('region', { name: 'Lớp siêu cạnh' })
    expect(dock).toContainElement(heRegion)
    expect(await within(heRegion).findByRole('alert')).toHaveTextContent('hyperedges rpc failed')
    expect(within(heRegion).queryByText(/Chưa có siêu cạnh nào/)).toBeNull()
  })
})
