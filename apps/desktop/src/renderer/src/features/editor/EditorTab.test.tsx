// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileContent, FileRevision, LspDiagnosticsEvent, NexGraphApi } from '@nexgraph/contracts/api'
import { startDiagnostics } from './diagnostics'
import type { EngineEvent } from '@nexgraph/contracts/graph-types'
import { installNexgraph } from '../../test-utils'

const revealLines = vi.hoisted(() => vi.fn())
const revealPosition = vi.hoisted(() => vi.fn())
const setBookmarks = vi.hoisted(() => vi.fn())
const setEOL = vi.hoisted(() => vi.fn())
const setLanguage = vi.hoisted(() => vi.fn())
const trigger = vi.hoisted(() => vi.fn())
const setIndentation = vi.hoisted(() => vi.fn())
const created = vi.hoisted(() => vi.fn())
const cursorPosition = vi.hoisted(() => ({ line: 1, column: 1 }))
const selectionChanged = vi.hoisted(() => ({ fire: () => {} }))
const collectionSet = vi.hoisted(() => vi.fn(() => ['dec-1']))
const collectionClear = vi.hoisted(() => vi.fn())
// jsdom không chạy Monaco: thay bằng một <textarea> có cùng giao diện EditorHandle.
vi.mock('./monaco', () => ({
  languageFor: (f: string) => (f.endsWith('.dart') ? 'dart' : 'plaintext'),
  createEditor: (el: HTMLElement, opts: { value: string; language: string; readOnly: boolean }) => {
    created(opts)
    const ta = document.createElement('textarea')
    ta.value = opts.value
    ta.readOnly = opts.readOnly
    ta.setAttribute('aria-label', 'editor')
    el.appendChild(ta)
    return {
      getValue: () => ta.value,
      getLineCount: () => ta.value.split('\n').length,
      getSelection: () => ta.selectionEnd > ta.selectionStart ? {
        text: ta.value.slice(ta.selectionStart, ta.selectionEnd),
        start: ta.value.slice(0, ta.selectionStart).split('\n').length,
        end: ta.value.slice(0, ta.selectionEnd).replace(/\n$/, '').split('\n').length
      } : null,
      setValue: (v: string) => { ta.value = v },
      onChange: (cb: () => void) => ta.addEventListener('input', cb),
      onSelection: (cb: () => void) => { selectionChanged.fire = cb },
      getPosition: () => cursorPosition,
      setBookmarks,
      revealPosition,
      revealLines,
      setEOL,
      setReadOnly: (v: boolean) => { ta.readOnly = v },
      getLanguage: () => opts.language,
      setLanguage,
      trigger,
      setIndentation,
      getIndentation: () => ({ insertSpaces: true, tabSize: 4 }),
      createDecorationsCollection: () => ({ set: collectionSet, clear: collectionClear }),
      dispose: () => ta.remove()
    }
  }
}))

import { EditorTab, type EditorContextGetter } from './EditorTab'
import { clearActiveTaintSlice } from './taintSliceDecoration'
import { editorFontSize, setEditorPrefs, zoomEditorFont } from '../../shared/lib/editorPrefs'
import { setLocale } from '../../shared/lib/locale'
import { listBookmarks, toggleBookmark } from './bookmarks'
import { getActiveEditor } from './activeEditor'
import { installKeymap, runCommand, setBinding, setPlatformOverrideForTest } from '../../shared/lib/commands'
import { getFileSaver } from './fileSaveRegistry'

const revision = (mtimeMs: number): FileRevision => ({ mtimeMs, version: `version-${mtimeMs}` })
const content = (over: Partial<FileContent> = {}): FileContent => ({
  text: 'void a() {}\n', eol: '\r\n', bom: true, ...revision(over.mtimeMs ?? 100), readOnly: false, ...over
})
const rejection = (code: string) => Object.assign(new Error(code), { code })

function setup(over: Partial<FileContent> = {}) {
  const read = vi.fn(async () => content(over))
  const write = vi.fn<NexGraphApi['fs']['write']>(async () => revision(200))
  const { api, emit } = installNexgraph({ fs: { read, write } })
  const onDirtyChange = vi.fn()
  const onClose = vi.fn()
  render(<EditorTab projectId="p1" file="lib/a.dart" line={7} lineEnd={9} onClose={onClose} onDirtyChange={onDirtyChange} />)
  return { read, write, onDirtyChange, onClose, api, emit }
}
const box = () => screen.findByLabelText('editor') as Promise<HTMLTextAreaElement>
const saveKey = () => userEvent.keyboard('{Control>}s{/Control}')
const typeAndSave = async (extra = '!') => {
  const ta = await box()
  await userEvent.type(ta, extra)
  await saveKey()
  return ta
}
const changedOnDisk = (emit: (e: EngineEvent) => void) =>
  act(async () => { emit({ type: 'changes_updated', project_id: 'p1' }) })

function pending<T>() {
  let finish!: (value: T) => void
  const result = new Promise<T>((resolve) => { finish = resolve })
  return { result, finish }
}

let uninstallKeymap: (() => void) | null = null
beforeEach(() => {
  setLocale('vi')
  setPlatformOverrideForTest(null)
  setBinding('editor.split_right', null)
  setBinding('file.save', null)
  localStorage.clear()
  clearActiveTaintSlice()
  collectionSet.mockClear()
  collectionClear.mockClear()
  trigger.mockClear()
  setIndentation.mockClear()
  zoomEditorFont('reset')
  setEditorPrefs({ breadcrumbs: true })
  document.body.innerHTML = '<div id="status-bar-right"></div>'
  cursorPosition.line = 1
  cursorPosition.column = 1
  selectionChanged.fire = () => {}
  uninstallKeymap = installKeymap()
})
afterEach(() => {
  uninstallKeymap?.()
  uninstallKeymap = null
  setPlatformOverrideForTest(null)
  setBinding('editor.split_right', null)
  setBinding('file.save', null)
  zoomEditorFont('reset')
})

describe('EditorTab', () => {
  it('reads a live selection or unsaved buffer with the current disk version for AI context', async () => {
    const write = vi.fn(async () => revision(200))
    installNexgraph({ fs: { read: vi.fn(async () => content({ text: 'first\nsecond\nthird' })), write } })
    const onContextReady = vi.fn()
    const view = render(<EditorTab projectId="p1" file="lib/a.dart" line={1} onClose={vi.fn()}
      onDirtyChange={vi.fn()} onContextReady={onContextReady} />)
    const ta = await box()
    const getter = onContextReady.mock.calls.findLast((call) => typeof call[1] === 'function')?.[1] as EditorContextGetter
    expect(getter()).toMatchObject({ text: 'first\nsecond\nthird', start: 1, end: 3, version: 'version-100', dirty: false })
    fireEvent.change(ta, { target: { value: 'first\nmodified second\nthird' } })
    fireEvent.input(ta)
    ta.setSelectionRange(6, 22)
    expect(getter()).toMatchObject({ text: 'modified second\n', start: 2, end: 2, dirty: true, version: 'version-100' })
    ta.setSelectionRange(0, 0)
    expect(getter()?.text).toBe('first\nmodified second\nthird')
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }))
    await waitFor(() => expect(getter()).toMatchObject({ dirty: false, version: 'version-200' }))
    view.unmount()
    expect(onContextReady).toHaveBeenLastCalledWith('lib/a.dart', null)
    expect(getter()).toBeNull()
  })

  it('cập nhật số ký tự đã chọn dù con trỏ không đổi', async () => {
    setup()
    const ta = await box()
    ta.setSelectionRange(0, 4)
    act(() => { selectionChanged.fire() })
    expect(screen.getByText('Đã chọn 4')).toBeInTheDocument()
    ta.setSelectionRange(0, 0)
    act(() => { selectionChanged.fire() })
    expect(screen.queryByText('Đã chọn 4')).not.toBeInTheDocument()
  })

  it('nạp tệp và cuộn tới dòng', async () => {
    const { read } = setup()
    const ta = await box()
    expect(read).toHaveBeenCalledWith('p1', 'lib/a.dart')
    expect(ta.value).toBe('void a() {}\n')
    expect(created).toHaveBeenCalledWith(expect.objectContaining({ language: 'dart', readOnly: false }))
    expect(revealLines).toHaveBeenCalledWith(7, 9)
  })

  it('mở lại cùng dòng (yêu cầu mới) cuộn về lần nữa', async () => {
    installNexgraph({ fs: { read: vi.fn(async () => content()) } })
    const props = { projectId: 'p1', file: 'lib/a.dart', line: 7, onClose: vi.fn(), onDirtyChange: vi.fn() }
    const view = render(<EditorTab {...props} revealRequest={1} />)
    await box()
    await waitFor(() => expect(revealLines).toHaveBeenCalledWith(7, undefined))
    const before = revealLines.mock.calls.length
    view.rerender(<EditorTab {...props} revealRequest={2} />)
    expect(revealLines).toHaveBeenCalledTimes(before + 1)
  })

  it('sửa rồi Ctrl+S gọi fs.write với eol, bom, expectedVersion từ lần đọc', async () => {
    const { write, onDirtyChange } = setup()
    await typeAndSave()
    await waitFor(() => expect(write).toHaveBeenCalledWith('p1', 'lib/a.dart', 'void a() {}\n!', { eol: '\r\n', bom: true, expectedVersion: 'version-100' }))
    expect(onDirtyChange).toHaveBeenCalledWith('lib/a.dart', true)
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith('lib/a.dart', false))
  })

  it('nút Lưu báo tiến độ rồi báo đã lưu theo phiên bản trả về', async () => {
    const { write } = setup()
    const saving = pending<FileRevision>()
    write.mockReturnValueOnce(saving.result)
    await userEvent.type(await box(), '!')
    const save = screen.getByRole('button', { name: 'Lưu' })
    expect(screen.getByText('Chưa lưu')).toBeInTheDocument()
    await userEvent.click(save)
    expect(screen.getByText('Đang lưu…')).toBeInTheDocument()
    await act(async () => saving.finish(revision(200)))
    expect(await screen.findByText('Đã lưu')).toBeInTheDocument()
    expect(save).toBeDisabled()
  })

  it('lưu lần hai dùng phiên bản mới của lần ghi trước', async () => {
    const { write, onDirtyChange } = setup()
    await typeAndSave('1')
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith('lib/a.dart', false))
    await userEvent.type(await box(), '2')
    await userEvent.keyboard('{Control>}s{/Control}')
    await waitFor(() => expect(write).toHaveBeenLastCalledWith('p1', 'lib/a.dart', 'void a() {}\n12', expect.objectContaining({ expectedVersion: 'version-200' })))
  })

  it('xếp Ctrl+S nối tiếp và giữ dấu chưa lưu cho nội dung gõ sau yêu cầu thứ hai', async () => {
    const { write, onDirtyChange } = setup()
    const first = pending<FileRevision>()
    const second = pending<FileRevision>()
    write.mockImplementationOnce(() => first.result).mockImplementationOnce(() => second.result)
    const ta = await typeAndSave('1')
    await userEvent.type(ta, '2')
    await saveKey()
    await userEvent.type(ta, '3')
    expect(write).toHaveBeenCalledTimes(1)

    await act(async () => first.finish(revision(200)))
    expect(write).toHaveBeenNthCalledWith(2, 'p1', 'lib/a.dart', 'void a() {}\n12', { eol: '\r\n', bom: true, expectedVersion: 'version-200' })
    await act(async () => second.finish(revision(300)))
    expect(onDirtyChange).toHaveBeenLastCalledWith('lib/a.dart', true)
    expect(ta.value).toBe('void a() {}\n123')

    write.mockResolvedValueOnce(revision(400))
    await saveKey()
    expect(write).toHaveBeenNthCalledWith(3, 'p1', 'lib/a.dart', 'void a() {}\n123', { eol: '\r\n', bom: true, expectedVersion: 'version-300' })
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith('lib/a.dart', false))
  })

  it('tệp readOnly hiện thông báo và không gọi fs.write khi Ctrl+S', async () => {
    const { write } = setup({ readOnly: true, reason: 'too_large' })
    await box()
    expect(await screen.findByText('Tệp quá lớn nên chỉ xem, không sửa được')).toBeInTheDocument()
    expect(created).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }))
    await userEvent.keyboard('{Control>}s{/Control}')
    expect(write).not.toHaveBeenCalled()
  })
  it('khoá của người dùng chặn Ctrl+S và nút Lưu dù buffer còn dirty', async () => {
    const read = vi.fn(async () => content())
    const write = vi.fn<NexGraphApi['fs']['write']>(async () => revision(200))
    installNexgraph({ fs: { read, write } })
    const props = { projectId: 'p1', file: 'lib/a.dart', line: 1, onClose: vi.fn(), onDirtyChange: vi.fn() }
    const view = render(<EditorTab {...props} />)
    const ta = await box()
    await userEvent.type(ta, '!')
    expect(screen.getByText('Chưa lưu')).toBeInTheDocument()
    view.rerender(<EditorTab {...props} locked />)
    expect(ta.readOnly).toBe(true)
    expect(screen.getByRole('button', { name: 'Lưu' })).toBeDisabled()
    await saveKey()
    expect(write).not.toHaveBeenCalled()
  })

  it('tệp đổi trên đĩa khi thẻ sạch thì tự nạp lại', async () => {
    const { read, emit } = setup()
    const ta = await box()
    read.mockResolvedValueOnce(content({ text: 'từ đĩa\n', mtimeMs: 300 }))
    await changedOnDisk(emit)
    await waitFor(() => expect(ta.value).toBe('từ đĩa\n'))
    expect(screen.queryByRole('button', { name: 'Nạp lại' })).toBeNull()
  })

  it('Ctrl+S trên thẻ sạch trong lúc đọc đĩa không ghi đè bản mới', async () => {
    const { read, write, emit } = setup()
    const ta = await box()
    const delayed = pending<FileContent>()
    read.mockImplementationOnce(() => delayed.result)
    await changedOnDisk(emit)
    await saveKey()
    await act(async () => delayed.finish(content({ text: 'bản của agent\n', version: 'agent-version' })))
    expect(ta.value).toBe('bản của agent\n')
    expect(write).not.toHaveBeenCalled()
  })

  it('sự kiện đến khi phiên bản không đổi thì không làm gì', async () => {
    const { read, emit } = setup()
    const ta = await box()
    await userEvent.type(ta, 'x')
    await changedOnDisk(emit)
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    expect(ta.value).toBe('void a() {}\nx')
    expect(screen.queryByRole('button', { name: 'Nạp lại' })).toBeNull()
  })

  it('tệp đổi trên đĩa khi đang sửa thì hiện thanh hai nút, nội dung đang sửa không đổi; Nạp lại lấy bản đĩa', async () => {
    const { read, emit, onDirtyChange } = setup()
    const ta = await box()
    await userEvent.type(ta, 'x')
    read.mockResolvedValue(content({ text: 'từ đĩa\n', version: 'agent-version' })) // cùng mtime nhưng khác nội dung
    await changedOnDisk(emit)
    expect(await screen.findByRole('button', { name: 'Giữ bản của tôi' })).toBeInTheDocument()
    expect(ta.value).toBe('void a() {}\nx')
    read.mockResolvedValue(content({ text: 'bản mới nhất\n', version: 'later-version' }))
    await userEvent.click(screen.getByRole('button', { name: 'Nạp lại' }))
    await waitFor(() => expect(ta.value).toBe('bản mới nhất\n'))
    expect(screen.queryByRole('button', { name: 'Nạp lại' })).toBeNull()
    expect(onDirtyChange).toHaveBeenLastCalledWith('lib/a.dart', false)
  })

  it('Giữ bản của tôi giữ nội dung và lần lưu sau dùng phiên bản của đĩa', async () => {
    const { read, emit, write } = setup()
    const ta = await box()
    await userEvent.type(ta, 'x')
    read.mockResolvedValue(content({ text: 'từ đĩa\n', mtimeMs: 300 }))
    await changedOnDisk(emit)
    await userEvent.click(await screen.findByRole('button', { name: 'Giữ bản của tôi' }))
    expect(screen.queryByRole('button', { name: 'Nạp lại' })).toBeNull()
    expect(ta.value).toBe('void a() {}\nx')
    await userEvent.keyboard('{Control>}s{/Control}')
    await waitFor(() => expect(write).toHaveBeenCalledWith('p1', 'lib/a.dart', 'void a() {}\nx', expect.objectContaining({ expectedVersion: 'version-300' })))
  })

  it('Giữ bản của tôi đổi baseline về bản đĩa: undo về nội dung mở ban đầu vẫn còn dấu ●', async () => {
    const { read, emit, onDirtyChange } = setup()
    const ta = await box()
    await userEvent.type(ta, 'x')
    read.mockResolvedValue(content({ text: 'từ đĩa\n', mtimeMs: 300 }))
    await changedOnDisk(emit)
    await userEvent.click(await screen.findByRole('button', { name: 'Giữ bản của tôi' }))
    expect(ta.value).toBe('void a() {}\nx') // không mất nội dung đang giữ
    await userEvent.type(ta, '{backspace}') // "undo" về đúng nội dung mở ban đầu
    expect(ta.value).toBe('void a() {}\n')
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith('lib/a.dart', true)) // đĩa vẫn là bản khác
  })

  it('nạp lại bản đĩa thì áp lại readOnly/reason theo FileContent (không chỉ lúc mở thẻ)', async () => {
    const { read, emit } = setup()
    const ta = await box()
    expect(ta.readOnly).toBe(false)
    read.mockResolvedValue(content({ text: '', mtimeMs: 300, readOnly: true, reason: 'too_large' }))
    await changedOnDisk(emit)
    await waitFor(() => expect(ta.readOnly).toBe(true))
    expect(await screen.findByText('Tệp quá lớn nên chỉ xem, không sửa được')).toBeInTheDocument()
    expect(ta.value).toBe('')
    read.mockResolvedValue(content({ text: 'nhỏ lại\n', mtimeMs: 400 }))
    await changedOnDisk(emit)
    await waitFor(() => expect(ta.readOnly).toBe(false))
    expect(screen.queryByText('Tệp quá lớn nên chỉ xem, không sửa được')).toBeNull()
    expect(ta.value).toBe('nhỏ lại\n')
  })

  it('agent ghi cùng mtime thì xung đột giữ cả bản đĩa và buffer, bỏ lượt lưu chờ', async () => {
    let disk = content()
    const gate = pending<void>()
    const write = vi.fn<NexGraphApi['fs']['write']>(async (_project, _file, text, opts) => {
      await gate.result
      if (opts.expectedVersion !== disk.version) throw rejection('conflict')
      disk = { ...disk, ...revision(200), text }
      return revision(200)
    })
    const read = vi.fn(async () => disk)
    installNexgraph({ fs: { read, write } })
    const onDirtyChange = vi.fn()
    render(<EditorTab projectId="p1" file="lib/a.dart" line={1} onClose={vi.fn()} onDirtyChange={onDirtyChange} />)
    const ta = await typeAndSave()
    await userEvent.type(ta, '?')
    await saveKey()
    disk = content({ text: 'bản của agent\n', version: 'agent-version' })
    await act(async () => gate.finish())
    expect(await screen.findByRole('button', { name: 'Nạp lại' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Giữ bản của tôi' })).toBeInTheDocument()
    expect(onDirtyChange).toHaveBeenLastCalledWith('lib/a.dart', true)
    expect(ta.value).toBe('void a() {}\n!?')
    expect(disk.text).toBe('bản của agent\n')
    await saveKey()
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('Nạp lại giữ nội dung gõ thêm sau khi bấm nút trong lúc đọc đĩa', async () => {
    const { read, emit } = setup()
    const ta = await box()
    await userEvent.type(ta, 'x')
    read.mockResolvedValue(content({ text: 'bản đã đổi\n', version: 'agent-version' }))
    await changedOnDisk(emit)
    const reload = await screen.findByRole('button', { name: 'Nạp lại' })
    const delayed = pending<FileContent>()
    read.mockImplementationOnce(() => delayed.result)
    await userEvent.click(reload)
    expect(reload).toBeDisabled()
    await userEvent.type(ta, 'y')
    await act(async () => delayed.finish(content({ text: 'bản mới nhất\n', version: 'later-version' })))
    expect(ta.value).toBe('void a() {}\nxy')
    expect(reload).toBeEnabled()
  })

  it('sự kiện đổi tệp đến giữa lúc đang lưu không bị coi là xung đột', async () => {
    const { read, write, emit } = setup()
    const ta = await box()
    await userEvent.type(ta, '!')
    const saving = pending<FileRevision>()
    write.mockImplementationOnce(() => saving.result)
    read.mockResolvedValue(content({ text: 'void a() {}\n!', mtimeMs: 200 })) // đĩa đã mang bản vừa ghi
    await userEvent.keyboard('{Control>}s{/Control}')
    await changedOnDisk(emit)
    await act(async () => saving.finish(revision(200)))
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2)) // một lần kiểm lại sau khi lưu xong
    expect(screen.queryByRole('button', { name: 'Nạp lại' })).toBeNull()
    expect(ta.value).toBe('void a() {}\n!')
  })

  it('tệp bị xoá trên đĩa thì báo và giữ nội dung', async () => {
    const { read, emit } = setup()
    const ta = await box()
    read.mockRejectedValue(rejection('file_not_found'))
    await changedOnDisk(emit)
    expect(await screen.findByRole('alert')).toHaveTextContent('Tệp đã bị xoá hoặc đổi tên trên đĩa')
    expect(ta.value).toBe('void a() {}\n')
  })

  it('thẻ ẩn không nhận Ctrl+S, thẻ hiện thì có', async () => {
    const write = vi.fn(async () => revision(200))
    installNexgraph({ fs: { read: vi.fn(async () => content()), write } })
    const base = { projectId: 'p1', line: 1, onClose: vi.fn(), onDirtyChange: vi.fn() }
    render(<><EditorTab {...base} file="lib/a.dart" active={false} /><EditorTab {...base} file="lib/b.dart" /></>)
    const [a, b] = (await screen.findAllByLabelText('editor')) as HTMLTextAreaElement[]
    await userEvent.type(a, 'A')
    await userEvent.type(b, 'B')
    await userEvent.keyboard('{Control>}s{/Control}')
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    expect(write).toHaveBeenCalledWith('p1', 'lib/b.dart', 'void a() {}\nB', expect.anything())
  })
  it('picker commands open only on the visible tab', async () => {
    installNexgraph({ fs: { read: vi.fn(async () => content()) } })
    const base = { projectId: 'p-pickers', line: 1, onClose: vi.fn(), onDirtyChange: vi.fn() }
    render(<><EditorTab {...base} file="lib/hidden.dart" active={false} /><EditorTab {...base} file="lib/shown.dart" /></>)
    await screen.findAllByLabelText('editor')
    await act(async () => {})
    expect(runCommand('editor.select_line_ending')).toBe(true)
    expect(await screen.findByRole('dialog', { name: 'Kiểu xuống dòng' })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Kiểu xuống dòng' }), { key: 'Escape' })
    expect(runCommand('editor.select_language')).toBe(true)
    expect(await screen.findByRole('dialog', { name: 'Ngôn ngữ' })).toBeTruthy()
  })

  it('lỗi đọc hiện thông báo theo code', async () => {
    installNexgraph({ fs: { read: vi.fn(async () => { throw rejection('file_not_found') }) } })
    render(<EditorTab projectId="p1" file="lib/a.dart" line={1} onClose={vi.fn()} onDirtyChange={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Tệp không còn tồn tại')
  })

  it('đóng thẻ gọi onClose', async () => {
    const { onClose } = setup()
    await box()
    await userEvent.click(screen.getByRole('button', { name: 'Đóng' }))
    expect(onClose).toHaveBeenCalled()
  })
  it('nút bookmark bật/tắt mốc của đúng dự án và tệp trên thẻ đang hiện', async () => {
    const projectId = 'p-bookmark-ui'
    installNexgraph({ fs: { read: vi.fn(async () => content()) } })
    const base = { projectId, line: 1, onClose: vi.fn(), onDirtyChange: vi.fn() }
    const hidden = render(<EditorTab {...base} file="lib/other.dart" active={false} />)
    const view = render(<EditorTab {...base} file="lib/a.dart" />)
    await within(view.container).findByLabelText('editor')
    await act(async () => {})
    expect(within(hidden.container).getByRole('button', { name: 'Đánh dấu dòng', hidden: true })).toBeInTheDocument()

    await userEvent.click(within(view.container).getByRole('button', { name: 'Đánh dấu dòng' }))
    await waitFor(() => expect(listBookmarks(projectId)).toEqual([{ file: 'lib/a.dart', line: 1 }]))
    expect(setBookmarks).toHaveBeenCalledWith([1])

    await userEvent.click(await within(view.container).findByRole('button', { name: 'Bỏ đánh dấu dòng' }))
    await waitFor(() => expect(listBookmarks(projectId)).toEqual([]))
  })

  it('lệnh next/previous bookmark nhảy dòng rồi wrap', async () => {
    const projectId = 'p-bookmark-nav'
    toggleBookmark(projectId, 'lib/a.dart', 3)
    toggleBookmark(projectId, 'lib/a.dart', 7)
    installNexgraph({ fs: { read: vi.fn(async () => content()) } })
    render(<EditorTab projectId={projectId} file="lib/a.dart" line={1} onClose={vi.fn()} onDirtyChange={vi.fn()} />)
    await box()
    await act(async () => {})

    cursorPosition.line = 1
    expect(runCommand('editor.next_bookmark')).toBe(true)
    expect(revealPosition).toHaveBeenLastCalledWith(3, 1)
    cursorPosition.line = 3
    runCommand('editor.next_bookmark')
    expect(revealPosition).toHaveBeenLastCalledWith(7, 1)
    cursorPosition.line = 7
    runCommand('editor.next_bookmark')
    expect(revealPosition).toHaveBeenLastCalledWith(3, 1)
    cursorPosition.line = 3
    runCommand('editor.previous_bookmark')
    expect(revealPosition).toHaveBeenLastCalledWith(7, 1)
  })
  it('Lưu thành ghi nội dung với EOL/BOM của bản gốc và mở path mới', async () => {
    const read = vi.fn(async (_pid: string, path: string) => {
      if (path === 'lib/a.dart') return content()
      throw rejection('file_not_found')
    })
    const write = vi.fn<NexGraphApi['fs']['write']>(async () => revision(200))
    installNexgraph({ fs: { read, write } })
    const onSavedAs = vi.fn()
    render(<EditorTab projectId="p1" file="lib/a.dart" line={1} onClose={vi.fn()} onDirtyChange={vi.fn()} onSavedAs={onSavedAs} />)
    await userEvent.type(await box(), '!')
    await act(async () => { await getFileSaver('p1', 'lib/a.dart')?.saveAs() })
    await userEvent.type(await screen.findByRole('combobox', { name: 'Lưu thành…' }), 'lib/b.dart')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(write).toHaveBeenCalledWith('p1', 'lib/b.dart', 'void a() {}\n!', { eol: '\r\n', bom: true, expectedVersion: null }))
    expect(onSavedAs).toHaveBeenCalledWith('lib/a.dart', 'lib/b.dart')
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('Lưu thành đọc phiên bản tệp có sẵn và bỏ qua ghi khi không xác nhận ghi đè', async () => {
    const read = vi.fn(async (_pid: string, path: string) => path === 'lib/a.dart' ? content() : content({ text: 'có sẵn\n', version: 'disk-version' }))
    const write = vi.fn<NexGraphApi['fs']['write']>(async () => revision(200))
    installNexgraph({ fs: { read, write } })
    const onSavedAs = vi.fn()
    render(<EditorTab projectId="p1" file="lib/a.dart" line={1} onClose={vi.fn()} onDirtyChange={vi.fn()} onSavedAs={onSavedAs} />)
    await box()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await act(async () => { await getFileSaver('p1', 'lib/a.dart')?.saveAs() })
    await userEvent.type(await screen.findByRole('combobox', { name: 'Lưu thành…' }), 'lib/exists.dart')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(confirm).toHaveBeenCalledWith('Tệp lib/exists.dart đã tồn tại. Ghi đè?'))
    expect(write).not.toHaveBeenCalled()
    expect(onSavedAs).not.toHaveBeenCalled()
    confirm.mockReturnValue(true)
    await act(async () => { await getFileSaver('p1', 'lib/a.dart')?.saveAs() })
    await userEvent.type(await screen.findByRole('combobox', { name: 'Lưu thành…' }), 'lib/exists.dart')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(write).toHaveBeenCalledWith('p1', 'lib/exists.dart', 'void a() {}\n', expect.objectContaining({ expectedVersion: 'disk-version' })))
    expect(onSavedAs).toHaveBeenCalledWith('lib/a.dart', 'lib/exists.dart')
    confirm.mockRestore()
  })
  it('Lưu thành vẫn hiện dialog khi thẻ bị ẩn bởi preview', async () => {
    const read = vi.fn(async (_pid: string, path: string) => {
      if (path === 'docs/a.md') return content({ text: '# A\n' })
      throw rejection('file_not_found')
    })
    const write = vi.fn<NexGraphApi['fs']['write']>(async () => revision(200))
    installNexgraph({ fs: { read, write } })
    const onSavedAs = vi.fn()
    render(<EditorTab projectId="p1" file="docs/a.md" line={1} active={false} onClose={vi.fn()} onDirtyChange={vi.fn()} onSavedAs={onSavedAs} />)
    await box()
    await act(async () => { await getFileSaver('p1', 'docs/a.md')?.saveAs() })
    const dialog = await screen.findByRole('dialog', { name: 'Lưu thành…' })
    expect(dialog.parentElement?.parentElement).toBe(document.body)
    await userEvent.type(within(dialog).getByRole('combobox', { name: 'Lưu thành…' }), 'docs/b.md')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(write).toHaveBeenCalledWith('p1', 'docs/b.md', '# A\n', { eol: '\r\n', bom: true, expectedVersion: null }))
    expect(onSavedAs).toHaveBeenCalledWith('docs/a.md', 'docs/b.md')
  })

  it('S3: Lưu thành giữ thẻ nguồn khi người dùng gõ thêm trong lúc chờ ghi', async () => {
    const read = vi.fn(async (_pid: string, path: string) => {
      if (path === 'lib/a.dart') return content()
      throw rejection('file_not_found')
    })
    const writeCall = pending<FileRevision>()
    const write = vi.fn<NexGraphApi['fs']['write']>(() => writeCall.result)
    installNexgraph({ fs: { read, write } })
    const onSavedAs = vi.fn()
    render(<EditorTab projectId="p1" file="lib/a.dart" line={1} onClose={vi.fn()} onDirtyChange={vi.fn()} onSavedAs={onSavedAs} />)
    const ta = await box()
    await userEvent.type(ta, '!')
    await act(async () => { await getFileSaver('p1', 'lib/a.dart')?.saveAs() })
    await userEvent.type(await screen.findByRole('combobox', { name: 'Lưu thành…' }), 'lib/b.dart')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(write).toHaveBeenCalledWith('p1', 'lib/b.dart', 'void a() {}\n!', { eol: '\r\n', bom: true, expectedVersion: null }))
    // Gõ thêm khi promise ghi còn chờ: bản đã gửi vẫn là nội dung tệp đích, phần mới ở lại thẻ nguồn.
    await userEvent.type(ta, '?')
    await act(async () => { writeCall.finish(revision(200)) })
    expect(await screen.findByText(/Các thay đổi mới vẫn còn trong thẻ này/)).toBeTruthy()
    expect(onSavedAs).not.toHaveBeenCalled()
    expect(ta.value).toBe('void a() {}\n!?')
    expect(screen.getByText('Chưa lưu')).toBeTruthy()
  })

  it('S3: Lưu thành xung đột version báo lỗi và giữ thẻ nguồn', async () => {
    const read = vi.fn(async (_pid: string, path: string) => {
      if (path === 'lib/a.dart') return content()
      throw rejection('file_not_found')
    })
    const write = vi.fn<NexGraphApi['fs']['write']>(async () => { throw rejection('conflict') })
    installNexgraph({ fs: { read, write } })
    const onSavedAs = vi.fn()
    render(<EditorTab projectId="p1" file="lib/a.dart" line={1} onClose={vi.fn()} onDirtyChange={vi.fn()} onSavedAs={onSavedAs} />)
    const ta = await box()
    await userEvent.type(ta, '!')
    await act(async () => { await getFileSaver('p1', 'lib/a.dart')?.saveAs() })
    await userEvent.type(await screen.findByRole('combobox', { name: 'Lưu thành…' }), 'lib/b.dart')
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('Tệp đã thay đổi trong khi đổi tên. Hãy thử lại.')
    expect(onSavedAs).not.toHaveBeenCalled()
    expect(ta.value).toBe('void a() {}\n!')
  })
})

describe('EditorTab view controls', () => {
  const open = (over: Parameters<typeof installNexgraph>[0] = {}, column = 1) => {
    const write = vi.fn<NexGraphApi['fs']['write']>(async () => revision(200))
    installNexgraph({ fs: { read: vi.fn(async () => content()), write }, ...over })
    if (over.lsp) (window.nexgraph as unknown as { lsp: unknown }).lsp = over.lsp
    render(<EditorTab projectId="p1" file="src/math.ts" line={1} column={column} active onClose={vi.fn()} onDirtyChange={vi.fn()} />)
    return { write }
  }
  const ready = async () => {
    await box()
    await waitFor(() => expect(document.querySelector('#status-bar-right')?.childElementCount).toBeGreaterThan(0))
  }

  it('shows the symbol at the cursor in the breadcrumb and hides it when toggled', async () => {
    const symbol = { name: 'twice', kind: 6, range: { start: { line: 0, character: 0 }, end: { line: 4, character: 0 } },
      selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } } }
    cursorPosition.line = 1
    cursorPosition.column = 12
    const documentSymbols = vi.fn(async () => [symbol])
    open({ lsp: { documentSymbols, open: vi.fn(async () => {}), close: vi.fn(async () => {}) } }, 12)
    expect((window.nexgraph as unknown as { lsp: { documentSymbols: unknown } }).lsp.documentSymbols).toBe(documentSymbols)
    await waitFor(() => expect(getActiveEditor()?.file).toBe('src/math.ts'))
    await waitFor(() => expect(documentSymbols).toHaveBeenCalled())
    expect(await screen.findByText('twice()')).toBeTruthy()
    expect(screen.getByLabelText('Đường dẫn tệp src/math.ts').textContent).toContain('math.ts')
    await act(async () => { setEditorPrefs({ breadcrumbs: false }) })
    expect(screen.queryByLabelText('Đường dẫn tệp src/math.ts')).toBeNull()
    expect(screen.queryByText('twice()')).toBeNull()
  })

  it('changes the buffer EOL from the status bar picker and saves it', async () => {
    const { write } = open()
    await ready()
    await userEvent.click(screen.getByTitle('Kiểu xuống dòng'))
    expect(screen.getByRole('dialog', { name: 'Kiểu xuống dòng' })).toBeTruthy()
    await userEvent.click(screen.getByText('LF'))
    expect(setEOL).toHaveBeenCalledWith('\n')
    expect(screen.getByTitle('Kiểu xuống dòng').textContent).toBe('LF')
    expect(screen.getByText('Chưa lưu')).toBeTruthy()
    await userEvent.keyboard('{Control>}s{/Control}')
    await waitFor(() => expect(write).toHaveBeenCalledWith('p1', 'src/math.ts', 'void a() {}\n', { eol: '\n', bom: true, expectedVersion: 'version-100' }))
    expect(await screen.findByText('Đã lưu')).toBeTruthy()
  })

  it('changes the model language from the status bar picker', async () => {
    open()
    await ready()
    await userEvent.click(screen.getByTitle('Ngôn ngữ'))
    const dialog = screen.getByRole('dialog', { name: 'Ngôn ngữ' })
    await userEvent.click(within(dialog).getByText('TypeScript'))
    expect(setLanguage).toHaveBeenCalledWith('typescript')
    expect(screen.getByTitle('Ngôn ngữ').textContent).toBe('TypeScript')
  })
  it('translates language options after switching locale', async () => {
    setLocale('en')
    open()
    await ready()
    act(() => { expect(runCommand('editor.select_language')).toBe(true) })
    const dialog = screen.getByRole('dialog', { name: 'Language' })
    expect(within(dialog).getByText('Plain text')).toBeTruthy()
  })

  it('keeps the backslash in the translated split shortcut title', () => {
    setLocale('en')
    installNexgraph({ fs: { read: vi.fn(async () => content()), write: vi.fn() } })
    render(<EditorTab projectId="p1" file="src/math.ts" line={1} onClose={vi.fn()} onDirtyChange={vi.fn()} onSplit={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Split right' }).title).toMatch(/^Split right \((⌘|Ctrl\+)\\\)$/)
  })

  it('explains why the encoding cannot be changed', async () => {
    open()
    await ready()
    await userEvent.click(screen.getByTitle('Bảng mã'))
    expect((await screen.findByRole('status')).textContent).toContain('engine chỉ lưu UTF-8')
  })

  it('đóng được thông báo bảng mã bằng × và tự xoá sau 5 giây', async () => {
    open()
    await ready()
    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByTitle('Bảng mã'))
      const banner = screen.getByRole('status')
      expect(banner.textContent).toContain('engine chỉ lưu UTF-8')
      fireEvent.click(within(banner).getByRole('button', { name: 'Đóng thông báo' }))
      expect(screen.queryByRole('status')).toBeNull()
      fireEvent.click(screen.getByTitle('Bảng mã'))
      act(() => { vi.advanceTimersByTime(4999) })
      expect(screen.getByRole('status')).toBeTruthy()
      act(() => { vi.advanceTimersByTime(1) })
      expect(screen.queryByRole('status')).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('đặt lại hẹn giờ thông báo bảng mã khi bấm lại cùng nội dung', async () => {
    open()
    await ready()
    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByTitle('Bảng mã'))
      act(() => { vi.advanceTimersByTime(4000) })
      fireEvent.click(screen.getByTitle('Bảng mã'))
      act(() => { vi.advanceTimersByTime(4000) })
      expect(screen.getByRole('status')).toBeTruthy()
      act(() => { vi.advanceTimersByTime(1000) })
      expect(screen.queryByRole('status')).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('giữ thông điệp chẩn đoán đầy đủ trong title khi cắt ngắn ở thanh trạng thái', async () => {
    let emit: ((event: LspDiagnosticsEvent) => void) | undefined
    open({ lsp: {
      onDiagnostics: (cb: (event: LspDiagnosticsEvent) => void) => { emit = cb; return () => {} },
      open: vi.fn(async () => {}), close: vi.fn(async () => {})
    } })
    await ready()
    const stop = startDiagnostics()
    try {
      const message = 'Argument of type string is not assignable to parameter of type number and the message is long'
      await act(async () => { emit?.({ projectId: 'p1', file: 'src/math.ts', diagnostics: [
        { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message }
      ] }) })
      const detail = document.querySelector('[data-status-id="diagnosticsDetail"]')
      expect(detail?.getAttribute('title')).toBe(message)
      expect(detail?.textContent).toBe(message)
    } finally { stop() }
  })

  it('không gắn mục lên thanh trạng thái khi suppressStatusBar bật (tránh nhân bản trong MultiBufferView)', async () => {
    installNexgraph({ fs: { read: vi.fn(async () => content()) } })
    render(
      <>
        <EditorTab projectId="p1" file="src/a.ts" line={1} active onClose={vi.fn()} onDirtyChange={vi.fn()} />
        <EditorTab projectId="p1" file="src/b.ts" line={1} active suppressStatusBar onClose={vi.fn()} onDirtyChange={vi.fn()} />
      </>
    )
    await waitFor(() => expect(screen.getAllByLabelText('editor')).toHaveLength(2))
    await waitFor(() => expect(document.querySelectorAll('#status-bar-right [data-status-id="diagnostics"]')).toHaveLength(1))
    expect(document.querySelectorAll('#status-bar-right [data-status-id="cursor"]')).toHaveLength(1)
  })
})

describe('EditorTab hoàn tác tệp (PR #49)', () => {
  it('revert đọc lại nội dung trên đĩa, bỏ thay đổi chưa lưu và xoá cờ dirty', async () => {
    const { read, onDirtyChange, write } = setup()
    const ta = await box()
    await userEvent.type(ta, '!')
    expect(ta.value).toBe('void a() {}\n!')
    expect(onDirtyChange).toHaveBeenLastCalledWith('lib/a.dart', true)
    read.mockResolvedValueOnce(content({ text: '// bản mới trên đĩa\n', version: 'disk-v2', mtimeMs: 300 }))
    const ok = await act(async () => getFileSaver('p1', 'lib/a.dart')?.revert?.())
    expect(ok).toBe(true)
    expect(read).toHaveBeenCalledTimes(2)
    expect(ta.value).toBe('// bản mới trên đĩa\n')
    expect(onDirtyChange).toHaveBeenLastCalledWith('lib/a.dart', false)
    // Không ghi gì lên đĩa khi hoàn tác.
    expect(write).not.toHaveBeenCalled()
  })

  it('revert trả false và báo lỗi khi không đọc được tệp, giữ nguyên nội dung đang sửa', async () => {
    const { read, onDirtyChange } = setup()
    const ta = await box()
    await userEvent.type(ta, '?')
    const before = ta.value
    read.mockRejectedValueOnce(rejection('file_not_found'))
    const ok = await act(async () => getFileSaver('p1', 'lib/a.dart')?.revert?.())
    expect(ok).toBe(false)
    expect(ta.value).toBe(before)
    expect(await screen.findByRole('alert')).toHaveTextContent('Không thể khôi phục tệp từ đĩa.')
    expect(onDirtyChange).toHaveBeenLastCalledWith('lib/a.dart', true)
  })
})

describe('EditorTab taint slice decoration (G028)', () => {
  it('áp decoration lên Monaco chính khi nhận nexgraph:taint-slice đúng file và dọn khi tắt/đổi tệp', async () => {
    installNexgraph({
      fs: {
        read: vi.fn(async () => content({ text: 'line1\nline2\nline3\nline4\n' }))
      }
    })
    const { rerender } = render(
      <EditorTab projectId="p1" file="src/handler.ts" line={1} onClose={vi.fn()} onDirtyChange={vi.fn()} />
    )
    await box()
    await screen.findByText('CRLF')
    collectionClear.mockClear()
    collectionSet.mockClear()

    act(() => {
      window.dispatchEvent(
        new CustomEvent('nexgraph:taint-slice', {
          detail: {
            projectId: 'p1',
            enabled: true,
            slice: {
              anchor: { file: 'src/handler.ts', line: 3, col: null, binding_name: 'userInput', scope_id: null },
              direction: 'backward',
              included_lines: [1, 3],
              excluded_lines: [2, 4],
              definitions: [],
              usages: [],
              control_conditions: [{ line: 2, condition: 'if (isAdmin)' }],
              partial_cfg: false,
              missing_reason: null
            }
          }
        })
      )
    })

    await waitFor(() => expect(collectionSet).toHaveBeenCalledTimes(1))
    const applied = (collectionSet.mock.calls[0] as unknown[])[0] as Array<{ options: { className?: string } }>
    const classNames = applied.map((item) => item.options.className)
    expect(classNames).toContain('taint-slice-included')
    expect(classNames).toContain('taint-slice-anchor')
    expect(classNames).toContain('taint-slice-condition')
    expect(classNames).toContain('taint-slice-dimmed')

    // Tắt slice -> dọn sạch decoration.
    act(() => {
      window.dispatchEvent(
        new CustomEvent('nexgraph:taint-slice', {
          detail: { projectId: 'p1', enabled: false, slice: null }
        })
      )
    })
    await waitFor(() => expect(collectionClear).toHaveBeenCalled())

    // Bật lại rồi đổi sang tệp khác -> dọn decoration cũ và không áp nhầm sang tệp mới.
    collectionClear.mockClear()
    collectionSet.mockClear()
    act(() => {
      window.dispatchEvent(
        new CustomEvent('nexgraph:taint-slice', {
          detail: {
            projectId: 'p1',
            enabled: true,
            slice: {
              anchor: { file: 'src/handler.ts', line: 3, col: null, binding_name: 'userInput', scope_id: null },
              direction: 'backward',
              included_lines: [1, 3],
              excluded_lines: [2],
              definitions: [],
              usages: [],
              control_conditions: [],
              partial_cfg: false,
              missing_reason: null
            }
          }
        })
      )
    })
    await waitFor(() => expect(collectionSet).toHaveBeenCalledTimes(1))
    collectionSet.mockClear()

    rerender(<EditorTab projectId="p1" file="src/other.ts" line={1} onClose={vi.fn()} onDirtyChange={vi.fn()} />)
    await box()
    await waitFor(() => expect(collectionClear).toHaveBeenCalled())
    expect(collectionSet).not.toHaveBeenCalled()
  })

  it('áp ngay taint slice đã chạy sẵn từ Luồng khi mở tệp tương ứng sau đó', async () => {
    window.dispatchEvent(
      new CustomEvent('nexgraph:taint-slice', {
        detail: {
          projectId: 'p1',
          enabled: true,
          slice: {
            anchor: { file: 'src/handler.ts', line: 2, col: null, binding_name: 'q', scope_id: null },
            direction: 'forward',
            included_lines: [2, 3],
            excluded_lines: [1],
            definitions: [],
            usages: [],
            control_conditions: [],
            partial_cfg: false,
            missing_reason: null
          }
        }
      })
    )
    installNexgraph({
      fs: {
        read: vi.fn(async () => content({ text: 'a\nb\nc\n' }))
      }
    })
    const { unmount } = render(
      <EditorTab projectId="p1" file="src/handler.ts" line={2} onClose={vi.fn()} onDirtyChange={vi.fn()} />
    )
    await box()
    await waitFor(() => expect(collectionSet).toHaveBeenCalledTimes(1))
    collectionClear.mockClear()
    unmount()
    expect(collectionClear).toHaveBeenCalled()
  })
})

describe('EditorTab Wave 2B keymap & commands', () => {
  it('trên macOS chỉ ⌘S gọi file.save, không nuốt Ctrl+S', async () => {
    setPlatformOverrideForTest(true)
    const { write } = setup()
    const ta = await box()
    await userEvent.type(ta, '!')
    fireEvent.keyDown(ta, { key: 's', code: 'KeyS', ctrlKey: true })
    expect(write).not.toHaveBeenCalled()
    fireEvent.keyDown(ta, { key: 's', code: 'KeyS', metaKey: true })
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
  })

  it('chuyển tiếp 6 hợp âm lõi Monaco và nối lệnh definition/peek/fold/unfold/font zoom', async () => {
    setup()
    const ta = await box()
    await waitFor(() => expect(document.querySelector('[data-status-id="indentation"]')).toBeTruthy())
    const editorWrap = document.createElement('div')
    editorWrap.className = 'monaco-editor'
    ta.parentElement?.appendChild(editorWrap)
    editorWrap.appendChild(ta)
    ta.focus()

    const chords: Array<[string, string, string]> = [
      ['0', 'Digit0', 'editor.foldAll'],
      ['j', 'KeyJ', 'editor.unfoldAll'],
      ['c', 'KeyC', 'editor.action.addCommentLine'],
      ['u', 'KeyU', 'editor.action.removeCommentLine'],
      ['f', 'KeyF', 'editor.action.formatSelection'],
      ['i', 'KeyI', 'editor.action.showHover']
    ]
    for (const [key, code, actionId] of chords) {
      fireEvent.keyDown(ta, { key: 'k', code: 'KeyK', ctrlKey: true })
      fireEvent.keyDown(ta, { key, code, ctrlKey: true })
      expect(trigger).toHaveBeenLastCalledWith('keyboard', actionId, null)
    }

    act(() => {
      expect(runCommand('editor.definition')).toBe(true)
      expect(runCommand('editor.peek_definition')).toBe(true)
      expect(runCommand('editor.fold')).toBe(true)
      expect(runCommand('editor.unfold')).toBe(true)
    })
    expect(trigger).toHaveBeenCalledWith('keyboard', 'editor.action.revealDefinition', null)
    expect(trigger).toHaveBeenCalledWith('keyboard', 'editor.action.peekDefinition', null)
    expect(trigger).toHaveBeenCalledWith('keyboard', 'editor.fold', null)
    expect(trigger).toHaveBeenCalledWith('keyboard', 'editor.unfold', null)

    const initialSize = editorFontSize()
    act(() => { expect(runCommand('editor.font.zoom_in')).toBe(true) })
    expect(editorFontSize()).toBe(initialSize + 1)
    act(() => { expect(runCommand('editor.font.zoom_out')).toBe(true) })
    expect(editorFontSize()).toBe(initialSize)
    act(() => { expect(runCommand('editor.font.zoom_in')).toBe(true) })
    act(() => { expect(runCommand('editor.font.zoom_reset')).toBe(true) })
    expect(editorFontSize()).toBe(initialSize)
  })

  it('editor.indentation_selector mở picker thụt lề thật và áp dụng vào model options', async () => {
    setup()
    await box()
    await waitFor(() => expect(document.querySelector('[data-status-id="indentation"]')).toBeTruthy())
    act(() => { expect(runCommand('editor.indentation_selector')).toBe(true) })
    const dialog = await screen.findByRole('dialog', { name: 'Chọn kiểu thụt lề (indent)' })
    await userEvent.click(within(dialog).getByText('Tabs: 2'))
    expect(setIndentation).toHaveBeenCalledWith({ insertSpaces: false, tabSize: 2 })
    expect(document.querySelector('[data-status-id="indentation"]')?.textContent).toBe('Tabs: 2')
  })

  it('shortcutHint ẩn cặp ngoặc khi phím bị gỡ khỏi keymap', async () => {
    setBinding('editor.split_right', '')
    setBinding('file.save', '')
    installNexgraph({ fs: { read: vi.fn(async () => content()), write: vi.fn() } })
    render(<EditorTab projectId="p1" file="src/math.ts" line={1} onClose={vi.fn()} onDirtyChange={vi.fn()} onSplit={vi.fn()} />)
    await box()
    expect(screen.getByRole('button', { name: 'Chia đôi sang phải' }).title).toBe('Chia đôi sang phải')
    expect(screen.getByRole('button', { name: 'Lưu' }).title).toBe('Lưu')
  })
})
