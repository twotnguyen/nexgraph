import type { CompactionPreviewResult, CompactionThresholds } from '@nexgraph/contracts/agent-types'
import { tr } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import './CompactionCard.css'

export interface CompactionCardProps {
  preview: CompactionPreviewResult | null
  thresholds?: CompactionThresholds | null
  loading?: boolean
  onPreview?: () => void
  onConfirmCompact?: () => void
  onCancel?: () => void
  onAttachForNex?: (preview: CompactionPreviewResult) => void
}

function statusLabel(status: CompactionPreviewResult['status']): string {
  switch (status) {
    case 'idle': return tr('Sẵn sàng xem trước')
    case 'running': return tr('Đang nén ngữ cảnh…')
    case 'completed': return tr('Đã nén trên bản sao')
    case 'failed': return tr('Nén thất bại · giữ nguyên lịch sử gốc')
    case 'cancelled': return tr('Đã huỷ · giữ nguyên lịch sử gốc')
  }
}

function uniqueKeys(items: readonly string[]): Array<{ key: string; value: string }> {
  const counts = new Map<string, number>()
  return items.map((value) => {
    const seq = (counts.get(value) ?? 0) + 1
    counts.set(value, seq)
    return { key: `${value}#${seq}`, value }
  })
}

/**
 * Thẻ Nén ngữ cảnh (`K10` / `@context.compaction`):
 * hiển thị trạng thái nén 2 ngưỡng trên bản sao, số tin giữ/lược, nguồn bị thu hồi đã loại và neo cần kiểm lại.
 */
export function CompactionCard({
  preview,
  thresholds = null,
  loading = false,
  onPreview,
  onConfirmCompact,
  onCancel,
  onAttachForNex
}: CompactionCardProps) {
  if (!preview && !onPreview) return null

  const status = preview?.status ?? 'idle'
  const isRunning = loading || status === 'running'

  return (
    <section className="agent-compaction-card" role="region" aria-label={tr('Nén ngữ cảnh')}>
      <header className="agent-compaction-head">
        <strong>{tr('Nén ngữ cảnh')}</strong>
        <span className="agent-compaction-status" data-status={status} role="status">
          {isRunning ? tr('Đang nén ngữ cảnh…') : statusLabel(status)}
        </span>
      </header>

      {thresholds && (
        <div className="agent-compaction-thresholds muted">
          <span>{tr('Ngưỡng dự trữ đồng bộ: {n}', { n: formatNumber(thresholds.reserveTokens) })}</span>
          <span>{tr('Ngưỡng nén nền: {n}', { n: formatNumber(thresholds.backgroundTokens) })}</span>
        </div>
      )}

      {preview?.error && (
        <p role="alert" className="error">
          {preview.error}
        </p>
      )}

      {preview && (
        <div className="agent-compaction-body">
          <div className="agent-compaction-counts">
            <span className="agent-compaction-count-pill">
              {tr('Tin giữ lại: {n}', { n: formatNumber(preview.retainedMessageCount) })}
            </span>
            <span className="agent-compaction-count-pill">
              {tr('Tin đã lược: {n}', { n: formatNumber(preview.droppedMessageCount) })}
            </span>
          </div>

          {preview.goalSummary && (
            <div className="agent-compaction-goal">
              <strong>{tr('Mục tiêu')}</strong>
              <p>{preview.goalSummary}</p>
            </div>
          )}

          {preview.remainingTasks.length > 0 && (
            <div className="agent-compaction-section">
              <strong>{tr('Việc còn lại')}</strong>
              <ul>
                {uniqueKeys(preview.remainingTasks).map(({ key, value }) => (
                  <li key={key}>{value}</li>
                ))}
              </ul>
            </div>
          )}

          {preview.sharedAnchors.length > 0 && (
            <div className="agent-compaction-section">
              <strong>{tr('Neo chia sẻ')}</strong>
              <ul>
                {uniqueKeys(preview.sharedAnchors).map(({ key, value }) => (
                  <li key={key} className="mono">{value}</li>
                ))}
              </ul>
            </div>
          )}

          {preview.revokedSourcesExcluded.length > 0 && (
            <div className="agent-compaction-section" role="status">
              <strong>{tr('Nguồn bị thu hồi đã loại bỏ')}</strong>
              <ul>
                {uniqueKeys(preview.revokedSourcesExcluded).map(({ key, value }) => (
                  <li key={key} className="mono">{value}</li>
                ))}
              </ul>
            </div>
          )}

          {preview.recheckAnchors.length > 0 && (
            <div className="agent-compaction-section">
              <strong>{tr('Neo cần kiểm lại')}</strong>
              <ul>
                {uniqueKeys(preview.recheckAnchors).map(({ key, value }) => (
                  <li key={key} className="mono">{value}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <footer className="agent-compaction-actions">
        {onPreview && (
          <button type="button" disabled={isRunning} onClick={onPreview}>
            {tr('Xem trước nén')}
          </button>
        )}
        {onConfirmCompact && preview && preview.status !== 'failed' && preview.status !== 'cancelled' && (
          <button type="button" className="primary" disabled={isRunning} onClick={onConfirmCompact}>
            {tr('Áp dụng bản nén')}
          </button>
        )}
        {onCancel && isRunning && (
          <button type="button" onClick={onCancel}>
            {tr('Huỷ nén')}
          </button>
        )}
        {onAttachForNex && preview && preview.status === 'completed' && (
          <button type="button" onClick={() => onAttachForNex(preview)}>
            {tr('Đính kèm @context.compaction')}
          </button>
        )}
      </footer>
    </section>
  )
}
