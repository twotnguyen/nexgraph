import { useEffect, useRef, useState } from 'react'
import type {
  EdgeControlLabel,
  FlowCallSite,
  FlowStep,
  GraphEdge,
  TestsForResult
} from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText } from '../../shared/lib/messages'

type OrderedStep = FlowStep & {
  call_order?: number | null
  control_label?: EdgeControlLabel | null
  repeat_count?: number
  edge_type?: string | null
  confidence?: GraphEdge['confidence'] | null
  confidence_score?: number | null
  call_sites?: FlowCallSite[]
  revision_mismatch?: boolean
  caller_file?: string | null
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
  onReturnAnchorChange
}: Props) {
  const currentStep = steps[currentIndex] as OrderedStep | undefined
  const node = currentStep?.node
  const [internalSiteByStep, setInternalSiteByStep] = useState<Record<number, number>>({})
  const [internalReturnAnchor, setInternalReturnAnchor] = useState<FlowReturnAnchor | null>(null)
  const [testsOpen, setTestsOpen] = useState(false)
  const [testsLoading, setTestsLoading] = useState(false)
  const [testsResult, setTestsResult] = useState<TestsForResult | null>(null)
  const [testsError, setTestsError] = useState<string | null>(null)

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
  const prevScopeRef = useRef<{ projectId?: string; flowId?: number }>({ projectId, flowId })
  const activeKey = `${projectId ?? ''}\0${node?.id ?? ''}`
  const activeKeyRef = useRef(activeKey)
  activeKeyRef.current = activeKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      testsReqRef.current += 1
    }
  }, [])

  // Chỉ xoá trạng thái nội bộ khi đổi dự án hoặc đổi sang một luồng khác — không xoá khi remount / nạp lại `steps` của cùng `flowId`.
  useEffect(() => {
    const prev = prevScopeRef.current
    const projectChanged = prev.projectId !== projectId
    const flowChanged = flowId !== undefined && prev.flowId !== undefined && prev.flowId !== flowId
    prevScopeRef.current = { projectId, flowId }
    if (!projectChanged && !flowChanged) return
    if (controlledSiteByStep === undefined) setInternalSiteByStep({})
    if (controlledReturnAnchor === undefined) setInternalReturnAnchor(null)
  }, [projectId, flowId, controlledSiteByStep, controlledReturnAnchor])

  useEffect(() => {
    void activeKey
    testsReqRef.current += 1
    setTestsOpen(false)
    setTestsLoading(false)
    setTestsResult(null)
    setTestsError(null)
  }, [activeKey])

  const stepLabel = (s: FlowStep): string => s.display_label ?? s.node.label
  const callerText = (s: FlowStep): string => {
    if (s.caller_label) return s.caller_label
    if (!s.caller) return ''
    const matched = steps.find((item) => item.node.id === s.caller)
    if (matched) return stepLabel(matched)
    return s.caller.split('::').pop()?.split('#')[0] ?? s.caller
  }

  const callerStep = currentStep?.caller ? steps.find((item) => item.node.id === currentStep.caller) : undefined
  const callerFile = currentStep?.caller_file ?? callerStep?.node.file ?? null
  const callSites = !currentStep?.revision_mismatch && Array.isArray(currentStep?.call_sites) && currentStep.call_sites.length > 0
    ? currentStep.call_sites
    : []
  const activeSiteIdx = callSites.length > 0
    ? Math.min(selectedSiteByStep[currentIndex] ?? 0, callSites.length - 1)
    : -1
  const activeSite = activeSiteIdx >= 0 ? callSites[activeSiteIdx] : undefined
  const callLine = activeSite?.line ?? currentStep?.line ?? null
  const callCol = activeSite?.col ?? 1
  const showMergedNotice = Boolean(
    currentStep && (currentStep.revision_mismatch || (currentStep.caller != null && callSites.length === 0))
  )
  const canQueryTests = Boolean(
    projectId && node && typeof window !== 'undefined' && typeof window.nexgraph?.graph?.testsFor === 'function'
  )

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

  const handleSelectCallSite = (idx: number, site: FlowCallSite) => {
    setSelectedSiteByStep((cur) => ({ ...cur, [currentIndex]: idx }))
    if (callerFile) {
      recordAnchor(site.line, site.col)
      onOpenCode(callerFile, site.line, undefined, site.col)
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

  const handleOpenMergedCode = () => {
    if (callerFile && currentStep?.line != null) {
      onOpenCode(callerFile, currentStep.line, undefined, activeSite?.col)
      return
    }
    if (node?.file) {
      onOpenCode(node.file, node.line_start ?? 1, node.line_end ?? undefined)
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
        setTestsError(tr('Phản hồi test liên quan không khớp nút đang chọn.'))
        setTestsResult(null)
        return
      }
      setTestsResult(result)
    } catch (err) {
      if (!mountedRef.current || reqId !== testsReqRef.current || activeKeyRef.current !== expectedKey) {
        return
      }
      setTestsError(msgText(errorMsg(err)))
      setTestsResult(null)
    } finally {
      if (mountedRef.current && reqId === testsReqRef.current && activeKeyRef.current === expectedKey) {
        setTestsLoading(false)
      }
    }
  }

  return (
    <aside className="step-panel-col">
      <div className="step-list-header">
        {tr('Các bước trong luồng ({count})', { count: steps.length })}
      </div>

      <div className="step-list">
        {steps.map((raw, idx) => {
          const s = raw as OrderedStep
          const isCurrent = idx === currentIndex
          const indent = Math.min(s.depth * 12, 60)
          const rowCallerStep = s.caller ? steps.find((item) => item.node.id === s.caller) : null
          const isHttp = s.edge_type === 'HTTP_CALLS' || s.edge_type === 'HANDLES' || s.node.kind === 'route' || rowCallerStep?.node.kind === 'route'
          const seqNum = s.call_order != null ? s.call_order + 1 : idx + 1
          return (
            <div
              key={`${s.order}-${s.node.id}-${s.line ?? 'x'}`}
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
            <div className="muted small">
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
                onClick={handleOpenMergedCode}
                disabled={!((callerFile && currentStep?.line != null) || node.file)}
              >
                {tr('Mở mã')}
              </button>
            </div>
          )}

          {returnAnchor && (
            <div className="flow-return-anchor muted small">
              <span>
                {`${returnAnchor.callerLabel} (${returnAnchor.callerFile}:${returnAnchor.line}:${returnAnchor.col}) → ${returnAnchor.calleeLabel}`}
              </span>
              <button type="button" className="btn-action" onClick={handleReturnToAnchor}>
                {tr('Quay lại dòng gọi')}
              </button>
            </div>
          )}

          {codeSlice && (
            <pre className="detail-code">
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
            <button
              type="button"
              className="btn-action"
              onClick={() => { void handleViewTests() }}
              disabled={!canQueryTests}
            >
              {tr('Xem test liên quan')}
            </button>
          </div>

          {testsOpen && (
            <div className="flow-tests-panel" aria-label={tr('Test liên quan')}>
              {testsLoading && <p className="muted small">{tr('Đang tìm test liên quan…')}</p>}
              {!testsLoading && testsError && (
                <p role="alert" className="muted small">{testsError}</p>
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
    </aside>
  )
}
