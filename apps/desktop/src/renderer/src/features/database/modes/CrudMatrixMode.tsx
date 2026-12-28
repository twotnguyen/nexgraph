/**
 * Góc nhìn "Ma trận CRUD": hàng là tệp / khối kiến trúc / hàm, cột là bảng, mỗi ô là các thao tác tạo (C), đọc (R), sửa (U),
 * xoá (D) mà mã làm với bảng đó. Bài tập kinh điển của môn cơ sở dữ liệu.
 *
 * Luật trình bày (kế hoạch mục 4.4 và 7):
 *  - Là bảng tra cứu nên dùng `<table>` thật có `<th scope>`; ô nào có dữ liệu là một nút bấm được, mở danh sách `tệp:dòng`
 *    bằng chứng. Thao tác luôn có chữ (C/R/U/D), không dùng màu làm tín hiệu duy nhất; một dải màu mực, ghi mạnh hơn đọc.
 *  - Ma trận phản ánh đúng mã, không đoán ý định: ghi mà dòng mã không nói rõ loại thì hiện `W` (nét đứt), xoá mềm bằng
 *    `update` là `U`. Ô chỉ khớp theo tên (chưa neo vào ORM/SQL) được gắn nhãn "suy ra, chắc chắn thấp".
 *  - Chế độ khám phá giới hạn 200 hàng × 60 cột; vượt thì nói rõ còn ẩn bao nhiêu và gợi ý thu hẹp bằng bộ lọc.
 * Dữ liệu do engine suy ra từ các liên kết mã ↔ bảng lúc lập chỉ mục; dự án chưa lập chỉ mục lại sau khi cập nhật sẽ trống.
 */
import type { DbCrudGroup, DbCrudRow, DbCrudTable } from '@nexgraph/contracts/db-types'
import { useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../../i18n/strings'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../../shared/lib/escapeStack'
import { msgText } from '../../../shared/lib/messages'
import { CanvasState } from '../../../shared/ui/CanvasState'
import {
  CRUD_COLUMN_CAP,
  CRUD_OP_LABEL,
  CRUD_OPS,
  CRUD_ROW_CAP,
  buildCrudView,
  cellAriaLabel,
  fileName,
  isWeakCell,
  rowShortTitle,
  rowTitle
} from '../lib/crudView'
import { displayTableName } from '../lib/cascadeTree'
import type { DbCrudCell } from '../lib/dbSession'
import { useDbData } from '../lib/useDbData'

export interface CrudMatrixModeProps {
  projectId: string
  refreshKey: string | number
  group: DbCrudGroup
  onGroupChange: (group: DbCrudGroup) => void
  /** Id các bảng còn lại sau bộ lọc tìm kiếm và schema của thanh công cụ. */
  visibleTableIds: ReadonlySet<string>
  selectedTableId: string | null
  /** Chọn bảng ở vỏ: mở Inspector (cột, xoá dây chuyền, đọc/ghi mã nguồn). */
  onSelectTable: (tableId: string) => void
  onOpenCode: (file: string, line?: number) => void
  onResetFilters: () => void
  /** Ô đang mở chi tiết lúc rời thẻ, để quay lại còn nguyên. */
  initialCell?: DbCrudCell | null
  onCellChange?: (cell: DbCrudCell | null) => void
  /** Tín hiệu xoay trục CRUD khi nhấn phím X từ DatabaseView. */
  transposeSignal?: number
}

const GROUPS: readonly { id: DbCrudGroup; label: () => string }[] = [
  { id: 'file', label: () => tr('Tệp') },
  { id: 'block', label: () => tr('Khối kiến trúc') },
  { id: 'function', label: () => tr('Hàm') }
]

function CrudLegend() {
  return (
    <footer className="db-legend-bar" aria-label={tr('Chú giải ma trận CRUD')}>
      <span className="db-legend-eyebrow">LEGEND</span>
      {CRUD_OPS.map((op) => (
        <span key={op} className="db-legend-item">
          <span className={`db-crud-chip is-${op.toLowerCase()}`} aria-hidden="true">
            {op}
          </span>
          <span>{CRUD_OP_LABEL[op]()}</span>
        </span>
      ))}
      <span className="db-legend-item">
        <span className="db-crud-chip is-weak" aria-hidden="true">
          ~
        </span>
        <span>{tr('Suy ra từ tên, chắc chắn thấp')}</span>
      </span>
    </footer>
  )
}

export function CrudMatrixMode({
  projectId,
  refreshKey,
  group,
  onGroupChange,
  visibleTableIds,
  selectedTableId,
  onSelectTable,
  onOpenCode,
  onResetFilters,
  initialCell = null,
  onCellChange,
  transposeSignal
}: CrudMatrixModeProps) {
  const { data, loading, error, reload } = useDbData('crudMatrix', projectId, refreshKey, group)
  const [showUncovered, setShowUncovered] = useState(false)
  const [transposed, setTransposed] = useState(false)
  const [selectedCell, setCell] = useState<DbCrudCell | null>(initialCell)
  const setSelectedCell = (cell: DbCrudCell | null) => {
    setCell(cell)
    onCellChange?.(cell)
  }

  const prevTransposeSig = useRef(transposeSignal)
  useEffect(() => {
    if (transposeSignal !== undefined && transposeSignal !== prevTransposeSig.current) {
      prevTransposeSig.current = transposeSignal
      setTransposed((v) => !v)
    }
  }, [transposeSignal])

  const hasDetailCell = useMemo(() => {
    if (!data || data.status === 'empty' || !selectedCell) return false
    const row = data.rows.find((r) => r.id === selectedCell.rowId)
    return Boolean(row?.cells[selectedCell.tableId])
  }, [data, selectedCell])

  useEscapeLayer(ESCAPE_PRIORITY.LIGHTBOX, hasDetailCell, () => setSelectedCell(null))

  const view = useMemo(
    () => (data ? buildCrudView(data, { visibleTableIds, showUncovered }) : null),
    [data, visibleTableIds, showUncovered]
  )

  if (loading) return <CanvasState kind="loading" message={tr('Đang dựng ma trận CRUD…')} />
  if (error) return <CanvasState kind="error" message={msgText(error)} onRetry={reload} />
  if (!data || !view) return null

  if (data.status === 'empty') {
    return (
      <section className="db-doc-area db-crud" aria-label={tr('Ma trận CRUD')}>
        <div className="db-zero-state">
          <div className="db-zero-card">
            <h2>{tr('Chưa có mã nguồn nào đọc hoặc ghi các bảng này')}</h2>
            <p>
              {tr(
                'Ma trận lấy từ liên kết giữa mã nguồn và bảng (ORM như Prisma, TypeORM, hoặc câu SQL trong mã) khi lập chỉ mục. Dự án chưa dùng cách truy cập đó thì ma trận để trống; nếu vừa cập nhật NexGraph, hãy lập chỉ mục lại dự án.'
              )}
            </p>
          </div>
        </div>
      </section>
    )
  }

  const tablesById = new Map<string, DbCrudTable>(data.tables.map((t) => [t.id, t]))
  const rowsById = new Map<string, DbCrudRow>(data.rows.map((r) => [r.id, r]))
  // Chi tiết dựng từ id đã chọn: dữ liệu mới (đổi nhóm hàng, dự án, lập chỉ mục lại) không còn ô đó thì chi tiết tự biến mất.
  const detailRow = selectedCell ? rowsById.get(selectedCell.rowId) : undefined
  const detailTable = selectedCell ? tablesById.get(selectedCell.tableId) : undefined
  const detailCell = detailRow && detailTable ? detailRow.cells[detailTable.id] : undefined

  const rowHead = (row: DbCrudRow, scope: 'row' | 'col') => (
    <th
      key={row.id}
      scope={scope}
      className={scope === 'row' ? 'db-crud-rowhead' : 'db-crud-colhead is-code'}
      title={row.file ? `${row.file}${row.line ? `:${row.line}` : ''}` : undefined}
    >
      <span className="db-crud-rowname">{rowShortTitle(row)}</span>
      {row.members > 1 && <span className="db-crud-rowmeta">{tr('{count} hàm', { count: row.members })}</span>}
      {row.kind !== 'file' && row.kind !== 'block' && row.file && (
        <span className="db-crud-rowmeta mono">
          {fileName(row.file)}
          {row.line ? `:${row.line}` : ''}
        </span>
      )}
    </th>
  )
  const tableHead = (table: DbCrudTable, scope: 'row' | 'col') => (
    <th key={table.id} scope={scope} className={scope === 'row' ? 'db-crud-rowhead' : 'db-crud-colhead'}>
      <button
        type="button"
        className="db-crud-col"
        title={table.full_name}
        aria-current={table.id === selectedTableId ? 'true' : undefined}
        onClick={() => onSelectTable(table.id)}
      >
        {displayTableName(table.full_name)}
      </button>
    </th>
  )
  const matrixCell = (row: DbCrudRow, table: DbCrudTable) => {
    const key = `${row.id}|${table.id}`
    const cell = row.cells[table.id]
    if (!cell) {
      return (
        <td key={key} className="db-crud-empty">
          <span aria-hidden="true">·</span>
        </td>
      )
    }
    const isSelected = selectedCell?.rowId === row.id && selectedCell.tableId === table.id
    return (
      <td key={key}>
        <button
          type="button"
          className={`db-crud-cell${cell.ops.every((op) => op === 'R') ? ' is-read' : ''}${isWeakCell(cell) ? ' is-weak' : ''}`}
          aria-label={cellAriaLabel(row, table, cell)}
          aria-pressed={isSelected}
          onClick={() => setSelectedCell(isSelected ? null : { rowId: row.id, tableId: table.id })}
        >
          {cell.ops.join(' ')}
          {isWeakCell(cell) && <span aria-hidden="true">~</span>}
        </button>
      </td>
    )
  }
  const groupLabel = GROUPS.find((g) => g.id === group)?.label()

  return (
    <section
      className="db-doc-area db-crud"
      aria-label={tr('Ma trận CRUD')}
    >
      <header className="db-doc-head">
        <div>
          <h2 className="db-doc-title">{tr('Ma trận CRUD')}</h2>
          <p className="db-doc-hint">
            {tr(
              'Mỗi ô cho biết mã nguồn tạo (C), đọc (R), sửa (U) hay xoá (D) dữ liệu của bảng. Kết quả suy ra từ mã; bấm vào một ô để xem đúng dòng mã.'
            )}
          </p>
        </div>
        <div className="db-doc-actions">
          <div className="db-crud-groups" role="group" aria-label={tr('Gộp hàng theo')}>
            <span className="db-crud-groups-label">{tr('Gộp hàng theo')}</span>
            {GROUPS.map((g) => (
              <button
                key={g.id}
                type="button"
                className="db-pill-btn"
                aria-pressed={group === g.id}
                onClick={() => onGroupChange(g.id)}
              >
                {g.label()}
              </button>
            ))}
          </div>
          <button type="button" className="db-pill-btn" aria-pressed={transposed} onClick={() => setTransposed(!transposed)}>
            {tr('Xoay trục')}
          </button>
          {view.uncovered > 0 || showUncovered ? (
            <label className="db-crud-toggle">
              <input type="checkbox" checked={showUncovered} onChange={(event) => setShowUncovered(event.target.checked)} />
              <span>{tr('Hiện cả bảng chưa có mã truy cập')}</span>
            </label>
          ) : null}
        </div>
      </header>

      <p className="db-crud-summary" role="status">
        {tr('{rows} hàng · {tables} bảng có mã truy cập · {cells} ô', {
          rows: data.stats.rows,
          tables: data.stats.tables_covered,
          cells: data.stats.cells,
          rowCount: data.stats.rows,
          tableCount: data.stats.tables_covered,
          cellCount: data.stats.cells
        })}
        {view.uncovered > 0 && !showUncovered && ` · ${tr('{count} bảng chưa có mã truy cập', { count: view.uncovered })}`}
        {data.stats.test_refs_skipped > 0 &&
          ` · ${tr('đã bỏ qua {count} liên kết từ mã kiểm thử', { count: data.stats.test_refs_skipped })}`}
      </p>
      {data.truncated && (
        <p className="db-crud-note" role="status">
          {tr('Engine chỉ trả phần đầu của ma trận vì có quá nhiều hàng; hãy gộp hàng theo tệp hoặc khối.')}
        </p>
      )}
      {(view.rowsTotal > CRUD_ROW_CAP || view.columnsTotal > CRUD_COLUMN_CAP) && (
        <p className="db-crud-note" role="status">
          {tr('Đang hiện {rows}/{totalRows} hàng và {columns}/{totalColumns} cột; lọc theo schema hoặc tìm bảng để thu hẹp.', {
            rows: view.rows.length,
            totalRows: view.rowsTotal,
            columns: view.columns.length,
            totalColumns: view.columnsTotal
          })}
        </p>
      )}
      {data.stats.unclassified_writes > 0 && (
        <p className="db-crud-note">
          {tr(
            '{count} thao tác ghi chưa phân loại được nên hiện là W (ghi chung); NexGraph không đoán đó là tạo, sửa hay xoá.',
            { count: data.stats.unclassified_writes }
          )}
        </p>
      )}

      {view.columns.length === 0 || view.rows.length === 0 ? (
        <div className="db-zero-card">
          <h2>{tr('Không tìm thấy bảng hoặc cột phù hợp')}</h2>
          <p>{tr('Thử từ khoá khác hoặc bỏ lọc schema để xem lại toàn bộ lược đồ.')}</p>
          <div className="db-zero-actions">
            <button type="button" className="db-tool-btn" onClick={onResetFilters}>
              {tr('Xoá bộ lọc')}
            </button>
          </div>
        </div>
      ) : (
        <div className={`db-crud-body${detailCell ? ' has-detail' : ''}`}>
          <div className="db-crud-scroll">
            <table className="db-crud-table">
              <caption className="db-crud-caption">
                {transposed ? tr('Ma trận CRUD: hàng là bảng, cột là nơi truy cập dữ liệu') : tr('Ma trận CRUD: hàng là nơi truy cập dữ liệu, cột là bảng')}
              </caption>
              <thead>
                <tr>
                  <th scope="col" className="db-crud-corner">
                    {transposed ? tr('Bảng') : groupLabel}
                  </th>
                  {transposed ? view.rows.map((row) => rowHead(row, 'col')) : view.columns.map((table) => tableHead(table, 'col'))}
                </tr>
              </thead>
              <tbody>
                {transposed
                  ? view.columns.map((table) => (
                      <tr key={table.id}>
                        {tableHead(table, 'row')}
                        {view.rows.map((row) => matrixCell(row, table))}
                      </tr>
                    ))
                  : view.rows.map((row) => (
                      <tr key={row.id}>
                        {rowHead(row, 'row')}
                        {view.columns.map((table) => matrixCell(row, table))}
                      </tr>
                    ))}
              </tbody>
            </table>
          </div>
          {detailRow && detailTable && detailCell && (
            <section className="db-crud-detail" aria-label={tr('Dòng mã tạo nên ô đang chọn')}>
              <header>
                <div className="db-crud-detail-head">
                  <h3>
                    {rowTitle(detailRow)} → {displayTableName(detailTable.full_name)}
                  </h3>
                  <button type="button" className="db-edit-btn" aria-label={tr('Đóng chi tiết ô')} onClick={() => setSelectedCell(null)}>
                    ✕
                  </button>
                </div>
                <p className="db-doc-hint">
                  {detailCell.ops.map((op) => `${op} ${CRUD_OP_LABEL[op]()}`).join(' · ')}
                  {isWeakCell(detailCell) && ` · ${tr('suy ra từ tên, chắc chắn thấp')}`}
                </p>
              </header>
              <ul className="db-crud-refs">
                {detailCell.refs.map((ref) => (
                  <li key={`${ref.file ?? ''}:${ref.line ?? 0}:${ref.op}`}>
                    <span className="db-crud-chip is-ref" aria-hidden="true">
                      {ref.op}
                    </span>
                    {ref.file ? (
                      <button type="button" className="db-dict-link mono" onClick={() => onOpenCode(ref.file as string, ref.line ?? undefined)}>
                        {ref.file}
                        {ref.line ? `:${ref.line}` : ''}
                      </button>
                    ) : (
                      <span className="mono">{tr('(không rõ tệp)')}</span>
                    )}
                  </li>
                ))}
              </ul>
              {detailCell.ref_count > detailCell.refs.length && (
                <p className="db-doc-hint">{tr('Còn {count} dòng nữa không hiện ở đây.', { count: detailCell.ref_count - detailCell.refs.length })}</p>
              )}
            </section>
          )}
        </div>
      )}

      <CrudLegend />
    </section>
  )
}
