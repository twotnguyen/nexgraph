import { Handle, Position, useUpdateNodeInternals, type Node, type NodeProps } from '@xyflow/react'
import { memo, useEffect, type CSSProperties } from 'react'
import { tr } from '../../i18n/strings'
import { useColumnMatcher } from './lib/dbQuery'
import {
  columnChips,
  DB_HEADER_H,
  DB_ROW_H,
  type DbTableNodeData
} from './dbElkLayout'

const handleStyle = (top: number): CSSProperties => ({
  top,
  width: 2,
  height: 2,
  minWidth: 2,
  minHeight: 2,
  opacity: 0,
  border: 0,
  background: 'transparent',
  pointerEvents: 'none'
})

/**
 * Thẻ bảng cơ sở dữ liệu theo thẩm mỹ Editorial Precision (`diagram-design`):
 * - Sans-serif 12px (600) cho tên bảng & tên cột; monospace cho kiểu SQL (9px), chip ràng buộc (8px) và mục INDEXES.
 * - Mỗi dòng cột mang cặp Handle trái/phải đúng tâm hàng (`HEADER_H + i * ROW_H + ROW_H / 2`) để đường FK nối cột-tới-cột.
 * - Khi bung/thu gọn danh sách cột (`+ N more columns`), gọi `useUpdateNodeInternals()(table.id)` để React Flow đồng bộ ngay vị trí Handle.
 */
export const DbTableNode = memo(function DbTableNode({ data, selected }: NodeProps<Node<DbTableNodeData>>) {
  const { table, box, expanded, dimmed, diagnosticCount, diagnosticSeverity, onToggleExpand } = data
  const updateNodeInternals = useUpdateNodeInternals()
  const matches = useColumnMatcher()

  useEffect(() => {
    void expanded
    void box.visibleColumns.length
    void box.height
    updateNodeInternals(table.id)
  }, [table.id, expanded, box.visibleColumns.length, box.height, updateNodeInternals])

  const headerCenter = DB_HEADER_H / 2
  const isSelected = Boolean(selected || data.selected)
  const kindBadge = table.kind.toUpperCase()

  return (
    <div
      className={`db-table-node${isSelected ? ' is-selected' : ''}${dimmed ? ' is-dimmed' : ''}`}
      data-table-id={table.id}
      data-cascade-in={table.has_cascade_in ? 'true' : undefined}
      style={{ width: box.width }}
    >
      {/* Fallback header handles cho cột bị thu gọn hoặc cạnh bảng-tới-bảng */}
      <Handle id="src:header:left" type="source" position={Position.Left} style={handleStyle(headerCenter)} isConnectable={false} />
      <Handle id="tgt:header:left" type="target" position={Position.Left} style={handleStyle(headerCenter)} isConnectable={false} />
      <Handle id="src:header:right" type="source" position={Position.Right} style={handleStyle(headerCenter)} isConnectable={false} />
      <Handle id="tgt:header:right" type="target" position={Position.Right} style={handleStyle(headerCenter)} isConnectable={false} />

      <div className={`db-table-head${table.has_cascade_in ? ' is-cascade-target' : ''}`}>
        <span className="db-table-name" title={table.full_name}>
          {table.full_name}
        </span>
        <span className="db-table-head-right">
          {diagnosticCount > 0 && diagnosticSeverity && (
            <span
              className={`db-table-diag-dot is-${diagnosticSeverity}`}
              title={tr('{count} chẩn đoán schema', { count: diagnosticCount })}
              aria-label={tr('{count} chẩn đoán schema', { count: diagnosticCount })}
            />
          )}
          <span className="db-table-kind-badge">{kindBadge}</span>
        </span>
      </div>

      <div className="db-table-cols">
        {box.visibleColumns.length === 0 ? (
          <div className="db-table-row is-zebra is-empty-col">
            <span className="db-col-empty">{tr('Chưa có thông tin cột')}</span>
          </div>
        ) : (
          box.visibleColumns.map((col, rowIndex) => {
            const centerY = DB_HEADER_H + rowIndex * DB_ROW_H + DB_ROW_H / 2
            const chips = columnChips(col)
            return (
              <div
                key={col.id}
                className={`db-table-row${rowIndex % 2 === 0 ? ' is-zebra' : ''}${matches(col.name, col.data_type) ? ' is-match' : ''}`}
                data-column-id={col.id}
              >
                <Handle id={`src:${col.id}:left`} type="source" position={Position.Left} style={handleStyle(centerY)} isConnectable={false} />
                <Handle id={`tgt:${col.id}:left`} type="target" position={Position.Left} style={handleStyle(centerY)} isConnectable={false} />
                <Handle id={`src:${col.id}:right`} type="source" position={Position.Right} style={handleStyle(centerY)} isConnectable={false} />
                <Handle id={`tgt:${col.id}:right`} type="target" position={Position.Right} style={handleStyle(centerY)} isConnectable={false} />

                <span className={`db-col-name${col.is_pk ? ' is-pk' : ''}`} title={col.name}>
                  {col.name}
                </span>
                <span className="db-col-chips">
                  {chips.map((chip) => (
                    <span key={chip} className={`db-chip is-${chip.toLowerCase()}`}>
                      {chip}
                    </span>
                  ))}
                </span>
                <span className="db-col-type" title={col.data_type}>
                  {col.data_type}
                </span>
              </div>
            )
          })
        )}

        {box.canCollapse && (
          <div className={`db-table-more-row${box.visibleColumns.length % 2 === 0 ? ' is-zebra' : ''}`}>
            <button
              type="button"
              className="db-table-more-btn nodrag nopan"
              onClick={(event) => {
                event.stopPropagation()
                onToggleExpand(table.id)
                updateNodeInternals(table.id)
              }}
            >
              {box.hiddenColumnCount > 0
                ? tr('+ {count} cột nữa', { count: box.hiddenColumnCount })
                : tr('Thu gọn bớt cột')}
            </button>
          </div>
        )}
      </div>

      {box.visibleIndexes.length > 0 && (
        <div className="db-table-indexes">
          <div className="db-table-indexes-head">INDEXES</div>
          {box.visibleIndexes.map((idx) => (
            <div key={idx.name} className="db-table-index-row" title={`${idx.name} (${idx.columns.join(', ')})`}>
              {idx.name}
            </div>
          ))}
          {box.hiddenIndexCount > 0 && (
            <div className="db-table-index-row is-more">
              {tr('+ {count} chỉ mục nữa', { count: box.hiddenIndexCount })}
            </div>
          )}
        </div>
      )}
    </div>
  )
})
