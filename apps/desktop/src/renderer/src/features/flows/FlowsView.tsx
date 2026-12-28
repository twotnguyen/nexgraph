import type { FlowBoundary, FlowDetail, FlowKind, FlowList as FlowListType, GraphEdge } from '@nexgraph/contracts/graph-types'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { isMacPlatform } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { type Message, msgText } from '../../shared/lib/messages'
import { useDebounced } from '../../shared/lib/useDebounced'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import { CanvasState } from '../../shared/ui/CanvasState'
import { GraphCanvas, type GraphViewportHandle } from '../graph/GraphCanvas'
import type { HighlightKind } from '../graph/kindStyle'
import type { GraphEdgeWithEvidence } from '../graph/NodeInspector'
import { FlowList } from './FlowList'
import { FlowMotifsPanel } from './FlowMotifsPanel'
import { type FlowEffectLine, type FlowGuardLine, type FlowParallelGroupBadge, FlowPlayer, type FlowPlayerHandle } from './FlowPlayer'
import {
  type FlowReturnAnchor,
  FlowStepPanel,
  type OrderedFlowStep
} from './FlowStepPanel'

interface Props {
  projectId: string
  revision?: number
  onOpenCode: (file: string, line: number, lineEnd?: number, column?: number) => void
  onOpenNode: (nodeId: string) => void
  initialFlowId?: number
  /** Đổi mỗi lần nơi khác yêu cầu mở luồng, để mở lại cùng `initialFlowId` vẫn chọn lại nó. */
  openRequest?: number
  onSelectedFlowChange?: (id?: number) => void
  onSelectedFlowIdChange?: (id: number | null) => void
  selectedStepIndex?: number
  onSelectedStepChange?: (index: number) => void
  selectedSiteByStep?: Record<number, number>
  onSelectedSiteByStepChange?: (next: Record<number, number>) => void
  returnAnchor?: FlowReturnAnchor | null
  onReturnAnchorChange?: (anchor: FlowReturnAnchor | null) => void
}

const formatFlowEdgeLabel = (step: OrderedFlowStep, baseType: string): string => {
  const parts: string[] = []
  if (step.call_order != null) parts.push(`#${step.call_order + 1}`)
  parts.push(baseType)
  if (step.control_label) parts.push(step.control_label)
  if (step.repeat_count && step.repeat_count > 1) parts.push(`×${step.repeat_count}`)
  return parts.join(' · ')
}

export function FlowsView({
  projectId,
  revision = 0,
  onOpenCode,
  onOpenNode,
  initialFlowId,
  openRequest,
  onSelectedFlowChange,
  onSelectedFlowIdChange,
  selectedStepIndex,
  onSelectedStepChange,
  selectedSiteByStep,
  onSelectedSiteByStepChange,
  returnAnchor,
  onReturnAnchorChange
}: Props) {
  const [list, setList] = useState<FlowListType>({ flows: [], total: 0, truncated: false })
  const [page, setPage] = useState<{ key: string; offset: number } | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(initialFlowId ?? null)
  const [detail, setDetail] = useState<FlowDetail | null>(null)
  const [internalStepIndex, setInternalStepIndex] = useState(selectedStepIndex ?? 0)
  const [viewMode, setViewMode] = useState<'bfs' | 'code_order'>('bfs')
  const [compareMode, setCompareMode] = useState(false)
  const [codeSlice, setCodeSlice] = useState<string | null>(null)
  const [codeError, setCodeError] = useState<Message | null>(null)
  const [codeTruncated, setCodeTruncated] = useState(false)
  const stepIndex = selectedStepIndex !== undefined ? selectedStepIndex : internalStepIndex
  const updateStepIndex = useCallback((next: number) => {
    if (selectedStepIndex === undefined) setInternalStepIndex(next)
    onSelectedStepChange?.(next)
  }, [selectedStepIndex, onSelectedStepChange])
  const lastLoadedFlowRef = useRef<{ projectId: string; flowId: number } | null>(null)
  const selectedStepRef = useRef(selectedStepIndex)
  selectedStepRef.current = selectedStepIndex
  const updateStepRef = useRef(updateStepIndex)
  updateStepRef.current = updateStepIndex
  const [query, setQuery] = useState('')
  const filter = useDebounced(query.trim(), 180)
  const [kind, setKind] = useState<FlowKind | undefined>(undefined)
  const [listError, setListError] = useState<Message | null>(null)
  const [detailError, setDetailError] = useState<Message | null>(null)
  const [listLoading, setListLoading] = useState(true)
  const [detailLoading, setDetailLoading] = useState(false)
  const [listRetry, setListRetry] = useState(0)
  const [detailRetry, setDetailRetry] = useState(0)
  const listRequest = useRef(0)
  const detailRequest = useRef(0)
  const codeRequest = useRef(0)
  const loadingMore = useRef(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const playerApiRef = useRef<FlowPlayerHandle | null>(null)
  const canvasViewportRef = useRef<GraphViewportHandle | null>(null)
  const handlePlayerControlsReady = useCallback((api: FlowPlayerHandle | null) => {
    playerApiRef.current = api
  }, [])
  const handleCanvasViewportReady = useCallback((api: GraphViewportHandle | null) => {
    canvasViewportRef.current = api
  }, [])
  const listKey = JSON.stringify([projectId, revision, filter, kind])
  const offset = page?.key === listKey ? page.offset : 0

  useEffect(() => {
    onSelectedFlowChange?.(detail?.flow.id === selectedId ? selectedId ?? undefined : undefined)
  }, [detail, selectedId, onSelectedFlowChange])

  useEffect(() => {
    setPage((current) => current?.key === listKey ? current : null)
  }, [listKey])

  const prevProjectRef = useRef(projectId)
  useEffect(() => {
    if (prevProjectRef.current === projectId) return
    prevProjectRef.current = projectId
    setSelectedId(initialFlowId ?? null)
  }, [projectId, initialFlowId])

  useEffect(() => {
    void openRequest
    setSelectedId(initialFlowId ?? null)
  }, [initialFlowId, openRequest])

  // Tự chọn luồng đầu tiên khi danh sách đã nạp xong và chưa có luồng nào được chọn để tránh khoảng trống bên phải.
  useEffect(() => {
    if (selectedId == null && list.flows.length > 0) {
      const firstId = list.flows[0].id
      setSelectedId(firstId)
      onSelectedFlowIdChange?.(firstId)
    }
  }, [selectedId, list.flows, onSelectedFlowIdChange])

  // Tải danh sách luồng
  useEffect(() => {
    void revision
    void listRetry
    let alive = true
    const request = ++listRequest.current
    const opts = { q: filter || undefined, kind, limit: 50, ...(offset > 0 ? { offset } : {}) }
    setListLoading(true)
    setListError(null)
    if (offset === 0) {
      loadingMore.current = false
      setList({ flows: [], total: 0, truncated: false })
    }
    ;(async () => {
      try {
        const res = await window.nexgraph.graph.flows(projectId, opts)
        if (!alive || request !== listRequest.current) return
        setList((current) => offset === 0
          ? res
          : { ...res, flows: [...current.flows, ...res.flows] })
      } catch (err) {
        if (alive && request === listRequest.current) setListError(errorMsg(err))
      } finally {
        if (alive && request === listRequest.current) {
          loadingMore.current = false
          setListLoading(false)
        }
      }
    })()
    return () => {
      alive = false
    }
  }, [projectId, filter, kind, offset, revision, listRetry])

  // Tải chi tiết luồng khi chọn
  useEffect(() => {
    void revision
    void detailRetry
    const req = ++detailRequest.current
    setDetail(null)
    setCodeSlice(null)
    setDetailError(null)
    setDetailLoading(selectedId != null)
    if (selectedId == null) {
      return
    }
    let alive = true
    ;(async () => {
      try {
        const d = await window.nexgraph.graph.flow(projectId, selectedId, {
          view: viewMode,
          include_boundaries: true,
          include_guards: true,
          include_effects: true
        })
        if (!alive || req !== detailRequest.current) return
        setDetail(d)
        const prev = lastLoadedFlowRef.current
        const isSameFlow = prev?.projectId === projectId && prev?.flowId === d.flow.id
        lastLoadedFlowRef.current = { projectId, flowId: d.flow.id }
        if (selectedStepRef.current !== undefined) {
          if (selectedStepRef.current < 0 || selectedStepRef.current >= d.steps.length) {
            updateStepRef.current(0)
          }
        } else if (!isSameFlow) {
          updateStepRef.current(0)
        }
      } catch (err) {
        if (alive && req === detailRequest.current) setDetailError(errorMsg(err))
      } finally {
        if (alive && req === detailRequest.current) setDetailLoading(false)
      }
    })()
    return () => {
      alive = false
      detailRequest.current += 1
    }
  }, [projectId, selectedId, viewMode, revision, detailRetry])

  // Tải đoạn mã khi chuyển bước (chặn phản hồi cũ khi bấm bước nhanh)
  useEffect(() => {
    const req = ++codeRequest.current
    const step = detail?.steps[stepIndex]
    const node = step?.node
    setCodeSlice(null)
    setCodeError(null)
    setCodeTruncated(false)
    if (!node?.file || node.line_start == null) {
      return
    }
    let alive = true
    const start = Math.max(1, node.line_start - 2)
    const end = Math.min(start + 40, node.line_end ?? start + 20)
    const leadLines = node.line_start - start
    const file = node.file
    if (!file) return
    ;(async () => {
      try {
        const slice = await window.nexgraph.graph.code(projectId, file, start, end)
        if (!alive || req !== codeRequest.current) return
        // Loại các dòng trống / dấu ngoặc đóng thừa (`}`, `);`) từ hàm liền trước ở vùng đệm trên `line_start`.
        const lines = slice.text.split('\n')
        let trim = 0
        while (trim < leadLines && trim < lines.length - 1 && /^\s*(?:[}\])]+;?\s*)?$/.test(lines[trim])) {
          trim++
        }
        setCodeSlice(lines.slice(trim).join('\n'))
        setCodeTruncated(slice.truncated === true)
      } catch (err) {
        if (alive && req === codeRequest.current) {
          setCodeSlice(null)
          setCodeError(errorMsg(err))
        }
      }
    })()
    return () => {
      alive = false
      codeRequest.current += 1
    }
  }, [projectId, detail, stepIndex])

  // Tạo overlay và highlights cho GraphCanvas (kèm nhãn thứ tự thực thi & bằng chứng cạnh C12).
  const overlay = useMemo(() => {
    if (!detail || detail.steps.length === 0) return null
    const nodesById = new Map(detail.steps.map((s) => [
      s.node.id,
      s.display_label ? { ...s.node, label: s.display_label } : s.node
    ]))
    const edges: GraphEdgeWithEvidence[] = []
    detail.steps.forEach((rawStep, idx) => {
      const s = rawStep as OrderedFlowStep
      const caller = s.caller && nodesById.get(s.caller)
      if (caller && (s.line != null || s.node.kind === 'route' || caller.kind === 'route')) {
        const baseType = s.edge_type ?? (s.node.kind === 'route' ? 'HTTP_CALLS' : caller.kind === 'route' ? 'HANDLES' : 'CALLS')
        const sourceFile = s.caller_file ?? s.source_file ?? caller.file ?? null
        const validLine = typeof s.line === 'number' && Number.isFinite(s.line) && s.line > 0 ? s.line : null
        const firstSite = !s.revision_mismatch && s.call_sites?.[0] ? s.call_sites[0] : null
        const col = firstSite?.col ?? s.col ?? null
        edges.push({
          id: idx,
          source: caller.id,
          target: s.node.id,
          type: formatFlowEdgeLabel(s, baseType),
          subtype: null,
          confidence: s.confidence ?? null,
          confidence_score: s.confidence_score ?? null,
          origin: s.resolution_method ?? null,
          call_order: s.call_order ?? null,
          control_label: s.control_label ?? null,
          rationale: s.rationale ?? null,
          source_file: sourceFile,
          resolution_method: s.resolution_method ?? null,
          missing_reason: s.missing_reason ?? null,
          source_label: s.caller_label ?? caller.label,
          target_label: s.display_label ?? s.node.label,
          evidence: validLine != null && sourceFile
            ? {
                file: sourceFile,
                source_file: sourceFile,
                line: validLine,
                col: col && col > 0 ? col : 0,
                resolution_method: s.resolution_method ?? null,
                rationale: s.rationale ?? null,
                missing_reason: s.missing_reason ?? null
              }
            : (s.missing_reason || sourceFile)
              ? {
                  file: sourceFile,
                  source_file: sourceFile,
                  line: null,
                  col: null,
                  resolution_method: s.resolution_method ?? null,
                  rationale: s.rationale ?? null,
                  missing_reason: s.missing_reason ?? null
                }
              : null
        })
      }
    })
    return { nodes: [...nodesById.values()], edges: edges as GraphEdge[] }
  }, [detail])

  const highlights = useMemo<Record<string, HighlightKind>>(() => {
    if (!detail) return {}
    const h: Record<string, HighlightKind> = {}
    detail.steps.forEach((s, idx) => {
      if (idx === stepIndex) {
        h[s.node.id] = 'current'
      } else if (idx < stepIndex) {
        h[s.node.id] = 'visited'
      }
    })
    return h
  }, [detail, stepIndex])

  const stepRationale = useMemo(() => {
    if (!detail) return null
    const step = detail.steps[stepIndex] as OrderedFlowStep | undefined
    if (!step) return null
    const targetName = step.display_label ?? step.node.label
    const extras: string[] = []
    if (step.control_label) extras.push(step.control_label)
    if (step.repeat_count && step.repeat_count > 1) extras.push(`×${step.repeat_count}`)
    const suffix = extras.length > 0 ? ` · ${extras.join(' · ')}` : ''
    if (!step.caller) {
      return `${tr('Điểm vào luồng: {name}', { name: targetName })}${suffix}`
    }
    const callerStep = detail.steps.find((item) => item.node.id === step.caller)
    const callerName = step.caller_label ?? callerStep?.display_label ?? callerStep?.node.label ?? step.caller.split('::').pop()?.split('#')[0] ?? step.caller
    const loc = step.line != null ? ` (L${step.line})` : ''
    return `${callerName} → ${targetName}${loc}${suffix}`
  }, [detail, stepIndex])

  const activePlayerMeta = useMemo(() => {
    if (!detail) return null
    const step = detail.steps[stepIndex] as OrderedFlowStep | undefined
    if (!step) return null
    const sites = !step.revision_mismatch && Array.isArray(step.call_sites) && step.call_sites.length > 0
      ? step.call_sites
      : []
    const activeSite = sites.length > 0
      ? sites[Math.min(selectedSiteByStep?.[stepIndex] ?? 0, sites.length - 1)]
      : undefined
    const callerStep = step.caller ? detail.steps.find((item) => item.node.id === step.caller) : undefined
    const targetFile = step.caller_file ?? step.source_file ?? callerStep?.node.file ?? step.node.file ?? null
    const guards = (activeSite?.guards?.length ? activeSite.guards : step.guards) as FlowGuardLine[] | undefined
    const guardExpression = activeSite?.guard_expression ?? step.guard_expression ?? null
    const effects = (activeSite?.effects?.length ? activeSite.effects : step.effects) as FlowEffectLine[] | undefined
    const parallelGroup = (activeSite?.parallel_group ?? step.parallel_group ?? null) as FlowParallelGroupBadge | null
    const missingReason = activeSite?.missing_reason ?? step.missing_reason ?? null
    return { guards, guardExpression, effects, parallelGroup, missingReason, targetFile }
  }, [detail, stepIndex, selectedSiteByStep])

  const handleSelectFlow = useCallback((id: number) => {
    if (id !== selectedId) {
      setSelectedId(id)
      updateStepIndex(0)
      onSelectedFlowIdChange?.(id)
    }
  }, [selectedId, updateStepIndex, onSelectedFlowIdChange])

  const loadMore = useCallback(() => {
    if (!list.truncated || loadingMore.current || listLoading) return
    loadingMore.current = true
    setPage({ key: listKey, offset: list.flows.length })
  }, [list, listKey, listLoading])

  useViewShortcuts(rootRef, {
    scopeLabel: 'FlowsView',
    onZoomIn: () => canvasViewportRef.current?.zoomIn?.(),
    onZoomOut: () => canvasViewportRef.current?.zoomOut?.(),
    onZoomReset: () => canvasViewportRef.current?.zoomReset?.(),
    onFit: () => canvasViewportRef.current?.fitView?.(),
    onLocalSearch: () => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    },
    onOpenCode: () => {
      if (compareMode || !detail) return
      const step = detail.steps[stepIndex]
      const file = step?.node.file ?? activePlayerMeta?.targetFile ?? null
      const line = step?.line ?? step?.node.line_start ?? 1
      if (file) onOpenCode(file, line, step?.node.line_end ?? undefined)
    },
    onCustomKey: (stroke, event) => {
      if (stroke === 'c') {
        setCompareMode((cur) => !cur)
        return true
      }
      if (compareMode) return false
      if (stroke === 'm') {
        setViewMode((cur) => (cur === 'bfs' ? 'code_order' : 'bfs'))
        return true
      }
      if (!detail || detail.steps.length === 0) return false
      if (stroke === 'arrowleft') {
        if (stepIndex > 0) updateStepIndex(stepIndex - 1)
        return true
      }
      if (stroke === 'arrowright') {
        if (stepIndex < detail.steps.length - 1) updateStepIndex(stepIndex + 1)
        return true
      }
      if (stroke === 'space') {
        const targetEl = event.target instanceof Element ? event.target : null
        if (targetEl?.closest('button, a[href], summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="switch"], [role="checkbox"]')) {
          return false
        }
        playerApiRef.current?.togglePlay()
        return true
      }
      if (stroke === 'home' || (isMacPlatform() && stroke === 'mod+arrowleft')) {
        updateStepIndex(0)
        return true
      }
      if (stroke === 'end' || (isMacPlatform() && stroke === 'mod+arrowright')) {
        updateStepIndex(detail.steps.length - 1)
        return true
      }
      if (stroke === ',') {
        playerApiRef.current?.speedDown()
        return true
      }
      if (stroke === '.') {
        playerApiRef.current?.speedUp()
        return true
      }
      if (stroke === 't') {
        playerApiRef.current?.toggleDrawer('taint')
        return true
      }
      if (stroke === 'u') {
        playerApiRef.current?.toggleDrawer('runtime')
        return true
      }
      return false
    },
    localShortcuts: [
      { key: 'arrowleft', title: tr('Bước trước'), scope: 'FlowsView' },
      { key: 'arrowright', title: tr('Bước sau'), scope: 'FlowsView' },
      { key: 'space', title: tr('Phát / Tạm dừng luồng'), scope: 'FlowsView' },
      { key: { win: 'home', mac: 'mod+arrowleft' }, title: tr('Về bước đầu tiên'), scope: 'FlowsView' },
      { key: { win: 'end', mac: 'mod+arrowright' }, title: tr('Tới bước cuối cùng'), scope: 'FlowsView' },
      { key: ',', title: tr('Giảm tốc độ phát'), scope: 'FlowsView' },
      { key: '.', title: tr('Tăng tốc độ phát'), scope: 'FlowsView' },
      { key: 'm', title: tr('Đổi chế độ BFS ↔ Thứ tự mã'), scope: 'FlowsView' },
      { key: 'c', title: tr('So sánh 2 luồng'), scope: 'FlowsView' },
      { key: 't', title: tr('Mở ngăn lần dữ liệu (Taint)'), scope: 'FlowsView' },
      { key: 'u', title: tr('Mở ngăn vết chạy runtime'), scope: 'FlowsView' }
    ]
  })

  return (
    <div ref={rootRef} tabIndex={-1} data-shortcut-scope="canvas" className="flows-view">
      <FlowList
        flows={list.flows}
        total={list.total}
        selectedId={selectedId}
        onSelect={handleSelectFlow}
        query={query}
        onQueryChange={setQuery}
        searchInputRef={searchInputRef}
        currentKind={kind}
        onKindChange={setKind}
        truncated={list.truncated}
        loading={listLoading || query.trim() !== filter}
        error={msgText(listError)}
        onRetry={() => setListRetry((n) => n + 1)}
        onLoadMore={loadMore}
      />

      <section className={`canvas-col${compareMode ? ' is-compare' : ''}`}>
        <div
          role="tablist"
          aria-label={tr('Chế độ làm việc với luồng')}
          style={{
            display: 'flex',
            flex: '0 0 auto',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 6,
            minWidth: 0,
            maxWidth: '100%',
            padding: '6px 10px',
            borderBottom: '1px solid var(--color-border)',
            background: 'var(--color-surface)'
          }}
        >
          <button
            type="button"
            role="tab"
            className={`btn-action${!compareMode ? ' current' : ''}`}
            aria-selected={!compareMode}
            style={{ flex: '0 0 auto', whiteSpace: 'nowrap' }}
            onClick={() => setCompareMode(false)}
          >
            {tr('Khám phá luồng')}
          </button>
          <button
            type="button"
            role="tab"
            className={`btn-action${compareMode ? ' current' : ''}`}
            aria-selected={compareMode}
            style={{ flex: '0 0 auto', whiteSpace: 'nowrap' }}
            onClick={() => setCompareMode(true)}
          >
            {tr('So sánh 2 luồng')}
          </button>
        </div>

        {compareMode ? (
          <FlowMotifsPanel
            projectId={projectId}
            revision={revision}
            flows={list.flows}
            initialFlowAId={selectedId}
            onOpenCode={onOpenCode}
            onOpenNode={onOpenNode}
          />
        ) : !detail ? (
          <div className="canvas-area">
            {detailLoading ? <CanvasState kind="loading" message={tr('Đang tải các bước…')} />
              : detailError ? <CanvasState kind="error" message={msgText(detailError)} onRetry={() => setDetailRetry((n) => n + 1)} />
                : <CanvasState kind="empty" message={vi.flows.pick} />}
          </div>
        ) : (
          <>
            <div className="canvas-area" style={{ flex: 1, minHeight: 0 }}>
              <GraphCanvas
                projectId={projectId}
                revision={revision}
                startNodeId={detail.flow.entry.id}
                focusNodeId={detail.steps[stepIndex]?.node.id}
                onSelect={(n) => {
                  const idx = detail.steps.findIndex((s) => s.node.id === n.id)
                  if (idx >= 0) updateStepIndex(idx)
                }}
                onOpenCode={onOpenCode}
                onViewportReady={handleCanvasViewportReady}
                overlay={overlay}
                highlights={highlights}
                hideBackToRoot
              />
            </div>
            <FlowPlayer
              projectId={projectId}
              activeFile={activePlayerMeta?.targetFile ?? null}
              activeLine={detail.steps[stepIndex]?.line ?? detail.steps[stepIndex]?.node.line_start ?? 1}
              onOpenCode={onOpenCode}
              managedShortcuts
              onControlsReady={handlePlayerControlsReady}
              count={detail.steps.length}
              index={stepIndex}
              onChange={updateStepIndex}
              rationale={stepRationale}
              guards={activePlayerMeta?.guards}
              guardExpression={activePlayerMeta?.guardExpression}
              effects={activePlayerMeta?.effects}
              parallelGroup={activePlayerMeta?.parallelGroup}
              missingReason={activePlayerMeta?.missingReason}
              onSelectLine={activePlayerMeta?.targetFile
                ? ((file) => (line: number) => onOpenCode(file, line))(activePlayerMeta.targetFile)
                : undefined}
            />
          </>
        )}
      </section>

      {!compareMode && detail && (
        <FlowStepPanel
          projectId={projectId}
          flowId={detail.flow.id}
          steps={detail.steps}
          currentIndex={stepIndex}
          onSelectStep={updateStepIndex}
          onOpenCode={onOpenCode}
          onOpenNode={onOpenNode}
          codeSlice={codeSlice}
          codeError={codeError ? msgText(codeError) : null}
          codeTruncated={codeTruncated}
          selectedSiteByStep={selectedSiteByStep}
          onSelectedSiteByStepChange={onSelectedSiteByStepChange}
          returnAnchor={returnAnchor}
          onReturnAnchorChange={onReturnAnchorChange}
          boundaries={detail.boundaries as FlowBoundary[] | undefined}
          codeOrderCallSites={detail.call_sites}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
        />
      )}
    </div>
  )
}
