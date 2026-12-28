// @vitest-environment jsdom
// PR #49 (N1): cầu nối menu hệ thống ↔ renderer. Auto Save là mục có trạng thái: bấm phải đổi
// prefs VÀ báo cho người dùng biết đang bật hay tắt (menu native không hiện dấu check).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  run: vi.fn(() => true),
  notify: vi.fn(),
  prefs: { autoSave: 'off' as 'off' | 'afterDelay' },
  bindings: { 'file.save': 'mod+s', 'tab.close': 'mod+w' } as Record<string, string>,
  keymapListeners: new Set<() => void>()
}))

vi.mock('../shared/lib/commands', () => ({
  runCommand: h.run,
  getResolvedBindings: () => h.bindings,
  onKeymapChange: (cb: () => void) => {
    h.keymapListeners.add(cb)
    return () => { h.keymapListeners.delete(cb) }
  }
}))
vi.mock('../shared/lib/editorPrefs', () => ({
  getEditorPrefs: () => h.prefs,
  setEditorPrefs: (patch: { autoSave?: 'off' | 'afterDelay' }) => { h.prefs = { ...h.prefs, ...patch } }
}))
vi.mock('../shared/ui/NotificationCenter', () => ({ notify: h.notify }))

import { installAppMenuBridge } from './appMenuBridge'

let handler: ((action: { id: string }) => void) | null = null
let shortcutHandler: ((shortcut: { key: string; code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }) => void) | null = null
let syncAccelerators: ReturnType<typeof vi.fn>
let toggleFullscreen: ReturnType<typeof vi.fn>
let zoomWindow: ReturnType<typeof vi.fn>

const install = (): (() => void) => {
  syncAccelerators = vi.fn(async () => {})
  toggleFullscreen = vi.fn(async () => true)
  zoomWindow = vi.fn(async () => 0)
  Object.assign(window, {
    nexgraph: {
      menu: {
        onAction: (cb: (action: { id: string }) => void) => { handler = cb; return () => { handler = null } },
        syncAccelerators
      },
      window: {
        toggleFullscreen,
        zoom: zoomWindow
      },
      graphPages: {
        onShortcut: (cb: typeof shortcutHandler) => { shortcutHandler = cb; return () => { shortcutHandler = null } }
      }
    }
  })
  return installAppMenuBridge()
}

beforeEach(() => {
  h.run.mockReset()
  h.run.mockReturnValue(true)
  h.notify.mockClear()
  h.prefs = { autoSave: 'off' }
  h.bindings = { 'file.save': 'mod+s', 'tab.close': 'mod+w' }
  h.keymapListeners.clear()
  handler = null
  shortcutHandler = null
})
afterEach(() => { Reflect.deleteProperty(window, 'nexgraph') })

describe('appMenuBridge', () => {
  it('mục lệnh thường chạy đúng id lệnh', () => {
    const off = install()
    handler?.({ id: 'file.save_all' })
    expect(h.run).toHaveBeenCalledWith('file.save_all')
    off()
    expect(handler).toBeNull()
    expect(shortcutHandler).toBeNull()
    expect(h.keymapListeners.size).toBe(0)
  })

  it('Auto Save giữ tương thích ngược app-menu:auto-save và hỗ trợ file.toggle_auto_save', () => {
    install()
    handler?.({ id: 'app-menu:auto-save' })
    expect(h.prefs.autoSave).toBe('afterDelay')
    expect(h.notify).toHaveBeenLastCalledWith('Đã bật tự lưu')
    expect(h.run).not.toHaveBeenCalled()
    handler?.({ id: 'app-menu:auto-save' })
    expect(h.prefs.autoSave).toBe('off')
    expect(h.notify).toHaveBeenLastCalledWith('Đã tắt tự lưu')

    // file.toggle_auto_save ưu tiên chạy command nếu đã đăng ký, fallback bật/tắt prefs nếu chưa có handler.
    handler?.({ id: 'file.toggle_auto_save' })
    expect(h.run).toHaveBeenCalledWith('file.toggle_auto_save')
    expect(h.prefs.autoSave).toBe('off')

    h.run.mockReturnValueOnce(false)
    handler?.({ id: 'file.toggle_auto_save' })
    expect(h.prefs.autoSave).toBe('afterDelay')
    expect(h.notify).toHaveBeenLastCalledWith('Đã bật tự lưu')
  })

  it('window.toggle_fullscreen và app.zoom_* gọi fallback window IPC khi chưa có command handler', () => {
    install()
    h.run.mockReturnValue(false)
    handler?.({ id: 'window.toggle_fullscreen' })
    handler?.({ id: 'app.zoom_in' })
    handler?.({ id: 'app.zoom_out' })
    handler?.({ id: 'app.zoom_reset' })
    expect(toggleFullscreen).toHaveBeenCalledTimes(1)
    expect(zoomWindow).toHaveBeenNthCalledWith(1, 'in')
    expect(zoomWindow).toHaveBeenNthCalledWith(2, 'out')
    expect(zoomWindow).toHaveBeenNthCalledWith(3, 'reset')
  })

  it('đồng bộ accelerators sang main lúc cài đặt và mỗi khi keymap thay đổi', () => {
    const off = install()
    expect(syncAccelerators).toHaveBeenCalledTimes(1)
    expect(syncAccelerators).toHaveBeenLastCalledWith({ 'file.save': 'mod+s', 'tab.close': 'mod+w' })

    h.bindings = { 'file.save': 'mod+shift+s' }
    for (const listener of h.keymapListeners) listener()
    expect(syncAccelerators).toHaveBeenCalledTimes(2)
    expect(syncAccelerators).toHaveBeenLastCalledWith({ 'file.save': 'mod+shift+s' })

    off()
    expect(h.keymapListeners.size).toBe(0)
  })

  it('chuyển tiếp sự kiện phím tắt từ webview (graphPages.onShortcut) thành keydown trên window', () => {
    const off = install()
    const received: KeyboardEvent[] = []
    const onKeyDown = (e: KeyboardEvent) => received.push(e)
    window.addEventListener('keydown', onKeyDown, true)
    try {
      shortcutHandler?.({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })
      expect(received).toHaveLength(1)
      expect(received[0]).toMatchObject({
        key: 'k',
        code: 'KeyK',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        bubbles: true,
        cancelable: true
      })
    } finally {
      window.removeEventListener('keydown', onKeyDown, true)
      off()
    }
  })
})
