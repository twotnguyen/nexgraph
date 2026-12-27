import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { lstatSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { FileContent } from '@nexgraph/contracts/api'
import type {
  AgentExecutionPolicy, CommandApprovalRequest, FileApprovalRequest, WebApprovalRequest
} from '@nexgraph/contracts/agent-types'
import {
  FsError, readProjectFile as readProjectContent, readProjectFileBytes, resolveInside, writeProjectFile
} from '../../../platform/project-fs'
import { needsExplicitApproval, sanitizeApprovalFeedback, toProjectRelative, type ApprovalDecisionResult, type ApprovalGate } from '../approval'
import type { CheckpointStore } from '../checkpoints'
import type { SseReconnectGuard } from '../loop-guard'
import { captureWorkspaceSnapshot } from '../process-tools'
import type { ProviderFailure } from '../session'
import { TOOL_DEFS } from '../tools'
import type { AgentMessage, AgentSession, AgentSessionEvent, AgentSessionPromptOptions, ContextUsage } from '../types'
import { NexHttpError, type NexFormRequest, type NexMcpServer, type NexPermissionRule, type NexPromptFile, type NexSessionInfo, type NexSubscribeOptions } from './client'
import { NEX_PROVIDER_ID, nexBasePermissionRules } from './config'

/** Tối thiểu của client HTTP mà adapter cần; test truyền bản giả. */
export type NexSessionClient = {
  createSession(input: { title?: string; model: { providerID: string; id: string }; permissions?: NexPermissionRule[] }): Promise<{ id: string }>
  getSession?(sessionId: string): Promise<NexSessionInfo>
  forkSession?(sessionId: string, input?: { before?: string }): Promise<{ id: string }>
  patchSession?(sessionId: string, body: { title?: string; permissions?: NexPermissionRule[]; archived?: boolean }): Promise<void>
  messages?(sessionId: string, query?: { limit?: number; order?: 'asc' | 'desc'; type?: string; cursor?: string }): Promise<unknown[]>
  mcpServers?(directory?: string): Promise<NexMcpServer[]>
  prompt(sessionId: string, text: string, files?: NexPromptFile[]): Promise<void>
  interrupt(sessionId: string): Promise<unknown>
  setModel(sessionId: string, model: { providerID: string; id: string }): Promise<void>
  /** `message` kèm `reject` được OpenCode chuyển cho model thành phản hồi (Permission.CorrectedError). */
  replyPermission(sessionId: string, requestId: string, decision: 'once' | 'reject', message?: string): Promise<void>
  /** G049: Kênh phiếu hỏi cấu trúc (`Form.Service`) tách biệt hoàn toàn cổng duyệt ghi. */
  listForms?(sessionId: string): Promise<NexFormRequest[]>
  replyForm?(sessionId: string, formId: string, answer: Record<string, string | string[]>): Promise<void>
  cancelForm?(sessionId: string, formId: string, message?: string): Promise<void>
  subscribe(listener: (event: { type: string; data?: Record<string, unknown> }) => void, options?: NexSubscribeOptions): () => void
}

/** Callback điều phối phiếu hỏi cấu trúc `question` từ runtime OpenCode 2.6.7 (`G049`). */
export type NexFormRuntimeHandler = (
  form: NexFormRequest,
  actions: {
    reply: (answer: Record<string, string | string[]>) => Promise<void>
    cancel: (message?: string) => Promise<void>
  }
) => void

/** Sự kiện vòng đời từ phiên con subagent chỉ đọc `nexgraph_reader` (`G050` — Tầng 3 ở Main). */
export type NexChildSessionEvent = {
  childSessionId: string
  parentSessionId: string
  kind: 'created' | 'tool_call' | 'source_read' | 'permission_blocked' | 'completed' | 'failed' | 'interrupted'
  title?: string
  toolName?: string
  sourcePath?: string
  error?: string
  costUsd?: number | null
}

type Listener = (event: AgentSessionEvent) => void
type StopReason = 'stop' | 'aborted' | 'error'

export type NexSessionOptions = {
  root: string
  client: NexSessionClient
  model: { provider: string; id: string }
  /** Cửa sổ ngữ cảnh của model (token) để tính `ContextRing` theo từng step. */
  contextWindow?: number
  /** Provider bên trong sidecar (mặc định `nexgraph`; tài khoản đã đăng nhập/built-in dùng id integration). */
  providerId?: string
  /** Danh sách tool NexGraph ban đầu (để ánh xạ sang `permissions` của OpenCode). */
  initialTools?: string[]
  /** Hộp duyệt hiện có của app (ApprovalGate); vắng thì mọi yêu cầu sửa/lệnh bị từ chối. */
  gate?: Pick<ApprovalGate, 'request' | 'checkCommand'>
  /** Chế độ Hỏi/Lập kế hoạch: chỉ đọc, không hỏi duyệt ghi/lệnh. */
  isEdit?: () => boolean
  /** Trạng thái Workspace Trust (`K07`): chỉ để giải thích/đối chiếu; tăng tin cậy KHÔNG bao giờ bỏ qua cổng duyệt ở chế độ Sửa. */
  isTrustedWorkspace?: () => boolean
  /** Chính sách duyệt sửa tệp (`review` hỏi từng tệp, `auto` tự duyệt tệp an toàn ngoài danh sách ALWAYS_ASK). */
  getPolicy?: () => AgentExecutionPolicy
  /** Dự phòng cho unit test truyền gate rút gọn không có `checkCommand`. */
  canRunCommands?: () => boolean
  readFile?: (path: string) => string
  writeFile?: (path: string, content: string) => void
  /** Dừng tiến trình Nex khi phiên bị bỏ (chuyển phiên, đóng dự án, thoát app). */
  stopSidecar?: () => Promise<void> | void
  /** Sidecar chết/khởi động lại: phiên giữ `ocId` bền vững, lượt đang chạy kết thúc bằng lỗi rõ ràng. */
  watchSidecar?: (listener: () => void) => () => void
  /** Lỗi app phát hiện trước khi gửi (AgentService dùng để hiện mã/câu chính xác). */
  onProviderFailure?: (failure: ProviderFailure) => void
  /** Gọi khi Nex bước sang một lượt mô hình mới (tăng `task.turns` để hiển thị). */
  onTurn?: () => void
  /** Thời gian im lặng tối đa (ms) giữa các sự kiện SSE trước khi coi luồng bị treo (mặc định 90 s; tạm dừng khi chờ duyệt). */
  idleTimeoutMs?: number
  /** Thời gian chờ tối đa (ms) cho sự kiện kết thúc SSE của lượt vừa bị ngắt trước khi xả trạng thái mồ côi (mặc định 3 s). */
  settleTimeoutMs?: number
  /** Số lần thử lại liên tiếp tối đa khi provider lỗi mạng/tạm thời trước khi cắt phiên (mặc định 2). */
  maxRetries?: number
  /** Kho checkpoint của tác vụ đang chạy để ghi lại tệp đã duyệt sửa / lệnh đã chạy bởi Nex. */
  getCheckpoints?: () => (Pick<CheckpointStore, 'recordExternalWrite'> & Partial<Pick<CheckpointStore, 'beginCommand' | 'finishCommand'>>) | null
  /** Kiểm tra tệp chưa có bản nháp chưa lưu trong trình soạn thảo (và không phải tệp bảo vệ) trước khi duyệt sửa. */
  assertEditable?: (path: string) => void
  /** Danh sách quy tắc loại trừ nguồn AI (SourcePolicy) dùng khi chụp snapshot checkpoint lệnh shell. */
  sourceExcludes?: () => Promise<string[]>
  /** Bảo vệ phục hồi khi mất SSE (`K11`): thu hồi duyệt cũ và đối chiếu trạng thái khi nối lại. */
  sseReconnectGuard?: SseReconnectGuard
  /** Khoá phiên phục vụ `sseReconnectGuard`. */
  sessionKey?: string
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
  /** true khi cấu hình sidecar có khai báo MCP server `nexgraph` (chờ xuất hiện rồi rời `pending`). */
  expectMcp?: boolean
  /** Tuỳ chọn cho test: thay DNS lookup khi kiểm chống SSRF cho `webfetch`. */
  lookupHost?: (hostname: string) => Promise<{ address: string }[]>
  /** G049: cầu nối phiếu hỏi cấu trúc (`Form.Service` ↔ `FormBridge`, tách biệt `ApprovalGate`). */
  onFormRequested?: NexFormRuntimeHandler
  /** G049: báo phiếu hỏi đã khép trên runtime (`form.replied` / `form.cancelled`). */
  onFormSettled?: (formId: string, status: 'replied' | 'cancelled') => void
  /** G050: theo dõi vòng đời phiên con subagent chỉ đọc `nexgraph_reader` tại Main (Tầng 3). */
  onChildSessionEvent?: (event: NexChildSessionEvent) => void
}

/** Lý do ApprovalGate trả khi người dùng bấm Từ chối: giữ DeclinedError của OpenCode, không gửi phản hồi. */
const USER_DECLINED = 'Người dùng từ chối thao tác này'
const COMMANDS_DISABLED_REASON = 'Chưa cho phép chạy mã của dự án trong tác vụ này'
const GRAPH_TOOL_NAMES = TOOL_DEFS.map((t) => t.function.name)
const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp'
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const asString = (value: unknown): string => typeof value === 'string' ? value : ''
const errorText = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (isObject(value)) return typeof value.message === 'string' ? value.message : JSON.stringify(value)
  return String(value ?? '')
}

function isPrivateOrReservedIp(raw: string): boolean {
  const addr = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  if (addr.startsWith('::ffff:')) {
    const tail = addr.slice(7)
    if (tail.includes('.')) return isPrivateOrReservedIp(tail)
    const hex = tail.split(':')
    if (hex.length === 2) {
      const hi = Number.parseInt(hex[0], 16)
      const lo = Number.parseInt(hex[1], 16)
      if (Number.isInteger(hi) && Number.isInteger(lo) && hi >= 0 && hi <= 0xffff && lo >= 0 && lo <= 0xffff) {
        return isPrivateOrReservedIp(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`)
      }
    }
    return true
  }
  if (addr.includes(':')) {
    if (addr === '::' || addr === '::1') return true
    const first = addr.split(':')[0]
    if (/^f[cd][0-9a-f]{2}$/.test(first)) return true // fc00::/7 ULA
    if (/^fe[89ab][0-9a-f]$/.test(first)) return true // fe80::/10 link-local
    if (/^ff[0-9a-f]{2}$/.test(first)) return true // ff00::/8 multicast
    if (addr.startsWith('0:') || addr.startsWith('::0')) return true
    return false
  }
  const parts = addr.split('.')
  if (parts.length !== 4) return false
  const v4 = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1))
  if (v4.some((n) => n < 0 || n > 255)) return true
  const [a, b] = v4
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || a >= 224
}

/** M-04: Chặn SSRF nội bộ / loopback / cloud metadata trước khi hiện hộp duyệt `webfetch`. */
export async function checkWebfetchUrl(
  raw: string,
  lookupImpl: (hostname: string) => Promise<{ address: string }[]> = (host) => lookup(host, { all: true })
): Promise<{ ok: true; url: string } | { ok: false; reason: string }> {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return { ok: false, reason: 'URL không hợp lệ.' }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, reason: 'Chỉ cho phép truy cập URL http:// hoặc https://.' }
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'URL không được chứa thông tin đăng nhập.' }
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) return { ok: false, reason: 'URL thiếu tên máy chủ.' }
  if (
    host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')
    || host === 'metadata' || host === 'metadata.google.internal' || host === 'instance-data'
    || isPrivateOrReservedIp(host)
  ) {
    return { ok: false, reason: `Từ chối truy cập địa chỉ nội bộ / loopback / metadata (${host}) để chống SSRF.` }
  }
  try {
    const addrs = await lookupImpl(host)
    if (addrs.some((entry) => isPrivateOrReservedIp(entry.address))) {
      return { ok: false, reason: `Tên miền ${host} phân giải tới địa chỉ IP nội bộ/loopback nên bị chặn chống SSRF.` }
    }
  } catch {
    // Môi trường offline hoặc tên miền chưa phân giải được: vẫn hỏi người dùng duyệt tường minh.
  }
  return { ok: true, url: url.href }
}

type EditFingerprint = { exists: boolean; sha256: string | null; mtimeMs: number | null }
type FileApprovalEntry = { request: FileApprovalRequest; fingerprint: EditFingerprint }

/** Shell hiển thị trên hộp duyệt phù hợp với hệ điều hành (không viết cứng `/bin/sh` trên Windows — H-01). */
export function shellInvocation(command: string, platform: NodeJS.Platform = process.platform): { executable: string; args: string[] } {
  if (platform === 'win32') {
    return { executable: process.env.COMSPEC || 'cmd.exe', args: ['/d', '/s', '/c', command] }
  }
  return { executable: '/bin/sh', args: ['-c', command] }
}

/**
 * Chuyển danh sách tool đang bật của NexGraph sang luật `permissions` của OpenCode 2.4.1 (`PATCH /api/session/:id`).
 * KHÔNG BAO GIỜ deny `read` hoặc `shell` để cổng model miễn phí của OpenCode vẫn hợp lệ (ADR 0029);
 * quyền chạy lệnh `shell` được kiểm soát chặt bằng `gate.checkCommand` + `allowCommands` trong `onPermission`.
 */
export function permissionRulesForTools(toolNames: readonly string[]): NexPermissionRule[] {
  const enabled = new Set(toolNames)
  const rules = nexBasePermissionRules()
  if (!enabled.has('edit') && !enabled.has('write')) {
    rules.push({ action: 'edit', resource: '*', effect: 'deny' })
    // SEC-05 / H-05: chế độ chỉ đọc (Hỏi / Kế hoạch) chặn luôn ghi bộ nhớ `ky_uc`.
    rules.push({ action: 'nexgraph_remember', resource: '*', effect: 'deny' })
  }
  if (!enabled.has('grep')) {
    rules.push({ action: 'nexgraph_grep', resource: '*', effect: 'deny' })
  }
  if (!enabled.has('find') && !enabled.has('ls')) {
    rules.push({ action: 'nexgraph_glob', resource: '*', effect: 'deny' })
  }
  for (const name of GRAPH_TOOL_NAMES) {
    if (!enabled.has(name)) {
      rules.push({ action: `nexgraph_${name}`, resource: '*', effect: 'deny' })
    }
  }
  return rules
}

/** Tính số token ngữ cảnh của MỘT step (`input + output + reasoning + cache.read + cache.write`) theo R0 §6. */
function stepTokensFromRecord(raw: unknown): number | null {
  if (!isObject(raw)) return null
  const cache = isObject(raw.cache) ? raw.cache : {}
  const total = Number(raw.input ?? 0) + Number(raw.output ?? 0) + Number(raw.reasoning ?? 0) + Number(cache.read ?? 0) + Number(cache.write ?? 0)
  return Number.isFinite(total) && total > 0 ? Math.round(total) : null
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
  const applyOn = (source: string): string | null => {
    const crlf = source.includes('\r\n')
    const base = crlf ? source.replace(/\r\n/g, '\n') : source
    const after = applyHunks(base, hunks, false) ?? applyHunks(base, hunks, true)
    return after !== null && crlf ? after.replace(/\n/g, '\r\n') : after
  }
  // OpenCode 2.4.1 tách UTF-8 BOM trước khi sinh unified diff (FileMutation.readEditableText / Bom.split).
  if (before.startsWith('\uFEFF')) {
    const withoutBom = applyOn(before.slice(1))
    if (withoutBom !== null) return `\uFEFF${withoutBom}`
  }
  return applyOn(before)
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
  private mcpReady = false
  private lastMcpServer: NexMcpServer | null = null
  private replayedHistory = false
  private listeners = new Set<Listener>()
  private unsubscribe: (() => void) | null = null
  private busy = false
  private aborted = false
  private rejected = false
  private toolNames = new Map<string, string>()
  private unwatch: (() => void) | null = null
  private pending: { resolve: () => void; reject: (error: Error) => void; stopReason: StopReason; error?: string; settled?: boolean } | null = null
  /** Lỗi HTTP cụ thể của lần gửi đang chạy (nếu có) để tầng trên phân loại thay vì nhãn khởi động lại chung. */
  private promptHttpError: NexHttpError | null = null
  private synthetic: AgentMessage[] = []
  private disposed = false
  private currentModel: { provider: string; id: string }
  private currentProviderId: string
  private currentContextWindow: number | undefined
  private activeToolNames: string[]
  private hasExplicitTools: boolean
  private pendingPermissionsPatch: Promise<void> | null = null
  private lastStepTokens: number | null = null
  private stepTurnCounted = false
  private waitingPermission = 0
  private waitingForm = 0
  private activeFormIds = new Set<string>()
  private childSessionIds = new Set<string>()
  private childToolNames = new Map<string, string>()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private consecutiveRetries = 0
  /** Server đã phát `session.execution.started` nhưng chưa phát sự kiện kết thúc (`succeeded`/`failed`/`interrupted`). */
  private serverExecutionActive = false
  /** Bộ đếm đơn điệu mọi sự kiện kết thúc execution nhận từ SSE, dùng để phân biệt đã nhận trong lúc `await interrupt()`. */
  private terminalSeq = 0
  /** Số lượt thực thi đã bị ngắt sớm phía client nhưng sự kiện kết thúc từ SSE chưa tới. */
  private orphanExecutions = 0
  /** Các lời chờ lượt mồ côi kết thúc trên SSE (giải phóng khi `orphanExecutions === 0`, hết giờ an toàn, hoặc đóng phiên). */
  private orphanWaiters = new Set<() => void>()
  /**
   * [MIN-crlf-mixed] & BUG-10: Tệp CRLF đã duyệt sửa theo từng `callId` (không clear toàn bộ khi một tool khác lỗi).
   */
  private crlfFixupsByCall = new Map<string, Map<string, string>>()
  /** BUG-10: Bản trước sửa (chụp thật từ đĩa ngay trước `replyPermission('once')`) tách theo `callId` chờ ghi checkpoint. */
  private pendingEditsByCall = new Map<string, Map<string, FileContent | null>>()
  /** Checkpoint trước lệnh shell đang chạy (bắt đầu bằng `beginCommand`, chốt bằng `finishCommand`). */
  private pendingCommandCheckpoint: { finishCommand: CheckpointStore['finishCommand'] } | null = null
  /** Các tác vụ ghi CRLF + checkpoint đang chạy bất đồng bộ: phải chờ xong trước khi `prompt()` hoàn tất. */
  private pendingCheckpoints = new Set<Promise<void>>()
  /** K05: Chống tái sử dụng requestId đã được xử lý (duyệt, từ chối, huỷ) trong cùng phiên. */
  private settledPermissionIds = new Set<string>()

  constructor(private readonly o: NexSessionOptions) {
    this.currentModel = { ...o.model }
    this.currentProviderId = o.providerId ?? NEX_PROVIDER_ID
    this.currentContextWindow = o.contextWindow
    this.activeToolNames = o.initialTools ? [...o.initialTools] : []
    this.hasExplicitTools = !!o.initialTools
    this.ocId = o.initialOcId ?? null
    this.forkFromOcId = o.forkFromOcId ?? null
    this.unwatch = o.watchSidecar?.(() => this.noticeSidecarRestarted()) ?? null
  }

  get model(): { provider: string; id: string } { return this.currentModel }
  get messages(): readonly AgentMessage[] { return this.synthetic }
  getActiveToolNames(): string[] { return [...this.activeToolNames] }
  getOcId(): string | null { return this.ocId }
  getChildSessionIds(): string[] { return [...this.childSessionIds] }
  getMcpStatus(): NexMcpServer | null { return this.lastMcpServer }

  /** G050: Huỷ một phiên con cụ thể (hoặc toàn bộ cây con trực thuộc) trên runtime OpenCode (`stopTree`). */
  async interruptChildSessions(targetChildId?: string): Promise<void> {
    const ids = targetChildId
      ? (this.childSessionIds.has(targetChildId) ? [targetChildId] : [])
      : [...this.childSessionIds]
    const results = await Promise.allSettled(ids.map((cid) => this.o.client.interrupt(cid)))
    const parentId = this.ocId ?? ''
    for (let idx = 0; idx < ids.length; idx++) {
      const cid = ids[idx]
      const res = results[idx]
      if (res.status === 'fulfilled' || isHttpStatus(res.reason, 404)) {
        this.childSessionIds.delete(cid)
        this.o.onChildSessionEvent?.({ childSessionId: cid, parentSessionId: parentId, kind: 'interrupted' })
      } else {
        console.warn(`[nex:subagent] interrupt(${cid}) thất bại:`, res.reason instanceof Error ? res.reason.message : String(res.reason))
      }
    }
  }

  setActiveToolsByName(toolNames: string[]): void {
    this.activeToolNames = [...toolNames]
    this.hasExplicitTools = true
    if (this.ocId && this.o.client.patchSession) {
      const permissions = permissionRulesForTools(this.activeToolNames)
      const job = this.o.client.patchSession(this.ocId, { permissions }).catch(() => {})
      this.pendingPermissionsPatch = job
      void job.finally(() => { if (this.pendingPermissionsPatch === job) this.pendingPermissionsPatch = null })
    }
  }

  getContextUsage(): ContextUsage | undefined {
    if (this.lastStepTokens === null || this.lastStepTokens <= 0) return undefined
    const contextWindow = this.currentContextWindow
    if (!contextWindow || contextWindow <= 0 || !Number.isFinite(contextWindow)) return undefined
    const percent = Math.min(100, Math.round((this.lastStepTokens / contextWindow) * 1000) / 10)
    return { tokens: this.lastStepTokens, contextWindow, percent }
  }

  async forkOcSession(beforeMessageId?: string): Promise<string | null> {
    if (!this.ocId || !this.o.client.forkSession) return null
    try {
      const forked = await this.o.client.forkSession(this.ocId, beforeMessageId ? { before: beforeMessageId } : undefined)
      return forked.id
    } catch {
      return null
    }
  }

  private async hydrateContextUsage(sessionId: string): Promise<void> {
    if (this.lastStepTokens !== null || !this.o.client.messages) return
    try {
      const list = await this.o.client.messages(sessionId, { type: 'assistant', order: 'desc', limit: 1 })
      const latest = list[0]
      if (!isObject(latest)) return
      const tokens = stepTokensFromRecord(latest.tokens)
        ?? (isObject(latest.info) ? stepTokensFromRecord(latest.info.tokens) : null)
      if (tokens !== null) this.lastStepTokens = tokens
    } catch { /* không chặn phiên nếu sidecar không hỗ trợ truy vấn messages */ }
  }

  private async ensureOcSession(titleHint: string): Promise<{ createdFresh: boolean; ocId: string }> {
    if (!this.ocId && this.forkFromOcId && this.o.client.forkSession) {
      const sourceOcId = this.forkFromOcId
      this.forkFromOcId = null
      try {
        const forked = await this.o.client.forkSession(sourceOcId)
        this.ocId = forked.id
        this.resetExecutionTracking()
        this.verifiedOcId = true
        this.o.onOcId?.(forked.id)
        await this.hydrateContextUsage(forked.id)
        if (this.hasExplicitTools && this.o.client.patchSession) {
          await this.o.client.patchSession(forked.id, { permissions: permissionRulesForTools(this.activeToolNames) }).catch(() => {})
        }
        return { createdFresh: false, ocId: forked.id }
      } catch (error) {
        if (!isHttpStatus(error, 404)) {
          // Fork lỗi khác 404 vẫn rơi về tạo phiên mới + phát lại lịch sử để không chặn người dùng.
        }
      }
    }
    if (this.ocId && !this.verifiedOcId && this.o.client.getSession) {
      const currentOcId = this.ocId
      try {
        await this.o.client.getSession(currentOcId)
        this.verifiedOcId = true
        await this.hydrateContextUsage(currentOcId)
        if (this.hasExplicitTools && this.o.client.patchSession) {
          await this.o.client.patchSession(currentOcId, { permissions: permissionRulesForTools(this.activeToolNames) }).catch(() => {})
        }
        return { createdFresh: false, ocId: currentOcId }
      } catch (error) {
        if (isHttpStatus(error, 404)) {
          this.ocId = null
          this.resetExecutionTracking()
        } else {
          throw error
        }
      }
    }
    if (!this.ocId) {
      const created = await this.o.client.createSession({
        title: titleHint.slice(0, 80) || 'Nex',
        model: { providerID: this.currentProviderId, id: this.currentModel.id },
        ...(this.hasExplicitTools ? { permissions: permissionRulesForTools(this.activeToolNames) } : {})
      })
      this.ocId = created.id
      this.resetExecutionTracking()
      this.verifiedOcId = true
      this.o.onOcId?.(created.id)
      return { createdFresh: true, ocId: created.id }
    }
    return { createdFresh: false, ocId: this.ocId }
  }

  private buildPromptText(text: string, createdFresh: boolean): string {
    if (!createdFresh || this.replayedHistory || !this.o.replayHistory) return text
    const prefix = formatReplayContext(this.o.replayHistory())
    this.replayedHistory = true
    return prefix ? `${prefix}${text}` : text
  }

  private buildPromptFiles(options?: AgentSessionPromptOptions): NexPromptFile[] | undefined {
    const images = options?.images
    if (!images?.length) return undefined
    return images.map((img, index) => ({
      uri: `data:${img.mimeType};base64,${img.data.replace(/\s+/g, '')}`,
      name: `attachment-${index + 1}.${MIME_EXT[img.mimeType] ?? 'png'}`
    }))
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    if (!this.unsubscribe) {
      const guard = this.o.sseReconnectGuard
      const guardKey = () => this.ocId ?? this.o.sessionKey ?? this.o.root
      this.unsubscribe = this.o.client.subscribe(
        (event) => this.onEvent(event),
        guard
          ? {
              onDisconnect: () => {
                const pendingWriteIds = [...this.pendingEditsByCall.keys()]
                guard.markSseDisconnected(guardKey(), pendingWriteIds)
              },
              onReconnect: () => {
                const ocId = this.ocId
                const getSession = this.o.client.getSession
                if (ocId && getSession) {
                  void guard.reconcileAfterReconnect(guardKey(), () => getSession.call(this.o.client, ocId)).catch(() => {})
                }
              }
            }
          : undefined
      )
    }
    return () => { this.listeners.delete(listener) }
  }

  private emit(event: AgentSessionEvent): void {
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch { /* lỗi renderer không được làm hỏng luồng sự kiện */ }
    }
  }

  /**
   * OpenCode 2.4.1 chỉ chờ MCP khởi động tối đa `STARTUP_GRACE_MS = 2_000 ms` trước lượt đầu;
   * trên Windows hoặc khi CI chạy nhiều worker song song, `nexgraph-engine mcp` có thể mất 3–15 s.
   * Ngoài ra vài trăm ms đầu sau boot, `GET /api/mcp` trả `[]` trước khi plugin config đăng ký
   * server `nexgraph`. Chờ server xuất hiện (khi `expectMcp`) rồi chờ tới khi rời `pending`.
   */
  private async waitForMcpReady(): Promise<void> {
    if (this.mcpReady || !this.o.client.mcpServers) {
      this.mcpReady = true
      return
    }
    const appearDeadline = Date.now() + (this.o.expectMcp ? 8_000 : 0)
    const readyDeadline = Date.now() + 30_000
    while (!this.disposed && !this.aborted && Date.now() < readyDeadline) {
      let servers: NexMcpServer[]
      try {
        servers = await this.o.client.mcpServers()
      } catch {
        break
      }
      const ng = servers.find((s) => s.name === 'nexgraph')
      if (!ng) {
        if (Date.now() >= appearDeadline) break
        await new Promise((r) => setTimeout(r, 150))
        continue
      }
      this.lastMcpServer = ng
      if (ng.status !== 'pending') {
        if (ng.status === 'connected') {
          // McpTool debounce 100 ms sau sự kiện mcp.tools.changed trước khi nạp lại registry.
          await new Promise((r) => setTimeout(r, 200))
        }
        break
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    this.mcpReady = true
  }

  async prompt(text: string, options?: AgentSessionPromptOptions): Promise<void> {
    if (this.busy) throw new Error('Trợ lý đang trả lời')
    if (this.disposed) throw new Error('Phiên Nex đã đóng')
    this.busy = true
    this.aborted = false
    this.rejected = false
    this.stepTurnCounted = false
    this.waitingPermission = 0
    this.waitingForm = 0
    this.activeFormIds.clear()
    this.consecutiveRetries = 0
    this.promptHttpError = null
    this.crlfFixupsByCall.clear()
    this.pendingEditsByCall.clear()
    this.synthetic.push({ role: 'user' })
    const done = new Promise<void>((resolve, reject) => { this.pending = { resolve, reject, stopReason: 'stop' } })
    done.catch(() => {})
    const files = this.buildPromptFiles(options)
    try {
      const { createdFresh, ocId } = await this.ensureOcSession(text)
      await this.waitForMcpReady()
      if (this.pendingPermissionsPatch) await this.pendingPermissionsPatch
      if (this.orphanExecutions > 0) await Promise.race([this.waitForOrphanSettlement(), done])
      if (this.aborted || this.disposed || this.pending?.settled) return
      let payloadText = this.buildPromptText(text, createdFresh)
      this.armIdleTimer()
      try {
        await this.o.client.prompt(ocId, payloadText, files)
      } catch (error) {
        if (isHttpStatus(error, 404)) {
          this.ocId = null
          this.resetExecutionTracking()
          this.verifiedOcId = false
          const retry = await this.ensureOcSession(text)
          payloadText = this.buildPromptText(text, retry.createdFresh)
          await this.o.client.prompt(retry.ocId, payloadText, files)
        } else if (error instanceof NexHttpError && error.status >= 400 && error.status < 500) {
          // Lỗi HTTP cụ thể (401 hết key, 429…) — giữ nguyên để tầng trên phân loại, không gắn nhãn khởi động lại.
          this.promptHttpError = error
          if (this.pending && !this.pending.settled) {
            this.finish('error', 'Không gửi được câu hỏi tới runtime Nex.')
          }
          if (!this.pending || this.pending.stopReason === 'stop') throw error
        } else {
          if (this.pending && !this.pending.settled) {
            const message = 'Không gửi được câu hỏi tới runtime Nex. Tiến trình có thể đã dừng; hãy gửi lại.'
            this.verifiedOcId = false
            this.o.onProviderFailure?.({ code: 'ai_runtime_restarted', message })
            this.finish('error', message)
          }
          if (!this.pending || this.pending.stopReason === 'stop') throw error
        }
      }
      if (this.aborted && this.orphanExecutions === 0 && !this.disposed) {
        // Phòng trường hợp `abort()` chạy song song lúc `POST /prompt` chưa kịp mở execution trên server.
        this.interruptCurrentOnServer()
      }
      try {
        await done
      } catch (error) {
        // finish() có thể reject done bằng lỗi thường — lỗi HTTP cụ thể (nếu có) luôn thắng để tầng trên phân loại đúng.
        throw this.promptHttpError ?? error
      }
      await this.flushCheckpoints()
      if (this.pending?.stopReason === 'error') throw this.promptHttpError ?? new Error(this.pending.error ?? 'Nex trả lỗi')
    } finally {
      this.clearIdleTimer()
      this.crlfFixupsByCall.clear()
      this.pendingEditsByCall.clear()
      await this.flushCheckpoints()
      this.busy = false
      this.pending = null
    }
  }

  async abort(): Promise<void> {
    if (!this.ocId) return
    if (!this.busy) {
      if (this.childSessionIds.size > 0) await this.interruptChildSessions()
      return
    }
    this.aborted = true
    const ocId = this.ocId
    // G049: Huỷ im lặng mọi phiếu hỏi đang chờ khi người dùng dừng lượt.
    const cancelForm = this.o.client.cancelForm
    if (this.activeFormIds.size > 0 && cancelForm) {
      const pendingForms = [...this.activeFormIds]
      this.activeFormIds.clear()
      this.waitingForm = 0
      await Promise.allSettled(pendingForms.map((fid) => cancelForm.call(this.o.client, ocId, fid)))
    }
    // G050: Lan truyền hủy toàn bộ cây phiên con (`stopTree`).
    if (this.childSessionIds.size > 0) {
      await this.interruptChildSessions()
    }
    if (this.orphanExecutions === 0) {
      const wasActiveOnServer = this.serverExecutionActive
      const terminalBefore = this.terminalSeq
      let interruptedOnServer = false
      try {
        const res = await this.o.client.interrupt(ocId)
        interruptedOnServer = isObject(res) && res.interrupted === true
      } catch { /* phiên đã kết thúc */ }
      if (this.terminalSeq === terminalBefore && (wasActiveOnServer || interruptedOnServer)) {
        this.orphanExecutions++
      }
    }
    this.finish('aborted')
    if (this.orphanExecutions > 0 && !this.disposed) {
      await this.waitForOrphanSettlement()
    }
  }

  async setModel(model: { provider: string; id: string; contextWindow?: number }): Promise<void> {
    const nextProviderId = this.currentProviderId === NEX_PROVIDER_ID && model.provider === this.currentModel.provider
      ? NEX_PROVIDER_ID
      : model.provider
    const changed = model.id !== this.currentModel.id
      || model.provider !== this.currentModel.provider
      || nextProviderId !== this.currentProviderId
    this.currentModel = { provider: model.provider, id: model.id }
    this.currentProviderId = nextProviderId
    if (typeof model.contextWindow === 'number' && Number.isFinite(model.contextWindow) && model.contextWindow > 0) {
      this.currentContextWindow = model.contextWindow
    }
    if (changed && this.ocId) {
      await this.o.client.setModel(this.ocId, { providerID: this.currentProviderId, id: model.id })
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.clearIdleTimer()
    const cancelForm = this.o.client.cancelForm
    if (this.ocId && this.activeFormIds.size > 0 && cancelForm) {
      const ocId = this.ocId
      const pendingForms = [...this.activeFormIds]
      this.activeFormIds.clear()
      this.waitingForm = 0
      await Promise.allSettled(pendingForms.map((fid) => cancelForm.call(this.o.client, ocId, fid)))
    }
    if (this.childSessionIds.size > 0) {
      await this.interruptChildSessions()
      this.childSessionIds.clear()
      this.childToolNames.clear()
    }
    this.resetExecutionTracking()
    this.unwatch?.()
    this.unwatch = null
    this.unsubscribe?.()
    this.unsubscribe = null
    this.listeners.clear()
    if (this.busy) { try { await this.abort() } catch { /* đã dừng */ } }
    try { await this.o.stopSidecar?.() } catch { /* tiến trình có thể đã chết */ }
  }

  noticeSidecarRestarted(): void {
    if (this.disposed) return
    this.verifiedOcId = false
    this.mcpReady = false
    this.lastMcpServer = null
    this.toolNames.clear()
    this.resetExecutionTracking()
    if (!this.pending) return
    const message = 'Runtime Nex đã khởi động lại. Hãy gửi lại câu hỏi.'
    this.o.onProviderFailure?.({ code: 'ai_runtime_restarted', message })
    this.finish('error', message)
  }

  private resetExecutionTracking(): void {
    this.serverExecutionActive = false
    this.orphanExecutions = 0
    this.notifyOrphanWaiters()
  }

  private notifyOrphanWaiters(): void {
    const waiters = [...this.orphanWaiters]
    this.orphanWaiters.clear()
    for (const resolve of waiters) resolve()
  }

  /**
   * OpenCode 2.4.1 xử lý `POST /interrupt` theo kiểu fire-and-forget (`fork(Fiber.interrupt)`):
   * phản hồi HTTP trả về trước khi execution dọn xong và phát `session.execution.interrupted` qua SSE.
   * Chờ sự kiện kết thúc cũ xả xong (có trần thời gian an toàn) để không huỷ nhầm lượt kế tiếp.
   */
  private async waitForOrphanSettlement(): Promise<void> {
    if (this.orphanExecutions <= 0 || this.disposed) return
    const timeoutMs = this.o.settleTimeoutMs ?? 3_000
    await new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.orphanWaiters.delete(done)
        resolve()
      }
      const timer = setTimeout(() => {
        // Trần an toàn khi SSE bị đứt giữa chừng: xả trạng thái mồ côi để phiên không bị treo vĩnh viễn.
        this.serverExecutionActive = false
        this.orphanExecutions = 0
        this.notifyOrphanWaiters()
        done()
      }, timeoutMs)
      this.orphanWaiters.add(done)
    })
  }

  private interruptCurrentOnServer(): void {
    const ocId = this.ocId
    if (!ocId || this.orphanExecutions > 0) return
    const wasActiveOnServer = this.serverExecutionActive
    const terminalBefore = this.terminalSeq
    if (wasActiveOnServer) this.orphanExecutions++
    void this.o.client.interrupt(ocId).then((res) => {
      const interruptedOnServer = isObject(res) && res.interrupted === true
      if (!wasActiveOnServer && interruptedOnServer && this.terminalSeq === terminalBefore && this.ocId === ocId && !this.disposed) {
        this.orphanExecutions++
      }
    }).catch(() => { /* phiên đã kết thúc */ })
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (this.disposed || !this.pending || this.pending.settled || this.waitingPermission > 0 || this.waitingForm > 0) return
    const ms = this.o.idleTimeoutMs ?? 90_000
    if (ms <= 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.disposed || !this.pending || this.pending.settled || this.waitingPermission > 0 || this.waitingForm > 0) return
      const message = 'Không nhận được phản hồi tiếp từ nhà cung cấp AI (luồng bị gián đoạn hoặc quá thời gian chờ). Hãy thử gửi lại.'
      this.interruptCurrentOnServer()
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
      this.interruptCurrentOnServer()
      this.finish('error', message)
      return false
    }
  }

  /** Sự kiện SSE của OpenCode → sự kiện phiên mà AgentService/renderer đang dùng. */
  private onEvent(event: { type: string; data?: Record<string, unknown> }): void {
    if (this.disposed) return
    const data = isObject(event.data) ? event.data : {}
    // G050: ghi nhận phiên con mới được sinh từ phiên cha hiện tại qua SSE `session.created`.
    if (event.type === 'session.created' && this.ocId) {
      const rec = isObject(data.session) ? data.session : data
      const childId = asString(rec.id) || asString(data.sessionID)
      const parentId = asString(rec.parentID)
      if (childId && parentId === this.ocId && childId !== this.ocId) {
        this.trackChildSession(childId, asString(rec.title) || undefined)
      }
    }
    const formObj = event.type === 'form.created' && isObject(data.form) ? data.form : null
    const sessionId = asString(data.sessionID) || (formObj ? asString(formObj.sessionID) : '')
    if (!this.ocId) return
    // G050 (Tầng 3 ở Main): Xử lý riêng mọi sự kiện từ phiên con subagent chỉ đọc.
    if (sessionId && sessionId !== this.ocId && this.childSessionIds.has(sessionId)) {
      this.onChildEvent(sessionId, event.type, data, formObj)
      return
    }
    if (sessionId !== this.ocId) return
    if (event.type === 'session.execution.started') {
      this.serverExecutionActive = true
      return
    }
    const isExecutionTerminal = event.type === 'session.execution.succeeded'
      || event.type === 'session.execution.failed'
      || event.type === 'session.execution.interrupted'
    if (isExecutionTerminal) {
      this.terminalSeq++
      this.serverExecutionActive = false
      if (this.orphanExecutions > 0) {
        this.orphanExecutions--
        if (this.orphanExecutions === 0) this.notifyOrphanWaiters()
        return
      }
    }
    if (this.orphanExecutions > 0) {
      if (event.type === 'permission.asked') {
        const requestId = asString(data.id)
        if (requestId) void this.o.client.replyPermission(sessionId, requestId, 'reject').catch(() => {})
      } else if (event.type === 'form.created' && formObj && this.o.client.cancelForm) {
        const formId = asString(formObj.id)
        if (formId) void this.o.client.cancelForm(sessionId, formId).catch(() => {})
      }
      return
    }
    if (event.type === 'permission.asked') { void this.onPermission(data); return }
    if (event.type === 'form.created' && formObj) { this.onFormCreated(formObj); return }
    if (event.type === 'form.replied' || event.type === 'form.cancelled') {
      const formId = asString(data.id) || asString(data.formID)
      if (formId && this.activeFormIds.delete(formId)) {
        this.waitingForm = Math.max(0, this.waitingForm - 1)
        this.armIdleTimer()
      }
      if (formId) this.o.onFormSettled?.(formId, event.type === 'form.replied' ? 'replied' : 'cancelled')
      return
    }
    const isRetryEvent = event.type === 'session.retry' || event.type === 'session.retrying' || event.type === 'session.retry.scheduled'
      || (event.type === 'session.status' && isObject(data.status) && data.status.type === 'retry')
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
        if (name === 'subagent') {
          const meta = isObject(data.metadata) ? data.metadata : (isObject(data.output) ? data.output : null)
          const childId = meta ? asString(meta.sessionID) : ''
          if (childId && childId !== this.ocId) this.trackChildSession(childId)
        }
        if (!name || /edit|write|patch|replace|create/i.test(name)) {
          this.finalizeApprovedEdits(id || undefined)
        }
        if (!name || /shell|bash|command/i.test(name)) {
          this.finalizeApprovedCommand()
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
        if (!name || /edit|write|patch|replace|create/i.test(name)) {
          // BUG-10: chỉ xoá trạng thái của đúng `callId` thất bại, không làm mất checkpoint/CRLF của tool song song khác.
          this.discardPendingEditsForCall(id || undefined)
        }
        if (!name || /shell|bash|command/i.test(name)) {
          this.finalizeApprovedCommand()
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
        const stepTotal = stepTokensFromRecord(tokens)
        if (stepTotal !== null) this.lastStepTokens = stepTotal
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
      case 'session.compaction.started':
        this.emit({ type: 'compaction_start' })
        break
      case 'session.compaction.ended': {
        const tokens = isObject(data.tokens) ? data.tokens : {}
        const cache = isObject(tokens.cache) ? tokens.cache : {}
        this.emit({
          type: 'compaction_end',
          result: {
            usage: {
              input: Number(tokens.input ?? 0), output: Number(tokens.output ?? 0),
              cacheRead: Number(cache.read ?? 0), cacheWrite: Number(cache.write ?? 0),
              cost: { total: Number(data.cost ?? 0) }
            }
          }
        })
        break
      }
      case 'session.compaction.failed':
        // Tóm tắt lỗi: báo UI tắt trạng thái "đang tóm tắt" để lượt kế tiếp/ báo lỗi của provider hiện đúng.
        this.emit({ type: 'compaction_end' })
        break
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
        this.finalizeApprovedEdits()
        this.finalizeApprovedCommand()
        this.finish('stop')
        break
      case 'session.execution.failed':
        this.finish('error', errorText(data.error) || 'Nex trả lỗi')
        break
      case 'session.execution.interrupted':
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
      this.interruptCurrentOnServer()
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

  private static readonly UNSCOPED_CALL_ID = '__unscoped__'

  /** BUG-10: chỉ bỏ bản chụp/CRLF của đúng `callId` lỗi (hoặc bucket không gắn callId nếu là payload cũ). */
  private discardPendingEditsForCall(callId?: string): void {
    if (callId && (this.crlfFixupsByCall.has(callId) || this.pendingEditsByCall.has(callId))) {
      this.crlfFixupsByCall.delete(callId)
      this.pendingEditsByCall.delete(callId)
      return
    }
    this.crlfFixupsByCall.delete(NexSession.UNSCOPED_CALL_ID)
    this.pendingEditsByCall.delete(NexSession.UNSCOPED_CALL_ID)
  }

  /** Chạy tuần tự: khôi phục CRLF an toàn qua `writeProjectFile`, rồi ghi checkpoint bản sau sửa (tách theo `callId` nếu có). */
  private finalizeApprovedEdits(callId?: string): void {
    const takeBucket = <T>(store: Map<string, Map<string, T>>): [string, T][] => {
      if (callId) {
        const exact = store.get(callId)
        if (exact) {
          store.delete(callId)
          return [...exact]
        }
        const unscoped = store.get(NexSession.UNSCOPED_CALL_ID)
        if (unscoped) {
          store.delete(NexSession.UNSCOPED_CALL_ID)
          return [...unscoped]
        }
        // B27-17: OpenCode 2.6.7 có thể gửi `source.id` (part/message ID) khác `data.id` (toolCallId).
        // Nếu chỉ còn 1 bucket không trùng bất kỳ toolCallId nào đã biết, chốt ngay khi tool edit thành công.
        if (store.size === 1) {
          const entry = [...store.entries()][0]
          if (entry && !this.toolNames.has(entry[0])) {
            store.delete(entry[0])
            return [...entry[1]]
          }
        }
        return []
      }
      const all: [string, T][] = []
      for (const bucket of store.values()) all.push(...bucket)
      store.clear()
      return all
    }
    const fixups = takeBucket(this.crlfFixupsByCall)
    const entries = takeBucket(this.pendingEditsByCall)
    if (fixups.length === 0 && entries.length === 0) return
    const checkpoints = this.o.getCheckpoints?.()
    const job = (async () => {
      for (const [relPath, approved] of fixups) {
        try {
          const hadBom = approved.startsWith('\uFEFF')
          const expectedEol = approved.includes('\r\n') ? '\r\n' : '\n'
          const normalizedApproved = approved.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
          if (this.o.readFile || this.o.writeFile) {
            const abs = resolveInside(this.o.root, relPath)
            const current = this.o.readFile ? this.o.readFile(abs) : readProjectFileBytes(this.o.root, relPath).toString('utf8')
            if (current !== approved && current.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n') === normalizedApproved) {
              if (this.o.writeFile) this.o.writeFile(abs, approved)
              else {
                const snap = await readProjectContent(this.o.root, relPath)
                await writeProjectFile(this.o.root, relPath, normalizedApproved, {
                  eol: expectedEol, bom: hadBom || snap.bom, expectedVersion: snap.version
                })
              }
            }
          } else {
            const rawCurrent = readProjectFileBytes(this.o.root, relPath).toString('utf8')
            if (rawCurrent !== approved && rawCurrent.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n') === normalizedApproved) {
              const snap = await readProjectContent(this.o.root, relPath)
              await writeProjectFile(this.o.root, relPath, normalizedApproved, {
                eol: expectedEol, bom: hadBom || snap.bom, expectedVersion: snap.version
              })
            }
          }
        } catch { /* tệp đã bị xoá/đổi quyền/vi phạm chính sách: để nguyên */ }
      }
      if (!checkpoints || entries.length === 0) return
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

  private finalizeApprovedCommand(): void {
    const pending = this.pendingCommandCheckpoint
    if (!pending) return
    this.pendingCommandCheckpoint = null
    const job = (async () => {
      const after = await captureWorkspaceSnapshot(this.o.root, {
        assertEditable: this.o.assertEditable,
        sourceExcludes: this.o.sourceExcludes
      })
      const changed = await pending.finishCommand(after.files, after.existingPaths)
      if (changed.length > 0) this.o.onCheckpoint?.()
    })().catch(() => { /* không làm sập luồng sự kiện nếu đĩa/checkpoint lỗi */ })
    this.pendingCheckpoints.add(job)
    void job.finally(() => { this.pendingCheckpoints.delete(job) })
  }

  private async flushCheckpoints(): Promise<void> {
    while (this.pendingCheckpoints.size > 0) {
      await Promise.allSettled([...this.pendingCheckpoints])
    }
  }

  private finish(stopReason: StopReason, error?: string): void {
    this.clearIdleTimer()
    if (stopReason !== 'aborted' && stopReason !== 'error') {
      this.finalizeApprovedEdits()
    } else {
      this.crlfFixupsByCall.clear()
      this.pendingEditsByCall.clear()
    }
    this.finalizeApprovedCommand()
    if (!this.pending || this.pending.settled) return
    const pending = this.pending
    pending.settled = true
    this.pending = { ...pending, stopReason, error }
    this.synthetic.push({ role: 'assistant', stopReason, ...(error ? { errorMessage: error } : {}) })
    if (stopReason === 'error') pending.reject(new Error(error ?? 'Nex trả lỗi'))
    else pending.resolve()
  }

  /** G049: nhận `form.created` từ `Form.Service` của OpenCode 2.6.7 (tách biệt hoàn toàn `ApprovalGate`). */
  private onFormCreated(rawForm: Record<string, unknown>): void {
    const ocId = this.ocId
    const formId = asString(rawForm.id)
    if (!ocId || !formId) return
    const form: NexFormRequest = {
      id: formId,
      sessionID: asString(rawForm.sessionID) || ocId,
      ...(typeof rawForm.title === 'string' ? { title: rawForm.title } : {}),
      ...(typeof rawForm.description === 'string' ? { description: rawForm.description } : {}),
      ...(isObject(rawForm.metadata) ? { metadata: rawForm.metadata } : {}),
      fields: Array.isArray(rawForm.fields) ? (rawForm.fields as NexFormRequest['fields']) : []
    }
    if (!this.o.onFormRequested) {
      if (this.o.client.cancelForm) {
        void this.o.client.cancelForm(ocId, formId, 'Phiếu hỏi chưa có giao diện xử lý trong phiên này.').catch(() => {})
      }
      return
    }
    if (!this.activeFormIds.has(formId)) {
      this.activeFormIds.add(formId)
      this.waitingForm++
      this.clearIdleTimer()
    }
    const settleLocal = (): void => {
      if (this.activeFormIds.delete(formId)) {
        this.waitingForm = Math.max(0, this.waitingForm - 1)
        this.armIdleTimer()
      }
    }
    this.o.onFormRequested(form, {
      reply: async (answer) => {
        try {
          if (this.o.client.replyForm) {
            await this.o.client.replyForm(ocId, formId, answer)
          }
          settleLocal()
        } catch (err) {
          if (isHttpStatus(err, 404)) settleLocal()
          throw err
        }
      },
      cancel: async (message) => {
        try {
          if (this.o.client.cancelForm) {
            await this.o.client.cancelForm(ocId, formId, message)
          }
          settleLocal()
        } catch (err) {
          if (isHttpStatus(err, 404)) settleLocal()
          throw err
        }
      }
    })
  }

  /** G050: Ghi nhận phiên con thuộc phiên cha hiện tại để áp Tầng 3 cô lập và lan truyền huỷ (`stopTree`). */
  private trackChildSession(childId: string, title?: string): void {
    if (!this.ocId || !childId || childId === this.ocId) return
    const isNew = !this.childSessionIds.has(childId)
    this.childSessionIds.add(childId)
    if (isNew) {
      this.o.onChildSessionEvent?.({
        childSessionId: childId,
        parentSessionId: this.ocId,
        kind: 'created',
        ...(title ? { title } : {})
      })
    }
  }

  /** G050 (Tầng 3 ở Main): Phiên con chỉ đọc tuyệt đối không được xin quyền ghi/lệnh/mạng hay mở phiếu hỏi. */
  private onChildEvent(
    childId: string,
    eventType: string,
    data: Record<string, unknown>,
    formObj: Record<string, unknown> | null
  ): void {
    const parentId = this.ocId ?? ''
    if (eventType === 'permission.asked') {
      const requestId = asString(data.id)
      const action = asString(data.action)
      if (requestId) {
        void this.o.client.replyPermission(
          childId,
          requestId,
          'reject',
          'Trợ lý phụ chỉ đọc không được phép yêu cầu quyền ghi, chạy lệnh hoặc truy cập mạng (P0-16).'
        ).catch(() => {})
      }
      this.o.onChildSessionEvent?.({
        childSessionId: childId,
        parentSessionId: parentId,
        kind: 'permission_blocked',
        toolName: action || undefined
      })
      return
    }
    if (eventType === 'form.created' && formObj) {
      const formId = asString(formObj.id)
      if (formId && this.o.client.cancelForm) {
        void this.o.client.cancelForm(childId, formId, 'Trợ lý phụ chỉ đọc không được mở phiếu hỏi tương tác.').catch(() => {})
      }
      return
    }
    if (eventType === 'session.tool.input.started') {
      this.childToolNames.set(asString(data.id), asString(data.name))
      return
    }
    if (eventType === 'session.tool.called') {
      const callId = asString(data.id)
      const toolName = this.childToolNames.get(callId) ?? asString(data.name)
      const input = isObject(data.input) ? data.input : {}
      const rawPath = asString(input.path) || asString(input.file)
      this.o.onChildSessionEvent?.({
        childSessionId: childId,
        parentSessionId: parentId,
        kind: rawPath ? 'source_read' : 'tool_call',
        ...(toolName ? { toolName } : {}),
        ...(rawPath ? { sourcePath: rawPath } : {})
      })
      return
    }
    if (eventType === 'session.tool.success' || eventType === 'session.tool.failed') {
      this.childToolNames.delete(asString(data.id))
      return
    }
    if (eventType === 'session.execution.succeeded') {
      this.childSessionIds.delete(childId)
      this.o.onChildSessionEvent?.({
        childSessionId: childId,
        parentSessionId: parentId,
        kind: 'completed'
      })
      return
    }
    if (eventType === 'session.execution.failed') {
      this.childSessionIds.delete(childId)
      this.o.onChildSessionEvent?.({
        childSessionId: childId,
        parentSessionId: parentId,
        kind: 'failed',
        error: errorText(data.error) || 'Trợ lý phụ gặp lỗi'
      })
      return
    }
    if (eventType === 'session.execution.interrupted') {
      this.childSessionIds.delete(childId)
      this.o.onChildSessionEvent?.({
        childSessionId: childId,
        parentSessionId: parentId,
        kind: 'interrupted'
      })
    }
  }

  /** Yêu cầu duyệt của Nex đi qua đúng hộp duyệt (ApprovalCard) và chính sách `allowCommands` / H-02 của app. */
  private async onPermission(data: Record<string, unknown>): Promise<void> {
    const sessionId = asString(data.sessionID)
    if (!this.ocId || sessionId !== this.ocId) return
    const requestId = asString(data.id)
    if (requestId && this.settledPermissionIds.has(requestId)) {
      try {
        await this.o.client.replyPermission(sessionId, requestId, 'reject', 'Yêu cầu duyệt này đã được xử lý và không thể dùng lại.')
      } catch { /* phiên đã đóng */ }
      return
    }
    if (requestId) this.settledPermissionIds.add(requestId)
    const action = asString(data.action)
    const resources = Array.isArray(data.resources) ? data.resources.map(asString) : []
    const metadata = isObject(data.metadata) ? data.metadata : {}
    let webRequest: WebApprovalRequest | null = null
    let rememberRequest: FileApprovalRequest | null = null
    let fileEntries: FileApprovalEntry[] = []
    let shellCommand: string | null = null
    let unshown = 'Không hiển thị được yêu cầu duyệt cho thao tác này.'
    const writable = this.o.isEdit?.() !== false

    if (action === 'edit' && writable) {
      const built = this.editRequests(requestId, metadata, resources)
      if (typeof built === 'string') unshown = built
      else fileEntries = built
    } else if (action === 'shell' && writable) {
      // R0 câu 8: OpenCode 2.4.1 truyền lệnh shell ở `resources[0]` (metadata thường trống).
      const command = asString(metadata.command) || resources[0] || ''
      if (command) shellCommand = command
    } else if (action === 'nexgraph_remember') {
      if (!writable) {
        unshown = 'Chế độ Hỏi và Lập kế hoạch chỉ đọc: không ghi vào bộ nhớ dự án (nexgraph_remember).'
      } else {
        const summary = JSON.stringify(Object.keys(metadata).length ? metadata : resources, null, 2)
        rememberRequest = { id: requestId, tool: 'write', path: '.nexgraph/memory', before: '', after: summary }
      }
    } else if (action === 'webfetch' || action === 'websearch') {
      const target = asString(action === 'webfetch' ? metadata.url : metadata.query) || resources[0] || ''
      if (action === 'webfetch' && target) {
        const checked = await checkWebfetchUrl(target, this.o.lookupHost)
        if (!checked.ok) unshown = checked.reason
        else webRequest = { id: requestId, tool: action, target }
      } else if (target) {
        webRequest = { id: requestId, tool: action, target }
      }
    } else if ((action === 'edit' || action === 'shell') && !writable) {
      unshown = 'Chế độ Hỏi và Lập kế hoạch chỉ đọc: không sửa tệp, không chạy lệnh. Hãy đề xuất thay đổi bằng lời.'
    }

    let decision: ApprovalDecisionResult = { allow: false, reason: unshown }
    const handleRejection = (result: ApprovalDecisionResult): string | undefined => {
      if (result.allow) return undefined
      const feedback = typeof result.feedback === 'string' ? sanitizeApprovalFeedback(result.feedback) : ''
      if (feedback) return feedback
      if (result.reason === USER_DECLINED) {
        this.rejected = true
        this.o.onProviderFailure?.({ code: 'ai_tool_rejected', message: 'Đã từ chối thao tác.' })
        return undefined
      }
      const abortedDecision = this.aborted || this.orphanExecutions > 0 || result.reason === 'Đã dừng'
      return !abortedDecision && result.reason ? result.reason : undefined
    }

    if (shellCommand !== null) {
      // H-01: Mọi lệnh shell PHẢI đi qua `gate.checkCommand(...)` để tôn trọng `allowCommands` (mặc định TẮT).
      const preview = { ...shellInvocation(shellCommand), cwd: this.o.root, timeoutMs: 120_000 }
      if (this.o.gate?.checkCommand) {
        this.waitingPermission++
        this.clearIdleTimer()
        try {
          decision = await this.o.gate.checkCommand(preview)
        } catch {
          decision = { allow: false, reason: 'Không gửi được yêu cầu duyệt lệnh' }
        } finally {
          this.waitingPermission = Math.max(0, this.waitingPermission - 1)
          this.armIdleTimer()
        }
      } else if (this.o.gate && this.o.canRunCommands?.() === true) {
        this.waitingPermission++
        this.clearIdleTimer()
        try {
          const req: CommandApprovalRequest = { id: requestId, tool: 'command', ...preview }
          decision = await this.o.gate.request(req)
        } catch {
          decision = { allow: false, reason: 'Không gửi được yêu cầu duyệt lệnh' }
        } finally {
          this.waitingPermission = Math.max(0, this.waitingPermission - 1)
          this.armIdleTimer()
        }
      } else {
        decision = { allow: false, reason: COMMANDS_DISABLED_REASON }
      }
      if (decision.allow && this.o.isEdit?.() === false) {
        decision = { allow: false, reason: 'Chế độ hiện tại chỉ cho phép đọc.' }
      }
      if (decision.allow) {
        const checkpoints = this.o.getCheckpoints?.()
        if (checkpoints?.beginCommand && checkpoints.finishCommand && !this.pendingCommandCheckpoint) {
          try {
            const before = await captureWorkspaceSnapshot(this.o.root, {
              assertEditable: this.o.assertEditable,
              sourceExcludes: this.o.sourceExcludes
            })
            await checkpoints.beginCommand(before.files, before.existingPaths)
            this.pendingCommandCheckpoint = { finishCommand: checkpoints.finishCommand.bind(checkpoints) }
          } catch { /* bỏ qua checkpoint lệnh nếu vượt giới hạn hoặc có tệp chưa lưu */ }
        }
      }
    } else if (rememberRequest) {
      if (this.o.gate) {
        this.waitingPermission++
        this.clearIdleTimer()
        try {
          decision = await this.o.gate.request(rememberRequest)
        } catch {
          decision = { allow: false, reason: 'Không gửi được yêu cầu duyệt ghi bộ nhớ' }
        } finally {
          this.waitingPermission = Math.max(0, this.waitingPermission - 1)
          this.armIdleTimer()
        }
      } else {
        decision = { allow: false, reason: 'Không hiển thị được yêu cầu duyệt ghi bộ nhớ dự án.' }
      }
      if (decision.allow && this.o.isEdit?.() === false) {
        decision = { allow: false, reason: 'Chế độ Hỏi và Lập kế hoạch chỉ đọc: không ghi vào bộ nhớ dự án (nexgraph_remember).' }
      }
    } else if (fileEntries.length > 0) {
      // K07: Tăng Workspace Trust không bao giờ bỏ qua cổng duyệt ở chế độ Sửa; chỉ policy='auto' do người dùng bật mới tự duyệt tệp nguồn ngoài ALWAYS_ASK.
      const autoApprove = this.o.getPolicy?.() === 'auto' && fileEntries.every(({ request }) => !needsExplicitApproval(request.path))
      if (autoApprove) {
        decision = { allow: true }
      } else if (this.o.gate) {
        this.waitingPermission++
        this.clearIdleTimer()
        try {
          for (const { request } of fileEntries) {
            try { decision = await this.o.gate.request(request) } catch { decision = { allow: false, reason: 'Không gửi được yêu cầu duyệt' } }
            if (!decision.allow) break
          }
        } finally {
          this.waitingPermission = Math.max(0, this.waitingPermission - 1)
          this.armIdleTimer()
        }
      } else {
        decision = { allow: false, reason: 'Không hiển thị được yêu cầu duyệt cho thao tác này.' }
      }
      if (decision.allow && this.o.isEdit?.() === false) {
        decision = { allow: false, reason: 'Chế độ hiện tại chỉ cho phép đọc. Không thể ghi tệp.' }
      }
      if (decision.allow) {
        for (const { request, fingerprint } of fileEntries) {
          try {
            // H-02: kiểm tra lại `resolveInside` ngay trước khi cho ghi (chặn symlink/bảo vệ đổi giữa chừng).
            resolveInside(this.o.root, request.path)
            this.o.assertEditable?.(request.path)
            // SEC-05 / H-05 / K05: chống TOCTOU — xác minh SHA-256 + mtime tệp không đổi từ lúc dựng bản xem trước.
            const latest = this.captureEditFingerprint(request.path)
            if (
              !latest
              || latest.exists !== fingerprint.exists
              || latest.sha256 !== fingerprint.sha256
              || latest.mtimeMs !== fingerprint.mtimeMs
            ) {
              decision = {
                allow: false,
                reason: `Tệp ${request.path} đã thay đổi trên đĩa sau khi dựng bản xem trước. Hãy đọc lại tệp và tải lại diff.`
              }
              break
            }
          } catch (error) {
            decision = { allow: false, reason: error instanceof Error ? error.message : String(error) }
            break
          }
        }
      }
      if (decision.allow) {
        const source = isObject(data.source) ? data.source : null
        const tool = isObject(data.tool) ? data.tool : null
        const callKey =
          (tool && asString(tool.callID))
          || asString(data.callID)
          || asString(data.toolCallId)
          || (source && (asString(source.callID) || asString(source.toolCallId) || asString(source.id)))
          || NexSession.UNSCOPED_CALL_ID
        const fixups = this.crlfFixupsByCall.get(callKey) ?? new Map<string, string>()
        const edits = this.pendingEditsByCall.get(callKey) ?? new Map<string, FileContent | null>()
        for (const { request } of fileEntries) {
          if (request.before.includes('\r\n') || request.before.startsWith('\uFEFF')) {
            fixups.set(request.path, request.after)
          }
          if (this.o.getCheckpoints && !edits.has(request.path)) {
            edits.set(request.path, await this.readSnapshot(request.path))
          }
        }
        if (fixups.size > 0) this.crlfFixupsByCall.set(callKey, fixups)
        if (edits.size > 0) this.pendingEditsByCall.set(callKey, edits)
      }
    } else if (webRequest && this.o.gate) {
      this.waitingPermission++
      this.clearIdleTimer()
      try {
        decision = await this.o.gate.request(webRequest)
      } catch {
        decision = { allow: false, reason: 'Không gửi được yêu cầu duyệt' }
      } finally {
        this.waitingPermission = Math.max(0, this.waitingPermission - 1)
        this.armIdleTimer()
      }
    }

    const message = handleRejection(decision)
    try { await this.o.client.replyPermission(sessionId, requestId, decision.allow ? 'once' : 'reject', message) } catch { /* phiên đã đóng */ }
  }

  /**
   * Hộp duyệt cho quyền `edit` (H-02): chuẩn hoá đường dẫn + kiểm `resolveInside` (chặn `.env`, `.git/hooks`,
   * symlink trỏ ra ngoài và **dangling symlink**), rồi đọc tệp an toàn qua `readProjectFileBytes` (`O_NOFOLLOW`).
   */
  private editRequests(id: string, metadata: Record<string, unknown>, resources: string[]): FileApprovalEntry[] | string {
    const entries = Array.isArray(metadata.files)
      ? metadata.files.map((item) => isObject(item) ? { target: asString(item.file), diff: asString(item.patch) } : { target: '', diff: '' })
      : [{ target: asString(metadata.filepath) || resources[0] || '', diff: asString(metadata.diff) }]
    if (entries.length === 0) return 'Yêu cầu sửa không kèm tệp nào.'
    const requests: FileApprovalEntry[] = []
    for (const [index, entry] of entries.entries()) {
      const path = this.projectRelative(entry.target)
      if (!path) return `Không sửa được ${entry.target || '(không rõ tệp)'}: đường dẫn nằm ngoài dự án.`
      try {
        resolveInside(this.o.root, path)
      } catch (error) {
        return error instanceof Error ? error.message : `Không sửa được ${path}: đường dẫn không được phép.`
      }
      if (this.o.assertEditable) {
        try {
          this.o.assertEditable(path)
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
      }
      const loaded = this.readProjectFileWithFingerprint(path)
      if (loaded === null) return `Không đọc được ${path} an toàn (symlink ra ngoài dự án hoặc lỗi quyền), nên không sửa.`
      const after = applyUnifiedPatch(loaded.text, entry.diff)
      if (after === null) {
        return `Không dựng được bản xem trước cho ${path}: đoạn cần thay không khớp nội dung hiện tại của tệp. ` +
          'Đọc lại tệp rồi gửi oldString khớp nguyên văn (xuống dòng thật, không viết \\n dạng chữ).'
      }
      requests.push({
        request: { id: entries.length === 1 ? id : `${id}#${index + 1}`, tool: 'write', path, before: loaded.text, after },
        fingerprint: loaded.fingerprint
      })
    }
    return requests
  }

  private captureEditFingerprint(relPath: string): EditFingerprint | null {
    return this.readProjectFileWithFingerprint(relPath)?.fingerprint ?? null
  }

  /** Đọc nội dung tệp kèm dấu vết SHA-256 + mtimeMs để kiểm tra chống TOCTOU ngay trước khi duyệt ghi. */
  private readProjectFileWithFingerprint(relPath: string): { text: string; fingerprint: EditFingerprint } | null {
    if (this.o.readFile) {
      try {
        const abs = resolveInside(this.o.root, relPath)
        const text = this.o.readFile(abs)
        let mtimeMs: number | null = null
        try { mtimeMs = lstatSync(abs).mtimeMs } catch { /* mock readFile không gắn tệp thật */ }
        return {
          text,
          fingerprint: { exists: true, sha256: createHash('sha256').update(text, 'utf8').digest('hex'), mtimeMs }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { text: '', fingerprint: { exists: false, sha256: null, mtimeMs: null } }
        }
        return null
      }
    }
    try {
      const abs = resolveInside(this.o.root, relPath)
      const bytes = readProjectFileBytes(this.o.root, relPath)
      const stat = lstatSync(abs)
      if (stat.isSymbolicLink() || !stat.isFile()) return null
      return {
        text: bytes.toString('utf8'),
        fingerprint: { exists: true, sha256: createHash('sha256').update(bytes).digest('hex'), mtimeMs: stat.mtimeMs }
      }
    } catch (error) {
      if (error instanceof FsError && error.code === 'file_not_found') {
        return { text: '', fingerprint: { exists: false, sha256: null, mtimeMs: null } }
      }
      return null
    }
  }

  private projectRelative(path: string): string | null {
    if (!path) return null
    try {
      const rel = toProjectRelative(this.o.root, path)
      const normalized = rel.split(sep).join('/')
      if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || isAbsolute(normalized)) return null
      return normalized
    } catch {
      // Gốc chưa tồn tại trên đĩa (ví dụ unit test): fallback về phép tính đường dẫn chuẩn.
      const absolute = isAbsolute(path) ? path : resolve(this.o.root, path)
      const rel = relative(this.o.root, absolute)
      if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) return null
      return rel.split(sep).join('/')
    }
  }
}
