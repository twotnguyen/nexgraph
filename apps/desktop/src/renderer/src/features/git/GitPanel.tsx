import { Fragment, useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { GitFileChange, GitStatus } from '@nexgraph/contracts/api'
import { consentTargetForSettings, sameConsentTarget } from '@nexgraph/contracts/agent-types'
import { errorMsg } from '../../shared/lib/errorText'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { FileTypeIcon } from '../../shared/ui/FileTypeIcon'
import { Icon } from '../../shared/ui/icons'
import { PopoverMenu } from '../../shared/ui/PopoverMenu'
import { confirmAction, runConfirmed } from '../../shared/ui/ConfirmDialog'
import { BranchPicker } from './BranchPicker'
import { GitHistory } from './GitHistory'
import { StashSection } from './StashSection'
import { tr } from '../../i18n/strings'
import { formatKey, useCommand } from '../../shared/lib/commands'
import { getActiveEditor } from '../editor/activeEditor'
import './git-panel.css'

const statusLabels = (): Record<string, string> => ({ M: tr('Đã sửa'), A: tr('Thêm mới'), D: tr('Đã xoá'), R: tr('Đổi tên'), C: tr('Sao chép'), U: tr('Xung đột'), '?': tr('Chưa theo dõi') })

function extractGitEventFile(event: Event): string | undefined {
  const detail = (event as CustomEvent<{ file?: string; path?: string } | string | null>).detail
  if (typeof detail === 'string') return detail || undefined
  return detail?.file ?? detail?.path ?? undefined
}

type GitRow = { change: GitFileChange; staged: boolean; conflict: boolean }

type GitView = { layout: 'list' | 'tree'; sort: 'path' | 'name'; group: 'none' | 'status' | 'directory' }
const defaultView: GitView = { layout: 'tree', sort: 'path', group: 'status' }
const viewKey = (projectId: string) => `nexgraph.git.view:${projectId}`
const draftKey = (projectId: string) => `nexgraph.git.draft:${projectId}`
const readView = (key: string): GitView => {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<GitView> | null
    if (!saved) return defaultView
    return {
      layout: saved.layout === 'list' ? 'list' : 'tree',
      sort: saved.sort === 'name' ? 'name' : 'path',
      group: saved.group === 'none' || saved.group === 'directory' ? saved.group : 'status'
    }
  } catch { return defaultView }
}
const writeView = (key: string, view: GitView) => { try { localStorage.setItem(key, JSON.stringify(view)) } catch { /* storage unavailable */ } }
const readDraft = (key: string) => { try { return localStorage.getItem(key) ?? '' } catch { return '' } }
const writeDraft = (key: string, draft: string) => { try { draft ? localStorage.setItem(key, draft) : localStorage.removeItem(key) } catch { /* storage unavailable */ } }
type CoAuthorDraft = { enabled: boolean; value: string }
const coKey = (projectId: string) => `nexgraph.git.coauthors:${projectId}`
const defaultCo: CoAuthorDraft = { enabled: false, value: '' }
const readCo = (key: string): CoAuthorDraft => {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<CoAuthorDraft> | null
    if (!saved) return defaultCo
    return { enabled: saved.enabled === true, value: typeof saved.value === 'string' ? saved.value : '' }
  } catch { return defaultCo }
}
const writeCo = (key: string, value: CoAuthorDraft) => { try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* storage unavailable */ } }
/** Đổi dự án thì đọc lại theo khoá mới trước khi ghi, tránh ghi đè draft của dự án cũ. */
function useStored<T>(key: string, read: (key: string) => T, write: (key: string, value: T) => void) {
  const [value, setValue] = useState(() => read(key))
  const loaded = useRef(key)
  useEffect(() => {
    if (loaded.current === key) return
    loaded.current = key
    setValue(read(key))
  }, [key, read])
  useEffect(() => { if (loaded.current === key) write(key, value) }, [key, value, write])
  return [value, setValue] as const
}

interface Props {
  projectId: string
  onOpenDiff: (file: string, staged: boolean, rev?: string, from?: string) => void
  onOpenFile: (file: string) => void
  /** Có thì hiện nút mở bộ chọn worktree cạnh nút nhánh (trang chứa lo việc mở worktree làm dự án). */
  onOpenWorktrees?: () => void
}

/** Git panel: thay đổi, lịch sử và các thao tác trên nhánh hiện tại. */
export function GitPanel({ projectId, onOpenDiff, onOpenFile, onOpenWorktrees }: Props) {
  const api = window.nexgraph.git
  const labels = statusLabels()
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [tab, setTab] = useState<'changes' | 'history'>('changes')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [view, setView] = useStored(viewKey(projectId), readView, writeView)
  const [draft, setDraft] = useStored(draftKey(projectId), readDraft, writeDraft)
  const [coAuthor, setCoAuthor] = useStored(coKey(projectId), readCo, writeCo)
  const [expanded, setExpanded] = useState(false)
  const [aiEnabled, setAiEnabled] = useState(false)
  const [amend, setAmend] = useState(false)
  const [showBranches, setShowBranches] = useState(false)
  const [showStashes, setShowStashes] = useState(false)
  const [notice, setNotice] = useState<{ parts: Message[]; error?: boolean } | null>(null)
  const seq = useRef(0)

  const refresh = useCallback(async () => {
    if (!api) return
    const ticket = ++seq.current
    try {
      const next = await api.status(projectId)
      if (ticket === seq.current) setStatus(next)
    } catch (error) {
      if (ticket === seq.current) setNotice({ parts: [errorMsg(error)], error: true })
    }
  }, [api, projectId])

  useEffect(() => {
    void refresh()
    const onFocus = () => void refresh()
    const onGitChanged = (event: Event) => {
      if ((event as CustomEvent<string>).detail === projectId) void refresh()
    }
    window.addEventListener('focus', onFocus)
    window.addEventListener('nexgraph:git-changed', onGitChanged)
    const off = window.nexgraph.index.onEvent((event) => { if (event.type === 'changes_updated' && event.project_id === projectId) void refresh() })
    return () => { seq.current++; window.removeEventListener('focus', onFocus); window.removeEventListener('nexgraph:git-changed', onGitChanged); off() }
  }, [refresh, projectId])

  const changed = () => window.dispatchEvent(new CustomEvent('nexgraph:git-changed', { detail: projectId }))
  const act = async (work: () => Promise<unknown>, success?: Message) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setNotice(null)
    try {
      const result = await work()
      if (success) {
        const detail = typeof result === 'string' ? result.trim() : ''
        setNotice({ parts: detail ? [success, detail] : [success] })
      }
      changed()
    } catch (error) {
      setNotice({ parts: [errorMsg(error)], error: true })
      void refresh()
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  const stage = (files: string[]) => api && files.length && act(() => api.stage(projectId, files))
  const unstage = (files: string[]) => api && files.length && act(() => api.unstage(projectId, files))
  const allStaged = status?.staged.map((c) => c.path) ?? []
  const allUnstaged = status?.unstaged.map((c) => c.path) ?? []
  const canCommit = !!draft.trim() && !busy && !!status && !status.conflicts.length && (amend ? !!status.lastCommit && !status.lastCommit.pushed : !!status.staged.length)
  const commit = () => {
    if (!api || !canCommit) return
    const runCommit = () => void act(async () => {
      const authors = coAuthor.enabled ? coAuthor.value.split(/[\r\n;]+/).map((item) => item.trim()).filter(Boolean) : []
      const sha = await api.commit(projectId, draft.trim(), amend, authors)
      setDraft('')
      setAmend(false)
      setNotice({ parts: [msg('Đã {action} {sha}', { action: amend ? 'amend' : 'commit', sha })] })
    })
    if (amend) {
      runConfirmed({ message: tr('Amend sẽ thay commit cuối trên máy này và không tự push. Nhánh remote đã biết sẽ được kiểm tra trước khi thực hiện. Tiếp tục?'), confirmLabel: tr('Tiếp tục') }, runCommit)
      return
    }
    runCommit()
  }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); commit() }
  }
  const suggest = () => {
    if (!api || !status?.staged.length) return
    const initialDraft = draft
    const runSuggest = () => void act(async () => {
      const settings = await window.nexgraph.ai.getSettings()
      const target = consentTargetForSettings(settings)
      if (!target) throw new Error(tr('Hãy chọn model AI trong Cài đặt để viết thông điệp commit.'))
      if (!await window.nexgraph.ai.hasConsent(projectId, target)) {
        const destination = target.baseUrl ? `\n${target.baseUrl}` : ''
        if (!(await confirmAction({ message: tr('Gửi diff đã stage của dự án tới {provider} / {model}{destination} để viết thông điệp commit?', { provider: target.provider, model: settings.model, destination }), confirmLabel: tr('Đồng ý và gửi') }))) return
        const current = await window.nexgraph.ai.getSettings()
        if (!sameConsentTarget(target, consentTargetForSettings(current)) || current.model !== settings.model) throw new Error(tr('Nhà cung cấp AI đã thay đổi. Hãy thử lại.'))
        await window.nexgraph.ai.grantConsent(projectId, target)
      }
      const result = await api.suggestMessage(projectId)
      setDraft((current) => current === initialDraft ? result : current)
    })
    if (initialDraft.trim()) {
      runConfirmed({ message: tr('Viết lại thông điệp commit hiện tại bằng AI?'), confirmLabel: tr('Viết lại') }, runSuggest)
      return
    }
    runSuggest()
  }
  const remote = (op: 'fetch' | 'pull' | 'push') => {
    if (api) void act(() => api.remote(projectId, op), msg('Git {op} thành công', { op }))
  }

  const openFileDiff = (explicitFile?: string) => {
    if (!api) return
    const targetFile = explicitFile ?? getActiveEditor()?.file
    const conflictsList = status?.conflicts ?? []
    const stagedList = status?.staged ?? []
    const unstagedList = status?.unstaged ?? []
    if (targetFile) {
      const normalized = targetFile.replace(/\\/g, '/')
      const conflictHit = conflictsList.find((item) => item.path.replace(/\\/g, '/') === normalized)
      if (conflictHit) { onOpenFile(conflictHit.path); return }
      const stagedHit = stagedList.find((item) => item.path.replace(/\\/g, '/') === normalized)
      if (stagedHit) { onOpenDiff(stagedHit.path, true); return }
      const unstagedHit = unstagedList.find((item) => item.path.replace(/\\/g, '/') === normalized)
      onOpenDiff(unstagedHit ? unstagedHit.path : targetFile, false)
      return
    }
    if (stagedList[0]) { onOpenDiff(stagedList[0].path, true); return }
    if (unstagedList[0]) { onOpenDiff(unstagedList[0].path, false); return }
    if (conflictsList[0]) onOpenFile(conflictsList[0].path)
  }
  const stageTargetFile = (explicitFile?: string) => {
    const targetFile = explicitFile ?? getActiveEditor()?.file ?? status?.unstaged[0]?.path
    if (targetFile) void stage([targetFile])
  }
  const unstageTargetFile = (explicitFile?: string) => {
    const targetFile = explicitFile ?? getActiveEditor()?.file ?? status?.staged[0]?.path
    if (targetFile) void unstage([targetFile])
  }

  const gitActionsRef = useRef({
    branchSwitch: () => {},
    openFileDiff: (_file?: string) => {},
    stageFile: (_file?: string) => {},
    unstageFile: (_file?: string) => {},
    worktree: () => {}
  })
  gitActionsRef.current = {
    branchSwitch: () => { if (api) setShowBranches(true) },
    openFileDiff,
    stageFile: stageTargetFile,
    unstageFile: unstageTargetFile,
    worktree: () => { onOpenWorktrees?.() }
  }

  useCommand('git.branch_switch', () => gitActionsRef.current.branchSwitch(), !!api)
  useCommand('git.open_file_diff', () => gitActionsRef.current.openFileDiff(), !!api)
  useCommand('git.stage_file', () => gitActionsRef.current.stageFile(), !!api)
  useCommand('git.unstage_file', () => gitActionsRef.current.unstageFile(), !!api)
  useCommand('git.worktree', () => gitActionsRef.current.worktree(), !!api && !!onOpenWorktrees)

  useEffect(() => {
    const onBranchSwitch = () => gitActionsRef.current.branchSwitch()
    const onOpenFileDiff = (event: Event) => gitActionsRef.current.openFileDiff(extractGitEventFile(event))
    const onStageFile = (event: Event) => gitActionsRef.current.stageFile(extractGitEventFile(event))
    const onUnstageFile = (event: Event) => gitActionsRef.current.unstageFile(extractGitEventFile(event))
    window.addEventListener('nexgraph:git-branch-switch', onBranchSwitch)
    window.addEventListener('nexgraph:git-open-file-diff', onOpenFileDiff)
    window.addEventListener('nexgraph:git-stage-file', onStageFile)
    window.addEventListener('nexgraph:git-unstage-file', onUnstageFile)
    return () => {
      window.removeEventListener('nexgraph:git-branch-switch', onBranchSwitch)
      window.removeEventListener('nexgraph:git-open-file-diff', onOpenFileDiff)
      window.removeEventListener('nexgraph:git-stage-file', onStageFile)
      window.removeEventListener('nexgraph:git-unstage-file', onUnstageFile)
    }
  }, [])

  if (!api) return <p className="git-empty muted">{tr('Git không dùng được ở chế độ này.')}</p>
  if (status && !status.repo) return <p className="git-empty muted">{tr('Thư mục dự án không nằm trong kho Git.')}</p>

  const conflicts = status?.conflicts ?? []
  const stagedFiles = status?.staged ?? []
  const unstagedFiles = status?.unstaged ?? []
  const rowsOf = (list: GitFileChange[], staged: boolean, conflict = false): GitRow[] => list.map((change) => ({ change, staged, conflict }))
  const allRows = [...rowsOf(conflicts, false, true), ...rowsOf(stagedFiles, true), ...rowsOf(unstagedFiles, false)]
  const normPath = (p: string) => p.replace(/\\/g, '/')
  const sorted = (rows: GitRow[]) => [...rows].sort((a, b) => {
    const key = (row: GitRow) => {
      const np = normPath(row.change.path)
      return view.sort === 'name' ? np.slice(np.lastIndexOf('/') + 1) : np
    }
    return key(a).localeCompare(key(b))
  })
  const row = (change: GitFileChange, staged: boolean, conflict: boolean) => {
    const displayPath = normPath(change.path)
    const cut = displayPath.lastIndexOf('/') + 1
    const restore = () => {
      const question = change.status === '?' ? tr('Chuyển “{path}” vào Thùng rác?', { path: displayPath }) : tr('Bỏ thay đổi chưa stage của “{path}”?', { path: displayPath })
      runConfirmed({ message: question, confirmLabel: change.status === '?' ? tr('Chuyển vào Thùng rác') : tr('Bỏ thay đổi'), danger: true }, () => {
        void act(() => api.restore(projectId, change.path))
      })
    }
    return <li key={`${conflict ? 'c' : staged ? 's' : 'u'}:${change.path}`} className="git-row">
      <button type="button" className="git-file" title={change.from ? `${normPath(change.from)} → ${displayPath}` : displayPath}
        onClick={() => conflict ? onOpenFile(change.path) : onOpenDiff(change.path, staged)}>
        <FileTypeIcon name={displayPath} size={14} />
        {view.layout === 'list'
          ? <span className="git-name" data-status={change.status}>{displayPath}</span>
          : <><span className="git-name" data-status={change.status}>{displayPath.slice(cut)}</span>{cut > 0 && <span className="git-dir muted">{displayPath.slice(0, cut)}</span>}</>}
      </button>
      {(change.added != null || change.deleted != null) && (
        <span className="git-stats">
          {change.added != null && <span className="git-added">+{change.added}</span>}
          {change.deleted != null && <span className="git-deleted">−{change.deleted}</span>}
        </span>
      )}
      {!conflict && !staged && <button type="button" className="git-icon" disabled={busy} aria-label={tr('Bỏ thay đổi {path}', { path: change.path })} title={change.status === '?' ? tr('Chuyển vào Thùng rác') : tr('Bỏ thay đổi')} onClick={restore}><Icon name="trash" size={13} /></button>}
      <span className="git-status" data-status={conflict ? 'U' : change.status} title={conflict ? tr('Xung đột') : labels[change.status] ?? change.status}>{conflict ? 'U' : change.status === '?' ? 'U' : change.status}</span>
      <input type="checkbox" checked={staged} disabled={busy} aria-label={conflict ? tr('Đánh dấu {path} đã giải quyết', { path: change.path }) : staged ? tr('Bỏ stage {path}', { path: change.path }) : tr('Stage {path}', { path: change.path })}
        onChange={() => {
          const runToggle = () => { void (staged ? unstage([change.path]) : stage([change.path])) }
          if (conflict) {
            runConfirmed({ message: tr('Đánh dấu “{path}” đã giải quyết? Hãy lưu và xoá mọi dấu xung đột trước.', { path: change.path }), confirmLabel: tr('Đánh dấu đã giải quyết') }, runToggle)
            return
          }
          runToggle()
        }} />
    </li>
  }
  const section = (title: string, rows: GitRow[], bulk?: 'stage' | 'unstage') => {
    if (!rows.length) return null
    const items = sorted(rows)
    const dirOf = (p: string) => {
      const np = normPath(p)
      const slash = np.lastIndexOf('/')
      return slash >= 0 ? np.slice(0, slash) : '.'
    }
    const dirs = view.group === 'directory' ? [...new Set(items.map((r) => dirOf(r.change.path)))] : []
    return <section className="git-section" aria-label={title}>
      <header><span>{title}</span><span className="git-count">{rows.length}</span>
        {bulk && <button type="button" className="git-link" disabled={busy} onClick={() => void (bulk === 'stage' ? stage(items.map((r) => r.change.path)) : unstage(items.map((r) => r.change.path)))}>{bulk === 'stage' ? tr('Stage tất cả') : tr('Bỏ stage tất cả')}</button>}
      </header>
      {dirs.length
        ? dirs.map((dir) => <Fragment key={dir}>
            <div className="git-group">{dir}</div>
            <ul>{items.filter((r) => dirOf(r.change.path) === dir).map((r) => row(r.change, r.staged, r.conflict))}</ul>
          </Fragment>)
        : <ul>{items.map((r) => row(r.change, r.staged, r.conflict))}</ul>}
    </section>
  }
  const files = [...stagedFiles, ...unstagedFiles]
  const added = files.reduce((n, change) => n + (change.added ?? 0), 0)
  const deleted = files.reduce((n, change) => n + (change.deleted ?? 0), 0)
  const count = new Set(allRows.map((r) => r.change.path)).size
  const primaryRemote = status?.upstream ? (status.behind > 0 ? 'pull' : status.ahead > 0 ? 'push' : 'fetch') : 'push'

  return <div className="git-panel">
    <div className="git-tabs" role="tablist" aria-label="Git">
      <button type="button" role="tab" aria-selected={tab === 'changes'} onClick={() => setTab('changes')}>{tr('Tệp thay đổi')}{count ? ` (${count})` : ''}</button>
      <button type="button" role="tab" aria-selected={tab === 'history'} onClick={() => setTab('history')}>{tr('Lịch sử')}</button>
    </div>
    {tab === 'history' ? <GitHistory projectId={projectId} onOpenDiff={onOpenDiff} /> : <>
      <div className="git-toolbar">
        <span className="git-summary" aria-label={tr('Thống kê diff')}>± <span className="git-added">+{added}</span> <span className="git-deleted">−{deleted}</span></span>
        <button type="button" className="git-view-diff" disabled={busy || !allRows.length} title={tr('Xem diff tệp thay đổi đầu tiên')} onClick={() => {
          const target = allRows.find((r) => !r.conflict) ?? allRows[0]
          if (!target) return
          if (target.conflict) onOpenFile(target.change.path)
          else onOpenDiff(target.change.path, target.staged)
        }}>{tr('Xem diff')}</button>
        <PopoverMenu label={tr('Tuỳ chọn hiển thị')} trigger={<Icon name="sliders" size={13} />} buttonClass="git-icon" items={[
          { label: `${view.layout === 'list' ? '✓ ' : ''}${tr('Danh sách')}`, icon: view.layout === 'list' ? 'check' : 'report', onSelect: () => setView((v) => ({ ...v, layout: 'list' })) },
          { label: `${view.layout === 'tree' ? '✓ ' : ''}${tr('Cây thư mục')}`, icon: view.layout === 'tree' ? 'check' : 'tree', onSelect: () => setView((v) => ({ ...v, layout: 'tree' })) },
          { label: `${view.sort === 'path' ? '✓ ' : ''}${tr('Sắp xếp: Đường dẫn')}`, icon: view.sort === 'path' ? 'check' : 'folder', onSelect: () => setView((v) => ({ ...v, sort: 'path' })) },
          { label: `${view.sort === 'name' ? '✓ ' : ''}${tr('Sắp xếp: Tên tệp')}`, icon: view.sort === 'name' ? 'check' : 'pencil', onSelect: () => setView((v) => ({ ...v, sort: 'name' })) },
          { label: `${view.group === 'none' ? '✓ ' : ''}${tr('Nhóm theo: Không nhóm')}`, icon: view.group === 'none' ? 'check' : 'close', onSelect: () => setView((v) => ({ ...v, group: 'none' })) },
          { label: `${view.group === 'status' ? '✓ ' : ''}${tr('Nhóm theo: Trạng thái')}`, icon: view.group === 'status' ? 'check' : 'shield', onSelect: () => setView((v) => ({ ...v, group: 'status' })) },
          { label: `${view.group === 'directory' ? '✓ ' : ''}${tr('Nhóm theo: Thư mục')}`, icon: view.group === 'directory' ? 'check' : 'folder', onSelect: () => setView((v) => ({ ...v, group: 'directory' })) }
        ]} />
        <div className="git-split">
          <button type="button" disabled={busy || (!allUnstaged.length && !allStaged.length)} onClick={() => void (allUnstaged.length ? stage(allUnstaged) : unstage(allStaged))}>{allUnstaged.length ? tr('Stage tất cả') : tr('Bỏ stage tất cả')}</button>
          <PopoverMenu label={tr('Tác vụ thay đổi')} trigger={<Icon name="chevron" size={12} />} buttonClass="git-chevron" items={[
            { label: tr('Làm mới'), icon: 'refresh', onSelect: () => void refresh() },
            { label: tr('Stage tất cả'), icon: 'plus', disabled: busy || !allUnstaged.length, onSelect: () => void stage(allUnstaged) },
            { label: tr('Bỏ stage tất cả'), icon: 'minus', disabled: busy || !allStaged.length, onSelect: () => void unstage(allStaged) },
            { label: showStashes ? tr('Ẩn stash') : tr('Stash…'), icon: 'history', onSelect: () => setShowStashes((v) => !v) }
          ]} />
        </div>
      </div>
      <div className="git-list">
        {view.group === 'none'
          ? section(tr('Tệp thay đổi'), allRows)
          : <>
            {section(tr('Xung đột'), rowsOf(conflicts, false, true))}
            {section(tr('Đã stage'), rowsOf(stagedFiles, true), 'unstage')}
            {section(tr('Tệp thay đổi'), rowsOf(unstagedFiles, false), 'stage')}
          </>}
        {status && !count && <p className="git-empty muted">{tr('Không có thay đổi.')}</p>}
        {showStashes && <StashSection projectId={projectId} onChanged={() => void refresh()} />}
      </div>
      <div className="git-bottom">
        <div className="git-branch-row">
          <button type="button" className="git-branch" disabled={busy} title={tr('Chọn nhánh')} onClick={() => setShowBranches(true)}><Icon name="branch" size={13} /><span>{status?.branch ?? (status ? tr('HEAD tách rời') : '…')}</span></button>
          {onOpenWorktrees && <button type="button" className="git-icon" disabled={busy} aria-label="Worktree" title="Worktree" onClick={onOpenWorktrees}><Icon name="folder" size={14} /></button>}
          <div className="git-split git-remote">
            <button type="button" disabled={busy} onClick={() => remote(primaryRemote)}>{status?.behind ? `↓${status.behind} ` : ''}{status?.ahead ? `↑${status.ahead} ` : ''}{primaryRemote === 'pull' ? tr('Kéo về') : primaryRemote === 'fetch' ? tr('Lấy về') : status?.upstream ? tr('Đẩy lên') : tr('Xuất bản')}</button>
            <PopoverMenu label={tr('Tác vụ remote')} trigger={<Icon name="chevron" size={12} />} buttonClass="git-chevron" items={[
              { label: tr('Lấy về'), icon: 'refresh', disabled: busy, onSelect: () => remote('fetch') },
              { label: tr('Kéo về'), icon: 'download', disabled: busy, onSelect: () => remote('pull') },
              { label: tr('Đẩy lên'), icon: 'send', disabled: busy, onSelect: () => remote('push') }
            ]} />
          </div>
        </div>
        <div className="git-commit">
          <textarea aria-label={tr('Thông điệp commit')} placeholder={tr('Thông điệp commit ({key} để commit)', { key: formatKey('mod+enter') })} rows={expanded ? 10 : 3} data-expanded={expanded} value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={onKey} />
          <label className="git-coauthor">
            <input type="checkbox" checked={coAuthor.enabled} aria-label={tr('Thêm đồng tác giả')} onChange={(event) => setCoAuthor((v) => ({ ...v, enabled: event.target.checked }))} />
            <span>{tr('Đồng tác giả')}</span>
            <input type="text" value={coAuthor.value} aria-label={tr('Tên và email đồng tác giả')} placeholder={tr('Tên <email>')} onChange={(event) => setCoAuthor((v) => ({ ...v, value: event.target.value }))} />
          </label>
          <div className="git-commit-row">
            <button type="button" className="git-icon git-expand" aria-label={expanded ? tr('Thu nhỏ') : tr('Phóng to')} title={expanded ? tr('Thu nhỏ') : tr('Phóng to')} aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}><Icon name="chevron" size={13} /></button>
            <button type="button" className="git-icon" disabled={!aiEnabled || busy || !status?.staged.length} aria-label={tr('Viết thông điệp commit')} title={aiEnabled ? tr('Viết thông điệp commit bằng AI từ diff đã stage') : tr('Bật “Tạo thông điệp bằng AI” trong Tuỳ chọn commit')} onClick={suggest}><Icon name="spark" size={14} /></button>
            <div className="git-split">
              <button type="button" disabled={!canCommit} onClick={commit}>{amend ? tr('Sửa commit cuối') : tr('Tạo commit')}{status?.staged.length ? ` ${tr('{count} tệp', { count: status.staged.length })}` : ''}</button>
              <PopoverMenu label={tr('Tuỳ chọn commit')} trigger={<Icon name="chevron" size={12} />} buttonClass="git-chevron" className="git-popover-up" items={[
                { label: `${aiEnabled ? '✓ ' : ''}${tr('Tạo thông điệp bằng AI')}`, icon: aiEnabled ? 'check' : 'spark', onSelect: () => setAiEnabled((v) => !v) },
                { label: amend ? tr('Tạo commit') : tr('Sửa commit cuối'), icon: 'commit', disabled: busy || (!amend && (!status?.lastCommit || status.lastCommit.pushed)), onSelect: () => { if (!amend && !draft.trim()) setDraft(status?.lastCommit?.message ?? ''); setAmend(!amend) } }
              ]} />
            </div>
          </div>
        </div>
        {status?.lastCommit && <div className="git-last-commit"><button type="button" title={tr('Xem lịch sử')} onClick={() => setTab('history')}>{status.lastCommit.subject}</button>
        </div>}
      </div>
    </>}
    {showBranches && <BranchPicker projectId={projectId} onClose={() => setShowBranches(false)} onChanged={() => void refresh()} />}
    {notice && <div className={`git-toast${notice.error ? ' git-toast-error' : ''}`} role={notice.error ? 'alert' : 'status'}><span>{notice.parts.map(msgText).join('\n')}</span><button type="button" className="git-icon" aria-label={tr('Đóng thông báo Git')} onClick={() => setNotice(null)}><Icon name="close" size={13} /></button></div>}
  </div>
}
