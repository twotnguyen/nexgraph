// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ESCAPE_PRIORITY, pushEscapeLayer } from '../../shared/lib/escapeStack'
import { ConsentDialog } from './ConsentDialog'

describe('ConsentDialog', () => {
  it('tài khoản Nex đăng nhập trong sidecar: nêu đúng tài khoản nhận dữ liệu, không in định danh nội bộ', () => {
    render(<ConsentDialog project="demo" model="gpt-5" target={{ runtime: 'nex', provider: 'openai', baseUrl: 'nex-account:openai' }}
      onOk={() => {}} onCancel={() => {}} />)
    const text = screen.getByRole('dialog').textContent ?? ''
    expect(text).toContain('tài khoản openai đã đăng nhập trong OpenCode / Nex')
    expect(text).toContain('gpt-5')
    expect(text).not.toContain('nex-account:')
  })

  it('model miễn phí OpenCode (R0 câu 9 / ADR 0029): minh bạch nguồn OpenCode và cảnh báo không gửi mã nguồn bí mật', () => {
    render(<ConsentDialog project="demo" model="big-pickle" target={{ runtime: 'nex', provider: 'opencode', baseUrl: 'nex-free:opencode', accountId: 'opencode-free', freeTier: true }}
      onOk={() => {}} onCancel={() => {}} />)
    const text = screen.getByRole('dialog').textContent ?? ''
    expect(text).toContain('OpenCode')
    expect(text).toContain('big-pickle')
    expect(text).toContain('Không gửi mã nguồn bí mật')
    expect(text).not.toContain('nex-free:')
  })

  it('nhà cung cấp có URL (API key hoặc tuỳ chỉnh): vẫn nêu URL đích', () => {
    render(<ConsentDialog project="demo" model="m1" target={{ runtime: 'nex', provider: 'acme', baseUrl: 'https://acme.example/v1' }}
      onOk={() => {}} onCancel={() => {}} />)
    expect(screen.getByRole('dialog').textContent).toContain('https://acme.example/v1')
  })

  it('a11y: đóng bằng Escape qua useEscapeLayer LIFO, giữ focus trap Tab/Shift+Tab và trả focus khi đóng', async () => {
    const opener = document.createElement('button')
    opener.textContent = 'Mở hộp thoại'
    document.body.appendChild(opener)
    opener.focus()

    const onCancel = vi.fn()
    const onOk = vi.fn()
    const view = render(
      <ConsentDialog
        project="demo"
        model="gpt-5"
        target={{ runtime: 'nex', provider: 'openai', baseUrl: 'nex-account:openai' }}
        onOk={onOk}
        onCancel={onCancel}
      />
    )

    const cancelBtn = screen.getByRole('button', { name: 'Hủy' })
    const okBtn = screen.getByRole('button', { name: 'Đồng ý và gửi' })
    expect(cancelBtn).toHaveFocus()

    // Focus trap vòng tròn: Shift+Tab từ nút đầu nhảy xuống nút cuối; Tab từ nút cuối quay lại nút đầu.
    await userEvent.tab({ shift: true })
    expect(okBtn).toHaveFocus()
    await userEvent.tab()
    expect(cancelBtn).toHaveFocus()
    await userEvent.tab()
    expect(okBtn).toHaveFocus()

    // LIFO Escape stack: khi có lớp MENU (ưu tiên cao hơn DIALOG) đang mở phía trên, Esc lần 1 chỉ đóng MENU.
    const closeMenu = vi.fn()
    const removeMenu = pushEscapeLayer(ESCAPE_PRIORITY.MENU, () => {
      closeMenu()
      removeMenu()
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(closeMenu).toHaveBeenCalledOnce()
    expect(onCancel).not.toHaveBeenCalled()

    // Esc lần 2 đóng ConsentDialog.
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledOnce()

    view.unmount()
    expect(opener).toHaveFocus()
    opener.remove()
  })
})
