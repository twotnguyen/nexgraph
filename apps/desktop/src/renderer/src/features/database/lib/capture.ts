/** Chọn vùng chụp PNG của góc nhìn đang mở. Hàm thuần trên hình chữ nhật để kiểm thử không cần trình duyệt. */
export interface CaptureRect {
  x: number
  y: number
  width: number
  height: number
}

/** Phần tử chứa sơ đồ của từng loại góc nhìn: canvas React Flow, DFD hoặc sơ đồ tuần tự. */
export const CAPTURE_TARGETS = '.db-body .react-flow, .db-body .db-dfd-scroll, .db-body .db-seq-scroll'

/** Cắt khung của phần tử theo phần đang nằm trong cửa sổ; không còn gì nhìn thấy thì `null`. */
export function visibleRect(
  box: { left: number; top: number; right: number; bottom: number },
  viewport: { width: number; height: number }
): CaptureRect | null {
  const x = Math.max(0, Math.floor(box.left))
  const y = Math.max(0, Math.floor(box.top))
  const width = Math.min(viewport.width, Math.ceil(box.right)) - x
  const height = Math.min(viewport.height, Math.ceil(box.bottom)) - y
  return width > 0 && height > 0 ? { x, y, width, height } : null
}
