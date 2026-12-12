import type { EdgeControlLabel, FlowStep, GraphEdge } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'

type OrderedStep = FlowStep & {
  call_order?: number | null
  control_label?: EdgeControlLabel | null
  repeat_count?: number
  edge_type?: string | null
  confidence?: GraphEdge['confidence'] | null
  confidence_score?: number | null
}

const controlTitle = (label: EdgeControlLabel): string => {
  if (label === 'await') return tr('Lời gọi bất đồng bộ (await)')
  if (label === 'maybe') return tr('Lời gọi có điều kiện (if/try/switch)')
  if (label === 'loop') return tr('Lời gọi lặp trong vòng lặp (for/while)')
  if (label === 'await_loop') return tr('Lời gọi bất đồng bộ trong vòng lặp')
  return tr('Lời gọi có điều kiện trong vòng lặp')
}

interface Props {
  steps: FlowStep[]
  currentIndex: number
  onSelectStep: (index: number) => void
  onOpenCode: (file: string, line: number, lineEnd?: number) => void
  onOpenNode: (nodeId: string) => void
  codeSlice?: string | null
  /** CodeSlice.truncated: engine chỉ trả phần đầu của tệp dài. */
  codeTruncated?: boolean
}

export function FlowStepPanel({
  steps,
  currentIndex,
  onSelectStep,
  onOpenCode,
  onOpenNode,
  codeSlice,
  codeTruncated
}: Props) {
  const currentStep = steps[currentIndex] as OrderedStep | undefined
  const node = currentStep?.node
  const stepLabel = (s: FlowStep): string => s.display_label ?? s.node.label
  const callerText = (s: FlowStep): string => {
    if (s.caller_label) return s.caller_label
    if (!s.caller) return ''
    const matched = steps.find((item) => item.node.id === s.caller)
    if (matched) return stepLabel(matched)
    return s.caller.split('::').pop()?.split('#')[0] ?? s.caller
  }

  const handleOpenCode = () => {
    if (node?.file && node.line_start != null) {
      onOpenCode(node.file, node.line_start, node.line_end ?? undefined)
    }
  }

  const handleOpenNode = () => {
    if (node) {
      onOpenNode(node.id)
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
          const callerStep = s.caller ? steps.find((item) => item.node.id === s.caller) : null
          const isHttp = s.edge_type === 'HTTP_CALLS' || s.edge_type === 'HANDLES' || s.node.kind === 'route' || callerStep?.node.kind === 'route'
          const seqNum = s.call_order != null ? s.call_order + 1 : idx + 1
          return (
            <div
              key={`${s.order}-${s.node.id}`}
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
            {(currentStep.edge_type === 'HTTP_CALLS' || currentStep.edge_type === 'HANDLES' || node.kind === 'route' || (currentStep.caller && steps.find((item) => item.node.id === currentStep.caller)?.node.kind === 'route')) && (
              <span className="flow-http-badge">HTTP</span>
            )}
          </div>
          {node.file && (
            <div className="detail-location" title={`${node.file}:${node.line_start ?? 1}`}>
              {node.file}:{node.line_start ?? 1}
              {node.line_end && node.line_end !== node.line_start ? `–${node.line_end}` : ''}
            </div>
          )}
          {currentStep.caller && currentStep.line != null && (
            <div className="muted small">
              {vi.flows.calledFrom(callerText(currentStep), currentStep.line)}
              {currentStep.confidence && (
                <span className={`confidence-badge is-${currentStep.confidence.toLowerCase()}`}>
                  {currentStep.confidence}
                </span>
              )}
            </div>
          )}
          {codeSlice && (
            <pre className="detail-code">
              <code>{codeSlice}</code>
            </pre>
          )}
          {codeTruncated && <p role="status" className="muted small">{vi.code.truncated}</p>}
          <div className="detail-actions">
            <button
              type="button"
              className="btn-action"
              onClick={handleOpenCode}
              disabled={!node.file}
            >
              {vi.flows.openFile}
            </button>
            <button
              type="button"
              className="btn-action"
              onClick={handleOpenNode}
            >
              {vi.flows.showInGraph}
            </button>
          </div>
        </div>
      )}
    </aside>
  )
}
