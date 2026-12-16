import { useState, type FormEvent } from 'react'
import type { DbConceptualRelationship } from '@nexgraph/contracts/db-types'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { useDbAnnotations } from './lib/dbAnnotations'
import { defaultRelationLabel, relationLabelKey } from './lib/relationLabels'

export interface DbRelationLabelEditorProps {
  relationship: DbConceptualRelationship
  fromLabel: string
  toLabel: string
  onClose: () => void
}

/** Ô đặt nhãn cho một quan hệ của ERD khái niệm, hiện ở đầu khung vẽ. Enter lưu, Esc huỷ; để trống là về nhãn mặc định. */
export function DbRelationLabelEditor({ relationship, fromLabel, toLabel, onClose }: DbRelationLabelEditorProps) {
  const { get, save } = useDbAnnotations()
  const key = relationLabelKey(relationship)
  const stored = get('relation_label', key)
  const [draft, setDraft] = useState(stored ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<Message | null>(null)

  const commit = async (value: string) => {
    if (saving) return
    setSaving(true)
    setError(null)
    try {
      await save('relation_label', key, value.trim())
      onClose()
    } catch (err: unknown) {
      setError(errorMsg(err))
      setSaving(false)
    }
  }
  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    void commit(draft)
  }

  return (
    <form
      className="db-relation-editor"
      aria-label={tr('Nhãn quan hệ')}
      onSubmit={onSubmit}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        // Esc ở đây chỉ đóng ô nhãn, không thoát toàn khung.
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}
    >
      <label>
        <span>{tr('Nhãn quan hệ {from} → {to} ({via})', { from: fromLabel, to: toLabel, via: relationship.via })}</span>
        <input
          type="text"
          value={draft}
          maxLength={120}
          disabled={saving}
          placeholder={defaultRelationLabel(relationship)}
          autoFocus
          onChange={(event) => setDraft(event.target.value)}
        />
      </label>
      <div className="db-edit-actions">
        <button type="submit" className="db-tool-btn" disabled={saving}>
          {saving ? tr('Đang lưu…') : tr('Lưu')}
        </button>
        {stored && (
          <button type="button" className="db-tool-btn" disabled={saving} onClick={() => void commit('')}>
            {tr('Dùng nhãn mặc định')}
          </button>
        )}
        <button type="button" className="db-tool-btn" disabled={saving} onClick={onClose}>
          {tr('Huỷ')}
        </button>
      </div>
      {error && (
        <p className="db-doc-status is-error" role="alert">
          {msgText(error)}
        </p>
      )}
    </form>
  )
}
