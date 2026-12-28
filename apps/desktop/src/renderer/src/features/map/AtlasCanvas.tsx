import type { ArchEvidence, ProjectMap } from '@nexgraph/contracts/graph-types'
import type { AtlasEdgeEvidence, AtlasGraphPayload, AtlasNodeMetric } from '@nexgraph/contracts/m5-extensions'
import { type CSSProperties, type KeyboardEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { useCommand } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import {
  applyAtlasFilters,
  buildAtlasPayloadFromMap,
  computeAtlas3DLayout,
  computeCircularAtlasLayout,
  inferAtlasLayer,
  normalizeAtlasPayload,
  probeVideoCodecSupport,
  probeWebGLSupport,
  projectAtlas3DPoint,
  resolveAtlasScene
} from './atlasLayout'
import { Atlas3DCanvas, type Atlas3DCameraHandle } from './Atlas3DCanvas'
import { PALETTE } from './mapStyle'

export interface AtlasCanvasHandle {
  zoomIn: () => void
  zoomOut: () => void
  zoomReset: () => void
  fitView: () => void
  resetView: () => void
  focusSearch: () => void
  getMode: () => '2d' | '3d' | 'list'
  setMode: (mode: '2d' | '3d' | 'list') => void
  prevScene: () => void
  nextScene: () => void
  toggleInspector: () => void
}

export interface AtlasCanvasProps {
  projectId?: string
  /** Dữ liệu Atlas chuẩn từ Engine (khi có) hoặc truyền sẵn trong test. */
  payload?: AtlasGraphPayload | null
  /** Dữ liệu bản đồ hiện có để dựng Atlas 2D tất định khi Engine chưa trả riêng view='atlas'. */
  mapData?: ProjectMap | null
  /** ID nút đang chọn do thành phần cha giữ (tùy chọn). */
  selectedNodeId?: string | null
  /** Ghi đè trạng thái WebGL (hữu ích cho kiểm thử fallback không cần WebGL). */
  webglAvailable?: boolean
  /** Ghi đè trạng thái prefers-reduced-motion (hữu ích cho kiểm thử giảm chuyển động). */
  reducedMotion?: boolean
  /** Chế độ hiển thị yêu cầu ban đầu từ MapView (khi xoay vòng phím V). */
  initialMode?: '2d' | '3d' | 'list'
  /** Tắt hook phím tắt độc lập khi đã được MapView điều phối. */
  managedShortcuts?: boolean
  /** Đăng ký API điều khiển cho MapView (zoom/fit/search/scenes/mode). */
  onControlsReady?: (api: AtlasCanvasHandle | null) => void
  onSelectNode?: (nodeId: string | null) => void
  onOpenNode?: (nodeId: string) => void
  onOpenCode?: (file: string, line: number) => void
  onOpenArch?: (blockId: string) => void
  onBackToMap?: () => void
}

const LAYER_LABELS: Record<string, string> = {
  presentation: 'Giao diện / API',
  application: 'Nghiệp vụ / Dịch vụ',
  domain: 'Lõi nghiệp vụ',
  data: 'Dữ liệu / Lưu trữ',
  infrastructure: 'Hạ tầng / Nền tảng',
  tests: 'Kiểm thử',
  directory: 'Thư mục',
  file: 'Tệp',
  module: 'Mô-đun'
}

function layerDisplayName(layer: string): string {
  return LAYER_LABELS[layer] ?? layer
}

function shortAtlasLabel(label: string): string {
  const cleaned = label.replace(/\\/g, '/').trim()
  if (cleaned.length <= 22) return cleaned
  const segs = cleaned.split('/').filter(Boolean)
  if (segs.length >= 2) {
    const base = segs[segs.length - 1]
    const pair = `${segs[segs.length - 2]}/${base}`
    if (pair.length <= 22) return pair
    return base.length <= 22 ? base : `${base.slice(0, 19)}…`
  }
  return `${cleaned.slice(0, 19)}…`
}

function edgeCacheKeyOf(source: string, target: string): string {
  return `${source}\0${target}`
}

function assignUniqueKeys<T>(
  items: readonly T[],
  baseKeyOf: (item: T) => string
): Array<{ key: string; item: T }> {
  const seen = new Map<string, number>()
  return items.map((item) => {
    const base = baseKeyOf(item)
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return { key: count === 1 ? base : `${base}#${count}`, item }
  })
}

function clusterColor(index: number): string {
  return PALETTE[((index % PALETTE.length) + PALETTE.length) % PALETTE.length]
}

export function AtlasCanvas({
  projectId,
  payload: payloadProp,
  mapData = null,
  selectedNodeId: selectedNodeIdProp,
  webglAvailable: webglProp,
  reducedMotion: reducedMotionProp,
  initialMode,
  managedShortcuts = false,
  onControlsReady,
  onSelectNode,
  onOpenNode,
  onOpenCode,
  onOpenArch,
  onBackToMap
}: AtlasCanvasProps) {
  useLocale()
  const searchInputId = useId()
  const layerSelectId = useId()
  const communitySelectId = useId()

  const [mediaReducedMotion, setMediaReducedMotion] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  })
  const [probedWebgl] = useState<boolean>(() => (webglProp !== undefined ? webglProp : probeWebGLSupport()))

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    setMediaReducedMotion(mq.matches)
    const onChange = (event: MediaQueryListEvent) => setMediaReducedMotion(event.matches)
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange)
      return () => mq.removeEventListener('change', onChange)
    }
    return undefined
  }, [])

  const [fetchedPayload, setFetchedPayload] = useState<AtlasGraphPayload | null>(null)
  const [fetchLoading, setFetchLoading] = useState(false)
  const [fetchError, setFetchError] = useState<Message | null>(null)

  useEffect(() => {
    if (payloadProp !== undefined) {
      setFetchedPayload(null)
      setFetchLoading(false)
      setFetchError(null)
      return
    }
    if (!projectId) return
    let alive = true
    const graphApi = typeof window !== 'undefined' ? window.nexgraph?.graph : undefined
    if (!graphApi?.architecture) {
      setFetchedPayload(null)
      setFetchLoading(false)
      setFetchError(msg('Không tìm thấy API Atlas (graph.architecture).'))
      return
    }

    setFetchLoading(true)
    setFetchError(null)
    void graphApi
      .architecture(projectId, { view: 'atlas' })
      .then((res) => {
        if (!alive) return
        const normalized = normalizeAtlasPayload(res)
        if (normalized) {
          setFetchedPayload(normalized)
          setFetchError(null)
        } else {
          setFetchedPayload(null)
          setFetchError(msg('Engine không trả về dữ liệu Atlas chuẩn (view="atlas").'))
        }
        setFetchLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setFetchedPayload(null)
        setFetchError(errorMsg(err))
        setFetchLoading(false)
      })
    return () => {
      alive = false
    }
  }, [payloadProp, projectId])

  const effectiveWebgl =
    webglProp ?? (probedWebgl && (payloadProp?.webgl_available ?? fetchedPayload?.webgl_available ?? true))
  const effectiveReducedMotion =
    reducedMotionProp ?? (mediaReducedMotion || Boolean(payloadProp?.reduced_motion ?? fetchedPayload?.reduced_motion))

  const resolvedPayload = useMemo<AtlasGraphPayload | null>(() => {
    if (payloadProp !== undefined) return payloadProp
    if (fetchedPayload) return fetchedPayload
    if (mapData) {
      return buildAtlasPayloadFromMap(mapData, {
        webglAvailable: effectiveWebgl,
        reducedMotion: effectiveReducedMotion
      })
    }
    return null
  }, [payloadProp, fetchedPayload, mapData, effectiveWebgl, effectiveReducedMotion])

  const fallbackActive = !effectiveWebgl || effectiveReducedMotion
  const [userModeOverride, setUserModeOverride] = useState<'2d' | '3d' | 'list' | null>(initialMode ?? null)
  const rootRef = useRef<HTMLElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const camera3DRef = useRef<Atlas3DCameraHandle | null>(null)
  const [showInspector, setShowInspector] = useState(true)
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    if (initialMode) setUserModeOverride(initialMode)
  }, [initialMode])
  useEffect(() => {
    if (!effectiveWebgl) {
      setUserModeOverride(null)
    } else if (effectiveReducedMotion) {
      setUserModeOverride((cur) => (cur === '3d' ? '2d' : cur))
    }
  }, [effectiveWebgl, effectiveReducedMotion])

  const defaultMode: '2d' | '3d' | 'list' = !effectiveWebgl
    ? 'list'
    : effectiveReducedMotion
      ? '2d'
      : (resolvedPayload?.mode ?? '2d')
  const activeMode: '2d' | '3d' | 'list' = userModeOverride ?? defaultMode

  const videoCodec = useMemo(() => probeVideoCodecSupport(), [])
  const [videoExporting, setVideoExporting] = useState(false)
  const [videoProgress, setVideoProgress] = useState(0)
  const [videoStatus, setVideoStatus] = useState<
    | { kind: 'done'; bytes: number; mimeType: string; sceneIds: string[] }
    | { kind: 'cancelled' | 'unsupported' | 'error'; message: Message }
    | null
  >(null)
  const exportAbortRef = useRef<AbortController | null>(null)
  const activeRecorderRef = useRef<MediaRecorder | null>(null)
  const activeStreamRef = useRef<MediaStream | null>(null)

  const stopActiveVideoCapture = useCallback(() => {
    exportAbortRef.current?.abort()
    exportAbortRef.current = null
    const rec = activeRecorderRef.current
    activeRecorderRef.current = null
    if (rec && rec.state !== 'inactive') {
      try { rec.stop() } catch { /* recorder đã dừng */ }
    }
    const stream = activeStreamRef.current
    activeStreamRef.current = null
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop() } catch { /* track đã dừng */ }
      }
    }
  }, [])

  useEffect(() => () => stopActiveVideoCapture(), [stopActiveVideoCapture])

  const [searchQuery, setSearchQuery] = useState('')
  const [layerFilter, setLayerFilter] = useState('all')
  const [communityFilter, setCommunityFilter] = useState('all')
  const [evidenceOnly, setEvidenceOnly] = useState(false)
  const [zoomScale, setZoomScale] = useState(1)

  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(selectedNodeIdProp ?? null)
  const activeSelectedId = selectedNodeIdProp !== undefined ? selectedNodeIdProp : internalSelectedId
  const selectNode = useCallback(
    (id: string | null) => {
      if (selectedNodeIdProp === undefined) {
        setInternalSelectedId(id)
      }
      onSelectNode?.(id)
    },
    [onSelectNode, selectedNodeIdProp]
  )

  const [selectedEdgeKey, setSelectedEdgeKey] = useState<string | null>(null)
  const [evidenceCache, setEvidenceCache] = useState<Map<string, ArchEvidence[]>>(() => new Map())
  const [evidenceLoading, setEvidenceLoading] = useState(false)
  const [evidenceError, setEvidenceError] = useState<Message | null>(null)
  const evidenceReqRef = useRef(0)

  const [activeSceneIndex, setActiveSceneIndex] = useState<number | null>(() =>
    resolvedPayload && resolvedPayload.scenes.length > 0 ? 0 : null
  )

  useEffect(() => {
    void projectId
    stopActiveVideoCapture()
    setVideoExporting(false)
    setVideoProgress(0)
    setVideoStatus(null)
    setSearchQuery('')
    setLayerFilter('all')
    setCommunityFilter('all')
    setEvidenceOnly(false)
    setZoomScale(1)
    setUserModeOverride(null)
    if (selectedNodeIdProp === undefined) setInternalSelectedId(null)
  }, [projectId, selectedNodeIdProp, stopActiveVideoCapture])

  useEffect(() => {
    void projectId
    void resolvedPayload
    setSelectedEdgeKey(null)
    setEvidenceCache(new Map())
    setEvidenceError(null)
    setEvidenceLoading(false)
    evidenceReqRef.current += 1
    return () => {
      evidenceReqRef.current += 1
    }
  }, [projectId, resolvedPayload])

  useEffect(() => {
    const count = resolvedPayload?.scenes.length ?? 0
    setActiveSceneIndex((prev) => {
      if (count === 0) return null
      if (prev === null) return null
      return Math.min(prev, count - 1)
    })
  }, [resolvedPayload?.scenes.length])

  const allNodes = resolvedPayload?.nodes ?? []
  const allEdges = resolvedPayload?.edges ?? []
  const scenes = resolvedPayload?.scenes ?? []

  const layers = useMemo(() => {
    const set = new Set<string>()
    for (const n of allNodes) {
      set.add(inferAtlasLayer(n))
    }
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [allNodes])

  const communities = useMemo(() => {
    const map = new Map<string, number>()
    for (const n of allNodes) {
      const cid = n.community_id?.trim() ? n.community_id.trim() : '__ungrouped__'
      map.set(cid, (map.get(cid) ?? 0) + 1)
    }
    return [...map.entries()]
      .map(([id, count]) => ({
        id,
        label: id === '__ungrouped__' ? tr('Chưa phân cụm') : tr('Cụm {n}', { n: id }),
        count
      }))
      .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
  }, [allNodes])

  const communityLabelsMap = useMemo(() => {
    const out = new Map<string, string>()
    if (mapData?.community_labels) {
      for (const [k, v] of Object.entries(mapData.community_labels)) {
        out.set(k, v)
      }
    }
    return out
  }, [mapData?.community_labels])

  const enrichedEdges = useMemo<AtlasEdgeEvidence[]>(() => {
    if (evidenceCache.size === 0) return allEdges
    return allEdges.map((e) => {
      const cached = evidenceCache.get(edgeCacheKeyOf(e.source, e.target))
      if (!cached || cached.length === 0) return e
      const first = cached[0]
      return {
        ...e,
        has_evidence: true,
        evidence_file: e.evidence_file ?? first.file,
        evidence_line: e.evidence_line ?? first.line
      }
    })
  }, [allEdges, evidenceCache])

  const keyedAllEdges = useMemo(
    () => assignUniqueKeys(enrichedEdges, (e) => `${e.source}\0${e.target}\0${e.relation}`),
    [enrichedEdges]
  )

  const filterResult = useMemo(
    () =>
      applyAtlasFilters(allNodes, enrichedEdges, {
        searchQuery,
        layerFilter,
        communityFilter,
        evidenceOnly,
        selectedNodeId: activeSelectedId,
        payloadHiddenReason: resolvedPayload?.selected_hidden_reason ?? null
      }),
    [allNodes, enrichedEdges, searchQuery, layerFilter, communityFilter, evidenceOnly, activeSelectedId, resolvedPayload?.selected_hidden_reason]
  )

  const geometry = useMemo(
    () =>
      computeCircularAtlasLayout(filterResult.visibleNodes, {
        communityLabels: communityLabelsMap
      }),
    [filterResult.visibleNodes, communityLabelsMap]
  )

  const geometry3d = useMemo(
    () =>
      computeAtlas3DLayout(filterResult.visibleNodes, {
        communityLabels: communityLabelsMap
      }),
    [filterResult.visibleNodes, communityLabelsMap]
  )

  const edgeKeyLookup = useMemo(() => {
    const map = new Map<AtlasEdgeEvidence, string>()
    for (const entry of keyedAllEdges) map.set(entry.item, entry.key)
    return map
  }, [keyedAllEdges])

  const edgeKeyOf = useCallback(
    (edge: AtlasEdgeEvidence) => edgeKeyLookup.get(edge) ?? `${edge.source}\0${edge.target}\0${edge.relation}`,
    [edgeKeyLookup]
  )

  const handleCancelVideo = useCallback(() => {
    stopActiveVideoCapture()
    setVideoExporting(false)
    setVideoProgress(0)
    setVideoStatus({
      kind: 'cancelled',
      message: msg('Đã huỷ xuất video WebM (0 tệp dở dang).')
    })
  }, [stopActiveVideoCapture])

  const handleExportVideo = useCallback(async () => {
    if (videoExporting) return
    if (filterResult.visibleNodes.length === 0) {
      setVideoStatus({
        kind: 'error',
        message: msg('Không có nút khả dụng sau bộ lọc để xuất video.')
      })
      return
    }
    const codec = probeVideoCodecSupport()
    if (!codec.supported || !codec.mimeType || typeof document === 'undefined') {
      setVideoStatus({
        kind: 'unsupported',
        message: msg('Trình duyệt hiện tại không hỗ trợ MediaRecorder WebM (VP9/VP8); giữ chế độ Atlas 2D/3D tĩnh sạch giấy phép.')
      })
      return
    }

    const canvas = document.createElement('canvas')
    canvas.width = 820
    canvas.height = 460
    const ctx = canvas.getContext('2d')
    const captureFn = (canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }).captureStream
    if (!ctx || typeof captureFn !== 'function') {
      setVideoStatus({
        kind: 'unsupported',
        message: msg('Môi trường hiện tại không hỗ trợ canvas.captureStream cho video WebM.')
      })
      return
    }

    stopActiveVideoCapture()
    const controller = new AbortController()
    exportAbortRef.current = controller
    setVideoExporting(true)
    setVideoProgress(0)
    setVideoStatus(null)

    const tourScenes = scenes.length > 0
      ? scenes
      : [{ scene_id: 'atlas-overview', title: tr('Toàn cảnh Atlas'), focus_node_ids: filterResult.visibleNodes.slice(0, 3).map((n) => n.id), hidden_reason: null }]
    const framesPerScene = effectiveReducedMotion ? 6 : 16
    const totalFrames = tourScenes.length * framesPerScene
    const chunks: Blob[] = []

    let stream: MediaStream | null = null
    let recorder: MediaRecorder | null = null
    const abortableSleep = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        if (controller.signal.aborted) { resolve(); return }
        const onAbort = () => { clearTimeout(timer); resolve() }
        const timer = setTimeout(() => {
          controller.signal.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
        controller.signal.addEventListener('abort', onAbort, { once: true })
      })

    try {
      stream = captureFn.call(canvas, 30)
      activeStreamRef.current = stream
      const activeRecorder = new MediaRecorder(stream, { mimeType: codec.mimeType })
      recorder = activeRecorder
      activeRecorderRef.current = activeRecorder
      activeRecorder.ondataavailable = (ev: BlobEvent) => {
        if (!controller.signal.aborted && ev.data && ev.data.size > 0) {
          chunks.push(ev.data)
        }
      }

      const stoppedPromise = new Promise<void>((resolve, reject) => {
        activeRecorder.onstop = () => resolve()
        activeRecorder.onerror = (ev: Event) => {
          const detail = (ev as { error?: { message?: string } })?.error?.message
          reject(new Error(detail || tr('Không ghi được luồng video WebM.')))
        }
      })
      activeRecorder.start()

      const drawExportFrame = (yawAngle: number, sceneTitle: string, sceneId: string, focusIds: ReadonlySet<string>) => {
        ctx.fillStyle = '#0f141e'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        const cam = { yaw: yawAngle, pitch: 0.34, zoom: 1, width: canvas.width, height: canvas.height }
        const pts = new Map(geometry3d.nodes.map((n) => [n.id, { n, pt: projectAtlas3DPoint(n.x3d, n.y3d, n.z3d, cam) }]))

        for (const edge of filterResult.visibleEdges) {
          const s = pts.get(edge.source)
          const t = pts.get(edge.target)
          if (!s || !t) continue
          ctx.beginPath()
          ctx.moveTo(s.pt.x, s.pt.y)
          ctx.lineTo(t.pt.x, t.pt.y)
          ctx.strokeStyle = edge.has_evidence ? '#39c5cf' : '#d29922'
          ctx.lineWidth = 1.6
          ctx.stroke()
        }
        const ordered = [...pts.values()].sort((a, b) => b.pt.z - a.pt.z)
        for (const { n, pt } of ordered) {
          const isFocus = focusIds.has(n.id)
          const r = Math.max(6, Math.min(22, n.radius * pt.scale))
          ctx.beginPath()
          ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2)
          ctx.fillStyle = isFocus ? '#f778ba' : clusterColor(n.colorIndex)
          ctx.fill()
          ctx.fillStyle = '#e6edf3'
          ctx.font = '600 11px sans-serif'
          ctx.textAlign = 'center'
          ctx.fillText(n.label, pt.x, pt.y + r + 12)
        }
        ctx.fillStyle = 'rgba(15, 20, 30, 0.8)'
        ctx.fillRect(10, canvas.height - 34, 420, 24)
        ctx.fillStyle = '#e6edf3'
        ctx.font = '600 12px sans-serif'
        ctx.textAlign = 'left'
        ctx.fillText(`${sceneTitle} (${sceneId})`, 18, canvas.height - 18)
      }

      let frameIdx = 0
      for (let sIdx = 0; sIdx < tourScenes.length; sIdx++) {
        const sc = tourScenes[sIdx]
        const focusSet = new Set(sc.focus_node_ids)
        for (let f = 0; f < framesPerScene; f++) {
          if (controller.signal.aborted) break
          const t = (sIdx * framesPerScene + f) / Math.max(1, totalFrames)
          const yawAngle = effectiveReducedMotion ? 0.45 : 0.35 + t * Math.PI * 1.4
          drawExportFrame(yawAngle, sc.title, sc.scene_id, focusSet)
          frameIdx += 1
          setVideoProgress(Math.round((frameIdx / totalFrames) * 100))
          await abortableSleep(40)
        }
        if (controller.signal.aborted) break
      }

      if (recorder.state !== 'inactive') {
        recorder.stop()
      }
      await stoppedPromise

      if (controller.signal.aborted) {
        chunks.length = 0
        return
      }

      const blob = new Blob(chunks, { type: codec.mimeType })
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const url = URL.createObjectURL(blob)
        try {
          const a = document.createElement('a')
          a.href = url
          a.download = `nexgraph-atlas-${projectId ?? 'tour'}.webm`
          a.rel = 'noopener'
          a.click()
        } finally {
          URL.revokeObjectURL(url)
        }
      }
      setVideoStatus({
        kind: 'done',
        bytes: blob.size,
        mimeType: codec.mimeType,
        sceneIds: tourScenes.map((s) => s.scene_id)
      })
    } catch (err) {
      if (!controller.signal.aborted) {
        setVideoStatus({
          kind: 'error',
          message: errorMsg(err)
        })
      }
    } finally {
      if (recorder && recorder.state !== 'inactive') {
        try { recorder.stop() } catch { /* ignore */ }
      }
      if (stream) {
        for (const track of stream.getTracks()) {
          try { track.stop() } catch { /* ignore */ }
        }
      }
      if (activeRecorderRef.current === recorder) activeRecorderRef.current = null
      if (activeStreamRef.current === stream) activeStreamRef.current = null
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null
        setVideoExporting(false)
      }
    }
  }, [effectiveReducedMotion, filterResult.visibleEdges, filterResult.visibleNodes, geometry3d.nodes, projectId, scenes, stopActiveVideoCapture, videoExporting])

  const keyedVisibleEdges = useMemo(() => {
    const visibleSet = new Set(filterResult.visibleEdges)
    return keyedAllEdges.filter((entry) => visibleSet.has(entry.item))
  }, [keyedAllEdges, filterResult.visibleEdges])

  const keyedVisibleNodes = useMemo(
    () => assignUniqueKeys(filterResult.visibleNodes, (n) => `${n.community_id ?? ''}:${n.id}`),
    [filterResult.visibleNodes]
  )

  const keyedGeometryNodes = useMemo(
    () => assignUniqueKeys(geometry.nodes, (n) => `${n.community_id ?? ''}:${n.id}`),
    [geometry.nodes]
  )

  const keyedGeometryClusters = useMemo(
    () => assignUniqueKeys(geometry.clusters, (c) => `cluster:${c.id}`),
    [geometry.clusters]
  )

  const keyedScenes = useMemo(
    () => assignUniqueKeys(scenes, (sc) => sc.scene_id),
    [scenes]
  )

  const nodeById = useMemo(() => new Map(allNodes.map((n) => [n.id, n])), [allNodes])

  const activeScene = activeSceneIndex != null ? scenes[activeSceneIndex] ?? null : null
  const sceneResolution = useMemo(
    () =>
      activeScene
        ? resolveAtlasScene(activeScene, allNodes, filterResult.visibleNodeIds, resolvedPayload?.selected_hidden_reason ?? null)
        : null,
    [activeScene, allNodes, filterResult.visibleNodeIds, resolvedPayload?.selected_hidden_reason]
  )

  const keyedFocusIds = useMemo(
    () =>
      sceneResolution
        ? assignUniqueKeys(sceneResolution.scene.focus_node_ids, (fid) => `${sceneResolution.scene.scene_id}:${fid}`)
        : [],
    [sceneResolution]
  )

  const sceneFocusSet = useMemo(
    () => new Set(activeScene?.focus_node_ids ?? []),
    [activeScene]
  )

  const visibleSvgLabelIds = useMemo<ReadonlySet<string>>(() => {
    const nodes = geometry.nodes
    if (nodes.length <= 18) {
      return new Set(nodes.map((n) => n.id))
    }
    const degreeById = new Map<string, number>()
    for (const e of filterResult.visibleEdges) {
      degreeById.set(e.source, (degreeById.get(e.source) ?? 0) + 1)
      degreeById.set(e.target, (degreeById.get(e.target) ?? 0) + 1)
    }
    const ordered = [...nodes].sort((a, b) => {
      const aPri = a.id === activeSelectedId ? 3 : sceneFocusSet.has(a.id) ? 2 : 0
      const bPri = b.id === activeSelectedId ? 3 : sceneFocusSet.has(b.id) ? 2 : 0
      if (aPri !== bPri) return bPri - aPri
      const aScore = (degreeById.get(a.id) ?? 0) * 4 + a.symbol_count + a.file_count * 2
      const bScore = (degreeById.get(b.id) ?? 0) * 4 + b.symbol_count + b.file_count * 2
      if (aScore !== bScore) return bScore - aScore
      return a.id.localeCompare(b.id)
    })
    const maxLabels = Math.min(nodes.length, Math.max(18, Math.round(28 * zoomScale)))
    const invZoom = 1 / Math.max(0.6, zoomScale)
    const boxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = []
    const kept = new Set<string>()
    for (const n of ordered) {
      const isForced = n.id === activeSelectedId || sceneFocusSet.has(n.id)
      if (!isForced && kept.size >= maxLabels) break
      const text = shortAtlasLabel(n.label)
      const halfW = (Math.max(32, text.length * 6.2) / 2 + 6) * invZoom
      const yCenter = n.y + n.radius + 11
      const halfH = 8 * invZoom
      const box = { x1: n.x - halfW, y1: yCenter - halfH, x2: n.x + halfW, y2: yCenter + halfH }
      const overlaps = !isForced && boxes.some((b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2))
      if (overlaps) continue
      boxes.push(box)
      kept.add(n.id)
    }
    return kept
  }, [geometry.nodes, filterResult.visibleEdges, activeSelectedId, sceneFocusSet, zoomScale])

  const selectedNode: AtlasNodeMetric | null = activeSelectedId ? nodeById.get(activeSelectedId) ?? null : null

  const selectedEdge: AtlasEdgeEvidence | null = useMemo(() => {
    if (!selectedEdgeKey) return null
    return keyedAllEdges.find((entry) => entry.key === selectedEdgeKey)?.item ?? null
  }, [keyedAllEdges, selectedEdgeKey])

  const keyedIncidentEdges = useMemo(() => {
    if (!activeSelectedId) return []
    return keyedAllEdges.filter(
      ({ item }) => item.source === activeSelectedId || item.target === activeSelectedId
    )
  }, [keyedAllEdges, activeSelectedId])

  const handleSelectEdge = useCallback(
    (edge: AtlasEdgeEvidence, edgeSelectionKey: string) => {
      const cacheKey = edgeCacheKeyOf(edge.source, edge.target)
      setSelectedEdgeKey(edgeSelectionKey)
      const reqId = ++evidenceReqRef.current
      setEvidenceError(null)
      if (edge.evidence_file || evidenceCache.has(cacheKey) || !projectId || !window.nexgraph?.graph?.archEvidence) {
        setEvidenceLoading(false)
        return
      }
      setEvidenceLoading(true)
      void window.nexgraph.graph
        .archEvidence(projectId, edge.source, edge.target, 20)
        .then((items) => {
          if (reqId !== evidenceReqRef.current) return
          setEvidenceCache((prev) => {
            const next = new Map(prev)
            next.set(cacheKey, items)
            return next
          })
          setEvidenceLoading(false)
        })
        .catch((err: unknown) => {
          if (reqId !== evidenceReqRef.current) return
          setEvidenceError(errorMsg(err))
          setEvidenceLoading(false)
        })
    },
    [evidenceCache, projectId]
  )

  const resetFilters = useCallback(() => {
    setSearchQuery('')
    setLayerFilter('all')
    setCommunityFilter('all')
    setEvidenceOnly(false)
  }, [])

  const hasActiveFilter =
    searchQuery.trim().length > 0 || layerFilter !== 'all' || communityFilter !== 'all' || evidenceOnly

  const stepToScene = useCallback(
    (nextIdx: number) => {
      if (scenes.length === 0) return
      const clamped = Math.max(0, Math.min(scenes.length - 1, nextIdx))
      setActiveSceneIndex(clamped)
      const targetScene = scenes[clamped]
      if (!targetScene) return
      const resolved = resolveAtlasScene(
        targetScene,
        allNodes,
        filterResult.visibleNodeIds,
        resolvedPayload?.selected_hidden_reason ?? null
      )
      if (resolved.presentFocusIds.length > 0) {
        selectNode(resolved.presentFocusIds[0])
      } else if (resolved.hiddenFocusIds.length > 0) {
        selectNode(resolved.hiddenFocusIds[0])
      }
    },
    [scenes, allNodes, filterResult.visibleNodeIds, resolvedPayload?.selected_hidden_reason, selectNode]
  )

  const exitSceneTour = useCallback(() => {
    // Thoát tua giữa chừng vẫn giữ nguyên nút đang focus (G045).
    setActiveSceneIndex(null)
  }, [])

  const handleZoomIn = useCallback(() => {
    if (activeMode === '3d') camera3DRef.current?.zoomIn()
    else setZoomScale((z) => Math.min(2, Number((z + 0.2).toFixed(2))))
  }, [activeMode])
  const handleZoomOut = useCallback(() => {
    if (activeMode === '3d') camera3DRef.current?.zoomOut()
    else setZoomScale((z) => Math.max(0.6, Number((z - 0.2).toFixed(2))))
  }, [activeMode])
  const handleZoomReset = useCallback(() => {
    if (activeMode === '3d') camera3DRef.current?.zoomReset()
    else setZoomScale(1)
  }, [activeMode])
  const handleFitView = useCallback(() => {
    if (activeMode === '3d') camera3DRef.current?.fitView()
    else setZoomScale(1)
  }, [activeMode])
  const handleResetView = useCallback(() => {
    if (activeMode === '3d') camera3DRef.current?.resetView()
    else setZoomScale(1)
  }, [activeMode])
  const handleFocusSearch = useCallback(() => {
    searchInputRef.current?.focus()
    searchInputRef.current?.select()
  }, [])
  const handlePrevScene = useCallback(() => {
    if (scenes.length === 0) return
    if (activeSceneIndex !== null && activeSceneIndex > 0) stepToScene(activeSceneIndex - 1)
  }, [scenes.length, activeSceneIndex, stepToScene])
  const handleNextScene = useCallback(() => {
    if (scenes.length === 0) return
    if (activeSceneIndex === null) stepToScene(0)
    else if (activeSceneIndex < scenes.length - 1) stepToScene(activeSceneIndex + 1)
  }, [scenes.length, activeSceneIndex, stepToScene])
  const handleToggleInspector = useCallback(() => setShowInspector((v) => !v), [])

  const activeModeRef = useRef(activeMode)
  activeModeRef.current = activeMode

  useEffect(() => {
    if (!onControlsReady) return
    onControlsReady({
      zoomIn: handleZoomIn,
      zoomOut: handleZoomOut,
      zoomReset: handleZoomReset,
      fitView: handleFitView,
      resetView: handleResetView,
      focusSearch: handleFocusSearch,
      getMode: () => activeModeRef.current,
      setMode: (mode) => setUserModeOverride(mode),
      prevScene: handlePrevScene,
      nextScene: handleNextScene,
      toggleInspector: handleToggleInspector
    })
    return () => onControlsReady(null)
  }, [onControlsReady, handleZoomIn, handleZoomOut, handleZoomReset, handleFitView, handleResetView, handleFocusSearch, handlePrevScene, handleNextScene, handleToggleInspector])

  useCommand('canvas.zoom_in', handleZoomIn, !managedShortcuts)
  useCommand('canvas.zoom_out', handleZoomOut, !managedShortcuts)
  useCommand('canvas.zoom_reset', handleZoomReset, !managedShortcuts)
  useCommand('canvas.fit_to_view', handleFitView, !managedShortcuts)

  useEscapeLayer(ESCAPE_PRIORITY.FULLSCREEN, !managedShortcuts && maximized, () => setMaximized(false))
  useEscapeLayer(ESCAPE_PRIORITY.INSPECTOR, Boolean(selectedEdgeKey || activeSelectedId), () => {
    if (selectedEdgeKey) {
      setSelectedEdgeKey(null)
      return
    }
    selectNode(null)
  })

  useViewShortcuts(rootRef, {
    enabled: !managedShortcuts,
    scopeLabel: 'AtlasCanvas',
    onFullscreen: () => setMaximized((v) => !v),
    onZoomIn: handleZoomIn,
    onZoomOut: handleZoomOut,
    onZoomReset: handleZoomReset,
    onFit: handleFitView,
    onResetView: handleResetView,
    onLocalSearch: handleFocusSearch,
    onToggleInspector: handleToggleInspector,
    onPagePrev: scenes.length > 0 ? handlePrevScene : undefined,
    onPageNext: scenes.length > 0 ? handleNextScene : undefined,
    onCustomKey: {
      v: () => {
        const order: Array<'2d' | '3d' | 'list'> = ['2d', '3d', 'list']
        const next = order[(order.indexOf(activeModeRef.current) + 1) % order.length]
        setUserModeOverride(next)
      }
    },
    localShortcuts: [
      { key: 'v', title: tr('Đổi chế độ Atlas 2D / 3D / Danh sách'), scope: 'AtlasCanvas' }
    ]
  })

  const evidenceSummary = useMemo(() => {
    let withEv = 0
    let missingEv = 0
    for (const e of filterResult.visibleEdges) {
      if (e.has_evidence) withEv += 1
      else missingEv += 1
    }
    return { withEv, missingEv, total: filterResult.visibleEdges.length }
  }, [filterResult.visibleEdges])

  const motionStyle: CSSProperties = effectiveReducedMotion
    ? { transition: 'none', animation: 'none' }
    : { transition: 'opacity 140ms ease, stroke-width 140ms ease' }

  const onSvgKeyActivate = (e: KeyboardEvent, action: () => void) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      action()
    }
  }

  const selectedEdgeEvidenceItems = useMemo(
    () => (selectedEdge ? evidenceCache.get(edgeCacheKeyOf(selectedEdge.source, selectedEdge.target)) ?? [] : []),
    [selectedEdge, evidenceCache]
  )
  const keyedEvidenceItems = useMemo(
    () => assignUniqueKeys(selectedEdgeEvidenceItems, (it) => `${it.edge.id}:${it.file}:${it.line}`),
    [selectedEdgeEvidenceItems]
  )

  if (fetchLoading && !resolvedPayload) {
    return (
      <section className="atlas-view" aria-label={tr('Atlas 2D kiến trúc')} aria-busy="true" style={rootStyle}>
        <p role="status" className="muted" style={{ margin: 'auto', padding: 24 }}>
          {tr('Đang tải Atlas 2D…')}
        </p>
      </section>
    )
  }

  if (fetchError && !resolvedPayload) {
    return (
      <section className="atlas-view" aria-label={tr('Atlas 2D kiến trúc')} style={rootStyle}>
        <p role="alert" className="error" style={{ margin: 'auto', padding: 24 }}>
          {msgText(fetchError)}
        </p>
      </section>
    )
  }

  return (
    <section
      ref={rootRef}
      tabIndex={-1}
      data-shortcut-scope="canvas"
      className={`atlas-view atlas-canvas${!managedShortcuts && maximized ? ' is-maximized' : ''}`}
      aria-label={tr('Atlas 2D kiến trúc')}
      data-mode={activeMode}
      data-reduced-motion={effectiveReducedMotion ? 'true' : 'false'}
      data-webgl-available={effectiveWebgl ? 'true' : 'false'}
      style={!managedShortcuts && maximized ? { ...rootStyle, position: 'fixed', inset: 0, zIndex: 60 } : rootStyle}
    >
      {/* Thanh điều khiển Atlas 2D / 3D / Danh sách & Xuất Video WebM sạch giấy phép */}
      <header style={headerBarStyle}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
          <strong style={{ fontSize: 13 }}>{tr('Atlas kiến trúc')}</strong>
          <span
            style={readyBannerStyle}
            title={tr('Hỗ trợ Atlas 2D · 3D tương tác · Danh sách · Xuất WebM (VP9/VP8 thuần Apache-2.0)')}
          >
            {tr('Atlas 2D · 3D · Danh sách · WebM')}
          </span>
          {fallbackActive && (
            <span role="status" aria-label={tr('Trạng thái chế độ thay thế Atlas')} style={fallbackPillStyle}>
              {!effectiveWebgl && effectiveReducedMotion
                ? tr('WebGL tắt & Giảm chuyển động: dùng danh sách tương tác / SVG tĩnh không hoạt cảnh')
                : !effectiveWebgl
                  ? tr('WebGL đang tắt: dùng danh sách tương tác / SVG tĩnh')
                  : tr('Đang bật Giảm chuyển động (prefers-reduced-motion): tắt hoạt cảnh giật')}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <div role="group" aria-label={tr('Chế độ hiển thị Atlas')} style={{ display: 'inline-flex', gap: 4 }}>
            <button
              type="button"
              style={modeBtnStyle(activeMode === '2d')}
              aria-pressed={activeMode === '2d'}
              onClick={() => setUserModeOverride('2d')}
            >
              {effectiveReducedMotion || !effectiveWebgl ? tr('SVG tĩnh 2D') : tr('Bản đồ Atlas 2D')}
            </button>
            <button
              type="button"
              style={modeBtnStyle(activeMode === '3d')}
              aria-pressed={activeMode === '3d'}
              onClick={() => setUserModeOverride('3d')}
            >
              {tr('Chiếu Atlas 3D')}
            </button>
            <button
              type="button"
              style={modeBtnStyle(activeMode === 'list')}
              aria-pressed={activeMode === 'list'}
              onClick={() => setUserModeOverride('list')}
            >
              {tr('Danh sách tương tác')}
            </button>
          </div>
          {videoExporting ? (
            <button
              type="button"
              style={secondaryBtnStyle}
              onClick={handleCancelVideo}
            >
              {tr('Huỷ xuất video ({pct}%)', { pct: videoProgress })}
            </button>
          ) : (
            <button
              type="button"
              style={secondaryBtnStyle}
              disabled={filterResult.visibleNodes.length === 0}
              title={videoCodec.supported ? (videoCodec.mimeType ?? 'video/webm') : tr('Cần MediaRecorder WebM (VP9/VP8)')}
              onClick={() => { void handleExportVideo() }}
            >
              {tr('Xuất Video WebM')}
            </button>
          )}
          {onBackToMap && (
            <button
              type="button"
              className="arch-tool-btn"
              style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
              onClick={onBackToMap}
            >
              {tr('Về bản đồ Sigma')}
            </button>
          )}
        </div>
      </header>

      {videoStatus && (
        <div
          role={videoStatus.kind === 'error' ? 'alert' : 'status'}
          aria-label={tr('Trạng thái xuất video WebM')}
          style={videoStatus.kind === 'error' ? fetchWarnAlertStyle : videoStatusBannerStyle(videoStatus.kind)}
        >
          <span>
            {videoStatus.kind === 'done'
              ? tr('Đã xuất video WebM ({codec}, {scenes} cảnh, {bytes} byte · không dùng GPL).', {
                  codec: videoStatus.mimeType,
                  scenes: videoStatus.sceneIds.length,
                  bytes: formatNumber(videoStatus.bytes)
                })
              : msgText(videoStatus.message)}
          </span>
          <button type="button" style={secondaryBtnStyle} onClick={() => setVideoStatus(null)}>
            {tr('Đóng')}
          </button>
        </div>
      )}

      {fetchError && (
        <div role="alert" aria-label={tr('Cảnh báo tải Atlas 2D')} style={fetchWarnAlertStyle}>
          <span>
            {msgText(fetchError)}
            {resolvedPayload ? ` — ${tr('Đang hiển thị bản đồ dự phòng cục bộ.')}` : ''}
          </span>
        </div>
      )}

      {/* Thanh tìm kiếm theo tên/tầng/cụm & lọc bằng chứng */}
      <div style={filterBarStyle} role="search" aria-label={tr('Tìm và lọc nút trên Atlas 2D')}>
        <div style={fieldGroupStyle}>
          <label htmlFor={searchInputId} style={fieldLabelStyle}>
            {tr('Tìm nút')}
          </label>
          <input
            ref={searchInputRef}
            id={searchInputId}
            type="search"
            value={searchQuery}
            placeholder={tr('Tên nút, ID hoặc tầng…')}
            onChange={(e) => setSearchQuery(e.target.value)}
            style={inputStyle}
          />
        </div>

        <div style={fieldGroupStyle}>
          <label htmlFor={layerSelectId} style={fieldLabelStyle}>
            {tr('Tầng')}
          </label>
          <select
            id={layerSelectId}
            value={layerFilter}
            onChange={(e) => setLayerFilter(e.target.value)}
            style={inputStyle}
          >
            <option value="all">{tr('Tất cả các tầng ({n})', { n: layers.length })}</option>
            {layers.map((layer) => (
              <option key={layer} value={layer}>
                {`${layerDisplayName(layer)} (${layer})`}
              </option>
            ))}
          </select>
        </div>

        <div style={fieldGroupStyle}>
          <label htmlFor={communitySelectId} style={fieldLabelStyle}>
            {tr('Cụm')}
          </label>
          <select
            id={communitySelectId}
            value={communityFilter}
            onChange={(e) => setCommunityFilter(e.target.value)}
            style={inputStyle}
          >
            <option value="all">{tr('Mọi cụm ({n})', { n: communities.length })}</option>
            {communities.map((c) => (
              <option key={c.id} value={c.id}>
                {`${c.label} (${c.count})`}
              </option>
            ))}
          </select>
        </div>

        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={evidenceOnly}
            onChange={(e) => setEvidenceOnly(e.target.checked)}
          />
          <span>{tr('Chỉ cạnh có bằng chứng ({n})', { n: evidenceSummary.withEv })}</span>
        </label>

        {hasActiveFilter && (
          <button type="button" style={secondaryBtnStyle} onClick={resetFilters}>
            {tr('Đặt lại bộ lọc')}
          </button>
        )}

        <span className="small muted" style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }}>
          {tr('{nodes} nút · {withEv}/{edges} cạnh có bằng chứng', {
            nodes: formatNumber(filterResult.visibleNodes.length),
            withEv: formatNumber(evidenceSummary.withEv),
            edges: formatNumber(evidenceSummary.total)
          })}
        </span>
      </div>

      {/* Cảnh báo nút đang chọn bị ẩn bởi bộ lọc — không bao giờ tự thay bằng nút khác */}
      {filterResult.selectedHiddenReason && (
        <div role="alert" aria-label={tr('Thông báo nút đang chọn bị ẩn')} style={hiddenAlertStyle}>
          <div style={{ minWidth: 0 }}>
            <strong>{tr('Nút đang chọn ({id}) hiện bị ẩn:', { id: activeSelectedId ?? '—' })}</strong>{' '}
            <span>{filterResult.selectedHiddenReason}</span>
          </div>
          {hasActiveFilter && (
            <button type="button" style={primaryBtnStyle} onClick={resetFilters}>
              {tr('Đặt lại bộ lọc để hiện lại')}
            </button>
          )}
        </div>
      )}

      {/* Thanh tua các cảnh stop_scenes */}
      {scenes.length > 0 && (
        <div role="region" aria-label={tr('Các cảnh thuyết trình Atlas (stop_scenes)')} style={sceneBarStyle}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 12 }}>{tr('Cảnh dừng ({n})', { n: scenes.length })}</strong>
            {keyedScenes.map(({ key: sceneKey, item: sc }, idx) => {
              const isActive = activeSceneIndex === idx
              return (
                <button
                  key={sceneKey}
                  type="button"
                  style={sceneChipStyle(isActive)}
                  aria-pressed={isActive}
                  onClick={() => stepToScene(idx)}
                >
                  {`${idx + 1}. ${sc.title}`}
                </button>
              )
            })}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              style={secondaryBtnStyle}
              disabled={activeSceneIndex === null || activeSceneIndex <= 0}
              onClick={() => stepToScene((activeSceneIndex ?? 0) - 1)}
            >
              {tr('Cảnh trước')}
            </button>
            <button
              type="button"
              style={secondaryBtnStyle}
              disabled={activeSceneIndex !== null && activeSceneIndex >= scenes.length - 1}
              onClick={() => stepToScene(activeSceneIndex === null ? 0 : activeSceneIndex + 1)}
            >
              {tr('Cảnh sau')}
            </button>
            {activeSceneIndex !== null && (
              <button type="button" style={secondaryBtnStyle} onClick={exitSceneTour}>
                {tr('Thoát cảnh')}
              </button>
            )}
          </div>

          {sceneResolution && (
            <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span className="small muted">{tr('ID trọng tâm ({id}):', { id: sceneResolution.scene.scene_id })}</span>
                {keyedFocusIds.map(({ key: focusKey, item: fid }) => {
                  const isPresent = filterResult.visibleNodeIds.has(fid)
                  const nodeMeta = nodeById.get(fid)
                  const shortLabel = nodeMeta
                    ? (nodeMeta.label.includes('/') ? nodeMeta.label.split('/').slice(-1)[0] : nodeMeta.label)
                    : fid
                  return (
                    <button
                      key={focusKey}
                      type="button"
                      data-scene-node-id={fid}
                      title={fid}
                      style={focusIdChipStyle(activeSelectedId === fid, isPresent)}
                      onClick={() => selectNode(fid)}
                    >
                      {shortLabel}
                      {!isPresent ? ` · ${tr('Đang ẩn')}` : ''}
                    </button>
                  )
                })}
              </div>
              {sceneResolution.hiddenReason && (
                <div role="status" style={sceneWarnStyle}>
                  <span>{sceneResolution.hiddenReason}</span>
                  {hasActiveFilter && (
                    <button type="button" style={secondaryBtnStyle} onClick={resetFilters}>
                      {tr('Khôi phục bộ lọc')}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Khung chính responsive: Bản đồ 2D hoặc Danh sách + Thanh thanh tra bằng chứng */}
      <div style={mainSplitStyle}>
        <div style={stagePaneStyle}>
          {allNodes.length === 0 ? (
            <p className="muted" style={{ padding: 24, textAlign: 'center', margin: 0 }}>
              {tr('Chưa có nút nào trong Atlas 2D của dự án.')}
            </p>
          ) : activeMode === '2d' ? (
            <div style={{ position: 'relative', width: '100%', height: '100%', minHeight: 280, overflow: 'auto' }}>
              <div
                style={{
                  position: 'sticky',
                  top: 8,
                  left: 8,
                  zIndex: 2,
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                  padding: '6px 10px',
                  pointerEvents: 'none'
                }}
              >
                <div style={legendBoxStyle}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <span aria-hidden="true" style={dotStyle('var(--green)')}>✓</span>
                    <span>{tr('Có bằng chứng import')}</span>
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <span aria-hidden="true" style={dotStyle('var(--amber)')}>?</span>
                    <span>{tr('Chưa có bằng chứng')}</span>
                  </span>
                  {visibleSvgLabelIds.size < geometry.nodes.length && (
                    <span className="muted">
                      {tr('Nhãn: {shown}/{total} (rê chuột hoặc phóng to)', {
                        shown: formatNumber(visibleSvgLabelIds.size),
                        total: formatNumber(geometry.nodes.length)
                      })}
                    </span>
                  )}
                </div>
                <div role="group" aria-label={tr('Thu phóng Atlas 2D')} style={zoomGroupStyle}>
                  <button
                    type="button"
                    style={secondaryBtnStyle}
                    aria-label={tr('Phóng to Atlas')}
                    onClick={() => setZoomScale((z) => Math.min(2, Number((z + 0.2).toFixed(2))))}
                  >
                    +
                  </button>
                  <button
                    type="button"
                    style={secondaryBtnStyle}
                    aria-label={tr('Thu nhỏ Atlas')}
                    onClick={() => setZoomScale((z) => Math.max(0.6, Number((z - 0.2).toFixed(2))))}
                  >
                    −
                  </button>
                  <button
                    type="button"
                    style={secondaryBtnStyle}
                    onClick={() => setZoomScale(1)}
                  >
                    {tr('100%')}
                  </button>
                </div>
              </div>

              <svg
                role="img"
                aria-label={tr('Sơ đồ Atlas 2D theo cụm')}
                viewBox={`0 0 ${geometry.width} ${geometry.height}`}
                style={{
                  display: 'block',
                  width: `${Math.round(zoomScale * 100)}%`,
                  minWidth: zoomScale >= 1 ? '100%' : undefined,
                  marginInline: zoomScale < 1 ? 'auto' : undefined,
                  height: 'auto',
                  minHeight: 340,
                  ...motionStyle
                }}
              >
                {/* Vòng cụm */}
                {keyedGeometryClusters.map(({ key: clusterKey, item: cluster }) => {
                  const color = clusterColor(cluster.colorIndex)
                  return (
                    <g key={clusterKey} data-cluster-id={cluster.id}>
                      <circle
                        cx={cluster.cx}
                        cy={cluster.cy}
                        r={cluster.radius}
                        fill={color}
                        fillOpacity={0.08}
                        stroke={color}
                        strokeOpacity={0.45}
                        strokeWidth={1.5}
                      />
                      <text
                        x={cluster.cx}
                        y={Math.max(16, cluster.cy - cluster.radius - 6)}
                        textAnchor="middle"
                        fontSize={11}
                        fontWeight={600}
                        fill="var(--color-muted)"
                      >
                        {`${cluster.label} (${cluster.nodeCount})`}
                      </text>
                    </g>
                  )
                })}

                {/* Cạnh kèm marker bằng chứng import */}
                {keyedVisibleEdges.map(({ key, item: edge }) => {
                  const src = geometry.nodeById.get(edge.source)
                  const dst = geometry.nodeById.get(edge.target)
                  if (!src || !dst) return null
                  const isSelected = selectedEdgeKey === key
                  const isIncident =
                    activeSelectedId !== null && (edge.source === activeSelectedId || edge.target === activeSelectedId)
                  const mx = (src.x + dst.x) / 2
                  const my = (src.y + dst.y) / 2
                  const strokeColor = isSelected
                    ? 'var(--blue)'
                    : edge.has_evidence
                      ? 'var(--teal)'
                      : 'var(--amber)'

                  return (
                    <g
                      key={`edge:${key}`}
                      role="button"
                      tabIndex={0}
                      data-edge-key={`${edge.source}->${edge.target}`}
                      data-has-evidence={edge.has_evidence ? 'true' : 'false'}
                      aria-label={tr('{src} tới {dst} ({rel}) · {status}', {
                        src: src.label,
                        dst: dst.label,
                        rel: edge.relation,
                        status: edge.has_evidence ? tr('Có bằng chứng') : tr('Chưa có bằng chứng')
                      })}
                      style={{ cursor: 'pointer', ...motionStyle }}
                      onClick={() => handleSelectEdge(edge, key)}
                      onKeyDown={(ev) => onSvgKeyActivate(ev, () => handleSelectEdge(edge, key))}
                    >
                      <line
                        x1={src.x}
                        y1={src.y}
                        x2={dst.x}
                        y2={dst.y}
                        stroke={strokeColor}
                        strokeWidth={isSelected ? 3 : isIncident ? 2.2 : Math.min(3, 1.2 + Math.log2(1 + edge.weight))}
                        strokeOpacity={isSelected || isIncident ? 0.95 : 0.7}
                        strokeDasharray={edge.has_evidence ? undefined : '5 4'}
                      />
                      <circle
                        cx={mx}
                        cy={my}
                        r={8}
                        fill={edge.has_evidence ? 'var(--green)' : 'var(--amber)'}
                        stroke="var(--color-surface)"
                        strokeWidth={1.5}
                      />
                      <text
                        x={mx}
                        y={my + 3.5}
                        textAnchor="middle"
                        fontSize={10}
                        fontWeight={700}
                        fill="var(--on-primary)"
                        aria-hidden="true"
                      >
                        {edge.has_evidence ? '✓' : '?'}
                      </text>
                    </g>
                  )
                })}

                {/* Nút trên Atlas 2D */}
                {keyedGeometryNodes.map(({ key: nodeKey, item: node }) => {
                  const isSelected = activeSelectedId === node.id
                  const isFocusedByScene = sceneFocusSet.has(node.id)
                  const showLabel = visibleSvgLabelIds.has(node.id)
                  const displayLabel = geometry.nodes.length <= 18 ? node.label : shortAtlasLabel(node.label)
                  const clusterIdx = geometry.clusters.findIndex(
                    (c) => c.id === (node.community_id?.trim() || '__ungrouped__')
                  )
                  const fill = isSelected ? 'var(--magenta)' : clusterColor(Math.max(0, clusterIdx))

                  return (
                    <g
                      key={`node:${nodeKey}`}
                      role="button"
                      tabIndex={0}
                      data-node-id={node.id}
                      aria-pressed={isSelected}
                      aria-label={`${node.label} · ${layerDisplayName(node.layer)} · ${node.file_count} tệp`}
                      style={{ cursor: 'pointer', ...motionStyle }}
                      onClick={() => selectNode(node.id)}
                      onKeyDown={(ev) => onSvgKeyActivate(ev, () => selectNode(node.id))}
                    >
                      <title>{`${node.label} · ${layerDisplayName(node.layer)} · ${node.file_count} tệp`}</title>
                      {(isSelected || isFocusedByScene) && (
                        <circle
                          cx={node.x}
                          cy={node.y}
                          r={node.radius + 5}
                          fill="none"
                          stroke={isSelected ? 'var(--magenta)' : 'var(--blue)'}
                          strokeWidth={2}
                          strokeDasharray={isFocusedByScene && !isSelected ? '3 2' : undefined}
                        />
                      )}
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={node.radius}
                        fill={fill}
                        stroke="var(--color-surface)"
                        strokeWidth={2}
                      />
                      {showLabel && (
                        <text
                          x={node.x}
                          y={node.y + node.radius + 13}
                          textAnchor="middle"
                          fontSize={11}
                          fontWeight={isSelected ? 700 : 500}
                          fill="var(--color-text)"
                          style={{
                            paintOrder: 'stroke',
                            stroke: 'var(--color-surface)',
                            strokeWidth: 3,
                            strokeLinejoin: 'round'
                          }}
                        >
                          {displayLabel}
                        </text>
                      )}
                    </g>
                  )
                })}
              </svg>
            </div>
          ) : activeMode === '3d' ? (
            <Atlas3DCanvas
              geometry={geometry3d}
              edges={filterResult.visibleEdges}
              selectedNodeId={activeSelectedId}
              selectedEdgeKey={selectedEdgeKey}
              sceneFocusIds={sceneFocusSet}
              activeScene={activeScene}
              reducedMotion={effectiveReducedMotion}
              onSelectNode={selectNode}
              onSelectEdge={handleSelectEdge}
              edgeKeyOf={edgeKeyOf}
              onCameraApiReady={(api) => { camera3DRef.current = api }}
            />
          ) : (
            /* Chế độ fallback: danh sách tương tác accessible không hoạt cảnh */
            <div style={{ padding: 10, overflow: 'auto', height: '100%', display: 'grid', gap: 12, alignContent: 'start' }}>
              <div>
                <h3 style={{ margin: '0 0 6px', fontSize: 13 }}>
                  {tr('Danh sách nút Atlas ({n})', { n: filterResult.visibleNodes.length })}
                </h3>
                {filterResult.visibleNodes.length === 0 ? (
                  <p className="muted small" style={{ margin: 0 }}>
                    {tr('Không có nút nào khớp bộ lọc hiện tại.')}
                  </p>
                ) : (
                  <ul
                    aria-label={tr('Danh sách nút Atlas tương tác')}
                    style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}
                  >
                    {keyedVisibleNodes.map(({ key: nodeKey, item: n }) => {
                      const layer = inferAtlasLayer(n)
                      const isSelected = activeSelectedId === n.id
                      const inScene = sceneFocusSet.has(n.id)
                      return (
                        <li key={`list-node:${nodeKey}`}>
                          <button
                            type="button"
                            data-node-id={n.id}
                            aria-pressed={isSelected}
                            onClick={() => selectNode(n.id)}
                            style={listItemButtonStyle(isSelected)}
                          >
                            <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <strong>{n.label}</strong>
                              <span className="mono small muted">{n.id}</span>
                              {inScene && <span style={sceneBadgeStyle}>{tr('Trong cảnh')}</span>}
                            </span>
                            <span className="small muted">
                              {tr('{layer} · Cụm {com} · {files} tệp · {syms} symbol', {
                                layer: layerDisplayName(layer),
                                com: n.community_id ?? '—',
                                files: formatNumber(n.file_count),
                                syms: formatNumber(n.symbol_count)
                              })}
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>

              <div>
                <h3 style={{ margin: '0 0 6px', fontSize: 13 }}>
                  {tr('Cạnh import & bằng chứng ({n})', { n: filterResult.visibleEdges.length })}
                </h3>
                {filterResult.visibleEdges.length === 0 ? (
                  <p className="muted small" style={{ margin: 0 }}>
                    {tr('Không có cạnh nào khớp bộ lọc hiện tại.')}
                  </p>
                ) : (
                  <ul
                    aria-label={tr('Danh sách cạnh import Atlas')}
                    style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}
                  >
                    {keyedVisibleEdges.map(({ key, item: edge }) => {
                      const isSelected = selectedEdgeKey === key
                      const srcLabel = nodeById.get(edge.source)?.label ?? edge.source
                      const dstLabel = nodeById.get(edge.target)?.label ?? edge.target
                      return (
                        <li key={`list-edge:${key}`}>
                          <button
                            type="button"
                            data-edge-key={`${edge.source}->${edge.target}`}
                            data-has-evidence={edge.has_evidence ? 'true' : 'false'}
                            aria-pressed={isSelected}
                            onClick={() => handleSelectEdge(edge, key)}
                            style={listItemButtonStyle(isSelected)}
                          >
                            <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <span>{`${srcLabel} → ${dstLabel}`}</span>
                              <span className="small muted">{edge.relation} ({edge.weight})</span>
                              <span style={evidencePillStyle(edge.has_evidence)}>
                                {edge.has_evidence ? tr('Có bằng chứng') : tr('Chưa có bằng chứng')}
                              </span>
                            </span>
                            {edge.evidence_file && (
                              <span className="mono small muted">
                                {`${edge.evidence_file}:${edge.evidence_line ?? 1}`}
                              </span>
                            )}
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Cột thanh tra nút & bằng chứng cạnh import */}
        {showInspector && (
        <aside aria-label={tr('Chi tiết nút & bằng chứng cạnh')} style={inspectorPaneStyle}>
          {selectedNode ? (
            <section style={cardStyle} aria-label={tr('Thông tin nút đã chọn')}>
              <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <h3 style={{ margin: 0, fontSize: 14, overflowWrap: 'anywhere' }}>{selectedNode.label}</h3>
                  <div className="mono small muted" style={{ overflowWrap: 'anywhere' }}>{selectedNode.id}</div>
                </div>
                <button
                  type="button"
                  className="arch-tool-btn"
                  aria-label={tr('Bỏ chọn nút')}
                  onClick={() => selectNode(null)}
                >
                  ×
                </button>
              </header>
              <div className="small" style={{ display: 'grid', gap: 4 }}>
                <div>
                  <strong>{tr('Tầng')}:</strong> {layerDisplayName(inferAtlasLayer(selectedNode))} ({inferAtlasLayer(selectedNode)})
                </div>
                <div>
                  <strong>{tr('Cụm')}:</strong> {selectedNode.community_id ?? tr('Chưa phân cụm')}
                </div>
                <div>
                  <strong>{tr('Quy mô')}:</strong>{' '}
                  {tr('{files} tệp · {syms} symbol', {
                    files: formatNumber(selectedNode.file_count),
                    syms: formatNumber(selectedNode.symbol_count)
                  })}
                </div>
                {typeof selectedNode.coupling_score === 'number' && (
                  <div>
                    <strong>{tr('Chỉ số liên kết')}:</strong> {selectedNode.coupling_score.toFixed(2)}
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {onOpenNode && (
                  <button type="button" style={primaryBtnStyle} onClick={() => onOpenNode(selectedNode.id)}>
                    {tr('Mở ở Graph')}
                  </button>
                )}
                {onOpenArch && (
                  <button type="button" style={secondaryBtnStyle} onClick={() => onOpenArch(selectedNode.id)}>
                    {tr('Mở ở Kiến trúc')}
                  </button>
                )}
              </div>

              <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: 8 }}>
                <strong style={{ fontSize: 12 }}>
                  {tr('Cạnh liên quan ({n})', { n: keyedIncidentEdges.length })}
                </strong>
                {keyedIncidentEdges.length === 0 ? (
                  <p className="small muted" style={{ margin: '4px 0 0' }}>
                    {tr('Nút chưa có cạnh nào trong phạm vi này.')}
                  </p>
                ) : (
                  <ul style={{ listStyle: 'none', margin: '6px 0 0', padding: 0, display: 'grid', gap: 4 }}>
                    {keyedIncidentEdges.map(({ key, item: edge }) => {
                      const otherId = edge.source === selectedNode.id ? edge.target : edge.source
                      const dir = edge.source === selectedNode.id ? '→' : '←'
                      const otherLabel = nodeById.get(otherId)?.label ?? otherId
                      return (
                        <li key={`inc:${key}`}>
                          <button
                            type="button"
                            onClick={() => handleSelectEdge(edge, key)}
                            style={listItemButtonStyle(selectedEdgeKey === key)}
                          >
                            <span style={{ display: 'flex', justifyContent: 'space-between', gap: 6, width: '100%' }}>
                              <span>{`${dir} ${otherLabel} (${edge.relation})`}</span>
                              <span style={evidencePillStyle(edge.has_evidence)}>
                                {edge.has_evidence ? tr('Có bằng chứng') : tr('Thiếu bằng chứng')}
                              </span>
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            </section>
          ) : (
            <section style={cardStyle}>
              <p className="small muted" style={{ margin: 0 }}>
                {tr('Chọn một nút hoặc cạnh trên Atlas 2D để xem tầng, cụm và bằng chứng cạnh import.')}
              </p>
            </section>
          )}

          {/* Panel bằng chứng cạnh import */}
          <section style={cardStyle} aria-label={tr('Bằng chứng cạnh import')}>
            <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <strong style={{ fontSize: 13 }}>{tr('Bằng chứng cạnh import')}</strong>
              {selectedEdge && (
                <button
                  type="button"
                  className="arch-tool-btn"
                  aria-label={tr('Đóng bằng chứng cạnh')}
                  onClick={() => {
                    evidenceReqRef.current += 1
                    setSelectedEdgeKey(null)
                    setEvidenceLoading(false)
                    setEvidenceError(null)
                  }}
                >
                  ×
                </button>
              )}
            </header>

            {!selectedEdge ? (
              <p className="small muted" style={{ margin: 0 }}>
                {tr('Bấm vào một cạnh (đặc biệt là các marker ✓ / ?) để kiểm tra vị trí import nguồn.')}
              </p>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>
                    {`${nodeById.get(selectedEdge.source)?.label ?? selectedEdge.source} → ${nodeById.get(selectedEdge.target)?.label ?? selectedEdge.target}`}
                  </span>
                  <span style={evidencePillStyle(selectedEdge.has_evidence)}>
                    {selectedEdge.has_evidence ? tr('Có bằng chứng') : tr('Chưa có bằng chứng')}
                  </span>
                </div>

                <div className="small muted">
                  {tr('Quan hệ: {rel} · Trọng số: {w}', {
                    rel: selectedEdge.relation,
                    w: formatNumber(selectedEdge.weight)
                  })}
                </div>

                {selectedEdge.evidence_file && (
                  <button
                    type="button"
                    className="link mono small"
                    style={{ textAlign: 'left', overflowWrap: 'anywhere' }}
                    onClick={() =>
                      onOpenCode?.(selectedEdge.evidence_file as string, selectedEdge.evidence_line ?? 1)
                    }
                  >
                    {`${selectedEdge.evidence_file}:${selectedEdge.evidence_line ?? 1}`}
                  </button>
                )}

                {evidenceLoading && (
                  <p className="small muted" role="status" style={{ margin: 0 }}>
                    {tr('Đang tra bằng chứng import…')}
                  </p>
                )}
                {evidenceError && (
                  <p className="small error" role="alert" style={{ margin: 0 }}>
                    {msgText(evidenceError)}
                  </p>
                )}

                {!evidenceLoading && !evidenceError && keyedEvidenceItems.length > 0 && (
                  <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
                    {keyedEvidenceItems.map(({ key: evKey, item: it }) => (
                      <li key={`ev-item:${evKey}`} style={{ display: 'grid', gap: 2 }}>
                        <button
                          type="button"
                          className="link mono small"
                          style={{ textAlign: 'left', overflowWrap: 'anywhere' }}
                          onClick={() => onOpenCode?.(it.file, it.line)}
                        >
                          {`${it.file}:${it.line}`} ({it.edge.type} · {it.edge.confidence})
                        </button>
                        {it.edge.rationale && (
                          <span className="small muted">{it.edge.rationale}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}

                {!evidenceLoading &&
                  !evidenceError &&
                  !selectedEdge.evidence_file &&
                  selectedEdgeEvidenceItems.length === 0 && (
                    <p className="small muted" style={{ margin: 0 }}>
                      {selectedEdge.has_evidence
                        ? tr('Cạnh đã xác nhận có bằng chứng nguồn.')
                        : tr('Chưa tìm thấy dòng bằng chứng import cho cạnh này (giữ nguyên đánh dấu thiếu bằng chứng).')}
                    </p>
                  )}
              </div>
            )}
          </section>
        </aside>
        )}
      </div>
    </section>
  )
}

const rootStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  height: '100%',
  minHeight: 0,
  padding: '6px 10px 10px',
  boxSizing: 'border-box',
  background: 'var(--color-bg)',
  color: 'var(--color-text)',
  overflowY: 'auto',
  overflowX: 'hidden'
}

const headerBarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 6,
  flexWrap: 'wrap',
  padding: '5px 8px',
  border: '1px solid var(--color-border)',
  borderRadius: 8,
  background: 'var(--color-surface)'
}

const readyBannerStyle: CSSProperties = {
  fontSize: 11.5,
  padding: '2px 8px',
  borderRadius: 999,
  background: 'var(--success-soft)',
  color: 'var(--green)',
  border: '1px solid color-mix(in srgb, var(--green) 40%, transparent)'
}

const videoStatusBannerStyle = (kind: 'done' | 'cancelled' | 'unsupported' | 'error'): CSSProperties => ({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  flexWrap: 'wrap',
  padding: '6px 10px',
  borderRadius: 8,
  border: `1px solid ${kind === 'done' ? 'var(--green)' : 'var(--amber)'}`,
  background: kind === 'done' ? 'var(--success-soft)' : 'var(--amber-soft)',
  color: 'var(--color-text)',
  fontSize: 12
})

const fallbackPillStyle: CSSProperties = {
  fontSize: 11.5,
  padding: '2px 8px',
  borderRadius: 999,
  background: 'var(--accent-soft)',
  color: 'var(--blue)',
  border: '1px solid color-mix(in srgb, var(--blue) 40%, transparent)'
}

const filterBarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
  padding: '5px 8px',
  border: '1px solid var(--color-border)',
  borderRadius: 8,
  background: 'var(--color-surface)'
}

const fieldGroupStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  minWidth: 0
}

const fieldLabelStyle: CSSProperties = {
  fontSize: 12,
  color: 'var(--color-muted)',
  whiteSpace: 'nowrap'
}

const inputStyle: CSSProperties = {
  fontSize: 12,
  padding: '4px 8px',
  borderRadius: 6,
  border: '1px solid var(--color-border)',
  background: 'var(--panel-raised)',
  color: 'var(--color-text)',
  minWidth: 130,
  maxWidth: 220
}

const fetchWarnAlertStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  flexWrap: 'wrap',
  padding: '6px 10px',
  borderRadius: 8,
  border: '1px solid var(--color-error-red)',
  background: 'var(--error-soft)',
  color: 'var(--color-text)',
  fontSize: 12
}

const hiddenAlertStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 10,
  flexWrap: 'wrap',
  padding: '8px 10px',
  borderRadius: 8,
  border: '1px solid var(--amber)',
  background: 'var(--amber-soft)',
  color: 'var(--color-text)',
  fontSize: 12
}

const sceneBarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 6,
  flexWrap: 'wrap',
  padding: '5px 8px',
  border: '1px solid var(--color-border)',
  borderRadius: 8,
  background: 'var(--panel-raised)'
}

const sceneWarnStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  flexWrap: 'wrap',
  padding: '5px 8px',
  borderRadius: 6,
  background: 'var(--amber-soft)',
  color: 'var(--amber)',
  fontSize: 11.5
}

const mainSplitStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 10,
  flex: '1 1 520px',
  minHeight: 520,
  overflow: 'visible'
}

const stagePaneStyle: CSSProperties = {
  flex: '1 1 560px',
  minWidth: 0,
  minHeight: 520,
  border: '1px solid var(--color-border)',
  borderRadius: 10,
  background: 'var(--color-surface)',
  overflow: 'hidden',
  position: 'relative'
}

const inspectorPaneStyle: CSSProperties = {
  flex: '0 1 320px',
  minWidth: 260,
  maxWidth: '100%',
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
  overflow: 'auto'
}

const cardStyle: CSSProperties = {
  display: 'grid',
  gap: 8,
  padding: '10px 12px',
  border: '1px solid var(--color-border)',
  borderRadius: 10,
  background: 'var(--panel-raised)'
}

const legendBoxStyle: CSSProperties = {
  pointerEvents: 'auto',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 10,
  flexWrap: 'wrap',
  padding: '4px 8px',
  borderRadius: 8,
  border: '1px solid var(--color-border)',
  background: 'var(--color-surface)',
  fontSize: 11.5
}

const zoomGroupStyle: CSSProperties = {
  pointerEvents: 'auto',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: 3,
  borderRadius: 8,
  border: '1px solid var(--color-border)',
  background: 'var(--color-surface)'
}

const dotStyle = (bg: string): CSSProperties => ({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 16,
  height: 16,
  borderRadius: '50%',
  background: bg,
  color: 'var(--on-primary)',
  fontSize: 10,
  fontWeight: 700
})

const modeBtnStyle = (active: boolean): CSSProperties => ({
  padding: '4px 10px',
  fontSize: 12,
  borderRadius: 6,
  border: `1px solid ${active ? 'var(--blue)' : 'var(--color-border)'}`,
  background: active ? 'var(--accent-soft)' : 'var(--panel-raised)',
  color: active ? 'var(--blue)' : 'var(--color-text)',
  fontWeight: active ? 600 : 500,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  flexShrink: 0
})

const primaryBtnStyle: CSSProperties = {
  padding: '4px 10px',
  fontSize: 12,
  borderRadius: 6,
  border: '1px solid var(--button-primary)',
  background: 'var(--button-primary)',
  color: 'var(--on-primary)',
  fontWeight: 600,
  cursor: 'pointer'
}

const secondaryBtnStyle: CSSProperties = {
  padding: '4px 9px',
  fontSize: 12,
  borderRadius: 6,
  border: '1px solid var(--color-border)',
  background: 'var(--panel-raised)',
  color: 'var(--color-text)',
  cursor: 'pointer'
}

const sceneChipStyle = (active: boolean): CSSProperties => ({
  padding: '3px 9px',
  fontSize: 11.5,
  borderRadius: 999,
  border: `1px solid ${active ? 'var(--blue)' : 'var(--color-border)'}`,
  background: active ? 'var(--accent-soft)' : 'var(--color-surface)',
  color: active ? 'var(--blue)' : 'var(--color-text)',
  fontWeight: active ? 600 : 500,
  cursor: 'pointer'
})

const focusIdChipStyle = (selected: boolean, present: boolean): CSSProperties => ({
  padding: '2px 8px',
  fontSize: 11.5,
  borderRadius: 999,
  border: `1px solid ${selected ? 'var(--magenta)' : present ? 'var(--color-border)' : 'var(--amber)'}`,
  background: selected ? 'var(--accent-soft)' : present ? 'var(--color-surface)' : 'var(--amber-soft)',
  color: present ? 'var(--color-text)' : 'var(--amber)',
  cursor: 'pointer'
})

const listItemButtonStyle = (selected: boolean): CSSProperties => ({
  width: '100%',
  display: 'grid',
  gap: 3,
  textAlign: 'left',
  padding: '7px 9px',
  borderRadius: 8,
  border: `1px solid ${selected ? 'var(--blue)' : 'var(--color-border)'}`,
  background: selected ? 'var(--accent-soft)' : 'var(--panel-raised)',
  color: 'var(--color-text)',
  cursor: 'pointer',
  fontSize: 12
})

const sceneBadgeStyle: CSSProperties = {
  padding: '0 6px',
  borderRadius: 999,
  fontSize: 10.5,
  fontWeight: 600,
  background: 'var(--accent-soft)',
  color: 'var(--blue)'
}

const evidencePillStyle = (hasEvidence: boolean): CSSProperties => ({
  padding: '1px 7px',
  borderRadius: 999,
  fontSize: 10.5,
  fontWeight: 600,
  background: hasEvidence ? 'var(--success-soft)' : 'var(--amber-soft)',
  color: hasEvidence ? 'var(--green)' : 'var(--amber)'
})
