import type { DocDriftItem, DocDriftKind, DocDriftReport, DocDriftStatus } from '@nexgraph/contracts/m4-review'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { msgText, type Message } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'
import { breakablePath } from '../../shared/ui/ViewShell'

export interface DocDriftPanelProps {
  projectId?: string
  report: DocDriftReport | null
  loading?: boolean
  error?: Message | null
  embedded?: boolean
  onRetry?: () => void
  onOpenCode?: (file: string, line?: number) => void
  onOpenHunk?: (ref: { file: string; base_sha?: string | null; head_sha?: string | null }) => void
  onAskNex?: (item: DocDriftItem) => void
}

type StatusFilter = 'all' | 'missing_target' | 'renamed' | 'unindexed' | 'conflict'

function renderInlineCodeText(text?: string | null): ReactNode {
  if (!text) return text ?? ''
  if (!text.includes('`')) return text
  const parts = text.split(/`([^`]+)`/g)
  let offset = 0
  return parts.map((part, idx) => {
    const start = offset
    offset += part.length + 1
    return idx % 2 === 1 ? (
      <code key={`${start}:${part}`} className="doc-drift-code-chip">
        {part}
      </code>
    ) : (
      part
    )
  })
}

const STATUS_FILTERS: readonly StatusFilter[] = ['all', 'missing_target', 'renamed', 'unindexed', 'conflict']

const DOC_DRIFT_CSS = `
.doc-drift-root {
  container-type: inline-size;
  container-name: doc-drift;
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  overflow-x: hidden;
  color: var(--color-text);
  word-break: normal;
}

.doc-drift-root.is-standalone {
  padding: 14px 16px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--panel);
}

.doc-drift-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 12px;
  min-width: 0;
  max-width: 100%;
}

.doc-drift-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1 1 240px;
}

.doc-drift-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.doc-drift-title {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
  color: var(--color-text);
}

.doc-drift-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  font-size: 11.5px;
  color: var(--color-muted);
  min-width: 0;
}

.doc-drift-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.doc-drift-filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.doc-drift-filter-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  padding: 3px 9px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.doc-drift-filter-btn:hover {
  border-color: color-mix(in srgb, var(--blue) 45%, var(--color-border));
}

.doc-drift-filter-btn[aria-pressed='true'] {
  border-color: var(--blue);
  background: var(--accent-soft);
  color: var(--blue);
  font-weight: 650;
}

.doc-drift-filter-count {
  font-variant-numeric: tabular-nums;
  font-size: 10.5px;
  color: var(--color-muted);
}

.doc-drift-filter-btn[aria-pressed='true'] .doc-drift-filter-count {
  color: var(--blue);
}

.doc-drift-search {
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 12px;
  flex: 1 1 180px;
  max-width: 280px;
  min-width: 0;
}

.doc-drift-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  padding: 3px 9px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
}

.doc-drift-btn:hover {
  border-color: color-mix(in srgb, var(--blue) 45%, var(--color-border));
}

.doc-drift-filter-btn:focus-visible,
.doc-drift-btn:focus-visible,
.doc-drift-link:focus-visible,
.doc-drift-search:focus-visible {
  outline: 2px solid var(--focus-ring, var(--blue));
  outline-offset: 1px;
}

.doc-drift-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--amber) 45%, var(--color-border));
  border-radius: 8px;
  background: var(--amber-soft);
  color: var(--amber);
  font-size: 12px;
  line-height: 1.45;
  min-width: 0;
}

.doc-drift-banner.is-error {
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  background: var(--error-soft);
  color: var(--color-error-red);
}

.doc-drift-empty {
  margin: 0;
  padding: 12px;
  border: 1px dashed var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.45;
}

.doc-drift-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
}

.doc-drift-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.doc-drift-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.doc-drift-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.doc-drift-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--panel);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.35;
  white-space: nowrap;
}

.doc-drift-pill[data-status='missing_target'],
.doc-drift-pill[data-status='conflict'] {
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  background: var(--error-soft);
  color: var(--color-error-red);
}

.doc-drift-pill[data-status='renamed'] {
  border-color: color-mix(in srgb, var(--amber) 45%, var(--color-border));
  background: var(--amber-soft);
  color: var(--amber);
}

.doc-drift-pill[data-status='unindexed'] {
  border-color: color-mix(in srgb, var(--blue) 40%, var(--color-border));
  background: var(--accent-soft);
  color: var(--blue);
}

.doc-drift-pill[data-status='ok'] {
  border-color: color-mix(in srgb, var(--green) 45%, var(--color-border));
  background: var(--success-soft);
  color: var(--green);
}

.doc-drift-pill.is-redacted {
  border-color: color-mix(in srgb, var(--teal) 45%, var(--color-border));
  background: color-mix(in srgb, var(--teal) 14%, var(--color-surface));
  color: var(--teal);
}

.doc-drift-sides {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  gap: 8px;
  align-items: stretch;
  min-width: 0;
}

.doc-drift-root.is-compact .doc-drift-sides {
  grid-template-columns: minmax(0, 1fr);
}

@container doc-drift (max-width: 680px) {
  .doc-drift-sides {
    grid-template-columns: minmax(0, 1fr);
  }
  .doc-drift-bridge {
    display: none;
  }
}

.doc-drift-side {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--panel);
  min-width: 0;
  box-sizing: border-box;
}

.doc-drift-side-label {
  font-size: 10.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: var(--color-muted);
}

.doc-drift-bridge {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-muted);
  font-size: 13px;
  font-weight: 600;
  padding: 0 2px;
}

.doc-drift-root.is-compact .doc-drift-bridge {
  display: none;
}

.doc-drift-link {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--blue);
  font-family: var(--font-mono);
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
  max-width: 100%;
  overflow-wrap: break-word;
  word-break: normal;
}

.doc-drift-link:hover {
  text-decoration: underline;
}

.doc-drift-path-text {
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--color-text);
  overflow-wrap: break-word;
  word-break: normal;
}

.doc-drift-kv {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  font-size: 11.5px;
  color: var(--color-muted);
  min-width: 0;
}

.doc-drift-code-chip {
  padding: 1px 6px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-surface);
  color: var(--color-text);
  font-family: var(--font-mono);
  font-size: 11px;
  max-width: 100%;
  overflow-wrap: break-word;
}

.doc-drift-reason {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--color-text);
  overflow-wrap: break-word;
}

.doc-drift-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
`

function statusLabel(status: DocDriftStatus | 'all'): string {
  switch (status) {
    case 'all':
      return tr('Tất cả')
    case 'missing_target':
      return tr('Mất đích')
    case 'renamed':
      return tr('Đổi tên')
    case 'unindexed':
      return tr('Chưa quét')
    case 'conflict':
      return tr('Mâu thuẫn')
    case 'ok':
      return tr('Khớp')
    default:
      return String(status)
  }
}

function kindLabel(kind: DocDriftKind): string {
  switch (kind) {
    case 'markdown_link':
      return tr('Liên kết tài liệu')
    case 'symbol_ref':
      return tr('Tham chiếu symbol')
    case 'diagram_ref':
      return tr('Sơ đồ / hình')
    case 'yaml_json_key_drift':
      return tr('Khoá YAML/JSON')
    default:
      return String(kind)
  }
}

function yamlChangeLabel(change: string): string {
  switch (change) {
    case 'added':
      return tr('Thêm khoá')
    case 'removed':
      return tr('Xoá khoá')
    case 'renamed':
      return tr('Đổi tên khoá')
    case 'type_changed':
      return tr('Đổi kiểu khoá')
    default:
      return change
  }
}

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : '—'
}

/**
 * Giao diện đối chiếu sai lệch tài liệu / khoá cấu hình hai phía (`G037 G09`).
 * Nhúng được vào `Báo cáo › Sai lệch` hoặc xem nhanh từ `ChangesPanel`.
 */
export function DocDriftPanel({
  projectId,
  report,
  loading = false,
  error = null,
  embedded = false,
  onRetry,
  onOpenCode,
  onOpenHunk,
  onAskNex
}: DocDriftPanelProps) {
  useLocale()
  const rootRef = useRef<HTMLElement>(null)
  const [compact, setCompact] = useState(false)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [query, setQuery] = useState('')

  useEffect(() => {
    void projectId
    setStatusFilter('all')
    setQuery('')
  }, [projectId])

  useEffect(() => {
    const el = rootRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const obs = new ResizeObserver(([entry]) => {
      setCompact(entry.contentRect.width < 720)
    })
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  const items = useMemo(() => report?.items ?? [], [report])

  const countsByStatus = useMemo(() => {
    const summary = report?.summary
    const counts: Record<StatusFilter, number> = {
      all: items.length,
      missing_target: summary?.missing_target ?? items.filter((i) => i.status === 'missing_target').length,
      renamed: summary?.renamed ?? items.filter((i) => i.status === 'renamed').length,
      unindexed: summary?.unindexed ?? items.filter((i) => i.status === 'unindexed').length,
      conflict: summary?.conflict ?? items.filter((i) => i.status === 'conflict').length
    }
    return counts
  }, [items, report?.summary])

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase()
    return items.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false
      if (!q) return true
      return (
        item.doc_file.toLowerCase().includes(q) ||
        item.target_ref.toLowerCase().includes(q) ||
        (item.code_file ?? '').toLowerCase().includes(q) ||
        (item.candidate_renamed_to ?? '').toLowerCase().includes(q) ||
        (item.yaml_json_key_drift?.key_path ?? '').toLowerCase().includes(q) ||
        item.reason.toLowerCase().includes(q)
      )
    })
  }, [items, statusFilter, query])

  const hasRedactedConfigItems = useMemo(
    () => items.some((it) => Boolean(it.yaml_json_key_drift?.values_redacted)),
    [items]
  )

  return (
    <section
      ref={rootRef}
      className={`doc-drift-root${embedded ? '' : ' is-standalone'}${compact ? ' is-compact' : ''}`}
      aria-label={tr('Sai lệch tài liệu & cấu hình')}
    >
      <style>{DOC_DRIFT_CSS}</style>

      <header className="doc-drift-header">
        <div className="doc-drift-title-wrap">
          <div className="doc-drift-title-row">
            <h3 className="doc-drift-title">{tr('Sai lệch tài liệu & cấu hình (G09)')}</h3>
            {hasRedactedConfigItems && (
              <span className="doc-drift-pill is-redacted">
                {tr('Giá trị bí mật đã được che')}
              </span>
            )}
          </div>
          <div className="doc-drift-meta">
            <span>
              {tr('Mất đích {m} · Đổi tên {r} · Chưa quét {u} · Mâu thuẫn {c}', {
                m: formatNumber(countsByStatus.missing_target),
                r: formatNumber(countsByStatus.renamed),
                u: formatNumber(countsByStatus.unindexed),
                c: formatNumber(countsByStatus.conflict)
              })}
            </span>
            {(report?.base_sha || report?.head_sha) && (
              <span className="mono">
                {shortSha(report?.base_sha)} → {shortSha(report?.head_sha)}
              </span>
            )}
          </div>
        </div>

        {onRetry && (
          <button type="button" className="doc-drift-btn" disabled={loading} onClick={onRetry}>
            <Icon name="refresh" size={12} />
            <span>{tr('Làm mới')}</span>
          </button>
        )}
      </header>

      <div className="doc-drift-toolbar">
        <div className="doc-drift-filter-bar" role="group" aria-label={tr('Lọc trạng thái sai lệch')}>
          {STATUS_FILTERS.map((st) => (
            <button
              key={st}
              type="button"
              className="doc-drift-filter-btn"
              aria-pressed={statusFilter === st}
              onClick={() => setStatusFilter(st)}
            >
              <span>{statusLabel(st)}</span>
              <span className="doc-drift-filter-count">{formatNumber(countsByStatus[st])}</span>
            </button>
          ))}
        </div>

        <input
          type="search"
          className="doc-drift-search"
          aria-label={tr('Tìm sai lệch tài liệu')}
          placeholder={tr('Tìm tệp, symbol, khoá YAML/JSON…')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {loading && (
        <p role="status" className="doc-drift-empty">
          {tr('Đang đối chiếu sai lệch tài liệu và đường khoá cấu hình…')}
        </p>
      )}

      {error && (
        <div role="alert" className="doc-drift-banner is-error">
          <span>{tr('Không tải được báo cáo sai lệch: {err}', { err: msgText(error) })}</span>
          {onRetry && (
            <button type="button" className="doc-drift-btn" onClick={onRetry}>
              {tr('Thử lại')}
            </button>
          )}
        </div>
      )}

      {!loading && !error && report && report.comparable === false && (
        <div role="status" className="doc-drift-banner">
          <span>
            <strong>{tr('Chưa đối chiếu được hai phía')}</strong>
            {report.reason ? <> — {renderInlineCodeText(report.reason)}</> : null}
          </span>
        </div>
      )}

      {!loading && !error && !report && (
        <p className="doc-drift-empty">
          {tr('Chưa có dữ liệu đối chiếu sai lệch tài liệu. Chạy kiểm chứng để rà soát.')}
        </p>
      )}

      {!loading && !error && report && filteredItems.length === 0 && (
        <p className="doc-drift-empty">
          {items.length === 0
            ? tr('Không phát hiện sai lệch tài liệu hay đường khoá cấu hình.')
            : tr('Không có mục sai lệch nào khớp bộ lọc hiện tại.')}
        </p>
      )}

      {!loading && !error && report && filteredItems.length > 0 && (
        <ul className="doc-drift-list">
          {filteredItems.map((item) => {
            const yamlDrift = item.yaml_json_key_drift
            const codeTarget = item.code_file ?? item.candidate_renamed_to ?? null
            return (
              <li key={item.id} className="doc-drift-card">
                <div className="doc-drift-card-head">
                  <div className="doc-drift-badges">
                    <span className="doc-drift-pill" data-status={item.status}>
                      {statusLabel(item.status)}
                    </span>
                    <span className="doc-drift-pill">{kindLabel(item.kind)}</span>
                    {yamlDrift?.values_redacted && (
                      <span className="doc-drift-pill is-redacted">
                        {tr('Giá trị bí mật đã được che')}
                      </span>
                    )}
                  </div>
                  {(item.base_sha || item.head_sha) && (
                    <span className="mono muted small">
                      {shortSha(item.base_sha)} → {shortSha(item.head_sha)}
                    </span>
                  )}
                </div>

                <div className="doc-drift-sides">
                  {/* Phía 1: Tài liệu hoặc Khoá YAML/JSON */}
                  <div className="doc-drift-side">
                    <span className="doc-drift-side-label">
                      {yamlDrift ? tr('Cấu hình (Chỉ khoá YAML/JSON)') : tr('Tài liệu / Sơ đồ')}
                    </span>
                    {onOpenCode ? (
                      <button
                        type="button"
                        className="doc-drift-link"
                        onClick={() => onOpenCode(item.doc_file, item.doc_line ?? 1)}
                        title={`${item.doc_file}${item.doc_line ? `:${item.doc_line}` : ''}`}
                      >
                        <span>
                          {breakablePath(item.doc_file)}
                          {item.doc_line ? `:${item.doc_line}` : ''}
                        </span>
                      </button>
                    ) : (
                      <span className="doc-drift-path-text">
                        {breakablePath(item.doc_file)}
                        {item.doc_line ? `:${item.doc_line}` : ''}
                      </span>
                    )}

                    <div className="doc-drift-kv">
                      <span>{tr('Tham chiếu')}:</span>
                      <code className="doc-drift-code-chip">{item.target_ref}</code>
                    </div>

                    {yamlDrift && (
                      <div className="doc-drift-kv">
                        <span className="doc-drift-pill">{yamlChangeLabel(yamlDrift.change)}</span>
                        <code className="doc-drift-code-chip">
                          {yamlDrift.old_key_path && yamlDrift.new_key_path
                            ? `${yamlDrift.old_key_path} → ${yamlDrift.new_key_path}`
                            : yamlDrift.key_path}
                        </code>
                      </div>
                    )}
                  </div>

                  <div className="doc-drift-bridge" aria-hidden="true">↔</div>

                  {/* Phía 2: Mã nguồn / Symbol đích */}
                  <div className="doc-drift-side">
                    <span className="doc-drift-side-label">{tr('Mã nguồn / Symbol')}</span>
                    {codeTarget ? (
                      onOpenCode ? (
                        <button
                          type="button"
                          className="doc-drift-link"
                          onClick={() => onOpenCode(codeTarget, item.code_line ?? 1)}
                          title={`${codeTarget}${item.code_line ? `:${item.code_line}` : ''}`}
                        >
                          <span>
                            {breakablePath(codeTarget)}
                            {item.code_line ? `:${item.code_line}` : ''}
                          </span>
                        </button>
                      ) : (
                        <span className="doc-drift-path-text">
                          {breakablePath(codeTarget)}
                          {item.code_line ? `:${item.code_line}` : ''}
                        </span>
                      )
                    ) : (
                      <span className="muted small">
                        {item.status === 'unindexed'
                          ? tr('Nguồn chưa được lập chỉ mục — chưa coi là đã xoá')
                          : tr('Không còn tệp hoặc symbol đích tương ứng')}
                      </span>
                    )}

                    {item.candidate_renamed_to && (
                      <div className="doc-drift-kv">
                        <span>{tr('Đích đổi tên')}:</span>
                        {onOpenCode ? (
                          <button
                            type="button"
                            className="doc-drift-link"
                            onClick={() => onOpenCode(item.candidate_renamed_to as string, item.code_line ?? 1)}
                          >
                            {breakablePath(item.candidate_renamed_to)}
                          </button>
                        ) : (
                          <code className="doc-drift-code-chip">{breakablePath(item.candidate_renamed_to)}</code>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <p className="doc-drift-reason">{renderInlineCodeText(item.reason)}</p>

                {(onOpenCode || onOpenHunk || onAskNex) && (
                  <div className="doc-drift-actions">
                    {onOpenCode && (
                      <button
                        type="button"
                        className="doc-drift-btn"
                        onClick={() => onOpenCode(item.doc_file, item.doc_line ?? 1)}
                      >
                        {tr('Mở tài liệu')}
                      </button>
                    )}
                    {onOpenCode && codeTarget && (
                      <button
                        type="button"
                        className="doc-drift-btn"
                        onClick={() => onOpenCode(codeTarget, item.code_line ?? 1)}
                      >
                        {tr('Mở mã nguồn')}
                      </button>
                    )}
                    {onOpenHunk && (
                      <button
                        type="button"
                        className="doc-drift-btn"
                        onClick={() =>
                          onOpenHunk({
                            file: codeTarget ?? item.doc_file,
                            base_sha: item.base_sha ?? report.base_sha,
                            head_sha: item.head_sha ?? report.head_sha
                          })
                        }
                      >
                        {tr('Xem hunk')}
                      </button>
                    )}
                    {onAskNex && (
                      <button type="button" className="doc-drift-btn" onClick={() => onAskNex(item)}>
                        <Icon name="chat" size={12} />
                        <span>{tr('Hỏi Nex')}</span>
                      </button>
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
