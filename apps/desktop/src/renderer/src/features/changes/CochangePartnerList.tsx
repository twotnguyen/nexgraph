import type { CochangeCommitRef, CochangeResult, MissingCochangePartner } from '@nexgraph/contracts/m4-review'
import { useState } from 'react'
import { tr } from '../../i18n/strings'
import { formatDate, formatNumber } from '../../shared/lib/locale'
import { msgText, type Message } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'
import { breakablePath } from '../../shared/ui/ViewShell'

export interface CochangePartnerListProps {
  data: CochangeResult | null
  loading?: boolean
  error?: Message | null
  onOpenCode?: (file: string, line?: number) => void
  onSelectCommit?: (commit: CochangeCommitRef, partner: MissingCochangePartner) => void
  onOpenCommitDiff?: (file: string, sha: string) => void
  onAskNex?: (partner: MissingCochangePartner) => void
  onReload?: () => void
  defaultExpanded?: boolean
}

const COCHANGE_CSS = `
.cochange-root {
  container-type: inline-size;
  container-name: cochange-list;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  color: var(--color-text);
}

.cochange-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.cochange-title-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.cochange-title {
  margin: 0;
  font-size: 13px;
  font-weight: 650;
  color: var(--color-text);
}

.cochange-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--panel);
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
}

.cochange-badge.is-warn {
  border-color: color-mix(in srgb, var(--amber) 45%, var(--color-border));
  background: var(--amber-soft);
  color: var(--amber);
}

.cochange-badge.is-danger {
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  background: var(--error-soft);
  color: var(--color-error-red);
}

.cochange-badge.is-accent {
  border-color: color-mix(in srgb, var(--blue) 40%, var(--color-border));
  background: var(--accent-soft);
  color: var(--blue);
}

.cochange-meta-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  padding: 7px 10px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--panel);
  font-size: 11.5px;
  color: var(--color-muted);
  min-width: 0;
}

.cochange-alert {
  margin: 0;
  padding: 9px 11px;
  border: 1px solid color-mix(in srgb, var(--amber) 45%, var(--color-border));
  border-radius: 7px;
  background: var(--amber-soft);
  color: var(--amber);
  font-size: 12px;
  line-height: 1.45;
}

.cochange-alert.is-error {
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  background: var(--error-soft);
  color: var(--color-error-red);
}

.cochange-empty {
  margin: 0;
  padding: 12px;
  border: 1px dashed var(--color-border);
  border-radius: 8px;
  background: var(--panel);
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.45;
}

.cochange-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
}

.cochange-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  min-width: 0;
}

.cochange-card-top {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px;
  align-items: start;
  min-width: 0;
}

.cochange-files {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.cochange-file-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  font-size: 12px;
}

.cochange-file-label {
  flex: none;
  color: var(--color-muted);
  font-size: 11px;
}

.cochange-file-btn {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--blue);
  font-family: var(--font-mono);
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
  overflow-wrap: anywhere;
}

.cochange-file-btn:hover {
  text-decoration: underline;
}

.cochange-file-btn:focus-visible,
.cochange-btn:focus-visible,
.cochange-commit-btn:focus-visible {
  outline: 2px solid var(--focus-ring, var(--blue));
  outline-offset: 1px;
}

.cochange-score-box {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  flex-shrink: 0;
}

.cochange-score-value {
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--amber);
}

.cochange-score-denom {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--color-muted);
  font-variant-numeric: tabular-nums;
}

.cochange-card-stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--color-muted);
}

.cochange-card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.cochange-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 25px;
  padding: 2px 8px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--panel);
  color: var(--color-text);
  font-size: 11.5px;
  cursor: pointer;
}

.cochange-btn:hover {
  border-color: color-mix(in srgb, var(--blue) 45%, var(--color-border));
}

.cochange-commits-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid color-mix(in srgb, var(--color-border) 65%, transparent);
  min-width: 0;
}

.cochange-commit-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.cochange-commit-item {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--panel);
  min-width: 0;
}

.cochange-commit-btn {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-text);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  min-width: 0;
}

.cochange-sha {
  flex: none;
  padding: 1px 5px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-surface);
  color: var(--blue);
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
}

.cochange-commit-subject {
  flex: 1 1 140px;
  min-width: 0;
  font-weight: 500;
  overflow-wrap: break-word;
}

.cochange-commit-detail {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding-top: 5px;
  border-top: 1px dashed var(--color-border);
  font-size: 11.5px;
  color: var(--color-muted);
  min-width: 0;
}

.cochange-commit-files {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.cochange-commit-file-chip {
  padding: 1px 6px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-surface);
  color: var(--blue);
  font-family: var(--font-mono);
  font-size: 11px;
  cursor: pointer;
  overflow-wrap: anywhere;
}

@container cochange-list (max-width: 440px) {
  .cochange-card-top {
    grid-template-columns: minmax(0, 1fr);
  }
  .cochange-score-box {
    flex-direction: row;
    align-items: baseline;
    gap: 8px;
  }
}
`

function formatWhen(ts: number | string | undefined): string {
  if (ts === undefined || ts === null || ts === '') return ''
  const d = typeof ts === 'string' ? new Date(ts) : new Date(ts > 0 && ts < 1_000_000_000_000 ? ts * 1000 : ts)
  if (Number.isNaN(d.getTime())) return String(ts)
  return formatDate(d, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function shortCommitSha(commit: CochangeCommitRef): string {
  return commit.short_sha || commit.sha.slice(0, 7)
}

function statusMessage(status: string | undefined, reason: string | null | undefined): string {
  if (reason?.trim()) return reason
  if (status === 'no_git') return tr('Chưa đo được: không tìm thấy công cụ Git trên máy.')
  if (status === 'not_repo') return tr('Chưa đo được: thư mục dự án không phải kho Git.')
  if (status === 'insufficient_history') return tr('Chưa đo được: lịch sử commit trong cửa sổ hiện tại chưa đủ dữ liệu đối chiếu.')
  if (status === 'shallow_clone') return tr('Lịch sử bị giới hạn (shallow clone): kết quả đồng thay đổi chỉ phản ánh các commit hiện có.')
  return tr('Chưa có dữ liệu đồng thay đổi từ lịch sử Git.')
}

/**
 * Danh sách tệp thường sửa cùng nhưng chưa xuất hiện trong diff hiện tại (`G036 G03`).
 * Luôn hiển thị mẫu số `max(changes_changed, changes_partner)`, điểm ghép `coupling_max`,
 * danh sách commit chung bấm xem chi tiết được, và khẳng định đây là gợi ý lịch sử Git (không phải cạnh đồ thị).
 */
export function CochangePartnerList({
  data,
  loading = false,
  error = null,
  onOpenCode,
  onSelectCommit,
  onOpenCommitDiff,
  onAskNex,
  onReload,
  defaultExpanded = false
}: CochangePartnerListProps) {
  const [expandedPartners, setExpandedPartners] = useState<Record<string, boolean>>({})
  const [selectedCommitByPartner, setSelectedCommitByPartner] = useState<Record<string, string>>({})

  const togglePartnerCommits = (partnerKey: string) => {
    setExpandedPartners((prev) => ({
      ...prev,
      [partnerKey]: !(prev[partnerKey] ?? defaultExpanded)
    }))
  }

  const missingPartners = data?.missing_partners ?? []
  const status = data?.status ?? 'ok'
  const isUnmeasured = status === 'no_git' || status === 'not_repo' || status === 'insufficient_history'
  const isShallow = status === 'shallow_clone'

  return (
    <section className="cochange-root" aria-label={tr('Tệp thường đổi cùng nhưng chưa sửa')}>
      <style>{COCHANGE_CSS}</style>

      <header className="cochange-header">
        <div className="cochange-title-group">
          <h4 className="cochange-title">{tr('Thường đổi cùng (Gợi ý chưa sửa)')}</h4>
          <span className="cochange-badge">{tr('Gợi ý lịch sử Git · Không phải cạnh đồ thị')}</span>
        </div>
        {onReload && (
          <button type="button" className="cochange-btn" disabled={loading} onClick={onReload}>
            <Icon name="refresh" size={12} />
            <span>{tr('Làm mới')}</span>
          </button>
        )}
      </header>

      {data && (
        <div className="cochange-meta-bar">
          {data.window?.since && (
            <span>
              {tr('Cửa sổ')}: <strong className="mono">{data.window.since}</strong>
              {data.window.window_days ? ` (${formatNumber(data.window.window_days)} ngày)` : ''}
            </span>
          )}
          {typeof data.window?.commit_count === 'number' && (
            <span>
              {tr('{n} commit đã quét', { n: formatNumber(data.window.commit_count) })}
            </span>
          )}
          {typeof data.min_co_changes === 'number' && (
            <span>
              {tr('Ngưỡng tối thiểu')}: <strong className="mono">{data.min_co_changes}</strong>
            </span>
          )}
          {typeof data.min_coupling === 'number' && (
            <span>
              {tr('coupling_max ≥ {v}', { v: data.min_coupling.toFixed(2) })}
            </span>
          )}
        </div>
      )}

      {loading && (
        <p role="status" className="cochange-empty">
          {tr('Đang phân tích lịch sử đồng thay đổi…')}
        </p>
      )}

      {error && (
        <p role="alert" className="cochange-alert is-error">
          {msgText(error)}
        </p>
      )}

      {!loading && !error && data && isUnmeasured && (
        <div role="status" className="cochange-alert">
          <strong>{tr('Chưa đo được')}</strong> — {statusMessage(status, data.reason)}
        </div>
      )}

      {!loading && !error && data && isShallow && (
        <div role="status" className="cochange-alert">
          <strong>{tr('Shallow clone')}</strong> · {statusMessage(status, data.reason)}
        </div>
      )}

      {!loading && !error && !data && (
        <p className="cochange-empty">{tr('Chưa có dữ liệu đồng thay đổi cho lần sửa hiện tại.')}</p>
      )}

      {!loading && !error && data && !isUnmeasured && missingPartners.length === 0 && (
        <p className="cochange-empty">
          {tr('Không có tệp đối tác nào bị bỏ quên trong cửa sổ lịch sử hiện tại (mẫu số max).')}
        </p>
      )}

      {!loading && !error && !isUnmeasured && missingPartners.length > 0 && (
        <ul className="cochange-list">
          {missingPartners.map((partner) => {
            const key = `${partner.changed_file}::${partner.partner_file}`
            const isExpanded = expandedPartners[key] ?? defaultExpanded
            const activeCommitSha = selectedCommitByPartner[key] ?? null
            const pct = Math.round(partner.coupling_max * 100)

            return (
              <li key={key} className="cochange-card">
                <div className="cochange-card-top">
                  <div className="cochange-files">
                    <div className="cochange-file-row">
                      <span className="cochange-file-label">{tr('Đã sửa')}:</span>
                      {onOpenCode ? (
                        <button
                          type="button"
                          className="cochange-file-btn"
                          title={partner.changed_file}
                          onClick={() => onOpenCode(partner.changed_file, 1)}
                        >
                          {breakablePath(partner.changed_file)}
                        </button>
                      ) : (
                        <span className="mono">{breakablePath(partner.changed_file)}</span>
                      )}
                    </div>
                    <div className="cochange-file-row">
                      <span className="cochange-file-label">{tr('Chưa sửa cùng')}:</span>
                      {onOpenCode ? (
                        <button
                          type="button"
                          className="cochange-file-btn"
                          title={partner.partner_file}
                          onClick={() => onOpenCode(partner.partner_file, 1)}
                        >
                          <strong>{breakablePath(partner.partner_file)}</strong>
                        </button>
                      ) : (
                        <strong className="mono">{breakablePath(partner.partner_file)}</strong>
                      )}
                    </div>
                  </div>

                  <div className="cochange-score-box" aria-label={tr('Điểm ghép coupling_max')}>
                    <span className="cochange-score-value">
                      coupling_max {partner.coupling_max.toFixed(2)} ({pct}%)
                    </span>
                    <span className="cochange-score-denom">
                      {tr('{co}/{denom} (mẫu số max)', {
                        co: formatNumber(partner.co_changes),
                        denom: formatNumber(partner.max_denom)
                      })}
                    </span>
                  </div>
                </div>

                <div className="cochange-card-stats">
                  <span>
                    {tr('Tần suất đổi: {a} vs {b}', {
                      a: formatNumber(partner.changes_changed),
                      b: formatNumber(partner.changes_partner)
                    })}
                  </span>
                  {partner.cross_cluster && (
                    <span className="cochange-badge is-warn">{tr('Vượt cụm')}</span>
                  )}
                  <span className="cochange-badge">{tr('Không tự tạo cạnh đồ thị')}</span>
                </div>

                <div className="cochange-card-actions">
                  <button
                    type="button"
                    className="cochange-btn"
                    aria-expanded={isExpanded}
                    onClick={() => togglePartnerCommits(key)}
                  >
                    <Icon name="history" size={12} />
                    <span>
                      {isExpanded
                        ? tr('Ẩn {n} commit chung', { n: partner.shared_commits.length })
                        : tr('Xem {n} commit chung', { n: partner.shared_commits.length })}
                    </span>
                  </button>
                  {onAskNex && (
                    <button type="button" className="cochange-btn" onClick={() => onAskNex(partner)}>
                      <Icon name="chat" size={12} />
                      <span>{tr('Hỏi Nex')}</span>
                    </button>
                  )}
                </div>

                {isExpanded && (
                  <div className="cochange-commits-wrap">
                    {partner.shared_commits.length === 0 ? (
                      <p className="cochange-empty">{tr('Không có danh sách commit chung chi tiết.')}</p>
                    ) : (
                      <ul className="cochange-commit-list">
                        {partner.shared_commits.map((commit) => {
                          const isSelected = activeCommitSha === commit.sha
                          return (
                            <li key={`${key}:${commit.sha}`} className="cochange-commit-item">
                              <button
                                type="button"
                                className="cochange-commit-btn"
                                aria-expanded={isSelected}
                                onClick={() => {
                                  setSelectedCommitByPartner((prev) => ({
                                    ...prev,
                                    [key]: prev[key] === commit.sha ? '' : commit.sha
                                  }))
                                  onSelectCommit?.(commit, partner)
                                }}
                              >
                                <span className="cochange-sha">{shortCommitSha(commit)}</span>
                                <span className="cochange-commit-subject">{commit.subject || tr('(Không có tiêu đề)')}</span>
                                {commit.author && <span className="cochange-badge">{commit.author}</span>}
                              </button>

                              {isSelected && (
                                <div className="cochange-commit-detail">
                                  <div>
                                    <span>SHA: <code className="mono">{commit.sha}</code></span>
                                    {commit.timestamp && (
                                      <span> · {formatWhen(commit.timestamp)}</span>
                                    )}
                                  </div>
                                  {commit.files && commit.files.length > 0 && (
                                    <ul className="cochange-commit-files" aria-label={tr('Tệp trong commit chung')}>
                                      {commit.files.map((filePath) => (
                                        <li key={`${commit.sha}:${filePath}`}>
                                          {onOpenCode ? (
                                            <button
                                              type="button"
                                              className="cochange-commit-file-chip"
                                              onClick={() => onOpenCode(filePath, 1)}
                                            >
                                              {breakablePath(filePath)}
                                            </button>
                                          ) : (
                                            <span className="cochange-commit-file-chip">{breakablePath(filePath)}</span>
                                          )}
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                  {onOpenCommitDiff && (
                                    <div>
                                      <button
                                        type="button"
                                        className="cochange-btn"
                                        onClick={() => onOpenCommitDiff(partner.partner_file, commit.sha)}
                                      >
                                        {tr('Xem diff {file} tại {sha}', {
                                          file: partner.partner_file,
                                          sha: shortCommitSha(commit)
                                        })}
                                      </button>
                                    </div>
                                  )}
                                </div>
                              )}
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
