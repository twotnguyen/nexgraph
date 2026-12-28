import * as electron from 'electron'
import { app, BrowserWindow, Menu, type MenuItemConstructorOptions } from 'electron'
import { isMenuLocale, menuLabels, type MenuLocale } from './app-menu-labels'
import { getMenuLocale, setMenuLocale } from './app-menu-locale'

/**
 * Menu hệ thống (thanh menu của macOS/Windows) thay cho menu mặc định Electron.
 *
 * Mỗi mục của NexGraph gửi một id lệnh sang renderer; renderer là nơi duy nhất biết màn hình
 * đang mở nên tự quyết định chạy lệnh nào. Các mục chuẩn dùng `role` của Electron để giữ
 * accelerator của hệ điều hành — thiếu role Edit là ⌘C/⌘V/⌘Z/⌘A chết trong Monaco, ô chat,
 * terminal và mọi ô nhập (review #49: Critical).
 */
export type MenuBuildOptions = {
  locale: MenuLocale
  /** Bản đóng gói không được lộ Tải lại/Công cụ nhà phát triển. */
  isPackaged: boolean
  platform: NodeJS.Platform
  send: (id: string) => void
  appName?: string
  /** Mục "Kiểm tra cập nhật…": chạy ngay trong main (hộp thoại hệ thống), không qua renderer. */
  checkUpdates?: () => void
  /** macOS: tự đảo toàn màn hình thay cho `role: 'togglefullscreen'` (tránh Electron #52821 nhân đôi 🌐F + ⌃⌘F). */
  toggleFullScreen?: (win?: unknown) => void
  /** Bản dev: tải lại cửa sổ hiện tại bằng phím riêng thay cho `role: 'reload'` (`Mod+R`). */
  reloadWindow?: (win?: unknown) => void
  /** Bản đồ `{ [commandId]: keyString }` do renderer đồng bộ để hiển thị accelerator (không tranh bắt phím). */
  accelerators?: Record<string, string>
}

/** Nhãn menu đang dùng; renderer gửi qua IPC `app-menu:set-locale` khi người dùng đổi ngôn ngữ. */
export { getMenuLocale }

const MAX_ACCELERATOR_ENTRIES = 512
const MAX_ACCELERATOR_KEY_LEN = 64

const NAMED_ACCELERATOR_KEYS: Record<string, string> = {
  arrowup: 'Up',
  arrowdown: 'Down',
  arrowleft: 'Left',
  arrowright: 'Right',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  enter: 'Enter',
  return: 'Enter',
  escape: 'Escape',
  esc: 'Escape',
  space: 'Space',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  '+': 'Plus',
  plus: 'Plus'
}

const SYMBOL_ACCELERATOR_KEYS = new Set(['`', '-', '=', '[', ']', '\\', ';', "'", ',', '.', '/'])

/**
 * Chuyển chuỗi phím chuẩn NexGraph (1 bước, vd `mod+shift+p` → `CommandOrControl+Shift+P`)
 * sang cú pháp Electron Accelerator. Bỏ qua hợp âm 2 bước vì menu native chỉ hỗ trợ 1 bước.
 */
export function nexKeyToElectronAccelerator(key: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
  if (typeof key !== 'string') return undefined
  const trimmed = key.trim().toLowerCase()
  if (!trimmed || trimmed.length > MAX_ACCELERATOR_KEY_LEN) return undefined
  if (/\s/.test(trimmed)) return undefined

  let rawMods: string[]
  let rawKey: string
  if (trimmed === '+') {
    rawMods = []
    rawKey = '+'
  } else if (trimmed.endsWith('++')) {
    rawMods = trimmed.slice(0, -2).split('+')
    rawKey = '+'
  } else {
    const parts = trimmed.split('+')
    if (parts.some((p) => !p)) return undefined
    rawMods = parts.slice(0, -1)
    rawKey = parts[parts.length - 1]
  }

  let hasMod = false
  let hasCtrl = false
  let hasAlt = false
  let hasShift = false
  let hasMeta = false
  for (const mod of rawMods) {
    if (mod === 'mod') hasMod = true
    else if (mod === 'ctrl' || mod === 'control') hasCtrl = true
    else if (mod === 'alt' || mod === 'option') hasAlt = true
    else if (mod === 'shift') hasShift = true
    else if (mod === 'meta' || mod === 'cmd' || mod === 'command') hasMeta = true
    else return undefined
  }

  let electronKey: string | undefined
  if (/^[a-z]$/.test(rawKey)) electronKey = rawKey.toUpperCase()
  else if (/^[0-9]$/.test(rawKey)) electronKey = rawKey
  else if (/^f([1-9]|1\d|2[0-4])$/.test(rawKey)) electronKey = rawKey.toUpperCase()
  else if (Object.hasOwn(NAMED_ACCELERATOR_KEYS, rawKey)) electronKey = NAMED_ACCELERATOR_KEYS[rawKey]
  else if (SYMBOL_ACCELERATOR_KEYS.has(rawKey)) electronKey = rawKey
  else return undefined

  const isFunctionKey = /^F([1-9]|1\d|2[0-4])$/.test(electronKey)
  const mods: string[] = []
  if (hasCtrl && hasMod) {
    if (platform === 'darwin') {
      mods.push('Control')
      if (hasAlt) mods.push('Alt')
      if (hasShift) mods.push('Shift')
      mods.push('Command')
    } else {
      mods.push('Control')
      if (hasAlt) mods.push('Alt')
      if (hasShift) mods.push('Shift')
    }
  } else {
    if (hasMod) mods.push('CommandOrControl')
    if (hasCtrl) mods.push('Control')
    if (hasAlt) mods.push('Alt')
    if (hasShift) mods.push('Shift')
    if (hasMeta && !hasMod) mods.push(platform === 'darwin' ? 'Command' : 'Super')
  }

  // Không gắn phím đơn không modifier (trừ F1–F24) vào menu native.
  if (mods.length === 0 && !isFunctionKey) return undefined
  return [...mods, electronKey].join('+')
}

/** Xác thực payload bản đồ phím tắt từ renderer trước khi đưa vào menu native. */
export function sanitizeMenuAccelerators(input: unknown): Record<string, string> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const entries = Object.entries(input as Record<string, unknown>)
  if (entries.length > MAX_ACCELERATOR_ENTRIES) return null
  const clean: Record<string, string> = {}
  for (const [id, value] of entries) {
    if (!id || id.length > 128 || id === '__proto__' || id === 'constructor' || id === 'prototype') return null
    if (typeof value !== 'string' || value.length > MAX_ACCELERATOR_KEY_LEN) return null
    clean[id] = value
  }
  return clean
}

function isFullScreenTarget(win: unknown): win is Pick<BrowserWindow, 'isDestroyed' | 'isFullScreen' | 'setFullScreen'> {
  return Boolean(
    win &&
    typeof win === 'object' &&
    typeof (win as { isFullScreen?: unknown }).isFullScreen === 'function' &&
    typeof (win as { setFullScreen?: unknown }).setFullScreen === 'function'
  )
}

function toggleFullScreenWindow(win: unknown, getWindow: () => BrowserWindow | null): void {
  const candidate = isFullScreenTarget(win) ? win : (BrowserWindow.getFocusedWindow() ?? getWindow())
  if (!candidate) return
  if (typeof candidate.isDestroyed === 'function' && candidate.isDestroyed()) return
  candidate.setFullScreen(!candidate.isFullScreen())
}

function reloadTargetWindow(win: unknown, getWindow: () => BrowserWindow | null): void {
  const candidate = (win && typeof win === 'object' && 'webContents' in win)
    ? (win as BrowserWindow)
    : (BrowserWindow.getFocusedWindow() ?? getWindow())
  if (!candidate) return
  if (typeof candidate.isDestroyed === 'function' && candidate.isDestroyed()) return
  candidate.webContents?.reload?.()
}

export function buildAppMenu({ locale: lang, isPackaged, platform, send, appName, checkUpdates, toggleFullScreen, reloadWindow, accelerators }: MenuBuildOptions): MenuItemConstructorOptions[] {
  const t = menuLabels[lang]
  const name = appName ?? 'NexGraph'
  const command = (label: string, id: string, extra: MenuItemConstructorOptions = {}): MenuItemConstructorOptions => {
    const accelerator = accelerators ? nexKeyToElectronAccelerator(accelerators[id], platform) : undefined
    return {
      label,
      click: () => send(id),
      // Chỉ hiển thị phím tắt trên menu native, không đăng ký bắt phím để tránh tranh pha capture với Renderer.
      ...(accelerator ? { accelerator, registerAccelerator: false } : {}),
      ...extra
    }
  }
  const separator = (): MenuItemConstructorOptions => ({ type: 'separator' })

  const template: MenuItemConstructorOptions[] = []

  // macOS: menu đầu tiên phải là menu ứng dụng (About/Hide/Quit ⌘Q); thiếu nó là mất ⌘Q.
  if (platform === 'darwin') {
    template.push({
      label: name,
      submenu: [
        { role: 'about', label: t.app.about },
        ...(checkUpdates ? [{ label: t.app.checkUpdates, click: checkUpdates }] : []),
        separator(),
        { role: 'hide', label: t.app.hide },
        { role: 'hideOthers', label: t.app.hideOthers },
        { role: 'unhide', label: t.app.showAll },
        separator(),
        { role: 'quit', label: t.app.quit }
      ]
    })
  }

  template.push({
    label: lang === 'en' ? 'File' : 'Tệp',
    submenu: [
      command(t.file.newWindow, 'window.new'),
      separator(),
      command(t.file.openFile, 'file.open'),
      command(t.file.openFolder, 'folder.open'),
      separator(),
      command(t.file.save, 'file.save'),
      command(t.file.saveAs, 'file.save_as'),
      command(t.file.saveAll, 'file.save_all'),
      command(t.file.share, 'collab.share'),
      command(t.file.autoSave, 'file.toggle_auto_save'),
      separator(),
      {
        label: t.file.preferences,
        submenu: [
          command(t.file.settings, 'settings.open'),
          command(t.file.keyboardShortcuts, 'keymap.open'),
          command(t.file.selectTheme, 'theme_selector.toggle')
        ]
      },
      separator(),
      command(t.file.revertFile, 'file.revert'),
      command(t.file.closeEditor, 'tab.close'),
      command(t.file.closeFolder, 'folder.close'),
      command(t.file.closeWindow, 'window.close')
    ]
  })

  template.push({
    label: lang === 'en' ? 'Edit' : 'Sửa',
    submenu: [
      // Role soạn thảo: nguồn của ⌘Z/⌘C/⌘V/⌘X/⌘A trong Monaco, terminal, ô chat và mọi input.
      { role: 'undo', label: t.edit.undo },
      { role: 'redo', label: t.edit.redo },
      separator(),
      { role: 'cut', label: t.edit.cut },
      { role: 'copy', label: t.edit.copy },
      { role: 'paste', label: t.edit.paste },
      ...(platform === 'darwin' ? [{ role: 'pasteAndMatchStyle' as const, label: t.edit.pasteMatch }] : []),
      { role: 'delete', label: t.edit.delete },
      { role: 'selectAll', label: t.edit.selectAll },
      separator(),
      command(t.edit.findFile, 'file_finder.toggle'),
      command(t.edit.replaceInFiles, 'project_search.toggle'),
      command(t.edit.findSymbolInFile, 'editor.document_symbols'),
      command(t.edit.findSymbolInWorkspace, 'editor.workspace_symbols'),
      separator(),
      command(t.edit.goToLine, 'editor.goto_line'),
      command(t.edit.codeActions, 'editor.code_actions'),
      command(t.edit.formatDocument, 'editor.format'),
      command(t.edit.renameSymbol, 'editor.rename'),
      command(t.edit.toggleComment, 'editor.toggle_comment'),
      separator(),
      command(t.edit.duplicateLine, 'editor.duplicate_line'),
      command(t.edit.moveLineUp, 'editor.move_line_up'),
      command(t.edit.moveLineDown, 'editor.move_line_down'),
      separator(),
      {
        label: t.edit.bookmarks,
        submenu: [
          command(t.edit.toggleBookmark, 'editor.toggle_bookmark'),
          command(t.edit.nextBookmark, 'editor.next_bookmark'),
          command(t.edit.previousBookmark, 'editor.previous_bookmark'),
          command(t.edit.viewBookmarks, 'editor.view_bookmarks')
        ]
      },
      separator(),
      command(t.edit.selectLanguage, 'editor.select_language'),
      command(t.edit.selectIndentation, 'editor.indentation_selector'),
      command(t.edit.selectLineEnding, 'editor.select_line_ending'),
      command(t.edit.toggleReadOnly, 'editor.toggle_read_only')
    ]
  })

  template.push({
    label: lang === 'en' ? 'View' : 'Xem',
    submenu: [
      command(t.view.explorer, 'explorer.toggle'),
      command(t.view.searchInGraph, 'graph_search.toggle'),
      command(t.view.changesImpact, 'changes.toggle'),
      command(t.view.git, 'git_panel.toggle'),
      command(t.view.debug, 'debug.toggle'),
      separator(),
      command(t.view.overview, 'view.overview'),
      command(t.view.architecture, 'view.arch'),
      command(t.view.c4, 'view.c4'),
      command(t.view.api, 'view.api'),
      command(t.view.stack, 'view.stack'),
      command(t.view.infra, 'view.infra'),
      command(t.view.screens, 'view.screens'),
      command(t.view.map, 'view.map'),
      command(t.view.flows, 'view.flows'),
      command(t.view.database, 'view.database'),
      command(t.view.graph, 'view.graph'),
      command(t.view.report, 'view.report'),
      command(t.view.history, 'view.history'),
      command(t.view.study, 'view.study'),
      command(t.view.upgrades, 'view.upgrades'),
      command(t.view.pages, 'view.pages'),
      command(t.view.prs, 'view.prs'),
      separator(),
      command(t.view.toggleLeftPanel, 'dock.left'),
      command(t.view.toggleRightPanel, 'dock.right'),
      command(t.view.toggleTerminal, 'dock.bottom'),
      command(t.view.toggleAllPanels, 'dock.all'),
      command(t.view.zoomPane, 'view.zoom_pane'),
      command(t.view.centeredLayout, 'view.centered_layout'),
      separator(),
      // Contextual Zoom: bỏ role zoomIn/zoomOut/resetZoom của Electron để không chặn cứng Mod+=/-/0 trước Editor/Image/Canvas/Terminal.
      command(t.view.actualSize, 'app.zoom_reset'),
      command(t.view.zoomIn, 'app.zoom_in'),
      command(t.view.zoomOut, 'app.zoom_out'),
      // P2-02 (Electron #52821): trên macOS giữ mục toàn màn hình với Control+Command+F (tránh role togglefullscreen nhân đôi 🌐F).
      // Trên Windows/Linux KHÔNG dùng `role: 'togglefullscreen'` (chiếm cứng F11 trước `debug.step_into`), chuyển sang lệnh `window.toggle_fullscreen`.
      platform === 'darwin'
        ? (() => {
            const hasOverride = Boolean(accelerators && Object.hasOwn(accelerators, 'window.toggle_fullscreen'))
            const syncedAcc = hasOverride ? nexKeyToElectronAccelerator(accelerators?.['window.toggle_fullscreen'], platform) : 'Control+Command+F'
            const isDefaultMac = !hasOverride || syncedAcc === 'Control+Command+F'
            return {
              label: t.view.fullScreen,
              ...(syncedAcc ? { accelerator: syncedAcc, ...(isDefaultMac ? {} : { registerAccelerator: false }) } : {}),
              click: (_item: unknown, win: unknown) => {
                if (toggleFullScreen) {
                  toggleFullScreen(win)
                  return
                }
                toggleFullScreenWindow(win, () => null)
              }
            }
          })()
        : command(t.view.fullScreen, 'window.toggle_fullscreen'),
      // Như dev-hooks #37: chỉ bản chạy từ mã nguồn mới có Tải lại / DevTools.
      // Dùng phím riêng thay cho `role: 'reload'` (`Mod+R`) để không đè `task.rerun` (JetBrains) và `editor.document_symbols` (Sublime).
      ...(isPackaged
        ? []
        : [
            separator(),
            {
              label: t.view.reload,
              accelerator: platform === 'darwin' ? 'Control+Option+Command+R' : 'Control+Alt+Shift+F5',
              click: (_item: unknown, win: unknown) => {
                if (reloadWindow) {
                  reloadWindow(win)
                  return
                }
                reloadTargetWindow(win, () => null)
              }
            },
            { role: 'toggleDevTools' as const, label: t.view.toggleDevTools }
          ])
    ]
  })

  template.push({
    label: lang === 'en' ? 'Window' : 'Cửa sổ',
    submenu: [
      { role: 'minimize', label: t.window.minimize },
      // Không dùng role 'close' ở đây: role đó giành ⌘W, trong khi ⌘W của NexGraph là đóng thẻ.
      command(t.window.close, 'window.close'),
      ...(platform === 'darwin' ? [{ role: 'front' as const, label: t.window.front }] : [])
    ]
  })

  template.push({
    label: lang === 'en' ? 'Help' : 'Trợ giúp',
    submenu: [
      { role: 'about', label: t.help.about },
      // macOS đặt mục này ở menu ứng dụng (quy ước của hệ điều hành); Windows ở Trợ giúp.
      ...(checkUpdates && platform !== 'darwin' ? [{ label: t.help.checkUpdates, click: checkUpdates }] : []),
      separator(),
      command(t.help.shortcuts, 'help.shortcuts'),
      command(t.help.licenses, 'licenses.open')
    ]
  })

  return template
}

function send(id: string, getWindow: () => BrowserWindow | null): void {
  const win = BrowserWindow.getFocusedWindow() ?? getWindow()
  win?.webContents.send('app-menu:action', { id })
}

let checkUpdatesHandler: (() => void) | undefined
let currentAccelerators: Record<string, string> = {}
let currentGetWindow: (() => BrowserWindow | null) | null = null

/** index.ts đăng ký trình kiểm cập nhật trước khi dựng menu lần đầu. */
export function setCheckUpdatesHandler(handler: () => void): void {
  checkUpdatesHandler = handler
}

/** Ghi nhớ bản đồ phím tắt để mọi lần dựng lại menu (kể cả đổi ngôn ngữ) giữ nguyên accelerator. */
export function setAppMenuAccelerators(accelerators: Record<string, string>): void {
  const clean = sanitizeMenuAccelerators(accelerators)
  if (clean) currentAccelerators = clean
}

/** Cập nhật bản đồ phím tắt động vào menu native (chỉ gắn `accelerator` 1 bước kèm `registerAccelerator: false`). */
export function updateAppMenuAccelerators(
  accelerators: Record<string, string>,
  getWindow?: () => BrowserWindow | null
): void {
  const clean = sanitizeMenuAccelerators(accelerators)
  if (!clean) return
  currentAccelerators = clean
  if (getWindow) currentGetWindow = getWindow
  if (typeof Menu?.buildFromTemplate === 'function' && typeof Menu?.setApplicationMenu === 'function') {
    installAppMenu(currentGetWindow ?? (() => null), getMenuLocale())
  }
}

/** Dựng lại thanh menu (gọi lúc khởi động, mỗi lần đổi ngôn ngữ UI hoặc đồng bộ phím tắt). */
export function installAppMenu(getWindow: () => BrowserWindow | null, nextLocale: MenuLocale = getMenuLocale()): void {
  setMenuLocale(nextLocale)
  currentGetWindow = getWindow
  if (process.platform === 'darwin') {
    // Tắt chèn tự động "Enter Full Screen" của AppKit trên macOS khi menu View tự quản lý mục toàn màn hình.
    try { electron.systemPreferences?.registerDefaults?.({ NSFullScreenMenuItemEverywhere: false }) } catch { /* bỏ qua trên mock */ }
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate(buildAppMenu({
    locale: nextLocale,
    isPackaged: app.isPackaged,
    platform: process.platform,
    appName: app.getName(),
    send: (id) => send(id, getWindow),
    checkUpdates: checkUpdatesHandler,
    toggleFullScreen: (win) => toggleFullScreenWindow(win, getWindow),
    reloadWindow: (win) => reloadTargetWindow(win, getWindow),
    accelerators: currentAccelerators
  })))
}

/** Đổi ngôn ngữ menu; trả false khi mã ngôn ngữ không hợp lệ (IPC kiểm trước khi gọi). */
export function setAppMenuLocale(value: unknown, getWindow: () => BrowserWindow | null): boolean {
  if (!isMenuLocale(value)) return false
  installAppMenu(getWindow, value)
  return true
}
