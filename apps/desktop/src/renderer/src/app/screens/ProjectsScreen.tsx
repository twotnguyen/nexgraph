import { useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from 'react'
import type { EngineStatus } from '@nexgraph/contracts/engine-status'
import type { GlobalMember, ProjectSummary } from '@nexgraph/contracts/graph-types'
import { Icon, Logo } from '../../shared/ui/icons'
import { Toast } from '../../shared/ui/Toast'
import { waitJob } from '../../shared/lib/waitJob'
import { vi, tr } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { errorMsg } from '../../shared/lib/errorText'
import { shortPath } from '../../shared/lib/formatPath'
import { bindingFor, formatKey } from '../../shared/lib/commands'
import { fuzzyFilter } from '../../shared/lib/fuzzy'
import { EngineReadinessCard, SystemReadinessBar } from './projects/SystemReadinessBar'
import { ProjectCard } from './projects/ProjectCard'
import { ProjectsEmptyGuide } from './projects/ProjectsEmptyGuide'
import './welcome.css'
import './projects.css'

type ProjectFilter = 'all' | 'indexed' | 'unindexed'
type ProjectSort = 'recent' | 'name'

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
  const [cloneStatus, setCloneStatus] = useState<Message | null>(null)
  const cloneJob = useRef<string | null>(null)
  const [members, setMembers] = useState<GlobalMember[]>([])
  const [picked, setPicked] = useState<string[]>([])
  const [membersVersion, setMembersVersion] = useState(0)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ProjectFilter>('all')
  const [sortBy, setSortBy] = useState<ProjectSort>('recent')
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const operation = useRef(false)
  const mounted = useRef(false)
  const openButton = useRef<HTMLButtonElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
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

  // Ctrl/Cmd+F tập trung vào ô tìm dự án khi đang có danh sách dự án gần đây.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        if (!searchInput.current || removing) return
        event.preventDefault()
        searchInput.current.focus()
        searchInput.current.select()
      }
    }
    const onBlur = () => {
      dragDepth.current = 0
      setDragging(false)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', onBlur)
    }
  }, [removing])

  function changeMembership(action: () => Promise<unknown>) {
    setError(null)
    void action().then(() => { if (mounted.current) setMembersVersion((v) => v + 1) },
      (err) => { if (mounted.current) setError(openError(err)) })
  }

  const memberIds = useMemo(() => new Set(members.map((m) => m.project_id)), [members])
  const indexedCount = useMemo(() => recent.filter((p) => p.last_indexed_at != null).length, [recent])
  const unindexedCount = recent.length - indexedCount

  const visibleProjects = useMemo(() => {
    const byStatus = filter === 'all'
      ? recent
      : filter === 'indexed'
        ? recent.filter((p) => p.last_indexed_at != null)
        : recent.filter((p) => p.last_indexed_at == null)
    const matched = query.trim()
      ? fuzzyFilter(byStatus, query, (p) => `${p.name} ${p.path}`).map((entry) => entry.item)
      : [...byStatus]
    if (sortBy === 'name') {
      matched.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    }
    return matched
  }, [recent, filter, query, sortBy])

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

  function cloneFromUrl(url: string) {
    void run('clone', async () => {
      setCloneStatus(msg('Đang tải mã nguồn…'))
      try {
        const { jobId } = await window.nexgraph.sources.clone(url.trim())
        cloneJob.current = jobId
        const job = await waitJob(jobId, (j) => { if (mounted.current && j.message) setCloneStatus(j.message) })
        if (!mounted.current) return
        setCloneUrl(null)
        onOpened(job.result?.project as ProjectSummary)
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

  const actionsDisabled = !engineReady || pending !== null

  return (
    <main
      className="screen projects-page projects-wu projects-hub"
      data-dragging={dragging ? 'true' : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <header className="hub-hero">
        <div className="hub-hero-brand">
          <Logo size={40} />
          <div className="hub-hero-copy">
            <h1>{recent.length ? tr('Chào mừng trở lại NexGraph') : tr('Chào mừng đến NexGraph')}</h1>
            <p>{tr('Biến mã nguồn thành đồ thị để khám phá kiến trúc, luồng và vùng ảnh hưởng')}</p>
          </div>
        </div>
        <SystemReadinessBar
          engineReady={engineReady}
          engineStatus={engineStatus}
          onOpenSettings={onOpenSettings}
        />
      </header>

      <div className="hub-body">
        <aside className="hub-rail">
          <section className="hub-card hub-section" aria-labelledby="start-heading">
            <h2 id="start-heading" className="hub-section-title">{tr('Bắt đầu')}</h2>

            <div className="hub-drop-card">
              <button
                ref={openButton}
                type="button"
                className="welcome-row hub-open-primary"
                disabled={actionsDisabled}
                onClick={() => open()}
              >
                <Icon name="folder" size={16} />
                <span>{pending === 'open' ? tr('Đang mở…') : vi.projects.open}</span>
                {bindingFor('folder.open') && <kbd className="welcome-kbd" aria-hidden="true">{formatKey(bindingFor('folder.open'))}</kbd>}
              </button>
              <p className="hub-drop-hint muted">{tr('Hoặc kéo & thả thư mục mã nguồn vào cửa sổ này')}</p>
            </div>

            <div className="hub-quick-actions">
              <button
                type="button"
                className="welcome-row hub-action-row"
                disabled={actionsDisabled}
                onClick={() => setCloneUrl((v) => v ?? '')}
              >
                <Icon name="download" size={14} />
                <span>{vi.sources.cloneOpen}</span>
              </button>
              {onOpenSettings && (
                <button type="button" className="welcome-row hub-action-row" onClick={onOpenSettings}>
                  <Icon name="sliders" size={14} />
                  <span>{vi.projects.settings}</span>
                  {bindingFor('settings.open') && <kbd className="welcome-kbd" aria-hidden="true">{formatKey(bindingFor('settings.open'))}</kbd>}
                </button>
              )}
            </div>

            {cloneUrl !== null && (
              <form className="projects-clone" onSubmit={(e) => { e.preventDefault(); cloneFromUrl(cloneUrl) }}>
                <label>{vi.sources.cloneLabel}
                  <input type="url" value={cloneUrl} placeholder={vi.sources.clonePlaceholder} disabled={pending === 'clone'}
                    onChange={(e) => setCloneUrl(e.target.value)} autoFocus />
                </label>
                <p className="muted">{cloneStatus ? msgText(cloneStatus) : vi.sources.cloneHint}</p>
                <div className="row">
                  <button type="submit" className="primary" disabled={actionsDisabled || !cloneUrl.trim()}>{vi.sources.cloneSubmit}</button>
                  {pending === 'clone'
                    ? <button type="button" onClick={() => { if (cloneJob.current) void window.nexgraph.index.cancel(cloneJob.current) }}>{vi.sources.cancel}</button>
                    : <button type="button" onClick={() => setCloneUrl(null)}>{vi.sources.close}</button>}
                </div>
              </form>
            )}
          </section>

          <EngineReadinessCard
            engineReady={engineReady}
            engineStatus={engineStatus}
            onRestartEngine={onRestartEngine}
          />

          {error && <p role="alert" className="inline-message error hub-inline-alert">{msgText(error)}</p>}
          {notice && <Toast message={msgText(notice)} onDismiss={() => setNotice(null)} />}

          <section className="hub-card hub-section hub-capabilities" aria-labelledby="capabilities-heading">
            <h2 id="capabilities-heading" className="hub-section-title">{tr('Khám phá nhanh')}</h2>
            <ul className="hub-cap-list">
              <li className="hub-cap-item">
                <span className="hub-cap-icon" data-tone="blue"><Icon name="arch" size={15} /></span>
                <div>
                  <strong>{tr('Kiến trúc & phụ thuộc')}</strong>
                  <p className="muted">{tr('Phân cụm khối, phát hiện vòng import và xem vùng ảnh hưởng.')}</p>
                </div>
              </li>
              <li className="hub-cap-item">
                <span className="hub-cap-icon" data-tone="magenta"><Icon name="flows" size={15} /></span>
                <div>
                  <strong>{tr('Luồng thực thi')}</strong>
                  <p className="muted">{tr('Theo dõi chuỗi lời gọi từ điểm vào qua từng tệp mã nguồn.')}</p>
                </div>
              </li>
              <li className="hub-cap-item">
                <span className="hub-cap-icon" data-tone="teal"><Icon name="graph" size={15} /></span>
                <div>
                  <strong>{tr('Đồ thị liên repo')}</strong>
                  <p className="muted">{tr('Gộp nhiều dự án vào Graph chung để tra cứu liên kết chéo.')}</p>
                </div>
              </li>
              <li className="hub-cap-item">
                <span className="hub-cap-icon" data-tone="violet"><Icon name="spark" size={15} /></span>
                <div>
                  <strong>{tr('Trợ lý AI Nex')}</strong>
                  <p className="muted">{tr('Hỏi, lập kế hoạch và đề xuất sửa mã với bản duyệt diff.')}</p>
                </div>
              </li>
            </ul>
          </section>
        </aside>

        <div className="hub-main">
          <section className="hub-card hub-section hub-recent-panel" aria-labelledby="recent-heading" aria-busy={engineReady && loading}>
            <div className="hub-section-header">
              <h2 id="recent-heading" className="hub-section-title">{vi.projects.recent}</h2>
              {recent.length > 0 && <span className="hub-count-pill">{recent.length}</span>}
            </div>

            {recent.length > 0 && (
              <div className="hub-toolbar">
                <div className="hub-search-wrap">
                  <Icon name="search" size={14} />
                  <input
                    ref={searchInput}
                    type="search"
                    className="hub-search-input"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    aria-label={tr('Tìm dự án')}
                    placeholder={tr('Tìm dự án theo tên hoặc đường dẫn…')}
                  />
                  {query ? (
                    <button
                      type="button"
                      className="icon-button hub-search-clear"
                      aria-label={tr('Xóa tìm kiếm')}
                      onClick={() => { setQuery(''); searchInput.current?.focus() }}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  ) : (
                    <kbd className="welcome-kbd hub-search-kbd" aria-hidden="true">{formatKey('mod+f')}</kbd>
                  )}
                </div>

                <div className="hub-toolbar-controls">
                  <div className="hub-filter-group" role="group" aria-label={tr('Lọc dự án theo trạng thái')}>
                    <button
                      type="button"
                      className={`hub-filter-pill${filter === 'all' ? ' is-active' : ''}`}
                      aria-pressed={filter === 'all'}
                      onClick={() => setFilter('all')}
                    >
                      <span>{tr('Tất cả')}</span>
                      <span className="hub-pill-count">{recent.length}</span>
                    </button>
                    <button
                      type="button"
                      className={`hub-filter-pill${filter === 'indexed' ? ' is-active' : ''}`}
                      aria-pressed={filter === 'indexed'}
                      onClick={() => setFilter('indexed')}
                    >
                      <span>{tr('Đã index')}</span>
                      <span className="hub-pill-count">{indexedCount}</span>
                    </button>
                    <button
                      type="button"
                      className={`hub-filter-pill${filter === 'unindexed' ? ' is-active' : ''}`}
                      aria-pressed={filter === 'unindexed'}
                      onClick={() => setFilter('unindexed')}
                    >
                      <span>{tr('Chưa index')}</span>
                      <span className="hub-pill-count">{unindexedCount}</span>
                    </button>
                  </div>

                  <select
                    className="hub-sort-select"
                    aria-label={tr('Sắp xếp dự án')}
                    value={sortBy}
                    onChange={(e) => setSortBy(e.target.value as ProjectSort)}
                  >
                    <option value="recent">{tr('Gần đây')}</option>
                    <option value="name">{tr('Tên A–Z')}</option>
                  </select>
                </div>
              </div>
            )}

            {engineReady && loading && (
              <div className="panel-empty hub-loading">
                <div className="skeleton-line" />
                <div className="skeleton-line short" />
              </div>
            )}

            {listError && (
              <div className="panel-empty hub-list-error">
                <p role="alert" className="error">{msgText(listError)}</p>
                <button type="button" disabled={pending !== null} onClick={() => setRefresh((v) => v + 1)}>
                  {tr('Tải lại danh sách')}
                </button>
              </div>
            )}

            {recent.length === 0 && !listError && !(engineReady && loading) && (
              <ProjectsEmptyGuide disabled={actionsDisabled} onOpenFolder={() => open()} />
            )}

            {recent.length > 0 && visibleProjects.length === 0 && (
              <div className="hub-no-match">
                <p className="muted">{tr('Không tìm thấy dự án nào khớp bộ lọc.')}</p>
                <button type="button" onClick={() => { setQuery(''); setFilter('all') }}>
                  {tr('Đặt lại bộ lọc')}
                </button>
              </div>
            )}

            {visibleProjects.length > 0 && (
              <ul className="recent project-grid">
                {visibleProjects.map((project) => (
                  <ProjectCard
                    key={project.project_id}
                    project={project}
                    isGlobalMember={memberIds.has(project.project_id)}
                    disabled={actionsDisabled}
                    removeDisabled={!engineReady || loading || pending !== null}
                    onOpen={() => open(project.path)}
                    onAddGlobal={() => changeMembership(() => window.nexgraph.globalGraph.add(project.project_id))}
                    onRequestRemove={() => setRemoving(project)}
                  />
                ))}
              </ul>
            )}
          </section>

          <section className="hub-card hub-section hub-global-panel" aria-labelledby="global-heading">
            <div className="hub-section-header">
              <h2 id="global-heading" className="hub-section-title">{vi.globalGraph.title}</h2>
              {picked.length > 0 && <span className="hub-picked-badge">{tr('{n} đã chọn', { n: picked.length })}</span>}
            </div>
            <div className="welcome-global-bar">
              <p className="muted">{members.length ? vi.globalGraph.hint : vi.globalGraph.empty}</p>
              <button
                type="button"
                className="primary"
                disabled={!engineReady || picked.length < 2 || !onOpenGlobal}
                title={vi.globalGraph.viewHint}
                onClick={() => onOpenGlobal?.(picked)}
              >
                <Icon name="graph" size={14} /> {vi.globalGraph.view}
              </button>
            </div>
            {members.length > 0 && (
              <ul className="recent global-member-list">
                {members.map((m) => {
                  const name = m.name ?? m.project_id
                  return (
                    <li key={m.project_id}>
                      <label className="welcome-row recent-open global-member">
                        <input
                          type="checkbox"
                          aria-label={m.available ? name : `${name}: ${vi.globalGraph.unavailable}`}
                          disabled={!m.available}
                          checked={picked.includes(m.project_id)}
                          onChange={(e) => setPicked((ids) => e.target.checked ? [...ids, m.project_id] : ids.filter((id) => id !== m.project_id))}
                        />
                        <span className="recent-identity">
                          <b>{name}</b>
                          {!m.available ? (
                            <span className="muted">{vi.globalGraph.unavailable}</span>
                          ) : m.path && (
                            <span className="muted mono" title={m.path}>{shortPath(m.path, 58)}</span>
                          )}
                        </span>
                      </label>
                      <button
                        type="button"
                        className="icon-button recent-remove"
                        title={vi.globalGraph.removeFrom(name)}
                        aria-label={vi.globalGraph.removeFrom(name)}
                        disabled={!engineReady}
                        onClick={() => {
                          setPicked((ids) => ids.filter((id) => id !== m.project_id))
                          changeMembership(() => window.nexgraph.globalGraph.remove(m.project_id))
                        }}
                      >
                        <Icon name="close" size={16} />
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        </div>
      </div>

      {dragging && (
        <div className="hub-drop-overlay" aria-hidden="true">
          <div className="hub-drop-overlay-card">
            <Icon name="folder" size={32} />
            <strong>{tr('Thả thư mục mã nguồn vào đây để mở')}</strong>
            <p>{tr('NexGraph sẽ mở thư mục và sẵn sàng dựng đồ thị tri thức')}</p>
          </div>
        </div>
      )}

      {removing && (
        <RemoveProjectDialog
          project={removing}
          busy={pending === 'remove'}
          onCancel={() => setRemoving(null)}
          onRemove={() => remove(removing)}
        />
      )}
    </main>
  )
}
