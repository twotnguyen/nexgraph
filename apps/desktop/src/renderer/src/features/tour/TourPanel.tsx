import { useCallback, useEffect, useRef, useState } from 'react'
import type { FeatureLessonReturnAnchor, ReadingOrderGoal, TourStep } from '@nexgraph/contracts/graph-types'
import type {
  SaveTrailPayload,
  SavedTrail,
  SavedTrailStep,
  TrailBranchCondition,
  TrailCandidate,
  TrailStopBoundary
} from '@nexgraph/contracts/m4-views'
import { tr, vi } from '../../i18n/strings'
import { useLocale } from '../../shared/lib/locale'
import { NarrativeCard } from '../../shared/ui/NarrativeCard'
import { TopoOrderPanel } from '../../shared/ui/TopoOrderPanel'
import { errorMsg } from '../../shared/lib/errorText'
import { eventToStroke, formatKey, isMacPlatform, resolveKeyContext, resolvePlatformKey } from '../../shared/lib/commands'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { registerActiveLocalShortcuts } from '../../shared/lib/viewShortcuts'

export type {
  SaveTrailPayload,
  SavedTrail,
  SavedTrailStep,
  TrailBranchCondition,
  TrailCandidate,
  TrailStopBoundary
}

function isTrailConflictError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; status?: unknown; message?: unknown }
    if (rec.code === 'trail_conflict' || rec.status === 409) return true
    if (typeof rec.message === 'string' && rec.message.includes('trail_conflict')) return true
  }
  return typeof err === 'string' && err.includes('trail_conflict')
}

function formatTrailError(err: unknown): Message {
  if (isTrailConflictError(err)) {
    return msg('Lộ trình học đã thay đổi ở nơi khác; hãy tải lại trước khi lưu đè.')
  }
  return errorMsg(err)
}

interface TourTrailBridge {
  study?: {
    listTrails?: (projectId: string, opts?: { rebind?: boolean }) => Promise<SavedTrail[]>
    saveTrail?: (projectId: string, trail: SaveTrailPayload) => Promise<SavedTrail>
    deleteTrail?: (projectId: string, trailId: string) => Promise<void>
    resolveTrailStep?: (projectId: string, trailId: string, stepIndex: number, nodeId: string) => Promise<SavedTrail>
    rebindTrail?: (projectId: string, trailId: string) => Promise<SavedTrail>
  }
}

type EnrichedTourStep = TourStep & {
  label?: string | null
  branch_condition?: TrailBranchCondition | null
  stop_boundary?: TrailStopBoundary | null
  content_digest?: string | null
  anchor?: Record<string, unknown> | null
}

interface Props {
  projectId: string
  revision?: number
  projectName: string
  onOpenFlow: (flowId: number) => void
  onOpenNode: (nodeId: string) => void
  onOpenArch: (blockId: string) => void
  onOpenCode?: (file: string, line?: number, endLine?: number) => void
  trails?: SavedTrail[]
  onLoadTrails?: (projectId: string, opts?: { rebind?: boolean }) => Promise<SavedTrail[]>
  onSaveTrail?: (projectId: string, trail: SaveTrailPayload) => Promise<SavedTrail>
  onDeleteTrail?: (projectId: string, trailId: string) => Promise<void>
  onResolveTrailStep?: (projectId: string, trailId: string, stepIndex: number, nodeId: string) => Promise<SavedTrail>
  onRebindTrail?: (projectId: string, trailId: string) => Promise<SavedTrail>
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

const STOP_BOUNDARY_REASON_LABELS: Record<string, string> = {
  unresolved_reference: 'Tham chiếu chưa phân giải',
  dynamic_call: 'Lời gọi động',
  external_dependency: 'Phụ thuộc bên ngoài',
  external_call: 'Lời gọi bên ngoài',
  external_module: 'Mô-đun bên ngoài',
  depth_limit: 'Đạt giới hạn độ sâu',
  max_depth: 'Đạt giới hạn độ sâu',
  max_steps: 'Đạt giới hạn số bước',
  cycle: 'Vòng lặp gọi',
  cycle_detected: 'Phát hiện vòng lặp gọi',
  callback: 'Ranh giới callback',
  async_boundary: 'Ranh giới bất đồng bộ',
  framework_boundary: 'Ranh giới framework',
  missing_target: 'Không tìm thấy đích',
  not_found: 'Không tìm thấy đích'
}

function formatStopBoundaryReason(reason: string): string {
  const key = reason.trim().toLowerCase()
  const mapped = STOP_BOUNDARY_REASON_LABELS[key]
  if (mapped) return tr(mapped)
  return reason.replace(/_/g, ' ')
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

function savedStepToDisplayStep(step: SavedTrailStep, fallbackIndex: number): EnrichedTourStep {
  const rawKind = step.kind
  const kind: TourStep['kind'] =
    rawKind === 'entry' || rawKind === 'flow' || rawKind === 'community' || rawKind === 'hub' || rawKind === 'tests'
      ? rawKind
      : 'entry'
  return {
    order: step.order || fallbackIndex + 1,
    kind,
    title: step.title || step.name || tr('Bước {n}', { n: fallbackIndex + 1 }),
    body: step.notes || (step.file ? `${step.file}${step.line_start ? `:${step.line_start}` : ''}` : ''),
    purpose: step.notes || undefined,
    file: step.file ?? null,
    line_start: step.line_start ?? null,
    line_end: step.line_end ?? null,
    node_id: step.node_id ?? null,
    label: step.name ?? null,
    node: null,
    flow_id: null,
    block_id: null,
    branch_condition: step.branch_condition ?? null,
    stop_boundary: step.stop_boundary ?? null,
    anchor: step.anchor ?? null
  }
}

export function TourPanel({
  projectId,
  revision = 0,
  projectName,
  onOpenFlow,
  onOpenNode,
  onOpenArch,
  onOpenCode,
  trails: injectedTrails,
  onLoadTrails,
  onSaveTrail,
  onDeleteTrail,
  onResolveTrailStep,
  onRebindTrail
}: Props) {
  const [steps, setSteps] = useState<EnrichedTourStep[] | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [index, setIndex] = useState(0)
  const [retry, setRetry] = useState(0)
  const [showTopo, setShowTopo] = useState(false)
  const [kindFilter, setKindFilter] = useState<TourKindFilter>('all')
  const [goalFilter, setGoalFilter] = useState<TourGoalFilter>('all')
  const [returnState, setReturnState] = useState<TourReturnState | null>(null)
  const [savedTrails, setSavedTrails] = useState<SavedTrail[]>(injectedTrails ?? [])
  const [activeTrailId, setActiveTrailId] = useState<string | null>(null)
  const [trailTitle, setTrailTitle] = useState('')
  const [trailNotes, setTrailNotes] = useState('')
  const [trailNotice, setTrailNotice] = useState<Message | null>(null)
  const [trailBusy, setTrailBusy] = useState(false)
  const started = useRef<string | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const navActionsRef = useRef<{ prev: () => void; next: () => void }>({ prev: () => {}, next: () => {} })
  const locale = useLocale()
  const handlersRef = useRef({ onOpenFlow, onOpenNode, onOpenArch, onOpenCode })
  handlersRef.current = { onOpenFlow, onOpenNode, onOpenArch, onOpenCode }
  const onLoadTrailsRef = useRef(onLoadTrails)
  onLoadTrailsRef.current = onLoadTrails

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
    setActiveTrailId(null)
    setTrailTitle('')
    setTrailNotes('')
    setTrailNotice(null)
  }, [projectId])

  useEffect(() => {
    void revision
    if (injectedTrails !== undefined) {
      setSavedTrails(injectedTrails)
      return
    }
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as TourTrailBridge | undefined) : undefined
    const loader = onLoadTrailsRef.current ?? bridge?.study?.listTrails
    if (!loader) {
      setSavedTrails([])
      return
    }
    let alive = true
    void loader(projectId, { rebind: true })
      .then((items) => {
        if (alive) setSavedTrails(Array.isArray(items) ? items : [])
      })
      .catch((err: unknown) => {
        if (!alive) return
        setSavedTrails([])
        setTrailNotice(formatTrailError(err))
      })
    return () => { alive = false }
  }, [projectId, revision, injectedTrails])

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

  useEffect(() => {
    return registerActiveLocalShortcuts([
      { key: { win: 'alt+[', mac: 'ctrl+alt+[' }, title: tr('Bước Tour trước'), category: tr('Tour dự án'), scope: 'TourPanel' },
      { key: { win: 'alt+]', mac: 'ctrl+alt+]' }, title: tr('Bước Tour tiếp theo'), category: tr('Tour dự án'), scope: 'TourPanel' }
    ])
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const target = event.target instanceof Element ? event.target : null
      if (!target || !panelRef.current?.contains(target)) return
      if (target.closest('[data-keymap-recorder]')) return
      const ctx = resolveKeyContext(event.target)
      if (ctx.dialogOpen) return
      const stroke = eventToStroke(event)
      if (!stroke) return
      const prevStroke = isMacPlatform() ? 'ctrl+alt+[' : 'alt+['
      const nextStroke = isMacPlatform() ? 'ctrl+alt+]' : 'alt+]'
      if (stroke === prevStroke) {
        event.preventDefault()
        event.stopPropagation()
        navActionsRef.current.prev()
      } else if (stroke === nextStroke) {
        event.preventDefault()
        event.stopPropagation()
        navActionsRef.current.next()
      }
    }
    window.addEventListener('keydown', onKeyDown, false)
    return () => window.removeEventListener('keydown', onKeyDown, false)
  }, [])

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
  const activeTrail = activeTrailId ? savedTrails.find((t) => t.id === activeTrailId) ?? null : null
  const displayedSteps: EnrichedTourStep[] =
    activeTrail && activeTrail.steps.length > 0
      ? activeTrail.steps.map((st, idx) => savedStepToDisplayStep(st, idx))
      : visibleSteps

  if (displayedSteps.length === 0) return (
    <div className="tour-panel">
      {goalFilterBar}
      {kindFilterBar}
      <p className="muted">{tr('Chưa có bước tham quan phù hợp với bộ lọc hiện tại.')}</p>
      {topoBlock}
    </div>
  )
  const current = Math.min(index, displayedSteps.length - 1)
  const currentStep = displayedSteps[current]
  const last = current === displayedSteps.length - 1
  const pct = Math.min(100, Math.round(((current + 1) / displayedSteps.length) * 100))

  const activeTrailStep = activeTrail ? activeTrail.steps[Math.min(current, Math.max(0, activeTrail.steps.length - 1))] ?? null : null

  const goDisplayedStep = (targetIndex: number): void => {
    const step = displayedSteps[targetIndex]
    if (!step) return
    if (activeTrail) {
      const trailStep = activeTrail.steps[targetIndex]
      if (trailStep && (trailStep.rebind_status === 'ambiguous' || trailStep.rebind_status === 'missing')) {
        setIndex(targetIndex)
        return
      }
    }
    go(displayedSteps, targetIndex)
  }

  navActionsRef.current = {
    prev: () => {
      if (current > 0) goDisplayedStep(current - 1)
    },
    next: () => {
      goDisplayedStep(last ? 0 : current + 1)
    }
  }

  const handleSaveCurrentTrail = async () => {
    const cleanTitle = trailTitle.trim() || `${projectName} · ${currentStep.title}`.slice(0, 120)
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as TourTrailBridge | undefined) : undefined
    const saver = onSaveTrail ?? bridge?.study?.saveTrail
    const trailSteps: SavedTrailStep[] =
      activeTrail && activeTrail.steps.length > 0
        ? activeTrail.steps.map((st, idx) => {
            const prevAnchor =
              st.anchor && typeof st.anchor === 'object'
                ? st.anchor
                : activeTrail.anchors?.[idx] && typeof activeTrail.anchors[idx] === 'object'
                  ? activeTrail.anchors[idx]
                  : undefined
            const existingDigest =
              typeof prevAnchor?.content_digest === 'string' && prevAnchor.content_digest.trim()
                ? prevAnchor.content_digest.trim()
                : undefined
            const includeAnchor = Boolean(existingDigest) || !st.node_id
            return {
              ...st,
              order: st.order || idx + 1,
              ...(includeAnchor
                ? {
                    anchor: {
                      ...(prevAnchor ?? {}),
                      node_id: st.node_id ?? null,
                      file: st.file ?? null,
                      kind: st.kind ?? null,
                      name: st.name ?? st.title,
                      line_start: st.line_start ?? null,
                      line_end: st.line_end ?? null,
                      ...(existingDigest ? { content_digest: existingDigest } : {})
                    }
                  }
                : {})
            }
          })
        : visibleSteps.map((s, idx) => {
            const stepAnchor = s.anchor && typeof s.anchor === 'object' ? s.anchor : undefined
            const resolvedNodeId = s.node?.id ?? s.node_id ?? null
            const existingDigest =
              (typeof stepAnchor?.content_digest === 'string' && stepAnchor.content_digest.trim()) ||
              (typeof s.content_digest === 'string' && s.content_digest.trim()) ||
              undefined
            const baseAnchor: Record<string, unknown> = {
              ...(stepAnchor ?? {}),
              node_id: resolvedNodeId,
              file: s.file ?? s.node?.file ?? null,
              kind: s.node?.kind ?? s.kind,
              name: s.node?.label ?? s.label ?? s.title,
              line_start: s.line_start ?? s.node?.line_start ?? null,
              line_end: s.line_end ?? s.node?.line_end ?? null,
              ...(existingDigest ? { content_digest: existingDigest } : {})
            }
            // Nếu chưa có content_digest ở client cho bước gắn node_id, để server build_trail_anchor tính digest thay vì gửi anchor rỗng digest.
            const includeAnchor = Boolean(existingDigest) || !resolvedNodeId
            return {
              step_id: `step-${s.order}-${idx + 1}`,
              order: idx + 1,
              title: s.title,
              notes: '',
              file: s.file ?? s.node?.file ?? null,
              kind: s.node?.kind ?? s.kind,
              name: s.node?.label ?? s.label ?? s.title,
              node_id: resolvedNodeId,
              line_start: s.line_start ?? s.node?.line_start ?? null,
              line_end: s.line_end ?? s.node?.line_end ?? null,
              rebind_status: 'bound',
              branch_condition: s.branch_condition ?? null,
              stop_boundary: s.stop_boundary ?? null,
              ...(includeAnchor ? { anchor: baseAnchor } : {})
            }
          })
    const allAnchorsReady = trailSteps.every((st) => Boolean(st.anchor))
    const payload: SaveTrailPayload = {
      ...(activeTrail
        ? {
            id: activeTrail.id,
            expected_revision: activeTrail.revision,
            base_user_edited_at: activeTrail.user_edited_at
          }
        : {}),
      project_id: projectId,
      title: cleanTitle,
      steps: trailSteps,
      current_step: current,
      path: trailSteps.map((st) => st.node_id ?? st.step_id),
      viewport: { focus_node_id: currentStep.node?.id ?? currentStep.node_id ?? null },
      filters: { kind: kindFilter, goal: goalFilter },
      ...(allAnchorsReady ? { anchors: trailSteps.map((st) => st.anchor ?? {}) } : {}),
      notes: trailNotes
    }
    setTrailBusy(true)
    setTrailNotice(null)
    try {
      if (saver) {
        const saved = await saver(projectId, payload)
        setSavedTrails((prev) => [saved, ...prev.filter((t) => t.id !== saved.id)])
        setActiveTrailId(saved.id)
        setTrailTitle(saved.title)
        setTrailNotes(saved.notes ?? '')
      } else {
        const localSaved: SavedTrail = {
          ...payload,
          id: payload.id ?? `trail-local-${Date.now()}`,
          project_id: projectId,
          revision: (activeTrail?.revision ?? 0) + 1,
          updated_at: Date.now(),
          user_edited_at: Date.now()
        }
        setSavedTrails((prev) => [localSaved, ...prev.filter((t) => t.id !== localSaved.id)])
        setActiveTrailId(localSaved.id)
        setTrailTitle(localSaved.title)
      }
      setTrailNotice(msg('Đã lưu hành trình theo dự án.'))
    } catch (err) {
      setTrailNotice(formatTrailError(err))
    } finally {
      setTrailBusy(false)
    }
  }

  const handleOpenSavedTrail = (trail: SavedTrail) => {
    setActiveTrailId(trail.id)
    setTrailTitle(trail.title)
    setTrailNotes(trail.notes ?? '')
    const savedFilters = trail.filters ?? {}
    const nextGoal: TourGoalFilter =
      typeof savedFilters.goal === 'string' &&
      (savedFilters.goal === 'all' || savedFilters.goal === 'learn' || savedFilters.goal === 'debug' || savedFilters.goal === 'modify')
        ? savedFilters.goal
        : 'all'
    const nextKind: TourKindFilter =
      typeof savedFilters.kind === 'string' &&
      (savedFilters.kind === 'all' || ALL_TOUR_KINDS.includes(savedFilters.kind as TourStep['kind']))
        ? (savedFilters.kind as TourKindFilter)
        : 'all'
    setGoalFilter(nextGoal)
    setKindFilter(nextKind)
    const targetIdx = Math.min(Math.max(0, trail.current_step), Math.max(0, trail.steps.length - 1))
    setIndex(targetIdx)
    const targetStep = trail.steps[targetIdx]
    // Nếu bước bị mơ hồ hoặc thiếu neo -> tạm dừng, không tự nhảy bừa
    if (targetStep && targetStep.rebind_status !== 'ambiguous' && targetStep.rebind_status !== 'missing' && targetStep.node_id) {
      handlersRef.current.onOpenNode(targetStep.node_id)
    }
  }

  const handleResolveCandidate = async (trail: SavedTrail, stepIndex: number, cand: TrailCandidate) => {
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as TourTrailBridge | undefined) : undefined
    const resolver = onResolveTrailStep ?? bridge?.study?.resolveTrailStep
    setTrailBusy(true)
    setTrailNotice(null)
    try {
      if (resolver) {
        const updated = await resolver(projectId, trail.id, stepIndex, cand.node_id)
        setSavedTrails((prev) => prev.map((t) => (t.id === updated.id ? updated : t)))
      } else {
        setSavedTrails((prev) =>
          prev.map((t) => {
            if (t.id !== trail.id) return t
            const nextSteps = t.steps.map((st, idx) =>
              idx === stepIndex
                ? {
                    ...st,
                    node_id: cand.node_id,
                    file: cand.file,
                    line_start: cand.line_start ?? null,
                    line_end: cand.line_end ?? null,
                    rebind_status: 'bound' as const,
                    rebind_reason: null,
                    candidates: []
                  }
                : st
            )
            return {
              ...t,
              steps: nextSteps,
              needs_resolution: nextSteps.some((s) => s.rebind_status === 'ambiguous' || s.rebind_status === 'missing')
            }
          })
        )
      }
      handlersRef.current.onOpenNode(cand.node_id)
      setTrailNotice(msg('Đã gắn lại bước vào {label}.', { label: cand.label }))
    } catch (err) {
      setTrailNotice(formatTrailError(err))
    } finally {
      setTrailBusy(false)
    }
  }

  const handleDeleteTrail = async (trailId: string) => {
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as TourTrailBridge | undefined) : undefined
    const deleter = onDeleteTrail ?? bridge?.study?.deleteTrail
    setTrailBusy(true)
    setTrailNotice(null)
    try {
      if (deleter) await deleter(projectId, trailId)
      setSavedTrails((prev) => prev.filter((t) => t.id !== trailId))
      if (activeTrailId === trailId) setActiveTrailId(null)
    } catch (err) {
      setTrailNotice(formatTrailError(err))
    } finally {
      setTrailBusy(false)
    }
  }

  const handleRebindTrail = async (trailId: string) => {
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as TourTrailBridge | undefined) : undefined
    const rebinder = onRebindTrail ?? bridge?.study?.rebindTrail
    if (!rebinder) return
    setTrailBusy(true)
    setTrailNotice(null)
    try {
      const updated = await rebinder(projectId, trailId)
      setSavedTrails((prev) => prev.map((t) => (t.id === updated.id ? updated : t)))
      setTrailNotice(msg('Đã kiểm tra lại neo hành trình.'))
    } catch (err) {
      setTrailNotice(formatTrailError(err))
    } finally {
      setTrailBusy(false)
    }
  }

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

  const prevStepHint = formatKey(resolvePlatformKey({ win: 'alt+[', mac: 'ctrl+alt+[' }))
  const nextStepHint = formatKey(resolvePlatformKey({ win: 'alt+]', mac: 'ctrl+alt+]' }))

  return (
    <div ref={panelRef} tabIndex={-1} className="tour-panel">
      <div className="tour-head">
        <h3>{activeTrail ? `${activeTrail.title} · ${displayedSteps.length}` : vi.tour.title(projectName, displayedSteps.length)}</h3>
        <span className="tour-counter tabular-num">{current + 1} / {displayedSteps.length}</span>
      </div>
      <div className="tour-progress" aria-hidden="true">
        <span style={{ width: `${pct}%` }} />
      </div>
      <section className="tour-trail-bar" aria-label={tr('Thanh hành trình')}>
        <div className="row">
          <input
            type="text"
            aria-label={tr('Tên hành trình')}
            placeholder={tr('Tên hành trình…')}
            style={{ flex: '1 1 140px', minWidth: 0 }}
            value={trailTitle}
            onChange={(e) => setTrailTitle(e.target.value)}
          />
          <button type="button" disabled={trailBusy} onClick={() => void handleSaveCurrentTrail()}>
            {activeTrail ? tr('Cập nhật hành trình') : tr('Lưu hành trình')}
          </button>
          {activeTrail && (
            <button
              type="button"
              disabled={trailBusy}
              onClick={() => {
                setActiveTrailId(null)
                setIndex(0)
              }}
            >
              {tr('Quay lại tham quan')}
            </button>
          )}
          {activeTrail && (onRebindTrail || (typeof window !== 'undefined' && (window.nexgraph as unknown as TourTrailBridge | undefined)?.study?.rebindTrail)) && (
            <button type="button" disabled={trailBusy} onClick={() => void handleRebindTrail(activeTrail.id)}>
              {tr('Gắn lại neo')}
            </button>
          )}
        </div>
        <div className="row">
          <input
            type="text"
            aria-label={tr('Ghi chú hành trình')}
            placeholder={tr('Ghi chú riêng cho hành trình này…')}
            value={trailNotes}
            onChange={(e) => setTrailNotes(e.target.value)}
          />
        </div>
        {trailNotice && <p role="status" className="muted small">{msgText(trailNotice)}</p>}
        {savedTrails.length > 0 && (
          <ul className="tour-saved-trails" aria-label={tr('Hành trình đã lưu')} style={{ margin: '6px 0 0', padding: 0, listStyle: 'none', display: 'grid', gap: 4 }}>
            {savedTrails.map((trItem) => {
              const isSelected = trItem.id === activeTrailId
              return (
                <li
                  key={trItem.id}
                  className={isSelected ? 'cur' : undefined}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0 }}
                >
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    style={{ flex: '1 1 auto', minWidth: 0, textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    onClick={() => handleOpenSavedTrail(trItem)}
                  >
                    {trItem.title} ({trItem.steps.length})
                    {trItem.needs_resolution ? ` · ${tr('Cần chọn lại')}` : ''}
                  </button>
                  <button
                    type="button"
                    style={{ flex: 'none' }}
                    aria-label={tr('Xoá hành trình {title}', { title: trItem.title })}
                    onClick={() => void handleDeleteTrail(trItem.id)}
                  >
                    ×
                  </button>
                </li>
              )
            })}
          </ul>
        )}
        {activeTrail && activeTrailStep && activeTrailStep.rebind_status === 'ambiguous' && (
          <div className="tour-rebind-ambiguous" role="status" aria-label={tr('Chọn lại neo mơ hồ')}>
            <p className="small">
              {tr('Bước {n} bị mơ hồ sau khi lập chỉ mục lại — hãy chọn đúng đích để tiếp tục:', {
                n: activeTrailStep.order
              })}
            </p>
            <div className="row">
              {(activeTrailStep.candidates ?? []).map((cand) => (
                <button
                  key={cand.node_id}
                  type="button"
                  disabled={trailBusy}
                  onClick={() => void handleResolveCandidate(activeTrail, current, cand)}
                >
                  {cand.label} ({cand.file}:{cand.line_start ?? 1})
                </button>
              ))}
            </div>
          </div>
        )}
        {activeTrail && activeTrailStep && activeTrailStep.rebind_status === 'missing' && (
          <div className="tour-rebind-missing" role="status">
            <p className="muted small">
              {tr('Bước {n} chưa thể tự gắn lại ({reason}) — giữ nguyên ghi chú và vị trí tạm dừng.', {
                n: activeTrailStep.order,
                reason: activeTrailStep.rebind_reason ?? 'unknown'
              })}
            </p>
          </div>
        )}
      </section>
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
              const target = returnState
              setGoalFilter(target.goalFilter)
              setKindFilter(target.kindFilter)
              const restoredGoalSteps =
                target.goalFilter === 'all' ? steps : steps.filter((s) => s.goal === target.goalFilter)
              const restoredList =
                activeTrail && activeTrail.steps.length > 0
                  ? displayedSteps
                  : target.kindFilter === 'all'
                    ? restoredGoalSteps
                    : restoredGoalSteps.filter((s) => s.kind === target.kindFilter)
              const safeIdx = Math.min(Math.max(0, target.stepIndex), Math.max(0, restoredList.length - 1))
              go(restoredList, safeIdx)
              setReturnState(null)
            }}
          >
            {tr('Quay lại bước học')}
          </button>
        </div>
      )}
      <ol className="tour">
        {displayedSteps.map((s, i) => (
          <li
            key={`${activeTrail?.id ?? 'auto'}:${s.goal ?? 'all'}:${s.kind}:${s.order}:${i}:${s.title}`}
            className={`st${i === current ? ' cur' : ''}`}
            aria-current={i === current ? 'step' : undefined}
          >
            <button type="button" className="tour-step" onClick={() => goDisplayedStep(i)}>
              <span className="n">{s.order}</span>
              <span>
                <b>{s.title}</b>
                <p>{s.purpose ?? s.body}</p>
                {s.branch_condition && (
                  <span className="muted small" style={{ display: 'block', marginTop: 2 }}>
                    {tr('Nhánh điều kiện: {label}', { label: s.branch_condition.control_label })}
                  </span>
                )}
                {s.stop_boundary && (
                  <span className="muted small" style={{ display: 'block', marginTop: 2 }}>
                    {tr('Điểm dừng: {reason}', {
                      reason: s.stop_boundary.ref_name
                        ? `${formatStopBoundaryReason(s.stop_boundary.reason)} (${s.stop_boundary.ref_name})`
                        : formatStopBoundaryReason(s.stop_boundary.reason)
                    })}
                  </span>
                )}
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
        <button type="button" disabled={current === 0} title={`${vi.tour.prev} (${prevStepHint})`} onClick={() => goDisplayedStep(current - 1)}>{vi.tour.prev}</button>
        <button type="button" className="primary" title={`${last ? vi.tour.restart : vi.tour.next} (${nextStepHint})`} onClick={() => goDisplayedStep(last ? 0 : current + 1)}>{last ? vi.tour.restart : vi.tour.next}</button>
      </div>
      {topoBlock}
    </div>
  )
}
