import type { PrDiffTourHunk, PrDiffTourResult, PrHunkKind, PrReviewGoal } from '@nexgraph/contracts/m4-review'
import { useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import { msgText, type Message } from '../../shared/lib/messages'
import { breakablePath } from '../../shared/ui/ViewShell'

export interface PrDiffTourPanelProps {
  projectId: string
  prNumber?: number | null
  tour: PrDiffTourResult | null
  loading?: boolean
  error?: Message | null
  actionError?: Message | null
  busyDigest?: string | null
  goal?: PrReviewGoal
  onGoalChange?: (goal: PrReviewGoal) => void
  onRetry?: () => void
  onDismissActionError?: () => void
  onToggleRead?: (hunk: PrDiffTourHunk, nextRead: boolean) => void | Promise<void>
  activeHunkDigest?: string | null
  onActiveHunkChange?: (digest: string) => void
  onVisibleHunksChange?: (hunks: PrDiffTourHunk[]) => void
  onOpenHunk?: (hunk: PrDiffTourHunk) => void
  onOpenDiff?: (filePath: string, line?: number, hunk?: PrDiffTourHunk) => void
  onOpenCode?: (filePath: string, line?: number) => void
}

type KindFilter = 'all' | PrHunkKind

const GOALS: ReadonlyArray<{ id: PrReviewGoal; label: string }> = [
  { id: 'impact', label: 'Ảnh hưởng' },
  { id: 'correctness', label: 'Tính đúng' },
  { id: 'security', label: 'Bảo mật' },
  { id: 'tests', label: 'Kiểm thử' }
]

const KIND_FILTERS: ReadonlyArray<{ id: KindFilter; label: string }> = [
  { id: 'all', label: 'Tất cả' },
  { id: 'signature', label: 'Chữ ký' },
  { id: 'body', label: 'Thân hàm' },
  { id: 'format', label: 'Định dạng' },
  { id: 'lockfile', label: 'Lockfile' }
]

const KIND_LABELS: Record<PrHunkKind, string> = {
  signature: 'Chữ ký',
  body: 'Thân hàm',
  format: 'Định dạng',
  lockfile: 'Lockfile'
}

const PR_TOUR_CSS = `
.pr-tour-root {
  container-type: inline-size;
  container-name: pr-tour;
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  width: 100%;
  max-width: 100%;
  padding: 12px 14px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--panel);
  color: var(--color-text);
  box-sizing: border-box;
  overflow-x: clip;
}

.pr-tour-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 12px;
  min-width: 0;
}

.pr-tour-title-block {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1 1 240px;
}

.pr-tour-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.pr-tour-title-row h4 {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
}

.pr-tour-sha-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--color-muted);
  min-width: 0;
}

.pr-tour-progress-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--color-surface);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}

.pr-tour-controls {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.pr-tour-chip-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.pr-tour-group-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--color-muted);
  margin-right: 2px;
}

.pr-tour-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  padding: 3px 10px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.pr-tour-chip:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--blue) 45%, var(--color-border));
}

.pr-tour-chip[aria-pressed='true'] {
  border-color: var(--blue);
  background: var(--accent-soft);
  color: var(--blue);
  font-weight: 650;
}

.pr-tour-chip.is-noise[aria-pressed='true'] {
  border-color: var(--amber);
  background: var(--amber-soft);
  color: var(--amber);
}

.pr-tour-alert {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  border-radius: 8px;
  background: var(--error-soft);
  color: var(--color-error-red);
  font-size: 12px;
  min-width: 0;
}

.pr-tour-hidden-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border: 1px dashed var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  font-size: 12px;
  min-width: 0;
}

.pr-tour-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.pr-tour-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  min-width: 0;
  max-width: 100%;
}

.pr-tour-card.is-read {
  border-color: color-mix(in srgb, var(--green) 40%, var(--color-border));
  background: color-mix(in srgb, var(--success-soft) 28%, var(--color-surface));
}

.pr-tour-card.is-active {
  outline: 2px solid var(--blue);
  outline-offset: 1px;
}

.pr-tour-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.pr-tour-card-ident {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 280px;
}

.pr-tour-order {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 26px;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--panel);
  border: 1px solid var(--color-border);
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.pr-tour-kind-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 650;
  border: 1px solid var(--color-border);
}

.pr-tour-kind-badge[data-kind='signature'] {
  background: var(--error-soft);
  color: var(--color-error-red);
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
}

.pr-tour-kind-badge[data-kind='body'] {
  background: var(--accent-soft);
  color: var(--blue);
  border-color: color-mix(in srgb, var(--blue) 45%, var(--color-border));
}

.pr-tour-kind-badge[data-kind='format'] {
  background: var(--panel);
  color: var(--color-muted);
}

.pr-tour-kind-badge[data-kind='lockfile'] {
  background: var(--amber-soft);
  color: var(--amber);
  border-color: color-mix(in srgb, var(--amber) 45%, var(--color-border));
}

.pr-tour-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  border: 1px solid var(--color-border);
  background: var(--panel);
  color: var(--color-text);
}

.pr-tour-tag.is-warn {
  background: var(--amber-soft);
  color: var(--amber);
  border-color: color-mix(in srgb, var(--amber) 45%, var(--color-border));
}

.pr-tour-tag.is-sec {
  background: var(--error-soft);
  color: var(--color-error-red);
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
}

.pr-tour-path {
  font-size: 12px;
  font-weight: 600;
  min-width: 0;
  overflow-wrap: anywhere;
}

.pr-tour-read-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  flex-shrink: 0;
}

.pr-tour-read-btn[aria-pressed='true'] {
  background: var(--success-soft);
  border-color: color-mix(in srgb, var(--green) 50%, var(--color-border));
  color: var(--green);
}

.pr-tour-reason {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.pr-tour-lockfile-box {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 9px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--panel);
  font-size: 11.5px;
  min-width: 0;
}

.pr-tour-lockfile-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.pr-tour-diff {
  margin: 0;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--panel);
  max-height: 180px;
  overflow: auto;
  font-size: 11.5px;
  line-height: 1.4;
  white-space: pre;
  word-break: normal;
}

.pr-tour-card-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.pr-tour-card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
`

function isFormatHunk(h: PrDiffTourHunk): boolean {
  return h.kind === 'format' || (Boolean(h.hidden_by_default) && h.kind !== 'lockfile')
}

function isLockfileHunk(h: PrDiffTourHunk): boolean {
  return h.kind === 'lockfile'
}

export function PrDiffTourPanel({
  projectId,
  prNumber,
  tour,
  loading = false,
  error = null,
  actionError = null,
  busyDigest = null,
  goal,
  onGoalChange,
  onRetry,
  onDismissActionError,
  onToggleRead,
  activeHunkDigest = null,
  onActiveHunkChange,
  onVisibleHunksChange,
  onOpenHunk,
  onOpenDiff,
  onOpenCode
}: PrDiffTourPanelProps) {
  const [localGoal, setLocalGoal] = useState<PrReviewGoal>('impact')
  const [kindFilter, setKindFilter] = useState<KindFilter>('all')
  const [showFormat, setShowFormat] = useState(false)
  const [showLockfile, setShowLockfile] = useState(false)
  const cardRefs = useRef(new Map<string, HTMLLIElement>())
  const onVisibleHunksChangeRef = useRef(onVisibleHunksChange)
  onVisibleHunksChangeRef.current = onVisibleHunksChange

  useEffect(() => {
    void projectId
    void prNumber
    setKindFilter('all')
    setShowFormat(false)
    setShowLockfile(false)
  }, [projectId, prNumber])

  const activeGoal: PrReviewGoal = goal ?? (tour?.goal as PrReviewGoal | undefined) ?? localGoal

  const handleGoalClick = (nextGoal: PrReviewGoal) => {
    setLocalGoal(nextGoal)
    onGoalChange?.(nextGoal)
  }

  const handleKindFilterClick = (nextKind: KindFilter) => {
    setKindFilter(nextKind)
    if (nextKind === 'format') setShowFormat(true)
    if (nextKind === 'lockfile') setShowLockfile(true)
  }

  const allHunks = tour?.hunks ?? []
  const formatTotal = useMemo(
    () => Math.max(tour?.hidden_counts?.format ?? 0, allHunks.filter(isFormatHunk).length),
    [tour?.hidden_counts?.format, allHunks]
  )
  const lockfileTotal = useMemo(
    () => Math.max(tour?.hidden_counts?.lockfile ?? 0, allHunks.filter(isLockfileHunk).length),
    [tour?.hidden_counts?.lockfile, allHunks]
  )

  const orderedHunks = useMemo(() => {
    const base = [...allHunks].sort((a, b) => a.order - b.order)
    if (onGoalChange) return base
    return base.sort((a, b) => {
      const aMatch = a.goal_relevance?.includes(activeGoal) ? 0 : 1
      const bMatch = b.goal_relevance?.includes(activeGoal) ? 0 : 1
      if (aMatch !== bMatch) return aMatch - bMatch
      return a.order - b.order
    })
  }, [allHunks, activeGoal, onGoalChange])

  const visibleHunks = useMemo(() => {
    return orderedHunks.filter((h) => {
      if (kindFilter !== 'all') return h.kind === kindFilter
      if (isFormatHunk(h) && !showFormat) return false
      if (isLockfileHunk(h) && !showLockfile) return false
      return true
    })
  }, [orderedHunks, kindFilter, showFormat, showLockfile])

  useEffect(() => {
    onVisibleHunksChangeRef.current?.(visibleHunks)
  }, [visibleHunks])

  useEffect(() => {
    if (!activeHunkDigest) return
    cardRefs.current.get(activeHunkDigest)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeHunkDigest])

  const readCount = tour ? tour.read_count : 0
  const totalCount = tour ? tour.total_count : 0
  const hiddenFormatVisibleNow = allHunks.filter((h) => isFormatHunk(h) && !showFormat).length
  const hiddenLockfileVisibleNow = allHunks.filter((h) => isLockfileHunk(h) && !showLockfile).length

  return (
    <section
      className="pr-tour-root"
      data-project-id={projectId}
      aria-label={tr('Tour đọc diff PR')}
    >
      <style>{PR_TOUR_CSS}</style>
      <header className="pr-tour-head">
        <div className="pr-tour-title-block">
          <div className="pr-tour-title-row">
            <h4>
              {prNumber != null
                ? tr('Tour đọc diff PR #{n}', { n: prNumber })
                : tr('Tour đọc diff PR')}
            </h4>
            {tour && (
              <span className="pr-tour-progress-pill" data-testid="pr-tour-progress">
                {tr('Đã đọc {read}/{total} hunk', {
                  read: formatNumber(readCount),
                  total: formatNumber(totalCount)
                })}
              </span>
            )}
          </div>
          {tour && (
            <div className="pr-tour-sha-meta mono">
              <span>{tour.repo_key || 'local'}</span>
              {tour.base_sha && <span>base: {tour.base_sha.slice(0, 7)}</span>}
              {tour.head_sha && <span>head: {tour.head_sha.slice(0, 7)}</span>}
            </div>
          )}
        </div>
      </header>

      <div className="pr-tour-controls">
        <div className="pr-tour-chip-group" role="group" aria-label={tr('Mục tiêu đọc diff')}>
          <span className="pr-tour-group-label">{tr('Mục tiêu')}:</span>
          {GOALS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="pr-tour-chip"
              aria-pressed={activeGoal === item.id}
              onClick={() => handleGoalClick(item.id)}
            >
              {tr(item.label)}
            </button>
          ))}
        </div>

        <div className="pr-tour-chip-group" role="group" aria-label={tr('Lọc loại hunk')}>
          <span className="pr-tour-group-label">{tr('Loại hunk')}:</span>
          {KIND_FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              className="pr-tour-chip"
              aria-pressed={kindFilter === f.id}
              onClick={() => handleKindFilterClick(f.id)}
            >
              {tr(f.label)}
            </button>
          ))}
        </div>

        <div className="pr-tour-chip-group" role="group" aria-label={tr('Bật tắt hunk ẩn mặc định')}>
          <span className="pr-tour-group-label">{tr('Phần ẩn mặc định')}:</span>
          <button
            type="button"
            className="pr-tour-chip is-noise"
            aria-pressed={showFormat}
            onClick={() => setShowFormat((prev) => !prev)}
          >
            {tr('Hiện hunk định dạng')} ({formatNumber(formatTotal)})
          </button>
          <button
            type="button"
            className="pr-tour-chip is-noise"
            aria-pressed={showLockfile}
            onClick={() => setShowLockfile((prev) => !prev)}
          >
            {tr('Hiện thay đổi lockfile')} ({formatNumber(lockfileTotal)})
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="pr-tour-alert">
          <span>{msgText(error)}</span>
          {onRetry && (
            <button type="button" onClick={onRetry}>
              {tr('Thử lại')}
            </button>
          )}
        </div>
      )}

      {actionError && (
        <div role="alert" className="pr-tour-alert">
          <span>{msgText(actionError)}</span>
          {onDismissActionError && (
            <button type="button" onClick={onDismissActionError}>
              {tr('Đóng')}
            </button>
          )}
        </div>
      )}

      {loading && (
        <p role="status" className="muted small">
          {tr('Đang dựng thứ tự đọc diff PR…')}
        </p>
      )}

      {!loading && !error && tour && visibleHunks.length === 0 && (
        kindFilter === 'all' && allHunks.length > 0 && (hiddenFormatVisibleNow > 0 || hiddenLockfileVisibleNow > 0) ? (
          <div className="pr-tour-hidden-banner" role="status">
            <span>
              {tr('Đang ẩn {n} hunk định dạng / lockfile theo mặc định. Bật chip để kiểm tra chi tiết.', {
                n: formatNumber(hiddenFormatVisibleNow + hiddenLockfileVisibleNow)
              })}
            </span>
            <div className="pr-tour-chip-group">
              {hiddenFormatVisibleNow > 0 && (
                <button type="button" className="pr-tour-chip" onClick={() => { setKindFilter('all'); setShowFormat(true) }}>
                  {tr('Mở hunk định dạng')}
                </button>
              )}
              {hiddenLockfileVisibleNow > 0 && (
                <button type="button" className="pr-tour-chip" onClick={() => { setKindFilter('all'); setShowLockfile(true) }}>
                  {tr('Mở thay đổi lockfile')}
                </button>
              )}
            </div>
          </div>
        ) : (
          <p className="muted small">{tr('Không có hunk nào khớp bộ lọc hiện tại.')}</p>
        )
      )}

      {!loading && visibleHunks.length > 0 && (
        <ol className="pr-tour-list">
          {visibleHunks.map((hunk) => {
            const targetLine = hunk.new_start > 0 ? hunk.new_start : Math.max(1, hunk.old_start)
            const canOpenDiff = Boolean(onOpenHunk || onOpenDiff)
            const canOpenCode = Boolean(onOpenCode)
            const isBusy = busyDigest === hunk.hunk_digest
            const isActive = activeHunkDigest === hunk.hunk_digest
            return (
              <li
                key={hunk.hunk_id || `${hunk.file_path}:${hunk.hunk_digest}`}
                ref={(el) => {
                  if (el) cardRefs.current.set(hunk.hunk_digest, el)
                  else cardRefs.current.delete(hunk.hunk_digest)
                }}
                className={`pr-tour-card${hunk.read ? ' is-read' : ''}${isActive ? ' is-active' : ''}`}
                data-hunk-kind={hunk.kind}
                data-active-hunk={isActive ? 'true' : undefined}
                onClick={() => onActiveHunkChange?.(hunk.hunk_digest)}
              >
                <div className="pr-tour-card-head">
                  <div className="pr-tour-card-ident">
                    <span className="pr-tour-order mono">#{hunk.order}</span>
                    <span className="pr-tour-kind-badge" data-kind={hunk.kind}>
                      {tr(KIND_LABELS[hunk.kind])}
                    </span>
                    {hunk.reversed_edge && (
                      <span className="pr-tour-tag is-warn">{tr('Đảo chiều cạnh')}</span>
                    )}
                    {hunk.taint_related && (
                      <span className="pr-tour-tag is-sec">{tr('Liên quan taint')}</span>
                    )}
                    {(hunk.arch_rule_ids ?? []).map((ruleId) => (
                      <span key={ruleId} className="pr-tour-tag is-warn">
                        {tr('Luật')}: {ruleId}
                      </span>
                    ))}
                    <span className="pr-tour-path mono">
                      {hunk.old_path ? `${hunk.old_path} → ` : ''}
                      {breakablePath(hunk.file_path)}
                    </span>
                    <span className="muted mono small">
                      -{hunk.old_start},{hunk.old_lines} +{hunk.new_start},{hunk.new_lines}
                    </span>
                  </div>

                  <button
                    type="button"
                    className="pr-tour-read-btn"
                    aria-pressed={hunk.read}
                    disabled={isBusy || !onToggleRead}
                    aria-label={tr('{state} hunk {file} ({digest})', {
                      state: hunk.read ? tr('Đã đọc') : tr('Đánh dấu đã đọc'),
                      file: hunk.file_path,
                      digest: hunk.hunk_digest.slice(0, 8)
                    })}
                    onClick={() => {
                      if (onToggleRead) void onToggleRead(hunk, !hunk.read)
                    }}
                  >
                    {isBusy ? tr('Đang lưu…') : hunk.read ? tr('Đã đọc') : tr('Đánh dấu đã đọc')}
                  </button>
                </div>

                <p className="pr-tour-reason">{hunk.reason}</p>

                {hunk.header && (
                  <div className="mono muted small">{hunk.header}</div>
                )}

                {hunk.lockfile_package_deltas && hunk.lockfile_package_deltas.length > 0 && (
                  <div className="pr-tour-lockfile-box">
                    <b>{tr('Thay đổi phụ thuộc trong lockfile ({n})', { n: hunk.lockfile_package_deltas.length })}</b>
                    <ul className="pr-tour-lockfile-list">
                      {hunk.lockfile_package_deltas.map((pkg) => (
                        <li
                          key={`${pkg.ecosystem ?? 'pkg'}:${pkg.name}:${pkg.old_version ?? ''}:${pkg.new_version ?? ''}`}
                          className="mono"
                        >
                          <span>{pkg.name}</span>
                          {': '}
                          <span className="muted">{pkg.old_version ?? '—'}</span>
                          {' → '}
                          <span>{pkg.new_version ?? '—'}</span>
                          {pkg.ecosystem ? <span className="muted"> ({pkg.ecosystem})</span> : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {hunk.test_paths && hunk.test_paths.length > 0 && (
                  <div className="pr-tour-chip-group">
                    <span className="muted small">{tr('Test liên quan')}:</span>
                    {hunk.test_paths.map((tp) => (
                      <span key={tp} className="pr-tour-tag mono">
                        {tp}
                      </span>
                    ))}
                  </div>
                )}

                {hunk.diff_text && (
                  <pre className="pr-tour-diff mono">{hunk.diff_text}</pre>
                )}

                <footer className="pr-tour-card-foot">
                  <span className="mono muted small" data-testid={`hunk-sha-${hunk.hunk_digest.slice(0, 8)}`}>
                    base {hunk.base_sha.slice(0, 7)} · head {hunk.head_sha.slice(0, 7)} · digest {hunk.hunk_digest.slice(0, 8)}
                  </span>

                  <div className="pr-tour-card-actions">
                    <button
                      type="button"
                      disabled={!canOpenDiff}
                      title={!canOpenDiff ? tr('Cần nối tab Diff từ workspace để mở hunk') : undefined}
                      onClick={() => {
                        if (onOpenHunk) {
                          onOpenHunk(hunk)
                        } else if (onOpenDiff) {
                          onOpenDiff(hunk.file_path, targetLine, hunk)
                        }
                      }}
                    >
                      {tr('Mở hunk trong Diff')}
                    </button>
                    <button
                      type="button"
                      disabled={!canOpenCode}
                      title={!canOpenCode ? tr('Cần callback mở tệp từ workspace') : undefined}
                      onClick={() => onOpenCode?.(hunk.file_path, targetLine)}
                    >
                      {tr('Mở tệp')}
                    </button>
                  </div>
                </footer>
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}
