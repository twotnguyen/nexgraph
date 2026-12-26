// @vitest-environment jsdom

import type { NexGraphApi } from '@nexgraph/contracts/api'
import type { GraphNode, SearchHit } from '@nexgraph/contracts/graph-types'
import type { SemanticExplorePageResult, SemanticSearchCursor } from '@nexgraph/contracts/semantic-search-types'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { emptySemanticSearchStatus, installNexgraph } from '../../test-utils'
import { SearchPanel } from './SearchPanel'

const gnode = (id: string): GraphNode => ({
  id, kind: 'method', label: id.split('::').pop() ?? id, qualified_name: id, language: 'python', file: 'payments.py',
  line_start: 2, line_end: 3, is_test: false, origin: 'ast', signature: null, community: null
})
const hit = (id: string): SearchHit => ({ node: gnode(id), score: 1 })

function semanticOn() {
  return emptySemanticSearchStatus({
    enabled: true, available: true,
    model: { ...emptySemanticSearchStatus().model, installed: true, verified: true, path: '/models/multilingual-e5-small' },
    index: { ...emptySemanticSearchStatus().index, state: 'done', model: 'multilingual-e5-small', embedded: 3, total: 3, done: 3, last_embedded: 3 }
  })
}

describe('SearchPanel — chế độ tìm kiếm ngữ nghĩa (H2)', () => {
  it('mặc định Từ khoá; Ngữ nghĩa/Kết hợp bị khoá kèm gợi ý khi dự án chưa bật', async () => {
    const search = vi.fn(async (): Promise<SearchHit[]> => [])
    installNexgraph({ graph: { search } })
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} />)
    const keyword = screen.getByRole('radio', { name: 'Từ khoá' })
    const semantic = screen.getByRole('radio', { name: 'Ngữ nghĩa' })
    const hybrid = screen.getByRole('radio', { name: 'Kết hợp' })
    expect(keyword).toHaveAttribute('aria-checked', 'true')
    await waitFor(() => expect(semantic).toBeDisabled())
    expect(hybrid).toBeDisabled()
    expect(screen.getByText(/Bật và tải model tìm kiếm ngữ nghĩa trong Cài đặt dự án/)).toBeInTheDocument()
  })

  it('dự án đã bật: chọn Ngữ nghĩa/Kết hợp gửi mode tương ứng và hiện kết quả', async () => {
    const search = vi.fn(async (_pid: string, q: string, opts?: { mode?: string }): Promise<SearchHit[]> =>
      opts?.mode === 'semantic' ? [hit(`payments.py::${q}#semantic`)] : opts?.mode === 'hybrid' ? [hit(`payments.py::${q}#hybrid`)] : [hit(`payments.py::${q}#keyword`)])
    installNexgraph({ graph: { search }, semanticSearch: { status: vi.fn(async () => semanticOn()) } })
    const user = userEvent.setup()
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} />)
    const semantic = screen.getByRole('radio', { name: 'Ngữ nghĩa' })
    await waitFor(() => expect(semantic).toBeEnabled())
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'thanh toán')
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('p1', 'thanh toán', { limit: 30 }), { timeout: 2000 })
    await user.click(semantic)
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('p1', 'thanh toán', { limit: 30, mode: 'semantic' }), { timeout: 2000 })
    expect(await screen.findByText(/thanh toán/)).toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: 'Kết hợp' }))
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('p1', 'thanh toán', { limit: 30, mode: 'hybrid' }), { timeout: 2000 })
  })

  it('bị tắt lại từ ngoài (onChanged) thì chuyển về Từ khoá và khoá lại hai chế độ ngữ nghĩa', async () => {
    const hooks: { handler?: (pid: string) => void } = {}
    const search = vi.fn(async (): Promise<SearchHit[]> => [hit('payments.py::charge#keyword')])
    const status = vi.fn(async () => semanticOn())
    installNexgraph({
      graph: { search },
      semanticSearch: { status, onChanged: vi.fn((cb: (pid: string) => void) => { hooks.handler = cb; return () => {} }) }
    })
    const user = userEvent.setup()
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} />)
    const semantic = screen.getByRole('radio', { name: 'Ngữ nghĩa' })
    await waitFor(() => expect(semantic).toBeEnabled())
    await user.click(semantic)
    expect(semantic).toHaveAttribute('aria-checked', 'true')
    status.mockResolvedValueOnce(emptySemanticSearchStatus())
    hooks.handler?.('p1')
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Từ khoá' })).toHaveAttribute('aria-checked', 'true'))
    expect(screen.getByRole('radio', { name: 'Ngữ nghĩa' })).toBeDisabled()
  })

  it('D01: chế độ Kết hợp + Vì sao khớp hiển thị cả đóng góp search và vector', async () => {
    const search = vi.fn(async (_pid: string, _q: string, opts?: { mode?: string; explain?: boolean }): Promise<SearchHit[]> => [{
      ...hit('payments.py::charge#hybrid'),
      ...(opts?.explain ? {
        explain: {
          mode: opts.mode ?? 'keyword',
          ranks: { search: 2, vector: 1 },
          contributions: { search: 1 / 62, vector: 1 / 61 },
          reasons: ['search', 'vector'],
          vector_enabled: true
        }
      } : {})
    }] as SearchHit[])
    installNexgraph({ graph: { search }, semanticSearch: { status: vi.fn(async () => semanticOn()) } })
    const user = userEvent.setup()
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} />)
    const hybrid = screen.getByRole('radio', { name: 'Kết hợp' })
    await waitFor(() => expect(hybrid).toBeEnabled())
    await user.click(hybrid)
    await user.click(screen.getByRole('button', { name: 'Vì sao khớp' }))
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'charge')

    await waitFor(() => expect(search).toHaveBeenLastCalledWith('p1', 'charge', { limit: 30, mode: 'hybrid', explain: true }), { timeout: 2000 })
    const box = await screen.findByTestId('search-explain-box')
    expect(box).toHaveTextContent('search #2')
    expect(box).toHaveTextContent('vector #1')
    expect(box).not.toHaveTextContent('Vector: tắt')
  })
})

describe('SearchPanel — G024 D09 khoá lát cắt, phân trang cursor & snapshot', () => {
  const makeCursor = (token: string, offset: number, over: Partial<SemanticSearchCursor> = {}): SemanticSearchCursor => ({
    token,
    revision: '1',
    policy_digest: 'pol-1',
    index_fingerprint: 'fp-v1',
    scope: 'all',
    mode: 'keyword',
    page_size: 2,
    offset,
    ...over
  })

  it('khoá lát cắt phân trang nhiều trang [A, B] -> [C] không lặp mục và quay lại trang trước ổn định', async () => {
    const hitA = hit('a.py::fn_a#method')
    const hitB = hit('b.py::fn_b#method')
    const hitC = hit('c.py::fn_c#method')
    const explore = vi.fn(async (_pid: string, req: { cursor?: unknown; page_size?: number }): Promise<SemanticExplorePageResult<SearchHit>> => {
      if (!req.cursor) {
        return {
          items: [hitA, hitB],
          cursor: makeCursor('cur-page-2', 2),
          next_cursor: 'cur-page-2',
          has_more: true,
          skipped_count: 0,
          stale_index_required: false
        }
      }
      return {
        items: [hitC],
        cursor: makeCursor('cur-done', 3),
        next_cursor: null,
        has_more: false,
        skipped_count: 1,
        stale_index_required: false
      }
    })
    installNexgraph({
      graph: { search: vi.fn(async () => [hitA, hitB, hitC]) },
      semanticSearch: {
        status: vi.fn(async () => emptySemanticSearchStatus({
          enabled: true,
          available: true,
          index: { ...emptySemanticSearchStatus().index, state: 'done', embedded: 3, total: 3, done: 3, index_fingerprint: 'fp-v1' }
        })),
        explore
      } as Partial<NexGraphApi['semanticSearch']>
    })

    const user = userEvent.setup()
    render(<SearchPanel projectId="p1" revision={1} policyDigest="pol-1" onOpen={vi.fn()} />)
    await user.selectOptions(screen.getByLabelText('Cỡ trang lát cắt'), '2')
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'fn')
    await user.click(screen.getByRole('button', { name: 'Khoá lát cắt' }))

    await waitFor(() => expect(explore).toHaveBeenCalledWith('p1', expect.objectContaining({
      query: 'fn',
      page_size: 2,
      cursor: null,
      snapshot: expect.objectContaining({
        revision: '1',
        policy: 'pol-1',
        index_fingerprint: 'fp-v1'
      })
    })))
    expect(await screen.findByText(/fn_a/)).toBeInTheDocument()
    expect(screen.getByText(/fn_b/)).toBeInTheDocument()
    expect(screen.queryByText(/fn_c/)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Trang sau' }))
    await waitFor(() => expect(explore).toHaveBeenLastCalledWith('p1', expect.objectContaining({
      cursor: 'cur-page-2',
      snapshot: expect.objectContaining({
        revision: '1',
        policy: 'pol-1',
        index_fingerprint: 'fp-v1'
      })
    })))
    expect(await screen.findByText(/fn_c/)).toBeInTheDocument()
    expect(screen.queryByText(/fn_a/)).not.toBeInTheDocument()
    expect(screen.queryByText(/fn_b/)).not.toBeInTheDocument()
    expect(screen.getByTestId('slice-pagination-bar')).toHaveTextContent('Trang 2 · Đã bỏ qua 1')

    await user.click(screen.getByRole('button', { name: 'Trang trước' }))
    expect(await screen.findByText(/fn_a/)).toBeInTheDocument()
    expect(screen.getByText(/fn_b/)).toBeInTheDocument()
  })

  it('cảnh báo và buộc chạy lại khi index_fingerprint đổi giữa trang 1 và trang 2 (không dùng cursor cũ)', async () => {
    const hooks: { handler?: (pid: string) => void } = {}
    const status = vi.fn(async () => emptySemanticSearchStatus({
      enabled: true,
      available: true,
      index: { ...emptySemanticSearchStatus().index, state: 'done', embedded: 3, total: 3, done: 3, index_fingerprint: 'fp-v1' }
    }))
    const explore = vi.fn(async (): Promise<SemanticExplorePageResult<SearchHit>> => ({
      items: [hit('a.py::fn_a#method'), hit('b.py::fn_b#method')],
      cursor: makeCursor('cur-page-2', 2),
      next_cursor: 'cur-page-2',
      has_more: true,
      skipped_count: 0,
      stale_index_required: false
    }))
    installNexgraph({
      graph: { search: vi.fn(async () => []) },
      semanticSearch: {
        status,
        onChanged: vi.fn((cb: (pid: string) => void) => { hooks.handler = cb; return () => {} }),
        explore
      } as Partial<NexGraphApi['semanticSearch']>
    })

    const user = userEvent.setup()
    render(<SearchPanel projectId="p1" revision={1} policyDigest="pol-1" onOpen={vi.fn()} />)
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'fn')
    await user.click(screen.getByRole('button', { name: 'Khoá lát cắt' }))
    expect(await screen.findByText(/fn_a/)).toBeInTheDocument()
    expect(explore).toHaveBeenCalledTimes(1)

    status.mockResolvedValueOnce(emptySemanticSearchStatus({
      enabled: true,
      available: true,
      index: { ...emptySemanticSearchStatus().index, state: 'done', embedded: 4, total: 4, done: 4, index_fingerprint: 'fp-v2' }
    }))
    hooks.handler?.('p1')

    const warning = await screen.findByTestId('slice-stale-warning')
    expect(warning).toHaveTextContent('fp-v1')
    expect(warning).toHaveTextContent('fp-v2')
    expect(screen.getByRole('button', { name: 'Trang sau' })).toBeDisabled()
    expect(explore).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'Chạy lại truy vấn' }))
    await waitFor(() => expect(explore).toHaveBeenCalledTimes(2))
    expect(explore).toHaveBeenLastCalledWith('p1', expect.objectContaining({
      cursor: null,
      snapshot: expect.objectContaining({ index_fingerprint: 'fp-v2' })
    }))
    expect(screen.queryByTestId('slice-stale-warning')).not.toBeInTheDocument()
  })

  it('cảnh báo và yêu cầu chạy lại khi SourcePolicy thay đổi hoặc engine trả stale_index_required', async () => {
    const explore = vi.fn()
      .mockResolvedValueOnce({
        items: [hit('a.py::fn_a#method'), hit('b.py::fn_b#method')],
        cursor: makeCursor('cur-page-2', 2),
        next_cursor: 'cur-page-2',
        has_more: true,
        skipped_count: 0,
        stale_index_required: false
      })
      .mockResolvedValueOnce({
        items: [],
        cursor: null,
        next_cursor: null,
        has_more: false,
        skipped_count: 1,
        stale_index_required: true,
        stale_reason: 'Quyền SourcePolicy đã thu hồi tệp b.py giữa hai trang.'
      })
    installNexgraph({
      graph: { search: vi.fn(async () => []) },
      semanticSearch: {
        status: vi.fn(async () => emptySemanticSearchStatus({
          enabled: true,
          available: true,
          index: { ...emptySemanticSearchStatus().index, state: 'done', embedded: 3, total: 3, done: 3, index_fingerprint: 'fp-v1' }
        })),
        explore
      } as Partial<NexGraphApi['semanticSearch']>
    })

    const user = userEvent.setup()
    const { rerender } = render(<SearchPanel projectId="p1" revision={1} policyDigest="pol-1" onOpen={vi.fn()} />)
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'fn')
    await user.click(screen.getByRole('button', { name: 'Khoá lát cắt' }))
    expect(await screen.findByText(/fn_a/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Trang sau' }))
    const serverWarning = await screen.findByTestId('slice-stale-warning')
    expect(serverWarning).toHaveTextContent('SourcePolicy')
    expect(screen.getByText(/fn_a/)).toBeInTheDocument()

    rerender(<SearchPanel projectId="p1" revision={1} policyDigest="pol-2" onOpen={vi.fn()} />)
    const propWarning = await screen.findByTestId('slice-stale-warning')
    expect(propWarning).toHaveTextContent('pol-1')
    expect(propWarning).toHaveTextContent('pol-2')
  })

  it('hỗ trợ dạng cây gọn, mở tên đầy đủ và lưu/mở lại lát cắt khi index đã đổi', async () => {
    const hitA = hit('a.py::Service.fn_a#method')
    const explore = vi.fn(async (): Promise<SemanticExplorePageResult<SearchHit>> => ({
      items: [hitA],
      cursor: makeCursor('cur-1', 1),
      next_cursor: null,
      has_more: false,
      skipped_count: 0,
      stale_index_required: false
    }))
    installNexgraph({
      graph: { search: vi.fn(async () => [hitA]) },
      semanticSearch: {
        status: vi.fn(async () => emptySemanticSearchStatus({
          enabled: true,
          available: true,
          index: { ...emptySemanticSearchStatus().index, state: 'done', embedded: 1, total: 1, done: 1, index_fingerprint: 'fp-v1' }
        })),
        explore
      } as Partial<NexGraphApi['semanticSearch']>
    })

    const user = userEvent.setup()
    const { rerender } = render(<SearchPanel projectId="p1" revision={1} policyDigest="pol-1" onOpen={vi.fn()} />)
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'fn_a')
    await user.click(screen.getByRole('button', { name: 'Khoá lát cắt' }))
    await screen.findByText(/Service\.fn_a/)

    await user.click(screen.getByRole('button', { name: 'Dạng cây gọn' }))
    expect(screen.getByTestId('search-compact-tree')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Mở tên đầy đủ' }))
    expect(screen.getByText('a.py::Service.fn_a#method')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Lưu lát cắt' }))
    expect(screen.getByText('Lát cắt đã lưu (1)')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Mở khoá lát cắt' }))
    rerender(<SearchPanel projectId="p1" revision={1} policyDigest="pol-1" indexFingerprint="fp-v2" onOpen={vi.fn()} />)
    await user.click(screen.getByText('Lát cắt đã lưu (1)'))
    await user.click(screen.getByRole('button', { name: /fn_a\s*·\s*keyword/ }))
    const staleWarning = await screen.findByTestId('slice-stale-warning')
    expect(staleWarning).toHaveTextContent('fp-v1')
    expect(staleWarning).toHaveTextContent('fp-v2')
  })

  it('phân trang chế độ keyword khi index_fingerprint=null (rev:0 · idx:none) không gửi snapshot rev:0 giả và sang trang 2 mượt', async () => {
    const hitA = hit('a.py::course_a#method')
    const hitB = hit('b.py::course_b#method')
    const hitC = hit('c.py::course_c#method')
    const explore = vi.fn(async (_pid: string, req: { cursor?: unknown; snapshot?: Record<string, unknown> }) => {
      if (!req.cursor) {
        expect(req.snapshot).toBeUndefined()
        return {
          items: [hitA, hitB],
          cursor: makeCursor('ngc1.page2', 2, {
            revision: 'eng-rev-hash',
            policy_digest: 'eng-pol-hash',
            index_fingerprint: 'keyword:eng-rev-hash'
          }),
          next_cursor: 'ngc1.page2',
          has_more: true,
          skipped_count: 0,
          stale_index_required: false
        }
      }
      expect(req.snapshot).toEqual(expect.objectContaining({
        revision: 'eng-rev-hash',
        policy: 'eng-pol-hash',
        policy_digest: 'eng-pol-hash',
        index_fingerprint: 'keyword:eng-rev-hash'
      }))
      return {
        items: [hitC],
        cursor: null,
        next_cursor: null,
        has_more: false,
        skipped_count: 0,
        stale_index_required: false
      }
    })
    installNexgraph({
      graph: { search: vi.fn(async () => [hitA, hitB, hitC]) },
      semanticSearch: {
        status: vi.fn(async () => emptySemanticSearchStatus()),
        explore
      } as Partial<NexGraphApi['semanticSearch']>
    })

    const user = userEvent.setup()
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} />)
    await user.selectOptions(screen.getByLabelText('Cỡ trang lát cắt'), '2')
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'course')
    await user.click(screen.getByRole('button', { name: 'Khoá lát cắt' }))

    expect(await screen.findByText(/course_a/)).toBeInTheDocument()
    expect(screen.getByText(/course_b/)).toBeInTheDocument()
    expect(screen.queryByTestId('slice-stale-warning')).not.toBeInTheDocument()

    const badge = screen.getByTestId('slice-snapshot-badge')
    expect(badge).toHaveTextContent('idx:keyword:eng-rev-')
    expect(badge).toHaveAttribute('title', expect.stringContaining('keyword:eng-rev-hash'))

    await user.click(screen.getByRole('button', { name: 'Trang sau' }))
    expect(await screen.findByText(/course_c/)).toBeInTheDocument()
    expect(screen.queryByTestId('slice-stale-warning')).not.toBeInTheDocument()
    expect(explore).toHaveBeenCalledTimes(2)
  })

  it('hiển thị thông báo lỗi role="alert" khi saveSlice hoặc deleteSlice thất bại, không nuốt lỗi', async () => {
    const listSlices = vi.fn(async () => [{
      id: 's1',
      project_id: 'p1',
      query: 'existing',
      mode: 'keyword' as const,
      scope: 'all',
      index_fingerprint: '',
      created_at: 1700000000
    }])
    const saveSlice = vi.fn(async () => {
      throw new Error('Không ghi được lát cắt lên main')
    })
    const deleteSlice = vi.fn(async () => {
      throw new Error('Không xoá được lát cắt trên main')
    })
    installNexgraph({
      graph: { search: vi.fn(async () => [hit('a.py::fn_a#method')]) },
      semanticSearch: {
        status: vi.fn(async () => emptySemanticSearchStatus()),
        listSlices,
        saveSlice,
        deleteSlice
      } as Partial<NexGraphApi['semanticSearch']>
    })

    const user = userEvent.setup()
    render(<SearchPanel projectId="p1" onOpen={vi.fn()} />)
    await user.type(screen.getByLabelText('Tìm trong đồ thị'), 'fn_a')
    await user.click(screen.getByRole('button', { name: 'Lưu lát cắt' }))

    const saveAlert = await screen.findByTestId('slice-action-error')
    expect(saveAlert).toHaveAttribute('role', 'alert')
    expect(saveAlert).toHaveTextContent('Không ghi được lát cắt lên main')

    await user.click(screen.getByText('Lát cắt đã lưu (1)'))
    await user.click(screen.getByRole('button', { name: 'Xoá lát cắt existing' }))

    const deleteAlert = await screen.findByTestId('slice-action-error')
    expect(deleteAlert).toHaveAttribute('role', 'alert')
    expect(deleteAlert).toHaveTextContent('Không xoá được lát cắt trên main')
  })

  it('CG-28: không gọi status mỗi giây khi semantic đang idle/error (chỉ poll khi đang tải hoặc lập chỉ mục)', async () => {
    vi.useFakeTimers()
    try {
      const status = vi.fn(async () => emptySemanticSearchStatus({ enabled: true, available: false }))
      installNexgraph({
        graph: { search: vi.fn(async () => []) },
        semanticSearch: { status }
      })
      render(<SearchPanel projectId="p-idle" onOpen={vi.fn()} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(status).toHaveBeenCalledTimes(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
      expect(status).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
