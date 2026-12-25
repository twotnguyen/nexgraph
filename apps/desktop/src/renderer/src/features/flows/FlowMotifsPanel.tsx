import type { NexGraphApi } from '@nexgraph/contracts/api'
import type { FlowDetail, FlowStep, FlowSummary } from '@nexgraph/contracts/graph-types'
import type {
  FlowDivergencePoint,
  FlowMotifStep,
  FlowMotifsComparisonResult,
  FlowSharedSubsequence
} from '@nexgraph/contracts/m3-analysis'
import { useEffect, useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { type Message, msgText } from '../../shared/lib/messages'
import { CanvasState } from '../../shared/ui/CanvasState'

const MAX_COMPARE_STEPS = 200
const MAX_COMPARE_PAIRS = 50

type GraphApiWithMotifs = NexGraphApi['graph'] & {
  flowMotifs?: (
    projectId: string,
    opts: { flowAId: number; flowBId: number; hideUtility?: boolean; hideTest?: boolean }
  ) => Promise<FlowMotifsComparisonResult>
}

interface FlowStepWithEffects extends FlowStep {
  caller_file?: string | null
  source_file?: string | null
}

export interface FlowMotifsPanelProps {
  projectId: string
  revision?: number
  flows: FlowSummary[]
  initialFlowAId?: number | null
  onOpenCode: (file: string, line: number, lineEnd?: number, column?: number) => void
  onOpenNode: (nodeId: string) => void
}

function isFlowMotifsResult(value: unknown): value is FlowMotifsComparisonResult {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.flow_a_id === 'number' &&
    typeof rec.flow_b_id === 'number' &&
    Array.isArray(rec.steps_a) &&
    Array.isArray(rec.steps_b) &&
    Array.isArray(rec.shared_subsequences)
  )
}

function isUtilityLike(step: FlowStep): boolean {
  const file = (step.node.file ?? '').toLowerCase()
  const label = (step.display_label ?? step.node.label).toLowerCase()
  return (
    /(?:^|[/\\])(utils?|helpers?|common|shared|logger|logging)[/\\.]/i.test(file) ||
    /^(log|format|parse|trim|noop|debug|trace)[A-Z_]/.test(label)
  )
}

function inferStepOp(step: FlowStepWithEffects): FlowMotifStep['op'] {
  const effects = step.effects ?? []
  for (const eff of effects) {
    const cat = (eff.category ?? '').toLowerCase()
    const detail = (eff.detail ?? '').toUpperCase()
    if (cat === 'db') {
      if (detail.includes('INSERT') || detail.includes('CREATE')) return 'create'
      if (detail.includes('UPDATE') || detail.includes('PATCH')) return 'update'
      if (detail.includes('DELETE') || detail.includes('REMOVE')) return 'delete'
      if (detail.includes('SELECT') || detail.includes('FIND') || detail.includes('GET')) return 'read'
      return 'write'
    }
    if (cat === 'http' || cat === 'event' || cat === 'io') return 'state_change'
  }
  return 'call'
}

function toMotifStep(step: FlowStepWithEffects, index: number): FlowMotifStep {
  return {
    order: index,
    node_id: step.node.id,
    label: step.display_label ?? step.node.label,
    object_id: step.node.id,
    object_label: step.display_label ?? step.node.label,
    op: inferStepOp(step),
    file: step.node.file ?? step.caller_file ?? step.source_file ?? null,
    line: step.line ?? step.node.line_start ?? null,
    is_utility: isUtilityLike(step),
    is_test: Boolean(step.node.is_test),
    inferred: true
  }
}

/** Khớp bước bằng định danh chuẩn `node_id` (hoặc `object_id` khác rỗng) + `op`; tuyệt đối không khớp theo nhãn hiển thị. */
function canonicalStepKey(step: FlowMotifStep): string {
  const targetId = step.object_id || step.node_id
  return `${step.node_id}::${targetId}::${step.op}`
}

function stepsMatch(a: FlowMotifStep, b: FlowMotifStep): boolean {
  if (a.op !== b.op) return false
  if (a.node_id === b.node_id) return true
  return Boolean(a.object_id && b.object_id && a.object_id === b.object_id && a.node_id === b.node_id)
}

function describeDivergence(a: FlowMotifStep | null, b: FlowMotifStep | null): string {
  if (a && !b) {
    return tr('Luồng A tiếp tục bước {name} ({op}) trong khi luồng B đã dừng.', { name: a.label, op: a.op })
  }
  if (!a && b) {
    return tr('Luồng B tiếp tục bước {name} ({op}) trong khi luồng A đã dừng.', { name: b.label, op: b.op })
  }
  if (!a || !b) return tr('Hai luồng khác nhau tại vị trí này.')
  if (a.node_id === b.node_id && a.op !== b.op) {
    return tr('Cùng đối tượng nhưng thao tác khác nhau: A là {opA}, B là {opB}.', { opA: a.op, opB: b.op })
  }
  return tr('Phân nhánh từ {labelA} ({opA}) sang {labelB} ({opB}).', {
    labelA: a.label,
    opA: a.op,
    labelB: b.label,
    opB: b.op
  })
}

export function buildMotifsFromFlows(detailA: FlowDetail, detailB: FlowDetail): FlowMotifsComparisonResult {
  const rawA = detailA.steps.slice(0, MAX_COMPARE_STEPS).map((s, i) => toMotifStep(s as FlowStepWithEffects, i))
  const rawB = detailB.steps.slice(0, MAX_COMPARE_STEPS).map((s, i) => toMotifStep(s as FlowStepWithEffects, i))
  const truncated = detailA.steps.length > MAX_COMPARE_STEPS || detailB.steps.length > MAX_COMPARE_STEPS

  const indexB = new Map<string, number[]>()
  rawB.forEach((step, idx) => {
    const k = canonicalStepKey(step)
    const list = indexB.get(k)
    if (list) list.push(idx)
    else indexB.set(k, [idx])
  })

  const sharedSubsequences: FlowSharedSubsequence[] = []
  const usedA = new Set<number>()
  const usedB = new Set<number>()
  let pairsChecked = 0
  let hitLimit = truncated

  for (let i = 0; i < rawA.length; i++) {
    if (usedA.has(i)) continue
    const candidates = indexB.get(canonicalStepKey(rawA[i])) ?? []
    for (const jStart of candidates) {
      if (usedB.has(jStart)) continue
      pairsChecked += 1
      if (pairsChecked > MAX_COMPARE_PAIRS) {
        hitLimit = true
        break
      }
      let len = 0
      while (
        i + len < rawA.length &&
        jStart + len < rawB.length &&
        !usedA.has(i + len) &&
        !usedB.has(jStart + len) &&
        stepsMatch(rawA[i + len], rawB[jStart + len])
      ) {
        len += 1
      }
      if (len > 0) {
        const sharedSteps = rawA.slice(i, i + len)
        for (let k = 0; k < len; k++) {
          usedA.add(i + k)
          usedB.add(jStart + k)
        }
        const sharedObjects = Array.from(
          new Set(sharedSteps.map((s) => s.object_label || s.label).filter(Boolean))
        )
        const stateChanges = Array.from(
          new Set(
            sharedSteps
              .filter((s) => s.op !== 'call' && s.op !== 'read')
              .map((s) => `${s.label}:${s.op}`)
          )
        )
        sharedSubsequences.push({
          id: `motif-${i}-${jStart}-${len}`,
          steps_a_range: [i, i + len - 1],
          steps_b_range: [jStart, jStart + len - 1],
          length: len,
          shared_steps: sharedSteps,
          shared_objects: sharedObjects,
          state_changes: stateChanges,
          inferred_similarity_only: true
        })
        i += len - 1
        break
      }
    }
    if (hitLimit) break
  }

  const divergences: FlowDivergencePoint[] = []
  const maxLen = Math.max(rawA.length, rawB.length)
  for (let idx = 0; idx < maxLen; idx++) {
    const a = idx < rawA.length ? rawA[idx] : null
    const b = idx < rawB.length ? rawB[idx] : null
    if (!a || !b || !stepsMatch(a, b)) {
      const hasSharedNeighbor =
        (a && usedA.has(idx)) || (b && usedB.has(idx))
      if (!hasSharedNeighbor || idx === 0 || !a || !b || !stepsMatch(a, b)) {
        divergences.push({
          step_index_a: a ? idx : Math.max(0, rawA.length - 1),
          step_index_b: b ? idx : Math.max(0, rawB.length - 1),
          reason: describeDivergence(a, b),
          step_a: a,
          step_b: b
        })
        if (divergences.length >= 12) break
      }
    }
  }

  return {
    flow_a_id: detailA.flow.id,
    flow_b_id: detailB.flow.id,
    flow_a_name: detailA.flow.name,
    flow_b_name: detailB.flow.name,
    steps_a: rawA,
    steps_b: rawB,
    shared_subsequences: sharedSubsequences,
    first_divergence: divergences[0] ?? null,
    divergences,
    truncated: hitLimit,
    limits: { max_steps: MAX_COMPARE_STEPS, max_pairs: MAX_COMPARE_PAIRS }
  }
}

function opLabel(op: string): string {
  switch (op) {
    case 'create':
      return 'CREATE'
    case 'read':
      return 'READ'
    case 'update':
      return 'UPDATE'
    case 'delete':
      return 'DELETE'
    case 'write':
      return 'WRITE'
    case 'state_change':
      return 'STATE'
    default:
      return 'CALL'
  }
}

function flowOptionLabel(flow: FlowSummary): string {
  const fileTail = flow.entry.file ? ` · ${flow.entry.file.split(/[/\\]/).pop()}` : ''
  return `${flow.name}${fileTail}`
}

export function FlowMotifsPanel({
  projectId,
  revision = 0,
  flows,
  initialFlowAId,
  onOpenCode,
  onOpenNode
}: FlowMotifsPanelProps) {
  const [flowAId, setFlowAId] = useState<number | null>(() => initialFlowAId ?? flows[0]?.id ?? null)
  const [flowBId, setFlowBId] = useState<number | null>(() => {
    const firstId = initialFlowAId ?? flows[0]?.id ?? null
    return flows.find((f) => f.id !== firstId)?.id ?? flows[1]?.id ?? null
  })
  const [hideUtility, setHideUtility] = useState(false)
  const [hideTest, setHideTest] = useState(false)
  const [onlyHighlights, setOnlyHighlights] = useState(false)
  const [selectedMotifId, setSelectedMotifId] = useState<string | null>(null)
  const [selectedDivergenceIdx, setSelectedDivergenceIdx] = useState<number | null>(null)

  const [comparison, setComparison] = useState<FlowMotifsComparisonResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const [retrySeq, setRetrySeq] = useState(0)

  // Đồng bộ lựa chọn khi danh sách luồng thay đổi hoặc người dùng chọn luồng mới từ danh sách.
  useEffect(() => {
    if (flows.length === 0) {
      setFlowAId(null)
      setFlowBId(null)
      return
    }
    setFlowAId((prev) => (prev !== null && flows.some((f) => f.id === prev) ? prev : (initialFlowAId ?? flows[0].id)))
    setFlowBId((prev) => {
      if (prev !== null && flows.some((f) => f.id === prev)) return prev
      const anchor = initialFlowAId ?? flows[0].id
      return flows.find((f) => f.id !== anchor)?.id ?? null
    })
  }, [flows, initialFlowAId])

  useEffect(() => {
    if (initialFlowAId != null && flows.some((f) => f.id === initialFlowAId)) {
      setFlowAId(initialFlowAId)
      setFlowBId((cur) => (cur === initialFlowAId ? (flows.find((f) => f.id !== initialFlowAId)?.id ?? cur) : cur))
    }
  }, [initialFlowAId, flows])

  useEffect(() => {
    void revision
    void retrySeq
    if (flowAId == null || flowBId == null) {
      setComparison(null)
      setError(null)
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    setSelectedMotifId(null)
    setSelectedDivergenceIdx(null)

    ;(async () => {
      try {
        const graphApi = window.nexgraph?.graph as GraphApiWithMotifs | undefined
        const directMotifs = await graphApi?.flowMotifs?.(projectId, {
          flowAId,
          flowBId
        })
        if (!alive) return
        if (isFlowMotifsResult(directMotifs)) {
          setComparison(directMotifs)
          setLoading(false)
          return
        }

        const traceMotifs = await graphApi?.trace?.(projectId, {
          flowId: flowAId,
          view: 'motifs',
          compare: flowBId
        } as never)
        if (!alive) return
        if (isFlowMotifsResult(traceMotifs)) {
          setComparison(traceMotifs)
          setLoading(false)
          return
        }

        const [detailA, detailB] = await Promise.all([
          window.nexgraph.graph.flow(projectId, flowAId, { include_effects: true, include_guards: true }),
          window.nexgraph.graph.flow(projectId, flowBId, { include_effects: true, include_guards: true })
        ])
        if (!alive) return
        setComparison(buildMotifsFromFlows(detailA, detailB))
        setLoading(false)
      } catch (err: unknown) {
        if (!alive) return
        setError(errorMsg(err))
        setLoading(false)
      }
    })()

    return () => {
      alive = false
    }
  }, [projectId, revision, flowAId, flowBId, retrySeq])

  const sharedIndexSets = useMemo(() => {
    const aSet = new Set<number>()
    const bSet = new Set<number>()
    if (!comparison) return { aSet, bSet }
    for (const seq of comparison.shared_subsequences) {
      for (let i = seq.steps_a_range[0]; i <= seq.steps_a_range[1]; i++) aSet.add(i)
      for (let j = seq.steps_b_range[0]; j <= seq.steps_b_range[1]; j++) bSet.add(j)
    }
    return { aSet, bSet }
  }, [comparison])

  const activeMotif = useMemo(
    () => comparison?.shared_subsequences.find((m) => m.id === selectedMotifId) ?? null,
    [comparison, selectedMotifId]
  )

  const activeDivergence = useMemo(() => {
    if (!comparison) return null
    if (selectedDivergenceIdx != null) return comparison.divergences[selectedDivergenceIdx] ?? null
    return comparison.first_divergence
  }, [comparison, selectedDivergenceIdx])

  const divergentIndexSets = useMemo(() => {
    const aSet = new Set<number>()
    const bSet = new Set<number>()
    if (!comparison) return { aSet, bSet }
    for (const d of comparison.divergences) {
      aSet.add(d.step_index_a)
      bSet.add(d.step_index_b)
    }
    return { aSet, bSet }
  }, [comparison])

  const filterStep = (step: FlowMotifStep, idx: number, side: 'a' | 'b') => {
    if (hideUtility && step.is_utility) return false
    if (hideTest && step.is_test) return false
    if (onlyHighlights) {
      const inShared = side === 'a' ? sharedIndexSets.aSet.has(idx) : sharedIndexSets.bSet.has(idx)
      const inDiv = side === 'a' ? divergentIndexSets.aSet.has(idx) : divergentIndexSets.bSet.has(idx)
      return inShared || inDiv
    }
    return true
  }

  const renderStepColumn = (
    title: string,
    steps: FlowMotifStep[],
    side: 'a' | 'b'
  ) => {
    const visibleSteps = steps
      .map((step, idx) => ({ step, idx }))
      .filter(({ step, idx }) => filterStep(step, idx, side))

    return (
      <section
        aria-label={title}
        style={{
          flex: '1 1 260px',
          minWidth: 'min(260px, 100%)',
          maxWidth: '100%',
          boxSizing: 'border-box',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          padding: 10,
          border: '1px solid var(--color-border)',
          borderRadius: 8,
          background: 'var(--color-surface)'
        }}
      >
        <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
          <strong style={{ fontSize: 12.5 }}>{title}</strong>
          <span className="muted small">{tr('{count} bước', { count: visibleSteps.length })}</span>
        </header>
        {visibleSteps.length === 0 ? (
          <p className="muted small">{tr('Không có bước nào khớp bộ lọc.')}</p>
        ) : (
          <ol
            style={{
              margin: 0,
              padding: 0,
              listStyle: 'none',
              display: 'flex',
              flexDirection: 'column',
              gap: 6
            }}
          >
            {visibleSteps.map(({ step, idx }) => {
              const isShared = side === 'a' ? sharedIndexSets.aSet.has(idx) : sharedIndexSets.bSet.has(idx)
              const isSelectedMotif = activeMotif
                ? side === 'a'
                  ? idx >= activeMotif.steps_a_range[0] && idx <= activeMotif.steps_a_range[1]
                  : idx >= activeMotif.steps_b_range[0] && idx <= activeMotif.steps_b_range[1]
                : false
              const isDiv = activeDivergence
                ? (side === 'a' ? activeDivergence.step_index_a === idx : activeDivergence.step_index_b === idx)
                : (side === 'a' ? divergentIndexSets.aSet.has(idx) : divergentIndexSets.bSet.has(idx))

              const borderColor = isSelectedMotif
                ? 'var(--blue)'
                : isDiv
                  ? 'var(--amber)'
                  : isShared
                    ? 'var(--teal)'
                    : 'var(--color-border)'
              const bg = isSelectedMotif
                ? 'var(--accent-soft)'
                : isDiv
                  ? 'var(--amber-soft)'
                  : isShared
                    ? 'color-mix(in srgb, var(--teal) 10%, var(--color-surface))'
                    : 'var(--color-bg)'

              const leftWidth = isShared || isDiv ? 3 : 1

              return (
                <li
                  key={`${side}-${idx}-${step.node_id}`}
                  data-motif-state={isSelectedMotif ? 'focused-shared' : isDiv ? 'divergent' : isShared ? 'shared' : 'normal'}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    padding: '6px 8px',
                    borderRadius: 6,
                    borderTop: `1px solid ${borderColor}`,
                    borderRight: `1px solid ${borderColor}`,
                    borderBottom: `1px solid ${borderColor}`,
                    borderLeft: `${leftWidth}px solid ${borderColor}`,
                    background: bg
                  }}
                >
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                    <span className="muted small tabular-num">#{idx + 1}</span>
                    <span style={{ fontWeight: 600, fontSize: 12 }}>{step.label}</span>
                    <span
                      style={{
                        padding: '1px 6px',
                        borderRadius: 999,
                        border: '1px solid var(--color-border)',
                        fontSize: 10,
                        fontWeight: 700,
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {opLabel(step.op)}
                    </span>
                    {isShared && (
                      <span
                        style={{
                          padding: '1px 6px',
                          borderRadius: 999,
                          background: 'var(--accent-soft)',
                          color: 'var(--blue)',
                          fontSize: 10,
                          fontWeight: 600,
                          whiteSpace: 'nowrap'
                        }}
                      >
                        {tr('Dùng chung')}
                      </span>
                    )}
                    {isDiv && (
                      <span
                        style={{
                          padding: '1px 6px',
                          borderRadius: 999,
                          background: 'var(--amber-soft)',
                          color: 'var(--amber)',
                          fontSize: 10,
                          fontWeight: 600,
                          whiteSpace: 'nowrap'
                        }}
                      >
                        {tr('Phân kỳ')}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    {step.file && (
                      <button
                        type="button"
                        className="link small"
                        title={`${step.file}${step.line ? `:${step.line}` : ''}`}
                        onClick={() => onOpenCode(step.file as string, step.line ?? 1)}
                        style={{
                          minWidth: 0,
                          maxWidth: '100%',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          textAlign: 'left'
                        }}
                      >
                        {step.file}
                        {step.line ? `:${step.line}` : ''}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-action"
                      style={{ flex: '0 0 auto', marginLeft: 'auto', minHeight: 22, padding: '2px 8px', fontSize: 11 }}
                      onClick={() => onOpenNode(step.node_id)}
                    >
                      {tr('Xem ở Graph')}
                    </button>
                  </div>
                </li>
              )
            })}
          </ol>
        )}
      </section>
    )
  }

  if (flows.length < 2) {
    return (
      <div style={{ padding: 16 }}>
        <CanvasState
          kind="empty"
          message={tr('Cần ít nhất 2 luồng để so sánh đoạn hành động dùng chung và điểm phân kỳ.')}
        />
      </div>
    )
  }

  return (
    <div
      className="flow-motifs-panel"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: 12,
        height: '100%',
        minHeight: 0,
        overflowY: 'auto'
      }}
    >
      <div
        role="region"
        aria-label={tr('Chọn hai luồng để so sánh')}
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 6,
          minWidth: 0
        }}
      >
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, minWidth: 0, maxWidth: '100%', flex: '1 1 200px' }}>
          <span style={{ whiteSpace: 'nowrap', flex: '0 0 auto' }}>{tr('Luồng A')}</span>
          <select
            aria-label={tr('Luồng A')}
            value={flowAId ?? ''}
            onChange={(e) => setFlowAId(Number(e.target.value) || null)}
            style={{
              minWidth: 0,
              width: 'min(240px, 100%)',
              maxWidth: '100%',
              flex: '1 1 auto',
              padding: '4px 8px',
              border: '1px solid var(--color-border)',
              borderRadius: 6,
              background: 'var(--color-surface)',
              color: 'var(--color-text)'
            }}
          >
            {flows.map((f) => (
              <option key={f.id} value={f.id}>
                {flowOptionLabel(f)}
              </option>
            ))}
          </select>
        </label>

        <button
          type="button"
          className="btn-action"
          style={{ flex: '0 0 auto', whiteSpace: 'nowrap' }}
          onClick={() => {
            setFlowAId(flowBId)
            setFlowBId(flowAId)
          }}
        >
          {tr('Đổi A ↔ B')}
        </button>

        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, minWidth: 0, maxWidth: '100%', flex: '1 1 200px' }}>
          <span style={{ whiteSpace: 'nowrap', flex: '0 0 auto' }}>{tr('Luồng B')}</span>
          <select
            aria-label={tr('Luồng B')}
            value={flowBId ?? ''}
            onChange={(e) => setFlowBId(Number(e.target.value) || null)}
            style={{
              minWidth: 0,
              width: 'min(240px, 100%)',
              maxWidth: '100%',
              flex: '1 1 auto',
              padding: '4px 8px',
              border: '1px solid var(--color-border)',
              borderRadius: 6,
              background: 'var(--color-surface)',
              color: 'var(--color-text)'
            }}
          >
            {flows.map((f) => (
              <option key={f.id} value={f.id}>
                {flowOptionLabel(f)}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div
        role="group"
        aria-label={tr('Bộ lọc so sánh luồng')}
        style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}
      >
        <label className="graph-filter-chip" style={{ whiteSpace: 'nowrap' }}>
          <input type="checkbox" checked={hideUtility} onChange={(e) => setHideUtility(e.target.checked)} />
          <span>{tr('Ẩn utility')}</span>
        </label>
        <label className="graph-filter-chip" style={{ whiteSpace: 'nowrap' }}>
          <input type="checkbox" checked={hideTest} onChange={(e) => setHideTest(e.target.checked)} />
          <span>{tr('Ẩn test')}</span>
        </label>
        <label className="graph-filter-chip" style={{ whiteSpace: 'nowrap' }}>
          <input type="checkbox" checked={onlyHighlights} onChange={(e) => setOnlyHighlights(e.target.checked)} />
          <span>{tr('Chỉ hiện đoạn chung & phân kỳ')}</span>
        </label>
      </div>

      <div
        role="status"
        style={{
          padding: '8px 10px',
          borderRadius: 6,
          border: '1px solid var(--blue)',
          background: 'var(--accent-soft)',
          color: 'var(--color-text)',
          fontSize: 12
        }}
      >
        <strong>{tr('Chỉ tương đồng cấu trúc suy luận')}</strong>
        {' — '}
        <span>
          {tr('Hai luồng có chuỗi bước giống nhau không tự tạo cạnh gọi mới trong đồ thị.')}
        </span>
      </div>

      {loading && <CanvasState kind="loading" message={tr('Đang so sánh hai luồng…')} />}

      {error && (
        <CanvasState
          kind="error"
          message={msgText(error)}
          onRetry={() => setRetrySeq((n) => n + 1)}
        />
      )}

      {!loading && !error && comparison && (
        <>
          {comparison.truncated && (
            <p className="muted small" role="status" style={{ margin: 0 }}>
              {tr('Giới hạn so sánh: tối đa {steps} bước và {pairs} cặp.', {
                steps: comparison.limits.max_steps,
                pairs: comparison.limits.max_pairs
              })}
            </p>
          )}

          <section aria-label={tr('Đoạn hành động dùng chung và điểm phân kỳ')} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {comparison.shared_subsequences.length === 0 ? (
              <p className="muted small" style={{ margin: 0 }}>
                {tr('Không tìm thấy đoạn hành động chung theo định danh chuẩn giữa hai luồng.')}
              </p>
            ) : (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {comparison.shared_subsequences.map((seq, idx) => {
                  const selected = seq.id === selectedMotifId
                  return (
                    <button
                      key={seq.id}
                      type="button"
                      className={`btn-action${selected ? ' current' : ''}`}
                      aria-pressed={selected}
                      style={{ flex: '0 0 auto', whiteSpace: 'nowrap' }}
                      onClick={() => setSelectedMotifId(selected ? null : seq.id)}
                    >
                      <span>
                        {tr('Đoạn chung #{index} ({len} bước · A{aStart}–A{aEnd} ↔ B{bStart}–B{bEnd})', {
                          index: idx + 1,
                          len: seq.length,
                          aStart: seq.steps_a_range[0] + 1,
                          aEnd: seq.steps_a_range[1] + 1,
                          bStart: seq.steps_b_range[0] + 1,
                          bEnd: seq.steps_b_range[1] + 1
                        })}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}

            {comparison.first_divergence && (
              <div
                role="region"
                aria-label={tr('Điểm phân kỳ')}
                style={{
                  padding: '8px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--amber)',
                  background: 'var(--amber-soft)',
                  fontSize: 12,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4
                }}
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                  <strong>{tr('Điểm phân kỳ đầu tiên')}:</strong>
                  <span>
                    {`A#${comparison.first_divergence.step_index_a + 1} ↔ B#${comparison.first_divergence.step_index_b + 1}`}
                  </span>
                  <span aria-hidden="true">—</span>
                  <span>{comparison.first_divergence.reason}</span>
                </div>
                {comparison.divergences.length > 1 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {comparison.divergences.map((d, dIdx) => (
                      <button
                        key={`div-${d.step_index_a}-${d.step_index_b}-${dIdx}`}
                        type="button"
                        className={`btn-action${selectedDivergenceIdx === dIdx ? ' current' : ''}`}
                        aria-pressed={selectedDivergenceIdx === dIdx}
                        style={{ flex: '0 0 auto', minHeight: 24, padding: '2px 8px', whiteSpace: 'nowrap' }}
                        onClick={() => setSelectedDivergenceIdx(selectedDivergenceIdx === dIdx ? null : dIdx)}
                      >
                        {`A#${d.step_index_a + 1} vs B#${d.step_index_b + 1}`}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          <div style={{ width: '100%', overflowX: 'auto' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, minWidth: 540 }}>
              {renderStepColumn(
                tr('Luồng A: {name}', { name: comparison.flow_a_name }),
                comparison.steps_a,
                'a'
              )}
              {renderStepColumn(
                tr('Luồng B: {name}', { name: comparison.flow_b_name }),
                comparison.steps_b,
                'b'
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
