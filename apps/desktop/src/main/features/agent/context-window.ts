import type { AgentContextUsage, CompactionThresholds, ContextBudgetBreakdown } from '@nexgraph/contracts/agent-types'

/**
 * Ngưỡng cửa sổ ngữ cảnh tối thiểu để vừa system prompt + bộ công cụ của NexGraph.
 * Dưới ngưỡng này model không dùng được cho trợ lý: nói rõ số token thay vì khuyên "tăng context window"
 * (giá trị đó là mức thật của model, tăng lên sẽ bị nhà cung cấp từ chối).
 */
export const MIN_CONTEXT_WINDOW = 8_000

export const smallContextMessage = (window: number): string =>
  `Mô hình chỉ có ${window} token ngữ cảnh, không đủ cho system prompt + công cụ — chọn mô hình lớn hơn.`

export const contextTooSmall = (window?: number): window is number =>
  typeof window === 'number' && Number.isFinite(window) && window > 0 && window < MIN_CONTEXT_WINDOW

const finiteNonNeg = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined

/**
 * Chuẩn hoá tổng ngữ cảnh của phiên (`J07`):
 * - Nếu có `breakdown`, tổng dùng `breakdown.measuredTokens + breakdown.estimatedTokens` (hoặc `breakdown.totalTokens`).
 * - Không bao giờ bịa số khi thiếu `window` dương hợp lệ.
 */
export function normalizeContextUsage(input: {
  tokens?: number | null
  inputTokens?: number | null
  outputTokens?: number | null
  reasoningTokens?: number | null
  cacheReadTokens?: number | null
  cacheWriteTokens?: number | null
  window?: number | null
  contextWindow?: number | null
  measuredTokens?: number | null
  estimatedTokens?: number | null
  breakdown?: ContextBudgetBreakdown
} | null | undefined): AgentContextUsage | null {
  if (!input) return null
  const windowRaw = input.window ?? input.contextWindow
  if (typeof windowRaw !== 'number' || !Number.isFinite(windowRaw) || windowRaw <= 0) return null
  const window = Math.round(windowRaw)

  const breakdown = input.breakdown
  const measured = finiteNonNeg(input.measuredTokens) ?? finiteNonNeg(breakdown?.measuredTokens)
  const estimated = finiteNonNeg(input.estimatedTokens) ?? finiteNonNeg(breakdown?.estimatedTokens)

  let tokens = finiteNonNeg(input.tokens)
  if (tokens === undefined && breakdown) {
    tokens = finiteNonNeg(
      breakdown.measuredTokens + breakdown.estimatedTokens > 0
        ? breakdown.measuredTokens + breakdown.estimatedTokens
        : breakdown.totalTokens
    )
  }
  if (tokens === undefined) {
    const parts = [
      finiteNonNeg(input.inputTokens),
      finiteNonNeg(input.outputTokens),
      finiteNonNeg(input.reasoningTokens),
      finiteNonNeg(input.cacheReadTokens),
      finiteNonNeg(input.cacheWriteTokens)
    ].filter((n): n is number => n !== undefined)
    if (parts.length > 0) tokens = parts.reduce((sum, n) => sum + n, 0)
  }
  if (tokens === undefined) return null

  return {
    tokens,
    window,
    ...(measured !== undefined ? { measuredTokens: measured } : {}),
    ...(estimated !== undefined ? { estimatedTokens: estimated } : {}),
    ...(breakdown ? { breakdown } : {})
  }
}

export const DEFAULT_COMPACTION_THRESHOLDS: CompactionThresholds = {
  reserveTokens: 16_384,
  backgroundTokens: 32_768
}

/**
 * Tính cặp ngưỡng nén 2 mức (`reserveTokens` đồng bộ + `backgroundTokens` nền, `pi-durable`)
 * có xét `modelOverrides` và kích thước cửa sổ thực của model.
 */
export function resolveCompactionThresholds(
  contextWindow: number,
  thresholds?: Partial<CompactionThresholds> | null,
  modelId?: string | null
): CompactionThresholds {
  const safeWindow = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.round(contextWindow) : 128_000
  const override = modelId && thresholds?.modelOverrides ? thresholds.modelOverrides[modelId] : undefined

  const defaultReserve = Math.max(1_024, Math.min(DEFAULT_COMPACTION_THRESHOLDS.reserveTokens, Math.floor(safeWindow * 0.15)))
  const defaultBackground = Math.max(defaultReserve + 1_024, Math.min(DEFAULT_COMPACTION_THRESHOLDS.backgroundTokens, Math.floor(safeWindow * 0.3)))

  const rawReserve = override?.reserveTokens ?? thresholds?.reserveTokens ?? defaultReserve
  const rawBackground = override?.backgroundTokens ?? thresholds?.backgroundTokens ?? defaultBackground

  const reserveTokens = Math.max(256, Math.min(safeWindow - 256, Math.round(rawReserve)))
  const backgroundTokens = Math.max(reserveTokens, Math.min(safeWindow, Math.round(rawBackground)))

  return {
    reserveTokens,
    backgroundTokens,
    ...(thresholds?.modelOverrides ? { modelOverrides: thresholds.modelOverrides } : {})
  }
}

export function evaluateCompactionTrigger(
  tokens: number,
  contextWindow: number,
  thresholds?: Partial<CompactionThresholds> | null,
  modelId?: string | null
): {
  mode: 'none' | 'background' | 'sync'
  remainingTokens: number
  thresholds: CompactionThresholds
} {
  const resolved = resolveCompactionThresholds(contextWindow, thresholds, modelId)
  const safeTokens = Number.isFinite(tokens) && tokens >= 0 ? Math.round(tokens) : 0
  const safeWindow = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.round(contextWindow) : 128_000
  const remainingTokens = Math.max(0, safeWindow - safeTokens)
  const mode = remainingTokens <= resolved.reserveTokens
    ? 'sync'
    : remainingTokens <= resolved.backgroundTokens
      ? 'background'
      : 'none'
  return { mode, remainingTokens, thresholds: resolved }
}
