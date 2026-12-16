const KEY = 'nexgraph.db.inspectorWidth'

export const INSPECTOR_MIN_WIDTH = 280
export const INSPECTOR_MAX_WIDTH = 560
export const INSPECTOR_DEFAULT_WIDTH = 340
/** Bề rộng dải còn lại khi bảng thông tin nổi được thu nhỏ. */
export const INSPECTOR_COLLAPSED_WIDTH = 40

export function clampInspectorWidth(width: number): number {
  if (!Number.isFinite(width)) return INSPECTOR_DEFAULT_WIDTH
  return Math.min(INSPECTOR_MAX_WIDTH, Math.max(INSPECTOR_MIN_WIDTH, Math.round(width)))
}

export function readInspectorWidth(): number {
  try {
    const raw = localStorage.getItem(KEY)
    return raw === null ? INSPECTOR_DEFAULT_WIDTH : clampInspectorWidth(Number(raw))
  } catch {
    return INSPECTOR_DEFAULT_WIDTH
  }
}

export function storeInspectorWidth(width: number): void {
  try {
    localStorage.setItem(KEY, String(clampInspectorWidth(width)))
  } catch {
    /* bỏ qua lỗi storage */
  }
}
