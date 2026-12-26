// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { GraphNode, MapEdge, MapNode } from '@nexgraph/contracts/graph-types'
import { installNexgraph } from '../../test-utils'
import { GlobalViewScreen } from './GlobalViewScreen'

const sigma = vi.fn()
vi.mock('../../features/map/SigmaView', () => ({
  SigmaView: (props: {
    nodes: MapNode[]
    edges: MapEdge[]
    visibleEdges?: MapEdge[]
    focusNodeId?: string | null
    onNodeClick: (id: string) => void
    onEdgeClick: (source: string, target: string) => void
    onUnsupported: () => void
  }) => {
    sigma(props)
    return (
      <div
        data-testid="sigma-global"
        data-focus={props.focusNodeId ?? ''}
        data-visible-edges={(props.visibleEdges ?? props.edges).length}
      >
        {props.nodes.map((n) => n.label).join(',')}
        <button type="button" data-testid="pick-edge" onClick={() => props.onEdgeClick(props.edges[0]?.source ?? '', props.edges[0]?.target ?? '')}>edge</button>
        <button type="button" data-testid="webgl-off" onClick={props.onUnsupported}>fallback</button>
      </div>
    )
  }
}))

vi.mock('../../features/graph/GraphCanvas', () => ({
  GraphCanvas: (props: { overlay?: { nodes: GraphNode[] } | null; highlights?: Record<string, string> }) => (
    <div data-testid="canvas-fallback">{props.overlay?.nodes.map((n) => n.label).join(',')}</div>
  )
}))

const node = (id: string, label: string, project_id: string) => ({
  id, label, project_id, kind: 'function' as const, qualified_name: label, language: 'typescript', file: 'src/a.ts',
  line_start: 1, line_end: 2, is_test: false, origin: 'ast', signature: null, community: null
})

describe('GlobalViewScreen', () => {
  it('draws the merged graph on WebGL Sigma without 300-node cap, highlights HTTP edges, searches across projects and exports', async () => {
    const graph = vi.fn(async () => ({
      projects: [{ project_id: 'pa', name: 'thư viện' }, { project_id: 'pb', name: 'ứng dụng' }],
      nodes: [node('pa::add', 'add', 'pa'), node('pb::checkout', 'checkout', 'pb')],
      edges: [
        { id: 1, source: 'pb::checkout', target: 'pa::add', type: 'HTTP_CALLS', subtype: null, confidence: 'INFERRED' as const,
          confidence_score: 0.9, origin: 'resolver', evidence: null, cross_repo: true },
        { id: 2, source: 'pa::add', target: 'pa::add', type: 'CALLS', subtype: null, confidence: 'EXTRACTED' as const,
          confidence_score: 1, origin: 'ast', evidence: null, cross_repo: false }
      ],
      truncated: false, skipped: []
    }))
    const search = vi.fn(async () => [{ project_id: 'pa', project_name: 'thư viện', score: 3, node: node('add', 'add', 'pa') },
      { project_id: 'pz', project_name: 'khác', score: 2, node: node('x', 'x', 'pz') }])
    const exportFn = vi.fn(async () => ({ files: ['/tmp/nexgraph-global-graph.json'], nodes: 2, edges: 1, truncated: false, skipped: [] }))
    const { api } = installNexgraph({ globalGraph: { graph, search, export: exportFn } })
    const onBack = vi.fn()
    render(<GlobalViewScreen projectIds={['pa', 'pb']} onBack={onBack} />)
    expect(await screen.findByTestId('sigma-global')).toHaveTextContent('add,checkout')
    expect(graph).toHaveBeenCalledWith(['pa', 'pb'])
    expect(screen.getByRole('heading', { name: 'Xem chung' })).toBeInTheDocument()
    expect(screen.getByText(/thư viện, ứng dụng/)).toBeInTheDocument()
    expect(screen.getByText(/1 cạnh liên repo/)).toBeInTheDocument()
    expect(screen.getByText('1 cạnh HTTP')).toBeInTheDocument()

    // Lọc chỉ cạnh HTTP giảm số cạnh hiển thị từ 2 xuống 1.
    expect(screen.getByTestId('sigma-global')).toHaveAttribute('data-visible-edges', '2')
    await userEvent.click(screen.getByRole('checkbox', { name: 'Chỉ cạnh HTTP' }))
    expect(screen.getByTestId('sigma-global')).toHaveAttribute('data-visible-edges', '1')

    await userEvent.type(screen.getByRole('searchbox', { name: 'Tìm trong graph chung' }), 'add{Enter}')
    expect(api.globalGraph.search).toHaveBeenCalledWith('add', expect.any(Number), ['pa', 'pb'])
    const hit = await screen.findByRole('button', { name: /add/ })
    expect(screen.queryByText('khác')).not.toBeInTheDocument() // chỉ dự án đang xem
    await userEvent.click(hit)
    await waitFor(() => expect(sigma).toHaveBeenLastCalledWith(expect.objectContaining({ focusNodeId: 'pa::add' })))

    await userEvent.click(screen.getByRole('button', { name: 'Xuất graph.json gộp' }))
    expect(exportFn).toHaveBeenCalledWith(['pa', 'pb'])
    expect(await screen.findByText(/nexgraph-global-graph.json/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Dự án/ }))
    expect(onBack).toHaveBeenCalled()
  })

  it('falls back to GraphCanvas when WebGL is unsupported', async () => {
    installNexgraph({
      globalGraph: {
        graph: vi.fn(async () => ({
          projects: [{ project_id: 'pa', name: 'thư viện' }],
          nodes: [node('pa::add', 'add', 'pa')],
          edges: [],
          truncated: false, skipped: []
        }))
      }
    })
    render(<GlobalViewScreen projectIds={['pa']} onBack={() => {}} />)
    await userEvent.click(await screen.findByTestId('webgl-off'))
    expect(await screen.findByTestId('canvas-fallback')).toHaveTextContent('add')
  })

  it('shows the engine error instead of the canvas', async () => {
    installNexgraph({ globalGraph: { graph: vi.fn(async () => { throw new Error('hỏng') }) } })
    render(<GlobalViewScreen projectIds={['pa']} onBack={() => {}} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('hỏng')
  })

  it('CH-09: sao chép cấu hình MCP toàn cục (--global --data-dir) từ màn Xem chung', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const { api } = installNexgraph({
      globalGraph: { graph: vi.fn(async () => ({ projects: [{ project_id: 'pa', name: 'thư viện' }], nodes: [], edges: [], truncated: false, skipped: [] })) },
      mcp: { globalConfig: vi.fn(async () => ({ stdio: '{"global":true}' })) }
    })
    render(<GlobalViewScreen projectIds={['pa']} onBack={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép cấu hình MCP toàn cục (--global --data-dir)' }))
    expect(api.mcp.globalConfig).toHaveBeenCalledOnce()
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('{"global":true}'))
    expect(await screen.findByRole('status')).toHaveTextContent('Đã sao chép cấu hình MCP toàn cục (--global --data-dir)')
  })

  it('M5.1b: chuyển tab Hợp đồng liên repo tải globalGraph.contracts và chọn hợp đồng quay về đồ thị', async () => {
    const contractsMock = vi.fn(async () => ({
      active_project_ids: ['pa', 'pb'],
      items: [
        {
          id: 'ct-1',
          protocol: 'http',
          namespace: 'api',
          method: 'POST',
          path: '/v1/orders',
          version: '1.0',
          provider_project_id: 'pa',
          consumer_project_ids: ['pb'],
          status: 'matched' as const,
          evidence_kind: 'http_contract' as const,
          confidence: 'EXTRACTED' as const
        }
      ],
      total: 1,
      next_cursor: null,
      has_more: false
    }))
    installNexgraph({
      globalGraph: {
        graph: vi.fn(async () => ({
          projects: [{ project_id: 'pa', name: 'api' }, { project_id: 'pb', name: 'web' }],
          nodes: [node('n1', '/v1/orders', 'pa')],
          edges: [],
          truncated: false,
          skipped: []
        })),
        contracts: contractsMock
      }
    })
    render(<GlobalViewScreen projectIds={['pa', 'pb']} onBack={() => {}} />)
    await userEvent.click(screen.getByRole('tab', { name: 'Hợp đồng liên repo' }))
    expect(contractsMock).toHaveBeenCalled()
    expect(await screen.findByText('/v1/orders')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Xem liên kết' }))
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Đồ thị liên repo' })).toHaveAttribute('aria-selected', 'true')
    })
    expect(await screen.findByLabelText('Chi tiết nút đang chọn')).toHaveTextContent('/v1/orders')
  })

  it('header dùng flexWrap + gap và giữ whiteSpace nowrap cho tab và nút MCP ở màn hình 1023x700', async () => {
    installNexgraph({
      globalGraph: {
        graph: vi.fn(async () => ({
          projects: [{ project_id: 'pa', name: 'api' }, { project_id: 'pb', name: 'web' }],
          nodes: [],
          edges: [],
          truncated: false,
          skipped: []
        }))
      }
    })
    render(<GlobalViewScreen projectIds={['pa', 'pb']} onBack={() => {}} />)

    const header = document.querySelector('.global-head') as HTMLElement
    expect(header.style.flexWrap).toBe('wrap')
    expect(header.style.gap).toBeTruthy()

    const tablist = screen.getByRole('tablist', { name: 'Chế độ Xem chung' })
    expect(tablist.style.flexWrap).toBe('wrap')
    expect(tablist.style.gap).toBe('6px')

    const graphTab = screen.getByRole('tab', { name: 'Đồ thị liên repo' })
    const contractsTab = screen.getByRole('tab', { name: 'Hợp đồng liên repo' })
    const mcpBtn = screen.getByRole('button', { name: 'Sao chép cấu hình MCP toàn cục (--global --data-dir)' })

    expect(graphTab.style.whiteSpace).toBe('nowrap')
    expect(contractsTab.style.whiteSpace).toBe('nowrap')
    expect(mcpBtn.style.whiteSpace).toBe('nowrap')
  })

  it('SH-BUG-5: hiển thị thông báo notice ngay trong tab Hợp đồng liên repo khi sao chép cấu hình MCP', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    installNexgraph({
      globalGraph: {
        graph: vi.fn(async () => ({ projects: [{ project_id: 'pa', name: 'api' }], nodes: [], edges: [], truncated: false, skipped: [] })),
        contracts: vi.fn(async () => ({ active_project_ids: ['pa'], items: [], total: 0, next_cursor: null, has_more: false }))
      },
      mcp: { globalConfig: vi.fn(async () => ({ stdio: '{"global":true}' })) }
    })
    render(<GlobalViewScreen projectIds={['pa']} onBack={() => {}} />)
    await userEvent.click(screen.getByRole('tab', { name: 'Hợp đồng liên repo' }))
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép cấu hình MCP toàn cục (--global --data-dir)' }))
    expect(await screen.findByText('Đã sao chép cấu hình MCP toàn cục (--global --data-dir)')).toBeInTheDocument()
  })
})
