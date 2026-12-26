import type { MapEdge, MapNode } from '@nexgraph/contracts/graph-types'
import type {
  NodeHideSimulationResult,
  NodeRoleMetricsItem,
  RoleBridgeEdge,
  RoleGraphDirection,
  RoleMetricComputationMeta,
  RoleMetricKind,
  RoleMetricsReport,
  RoleProjectionUnit
} from '@nexgraph/contracts/m3-analysis'
import { useEffect, useId, useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { type Message, msgText } from '../../shared/lib/messages'

interface OptionalGraphMetricsApi {
  roleMetrics?: (
    pid: string,
    opts?: { metric?: RoleMetricKind; scope?: RoleProjectionUnit; direction?: RoleGraphDirection }
  ) => Promise<RoleMetricsReport>
  archMetrics?: (
    pid: string,
    opts?: { metric?: RoleMetricKind; scope?: RoleProjectionUnit; direction?: RoleGraphDirection }
  ) => Promise<RoleMetricsReport>
  simulateHideNodes?: (
    pid: string,
    opts: { hiddenNodeIds: string[]; scope?: RoleProjectionUnit; direction?: RoleGraphDirection }
  ) => Promise<NodeHideSimulationResult>
}

export interface RoleMetricsPanelProps {
  projectId?: string
  nodes: readonly MapNode[]
  edges: readonly MapEdge[]
  /** Báo cáo từ Engine nếu đã tải sẵn hoặc tiêm từ test. */
  report?: RoleMetricsReport | null
  /** Cho phép cha điều khiển tập nút đang ẩn mô phỏng trên đồ thị & bảng. */
  hiddenNodeIds?: ReadonlySet<string>
  onToggleHideNode?: (nodeId: string) => void
  onResetHiddenNodes?: () => void
  onSelectNode?: (nodeId: string) => void
  onSelectEdge?: (source: string, target: string) => void
  onClose?: () => void
}

const METRIC_ORDER: readonly RoleMetricKind[] = [
  'pagerank',
  'hits_hub',
  'hits_authority',
  'betweenness',
  'articulation',
  'bridge',
  'k_core',
  'onion',
  'disparity'
]

function metricLabel(kind: RoleMetricKind): string {
  switch (kind) {
    case 'pagerank':
      return tr('PageRank (tầm quan trọng hướng)')
    case 'hits_hub':
      return tr('HITS Hub (điểm tổng hợp)')
    case 'hits_authority':
      return tr('HITS Authority (điểm đích lõi)')
    case 'betweenness':
      return tr('Betweenness (trung gian cổ chai)')
    case 'articulation':
      return tr('Điểm khớp (Articulation)')
    case 'bridge':
      return tr('Cạnh cầu (Bridge)')
    case 'k_core':
      return tr('Lõi k-core')
    case 'onion':
      return tr('Lớp Onion')
    case 'disparity':
      return tr('Lọc Disparity (xương sống)')
  }
}

function metricExplanation(kind: RoleMetricKind): { direction: RoleGraphDirection; summary: string; formula: string } {
  switch (kind) {
    case 'pagerank':
      return {
        direction: 'directed',
        summary: tr('Đo xác suất dừng ở một nút theo bước đi ngẫu nhiên có hướng (hệ số tắt dần d = 0,85). Nút nhận liên kết từ nút quan trọng có điểm cao hơn.'),
        formula: 'PR(u) = (1-d)/N + d · Σ PR(v)/out(v)'
      }
    case 'hits_hub':
      return {
        direction: 'directed',
        summary: tr('Tính trên đồ thị có hướng: nút Hub trỏ tới nhiều Authority lõi (ví dụ lớp điều phối/controller gọi nhiều service lõi).'),
        formula: 'hub(u) ∝ Σ_{u→v} auth(v)'
      }
    case 'hits_authority':
      return {
        direction: 'directed',
        summary: tr('Tính trên đồ thị có hướng: nút Authority được nhiều Hub uy tín trỏ tới (ví dụ module dùng chung cốt lõi).'),
        formula: 'auth(v) ∝ Σ_{u→v} hub(u)'
      }
    case 'betweenness':
      return {
        direction: 'directed',
        summary: tr('Thuật toán Brandes đếm tỉ lệ đường đi ngắn nhất đi qua nút (phát hiện nút trung gian cổ chai).'),
        formula: 'CB(v) = Σ_{s≠v≠t} σ_{st}(v) / σ_{st}'
      }
    case 'articulation':
      return {
        direction: 'undirected',
        summary: tr('Thuật toán Tarjan trên đồ thị nền vô hướng: nút khớp là nút mà nếu ẩn đi sẽ làm tăng số thành phần liên thông.'),
        formula: 'low[child] ≥ disc[u] (hoặc gốc có ≥ 2 nhánh DFS)'
      }
    case 'bridge':
      return {
        direction: 'undirected',
        summary: tr('Thuật toán Tarjan trên đồ thị nền vô hướng: cạnh cầu là cạnh duy nhất nối hai cụm; xoá cạnh cầu sẽ tách thành phần liên thông.'),
        formula: 'low[v] > disc[u]'
      }
    case 'k_core':
      return {
        direction: 'undirected',
        summary: tr('Phân rã k-core trên đồ thị nền vô hướng: gọt lặp các nút có bậc < k; k càng cao, nút nằm càng sâu trong lõi phụ thuộc chéo.'),
        formula: 'max k sao cho deg_{H_k}(v) ≥ k'
      }
    case 'onion':
      return {
        direction: 'undirected',
        summary: tr('Phân lớp Onion gọt từng lớp bên trong cùng một k-core, phân biệt vỏ ngoài (lớp thấp) và tâm lõi sâu (lớp cao).'),
        formula: 'vòng gọt lồng trong mỗi tầng k-core'
      }
    case 'disparity':
      return {
        direction: 'undirected',
        summary: tr('Kiểm định Disparity (Serrano) giữ lại các cạnh có trọng số vượt trội thống kê so với phân phối đều quanh nút (α < 0,05).'),
        formula: 'α_ij = (1 − w_ij / s_i)^(k_i − 1)'
      }
  }
}

function directionLabel(dir: RoleGraphDirection): string {
  return dir === 'directed' ? tr('Có hướng') : tr('Vô hướng (nền)')
}

function policyLabel(policy: RoleMetricComputationMeta['duplicate_edge_policy']): string {
  switch (policy) {
    case 'collapse':
      return tr('Gộp cạnh trùng')
    case 'sum_weight':
      return tr('Cộng trọng số cạnh trùng')
    case 'preserve':
      return tr('Giữ nguyên đa cạnh')
  }
}

function computeConnectedComponents(ids: readonly string[], adj: Map<string, Set<string>>): number {
  const visited = new Set<string>()
  let count = 0
  for (const id of ids) {
    if (visited.has(id)) continue
    count += 1
    const queue = [id]
    visited.add(id)
    while (queue.length > 0) {
      const cur = queue.shift()
      if (!cur) break
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt)
          queue.push(nxt)
        }
      }
    }
  }
  return count
}

/**
 * Mô phỏng ẩn tập nút trên đồ thị hiện tại (tính sạch thành phần liên thông trước/sau & cạnh đứt).
 */
export function simulateHideNodesLocal(
  nodes: readonly MapNode[],
  edges: readonly MapEdge[],
  hiddenNodeIds: readonly string[],
  scope: RoleProjectionUnit = 'file'
): NodeHideSimulationResult {
  const idSet = new Set(nodes.map((n) => n.id))
  const hiddenSet = new Set(hiddenNodeIds.filter((id) => idSet.has(id)))

  const fullAdj = new Map<string, Set<string>>()
  const remAdj = new Map<string, Set<string>>()
  for (const id of idSet) {
    fullAdj.set(id, new Set())
    if (!hiddenSet.has(id)) remAdj.set(id, new Set())
  }

  let brokenEdges = 0
  const seenPairs = new Set<string>()
  for (const e of edges) {
    if (!idSet.has(e.source) || !idSet.has(e.target) || e.source === e.target) continue
    fullAdj.get(e.source)?.add(e.target)
    fullAdj.get(e.target)?.add(e.source)
    const dirKey = `${e.source}\0${e.target}`
    if (!seenPairs.has(dirKey)) {
      seenPairs.add(dirKey)
      if (hiddenSet.has(e.source) || hiddenSet.has(e.target)) {
        brokenEdges += 1
      }
    }
    if (!hiddenSet.has(e.source) && !hiddenSet.has(e.target)) {
      remAdj.get(e.source)?.add(e.target)
      remAdj.get(e.target)?.add(e.source)
    }
  }

  const allIds = [...idSet]
  const remIds = allIds.filter((id) => !hiddenSet.has(id))
  const componentsBefore = computeConnectedComponents(allIds, fullAdj)
  const componentsAfter = computeConnectedComponents(remIds, remAdj)

  const disconnectedNodeIds = remIds.filter((id) => (fullAdj.get(id)?.size ?? 0) > 0 && (remAdj.get(id)?.size ?? 0) === 0)

  return {
    hidden_node_ids: [...hiddenSet],
    components_before: componentsBefore,
    components_after: componentsAfter,
    broken_edges: brokenEdges,
    disconnected_node_ids: disconnectedNodeIds,
    meta: {
      graph_direction: 'undirected',
      projection_unit: scope,
      scope,
      duplicate_edge_policy: 'collapse',
      approximated: false,
      sample_count: null,
      iterations: null,
      converged: true,
      budget_exhausted: false,
      hub_excluded: false
    }
  }
}

/**
 * Tính báo cáo chỉ số vai trò B07 tất định cho tập nút/cạnh đang hiển thị khi chưa có phản hồi từ Engine.
 * Tách rạch ròi phép đo có hướng (PageRank, HITS, Betweenness) với phép đo nền vô hướng (khớp, cầu, k-core, onion, disparity).
 */
export function computeLocalRoleMetricsReport(
  nodes: readonly MapNode[],
  edges: readonly MapEdge[],
  metric: RoleMetricKind,
  scope: RoleProjectionUnit = 'file'
): RoleMetricsReport {
  const n = nodes.length
  const ids = nodes.map((item) => item.id)
  const idIndex = new Map<string, number>()
  ids.forEach((id, idx) => idIndex.set(id, idx))

  const outAdj = new Map<string, string[]>()
  const inAdj = new Map<string, string[]>()
  const undirAdj = new Map<string, Map<string, number>>()
  for (const id of ids) {
    outAdj.set(id, [])
    inAdj.set(id, [])
    undirAdj.set(id, new Map())
  }

  const collapsedDirected = new Map<string, MapEdge>()
  for (const e of edges) {
    if (!idIndex.has(e.source) || !idIndex.has(e.target) || e.source === e.target) continue
    const key = `${e.source}\0${e.target}`
    const prev = collapsedDirected.get(key)
    if (!prev) {
      collapsedDirected.set(key, { ...e, weight: Math.max(1, e.weight || 1) })
    } else {
      collapsedDirected.set(key, { ...prev, weight: prev.weight + Math.max(1, e.weight || 1) })
    }
  }

  for (const e of collapsedDirected.values()) {
    outAdj.get(e.source)?.push(e.target)
    inAdj.get(e.target)?.push(e.source)
    const uMap = undirAdj.get(e.source)
    const vMap = undirAdj.get(e.target)
    if (uMap && vMap) {
      uMap.set(e.target, (uMap.get(e.target) ?? 0) + e.weight)
      vMap.set(e.source, (vMap.get(e.source) ?? 0) + e.weight)
    }
  }

  // 1. PageRank có hướng (power iteration, d = 0.85)
  const pagerank = new Map<string, number>()
  let prIters = 0
  let prConverged = n === 0
  if (n > 0) {
    const d = 0.85
    let rank = new Map<string, number>(ids.map((id) => [id, 1 / n]))
    for (let iter = 1; iter <= 60; iter++) {
      prIters = iter
      let dangling = 0
      for (const id of ids) {
        if ((outAdj.get(id)?.length ?? 0) === 0) dangling += rank.get(id) ?? 0
      }
      const next = new Map<string, number>()
      let diff = 0
      for (const id of ids) {
        let sum = 0
        for (const src of inAdj.get(id) ?? []) {
          const outDeg = outAdj.get(src)?.length ?? 1
          sum += (rank.get(src) ?? 0) / outDeg
        }
        const val = (1 - d) / n + d * (sum + dangling / n)
        next.set(id, val)
        diff += Math.abs(val - (rank.get(id) ?? 0))
      }
      rank = next
      if (diff < 1e-7) {
        prConverged = true
        break
      }
    }
    for (const [k, v] of rank.entries()) pagerank.set(k, v)
  }

  // 2. HITS có hướng (hub & authority)
  const hub = new Map<string, number>(ids.map((id) => [id, n > 0 ? 1 / Math.sqrt(n) : 0]))
  const auth = new Map<string, number>(ids.map((id) => [id, n > 0 ? 1 / Math.sqrt(n) : 0]))
  let hitsIters = 0
  let hitsConverged = n === 0
  if (n > 0) {
    for (let iter = 1; iter <= 50; iter++) {
      hitsIters = iter
      const nextAuth = new Map<string, number>()
      let authNorm = 0
      for (const v of ids) {
        let sum = 0
        for (const u of inAdj.get(v) ?? []) sum += hub.get(u) ?? 0
        nextAuth.set(v, sum)
        authNorm += sum * sum
      }
      authNorm = Math.sqrt(authNorm) || 1

      const nextHub = new Map<string, number>()
      let hubNorm = 0
      for (const u of ids) {
        let sum = 0
        for (const v of outAdj.get(u) ?? []) sum += (nextAuth.get(v) ?? 0) / authNorm
        nextHub.set(u, sum)
        hubNorm += sum * sum
      }
      hubNorm = Math.sqrt(hubNorm) || 1

      let delta = 0
      for (const id of ids) {
        const aVal = (nextAuth.get(id) ?? 0) / authNorm
        const hVal = (nextHub.get(id) ?? 0) / hubNorm
        delta += Math.abs(aVal - (auth.get(id) ?? 0)) + Math.abs(hVal - (hub.get(id) ?? 0))
        auth.set(id, aVal)
        hub.set(id, hVal)
      }
      if (delta < 1e-7) {
        hitsConverged = true
        break
      }
    }
  }

  // 3. Betweenness (Brandes có hướng)
  const betweenness = new Map<string, number>(ids.map((id) => [id, 0]))
  for (const s of ids) {
    const stack: string[] = []
    const pred = new Map<string, string[]>()
    const sigma = new Map<string, number>()
    const dist = new Map<string, number>()
    for (const v of ids) {
      pred.set(v, [])
      sigma.set(v, 0)
      dist.set(v, -1)
    }
    sigma.set(s, 1)
    dist.set(s, 0)
    const queue = [s]
    while (queue.length > 0) {
      const v = queue.shift()
      if (!v) break
      stack.push(v)
      const dv = dist.get(v) ?? 0
      for (const w of outAdj.get(v) ?? []) {
        if ((dist.get(w) ?? -1) < 0) {
          queue.push(w)
          dist.set(w, dv + 1)
        }
        if (dist.get(w) === dv + 1) {
          sigma.set(w, (sigma.get(w) ?? 0) + (sigma.get(v) ?? 0))
          pred.get(w)?.push(v)
        }
      }
    }
    const delta = new Map<string, number>(ids.map((id) => [id, 0]))
    while (stack.length > 0) {
      const w = stack.pop()
      if (!w) break
      const sw = sigma.get(w) || 1
      for (const v of pred.get(w) ?? []) {
        const sv = sigma.get(v) ?? 0
        delta.set(v, (delta.get(v) ?? 0) + (sv / sw) * (1 + (delta.get(w) ?? 0)))
      }
      if (w !== s) {
        betweenness.set(w, (betweenness.get(w) ?? 0) + (delta.get(w) ?? 0))
      }
    }
  }
  const denomBw = n > 2 ? (n - 1) * (n - 2) : 1
  if (n > 2) {
    for (const id of ids) betweenness.set(id, (betweenness.get(id) ?? 0) / denomBw)
  }

  // 4. Tarjan điểm khớp & cạnh cầu trên đồ thị nền vô hướng
  const disc = new Map<string, number>()
  const low = new Map<string, number>()
  const articulationSet = new Set<string>()
  const bridgePairs = new Set<string>()
  let timer = 0

  const tarjanDfs = (u: string, parent: string | null) => {
    disc.set(u, timer)
    low.set(u, timer)
    timer += 1
    let children = 0
    for (const v of undirAdj.get(u)?.keys() ?? []) {
      if (!disc.has(v)) {
        children += 1
        tarjanDfs(v, u)
        const lowU = low.get(u) ?? 0
        const lowV = low.get(v) ?? 0
        low.set(u, Math.min(lowU, lowV))
        if (parent !== null && lowV >= (disc.get(u) ?? 0)) {
          articulationSet.add(u)
        }
        if (lowV > (disc.get(u) ?? 0)) {
          const [a, b] = u < v ? [u, v] : [v, u]
          bridgePairs.add(`${a}\0${b}`)
        }
      } else if (v !== parent) {
        low.set(u, Math.min(low.get(u) ?? 0, disc.get(v) ?? 0))
      }
    }
    if (parent === null && children > 1) {
      articulationSet.add(u)
    }
  }

  for (const id of ids) {
    if (!disc.has(id)) tarjanDfs(id, null)
  }

  // 5. k-core & Onion peeling (trên đồ thị nền vô hướng)
  const core = new Map<string, number>()
  const onion = new Map<string, number>()
  const rem = new Set<string>(ids)
  const deg = new Map<string, number>()
  for (const id of ids) deg.set(id, undirAdj.get(id)?.size ?? 0)
  let currentK = 0
  let currentLayer = 0
  while (rem.size > 0) {
    let minDeg = Number.POSITIVE_INFINITY
    for (const id of rem) minDeg = Math.min(minDeg, deg.get(id) ?? 0)
    if (minDeg > currentK) currentK = minDeg
    const batch: string[] = []
    for (const id of rem) {
      if ((deg.get(id) ?? 0) <= currentK) batch.push(id)
    }
    currentLayer += 1
    for (const id of batch) {
      rem.delete(id)
      core.set(id, currentK)
      onion.set(id, currentLayer)
      for (const nb of undirAdj.get(id)?.keys() ?? []) {
        if (rem.has(nb)) deg.set(nb, Math.max(0, (deg.get(nb) ?? 0) - 1))
      }
    }
  }

  // 6. Disparity alpha & Bridges list
  const strength = new Map<string, number>()
  for (const id of ids) {
    let s = 0
    for (const w of undirAdj.get(id)?.values() ?? []) s += w
    strength.set(id, s)
  }
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const bridges: RoleBridgeEdge[] = [...collapsedDirected.values()].map((e) => {
    const [a, b] = e.source < e.target ? [e.source, e.target] : [e.target, e.source]
    const isBridge = bridgePairs.has(`${a}\0${b}`)
    const wUndir = undirAdj.get(e.source)?.get(e.target) ?? e.weight
    const kSrc = undirAdj.get(e.source)?.size ?? 0
    const kDst = undirAdj.get(e.target)?.size ?? 0
    const alphaFor = (k: number, s: number): number | null => {
      if (k <= 1 || s <= 0) return null
      const p = Math.min(1, Math.max(0, wUndir / s))
      return (1 - p) ** (k - 1)
    }
    const a1 = alphaFor(kSrc, strength.get(e.source) ?? 0)
    const a2 = alphaFor(kDst, strength.get(e.target) ?? 0)
    const alpha = a1 !== null && a2 !== null ? Math.min(a1, a2) : (a1 ?? a2)
    return {
      source: e.source,
      target: e.target,
      source_label: nodeById.get(e.source)?.label ?? e.source,
      target_label: nodeById.get(e.target)?.label ?? e.target,
      relation: Object.keys(e.types)[0] ?? null,
      weight: e.weight,
      is_bridge: isBridge,
      disparity_alpha: alpha,
      disparity_retained: alpha === null ? true : alpha <= 0.05
    }
  })

  const scoreForMetric = (id: string): number => {
    switch (metric) {
      case 'pagerank':
        return pagerank.get(id) ?? 0
      case 'hits_hub':
        return hub.get(id) ?? 0
      case 'hits_authority':
        return auth.get(id) ?? 0
      case 'betweenness':
        return betweenness.get(id) ?? 0
      case 'articulation':
        return articulationSet.has(id) ? 1 : 0
      case 'bridge': {
        let count = 0
        for (const b of bridges) if (b.is_bridge && (b.source === id || b.target === id)) count += 1
        return count
      }
      case 'k_core':
        return core.get(id) ?? 0
      case 'onion':
        return onion.get(id) ?? 0
      case 'disparity': {
        let count = 0
        for (const b of bridges) if (b.disparity_retained && (b.source === id || b.target === id)) count += 1
        return count
      }
    }
  }

  const sortedNodes = [...nodes].sort((a, b) => {
    const diff = scoreForMetric(b.id) - scoreForMetric(a.id)
    if (Math.abs(diff) > 1e-12) return diff
    return a.label.localeCompare(b.label) || a.id.localeCompare(b.id)
  })

  const items: NodeRoleMetricsItem[] = sortedNodes.map((node, idx) => {
    const percentile = n <= 1 ? 100 : Math.round(((n - 1 - idx) / (n - 1)) * 100)
    const inDeg = inAdj.get(node.id)?.length ?? 0
    const outDeg = outAdj.get(node.id)?.length ?? 0
    return {
      node_id: node.id,
      label: node.label,
      kind: node.kind,
      file: node.id.startsWith('file:') ? node.id.slice('file:'.length) : null,
      degree: undirAdj.get(node.id)?.size ?? 0,
      in_degree: inDeg,
      out_degree: outDeg,
      pagerank: pagerank.get(node.id) ?? null,
      hits_hub: hub.get(node.id) ?? null,
      hits_authority: auth.get(node.id) ?? null,
      betweenness: betweenness.get(node.id) ?? null,
      is_articulation_point: articulationSet.has(node.id),
      k_core: core.get(node.id) ?? null,
      onion_layer: onion.get(node.id) ?? null,
      percentile,
      rank: idx + 1
    }
  })

  const explanation = metricExplanation(metric)
  const maxCore = items.reduce<number | null>((acc, item) => (item.k_core !== null ? Math.max(acc ?? 0, item.k_core) : acc), null)
  const maxOnion = items.reduce<number | null>((acc, item) => (item.onion_layer !== null ? Math.max(acc ?? 0, item.onion_layer) : acc), null)

  return {
    meta: {
      graph_direction: explanation.direction,
      projection_unit: scope,
      scope,
      duplicate_edge_policy: 'sum_weight',
      approximated: false,
      sample_count: null,
      iterations: metric === 'pagerank' ? prIters : metric.startsWith('hits') ? hitsIters : null,
      converged: metric === 'pagerank' ? prConverged : metric.startsWith('hits') ? hitsConverged : true,
      budget_exhausted: false,
      hub_excluded: false
    },
    metric,
    total_nodes: n,
    total_edges: collapsedDirected.size,
    nodes: items,
    bridges,
    articulation_points: [...articulationSet].sort(),
    max_k_core: maxCore,
    max_onion_layer: maxOnion,
    disparity_retained_edges: bridges.filter((b) => b.disparity_retained).length,
    disparity_total_edges: bridges.length
  }
}

function formatMetricCell(item: NodeRoleMetricsItem, metric: RoleMetricKind, bridgeCount: Map<string, number>): string {
  switch (metric) {
    case 'pagerank':
      return item.pagerank === null ? tr('Không xác định') : formatNumber(item.pagerank, { maximumFractionDigits: 4 })
    case 'hits_hub':
      return item.hits_hub === null ? tr('Không xác định') : formatNumber(item.hits_hub, { maximumFractionDigits: 4 })
    case 'hits_authority':
      return item.hits_authority === null ? tr('Không xác định') : formatNumber(item.hits_authority, { maximumFractionDigits: 4 })
    case 'betweenness':
      return item.betweenness === null ? tr('Không xác định') : formatNumber(item.betweenness, { maximumFractionDigits: 4 })
    case 'articulation':
      return item.is_articulation_point ? tr('Điểm khớp') : tr('Không')
    case 'bridge':
      return tr('{n} cầu', { n: bridgeCount.get(item.node_id) ?? 0 })
    case 'k_core':
      return item.k_core === null ? tr('Không xác định') : `k=${item.k_core}`
    case 'onion':
      return item.onion_layer === null ? tr('Không xác định') : `L${item.onion_layer}`
    case 'disparity':
      return tr('{n} cạnh giữ', { n: bridgeCount.get(item.node_id) ?? 0 })
  }
}

export function RoleMetricsPanel({
  projectId,
  nodes,
  edges,
  report: externalReport,
  hiddenNodeIds,
  onToggleHideNode,
  onResetHiddenNodes,
  onSelectNode,
  onSelectEdge,
  onClose
}: RoleMetricsPanelProps) {
  useLocale()
  const tooltipId = useId()
  const [metric, setMetric] = useState<RoleMetricKind>('pagerank')
  const [scope, setScope] = useState<RoleProjectionUnit>('file')
  const [showMethodTooltip, setShowMethodTooltip] = useState(false)
  const [fetchedReport, setFetchedReport] = useState<RoleMetricsReport | null>(null)
  const [lastValidReport, setLastValidReport] = useState<RoleMetricsReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const [localHidden, setLocalHidden] = useState<Set<string>>(() => new Set())
  const [simResult, setSimResult] = useState<NodeHideSimulationResult | null>(null)
  const [simError, setSimError] = useState<Message | null>(null)

  const activeHidden = hiddenNodeIds ?? localHidden
  const toggleHide = (nodeId: string) => {
    if (onToggleHideNode) {
      onToggleHideNode(nodeId)
      return
    }
    setLocalHidden((prev) => {
      const next = new Set(prev)
      if (next.has(nodeId)) next.delete(nodeId)
      else next.add(nodeId)
      return next
    })
  }
  const resetHide = () => {
    if (onResetHiddenNodes) {
      onResetHiddenNodes()
      return
    }
    setLocalHidden(new Set())
  }

  useEffect(() => {
    void projectId
    setFetchedReport(null)
    setLastValidReport(null)
    setError(null)
    setLocalHidden(new Set())
    setSimResult(null)
    setSimError(null)
  }, [projectId])

  useEffect(() => {
    if (externalReport !== undefined) {
      if (externalReport) setLastValidReport(externalReport)
      setFetchedReport(null)
      setError(null)
      setLoading(false)
      return
    }
    const graphApi = (window as { nexgraph?: { graph?: OptionalGraphMetricsApi } }).nexgraph?.graph
    const fetchFn = graphApi?.roleMetrics ?? graphApi?.archMetrics
    if (!projectId || typeof fetchFn !== 'function') {
      setFetchedReport(null)
      setLoading(false)
      setError(null)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    const dir = metricExplanation(metric).direction
    fetchFn(projectId, { metric, scope, direction: dir })
      .then((res) => {
        if (!alive) return
        setFetchedReport(res)
        if (!res.meta.cancelled) setLastValidReport(res)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setError(errorMsg(err))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, externalReport, metric, scope])

  const hasServerReport = Boolean(externalReport ?? fetchedReport)
  const localReport = useMemo(
    () => (hasServerReport ? null : computeLocalRoleMetricsReport(nodes, edges, metric, scope)),
    [hasServerReport, nodes, edges, metric, scope]
  )

  const resolvedReport = useMemo(() => {
    const base = externalReport ?? fetchedReport
    if (!base) return localReport ?? computeLocalRoleMetricsReport(nodes, edges, metric, scope)
    if (base.meta.cancelled && lastValidReport) {
      return {
        ...lastValidReport,
        meta: {
          ...lastValidReport.meta,
          cancelled: true,
          snapshot_label: base.meta.snapshot_label ?? lastValidReport.meta.snapshot_label ?? tr('Bản chụp trước khi huỷ')
        }
      }
    }
    return base
  }, [externalReport, fetchedReport, localReport, lastValidReport, nodes, edges, metric, scope])

  useEffect(() => {
    if (activeHidden.size === 0) {
      setSimResult(null)
      setSimError(null)
      return
    }
    const graphApi = (window as { nexgraph?: { graph?: OptionalGraphMetricsApi } }).nexgraph?.graph
    const simFn = graphApi?.simulateHideNodes
    if (!projectId || typeof simFn !== 'function') {
      setSimError(null)
      setSimResult(simulateHideNodesLocal(nodes, edges, [...activeHidden], scope))
      return
    }
    let alive = true
    setSimError(null)
    simFn(projectId, { hiddenNodeIds: [...activeHidden], scope, direction: 'undirected' })
      .then((res) => {
        if (!alive) return
        if (res.meta?.cancelled) return
        setSimError(null)
        setSimResult(res)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setSimResult(null)
        setSimError(errorMsg(err))
      })
    return () => {
      alive = false
    }
  }, [projectId, activeHidden, nodes, edges, scope])

  const activeSim = useMemo(() => {
    if (activeHidden.size === 0 || simError) return null
    return simResult
  }, [activeHidden, simError, simResult])

  const bridgeCounts = useMemo(() => {
    const map = new Map<string, number>()
    const m = resolvedReport.metric
    for (const b of resolvedReport.bridges) {
      if ((m === 'bridge' && b.is_bridge) || (m === 'disparity' && b.disparity_retained)) {
        map.set(b.source, (map.get(b.source) ?? 0) + 1)
        map.set(b.target, (map.get(b.target) ?? 0) + 1)
      }
    }
    return map
  }, [resolvedReport.bridges, resolvedReport.metric])

  const explanation = metricExplanation(resolvedReport.metric)
  const labelById = useMemo(() => new Map(nodes.map((n) => [n.id, n.label])), [nodes])
  const showEdgeSection = resolvedReport.metric === 'bridge' || resolvedReport.metric === 'disparity'

  return (
    <section
      className="role-metrics-panel"
      role="region"
      aria-label={tr('Phân tích vai trò & điểm nối (B07)')}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '10px 12px',
        background: 'var(--panel-raised, var(--color-surface))',
        border: '1px solid var(--color-border)',
        borderRadius: 10,
        color: 'var(--color-text)',
        fontSize: 12,
        overflowY: 'auto',
        overflowX: 'hidden',
        minWidth: 0,
        maxHeight: '100%'
      }}
    >
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div>
          <strong>{tr('Vai trò & điểm nối')}</strong>
          <div className="muted small">
            {tr('{n} nút · {e} cạnh ({scope})', {
              n: formatNumber(resolvedReport.total_nodes),
              e: formatNumber(resolvedReport.total_edges),
              scope: resolvedReport.meta.projection_unit
            })}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="arch-tool-btn"
            aria-expanded={showMethodTooltip}
            aria-describedby={tooltipId}
            title={explanation.summary}
            onClick={() => setShowMethodTooltip((v) => !v)}
          >
            {tr('Giải thích')}
          </button>
          {onClose && (
            <button type="button" className="arch-tool-btn" aria-label={tr('Đóng bảng vai trò')} onClick={onClose}>
              ×
            </button>
          )}
        </div>
      </header>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
        <label className="arch-filter">
          <span>{tr('Thước đo')}</span>
          <select
            aria-label={tr('Chọn thước đo vai trò')}
            value={metric}
            onChange={(e) => setMetric(e.target.value as RoleMetricKind)}
          >
            {METRIC_ORDER.map((m) => (
              <option key={m} value={m}>
                {metricLabel(m)}
              </option>
            ))}
          </select>
        </label>
        <label className="arch-filter">
          <span>{tr('Phép chiếu')}</span>
          <select
            aria-label={tr('Chọn phép chiếu chỉ số')}
            value={scope}
            onChange={(e) => setScope(e.target.value as RoleProjectionUnit)}
          >
            <option value="file">{tr('Tệp (file)')}</option>
            <option value="module">{tr('Module')}</option>
            <option value="symbol">{tr('Ký hiệu (symbol)')}</option>
            <option value="community">{tr('Cộng đồng')}</option>
          </select>
        </label>
      </div>

      <div
        id={tooltipId}
        role="tooltip"
        style={{
          padding: '8px 10px',
          borderRadius: 8,
          background: 'var(--panel)',
          border: '1px solid var(--color-border)',
          display: showMethodTooltip ? 'flex' : 'none',
          flexDirection: 'column',
          gap: 4
        }}
      >
        <div>
          <strong>{metricLabel(resolvedReport.metric)}</strong> ·{' '}
          <span className="mono">{directionLabel(resolvedReport.meta.graph_direction)}</span>
        </div>
        <p style={{ margin: 0, lineHeight: 1.45 }}>{explanation.summary}</p>
        <div className="mono small muted">{explanation.formula}</div>
        <div className="small muted" style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 10px' }}>
          <span>{tr('Cạnh trùng: {p}', { p: policyLabel(resolvedReport.meta.duplicate_edge_policy) })}</span>
          <span>
            {resolvedReport.meta.approximated
              ? tr('Xấp xỉ ({n} mẫu)', { n: resolvedReport.meta.sample_count ?? 0 })
              : tr('Tính chính xác')}
          </span>
          {resolvedReport.meta.iterations !== null && (
            <span>
              {tr('{n} vòng lặp ({status})', {
                n: resolvedReport.meta.iterations,
                status: resolvedReport.meta.converged ? tr('đã hội tụ') : tr('chưa hội tụ')
              })}
            </span>
          )}
          {resolvedReport.meta.budget_exhausted && (
            <span>{tr('[Hết ngân sách tính]')}</span>
          )}
          {resolvedReport.meta.hub_excluded && (
            <span>{tr('[Đã loại hub]')}</span>
          )}
        </div>
      </div>

      {(resolvedReport.meta.cancelled || resolvedReport.meta.snapshot_label) && (
        <div
          role="status"
          style={{
            padding: '6px 8px',
            borderRadius: 6,
            border: '1px dashed var(--amber)',
            background: 'var(--amber-soft)',
            fontSize: 11
          }}
        >
          {tr('Đang giữ số liệu snapshot ({label}) — không thay thế phần chưa tính bằng 0.', {
            label: resolvedReport.meta.snapshot_label ?? tr('Bản chụp trước')
          })}
        </div>
      )}

      {loading && <p className="muted small" style={{ margin: 0 }}>{tr('Đang tính chỉ số vai trò…')}</p>}
      {error && <p role="alert" className="error small" style={{ margin: 0 }}>{msgText(error)}</p>}
      {simError && (
        <div
          role="alert"
          style={{
            padding: '6px 8px',
            borderRadius: 6,
            border: '1px solid var(--color-error-red)',
            background: 'var(--error-soft)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 8
          }}
        >
          <span className="error small">{msgText(simError)}</span>
          <button type="button" className="arch-tool-btn" onClick={resetHide}>
            {tr('Đặt lại mô phỏng')}
          </button>
        </div>
      )}

      {activeSim && (
        <div
          role="status"
          aria-label={tr('Kết quả mô phỏng ẩn nút')}
          style={{
            padding: '8px 10px',
            borderRadius: 8,
            border: '1px solid var(--color-border)',
            background: 'var(--accent-soft)',
            display: 'flex',
            flexDirection: 'column',
            gap: 4
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <strong>{tr('Mô phỏng ẩn {n} nút', { n: activeSim.hidden_node_ids.length })}</strong>
            <button type="button" className="arch-tool-btn" onClick={resetHide}>
              {tr('Đặt lại mô phỏng')}
            </button>
          </div>
          <div className="small">
            {tr('Thành phần liên thông: {before} → {after} · Cạnh bị đứt: {broken}', {
              before: activeSim.components_before,
              after: activeSim.components_after,
              broken: activeSim.broken_edges
            })}
          </div>
          {activeSim.disconnected_node_ids.length > 0 && (
            <div className="small muted">
              {tr('Nút bị cô lập ({n}): {list}', {
                n: activeSim.disconnected_node_ids.length,
                list: activeSim.disconnected_node_ids
                  .slice(0, 6)
                  .map((id) => labelById.get(id) ?? id)
                  .join(', ')
              })}
            </div>
          )}
        </div>
      )}

      <div style={{ overflowX: 'auto', maxWidth: '100%', minWidth: 0, border: '1px solid var(--color-border)', borderRadius: 6 }}>
        <table role="grid" aria-label={tr('Bảng xếp hạng chỉ số vai trò')} style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }}>
          <thead>
            <tr>
              <th style={{ textAlign: 'left', padding: '5px 4px', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap' }}>#</th>
              <th style={{ textAlign: 'left', padding: '5px 4px', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap' }}>{tr('Nút')}</th>
              <th style={{ textAlign: 'right', padding: '5px 4px', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap' }}>{tr('Giá trị')}</th>
              <th style={{ textAlign: 'right', padding: '5px 4px', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap' }} title={tr('Phân vị')}>
                {tr('Phân vị')}
              </th>
              <th style={{ textAlign: 'left', padding: '5px 4px', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap' }}>{tr('Vai trò cấu trúc')}</th>
              <th style={{ textAlign: 'right', padding: '5px 4px', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap' }}>{tr('Mô phỏng')}</th>
            </tr>
          </thead>
          <tbody>
            {resolvedReport.nodes.slice(0, 100).map((item) => {
              const isHidden = activeHidden.has(item.node_id)
              const tags: string[] = []
              if (item.is_articulation_point) tags.push(tr('[Điểm khớp]'))
              if (item.k_core !== null) tags.push(`k=${item.k_core}`)
              if (item.onion_layer !== null) tags.push(`onion=${item.onion_layer}`)
              if (isHidden) tags.push(tr('[Đang ẩn]'))
              const fullTitle = item.file && item.file !== item.label ? `${item.label} (${item.file})` : item.label
              return (
                <tr
                  key={item.node_id}
                  data-hidden-sim={isHidden ? '1' : '0'}
                  style={{
                    borderBottom: '1px solid var(--color-border)',
                    opacity: isHidden ? 0.65 : 1
                  }}
                >
                  <td style={{ padding: '4px 4px', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{item.rank}</td>
                  <td style={{ padding: '4px 4px', maxWidth: 120 }}>
                    <button
                      type="button"
                      className="link"
                      title={fullTitle}
                      onClick={() => onSelectNode?.(item.node_id)}
                      style={{
                        maxWidth: '100%',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        display: 'inline-block',
                        verticalAlign: 'bottom',
                        textAlign: 'left',
                        textDecoration: isHidden ? 'line-through' : undefined
                      }}
                    >
                      {item.label}
                    </button>
                  </td>
                  <td style={{ padding: '4px 4px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                    {formatMetricCell(item, resolvedReport.metric, bridgeCounts)}
                  </td>
                  <td style={{ padding: '4px 4px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                    {item.percentile === null ? '—' : `P${item.percentile}`}
                  </td>
                  <td style={{ padding: '4px 4px', whiteSpace: 'nowrap' }}>
                    <span className="small muted">{tags.length > 0 ? tags.join(' · ') : '—'}</span>
                  </td>
                  <td style={{ padding: '4px 4px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <button
                      type="button"
                      className="arch-tool-btn"
                      aria-pressed={isHidden}
                      style={{ whiteSpace: 'nowrap', fontSize: 11, padding: '0 6px', minHeight: 22 }}
                      onClick={() => toggleHide(item.node_id)}
                    >
                      {isHidden ? tr('Hiện lại') : tr('Ẩn mô phỏng')}
                    </button>
                  </td>
                </tr>
              )
            })}
            {resolvedReport.nodes.length === 0 && (
              <tr>
                <td colSpan={6} className="muted" style={{ padding: '8px 6px' }}>
                  {tr('Chưa có nút nào trong phạm vi này.')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {showEdgeSection && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <strong className="small">
            {resolvedReport.metric === 'bridge'
              ? tr('Cạnh cầu ({n})', { n: resolvedReport.bridges.filter((b) => b.is_bridge).length })
              : tr('Lọc Disparity ({kept}/{total} cạnh giữ lại)', {
                  kept: resolvedReport.disparity_retained_edges ?? resolvedReport.bridges.filter((b) => b.disparity_retained).length,
                  total: resolvedReport.disparity_total_edges ?? resolvedReport.bridges.length
                })}
          </strong>
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 4 }}>
            {resolvedReport.bridges.slice(0, 60).map((b) => (
              <li
                key={`${b.source}->${b.target}`}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                  padding: '3px 6px',
                  border: '1px solid var(--color-border)',
                  borderRadius: 6
                }}
              >
                <button
                  type="button"
                  className="link small"
                  onClick={() => onSelectEdge?.(b.source, b.target)}
                >
                  {`${b.source_label ?? b.source} → ${b.target_label ?? b.target}`}
                </button>
                <span className="small muted" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {b.is_bridge ? `${tr('[Cầu]')} · ` : ''}
                  {`w=${b.weight}`}
                  {b.disparity_alpha != null ? ` · α=${formatNumber(b.disparity_alpha, { maximumFractionDigits: 3 })}` : ''}
                  {b.disparity_retained !== undefined ? ` · ${b.disparity_retained ? tr('Giữ') : tr('Lọc')}` : ''}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
