// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createRef } from 'react'
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../test-utils'
import { AgentMessageList } from '../../features/agent/AgentMessageList'
import { Spinner } from './Spinner'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Spinner', () => {
  it('mặc định ẩn với trình đọc màn hình, dùng kích thước sm (15px) và đủ 2 vòng SVG', () => {
    const { container } = render(<Spinner />)
    const svg = container.querySelector('svg[data-nx-spinner="true"]')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('aria-hidden')).toBe('true')
    expect(svg?.getAttribute('role')).toBeNull()
    expect(svg?.getAttribute('width')).toBe('15')
    expect(svg?.getAttribute('height')).toBe('15')
    expect(svg?.querySelector('.nx-spinner-track')).not.toBeNull()
    expect(svg?.querySelector('.nx-spinner-arc')).not.toBeNull()
  })

  it('gắn role="status" và aria-label khi có nhãn, đồng thời kẹp kích thước số tối thiểu 8px', () => {
    render(<Spinner size={4} label="Đang tải đồ thị" className="custom-spin" />)
    const status = screen.getByRole('status', { name: 'Đang tải đồ thị' })
    expect(status.getAttribute('aria-hidden')).toBeNull()
    expect(status.getAttribute('width')).toBe('8')
    expect(status.getAttribute('height')).toBe('8')
    expect(status.classList.contains('nx-spinner')).toBe(true)
    expect(status.classList.contains('custom-spin')).toBe(true)
  })
})

describe('Hợp đồng hoạt cảnh spinner & giảm chuyển động', () => {
  it('AgentMessageList giữ nguyên animationDelay khi draft cập nhật liên tục trong cùng lượt đang chạy', () => {
    installNexgraph()
    let fakeNow = 10_050
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)

    const baseProps = {
      projectId: 'p1',
      projectName: 'demo',
      sessionId: 's1',
      cfg: { baseUrl: 'https://api.example.com', model: 'm1', hasKey: true },
      dormant: false,
      configured: true,
      modeLocked: false,
      msgs: [],
      busy: true,
      draft: 'Đang trả lời...',
      tool: null,
      openTools: null,
      listRef: createRef<HTMLDivElement>(),
      onScrollFollow: vi.fn(),
      onPickStarter: vi.fn(),
      onOpenConnect: vi.fn(),
      onOpenCode: vi.fn(),
      onHighlight: vi.fn(),
      onToggleTools: vi.fn()
    }

    const { container, rerender } = render(<AgentMessageList {...baseProps} />)
    const spinner = container.querySelector<HTMLElement>('.agent-spinner')
    const shimmer = container.querySelector<HTMLElement>('.agent-shimmer')
    expect(spinner).not.toBeNull()
    expect(shimmer).not.toBeNull()
    const initialSpinDelay = spinner?.style.animationDelay
    const initialShimmerDelay = shimmer?.style.animationDelay

    fakeNow += 180
    rerender(<AgentMessageList {...baseProps} draft="Đang trả lời... thêm token mới" />)
    expect(spinner?.style.animationDelay).toBe(initialSpinDelay)
    expect(shimmer?.style.animationDelay).toBe(initialShimmerDelay)
  })

  it('styles.css định nghĩa @keyframes nx-spin/workspace-spin và giữ spinner xoay liên tục dưới prefers-reduced-motion: reduce', () => {
    const css = readFileSync(resolve(__dirname, '../../styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).toMatch(/@keyframes\s+nx-spin\s*\{/)
    expect(css).toMatch(/@keyframes\s+workspace-spin\s*\{/)

    const reducedIdx = css.indexOf('@media (prefers-reduced-motion: reduce)')
    expect(reducedIdx).toBeGreaterThan(-1)
    const reducedSection = css.slice(reducedIdx)
    expect(reducedSection).toMatch(/\.nx-spinner[\s\S]*?animation-name:\s*nx-spin\s*!important/)
    expect(reducedSection).toMatch(/\.canvas-spinner[\s\S]*?animation-iteration-count:\s*infinite\s*!important/)
  })
})
