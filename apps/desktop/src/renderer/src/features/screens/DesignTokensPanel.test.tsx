// @vitest-environment jsdom
import type { DesignTokensPayload } from '@nexgraph/contracts/m5-extensions'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  DesignTokensPanel,
  parseSafePreviewPx,
  resolveTokenGroup,
  sanitizeSafeCssColor
} from './DesignTokensPanel'
import { ScreensView } from './ScreensView'

beforeAll(() => {
  class RO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', RO)
  vi.stubGlobal(
    'DOMMatrixReadOnly',
    class {
      m22 = 1
    }
  )
})

function sampleTokensPayload(over: Partial<DesignTokensPayload> = {}): DesignTokensPayload {
  return {
    tokens: [
      {
        name: '--brand',
        kind: 'color',
        declarations: [
          {
            file: 'src/styles/tokens.css',
            line: 2,
            scope_selector: ':root',
            raw_value: '#123456',
            resolved_value: '#123456',
            is_alias: false,
            confidence: 'EXTRACTED'
          },
          {
            file: 'src/styles/dark.css',
            line: 5,
            scope_selector: '.dark',
            raw_value: '#abcdef',
            resolved_value: '#abcdef',
            is_alias: false,
            confidence: 'EXTRACTED'
          }
        ],
        usages: [
          { file: 'src/components/PrimaryButton.tsx', line: 18, component: 'PrimaryButton' },
          { file: 'src/pages/CheckoutScreen.tsx', line: 42, component: 'CheckoutScreen' }
        ],
        overridden_in_scopes: [':root', '.dark'],
        safe_preview_value: '#123456'
      },
      {
        name: '--space-md',
        kind: 'spacing',
        declarations: [
          {
            file: 'src/styles/tokens.css',
            line: 10,
            scope_selector: ':root',
            raw_value: '16px',
            resolved_value: '16px',
            is_alias: false,
            confidence: 'EXTRACTED'
          }
        ],
        usages: [{ file: 'src/components/Card.tsx', line: 9, component: 'Card' }],
        overridden_in_scopes: [':root'],
        safe_preview_value: '16px'
      },
      {
        name: '--font-heading',
        kind: 'font_size',
        declarations: [
          {
            file: 'src/styles/tokens.css',
            line: 14,
            scope_selector: ':root',
            raw_value: '1.25rem',
            resolved_value: '1.25rem',
            is_alias: false,
            confidence: 'EXTRACTED'
          }
        ],
        usages: [],
        overridden_in_scopes: [':root'],
        safe_preview_value: '1.25rem'
      },
      {
        name: '--radius-card',
        kind: 'radius',
        declarations: [
          {
            file: 'src/styles/tokens.css',
            line: 18,
            scope_selector: ':root',
            raw_value: '8px',
            resolved_value: '8px',
            is_alias: false,
            confidence: 'INFERRED'
          }
        ],
        usages: [],
        overridden_in_scopes: [':root'],
        safe_preview_value: '8px'
      },
      {
        name: '--elevation-sm',
        kind: 'shadow',
        declarations: [
          {
            file: 'src/styles/tokens.css',
            line: 22,
            scope_selector: ':root',
            raw_value: '0 2px 6px rgba(0, 0, 0, 0.12)',
            resolved_value: '0 2px 6px rgba(0, 0, 0, 0.12)',
            is_alias: false,
            confidence: 'EXTRACTED'
          }
        ],
        usages: [],
        overridden_in_scopes: [':root'],
        safe_preview_value: null
      }
    ],
    cycles_stopped: 0,
    external_imports_blocked: 0,
    truncated: false,
    ...over
  }
}

describe('sanitizeSafeCssColor & parseSafePreviewPx', () => {
  it('chấp nhận hex, rgb/rgba, hsl/hsla hợp lệ và từ chối tuyệt đối chuỗi tiêm CSS', () => {
    expect(sanitizeSafeCssColor('#123456')).toBe('#123456')
    expect(sanitizeSafeCssColor('#ABC')).toBe('#abc')
    expect(sanitizeSafeCssColor('#12345680')).toBe('#12345680')
    expect(sanitizeSafeCssColor('rgb(18, 52, 86)')).toBe('rgb(18, 52, 86)')
    expect(sanitizeSafeCssColor('rgba(18, 52, 86, 0.5)')).toBe('rgba(18, 52, 86, 0.5)')
    expect(sanitizeSafeCssColor('rgb(18 52 86 / 0.5)')).toBe('rgba(18, 52, 86, 0.5)')
    expect(sanitizeSafeCssColor('hsl(210, 50%, 40%)')).toBe('hsl(210, 50%, 40%)')
    expect(sanitizeSafeCssColor('hsla(210deg 50% 40% / 80%)')).toBe('hsla(210, 50%, 40%, 80%)')

    // Tiêm CSS / URL / script / var / out-of-range đều phải bị chặn -> null
    expect(sanitizeSafeCssColor('url(https://evil.test/track.png)')).toBeNull()
    expect(sanitizeSafeCssColor('expression(alert(1))')).toBeNull()
    expect(sanitizeSafeCssColor('#123456; background-image: url(https://evil.test)')).toBeNull()
    expect(sanitizeSafeCssColor('var(--brand)')).toBeNull()
    expect(sanitizeSafeCssColor('calc(10px + 5px)')).toBeNull()
    expect(sanitizeSafeCssColor('rgb(999, 0, 0)')).toBeNull()
    expect(sanitizeSafeCssColor('hsl(120, 150%, 50%)')).toBeNull()
    expect(sanitizeSafeCssColor('<script>alert(1)</script>')).toBeNull()
    expect(sanitizeSafeCssColor(null)).toBeNull()
  })

  it('phân tích độ dài số học an toàn và phân loại đủ 5 nhóm token', () => {
    expect(parseSafePreviewPx('16px')).toBe(16)
    expect(parseSafePreviewPx('1.5rem')).toBe(24)
    expect(parseSafePreviewPx('calc(100% - 10px)')).toBeNull()
    expect(parseSafePreviewPx('16px; color: red')).toBeNull()

    expect(resolveTokenGroup('color')).toBe('color')
    expect(resolveTokenGroup('spacing')).toBe('spacing')
    expect(resolveTokenGroup('font_size')).toBe('typography')
    expect(resolveTokenGroup('radius')).toBe('radius')
    expect(resolveTokenGroup('shadow')).toBe('other')
    expect(resolveTokenGroup('other')).toBe('other')
  })
})

describe('DesignTokensPanel', () => {
  it('hiển thị đủ 5 nhóm token, scope ghi đè sáng/tối và mở mã đúng file:line khi bấm khai báo hoặc component dùng', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    render(<DesignTokensPanel data={sampleTokensPayload()} onOpenCode={onOpenCode} />)

    // Kiểm tra 5 nhóm được render đúng
    expect(screen.getByRole('region', { name: 'Màu sắc (color)' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Khoảng cách (spacing)' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Kiểu chữ (typography)' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Bo góc (radius)' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Khác (other)' })).toBeInTheDocument()

    const brandCard = screen.getByRole('article', { name: '--brand' })
    expect(within(brandCard).getByTestId('token-color-swatch')).toHaveStyle({
      backgroundColor: '#123456'
    })
    expect(within(brandCard).getAllByText(':root').length).toBeGreaterThanOrEqual(1)
    expect(within(brandCard).getAllByText('.dark').length).toBeGreaterThanOrEqual(1)
    expect(within(brandCard).getByText('#abcdef')).toBeInTheDocument()
    expect(within(brandCard).getByText('PrimaryButton')).toBeInTheDocument()
    expect(within(brandCard).getByText('CheckoutScreen')).toBeInTheDocument()

    // Bấm vào từng nguồn khai báo theo scope phải mở đúng dòng khác nhau
    await user.click(within(brandCard).getByRole('button', { name: /src\/styles\/tokens\.css:2/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/styles/tokens.css', 2)

    await user.click(within(brandCard).getByRole('button', { name: /src\/styles\/dark\.css:5/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/styles/dark.css', 5)

    // Bấm vào vị trí sử dụng trong component
    await user.click(within(brandCard).getByRole('button', { name: /src\/components\/PrimaryButton\.tsx:18/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/components/PrimaryButton.tsx', 18)

    // Lọc theo tab nhóm spacing
    await user.click(screen.getByRole('tab', { name: /Khoảng cách \(spacing\)/ }))
    expect(screen.getByRole('article', { name: '--space-md' })).toBeInTheDocument()
    expect(screen.queryByRole('article', { name: '--brand' })).not.toBeInTheDocument()
  })

  it('chặn raw CSS injection vào DOM style, cảnh báo vòng lặp alias và @import ngoài bị chặn', () => {
    const payload = sampleTokensPayload({
      tokens: [
        {
          name: '--evil-bg',
          kind: 'color',
          declarations: [
            {
              file: 'src/styles/evil.css',
              line: 3,
              scope_selector: ':root',
              raw_value: '#123456; background-image: url(https://evil.test/exfil.png)',
              resolved_value: '#123456; background-image: url(https://evil.test/exfil.png)',
              is_alias: false,
              confidence: 'AMBIGUOUS'
            }
          ],
          usages: [],
          overridden_in_scopes: [':root'],
          safe_preview_value: 'url(https://evil.test/exfil.png)'
        },
        {
          name: '--loop-a',
          kind: 'color',
          declarations: [
            {
              file: 'src/styles/cycle.css',
              line: 7,
              scope_selector: ':root',
              raw_value: 'var(--loop-b)',
              resolved_value: null,
              is_alias: true,
              cycle_detected: true,
              cycle_reason: '--loop-a -> --loop-b -> --loop-a',
              confidence: 'AMBIGUOUS'
            }
          ],
          usages: [],
          overridden_in_scopes: [':root'],
          safe_preview_value: null
        }
      ],
      cycles_stopped: 1,
      external_imports_blocked: 2,
      truncated: true
    })

    const { container } = render(<DesignTokensPanel data={payload} onOpenCode={vi.fn()} />)

    // Không có ô swatch hợp lệ nào được gắn CSS độc hại
    expect(screen.queryByTestId('token-color-swatch')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('token-color-swatch-blocked')).toHaveLength(2)

    // Kiểm tra toàn bộ DOM không có style chứa url(...) hay background-image
    const styledEls = [...container.querySelectorAll<HTMLElement>('[style]')]
    for (const el of styledEls) {
      const styleAttr = el.getAttribute('style') ?? ''
      expect(styleAttr.toLowerCase()).not.toContain('url(')
      expect(styleAttr.toLowerCase()).not.toContain('background-image')
      expect(styleAttr.toLowerCase()).not.toContain('expression(')
    }

    // Cảnh báo vòng lặp alias & @import ngoài bị chặn
    expect(screen.getByRole('status', { name: /Cảnh báo vòng lặp alias/ })).toBeInTheDocument()
    expect(screen.getByText(/--loop-a -> --loop-b -> --loop-a/)).toBeInTheDocument()
    expect(screen.getByRole('status', { name: /Cảnh báo chặn @import ngoài/ })).toBeInTheDocument()
    expect(screen.getByText(/2 lệnh @import trỏ ra URL ngoài đã bị chặn/)).toBeInTheDocument()
  })

  it('hiển thị banner role="alert" khi lỗi và cho phép thử lại', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    render(
      <DesignTokensPanel
        data={null}
        error="Không đọc được danh sách Design Tokens"
        onRetry={onRetry}
        onOpenCode={vi.fn()}
      />
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Không đọc được danh sách Design Tokens')
    await user.click(within(alert).getByRole('button', { name: 'Thử lại' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})

describe('ScreensView + tab con Design Tokens', () => {
  it('chuyển sang tab Design Tokens, tải dữ liệu qua loadDesignTokens và hiển thị alert khi lỗi rồi thử lại thành công', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const loadDesignTokens = vi
      .fn<(pid: string) => Promise<DesignTokensPayload>>()
      .mockRejectedValueOnce(new Error('lỗi nạp design tokens'))
      .mockResolvedValueOnce(sampleTokensPayload())

    render(
      <ScreensView
        projectId="p1"
        data={{
          storyboard: {
            screens: [{ id: 'scr:1', name: 'HomeScreen', route: '/home', framework: 'React Router' }],
            edges: []
          },
          components: { tree: [], total_components: 0, total_loc: 0 },
          state: { stores: [], event_flows: [] },
          journeys: { journeys: [] }
        }}
        loadDesignTokens={loadDesignTokens}
        onOpenCode={onOpenCode}
      />
    )

    await user.click(screen.getByRole('tab', { name: /Design Tokens/ }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('lỗi nạp design tokens')

    await user.click(within(alert).getByRole('button', { name: 'Thử lại' }))
    expect(await screen.findByRole('article', { name: '--brand' })).toBeInTheDocument()
    expect(screen.getByRole('article', { name: '--brand' })).toHaveTextContent('#abcdef')

    await user.click(screen.getByRole('button', { name: /src\/styles\/dark\.css:5/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/styles/dark.css', 5)
  })
})
