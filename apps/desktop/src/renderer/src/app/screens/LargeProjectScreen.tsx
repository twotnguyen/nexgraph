import type { ProjectSummary, ScanInfo } from '@nexgraph/contracts/graph-types'
import { vi, tr } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import { Icon } from '../../shared/ui/icons'
import './welcome.css'

interface Props {
  project: ProjectSummary
  scan: ScanInfo
  /** `null` = lập chỉ mục toàn bộ dự án. */
  onChoose: (subdir: string | null) => void
  onCancel: () => void
}

function formatDuration(seconds: number): string {
  const s = Math.max(1, Math.round(seconds))
  if (s < 60) return tr('~{s} giây', { s })
  const m = Math.floor(s / 60)
  const rem = s % 60
  return rem > 0 ? tr('~{m} phút {s} giây', { m, s: rem }) : tr('~{m} phút', { m })
}

function formatRam(mb: number): string {
  if (mb >= 1024) return `~${(mb / 1024).toFixed(1)} GB`
  return `~${formatNumber(Math.round(mb))} MB`
}

export function LargeProjectScreen({ project, scan, onChoose, onCancel }: Props) {
  const preflight = scan.preflight
  const langEntries = preflight
    ? Object.entries(preflight.language_breakdown).sort((a, b) => (b[1].loc - a[1].loc) || (b[1].files - a[1].files)).slice(0, 8)
    : []
  const suggestedSubdirs = preflight?.suggested_subdirs?.length ? preflight.suggested_subdirs : null
  const unreadableCount = Math.max(scan.unreadable_count ?? 0, scan.unreadable_paths?.length ?? 0)

  return (
    <main className="screen task-screen welcome-page large-wu">
      <div className="welcome">
        <header className="welcome-head">
          <span className="welcome-icon"><Icon name="folder" size={22} /></span>
          <div><h1>{project.name}</h1><p>{tr('Chọn phạm vi lập chỉ mục')}</p></div>
        </header>
        <div className="inline-message warning">{vi.large.message(scan.files, scan.threshold)}</div>
        {preflight && (
          <section className="welcome-section preflight-card" aria-label={tr('Dự báo lập chỉ mục')}>
            <h2 className="welcome-section-title">{tr('Dự báo tài nguyên (Preflight)')}</h2>
            <div className="preflight-metrics">
              <div className="preflight-metric">
                <strong>{formatDuration(preflight.estimated_seconds)}</strong>
                <span>{tr('Thời gian ước tính')}</span>
              </div>
              <div className="preflight-metric">
                <strong>{formatRam(preflight.estimated_ram_mb)}</strong>
                <span>{tr('RAM đỉnh ước tính')}</span>
              </div>
              <div className="preflight-metric">
                <strong>{formatNumber(preflight.total_loc)}</strong>
                <span>{tr('Tổng dòng mã (LOC)')}</span>
              </div>
            </div>
            {langEntries.length > 0 && (
              <div className="preflight-langs" role="list" aria-label={tr('Phân bổ ngôn ngữ')}>
                {langEntries.map(([lang, stats]) => (
                  <span key={lang} role="listitem" className="preflight-lang-pill">
                    <b>{lang}</b>
                    <span className="muted">{formatNumber(stats.files)} {tr('tệp')} · {formatNumber(stats.loc)} LOC</span>
                  </span>
                ))}
              </div>
            )}
          </section>
        )}
        {unreadableCount > 0 && (
          <div className="inline-message warning" role="status">
            {tr('{n} mục không đọc được khi quét — kiểm tra quyền đọc của các mục đó.', { n: unreadableCount })}
          </div>
        )}
        {suggestedSubdirs ? (
          <section className="welcome-section" aria-labelledby="large-dirs">
            <h2 id="large-dirs" className="welcome-section-title">{tr('Gợi ý thư mục con')}</h2>
            <p className="welcome-hint">{vi.large.hint}</p>
            <ul className="welcome-list">
              {suggestedSubdirs.map((d) => (
                <li key={d.path}>
                  <button type="button" className="welcome-row" onClick={() => onChoose(d.path)}>
                    <Icon name="folder" size={14} />
                    <span className="welcome-row-main mono">{d.path}</span>
                    <span className="welcome-row-meta">
                      {vi.large.files(d.files)} · {formatNumber(d.loc)} LOC · {formatDuration(d.estimated_seconds)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : scan.top_dirs.length > 0 && (
          <section className="welcome-section" aria-labelledby="large-dirs">
            <h2 id="large-dirs" className="welcome-section-title">{tr('Thư mục con')}</h2>
            <p className="welcome-hint">{vi.large.hint}</p>
            <ul className="welcome-list">
              {scan.top_dirs.map((d) => (
                <li key={d.path}>
                  <button type="button" className="welcome-row" onClick={() => onChoose(d.path)}>
                    <Icon name="folder" size={14} />
                    <span className="welcome-row-main mono">{d.path}</span>
                    <span className="welcome-row-meta">{vi.large.files(d.files)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        <div className="actions welcome-actions">
          <button type="button" onClick={onCancel}>{vi.large.cancel}</button>
          <button type="button" className="primary" onClick={() => onChoose(null)}>{vi.large.all}</button>
        </div>
      </div>
    </main>
  )
}
