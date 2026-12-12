import { DB_ARROWS, type DbArrowKind } from './lib/tokens'

const KINDS: readonly DbArrowKind[] = ['muted', 'cascade', 'warn']

/** Khung định nghĩa đầu mũi tên SVG ăn theo biến màu hiện tại (`--db-muted`, `--db-accent`, `--db-warn`). */
export function DbMarkerDefs() {
  return (
    <svg className="db-svg-defs" aria-hidden="true">
      <defs>
        {KINDS.map((kind) => (
          <marker key={kind} id={DB_ARROWS[kind].id} markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">
            <polygon points="0 0, 8 3, 0 6" style={{ fill: `var(${DB_ARROWS[kind].colorVar})` }} />
          </marker>
        ))}
      </defs>
    </svg>
  )
}
