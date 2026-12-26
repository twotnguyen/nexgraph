/**
 * Nút "Vừa đọc được": "Vừa khung" cho ERD 20 bảng ra chữ chỉ vài pixel, nên nút này phóng tới mức chữ đọc được rồi đưa
 * một bảng vào giữa khung. Hàm thuần ở đây chọn bảng nào và phóng bao nhiêu; `ReadableTrigger` gọi React Flow.
 */

/** Mức phóng tối thiểu để chữ 11-12px của bảng và thực thể còn đọc được. */
export const READABLE_ZOOM = 0.9
export const READABLE_MAX_ZOOM = 2

/** Nút khung chứa / phụ trợ không phải bảng hay thực thể chính nên không được chọn làm đích phóng đọc. */
const CONTAINER_TYPES: ReadonlySet<string> = new Set(['dbGroup', 'depBand', 'chenRelation', 'umlEnum'])

export interface ReadableNode {
  id: string
  type?: string
}

export interface ReadableEdge {
  source: string
  target: string
}

export interface ReadableTarget {
  id: string
  /** `selected`: bảng đang chọn; `hub`: không chọn gì nên lấy bảng nhiều quan hệ nhất; `first`: không có quan hệ nào nên lấy bảng đầu. */
  reason: 'selected' | 'hub' | 'first'
}

/** Giữ mức phóng hiện tại nếu đã đọc được (không thu nhỏ lại), ngược lại nâng lên `READABLE_ZOOM`. */
export function readableZoom(current: number): number {
  const safe = Number.isFinite(current) ? current : READABLE_ZOOM
  return Math.min(READABLE_MAX_ZOOM, Math.max(safe, READABLE_ZOOM))
}

export function pickReadableTarget(
  nodes: readonly ReadableNode[],
  edges: readonly ReadableEdge[],
  selectedId: string | null
): ReadableTarget | null {
  const candidates = nodes.filter((node) => !CONTAINER_TYPES.has(node.type ?? ''))
  if (candidates.length === 0) return null
  if (selectedId !== null && candidates.some((node) => node.id === selectedId)) return { id: selectedId, reason: 'selected' }

  const degree = new Map<string, number>(candidates.map((node) => [node.id, 0]))
  for (const edge of edges) {
    if (edge.source === edge.target) continue
    if (degree.has(edge.source)) degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1)
    if (degree.has(edge.target)) degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1)
  }
  let best = candidates[0]
  for (const node of candidates) if ((degree.get(node.id) ?? 0) > (degree.get(best.id) ?? 0)) best = node
  return { id: best.id, reason: (degree.get(best.id) ?? 0) > 0 ? 'hub' : 'first' }
}
