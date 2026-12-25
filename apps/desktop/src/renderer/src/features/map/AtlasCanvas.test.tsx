// @vitest-environment jsdom

import type { ArchEvidence, ProjectMap } from '@nexgraph/contracts/graph-types'
import type { AtlasGraphPayload } from '@nexgraph/contracts/m5-extensions'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../shared/lib/locale'
import { installNexgraph } from '../../test-utils'
import { AtlasCanvas } from './AtlasCanvas'
import {
  applyAtlasFilters,
  buildAtlasPayloadFromMap,
  computeAtlas3DLayout,
  computeCircularAtlasLayout,
  probeVideoCodecSupport,
  projectAtlas3DPoint,
  resolveAtlasScene
} from './atlasLayout'
import { MapView } from './MapView'

vi.mock('./SigmaView', () => ({
  SigmaView: () => <div data-testid="sigma-stub" />
}))

afterEach(() => {
  cleanup()
  setLocale('vi')
  vi.restoreAllMocks()
})

const samplePayload: AtlasGraphPayload = {
  view: 'atlas',
  mode: '2d',
  reduced_motion: false,
  webgl_available: true,
  nodes: [
    {
      id: 'file:src/api/S.ts',
      label: 'S',
      kind: 'file',
      community_id: '0',
      file_count: 4,
      symbol_count: 28,
      coupling_score: 0.92,
      role: 'presentation',
      visible: true
    },
    {
      id: 'file:src/services/AuthService.ts',
      label: 'AuthService',
      kind: 'file',
      community_id: '0',
      file_count: 3,
      symbol_count: 19,
      coupling_score: 0.74,
      role: 'application',
      visible: true
    },
    {
      id: 'file:src/db/UserRepo.ts',
      label: 'UserRepo',
      kind: 'file',
      community_id: '1',
      file_count: 2,
      symbol_count: 12,
      coupling_score: 0.45,
      role: 'data',
      visible: true
    }
  ],
  edges: [
    {
      source: 'file:src/api/S.ts',
      target: 'file:src/services/AuthService.ts',
      relation: 'IMPORTS',
      weight: 4,
      has_evidence: true,
      evidence_file: 'src/api/S.ts',
      evidence_line: 14
    },
    {
      source: 'file:src/services/AuthService.ts',
      target: 'file:src/db/UserRepo.ts',
      relation: 'IMPORTS',
      weight: 2,
      has_evidence: false,
      evidence_file: null,
      evidence_line: null
    }
  ],
  scenes: [
    {
      scene_id: 'scene-1',
      title: 'Toàn cảnh lớp API',
      focus_node_ids: ['file:src/api/S.ts', 'file:src/services/AuthService.ts'],
      hidden_reason: null
    },
    {
      scene_id: 'scene-2',
      title: 'Lõi dịch vụ & dữ liệu',
      focus_node_ids: ['file:src/api/S.ts', 'file:src/db/UserRepo.ts'],
      hidden_reason: null
    },
    {
      scene_id: 'scene-3',
      title: 'Điểm kết tầng dữ liệu',
      focus_node_ids: ['file:src/db/UserRepo.ts'],
      hidden_reason: null
    }
  ],
  selected_hidden_reason: null
}

function stubMatchMedia(reduced: boolean) {
  const listeners = new Set<(event: MediaQueryListEvent) => void>()
  let matches = reduced
  const mq = {
    get matches() {
      return matches
    },
    media: '(prefers-reduced-motion: reduce)',
    onchange: null,
    addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => listeners.add(cb),
    removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => listeners.delete(cb),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true
  }
  vi.stubGlobal('matchMedia', vi.fn(() => mq))
  return {
    setReduced(next: boolean) {
      matches = next
      const ev = { matches: next, media: '(prefers-reduced-motion: reduce)' } as MediaQueryListEvent
      for (const cb of listeners) cb(ev)
    }
  }
}

describe('G045 · AtlasCanvas & atlasLayout', () => {
  it('test_atlas_preserves_membership: giữ nguyên ID qua 2D/list, hiện lý do khi lọc ẩn S và giữ focus khi thoát cảnh', async () => {
    const user = userEvent.setup()
    stubMatchMedia(false)
    const onSelectNode = vi.fn()
    render(
      <AtlasCanvas
        projectId="p1"
        payload={samplePayload}
        webglAvailable={true}
        reducedMotion={false}
        onSelectNode={onSelectNode}
      />
    )

    const root = screen.getByRole('region', { name: 'Atlas 2D kiến trúc' })
    expect(root).toHaveAttribute('data-mode', '2d')
    // Huy hiệu Atlas 2D + 3D + WebM sạch giấy phép Apache-2.0
    expect(screen.getByText(/Atlas 2D · 3D tương tác · Danh sách · Xuất WebM/)).toBeInTheDocument()

    // Chọn nút S và kiểm tra marker bằng chứng trên SVG 2D
    const svg = screen.getByRole('img', { name: 'Sơ đồ Atlas 2D theo cụm' })
    const sNode = svg.querySelector('[data-node-id="file:src/api/S.ts"]') as Element
    expect(sNode).not.toBeNull()
    await user.click(sNode as HTMLElement)
    expect(screen.getByRole('region', { name: 'Thông tin nút đã chọn' })).toHaveTextContent('file:src/api/S.ts')

    const verifiedEdge = svg.querySelector('[data-edge-key="file:src/api/S.ts->file:src/services/AuthService.ts"]')
    const unverifiedEdge = svg.querySelector('[data-edge-key="file:src/services/AuthService.ts->file:src/db/UserRepo.ts"]')
    expect(verifiedEdge).toHaveAttribute('data-has-evidence', 'true')
    expect(unverifiedEdge).toHaveAttribute('data-has-evidence', 'false')

    // Tua sang cảnh thứ 2 (giữ nguyên ID trọng tâm)
    await user.click(screen.getByRole('button', { name: 'Cảnh sau' }))
    const sceneRegion = screen.getByRole('region', { name: 'Các cảnh thuyết trình Atlas (stop_scenes)' })
    const sChip = sceneRegion.querySelector('[data-scene-node-id="file:src/api/S.ts"]') as HTMLElement | null
    if (!sChip) throw new Error('Expected focus chip for file:src/api/S.ts')
    expect(sChip).toHaveAttribute('title', 'file:src/api/S.ts')

    // Ghim/chọn lại S rồi lọc theo tầng "data" làm S tạm ẩn -> không thay thế S bằng nút khác
    await user.click(sChip)
    await user.selectOptions(screen.getByLabelText('Tầng'), 'data')

    const hiddenAlert = screen.getByRole('alert', { name: 'Thông báo nút đang chọn bị ẩn' })
    expect(hiddenAlert).toHaveTextContent('file:src/api/S.ts')
    expect(hiddenAlert).toHaveTextContent(/bộ lọc tầng "data"/)
    // Vẫn giữ nút S trong thẻ thông tin nút đã chọn, không tự nhảy sang UserRepo
    expect(screen.getByRole('region', { name: 'Thông tin nút đã chọn' })).toHaveTextContent('file:src/api/S.ts')

    // Phục hồi bộ lọc đưa đúng S trở lại
    await user.click(within(hiddenAlert).getByRole('button', { name: 'Đặt lại bộ lọc để hiện lại' }))
    expect(screen.queryByRole('alert', { name: 'Thông báo nút đang chọn bị ẩn' })).not.toBeInTheDocument()

    // Chuyển sang Danh sách tương tác và xác nhận cùng tập ID nút & ID cảnh
    const idsIn2d = [...svg.querySelectorAll('[data-node-id]')].map((el) => el.getAttribute('data-node-id')).sort()
    await user.click(screen.getByRole('button', { name: 'Danh sách tương tác' }))
    expect(root).toHaveAttribute('data-mode', 'list')
    const nodeList = screen.getByRole('list', { name: 'Danh sách nút Atlas tương tác' })
    const idsInList = [...nodeList.querySelectorAll('[data-node-id]')].map((el) => el.getAttribute('data-node-id')).sort()
    expect(idsInList).toEqual(idsIn2d)

    // Thoát tua cảnh giữa chừng vẫn giữ nguyên nút S đang focus
    await user.click(screen.getByRole('button', { name: 'Thoát cảnh' }))
    expect(screen.getByRole('region', { name: 'Thông tin nút đã chọn' })).toHaveTextContent('file:src/api/S.ts')
    expect(onSelectNode).toHaveBeenLastCalledWith('file:src/api/S.ts')
  })

  it('tìm nút theo tên/tầng, lọc chỉ cạnh có bằng chứng và mở mã nguồn khi bấm bằng chứng cạnh import', async () => {
    const user = userEvent.setup()
    stubMatchMedia(false)
    const onOpenCode = vi.fn()
    const archEvidence = vi.fn(async () => [] as ArchEvidence[])
    installNexgraph({ graph: { archEvidence } })

    render(
      <AtlasCanvas
        projectId="p1"
        payload={samplePayload}
        webglAvailable={true}
        reducedMotion={false}
        onOpenCode={onOpenCode}
      />
    )

    // Tìm theo tên nút
    await user.type(screen.getByLabelText('Tìm nút'), 'AuthService')
    const svg = screen.getByRole('img', { name: 'Sơ đồ Atlas 2D theo cụm' })
    expect(svg.querySelectorAll('[data-node-id]')).toHaveLength(1)
    expect(svg.querySelector('[data-node-id="file:src/services/AuthService.ts"]')).not.toBeNull()

    await user.click(screen.getByRole('button', { name: 'Đặt lại bộ lọc' }))
    expect(svg.querySelectorAll('[data-node-id]')).toHaveLength(3)

    // Lọc chỉ cạnh có bằng chứng
    await user.click(screen.getByRole('checkbox', { name: /Chỉ cạnh có bằng chứng/ }))
    expect(svg.querySelectorAll('[data-edge-key]')).toHaveLength(1)

    // Bấm vào cạnh có bằng chứng -> hiển thị file:line & gọi onOpenCode
    const evEdge = svg.querySelector('[data-edge-key="file:src/api/S.ts->file:src/services/AuthService.ts"]') as HTMLElement
    await user.click(evEdge)
    const evidencePanel = screen.getByRole('region', { name: 'Bằng chứng cạnh import' })
    expect(evidencePanel).toHaveTextContent('Có bằng chứng')
    await user.click(within(evidencePanel).getByRole('button', { name: 'src/api/S.ts:14' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/api/S.ts', 14)

    // Bỏ lọc để bấm cạnh chưa có bằng chứng inline -> tra archEvidence và báo thiếu bằng chứng rõ ràng
    await user.click(screen.getByRole('checkbox', { name: /Chỉ cạnh có bằng chứng/ }))
    const missingEdge = svg.querySelector(
      '[data-edge-key="file:src/services/AuthService.ts->file:src/db/UserRepo.ts"]'
    ) as HTMLElement
    await user.click(missingEdge)
    await waitFor(() => expect(archEvidence).toHaveBeenCalledWith('p1', 'file:src/services/AuthService.ts', 'file:src/db/UserRepo.ts', 20))
    expect(evidencePanel).toHaveTextContent('Chưa có bằng chứng')
    expect(evidencePanel).toHaveTextContent(/Chưa tìm thấy dòng bằng chứng import/)
  })

  it('fallback khi tắt WebGL hoặc bật prefers-reduced-motion: chuyển sang danh sách tương tác/SVG tĩnh không hoạt cảnh', async () => {
    const user = userEvent.setup()
    const mq = stubMatchMedia(false)

    // 1. Tắt WebGL -> mặc định dùng danh sách tương tác accessible, tìm nút & xem bằng chứng vẫn hoạt động
    const { rerender } = render(
      <AtlasCanvas
        projectId="p1"
        payload={{ ...samplePayload, webgl_available: false }}
        webglAvailable={false}
        reducedMotion={false}
      />
    )
    const root = screen.getByRole('region', { name: 'Atlas 2D kiến trúc' })
    expect(root).toHaveAttribute('data-mode', 'list')
    expect(root).toHaveAttribute('data-webgl-available', 'false')
    expect(screen.getByRole('status', { name: 'Trạng thái chế độ thay thế Atlas' })).toHaveTextContent(/WebGL/)

    const edgeList = screen.getByRole('list', { name: 'Danh sách cạnh import Atlas' })
    await user.click(within(edgeList).getByRole('button', { name: /S → AuthService/ }))
    expect(screen.getByRole('region', { name: 'Bằng chứng cạnh import' })).toHaveTextContent('src/api/S.ts:14')

    // Vẫn cho chuyển sang SVG tĩnh 2D không cần WebGL
    await user.click(screen.getByRole('button', { name: 'SVG tĩnh 2D' }))
    expect(root).toHaveAttribute('data-mode', '2d')
    expect(screen.getByRole('img', { name: 'Sơ đồ Atlas 2D theo cụm' })).toBeInTheDocument()

    // 2. Bật prefers-reduced-motion qua matchMedia -> tự chuyển về danh sách tĩnh và tắt transition/animation
    rerender(<AtlasCanvas projectId="p1" payload={samplePayload} webglAvailable={true} />)
    expect(root).toHaveAttribute('data-mode', '2d')
    act(() => {
      mq.setReduced(true)
    })
    await waitFor(() => expect(root).toHaveAttribute('data-reduced-motion', 'true'))
    expect(root).toHaveAttribute('data-mode', 'list')
    await user.click(screen.getByRole('button', { name: 'SVG tĩnh 2D' }))
    const svg = screen.getByRole('img', { name: 'Sơ đồ Atlas 2D theo cụm' }) as unknown as SVGSVGElement
    expect(svg.style.transition).toBe('none')
  })

  it('atlasLayout: bố cục vòng tròn tất định, tách khỏi scene và xử lý cảnh bị ẩn', () => {
    const map: ProjectMap = {
      parent: null,
      nodes: [
        { id: 'dir:src', label: 'src', kind: 'directory', files: 10, symbols: 80, community: 0, drillable: true },
        { id: 'file:src/a.ts', label: 'a.ts', kind: 'file', files: 1, symbols: 5, community: 0, drillable: false },
        { id: 'file:test/a.test.ts', label: 'a.test.ts', kind: 'file', files: 1, symbols: 4, community: 1, drillable: false }
      ],
      edges: [{ source: 'dir:src', target: 'file:src/a.ts', weight: 3, types: { IMPORTS: 3 } }],
      truncated: false,
      totals: { files: 12, nodes: 3 }
    }
    const built = buildAtlasPayloadFromMap(map)
    expect(built.view).toBe('atlas')
    expect(built.edges[0].has_evidence).toBe(false)

    const g1 = computeCircularAtlasLayout(built.nodes)
    const g2 = computeCircularAtlasLayout(built.nodes)
    expect(g1.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y }))).toEqual(
      g2.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y }))
    )

    const filtered = applyAtlasFilters(built.nodes, built.edges, {
      searchQuery: '',
      layerFilter: 'tests',
      communityFilter: 'all',
      evidenceOnly: false,
      selectedNodeId: 'dir:src'
    })
    expect(filtered.selectedHiddenReason).toContain('bộ lọc tầng "tests"')

    const resolvedScene = resolveAtlasScene(
      { scene_id: 's1', title: 'Cảnh test', focus_node_ids: ['dir:src', 'file:test/a.test.ts'], hidden_reason: null },
      built.nodes,
      filtered.visibleNodeIds
    )
    expect(resolvedScene.presentFocusIds).toEqual(['file:test/a.test.ts'])
    expect(resolvedScene.hiddenFocusIds).toEqual(['dir:src'])
    expect(resolvedScene.hiddenReason).toContain('dir:src')
  })

  it('MapView tích hợp tab Atlas 2D: đặt toolbar ở luồng dọc không đè lên AtlasCanvas và giữ nowrap cho nút', async () => {
    const user = userEvent.setup()
    stubMatchMedia(false)
    const mapPayload: ProjectMap = {
      parent: null,
      nodes: [
        { id: 'dir:src', label: 'src', kind: 'directory', files: 5, symbols: 20, community: 0, drillable: true },
        { id: 'file:main.ts', label: 'main.ts', kind: 'file', files: 1, symbols: 4, community: 1, drillable: false }
      ],
      edges: [{ source: 'dir:src', target: 'file:main.ts', weight: 2, types: { IMPORTS: 2 } }],
      truncated: false,
      totals: { files: 6, nodes: 2 }
    }
    installNexgraph({
      graph: {
        map: vi.fn(async () => mapPayload)
      }
    })
    render(<MapView projectId="p1" onOpenNode={vi.fn()} onOpenCode={vi.fn()} />)

    // Mặc định là Bản đồ chuẩn (Sigma)
    expect(await screen.findByTestId('sigma-stub')).toBeInTheDocument()
    const mapBtn = screen.getByRole('button', { name: 'Bản đồ' })
    const atlasBtn = screen.getByRole('button', { name: 'Atlas 2D' })
    expect(mapBtn.style.whiteSpace).toBe('nowrap')
    expect(atlasBtn.style.whiteSpace).toBe('nowrap')

    await user.click(atlasBtn)
    expect(atlasBtn).toHaveAttribute('aria-pressed', 'true')
    const atlasRegion = await screen.findByRole('region', { name: 'Atlas 2D kiến trúc' })
    const toolbar = document.querySelector('.map-toolbar') as HTMLElement
    expect(toolbar.style.position).toBe('static')
    expect(atlasRegion.parentElement?.style.flex).toContain('1')

    // Quay lại Bản đồ chuẩn
    await user.click(screen.getByRole('button', { name: 'Về bản đồ Sigma' }))
    expect(await screen.findByTestId('sigma-stub')).toBeInTheDocument()
    expect(toolbar.style.position).toBe('')
  })

  it('hiển thị role="alert" rõ ràng khi graph.architecture thiếu, trả sai định dạng hoặc lỗi dù có mapData fallback', async () => {
    stubMatchMedia(false)
    const mapPayload: ProjectMap = {
      parent: null,
      nodes: [
        { id: 'dir:src', label: 'src', kind: 'directory', files: 4, symbols: 12, community: 0, drillable: true },
        { id: 'file:a.ts', label: 'a.ts', kind: 'file', files: 1, symbols: 3, community: 0, drillable: false }
      ],
      edges: [{ source: 'dir:src', target: 'file:a.ts', weight: 1, types: { IMPORTS: 1 } }],
      truncated: false,
      totals: { files: 5, nodes: 2 }
    }

    // 1. graph.architecture bị lỗi (reject) dù có mapData fallback -> vẫn hiện role="alert" & render dự phòng
    installNexgraph({
      graph: {
        architecture: vi.fn(async () => {
          throw new Error('atlas endpoint unavailable')
        })
      }
    })
    const { rerender } = render(
      <AtlasCanvas projectId="p1" mapData={mapPayload} webglAvailable={true} reducedMotion={false} />
    )
    const errAlert = await screen.findByRole('alert', { name: 'Cảnh báo tải Atlas 2D' })
    expect(errAlert).toHaveTextContent(/atlas endpoint unavailable/)
    expect(errAlert).toHaveTextContent(/Đang hiển thị bản đồ dự phòng cục bộ/)
    expect(screen.getByRole('img', { name: 'Sơ đồ Atlas 2D theo cụm' })).toBeInTheDocument()

    // 2. normalizeAtlasPayload trả null -> hiện role="alert" báo sai định dạng
    installNexgraph({
      graph: {
        architecture: vi.fn(async () => ({ parent: null, blocks: [], links: [] }))
      }
    })
    rerender(<AtlasCanvas projectId="p2" mapData={mapPayload} webglAvailable={true} reducedMotion={false} />)
    const invalidAlert = await screen.findByRole('alert', { name: 'Cảnh báo tải Atlas 2D' })
    expect(invalidAlert).toHaveTextContent(/view="atlas"/)

    // 3. !graphApi?.architecture -> hiện role="alert" thiếu API
    installNexgraph({
      graph: {
        architecture: undefined as never
      }
    })
    rerender(<AtlasCanvas projectId="p3" mapData={mapPayload} webglAvailable={true} reducedMotion={false} />)
    const missingApiAlert = await screen.findByRole('alert', { name: 'Cảnh báo tải Atlas 2D' })
    expect(missingApiAlert).toHaveTextContent(/graph\.architecture/)
  })

  it('không phát sinh cảnh báo React duplicate key khi có 2 cạnh trùng from->to->kind', async () => {
    const user = userEvent.setup()
    stubMatchMedia(false)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const dupEdgePayload: AtlasGraphPayload = {
      ...samplePayload,
      edges: [
        {
          source: 'file:src/api/S.ts',
          target: 'file:src/services/AuthService.ts',
          relation: 'IMPORTS',
          weight: 2,
          has_evidence: true,
          evidence_file: 'src/api/S.ts',
          evidence_line: 14
        },
        {
          source: 'file:src/api/S.ts',
          target: 'file:src/services/AuthService.ts',
          relation: 'IMPORTS',
          weight: 1,
          has_evidence: false,
          evidence_file: null,
          evidence_line: null
        }
      ]
    }

    render(
      <AtlasCanvas
        projectId="p1"
        payload={dupEdgePayload}
        webglAvailable={true}
        reducedMotion={false}
      />
    )

    const svg = screen.getByRole('img', { name: 'Sơ đồ Atlas 2D theo cụm' })
    const svgEdges = svg.querySelectorAll('[data-edge-key="file:src/api/S.ts->file:src/services/AuthService.ts"]')
    expect(svgEdges).toHaveLength(2)

    // Chuyển sang list và bấm cạnh thứ 2 (cạnh trùng from->to->kind, chưa có bằng chứng)
    await user.click(screen.getByRole('button', { name: 'Danh sách tương tác' }))
    const edgeList = screen.getByRole('list', { name: 'Danh sách cạnh import Atlas' })
    const edgeButtons = within(edgeList).getAllByRole('button')
    expect(edgeButtons).toHaveLength(2)
    await user.click(edgeButtons[1])
    expect(edgeButtons[0]).toHaveAttribute('aria-pressed', 'false')
    expect(edgeButtons[1]).toHaveAttribute('aria-pressed', 'true')

    const duplicateKeyLogs = errorSpy.mock.calls.filter((args) =>
      args.some((arg) => typeof arg === 'string' && arg.includes('same key'))
    )
    expect(duplicateKeyLogs).toHaveLength(0)
  })

  it('G045 · Chiếu Atlas 3D giữ nguyên tập ID 100% với 2D/Danh sách, xoay camera và không rò tài nguyên sau 5 vòng mở/đóng', async () => {
    const user = userEvent.setup()
    stubMatchMedia(false)

    // Kiểm toán học bố cục 3D & phép chiếu phối cảnh tất định
    const g3d = computeAtlas3DLayout(samplePayload.nodes)
    expect(g3d.nodes.map((n) => n.id).sort()).toEqual(samplePayload.nodes.map((n) => n.id).sort())
    expect(g3d.layers.length).toBe(3)
    const pA = projectAtlas3DPoint(100, -40, 60, { yaw: 0.45, pitch: 0.32, zoom: 1, width: 820, height: 460 })
    const pB = projectAtlas3DPoint(100, -40, 60, { yaw: 0.70, pitch: 0.32, zoom: 1, width: 820, height: 460 })
    expect(pA.x).not.toBe(pB.x)

    const rafPending = new Set<number>()
    let rafSeq = 1
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => {
      const id = rafSeq++
      rafPending.add(id)
      return id
    }))
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => {
      rafPending.delete(id)
    }))

    // Chạy 5 vòng chuyển đổi 2D -> 3D -> Danh sách -> đóng: 0 RAF còn treo sau unmount
    for (let cycle = 0; cycle < 5; cycle++) {
      const { unmount } = render(
        <AtlasCanvas projectId="p1" payload={samplePayload} webglAvailable={true} reducedMotion={false} />
      )
      const root = screen.getByRole('region', { name: 'Atlas 2D kiến trúc' })
      const svg = screen.getByRole('img', { name: 'Sơ đồ Atlas 2D theo cụm' })
      const idsIn2d = [...svg.querySelectorAll('[data-node-id]')].map((el) => el.getAttribute('data-node-id')).sort()

      await user.click(screen.getByRole('button', { name: 'Chiếu Atlas 3D' }))
      expect(root).toHaveAttribute('data-mode', '3d')
      const stage3d = screen.getByTestId('atlas-3d-stage')
      const idsIn3d = [...stage3d.querySelectorAll('[data-node-id]')].map((el) => el.getAttribute('data-node-id')).sort()
      expect(idsIn3d).toEqual(idsIn2d)

      const canvas = screen.getByRole('img', { name: 'Sơ đồ Atlas 3D phân tầng theo cụm' })
      const yawBefore = Number(canvas.getAttribute('data-yaw'))
      await user.click(screen.getByRole('button', { name: 'Xoay phải 3D' }))
      expect(Number(canvas.getAttribute('data-yaw'))).toBeGreaterThan(yawBefore)

      // Chọn nút S trong chế độ 3D giữ nguyên ID & chi tiết
      await user.click(within(stage3d).getByRole('button', { name: 'S' }))
      expect(screen.getByRole('region', { name: 'Thông tin nút đã chọn' })).toHaveTextContent('file:src/api/S.ts')

      unmount()
    }
    expect(rafPending.size).toBe(0)
  })

  it('G045 · Xuất Video WebM dùng MediaRecorder VP9/VP8 sạch giấy phép và huỷ giữa chừng dọn sạch stream không để tệp dở', async () => {
    const user = userEvent.setup()
    stubMatchMedia(false)

    // 1. Khi trình duyệt không có MediaRecorder -> báo rõ ràng không rơi về codec GPL
    vi.stubGlobal('MediaRecorder', undefined)
    expect(probeVideoCodecSupport().supported).toBe(false)

    const { rerender } = render(
      <AtlasCanvas projectId="p1" payload={samplePayload} webglAvailable={true} reducedMotion={true} />
    )
    await user.click(screen.getByRole('button', { name: 'Xuất Video WebM' }))
    expect(screen.getByRole('status', { name: 'Trạng thái xuất video WebM' })).toHaveTextContent(/MediaRecorder WebM/)

    // 2. Giả lập MediaRecorder hỗ trợ VP9 + captureStream -> xuất đủ cảnh & dọn track/URL
    const stoppedTracks = vi.fn()
    const revokeSpy = vi.fn()
    const createUrlSpy = vi.fn(() => 'blob:mock-atlas-webm')
    vi.stubGlobal('URL', { createObjectURL: createUrlSpy, revokeObjectURL: revokeSpy })
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const mockCtx = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      font: '',
      textAlign: 'left',
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      fillText: vi.fn()
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx as unknown as CanvasRenderingContext2D)
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
      configurable: true,
      value: vi.fn(() => ({ getTracks: () => [{ stop: stoppedTracks }] }))
    })

    class FakeMediaRecorder {
      static isTypeSupported = (mime: string) => mime === 'video/webm;codecs=vp9'
      state: 'inactive' | 'recording' = 'inactive'
      ondataavailable: ((ev: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(public stream: unknown, public opts: { mimeType: string }) {}
      start() {
        this.state = 'recording'
      }
      stop() {
        if (this.state === 'inactive') return
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: this.opts.mimeType }) })
        this.onstop?.()
      }
    }
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
    expect(probeVideoCodecSupport()).toEqual({
      supported: true,
      mimeType: 'video/webm;codecs=vp9',
      license: 'apache-clean-native-webm'
    })

    rerender(<AtlasCanvas projectId="p1" payload={samplePayload} webglAvailable={true} reducedMotion={true} />)
    await user.click(screen.getByRole('button', { name: 'Xuất Video WebM' }))
    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Trạng thái xuất video WebM' })).toHaveTextContent(
        /Đã xuất video WebM \(video\/webm;codecs=vp9, 3 cảnh/
      )
    )
    expect(anchorClickSpy).toHaveBeenCalledTimes(1)
    expect(revokeSpy).toHaveBeenCalledWith('blob:mock-atlas-webm')
    expect(stoppedTracks).toHaveBeenCalled()

    // 3. Huỷ xuất giữa chừng (reducedMotion=false có 30 frame) -> không tạo link tải, dọn sạch track
    anchorClickSpy.mockClear()
    stoppedTracks.mockClear()
    rerender(<AtlasCanvas projectId="p1" payload={samplePayload} webglAvailable={true} reducedMotion={false} />)
    await user.click(screen.getByRole('button', { name: 'Xuất Video WebM' }))
    const cancelBtn = await screen.findByRole('button', { name: /Huỷ xuất video/ })
    await user.click(cancelBtn)
    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Trạng thái xuất video WebM' })).toHaveTextContent(/Đã huỷ xuất video WebM/)
    )
    expect(anchorClickSpy).not.toHaveBeenCalled()
    expect(stoppedTracks).toHaveBeenCalled()
  })
})
