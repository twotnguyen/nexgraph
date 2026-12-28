// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { must } from '../../test-utils'
import { bindingFor, isCustomBinding, setBaseKeymap, setBinding, setPlatformOverrideForTest } from '../../shared/lib/commands'
import { KeymapEditor } from './KeymapEditor'

describe('KeymapEditor', () => {
  beforeEach(() => {
    localStorage.clear()
    setBaseKeymap('default')
    setPlatformOverrideForTest(false)
    setBinding('graph.export', null)
    setBinding('settings.open', null)
  })

  afterEach(() => {
    setBaseKeymap('default')
    setPlatformOverrideForTest(null)
    setBinding('graph.export', null)
    setBinding('settings.open', null)
  })

  it('nút Gỡ phím unbind thật sự (setBinding(id, "")) và hiện nút Đặt lại', () => {
    render(<KeymapEditor />)
    const row = must(document.querySelector<HTMLTableRowElement>('tr[data-command-id="settings.open"]'))
    expect(bindingFor('settings.open')).toBe('mod+,')

    fireEvent.click(within(row).getByRole('button', { name: 'Gỡ phím' }))
    expect(bindingFor('settings.open')).toBe('')
    expect(isCustomBinding('settings.open')).toBe(true)
    expect(within(row).queryByRole('button', { name: 'Gỡ phím' })).toBeNull()
    expect(within(row).getByRole('button', { name: 'Đặt lại' })).toBeInTheDocument()

    fireEvent.click(within(row).getByRole('button', { name: 'Đặt lại' }))
    expect(bindingFor('settings.open')).toBe('mod+,')
    expect(isCustomBinding('settings.open')).toBe(false)
  })

  it('validateBinding chặn lưu phím đơn cho lệnh global và chặn va chạm tiền tố chord', () => {
    const onRecordingChange = vi.fn()
    render(<KeymapEditor onRecordingChange={onRecordingChange} />)
    const row = must(document.querySelector<HTMLTableRowElement>('tr[data-command-id="graph.export"]'))
    fireEvent.click(within(row).getByRole('button', { name: 'Đổi' }))
    expect(onRecordingChange).toHaveBeenLastCalledWith(true)

    const recorder = screen.getByRole('textbox', { name: 'Nhấn tổ hợp phím mới' })
    // Phím đơn cho lệnh global -> chặn Enter & hiện cảnh báo alert
    fireEvent.keyDown(recorder, { key: 'g', code: 'KeyG' })
    expect(within(row).getByRole('alert')).toBeInTheDocument()
    fireEvent.keyDown(recorder, { key: 'Enter', code: 'Enter' })
    expect(bindingFor('graph.export')).toBe('mod+k e')
    expect(screen.getByRole('textbox', { name: 'Nhấn tổ hợp phím mới' })).toBeInTheDocument()

    // Va chạm chord-prefix: mod+k là tiền tố của hàng loạt hợp âm mod+k *
    fireEvent.keyDown(recorder, { key: 'Backspace', code: 'Backspace' })
    fireEvent.keyDown(recorder, { key: 'k', code: 'KeyK', ctrlKey: true })
    expect(within(row).getByRole('alert')).toHaveTextContent(/tiền tố hợp âm/)
    fireEvent.keyDown(recorder, { key: 'Enter', code: 'Enter' })
    expect(bindingFor('graph.export')).toBe('mod+k e')

    // Ghi đè hợp lệ (mod+, trùng settings.open): hiện cảnh báo status inline nhưng cho phép lưu
    fireEvent.keyDown(recorder, { key: 'Backspace', code: 'Backspace' })
    fireEvent.keyDown(recorder, { key: ',', code: 'Comma', ctrlKey: true })
    expect(within(row).queryByRole('alert')).toBeNull()
    expect(within(row).getByRole('status')).toHaveTextContent(/Sẽ gỡ phím của:/)
    fireEvent.keyDown(recorder, { key: 'Enter', code: 'Enter' })
    expect(bindingFor('graph.export')).toBe('mod+,')
    expect(bindingFor('settings.open')).toBe('')
    expect(onRecordingChange).toHaveBeenLastCalledWith(false)
  })

  it('initialQuery lọc thẳng tới đúng lệnh khi nhảy từ Cheatsheet Modal', () => {
    const view = render(<KeymapEditor initialQuery="graph.export" />)
    const search = screen.getByRole('searchbox', { name: 'Tìm lệnh hoặc phím' }) as HTMLInputElement
    expect(search.value).toBe('graph.export')
    const firstRow = document.querySelector<HTMLTableRowElement>('tbody tr')
    expect(firstRow?.dataset.commandId).toBe('graph.export')

    view.rerender(<KeymapEditor initialQuery="outline.toggle" />)
    expect(search.value).toBe('outline.toggle')
    expect(document.querySelector<HTMLTableRowElement>('tbody tr')?.dataset.commandId).toBe('outline.toggle')
  })
})
