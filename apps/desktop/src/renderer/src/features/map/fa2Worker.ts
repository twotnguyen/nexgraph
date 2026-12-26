import Graph from 'graphology'
import forceAtlas2 from 'graphology-layout-forceatlas2'

export const FA2_ITERATIONS = 100

export const fa2IterationsFor = (nodeCount: number): number =>
  nodeCount > 3000 ? 30 : nodeCount > 1000 ? 60 : FA2_ITERATIONS

export type SigmaLayoutKind = 'force' | 'tree' | 'circles' | 'noverlap'

export interface SigmaLayoutNodeInput {
  id: string
  size: number
  community: number | null
  x?: number
  y?: number
}

export interface SigmaLayoutEdgeInput {
  source: string
  target: string
  weight: number
}

export interface SigmaLayoutRequest {
  generation: number
  layout: SigmaLayoutKind
  nodeIds: string[]
  nodes: SigmaLayoutNodeInput[]
  edges: SigmaLayoutEdgeInput[]
}

export interface SigmaLayoutResponse {
  generation: number
  layout: SigmaLayoutKind
  positions: Record<string, { x: number; y: number }>
  edgeHash: string
}

export function computeSigmaEdgeHash(edges: readonly { source: string; target: string; weight?: number }[]): string {
  const keys = edges
    .map((e) => `${e.source}\0${e.target}`)
    .sort()
  // Băm FNV-1a 64-bit kết hợp độ dài (nhanh, thuần JS cho Worker + Main thread, kiểm bất biến tập cạnh).
  let h1 = 0x811c9dc5
  let h2 = 0x811c9dc5
  for (let i = 0; i < keys.length; i++) {
    const s = keys[i]
    for (let j = 0; j < s.length; j++) {
      const c = s.charCodeAt(j)
      h1 ^= c
      h1 = Math.imul(h1, 0x01000193)
      h2 ^= (c + i) & 0xff
      h2 = Math.imul(h2, 0x01000193)
    }
    h1 ^= 0x0a
    h1 = Math.imul(h1, 0x01000193)
  }
  return `${keys.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

function seedPositions(nodes: readonly SigmaLayoutNodeInput[]): Record<string, { x: number; y: number }> {
  const pos: Record<string, { x: number; y: number }> = {}
  const total = Math.max(nodes.length, 1)
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (typeof n.x === 'number' && Number.isFinite(n.x) && typeof n.y === 'number' && Number.isFinite(n.y)) {
      pos[n.id] = { x: n.x, y: n.y }
      continue
    }
    const angle = (2 * Math.PI * i) / total
    const ring = 1 + ((n.community ?? 0) % 10)
    pos[n.id] = { x: Math.cos(angle) * ring, y: Math.sin(angle) * ring }
  }
  return pos
}

function layoutForce(nodes: readonly SigmaLayoutNodeInput[], edges: readonly SigmaLayoutEdgeInput[]): Record<string, { x: number; y: number }> {
  const seeds = seedPositions(nodes)
  if (nodes.length <= 1) return seeds
  const graph = new Graph({ type: 'directed', multi: false })
  for (const n of nodes) {
    const p = seeds[n.id]
    graph.addNode(n.id, { x: p.x, y: p.y, size: n.size })
  }
  for (const e of edges) {
    if (e.source === e.target) continue
    if (!graph.hasNode(e.source) || !graph.hasNode(e.target)) continue
    if (!graph.hasDirectedEdge(e.source, e.target)) {
      graph.addDirectedEdge(e.source, e.target, { weight: Math.max(1, e.weight) })
    }
  }
  forceAtlas2.assign(graph, {
    iterations: fa2IterationsFor(graph.order),
    settings: forceAtlas2.inferSettings(graph)
  })
  const out: Record<string, { x: number; y: number }> = {}
  graph.forEachNode((id, attrs) => {
    const rawX = Number(attrs.x)
    const rawY = Number(attrs.y)
    const seed = seeds[id] ?? { x: 0, y: 0 }
    out[id] = {
      x: Number.isFinite(rawX) ? rawX : seed.x,
      y: Number.isFinite(rawY) ? rawY : seed.y
    }
  })
  return out
}

function layoutTree(nodes: readonly SigmaLayoutNodeInput[], edges: readonly SigmaLayoutEdgeInput[]): Record<string, { x: number; y: number }> {
  if (nodes.length === 0) return {}
  const nodeIds = nodes.map((n) => n.id)
  const idSet = new Set(nodeIds)
  const inDegree = new Map<string, number>()
  const adj = new Map<string, string[]>()
  for (const id of nodeIds) {
    inDegree.set(id, 0)
    adj.set(id, [])
  }
  for (const e of edges) {
    if (!idSet.has(e.source) || !idSet.has(e.target) || e.source === e.target) continue
    adj.get(e.source)?.push(e.target)
    inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1)
  }

  const roots = nodeIds.filter((id) => (inDegree.get(id) ?? 0) === 0)
  if (roots.length === 0) {
    const sorted = [...nodeIds].sort((a, b) => (adj.get(b)?.length ?? 0) - (adj.get(a)?.length ?? 0) || a.localeCompare(b))
    roots.push(sorted[0])
  }

  const depth = new Map<string, number>()
  const queue: string[] = []
  for (const r of roots) {
    depth.set(r, 0)
    queue.push(r)
  }
  let qi = 0
  while (qi < queue.length) {
    const cur = queue[qi++]
    const d = depth.get(cur) ?? 0
    for (const next of adj.get(cur) ?? []) {
      if (!depth.has(next)) {
        depth.set(next, d + 1)
        queue.push(next)
      }
    }
  }
  for (const id of nodeIds) {
    if (!depth.has(id)) depth.set(id, 0)
  }

  const levels = new Map<number, string[]>()
  for (const id of nodeIds) {
    const d = depth.get(id) ?? 0
    const bucket = levels.get(d) ?? []
    bucket.push(id)
    levels.set(d, bucket)
  }

  const out: Record<string, { x: number; y: number }> = {}
  const levelStep = 14
  const siblingStep = 10
  for (const [d, ids] of levels.entries()) {
    const startX = -((ids.length - 1) * siblingStep) / 2
    ids.forEach((id, idx) => {
      out[id] = { x: startX + idx * siblingStep, y: -d * levelStep }
    })
  }
  return out
}

function layoutCircles(nodes: readonly SigmaLayoutNodeInput[]): Record<string, { x: number; y: number }> {
  if (nodes.length === 0) return {}
  const groups = new Map<number, SigmaLayoutNodeInput[]>()
  const ungrouped: SigmaLayoutNodeInput[] = []
  for (const n of nodes) {
    if (n.community == null) {
      ungrouped.push(n)
    } else {
      const list = groups.get(n.community) ?? []
      list.push(n)
      groups.set(n.community, list)
    }
  }
  const orderedGroups = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0] - b[0])
  if (ungrouped.length > 0) orderedGroups.push([-1, ungrouped])

  const out: Record<string, { x: number; y: number }> = {}
  if (orderedGroups.length <= 1) {
    const radius = Math.max(8, nodes.length * 1.4)
    nodes.forEach((n, idx) => {
      const angle = (2 * Math.PI * idx) / Math.max(1, nodes.length)
      out[n.id] = { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius }
    })
    return out
  }

  const macroRadius = Math.max(16, orderedGroups.length * 8)
  orderedGroups.forEach(([, members], gIdx) => {
    const gAngle = (2 * Math.PI * gIdx) / orderedGroups.length
    const cx = Math.cos(gAngle) * macroRadius
    const cy = Math.sin(gAngle) * macroRadius
    const subRadius = members.length === 1 ? 0 : Math.max(4, members.length * 1.2)
    members.forEach((m, mIdx) => {
      const mAngle = (2 * Math.PI * mIdx) / Math.max(1, members.length)
      out[m.id] = { x: cx + Math.cos(mAngle) * subRadius, y: cy + Math.sin(mAngle) * subRadius }
    })
  })
  return out
}

function layoutNoverlap(nodes: readonly SigmaLayoutNodeInput[], edges: readonly SigmaLayoutEdgeInput[]): Record<string, { x: number; y: number }> {
  // Bắt đầu từ toạ độ hiện có (nếu đủ) hoặc seed ForceAtlas2 nhẹ, rồi đẩy tách nút chồng lấn.
  const hasExisting = nodes.every((n) => typeof n.x === 'number' && Number.isFinite(n.x) && typeof n.y === 'number' && Number.isFinite(n.y))
  const pos = hasExisting ? seedPositions(nodes) : layoutForce(nodes, edges)
  if (nodes.length <= 1) return pos

  const ids = nodes.map((n) => n.id)
  const radii = new Map(nodes.map((n) => [n.id, Math.max(2, n.size * 0.6)]))
  const iterations = nodes.length > 1500 ? 15 : 35
  const margin = 3.5

  for (let iter = 0; iter < iterations; iter++) {
    let moved = false
    for (let i = 0; i < ids.length; i++) {
      const a = ids[i]
      const pa = pos[a]
      const ra = radii.get(a) ?? 4
      for (let j = i + 1; j < ids.length; j++) {
        const b = ids[j]
        const pb = pos[b]
        const rb = radii.get(b) ?? 4
        const minDist = ra + rb + margin
        let dx = pb.x - pa.x
        let dy = pb.y - pa.y
        let dist = Math.hypot(dx, dy)
        if (dist < minDist) {
          if (dist < 1e-4) {
            dx = Math.cos(i + j + 1) * 0.1
            dy = Math.sin(i + j + 1) * 0.1
            dist = Math.hypot(dx, dy) || 0.1
          }
          const push = (minDist - dist) * 0.5
          const ux = (dx / dist) * push
          const uy = (dy / dist) * push
          pa.x -= ux
          pa.y -= uy
          pb.x += ux
          pb.y += uy
          moved = true
        }
      }
    }
    if (!moved) break
  }
  return pos
}

export function computeSigmaLayout(req: SigmaLayoutRequest): SigmaLayoutResponse {
  const edgeHash = computeSigmaEdgeHash(req.edges)
  let positions: Record<string, { x: number; y: number }>
  if (req.layout === 'tree') {
    positions = layoutTree(req.nodes, req.edges)
  } else if (req.layout === 'circles') {
    positions = layoutCircles(req.nodes)
  } else if (req.layout === 'noverlap') {
    positions = layoutNoverlap(req.nodes, req.edges)
  } else {
    positions = layoutForce(req.nodes, req.edges)
  }
  return {
    generation: req.generation,
    layout: req.layout,
    positions,
    edgeHash
  }
}

// Chỉ đăng ký listener khi chạy trong Web Worker (không gắn vào `window` của trình duyệt/jsdom).
if (typeof window === 'undefined' && typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  self.onmessage = (event: MessageEvent<SigmaLayoutRequest>) => {
    const response = computeSigmaLayout(event.data)
    self.postMessage(response)
  }
}
