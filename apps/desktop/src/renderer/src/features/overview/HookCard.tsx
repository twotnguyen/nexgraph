import { useCallback, useEffect, useRef, useState } from 'react'
import type { GitMergeDriverStatus, ProjectSummary } from '@nexgraph/contracts/graph-types'
import { Icon } from '../../shared/ui/icons'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'

type Status = 'no_git' | 'off' | 'on' | 'outdated' | 'outside_repo'

export function HookCard({ project }: { project: ProjectSummary }) {
  const [status, setStatus] = useState<Status | null>(null)
  const [mergeStatus, setMergeStatus] = useState<GitMergeDriverStatus | null>(null)
  const [mergeBusy, setMergeBusy] = useState(false)
  const [hookBusy, setHookBusy] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const loadSeqRef = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    try {
      const s = await window.nexgraph.hook.status(project.project_id)
      if (seq !== loadSeqRef.current) return
      setStatus(s)
    } catch (e) {
      if (seq !== loadSeqRef.current) return
      setError(errorMsg(e))
    }
    try {
      const m = await window.nexgraph.hook.mergeDriverStatus?.(project.project_id)
      if (seq !== loadSeqRef.current) return
      if (m) setMergeStatus(m)
    } catch {
      // Không chặn thẻ hook chính nếu không kiểm tra được merge-driver.
    }
  }, [project.project_id])
  useEffect(() => {
    setStatus(null)
    setMergeStatus(null)
    setPreview(null)
    setError(null)
    void load()
    return () => { loadSeqRef.current++ }
  }, [load])
  useEffect(() => {
    if (preview == null) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !hookBusy && !mergeBusy) setPreview(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [preview, hookBusy, mergeBusy])

  const openDialog = async () => {
    setError(null)
    try {
      setPreview(await window.nexgraph.hook.preview(project.project_id))
      const m = await window.nexgraph.hook.mergeDriverStatus?.(project.project_id)
      if (m) setMergeStatus(m)
    } catch (e) {
      setError(errorMsg(e))
    }
  }
  const apply = async (install: boolean) => {
    if (hookBusy) return
    setHookBusy(true)
    setError(null)
    try {
      await (install ? window.nexgraph.hook.install(project.project_id) : window.nexgraph.hook.uninstall(project.project_id))
      setPreview(null)
      await load()
    } catch (e) {
      setError(errorMsg(e))
    } finally {
      setHookBusy(false)
    }
  }
  const toggleMergeDriver = async () => {
    if (mergeBusy || !mergeStatus || mergeStatus.status === 'no_git') return
    setMergeBusy(true)
    setError(null)
    try {
      const next = mergeStatus.status === 'on'
        ? await window.nexgraph.hook.uninstallMergeDriver(project.project_id)
        : await window.nexgraph.hook.installMergeDriver(project.project_id, mergeStatus.trackedPaths[0])
      setMergeStatus(next)
    } catch (e) {
      setError(errorMsg(e))
    } finally {
      setMergeBusy(false)
    }
  }

  const label = status === 'no_git' ? vi.hook.noGit : status === 'outside_repo' ? vi.hook.outsideRepo : status === 'on' ? vi.hook.on : status === 'outdated' ? vi.hook.outdated : status === 'off' ? vi.hook.off : ''
  return (
    <>
      <button type="button" className="card" data-tone="green" disabled={status === 'no_git' || status === 'outside_repo' || status === null} onClick={() => void openDialog()}>
        <span className="card-icon"><Icon name="commit" /></span>
        <b>{vi.hook.card}</b>
        <span className="muted">{vi.hook.cardDesc}</span>
        <small className="card-status">
          {label}{mergeStatus?.status === 'on' ? ` · ${tr('merge-driver graph.json')}` : ''}
        </small>
      </button>
      {error && preview == null && <p role="alert" className="error">{msgText(error)}</p>}
      {preview != null && (
        <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget && !hookBusy && !mergeBusy) setPreview(null) }}>
          <div role="dialog" aria-modal="true" aria-label={vi.hook.title} className="modal">
            <header><h2>{vi.hook.title}</h2><button type="button" aria-label={vi.hook.close} disabled={hookBusy || mergeBusy} onClick={() => setPreview(null)}>×</button></header>
            <p className="muted">{vi.hook.preview}</p>
            <pre className="mono">{preview}</pre>
            {status === 'outdated' && <p className="muted">{vi.hook.outdated}</p>}
            {mergeStatus && mergeStatus.status !== 'no_git' && (
              <section className="hook-merge-section" aria-label={tr('Bộ gộp Git 3-way cho graph.json')}>
                <div className="row switch-row">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={mergeStatus.status === 'on'}
                    aria-label={tr('Cài bộ gộp Git 3-way cho graph.json')}
                    disabled={mergeBusy}
                    className={`switch${mergeStatus.status === 'on' ? ' on' : ''}`}
                    onClick={() => void toggleMergeDriver()}
                  ><span /></button>
                  <span>
                    <b>{tr('Bộ gộp 3-way cho graph.json (opt-in)')}</b>
                    {mergeStatus.status === 'outdated' && <small className="warn"> ({tr('Cần cập nhật')})</small>}
                  </span>
                </div>
                <p className="muted small">
                  {tr('Chỉ ghi vào .git/config cục bộ và .gitattributes cho tệp graph.json xuất khẩu; không đưa graph.db vào Git.')}
                </p>
                {mergeStatus.trackedPaths.length > 0 && (
                  <div className="small">
                    <span className="muted">{tr('Phát hiện tệp graph.json đang theo dõi trong Git:')}</span>
                    <ul className="mono small">
                      {mergeStatus.trackedPaths.map((p) => <li key={p}>{p}</li>)}
                    </ul>
                  </div>
                )}
              </section>
            )}
            {error && <p role="alert" className="error">{msgText(error)}</p>}
            <div className="row">
              {status !== 'on' && <button type="button" className="primary" disabled={hookBusy} onClick={() => void apply(true)}>{vi.hook.install}</button>}
              {(status === 'on' || status === 'outdated') && <button type="button" disabled={hookBusy} onClick={() => void apply(false)}>{vi.hook.uninstall}</button>}
            </div>
          </div>
        </div>
      )}
    </>
  )
}
