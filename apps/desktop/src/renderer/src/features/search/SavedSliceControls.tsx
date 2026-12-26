import type { NodeKind } from '@nexgraph/contracts/graph-types'
import type {
  SemanticSavedSlice,
  SemanticSearchCursor,
  SemanticSearchMode
} from '@nexgraph/contracts/semantic-search-types'
import { tr } from '../../i18n/strings'

export interface SliceSnapshotLock {
  revision: string | null
  policy: string | null
  index_fingerprint: string | null
}

export interface LockedSliceState {
  query: string
  mode: SemanticSearchMode
  scope: string
  kindsKey: string
  pageSize: number
  snapshot: SliceSnapshotLock
  /** Snapshot chuẩn trả về từ cursor/engine sau trang 1 (tránh gửi `rev:0` giả ở trang sau). */
  cursorSnapshot?: SliceSnapshotLock | null
  cursor: SemanticSearchCursor | null
  nextCursor: string | null
}

export interface SlicePaginationInfo {
  page: number
  hasMore: boolean
  skippedCount: number
  totalCount?: number | null
  previousRunDiff?: { added: number; removed: number } | null
}

export interface SavedSliceControlsProps {
  query: string
  mode: SemanticSearchMode
  scope: string
  kinds: NodeKind[]
  pageSize: number
  compactTree: boolean
  hideUtilities: boolean
  showFullNames: boolean
  snapshot: SliceSnapshotLock
  lockedSlice: LockedSliceState | null
  pagination: SlicePaginationInfo
  staleReason: string | null
  sliceActionError?: string | null
  busy: boolean
  savedSlices: SemanticSavedSlice[]
  onLockSlice: () => void
  onUnlockSlice: () => void
  onChangeScope: (scope: string) => void
  onChangePageSize: (size: number) => void
  onToggleCompactTree: () => void
  onToggleHideUtilities: () => void
  onToggleShowFullNames: () => void
  onPagePrev: () => void
  onPageNext: () => void
  onRerunSlice: () => void
  onSaveSlice: () => void
  onOpenSavedSlice: (slice: SemanticSavedSlice) => void
  onDeleteSavedSlice: (sliceId: string) => void
}

const SCOPE_OPTIONS = [
  { value: 'all', label: () => tr('Toàn bộ phạm vi') },
  { value: 'code', label: () => tr('Chỉ mã nguồn') },
  { value: 'docs', label: () => tr('Chỉ tài liệu') }
] as const

const PAGE_SIZE_OPTIONS = [2, 10, 20, 30] as const

function compactToken(value: string, hashLen = 8): string {
  const colonIdx = value.indexOf(':')
  if (colonIdx > 0 && colonIdx < 16) {
    const prefix = value.slice(0, colonIdx + 1)
    const rest = value.slice(colonIdx + 1)
    return rest.length > hashLen ? `${prefix}${rest.slice(0, hashLen)}` : value
  }
  return value.length > 12 ? value.slice(0, hashLen) : value
}

export function detectSnapshotDrift(locked: SliceSnapshotLock, current: SliceSnapshotLock): string | null {
  if ((locked.index_fingerprint ?? null) !== (current.index_fingerprint ?? null)) {
    return tr('Chỉ mục ngữ nghĩa đã thay đổi ({before} → {after}) — cần chạy lại truy vấn mới, không dùng cursor cũ.', {
      before: locked.index_fingerprint ?? '—',
      after: current.index_fingerprint ?? '—'
    })
  }
  if ((locked.policy ?? null) !== (current.policy ?? null)) {
    return tr('Quyền SourcePolicy đã thay đổi ({before} → {after}) — cần chạy lại truy vấn mới, không dùng cursor cũ.', {
      before: locked.policy ?? '—',
      after: current.policy ?? '—'
    })
  }
  if ((locked.revision ?? null) !== (current.revision ?? null)) {
    return tr('Revision đồ thị đã thay đổi ({before} → {after}) — cần chạy lại truy vấn mới.', {
      before: locked.revision ?? '—',
      after: current.revision ?? '—'
    })
  }
  return null
}

export function snapshotsMatch(a: SliceSnapshotLock, b: SliceSnapshotLock): boolean {
  return detectSnapshotDrift(a, b) === null
}

export function SavedSliceControls({
  query,
  mode,
  scope,
  kinds,
  pageSize,
  compactTree,
  hideUtilities,
  showFullNames,
  snapshot,
  lockedSlice,
  pagination,
  staleReason,
  sliceActionError,
  busy,
  savedSlices,
  onLockSlice,
  onUnlockSlice,
  onChangeScope,
  onChangePageSize,
  onToggleCompactTree,
  onToggleHideUtilities,
  onToggleShowFullNames,
  onPagePrev,
  onPageNext,
  onRerunSlice,
  onSaveSlice,
  onOpenSavedSlice,
  onDeleteSavedSlice
}: SavedSliceControlsProps) {
  const hasQuery = query.trim().length > 0
  const isLocked = lockedSlice !== null
  const activeCursorToken = lockedSlice?.nextCursor ?? lockedSlice?.cursor?.token ?? null

  return (
    <section className="search-explain-box" aria-label={tr('Lát cắt tìm kiếm tái lập (D09)')} data-testid="saved-slice-controls">
      <div className="search-toolbar-row">
        <div className="search-explain-pills">
          {!isLocked ? (
            <button
              type="button"
              className="search-chip"
              disabled={!hasQuery || busy}
              onClick={onLockSlice}
            >
              {tr('Khoá lát cắt')}
            </button>
          ) : (
            <button
              type="button"
              className="search-chip active"
              aria-pressed="true"
              disabled={busy}
              onClick={onUnlockSlice}
            >
              {tr('Mở khoá lát cắt')}
            </button>
          )}
          <button
            type="button"
            className="search-chip"
            disabled={!hasQuery || busy}
            onClick={onSaveSlice}
          >
            {tr('Lưu lát cắt')}
          </button>
        </div>

        <div className="search-explain-pills">
          <select
            aria-label={tr('Phạm vi lát cắt')}
            value={scope}
            disabled={busy}
            onChange={(e) => onChangeScope(e.target.value)}
          >
            {SCOPE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label()}</option>
            ))}
          </select>
          <select
            aria-label={tr('Cỡ trang lát cắt')}
            value={pageSize}
            disabled={busy}
            onChange={(e) => onChangePageSize(Number.parseInt(e.target.value, 10))}
          >
            {PAGE_SIZE_OPTIONS.map((n) => (
              <option key={n} value={n}>{tr('{n} mục/trang', { n })}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="search-toolbar-row">
        <div className="search-explain-pills">
          <button
            type="button"
            className={`search-chip${compactTree ? ' active' : ''}`}
            aria-pressed={compactTree}
            onClick={onToggleCompactTree}
          >
            {tr('Dạng cây gọn')}
          </button>
          <button
            type="button"
            className={`search-chip${hideUtilities ? ' active' : ''}`}
            aria-pressed={hideUtilities}
            onClick={onToggleHideUtilities}
          >
            {tr('Ẩn tiện ích')}
          </button>
          <button
            type="button"
            className={`search-chip${showFullNames ? ' active' : ''}`}
            aria-pressed={showFullNames}
            onClick={onToggleShowFullNames}
          >
            {tr('Mở tên đầy đủ')}
          </button>
        </div>
        {(() => {
          const fullRev = (lockedSlice?.cursorSnapshot?.revision ?? lockedSlice?.snapshot.revision ?? snapshot.revision) ?? '—'
          const fullPol = (lockedSlice?.cursorSnapshot?.policy ?? lockedSlice?.snapshot.policy ?? snapshot.policy) ?? 'default'
          const fullIdx = (lockedSlice?.cursorSnapshot?.index_fingerprint ?? lockedSlice?.snapshot.index_fingerprint ?? snapshot.index_fingerprint) ?? 'none'
          const fullLabel = tr('rev:{rev} · policy:{pol} · idx:{idx}', {
            rev: fullRev,
            pol: fullPol,
            idx: fullIdx
          })
          const shortLabel = tr('rev:{rev} · policy:{pol} · idx:{idx}', {
            rev: compactToken(fullRev),
            pol: compactToken(fullPol),
            idx: compactToken(fullIdx)
          })
          return (
            <span
              className="muted small mono"
              data-testid="slice-snapshot-badge"
              title={fullLabel}
              style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}
            >
              {shortLabel}
            </span>
          )
        })()}
      </div>

      {isLocked && (
        <div className="search-toolbar-row" data-testid="slice-pagination-bar">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 6px', minWidth: 0, width: '100%' }}>
            <button
              type="button"
              className="search-chip"
              disabled={busy || pagination.page <= 1}
              onClick={onPagePrev}
            >
              {tr('Trang trước')}
            </button>
            <span className="muted small" style={{ whiteSpace: 'nowrap' }}>
              {tr('Trang {page}', { page: pagination.page })}
              {pagination.skippedCount > 0 ? ` · ${tr('Đã bỏ qua {n}', { n: pagination.skippedCount })}` : ''}
            </span>
            <button
              type="button"
              className="search-chip"
              disabled={busy || Boolean(staleReason) || !pagination.hasMore}
              onClick={onPageNext}
            >
              {tr('Trang sau')}
            </button>
          </div>
          {(() => {
            const fullCursorText = `${activeCursorToken ? tr('cursor:{token}', { token: activeCursorToken.slice(0, 16) }) : tr('cursor:page-1')}${kinds.length > 0 ? ` · ${kinds.join(',')}` : ''} · ${mode}`
            return (
              <span
                className="muted small mono"
                title={fullCursorText}
                style={{ display: 'block', minWidth: 0, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                {fullCursorText}
              </span>
            )
          })()}
        </div>
      )}

      {pagination.previousRunDiff && (
        <p className="muted small" data-testid="slice-rerun-diff">
          {tr('So với lần chạy trước: +{added} mới, -{removed} không còn trong lát cắt.', {
            added: pagination.previousRunDiff.added,
            removed: pagination.previousRunDiff.removed
          })}
        </p>
      )}

      {staleReason && (
        <div role="alert" className="inline-message warning" data-testid="slice-stale-warning">
          <span>{staleReason}</span>{' '}
          <button type="button" className="primary" disabled={busy || !hasQuery} onClick={onRerunSlice}>
            {tr('Chạy lại truy vấn')}
          </button>
        </div>
      )}

      {sliceActionError && (
        <p role="alert" className="inline-message error" data-testid="slice-action-error">
          {sliceActionError}
        </p>
      )}

      {savedSlices.length > 0 && (
        <details>
          <summary className="small muted">
            {tr('Lát cắt đã lưu ({n})', { n: savedSlices.length })}
          </summary>
          <ul className="cross-check-list">
            {savedSlices.map((slice) => (
              <li key={slice.id} className="search-toolbar-row">
                <button
                  type="button"
                  className="link"
                  onClick={() => onOpenSavedSlice(slice)}
                >
                  <span className="mono">{slice.query}</span>
                  <span className="muted small">
                    {' '}· {slice.mode} · {slice.scope}
                    {slice.index_fingerprint ? ` · ${slice.index_fingerprint.slice(0, 10)}` : ''}
                  </span>
                </button>
                <button
                  type="button"
                  className="link"
                  aria-label={tr('Xoá lát cắt {q}', { q: slice.query })}
                  onClick={() => onDeleteSavedSlice(slice.id)}
                >
                  {tr('Xoá')}
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}
