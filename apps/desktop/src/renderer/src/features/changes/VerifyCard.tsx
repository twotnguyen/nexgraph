import { useCallback, useEffect, useState } from 'react'
import type { VerificationReport } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'

interface Props {
  projectId: string
  /** Tăng số này để kích hoạt chạy kiểm chứng từ Command Palette (`graph.verify`). */
  verifyRequest?: number
  onOpenNode?: (nodeId: string) => void
  onOpenCode?: (file: string, line?: number) => void
  onRunTargetedTests?: () => void
}

const statusLabel = (s: string): string =>
  s === 'pass' ? tr('Đạt') : s === 'warn' ? tr('Cảnh báo') : s === 'fail' ? tr('Lỗi') : tr('Bỏ qua')

/** Thẻ Deterministic Verification 4 lớp (2D): Structural Delta, LSP/Biên dịch, Luật kiến trúc, Test mục tiêu. */
export function VerifyCard({ projectId, verifyRequest = 0, onOpenNode, onOpenCode, onRunTargetedTests }: Props) {
  const [report, setReport] = useState<VerificationReport | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Message | null>(null)

  const runVerify = useCallback(async () => {
    if (!window.nexgraph.verify?.run) return
    setBusy(true)
    setError(null)
    try {
      setReport(await window.nexgraph.verify.run(projectId))
    } catch (e) {
      setError(errorMsg(e))
    } finally {
      setBusy(false)
    }
  }, [projectId])

  useEffect(() => {
    if (verifyRequest > 0) void runVerify()
  }, [verifyRequest, runVerify])

  return (
    <section className="verify-card" aria-label={tr('Kiểm chứng 4 lớp')}>
      <div className="verify-layer-head">
        <b>{tr('Kiểm chứng 4 lớp')}</b>
        <button type="button" className="primary" disabled={busy} onClick={() => void runVerify()}>
          {busy ? tr('Đang kiểm chứng…') : tr('Chạy kiểm chứng')}
        </button>
      </div>
      {error && <p role="alert" className="error">{msgText(error)}</p>}
      {report && (
        <>
          <div className="row small">
            <span className="verify-status-pill" data-status={report.status}>{statusLabel(report.status)}</span>
            <span className="muted tabular-num">{Math.round(report.elapsed_ms)} ms</span>
          </div>

          <div className="verify-layer">
            <div className="verify-layer-head">
              <span>{tr('1. Structural Delta')}</span>
              <span className="verify-status-pill" data-status={report.structural_delta.status}>
                {statusLabel(report.structural_delta.status)} ({report.structural_delta.issue_count})
              </span>
            </div>
          </div>

          <div className="verify-layer">
            <div className="verify-layer-head">
              <span>{tr('2. LSP / Biên dịch')}</span>
              <span className="verify-status-pill" data-status={report.lsp_diagnostics.status}>
                {tr('{e} lỗi · {w} cảnh báo', { e: report.lsp_diagnostics.error_count, w: report.lsp_diagnostics.warning_count })}
              </span>
            </div>
            {report.lsp_diagnostics.items.length > 0 && (
              <ul>
                {report.lsp_diagnostics.items.slice(0, 5).map((item, idx) => (
                  <li key={`${item.file}:${item.line}:${idx}`} className="small">
                    {onOpenCode ? (
                      <button type="button" className="link mono" onClick={() => onOpenCode(item.file, item.line)}>
                        {item.file}:{item.line}
                      </button>
                    ) : <span className="mono">{item.file}:{item.line}</span>}{' '}
                    <span>{item.message}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="verify-layer">
            <div className="verify-layer-head">
              <span>{tr('3. Luật kiến trúc')}</span>
              <span className="verify-status-pill" data-status={report.architecture_rules.status}>
                {tr('{c} vòng mới · {r} cạnh ngược mới', {
                  c: report.architecture_rules.new_cycles.length,
                  r: report.architecture_rules.new_reverse_links.length
                })}
              </span>
            </div>
          </div>

          <div className="verify-layer">
            <div className="verify-layer-head">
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
        </>
      )}
    </section>
  )
}
