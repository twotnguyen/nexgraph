// @vitest-environment jsdom
import type { GlobalContractItem, GlobalContractsResult } from '@nexgraph/contracts/m5-extensions'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../test-utils'
import { GlobalContractsPanel, type GlobalContractsQuery } from './GlobalContractsPanel'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const contractItem = (over: Partial<GlobalContractItem> = {}): GlobalContractItem => ({
  id: 'http:orders:GET:/v1/orders:v1',
  protocol: 'http',
  namespace: 'orders',
  method: 'GET',
  path: '/v1/orders',
  version: 'v1',
  provider_project_id: 'repo-p',
  consumer_project_ids: ['repo-c'],
  status: 'matched',
  evidence_kind: 'http_contract',
  provider_index_age_ms: 120_000,
  confidence: 'EXTRACTED',
  ...over
})

describe('GlobalContractsPanel', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('hiển thị đầy đủ khoá hợp đồng (protocol, namespace, method, path, version), nhà cung cấp/sử dụng và độ tin cậy', async () => {
    const item1 = contractItem()
    const item2 = contractItem({
      id: 'grpc:billing:Charge:/billing.Service/Charge:v2',
      protocol: 'grpc',
      namespace: 'billing',
      method: 'Charge',
      path: '/billing.Service/Charge',
      version: 'v2',
      provider_project_id: 'repo-p2',
      consumer_project_ids: [],
      status: 'version_mismatch',
      evidence_kind: 'scip_global',
      provider_index_age_ms: 3_600_000,
      confidence: 'AMBIGUOUS'
    })

    const loadContracts = vi.fn(async (): Promise<GlobalContractsResult> => ({
      active_project_ids: ['repo-p', 'repo-c', 'repo-p2'],
      items: [item1, item2],
      total: 2,
      next_cursor: null,
      has_more: false,
      stale_warning: 'Kho P2 có chỉ mục cũ hơn 1 giờ.'
    }))

    render(
      <GlobalContractsPanel
        projectIds={['repo-p', 'repo-c', 'repo-p2']}
        projectNames={{ 'repo-p': 'Orders Provider', 'repo-c': 'Checkout Consumer', 'repo-p2': 'Billing v2' }}
        loadContracts={loadContracts}
      />
    )

    expect(await screen.findByTestId('global-contracts-total')).toHaveTextContent('2 hợp đồng')
    expect(screen.getByRole('status')).toHaveTextContent('Kho P2 có chỉ mục cũ hơn 1 giờ.')

    const list = screen.getByRole('list', { name: 'Danh sách hợp đồng liên repo' })
    const cards = within(list).getAllByRole('listitem')
    expect(cards).toHaveLength(2)

    expect(cards[0]).toHaveTextContent('HTTP')
    expect(cards[0]).toHaveTextContent('GET')
    expect(cards[0]).toHaveTextContent('/v1/orders')
    expect(cards[0]).toHaveTextContent('v1')
    expect(cards[0]).toHaveTextContent('orders')
    expect(cards[0]).toHaveTextContent('Orders Provider')
    expect(cards[0]).toHaveTextContent('Checkout Consumer')
    expect(cards[0]).toHaveTextContent('Khớp hợp đồng')
    expect(cards[0]).toHaveTextContent('Chắc chắn')
    expect(cards[0]).toHaveTextContent('2 phút trước')

    expect(cards[1]).toHaveTextContent('GRPC')
    expect(cards[1]).toHaveTextContent('Charge')
    expect(cards[1]).toHaveTextContent('/billing.Service/Charge')
    expect(cards[1]).toHaveTextContent('v2')
    expect(cards[1]).toHaveTextContent('Lệch phiên bản')
    expect(cards[1]).toHaveTextContent('Chưa có bên sử dụng')
    expect(cards[1]).toHaveTextContent('Chưa chắc')
  })

  it('lọc theo protocol và repo gọi lại loader từ trang đầu và xoá bộ lọc an toàn', async () => {
    const httpItem = contractItem()
    const grpcItem = contractItem({
      id: 'grpc:auth:Verify:/auth.Verify:v1',
      protocol: 'grpc',
      namespace: 'auth',
      method: 'Verify',
      path: '/auth.Verify',
      version: 'v1',
      provider_project_id: 'repo-c',
      consumer_project_ids: ['repo-p']
    })

    const loadContracts = vi.fn(async (q: GlobalContractsQuery): Promise<GlobalContractsResult> => {
      const items = [httpItem, grpcItem].filter((it) => {
        if (q.protocol && it.protocol !== q.protocol) return false
        if (q.repoId && it.provider_project_id !== q.repoId && !it.consumer_project_ids.includes(q.repoId)) {
          return false
        }
        return true
      })
      return {
        active_project_ids: q.projectIds,
        items,
        total: items.length,
        next_cursor: null,
        has_more: false
      }
    })

    render(
      <GlobalContractsPanel
        projectIds={['repo-p', 'repo-c']}
        projectNames={{ 'repo-p': 'Repo P', 'repo-c': 'Repo C' }}
        loadContracts={loadContracts}
      />
    )

    await screen.findByText('/v1/orders')
    expect(screen.getByText('/auth.Verify')).toBeInTheDocument()

    await userEvent.selectOptions(screen.getByLabelText('Lọc theo giao thức'), 'grpc')
    await waitFor(() =>
      expect(loadContracts).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectIds: ['repo-p', 'repo-c'], protocol: 'grpc', cursor: null })
      )
    )
    expect(screen.queryByText('/v1/orders')).not.toBeInTheDocument()
    expect(screen.getByText('/auth.Verify')).toBeInTheDocument()

    await userEvent.selectOptions(screen.getByLabelText('Lọc theo kho'), 'repo-p')
    await waitFor(() =>
      expect(loadContracts).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectIds: ['repo-p', 'repo-c'], protocol: 'grpc', repoId: 'repo-p', cursor: null })
      )
    )

    await userEvent.type(screen.getByLabelText('Tìm hợp đồng theo path, namespace hoặc phiên bản'), 'no-match-xyz')
    expect(await screen.findByText('Không có hợp đồng nào khớp bộ lọc hiện tại.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Xoá bộ lọc' }))
    expect(await screen.findByText('/v1/orders')).toBeInTheDocument()
  })

  it('phân trang với nút Tải trang tiếp theo và hiển thị lỗi trang 2 với role="alert"', async () => {
    const page1Item = contractItem({ id: 'c1', path: '/v1/page-1' })
    const page2Item = contractItem({ id: 'c2', path: '/v1/page-2' })

    let failPage2 = true
    const loadContracts = vi.fn(async (q: GlobalContractsQuery): Promise<GlobalContractsResult> => {
      if (q.cursor === 'cursor-2') {
        if (failPage2) {
          failPage2 = false
          throw new Error('Không đọc được trang 2')
        }
        return {
          active_project_ids: q.projectIds,
          items: [page2Item],
          total: 2,
          next_cursor: null,
          has_more: false
        }
      }
      return {
        active_project_ids: q.projectIds,
        items: [page1Item],
        total: 2,
        next_cursor: 'cursor-2',
        has_more: true
      }
    })

    render(<GlobalContractsPanel projectIds={['repo-p', 'repo-c']} loadContracts={loadContracts} pageSize={1} />)

    expect(await screen.findByText('/v1/page-1')).toBeInTheDocument()
    expect(screen.getByText('Đang hiện 1/2 hợp đồng')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Tải trang tiếp theo' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Không đọc được trang 2')

    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(await screen.findByText('/v1/page-2')).toBeInTheDocument()
    expect(screen.getByText('/v1/page-1')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Tải trang tiếp theo' })).not.toBeInTheDocument()
  })

  it('làm mới tức thì khi thành viên bị thu hồi giữa trang 2: xoá ngay tổng cũ, huỷ truy vấn cũ và không rò tên/số lượng', async () => {
    const page1 = contractItem({
      id: 'c1',
      path: '/v1/provider-p',
      provider_project_id: 'repo-p',
      consumer_project_ids: ['repo-c']
    })
    const stalePage2Deferred = deferred<GlobalContractsResult>()
    const revokedReloadDeferred = deferred<GlobalContractsResult>()

    let callIndex = 0
    const loadContracts = vi.fn((q: GlobalContractsQuery) => {
      callIndex += 1
      if (callIndex <= 2 && q.cursor == null) {
        return Promise.resolve({
          active_project_ids: q.projectIds,
          items: [page1],
          total: 9,
          next_cursor: 'page-2',
          has_more: true
        })
      }
      if (q.cursor === 'page-2') {
        return stalePage2Deferred.promise
      }
      return revokedReloadDeferred.promise
    })

    const { rerender } = render(
      <GlobalContractsPanel
        projectIds={['repo-p', 'repo-c']}
        projectNames={{ 'repo-p': 'Secret Repo P', 'repo-c': 'Repo C' }}
        loadContracts={loadContracts}
      />
    )

    expect(await screen.findByText('/v1/provider-p')).toBeInTheDocument()
    expect(screen.getByTestId('global-contracts-total')).toHaveTextContent('9 hợp đồng')

    await userEvent.selectOptions(screen.getByLabelText('Lọc theo kho'), 'repo-p')
    await waitFor(() => expect(callIndex).toBe(2))
    expect(await screen.findByRole('button', { name: 'Tải trang tiếp theo' })).toBeInTheDocument()

    // Đang tải trang 2 thì repo-p bị thu hồi khỏi danh sách thành viên.
    await userEvent.click(screen.getByRole('button', { name: 'Tải trang tiếp theo' }))
    await waitFor(() => expect(callIndex).toBe(3))

    rerender(
      <GlobalContractsPanel
        projectIds={['repo-c']}
        projectNames={{ 'repo-p': 'Secret Repo P', 'repo-c': 'Repo C' }}
        loadContracts={loadContracts}
      />
    )

    // Ngay trước khi request mới trả về, không còn tổng cũ (9) và không còn tên Secret Repo P.
    expect(screen.queryByTestId('global-contracts-total')).not.toBeInTheDocument()
    expect(screen.queryByText('9 hợp đồng')).not.toBeInTheDocument()
    expect(screen.queryByText('Secret Repo P')).not.toBeInTheDocument()
    expect(screen.queryByText('/v1/provider-p')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Lọc theo kho')).toHaveValue('all')

    // Phản hồi trang 2 cũ trả muộn (chứa repo-p) phải bị loại bỏ hoàn toàn.
    await act(async () => {
      stalePage2Deferred.resolve({
        active_project_ids: ['repo-p', 'repo-c'],
        items: [contractItem({ id: 'stale-2', path: '/v1/stale-from-p', provider_project_id: 'repo-p' })],
        total: 9,
        next_cursor: null,
        has_more: false
      })
    })
    expect(screen.queryByText('/v1/stale-from-p')).not.toBeInTheDocument()

    // Ngay cả nếu backend trả response mới nhưng bị cache cũ rò mục thuộc repo-p,
    // UI phải tự lọc bỏ mục rò, ẩn total (không hiện tổng số lượng rò) và hiển thị cảnh báo chặn + giữ stale_warning.
    await act(async () => {
      revokedReloadDeferred.resolve({
        active_project_ids: ['repo-p', 'repo-c'],
        items: [
          contractItem({ id: 'leaked-p', path: '/v1/leaked-p', provider_project_id: 'repo-p', consumer_project_ids: ['repo-c'] }),
          contractItem({ id: 'safe-c', path: '/v1/only-c', provider_project_id: 'repo-c', consumer_project_ids: ['repo-p'] })
        ],
        total: 5,
        next_cursor: null,
        has_more: false,
        stale_warning: 'Dữ liệu chỉ mục chưa đồng bộ.'
      })
    })

    expect(await screen.findByText('/v1/only-c')).toBeInTheDocument()
    expect(screen.queryByText('/v1/leaked-p')).not.toBeInTheDocument()
    expect(screen.queryByText('Secret Repo P')).not.toBeInTheDocument()
    expect(screen.queryByTestId('global-contracts-total')).not.toBeInTheDocument()
    expect(screen.getByTestId('global-contracts-blocked-warning')).toHaveTextContent('Đã chặn dữ liệu ngoài phạm vi kho đang chọn')
    expect(screen.getByText('Dữ liệu chỉ mục chưa đồng bộ.')).toBeInTheDocument()
  })

  it('báo lỗi role="alert" khi thiếu bridge globalGraph.contracts (không hiển thị trạng thái rỗng giả)', async () => {
    installNexgraph({
      globalGraph: { contracts: undefined } as unknown as Record<string, unknown>
    })

    render(<GlobalContractsPanel projectIds={['repo-p', 'repo-c']} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Kênh đọc hợp đồng liên repo chưa sẵn sàng')
    expect(screen.queryByText('Chưa phát hiện hợp đồng liên repo nào trong phạm vi đã chọn.')).not.toBeInTheDocument()
  })

  it('khi toàn bộ mục trả về đều bị chặn do rò phạm vi, không hiện thông báo chưa phát hiện hợp đồng', async () => {
    const loadContracts = vi.fn(async (): Promise<GlobalContractsResult> => ({
      active_project_ids: ['repo-p', 'repo-c'],
      items: [contractItem({ id: 'leaked-only', path: '/v1/secret', provider_project_id: 'repo-p' })],
      total: 1,
      next_cursor: null,
      has_more: false
    }))

    render(<GlobalContractsPanel projectIds={['repo-c']} loadContracts={loadContracts} />)
    expect(await screen.findByTestId('global-contracts-blocked-warning')).toBeInTheDocument()
    expect(screen.getByText(/Dữ liệu trả về chứa mục ngoài phạm vi kho đang chọn và đã bị chặn/)).toBeInTheDocument()
    expect(screen.queryByText('Chưa phát hiện hợp đồng liên repo nào trong phạm vi đã chọn.')).not.toBeInTheDocument()
  })

  it('hiển thị trạng thái rỗng an toàn khi không có kho nào và hiển thị role="alert" khi lỗi', async () => {
    const loadContracts = vi.fn(async () => {
      throw Object.assign(new Error('Lỗi truy vấn hợp đồng'), { code: 'engine_down' })
    })

    const { rerender } = render(<GlobalContractsPanel projectIds={[]} loadContracts={loadContracts} />)
    expect(screen.getByRole('status')).toHaveTextContent('Chọn ít nhất một kho mã nguồn để xem hợp đồng liên repo.')
    expect(loadContracts).not.toHaveBeenCalled()

    rerender(<GlobalContractsPanel projectIds={['repo-a', 'repo-b']} loadContracts={loadContracts} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Lỗi truy vấn hợp đồng')
    expect(screen.queryByTestId('global-contracts-total')).not.toBeInTheDocument()
  })

  it('tự động dùng window.nexgraph.globalGraph.contracts (không truyền AbortSignal qua IPC) và hỗ trợ callback chọn/hỏi Nex', async () => {
    const item = contractItem({ id: 'c-ipc', path: '/v1/ipc-check' })
    const contracts = vi.fn(async (_query: GlobalContractsQuery): Promise<GlobalContractsResult> => ({
      active_project_ids: ['repo-p', 'repo-c'],
      items: [item],
      total: 1,
      next_cursor: null,
      has_more: false
    }))
    installNexgraph({
      globalGraph: {
        contracts
      } as unknown as Record<string, unknown>
    })

    const onSelectContract = vi.fn()
    const onAskContract = vi.fn()

    render(
      <GlobalContractsPanel
        projectIds={['repo-p', 'repo-c']}
        embedded
        onSelectContract={onSelectContract}
        onAskContract={onAskContract}
      />
    )

    expect(await screen.findByText('/v1/ipc-check')).toBeInTheDocument()
    expect(contracts).toHaveBeenCalledTimes(1)
    const sentQuery = contracts.mock.calls[0]?.[0]
    expect(sentQuery).toEqual({ projectIds: ['repo-p', 'repo-c'], cursor: null, limit: 25 })
    expect(sentQuery && 'signal' in sentQuery).toBe(false)

    await userEvent.click(screen.getByRole('button', { name: 'Xem liên kết' }))
    expect(onSelectContract).toHaveBeenCalledWith(expect.objectContaining({ id: 'c-ipc' }))

    await userEvent.click(screen.getByRole('button', { name: 'Hỏi Nex' }))
    expect(onAskContract).toHaveBeenCalledWith(expect.objectContaining({ id: 'c-ipc' }))
  })
})
