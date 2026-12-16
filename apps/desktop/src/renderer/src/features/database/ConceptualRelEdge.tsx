import { BaseEdge, getSmoothStepPath, Position, type Edge, type EdgeProps } from '@xyflow/react'
import { memo } from 'react'
import { tr } from '../../i18n/strings'
import type { ConceptualEdgeData } from './lib/conceptualLayout'
import { umlMultiplicity } from './lib/umlLayout'

/** Đặt nhãn bản số sát đầu dây, lệch ra ngoài thân bảng theo hướng handle. */
function endLabelPosition(x: number, y: number, side: Position): { x: number; y: number; anchor: 'start' | 'end' } {
  if (side === Position.Left) return { x: x - 8, y: y - 8, anchor: 'end' }
  return { x: x + 8, y: y - 8, anchor: 'start' }
}

/** Nhãn giữa đường: tên cột khoá ngoại; với N-N là bảng trung gian, kèm "suy ra" vì đây là suy luận. */
export function relationshipLabel(data: ConceptualEdgeData): string {
  if (data.label) return data.label
  const rel = data.relationship
  if (rel.kind === 'many_to_many') return tr('qua {table} (suy ra)', { table: rel.via })
  return rel.via
}

/**
 * Đường quan hệ ERD khái niệm: vuông góc bo góc 8px, nhãn bản số bằng chữ ở hai đầu (`type-er.md`), nét đứt cho quan hệ suy ra.
 * Dùng SVG thuần (không portal) nên vẽ được cả khi test không có viewport của React Flow.
 */
export const ConceptualRelEdge = memo(function ConceptualRelEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data
}: EdgeProps<Edge<ConceptualEdgeData>>) {
  if (!data) return null
  const rel = data.relationship
  const [path, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    borderRadius: 8,
    offset: data.selfLoop ? 36 : 24
  })
  const from = endLabelPosition(sourceX, sourceY, sourcePosition)
  const to = endLabelPosition(targetX, targetY, targetPosition)
  const label = relationshipLabel(data)
  // UML class dùng `1`, `0..1`, `*`; ERD giữ nguyên `1..1`, `0..1`, `0..*` của engine.
  const fromCard = data.notation === 'uml' ? umlMultiplicity(rel.from_card) : rel.from_card
  const toCard = data.notation === 'uml' ? umlMultiplicity(rel.to_card) : rel.to_card
  const description = `${data.fromLabel} ${fromCard} — ${toCard} ${data.toLabel}`

  return (
    <g
      className={`db-concept-edge${rel.inferred ? ' is-inferred' : ''}${data.highlighted ? ' is-highlighted' : ''}`}
      data-kind={rel.kind}
    >
      <title>{description}</title>
      <BaseEdge
        id={id}
        path={path}
        interactionWidth={12}
        style={{ strokeWidth: data.highlighted ? 2 : 1.3, strokeDasharray: rel.inferred ? '5 3' : undefined }}
      />
      <text className="db-concept-card" x={from.x} y={from.y} textAnchor={from.anchor} data-end="from">
        {fromCard}
      </text>
      <text className="db-concept-card" x={to.x} y={to.y} textAnchor={to.anchor} data-end="to">
        {toCard}
      </text>
      {label && (
        data.onEditLabel ? (
          <text
            className="db-concept-via is-editable nodrag nopan"
            x={labelX}
            y={labelY - 5}
            textAnchor="middle"
            role="button"
            tabIndex={0}
            aria-label={tr('Sửa nhãn quan hệ: {label}', { label })}
            onClick={(event) => {
              event.stopPropagation()
              data.onEditLabel?.()
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              data.onEditLabel?.()
            }}
          >
            {label}
          </text>
        ) : (
          <text className="db-concept-via" x={labelX} y={labelY - 5} textAnchor="middle">
            {label}
          </text>
        )
      )}
    </g>
  )
})
