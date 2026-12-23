// @vitest-environment jsdom
import type { ApiRouteSequence, ApiRoutesCatalog } from '@nexgraph/contracts/overview-api'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  ApiView,
  buildApiCsv,
  buildApiMarkdown,
  buildOpenApiYaml
} from './ApiView'

function sampleCatalog(over: Partial<ApiRoutesCatalog> = {}): ApiRoutesCatalog {
  return {
    routes: [
      {
        id: 'route:get-orders',
        method: 'GET',
        path: '/api/orders',
        route_key: '__route__GET__/api/orders',
        handler: { id: 'fn:listOrders', label: 'OrdersController.listOrders', file: 'src/orders/orders.controller.ts', line: 24 },
        controller_or_module: 'OrdersModule',
        middlewares: ['JwtAuthGuard'],
        input_dto: 'OrderQueryDto',
        output_dto: 'OrderResponseDto[]',
        tables_touched: ['orders'],
        clients: [
          {
            id: 'client:fetchOrders',
            label: 'fetchOrders',
            file: 'web/src/api/orders.ts',
            line: 14,
            confidence: 'EXTRACTED'
          }
        ],
        confidence: 'EXTRACTED',
        file: 'src/orders/orders.controller.ts',
        line: 24
      },
      {
        id: 'route:post-health',
        method: 'POST',
        path: '/api/health/ping',
        route_key: '__route__POST__/api/health/ping',
        handler: { id: 'fn:ping', label: 'HealthController.ping', file: 'src/health/health.controller.ts', line: 10 },
        controller_or_module: 'HealthModule',
        middlewares: [],
        input_dto: null,
        output_dto: 'PingResult',
        tables_touched: [],
        clients: [],
        confidence: 'INFERRED',
        file: 'src/health/health.controller.ts',
        line: 10
      }
    ],
    unmatched_client_calls: [
      {
        id: 'unmatched:1',
        caller_label: 'legacySync',
        method: 'DELETE',
        path: '/api/v1/legacy-cache',
        file: 'web/src/api/legacy.ts',
        line: 9,
        confidence: 'AMBIGUOUS',
        reason: 'Không tìm thấy endpoint server tương ứng'
      }
    ],
    modules: ['HealthModule', 'OrdersModule'],
    stats: {
      total_routes: 2,
      matched_routes: 1,
      orphan_routes: 1,
      unmatched_calls: 1,
      methods_breakdown: { GET: 1, POST: 1 }
    },
    ...over
  }
}

function sequenceFor(routeId: string, full: boolean): ApiRouteSequence {
  const catalog = sampleCatalog()
  const route = catalog.routes.find((r) => r.id === routeId) ?? catalog.routes[0]
  const isZeroTable = route.id === 'route:post-health'
  return {
    route,
    detail: {
      flow: {
        id: 0,
        name: `${route.method} ${route.path}`,
        kind: 'http',
        detail: route.id,
        file: route.file,
        line: route.line,
        block: route.controller_or_module,
        steps: full ? 5 : 3,
        access_steps: isZeroTable ? 0 : 1,
        tables: isZeroTable ? [] : ['db:public.orders'],
        reads: isZeroTable ? 0 : 1,
        writes: 0,
        criticality: 0.7,
        truncated: false
      },
      lifelines: isZeroTable
        ? [
            { id: 'L0', kind: 'code', role: 'route', label: 'POST /api/health/ping', file: route.file },
            { id: 'L1', kind: 'code', role: 'handler', label: 'HealthController.ping', file: route.file }
          ]
        : [
            { id: 'C0', kind: 'code', role: 'client', label: 'fetchOrders', file: 'web/src/api/orders.ts' },
            { id: 'L0', kind: 'code', role: 'route', label: 'GET /api/orders', file: route.file },
            { id: 'L1', kind: 'code', role: 'handler', label: 'OrdersController', file: route.file },
            { id: 'T:db:public.orders', kind: 'db', role: 'db', label: 'orders', file: null, tables: ['db:public.orders'] }
          ],
      messages: isZeroTable
        ? [
            {
              index: 0,
              kind: 'call',
              from: 'L0',
              to: 'L1',
              label: 'ping()',
              table: null,
              table_label: null,
              ops: [],
              file: route.file,
              line: 10,
              collapsed: 0,
              confidence: 'EXTRACTED',
              weak: false
            }
          ]
        : [
            {
              index: 0,
              kind: 'call',
              from: 'C0',
              to: 'L0',
              label: 'GET /api/orders',
              table: null,
              table_label: null,
              ops: [],
              file: 'web/src/api/orders.ts',
              line: 14,
              collapsed: 0,
              confidence: 'EXTRACTED',
              weak: false
            },
            {
              index: 1,
              kind: 'call',
              from: 'L0',
              to: 'L1',
              label: 'listOrders()',
              table: null,
              table_label: null,
              ops: [],
              file: route.file,
              line: 24,
              collapsed: full ? 0 : 1,
              confidence: 'EXTRACTED',
              weak: false
            },
            {
              index: 2,
              kind: 'read',
              from: 'L1',
              to: 'T:db:public.orders',
              label: '',
              table: 'db:public.orders',
              table_label: 'orders',
              ops: ['R'],
              file: 'src/orders/orders.service.ts',
              line: 33,
              collapsed: 0,
              confidence: 'INFERRED',
              weak: false
            }
          ],
      compact: !full,
      truncated: false,
      stats: {
        messages_total: full ? 4 : 3,
        messages_shown: isZeroTable ? 1 : 3,
        messages_hidden: 0,
        lifelines_shown: isZeroTable ? 2 : 4,
        tables: isZeroTable ? 0 : 1,
        steps_total: full ? 5 : 3,
        access_steps: isZeroTable ? 0 : 1
      }
    }
  }
}

describe('ApiView', () => {
  it('hiển thị EmptyStateGuide kèm danh sách framework hỗ trợ khi dự án có 0 route và 0 client call', async () => {
    const emptyCatalog: ApiRoutesCatalog = {
      routes: [],
      unmatched_client_calls: [],
      stats: { total_routes: 0, matched_routes: 0, orphan_routes: 0, unmatched_calls: 0, methods_breakdown: {} }
    }
    const onOpenTab = vi.fn()
    render(<ApiView projectId="p1" catalog={emptyCatalog} onOpenCode={vi.fn()} onOpenTab={onOpenTab} />)

    expect(screen.getByRole('heading', { name: 'Không phát hiện endpoint HTTP' })).toBeInTheDocument()
    expect(screen.getByText('NestJS')).toBeInTheDocument()
    expect(screen.getByText('FastAPI')).toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Mở Graph' }))
    expect(onOpenTab).toHaveBeenCalledWith('graph')
  })

  it('hiển thị lỗi kèm retry khi loadCatalog thất bại', async () => {
    const loadCatalog = vi
      .fn<(pid: string) => Promise<ApiRoutesCatalog>>()
      .mockRejectedValueOnce(new Error('routes lỗi'))
      .mockResolvedValueOnce(sampleCatalog())

    render(<ApiView projectId="p1" loadCatalog={loadCatalog} onOpenCode={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('routes lỗi')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(await screen.findByText('/api/orders')).toBeInTheDocument()
  })

  it('lọc danh mục theo HTTP method, module và từ khoá; bấm handler mở đúng file:line', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    render(<ApiView projectId="p1" catalog={sampleCatalog()} onOpenCode={onOpenCode} />)

    expect(screen.getByText('/api/orders')).toBeInTheDocument()
    expect(screen.getByText('/api/health/ping')).toBeInTheDocument()
    expect(screen.getByText('JwtAuthGuard')).toBeInTheDocument()

    // Filter by POST
    await user.click(screen.getByRole('button', { name: 'POST' }))
    expect(screen.queryByText('/api/orders')).not.toBeInTheDocument()
    expect(screen.getByText('/api/health/ping')).toBeInTheDocument()

    // Reset to ALL and filter by module
    await user.click(screen.getByRole('button', { name: 'Tất cả' }))
    await user.selectOptions(screen.getByRole('combobox', { name: /module/i }), 'OrdersModule')
    expect(screen.getByText('/api/orders')).toBeInTheDocument()
    expect(screen.queryByText('/api/health/ping')).not.toBeInTheDocument()

    // Search by DTO
    await user.selectOptions(screen.getByRole('combobox', { name: /module/i }), 'ALL')
    await user.type(screen.getByRole('searchbox'), 'PingResult')
    expect(screen.getByText('/api/health/ping')).toBeInTheDocument()
    expect(screen.queryByText('/api/orders')).not.toBeInTheDocument()

    // Click handler file:line
    await user.click(screen.getByRole('button', { name: /src\/health\/health\.controller\.ts:10/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/health/health.controller.ts', 10)
  })

  it('chọn route mở Sequence Diagram (hỗ trợ cả 0 bảng), bật Đầy đủ/Thu gọn và sao chép Mermaid', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const loadSequence = vi.fn(async (_pid: string, routeId: string, full = false) => sequenceFor(routeId, full))
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    render(
      <ApiView
        projectId="p1"
        catalog={sampleCatalog()}
        loadSequence={loadSequence}
        onOpenCode={onOpenCode}
      />
    )

    // Open sequence for 0-table POST /api/health/ping
    const seqButtons = screen.getAllByRole('button', { name: 'Xem sequence diagram' })
    await user.click(seqButtons[1])

    await waitFor(() => expect(loadSequence).toHaveBeenCalledWith('p1', 'route:post-health', false))
    expect(await screen.findByText(/Endpoint này chạm 0 bảng DB/)).toBeInTheDocument()
    expect(await screen.findByRole('img', { name: /Sơ đồ tuần tự luồng POST \/api\/health\/ping/ })).toBeInTheDocument()

    // Toggle Đầy đủ
    await user.click(screen.getByRole('button', { name: 'Đầy đủ' }))
    await waitFor(() => expect(loadSequence).toHaveBeenLastCalledWith('p1', 'route:post-health', true))

    // Copy Mermaid
    await user.click(screen.getByRole('button', { name: /Sao chép Mermaid/ }))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('sequenceDiagram'))

    // Click arrow opens code
    const svg = screen.getByRole('img', { name: /Sơ đồ tuần tự luồng/ })
    const arrow = svg.querySelector('.db-seq-msg')
    expect(arrow).not.toBeNull()
    await user.click(arrow as Element)
    expect(onOpenCode).toHaveBeenCalledWith('src/health/health.controller.ts', 10)
  })

  it('Ma trận Client ↔ Endpoint làm nổi Endpoint mồ côi và Lời gọi không khớp route', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    render(<ApiView projectId="p1" catalog={sampleCatalog()} onOpenCode={onOpenCode} />)

    await user.click(screen.getByRole('tab', { name: /Ma trận Client/ }))

    const orphanSection = screen.getByRole('region', { name: /Endpoint mồ côi/ })
    expect(within(orphanSection).getByText('/api/health/ping')).toBeInTheDocument()

    const unmatchedSection = screen.getByRole('region', { name: /Lời gọi không khớp route/ })
    expect(within(unmatchedSection).getByText('/api/v1/legacy-cache')).toBeInTheDocument()
    expect(within(unmatchedSection).getByText('legacySync')).toBeInTheDocument()

    await user.click(within(unmatchedSection).getByRole('button', { name: /web\/src\/api\/legacy\.ts:9/ }))
    expect(onOpenCode).toHaveBeenCalledWith('web/src/api/legacy.ts', 9)
  })

  it('hỗ trợ Export OpenAPI YAML, Markdown, CSV, Ask Nex và Ghim vào Báo cáo', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn()
    const onAskNex = vi.fn()
    const onPinReport = vi.fn()
    const catalog = sampleCatalog()

    render(
      <ApiView
        projectId="p1"
        projectName="orders-api"
        catalog={catalog}
        onOpenCode={vi.fn()}
        onExport={onExport}
        onAskNex={onAskNex}
        onPinReport={onPinReport}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    await user.click(screen.getByRole('menuitem', { name: /OpenAPI 3\.0/ }))
    expect(onExport).toHaveBeenCalledWith('openapi', expect.objectContaining({ catalog }))

    await user.click(screen.getByRole('button', { name: /Hỏi Nex/ }))
    expect(onAskNex).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'api' }))

    await user.click(screen.getByRole('button', { name: /Ghim vào Báo cáo/ }))
    expect(onPinReport).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'api', kind: 'table' }))

    // Verify deterministic OpenAPI YAML / Markdown / CSV outputs
    const yaml = buildOpenApiYaml(catalog, 'orders-api')
    expect(yaml).toContain('openapi: 3.0.3')
    expect(yaml).toContain('"/api/orders":')
    expect(yaml).toContain('x-input-dto: "OrderQueryDto"')

    expect(buildApiMarkdown(catalog)).toContain('/api/v1/legacy-cache')
    expect(buildApiCsv(catalog)).toContain('GET,/api/orders,OrdersModule')
  })

  it('tương thích shape mảng DTO và tables_touched dạng object từ engine list_routes', () => {
    const engineCatalog: ApiRoutesCatalog = {
      routes: [
        {
          id: 'r-engine',
          method: 'POST',
          path: '/api/items',
          route_key: '__route__POST__/api/items',
          handler: { id: 'fn:create', label: 'ItemsController.create', file: 'src/items.ts', line: 12 },
          controller_or_module: 'ItemsModule',
          middlewares: ['AuthGuard'],
          input_dto: ['CreateItemDto'],
          output_dto: ['ItemDto'],
          tables_touched: [{ id: 'db:public.items', name: 'items', full_name: 'public.items', ops: ['C'] }],
          clients: [],
          confidence: 'EXTRACTED',
          file: 'src/items.ts',
          line: 12
        }
      ],
      unmatched_client_calls: [
        {
          id: 'u-engine',
          label: 'syncClient',
          method: 'GET',
          path: '/api/legacy',
          file: 'web/sync.ts',
          line: 4,
          confidence: 'INFERRED'
        }
      ],
      stats: {
        total_routes: 1,
        matched_routes: 0,
        orphan_routes: 1,
        unmatched_calls: 1,
        methods_breakdown: { POST: 1 },
        modules_breakdown: { ItemsModule: 1 }
      }
    }

    render(<ApiView projectId="p1" catalog={engineCatalog} onOpenCode={vi.fn()} />)
    expect(screen.getByText('CreateItemDto → ItemDto')).toBeInTheDocument()
    expect(screen.getByText('items (C)')).toBeInTheDocument()
    expect(buildOpenApiYaml(engineCatalog)).toContain('x-input-dto: "CreateItemDto"')
  })

  it('phân biệt các hàng có cùng route.id theo handler_id mà không trùng React key hay selection', async () => {
    const user = userEvent.setup()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const loadSequence = vi.fn(async (_pid: string, routeId: string, full = false) => sequenceFor(routeId, full))
    try {
      const splitCatalog: ApiRoutesCatalog = {
        routes: [
          {
            ...sampleCatalog().routes[0],
            id: 'route:shared-confirm',
            handler_id: 'fn:ordersConfirm',
            handler: { id: 'fn:ordersConfirm', label: 'OrdersController.confirm', file: 'src/orders.controller.ts', line: 31 }
          },
          {
            ...sampleCatalog().routes[0],
            id: 'route:shared-confirm',
            handler_id: 'fn:paymentsConfirm',
            handler: { id: 'fn:paymentsConfirm', label: 'PaymentsController.confirm', file: 'src/payments.controller.ts', line: 18 }
          }
        ],
        unmatched_client_calls: [],
        stats: { total_routes: 2, matched_routes: 2, orphan_routes: 0, unmatched_calls: 0, methods_breakdown: { GET: 2 } }
      }

      const { container } = render(
        <ApiView projectId="p1" catalog={splitCatalog} loadSequence={loadSequence} onOpenCode={vi.fn()} />
      )

      const dupKeys = errSpy.mock.calls.filter((args) => args.some((a) => typeof a === 'string' && a.includes('same key')))
      expect(dupKeys).toEqual([])

      const selectedRows = container.querySelectorAll('tbody tr.is-selected')
      expect(selectedRows).toHaveLength(1)

      const seqButtons = screen.getAllByRole('button', { name: 'Xem sequence diagram' })
      await user.click(seqButtons[1])
      await waitFor(() => expect(loadSequence).toHaveBeenCalledWith('p1', 'route:shared-confirm', false))
    } finally {
      errSpy.mockRestore()
    }
  })
})
