import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, posix } from 'node:path'
import { readJson, writeJson } from '../../platform/settings'
// Chỉ import kiểu: pi là ESM, main là CJS nên giá trị phải nạp bằng loadPi() (docs/spikes/2026-11-pi-monaco-electron.md mục a).
import type { ExtensionAPI, ModelRuntime } from '@earendil-works/pi-coding-agent'
import type {
  AgentImageContent, AgentModel, AgentModelLookup, AgentSession, AgentSessionEvent, AgentSessionPromptOptions, ContextUsage
} from './types'
export type { AgentImageContent, AgentModel, AgentModelLookup, AgentSession, AgentSessionEvent, AgentSessionPromptOptions, ContextUsage } from './types'
import {
  normalizeConsentTarget, sameConsentTarget, type AgentEvent, type AgentMode, type AiConsentTarget,
  type AgentExecutionSettings, type AgentExecutionPolicy, type AgentRunLimits, type AgentUsage, type AgentToolRun, type AgentContextUsage,
  type AgentTask, type AgentSessionInfo, type AgentSessionSnapshot, type AgentPromptOptions,
  type AgentCheckpointInfo, type AgentRollbackResult
} from '@nexgraph/contracts/agent-types'
import { FsError, resolveInside } from '../../platform/project-fs'
import { verifyCitations } from './citations'
import type { EngineApi } from '../../platform/engine/api'
import { createApprovalGate, toProjectRelative, type ApprovalGate } from './approval'
import { createNexgraphExtension, previewWrite, toolsFor } from './extension'
import { modeInstruction, NEXGRAPH_RULES } from './skill'
import { SessionStore, type SessionScope, type StoredSession } from './session-store'
import type { NexGraphSessionLog } from './session-log'
import { addUsage, emptyUsage, messageText, replayHistory, transcript, transcriptUsage, usageFromMessage } from './session-transcript'
import { TaskExecution } from './process-tools'
import { CheckpointStore } from './checkpoints'
import { prepareAgentContext } from './context'
import { contextTooSmall, smallContextMessage } from './context-window'
import type { NexProvider } from './nex/config'

/** Module bọc duy nhất nạp pi. */
export const loadPi = () => import('@earendil-works/pi-coding-agent')

// Các adapter này nhận fetch theo request. Google dùng transport SDK riêng.
const GUARDED_HTTP_APIS = new Set([
  'openai-completions', 'openai-responses', 'openai-codex-responses', 'azure-openai-responses',
  'anthropic-messages', 'mistral-conversations', 'pi-messages'
])
const SYSTEM_PROMPT = 'Bạn là trợ lý mã nguồn NexGraph. Hỏi và Lập kế hoạch chỉ đọc. Chế độ Sửa dùng quyền thực thi do người dùng chọn cho tác vụ. Tra đồ thị, nêu ảnh hưởng, sửa mã và chạy kiểm thử khi được cấp công cụ. Khi công cụ báo xung đột hoặc bị từ chối, hãy báo rõ và điều chỉnh kế hoạch.'
const TOOL_EXTENSION = 'nexgraph'

/** Lỗi có mã mà toIpcResult chuyển nguyên về renderer. */
export class AgentError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message)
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
  extension: (pi: ExtensionAPI) => void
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
  /** Runtime khác Pi (Nex) cần id dự án, hộp duyệt và chế độ hiện tại; Pi bỏ qua. */
  projectId?: string
  gate?: ApprovalGate
  getMode?: () => AgentMode
  getPolicy?: () => AgentExecutionPolicy
  getTask?: () => TaskExecution | null
  assertEditable?: (file: string) => void
  onCheckpoint?: () => void
  beforeModelTurn?(): void
  remainingTokens?(): number
  /** Lỗi do app phát hiện trước khi gửi (cửa sổ ngữ cảnh, HTTP 4xx): main biết mã chính xác. */
  onProviderFailure?(failure: ProviderFailure): void
  /** Tín hiệu đóng phiên: cho runtime (Nex) dừng tiến trình ngay cả khi đang khởi động. */
  signal?: AbortSignal
  assertDispatch(model: Model, resolvedEndpoint?: boolean): void
  assertRequest(url: URL): void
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
}

export type AgentDeps = {
  api: EngineApi
  dataDir: string
  accounts(): Promise<AgentAccounts>
  rootOf(projectId: string): Promise<string>
  emit(projectId: string, e: AgentEvent): void
  createSession?: (spec: SessionSpec) => Promise<AgentSession>
  editorState?(projectId: string): { file: string; dirty: boolean }[]
}

/** Phiên pi thật: không đọc ~/.pi, không nạp extension/skill/cài đặt của dự án (mở repo lạ không được chạy mã của nó). */
export async function createPiSession(spec: SessionSpec): Promise<AgentSession> {
  const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await loadPi()
  const settingsManager = SettingsManager.inMemory({
    cacheWarming: 'off', retry: { enabled: true, maxRetries: 2, baseDelayMs: 1000, maxAgentDelayMs: 15_000, provider: { maxRetries: 0 } }
  }, { projectTrusted: false })
  const resourceLoader = new DefaultResourceLoader({
    cwd: spec.cwd, agentDir: spec.agentDir, settingsManager,
    // noContextFiles: pi đọc AGENTS.md/CLAUDE.md từ gốc dự án lên tận / và agentDir; tệp ngoài dự án không được gửi đi.
    noExtensions: true, disabledBuiltinExtensions: ['mcp', 'codemode'],
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [{ name: TOOL_EXTENSION, factory: spec.extension }],
    systemPrompt: SYSTEM_PROMPT,
    appendSystemPrompt: [NEXGRAPH_RULES]
  })
  await resourceLoader.reload()
  const { session } = await createAgentSession({
    cwd: spec.cwd, agentDir: spec.agentDir, settingsManager, resourceLoader,
    sessionManager: SessionManager.inMemory(spec.cwd),
    modelRuntime: spec.modelRuntime as unknown as ModelRuntime, model: spec.model as unknown as NonNullable<Parameters<typeof createAgentSession>[0]>['model'],
    noTools: 'all', tools: spec.tools, excludeTools: ['mcp__*']
  })
  // Nếu extension tải thiếu, Pi có thể thay bằng công cụ dựng sẵn cùng tên.
  const registered = session.getAllTools()
  if (registered.length !== spec.tools.length ||
      registered.some((tool) => !spec.tools.includes(tool.name) || tool.sourceInfo.path !== `<inline:${TOOL_EXTENSION}>`)) {
    await session.dispose()
    throw new AgentError('ai_error', 'Không nạp được bộ công cụ an toàn của NexGraph')
  }
  const stream = session.agent.streamFunction
  session.agent.streamFunction = (model, context, options) => {
    spec.beforeModelTurn?.()
    spec.assertDispatch(model as unknown as AgentModel)
    const fetch: typeof globalThis.fetch = async (input, init) => {
      spec.assertDispatch(model as unknown as AgentModel)
      spec.assertRequest(new URL(typeof input === 'string' || input instanceof URL ? input : input.url))
      const response = await (options?.fetch ?? globalThis.fetch)(input, { ...init, redirect: 'manual' })
      // SDK bọc lỗi HTTP thành chuỗi chung ("Connection error.") và mất mã trạng thái: ghi lại đúng mã + body
      // để lượt chat báo "sai key / không có model / yêu cầu không hợp lệ" thay vì "không kết nối được".
      if (!response.ok) {
        let body = ''
        try { body = (await response.clone().text()).slice(0, 4000) } catch { /* body không đọc được: chỉ dùng mã */ }
        spec.onProviderFailure?.(classifyProviderStatus(response.status, body))
      }
      return response
    }
    return stream(model, context, {
      ...options,
      ...(spec.remainingTokens ? { maxTokens: Math.min(options?.maxTokens ?? model.maxTokens, Math.max(MIN_OUTPUT_TOKENS, spec.remainingTokens())) } : {}),
      ...(GUARDED_HTTP_APIS.has(model.api) ? { fetch } : {}),
      ...(model.api === 'openai-codex-responses' ? { transport: 'sse' as const } : {}),
      onPayload: (payload, requestModel) => {
        // SDK có thể đổi endpoint theo OAuth sau khi nhận model. Kiểm tra model thật ngay trước khi gửi payload.
        spec.assertDispatch(requestModel as unknown as AgentModel, true)
        // SDK tự kẹp maxTokens theo cửa sổ ngữ cảnh (có thể còn 1): chặn trước khi gửi thay vì để provider 400.
        const capped = outputTokensOf(payload)
        if (capped !== undefined && capped < MIN_OUTPUT_TOKENS) {
          const failure = contextWindowFailure(requestModel.contextWindow)
          spec.onProviderFailure?.(failure)
          throw new AgentError(failure.code, failure.message)
        }
        return options?.onPayload?.(payload, requestModel)
      }
    })
  }
  return session as unknown as AgentSession
}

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
  limitError?: string
  pricing: Recipient['pricing']
  windowKnown: boolean
  /** Số context đã báo cuối cùng, để chỉ phát sự kiện khi đổi. */
  context: AgentContextUsage | null
  /** Phiên đã tạo xong (entry.session còn đang chờ thì chưa có). */
  live?: AgentSession
  /** Lỗi provider do app phát hiện ở lượt đang chạy (cửa sổ ngữ cảnh, HTTP 4xx) — chính xác hơn chuỗi thô của SDK. */
  providerFailure?: ProviderFailure
  failed?: boolean
}

function selectedModel(accounts: AgentAccounts): Model | undefined {
  const selected = accounts.getSelectedModel()
  if (!selected || typeof selected.provider !== 'string' || typeof selected.id !== 'string') return undefined
  return accounts.modelRuntime.getModel(selected.provider, selected.id)
}

const targetFor = (model: Model | undefined): AiConsentTarget | null =>
  model ? normalizeConsentTarget(model.provider, model.baseUrl) : null

function inConsentBase(base: URL, request: URL): boolean {
  const path = base.pathname.replace(/\/+$/, '')
  if (request.origin !== base.origin || (request.pathname !== path && !request.pathname.startsWith(path + '/'))) return false
  for (const [name, value] of base.searchParams) {
    if (!request.searchParams.getAll(name).includes(value)) return false
  }
  return true
}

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
  if (activeSecrets.size > 32) activeSecrets.delete(activeSecrets.values().next().value!)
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
    .replace(/\b(sk-|gsk_|AIza|xoxb-|ghp_)[A-Za-z0-9_\-]{6,}/gi, '$1***')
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
  const status = statusOf(raw)
  if (status) return classifyProviderStatus(status, raw)
  if (NETWORK.test(raw)) return { code: 'ai_unreachable', message: 'Không kết nối được tới nhà cung cấp AI.' }
  return { code: 'ai_error', message: 'Trợ lý AI gặp lỗi' }
}

/** Ánh xạ lỗi nhà cung cấp sang mã/câu tiếng Việt, dùng lại mã của chat.ts cũ. */
function providerError(raw: string, failure?: ProviderFailure): AgentEvent {
  if (failure) return { type: 'error', ...failure }
  return { type: 'error', ...classifyProviderError(raw) }
}
const CANCELLED: AgentEvent = { type: 'error', code: 'ai_cancelled', message: 'Đã dừng' }
const PROVIDER_CHANGED = { type: 'error', code: 'ai_provider_changed', message: 'Nhà cung cấp AI đã thay đổi. Hãy kiểm tra đích nhận và gửi lại câu hỏi.' } as const
const providerChanged = () => new AgentError(PROVIDER_CHANGED.code, PROVIDER_CHANGED.message)

/** Ngân sách token cộng dồn đầu vào của mọi lượt gọi model trong tác vụ; một câu Hỏi dùng ~18 tool đã vượt 120k ([NEX-budget]). */
export const DEFAULT_RUN_LIMITS: AgentRunLimits = { maxTurns: 30, maxDurationMs: 600_000, maxTokens: 400_000 }
const LIMITS_FILE = 'agent-limits.json'
const validLimits = (limits: AgentRunLimits | undefined): limits is AgentRunLimits => !!limits &&
  Number.isSafeInteger(limits.maxTurns) && limits.maxTurns >= 1 &&
  Number.isSafeInteger(limits.maxTokens) && limits.maxTokens >= 1 &&
  Number.isSafeInteger(limits.maxDurationMs) && limits.maxDurationMs >= 1 && limits.maxDurationMs <= 2_147_483_647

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
  private readonly runLimits = new Map<string, AgentRunLimits>()
  private readonly starting = new Map<string, number>()
  private readonly generations = new Map<string, number>()
  private readonly rollbacks = new Set<string>()
  private readonly forking = new Set<string>()
  private readonly disposing = new Set<Promise<void>>()
  private readonly store: SessionStore

  constructor(private readonly deps: AgentDeps) {
    this.store = new SessionStore(deps.dataDir)
  }

  private active(projectId: string, generation: number): boolean {
    return (this.generations.get(projectId) ?? 0) === generation
  }

  private invalidate(projectId: string): void {
    this.generations.set(projectId, (this.generations.get(projectId) ?? 0) + 1)
    this.starting.delete(projectId)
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

  getLimits(projectId: string): AgentRunLimits {
    const own = this.runLimits.get(projectId)
    if (own) return { ...own }
    const saved = readJson(join(this.deps.dataDir, LIMITS_FILE))[projectId] as AgentRunLimits | undefined
    if (!validLimits(saved)) return { ...DEFAULT_RUN_LIMITS }
    const limits = { maxTurns: saved.maxTurns, maxDurationMs: saved.maxDurationMs, maxTokens: saved.maxTokens }
    this.runLimits.set(projectId, limits)
    return { ...limits }
  }
  setLimits(projectId: string, limits: AgentRunLimits): void {
    if (!validLimits(limits)) {
      throw new AgentError('bad_param', 'Ngân sách phải là số nguyên dương và thời gian phải nằm trong giới hạn bộ đếm của hệ thống')
    }
    this.assertIdle(projectId)
    const value = { maxTurns: limits.maxTurns, maxDurationMs: limits.maxDurationMs, maxTokens: limits.maxTokens }
    this.runLimits.set(projectId, value)
    // Giới hạn chỉnh trong app giữ qua lần khởi động lại; ghi lỗi thì vẫn dùng trong phiên này.
    const file = join(this.deps.dataDir, LIMITS_FILE)
    try { writeJson(file, { ...readJson(file), [projectId]: value }) } catch { /* đĩa chỉ đọc: giữ trong bộ nhớ */ }
  }

  setMode(projectId: string, mode: AgentMode): void {
    if (!['ask', 'plan', 'edit'].includes(mode)) throw new AgentError('bad_param', 'Chế độ trợ lý không hợp lệ')
    const entry = this.entries.get(projectId)
    entry?.gate.denyAll('Đã đổi chế độ')
    this.modes.set(projectId, mode)
    void entry?.session.then((session) => session.setActiveToolsByName(toolsFor(this.getMode(projectId), projectId))).catch(() => {})
    if (mode !== 'edit' && entry?.busy && entry.execution?.allowCommands) void this.abort(projectId)
  }

  approve(projectId: string, id: string, allow: boolean): void {
    const entry = this.entries.get(projectId)
    if (entry && !this.discardIfStale(projectId, entry)) entry.gate.resolve(id, allow)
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

  async snapshot(projectId: string): Promise<AgentSessionSnapshot> {
    const recipient = await this.recipient()
    const defaults = {
      mode: this.getMode(projectId), policy: this.getPolicy(projectId), execution: this.getExecution(projectId),
      limits: this.getLimits(projectId)
    }
    if (!recipient) return { ...defaults, session: null, messages: [], task: null, usage: emptyUsage() }
    const generation = this.generations.get(projectId) ?? 0
    const entry = await this.ensureEntry(projectId, recipient, () => this.active(projectId, generation))
    if (!entry || !recipient.isCurrent()) throw providerChanged()
    const { file: _file, task: _task, ...info } = entry.stored.record
    entry.windowKnown = recipient.windowKnown
    const context = contextOf(entry, recipient.model)
    return {
      ...defaults, session: info, messages: transcript(entry.stored, cleanAgentText), task: entry.task ?? entry.stored.record.task ?? null,
      usage: transcriptUsage(entry.stored), ...(context ? { context } : {})
    }
  }

  async newSession(projectId: string): Promise<AgentSessionSnapshot> {
    this.assertIdle(projectId)
    const recipient = await this.recipient()
    if (!recipient) throw new AgentError('ai_not_configured', 'Chọn mô hình trước khi tạo hội thoại')
    await this.release(projectId)
    const generation = this.generations.get(projectId) ?? 0
    await this.ensureEntry(projectId, recipient, () => this.active(projectId, generation), undefined, true)
    return this.snapshot(projectId)
  }

  async forkSession(projectId: string, id: string): Promise<AgentSessionSnapshot> {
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
        ? await liveEntry.live.forkOcSession().catch(() => null)
        : null
      const beforeRelease = this.generations.get(projectId) ?? 0
      await this.release(projectId)
      const generation = beforeRelease + 1
      if (!this.active(projectId, generation)) throw providerChanged()
      if (!recipient.isCurrent() || realpathSync.native(await this.deps.rootOf(projectId)) !== root) throw providerChanged()
      let fork: StoredSession
      try { fork = await this.store.fork(scope, recipient.model.id, id, forkedOcId ?? undefined) } catch (error) {
        const known = error as { code?: string; message?: string }
        if (known.code && ['bad_param', 'session_not_found', 'session_missing', 'session_corrupt'].includes(known.code)) throw new AgentError(known.code, known.message ?? 'Không thể tách hội thoại')
        throw error
      }
      const currentRoot = realpathSync.native(await this.deps.rootOf(projectId))
      if (!this.active(projectId, generation) || !recipient.isCurrent() || currentRoot !== root) throw providerChanged()
      this.executionSettings.delete(projectId)
      await this.ensureEntry(projectId, recipient, () => this.active(projectId, generation), fork.record.id, false, true, fork.forkFromOcId)
      return await this.snapshot(projectId)
    } finally {
      this.forking.delete(projectId)
    }
  }

  async switchSession(projectId: string, id: string): Promise<AgentSessionSnapshot> {
    this.assertIdle(projectId)
    const recipient = await this.recipient()
    if (!recipient) throw new AgentError('ai_not_configured', 'Chọn mô hình trước khi mở hội thoại')
    const root = realpathSync.native(await this.deps.rootOf(projectId))
    if (!this.store.list(this.scope(projectId, root, recipient)).some((item) => item.id === id)) {
      throw new AgentError('session_not_found', 'Hội thoại không thuộc tài khoản và dự án đang chọn')
    }
    await this.release(projectId)
    const generation = this.generations.get(projectId) ?? 0
    await this.ensureEntry(projectId, recipient, () => this.active(projectId, generation), id)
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
    this.store.remove(this.scope(projectId, root, recipient), id)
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
    const manifest = join(directory, 'tasks', taskId + '.json')
    if (!existsSync(manifest)) throw new AgentError('task_not_found', 'Tác vụ không thuộc hội thoại của tài khoản và dự án hiện tại')
    const task = JSON.parse(readFileSync(manifest, 'utf8')) as AgentTask
    if (task.id !== taskId || !this.store.list(this.scope(projectId, root, recipient)).some((item) => item.id === task.sessionId)) {
      throw new AgentError('task_not_found', 'Không tìm thấy hội thoại của tác vụ')
    }
    if (!recipient.isCurrent()) throw providerChanged()
    return { scope, store: new CheckpointStore(root, join(directory, 'checkpoints'), taskId, (file) => this.assertEditable(projectId, file, root)) }
  }

  async checkpoints(projectId: string, taskId: string): Promise<AgentCheckpointInfo[]> {
    return (await this.checkpointStore(projectId, taskId)).store.list()
  }
  async rollback(projectId: string, taskId: string): Promise<AgentRollbackResult> {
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
      const entry = await this.ensureEntry(projectId, recipient, active, undefined, false, false)
      if (!entry || !active()) return
      if (entry.stored.readOnly) {
        throw new AgentError('session_readonly', 'Hội thoại cũ bị hỏng một phần và đang mở ở chế độ chỉ đọc. Hãy tạo hội thoại mới hoặc tách nhánh.')
      }
      if (entry.busy) throw new AgentError('agent_busy', 'Trợ lý đang trả lời')
      entry.busy = true
      entry.stopped = false
      entry.dispatchBlocked = false
      entry.limitError = undefined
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
        turns: 0, limits: this.getLimits(projectId), checkpointIds: []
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
      const timer = setTimeout(() => this.limit(projectId, entry, 'Đã đạt giới hạn thời gian của tác vụ'), task.limits.maxDurationMs)
      try {
        const context = await prepareAgentContext({ root: entry.stored.scope.root, api: this.deps.api, projectId, items: options?.context ?? [] })
        this.assertTaskCurrent(projectId, entry)
        const promptStartedAt = Date.now()
        const beforeMessages = entry.stored.manager.messageCount()
        entry.stored.manager.appendCustomEntry('nexgraph_input', { text: cleanAgentText(text, 200_000), context: context.items })
        this.store.touch(entry.stored, recipient.model.id, cleanAgentText(text, 200_000))
        const planning = modeInstruction(this.getMode(projectId))
        const planningNote = planning ? '\n\n' + planning : ''
        const result = await this.run(projectId, entry, recipient.model, text + planningNote + (context.prompt ? '\n\n' + context.prompt : ''), active, images)
        if (active()) {
          const completed = result.type === 'done'
          const error = result.type === 'error' ? result.message : undefined
          task.status = completed ? 'completed' : entry.stopped && !entry.limitError ? 'cancelled' : 'failed'
          task.finishedAt = Date.now()
          if (error) task.error = error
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
          if (completed) entry.stored.manager.appendCustomEntry('nexgraph_result', {
            text: cleanAgentText(result.text, 200_000), citations: result.citations, tools: [...entry.tools.values()]
          })
          this.persistTask(projectId, entry)
          this.deps.emit(projectId, result)
          this.deps.emit(projectId, { type: 'usage', usage: transcriptUsage(entry.stored) })
        }
      } catch (error) {
        if (active()) {
          task.status = entry.stopped && !entry.limitError ? 'cancelled' : 'failed'
          task.finishedAt = Date.now()
          task.error = entry.limitError ?? (error instanceof Error ? scrub(error.message) : 'Không khởi động được tác vụ')
          this.persistTask(projectId, entry)
          throw error
        }
      } finally {
        clearTimeout(timer)
        if (entry.execution?.checkpoints.list().length) await this.refreshGraph(projectId)
        entry.busy = false
        entry.execution = undefined
      }
    } catch (error) {
      if (active()) throw error
    } finally {
      if (this.starting.get(projectId) === generation) this.starting.delete(projectId)
    }
  }

  private assertTaskCurrent(projectId: string, entry: Entry): void {
    if (entry.limitError) throw new AgentError('agent_limit', entry.limitError)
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

  private limit(projectId: string, entry: Entry, message: string): void {
    if (!entry.busy || entry.limitError || this.entries.get(projectId) !== entry) return
    entry.limitError = message
    entry.controller?.abort()
    entry.gate.denyAll(message)
    void entry.session.then((session) => session.abort()).catch(() => {})
  }

  private async run(projectId: string, entry: Entry, model: Model, text: string, active: () => boolean, images: NonNullable<AgentPromptOptions['images']>): Promise<AgentEvent> {
    const closed = () => !active() || this.entries.get(projectId) !== entry
    /** Lỗi app đã phát hiện ở lượt này thắng chuỗi thô của SDK (SDK bọc 4xx thành "Connection error."). */
    const failure = (): AgentEvent | null => entry.providerFailure ? { type: 'error', ...entry.providerFailure } : null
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
      if (entry.limitError) return { type: 'error', code: 'agent_limit', message: entry.limitError }
      if (entry.dispatchBlocked || !entry.isCurrent()) return PROVIDER_CHANGED
      const last = session.messages.filter((message) => message.role === 'assistant').at(-1) as { stopReason?: string; errorMessage?: string } | undefined
      if (last?.stopReason === 'aborted') return CANCELLED
      if (last?.stopReason === 'error') return failure() ?? providerError(last.errorMessage ?? '')
      const citations = await verifyCitations(this.deps.api, projectId, entry.text)
      return closed() ? CANCELLED : { type: 'done', text: entry.text, citations }
    } catch (error) {
      if (closed()) return CANCELLED
      if (entry.limitError) return { type: 'error', code: 'agent_limit', message: entry.limitError }
      if (entry.dispatchBlocked || !entry.isCurrent()) return PROVIDER_CHANGED
      return failure() ?? providerError(error instanceof Error ? error.message : String(error))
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
      this.persistTask(projectId, entry)
    }
    try { await (await entry.session).abort() } catch { /* Session creation may already have failed. */ }
    entry.gate.denyAll('Đã dừng')
  }

  close(projectId: string): Promise<void> {
    this.invalidate(projectId)
    this.executionSettings.delete(projectId)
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
    entry.stopped = true
    entry.closeController.abort()
    entry.controller?.abort()
    entry.gate.denyAll(reason)
    if (entry.task && ['running', 'waiting_approval'].includes(entry.task.status)) {
      entry.task.status = 'cancelled'
      entry.task.finishedAt = Date.now()
      entry.task.error = reason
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
    const emit = (event: AgentEvent) => this.deps.emit(projectId, event)
    const closeController = new AbortController()
    const entry = {
      target: recipient.target, isCurrent: recipient.isCurrent, busy: false, text: '', stopped: false,
      dispatchBlocked: false, stored, closeController, taskUsage: emptyUsage(), tools: new Map(), pricing: recipient.pricing, windowKnown: recipient.windowKnown, context: null
    } as Entry
    const consentBase = new URL(entry.target.baseUrl)
    entry.gate = createApprovalGate({
      root, getMode: () => this.getMode(projectId),
      getPolicy: () => entry.execution?.policy ?? 'review', canRunCommands: () => !!entry.execution?.allowCommands && !entry.stopped,
      ask: (request) => {
        this.assertTaskCurrent(projectId, entry)
        if (entry.task) { entry.task.status = 'waiting_approval'; this.persistTask(projectId, entry) }
        emit({ type: 'approval', request })
      },
      closed: (approvalId) => {
        emit({ type: 'approval_closed', id: approvalId })
        if (entry.task?.status === 'waiting_approval') { entry.task.status = 'running'; this.persistTask(projectId, entry) }
      },
      preview: (tool, input) => previewWrite(root, tool, input, (file) => this.assertEditable(projectId, file, root))
    })
    const create = this.deps.createSession ?? createPiSession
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
      onCheckpoint: () => this.persistTask(projectId, entry),
      extension: createNexgraphExtension({
        api: this.deps.api, projectId, root, gate: entry.gate,
        getMode: () => this.getMode(projectId), getTask: () => !entry.stopped && entry.busy ? entry.execution ?? null : null,
        assertEditable: (file) => this.assertEditable(projectId, file, root),
        onCheckpoint: () => this.persistTask(projectId, entry),
        onWriteConflict: (message) => {
          if (this.entries.get(projectId) === entry && !entry.stopped) emit({ type: 'write_conflict', message })
        }
      }),
      modelRuntime: recipient.modelRuntime, model: recipient.model,
      beforeModelTurn: () => {
        this.assertTaskCurrent(projectId, entry)
        const task = entry.task!
        const tokens = entry.taskUsage.inputTokens + entry.taskUsage.outputTokens + entry.taskUsage.cacheReadTokens + entry.taskUsage.cacheWriteTokens
        if (tokens >= task.limits.maxTokens) {
          this.limit(projectId, entry, 'Đã đạt ngân sách token của tác vụ')
          throw new AgentError('agent_limit', entry.limitError!)
        }
        if (task.turns >= task.limits.maxTurns) {
          this.limit(projectId, entry, 'Đã đạt giới hạn số lượt gọi mô hình của tác vụ')
          throw new AgentError('agent_limit', entry.limitError!)
        }
        task.turns++
        this.persistTask(projectId, entry)
      },
      remainingTokens: () => {
        const used = entry.taskUsage.inputTokens + entry.taskUsage.outputTokens + entry.taskUsage.cacheReadTokens + entry.taskUsage.cacheWriteTokens
        return Math.max(0, (entry.task?.limits.maxTokens ?? DEFAULT_RUN_LIMITS.maxTokens) - used)
      },
      onProviderFailure: (failure) => { entry.providerFailure = failure },
      signal: closeController.signal,
      assertDispatch: (requestModel, resolvedEndpoint) => {
        this.assertTaskCurrent(projectId, entry)
        if (!entry.isCurrent() || requestModel.provider !== entry.target.provider ||
            (resolvedEndpoint && !sameConsentTarget(entry.target, normalizeConsentTarget(requestModel.provider, requestModel.baseUrl, entry.target.accountId)))) {
          entry.dispatchBlocked = true
          throw providerChanged()
        }
      },
      assertRequest: (url) => {
        if (!inConsentBase(consentBase, url)) { entry.dispatchBlocked = true; throw providerChanged() }
      }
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
      emit({ type: 'tool_detail', tool: { ...tool } })
    } else if (event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
      const id = event.toolCallId ?? [...entry.tools.values()].findLast((tool) => tool.name === event.toolName && tool.status === 'running')?.id
      const tool = id && entry.tools.get(id)
      if (event.type === 'tool_execution_end') emit({ type: 'tool', name: event.toolName, status: 'end', error: event.isError })
      if (!tool) return
      const output = event.type === 'tool_execution_end' ? event.result : event.partialResult
      tool.output = cleanAgentText(messageText(output?.content) || JSON.stringify(output?.details ?? {}), 32_000)
      if (event.type === 'tool_execution_end') { tool.status = event.isError ? 'failed' : 'completed'; tool.durationMs = Date.now() - tool.startedAt }
      emit({ type: 'tool_detail', tool: { ...tool } })
    } else if (event.type === 'message_end' && event.message.role === 'assistant') {
      this.recordUsage(projectId, entry, event.message)
    } else if (event.type === 'turn_end') {
      this.publishContext(projectId, entry)
    } else if (event.type === 'auto_retry_start') {
      emit({ type: 'retry', attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs, message: scrub(event.errorMessage) })
    } else if (event.type === 'compaction_start' || event.type === 'compaction_end') {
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
    if (entry.task && entry.taskUsage.inputTokens + entry.taskUsage.outputTokens + entry.taskUsage.cacheReadTokens + entry.taskUsage.cacheWriteTokens > entry.task.limits.maxTokens) {
      this.limit(projectId, entry, 'Đã đạt ngân sách token của tác vụ')
    }
  }
}
