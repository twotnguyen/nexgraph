import type { RuntimeCapabilitiesReport, RuntimeCapabilitySupport } from '@nexgraph/contracts/agent-types'
import { tr } from '../../i18n/strings'
import { formatDate } from '../../shared/lib/locale'
import { type Message, msgText } from '../../shared/lib/messages'

export interface RuntimeDiagnosticsPanelProps {
  report: RuntimeCapabilitiesReport | null
  loading?: boolean
  error?: Message | null
  hideHeading?: boolean
  emptyHint?: string
  onRefresh?: () => void
  onInspectWithNex?: (report: RuntimeCapabilitiesReport) => void
}

function supportLabel(status: RuntimeCapabilitySupport): string {
  switch (status) {
    case 'supported': return tr('Hỗ trợ')
    case 'unsupported': return tr('Không hỗ trợ')
    case 'unmeasured': return tr('Chưa đo')
    case 'mocked': return tr('Giả lập')
  }
}

function sourceLabel(source?: string): string {
  switch (source) {
    case 'manifest': return tr('Manifest')
    case 'observed': return tr('Quan sát')
    case 'provider_config': return tr('Cấu hình provider')
    case 'simulated': return tr('Giả lập')
    default: return ''
  }
}

/**
 * Màn Cài đặt › Chẩn đoán runtime (`K03` / `@runtime.capabilities`):
 * hiển thị phiên bản runtime OpenCode, trạng thái sao lưu `opencode.db`, quyền công cụ,
 * bảng năng lực theo trạng thái thật (không tự probe hạn mức ngoài) và thay đổi giữa 2 lần kiểm.
 */
export function RuntimeDiagnosticsPanel({
  report,
  loading = false,
  error = null,
  hideHeading = false,
  emptyHint,
  onRefresh,
  onInspectWithNex
}: RuntimeDiagnosticsPanelProps) {
  return (
    <section
      className="runtime-diagnostics-panel"
      role="region"
      aria-label={tr('Chẩn đoán runtime Nex')}
      style={{
        marginTop: '12px',
        padding: '12px 14px',
        border: '1px solid var(--color-border)',
        borderRadius: '10px',
        background: 'color-mix(in srgb, var(--color-text) 3%, transparent)',
        display: 'grid',
        gap: '10px'
      }}
    >
      <header
        className="runtime-diagnostics-head"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px'
        }}
      >
        <div>
          {!hideHeading && <strong>{tr('Chẩn đoán runtime Nex')}</strong>}
          {report && (
            <span className="muted">
              {!hideHeading && ' · '}
              {tr('OpenCode {version}', { version: report.runtime_version })}
              {' · '}
              {formatDate(report.checked_at, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
            </span>
          )}
        </div>
        <div className="runtime-diagnostics-actions" style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
          {onRefresh && (
            <button type="button" disabled={loading} onClick={onRefresh}>
              {loading ? tr('Đang kiểm tra…') : tr('Kiểm tra lại')}
            </button>
          )}
          {onInspectWithNex && report && (
            <button type="button" disabled={loading} onClick={() => onInspectWithNex(report)}>
              {tr('Gửi @runtime.capabilities cho Nex')}
            </button>
          )}
        </div>
      </header>

      {error && <p role="alert" className="error">{msgText(error)}</p>}
      {loading && !report && <p role="status" className="muted">{tr('Đang đọc cấu hình runtime…')}</p>}
      {!loading && !report && !error && (
        <p className="muted">{emptyHint ?? tr('Chưa có dữ liệu chẩn đoán runtime.')}</p>
      )}

      {report && (
        <div className="runtime-diagnostics-body" style={{ display: 'grid', gap: '10px' }}>
          <div className="runtime-diagnostics-summary" style={{ display: 'grid', gap: '6px', fontSize: '12px' }}>
            <div>
              <span className="muted">{tr('Nhà cung cấp / Model')}: </span>
              <strong className="mono">
                {report.provider ?? tr('Chưa chọn')} / {report.model ?? tr('Chưa chọn')}
              </strong>
            </div>
            <div>
              <span className="muted">{tr('Cô lập theo luồng')}: </span>
              <strong>{report.thread_model_isolation ? tr('Bật (thread-only)') : tr('Tắt')}</strong>
            </div>
            <div>
              <span className="muted">{tr('Sao lưu opencode.db')}: </span>
              <span className="mono">{report.db_backup_path ?? tr('Chưa phát sinh bản sao lưu nâng cấp')}</span>
            </div>
            <div>
              <span className="muted">{tr('Chế độ công cụ')}: </span>
              <strong>{report.tool_access.read_only ? tr('Chỉ đọc') : tr('Cho phép đề xuất sửa có duyệt')}</strong>
              {' · '}
              <span className="muted">{tr('Mạng')}: </span>
              <strong>{report.tool_access.network_allowed ? tr('Hỏi duyệt từng lần') : tr('Tắt')}</strong>
            </div>
            <div>
              <span className="muted">{tr('Công cụ khả dụng')}: </span>
              {report.tool_access.allowed_tools.length > 0 ? (
                <div
                  className="runtime-diagnostics-tools"
                  style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 8px', marginTop: '4px' }}
                >
                  {report.tool_access.allowed_tools.map((tool) => (
                    <code
                      key={tool}
                      className="mono"
                      style={{
                        whiteSpace: 'nowrap',
                        padding: '1px 6px',
                        borderRadius: '5px',
                        border: '1px solid var(--color-border)',
                        background: 'var(--color-surface)',
                        fontSize: '11px'
                      }}
                    >
                      {tool}
                    </code>
                  ))}
                </div>
              ) : (
                <span>{tr('Không có')}</span>
              )}
            </div>
          </div>

          <table
            className="runtime-diagnostics-table"
            aria-label={tr('Bảng năng lực runtime')}
            style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}
          >
            <thead>
              <tr>
                <th style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{tr('Tính năng')}</th>
                <th style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{tr('Trạng thái')}</th>
                <th style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{tr('Nguồn')}</th>
                <th style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{tr('Ghi chú')}</th>
              </tr>
            </thead>
            <tbody>
              {report.capabilities.map((row) => (
                <tr key={row.feature} data-status={row.status}>
                  <td className="mono" style={{ padding: '6px 8px', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap' }}>{row.feature}</td>
                  <td style={{ padding: '6px 8px', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap' }}>{supportLabel(row.status)}</td>
                  <td style={{ padding: '6px 8px', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap' }}>{sourceLabel(row.source)}</td>
                  <td className="muted" style={{ padding: '6px 8px', borderBottom: '1px solid var(--color-border)' }}>{row.detail ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {report.changes_since_last && report.changes_since_last.length > 0 && (
            <div className="runtime-diagnostics-diff" role="status">
              <strong>{tr('Thay đổi từ lần kiểm trước')}</strong>
              <ul>
                {report.changes_since_last.map((change) => (
                  <li key={change} className="mono">{change}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
