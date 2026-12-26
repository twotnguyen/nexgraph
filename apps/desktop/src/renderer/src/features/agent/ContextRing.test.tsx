// @vitest-environment jsdom

import type {
  AgentSessionUsageDetails,
  CompactionPreviewResult,
  ContextBudgetBreakdown,
  RuntimeCapabilitiesReport
} from '@nexgraph/contracts/agent-types'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { must } from '../../test-utils'
import { RuntimeDiagnosticsPanel } from '../settings/RuntimeDiagnosticsPanel'
import { extractDirectiveMentions } from './agentPanelModel'
import { CompactionCard } from './CompactionCard'
import {
  ContextRing,
  contextFraction,
  contextLevel,
  contextTooltip,
  formatCostUsd,
  normalizeContextTotal,
  simulateLocalExclusion
} from './ContextRing'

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

describe('G033 (J07, K10, K03): chi phí phiên, CompactionCard & RuntimeDiagnosticsPanel', () => {
  it('chuẩn hoá tổng ngữ cảnh và hiển thị chi phí "Chưa rõ bảng giá" khi costUsd = null', async () => {
    expect(formatCostUsd(null)).toBe('Chưa rõ bảng giá')
    expect(formatCostUsd(undefined)).toBe('Chưa rõ bảng giá')
    expect(formatCostUsd(0.0025)).toBe('$0.0025')
    expect(normalizeContextTotal({
      tokens: 50,
      window: 4000,
      breakdown: {
        budget: 4000,
        totalTokens: 700,
        measuredTokens: 300,
        estimatedTokens: 400,
        dedupedTokens: 0,
        truncated: false,
        excludedFiles: [],
        layers: []
      }
    })?.tokens).toBe(700)

    const usageDetails: AgentSessionUsageDetails = {
      sessionId: 'ses_1',
      total: { inputTokens: 140, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 0, costUsd: null },
      turns: [{ turnId: 'U1', inputTokens: 100, outputTokens: 20, cacheReadTokens: 20, cacheWriteTokens: 0, costUsd: null }],
      seenEventIds: ['evt_u1'],
      mostExpensiveTurnId: 'U1',
      loopWarnings: [{ toolName: 'grep', normalizedInput: '{"q":"x"}', count: 3, noProgress: true }],
      reductionSuggestions: ['Thu hẹp phạm vi tìm kiếm.']
    }
    const onAskUsageReview = vi.fn()
    render(
      <ContextRing
        context={{ tokens: 170, window: 4000 }}
        usageDetails={usageDetails}
        onAskUsageReview={onAskUsageReview}
      />
    )
    await userEvent.click(screen.getByRole('button', { name: 'Phân rã ngân sách ngữ cảnh' }))
    expect(screen.getByText('Chi phí: Chưa rõ bảng giá')).toBeInTheDocument()
    expect(screen.getByText('Lượt tốn nhất: U1')).toBeInTheDocument()
    expect(screen.getByText('Cảnh báo lặp thao tác')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /@session\.usage/ }))
    expect(onAskUsageReview).toHaveBeenCalledTimes(1)
  })

  it('CompactionCard hiển thị nguồn bị thu hồi đã loại và giữ lịch sử gốc khi lỗi', async () => {
    const preview: CompactionPreviewResult = {
      sessionId: 'ses_c',
      status: 'completed',
      goalSummary: 'Kiểm tra luồng auth',
      remainingTasks: ['Thêm unit test'],
      retainedMessageCount: 2,
      droppedMessageCount: 4,
      sharedAnchors: ['src/auth.ts:1-10'],
      revokedSourcesExcluded: ['secret.env'],
      recheckAnchors: ['src/auth.ts:1-10'],
      copyBasedSafe: true
    }
    const onConfirmCompact = vi.fn()
    const { rerender } = render(
      <CompactionCard
        preview={preview}
        thresholds={{ reserveTokens: 4000, backgroundTokens: 8000 }}
        onConfirmCompact={onConfirmCompact}
      />
    )
    expect(screen.getByText('Đã nén trên bản sao')).toBeInTheDocument()
    expect(screen.getByText('secret.env')).toBeInTheDocument()
    expect(screen.getByText('Tin giữ lại: 2')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Áp dụng bản nén' }))
    expect(onConfirmCompact).toHaveBeenCalledTimes(1)

    rerender(
      <CompactionCard
        preview={{ ...preview, status: 'failed', error: 'Tóm tắt lỗi' }}
        onConfirmCompact={onConfirmCompact}
      />
    )
    expect(screen.getByRole('alert')).toHaveTextContent('Tóm tắt lỗi')
    expect(screen.getByText(/giữ nguyên lịch sử gốc/)).toBeInTheDocument()
  })

  it('RuntimeDiagnosticsPanel hiển thị phiên bản, trạng thái năng lực và thay đổi giữa 2 lần kiểm', async () => {
    const report: RuntimeCapabilitiesReport = {
      runtime: 'nex',
      runtime_version: '2.6.7',
      db_backup_path: '/tmp/backups/pre-2.6.7-opencode.db',
      thread_model_isolation: true,
      provider: 'openai',
      model: 'gpt-5',
      capabilities: [
        { feature: 'usage', status: 'supported', source: 'observed', detail: 'OK' },
        { feature: 'pricing', status: 'unmeasured', source: 'manifest', detail: 'Thiếu bảng giá' },
        { feature: 'subagent', status: 'unsupported', source: 'manifest', detail: 'Tắt' }
      ],
      tool_access: { read_only: true, allowed_tools: ['nexgraph_*'], network_allowed: false },
      checked_at: 1_700_000_000_000,
      changes_since_last: ['pricing: supported -> unmeasured']
    }
    const onRefresh = vi.fn()
    render(<RuntimeDiagnosticsPanel report={report} onRefresh={onRefresh} />)
    expect(screen.getByText(/OpenCode 2\.6\.7/)).toBeInTheDocument()
    expect(screen.getByText('Chưa đo')).toBeInTheDocument()
    expect(screen.getByText('Không hỗ trợ')).toBeInTheDocument()
    expect(screen.getByText('pricing: supported -> unmeasured')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Kiểm tra lại' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
    const toolChip = screen.getByText('nexgraph_*')
    expect(toolChip).toHaveStyle({ whiteSpace: 'nowrap' })
  })

  it('gọi onRequestUsageDetails khi mở ContextRing dù đã có breakdown, hiện tab Chi phí & báo lỗi nếu tải lỗi', async () => {
    const onRequestUsageDetails = vi.fn()
    const breakdown: ContextBudgetBreakdown = {
      budget: 4000,
      totalTokens: 300,
      measuredTokens: 300,
      estimatedTokens: 0,
      dedupedTokens: 0,
      truncated: false,
      excludedFiles: [],
      layers: [
        { layer: 'instructions', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'measured', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'history', tokens: 300, measuredTokens: 300, estimatedTokens: 0, measurement: 'measured', itemCount: 1, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'selection', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'symbols', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'neighbors', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'docs', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'changes', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'tool_outputs', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'measured', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] }
      ]
    }
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 40,
      bottom: 60,
      left: 50,
      right: 120,
      width: 70,
      height: 20,
      x: 50,
      y: 40,
      toJSON: () => ({})
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      render(
        <ContextRing
          context={{ tokens: 300, window: 4000, breakdown }}
          onRequestUsageDetails={onRequestUsageDetails}
          usageError="Không tải được chi phí phiên"
        />
      )
      await userEvent.click(screen.getByRole('button', { name: 'Phân rã ngân sách ngữ cảnh' }))
      expect(onRequestUsageDetails).toHaveBeenCalledTimes(1)
      const popover = screen.getByRole('region', { name: 'Ngân sách ngữ cảnh' })
      expect(popover).toHaveAttribute('data-placement', 'bottom')
      const costTab = screen.getByRole('tab', { name: 'Chi phí' })
      await userEvent.click(costTab)
      expect(screen.getByRole('alert')).toHaveTextContent('Không tải được chi phí phiên')
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
      rectSpy.mockRestore()
    }
  })

  it('extractDirectiveMentions tách đúng 7 directive gõ trực tiếp mà không đụng khối code hay email', () => {
    const res = extractDirectiveMentions(
      '@runtime.capabilities @session.usage @context.compaction @diagram.plan @tools.policy @study.trail @diagram.validate xem user@runtime.capabilities và `@tools.policy`'
    )
    expect(res.cleanedText).toBe('xem user@runtime.capabilities và `@tools.policy`')
    expect(res.addedItems.map((i) => i.kind)).toEqual([
      'runtime_capabilities',
      'session_usage',
      'context_compaction',
      'diagram_plan',
      'tools_policy',
      'study_trail',
      'diagram_validate'
    ])
  })

  it('B05B-01 & B05B-03: bù token thực tế vào tab Nguồn khi breakdown=0 và dọn session-total, in/out ở tab Chi phí', async () => {
    const zeroBreakdown: ContextBudgetBreakdown = {
      budget: 200_000,
      totalTokens: 0,
      measuredTokens: 0,
      estimatedTokens: 0,
      dedupedTokens: 0,
      truncated: false,
      excludedFiles: [],
      hiddenInstructionsRedacted: true,
      layers: [
        { layer: 'instructions', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'measured', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, hiddenInstructionRedacted: true, sources: [] },
        { layer: 'history', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'selection', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'symbols', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'neighbors', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'docs', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'changes', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'tool_outputs', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] }
      ]
    }
    const usageDetails: AgentSessionUsageDetails = {
      sessionId: 'ses_live',
      total: { inputTokens: 27_040, outputTokens: 563, cacheReadTokens: 63_488, cacheWriteTokens: 0, costUsd: 0 },
      turns: [{ turnId: 'session-total', inputTokens: 27_040, outputTokens: 563, cacheReadTokens: 63_488, cacheWriteTokens: 0, costUsd: 0 }],
      seenEventIds: [],
      mostExpensiveTurnId: 'session-total'
    }

    render(
      <ContextRing
        context={{ tokens: 27_040, window: 200_000, breakdown: zeroBreakdown }}
        usageDetails={usageDetails}
        sessionTokenHints={{ totalInputTokens: 27_040, historyEstTokens: 900, toolOutputEstTokens: 4_200, messageCount: 2, toolCount: 8 }}
      />
    )

    await userEvent.click(screen.getByRole('button', { name: 'Phân rã ngân sách ngữ cảnh' }))
    expect(screen.getByText('Thực đo: 27.040')).toBeInTheDocument()
    expect(screen.getByText('900 thực đo')).toBeInTheDocument()
    expect(screen.getByText('4.200 thực đo')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('tab', { name: 'Chi phí' }))
    expect(screen.getByText('Tổng phiên')).toBeInTheDocument()
    expect(screen.getByText('27.040 vào · 563 ra')).toBeInTheDocument()
    expect(screen.queryByText(/session-total/)).toBeNull()
  })
})
