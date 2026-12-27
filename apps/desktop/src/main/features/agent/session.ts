import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, posix } from 'node:path'
import type {
  AgentImageContent, AgentModel, AgentModelLookup, AgentSession, AgentSessionEvent, AgentSessionPromptOptions, ContextUsage
} from './types'

export type { AgentImageContent, AgentModel, AgentModelLookup, AgentSession, AgentSessionEvent, AgentSessionPromptOptions, ContextUsage } from './types'

import {
  type AgentActivityEventInput, type AgentActivityTimeline,
  type AgentCheckpointInfo, type AgentContextItem, type AgentContextItemM5Extension, type AgentContextUsage,
  type AgentEvent, type AgentExecutionPolicy,
  type AgentExecutionSettings, type AgentMode, type AgentPromptOptions, type AgentRollbackResult, type AgentSessionInfo, type AgentSessionSnapshot,
  type AgentTask, type AgentToolRun, type AgentUsage, type AiConsentTarget, type ApprovalRequest,
  type BranchPreviewResult, type CompactionPreviewResult,
  createEmptyActivityTimeline, type DeliveryQueueItem, type DeliveryQueueKind, type ForkSessionRequest,
  type HunkRollbackPreview, type HunkRollbackResult, normalizeConsentTarget,
  type SessionDeliveryState, type SessionRewindResult, sameConsentTarget
} from '@nexgraph/contracts/agent-types'
import type { EngineApi } from '../../platform/engine/api'
import { FsError, resolveInside } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'
import {
  type ApprovalGate, commitApprovedWrite, createApprovalGate,
  formatApprovalPreviewForNex, formatHunkRollbackPreviewForNex, toProjectRelative
} from './approval'
import { ARTIFACT_THRESHOLD_BYTES, defaultArtifactStore } from './artifacts'
import { assertCodeRollbackAllowed, buildConversationOnlyRewindResult, CheckpointStore } from './checkpoints'
import { evaluateCitations, refreshCitationHashes, snapCitationsToSymbols } from './citations'
import type { CompactionSourceMessage } from './compaction'
import { prepareAgentContext } from './context'
import { contextTooSmall, smallContextMessage } from './context-window'
import { formatDeliveryStateForNex, MidTurnSteerTracker, type ReconcileDeliveryResult, SessionDeliveryQueue } from './delivery-queue'
import {
  buildHunkRollbackPreview,
  executeHunkRollback,
  type HunkRequiredGroupInput,
  type HunkRollbackOptions
} from './hunk-rollback'
import {
  applyInvestigationProposalWithApproval,
  type InvestigationApplyResult,
  type InvestigationProposalOutcome,
  type InvestigationProposalPayload,
  type InvestigationRecord,
  type InvestigationStoreAdapter,
  proposeInvestigationUpdate
} from './investigation'
import { ToolLoopMonitor, type ToolLoopWarning } from './loop-guard'
import { NexHttpError } from './nex/client'
import type { NexProvider } from './nex/config'
import { TaskExecution } from './process-tools'
import type { NexGraphSessionLog } from './session-log'
import { type SessionLineageInfo, type SessionScope, SessionStore, type StoredSession } from './session-store'
import { addUsage, emptyUsage, messageText, replayHistory, transcript, transcriptUsage, transcriptUsageEvents, type UsageEventInput, usageFromMessage } from './session-transcript'
import { modeInstruction } from './skill'
import { previewWrite, toolsFor } from './tool-profiles'

/** Lỗi có mã kế thừa `UserError` để `toIpcResult` chuyển nguyên về renderer mà tầng platform không cần import `features/`. */
export class AgentError extends UserError {
  constructor(code: string, message: string) {
    super(code, message)
    this.name = 'AgentError'
  }
}

type Model = AgentModel
export type PiSession = AgentSession

/**
 * Sàn đầu ra mỗi lượt gọi model. SDK kẹp `maxTokens` theo cửa sổ ngữ cảnh còn trống và có thể trả 1;
 * provider thật (OpenAI, vLLM, OpenRouter…) từ chối `max_output_tokens < 16`, nên khi không đủ chỗ
 * phải báo lỗi rõ ràng thay vì gửi một request chắc chắn hỏng.
 */
export const MIN_OUTPUT_TOKENS = 1024
export const CONTEXT_WINDOW_MESSAGE = 'Ngữ cảnh vượt giới hạn mô hình — tăng context window hoặc rút gọn câu hỏi.'
/** Mã/câu lỗi do chính app phát hiện trước khi gửi (không phải chuỗi thô của SDK). */
export type ProviderFailure = { code: string; message: string; detail?: string }

/**
 * Lỗi ngữ cảnh trước khi gửi. Cửa sổ dưới `MIN_CONTEXT_WINDOW` là mức thật của model (system prompt + công cụ
 * không vừa) nên phải chỉ đúng số token và khuyên đổi model, không khuyên "tăng context window".
 */
export function contextWindowFailure(window?: number): ProviderFailure {
  return contextTooSmall(window)
    ? { code: 'ai_context_small', message: smallContextMessage(window) }
    : { code: 'ai_context_window', message: CONTEXT_WINDOW_MESSAGE }
}

/** Trường số token đầu ra trong payload đã dựng của từng API (OpenAI dùng `max_completion_tokens`). */
export const outputTokensOf = (payload: unknown): number | undefined => {
  if (!payload || typeof payload !== 'object') return undefined
  for (const field of ['max_completion_tokens', 'max_tokens', 'max_output_tokens'] as const) {
    const value = (payload as Record<string, unknown>)[field]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}
export type SessionSpec = {
  cwd: string
  agentDir: string
  tools: string[]
  modelRuntime: AgentModelLookup
  model: Model
  sessionManager?: NexGraphSessionLog
  /** ID phiên OpenCode đã lưu (nếu có) để Nex tiếp tục phiên trong opencode.db. */
  ocId?: string | null
  /** ID phiên OpenCode gốc cần tách nhánh (`POST /api/session/:id/fork`). */
  forkFromOcId?: string | null
  /** Gọi khi có ID phiên OpenCode mới để SessionStore lưu lại. */
  onOcId?: (ocId: string) => void
  /** Lịch sử hội thoại JSONL để phát lại khi không còn phiên OpenCode trên sidecar. */
  replayHistory?: () => { role: 'user' | 'assistant'; text: string }[]
  projectId?: string
  gate?: ApprovalGate
  getMode?: () => AgentMode
  getPolicy?: () => AgentExecutionPolicy
  getTask?: () => TaskExecution | null
  assertEditable?: (file: string) => void
  sourceExcludes?: () => Promise<string[]>
  onCheckpoint?: () => void
  beforeModelTurn?(): void
  /** Lỗi do app phát hiện trước khi gửi (cửa sổ ngữ cảnh, HTTP 4xx): main biết mã chính xác. */
  onProviderFailure?(failure: ProviderFailure): void
  /** Tín hiệu đóng phiên: cho runtime Nex dừng tiến trình ngay cả khi đang khởi động. */
  signal?: AbortSignal
}

export type AgentAccounts = {
  readonly modelRuntime: AgentModelLookup
  getSelectedModel(): { provider: string; id: string } | null
  hasConsent(projectId: string, target: AiConsentTarget): Promise<boolean>
  getConsentTarget?(): Promise<AiConsentTarget | null>
  sessionIdentity?(): string
  selectedModelPricing?(): 'known' | 'unknown' | 'free' | 'subscription' | 'local' | undefined
  /** false khi cửa sổ ngữ cảnh của model chỉ là giá trị mặc định (model tuỳ chỉnh chưa khai báo): khi đó không hiện vòng context. */
  selectedModelWindowKnown?(): boolean
  /** Nhà cung cấp OpenAI-compatible đang chọn cho runtime Nex; null khi là OAuth/built-in (N1-A1 chỉ hỗ trợ custom). */
  nexProvider?(): NexProvider | null
  /** Xoá API key đã lưu khi provider báo key hết hạn (chống kẹt 401 vô thời hạn); vắng = không hỗ trợ. */
  clearExpiredApiKey?(providerId: string): Promise<void>
}

export type AgentDeps = {
  api: EngineApi
  dataDir: string
  accounts(): Promise<AgentAccounts>
  rootOf(projectId: string): Promise<string>
  emit(projectId: string, e: AgentEvent): void
  createSession?: (spec: SessionSpec) => Promise<AgentSession>
  editorState?(projectId: string): { file: string; dirty: boolean }[]
  getToolPolicyText?(projectId: string): Promise<string> | string
  getRuntimeCapabilitiesText?(projectId: string): Promise<string> | string
  getSessionUsageText?(projectId: string, sessionId?: string): Promise<string> | string
  getContextCompactionText?(projectId: string, sessionId?: string): Promise<string> | string
  getSessionDeliveryText?(projectId: string, sessionId?: string): Promise<string> | string
  getBranchPreviewText?(
    projectId: string,
    item: Extract<AgentContextItem, { kind: 'branch_preview' }>
  ): Promise<string> | string
  getDiagramPlanData?(
    projectId: string,
    item: Extract<AgentContextItem, { kind: 'diagram_plan' }>
  ): Promise<Record<string, unknown>>
  getDiagramReviewText?(
    projectId: string,
    item: Extract<AgentContextItem, { kind: 'diagram_review' }>
  ): Promise<string> | string
  getExportPreviewText?(
    projectId: string,
    item: Extract<AgentContextItem, { kind: 'export_preview' }>
  ): Promise<string> | string
  getSessionFormText?(
    projectId: string,
    item: Extract<AgentContextItemM5Extension, { kind: 'session_form' }>
  ): Promise<string> | string
  getTasksStatusText?(
    projectId: string,
    item: Extract<AgentContextItemM5Extension, { kind: 'tasks_status' }>
  ): Promise<string> | string
  getComposerDraftText?(
    projectId: string,
    item: Extract<AgentContextItemM5Extension, { kind: 'composer_draft' }>
  ): Promise<string> | string
}

const missingRuntime = (): Promise<AgentSession> =>
  Promise.reject(new AgentError('ai_not_configured', 'Runtime Nex (OpenCode) chưa được cấu hình.'))

type Recipient = {
  target: AiConsentTarget
  model: Model
  modelRuntime: AgentModelLookup
  isCurrent(): boolean
  account: string
  pricing: 'known' | 'unknown' | 'free' | 'subscription' | 'local'
  windowKnown: boolean
}

// stopped: đang dừng/đã đóng, yêu cầu duyệt mới bị từ chối ngay; lượt mới bỏ cờ.
type Entry = {
  gate: ApprovalGate
  session: Promise<AgentSession>
  target: AiConsentTarget
  isCurrent(): boolean
  busy: boolean
  text: string
  stopped: boolean
  dispatchBlocked: boolean
  stored: StoredSession
  task?: AgentTask
  execution?: TaskExecution
  controller?: AbortController
  closeController: AbortController
  taskUsage: AgentUsage
  tools: Map<string, AgentToolRun>
  pricing: Recipient['pricing']
  windowKnown: boolean
  /** Số context đã báo cuối cùng, để chỉ phát sự kiện khi đổi. */
  context: AgentContextUsage | null
  /** Mẫu loại trừ từ Engine (SourcePolicy) được nạp khi mở phiên để lọc artifact đầu ra OpenCode. */
  excludePatterns?: string[]
  excludePatternsFailed?: boolean
  /** Phiên đã tạo xong (entry.session còn đang chờ thì chưa có). */
  live?: AgentSession
  /** Lỗi provider do app phát hiện ở lượt đang chạy (cửa sổ ngữ cảnh, HTTP 4xx) — chính xác hơn chuỗi thô của SDK. */
  providerFailure?: ProviderFailure
  failed?: boolean
  pendingApprovals?: Map<string, ApprovalRequest>
}

function selectedModel(accounts: AgentAccounts): Model | undefined {
  const selected = accounts.getSelectedModel()
  if (!selected || typeof selected.provider !== 'string' || typeof selected.id !== 'string') return undefined
  return accounts.modelRuntime.getModel(selected.provider, selected.id)
}

const targetFor = (model: Model | undefined): AiConsentTarget | null =>
  model ? normalizeConsentTarget(model.provider, model.baseUrl) : null

const STATUS_LEADING = /^\s*(?:HTTP\s*)?([45]\d\d)\b/
const STATUS_ANY = /\b([45]\d\d)\b/
/** Mã HTTP của provider trong chuỗi lỗi; ưu tiên dạng `400: {…}` (pi ghép status + body). */
const statusOf = (raw: string): number | undefined => {
  const match = STATUS_LEADING.exec(raw) ?? STATUS_ANY.exec(raw)
  return match ? Number(match[1]) : undefined
}
const NETWORK = /fetch failed|connection error|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timed? ?out|network|socket|terminated|stream ended|premature close|other side closed|EPIPE|UND_ERR_SOCKET|hang up|reset by peer/i

/** Khoá đang active (do AccountService đăng ký) để che cả giá trị không theo mẫu `sk-*`. */
const activeSecrets = new Set<string>()
export const rememberSecret = (key?: string | null): void => {
  if (!key || key.length < 6) return
  activeSecrets.add(key)
  if (activeSecrets.size > 32) {
    const oldest = activeSecrets.values().next().value
    if (oldest !== undefined) activeSecrets.delete(oldest)
  }
}

/**
 * Gỡ mọi dạng khoá biết được (giá trị key đang active, `sk-`, `gsk_`, `AIza`, OAuth JWT, Bearer)
 * rồi cắt ngắn: chi tiết lỗi nhà cung cấp không đi nguyên văn ra renderer.
 */
export const cleanAgentText = (raw: string, limit = 32_000): string => {
  let s = raw
  for (const secret of activeSecrets) s = s.split(secret).join('***')
  return s
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '***')
    .replace(/\b(sk-|gsk_|AIza|xoxb-|ghp_)[A-Za-z0-9_-]{6,}/gi, '$1***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .slice(0, limit)
}
export const scrub = (raw: string): string => cleanAgentText(raw, 200)

/** Thông điệp ngắn của provider trong body lỗi (JSON `error.message`/`message` hoặc văn bản), đã che khoá và cắt ngắn. */
export const providerDetail = (raw: string, limit = 300): string | undefined => {
  const text = raw.trim()
  if (!text) return undefined
  const start = text.indexOf('{')
  if (start >= 0) {
    try {
      const value = JSON.parse(text.slice(start)) as { error?: unknown; message?: unknown }
      const error = value.error
      const message = typeof error === 'string' ? error
        : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string' ? (error as { message: string }).message
          : typeof value.message === 'string' ? value.message : ''
      if (message.trim()) return scrub(message.trim()).slice(0, limit)
    } catch { /* không phải JSON: dùng nguyên văn bên dưới */ }
  }
  const plain = scrub(text.replace(/\s+/g, ' ')).slice(0, limit)
  return plain || undefined
}

/**
 * Phân loại lỗi HTTP của nhà cung cấp thành mã người dùng hiểu được. Chỉ lỗi mạng mới là `ai_unreachable`;
 * 4xx nói rõ sai key / sai model / yêu cầu không hợp lệ, kèm thông điệp ngắn (đã che khoá) của provider.
 */
export function classifyProviderStatus(status: number, body?: string): ProviderFailure {
  const detail = body === undefined ? undefined : providerDetail(body)
  const withDetail = (failure: ProviderFailure): ProviderFailure => detail ? { ...failure, detail } : failure
  if (status === 401 || status === 403) return withDetail({ code: 'ai_unauthorized', message: 'API key bị từ chối. Kiểm tra lại trong Cài đặt.' })
  if (status === 404) return withDetail({ code: 'ai_model_not_found', message: 'Không tìm thấy mô hình ở nhà cung cấp. Kiểm tra tên mô hình trong Cài đặt.' })
  if (status === 429) return withDetail({ code: 'ai_rate_limited', message: 'Đã chạm hạn mức hoặc giới hạn tốc độ của nhà cung cấp. Kiểm tra hạn mức rồi thử lại.' })
  // 408/504 là hết thời gian chờ của máy chủ, không phải yêu cầu sai.
  if (status === 408 || status === 504) return withDetail({ code: 'ai_unreachable', message: 'Không kết nối được tới nhà cung cấp AI.' })
  if (status >= 500) return withDetail({ code: 'ai_provider_error', message: 'Nhà cung cấp AI tạm thời gặp lỗi.' })
  return withDetail({ code: 'ai_bad_request', message: 'Nhà cung cấp AI từ chối yêu cầu.' })
}

const FREE_LIMIT_MESSAGE = 'Model miễn phí OpenCode đã chạm hạn mức tạm thời hoặc chưa đăng nhập. Hãy thử lại sau, chọn model miễn phí khác (ví dụ deepseek-v4.1-flash-free), hoặc kết nối tài khoản dự phòng trong Cài đặt.'

/** Phân loại chuỗi lỗi thô của provider (dùng khi không có mã HTTP riêng, ví dụ "Kiểm tra kết nối"). */
export function classifyProviderError(raw: string): ProviderFailure {
  // Cổng model miễn phí của OpenCode (Nex): hết hạn mức thật hoặc chưa đăng nhập; nói rõ cách xử lý ([NEX-free-limit-msg]).
  if (/FreeUsageLimit|free usage limit|provider\.free-limit/i.test(raw)) return { code: 'ai_rate_limited', message: FREE_LIMIT_MESSAGE }
  // Key hết hạn thường không kèm mã HTTP trong chuỗi lỗi của SDK: nhận diện theo câu chữ để phân loại đúng và dọn key kẹt.
  if (/api[_ ]key has expired|key has expired|api key.*hết hạn|hết hạn.*api key/i.test(raw)) {
    const detail = providerDetail(raw)
    const failure: ProviderFailure = { code: 'ai_unauthorized', message: 'API key đã hết hạn. Hãy lấy key mới trong Cài đặt rồi gửi lại.' }
    return detail ? { ...failure, detail } : failure
  }
  const status = statusOf(raw)
  if (status) return classifyProviderStatus(status, raw)
  if (NETWORK.test(raw)) return { code: 'ai_unreachable', message: 'Không kết nối được tới nhà cung cấp AI.' }
  return { code: 'ai_error', message: 'Trợ lý AI gặp lỗi' }
}

/** Ánh xạ lỗi nhà cung cấp sang mã/câu tiếng Việt, dùng lại mã của chat.ts cũ. */
function providerError(raw: string, failure?: ProviderFailure): Extract<AgentEvent, { type: 'error' }> {
  if (failure) return { type: 'error', ...failure }
  return { type: 'error', ...classifyProviderError(raw) }
}
const CANCELLED: AgentEvent = { type: 'error', code: 'ai_cancelled', message: 'Đã dừng' }
const PROVIDER_CHANGED = { type: 'error', code: 'ai_provider_changed', message: 'Nhà cung cấp AI đã thay đổi. Hãy kiểm tra đích nhận và gửi lại câu hỏi.' } as const
const providerChanged = () => new AgentError(PROVIDER_CHANGED.code, PROVIDER_CHANGED.message)

/**
 * Lỗi do chính app tạo ra (AgentError hoặc lỗi có mã `ai_*` gắn kèm, ví dụ runtime Nex thiếu
 * binary) phải giữ nguyên mã/câu của nó thay vì bị nuốt thành `ai_error` chung chung khi phân
 * loại chuỗi lỗi thô của provider. Lỗi khởi động tiến trình Nex (NexStartError) giữ câu gốc
 * ở `detail` để người dùng thấy tiến trình chết vì sao.
 */
function codedFailure(error: unknown): Extract<AgentEvent, { type: 'error' }> | null {
  if (error instanceof AgentError) return { type: 'error', code: error.code, message: scrub(error.message) }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.startsWith('ai_')) return { type: 'error', code, message: scrub(error.message) }
    if (error.name === 'NexStartError') return { type: 'error', code: 'ai_error', message: 'Trợ lý AI gặp lỗi', detail: scrub(error.message) }
  }
  return null
}

/** Số context của phiên theo Pi; null khi chưa đáng tin: chưa có số nào (phiên trống, vừa tóm tắt) hoặc cửa sổ model chỉ là giá trị mặc định. `model` (đang chọn) thắng model của phiên Pi, vì phiên chỉ đổi model ở lượt gửi kế tiếp. */
function contextOf(entry: Pick<Entry, 'windowKnown' | 'live'>, model?: Pick<Model, 'contextWindow'>): AgentContextUsage | null {
  let usage: ContextUsage | undefined
  try { usage = entry.windowKnown ? entry.live?.getContextUsage?.() : undefined } catch { return null }
  const tokens = usage?.tokens
  const size = model?.contextWindow ?? usage?.contextWindow
  if (typeof tokens !== 'number' || typeof size !== 'number' || !(tokens > 0) || !(size > 0) || !Number.isFinite(tokens) || !Number.isFinite(size)) return null
  return { tokens: Math.round(tokens), window: Math.round(size) }
}

/** A project has one live run, with durable Pi sessions isolated by account and destination. */
export class AgentService {
  private readonly entries = new Map<string, Entry>()
  private readonly opening = new Map<string, Promise<Entry | undefined>>()
  private readonly modes = new Map<string, AgentMode>()
  private readonly executionSettings = new Map<string, AgentExecutionSettings>()
  private readonly starting = new Map<string, number>()
  private readonly generations = new Map<string, number>()
  private readonly rollbacks = new Set<string>()
  private readonly forking = new Set<string>()
  private readonly pendingFork = new Map<string, string>()
  private readonly disposing = new Set<Promise<void>>()
  private readonly store: SessionStore
  private readonly deliveryQueue = new SessionDeliveryQueue()
  private readonly steerTracker = new MidTurnSteerTracker()
  private readonly loopMonitor = new ToolLoopMonitor()
  private readonly preservedRollbackPreviews = new Map<string, HunkRollbackPreview>()

  constructor(private readonly deps: AgentDeps) {
    this.store = new SessionStore(deps.dataDir)
  }

  private active(projectId: string, generation: number): boolean {
    return (this.generations.get(projectId) ?? 0) === generation
  }

  private invalidate(projectId: string): void {
    this.generations.set(projectId, (this.generations.get(projectId) ?? 0) + 1)
    this.starting.delete(projectId)
    this.pendingFork.delete(projectId)
  }

  getMode(projectId: string): AgentMode { return this.modes.get(projectId) ?? 'ask' }
  getExecution(projectId: string): AgentExecutionSettings {
    return { ...(this.executionSettings.get(projectId) ?? { policy: 'review', allowCommands: false }) }
  }
  getPolicy(projectId: string): AgentExecutionPolicy { return this.getExecution(projectId).policy }
  setPolicy(projectId: string, policy: AgentExecutionPolicy): void {
    this.setExecution(projectId, { ...this.getExecution(projectId), policy })
  }
  setExecution(projectId: string, settings: AgentExecutionSettings): void {
    if (!settings || (settings.policy !== 'review' && settings.policy !== 'auto') || typeof settings.allowCommands !== 'boolean') {
      throw new AgentError('bad_param', 'Quyền thực thi không hợp lệ')
    }
    this.assertIdle(projectId)
    this.executionSettings.set(projectId, { ...settings })
  }

  setMode(projectId: string, mode: AgentMode): void {
    if (!['ask', 'plan', 'edit'].includes(mode)) throw new AgentError('bad_param', 'Chế độ trợ lý không hợp lệ')
    const entry = this.entries.get(projectId)
    entry?.gate.denyAll('Đã đổi chế độ')
    this.modes.set(projectId, mode)
    void entry?.session.then((session) => session.setActiveToolsByName(toolsFor(this.getMode(projectId), projectId))).catch(() => {})
    if (mode !== 'edit' && entry?.busy && entry.execution?.allowCommands) void this.abort(projectId)
  }

  approve(projectId: string, id: string, allow: boolean, feedback?: string): void {
    const entry = this.entries.get(projectId)
    if (entry && !this.discardIfStale(projectId, entry)) entry.gate.resolve(id, allow, feedback)
  }
  reopenApproval(projectId: string, rejectedRequestId: string): ApprovalRequest | null {
    const entry = this.entries.get(projectId)
    if (!entry || this.discardIfStale(projectId, entry)) return null
    let reopened: ApprovalRequest | null = null
    reopened = entry.gate.reopen?.(rejectedRequestId, async (decision, approved) => {
      try {
        if (!decision.allow) {
          if (
            decision.reason &&
            decision.reason !== 'Người dùng từ chối thao tác này' &&
            decision.reason !== 'Đã dừng' &&
            decision.reason !== 'Đã đổi chế độ' &&
            decision.reason !== 'Đã đóng dự án' &&
            decision.reason !== 'Đã đổi hội thoại'
          ) {
            this.deps.emit(projectId, { type: 'write_conflict', message: decision.reason })
          }
          return
        }
        if (approved) {
          if (this.getMode(projectId) !== 'edit') {
            this.deps.emit(projectId, { type: 'write_conflict', message: 'Chế độ hiện tại chỉ cho phép đọc. Không thể ghi tệp.' })
            return
          }
          this.assertEditable(projectId, approved.path, entry.stored.scope.root)
          const res = await commitApprovedWrite(entry.stored.scope.root, entry.gate, approved, { sessionId: entry.stored.record.id })
          if (res.ok) {
            void this.refreshGraph(projectId)
          } else {
            this.deps.emit(projectId, { type: 'write_conflict', message: res.reason })
          }
          return
        }
        this.deps.emit(projectId, {
          type: 'write_conflict',
          message: 'Đề xuất không phải thao tác sửa tệp đã kết thúc ở lượt trước; hãy gửi lại yêu cầu để Nex thực thi.'
        })
      } catch (error) {
        this.deps.emit(projectId, {
          type: 'write_conflict',
          message: error instanceof Error ? error.message : String(error)
        })
      }
    }) ?? null
    if (!reopened) return null
    entry.pendingApprovals ??= new Map()
    entry.pendingApprovals.set(reopened.id, reopened)
    this.recordActivity(entry, {
      sessionId: entry.stored.record.id,
      turnId: entry.task?.id ?? entry.stored.record.id,
      kind: 'approval',
      approvalId: reopened.id,
      approvalPath: 'path' in reopened && typeof reopened.path === 'string' ? reopened.path : undefined,
      toolName: reopened.tool,
      timestamp: Date.now()
    })
    this.deps.emit(projectId, { type: 'approval', request: reopened })
    return reopened
  }
  previewApprovalForContext(
    projectId: string,
    requestId?: string,
    feedback?: string,
    opts?: { hunkIds?: string[]; taskId?: string }
  ): string | null {
    const entry = this.entries.get(projectId)
    const targetTaskId = opts?.taskId ?? entry?.task?.id ?? entry?.stored.record.task?.id
    if (targetTaskId) {
      const preserved = this.preservedRollbackPreviews.get(`${projectId}:${targetTaskId}`)
      if (preserved && (opts?.taskId || opts?.hunkIds?.length || requestId === `rollback:${targetTaskId}`)) {
        return formatHunkRollbackPreviewForNex(preserved, { feedback, hunkIds: opts?.hunkIds })
      }
    }
    if (!entry) {
      if (targetTaskId) {
        const preserved = this.preservedRollbackPreviews.get(`${projectId}:${targetTaskId}`)
        if (preserved) return formatHunkRollbackPreviewForNex(preserved, { feedback, hunkIds: opts?.hunkIds })
      }
      return null
    }
    const rejected = entry.gate.getRejectedProposals?.() ?? []
    const matchedRejected = requestId
      ? rejected.find((r) => r.request.id === requestId)
      : rejected.at(-1)
    if (matchedRejected) {
      return formatApprovalPreviewForNex(matchedRejected.request, {
        sessionId: matchedRejected.binding.sessionId,
        taskId: matchedRejected.binding.taskId ?? targetTaskId,
        hunkIds: opts?.hunkIds,
        status: 'rejected',
        feedback: feedback ?? matchedRejected.feedback,
        reason: matchedRejected.reason,
        fileVersion: matchedRejected.binding.fileVersion
      })
    }
    const pendingList = [...(entry.pendingApprovals?.values() ?? [])]
    const matchedPending = requestId
      ? pendingList.find((r) => r.id === requestId)
      : pendingList.at(-1)
    if (!matchedPending) {
      if (targetTaskId) {
        const preserved = this.preservedRollbackPreviews.get(`${projectId}:${targetTaskId}`)
        if (preserved) return formatHunkRollbackPreviewForNex(preserved, { feedback, hunkIds: opts?.hunkIds })
      }
      return null
    }
    const binding = entry.gate.getBinding?.(matchedPending.id)
    return formatApprovalPreviewForNex(matchedPending, {
      sessionId: entry.stored.record.id,
      taskId: binding?.taskId ?? targetTaskId,
      hunkIds: opts?.hunkIds,
      status: 'pending',
      feedback,
      fileVersion: binding?.fileVersion
    })
  }
  private investigationStoreAdapter(): InvestigationStoreAdapter {
    const api = this.deps.api
    const toRecord = (item: Awaited<ReturnType<EngineApi['listInvestigations']>>[number]): InvestigationRecord => ({
      id: item.id,
      project_id: item.project_id ?? '',
      title: item.title,
      status: item.status === 'resolved' ? 'verified' : item.status,
      version: item.version,
      created_at: item.created_at ?? item.updated_at,
      updated_at: item.updated_at,
      session_id: item.session_id ?? null,
      shared: item.shared,
      hypothesis: item.hypothesis,
      claims: (item.claims ?? []).map((c) => ({
        id: c.claimId,
        text: c.text,
        role: c.role,
        supported: c.claimSupported
      })),
      questions: item.questions,
      evidence: item.evidence,
      revisions: item.revisions,
      old_content: item.old_content,
      new_content: item.new_content
    })
    return {
      async list(projectId: string): Promise<InvestigationRecord[]> {
        return (await api.listInvestigations(projectId)).map(toRecord)
      },
      async get(projectId: string, id: string): Promise<InvestigationRecord | null> {
        const all = await api.listInvestigations(projectId)
        const found = all.find((item) => item.id === id)
        return found ? toRecord(found) : null
      },
      async save(projectId: string, input): Promise<InvestigationRecord> {
        const saved = await api.saveInvestigation(projectId, {
          ...input,
          claims: input.claims.map((c) => ({
            claimId: c.id,
            text: c.text,
            role: c.role,
            anchorValid: c.supported,
            claimSupported: c.supported,
            evidenceIds: []
          }))
        })
        return toRecord(saved)
      }
    }
  }
  async proposeInvestigation(
    projectId: string,
    proposal: Omit<InvestigationProposalPayload, 'projectId' | 'sessionId'>
  ): Promise<InvestigationProposalOutcome> {
    const entry = this.entries.get(projectId)
    const sessionId = entry?.stored.record.id ?? 'default'
    return proposeInvestigationUpdate({
      getMode: () => this.getMode(projectId),
      sessionId,
      store: this.investigationStoreAdapter(),
      proposal: { ...proposal, projectId, sessionId }
    })
  }
  async applyInvestigationProposal(
    projectId: string,
    proposal: Omit<InvestigationProposalPayload, 'projectId' | 'sessionId'>
  ): Promise<InvestigationApplyResult> {
    const entry = this.entries.get(projectId)
    const sessionId = entry?.stored.record.id ?? 'default'
    const store = this.investigationStoreAdapter()
    const gate: Pick<ApprovalGate, 'request'> = entry?.gate ?? {
      request: async () => ({ allow: false, reason: 'No active session gate' })
    }
    return applyInvestigationProposalWithApproval({
      gate,
      getMode: () => this.getMode(projectId),
      sessionId,
      store,
      proposal: { ...proposal, projectId, sessionId }
    })
  }
  pending(projectId: string): number { return this.entries.get(projectId)?.gate.pending() ?? 0 }

  /** Có lượt đang chạy hoặc đang chờ duyệt ở bất kỳ dự án nào (chặn đổi runtime giữa lượt). */
  hasActiveTurn(): boolean {
    if (this.starting.size > 0 || this.forking.size > 0) return true
    for (const entry of this.entries.values()) {
      if (entry.busy || entry.gate.pending() > 0) return true
    }
    return false
  }

  private assertIdle(projectId: string): void {
    if (this.rollbacks.has(projectId) || this.forking.has(projectId) || this.starting.has(projectId) || this.entries.get(projectId)?.busy) {
      throw new AgentError('agent_busy', 'Trợ lý đang chạy tác vụ. Bấm Dừng trước khi đổi hội thoại hoặc quyền thực thi.')
    }
  }

  private async recipient(): Promise<Recipient | undefined> {
    const accounts = await this.deps.accounts()
    const model = selectedModel(accounts)
    if (!model) return
    const target = accounts.getConsentTarget ? await accounts.getConsentTarget() : targetFor(model)
    if (!target) return
    const identity = accounts.sessionIdentity?.() ?? 'legacy-local-account'
    // The sync identity detects save/login/logout while a run is active. The
    // resolved consent account also covers keys supplied by the provider runtime.
    const account = JSON.stringify([identity, target.accountId ?? null])
    const originalEndpoint = model.baseUrl
    const isCurrent = () => {
      const selected = selectedModel(accounts)
      return !!selected && selected.provider === model.provider && selected.baseUrl === originalEndpoint &&
        (accounts.sessionIdentity?.() ?? 'legacy-local-account') === identity
    }
    return { target, model, modelRuntime: accounts.modelRuntime, isCurrent, account, pricing: accounts.selectedModelPricing?.() ?? 'unknown', windowKnown: accounts.selectedModelWindowKnown?.() ?? true }
  }

  private scope(projectId: string, root: string, recipient: Recipient): SessionScope {
    return { projectId, root, provider: recipient.target.provider, baseUrl: recipient.target.baseUrl, account: recipient.account }
  }

  async listSessions(projectId: string): Promise<AgentSessionInfo[]> {
    const recipient = await this.recipient()
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    if (!recipient) return []
    if (!recipient.isCurrent()) throw providerChanged()
    return this.store.list(this.scope(projectId, root, recipient))
  }

  async listSessionLineage(projectId: string): Promise<SessionLineageInfo[]> {
    const recipient = await this.recipient()
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    if (!recipient) return []
    if (!recipient.isCurrent()) throw providerChanged()
    return this.store.listWithLineage(this.scope(projectId, root, recipient))
  }

  async previewBranch(projectId: string, request: ForkSessionRequest): Promise<BranchPreviewResult> {
    if (!request || typeof request.sessionId !== 'string') throw new AgentError('bad_param', 'Thiếu mã hội thoại cần xem trước nhánh')
    const recipient = await this.recipient()
    if (!recipient) throw new AgentError('ai_not_configured', 'Chọn mô hình trước khi xem trước nhánh hội thoại')
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    const scope = this.scope(projectId, root, recipient)
    if (!recipient.isCurrent()) throw providerChanged()
    if (!this.store.list(scope).some((item) => item.id === request.sessionId)) {
      throw new AgentError('session_not_found', 'Hội thoại không thuộc tài khoản và dự án đang chọn')
    }
    const liveEntry = this.entries.get(projectId)
    let missingHistoryReplay = false
    if (liveEntry?.stored.record.id === request.sessionId && liveEntry.stored.record.ocId) {
      const hasForkOc = Boolean(liveEntry.live && typeof liveEntry.live.forkOcSession === 'function')
      const replayed = replayHistory(liveEntry.stored, cleanAgentText)
      if (!hasForkOc || (liveEntry.stored.record.messageCount > 0 && replayed.length === 0)) {
        missingHistoryReplay = true
      }
    }
    return this.store.previewFork(scope, recipient.model.id, request.sessionId, {
      beforeMessageId: request.beforeMessageId,
      forkPolicy: request.forkPolicy ?? 'asOf',
      missingHistoryReplay
    })
  }

  async snapshot(projectId: string): Promise<AgentSessionSnapshot> {
    const recipient = await this.recipient()
    const defaults = {
      mode: this.getMode(projectId), policy: this.getPolicy(projectId), execution: this.getExecution(projectId)
    }
    if (!recipient) return { ...defaults, session: null, messages: [], task: null, usage: emptyUsage() }
    const generation = this.generations.get(projectId) ?? 0
    const existing = this.entries.get(projectId)
    if (existing && !existing.failed && existing.isCurrent() && sameConsentTarget(existing.target, recipient.target)) {
      if (!this.active(projectId, generation) || !recipient.isCurrent()) throw providerChanged()
      const { file: _file, task: _task, ...info } = existing.stored.record
      existing.windowKnown = recipient.windowKnown
      if (typeof this.deps.api?.aiSourceExcludes === 'function' && (existing.excludePatternsFailed || !Array.isArray(existing.excludePatterns))) {
        const loaded = await this.loadSourceExcludes(projectId)
        if (!this.active(projectId, generation) || !recipient.isCurrent()) throw providerChanged()
        existing.excludePatterns = loaded.patterns
        existing.excludePatternsFailed = loaded.failed
      }
      const context = contextOf(existing, recipient.model)
      const messages = this.hydrateTranscriptArtifacts(
        projectId,
        existing.stored.record.id,
        existing.stored.scope.root,
        transcript(existing.stored, cleanAgentText),
        existing.excludePatterns,
        Boolean(existing.excludePatternsFailed)
      )
      const latestTask = existing.task ?? existing.stored.record.task ?? null
      const checkpointTask = latestTask?.checkpointIds?.length
        ? latestTask
        : this.store.latestCheckpointTask(existing.stored.scope, existing.stored.record.id)
      return {
        ...defaults, session: info, messages, task: latestTask,
        ...(checkpointTask ? { checkpointTask } : {}),
        usage: transcriptUsage(existing.stored), ...(context ? { context } : {})
      }
    }
    // GUI-06: đọc lịch sử cục bộ trên đĩa mà KHÔNG khởi động sidecar `opencode serve` cho tới khi gửi prompt thật.
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    if (!this.active(projectId, generation) || !recipient.isCurrent()) throw providerChanged()
    const scope = this.scope(projectId, root, recipient)
    const stored = await this.store.open(scope, recipient.model.id)
    if (!this.active(projectId, generation) || !recipient.isCurrent()) throw providerChanged()
    defaultArtifactStore.openSession(projectId, stored.record.id)
    const { patterns: excludePatterns, failed: excludesFailed } = await this.loadSourceExcludes(projectId)
    if (!this.active(projectId, generation) || !recipient.isCurrent()) throw providerChanged()
    const { file: _file, task: _task, ...info } = stored.record
    const messages = this.hydrateTranscriptArtifacts(
      projectId,
      stored.record.id,
      root,
      transcript(stored, cleanAgentText),
      excludePatterns,
      excludesFailed
    )
    const latestTask = stored.record.task ?? null
    const checkpointTask = latestTask?.checkpointIds?.length
      ? latestTask
      : this.store.latestCheckpointTask(scope, stored.record.id)
    return {
      ...defaults, session: info, messages, task: latestTask,
      ...(checkpointTask ? { checkpointTask } : {}),
      usage: transcriptUsage(stored)
    }
  }

  private async loadSourceExcludes(projectId: string): Promise<{ patterns?: string[]; failed: boolean }> {
    if (typeof this.deps.api?.aiSourceExcludes !== 'function') {
      return { patterns: undefined, failed: false }
    }
    try {
      const patterns = await this.deps.api.aiSourceExcludes(projectId)
      if (!Array.isArray(patterns)) return { patterns: undefined, failed: true }
      return { patterns, failed: false }
    } catch {
      return { patterns: undefined, failed: true }
    }
  }

  private hydrateTranscriptArtifacts<T extends { tools?: AgentToolRun[] }>(
    projectId: string,
    sessionId: string,
    root: string,
    messages: T[],
    excludePatterns?: string[],
    excludesFailed = false
  ): T[] {
    const requiresExcludes = typeof this.deps.api?.aiSourceExcludes === 'function'
    const failClosed = excludesFailed || (requiresExcludes && !Array.isArray(excludePatterns))
    defaultArtifactStore.openSession(projectId, sessionId)
    for (const msg of messages) {
      for (const tool of msg.tools ?? []) {
        if (
          typeof tool.output === 'string' &&
          (Buffer.byteLength(tool.output, 'utf8') > ARTIFACT_THRESHOLD_BYTES || tool.output.length > 20_480) &&
          !/@artifact\.read\(id="art_[A-Za-z0-9_-]+"/.test(tool.output)
        ) {
          if (failClosed) {
            tool.output = '[Đã ẩn đầu ra công cụ vì không xác minh được phạm vi loại trừ nguồn AI]'
            continue
          }
          const storedArt = defaultArtifactStore.storeFilteredOutput({
            projectId,
            sessionId,
            toolName: tool.name,
            rawOutput: tool.output,
            filter: { root, excludePatterns, extraSecrets: [...activeSecrets] },
            thresholdBytes: ARTIFACT_THRESHOLD_BYTES
          })
          tool.output = storedArt.inlineText
        }
      }
    }
    return messages
  }

  async sessionActivity(
    projectId: string,
    sessionId?: string,
    opts?: { offset?: number; limit?: number }
  ): Promise<AgentActivityTimeline> {
    const entry = this.entries.get(projectId)
    let timeline: AgentActivityTimeline
    let root = entry?.stored.scope.root
    let excludePatterns = entry?.excludePatterns
    let excludesFailed = Boolean(entry?.excludePatternsFailed)
    if (entry && !entry.failed && (!sessionId || entry.stored.record.id === sessionId)) {
      timeline = entry.stored.manager.getPublicActivityTimeline({ finalizeUnclosed: !entry.busy })
    } else {
      const recipient = await this.recipient()
      if (!recipient) return createEmptyActivityTimeline(sessionId ?? null)
      root = realpathSync.native(await this.deps.rootOf(projectId))
      const scope = this.scope(projectId, root, recipient)
      if (sessionId && !this.store.list(scope).some((item) => item.id === sessionId)) {
        throw new AgentError('session_not_found', 'Hội thoại không thuộc tài khoản và dự án đang chọn')
      }
      const stored = await this.store.open(scope, recipient.model.id, sessionId)
      timeline = stored.manager.getPublicActivityTimeline({ finalizeUnclosed: true })
    }
    if (timeline.sessionId) {
      defaultArtifactStore.openSession(projectId, timeline.sessionId)
      const requiresExcludes = typeof this.deps.api?.aiSourceExcludes === 'function'
      if (requiresExcludes && (excludesFailed || !Array.isArray(excludePatterns))) {
        const loaded = await this.loadSourceExcludes(projectId)
        excludePatterns = loaded.patterns
        excludesFailed = loaded.failed
        if (entry && entry.stored.record.id === timeline.sessionId) {
          entry.excludePatterns = loaded.patterns
          entry.excludePatternsFailed = loaded.failed
        }
      }
      const failClosed = excludesFailed || (requiresExcludes && !Array.isArray(excludePatterns))
      for (const turn of timeline.turns) {
        for (const call of turn.calls) {
          if (
            typeof call.output === 'string' &&
            (Buffer.byteLength(call.output, 'utf8') > ARTIFACT_THRESHOLD_BYTES || call.output.length > 20_480) &&
            !/@artifact\.read\(id="art_[A-Za-z0-9_-]+"/.test(call.output)
          ) {
            if (failClosed) {
              call.output = '[Đã ẩn đầu ra công cụ vì không xác minh được phạm vi loại trừ nguồn AI]'
              continue
            }
            const storedArt = defaultArtifactStore.storeFilteredOutput({
              projectId,
              sessionId: timeline.sessionId,
              toolName: call.toolName,
              rawOutput: call.output,
              filter: { root, excludePatterns, extraSecrets: [...activeSecrets] },
              thresholdBytes: ARTIFACT_THRESHOLD_BYTES
            })
            call.output = storedArt.inlineText
            if (storedArt.meta) call.artifactId = storedArt.meta.artifactId
          }
        }
      }
    }
    const offset = opts?.offset !== undefined && Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset)) : 0
    const limit = opts?.limit !== undefined && Number.isFinite(opts.limit) ? Math.max(1, Math.floor(opts.limit)) : timeline.turns.length
    if (offset === 0 && limit >= timeline.turns.length) return timeline
    return {
      ...timeline,
      turns: timeline.turns.slice(offset, offset + limit)
    }
  }

  async newSession(projectId: string): Promise<AgentSessionSnapshot> {
    this.assertIdle(projectId)
    const recipient = await this.recipient()
    if (!recipient) throw new AgentError('ai_not_configured', 'Chọn mô hình trước khi tạo hội thoại')
    await this.release(projectId)
    const generation = this.generations.get(projectId) ?? 0
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    if (!this.active(projectId, generation) || !recipient.isCurrent()) throw providerChanged()
    const stored = await this.store.open(this.scope(projectId, root, recipient), recipient.model.id, undefined, true)
    if (!this.active(projectId, generation) || !recipient.isCurrent()) throw providerChanged()
    defaultArtifactStore.openSession(projectId, stored.record.id)
    try {
      this.deps.emit(projectId, { type: 'session', sessionId: stored.record.id })
    } catch {
      /* Lỗi phát thông báo sự kiện không làm hỏng thao tác phiên đã hoàn tất. */
    }
    return this.snapshot(projectId)
  }

  async forkSession(projectId: string, idOrRequest: string | ForkSessionRequest): Promise<AgentSessionSnapshot> {
    const request: ForkSessionRequest = typeof idOrRequest === 'string' ? { sessionId: idOrRequest } : idOrRequest
    const id = request.sessionId
    if (typeof id !== 'string' || !id) throw new AgentError('bad_param', 'Mã hội thoại cần tách nhánh không hợp lệ')
    this.assertIdle(projectId)
    this.forking.add(projectId)
    const initialGeneration = this.generations.get(projectId) ?? 0
    try {
      const recipient = await this.recipient()
      if (!recipient) throw new AgentError('ai_not_configured', 'Chọn mô hình trước khi tách hội thoại')
      const root = realpathSync.native(await this.deps.rootOf(projectId))
      const scope = this.scope(projectId, root, recipient)
      if (!recipient.isCurrent()) throw providerChanged()
      if (!this.active(projectId, initialGeneration)) throw providerChanged()
      if (!this.store.list(scope).some((item) => item.id === id)) throw new AgentError('session_not_found', 'Hội thoại không thuộc tài khoản và dự án đang chọn')
      const liveEntry = this.entries.get(projectId)
      const forkedOcId = liveEntry?.stored.record.id === id && liveEntry.live?.forkOcSession
        ? await liveEntry.live.forkOcSession(request.beforeMessageId).catch(() => null)
        : null
      const beforeRelease = this.generations.get(projectId) ?? 0
      await this.release(projectId)
      const generation = beforeRelease + 1
      if (!this.active(projectId, generation)) throw providerChanged()
      if (!recipient.isCurrent() || realpathSync.native(await this.deps.rootOf(projectId)) !== root) throw providerChanged()
      let fork: StoredSession
      try {
        fork = await this.store.fork(scope, recipient.model.id, id, {
          ...(forkedOcId ? { ocId: forkedOcId } : {}),
          ...(request.beforeMessageId ? { beforeMessageId: request.beforeMessageId } : {}),
          ...(request.forkPolicy ? { forkPolicy: request.forkPolicy } : {}),
          ...(request.title ? { title: request.title } : {})
        })
      } catch (error) {
        const known = error as { code?: string; message?: string }
        if (known.code && ['bad_param', 'session_not_found', 'session_missing', 'session_corrupt'].includes(known.code)) throw new AgentError(known.code, known.message ?? 'Không thể tách hội thoại')
        throw error
      }
      const currentRoot = realpathSync.native(await this.deps.rootOf(projectId))
      if (!this.active(projectId, generation) || !recipient.isCurrent() || currentRoot !== root) throw providerChanged()
      this.executionSettings.delete(projectId)
      defaultArtifactStore.openSession(projectId, fork.record.id)
      // Chỉ chuyển tiếp forkFromOcId khi fork ở đầu nhánh (không cắt beforeMessageId) để tránh rò tin sau mốc cắt từ sidecar.
      if (fork.forkFromOcId && !request.beforeMessageId) this.pendingFork.set(projectId, fork.forkFromOcId)
      this.deps.emit(projectId, { type: 'session', sessionId: fork.record.id })
      return await this.snapshot(projectId)
    } finally {
      this.forking.delete(projectId)
    }
  }

  /**
   * Tua lại lịch sử hội thoại về hết `targetMessageId` (`session/rewind`, K01).
   * RÀNG BUỘC BẢO MẬT CỨNG: TÁCH CỨNG khỏi tệp workspace trên đĩa — không bao giờ gọi `CheckpointStore.rollback()`.
   */
  async rewindSession(
    projectId: string,
    targetMessageId: string,
    opts?: { sessionId?: string }
  ): Promise<SessionRewindResult> {
    if (typeof targetMessageId !== 'string' || !targetMessageId.trim()) {
      throw new AgentError('bad_param', 'Thiếu mã tin nhắn mục tiêu cần tua lại')
    }
    this.assertIdle(projectId)
    const recipient = await this.recipient()
    if (!recipient) throw new AgentError('ai_not_configured', 'Chọn mô hình trước khi tua lại hội thoại')
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    const scope = this.scope(projectId, root, recipient)
    if (!recipient.isCurrent()) throw providerChanged()
    const targetSessionId = opts?.sessionId
      ?? this.entries.get(projectId)?.stored.record.id
      ?? this.store.activeSessionId(scope)
    if (!targetSessionId || !this.store.list(scope).some((item) => item.id === targetSessionId)) {
      throw new AgentError('session_not_found', 'Hội thoại không thuộc tài khoản và dự án đang chọn')
    }
    await this.release(projectId)
    try {
      const result = await this.store.rewind(scope, recipient.model.id, targetSessionId, targetMessageId.trim())
      this.deps.emit(projectId, { type: 'session', sessionId: result.sessionId })
      return buildConversationOnlyRewindResult(result.sessionId, result.targetMessageId, result.note ?? undefined)
    } catch (error) {
      const known = error as { code?: string; message?: string }
      if (known.code && ['bad_param', 'session_not_found', 'session_missing', 'session_corrupt', 'session_readonly'].includes(known.code)) {
        throw new AgentError(known.code, known.message ?? 'Không thể tua lại hội thoại')
      }
      throw error
    }
  }

  async searchSessionMessages(projectId: string, sessionId: string, query: string): Promise<Array<{ id: string; role: string; text: string; timestamp: number }>> {
    const recipient = await this.recipient()
    if (!recipient) return []
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    const scope = this.scope(projectId, root, recipient)
    if (!recipient.isCurrent()) throw providerChanged()
    const stored = await this.store.open(scope, recipient.model.id, sessionId)
    return stored.manager.searchMessages(query)
  }

  async exportFilteredSession(projectId: string, sessionId: string): Promise<{
    sessionId: string
    title: string
    lineage: SessionLineageInfo | undefined
    messages: ReturnType<typeof transcript>
  }> {
    const recipient = await this.recipient()
    if (!recipient) throw new AgentError('ai_not_configured', 'Chưa chọn mô hình')
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    const scope = this.scope(projectId, root, recipient)
    if (!recipient.isCurrent()) throw providerChanged()
    const stored = await this.store.open(scope, recipient.model.id, sessionId)
    const { patterns: excludePatterns, failed: excludesFailed } = await this.loadSourceExcludes(projectId)
    const messages = this.hydrateTranscriptArtifacts(
      projectId,
      stored.record.id,
      root,
      transcript(stored, cleanAgentText),
      excludePatterns,
      excludesFailed
    )
    const lineage = this.store.listWithLineage(scope).find((item) => item.id === sessionId)
    return {
      sessionId: stored.record.id,
      title: stored.record.title,
      lineage,
      messages
    }
  }

  async switchSession(projectId: string, id: string): Promise<AgentSessionSnapshot> {
    this.assertIdle(projectId)
    const recipient = await this.recipient()
    if (!recipient) throw new AgentError('ai_not_configured', 'Chọn mô hình trước khi mở hội thoại')
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    const scope = this.scope(projectId, root, recipient)
    if (!this.store.list(scope).some((item) => item.id === id)) {
      throw new AgentError('session_not_found', 'Hội thoại không thuộc tài khoản và dự án đang chọn')
    }
    await this.release(projectId)
    const generation = this.generations.get(projectId) ?? 0
    if (!this.active(projectId, generation) || !recipient.isCurrent()) throw providerChanged()
    const stored = await this.store.open(scope, recipient.model.id, id)
    if (!this.active(projectId, generation) || !recipient.isCurrent()) throw providerChanged()
    defaultArtifactStore.openSession(projectId, stored.record.id)
    try {
      this.deps.emit(projectId, { type: 'session', sessionId: stored.record.id })
    } catch {
      /* Lỗi phát thông báo sự kiện không làm hỏng thao tác phiên đã hoàn tất. */
    }
    return this.snapshot(projectId)
  }

  async renameSession(projectId: string, id: string, title: string): Promise<void> {
    this.assertIdle(projectId)
    const recipient = await this.recipient()
    if (!recipient) throw new AgentError('ai_not_configured', 'Chưa chọn mô hình')
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    if (!recipient.isCurrent()) throw providerChanged()
    this.store.rename(this.scope(projectId, root, recipient), id, title)
    const entry = this.entries.get(projectId)
    if (entry?.stored.record.id === id) {
      entry.stored.record.title = title.trim()
      entry.stored.manager.appendSessionInfo(title.trim())
    }
  }

  async deleteSession(projectId: string, id: string): Promise<void> {
    this.assertIdle(projectId)
    const recipient = await this.recipient()
    if (!recipient) throw new AgentError('ai_not_configured', 'Chưa chọn mô hình')
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    if (!recipient.isCurrent()) throw providerChanged()
    if (this.entries.get(projectId)?.stored.record.id === id) await this.release(projectId)
    defaultArtifactStore.closeSession(projectId, id)
    this.deliveryQueue.clearSession(id)
    this.steerTracker.clearSession(id)
    this.loopMonitor.clearSession(id)
    this.store.remove(this.scope(projectId, root, recipient), id)
  }

  getLoopWarnings(sessionId: string): ToolLoopWarning[] {
    return this.loopMonitor.getWarnings(sessionId)
  }

  async getUsageEvents(projectId: string, requestedSessionId?: string): Promise<UsageEventInput[]> {
    const entry = this.entries.get(projectId)
    if (entry && (!requestedSessionId || entry.stored.record.id === requestedSessionId)) {
      return transcriptUsageEvents(entry.stored)
    }
    const recipient = await this.recipient()
    if (!recipient) return []
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    const scope = this.scope(projectId, root, recipient)
    if (!recipient.isCurrent()) return []
    const targetId = requestedSessionId ?? this.store.activeSessionId(scope)
    if (!targetId || !this.store.list(scope).some((item) => item.id === targetId)) return []
    const stored = await this.store.open(scope, recipient.model.id, targetId)
    return transcriptUsageEvents(stored)
  }

  async commitCompaction(
    projectId: string,
    input: {
      sessionId: string
      preview: CompactionPreviewResult
      retainedMessages: CompactionSourceMessage[]
      summaryText: string
    }
  ): Promise<void> {
    this.assertIdle(projectId)
    const recipient = await this.recipient()
    if (!recipient) throw new AgentError('ai_not_configured', 'Chọn mô hình trước khi nén ngữ cảnh')
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    const scope = this.scope(projectId, root, recipient)
    if (!recipient.isCurrent()) throw providerChanged()
    const targetSessionId = input.sessionId
      || this.entries.get(projectId)?.stored.record.id
      || this.store.activeSessionId(scope)
    if (!targetSessionId || !this.store.list(scope).some((item) => item.id === targetSessionId)) {
      throw new AgentError('session_not_found', 'Hội thoại cần nén không thuộc tài khoản và dự án đang chọn')
    }
    const existingEntry = this.entries.get(projectId)
    const stored = existingEntry?.stored.record.id === targetSessionId
      ? existingEntry.stored
      : await this.store.open(scope, recipient.model.id, targetSessionId)
    if (stored.readOnly) {
      throw new AgentError('session_readonly', 'Hội thoại chỉ đọc, không thể ghi kết quả nén ngữ cảnh')
    }
    stored.manager.appendCustomEntry('nexgraph_compaction', {
      summary: cleanAgentText(input.summaryText, 32_000),
      goalSummary: input.preview.goalSummary,
      remainingTasks: input.preview.remainingTasks,
      retainedMessageIds: input.retainedMessages.map((m) => m.id).filter(Boolean),
      retainedMessageCount: input.preview.retainedMessageCount,
      droppedMessageCount: input.preview.droppedMessageCount,
      compactedAt: Date.now()
    })
    // Đặt lại ocId và giải phóng phiên live để lượt kế tiếp tạo phiên OpenCode mới nạp từ bản nén + tin giữ lại.
    this.store.setOcId(stored, null)
    if (existingEntry?.stored.record.id === targetSessionId) {
      await this.release(projectId)
    }
    try {
      this.deps.emit(projectId, { type: 'session', sessionId: stored.record.id })
    } catch {
      /* Lỗi phát thông báo sự kiện không làm hỏng thao tác phiên đã hoàn tất. */
    }
  }

  // =========================================================================
  // K02: Hàng đợi điều phối phiên, steer giữa lượt, side question & an toàn mất ACK
  // =========================================================================

  setSteerSupported(sessionId: string, supported: boolean): void {
    this.deliveryQueue.setSteerSupported(sessionId, supported)
  }

  async getDeliveryState(projectId: string, sessionId?: string): Promise<SessionDeliveryState> {
    const resolvedId = sessionId ?? this.entries.get(projectId)?.stored.record.id
    if (resolvedId) return this.deliveryQueue.getState(resolvedId)
    const recipient = await this.recipient()
    if (!recipient) return { sessionId: '', steerSupported: false, items: [] }
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    const activeId = this.store.activeSessionId(this.scope(projectId, root, recipient))
    return activeId ? this.deliveryQueue.getState(activeId) : { sessionId: '', steerSupported: false, items: [] }
  }

  async enqueueDelivery(
    projectId: string,
    input: { id?: string; sessionId?: string; kind: DeliveryQueueKind; text: string; status?: 'composing' | 'queued'; turnId?: string | null }
  ): Promise<DeliveryQueueItem> {
    const entry = this.entries.get(projectId)
    let sessionId = input.sessionId ?? entry?.stored.record.id
    if (!sessionId) {
      const recipient = await this.recipient()
      if (!recipient) throw new AgentError('ai_not_configured', 'Chọn mô hình trước khi xếp hàng yêu cầu')
      const root = realpathSync.native(await this.deps.rootOf(projectId))
      sessionId = this.store.activeSessionId(this.scope(projectId, root, recipient)) ?? undefined
    }
    if (!sessionId) throw new AgentError('session_not_found', 'Chưa có hội thoại đang hoạt động')
    try {
      const item = this.deliveryQueue.enqueue({ ...input, sessionId })
      if (entry?.stored.record.id === sessionId) entry.stored.manager.appendDeliveryEvent(item)
      return item
    } catch (error) {
      throw new AgentError('bad_param', error instanceof Error ? error.message : String(error))
    }
  }

  beginDeliverySend(projectId: string, sessionId: string, itemId: string, turnId: string): DeliveryQueueItem {
    try {
      const item = this.deliveryQueue.beginSending(sessionId, itemId, turnId)
      const entry = this.entries.get(projectId)
      if (entry?.stored.record.id === sessionId) entry.stored.manager.appendDeliveryEvent(item)
      return item
    } catch (error) {
      throw new AgentError('bad_param', error instanceof Error ? error.message : String(error))
    }
  }

  acknowledgeDelivery(projectId: string, sessionId: string, itemId: string, serverTurnId?: string | null): DeliveryQueueItem {
    try {
      const item = this.deliveryQueue.acknowledge(sessionId, itemId, serverTurnId)
      const entry = this.entries.get(projectId)
      if (entry?.stored.record.id === sessionId) entry.stored.manager.appendDeliveryEvent(item)
      return item
    } catch (error) {
      throw new AgentError('bad_param', error instanceof Error ? error.message : String(error))
    }
  }

  markDeliveryAckLost(projectId: string, sessionId: string, itemId: string, reason?: string): DeliveryQueueItem {
    try {
      const item = this.deliveryQueue.markAckLost(sessionId, itemId, reason)
      const entry = this.entries.get(projectId)
      if (entry?.stored.record.id === sessionId) entry.stored.manager.appendDeliveryEvent(item)
      return item
    } catch (error) {
      throw new AgentError('bad_param', error instanceof Error ? error.message : String(error))
    }
  }

  reconcileDelivery(
    projectId: string,
    sessionId: string,
    serverDeliveredIds: readonly string[],
    opts?: { completeAuthoritativeList?: boolean }
  ): ReconcileDeliveryResult {
    const result = this.deliveryQueue.reconcileWithServer(sessionId, serverDeliveredIds, opts)
    const entry = this.entries.get(projectId)
    if (entry?.stored.record.id === sessionId) {
      for (const item of result.acknowledged) {
        entry.stored.manager.appendDeliveryEvent(item)
      }
    }
    return result
  }

  withdrawDelivery(projectId: string, sessionId: string, itemId: string): { item: DeliveryQueueItem; remaining: DeliveryQueueItem[] } | null {
    const res = this.deliveryQueue.withdraw(sessionId, itemId)
    if (!res) return null
    const entry = this.entries.get(projectId)
    if (entry?.stored.record.id === sessionId) {
      entry.stored.manager.appendDeliveryEvent({ ...res.item, status: 'composing', updatedAt: Date.now() })
    }
    return res
  }

  cancelDelivery(projectId: string, sessionId: string, itemId: string): DeliveryQueueItem | null {
    const item = this.deliveryQueue.cancel(sessionId, itemId)
    if (!item) return null
    const entry = this.entries.get(projectId)
    if (entry?.stored.record.id === sessionId) entry.stored.manager.appendDeliveryEvent(item)
    return item
  }

  reorderDelivery(_projectId: string, sessionId: string, orderedIds: readonly string[]): DeliveryQueueItem[] {
    return this.deliveryQueue.reorder(sessionId, orderedIds)
  }

  takeNextDelivery(_projectId: string, sessionId: string, opts?: { includeSideQuestions?: boolean }): DeliveryQueueItem | null {
    return this.deliveryQueue.takeNextForDispatch(sessionId, opts)
  }

  recordMidTurnSteer(sessionId: string, steerId: string): { mainTurnId: string; steerCount: number } | null {
    return this.steerTracker.recordMidTurnSteer(sessionId, steerId)
  }

  isMainTurnStillRunning(sessionId: string, eventKind: 'step_end' | 'steer_ack' | 'execution_terminal'): boolean {
    return this.steerTracker.shouldKeepTurnRunning(sessionId, { kind: eventKind })
  }

  async formatDeliveryMention(projectId: string, sessionId?: string): Promise<string> {
    const state = await this.getDeliveryState(projectId, sessionId)
    return formatDeliveryStateForNex(state)
  }

  private assertEditable(projectId: string, file: string, root?: string): void {
    const canonical = (value: string) => {
      const normalized = posix.normalize(value.replace(/\\/g, '/'))
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized
    }
    let rel = file
    if (root) {
      try {
        rel = toProjectRelative(root, file)
        resolveInside(root, rel)
      } catch (error) {
        if (error instanceof FsError) throw new AgentError(error.code, error.message)
        throw error
      }
    }
    if (this.deps.editorState?.(projectId).some((state) => state.dirty && canonical(state.file) === canonical(rel))) {
      throw new AgentError('conflict', 'Tệp đang có bản nháp chưa lưu trong trình soạn thảo. Lưu hoặc đóng bản nháp trước khi trợ lý sửa.')
    }
  }

  private async checkpointStore(projectId: string, taskId: string): Promise<{ store: CheckpointStore; scope: SessionScope }> {
    if (!/^[0-9a-f-]{36}$/i.test(taskId)) throw new AgentError('bad_param', 'Mã tác vụ không hợp lệ')
    const recipient = await this.recipient()
    if (!recipient) throw new AgentError('ai_not_configured', 'Chưa chọn mô hình')
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    const scope = this.scope(projectId, root, recipient)
    const directory = this.store.directory(scope)
    const manifest = join(directory, 'tasks', `${taskId}.json`)
    if (!existsSync(manifest)) throw new AgentError('task_not_found', 'Tác vụ không thuộc hội thoại của tài khoản và dự án hiện tại')
    const task = JSON.parse(readFileSync(manifest, 'utf8')) as AgentTask
    if (task.id !== taskId || !task.sessionId || task.sessionId !== this.store.activeSessionId(scope)) {
      throw new AgentError('task_not_found', 'Không tìm thấy hội thoại của tác vụ')
    }
    if (!recipient.isCurrent()) throw providerChanged()
    return { scope, store: new CheckpointStore(root, join(directory, 'checkpoints'), taskId, (file) => this.assertEditable(projectId, file, root)) }
  }

  async checkpoints(projectId: string, taskId: string): Promise<AgentCheckpointInfo[]> {
    return (await this.checkpointStore(projectId, taskId)).store.list()
  }

  getPreservedRollbackPreview(projectId: string, taskId: string): HunkRollbackPreview | null {
    return this.preservedRollbackPreviews.get(`${projectId}:${taskId}`) ?? null
  }

  private rememberPreservedPreview(projectId: string, taskId: string, preview: HunkRollbackPreview): void {
    const key = `${projectId}:${taskId}`
    this.preservedRollbackPreviews.delete(key)
    this.preservedRollbackPreviews.set(key, preview)
    if (this.preservedRollbackPreviews.size > 50) {
      const oldest = this.preservedRollbackPreviews.keys().next().value
      if (oldest !== undefined) this.preservedRollbackPreviews.delete(oldest)
    }
  }

  async previewHunkRollback(
    projectId: string,
    taskId: string,
    opts?: { hunkIds?: string[]; requiredGroups?: HunkRequiredGroupInput[] }
  ): Promise<HunkRollbackPreview> {
    const { store, scope } = await this.checkpointStore(projectId, taskId)
    const sessionId = this.store.activeSessionId(scope) ?? 'default'
    const { preview } = buildHunkRollbackPreview(store, {
      sessionId,
      selectedHunkIds: opts?.hunkIds,
      requiredGroups: opts?.requiredGroups
    })
    this.rememberPreservedPreview(projectId, taskId, preview)
    return preview
  }

  async rollbackWithApproval(
    projectId: string,
    taskId: string,
    approved: boolean,
    opts?: HunkRollbackOptions
  ): Promise<HunkRollbackResult> {
    assertCodeRollbackAllowed({ mode: this.getMode(projectId), approved })
    return this.runHunkRollback(projectId, taskId, approved, opts)
  }

  async rollback(projectId: string, taskId: string): Promise<AgentRollbackResult>
  async rollback(projectId: string, taskId: string, opts: HunkRollbackOptions): Promise<HunkRollbackResult>
  async rollback(projectId: string, taskId: string, opts?: HunkRollbackOptions): Promise<AgentRollbackResult | HunkRollbackResult> {
    assertCodeRollbackAllowed({ mode: this.getMode(projectId), approved: true })
    if (opts && (opts.hunkIds !== undefined || opts.requiredGroups !== undefined || opts.writeHooks !== undefined || opts.sessionId !== undefined)) {
      return this.runHunkRollback(projectId, taskId, true, opts)
    }
    this.assertIdle(projectId)
    this.rollbacks.add(projectId)
    try {
      const { store, scope } = await this.checkpointStore(projectId, taskId)
      const result = await store.rollback()
      const task = this.store.recordRollback(scope, taskId, store.list().filter((item) => !item.restored).map((item) => item.id))
      const entry = this.entries.get(projectId)
      if (entry && (entry.task?.id ?? entry.stored.record.task?.id) === taskId) {
        entry.task = task
        entry.stored.record.task = task
        this.deps.emit(projectId, { type: 'task', task })
      }
      if (result.restored.length) await this.refreshGraph(projectId)
      return result
    } finally {
      this.rollbacks.delete(projectId)
    }
  }

  private async runHunkRollback(
    projectId: string,
    taskId: string,
    approved: boolean,
    opts?: HunkRollbackOptions
  ): Promise<HunkRollbackResult> {
    assertCodeRollbackAllowed({ mode: this.getMode(projectId), approved })
    this.assertIdle(projectId)
    this.rollbacks.add(projectId)
    try {
      const { store, scope } = await this.checkpointStore(projectId, taskId)
      const sessionId = opts?.sessionId ?? this.store.activeSessionId(scope) ?? 'default'
      const { preview } = buildHunkRollbackPreview(store, {
        sessionId,
        selectedHunkIds: opts?.hunkIds,
        requiredGroups: opts?.requiredGroups
      })
      this.rememberPreservedPreview(projectId, taskId, preview)

      const result = await executeHunkRollback(store, {
        ...opts,
        sessionId,
        mode: this.getMode(projectId),
        approved
      })

      const hasFailureOrConflict = result.files_not_restored.length > 0 || result.conflicted_hunks.length > 0 || result.atomic_aborted
      if (!hasFailureOrConflict) {
        const remaining = store.list().filter((item) => !item.restored)
        if (remaining.length === 0) {
          this.preservedRollbackPreviews.delete(`${projectId}:${taskId}`)
        } else {
          const nextPreview = buildHunkRollbackPreview(store, { sessionId, requiredGroups: opts?.requiredGroups }).preview
          this.rememberPreservedPreview(projectId, taskId, nextPreview)
        }
      }

      const task = this.store.recordRollback(scope, taskId, store.list().filter((item) => !item.restored).map((item) => item.id))
      const entry = this.entries.get(projectId)
      if (entry && (entry.task?.id ?? entry.stored.record.task?.id) === taskId) {
        entry.task = task
        entry.stored.record.task = task
        this.deps.emit(projectId, { type: 'task', task })
      }
      if ((result.restored_files?.length ?? 0) > 0 && !result.atomic_aborted) {
        await this.refreshGraph(projectId)
      }
      return result
    } finally {
      this.rollbacks.delete(projectId)
    }
  }

  private async refreshGraph(projectId: string): Promise<void> {
    try { await this.deps.api.refresh(projectId) } catch {
      this.deps.emit(projectId, { type: 'write_conflict', message: 'Thay đổi tệp đã được ghi. Chưa cập nhật được đồ thị, hãy lập chỉ mục lại sau khi engine sẵn sàng.' })
    }
  }

  async prompt(projectId: string, text: string, target: AiConsentTarget, options?: AgentPromptOptions, onAccepted?: () => void): Promise<void> {
    this.assertIdle(projectId)
    const images = options?.images ?? []
    if (typeof text !== 'string' || (!text.trim() && images.length === 0) || text.length > 200_000) throw new AgentError('bad_param', 'Câu hỏi trống hoặc vượt 200.000 ký tự')
    if (!text.trim()) text = 'Hãy phân tích ảnh đính kèm.'
    const generation = this.generations.get(projectId) ?? 0
    const active = (): boolean => this.active(projectId, generation)
    this.starting.set(projectId, generation)
    try {
      const recipient = await this.recipient()
      if (!active()) return
      if (!recipient) throw images.length
        ? new AgentError('image_not_supported', 'Không xác định được mô hình và khả năng nhận ảnh. Hãy chọn mô hình hỗ trợ ảnh.')
        : new AgentError('ai_not_configured', 'Chưa cấu hình trợ lý AI')
      const accounts = await this.deps.accounts()
      const consent = await accounts.hasConsent(projectId, target)
      if (!active()) return
      if (!recipient.isCurrent() || !sameConsentTarget(recipient.target, target)) throw providerChanged()
      if (!consent) throw new AgentError('consent_required', 'Chưa đồng ý gửi dữ liệu tới nhà cung cấp AI')
      if (images.length && (!Array.isArray(recipient.model.input) || !recipient.model.input.includes('image'))) {
        throw new AgentError('image_not_supported', 'Mô hình đang chọn không hỗ trợ ảnh hoặc chưa xác định được khả năng nhận ảnh.')
      }
      // Mở phiên có thể thông báo `session`: hoãn thông báo của đường prompt tới sau khi chủ
      // phiên đổi ở `onAccepted`, để cửa sổ khởi tạo nhận đúng sessionId của phiên vừa mở.
      const previous = this.entries.get(projectId)
      const forkFromOcId = this.pendingFork.get(projectId)
      this.pendingFork.delete(projectId)
      const entry = await this.ensureEntry(projectId, recipient, active, undefined, false, false, forkFromOcId)
      if (!entry || !active()) return
      if (entry.stored.readOnly) {
        throw new AgentError('session_readonly', 'Hội thoại cũ bị hỏng một phần và đang mở ở chế độ chỉ đọc. Hãy tạo hội thoại mới hoặc tách nhánh.')
      }
      if (entry.busy) throw new AgentError('agent_busy', 'Trợ lý đang trả lời')
      entry.busy = true
      entry.stopped = false
      entry.dispatchBlocked = false
      entry.text = ''
      entry.tools.clear()
      entry.taskUsage = emptyUsage()
      entry.pricing = recipient.pricing
      entry.windowKnown = recipient.windowKnown
      entry.controller = new AbortController()
      // Lượt đã được nhận (qua validate + assertIdle) và chưa có sự kiện nào: báo main chuyển chủ
      // phiên sang cửa sổ khởi tạo TRƯỚC sự kiện đầu tiên để stream/approval về đúng nơi.
      onAccepted?.()
      // Phiên vừa mở cho lượt này chỉ được thông báo SAU khi chuyển chủ, nếu không renderer nhận
      // `session` qua cửa sổ cũ và giữ sessionId cũ cho lượt đang chạy.
      if (previous !== entry && this.entries.get(projectId) === entry && !entry.stopped) {
        this.deps.emit(projectId, { type: 'session', sessionId: entry.stored.record.id })
      }
      const task: AgentTask = {
        id: randomUUID(), sessionId: entry.stored.record.id, status: 'running', startedAt: Date.now(),
        turns: 0, checkpointIds: []
      }
      entry.task = task
      const settings = this.getExecution(projectId)
      entry.execution = new TaskExecution({
        root: entry.stored.scope.root, taskId: task.id, storageDir: join(entry.stored.directory, 'checkpoints'),
        ...settings, allowCommands: settings.allowCommands && this.getMode(projectId) === 'edit', signal: entry.controller.signal,
        assertCurrent: () => this.assertTaskCurrent(projectId, entry), gate: entry.gate,
        assertEditable: (file) => this.assertEditable(projectId, file, entry.stored.scope.root),
        sourceExcludes: () => this.deps.api.aiSourceExcludes(projectId),
        onOutput: (output) => {
          if (active() && !entry.stopped) this.deps.emit(projectId, { type: 'command_output', ...output, delta: cleanAgentText(output.delta, 16_000) })
        }
      })
      this.persistTask(projectId, entry)
      this.steerTracker.beginMainTurn(entry.stored.record.id, task.id)
      this.recordActivity(entry, {
        sessionId: entry.stored.record.id,
        turnId: task.id,
        kind: 'turn_start',
        timestamp: task.startedAt,
        status: 'running'
      })
      let finalEmit: { result: AgentEvent; usage: ReturnType<typeof transcriptUsage> } | undefined
      let refreshed = false
      try {
        const getToolPolicyText = this.deps.getToolPolicyText
        const getRuntimeCapabilitiesText = this.deps.getRuntimeCapabilitiesText
        const getSessionUsageText = this.deps.getSessionUsageText
        const getContextCompactionText = this.deps.getContextCompactionText
        const getSessionDeliveryText = this.deps.getSessionDeliveryText
        const getBranchPreviewText = this.deps.getBranchPreviewText
        const getDiagramPlanData = this.deps.getDiagramPlanData
        const getDiagramReviewText = this.deps.getDiagramReviewText
        const getExportPreviewText = this.deps.getExportPreviewText
        const getSessionFormText = this.deps.getSessionFormText
        const getTasksStatusText = this.deps.getTasksStatusText
        const getComposerDraftText = this.deps.getComposerDraftText
        const context = await prepareAgentContext({
          root: entry.stored.scope.root,
          api: this.deps.api,
          projectId,
          items: options?.context ?? [],
          ...(getToolPolicyText ? { getToolPolicyText: () => getToolPolicyText(projectId) } : {}),
          ...(getRuntimeCapabilitiesText ? { getRuntimeCapabilitiesText: () => getRuntimeCapabilitiesText(projectId) } : {}),
          ...(getSessionUsageText ? { getSessionUsageText: (sessionId) => getSessionUsageText(projectId, sessionId) } : {}),
          ...(getContextCompactionText ? { getContextCompactionText: (sessionId) => getContextCompactionText(projectId, sessionId) } : {}),
          ...(getSessionDeliveryText ? { getSessionDeliveryText: (sessionId) => getSessionDeliveryText(projectId, sessionId) } : {}),
          ...(getBranchPreviewText ? { getBranchPreviewText: (item) => getBranchPreviewText(projectId, item) } : {}),
          ...(getDiagramPlanData ? { getDiagramPlanData: (item) => getDiagramPlanData(projectId, item) } : {}),
          ...(getDiagramReviewText ? { getDiagramReviewText: (item) => getDiagramReviewText(projectId, item) } : {}),
          ...(getExportPreviewText ? { getExportPreviewText: (item) => getExportPreviewText(projectId, item) } : {}),
          ...(getSessionFormText ? { getSessionFormText: (item) => getSessionFormText(projectId, item) } : {}),
          ...(getTasksStatusText ? { getTasksStatusText: (item) => getTasksStatusText(projectId, item) } : {}),
          ...(getComposerDraftText ? { getComposerDraftText: (item) => getComposerDraftText(projectId, item) } : {}),
          getApprovalPreviewText: (requestId, feedback, opts) => this.previewApprovalForContext(projectId, requestId, feedback, opts)
        })
        this.assertTaskCurrent(projectId, entry)
        const promptStartedAt = Date.now()
        const beforeMessages = entry.stored.manager.messageCount()
        entry.stored.manager.appendCustomEntry('nexgraph_input', { text: cleanAgentText(text, 200_000), context: context.items })
        this.store.touch(entry.stored, recipient.model.id, cleanAgentText(text, 200_000))
        const planning = modeInstruction(this.getMode(projectId))
        const planningNote = planning ? `\n\n${planning}` : ''
        const result = await this.run(projectId, entry, recipient.model, `${text}${planningNote}${context.prompt ? `\n\n${context.prompt}` : ''}`, active, images)
        if (active()) {
          const completed = result.type === 'done'
          const error = result.type === 'error' ? result.message : undefined
          if (result.type === 'error' && (result.code === 'ai_unreachable' || result.code === 'ai_runtime_restarted' || result.code === 'ai_connection_error')) {
            const lostItems = this.deliveryQueue.markSessionSendingAckLost(entry.stored.record.id, result.message)
            for (const lost of lostItems) {
              entry.stored.manager.appendDeliveryEvent(lost)
            }
          }
          task.status = completed ? 'completed' : entry.stopped ? 'cancelled' : 'failed'
          task.finishedAt = Date.now()
          if (error) task.error = error
          this.steerTracker.completeMainTurn(entry.stored.record.id, task.id)
          this.recordActivity(entry, {
            sessionId: entry.stored.record.id,
            turnId: task.id,
            kind: 'turn_end',
            timestamp: task.finishedAt,
            status: completed ? 'completed' : entry.stopped ? 'interrupted' : 'failed',
            ...(error ? { text: cleanAgentText(error, 1000) } : {})
          })
          // Phiên Nex không ghi trực tiếp vào JSONL của app: tự ghi cặp user/assistant vào SessionLog khi phiên chưa ghi.
          if (entry.stored.manager.messageCount() === beforeMessages) {
            entry.stored.manager.appendMessage({ role: 'user', content: cleanAgentText(text, 200_000), timestamp: promptStartedAt })
            if (completed) {
              entry.stored.manager.appendMessage({
                role: 'assistant', content: [{ type: 'text', text: cleanAgentText(result.text, 200_000) }],
                timestamp: Date.now(), stopReason: 'stop'
              })
            }
          }
          if (completed) {
            this.acknowledgePromptDeliveries(projectId, entry.stored.record.id, text, task.id)
            entry.stored.manager.appendCustomEntry('nexgraph_result', {
              text: cleanAgentText(result.text, 200_000),
              citations: result.citations,
              ...(result.claims ? { claims: result.claims } : {}),
              tools: [...entry.tools.values()]
            })
          }
          if (entry.execution) {
            task.checkpointIds = entry.execution.checkpoints.list().map((item) => item.id)
            if (task.checkpointIds.length) {
              refreshed = true
              await this.refreshGraph(projectId)
            }
          }
          if (active()) {
            finalEmit = { result, usage: transcriptUsage(entry.stored) }
          }
        }
      } catch (error) {
        if (active()) {
          task.status = entry.stopped ? 'cancelled' : 'failed'
          task.finishedAt = Date.now()
          task.error = error instanceof Error ? scrub(error.message) : 'Không khởi động được tác vụ'
          this.recordActivity(entry, {
            sessionId: entry.stored.record.id,
            turnId: task.id,
            kind: 'turn_end',
            timestamp: task.finishedAt,
            status: entry.stopped ? 'interrupted' : 'failed',
            ...(task.error ? { text: cleanAgentText(task.error, 1000) } : {})
          })
          this.persistTask(projectId, entry)
          throw error
        }
      } finally {
        if (!refreshed && entry.execution?.checkpoints.list().length) {
          refreshed = true
          await this.refreshGraph(projectId)
        }
        this.steerTracker.completeMainTurn(entry.stored.record.id, task.id)
        entry.busy = false
        entry.execution = undefined
      }
      // Xả cờ bận (`entry.busy` + `starting`) TRƯỚC khi phát `task`/`done` để thao tác nối tiếp ngay lập tức (vd: Hoàn tác hunk) không dính `agent_busy`.
      if (this.starting.get(projectId) === generation) this.starting.delete(projectId)
      if (finalEmit && active()) {
        this.persistTask(projectId, entry)
        this.deps.emit(projectId, finalEmit.result)
        this.deps.emit(projectId, { type: 'usage', usage: finalEmit.usage })
      }
    } catch (error) {
      if (active()) throw error
    } finally {
      if (this.starting.get(projectId) === generation) this.starting.delete(projectId)
    }
  }

  private assertTaskCurrent(projectId: string, entry: Entry): void {
    if (this.entries.get(projectId) !== entry || !entry.busy || entry.stopped || entry.controller?.signal.aborted) throw new AgentError('ai_cancelled', 'Đã dừng')
    if (!entry.isCurrent()) throw providerChanged()
  }

  private persistTask(projectId: string, entry: Entry): void {
    if (!entry.task) return
    if (entry.execution) entry.task.checkpointIds = entry.execution.checkpoints.list().map((item) => item.id)
    this.store.task(entry.stored, entry.task)
    if (this.entries.get(projectId) === entry && entry.isCurrent()) {
      this.deps.emit(projectId, { type: 'task', task: { ...entry.task } })
    }
  }

  /** Key hết hạn làm mọi lượt sau đều 401: xoá key đã lưu để lượt sau rơi về model miễn phí/đăng nhập thay vì kẹt mãi. */
  private async clearExpiredKey(model: Model, failure: Extract<AgentEvent, { type: 'error' }>): Promise<void> {
    if (failure.code !== 'ai_unauthorized') return
    if (!/expired|hết hạn/i.test(`${failure.detail ?? ''} ${failure.message}`)) return
    try {
      await (await this.deps.accounts()).clearExpiredApiKey?.(model.provider)
    } catch { /* dọn key hỏng là best-effort, không che lỗi gốc của lượt */ }
  }

  private async run(projectId: string, entry: Entry, model: Model, text: string, active: () => boolean, images: NonNullable<AgentPromptOptions['images']>): Promise<AgentEvent> {
    const closed = () => !active() || this.entries.get(projectId) !== entry
    /** Lỗi app đã phát hiện ở lượt này thắng chuỗi thô của SDK (SDK bọc 4xx thành "Connection error."). */
    const failure = (): Extract<AgentEvent, { type: 'error' }> | null => entry.providerFailure ? { type: 'error', ...entry.providerFailure } : null
    try {
      const session = await entry.session
      if (closed()) return CANCELLED
      if (!entry.isCurrent()) return PROVIDER_CHANGED
      if (session.model?.provider !== model.provider || session.model?.id !== model.id) await session.setModel(model)
      this.assertTaskCurrent(projectId, entry)
      entry.providerFailure = undefined
      const promptOptions: AgentSessionPromptOptions = {
        expandPromptTemplates: false,
        ...(images.length ? { images: images.map(({ mimeType, data }): AgentImageContent => ({ type: 'image', mimeType, data })) } : {})
      }
      await session.prompt(text, promptOptions)
      if (closed()) return CANCELLED
      if (entry.dispatchBlocked || !entry.isCurrent()) return PROVIDER_CHANGED
      const last = session.messages.filter((message) => message.role === 'assistant').at(-1) as { stopReason?: string; errorMessage?: string } | undefined
      if (last?.stopReason === 'aborted') return CANCELLED
      if (last?.stopReason === 'error') {
        const failureEvent = failure() ?? providerError(last.errorMessage ?? '')
        await this.clearExpiredKey(model, failureEvent)
        return failureEvent
      }
      const modelApi = typeof this.deps.api.forModel === 'function' ? this.deps.api.forModel() : this.deps.api
      const evaluated = await evaluateCitations(modelApi, projectId, entry.text)
      const snapped = snapCitationsToSymbols(evaluated.citations)
      const citations = await refreshCitationHashes(modelApi, projectId, snapped)
      const claims = evaluated.claims
      return closed() ? CANCELLED : { type: 'done', text: entry.text, citations, ...(claims.length > 0 ? { claims } : {}) }
    } catch (error) {
      if (closed()) return CANCELLED
      if (entry.dispatchBlocked || !entry.isCurrent()) return PROVIDER_CHANGED
      const httpFailure = error instanceof NexHttpError
        ? { type: 'error' as const, ...classifyProviderStatus(error.status, error.body) }
        : undefined
      const failureEvent = httpFailure ?? failure() ?? codedFailure(error) ?? providerError(error instanceof Error ? error.message : String(error))
      await this.clearExpiredKey(model, failureEvent)
      return failureEvent
    }
  }

  async abort(projectId: string): Promise<void> {
    const entry = this.entries.get(projectId)
    const hadTurn = this.starting.has(projectId) || entry?.busy === true
    this.invalidate(projectId)
    if (hadTurn) this.deps.emit(projectId, CANCELLED)
    if (!entry) return
    entry.stopped = true
    entry.controller?.abort()
    entry.gate.denyAll('Đã dừng')
    if (entry.task && ['running', 'waiting_approval'].includes(entry.task.status)) {
      entry.task.status = 'cancelled'
      entry.task.finishedAt = Date.now()
      this.recordActivity(entry, {
        sessionId: entry.stored.record.id,
        turnId: entry.task.id,
        kind: 'turn_end',
        timestamp: entry.task.finishedAt,
        status: 'interrupted'
      })
      this.persistTask(projectId, entry)
    }
    try { await (await entry.session).abort() } catch { /* Session creation may already have failed. */ }
    if (entry.stopped) entry.gate.denyAll('Đã dừng')
  }

  close(projectId: string): Promise<void> {
    this.invalidate(projectId)
    this.executionSettings.delete(projectId)
    for (const key of [...this.preservedRollbackPreviews.keys()]) {
      if (key.startsWith(`${projectId}:`)) this.preservedRollbackPreviews.delete(key)
    }
    defaultArtifactStore.closeProject(projectId)
    const entry = this.entries.get(projectId)
    return entry ? this.discard(projectId, entry, 'Đã đóng dự án') : Promise.resolve()
  }
  selectionChanged(): void {
    for (const [projectId, entry] of this.entries) this.discardIfStale(projectId, entry)
    for (const projectId of this.forking) this.invalidate(projectId)
  }

  private discardIfStale(projectId: string, entry: Entry): boolean {
    if (entry.isCurrent()) return false
    const hadTurn = entry.busy || this.starting.has(projectId)
    this.invalidate(projectId)
    void this.discard(projectId, entry, PROVIDER_CHANGED.message)
    if (hadTurn) this.deps.emit(projectId, PROVIDER_CHANGED)
    return true
  }

  private discard(projectId: string, entry: Entry, reason: string): Promise<void> {
    this.entries.delete(projectId)
    defaultArtifactStore.closeSession(projectId, entry.stored.record.id)
    entry.stopped = true
    entry.closeController.abort()
    entry.controller?.abort()
    entry.gate.denyAll(reason)
    if (entry.task && ['running', 'waiting_approval'].includes(entry.task.status)) {
      entry.task.status = 'cancelled'
      entry.task.finishedAt = Date.now()
      entry.task.error = reason
      this.recordActivity(entry, {
        sessionId: entry.stored.record.id,
        turnId: entry.task.id,
        kind: 'turn_end',
        timestamp: entry.task.finishedAt,
        status: 'interrupted',
        text: reason
      })
      this.persistTask(projectId, entry)
    }
    const cleanup: Promise<void> = entry.session.then(async (session) => {
      try { await session.abort() } catch { /* Failed sessions still need disposal. */ }
      try { await session.dispose() } catch { /* Sidecar có thể đã thoát. */ }
    }).catch(() => {}).finally(() => {
      this.disposing.delete(cleanup)
    })
    this.disposing.add(cleanup)
    return cleanup
  }

  private async release(projectId: string): Promise<void> {
    this.invalidate(projectId)
    const entry = this.entries.get(projectId)
    if (!entry) return
    await this.discard(projectId, entry, 'Đã đổi hội thoại')
  }

  async closeAll(): Promise<void> {
    const pendingOpens = [...this.opening.values()]
    const closings: Promise<void>[] = []
    for (const projectId of new Set([...this.entries.keys(), ...this.opening.keys(), ...this.starting.keys(), ...this.forking])) {
      closings.push(this.close(projectId))
    }
    if (pendingOpens.length > 0) {
      await Promise.allSettled(pendingOpens)
      for (const projectId of [...this.entries.keys()]) closings.push(this.close(projectId))
    }
    await Promise.allSettled([...closings, ...this.disposing])
    this.deliveryQueue.clearAll()
  }

  private ensureEntry(projectId: string, recipient: Recipient, active: () => boolean, id?: string, fresh = false, announce = true, forkFromOcId?: string): Promise<Entry | undefined> {
    const existing = this.entries.get(projectId)
    if (existing && !existing.failed && existing.isCurrent() && sameConsentTarget(existing.target, recipient.target) && !fresh && (!id || id === existing.stored.record.id)) return Promise.resolve(existing)
    const pending = this.opening.get(projectId)
    if (pending) return pending.then(() => this.ensureEntry(projectId, recipient, active, id, fresh, announce, forkFromOcId))
    if (existing) this.discard(projectId, existing, PROVIDER_CHANGED.message)
    const opening = this.open(projectId, recipient, active, id, fresh, announce, forkFromOcId)
    this.opening.set(projectId, opening)
    void opening.finally(() => { if (this.opening.get(projectId) === opening) this.opening.delete(projectId) }).catch(() => {})
    return opening
  }

  private async open(projectId: string, recipient: Recipient, active: () => boolean, id?: string, fresh = false, announce = true, forkFromOcId?: string): Promise<Entry | undefined> {
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    if (!active()) return
    if (!recipient.isCurrent()) throw providerChanged()
    const stored = await this.store.open(this.scope(projectId, root, recipient), recipient.model.id, id, fresh)
    if (!active()) return
    if (!recipient.isCurrent()) throw providerChanged()
    defaultArtifactStore.openSession(projectId, stored.record.id)
    const emit = (event: AgentEvent) => this.deps.emit(projectId, event)
    const closeController = new AbortController()
    const excludesLoaded = await this.loadSourceExcludes(projectId)
    if (!active()) return
    if (!recipient.isCurrent()) throw providerChanged()
    const entry = {
      target: recipient.target, isCurrent: recipient.isCurrent, busy: false, text: '', stopped: false,
      dispatchBlocked: false, stored, closeController, taskUsage: emptyUsage(), tools: new Map(), pricing: recipient.pricing, windowKnown: recipient.windowKnown, context: null,
      excludePatterns: excludesLoaded.patterns, excludePatternsFailed: excludesLoaded.failed,
      pendingApprovals: new Map<string, ApprovalRequest>()
    } as Entry
    entry.gate = createApprovalGate({
      root, sessionId: stored.record.id, getTaskId: () => entry.task?.id, getMode: () => this.getMode(projectId),
      getPolicy: () => entry.execution?.policy ?? 'review', canRunCommands: () => !!entry.execution?.allowCommands && !entry.stopped,
      ask: (request) => {
        this.assertTaskCurrent(projectId, entry)
        entry.pendingApprovals?.set(request.id, request)
        if (entry.task) { entry.task.status = 'waiting_approval'; this.persistTask(projectId, entry) }
        this.recordActivity(entry, {
          sessionId: entry.stored.record.id,
          turnId: entry.task?.id ?? entry.stored.record.id,
          kind: 'approval',
          approvalId: request.id,
          approvalPath: 'path' in request && typeof request.path === 'string' ? request.path : undefined,
          toolName: request.tool,
          timestamp: Date.now()
        })
        emit({ type: 'approval', request })
      },
      closed: (approvalId) => {
        entry.pendingApprovals?.delete(approvalId)
        emit({ type: 'approval_closed', id: approvalId })
        this.recordActivity(entry, {
          sessionId: entry.stored.record.id,
          turnId: entry.task?.id ?? entry.stored.record.id,
          kind: 'approval_closed',
          approvalId,
          timestamp: Date.now()
        })
        if (entry.task?.status === 'waiting_approval') { entry.task.status = 'running'; this.persistTask(projectId, entry) }
      },
      preview: (tool, input) => previewWrite(root, tool, input, (file) => this.assertEditable(projectId, file, root))
    })
    const create = this.deps.createSession ?? missingRuntime
    entry.session = create({
      cwd: root, agentDir: join(this.deps.dataDir, 'agent'), tools: toolsFor('edit'),
      sessionManager: stored.manager,
      ocId: stored.record.ocId ?? null,
      forkFromOcId: forkFromOcId ?? stored.forkFromOcId ?? null,
      onOcId: (ocId) => this.store.setOcId(stored, ocId),
      replayHistory: () => replayHistory(stored, cleanAgentText),
      projectId, gate: entry.gate, getMode: () => this.getMode(projectId),
      getPolicy: () => entry.execution?.policy ?? 'review',
      getTask: () => !entry.stopped && entry.busy ? entry.execution ?? null : null,
      assertEditable: (file) => this.assertEditable(projectId, file, root),
      sourceExcludes: async () => (await this.loadSourceExcludes(projectId)).patterns ?? [],
      onCheckpoint: () => this.persistTask(projectId, entry),
      modelRuntime: recipient.modelRuntime, model: recipient.model,
      beforeModelTurn: () => {
        this.assertTaskCurrent(projectId, entry)
        const task = entry.task
        if (!task) throw new AgentError('ai_cancelled', 'Đã dừng')
        task.turns++
        this.persistTask(projectId, entry)
      },
      onProviderFailure: (failure) => { entry.providerFailure = failure },
      signal: closeController.signal
    }).then((session) => {
      session.setActiveToolsByName(toolsFor(this.getMode(projectId), projectId))
      session.subscribe((event) => this.onEvent(projectId, entry, event))
      entry.live = session
      this.publishContext(projectId, entry)
      return session
    })
    entry.session.catch(() => { entry.failed = true })
    this.entries.set(projectId, entry)
    if (announce) emit({ type: 'session', sessionId: stored.record.id })
    return entry
  }

  private onEvent(projectId: string, entry: Entry, event: AgentSessionEvent): void {
    if (this.entries.get(projectId) !== entry || entry.stopped) return
    const emit = (value: AgentEvent) => this.deps.emit(projectId, value)
    if (event.type === 'message_update') {
      const message = event.assistantMessageEvent
      if (message.type === 'text_delta') { entry.text += message.delta; emit({ type: 'text', delta: message.delta }) }
      else if (message.type === 'thinking_delta') emit({ type: 'thinking', delta: cleanAgentText(message.delta, 8000) })
    } else if (event.type === 'tool_execution_start') {
      emit({ type: 'tool', name: event.toolName, status: 'start' })
      const tool: AgentToolRun = {
        id: event.toolCallId ?? randomUUID(), name: event.toolName, input: cleanAgentText(JSON.stringify(event.args ?? {}), 8000),
        output: '', status: 'running', startedAt: Date.now()
      }
      entry.tools.set(tool.id, tool)
      this.recordActivity(entry, {
        sessionId: entry.stored.record.id,
        turnId: entry.task?.id ?? entry.stored.record.id,
        callId: tool.id,
        kind: 'tool_start',
        toolName: tool.name,
        input: tool.input,
        status: 'running',
        timestamp: tool.startedAt
      })
      emit({ type: 'tool_detail', tool: { ...tool } })
    } else if (event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
      const id = event.toolCallId ?? [...entry.tools.values()].findLast((tool) => tool.name === event.toolName && tool.status === 'running')?.id
      const tool = id && entry.tools.get(id)
      if (event.type === 'tool_execution_end') emit({ type: 'tool', name: event.toolName, status: 'end', error: event.isError })
      if (!tool) return
      const output = event.type === 'tool_execution_end' ? event.result : event.partialResult
      const rawOutput = messageText(output?.content) || JSON.stringify(output?.details ?? {})
      if (event.type === 'tool_execution_end') {
        let artifactId: string | undefined
        const requiresExcludes = typeof this.deps.api?.aiSourceExcludes === 'function'
        const excludesReady = !requiresExcludes || (!entry.excludePatternsFailed && Array.isArray(entry.excludePatterns))
        if (
          (Buffer.byteLength(rawOutput, 'utf8') > ARTIFACT_THRESHOLD_BYTES || rawOutput.length > 20_480) &&
          !/@artifact\.read\(id="art_[A-Za-z0-9_-]+"/.test(rawOutput)
        ) {
          if (!excludesReady) {
            tool.output = '[Đã ẩn đầu ra công cụ vì không xác minh được phạm vi loại trừ nguồn AI]'
          } else {
            defaultArtifactStore.openSession(projectId, entry.stored.record.id)
            const storedArt = defaultArtifactStore.storeFilteredOutput({
              projectId,
              sessionId: entry.stored.record.id,
              toolName: tool.name,
              rawOutput,
              filter: { root: entry.stored.scope.root, excludePatterns: entry.excludePatterns, extraSecrets: [...activeSecrets] },
              thresholdBytes: ARTIFACT_THRESHOLD_BYTES
            })
            tool.output = storedArt.truncated ? storedArt.inlineText : cleanAgentText(storedArt.inlineText, 32_000)
            artifactId = storedArt.meta?.artifactId
          }
        } else {
          tool.output = excludesReady
            ? cleanAgentText(rawOutput, 32_000)
            : '[Đã ẩn đầu ra công cụ vì không xác minh được phạm vi loại trừ nguồn AI]'
        }
        tool.status = event.isError ? 'failed' : 'completed'
        tool.durationMs = Date.now() - tool.startedAt
        this.loopMonitor.recordCall({
          sessionId: entry.stored.record.id,
          toolName: tool.name,
          args: tool.input,
          output: tool.output,
          isError: event.isError
        })
        this.recordActivity(entry, {
          sessionId: entry.stored.record.id,
          turnId: entry.task?.id ?? entry.stored.record.id,
          callId: tool.id,
          kind: 'tool_end',
          toolName: tool.name,
          output: /@artifact\.read\(id="art_[A-Za-z0-9_-]+"/.test(tool.output) ? tool.output : cleanAgentText(tool.output, 4000),
          ...(artifactId ? { artifactId } : {}),
          isError: event.isError,
          status: event.isError ? 'failed' : 'completed',
          timestamp: Date.now()
        })
      } else {
        const requiresExcludes = typeof this.deps.api?.aiSourceExcludes === 'function'
        const excludesReady = !requiresExcludes || (!entry.excludePatternsFailed && Array.isArray(entry.excludePatterns))
        tool.output = excludesReady
          ? cleanAgentText(rawOutput, 32_000)
          : '[Đã ẩn đầu ra công cụ vì không xác minh được phạm vi loại trừ nguồn AI]'
      }
      emit({ type: 'tool_detail', tool: { ...tool } })
    } else if (event.type === 'message_end' && event.message.role === 'assistant') {
      this.recordUsage(projectId, entry, event.message)
    } else if (event.type === 'turn_end') {
      this.publishContext(projectId, entry)
    } else if (event.type === 'auto_retry_start') {
      const scrubbedMsg = scrub(event.errorMessage)
      this.recordActivity(entry, {
        sessionId: entry.stored.record.id,
        turnId: entry.task?.id ?? entry.stored.record.id,
        kind: 'retry',
        text: scrubbedMsg,
        timestamp: Date.now()
      })
      emit({ type: 'retry', attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs, message: scrubbedMsg })
    } else if (event.type === 'compaction_start' || event.type === 'compaction_end') {
      this.recordActivity(entry, {
        sessionId: entry.stored.record.id,
        turnId: entry.task?.id ?? entry.stored.record.id,
        kind: 'compaction',
        text: event.type === 'compaction_start' ? 'start' : 'end',
        timestamp: Date.now()
      })
      emit({ type: 'compaction', active: event.type === 'compaction_start' })
      if (event.type === 'compaction_end') {
        if (event.result?.usage) this.recordUsage(projectId, entry, { usage: event.result.usage })
        this.publishContext(projectId, entry)
      }
    }
  }

  /** Phát số context khi nó đổi. Chạy ở turn_end vì lúc message_end Pi chưa ghi tin nhắn vừa xong vào phiên nên số còn cũ một nhịp. */
  private publishContext(projectId: string, entry: Entry): void {
    const next = contextOf(entry)
    if (next?.tokens === entry.context?.tokens && next?.window === entry.context?.window) return
    entry.context = next
    if (this.entries.get(projectId) === entry && !entry.stopped) this.deps.emit(projectId, { type: 'context', context: next })
  }

  private recordUsage(projectId: string, entry: Entry, message: { usage?: unknown }): void {
    const usage = usageFromMessage(message, entry.pricing === 'known' || entry.pricing === 'free')
    if (entry.pricing === 'free') usage.costUsd = 0
    const first = entry.taskUsage.inputTokens + entry.taskUsage.outputTokens + entry.taskUsage.cacheReadTokens + entry.taskUsage.cacheWriteTokens === 0
    entry.taskUsage = first ? usage : addUsage(entry.taskUsage, usage)
    // A completed provider response may be billable even if the user then cancels,
    // closes the project or changes accounts. Latest per-task totals avoid replay duplication.
    if (entry.task) entry.stored.manager.appendCustomEntry('nexgraph_usage', { ...entry.taskUsage, taskId: entry.task.id })
    this.deps.emit(projectId, { type: 'usage', usage: transcriptUsage(entry.stored) })
  }

  /**
   * Đồng bộ trạng thái đã giao cho mục delivery tương ứng khi lượt `prompt()` do renderer điều phối kết thúc thành công.
   * Không tự phát lại `this.prompt()` từ Main để tránh gửi đúp lượt `send_now` và tránh tranh chấp hàng đợi `useAgentController`.
   */
  private acknowledgePromptDeliveries(projectId: string, sessionId: string, promptText: string, taskId: string): void {
    const trimmed = promptText.trim()
    const items = this.deliveryQueue.getState(sessionId).items
    for (const item of items) {
      if (item.status !== 'queued' && item.status !== 'sending') continue
      const isDirectMatch = item.kind === 'send_now' || item.kind === 'steer'
      const isExactQueuedMatch = item.text.trim() === trimmed || trimmed.startsWith(`${item.text.trim()}\n`)
      if (!isDirectMatch && !isExactQueuedMatch) continue
      try {
        this.acknowledgeDelivery(projectId, sessionId, item.id, taskId)
      } catch {
        /* đã chuyển trạng thái trước đó */
      }
      if (!isDirectMatch) break
    }
  }

  private recordActivity(entry: Entry, event: AgentActivityEventInput): void {
    if (entry.stored.readOnly) return
    try {
      entry.stored.manager.appendActivityEvent(event)
    } catch {
      /* Activity log must never break active agent execution. */
    }
  }
}
