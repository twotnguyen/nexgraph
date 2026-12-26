// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../test-utils'
import { ConnectionDialog } from './ConnectionDialog'

const account = { id: 'openai', label: 'OpenAI', oauth: true, hasKey: false, loggedIn: false, custom: false, authMethods: ['oauth' as const] }
const model = { provider: 'openai', id: 'm', label: 'ChatGPT model', contextWindow: 32000, maxTokens: 4000, pricing: 'subscription' as const }
const settings = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'm', accountId: 'account-a', hasKey: true }

describe('ConnectionDialog', () => {
  it('giữ tab trong hộp thoại, hỗ trợ Escape và trả tiêu điểm về nút mở', async () => {
    installNexgraph()
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()
    const close = vi.fn()
    const view = render(<ConnectionDialog onConnected={vi.fn()} onClose={close} />)
    expect(screen.getByRole('button', { name: 'Đóng kết nối AI' })).toHaveFocus()
    // Biểu mẫu kết nối phải đứng trên khối Định tuyến model, và chân hộp thoại (Đóng/Dùng kết nối) luôn neo ở đáy hộp thoại
    const detail = document.querySelector('.connection-provider-detail') as HTMLElement
    const routing = await screen.findByRole('region', { name: 'Định tuyến model' })
    const footer = document.querySelector('.connection-footer') as HTMLElement
    expect(detail.compareDocumentPosition(routing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(routing.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await userEvent.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Đóng' })).toHaveFocus()
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'Đóng kết nối AI' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(close).toHaveBeenCalledOnce()
    view.unmount()
    expect(opener).toHaveFocus()
    opener.remove()
  })

  it('đăng nhập ChatGPT, chọn model, kiểm tra và cấp consent đúng tài khoản cho dự án', async () => {
    const { api } = installNexgraph({
      auth: {
        list: vi.fn(async () => [account]),
        login: vi.fn(async () => {}),
        models: vi.fn(async () => [model]),
        test: vi.fn(async () => ({ ok: true, message: 'Công cụ đã sẵn sàng', capabilities: { streaming: true, tools: true } }))
      },
      ai: { getSettings: vi.fn(async () => settings) }
    })
    const connected = vi.fn()
    render(<ConnectionDialog initialProvider="openai" projectId="project" onConnected={connected} onClose={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Tiếp tục đăng nhập' }))
    expect(api.auth.login).toHaveBeenCalledWith('openai')
    expect(await screen.findByLabelText('Model')).toHaveValue('m')
    expect(screen.getByText(/Context 32,000|Context 32.000/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Kiểm tra kết nối và công cụ' }))
    await screen.findByText('Công cụ đã sẵn sàng')
    const finish = screen.getByRole('button', { name: 'Dùng kết nối' })
    expect(finish).toBeDisabled()
    await userEvent.click(screen.getByRole('checkbox'))
    await userEvent.click(finish)
    expect(api.ai.grantConsent).toHaveBeenCalledWith('project', {
      runtime: 'nex', provider: 'openai', baseUrl: 'https://api.openai.com/v1', accountId: 'account-a'
    })
    expect(connected).toHaveBeenCalledOnce()
  })

  it('hiện hướng dẫn đăng nhập và hủy OAuth khi đóng hộp thoại', async () => {
    const { api } = installNexgraph({ auth: {
      list: vi.fn(async () => [account]),
      login: vi.fn(() => new Promise<void>(() => {}))
    } })
    let event: (value: { type: 'auth_url'; url: string; instructions: string }) => void = () => {}
    vi.mocked(api.auth.onEvent).mockImplementation((handler) => {
      event = handler
      return vi.fn()
    })
    const { unmount } = render(<ConnectionDialog initialProvider="openai" onConnected={vi.fn()} onClose={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Tiếp tục đăng nhập' }))
    act(() => event({ type: 'auth_url', url: 'https://auth.openai.com/', instructions: 'Hoàn tất ở trình duyệt' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Hoàn tất ở trình duyệt')
    expect(screen.getByRole('link', { name: 'Mở lại trang xác nhận' })).toHaveAttribute('href', 'https://auth.openai.com/')
    unmount()
    expect(api.auth.loginCancel).toHaveBeenCalled()
  })

  it('cho chọn tài khoản hoặc workspace ChatGPT khác trước khi đăng nhập', async () => {
    const { api } = installNexgraph({ auth: { list: vi.fn(async () => [account]) } })
    render(<ConnectionDialog initialProvider="openai" onConnected={vi.fn()} onClose={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Dùng tài khoản hoặc workspace khác' }))
    expect(api.auth.forgetRegistration).toHaveBeenCalledOnce()
    expect(api.auth.login).not.toHaveBeenCalled()
  })

  it('tìm và kết nối Ollama trong lần đầu chưa có cấu hình AI', async () => {
    const { api } = installNexgraph({
      auth: {
        list: vi.fn(async () => []),
        discoverLocal: vi.fn(async () => [{ id: 'coder:7b', label: 'coder:7b', sizeBytes: 4e9 }]),
        connectLocal: vi.fn(async () => {}),
        models: vi.fn(async () => [{ provider: 'ollama-local', id: 'coder:7b', label: 'coder:7b', pricing: 'local' as const }]),
        test: vi.fn(async () => ({ ok: true, message: 'Ollama sẵn sàng' }))
      },
      ai: { getSettings: vi.fn(async () => ({ ...settings, provider: 'ollama-local', model: 'coder:7b', baseUrl: 'http://127.0.0.1:11434/v1' })) }
    })
    const connected = vi.fn()
    render(<ConnectionDialog initialMethod="local" onConnected={connected} onClose={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Tìm model local' }))
    expect(await screen.findByLabelText('Model local')).toHaveValue('coder:7b')
    await userEvent.click(screen.getByRole('button', { name: 'Kiểm tra kết nối và công cụ' }))
    expect(api.auth.connectLocal).toHaveBeenCalledWith('http://127.0.0.1:11434/v1', 'coder:7b')
    await screen.findByText('Ollama sẵn sàng')
    await userEvent.click(screen.getByRole('button', { name: 'Dùng kết nối' }))
    expect(connected).toHaveBeenCalledOnce()
  })

  it('tài khoản đổi sau khi kiểm tra cần kiểm tra lại trước khi cấp quyền', async () => {
    const readSettings = vi.fn(async () => settings).mockResolvedValueOnce(settings).mockResolvedValue({ ...settings, accountId: 'account-b' })
    const { api } = installNexgraph({
      auth: {
        list: vi.fn(async () => [{ ...account, loggedIn: true }]),
        models: vi.fn(async () => [model]),
        test: vi.fn(async () => ({ ok: true, message: 'ok' }))
      },
      ai: { getSettings: readSettings }
    })
    render(<ConnectionDialog initialProvider="openai" projectId="project" onConnected={vi.fn()} onClose={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Dùng kết nối đã lưu' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Kiểm tra kết nối và công cụ' }))
    await screen.findByText('ok')
    await userEvent.click(screen.getByRole('checkbox'))
    await userEvent.click(screen.getByRole('button', { name: 'Dùng kết nối' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Kết nối đã thay đổi')
    expect(api.ai.grantConsent).not.toHaveBeenCalled()
  })

  it('API key Google (Gemini) lưu, chọn model, kiểm tra và cấp consent API', async () => {
    const { api } = installNexgraph({
      auth: {
        list: vi.fn(async () => [{ id: 'google', label: 'Google', oauth: false, hasKey: false, loggedIn: false, custom: false, authMethods: ['api_key' as const] }]),
        models: vi.fn(async () => [{ provider: 'google', id: 'gemini-api', label: 'Gemini API' }]),
        test: vi.fn(async () => ({ ok: true, message: 'API key đã sẵn sàng' }))
      },
      ai: { getSettings: vi.fn(async () => ({ runtime: 'nex' as const, provider: 'google', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-api', hasKey: true })) }
    })
    const done = vi.fn()
    render(<ConnectionDialog projectId="p1" onConnected={done} onClose={vi.fn()} />)
    await userEvent.type(await screen.findByLabelText('API key'), 'google-test-key')
    await userEvent.click(screen.getByRole('button', { name: 'Lưu API key' }))
    expect(api.auth.setKey).toHaveBeenCalledWith('google', 'google-test-key')
    expect(await screen.findByLabelText('Model')).toHaveValue('gemini-api')
    await userEvent.click(screen.getByRole('button', { name: 'Kiểm tra kết nối và công cụ' }))
    await screen.findByText('API key đã sẵn sàng')
    await userEvent.click(screen.getByRole('checkbox'))
    await userEvent.click(screen.getByRole('button', { name: 'Dùng kết nối' }))
    expect(api.ai.grantConsent).toHaveBeenCalledWith('p1', { runtime: 'nex', provider: 'google', baseUrl: 'https://generativelanguage.googleapis.com' })
    expect(done).toHaveBeenCalledOnce()
  })

  it('Wave 3: khối định tuyến model nạp cấu hình, hiện cảnh báo Ollama và lưu qua setModelRouting', async () => {
    const { api } = installNexgraph({
      semantic: {
        getModelRouting: vi.fn(async () => ({
          chatModel: 'chat-x', backgroundModel: null, ollamaContextWarningTokens: 32000,
          ollamaWarning: 'Model local vượt cửa sổ ngữ cảnh'
        }))
      }
    })
    render(<ConnectionDialog onConnected={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByLabelText('Model cho Chat / Kế hoạch / Sửa')).toHaveValue('chat-x')
    expect(screen.getByLabelText('Ngưỡng cảnh báo ngữ cảnh Ollama (token)')).toHaveValue(32000)
    expect(screen.getByRole('alert')).toHaveTextContent('Model local vượt cửa sổ ngữ cảnh')

    await userEvent.type(screen.getByLabelText('Model cho tác vụ nền'), 'bg-y')
    await userEvent.click(screen.getByRole('button', { name: 'Lưu định tuyến model' }))
    expect(api.semantic.setModelRouting).toHaveBeenCalledWith({
      chatModel: 'chat-x', backgroundModel: 'bg-y', ollamaContextWarningTokens: 32000,
      ollamaWarning: 'Model local vượt cửa sổ ngữ cảnh'
    })
    expect(await screen.findByText('Đã lưu định tuyến model.'))
  })
})
