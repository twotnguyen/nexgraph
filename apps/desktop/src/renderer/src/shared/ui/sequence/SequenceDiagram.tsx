import type { SequenceDetail } from '@nexgraph/contracts/overview-api'
import { useId, useMemo, useState } from 'react'
import { tr } from '../../../i18n/strings'
import { lifelineLabel, messageSentence } from './sequenceLabels'
import { layoutSequence, SEQ_HEAD_HEIGHT } from './sequenceLayout'
import './sequence.css'

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const

export interface SequenceDiagramProps {
  detail: SequenceDetail
  onOpenCode: (file: string, line?: number) => void
  className?: string
}

/**
 * Sơ đồ tuần tự dùng chung cho DatabaseView và ApiView, tự vẽ bằng SVG (bố cục ở `sequenceLayout`).
 *
 * Luật trình bày: thao tác luôn có chữ kèm mã (C/R/U/D hoặc tên hàm gọi), nét đứt và "~" cho liên kết suy ra yếu,
 * nên màu không phải tín hiệu duy nhất. SVG là hình minh hoạ (`role="img"`), bản chữ ngay dưới phục vụ bàn phím và
 * trình đọc màn hình; bấm mũi tên hoặc dòng văn bản để mở đúng dòng mã.
 */
export function SequenceDiagram({ detail, onOpenCode, className }: SequenceDiagramProps) {
  const layout = useMemo(() => layoutSequence(detail), [detail])
  const [zoom, setZoom] = useState<(typeof ZOOM_STEPS)[number]>(1)
  const zoomAt = ZOOM_STEPS.indexOf(zoom)
  const markerId = `seq-arrow-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`
  const lifelines = useMemo(() => new Map(detail.lifelines.map((life) => [life.id, life])), [detail])
  const open = (file: string | null, line: number | null) => {
    if (file) onOpenCode(file, line ?? undefined)
  }

  return (
    <div className={`db-seq-wrap${className ? ` ${className}` : ''}`}>
      <div className="db-seq-zoom" role="group" aria-label={tr('Cỡ sơ đồ')}>
        <button
          type="button"
          className="db-pill-btn"
          aria-label={tr('Thu nhỏ sơ đồ')}
          disabled={zoomAt === 0}
          onClick={() => setZoom(ZOOM_STEPS[zoomAt - 1])}
        >
          −
        </button>
        <button type="button" className="db-pill-btn" aria-label={tr('Về cỡ gốc')} onClick={() => setZoom(1)}>
          {`${Math.round(zoom * 100)}%`}
        </button>
        <button
          type="button"
          className="db-pill-btn"
          aria-label={tr('Phóng to sơ đồ')}
          disabled={zoomAt === ZOOM_STEPS.length - 1}
          onClick={() => setZoom(ZOOM_STEPS[zoomAt + 1])}
        >
          +
        </button>
      </div>
      <div className="db-seq-scroll">
        <svg
          className="db-seq"
          width={Math.round(layout.width * zoom)}
          height={Math.round(layout.height * zoom)}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          style={zoom === 1 ? { maxWidth: layout.width, minWidth: Math.round(layout.width * 0.8) } : undefined}
          role="img"
          aria-label={tr('Sơ đồ tuần tự luồng {name}: {lifelines} lifeline, {messages} thông điệp', {
            name: detail.flow.name,
            lifelines: layout.lifelines.length,
            messages: layout.messages.length,
            lifelineCount: layout.lifelines.length,
            messageCount: layout.messages.length
          })}
        >
          <defs>
            <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto">
              <path d="M 0 0 L 10 5 L 0 10 z" className="db-seq-arrowhead" />
            </marker>
          </defs>

          {layout.lifelines.map((life) => (
            <g key={life.id} className={`db-seq-life is-${life.kind}${life.role ? ` is-role-${life.role}` : ''}`}>
              <title>{life.label}</title>
              <line x1={life.cx} y1={SEQ_HEAD_HEIGHT} x2={life.cx} y2={layout.lifelineBottom} className="db-seq-lifeline" />
              <rect x={life.boxX} y={4} width={life.boxWidth} height={SEQ_HEAD_HEIGHT - 8} rx={4} className="db-seq-head" />
              <text x={life.cx} y={SEQ_HEAD_HEIGHT / 2 + 4 - (life.lines.length - 1) * 6} textAnchor="middle" className="db-seq-head-text">
                {life.lines.map((line, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: tối đa hai dòng cố định của cùng một nhãn.
                  <tspan key={i} x={life.cx} dy={i === 0 ? 0 : 12}>
                    {line}
                  </tspan>
                ))}
              </text>
            </g>
          ))}

          {layout.messages.map((m) => {
            const clickable = m.file !== null
            const where = m.file ? `${m.file}${m.line ? `:${m.line}` : ''}` : ''
            return (
              <g
                key={m.index}
                className={`db-seq-msg is-${m.kind}${m.weak ? ' is-weak' : ''}${clickable ? ' is-link' : ''}`}
                role="presentation"
                onClick={clickable ? () => open(m.file, m.line) : undefined}
              >
                <title>{where ? `${m.label} — ${where}` : m.label}</title>
                {m.self ? (
                  <path
                    d={`M ${m.x1} ${m.y - 9} h 44 v 18 h -44`}
                    className="db-seq-arrow"
                    fill="none"
                    markerEnd={`url(#${markerId})`}
                  />
                ) : (
                  <line x1={m.x1} y1={m.y} x2={m.x2} y2={m.y} className="db-seq-arrow" markerEnd={`url(#${markerId})`} />
                )}
                <text x={m.labelX} y={m.self ? m.y + 4 : m.y - 7} textAnchor={m.labelAnchor} className="db-seq-label">
                  {m.shown}
                </text>
                {/* Vùng bấm rộng quanh mũi tên để không phải ngắm đúng nét mảnh. */}
                <rect
                  x={Math.min(m.x1, m.x2) - 4}
                  y={m.y - 20}
                  width={Math.abs(m.x2 - m.x1) + (m.self ? 180 : 8)}
                  height={32}
                  className="db-seq-hit"
                />
              </g>
            )
          })}
        </svg>
      </div>

      <details className="db-seq-text">
        <summary>{tr('Xem dạng văn bản')}</summary>
        <ol className="db-seq-steps">
          {detail.messages.map((message) => (
            <li key={message.index}>
              <span>{messageSentence(message, lifelines, layout.mergedDb)}</span>
              {message.file && (
                <button
                  type="button"
                  className="db-dict-link mono"
                  onClick={() => open(message.file, message.line)}
                  aria-label={tr('Mở {where}', { where: `${message.file}${message.line ? `:${message.line}` : ''}` })}
                >
                  {message.file}
                  {message.line ? `:${message.line}` : ''}
                </button>
              )}
            </li>
          ))}
        </ol>
        <p className="db-doc-hint">
          {detail.lifelines.map((life) => lifelineLabel(life)).join(' · ')}
        </p>
      </details>
    </div>
  )
}
