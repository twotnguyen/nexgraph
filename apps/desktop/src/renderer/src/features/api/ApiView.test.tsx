// @vitest-environment jsdom
import type { CrossServiceTraceView } from '@nexgraph/contracts/m3-screens'
import type { ApiRouteSequence, ApiRoutesCatalog } from '@nexgraph/contracts/overview-api'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  type ApiRoutesCatalogWithM3,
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
    const loadSequence = vi.fn(async (_pid: string, routeId: string, opts: boolean | { full?: boolean; includeContract?: boolean } = false) => {
      const full = typeof opts === 'boolean' ? opts : Boolean(opts?.full)
      return sequenceFor(routeId, full)
    })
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

    await waitFor(() =>
      expect(loadSequence).toHaveBeenCalledWith('p1', 'route:post-health', { full: false, includeContract: true })
    )
    expect(await screen.findByText(/Endpoint này chạm 0 bảng DB/)).toBeInTheDocument()
    expect(await screen.findByRole('img', { name: /Sơ đồ tuần tự luồng POST \/api\/health\/ping/ })).toBeInTheDocument()

    // Toggle Đầy đủ
    await user.click(screen.getByRole('button', { name: 'Đầy đủ' }))
    await waitFor(() =>
      expect(loadSequence).toHaveBeenLastCalledWith('p1', 'route:post-health', { full: true, includeContract: true })
    )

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
    const loadSequence = vi.fn(async (_pid: string, routeId: string, opts: boolean | { full?: boolean; includeContract?: boolean } = false) => {
      const full = typeof opts === 'boolean' ? opts : Boolean(opts?.full)
      return sequenceFor(routeId, full)
    })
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
      await waitFor(() =>
        expect(loadSequence).toHaveBeenCalledWith('p1', 'route:shared-confirm', { full: false, includeContract: true })
      )
    } finally {
      errSpy.mockRestore()
    }
  })

  it('E02: tách consumer trực tiếp vs 1-hop, hiển thị field_drifts rõ ràng và phân biệt drift thiết kế với M5 observed', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const e02Catalog: ApiRoutesCatalogWithM3 = {
      routes: [
        {
          id: 'route:post-orders-id',
          method: 'POST',
          path: '/orders/:id',
          route_key: '__route__POST__/orders/:id',
          handler: { id: 'fn:updateOrder', label: 'OrdersController.updateOrder', file: 'src/orders.controller.ts', line: 42 },
          controller_or_module: 'OrdersModule',
          middlewares: [],
          input_dto: 'UpdateOrderDto',
          output_dto: 'OrderDto',
          tables_touched: ['orders'],
          clients: [
            { id: 'c:direct', label: 'checkoutSubmit', file: 'web/Checkout.tsx', line: 18, method: 'POST', confidence: 'EXTRACTED' }
          ],
          confidence: 'EXTRACTED',
          file: 'src/orders.controller.ts',
          line: 42,
          contract: {
            route_id: 'route:post-orders-id',
            method: 'POST',
            pattern: '/orders/:id',
            framework: 'NestJS',
            service_id: 'orders-service',
            middlewares: [],
            middleware_parser_supported: false,
            input_dto_fields: [{ name: 'total', type: 'number' }],
            output_dto_fields: [{ name: 'total', type: 'string' }],
            status_codes: [200, 400],
            drifts: [
              {
                field: 'total',
                location: 'response',
                expected_type: 'number',
                actual_type: 'string',
                drift_kind: 'type_changed',
                handler_file: 'src/orders.controller.ts',
                handler_line: 48,
                client_file: 'web/Checkout.tsx',
                client_line: 22
              },
              {
                field: 'metadata',
                location: 'request',
                expected_type: null,
                actual_type: null,
                drift_kind: 'type_uninferable',
                handler_file: 'src/orders.controller.ts',
                handler_line: 50
              }
            ],
            direct_consumers: [
              {
                consumer_id: 'c:direct',
                label: 'checkoutSubmit',
                file: 'web/Checkout.tsx',
                line: 18,
                hop_kind: 'direct',
                method: 'POST',
                confidence: 'EXTRACTED'
              }
            ],
            indirect_consumers: [
              {
                consumer_id: 'c:1hop',
                label: 'CartPage.onPayClick',
                file: 'web/CartPage.tsx',
                line: 64,
                hop_kind: 'one_hop',
                via_symbol: 'checkoutSubmit',
                confidence: 'INFERRED'
              }
            ],
            confidence: 'EXTRACTED'
          }
        },
        {
          id: 'route:get-orders-id',
          method: 'GET',
          path: '/orders/:id',
          route_key: '__route__GET__/orders/:id',
          handler: { id: 'fn:getOrder', label: 'OrdersController.getOrder', file: 'src/orders.controller.ts', line: 15 },
          controller_or_module: 'OrdersModule',
          middlewares: [],
          input_dto: null,
          output_dto: 'OrderDto',
          tables_touched: ['orders'],
          clients: [],
          confidence: 'EXTRACTED',
          file: 'src/orders.controller.ts',
          line: 15
        }
      ],
      unmatched_client_calls: [],
      modules: ['OrdersModule'],
      stats: { total_routes: 2, matched_routes: 1, orphan_routes: 1, unmatched_calls: 0, methods_breakdown: { POST: 1, GET: 1 } }
    }

    render(<ApiView projectId="p1" catalog={e02Catalog} onOpenCode={onOpenCode} />)

    const contractPanel = screen.getByRole('region', { name: 'Chi tiết Contract, DTO Drift & Consumer' })
    expect(within(contractPanel).getByText(/Thiết kế & Contract tĩnh \(M3 E02\) — tách biệt khỏi observed HTTP traffic \(M5\)/)).toBeInTheDocument()
    expect(within(contractPanel).getByText(/Parser chưa hỗ trợ trích xuất middleware/)).toBeInTheDocument()
    expect(within(contractPanel).getByText('HTTP 200, 400')).toBeInTheDocument()

    // Phân biệt type_changed với type_uninferable
    const driftSection = within(contractPanel).getByRole('region', { name: 'So lệch kiểu Contract & DTO' })
    expect(within(driftSection).getByText('Lệch kiểu')).toBeInTheDocument()
    expect(within(driftSection).getByText('Chưa suy ra kiểu')).toBeInTheDocument()
    expect(within(driftSection).getByText('number → string')).toBeInTheDocument()

    // Bấm 2 vị trí handler và client từ drift
    await user.click(within(driftSection).getByRole('button', { name: /Handler: src\/orders\.controller\.ts:48/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/orders.controller.ts', 48)
    await user.click(within(driftSection).getByRole('button', { name: /Client: web\/Checkout\.tsx:22/ }))
    expect(onOpenCode).toHaveBeenCalledWith('web/Checkout.tsx', 22)

    // Tách consumer trực tiếp vs 1-hop
    const directSection = within(contractPanel).getByRole('region', { name: 'Consumer trực tiếp' })
    const oneHopSection = within(contractPanel).getByRole('region', { name: 'Consumer gián tiếp (1-hop)' })
    expect(within(directSection).getByText('checkoutSubmit')).toBeInTheDocument()
    expect(within(oneHopSection).getByText('CartPage.onPayClick')).toBeInTheDocument()
    expect(within(oneHopSection).getByText(/qua checkoutSubmit/)).toBeInTheDocument()

    // Ma trận cũng tách biệt trực tiếp vs 1-hop
    await user.click(screen.getByRole('tab', { name: /Ma trận Client/ }))
    expect(screen.getByText(/Trực tiếp: checkoutSubmit/)).toBeInTheDocument()
    expect(screen.getByText(/1-hop: CartPage\.onPayClick/)).toBeInTheDocument()
  })

  it('E03: phân biệt 6 loại kênh, tách topic trùng tên khác namespace và không vẽ cạnh trả về cho event một chiều', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const crossService: CrossServiceTraceView = {
      view: 'cross_service',
      channels: [
        {
          id: 'ch:ipc-invoke',
          channel_type: 'ipc_invoke',
          key_label: 'orders:fetch',
          namespace: 'desktop',
          one_way: false,
          has_response_edge: true,
          ipc_channel: 'orders:fetch',
          senders: [{ id: 's1', role: 'sender', label: 'OrdersPanel', file: 'src/OrdersPanel.tsx', line: 12, confidence: 'EXTRACTED' }],
          receivers: [{ id: 'r1', role: 'responder', label: 'registerOrdersIpc', file: 'src/main/orders.ts', line: 20, confidence: 'EXTRACTED' }],
          confidence: 'EXTRACTED'
        },
        {
          id: 'ch:ipc-event',
          channel_type: 'ipc_event',
          key_label: 'orders:progress',
          namespace: 'desktop',
          one_way: true,
          has_response_edge: false,
          ipc_channel: 'orders:progress',
          senders: [{ id: 's2', role: 'sender', label: 'emitProgress', file: 'src/main/orders.ts', line: 35, confidence: 'EXTRACTED' }],
          receivers: [{ id: 'r2', role: 'receiver', label: 'onProgress', file: 'src/OrdersPanel.tsx', line: 44, confidence: 'EXTRACTED' }],
          confidence: 'EXTRACTED'
        },
        {
          id: 'ch:topic-billing',
          channel_type: 'queue_topic',
          key_label: 'orders',
          namespace: 'billing',
          one_way: true,
          has_response_edge: false,
          queue_system: 'kafka',
          queue_topic: 'orders',
          senders: [{ id: 's3', role: 'sender', label: 'BillingProducer', service_namespace: 'billing', file: 'billing/pub.ts', line: 9, confidence: 'EXTRACTED' }],
          receivers: [{ id: 'r3', role: 'receiver', label: 'BillingConsumer', service_namespace: 'billing', file: 'billing/sub.ts', line: 14, confidence: 'EXTRACTED' }],
          confidence: 'EXTRACTED'
        },
        {
          id: 'ch:topic-shipping',
          channel_type: 'queue_topic',
          key_label: 'orders',
          namespace: 'shipping',
          one_way: true,
          has_response_edge: false,
          queue_system: 'kafka',
          queue_topic: 'orders',
          senders: [{ id: 's4', role: 'sender', label: 'ShippingProducer', service_namespace: 'shipping', file: 'shipping/pub.ts', line: 7, confidence: 'EXTRACTED' }],
          receivers: [{ id: 'r4', role: 'receiver', label: 'ShippingConsumer', service_namespace: 'shipping', file: 'shipping/sub.ts', line: 11, confidence: 'EXTRACTED' }],
          confidence: 'EXTRACTED'
        },
        {
          id: 'ch:graphql',
          channel_type: 'graphql',
          key_label: 'createOrder',
          namespace: 'api',
          one_way: false,
          has_response_edge: true,
          graphql_operation_type: 'mutation',
          graphql_operation: 'CreateOrder',
          graphql_field: 'createOrder',
          senders: [{ id: 's5', role: 'sender', label: 'useCreateOrder', file: 'web/gql.ts', line: 5, confidence: 'INFERRED' }],
          receivers: [{ id: 'r5', role: 'responder', label: 'OrderResolver.createOrder', file: 'api/resolver.ts', line: 30, confidence: 'EXTRACTED' }],
          confidence: 'INFERRED'
        },
        {
          id: 'ch:grpc',
          channel_type: 'grpc',
          key_label: 'orders.OrderService/GetOrder',
          namespace: 'orders',
          one_way: false,
          has_response_edge: true,
          grpc_package: 'orders',
          grpc_service: 'OrderService',
          grpc_method: 'GetOrder',
          senders: [{ id: 's6', role: 'sender', label: 'GatewayClient', file: 'gw/client.ts', line: 19, confidence: 'EXTRACTED' }],
          receivers: [{ id: 'r6', role: 'responder', label: 'OrderGrpcImpl', file: 'orders/grpc.ts', line: 41, confidence: 'EXTRACTED' }],
          confidence: 'EXTRACTED'
        },
        {
          id: 'ch:ws',
          channel_type: 'websocket',
          key_label: 'order.updated',
          namespace: 'realtime',
          one_way: true,
          has_response_edge: false,
          ws_connection: '/ws/orders',
          ws_event: 'order.updated',
          senders: [{ id: 's7', role: 'sender', label: 'OrderGateway.broadcast', file: 'api/ws.ts', line: 27, confidence: 'EXTRACTED' }],
          receivers: [{ id: 'r7', role: 'receiver', label: 'socket.on(order.updated)', file: 'web/ws.ts', line: 16, confidence: 'EXTRACTED' }],
          confidence: 'EXTRACTED'
        }
      ],
      unlinked_channels: [
        {
          id: 'ch:unlinked-emit',
          channel_type: 'ipc_event',
          key_label: 'orphan:notify',
          namespace: 'desktop',
          one_way: true,
          has_response_edge: false,
          senders: [{ id: 's8', role: 'sender', label: 'notifyOnly', file: 'src/main/notify.ts', line: 8, confidence: 'EXTRACTED' }],
          receivers: [],
          missing_consumers: ['Chưa có listener nhận orphan:notify'],
          confidence: 'AMBIGUOUS'
        }
      ],
      protocol_status: [
        { channel_type: 'ipc_invoke', supported: true, detected_count: 1, unlinked_count: 0 },
        { channel_type: 'ipc_event', supported: true, detected_count: 1, unlinked_count: 1 },
        { channel_type: 'graphql', supported: true, detected_count: 1, unlinked_count: 0 },
        { channel_type: 'grpc', supported: true, detected_count: 1, unlinked_count: 0 },
        { channel_type: 'queue_topic', supported: true, detected_count: 2, unlinked_count: 0 },
        { channel_type: 'websocket', supported: false, detected_count: 1, unlinked_count: 0, missing_adapter_reason: 'Chưa bật adapter WS đầy đủ' }
      ],
      confidence: 'EXTRACTED'
    }

    render(<ApiView projectId="p1" catalog={sampleCatalog()} crossService={crossService} onOpenCode={onOpenCode} />)

    await user.click(screen.getByRole('tab', { name: /Kênh/ }))

    // Đủ 6 dòng trạng thái giao thức trong bảng
    const matrixTable = screen.getByRole('region', { name: 'Danh mục 6 loại kênh xuyên tiến trình' })
    for (const kind of ['ipc_invoke', 'ipc_event', 'graphql', 'grpc', 'queue_topic', 'websocket']) {
      expect(within(matrixTable).getByText(kind)).toBeInTheDocument()
    }
    expect(within(matrixTable).getByText('Chưa bật adapter WS đầy đủ')).toBeInTheDocument()

    // Hai topic trùng tên `orders` trên hai namespace `billing` và `shipping` vẫn tách biệt
    const billingCard = screen.getByRole('article', { name: 'Queue / Topic: orders (billing)' })
    const shippingCard = screen.getByRole('article', { name: 'Queue / Topic: orders (shipping)' })
    expect(within(billingCard).getByText('BillingProducer')).toBeInTheDocument()
    expect(within(billingCard).queryByText('ShippingProducer')).not.toBeInTheDocument()
    expect(within(shippingCard).getByText('ShippingProducer')).toBeInTheDocument()
    expect(within(shippingCard).queryByText('BillingProducer')).not.toBeInTheDocument()

    // Event một chiều KHÔNG vẽ cạnh trả về; ipc_invoke CÓ cạnh trả về
    const invokeCard = screen.getByRole('article', { name: 'IPC Invoke: orders:fetch (desktop)' })
    const eventCard = screen.getByRole('article', { name: 'IPC Event: orders:progress (desktop)' })
    expect(invokeCard.querySelector('[data-testid="channel-response-edge"]')).not.toBeNull()
    expect(eventCard.querySelector('[data-testid="channel-response-edge"]')).toBeNull()
    expect(within(eventCard).getByText(/Sự kiện một chiều — không vẽ cạnh trả về/)).toBeInTheDocument()

    // Kênh chưa nối nằm ở danh sách riêng
    const unlinkedRegion = screen.getByRole('region', { name: 'Kênh chưa nối' })
    expect(within(unlinkedRegion).getByRole('article', { name: /orphan:notify/ })).toBeInTheDocument()
    await user.click(within(unlinkedRegion).getByRole('button', { name: /src\/main\/notify\.ts:8/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/main/notify.ts', 8)
  })

  it('truyền { drift: true } khi nạp danh mục, đọc đúng route.drifts & result.drift từ catalog.py và báo lỗi contract/export/pin rõ ràng', async () => {
    const user = userEvent.setup()
    const engineDriftCatalog: ApiRoutesCatalogWithM3 = {
      routes: [
        {
          id: 'route:orders-drift',
          method: 'POST',
          path: '/orders/:id',
          route_key: '__route__POST__/orders/:id',
          handler: { id: 'fn:upd', label: 'OrdersController.update', file: 'src/orders.ts', line: 10 },
          controller_or_module: 'OrdersModule',
          middlewares: [],
          input_dto: 'UpdateOrderDto',
          output_dto: 'OrderDto',
          tables_touched: [],
          clients: [],
          confidence: 'EXTRACTED',
          file: 'src/orders.ts',
          line: 10,
          drifts: [
            {
              field: 'total',
              location: 'response',
              expected_type: 'number',
              actual_type: 'string',
              drift_kind: 'type_changed',
              handler_file: 'src/orders.ts',
              handler_line: 18,
              client_file: 'web/orders.ts',
              client_line: 9
            }
          ]
        }
      ],
      unmatched_client_calls: [],
      drift: {
        routes_with_drift: 1,
        total_drifts: 1,
        uninferable_types: 0,
        items: [
          {
            route_id: 'route:orders-drift',
            method: 'POST',
            path: '/orders/:id',
            drifts: [
              {
                field: 'total',
                location: 'response',
                expected_type: 'number',
                actual_type: 'string',
                drift_kind: 'type_changed'
              }
            ]
          }
        ]
      },
      stats: { total_routes: 1, matched_routes: 0, orphan_routes: 1, unmatched_calls: 0, methods_breakdown: { POST: 1 } }
    }

    const loadCatalog = vi.fn(async () => engineDriftCatalog)
    const loadSequence = vi.fn(async (_pid: string, routeId: string, opts: boolean | { full?: boolean; includeContract?: boolean } = false) => {
      const full = typeof opts === 'boolean' ? opts : Boolean(opts?.full)
      return {
        ...sequenceFor(routeId, full),
        contract: {
          route_id: routeId,
          method: 'POST',
          pattern: '/orders/:id',
          middlewares: [],
          middleware_parser_supported: true,
          input_dto_fields: [],
          output_dto_fields: [{ name: 'total', type: 'string' }],
          status_codes: [200],
          drifts: engineDriftCatalog.routes[0].drifts ?? [],
          direct_consumers: [],
          indirect_consumers: [],
          confidence: 'EXTRACTED' as const
        }
      }
    })
    const onExport = vi.fn(async () => {
      throw new Error('export hỏng')
    })
    const onPinReport = vi.fn(async () => {
      throw new Error('pin hỏng')
    })

    render(
      <ApiView
        projectId="p1"
        loadCatalog={loadCatalog}
        loadSequence={loadSequence}
        onOpenCode={vi.fn()}
        onExport={onExport}
        onPinReport={onPinReport}
      />
    )

    await waitFor(() => expect(loadCatalog).toHaveBeenCalledWith('p1', { drift: true }))
    expect(await screen.findByText('1 lệch DTO')).toBeInTheDocument()
    const driftRegion = screen.getByRole('region', { name: 'So lệch kiểu Contract & DTO' })
    expect(within(driftRegion).getByText('number → string')).toBeInTheDocument()

    // Lỗi Export và Pin phải hiển thị alert thay vì im lặng
    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    await user.click(screen.getByRole('menuitem', { name: /OpenAPI 3\.0/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('export hỏng')

    await user.click(screen.getByRole('button', { name: /Ghim vào Báo cáo/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('pin hỏng')

    // Kiểm tra loadSequence nhận includeContract: true
    await user.click(screen.getByRole('button', { name: 'Xem sequence diagram' }))
    await waitFor(() =>
      expect(loadSequence).toHaveBeenCalledWith('p1', 'route:orders-drift', { full: false, includeContract: true })
    )
  })

  it('hiển thị cảnh báo lỗi khi loadRouteContract thất bại thay vì báo giả không có lệch DTO', async () => {
    const user = userEvent.setup()
    const loadRouteContract = vi.fn(async () => {
      throw new Error('contract endpoint lỗi')
    })

    render(
      <ApiView
        projectId="p1"
        catalog={sampleCatalog()}
        loadRouteContract={loadRouteContract}
        onOpenCode={vi.fn()}
      />
    )

    const contractBtns = screen.getAllByRole('button', { name: 'Xem contract' })
    await user.click(contractBtns[0])

    expect(await screen.findByText(/Không tải được chi tiết contract\/DTO: contract endpoint lỗi/)).toBeInTheDocument()
    expect(screen.queryByText(/Không phát hiện lệch kiểu DTO tĩnh trên endpoint này/)).not.toBeInTheDocument()
  })

  it('NEW-BUG-03: giữ thanh sub-tab khi 0 endpoint tĩnh để người dùng vẫn mở được Kênh và Quan sát HTTP', async () => {
    const user = userEvent.setup()
    const emptyCatalog: ApiRoutesCatalog = {
      routes: [],
      unmatched_client_calls: [],
      stats: { total_routes: 0, matched_routes: 0, orphan_routes: 0, unmatched_calls: 0, methods_breakdown: {} }
    }
    render(<ApiView projectId="p1" catalog={emptyCatalog} onOpenCode={vi.fn()} />)
    expect(screen.getByRole('tab', { name: /Kênh/ })).toBeInTheDocument()
    const observedTab = screen.getByRole('tab', { name: /Quan sát HTTP/ })
    await user.click(observedTab)
    expect(observedTab).toHaveAttribute('aria-selected', 'true')
  })
})
