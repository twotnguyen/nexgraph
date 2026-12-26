import type { ArchEvidence, MapNode, ProjectMap } from '@nexgraph/contracts/graph-types'
import type {
  AtlasEdgeEvidence,
  AtlasGraphPayload,
  AtlasNodeMetric,
  AtlasStopScene
} from '@nexgraph/contracts/m5-extensions'

export interface AtlasPoint {
  x: number
  y: number
}

export interface AtlasNodeLayout extends AtlasNodeMetric {
  x: number
  y: number
  radius: number
  layer: string
  communityLabel: string
}

export interface AtlasNode3DLayout extends AtlasNodeLayout {
  x3d: number
  y3d: number
  z3d: number
  layerIndex: number
  colorIndex: number
}

export interface Atlas3DGeometry {
  nodes: AtlasNode3DLayout[]
  nodeById: Map<string, AtlasNode3DLayout>
  layers: string[]
  clusterCount: number
}

export interface AtlasProjectedPoint {
  x: number
  y: number
  z: number
  scale: number
}

export interface AtlasVideoCodecSupport {
  supported: boolean
  mimeType: string | null
  license: 'apache-clean-native-webm'
}

export interface AtlasClusterRing {
  id: string
  label: string
  cx: number
  cy: number
  radius: number
  nodeCount: number
  colorIndex: number
}

export interface AtlasLayoutGeometry {
  width: number
  height: number
  nodes: AtlasNodeLayout[]
  nodeById: Map<string, AtlasNodeLayout>
  clusters: AtlasClusterRing[]
}

export interface AtlasFilterOptions {
  searchQuery: string
  layerFilter: string
  communityFilter: string
  evidenceOnly: boolean
  selectedNodeId: string | null
  payloadHiddenReason?: string | null
}

export interface AtlasFilterResult {
  visibleNodes: AtlasNodeMetric[]
  visibleNodeIds: Set<string>
  visibleEdges: AtlasEdgeEvidence[]
  selectedHiddenReason: string | null
}

export interface AtlasSceneResolution {
  scene: AtlasStopScene
  presentFocusIds: string[]
  hiddenFocusIds: string[]
  missingFocusIds: string[]
  hiddenReason: string | null
}

const DEFAULT_WIDTH = 860
const DEFAULT_HEIGHT = 540
const UNGROUPED_CLUSTER_ID = '__ungrouped__'

/** Suy ra tầng kiến trúc (layer) tất định từ role hoặc đường dẫn/loại nút. */
export function inferAtlasLayer(node: {
  id: string
  label: string
  kind: string
  role?: string | null
}): string {
  const explicitRole = node.role?.trim()
  if (explicitRole) return explicitRole

  const hay = `${node.id} ${node.label}`.toLowerCase()
  if (/\b(test|spec|__tests__|tests)\b/.test(hay)) return 'tests'
  if (/\b(ui|view|screen|page|widget|component|controller|route|router|api|endpoint|handler)\b/.test(hay)) {
    return 'presentation'
  }
  if (/\b(service|usecase|application|workflow|orchestrator|auth|session)\b/.test(hay)) {
    return 'application'
  }
  if (/\b(domain|entity|model|core|schema|contract)\b/.test(hay)) {
    return 'domain'
  }
  if (/\b(repo|repository|store|db|database|sql|sqlite|migration|dao)\b/.test(hay)) {
    return 'data'
  }
  if (/\b(infra|adapter|config|queue|worker|client|platform|preload|ipc)\b/.test(hay)) {
    return 'infrastructure'
  }
  return node.kind || 'module'
}

let cachedWebGLSupport: boolean | null = null

/** Kiểm tra an toàn khả năng dùng WebGL trong môi trường trình duyệt hiện tại (có giải phóng context tránh rò tài nguyên). */
export function probeWebGLSupport(): boolean {
  if (typeof document === 'undefined') return false
  if (cachedWebGLSupport !== null) return cachedWebGLSupport
  try {
    const canvas = document.createElement('canvas')
    if (typeof canvas.getContext !== 'function') {
      cachedWebGLSupport = false
      return false
    }
    const gl = (canvas.getContext('webgl2') ?? canvas.getContext('webgl') ?? canvas.getContext('experimental-webgl')) as
      | (WebGLRenderingContext & { getExtension?: (name: string) => { loseContext?: () => void } | null })
      | null
    const supported = Boolean(gl)
    if (gl && typeof gl.getExtension === 'function') {
      try {
        gl.getExtension('WEBGL_lose_context')?.loseContext?.()
      } catch {
        // Bỏ qua nếu môi trường không có WEBGL_lose_context
      }
    }
    cachedWebGLSupport = supported
    return supported
  } catch {
    cachedWebGLSupport = false
    return false
  }
}

/** Kiểm tra codec video WebM sạch giấy phép (chỉ VP9/VP8 trình duyệt, cấm tuyệt đối H.264/libx264/ffmpeg-static GPL). */
export function probeVideoCodecSupport(): AtlasVideoCodecSupport {
  if (typeof window === 'undefined' || typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return { supported: false, mimeType: null, license: 'apache-clean-native-webm' }
  }
  const candidates = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'] as const
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) {
        return { supported: true, mimeType: mime, license: 'apache-clean-native-webm' }
      }
    } catch {
      // bỏ qua mime không hợp lệ trên môi trường đích
    }
  }
  return { supported: false, mimeType: null, license: 'apache-clean-native-webm' }
}

/** Kiểm tra chuẩn hợp đồng AtlasGraphPayload trả về từ Engine. */
export function normalizeAtlasPayload(raw: unknown): AtlasGraphPayload | null {
  if (!raw || typeof raw !== 'object') return null
  const candidate = raw as Partial<AtlasGraphPayload>
  if (candidate.view !== 'atlas') return null
  if (!Array.isArray(candidate.nodes) || !Array.isArray(candidate.edges)) return null
  return {
    view: 'atlas',
    mode: candidate.mode === 'list' ? 'list' : candidate.mode === '3d' ? '3d' : '2d',
    reduced_motion: Boolean(candidate.reduced_motion),
    webgl_available: candidate.webgl_available !== false,
    nodes: candidate.nodes,
    edges: candidate.edges,
    scenes: Array.isArray(candidate.scenes) ? candidate.scenes : [],
    selected_hidden_reason: candidate.selected_hidden_reason ?? null
  }
}

function primaryEdgeRelation(types: Record<string, number>): string {
  if ((types.IMPORTS ?? 0) > 0) return 'IMPORTS'
  const sorted = Object.entries(types).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  return sorted[0]?.[0] ?? 'IMPORTS'
}

function buildDefaultScenes(
  nodes: readonly AtlasNodeMetric[],
  edges: readonly AtlasEdgeEvidence[]
): AtlasStopScene[] {
  if (nodes.length === 0) return []
  const degree = new Map<string, number>()
  for (const e of edges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + e.weight)
    degree.set(e.target, (degree.get(e.target) ?? 0) + e.weight)
  }
  const byHub = [...nodes].sort(
    (a, b) =>
      (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) ||
      b.file_count - a.file_count ||
      a.id.localeCompare(b.id)
  )
  const scenes: AtlasStopScene[] = [
    {
      scene_id: 'atlas-scene-1',
      title: 'Toàn cảnh các cụm chính',
      focus_node_ids: byHub.slice(0, Math.min(3, byHub.length)).map((n) => n.id),
      hidden_reason: null
    }
  ]

  const evidencedTargets = new Set<string>()
  for (const e of edges) {
    if (e.has_evidence) {
      evidencedTargets.add(e.source)
      evidencedTargets.add(e.target)
    }
  }
  const scene2Ids =
    evidencedTargets.size > 0
      ? [...evidencedTargets].sort().slice(0, 3)
      : byHub.slice(Math.min(1, byHub.length - 1), Math.min(4, byHub.length)).map((n) => n.id)
  if (scene2Ids.length > 0) {
    scenes.push({
      scene_id: 'atlas-scene-2',
      title: evidencedTargets.size > 0 ? 'Cạnh import có bằng chứng nguồn' : 'Nhánh liên kết trọng tâm',
      focus_node_ids: scene2Ids,
      hidden_reason: null
    })
  }

  const tailIds = byHub.slice(-Math.min(2, byHub.length)).map((n) => n.id)
  if (tailIds.length > 0) {
    scenes.push({
      scene_id: 'atlas-scene-3',
      title: 'Điểm cuối & mô-đun lá',
      focus_node_ids: tailIds,
      hidden_reason: null
    })
  }
  return scenes
}

/** Dựng AtlasGraphPayload tất định từ ProjectMap khi chưa gọi riêng endpoint view='atlas'. */
export function buildAtlasPayloadFromMap(
  map: ProjectMap,
  opts?: {
    webglAvailable?: boolean
    reducedMotion?: boolean
    scenes?: AtlasStopScene[]
    evidenceByEdgeKey?: ReadonlyMap<string, ArchEvidence[]>
  }
): AtlasGraphPayload {
  const incidentWeight = new Map<string, number>()
  for (const e of map.edges) {
    incidentWeight.set(e.source, (incidentWeight.get(e.source) ?? 0) + e.weight)
    incidentWeight.set(e.target, (incidentWeight.get(e.target) ?? 0) + e.weight)
  }
  const maxIncident = Math.max(1, ...incidentWeight.values())

  const nodes: AtlasNodeMetric[] = map.nodes.map((n: MapNode) => {
    const rawWeight = incidentWeight.get(n.id) ?? 0
    return {
      id: n.id,
      label: n.label,
      kind: n.kind,
      community_id: n.community != null ? String(n.community) : null,
      file_count: n.files,
      symbol_count: n.symbols,
      coupling_score: Number((rawWeight / maxIncident).toFixed(3)),
      role: inferAtlasLayer({ id: n.id, label: n.label, kind: n.kind }),
      visible: true
    }
  })

  const edges: AtlasEdgeEvidence[] = map.edges.map((e) => {
    const key = `${e.source}\0${e.target}`
    const items = opts?.evidenceByEdgeKey?.get(key)
    const first = items && items.length > 0 ? items[0] : undefined
    return {
      source: e.source,
      target: e.target,
      relation: primaryEdgeRelation(e.types),
      weight: e.weight,
      has_evidence: Boolean(first),
      evidence_file: first?.file ?? null,
      evidence_line: first?.line ?? null
    }
  })

  const webglAvailable = opts?.webglAvailable ?? true
  const reducedMotion = opts?.reducedMotion ?? false
  return {
    view: 'atlas',
    mode: !webglAvailable ? 'list' : '2d',
    reduced_motion: reducedMotion,
    webgl_available: webglAvailable,
    nodes,
    edges,
    scenes: opts?.scenes ?? buildDefaultScenes(nodes, edges),
    selected_hidden_reason: null
  }
}

/** Tính bố cục Atlas vòng tròn 2D tất định theo cụm (tách biệt hoàn toàn khỏi stop_scenes). */
export function computeCircularAtlasLayout(
  nodes: readonly AtlasNodeMetric[],
  opts?: {
    width?: number
    height?: number
    communityLabels?: ReadonlyMap<string, string>
  }
): AtlasLayoutGeometry {
  const width = opts?.width ?? DEFAULT_WIDTH
  const height = opts?.height ?? DEFAULT_HEIGHT
  const cxStage = width / 2
  const cyStage = height / 2
  const nodeById = new Map<string, AtlasNodeLayout>()

  if (nodes.length === 0) {
    return { width, height, nodes: [], nodeById, clusters: [] }
  }

  const buckets = new Map<string, AtlasNodeMetric[]>()
  for (const n of nodes) {
    const cid = n.community_id?.trim() ? n.community_id.trim() : UNGROUPED_CLUSTER_ID
    const list = buckets.get(cid) ?? []
    list.push(n)
    buckets.set(cid, list)
  }

  const sortedClusters = [...buckets.entries()].sort((a, b) => {
    if (a[0] === UNGROUPED_CLUSTER_ID && b[0] !== UNGROUPED_CLUSTER_ID) return 1
    if (b[0] === UNGROUPED_CLUSTER_ID && a[0] !== UNGROUPED_CLUSTER_ID) return -1
    return b[1].length - a[1].length || a[0].localeCompare(b[0])
  })

  const layoutNodes: AtlasNodeLayout[] = []
  const clusters: AtlasClusterRing[] = []
  const minDim = Math.min(width, height)
  const singleCluster = sortedClusters.length === 1

  sortedClusters.forEach(([cid, members], cIdx) => {
    const sortedMembers = [...members].sort(
      (a, b) => b.symbol_count - a.symbol_count || b.file_count - a.file_count || a.id.localeCompare(b.id)
    )
    const label =
      opts?.communityLabels?.get(cid) ??
      (cid === UNGROUPED_CLUSTER_ID ? 'Chưa phân cụm' : `Cụm ${cid}`)

    let clusterCx = cxStage
    let clusterCy = cyStage
    let clusterRadius: number

    if (singleCluster) {
      clusterRadius = minDim * 0.36
    } else {
      const macroRadius = minDim * 0.31
      const cAngle = -Math.PI / 2 + (2 * Math.PI * cIdx) / sortedClusters.length
      clusterCx = cxStage + Math.cos(cAngle) * macroRadius
      clusterCy = cyStage + Math.sin(cAngle) * macroRadius
      clusterRadius = Math.max(46, Math.min(minDim * 0.19, 34 + sortedMembers.length * 10))
    }

    clusters.push({
      id: cid,
      label,
      cx: Number(clusterCx.toFixed(2)),
      cy: Number(clusterCy.toFixed(2)),
      radius: Number(clusterRadius.toFixed(2)),
      nodeCount: sortedMembers.length,
      colorIndex: cIdx
    })

    if (sortedMembers.length === 1) {
      const m = sortedMembers[0]
      const radius = Math.max(9, Math.min(20, 8 + Math.sqrt(Math.max(1, m.file_count)) * 1.6))
      const placed: AtlasNodeLayout = {
        ...m,
        x: Number(clusterCx.toFixed(2)),
        y: Number(clusterCy.toFixed(2)),
        radius: Number(radius.toFixed(2)),
        layer: inferAtlasLayer(m),
        communityLabel: label
      }
      layoutNodes.push(placed)
      nodeById.set(placed.id, placed)
      return
    }

    const innerRingRadius = Math.max(22, clusterRadius * 0.64)
    sortedMembers.forEach((m, mIdx) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * mIdx) / sortedMembers.length
      const ringScale = sortedMembers.length > 8 && mIdx % 2 === 1 ? 0.56 : 1
      const r = innerRingRadius * ringScale
      const radius = Math.max(8, Math.min(19, 7 + Math.sqrt(Math.max(1, m.file_count)) * 1.6))
      const placed: AtlasNodeLayout = {
        ...m,
        x: Number((clusterCx + Math.cos(angle) * r).toFixed(2)),
        y: Number((clusterCy + Math.sin(angle) * r).toFixed(2)),
        radius: Number(radius.toFixed(2)),
        layer: inferAtlasLayer(m),
        communityLabel: label
      }
      layoutNodes.push(placed)
      nodeById.set(placed.id, placed)
    })
  })

  return { width, height, nodes: layoutNodes, nodeById, clusters }
}

const LAYER_ELEVATION_ORDER = [
  'presentation',
  'application',
  'domain',
  'data',
  'infrastructure',
  'module',
  'directory',
  'file',
  'tests'
]

/**
 * Tính toạ độ Atlas 3D phân tầng theo kiến trúc (trục Y = tầng kiến trúc, góc phương vị = cụm, bán kính = mật độ).
 * Giữ 100% cùng tập ID nút và cụm với Atlas 2D/Danh sách, không phụ thuộc thư viện 3D ngoài (Apache-2.0 thuần).
 */
export function computeAtlas3DLayout(
  nodes: readonly AtlasNodeMetric[],
  opts?: {
    communityLabels?: ReadonlyMap<string, string>
  }
): Atlas3DGeometry {
  const flat = computeCircularAtlasLayout(nodes, { communityLabels: opts?.communityLabels })
  if (flat.nodes.length === 0) {
    return { nodes: [], nodeById: new Map(), layers: [], clusterCount: 0 }
  }

  const layerSet = new Set<string>(flat.nodes.map((n) => n.layer))
  const orderedLayers = [...layerSet].sort((a, b) => {
    const ia = LAYER_ELEVATION_ORDER.indexOf(a)
    const ib = LAYER_ELEVATION_ORDER.indexOf(b)
    if (ia !== -1 && ib !== -1) return ia - ib
    if (ia !== -1) return -1
    if (ib !== -1) return 1
    return a.localeCompare(b)
  })
  const layerIndexMap = new Map(orderedLayers.map((l, idx) => [l, idx]))
  const clusterIndexMap = new Map(flat.clusters.map((c, idx) => [c.id, idx]))
  const clusterAngleMap = new Map(
    flat.clusters.map((c, idx) => [c.id, -Math.PI / 2 + (2 * Math.PI * idx) / Math.max(1, flat.clusters.length)])
  )

  const membersByCluster = new Map<string, AtlasNodeLayout[]>()
  for (const n of flat.nodes) {
    const cid = n.community_id?.trim() ? n.community_id.trim() : UNGROUPED_CLUSTER_ID
    const list = membersByCluster.get(cid) ?? []
    list.push(n)
    membersByCluster.set(cid, list)
  }

  const nodes3d: AtlasNode3DLayout[] = []
  const nodeById = new Map<string, AtlasNode3DLayout>()
  const midLayer = (orderedLayers.length - 1) / 2
  const layerStepY = orderedLayers.length > 1 ? Math.min(82, 220 / (orderedLayers.length - 1)) : 0

  for (const [cid, members] of membersByCluster.entries()) {
    const cIdx = clusterIndexMap.get(cid) ?? 0
    const baseAngle = clusterAngleMap.get(cid) ?? 0
    const macroR = flat.clusters.length <= 1 ? 0 : 145
    const clusterCx = Math.cos(baseAngle) * macroR
    const clusterCz = Math.sin(baseAngle) * macroR
    const innerR = members.length <= 1 ? 0 : Math.min(92, 34 + members.length * 7)

    members.forEach((m, mIdx) => {
      const lIdx = layerIndexMap.get(m.layer) ?? 0
      const localAngle = baseAngle + (2 * Math.PI * mIdx) / Math.max(1, members.length)
      const ringScale = members.length > 8 && mIdx % 2 === 1 ? 0.58 : 1
      const x3d = Number((clusterCx + Math.cos(localAngle) * innerR * ringScale).toFixed(2))
      const z3d = Number((clusterCz + Math.sin(localAngle) * innerR * ringScale).toFixed(2))
      // Tầng presentation ở trên (y âm trên canvas), data/tests ở dưới (y dương)
      const y3d = Number(((lIdx - midLayer) * layerStepY).toFixed(2))
      const placed: AtlasNode3DLayout = {
        ...m,
        x3d,
        y3d,
        z3d,
        layerIndex: lIdx,
        colorIndex: cIdx
      }
      nodes3d.push(placed)
      nodeById.set(placed.id, placed)
    })
  }

  return {
    nodes: nodes3d,
    nodeById,
    layers: orderedLayers,
    clusterCount: flat.clusters.length
  }
}

/** Phép chiếu phối cảnh 3D → 2D tất định (xoay yaw quanh trục Y, pitch quanh trục X). */
export function projectAtlas3DPoint(
  x3d: number,
  y3d: number,
  z3d: number,
  cam: { yaw: number; pitch: number; zoom: number; width: number; height: number; focal?: number }
): AtlasProjectedPoint {
  const cosY = Math.cos(cam.yaw)
  const sinY = Math.sin(cam.yaw)
  const rx = x3d * cosY - z3d * sinY
  const rz1 = x3d * sinY + z3d * cosY

  const cosP = Math.cos(cam.pitch)
  const sinP = Math.sin(cam.pitch)
  const ry = y3d * cosP - rz1 * sinP
  const rz = y3d * sinP + rz1 * cosP

  const focal = cam.focal ?? 620
  const depth = Math.max(140, focal + rz + 260)
  const scale = (focal / depth) * cam.zoom
  return {
    x: cam.width / 2 + rx * scale,
    y: cam.height / 2 + ry * scale,
    z: rz,
    scale
  }
}

/** Áp bộ lọc tìm kiếm theo tên/tầng/cụm & giữ nguyên lý do ẩn nút đang chọn (không thay nút khác). */
export function applyAtlasFilters(
  nodes: readonly AtlasNodeMetric[],
  edges: readonly AtlasEdgeEvidence[],
  filter: AtlasFilterOptions
): AtlasFilterResult {
  const query = filter.searchQuery.trim().toLowerCase()
  const layer = filter.layerFilter
  const community = filter.communityFilter

  const visibleNodes = nodes.filter((n) => {
    if (!n.visible) return false
    const nodeLayer = inferAtlasLayer(n)
    if (layer && layer !== 'all' && nodeLayer !== layer) return false
    const nodeCom = n.community_id?.trim() ? n.community_id.trim() : UNGROUPED_CLUSTER_ID
    if (community && community !== 'all' && nodeCom !== community) return false
    if (query) {
      const hay = `${n.label} ${n.id} ${nodeLayer} ${n.kind} ${n.community_id ?? ''}`.toLowerCase()
      if (!hay.includes(query)) return false
    }
    return true
  })

  const visibleNodeIds = new Set(visibleNodes.map((n) => n.id))
  const visibleEdges = edges.filter((e) => {
    if (filter.evidenceOnly && !e.has_evidence) return false
    return visibleNodeIds.has(e.source) && visibleNodeIds.has(e.target)
  })

  let selectedHiddenReason: string | null = null
  if (filter.selectedNodeId) {
    const selectedNode = nodes.find((n) => n.id === filter.selectedNodeId)
    if (!selectedNode) {
      selectedHiddenReason = filter.payloadHiddenReason ?? `Nút ${filter.selectedNodeId} không tồn tại trong đồ thị hiện tại.`
    } else if (!selectedNode.visible) {
      selectedHiddenReason =
        filter.payloadHiddenReason ??
        `Nút "${selectedNode.label}" (${selectedNode.id}) đang bị ẩn bởi cấu hình dữ liệu Atlas.`
    } else if (!visibleNodeIds.has(selectedNode.id)) {
      const reasons: string[] = []
      const nodeLayer = inferAtlasLayer(selectedNode)
      const nodeCom = selectedNode.community_id?.trim() ? selectedNode.community_id.trim() : UNGROUPED_CLUSTER_ID
      if (layer && layer !== 'all' && nodeLayer !== layer) {
        reasons.push(`bộ lọc tầng "${layer}" (nút thuộc tầng "${nodeLayer}")`)
      }
      if (community && community !== 'all' && nodeCom !== community) {
        reasons.push(`bộ lọc cụm "${community}"`)
      }
      if (query) {
        reasons.push(`từ khóa tìm kiếm "${filter.searchQuery.trim()}"`)
      }
      selectedHiddenReason =
        filter.payloadHiddenReason ??
        `Nút "${selectedNode.label}" (${selectedNode.id}) đang bị ẩn do ${reasons.join(' và ') || 'bộ lọc hiện tại'}.`
    }
  } else if (filter.payloadHiddenReason) {
    selectedHiddenReason = filter.payloadHiddenReason
  }

  return {
    visibleNodes,
    visibleNodeIds,
    visibleEdges,
    selectedHiddenReason
  }
}

/** Đối chiếu các ID trọng tâm của cảnh dừng (stop_scene) mà không làm biến đổi tập ID. */
export function resolveAtlasScene(
  scene: AtlasStopScene,
  nodes: readonly AtlasNodeMetric[],
  visibleNodeIds: ReadonlySet<string>,
  payloadHiddenReason?: string | null
): AtlasSceneResolution {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const presentFocusIds: string[] = []
  const hiddenFocusIds: string[] = []
  const missingFocusIds: string[] = []

  for (const id of scene.focus_node_ids) {
    const node = byId.get(id)
    if (!node) {
      missingFocusIds.push(id)
    } else if (!node.visible || !visibleNodeIds.has(id)) {
      hiddenFocusIds.push(id)
    } else {
      presentFocusIds.push(id)
    }
  }

  let hiddenReason: string | null = scene.hidden_reason ?? payloadHiddenReason ?? null
  if (!hiddenReason && (hiddenFocusIds.length > 0 || missingFocusIds.length > 0)) {
    const parts: string[] = []
    if (hiddenFocusIds.length > 0) {
      parts.push(`đang bị ẩn bởi bộ lọc: ${hiddenFocusIds.join(', ')}`)
    }
    if (missingFocusIds.length > 0) {
      parts.push(`không có trong khung đồ thị hiện tại: ${missingFocusIds.join(', ')}`)
    }
    hiddenReason = `Cảnh "${scene.title}" giữ nguyên ID gốc nhưng một số nút ${parts.join('; ')}.`
  }

  return {
    scene,
    presentFocusIds,
    hiddenFocusIds,
    missingFocusIds,
    hiddenReason
  }
}
