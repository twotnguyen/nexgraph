// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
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
})
