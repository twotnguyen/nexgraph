/**
 * Góc nhìn "Thống kê": số liệu tổng quan của lược đồ và các bảng xếp hạng (nhiều cột nhất, được và đi tham chiếu nhiều nhất,
 * bảng đứng riêng, bảng thiếu khoá chính). Là tài liệu chứ không phải sơ đồ nên không có canvas; thanh ngang vẽ bằng HTML
 * một màu mực, chỉ bảng đang chọn dùng màu nhấn. Bấm tên bảng để chọn và mở Inspector như các góc nhìn khác.
 * Số liệu tính trên bảng đang lọc (xem `statsView.ts`).
 */
import { useMemo } from 'react'
import type { DbRelation, DbTable } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'
import { buildDbStats, type StatsList, type StatsRanking } from '../lib/statsView'

export interface StatsModeProps {
  /** Bảng và quan hệ đã qua bộ lọc tìm kiếm và schema. */
  tables: DbTable[]
  relations: DbRelation[]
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

export function StatsMode({ tables, relations, selectedTableId, onSelectTable, onResetFilters }: StatsModeProps) {
  const stats = useMemo(() => buildDbStats(tables, relations), [tables, relations])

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

  const { summary } = stats
  const tiles: { label: string; value: string }[] = [
    { label: tr('Bảng'), value: String(summary.tables) },
    { label: tr('View'), value: String(summary.views) },
    { label: tr('Cột'), value: String(summary.columns) },
    { label: tr('Khoá ngoại'), value: String(summary.foreignKeys) },
    { label: tr('Cột trung bình mỗi bảng'), value: String(summary.avgColumns) },
    { label: tr('Bảng không có khoá chính'), value: String(summary.withoutPk) },
    { label: tr('Bảng đứng riêng'), value: String(summary.standalone) }
  ]
  const shared = { selectedTableId, onSelectTable }

  return (
    <section className="db-doc-area db-stats" aria-label={tr('Thống kê lược đồ')}>
      <header className="db-doc-head">
        <div>
          <h2 className="db-doc-title">{tr('Thống kê lược đồ')}</h2>
          <p className="db-doc-hint">{tr('Số liệu tính trên các bảng đang lọc. Bấm tên bảng để xem chi tiết và liên kết với mã nguồn.')}</p>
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
      <div className="db-stats-grid">
        <BarsCard
          title={tr('Bảng nhiều cột nhất')}
          note={tr('Số cột của mỗi bảng. Bảng quá rộng thường gánh nhiều việc cùng lúc.')}
          empty={tr('Chưa có bảng nào có cột.')}
          ranking={stats.mostColumns}
          {...shared}
        />
        <BarsCard
          title={tr('Được tham chiếu nhiều nhất')}
          note={tr('Số bảng khác có khoá ngoại trỏ tới bảng này: thường là bảng trung tâm của lược đồ.')}
          empty={tr('Chưa có khoá ngoại nào nối các bảng trong phạm vi này.')}
          ranking={stats.mostReferenced}
          {...shared}
        />
        <BarsCard
          title={tr('Tham chiếu nhiều bảng nhất')}
          note={tr('Số bảng khác mà bảng này có khoá ngoại trỏ tới: càng nhiều càng phụ thuộc.')}
          empty={tr('Chưa có khoá ngoại nào nối các bảng trong phạm vi này.')}
          ranking={stats.mostReferencing}
          {...shared}
        />
        <ListCard
          title={tr('Bảng đứng riêng')}
          note={tr('Không có khoá ngoại đi hay đến bảng khác trong phạm vi đang xem.')}
          empty={tr('Mọi bảng đều nối với ít nhất một bảng khác.')}
          list={stats.standalone}
          {...shared}
        />
        <ListCard
          title={tr('Bảng không có khoá chính')}
          note={tr('Nên kiểm tra: không có khoá chính thì khó xác định từng dòng của bảng.')}
          empty={tr('Mọi bảng đều có khoá chính.')}
          list={stats.withoutPk}
          {...shared}
        />
      </div>
    </section>
  )
}
