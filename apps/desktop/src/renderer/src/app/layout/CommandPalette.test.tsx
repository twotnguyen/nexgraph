// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { must } from '../../test-utils'
import { bindingFor, formatKey, installKeymap, registerHandler, runCommand, setBinding } from '../../shared/lib/commands'
import { CommandPaletteHost } from './CommandPalette'

describe('CommandPalette recorder', () => {
  let uninstall: () => void
  let unregister: (() => void)[]
  let exported = vi.fn()
  let settings = vi.fn()
  let revert = vi.fn()

  beforeEach(() => {
    localStorage.clear()
    setBinding('graph.export', null)
    setBinding('settings.open', null)
    setBinding('file.revert', null)
    exported = vi.fn()
    settings = vi.fn()
    revert = vi.fn()
    unregister = [
      registerHandler('graph.export', exported),
      registerHandler('settings.open', settings),
      registerHandler('file.revert', revert)
    ]
    uninstall = installKeymap()
    render(<CommandPaletteHost />)
    act(() => { runCommand('command_palette.toggle') })
  })

  afterEach(() => {
    uninstall()
    for (const remove of unregister) remove()
    setBinding('graph.export', null)
    setBinding('settings.open', null)
    setBinding('file.revert', null)
    vi.useRealTimers()
  })

  it('reflects the selected command and records a two-stroke binding without running it', () => {
    const input = screen.getByRole('combobox', { name: 'Bảng lệnh' })
    fireEvent.mouseMove(must(screen.getAllByRole('option').find((row) => row.dataset.commandId === 'file.revert')))
    expect(screen.getByRole('button', { name: /Thêm phím tắt/ })).toBeEnabled()
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', ctrlKey: true })
    const recorder = screen.getByRole('textbox', { name: 'Nhấn tổ hợp phím mới' })
    expect(recorder).toHaveFocus()
    expect(settings).not.toHaveBeenCalled()
    fireEvent.keyDown(recorder, { key: 'k', code: 'KeyK', ctrlKey: true })
    fireEvent.keyDown(recorder, { key: 'e', code: 'KeyE', ctrlKey: true })
    fireEvent.keyDown(recorder, { key: 'Enter', code: 'Enter' })
    expect(bindingFor('file.revert')).toBe('mod+k mod+e')
    expect(JSON.parse(localStorage.getItem('nexgraph.keybindings') ?? 'null')['file.revert']).toBe('mod+k mod+e')
    expect(screen.getByRole('button', { name: /Đổi phím tắt.*(⌘↩|Ctrl\+Enter)/ })).toBeEnabled()
    expect(input).toHaveFocus()
    expect(revert).not.toHaveBeenCalled()
  })

  it('updates the footer for mouse selection and opens the recorder with Command+Enter', () => {
    act(() => setBinding('graph.export', 'mod+shift+e'))
    act(() => setBinding('settings.open', ''))
    const input = screen.getByRole('combobox', { name: 'Bảng lệnh' })
    const rows = screen.getAllByRole('option')
    fireEvent.mouseMove(must(rows.find((row) => row.dataset.commandId === 'graph.export')))
    expect(screen.getByRole('button', { name: /Đổi phím tắt/ })).toBeEnabled()
    fireEvent.mouseMove(must(rows.find((row) => row.dataset.commandId === 'settings.open')))
    expect(screen.getByRole('button', { name: /Thêm phím tắt/ })).toBeEnabled()
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', metaKey: true })
    expect(screen.getByRole('textbox', { name: 'Nhấn tổ hợp phím mới' })).toHaveFocus()
    expect(exported).not.toHaveBeenCalled()
    expect(settings).not.toHaveBeenCalled()
  })

  it('cancels the recorder with Escape', () => {
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Bảng lệnh' }), { key: 'ArrowDown' })
    fireEvent.click(screen.getByRole('button', { name: /Thêm phím tắt/ }))
    const recorder = screen.getByRole('textbox', { name: 'Nhấn tổ hợp phím mới' })
    fireEvent.keyDown(recorder, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Nhấn tổ hợp phím mới' })).toBeNull()
  })

  it('preserves the global shortcut for closing the palette', () => {
    const input = screen.getByRole('combobox', { name: 'Bảng lệnh' })
    fireEvent.keyDown(input, { key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true })
    expect(screen.queryByRole('combobox', { name: 'Bảng lệnh' })).toBeNull()
  })

  it('allows the footer to cancel recording and run the selected command', () => {
    const input = screen.getByRole('combobox', { name: 'Bảng lệnh' })
    const rows = screen.getAllByRole('option')
    fireEvent.mouseMove(must(rows.find((row) => row.dataset.commandId === 'graph.export')))
    fireEvent.click(screen.getByRole('button', { name: /Đổi phím tắt/ }))
    const recorder = screen.getByRole('textbox', { name: 'Nhấn tổ hợp phím mới' })
    fireEvent.keyDown(recorder, { key: 'j', code: 'KeyJ', ctrlKey: true })
    fireEvent.keyDown(recorder, { key: 'Escape', code: 'Escape' })
    expect(bindingFor('graph.export')).toBe('mod+k e')
    expect(screen.queryByRole('textbox', { name: 'Nhấn tổ hợp phím mới' })).toBeNull()
    expect(input).toHaveFocus()
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: /Chạy/ }))
    act(() => vi.runAllTimers())
    expect(exported).toHaveBeenCalledOnce()
    expect(settings).not.toHaveBeenCalled()
    expect(screen.queryByRole('combobox', { name: 'Bảng lệnh' })).toBeNull()
  })

  it('runs the selected command with plain Enter', () => {
    const input = screen.getByRole('combobox', { name: 'Bảng lệnh' })
    vi.useFakeTimers()
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
    act(() => vi.runAllTimers())
    expect(settings).toHaveBeenCalledOnce()
    expect(exported).not.toHaveBeenCalled()
  })

describe('CommandPalette chrome', () => {
  it('shows a keycap from the keymap on every command row without undefined text', () => {
    const rows = screen.getAllByRole('option')
    expect(rows.length).toBeGreaterThan(1)
    for (const row of rows) {
      expect(row.querySelector('kbd')).not.toBeNull()
      expect(row.textContent).not.toMatch(/undefined/)
    }
    const exportRow = must(rows.find((row) => row.dataset.commandId === 'graph.export'))
    expect(exportRow.querySelector('kbd')).toHaveTextContent(formatKey(bindingFor('graph.export')))
    const revertRow = must(rows.find((row) => row.dataset.commandId === 'file.revert'))
    expect(revertRow.querySelector('kbd')).toHaveTextContent('—')
    const settingsRow = must(rows.find((row) => row.dataset.commandId === 'settings.open'))
    expect(settingsRow.querySelector('kbd')).toHaveTextContent(formatKey(bindingFor('settings.open')))
  })

  it('offers add, change and run footer actions backed by real handlers', () => {
    vi.useFakeTimers()
    const input = screen.getByRole('combobox', { name: 'Bảng lệnh' })
    const revertRow = must(screen.getAllByRole('option').find((row) => row.dataset.commandId === 'file.revert'))
    fireEvent.mouseMove(revertRow)
    fireEvent.click(screen.getByRole('button', { name: /Thêm phím tắt/ }))
    const recorder = screen.getByRole('textbox', { name: 'Nhấn tổ hợp phím mới' })
    fireEvent.keyDown(recorder, { key: 'j', code: 'KeyJ', ctrlKey: true })
    fireEvent.keyDown(recorder, { key: 'Enter', code: 'Enter' })
    expect(bindingFor('file.revert')).toBe('mod+j')
    fireEvent.click(screen.getByRole('button', { name: /Đổi phím tắt/ }))
    expect(screen.getByRole('textbox', { name: 'Nhấn tổ hợp phím mới' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Nhấn tổ hợp phím mới' }), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: /Chạy/ }))
    act(() => vi.runAllTimers())
    expect(revert).toHaveBeenCalledOnce()
    expect(input).not.toBeInTheDocument()
  })

  it('does not register a fake editor.indentation_selector fallback when no EditorTab is mounted', () => {
    expect(screen.getAllByRole('option').some((row) => row.dataset.commandId === 'editor.indentation_selector')).toBe(false)
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Bảng lệnh' }), { key: 'Escape' })
    expect(screen.queryByRole('combobox', { name: 'Bảng lệnh' })).toBeNull()
    expect(runCommand('editor.indentation_selector')).toBe(false)
    expect(screen.queryByRole('combobox', { name: 'Bảng lệnh' })).toBeNull()
  })

  it('opens graph-prioritized Command Palette via command_palette.graph (Mod+K Mod+K) without dead single Mod+K fallback', () => {
    const reindex = vi.fn()
    const recluster = vi.fn()
    const ask = vi.fn()
    const verify = vi.fn()
    const extra = [
      registerHandler('graph.reindex', reindex),
      registerHandler('graph.recluster', recluster),
      registerHandler('graph.ask', ask),
      registerHandler('graph.verify', verify)
    ]
    try {
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Bảng lệnh' }), { key: 'Escape' })
      expect(screen.queryByRole('combobox', { name: 'Bảng lệnh' })).toBeNull()

      // Một lần Ctrl+K đơn không tự mở bảng lệnh (đã gỡ dead code bubble fallback).
      fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true })
      expect(screen.queryByRole('combobox', { name: 'Bảng lệnh' })).toBeNull()

      // Nhấn tiếp Ctrl+K lần 2 (hợp âm Ctrl+K Ctrl+K) -> mở bảng lệnh ưu tiên đồ thị.
      fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true })
      const rows = screen.getAllByRole('option')
      const ids = rows.map((row) => row.dataset.commandId)
      expect(ids).not.toContain('command_palette.toggle')
      expect(ids).not.toContain('command_palette.graph')
      expect(ids).toContain('graph.reindex')
      expect(ids).toContain('graph.recluster')
      expect(ids).toContain('graph.ask')
      expect(ids).toContain('graph.verify')
      expect(ids.indexOf('graph.reindex')).toBeLessThan(ids.indexOf('settings.open'))
    } finally {
      for (const remove of extra) remove()
    }
  })
})
})
