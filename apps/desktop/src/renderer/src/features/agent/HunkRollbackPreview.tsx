import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import type {
  HunkRollbackConflict,
  HunkRollbackPreview as HunkRollbackPreviewType,
  HunkRollbackPreviewItem,
  HunkRollbackResult
} from '@nexgraph/contracts/agent-types'
import { escapeDisplayIdentifier } from '@nexgraph/contracts/text-sanitize'
import { tr } from '../../i18n/strings'
import './approval-card.css'

export interface HunkRollbackPreviewProps {
  preview: HunkRollbackPreviewType
  result?: HunkRollbackResult | null
  selectedHunkIds?: string[]
  disabled?: boolean
  busy?: boolean
  error?: string | null
  onToggleHunk?: (hunkId: string, selected: boolean) => void
  onSelectGroup?: (groupId: string, selected: boolean) => void
  onSelectAll?: (selected: boolean) => void
  onApplyRollback?: (selectedHunkIds: string[]) => void
  onCancel?: () => void
  onInspectHunk?: (item: HunkRollbackPreviewItem) => void
}

const cardStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  minWidth: 0,
  maxWidth: '100%',
  padding: 10,
  borderRadius: 8,
  border: '1px solid var(--color-border)',
  background: 'var(--panel-raised, var(--color-surface))',
  color: 'var(--color-text)',
  boxSizing: 'border-box'
}

const groupBoxStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  minWidth: 0,
  padding: 8,
  borderRadius: 6,
  border: '1px solid var(--color-border)',
  background: 'var(--color-bg)'
}

const hunkRowStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  minWidth: 0,
  padding: 8,
  borderRadius: 6,
  border: '1px solid var(--color-border)',
  background: 'var(--color-surface)'
}

const preDiffStyle: CSSProperties = {
  margin: 0,
  padding: 8,
  maxHeight: 160,
  overflow: 'auto',
  borderRadius: 5,
  border: '1px solid var(--color-border)',
  background: 'var(--color-bg)',
  fontFamily: 'var(--font-mono)',
  fontSize: 11,
  lineHeight: 1.45,
  whiteSpace: 'pre',
  maxWidth: '100%',
  boxSizing: 'border-box'
}

const alertErrorStyle: CSSProperties = {
  margin: 0,
  padding: '8px 10px',
  borderRadius: 6,
  border: '1px solid color-mix(in srgb, var(--color-error-red) 45%, transparent)',
  background: 'var(--error-soft, color-mix(in srgb, var(--color-error-red) 12%, transparent))',
  color: 'var(--color-text)',
  fontSize: 11.5,
  overflowWrap: 'anywhere'
}

function conflictReasonLabel(reason: string): string {
  switch (reason) {
    case 'interleaved_user_edit':
      return tr('Người dùng đã sửa xen kẽ (giữ nguyên 100% bản người dùng)')
    case 'dependent_hunk_unselected':
      return tr('Thiếu hunk phụ thuộc cùng nhóm')
    case 'protected_path':
      return tr('Đường dẫn được bảo vệ')
    case 'outside_project':
      return tr('Đường dẫn nằm ngoài dự án')
    case 'symlink_blocked':
      return tr('Từ chối symlink không an toàn')
    case 'missing_checkpoint':
      return tr('Thiếu checkpoint hợp lệ')
    case 'write_error':
      return tr('Lỗi ghi tệp')
    default:
      return reason
  }
}

export function HunkRollbackPreview({
  preview,
  result,
  selectedHunkIds,
  disabled = false,
  busy = false,
  error,
  onToggleHunk,
  onSelectGroup,
  onSelectAll,
  onApplyRollback,
  onCancel,
  onInspectHunk
}: HunkRollbackPreviewProps) {
  const [internalSelected, setInternalSelected] = useState<string[]>(
    () => preview.selectedHunkIds ?? preview.hunks.map((h) => h.hunk_id)
  )
  const [expandedDiffIds, setExpandedDiffIds] = useState<Record<string, boolean>>({})

  useEffect(() => {
    if (selectedHunkIds !== undefined) return
    setInternalSelected(preview.selectedHunkIds ?? preview.hunks.map((h) => h.hunk_id))
  }, [preview.selectedHunkIds, preview.hunks, selectedHunkIds])

  const effectiveSelected = selectedHunkIds ?? internalSelected
  const selectedSet = useMemo(() => new Set(effectiveSelected), [effectiveSelected])

  const allHunkIds = useMemo(() => preview.hunks.map((h) => h.hunk_id), [preview.hunks])
  const allSelected = allHunkIds.length > 0 && allHunkIds.every((id) => selectedSet.has(id))

  const partialGroupErrors = useMemo(() => {
    const errors: Array<{ group_id: string; reason: string; missingCount: number }> = []
    for (const grp of preview.requiredGroups) {
      const picked = grp.hunk_ids.filter((id) => selectedSet.has(id))
      if (picked.length > 0 && picked.length < grp.hunk_ids.length) {
        errors.push({
          group_id: grp.group_id,
          reason: grp.reason,
          missingCount: grp.hunk_ids.length - picked.length
        })
      }
    }
    return errors
  }, [preview.requiredGroups, selectedSet])

  const combinedConflicts = useMemo(() => {
    const merged: HunkRollbackConflict[] = []
    const seen = new Set<string>()
    for (const c of [...preview.conflicts, ...(result?.conflicted_hunks ?? [])]) {
      const key = `${c.hunk_id}:${c.path}:${c.reason}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(c)
    }
    return merged
  }, [preview.conflicts, result?.conflicted_hunks])

  const groupedHunks = useMemo(() => {
    const byId = new Map(preview.hunks.map((h) => [h.hunk_id, h]))
    const assigned = new Set<string>()
    const groups = preview.requiredGroups.map((grp) => {
      const items: HunkRollbackPreviewItem[] = []
      for (const hid of grp.hunk_ids) {
        const found = byId.get(hid)
        if (found) {
          items.push(found)
          assigned.add(hid)
        }
      }
      return { ...grp, items }
    })
    const independent = preview.hunks.filter((h) => !assigned.has(h.hunk_id))
    return { groups, independent }
  }, [preview.hunks, preview.requiredGroups])

  const toggleSingle = (hunkId: string, nextChecked: boolean) => {
    if (onToggleHunk) {
      onToggleHunk(hunkId, nextChecked)
      return
    }
    setInternalSelected((prev) => {
      const set = new Set(prev)
      if (nextChecked) set.add(hunkId)
      else set.delete(hunkId)
      return [...set]
    })
  }

  const toggleGroup = (groupId: string, hunkIds: string[], nextChecked: boolean) => {
    if (onSelectGroup) {
      onSelectGroup(groupId, nextChecked)
      return
    }
    setInternalSelected((prev) => {
      const set = new Set(prev)
      for (const id of hunkIds) {
        if (nextChecked) set.add(id)
        else set.delete(id)
      }
      return [...set]
    })
  }

  const toggleAll = (nextChecked: boolean) => {
    if (onSelectAll) {
      onSelectAll(nextChecked)
      return
    }
    setInternalSelected(nextChecked ? [...allHunkIds] : [])
  }

  const toggleDiff = (hunkId: string) => {
    setExpandedDiffIds((prev) => ({ ...prev, [hunkId]: !prev[hunkId] }))
  }

  const filesNotRestored = result?.files_not_restored ?? []
  const hasRestoredFiles = (result?.restored_files?.length ?? 0) > 0 || (result?.applied_hunks.length ?? 0) > 0
  const hasBlockingPartialGroup = partialGroupErrors.length > 0
  const applyDisabled =
    disabled ||
    busy ||
    effectiveSelected.length === 0 ||
    hasBlockingPartialGroup

  const renderHunkItem = (hunk: HunkRollbackPreviewItem) => {
    const checked = selectedSet.has(hunk.hunk_id)
    const diffOpen = Boolean(expandedDiffIds[hunk.hunk_id])
    const safePath = escapeDisplayIdentifier(hunk.path)
    return (
      <div key={hunk.hunk_id} style={hunkRowStyle} data-testid={`hunk-item-${hunk.hunk_id}`}>
        <div className="approval-head" style={{ flexWrap: 'wrap', gap: 6 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: '1 1 200px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={checked}
              disabled={disabled || busy}
              aria-label={tr('Chọn hunk {id} của {path}', { id: hunk.hunk_id, path: safePath })}
              onChange={(event) => toggleSingle(hunk.hunk_id, event.target.checked)}
            />
            <span className="mono" style={{ overflowWrap: 'anywhere', fontWeight: 500, fontSize: 12 }} title={safePath}>
              {safePath}
            </span>
          </label>
          <div className="row" style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
            <span className="approval-badge">{`@@ -${hunk.old_start},${hunk.old_lines} +${hunk.new_start},${hunk.new_lines} @@`}</span>
            <span className="approval-badge">{hunk.eol}</span>
            {hunk.has_bom && <span className="approval-badge">BOM</span>}
            <span
              className="approval-badge"
              style={{
                borderColor: hunk.can_restore ? 'var(--green)' : 'var(--color-error-red)',
                color: hunk.can_restore ? 'var(--green)' : 'var(--color-error-red)'
              }}
            >
              {hunk.can_restore ? tr('Sẵn sàng') : tr('Xung đột')}
            </span>
            {hunk.preview_diff && (
              <button type="button" className="approval-inspect" onClick={() => toggleDiff(hunk.hunk_id)}>
                {diffOpen ? tr('Ẩn diff') : tr('Xem diff')}
              </button>
            )}
            {onInspectHunk && (
              <button type="button" className="approval-inspect" onClick={() => onInspectHunk(hunk)}>
                {tr('So chi tiết')}
              </button>
            )}
          </div>
        </div>
        {!hunk.can_restore && hunk.conflict_reason && (
          <div className="muted" style={{ fontSize: 11 }}>
            {conflictReasonLabel(hunk.conflict_reason)}
          </div>
        )}
        {diffOpen && hunk.preview_diff && (
          <pre style={preDiffStyle}><code>{hunk.preview_diff}</code></pre>
        )}
      </div>
    )
  }

  return (
    <section
      className="hunk-rollback-preview"
      style={cardStyle}
      aria-label={tr('Xem trước hoàn tác theo hunk')}
      data-preserved-preview={String(Boolean(result?.preserved_preview ?? preview.preserved_preview))}
    >
      <div className="approval-head" style={{ flexWrap: 'wrap', gap: 6 }}>
        <div style={{ minWidth: 0, flex: '1 1 220px' }}>
          <strong style={{ fontSize: 12.5 }}>{tr('Xem trước hoàn tác theo hunk')}</strong>
          <div className="approval-meta" style={{ marginTop: 2 }}>
            {preview.taskId && (
              <span className="approval-badge" title={preview.taskId}>
                {tr('Tác vụ: {id}', { id: preview.taskId.slice(0, 8) })}
              </span>
            )}
            <span className="approval-badge">
              {tr('Đã chọn {selected}/{total} hunk', { selected: effectiveSelected.length, total: preview.hunks.length })}
            </span>
            {combinedConflicts.length > 0 && (
              <span className="approval-badge" style={{ borderColor: 'var(--color-error-red)', color: 'var(--color-error-red)' }}>
                {tr('{count} xung đột', { count: combinedConflicts.length })}
              </span>
            )}
          </div>
        </div>
        <div className="row" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {preview.hunks.length > 0 && (
            <button
              type="button"
              className="approval-inspect"
              disabled={disabled || busy}
              onClick={() => toggleAll(!allSelected)}
            >
              {allSelected ? tr('Bỏ chọn tất cả') : tr('Chọn tất cả')}
            </button>
          )}
          {onCancel && (
            <button type="button" className="approval-inspect" disabled={busy} onClick={onCancel}>
              {tr('Đóng')}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div style={alertErrorStyle} role="alert">
          <strong>{tr('Không thể hoàn tác')}: </strong>
          <span>{error}</span>
          <div className="muted" style={{ marginTop: 4 }}>
            {tr('Bản xem trước vẫn được giữ nguyên để bạn kiểm tra và thử lại.')}
          </div>
        </div>
      )}

      {filesNotRestored.length > 0 && (
        <div style={alertErrorStyle} role="alert" data-testid="files-not-restored-alert">
          <strong>
            {result?.atomic_aborted
              ? tr('Lỗi ghi giữa chừng — đã hoàn tác nguyên tử, chưa khôi phục được các tệp sau:')
              : tr('Các tệp chưa được khôi phục:')}
          </strong>
          <ul style={{ margin: '4px 0 4px 16px', padding: 0 }}>
            {filesNotRestored.map((item) => (
              <li key={`${item.path}:${item.reason}`}>
                <code className="mono">{escapeDisplayIdentifier(item.path)}</code>
                <span> — {item.reason}</span>
              </li>
            ))}
          </ul>
          <div className="muted">
            {tr('Bản xem trước vẫn được giữ nguyên (preserved_preview) để bạn kiểm soát.')}
          </div>
        </div>
      )}

      {hasRestoredFiles && filesNotRestored.length === 0 && (
        <div
          role="status"
          style={{
            padding: '6px 8px',
            borderRadius: 6,
            border: '1px solid color-mix(in srgb, var(--green) 45%, transparent)',
            background: 'var(--success-soft, color-mix(in srgb, var(--green) 12%, transparent))',
            fontSize: 11.5
          }}
        >
          {tr('Đã khôi phục {hunks} hunk trên {files} tệp (giữ nguyên EOL & phần sửa ngoài vùng).', {
            hunks: result?.applied_hunks.length ?? 0,
            files: result?.restored_files?.length ?? 0
          })}
        </div>
      )}

      {partialGroupErrors.map((grp) => (
        <div key={`partial:${grp.group_id}`} className="approval-warning" role="alert">
          {tr('Nhóm phụ thuộc "{id}" ({reason}) yêu cầu chọn đủ cả nhóm (còn thiếu {count} hunk).', {
            id: grp.group_id,
            reason: grp.reason,
            count: grp.missingCount
          })}
        </div>
      ))}

      {combinedConflicts.length > 0 && (
        <div className="approval-warning" role="alert" data-testid="hunk-conflicts-alert">
          <strong>{tr('Phát hiện xung đột hoặc sửa xen kẽ — không ghi đè bản người dùng:')}</strong>
          <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
            {combinedConflicts.map((c) => (
              <li key={`${c.hunk_id}:${c.path}:${c.reason}`} style={{ marginTop: 4 }}>
                <div>
                  <code className="mono">{escapeDisplayIdentifier(c.path)}</code>
                  <span> · {conflictReasonLabel(c.reason)}</span>
                </div>
                <div className="muted">{c.detail}</div>
                {c.expected_after_sha256 && c.actual_sha256 && (
                  <div className="muted mono" style={{ fontSize: 10.5 }}>
                    {`expected=${c.expected_after_sha256.slice(0, 12)} · actual=${c.actual_sha256.slice(0, 12)}`}
                  </div>
                )}
                {c.manual_diff && (
                  <pre style={{ ...preDiffStyle, marginTop: 4, maxHeight: 110 }}><code>{c.manual_diff}</code></pre>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="approval-scroll" style={{ maxHeight: 280, display: 'flex', flexDirection: 'column', gap: 8 }}>
        {preview.hunks.length === 0 ? (
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>
            {tr('Không còn hunk nào cần hoàn tác trong tác vụ này.')}
          </p>
        ) : (
          <>
            {groupedHunks.groups.map((grp) => {
              const allInGroup = grp.items.length > 0 && grp.items.every((item) => selectedSet.has(item.hunk_id))
              return (
                <div key={grp.group_id} style={groupBoxStyle} data-testid={`required-group-${grp.group_id}`}>
                  <label style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 11.5 }}>
                    <input
                      type="checkbox"
                      checked={allInGroup}
                      disabled={disabled || busy}
                      aria-label={tr('Chọn cả nhóm phụ thuộc {id}', { id: grp.group_id })}
                      onChange={(event) => toggleGroup(grp.group_id, grp.hunk_ids, event.target.checked)}
                    />
                    <strong>{tr('Nhóm phụ thuộc: {id}', { id: grp.group_id })}</strong>
                    <span className="muted">— {grp.reason}</span>
                  </label>
                  {grp.items.map(renderHunkItem)}
                </div>
              )
            })}
            {groupedHunks.independent.map(renderHunkItem)}
          </>
        )}
      </div>

      {preview.post_write_checks && (
        <div className="approval-meta" style={{ justifyContent: 'space-between' }}>
          <span className="approval-badge">
            {preview.post_write_checks.syntax_ok ? tr('Cú pháp: đạt') : tr('Cú pháp: lỗi')}
          </span>
          <span className="approval-badge">
            {tr('Tham chiếu treo: {count}', { count: preview.post_write_checks.dangling_refs })}
          </span>
          {preview.post_write_checks.placeholders_found.length > 0 && (
            <span className="approval-badge" style={{ borderColor: 'var(--amber)' }}>
              {tr('Placeholder sót: {count}', { count: preview.post_write_checks.placeholders_found.length })}
            </span>
          )}
        </div>
      )}

      {onApplyRollback && (
        <div className="row approval-actions" style={{ flexWrap: 'wrap' }}>
          <button
            type="button"
            className="primary"
            disabled={applyDisabled}
            onClick={() => onApplyRollback(effectiveSelected)}
          >
            {busy ? tr('Đang hoàn tác…') : tr('Hoàn tác các hunk đã chọn')}
          </button>
        </div>
      )}
    </section>
  )
}
