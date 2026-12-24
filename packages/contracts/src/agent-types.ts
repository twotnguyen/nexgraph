import type { Citation } from './graph-types'

export type AgentMode = 'ask' | 'plan' | 'edit'
export type AgentExecutionPolicy = 'review' | 'auto'
export type AgentExecutionSettings = { policy: AgentExecutionPolicy; allowCommands: boolean }

export type FileApprovalRequest = {
  id: string
  tool: 'edit' | 'write'
  path: string
  before: string
  after: string
}

export type CommandApprovalRequest = {
  id: string
  tool: 'command'
  executable: string
  args: string[]
  cwd: string
  timeoutMs: number
}
/** Nex mở một trang (`webfetch`, `target` là URL) hoặc tìm trên web (`websearch`, `target` là câu tìm). */
export type WebApprovalRequest = {
  id: string
  tool: 'webfetch' | 'websearch'
  target: string
}
export type ApprovalRequest = FileApprovalRequest | CommandApprovalRequest | WebApprovalRequest

export type ApprovalDecision = { allow: true } | { allow: false; reason: string }

/** Nhà cung cấp AI trong màn Tài khoản; renderer không bao giờ nhận key, chỉ `hasKey`. */
export type ProviderInfo = {
  id: string; label: string; hasKey: boolean; oauth: boolean; loggedIn: boolean; custom: boolean
  oauthStorageIssue?: string
  authMethods?: ('api_key' | 'oauth' | 'none')[]
  kind?: 'api' | 'subscription' | 'local'
  description?: string
}

/** Một nhà cung cấp trong khối "Tài khoản AI cho Nex" (integration của sidecar). */
export type NexAccountMethod = {
  id: string
  type: 'oauth' | 'command' | 'key' | 'external'
  label: string
  form?: { key: string; title: string; required: boolean; hidden?: boolean; options?: { value: string; label: string }[]; when?: { key: string; op: string; value: string }[] }[]
}
export type NexAccountConnection = {
  id: string
  label: string
  method: 'key' | 'oauth' | 'external'
  problem?: { message: string; url?: string }
}
export type NexAccountProvider = {
  id: string
  name: string
  connected: boolean
  connections: NexAccountConnection[]
  methods: NexAccountMethod[]
  models: { id: string; label: string }[]
}
export type NexAccountsView = {
  /** Có runtime Nex trên máy và sidecar trả lời được. */
  available: boolean
  /** Lý do khi chưa dùng được (thiếu binary, sidecar lỗi) — câu đã dịch ở renderer bằng mã. */
  reason?: 'no_runtime' | 'sidecar_error'
  providers: NexAccountProvider[]
  selected: { provider: string; id: string } | null
}
/** Kết quả bắt đầu một luồng đăng nhập qua sidecar. */
export type NexAuthStartView = {
  kind: 'oauth' | 'command' | 'external' | 'key'
  integrationId: string
  attemptId?: string
  url?: string
  instructions?: string
  userCode?: string
  mode?: 'auto' | 'code'
  /** true khi luồng OAuth hỗ trợ dán mã/URL hoàn tất thủ công (ví dụ chatgpt-token-sharing). */
  paste?: boolean
  /** URL đã được kiểm và mở bằng trình duyệt hệ thống. */
  opened?: boolean
  /** URL không mở vì không qua kiểm https + host cho phép. */
  blockedReason?: 'invalid_url' | 'host_not_allowed'
}
export type NexAuthStatusView = { status: 'pending' | 'complete' | 'failed' | 'expired'; message?: string }

/** Điểm đến của phiên Nex: `baseUrl` là URL nhà cung cấp, `nex-account:<id>` cho tài khoản đăng nhập sidecar, hoặc `nex-free:<provider>` cho tầng miễn phí. */
export type NexConsentTarget = { runtime?: 'nex'; provider: string; baseUrl: string; accountId?: string; freeTier?: boolean }
export type AiConsentTarget = NexConsentTarget

export function normalizeConsentTarget(provider: string, baseUrl: string, accountId?: string): NexConsentTarget | null {
  try {
    const url = new URL(baseUrl)
    if (!provider || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null
    url.hash = ''
    return { runtime: 'nex', provider, baseUrl: url.href, ...(accountId ? { accountId } : {}) }
  } catch {
    return null
  }
}

export function sameConsentTarget(left: AiConsentTarget | null | undefined, right: AiConsentTarget | null | undefined): boolean {
  if (!left || !right || left.runtime !== right.runtime || left.provider !== right.provider || left.accountId !== right.accountId) return false
  if (Boolean(left.freeTier) !== Boolean(right.freeTier)) return false
  return left.baseUrl === right.baseUrl
}

export function consentTargetForSettings(settings: { runtime?: 'nex'; provider?: string; baseUrl?: string; model?: string; accountId?: string; freeTier?: boolean; nexDestination?: boolean }): AiConsentTarget | null {
  if (!settings.model) return null
  if (!settings.provider || !settings.baseUrl) return null
  return {
    runtime: 'nex',
    provider: settings.provider,
    baseUrl: settings.baseUrl,
    ...(settings.accountId ? { accountId: settings.accountId } : {}),
    ...(settings.freeTier ? { freeTier: true } : {})
  }
}

export type CustomProvider = {
  id: string; label: string; baseUrl: string; model: string
  kind?: 'compatible' | 'ollama'
  contextWindow?: number
  maxTokens?: number
  supportsTools?: boolean
  cost?: { input: number; output: number }
}

export type ModelInfo = {
  runtime?: 'nex'
  provider: string; id: string; label: string
  contextWindow?: number
  maxTokens?: number
  supportsTools?: boolean
  supportsImages?: boolean
  cost?: { input: number | null; output: number | null }
  pricing?: 'known' | 'unknown' | 'free' | 'subscription' | 'local'
}
export type LocalModelInfo = { id: string; label: string; contextWindow?: number; supportsTools?: boolean; sizeBytes?: number }

export type AgentContextItem =
  | { kind: 'file'; file: string; start?: number; end?: number; text?: string; version?: string; dirty?: boolean }
  | { kind: 'node'; nodeId: string; label?: string }
  | { kind: 'flow'; flowId: number; label?: string }
  | { kind: 'architecture'; blockId: string; label?: string }
  | { kind: 'database'; tableId: string; label?: string }
  | { kind: 'advisor'; suggestionId: string; label?: string }
  | {
      kind: 'view'
      viewId: string
      title: string
      summary: string
      filters?: Record<string, string | number | boolean | string[]>
      entityIds?: string[]
      summaryConfirmed?: boolean
    }

export interface AgentContextPreviewSummary {
  totalSelected: number
  includedCount: number
  droppedExcludedCount: number
  requiresSummaryConfirmation: boolean
  summaryMode: boolean
  maxEntityIds: number
}

export interface AgentContextPreviewAllowedItem {
  kind: AgentContextItem['kind']
  reference: string
  label: string
  entityIds?: string[]
  droppedExcludedIds?: string[]
  summaryMode?: boolean
  summaryConfirmed?: boolean
  totalSelected?: number
  includedCount?: number
  droppedExcludedCount?: number
}

export interface AgentContextPreviewExcludedItem {
  reference: string
  reason: string
  count?: number
}

export interface AgentContextPreviewResult {
  items: AgentContextItem[]
  allowed: AgentContextPreviewAllowedItem[]
  excluded: AgentContextPreviewExcludedItem[]
  truncated: boolean
  characters: number
  requiresSummaryConfirmation: boolean
  summaryGate?: AgentContextPreviewSummary | null
}

export type AgentPromptOptions = { context?: AgentContextItem[]; images?: { mimeType: string; data: string }[] }
export type AgentEditorState = { file: string; dirty: boolean; version?: string }
export type AgentUsage = {
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number | null
}
/** Ngữ cảnh phiên đang dùng: token đang nằm trong ngữ cảnh / cỡ cửa sổ của model. Backend chưa báo số tin cậy thì không có giá trị (không đoán). */
export type AgentContextUsage = { tokens: number; window: number }
export type AgentToolRun = {
  id: string; name: string; input: string; output: string
  status: 'running' | 'completed' | 'failed'
  startedAt: number; durationMs?: number
}
export type AgentTask = {
  runtime?: 'nex'
  id: string; sessionId: string
  status: 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled'
  startedAt: number; finishedAt?: number; turns: number; error?: string; checkpointIds?: string[]
}
export type AgentSessionInfo = {
  id: string; title: string; createdAt: number; updatedAt: number
  provider: string; baseUrl: string; model: string; messageCount: number
}
export type AgentTranscriptMessage = {
  id: string; role: 'user' | 'assistant'; text: string; timestamp: number; citations: Citation[]; tools: AgentToolRun[]
}
export type AgentSessionSnapshot = {
  runtime?: 'nex'
  session: AgentSessionInfo | null; messages: AgentTranscriptMessage[]; task: AgentTask | null
  mode: AgentMode; policy: AgentExecutionPolicy; execution: AgentExecutionSettings; usage: AgentUsage
  context?: AgentContextUsage
}
export type AgentCommandSuggestion = { id: string; label: string; executable: string; args: string[]; cwd: string; timeoutMs: number }
export type ProjectCommands = { commands: AgentCommandSuggestion[]; packageManager?: string; warnings: string[] }
export type AgentCheckpointInfo = { id: string; path: string; before: string; after: string; createdAt: number; restored?: boolean }
export type AgentRollbackResult = { restored: string[]; conflicts: { path: string; reason: string }[] }

/** Sự kiện đăng nhập OAuth, main gửi qua `auth:login-event`. */
export type AuthEventView =
  | { type: 'info'; message: string; links?: readonly { url: string; label?: string }[] }
  | { type: 'auth_url'; url: string; instructions?: string }
  | { type: 'device_code'; userCode: string; verificationUri: string; intervalSeconds?: number; expiresInSeconds?: number }
  | { type: 'progress'; message: string }

/** Câu hỏi đăng nhập OAuth cần người dùng trả lời; renderer trả lời qua `auth:prompt-reply` (giá trị `null` = huỷ). */
export type AuthPromptView = {
  id: string
  kind: 'text' | 'secret' | 'select' | 'manual_code'
  message: string
  placeholder?: string
  options?: readonly { id: string; label: string; description?: string }[]
}

/** Sự kiện của một lượt agent, main gửi xuống renderer qua kênh `agent:event` kèm projectId. */
export type AgentEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool'; name: string; status: 'start' | 'end'; error?: boolean }
  | { type: 'approval'; request: ApprovalRequest }
  | { type: 'approval_closed'; id: string }
  | { type: 'write_conflict'; message: string }
  | { type: 'done'; text: string; citations: Citation[] }
  | { type: 'error'; code: string; message: string; /** Thông điệp ngắn của provider (đã che khoá), hiện sau câu theo mã. */ detail?: string }
  | { type: 'task'; task: AgentTask }
  | { type: 'tool_detail'; tool: AgentToolRun }
  | { type: 'usage'; usage: AgentUsage }
  | { type: 'context'; context: AgentContextUsage | null }
  | { type: 'thinking'; delta: string }
  | { type: 'retry'; attempt: number; maxAttempts: number; delayMs: number; message: string }
  | { type: 'compaction'; active: boolean }
  | { type: 'session'; sessionId: string }
  | { type: 'command_output'; id: string; stream: 'stdout' | 'stderr'; delta: string }
