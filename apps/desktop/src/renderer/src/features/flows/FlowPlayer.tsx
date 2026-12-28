import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { tr, vi } from '../../i18n/strings'
import { eventToStroke, isMacPlatform } from '../../shared/lib/commands'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { RuntimeTraceImportPanel } from './RuntimeTraceImportPanel'
import { TaintSlicePanel } from './TaintSlicePanel'

export interface FlowGuardLine {
  condition: string
  expression?: string
  negated?: boolean
  kind?: string
  line?: number | null
  branch?: string
}

export interface FlowEffectLine {
  category: 'http' | 'db' | 'io' | 'event' | string
  detail: string
  line?: number | null
  statusCode?: number | null
  status_code?: number | null
}

export interface FlowParallelGroupBadge {
  group_id: string
  kind: string
  line_start?: number
  line_end?: number
  ordered?: boolean
}

export type FlowLineFilter = 'all' | 'guards' | 'effects'

export interface FlowPlayerHandle {
  togglePlay: () => void
  speedDown: () => void
  speedUp: () => void
  toggleDrawer: (kind: 'taint' | 'runtime') => void
  closeDrawer: () => void
}

export interface Props {
  count: number
  index: number
  onChange: (index: number) => void
  /** Lý do hoặc ngữ cảnh của bước hiện tại (caller, dòng gọi, nhãn điều khiển). */
  rationale?: string | null
  /** Điều kiện nhánh theo phạm vi (`C03`). */
  guards?: FlowGuardLine[]
  guardExpression?: string | null
  /** Dòng tác dụng phụ I/O / HTTP / DB (`C03`). */
  effects?: FlowEffectLine[]
  /** Nhóm thực thi song song (`Promise.all`, `asyncio.gather`...). */
  parallelGroup?: FlowParallelGroupBadge | null
  /** Lý do fallback khi AST lỗi hoặc thiếu nguồn. */
  missingReason?: string | null
  /** Lọc hiển thị dòng điều kiện / tác dụng phụ. */
  filter?: FlowLineFilter
  onFilterChange?: (filter: FlowLineFilter) => void
  onSelectLine?: (line: number) => void
  /** G028 / G029: Mở bảng lần dữ liệu taint & nạp vết chạy runtime ngay từ thanh luồng. */
  projectId?: string
  activeFile?: string | null
  activeLine?: number | null
  onOpenCode?: (file: string, line: number, lineEnd?: number, column?: number) => void
  /** Tắt phím tắt nội bộ trên .player-bar khi FlowsView đã điều phối toàn khung nhìn. */
  managedShortcuts?: boolean
  /** Đăng ký API điều khiển player (play/pause, tốc độ, drawer) cho phím tắt toàn FlowsView. */
  onControlsReady?: (api: FlowPlayerHandle | null) => void
}

export const SPEEDS = [
  { label: '0,5×', ms: 3000 },
  { label: '1×', ms: 1500 },
  { label: '2×', ms: 750 }
]

export function FlowPlayer({
  count,
  index,
  onChange,
  rationale,
  guards,
  guardExpression,
  effects,
  parallelGroup,
  missingReason,
  filter: controlledFilter,
  onFilterChange,
  onSelectLine,
  projectId,
  activeFile,
  activeLine,
  onOpenCode,
  managedShortcuts = false,
  onControlsReady
}: Props) {
  const [playing, setPlaying] = useState(false)
  const [speedMs, setSpeedMs] = useState(1500)
  const [internalFilter, setInternalFilter] = useState<FlowLineFilter>('all')
  const [activeDrawer, setActiveDrawer] = useState<'taint' | 'runtime' | null>(null)
  const indexRef = useRef(index)
  indexRef.current = index
  const activeFilter = controlledFilter ?? internalFilter
  const updateFilter = (next: FlowLineFilter) => {
    if (controlledFilter === undefined) setInternalFilter(next)
    onFilterChange?.(next)
  }

  // Khi tới bước cuối thì tự dừng
  useEffect(() => {
    if (index >= count - 1) {
      setPlaying(false)
    }
  }, [index, count])

  useEffect(() => {
    if (!playing) return
    const timer = setInterval(() => {
      const next = indexRef.current + 1
      if (next < count) {
        onChange(next)
      } else {
        setPlaying(false)
      }
    }, speedMs)
    return () => clearInterval(timer)
  }, [playing, speedMs, count, onChange])

  const togglePlay = useCallback(() => {
    setPlaying((cur) => {
      if (!cur && indexRef.current >= count - 1) {
        onChange(0)
      }
      return !cur
    })
  }, [count, onChange])

  const speedDown = useCallback(() => {
    setSpeedMs((cur) => {
      const idx = SPEEDS.findIndex((s) => s.ms === cur)
      const nextIdx = Math.max(0, (idx === -1 ? 1 : idx) - 1)
      return SPEEDS[nextIdx].ms
    })
  }, [])

  const speedUp = useCallback(() => {
    setSpeedMs((cur) => {
      const idx = SPEEDS.findIndex((s) => s.ms === cur)
      const nextIdx = Math.min(SPEEDS.length - 1, (idx === -1 ? 1 : idx) + 1)
      return SPEEDS[nextIdx].ms
    })
  }, [])

  const toggleDrawer = useCallback((kind: 'taint' | 'runtime') => {
    if (!projectId) return
    setActiveDrawer((cur) => (cur === kind ? null : kind))
  }, [projectId])

  const closeDrawer = useCallback(() => setActiveDrawer(null), [])

  useEscapeLayer(ESCAPE_PRIORITY.OVERLAY, activeDrawer !== null, closeDrawer)

  useEffect(() => {
    if (!onControlsReady) return
    onControlsReady({ togglePlay, speedDown, speedUp, toggleDrawer, closeDrawer })
    return () => onControlsReady(null)
  }, [onControlsReady, togglePlay, speedDown, speedUp, toggleDrawer, closeDrawer])

  const onKeyDown = (e: KeyboardEvent) => {
    if (managedShortcuts) return
    const target = e.target as HTMLElement | null
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return
    }
    const stroke = eventToStroke(e.nativeEvent)
    if (stroke === 'arrowright') {
      e.preventDefault()
      if (index < count - 1) onChange(index + 1)
    } else if (stroke === 'arrowleft') {
      e.preventDefault()
      if (index > 0) onChange(index - 1)
    } else if (stroke === 'space') {
      e.preventDefault()
      togglePlay()
    } else if (stroke === 'home' || (isMacPlatform() && stroke === 'mod+arrowleft')) {
      e.preventDefault()
      if (count > 0) onChange(0)
    } else if (stroke === 'end' || (isMacPlatform() && stroke === 'mod+arrowright')) {
      e.preventDefault()
      if (count > 0) onChange(count - 1)
    } else if (stroke === ',') {
      e.preventDefault()
      speedDown()
    } else if (stroke === '.') {
      e.preventDefault()
      speedUp()
    } else if (stroke === 't') {
      e.preventDefault()
      toggleDrawer('taint')
    } else if (stroke === 'u') {
      e.preventDefault()
      toggleDrawer('runtime')
    }
  }

  const stepLabel = vi.flows.step(index + 1, count)
  const pct = count > 0 ? Math.min(100, Math.round(((index + 1) / count) * 100)) : 0
  const guardItems: FlowGuardLine[] = guards && guards.length > 0
    ? guards
    : guardExpression
      ? [{ condition: guardExpression, expression: guardExpression }]
      : []
  const effectItems: FlowEffectLine[] = effects ?? []
  const showBranchStrip = Boolean(
    guardItems.length > 0
    || effectItems.length > 0
    || parallelGroup
    || missingReason
    || onFilterChange
  )
  const showGuards = activeFilter === 'all' || activeFilter === 'guards'
  const showEffects = activeFilter === 'all' || activeFilter === 'effects'

  return (
    <div
      className="player-bar"
      role="group"
      aria-label={stepLabel}
      tabIndex={0}
      onKeyDown={onKeyDown}
    >
      <div
        className="player-progress"
        role="progressbar"
        aria-label={tr('Tiến trình luồng')}
        aria-valuemin={1}
        aria-valuemax={Math.max(1, count)}
        aria-valuenow={count > 0 ? Math.min(count, index + 1) : 0}
        aria-valuetext={`${stepLabel} (${pct}%)`}
      >
        <span style={{ width: `${pct}%` }} />
      </div>
      {rationale && (
        <div className="player-rationale muted small" role="status" title={rationale}>
          {rationale}
        </div>
      )}
      {showBranchStrip && (
        <div className="player-branch-strip" style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%', minWidth: 0 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <div role="group" aria-label={tr('Lọc điều kiện và tác dụng phụ')} style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4, minWidth: 0 }}>
              <button
                type="button"
                className={`btn-action${activeFilter === 'all' ? ' current' : ''}`}
                aria-pressed={activeFilter === 'all'}
                onClick={() => updateFilter('all')}
              >
                {tr('Tất cả')}
              </button>
              <button
                type="button"
                className={`btn-action${activeFilter === 'guards' ? ' current' : ''}`}
                aria-pressed={activeFilter === 'guards'}
                onClick={() => updateFilter('guards')}
              >
                {tr('Điều kiện nhánh ({count})', { count: guardItems.length })}
              </button>
              <button
                type="button"
                className={`btn-action${activeFilter === 'effects' ? ' current' : ''}`}
                aria-pressed={activeFilter === 'effects'}
                onClick={() => updateFilter('effects')}
              >
                {tr('Tác dụng phụ ({count})', { count: effectItems.length })}
              </button>
            </div>
            {parallelGroup && (
              <span
                className="flow-parallel-badge small"
                data-parallel-group={parallelGroup.group_id}
                style={{ padding: '2px 6px', borderRadius: 4, border: '1px solid var(--color-border)' }}
              >
                {tr('Song song · {kind}', { kind: parallelGroup.kind })}
              </span>
            )}
          </div>
          {missingReason && (
            <div className="flow-missing-reason muted small" role="status">
              {tr('Lùi về thứ tự mã: {reason}', { reason: missingReason })}
            </div>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {showGuards && guardItems.map((g, gIdx) => {
              const expr = g.expression ?? (g.negated ? `!${g.condition}` : g.condition)
              const lineNum = g.line ?? null
              return (
                <button
                  key={`guard-${gIdx}-${expr}-${lineNum ?? 'x'}`}
                  type="button"
                  className="flow-line-chip is-guard"
                  data-line-kind="guard"
                  disabled={lineNum == null || !onSelectLine}
                  onClick={() => lineNum != null && onSelectLine?.(lineNum)}
                  style={{
                    borderLeft: '3px solid var(--accent, #2563eb)',
                    background: 'var(--accent-soft, rgba(37, 99, 235, 0.1))',
                    padding: '2px 8px',
                    borderRadius: 4
                  }}
                >
                  <span>{tr('Điều kiện: {expr}', { expr })}</span>
                  {lineNum != null && <span className="muted small">{` · L${lineNum}`}</span>}
                </button>
              )
            })}
            {showEffects && effectItems.map((eff, eIdx) => {
              const lineNum = eff.line ?? null
              const status = eff.statusCode ?? eff.status_code ?? null
              return (
                <button
                  key={`effect-${eIdx}-${eff.category}-${eff.detail}-${lineNum ?? 'x'}`}
                  type="button"
                  className="flow-line-chip is-effect"
                  data-line-kind="effect"
                  data-effect-category={eff.category}
                  disabled={lineNum == null || !onSelectLine}
                  onClick={() => lineNum != null && onSelectLine?.(lineNum)}
                  style={{
                    borderLeft: '3px solid var(--warning, #d97706)',
                    background: 'var(--warning-soft, rgba(217, 119, 6, 0.12))',
                    padding: '2px 8px',
                    borderRadius: 4
                  }}
                >
                  <span>{tr('Tác dụng phụ ({cat}): {detail}', { cat: eff.category.toUpperCase(), detail: eff.detail })}</span>
                  {status != null && <span className="small">{` · HTTP ${status}`}</span>}
                  {lineNum != null && <span className="muted small">{` · L${lineNum}`}</span>}
                </button>
              )
            })}
          </div>
        </div>
      )}
      <div className="player-controls">
        <button
          type="button"
          className="btn-icon"
          disabled={index <= 0}
          onClick={() => onChange(0)}
          aria-label={vi.flows.first}
        >
          {vi.flows.first}
        </button>
        <button
          type="button"
          className="btn-icon"
          disabled={index <= 0}
          onClick={() => onChange(Math.max(0, index - 1))}
          aria-label={vi.flows.prev}
        >
          {vi.flows.prev}
        </button>
        <button
          type="button"
          className={`btn-icon play ${playing ? 'active' : ''}`}
          onClick={togglePlay}
          aria-label={playing ? vi.flows.pause : vi.flows.play}
        >
          {playing ? vi.flows.pause : vi.flows.play}
        </button>
        <button
          type="button"
          className="btn-icon"
          disabled={index >= count - 1}
          onClick={() => onChange(Math.min(count - 1, index + 1))}
          aria-label={vi.flows.next}
        >
          {vi.flows.next}
        </button>
        <button
          type="button"
          className="btn-icon"
          disabled={index >= count - 1}
          onClick={() => onChange(count - 1)}
          aria-label={vi.flows.last}
        >
          {vi.flows.last}
        </button>
      </div>

      <div className="step-counter">{stepLabel}</div>

      <div className="player-speed">
        <span className="muted small">{vi.flows.speed}</span>
        <div className="segmented">
          {SPEEDS.map((s) => (
            <label key={s.label}>
              <input
                type="radio"
                name="flow-speed"
                value={s.ms}
                checked={speedMs === s.ms}
                onChange={() => setSpeedMs(s.ms)}
              />
              <span>{tr(s.label)}</span>
            </label>
          ))}
        </div>
      </div>

      {projectId && (
        <div className="player-m3-tools" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, width: '100%' }}>
          <button
            type="button"
            className={`btn-action${activeDrawer === 'taint' ? ' current' : ''}`}
            aria-expanded={activeDrawer === 'taint'}
            onClick={() => setActiveDrawer((cur) => (cur === 'taint' ? null : 'taint'))}
          >
            {tr('Lần dữ liệu / Cắt lát')}
          </button>
          <button
            type="button"
            className={`btn-action${activeDrawer === 'runtime' ? ' current' : ''}`}
            aria-expanded={activeDrawer === 'runtime'}
            onClick={() => setActiveDrawer((cur) => (cur === 'runtime' ? null : 'runtime'))}
          >
            {tr('Vết chạy runtime')}
          </button>
        </div>
      )}

      {projectId && activeDrawer === 'taint' && (
        <div style={{ width: '100%', maxHeight: 340, overflowY: 'auto' }}>
          <TaintSlicePanel
            projectId={projectId}
            initialAnchor={activeFile ? { file: activeFile, line: activeLine ?? 1 } : undefined}
            onOpenCode={(file, line, col) => onOpenCode?.(file, line, undefined, col)}
            onSliceChange={(slice, enabled) => {
              if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('nexgraph:taint-slice', { detail: { projectId, slice, enabled } }))
              }
            }}
          />
        </div>
      )}

      {projectId && activeDrawer === 'runtime' && (
        <div style={{ width: '100%', maxHeight: 340, overflowY: 'auto' }}>
          <RuntimeTraceImportPanel
            projectId={projectId}
            onOpenFile={(file, line) => onOpenCode?.(file, line)}
          />
        </div>
      )}
    </div>
  )
}
