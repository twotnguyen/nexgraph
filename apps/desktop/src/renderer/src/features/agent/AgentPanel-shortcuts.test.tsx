// @vitest-environment jsdom
import type { ApprovalRequest } from '@nexgraph/contracts/agent-types'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getActiveContext,
  resetActiveContext,
  setPlatformOverrideForTest
} from '../../shared/lib/commands'
import { getEscapeLayerCount } from '../../shared/lib/escapeStack'
import { setLocale } from '../../shared/lib/locale'
import { getActiveLocalShortcuts } from '../../shared/lib/viewShortcuts'
import { emptyAgentSnapshot, installNexgraph } from '../../test-utils'
import { AgentPanel } from './AgentPanel'

vi.mock('../editor/monaco', () => ({
  languageFor: () => 'typescript',
  createDiffEditor: () => ({ dispose: vi.fn() })
}))

const target = { runtime: 'nex' as const, provider: 'openai', baseUrl: 'https://api.example.com/v1' }
const baseProps = () => ({
  projectId: 'shortcut-proj',
  onOpenCode: vi.fn(),
  onHighlight: vi.fn(),
  onOpenSettings: vi.fn()
})
const configuredAi = () => ({
  getSettings: vi.fn(async () => ({ ...target, model: 'gpt-5', hasKey: true })),
  hasConsent: vi.fn(async () => true)
})
const getComposer = async () => {
  const input = screen.getByRole('textbox', { name: 'Tin nhắn cho trợ lý AI' })
  await waitFor(() => expect(input).toBeEnabled())
  return input
}

afterEach(() => {
  setPlatformOverrideForTest(null)
  resetActiveContext()
  setLocale('vi')
  vi.restoreAllMocks()
})

describe('AgentPanel Wave 2D shortcuts & LIFO Escape', () => {
  it('lắng nghe nexgraph:focus-agent-composer: đánh thức lazy controller và focus composer', async () => {
    const { api } = installNexgraph({ ai: configuredAi() })
    render(<AgentPanel {...baseProps()} lazy />)
    expect(api.agent.getMode).not.toHaveBeenCalled()

    act(() => {
      window.dispatchEvent(new CustomEvent('nexgraph:focus-agent-composer'))
    })

    const input = screen.getByRole('textbox', { name: 'Tin nhắn cho trợ lý AI' })
    expect(input).toHaveFocus()
    await waitFor(() => expect(api.agent.getMode).toHaveBeenCalledWith('shortcut-proj'))
  })

  it('đồng bộ setActiveContext(agentBusy, hasPendingApproval) và đăng ký đủ metadata Cheatsheet', async () => {
    const prompt = vi.fn(() => new Promise<void>(() => {}))
    const { emitAgent } = installNexgraph({
      ai: configuredAi(),
      agent: { getMode: vi.fn(async () => 'edit' as const), prompt }
    })
    const editReq: ApprovalRequest = {
      id: 'app-ctx-1',
      tool: 'edit',
      path: 'src/a.ts',
      before: 'a',
      after: 'b'
    }
    const view = render(<AgentPanel {...baseProps()} />)
    const input = await getComposer()

    // Metadata phím cục bộ AI Nex đã đăng ký cho Cheatsheet Modal
    const localKeys = getActiveLocalShortcuts().map((item) => item.key)
    expect(localKeys).toContain('mod+shift+backspace')
    expect(localKeys).toContain('mod+alt+n')
    expect(localKeys).toContain('mod+shift+.')
    expect(localKeys).toContain('mod+alt+shift+z')
    expect(localKeys).toContain('mod+enter')
    expect(localKeys).toContain('alt+enter')

    expect(getActiveContext().agentBusy).toBe(false)
    expect(getActiveContext().hasPendingApproval).toBe(false)

    await userEvent.type(input, 'sửa tệp{Enter}')
    await waitFor(() => expect(getActiveContext().agentBusy).toBe(true))

    act(() => emitAgent('shortcut-proj', { type: 'approval', request: editReq }))
    await waitFor(() => expect(getActiveContext().hasPendingApproval).toBe(true))

    view.unmount()
    expect(getActiveContext().agentBusy).toBe(false)
    expect(getActiveContext().hasPendingApproval).toBe(false)
    expect(getActiveLocalShortcuts()).toHaveLength(0)
  })

  it('P0 dừng AI: Ctrl+Shift+Backspace và 2× Esc (<600ms) dừng ngay cả khi composer có chữ nháp', async () => {
    setPlatformOverrideForTest(false)
    let resolveTurn!: () => void
    const prompt = vi.fn(() => new Promise<void>((resolve) => { resolveTurn = resolve }))
    const abort = vi.fn(async () => { resolveTurn() })
    installNexgraph({ ai: configuredAi(), agent: { prompt, abort } })

    render(<AgentPanel {...baseProps()} />)
    const input = await getComposer()
    await userEvent.type(input, 'câu hỏi đang chạy{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))

    // Gõ chữ nháp vào ô soạn trong khi AI đang chạy (nút Dừng lúc này bị thay bằng Xếp hàng)
    await userEvent.type(input, 'chữ nháp chưa gửi')
    fireEvent.keyDown(input, { key: 'Backspace', code: 'Backspace', ctrlKey: true, shiftKey: true })
    await waitFor(() => expect(abort).toHaveBeenCalledTimes(1))
    expect(input).toHaveValue('chữ nháp chưa gửi')

    // Chạy lượt 2 để kiểm tra 2× Esc trong vòng 600ms (1× Esc chưa dừng; khi có SavedPrompts thì Esc chỉ đóng popup)
    await userEvent.clear(input)
    await userEvent.type(input, 'lượt 2{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    await userEvent.type(input, 'nháp 2')

    // Mở SavedPrompts -> bấm Esc chỉ đóng SavedPrompts (không dừng AI)
    fireEvent.keyDown(input, { key: 'q', code: 'KeyQ', ctrlKey: true, altKey: true })
    expect(screen.getByRole('dialog', { name: 'Tin nhắn đã lưu' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Tin nhắn đã lưu' })).not.toBeInTheDocument()
    expect(abort).toHaveBeenCalledTimes(1)

    // Bấm Esc lần 1 khi không có popup -> chưa dừng
    fireEvent.keyDown(input, { key: 'Escape', code: 'Escape' })
    expect(abort).toHaveBeenCalledTimes(1)
    // Bấm Esc lần 2 ngay sau đó (<600ms) -> dừng AI
    fireEvent.keyDown(input, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(abort).toHaveBeenCalledTimes(2))
  })

  it('P0 đổi chế độ (Ctrl+Shift+.), duyệt/từ chối (Ctrl+Alt+Enter/Backspace), phiên mới (Ctrl+Alt+N), đính kèm (Ctrl+Alt+E)', async () => {
    setPlatformOverrideForTest(false)
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const prompt = vi.fn(() => new Promise<void>(() => {}))
    const newSession = vi.fn(async () => ({ ...emptyAgentSnapshot(), mode: 'edit' as const }))
    const { api, emitAgent } = installNexgraph({
      ai: configuredAi(),
      agent: {
        getMode: vi.fn(async () => 'ask' as const),
        prompt,
        newSession
      }
    })
    const activeFile = { file: 'src/index.ts', line: 5, lineEnd: 10 }
    render(<AgentPanel {...baseProps()} activeFile={activeFile} />)
    const input = await getComposer()

    // Ctrl+Alt+E đính kèm Editor hiện tại
    fireEvent.keyDown(input, { key: 'e', code: 'KeyE', ctrlKey: true, altKey: true })
    expect(screen.getByText('src/index.ts:5-10')).toBeInTheDocument()

    // Ctrl+Shift+. đổi vòng ask -> plan -> edit (có xác nhận editWarn)
    fireEvent.keyDown(input, { key: '.', code: 'Period', ctrlKey: true, shiftKey: true })
    await waitFor(() => expect(api.agent.setMode).toHaveBeenCalledWith('shortcut-proj', 'plan'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kế hoạch' })).toHaveAttribute('aria-pressed', 'true'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kế hoạch' })).toBeEnabled())

    fireEvent.keyDown(input, { key: '.', code: 'Period', ctrlKey: true, shiftKey: true })
    await waitFor(() => expect(confirmSpy).toHaveBeenCalled())
    await waitFor(() => expect(api.agent.setMode).toHaveBeenCalledWith('shortcut-proj', 'edit'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sửa' })).toHaveAttribute('aria-pressed', 'true'))

    // Ctrl+Alt+N tạo phiên chat mới
    fireEvent.keyDown(input, { key: 'n', code: 'KeyN', ctrlKey: true, altKey: true })
    await waitFor(() => expect(newSession).toHaveBeenCalledWith('shortcut-proj'))
    await waitFor(() => expect(input).toBeEnabled())

    // Gửi lượt mới ở chế độ Sửa rồi dùng Ctrl+Alt+Enter (duyệt) và Ctrl+Alt+Backspace (từ chối) ngay từ composer
    await userEvent.type(input, 'sửa giúp{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    const req1: ApprovalRequest = { id: 'req-1', tool: 'edit', path: 'src/a.ts', before: '1', after: '2' }
    const req2: ApprovalRequest = { id: 'req-2', tool: 'edit', path: 'src/b.ts', before: '3', after: '4' }
    act(() => {
      emitAgent('shortcut-proj', { type: 'approval', request: req1 })
      emitAgent('shortcut-proj', { type: 'approval', request: req2 })
    })
    await screen.findByRole('group', { name: 'Sửa tệp src/a.ts' })

    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', ctrlKey: true, altKey: true })
    await waitFor(() => expect(api.agent.approve).toHaveBeenCalledWith('shortcut-proj', 'req-1', true))

    act(() => emitAgent('shortcut-proj', { type: 'approval_closed', id: 'req-1' }))
    fireEvent.keyDown(input, { key: 'Backspace', code: 'Backspace', ctrlKey: true, altKey: true })
    await waitFor(() => expect(api.agent.approve).toHaveBeenCalledWith('shortcut-proj', 'req-2', false))
  })

  it('P0 đổi chế độ bỏ qua Sửa khi model không hỗ trợ công cụ (supportsTools=false)', async () => {
    setPlatformOverrideForTest(false)
    const { api } = installNexgraph({
      ai: configuredAi(),
      auth: {
        models: vi.fn(async () => [{ provider: 'openai', id: 'gpt-5', label: 'GPT-5', supportsTools: false }])
      },
      agent: { getMode: vi.fn(async () => 'plan' as const) }
    })
    render(<AgentPanel {...baseProps()} />)
    const input = await getComposer()
    await waitFor(() => expect(screen.getByText(/không hỗ trợ gọi công cụ/)).toBeInTheDocument())

    fireEvent.keyDown(input, { key: '.', code: 'Period', ctrlKey: true, shiftKey: true })
    await waitFor(() => expect(api.agent.setMode).toHaveBeenCalledWith('shortcut-proj', 'ask'))
  })

  it('P1 & P2 phím tắt panel: Model, History, Catalog, ContextRing, Rollback, Tasks, Branch, Settings, Placement & Dock (khóa khi busy)', async () => {
    setPlatformOverrideForTest(false)
    const onTogglePlacement = vi.fn()
    const onToggleDock = vi.fn()
    const previewHunkRollback = vi.fn(async () => ({
      sessionId: 'ses-1',
      taskId: 'task-1',
      hunks: [],
      conflicts: [],
      requiredGroups: [],
      selectedHunkIds: [],
      can_apply: false,
      preserved_preview: true as const
    }))
    const listBackgroundTasks = vi.fn(async () => ({
      session_id: 'ses-1',
      max_depth: 2,
      max_children: 3,
      subagent_enabled: false,
      roots: []
    }))
    const baseSnap = {
      ...emptyAgentSnapshot(),
      session: {
        id: 'ses-1',
        title: 'Phiên 1',
        createdAt: 1,
        updatedAt: 1,
        provider: 'openai',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-5',
        messageCount: 1
      },
      task: { id: 'task-1', sessionId: 'ses-1', status: 'completed' as const, turns: 1, startedAt: 1, checkpointIds: ['cp-1'] },
      context: { tokens: 1200, window: 128_000 }
    }

    installNexgraph({
      ai: configuredAi(),
      auth: {
        models: vi.fn(async () => [{ provider: 'openai', id: 'gpt-5', label: 'GPT-5', supportsTools: true }])
      },
      agent: {
        snapshot: vi.fn(async () => baseSnap),
        listSessions: vi.fn(async () => [baseSnap.session]),
        previewHunkRollback,
        listBackgroundTasks,
        prompt: vi.fn(() => new Promise<void>(() => {}))
      }
    })

    render(
      <AgentPanel
        {...baseProps()}
        dock="right"
        placement="dock"
        onToggleDock={onToggleDock}
        onTogglePlacement={onTogglePlacement}
      />
    )
    const input = await getComposer()

    // Ctrl+Alt+P focus bộ chọn Model
    const modelSelect = await screen.findByRole('combobox', { name: 'Mô hình AI' })
    const showPicker = vi.fn()
    Object.defineProperty(modelSelect, 'showPicker', { value: showPicker, configurable: true })
    fireEvent.keyDown(input, { key: 'p', code: 'KeyP', ctrlKey: true, altKey: true })
    expect(modelSelect).toHaveFocus()
    expect(showPicker).toHaveBeenCalledOnce()

    // Ctrl+Alt+Z mở rộng/thu gọn, Ctrl+Alt+Shift+Z đổi phía
    fireEvent.keyDown(input, { key: 'z', code: 'KeyZ', ctrlKey: true, altKey: true })
    expect(onTogglePlacement).toHaveBeenCalledOnce()
    fireEvent.keyDown(input, { key: 'z', code: 'KeyZ', ctrlKey: true, altKey: true, shiftKey: true })
    expect(onToggleDock).toHaveBeenCalledOnce()

    // Ctrl+Alt+T mở Danh mục công cụ & Query Studio -> đóng bằng Esc qua useEscapeLayer
    fireEvent.keyDown(input, { key: 't', code: 'KeyT', ctrlKey: true, altKey: true })
    expect(await screen.findByTestId('tool-catalog-popover')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    expect(screen.queryByTestId('tool-catalog-popover')).not.toBeInTheDocument()

    // Ctrl+Alt+U mở Phân rã Ngữ cảnh & Chi phí (ContextRing) -> đóng bằng Esc
    fireEvent.keyDown(input, { key: 'u', code: 'KeyU', ctrlKey: true, altKey: true })
    expect(await screen.findByRole('region', { name: 'Ngân sách ngữ cảnh' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    expect(screen.queryByRole('region', { name: 'Ngân sách ngữ cảnh' })).not.toBeInTheDocument()

    // Ctrl+Alt+J bật/tắt Ngăn Tác vụ nền
    fireEvent.keyDown(input, { key: 'j', code: 'KeyJ', ctrlKey: true, altKey: true })
    expect(await screen.findByTestId('background-tasks-drawer')).toBeInTheDocument()
    expect(listBackgroundTasks).toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'j', code: 'KeyJ', ctrlKey: true, altKey: true })
    expect(screen.queryByTestId('background-tasks-drawer')).not.toBeInTheDocument()

    // Ctrl+Alt+X mở Xem trước hoàn tác theo hunk
    fireEvent.keyDown(input, { key: 'x', code: 'KeyX', ctrlKey: true, altKey: true })
    await waitFor(() => expect(previewHunkRollback).toHaveBeenCalledWith('shortcut-proj', 'task-1', undefined))

    // Ctrl+Alt+Shift+N mở Xem trước rẽ nhánh & đóng bằng Esc qua useEscapeLayer(DIALOG)
    fireEvent.keyDown(input, { key: 'n', code: 'KeyN', ctrlKey: true, altKey: true, shiftKey: true })
    expect(await screen.findByRole('dialog', { name: 'Xem trước rẽ nhánh & tua lại hội thoại' })).toBeInTheDocument()
    expect(getEscapeLayerCount()).toBeGreaterThan(0)
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Xem trước rẽ nhánh & tua lại hội thoại' })).not.toBeInTheDocument())

    // Ctrl+Alt+Shift+Y bật/tắt Lịch sử trò chuyện
    fireEvent.keyDown(input, { key: 'y', code: 'KeyY', ctrlKey: true, altKey: true, shiftKey: true })
    expect(await screen.findByRole('region', { name: 'Lịch sử trò chuyện' })).toBeInTheDocument()
    const historyRegion = screen.getByRole('region', { name: 'Lịch sử trò chuyện' })
    fireEvent.keyDown(historyRegion, { key: 'y', code: 'KeyY', ctrlKey: true, altKey: true, shiftKey: true })
    expect(screen.queryByRole('region', { name: 'Lịch sử trò chuyện' })).not.toBeInTheDocument()

    // Ctrl+Alt+Shift+Q bật/tắt Quyền & giới hạn / Nén ngữ cảnh
    fireEvent.keyDown(input, { key: 'q', code: 'KeyQ', ctrlKey: true, altKey: true, shiftKey: true })
    expect(await screen.findByRole('region', { name: 'Quyền và giới hạn AI' })).toBeInTheDocument()
    const settingsRegion = screen.getByRole('region', { name: 'Quyền và giới hạn AI' })
    fireEvent.keyDown(settingsRegion, { key: 'q', code: 'KeyQ', ctrlKey: true, altKey: true, shiftKey: true })
    expect(screen.queryByRole('region', { name: 'Quyền và giới hạn AI' })).not.toBeInTheDocument()

    // Khi đang busy: Ctrl+Alt+Shift+Z bị khóa (không gọi onToggleDock)
    await userEvent.type(input, 'đang chạy{Enter}')
    await waitFor(() => expect(getActiveContext().agentBusy).toBe(true))
    fireEvent.keyDown(input, { key: 'z', code: 'KeyZ', ctrlKey: true, altKey: true, shiftKey: true })
    expect(onToggleDock).toHaveBeenCalledTimes(1)
  })

  it('AgentComposer khi busy: Ctrl+Enter gửi steer (khi hỗ trợ) và Alt+Enter gửi side_question', async () => {
    setPlatformOverrideForTest(false)
    const enqueueDelivery = vi.fn(async (_pid: string, req: { id: string; sessionId?: string; kind: 'steer' | 'side_question' | 'queue_next' | 'send_now'; text: string }) => ({
      id: req.id,
      sessionId: req.sessionId ?? 'ses-1',
      turnId: null,
      kind: req.kind,
      status: 'queued' as const,
      text: req.text,
      createdAt: 1,
      updatedAt: 1,
      steerSupported: true,
      autoRetryAllowed: false as const
    }))
    const baseSnap = {
      ...emptyAgentSnapshot(),
      session: {
        id: 'ses-1',
        title: 'Phiên 1',
        createdAt: 1,
        updatedAt: 1,
        provider: 'openai',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-5',
        messageCount: 0
      }
    }
    installNexgraph({
      ai: configuredAi(),
      agent: {
        snapshot: vi.fn(async () => baseSnap),
        listSessions: vi.fn(async () => [baseSnap.session]),
        prompt: vi.fn(() => new Promise<void>(() => {})),
        deliveryState: vi.fn(async () => ({ sessionId: 'ses-1', steerSupported: true, items: [] })),
        enqueueDelivery
      }
    })

    render(<AgentPanel {...baseProps()} />)
    const input = await getComposer()
    await userEvent.type(input, 'lượt chính{Enter}')
    await waitFor(() => expect(getActiveContext().agentBusy).toBe(true))

    // Ctrl+Enter -> steer
    await userEvent.type(input, 'ưu tiên hàm A')
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', ctrlKey: true })
    await waitFor(() =>
      expect(enqueueDelivery).toHaveBeenCalledWith(
        'shortcut-proj',
        expect.objectContaining({ kind: 'steer', text: 'ưu tiên hàm A' })
      )
    )
    expect(input).toHaveValue('')

    // Alt+Enter -> side_question
    await userEvent.type(input, 'hỏi nhanh bên lề')
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', altKey: true })
    await waitFor(() =>
      expect(enqueueDelivery).toHaveBeenCalledWith(
        'shortcut-proj',
        expect.objectContaining({ kind: 'side_question', text: 'hỏi nhanh bên lề' })
      )
    )
    expect(input).toHaveValue('')
  })

  it('P1 Ctrl+Alt+V bật/tắt thông báo nhập giọng nói cục bộ & Esc đóng theo LIFO', async () => {
    setPlatformOverrideForTest(false)
    installNexgraph({
      ai: configuredAi(),
      agent: {
        voiceStatus: vi.fn(async () => ({ available: false, status: 'model_missing' as const, modelId: 'small', local_only: true as const }))
      }
    })
    render(<AgentPanel {...baseProps()} />)
    const input = await getComposer()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Nhập bằng giọng nói' })).toBeEnabled())

    fireEvent.keyDown(input, { key: 'v', code: 'KeyV', ctrlKey: true, altKey: true })
    expect(await screen.findByText(/thiếu model faster-whisper cục bộ/)).toBeInTheDocument()

    // Esc đóng thông báo voice qua useEscapeLayer
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(screen.queryByText(/thiếu model faster-whisper cục bộ/)).not.toBeInTheDocument())
  })
})
