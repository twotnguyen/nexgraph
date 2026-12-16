import { useRef, useState, type KeyboardEvent } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'

export interface DbEditableTextProps {
  /** Chữ người dùng đã nhập; ưu tiên hơn `fromCode`. */
  userValue: string | undefined
  /** Chữ lấy từ mã nguồn (`///`, `COMMENT ON`), hiện khi người dùng chưa nhập. */
  fromCode: string | null | undefined
  /** Nhãn nút sửa và ô nhập, ví dụ "Sửa mô tả cột status". */
  label: string
  /** Lưu chữ mới (rỗng là xoá chữ tự nhập); ném lỗi khi thất bại. */
  onSave: (value: string) => Promise<void>
}

/** Mô tả sửa tại chỗ: bấm bút hoặc nhấp đúp để sửa, Enter lưu, Esc huỷ. Lưu lỗi thì giữ nguyên chữ đang gõ. */
export function DbEditableText({ userValue, fromCode, label, onSave }: DbEditableTextProps) {
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const editBtn = useRef<HTMLButtonElement>(null)
  const shown = userValue || fromCode || ''

  const close = () => {
    setDraft(null)
    setError(null)
    requestAnimationFrame(() => editBtn.current?.focus())
  }
  const open = () => {
    setError(null)
    setDraft(shown)
  }
  const commit = async () => {
    if (draft === null || saving) return
    const next = draft.trim()
    if (next === shown) {
      close()
      return
    }
    setSaving(true)
    setError(null)
    try {
      await onSave(next)
      close()
    } catch (err: unknown) {
      setError(errorMsg(err))
    } finally {
      setSaving(false)
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      // Esc của ô đang sửa chỉ huỷ việc sửa, không thoát toàn khung hay đóng bảng thông tin.
      event.preventDefault()
      event.stopPropagation()
      close()
    } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void commit()
    }
  }

  if (draft !== null) {
    return (
      <div className="db-edit">
        <textarea
          className="db-edit-input"
          aria-label={label}
          value={draft}
          rows={2}
          maxLength={2000}
          disabled={saving}
          autoFocus
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="db-edit-actions">
          <button type="button" className="db-tool-btn" disabled={saving} onClick={() => void commit()}>
            {saving ? tr('Đang lưu…') : tr('Lưu')}
          </button>
          <button type="button" className="db-tool-btn" disabled={saving} onClick={close}>
            {tr('Huỷ')}
          </button>
        </div>
        {error && (
          <p className="db-doc-status is-error" role="alert">
            {msgText(error)}
          </p>
        )}
      </div>
    )
  }

  return (
    <div className="db-edit-view" onDoubleClick={open}>
      {shown && <span className="db-edit-text">{shown}</span>}
      {shown && <span className="db-edit-source">{userValue ? tr('bạn nhập') : tr('từ mã')}</span>}
      <button ref={editBtn} type="button" className="db-edit-btn" aria-label={label} title={label} onClick={open}>
        ✎
      </button>
    </div>
  )
}
