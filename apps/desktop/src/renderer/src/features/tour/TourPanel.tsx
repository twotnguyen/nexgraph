import { useCallback, useEffect, useRef, useState } from 'react'
import type { TourStep } from '@nexgraph/contracts/graph-types'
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
}

type TourKindFilter = 'all' | TourStep['kind']
const ALL_TOUR_KINDS: readonly TourStep['kind'][] = ['entry', 'flow', 'community', 'hub', 'tests']

function tourKindLabel(kind: TourStep['kind']): string {
  switch (kind) {
    case 'entry': return tr('Điểm vào')
    case 'flow': return tr('Luồng')
    case 'community': return tr('Cụm')
    case 'hub': return tr('Trung tâm')
    case 'tests': return tr('Kiểm thử')
  }
}

export function TourPanel({ projectId, revision = 0, projectName, onOpenFlow, onOpenNode, onOpenArch }: Props) {
  const [steps, setSteps] = useState<TourStep[] | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [index, setIndex] = useState(0)
  const [retry, setRetry] = useState(0)
  const [showTopo, setShowTopo] = useState(false)
  const [kindFilter, setKindFilter] = useState<TourKindFilter>('all')
  const started = useRef<string | null>(null)
  const locale = useLocale()
  const handlersRef = useRef({ onOpenFlow, onOpenNode, onOpenArch })
  handlersRef.current = { onOpenFlow, onOpenNode, onOpenArch }

  // flow_id -> thẻ Luồng; block_id -> thẻ Kiến trúc; còn lại -> thẻ Graph ở nút của bước.
  const go = useCallback((list: TourStep[], i: number): void => {
    const s = list[i]
    if (!s) return
    setIndex(i)
    if (s.flow_id != null) handlersRef.current.onOpenFlow(s.flow_id)
    else if (s.block_id) handlersRef.current.onOpenArch(s.block_id)
    else if (s.node) handlersRef.current.onOpenNode(s.node.id)
  }, [])

  useEffect(() => {
    void projectId
    setKindFilter('all')
  }, [projectId])

  useEffect(() => {
    void revision
    void retry
    let alive = true
    setSteps(null)
    setError(null)
    window.nexgraph.graph.tour(projectId, locale).then((t) => {
      if (!alive) return
      setSteps(t.steps)
      if (t.steps.length && started.current !== projectId) {
        started.current = projectId
        go(t.steps, 0)
      } else setIndex((current) => Math.min(current, Math.max(0, t.steps.length - 1)))
    }).catch((e) => alive && setError(errorMsg(e)))
    return () => { alive = false }
  }, [projectId, revision, retry, locale, go])

  if (error) return <div className="panel-error"><p role="alert" className="error">{msgText(error)}</p>
    <button type="button" onClick={() => setRetry((n) => n + 1)}>{tr('Thử lại')}</button></div>
  if (!steps) return <p role="status" className="muted">{tr('Đang chuẩn bị chuyến tham quan…')}</p>
  if (steps.length === 0) return <p className="muted">{vi.tour.empty}</p>

  const kindCounts = new Map<TourStep['kind'], number>()
  for (const s of steps) kindCounts.set(s.kind, (kindCounts.get(s.kind) ?? 0) + 1)
  const availableKinds = ALL_TOUR_KINDS.filter((k) => (kindCounts.get(k) ?? 0) > 0)
  const visibleSteps = kindFilter === 'all' ? steps : steps.filter((s) => s.kind === kindFilter)
  const selectKind = (next: TourKindFilter) => {
    setKindFilter(next)
    setIndex(0)
  }
  const kindFilterBar = (
    <div className="graph-filter-group" role="toolbar" aria-label={tr('Lọc loại bước tham quan')}>
      <button
        type="button"
        className={`graph-filter-chip${kindFilter === 'all' ? ' active' : ''}`}
        aria-pressed={kindFilter === 'all'}
        onClick={() => selectKind('all')}
      >
        <span>{tr('Tất cả')}</span>
        <span className="graph-filter-count tabular-num">{steps.length}</span>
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
      {kindFilterBar}
      <p className="muted">{tr('Chưa có bước tham quan phù hợp với bộ lọc hiện tại.')}</p>
      {topoBlock}
    </div>
  )
  const current = Math.min(index, visibleSteps.length - 1)
  const last = current === visibleSteps.length - 1
  const pct = Math.min(100, Math.round(((current + 1) / visibleSteps.length) * 100))
  return (
    <div className="tour-panel">
      <div className="tour-head">
        <h3>{vi.tour.title(projectName, visibleSteps.length)}</h3>
        <span className="tour-counter tabular-num">{current + 1} / {visibleSteps.length}</span>
      </div>
      <div className="tour-progress" aria-hidden="true">
        <span style={{ width: `${pct}%` }} />
      </div>
      {kindFilterBar}
      <ol className="tour">
        {visibleSteps.map((s, i) => (
          <li key={s.order} className={`st${i === current ? ' cur' : ''}`} aria-current={i === current ? 'step' : undefined}>
            <button type="button" className="tour-step" onClick={() => go(visibleSteps, i)}>
              <span className="n">{s.order}</span>
              <span>
                <b>{s.title}</b>
                <p>{s.body}</p>
              </span>
            </button>
          </li>
        ))}
      </ol>
      <div className="row">
        <button type="button" disabled={current === 0} onClick={() => go(visibleSteps, current - 1)}>{vi.tour.prev}</button>
        <button type="button" className="primary" onClick={() => go(visibleSteps, last ? 0 : current + 1)}>{last ? vi.tour.restart : vi.tour.next}</button>
      </div>
      {topoBlock}
    </div>
  )
}
