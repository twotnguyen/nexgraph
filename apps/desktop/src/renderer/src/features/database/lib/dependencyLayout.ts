import type { Edge, Node } from '@xyflow/react'
import type { DbDependencyEdge, DbDependencyTable } from '@nexgraph/contracts/db-types'

/**
 * Bố cục "Phụ thuộc và thứ tự": mỗi hạng một dải nằm ngang, hạng 0 (tạo trước) ở trên cùng, đúng thứ tự engine tính.
 * Tự dựng thay vì dùng ELK vì ELK có thể đẩy bảng sang hạng khác với hạng đã tính (và hạng chính là nội dung của sơ đồ);
 * thứ tự trong dải xếp theo trung bình vị trí các bảng cha để giảm đường chéo nhau (một lượt Sugiyama đơn giản).
 */
export const DEP_NODE_W = 176
export const DEP_NODE_H = 40
export const DEP_MAX_PER_LINE = 8
/** Bề rộng cột nhãn "Hạng N" bên trái. */
export const DEP_GUTTER = 104
const GAP_X = 24
/**
 * Khe giữa hai bảng đứng cạnh nhau trong cùng một vòng khoá ngoại. Hai đường ngược chiều nối thẳng hai mặt đối diện nên cần
 * đủ chỗ cho hai đầu mũi tên và nhãn `CYCLE` (khe 24px làm hai mũi tên chạm nhau).
 */
export const DEP_CYCLE_GAP_X = 72
const LINE_GAP = 16
const BAND_GAP = 56
const BAND_PAD = 14

export interface DepBox {
  x: number
  y: number
  width: number
  height: number
}

export interface DepBand {
  rank: number
  /** Khung dải (đã gồm phần đệm). */
  x: number
  y: number
  width: number
  height: number
  ids: string[]
}

export interface DependencyLayout {
  boxes: Record<string, DepBox>
  bands: DepBand[]
  width: number
  height: number
}

type LayoutTable = Pick<DbDependencyTable, 'id' | 'rank' | 'label'> & Partial<Pick<DbDependencyTable, 'cycle'>>
type LayoutEdge = Pick<DbDependencyEdge, 'from' | 'to'>

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

export function layoutDependency(
  tables: readonly LayoutTable[],
  edges: readonly LayoutEdge[],
  perLine: number = DEP_MAX_PER_LINE
): DependencyLayout {
  const byRank = new Map<number, LayoutTable[]>()
  for (const table of tables) {
    const list = byRank.get(table.rank)
    if (list) list.push(table)
    else byRank.set(table.rank, [table])
  }
  const ranks = [...byRank.keys()].sort((a, b) => a - b)

  const parents = new Map<string, string[]>()
  for (const edge of edges) {
    if (edge.from === edge.to) continue
    const list = parents.get(edge.from)
    if (list) list.push(edge.to)
    else parents.set(edge.from, [edge.to])
  }

  const gapBetween = (a: LayoutTable, b: LayoutTable) => (a.cycle != null && a.cycle === b.cycle ? DEP_CYCLE_GAP_X : GAP_X)
  const lineWidthOf = (line: readonly LayoutTable[]) =>
    line.reduce((sum, table, i) => sum + DEP_NODE_W + (i > 0 ? gapBetween(line[i - 1], table) : 0), 0)
  // Cận trên bề rộng một dòng của hạng (tính trước khi sắp thứ tự để chọn được độ rộng chung): mọi cặp cùng vòng đứng kề nhau.
  const widestBound = (members: readonly LayoutTable[]) => {
    const n = Math.min(members.length, perLine)
    if (n === 0) return 0
    const inCycle = members.filter((m) => m.cycle != null)
    const pairs = inCycle.length - new Set(inCycle.map((m) => m.cycle)).size
    return n * DEP_NODE_W + (n - 1) * GAP_X + (DEP_CYCLE_GAP_X - GAP_X) * Math.min(pairs, n - 1)
  }
  const widest = Math.max(0, ...ranks.map((r) => widestBound(byRank.get(r) ?? [])))

  const boxes: Record<string, DepBox> = {}
  const centerX: Record<string, number> = {}
  const bands: DepBand[] = []
  let y = BAND_PAD

  for (const rank of ranks) {
    const members = byRank.get(rank) ?? []
    const barycenter = (id: string): number => {
      const known = (parents.get(id) ?? []).filter((p) => p in centerX).map((p) => centerX[p])
      return known.length === 0 ? Number.POSITIVE_INFINITY : known.reduce((sum, x) => sum + x, 0) / known.length
    }
    const keyed = members.map((t) => ({ t, key: barycenter(t.id) }))
    // Các bảng cùng một vòng phải đứng kề nhau (đường nối vòng đi thẳng qua mặt bên): cả nhóm lấy vị trí của thành viên sớm nhất.
    const groupKey = new Map<number, number>()
    for (const k of keyed) {
      if (k.t.cycle != null) groupKey.set(k.t.cycle, Math.min(groupKey.get(k.t.cycle) ?? Number.POSITIVE_INFINITY, k.key))
    }
    const slot = (k: { t: LayoutTable; key: number }) => (k.t.cycle != null ? (groupKey.get(k.t.cycle) ?? k.key) : k.key)
    keyed.sort((a, b) => {
      const sa = slot(a)
      const sb = slot(b)
      if (sa !== sb) return sa < sb ? -1 : 1
      const ca = a.t.cycle ?? -1
      const cb = b.t.cycle ?? -1
      if (ca !== cb) return ca - cb
      if (a.key !== b.key) return a.key < b.key ? -1 : 1
      return a.t.label.toLowerCase().localeCompare(b.t.label.toLowerCase()) || (a.t.id < b.t.id ? -1 : 1)
    })

    const lines = chunk(
      keyed.map((k) => k.t),
      perLine
    )
    const bandTop = y - BAND_PAD
    lines.forEach((line, li) => {
      let x = DEP_GUTTER + (widest - lineWidthOf(line)) / 2
      const lineY = y + li * (DEP_NODE_H + LINE_GAP)
      line.forEach((t, i) => {
        if (i > 0) x += gapBetween(line[i - 1], t)
        boxes[t.id] = { x, y: lineY, width: DEP_NODE_W, height: DEP_NODE_H }
        centerX[t.id] = x + DEP_NODE_W / 2
        x += DEP_NODE_W
      })
    })
    const bandHeight = lines.length * DEP_NODE_H + (lines.length - 1) * LINE_GAP + 2 * BAND_PAD
    bands.push({
      rank,
      x: 0,
      y: bandTop,
      width: DEP_GUTTER + widest + 24,
      height: bandHeight,
      ids: lines.flat().map((t) => t.id)
    })
    y = bandTop + bandHeight + BAND_GAP + BAND_PAD
  }

  return { boxes, bands, width: DEP_GUTTER + widest + 24, height: Math.max(0, y - BAND_GAP - BAND_PAD) }
}

export type DepSourceHandle = 'st' | 'sb' | 'sl' | 'sr'
export type DepTargetHandle = 'tt' | 'tb' | 'tl' | 'tr'

/**
 * Chọn điểm nối theo vị trí: bảng con nằm dưới bảng cha thì đi từ đỉnh bảng con lên đáy bảng cha (hướng thường gặp);
 * ngược lại (chỉ xảy ra với vòng khoá ngoại, cùng hạng nhưng khác dòng) đi xuống; cùng dòng thì nối cạnh bên, trừ khi hai bảng
 * không kề nhau (vòng từ ba bảng): đi vòng phía trên để đường không cắt qua bảng ở giữa.
 */
export function pickDepHandles(child: DepBox, parent: DepBox): { sourceHandle: DepSourceHandle; targetHandle: DepTargetHandle } {
  if (child.y >= parent.y + parent.height) return { sourceHandle: 'st', targetHandle: 'tb' }
  if (parent.y >= child.y + child.height) return { sourceHandle: 'sb', targetHandle: 'tt' }
  const childLeft = child.x + child.width <= parent.x
  const gap = childLeft ? parent.x - (child.x + child.width) : child.x - (parent.x + parent.width)
  if (gap > DEP_CYCLE_GAP_X) return { sourceHandle: 'st', targetHandle: 'tt' }
  return childLeft ? { sourceHandle: 'sr', targetHandle: 'tl' } : { sourceHandle: 'sl', targetHandle: 'tr' }
}

export interface DepNodeData extends Record<string, unknown> {
  table: DbDependencyTable
  selected: boolean
}

export interface DepEdgeData extends Record<string, unknown> {
  edge: DbDependencyEdge
  highlighted: boolean
  fromLabel: string
  toLabel: string
}

export interface DepBandData extends Record<string, unknown> {
  rank: number
  count: number
}

export function buildDependencyFlow(params: {
  tables: readonly DbDependencyTable[]
  edges: readonly DbDependencyEdge[]
  layout: DependencyLayout
  selectedId: string | null
}): { nodes: Node[]; edges: Edge[] } {
  const { tables, edges, layout, selectedId } = params
  const nodes: Node[] = layout.bands.map((band) => ({
    id: `band:${band.rank}`,
    type: 'depBand',
    position: { x: band.x, y: band.y },
    width: band.width,
    height: band.height,
    data: { rank: band.rank, count: band.ids.length } satisfies DepBandData,
    draggable: false,
    selectable: false,
    focusable: false,
    zIndex: 0
  }))
  for (const table of tables) {
    const box = layout.boxes[table.id]
    if (!box) continue
    nodes.push({
      id: table.id,
      type: 'depTable',
      position: { x: box.x, y: box.y },
      width: box.width,
      height: box.height,
      data: { table, selected: table.id === selectedId } satisfies DepNodeData,
      zIndex: 10
    })
  }
  const labels = new Map(tables.map((t) => [t.id, t.label]))
  const flowEdges: Edge[] = []
  for (const edge of edges) {
    const child = layout.boxes[edge.from]
    const parent = layout.boxes[edge.to]
    if (!child || !parent) continue
    const data: DepEdgeData = {
      edge,
      highlighted: selectedId !== null && (edge.from === selectedId || edge.to === selectedId),
      fromLabel: labels.get(edge.from) ?? edge.from,
      toLabel: labels.get(edge.to) ?? edge.to
    }
    flowEdges.push({ id: edge.id, type: 'depEdge', source: edge.from, target: edge.to, ...pickDepHandles(child, parent), data })
  }
  return { nodes, edges: flowEdges }
}
