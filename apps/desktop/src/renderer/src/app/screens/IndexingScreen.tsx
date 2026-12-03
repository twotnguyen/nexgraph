import type { ReactNode } from 'react'
import type { IndexOptions, ProjectSummary } from '@nexgraph/contracts/graph-types'
import { useIndexJob } from '../../shared/lib/useIndexJob'
import { Icon } from '../../shared/ui/icons'
import { vi, tr } from '../../i18n/strings'
import { msgText } from '../../shared/lib/messages'
import { formatNumber } from '../../shared/lib/locale'
import './welcome.css'

interface Props {
  project: ProjectSummary
  subdir?: string | null
  options?: IndexOptions
  rebuild?: boolean
  onExplore: () => void
  onBack?: (completed: boolean) => void
  onShowExisting?: () => void
  onRetry?: () => void
  renderExisting?: (notice: string) => ReactNode
  hidden?: boolean
}

function Bar({ label, value, max, pending, hint }: { label: string; value?: number; max?: number; pending?: boolean; hint?: string }) {
  const determinate = !pending && (max ?? 0) > 0 && value !== undefined
  return (
    <div className="phase">
      <div className="phase-head">
        <strong>{label}</strong>
        <span className="muted">{hint ?? (determinate ? `${value} / ${max}` : undefined)}</span>
      </div>
      <div className={`bar${pending ? ' indeterminate' : ''}`} role="progressbar" aria-label={label}
        aria-valuetext={hint} aria-valuemin={determinate ? 0 : undefined} aria-valuemax={determinate ? max : undefined}
        aria-valuenow={determinate ? value : undefined}>
        <div className="bar-fill" style={determinate ? { width: `${Math.min(100, (value / (max ?? 1)) * 100)}%` } : undefined} />
      </div>
    </div>
  )
}

export function IndexingScreen({ project, subdir, options, rebuild, onExplore, onBack, onShowExisting, onRetry, renderExisting, hidden }: Props) {
  const { job, error, cancel } = useIndexJob(project.project_id, subdir, options)
  const state = job?.state
  const completed = state === 'done'
  const phase1Done = state === 'resolve' || completed
  const running = state === 'queued' || state === 'structure' || state === 'resolve'
  const preparing = !job && !error || state === 'queued'
  // Câu lỗi của engine là tiếng Việt cố định; câu đã có bản Anh trong uiEn thì dịch, câu khác giữ nguyên.
  const message = state === 'error' ? (job?.message ? tr(job.message) : vi.indexing.failed) : msgText(error)
  // A1 F6: thư mục/tệp không đọc được khi quét đi cùng kết quả job; nói rõ thay vì im lặng.
  const unreadable = completed ? Number(job?.result?.unreadable_count ?? 0) : 0
  const title = completed ? vi.indexing.titleDone(project.name)
    : state === 'cancelled' ? vi.indexing.titleCancelled(project.name)
    : state === 'error' ? vi.indexing.titleFailed(project.name)
    : !running && error ? vi.indexing.titleUnavailable(project.name)
    : vi.indexing.title(project.name)

  if (rebuild && renderExisting) {
    const notice = completed ? vi.indexing.newGraphReady
      : state === 'cancelled' ? `${vi.indexing.cancelled}. ${vi.indexing.existingGraph}`
      : state === 'error' ? `${vi.indexing.failed} ${vi.indexing.existingGraph}`
      : error && !running ? `${vi.indexing.unavailable} ${vi.indexing.existingGraph}`
      : vi.indexing.existingGraph
    return renderExisting(notice)
  }
  // Engine gửi câu Việt thô kèm ví dụ mục không đọc được; đã có cảnh báo `unreadable_count` dịch tại chỗ
  // nên bỏ câu thô để UI English không lộ tiếng Việt/trùng thông tin (M1 review #57).
  const engineNote = job?.message && !(unreadable > 0 && /mục không đọc được khi quét/.test(job.message)) ? job.message : null
  // Engine chưa xong bước/tệp đầu tiên: thanh chạy liên tục thay vì đứng ở "0 / N" hàng chục giây.
  const firstStep = state === 'structure' && !job?.files_done && (job?.files_total ?? 0) > 0
  const structureNote = state === 'structure' ? job?.message || null : null
  const nodes = Number(job?.result?.nodes ?? NaN)
  const edges = Number(job?.result?.edges ?? NaN)
  const summary = completed && Number.isFinite(nodes) && Number.isFinite(edges)
    ? tr('Đồ thị có {nodes} nút và {edges} quan hệ.', { nodes: formatNumber(nodes), edges: formatNumber(edges), nodeCount: nodes, edgeCount: edges }) : null
  if (hidden) return null

  return (
    <main className="screen task-screen welcome-page indexing-wu">
      <div className="welcome">
      <header className="welcome-head">
        <span className="welcome-icon" data-done={completed || undefined} data-running={running || preparing || undefined}><Icon name={completed ? 'check' : 'refresh'} size={22} /></span>
        <div><h1>{title}</h1><p className="mono" title={project.path}>{subdir ? vi.large.subdir(subdir) : project.path}</p></div>
      </header>
      <section className="task-panel welcome-section" aria-label={tr('Tiến độ lập chỉ mục')} aria-busy={running || preparing}>
        <h2 className="welcome-section-title" aria-hidden="true">{tr('Tiến độ')}</h2>
        {!job && !error && <p role="status" className="muted">{vi.indexing.preparing}</p>}
        {(preparing || job && (running || completed)) && <>
          <Bar label={vi.indexing.phase1} value={phase1Done ? job?.files_total : job?.files_done}
            max={job?.files_total} pending={preparing || firstStep}
            hint={preparing ? vi.indexing.preparingFiles : firstStep ? tr('Đang phân tích những tệp đầu tiên…')
              : job?.files_total === 0 ? tr('Không có tệp phù hợp') : undefined} />
          {/* Ô ghi chú luôn chiếm chỗ khi đang chạy: câu dài/ngắn hay có/không không làm thẻ nhảy. */}
          {(running || preparing) && (
            <p role="status" className="phase-note" title={structureNote ?? undefined}>{structureNote}</p>
          )}
          {phase1Done ? (
            <Bar label={vi.indexing.phase2} value={completed ? 1 : undefined} max={1}
              pending={!completed} hint={completed ? vi.indexing.done : vi.indexing.phase2Hint} />
          ) : <div className="phase-head phase-next"><span>{vi.indexing.phase2}</span><span>{tr('Đang chờ')}</span></div>}
        </>}
        {message && <p role="alert" className="inline-message error">{vi.indexing.error(message)}</p>}
        {summary && <p role="status" className="inline-message">{summary}</p>}
        {completed && engineNote && <p role="status" className="inline-message">{engineNote}</p>}
        {unreadable > 0 && (
          <p role="status" className="inline-message">{tr('{n} mục không đọc được khi quét — kiểm tra quyền đọc của các mục đó.', { n: unreadable })}</p>
        )}
        {state === 'cancelled' && <p role="status" className="muted">{tr('Bạn có thể thử lại hoặc quay về dự án.')}</p>}
        {rebuild && !completed && <p role="status" className="inline-message">{vi.indexing.existingGraph}</p>}
      </section>
      <div className="actions">
        {onBack && !running && !preparing ? (
          <button type="button" onClick={() => onBack(completed)}>{vi.indexing.back}</button>
        ) : (
          <button type="button" disabled={!running} onClick={cancel}>{vi.indexing.cancel}</button>
        )}
        {rebuild && !completed && onShowExisting ? (
          <button type="button" className="primary" onClick={onShowExisting}>{vi.indexing.openExisting}</button>
        ) : (
          <button type="button" className="primary" disabled={!completed} onClick={onExplore}>{vi.indexing.explore}</button>
        )}
        {!running && !preparing && !completed && onRetry && <button type="button" onClick={onRetry}>{tr('Thử lại')}</button>}
      </div>
      </div>
    </main>
  )
}
