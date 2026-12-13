import type { DbRelation, DbTable } from '@nexgraph/contracts/db-types'
import { relationalLabel } from './relationalSchema'

/**
 * Thống kê lược đồ: số liệu tổng quan và vài bảng xếp hạng để thấy ngay bảng nào "to", bảng nào là trung tâm, bảng nào đứng riêng.
 * Tính trên bảng và quan hệ đang lọc (cùng phạm vi với các góc nhìn khác), nên "đứng riêng" nghĩa là không nối với bảng nào
 * TRONG PHẠM VI đang xem; lọc hẹp có thể làm một bảng trông đứng riêng dù ở lược đồ đầy đủ nó có quan hệ.
 */

/** Số bảng tối đa trên mỗi bảng xếp hạng. */
export const STATS_TOP_N = 10

export interface StatsRow {
  tableId: string
  label: string
  value: number
}

export interface StatsRanking {
  /** Tối đa `STATS_TOP_N` dòng, giá trị giảm dần rồi theo tên. */
  rows: StatsRow[]
  /** Số bảng có giá trị lớn hơn 0 trước khi cắt; lớn hơn `rows.length` thì còn bảng bị ẩn. */
  total: number
}

export interface StatsList {
  rows: StatsRow[]
  total: number
}

export interface DbStatsSummary {
  tables: number
  views: number
  columns: number
  foreignKeys: number
  /** Số cột trung bình mỗi bảng (không tính view), làm tròn 1 chữ số; 0 khi không có bảng. */
  avgColumns: number
  withoutPk: number
  standalone: number
}

export interface DbStats {
  summary: DbStatsSummary
  mostColumns: StatsRanking
  /** Số bảng KHÁC trỏ khoá ngoại tới bảng này (fan-in). */
  mostReferenced: StatsRanking
  /** Số bảng KHÁC mà bảng này trỏ khoá ngoại tới (fan-out). */
  mostReferencing: StatsRanking
  /** Bảng không có khoá ngoại đi hay đến với bảng khác (tự tham chiếu không tính). */
  standalone: StatsList
  withoutPk: StatsList
}

function byValueThenLabel(a: StatsRow, b: StatsRow): number {
  return b.value - a.value || a.label.localeCompare(b.label) || a.tableId.localeCompare(b.tableId)
}

function ranking(rows: StatsRow[]): StatsRanking {
  const positive = rows.filter((row) => row.value > 0).sort(byValueThenLabel)
  return { rows: positive.slice(0, STATS_TOP_N), total: positive.length }
}

function list(rows: StatsRow[]): StatsList {
  const sorted = [...rows].sort((a, b) => a.label.localeCompare(b.label) || a.tableId.localeCompare(b.tableId))
  return { rows: sorted.slice(0, STATS_TOP_N), total: sorted.length }
}

export function buildDbStats(tables: readonly DbTable[], relations: readonly DbRelation[]): DbStats {
  const isView = (t: DbTable) => t.kind === 'view'
  const baseTables = tables.filter((t) => !isView(t))
  const known = new Set(tables.map((t) => t.id))

  // Quan hệ giữa hai bảng khác nhau và cùng nằm trong phạm vi; đếm theo bảng chứ không theo cột (khoá ngoại ghép chỉ tính một lần).
  const referencedBy = new Map<string, Set<string>>()
  const referencing = new Map<string, Set<string>>()
  for (const rel of relations) {
    const from = rel.source_table_id
    const to = rel.target_table_id
    if (from === to || !known.has(from) || !known.has(to)) continue
    if (!referencing.has(from)) referencing.set(from, new Set())
    referencing.get(from)?.add(to)
    if (!referencedBy.has(to)) referencedBy.set(to, new Set())
    referencedBy.get(to)?.add(from)
  }

  const row = (table: DbTable, value: number): StatsRow => ({ tableId: table.id, label: relationalLabel(table), value })
  const standalone = baseTables.filter((t) => !referencing.has(t.id) && !referencedBy.has(t.id))
  const withoutPk = baseTables.filter((t) => !t.columns.some((col) => col.is_pk))
  const columnTotal = tables.reduce((sum, t) => sum + t.columns.length, 0)
  const baseColumns = baseTables.reduce((sum, t) => sum + t.columns.length, 0)

  return {
    summary: {
      tables: baseTables.length,
      views: tables.length - baseTables.length,
      columns: columnTotal,
      foreignKeys: relations.filter((rel) => known.has(rel.source_table_id) && known.has(rel.target_table_id)).length,
      avgColumns: baseTables.length === 0 ? 0 : Math.round((baseColumns / baseTables.length) * 10) / 10,
      withoutPk: withoutPk.length,
      standalone: standalone.length
    },
    mostColumns: ranking(baseTables.map((t) => row(t, t.columns.length))),
    mostReferenced: ranking(baseTables.map((t) => row(t, referencedBy.get(t.id)?.size ?? 0))),
    mostReferencing: ranking(baseTables.map((t) => row(t, referencing.get(t.id)?.size ?? 0))),
    standalone: list(standalone.map((t) => row(t, 0))),
    withoutPk: list(withoutPk.map((t) => row(t, 0)))
  }
}
