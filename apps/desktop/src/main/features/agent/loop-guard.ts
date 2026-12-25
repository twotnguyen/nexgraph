import { createHash } from 'node:crypto'

export type ToolLoopWarning = {
  toolName: string
  normalizedInput: string
  count: number
  noProgress: boolean
}

export type McpCancelledNotification = {
  jsonrpc: '2.0'
  method: 'notifications/cancelled'
  params: {
    requestId: string
    reason: string
  }
}

export type CrashLoopCheck = {
  allowed: boolean
  tripped: boolean
  attemptsInWindow: number
  maxRestarts: number
  retryAfterMs: number
  reason?: string
}

const SECRET_RE = /\b(sk-|gsk_|AIza|xoxb-|ghp_)[A-Za-z0-9_-]{6,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\bBearer\s+\S+/gi

function scrubString(value: string): string {
  return value.replace(SECRET_RE, '***')
}

function canonicalize(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[depth_limit]'
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return scrubString(value.trim())
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((item) => canonicalize(item, depth + 1))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key], depth + 1)
    }
    return out
  }
  return String(value)
}

/** Chuẩn hoá đầu vào công cụ theo thứ tự khoá tất định và che bí mật để phát hiện lặp thao tác (`K11`). */
export function normalizeToolInput(input: unknown): string {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) return '{}'
    try {
      return JSON.stringify(canonicalize(JSON.parse(trimmed)))
    } catch {
      return scrubString(trimmed)
    }
  }
  return JSON.stringify(canonicalize(input ?? {}))
}

function outputFingerprint(output: unknown, isError: boolean): string {
  const raw = typeof output === 'string' ? output : JSON.stringify(canonicalize(output ?? ''))
  return createHash('sha256').update(`${isError ? 'err' : 'ok'}:${raw}`).digest('hex')
}

type LoopEntry = {
  toolName: string
  normalizedInput: string
  count: number
  lastOutputHash: string | null
  noProgressStreak: number
  noProgress: boolean
}

/**
 * Theo dõi lặp cùng thao tác + đầu vào đã chuẩn hoá trong phiên (`K11` Bước 04).
 * Phân biệt gọi lặp có tiến độ (đầu ra/trạng thái thay đổi) với lặp không tiến triển (`noProgress: true`).
 */
export class ToolLoopMonitor {
  private readonly sessions = new Map<string, Map<string, LoopEntry>>()

  recordCall(input: {
    sessionId: string
    toolName: string
    args?: unknown
    output?: unknown
    isError?: boolean
    stateChanged?: boolean
  }): LoopEntry {
    const sessionMap = this.sessions.get(input.sessionId) ?? new Map<string, LoopEntry>()
    if (!this.sessions.has(input.sessionId)) this.sessions.set(input.sessionId, sessionMap)
    const normalizedInput = normalizeToolInput(input.args)
    const key = `${input.toolName}::${normalizedInput}`
    const isError = input.isError === true
    const outHash = input.output !== undefined || isError ? outputFingerprint(input.output, isError) : null
    const existing = sessionMap.get(key)
    if (!existing) {
      const entry: LoopEntry = {
        toolName: input.toolName,
        normalizedInput,
        count: 1,
        lastOutputHash: outHash,
        noProgressStreak: isError ? 1 : 0,
        noProgress: false
      }
      sessionMap.set(key, entry)
      return { ...entry }
    }
    existing.count += 1
    const sameOutput = outHash !== null && existing.lastOutputHash !== null && outHash === existing.lastOutputHash
    const madeProgress = input.stateChanged === true || (outHash !== null && !sameOutput && !isError)
    if (madeProgress) {
      existing.noProgressStreak = 0
      existing.noProgress = false
    } else {
      existing.noProgressStreak += 1
      if (existing.noProgressStreak >= 1 && existing.count >= 2) {
        existing.noProgress = true
      }
    }
    if (outHash !== null) existing.lastOutputHash = outHash
    return { ...existing }
  }

  getWarnings(sessionId: string, minCount = 2): ToolLoopWarning[] {
    const sessionMap = this.sessions.get(sessionId)
    if (!sessionMap) return []
    const warnings: ToolLoopWarning[] = []
    for (const entry of sessionMap.values()) {
      if (entry.count >= minCount) {
        warnings.push({
          toolName: entry.toolName,
          normalizedInput: entry.normalizedInput,
          count: entry.count,
          noProgress: entry.noProgress
        })
      }
    }
    return warnings.sort((a, b) => b.count - a.count)
  }

  shouldHalt(sessionId: string, threshold = 3): { halt: boolean; warning: ToolLoopWarning | null } {
    const hit = this.getWarnings(sessionId, threshold).find((w) => w.noProgress) ?? null
    return { halt: hit !== null, warning: hit }
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  clearAll(): void {
    this.sessions.clear()
  }
}

type PendingMcpRequest = {
  requestId: string
  method: string
  sessionId: string
  turnId?: string
  timer?: ReturnType<typeof setTimeout>
  sendNotification: (notification: McpCancelledNotification) => void
  onCancel?: (reason: string) => void
}

/**
 * Quản lý yêu cầu MCP đang chờ và phát `notifications/cancelled` + dọn pending handler
 * khi huỷ lượt hoặc quá hạn (`K11` Bước 04, `zed@344bcda06a`).
 */
export class McpCancellationTracker {
  private readonly pending = new Map<string, PendingMcpRequest>()

  registerPending(input: {
    requestId: string
    method: string
    sessionId: string
    turnId?: string
    timeoutMs?: number
    sendNotification: (notification: McpCancelledNotification) => void
    onCancel?: (reason: string) => void
  }): void {
    if (!input.requestId) return
    this.settle(input.requestId)
    const entry: PendingMcpRequest = {
      requestId: input.requestId,
      method: input.method,
      sessionId: input.sessionId,
      turnId: input.turnId,
      sendNotification: input.sendNotification,
      onCancel: input.onCancel
    }
    if (typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        this.cancelRequest(input.requestId, 'timeout')
      }, input.timeoutMs)
      entry.timer.unref?.()
    }
    this.pending.set(input.requestId, entry)
  }

  settle(requestId: string): boolean {
    const entry = this.pending.get(requestId)
    if (!entry) return false
    if (entry.timer) clearTimeout(entry.timer)
    this.pending.delete(requestId)
    return true
  }

  cancelRequest(requestId: string, reason = 'cancelled'): boolean {
    const entry = this.pending.get(requestId)
    if (!entry) return false
    if (entry.timer) clearTimeout(entry.timer)
    this.pending.delete(requestId)
    try {
      entry.sendNotification({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId, reason }
      })
    } catch { /* transport có thể đã đóng */ }
    try { entry.onCancel?.(reason) } catch { /* bỏ qua lỗi cleanup callback */ }
    return true
  }

  cancelTurn(turnId: string, reason = 'turn_cancelled'): number {
    let count = 0
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.turnId === turnId && this.cancelRequest(id, reason)) count++
    }
    return count
  }

  cancelSession(sessionId: string, reason = 'session_closed'): number {
    let count = 0
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.sessionId === sessionId && this.cancelRequest(id, reason)) count++
    }
    return count
  }

  pendingCount(sessionId?: string): number {
    if (!sessionId) return this.pending.size
    let count = 0
    for (const entry of this.pending.values()) {
      if (entry.sessionId === sessionId) count++
    }
    return count
  }

  clearAll(): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    this.pending.clear()
  }
}

/**
 * Bộ chống khởi động vòng lặp (`CrashLoopGuard`, `pi-durable`) và giữ nguyên ngân sách retry
 * qua các lần mất kết nối SSE (`K11` Bước 04–05).
 */
export class CrashLoopGuard {
  private readonly maxRestarts: number
  private readonly windowMs: number
  private readonly cooldownMs: number
  private readonly crashes = new Map<string, number[]>()
  private readonly trippedUntil = new Map<string, number>()
  private readonly retryCounts = new Map<string, number>()

  constructor(opts: { maxRestarts?: number; windowMs?: number; cooldownMs?: number } = {}) {
    this.maxRestarts = Math.max(1, opts.maxRestarts ?? 3)
    this.windowMs = Math.max(1_000, opts.windowMs ?? 60_000)
    this.cooldownMs = Math.max(1_000, opts.cooldownMs ?? 30_000)
  }

  private prune(key: string, now: number): number[] {
    const list = (this.crashes.get(key) ?? []).filter((ts) => now - ts <= this.windowMs)
    if (list.length > 0) this.crashes.set(key, list)
    else this.crashes.delete(key)
    const until = this.trippedUntil.get(key)
    if (until !== undefined && now >= until) this.trippedUntil.delete(key)
    return list
  }

  canStart(key: string, now = Date.now()): CrashLoopCheck {
    const list = this.prune(key, now)
    const until = this.trippedUntil.get(key)
    if (until !== undefined && now < until) {
      return {
        allowed: false,
        tripped: true,
        attemptsInWindow: list.length,
        maxRestarts: this.maxRestarts,
        retryAfterMs: until - now,
        reason: `Phát hiện crash-loop (${list.length} lần lỗi liên tiếp). Tạm dừng khởi động lại.`
      }
    }
    return {
      allowed: true,
      tripped: false,
      attemptsInWindow: list.length,
      maxRestarts: this.maxRestarts,
      retryAfterMs: 0
    }
  }

  recordCrash(key: string, now = Date.now()): CrashLoopCheck {
    const list = this.prune(key, now)
    list.push(now)
    this.crashes.set(key, list)
    if (list.length > this.maxRestarts) {
      const until = now + this.cooldownMs
      this.trippedUntil.set(key, until)
      return {
        allowed: false,
        tripped: true,
        attemptsInWindow: list.length,
        maxRestarts: this.maxRestarts,
        retryAfterMs: this.cooldownMs,
        reason: `Vượt giới hạn ${this.maxRestarts} lần phục hồi trong ${Math.round(this.windowMs / 1000)}s; chặn khởi động lại vòng lặp.`
      }
    }
    return {
      allowed: true,
      tripped: false,
      attemptsInWindow: list.length,
      maxRestarts: this.maxRestarts,
      retryAfterMs: 0
    }
  }

  /** Ghi nhận một lần retry mạng; mất SSE & nối lại KHÔNG bao giờ đặt lại bộ đếm này. */
  consumeRetry(budgetKey: string, maxRetries = 2): { allowed: boolean; used: number; remaining: number } {
    const used = (this.retryCounts.get(budgetKey) ?? 0) + 1
    this.retryCounts.set(budgetKey, used)
    return {
      allowed: used <= maxRetries,
      used,
      remaining: Math.max(0, maxRetries - used)
    }
  }

  getRetryUsed(budgetKey: string): number {
    return this.retryCounts.get(budgetKey) ?? 0
  }

  clearBudget(budgetKey: string): void {
    this.retryCounts.delete(budgetKey)
  }

  reset(key: string): void {
    this.crashes.delete(key)
    this.trippedUntil.delete(key)
  }

  clearAll(): void {
    this.crashes.clear()
    this.trippedUntil.clear()
    this.retryCounts.clear()
  }
}

type SessionSseState = {
  activeTokens: Set<string>
  invalidatedTokens: Set<string>
  blockedWriteReplayIds: Set<string>
  needsReconciliation: boolean
}

/**
 * Bảo vệ phục hồi khi mất SSE (`K11` Bước 04–05):
 * - Thu hồi ngay mọi token duyệt chưa xác nhận khi mất SSE để không tái sử dụng duyệt cũ.
 * - Đánh dấu đề nghị ghi đang chờ là KHÔNG được tự phát lại (`autoReplayAllowed: false`).
 * - Buộc lấy lại trạng thái server trước khi nối tiếp phiên.
 */
export class SseReconnectGuard {
  private readonly sessions = new Map<string, SessionSseState>()
  private static readonly MAX_TRACKED_TOKENS = 2000

  private ensure(sessionId: string): SessionSseState {
    let state = this.sessions.get(sessionId)
    if (!state) {
      state = {
        activeTokens: new Set(),
        invalidatedTokens: new Set(),
        blockedWriteReplayIds: new Set(),
        needsReconciliation: false
      }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  issueApprovalToken(sessionId: string, tokenId: string): boolean {
    if (!tokenId) return false
    const state = this.ensure(sessionId)
    if (state.invalidatedTokens.has(tokenId) || state.activeTokens.has(tokenId)) return false
    state.activeTokens.add(tokenId)
    return true
  }

  consumeApprovalToken(sessionId: string, tokenId: string): { ok: boolean; reason?: string } {
    if (!tokenId) return { ok: false, reason: 'Thiếu token duyệt.' }
    const state = this.ensure(sessionId)
    if (state.invalidatedTokens.has(tokenId)) {
      return { ok: false, reason: 'Token duyệt đã hết hiệu lực hoặc đã bị thu hồi sau khi mất kết nối.' }
    }
    if (!state.activeTokens.has(tokenId)) {
      return { ok: false, reason: 'Token duyệt không hợp lệ hoặc chưa được cấp cho phiên hiện tại.' }
    }
    state.activeTokens.delete(tokenId)
    state.invalidatedTokens.add(tokenId)
    if (state.invalidatedTokens.size > SseReconnectGuard.MAX_TRACKED_TOKENS) {
      const oldest = state.invalidatedTokens.values().next().value
      if (oldest !== undefined) state.invalidatedTokens.delete(oldest)
    }
    return { ok: true }
  }

  markSseDisconnected(sessionId: string, pendingWriteIds: readonly string[] = []): {
    invalidatedApprovals: number
    blockedWrites: string[]
    autoReplayAllowed: false
  } {
    const state = this.ensure(sessionId)
    let invalidatedApprovals = 0
    for (const token of state.activeTokens) {
      state.invalidatedTokens.add(token)
      invalidatedApprovals++
    }
    state.activeTokens.clear()
    for (const writeId of pendingWriteIds) {
      if (writeId) state.blockedWriteReplayIds.add(writeId)
    }
    state.needsReconciliation = true
    return {
      invalidatedApprovals,
      blockedWrites: [...state.blockedWriteReplayIds],
      autoReplayAllowed: false
    }
  }

  needsReconciliation(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.needsReconciliation === true
  }

  isWriteReplayBlocked(sessionId: string, writeId: string): boolean {
    return this.sessions.get(sessionId)?.blockedWriteReplayIds.has(writeId) === true
  }

  async reconcileAfterReconnect<T>(
    sessionId: string,
    fetchServerState: () => Promise<T>
  ): Promise<{ ok: true; state: T; blockedWrites: string[]; autoReplayAllowed: false } | { ok: false; error: string; autoReplayAllowed: false }> {
    const state = this.ensure(sessionId)
    try {
      const serverState = await fetchServerState()
      state.needsReconciliation = false
      return {
        ok: true,
        state: serverState,
        blockedWrites: [...state.blockedWriteReplayIds],
        autoReplayAllowed: false
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        autoReplayAllowed: false
      }
    }
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  clearAll(): void {
    this.sessions.clear()
  }
}

/**
 * Dọn bộ nhớ, ảnh và handler của phiên đã đóng/tải lại (`wu@828d2ca0`, `zed@777e652d95`, `K11` Bước 05).
 */
export class SessionMemoryCleaner {
  private readonly disposers = new Map<string, Set<() => void>>()
  private readonly objectUrls = new Map<string, Set<string>>()

  constructor(private readonly deps: {
    loopMonitor?: ToolLoopMonitor
    mcpTracker?: McpCancellationTracker
    sseGuard?: SseReconnectGuard
    crashGuard?: CrashLoopGuard
    revokeUrl?: (url: string) => void
  } = {}) {}

  trackDisposer(sessionId: string, fn: () => void): () => void {
    const set = this.disposers.get(sessionId) ?? new Set<() => void>()
    if (!this.disposers.has(sessionId)) this.disposers.set(sessionId, set)
    set.add(fn)
    return () => { set.delete(fn) }
  }

  trackObjectUrl(sessionId: string, url: string): void {
    if (!url) return
    const set = this.objectUrls.get(sessionId) ?? new Set<string>()
    if (!this.objectUrls.has(sessionId)) this.objectUrls.set(sessionId, set)
    set.add(url)
  }

  releaseSession(sessionId: string): { releasedDisposers: number; revokedUrls: number; cancelledMcp: number } {
    const disposers = this.disposers.get(sessionId)
    let releasedDisposers = 0
    if (disposers) {
      for (const fn of [...disposers]) {
        try { fn() } catch { /* bỏ qua lỗi khi giải phóng */ }
        releasedDisposers++
      }
      disposers.clear()
      this.disposers.delete(sessionId)
    }

    const urls = this.objectUrls.get(sessionId)
    let revokedUrls = 0
    const revoke = this.deps.revokeUrl ?? ((u: string) => {
      if (u.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(u)
      }
    })
    if (urls) {
      for (const url of [...urls]) {
        try { revoke(url) } catch { /* ignore */ }
        revokedUrls++
      }
      urls.clear()
      this.objectUrls.delete(sessionId)
    }

    const cancelledMcp = this.deps.mcpTracker?.cancelSession(sessionId, 'session_closed') ?? 0
    this.deps.loopMonitor?.clearSession(sessionId)
    this.deps.sseGuard?.clearSession(sessionId)
    this.deps.crashGuard?.reset(sessionId)
    this.deps.crashGuard?.clearBudget(sessionId)

    return { releasedDisposers, revokedUrls, cancelledMcp }
  }

  trackedSessions(): string[] {
    return [...new Set([...this.disposers.keys(), ...this.objectUrls.keys()])]
  }

  releaseAll(): void {
    for (const sessionId of this.trackedSessions()) {
      this.releaseSession(sessionId)
    }
  }
}
