import { tr } from '../../i18n/strings'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { EditorHandle } from '../editor/monaco'
import { useCommand } from '../../shared/lib/commands'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { addWatch, classifyDebugScope, isProtectedDebugPath, setBreakpoint, toDebugVariableSlice, toggleBreakpoint, useDebugState } from './debugState'
import { BreakpointForm } from './BreakpointForm'

type Edit = { line: number; node: HTMLElement; focus: 'condition' | 'logMessage' }

export function EditorDebug({ file, editor, active, cursor }: { file: string; editor: EditorHandle | null; active: boolean; cursor: number }) {
  const debug = useDebugState()
  const [menu, setMenu] = useState<{ line: number; x: number; y: number } | null>(null)
  const [edit, setEdit] = useState<Edit | null>(null)
  const editAt = (line: number, focus: Edit['focus']) => { setMenu(null); setEdit({ line, focus, node: document.createElement('div') }) }
  useCommand('debug.toggle_breakpoint', () => toggleBreakpoint(file, cursor), active && !!editor)
  useCommand('debug.edit_breakpoint', () => editAt(cursor, 'condition'), active && !!editor)
  useCommand('debug.add_watch', () => {
    const expr = editor?.getSelection?.()?.text?.trim() || editor?.getWordAtCursor?.()?.trim() || ''
    if (expr) addWatch(expr)
  }, active && !!editor)
  useEffect(() => active ? editor?.onGutterContext?.((line, x, y) => setMenu({ line, x, y })) : undefined, [active, editor])
  useEffect(() => { if (!active) { setMenu(null); setEdit(null) } }, [active])
  useEffect(() => {
    if (!edit || !editor?.addInlineZone) return
    return editor.addInlineZone(edit.line, edit.node)
  }, [editor, edit])
  useEscapeLayer(ESCAPE_PRIORITY.MENU, !!menu, () => setMenu(null))

  const stoppedHere =
    active &&
    debug.status === 'stopped' &&
    debug.frameGeneration !== null &&
    debug.at?.file === file &&
    !isProtectedDebugPath(file) &&
    debug.at.line > 0

  useEffect(() => {
    if (!editor) return
    if (!stoppedHere || !debug.at || !debug.frameGeneration) {
      editor.setExecLine?.(null)
      return
    }
    const line = debug.at.line
    editor.setExecLine?.(line)
    const collection = editor.createDecorationsCollection?.()
    if (!collection) return
    const previewLines: string[] = []
    const seen = new Set<string>()
    for (const scope of debug.scopes) {
      if (scope.expensive) continue
      const kind = classifyDebugScope(scope.name)
      for (const variable of scope.vars) {
        if (seen.has(variable.name)) continue
        seen.add(variable.name)
        const slice = toDebugVariableSlice(variable, kind, 120)
        previewLines.push(`- \`${slice.name}\` (${slice.scope_kind}): ${slice.value_preview}`)
        if (previewLines.length >= 6) break
      }
      if (previewLines.length >= 6) break
    }
    const header = `**${debug.frameGeneration.frame_name || `frame#${debug.frameGeneration.frame_id}`}** · gen #${debug.frameGeneration.generation}`
    const hoverText = previewLines.length > 0 ? `${header}\n\n${previewLines.join('\n')}` : header
    try {
      collection.set([
        {
          range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
          options: {
            isWholeLine: true,
            className: 'editor-exec-line',
            hoverMessage: { value: hoverText }
          }
        }
      ])
    } catch {
      // Bỏ qua nếu mock editor không hỗ trợ collection decoration đầy đủ.
    }
    return () => {
      try { collection.clear() } catch { /* noop */ }
    }
  }, [editor, stoppedHere, debug.at, debug.frameGeneration, debug.scopes])

  const point = edit ? debug.breakpoints[file]?.find((item) => item.line === edit.line) : undefined
  return <>
    {menu && <>
      <div className="menu-backdrop" onClick={() => setMenu(null)} onContextMenu={(event) => { event.preventDefault(); setMenu(null) }} />
      <div
        className="context-menu"
        role="menu"
        aria-label={tr('Điểm dừng dòng {line}', { line: menu.line })}
        style={{
          left: Math.max(8, Math.min(menu.x, (typeof window !== 'undefined' ? window.innerWidth : 1024) - 210)),
          top: Math.max(8, Math.min(menu.y, (typeof window !== 'undefined' ? window.innerHeight : 768) - 96))
        }}
      >
        <button type="button" role="menuitem" onClick={() => editAt(menu.line, 'condition')}>{tr('Sửa điểm dừng…')}</button>
        <button type="button" role="menuitem" onClick={() => { toggleBreakpoint(file, menu.line); setMenu(null) }}>
          {debug.breakpoints[file]?.some((item) => item.line === menu.line) ? tr('Bỏ điểm dừng') : tr('Đặt điểm dừng')}
        </button>
      </div>
    </>}
    {edit && createPortal(<BreakpointForm key={edit.line} point={point} focus={edit.focus} onSave={(changes) => { setBreakpoint(file, edit.line, changes); setEdit(null) }} onCancel={() => setEdit(null)} />, edit.node)}
  </>
}
