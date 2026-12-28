import { useEffect, useRef, useState, type DragEvent as ReactDragEvent } from 'react'
import type { EngineStatus } from '@nexgraph/contracts/engine-status'
import type { GlobalMember, ProjectSummary } from '@nexgraph/contracts/graph-types'
import { Icon, Logo } from '../../shared/ui/icons'
import { Toast } from '../../shared/ui/Toast'
import { waitJob } from '../../shared/lib/waitJob'
import { formatDate } from '../../shared/lib/locale'
import { vi, tr } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { errorMsg } from '../../shared/lib/errorText'
import { shortPath } from '../../shared/lib/formatPath'
import { shortcutHint, useKeybindings } from '../../shared/lib/commands'
import './welcome.css'
import './projects.css'

interface Props {
  engineReady: boolean
  engineStatus?: EngineStatus
  onRestartEngine?: () => void
  onOpened: (p: ProjectSummary) => void
  onOpenSettings?: () => void
  /** "Xem chung" của nhóm Graph chung (W8). */
  onOpenGlobal?: (projectIds: string[]) => void
}

/** Lỗi mở dự án: vài mã có câu riêng, còn lại giữ `Message` của `errorMsg`. */
function openError(err: unknown): Message {
  const failure = err as { code?: string; message?: string } | null
  if (failure?.code === 'bad_path') return msg('Không mở được thư mục này')
  if (failure?.code === 'project_busy') return msg('Dự án đang cập nhật đồ thị. Đợi hoàn tất hoặc hủy lập chỉ mục rồi thử lại.')
  return errorMsg(err)
}

function hasDraggedFiles(event: ReactDragEvent): boolean {
  const dt = event.dataTransfer
  if (!dt) return false
  if (dt.types && Array.from(dt.types).includes('Files')) return true
  return Boolean(dt.files && dt.files.length > 0)
}

function RemoveProjectDialog({ project, busy, onCancel, onRemove }: {
  project: ProjectSummary
  busy: boolean
  onCancel: () => void
  onRemove: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = dialog.current
    if (!el || el.open) return
    if (typeof el.showModal === 'function') el.showModal()
    else el.open = true
  }, [])
  return (
    <dialog className="modal" ref={dialog} aria-labelledby="remove-project-title"
      onCancel={(e) => { e.preventDefault(); if (!busy) onCancel() }}>
      <header>
        <h2 id="remove-project-title">{tr('Gỡ dự án khỏi danh sách')}</h2>
        <button type="button" aria-label={tr('Đóng')} disabled={busy} onClick={onCancel}><Icon name="close" size={14} /></button>
      </header>
      <p><strong>{project.name}</strong> {tr('sẽ biến mất khỏi danh sách dự án gần đây. Mã nguồn và đồ thị đã lưu vẫn được giữ để mở lại sau.')}</p>
      <footer>
        <button type="button" autoFocus disabled={busy} onClick={onCancel}>{tr('Hủy')}</button>
        <button type="button" className="danger" disabled={busy} onClick={onRemove}>{busy ? tr('Đang gỡ…') : tr('Gỡ dự án')}</button>
      </footer>
    </dialog>
  )
}

export function ProjectsScreen({ engineReady, engineStatus, onRestartEngine, onOpened, onOpenSettings, onOpenGlobal }: Props) {
  const [recent, setRecent] = useState<ProjectSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [refresh, setRefresh] = useState(0)
  const [listError, setListError] = useState<Message | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)
  const [pending, setPending] = useState<'open' | 'remove' | 'clone' | null>(null)
  const [removing, setRemoving] = useState<ProjectSummary | null>(null)
  const [cloneUrl, setCloneUrl] = useState<string | null>(null)
  const [cloneBranch, setCloneBranch] = useState('')
  const [cloneStatus, setCloneStatus] = useState<Message | null>(null)
  const cloneJob = useRef<string | null>(null)
  const [members, setMembers] = useState<GlobalMember[]>([])
  const [picked, setPicked] = useState<string[]>([])
  const [membersVersion, setMembersVersion] = useState(0)
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const operation = useRef(false)
  const mounted = useRef(false)
  const openButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    mounted.current = true
    const onBlur = () => {
      dragDepth.current = 0
      setDragging(false)
    }
    window.addEventListener('blur', onBlur)
    return () => {
      mounted.current = false
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  useEffect(() => {
    void refresh
    if (!engineReady) return
    let alive = true
    setLoading(true)
    setListError(null)
    void window.nexgraph.project.list().then(
      (projects) => { if (alive) setRecent(projects) },
      (err) => { if (alive) setListError(openError(err)) }
    ).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [engineReady, refresh])

  useEffect(() => {
    void refresh
    void membersVersion
    if (!engineReady) return
    let alive = true
    void window.nexgraph.globalGraph.list().then((list) => { if (alive) setMembers(list) }, () => {})
    return () => { alive = false }
  }, [engineReady, refresh, membersVersion])

  function changeMembership(action: () => Promise<unknown>) {
    setError(null)
    void action().then(
      async (res) => {
        const jobId = (res as { jobId?: unknown } | null | undefined)?.jobId
        if (typeof jobId === 'string' && jobId) {
          await waitJob(jobId)
        }
        if (mounted.current) setMembersVersion((v) => v + 1)
      },
      (err) => { if (mounted.current) setError(openError(err)) }
    )
  }

  const memberIds = new Set(members.map((m) => m.project_id))

  async function run(kind: 'open' | 'remove' | 'clone', action: () => Promise<void>) {
    if (operation.current || !engineReady) return
    operation.current = true
    setPending(kind)
    setError(null)
    setNotice(null)
    try {
      await action()
    } catch (err) {
      if (mounted.current) setError(openError(err))
    } finally {
      operation.current = false
      if (mounted.current) setPending(null)
    }
  }

  function open(knownPath?: string) {
    void run('open', async () => {
      const path = knownPath ?? await window.nexgraph.project.pickFolder()
      if (!path || !mounted.current) return
      const project = await window.nexgraph.project.open(path)
      if (mounted.current) onOpened(project)
    })
  }

  function openDroppedFile(file: File) {
    void run('open', async () => {
      const api = window.nexgraph.project
      if (typeof api.openDropped === 'function') {
        const opened = await api.openDropped(file)
        if (opened && mounted.current) onOpened(opened)
        return
      }
      const droppedPath = typeof api.pathForFile === 'function' ? api.pathForFile(file) : ''
      if (!droppedPath) {
        if (mounted.current) setError(msg('Không đọc được đường dẫn thư mục được kéo thả.'))
        return
      }
      const opened = await api.open(droppedPath)
      if (mounted.current) onOpened(opened)
    })
  }

  function cloneFromUrl(url: string, branch = '') {
    void run('clone', async () => {
      setCloneStatus(msg('Đang tải mã nguồn…'))
      try {
        const trimmedBranch = branch.trim()
        const { jobId } = trimmedBranch
          ? await window.nexgraph.sources.clone(url.trim(), { branch: trimmedBranch })
          : await window.nexgraph.sources.clone(url.trim())
        cloneJob.current = jobId
        const job = await waitJob(jobId, (j) => { if (mounted.current && j.message) setCloneStatus(j.message) })
        if (!mounted.current) return
        const opened = job.result?.project as ProjectSummary | undefined
        if (!opened) {
          setError(msg('Tải mã nguồn hoàn tất nhưng không nhận được thông tin dự án.'))
          return
        }
        setCloneUrl(null)
        setCloneBranch('')
        onOpened(opened)
      } finally {
        cloneJob.current = null
        if (mounted.current) setCloneStatus(null)
      }
    })
  }

  function remove(project: ProjectSummary) {
    void run('remove', async () => {
      try {
        await window.nexgraph.project.remove(project.project_id)
      } finally {
        if (mounted.current) setRemoving(null)
      }
      if (!mounted.current) return
      setRecent((projects) => projects.filter((item) => item.project_id !== project.project_id))
      setMembers((list) => list.filter((m) => m.project_id !== project.project_id))
      setPicked((ids) => ids.filter((id) => id !== project.project_id))
      setNotice(msg('Đã gỡ {name} khỏi danh sách gần đây.', { name: project.name }))
      window.requestAnimationFrame(() => openButton.current?.focus())
    })
  }

  function handleDragEnter(event: ReactDragEvent<HTMLElement>) {
    if (!hasDraggedFiles(event)) return
    event.preventDefault()
    dragDepth.current += 1
    setDragging(true)
  }

  function handleDragOver(event: ReactDragEvent<HTMLElement>) {
    if (!hasDraggedFiles(event)) return
    event.preventDefault()
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = engineReady && pending === null ? 'copy' : 'none'
    }
    if (!dragging) setDragging(true)
  }

  function handleDragLeave(event: ReactDragEvent<HTMLElement>) {
    if (!hasDraggedFiles(event)) return
    event.preventDefault()
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDragging(false)
  }

  function handleDrop(event: ReactDragEvent<HTMLElement>) {
    event.preventDefault()
    dragDepth.current = 0
    setDragging(false)
    const file = event.dataTransfer?.files?.[0]
    if (!file) return
    openDroppedFile(file)
  }

  useKeybindings()
  const openFolderShortcut = shortcutHint('folder.open')
  const openSettingsShortcut = shortcutHint('settings.open')
  return (
    <main
      className="screen projects-page welcome-page projects-wu"
      data-dragging={dragging ? 'true' : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="welcome">
        <header className="welcome-head">
          <Logo size={54} />
          <div>
            <h1>{recent.length ? tr('Chào mừng trở lại NexGraph') : tr('Chào mừng đến NexGraph')}</h1>
            <p>{tr('Biến mã nguồn thành đồ thị để khám phá kiến trúc, luồng và vùng ảnh hưởng')}</p>
          </div>
        </header>

        <section className="welcome-section" aria-labelledby="start-heading">
          <h2 id="start-heading" className="welcome-section-title">{tr('Bắt đầu')}</h2>
          <button ref={openButton} type="button" className="welcome-row" disabled={!engineReady || pending !== null} onClick={() => open()}>
            <Icon name="folder" size={18} />
            <span>{pending === 'open' ? tr('Đang mở…') : vi.projects.open}</span>
            {openFolderShortcut && <kbd className="welcome-kbd" aria-hidden="true">{openFolderShortcut}</kbd>}
          </button>
          <button type="button" className="welcome-row" disabled={!engineReady || pending !== null} onClick={() => setCloneUrl((v) => v ?? '')}>
            <Icon name="download" size={18} />
            <span>{vi.sources.cloneOpen}</span>
          </button>
          {onOpenSettings && (
            <button type="button" className="welcome-row" onClick={onOpenSettings}>
              <Icon name="sliders" size={18} />
              <span>{vi.projects.settings}</span>
              {openSettingsShortcut && <kbd className="welcome-kbd" aria-hidden="true">{openSettingsShortcut}</kbd>}
            </button>
          )}
          {cloneUrl !== null && (
            <form className="projects-clone" onSubmit={(e) => { e.preventDefault(); cloneFromUrl(cloneUrl, cloneBranch) }}>
              <label>{vi.sources.cloneLabel}
                <input type="url" value={cloneUrl} placeholder={vi.sources.clonePlaceholder} disabled={pending === 'clone'}
                  onChange={(e) => setCloneUrl(e.target.value)} autoFocus />
              </label>
              <label>{tr('Nhánh (tuỳ chọn)')}
                <input type="text" value={cloneBranch} placeholder="main" disabled={pending === 'clone'}
                  onChange={(e) => setCloneBranch(e.target.value)} />
              </label>
              <p className="muted">{cloneStatus ? msgText(cloneStatus) : vi.sources.cloneHint}</p>
              <div className="row">
                <button type="submit" className="primary" disabled={!engineReady || pending !== null || !cloneUrl.trim()}>{vi.sources.cloneSubmit}</button>
                {pending === 'clone'
                  ? <button type="button" onClick={() => { if (cloneJob.current) void window.nexgraph.index.cancel(cloneJob.current).catch(() => {}) }}>{vi.sources.cancel}</button>
                  : <button type="button" onClick={() => { setCloneUrl(null); setCloneBranch('') }}>{vi.sources.close}</button>}
              </div>
            </form>
          )}
        </section>

        {!engineReady && engineStatus?.state !== 'error' && <p role="status" className="inline-message">{vi.projects.engineWaiting}</p>}
        {engineStatus?.state === 'error' && (
          <div role="alert" className="inline-message error projects-engine-alert">
            <div className="projects-engine-alert-copy">
              <strong>{tr('Engine gặp lỗi khi khởi động')}</strong>
              {engineStatus.message && <span>{engineStatus.message}</span>}
            </div>
            {onRestartEngine && (
              <button type="button" onClick={onRestartEngine}>{tr('Khởi động lại engine')}</button>
            )}
          </div>
        )}
        {error && <p role="alert" className="inline-message error">{msgText(error)}</p>}
        {notice && <Toast message={msgText(notice)} onDismiss={() => setNotice(null)} />}

        <section className="welcome-section" aria-labelledby="recent-heading" aria-busy={engineReady && loading}>
          <h2 id="recent-heading" className="welcome-section-title">{vi.projects.recent}</h2>
          {engineReady && loading && <div className="panel-empty"><div className="skeleton-line" /><div className="skeleton-line short" /></div>}
          {listError && (
            <div className="panel-empty"><p role="alert" className="error">{msgText(listError)}</p>
              <button type="button" disabled={pending !== null} onClick={() => setRefresh((v) => v + 1)}>{tr('Tải lại danh sách')}</button>
            </div>
          )}
          {recent.length === 0 && !listError && !(engineReady && loading) && <p className="panel-empty muted">{vi.projects.noRecent}</p>}
          {recent.length > 0 && (
            <ul className="recent">
              {recent.map((project) => {
                const date = project.last_indexed_at != null ? new Date(project.last_indexed_at * 1000) : null
                return (
                  <li className="projects-recent-row" key={project.project_id}>
                    <button className="welcome-row recent-open" type="button" disabled={!engineReady || pending !== null} onClick={() => open(project.path)} title={project.path}>
                      <span className={`recent-dot${date ? ' is-indexed' : ''}`} aria-hidden="true" />
                      <Icon name="folder" size={18} />
                      <span className="recent-identity"><b>{project.name}</b><span className="muted mono">{shortPath(project.path, 54)}</span></span>
                      <span className="projects-recent-date">
                        {date ? <time dateTime={date.toISOString()}>{formatDate(date, { dateStyle: 'medium' })}</time> : tr('Chưa lập chỉ mục')}
                      </span>
                      {project.last_index_error && (
                        <span className="projects-recent-warn muted small" role="status" title={project.last_index_error}>
                          {vi.projects.indexError}
                        </span>
                      )}
                    </button>
                    <span className="recent-row-actions">
                      {!memberIds.has(project.project_id) ? (
                        <button type="button" className="icon-button recent-remove recent-join" title={vi.globalGraph.addTo(project.name)}
                          aria-label={vi.globalGraph.addTo(project.name)} disabled={!engineReady || pending !== null}
                          onClick={() => changeMembership(() => window.nexgraph.globalGraph.add(project.project_id))}><Icon name="graph" size={17} /></button>
                      ) : (
                        <span className="recent-joined-slot" title={tr('Đã có trong Graph chung')} aria-hidden="true">✓</span>
                      )}
                      <button type="button" className="icon-button recent-remove recent-delete" title={tr('Gỡ khỏi danh sách')}
                        aria-label={tr('Gỡ {name} khỏi danh sách', { name: project.name })} disabled={!engineReady || loading || pending !== null}
                        onClick={() => setRemoving(project)}><Icon name="close" size={17} /></button>
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <section className="welcome-section" aria-labelledby="global-heading">
          <h2 id="global-heading" className="welcome-section-title">{vi.globalGraph.title}</h2>
          <div className="welcome-global-bar">
            <p className="muted">{members.length ? vi.globalGraph.hint : vi.globalGraph.empty}</p>
            <button type="button" className="primary" disabled={!engineReady || picked.length < 2 || !onOpenGlobal}
              title={vi.globalGraph.viewHint} onClick={() => onOpenGlobal?.(picked)}>
              <Icon name="graph" size={16} /> {vi.globalGraph.view}
            </button>
          </div>
          {members.length > 0 && (
            <ul className="recent">
              {members.map((m) => {
                const name = m.name ?? m.project_id
                return (
                  <li key={m.project_id}>
                    <label className="welcome-row recent-open global-member">
                      <input type="checkbox" aria-label={m.available ? name : `${name}: ${vi.globalGraph.unavailable}`} disabled={!m.available} checked={picked.includes(m.project_id)}
                        onChange={(e) => setPicked((ids) => e.target.checked ? [...ids, m.project_id] : ids.filter((id) => id !== m.project_id))} />
                      <span className="recent-identity"><b>{name}</b>
                        {!m.available ? <span className="muted">{vi.globalGraph.unavailable}</span>
                          : m.path && <span className="muted mono" title={m.path}>{shortPath(m.path, 54)}</span>}
                      </span>
                    </label>
                    <button type="button" className="icon-button recent-remove" title={vi.globalGraph.removeFrom(name)}
                      aria-label={vi.globalGraph.removeFrom(name)} disabled={!engineReady}
                      onClick={() => {
                        setPicked((ids) => ids.filter((id) => id !== m.project_id))
                        changeMembership(() => window.nexgraph.globalGraph.remove(m.project_id))
                      }}><Icon name="close" size={17} /></button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>

      {dragging && (
        <div className="projects-drop-overlay" aria-hidden="true">
          <div className="projects-drop-overlay-card">
            <Icon name="folder" size={36} />
            <strong>{tr('Thả thư mục mã nguồn vào đây để mở')}</strong>
            <p>{tr('NexGraph sẽ mở thư mục và sẵn sàng dựng đồ thị tri thức')}</p>
          </div>
        </div>
      )}

      {removing && <RemoveProjectDialog project={removing} busy={pending === 'remove'} onCancel={() => setRemoving(null)}
        onRemove={() => remove(removing)} />}
    </main>
  )
}
