import type { WindowZoomAction } from '@nexgraph/contracts/api'

/**
 * Tập cửa sổ NexGraph đang mở (PR #49: menu File → Cửa sổ mới).
 *
 * Trước đây main giữ một biến `mainWindow`; mở cửa sổ thứ hai ghi đè biến đó nên đóng cửa sổ
 * đầu là mất tham chiếu cửa sổ còn sống, còn đóng một cửa sổ lại dọn agent của tất cả. Lớp này
 * giữ "cửa sổ chính" là cửa sổ còn sống đầu tiên và báo khi cửa sổ cuối đóng.
 */
export type WindowLike = { isDestroyed(): boolean }

export const WINDOW_ZOOM_STEP = 0.5
export const WINDOW_ZOOM_MIN = -5
export const WINDOW_ZOOM_MAX = 5

export const isWindowZoomAction = (value: unknown): value is WindowZoomAction =>
  value === 'in' || value === 'out' || value === 'reset'

export interface FullscreenWindowLike extends WindowLike {
  isFullScreen(): boolean
  setFullScreen(flag: boolean): void
}

export interface ZoomableWebContentsLike {
  isDestroyed?(): boolean
  getZoomLevel(): number
  setZoomLevel(level: number): void
}

/** Bật/tắt toàn màn hình cho cửa sổ; trả về trạng thái mới (false nếu cửa sổ không hợp lệ). */
export function toggleWindowFullscreen(win: FullscreenWindowLike | null | undefined): boolean {
  if (!win || win.isDestroyed()) return false
  const next = !win.isFullScreen()
  win.setFullScreen(next)
  return next
}

/** Điều chỉnh mức zoom cửa sổ theo bước 0.5 hoặc đặt lại về 0 (kẹp trong [-5, 5]). */
export function applyWindowZoom(contents: ZoomableWebContentsLike | null | undefined, action: WindowZoomAction): number {
  if (!contents || contents.isDestroyed?.()) return 0
  const current = contents.getZoomLevel()
  const raw = action === 'reset'
    ? 0
    : action === 'in'
      ? current + WINDOW_ZOOM_STEP
      : current - WINDOW_ZOOM_STEP
  const clamped = Math.max(WINDOW_ZOOM_MIN, Math.min(WINDOW_ZOOM_MAX, Math.round(raw * 2) / 2))
  contents.setZoomLevel(clamped)
  return clamped
}

export class WindowSet<T extends WindowLike> {
  private windows = new Set<T>()
  private primary: T | null = null

  add(win: T): void {
    this.windows.add(win)
    if (!this.primary || this.primary.isDestroyed()) this.primary = win
  }

  /** Gỡ cửa sổ đã đóng; `empty` = không còn cửa sổ nào (lúc đó mới dọn agent/engine). */
  remove(win: T): { empty: boolean } {
    this.windows.delete(win)
    if (this.primary === win) this.primary = this.first()
    return { empty: this.windows.size === 0 }
  }

  get size(): number { return this.windows.size }

  /** Cửa sổ chính để mở hộp thoại/gửi sự kiện khi không có cửa sổ nào đang focus. */
  main(): T | null {
    return this.primary && !this.primary.isDestroyed() ? this.primary : this.first()
  }

  all(): T[] {
    return [...this.windows].filter((win) => !win.isDestroyed())
  }

  private first(): T | null {
    for (const win of this.windows) if (!win.isDestroyed()) return win
    return null
  }
}
