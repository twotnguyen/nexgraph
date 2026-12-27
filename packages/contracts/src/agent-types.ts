import type { Citation, ExportScope } from './graph-types'
import type { DiagramKind, DiagramReviewResult, OfflineExportFormat, OfflineExportManifest } from './m3-analysis'
import type { AgentFormAnswer, AgentFormRequest, SubagentTaskTree, VoiceTranscribeResult } from './m5-extensions'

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

export type ApprovalDecision = { allow: true } | { allow: false; reason: string; feedback?: string }

export type RejectedApprovalInfo = {
  reason?: string
  feedback?: string
  requestId?: string
}

export type WorkspaceTrustLevel = 'restricted' | 'trusted'

export type WorkspaceTrustStatus = {
  trusted: boolean
  level: WorkspaceTrustLevel
  normalizedPath: string
  source: 'default_restricted' | 'explicit_workspace' | 'parent_workspace'
  matchedPath?: string
}

export type PolicyEffectView = 'blocked' | 'read_only' | 'ask' | 'allow'

export interface PolicyLayerStepView {
  layer: 'profile' | 'project_policy' | 'workspace_trust' | 'runtime'
  decision: PolicyEffectView | 'inherit'
  reason: string
}

export interface ToolPolicyEntryView {
  tool: string
  category: string
  effect: PolicyEffectView
  source: string
  publicReason: string
  chain: PolicyLayerStepView[]
}

export interface SourcePolicyEntryView {
  id: string
  kind: string
  name: string
  origin: string
  effect: PolicyEffectView
  loaded: boolean
  sharedDataScope: string
  publicReason: string
  chain: PolicyLayerStepView[]
}

export interface ToolPolicyMetadataView {
  mode: AgentMode
  execution?: AgentExecutionSettings
  workspaceTrust: {
    trusted: boolean
    level: WorkspaceTrustLevel
    normalizedPath: string
    source?: WorkspaceTrustStatus['source']
    note: string
  }
  subagentEnabled: boolean
  tools: ToolPolicyEntryView[]
  sources: SourcePolicyEntryView[]
  summary: {
    allow: number
    readOnly: number
    ask: number
    blocked: number
  }
  metadataOnly: true
}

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

export type PlaybookKind = 'architecture' | 'module' | 'feature' | 'impact' | 'verify' | 'commit'

export interface PlaybookInputSpec {
  key: string
  label: string
  kind: 'symbol' | 'file' | 'flow' | 'commit' | 'scope'
  required: boolean
  needsSymbolResolution?: boolean
}

export interface PlaybookStep {
  id: string
  order: number
  tool: string
  action: string
}

export interface PlaybookTemplate {
  id: PlaybookKind
  title: string
  summary: string
  readOnly: true
  mode: 'ask'
  inputs: readonly PlaybookInputSpec[]
  readingSteps: readonly PlaybookStep[]
  expectedTargets: readonly string[]
  template: string
}

export interface PlaybookSymbolCandidate {
  id: string
  label: string
  kind?: string | null
  file?: string | null
  line?: number | null
  qualifiedName?: string | null
}

export interface PromptSafetyInspection {
  safe: boolean
  hasExcessBlankLines: boolean
  hasHiddenChars: boolean
  sanitizedText: string
  reasons: string[]
}

export interface PlaybookPreviewResult {
  kind: PlaybookKind
  title: string
  readOnly: true
  mode: 'ask'
  autoSwitchToEdit: false
  modelCalls: 0
  offlineReady: true
  inputs: readonly PlaybookInputSpec[]
  readingSteps: readonly PlaybookStep[]
  expectedTargets: readonly string[]
  symbolQuery?: string
  resolvedSymbols: PlaybookSymbolCandidate[]
  unresolvedTokens: string[]
  promptText: string
  checklistMarkdown: string
  blocked: boolean
  warnings: string[]
  safety: PromptSafetyInspection
}

export type ClaimRole = 'supporting' | 'contradicting' | 'unknown'

export interface ClaimCitationEvidence {
  raw: string
  file: string
  start: number
  end: number
  anchorValid: boolean
  lineExists?: boolean
  symbolMatched?: boolean | null
  role: ClaimRole
  reason?: string | null
}

export interface VerifiedClaim {
  claimId: string
  text: string
  anchorValid: boolean
  lineExists?: boolean
  claimRole: ClaimRole
  claimSupported: boolean
  questionOpen: boolean
  citations: ClaimCitationEvidence[]
  reason?: string | null
}

export type AgentContextItem =
  | { kind: 'file'; file: string; start?: number; end?: number; text?: string; version?: string; dirty?: boolean }
  | { kind: 'node'; nodeId: string; label?: string }
  | { kind: 'flow'; flowId: number; label?: string }
  | { kind: 'architecture'; blockId: string; label?: string }
  | { kind: 'database'; tableId: string; label?: string }
  | { kind: 'advisor'; suggestionId: string; label?: string }
  | { kind: 'study_trail'; trailId?: string; label?: string }
  | { kind: 'investigation'; investigationId?: string; label?: string }
  | { kind: 'playbook_preview'; playbookKind?: PlaybookKind; label?: string; symbolQuery?: string; selectedSymbolId?: string }
  | { kind: 'tools_policy' }
  | { kind: 'approval_preview'; requestId?: string; feedback?: string; hunkIds?: string[]; taskId?: string }
  | { kind: 'diagram_validate'; source: string; title?: string }
  | { kind: 'runtime_capabilities'; label?: string }
  | { kind: 'session_usage'; sessionId?: string; label?: string }
  | { kind: 'context_compaction'; sessionId?: string; label?: string }
  | { kind: 'session_delivery'; sessionId?: string; label?: string }
  | {
      kind: 'branch_preview'
      sessionId?: string
      beforeMessageId?: string
      forkPolicy?: ForkPolicyMode
      label?: string
    }
  | {
      kind: 'diagram_plan'
      question?: string
      intent?: string
      diagramKind?: DiagramKind
      focusNodeIds?: string[]
      parentBlock?: string
      title?: string
    }
  | {
      kind: 'diagram_review'
      scope?: ExportScope
      density?: 'compact' | 'normal' | 'spacious'
      direction?: 'TD' | 'LR'
      fontSize?: number
      labelLimit?: number
      title?: string
    }
  | {
      kind: 'export_preview'
      scope?: ExportScope
      formats?: OfflineExportFormat[]
      density?: 'compact' | 'normal' | 'spacious'
      direction?: 'TD' | 'LR'
      fontSize?: number
      labelLimit?: number
      title?: string
    }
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

/** Tám lớp ngữ cảnh chuẩn cho phân rã ngân sách (G020 / J04). */
export type ContextLayerKey =
  | 'instructions'
  | 'history'
  | 'selection'
  | 'symbols'
  | 'neighbors'
  | 'docs'
  | 'changes'
  | 'tool_outputs'

export type ContextBudgetMeasurement = 'measured' | 'estimated'

export type ContextLayerSource = {
  id: string
  file?: string
  label: string
  tokens: number
  measurement: ContextBudgetMeasurement
  reason?: string
  excluded?: boolean
  deduped?: boolean
}

export type ContextLayerBreakdown = {
  layer: ContextLayerKey
  tokens: number
  measuredTokens: number
  estimatedTokens: number
  measurement: ContextBudgetMeasurement
  itemCount: number
  dedupedCount: number
  excludedCount: number
  truncatedCount: number
  hiddenInstructionRedacted?: boolean
  sources: ContextLayerSource[]
}

export type ContextBudgetBreakdown = {
  budget: number | null
  totalTokens: number
  measuredTokens: number
  estimatedTokens: number
  dedupedTokens: number
  dedupedCount?: number
  truncated: boolean
  excludedFiles: string[]
  layers: ContextLayerBreakdown[]
  coChanges?: { file: string; score: number }[]
  hiddenInstructionsRedacted?: boolean
  simulation?: boolean
}

/** Ngữ cảnh phiên đang dùng: token đang nằm trong ngữ cảnh / cỡ cửa sổ của model. Backend chưa báo số tin cậy thì không có giá trị (không đoán). */
export type AgentContextUsage = {
  tokens: number
  window: number
  measuredTokens?: number
  estimatedTokens?: number
  breakdown?: ContextBudgetBreakdown
}

/** Metadata đầu ra dài đã lọc & che secret gắn handle ngẫu nhiên theo phiên (G020 / J05). */
export type SessionArtifactMeta = {
  artifactId: string
  projectId: string
  sessionId: string
  toolName: string
  totalBytes: number
  headBytes: number
  middleSliceBytes: number
  tailBytes: number
  hiddenBytes: number
  nextOffset: number | null
  hasErrorSlice: boolean
  createdAt: number
  expiresAt: number
  redacted: boolean
}

export type SessionArtifactReadResult = {
  artifactId: string
  projectId: string
  sessionId: string
  offset: number
  length: number
  totalBytes: number
  text: string
  hasMore: boolean
  nextOffset: number | null
  expiresAt: number
}

/** Trạng thái và cấu trúc dòng thời gian hoạt động tất định (G020 / J06). */
export type AgentActivityStatus = 'running' | 'completed' | 'failed' | 'interrupted' | 'waiting_approval' | 'denied'
export type AgentActivityEventKind =
  | 'turn_start'
  | 'tool_start'
  | 'tool_end'
  | 'approval'
  | 'approval_closed'
  | 'text'
  | 'thinking'
  | 'reasoning'
  | 'compaction'
  | 'retry'
  | 'turn_end'
  | 'stream_lost'
  | 'error'

export type AgentActivityEventInput = {
  eventId?: string
  seq?: number
  sessionId: string
  turnId: string
  callId?: string
  kind: AgentActivityEventKind
  timestamp?: number
  toolName?: string
  input?: string
  output?: string
  isError?: boolean
  status?: AgentActivityStatus
  text?: string
  artifactId?: string
  approvalId?: string
  approvalPath?: string
  private?: boolean
}

export type AgentActivityCall = {
  callId: string
  sessionId: string
  turnId: string
  toolName: string
  status: AgentActivityStatus
  startedAt: number
  finishedAt?: number
  durationMs?: number
  input?: string
  output?: string
  artifactId?: string
  groupedAtTurnLevel?: boolean
}

export type AgentActivityApproval = {
  id: string
  path?: string
  status: 'pending' | 'approved' | 'denied' | 'interrupted'
}

export type AgentActivityTurn = {
  turnId: string
  sessionId: string
  status: 'running' | 'completed' | 'failed' | 'interrupted'
  startedAt: number
  finishedAt?: number
  publicSummary?: string
  calls: AgentActivityCall[]
  approvals: AgentActivityApproval[]
  errors: string[]
  groupedWithoutCallId?: boolean
}

export type AgentActivityStats = {
  toolCalls: number
  complete: number
  interrupted: number
  failed: number
  running: number
}

export type AgentActivityTimeline = {
  sessionId: string | null
  turns: AgentActivityTurn[]
  stats: AgentActivityStats
  seenEventKeys: string[]
}

export function createEmptyActivityTimeline(sessionId: string | null = null): AgentActivityTimeline {
  return {
    sessionId,
    turns: [],
    stats: { toolCalls: 0, complete: 0, interrupted: 0, failed: 0, running: 0 },
    seenEventKeys: []
  }
}

function computeActivityStats(turns: readonly AgentActivityTurn[]): AgentActivityStats {
  let toolCalls = 0
  let complete = 0
  let interrupted = 0
  let failed = 0
  let running = 0
  for (const turn of turns) {
    for (const call of turn.calls) {
      toolCalls++
      if (call.status === 'completed') complete++
      else if (call.status === 'interrupted') interrupted++
      else if (call.status === 'failed' || call.status === 'denied') failed++
      else running++
    }
  }
  return { toolCalls, complete, interrupted, failed, running }
}

function activityDedupeKey(event: AgentActivityEventInput): string | null {
  if (event.eventId) return `id:${event.sessionId}:${event.turnId}:${event.kind}:${event.eventId}`
  if (event.seq !== undefined) return `seq:${event.sessionId}:${event.turnId}:${event.kind}:${event.seq}`
  if (
    event.callId &&
    (event.kind === 'tool_start' || event.kind === 'tool_end' || event.kind === 'approval' || event.kind === 'approval_closed')
  ) {
    return `call:${event.sessionId}:${event.turnId}:${event.kind}:${event.callId}`
  }
  if (event.kind === 'turn_start' || event.kind === 'turn_end' || event.kind === 'stream_lost') {
    return `turn:${event.sessionId}:${event.turnId}:${event.kind}`
  }
  return null
}

/**
 * Reducer tất định cho dòng thời gian hoạt động theo `(sessionId, turnId, callId)`.
 * - Khử trùng lặp bản phát lại theo eventId / seq / callId.
 * - Lọc bỏ hoàn toàn private reasoning (`thinking`, `reasoning`, `private: true`).
 * - Lượt/tool thiếu sự kiện kết thúc luôn chuyển sang `interrupted` (tuyệt đối không `completed`).
 */
export function reduceAgentActivity(
  state: AgentActivityTimeline,
  event: AgentActivityEventInput
): AgentActivityTimeline {
  if (!event || typeof event.sessionId !== 'string' || !event.sessionId || typeof event.turnId !== 'string' || !event.turnId) {
    return state
  }
  // Lọc bỏ suy luận riêng tư: không lưu, không hiển thị trong dòng thời gian công khai.
  if (event.kind === 'thinking' || event.kind === 'reasoning' || event.private === true) {
    return state
  }
  if (state.sessionId !== null && state.sessionId !== event.sessionId) {
    return state
  }
  const dedupeKey = activityDedupeKey(event)
  if (dedupeKey !== null && state.seenEventKeys.includes(dedupeKey)) {
    return state
  }

  const ts = typeof event.timestamp === 'number' && Number.isFinite(event.timestamp) ? event.timestamp : 0
  const seenEventKeys = dedupeKey !== null ? [...state.seenEventKeys, dedupeKey].slice(-2000) : state.seenEventKeys
  const turns = state.turns.map((t) => ({
    ...t,
    calls: t.calls.map((c) => ({ ...c })),
    approvals: t.approvals.map((a) => ({ ...a })),
    errors: [...t.errors]
  }))

  let turn = turns.find((t) => t.turnId === event.turnId)
  if (!turn) {
    turn = {
      turnId: event.turnId,
      sessionId: event.sessionId,
      status: 'running',
      startedAt: ts,
      calls: [],
      approvals: [],
      errors: []
    }
    turns.push(turn)
  }

  if (event.kind === 'tool_start') {
    const trimmedCallId = typeof event.callId === 'string' ? event.callId.trim() : ''
    const hasCallId = trimmedCallId.length > 0
    const callId = hasCallId
      ? trimmedCallId
      : `turn:${event.turnId}:${event.toolName || 'tool'}:${turn.calls.length + 1}`
    if (!hasCallId) turn.groupedWithoutCallId = true
    if (!turn.calls.some((c) => c.callId === callId)) {
      turn.calls.push({
        callId,
        sessionId: event.sessionId,
        turnId: event.turnId,
        toolName: event.toolName || 'tool',
        status: 'running',
        startedAt: ts,
        ...(event.input !== undefined ? { input: event.input } : {}),
        ...(event.artifactId ? { artifactId: event.artifactId } : {}),
        ...(!hasCallId ? { groupedAtTurnLevel: true } : {})
      })
    }
  } else if (event.kind === 'tool_end') {
    const trimmedCallId = typeof event.callId === 'string' ? event.callId.trim() : ''
    const hasCallId = trimmedCallId.length > 0
    const targetCall = hasCallId
      ? turn.calls.find((c) => c.callId === trimmedCallId)
      : [...turn.calls].reverse().find((c) => c.status === 'running' && (!event.toolName || c.toolName === event.toolName))
        ?? [...turn.calls].reverse().find((c) => c.status === 'running')
    if (targetCall) {
      // Nếu lượt đã bị đánh dấu interrupted (mất luồng), sự kiện kết thúc đến muộn KHÔNG được biến thành completed.
      if (turn.status !== 'interrupted') {
        targetCall.status = event.isError ? 'failed' : 'completed'
        targetCall.finishedAt = ts
        targetCall.durationMs = Math.max(0, ts - targetCall.startedAt)
      }
      if (event.output !== undefined) targetCall.output = event.output
      if (event.artifactId) targetCall.artifactId = event.artifactId
    }
  } else if (event.kind === 'approval' && event.approvalId) {
    if (!turn.approvals.some((a) => a.id === event.approvalId)) {
      turn.approvals.push({ id: event.approvalId, ...(event.approvalPath ? { path: event.approvalPath } : {}), status: 'pending' })
    }
  } else if (event.kind === 'approval_closed' && event.approvalId) {
    const ap = turn.approvals.find((a) => a.id === event.approvalId)
    if (ap && ap.status === 'pending') {
      ap.status = event.status === 'denied' ? 'denied' : event.status === 'interrupted' ? 'interrupted' : 'approved'
    }
  } else if (event.kind === 'text' && typeof event.text === 'string' && event.text.trim()) {
    turn.publicSummary = turn.publicSummary ? `${turn.publicSummary}${event.text}` : event.text
  } else if (event.kind === 'error') {
    if (typeof event.text === 'string' && event.text.trim()) turn.errors.push(event.text.trim())
    for (const call of turn.calls) {
      if (call.status === 'running' || call.status === 'waiting_approval') {
        call.status = 'interrupted'
        call.finishedAt = ts
      }
    }
    for (const ap of turn.approvals) {
      if (ap.status === 'pending') ap.status = 'interrupted'
    }
    turn.status = 'failed'
    turn.finishedAt = ts
  } else if (event.kind === 'stream_lost') {
    for (const call of turn.calls) {
      if (call.status === 'running' || call.status === 'waiting_approval') {
        call.status = 'interrupted'
        call.finishedAt = ts
      }
    }
    for (const ap of turn.approvals) {
      if (ap.status === 'pending') ap.status = 'interrupted'
    }
    if (turn.status === 'running') {
      turn.status = 'interrupted'
      turn.finishedAt = ts
    }
  } else if (event.kind === 'turn_end') {
    let hadInterrupted = false
    for (const call of turn.calls) {
      if (call.status === 'running' || call.status === 'waiting_approval') {
        call.status = 'interrupted'
        call.finishedAt = ts
        hadInterrupted = true
      }
    }
    for (const ap of turn.approvals) {
      if (ap.status === 'pending') ap.status = 'interrupted'
    }
    if (turn.status === 'running') {
      turn.status = hadInterrupted ? 'interrupted' : (event.isError || turn.errors.length > 0 ? 'failed' : 'completed')
      turn.finishedAt = ts
    }
    if (typeof event.text === 'string' && event.text.trim()) {
      turn.publicSummary = event.text.trim()
    }
  }

  return {
    sessionId: event.sessionId,
    turns,
    stats: computeActivityStats(turns),
    seenEventKeys
  }
}

/** Kết thúc các lượt/công cụ còn đang chạy khi mất luồng hoặc đóng phiên: luôn đánh dấu `interrupted`. */
export function finalizeInterruptedActivity(
  state: AgentActivityTimeline,
  timestamp = Date.now()
): AgentActivityTimeline {
  let changed = false
  const turns = state.turns.map((turn) => {
    const calls = turn.calls.map((call) => {
      if (call.status === 'running' || call.status === 'waiting_approval') {
        changed = true
        return { ...call, status: 'interrupted' as const, finishedAt: timestamp }
      }
      return call
    })
    const approvals = turn.approvals.map((ap) => {
      if (ap.status === 'pending') {
        changed = true
        return { ...ap, status: 'interrupted' as const }
      }
      return ap
    })
    const status = turn.status === 'running' ? ('interrupted' as const) : turn.status
    if (status !== turn.status) changed = true
    return {
      ...turn,
      status,
      ...(status === 'interrupted' && turn.finishedAt === undefined ? { finishedAt: timestamp } : {}),
      calls,
      approvals
    }
  })
  if (!changed) return state
  return {
    ...state,
    turns,
    stats: computeActivityStats(turns)
  }
}

export function buildActivityTimeline(
  sessionId: string | null,
  events: readonly AgentActivityEventInput[],
  opts: { finalizeUnclosed?: boolean; now?: number } = {}
): AgentActivityTimeline {
  let timeline = createEmptyActivityTimeline(sessionId)
  for (const event of events) {
    timeline = reduceAgentActivity(timeline, event)
  }
  if (opts.finalizeUnclosed) {
    timeline = finalizeInterruptedActivity(timeline, opts.now ?? 0)
  }
  return timeline
}

/** Vị trí đặt khung chat và loại preview đa định dạng (G020 / J10). */
export type ChatPlacement = 'dock' | 'center'
export type ContextPreviewKind = 'code' | 'image' | 'table' | 'diff' | 'document'
export type ContextPreviewMediaItem = {
  handleId: string
  kind: ContextPreviewKind
  file: string
  title?: string
  line?: number
  lineEnd?: number
  before?: string
  after?: string
  text?: string
}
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
  id: string; role: 'user' | 'assistant'; text: string; timestamp: number; citations: Citation[]; tools: AgentToolRun[]; claims?: VerifiedClaim[]
}
export type AgentSessionSnapshot = {
  runtime?: 'nex'
  session: AgentSessionInfo | null; messages: AgentTranscriptMessage[]; task: AgentTask | null
  /** Tác vụ gần nhất còn checkpoint chưa hoàn tác trong cùng phiên (giữ khả năng Xem thay đổi / Hoàn tác qua các lượt hỏi tiếp theo). */
  checkpointTask?: AgentTask | null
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
  | { type: 'done'; text: string; citations: Citation[]; claims?: VerifiedClaim[] }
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

// =================================================================================================
// G033 & G034 · Năng lực Runtime, Chi phí Idempotent, Compaction, Fork/Branch & Delivery Queue
// =================================================================================================

export type RuntimeCapabilitySupport = 'supported' | 'unsupported' | 'unmeasured' | 'mocked'

export interface RuntimeCapabilityRow {
  feature: 'usage' | 'pricing' | 'cache' | 'compaction' | 'reconnect' | 'steer' | 'fork_replay' | string
  status: RuntimeCapabilitySupport
  source?: 'manifest' | 'observed' | 'provider_config' | 'simulated'
  detail?: string | null
}

export interface RuntimeCapabilitiesReport {
  runtime: 'nex'
  runtime_version: string
  db_backup_path?: string | null
  thread_model_isolation?: boolean
  provider?: string | null
  model?: string | null
  capabilities: RuntimeCapabilityRow[]
  tool_access: {
    read_only: boolean
    allowed_tools: string[]
    network_allowed: boolean
  }
  checked_at: number
  changes_since_last?: string[]
}

export interface AgentTurnUsageRecord {
  turnId: string
  eventId?: string
  model?: string
  provider?: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** `null` khi provider không báo bảng giá (tuyệt đối không tự suy thành 0). */
  costUsd: number | null
  isDelta?: boolean
  estimated?: boolean
  timestamp?: number
}

export interface AgentSessionUsageDetails {
  sessionId: string
  total: AgentUsage
  turns: AgentTurnUsageRecord[]
  seenEventIds: string[]
  loopWarnings?: Array<{
    toolName: string
    normalizedInput: string
    count: number
    noProgress: boolean
  }>
  mostExpensiveTurnId?: string | null
  reductionSuggestions?: string[]
}

export interface CompactionThresholds {
  reserveTokens: number
  backgroundTokens: number
  modelOverrides?: Record<string, { reserveTokens?: number; backgroundTokens?: number }>
}

export interface CompactionPreviewResult {
  sessionId: string
  status: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled'
  goalSummary: string
  remainingTasks: string[]
  retainedMessageCount: number
  droppedMessageCount: number
  sharedAnchors: string[]
  revokedSourcesExcluded: string[]
  recheckAnchors: string[]
  copyBasedSafe: true
  error?: string | null
}

export type ForkPolicyMode = 'initial' | 'asOf'

export interface ForkSessionRequest {
  sessionId: string
  beforeMessageId?: string
  forkPolicy?: ForkPolicyMode
  title?: string
}

export interface BranchPreviewResult {
  sessionId: string
  beforeMessageId: string | null
  forkPolicy: ForkPolicyMode
  lastKeptMessageId: string | null
  lastKeptPreview: string | null
  firstDroppedMessageId: string | null
  firstDroppedPreview: string | null
  keptCount: number
  droppedCount: number
  missingHistoryReplay: boolean
  workspaceFilesUntouched: true
}

export interface SessionRewindResult {
  sessionId: string
  targetMessageId: string
  /** Tách cứng khỏi tệp workspace: rewind hội thoại không bao giờ tự sửa/hoàn tác tệp trên đĩa. */
  workspaceFilesModified: false
  note?: string | null
}

export type DeliveryQueueKind = 'send_now' | 'steer' | 'queue_next' | 'side_question'
export type DeliveryQueueStatus =
  | 'composing'
  | 'queued'
  | 'sending'
  | 'acknowledged'
  | 'cancelled'
  | 'unknown_ack'

export interface DeliveryQueueItem {
  id: string
  sessionId: string
  turnId?: string | null
  kind: DeliveryQueueKind
  status: DeliveryQueueStatus
  text: string
  createdAt: number
  updatedAt: number
  steerSupported?: boolean
  /** Khi mất ACK, tuyệt đối không retry mù quáng gửi trùng lặp. */
  autoRetryAllowed: false
}

export interface SessionDeliveryState {
  sessionId: string
  steerSupported: boolean
  items: DeliveryQueueItem[]
}

/** Sự kiện `@diagram.review` và `@export.preview` dùng cho context/preview Main ↔ Renderer (G032). */
export type AgentContextItemM3Extension =
  | { kind: 'diagram_review'; diagramId?: string; review?: DiagramReviewResult; label?: string; title?: string }
  | { kind: 'export_preview'; manifest?: OfflineExportManifest; format?: string; label?: string; title?: string }

export interface DiagramReviewMentionPayload {
  mention: '@diagram.review'
  readOnly: true
  review: DiagramReviewResult
}

export interface ExportPreviewMentionPayload {
  mention: '@export.preview'
  readOnly: true
  manifest: OfflineExportManifest
}

// =================================================================================================
// G039 (K06) · Xem trước & phục hồi theo từng hunk giữ nguyên sửa xen kẽ của người dùng và EOL
// =================================================================================================

export type HunkRollbackConflictReason =
  | 'interleaved_user_edit'
  | 'dependent_hunk_unselected'
  | 'outside_project'
  | 'protected_path'
  | 'symlink_blocked'
  | 'missing_checkpoint'
  | 'write_error'
  | string

export interface HunkRollbackConflict {
  hunk_id: string
  checkpoint_id?: string
  path: string
  reason: HunkRollbackConflictReason
  detail: string
  user_file_preserved: true
  expected_after_sha256?: string | null
  actual_sha256?: string | null
  manual_diff?: string | null
}

export interface HunkRollbackPreviewItem {
  hunk_id: string
  checkpoint_id: string
  path: string
  old_start: number
  old_lines: number
  new_start: number
  new_lines: number
  before_sha256: string
  after_sha256: string
  current_sha256?: string | null
  eol: 'CRLF' | 'LF' | 'MIXED' | string
  has_bom?: boolean
  group_id?: string | null
  dependent_hunk_ids?: string[]
  can_restore: boolean
  conflict_reason?: string | null
  preview_diff?: string
}

export interface HunkRollbackPreview {
  sessionId: string
  taskId?: string
  selectedHunkIds?: string[]
  hunks: HunkRollbackPreviewItem[]
  requiredGroups: Array<{
    group_id: string
    hunk_ids: string[]
    reason: string
  }>
  conflicts: HunkRollbackConflict[]
  can_apply: boolean
  preserved_preview: true
  post_write_checks?: {
    syntax_ok: boolean
    placeholders_found: string[]
    dangling_refs: number
    targeted_tests: string[]
  }
}

export interface HunkRollbackResult {
  sessionId?: string
  taskId?: string
  applied_hunks: string[]
  conflicted_hunks: HunkRollbackConflict[]
  files_not_restored: Array<{ path: string; reason: string }>
  preserved_preview: HunkRollbackPreview | boolean
  eol_preserved: boolean
  restored_files?: string[]
  untouched_files_verified?: string[]
  atomic_aborted?: boolean
}

// =================================================================================================
// G049 / G050 / G051 · Kiểu ngữ cảnh Mốc 5 (`@session.form`, `@tasks.status`, `@composer.draft`)
// =================================================================================================

export type AgentContextItemM5Extension =
  | { kind: 'session_form'; requestId?: string; sessionId?: string; label?: string }
  | { kind: 'tasks_status'; sessionId?: string; taskId?: string; label?: string }
  | { kind: 'composer_draft'; captureId?: string; transcript?: string; label?: string }

export interface SessionFormMentionPayload {
  mention: '@session.form'
  readOnly: true
  approval_granting: false
  request?: AgentFormRequest | null
  answer?: AgentFormAnswer | null
}

export interface TasksStatusMentionPayload {
  mention: '@tasks.status'
  readOnly: true
  tree: SubagentTaskTree
}

export interface ComposerDraftMentionPayload {
  mention: '@composer.draft'
  readOnly: true
  local_only: true
  auto_sent: false
  result: VoiceTranscribeResult
}
