import type { ComponentTreeData, ComponentTreeNode, ScreenApiCallRef, ScreenItem, ScreenNavEdge, StateReaderWriterRef } from '@nexgraph/contracts/m3-screens'
import { type Edge, MarkerType, type Node } from '@xyflow/react'
import { tr } from '../../i18n/strings'

export const TREEMAP_COLORS = [
  '#205eac',
  '#08746d',
  '#6444a4',
  '#a84a13',
  '#177548',
  '#a83172',
  '#8a530a'
]

export const FLOW_NODE_W = 212
export const FLOW_NODE_H = 88
export const FLOW_MAX_ROWS = 4

/** Rút gọn trigger kỹ thuật (`ui.react_router.navigate`) thành nhãn ngắn dễ đọc (`navigate`). */
export function navTriggerLabel(raw: string | null | undefined): string {
  if (!raw) return tr('điều hướng')
  if (!/^[\w.]+$/.test(raw) || !raw.includes('.')) return raw
  return raw.split('.').pop() || raw
}

export interface ScreenFlowNodeData extends Record<string, unknown> {
  label: string
  routeText: string
  framework?: string | null
  apiCount: number
  stateCount: number
  selected: boolean
}

export function screenRouteText(screen: ScreenItem): string {
  return screen.route || screen.path || ''
}

export function apiCallLabel(call: string | ScreenApiCallRef): string {
  if (typeof call === 'string') return call
  if (call.method && call.path) return `${call.method.toUpperCase()} ${call.path}`
  return call.label || call.path || call.route_id || call.id || 'API'
}

export function apiCallKey(call: string | ScreenApiCallRef): string {
  if (typeof call === 'string') return call
  return call.id || call.route_id || `${call.method ?? ''}:${call.path ?? call.label ?? ''}`
}

export function rwLabel(item: string | StateReaderWriterRef): string {
  return typeof item === 'string' ? item : item.label
}

export function rwFile(item: string | StateReaderWriterRef): string | null {
  return typeof item === 'string' ? null : (item.file ?? null)
}

export function rwLine(item: string | StateReaderWriterRef): number {
  return typeof item === 'string' ? 1 : (item.line ?? 1)
}

export function safeId(text: string): string {
  const cleaned = text.replace(/[^a-zA-Z0-9_]/g, '_')
  return cleaned || 'node'
}

export function escapeMmd(text: string): string {
  return text.replace(/["\r\n]+/g, ' ').trim()
}

export function escapeCsv(val: string | number | null | undefined): string {
  const s = val == null ? '' : String(val)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Tính LOC hiệu dụng cho một nút cây component (dùng `loc`, hoặc tổng con, tối thiểu 1). */
export function resolveNodeLoc(node: ComponentTreeNode): number {
  if (typeof node.loc === 'number' && node.loc > 0) return node.loc
  if (node.children && node.children.length > 0) {
    const childSum = node.children.reduce((acc, child) => acc + resolveNodeLoc(child), 0)
    if (childSum > 0) return childSum + Math.max(0, node.self_loc ?? 0)
  }
  return Math.max(1, node.self_loc ?? 1)
}

export interface TreemapTile {
  id: string
  name: string
  kind?: string | null
  file?: string | null
  line?: number | null
  loc: number
  usages: number
  props: string[]
  color: string
  x: number
  y: number
  w: number
  h: number
}

export interface TreemapSourceItem {
  id: string
  name: string
  kind?: string | null
  file?: string | null
  line?: number | null
  loc: number
  usages: number
  props: string[]
  color: string
}

export function collectTreemapItems(
  nodes: readonly ComponentTreeNode[],
  flatFallback: ComponentTreeData['flat'],
  queryNeedle: string
): TreemapSourceItem[] {
  const items: TreemapSourceItem[] = []
  const visit = (node: ComponentTreeNode, groupColor: string) => {
    const children = node.children ?? []
    const loc = resolveNodeLoc(node)
    const props = node.props ?? []
    const hay = [node.name, node.kind ?? '', node.file ?? '', ...props].join(' ').toLowerCase()
    const matches = !queryNeedle || hay.includes(queryNeedle)
    if (children.length === 0) {
      if (matches) {
        items.push({
          id: node.id,
          name: node.name,
          kind: node.kind,
          file: node.file,
          line: node.line,
          loc,
          usages: node.usages ?? 0,
          props,
          color: groupColor
        })
      }
      return
    }
    const childSum = children.reduce((acc, child) => acc + resolveNodeLoc(child), 0)
    const parentLoc =
      typeof node.self_loc === 'number' && node.self_loc > 0
        ? node.self_loc
        : typeof node.loc === 'number' && node.loc > childSum
          ? node.loc - childSum
          : typeof node.self_loc !== 'number' && typeof node.loc === 'number' && node.loc > 0 && node.loc < childSum
            ? node.loc
            : 0
    if (parentLoc > 0 && matches) {
      items.push({
        id: node.id,
        name: node.name,
        kind: node.kind,
        file: node.file,
        line: node.line,
        loc: parentLoc,
        usages: node.usages ?? 0,
        props,
        color: groupColor
      })
    }
    for (const child of children) {
      visit(child, groupColor)
    }
  }

  nodes.forEach((rootNode, rootPos) => {
    visit(rootNode, TREEMAP_COLORS[rootPos % TREEMAP_COLORS.length])
  })

  if (items.length === 0 && nodes.length > 0 && !queryNeedle) {
    nodes.forEach((n, pos) => {
      items.push({
        id: n.id,
        name: n.name,
        kind: n.kind,
        file: n.file,
        line: n.line,
        loc: resolveNodeLoc(n),
        usages: n.usages ?? 0,
        props: n.props ?? [],
        color: TREEMAP_COLORS[pos % TREEMAP_COLORS.length]
      })
    })
  }

  if (items.length === 0 && flatFallback && flatFallback.length > 0) {
    flatFallback.forEach((item, pos) => {
      const hay = [item.name, item.kind ?? '', item.file ?? '', ...(item.props ?? [])].join(' ').toLowerCase()
      if (queryNeedle && !hay.includes(queryNeedle)) return
      items.push({
        id: item.id,
        name: item.name,
        kind: item.kind,
        file: item.file,
        line: item.line,
        loc: Math.max(1, item.loc),
        usages: item.usages,
        props: item.props ?? [],
        color: TREEMAP_COLORS[pos % TREEMAP_COLORS.length]
      })
    })
  }

  return items.sort((a, b) => b.loc - a.loc)
}

export function partitionBinaryTreemap(
  items: readonly TreemapSourceItem[],
  x: number,
  y: number,
  w: number,
  h: number,
  out: TreemapTile[]
): void {
  if (items.length === 0 || w <= 0 || h <= 0) return
  if (items.length === 1) {
    const only = items[0]
    out.push({ ...only, x, y, w, h })
    return
  }
  const total = items.reduce((acc, it) => acc + it.loc, 0)
  if (total <= 0) return

  let running = 0
  let splitIdx = 1
  const half = total / 2
  for (let i = 0; i < items.length - 1; i++) {
    running += items[i].loc
    splitIdx = i + 1
    if (running >= half) break
  }

  const left = items.slice(0, splitIdx)
  const right = items.slice(splitIdx)
  const ratio = running / total

  if (w >= h) {
    const leftW = w * ratio
    partitionBinaryTreemap(left, x, y, leftW, h, out)
    partitionBinaryTreemap(right, x + leftW, y, w - leftW, h, out)
  } else {
    const topH = h * ratio
    partitionBinaryTreemap(left, x, y, w, topH, out)
    partitionBinaryTreemap(right, x, y + topH, w, h - topH, out)
  }
}

/** Tính bố cục Treemap tỷ lệ thuận với LOC bằng phân hoạch nhị phân cân bằng. */
export function computeTreemapTiles(
  items: readonly TreemapSourceItem[],
  width = 640,
  height = 340
): TreemapTile[] {
  const out: TreemapTile[] = []
  partitionBinaryTreemap(items.slice(0, 40), 4, 4, width - 8, height - 8, out)
  return out
}

export function countComponents(nodes: readonly ComponentTreeNode[]): number {
  let count = 0
  const walk = (list: readonly ComponentTreeNode[]) => {
    for (const n of list) {
      count += 1
      if (n.children?.length) walk(n.children)
    }
  }
  walk(nodes)
  return count
}

export function findComponentById(nodes: readonly ComponentTreeNode[], id: string | null): ComponentTreeNode | null {
  if (!id) return null
  for (const n of nodes) {
    if (n.id === id) return n
    if (n.children?.length) {
      const hit = findComponentById(n.children, id)
      if (hit) return hit
    }
  }
  return null
}

export function filterComponentTree(nodes: readonly ComponentTreeNode[], needle: string): ComponentTreeNode[] {
  if (!needle) return [...nodes]
  const out: ComponentTreeNode[] = []
  for (const n of nodes) {
    const filteredChildren = n.children ? filterComponentTree(n.children, needle) : []
    const hay = [n.name, n.kind ?? '', n.file ?? '', ...(n.props ?? []), ...(n.states ?? [])]
      .join(' ')
      .toLowerCase()
    if (hay.includes(needle) || filteredChildren.length > 0) {
      out.push({
        ...n,
        children: filteredChildren
      })
    }
  }
  return out
}

export function layoutScreenNodes(
  screens: readonly ScreenItem[],
  edges: readonly ScreenNavEdge[],
  selectedId: string | null
): { nodes: Node<ScreenFlowNodeData>[]; edges: Edge[] } {
  const ids = new Set(screens.map((s) => s.id))
  const inDegree = new Map<string, number>()
  const adj = new Map<string, string[]>()
  for (const s of screens) {
    inDegree.set(s.id, 0)
    adj.set(s.id, [])
  }
  for (const e of edges) {
    if (!ids.has(e.source) || !ids.has(e.target) || e.source === e.target) continue
    inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1)
    adj.get(e.source)?.push(e.target)
  }

  const layerOf = new Map<string, number>()
  const queue: string[] = []
  for (const s of screens) {
    if ((inDegree.get(s.id) ?? 0) === 0) {
      layerOf.set(s.id, 0)
      queue.push(s.id)
    }
  }
  if (queue.length === 0 && screens[0]) {
    layerOf.set(screens[0].id, 0)
    queue.push(screens[0].id)
  }

  let cursor = 0
  while (cursor < queue.length) {
    const curr = queue[cursor++]
    const currLayer = layerOf.get(curr) ?? 0
    for (const next of adj.get(curr) ?? []) {
      if (!layerOf.has(next)) {
        layerOf.set(next, Math.min(currLayer + 1, 6))
        queue.push(next)
      }
    }
  }

  let fallbackCol = 0
  for (const s of screens) {
    if (!layerOf.has(s.id)) {
      layerOf.set(s.id, fallbackCol % 3)
      fallbackCol += 1
    }
  }

  // Tầng đông (nhiều màn hình gốc) được bẻ thành nhiều cột con cân đối theo tỷ lệ khung nhìn.
  const rowsPerCol = screens.length > 20 ? Math.max(FLOW_MAX_ROWS, Math.ceil(Math.sqrt(screens.length * 0.85))) : FLOW_MAX_ROWS
  const layerSizes = new Map<number, number>()
  for (const s of screens) {
    const layer = layerOf.get(s.id) ?? 0
    layerSizes.set(layer, (layerSizes.get(layer) ?? 0) + 1)
  }
  const layerX = new Map<number, number>()
  let nextX = 0
  for (const layer of [...layerSizes.keys()].sort((a, b) => a - b)) {
    layerX.set(layer, nextX)
    const subCols = Math.ceil((layerSizes.get(layer) ?? 0) / rowsPerCol)
    nextX += subCols * (FLOW_NODE_W + 40) + 48
  }

  const rowCounts = new Map<number, number>()
  const nodes: Node<ScreenFlowNodeData>[] = screens.map((s) => {
    const layer = layerOf.get(s.id) ?? 0
    const idx = rowCounts.get(layer) ?? 0
    rowCounts.set(layer, idx + 1)
    const subCol = Math.floor(idx / rowsPerCol)
    const row = idx % rowsPerCol
    return {
      id: s.id,
      type: 'screenFlow',
      position: { x: (layerX.get(layer) ?? 0) + subCol * (FLOW_NODE_W + 40), y: row * (FLOW_NODE_H + 34) },
      initialWidth: FLOW_NODE_W,
      initialHeight: FLOW_NODE_H,
      data: {
        label: s.name,
        routeText: screenRouteText(s),
        framework: s.framework,
        apiCount: s.apis_called?.length ?? 0,
        stateCount: s.states_used?.length ?? 0,
        selected: s.id === selectedId
      }
    }
  })

  const seenEdgeKeys = new Map<string, number>()
  const flowEdges: Edge[] = []
  for (const e of edges) {
    if (!ids.has(e.source) || !ids.has(e.target)) continue
    const baseId = e.id || `${e.source}->${e.target}`
    const seen = seenEdgeKeys.get(baseId) ?? 0
    seenEdgeKeys.set(baseId, seen + 1)
    const edgeId = seen === 0 ? baseId : `${baseId}#${seen}`
    const isHighlighted = selectedId === e.source || selectedId === e.target
    flowEdges.push({
      id: edgeId,
      source: e.source,
      target: e.target,
      // Nhãn chỉ hiện cho cạnh của màn hình đang chọn; nhiều cạnh cùng lúc làm storyboard rối.
      label: isHighlighted ? navTriggerLabel(e.label || e.trigger) : undefined,
      type: 'smoothstep',
      animated: isHighlighted,
      markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
      style: {
        stroke: isHighlighted ? 'var(--blue)' : 'var(--color-muted)',
        strokeWidth: isHighlighted ? 2 : 1.4
      }
    })
  }

  return { nodes, edges: flowEdges }
}
