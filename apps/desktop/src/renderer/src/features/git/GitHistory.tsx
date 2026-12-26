import { useEffect, useMemo, useRef, useState } from 'react'
import type { GitCommit, GitFileChange } from '@nexgraph/contracts/api'
import { FileTypeIcon } from '../../shared/ui/FileTypeIcon'
import { Icon } from '../../shared/ui/icons'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { assignLanes, type GraphRow } from './graph'
import { localeTag } from '../../shared/lib/locale'
import { tr } from '../../i18n/strings'

interface Props {
  projectId: string
  onOpenDiff: (file: string, staged: boolean, rev?: string, from?: string) => void
}

type HistoryState = { projectId: string; graph: boolean; commits: GitCommit[] | null; error: Message | null }
type FilesState = { projectId: string; sha: string; files: GitFileChange[] | null; error: Message | null }

const MAX_GRAPH_WIDTH = 72
type GraphLayout = { width: number; laneX: (lane: number) => number; nodeRadius: number }
function computeGraphLayout(maxLanes: number): GraphLayout {
  if (maxLanes <= 1) return { width: 18, laneX: () => 9, nodeRadius: 3.5 }
  const pad = 7
  const naturalWidth = (maxLanes - 1) * 14 + pad * 2
  if (naturalWidth <= MAX_GRAPH_WIDTH) {
    return { width: naturalWidth, laneX: (lane) => pad + lane * 14, nodeRadius: 3.5 }
  }
  const step = (MAX_GRAPH_WIDTH - pad * 2) / (maxLanes - 1)
  return {
    width: MAX_GRAPH_WIDTH,
    laneX: (lane) => pad + lane * step,
    nodeRadius: step < 8 ? 2.6 : 3.2
  }
}
const relativeFormats = new Map<string, Intl.RelativeTimeFormat>()
const relativeTime = (): Intl.RelativeTimeFormat => {
  const tag = localeTag()
  let format = relativeFormats.get(tag)
  if (!format) { format = new Intl.RelativeTimeFormat(tag, { numeric: 'auto' }); relativeFormats.set(tag, format) }
  return format
}
const statusLabels = (): Record<string, string> => ({ A: tr('Thêm mới'), M: tr('Đã sửa'), D: tr('Đã xoá'), R: tr('Đổi tên'), C: tr('Sao chép'), T: tr('Đổi loại') })

function timeAgo(time: number): string {
  const seconds = time - Date.now() / 1000
  const spans: [number, Intl.RelativeTimeFormatUnit][] = [
    [31536000, 'year'], [2592000, 'month'], [604800, 'week'], [86400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']
  ]
  const [size, unit] = spans.find(([n]) => Math.abs(seconds) >= n) ?? spans[spans.length - 1]
  return relativeTime().format(Math.round(seconds / size), unit)
}

function HistoryGraph({ row, layout }: { row: GraphRow; layout: GraphLayout }) {
  const { width, laneX, nodeRadius } = layout
  const x = laneX(row.lane)
  const ref = useRef<SVGSVGElement>(null)
  // Hàng commit cao khác nhau (có/thiếu dòng refs) nên SVG phải theo chiều cao thật của hàng,
  // nếu không đường lane đứt tại biên giữa các hàng — đo hàng cha (flex stretch) bằng ResizeObserver.
  const [height, setHeight] = useState(44)
  useEffect(() => {
    const holder = ref.current?.parentElement
    if (!holder) return
    const update = () => setHeight(Math.max(44, Math.round(holder.getBoundingClientRect().height)))
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(holder)
    return () => observer.disconnect()
  }, [])
  const mid = height / 2
  const bend = mid + (height - mid) / 2
  return (
    <svg ref={ref} className="git-history-graph" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" style={{ flex: 'none' }}>
      {row.through.map(({ from, to }) => (
        <path key={`${from}:${to}`} className={`git-history-lane git-history-lane-${from % 6}`} fill="none" stroke="currentColor" strokeWidth="1.5"
          d={`M ${laneX(from)} 0 C ${laneX(from)} ${mid} ${laneX(to)} ${mid} ${laneX(to)} ${height}`} />
      ))}
      {row.incoming && <path className={`git-history-lane git-history-lane-${row.lane % 6}`} fill="none" stroke="currentColor" strokeWidth="1.5" d={`M ${x} 0 V ${mid}`} />}
      {(() => {
        const seen = new Map<number, number>()
        return row.parents.map((to) => {
          const seq = (seen.get(to) ?? 0) + 1
          seen.set(to, seq)
          return <path key={`${to}:${seq}`} className={`git-history-lane git-history-lane-${to % 6}`} fill="none" stroke="currentColor" strokeWidth="1.5"
            d={`M ${x} ${mid} C ${x} ${bend} ${laneX(to)} ${bend} ${laneX(to)} ${height}`} />
        })
      })()}
      <circle className={`git-history-node git-history-lane-${row.lane % 6}`} cx={x} cy={mid} r={nodeRadius} fill="currentColor" />
    </svg>
  )
}

export function GitHistory({ projectId, onOpenDiff }: Props) {
  const api = window.nexgraph.git
  const labels = statusLabels()
  const [graph, setGraph] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [history, setHistory] = useState<HistoryState | null>(null)
  const [open, setOpen] = useState<{ projectId: string; sha: string } | null>(null)
  const [fileState, setFileState] = useState<FilesState | null>(null)
  const expanded = open?.projectId === projectId ? open.sha : null
  const current = history?.projectId === projectId && history.graph === graph ? history : null
  const commits = current?.commits
  const rows = useMemo(() => graph && commits ? assignLanes(commits) : [], [graph, commits])
  const graphLayout = useMemo(
    () => computeGraphLayout(Math.max(1, ...rows.map((row) => row.width))),
    [rows]
  )

  useEffect(() => {
    void refresh
    if (!api) return
    let live = true
    setHistory({ projectId, graph, commits: null, error: null })
    api.history(projectId, graph).then(
      (commits) => { if (live) setHistory({ projectId, graph, commits, error: null }) },
      (error: unknown) => { if (live) setHistory({ projectId, graph, commits: null, error: errorMsg(error) }) }
    )
    return () => { live = false }
  }, [api, projectId, graph, refresh])

  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === projectId) setRefresh((n) => n + 1)
    }
    const focus = () => setRefresh((n) => n + 1)
    window.addEventListener('nexgraph:git-changed', changed)
    window.addEventListener('focus', focus)
    return () => { window.removeEventListener('nexgraph:git-changed', changed); window.removeEventListener('focus', focus) }
  }, [projectId])

  useEffect(() => {
    if (!api || !expanded) return
    let live = true
    setFileState({ projectId, sha: expanded, files: null, error: null })
    api.commitFiles(projectId, expanded).then(
      (files) => { if (live) setFileState({ projectId, sha: expanded, files, error: null }) },
      (error: unknown) => { if (live) setFileState({ projectId, sha: expanded, files: null, error: errorMsg(error) }) }
    )
    return () => { live = false }
  }, [api, projectId, expanded])

  if (!api) return <p className="git-history-empty muted">{tr('Git không dùng được ở chế độ này.')}</p>

  return (
    <div className="git-history">
      <div className="git-history-toolbar" aria-label={tr('Chế độ lịch sử')}>
        <button type="button" className="git-history-mode" aria-pressed={!graph} onClick={() => setGraph(false)}>{tr('Danh sách')}</button>
        <button type="button" className="git-history-mode" aria-pressed={graph} onClick={() => setGraph(true)}>{tr('Đồ thị')}</button>
        <button type="button" className="git-history-mode" aria-label={tr('Làm mới lịch sử')} title={tr('Làm mới')} onClick={() => setRefresh((n) => n + 1)}><Icon name="refresh" size={14} /></button>
      </div>
      {current?.error && <p className="git-history-error" role="alert">{msgText(current.error)}</p>}
      {!current?.error && !commits && <p className="git-history-empty muted" role="status">{tr('Đang tải lịch sử…')}</p>}
      {commits?.length === 0 && <p className="git-history-empty muted">{tr('Chưa có commit.')}</p>}
      {!!commits?.length && <ul className="git-history-list">
        {commits.map((commit, index) => {
          const row = rows[index]
          const isOpen = expanded === commit.sha
          const files = isOpen && fileState?.projectId === projectId && fileState.sha === commit.sha ? fileState : null
          const date = new Date(commit.time * 1000)
          return (
            <li className="git-history-entry" key={commit.sha}>
              <div className="git-history-row">
                {graph && row && <HistoryGraph row={row} layout={graphLayout} />}
                <button type="button" className="git-history-commit" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : { projectId, sha: commit.sha })}>
                  <span className="git-history-subject" title={commit.subject}>{commit.subject || tr('(Không có tiêu đề)')}</span>
                  {commit.refs && <span className="git-history-refs" title={commit.refs}>{commit.refs}</span>}
                  <span className="git-history-meta" title={`${commit.sha.slice(0, 7)} · ${commit.author}`}>{commit.sha.slice(0, 7)} · {commit.author} · <time dateTime={Number.isFinite(date.getTime()) ? date.toISOString() : undefined}>{timeAgo(commit.time)}</time></span>
                </button>
              </div>
              {isOpen && <div className="git-history-expanded" style={{ position: 'relative', paddingLeft: graph ? graphLayout.width : undefined }}>
                {graph && row && <svg className="git-history-continuation" width={graphLayout.width} height="100%" aria-hidden="true"
                  style={{ position: 'absolute', left: 0, top: 0, pointerEvents: 'none' }}>
                  {Array.from({ length: row.outgoing }, (_, lane) => lane).map((lane) => <line key={`lane-${lane}`} className={`git-history-lane git-history-lane-${lane % 6}`}
                    x1={graphLayout.laneX(lane)} x2={graphLayout.laneX(lane)} y1="0" y2="100%" stroke="currentColor" strokeWidth="1.5" />)}
                </svg>}
                {files?.error && <p className="git-history-error" role="alert">{msgText(files.error)}</p>}
                {!files?.error && !files?.files && <p className="git-history-empty muted" role="status">{tr('Đang tải tệp…')}</p>}
                {files?.files?.length === 0 && <p className="git-history-empty muted">{tr('Không có tệp thay đổi trong dự án.')}</p>}
                {!!files?.files?.length && <ul className="git-history-files">
                  {files.files.map((file) => <li key={file.path}>
                    <button type="button" className="git-history-file" title={file.from ? `${file.from} → ${file.path}` : file.path}
                      onClick={() => onOpenDiff(file.path, false, commit.sha, file.from)}>
                      <FileTypeIcon name={file.path} size={14} />
                      <span className="git-history-file-path">{file.path}</span>
                      <span className="git-history-file-status" data-status={file.status} aria-label={labels[file.status] ?? file.status}>{file.status}</span>
                    </button>
                  </li>)}
                </ul>}
              </div>}
            </li>
          )
        })}
      </ul>}
    </div>
  )
}
