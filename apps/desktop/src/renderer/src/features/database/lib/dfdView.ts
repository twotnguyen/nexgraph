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

/** Mũi tên chạy từ kho tới tiến trình khi đọc; từ tiến trình tới kho khi ghi hoặc di trú. */
export function edgeRuns(direction: DbDfdDirection): 'store-to-process' | 'process-to-store' {
  return direction === 'read' ? 'store-to-process' : 'process-to-store'
}

// ── Bố cục ba cột: tác nhân | tiến trình | kho dữ liệu ──

export const DFD_EXTERNAL_BOX = { w: 168, h: 44 }
export const DFD_PROCESS_BOX = { w: 200, h: 54 }
export const DFD_STORE_BOX = { w: 188, h: 34 }
export const DFD_COLUMN_GAP = 104
export const DFD_PROCESS_GAP = 22
export const DFD_STORE_GAP = 14
export const DFD_PADDING = 24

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

export function layoutDfd(view: DfdView): DfdLayout {
  const xExternal = DFD_PADDING
  const xProcess = xExternal + DFD_EXTERNAL_BOX.w + DFD_COLUMN_GAP
  const xStore = xProcess + DFD_PROCESS_BOX.w + DFD_COLUMN_GAP + 16
  const heights = [
    stackHeight(view.externals.length, DFD_EXTERNAL_BOX, DFD_PROCESS_GAP),
    stackHeight(view.processes.length, DFD_PROCESS_BOX, DFD_PROCESS_GAP),
    stackHeight(view.stores.length, DFD_STORE_BOX, DFD_STORE_GAP)
  ]
  const inner = Math.max(...heights, DFD_PROCESS_BOX.h)
  const centred = (count: number, h: number, gap: number) => DFD_PADDING + (inner - stackHeight(count, { h }, gap)) / 2
  const externals = column(view.externals, xExternal, DFD_EXTERNAL_BOX, DFD_PROCESS_GAP, centred(view.externals.length, DFD_EXTERNAL_BOX.h, DFD_PROCESS_GAP))
  const processes = column(view.processes, xProcess, DFD_PROCESS_BOX, DFD_PROCESS_GAP, centred(view.processes.length, DFD_PROCESS_BOX.h, DFD_PROCESS_GAP))
  const stores = column(view.stores, xStore, DFD_STORE_BOX, DFD_STORE_GAP, centred(view.stores.length, DFD_STORE_BOX.h, DFD_STORE_GAP))
  const processBox = new Map(processes.map((b) => [b.item.id, b]))
  const storeBox = new Map(stores.map((b) => [b.item.id, b]))
  const externalBox = new Map(externals.map((b) => [b.item.id, b]))

  // Một cặp tiến trình–kho có thể vừa đọc vừa ghi: tách hai đường song song để cả hai mũi tên đều thấy.
  const pairCount = new Map<string, number>()
  for (const e of view.edges) pairCount.set(`${e.process}|${e.store}`, (pairCount.get(`${e.process}|${e.store}`) ?? 0) + 1)
  const pairSeen = new Map<string, number>()
  const edges: DfdEdgeGeom[] = []
  for (const edge of view.edges) {
    const p = processBox.get(edge.process)
    const s = storeBox.get(edge.store)
    if (!p || !s) continue
    const key = `${edge.process}|${edge.store}`
    const n = pairCount.get(key) ?? 1
    const k = pairSeen.get(key) ?? 0
    pairSeen.set(key, k + 1)
    const offset = n === 1 ? 0 : (k - (n - 1) / 2) * 12
    const px = p.x + p.w
    const py = p.y + p.h / 2 + offset
    const sx = s.x
    const sy = s.y + s.h / 2 + offset
    const reach = (sx - px) * 0.5
    // Nhãn đặt ở khoảng 3/4 đường cong, phía kho: ở đó các đường từ cùng một tiến trình đã toả ra nên chữ cái không đè nhau.
    const t = 0.75
    const along = (a: number, b: number, c: number, d: number) =>
      (1 - t) ** 3 * a + 3 * (1 - t) ** 2 * t * b + 3 * (1 - t) * t ** 2 * c + t ** 3 * d
    const forward = `M ${px} ${py} C ${px + reach} ${py}, ${sx - reach} ${sy}, ${sx} ${sy}`
    const backward = `M ${sx} ${sy} C ${sx - reach} ${sy}, ${px + reach} ${py}, ${px} ${py}`
    edges.push({
      edge,
      path: edgeRuns(edge.direction) === 'process-to-store' ? forward : backward,
      labelX: along(px, px + reach, sx - reach, sx),
      labelY: along(py, py, sy, sy)
    })
  }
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
    height: inner + DFD_PADDING * 2,
    externals,
    processes,
    stores,
    edges,
    entries
  }
}
