import { BaseEdge, Position, type Edge, type EdgeProps } from '@xyflow/react'
import { memo } from 'react'
import { roundedPath, type Pt } from '../../shared/ui/dotGraph'
import type { DbFkEdgeData } from './dbElkLayout'
import { dbArrowUrl } from './lib/tokens'

function computeOrthogonalPoints(params: {
  sx: number
  sy: number
  tx: number
  ty: number
  sourcePosition: Position
  targetPosition: Position
  laneIndex: number
  selfLoop: boolean
}): { points: Pt[]; labelX: number; labelY: number } {
  const { sx, sy, tx, ty, sourcePosition, targetPosition, laneIndex, selfLoop } = params
  const laneStep = laneIndex * 22

  if (selfLoop) {
    const gutterX = Math.max(sx, tx) + 32 + laneStep
    const targetY = Math.abs(ty - sy) < 8 ? sy + 20 : ty
    const points: Pt[] = [
      { x: sx, y: sy },
      { x: gutterX, y: sy },
      { x: gutterX, y: targetY },
      { x: tx, y: targetY }
    ]
    return { points, labelX: gutterX, labelY: (sy + targetY) / 2 }
  }

  // Cùng phía phải hoặc cùng phía trái (C-route sạch như order_items -> orders trong example-db-schema.html).
  if (sourcePosition === Position.Right && targetPosition === Position.Right) {
    const gutterX = Math.max(sx, tx) + 30 + laneStep
    const points: Pt[] = [
      { x: sx, y: sy },
      { x: gutterX, y: sy },
      { x: gutterX, y: ty },
      { x: tx, y: ty }
    ]
    return { points, labelX: gutterX, labelY: (sy + ty) / 2 }
  }
  if (sourcePosition === Position.Left && targetPosition === Position.Left) {
    const gutterX = Math.min(sx, tx) - 30 - laneStep
    const points: Pt[] = [
      { x: sx, y: sy },
      { x: gutterX, y: sy },
      { x: gutterX, y: ty },
      { x: tx, y: ty }
    ]
    return { points, labelX: gutterX, labelY: (sy + ty) / 2 }
  }

  // Trái -> Phải hoặc Phải -> Trái thuận chiều.
  const forwardRight = sourcePosition === Position.Right && targetPosition === Position.Left && tx > sx + 28
  const forwardLeft = sourcePosition === Position.Left && targetPosition === Position.Right && sx > tx + 28
  if (forwardRight || forwardLeft) {
    const dir = forwardRight ? 1 : -1
    const baseMid = (sx + tx) / 2
    const shift = laneIndex === 0 ? 0 : (laneIndex % 2 === 1 ? 1 : -1) * Math.ceil(laneIndex / 2) * 18
    const minX = Math.min(sx, tx) + 18
    const maxX = Math.max(sx, tx) - 18
    const midX = Math.max(minX, Math.min(maxX, baseMid + dir * shift))
    if (Math.abs(sy - ty) < 2) {
      return {
        points: [{ x: sx, y: sy }, { x: tx, y: ty }],
        labelX: (sx + tx) / 2,
        labelY: sy - 10 - laneIndex * 14
      }
    }
    const points: Pt[] = [
      { x: sx, y: sy },
      { x: midX, y: sy },
      { x: midX, y: ty },
      { x: tx, y: ty }
    ]
    // Nếu đoạn dọc đủ cao, đặt nhãn giữa đoạn dọc; ngược lại đặt ngay trên đoạn ngang dài hơn.
    const vSpan = Math.abs(ty - sy)
    if (vSpan >= 52) {
      return { points, labelX: midX, labelY: (sy + ty) / 2 }
    }
    const h1 = Math.abs(midX - sx)
    const h2 = Math.abs(tx - midX)
    return h1 >= h2
      ? { points, labelX: (sx + midX) / 2, labelY: sy - 10 }
      : { points, labelX: (midX + tx) / 2, labelY: ty - 10 }
  }

  // Fallback bọc vòng nếu người dùng kéo bảng ngược chiều.
  const exitX = sx + (sourcePosition === Position.Right ? 26 + laneStep : -(26 + laneStep))
  const entryX = tx + (targetPosition === Position.Right ? 26 + laneStep : -(26 + laneStep))
  const midY = (sy + ty) / 2 + (laneIndex % 2 === 0 ? -18 : 18)
  const points: Pt[] = [
    { x: sx, y: sy },
    { x: exitX, y: sy },
    { x: exitX, y: midY },
    { x: entryX, y: midY },
    { x: entryX, y: ty },
    { x: tx, y: ty }
  ]
  return { points, labelX: (exitX + entryX) / 2, labelY: midY - 10 }
}

/**
 * Đường khoá ngoại vuông góc cột-tới-cột theo `diagram-design`:
 * - Bo góc nhẹ qua `roundedPath`, hỗ trợ lệch ±8px khi nhiều FK neo cùng một cột.
 * - Mã hoá màu theo hành vi `ON DELETE`: CASCADE (đỏ cam burnt-tangerine `#bf4520`),
 *   SET NULL / SET DEFAULT (nét đứt hổ phách), RESTRICT / NO ACTION (trung tính).
 * - Nhãn `ON DELETE ...` nằm trên ô nền che đường (masked label box) chữ mono 8px. Chỉ ghi khi hành vi khác mặc định
 *   (CASCADE, SET NULL, SET DEFAULT) hoặc khi đường đang được chọn; `RESTRICT`/`NO ACTION` lặp trên mọi đường chỉ gây rối.
 */
export const DbFkEdge = memo(function DbFkEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  selected,
  data
}: EdgeProps<Edge<DbFkEdgeData>>) {
  const onDelete = data?.onDelete ?? 'NO ACTION'
  const sourceOffsetY = data?.sourceOffsetY ?? 0
  const targetOffsetY = data?.targetOffsetY ?? 0
  const laneIndex = data?.laneIndex ?? 0
  const selfLoop = Boolean(data?.selfLoop)
  const dimmed = Boolean(data?.dimmed)

  const sy = sourceY + sourceOffsetY
  const ty = targetY + targetOffsetY

  const { points, labelX, labelY } = computeOrthogonalPoints({
    sx: sourceX,
    sy,
    tx: targetX,
    ty,
    sourcePosition,
    targetPosition,
    laneIndex,
    selfLoop
  })

  const d = roundedPath(points, 8)
  const isCascade = onDelete === 'CASCADE'
  const isSetNull = onDelete === 'SET NULL' || onDelete === 'SET DEFAULT'
  const toneClass = isCascade ? 'is-cascade' : isSetNull ? 'is-set-null' : 'is-restrict'
  const markerId = dbArrowUrl(isCascade ? 'cascade' : isSetNull ? 'warn' : 'muted')
  const label = `ON DELETE ${onDelete}`
  const showLabel = isCascade || isSetNull || Boolean(selected)
  const labelW = Math.max(76, Math.round(label.length * 5.6 + 12))
  const labelH = 14

  return (
    <g
      className={`db-fk-edge ${toneClass}${selected ? ' is-selected' : ''}${dimmed ? ' is-dimmed' : ''}`}
      data-on-delete={onDelete}
    >
      <BaseEdge
        id={id}
        path={d}
        markerEnd={markerId}
        interactionWidth={14}
        style={{
          strokeWidth: selected ? 2.1 : isCascade ? 1.4 : 1.2,
          strokeDasharray: isSetNull ? '5 3' : undefined
        }}
      />
      {showLabel && <g className="db-fk-label" transform={`translate(${labelX}, ${labelY})`}>
        <rect
          className="db-fk-label-bg"
          x={-labelW / 2}
          y={-labelH / 2}
          width={labelW}
          height={labelH}
          rx={2}
        />
        <text className="db-fk-label-text" x={0} y={3} textAnchor="middle">
          {label}
        </text>
      </g>}
    </g>
  )
})
