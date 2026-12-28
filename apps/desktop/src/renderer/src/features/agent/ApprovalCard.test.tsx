// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setPlatformOverrideForTest } from '../../shared/lib/commands'
import { ApprovalCard } from './ApprovalCard'
import { HunkRollbackPreview } from './HunkRollbackPreview'
import { WorkbenchSettings, type ToolPolicyMetadataView } from './WorkbenchControls'
import type { AgentWorkbench } from './useAgentWorkbench'
import type { HunkRollbackPreview as HunkRollbackPreviewType, HunkRollbackResult } from '@nexgraph/contracts/agent-types'

const mocks = vi.hoisted(() => ({ create: vi.fn(() => ({ dispose: vi.fn() })) }))
vi.mock('../editor/monaco', () => ({ languageFor: () => 'typescript', createDiffEditor: mocks.create }))

afterEach(() => {
  setPlatformOverrideForTest(null)
})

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

  it('phím tắt thẻ duyệt: Alt+D/Alt+R (Win) và ⌃⌥D/⌃⌥R (Mac) mở diff & bật focus ô góp ý khi !inputFocus', () => {
    const inspect = vi.fn()
    const request = { id: 'f-kb', tool: 'edit' as const, path: 'src/app.ts', before: 'a', after: 'b' }

    // Windows: Alt+D mở diff, Alt+R bật & focus textarea góp ý; khi đang ở textarea thì không mở diff.
    setPlatformOverrideForTest(false)
    const view = render(<ApprovalCard request={request} onDecide={vi.fn()} onInspect={inspect} />)
    const card = screen.getByRole('group', { name: 'Sửa tệp src/app.ts' })
    card.focus()
    fireEvent.keyDown(card, { key: 'd', code: 'KeyD', altKey: true })
    expect(inspect).toHaveBeenCalledTimes(1)
    expect(inspect).toHaveBeenLastCalledWith(request)

    fireEvent.keyDown(card, { key: 'r', code: 'KeyR', altKey: true })
    const feedbackBox = screen.getByRole('textbox', { name: 'Góp ý khi từ chối' })
    expect(feedbackBox).toHaveFocus()

    // Đang ở textarea góp ý (inputFocus = true) -> Alt+D không gọi onInspect.
    fireEvent.keyDown(feedbackBox, { key: 'd', code: 'KeyD', altKey: true })
    expect(inspect).toHaveBeenCalledTimes(1)
    view.unmount()

    // macOS: ⌃⌥D (ctrl+alt+d) mở diff và ⌃⌥R (ctrl+alt+r) bật & focus ô góp ý; Alt+D đơn lẻ không kích hoạt.
    setPlatformOverrideForTest(true)
    render(<ApprovalCard request={request} onDecide={vi.fn()} onInspect={inspect} />)
    const macCard = screen.getByRole('group', { name: 'Sửa tệp src/app.ts' })
    macCard.focus()
    fireEvent.keyDown(macCard, { key: '∂', code: 'KeyD', altKey: true })
    expect(inspect).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(macCard, { key: '∂', code: 'KeyD', ctrlKey: true, altKey: true })
    expect(inspect).toHaveBeenCalledTimes(2)
    fireEvent.keyDown(macCard, { key: '®', code: 'KeyR', ctrlKey: true, altKey: true })
    expect(screen.getByRole('textbox', { name: 'Góp ý khi từ chối' })).toHaveFocus()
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

describe('G039 (K06): HunkRollbackPreview & tích hợp ApprovalCard', () => {
  const samplePreview: HunkRollbackPreviewType = {
    sessionId: 'sess-1',
    taskId: '11111111-2222-4333-8444-555555555555',
    selectedHunkIds: ['h-a', 'h-b'],
    hunks: [
      {
        hunk_id: 'h-a',
        checkpoint_id: 'cp-1',
        path: 'src/A.ts',
        old_start: 1,
        old_lines: 3,
        new_start: 1,
        new_lines: 3,
        before_sha256: 'aaaa1111',
        after_sha256: 'bbbb2222',
        eol: 'CRLF',
        has_bom: true,
        group_id: 'grp-rename',
        dependent_hunk_ids: ['h-b'],
        can_restore: true,
        preview_diff: '@@ -1,3 +1,3 @@\n-export function pay() {\n+export function payV2() {'
      },
      {
        hunk_id: 'h-b',
        checkpoint_id: 'cp-2',
        path: 'src/B.ts',
        old_start: 2,
        old_lines: 1,
        new_start: 2,
        new_lines: 1,
        before_sha256: 'cccc3333',
        after_sha256: 'dddd4444',
        eol: 'LF',
        has_bom: false,
        group_id: 'grp-rename',
        dependent_hunk_ids: ['h-a'],
        can_restore: false,
        conflict_reason: 'interleaved_user_edit',
        preview_diff: '@@ -2,1 +2,1 @@\n-pay()\n+payV2()'
      }
    ],
    requiredGroups: [
      { group_id: 'grp-rename', hunk_ids: ['h-a', 'h-b'], reason: 'Đổi tên hàm và nơi gọi cùng lúc' }
    ],
    conflicts: [
      {
        hunk_id: 'h-b',
        path: 'src/B.ts',
        reason: 'interleaved_user_edit',
        detail: 'Người dùng đã sửa xen kẽ trên dòng gọi payV2()',
        user_file_preserved: true,
        expected_after_sha256: 'dddd44440000',
        actual_sha256: 'eeee55550000'
      }
    ],
    can_apply: false,
    preserved_preview: true
  }

  it('nhóm hunk phụ thuộc, hiện xung đột sửa xen kẽ và giữ nguyên preview khi có files_not_restored (#1222)', async () => {
    const applyFn = vi.fn()
    const failedResult: HunkRollbackResult = {
      sessionId: 'sess-1',
      taskId: samplePreview.taskId,
      applied_hunks: [],
      conflicted_hunks: samplePreview.conflicts,
      files_not_restored: [
        { path: 'src/B.ts', reason: 'EACCES: không ghi được tệp' },
        { path: 'src/A.ts', reason: 'Đã hoàn tác nguyên tử về trạng thái trước rollback' }
      ],
      preserved_preview: true,
      eol_preserved: true,
      atomic_aborted: true
    }

    const { rerender } = render(
      <HunkRollbackPreview
        preview={samplePreview}
        result={failedResult}
        onApplyRollback={applyFn}
      />
    )

    // Hiển thị files_not_restored và vẫn giữ nguyên preview để người dùng kiểm soát (#1222)
    expect(screen.getByTestId('files-not-restored-alert')).toHaveTextContent('src/B.ts')
    expect(screen.getByTestId('files-not-restored-alert')).toHaveTextContent('EACCES: không ghi được tệp')
    expect(screen.getByTestId('hunk-item-h-a')).toBeInTheDocument()
    expect(screen.getByTestId('hunk-item-h-b')).toBeInTheDocument()
    expect(screen.getByText('CRLF')).toBeInTheDocument()
    expect(screen.getByText('BOM')).toBeInTheDocument()
    expect(screen.getByTestId('hunk-conflicts-alert')).toHaveTextContent('src/B.ts')

    // Bỏ chọn 1 hunk trong nhóm phụ thuộc -> cảnh báo thiếu hunk phụ thuộc và khóa nút Hoàn tác
    const checkboxB = screen.getByRole('checkbox', { name: /Chọn hunk h-b/i })
    await userEvent.click(checkboxB)
    expect(screen.getByText(/Nhóm phụ thuộc "grp-rename".*còn thiếu 1 hunk/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Hoàn tác các hunk đã chọn' })).toBeDisabled()

    // Chọn lại cả nhóm -> cho phép bấm Hoàn tác
    await userEvent.click(checkboxB)
    const applyBtn = screen.getByRole('button', { name: 'Hoàn tác các hunk đã chọn' })
    expect(applyBtn).not.toBeDisabled()
    await userEvent.click(applyBtn)
    expect(applyFn).toHaveBeenCalledWith(['h-a', 'h-b'])

    // Tích hợp trong ApprovalCard không làm vỡ nút Duyệt/Từ chối
    rerender(
      <ApprovalCard
        request={{ id: 'req-k06', tool: 'edit', path: 'src/A.ts', before: 'a', after: 'b' }}
        hunkRollbackPreview={samplePreview}
        hunkRollbackResult={failedResult}
        onApplyHunkRollback={applyFn}
        onDecide={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: 'Duyệt thay đổi' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Từ chối' })).toBeInTheDocument()
    expect(screen.getByTestId('files-not-restored-alert')).toBeInTheDocument()
  })
})
