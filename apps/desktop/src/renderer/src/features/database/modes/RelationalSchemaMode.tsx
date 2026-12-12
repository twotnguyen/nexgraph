/**
 * Góc nhìn "Lược đồ quan hệ": mỗi bảng một dòng theo ký pháp giáo trình, sao chép được vào báo cáo.
 *
 * Luật trình bày (tài liệu, không phải sơ đồ nên không áp ngân sách bản in): khoá chính gạch chân, khoá ngoại có tiền tố `#`,
 * bảng trung gian kèm nhãn "suy ra". Văn bản sao chép dùng `**khoá chính**` giống bản xuất Markdown của engine.
 * Danh sách dùng `content-visibility: auto` (CSS) để trình duyệt bỏ qua dòng ngoài màn hình khi có hàng trăm bảng.
 */
import { useMemo, useState } from 'react'
import type { DbRelation, DbTable } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'
import { errorMsg } from '../../../shared/lib/errorText'
import { msgText, type Message } from '../../../shared/lib/messages'
import { buildRelationalRows, relationalToText } from '../lib/relationalSchema'
import { useDbData } from '../lib/useDbData'

export interface RelationalSchemaModeProps {
  projectId: string
  refreshKey: string | number
  /** Bảng đã qua bộ lọc tìm kiếm và schema. */
  tables: DbTable[]
  relations: DbRelation[]
  selectedTableId: string | null
  onSelectTable: (tableId: string) => void
  onResetFilters: () => void
}

export function RelationalSchemaMode({
  projectId,
  refreshKey,
  tables,
  relations,
  selectedTableId,
  onSelectTable,
  onResetFilters
}: RelationalSchemaModeProps) {
  // Bảng trung gian chỉ là phần làm giàu: lỗi tải thì vẫn hiện lược đồ, chỉ thiếu nhãn.
  const { data: model } = useDbData('conceptual', projectId, refreshKey)
  const [copyState, setCopyState] = useState<{ kind: 'ok' } | { kind: 'error'; message: Message } | null>(null)

  const junctionIds = useMemo(() => new Set((model?.junctions ?? []).map((j) => j.table)), [model])
  const rows = useMemo(() => buildRelationalRows(tables, relations, junctionIds), [tables, relations, junctionIds])
  const junctionNote = tr('bảng trung gian, suy ra từ cấu trúc')

  const handleCopy = () => {
    const text = relationalToText(rows, junctionNote)
    void navigator.clipboard?.writeText(text).then(
      () => setCopyState({ kind: 'ok' }),
      (err: unknown) => setCopyState({ kind: 'error', message: errorMsg(err) })
    )
  }

  if (rows.length === 0) {
    return (
      <div className="db-zero-state">
        <div className="db-zero-card">
          <h2>{tr('Không tìm thấy bảng hoặc cột phù hợp')}</h2>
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

  return (
    <section className="db-doc-area" aria-label={tr('Lược đồ quan hệ')}>
      <header className="db-doc-head">
        <div>
          <h2 className="db-doc-title">{tr('Lược đồ quan hệ')}</h2>
          <p className="db-doc-hint">{tr('Khoá chính gạch chân, khoá ngoại có dấu #. Bấm tên bảng để xem liên kết với mã nguồn.')}</p>
        </div>
        <div className="db-doc-actions">
          {copyState?.kind === 'ok' && (
            <span className="db-doc-status" role="status">
              {tr('Đã sao chép {count} bảng', { count: rows.length })}
            </span>
          )}
          {copyState?.kind === 'error' && (
            <span className="db-doc-status is-error" role="alert">
              {msgText(copyState.message)}
            </span>
          )}
          <button type="button" className="db-tool-btn" onClick={handleCopy}>
            {tr('Sao chép tất cả')}
          </button>
        </div>
      </header>
      <ol className="db-rel-list">
        {rows.map((row) => (
          <li key={row.tableId} className={`db-rel-row${row.tableId === selectedTableId ? ' is-selected' : ''}`}>
            <button type="button" className="db-rel-name" onClick={() => onSelectTable(row.tableId)}>
              {row.label}
            </button>
            <span className="db-rel-paren">(</span>
            {row.attrs.map((attr, index) => (
              <span key={attr.name}>
                {index > 0 && <span className="db-rel-sep">, </span>}
                <span className={`db-rel-attr${attr.isPk ? ' is-pk' : ''}${attr.isFk ? ' is-fk' : ''}`}>
                  {attr.isFk && <span className="db-rel-hash">#</span>}
                  {attr.name}
                </span>
              </span>
            ))}
            <span className="db-rel-paren">)</span>
            {row.junction && <span className="db-rel-tag">{junctionNote}</span>}
          </li>
        ))}
      </ol>
    </section>
  )
}
