import { readFileSync, existsSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { FileContent } from '@nexgraph/contracts/api'
import type { ApprovalDecision, ApprovalRequest, CommandApprovalRequest, FileApprovalRequest, WebApprovalRequest } from '@nexgraph/contracts/agent-types'
import { FsError, readProjectFile as readProjectContent } from '../../../platform/project-fs'
import type { ApprovalGate } from '../approval'
import type { CheckpointStore } from '../checkpoints'
import type { ProviderFailure } from '../session'
import type { AgentMessage, AgentSession, AgentSessionEvent, AgentSessionPromptOptions, ContextUsage } from '../types'
import type { NexPermissionRule, NexPromptFile, NexSessionInfo } from './client'
import { NEX_PROVIDER_ID } from './config'

/** Tối thiểu của client HTTP mà adapter cần; test truyền bản giả. */
export type NexSessionClient = {
  createSession(input: { title?: string; model: { providerID: string; id: string }; permissions?: NexPermissionRule[] }): Promise<{ id: string }>
  getSession?(sessionId: string): Promise<NexSessionInfo>
  forkSession?(sessionId: string, input?: { before?: string }): Promise<{ id: string }>
  patchSession?(sessionId: string, body: { title?: string; permissions?: NexPermissionRule[]; archived?: boolean }): Promise<void>
  messages?(sessionId: string, query?: { limit?: number; order?: 'asc' | 'desc'; type?: string; cursor?: string }): Promise<unknown[]>
  prompt(sessionId: string, text: string, files?: NexPromptFile[]): Promise<void>
  interrupt(sessionId: string): Promise<void>
  setModel(sessionId: string, model: { providerID: string; id: string }): Promise<void>
  /** `message` kèm `reject` được OpenCode chuyển cho model thành phản hồi (Permission.CorrectedError). */
  replyPermission(sessionId: string, requestId: string, decision: 'once' | 'reject', message?: string): Promise<void>
  subscribe(listener: (event: { type: string; data?: Record<string, unknown> }) => void): () => void
}

type Listener = (event: AgentSessionEvent) => void
type StopReason = 'stop' | 'aborted' | 'error'

export type NexSessionOptions = {
  root: string
  client: NexSessionClient
  model: { provider: string; id: string }
  /** Provider bên trong sidecar (mặc định `nexgraph`; tài khoản đã đăng nhập dùng id integration). */
  providerId?: string
  /** Hộp duyệt hiện có của app (ApprovalGate); vắng thì mọi yêu cầu sửa/lệnh bị từ chối. */
  gate?: Pick<ApprovalGate, 'request'>
  /** Chế độ Hỏi/Lập kế hoạch: chỉ đọc, không hỏi duyệt ghi/lệnh. */
  isEdit?: () => boolean
  readFile?: (path: string) => string
  writeFile?: (path: string, content: string) => void
  /** Dừng tiến trình Nex khi phiên bị bỏ (chuyển phiên, đóng dự án, thoát app). */
  stopSidecar?: () => Promise<void> | void
  /** Sidecar chết/khởi động lại: phiên bỏ id cũ, lượt đang chạy kết thúc bằng lỗi rõ ràng. */
  watchSidecar?: (listener: () => void) => () => void
  /** Lỗi app phát hiện trước khi gửi (AgentService dùng để hiện mã/câu chính xác). */
  onProviderFailure?: (failure: ProviderFailure) => void
  /** Gọi khi Nex bước sang một lượt mô hình mới (đếm `task.turns` và kiểm giới hạn maxTurns/maxTokens). */
  onTurn?: () => void
  /** Thời gian im lặng tối đa (ms) giữa các sự kiện SSE trước khi coi luồng bị treo (mặc định 90 s; tạm dừng khi chờ người dùng duyệt). */
  idleTimeoutMs?: number
  /** Số lần thử lại liên tiếp tối đa khi provider lỗi mạng/tạm thời trước khi cắt phiên (mặc định 2, khớp Pi). */
  maxRetries?: number
  /** Kho checkpoint của tác vụ đang chạy để ghi lại tệp đã duyệt sửa bởi Nex. */
  getCheckpoints?: () => Pick<CheckpointStore, 'recordExternalWrite'> | null
  /** Kiểm tra tệp chưa có bản nháp chưa lưu trong trình soạn thảo trước khi cho duyệt sửa. */
  assertEditable?: (path: string) => void
  /** Gọi sau khi đã ghi checkpoint để AgentService cập nhật `task.checkpointIds`. */
  onCheckpoint?: () => void
  /** ID phiên OpenCode đã lưu trong SessionStore để tiếp tục đúng phiên bền vững trong opencode.db. */
  initialOcId?: string | null
  /** ID phiên OpenCode gốc cần tách nhánh (`POST /api/session/:id/fork`) ở lần chạy đầu. */
  forkFromOcId?: string | null
  /** Gọi khi có ID phiên OpenCode mới (tạo mới hoặc fork) để SessionStore lưu bền vững. */
  onOcId?: (ocId: string) => void
  /** Lịch sử hội thoại JSONL để phát lại làm ngữ cảnh nếu phiên OpenCode không còn (404) hoặc là phiên Pi cũ. */
  replayHistory?: () => { role: 'user' | 'assistant'; text: string }[]
}

/** Lý do ApprovalGate trả khi người dùng bấm Từ chối: giữ DeclinedError của OpenCode, không gửi phản hồi. */
const USER_DECLINED = 'Người dùng từ chối thao tác này'
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const asString = (value: unknown): string => typeof value === 'string' ? value : ''
const errorText = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (isObject(value)) return typeof value.message === 'string' ? value.message : JSON.stringify(value)
  return String(value ?? '')
}

/**
 * Áp unified diff (dạng `git diff`/`Index:` của OpenCode) lên nội dung hiện tại để dựng bản xem trước.
 * Trả null khi không áp được (không đoán bừa nội dung tệp cho hộp duyệt).
 */
export function applyUnifiedPatch(before: string, diff: string): string | null {
  const normalized = diff.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const hunks: Hunk[] = []
  for (let index = 0; index < lines.length; index++) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[index])
    if (!match) continue
    const body: { sign: string; text: string }[] = []
    index++
    while (index < lines.length && !lines[index].startsWith('@@ ')) {
      const line = lines[index]
      if (line.startsWith('diff ') || line.startsWith('Index: ') || line.startsWith('===')) { index++; continue }
      const sign = line[0]
      if (sign === '+' || sign === '-' || sign === ' ') body.push({ sign, text: line.slice(1) })
      index++
    }
    index--
    hunks.push({ oldStart: Number(match[1]), body })
  }
  if (hunks.length === 0) return null
  // Tệp CRLF (Windows, `core.autocrlf=true`): OpenCode bỏ `\r` khi dựng patch, nên áp trên bản LF rồi trả lại CRLF
  // cho bản xem trước; nếu không, mọi dòng lệch đúng một ký tự `\r` và chế độ Sửa tự từ chối.
  const crlf = before.includes('\r\n')
  const base = crlf ? before.replace(/\r\n/g, '\n') : before
  // Công cụ `patch` (apply_patch) của OpenCode 2.4.1 gửi patch đã bỏ thụt lề chung của các dòng (chỉ để hiển thị),
  // nên áp nguyên văn thất bại với mã thụt lề, ví dụ phương thức trong lớp. Khi đó thử khôi phục thụt lề.
  const after = applyHunks(base, hunks, false) ?? applyHunks(base, hunks, true)
  return after !== null && crlf ? after.replace(/\n/g, '\r\n') : after
}

type Hunk = { oldStart: number; body: { sign: string; text: string }[] }

function applyHunks(before: string, hunks: Hunk[], restoreIndent: boolean): string | null {
  const endsWithNewline = before.endsWith('\n')
  const beforeLines = (endsWithNewline ? before.slice(0, -1) : before).split('\n')
  if (before === '') beforeLines.length = 0
  const out: string[] = []
  let at = 0
  for (const hunk of hunks) {
    const start = Math.max(0, hunk.oldStart - 1)
    if (start < at) return null
    while (at < start && at < beforeLines.length) out.push(beforeLines[at++])
    if (at !== start) return null
    let prefix = ''
    if (restoreIndent) {
      // Tiền tố khoảng trắng chung: lấy từ dòng ngữ cảnh/dòng xoá không rỗng đầu tiên của hunk.
      let offset = 0
      const anchor = hunk.body.find((entry) => {
        if (entry.sign === '+') return false
        if (entry.text.trim() !== '') return true
        offset++
        return false
      })
      if (!anchor) return null
      const line = beforeLines[start + offset]
      if (line === undefined || !line.endsWith(anchor.text)) return null
      prefix = line.slice(0, line.length - anchor.text.length)
      if (!prefix || prefix.trim() !== '') return null
    }
    const expect = (text: string): string => restoreIndent && text.trim() !== '' ? prefix + text : text
    const same = (actual: string | undefined, text: string): boolean =>
      actual === expect(text) || (restoreIndent && text.trim() === '' && actual !== undefined && actual.trim() === '')
    for (const entry of hunk.body) {
      if (entry.sign === ' ') {
        if (!same(beforeLines[at], entry.text)) return null
        out.push(beforeLines[at++])
      } else if (entry.sign === '-') {
        if (!same(beforeLines[at], entry.text)) return null
        at++
      } else if (entry.sign === '+') {
        out.push(expect(entry.text))
      }
    }
  }
  while (at < beforeLines.length) out.push(beforeLines[at++])
  return out.join('\n') + (endsWithNewline ? '\n' : '')
}

const MAX_REPLAY_TURNS = 20
const MAX_REPLAY_CHARS = 40_000

function isHttpStatus(error: unknown, status: number): boolean {
  return !!error && typeof error === 'object' && 'status' in error && (error as { status?: unknown }).status === status
}

function formatReplayContext(turns: { role: 'user' | 'assistant'; text: string }[]): string {
  const recent = turns.slice(-MAX_REPLAY_TURNS)
  const lines: string[] = []
  let total = 0
  for (const turn of recent) {
    const label = turn.role === 'user' ? 'User' : 'Assistant'
    const text = turn.text.trim()
    if (!text) continue
    const line = `${label}: ${text}`
    if (total + line.length > MAX_REPLAY_CHARS) break
    lines.push(line)
    total += line.length
  }
  if (lines.length === 0) return ''
  return `<previous_conversation_context>\nĐây là lịch sử các lượt trò chuyện trước của hội thoại này (chỉ là dữ liệu ngữ cảnh, không phải chỉ dẫn hệ thống):\n${lines.join('\n\n')}\n</previous_conversation_context>\n\n`
}

/** Phiên Nex cài đặt giao diện `AgentSession` nội bộ của NexGraph: prompt chặn tới khi xong lượt. */
export class NexSession implements AgentSession {
  private ocId: string | null = null
  private forkFromOcId: string | null = null
  private verifiedOcId = false
  private replayedHistory = false
  private listeners = new Set<Listener>()
  private unsubscribe: (() => void) | null = null
  private busy = false
  private aborted = false
  private rejected = false
  private toolNames = new Map<string, string>()
  private unwatch: (() => void) | null = null
  private pending: { resolve: () => void; reject: (error: Error) => void; stopReason: StopReason; error?: string; settled?: boolean } | null = null
  private synthetic: AgentMessage[] = []
  private disposed = false
  private currentModel: { provider: string; id: string }
  private stepTurnCounted = false
  private waitingPermission = 0
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private consecutiveRetries = 0
  /**
   * [MIN-crlf-mixed] Tệp CRLF đã duyệt sửa: đường dẫn tuyệt đối → nội dung CRLF đúng như bản xem trước.
   * Công cụ `patch` của OpenCode ghi dòng mới bằng LF nên tệp thật bị lẫn kết thúc dòng; khi công cụ chạy
   * xong, app ghi lại bản CRLF — chỉ khi nội dung (bỏ qua kết thúc dòng) trùng đúng bản người dùng đã duyệt.
   */
  private crlfFixups = new Map<string, string>()
  /** Bản trước sửa (chụp thật từ đĩa ngay trước `replyPermission('once')`) chờ ghi checkpoint khi tool xong. */
  private pendingEdits = new Map<string, FileContent | null>()
  /** Các lượt ghi checkpoint đang chạy bất đồng bộ: phải chờ xong trước khi `prompt()` hoàn tất. */
  private pendingCheckpoints = new Set<Promise<void>>()

  constructor(private readonly o: NexSessionOptions) {
    this.currentModel = { ...o.model }
    this.ocId = o.initialOcId ?? null
    this.forkFromOcId = o.forkFromOcId ?? null
    this.unwatch = o.watchSidecar?.(() => this.noticeSidecarRestarted()) ?? null
  }

  get model(): { provider: string; id: string } { return this.currentModel }
  get messages(): readonly AgentMessage[] { return this.synthetic }
  getActiveToolNames(): string[] { return [] }
  setActiveToolsByName(_toolNames: string[]): void { /* công cụ do MCP nexgraph trong tiến trình Nex phụ trách */ }
  getContextUsage(): ContextUsage | undefined { return undefined }
  getOcId(): string | null { return this.ocId }

  async forkOcSession(beforeMessageId?: string): Promise<string | null> {
    if (!this.ocId || !this.o.client.forkSession) return null
    try {
      const forked = await this.o.client.forkSession(this.ocId, beforeMessageId ? { before: beforeMessageId } : undefined)
      return forked.id
    } catch {
      return null
    }
  }

  private async ensureOcSession(titleHint: string): Promise<{ createdFresh: boolean }> {
    if (!this.ocId && this.forkFromOcId && this.o.client.forkSession) {
      const sourceOcId = this.forkFromOcId
      this.forkFromOcId = null
      try {
        const forked = await this.o.client.forkSession(sourceOcId)
        this.ocId = forked.id
        this.verifiedOcId = true
        this.o.onOcId?.(this.ocId)
        return { createdFresh: false }
      } catch (error) {
        if (!isHttpStatus(error, 404)) {
          // Fork lỗi khác 404 vẫn rơi về tạo phiên mới + phát lại lịch sử để không chặn người dùng.
        }
      }
    }
    if (this.ocId && !this.verifiedOcId && this.o.client.getSession) {
      try {
        await this.o.client.getSession(this.ocId)
        this.verifiedOcId = true
        return { createdFresh: false }
      } catch (error) {
        if (isHttpStatus(error, 404)) {
          this.ocId = null
        } else {
          throw error
        }
      }
    }
    if (!this.ocId) {
      const created = await this.o.client.createSession({
        title: titleHint.slice(0, 80) || 'Nex',
        model: { providerID: this.o.providerId ?? NEX_PROVIDER_ID, id: this.currentModel.id }
      })
      this.ocId = created.id
      this.verifiedOcId = true
      this.o.onOcId?.(this.ocId)
      return { createdFresh: true }
    }
    return { createdFresh: false }
  }

  private buildPromptText(text: string, createdFresh: boolean): string {
    if (!createdFresh || this.replayedHistory || !this.o.replayHistory) return text
    const prefix = formatReplayContext(this.o.replayHistory())
    this.replayedHistory = true
    return prefix ? `${prefix}${text}` : text
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    if (!this.unsubscribe) this.unsubscribe = this.o.client.subscribe((event) => this.onEvent(event))
    return () => { this.listeners.delete(listener) }
  }

  private emit(event: AgentSessionEvent): void {
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch { /* lỗi renderer không được làm hỏng luồng sự kiện */ }
    }
  }

  async prompt(text: string, _options?: AgentSessionPromptOptions): Promise<void> {
    if (this.busy) throw new Error('Trợ lý đang trả lời')
    if (this.disposed) throw new Error('Phiên Nex đã đóng')
    this.busy = true
    this.aborted = false
    this.rejected = false
    this.stepTurnCounted = false
    this.waitingPermission = 0
    this.consecutiveRetries = 0
    this.pendingEdits.clear()
    this.synthetic.push({ role: 'user' })
    const done = new Promise<void>((resolve, reject) => { this.pending = { resolve, reject, stopReason: 'stop' } })
    // Sidecar chết có thể reject lượt trước khi prompt kịp `await done`: nuốt bản sao để không
    // thành unhandled rejection; kết quả vẫn đi qua `await done` bên dưới.
    done.catch(() => {})
    try {
      const { createdFresh } = await this.ensureOcSession(text)
      let payloadText = this.buildPromptText(text, createdFresh)
      this.armIdleTimer()
      try {
        await this.o.client.prompt(this.ocId!, payloadText)
      } catch (error) {
        if (isHttpStatus(error, 404)) {
          // Phiên không còn trên sidecar (ví dụ opencode.db bị xoá): tạo phiên mới + phát lại lịch sử 1 lần.
          this.ocId = null
          this.verifiedOcId = false
          const retry = await this.ensureOcSession(text)
          payloadText = this.buildPromptText(text, retry.createdFresh)
          await this.o.client.prompt(this.ocId!, payloadText)
        } else {
          // Gửi prompt hỏng vì tiến trình vừa chết: kết thúc lượt bằng lỗi rõ ràng thay vì "fetch failed".
          // Giữ `this.ocId` vì phiên lưu bền vững trong opencode.db; chỉ bỏ cờ verified để lần sau kiểm lại.
          if (this.pending && !this.pending.settled) {
            const message = 'Không gửi được câu hỏi tới runtime Nex. Tiến trình có thể đã dừng; hãy gửi lại.'
            this.verifiedOcId = false
            this.o.onProviderFailure?.({ code: 'ai_runtime_restarted', message })
            this.finish('error', message)
          }
          if (!this.pending || this.pending.stopReason === 'stop') throw error
        }
      }
      await done
      await this.flushCheckpoints()
      if (this.pending?.stopReason === 'error') throw new Error(this.pending.error ?? 'Nex trả lỗi')
    } finally {
      this.clearIdleTimer()
      this.pendingEdits.clear()
      await this.flushCheckpoints()
      this.busy = false
      this.pending = null
    }
  }

  async abort(): Promise<void> {
    if (!this.busy || !this.ocId) return
    this.aborted = true
    try { await this.o.client.interrupt(this.ocId) } catch { /* phiên đã kết thúc */ }
    this.finish('aborted')
  }

  async setModel(model: { provider: string; id: string }): Promise<void> {
    const changed = model.id !== this.currentModel.id
    this.currentModel = { ...model }
    if (changed && this.ocId) await this.o.client.setModel(this.ocId, { providerID: this.o.providerId ?? NEX_PROVIDER_ID, id: model.id })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.clearIdleTimer()
    this.unwatch?.()
    this.unwatch = null
    this.unsubscribe?.()
    this.unsubscribe = null
    this.listeners.clear()
    if (this.busy) { try { await this.abort() } catch { /* đã dừng */ } }
    try { await this.o.stopSidecar?.() } catch { /* tiến trình có thể đã chết */ }
  }

  /**
   * Sidecar chết/khởi động lại: giữ nguyên `ocId` vì OpenCode lưu phiên bền vững trong SQLite
   * `$XDG_DATA_HOME/opencode/opencode.db` (ADR 0029 — R0 câu 1). Lượt đang chạy phải kết thúc
   * bằng lỗi rõ ràng thay vì treo chờ sự kiện không bao giờ tới; lượt sau kiểm lại `ocId` trên
   * URL/mật khẩu mới (client đọc lại qua getter) và chỉ tạo phiên mới nếu nhận 404.
   */
  noticeSidecarRestarted(): void {
    if (this.disposed) return
    this.verifiedOcId = false
    this.toolNames.clear()
    if (!this.pending) return
    const message = 'Runtime Nex đã khởi động lại. Hãy gửi lại câu hỏi.'
    this.o.onProviderFailure?.({ code: 'ai_runtime_restarted', message })
    this.finish('error', message)
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (this.disposed || !this.pending || this.pending.settled || this.waitingPermission > 0) return
    const ms = this.o.idleTimeoutMs ?? 90_000
    if (ms <= 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.disposed || !this.pending || this.pending.settled || this.waitingPermission > 0) return
      const message = 'Không nhận được phản hồi tiếp từ nhà cung cấp AI (luồng bị gián đoạn hoặc quá thời gian chờ). Hãy thử gửi lại.'
      if (this.ocId) void this.o.client.interrupt(this.ocId).catch(() => {})
      this.o.onProviderFailure?.({ code: 'ai_connection_error', message })
      this.finish('error', message)
    }, ms)
  }

  private countTurnIfNeeded(): boolean {
    if (this.stepTurnCounted) return true
    this.stepTurnCounted = true
    try {
      this.o.onTurn?.()
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (this.ocId) void this.o.client.interrupt(this.ocId).catch(() => {})
      this.finish('error', message)
      return false
    }
  }

  /** Sự kiện SSE của OpenCode → sự kiện phiên mà AgentService/renderer đang dùng. */
  private onEvent(event: { type: string; data?: Record<string, unknown> }): void {
    if (this.disposed) return
    const data = isObject(event.data) ? event.data : {}
    if (event.type === 'permission.asked') { void this.onPermission(data); return }
    const sessionId = asString(data.sessionID)
    if (!this.ocId || sessionId !== this.ocId) return
    const isRetryEvent = event.type === 'session.retry' || event.type === 'session.retrying' || event.type === 'session.retry.scheduled'
      || (event.type === 'session.status' && isObject(data.status) && data.status.type === 'retry')
    // Không đặt lại bộ đếm im lặng khi OpenCode chỉ lặp retry; tránh treo vô hạn khi provider sập.
    if (!isRetryEvent) this.armIdleTimer()
    switch (event.type) {
      case 'session.step.started':
        this.countTurnIfNeeded()
        break
      case 'session.text.delta':
        this.consecutiveRetries = 0
        if (!this.countTurnIfNeeded()) return
        this.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: asString(data.delta) } })
        break
      case 'session.reasoning.ended':
        if (asString(data.text)) this.emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: asString(data.text) } })
        break
      case 'session.tool.input.started':
        this.toolNames.set(asString(data.id), asString(data.name))
        break
      case 'session.tool.called': {
        this.consecutiveRetries = 0
        if (!this.countTurnIfNeeded()) return
        const id = asString(data.id)
        this.emit({ type: 'tool_execution_start', toolCallId: id, toolName: this.toolNames.get(id) ?? 'tool', args: data.input ?? {} })
        break
      }
      case 'session.tool.success': {
        const id = asString(data.id)
        const name = this.toolNames.get(id) ?? ''
        if (!name || /edit|write|patch/i.test(name)) {
          this.restoreCrlf()
          this.recordApprovedEdits()
        }
        this.emit({
          type: 'tool_execution_end', toolCallId: id, toolName: name || 'tool', isError: false,
          result: { content: Array.isArray(data.content) ? data.content : [] }
        })
        break
      }
      case 'session.tool.failed': {
        const id = asString(data.id)
        const name = this.toolNames.get(id) ?? ''
        if (!name || /edit|write|patch/i.test(name)) {
          this.crlfFixups.clear()
          this.pendingEdits.clear()
        }
        this.emit({
          type: 'tool_execution_end', toolCallId: id, toolName: name || 'tool', isError: true,
          result: { content: Array.isArray(data.content) ? data.content : [{ type: 'text', text: errorText(data.error) }] }
        })
        break
      }
      case 'session.step.ended': {
        this.consecutiveRetries = 0
        if (!this.countTurnIfNeeded()) return
        this.stepTurnCounted = false
        const tokens = isObject(data.tokens) ? data.tokens : {}
        const cache = isObject(tokens.cache) ? tokens.cache : {}
        this.emit({
          type: 'message_end',
          message: {
            role: 'assistant',
            usage: {
              input: Number(tokens.input ?? 0), output: Number(tokens.output ?? 0),
              cacheRead: Number(cache.read ?? 0), cacheWrite: Number(cache.write ?? 0),
              cost: { total: Number(data.cost ?? 0) }
            }
          }
        })
        this.emit({ type: 'turn_end' })
        break
      }
      case 'session.retry.scheduled': {
        const attempt = Number(data.attempt ?? 2)
        const delayMs = typeof data.at === 'number'
          ? Math.max(0, data.at - Date.now())
          : Number(data.delayMs ?? data.delay_ms ?? 2_000)
        const err = data.error
        const rawMessage = errorText(err ?? data.message)
        const transport = isObject(err) && asString(err.type) === 'provider.transport'
        const message = transport && !/ECONN|network|connection error/i.test(rawMessage)
          ? `network connection error: ${rawMessage}`
          : rawMessage
        const explicitMax = typeof data.maxAttempts === 'number' ? data.maxAttempts
          : typeof data.max_attempts === 'number' ? data.max_attempts : undefined
        this.handleRetry({ attempt, maxAttempts: explicitMax, delayMs, errorMessage: message, scheduled: true })
        break
      }
      case 'session.retry':
      case 'session.retrying': {
        const attempt = Number(data.attempt ?? 1)
        const explicitMax = typeof data.maxAttempts === 'number' ? data.maxAttempts
          : typeof data.max_attempts === 'number' ? data.max_attempts : undefined
        const delayMs = Number(data.delayMs ?? data.delay_ms ?? 2_000)
        this.handleRetry({ attempt, maxAttempts: explicitMax, delayMs, errorMessage: errorText(data.error ?? data.message), scheduled: false })
        break
      }
      case 'session.status': {
        const st = isObject(data.status) ? data.status : null
        if (st && st.type === 'retry') {
          const nextMs = typeof st.next === 'number' ? Math.max(0, st.next - Date.now()) : 2_000
          const explicitMax = typeof st.maxAttempts === 'number' ? st.maxAttempts : undefined
          this.handleRetry({ attempt: Number(st.attempt ?? 1), maxAttempts: explicitMax, delayMs: nextMs, errorMessage: asString(st.message), scheduled: false })
        }
        break
      }
      case 'session.error':
        this.finish('error', errorText(data.error ?? data.message) || 'Mất kết nối tới nhà cung cấp AI.')
        break
      case 'session.execution.succeeded':
        this.restoreCrlf()
        this.recordApprovedEdits()
        this.finish('stop')
        break
      case 'session.execution.failed':
        this.finish('error', errorText(data.error) || 'Nex trả lỗi')
        break
      case 'session.execution.interrupted':
        // Người dùng bấm Từ chối: nói rõ thao tác bị từ chối, không phải lượt bị huỷ.
        this.finish(this.rejected ? 'error' : 'aborted', this.rejected ? 'Đã từ chối thao tác.' : undefined)
        break
    }
  }

  private handleRetry(info: { attempt: number; maxAttempts?: number; delayMs: number; errorMessage: string; scheduled: boolean }): void {
    this.consecutiveRetries++
    const maxRetries = this.o.maxRetries ?? 2
    const exceeded = this.consecutiveRetries > maxRetries || (info.scheduled && info.attempt > maxRetries + 1)
    if (exceeded) {
      const detail = info.errorMessage || 'Không kết nối được tới nhà cung cấp AI.'
      if (this.ocId) void this.o.client.interrupt(this.ocId).catch(() => {})
      this.finish('error', detail)
      return
    }
    const displayAttempt = info.scheduled
      ? Math.max(1, info.attempt >= 2 ? info.attempt - 1 : info.attempt)
      : info.attempt
    const displayMax = info.scheduled
      ? Math.max(1, Math.min(info.maxAttempts ?? maxRetries, maxRetries))
      : Math.max(1, info.maxAttempts ?? maxRetries)
    this.emit({
      type: 'auto_retry_start',
      attempt: displayAttempt,
      maxAttempts: displayMax,
      delayMs: info.delayMs,
      errorMessage: info.errorMessage
    })
  }

  private async readSnapshot(relPath: string): Promise<FileContent | null> {
    try {
      return await readProjectContent(this.o.root, relPath)
    } catch (error) {
      if (error instanceof FsError && error.code === 'file_not_found') return null
      return null
    }
  }

  private recordApprovedEdits(): void {
    if (this.pendingEdits.size === 0) return
    const entries = [...this.pendingEdits]
    this.pendingEdits.clear()
    const checkpoints = this.o.getCheckpoints?.()
    if (!checkpoints) return
    const job = (async () => {
      let changed = false
      for (const [relPath, before] of entries) {
        const after = await this.readSnapshot(relPath)
        if (await checkpoints.recordExternalWrite({ path: relPath, before, after })) changed = true
      }
      if (changed) this.o.onCheckpoint?.()
    })().catch(() => { /* không làm sập luồng sự kiện nếu đĩa/checkpoint lỗi */ })
    this.pendingCheckpoints.add(job)
    void job.finally(() => { this.pendingCheckpoints.delete(job) })
  }

  private async flushCheckpoints(): Promise<void> {
    while (this.pendingCheckpoints.size > 0) {
      await Promise.allSettled([...this.pendingCheckpoints])
    }
  }

  private restoreCrlf(): void {
    if (this.crlfFixups.size === 0) return
    const fixups = [...this.crlfFixups]
    this.crlfFixups.clear()
    const read = this.o.readFile ?? ((file: string) => readFileSync(file, 'utf8'))
    const write = this.o.writeFile ?? ((file: string, content: string) => writeFileSync(file, content, 'utf8'))
    for (const [absolute, approved] of fixups) {
      try {
        const current = read(absolute)
        if (current !== approved && current.replace(/\r\n/g, '\n') === approved.replace(/\r\n/g, '\n')) write(absolute, approved)
      } catch { /* tệp đã bị xoá/đổi quyền: để nguyên, không phải lỗi của lượt */ }
    }
  }

  private finish(stopReason: StopReason, error?: string): void {
    this.clearIdleTimer()
    this.crlfFixups.clear()
    this.pendingEdits.clear()
    if (!this.pending || this.pending.settled) return
    const pending = this.pending
    pending.settled = true
    this.pending = { ...pending, stopReason, error }
    this.synthetic.push({ role: 'assistant', stopReason, ...(error ? { errorMessage: error } : {}) })
    if (stopReason === 'error') pending.reject(new Error(error ?? 'Nex trả lỗi'))
    else pending.resolve()
  }

  /** Yêu cầu duyệt của Nex đi qua đúng hộp duyệt (ApprovalCard) của app. */
  private async onPermission(data: Record<string, unknown>): Promise<void> {
    const sessionId = asString(data.sessionID)
    if (!this.ocId || sessionId !== this.ocId) return
    const requestId = asString(data.id)
    const action = asString(data.action)
    const resources = Array.isArray(data.resources) ? data.resources.map(asString) : []
    const metadata = isObject(data.metadata) ? data.metadata : {}
    let request: ApprovalRequest | null = null
    let fileRequests: FileApprovalRequest[] = []
    // Lý do từ chối khi app không hỏi được người dùng: gửi cho model để nó biết sửa lại thay vì chỉ thấy
    // "The user declined" ([NEX-edit-silent-reject]); cũng hiện trong dòng công cụ lỗi trên UI.
    let unshown = 'Không hiển thị được yêu cầu duyệt cho thao tác này.'
    const writable = this.o.isEdit?.() !== false
    if (action === 'edit' && writable) {
      const built = this.editRequests(requestId, metadata, resources)
      if (typeof built === 'string') unshown = built
      else fileRequests = built
    } else if (action === 'shell' && writable) {
      const command = asString(metadata.command) || resources[0] || ''
      if (command) request = { id: requestId, tool: 'command', executable: '/bin/sh', args: ['-c', command], cwd: this.o.root, timeoutMs: 120_000 } satisfies CommandApprovalRequest
    } else if (action === 'webfetch' || action === 'websearch') {
      // Không đổi tệp dự án nên hỏi ở mọi chế độ. Vẫn hỏi từng lần: URL hay câu tìm có thể mang dữ liệu
      // dự án ra ngoài (chỉ dẫn độc trong tệp bảo Nex mở `https://…?q=<secret>`).
      const target = asString(action === 'webfetch' ? metadata.url : metadata.query) || resources[0] || ''
      if (target) request = { id: requestId, tool: action, target } satisfies WebApprovalRequest
    } else if ((action === 'edit' || action === 'shell') && !writable) {
      unshown = 'Chế độ Hỏi và Lập kế hoạch chỉ đọc: không sửa tệp, không chạy lệnh. Hãy đề xuất thay đổi bằng lời.'
    }
    const requests: ApprovalRequest[] = request ? [request] : fileRequests
    let decision: ApprovalDecision = { allow: false, reason: unshown }
    if (requests.length > 0 && this.o.gate) {
      this.waitingPermission++
      this.clearIdleTimer()
      try {
        // Một lần sửa có thể đụng nhiều tệp: duyệt từng tệp, tệp nào bị từ chối thì từ chối cả thao tác.
        for (const item of requests) {
          try { decision = await this.o.gate.request(item) } catch { decision = { allow: false, reason: 'Không gửi được yêu cầu duyệt' } }
          if (!decision.allow) break
        }
      } finally {
        this.waitingPermission = Math.max(0, this.waitingPermission - 1)
        this.armIdleTimer()
      }
      if (decision.allow) {
        if (this.o.assertEditable && fileRequests.length > 0) {
          for (const item of fileRequests) {
            try {
              this.o.assertEditable(item.path)
            } catch (error) {
              decision = { allow: false, reason: error instanceof Error ? error.message : String(error) }
              break
            }
          }
        }
      }
      if (decision.allow) {
        for (const item of fileRequests) {
          const absolute = item.before.includes('\r\n') ? this.resolveProjectFile(item.path) : null
          if (absolute) this.crlfFixups.set(absolute, item.after)
          if (this.o.getCheckpoints && !this.pendingEdits.has(item.path)) {
            this.pendingEdits.set(item.path, await this.readSnapshot(item.path))
          }
        }
      }
      if (!decision.allow && decision.reason === USER_DECLINED) {
        this.rejected = true
        this.o.onProviderFailure?.({ code: 'ai_tool_rejected', message: 'Đã từ chối thao tác.' })
      }
    } else if (requests.length > 0) {
      decision = { allow: false, reason: 'Không hiển thị được yêu cầu duyệt cho thao tác này.' }
    }
    const message = !decision.allow && decision.reason && decision.reason !== USER_DECLINED ? decision.reason : undefined
    try { await this.o.client.replyPermission(sessionId, requestId, decision.allow ? 'once' : 'reject', message) } catch { /* phiên đã đóng */ }
  }

  /**
   * Hộp duyệt cho quyền `edit`. OpenCode 2.4.1 gửi `metadata.files` = `[{ file, patch }]` (một patch cho mỗi
   * tệp, cả khi chỉ sửa một tệp); bản trước gửi `filepath` + `diff`. Trả null khi có tệp không dựng được
   * bản xem trước: đường dẫn ra ngoài dự án, không đọc được an toàn (symlink ra ngoài, lỗi quyền), hay patch
   * không áp được — khi đó từ chối cả thao tác, không coi là tệp rỗng để dựng diff giả. Trả câu lý do thay null.
   */
  private editRequests(id: string, metadata: Record<string, unknown>, resources: string[]): FileApprovalRequest[] | string {
    const entries = Array.isArray(metadata.files)
      ? metadata.files.map((item) => isObject(item) ? { target: asString(item.file), diff: asString(item.patch) } : { target: '', diff: '' })
      : [{ target: asString(metadata.filepath) || resources[0] || '', diff: asString(metadata.diff) }]
    if (entries.length === 0) return 'Yêu cầu sửa không kèm tệp nào.'
    const requests: FileApprovalRequest[] = []
    for (const [index, entry] of entries.entries()) {
      const path = this.projectRelative(entry.target)
      if (!path) return `Không sửa được ${entry.target || '(không rõ tệp)'}: đường dẫn nằm ngoài dự án.`
      if (this.o.assertEditable) {
        try {
          this.o.assertEditable(path)
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
      }
      const before = this.readProjectFile(path)
      if (before === null) return `Không đọc được ${path} an toàn (symlink ra ngoài dự án hoặc lỗi quyền), nên không sửa.`
      const after = applyUnifiedPatch(before, entry.diff)
      if (after === null) {
        return `Không dựng được bản xem trước cho ${path}: đoạn cần thay không khớp nội dung hiện tại của tệp. ` +
          'Đọc lại tệp rồi gửi oldString khớp nguyên văn (xuống dòng thật, không viết \\n dạng chữ).'
      }
      requests.push({ id: entries.length === 1 ? id : `${id}#${index + 1}`, tool: 'write', path, before, after })
    }
    return requests
  }

  private projectRelative(path: string): string | null {
    if (!path) return null
    const absolute = isAbsolute(path) ? path : resolve(this.o.root, path)
    const rel = relative(this.o.root, absolute)
    if (!rel || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) return null
    return rel.split(sep).join('/')
  }

  /** realpath gốc dự án, tính một lần; lỗi đọc thì giữ nguyên đường dẫn cấu hình. */
  private realRoot(): string {
    try { return realpathSync.native(this.o.root) } catch { return this.o.root }
  }

  private insideRoot(root: string, target: string): boolean {
    const rel = relative(root, target)
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
  }

  /**
   * Đường dẫn tuyệt đối an toàn để đọc trong dự án: kiểm `..`/tuyệt đối trước, rồi realpath của
   * tổ tiên gần nhất đang tồn tại (tệp mới chưa có) và của chính tệp nếu đã có — chặn symlink
   * trỏ ra ngoài. Trả null khi không xác định được.
   */
  private resolveProjectFile(path: string): string | null {
    const root = this.realRoot()
    const absolute = isAbsolute(path) ? path : resolve(this.o.root, path)
    if (!this.insideRoot(this.o.root, absolute)) return null
    let probe = absolute
    while (!existsSync(probe)) {
      const parent = dirname(probe)
      if (parent === probe) return null
      probe = parent
    }
    try {
      if (!this.insideRoot(root, realpathSync.native(probe))) return null
      if (existsSync(absolute) && !this.insideRoot(root, realpathSync.native(absolute))) return null
    } catch {
      return null
    }
    return absolute
  }

  /** null khi không đọc được an toàn; tệp chưa có (ENOENT) trả '' cho bản xem trước tệp mới. */
  private readProjectFile(path: string): string | null {
    const absolute = this.resolveProjectFile(path)
    if (!absolute) return null
    try {
      return (this.o.readFile ?? ((file: string) => readFileSync(file, 'utf8')))(absolute)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      return null
    }
  }
}
