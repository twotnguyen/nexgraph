import type { Citation, GraphEdge, GraphNode, PathResult } from '@nexgraph/contracts/graph-types'
import { vi } from '../../i18n/strings'

export type FlowHighlightPage = {
  pageIndex: number
  nodes: GraphNode[]
  edges: GraphEdge[]
  note: string | null
}

export type FlowHighlight = {
  /** Mọi nút được trích dẫn định vị được trong graph — luôn tô, kể cả khi không có cạnh. */
  nodes: GraphNode[]
  /** Cạnh của các đường đi ngắn nhất tìm được (có thể rỗng). */
  edges: GraphEdge[]
  /** Ghi chú cho người dùng khi thiếu liên kết; null khi mọi cặp đều nối được. */
  note: string | null
  /** Các trang tô luồng khi có nhiều hơn `MAX_IDS` (10) nút (G008). */
  pages?: FlowHighlightPage[]
  /** Chỉ số trang đang hiển thị (0-based). */
  pageIndex?: number
  /** Tổng số nút định vị được trước khi chia trang. */
  totalIds?: number
}

export type FlowDeps = {
  locate(projectId: string, file: string, line: number): Promise<{ node: GraphNode }>
  paths(projectId: string, nodeIds: string[]): Promise<PathResult>
}

export type FlowHighlightOptions = {
  signal?: AbortSignal
  /** Lọc bỏ các nút bị loại trừ theo phạm vi AI hoặc chính sách bảng/đồ thị trước khi tô. */
  allowNode?: (node: GraphNode) => boolean
  pageIndex?: number
}

export const MAX_IDS = 10

function abortError(): Error {
  const err = new Error('Đã huỷ tô luồng trên đồ thị')
  err.name = 'AbortError'
  return err
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

/**
 * "Tô luồng trên graph" (A2-F5 / G008):
 * - Thu thập toàn bộ nút hợp lệ định vị được (loại bỏ nút bị chặn bởi `allowNode`).
 * - Khi vượt `MAX_IDS = 10`, chia thành từng trang tối đa 10 nút thay vì cắt rơi ID thứ 11 trở đi.
 * - Hỗ trợ `AbortSignal` để `Esc` huỷ các truy vấn bất đồng bộ đang chờ.
 */
export async function highlightFlow(
  projectId: string,
  citations: readonly Citation[],
  deps: FlowDeps,
  options?: FlowHighlightOptions
): Promise<FlowHighlight> {
  const { signal, allowNode } = options ?? {}
  checkAborted(signal)

  const located = new Map<string, GraphNode>()
  const ids: string[] = []
  for (const c of citations.filter((x) => x.valid)) {
    checkAborted(signal)
    try {
      const { node } = await deps.locate(projectId, c.file, c.start)
      checkAborted(signal)
      if (allowNode && !allowNode(node)) continue
      if (!located.has(node.id)) {
        located.set(node.id, node)
        ids.push(node.id)
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err
      /* trích dẫn không định vị được trong graph hoặc bị loại thì bỏ qua */
    }
  }

  if (ids.length < 2) {
    return { nodes: [], edges: [], note: vi.chat.highlightNone, totalIds: ids.length }
  }

  const pages: FlowHighlightPage[] = []
  for (let offset = 0, pIdx = 0; offset < ids.length; offset += MAX_IDS, pIdx++) {
    const pageIds = ids.slice(offset, offset + MAX_IDS)
    if (pageIds.length === 1) {
      const single = located.get(pageIds[0])
      pages.push({
        pageIndex: pIdx,
        nodes: single ? [single] : [],
        edges: [],
        note: null
      })
      continue
    }

    const nodes = new Map<string, GraphNode>()
    for (const id of pageIds) {
      const n = located.get(id)
      if (n) nodes.set(id, n)
    }
    const edges = new Map<number, GraphEdge>()
    const included: string[] = [pageIds[0]]
    let missing = 0

    for (const id of pageIds.slice(1)) {
      checkAborted(signal)
      // Nút liền trước trước, rồi mọi nút đã có: một cặp không nối được không làm mất đường khác.
      let linked = false
      for (const anchor of [included[included.length - 1], ...included.slice(0, -1)]) {
        checkAborted(signal)
        const result = await deps.paths(projectId, [anchor, id])
        checkAborted(signal)
        const disallowed = new Set<string>()
        for (const n of result.nodes) {
          if (allowNode && !allowNode(n)) disallowed.add(n.id)
          else nodes.set(n.id, n)
        }
        if (disallowed.size === 0) {
          for (const e of result.edges) edges.set(e.id, e)
          if (result.unconnected.length === 0) {
            linked = true
            break
          }
        } else {
          for (const e of result.edges) {
            if (!disallowed.has(e.source) && !disallowed.has(e.target)) {
              edges.set(e.id, e)
            }
          }
        }
      }
      if (!linked) missing++
      included.push(id)
    }

    const list = [...nodes.values()]
    pages.push({
      pageIndex: pIdx,
      nodes: list,
      edges: [...edges.values()],
      note: missing === 0 ? null : vi.path.partial(list.length, missing)
    })
  }

  const pageIndex = Math.max(0, Math.min(options?.pageIndex ?? 0, pages.length - 1))
  const active = pages[pageIndex]
  return {
    nodes: active.nodes,
    edges: active.edges,
    note: active.note,
    pages,
    pageIndex,
    totalIds: ids.length
  }
}
