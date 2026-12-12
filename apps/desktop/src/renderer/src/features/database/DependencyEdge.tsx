import { BaseEdge, getSmoothStepPath, type Edge, type EdgeProps } from '@xyflow/react'
import { memo } from 'react'
import { tr } from '../../i18n/strings'
import type { DepEdgeData } from './lib/dependencyLayout'
import { dbArrowUrl } from './lib/tokens'

/** Mô tả một cạnh để đọc bằng tooltip/trình đọc màn hình: bảng con, cột khoá ngoại, bảng cha và hành vi xoá. */
export function dependencyEdgeDescription(data: DepEdgeData): string {
  const { edge } = data
  return tr('{from}.{columns} → {to} (ON DELETE {action})', {
    from: data.fromLabel,
    columns: edge.columns.join(', '),
    to: data.toLabel,
    action: edge.on_delete.join(' / ')
  })
}

/**
 * Đường phụ thuộc: từ bảng con tới bảng cha (mũi tên ở bảng cha). Trung tính; chỉ tô điểm nhấn khi chạm bảng đang chọn
 * và đổi sang nét đứt màu cảnh báo kèm nhãn `CYCLE` khi nằm trong một vòng khoá ngoại (`type-dependency.md`).
 * Dùng SVG thuần để vẽ được cả khi test không có viewport của React Flow.
 */
export const DependencyEdge = memo(function DependencyEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data
}: EdgeProps<Edge<DepEdgeData>>) {
  if (!data) return null
  const cycle = data.edge.in_cycle
  const [path, labelX, labelY] = getSmoothStepPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, borderRadius: 8, offset: 22 })
  const tone = data.highlighted ? 'cascade' : cycle ? 'warn' : 'muted'
  return (
    <g className={`db-dep-edge${cycle ? ' is-cycle' : ''}${data.highlighted ? ' is-highlighted' : ''}`} data-in-cycle={cycle ? 'true' : undefined}>
      <title>{dependencyEdgeDescription(data)}</title>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={dbArrowUrl(tone)}
        interactionWidth={12}
        style={{ strokeWidth: data.highlighted ? 2 : 1.3, strokeDasharray: cycle ? '5 3' : undefined }}
      />
      {cycle && (
        <text className="db-dep-cycle-label" x={labelX} y={labelY - 5} textAnchor="middle">
          CYCLE
        </text>
      )}
    </g>
  )
})
