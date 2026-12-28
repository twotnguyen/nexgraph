// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { runCommand } from '../../shared/lib/commands'
import type { EditorHandle } from '../editor/monaco'
import { setDebugProject, useDebugState } from './debugState'
import { EditorDebug } from './EditorDebug'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function makeEditor(over: Partial<EditorHandle> = {}): EditorHandle {
  return {
    getValue: () => 'const total = a + b',
    setValue: () => {},
    onChange: () => {},
    revealLines: () => {},
    setReadOnly: () => {},
    addInlineZone: (_line, node) => {
      document.body.appendChild(node)
      return () => node.remove()
    },
    dispose: () => {},
    ...over
  }
}

it('debug.edit_breakpoint (Shift+F9) mở BreakpointForm và focus vào ô Điều kiện (condition) thay vì Log point', async () => {
  setDebugProject('editor-debug-edit-bp')
  const editor = makeEditor()
  render(<EditorDebug file="src/app.ts" editor={editor} active cursor={12} />)

  act(() => { expect(runCommand('debug.edit_breakpoint')).toBe(true) })

  const conditionInput = await screen.findByPlaceholderText('Ví dụ: n == 2')
  const logInput = screen.getByPlaceholderText('Ví dụ: n={n}')
  await waitFor(() => expect(document.activeElement).toBe(conditionInput))
  expect(document.activeElement).not.toBe(logInput)
})

it('debug.add_watch lấy vùng chọn hoặc từ tại con trỏ thêm vào danh sách Theo dõi', () => {
  setDebugProject('editor-debug-watch')
  function WatchProbe() {
    const dbg = useDebugState()
    return <span data-testid="watches">{dbg.watches.map((w) => w.expression).join(',')}</span>
  }
  const editor = makeEditor({
    getSelection: () => ({ text: 'user.role', start: 1, end: 1 })
  })
  render(
    <>
      <EditorDebug file="src/app.ts" editor={editor} active cursor={3} />
      <WatchProbe />
    </>
  )

  act(() => { expect(runCommand('debug.add_watch')).toBe(true) })
  expect(screen.getByTestId('watches').textContent).toBe('user.role')
})
