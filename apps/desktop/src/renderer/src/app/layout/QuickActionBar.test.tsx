// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runCommand } from '../../shared/lib/commands'
import { setEditorPrefs } from '../../shared/lib/editorPrefs'
import { QuickActionBar } from './WorkbenchBar'

vi.mock('../../shared/lib/commands', () => ({ runCommand: vi.fn(() => true), useCommand: vi.fn() }))

beforeEach(() => {
  vi.mocked(runCommand).mockClear()
  setEditorPrefs({
    lineNumbers: true,
    wordWrap: 'off',
    minimap: false,
    renderWhitespace: 'selection',
    stickyScroll: false,
    breadcrumbs: true,
    inlayHints: false,
    semanticHighlighting: false,
    codeLens: false
  })
})

describe('QuickActionBar', () => {
  it('bốn nhóm nút icon; chọn toggle trong menu chạy đúng lệnh', async () => {
    render(<QuickActionBar />)
    expect(screen.getByRole('toolbar', { name: 'Thao tác nhanh' })).toBeInTheDocument()
    for (const label of ['Tìm kiếm nhanh', 'Vùng chọn', 'Điều khiển trình soạn thảo', 'Chẩn đoán']) {
      expect(screen.getByRole('button', { name: label })).toHaveAttribute('title', label)
    }
    await userEvent.click(screen.getByRole('button', { name: 'Điều khiển trình soạn thảo' }))
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Bật/tắt số dòng' }))
    expect(runCommand).toHaveBeenCalledWith('editor.toggle_line_numbers')
    expect(runCommand).toHaveBeenCalledTimes(1)
  })

  it('ràng buộc dấu tick của cả 9 mục Điều khiển trình soạn thảo theo trạng thái sống trong editorPrefs', async () => {
    render(<QuickActionBar />)
    const trigger = screen.getByRole('button', { name: 'Điều khiển trình soạn thảo' })
    await userEvent.click(trigger)

    const expectChecked = (name: string, checked: boolean) => {
      const item = screen.getByRole('menuitemcheckbox', { name })
      expect(item).toHaveAttribute('aria-checked', String(checked))
      const checkSlot = item.querySelector('.popover-check')
      expect(checkSlot?.querySelector('svg') !== null).toBe(checked)
    }

    // Trạng thái mặc định: chỉ 3 tuỳ chọn bật có dấu ✓; 6 tuỳ chọn tắt KHÔNG hiện dấu ✓.
    expectChecked('Bật/tắt số dòng', true)
    expectChecked('Bật/tắt xuống dòng mềm', false)
    expectChecked('Bật/tắt bản đồ thu nhỏ', false)
    expectChecked('Bật/tắt khoảng trắng', true)
    expectChecked('Bật/tắt cuộn dính', false)
    expectChecked('Bật/tắt thanh điều hướng', true)
    expectChecked('Bật/tắt gợi ý trong dòng', false)
    expectChecked('Bật/tắt tô sáng ngữ nghĩa', false)
    expectChecked('Bật/tắt Code Lens', false)

    // Đổi toàn bộ 9 tuỳ chọn trong editorPrefs: menu cập nhật ngay dấu ✓ và aria-checked.
    act(() => {
      setEditorPrefs({
        lineNumbers: false,
        wordWrap: 'on',
        minimap: true,
        renderWhitespace: 'none',
        stickyScroll: true,
        breadcrumbs: false,
        inlayHints: true,
        semanticHighlighting: true,
        codeLens: true
      })
    })

    expectChecked('Bật/tắt số dòng', false)
    expectChecked('Bật/tắt xuống dòng mềm', true)
    expectChecked('Bật/tắt bản đồ thu nhỏ', true)
    expectChecked('Bật/tắt khoảng trắng', false)
    expectChecked('Bật/tắt cuộn dính', true)
    expectChecked('Bật/tắt thanh điều hướng', false)
    expectChecked('Bật/tắt gợi ý trong dòng', true)
    expectChecked('Bật/tắt tô sáng ngữ nghĩa', true)
    expectChecked('Bật/tắt Code Lens', true)
  })

  it('đóng menu khi bấm ngoài hoặc Esc', async () => {
    render(<QuickActionBar />)
    const button = screen.getByRole('button', { name: 'Chẩn đoán' })
    await userEvent.click(button)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await userEvent.click(button)
    await userEvent.click(document.body)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
})
