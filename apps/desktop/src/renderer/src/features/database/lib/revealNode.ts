/** Khoảng chừa quanh mép khung: thẻ bảng sát mép hơn thế này coi như chưa nhìn thấy. */
const MARGIN = 8

export interface RevealInput {
  /** Hộp của nút trong toạ độ sơ đồ. */
  node: { x: number; y: number; width: number; height: number }
  viewport: { x: number; y: number; zoom: number }
  /** Kích thước khung vẽ (px). */
  size: { width: number; height: number }
  /** Bề rộng bị bảng thông tin nổi che ở mép phải (px). */
  insetRight: number
}

/**
 * Tâm mới (toạ độ sơ đồ) để đưa nút vào giữa phần khung còn nhìn thấy, hoặc `null` khi nút đã nằm trong tầm nhìn.
 * Nút to hơn phần nhìn thấy theo một trục thì chỉ cần phủ kín trục đó, không kéo đi kéo lại mỗi lần bấm.
 */
export function revealCenter({ node, viewport, size, insetRight }: RevealInput): { x: number; y: number } | null {
  if (size.width <= 0 || size.height <= 0 || viewport.zoom <= 0) return null
  const visibleWidth = Math.max(0, size.width - insetRight)
  const left = node.x * viewport.zoom + viewport.x
  const top = node.y * viewport.zoom + viewport.y
  const right = left + node.width * viewport.zoom
  const bottom = top + node.height * viewport.zoom
  const axisVisible = (start: number, end: number, extent: number): boolean =>
    end - start > extent - 2 * MARGIN ? start <= MARGIN && end >= extent - MARGIN : start >= MARGIN && end <= extent - MARGIN
  if (axisVisible(left, right, visibleWidth) && axisVisible(top, bottom, size.height)) return null
  return {
    x: node.x + node.width / 2 + insetRight / (2 * viewport.zoom),
    y: node.y + node.height / 2
  }
}
