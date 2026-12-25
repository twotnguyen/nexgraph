// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { GraphNode, SearchHit } from '@nexgraph/contracts/graph-types'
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
