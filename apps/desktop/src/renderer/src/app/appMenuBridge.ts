import * as commandsModule from '../shared/lib/commands'
import { getEditorPrefs, setEditorPrefs } from '../shared/lib/editorPrefs'
import { notify } from '../shared/ui/NotificationCenter'
import { tr } from '../i18n/strings'

type KeymapSyncExports = {
  getResolvedBindings?: () => Record<string, string>
  onKeymapChange?: (cb: () => void) => () => void
}

function toggleAutoSaveFallback(): void {
  // Menu native không hiện dấu check, nên báo rõ trạng thái vừa bật/tắt.
  const on = getEditorPrefs().autoSave === 'off'
  setEditorPrefs({ autoSave: on ? 'afterDelay' : 'off' })
  notify(on ? tr('Đã bật tự lưu') : tr('Đã tắt tự lưu'))
}

/**
 * Menu File/Edit/View là menu hệ thống do main dựng, nhưng chỉ renderer biết màn hình
 * đang mở và lệnh nào đang có handler. Vì vậy main chỉ gửi id lệnh, renderer chạy ở đây,
 * đồng thời đồng bộ bảng phím tắt hiện hành sang menu native và nhận phím chuyển tiếp từ `<webview>`.
 */
export function installAppMenuBridge(): () => void {
  const api = window.nexgraph
  const menu = api?.menu
  const cleanups: (() => void)[] = []

  if (menu) {
    cleanups.push(menu.onAction(({ id }) => {
      if (id === 'app-menu:auto-save') {
        toggleAutoSaveFallback()
        return
      }
      if (id === 'file.toggle_auto_save') {
        if (!commandsModule.runCommand(id)) toggleAutoSaveFallback()
        return
      }
      if (commandsModule.runCommand(id)) return
      if (id === 'window.toggle_fullscreen') {
        void api?.window?.toggleFullscreen?.().catch(() => {})
      } else if (id === 'app.zoom_in') {
        void api?.window?.zoom?.('in').catch(() => {})
      } else if (id === 'app.zoom_out') {
        void api?.window?.zoom?.('out').catch(() => {})
      } else if (id === 'app.zoom_reset') {
        void api?.window?.zoom?.('reset').catch(() => {})
      }
    }))

    const keymap = commandsModule as typeof commandsModule & KeymapSyncExports
    const syncAccelerators = menu.syncAccelerators
    if (typeof syncAccelerators === 'function' && typeof keymap.getResolvedBindings === 'function') {
      const pushAccelerators = (): void => {
        const bindings = keymap.getResolvedBindings?.()
        if (bindings) void syncAccelerators(bindings).catch(() => {})
      }
      pushAccelerators()
      if (typeof keymap.onKeymapChange === 'function') {
        cleanups.push(keymap.onKeymapChange(pushAccelerators))
      }
    }
  }

  const onGraphPageShortcut = api?.graphPages?.onShortcut
  if (typeof onGraphPageShortcut === 'function') {
    cleanups.push(onGraphPageShortcut((shortcut) => {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: shortcut.key,
        code: shortcut.code,
        ctrlKey: shortcut.ctrlKey,
        metaKey: shortcut.metaKey,
        altKey: shortcut.altKey,
        shiftKey: shortcut.shiftKey,
        bubbles: true,
        cancelable: true
      }))
    }))
  }

  return () => {
    for (const off of cleanups) off()
  }
}
