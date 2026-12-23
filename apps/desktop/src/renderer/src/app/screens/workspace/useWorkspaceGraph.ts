import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { ExportFormat, ExportScope, FocusBackEntry, FocusSelectionState, GraphEdge, GraphNode, NodeImpact } from '@nexgraph/contracts/graph-types'
import type { StudyNavigationState } from '@nexgraph/contracts/m4-views'
import type { AgentContextItem } from '@nexgraph/contracts/agent-types'
import type { HighlightKind } from '../../../features/graph/kindStyle'
import type { FlowReturnAnchor } from '../../../features/flows/FlowStepPanel'
import { useChanges } from '../../../features/changes/useChanges'
import { notify } from '../../../shared/ui/NotificationCenter'
import { errorMsg } from '../../../shared/lib/errorText'
import { msg, msgId, msgText, type Message } from '../../../shared/lib/messages'
import { askNotice, pathFound, pathNoLink } from '../../../shared/lib/pathNotice'
import { tr } from '../../../i18n/strings'
import { impactAsChanges, type Overlay, type Panel, type Tab } from './types'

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
  const [overlay, setOverlay] = useState<Overlay | null>(null)
  const [notice, setNoticeText] = useState<Message | null>(null)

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
    if (!pathFrom || hidden) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setPathFrom(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [pathFrom, hidden])

  const resetGraphState = useCallback(() => {
    graphRequest.current++
    nodeRequest.current++
    impactRequest.current++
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
      const isDefault = maxHops === 4 && directed === true
      const r = isDefault
        ? await window.nexgraph.graph.paths(projectId, [from.id, to.id])
        : await window.nexgraph.graph.paths(projectId, [from.id, to.id], { maxHops, directed })
      if (request !== graphRequest.current) return
      // Không nối được: chỉ tô hai nút, không vẽ mũi tên (spec gốc §5.8).
      setOverlay({ nodes: r.nodes, edges: r.unconnected.length ? [] : r.edges })
      setNotice(r.unconnected.length ? pathNoLink() : pathFound(r.edges.length, r.confidence ?? null))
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

  const highlightFromChat = (nodes: GraphNode[], edges: GraphEdge[], note: string | null) => {
    graphRequest.current++
    setOverlay(nodes.length ? { nodes, edges } : null)
    setNotice(note)
    setTab('graph')
  }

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
    setFlowId((prev) => {
      if (prev !== next) {
        setFlowStepIndex(0)
        setFlowSiteByStep({})
        setFlowReturnAnchor(null)
      }
      return next
    })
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
    clearOverlay()
    setSelected(node)
    setFocus(node.id)
    setTab('graph')
  }

  // Mở theo id (từ khối tệp hoặc bằng chứng của mũi tên): lấy chi tiết nút để thẻ thông tin có nội dung.
  const openNodeId = (id: string) => {
    const request = ++nodeRequest.current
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
      if (!overlay) setFocus(node.id)
    }
  }

  const backToRoot = () => {
    nodeRequest.current++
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
