import type { VerificationReport } from '@nexgraph/contracts/graph-types'
import type {
  VerifyCallerSnapshot,
  VerifyChanges,
  VerifyHunkRef,
  VerifySignatureDiffItem,
  VerifyTaintDelta
} from '@nexgraph/contracts/m4-review'
import { useCallback, useEffect, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { breakablePath } from '../../shared/ui/ViewShell'

export interface VerifyCardProps {
  projectId: string
  /** Tăng số này để kích hoạt chạy kiểm chứng từ Command Palette (`graph.verify`). */
  verifyRequest?: number
  onOpenNode?: (nodeId: string) => void
  onOpenCode?: (file: string, line?: number) => void
  onOpenFile?: (file: string, line?: number) => void
  onOpenHunk?: (hunk: VerifyHunkRef) => void
  onOpenDocDrift?: () => void
  onRunTargetedTests?: () => void
}

const VERIFY_CARD_CSS = `
.verify-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
  overflow-x: hidden;
  word-break: normal;
}

.verify-card .verify-layer {
  min-width: 0;
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
}

.verify-card .verify-layer-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

.verify-card .verify-layer-head > b,
.verify-card .verify-layer-head > span {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.verify-card .verify-status-pill {
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: center;
}

.verify-card ul {
  min-width: 0;
  max-width: 100%;
}

.verify-card li {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.verify-card-head-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

.verify-card-run-btn {
  max-width: 100%;
  white-space: normal;
}

.verify-card-options {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  font-size: 11px;
  color: var(--color-muted);
  min-width: 0;
  max-width: 100%;
}

.verify-card-check {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  min-width: 0;
  max-width: 100%;
}

.verify-meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

.verify-error-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin: 0;
  padding: 6px 8px;
  border: 1px solid color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  border-radius: 6px;
  background: var(--error-soft);
  color: var(--color-error-red);
  font-size: 11.5px;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.verify-retry-btn {
  padding: 2px 8px;
  border: 1px solid color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  border-radius: 5px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
  max-width: 100%;
}

.verify-subblock {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 4px;
  padding-top: 5px;
  border-top: 1px dashed var(--color-border);
  min-width: 0;
  max-width: 100%;
}

.verify-subblock-title {
  font-size: 11px;
  font-weight: 650;
  color: var(--color-muted);
  overflow-wrap: anywhere;
}

.verify-sublist {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
  max-width: 100%;
}

.verify-subitem {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 5px 7px;
  border: 1px solid color-mix(in srgb, var(--color-border) 80%, transparent);
  border-radius: 6px;
  background: var(--panel);
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.verify-subitem-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 8px;
  min-width: 0;
  max-width: 100%;
}

.verify-subitem-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  flex: 1 1 140px;
}

.verify-subitem-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

.verify-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--color-border);
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 600;
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
}

.verify-badge.is-danger {
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  background: var(--error-soft);
  color: var(--color-error-red);
}

.verify-badge.is-warn {
  border-color: color-mix(in srgb, var(--amber) 45%, var(--color-border));
  background: var(--amber-soft);
  color: var(--amber);
}

.verify-badge.is-pass {
  border-color: color-mix(in srgb, var(--green) 45%, var(--color-border));
  background: var(--success-soft);
  color: var(--green);
}

.verify-badge.is-accent {
  border-color: color-mix(in srgb, var(--blue) 40%, var(--color-border));
  background: var(--accent-soft);
  color: var(--blue);
}

.verify-alert-note {
  padding: 5px 8px;
  border: 1px solid color-mix(in srgb, var(--amber) 45%, var(--color-border));
  border-radius: 6px;
  background: var(--amber-soft);
  color: var(--amber);
  font-size: 11.5px;
  line-height: 1.4;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.verify-code-diff {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--color-muted);
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  word-break: normal;
}

.verify-link-btn {
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--blue);
  font: inherit;
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
  min-width: 0;
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: normal;
}

.verify-link-btn:hover {
  text-decoration: underline;
}

.verify-link-btn:focus-visible,
.verify-retry-btn:focus-visible {
  outline: 2px solid var(--focus-ring, var(--blue));
  outline-offset: 1px;
}
`

const statusLabel = (s: string): string =>
  s === 'pass' ? tr('Đạt') : s === 'warn' ? tr('Cảnh báo') : s === 'fail' ? tr('Lỗi') : tr('Bỏ qua')

const breakingKindLabel = (kind: string | undefined): string => {
  switch (kind) {
    case 'arity_required_added':
      return tr('Thêm tham số bắt buộc')
    case 'keyword_changed':
      return tr('Đổi tham số từ khoá')
    case 'async_changed':
      return tr('Đổi đồng bộ / bất đồng bộ')
    case 'return_changed':
      return tr('Đổi kiểu trả về')
    case 'removed':
      return tr('Đã xoá symbol')
    case 'dynamic_export_unknown':
      return tr('Export động — không chắc chắn (fail-closed)')
    case 'spread_unknown':
      return tr('Spread / tham số động — không chắc chắn (fail-closed)')
    default:
      return kind ? String(kind) : tr('Thay đổi chữ ký')
  }
}

function isFailClosedSignature(item: VerifySignatureDiffItem): boolean {
  return (
    item.fail_closed === true ||
    item.breaking_kind === 'dynamic_export_unknown' ||
    item.breaking_kind === 'spread_unknown'
  )
}

function taintStatusOf(delta: VerifyTaintDelta): 'pass' | 'warn' | 'fail' {
  if (!delta.comparable) return 'warn'
  if (delta.new_paths.length > 0) return 'fail'
  return 'pass'
}

/** Thẻ Deterministic Verification 4 lớp (2D & M4 G037): Structural Delta, Hunk, Caller Base, Chữ ký, LSP, Luật kiến trúc, Taint Delta, Test mục tiêu & Doc Drift. */
export function VerifyCard({
  projectId,
  verifyRequest = 0,
  onOpenNode,
  onOpenCode,
  onOpenFile,
  onOpenHunk,
  onOpenDocDrift,
  onRunTargetedTests
}: VerifyCardProps) {
  const [report, setReport] = useState<(VerificationReport & Partial<VerifyChanges>) | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const [includeDetails, setIncludeDetails] = useState(false)
  const [sessionScope, setSessionScope] = useState(false)

  const openCodeTarget = useCallback(
    (file: string, line?: number) => {
      if (onOpenCode) {
        onOpenCode(file, line)
        return
      }
      onOpenFile?.(file, line)
    },
    [onOpenCode, onOpenFile]
  )

  const openHunkTarget = useCallback(
    (hunk: VerifyHunkRef) => {
      if (onOpenHunk) {
        onOpenHunk(hunk)
        return
      }
      openCodeTarget(hunk.file, hunk.new_start > 0 ? hunk.new_start : hunk.old_start > 0 ? hunk.old_start : 1)
    },
    [onOpenHunk, openCodeTarget]
  )

  const reqSeqRef = useRef(0)

  useEffect(() => {
    void projectId
    reqSeqRef.current += 1
    setReport(null)
    setError(null)
    setBusy(false)
  }, [projectId])

  const runVerify = useCallback(async () => {
    const runFn = window.nexgraph?.verify?.run
    if (typeof runFn !== 'function') {
      setError(msg('Chức năng kiểm chứng chưa sẵn sàng (thiếu bridge verify.run).'))
      return
    }
    const seq = ++reqSeqRef.current
    setBusy(true)
    setError(null)
    try {
      const hasCustomOpts = includeDetails || sessionScope
      const next = hasCustomOpts
        ? await runFn(projectId, {
            ...(includeDetails ? { include_hunks: true, sections: ['doc_drift', 'taint_delta', 'caller_snapshots', 'signature_diff'] } : {}),
            ...(sessionScope ? { scope: 'session' } : {})
          })
        : await runFn(projectId)
      if (reqSeqRef.current !== seq) return
      setReport(next as VerificationReport & Partial<VerifyChanges>)
    } catch (e) {
      if (reqSeqRef.current !== seq) return
      setError(errorMsg(e))
    } finally {
      if (reqSeqRef.current === seq) setBusy(false)
    }
  }, [projectId, includeDetails, sessionScope])

  useEffect(() => {
    if (verifyRequest > 0) void runVerify()
  }, [verifyRequest, runVerify])

  const hunks = report?.hunks ?? []
  const callerSnapshots = report?.caller_snapshots ?? []
  const signatureDiff = report?.signature_diff ?? []
  const taintDelta = report?.taint_delta ?? null
  const docDrift = report?.doc_drift ?? null
  const hasOpenHandler = Boolean(onOpenCode || onOpenFile)

  const renderCallerEntry = (caller: VerifyCallerSnapshot, keyPrefix: string) => {
    const canOpenCallerCode = hasOpenHandler && Boolean(caller.caller_file)
    const canOpenTargetCode = hasOpenHandler && Boolean(caller.file)
    return (
      <li
        key={`${keyPrefix}:${caller.symbol_id}:${caller.caller_id}:${caller.caller_line ?? 0}`}
        className="verify-subitem"
      >
        <div
          className="verify-subitem-row"
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '4px 8px', minWidth: 0, maxWidth: '100%' }}
        >
          <div
            className="verify-subitem-left small"
            style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 5, minWidth: 0, maxWidth: '100%' }}
          >
            {onOpenNode ? (
              <button type="button" className="verify-link-btn mono" onClick={() => onOpenNode(caller.caller_id)}>
                {caller.caller_label}
              </button>
            ) : (
              <span className="mono">{caller.caller_label}</span>
            )}
            <span className="muted">→</span>
            <span className="mono">{caller.symbol_label}</span>
            <span className={`verify-badge ${caller.caller_still_exists ? 'is-danger' : 'is-pass'}`}>
              {caller.caller_still_exists ? tr('Caller còn tồn tại') : tr('Caller cũng đã xoá')}
            </span>
            {caller.pure_deletion && (
              <span className="verify-badge is-warn">{tr('Xoá thuần')}</span>
            )}
            <span className="verify-badge">
              {caller.snapshot_side === 'base' ? tr('Từ bản base') : tr('Từ bản head')}
            </span>
          </div>
          <div
            className="verify-subitem-actions"
            style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0, maxWidth: '100%' }}
          >
            {canOpenCallerCode && (
              <button
                type="button"
                className="verify-link-btn mono"
                onClick={() => openCodeTarget(caller.caller_file as string, caller.caller_line ?? 1)}
              >
                {breakablePath(caller.caller_file as string)}
                {caller.caller_line ? `:${caller.caller_line}` : ''}
              </button>
            )}
            {canOpenTargetCode && onOpenHunk && (
              <button
                type="button"
                className="verify-link-btn"
                onClick={() =>
                  openHunkTarget({
                    file: caller.file as string,
                    base_sha: report?.base_sha,
                    head_sha: report?.head_sha,
                    old_start: caller.line ?? 1,
                    old_lines: 1,
                    new_start: caller.line ?? 1,
                    new_lines: 0
                  })
                }
              >
                {tr('Xem hunk')}
              </button>
            )}
          </div>
        </div>
      </li>
    )
  }

  return (
    <section
      className="verify-card"
      aria-label={tr('Kiểm chứng 4 lớp')}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        width: '100%',
        minWidth: 0,
        maxWidth: '100%',
        boxSizing: 'border-box',
        overflowX: 'hidden'
      }}
    >
      <style>{VERIFY_CARD_CSS}</style>
      <div
        className="verify-layer-head"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          minWidth: 0,
          maxWidth: '100%'
        }}
      >
        <b style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{tr('Kiểm chứng 4 lớp')}</b>
        <div className="verify-card-head-actions" style={{ display: 'flex', flexWrap: 'wrap', maxWidth: '100%' }}>
          <button
            type="button"
            className="primary verify-card-run-btn"
            disabled={busy}
            onClick={() => void runVerify()}
            style={{ maxWidth: '100%', whiteSpace: 'normal' }}
          >
            {busy ? tr('Đang kiểm chứng…') : tr('Chạy kiểm chứng')}
          </button>
        </div>
      </div>

      <div className="verify-card-options" style={{ display: 'flex', flexWrap: 'wrap', minWidth: 0, maxWidth: '100%' }}>
        <label className="verify-card-check">
          <input
            type="checkbox"
            checked={includeDetails}
            onChange={(e) => setIncludeDetails(e.target.checked)}
          />
          <span>{tr('Kèm hunk & sai lệch tài liệu')}</span>
        </label>
        <label className="verify-card-check">
          <input
            type="checkbox"
            checked={sessionScope}
            onChange={(e) => setSessionScope(e.target.checked)}
          />
          <span>{tr('Phạm vi phiên sửa')}</span>
        </label>
      </div>

      {error && (
        <div
          role="alert"
          className="verify-error-banner error"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
            minWidth: 0,
            maxWidth: '100%'
          }}
        >
          <span style={{ minWidth: 0, flex: '1 1 140px', overflowWrap: 'anywhere' }}>{msgText(error)}</span>
          <button
            type="button"
            className="verify-retry-btn"
            disabled={busy}
            onClick={() => void runVerify()}
          >
            {tr('Thử lại')}
          </button>
        </div>
      )}
      {report && (
        <>
          <div className="verify-meta-row small">
            <span className="verify-status-pill" data-status={report.status}>{statusLabel(report.status)}</span>
            <span className="muted tabular-num">{Math.round(report.elapsed_ms)} ms</span>
            {(report.base_sha || report.head_sha) && (
              <span className="verify-badge mono">
                {report.base_sha ? report.base_sha.slice(0, 7) : '—'} → {report.head_sha ? report.head_sha.slice(0, 7) : '—'}
              </span>
            )}
            {report.scope && (
              <span className="verify-badge">{report.scope === 'session' ? tr('Phiên sửa') : report.scope}</span>
            )}
          </div>

          {report.comparable === false && (
            <div role="status" className="verify-alert-note">
              <strong>{tr('Thiếu dữ liệu so sánh hai phía')}</strong>
              {report.missing_sides_reason ? ` — ${report.missing_sides_reason}` : ''}
            </div>
          )}

          {/* Lớp 1: Structural Delta + Hunks + Base Callers + Signature Diff */}
          <div className="verify-layer">
            <div
              className="verify-layer-head"
              style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0, maxWidth: '100%' }}
            >
              <span>{tr('1. Structural Delta')}</span>
              <span className="verify-status-pill" data-status={report.structural_delta.status}>
                {statusLabel(report.structural_delta.status)} ({report.structural_delta.issue_count})
              </span>
            </div>

            {hunks.length > 0 && (
              <div className="verify-subblock" aria-label={tr('Hunk liên quan')}>
                <span className="verify-subblock-title">
                  {tr('Hunk liên quan ({n})', { n: formatNumber(hunks.length) })}
                </span>
                <ul className="verify-sublist">
                  {hunks.map((hunk) => (
                    <li
                      key={`${hunk.file}:${hunk.hunk_digest ?? ''}:${hunk.old_start}:${hunk.new_start}`}
                      className="verify-subitem"
                    >
                      <div
                        className="verify-subitem-row small"
                        style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '4px 8px', minWidth: 0, maxWidth: '100%' }}
                      >
                        <div
                          className="verify-subitem-left"
                          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 5, minWidth: 0, maxWidth: '100%' }}
                        >
                          <span className="mono" style={{ overflowWrap: 'anywhere' }}>{breakablePath(hunk.file)}</span>
                          <span className="verify-badge mono tabular-num">
                            -{hunk.old_start},{hunk.old_lines} +{hunk.new_start},{hunk.new_lines}
                          </span>
                          {hunk.old_lines > 0 && hunk.new_lines === 0 && (
                            <span className="verify-badge is-warn">{tr('Xoá thuần')}</span>
                          )}
                          {hunk.hunk_digest && (
                            <span className="verify-badge mono">{hunk.hunk_digest.slice(0, 7)}</span>
                          )}
                        </div>
                        {(onOpenHunk || hasOpenHandler) && (
                          <div
                            className="verify-subitem-actions"
                            style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0, maxWidth: '100%' }}
                          >
                            <button
                              type="button"
                              className="verify-link-btn"
                              onClick={() => openHunkTarget(hunk)}
                            >
                              {tr('Mở hunk')}
                            </button>
                          </div>
                        )}
                      </div>
                      {hunk.header && (
                        <div className="verify-code-diff" style={{ overflowWrap: 'anywhere', minWidth: 0, maxWidth: '100%' }}>
                          {hunk.header}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {callerSnapshots.length > 0 && (
              <div className="verify-subblock" aria-label={tr('Caller cũ từ bản base')}>
                <span className="verify-subblock-title">
                  {tr('Caller cũ từ bản base ({n})', { n: formatNumber(callerSnapshots.length) })}
                </span>
                <ul className="verify-sublist">
                  {callerSnapshots.map((c) => renderCallerEntry(c, 'snap'))}
                </ul>
              </div>
            )}

            {signatureDiff.length > 0 && (
              <div className="verify-subblock" aria-label={tr('Sai khác chữ ký & hợp đồng')}>
                <span className="verify-subblock-title">
                  {tr('Sai khác chữ ký & hợp đồng ({n})', { n: formatNumber(signatureDiff.length) })}
                </span>
                <ul className="verify-sublist">
                  {signatureDiff.map((sig) => {
                    const failClosed = isFailClosedSignature(sig)
                    return (
                      <li key={`${sig.node_id}:${sig.breaking_kind ?? ''}`} className="verify-subitem">
                        <div
                          className="verify-subitem-row small"
                          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '4px 8px', minWidth: 0, maxWidth: '100%' }}
                        >
                          <div
                            className="verify-subitem-left"
                            style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 5, minWidth: 0, maxWidth: '100%' }}
                          >
                            {onOpenNode ? (
                              <button type="button" className="verify-link-btn mono" onClick={() => onOpenNode(sig.node_id)}>
                                {sig.qualified_name || sig.label}
                              </button>
                            ) : (
                              <span className="mono">{sig.qualified_name || sig.label}</span>
                            )}
                            {sig.breaking_kind && (
                              <span className={`verify-badge ${failClosed ? 'is-warn' : 'is-danger'}`}>
                                {breakingKindLabel(sig.breaking_kind)}
                              </span>
                            )}
                            {failClosed && (
                              <span className="verify-badge is-warn">
                                {tr('Fail-closed · Cần kiểm thủ công')}
                              </span>
                            )}
                          </div>
                          {sig.file && (hasOpenHandler || onOpenHunk) && (
                            <div
            className="verify-subitem-actions"
            style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0, maxWidth: '100%' }}
          >
                              {hasOpenHandler && (
                                <button
                                  type="button"
                                  className="verify-link-btn mono"
                                  onClick={() => openCodeTarget(sig.file as string, sig.line_start ?? 1)}
                                >
                                  {breakablePath(sig.file)}
                                  {sig.line_start ? `:${sig.line_start}` : ''}
                                </button>
                              )}
                              {onOpenHunk && (
                                <button
                                  type="button"
                                  className="verify-link-btn"
                                  onClick={() =>
                                    openHunkTarget({
                                      file: sig.file as string,
                                      base_sha: report.base_sha,
                                      head_sha: report.head_sha,
                                      old_start: sig.line_start ?? 1,
                                      old_lines: 1,
                                      new_start: sig.line_start ?? 1,
                                      new_lines: 1
                                    })
                                  }
                                >
                                  {tr('Mở hunk')}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                        <div className="verify-code-diff">
                          {sig.old_signature ?? '—'} → {sig.new_signature ?? '—'}
                        </div>
                        {sig.affected_callers && sig.affected_callers.length > 0 && (
                          <ul className="verify-sublist">
                            {sig.affected_callers.map((ac) => renderCallerEntry(ac, `sig:${sig.node_id}`))}
                          </ul>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}
          </div>

          {/* Lớp 2: LSP / Biên dịch */}
          <div className="verify-layer">
            <div
              className="verify-layer-head"
              style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0, maxWidth: '100%' }}
            >
              <span>{tr('2. LSP / Biên dịch')}</span>
              <span className="verify-status-pill" data-status={report.lsp_diagnostics.status}>
                {tr('{e} lỗi · {w} cảnh báo', { e: report.lsp_diagnostics.error_count, w: report.lsp_diagnostics.warning_count })}
              </span>
            </div>
            {report.lsp_diagnostics.items.length > 0 && (
              <ul>
                {report.lsp_diagnostics.items.slice(0, 5).map((item) => (
                  <li key={`${item.file}:${item.line}:${item.severity}:${item.message}`} className="small">
                    {hasOpenHandler ? (
                      <button type="button" className="link mono" onClick={() => openCodeTarget(item.file, item.line)}>
                        {item.file}:{item.line}
                      </button>
                    ) : <span className="mono">{item.file}:{item.line}</span>}{' '}
                    <span>{item.message}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Lớp 3: Luật kiến trúc */}
          <div className="verify-layer">
            <div
              className="verify-layer-head"
              style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0, maxWidth: '100%' }}
            >
              <span>{tr('3. Luật kiến trúc')}</span>
              <span className="verify-status-pill" data-status={report.architecture_rules.status}>
                {tr('{c} vòng mới · {r} cạnh ngược mới', {
                  c: report.architecture_rules.new_cycles.length,
                  r: report.architecture_rules.new_reverse_links.length
                })}
              </span>
            </div>
          </div>

          {/* Bổ sung G037 G04: Chênh lệch dòng dữ liệu (Taint Delta) */}
          {taintDelta && (
            <div className="verify-layer" aria-label={tr('Chênh lệch dòng dữ liệu')}>
              <div
                className="verify-layer-head"
                style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0, maxWidth: '100%' }}
              >
                <span>{tr('Dòng dữ liệu (Taint Delta)')}</span>
                <span className="verify-status-pill" data-status={taintStatusOf(taintDelta)}>
                  {!taintDelta.comparable
                    ? tr('Chưa đối chiếu')
                    : taintDelta.new_paths.length > 0
                      ? tr('{n} đường mới', { n: taintDelta.new_paths.length })
                      : tr('Không có đường mới')}
                </span>
              </div>
              <div className="verify-meta-row small muted">
                {taintDelta.rule_version && (
                  <span className="verify-badge mono">{tr('Luật v{v}', { v: taintDelta.rule_version })}</span>
                )}
                {(taintDelta.verdict_before || taintDelta.verdict_after) && (
                  <span className="mono">
                    {taintDelta.verdict_before ?? '—'} → {taintDelta.verdict_after ?? '—'}
                  </span>
                )}
                {taintDelta.comparable && (
                  <span className="tabular-num">
                    {tr('{new} mới · {res} đã xử lý · {unch} giữ nguyên', {
                      new: formatNumber(taintDelta.new_paths.length),
                      res: formatNumber(taintDelta.resolved_paths.length),
                      unch: formatNumber(taintDelta.unchanged_count)
                    })}
                  </span>
                )}
              </div>
              {!taintDelta.comparable && (
                <div role="status" className="verify-alert-note">
                  <strong>{tr('Chưa đối chiếu được dòng dữ liệu')}</strong>
                  {taintDelta.incomparable_reason ? ` — ${taintDelta.incomparable_reason}` : ''}
                </div>
              )}
              {taintDelta.comparable && taintDelta.new_paths.length > 0 && (
                <ul className="verify-sublist">
                  {taintDelta.new_paths.map((path) => {
                    const lastStep = path.steps[path.steps.length - 1]
                    const firstStep = path.steps[0]
                    const targetFile = lastStep?.file ?? firstStep?.file ?? null
                    const targetLine = path.sink_line || lastStep?.line || path.source_line
                    return (
                      <li key={path.id} className="verify-subitem">
                        <div
                          className="verify-subitem-row small"
                          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '4px 8px', minWidth: 0, maxWidth: '100%' }}
                        >
                          <div
                            className="verify-subitem-left"
                            style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 5, minWidth: 0, maxWidth: '100%' }}
                          >
                            <span className="verify-badge is-danger">{tr('Đường taint mới')}</span>
                            <span className="mono tabular-num">
                              {tr('Dòng {src} → sink {sink}', { src: path.source_line, sink: path.sink_line })}
                            </span>
                            {path.sanitizers_hit.length === 0 ? (
                              <span className="verify-badge is-warn">{tr('Thiếu / bỏ sanitizer')}</span>
                            ) : (
                              <span className="verify-badge">{path.sanitizers_hit.join(', ')}</span>
                            )}
                          </div>
                          {targetFile && hasOpenHandler && (
                            <button
                              type="button"
                              className="verify-link-btn mono"
                              onClick={() => openCodeTarget(targetFile, targetLine)}
                            >
                              {breakablePath(targetFile)}:{targetLine}
                            </button>
                          )}
                        </div>
                        {path.branch_reason && <div className="verify-code-diff">{path.branch_reason}</div>}
                      </li>
                    )
                  })}
                </ul>
              )}
              {taintDelta.gaps && taintDelta.gaps.length > 0 && (
                <ul className="verify-sublist">
                  {taintDelta.gaps.map((gap) => (
                    <li key={`${gap.kind}:${gap.file ?? ''}:${gap.line ?? 0}:${gap.detail}`} className="verify-subitem small">
                      <div
                        className="verify-subitem-row"
                        style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '4px 8px', minWidth: 0, maxWidth: '100%' }}
                      >
                        <span>
                          <span className="verify-badge is-warn">{gap.kind}</span>{' '}
                          {gap.detail}
                        </span>
                        {gap.file && hasOpenHandler && (
                          <button
                            type="button"
                            className="verify-link-btn mono"
                            onClick={() => openCodeTarget(gap.file as string, gap.line ?? 1)}
                          >
                            {breakablePath(gap.file)}
                            {gap.line ? `:${gap.line}` : ''}
                          </button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* Lớp 4: Test mục tiêu */}
          <div className="verify-layer">
            <div
              className="verify-layer-head"
              style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0, maxWidth: '100%' }}
            >
              <span>{tr('4. Test mục tiêu')}</span>
              <span className="verify-status-pill" data-status={report.targeted_tests.status}>
                {tr('{t} test · {g} khoảng trống', {
                  t: report.targeted_tests.tests.length,
                  g: report.targeted_tests.test_gaps.length
                })}
              </span>
            </div>
            {report.targeted_tests.tests.length > 0 && (
              <ul>
                {report.targeted_tests.tests.slice(0, 5).map((t) => (
                  <li key={t.id} className="small">
                    {onOpenNode ? (
                      <button type="button" className="link" onClick={() => onOpenNode(t.id)}>{t.label}</button>
                    ) : t.label}
                  </li>
                ))}
              </ul>
            )}
            {onRunTargetedTests && report.targeted_tests.tests.length > 0 && (
              <button type="button" className="link small" onClick={onRunTargetedTests}>
                {tr('Chạy nhanh tập test bị ảnh hưởng')}
              </button>
            )}
          </div>

          {/* Tóm tắt Sai lệch tài liệu & cấu hình (G037 G09) */}
          {docDrift && (
            <div className="verify-layer" aria-label={tr('Tóm tắt sai lệch tài liệu')}>
              <div
                className="verify-layer-head"
                style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0, maxWidth: '100%' }}
              >
                <span>{tr('Sai lệch tài liệu & cấu hình')}</span>
                <span
                  className="verify-status-pill"
                  data-status={
                    !docDrift.comparable
                      ? 'warn'
                      : docDrift.items.length > 0
                        ? 'warn'
                        : 'pass'
                  }
                >
                  {!docDrift.comparable
                    ? tr('Chưa đối chiếu được')
                    : tr('{n} phát hiện', { n: docDrift.items.length })}
                </span>
              </div>
              {!docDrift.comparable ? (
                <>
                  <div role="status" className="verify-alert-note">
                    <strong>{tr('Chưa đối chiếu được sai lệch tài liệu')}</strong>
                    {docDrift.reason ? ` — ${docDrift.reason}` : ''}
                  </div>
                  {onOpenDocDrift && (
                    <div className="verify-meta-row small muted">
                      <button type="button" className="verify-link-btn" onClick={onOpenDocDrift}>
                        {tr('Mở Báo cáo › Sai lệch')}
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="verify-meta-row small muted">
                    <span>
                      {tr('Mất đích {m} · Đổi tên {r} · Chưa quét {u} · Mâu thuẫn {c}', {
                        m: formatNumber(docDrift.summary.missing_target),
                        r: formatNumber(docDrift.summary.renamed),
                        u: formatNumber(docDrift.summary.unindexed),
                        c: formatNumber(docDrift.summary.conflict)
                      })}
                    </span>
                    {onOpenDocDrift && (
                      <button type="button" className="verify-link-btn" onClick={onOpenDocDrift}>
                        {tr('Mở Báo cáo › Sai lệch')}
                      </button>
                    )}
                  </div>
                  {docDrift.items.length > 0 && (
                    <ul className="verify-sublist">
                      {docDrift.items.slice(0, 4).map((item) => (
                        <li key={item.id} className="verify-subitem small">
                          <div
                            className="verify-subitem-row"
                            style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '4px 8px', minWidth: 0, maxWidth: '100%' }}
                          >
                            <div
                              className="verify-subitem-left"
                              style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 5, minWidth: 0, maxWidth: '100%' }}
                            >
                              <span className="verify-badge is-warn">{item.status}</span>
                              {hasOpenHandler ? (
                                <button
                                  type="button"
                                  className="verify-link-btn mono"
                                  onClick={() => openCodeTarget(item.doc_file, item.doc_line ?? 1)}
                                >
                                  {breakablePath(item.doc_file)}
                                  {item.doc_line ? `:${item.doc_line}` : ''}
                                </button>
                              ) : (
                                <span className="mono">{breakablePath(item.doc_file)}</span>
                              )}
                              <span className="muted" style={{ overflowWrap: 'anywhere' }}>→ {item.target_ref}</span>
                            </div>
                            {item.yaml_json_key_drift?.values_redacted && (
                              <span className="verify-badge is-pass">{tr('Giá trị bí mật đã được che')}</span>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}
    </section>
  )
}
