/**
 * Góc nhìn "Thống kê": số liệu tổng quan của lược đồ và các bảng xếp hạng (nhiều cột nhất, được và đi tham chiếu nhiều nhất,
 * bảng đứng riêng, bảng thiếu khoá chính). Là tài liệu chứ không phải sơ đồ nên không có canvas; thanh ngang vẽ bằng HTML
 * một màu mực, chỉ bảng đang chọn dùng màu nhấn. Bấm tên bảng để chọn và mở Inspector như các góc nhìn khác.
 * Số liệu tính trên bảng đang lọc (xem `statsView.ts`).
 */
import { useCallback, useMemo, useState } from 'react'
import type { DbDiagnostic, DbRelation, DbTable } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'
import { errorMsg } from '../../../shared/lib/errorText'
import { msgText, type Message } from '../../../shared/lib/messages'
import { DbCopyButton, useCopyFeedback } from '../DbCopyButton'
import { statsToMarkdown } from '../lib/statsMarkdown'
import { groupDiagnostics, ruleLabel } from '../lib/diagnosticGroups'
import { statsSections, statsTiles, statsZeroNote } from '../lib/statsSections'
import { buildDbStats, type StatsList, type StatsRanking } from '../lib/statsView'

export interface StatsModeProps {
  /** Bảng và quan hệ đã qua bộ lọc tìm kiếm và schema. */
  tables: DbTable[]
  relations: DbRelation[]
  /** Số enum và chẩn đoán trong cùng phạm vi với `tables`. */
  enumCount?: number
  diagnostics?: readonly DbDiagnostic[]
  selectedTableId: string | null
  onSelectTable: (tableId: string) => void
  onResetFilters: () => void
}

function CappedNote({ shown, total }: { shown: number; total: number }) {
  if (total <= shown) return null
  return (
    <p className="db-stats-capped">
      {tr('Hiện {shown}/{total} bảng.', { shown, total, totalCount: total })}
    </p>
  )
}

function BarsCard({
  title,
  note,
  empty,
  ranking,
  selectedTableId,
  onSelectTable
}: {
  title: string
  note: string
  empty: string
  ranking: StatsRanking
  selectedTableId: string | null
  onSelectTable: (tableId: string) => void
}) {
  const max = ranking.rows[0]?.value ?? 0
  return (
    <section className="db-stats-card" aria-label={title}>
      <h3 className="db-stats-card-title">{title}</h3>
      <p className="db-stats-note">{note}</p>
      {ranking.rows.length === 0 ? (
        <p className="db-stats-empty">{empty}</p>
      ) : (
        <ol className="db-stats-bars">
          {ranking.rows.map((row) => (
            <li key={row.tableId} className={`db-stats-bar${row.tableId === selectedTableId ? ' is-selected' : ''}`}>
              <button type="button" className="db-stats-name" title={row.label} onClick={() => onSelectTable(row.tableId)}>
                {row.label}
              </button>
              <span className="db-stats-track" aria-hidden="true">
                <span className="db-stats-fill" style={{ width: `${max > 0 ? Math.max(4, Math.round((row.value / max) * 100)) : 0}%` }} />
              </span>
              <span className="db-stats-value">{row.value}</span>
            </li>
          ))}
        </ol>
      )}
      <CappedNote shown={ranking.rows.length} total={ranking.total} />
    </section>
  )
}

function ListCard({
  title,
  note,
  empty,
  list,
  selectedTableId,
  onSelectTable
}: {
  title: string
  note: string
  empty: string
  list: StatsList
  selectedTableId: string | null
  onSelectTable: (tableId: string) => void
}) {
  return (
    <section className="db-stats-card" aria-label={title}>
      <h3 className="db-stats-card-title">{title}</h3>
      <p className="db-stats-note">{note}</p>
      {list.rows.length === 0 ? (
        <p className="db-stats-empty">{empty}</p>
      ) : (
        <ul className="db-stats-names">
          {list.rows.map((row) => (
            <li key={row.tableId} className={row.tableId === selectedTableId ? 'is-selected' : undefined}>
              <button type="button" className="db-stats-name" title={row.label} onClick={() => onSelectTable(row.tableId)}>
                {row.label}
              </button>
            </li>
          ))}
        </ul>
      )}
      <CappedNote shown={list.rows.length} total={list.total} />
    </section>
  )
}

const NO_DIAGNOSTICS: readonly DbDiagnostic[] = []

export function StatsMode({ tables, relations, enumCount = 0, diagnostics = NO_DIAGNOSTICS, selectedTableId, onSelectTable, onResetFilters }: StatsModeProps) {
  const stats = useMemo(() => buildDbStats(tables, relations, enumCount), [tables, relations, enumCount])
  const diagnosticGroups = useMemo(() => {
    const ids = new Set(tables.map((table) => table.id))
    return groupDiagnostics(diagnostics.filter((diag) => ids.has(diag.table_id)))
  }, [tables, diagnostics])
  const [copyError, setCopyError] = useState<Message | null>(null)
  const onCopyError = useCallback((error: unknown) => setCopyError(errorMsg(error)), [])
  const { copied, copy } = useCopyFeedback(onCopyError)

  const handleCopy = () => {
    setCopyError(null)
    copy(statsToMarkdown(stats))
  }

  if (tables.length === 0) {
    return (
      <div className="db-zero-state">
        <div className="db-zero-card">
          <h2>{tr('Không tìm thấy bảng để thống kê')}</h2>
          <p>{tr('Thử từ khoá khác hoặc bỏ lọc schema để xem lại toàn bộ lược đồ.')}</p>
          <div className="db-zero-actions">
            <button type="button" className="db-tool-btn" onClick={onResetFilters}>
              {tr('Xoá bộ lọc')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  const tiles = statsTiles(stats.summary)
  const zeroNote = statsZeroNote(stats.summary)
  const shared = { selectedTableId, onSelectTable }

  return (
    <section className="db-doc-area db-stats" aria-label={tr('Thống kê lược đồ')}>
      <header className="db-doc-head">
        <div>
          <h2 className="db-doc-title">{tr('Thống kê lược đồ')}</h2>
          <p className="db-doc-hint">{tr('Số liệu tính trên các bảng đang lọc. Bấm tên bảng để xem chi tiết và liên kết với mã nguồn.')}</p>
        </div>
        <div className="db-doc-actions">
          <span className="db-sr-only" role="status">
            {copied && tr('Đã sao chép thống kê')}
          </span>
          {copyError && (
            <span className="db-doc-status is-error" role="alert">
              {msgText(copyError)}
            </span>
          )}
          <DbCopyButton label={tr('Sao chép Markdown')} copied={copied} onClick={handleCopy} />
        </div>
      </header>
      <dl className="db-stats-tiles">
        {tiles.map((tile) => (
          <div key={tile.label} className="db-stats-tile">
            <dt>{tile.label}</dt>
            <dd>{tile.value}</dd>
          </div>
        ))}
      </dl>
      {zeroNote && <p className="db-stats-note">{zeroNote}</p>}
      <div className="db-stats-grid">
        {diagnosticGroups.length > 0 && (
          <section className="db-stats-card" aria-label={tr('Chẩn đoán theo nhóm')}>
            <h3 className="db-stats-card-title">{tr('Chẩn đoán theo nhóm')}</h3>
            <p className="db-stats-note">{tr('Số vấn đề của từng loại trong phạm vi đang xem.')}</p>
            <ul className="db-stats-diag">
              {diagnosticGroups.map((group) => (
                <li key={group.rule} className={`is-${group.severity}`}>
                  <span>{ruleLabel(group.rule)}</span>
                  <span className="db-stats-value">{group.items.length}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {statsSections(stats).map((section) =>
          section.kind === 'bars' ? (
            <BarsCard
              key={section.title}
              title={section.title}
              note={section.note}
              empty={section.empty}
              ranking={section.ranking}
              {...shared}
            />
          ) : (
            <ListCard
              key={section.title}
              title={section.title}
              note={section.note}
              empty={section.empty}
              list={section.list}
              {...shared}
            />
          )
        )}
      </div>
    </section>
  )
}
