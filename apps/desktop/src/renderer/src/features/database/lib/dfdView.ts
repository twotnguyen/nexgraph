import type { DbDfd, DbDfdDirection, DbDfdEntry, DbDfdExternal, DbDfdFlow, DbDfdProcess, DbFlowTable } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'
import { displayTableName } from './cascadeTree'

/** Giới hạn chế độ khám phá (kế hoạch mục 3.4, khoảng trống ghi ở 10.11): 12 tiến trình × 24 kho, chọn theo số luồng. */
export const DFD_PROCESS_CAP = 12
export const DFD_STORE_CAP = 24
/** Mức 2 chia một tiến trình thành các điểm vào; người dùng vào đây để thấy đủ điểm vào nên giới hạn rộng hơn mức 1. */
export const DFD_ENTRY_CAP = 30

export interface DfdViewOptions {
  /** Id các bảng còn lại sau bộ lọc tìm kiếm và schema của thanh công cụ. */
  visibleTableIds: ReadonlySet<string>
  processCap?: number
  storeCap?: number
}

export interface DfdView {
  externals: DbDfdExternal[]
  processes: DbDfdProcess[]
  stores: DbFlowTable[]
  entries: DbDfdEntry[]
  edges: DbDfdFlow[]
  /** Số tiến trình/kho thoả bộ lọc trước khi áp giới hạn. */
  processesTotal: number
  storesTotal: number
  /** Giới hạn đã áp (mức 2 rộng hơn mức 1), để giao diện biết khi nào cần báo "còn ẩn". */
  processCap: number
  storeCap: number
  /** Số bảng thật của dự án: mức 0 gom cả CSDL vào một kho nên nhãn kho cần con số này. */
  tableCount: number
}

/** Kho "cả cơ sở dữ liệu" của DFD mức 0: không phải một bảng cụ thể nên không mở được Inspector. */
export function isDatabaseStore(store: DbFlowTable): boolean {
  return store.kind === 'database'
}

/** Tên hiển thị của kho: tên bảng, hoặc "Cơ sở dữ liệu (N bảng)" cho kho gom ở mức 0. */
export function storeTitle(store: DbFlowTable, tableCount: number): string {
  return isDatabaseStore(store) ? tr('Cơ sở dữ liệu ({count} bảng)', { count: tableCount }) : displayTableName(store.full_name)
}

/** Tên hiển thị của tiến trình: tiến trình ở gốc dự án có nhãn rỗng nên nói thẳng thay vì để ô trống. */
export function processTitle(process: Pick<DbDfdProcess, 'label' | 'source'>): string {
  if (process.source === 'system') return tr('Hệ thống')
  return process.label || tr('(gốc dự án)')
}

/** Nguồn của tên tiến trình, để người xem biết đó là khối kiến trúc hay chỉ là thư mục. */
export function processSourceLabel(source: DbDfdProcess['source']): string {
  if (source === 'module') return tr('module tính năng')
  if (source === 'block') return tr('khối kiến trúc')
  if (source === 'directory') return tr('thư mục')
  if (source === 'system') return tr('toàn hệ thống')
  if (source === 'entry') return tr('điểm vào')
  return tr('gốc dự án')
}

/**
 * Chọn phần DFD để vẽ. Bộ lọc bảng của thanh công cụ cắt kho trước; tiến trình không còn nối tới kho nào thì bỏ; rồi giữ
 * `processCap` tiến trình đông luồng nhất và `storeCap` kho có nhiều luồng nhất với chúng. Kho xếp theo trọng tâm các tiến trình
 * nối với nó để các đường nối ít cắt nhau; thứ tự ổn định giữa các lần vẽ. Mức 0 chỉ có một kho "cả CSDL" nên không lọc theo bảng.
 */
export function buildDfdView(dfd: DbDfd, options: DfdViewOptions): DfdView {
  const processCap = options.processCap ?? (dfd.level === 2 ? DFD_ENTRY_CAP : DFD_PROCESS_CAP)
  const storeCap = options.storeCap ?? DFD_STORE_CAP
  const visibleStores = new Set(dfd.stores.filter((s) => dfd.level === 0 || options.visibleTableIds.has(s.id)).map((s) => s.id))
  const visibleEdges = dfd.flows.filter((e) => visibleStores.has(e.store))
  const touched = new Set(visibleEdges.map((e) => e.process))
  const eligible = dfd.processes.filter((p) => touched.has(p.id))
  const processes = eligible.slice(0, processCap)
  const processIds = new Set(processes.map((p) => p.id))
  const keptEdges = visibleEdges.filter((e) => processIds.has(e.process))

  const weight = new Map<string, number>()
  for (const e of keptEdges) weight.set(e.store, (weight.get(e.store) ?? 0) + e.flows)
  const storeOrder = new Map(dfd.stores.map((s, i) => [s.id, i]))
  const topStores = [...weight.keys()]
    .sort((a, b) => (weight.get(b) ?? 0) - (weight.get(a) ?? 0) || (storeOrder.get(a) ?? 0) - (storeOrder.get(b) ?? 0))
    .slice(0, storeCap)
  const storeIds = new Set(topStores)
  const edges = keptEdges.filter((e) => storeIds.has(e.store))

  const processIndex = new Map(processes.map((p, i) => [p.id, i]))
  const centre = (storeId: string): number => {
    const linked = edges.filter((e) => e.store === storeId)
    return linked.reduce((sum, e) => sum + (processIndex.get(e.process) ?? 0), 0) / Math.max(1, linked.length)
  }
  const storesById = new Map(dfd.stores.map((s) => [s.id, s]))
  const stores = topStores
    .map((id) => ({ id, c: centre(id) }))
    .sort((a, b) => a.c - b.c || (storeOrder.get(a.id) ?? 0) - (storeOrder.get(b.id) ?? 0))
    .flatMap((s) => {
      const store = storesById.get(s.id)
      return store ? [store] : []
    })
  const entries = dfd.entries.filter((e) => processIds.has(e.to))
  const usedExternals = new Set(entries.map((e) => e.from))
  return {
    externals: dfd.externals.filter((e) => usedExternals.has(e.id)),
    processes,
    stores,
    entries,
    edges,
    processesTotal: eligible.length,
    storesTotal: new Set(visibleEdges.map((e) => e.store)).size,
    processCap,
    storeCap,
    tableCount: dfd.stats.stores
  }
}

/** Chữ trên đường nối: thao tác (C/R/U/D) hoặc "DDL" cho di trú; "~" khi chỉ khớp theo tên. */
export function edgeLabelText(edge: DbDfdFlow): string {
  const base = edge.direction === 'migrate' ? 'DDL' : edge.ops.join(' ')
  return edge.weak ? `${base} ~` : base
}

/** Mũi tên chạy từ kho tới tiến trình khi đọc; từ tiến trình tới kho khi ghi hoặc di trú. */
export function edgeRuns(direction: DbDfdDirection): 'store-to-process' | 'process-to-store' {
  return direction === 'read' ? 'store-to-process' : 'process-to-store'
}

// ── Bố cục ba cột: tác nhân | tiến trình | kho dữ liệu ──

export const DFD_EXTERNAL_BOX = { w: 168, h: 44 }
export const DFD_PROCESS_BOX = { w: 200, h: 54 }
export const DFD_STORE_BOX = { w: 188, h: 34 }
export const DFD_COLUMN_GAP = 104
/** Hành lang tiến trình ↔ kho rộng hơn cột tác nhân để nhãn CRUD rải đều theo nhiều làn, không dồn chồng lên nhau. */
export const DFD_FLOW_GAP = 240
export const DFD_PROCESS_GAP = 22
export const DFD_STORE_GAP = 18
export const DFD_PADDING = 28
export const DFD_EDGE_LABEL_HEIGHT = 16

const LABEL_CHAR_W = 6.4
const LABEL_PAD_X = 10
const LABEL_MIN_W = 20
const LABEL_MARGIN = 3
const ENDPOINT_CLEARANCE = 14
const STORE_LANES = [0.5, 0.34, 0.66, 0.24, 0.76] as const
const CANDIDATE_TS = Array.from({ length: 21 }, (_, i) => Number((0.1 + i * 0.04).toFixed(2)))

export interface DfdBox<T> {
  item: T
  x: number
  y: number
  w: number
  h: number
}

export interface DfdEdgeGeom {
  edge: DbDfdFlow
  /** Đường cong Bézier đã đặt chiều theo hướng mũi tên (mũi tên luôn ở cuối đường). */
  path: string
  labelX: number
  labelY: number
  labelW: number
  labelH: number
}

export interface DfdEntryGeom {
  entry: DbDfdEntry
  path: string
}

export interface DfdLayout {
  width: number
  height: number
  externals: DfdBox<DbDfdExternal>[]
  processes: DfdBox<DbDfdProcess>[]
  stores: DfdBox<DbFlowTable>[]
  edges: DfdEdgeGeom[]
  entries: DfdEntryGeom[]
}

function column<T>(items: readonly T[], x: number, box: { w: number; h: number }, gap: number, top: number): DfdBox<T>[] {
  return items.map((item, i) => ({ item, x, y: top + i * (box.h + gap), w: box.w, h: box.h }))
}

function stackHeight(count: number, box: { h: number }, gap: number): number {
  return count === 0 ? 0 : count * box.h + (count - 1) * gap
}

function cubic(t: number, a: number, b: number, c: number, d: number): number {
  const u = 1 - t
  return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d
}

function edgeLabelWidth(text: string): number {
  return Math.max(LABEL_MIN_W, Math.ceil(text.length * LABEL_CHAR_W) + LABEL_PAD_X)
}

interface LabelRect {
  left: number
  right: number
  top: number
  bottom: number
}

function labelRect(cx: number, cy: number, w: number, h: number, pad = LABEL_MARGIN): LabelRect {
  return {
    left: cx - w / 2 - pad,
    right: cx + w / 2 + pad,
    top: cy - h / 2 - pad,
    bottom: cy + h / 2 + pad
  }
}

function overlapArea(a: LabelRect, b: LabelRect): number {
  const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left)
  if (ox <= 0) return 0
  const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
  return oy > 0 ? ox * oy : 0
}

interface EdgeCurve {
  index: number
  edge: DbDfdFlow
  pairKey: string
  pairSize: number
  slot: number
  px: number
  py: number
  sx: number
  sy: number
  c1x: number
  c1y: number
  c2x: number
  c2y: number
  path: string
  labelW: number
  labelH: number
  tPref: number
}

function hitsSiblingCurve(rect: LabelRect, t: number, siblings: readonly EdgeCurve[]): number {
  let hits = 0
  for (const sib of siblings) {
    for (const dt of [-0.12, -0.06, 0, 0.06, 0.12]) {
      const ts = Math.max(0, Math.min(1, t + dt))
      const sx = cubic(ts, sib.px, sib.c1x, sib.c2x, sib.sx)
      const sy = cubic(ts, sib.py, sib.c1y, sib.c2y, sib.sy)
      if (sx >= rect.left && sx <= rect.right && sy >= rect.top && sy <= rect.bottom) {
        hits += 1
        break
      }
    }
  }
  return hits
}

export function layoutDfd(view: DfdView): DfdLayout {
  const xExternal = DFD_PADDING
  const xProcess = xExternal + DFD_EXTERNAL_BOX.w + DFD_COLUMN_GAP
  const xStore = xProcess + DFD_PROCESS_BOX.w + DFD_FLOW_GAP
  const heights = [
    stackHeight(view.externals.length, DFD_EXTERNAL_BOX, DFD_PROCESS_GAP),
    stackHeight(view.processes.length, DFD_PROCESS_BOX, DFD_PROCESS_GAP),
    stackHeight(view.stores.length, DFD_STORE_BOX, DFD_STORE_GAP)
  ]
  const inner = Math.max(...heights, DFD_PROCESS_BOX.h)
  const totalHeight = inner + DFD_PADDING * 2
  const centred = (count: number, h: number, gap: number) => DFD_PADDING + (inner - stackHeight(count, { h }, gap)) / 2
  const externals = column(view.externals, xExternal, DFD_EXTERNAL_BOX, DFD_PROCESS_GAP, centred(view.externals.length, DFD_EXTERNAL_BOX.h, DFD_PROCESS_GAP))
  const processes = column(view.processes, xProcess, DFD_PROCESS_BOX, DFD_PROCESS_GAP, centred(view.processes.length, DFD_PROCESS_BOX.h, DFD_PROCESS_GAP))
  const stores = column(view.stores, xStore, DFD_STORE_BOX, DFD_STORE_GAP, centred(view.stores.length, DFD_STORE_BOX.h, DFD_STORE_GAP))
  const processBox = new Map(processes.map((b) => [b.item.id, b]))
  const storeBox = new Map(stores.map((b) => [b.item.id, b]))
  const externalBox = new Map(externals.map((b) => [b.item.id, b]))

  // Một cặp tiến trình–kho có thể vừa đọc vừa ghi: tách đường song song và uốn cong ra ngoài để mũi tên và nhãn không cắt nhau.
  const pairCount = new Map<string, number>()
  for (const e of view.edges) pairCount.set(`${e.process}|${e.store}`, (pairCount.get(`${e.process}|${e.store}`) ?? 0) + 1)
  const pairSeen = new Map<string, number>()

  // Đánh số thứ tự cạnh đi vào từng kho (theo vị trí tiến trình từ trên xuống) để rải làn ngang ổn định.
  const storeEdgeRanks = new Map<number, number>()
  const byStore = new Map<string, { index: number; procY: number; pairKey: string; flatPair: boolean }[]>()
  view.edges.forEach((edge, index) => {
    const p = processBox.get(edge.process)
    const s = storeBox.get(edge.store)
    if (!p || !s) return
    const pairKey = `${edge.process}|${edge.store}`
    const flatPair = (pairCount.get(pairKey) ?? 1) > 1 && Math.abs(s.y + s.h / 2 - (p.y + p.h / 2)) <= 12
    const list = byStore.get(edge.store) ?? []
    list.push({ index, procY: p.y + p.h / 2, pairKey, flatPair })
    byStore.set(edge.store, list)
  })
  for (const items of byStore.values()) {
    items.sort((a, b) => a.procY - b.procY || a.index - b.index)
    const flatRank = new Map<string, number>()
    let nextRank = 0
    for (const item of items) {
      if (item.flatPair) {
        let r = flatRank.get(item.pairKey)
        if (r === undefined) {
          r = nextRank++
          flatRank.set(item.pairKey, r)
        }
        storeEdgeRanks.set(item.index, r)
      } else {
        storeEdgeRanks.set(item.index, nextRank++)
      }
    }
  }

  const singlePairDiagram = view.processes.length === 1 && view.stores.length === 1
  const curves: EdgeCurve[] = []
  const pairCurves = new Map<string, EdgeCurve[]>()

  view.edges.forEach((edge, index) => {
    const p = processBox.get(edge.process)
    const s = storeBox.get(edge.store)
    if (!p || !s) return
    const pairKey = `${edge.process}|${edge.store}`
    const pairSize = pairCount.get(pairKey) ?? 1
    const k = pairSeen.get(pairKey) ?? 0
    pairSeen.set(pairKey, k + 1)
    const slot = pairSize === 1 ? 0 : k - (pairSize - 1) / 2
    const pairStep = pairSize === 2 ? 16 : 11
    const offset = pairSize === 1 ? 0 : slot * pairStep
    const bow = pairSize === 1 ? 0 : slot * (pairSize === 2 ? 24 : 18)
    const px = p.x + p.w
    const py = p.y + p.h / 2 + offset
    const sx = s.x
    const sy = s.y + s.h / 2 + offset
    const reach = (sx - px) * 0.5
    const c1x = px + reach
    const c2x = sx - reach
    const c1y = py + bow
    const c2y = sy + bow
    const forward = `M ${px} ${py} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${sx} ${sy}`
    const backward = `M ${sx} ${sy} C ${c2x} ${c2y}, ${c1x} ${c1y}, ${px} ${py}`
    const labelW = edgeLabelWidth(edgeLabelText(edge))
    const labelH = DFD_EDGE_LABEL_HEIGHT
    const rank = storeEdgeRanks.get(index) ?? 0
    const tPref = singlePairDiagram ? 0.5 : STORE_LANES[rank % STORE_LANES.length]
    const curve: EdgeCurve = {
      index,
      edge,
      pairKey,
      pairSize,
      slot,
      px,
      py,
      sx,
      sy,
      c1x,
      c1y,
      c2x,
      c2y,
      path: edgeRuns(edge.direction) === 'process-to-store' ? forward : backward,
      labelW,
      labelH,
      tPref
    }
    curves.push(curve)
    const group = pairCurves.get(pairKey) ?? []
    group.push(curve)
    pairCurves.set(pairKey, group)
  })

  // Đặt nhãn lớn và cặp song song trước, tránh chồng chéo 2D với mọi nhãn đã đặt và không cắt qua đường song song cùng cặp.
  const order = [...curves].sort((a, b) => b.pairSize - a.pairSize || b.labelW - a.labelW || a.index - b.index)
  const placed: LabelRect[] = []
  const resolved = new Map<number, { labelX: number; labelY: number }>()

  for (const c of order) {
    const isFlatParallel = c.pairSize > 1 && c.slot !== 0 && Math.abs(c.sy - c.py) <= 12
    const baseDy = isFlatParallel ? (c.slot < 0 ? -11 : 11) : 0
    const dyOptions =
      c.pairSize > 1 && c.slot < 0
        ? isFlatParallel
          ? [-11, -15, -20, 0]
          : [0, -10, -16, -22]
        : c.pairSize > 1 && c.slot > 0
          ? isFlatParallel
            ? [11, 15, 20, 0]
            : [0, 10, 16, 22]
          : [0, -10, 10, -18, 18, -26, 26]

    const minX = c.px + ENDPOINT_CLEARANCE + c.labelW / 2
    const maxX = c.sx - ENDPOINT_CLEARANCE - c.labelW / 2
    const rawTs = [...new Set([c.tPref, ...CANDIDATE_TS])].sort((a, b) => Math.abs(a - c.tPref) - Math.abs(b - c.tPref))
    const validTs = rawTs.filter((t) => {
      const x = cubic(t, c.px, c.c1x, c.c2x, c.sx)
      return x >= minX && x <= maxX
    })
    const tOptions = validTs.length > 0 ? validTs : [0.5]
    const siblings = (pairCurves.get(c.pairKey) ?? []).filter((other) => other.index !== c.index)

    let chosenX = cubic(tOptions[0], c.px, c.c1x, c.c2x, c.sx)
    let chosenY = cubic(tOptions[0], c.py, c.c1y, c.c2y, c.sy) + baseDy
    let bestScore = Number.POSITIVE_INFINITY
    let foundClean = false

    for (const dy of dyOptions) {
      for (const t of tOptions) {
        const cx = cubic(t, c.px, c.c1x, c.c2x, c.sx)
        const cy = cubic(t, c.py, c.c1y, c.c2y, c.sy) + dy
        const inBounds = cy - c.labelH / 2 >= 4 && cy + c.labelH / 2 <= totalHeight - 4
        const rect = labelRect(cx, cy, c.labelW, c.labelH)
        let overlap = 0
        for (const other of placed) overlap += overlapArea(rect, other)
        const siblingHits = siblings.length > 0 ? hitsSiblingCurve(rect, t, siblings) : 0
        if (overlap === 0 && siblingHits === 0 && inBounds) {
          chosenX = cx
          chosenY = cy
          foundClean = true
          break
        }
        const score =
          (inBounds ? 0 : 1_000_000) +
          overlap * 100 +
          siblingHits * 500 +
          Math.abs(dy - baseDy) * 2 +
          Math.abs(t - c.tPref) * 20
        if (score < bestScore) {
          bestScore = score
          chosenX = cx
          chosenY = cy
        }
      }
      if (foundClean) break
    }

    placed.push(labelRect(chosenX, chosenY, c.labelW, c.labelH))
    resolved.set(c.index, { labelX: chosenX, labelY: chosenY })
  }

  const edges: DfdEdgeGeom[] = curves.map((c) => {
    const pos = resolved.get(c.index) ?? { labelX: (c.px + c.sx) / 2, labelY: (c.py + c.sy) / 2 }
    return {
      edge: c.edge,
      path: c.path,
      labelX: pos.labelX,
      labelY: pos.labelY,
      labelW: c.labelW,
      labelH: c.labelH
    }
  })

  const entries: DfdEntryGeom[] = []
  for (const entry of view.entries) {
    const from = externalBox.get(entry.from)
    const to = processBox.get(entry.to)
    if (!from || !to) continue
    const x1 = from.x + from.w
    const y1 = from.y + from.h / 2
    const reach = (to.x - x1) * 0.5
    entries.push({ entry, path: `M ${x1} ${y1} C ${x1 + reach} ${y1}, ${to.x - reach} ${to.y + to.h / 2}, ${to.x} ${to.y + to.h / 2}` })
  }
  return {
    width: xStore + DFD_STORE_BOX.w + DFD_PADDING,
    height: totalHeight,
    externals,
    processes,
    stores,
    edges,
    entries
  }
}
