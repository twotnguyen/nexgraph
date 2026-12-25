// @vitest-environment jsdom
import type { SourceItem } from '@nexgraph/contracts/graph-types'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../test-utils'
import { SourcesPanel } from './SourcesPanel'

const item: SourceItem = { name: 'docs_page.md', file: 'sources/docs_page.md', size: 120, added_at: 1_700_000_000, url: 'https://example.com/docs/page' }
const done = { job_id: 's1', project_id: 'p1', kind: 'ingest', state: 'done' as const, files_done: 2, files_total: 2, message: null,
  result: { file: 'sources/docs_page.md' } }

describe('SourcesPanel', () => {
  it('lists sources and removes one', async () => {
    const list = vi.fn().mockResolvedValueOnce([item]).mockResolvedValue([])
    const { api } = installNexgraph({ sources: { list } })
    render(<SourcesPanel projectId="p1" />)
    expect(await screen.findByText('https://example.com/docs/page')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Xoá docs_page.md' }))
    expect(api.sources.remove).toHaveBeenCalledWith('p1', 'docs_page.md')
    expect(await screen.findByText('Chưa có nguồn nào.')).toBeInTheDocument()
  })

  it('adds a URL, waits for the job and reloads the list', async () => {
    const list = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([item])
    const { api } = installNexgraph({ sources: { list }, index: { status: vi.fn(async () => done) } })
    render(<SourcesPanel projectId="p1" />)
    await screen.findByText('Chưa có nguồn nào.')
    await userEvent.type(screen.getByLabelText('URL nguồn'), 'https://example.com/docs/page')
    await userEvent.click(screen.getByRole('button', { name: 'Thêm' }))
    expect(api.sources.add).toHaveBeenCalledWith('p1', 'https://example.com/docs/page')
    expect(await screen.findByText('docs_page.md')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByLabelText('URL nguồn')).toHaveValue(''))
  })

  it('shows why a URL was rejected', async () => {
    installNexgraph({ sources: { add: vi.fn(async () => { throw { code: 'bad_url', message: 'Blocked URL scheme' } }) } })
    render(<SourcesPanel projectId="p1" />)
    await userEvent.type(await screen.findByLabelText('URL nguồn'), 'file:///etc/passwd')
    await userEvent.click(screen.getByRole('button', { name: 'Thêm' }))
    // UI Việt dịch câu tiếng Anh của engine theo mã `bad_url` (I18N-IPC), không hiện câu thô.
    expect(await screen.findByRole('alert')).toHaveTextContent('Không tải được: URL nguồn không hợp lệ.')
  })

  it('CH-19: gửi kèm author và contributor tuỳ chọn khi thêm nguồn', async () => {
    const list = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([item])
    const { api } = installNexgraph({ sources: { list }, index: { status: vi.fn(async () => done) } })
    render(<SourcesPanel projectId="p1" />)
    await screen.findByText('Chưa có nguồn nào.')
    await userEvent.type(screen.getByLabelText('URL nguồn'), 'https://example.com/docs/page')
    await userEvent.type(screen.getByLabelText('Tác giả (tuỳ chọn)'), 'Nguyễn Văn A')
    await userEvent.type(screen.getByLabelText('Người đóng góp (tuỳ chọn)'), 'Trần B')
    await userEvent.click(screen.getByRole('button', { name: 'Thêm' }))
    expect(api.sources.add).toHaveBeenCalledWith('p1', 'https://example.com/docs/page', {
      author: 'Nguyễn Văn A',
      contributor: 'Trần B'
    })
    await waitFor(() => expect(screen.getByLabelText('Tác giả (tuỳ chọn)')).toHaveValue(''))
    expect(screen.getByLabelText('Người đóng góp (tuỳ chọn)')).toHaveValue('')
  })

  it('G030 H10: xem trước đóng góp và mô phỏng gỡ D1 giữ nguyên holder D1_copy khi trùng content hash', async () => {
    const d1: SourceItem = { name: 'D1.md', file: 'sources/D1.md', size: 256, added_at: 1_700_000_001, url: 'https://example.com/d1' }
    const d1Copy: SourceItem = { name: 'D1_copy.md', file: 'sources/D1_copy.md', size: 256, added_at: 1_700_000_002, url: 'https://example.com/d1-copy' }
    const list = vi.fn().mockResolvedValueOnce([d1, d1Copy]).mockResolvedValue([d1Copy])
    const { api } = installNexgraph({ sources: { list } })

    const loadContributions = vi.fn(async () => ({
      independent_sources: 1,
      content_hash: 'e'.repeat(64),
      contributions: [
        {
          source_id: 'D1.md',
          source_name: 'D1.md',
          content_hash: 'e'.repeat(64),
          location_kind: 'table',
          location_label: 'Bảng 1: Giới hạn API',
          shared_with_sources: ['D1_copy.md'],
          exclusive: false
        },
        {
          source_id: 'D1.md',
          source_name: 'D1.md',
          content_hash: 'e'.repeat(64),
          location_kind: 'page',
          location_label: 'Trang 2: Ghi chú riêng D1',
          shared_with_sources: [],
          exclusive: true
        }
      ],
      untrusted_warnings: ['Bỏ qua 1 đoạn nhị phân quá kích thước']
    }))

    const previewRemove = vi.fn(async () => ({
      source_id: 'D1.md',
      content_hash: 'e'.repeat(64),
      identical_copies: ['D1_copy.md'],
      holder_after_removal: 'D1_copy.md',
      exclusive_targets: [{ node_id: 'n-exc', label: 'Trang 2: Ghi chú riêng D1', kind: 'page' }],
      shared_targets: [{ node_id: 'n-shr', label: 'Bảng 1: Giới hạn API', kind: 'table', surviving_sources: ['D1_copy.md'] }],
      removed_links_count: 1,
      independent_sources_before: 1,
      independent_sources_after: 1,
      untrusted_warnings: []
    }))

    render(<SourcesPanel projectId="p1" loadContributions={loadContributions} previewRemove={previewRemove} />)
    await screen.findByText('D1.md')

    await userEvent.click(screen.getByRole('button', { name: 'Xem đóng góp D1.md' }))
    const region = await screen.findByRole('region', { name: 'Xem trước đóng góp và tác động gỡ nguồn D1.md' })
    expect(within(region).getByText('1 nguồn độc lập')).toBeInTheDocument()
    expect(within(region).getByText('Bảng 1: Giới hạn API')).toBeInTheDocument()
    expect(within(region).getByText('Dùng chung: D1_copy.md')).toBeInTheDocument()
    expect(within(region).getByText('Giữ nguyên holder D1_copy.md (trùng content hash)')).toBeInTheDocument()
    expect(within(region).getByText('Bỏ qua 1 đoạn nhị phân quá kích thước')).toBeInTheDocument()

    await userEvent.click(within(region).getByRole('button', { name: 'Xác nhận gỡ D1.md' }))
    expect(api.sources.remove).toHaveBeenCalledWith('p1', 'D1.md')
  })

  it('G030 H10: báo lỗi rõ ràng khi tải mô phỏng đóng góp thất bại', async () => {
    installNexgraph({ sources: { list: vi.fn(async () => [item]) } })
    render(
      <SourcesPanel
        projectId="p1"
        loadContributions={async () => {
          throw new Error('Không đọc được chỉ mục nguồn')
        }}
      />
    )
    await screen.findByText('docs_page.md')
    await userEvent.click(screen.getByRole('button', { name: 'Xem đóng góp docs_page.md' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Không đọc được chỉ mục nguồn')
  })
})
