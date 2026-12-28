// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { CrossLinkEntity, ViewEvidenceItem, ViewSummaryData } from '@nexgraph/contracts/view-shell'
import { runCommand } from '../lib/commands'
import { ESCAPE_PRIORITY, pushEscapeLayer } from '../lib/escapeStack'
import {
  ConfidenceBadge,
  CrossLinkMenu,
  EmptyStateGuide,
  EvidenceDrawer,
  SummaryStrip,
  ViewActionBar,
  ViewShell
} from './ViewShell'

const sampleSummary: ViewSummaryData = {
  title: 'Danh mục API',
  description: 'Tìm thấy 12 endpoint HTTP và 4 lời gọi từ client.',
  confidence: 'EXTRACTED',
  metrics: [
    { id: 'routes', label: 'Endpoint', value: 12, tone: 'blue' },
    { id: 'matched', label: 'Đã nối client', value: 4, tone: 'green' },
    { id: 'orphan', label: 'Endpoint mồ côi', value: 8, tone: 'amber' }
  ]
}

const sampleEvidence: ViewEvidenceItem[] = [
  {
    id: 'ev-1',
    file: 'apps/api/src/users/users.controller.ts',
    line: 42,
    endLine: 55,
    label: 'GET /users',
    snippet: '@Get()',
    confidence: 'EXTRACTED'
  },
  {
    id: 'ev-2',
    file: 'apps\\web\\src\\client\\usersApi.ts',
    line: 18,
    label: 'fetchUsers',
    confidence: 'INFERRED'
  }
]

describe('ViewShell & 6 subcomponents', () => {
  it('ConfidenceBadge renders all 4 confidence variants with accessible metadata', () => {
    const { rerender } = render(<ConfidenceBadge confidence="EXTRACTED" reason="AST route decorator" />)
    let badge = document.querySelector('[data-confidence="EXTRACTED"]') as HTMLElement
    expect(badge).toBeInTheDocument()
    expect(badge).toHaveClass('confidence-badge', 'is-extracted')
    expect(badge.getAttribute('title')).toContain('AST route decorator')
    expect(badge.getAttribute('aria-label')).toContain('Chắc chắn')

    rerender(<ConfidenceBadge confidence="INFERRED" />)
    badge = document.querySelector('[data-confidence="INFERRED"]') as HTMLElement
    expect(badge).toHaveClass('confidence-badge', 'is-inferred')
    expect(badge).toHaveTextContent('Suy luận')

    rerender(<ConfidenceBadge confidence="AMBIGUOUS" />)
    badge = document.querySelector('[data-confidence="AMBIGUOUS"]') as HTMLElement
    expect(badge).toHaveClass('confidence-badge', 'is-ambiguous')
    expect(badge).toHaveTextContent('Chưa chắc')

    rerender(<ConfidenceBadge confidence="AI" />)
    badge = document.querySelector('[data-confidence="AI"]') as HTMLElement
    expect(badge).toHaveClass('confidence-badge', 'is-ai')
    expect(badge).toHaveTextContent('AI')
  })

  it('SummaryStrip renders title, confidence, metrics, description, and optional AI slot', () => {
    render(
      <SummaryStrip
        title={sampleSummary.title}
        description={sampleSummary.description}
        metrics={sampleSummary.metrics}
        confidence="INFERRED"
        aiSlot={<div data-testid="ai-narrative">AI narrative slot</div>}
      />
    )

    expect(screen.getByRole('heading', { name: 'Danh mục API' })).toBeInTheDocument()
    expect(screen.getByText(sampleSummary.description)).toBeInTheDocument()
    expect(document.querySelector('[data-confidence="INFERRED"]')).toBeInTheDocument()
    const list = screen.getByRole('list')
    expect(within(list).getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByTestId('ai-narrative')).toBeInTheDocument()
  })

  it('EvidenceDrawer toggles open/close, preserves path text with <wbr>, and invokes onOpenCode', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    render(<EvidenceDrawer items={sampleEvidence} onOpenCode={onOpenCode} />)

    const toggle = screen.getByRole('button', { expanded: false })
    expect(toggle).toHaveTextContent('2')

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')

    const firstRowBtn = screen.getByRole('button', { name: /apps\/api\/src\/users\/users\.controller\.ts:42/ })
    expect(firstRowBtn.querySelectorAll('wbr').length).toBeGreaterThan(0)
    await user.click(firstRowBtn)
    expect(onOpenCode).toHaveBeenCalledWith('apps/api/src/users/users.controller.ts', 42, 55)

    const secondRowBtn = screen.getByRole('button', { name: /apps\\web\\src\\client\\usersApi\.ts:18/ })
    expect(secondRowBtn.querySelectorAll('wbr').length).toBeGreaterThan(0)
    await user.click(secondRowBtn)
    expect(onOpenCode).toHaveBeenCalledWith('apps\\web\\src\\client\\usersApi.ts', 18, undefined)
  })

  it('EvidenceDrawer supports controlled open state and maxItems truncation', async () => {
    const user = userEvent.setup()
    const onToggle = vi.fn()
    render(
      <EvidenceDrawer
        items={sampleEvidence}
        open={true}
        onToggle={onToggle}
        maxItems={1}
      />
    )

    expect(screen.getByText(/GET \/users/)).toBeInTheDocument()
    expect(screen.queryByText(/fetchUsers/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { expanded: true }))
    expect(onToggle).toHaveBeenCalledWith(false)
  })

  it('CrossLinkMenu renders via document.body portal, invokes onCrossLink, and closes on Escape / outside click', async () => {
    const user = userEvent.setup()
    const onCrossLink = vi.fn()
    const entity: CrossLinkEntity = { id: 'route:GET:/users', label: 'GET /users' }

    const { container } = render(
      <div>
        <div data-testid="outside-area">Outside</div>
        <CrossLinkMenu entity={entity} onCrossLink={onCrossLink} />
      </div>
    )

    const trigger = screen.getByRole('button', { name: /Xem trong/ })
    await user.click(trigger)

    const menu = screen.getByRole('menu')
    expect(container.contains(menu)).toBe(false)
    expect(document.body.contains(menu)).toBe(true)

    const menuItems = within(menu).getAllByRole('menuitem')
    expect(menuItems).toHaveLength(6)
    expect(document.activeElement).toBe(menuItems[0])

    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(menuItems[1])

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(trigger)

    await user.click(trigger)
    await user.click(screen.getByRole('menuitem', { name: 'DB' }))
    expect(onCrossLink).toHaveBeenCalledWith('database', entity)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    await user.click(trigger)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    await user.click(screen.getByTestId('outside-area'))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('ViewActionBar handles export portal menu, Ask Nex, Ask Draw, Pin Report, and CrossLink', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn()
    const onAskNex = vi.fn()
    const onAskDraw = vi.fn()
    const onPinReport = vi.fn()
    const onCrossLink = vi.fn()

    render(
      <ViewActionBar
        viewId="api"
        title="Danh mục API"
        summary="12 endpoints"
        filters={{ method: 'GET' }}
        entityIds={['route:1']}
        exportFormats={['openapi', 'markdown', 'csv']}
        onExport={onExport}
        onAskNex={onAskNex}
        onAskDraw={onAskDraw}
        onPinReport={onPinReport}
        onCrossLink={onCrossLink}
        pinned={true}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    const exportMenu = screen.getByRole('menu')
    expect(document.body.contains(exportMenu)).toBe(true)
    await user.click(within(exportMenu).getByRole('menuitem', { name: /OpenAPI/ }))
    expect(onExport).toHaveBeenCalledWith('openapi')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Hỏi Nex/ }))
    expect(onAskNex).toHaveBeenCalledWith({
      viewId: 'api',
      title: 'Danh mục API',
      summary: '12 endpoints',
      filters: { method: 'GET' },
      entityIds: ['route:1']
    })

    await user.click(screen.getByRole('button', { name: /Nhờ Nex vẽ/ }))
    expect(onAskDraw).toHaveBeenCalledWith({
      viewId: 'api',
      title: 'Danh mục API',
      summary: '12 endpoints',
      filters: { method: 'GET' },
      entityIds: ['route:1']
    })

    const pinBtn = screen.getByRole('button', { pressed: true })
    await user.click(pinBtn)
    expect(onPinReport).toHaveBeenCalledTimes(1)
  })

  it('EmptyStateGuide explains emptiness, lists supported items, and triggers action callbacks', async () => {
    const user = userEvent.setup()
    const onAction = vi.fn()
    const onSecondary = vi.fn()

    render(
      <EmptyStateGuide
        title="Chưa phát hiện endpoint HTTP"
        reason="Dự án này không dùng framework định tuyến HTTP được nhận diện."
        supportedItems={['NestJS', 'Express', 'FastAPI', 'Spring Boot']}
        actionLabel="Mở Graph"
        onAction={onAction}
        secondaryActionLabel="Hỏi Nex"
        onSecondaryAction={onSecondary}
      />
    )

    expect(screen.getByRole('heading', { name: 'Chưa phát hiện endpoint HTTP' })).toBeInTheDocument()
    expect(screen.getByText(/framework định tuyến HTTP/)).toBeInTheDocument()
    expect(screen.getByText('NestJS')).toBeInTheDocument()
    expect(screen.getByText('FastAPI')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Mở Graph' }))
    expect(onAction).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'Hỏi Nex' }))
    expect(onSecondary).toHaveBeenCalledTimes(1)
  })

  it('ViewShell composes 3 layers when populated and swaps to EmptyStateGuide when empty', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()

    const { rerender } = render(
      <ViewShell
        viewId="api"
        summary={sampleSummary}
        exportFormats={['markdown']}
        onExport={vi.fn()}
        evidence={sampleEvidence}
        onOpenCode={onOpenCode}
        toolbar={<div data-testid="filter-toolbar">Filter controls</div>}
      >
        <div data-testid="main-content">Route catalog table</div>
      </ViewShell>
    )

    expect(screen.getByTestId('filter-toolbar')).toBeInTheDocument()
    expect(screen.getByTestId('main-content')).toBeInTheDocument()
    const evidenceToggle = screen.getByRole('button', { name: /Bằng chứng mã nguồn/, expanded: false })
    await user.click(evidenceToggle)
    await user.click(screen.getByRole('button', { name: /users\.controller\.ts:42/ }))
    expect(onOpenCode).toHaveBeenCalledWith('apps/api/src/users/users.controller.ts', 42, 55)

    rerender(
      <ViewShell
        viewId="api"
        summary={sampleSummary}
        evidence={sampleEvidence}
        empty={true}
        emptyGuide={{
          title: 'Không có route',
          reason: 'Thử lập chỉ mục lại hoặc kiểm tra mã nguồn.',
          supportedItems: ['Express', 'FastAPI']
        }}
      >
        <div data-testid="main-content">Route catalog table</div>
      </ViewShell>
    )

    expect(screen.queryByTestId('main-content')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Không có route' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /Bằng chứng mã nguồn/ })).not.toBeInTheDocument()
  })

  it('wires view.pin_to_report command and dismisses export menu via escapeStack LIFO', async () => {
    const user = userEvent.setup()
    const onPinReport = vi.fn()
    const onLowerEscape = vi.fn()
    const popLower = pushEscapeLayer(ESCAPE_PRIORITY.INSPECTOR, onLowerEscape)
    try {
      render(
        <ViewShell
          viewId="api"
          summary={sampleSummary}
          exportFormats={['markdown', 'csv']}
          onExport={vi.fn()}
          onPinReport={onPinReport}
        >
          <div>Body</div>
        </ViewShell>
      )

      act(() => {
        expect(runCommand('view.pin_to_report')).toBe(true)
      })
      expect(onPinReport).toHaveBeenCalledTimes(1)

      const exportBtn = screen.getByRole('button', { name: /Xuất/ })
      await user.click(exportBtn)
      expect(screen.getByRole('menu')).toBeInTheDocument()

      fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(onLowerEscape).not.toHaveBeenCalled()

      fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
      expect(onLowerEscape).toHaveBeenCalledTimes(1)
    } finally {
      popLower()
    }
  })
})
