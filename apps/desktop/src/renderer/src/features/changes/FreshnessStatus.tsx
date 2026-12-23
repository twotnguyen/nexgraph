import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GraphFreshness } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { formatDate, formatNumber } from '../../shared/lib/locale'
import { msgText, type Message } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'
import './freshness-status.css'

export interface FreshnessStatusProps {
  freshness: GraphFreshness | null
  lastIndexedFallback?: number | null
  refreshing?: boolean
  refreshError?: Message | null
  compact?: boolean
  onRefresh?: () => void | Promise<void>
  onReindex?: () => void
  onOpenCode?: (file: string, line?: number) => void
}

export function formatStaleReason(reason: string): string {
  const key = reason.trim().toLowerCase()
  if (key === 'uncommitted_edits' || key === 'working_tree' || key === 'disk_changes' || key === 'files_changed') {
    return tr('Có thay đổi chưa lập chỉ mục trên đĩa')
  }
  if (key === 'head_moved' || key === 'commit_changed' || key === 'git_head_moved') {
    return tr('HEAD Git đã dịch chuyển sang commit mới')
  }
  if (
    key === 'resolution_config' ||
    key === 'resolution_config_changed' ||
    key === 'resolution_inputs' ||
    key === 'resolution_inputs_changed' ||
    key === 'config_changed'
  ) {
    return tr('Cấu hình phân giải (tsconfig / pyproject / .graphifyrc) đã thay đổi')
  }
  if (key === 'pipeline_mismatch') {
    return tr('Chế độ lập chỉ mục đã thay đổi so với đồ thị hiện có')
  }
  return tr(reason)
}

export function collectStaleReasons(freshness: GraphFreshness): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (label: string) => {
    if (!label || seen.has(label)) return
    seen.add(label)
    out.push(label)
  }
  for (const r of freshness.stale_reasons ?? []) {
    push(formatStaleReason(r))
  }
  if (freshness.resolution_config_changed) {
    push(formatStaleReason('resolution_config_changed'))
  }
  if (freshness.pipeline_mismatch) {
    push(formatStaleReason('pipeline_mismatch'))
  }
  if (freshness.head_commit && freshness.index_commit && freshness.head_commit !== freshness.index_commit) {
    push(formatStaleReason('head_moved'))
  }
  if ((freshness.changed_files ?? 0) > 0) {
    push(formatStaleReason('uncommitted_edits'))
  }
  return out
}

export function FreshnessStatus({
  freshness,
  lastIndexedFallback = null,
  refreshing = false,
  refreshError = null,
  compact = false,
  onRefresh,
  onReindex,
  onOpenCode
}: FreshnessStatusProps) {
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  const reasons = useMemo(() => (freshness ? collectStaleReasons(freshness) : []), [freshness])

  const close = useCallback((restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const viewportW = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024
    const viewportH = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 768
    const width = popoverRef.current?.offsetWidth || 320
    const height = popoverRef.current?.offsetHeight || 240
    const left = Math.max(8, Math.min(rect.left, Math.max(8, viewportW - width - 8)))
    const fitsBelow = rect.bottom + 6 + height <= viewportH - 8
    const top = fitsBelow ? rect.bottom + 6 : Math.max(8, rect.top - height - 6)
    setCoords({ top, left })
  }, [])

  useLayoutEffect(() => {
    void freshness
    void refreshing
    void refreshError
    if (open) updatePosition()
  }, [open, updatePosition, freshness, refreshing, refreshError])

  useEffect(() => {
    if (!open) return
    const onOutside = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return
      close(false)
    }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        close(true)
      }
    }
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    document.addEventListener('pointerdown', onOutside)
    document.addEventListener('keydown', onEscape)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
      document.removeEventListener('pointerdown', onOutside)
      document.removeEventListener('keydown', onEscape)
    }
  }, [open, close, updatePosition])

  if (!freshness) return null

  const state = freshness.stale ? 'stale' : freshness.changed_files === null ? 'unknown' : 'fresh'
  const indexedAt = freshness.indexed_at ?? lastIndexedFallback
  const formattedTime = indexedAt != null ? formatDate(indexedAt * 1000) : null
  const changedPaths = freshness.changed_file_paths ?? []
  const changedCount = freshness.changed_files

  const badgeLabel =
    state === 'stale'
      ? tr('Đồ thị đã cũ')
      : state === 'unknown'
        ? tr('Chưa rõ độ mới')
        : tr('Đồ thị đồng bộ')

  const handleRefreshAction = () => {
    if (onRefresh) void onRefresh()
    else if (onReindex) onReindex()
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`freshness-pill${compact ? ' is-compact' : ''}`}
        data-state={state}
        data-refreshing={refreshing ? 'true' : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={
          refreshing ? `${badgeLabel} · ${tr('Đang quét lại…')}` : badgeLabel
        }
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name={state === 'fresh' ? 'check' : 'refresh'} size={12} />
        <span>{badgeLabel}</span>
        {refreshing && <span className="freshness-pill-busy">{tr('Đang quét lại…')}</span>}
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={tr('Chi tiết độ mới của đồ thị')}
            className="freshness-popover"
            style={{ top: `${coords.top}px`, left: `${coords.left}px` }}
          >
            <div className="freshness-popover-head">
              <strong className="freshness-popover-title" data-state={state}>
                {badgeLabel}
              </strong>
              <button
                type="button"
                className="freshness-popover-close"
                aria-label={tr('Đóng')}
                onClick={() => close(true)}
              >
                ×
              </button>
            </div>

            <dl className="freshness-meta">
              <dt>{tr('Lần lập chỉ mục')}</dt>
              <dd>{formattedTime ?? tr('Chưa rõ thời điểm')}</dd>
              {(freshness.index_commit || freshness.head_commit) && (
                <>
                  <dt>Commit</dt>
                  <dd className="mono">
                    {freshness.index_commit ? freshness.index_commit.slice(0, 7) : '—'}
                    {freshness.head_commit ? ` → HEAD ${freshness.head_commit.slice(0, 7)}` : ''}
                  </dd>
                </>
              )}
            </dl>

            {reasons.length > 0 && (
              <div className="freshness-section">
                <div className="freshness-section-title">{tr('Nguyên nhân')}</div>
                <ul className="freshness-reasons">
                  {reasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              </div>
            )}

            {(changedPaths.length > 0 || (changedCount != null && changedCount > 0)) && (
              <div className="freshness-section">
                <div className="freshness-section-title">
                  {tr('Tệp thay đổi ({n})', {
                    n: formatNumber(changedPaths.length > 0 ? changedPaths.length : (changedCount ?? 0))
                  })}
                </div>
                {changedPaths.length > 0 ? (
                  <ul className="freshness-files">
                    {changedPaths.map((filePath) => (
                      <li key={filePath}>
                        {onOpenCode ? (
                          <button
                            type="button"
                            className="freshness-file-btn mono"
                            title={filePath}
                            onClick={() => {
                              onOpenCode(filePath, 1)
                              close(false)
                            }}
                          >
                            {filePath}
                          </button>
                        ) : (
                          <span className="mono">{filePath}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="freshness-hint">
                    {tr('{n} tệp đã thay đổi kể từ lần lập chỉ mục trước.', {
                      n: formatNumber(changedCount ?? 0)
                    })}
                  </p>
                )}
              </div>
            )}

            {refreshError && (
              <p role="alert" className="freshness-error">
                {msgText(refreshError)}
              </p>
            )}

            {(onRefresh || onReindex) && (
              <div className="freshness-actions">
                <button
                  type="button"
                  className="freshness-refresh-btn"
                  disabled={refreshing}
                  onClick={handleRefreshAction}
                >
                  <Icon name="refresh" size={12} />
                  <span>{refreshing ? tr('Đang quét lại…') : tr('Quét lại / Làm mới')}</span>
                </button>
                {onRefresh && onReindex && (
                  <button
                    type="button"
                    className="freshness-reindex-btn"
                    disabled={refreshing}
                    onClick={() => {
                      close(false)
                      onReindex()
                    }}
                  >
                    {tr('Index lại toàn bộ')}
                  </button>
                )}
              </div>
            )}
          </div>,
          document.body
        )}
    </>
  )
}
