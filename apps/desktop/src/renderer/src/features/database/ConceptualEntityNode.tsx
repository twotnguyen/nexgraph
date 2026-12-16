import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { memo, type CSSProperties } from 'react'
import { tr } from '../../i18n/strings'
import { DbDiagBadge } from './DbDiagBadge'
import { CONCEPT_NODE_W, type ConceptualEntityData } from './lib/conceptualLayout'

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
 * Thực thể của ERD khái niệm (`type-er.md`): tên in đậm ở đầu, khoá chính gạch chân, thuộc tính thường bên dưới.
 * Khoá ngoại không xuất hiện thành dòng vì đã thể hiện bằng đường quan hệ; cột nhiều quá thì gộp "+ N thuộc tính nữa".
 * Bốn handle ẩn: `sr`/`sl` là điểm xuất phát bên phải/trái, `tl`/`tr` là điểm đến bên trái/phải.
 */
export const ConceptualEntityNode = memo(function ConceptualEntityNode({ data, selected }: NodeProps<Node<ConceptualEntityData>>) {
  const { entity, rows, hiddenCount } = data
  const isSelected = Boolean(selected || data.selected)
  return (
    <div
      className={`db-concept-node${isSelected ? ' is-selected' : ''}`}
      data-entity-id={entity.id}
      style={{ width: CONCEPT_NODE_W }}
    >
      <Handle id="sr" type="source" position={Position.Right} style={handleStyle('36%')} isConnectable={false} />
      <Handle id="sl" type="source" position={Position.Left} style={handleStyle('36%')} isConnectable={false} />
      <Handle id="tl" type="target" position={Position.Left} style={handleStyle('64%')} isConnectable={false} />
      <Handle id="tr" type="target" position={Position.Right} style={handleStyle('64%')} isConnectable={false} />

      <div className="db-concept-head">
        <span className="db-concept-name" title={entity.full_name}>
          {entity.label}
        </span>
        {entity.kind !== 'table' && <span className="db-table-kind-badge">{entity.kind.toUpperCase()}</span>}
        <DbDiagBadge tableId={entity.id} />
      </div>
      {rows.length === 0 ? (
        <div className="db-concept-empty">{tr('Chưa có thông tin cột')}</div>
      ) : (
        <ul className="db-concept-rows">
          {rows.map((row) => (
            <li
              key={`${row.isKey ? 'k' : 'a'}:${row.name}`}
              className={`db-concept-row${row.isKey ? ' is-key' : ''}`}
              title={row.isKey ? tr('Khoá chính') : undefined}
            >
              {row.name}
            </li>
          ))}
        </ul>
      )}
      {hiddenCount > 0 && <div className="db-concept-more">{tr('+ {count} thuộc tính nữa', { count: hiddenCount })}</div>}
    </div>
  )
})
