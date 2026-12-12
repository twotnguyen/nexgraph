import type { DbDependencyEdge, DbDependencyOrder, DbDependencyTable } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'
import { displayTableName } from './cascadeTree'

/** Giới hạn chế độ khám phá (kế hoạch mục 3.4): vượt thì chỉ vẽ tập con để không treo giao diện. */
export const DEPENDENCY_TABLE_CAP = 150

export interface DependencyViewOptions {
  schemaFilter: string | null
  query: string
  selectedId: string | null
  cap?: number
}

export interface DependencyView {
  tables: DbDependencyTable[]
  edges: DbDependencyEdge[]
  /** Số bảng thoả bộ lọc trước khi áp giới hạn. */
  total: number
  /** Số bảng bị ẩn vì vượt giới hạn. */
  hidden: number
}

function matchesQuery(table: DbDependencyTable, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  return table.full_name.toLowerCase().includes(q) || table.label.toLowerCase().includes(q) || table.schema.toLowerCase().includes(q)
}

function adjacencyOf(tables: readonly DbDependencyTable[], edges: readonly DbDependencyEdge[]): Map<string, Set<string>> {
  const adjacency = new Map<string, Set<string>>(tables.map((t) => [t.id, new Set<string>()]))
  for (const edge of edges) {
    adjacency.get(edge.from)?.add(edge.to)
    adjacency.get(edge.to)?.add(edge.from)
  }
  return adjacency
}

/**
 * Chọn tối đa `cap` bảng: có bảng đang chọn thì lấy lân cận của nó theo chiều rộng (một vùng liền mạch, cả phía cha lẫn phía con),
 * phần còn thiếu và trường hợp chưa chọn thì lấy theo `fan_in` giảm dần (bảng "trung tâm" trước).
 */
function capTables(
  tables: readonly DbDependencyTable[],
  edges: readonly DbDependencyEdge[],
  selectedId: string | null,
  cap: number
): DbDependencyTable[] {
  if (tables.length <= cap) return [...tables]
  const adjacency = adjacencyOf(tables, edges)
  const chosen = new Set<string>()
  if (selectedId && adjacency.has(selectedId)) {
    const queue = [selectedId]
    chosen.add(selectedId)
    for (let head = 0; head < queue.length && chosen.size < cap; head += 1) {
      for (const next of adjacency.get(queue[head]) ?? []) {
        if (chosen.size >= cap) break
        if (!chosen.has(next)) {
          chosen.add(next)
          queue.push(next)
        }
      }
    }
  }
  if (chosen.size < cap) {
    const ranked = tables.filter((t) => !chosen.has(t.id)).sort((a, b) => b.fan_in - a.fan_in || a.label.localeCompare(b.label))
    for (const table of ranked) {
      if (chosen.size >= cap) break
      chosen.add(table.id)
    }
  }
  return tables.filter((t) => chosen.has(t.id))
}

/**
 * Áp lọc schema + từ khoá của thanh công cụ rồi giới hạn số bảng; cạnh chỉ giữ khi cả hai đầu còn hiện.
 * **Hạng giữ nguyên theo toàn lược đồ** (không tính lại trên tập đã lọc): lọc chỉ che bớt bảng, không đổi thứ tự tạo.
 */
export function filterDependencyOrder(order: DbDependencyOrder, options: DependencyViewOptions): DependencyView {
  const cap = options.cap ?? DEPENDENCY_TABLE_CAP
  const matched = order.tables.filter((t) => (!options.schemaFilter || t.schema === options.schemaFilter) && matchesQuery(t, options.query))
  const matchedIds = new Set(matched.map((t) => t.id))
  const inScope = order.edges.filter((e) => matchedIds.has(e.from) && matchedIds.has(e.to))
  const shown = capTables(matched, inScope, options.selectedId, cap)
  const shownIds = new Set(shown.map((t) => t.id))
  return {
    tables: shown,
    edges: inScope.filter((e) => shownIds.has(e.from) && shownIds.has(e.to)),
    total: matched.length,
    hidden: matched.length - shown.length
  }
}

/** Danh sách đánh số để dán vào báo cáo; có vòng khoá ngoại thì thêm lưu ý cách tạo bảng. */
export function dependencyOrderToText(order: DbDependencyOrder, kind: 'create' | 'drop'): string {
  const names = new Map(order.tables.map((t) => [t.id, displayTableName(t.full_name)]))
  const ids = kind === 'create' ? order.create_order : order.drop_order
  const lines = [kind === 'create' ? tr('Thứ tự tạo bảng (bảng cha trước)') : tr('Thứ tự xoá bảng (bảng con trước)')]
  ids.forEach((id, index) => lines.push(`${index + 1}. ${names.get(id) ?? id}`))
  for (const cycle of order.cycles) {
    const members = cycle.map((id) => names.get(id) ?? id)
    lines.push(
      tr('Vòng khoá ngoại: {tables}. Hãy tạo bảng trước rồi thêm ràng buộc khoá ngoại bằng ALTER TABLE.', {
        tables: [...members, members[0]].join(' → ')
      })
    )
  }
  return lines.join('\n')
}
