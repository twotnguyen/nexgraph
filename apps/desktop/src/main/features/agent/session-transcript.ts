import type {
  AgentSessionUsageDetails,
  AgentToolRun,
  AgentTranscriptMessage,
  AgentTurnUsageRecord,
  AgentUsage
} from '@nexgraph/contracts/agent-types'
import type { StoredSession } from './session-store'

type RawMessage = { role?: string; content?: unknown; timestamp?: number; toolCallId?: string; isError?: boolean; usage?: unknown }
type ContentPart = { type?: string; text?: string; id?: string; name?: string; arguments?: unknown }

export const emptyUsage = (): AgentUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null })

export function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.map((part: ContentPart) => part?.type === 'text' && typeof part.text === 'string' ? part.text : '').join('') : ''
}

const finiteNonNeg = (raw: unknown): number | undefined =>
  typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined

export function usageFromMessage(message: RawMessage, pricingKnown: boolean): AgentUsage {
  const raw = message.usage as Record<string, unknown> | undefined
  if (!raw) return emptyUsage()
  const cache = raw.cache && typeof raw.cache === 'object' ? raw.cache as Record<string, unknown> : undefined
  const inputTokens = finiteNonNeg(raw.input) ?? finiteNonNeg(raw.inputTokens) ?? 0
  const outputTokens = finiteNonNeg(raw.output) ?? finiteNonNeg(raw.outputTokens) ?? 0
  const cacheReadTokens = finiteNonNeg(raw.cacheRead) ?? finiteNonNeg(raw.cacheReadTokens) ?? finiteNonNeg(cache?.read) ?? 0
  const cacheWriteTokens = finiteNonNeg(raw.cacheWrite) ?? finiteNonNeg(raw.cacheWriteTokens) ?? finiteNonNeg(cache?.write) ?? 0
  const cost = raw.cost as { total?: unknown } | undefined
  const rawCost = typeof raw.costUsd === 'number' ? raw.costUsd : cost?.total
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd: pricingKnown && typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null
  }
}

export function addUsage(total: AgentUsage, next: AgentUsage): AgentUsage {
  return {
    inputTokens: total.inputTokens + next.inputTokens, outputTokens: total.outputTokens + next.outputTokens,
    cacheReadTokens: total.cacheReadTokens + next.cacheReadTokens, cacheWriteTokens: total.cacheWriteTokens + next.cacheWriteTokens,
    costUsd: total.costUsd === null || next.costUsd === null ? null : total.costUsd + next.costUsd
  }
}

/** The UI projection is rebuilt from Pi's append-only branch, including tool results and NexGraph result metadata. */
export function transcript(session: StoredSession, clean: (text: string, limit?: number) => string): AgentTranscriptMessage[] {
  const messages: AgentTranscriptMessage[] = []
  const calls = new Map<string, AgentToolRun>()
  let displayText: string | undefined
  let turnStart = 0
  for (const entry of session.manager.getBranch()) {
    if (entry.type === 'custom' && entry.customType === 'nexgraph_input') {
      const data = entry.data as { text?: string } | undefined
      displayText = typeof data?.text === 'string' ? data.text : undefined
      continue
    }
    if (entry.type === 'custom' && entry.customType === 'nexgraph_result') {
      const data = entry.data as Partial<AgentTranscriptMessage> | undefined
      if (!data || typeof data.text !== 'string') continue
      const answer = messages.slice(turnStart).find((item) => item.role === 'assistant')
      if (answer) {
        answer.text = clean(data.text, 200_000)
        answer.citations = Array.isArray(data.citations) ? data.citations : []
        answer.tools = Array.isArray(data.tools) ? data.tools : answer.tools
        if (Array.isArray(data.claims)) answer.claims = data.claims
        messages.splice(messages.indexOf(answer) + 1)
      }
      continue
    }
    if (entry.type !== 'message') continue
    const message = entry.message as RawMessage
    const timestamp = typeof message.timestamp === 'number' ? message.timestamp : Date.parse(entry.timestamp)
    if (message.role === 'user') {
      messages.push({ id: entry.id, role: 'user', text: clean(displayText ?? messageText(message.content), 200_000), timestamp, citations: [], tools: [] })
      displayText = undefined
      turnStart = messages.length
    } else if (message.role === 'assistant') {
      const tools: AgentToolRun[] = []
      for (const part of Array.isArray(message.content) ? message.content as ContentPart[] : []) {
        if (part.type !== 'toolCall' || typeof part.id !== 'string' || typeof part.name !== 'string') continue
        const tool: AgentToolRun = {
          id: part.id, name: part.name, input: clean(JSON.stringify(part.arguments ?? {}), 8000), output: '', status: 'running', startedAt: timestamp
        }
        calls.set(part.id, tool)
        tools.push(tool)
      }
      const text = clean(messageText(message.content), 200_000)
      if (text || tools.length) messages.push({ id: entry.id, role: 'assistant', text, timestamp, citations: [], tools })
    } else if (message.role === 'toolResult' && message.toolCallId) {
      const tool = calls.get(message.toolCallId)
      if (tool) {
        tool.output = clean(messageText(message.content), 32_000)
        tool.status = message.isError ? 'failed' : 'completed'
        tool.durationMs = Math.max(0, timestamp - tool.startedAt)
      }
    }
  }
  return messages
}

export function transcriptUsage(session: StoredSession): AgentUsage {
  const byTurn = new Map<string, AgentUsage>()
  const seenEventIds = new Set<string>()
  for (const entry of session.manager.getBranch()) {
    if (entry.type !== 'custom' || entry.customType !== 'nexgraph_usage') continue
    const usage = entry.data as (AgentUsage & { taskId?: string; turnId?: string; eventId?: string }) | undefined
    if (!usage || typeof usage.inputTokens !== 'number' || typeof usage.outputTokens !== 'number') continue
    if (typeof usage.eventId === 'string' && usage.eventId) {
      if (seenEventIds.has(usage.eventId)) continue
      seenEventIds.add(usage.eventId)
    }
    const key = (typeof usage.turnId === 'string' && usage.turnId)
      ? usage.turnId
      : (typeof usage.taskId === 'string' && usage.taskId ? usage.taskId : entry.id)
    byTurn.set(key, {
      inputTokens: Math.max(0, usage.inputTokens),
      outputTokens: Math.max(0, usage.outputTokens),
      cacheReadTokens: typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens) ? Math.max(0, usage.cacheReadTokens) : 0,
      cacheWriteTokens: typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens) ? Math.max(0, usage.cacheWriteTokens) : 0,
      costUsd: typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) ? usage.costUsd : null
    })
  }
  let total: AgentUsage | null = null
  for (const usage of byTurn.values()) total = total ? addUsage(total, usage) : usage
  return total ?? emptyUsage()
}

export type UsageEventInput = {
  turnId: string
  eventId?: string
  model?: string
  provider?: string
  inputTokens?: number | null
  outputTokens?: number | null
  cacheReadTokens?: number | null
  cacheWriteTokens?: number | null
  costUsd?: number | null
  pricingKnown?: boolean
  isDelta?: boolean
  estimated?: boolean
  timestamp?: number
}

/**
 * Bộ theo dõi usage idempotent theo `(turnId, eventId)` (`J07` Bước 02):
 * - Phân biệt sự kiện delta (`isDelta: true`) với bản ghi tích luỹ theo lượt (`isDelta !== true`).
 * - Gửi lặp cùng `eventId` hoặc cùng bản ghi lượt `U1` 2 lần không cộng đúp.
 * - Cập nhật độc lập từng trường khi provider bỏ trống một trường (`zed@a663519dcc`).
 * - Trả `costUsd: null` khi thiếu bảng giá (tuyệt đối không suy ra `$0`).
 */
export class IdempotentUsageTracker {
  private readonly turns = new Map<string, AgentTurnUsageRecord>()
  private readonly seenEvents = new Set<string>()
  private static readonly MAX_SEEN_EVENTS = 10_000

  constructor(private readonly sessionId: string) {}

  record(input: UsageEventInput): boolean {
    const turnId = typeof input.turnId === 'string' ? input.turnId.trim() : ''
    if (!turnId) return false
    const eventId = typeof input.eventId === 'string' && input.eventId.trim() ? input.eventId.trim() : undefined
    if (eventId) {
      if (this.seenEvents.has(eventId)) return false
      this.seenEvents.add(eventId)
      if (this.seenEvents.size > IdempotentUsageTracker.MAX_SEEN_EVENTS) {
        const oldest = this.seenEvents.values().next().value
        if (oldest !== undefined) this.seenEvents.delete(oldest)
      }
    }

    const prev = this.turns.get(turnId)
    const pricingKnown = input.pricingKnown !== false
    const inTok = finiteNonNeg(input.inputTokens)
    const outTok = finiteNonNeg(input.outputTokens)
    const cacheRead = finiteNonNeg(input.cacheReadTokens)
    const cacheWrite = finiteNonNeg(input.cacheWriteTokens)
    const cost = pricingKnown ? finiteNonNeg(input.costUsd) : undefined

    if (input.isDelta === true && prev) {
      this.turns.set(turnId, {
        ...prev,
        ...(eventId ? { eventId } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.provider ? { provider: input.provider } : {}),
        inputTokens: prev.inputTokens + (inTok ?? 0),
        outputTokens: prev.outputTokens + (outTok ?? 0),
        cacheReadTokens: prev.cacheReadTokens + (cacheRead ?? 0),
        cacheWriteTokens: prev.cacheWriteTokens + (cacheWrite ?? 0),
        costUsd: !pricingKnown
          ? null
          : prev.costUsd === null
            ? (cost !== undefined && input.inputTokens === undefined && input.outputTokens === undefined ? cost : null)
            : (cost !== undefined ? prev.costUsd + cost : prev.costUsd),
        isDelta: true,
        ...(input.estimated !== undefined ? { estimated: input.estimated } : {}),
        ...(input.timestamp !== undefined ? { timestamp: input.timestamp } : {})
      })
      return true
    }

    // Bản ghi snapshot (hoặc bản ghi đầu tiên của lượt): chỉ cập nhật các trường có giá trị rõ ràng,
    // không ghi đè mất các trường mà provider bỏ trống ở bản cập nhật một phần (`zed@a663519dcc`).
    const next: AgentTurnUsageRecord = {
      turnId,
      ...(eventId ? { eventId } : prev?.eventId ? { eventId: prev.eventId } : {}),
      ...(input.model ?? prev?.model ? { model: input.model ?? prev?.model } : {}),
      ...(input.provider ?? prev?.provider ? { provider: input.provider ?? prev?.provider } : {}),
      inputTokens: inTok ?? prev?.inputTokens ?? 0,
      outputTokens: outTok ?? prev?.outputTokens ?? 0,
      cacheReadTokens: cacheRead ?? prev?.cacheReadTokens ?? 0,
      cacheWriteTokens: cacheWrite ?? prev?.cacheWriteTokens ?? 0,
      costUsd: !pricingKnown
        ? null
        : cost !== undefined
          ? cost
          : (input.costUsd === null ? null : (prev?.costUsd ?? null)),
      isDelta: input.isDelta === true,
      ...(input.estimated ?? prev?.estimated ? { estimated: input.estimated ?? prev?.estimated } : {}),
      ...(input.timestamp ?? prev?.timestamp ? { timestamp: input.timestamp ?? prev?.timestamp } : {})
    }
    this.turns.set(turnId, next)
    return true
  }

  snapshot(loopWarnings: AgentSessionUsageDetails['loopWarnings'] = []): AgentSessionUsageDetails {
    const turns = [...this.turns.values()]
    let total: AgentUsage | null = null
    let mostExpensiveTurnId: string | null = null
    let bestScore = -1
    let estimatedCount = 0

    for (const turn of turns) {
      const u: AgentUsage = {
        inputTokens: turn.inputTokens,
        outputTokens: turn.outputTokens,
        cacheReadTokens: turn.cacheReadTokens,
        cacheWriteTokens: turn.cacheWriteTokens,
        costUsd: turn.costUsd
      }
      total = total ? addUsage(total, u) : u
      if (turn.estimated) estimatedCount++
      const score = turn.costUsd !== null ? turn.costUsd * 1_000_000 + turn.inputTokens + turn.outputTokens : turn.inputTokens + turn.outputTokens
      if (score > bestScore) {
        bestScore = score
        mostExpensiveTurnId = turn.turnId
      }
    }

    const finalTotal = total ?? emptyUsage()
    const suggestions: string[] = []
    if (loopWarnings?.some((w) => w.noProgress)) {
      suggestions.push('Phát hiện lặp thao tác không tiến triển: nên thu hẹp phạm vi tệp hoặc dừng lượt.')
    }
    if (finalTotal.inputTokens > 50_000) {
      suggestions.push('Input token cao: nên dùng nén ngữ cảnh (compaction) hoặc đính kèm đoạn mã hẹp hơn.')
    }
    if (finalTotal.cacheWriteTokens > 0 && finalTotal.cacheReadTokens === 0) {
      suggestions.push('Chưa tận dụng cache hit: giữ ổn định chỉ dẫn và đầu ngữ cảnh giữa các lượt.')
    }
    if (estimatedCount > 0) {
      suggestions.push(`Có ${estimatedCount} lượt dùng số liệu ước lượng do provider không báo đủ trường token.`)
    }

    return {
      sessionId: this.sessionId,
      total: finalTotal,
      turns,
      seenEventIds: [...this.seenEvents],
      ...(loopWarnings && loopWarnings.length > 0 ? { loopWarnings } : {}),
      mostExpensiveTurnId,
      ...(suggestions.length > 0 ? { reductionSuggestions: suggestions } : {})
    }
  }

  clear(): void {
    this.turns.clear()
    this.seenEvents.clear()
  }
}

export function reduceTurnUsageEvents(
  sessionId: string,
  events: readonly UsageEventInput[],
  loopWarnings?: AgentSessionUsageDetails['loopWarnings']
): AgentSessionUsageDetails {
  const tracker = new IdempotentUsageTracker(sessionId)
  for (const event of events) tracker.record(event)
  return tracker.snapshot(loopWarnings)
}

/** Định dạng chi tiết sử dụng phiên cho ngữ cảnh `@session.usage` của Nex (`J07`). */
export function formatSessionUsageForNex(details: AgentSessionUsageDetails): string {
  const { total } = details
  const costText = total.costUsd === null ? 'chưa rõ (thiếu bảng giá provider)' : `$${total.costUsd.toFixed(4)}`
  const lines = [
    `## @session.usage (${details.sessionId})`,
    `- Tổng token: ${total.inputTokens} input · ${total.outputTokens} output · cache read ${total.cacheReadTokens} · cache write ${total.cacheWriteTokens}`,
    `- Chi phí: ${costText}`,
    `- Lượt tốn nhất: ${details.mostExpensiveTurnId ?? 'chưa có'}`
  ]
  for (const turn of details.turns) {
    const turnCost = turn.costUsd === null ? 'cost=null' : `$${turn.costUsd.toFixed(4)}`
    lines.push(`- ${turn.turnId}: ${turn.inputTokens} in / ${turn.outputTokens} out (${turnCost}${turn.estimated ? ', ước lượng' : ''})`)
  }
  if (details.reductionSuggestions?.length) {
    lines.push('### Gợi ý thu hẹp')
    for (const s of details.reductionSuggestions) lines.push(`- ${s}`)
  }
  return lines.join('\n')
}

export function transcriptUsageEvents(session: StoredSession): UsageEventInput[] {
  const events: UsageEventInput[] = []
  let idx = 0
  for (const entry of session.manager.getBranch()) {
    if (entry.type !== 'custom' || entry.customType !== 'nexgraph_usage') continue
    const usage = entry.data as (AgentUsage & { taskId?: string; turnId?: string; eventId?: string; model?: string; provider?: string }) | undefined
    if (!usage || typeof usage.inputTokens !== 'number' || typeof usage.outputTokens !== 'number') continue
    idx += 1
    const turnId = (typeof usage.turnId === 'string' && usage.turnId)
      ? usage.turnId
      : (typeof usage.taskId === 'string' && usage.taskId ? usage.taskId : `turn-${idx}`)
    const timestamp = Date.parse(entry.timestamp)
    events.push({
      turnId,
      eventId: typeof usage.eventId === 'string' && usage.eventId ? usage.eventId : entry.id,
      ...(typeof usage.model === 'string' && usage.model ? { model: usage.model } : {}),
      ...(typeof usage.provider === 'string' && usage.provider ? { provider: usage.provider } : {}),
      inputTokens: Math.max(0, usage.inputTokens),
      outputTokens: Math.max(0, usage.outputTokens),
      cacheReadTokens: typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens) ? Math.max(0, usage.cacheReadTokens) : 0,
      cacheWriteTokens: typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens) ? Math.max(0, usage.cacheWriteTokens) : 0,
      costUsd: typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) ? usage.costUsd : null,
      ...(Number.isFinite(timestamp) ? { timestamp } : {})
    })
  }
  return events
}

/**
 * Lịch sử hội thoại gọn để phát lại vào phiên OpenCode mới khi `ocId` không còn ở sidecar (404)
 * hoặc khi mở lại phiên đã di trú từ Pi cũ / vừa nén ngữ cảnh (`nexgraph_compaction`).
 */
export function replayHistory(session: StoredSession, clean: (text: string, limit?: number) => string): { role: 'user' | 'assistant'; text: string }[] {
  const branch = session.manager.getBranch()
  let lastCompactionIdx = -1
  let compactionSummary = ''
  let retainedIds: Set<string> | null = null
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i]
    if (entry.type === 'custom' && entry.customType === 'nexgraph_compaction') {
      const data = entry.data as { summary?: unknown; retainedMessageIds?: unknown } | undefined
      if (typeof data?.summary === 'string' && data.summary.trim()) {
        lastCompactionIdx = i
        compactionSummary = clean(data.summary.trim(), 24_000)
        retainedIds = Array.isArray(data.retainedMessageIds)
          ? new Set(data.retainedMessageIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
          : null
      }
    }
  }
  const all = transcript(session, clean)
    .filter((item) => item.text.trim().length > 0)
  if (lastCompactionIdx === -1) {
    return all.map((item) => ({ role: item.role, text: item.text }))
  }
  const postCompactionIds = new Set<string>()
  for (let i = lastCompactionIdx + 1; i < branch.length; i++) {
    if (branch[i].type === 'message') postCompactionIds.add(branch[i].id)
  }
  const kept = all
    .filter((item) => postCompactionIds.has(item.id) || Boolean(retainedIds?.has(item.id)))
    .map((item) => ({ role: item.role, text: item.text }))
  return [{ role: 'assistant', text: compactionSummary }, ...kept]
}
