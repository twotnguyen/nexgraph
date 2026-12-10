// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentSessionSnapshot } from '@nexgraph/contracts/agent-types'
import type { AiSettings } from '@nexgraph/contracts/graph-types'
import { setLocale } from '../../shared/lib/locale'
import { installNexgraph } from '../../test-utils'

vi.mock('../editor/monaco', () => ({
  languageFor: () => 'typescript',
  createEditor: () => { throw new Error('createEditor không dùng ở đây') },
  createDiffEditor: () => ({ dispose: () => {} })
}))

import { AgentPanel } from './AgentPanel'

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const emptySnapshot = (): AgentSessionSnapshot => ({
  session: { id: 's1', title: 'Phiên 1', createdAt: 1, updatedAt: 1, provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', messageCount: 0 },
  mode: 'ask',
  policy: 'review',
  messages: [],
  task: null,
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null },
  execution: { policy: 'review', allowCommands: false },
  limits: { maxTurns: 30, maxDurationMs: 600_000, maxTokens: 400_000 }
})

const props = () => ({ projectId: 'p1', projectName: 'demo-app', lazy: true, onOpenCode: vi.fn(), onHighlight: vi.fn(), onOpenSettings: vi.fn() })

afterEach(() => { setLocale('vi') })

describe('AgentPanel lazy-start bootstrapping', () => {
  it('giữ ô nhập mở, giữ màn chào và không nháy "Chưa chọn model" khi getMode xong trước getSettings/snapshot', async () => {
    const settingsGate = deferred<AiSettings>()
    const snapshotGate = deferred<AgentSessionSnapshot>()
    const getMode = vi.fn(async () => 'ask' as const)
    const getSettings = vi.fn(() => settingsGate.promise)
    const snapshot = vi.fn(() => snapshotGate.promise)
    installNexgraph({
      ai: { getSettings, hasConsent: vi.fn(async () => true) },
      auth: { models: vi.fn(async () => []) },
      agent: { getMode, snapshot, listSessions: vi.fn(async () => []) }
    })

    render(<AgentPanel {...props()} />)

    // Dormant: chưa đánh thức sidecar; ô nhập mở, lời chào hiện, nhãn model là "Nex".
    const input = screen.getByPlaceholderText(/Hỏi về dự án/)
    expect(input).toBeEnabled()
    expect(screen.getByText('Nex')).toBeInTheDocument()
    expect(screen.queryByText('Chưa chọn model')).not.toBeInTheDocument()
    expect(getMode).not.toHaveBeenCalled()
    expect(getSettings).not.toHaveBeenCalled()
    expect(snapshot).not.toHaveBeenCalled()

    // Bấm vào ô chat kích hoạt lazy-start: getMode trả về ngay (~1ms), còn getSettings & snapshot vẫn đang chờ sidecar.
    await userEvent.click(input)
    await waitFor(() => expect(getMode).toHaveBeenCalledOnce())
    await act(async () => { await Promise.resolve() })

    // Trong lúc sidecar đang khởi động (mode='ask', cfg=null, work.loading=true):
    // 1) textarea KHÔNG bị khóa và vẫn nhận gõ bình thường;
    // 2) màn chào KHÔNG biến mất;
    // 3) KHÔNG nháy "Chưa chọn model".
    expect(input).toBeEnabled()
    await userEvent.type(input, 'Luồng signIn')
    expect(input).toHaveValue('Luồng signIn')
    expect(screen.getByText('demo-app')).toBeInTheDocument()
    expect(screen.queryByText('Chưa chọn model')).not.toBeInTheDocument()
    expect(screen.getByText('Nex')).toBeInTheDocument()

    // getSettings xong trước snapshot: hiện tên model thật, textarea vẫn mở.
    await act(async () => {
      settingsGate.resolve({ runtime: 'nex', provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', hasKey: true })
      await Promise.resolve()
    })
    expect(input).toBeEnabled()
    expect(await screen.findByText('gpt-5')).toBeInTheDocument()
    expect(screen.queryByText('Chưa chọn model')).not.toBeInTheDocument()

    // snapshot hoàn tất: thoát bootstrapping, trạng thái ổn định.
    await act(async () => {
      snapshotGate.resolve(emptySnapshot())
      await Promise.resolve()
    })
    await waitFor(() => expect(input).toBeEnabled())
    expect(input).toHaveValue('Luồng signIn')
    expect(screen.getByText('gpt-5')).toBeInTheDocument()
  })

  it('sau khi khởi động xong với tài khoản chưa cấu hình thì hiện đúng nút Kết nối AI và nhãn Chưa chọn model', async () => {
    const settingsGate = deferred<AiSettings>()
    const snapshotGate = deferred<AgentSessionSnapshot>()
    installNexgraph({
      ai: { getSettings: vi.fn(() => settingsGate.promise) },
      auth: { models: vi.fn(async () => []) },
      agent: { getMode: vi.fn(async () => 'ask' as const), snapshot: vi.fn(() => snapshotGate.promise), listSessions: vi.fn(async () => []) }
    })

    render(<AgentPanel {...props()} />)
    const input = screen.getByPlaceholderText(/Hỏi về dự án/)
    await userEvent.click(input)
    await act(async () => { await Promise.resolve() })

    // Đang chờ sidecar: chưa được nháy "Chưa chọn model".
    expect(screen.queryByText('Chưa chọn model')).not.toBeInTheDocument()

    await act(async () => {
      settingsGate.resolve({ baseUrl: '', model: '', hasKey: false })
      snapshotGate.resolve(emptySnapshot())
      await Promise.resolve()
    })

    expect(await screen.findByText('Chưa chọn model')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Kết nối AI' })).toBeInTheDocument()
  })
})
