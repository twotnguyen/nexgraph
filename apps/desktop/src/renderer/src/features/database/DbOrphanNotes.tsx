import { useState } from 'react'
import type { DbAnnotation, DbDictionaryTable } from '@nexgraph/contracts/db-types'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { columnDescKey, useDbAnnotations } from './lib/dbAnnotations'

/** Chú thích mô tả mà bảng hoặc cột của nó không còn trong lược đồ (đổi tên, đã xoá): giữ lại để gán sang chỗ mới hoặc xoá. */
export function orphanedNotes(notes: readonly DbAnnotation[], tables: readonly DbDictionaryTable[]): DbAnnotation[] {
  const tableKeys = new Set(tables.map((table) => table.full_name))
  const columnKeys = new Set(tables.flatMap((table) => table.columns.map((column) => columnDescKey(table.full_name, column.name))))
  return notes.filter((note) => {
    if (note.kind === 'column_desc') return !columnKeys.has(note.key)
    if (note.kind === 'table_desc') return !tableKeys.has(note.key)
    return false
  })
}

function OrphanRow({ note, targets }: { note: DbAnnotation; targets: readonly string[] }) {
  const { save } = useDbAnnotations()
  const [target, setTarget] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Message | null>(null)

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (err: unknown) {
      setError(errorMsg(err))
    }
    setBusy(false)
  }
  const reassign = () =>
    run(async () => {
      // Ghi chỗ mới trước rồi mới xoá chỗ cũ: lỗi giữa chừng thì chữ vẫn còn.
      await save(note.kind, target, note.value)
      await save(note.kind, note.key, '')
    })

  return (
    <li className="db-orphan">
      <code className="db-orphan-key">{note.key}</code>
      <p className="db-orphan-value">{note.value}</p>
      <div className="db-orphan-actions">
        <select aria-label={tr('Gán chú thích của {key} sang', { key: note.key })} value={target} disabled={busy} onChange={(event) => setTarget(event.target.value)}>
          <option value="">{note.kind === 'column_desc' ? tr('Chọn cột…') : tr('Chọn bảng…')}</option>
          {targets.map((key) => (
            <option key={key} value={key}>
              {key}
            </option>
          ))}
        </select>
        <button type="button" className="db-tool-btn" disabled={busy || !target} onClick={() => void reassign()}>
          {tr('Gán')}
        </button>
        {confirming ? (
          <button type="button" className="db-tool-btn" disabled={busy} onClick={() => void run(() => save(note.kind, note.key, ''))}>
            {tr('Xoá hẳn?')}
          </button>
        ) : (
          <button type="button" className="db-tool-btn" disabled={busy} onClick={() => setConfirming(true)}>
            {tr('Xoá')}
          </button>
        )}
      </div>
      {error && (
        <p className="db-doc-status is-error" role="alert">
          {msgText(error)}
        </p>
      )}
    </li>
  )
}

export function DbOrphanNotes({ tables }: { tables: readonly DbDictionaryTable[] }) {
  const { list, get } = useDbAnnotations()
  const orphans = orphanedNotes(list, tables)
  if (orphans.length === 0) return null
  // Chỉ gợi ý chỗ chưa có chữ tự nhập, để gán không đè mất chú thích khác.
  const columnTargets = tables.flatMap((table) => table.columns.map((column) => columnDescKey(table.full_name, column.name))).filter((key) => !get('column_desc', key))
  const tableTargets = tables.map((table) => table.full_name).filter((key) => !get('table_desc', key))
  return (
    <details className="db-dict-extra db-orphans">
      <summary>{tr('Chú thích không còn khớp ({count})', { count: orphans.length })}</summary>
      <ul>
        {orphans.map((note) => (
          <OrphanRow key={`${note.kind}:${note.key}`} note={note} targets={note.kind === 'column_desc' ? columnTargets : tableTargets} />
        ))}
      </ul>
    </details>
  )
}
