/**
 * Chuẩn bị vùng chụp PNG của góc nhìn đang mở. Canvas React Flow tự thu vừa khung nên chụp tại chỗ; sơ đồ SVG (DFD, tuần tự)
 * nằm trong vùng cuộn nên được dựng lại trọn vẹn trên một lớp phủ tạm rồi mới chụp.
 */
export interface CaptureRect {
  x: number
  y: number
  width: number
  height: number
}

export const CANVAS_TARGET = '.db-body .react-flow'
export const SVG_TARGETS = '.db-body .db-dfd-scroll svg.db-dfd-svg, .db-body .db-seq-scroll svg.db-seq'

const STAGE_PADDING = 16

export interface SvgStage {
  rect: CaptureRect
  /** Lớp phủ nhỏ hơn cỡ thật bao nhiêu lần; main nhân vào mật độ chụp để ảnh vẫn đủ nét. */
  scale: number
  remove: () => void
}

function viewBoxSize(svg: SVGSVGElement): { width: number; height: number } | null {
  const [, , width, height] = (svg.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
  return width > 0 && height > 0 ? { width, height } : null
}

/**
 * Đặt bản sao của cả sơ đồ lên một lớp phủ vừa trong cửa sổ, bất kể vùng cuộn đang hiện phần nào và đang zoom bao nhiêu.
 * Lớp phủ gắn vào `body` (không bị khung cha cắt) và mang class `db-view` để CSS của sơ đồ vẫn áp dụng.
 */
export function stageSvg(svg: SVGSVGElement, viewport: { width: number; height: number }, paper: boolean): SvgStage | null {
  const size = viewBoxSize(svg)
  if (!size || viewport.width <= 0 || viewport.height <= 0) return null
  const fullWidth = size.width + STAGE_PADDING * 2
  const fullHeight = size.height + STAGE_PADDING * 2
  const k = Math.min(1, viewport.width / fullWidth, viewport.height / fullHeight)
  const width = Math.floor(fullWidth * k)
  const height = Math.floor(fullHeight * k)

  const stage = document.createElement('div')
  stage.className = `db-view db-capture-stage${paper ? ' db-paper-mode' : ''}`
  stage.setAttribute('aria-hidden', 'true')
  Object.assign(stage.style, { width: `${width}px`, height: `${height}px`, padding: `${STAGE_PADDING * k}px` })
  const copy = svg.cloneNode(true) as SVGSVGElement
  copy.removeAttribute('style')
  Object.assign(copy.style, { width: `${size.width * k}px`, height: `${size.height * k}px`, maxWidth: 'none', minWidth: '0' })
  stage.appendChild(copy)
  document.body.appendChild(stage)
  return { rect: { x: 0, y: 0, width, height }, scale: 1 / k, remove: () => stage.remove() }
}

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
