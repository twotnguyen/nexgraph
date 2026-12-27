import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { IndexOptions, ProjectSummary } from '@nexgraph/contracts/graph-types'
import { useIndexJob } from '../../shared/lib/useIndexJob'
import { Icon } from '../../shared/ui/icons'
import { AnimatedNumber } from '../../shared/ui/AnimatedNumber'
import { shortPath } from '../../shared/lib/formatPath'
import { vi, tr } from '../../i18n/strings'
import { msgText } from '../../shared/lib/messages'
import { formatNumber } from '../../shared/lib/locale'
import { IndexingGraphStage, type IndexingVisualState } from './IndexingGraphStage'
import './welcome.css'

interface Props {
  project: ProjectSummary
  subdir?: string | null
  options?: IndexOptions
  rebuild?: boolean
  onExplore: () => void
  onBack?: (completed: boolean) => void
  onShowExisting?: (terminal: boolean) => void
  onRetry?: () => void
  renderExisting?: (notice: string) => ReactNode
  hidden?: boolean
}

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function Bar({ label, value, max, pending, hint }: { label: string; value?: number; max?: number; pending?: boolean; hint?: string }) {
  const determinate = !pending && (max ?? 0) > 0 && value !== undefined
  return (
    <div className="phase">
      <div className="phase-head">
        <strong>{label}</strong>
        <span className="muted tabular-num">{hint ?? (determinate ? `${value} / ${max}` : undefined)}</span>
      </div>
      <div className={`bar${pending ? ' indeterminate' : ''}`} role="progressbar" aria-label={label}
        aria-valuetext={hint} aria-valuemin={determinate ? 0 : undefined} aria-valuemax={determinate ? max : undefined}
        aria-valuenow={determinate ? value : undefined}>
        <div className="bar-fill" style={determinate ? { width: `${Math.min(100, (value / (max ?? 1)) * 100)}%` } : undefined} />
      </div>
    </div>
  )
}

export function IndexingStepper({ activeIndex, completed, halted = false }: { activeIndex: number; completed: boolean; halted?: boolean }) {
  const steps = [
    tr('Quét thư mục'),
    tr('Trích xuất'),
    tr('Gom cụm'),
    tr('Sẵn sàng')
  ]
  return (
    <ol className="idx-stepper" aria-label={tr('Các bước lập chỉ mục')}>
      {steps.map((label, idx) => {
        const status = completed ? 'done'
          : halted ? 'pending'
          : idx < activeIndex ? 'done'
          : idx === activeIndex ? 'active'
          : 'pending'
        return (
          <li key={label} className="idx-step" data-status={status}>
            <span className="idx-step-badge" aria-hidden="true">
              {status === 'done' ? <Icon name="check" size={10} /> : idx + 1}
            </span>
            <span className="idx-step-label">{label}</span>
          </li>
        )
      })}
    </ol>
  )
}

export function IndexingScreen({ project, subdir, options, rebuild, onExplore, onBack, onShowExisting, onRetry, renderExisting, hidden }: Props) {
  const { job, error, cancelling, cancel } = useIndexJob(project.project_id, subdir, options)
  const state = job?.state
  const completed = state === 'done'
  const phase1Done = state === 'resolve' || completed
  const running = state === 'queued' || state === 'structure' || state === 'resolve'
  const preparing = !job && !error || state === 'queued'
  const terminal = completed || state === 'cancelled' || state === 'error' || (!running && !!error)
  // Câu lỗi của engine là tiếng Việt cố định; câu đã có bản Anh trong uiEn thì dịch, câu khác giữ nguyên.
  const message = state === 'error' ? (job?.message ? tr(job.message) : vi.indexing.failed) : msgText(error)
  // A1 F6: thư mục/tệp không đọc được khi quét đi cùng kết quả job; nói rõ thay vì im lặng.
  const unreadablePaths = completed && Array.isArray(job?.result?.unreadable_paths)
    ? job.result.unreadable_paths.filter((p): p is string => typeof p === 'string')
    : []
  const unreadable = completed ? Math.max(Number(job?.result?.unreadable_count ?? 0), unreadablePaths.length) : 0
  const title = completed ? vi.indexing.titleDone(project.name)
    : state === 'cancelled' ? vi.indexing.titleCancelled(project.name)
    : state === 'error' ? vi.indexing.titleFailed(project.name)
    : !running && error ? vi.indexing.titleUnavailable(project.name)
    : vi.indexing.title(project.name)

  // Đồng hồ đo thời gian lập chỉ mục; dừng khi job kết thúc.
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (terminal) return
    const timer = window.setInterval(() => setElapsed((s) => s + 1), 1000)
    return () => window.clearInterval(timer)
  }, [terminal])

  // Engine gửi câu Việt thô kèm ví dụ mục không đọc được; đã có cảnh báo `unreadable_count` dịch tại chỗ
  // nên bỏ câu thô để UI English không lộ tiếng Việt/trùng thông tin (M1 review #57).
  const engineNote = job?.message && !(unreadable > 0 && /mục không đọc được khi quét/.test(job.message)) ? job.message : null

  // Tự vào Workspace sau ~1,5 giây khi lập chỉ mục lần đầu thành công sạch sẽ (không lỗi/cảnh báo);
  // người dùng có thể bấm "Ở lại xem số liệu" để dừng đếm ngược.
  const [stayPaused, setStayPaused] = useState(false)
  const autoEnteredRef = useRef(false)
  const canAutoExplore = completed && !rebuild && !hidden && unreadable === 0 && !engineNote && !stayPaused && !autoEnteredRef.current

  useEffect(() => {
    if (!canAutoExplore) return
    const timer = window.setTimeout(() => {
      if (autoEnteredRef.current) return
      autoEnteredRef.current = true
      onExplore()
    }, 1500)
    return () => window.clearTimeout(timer)
  }, [canAutoExplore, onExplore])

  const triggerExplore = () => {
    autoEnteredRef.current = true
    onExplore()
  }

  const rawFiles = Number(job?.result?.files ?? NaN)
  const rawNodes = Number(job?.result?.nodes ?? NaN)
  const rawEdges = Number(job?.result?.edges ?? NaN)
  const [fallbackStats, setFallbackStats] = useState<{ files: number; nodes: number; edges: number } | null>(null)
  useEffect(() => {
    if (!completed || (Number.isFinite(rawNodes) && Number.isFinite(rawEdges))) return
    const statsFn = window.nexgraph?.graph?.stats
    if (!statsFn) return
    let alive = true
    void Promise.resolve(statsFn(project.project_id)).then((s) => {
      if (!alive || !s || !s.nodes_by_kind || !s.edges_by_type) return
      const nCount = Object.values(s.nodes_by_kind).reduce((a, b) => a + b, 0)
      const eCount = Object.values(s.edges_by_type).reduce((a, b) => a + b, 0)
      if (nCount > 0 || eCount > 0) setFallbackStats({ files: s.files ?? 0, nodes: nCount, edges: eCount })
    }).catch(() => {})
    return () => { alive = false }
  }, [completed, rawNodes, rawEdges, project.project_id])

  if (rebuild && renderExisting) {
    const notice = completed ? vi.indexing.newGraphReady
      : state === 'cancelled' ? `${vi.indexing.cancelled}. ${vi.indexing.existingGraph}`
      : state === 'error' ? `${vi.indexing.failed} ${vi.indexing.existingGraph}`
      : error && !running ? `${vi.indexing.unavailable} ${vi.indexing.existingGraph}`
      : vi.indexing.existingGraph
    return renderExisting(notice)
  }

  // Engine chưa xong bước/tệp đầu tiên: thanh chạy liên tục thay vì đứng ở "0 / N" hàng chục giây.
  const firstStep = state === 'structure' && !job?.files_done && (job?.files_total ?? 0) > 0
  const structureNote = state === 'structure' ? job?.message || null : null
  const filesCount = Number.isFinite(rawFiles) ? rawFiles : (fallbackStats?.files ?? NaN)
  const nodes = Number.isFinite(rawNodes) ? rawNodes : (fallbackStats?.nodes ?? NaN)
  const edges = Number.isFinite(rawEdges) ? rawEdges : (fallbackStats?.edges ?? NaN)
  const hasStats = completed && Number.isFinite(nodes) && Number.isFinite(edges)
  const summary = hasStats
    ? tr('Đồ thị có {nodes} nút và {edges} quan hệ.', { nodes: formatNumber(nodes), edges: formatNumber(edges), nodeCount: nodes, edgeCount: edges }) : null

  const visualState: IndexingVisualState = completed ? 'done'
    : state === 'cancelled' ? 'cancelled'
    : state === 'error' || (!running && error) ? 'error'
    : state === 'resolve' ? 'resolve'
    : state === 'structure' ? 'structure'
    : 'queued'

  const stageProgress = completed || state === 'resolve' ? 1
    : state === 'structure' && (job?.files_total ?? 0) > 0 ? Math.min(1, (job?.files_done ?? 0) / (job?.files_total ?? 1))
    : 0.16

  const stageCaption = completed ? tr('Đã sẵn sàng khám phá đồ thị')
    : state === 'cancelled' ? tr('Lập chỉ mục đã dừng')
    : state === 'error' || (!running && error) ? tr('Không thể hoàn tất lập chỉ mục')
    : cancelling ? tr('Đang hủy lập chỉ mục…')
    : state === 'resolve' ? tr('Đang phân cụm cộng đồng & nối quan hệ…')
    : structureNote ?? tr('Đang dựng đồ thị tri thức từ mã nguồn…')

  const activeStep = completed ? 3 : state === 'resolve' ? 2 : state === 'structure' ? 1 : 0

  if (hidden) return null

  return (
    <main className="screen task-screen welcome-page indexing-wu">
      <div className="welcome welcome-indexing">
      <header className="welcome-head indexing-head">
        <span className="welcome-icon" data-done={completed || undefined} data-running={running || preparing || undefined}>
          <Icon name={completed ? 'check' : 'refresh'} size={22} />
        </span>
        <div>
          <h1>{title}</h1>
          <p className="mono" title={project.path}>{subdir ? vi.large.subdir(subdir) : shortPath(project.path, 58)}</p>
        </div>
        <span className="idx-elapsed" aria-label={tr('Thời gian')}>{formatElapsed(elapsed)}</span>
      </header>

      <IndexingGraphStage state={visualState} progress={stageProgress} caption={stageCaption} />
      <IndexingStepper activeIndex={activeStep} completed={completed} halted={state === 'cancelled' || state === 'error' || (!running && !!error)} />

      <section className="task-panel welcome-section" aria-label={tr('Tiến độ lập chỉ mục')} aria-busy={running || preparing}>
        <h2 className="welcome-section-title" aria-hidden="true">{tr('Tiến độ')}</h2>
        {!job && !error && <p role="status" className="muted">{vi.indexing.preparing}</p>}
        {(preparing || job && (running || completed)) && <>
          <Bar label={vi.indexing.phase1} value={phase1Done ? job?.files_total : job?.files_done}
            max={job?.files_total} pending={preparing || firstStep || (state === 'structure' && (job?.files_total ?? 0) === 0 && !!structureNote)}
            hint={preparing ? vi.indexing.preparingFiles : firstStep || (state === 'structure' && (job?.files_total ?? 0) === 0 && !!structureNote) ? tr('Đang phân tích những tệp đầu tiên…')
              : job?.files_total === 0 ? tr('Không có tệp phù hợp') : undefined} />
          {/* Ô ghi chú giữ 1 dòng cố định khi đang chạy để tránh nhảy bố cục nhưng gọn khoảng trống. */}
          {(running || preparing) && (
            <p role="status" className="phase-note" title={structureNote ?? undefined}>{structureNote}</p>
          )}
          {phase1Done ? (
            <Bar label={vi.indexing.phase2} value={completed ? 1 : undefined} max={1}
              pending={!completed} hint={completed ? vi.indexing.done : vi.indexing.phase2Hint} />
          ) : <div className="phase-head phase-next"><span>{vi.indexing.phase2}</span><span>{tr('Đang chờ')}</span></div>}
        </>}
        {message && <p role="alert" className="inline-message error">{vi.indexing.error(message)}</p>}
        {hasStats && (
          <div className="idx-summary-grid" aria-hidden="true">
            <div className="idx-stat-card" style={{ '--stat-tone': 'var(--blue)' } as CSSProperties}>
              <strong><AnimatedNumber value={Number.isFinite(filesCount) ? filesCount : (job?.files_total ?? 0)} /></strong>
              <span>{tr('Tệp')}</span>
            </div>
            <div className="idx-stat-card" style={{ '--stat-tone': 'var(--teal)' } as CSSProperties}>
              <strong><AnimatedNumber value={nodes} /></strong>
              <span>{tr('Nút')}</span>
            </div>
            <div className="idx-stat-card" style={{ '--stat-tone': 'var(--violet)' } as CSSProperties}>
              <strong><AnimatedNumber value={edges} /></strong>
              <span>{tr('Quan hệ')}</span>
            </div>
          </div>
        )}
        {summary && <p role="status" className="inline-message">{summary}</p>}
        {completed && engineNote && <p role="status" className="inline-message">{engineNote}</p>}
        {unreadable > 0 && (
          <div role="status" className="inline-message warning">
            <p>{tr('{n} mục không đọc được khi quét — kiểm tra quyền đọc của các mục đó.', { n: unreadable })}</p>
            {unreadablePaths.length > 0 && (
              <details>
                <summary>{tr('Xem danh sách đường dẫn bị bỏ qua')}</summary>
                <ul className="mono small">
                  {unreadablePaths.map((p) => <li key={p}>{p}</li>)}
                </ul>
              </details>
            )}
          </div>
        )}
        {state === 'cancelled' && <p role="status" className="muted">{tr('Bạn có thể thử lại hoặc quay về dự án.')}</p>}
        {rebuild && !completed && <p role="status" className="inline-message">{vi.indexing.existingGraph}</p>}
        {canAutoExplore && (
          <div className="idx-auto-bar" role="status">
            <span>{tr('Đang mở không gian làm việc…')}</span>
            <button type="button" onClick={() => setStayPaused(true)}>{tr('Ở lại xem số liệu')}</button>
          </div>
        )}
      </section>
      <div className="actions">
        {onBack && !running && !preparing ? (
          <button type="button" onClick={() => { setStayPaused(true); onBack(completed) }}>{vi.indexing.back}</button>
        ) : (
          <button type="button" disabled={!running || cancelling} onClick={cancel}>
            {cancelling ? tr('Đang hủy…') : vi.indexing.cancel}
          </button>
        )}
        {rebuild && !completed && onShowExisting ? (
          <button type="button" className="primary" onClick={() => onShowExisting(terminal)}>{vi.indexing.openExisting}</button>
        ) : (
          <button type="button" className="primary" disabled={!completed} onClick={triggerExplore}>{vi.indexing.explore}</button>
        )}
        {!running && !preparing && !completed && onRetry && <button type="button" onClick={onRetry}>{tr('Thử lại')}</button>}
      </div>
      </div>
    </main>
  )
}
