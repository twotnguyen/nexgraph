import { useMemo, useState } from 'react'
import type { AgentContextUsage, ContextBudgetBreakdown, ContextLayerKey } from '@nexgraph/contracts/agent-types'
import { formatNumber } from '../../shared/lib/locale'
import { msgText, type Message } from '../../shared/lib/messages'
import { tr } from '../../i18n/strings'
import './ContextRing.css'

// Ngưỡng cảnh báo như vòng context của Wu: từ 75% vàng, từ 90% đỏ.
const WARNING = 0.75
const DANGER = 0.9
export type ContextLevel = 'normal' | 'warning' | 'danger'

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

/** Vòng nhỏ % ngữ cảnh đã dùng của phiên; hỗ trợ mở bảng phân rã 8 lớp & mô phỏng loại trừ nguồn (J04). */
export function ContextRing({
  context,
  onSimulateExclude,
  onRequestBreakdown,
  breakdownLoading = false,
  breakdownError = null
}: {
  context: AgentContextUsage | null | undefined
  onSimulateExclude?: (excludedIds: string[]) => void
  onRequestBreakdown?: () => void
  breakdownLoading?: boolean
  breakdownError?: Message | null
}) {
  const [open, setOpen] = useState(false)
  const [excludedIds, setExcludedIds] = useState<string[]>([])

  const excludedSet = useMemo(() => new Set(excludedIds), [excludedIds])
  const breakdown = context?.breakdown
  const simulated = useMemo(
    () => (breakdown ? simulateLocalExclusion(breakdown, excludedSet) : null),
    [breakdown, excludedSet]
  )

  const fraction = contextFraction(context)
  if (!context || fraction === null) return null
  const tip = contextTooltip(context)

  const ring = (
    <span className="agent-context" data-level={contextLevel(fraction)} role="img" aria-label={tr('Ngữ cảnh đã dùng: {tip}', { tip })} title={tip}>
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <circle className="agent-context-track" cx="8" cy="8" r={RADIUS} />
        <circle className="agent-context-arc" cx="8" cy="8" r={RADIUS} strokeDasharray={CIRCUMFERENCE} strokeDashoffset={CIRCUMFERENCE * (1 - Math.min(1, fraction))} transform="rotate(-90 8 8)" />
      </svg>
      <span aria-hidden="true">{Math.round(fraction * 100)}%</span>
    </span>
  )

  if (!breakdown && !onRequestBreakdown) return ring

  const toggleSource = (id: string) => {
    const next = excludedSet.has(id) ? excludedIds.filter((item) => item !== id) : [...excludedIds, id]
    setExcludedIds(next)
    onSimulateExclude?.(next)
  }

  return (
    <span className="agent-context-wrap">
      {ring}
      <button
        type="button"
        className="agent-context-details-btn"
        aria-expanded={open}
        aria-label={tr('Phân rã ngân sách ngữ cảnh')}
        onClick={() => {
          setOpen((cur) => {
            const next = !cur
            if (next && !breakdown) onRequestBreakdown?.()
            return next
          })
        }}
      >
        {open ? tr('Ẩn nguồn') : tr('Nguồn')}
      </button>
      {open && (
        <section className="agent-context-popover" role="region" aria-label={tr('Ngân sách ngữ cảnh')}>
          <header className="agent-context-popover-head">
            <strong>{tr('Phân rã ngân sách ngữ cảnh')}</strong>
            {excludedIds.length > 0 && (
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
                        {layer.layer === 'instructions' && layer.hiddenInstructionRedacted
                          ? tr('Chỉ dẫn ẩn (không hiển thị)')
                          : layer.measuredTokens > 0 && layer.estimatedTokens === 0
                            ? tr('{n} thực đo', { n: formatNumber(layer.measuredTokens) })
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
        </section>
      )}
    </span>
  )
}
