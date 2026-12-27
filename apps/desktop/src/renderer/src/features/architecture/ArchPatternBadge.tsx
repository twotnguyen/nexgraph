import { useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import type { ArchPattern } from '@nexgraph/contracts/graph-types'
import { Icon } from '../../shared/ui/icons'
import { useLocale } from '../../shared/lib/locale'
import { tr, vi } from '../../i18n/strings'
import { buildArchAskPrompt, confidenceLabel, hasVisiblePattern, layerColor } from './archPatternModel'
import './archPattern.css'

export interface ArchPatternBadgeProps {
  pattern: ArchPattern | null
  onOpenArch?: (layerId?: string) => void
  onAskNex?: (prompt: string) => void
}

/** Chip gọn trên thanh tiêu đề Workspace kèm popover mô hình kiến trúc, phân tầng thực tế và vi phạm chiều phụ thuộc. */
export function ArchPatternBadge({ pattern, onOpenArch, onAskNex }: ArchPatternBadgeProps) {
  useLocale()
  const overlayId = useId()
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    window.dispatchEvent(new CustomEvent('nexgraph:overlay-open', { detail: overlayId }))
    const onOverlayOpen = (event: Event): void => {
      if ((event as CustomEvent<string>).detail !== overlayId) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    const onPointerDown = (e: MouseEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('nexgraph:overlay-open', onOverlayOpen)
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      window.removeEventListener('nexgraph:overlay-open', onOverlayOpen)
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [open, overlayId])

  if (!hasVisiblePattern(pattern)) return null

  const scorePct = Math.round(pattern.score * 100)
  const extras = [...pattern.frameworks, ...pattern.secondary_tags]
  const tooltip = extras.length > 0
    ? `${pattern.primary_name} (${scorePct}%) · ${extras.slice(0, 4).join(', ')}`
    : `${pattern.primary_name} (${scorePct}%)`
  const layerLabel = (id: string) => pattern.layers.find((l) => l.id === id)?.label ?? id

  return (
    <div className="arch-pattern-badge-wrap" ref={wrapRef}>
      <button
        type="button"
        className="arch-pattern-chip"
        data-confidence={pattern.confidence}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={tr('Mô hình kiến trúc: {name}', { name: pattern.primary_name })}
        title={tooltip}
        onClick={() => setOpen((cur) => !cur)}
      >
        <Icon name="arch" size={13} />
        <span className="arch-pattern-chip-name">{pattern.primary_name}</span>
        {pattern.violations_count > 0 && <span className="arch-pattern-viol-dot" aria-hidden="true" />}
      </button>

      {open && (
        <div role="dialog" aria-label={tr('Mô hình kiến trúc')} className="arch-pattern-popover">
          <header className="arch-pattern-popover-head">
            <div className="arch-pattern-popover-title">
              <strong>{pattern.primary_name}</strong>
              <div className="arch-pattern-meta-row">
                <span className="arch-confidence-pill" data-confidence={pattern.confidence}>
                  {`${confidenceLabel(pattern.confidence)} · ${scorePct}%`}
                </span>
                {pattern.violations_count > 0 && (
                  <span className="arch-violation-pill">
                    {tr('{count} vi phạm chiều phụ thuộc', { count: pattern.violations_count })}
                  </span>
                )}
              </div>
            </div>
            <button type="button" className="ws-icon-button" aria-label={vi.arch.close} onClick={() => setOpen(false)}>×</button>
          </header>

          {pattern.summary && <p className="arch-pattern-summary">{pattern.summary}</p>}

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

          {pattern.layers.length > 0 && (
            <section className="arch-pattern-section">
              <h4>{tr('Phân tầng thực tế')}</h4>
              <table className="arch-layer-table">
                <tbody>
                  {pattern.layers.map((layer) => (
                    <tr key={layer.id}>
                      <td>
                        <button
                          type="button"
                          className="arch-layer-row-btn"
                          onClick={() => { setOpen(false); onOpenArch?.(layer.id) }}
                        >
                          <span className="arch-layer-dot" style={{ '--layer-c': layerColor(layer.role) } as CSSProperties} />
                          <span>{layer.label}</span>
                        </button>
                      </td>
                      <td className="num">{vi.arch.files(layer.files)}</td>
                      <td className="num">{tr('{count} ký hiệu', { count: layer.symbols })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {pattern.layer_flows.length > 0 && (
            <section className="arch-pattern-section">
              <h4>{tr('Chiều phụ thuộc')}</h4>
              <ul className="arch-flow-list">
                {pattern.layer_flows.slice(0, 6).map((flow) => (
                  <li key={`${flow.from_layer}->${flow.to_layer}`} className={`arch-flow-item${flow.is_violation ? ' is-violation' : ''}`}>
                    <span>{`${layerLabel(flow.from_layer)} → ${layerLabel(flow.to_layer)}`}</span>
                    <span className="arch-flow-count">
                      {flow.is_violation ? `${tr('Vi phạm tầng')} · ${flow.edge_count}` : flow.edge_count}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {(onOpenArch || onAskNex) && (
            <footer className="arch-pattern-actions">
              {onOpenArch && (
                <button type="button" className="arch-primary" onClick={() => { setOpen(false); onOpenArch() }}>
                  <Icon name="arch" size={14} />
                  <span>{tr('Mở bản đồ Kiến trúc')}</span>
                </button>
              )}
              {onAskNex && (
                <button type="button" onClick={() => { setOpen(false); onAskNex(buildArchAskPrompt(pattern)) }}>
                  <Icon name="spark" size={14} />
                  <span>{tr('Hỏi Nex về kiến trúc')}</span>
                </button>
              )}
            </footer>
          )}
        </div>
      )}
    </div>
  )
}
