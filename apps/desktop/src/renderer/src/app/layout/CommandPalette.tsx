import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { availableCommands, bindingFor, eventToStroke, formatKey, runCommand, setBinding, useCommand, useKeybindings, validateBinding, type CommandDef } from '../../shared/lib/commands'
import { localizeCommand } from '../../shared/lib/commandLabels'
import { fuzzyFilter } from '../../shared/lib/fuzzy'
import { useLocale } from '../../shared/lib/locale'
import { tr } from '../../i18n/strings'
import { Highlight, Picker } from '../../shared/ui/Picker'

const HITS = 'nexgraph.command.hits'
const HIDDEN_COMMANDS = new Set(['command_palette.toggle', 'command_palette.graph'])
const isGraphCommand = (command: CommandDef): boolean =>
  command.id.startsWith('graph.') || command.id === 'graph_search.toggle' || command.id === 'view.report' || command.id === 'view.graph' || command.id === 'changes.toggle'

const readHits = (): Record<string, number> => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(HITS) ?? '{}')
    return parsed && typeof parsed === 'object' ? parsed as Record<string, number> : {}
  } catch {
    return {}
  }
}
const commandKey = (command: CommandDef) => command.id
const commandLabel = (command: CommandDef) => {
  const { title, category } = localizeCommand(command)
  return `${category}: ${title}`
}

function Recorder({ commandId, onDone }: { commandId: string; onDone: (key: string | undefined, restoreFocus?: boolean) => void }) {
  const [strokes, setStrokes] = useState<string[]>([])
  const elRef = useRef<HTMLSpanElement>(null)
  useEffect(() => { elRef.current?.focus() }, [])
  const candidate = strokes.join(' ')
  const validation = useMemo(() => (candidate ? validateBinding(commandId, candidate) : null), [commandId, candidate])
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
    if (plain && event.key === 'Escape') return onDone(undefined)
    if (plain && event.key === 'Enter') {
      if (!candidate) return onDone(undefined)
      if (!validateBinding(commandId, candidate).ok) return
      return onDone(candidate)
    }
    if (plain && event.key === 'Backspace') return setStrokes([])
    const stroke = eventToStroke(event.nativeEvent)
    if (stroke) setStrokes((current) => [...current, stroke].slice(-2))
  }
  const errorMessage = validation && !validation.ok ? tr(validation.error ?? 'Tổ hợp phím không hợp lệ.') : null
  return <span className="picker-recorder-wrap">
    <span className="picker-recorder" data-keymap-recorder tabIndex={0} role="textbox" aria-invalid={errorMessage ? 'true' : undefined}
      aria-label={tr('Nhấn tổ hợp phím mới')}
      ref={elRef} onKeyDown={onKeyDown} onBlur={() => onDone(undefined, false)}>
      {candidate ? formatKey(candidate) : tr('Nhấn phím… (Enter lưu, Esc huỷ)')}
    </span>
    {errorMessage && <span className="picker-error" role="alert">{errorMessage}</span>}
  </span>
}

/** Gắn một lần ở gốc app: ⌘⇧P mở bảng lệnh, ⌘K (hoặc ⌘K ⌘K khi có hợp âm) ưu tiên hành động đồ thị; lệnh dùng nhiều đứng trước khi chưa gõ. */
export function CommandPaletteHost() {
  useLocale()
  const [items, setItems] = useState<CommandDef[] | null>(null)
  const [recording, setRecording] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  useKeybindings()
  const openPalette = useCallback((graphFirst = false) => {
    setRecording(null)
    setItems((open) => {
      if (open) return null
      const hits = readHits()
      return availableCommands()
        .filter((command) => !HIDDEN_COMMANDS.has(command.id))
        .sort((a, b) => {
          if (graphFirst) {
            const diff = Number(isGraphCommand(b)) - Number(isGraphCommand(a))
            if (diff !== 0) return diff
          }
          return (hits[b.id] ?? 0) - (hits[a.id] ?? 0)
        })
    })
  }, [])
  useCommand('command_palette.toggle', () => openPalette(false))
  useCommand('command_palette.graph', () => openPalette(true))

  const filterCommands = useCallback((list: readonly CommandDef[], query: string) => {
    const primary = fuzzyFilter(list, query, commandLabel)
    if (!query.trim()) return primary
    const matchedIds = new Set(primary.map((r) => r.item.id))
    const remaining = list.filter((c) => !matchedIds.has(c.id))
    const byAlias = fuzzyFilter(remaining, query, (c) => `${c.id.replace(/[._]/g, ' ')} ${c.keywords ?? ''}`)
      .map(({ item }) => ({ item, positions: [] as number[] }))
    return [...primary, ...byAlias]
  }, [])
  if (!items) return null
  const close = () => { setRecording(null); setItems(null) }
  return (
    <Picker label={tr('Bảng lệnh')} placeholder={tr('Chạy lệnh…')} className="command-palette" items={items} itemKey={commandKey} itemText={commandLabel}
      filter={filterCommands}
      empty={tr('Không có lệnh khớp')} onCancel={close} inputRef={inputRef}
      onActive={(command) => setRecording((current) => current && current !== command.id ? null : current)}
      onSecondary={(command) => setRecording(command.id)}
      footer={(command, pick) => !command ? null : recording === command.id
        ? <Recorder commandId={command.id} onDone={(key, restoreFocus = true) => {
          setRecording(null)
          if (key !== undefined) setBinding(command.id, key)
          if (restoreFocus) inputRef.current?.focus()
        }} />
        : <>
          <button type="button" disabled={!!bindingFor(command.id)} onClick={() => setRecording(command.id)}>{tr('Thêm phím tắt…')}</button>
          <button type="button" disabled={!bindingFor(command.id)} onClick={() => setRecording(command.id)}>{tr('Đổi phím tắt…')} <kbd>{formatKey('mod+enter')}</kbd></button>
          <button type="button" onClick={pick}>{tr('Chạy')} <kbd>↵</kbd></button>
        </>}
      onPick={(command) => {
        close()
        const hits = readHits()
        try { localStorage.setItem(HITS, JSON.stringify({ ...hits, [command.id]: (hits[command.id] ?? 0) + 1 })) } catch { /* bỏ qua */ }
        // Chạy sau khi bảng đóng để lệnh mở hộp thoại khác nhận được focus.
        setTimeout(() => runCommand(command.id))
      }}
      itemData={(command) => ({ 'data-command-id': command.id })}
      renderItem={(command, positions) => {
        const key = bindingFor(command.id)
        return <>
          <span><Highlight text={commandLabel(command)} positions={positions} /></span>
          <kbd>{key ? formatKey(key) : '—'}</kbd>
        </>
      }} />
  )
}

export const CommandPalette = CommandPaletteHost
