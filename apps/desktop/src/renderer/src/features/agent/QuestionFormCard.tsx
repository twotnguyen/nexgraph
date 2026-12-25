import { useCallback, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import type { AgentMode } from '@nexgraph/contracts/agent-types'
import type { AgentFormField, AgentFormFieldKind, AgentFormRequest } from '@nexgraph/contracts/m5-extensions'
import { escapeDisplayIdentifier, scrubPromptWhitespace } from '@nexgraph/contracts/text-sanitize'
import { tr } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'

export type QuestionFormFieldKind = AgentFormFieldKind | 'single_choice' | 'multi_choice' | 'confirm'

export interface QuestionFormField extends Omit<AgentFormField, 'kind'> {
  kind: QuestionFormFieldKind
  confirmLabel?: string
  denyLabel?: string
}

export interface QuestionFormRequest extends Omit<AgentFormRequest, 'fields'> {
  fields: QuestionFormField[]
}

export interface QuestionPlanStep {
  id: string
  label: string
  status: 'pending' | 'in_progress' | 'completed' | 'blocked'
}

export interface QuestionFormSubmitResult {
  requestId: string
  sessionId: string
  turnId: string
  idempotencyKey: string
  outcome: 'answered'
  answers: Record<string, string | string[]>
  approval_granting: false
}

export interface QuestionFormCancelResult {
  requestId: string
  sessionId: string
  turnId: string
  idempotencyKey: string
  outcome: 'cancelled_silent' | 'cancelled_with_note'
  note?: string
  approval_granting: false
}

export interface QuestionFormSkipResult {
  requestId: string
  sessionId: string
  turnId: string
  idempotencyKey: string
  outcome: 'skipped'
  answers: Record<string, never>
  approval_granting: false
}

export interface QuestionFormCardProps {
  request: QuestionFormRequest
  mode?: AgentMode
  planSteps?: readonly QuestionPlanStep[]
  disabled?: boolean
  submitting?: boolean
  error?: string | null
  onSubmit: (result: QuestionFormSubmitResult) => void | Promise<void>
  onCancel: (result: QuestionFormCancelResult) => void | Promise<void>
  onSkip?: (result: QuestionFormSkipResult) => void | Promise<void>
}

const QUESTION_FORM_CARD_CSS = `
.ng-question-card {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-sizing: border-box;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-surface);
  color: var(--color-text);
  font-family: var(--font-sans);
  font-size: 13px;
  line-height: 1.45;
}
.ng-question-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
  min-width: 0;
}
.ng-question-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ng-question-safety-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border: 1px solid color-mix(in srgb, var(--blue) 40%, var(--color-border));
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--blue);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.3;
  overflow-wrap: anywhere;
}
.ng-question-mode-pill,
.ng-question-status-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--panel);
  color: var(--color-muted);
  font-size: 11px;
  line-height: 1.3;
  white-space: nowrap;
}
.ng-question-status-pill[data-status='answered'] {
  border-color: color-mix(in srgb, var(--green) 45%, var(--color-border));
  background: var(--success-soft);
  color: var(--green);
}
.ng-question-status-pill[data-status='expired'],
.ng-question-status-pill[data-status='interrupted'] {
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  background: var(--error-soft);
  color: var(--color-error-red);
}
.ng-question-status-pill[data-status='cancelled_with_note'] {
  border-color: color-mix(in srgb, var(--amber) 45%, var(--color-border));
  background: var(--amber-soft);
  color: var(--amber);
}
.ng-question-intro {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.ng-question-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--color-text);
  overflow-wrap: anywhere;
}
.ng-question-desc {
  margin: 0;
  color: var(--color-muted);
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ng-question-plan {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--panel);
  min-width: 0;
}
.ng-question-plan-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 8px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--color-text);
}
.ng-question-plan-list {
  display: grid;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.ng-question-plan-item {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  min-width: 0;
}
.ng-question-plan-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
}
.ng-question-plan-state {
  flex: none;
  font-size: 11px;
  color: var(--color-muted);
  white-space: nowrap;
}
.ng-question-plan-item[data-step-status='completed'] .ng-question-plan-state {
  color: var(--green);
}
.ng-question-plan-item[data-step-status='blocked'] .ng-question-plan-state {
  color: var(--color-error-red);
}
.ng-question-plan-item[data-step-status='in_progress'] .ng-question-plan-state {
  color: var(--blue);
}
.ng-question-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.ng-question-fields {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  max-height: 360px;
  overflow-y: auto;
  padding-inline-end: 2px;
}
.ng-question-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--panel-raised);
  min-width: 0;
}
.ng-question-field legend,
.ng-question-field-label {
  padding: 0 2px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--color-text);
  overflow-wrap: anywhere;
}
.ng-question-options {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 6px;
  min-width: 0;
}
.ng-question-option {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--color-surface);
  cursor: pointer;
  min-width: 0;
}
.ng-question-option:hover:not([data-disabled='true']) {
  background: var(--panel);
}
.ng-question-option input {
  flex: none;
  margin: 2px 0 0;
  accent-color: var(--button-primary);
}
.ng-question-option-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.ng-question-option-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--color-text);
  overflow-wrap: anywhere;
}
.ng-question-option-desc {
  font-size: 11px;
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.ng-question-textarea {
  box-sizing: border-box;
  width: 100%;
  min-height: 58px;
  max-height: 140px;
  padding: 7px 9px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--color-bg);
  color: var(--color-text);
  font: inherit;
  font-size: 12.5px;
  resize: vertical;
}
.ng-question-textarea:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 1px;
}
.ng-question-review {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--panel);
  color: var(--color-muted);
  font-size: 11.5px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ng-question-alert {
  padding: 7px 10px;
  border: 1px solid color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  border-radius: 7px;
  background: var(--error-soft);
  color: var(--color-error-red);
  font-size: 12px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.ng-question-note-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--panel);
}
.ng-question-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.ng-question-actions button,
.ng-question-note-actions button {
  min-height: 30px;
  padding: 5px 11px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--panel-raised);
  color: var(--color-text);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.ng-question-actions .ng-question-btn-primary {
  border-color: var(--button-primary);
  background: var(--button-primary);
  color: var(--on-primary);
}
.ng-question-actions .ng-question-btn-primary:hover:not(:disabled) {
  background: var(--button-primary-hover);
}
.ng-question-actions button:disabled,
.ng-question-note-actions button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ng-question-note-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
@media (max-width: 1120px), (max-height: 760px) {
  .ng-question-card {
    padding: 10px 11px;
    gap: 8px;
  }
  .ng-question-fields {
    max-height: 230px;
  }
  .ng-question-options {
    grid-template-columns: minmax(0, 1fr);
  }
  .ng-question-actions button {
    flex: 1 1 auto;
  }
}
@container (max-width: 380px) {
  .ng-question-options {
    grid-template-columns: minmax(0, 1fr);
  }
  .ng-question-actions button {
    flex: 1 1 100%;
  }
}
@media (prefers-reduced-motion: reduce) {
  .ng-question-card * {
    transition: none !important;
    animation: none !important;
  }
}
`

function normalizeUiFieldKind(kind: QuestionFormFieldKind): 'single' | 'multi' | 'text' | 'confirm' {
  if (kind === 'single_select' || kind === 'single_choice') return 'single'
  if (kind === 'multi_select' || kind === 'multi_choice') return 'multi'
  if (kind === 'confirm') return 'confirm'
  return 'text'
}

function modeLabel(mode: AgentMode): string {
  if (mode === 'plan') return tr('Kế hoạch')
  if (mode === 'edit') return tr('Sửa (chỉ hỏi)')
  return tr('Hỏi')
}

function statusLabel(status: QuestionFormRequest['status'], isSubmitting: boolean): string {
  if (isSubmitting) return tr('Đang gửi…')
  switch (status) {
    case 'pending': return tr('Đang chờ')
    case 'submitting': return tr('Đang gửi…')
    case 'answered': return tr('Đã trả lời')
    case 'skipped': return tr('Đã bỏ qua')
    case 'cancelled_with_note': return tr('Đã huỷ (kèm ghi chú)')
    case 'cancelled_silent': return tr('Đã huỷ')
    case 'expired': return tr('Hết hạn')
    case 'interrupted': return tr('Gián đoạn')
  }
}

function planStepLabel(status: QuestionPlanStep['status']): string {
  switch (status) {
    case 'completed': return tr('Xong')
    case 'in_progress': return tr('Đang làm')
    case 'blocked': return tr('Bị chặn')
    case 'pending': return tr('Chờ')
  }
}

function safeDisplayText(value: string): string {
  return escapeDisplayIdentifier(value.replace(/\r\n?/g, '\n'))
}

/**
 * Thẻ phiếu hỏi cấu trúc (`@session.form`, Goal `G049` / `K04`):
 * - Tách rời hoàn toàn `ApprovalGate` (`Phiếu hỏi làm rõ · Không cấp quyền sửa tệp`).
 * - Cách ly bản nháp theo `(session_id, request_id)` để không lọt sang phiên khác.
 * - Giữ hiển thị tiến độ kế hoạch ngay cả khi form đang bị khoá/hết hạn/gián đoạn.
 */
export function QuestionFormCard({
  request,
  mode = 'ask',
  planSteps = [],
  disabled = false,
  submitting = false,
  error = null,
  onSubmit,
  onCancel,
  onSkip
}: QuestionFormCardProps) {
  const uid = useId()
  const requestKey = `${request.session_id}::${request.request_id}`
  const [trackedKey, setTrackedKey] = useState(requestKey)
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({})
  const [validationError, setValidationError] = useState<Message | null>(null)
  const [localSubmitting, setLocalSubmitting] = useState(false)
  const [cancelNoteOpen, setCancelNoteOpen] = useState(false)
  const [cancelNoteText, setCancelNoteText] = useState('')
  const submitLockRef = useRef(false)
  const activeKeyRef = useRef(requestKey)
  activeKeyRef.current = requestKey

  // Không mang bản nháp chưa gửi sang phiên hoặc phiếu hỏi khác.
  if (trackedKey !== requestKey) {
    setTrackedKey(requestKey)
    setAnswers({})
    setValidationError(null)
    setLocalSubmitting(false)
    setCancelNoteOpen(false)
    setCancelNoteText('')
    submitLockRef.current = false
  }

  const isSubmitting = Boolean(submitting || localSubmitting || request.status === 'submitting')
  const isTerminal = request.status !== 'pending' && request.status !== 'submitting'
  const isLocked = Boolean(disabled || isSubmitting || isTerminal)

  const cleanTitle = useMemo(() => safeDisplayText(request.title), [request.title])
  const cleanDescription = useMemo(
    () => (request.description ? safeDisplayText(request.description) : ''),
    [request.description]
  )

  const setSingleAnswer = useCallback((fieldId: string, value: string) => {
    setValidationError(null)
    setAnswers((prev) => ({ ...prev, [fieldId]: value }))
  }, [])

  const toggleMultiAnswer = useCallback((fieldId: string, value: string, checked: boolean) => {
    setValidationError(null)
    setAnswers((prev) => {
      const current = Array.isArray(prev[fieldId]) ? prev[fieldId] : []
      const next = checked
        ? [...new Set([...current, value])]
        : current.filter((item) => item !== value)
      return { ...prev, [fieldId]: next }
    })
  }, [])

  const setTextAnswer = useCallback((fieldId: string, value: string) => {
    setValidationError(null)
    setAnswers((prev) => ({ ...prev, [fieldId]: value }))
  }, [])

  const collectAndValidate = useCallback((): { ok: true; payload: Record<string, string | string[]> } | { ok: false; message: Message } => {
    const collected: Record<string, string | string[]> = {}
    const missing: string[] = []

    for (const field of request.fields) {
      const kind = normalizeUiFieldKind(field.kind)
      const current = answers[field.id]

      if (kind === 'multi') {
        const list = Array.isArray(current)
          ? current.map((v) => scrubPromptWhitespace(v)).filter(Boolean)
          : []
        if (field.required && list.length === 0) {
          missing.push(field.label)
        } else if (list.length > 0) {
          collected[field.id] = [...new Set(list)]
        }
        continue
      }

      const raw = typeof current === 'string' ? scrubPromptWhitespace(current) : ''
      if (field.required && !raw) {
        missing.push(field.label)
      } else if (raw) {
        collected[field.id] = raw
      }
    }

    if (missing.length > 0) {
      return {
        ok: false,
        message: msg('Vui lòng điền đủ các mục bắt buộc: {fields}', { fields: missing.join(', ') })
      }
    }
    return { ok: true, payload: collected }
  }, [answers, request.fields])

  const handleSubmit = useCallback(async (event?: FormEvent) => {
    event?.preventDefault()
    if (isLocked || submitLockRef.current) return

    const validated = collectAndValidate()
    if (!validated.ok) {
      setValidationError(validated.message)
      return
    }

    submitLockRef.current = true
    setValidationError(null)
    setLocalSubmitting(true)
    const keyAtStart = requestKey

    try {
      await onSubmit({
        requestId: request.request_id,
        sessionId: request.session_id,
        turnId: request.turn_id,
        idempotencyKey: request.idempotency_key,
        outcome: 'answered',
        answers: validated.payload,
        approval_granting: false
      })
    } finally {
      if (activeKeyRef.current === keyAtStart) {
        submitLockRef.current = false
        setLocalSubmitting(false)
      }
    }
  }, [collectAndValidate, isLocked, onSubmit, request.idempotency_key, request.request_id, request.session_id, request.turn_id, requestKey])

  const handleSilentCancel = useCallback(async () => {
    if (isLocked || submitLockRef.current) return
    submitLockRef.current = true
    setValidationError(null)
    setLocalSubmitting(true)
    const keyAtStart = requestKey

    try {
      await onCancel({
        requestId: request.request_id,
        sessionId: request.session_id,
        turnId: request.turn_id,
        idempotencyKey: request.idempotency_key,
        outcome: 'cancelled_silent',
        approval_granting: false
      })
    } finally {
      if (activeKeyRef.current === keyAtStart) {
        submitLockRef.current = false
        setLocalSubmitting(false)
      }
    }
  }, [isLocked, onCancel, request.idempotency_key, request.request_id, request.session_id, request.turn_id, requestKey])

  const handleCancelWithNote = useCallback(async () => {
    if (isLocked || submitLockRef.current) return
    const cleanNote = scrubPromptWhitespace(cancelNoteText)
    if (!cleanNote) {
      setValidationError(msg('Vui lòng nhập lời nhắn trước khi huỷ kèm ghi chú'))
      return
    }

    submitLockRef.current = true
    setValidationError(null)
    setLocalSubmitting(true)
    const keyAtStart = requestKey

    try {
      await onCancel({
        requestId: request.request_id,
        sessionId: request.session_id,
        turnId: request.turn_id,
        idempotencyKey: request.idempotency_key,
        outcome: 'cancelled_with_note',
        note: cleanNote,
        approval_granting: false
      })
    } finally {
      if (activeKeyRef.current === keyAtStart) {
        submitLockRef.current = false
        setLocalSubmitting(false)
      }
    }
  }, [cancelNoteText, isLocked, onCancel, request.idempotency_key, request.request_id, request.session_id, request.turn_id, requestKey])

  const handleSkip = useCallback(async () => {
    if (!onSkip || isLocked || submitLockRef.current) return
    submitLockRef.current = true
    setValidationError(null)
    setLocalSubmitting(true)
    const keyAtStart = requestKey

    try {
      await onSkip({
        requestId: request.request_id,
        sessionId: request.session_id,
        turnId: request.turn_id,
        idempotencyKey: request.idempotency_key,
        outcome: 'skipped',
        answers: {},
        approval_granting: false
      })
    } finally {
      if (activeKeyRef.current === keyAtStart) {
        submitLockRef.current = false
        setLocalSubmitting(false)
      }
    }
  }, [isLocked, onSkip, request.idempotency_key, request.request_id, request.session_id, request.turn_id, requestKey])

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape' && !isLocked) {
      event.preventDefault()
      event.stopPropagation()
      void handleSilentCancel()
    }
  }, [handleSilentCancel, isLocked])

  const activeAlert = validationError ? msgText(validationError) : (error ? scrubPromptWhitespace(error) : null)
  const completedSteps = planSteps.filter((s) => s.status === 'completed').length

  return (
    <section
      className="ng-question-card"
      role="region"
      aria-label={cleanTitle}
      data-status={isSubmitting ? 'submitting' : request.status}
      data-mode={mode}
      data-approval-granting="false"
      onKeyDown={handleKeyDown}
    >
      <style>{QUESTION_FORM_CARD_CSS}</style>

      <header className="ng-question-head">
        <div className="ng-question-badges">
          <span className="ng-question-safety-badge" data-approval-granting="false">
            {tr('Phiếu hỏi làm rõ · Không cấp quyền sửa tệp')}
          </span>
          <span className="ng-question-mode-pill">{modeLabel(mode)}</span>
        </div>
        <span
          className="ng-question-status-pill"
          role="status"
          data-status={isSubmitting ? 'submitting' : request.status}
        >
          {statusLabel(request.status, isSubmitting)}
        </span>
      </header>

      <div className="ng-question-intro">
        <h3 className="ng-question-title">{cleanTitle}</h3>
        {cleanDescription && <p className="ng-question-desc">{cleanDescription}</p>}
      </div>

      {planSteps.length > 0 && (
        <div className="ng-question-plan" role="region" aria-label={tr('Tiến độ kế hoạch')}>
          <div className="ng-question-plan-head">
            <span>{tr('Tiến độ kế hoạch')}</span>
            <span>{`${completedSteps}/${planSteps.length}`}</span>
          </div>
          <ol className="ng-question-plan-list">
            {planSteps.map((step) => (
              <li key={step.id} className="ng-question-plan-item" data-step-status={step.status}>
                <span className="ng-question-plan-label">{safeDisplayText(step.label)}</span>
                <span className="ng-question-plan-state">{planStepLabel(step.status)}</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      <form className="ng-question-form" onSubmit={(e) => { void handleSubmit(e) }} noValidate>
        <div className="ng-question-fields">
          {request.fields.map((field) => {
            const uiKind = normalizeUiFieldKind(field.kind)
            const fieldTitle = `${safeDisplayText(field.label)}${field.required ? ' *' : ''}`

            if (uiKind === 'text') {
              const inputId = `${uid}-${field.id}`
              const val = typeof answers[field.id] === 'string' ? (answers[field.id] as string) : ''
              return (
                <div key={field.id} className="ng-question-field">
                  <label className="ng-question-field-label" htmlFor={inputId}>
                    {fieldTitle}
                  </label>
                  <textarea
                    id={inputId}
                    className="ng-question-textarea"
                    rows={2}
                    placeholder={field.placeholder ?? tr('Nhập câu trả lời…')}
                    value={val}
                    disabled={isLocked}
                    aria-required={field.required ? 'true' : undefined}
                    onChange={(e) => setTextAnswer(field.id, e.target.value)}
                  />
                  {val.trim() !== '' && (
                    <div className="ng-question-review" aria-label={tr('Xem lại văn bản')}>
                      <strong>{tr('Xem lại:')}</strong>
                      <span>{safeDisplayText(val.trim())}</span>
                    </div>
                  )}
                </div>
              )
            }

            if (uiKind === 'multi') {
              const selectedList = Array.isArray(answers[field.id]) ? (answers[field.id] as string[]) : []
              const options = field.options ?? []
              return (
                <fieldset key={field.id} className="ng-question-field" disabled={isLocked}>
                  <legend>{fieldTitle}</legend>
                  <div className="ng-question-options">
                    {options.map((opt) => {
                      const checked = selectedList.includes(opt.value)
                      return (
                        <label
                          key={opt.value}
                          className="ng-question-option"
                          data-disabled={isLocked ? 'true' : 'false'}
                        >
                          <input
                            type="checkbox"
                            value={opt.value}
                            checked={checked}
                            disabled={isLocked}
                            onChange={(e) => toggleMultiAnswer(field.id, opt.value, e.target.checked)}
                          />
                          <span className="ng-question-option-body">
                            <span className="ng-question-option-label">{safeDisplayText(opt.label)}</span>
                            {opt.description && (
                              <span className="ng-question-option-desc">{safeDisplayText(opt.description)}</span>
                            )}
                          </span>
                        </label>
                      )
                    })}
                  </div>
                </fieldset>
              )
            }

            const radioOptions = uiKind === 'confirm' && (!field.options || field.options.length === 0)
              ? [
                  { value: 'yes', label: field.confirmLabel ?? tr('Có, chọn phương án này') },
                  { value: 'no', label: field.denyLabel ?? tr('Không, giữ nguyên / chọn khác') }
                ]
              : (field.options ?? [])
            const selectedSingle = typeof answers[field.id] === 'string' ? (answers[field.id] as string) : ''
            const groupName = `${uid}-${request.request_id}-${field.id}`

            return (
              <fieldset key={field.id} className="ng-question-field" disabled={isLocked}>
                <legend>{fieldTitle}</legend>
                <div className="ng-question-options">
                  {radioOptions.map((opt) => (
                    <label
                      key={opt.value}
                      className="ng-question-option"
                      data-disabled={isLocked ? 'true' : 'false'}
                    >
                      <input
                        type="radio"
                        name={groupName}
                        value={opt.value}
                        checked={selectedSingle === opt.value}
                        disabled={isLocked}
                        onChange={() => setSingleAnswer(field.id, opt.value)}
                      />
                      <span className="ng-question-option-body">
                        <span className="ng-question-option-label">{safeDisplayText(opt.label)}</span>
                        {opt.description && (
                          <span className="ng-question-option-desc">{safeDisplayText(opt.description)}</span>
                        )}
                      </span>
                    </label>
                  ))}
                  {field.allowCustom && (
                    <input
                      type="text"
                      className="ng-question-input"
                      aria-label={tr('Nhập phương án khác cho {label}', { label: fieldTitle })}
                      placeholder={tr('Hoặc nhập phương án khác…')}
                      value={radioOptions.some((o) => o.value === selectedSingle) ? '' : selectedSingle}
                      disabled={isLocked}
                      onChange={(e) => setSingleAnswer(field.id, e.target.value)}
                    />
                  )}
                </div>
              </fieldset>
            )
          })}
        </div>

        {activeAlert && (
          <div role="alert" className="ng-question-alert">
            {activeAlert}
          </div>
        )}

        {cancelNoteOpen && !isLocked && (
          <div className="ng-question-note-box">
            <textarea
              className="ng-question-textarea"
              rows={2}
              aria-label={tr('Lời nhắn khi huỷ')}
              placeholder={tr('Nhập lý do để trợ lý điều chỉnh bước tiếp theo…')}
              value={cancelNoteText}
              disabled={isLocked}
              onChange={(e) => {
                setValidationError(null)
                setCancelNoteText(e.target.value)
              }}
            />
            <div className="ng-question-note-actions">
              <button
                type="button"
                disabled={isLocked}
                onClick={() => { void handleCancelWithNote() }}
              >
                {tr('Gửi lời nhắn & huỷ')}
              </button>
              <button
                type="button"
                disabled={isLocked}
                onClick={() => {
                  setCancelNoteOpen(false)
                  setCancelNoteText('')
                  setValidationError(null)
                }}
              >
                {tr('Đóng')}
              </button>
            </div>
          </div>
        )}

        <div className="ng-question-actions">
          <button
            type="submit"
            className="ng-question-btn-primary"
            disabled={isLocked}
          >
            {isSubmitting ? tr('Đang gửi…') : tr('Gửi trả lời')}
          </button>
          <button
            type="button"
            className="ng-question-btn-cancel"
            disabled={isLocked}
            onClick={() => { void handleSilentCancel() }}
          >
            {tr('Huỷ câu hỏi')}
          </button>
          <button
            type="button"
            className="ng-question-btn-note"
            disabled={isLocked}
            onClick={() => {
              setValidationError(null)
              setCancelNoteOpen((open) => !open)
            }}
          >
            {tr('Huỷ kèm lời nhắn')}
          </button>
          {onSkip && (
            <button
              type="button"
              className="ng-question-btn-skip"
              disabled={isLocked}
              onClick={() => { void handleSkip() }}
            >
              {tr('Bỏ qua')}
            </button>
          )}
        </div>
      </form>
    </section>
  )
}
