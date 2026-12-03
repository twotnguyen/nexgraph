import type { BrowserWindow, BrowserWindowConstructorOptions, Menu } from 'electron'

/**
 * Khung cửa sổ theo hệ điều hành.
 *
 * macOS giữ thanh tiêu đề native (đèn giao thông + menu ở thanh menu hệ thống). Windows/Linux
 * ẩn thanh tiêu đề và thanh menu native: thanh trên cùng của app (WorkbenchBar) thành vùng kéo
 * cửa sổ, nút thu nhỏ/phóng to/đóng vẽ bằng Window Controls Overlay, menu mở từ nút ☰.
 * Cao bằng `.workbench-bar` (styles.css) để nút cửa sổ thẳng hàng với thanh của app.
 */
export const TITLEBAR_HEIGHT = 34

/** Màu ban đầu của nút cửa sổ (theme tối mặc định); renderer gửi màu đúng theme ngay khi nạp. */
const INITIAL_OVERLAY = { color: '#181a21', symbolColor: '#aaa8b7' }

export const usesCustomTitlebar = (platform: NodeJS.Platform): boolean => platform !== 'darwin'

export function titlebarWindowOptions(platform: NodeJS.Platform): Partial<BrowserWindowConstructorOptions> {
  if (!usesCustomTitlebar(platform)) return {}
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...INITIAL_OVERLAY, height: TITLEBAR_HEIGHT },
    backgroundColor: INITIAL_OVERLAY.color
  }
}

// Chỉ nhận mã màu đơn giản: giá trị đi thẳng vào API native của Electron.
const COLOR = /^(#[0-9a-f]{3,8}|rgba?\(\s*[\d.]+%?(\s*[,\s]\s*[\d.]+%?){2,3}\s*(\/\s*[\d.]+%?\s*)?\))$/i
export const isTitlebarColor = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 && COLOR.test(value.trim())

export type TitlebarColors = { color: string; symbolColor: string }
export const parseTitlebarColors = (value: unknown): TitlebarColors | null => {
  if (!value || typeof value !== 'object') return null
  const { color, symbolColor } = value as Record<string, unknown>
  return isTitlebarColor(color) && isTitlebarColor(symbolColor) ? { color: color.trim(), symbolColor: symbolColor.trim() } : null
}

/** Đổi màu nút cửa sổ theo theme. macOS không có overlay: bỏ qua. */
export function applyTitlebarColors(win: BrowserWindow | null, colors: TitlebarColors, platform: NodeJS.Platform): void {
  if (!usesCustomTitlebar(platform) || !win || win.isDestroyed()) return
  win.setTitleBarOverlay({ ...colors, height: TITLEBAR_HEIGHT })
  win.setBackgroundColor(colors.color)
}

/** Mở menu ứng dụng dạng popup dưới nút ☰ (toạ độ CSS px trong cửa sổ). */
export function popupAppMenu(win: BrowserWindow | null, menu: Menu | null, at: unknown): void {
  if (!win || win.isDestroyed() || !menu) return
  const { x, y } = (at && typeof at === 'object' ? at : {}) as Record<string, unknown>
  const coord = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 100000 ? Math.round(v) : undefined
  menu.popup({ window: win, x: coord(x), y: coord(y) })
}
