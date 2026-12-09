import './indexing-stage.css'

export type IndexingVisualState = 'scanning' | 'queued' | 'structure' | 'resolve' | 'done' | 'cancelled' | 'error'

interface Props {
  state: IndexingVisualState
  /** Tiến độ chuẩn hóa 0..1 dùng để bung dần nút và nối cạnh theo tiến độ thật từ engine. */
  progress: number
  /** Nhãn giai đoạn nhỏ hiển thị trên góc sân khấu đồ thị. */
  caption?: string
}

interface StageNode {
  id: number
  x: number
  y: number
  r: number
  tone: 'blue' | 'teal' | 'violet' | 'amber' | 'magenta' | 'green'
  /** Ngưỡng tiến độ (0..1) để nút bắt đầu xuất hiện trong pha `structure`. */
  at: number
  hub?: boolean
}

interface StageEdge {
  from: number
  to: number
  bridge?: boolean
  at: number
}

// 19 nút tạo thành 1 tâm + 4 cụm vệ tinh cân đối, gợi hình đồ thị tri thức sống động trong khung 480×168.
const NODES: readonly StageNode[] = [
  { id: 0, x: 240, y: 84, r: 8.5, tone: 'blue', at: 0, hub: true },
  // Cụm trái-trên (blue / teal)
  { id: 1, x: 148, y: 52, r: 6.2, tone: 'teal', at: 0.05, hub: true },
  { id: 2, x: 96, y: 34, r: 4.4, tone: 'teal', at: 0.14 },
  { id: 3, x: 76, y: 74, r: 4.8, tone: 'blue', at: 0.24 },
  { id: 4, x: 122, y: 92, r: 4.2, tone: 'teal', at: 0.36 },
  // Cụm trái-dưới (violet)
  { id: 5, x: 158, y: 128, r: 6.0, tone: 'violet', at: 0.12, hub: true },
  { id: 6, x: 94, y: 136, r: 4.4, tone: 'violet', at: 0.30 },
  { id: 7, x: 196, y: 146, r: 4.0, tone: 'magenta', at: 0.48 },
  { id: 8, x: 54, y: 112, r: 3.8, tone: 'violet', at: 0.62 },
  // Cụm phải-trên (amber / magenta)
  { id: 9, x: 332, y: 50, r: 6.4, tone: 'amber', at: 0.08, hub: true },
  { id: 10, x: 388, y: 34, r: 4.6, tone: 'amber', at: 0.20 },
  { id: 11, x: 416, y: 72, r: 4.5, tone: 'magenta', at: 0.40 },
  { id: 12, x: 364, y: 86, r: 4.0, tone: 'amber', at: 0.54 },
  { id: 13, x: 292, y: 28, r: 4.1, tone: 'blue', at: 0.68 },
  // Cụm phải-dưới (green / teal)
  { id: 14, x: 326, y: 126, r: 6.1, tone: 'green', at: 0.18, hub: true },
  { id: 15, x: 388, y: 138, r: 4.6, tone: 'green', at: 0.44 },
  { id: 16, x: 432, y: 114, r: 3.9, tone: 'teal', at: 0.74 },
  { id: 17, x: 282, y: 144, r: 4.1, tone: 'green', at: 0.82 },
  { id: 18, x: 196, y: 30, r: 4.0, tone: 'blue', at: 0.88 }
]

const EDGES: readonly StageEdge[] = [
  // Trục chính từ tâm ra 4 cụm
  { from: 0, to: 1, at: 0.06 },
  { from: 0, to: 5, at: 0.12 },
  { from: 0, to: 9, at: 0.10 },
  { from: 0, to: 14, at: 0.18 },
  { from: 0, to: 18, at: 0.60 },
  { from: 0, to: 13, at: 0.58 },
  // Nội cụm trái-trên
  { from: 1, to: 2, at: 0.16 },
  { from: 1, to: 3, at: 0.26 },
  { from: 1, to: 4, at: 0.36 },
  { from: 2, to: 3, at: 0.42 },
  { from: 3, to: 4, at: 0.50 },
  // Nội cụm trái-dưới
  { from: 5, to: 6, at: 0.32 },
  { from: 5, to: 7, at: 0.48 },
  { from: 6, to: 8, at: 0.64 },
  { from: 4, to: 5, bridge: true, at: 0.56 },
  // Nội cụm phải-trên
  { from: 9, to: 10, at: 0.22 },
  { from: 9, to: 11, at: 0.40 },
  { from: 9, to: 12, at: 0.54 },
  { from: 10, to: 11, at: 0.66 },
  { from: 9, to: 13, at: 0.70 },
  // Nội cụm phải-dưới
  { from: 14, to: 15, at: 0.46 },
  { from: 14, to: 17, at: 0.82 },
  { from: 15, to: 16, at: 0.76 },
  // Cầu nối liên cụm (sáng rõ nhất khi bước vào resolve / done)
  { from: 12, to: 14, bridge: true, at: 0.72 },
  { from: 7, to: 17, bridge: true, at: 0.86 },
  { from: 18, to: 13, bridge: true, at: 0.90 }
]

const TONE_VAR: Record<StageNode['tone'], string> = {
  blue: 'var(--blue)',
  teal: 'var(--teal)',
  violet: 'var(--violet)',
  amber: 'var(--amber)',
  magenta: 'var(--magenta)',
  green: 'var(--green)'
}

/**
 * Sân khấu đồ thị tri thức sống động cho màn quét & lập chỉ mục:
 * nút bung dần và cạnh tự vẽ theo tiến độ thật từ engine; gọn nhẹ bằng SVG thuần, tuân thủ `prefers-reduced-motion`.
 */
export function IndexingGraphStage({ state, progress, caption }: Props) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0))
  // Khi đang chạy structure mà bước đầu chưa báo số, vẫn cho nở vài nút đầu để khung luôn sống động.
  const effective =
    state === 'done' ? 1
      : state === 'resolve' ? 1
      : state === 'structure' ? Math.max(0.24, clamped)
      : state === 'scanning' || state === 'queued' ? 0.16
      : clamped
  const active = state === 'scanning' || state === 'queued' || state === 'structure' || state === 'resolve'

  return (
    <div className="idx-stage" data-state={state} aria-hidden="true">
      <svg className="idx-stage-svg" viewBox="0 0 480 168" fill="none">
        <defs>
          <radialGradient id="idx-aura" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--idx-accent)" stopOpacity="0.22" />
            <stop offset="65%" stopColor="var(--idx-accent)" stopOpacity="0.05" />
            <stop offset="100%" stopColor="var(--idx-accent)" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Quầng sáng nền nhẹ quanh tâm đồ thị */}
        <circle cx="240" cy="84" r="92" fill="url(#idx-aura)" className="idx-aura" />

        {/* Vòng quét nhẹ khi scanning/queued/structure/resolve */}
        {active && (
          <g className="idx-radar">
            <circle cx="240" cy="84" r="24" className="idx-radar-ring" />
            <circle cx="240" cy="84" r="24" className="idx-radar-ring idx-radar-ring-2" />
          </g>
        )}

        {/* Các cạnh nối giữa nút */}
        <g className="idx-edges">
          {EDGES.map((edge, idx) => {
            const a = NODES[edge.from]
            const b = NODES[edge.to]
            const visible = state === 'done' || state === 'resolve'
              ? true
              : state === 'structure'
                ? effective >= edge.at
                : !edge.bridge && edge.at <= 0.14
            const highlight = state === 'resolve' || state === 'done'
            return (
              <line
                key={`${edge.from}-${edge.to}`}
                x1={a.x}
                y1={a.y}
                x2={b.x}
                y2={b.y}
                pathLength={100}
                className={`idx-edge${visible ? ' is-on' : ''}${edge.bridge ? ' is-bridge' : ''}${highlight ? ' is-flowing' : ''}`}
                style={{ animationDelay: `${(idx % 6) * 0.22}s` }}
              />
            )
          })}
        </g>

        {/* Các nút tri thức */}
        <g className="idx-nodes">
          {NODES.map((node, idx) => {
            const visible = state === 'done' || state === 'resolve'
              ? true
              : effective >= node.at
            const color = state === 'done'
              ? (node.hub ? 'var(--green)' : TONE_VAR[node.tone])
              : state === 'error' && node.id === 0
                ? 'var(--color-error-red)'
                : TONE_VAR[node.tone]
            return (
              <g
                key={node.id}
                className={`idx-node${visible ? ' is-on' : ''}${node.hub ? ' is-hub' : ''}`}
                style={{
                  transformOrigin: `${node.x}px ${node.y}px`,
                  '--node-color': color,
                  transitionDelay: `${(idx % 5) * 35}ms`
                } as React.CSSProperties}
              >
                {node.hub && visible && (
                  <circle cx={node.x} cy={node.y} r={node.r + 5.5} className="idx-node-halo" />
                )}
                <circle cx={node.x} cy={node.y} r={node.r} className="idx-node-core" />
              </g>
            )
          })}
        </g>
      </svg>
      {caption && (
        <div className="idx-stage-caption">
          <span className="idx-stage-dot" />
          <span>{caption}</span>
        </div>
      )}
    </div>
  )
}
