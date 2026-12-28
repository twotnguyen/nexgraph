import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  COMMANDS,
  bindingFor,
  bindingSource,
  eventToStroke,
  formatKey,
  isCustomBinding,
  setBaseKeymap,
  setBinding,
  useBaseKeymap,
  useKeybindings,
  validateBinding,
  type KeySource
} from '../../shared/lib/commands'
import { BASE_KEYMAPS, type BaseKeymapId } from '../../shared/lib/baseKeymaps'
import { fuzzyFilter } from '../../shared/lib/fuzzy'
import { Highlight } from '../../shared/ui/Picker'
import { localizeCommand } from '../../shared/lib/commandLabels'
import { tr } from '../../i18n/strings'
import { useLocale } from '../../shared/lib/locale'

export interface KeymapEditorProps {
  initialQuery?: string
  onRecordingChange?: (recording: boolean) => void
}

const sourceLabel = (source: KeySource): string => tr(
  source === 'default' ? 'Mặc định' : source === 'base' ? 'Base' : 'Người dùng'
)

const text = (id: string) => {
  const command = COMMANDS.find((item) => item.id === id)
  if (!command) return id
  const { title, category } = localizeCommand(command)
  return `${category}: ${title}`
}

/** Ô ghi phím: nhấn tổ hợp (tối đa hai bước cho hợp âm), kiểm tra hợp lệ bằng `validateBinding`, Enter lưu, Esc huỷ, Backspace xoá. */
function Recorder({ commandId, onDone }: { commandId: string; onDone: (key: string | undefined) => void }) {
  const [strokes, setStrokes] = useState<string[]>([])
  const elRef = useRef<HTMLSpanElement>(null)
  useEffect(() => { elRef.current?.focus() }, [])

  const candidate = strokes.join(' ')
  const validation = useMemo(
    () => (candidate ? validateBinding(commandId, candidate) : null),
    [commandId, candidate]
  )

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
    if (plain && event.key === 'Escape') return onDone(undefined)
    if (plain && event.key === 'Enter') {
      if (!candidate) return onDone(undefined)
      const check = validateBinding(commandId, candidate)
      if (!check.ok) return
      return onDone(candidate)
    }
    if (plain && event.key === 'Backspace') return setStrokes([])
    const stroke = eventToStroke(event.nativeEvent)
    if (stroke) setStrokes((cur) => [...cur, stroke].slice(-2))
  }

  const errorMessage = validation && !validation.ok
    ? validation.errorCode === 'chord_prefix_conflict' && validation.chordConflicts.length > 0
      ? tr('Va chạm tiền tố hợp âm với: {commands}', { commands: validation.chordConflicts.map(text).join(', ') })
      : tr(validation.error ?? 'Tổ hợp phím không hợp lệ.')
    : null

  const conflictWarning = validation?.ok && validation.conflicts.length > 0
    ? tr('Sẽ gỡ phím của: {commands}', { commands: validation.conflicts.map(text).join(', ') })
    : null

  return (
    <div className="keymap-recorder-cell">
      <span
        className={`keymap-recorder${errorMessage ? ' is-invalid' : ''}`}
        data-keymap-recorder
        tabIndex={0}
        role="textbox"
        aria-invalid={errorMessage ? 'true' : undefined}
        aria-label={tr('Nhấn tổ hợp phím mới')}
        ref={elRef}
        onKeyDown={onKeyDown}
        onBlur={() => onDone(undefined)}
      >
        {candidate ? formatKey(candidate) : tr('Nhấn phím… (Enter lưu, Esc huỷ)')}
      </span>
      {errorMessage && <div className="keymap-validation-error" role="alert">{errorMessage}</div>}
      {conflictWarning && <div className="keymap-validation-warn" role="status">{conflictWarning}</div>}
    </div>
  )
}

/** Trang Phím tắt kiểu keymap editor của Wu: chọn base keymap, tìm lệnh, bấm đúp hoặc nút Đổi để ghi phím, nút Gỡ phím để unbind thật, nút Đặt lại để bỏ ghi đè. */
export function KeymapEditor({ initialQuery, onRecordingChange }: KeymapEditorProps = {}) {
  useLocale()
  useKeybindings()
  const base = useBaseKeymap()
  const [query, setQuery] = useState(initialQuery ?? '')
  const [editing, setEditing] = useState<string | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const onRecordingChangeRef = useRef(onRecordingChange)
  onRecordingChangeRef.current = onRecordingChange

  useEffect(() => {
    if (initialQuery !== undefined) setQuery(initialQuery)
  }, [initialQuery])

  useEffect(() => {
    onRecordingChangeRef.current?.(editing !== null)
    return () => { onRecordingChangeRef.current?.(false) }
  }, [editing])

  const trimmed = query.trim().toLowerCase()
  const rows = fuzzyFilter(COMMANDS.map((command) => command.id), query, (id) => {
    const raw = bindingFor(id)
    return `${text(id)} ${id} ${raw} ${raw ? formatKey(raw) : ''}`
  }).sort((a, b) => {
    if (!trimmed) return 0
    const aExact = a.item.toLowerCase() === trimmed ? 1 : 0
    const bExact = b.item.toLowerCase() === trimmed ? 1 : 0
    return bExact - aExact
  })

  return (
    <div className="keymap">
      <div className="settings-row">
        <div><label htmlFor="settings-base-keymap">{tr('Bộ phím tắt nền')}</label><p>{tr('Bộ phím nền theo IDE quen thuộc, áp ngay. Phím bạn tự sửa luôn thắng; lệnh không có trong bộ nền giữ phím mặc định.')}</p></div>
        <select id="settings-base-keymap" value={base} onChange={(event) => setBaseKeymap(event.target.value as BaseKeymapId)}>
          {Object.entries(BASE_KEYMAPS).map(([id, { label }]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </div>
      <input
        ref={searchRef}
        type="search"
        aria-label={tr('Tìm lệnh hoặc phím')}
        placeholder={tr('Tìm lệnh hoặc phím…')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <table>
        <thead><tr><th>{tr('Lệnh')}</th><th>{tr('Phím')}</th><th>{tr('Nguồn')}</th><th aria-label={tr('Thao tác')} /></tr></thead>
        <tbody>
          {rows.map(({ item: id, positions }) => {
            const key = bindingFor(id)
            const source = bindingSource(id)
            return (
              <tr key={id} data-command-id={id} onDoubleClick={() => setEditing(id)}>
                <td><Highlight text={text(id)} positions={positions.filter((p) => p < text(id).length)} /></td>
                <td>{editing === id
                  ? <Recorder commandId={id} onDone={(next) => { setEditing(null); if (next !== undefined) setBinding(id, next) }} />
                  : key ? <kbd>{formatKey(key)}</kbd> : <span className="muted">—</span>}</td>
                <td className="keymap-source">{key || source !== 'default' ? sourceLabel(source) : null}</td>
                <td className="keymap-actions">
                  <button type="button" style={{ opacity: 1 }} onClick={() => setEditing(id)}>{tr('Đổi')}</button>
                  {key && <button type="button" style={{ opacity: 1 }} title={tr('Gỡ phím tắt của lệnh này')} onDoubleClick={(e) => e.stopPropagation()} onClick={() => setBinding(id, '')}>{tr('Gỡ phím')}</button>}
                  {isCustomBinding(id) && <button type="button" style={{ opacity: 1 }} title={tr('Về phím của base keymap hoặc mặc định')} onDoubleClick={(e) => e.stopPropagation()} onClick={() => setBinding(id, null)}>{tr('Đặt lại')}</button>}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
