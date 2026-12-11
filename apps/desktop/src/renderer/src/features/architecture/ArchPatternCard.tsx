import type { CSSProperties } from 'react'
import { Icon } from '../../shared/ui/icons'
import { tr, vi } from '../../i18n/strings'
import { confidenceLabel, hasVisiblePattern, layerColor, useArchPattern } from './archPatternModel'
import './archPattern.css'

export interface ArchPatternCardProps {
  projectId: string
  refreshKey?: number
  disabled?: boolean
  onSelectLayer: (layerId?: string) => void
}

/** Thẻ nhận diện mô hình kiến trúc trên màn Tổng quan dự án kèm Layer Stack Pills nhảy thẳng vào tab Kiến trúc. */
export function ArchPatternCard({ projectId, refreshKey = 0, disabled = false, onSelectLayer }: ArchPatternCardProps) {
  const { pattern } = useArchPattern(projectId, refreshKey, !disabled)
  if (!hasVisiblePattern(pattern)) return null

  const scorePct = Math.round(pattern.score * 100)
  const extras = [...pattern.frameworks, ...pattern.secondary_tags]

  return (
    <section className="workbench-panel arch-pattern-card" aria-label={tr('Mô hình kiến trúc')}>
      <header className="panel-title">
        <h2>{tr('Mô hình kiến trúc')}</h2>
        <span className="arch-confidence-pill" data-confidence={pattern.confidence}>
          {`${confidenceLabel(pattern.confidence)} · ${scorePct}%`}
        </span>
        {pattern.violations_count > 0 && (
          <span className="arch-violation-pill">
            {tr('{count} vi phạm chiều phụ thuộc', { count: pattern.violations_count })}
          </span>
        )}
        <button type="button" className="link" onClick={() => onSelectLayer(undefined)}>
          {tr('Mở bản đồ Kiến trúc')}
        </button>
      </header>

      <div className="arch-pattern-card-top">
        <h3 className="arch-pattern-card-name">{pattern.primary_name}</h3>
        {extras.length > 0 && (
          <div className="arch-pattern-tags">
            {pattern.frameworks.map((fw) => (
              <span key={`fw:${fw}`} className="arch-tag-pill is-fw">{fw}</span>
            ))}
            {pattern.secondary_tags.map((tag) => (
              <span key={`tag:${tag}`} className="arch-tag-pill">{tag}</span>
            ))}
          </div>
        )}
      </div>

      {pattern.summary && <p className="arch-pattern-summary">{pattern.summary}</p>}

      {pattern.layers.length > 0 && (
        <div className="arch-layer-pills" role="group" aria-label={tr('Phân tầng thực tế')}>
          {pattern.layers.map((layer) => (
            <button
              key={layer.id}
              type="button"
              className="arch-layer-pill"
              style={{ '--layer-c': layerColor(layer.role) } as CSSProperties}
              title={vi.arch.files(layer.files)}
              onClick={() => onSelectLayer(layer.id)}
            >
              <span className="arch-layer-dot" />
              <span>{layer.label}</span>
              <span className="arch-layer-pill-count">{layer.files}</span>
            </button>
          ))}
        </div>
      )}

      {pattern.layers.length === 0 && (
        <div>
          <button type="button" className="arch-layer-pill" onClick={() => onSelectLayer(undefined)}>
            <Icon name="arch" size={13} />
            <span>{tr('Mở bản đồ Kiến trúc')}</span>
          </button>
        </div>
      )}
    </section>
  )
}
