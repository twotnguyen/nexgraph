import { useId, useState, type FormEvent } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { useDbAnnotations } from './lib/dbAnnotations'

export type DbDfdTarget =
  | { kind: 'process'; id: string; defaultName: string; assignActor: boolean }
  | { kind: 'external'; id: string; defaultName: string }

/** Đổi tên một tiến trình hoặc tác nhân của DFD; tiến trình mức 1 còn gán được cho một tác nhân riêng. */
export function DbDfdEditor({ target, actorNames, onClose }: { target: DbDfdTarget; actorNames: readonly string[]; onClose: () => void }) {
  const { get, save } = useDbAnnotations()
  const listId = useId()
  const storedName = get('dfd_label', target.id) ?? ''
  const storedActor = target.kind === 'process' ? (get('dfd_actor', target.id) ?? '') : ''
  const [name, setName] = useState(storedName)
  const [actor, setActor] = useState(storedActor)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const assignActor = target.kind === 'process' && target.assignActor

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    setSaving(true)
    setError(null)
    try {
      if (name.trim() !== storedName) await save('dfd_label', target.id, name.trim())
      if (assignActor && actor.trim() !== storedActor) await save('dfd_actor', target.id, actor.trim())
      onClose()
    } catch (err: unknown) {
      setError(errorMsg(err))
      setSaving(false)
    }
  }

  return (
    <form
      className="db-dfd-editor"
      aria-label={tr('Đặt tên trên sơ đồ luồng dữ liệu')}
      onSubmit={(event) => void submit(event)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        // Esc ở đây chỉ đóng ô đặt tên, không thoát toàn khung.
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}
    >
      <label>
        <span>{target.kind === 'process' ? tr('Tên tiến trình') : tr('Tên tác nhân')}</span>
        <input
          type="text"
          value={name}
          maxLength={120}
          disabled={saving}
          placeholder={target.defaultName}
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      {assignActor && (
        <label>
          <span>{tr('Tác nhân kích hoạt tiến trình này')}</span>
          <input
            type="text"
            value={actor}
            maxLength={120}
            disabled={saving}
            list={listId}
            placeholder={tr('Để trống: theo loại điểm vào')}
            onChange={(event) => setActor(event.target.value)}
          />
          <datalist id={listId}>
            {actorNames.map((item) => (
              <option key={item} value={item} />
            ))}
          </datalist>
        </label>
      )}
      <div className="db-edit-actions">
        <button type="submit" className="db-tool-btn" disabled={saving}>
          {saving ? tr('Đang lưu…') : tr('Lưu')}
        </button>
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
