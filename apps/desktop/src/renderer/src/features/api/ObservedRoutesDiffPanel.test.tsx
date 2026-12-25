// @vitest-environment jsdom
import type { ObservedHttpDiffReport } from '@nexgraph/contracts/m5-extensions'
import type { ApiRoutesCatalog } from '@nexgraph/contracts/overview-api'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertObservedTraceRelPath,
  inferObservedTraceFormat,
  normalizeObservedDiffReport,
  normalizeObservedHttpPath,
  normalizeObservedRunsList,
  sanitizeObservedDiffQuery,
  sanitizeObservedImportInput,
  sanitizeObservedRunId
} from '../../../../main/features/api/observed-diff'
import { ApiView } from './ApiView'
import { ObservedRoutesDiffPanel, type ObservedTraceRunSummary } from './ObservedRoutesDiffPanel'

afterEach(() => vi.unstubAllGlobals())

function sampleObservedReport(over: Partial<ObservedHttpDiffReport> = {}): ObservedHttpDiffReport {
  return {
    run_id: 'e2e-run-1',
    format: 'har',
    revision: 'abc123456789',
    items: [
      {
        run_id: 'e2e-run-1',
        method: 'GET',
        path_pattern: '/orders/:id',
        status_code: 200,
        observed_count: 2,
        status: 'matched',
        route_node_id: 'route:get-orders-id',
        mismatches: [
          {
            field_path: 'total',
            declared_type: 'number',
            observed_type: 'string',
            kind: 'type_mismatch'
          }
        ]
      },
      {
        run_id: 'e2e-run-1',
        method: 'POST',
        path_pattern: '/orders/:id/refund',
        status_code: null,
        observed_count: 0,
        status: 'static_unobserved',
        route_node_id: 'route:post-refund',
        mismatches: []
      },
      {
        run_id: 'e2e-run-1',
        method: 'GET',
        path_pattern: '/internal/healthz',
        status_code: 200,
        observed_count: 4,
        status: 'observed_only',
        route_node_id: null,
        mismatches: []
      }
    ],
    counts: {
      matched: 1,
      static_unobserved: 1,
      observed_only: 1
    },
    sanitized_secrets_dropped: true,
    ...over
  }
}

describe('observed-diff main helpers (G043 E11)', () => {
  it('validate đuôi .har/.zip, chặn đường dẫn bảo vệ (isProtectedRel) & traversal, sanitize runId', () => {
    expect(sanitizeObservedRunId('  run_2026-12:ok@1  ')).toBe('run_2026-12:ok@1')
    expect(() => sanitizeObservedRunId('')).toThrow()
    expect(() => sanitizeObservedRunId('../evil')).toThrow()
    expect(() => sanitizeObservedRunId('run/1')).toThrow()
    expect(() => sanitizeObservedRunId('-leading-dash')).toThrow()

    expect(assertObservedTraceRelPath('./traces\\e2e.har')).toBe('traces/e2e.har')
    expect(assertObservedTraceRelPath('artifacts/pw-trace.ZIP')).toBe('artifacts/pw-trace.ZIP')
    expect(inferObservedTraceFormat('traces/e2e.har')).toBe('har')
    expect(inferObservedTraceFormat('artifacts/pw-trace.ZIP')).toBe('playwright_trace')

    expect(() => assertObservedTraceRelPath('traces/raw.json')).toThrow(/\.har|\.zip/)
    expect(() => assertObservedTraceRelPath('.env.har')).toThrow(/bảo vệ/)
    expect(() => assertObservedTraceRelPath('.git/hooks/trace.zip')).toThrow(/bảo vệ/)
    expect(() => assertObservedTraceRelPath('secrets/id_rsa.zip')).toThrow(/bảo vệ/)
    expect(() => assertObservedTraceRelPath('../outside.har')).toThrow(/\.\./)
    expect(() => assertObservedTraceRelPath('/etc/passwd.har')).toThrow(/dự án/)
    expect(() => inferObservedTraceFormat('traces/e2e.har', 'playwright_trace')).toThrow()

    expect(() =>
      sanitizeObservedImportInput({ run_id: 'r1', file_path: 'traces/e2e.har', opt_in: false })
    ).toThrow(/opt-in/)

    expect(
      sanitizeObservedImportInput({
        run_id: 'r1',
        file_path: 'traces/e2e.har',
        opt_in: true
      })
    ).toEqual({
      run_id: 'r1',
      file_path: 'traces/e2e.har',
      format: 'har',
      opt_in: true,
      replace_run: true
    })

    expect(
      sanitizeObservedDiffQuery({ runId: 'r1', status: 'matched', method: 'get', q: 'orders' })
    ).toEqual({
      runId: 'r1',
      status: 'matched',
      method: 'GET',
      q: 'orders'
    })
  })

  it('lọc path nhạy cảm, cắt query/fragment, ẩn trường bí mật trong mismatches và tính lại counts', () => {
    expect(normalizeObservedHttpPath('https://api.example.com/orders/:id?token=secret#frag')).toBe('/orders/:id')
    expect(normalizeObservedHttpPath('/.env')).toBeNull()
    expect(normalizeObservedHttpPath('/.git/config')).toBeNull()
    expect(normalizeObservedHttpPath('/config/credentials.json')).toBeNull()

    const normalized = normalizeObservedDiffReport({
      run_id: 'run-clean',
      format: 'playwright_trace',
      revision: 'rev999',
      items: [
        {
          run_id: 'run-clean',
          method: 'get',
          path_pattern: 'https://host.local/orders/:id?secret=abc#top',
          status_code: 200,
          observed_count: 3,
          status: 'matched',
          route_node_id: 'route:1',
          mismatches: [
            { field_path: 'total', declared_type: 'number', observed_type: 'string', kind: 'type_mismatch' },
            { field_path: 'headers.authorization', declared_type: 'string', observed_type: 'string', kind: 'extra_in_observed' },
            { field_path: 'cookie', declared_type: 'string', observed_type: 'string', kind: 'extra_in_observed' }
          ]
        },
        {
          run_id: 'run-clean',
          method: 'GET',
          path_pattern: '/.env',
          status_code: 200,
          observed_count: 1,
          status: 'observed_only',
          mismatches: []
        },
        {
          run_id: 'run-clean',
          method: 'GET',
          path_pattern: '/safe',
          file: '.git/config',
          status_code: 200,
          observed_count: 1,
          status: 'observed_only',
          mismatches: []
        }
      ],
      counts: { matched: 99, static_unobserved: 99, observed_only: 99 },
      sanitized_secrets_dropped: false
    })

    expect(normalized.sanitized_secrets_dropped).toBe(true)
    expect(normalized.items).toHaveLength(1)
    expect(normalized.items[0].method).toBe('GET')
    expect(normalized.items[0].path_pattern).toBe('/orders/:id')
    expect(normalized.items[0].mismatches).toEqual([
      { field_path: 'total', declared_type: 'number', observed_type: 'string', kind: 'type_mismatch' }
    ])
    expect(normalized.counts).toEqual({ matched: 1, static_unobserved: 0, observed_only: 0 })

    expect(
      normalizeObservedRunsList([
        { run_id: 'r-ok', format: 'har', imported_at: 100, observation_count: 2 },
        { run_id: '../bad', format: 'har', imported_at: 200 }
      ])
    ).toEqual([{ run_id: 'r-ok', format: 'har', imported_at: 100, observation_count: 2, revision: null }])
  })
})

describe('ObservedRoutesDiffPanel (G043 E11)', () => {
  it('hiển thị huy hiệu Đã lược bỏ query/header/cookie, lọc đủ 3 nhóm trạng thái và hỗ trợ Hỏi Nex', async () => {
    const user = userEvent.setup()
    const onAskNex = vi.fn()
    const onSelectStaticRoute = vi.fn()
    const report = sampleObservedReport()

    const { container } = render(
      <ObservedRoutesDiffPanel
        projectId="p1"
        currentRevision="abc123456789"
        report={report}
        runs={[{ run_id: 'e2e-run-1', format: 'har', observation_count: 3, revision: 'abc123456789' }]}
        onSelectStaticRoute={onSelectStaticRoute}
        onAskNex={onAskNex}
      />
    )

    expect(screen.getByTestId('observed-sanitized-badge')).toHaveTextContent('Đã lược bỏ query/header/cookie')
    expect(container.querySelectorAll('tbody tr[data-observed-status]')).toHaveLength(3)
    expect(screen.getByText(/không phải là mã chết/)).toBeInTheDocument()

    // Lọc từng nhóm
    await user.click(screen.getByRole('button', { name: /Khớp tĩnh & runtime/ }))
    expect(container.querySelectorAll('tbody tr[data-observed-status]')).toHaveLength(1)
    expect(screen.getByText('/orders/:id')).toBeInTheDocument()
    expect(screen.getByText(/number → string/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Chưa thấy ở runtime/ }))
    expect(container.querySelectorAll('tbody tr[data-observed-status]')).toHaveLength(1)
    expect(screen.getByText('/orders/:id/refund')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Chỉ thấy ở runtime/ }))
    expect(container.querySelectorAll('tbody tr[data-observed-status]')).toHaveLength(1)
    expect(screen.getByText('/internal/healthz')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Tất cả/ }))
    expect(container.querySelectorAll('tbody tr[data-observed-status]')).toHaveLength(3)

    // Kiểm tra lớp bọc .ord-table-wrap, flexShrink: 0 & api-seq-label cho nút Hỏi Nex ở khung hẹp
    expect(container.querySelector('.ord-table-wrap')).not.toBeNull()
    const askNexBtn = screen.getByRole('button', { name: 'Hỏi Nex về GET /orders/:id' })
    expect(askNexBtn.style.flexShrink).toBe('0')
    expect(askNexBtn.querySelector('.api-seq-label')).toHaveTextContent('Hỏi Nex')

    // Mở DTO và Hỏi Nex
    await user.click(screen.getAllByRole('button', { name: 'Mở DTO' })[0])
    expect(onSelectStaticRoute).toHaveBeenCalledWith(
      'route:get-orders-id',
      expect.objectContaining({ path_pattern: '/orders/:id' })
    )

    await user.click(askNexBtn)
    expect(onAskNex).toHaveBeenCalledWith(
      expect.objectContaining({
        viewId: 'api',
        entityIds: ['route:get-orders-id'],
        summary: expect.stringContaining('total (type_mismatch')
      })
    )
  })

  it('hiển thị lỗi role="alert" rõ ràng khi thiếu bridge observedDiff (controlledReport === undefined)', async () => {
    render(<ObservedRoutesDiffPanel projectId="p1" />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'Không khả dụng dịch vụ đối chiếu HTTP runtime (thiếu bridge observedDiff).'
    )
    expect(screen.queryByText(/Chưa có dữ liệu quan sát HTTP nào được nạp/)).not.toBeInTheDocument()
  })

  it('từ chối fail-closed tệp ngoài chuẩn, đường dẫn bảo vệ và hiển thị rõ lỗi trace (unrecognized / truncated / zstd ceiling)', async () => {
    const user = userEvent.setup()
    const onImportTrace = vi.fn(async (req) => {
      if (req.file_path.includes('corrupt')) {
        throw Object.assign(new Error('Không phải lưu trữ ZIP hợp lệ (unrecognized)'), { code: 'unrecognized' })
      }
      if (req.file_path.includes('cut')) {
        throw Object.assign(new Error('Tệp trace ZIP bị cắt cụt (truncated EOF)'), { code: 'truncated' })
      }
      if (req.file_path.includes('zstd')) {
        throw new Error('Vượt trần ZIP_ZSTANDARD_WINDOW_CEILING khi giải nén trace')
      }
      return sampleObservedReport({ run_id: req.run_id, format: req.format ?? 'playwright_trace' })
    })

    render(
      <ObservedRoutesDiffPanel
        projectId="p1"
        report={null}
        onImportTrace={onImportTrace}
      />
    )

    const pathInput = screen.getByLabelText('Đường dẫn tệp trace HTTP')
    const runInput = screen.getByLabelText('Mã lần chạy (run_id)')
    const optIn = screen.getByRole('checkbox', { name: /Tôi xác nhận nạp tệp trace/ })
    const importBtn = screen.getByRole('button', { name: 'Nạp trace HTTP' })

    // Chưa xác nhận opt-in -> nút bị khóa
    fireEvent.change(pathInput, { target: { value: 'traces/e2e.har' } })
    expect(importBtn).toBeDisabled()

    // Đường dẫn nhạy cảm .env -> chặn client-side, không gọi onImportTrace
    fireEvent.change(pathInput, { target: { value: '.env.har' } })
    await user.click(optIn)
    await user.click(importBtn)
    expect(onImportTrace).not.toHaveBeenCalled()
    expect(await screen.findByRole('alert')).toHaveAttribute('data-error-kind', 'protected_path')

    // Đuôi không hợp lệ -> chặn client-side (đổi path nên phải xác nhận opt-in lại)
    fireEvent.change(pathInput, { target: { value: 'traces/raw.json' } })
    expect(importBtn).toBeDisabled()
    await user.click(optIn)
    await user.click(importBtn)
    expect(onImportTrace).not.toHaveBeenCalled()
    expect(await screen.findByRole('alert')).toHaveAttribute('data-error-kind', 'unrecognized')

    // Lỗi unrecognized từ engine
    fireEvent.change(pathInput, { target: { value: 'traces/corrupt.zip' } })
    fireEvent.change(runInput, { target: { value: 'pw-run-1' } })
    await user.click(optIn)
    await user.click(importBtn)
    await waitFor(() => expect(onImportTrace).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('alert')).toHaveAttribute('data-error-kind', 'unrecognized')
    expect(screen.getByRole('alert')).toHaveTextContent('unrecognized')

    // Lỗi truncated từ engine
    fireEvent.change(pathInput, { target: { value: 'traces/cut.zip' } })
    await user.click(optIn)
    await user.click(importBtn)
    expect(await screen.findByRole('alert')).toHaveAttribute('data-error-kind', 'truncated')

    // Lỗi Zstd ceiling từ engine
    fireEvent.change(pathInput, { target: { value: 'traces/zstd-bomb.zip' } })
    await user.click(optIn)
    await user.click(importBtn)
    expect(await screen.findByRole('alert')).toHaveAttribute('data-error-kind', 'zip_limit')

    // Nạp thành công Playwright trace .zip
    fireEvent.change(pathInput, { target: { value: 'traces/valid.zip' } })
    await user.click(optIn)
    await user.click(importBtn)
    await waitFor(() => expect(screen.getByText('Đối chiếu HTTP · pw-run-1')).toBeInTheDocument())
    expect(screen.getByText('Playwright Trace')).toBeInTheDocument()
  })

  it('xóa riêng từng run_id mà không mất run khác và báo lỗi rõ nếu xóa thất bại', async () => {
    const user = userEvent.setup()
    const runsState: ObservedTraceRunSummary[] = [
      { run_id: 'run-a', format: 'har', observation_count: 3 },
      { run_id: 'run-b', format: 'playwright_trace', observation_count: 1 }
    ]
    const onDeleteRun = vi.fn(async (runId: string) => ({ run_id: runId, deleted: true }))
    const onLoadDiff = vi.fn(async (runId?: string) =>
      sampleObservedReport({ run_id: runId ?? 'run-b', format: 'playwright_trace' })
    )

    const { container } = render(
      <ObservedRoutesDiffPanel
        projectId="p1"
        report={sampleObservedReport({ run_id: 'run-a' })}
        runs={runsState}
        onDeleteRun={onDeleteRun}
        onLoadDiff={onLoadDiff}
      />
    )

    expect(container.querySelector('[data-observed-run-id="run-a"]')).not.toBeNull()
    expect(container.querySelector('[data-observed-run-id="run-b"]')).not.toBeNull()

    await user.click(screen.getByRole('button', { name: 'Xóa lần chạy run-a' }))
    await waitFor(() => expect(onDeleteRun).toHaveBeenCalledWith('run-a'))
    await waitFor(() => expect(onLoadDiff).toHaveBeenCalledWith('run-b'))

    expect(container.querySelector('[data-observed-run-id="run-a"]')).toBeNull()
    expect(container.querySelector('[data-observed-run-id="run-b"]')).not.toBeNull()
    expect(screen.getByText(/Đã xóa dữ liệu quan sát của run_id "run-a"/)).toBeInTheDocument()

    // Nếu xóa run-b thất bại phải báo lỗi rõ ràng, không nuốt lỗi
    onDeleteRun.mockRejectedValueOnce(new Error('sqlite_locked khi xóa run-b'))
    await user.click(screen.getByRole('button', { name: 'Xóa lần chạy run-b' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('sqlite_locked khi xóa run-b')
    expect(container.querySelector('[data-observed-run-id="run-b"]')).not.toBeNull()
  })

  it('tích hợp mượt vào ApiView qua tab Quan sát HTTP và điều hướng Mở DTO về Danh mục Endpoint', async () => {
    const user = userEvent.setup()
    const catalog: ApiRoutesCatalog = {
      routes: [
        {
          id: 'route:get-orders-id',
          method: 'GET',
          path: '/orders/:id',
          route_key: '__route__GET__/orders/:id',
          handler: { id: 'fn:getOrder', label: 'OrdersController.getOrder', file: 'src/orders.controller.ts', line: 12 },
          controller_or_module: 'OrdersModule',
          middlewares: [],
          input_dto: null,
          output_dto: 'OrderDto',
          tables_touched: ['orders'],
          clients: [],
          confidence: 'EXTRACTED',
          file: 'src/orders.controller.ts',
          line: 12
        }
      ],
      unmatched_client_calls: [],
      modules: ['OrdersModule'],
      revision: 'abc123456789',
      stats: { total_routes: 1, matched_routes: 0, orphan_routes: 1, unmatched_calls: 0, methods_breakdown: { GET: 1 } }
    }

    render(
      <ApiView
        projectId="p1"
        catalog={catalog}
        observedDiff={sampleObservedReport()}
        onOpenCode={vi.fn()}
        onAskNex={vi.fn()}
      />
    )

    const observedTab = screen.getByRole('tab', { name: /Quan sát HTTP/ })
    await user.click(observedTab)
    expect(observedTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('observed-sanitized-badge')).toBeInTheDocument()
    expect(screen.getByText('/internal/healthz')).toBeInTheDocument()

    // Bấm Mở DTO -> chuyển về tab Danh mục Endpoint và mở card Contract
    await user.click(screen.getAllByRole('button', { name: 'Mở DTO' })[0])
    expect(screen.getByRole('tab', { name: /Danh mục Endpoint/ })).toHaveAttribute('aria-selected', 'true')
    const contractPanel = screen.getByRole('region', { name: 'Chi tiết Contract, DTO Drift & Consumer' })
    expect(within(contractPanel).getByText('/orders/:id')).toBeInTheDocument()
  })
})
