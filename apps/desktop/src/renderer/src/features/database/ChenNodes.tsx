import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { memo, type CSSProperties } from 'react'
import { tr } from '../../i18n/strings'
import { DbDiagBadge } from './DbDiagBadge'
import { CHEN_DIAMOND, CHEN_ENTITY, type ChenEntityData, type ChenRelationData } from './lib/chenLayout'

const handleStyle: CSSProperties = {
  top: '50%',
  width: 2,
  height: 2,
  minWidth: 2,
  minHeight: 2,
  opacity: 0,
  border: 0,
  background: 'transparent',
  pointerEvents: 'none'
}

function Handles() {
  return (
    <>
      <Handle id="sr" type="source" position={Position.Right} style={handleStyle} isConnectable={false} />
      <Handle id="sl" type="source" position={Position.Left} style={handleStyle} isConnectable={false} />
      <Handle id="tl" type="target" position={Position.Left} style={handleStyle} isConnectable={false} />
      <Handle id="tr" type="target" position={Position.Right} style={handleStyle} isConnectable={false} />
    </>
  )
}

export const ChenEntityNode = memo(function ChenEntityNode({ data }: NodeProps<Node<ChenEntityData>>) {
  return (
    <div className={`db-chen-entity${data.selected ? ' is-selected' : ''}`} data-entity-id={data.entity.id} style={CHEN_ENTITY}>
      <Handles />
      <span className="db-chen-name" title={data.entity.full_name}>
        {data.entity.label}
      </span>
      <DbDiagBadge tableId={data.entity.id} />
    </div>
  )
})

export const ChenRelationNode = memo(function ChenRelationNode({ data }: NodeProps<Node<ChenRelationData>>) {
  return (
    <div className={`db-chen-relation${data.highlighted ? ' is-highlighted' : ''}${data.relationship.inferred ? ' is-inferred' : ''}`} style={CHEN_DIAMOND} title={tr('Bấm để sửa nhãn quan hệ ({via})', { via: data.relationship.via })}>
      <Handles />
      <svg className="db-chen-shape" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <polygon points="50,1 99,50 50,99 1,50" vectorEffect="non-scaling-stroke" />
      </svg>
      <span className="db-chen-label">{data.label}</span>
    </div>
  )
})
