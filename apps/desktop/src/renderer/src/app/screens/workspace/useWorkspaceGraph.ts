import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { Viewport } from '@xyflow/react'
import type { ExportFormat, ExportScope, FocusBackEntry, FocusSelectionState, GraphEdge, GraphNode, NodeImpact } from '@nexgraph/contracts/graph-types'
import type { StudyNavigationState } from '@nexgraph/contracts/m4-views'
import type { AgentContextItem } from '@nexgraph/contracts/agent-types'
import type { GraphOverlayPayload, GraphViewportHandle, OverlayPageData } from '../../../features/graph/GraphCanvas'
import type { HighlightKind } from '../../../features/graph/kindStyle'
import type { FlowReturnAnchor } from '../../../features/flows/FlowStepPanel'
import { useChanges } from '../../../features/changes/useChanges'
import { notify } from '../../../shared/ui/NotificationCenter'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../../shared/lib/escapeStack'
import { errorMsg } from '../../../shared/lib/errorText'
import { msg, msgId, msgText, type Message } from '../../../shared/lib/messages'
import { askNotice, pathFound, pathNoLink } from '../../../shared/lib/pathNotice'
import { tr } from '../../../i18n/strings'
import { impactAsChanges, type Panel, type Tab } from './types'

interface UseWorkspaceGraphOptions {
  projectId: string
  initialFlowId?: number
  initialLayerId?: string | null
  hidden: boolean
  tab: Tab
  setTab: Dispatch<SetStateAction<Tab>>
  setPanel: Dispatch<SetStateAction<Panel | null>>
  nextOpenSeq: () => number
  setFeedback: (message: Message | null) => void
}

/**
 * Quản lý ngữ cảnh đồ thị của Không gian làm việc: kiến trúc, luồng, đồ thị nút,
 * tìm đường, hỏi graph, vùng ảnh hưởng (thay đổi trực tiếp + ảnh hưởng 1 nút) và hộp thoại xuất.
 */
export function useWorkspaceGraph({
  projectId,
  initialFlowId,
  initialLayerId,
  hidden,
  tab,
  setTab,
  setPanel,
  nextOpenSeq,
  setFeedback
}: UseWorkspaceGraphOptions) {
  const graphRequest = useRef(0)
  const nodeRequest = useRef(0)
  const impactRequest = useRef(0)

  const live = useChanges(projectId)
  const [nodeImpact, setNodeImpact] = useState<NodeImpact | null>(null)
  const [impactPending, setImpactPending] = useState(false)
  const changes = impactPending ? null : nodeImpact ? impactAsChanges(nodeImpact) : live.changes

  const [archParent, setArchParent] = useState<string | undefined>(undefined)
  const [archContext, setArchContext] = useState<string | undefined>(undefined)
  const [archLayerId, setArchLayerId] = useState<string | null>(initialLayerId ?? null)
  useEffect(() => {
    if (initialLayerId !== undefined) setArchLayerId(initialLayerId)
  }, [initialLayerId])
  const [flowId, setFlowId] = useState<number | undefined>(initialFlowId)
  const [flowContext, setFlowContext] = useState<number | undefined>(undefined)
  const [flowStepIndex, setFlowStepIndex] = useState<number>(0)
  const [flowSiteByStep, setFlowSiteByStep] = useState<Record<number, number>>({})
  const [flowReturnAnchor, setFlowReturnAnchor] = useState<FlowReturnAnchor | null>(null)
  const [graphFocusMode, setGraphFocusMode] = useState<boolean>(false)
  const [graphFocusBackStack, setGraphFocusBackStack] = useState<FocusBackEntry[]>([])
  const [graphFocusSelection, setGraphFocusSelection] = useState<FocusSelectionState | null>(null)
  const [studyNav, setStudyNav] = useState<StudyNavigationState>({
    subView: 'stages',
    selectedStageId: null,
    selectedFeatureKey: null,
    lessonGoal: 'learn',
    lessonStepIndex: 0,
    lessonReturnState: null
  })
  const prevFlowProjectRef = useRef(projectId)
  useEffect(() => {
    if (prevFlowProjectRef.current === projectId) return
    prevFlowProjectRef.current = projectId
    setFlowId(initialFlowId)
    setFlowContext(undefined)
    setFlowStepIndex(0)
    setFlowSiteByStep({})
    setFlowReturnAnchor(null)
    setGraphFocusMode(false)
    setGraphFocusBackStack([])
    setGraphFocusSelection(null)
    setStudyNav({
      subView: 'stages',
      selectedStageId: null,
      selectedFeatureKey: null,
      lessonGoal: 'learn',
      lessonStepIndex: 0,
      lessonReturnState: null
    })
  }, [projectId, initialFlowId])
  const [focus, setFocus] = useState<string | null>(null)
  const [selected, setSelected] = useState<GraphNode | null>(null)
  const [menu, setMenu] = useState<{ node: GraphNode; x: number; y: number } | null>(null)
  const [pathFrom, setPathFrom] = useState<GraphNode | null>(null)
  const [pathMaxHops, setPathMaxHops] = useState<number>(4)
  const [pathDirected, setPathDirected] = useState<boolean>(true)
  const [overlay, setOverlay] = useState<GraphOverlayPayload | null>(null)
  const [notice, setNoticeText] = useState<Message | null>(null)
  const [restoreViewport, setRestoreViewport] = useState<(Viewport & { seq: number }) | null>(null)
  const [hasPendingHighlight, setHasPendingHighlight] = useState(false)
  const [hasHighlightSnapshot, setHasHighlightSnapshot] = useState(false)
  const viewportApiRef = useRef<GraphViewportHandle | null>(null)
  const setViewportApi = useCallback((api: GraphViewportHandle | null) => { viewportApiRef.current = api }, [])
  const restoreSeqRef = useRef(0)
  const highlightSnapshotRef = useRef<{ viewport: Viewport | null; focusNodeId: string | null; selectedNode: GraphNode | null } | null>(null)
  const activeChatHighlightTokenRef = useRef<string | null>(null)
  const cancelledChatHighlightTokensRef = useRef<Set<string>>(new Set())
  const focusRef = useRef(focus)
  focusRef.current = focus
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const overlayRef = useRef(overlay)
  overlayRef.current = overlay
  const flowIdRef = useRef(flowId)
  flowIdRef.current = flowId

  const [exportScope, setExportScope] = useState<ExportScope | null>(null)
  // Nhãn cộng đồng người dùng vừa chọn (P1-F2): ExportScope chỉ có id `com:<n>`, hộp thoại cần tên để hiện.
  const [exportScopeLabel, setExportScopeLabel] = useState<string | null>(null)
  const [exportFormat, setExportFormat] = useState<ExportFormat>('html')

  // Thông báo trên đồ thị cũng vào trung tâm để chuông đếm cả thao tác tìm đường/hỏi/trích dẫn.
  const setNotice = useCallback((message: Message | null) => {
    setNoticeText(message)
    if (message) notify(msgText(message), msgId(message) ?? undefined)
  }, [])

  // Một nút vừa đổi vừa thiếu test thì hiện là "chưa có test" (đỏ); ưu tiên: gap > changed > test > impacted.
  const highlights = useMemo(() => {
    const h: Record<string, HighlightKind> = {}
    if (!changes) return h
    for (const i of changes.impacted) h[i.node.id] = 'impacted'
    for (const n of changes.tests) h[n.id] = 'test'
    for (const n of changes.changed_nodes) h[n.id] = 'changed'
    for (const n of changes.test_gaps) h[n.id] = 'gap'
    return h
  }, [changes])

  useEffect(() => {
    const onBegin = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId?: string; token?: string }>).detail
      if (detail?.projectId && detail.projectId !== projectId) return
      const token = detail?.token ?? null
      activeChatHighlightTokenRef.current = token
      if (token) cancelledChatHighlightTokensRef.current.delete(token)
      setHasPendingHighlight(true)
      if (!highlightSnapshotRef.current && !overlayRef.current) {
        let vp: Viewport | null = null
        try { vp = viewportApiRef.current?.getViewport() ?? null } catch { vp = null }
        highlightSnapshotRef.current = {
          viewport: vp,
          focusNodeId: focusRef.current,
          selectedNode: selectedRef.current
        }
        setHasHighlightSnapshot(true)
      }
    }
    window.addEventListener('nexgraph:begin-highlight', onBegin)
    return () => window.removeEventListener('nexgraph:begin-highlight', onBegin)
  }, [projectId])

  const cancelHighlightAndRestore = useCallback(() => {
    graphRequest.current++
    const activeToken = activeChatHighlightTokenRef.current
    if (activeToken) {
      cancelledChatHighlightTokensRef.current.add(activeToken)
      if (cancelledChatHighlightTokensRef.current.size > 50) {
        const oldest = cancelledChatHighlightTokensRef.current.values().next().value
        if (oldest !== undefined) cancelledChatHighlightTokensRef.current.delete(oldest)
      }
      activeChatHighlightTokenRef.current = null
    }
    setHasPendingHighlight(false)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('nexgraph:cancel-highlight', { detail: { projectId, token: activeToken } }))
    }
    setOverlay(null)
    setNotice(null)
    const snap = highlightSnapshotRef.current
    highlightSnapshotRef.current = null
    setHasHighlightSnapshot(false)
    if (snap) {
      setFocus(snap.focusNodeId)
      setSelected(snap.selectedNode)
      if (snap.viewport) {
        setRestoreViewport({ ...snap.viewport, seq: ++restoreSeqRef.current })
      }
    }
  }, [projectId, setNotice])

  // Chế độ chọn đích (`pathFrom`) hoặc yêu cầu tô luồng đang chạy ưu tiên huỷ trước NodeInspector (40),
  // nhưng vẫn nhường các lớp cao hơn (Fullscreen 50 / Lightbox 60 / Dialog 70 / Menu 80).
  useEscapeLayer(
    ESCAPE_PRIORITY.INSPECTOR + 1,
    !hidden && Boolean(pathFrom || hasPendingHighlight),
    () => {
      if (pathFrom) {
        setPathFrom(null)
        return
      }
      if (hasPendingHighlight) {
        cancelHighlightAndRestore()
      }
    }
  )

  // Lớp phủ đồ thị đã ổn định (`overlay` / `highlightSnapshot`) dùng mức OVERLAY (30) để Inspector đóng trước.
  useEscapeLayer(
    ESCAPE_PRIORITY.OVERLAY,
    !hidden && !pathFrom && !hasPendingHighlight && Boolean(overlay || hasHighlightSnapshot),
    () => {
      if (overlay || highlightSnapshotRef.current) {
        cancelHighlightAndRestore()
      }
    }
  )

  const resetGraphState = useCallback(() => {
    graphRequest.current++
    nodeRequest.current++
    impactRequest.current++
    highlightSnapshotRef.current = null
    setHasHighlightSnapshot(false)
    activeChatHighlightTokenRef.current = null
    cancelledChatHighlightTokensRef.current.clear()
    setHasPendingHighlight(false)
    setRestoreViewport(null)
    setSelected(null)
    setOverlay(null)
    setNotice(null)
    setNodeImpact(null)
    setImpactPending(false)
    setPathFrom(null)
    setMenu(null)
  }, [setNotice])

  const clearOverlay = useCallback(() => {
    graphRequest.current++
    highlightSnapshotRef.current = null
    setHasHighlightSnapshot(false)
    setHasPendingHighlight(false)
    setOverlay(null)
    setNotice(null)
  }, [setNotice])

  const findPath = async (from: GraphNode, to: GraphNode, opts?: { maxHops?: number; directed?: boolean }) => {
    const request = ++graphRequest.current
    const maxHops = opts?.maxHops ?? pathMaxHops
    const directed = opts?.directed ?? pathDirected
    setTab('graph')
    setPathFrom(null)
    setOverlay(null)
    setNotice(msg('Đang tìm đường nối…'))
    try {
      const r = await window.nexgraph.graph.paths(projectId, [from.id, to.id], {
        maxHops,
        directed,
        alternatives: 5
      })
      if (request !== graphRequest.current) return
      // Gộp đủ nút và cạnh từ mọi đường thay thế khi có nhiều đường (G014 B04).
      const altList = Array.isArray(r.paths) && r.paths.length > 0
        ? r.paths
        : Array.isArray(r.alternatives) && r.alternatives.length > 0
          ? r.alternatives
          : null
      const nodeMap = new Map<string, GraphNode>()
      for (const n of r.nodes ?? []) nodeMap.set(n.id, n)
      const edgeMap = new Map<string, GraphEdge>()
      const addEdge = (e: GraphEdge) => {
        const key = e.id != null ? String(e.id) : `${e.source}->${e.target}:${e.type}`
        if (!edgeMap.has(key)) edgeMap.set(key, e)
      }
      for (const e of r.edges ?? []) addEdge(e)
      if (altList) {
        for (const alt of altList) {
          for (const n of alt.nodes ?? []) {
            if (!nodeMap.has(n.id)) nodeMap.set(n.id, n)
          }
          for (const e of alt.edges ?? []) addEdge(e)
        }
      }
      const allNodes = [...nodeMap.values()]
      const allEdges = [...edgeMap.values()]
      const pathCount = altList ? altList.length : (r.unconnected.length === 0 && allEdges.length > 0 ? 1 : 0)
      // Không nối được: chỉ tô hai nút, không vẽ mũi tên (spec gốc §5.8).
      setOverlay({ nodes: allNodes, edges: r.unconnected.length ? [] : allEdges })
      setNotice(
        r.unconnected.length
          ? pathNoLink()
          : pathFound(allEdges.length, r.confidence ?? null, pathCount > 1 ? pathCount : undefined)
      )
    } catch (e) {
      if (request === graphRequest.current) {
        setFeedback(errorMsg(e))
        setNotice(null)
      }
    }
  }

  const askOnGraph = async (question: string, opts?: { depth?: number; budget?: number; mode?: 'bfs' | 'dfs' }) => {
    const request = ++graphRequest.current
    setTab('graph')
    setOverlay(null)
    setNotice(msg('Đang tìm…'))
    try {
      const r = opts
        ? await window.nexgraph.graph.ask(projectId, question, opts)
        : await window.nexgraph.graph.ask(projectId, question)
      if (request !== graphRequest.current) return
      setOverlay(r.nodes.length ? { nodes: r.nodes, edges: r.edges } : null)
      setNotice(askNotice(r.nodes.length, r.truncated))
    } catch (e) {
      if (request === graphRequest.current) {
        setFeedback(errorMsg(e))
        setNotice(null)
      }
    }
  }

  const highlightFromChat = useCallback((
    nodes: GraphNode[],
    edges: GraphEdge[],
    note: string | null,
    meta?: { pages?: OverlayPageData[]; pageIndex?: number; totalIds?: number; highlightToken?: string }
  ) => {
    if (meta?.highlightToken && cancelledChatHighlightTokensRef.current.has(meta.highlightToken)) {
      cancelledChatHighlightTokensRef.current.delete(meta.highlightToken)
      setHasPendingHighlight(false)
      return
    }
    if (meta?.highlightToken && activeChatHighlightTokenRef.current === meta.highlightToken) {
      activeChatHighlightTokenRef.current = null
    }
    setHasPendingHighlight(false)
    if (!highlightSnapshotRef.current && !overlayRef.current) {
      let vp: Viewport | null = null
      try { vp = viewportApiRef.current?.getViewport() ?? null } catch { vp = null }
      highlightSnapshotRef.current = {
        viewport: vp,
        focusNodeId: focusRef.current,
        selectedNode: selectedRef.current
      }
      setHasHighlightSnapshot(true)
    }
    setRestoreViewport(null)
    graphRequest.current++
    setOverlay(nodes.length
      ? {
          nodes,
          edges,
          ...(meta?.pages ? { pages: meta.pages, pageIndex: meta.pageIndex ?? 0, totalIds: meta.totalIds } : {})
        }
      : null)
    setNotice(note)
    setTab('graph')
  }, [setNotice, setTab])

  const changeOverlayPage = useCallback((pageIndex: number) => {
    const cur = overlayRef.current
    if (!cur?.pages || cur.pages.length === 0) return
    const clamped = Math.max(0, Math.min(pageIndex, cur.pages.length - 1))
    const page = cur.pages[clamped]
    if (!page) return
    setOverlay({
      ...cur,
      nodes: page.nodes,
      edges: page.edges,
      pageIndex: clamped
    })
    setNotice(page.note)
  }, [setNotice])

  const openFlow = (id: number) => {
    setFlowContext(undefined)
    setFlowId(id)
    setFlowStepIndex(0)
    setFlowSiteByStep({})
    setFlowReturnAnchor(null)
    nextOpenSeq()
    setTab('flows')
  }

  const selectFlowId = useCallback((id: number | null) => {
    const next = id ?? undefined
    const changed = flowIdRef.current !== next
    flowIdRef.current = next
    setFlowId(next)
    if (changed) {
      setFlowStepIndex(0)
      setFlowSiteByStep({})
      setFlowReturnAnchor(null)
    }
  }, [])

  const openArch = (blockId: string) => {
    setArchParent(blockId)
    setArchContext(blockId)
    nextOpenSeq()
    setTab('arch')
  }

  const openExport = (scope: ExportScope, format: ExportFormat = 'html', label?: string) => {
    setExportFormat(format)
    setExportScope(scope)
    setExportScopeLabel(label ?? null)
  }

  const closeExport = () => {
    setExportScope(null)
    setExportScopeLabel(null)
  }

  const exportCurrent = () => {
    const node = selected?.id ?? (overlay ? null : focus)
    openExport(tab === 'graph' && node ? { kind: 'node', value: node } : { kind: 'all' })
  }

  /** NG-ACT-1: mở màn ảnh hưởng từ id của nút chọn trong trang đồ thị (không cần GraphNode). */
  const showImpactById = async (id: string) => {
    const request = ++impactRequest.current
    setPanel('changes')
    setImpactPending(true)
    try {
      const impact = await window.nexgraph.graph.impactOf(projectId, id)
      if (request === impactRequest.current) setNodeImpact(impact)
    } catch (e) {
      if (request === impactRequest.current) setFeedback(errorMsg(e))
    } finally {
      if (request === impactRequest.current) setImpactPending(false)
    }
  }

  const showImpact = async (node: GraphNode) => showImpactById(node.id)

  const openNode = (node: GraphNode) => {
    if (pathFrom) return void findPath(pathFrom, node)
    nodeRequest.current++
    setRestoreViewport(null)
    clearOverlay()
    setSelected(node)
    setFocus(node.id)
    setTab('graph')
  }

  // Mở theo id (từ khối tệp hoặc bằng chứng của mũi tên): lấy chi tiết nút để thẻ thông tin có nội dung.
  const openNodeId = (id: string) => {
    const request = ++nodeRequest.current
    setRestoreViewport(null)
    clearOverlay()
    setFocus(id)
    setTab('graph')
    setSelected(null)
    void window.nexgraph.graph.node(projectId, id)
      .then((node) => { if (request === nodeRequest.current) setSelected(node) })
      .catch((error: unknown) => { if (request === nodeRequest.current) setFeedback(errorMsg(error)) })
  }

  const selectGraphNode = (node: GraphNode) => {
    nodeRequest.current++
    if (pathFrom) void findPath(pathFrom, node)
    else {
      setSelected(node)
      if (!overlay) {
        setRestoreViewport(null)
        setFocus(node.id)
      }
    }
  }

  const backToRoot = () => {
    nodeRequest.current++
    setRestoreViewport(null)
    setFocus(null)
    setSelected(null)
  }

  const graphContext: AgentContextItem | undefined = tab === 'graph' && selected
    ? { kind: 'node', nodeId: selected.id, label: selected.label }
    : tab === 'flows' && flowContext !== undefined
      ? { kind: 'flow', flowId: flowContext, label: tr('Luồng {id}', { id: flowContext }) }
      : tab === 'arch'
        ? { kind: 'architecture', blockId: archContext ?? 'root', label: archContext ?? tr('Kiến trúc dự án') }
        : undefined

  return {
    live,
    nodeImpact,
    setNodeImpact,
    impactPending,
    changes,
    highlights,
    archParent,
    setArchParent,
    archContext,
    setArchContext,
    archLayerId,
    setArchLayerId,
    flowId,
    selectFlowId,
    setFlowContext,
    flowStepIndex,
    setFlowStepIndex,
    flowSiteByStep,
    setFlowSiteByStep,
    flowReturnAnchor,
    setFlowReturnAnchor,
    graphFocusMode,
    setGraphFocusMode,
    graphFocusBackStack,
    setGraphFocusBackStack,
    graphFocusSelection,
    setGraphFocusSelection,
    studyNav,
    setStudyNav,
    focus,
    selected,
    setSelected,
    menu,
    setMenu,
    pathFrom,
    setPathFrom,
    pathMaxHops,
    setPathMaxHops,
    pathDirected,
    setPathDirected,
    findPath,
    overlay,
    restoreViewport,
    setViewportApi,
    changeOverlayPage,
    cancelHighlightAndRestore,
    notice,
    exportScope,
    exportScopeLabel,
    exportFormat,
    closeExport,
    resetGraphState,
    clearOverlay,
    askOnGraph,
    highlightFromChat,
    openFlow,
    openArch,
    openNode,
    openNodeId,
    openExport,
    exportCurrent,
    showImpact,
    showImpactById,
    selectGraphNode,
    backToRoot,
    graphContext
  }
}
