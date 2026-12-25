// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { must } from '../../test-utils'
import { describe, expect, it, vi } from 'vitest'
import type { ContextBudgetBreakdown } from '@nexgraph/contracts/agent-types'
import { ContextRing, contextFraction, contextLevel, contextTooltip, simulateLocalExclusion } from './ContextRing'

describe('tỉ lệ ngữ cảnh', () => {
  it('bằng token / cửa sổ, có thể vượt 100% nếu backend báo quá', () => {
    expect(contextFraction({ tokens: 50, window: 200 })).toBe(0.25)
    expect(contextFraction({ tokens: 0, window: 200 })).toBe(0)
    expect(contextFraction({ tokens: 250, window: 200 })).toBe(1.25)
  })

  it('thiếu hoặc vô nghĩa thì không có tỉ lệ (không bịa số)', () => {
    expect(contextFraction(null)).toBeNull()
    expect(contextFraction(undefined)).toBeNull()
    expect(contextFraction({ tokens: 10, window: 0 })).toBeNull()
    expect(contextFraction({ tokens: 10, window: -5 })).toBeNull()
    expect(contextFraction({ tokens: -1, window: 100 })).toBeNull()
    expect(contextFraction({ tokens: Number.NaN, window: 100 })).toBeNull()
    expect(contextFraction({ tokens: 10, window: Number.POSITIVE_INFINITY })).toBeNull()
  })
})

describe('ngưỡng màu', () => {
  it('thường dưới 75%, vàng từ 75%, đỏ từ 90%', () => {
    expect(contextLevel(0)).toBe('normal')
    expect(contextLevel(0.7499)).toBe('normal')
    expect(contextLevel(0.75)).toBe('warning')
    expect(contextLevel(0.8999)).toBe('warning')
    expect(contextLevel(0.9)).toBe('danger')
    expect(contextLevel(1.4)).toBe('danger')
  })
})

describe('tooltip và vòng', () => {
  it('tooltip dạng "x / y token (z%)" với số có dấu phân cách', () => {
    expect(contextTooltip({ tokens: 53_000, window: 1_048_576 })).toBe('53.000 / 1.048.576 token (5%)')
    expect(contextTooltip({ tokens: 150_000, window: 200_000 })).toBe('150.000 / 200.000 token (75%)')
  })

  it('không vẽ gì khi chưa có số tin cậy', () => {
    const { container, rerender } = render(<ContextRing context={null} />)
    expect(container).toBeEmptyDOMElement()
    rerender(<ContextRing context={undefined} />)
    expect(container).toBeEmptyDOMElement()
    rerender(<ContextRing context={{ tokens: 5, window: 0 }} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('hiện % đã dùng, mức màu và tooltip đúng số', () => {
    const { rerender } = render(<ContextRing context={{ tokens: 20_000, window: 200_000 }} />)
    const ring = screen.getByRole('img', { name: 'Ngữ cảnh đã dùng: 20.000 / 200.000 token (10%)' })
    expect(ring).toHaveAttribute('title', '20.000 / 200.000 token (10%)')
    expect(ring).toHaveAttribute('data-level', 'normal')
    expect(ring).toHaveTextContent('10%')
    rerender(<ContextRing context={{ tokens: 160_000, window: 200_000 }} />)
    expect(screen.getByRole('img')).toHaveAttribute('data-level', 'warning')
    rerender(<ContextRing context={{ tokens: 190_000, window: 200_000 }} />)
    expect(screen.getByRole('img')).toHaveAttribute('data-level', 'danger')
  })

  it('cung vòng tỉ lệ với số đã dùng và không tràn khi vượt 100%', () => {
    const arc = () => must(document.querySelector('.agent-context-arc'))
    const { rerender } = render(<ContextRing context={{ tokens: 100, window: 200 }} />)
    const circumference = 2 * Math.PI * 6
    expect(Number(arc().getAttribute('stroke-dashoffset'))).toBeCloseTo(circumference / 2, 5)
    rerender(<ContextRing context={{ tokens: 250, window: 200 }} />)
    expect(Number(arc().getAttribute('stroke-dashoffset'))).toBe(0)
    expect(screen.getByRole('img')).toHaveTextContent('125%')
  })
})

describe('G020 J04: bảng phân rã ngân sách và mô phỏng loại trừ nguồn', () => {
  const sampleBreakdown: ContextBudgetBreakdown = {
    budget: 4000,
    totalTokens: 700,
    measuredTokens: 300,
    estimatedTokens: 400,
    dedupedTokens: 80,
    dedupedCount: 1,
    truncated: false,
    excludedFiles: [],
    hiddenInstructionsRedacted: true,
    simulation: true,
    layers: [
      { layer: 'instructions', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'measured', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, hiddenInstructionRedacted: true, sources: [] },
      { layer: 'history', tokens: 300, measuredTokens: 300, estimatedTokens: 0, measurement: 'measured', itemCount: 1, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [{ id: 'runtime:history', label: 'Lịch sử', tokens: 300, measurement: 'measured' }] },
      { layer: 'selection', tokens: 250, measuredTokens: 0, estimatedTokens: 250, measurement: 'estimated', itemCount: 1, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [{ id: 'file:src/a.ts:1-10', file: 'src/a.ts', label: 'src/a.ts:1-10', tokens: 250, measurement: 'estimated' }] },
      { layer: 'symbols', tokens: 150, measuredTokens: 0, estimatedTokens: 150, measurement: 'estimated', itemCount: 1, dedupedCount: 1, excludedCount: 0, truncatedCount: 0, sources: [{ id: 'node:login', file: 'src/a.ts', label: 'login', tokens: 150, measurement: 'estimated' }] },
      { layer: 'neighbors', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
      { layer: 'docs', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
      { layer: 'changes', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
      { layer: 'tool_outputs', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'measured', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] }
    ]
  }

  it('hiển thị đủ 8 lớp, tách thực đo vs ước tính, ẩn nội dung chỉ dẫn và mô phỏng bỏ nguồn không gửi lượt', async () => {
    const onSimulateExclude = vi.fn()
    render(<ContextRing context={{ tokens: 700, window: 4000, breakdown: sampleBreakdown }} onSimulateExclude={onSimulateExclude} />)

    await userEvent.click(screen.getByRole('button', { name: 'Phân rã ngân sách ngữ cảnh' }))
    expect(screen.getByRole('region', { name: 'Ngân sách ngữ cảnh' })).toBeInTheDocument()
    expect(screen.getByText('Thực đo: 300')).toBeInTheDocument()
    expect(screen.getByText('Ước tính: 400')).toBeInTheDocument()
    expect(screen.getByText('Khử trùng lặp: 80')).toBeInTheDocument()
    expect(screen.getByText('Chỉ dẫn ẩn (không hiển thị)')).toBeInTheDocument()

    const checkbox = screen.getByRole('checkbox', { name: 'Giữ nguồn src/a.ts:1-10' })
    await userEvent.click(checkbox)
    expect(onSimulateExclude).toHaveBeenCalledWith(['file:src/a.ts:1-10'])
    expect(screen.getByText(/Mô phỏng giảm 250 token \(còn 450\)/)).toBeInTheDocument()

    const sim = simulateLocalExclusion(sampleBreakdown, new Set(['file:src/a.ts:1-10']))
    expect(sim).toEqual({ measuredTokens: 300, estimatedTokens: 150, totalTokens: 450, deltaTokens: 250 })
  })
})
