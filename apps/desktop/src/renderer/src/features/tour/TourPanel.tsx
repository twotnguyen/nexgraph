import { useCallback, useEffect, useRef, useState } from 'react'
import type { FeatureLessonReturnAnchor, ReadingOrderGoal, TourStep } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { useLocale } from '../../shared/lib/locale'
import { NarrativeCard } from '../../shared/ui/NarrativeCard'
import { TopoOrderPanel } from '../../shared/ui/TopoOrderPanel'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'

interface Props {
  projectId: string
  revision?: number
  projectName: string
  onOpenFlow: (flowId: number) => void
  onOpenNode: (nodeId: string) => void
  onOpenArch: (blockId: string) => void
  onOpenCode?: (file: string, line?: number, endLine?: number) => void
}

type TourKindFilter = 'all' | TourStep['kind']
type TourGoal = ReadingOrderGoal
type TourGoalFilter = 'all' | TourGoal

interface TourReturnState {
  goalFilter: TourGoalFilter
  kindFilter: TourKindFilter
  stepIndex: number
  anchorLabel: string
}

const ALL_TOUR_KINDS: readonly TourStep['kind'][] = ['entry', 'flow', 'community', 'hub', 'tests']
const TOUR_GOALS: readonly { id: TourGoal; label: string }[] = [
  { id: 'learn', label: 'Học' },
  { id: 'debug', label: 'Tìm lỗi' },
  { id: 'modify', label: 'Sửa mã' }
]

function tourKindLabel(kind: TourStep['kind']): string {
  switch (kind) {
    case 'entry': return tr('Điểm vào')
    case 'flow': return tr('Luồng')
    case 'community': return tr('Cụm')
    case 'hub': return tr('Trung tâm')
    case 'tests': return tr('Kiểm thử')
    default: return String(kind)
  }
}

function formatTourReturnAnchor(
  step: TourStep,
  fallbackFile: string,
  lineStart: number
): string {
  const anchor = step.return_anchor
  if (typeof anchor === 'string' && anchor.trim()) return anchor.trim()
  if (anchor && typeof anchor === 'object') {
    const obj = anchor as FeatureLessonReturnAnchor
    const parts: string[] = []
    if (obj.feature_id) parts.push(obj.feature_id)
    if (typeof obj.step === 'number') parts.push(`#${obj.step}`)
    if (obj.file) parts.push(`${obj.file}:${obj.line ?? lineStart}`)
    if (parts.length > 0) return parts.join(' · ')
  }
  return `${fallbackFile}:${lineStart} (#${step.order})`
}

export function TourPanel({ projectId, revision = 0, projectName, onOpenFlow, onOpenNode, onOpenArch, onOpenCode }: Props) {
  const [steps, setSteps] = useState<TourStep[] | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [index, setIndex] = useState(0)
  const [retry, setRetry] = useState(0)
  const [showTopo, setShowTopo] = useState(false)
  const [kindFilter, setKindFilter] = useState<TourKindFilter>('all')
  const [goalFilter, setGoalFilter] = useState<TourGoalFilter>('all')
  const [returnState, setReturnState] = useState<TourReturnState | null>(null)
  const started = useRef<string | null>(null)
  const locale = useLocale()
  const handlersRef = useRef({ onOpenFlow, onOpenNode, onOpenArch, onOpenCode })
  handlersRef.current = { onOpenFlow, onOpenNode, onOpenArch, onOpenCode }

  // flow_id -> thẻ Luồng; block_id -> thẻ Kiến trúc; còn lại -> thẻ Graph ở nút của bước.
  const go = useCallback((list: TourStep[], i: number): void => {
    const s = list[i]
    if (!s) return
    setIndex(i)
    if (s.flow_id != null) handlersRef.current.onOpenFlow(s.flow_id)
    else if (s.block_id) handlersRef.current.onOpenArch(s.block_id)
    else {
      const targetNodeId = s.node?.id ?? s.node_id
      if (targetNodeId) handlersRef.current.onOpenNode(targetNodeId)
    }
  }, [])

  useEffect(() => {
    void projectId
    setKindFilter('all')
    setGoalFilter('all')
    setReturnState(null)
  }, [projectId])

  useEffect(() => {
    void revision
    void retry
    let alive = true
    setSteps(null)
    setError(null)
    window.nexgraph.graph.tour(projectId, locale).then((t) => {
      if (!alive) return
      const loaded = t.steps
      setSteps(loaded)
      if (loaded.length && started.current !== projectId) {
        started.current = projectId
        go(loaded, 0)
      } else setIndex((current) => Math.min(current, Math.max(0, loaded.length - 1)))
    }).catch((e) => alive && setError(errorMsg(e)))
    return () => { alive = false }
  }, [projectId, revision, retry, locale, go])

  if (error) return <div className="panel-error"><p role="alert" className="error">{msgText(error)}</p>
    <button type="button" onClick={() => setRetry((n) => n + 1)}>{tr('Thử lại')}</button></div>
  if (!steps) return <p role="status" className="muted">{tr('Đang chuẩn bị chuyến tham quan…')}</p>
  if (steps.length === 0) return <p className="muted">{vi.tour.empty}</p>

  const availableGoals = TOUR_GOALS.filter((g) => steps.some((s) => s.goal === g.id))
  const goalScopedSteps = goalFilter === 'all' ? steps : steps.filter((s) => s.goal === goalFilter)

  const kindCounts = new Map<TourStep['kind'], number>()
  for (const s of goalScopedSteps) kindCounts.set(s.kind, (kindCounts.get(s.kind) ?? 0) + 1)
  const availableKinds = ALL_TOUR_KINDS.filter((k) => (kindCounts.get(k) ?? 0) > 0)
  const visibleSteps = kindFilter === 'all' ? goalScopedSteps : goalScopedSteps.filter((s) => s.kind === kindFilter)
  const selectKind = (next: TourKindFilter) => {
    setKindFilter(next)
    setIndex(0)
  }
  const selectGoal = (next: TourGoalFilter) => {
    // Reset step index safely when switching goals so old numeric index never leaks into another goal's list.
    setGoalFilter(next)
    setKindFilter('all')
    setIndex(0)
  }
  const goalFilterBar = availableGoals.length > 0 && (
    <div className="graph-filter-group" role="toolbar" aria-label={tr('Mục tiêu bài học tham quan')}>
      <button
        type="button"
        className={`graph-filter-chip${goalFilter === 'all' ? ' active' : ''}`}
        aria-pressed={goalFilter === 'all'}
        onClick={() => selectGoal('all')}
      >
        <span>{tr('Tất cả mục tiêu')}</span>
      </button>
      {availableGoals.map((goal) => {
        const active = goalFilter === goal.id
        return (
          <button
            key={goal.id}
            type="button"
            className={`graph-filter-chip${active ? ' active' : ''}`}
            aria-pressed={active}
            onClick={() => selectGoal(active ? 'all' : goal.id)}
          >
            <span>{tr(goal.label)}</span>
          </button>
        )
      })}
    </div>
  )
  const kindFilterBar = (
    <div className="graph-filter-group" role="toolbar" aria-label={tr('Lọc loại bước tham quan')}>
      <button
        type="button"
        className={`graph-filter-chip${kindFilter === 'all' ? ' active' : ''}`}
        aria-pressed={kindFilter === 'all'}
        onClick={() => selectKind('all')}
      >
        <span>{tr('Tất cả')}</span>
        <span className="graph-filter-count tabular-num">{goalScopedSteps.length}</span>
      </button>
      {availableKinds.map((kind) => {
        const active = kindFilter === kind
        return (
          <button
            key={kind}
            type="button"
            className={`graph-filter-chip${active ? ' active' : ''}`}
            aria-pressed={active}
            onClick={() => selectKind(active ? 'all' : kind)}
          >
            <span>{tourKindLabel(kind)}</span>
            <span className="graph-filter-count tabular-num">{kindCounts.get(kind)}</span>
          </button>
        )
      })}
    </div>
  )
  const topoBlock = (
    <>
      <div className="row">
        <button type="button" aria-pressed={showTopo} onClick={() => setShowTopo((v) => !v)}>{tr('Thứ tự đọc Topo')}</button>
      </div>
      {showTopo && (
        <TopoOrderPanel
          projectId={projectId}
          revision={revision}
          onOpenNode={onOpenNode}
          onOpenCode={onOpenCode}
          onClose={() => setShowTopo(false)}
        />
      )}
      <NarrativeCard
        projectId={projectId}
        target="tour_narrative"
        title={tr('Giải thích chuyến tham quan')}
        triggerLabel={tr('Giải thích bằng AI')}
        onOpenNode={onOpenNode}
      />
    </>
  )
  if (visibleSteps.length === 0) return (
    <div className="tour-panel">
      {goalFilterBar}
      {kindFilterBar}
      <p className="muted">{tr('Chưa có bước tham quan phù hợp với bộ lọc hiện tại.')}</p>
      {topoBlock}
    </div>
  )
  const current = Math.min(index, visibleSteps.length - 1)
  const currentStep = visibleSteps[current]
  const last = current === visibleSteps.length - 1
  const pct = Math.min(100, Math.round(((current + 1) / visibleSteps.length) * 100))

  const lessonFile = currentStep.file ?? currentStep.node?.file ?? null
  const lessonStart = currentStep.line_start ?? currentStep.node?.line_start ?? null
  const lessonEnd = currentStep.line_end ?? currentStep.node?.line_end ?? lessonStart
  const hasEphemeralLesson = Boolean(
    currentStep.purpose != null ||
    currentStep.return_anchor != null ||
    currentStep.line_start != null ||
    currentStep.line_end != null ||
    currentStep.file != null ||
    currentStep.node_id != null
  )
  const lessonNodeId = currentStep.node_id ?? currentStep.node?.id ?? null

  const openStepCodeRange = () => {
    if (!lessonFile) return
    const start = Math.max(1, lessonStart ?? 1)
    const end = Math.max(start, lessonEnd ?? start)
    setReturnState({
      goalFilter,
      kindFilter,
      stepIndex: current,
      anchorLabel: formatTourReturnAnchor(currentStep, lessonFile, start)
    })
    if (handlersRef.current.onOpenCode) {
      handlersRef.current.onOpenCode(lessonFile, start, end)
    } else if (lessonNodeId) {
      handlersRef.current.onOpenNode(lessonNodeId)
    }
  }

  return (
    <div className="tour-panel">
      <div className="tour-head">
        <h3>{vi.tour.title(projectName, visibleSteps.length)}</h3>
        <span className="tour-counter tabular-num">{current + 1} / {visibleSteps.length}</span>
      </div>
      <div className="tour-progress" aria-hidden="true">
        <span style={{ width: `${pct}%` }} />
      </div>
      {goalFilterBar}
      {kindFilterBar}
      {returnState && (
        <div className="row" aria-label={tr('Mỏ neo quay lại bước học')}>
          <span className="muted small">
            {tr('Neo bước học')}: <code>{returnState.anchorLabel}</code>
          </span>
          <button
            type="button"
            onClick={() => {
              setGoalFilter(returnState.goalFilter)
              setKindFilter(returnState.kindFilter)
              setIndex(returnState.stepIndex)
            }}
          >
            {tr('Quay lại bước học')}
          </button>
        </div>
      )}
      <ol className="tour">
        {visibleSteps.map((s, i) => (
          <li
            key={`${s.goal ?? 'all'}:${s.kind}:${s.order}:${s.title}`}
            className={`st${i === current ? ' cur' : ''}`}
            aria-current={i === current ? 'step' : undefined}
          >
            <button type="button" className="tour-step" onClick={() => go(visibleSteps, i)}>
              <span className="n">{s.order}</span>
              <span>
                <b>{s.title}</b>
                <p>{s.purpose ?? s.body}</p>
              </span>
            </button>
          </li>
        ))}
      </ol>
      {hasEphemeralLesson && (
        <div className="tour-lesson-detail" aria-label={tr('Chi tiết vùng mã bước hiện tại')}>
          {currentStep.purpose && <p className="muted small">{currentStep.purpose}</p>}
          {lessonFile && (
            <p className="muted small mono">
              {lessonFile}:{lessonStart ?? 1}–{lessonEnd ?? (lessonStart ?? 1)}
            </p>
          )}
          {lessonNodeId && <p className="muted small mono">{lessonNodeId}</p>}
          {lessonFile && (
            <div className="row">
              <button type="button" onClick={openStepCodeRange}>
                {tr('Mở vùng mã ({file}:{s}–{e})', {
                  file: lessonFile,
                  s: lessonStart ?? 1,
                  e: lessonEnd ?? (lessonStart ?? 1)
                })}
              </button>
            </div>
          )}
        </div>
      )}
      <div className="row">
        <button type="button" disabled={current === 0} onClick={() => go(visibleSteps, current - 1)}>{vi.tour.prev}</button>
        <button type="button" className="primary" onClick={() => go(visibleSteps, last ? 0 : current + 1)}>{last ? vi.tour.restart : vi.tour.next}</button>
      </div>
      {topoBlock}
    </div>
  )
}
