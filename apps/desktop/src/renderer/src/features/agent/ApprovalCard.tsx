import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ApprovalRequest,
  FileApprovalRequest,
  HunkRollbackPreview as HunkRollbackPreviewType,
  HunkRollbackPreviewItem,
  HunkRollbackResult
} from '@nexgraph/contracts/agent-types'
import { escapeDisplayIdentifier, scrubPromptWhitespace } from '@nexgraph/contracts/text-sanitize'
import { createDiffEditor, languageFor } from '../editor/monaco'
import { tr, vi } from '../../i18n/strings'
import { eventToStroke, resolveKeyContext, resolvePlatformKey } from '../../shared/lib/commands'
import { HunkRollbackPreview } from './HunkRollbackPreview'
import './approval-card.css'

export interface RejectedApprovalInfo {
  reason?: string
  feedback?: string
  requestId?: string
}

interface Props {
  request: ApprovalRequest
  disabled?: boolean
  reason?: string
  revision?: string
  staleWarning?: string
  rejectedState?: RejectedApprovalInfo | null
  hunkRollbackPreview?: HunkRollbackPreviewType | null
  hunkRollbackResult?: HunkRollbackResult | null
  selectedHunkIds?: string[]
  hunkRollbackBusy?: boolean
  hunkRollbackError?: string | null
  onToggleHunkSelection?: (hunkId: string, selected: boolean) => void
  onSelectHunkGroup?: (groupId: string, selected: boolean) => void
  onSelectAllHunks?: (selected: boolean) => void
  onApplyHunkRollback?: (selectedHunkIds: string[]) => void
  onInspectHunk?: (item: HunkRollbackPreviewItem) => void
  onDecide: (allow: boolean, feedback?: string) => void
  onRejectWithFeedback?: (feedback: string) => void
  onReopen?: () => void
  onInspect?: (request: FileApprovalRequest) => void
}

const isFile = (request: ApprovalRequest): request is FileApprovalRequest => request.tool === 'edit' || request.tool === 'write'

function hasHiddenChars(value: string): boolean {
  return Boolean(value) && escapeDisplayIdentifier(value) !== value
}

function hasHiddenCharsInBody(value: string): boolean {
  if (!value) return false
  // Nội dung tệp nhiều dòng hợp lệ luôn có \n, \r, \t; chỉ cảnh báo Bidi, zero-width, C0 khác, C1 hoặc variation selector.
  const withoutNormalWhitespace = value.replace(/[\t\r\n]/g, '')
  return escapeDisplayIdentifier(withoutNormalWhitespace) !== withoutNormalWhitespace
}

function hasExcessBlankLines(value: string): boolean {
  return /\n{4,}/.test(value.replace(/\r\n?/g, '\n'))
}

function summarizeFileHunk(before: string, after: string): { header: string; additions: number; deletions: number } | null {
  if (before === after) return null
  const aLines = before.replace(/\r\n/g, '\n').split('\n')
  const bLines = after.replace(/\r\n/g, '\n').split('\n')
  let prefix = 0
  while (prefix < aLines.length && prefix < bLines.length && aLines[prefix] === bLines[prefix]) prefix++
  let aEnd = aLines.length - 1
  let bEnd = bLines.length - 1
  while (aEnd >= prefix && bEnd >= prefix && aLines[aEnd] === bLines[bEnd]) {
    aEnd--
    bEnd--
  }
  const deletions = Math.max(0, aEnd - prefix + 1)
  const additions = Math.max(0, bEnd - prefix + 1)
  const start = prefix + 1
  return {
    header: `@@ -${start},${deletions} +${start},${additions} @@`,
    additions,
    deletions
  }
}

function detectCommandOperators(commandText: string): string[] {
  const found: string[] = []
  if (/&&|\|\||;/.test(commandText)) found.push(tr('nối lệnh'))
  if (/\$\(|`/.test(commandText)) found.push(tr('lệnh con'))
  if (/\|/.test(commandText)) found.push('pipe')
  if (/>>?/.test(commandText)) found.push(tr('chuyển hướng tệp'))
  return found
}

function titleOf(request: ApprovalRequest): string {
  switch (request.tool) {
    case 'command': return tr('Chạy lệnh trong dự án')
    case 'webfetch': return tr('Mở trang web')
    case 'websearch': return tr('Tìm trên web')
    case 'write': return vi.agent.writePath(request.path)
    case 'edit': return vi.agent.editPath(request.path)
  }
}

function approveLabel(request: ApprovalRequest): string {
  if (request.tool === 'command') return tr('Cho phép chạy')
  if (request.tool === 'webfetch' || request.tool === 'websearch') return tr('Cho phép')
  return vi.agent.approve
}

/** Mỗi thẻ cho duyệt một thao tác: diff chỉ đọc của một tệp, một lệnh, hoặc một URL/câu tìm web. */
export function ApprovalCard({
  request,
  disabled,
  reason,
  revision,
  staleWarning,
  rejectedState,
  hunkRollbackPreview,
  hunkRollbackResult,
  selectedHunkIds,
  hunkRollbackBusy,
  hunkRollbackError,
  onToggleHunkSelection,
  onSelectHunkGroup,
  onSelectAllHunks,
  onApplyHunkRollback,
  onInspectHunk,
  onDecide,
  onRejectWithFeedback,
  onReopen,
  onInspect
}: Props) {
  const host = useRef<HTMLDivElement>(null)
  const feedbackRef = useRef<HTMLTextAreaElement>(null)
  const focusFeedbackPending = useRef(false)
  const [trackedId, setTrackedId] = useState(request.id)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [feedbackText, setFeedbackText] = useState('')
  if (trackedId !== request.id) {
    setTrackedId(request.id)
    setFeedbackOpen(false)
    setFeedbackText('')
  }
  const title = titleOf(request)

  useEffect(() => {
    if (feedbackOpen && focusFeedbackPending.current) {
      focusFeedbackPending.current = false
      feedbackRef.current?.focus()
    }
  }, [feedbackOpen])

  const inspection = useMemo(() => {
    if (isFile(request)) {
      const pathHidden = hasHiddenChars(request.path)
      const bodyHidden = hasHiddenCharsInBody(request.before) || hasHiddenCharsInBody(request.after)
      const excessBlanks = hasExcessBlankLines(request.before) || hasExcessBlankLines(request.after)
      const hunk = summarizeFileHunk(request.before, request.after)
      return {
        hiddenWarning: pathHidden || bodyHidden,
        escapedLabel: pathHidden ? escapeDisplayIdentifier(request.path) : undefined,
        excessBlanks,
        hunk,
        commandText: '',
        operators: [] as string[]
      }
    }
    if (request.tool === 'command') {
      const rawCommandText = [request.executable, ...request.args.map((arg) => JSON.stringify(arg))].join(' ')
      const hidden = hasHiddenChars(request.executable) || hasHiddenChars(request.cwd) || request.args.some(hasHiddenChars)
      const excessBlanks = request.args.some(hasExcessBlankLines)
      return {
        hiddenWarning: hidden,
        escapedLabel: hidden ? escapeDisplayIdentifier(rawCommandText) : undefined,
        excessBlanks,
        hunk: null,
        commandText: excessBlanks ? scrubPromptWhitespace(rawCommandText) : rawCommandText,
        operators: detectCommandOperators(rawCommandText)
      }
    }
    const hidden = hasHiddenChars(request.target)
    const excessBlanks = hasExcessBlankLines(request.target)
    return {
      hiddenWarning: hidden,
      escapedLabel: hidden ? escapeDisplayIdentifier(request.target) : undefined,
      excessBlanks,
      hunk: null,
      commandText: excessBlanks ? scrubPromptWhitespace(request.target) : request.target,
      operators: [] as string[]
    }
  }, [request])

  useEffect(() => {
    if (!host.current || !isFile(request)) return
    const diff = createDiffEditor(host.current, {
      before: request.before, after: request.after, language: languageFor(request.path), compact: true
    })
    return () => diff.dispose()
  }, [request])

  const submitFeedback = () => {
    const cleaned = scrubPromptWhitespace(feedbackText)
    if (!cleaned) {
      onDecide(false)
      return
    }
    if (onRejectWithFeedback) onRejectWithFeedback(cleaned)
    else onDecide(false, cleaned)
    setFeedbackOpen(false)
    setFeedbackText('')
  }

  const handleCardKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || rejectedState) return
    const ctx = resolveKeyContext(event.target)
    if (ctx.inputFocus || ctx.dialogOpen) return
    const stroke = eventToStroke(event)
    if (!stroke) return
    const diffStroke = resolvePlatformKey({ win: 'alt+d', mac: 'ctrl+alt+d' })
    const feedbackStroke = resolvePlatformKey({ win: 'alt+r', mac: 'ctrl+alt+r' })
    if (stroke === diffStroke && isFile(request) && onInspect) {
      event.preventDefault()
      event.stopPropagation()
      onInspect(request)
      return
    }
    if (stroke === feedbackStroke && !disabled) {
      event.preventDefault()
      event.stopPropagation()
      if (feedbackOpen) {
        feedbackRef.current?.focus()
      } else {
        focusFeedbackPending.current = true
        setFeedbackOpen(true)
      }
    }
  }

  return (
    <div
      className={rejectedState ? 'approval approval-rejected-card' : 'approval'}
      data-approval-state={rejectedState ? 'rejected' : 'pending'}
      role="group"
      aria-label={title}
      tabIndex={-1}
      onKeyDown={handleCardKeyDown}
    >
      <div className="approval-head">
        <p className="mono" title={title}>{title}</p>
        {isFile(request) && onInspect && (
          <button type="button" className="approval-inspect" onClick={() => onInspect(request)}>{tr('Xem diff ở giữa')}</button>
        )}
      </div>

      {(reason || revision || inspection.hunk || inspection.operators.length > 0) && (
        <div className="approval-meta">
          {reason && <span>{reason}</span>}
          {revision && <span className="approval-badge" title={revision}>{tr('Phiên bản: {rev}', { rev: revision.slice(0, 12) })}</span>}
          {inspection.hunk && (
            <span className="approval-badge">{`${inspection.hunk.header} (+${inspection.hunk.additions}/-${inspection.hunk.deletions})`}</span>
          )}
          {inspection.operators.length > 0 && (
            <span className="approval-badge">{tr('Tác động: {ops}', { ops: inspection.operators.join(', ') })}</span>
          )}
        </div>
      )}

      {staleWarning && (
        <p className="approval-warning" role="alert">{staleWarning}</p>
      )}

      {inspection.hiddenWarning && (
        <div className="approval-warning" role="alert">
          <span>{tr('Cảnh báo: phát hiện ký tự điều hướng Bidi hoặc ký tự vô hình.')}</span>
          {inspection.escapedLabel && (
            <code className="approval-escaped" data-testid="approval-escaped-text">{inspection.escapedLabel}</code>
          )}
        </div>
      )}

      {inspection.excessBlanks && (
        <p className="approval-warning" role="status">
          {tr('Cảnh báo: phát hiện khối dòng trống thừa có thể che nội dung bên dưới.')}
        </p>
      )}

      {rejectedState ? (
        <div className="approval-rejected" role="status">
          <div>
            <strong>{tr('Đã từ chối')}</strong>
            {rejectedState.reason && <span> · {rejectedState.reason}</span>}
            {rejectedState.feedback && <div className="muted">{tr('Góp ý: {text}', { text: rejectedState.feedback })}</div>}
          </div>
          {onReopen && (
            <button type="button" disabled={disabled} onClick={onReopen}>{tr('Mở lại để xét')}</button>
          )}
        </div>
      ) : (
        <>
          <div className="approval-scroll">
            {request.tool === 'command' ? (
              <div className="approval-command">
                <pre><code>{inspection.commandText}</code></pre>
                <dl>
                  <dt>{tr('Thư mục chạy')}</dt><dd><code>{escapeDisplayIdentifier(request.cwd)}</code></dd>
                  <dt>{tr('Thời gian tối đa')}</dt><dd>{tr('{seconds} giây', { seconds: Math.ceil(request.timeoutMs / 1000) })}</dd>
                </dl>
              </div>
            ) : request.tool === 'webfetch' || request.tool === 'websearch' ? (
              // Văn bản thuần, không phải link: người dùng đọc kỹ URL/câu tìm trước khi cho dữ liệu đi ra ngoài.
              <div className="approval-command"><pre><code>{inspection.commandText}</code></pre></div>
            ) : <div ref={host} className="approval-diff" />}
          </div>

          {hunkRollbackPreview && (
            <HunkRollbackPreview
              preview={hunkRollbackPreview}
              result={hunkRollbackResult}
              selectedHunkIds={selectedHunkIds}
              disabled={disabled}
              busy={hunkRollbackBusy}
              error={hunkRollbackError}
              onToggleHunk={onToggleHunkSelection}
              onSelectGroup={onSelectHunkGroup}
              onSelectAll={onSelectAllHunks}
              onApplyRollback={onApplyHunkRollback}
              onInspectHunk={onInspectHunk}
            />
          )}

          {feedbackOpen && (
            <div className="approval-feedback-form">
              <textarea
                ref={feedbackRef}
                aria-label={tr('Góp ý khi từ chối')}
                placeholder={tr('Nhập góp ý để Nex sửa kế hoạch…')}
                value={feedbackText}
                disabled={disabled}
                onChange={(event) => setFeedbackText(event.target.value)}
              />
              <div className="row approval-actions">
                <button type="button" disabled={disabled} onClick={submitFeedback}>{tr('Gửi góp ý & từ chối')}</button>
                <button type="button" disabled={disabled} onClick={() => { setFeedbackOpen(false); setFeedbackText('') }}>{tr('Hủy góp ý')}</button>
              </div>
            </div>
          )}

          <div className="row approval-actions">
            <button type="button" className="primary" disabled={disabled || Boolean(staleWarning)} onClick={() => onDecide(true)}>{approveLabel(request)}</button>
            <button type="button" disabled={disabled} onClick={() => onDecide(false)}>{vi.agent.reject}</button>
            <button type="button" disabled={disabled} onClick={() => setFeedbackOpen((open) => !open)}>{tr('Góp ý')}</button>
          </div>
        </>
      )}
    </div>
  )
}
