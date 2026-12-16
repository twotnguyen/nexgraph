import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { memo, type CSSProperties } from 'react'
import { tr } from '../../i18n/strings'
import { DbDiagBadge } from './DbDiagBadge'
import { UML_NODE_W, type UmlClassData } from './lib/umlLayout'

const handleStyle = (top: string): CSSProperties => ({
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
 * Lớp UML của một bảng: tiền kiểu `«table»`, tên lớp in đậm, rồi ngăn thuộc tính `+ tên : kiểu` (khoá chính thêm `{PK}`).
 * Không có ngăn phương thức vì CSDL không lưu hành vi. Bốn handle ẩn giống thực thể ERD khái niệm để dùng chung đường nối.
 */
export const UmlClassNode = memo(function UmlClassNode({ data, selected }: NodeProps<Node<UmlClassData>>) {
  const { entity, rows, hiddenCount } = data
  const isSelected = Boolean(selected || data.selected)
  return (
    <div className={`db-uml-node${isSelected ? ' is-selected' : ''}`} data-entity-id={entity.id} style={{ width: UML_NODE_W }}>
      <Handle id="sr" type="source" position={Position.Right} style={handleStyle('36%')} isConnectable={false} />
      <Handle id="sl" type="source" position={Position.Left} style={handleStyle('36%')} isConnectable={false} />
      <Handle id="tl" type="target" position={Position.Left} style={handleStyle('64%')} isConnectable={false} />
      <Handle id="tr" type="target" position={Position.Right} style={handleStyle('64%')} isConnectable={false} />

      <div className="db-uml-head">
        <span className="db-uml-stereo">{`«${entity.kind}»`}</span>
        <span className="db-uml-name" title={entity.full_name}>
          {entity.label}
        </span>
        <DbDiagBadge tableId={entity.id} />
      </div>
      {rows.length === 0 ? (
        <div className="db-uml-empty">{tr('Chưa có thông tin cột')}</div>
      ) : (
        <ul className="db-uml-rows">
          {rows.map((row) => (
            <li key={`${row.isKey ? 'k' : 'a'}:${row.name}`} className={`db-uml-row${row.isKey ? ' is-key' : ''}`}>
              <span className="db-uml-vis" aria-hidden="true">
                +
              </span>
              <span className="db-uml-attr">{row.name}</span>
              {row.type && <span className="db-uml-type">{` : ${row.type}`}</span>}
              {row.isKey && <span className="db-uml-tag">{' {PK}'}</span>}
            </li>
          ))}
        </ul>
      )}
      {hiddenCount > 0 && <div className="db-uml-more">{tr('+ {count} thuộc tính nữa', { count: hiddenCount })}</div>}
    </div>
  )
})
