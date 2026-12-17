// @vitest-environment jsdom
import type { C4Level, C4ModelData } from '@nexgraph/contracts/m2-views'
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

import { C4View, buildC4Markdown, buildC4Mermaid, buildC4PlantUml, buildC4Svg } from './C4View'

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
})
