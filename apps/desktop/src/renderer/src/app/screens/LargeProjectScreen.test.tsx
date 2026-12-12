// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { ScanInfo } from '@nexgraph/contracts/graph-types'
import { project } from '../../test-utils'
import { LargeProjectScreen } from './LargeProjectScreen'

const scan: ScanInfo = {
  files: 12345, by_language: { dart: 12000 }, large: true, threshold: 5000,
  top_dirs: [{ path: 'lib/features', files: 9000 }, { path: 'packages/Đồ án', files: 3000 }]
}

function setup() {
  const onChoose = vi.fn()
  const onCancel = vi.fn()
  render(<LargeProjectScreen project={project()} scan={scan} onChoose={onChoose} onCancel={onCancel} />)
  return { onChoose, onCancel }
}

describe('LargeProjectScreen', () => {
  it('states the file count and threshold in vi-VN format', () => {
    setup()
    expect(screen.getByText(/12\.345 tệp mã/)).toBeInTheDocument()
    expect(screen.getByText(/vượt ngưỡng 5\.000/)).toBeInTheDocument()
  })

  it('lists top directories with file counts and chooses one', async () => {
    const { onChoose } = setup()
    const btn = screen.getByRole('button', { name: /lib\/features/ })
    expect(btn).toHaveTextContent('9.000 tệp')
    await userEvent.click(btn)
    expect(onChoose).toHaveBeenCalledWith('lib/features')
    await userEvent.click(screen.getByRole('button', { name: /packages\/Đồ án/ }))
    expect(onChoose).toHaveBeenLastCalledWith('packages/Đồ án')
  })

  it('can index everything or cancel', async () => {
    const { onChoose, onCancel } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Lập chỉ mục toàn bộ' }))
    expect(onChoose).toHaveBeenCalledWith(null)
    await userEvent.click(screen.getByRole('button', { name: 'Hủy' }))
    expect(onCancel).toHaveBeenCalled()
  })

  it('W1.4: hiện dự báo tài nguyên Preflight, phân bổ ngôn ngữ và nút gợi ý thư mục con', async () => {
    const onChoose = vi.fn()
    const scanWithPreflight: ScanInfo = {
      ...scan,
      unreadable_count: 2,
      preflight: {
        total_files: 12345,
        total_loc: 420000,
        total_bytes: 14_000_000,
        estimated_seconds: 95,
        estimated_ram_mb: 1536,
        language_breakdown: {
          typescript: { files: 4000, loc: 250000, bytes: 9_000_000 },
          python: { files: 1200, loc: 170000, bytes: 5_000_000 }
        },
        suggested_subdirs: [
          { path: 'apps/web', files: 1800, loc: 110000, estimated_seconds: 22 },
          { path: 'services/api', files: 900, loc: 60000, estimated_seconds: 12 }
        ]
      }
    }
    render(<LargeProjectScreen project={project()} scan={scanWithPreflight} onChoose={onChoose} onCancel={() => {}} />)

    const card = screen.getByRole('region', { name: 'Dự báo lập chỉ mục' })
    expect(card).toHaveTextContent('~1 phút 35 giây')
    expect(card).toHaveTextContent('~1.5 GB')
    expect(card).toHaveTextContent('420.000')
    expect(card).toHaveTextContent('typescript')
    expect(card).toHaveTextContent('python')
    expect(screen.getByRole('status')).toHaveTextContent('2 mục không đọc được khi quét')

    const subdirBtn = screen.getByRole('button', { name: /apps\/web/ })
    expect(subdirBtn).toHaveTextContent('1.800 tệp · 110.000 LOC · ~22 giây')
    await userEvent.click(subdirBtn)
    expect(onChoose).toHaveBeenCalledWith('apps/web')
  })
})
