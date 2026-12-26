import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  EdgeControlLabel,
  FlowBoundary,
  FlowBoundaryCandidate,
  FlowBoundaryReason,
  FlowCallSite,
  FlowCodeOrderCallSite,
  FlowStep,
  GraphEdge,
  GraphNode,
  TestsForResult
} from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { EdgeEvidenceDrawer, type GraphEdgeWithEvidence } from '../graph/NodeInspector'
import { isVirtualSource } from '../graph/virtualSource'

export type { FlowBoundary, FlowBoundaryCandidate, FlowBoundaryReason }

export type OrderedFlowStep = FlowStep & {
  call_order?: number | null
  control_label?: EdgeControlLabel | null
  repeat_count?: number
  edge_type?: string | null
  confidence?: GraphEdge['confidence'] | null
  confidence_score?: number | null
  call_sites?: FlowCallSite[]
  revision_mismatch?: boolean
  caller_file?: string | null
  source_file?: string | null
  col?: number | null
  resolution_method?: string | null
  rationale?: string | null
  missing_reason?: string | null
  boundary?: FlowBoundary | null
  boundaries?: FlowBoundary[]
}

export interface FlowReturnAnchor {
  flowId?: number
  stepIndex: number
  callerLabel: string
  callerFile: string
  line: number
  col: number
  calleeId: string
  calleeLabel: string
}

const controlTitle = (label: EdgeControlLabel): string => {
  if (label === 'await') return tr('Lời gọi bất đồng bộ (await)')
  if (label === 'maybe') return tr('Lời gọi có điều kiện (if/try/switch)')
  if (label === 'loop') return tr('Lời gọi lặp trong vòng lặp (for/while)')
  if (label === 'await_loop') return tr('Lời gọi bất đồng bộ trong vòng lặp')
  return tr('Lời gọi có điều kiện trong vòng lặp')
}

const testsSourceLabel = (source: TestsForResult['source']): string => {
  if (source === 'graph') return 'Đồ thị'
  if (source === 'text_search') return 'Tìm kiếm văn bản'
  return 'Không có'
}

const boundaryReasonTitle = (reason: FlowBoundaryReason): string => {
  switch (reason) {
    case 'cycle':
      return tr('Vòng lặp gọi')
    case 'dynamic_call':
      return tr('Lời gọi động')
    case 'external_library':
      return tr('Thư viện ngoài')
    case 'polymorphic_unresolved':
      return tr('Đa hình chưa phân giải')
    case 'parse_error':
      return tr('Lỗi phân tích cú pháp')
    case 'max_depth':
      return tr('Đạt giới hạn độ sâu')
    case 'terminal_return':
      return tr('Điểm trả về kết thúc')
  }
}

const boundaryDefaultMessage = (reason: FlowBoundaryReason): string => {
  switch (reason) {
    case 'cycle':
      return tr('Luồng gặp vòng lặp trên nhánh hiện tại nên dừng mở rộng.')
    case 'dynamic_call':
      return tr('Lời gọi động không xác định được một đích tĩnh duy nhất.')
    case 'external_library':
      return tr('Đích nằm trong thư viện ngoài dự án.')
    case 'polymorphic_unresolved':
      return tr('Lời gọi đa hình có nhiều triển khai ứng viên; không tự chọn một ứng viên.')
    case 'parse_error':
      return tr('Tệp nguồn gặp lỗi cú pháp nên dừng truy vết sâu hơn.')
    case 'max_depth':
      return tr('Đã chạm giới hạn độ sâu truy vết của luồng.')
    case 'terminal_return':
      return tr('Luồng kết thúc tại lệnh trả về.')
  }
}

const stepLabelText = (s: FlowStep): string => s.display_label ?? s.node.label

const callerLabelText = (steps: FlowStep[], s: FlowStep): string => {
  if (s.caller_label) return s.caller_label
  if (!s.caller) return ''
  const matched = steps.find((item) => item.node.id === s.caller)
  if (matched) return stepLabelText(matched)
  return s.caller.split('::').pop()?.split('#')[0] ?? s.caller
}

const boundarySymbolQuery = (b: FlowBoundary): string => {
  const rawLabel = b.label ?? b.node_label ?? b.target_label
  if (rawLabel?.trim()) return rawLabel.trim()
  if (b.node_id) {
    return b.node_id.split('::').pop()?.split('#')[0]?.trim() ?? ''
  }
  return ''
}

interface Props {
  projectId?: string
  flowId?: number
  steps: FlowStep[]
  currentIndex: number
  onSelectStep: (index: number) => void
  onOpenCode: (file: string, line: number, lineEnd?: number, column?: number) => void
  onOpenNode: (nodeId: string) => void
  codeSlice?: string | null
  codeError?: string | null
  /** CodeSlice.truncated: engine chỉ trả phần đầu của tệp dài. */
  codeTruncated?: boolean
  selectedSiteByStep?: Record<number, number>
  onSelectedSiteByStepChange?: (next: Record<number, number>) => void
  returnAnchor?: FlowReturnAnchor | null
  onReturnAnchorChange?: (anchor: FlowReturnAnchor | null) => void
  boundaries?: FlowBoundary[]
  codeOrderCallSites?: FlowCodeOrderCallSite[]
  viewMode?: 'bfs' | 'code_order'
  onViewModeChange?: (mode: 'bfs' | 'code_order') => void
  onFindImplementations?: (boundary: FlowBoundary) => void
}

export function FlowStepPanel({
  projectId,
  flowId,
  steps,
  currentIndex,
  onSelectStep,
  onOpenCode,
  onOpenNode,
  codeSlice,
  codeError,
  codeTruncated,
  selectedSiteByStep: controlledSiteByStep,
  onSelectedSiteByStepChange,
  returnAnchor: controlledReturnAnchor,
  onReturnAnchorChange,
  boundaries: propBoundaries,
  codeOrderCallSites,
  viewMode: controlledViewMode,
  onViewModeChange,
  onFindImplementations
}: Props) {
  const currentStep = steps[currentIndex] as OrderedFlowStep | undefined
  const node = currentStep?.node
  const [internalSiteByStep, setInternalSiteByStep] = useState<Record<number, number>>({})
  const [internalReturnAnchor, setInternalReturnAnchor] = useState<FlowReturnAnchor | null>(null)
  const [internalViewMode, setInternalViewMode] = useState<'bfs' | 'code_order'>('bfs')
  const [edgeEvidenceOpen, setEdgeEvidenceOpen] = useState(false)
  const [testsOpen, setTestsOpen] = useState(false)
  const [testsLoading, setTestsLoading] = useState(false)
  const [testsResult, setTestsResult] = useState<TestsForResult | null>(null)
  const [testsError, setTestsError] = useState<Message | null>(null)
  const [implLookup, setImplLookup] = useState<Record<string, { loading: boolean; items: GraphNode[]; error: Message | null }>>({})

  const viewMode = controlledViewMode ?? internalViewMode
  const updateViewMode = (mode: 'bfs' | 'code_order') => {
    if (controlledViewMode === undefined) setInternalViewMode(mode)
    onViewModeChange?.(mode)
  }

  const selectedSiteByStep = controlledSiteByStep ?? internalSiteByStep
  const returnAnchor = controlledReturnAnchor !== undefined ? controlledReturnAnchor : internalReturnAnchor

  const setSelectedSiteByStep = (updater: (cur: Record<number, number>) => Record<number, number>) => {
    const next = updater(selectedSiteByStep)
    if (controlledSiteByStep === undefined) setInternalSiteByStep(next)
    onSelectedSiteByStepChange?.(next)
  }

  const setReturnAnchor = (next: FlowReturnAnchor | null) => {
    if (controlledReturnAnchor === undefined) setInternalReturnAnchor(next)
    onReturnAnchorChange?.(next)
  }

  const mountedRef = useRef(true)
  const testsReqRef = useRef(0)
  const implScopeRef = useRef(0)
  const implReqByKeyRef = useRef<Record<string, number>>({})
  const prevScopeRef = useRef<{ projectId?: string; flowId?: number }>({ projectId, flowId })
  const activeKey = `${projectId ?? ''}\0${node?.id ?? ''}`
  const activeKeyRef = useRef(activeKey)
  activeKeyRef.current = activeKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      testsReqRef.current += 1
      implScopeRef.current += 1
      implReqByKeyRef.current = {}
    }
  }, [])

  // Chỉ xoá trạng thái nội bộ khi đổi dự án hoặc đổi sang một luồng khác — không xoá khi remount / nạp lại `steps` của cùng `flowId`.
  useEffect(() => {
    const prev = prevScopeRef.current
    const projectChanged = prev.projectId !== projectId
    const flowChanged = flowId !== undefined && prev.flowId !== undefined && prev.flowId !== flowId
    prevScopeRef.current = { projectId, flowId }
    if (!projectChanged && !flowChanged) return
    implScopeRef.current += 1
    implReqByKeyRef.current = {}
    if (controlledSiteByStep === undefined) setInternalSiteByStep({})
    if (controlledReturnAnchor === undefined) setInternalReturnAnchor(null)
    setImplLookup({})
  }, [projectId, flowId, controlledSiteByStep, controlledReturnAnchor])

  useEffect(() => {
    void activeKey
    testsReqRef.current += 1
    setTestsOpen(false)
    setTestsLoading(false)
    setTestsResult(null)
    setTestsError(null)
    setEdgeEvidenceOpen(false)
  }, [activeKey])

  const stepLabel = stepLabelText
  const callerText = (s: FlowStep): string => callerLabelText(steps, s)

  const callerStep = currentStep?.caller ? steps.find((item) => item.node.id === currentStep.caller) : undefined
  const callerFile = currentStep?.caller_file ?? currentStep?.source_file ?? callerStep?.node.file ?? null
  const callSites = !currentStep?.revision_mismatch && Array.isArray(currentStep?.call_sites) && currentStep.call_sites.length > 0
    ? currentStep.call_sites
    : []
  const activeSiteIdx = callSites.length > 0
    ? Math.min(selectedSiteByStep[currentIndex] ?? 0, callSites.length - 1)
    : -1
  const activeSite = activeSiteIdx >= 0 ? callSites[activeSiteIdx] : undefined
  const callLine = activeSite?.line ?? currentStep?.line ?? null
  const callCol = activeSite?.col ?? currentStep?.col ?? 1
  const showMergedNotice = Boolean(
    currentStep && (currentStep.revision_mismatch || (currentStep.caller != null && callSites.length === 0))
  )
  const canQueryTests = Boolean(
    projectId && node && typeof window !== 'undefined' && typeof window.nexgraph?.graph?.testsFor === 'function'
  )

  const currentEdgeForDrawer = useMemo<GraphEdgeWithEvidence | null>(() => {
    if (!currentStep || !node || !currentStep.caller) return null
    const rawLine = activeSite?.line ?? currentStep.line ?? null
    const validLine = typeof rawLine === 'number' && Number.isFinite(rawLine) && rawLine > 0 ? rawLine : null
    const rawCol = activeSite?.col ?? currentStep.col ?? null
    const validCol = typeof rawCol === 'number' && Number.isFinite(rawCol) && rawCol > 0 ? rawCol : null
    const baseType = currentStep.edge_type ?? (node.kind === 'route' ? 'HTTP_CALLS' : callerStep?.node.kind === 'route' ? 'HANDLES' : 'CALLS')
    return {
      id: currentStep.order,
      source: currentStep.caller,
      target: node.id,
      type: baseType,
      subtype: null,
      confidence: currentStep.confidence ?? null,
      confidence_score: currentStep.confidence_score ?? null,
      origin: currentStep.resolution_method ?? null,
      source_label: callerLabelText(steps, currentStep),
      target_label: stepLabelText(currentStep),
      source_file: callerFile,
      resolution_method: currentStep.resolution_method ?? null,
      rationale: currentStep.rationale ?? null,
      missing_reason: currentStep.missing_reason ?? null,
      evidence: validLine != null || callerFile
        ? {
            file: callerFile,
            source_file: callerFile,
            line: validLine,
            col: validCol,
            resolution_method: currentStep.resolution_method ?? null,
            rationale: currentStep.rationale ?? null,
            missing_reason: currentStep.missing_reason ?? null
          }
        : null
    }
  }, [steps, currentStep, node, activeSite, callerStep, callerFile])

  // Danh sách vị trí gọi theo thứ tự mã (`C02`), không bao giờ dựng thẻ giả từ `repeat_count`.
  const codeOrderEntries = useMemo(() => {
    type CodeOrderEntry =
      | {
          kind: 'site'
          key: string
          stepIndex: number
          siteIndex: number
          step: OrderedFlowStep
          site: FlowCallSite
          callerFile: string | null
          callerName: string
        }
      | {
          kind: 'merged'
          key: string
          stepIndex: number
          step: OrderedFlowStep
          callerFile: string | null
          callerName: string
          revisionMismatch: boolean
        }

    const entries: CodeOrderEntry[] = []
    if (Array.isArray(codeOrderCallSites) && codeOrderCallSites.length > 0) {
      const siteCountByStep = new Map<number, number>()
      codeOrderCallSites.forEach((rawSite, idx) => {
        const stepIndex = steps.findIndex((s) => s.order === rawSite.step_order)
        if (stepIndex < 0) return
        const s = steps[stepIndex] as OrderedFlowStep
        if (s.revision_mismatch) return
        const siteIndex = siteCountByStep.get(stepIndex) ?? 0
        siteCountByStep.set(stepIndex, siteIndex + 1)
        const line = rawSite.line ?? s.line ?? 1
        const col = rawSite.col ?? 1
        const rowCallerStep = s.caller ? steps.find((item) => item.node.id === s.caller) : undefined
        const rowCallerFile = rawSite.caller_file ?? s.caller_file ?? s.source_file ?? rowCallerStep?.node.file ?? null
        const rowCallerName = rawSite.caller_label ?? (callerLabelText(steps, s) || stepLabelText(s))
        entries.push({
          kind: 'site',
          key: `top-site-${rawSite.order}-${rawSite.step_order}-${rawSite.target_id}-${line}-${col}-${idx}`,
          stepIndex,
          siteIndex,
          step: s,
          site: {
            order: rawSite.order,
            line,
            col,
            start_byte: rawSite.start_byte ?? 0,
            target_name: rawSite.target_name,
            target_id: rawSite.target_id,
            control_label: rawSite.control_label ?? null
          },
          callerFile: rowCallerFile,
          callerName: rowCallerName
        })
      })
      steps.forEach((raw, stepIndex) => {
        const s = raw as OrderedFlowStep
        if (!s.revision_mismatch && ((siteCountByStep.get(stepIndex) ?? 0) > 0 || s.caller == null)) return
        const rowCallerStep = s.caller ? steps.find((item) => item.node.id === s.caller) : undefined
        const rowCallerFile = s.caller_file ?? s.source_file ?? rowCallerStep?.node.file ?? null
        const rowCallerName = callerLabelText(steps, s) || stepLabelText(s)
        entries.push({
          kind: 'merged',
          key: `merged-top-${s.order}-${s.node.id}-${stepIndex}`,
          stepIndex,
          step: s,
          callerFile: rowCallerFile,
          callerName: rowCallerName,
          revisionMismatch: Boolean(s.revision_mismatch)
        })
      })
      return entries
    }

    steps.forEach((raw, stepIndex) => {
      const s = raw as OrderedFlowStep
      const rowCallerStep = s.caller ? steps.find((item) => item.node.id === s.caller) : undefined
      const rowCallerFile = s.caller_file ?? s.source_file ?? rowCallerStep?.node.file ?? null
      const rowCallerName = callerLabelText(steps, s) || stepLabelText(s)

      if (s.revision_mismatch) {
        entries.push({
          kind: 'merged',
          key: `merged-mismatch-${s.order}-${s.node.id}-${stepIndex}`,
          stepIndex,
          step: s,
          callerFile: rowCallerFile,
          callerName: rowCallerName,
          revisionMismatch: true
        })
        return
      }

      if (Array.isArray(s.call_sites) && s.call_sites.length > 0) {
        const sortedSites = [...s.call_sites].sort((a, b) => (
          a.order - b.order || a.start_byte - b.start_byte || a.line - b.line || a.col - b.col
        ))
        sortedSites.forEach((site, siteIndex) => {
          entries.push({
            kind: 'site',
            key: `code-site-${s.order}-${s.caller ?? 'root'}-${site.start_byte}-${site.line}-${site.col}-${siteIndex}`,
            stepIndex,
            siteIndex,
            step: s,
            site,
            callerFile: rowCallerFile,
            callerName: rowCallerName
          })
        })
        return
      }

      if (s.caller != null) {
        entries.push({
          kind: 'merged',
          key: `merged-step-${s.order}-${s.caller}-${s.node.id}-${stepIndex}`,
          stepIndex,
          step: s,
          callerFile: rowCallerFile,
          callerName: rowCallerName,
          revisionMismatch: false
        })
      }
    })
    return entries
  }, [steps, codeOrderCallSites])

  // Gộp boundary ở cuối luồng (`C04`) từ props và các bước, giữ nguyên danh sách ứng viên (không tự chọn một).
  const allBoundaries = useMemo(() => {
    const collected: FlowBoundary[] = [...(propBoundaries ?? [])]
    for (const raw of steps) {
      const s = raw as OrderedFlowStep
      if (s.boundary) collected.push(s.boundary)
      if (Array.isArray(s.boundaries)) collected.push(...s.boundaries)
    }
    const seen = new Set<string>()
    return collected.filter((b) => {
      const key = `${b.reason}:${b.node_id ?? ''}:${b.file ?? ''}:${b.line ?? ''}:${b.step_order ?? ''}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }, [propBoundaries, steps])

  const recordAnchor = (siteLine: number, siteCol: number) => {
    if (!currentStep || !node || !callerFile) return
    setReturnAnchor({
      flowId,
      stepIndex: currentIndex,
      callerLabel: callerText(currentStep),
      callerFile,
      line: siteLine,
      col: siteCol,
      calleeId: node.id,
      calleeLabel: stepLabel(currentStep)
    })
  }

  const handleSelectCallSite = (idx: number, site: FlowCallSite, targetStepIndex = currentIndex) => {
    const targetStep = steps[targetStepIndex] as OrderedFlowStep | undefined
    const targetCallerStep = targetStep?.caller ? steps.find((item) => item.node.id === targetStep.caller) : undefined
    const targetCallerFile = targetStep?.caller_file ?? targetStep?.source_file ?? targetCallerStep?.node.file ?? callerFile
    if (targetStepIndex !== currentIndex) {
      onSelectStep(targetStepIndex)
    }
    setSelectedSiteByStep((cur) => ({ ...cur, [targetStepIndex]: idx }))
    if (targetCallerFile && targetStep) {
      setReturnAnchor({
        flowId,
        stepIndex: targetStepIndex,
        callerLabel: callerText(targetStep),
        callerFile: targetCallerFile,
        line: site.line,
        col: site.col,
        calleeId: targetStep.node.id,
        calleeLabel: stepLabel(targetStep)
      })
      onOpenCode(targetCallerFile, site.line, undefined, site.col)
    }
  }

  const handleOpenCallLine = () => {
    if (!callerFile || callLine == null) return
    recordAnchor(callLine, callCol)
    onOpenCode(callerFile, callLine, undefined, callCol)
  }

  const handleOpenDefinition = () => {
    if (!node?.file) return
    if (callerFile && callLine != null) {
      recordAnchor(callLine, callCol)
    }
    onOpenCode(node.file, node.line_start ?? 1, node.line_end ?? undefined)
  }

  const handleOpenMergedCode = (targetStep: OrderedFlowStep | undefined = currentStep) => {
    if (!targetStep) return
    const targetCallerStep = targetStep.caller ? steps.find((item) => item.node.id === targetStep.caller) : undefined
    const targetCallerFile = targetStep.caller_file ?? targetStep.source_file ?? targetCallerStep?.node.file ?? null
    if (targetCallerFile && targetStep.line != null) {
      onOpenCode(targetCallerFile, targetStep.line, undefined, targetStep === currentStep ? activeSite?.col : undefined)
      return
    }
    if (targetStep.node.file) {
      onOpenCode(targetStep.node.file, targetStep.node.line_start ?? 1, targetStep.node.line_end ?? undefined)
    }
  }

  const handleReturnToAnchor = () => {
    if (!returnAnchor) return
    onSelectStep(returnAnchor.stepIndex)
    onOpenCode(returnAnchor.callerFile, returnAnchor.line, undefined, returnAnchor.col)
  }

  const handleOpenNode = () => {
    if (node) {
      onOpenNode(node.id)
    }
  }

  const handleFindImplementations = async (boundary: FlowBoundary, boundaryKey: string) => {
    if (onFindImplementations) {
      onFindImplementations(boundary)
      return
    }
    const query = boundarySymbolQuery(boundary)
    if (projectId && query && typeof window !== 'undefined' && typeof window.nexgraph?.graph?.search === 'function') {
      const scopeToken = implScopeRef.current
      const keyReq = (implReqByKeyRef.current[boundaryKey] ?? 0) + 1
      implReqByKeyRef.current[boundaryKey] = keyReq
      setImplLookup((cur) => ({ ...cur, [boundaryKey]: { loading: true, items: cur[boundaryKey]?.items ?? [], error: null } }))
      try {
        const hits = await window.nexgraph.graph.search(projectId, query, { limit: 10 })
        if (!mountedRef.current || scopeToken !== implScopeRef.current || implReqByKeyRef.current[boundaryKey] !== keyReq) return
        const items = hits.map((h) => h.node).filter((n) => n.id !== boundary.node_id)
        if (items.length === 0 && boundary.node_id) {
          onOpenNode(boundary.node_id)
        }
        setImplLookup((cur) => ({ ...cur, [boundaryKey]: { loading: false, items, error: null } }))
      } catch (err) {
        if (!mountedRef.current || scopeToken !== implScopeRef.current || implReqByKeyRef.current[boundaryKey] !== keyReq) return
        setImplLookup((cur) => ({ ...cur, [boundaryKey]: { loading: false, items: [], error: errorMsg(err) } }))
      }
      return
    }
    if (boundary.node_id) {
      onOpenNode(boundary.node_id)
    }
  }

  const handleViewTests = async () => {
    if (!projectId || !node || typeof window === 'undefined' || typeof window.nexgraph?.graph?.testsFor !== 'function') {
      return
    }
    const reqId = ++testsReqRef.current
    const expectedProjectId = projectId
    const expectedNodeId = node.id
    const expectedKey = `${expectedProjectId}\0${expectedNodeId}`
    setTestsOpen(true)
    setTestsLoading(true)
    setTestsError(null)
    try {
      const result = await window.nexgraph.graph.testsFor(expectedProjectId, expectedNodeId)
      if (!mountedRef.current || reqId !== testsReqRef.current || activeKeyRef.current !== expectedKey) {
        return
      }
      if (result.node_id && result.node_id !== expectedNodeId) {
        setTestsError(msg('Phản hồi test liên quan không khớp nút đang chọn.'))
        setTestsResult(null)
        return
      }
      setTestsResult(result)
    } catch (err) {
      if (!mountedRef.current || reqId !== testsReqRef.current || activeKeyRef.current !== expectedKey) {
        return
      }
      setTestsError(errorMsg(err))
      setTestsResult(null)
    } finally {
      if (mountedRef.current && reqId === testsReqRef.current && activeKeyRef.current === expectedKey) {
        setTestsLoading(false)
      }
    }
  }

  return (
    <aside className="step-panel-col">
      <div className="step-list-header" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <span>{tr('Các bước trong luồng ({count})', { count: steps.length })}</span>
        <div role="tablist" aria-label={tr('Chế độ xem luồng')} style={{ display: 'inline-flex', gap: 4 }}>
          <button
            type="button"
            role="tab"
            className={`btn-action${viewMode === 'bfs' ? ' current' : ''}`}
            aria-selected={viewMode === 'bfs'}
            onClick={() => updateViewMode('bfs')}
          >
            {tr('Theo bước (BFS)')}
          </button>
          <button
            type="button"
            role="tab"
            className={`btn-action${viewMode === 'code_order' ? ' current' : ''}`}
            aria-selected={viewMode === 'code_order'}
            onClick={() => updateViewMode('code_order')}
          >
            {tr('Theo mã')}
          </button>
        </div>
      </div>

      {viewMode === 'bfs' ? (
        <div className="step-list">
          {steps.map((raw, idx) => {
            const s = raw as OrderedFlowStep
            const isCurrent = idx === currentIndex
            const indent = Math.min(s.depth * 12, 60)
            const rowCallerStep = s.caller ? steps.find((item) => item.node.id === s.caller) : null
            const isHttp = s.edge_type === 'HTTP_CALLS' || s.edge_type === 'HANDLES' || s.node.kind === 'route' || rowCallerStep?.node.kind === 'route'
            const seqNum = s.call_order != null ? s.call_order + 1 : idx + 1
            return (
              <div
                key={`${s.order}-${s.caller ?? 'root'}-${s.node.id}-${s.line ?? 'x'}-${idx}`}
                role="button"
                tabIndex={0}
                className={`step-row ${isCurrent ? 'current' : ''}`}
                style={{ paddingLeft: `${8 + indent}px` }}
                onClick={() => onSelectStep(idx)}
                onKeyDown={(e) => e.key === 'Enter' && onSelectStep(idx)}
                aria-pressed={isCurrent}
              >
                <span className="step-num tabular-num" title={tr('Thứ tự thực thi #{n}', { n: seqNum })}>{seqNum}</span>
                <span className="step-name" title={stepLabel(s)}>{stepLabel(s)}</span>
                {s.control_label && (
                  <span className={`flow-control-badge is-${s.control_label}`} title={controlTitle(s.control_label)}>
                    {s.control_label}
                  </span>
                )}
                {s.repeat_count && s.repeat_count > 1 && (
                  <span className="flow-repeat-badge tabular-num" title={tr('Được gọi lặp {n} lần tại hàm gọi', { n: s.repeat_count })}>
                    ×{s.repeat_count}
                  </span>
                )}
                {isHttp && <span className="flow-http-badge" title={s.node.kind === 'route' ? 'HTTP_CALLS' : 'HANDLES'}>HTTP</span>}
              </div>
            )
          })}
        </div>
      ) : (
        <div className="step-list" aria-label={tr('Vị trí gọi theo mã')}>
          {codeOrderEntries.length === 0 ? (
            <p className="muted small" style={{ padding: '6px 4px' }}>
              {tr('Chưa có vị trí gọi theo thứ tự mã cho luồng này.')}
            </p>
          ) : (
            codeOrderEntries.map((entry) => {
              if (entry.kind === 'merged') {
                const canOpen = Boolean((entry.callerFile && entry.step.line != null) || entry.step.node.file)
                return (
                  <div key={entry.key} className="flow-callsite-notice muted small" style={{ padding: '6px 8px', borderRadius: 6, border: '1px solid var(--color-border)' }}>
                    <div>
                      <strong>{`${entry.callerName} → ${stepLabel(entry.step)}`}</strong>
                      {entry.step.repeat_count && entry.step.repeat_count > 1 && (
                        <span className="flow-repeat-badge tabular-num" style={{ marginLeft: 6 }}>{`×${entry.step.repeat_count}`}</span>
                      )}
                    </div>
                    <p style={{ margin: '2px 0 4px' }}>
                      {entry.revisionMismatch
                        ? tr('Tệp nguồn trên đĩa đã lệch phiên bản lập chỉ mục; đang hiển thị bước gộp.')
                        : tr('Chưa có danh sách vị trí gọi chi tiết; đang hiển thị bước gộp.')}
                    </p>
                    <button
                      type="button"
                      className="btn-action"
                      onClick={() => {
                        onSelectStep(entry.stepIndex)
                        handleOpenMergedCode(entry.step)
                      }}
                      disabled={!canOpen}
                    >
                      {tr('Mở mã')}
                    </button>
                  </div>
                )
              }
              const isActive = entry.stepIndex === currentIndex && (selectedSiteByStep[entry.stepIndex] ?? 0) === entry.siteIndex
              return (
                <button
                  key={entry.key}
                  type="button"
                  className={`step-row${isActive ? ' current' : ''}`}
                  aria-pressed={isActive}
                  onClick={() => handleSelectCallSite(entry.siteIndex, entry.site, entry.stepIndex)}
                >
                  <span className="step-num tabular-num">{entry.site.order + 1}</span>
                  <span className="step-name">{`${entry.callerName} → ${entry.site.target_name} · L${entry.site.line}:${entry.site.col}`}</span>
                  {entry.site.control_label && (
                    <span className={`flow-control-badge is-${entry.site.control_label}`}>
                      {entry.site.control_label}
                    </span>
                  )}
                </button>
              )
            })
          )}
        </div>
      )}

      {node && currentStep && (
        <div className="step-detail-card">
          <div className="detail-node-name" title={stepLabel(currentStep)}>
            {stepLabel(currentStep)}
            {currentStep.control_label && (
              <span className={`flow-control-badge is-${currentStep.control_label}`} title={controlTitle(currentStep.control_label)}>
                {currentStep.control_label}
              </span>
            )}
            {currentStep.repeat_count && currentStep.repeat_count > 1 && (
              <span className="flow-repeat-badge tabular-num">×{currentStep.repeat_count}</span>
            )}
            {(currentStep.edge_type === 'HTTP_CALLS' || currentStep.edge_type === 'HANDLES' || node.kind === 'route' || (currentStep.caller && callerStep?.node.kind === 'route')) && (
              <span className="flow-http-badge">HTTP</span>
            )}
          </div>
          {node.file && (
            <div className="detail-location" title={`${node.file}:${node.line_start ?? 1}`}>
              {node.file}:{node.line_start ?? 1}
              {node.line_end && node.line_end !== node.line_start ? `–${node.line_end}` : ''}
            </div>
          )}
          {currentStep.caller && callLine != null && (
            <div className="muted small" style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
              {vi.flows.calledFrom(callerText(currentStep), callLine)}
              {callerFile ? ` (${callerFile}:${callLine}:${callCol})` : ''}
              {currentStep.confidence && (
                <span className={`confidence-badge is-${currentStep.confidence.toLowerCase()}`}>
                  {currentStep.confidence}
                </span>
              )}
            </div>
          )}

          {callSites.length > 0 && (
            <div className="flow-call-sites-box" aria-label={tr('Vị trí gọi trong hàm gọi')}>
              <div className="muted small">
                {tr('Vị trí gọi cụ thể ({count})', { count: callSites.length })}
              </div>
              <ul className="flow-call-sites">
                {callSites.map((site, idx) => (
                  <li key={`${site.order}-${site.start_byte}-${site.line}-${site.col}`}>
                    <button
                      type="button"
                      className={`btn-action${idx === activeSiteIdx ? ' current' : ''}`}
                      aria-pressed={idx === activeSiteIdx}
                      onClick={() => handleSelectCallSite(idx, site)}
                    >
                      <span>{`#${site.order + 1} · ${site.target_name} · L${site.line}:${site.col}`}</span>
                      {site.control_label && (
                        <span className={`flow-control-badge is-${site.control_label}`}>
                          {site.control_label}
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {showMergedNotice && (
            <div className="flow-callsite-notice muted small">
              <p>
                {currentStep.revision_mismatch
                  ? tr('Tệp nguồn trên đĩa đã lệch phiên bản lập chỉ mục; đang hiển thị bước gộp.')
                  : tr('Chưa có danh sách vị trí gọi chi tiết; đang hiển thị bước gộp.')}
              </p>
              <button
                type="button"
                className="btn-action"
                onClick={() => handleOpenMergedCode(currentStep)}
                disabled={!((callerFile && currentStep?.line != null) || node.file)}
              >
                {tr('Mở mã')}
              </button>
            </div>
          )}

          {returnAnchor && (
            <div className="flow-return-anchor muted small" style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
              <span>
                {`${returnAnchor.callerLabel} (${returnAnchor.callerFile}:${returnAnchor.line}:${returnAnchor.col}) → ${returnAnchor.calleeLabel}`}
              </span>
              <button type="button" className="btn-action" onClick={handleReturnToAnchor}>
                {tr('Quay lại dòng gọi')}
              </button>
            </div>
          )}

          {codeSlice && (
            <pre className="detail-code" style={{ maxWidth: '100%', overflowX: 'auto', boxSizing: 'border-box' }}>
              <code>{codeSlice}</code>
            </pre>
          )}
          {codeError && !codeSlice && (
            <p role="alert" className="muted small">{codeError}</p>
          )}
          {codeTruncated && <p role="status" className="muted small">{vi.code.truncated}</p>}
          <div className="detail-actions">
            <button
              type="button"
              className="btn-action"
              onClick={handleOpenCallLine}
              disabled={!callerFile || callLine == null}
            >
              {tr('Mở dòng gọi')}
            </button>
            <button
              type="button"
              className="btn-action"
              onClick={handleOpenDefinition}
              disabled={!node.file}
            >
              {tr('Mở định nghĩa')}
            </button>
            <button
              type="button"
              className="btn-action"
              onClick={handleOpenNode}
            >
              {vi.flows.showInGraph}
            </button>
            {currentEdgeForDrawer && (
              <button
                type="button"
                className={`btn-action${edgeEvidenceOpen ? ' current' : ''}`}
                aria-pressed={edgeEvidenceOpen}
                onClick={() => setEdgeEvidenceOpen((v) => !v)}
              >
                {tr('Bằng chứng cạnh')}
              </button>
            )}
            <button
              type="button"
              className="btn-action"
              onClick={() => { void handleViewTests() }}
              disabled={!canQueryTests}
            >
              {tr('Xem test liên quan')}
            </button>
          </div>

          {edgeEvidenceOpen && currentEdgeForDrawer && (
            <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--color-border)' }}>
              <EdgeEvidenceDrawer
                projectId={projectId}
                edge={currentEdgeForDrawer}
                sourceNode={callerStep?.node ?? null}
                targetNode={node}
                onOpenCode={onOpenCode}
                onClose={() => setEdgeEvidenceOpen(false)}
              />
            </div>
          )}

          {testsOpen && (
            <div className="flow-tests-panel" aria-label={tr('Test liên quan')}>
              {testsLoading && <p className="muted small">{tr('Đang tìm test liên quan…')}</p>}
              {!testsLoading && testsError && (
                <p role="alert" className="muted small">{msgText(testsError)}</p>
              )}
              {!testsLoading && !testsError && testsResult && (
                <>
                  <div className="flow-tests-header small">
                    <span>{tr('Nguồn tra cứu')}: </span>
                    <strong>{testsSourceLabel(testsResult.source)}</strong>
                    <span className="muted">{` · ${tr('Chưa chạy test')}`}</span>
                  </div>
                  {testsResult.tests.length === 0 ? (
                    <p className="muted small">{tr('Chưa tìm thấy test liên quan cho nút này.')}</p>
                  ) : (
                    <ul className="flow-tests-list">
                      {testsResult.tests.map((testNode) => {
                        const testLine = testNode.match_line ?? testNode.line_start ?? 1
                        return (
                          <li key={testNode.id}>
                            {testNode.file ? (
                              <button
                                type="button"
                                className="btn-action"
                                onClick={() => onOpenCode(testNode.file as string, testLine, testNode.line_end ?? undefined)}
                              >
                                {`${testNode.label} · ${testNode.file}:${testLine}`}
                              </button>
                            ) : (
                              <span className="small">{testNode.label}</span>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {allBoundaries.length > 0 && (
        <section className="flow-boundaries" aria-label={tr('Điểm dừng của luồng')} style={{ padding: '8px 12px', borderTop: '1px solid var(--color-border)', display: 'grid', gap: 8, minWidth: 0 }}>
          <div className="small"><strong>{tr('Điểm dừng của luồng ({count})', { count: allBoundaries.length })}</strong></div>
          {allBoundaries.map((b, idx) => {
            const boundaryKey = `${b.reason}:${b.node_id ?? ''}:${b.file ?? ''}:${b.line ?? ''}:${idx}`
            const matchedStep = b.step_order != null
              ? (steps.find((s) => s.order === b.step_order) as OrderedFlowStep | undefined)
              : (b.node_id ? (steps.find((s) => s.node.id === b.node_id) as OrderedFlowStep | undefined) : undefined)
            const openFile = b.file ?? matchedStep?.caller_file ?? matchedStep?.node.file ?? null
            const openLine = b.line ?? matchedStep?.line ?? matchedStep?.node.line_start ?? 1
            const openCol = b.col ?? undefined
            const canOpenCode = Boolean(openFile && !isVirtualSource(openFile))
            const lookup = implLookup[boundaryKey]
            const canFindImpl = Boolean(onFindImplementations || b.node_id || (projectId && boundarySymbolQuery(b)))
            return (
              <div
                key={boundaryKey}
                className="flow-boundary-card"
                data-boundary-reason={b.reason}
                style={{ padding: 8, border: '1px solid var(--color-border)', borderRadius: 8, display: 'grid', gap: 6, minWidth: 0, overflowWrap: 'anywhere' }}
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <span className="flow-control-badge">{boundaryReasonTitle(b.reason)}</span>
                  <code className="small muted" style={{ overflowWrap: 'anywhere' }}>{b.reason}</code>
                  {(b.label ?? b.node_label ?? b.target_label) && (
                    <strong className="small" style={{ overflowWrap: 'anywhere' }}>{b.label ?? b.node_label ?? b.target_label}</strong>
                  )}
                </div>
                <p className="muted small" style={{ margin: 0, overflowWrap: 'anywhere' }}>
                  {b.message ?? b.detail ?? boundaryDefaultMessage(b.reason)}
                </p>
                {openFile && (
                  <div className="mono muted small" style={{ overflowWrap: 'anywhere', wordBreak: 'normal' }}>
                    {`${openFile}:${openLine}${openCol != null ? `:${openCol}` : ''}`}
                  </div>
                )}
                {Array.isArray(b.candidates) && b.candidates.length > 0 && (
                  <div className="flow-boundary-candidates-box" aria-label={tr('Ứng viên đích')}>
                    <div className="muted small">{tr('Ứng viên có thể ({count}) — chọn thủ công:', { count: b.candidates.length })}</div>
                    <ul className="flow-boundary-candidates" style={{ margin: '4px 0 0', paddingLeft: 16, display: 'grid', gap: 4 }}>
                      {b.candidates.map((cand, cIdx) => {
                        const candFile = cand.file && !isVirtualSource(cand.file) ? cand.file : null
                        const candLine = cand.line ?? cand.line_start ?? null
                        return (
                          <li key={`${cand.id ?? cand.label}:${cand.file ?? ''}:${candLine ?? cIdx}`}>
                            {candFile ? (
                              <button
                                type="button"
                                className="link small"
                                onClick={() => onOpenCode(candFile, candLine ?? 1, undefined, cand.col ?? undefined)}
                              >
                                {`${cand.label} · ${candFile}${candLine != null ? `:${candLine}` : ''}`}
                              </button>
                            ) : cand.id ? (
                              <button type="button" className="link small" onClick={() => onOpenNode(cand.id as string)}>
                                {cand.label}
                              </button>
                            ) : (
                              <span className="small">{cand.label}</span>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  <button
                    type="button"
                    className="btn-action"
                    disabled={!canOpenCode}
                    onClick={() => openFile && onOpenCode(openFile, openLine, undefined, openCol)}
                  >
                    {tr('Mở mã')}
                  </button>
                  <button
                    type="button"
                    className="btn-action"
                    disabled={!canFindImpl}
                    onClick={() => { void handleFindImplementations(b, boundaryKey) }}
                  >
                    {tr('Tìm triển khai')}
                  </button>
                </div>
                {lookup?.loading && <p className="muted small" style={{ margin: 0 }}>{tr('Đang tìm triển khai…')}</p>}
                {lookup?.error && <p role="alert" className="error small" style={{ margin: 0 }}>{msgText(lookup.error)}</p>}
                {lookup && !lookup.loading && !lookup.error && lookup.items.length > 0 && (
                  <ul className="flow-boundary-impls" style={{ margin: 0, paddingLeft: 16, display: 'grid', gap: 3 }}>
                    {lookup.items.map((impl) => (
                      <li key={impl.id}>
                        <button
                          type="button"
                          className="link small"
                          onClick={() => {
                            if (impl.file && !isVirtualSource(impl.file)) {
                              onOpenCode(impl.file, impl.line_start ?? 1, impl.line_end ?? undefined)
                            } else {
                              onOpenNode(impl.id)
                            }
                          }}
                        >
                          {`${impl.label}${impl.file ? ` · ${impl.file}:${impl.line_start ?? 1}` : ''}`}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )
          })}
        </section>
      )}
    </aside>
  )
}
