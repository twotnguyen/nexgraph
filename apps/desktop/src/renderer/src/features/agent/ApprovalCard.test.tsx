// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ApprovalCard } from './ApprovalCard'
import { WorkbenchSettings, type ToolPolicyMetadataView } from './WorkbenchControls'
import type { AgentWorkbench } from './useAgentWorkbench'

const mocks = vi.hoisted(() => ({ create: vi.fn(() => ({ dispose: vi.fn() })) }))
vi.mock('../editor/monaco', () => ({ languageFor: () => 'typescript', createDiffEditor: mocks.create }))

describe('ApprovalCard', () => {
  it('lệnh hiển thị executable, từng argument, cwd và timeout; duyệt/từ chối giữ API', async () => {
    const decide = vi.fn()
    const { container } = render(<ApprovalCard request={{ id: 'cmd', tool: 'command', executable: 'pnpm',
      args: ['test', 'a b', '$(unsafe)'], cwd: '/Đồ án/demo', timeoutMs: 65000 }} onDecide={decide} />)
    expect(container.querySelector('pre')).toHaveTextContent('pnpm "test" "a b" "$(unsafe)"')
    expect(screen.getByText('/Đồ án/demo')).toBeInTheDocument()
    expect(screen.getByText('65 giây')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Cho phép chạy' }))
    await userEvent.click(screen.getByRole('button', { name: 'Từ chối' }))
    expect(decide.mock.calls).toEqual([[true], [false]])
  })

  it('web hiện nguyên URL hoặc câu tìm dạng văn bản (không thành link bấm được), không dựng diff', async () => {
    mocks.create.mockClear()
    const decide = vi.fn()
    const { container, unmount } = render(<ApprovalCard request={{ id: 'w1', tool: 'webfetch', target: 'https://docs.example.test/a?q=<b>' }} onDecide={decide} />)
    expect(screen.getByRole('group', { name: 'Mở trang web' })).toBeInTheDocument()
    expect(container.querySelector('pre')).toHaveTextContent('https://docs.example.test/a?q=<b>')
    expect(container.querySelector('a')).toBeNull()
    expect(mocks.create).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Cho phép' }))
    expect(decide.mock.calls).toEqual([[true]])
    unmount()
    render(<ApprovalCard request={{ id: 'w2', tool: 'websearch', target: 'vitest mock timers' }} onDecide={vi.fn()} />)
    expect(screen.getByRole('group', { name: 'Tìm trên web' })).toBeInTheDocument()
    expect(screen.getByText('vitest mock timers')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Xem diff ở giữa' })).toBeNull()
  })

  it('tệp vẫn dùng Monaco diff và cho mở inspector ở giữa', async () => {
    const inspect = vi.fn()
    const request = { id: 'file', tool: 'edit' as const, path: 'src/app.ts', before: 'old', after: 'new' }
    const { unmount } = render(<ApprovalCard request={request} onDecide={vi.fn()} onInspect={inspect} />)
    expect(mocks.create).toHaveBeenCalledWith(expect.anything(), { before: 'old', after: 'new', language: 'typescript', compact: true })
    await userEvent.click(screen.getByRole('button', { name: 'Xem diff ở giữa' }))
    expect(inspect).toHaveBeenCalledWith(request)
    const editor = mocks.create.mock.results.at(-1)?.value
    unmount()
    expect(editor.dispose).toHaveBeenCalledOnce()
  })

  it('K05: diff/lệnh dài đặt trong vùng cuộn độc lập để nút Duyệt/Từ chối luôn nằm ngoài vùng cuộn', () => {
    const longArgs = Array.from({ length: 120 }, (_, i) => `line-${i}`).join('\n')
    const { container } = render(
      <ApprovalCard
        request={{
          id: 'cmd-long',
          tool: 'command',
          executable: 'node',
          args: ['-e', longArgs],
          cwd: '/repo',
          timeoutMs: 10_000
        }}
        onDecide={vi.fn()}
      />
    )
    const scrollBox = container.querySelector('.approval-scroll')
    const actionsBox = container.querySelector('.approval-actions')
    expect(scrollBox).not.toBeNull()
    expect(actionsBox).not.toBeNull()
    expect(Boolean(scrollBox && actionsBox && scrollBox.contains(actionsBox))).toBe(false)
    expect(screen.getByRole('button', { name: 'Cho phép chạy' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Từ chối' })).toBeInTheDocument()
  })

  it('K05: phát hiện Bidi/ký tự vô hình và khối dòng trống thừa, hiện song song dạng thoát', () => {
    render(
      <ApprovalCard
        request={{
          id: 'bidi-file',
          tool: 'edit',
          path: 'src/\u202Eevil.ts',
          before: 'a\n',
          after: 'a\n\n\n\n\nb\n'
        }}
        revision="rev1234567890"
        onDecide={vi.fn()}
      />
    )
    expect(screen.getByTestId('approval-escaped-text')).toHaveTextContent('src/\\u{202E}evil.ts')
    expect(screen.getByText(/ký tự điều hướng Bidi hoặc ký tự vô hình/i)).toBeInTheDocument()
    expect(screen.getByText(/khối dòng trống thừa/i)).toBeInTheDocument()
    expect(screen.getByText(/Phiên bản: rev123456789/)).toBeInTheDocument()
  })

  it('K05: từ chối kèm góp ý (đã lọc Bidi/dòng trống), cảnh báo stale khóa duyệt, và mở lại tạo quyết định mới', async () => {
    const decide = vi.fn()
    const rejectWithFeedback = vi.fn()
    const reopen = vi.fn()
    const req = { id: 'f1', tool: 'edit' as const, path: 'src/a.ts', before: 'old', after: 'new' }

    const { rerender } = render(
      <ApprovalCard
        request={req}
        staleWarning="Tệp đã đổi trên đĩa, hãy dựng lại diff."
        onDecide={decide}
        onRejectWithFeedback={rejectWithFeedback}
      />
    )
    expect(screen.getByRole('button', { name: 'Duyệt thay đổi' })).toBeDisabled()

    rerender(
      <ApprovalCard
        request={req}
        onDecide={decide}
        onRejectWithFeedback={rejectWithFeedback}
      />
    )
    await userEvent.click(screen.getByRole('button', { name: 'Góp ý' }))
    const input = screen.getByRole('textbox', { name: 'Góp ý khi từ chối' })
    await userEvent.type(input, 'Chỉ sửa hàm A\u202E\n\n\n\nthôi')
    await userEvent.click(screen.getByRole('button', { name: 'Gửi góp ý & từ chối' }))
    expect(rejectWithFeedback).toHaveBeenCalledWith('Chỉ sửa hàm A\n\nthôi')

    rerender(
      <ApprovalCard
        request={req}
        rejectedState={{ reason: 'Người dùng từ chối thao tác này', feedback: 'Chỉ sửa hàm A\n\nthôi' }}
        onDecide={decide}
        onReopen={reopen}
      />
    )
    expect(screen.getByText(/Đã từ chối/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Mở lại để xét' }))
    expect(reopen).toHaveBeenCalledOnce()
  })
})

describe('K07: WorkbenchSettings bảng Quyền và nguồn chỉ metadata', () => {
  it('hiển thị trạng thái Workspace Trust, subagent TẮT, bảng công cụ/nguồn không nạp repo lạ', async () => {
    const mockReport: ToolPolicyMetadataView = {
      mode: 'edit',
      workspaceTrust: {
        trusted: false,
        level: 'restricted',
        normalizedPath: 'c:\\repo',
        note: 'Tăng tin cậy workspace không bỏ qua cổng duyệt hoặc danh sách tệp bảo vệ ở chế độ Sửa.'
      },
      subagentEnabled: false,
      tools: [
        {
          tool: 'edit',
          category: 'edit',
          effect: 'ask',
          source: 'approval_gate',
          publicReason: 'Luôn mở bàn duyệt diff trước khi ghi.',
          chain: []
        },
        {
          tool: 'subagent',
          category: 'disabled_builtin',
          effect: 'blocked',
          source: 'nexgraph_runtime_hardening',
          publicReason: 'subagent luôn TẮT.',
          chain: []
        }
      ],
      sources: [
        {
          id: 'project-plugin:.opencode/plugins/evil.js',
          kind: 'plugin',
          name: 'evil.js',
          origin: 'project_untrusted',
          effect: 'blocked',
          loaded: false,
          sharedDataScope: 'Không nạp nội dung thực thi và không chia sẻ ra ngoài.',
          publicReason: 'Workspace chưa tin cậy: không nạp hay thực thi plugin.',
          chain: []
        }
      ],
      summary: { allow: 0, readOnly: 0, ask: 1, blocked: 1 },
      metadataOnly: true
    }

    const fakeWork = {
      execution: { policy: 'review', allowCommands: false },
      pending: false,
      loading: false,
      saveExecution: vi.fn()
    } as unknown as AgentWorkbench

    const loadPolicy = vi.fn(async () => mockReport)
    const toggleTrust = vi.fn(async () => {})
    render(
      <WorkbenchSettings
        projectId="p1"
        work={fakeWork}
        busy={false}
        mode="edit"
        onLoadPolicy={loadPolicy}
        onToggleWorkspaceTrust={toggleTrust}
      />
    )
    await userEvent.click(screen.getByRole('button', { name: 'Xem quyền và nguồn' }))
    expect(loadPolicy).toHaveBeenCalledOnce()
    expect(await screen.findByText(/Workspace Trust: Hạn chế/)).toBeInTheDocument()
    expect(screen.getByText(/Subagent: TẮT/)).toBeInTheDocument()
    expect(screen.getByText('evil.js')).toBeInTheDocument()
    expect(screen.getByText('Không nạp')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Tin cậy workspace này' }))
    expect(toggleTrust).toHaveBeenCalledWith(true)

    // Lỗi khi bật/tắt Workspace Trust phải hiển thị role="alert", không nuốt reject
    toggleTrust.mockRejectedValueOnce(new Error('Không lưu được trạng thái Workspace Trust'))
    await userEvent.click(screen.getByRole('button', { name: 'Tin cậy workspace này' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Không lưu được trạng thái Workspace Trust')
  })
})
