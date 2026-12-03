// Khung cửa sổ: macOS giữ thanh tiêu đề native; Windows/Linux dùng Window Controls Overlay.
import { describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, Menu } from 'electron'
import { TITLEBAR_HEIGHT, applyTitlebarColors, isTitlebarColor, parseTitlebarColors, popupAppMenu, titlebarWindowOptions } from '../src/main/app/titlebar'

const fakeWindow = () => ({ isDestroyed: () => false, setTitleBarOverlay: vi.fn(), setBackgroundColor: vi.fn() })

describe('titlebar', () => {
  it('macOS không đổi khung; Windows/Linux ẩn thanh tiêu đề và dùng overlay cao bằng thanh app', () => {
    expect(titlebarWindowOptions('darwin')).toEqual({})
    for (const platform of ['win32', 'linux'] as const) {
      const options = titlebarWindowOptions(platform)
      expect(options.titleBarStyle).toBe('hidden')
      expect(options.titleBarOverlay).toMatchObject({ height: TITLEBAR_HEIGHT })
    }
  })

  it('chỉ nhận mã màu hex/rgb', () => {
    for (const ok of ['#fff', '#181a21', '#181a21cc', 'rgb(1, 2, 3)', 'rgba(1,2,3,0.5)', 'rgb(1 2 3 / 50%)']) expect(isTitlebarColor(ok)).toBe(true)
    for (const bad of ['red', 'url(x)', 'rgb(1,2)', '#12', '', 1, null, `#${'f'.repeat(80)}`]) expect(isTitlebarColor(bad)).toBe(false)
    expect(parseTitlebarColors({ color: ' #000 ', symbolColor: '#fff' })).toEqual({ color: '#000', symbolColor: '#fff' })
    expect(parseTitlebarColors({ color: '#000' })).toBeNull()
  })

  it('đổi màu overlay trên Windows, bỏ qua trên macOS', () => {
    const win = fakeWindow()
    applyTitlebarColors(win as unknown as BrowserWindow, { color: '#000', symbolColor: '#fff' }, 'darwin')
    expect(win.setTitleBarOverlay).not.toHaveBeenCalled()
    applyTitlebarColors(win as unknown as BrowserWindow, { color: '#000', symbolColor: '#fff' }, 'win32')
    expect(win.setTitleBarOverlay).toHaveBeenCalledWith({ color: '#000', symbolColor: '#fff', height: TITLEBAR_HEIGHT })
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#000')
  })

  it('popup menu ở toạ độ hợp lệ, bỏ toạ độ lạ', () => {
    const win = fakeWindow() as unknown as BrowserWindow
    const menu = { popup: vi.fn() }
    popupAppMenu(win, menu as unknown as Menu, { x: 8.4, y: 34 })
    expect(menu.popup).toHaveBeenLastCalledWith({ window: win, x: 8, y: 34 })
    popupAppMenu(win, menu as unknown as Menu, { x: -1, y: 'a' })
    expect(menu.popup).toHaveBeenLastCalledWith({ window: win, x: undefined, y: undefined })
    popupAppMenu(win, null, { x: 1, y: 1 })
    expect(menu.popup).toHaveBeenCalledTimes(2)
  })
})
