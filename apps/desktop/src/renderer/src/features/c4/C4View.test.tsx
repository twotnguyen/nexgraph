// @vitest-environment jsdom
import type { C4Level, C4ModelData } from '@nexgraph/contracts/m2-views'
import type { C4ProjectionMode } from '@nexgraph/contracts/m3-analysis'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../architecture/layout/elkLayoutService', async () => ({
  layoutDiagram: async (nodes: { id: string; width: number }[]) => {
    let x = 0
    const pos = Object.fromEntries(
      nodes.map((n) => {
        const point = { x, y: 0 }
        x += n.width + 48
        return [n.id, point]
      })
    )
    return { pos, routes: {} }
  }
}))

import {
  buildC4Markdown,
  buildC4Mermaid,
  buildC4PlantUml,
  buildC4Svg,
  type C4ModelDataWithM3,
  C4View,
  pickSafeC4EdgeLabelPoint
} from './C4View'

beforeAll(() => {
  class RO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', RO)
  vi.stubGlobal('DOMMatrixReadOnly', class {
    m22 = 1
  })
})

function sampleC4(level: C4Level): C4ModelData {
  if (level === 'container') {
    return {
      level: 'container',
      title: 'ShopApp Containers',
      nodes: [
        { id: 'web', label: 'Web Frontend', kind: 'container', technology: 'React', description: 'SPA client', file: 'apps/web/src/main.tsx', line: 1 },
        { id: 'api', label: 'Orders API', kind: 'container', technology: 'NestJS', description: 'REST API', file: 'apps/api/src/main.ts', line: 12 },
        { id: 'pg', label: 'Primary DB', kind: 'database', technology: 'PostgreSQL', description: 'Lưu đơn hàng' }
      ],
      edges: [
        { id: 'e1', source: 'web', target: 'api', label: 'Calls', protocol: 'HTTPS/JSON' },
        { id: 'e2', source: 'api', target: 'pg', label: 'Reads/Writes', protocol: 'SQL' }
      ],
      confidence: 'EXTRACTED'
    }
  }
  if (level === 'component') {
    return {
      level: 'component',
      title: 'Orders API Components',
      nodes: [
        { id: 'ctrl', label: 'OrdersController', kind: 'component', technology: 'NestJS Controller', file: 'src/orders/orders.controller.ts', line: 8 },
        { id: 'svc', label: 'OrdersService', kind: 'component', technology: 'Service', file: 'src/orders/orders.service.ts', line: 14 }
      ],
      edges: [{ id: 'e3', source: 'ctrl', target: 'svc', label: 'Delegates' }],
      confidence: 'EXTRACTED'
    }
  }
  return {
    level: 'context',
    title: 'ShopApp Context',
    nodes: [
      { id: 'user', label: 'Khách hàng', kind: 'person', description: 'Người mua hàng' },
      { id: 'sys', label: 'ShopApp', kind: 'system', technology: 'TypeScript', description: 'Hệ thống bán hàng', file: 'package.json', line: 1 },
      { id: 'stripe', label: 'Stripe', kind: 'external', technology: 'Payment API', external: true, description: 'Thanh toán thẻ' }
    ],
    edges: [
      { id: 'c1', source: 'user', target: 'sys', label: 'Đặt hàng', protocol: 'HTTPS' },
      { id: 'c2', source: 'sys', target: 'stripe', label: 'Thanh toán', protocol: 'REST', is_external: true }
    ],
    confidence: 'INFERRED',
    evidence: [{ file: 'src/payments/stripe.ts', line: 22, label: 'Stripe SDK', confidence: 'EXTRACTED' }]
  }
}

describe('C4View', () => {
  it('hiển thị EmptyStateGuide khi mô hình C4 trống', () => {
    const empty: C4ModelData = { level: 'context', nodes: [], edges: [] }
    const onOpenTab = vi.fn()
    render(<C4View projectId="p1" data={empty} onOpenCode={vi.fn()} onOpenTab={onOpenTab} />)
    expect(screen.getByRole('heading', { name: 'Chưa dựng được mô hình C4' })).toBeInTheDocument()
    expect(screen.getByText('Context (Person / System / External)')).toBeInTheDocument()
  })

  it('vẽ React Flow với proOptions hideAttribution, hiển thị badge C4 và cho phép đổi cấp Context -> Container -> Component', async () => {
    const user = userEvent.setup()
    const loadC4 = vi.fn(async (_pid: string, level: C4Level) => sampleC4(level))
    const onOpenCode = vi.fn()

    render(
      <div style={{ width: 1000, height: 700 }}>
        <C4View projectId="p1" loadC4={loadC4} onOpenCode={onOpenCode} />
      </div>
    )

    expect(await screen.findByText('ShopApp')).toBeInTheDocument()
    expect(screen.getByText('[Person]')).toBeInTheDocument()
    expect(screen.getByText('[System]')).toBeInTheDocument()
    expect(screen.getByText('[External]')).toBeInTheDocument()
    expect(document.querySelector('.react-flow__attribution')).toBeNull()

    // Switch to Container
    await user.click(screen.getByRole('tab', { name: 'Container' }))
    await waitFor(() => expect(loadC4).toHaveBeenCalledWith('p1', 'container'))
    expect(await screen.findByText('Orders API')).toBeInTheDocument()
    expect(screen.getAllByText('[Container]')).toHaveLength(2)
    expect(screen.getByText('[Database]')).toBeInTheDocument()

    // Click node to open inspector and click file link
    fireEvent.click(screen.getByText('Orders API'))
    const inspector = await screen.findByRole('complementary', { name: 'Chi tiết thành phần C4' })
    await user.click(within(inspector).getByRole('button', { name: /apps\/api\/src\/main\.ts:12/ }))
    expect(onOpenCode).toHaveBeenCalledWith('apps/api/src/main.ts', 12)

    // Switch to Component
    await user.click(screen.getByRole('tab', { name: 'Component' }))
    await waitFor(() => expect(loadC4).toHaveBeenCalledWith('p1', 'component'))
    expect(await screen.findByText('OrdersController')).toBeInTheDocument()
    expect(screen.getAllByText('[Component]')).toHaveLength(2)
  })

  it('hỗ trợ xuất Mermaid C4, PlantUML C4, SVG, Markdown, Hỏi Nex, Nhờ Nex vẽ và Ghim vào Báo cáo', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn()
    const onAskNex = vi.fn()
    const onAskDraw = vi.fn()
    const onPinReport = vi.fn()
    const onOpenCode = vi.fn()
    const model = sampleC4('context')

    render(
      <div style={{ width: 1000, height: 700 }}>
        <C4View
          projectId="p1"
          data={model}
          onOpenCode={onOpenCode}
          onExport={onExport}
          onAskNex={onAskNex}
          onAskDraw={onAskDraw}
          onPinReport={onPinReport}
        />
      </div>
    )

    expect(await screen.findByText('ShopApp')).toBeInTheDocument()

    // PlantUML toolbar action
    await user.click(screen.getByRole('button', { name: 'PlantUML C4' }))
    expect(onExport).toHaveBeenCalledWith('plantuml', model)

    // Export Mermaid via ViewActionBar
    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    await user.click(screen.getByRole('menuitem', { name: /Mermaid/ }))
    expect(onExport).toHaveBeenCalledWith('mermaid', model)

    await user.click(screen.getByRole('button', { name: /Hỏi Nex/ }))
    expect(onAskNex).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'c4' }))

    await user.click(screen.getByRole('button', { name: /Nhờ Nex vẽ/ }))
    expect(onAskDraw).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'c4' }))

    await user.click(screen.getByRole('button', { name: /Ghim vào Báo cáo/ }))
    expect(onPinReport).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'c4', kind: 'diagram' }))

    // EvidenceDrawer click
    await user.click(screen.getByRole('button', { name: /Bằng chứng mã nguồn/ }))
    await user.click(screen.getByRole('button', { name: /src\/payments\/stripe\.ts:22/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/payments/stripe.ts', 22, undefined)

    // Deterministic exports
    expect(buildC4Mermaid(model)).toContain('C4Context')
    expect(buildC4Mermaid(model)).toContain('System_Ext(')
    expect(buildC4PlantUml(model)).toContain('@startuml')
    expect(buildC4PlantUml(model)).toContain('!include C4_Context.puml')
    expect(buildC4Markdown(model)).toContain('Stripe')
    expect(buildC4Svg(model)).toContain('<svg')
  })

  it('B13: chuyển chiếu Cấu trúc / Trình tự / Triển khai không gộp nhầm dịch vụ trùng tên khác namespace và không nuốt lỗi IPC', async () => {
    const user = userEvent.setup()
    const onOpenTab = vi.fn()
    const onExport = vi.fn().mockRejectedValueOnce(new Error('Không xuất được C4'))

    const model: C4ModelDataWithM3 = {
      level: 'container',
      title: 'Multi-Namespace API',
      nodes: [
        {
          id: 'ns-a:api',
          label: 'api',
          namespace: 'ns-a',
          kind: 'container',
          technology: 'NestJS',
          node_id: 'static:ns-a:api',
          file: 'services/a/src/main.ts',
          line: 10
        },
        {
          id: 'ns-b:api',
          label: 'api',
          namespace: 'ns-b',
          kind: 'container',
          technology: 'FastAPI',
          node_id: 'static:ns-b:api',
          file: 'services/b/main.py',
          line: 5
        }
      ],
      edges: [],
      projections: {
        sequence: {
          projection: 'sequence',
          level: 'container',
          unobserved_runtime: true,
          missing_manifests: false,
          links: [
            {
              c4_node_id: 'ns-a:api',
              static_node_id: 'static:ns-a:api',
              provenance: 'declared',
              flow_ids: [101],
              route_ids: ['POST /orders']
            },
            {
              c4_node_id: 'ns-b:api',
              static_node_id: 'static:ns-b:api',
              provenance: 'inferred',
              flow_ids: [202],
              route_ids: ['GET /billing']
            }
          ]
        },
        deployment: {
          projection: 'deployment',
          level: 'container',
          unobserved_runtime: true,
          missing_manifests: true,
          links: [
            {
              c4_node_id: 'ns-a:api',
              static_node_id: 'static:ns-a:api',
              provenance: 'declared',
              deployment_ids: ['k8s:ns-a/api-deploy']
            },
            {
              c4_node_id: 'ns-b:api',
              static_node_id: 'static:ns-b:api',
              provenance: 'observed',
              deployment_ids: ['k8s:ns-b/api-deploy']
            }
          ]
        }
      },
      confidence: 'EXTRACTED'
    }

    render(
      <div style={{ width: 1000, height: 700 }}>
        <C4View
          projectId="p1"
          data={model}
          onOpenCode={vi.fn()}
          onOpenTab={onOpenTab}
          onExport={onExport}
        />
      </div>
    )

    // Hai dịch vụ trùng tên `api` ở hai namespace khác nhau không bị gộp
    expect(await screen.findByText('ns:ns-a')).toBeInTheDocument()
    expect(screen.getByText('ns:ns-b')).toBeInTheDocument()
    expect(screen.getAllByText('api')).toHaveLength(2)

    const mermaidOut = buildC4Mermaid(model)
    expect(mermaidOut).toContain('n_ns_a_api')
    expect(mermaidOut).toContain('n_ns_b_api')

    // Chuyển sang chiếu Trình tự
    await user.click(screen.getByRole('tab', { name: 'Trình tự' }))
    const projPanel = screen.getByRole('region', { name: 'Chi tiết chiếu C4' })
    expect(within(projPanel).getByText(/flow#101.*POST \/orders/)).toBeInTheDocument()
    expect(within(projPanel).getByText(/flow#202.*GET \/billing/)).toBeInTheDocument()

    // Chọn riêng ns-a:api từ bảng chiếu và chuyển sang Triển khai: giữ đúng node đang chọn
    await user.click(within(projPanel).getAllByRole('button', { name: 'api' })[0])
    const inspector = await screen.findByRole('complementary', { name: 'Chi tiết thành phần C4' })
    expect(within(inspector).getByText('ns-a:api')).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Triển khai' }))
    const deployPanel = screen.getByRole('region', { name: 'Chi tiết chiếu C4' })
    expect(within(deployPanel).getByText(/Chưa có manifest triển khai/)).toBeInTheDocument()
    expect(within(deployPanel).getByText('k8s:ns-a/api-deploy')).toBeInTheDocument()
    expect(within(deployPanel).getByText('k8s:ns-b/api-deploy')).toBeInTheDocument()
    expect(within(inspector).getByText(/k8s:ns-a\/api-deploy/)).toBeInTheDocument()

    await user.click(within(deployPanel).getByRole('button', { name: 'Mở Hạ tầng' }))
    expect(onOpenTab).toHaveBeenCalledWith('infra')

    // Lỗi IPC không bị nuốt
    await user.click(screen.getByRole('button', { name: 'PlantUML C4' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Không xuất được C4')
  })

  it('truyền projection xuống loadC4 và window.nexgraph.c4.get khi chuyển Trình tự / Triển khai', async () => {
    const user = userEvent.setup()
    const loadC4 = vi.fn(async (_pid: string, level: C4Level, projection?: C4ProjectionMode): Promise<C4ModelDataWithM3> => ({
      ...sampleC4(level),
      projection: projection ?? 'structure',
      projection_data: projection && projection !== 'structure'
        ? {
            projection,
            level,
            unobserved_runtime: true,
            missing_manifests: projection === 'deployment',
            links: [
              {
                c4_node_id: 'sys',
                provenance: 'declared',
                flow_ids: projection === 'sequence' ? [7] : undefined,
                deployment_ids: projection === 'deployment' ? ['deploy:api'] : undefined
              }
            ]
          }
        : null
    }))

    const { unmount } = render(
      <div style={{ width: 1000, height: 700 }}>
        <C4View projectId="p1" loadC4={loadC4} onOpenCode={vi.fn()} />
      </div>
    )

    expect(await screen.findByText('ShopApp')).toBeInTheDocument()
    expect(loadC4).toHaveBeenCalledWith('p1', 'context')

    await user.click(screen.getByRole('tab', { name: 'Trình tự' }))
    await waitFor(() => expect(loadC4).toHaveBeenCalledWith('p1', 'context', 'sequence'))
    const seqPanel = await screen.findByRole('region', { name: 'Chi tiết chiếu C4' })
    expect(within(seqPanel).getByText(/Chưa có vết chạy quan sát/)).toBeInTheDocument()
    expect(within(seqPanel).getByText(/flow#7/)).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Triển khai' }))
    await waitFor(() => expect(loadC4).toHaveBeenCalledWith('p1', 'context', 'deployment'))
    const depPanel = await screen.findByRole('region', { name: 'Chi tiết chiếu C4' })
    expect(within(depPanel).getByText(/Chưa có manifest triển khai/)).toBeInTheDocument()
    expect(within(depPanel).getByText(/Chưa có vết chạy quan sát/)).toBeInTheDocument()
    expect(within(depPanel).getByText('deploy:api')).toBeInTheDocument()
    unmount()

    const bridgeGet = vi.fn(async (_pid: string, opts?: { level?: C4Level; lang?: 'vi' | 'en'; projection?: C4ProjectionMode }): Promise<C4ModelDataWithM3> => ({
      ...sampleC4(opts?.level ?? 'context'),
      projection: opts?.projection ?? 'structure',
      projection_data: opts?.projection && opts.projection !== 'structure'
        ? {
            projection: opts.projection,
            level: opts.level ?? 'context',
            unobserved_runtime: true,
            missing_manifests: opts.projection === 'deployment',
            links: []
          }
        : null
    }))
    const prevBridge = (window as unknown as { nexgraph?: unknown }).nexgraph
    ;(window as unknown as { nexgraph?: unknown }).nexgraph = { c4: { get: bridgeGet } }
    try {
      render(
        <div style={{ width: 1000, height: 700 }}>
          <C4View projectId="p1" onOpenCode={vi.fn()} />
        </div>
      )
      expect(await screen.findByText('ShopApp')).toBeInTheDocument()
      expect(bridgeGet).toHaveBeenCalledWith('p1', { level: 'context', lang: 'vi', projection: 'structure' })

      await user.click(screen.getByRole('tab', { name: 'Triển khai' }))
      await waitFor(() =>
        expect(bridgeGet).toHaveBeenCalledWith('p1', { level: 'context', lang: 'vi', projection: 'deployment' })
      )
      const panel = await screen.findByRole('region', { name: 'Chi tiết chiếu C4' })
      expect(within(panel).getByText(/Chưa có manifest triển khai/)).toBeInTheDocument()
    } finally {
      ;(window as unknown as { nexgraph?: unknown }).nexgraph = prevBridge
    }
  })

  it('VQA-P2-03: pickSafeC4EdgeLabelPoint tránh đặt nhãn cạnh đè lên hộp nút lân cận', () => {
    // Tuyến dọc x=240 chạy sát mép phải hộp Worker / Queue (x=0..224, y=120..212).
    const pts = [
      { x: 240, y: 80 },
      { x: 240, y: 260 },
      { x: 340, y: 260 }
    ]
    const workerBox = { x: 0, y: 120, w: 224, h: 92 }
    const pt = pickSafeC4EdgeLabelPoint(pts, 'Reads/Writes · SQL/ORM', [workerBox])
    const hw = Math.max(24, 'Reads/Writes · SQL/ORM'.length * 3.1 + 8)
    const overlapsWorker =
      pt.x - hw < workerBox.x + workerBox.w + 6 &&
      pt.x + hw > workerBox.x - 6 &&
      pt.y - 11 < workerBox.y + workerBox.h + 6 &&
      pt.y + 11 > workerBox.y - 6
    expect(overlapsWorker).toBe(false)
  })
})
