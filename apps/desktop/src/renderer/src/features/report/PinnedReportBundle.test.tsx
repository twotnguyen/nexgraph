// @vitest-environment jsdom
import type { PinnedReportItem } from '@nexgraph/contracts/view-shell'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { PinnedReportBundle, pinnedViewLabel, renderDataSummaryEntries } from './PinnedReportBundle'

function samplePins(): PinnedReportItem[] {
  return [
    {
      id: 101,
      project_id: 'p1',
      view_id: 'api',
      title: 'API: 14 endpoints',
      kind: 'table',
      data: { total_routes: 14, matched_routes: 10 },
      created_at: 1_760_000_000_000
    },
    {
      id: 102,
      project_id: 'p1',
      view_id: 'history',
      title: 'Lịch sử Git: 3 hotspot',
      kind: 'metrics',
      data: { at_risk_areas: 1, top_file: 'src/orders/order.service.ts' },
      created_at: 1_760_001_000_000
    }
  ]
}

describe('PinnedReportBundle', () => {
  it('hiển thị trạng thái trống khi chưa có góc nhìn nào được ghim', () => {
    render(<PinnedReportBundle projectId="p1" items={[]} />)
    expect(screen.getByText(/Chưa có góc nhìn nào được ghim vào Báo cáo/)).toBeInTheDocument()
  })

  it('hiển thị danh sách mục đã ghim, xem trước dữ liệu và bỏ ghim mục', async () => {
    const user = userEvent.setup()
    const onUnpin = vi.fn()
    const loadPins = vi.fn(async () => ({ items: samplePins() }))

    render(<PinnedReportBundle projectId="p1" projectName="demo" loadPins={loadPins} onUnpin={onUnpin} />)

    expect(await screen.findByText('API: 14 endpoints')).toBeInTheDocument()
    expect(screen.getByText('Lịch sử Git: 3 hotspot')).toBeInTheDocument()

    // Preview toggle on first item
    const firstItem = screen.getByText('API: 14 endpoints').closest('li') as HTMLElement
    await user.click(within(firstItem).getByRole('button', { name: 'Xem trước' }))
    const preview = screen.getByLabelText('Xem trước dữ liệu đã ghim')
    expect(preview).toHaveTextContent('total_routes')
    expect(preview).toHaveTextContent('14')

    // Unpin first item
    await user.click(screen.getByRole('button', { name: 'Bỏ ghim API: 14 endpoints' }))
    expect(onUnpin).toHaveBeenCalledWith(101)
    expect(screen.queryByText('API: 14 endpoints')).not.toBeInTheDocument()
    expect(screen.getByText('Lịch sử Git: 3 hotspot')).toBeInTheDocument()
  })

  it('kích hoạt xuất gói báo cáo tổng hợp HTML, DOCX và PDF', async () => {
    const user = userEvent.setup()
    const items = samplePins()
    const onExportBundle = vi.fn(async (format) => ({
      format,
      path: `/tmp/demo-report.${format}`
    }))

    render(
      <PinnedReportBundle
        projectId="p1"
        projectName="demo"
        items={items}
        onExportBundle={onExportBundle}
      />
    )

    await user.click(screen.getByRole('button', { name: /Xuất HTML/ }))
    expect(onExportBundle).toHaveBeenNthCalledWith(1, 'html', items)
    expect(await screen.findByRole('status')).toHaveTextContent('/tmp/demo-report.html')

    await user.click(screen.getByRole('button', { name: /Xuất Word \(DOCX\)/ }))
    expect(onExportBundle).toHaveBeenNthCalledWith(2, 'docx', items)

    await user.click(screen.getByRole('button', { name: /Xuất PDF/ }))
    expect(onExportBundle).toHaveBeenNthCalledWith(3, 'pdf', items)
  })
})

describe('renderDataSummaryEntries', () => {
  it('làm phẳng nhóm số liệu, đếm mảng và không in JSON thô', () => {
    const entries = renderDataSummaryEntries({
      total_routes: 147,
      methods_breakdown: { GET: 72, POST: 39 },
      routes: [1, 2, 3],
      nested: { a: { b: 1 } }
    })
    const values = entries.map((e) => e.value).join('|')
    expect(entries[0].key).toBe('total routes')
    expect(values).toContain('GET: 72 · POST: 39')
    expect(values).not.toContain('{')
  })

  it('đổi view_id thành nhãn thẻ, giữ nguyên id lạ', () => {
    expect(pinnedViewLabel('api')).toBe('API')
    expect(pinnedViewLabel('khong-ton-tai')).toBe('khong-ton-tai')
  })
})

describe('renderDataSummaryEntries — lồng nhau', () => {
  it('mở thêm một tầng cho object hỗn hợp, kèm tiền tố khoá', () => {
    const entries = renderDataSummaryEntries({ stats: { total_routes: 5, methods: { GET: 3 } } })
    expect(entries).toEqual([
      { key: 'stats › total routes', value: '5' },
      { key: 'stats › methods', value: 'GET: 3' }
    ])
  })
})

describe('PinnedReportBundle — xử lý huỷ và lỗi xuất ngoại tuyến (G032 I05)', () => {
  it('hiển thị thông báo huỷ gọn gàng khi người dùng huỷ lưu gói PDF', async () => {
    const user = userEvent.setup()
    const items = samplePins()
    const onExportBundle = vi.fn(async (format) => ({
      format,
      cancelled: true,
      pinned_count: items.length
    }))

    render(
      <PinnedReportBundle
        projectId="p1"
        projectName="demo"
        items={items}
        onExportBundle={onExportBundle}
      />
    )

    await user.click(screen.getByRole('button', { name: /Xuất PDF/ }))
    expect(await screen.findByRole('status')).toHaveTextContent('Đã huỷ xuất gói báo cáo PDF.')
  })

  it('hiển thị thông báo lỗi khi xuất gói HTML ngoại tuyến thất bại', async () => {
    const user = userEvent.setup()
    const items = samplePins()
    const onExportBundle = vi.fn(async () => {
      throw new Error('Không thể ghi tệp đích')
    })

    render(
      <PinnedReportBundle
        projectId="p1"
        projectName="demo"
        items={items}
        onExportBundle={onExportBundle}
      />
    )

    await user.click(screen.getByRole('button', { name: /Xuất HTML/ }))
    expect(await screen.findByRole('status')).toHaveTextContent('Xuất báo cáo thất bại')
  })

  it('gọi cầu nối window.nexgraph.report.exportBundle kèm title và lang khi không truyền onExportBundle', async () => {
    const user = userEvent.setup()
    const items = samplePins()
    const exportBundle = vi.fn(async () => ({
      format: 'html' as const,
      path: '/tmp/demo-bundle.html',
      pinned_count: items.length
    }))
    Object.defineProperty(window, 'nexgraph', {
      configurable: true,
      value: { report: { exportBundle } }
    })

    try {
      render(<PinnedReportBundle projectId="p1" projectName="demo-vi" items={items} />)
      await user.click(screen.getByRole('button', { name: /Xuất HTML/ }))
      expect(exportBundle).toHaveBeenCalledWith('p1', 'html', { title: 'demo-vi', lang: 'vi' })
      expect(await screen.findByRole('status')).toHaveTextContent('/tmp/demo-bundle.html')
    } finally {
      Reflect.deleteProperty(window, 'nexgraph')
    }
  })
})
