// @vitest-environment jsdom
import type { PatternCompareData } from '@nexgraph/contracts/m2-views'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  PatternCompareView,
  buildPatternCompareMarkdown,
  buildPatternCompareMermaid
} from './PatternCompareView'

function sampleCompare(): PatternCompareData {
  return {
    pattern_id: 'clean_architecture',
    pattern_name: 'Clean / Hexagonal Architecture',
    confidence: 'high',
    score: 0.86,
    summary: 'Dự án theo Clean Architecture nhưng có 1 phụ thuộc ngược từ Domain sang Infrastructure.',
    canonical_layers: [
      {
        id: 'presentation',
        role: 'presentation',
        label: 'Trình bày & API',
        description: 'Nhận request HTTP/UI, gọi xuống Application.',
        allowed_targets: ['application'],
        order: 1
      },
      {
        id: 'application',
        role: 'application',
        label: 'Ứng dụng & Dịch vụ',
        description: 'Điều phối UseCase và Domain.',
        allowed_targets: ['domain'],
        order: 2
      },
      {
        id: 'domain',
        role: 'domain',
        label: 'Nghiệp vụ (Domain)',
        description: 'Lõi thực thể, không phụ thuộc tầng ngoài.',
        allowed_targets: [],
        order: 3
      }
    ],
    actual_layers: [
      { id: 'presentation', role: 'presentation', label: 'Trình bày & API', files: 6, symbols: 24 },
      { id: 'application', role: 'application', label: 'Ứng dụng & Dịch vụ', files: 8, symbols: 32 },
      { id: 'domain', role: 'domain', label: 'Nghiệp vụ (Domain)', files: 5, symbols: 18 }
    ],
    actual_flows: [
      { from_layer: 'presentation', to_layer: 'application', edge_count: 12, is_violation: false },
      { from_layer: 'domain', to_layer: 'infrastructure', edge_count: 2, is_violation: true }
    ],
    violations: [
      {
        id: 'v1',
        from_layer: 'domain',
        from_label: 'Nghiệp vụ (Domain)',
        to_layer: 'infrastructure',
        to_label: 'Hạ tầng',
        source_file: 'src/domain/order.entity.ts',
        source_line: 19,
        target_file: 'src/infra/mailer.ts',
        target_line: 5,
        edge_type: 'IMPORTS',
        severity: 'high',
        reason: 'Domain không được import trực tiếp từ Infrastructure.'
      }
    ]
  }
}

describe('PatternCompareView', () => {
  it('hiển thị EmptyStateGuide khi chưa có dữ liệu tầng kiến trúc', () => {
    const empty: PatternCompareData = {
      pattern_id: 'modular_flat',
      pattern_name: 'Modular Flat',
      confidence: 'low',
      score: 0.2,
      summary: '',
      canonical_layers: [],
      actual_layers: [],
      actual_flows: [],
      violations: []
    }
    render(<PatternCompareView projectId="p1" data={empty} onOpenCode={vi.fn()} />)
    expect(screen.getByRole('heading', { name: 'Chưa nhận diện được cấu trúc tầng để đối chiếu' })).toBeInTheDocument()
    expect(screen.getByText('Clean / Hexagonal')).toBeInTheDocument()
  })

  it('hiển thị song song Mô hình chuẩn vs Thực tế dự án, lọc vi phạm và bấm file:line mở code', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onLayerSelect = vi.fn()
    render(
      <PatternCompareView
        projectId="p1"
        data={sampleCompare()}
        onOpenCode={onOpenCode}
        onLayerSelect={onLayerSelect}
      />
    )

    const canonicalCol = screen.getByRole('region', { name: 'Mô hình chuẩn' })
    expect(within(canonicalCol).getByText('Trình bày & API')).toBeInTheDocument()
    expect(within(canonicalCol).getByText('Nghiệp vụ (Domain)')).toBeInTheDocument()

    const actualCol = screen.getByRole('region', { name: 'Thực tế dự án' })
    expect(within(actualCol).getByText('1 vi phạm')).toBeInTheDocument()
    expect(within(actualCol).getByText('Vi phạm')).toBeInTheDocument()
    expect(within(actualCol).getByText('Hợp lệ')).toBeInTheDocument()

    // Click violation evidence opens Monaco at file:line
    await user.click(within(actualCol).getByRole('button', { name: /src\/domain\/order\.entity\.ts:19/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/domain/order.entity.ts', 19)

    // Toggle violations only
    await user.click(screen.getByRole('button', { name: /Chỉ xem vi phạm/ }))
    expect(within(actualCol).queryByText('Hợp lệ')).not.toBeInTheDocument()
    expect(within(actualCol).getByText('Vi phạm')).toBeInTheDocument()

    // Select a canonical layer calls onLayerSelect
    await user.click(within(canonicalCol).getByRole('button', { name: /^Nghiệp vụ \(Domain\)/ }))
    expect(onLayerSelect).toHaveBeenCalledWith('domain')
  })

  it('hỗ trợ xuất Markdown/Mermaid, Hỏi Nex và Ghim vào Báo cáo', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn()
    const onAskNex = vi.fn()
    const onPinReport = vi.fn()
    const compare = sampleCompare()

    render(
      <PatternCompareView
        projectId="p1"
        data={compare}
        onOpenCode={vi.fn()}
        onExport={onExport}
        onAskNex={onAskNex}
        onPinReport={onPinReport}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    await user.click(screen.getByRole('menuitem', { name: /Markdown/ }))
    expect(onExport).toHaveBeenCalledWith('markdown', compare)

    await user.click(screen.getByRole('button', { name: /Hỏi Nex/ }))
    expect(onAskNex).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'pattern-compare' }))

    await user.click(screen.getByRole('button', { name: /Ghim vào Báo cáo/ }))
    expect(onPinReport).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'pattern-compare', kind: 'diagram' }))

    expect(buildPatternCompareMarkdown(compare)).toContain('src/domain/order.entity.ts:19')
    // 2 cạnh trong subgraph Canonical + 1 cạnh hợp lệ ở Actual → cạnh vi phạm nằm ở chỉ số 3
    expect(buildPatternCompareMermaid(compare)).toContain('linkStyle 3 stroke:#ac2636,stroke-width:2px')
  })
})
