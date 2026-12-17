// @vitest-environment jsdom
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ArchPattern } from '@nexgraph/contracts/graph-types'
import { setLocale, useLocale } from '../../shared/lib/locale'
import { ArchPatternBadge } from './ArchPatternBadge'

afterEach(() => setLocale('vi'))

const SAMPLE: ArchPattern = {
  primary_id: 'clean_architecture',
  primary_name: 'Clean / Hexagonal Architecture',
  confidence: 'high',
  score: 0.92,
  summary: 'Mã nguồn tách lớp hướng phụ thuộc vào lõi Domain.',
  secondary_tags: ['Monorepo', 'Web API'],
  frameworks: ['FastAPI', 'React'],
  layers: [
    { id: 'layer:presentation', label: 'Trình bày & API', role: 'presentation', files: 4, symbols: 18, sample_paths: ['src/api/routes.py'], block_ids: ['dir:src/api'] },
    { id: 'layer:domain', label: 'Nghiệp vụ (Domain)', role: 'domain', files: 3, symbols: 12, sample_paths: ['src/domain/order.py'], block_ids: ['dir:src/domain'] },
    { id: 'layer:infrastructure', label: 'Hạ tầng & Adapter', role: 'infrastructure', files: 2, symbols: 7, sample_paths: ['src/infra/db.py'], block_ids: ['dir:src/infra'] }
  ],
  layer_flows: [
    { from_layer: 'layer:domain', to_layer: 'layer:infrastructure', edge_count: 2, is_violation: true },
    { from_layer: 'layer:infrastructure', to_layer: 'layer:domain', edge_count: 5, is_violation: false }
  ],
  violations_count: 2,
  evidence: [{ label: 'Nghiệp vụ (Domain)', path: 'src/domain/order.py', reason: '3 tệp' }]
}

function Host({ onOpenArch, onAskNex }: { onOpenArch?: (layerId?: string) => void; onAskNex?: (p: string) => void }) {
  useLocale()
  return <ArchPatternBadge pattern={SAMPLE} onOpenArch={onOpenArch} onAskNex={onAskNex} />
}

describe('ArchPatternBadge', () => {
  it('mở popover chi tiết mô hình, bảng tầng, vi phạm và 2 nút nhanh', async () => {
    const onOpenArch = vi.fn()
    const onAskNex = vi.fn()
    render(<Host onOpenArch={onOpenArch} onAskNex={onAskNex} />)

    const chip = screen.getByRole('button', { name: 'Mô hình kiến trúc: Clean / Hexagonal Architecture' })
    expect(chip).toHaveAttribute('data-confidence', 'high')
    await userEvent.click(chip)

    const dialog = screen.getByRole('dialog', { name: 'Mô hình kiến trúc' })
    expect(dialog).toHaveTextContent('Độ tin cậy cao · 92%')
    expect(dialog).toHaveTextContent('2 vi phạm chiều phụ thuộc')
    expect(dialog).toHaveTextContent('FastAPI')
    expect(dialog).toHaveTextContent('Monorepo')
    expect(dialog).toHaveTextContent('Nghiệp vụ (Domain) → Hạ tầng & Adapter')
    expect(dialog).toHaveTextContent('Vi phạm tầng · 2')

    // Bấm vào một tầng trong bảng -> mở tab Kiến trúc với tầng đó.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Nghiệp vụ (Domain)' }))
    expect(onOpenArch).toHaveBeenCalledWith('layer:domain')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    // Mở lại và bấm nút "Mở bản đồ Kiến trúc".
    await userEvent.click(chip)
    await userEvent.click(screen.getByRole('button', { name: 'Mở bản đồ Kiến trúc' }))
    expect(onOpenArch).toHaveBeenLastCalledWith()

    // Mở lại và bấm nút "Hỏi Nex về kiến trúc".
    await userEvent.click(chip)
    await userEvent.click(screen.getByRole('button', { name: 'Hỏi Nex về kiến trúc' }))
    expect(onAskNex).toHaveBeenCalledTimes(1)
    expect(onAskNex.mock.calls[0][0]).toContain('Clean / Hexagonal Architecture')
    expect(onAskNex.mock.calls[0][0]).toContain('2')
  })

  it('đóng popover bằng phím Escape và cập nhật ngôn ngữ tức thì', async () => {
    render(<Host onOpenArch={vi.fn()} onAskNex={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: /Clean \/ Hexagonal Architecture/ }))
    expect(screen.getByRole('dialog', { name: 'Mô hình kiến trúc' })).toBeInTheDocument()

    act(() => setLocale('en'))
    const dialogEn = screen.getByRole('dialog', { name: 'Architecture pattern' })
    expect(dialogEn).toHaveTextContent('High confidence · 92%')
    expect(dialogEn).toHaveTextContent('2 dependency violations')
    expect(within(dialogEn).getByRole('button', { name: 'Open Architecture map' })).toBeInTheDocument()
    expect(within(dialogEn).getByRole('button', { name: 'Ask Nex about architecture' })).toBeInTheDocument()

    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('không render chân thanh hành động trống khi không truyền callback hành động', async () => {
    render(<Host />)
    await userEvent.click(screen.getByRole('button', { name: /Clean \/ Hexagonal Architecture/ }))
    const dialog = screen.getByRole('dialog', { name: 'Mô hình kiến trúc' })
    expect(dialog.querySelector('.arch-pattern-actions')).toBeNull()
  })
})
