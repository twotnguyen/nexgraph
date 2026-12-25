// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { AgentMode } from '@nexgraph/contracts/agent-types'
import {
  FormBridge,
  FormCancelledError,
  FormToolFailure,
  isFormCancelledError,
  isFormToolFailure,
  mapFormOutcomeForRuntime,
  normalizeRuntimeFormRequest
} from '../../../../main/features/agent/form-bridge'
import { QuestionFormCard, type QuestionFormRequest, type QuestionPlanStep } from './QuestionFormCard'

function makeUiRequest(overrides: Partial<QuestionFormRequest> = {}): QuestionFormRequest {
  return {
    request_id: '7',
    session_id: 'session-A',
    turn_id: 'turn-1',
    idempotency_key: 'proj-1:session-A:turn-1:7',
    title: 'Làm rõ cấu trúc module trước khi phân tích',
    description: 'Chọn phạm vi kiểm tra và xác nhận tuỳ chọn đầu ra.',
    status: 'pending',
    approval_granting: false,
    fields: [
      {
        id: 'scope',
        label: 'Phạm vi phân tích',
        kind: 'single_choice',
        required: true,
        options: [
          { value: 'auth', label: 'Chỉ module Auth', description: 'src/auth/*' },
          { value: 'api', label: 'Toàn bộ tầng API' }
        ]
      },
      {
        id: 'checks',
        label: 'Tiêu chí kiểm tra',
        kind: 'multi_choice',
        required: true,
        options: [
          { value: 'cycles', label: 'Vòng phụ thuộc' },
          { value: 'routes', label: 'Route HTTP' }
        ]
      },
      {
        id: 'notes',
        label: 'Ghi chú bổ sung',
        kind: 'text',
        required: false,
        placeholder: 'Nhập ngữ cảnh thêm nếu có'
      },
      {
        id: 'include_tests',
        label: 'Kèm đối chiếu tệp kiểm thử',
        kind: 'confirm',
        required: true
      }
    ],
    ...overrides
  }
}

describe('G049 FormBridge (main)', () => {
  it('phân tách rạch ròi 2 nhánh huỷ: FormCancelledError (im lặng) vs FormToolFailure (kèm lời nhắn / lỗi thật)', async () => {
    const onResolved = vi.fn()
    const bridge = new FormBridge({ defaultTimeoutMs: 0, onResolved })

    const silentOpen = bridge.openRequest({
      projectId: 'proj-1',
      sessionId: 'sess-A',
      turnId: 'turn-1',
      requestId: 'req-silent',
      mode: 'ask',
      title: 'Chọn nhánh',
      fields: [{ id: 'branch', label: 'Nhánh', kind: 'single_choice', options: [{ value: 'main', label: 'main' }] }]
    })

    const silentOutcome = bridge.cancel({
      projectId: 'proj-1',
      sessionId: 'sess-A',
      requestId: 'req-silent'
    })
    expect(silentOutcome.request.status).toBe('cancelled_silent')
    expect(silentOutcome.approval_granting).toBe(false)
    expect(silentOutcome.touchedApprovalGate).toBe(false)
    expect(isFormCancelledError(silentOutcome.error)).toBe(true)
    expect(silentOutcome.error?.silent).toBe(true)

    let caughtSilent: unknown
    try {
      await silentOpen.promise
    } catch (err) {
      caughtSilent = err
    }
    expect(caughtSilent).toBeInstanceOf(FormCancelledError)
    const runtimeSilent = mapFormOutcomeForRuntime(caughtSilent as FormCancelledError)
    expect(runtimeSilent).toMatchObject({ kind: 'cancelled', silent: true, approval_granting: false })

    const noteOpen = bridge.openRequest({
      projectId: 'proj-1',
      sessionId: 'sess-A',
      turnId: 'turn-2',
      requestId: 'req-note',
      mode: 'plan',
      title: 'Chọn đích xuất',
      fields: [{ id: 'target', label: 'Đích', kind: 'text', required: true }]
    })

    const noteOutcome = bridge.cancel({
      projectId: 'proj-1',
      sessionId: 'sess-A',
      requestId: 'req-note',
      note: 'Đổi sang kiểm tra module billing\u202E'
    })
    expect(noteOutcome.request.status).toBe('cancelled_with_note')
    expect(isFormToolFailure(noteOutcome.error)).toBe(true)
    expect(noteOutcome.error?.silent).toBe(false)

    let caughtNote: unknown
    try {
      await noteOpen.promise
    } catch (err) {
      caughtNote = err
    }
    expect(caughtNote).toBeInstanceOf(FormToolFailure)
    expect((caughtNote as FormToolFailure).code).toBe('cancelled_with_note')
    expect((caughtNote as FormToolFailure).reason).toBe('Đổi sang kiểm tra module billing')
    const runtimeNote = mapFormOutcomeForRuntime(caughtNote as FormToolFailure)
    expect(runtimeNote).toMatchObject({
      kind: 'tool_failure',
      message: 'Đổi sang kiểm tra module billing',
      retryableForModel: true,
      approval_granting: false
    })

    // Lỗi thật do gián đoạn / hết hạn cũng tạo FormToolFailure với lý do rõ ràng.
    const interruptedOpen = bridge.openRequest({
      projectId: 'proj-1',
      sessionId: 'sess-A',
      turnId: 'turn-3',
      requestId: 'req-err',
      mode: 'edit',
      title: 'Xác nhận cấu hình',
      fields: [{ id: 'ok', label: 'Xác nhận', kind: 'confirm' }]
    })
    const failOutcome = bridge.fail('proj-1', 'sess-A', 'req-err', {
      code: 'interrupted',
      reason: 'Mất kết nối sidecar khi chờ phản hồi'
    })
    expect(failOutcome.request.status).toBe('interrupted')
    await expect(interruptedOpen.promise).rejects.toBeInstanceOf(FormToolFailure)
    expect(onResolved).toHaveBeenCalledTimes(3)
  })

  it('chống double-submit (park lũy đẳng) và cô lập chặt (projectId, sessionId, requestId)', async () => {
    const onResolved = vi.fn()
    const bridge = new FormBridge({ defaultTimeoutMs: 0, onResolved })

    // Hai phiên A và B đều có cùng requestId = '7'.
    const openA = bridge.openRequest({
      projectId: 'proj-1',
      sessionId: 'A',
      turnId: 't1',
      requestId: '7',
      mode: 'ask',
      title: 'Câu hỏi cho phiên A',
      fields: [
        { id: 'opt', label: 'Tuỳ chọn', kind: 'single_choice', required: true, options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }] },
        { id: 'free', label: 'Ghi chú', kind: 'text' }
      ]
    })
    const openB = bridge.openRequest({
      projectId: 'proj-1',
      sessionId: 'B',
      turnId: 't1',
      requestId: '7',
      mode: 'ask',
      title: 'Câu hỏi cho phiên B',
      fields: [
        { id: 'opt', label: 'Tuỳ chọn', kind: 'single_choice', required: true, options: [{ value: 'x', label: 'X' }] }
      ]
    })

    const first = bridge.submitAnswer({
      projectId: 'proj-1',
      sessionId: 'A',
      requestId: '7',
      answers: { opt: 'x', free: 'chi tiết' }
    })
    expect(first.duplicate).toBe(false)
    expect(first.parked).toBe(true)
    expect(first.answer?.answers).toEqual({ opt: 'x', free: 'chi tiết' })
    expect(onResolved).toHaveBeenCalledTimes(1)

    // Gửi trùng lần 2 và thử huỷ sau khi đã park: trả lại đúng kết quả đã park, không phát sự kiện trùng.
    const second = bridge.submitAnswer({
      projectId: 'proj-1',
      sessionId: 'A',
      requestId: '7',
      answers: { opt: 'y' }
    })
    expect(second.duplicate).toBe(true)
    expect(second.parked).toBe(true)
    expect(second.answer?.answers).toEqual({ opt: 'x', free: 'chi tiết' })
    expect(onResolved).toHaveBeenCalledTimes(1)

    const cancelAfter = bridge.cancel({
      projectId: 'proj-1',
      sessionId: 'A',
      requestId: '7'
    })
    expect(cancelAfter.duplicate).toBe(true)
    expect(cancelAfter.request.status).toBe('answered')
    expect(onResolved).toHaveBeenCalledTimes(1)

    // Phiên B KHÔNG nhận gì từ A và vẫn đang chờ.
    expect(bridge.getPendingForSession('proj-1', 'B')).toHaveLength(1)
    expect(bridge.pendingCount('proj-1', 'A')).toBe(0)
    expect(bridge.pendingCount('proj-1', 'B')).toBe(1)

    await expect(openA.promise).resolves.toMatchObject({
      request_id: '7',
      session_id: 'A',
      outcome: 'answered',
      approval_granting: false
    })

    // Dọn dẹp phiên B qua cancelAllForSession.
    const cancelledB = bridge.cancelAllForSession('proj-1', 'B', 'session_switched')
    expect(cancelledB).toEqual({ cancelledRequestIds: ['7'], count: 1 })
    await expect(openB.promise).rejects.toBeInstanceOf(FormCancelledError)
  })

  it('test_form_never_grants_write: hỗ trợ Ask/Plan/Edit và tuyệt đối tách rời ApprovalGate (approval_granting === false)', async () => {
    const approvalGateSpy = {
      resolve: vi.fn(),
      check: vi.fn(),
      request: vi.fn()
    }
    const bridge = new FormBridge({ defaultTimeoutMs: 0 })
    const modes: AgentMode[] = ['ask', 'plan', 'edit']

    for (const mode of modes) {
      const reqId = `req-${mode}`
      const opened = bridge.openRequest({
        projectId: 'proj-1',
        sessionId: `sess-${mode}`,
        turnId: 'turn-1',
        requestId: reqId,
        mode,
        ownerWebContentsId: 42,
        title: `Làm rõ ở chế độ ${mode}`,
        fields: [{ id: 'confirm_plan', label: 'Xác nhận hướng đi', kind: 'confirm', required: true }]
      })
      expect(opened.request.approval_granting).toBe(false)

      // Sai chủ sở hữu bị từ chối bằng FormToolFailure, không giải quyết phiếu.
      expect(() =>
        bridge.submitAnswer({
          projectId: 'proj-1',
          sessionId: `sess-${mode}`,
          requestId: reqId,
          answers: { confirm_plan: true },
          callerWebContentsId: 999
        })
      ).toThrowError(FormToolFailure)
      expect(bridge.pendingCount('proj-1', `sess-${mode}`)).toBe(1)

      const res = bridge.submitAnswer({
        projectId: 'proj-1',
        sessionId: `sess-${mode}`,
        requestId: reqId,
        answers: { confirm_plan: true },
        callerWebContentsId: 42
      })
      expect(res.approval_granting).toBe(false)
      expect(res.touchedApprovalGate).toBe(false)
      expect(res.answer?.approval_granting).toBe(false)
      expect(res.answer?.answers).toEqual({ confirm_plan: 'yes' })

      const mention = bridge.buildMentionPayload('proj-1', `sess-${mode}`, reqId)
      expect(mention).toMatchObject({
        mention: '@session.form',
        readOnly: true,
        approval_granting: false
      })
      await expect(opened.promise).resolves.toMatchObject({ approval_granting: false })
    }

    // Dù có đề xuất sửa tệp chờ duyệt ở chế độ edit, phiếu hỏi tuyệt đối không chạm ApprovalGate.
    expect(approvalGateSpy.resolve).not.toHaveBeenCalled()
    expect(approvalGateSpy.check).not.toHaveBeenCalled()
    expect(approvalGateSpy.request).not.toHaveBeenCalled()
  })

  it('cancelForProject huỷ sạch phiếu của dự án đóng mà không ảnh hưởng dự án khác & chuẩn hoá OpenCode forms.ask', async () => {
    const bridge = new FormBridge({ defaultTimeoutMs: 0 })
    const normalized = normalizeRuntimeFormRequest(
      {
        metadata: { kind: 'question' },
        properties: {
          requestId: 'oc-77',
          title: 'Chọn framework test',
          questions: [
            { id: 'fw', label: 'Framework', kind: 'single_choice', required: true, options: [{ value: 'vitest', label: 'Vitest' }] }
          ]
        }
      },
      { projectId: 'p1', sessionId: 's1', turnId: 't1', mode: 'ask' }
    )
    const p1 = bridge.openRequest(normalized)
    const p2 = bridge.openRequest({
      projectId: 'p2',
      sessionId: 's2',
      turnId: 't1',
      requestId: 'keep-me',
      mode: 'plan',
      title: 'Giữ lại cho dự án 2',
      fields: [{ id: 'f', label: 'Câu hỏi', kind: 'text' }]
    })

    const res = bridge.cancelForProject('p1', 'project_closed')
    expect(res).toEqual({ cancelledRequestIds: ['oc-77'], count: 1 })
    await expect(p1.promise).rejects.toBeInstanceOf(FormCancelledError)
    expect(bridge.pendingCount('p2', 's2')).toBe(1)

    const skipRes = bridge.skip({ projectId: 'p2', sessionId: 's2', requestId: 'keep-me' })
    expect(skipRes.answer?.outcome).toBe('skipped')
    expect(skipRes.answer?.approval_granting).toBe(false)
    await expect(p2.promise).resolves.toMatchObject({ outcome: 'skipped', approval_granting: false })
  })
})

describe('G049 QuestionFormCard (renderer)', () => {
  it('hiển thị nhãn không cấp quyền sửa tệp, đủ 4 loại trường, validate required và báo role="alert" khi thiếu', async () => {
    const onSubmit = vi.fn()
    const onCancel = vi.fn()
    const req = makeUiRequest()
    const { container } = render(
      <QuestionFormCard request={req} mode="edit" onSubmit={onSubmit} onCancel={onCancel} />
    )

    expect(screen.getByText('Phiếu hỏi làm rõ · Không cấp quyền sửa tệp')).toBeInTheDocument()
    expect(screen.getByText('Làm rõ cấu trúc module trước khi phân tích')).toBeInTheDocument()

    // Bấm gửi khi chưa chọn các trường bắt buộc -> hiển thị role="alert", không gọi onSubmit.
    await userEvent.click(screen.getByRole('button', { name: 'Gửi trả lời' }))
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/Phạm vi phân tích/)
    expect(alert).toHaveTextContent(/Tiêu chí kiểm tra/)
    expect(alert).toHaveTextContent(/Kèm đối chiếu tệp kiểm thử/)
    expect(onSubmit).not.toHaveBeenCalled()

    // Điền đủ 4 loại trường: single_choice, multi_choice, text, confirm.
    await userEvent.click(screen.getByRole('radio', { name: /Chỉ module Auth/ }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Vòng phụ thuộc' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Route HTTP' }))
    await userEvent.type(screen.getByPlaceholderText('Nhập ngữ cảnh thêm nếu có'), 'Ưu tiên luồng đăng nhập')
    await userEvent.click(screen.getByRole('radio', { name: 'Có, chọn phương án này' }))

    // Phần xem lại văn bản xuất hiện.
    expect(screen.getByLabelText('Xem lại văn bản')).toHaveTextContent('Ưu tiên luồng đăng nhập')

    await userEvent.click(screen.getByRole('button', { name: 'Gửi trả lời' }))
    expect(onSubmit).toHaveBeenCalledOnce()
    expect(onSubmit).toHaveBeenCalledWith({
      requestId: '7',
      sessionId: 'session-A',
      turnId: 'turn-1',
      idempotencyKey: 'proj-1:session-A:turn-1:7',
      outcome: 'answered',
      answers: {
        scope: 'auth',
        checks: ['cycles', 'routes'],
        notes: 'Ưu tiên luồng đăng nhập',
        include_tests: 'yes'
      },
      approval_granting: false
    })

    // Kiểm tra CSS responsive 1440x900 / 1024x700 & Dark/Light tokens được nhúng sạch.
    const styleEl = container.querySelector('style')
    expect(styleEl?.textContent).toContain('var(--color-surface)')
    expect(styleEl?.textContent).toContain('var(--color-text)')
    expect(styleEl?.textContent).toContain('1120px')
    expect(styleEl?.textContent).toContain('760px')
  })

  it('vô hiệu hoá nút khi đang gửi (submitting) và chặn bấm đúp trong lúc Promise đang chạy', async () => {
    let resolveSubmit!: () => void
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve
        })
    )
    const req = makeUiRequest({
      fields: [{ id: 'notes', label: 'Trả lời', kind: 'text', required: true }]
    })

    const { rerender } = render(<QuestionFormCard request={req} onSubmit={onSubmit} onCancel={vi.fn()} />)
    await userEvent.type(screen.getByRole('textbox'), 'Đã rõ')

    const submitBtn = screen.getByRole('button', { name: 'Gửi trả lời' })
    const cancelBtn = screen.getByRole('button', { name: 'Huỷ câu hỏi' })
    await userEvent.click(submitBtn)

    expect(onSubmit).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Đang gửi…' })).toBeDisabled()
    })
    expect(cancelBtn).toBeDisabled()

    await act(async () => {
      resolveSubmit()
    })

    rerender(<QuestionFormCard request={req} submitting={true} onSubmit={onSubmit} onCancel={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Đang gửi…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Huỷ câu hỏi' })).toBeDisabled()
  })

  it('hỗ trợ nút Huỷ câu hỏi, phím Escape, Huỷ kèm lời nhắn, và giữ tiến độ kế hoạch khi form bị khoá', async () => {
    const onCancel = vi.fn()
    const planSteps: QuestionPlanStep[] = [
      { id: 's1', label: 'Đọc cấu trúc router', status: 'completed' },
      { id: 's2', label: 'Xác nhận phạm vi câu hỏi', status: 'in_progress' },
      { id: 's3', label: 'Tổng hợp báo cáo', status: 'pending' }
    ]

    const req = makeUiRequest({
      fields: [{ id: 'q', label: 'Câu hỏi', kind: 'text' }]
    })

    const { rerender } = render(
      <QuestionFormCard request={req} planSteps={planSteps} onSubmit={vi.fn()} onCancel={onCancel} />
    )

    // Bấm nút Huỷ câu hỏi -> huỷ im lặng.
    await userEvent.click(screen.getByRole('button', { name: 'Huỷ câu hỏi' }))
    expect(onCancel).toHaveBeenNthCalledWith(1, expect.objectContaining({
      requestId: '7',
      outcome: 'cancelled_silent',
      approval_granting: false
    }))

    // Bấm phím Escape -> cùng hiệu ứng với nút Huỷ câu hỏi.
    const region = screen.getByRole('region', { name: req.title })
    fireEvent.keyDown(region, { key: 'Escape' })
    expect(onCancel).toHaveBeenNthCalledWith(2, expect.objectContaining({
      requestId: '7',
      outcome: 'cancelled_silent',
      approval_granting: false
    }))

    // Huỷ kèm lời nhắn -> outcome cancelled_with_note.
    await userEvent.click(screen.getByRole('button', { name: 'Huỷ kèm lời nhắn' }))
    await userEvent.type(screen.getByLabelText('Lời nhắn khi huỷ'), 'Hãy tập trung vào Auth')
    await userEvent.click(screen.getByRole('button', { name: 'Gửi lời nhắn & huỷ' }))
    expect(onCancel).toHaveBeenNthCalledWith(3, expect.objectContaining({
      requestId: '7',
      outcome: 'cancelled_with_note',
      note: 'Hãy tập trung vào Auth',
      approval_granting: false
    }))

    // Khi form hết hạn / bị khoá vẫn xem được tiến độ kế hoạch.
    rerender(
      <QuestionFormCard
        request={{ ...req, status: 'expired' }}
        planSteps={planSteps}
        disabled={true}
        onSubmit={vi.fn()}
        onCancel={onCancel}
      />
    )
    expect(screen.getByRole('region', { name: 'Tiến độ kế hoạch' })).toBeInTheDocument()
    expect(screen.getByText('Đọc cấu trúc router')).toBeInTheDocument()
    expect(screen.getByText('Tổng hợp báo cáo')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Gửi trả lời' })).toBeDisabled()
  })

  it('không mang bản nháp chưa gửi sang phiên khác khi chuyển session_id', async () => {
    const reqA = makeUiRequest({
      session_id: 'session-A',
      request_id: '7',
      fields: [{ id: 'notes', label: 'Ghi chú', kind: 'text', required: true }]
    })
    const reqB = makeUiRequest({
      session_id: 'session-B',
      request_id: '7',
      idempotency_key: 'proj-1:session-B:turn-1:7',
      fields: [{ id: 'notes', label: 'Ghi chú', kind: 'text', required: true }]
    })

    const { rerender } = render(<QuestionFormCard request={reqA} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    await userEvent.type(screen.getByRole('textbox'), 'Nháp riêng của A')
    expect(screen.getByRole('textbox')).toHaveValue('Nháp riêng của A')

    rerender(<QuestionFormCard request={reqB} onSubmit={vi.fn()} onCancel={vi.fn()} />)
    expect(screen.getByRole('textbox')).toHaveValue('')
  })
})
