import type { AgentMode, BranchPreviewResult, ForkPolicyMode } from '@nexgraph/contracts/agent-types'
import { useEffect, useId, useRef } from 'react'
import { tr } from '../../i18n/strings'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'

function formatBranchModeLabel(mode: AgentMode | null | undefined): string {
  if (mode === 'plan') return tr('Kế hoạch')
  if (mode === 'edit') return tr('Sửa')
  return tr('Hỏi')
}

function cleanBranchPreviewText(raw: string): string {
  return raw
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export interface BranchPreviewDialogProps {
  open: boolean
  preview: BranchPreviewResult | null
  mode?: AgentMode | null
  loading?: boolean
  busy?: boolean
  onChangeForkPolicy?: (policy: ForkPolicyMode) => void
  onConfirmFork: (policy: ForkPolicyMode) => void
  onConfirmRewind?: () => void
  onExplainWithNex?: (preview: BranchPreviewResult) => void
  onClose: () => void
}

/**
 * Hộp thoại xem trước rẽ nhánh & tua lại hội thoại (`K01`):
 * - Hiển thị tin cuối giữ lại, tin đầu bị bỏ khỏi nhánh, chính sách `initial` vs `asOf`.
 * - Cảnh báo rõ khi fork sống thiếu `history replay` (`zed@56fe3b83ad`).
 * - Khẳng định tách cứng khỏi tệp workspace trên đĩa (`workspaceFilesUntouched: true`).
 */
export function BranchPreviewDialog({
  open,
  preview,
  mode = 'ask',
  loading = false,
  busy = false,
  onChangeForkPolicy,
  onConfirmFork,
  onConfirmRewind,
  onExplainWithNex,
  onClose
}: BranchPreviewDialogProps) {
  const titleId = useId()
  const descId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const disabled = loading || busy

  useEscapeLayer(ESCAPE_PRIORITY.DIALOG, Boolean(open && preview), () => {
    if (!disabled) onClose()
  })

  useEffect(() => {
    if (!open || !preview) return
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialogRef.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = [...dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
        )]
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      if (prev?.isConnected) prev.focus()
    }
  }, [open, preview])

  if (!open || !preview) return null

  const activePolicy: ForkPolicyMode = preview.forkPolicy

  return (
    <div
      className="agent-branch-preview-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descId}
      onClick={(event) => {
        if (event.target === event.currentTarget && !disabled) onClose()
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 80,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        background: 'var(--overlay, rgba(0, 0, 0, 0.55))'
      }}
    >
      <div
        ref={dialogRef}
        className="agent-branch-preview-dialog"
        style={{
          background: 'var(--panel-raised, var(--color-surface))',
          color: 'var(--color-text)',
          border: '1px solid var(--color-border)',
          borderRadius: 10,
          boxShadow: 'var(--shadow, 0 18px 48px rgba(0, 0, 0, 0.45))',
          maxWidth: 560,
          width: 'calc(100% - 32px)',
          maxHeight: 'calc(100vh - 48px)',
          overflowY: 'auto',
          padding: 18,
          display: 'flex',
          flexDirection: 'column',
          gap: 12
        }}
      >
        <header
          className="agent-branch-preview-head"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}
        >
          <h3 id={titleId} style={{ margin: 0 }}>{tr('Xem trước rẽ nhánh & tua lại hội thoại')}</h3>
          <button
            type="button"
            className="agent-icon-button"
            aria-label={tr('Đóng xem trước nhánh')}
            disabled={disabled}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <p id={descId} className="muted small" style={{ margin: 0 }}>
          {tr('Tách nhánh hoặc tua lại chỉ thao tác trên lịch sử hội thoại và bản sao phiên. Tệp workspace trên đĩa không bị sửa hoặc hoàn tác.')}
        </p>

        <div
          className="agent-branch-preview-safety"
          role="status"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'baseline',
            gap: 6,
            padding: '10px 12px',
            borderRadius: 8,
            border: '1px solid var(--color-border, rgba(255, 255, 255, 0.14))'
          }}
        >
          <strong>{tr('Bảo toàn tệp trên đĩa')}</strong>
          <span>
            {mode === 'edit'
              ? tr('Chế độ Sửa: thao tác này không đụng tệp workspace; khôi phục mã nguồn phải đi qua cổng duyệt checkpoint riêng.')
              : tr('Chế độ chỉ đọc ({mode}): không thể khôi phục hoặc sửa tệp workspace trên đĩa.', { mode: formatBranchModeLabel(mode) })}
          </span>
        </div>

        {preview.missingHistoryReplay && (
          <div
            className="agent-branch-preview-warning"
            role="alert"
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              padding: '10px 12px',
              borderRadius: 8,
              border: '1px solid var(--amber, #f59e0b)'
            }}
          >
            <strong>{tr('Cảnh báo: fork sống thiếu history replay')}</strong>
            <span>
              {tr('Phiên runtime hiện tại không có đủ bản phát lại lịch sử đầy đủ; nhánh mới chỉ tiếp tục với phần lịch sử cục bộ đã giữ lại.')}
            </span>
          </div>
        )}

        <fieldset
          className="agent-branch-policy-group"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: '10px 12px',
            margin: 0,
            borderRadius: 8,
            border: '1px solid var(--color-border, rgba(255, 255, 255, 0.14))'
          }}
        >
          <legend>{tr('Chính sách dữ liệu phụ khi rẽ nhánh')}</legend>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="radio"
              name="fork-policy"
              value="asOf"
              checked={activePolicy === 'asOf'}
              disabled={disabled}
              onChange={() => onChangeForkPolicy?.('asOf')}
            />
            <span>{tr('Tại thời điểm mốc — giữ thống kê token và nhật ký hoạt động tới mốc rẽ')}</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="radio"
              name="fork-policy"
              value="initial"
              checked={activePolicy === 'initial'}
              disabled={disabled}
              onChange={() => onChangeForkPolicy?.('initial')}
            />
            <span>{tr('Khởi tạo sạch — đặt lại bộ đếm phụ, chỉ giữ mạch tin nhắn')}</span>
          </label>
        </fieldset>

        <div
          className="agent-branch-preview-summary"
          style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
        >
          <div>
            <strong>{tr('Tin giữ lại ({count})', { count: preview.keptCount })}</strong>
            <p
              style={{
                margin: '4px 0 0',
                fontSize: 12.5,
                lineHeight: 1.5,
                wordBreak: 'normal',
                overflowWrap: 'break-word',
                whiteSpace: 'normal'
              }}
            >
              {preview.lastKeptMessageId
                ? `${tr('Tin cuối giữ lại')}: ${cleanBranchPreviewText(preview.lastKeptPreview ?? preview.lastKeptMessageId)}`
                : tr('Không giữ tin nào trước mốc đã chọn')}
            </p>
          </div>
          <div>
            <strong>{tr('Tin sẽ bỏ khỏi nhánh ({count})', { count: preview.droppedCount })}</strong>
            <p
              style={{
                margin: '4px 0 0',
                fontSize: 12.5,
                lineHeight: 1.5,
                wordBreak: 'normal',
                overflowWrap: 'break-word',
                whiteSpace: 'normal'
              }}
            >
              {preview.firstDroppedMessageId
                ? `${tr('Tin đầu bị bỏ')}: ${cleanBranchPreviewText(preview.firstDroppedPreview ?? preview.firstDroppedMessageId)}`
                : tr('Không có tin nào bị bỏ')}
            </p>
          </div>
        </div>

        <footer
          className="agent-branch-preview-actions"
          style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}
        >
          {onExplainWithNex && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => onExplainWithNex(preview)}
            >
              {tr('Hỏi Nex (@session.branch_preview)')}
            </button>
          )}
          {onConfirmRewind && preview.lastKeptMessageId && (
            <button
              type="button"
              disabled={disabled}
              onClick={onConfirmRewind}
            >
              {tr('Tua lại hội thoại (không sửa tệp)')}
            </button>
          )}
          <button
            type="button"
            className="primary"
            disabled={disabled}
            onClick={() => onConfirmFork(activePolicy)}
          >
            {tr('Tạo nhánh từ mốc này')}
          </button>
          <button type="button" disabled={disabled} onClick={onClose}>
            {tr('Hủy')}
          </button>
        </footer>
      </div>
    </div>
  )
}
