import { app, BrowserWindow, dialog, Menu } from 'electron'
import type { UpdateState } from '@nexgraph/contracts/update-types'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { isMenuLocale, pickFileTitle } from './app-menu-labels'
import { getMenuLocale, setMenuLocale } from './app-menu-locale'
import { sanitizeMenuAccelerators, setAppMenuAccelerators, updateAppMenuAccelerators } from './appMenu'
import { readCurrentLicenses } from './licenses'
import { applyTitlebarColors, parseTitlebarColors, popupAppMenu } from './titlebar'
import { applyWindowZoom, isWindowZoomAction, toggleWindowFullscreen } from './windows'
import type { IpcContext } from '../platform/ipc-context'
import { UserError } from '../platform/user-error'

export interface UpdateLifecycle {
  getState: () => UpdateState
  check: () => Promise<UpdateState>
  download: () => Promise<UpdateState>
  installAndRestart: () => Promise<void>
  openReleasePage: () => Promise<void>
  dismiss: () => UpdateState
}

const fallbackUpdateState = (): UpdateState => ({
  phase: 'unsupported',
  currentVersion: typeof app.getVersion === 'function' ? app.getVersion() : '',
  platform: process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'other',
  canAutoInstall: false,
  signed: false
})

/** Kênh của khung ứng dụng: chọn thư mục/tệp, cửa sổ mới, menu native, giấy phép, phiên bản, cập nhật. */
export function registerAppIpc(ctx: IpcContext, updateLifecycle?: UpdateLifecycle): void {
  const { on, onFrom, onTrusted, getWindow, openWindow, rebuildMenu, rootOf } = ctx
  on('project:pick-folder', async () => {
    const win = getWindow()
    const opts = { properties: ['openDirectory' as const], title: 'Chọn thư mục mã nguồn' }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled || r.filePaths.length === 0) return null
    const picked = r.filePaths[0]
    ctx.approveProjectPath(picked)
    return picked
  })
  if (openWindow) onTrusted('window:open-new', async () => { openWindow() })
  // Menu native và hộp thoại của menu File đổi nhãn theo ngôn ngữ UI; renderer gửi khi đổi.
  onTrusted('app-menu:set-locale', async (value?: unknown) => {
    if (!isMenuLocale(value)) throw new UserError('bad_locale', 'Ngôn ngữ không hợp lệ.')
    setMenuLocale(value)
    rebuildMenu?.(value)
  })
  // Đồng bộ bảng phím tắt hiện hành từ renderer sang menu native (chỉ hiển thị accelerator, không tranh bắt phím).
  onTrusted('app-menu:sync-accelerators', async (value?: unknown) => {
    const parsed = sanitizeMenuAccelerators(value)
    if (!parsed) throw new UserError('bad_param', 'Bảng phím tắt menu không hợp lệ.')
    if (rebuildMenu) {
      setAppMenuAccelerators(parsed)
      rebuildMenu(getMenuLocale())
    } else {
      updateAppMenuAccelerators(parsed, getWindow)
    }
  })
  // Windows/Linux: thanh tiêu đề của app thay thanh native — menu mở từ nút ☰, nút cửa sổ đổi màu theo theme.
  onTrusted('app-menu:popup', async (at?: unknown) => { popupAppMenu(getWindow(), Menu.getApplicationMenu(), at) })
  onTrusted('window:titlebar-colors', async (value?: unknown) => {
    const colors = parseTitlebarColors(value)
    if (!colors) throw new UserError('bad_color', 'Màu thanh tiêu đề không hợp lệ.')
    applyTitlebarColors(getWindow(), colors, process.platform)
  })
  onFrom('window:toggle-fullscreen', async (sender) => {
    const fromSender = BrowserWindow.fromWebContents(sender)
    const win = (fromSender && typeof fromSender.isFullScreen === 'function' && typeof fromSender.setFullScreen === 'function')
      ? fromSender
      : getWindow()
    return toggleWindowFullscreen(win)
  })
  onFrom('window:zoom', async (sender, action?: unknown) => {
    if (!isWindowZoomAction(action)) throw new UserError('bad_param', 'Thao tác thu phóng cửa sổ không hợp lệ.')
    const target = (typeof sender.getZoomLevel === 'function' && typeof sender.setZoomLevel === 'function')
      ? sender
      : getWindow()?.webContents
    return applyWindowZoom(target, action)
  })
  // Màn Giấy phép mã nguồn mở + mục Giới thiệu: chỉ đọc tệp đi kèm, không nhận đường dẫn từ renderer.
  onTrusted('licenses:read', () => readCurrentLicenses())
  onTrusted('app:version', async () => app.getVersion())
  onTrusted('update:state', async () => updateLifecycle ? updateLifecycle.getState() : fallbackUpdateState())
  onTrusted('update:check', async () => updateLifecycle ? updateLifecycle.check() : fallbackUpdateState())
  onTrusted('update:download', async () => updateLifecycle ? updateLifecycle.download() : fallbackUpdateState())
  onTrusted('update:install', async () => { if (updateLifecycle) await updateLifecycle.installAndRestart() })
  onTrusted('update:open-release', async () => { if (updateLifecycle) await updateLifecycle.openReleasePage() })
  onTrusted('update:dismiss', async () => updateLifecycle ? updateLifecycle.dismiss() : fallbackUpdateState())
  onTrusted('file:pick-open', async (projectId?: string) => {
    const win = getWindow()
    const opts = { properties: ['openFile' as const], title: pickFileTitle[getMenuLocale()] }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled || r.filePaths.length === 0) return null
    const path = r.filePaths[0]
    let relativePath: string | undefined
    if (projectId) {
      try {
        const realRoot = realpathSync.native(await rootOf(projectId))
        const realPath = realpathSync.native(path)
        const rel = relative(realRoot, realPath)
        if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
          relativePath = rel.split(sep).join('/')
        }
      } catch { /* dự án không hợp lệ hoặc tệp không tồn tại: trả về đường dẫn tuyệt đối */ }
    }
    return { path, relative: relativePath }
  })
}
