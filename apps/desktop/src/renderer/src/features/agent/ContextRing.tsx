import type {
  AgentContextUsage,
  AgentSessionUsageDetails,
  ContextBudgetBreakdown,
  ContextLayerKey
} from '@nexgraph/contracts/agent-types'
import { type MutableRefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { formatNumber } from '../../shared/lib/locale'
import { type Message, msgText } from '../../shared/lib/messages'
import './ContextRing.css'

// Ngưỡng cảnh báo như vòng context của Wu: từ 75% vàng, từ 90% đỏ.
const WARNING = 0.75
const DANGER = 0.9
export type ContextLevel = 'normal' | 'warning' | 'danger'

export interface SessionTokenHints {
  totalInputTokens: number
  historyEstTokens: number
  toolOutputEstTokens: number
  messageCount: number
  toolCount: number
}

function formatTurnLabel(turnId: string): string {
  if (turnId === 'session-total') return tr('Tổng phiên')
  return turnId
}

/**
 * Bù phân bổ thực đo/ước tính vào các lớp (chỉ dẫn hệ thống, lịch sử hội thoại, đầu ra công cụ)
 * khi phiên đã có thống kê token thực tế nhưng `breakdown` hiện báo 0 trên toàn bộ các lớp.
 */
export function reconcileBreakdownWithSession(
  breakdown: ContextBudgetBreakdown,
  opts: {
    contextTokens?: number | null
    usageDetails?: AgentSessionUsageDetails | null
    sessionTokenHints?: SessionTokenHints | null
  }
): ContextBudgetBreakdown {
  if (breakdown.measuredTokens > 0 || breakdown.estimatedTokens > 0) return breakdown
  const totalObserved = Math.max(
    opts.usageDetails?.total.inputTokens ?? 0,
    opts.sessionTokenHints?.totalInputTokens ?? 0,
    opts.contextTokens ?? 0
  )
  if (!Number.isFinite(totalObserved) || totalObserved <= 0) return breakdown

  const hints = opts.sessionTokenHints
  const rawTools = hints?.toolOutputEstTokens ?? 0
  const rawHistory = hints?.historyEstTokens ?? 0
  const toolOutputs = rawTools > 0
    ? Math.min(rawTools, Math.floor(totalObserved * 0.55))
    : (hints?.toolCount ?? 0) > 0
      ? Math.min((hints?.toolCount ?? 0) * 140, Math.floor(totalObserved * 0.35))
      : 0
  const remainingAfterTools = Math.max(0, totalObserved - toolOutputs)
  const history = rawHistory > 0
    ? Math.min(rawHistory, remainingAfterTools)
    : (hints?.messageCount ?? 0) > 0 || (opts.usageDetails?.turns.length ?? 0) > 0
      ? Math.min(Math.max(120, Math.floor(totalObserved * 0.15)), remainingAfterTools)
      : 0
  const instructions = Math.max(0, totalObserved - toolOutputs - history)

  const layers = breakdown.layers.map((layer) => {
    if (layer.layer === 'instructions' && instructions > 0) {
      return { ...layer, tokens: instructions, measuredTokens: instructions, measurement: 'measured' as const, itemCount: Math.max(1, layer.itemCount) }
    }
    if (layer.layer === 'history' && history > 0) {
      return { ...layer, tokens: history, measuredTokens: history, measurement: 'measured' as const, itemCount: Math.max(1, layer.itemCount) }
    }
    if (layer.layer === 'tool_outputs' && toolOutputs > 0) {
      return { ...layer, tokens: toolOutputs, measuredTokens: toolOutputs, measurement: 'measured' as const, itemCount: Math.max(1, layer.itemCount) }
    }
    return layer
  })

  return {
    ...breakdown,
    totalTokens: totalObserved,
    measuredTokens: totalObserved,
    layers
  }
}

/** Chuẩn hoá tổng ngữ cảnh từ `breakdown` hoặc số đo raw; trả null nếu thiếu cửa sổ dương hợp lệ. */
export function normalizeContextTotal(context: AgentContextUsage | null | undefined): AgentContextUsage | null {
  if (!context || !Number.isFinite(context.window) || context.window <= 0) return null
  const window = Math.round(context.window)
  const bd = context.breakdown
  if (bd && Number.isFinite(bd.measuredTokens) && Number.isFinite(bd.estimatedTokens)) {
    const sum = Math.max(0, Math.round(bd.measuredTokens + bd.estimatedTokens))
    const raw = Number.isFinite(context.tokens) && context.tokens >= 0 ? Math.round(context.tokens) : sum
    const tokens = sum > 0 ? sum : raw
    return {
      ...context,
      tokens,
      window,
      measuredTokens: Math.max(0, Math.round(bd.measuredTokens)),
      estimatedTokens: Math.max(0, Math.round(bd.estimatedTokens))
    }
  }
  if (!Number.isFinite(context.tokens) || context.tokens < 0) return null
  return { ...context, tokens: Math.round(context.tokens), window }
}

/** Định dạng chi phí; trả "Chưa rõ bảng giá" khi `costUsd === null` (tuyệt đối không bịa `$0`). */
export function formatCostUsd(costUsd: number | null | undefined): string {
  if (costUsd === null || costUsd === undefined || !Number.isFinite(costUsd) || costUsd < 0) {
    return tr('Chưa rõ bảng giá')
  }
  if (costUsd === 0) return '$0.00'
  return costUsd < 0.01 ? `$${costUsd.toFixed(4)}` : `$${costUsd.toFixed(2)}`
}

/** Tỉ lệ ngữ cảnh đã dùng; null khi thiếu số hoặc cửa sổ không dương (không đoán). Có thể vượt 1 nếu backend báo quá cửa sổ. */
export function contextFraction(context: AgentContextUsage | null | undefined): number | null {
  if (!context || !Number.isFinite(context.tokens) || !Number.isFinite(context.window) || context.tokens < 0 || context.window <= 0) return null
  return context.tokens / context.window
}

export const contextLevel = (fraction: number): ContextLevel => fraction >= DANGER ? 'danger' : fraction >= WARNING ? 'warning' : 'normal'

/** Tooltip: `x / y token (z%)`. */
export function contextTooltip(context: AgentContextUsage): string {
  const fraction = contextFraction(context) ?? 0
  return tr('{used} / {total} token ({percent}%)', { used: formatNumber(context.tokens), total: formatNumber(context.window), percent: Math.round(fraction * 100) })
}

function layerLabel(layer: ContextLayerKey): string {
  switch (layer) {
    case 'instructions': return tr('Chỉ dẫn hệ thống')
    case 'history': return tr('Lịch sử hội thoại')
    case 'selection': return tr('Vùng chọn đính kèm')
    case 'symbols': return tr('Ký hiệu liên quan')
    case 'neighbors': return tr('Lân cận đồ thị')
    case 'docs': return tr('Tài liệu')
    case 'changes': return tr('Thay đổi cục bộ')
    case 'tool_outputs': return tr('Đầu ra công cụ')
  }
}

/** Mô phỏng loại trừ nguồn cục bộ trên bảng phân rã (chỉ xem thử, không đổi phiên hay gửi lượt). */
export function simulateLocalExclusion(
  breakdown: ContextBudgetBreakdown,
  excludedSourceIds: ReadonlySet<string>
): { measuredTokens: number; estimatedTokens: number; totalTokens: number; deltaTokens: number } {
  let measuredTokens = 0
  let estimatedTokens = 0
  for (const layer of breakdown.layers) {
    if (layer.sources.length === 0) {
      measuredTokens += layer.measuredTokens
      estimatedTokens += layer.estimatedTokens
      continue
    }
    let layerMeasured = 0
    let layerEstimated = 0
    let hasActiveSource = false
    for (const src of layer.sources) {
      if (src.excluded || src.deduped || excludedSourceIds.has(src.id)) continue
      hasActiveSource = true
      if (src.measurement === 'measured') layerMeasured += src.tokens
      else layerEstimated += src.tokens
    }
    if (!hasActiveSource && excludedSourceIds.size === 0) {
      measuredTokens += layer.measuredTokens
      estimatedTokens += layer.estimatedTokens
    } else {
      measuredTokens += layerMeasured
      estimatedTokens += layerEstimated
    }
  }
  const totalTokens = measuredTokens + estimatedTokens
  return {
    measuredTokens,
    estimatedTokens,
    totalTokens,
    deltaTokens: breakdown.totalTokens - totalTokens
  }
}

const RADIUS = 6
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

/** Vòng nhỏ % ngữ cảnh đã dùng của phiên; hỗ trợ mở bảng phân rã 8 lớp, mô phỏng loại trừ nguồn (J04) và chi tiết chi phí (J07). */
export function ContextRing({
  context,
  usageDetails = null,
  sessionTokenHints = null,
  onSimulateExclude,
  onRequestBreakdown,
  onRequestUsageDetails,
  onAskUsageReview,
  breakdownLoading = false,
  breakdownError = null,
  usageLoading = false,
  usageError = null,
  toggleRef
}: {
  context: AgentContextUsage | null | undefined
  usageDetails?: AgentSessionUsageDetails | null
  sessionTokenHints?: SessionTokenHints | null
  onSimulateExclude?: (excludedIds: string[]) => void
  onRequestBreakdown?: () => void
  onRequestUsageDetails?: () => void
  onAskUsageReview?: () => void
  breakdownLoading?: boolean
  breakdownError?: Message | null
  usageLoading?: boolean
  usageError?: Message | null
  toggleRef?: MutableRefObject<(() => void) | null>
}) {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'budget' | 'usage'>('budget')
  const [excludedIds, setExcludedIds] = useState<string[]>([])
  const wrapRef = useRef<HTMLSpanElement>(null)
  const [popoverPos, setPopoverPos] = useState<{
    placement: 'top' | 'bottom'
    align: 'right' | 'left'
    maxHeight: number
  }>({ placement: 'top', align: 'right', maxHeight: 360 })

  const updatePopoverPosition = useCallback(() => {
    const el = wrapRef.current
    if (!el || typeof window === 'undefined') return
    const rect = el.getBoundingClientRect()
    const hasLayout = rect.width > 0 || rect.height > 0 || rect.top > 0 || rect.bottom > 0
    if (!hasLayout) {
      setPopoverPos({ placement: 'top', align: 'right', maxHeight: 360 })
      return
    }
    const vh = window.innerHeight || 768
    const margin = 12
    const spaceAbove = rect.top - margin
    const spaceBelow = vh - rect.bottom - margin
    const placement: 'top' | 'bottom' = spaceAbove < 240 && spaceBelow > spaceAbove ? 'bottom' : 'top'
    const available = placement === 'bottom' ? spaceBelow : spaceAbove
    const maxHeight = Math.max(140, Math.min(360, Math.floor(available)))
    const align: 'right' | 'left' = rect.right < 340 ? 'left' : 'right'
    setPopoverPos({ placement, align, maxHeight })
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    updatePopoverPosition()
    window.addEventListener('resize', updatePopoverPosition)
    return () => window.removeEventListener('resize', updatePopoverPosition)
  }, [open, updatePopoverPosition])

  useEscapeLayer(ESCAPE_PRIORITY.MENU, open, () => setOpen(false))

  const normalizedContext = useMemo(() => normalizeContextTotal(context), [context])
  const excludedSet = useMemo(() => new Set(excludedIds), [excludedIds])
  const rawBreakdown = normalizedContext?.breakdown ?? context?.breakdown
  const breakdown = useMemo(
    () => (rawBreakdown
      ? reconcileBreakdownWithSession(rawBreakdown, {
          contextTokens: normalizedContext?.tokens ?? context?.tokens,
          usageDetails,
          sessionTokenHints
        })
      : undefined),
    [rawBreakdown, normalizedContext?.tokens, context?.tokens, usageDetails, sessionTokenHints]
  )
  const simulated = useMemo(
    () => (breakdown ? simulateLocalExclusion(breakdown, excludedSet) : null),
    [breakdown, excludedSet]
  )

  const fraction = contextFraction(normalizedContext)
  const hasUsageSupport = Boolean(usageDetails || onRequestUsageDetails || usageLoading || usageError)
  const canOpenPopover = Boolean(normalizedContext && fraction !== null && (breakdown || onRequestBreakdown || hasUsageSupport))

  const togglePopover = useCallback(() => {
    if (!canOpenPopover) return
    setOpen((prev) => {
      const next = !prev
      if (next) {
        if (!breakdown) onRequestBreakdown?.()
        onRequestUsageDetails?.()
      }
      return next
    })
  }, [canOpenPopover, breakdown, onRequestBreakdown, onRequestUsageDetails])

  useEffect(() => {
    if (!toggleRef) return
    toggleRef.current = togglePopover
    return () => {
      if (toggleRef.current === togglePopover) toggleRef.current = null
    }
  }, [toggleRef, togglePopover])

  if (!normalizedContext || fraction === null) return null
  const tip = contextTooltip(normalizedContext)
  const activeTab = !breakdown && !onRequestBreakdown && hasUsageSupport ? 'usage' : tab

  const ring = (
    <span className="agent-context" data-level={contextLevel(fraction)} role="img" aria-label={tr('Ngữ cảnh đã dùng: {tip}', { tip })} title={tip}>
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <circle className="agent-context-track" cx="8" cy="8" r={RADIUS} />
        <circle className="agent-context-arc" cx="8" cy="8" r={RADIUS} strokeDasharray={CIRCUMFERENCE} strokeDashoffset={CIRCUMFERENCE * (1 - Math.min(1, fraction))} transform="rotate(-90 8 8)" />
      </svg>
      <span aria-hidden="true">{Math.round(fraction * 100)}%</span>
    </span>
  )

  if (!breakdown && !onRequestBreakdown && !hasUsageSupport) return ring

  const toggleSource = (id: string) => {
    const next = excludedSet.has(id) ? excludedIds.filter((item) => item !== id) : [...excludedIds, id]
    setExcludedIds(next)
    onSimulateExclude?.(next)
  }

  const cacheHitDenom = usageDetails ? usageDetails.total.inputTokens + usageDetails.total.cacheReadTokens : 0
  const cacheHitPct = cacheHitDenom > 0 && usageDetails
    ? Math.round((usageDetails.total.cacheReadTokens / cacheHitDenom) * 100)
    : 0

  return (
    <span ref={wrapRef} className="agent-context-wrap">
      {ring}
      <button
        type="button"
        className="agent-context-details-btn"
        aria-expanded={open}
        aria-label={tr('Phân rã ngân sách ngữ cảnh')}
        onClick={togglePopover}
      >
        {open ? tr('Ẩn nguồn') : tr('Nguồn')}
      </button>
      {open && (
        <section
          className="agent-context-popover"
          data-placement={popoverPos.placement}
          data-align={popoverPos.align}
          style={{ maxHeight: `${popoverPos.maxHeight}px` }}
          role="region"
          aria-label={tr('Ngân sách ngữ cảnh')}
        >
          <header className="agent-context-popover-head">
            <strong>{activeTab === 'usage' ? tr('Chi phí phiên') : tr('Phân rã ngân sách ngữ cảnh')}</strong>
            {(breakdown || onRequestBreakdown) && hasUsageSupport && (
              <div className="agent-context-tabs" role="tablist" aria-label={tr('Chế độ xem ngữ cảnh')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'budget'}
                  onClick={() => setTab('budget')}
                >
                  {tr('Nguồn')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'usage'}
                  onClick={() => {
                    setTab('usage')
                    onRequestUsageDetails?.()
                  }}
                >
                  {tr('Chi phí')}
                </button>
              </div>
            )}
            {activeTab === 'budget' && excludedIds.length > 0 && (
              <button
                type="button"
                className="link"
                onClick={() => {
                  setExcludedIds([])
                  onSimulateExclude?.([])
                }}
              >
                {tr('Khôi phục')}
              </button>
            )}
          </header>
          {activeTab === 'usage' ? (
            <div className="agent-context-usage-panel" role="region" aria-label={tr('Chi tiết chi phí phiên')}>
              {usageError && <p role="alert" className="error">{msgText(usageError)}</p>}
              {usageLoading && !usageDetails && <p role="status" className="muted">{tr('Đang tải chi tiết chi phí…')}</p>}
              {usageDetails && (
                <>
                  <div className="agent-context-metrics">
                    <span>{tr('Đầu vào: {n}', { n: formatNumber(usageDetails.total.inputTokens) })}</span>
                    <span>{tr('Đầu ra: {n}', { n: formatNumber(usageDetails.total.outputTokens) })}</span>
                    <span>{tr('Chi phí: {cost}', { cost: formatCostUsd(usageDetails.total.costUsd) })}</span>
                  </div>
                  <div className="agent-context-metrics">
                    <span>{tr('Cache đọc: {n}', { n: formatNumber(usageDetails.total.cacheReadTokens) })}</span>
                    <span>{tr('Cache ghi: {n}', { n: formatNumber(usageDetails.total.cacheWriteTokens) })}</span>
                    <span>{tr('Tỉ lệ cache: {pct}%', { pct: cacheHitPct })}</span>
                  </div>
                  {usageDetails.mostExpensiveTurnId && usageDetails.mostExpensiveTurnId !== 'session-total' && (
                    <p className="muted">
                      {tr('Lượt tốn nhất: {turnId}', { turnId: formatTurnLabel(usageDetails.mostExpensiveTurnId) })}
                    </p>
                  )}
                  {usageDetails.turns.length > 0 && (
                    <ul className="agent-context-layer-list">
                      {usageDetails.turns.map((turn) => (
                        <li key={turn.turnId} className="agent-context-layer-row">
                          <div className="agent-context-layer-head">
                            <strong className={turn.turnId === 'session-total' ? undefined : 'mono'}>
                              {formatTurnLabel(turn.turnId)}
                            </strong>
                            <span>{formatCostUsd(turn.costUsd)}</span>
                          </div>
                          <div className="muted">
                            {tr('{inTok} vào · {outTok} ra', {
                              inTok: formatNumber(turn.inputTokens),
                              outTok: formatNumber(turn.outputTokens)
                            })}
                            {turn.estimated ? ` · ${tr('ước lượng')}` : ''}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  {usageDetails.loopWarnings && usageDetails.loopWarnings.length > 0 && (
                    <div className="agent-context-warnings" role="status">
                      <strong>{tr('Cảnh báo lặp thao tác')}</strong>
                      <ul>
                        {usageDetails.loopWarnings.map((w) => (
                          <li key={`${w.toolName}:${w.normalizedInput}`}>
                            <code>{w.toolName}</code> ×{w.count}
                            {w.noProgress ? ` (${tr('không tiến triển')})` : ''}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {usageDetails.reductionSuggestions && usageDetails.reductionSuggestions.length > 0 && (
                    <ul className="agent-context-suggestions">
                      {usageDetails.reductionSuggestions.map((item) => (
                        <li key={item} className="muted">{item}</li>
                      ))}
                    </ul>
                  )}
                  {onAskUsageReview && (
                    <button type="button" className="link" onClick={onAskUsageReview}>
                      {tr('Hỏi Nex bước nào tốn nhất (@session.usage)')}
                    </button>
                  )}
                </>
              )}
            </div>
          ) : (
            <>
              {breakdownError && <p role="alert" className="error">{msgText(breakdownError)}</p>}
              {breakdownLoading && !breakdown && <p role="status" className="muted">{tr('Đang tính phân rã ngữ cảnh…')}</p>}
              {breakdown && (
                <>
                  <div className="agent-context-metrics">
                    <span>{tr('Thực đo: {n}', { n: formatNumber(simulated?.measuredTokens ?? breakdown.measuredTokens) })}</span>
                    <span>{tr('Ước tính: {n}', { n: formatNumber(simulated?.estimatedTokens ?? breakdown.estimatedTokens) })}</span>
                    <span>{tr('Khử trùng lặp: {n}', { n: formatNumber(breakdown.dedupedTokens) })}</span>
                  </div>
                  {simulated && simulated.deltaTokens > 0 && (
                    <p className="muted" role="status">
                      {tr('Mô phỏng giảm {delta} token (còn {total}) — chưa thay đổi phiên.', {
                        delta: formatNumber(simulated.deltaTokens),
                        total: formatNumber(simulated.totalTokens)
                      })}
                    </p>
                  )}
                  <ul className="agent-context-layer-list">
                    {breakdown.layers.map((layer) => (
                      <li key={layer.layer} className="agent-context-layer-row">
                        <div className="agent-context-layer-head">
                          <strong>{layerLabel(layer.layer)}</strong>
                          <span>
                            {layer.layer === 'instructions' && layer.hiddenInstructionRedacted ? (
                              <>
                                <span>{tr('Chỉ dẫn ẩn (không hiển thị)')}</span>
                                {layer.measuredTokens > 0 && (
                                  <span className="muted"> · {tr('{n} thực đo', { n: formatNumber(layer.measuredTokens) })}</span>
                                )}
                              </>
                            ) : layer.measuredTokens > 0 && layer.estimatedTokens === 0
                              ? tr('{n} thực đo', { n: formatNumber(layer.measuredTokens) })
                              : layer.measuredTokens > 0 && layer.estimatedTokens > 0
                                ? `${tr('{n} thực đo', { n: formatNumber(layer.measuredTokens) })} · ${tr('{n} ước tính', { n: formatNumber(layer.estimatedTokens) })}`
                                : tr('{n} ước tính', { n: formatNumber(layer.estimatedTokens) })}
                          </span>
                        </div>
                        {layer.sources.length > 0 && layer.layer !== 'instructions' && (
                          <ul className="agent-context-sources">
                            {layer.sources.map((src) => {
                              const checked = !src.excluded && !excludedSet.has(src.id)
                              return (
                                <li key={src.id} className="agent-context-source-item">
                                  <label>
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      disabled={src.deduped}
                                      aria-label={tr('Giữ nguồn {label}', { label: src.label })}
                                      onChange={() => toggleSource(src.id)}
                                    />
                                    <span className="mono" title={src.label}>{src.label}</span>
                                  </label>
                                  <span className="muted">
                                    {src.deduped ? tr('Trùng phạm vi') : `${formatNumber(src.tokens)} (${src.measurement === 'measured' ? tr('thực đo') : tr('ước tính')})`}
                                  </span>
                                </li>
                              )
                            })}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
        </section>
      )}
    </span>
  )
}
