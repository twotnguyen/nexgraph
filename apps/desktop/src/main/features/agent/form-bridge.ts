import { randomUUID } from 'node:crypto'
import type { AgentMode, SessionFormMentionPayload } from '@nexgraph/contracts/agent-types'
import type {
  AgentFormAnswer,
  AgentFormField,
  AgentFormFieldKind,
  AgentFormRequest
} from '@nexgraph/contracts/m5-extensions'
import { scrubPromptWhitespace } from '@nexgraph/contracts/text-sanitize'

export const DEFAULT_FORM_TIMEOUT_MS = 5 * 60_000
const MAX_PARKED_ENTRIES = 500
const VALID_MODES: readonly AgentMode[] = ['ask', 'plan', 'edit']

export type FormFieldKindExtended = AgentFormFieldKind | 'single_choice' | 'multi_choice' | 'confirm'

export interface OpenFormFieldInput extends Omit<AgentFormField, 'kind'> {
  kind: FormFieldKindExtended
  confirmLabel?: string
  denyLabel?: string
  /** Khi runtime OpenCode `question.ts` gắn `custom: true`, cho phép câu trả lời tự do ngoài danh sách options. */
  allowCustom?: boolean
}

export interface OpenFormRequestInput {
  projectId: string
  sessionId: string
  turnId: string
  requestId?: string
  idempotencyKey?: string
  mode: AgentMode
  title: string
  description?: string
  fields: readonly OpenFormFieldInput[]
  ownerWebContentsId?: number
  timeoutMs?: number
  now?: number
}

export interface SubmitFormAnswerInput {
  projectId: string
  sessionId: string
  requestId: string
  answers: Record<string, string | string[] | boolean>
  idempotencyKey?: string
  callerWebContentsId?: number
  now?: number
}

export interface SkipFormInput {
  projectId: string
  sessionId: string
  requestId: string
  idempotencyKey?: string
  callerWebContentsId?: number
  now?: number
}

export interface CancelFormInput {
  projectId: string
  sessionId: string
  requestId: string
  note?: string
  reason?: FormCancelReason
  idempotencyKey?: string
  callerWebContentsId?: number
  now?: number
}

export type FormFailureCode =
  | 'cancelled_with_note'
  | 'validation_failed'
  | 'invalid_schema'
  | 'request_not_found'
  | 'wrong_owner'
  | 'expired'
  | 'interrupted'
  | 'ack_lost'
  | 'runtime_error'

export type FormCancelReason =
  | 'user_cancelled'
  | 'session_switched'
  | 'project_closed'
  | 'window_closed'
  | 'disposed'
  | (string & {})

/**
 * Huỷ im lặng đúng ngữ nghĩa (`CancelledError`): người dùng đóng/huỷ không kèm lời nhắn,
 * chuyển phiên hoặc đóng dự án. Kết thúc bước sạch mà không nhét lỗi giả vào model.
 */
export class FormCancelledError extends Error {
  override readonly name = 'FormCancelledError'
  readonly silent = true as const
  readonly approval_granting = false as const
  readonly code = 'cancelled_silent' as const
  readonly projectId: string
  readonly sessionId: string
  readonly requestId: string
  readonly reason: FormCancelReason

  constructor(params: {
    projectId: string
    sessionId: string
    requestId: string
    reason?: FormCancelReason
    message?: string
  }) {
    const reason = params.reason ?? 'user_cancelled'
    super(params.message ?? `Phiếu hỏi đã huỷ im lặng (${reason})`)
    this.projectId = params.projectId
    this.sessionId = params.sessionId
    this.requestId = params.requestId
    this.reason = reason
  }
}

/**
 * Lỗi thật có lý do rõ ràng (`ToolFailure`): lỗi schema, quá hạn, gián đoạn kết nối,
 * sai chủ sở hữu, validation hoặc người dùng huỷ kèm lời nhắn để model tự điều chỉnh.
 */
export class FormToolFailure extends Error {
  override readonly name = 'FormToolFailure'
  readonly silent = false as const
  readonly approval_granting = false as const
  readonly code: FormFailureCode
  readonly reason: string
  readonly note?: string
  readonly projectId?: string
  readonly sessionId?: string
  readonly requestId?: string

  constructor(params: {
    code: FormFailureCode
    reason: string
    note?: string
    projectId?: string
    sessionId?: string
    requestId?: string
  }) {
    const cleanReason = params.reason.trim() || 'Phiếu hỏi gặp lỗi không xác định'
    super(cleanReason)
    this.code = params.code
    this.reason = cleanReason
    if (params.note !== undefined) this.note = params.note
    if (params.projectId !== undefined) this.projectId = params.projectId
    if (params.sessionId !== undefined) this.sessionId = params.sessionId
    if (params.requestId !== undefined) this.requestId = params.requestId
  }
}

export function isFormCancelledError(error: unknown): error is FormCancelledError {
  return error instanceof FormCancelledError
}

export function isFormToolFailure(error: unknown): error is FormToolFailure {
  return error instanceof FormToolFailure
}

export type FormTerminalStatus = Exclude<AgentFormRequest['status'], 'pending' | 'submitting'>

export interface ParkedFormResult {
  key: string
  projectId: string
  sessionId: string
  turnId: string
  requestId: string
  idempotencyKey: string
  mode: AgentMode
  status: FormTerminalStatus
  answer: AgentFormAnswer | null
  error: FormToolFailure | FormCancelledError | null
  settledAt: number
  /** Rào bảo mật cứng: phiếu hỏi tuyệt đối không bao giờ chạm ApprovalGate hay cấp quyền ghi/lệnh. */
  approval_granting: false
  touchedApprovalGate: false
}

export interface FormSubmitOutcome {
  duplicate: boolean
  parked: true
  request: AgentFormRequest
  answer: AgentFormAnswer | null
  error: FormToolFailure | FormCancelledError | null
  mode: AgentMode
  approval_granting: false
  touchedApprovalGate: false
}

export type FormWaitOutcome =
  | {
      ok: true
      answer: AgentFormAnswer
      mode: AgentMode
      approval_granting: false
      touchedApprovalGate: false
    }
  | {
      ok: false
      error: FormToolFailure | FormCancelledError
      answer: AgentFormAnswer | null
      mode: AgentMode
      approval_granting: false
      touchedApprovalGate: false
    }

export type RuntimeFormOutcome =
  | {
      kind: 'answer'
      answer: AgentFormAnswer
      approval_granting: false
    }
  | {
      kind: 'tool_failure'
      error: FormToolFailure
      message: string
      retryableForModel: true
      approval_granting: false
    }
  | {
      kind: 'cancelled'
      error: FormCancelledError
      silent: true
      approval_granting: false
    }

export interface FormBridgeEvents {
  onRequested?: (event: {
    projectId: string
    sessionId: string
    mode: AgentMode
    ownerWebContentsId?: number
    request: AgentFormRequest
    approval_granting: false
  }) => void
  onResolved?: (event: ParkedFormResult & { ownerWebContentsId?: number; request: AgentFormRequest }) => void
}

export interface FormBridgeOptions extends FormBridgeEvents {
  defaultTimeoutMs?: number
  maxParkedEntries?: number
}

interface InternalFieldMeta {
  field: AgentFormField
  originalKind: FormFieldKindExtended
  allowCustom: boolean
}

interface PendingEntry {
  key: string
  projectId: string
  sessionId: string
  turnId: string
  mode: AgentMode
  ownerWebContentsId?: number
  request: AgentFormRequest
  fieldMetas: InternalFieldMeta[]
  timer: ReturnType<typeof setTimeout> | null
  promise: Promise<AgentFormAnswer>
  resolve: (answer: AgentFormAnswer) => void
  reject: (error: FormToolFailure | FormCancelledError) => void
}

interface ParkedRecord {
  result: ParkedFormResult
  request: AgentFormRequest
}

export function makeFormKey(projectId: string, sessionId: string, requestId: string): string {
  return JSON.stringify([projectId, sessionId, requestId])
}

function makeIdempotencyLookupKey(projectId: string, sessionId: string, idempotencyKey: string): string {
  return JSON.stringify([projectId, sessionId, idempotencyKey])
}

function cloneFormRequest(req: AgentFormRequest): AgentFormRequest {
  return {
    ...req,
    fields: req.fields.map((f) => ({
      ...f,
      ...(f.options ? { options: f.options.map((o) => ({ ...o })) } : {})
    })),
    approval_granting: false
  }
}

function cloneFormAnswer(ans: AgentFormAnswer): AgentFormAnswer {
  const answers: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(ans.answers)) {
    answers[k] = Array.isArray(v) ? [...v] : v
  }
  return {
    ...ans,
    answers,
    approval_granting: false
  }
}

function normalizeField(raw: OpenFormFieldInput): InternalFieldMeta {
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const label = typeof raw.label === 'string' ? scrubPromptWhitespace(raw.label) : ''
  if (!id || !label) {
    throw new FormToolFailure({
      code: 'invalid_schema',
      reason: 'Trường phiếu hỏi phải có id và nhãn hợp lệ'
    })
  }
  const kind = raw.kind
  let normalizedKind: AgentFormFieldKind
  if (kind === 'single_select' || kind === 'single_choice') {
    normalizedKind = 'single_select'
  } else if (kind === 'multi_select' || kind === 'multi_choice') {
    normalizedKind = 'multi_select'
  } else if (kind === 'confirm') {
    normalizedKind = 'single_select'
  } else if (kind === 'text') {
    normalizedKind = 'text'
  } else {
    throw new FormToolFailure({
      code: 'invalid_schema',
      reason: `Loại trường không được hỗ trợ: ${String(kind)}`
    })
  }

  let options = raw.options?.map((opt) => ({
    value: String(opt.value),
    label: scrubPromptWhitespace(String(opt.label)),
    ...(opt.description ? { description: scrubPromptWhitespace(String(opt.description)) } : {})
  }))

  if (kind === 'confirm' && (!options || options.length === 0)) {
    options = [
      { value: 'yes', label: scrubPromptWhitespace(raw.confirmLabel ?? 'Có, chọn phương án này') },
      { value: 'no', label: scrubPromptWhitespace(raw.denyLabel ?? 'Không chọn phương án này') }
    ]
  }

  if ((normalizedKind === 'single_select' || normalizedKind === 'multi_select') && (!options || options.length === 0)) {
    throw new FormToolFailure({
      code: 'invalid_schema',
      reason: `Trường lựa chọn "${id}" thiếu danh sách options`
    })
  }

  const field: AgentFormField = {
    id,
    label,
    kind: normalizedKind,
    ...(raw.required !== undefined ? { required: Boolean(raw.required) } : {}),
    ...(options ? { options } : {}),
    ...(raw.placeholder ? { placeholder: scrubPromptWhitespace(raw.placeholder) } : {}),
    ...(raw.allowCustom ? { allowCustom: true } : {})
  }
  return { field, originalKind: kind, allowCustom: Boolean(raw.allowCustom) }
}

/**
 * Chuẩn hoá payload `forms.ask` / `question.ts` từ runtime OpenCode 2.6.7 sang `OpenFormRequestInput`.
 * Từ chối nếu sai định dạng hoặc thiếu trường bắt buộc; tuyệt đối gắn `approval_granting: false`.
 */
export function normalizeRuntimeFormRequest(
  raw: unknown,
  ctx: { projectId: string; sessionId: string; turnId: string; mode: AgentMode; ownerWebContentsId?: number }
): OpenFormRequestInput {
  if (!raw || typeof raw !== 'object') {
    throw new FormToolFailure({
      code: 'invalid_schema',
      reason: 'Payload phiếu hỏi từ runtime không hợp lệ',
      projectId: ctx.projectId,
      sessionId: ctx.sessionId
    })
  }
  const obj = raw as Record<string, unknown>
  const props = obj.properties && typeof obj.properties === 'object' ? (obj.properties as Record<string, unknown>) : obj
  const requestId = typeof props.requestId === 'string'
    ? props.requestId.trim()
    : typeof props.request_id === 'string'
      ? props.request_id.trim()
      : typeof props.id === 'string'
        ? props.id.trim()
        : ''
  const title = typeof props.title === 'string' ? scrubPromptWhitespace(props.title) : ''
  const description = typeof props.description === 'string' ? scrubPromptWhitespace(props.description) : undefined
  const rawFields = Array.isArray(props.fields) ? props.fields : Array.isArray(props.questions) ? props.questions : null

  if (!title || !rawFields || rawFields.length === 0) {
    throw new FormToolFailure({
      code: 'invalid_schema',
      reason: 'Phiếu hỏi runtime thiếu tiêu đề hoặc danh sách câu hỏi',
      projectId: ctx.projectId,
      sessionId: ctx.sessionId,
      ...(requestId ? { requestId } : {})
    })
  }

  const fields: OpenFormFieldInput[] = rawFields.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new FormToolFailure({
        code: 'invalid_schema',
        reason: `Câu hỏi thứ ${idx + 1} không phải đối tượng hợp lệ`,
        projectId: ctx.projectId,
        sessionId: ctx.sessionId,
        ...(requestId ? { requestId } : {})
      })
    }
    const f = item as Record<string, unknown>
    const options = Array.isArray(f.options)
      ? f.options
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
          .map((o) => ({
            value: typeof o.value === 'string' ? o.value : typeof o.id === 'string' ? o.id : String(o.label ?? ''),
            label: typeof o.label === 'string' ? o.label : String(o.value ?? ''),
            ...(typeof o.description === 'string' ? { description: o.description } : {})
          }))
      : undefined
    const rawKindOrType = typeof f.kind === 'string' ? f.kind : typeof f.type === 'string' ? f.type : 'text'
    let kind: FormFieldKindExtended
    if (rawKindOrType === 'multiselect') {
      kind = 'multi_select'
    } else if (rawKindOrType === 'string') {
      kind = options && options.length > 0 ? 'single_select' : 'text'
    } else {
      kind = rawKindOrType as FormFieldKindExtended
    }
    const rawId = typeof f.key === 'string' && f.key.trim()
      ? f.key.trim()
      : typeof f.id === 'string' && f.id.trim()
        ? f.id.trim()
        : `q_${idx + 1}`
    const titleStr = typeof f.title === 'string' ? f.title.trim() : ''
    const descStr = typeof f.description === 'string' ? f.description.trim() : ''
    const rawLabel = typeof f.label === 'string' && f.label.trim()
      ? f.label.trim()
      : typeof f.question === 'string' && f.question.trim()
        ? f.question.trim()
        : titleStr && descStr && titleStr !== descStr
          ? `${titleStr}: ${descStr}`
          : descStr || titleStr
    return {
      id: rawId,
      label: rawLabel,
      kind,
      ...(f.required !== undefined ? { required: Boolean(f.required) } : {}),
      ...(options ? { options } : {}),
      ...(typeof f.placeholder === 'string' ? { placeholder: f.placeholder } : {}),
      ...(f.custom === true ? { allowCustom: true } : {})
    }
  })

  return {
    projectId: ctx.projectId,
    sessionId: ctx.sessionId,
    turnId: ctx.turnId,
    ...(requestId ? { requestId } : {}),
    mode: ctx.mode,
    title,
    ...(description ? { description } : {}),
    fields,
    ...(ctx.ownerWebContentsId !== undefined ? { ownerWebContentsId: ctx.ownerWebContentsId } : {})
  }
}

export function mapFormOutcomeForRuntime(outcome: AgentFormAnswer | FormToolFailure | FormCancelledError): RuntimeFormOutcome {
  if (isFormCancelledError(outcome)) {
    return {
      kind: 'cancelled',
      error: outcome,
      silent: true,
      approval_granting: false
    }
  }
  if (isFormToolFailure(outcome)) {
    return {
      kind: 'tool_failure',
      error: outcome,
      message: outcome.reason,
      retryableForModel: true,
      approval_granting: false
    }
  }
  return {
    kind: 'answer',
    answer: cloneFormAnswer(outcome),
    approval_granting: false
  }
}

/**
 * Cầu nối quản lý vòng đời phiếu hỏi cấu trúc (`@session.form`) theo `(projectId, sessionId, requestId)`:
 * - Hoạt động trên cả 3 chế độ Ask / Plan / Edit.
 * - Phân tách rạch ròi `FormToolFailure` (lỗi thật có lý do rõ ràng) vs `FormCancelledError` (huỷ im lặng).
 * - Chống double-submit bằng cơ chế `park` lũy đẳng theo `(projectId, sessionId, requestId)` & `idempotencyKey`.
 * - Bảo vệ tuyệt đối `approval_granting: false`: KHÔNG BAO GIỜ chạm `ApprovalGate`, cấp quyền sửa tệp hay chạy lệnh.
 */
export class FormBridge {
  private readonly pending = new Map<string, PendingEntry>()
  private readonly parked = new Map<string, ParkedRecord>()
  private readonly idempotencyLookup = new Map<string, string>()
  private readonly defaultTimeoutMs: number
  private readonly maxParkedEntries: number
  private readonly events: FormBridgeEvents

  constructor(options: FormBridgeOptions = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_FORM_TIMEOUT_MS
    this.maxParkedEntries = Math.max(10, options.maxParkedEntries ?? MAX_PARKED_ENTRIES)
    this.events = {
      onRequested: options.onRequested,
      onResolved: options.onResolved
    }
  }

  /**
   * Mở (hoặc trả về bản đang chờ / đã `park`) cho một yêu cầu phiếu hỏi.
   * Trả về `request` và `promise` (resolve ra `AgentFormAnswer` hoặc reject với `FormToolFailure` / `FormCancelledError`).
   */
  openRequest(input: OpenFormRequestInput): {
    request: AgentFormRequest
    promise: Promise<AgentFormAnswer>
    waitOutcome: () => Promise<FormWaitOutcome>
    duplicate: boolean
  } {
    const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : ''
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    const turnId = typeof input.turnId === 'string' ? input.turnId.trim() : ''
    const requestId = (typeof input.requestId === 'string' ? input.requestId.trim() : '') || randomUUID()

    if (!projectId || !sessionId || !turnId) {
      throw new FormToolFailure({
        code: 'invalid_schema',
        reason: 'Thiếu projectId, sessionId hoặc turnId cho phiếu hỏi',
        projectId: projectId || undefined,
        sessionId: sessionId || undefined,
        requestId
      })
    }
    if (!VALID_MODES.includes(input.mode)) {
      throw new FormToolFailure({
        code: 'invalid_schema',
        reason: `Chế độ agent không hợp lệ: ${String(input.mode)}`,
        projectId,
        sessionId,
        requestId
      })
    }

    const key = makeFormKey(projectId, sessionId, requestId)
    const idempotencyKey = (typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '')
      || `${projectId}:${sessionId}:${turnId}:${requestId}`

    const existingParked = this.findParked(projectId, sessionId, requestId, idempotencyKey)
    if (existingParked) {
      const promise = this.settledPromiseFromParked(existingParked.result)
      return {
        request: cloneFormRequest(existingParked.request),
        promise,
        waitOutcome: () => this.outcomeFromPromise(promise, existingParked.result.mode, existingParked.result.answer),
        duplicate: true
      }
    }

    const existingPending = this.pending.get(key)
    if (existingPending) {
      return {
        request: cloneFormRequest(existingPending.request),
        promise: existingPending.promise,
        waitOutcome: () => this.outcomeFromPromise(existingPending.promise, existingPending.mode, null),
        duplicate: true
      }
    }

    const cleanTitle = typeof input.title === 'string' ? scrubPromptWhitespace(input.title) : ''
    if (!cleanTitle) {
      throw new FormToolFailure({
        code: 'invalid_schema',
        reason: 'Phiếu hỏi thiếu tiêu đề',
        projectId,
        sessionId,
        requestId
      })
    }
    if (!Array.isArray(input.fields) || input.fields.length === 0) {
      throw new FormToolFailure({
        code: 'invalid_schema',
        reason: 'Phiếu hỏi phải có ít nhất một trường câu hỏi',
        projectId,
        sessionId,
        requestId
      })
    }

    const fieldMetas = input.fields.map(normalizeField)
    const seenIds = new Set<string>()
    for (const { field } of fieldMetas) {
      if (seenIds.has(field.id)) {
        throw new FormToolFailure({
          code: 'invalid_schema',
          reason: `Trùng id trường câu hỏi: ${field.id}`,
          projectId,
          sessionId,
          requestId
        })
      }
      seenIds.add(field.id)
    }

    const cleanDesc = typeof input.description === 'string' ? scrubPromptWhitespace(input.description) : ''
    const request: AgentFormRequest = {
      request_id: requestId,
      session_id: sessionId,
      turn_id: turnId,
      idempotency_key: idempotencyKey,
      title: cleanTitle,
      ...(cleanDesc ? { description: cleanDesc } : {}),
      fields: fieldMetas.map((m) => m.field),
      status: 'pending',
      approval_granting: false
    }

    let resolve!: (answer: AgentFormAnswer) => void
    let reject!: (error: FormToolFailure | FormCancelledError) => void
    const promise = new Promise<AgentFormAnswer>((res, rej) => {
      resolve = res
      reject = rej
    })
    // Gắn catch rỗng nội bộ để tránh UnhandledRejection giả khi caller huỷ trước lúc await.
    promise.catch(() => {})

    const timeoutMs = input.timeoutMs !== undefined ? input.timeoutMs : this.defaultTimeoutMs
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          this.expire(projectId, sessionId, requestId)
        }, timeoutMs)
      : null

    const entry: PendingEntry = {
      key,
      projectId,
      sessionId,
      turnId,
      mode: input.mode,
      ...(input.ownerWebContentsId !== undefined ? { ownerWebContentsId: input.ownerWebContentsId } : {}),
      request,
      fieldMetas,
      timer,
      promise,
      resolve,
      reject
    }
    this.pending.set(key, entry)
    this.idempotencyLookup.set(makeIdempotencyLookupKey(projectId, sessionId, idempotencyKey), key)

    this.events.onRequested?.({
      projectId,
      sessionId,
      mode: input.mode,
      ...(input.ownerWebContentsId !== undefined ? { ownerWebContentsId: input.ownerWebContentsId } : {}),
      request: cloneFormRequest(request),
      approval_granting: false
    })

    return {
      request: cloneFormRequest(request),
      promise,
      waitOutcome: () => this.outcomeFromPromise(promise, entry.mode, null),
      duplicate: false
    }
  }

  /**
   * Trả lời phiếu hỏi. Gửi trùng `requestId` (hoặc `idempotencyKey`) đã giải quyết sẽ trả lại
   * đúng kết quả đã `park` (`duplicate: true`) mà không phát sự kiện trùng hoặc báo lỗi trạng thái.
   */
  submitAnswer(input: SubmitFormAnswerInput): FormSubmitOutcome {
    const key = makeFormKey(input.projectId, input.sessionId, input.requestId)
    const parked = this.findParked(input.projectId, input.sessionId, input.requestId, input.idempotencyKey)
    if (parked) {
      return this.toDuplicateOutcome(parked)
    }

    const entry = this.pending.get(key)
    if (!entry) {
      throw new FormToolFailure({
        code: 'request_not_found',
        reason: 'Không tìm thấy phiếu hỏi đang chờ trong phiên hiện tại',
        projectId: input.projectId,
        sessionId: input.sessionId,
        requestId: input.requestId
      })
    }

    this.assertOwner(entry, input.callerWebContentsId)
    this.assertIdempotencyKey(entry, input.idempotencyKey)

    entry.request.status = 'submitting'
    let sanitizedAnswers: Record<string, string | string[]>
    try {
      sanitizedAnswers = this.validateAndSanitizeAnswers(entry, input.answers)
    } catch (error) {
      entry.request.status = 'pending'
      throw error
    }

    const answer: AgentFormAnswer = {
      request_id: entry.request.request_id,
      session_id: entry.request.session_id,
      turn_id: entry.request.turn_id,
      idempotency_key: entry.request.idempotency_key,
      outcome: 'answered',
      answers: sanitizedAnswers,
      approval_granting: false
    }

    return this.parkAndSettle(entry, {
      status: 'answered',
      answer,
      error: null,
      now: input.now
    })
  }

  /** Bỏ qua phiếu hỏi (lũy đẳng nếu đã giải quyết). */
  skip(input: SkipFormInput): FormSubmitOutcome {
    const parked = this.findParked(input.projectId, input.sessionId, input.requestId, input.idempotencyKey)
    if (parked) {
      return this.toDuplicateOutcome(parked)
    }

    const entry = this.requirePending(input.projectId, input.sessionId, input.requestId)
    this.assertOwner(entry, input.callerWebContentsId)
    this.assertIdempotencyKey(entry, input.idempotencyKey)

    const answer: AgentFormAnswer = {
      request_id: entry.request.request_id,
      session_id: entry.request.session_id,
      turn_id: entry.request.turn_id,
      idempotency_key: entry.request.idempotency_key,
      outcome: 'skipped',
      answers: {},
      approval_granting: false
    }

    return this.parkAndSettle(entry, {
      status: 'skipped',
      answer,
      error: null,
      now: input.now
    })
  }

  /**
   * Huỷ phiếu hỏi:
   * - Có `note` (sau khi làm sạch khác rỗng): `cancelled_with_note` + `FormToolFailure` để model tự điều chỉnh.
   * - Không có `note`: `cancelled_silent` + `FormCancelledError` im lặng đúng ngữ nghĩa.
   * - Gửi trùng trả lại kết quả đã `park` (`duplicate: true`).
   */
  cancel(input: CancelFormInput): FormSubmitOutcome {
    const parked = this.findParked(input.projectId, input.sessionId, input.requestId, input.idempotencyKey)
    if (parked) {
      return this.toDuplicateOutcome(parked)
    }

    const entry = this.requirePending(input.projectId, input.sessionId, input.requestId)
    this.assertOwner(entry, input.callerWebContentsId)
    this.assertIdempotencyKey(entry, input.idempotencyKey)

    const cleanNote = typeof input.note === 'string' ? scrubPromptWhitespace(input.note) : ''
    if (cleanNote) {
      const answer: AgentFormAnswer = {
        request_id: entry.request.request_id,
        session_id: entry.request.session_id,
        turn_id: entry.request.turn_id,
        idempotency_key: entry.request.idempotency_key,
        outcome: 'cancelled_with_note',
        answers: {},
        note: cleanNote,
        approval_granting: false
      }
      const error = new FormToolFailure({
        code: 'cancelled_with_note',
        reason: cleanNote,
        note: cleanNote,
        projectId: entry.projectId,
        sessionId: entry.sessionId,
        requestId: entry.request.request_id
      })
      return this.parkAndSettle(entry, {
        status: 'cancelled_with_note',
        answer,
        error,
        now: input.now
      })
    }

    const answer: AgentFormAnswer = {
      request_id: entry.request.request_id,
      session_id: entry.request.session_id,
      turn_id: entry.request.turn_id,
      idempotency_key: entry.request.idempotency_key,
      outcome: 'cancelled_silent',
      answers: {},
      approval_granting: false
    }
    const error = new FormCancelledError({
      projectId: entry.projectId,
      sessionId: entry.sessionId,
      requestId: entry.request.request_id,
      reason: input.reason ?? 'user_cancelled'
    })
    return this.parkAndSettle(entry, {
      status: 'cancelled_silent',
      answer,
      error,
      now: input.now
    })
  }

  /** Đánh dấu phiếu hỏi hết hạn chờ (lỗi thật `FormToolFailure` với lý do rõ ràng). */
  expire(projectId: string, sessionId: string, requestId: string, now = Date.now()): FormSubmitOutcome | null {
    const parked = this.findParked(projectId, sessionId, requestId)
    if (parked) return this.toDuplicateOutcome(parked)
    const entry = this.pending.get(makeFormKey(projectId, sessionId, requestId))
    if (!entry) return null
    const error = new FormToolFailure({
      code: 'expired',
      reason: 'Phiếu hỏi đã hết thời gian chờ phản hồi',
      projectId,
      sessionId,
      requestId
    })
    return this.parkAndSettle(entry, { status: 'expired', answer: null, error, now })
  }

  /** Đánh dấu gián đoạn kết nối / mất ACK (lỗi thật `FormToolFailure` với lý do rõ ràng). */
  fail(
    projectId: string,
    sessionId: string,
    requestId: string,
    params: { code?: Exclude<FormFailureCode, 'cancelled_with_note'>; reason: string; now?: number }
  ): FormSubmitOutcome {
    const parked = this.findParked(projectId, sessionId, requestId)
    if (parked) return this.toDuplicateOutcome(parked)
    const entry = this.requirePending(projectId, sessionId, requestId)
    const cleanReason = scrubPromptWhitespace(params.reason) || 'Mất kết nối runtime khi chờ phản hồi phiếu hỏi'
    const error = new FormToolFailure({
      code: params.code ?? 'interrupted',
      reason: cleanReason,
      projectId,
      sessionId,
      requestId
    })
    return this.parkAndSettle(entry, {
      status: params.code === 'expired' ? 'expired' : 'interrupted',
      answer: null,
      error,
      now: params.now
    })
  }

  /** Huỷ im lặng toàn bộ phiếu hỏi đang chờ của một phiên (chuyển phiên / đóng nhánh). */
  cancelAllForSession(
    projectId: string,
    sessionId: string,
    reason: FormCancelReason = 'session_switched',
    now = Date.now()
  ): { cancelledRequestIds: string[]; count: number } {
    const targets = [...this.pending.values()].filter(
      (entry) => entry.projectId === projectId && entry.sessionId === sessionId
    )
    const cancelledRequestIds: string[] = []
    for (const entry of targets) {
      this.cancel({
        projectId,
        sessionId,
        requestId: entry.request.request_id,
        reason,
        now
      })
      cancelledRequestIds.push(entry.request.request_id)
    }
    return { cancelledRequestIds, count: cancelledRequestIds.length }
  }

  /** Huỷ im lặng toàn bộ phiếu hỏi đang chờ của một dự án (đóng dự án / đóng cửa sổ). */
  cancelForProject(
    projectId: string,
    reason: FormCancelReason = 'project_closed',
    now = Date.now()
  ): { cancelledRequestIds: string[]; count: number } {
    const targets = [...this.pending.values()].filter((entry) => entry.projectId === projectId)
    const cancelledRequestIds: string[] = []
    for (const entry of targets) {
      this.cancel({
        projectId,
        sessionId: entry.sessionId,
        requestId: entry.request.request_id,
        reason,
        now
      })
      cancelledRequestIds.push(entry.request.request_id)
    }
    return { cancelledRequestIds, count: cancelledRequestIds.length }
  }

  getPendingForSession(projectId: string, sessionId: string): AgentFormRequest[] {
    const list: AgentFormRequest[] = []
    for (const entry of this.pending.values()) {
      if (entry.projectId === projectId && entry.sessionId === sessionId) {
        list.push(cloneFormRequest(entry.request))
      }
    }
    return list
  }

  getRequest(projectId: string, sessionId: string, requestId: string): AgentFormRequest | null {
    const key = makeFormKey(projectId, sessionId, requestId)
    const pending = this.pending.get(key)
    if (pending) return cloneFormRequest(pending.request)
    const parked = this.parked.get(key)
    return parked ? cloneFormRequest(parked.request) : null
  }

  getParked(projectId: string, sessionId: string, requestId: string): ParkedFormResult | null {
    const record = this.findParked(projectId, sessionId, requestId)
    if (!record) return null
    return {
      ...record.result,
      answer: record.result.answer ? cloneFormAnswer(record.result.answer) : null
    }
  }

  pendingCount(projectId?: string, sessionId?: string): number {
    if (!projectId && !sessionId) return this.pending.size
    let count = 0
    for (const entry of this.pending.values()) {
      if (projectId && entry.projectId !== projectId) continue
      if (sessionId && entry.sessionId !== sessionId) continue
      count += 1
    }
    return count
  }

  /** Tạo payload `@session.form` chỉ đọc, tuyệt đối không cấp quyền duyệt ghi. */
  buildMentionPayload(projectId: string, sessionId: string, requestId: string): SessionFormMentionPayload {
    const key = makeFormKey(projectId, sessionId, requestId)
    const pending = this.pending.get(key)
    if (pending) {
      return {
        mention: '@session.form',
        readOnly: true,
        approval_granting: false,
        request: cloneFormRequest(pending.request),
        answer: null
      }
    }
    const parked = this.parked.get(key)
    return {
      mention: '@session.form',
      readOnly: true,
      approval_granting: false,
      request: parked ? cloneFormRequest(parked.request) : null,
      answer: parked?.result.answer ? cloneFormAnswer(parked.result.answer) : null
    }
  }

  dispose(): void {
    for (const entry of [...this.pending.values()]) {
      this.cancel({
        projectId: entry.projectId,
        sessionId: entry.sessionId,
        requestId: entry.request.request_id,
        reason: 'disposed'
      })
    }
  }

  private requirePending(projectId: string, sessionId: string, requestId: string): PendingEntry {
    const entry = this.pending.get(makeFormKey(projectId, sessionId, requestId))
    if (!entry) {
      throw new FormToolFailure({
        code: 'request_not_found',
        reason: 'Không tìm thấy phiếu hỏi đang chờ trong phiên hiện tại',
        projectId,
        sessionId,
        requestId
      })
    }
    return entry
  }

  private assertOwner(entry: PendingEntry, callerWebContentsId?: number): void {
    if (
      entry.ownerWebContentsId !== undefined &&
      callerWebContentsId !== undefined &&
      entry.ownerWebContentsId !== callerWebContentsId
    ) {
      throw new FormToolFailure({
        code: 'wrong_owner',
        reason: 'Cửa sổ gọi không phải chủ sở hữu của phiếu hỏi này',
        projectId: entry.projectId,
        sessionId: entry.sessionId,
        requestId: entry.request.request_id
      })
    }
  }

  private assertIdempotencyKey(entry: PendingEntry, idempotencyKey?: string): void {
    if (idempotencyKey !== undefined && idempotencyKey.trim() !== entry.request.idempotency_key) {
      throw new FormToolFailure({
        code: 'validation_failed',
        reason: 'Khoá idempotency không khớp phiếu hỏi',
        projectId: entry.projectId,
        sessionId: entry.sessionId,
        requestId: entry.request.request_id
      })
    }
  }

  private validateAndSanitizeAnswers(
    entry: PendingEntry,
    rawAnswers: Record<string, string | string[] | boolean>
  ): Record<string, string | string[]> {
    if (!rawAnswers || typeof rawAnswers !== 'object') {
      throw new FormToolFailure({
        code: 'validation_failed',
        reason: 'Dữ liệu câu trả lời không hợp lệ',
        projectId: entry.projectId,
        sessionId: entry.sessionId,
        requestId: entry.request.request_id
      })
    }

    const sanitized: Record<string, string | string[]> = {}
    const missingLabels: string[] = []

    for (const meta of entry.fieldMetas) {
      const { field, originalKind } = meta
      const rawValue = rawAnswers[field.id]

      if (field.kind === 'multi_select') {
        const list = Array.isArray(rawValue)
          ? rawValue.map((item) => scrubPromptWhitespace(String(item))).filter(Boolean)
          : typeof rawValue === 'string' && scrubPromptWhitespace(rawValue)
            ? [scrubPromptWhitespace(rawValue)]
            : []
        const deduped = [...new Set(list)]
        if (!meta.allowCustom && field.options && field.options.length > 0) {
          const allowed = new Set(field.options.map((o) => o.value))
          for (const val of deduped) {
            if (!allowed.has(val)) {
              throw new FormToolFailure({
                code: 'validation_failed',
                reason: `Lựa chọn không hợp lệ cho "${field.label}": ${val}`,
                projectId: entry.projectId,
                sessionId: entry.sessionId,
                requestId: entry.request.request_id
              })
            }
          }
        }
        if (field.required && deduped.length === 0) {
          missingLabels.push(field.label)
        } else if (deduped.length > 0) {
          sanitized[field.id] = deduped
        }
        continue
      }

      if (originalKind === 'confirm' && typeof rawValue === 'boolean') {
        sanitized[field.id] = rawValue ? 'yes' : 'no'
        continue
      }

      const strValue = typeof rawValue === 'string' ? scrubPromptWhitespace(rawValue) : ''
      if (!meta.allowCustom && field.kind === 'single_select' && strValue && field.options && field.options.length > 0) {
        const allowed = new Set(field.options.map((o) => o.value))
        if (!allowed.has(strValue)) {
          throw new FormToolFailure({
            code: 'validation_failed',
            reason: `Lựa chọn không hợp lệ cho "${field.label}": ${strValue}`,
            projectId: entry.projectId,
            sessionId: entry.sessionId,
            requestId: entry.request.request_id
          })
        }
      }

      if (field.required && !strValue) {
        missingLabels.push(field.label)
      } else if (strValue) {
        sanitized[field.id] = strValue
      }
    }

    if (missingLabels.length > 0) {
      throw new FormToolFailure({
        code: 'validation_failed',
        reason: `Vui lòng điền đủ các mục bắt buộc: ${missingLabels.join(', ')}`,
        projectId: entry.projectId,
        sessionId: entry.sessionId,
        requestId: entry.request.request_id
      })
    }

    return sanitized
  }

  private findParked(
    projectId: string,
    sessionId: string,
    requestId: string,
    idempotencyKey?: string
  ): ParkedRecord | null {
    const direct = this.parked.get(makeFormKey(projectId, sessionId, requestId))
    if (direct) return direct
    if (idempotencyKey) {
      const mappedKey = this.idempotencyLookup.get(makeIdempotencyLookupKey(projectId, sessionId, idempotencyKey.trim()))
      if (mappedKey) {
        const byIdem = this.parked.get(mappedKey)
        if (byIdem) return byIdem
      }
    }
    return null
  }

  private toDuplicateOutcome(record: ParkedRecord): FormSubmitOutcome {
    return {
      duplicate: true,
      parked: true,
      request: cloneFormRequest(record.request),
      answer: record.result.answer ? cloneFormAnswer(record.result.answer) : null,
      error: record.result.error,
      mode: record.result.mode,
      approval_granting: false,
      touchedApprovalGate: false
    }
  }

  private settledPromiseFromParked(result: ParkedFormResult): Promise<AgentFormAnswer> {
    if (result.error) {
      const p = Promise.reject(result.error)
      p.catch(() => {})
      return p
    }
    if (result.answer) {
      return Promise.resolve(cloneFormAnswer(result.answer))
    }
    const fallbackErr = new FormToolFailure({
      code: 'runtime_error',
      reason: 'Phiếu hỏi đã kết thúc không có dữ liệu trả lời',
      projectId: result.projectId,
      sessionId: result.sessionId,
      requestId: result.requestId
    })
    const p = Promise.reject(fallbackErr)
    p.catch(() => {})
    return p
  }

  private async outcomeFromPromise(
    promise: Promise<AgentFormAnswer>,
    mode: AgentMode,
    _fallbackAnswer: AgentFormAnswer | null
  ): Promise<FormWaitOutcome> {
    try {
      const answer = await promise
      return {
        ok: true,
        answer,
        mode,
        approval_granting: false,
        touchedApprovalGate: false
      }
    } catch (err) {
      const typedError = isFormCancelledError(err) || isFormToolFailure(err)
        ? err
        : new FormToolFailure({ code: 'runtime_error', reason: err instanceof Error ? err.message : String(err) })
      return {
        ok: false,
        error: typedError,
        answer: null,
        mode,
        approval_granting: false,
        touchedApprovalGate: false
      }
    }
  }

  private parkAndSettle(
    entry: PendingEntry,
    outcome: {
      status: FormTerminalStatus
      answer: AgentFormAnswer | null
      error: FormToolFailure | FormCancelledError | null
      now?: number
    }
  ): FormSubmitOutcome {
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    this.pending.delete(entry.key)
    entry.request.status = outcome.status

    const parkedResult: ParkedFormResult = {
      key: entry.key,
      projectId: entry.projectId,
      sessionId: entry.sessionId,
      turnId: entry.turnId,
      requestId: entry.request.request_id,
      idempotencyKey: entry.request.idempotency_key,
      mode: entry.mode,
      status: outcome.status,
      answer: outcome.answer ? cloneFormAnswer(outcome.answer) : null,
      error: outcome.error,
      settledAt: outcome.now ?? Date.now(),
      approval_granting: false,
      touchedApprovalGate: false
    }

    const requestSnapshot = cloneFormRequest(entry.request)
    this.parked.set(entry.key, { result: parkedResult, request: requestSnapshot })
    while (this.parked.size > this.maxParkedEntries) {
      const oldestKey = this.parked.keys().next().value
      if (oldestKey === undefined) break
      const evicted = this.parked.get(oldestKey)
      this.parked.delete(oldestKey)
      if (evicted) {
        this.idempotencyLookup.delete(
          makeIdempotencyLookupKey(evicted.result.projectId, evicted.result.sessionId, evicted.result.idempotencyKey)
        )
      }
    }

    this.events.onResolved?.({
      ...parkedResult,
      ...(entry.ownerWebContentsId !== undefined ? { ownerWebContentsId: entry.ownerWebContentsId } : {}),
      answer: parkedResult.answer ? cloneFormAnswer(parkedResult.answer) : null,
      request: cloneFormRequest(requestSnapshot)
    })

    if (outcome.error) {
      entry.reject(outcome.error)
    } else if (outcome.answer) {
      entry.resolve(cloneFormAnswer(outcome.answer))
    }

    return {
      duplicate: false,
      parked: true,
      request: cloneFormRequest(requestSnapshot),
      answer: parkedResult.answer ? cloneFormAnswer(parkedResult.answer) : null,
      error: parkedResult.error,
      mode: entry.mode,
      approval_granting: false,
      touchedApprovalGate: false
    }
  }
}
