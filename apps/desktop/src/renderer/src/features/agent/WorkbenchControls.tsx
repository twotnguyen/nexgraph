import { Fragment, useEffect, useRef, useState } from 'react'
import type { AgentMode, ProjectCommands } from '@nexgraph/contracts/agent-types'
import { Icon } from '../../shared/ui/icons'
import { tr } from '../../i18n/strings'
import type { AgentInspection, AgentWorkbench } from './useAgentWorkbench'
import type { AgentPreviewRequest } from './agentPanelModel'
import { HunkRollbackPreview } from './HunkRollbackPreview'
import { ToolCatalogPopover, type QueryStudioTemplateView, type ToolCatalogPopoverEntry } from './ToolCatalogPopover'
import './agent-history.css'
import { msgText } from '../../shared/lib/messages'
import type { Message } from '../../shared/lib/messages'
import { errorMsg } from '../../shared/lib/errorText'
import { runConfirmed } from '../../shared/ui/ConfirmDialog'

const pinText = (pinned: boolean): string => pinned ? tr('Bỏ ghim') : tr('Ghim')

/** Thời gian rút gọn kiểu Wu ở cột phải danh sách: vừa xong, 17 phút, 5 giờ, 3 ngày… */
export function ago(time: number, now = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - time) / 60_000)
  if (minutes < 1) return tr('vừa xong')
  for (const [size, unit] of [[525_600, '{count} năm'], [43_200, '{count} tháng'], [10_080, '{count} tuần'], [1_440, '{count} ngày'], [60, '{count} giờ']] as const)
    if (minutes >= size) return tr(unit, { count: Math.floor(minutes / size) })
  return tr('{count} phút', { count: minutes })
}

/** Danh sách cuộc trò chuyện (khung trái của Wu): ô tìm, hàng 29px, đổi tên/xóa hiện khi rê chuột. */
export function WorkbenchHistory({ work, busy, onPicked }: { work: AgentWorkbench; busy: boolean; onPicked?: () => void }) {
  const [query, setQuery] = useState('')
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null)
  const locked = busy || work.pending || work.loading
  const needle = query.trim().toLocaleLowerCase('vi')
  const sessions = needle ? work.sessions.filter((session) => session.title.toLocaleLowerCase('vi').includes(needle)) : work.sessions
  const pinned = sessions.filter((session) => work.pinnedIds.includes(session.id))
  const unpinned = sessions.filter((session) => !work.pinnedIds.includes(session.id))
  return <section className="agent-history" aria-label={tr('Lịch sử trò chuyện')}>
    <label className="agent-history-search"><Icon name="search" size={15} />
      <input type="search" aria-label={tr('Tìm cuộc trò chuyện')} placeholder={tr('Tìm cuộc trò chuyện…')} value={query} onChange={(event) => setQuery(event.target.value)} />
    </label>
    {work.error && <p role="alert" className="error">{msgText(work.error)}</p>}
    {work.sessions.length === 0 ? <div className="agent-history-empty">
      <Icon name="chat" size={28} />
      <strong>{tr('Chưa có cuộc trò chuyện')}</strong>
      <span>{tr('Bắt đầu một phiên với trợ lý.')}</span>
      <button type="button" disabled={locked} onClick={() => { void work.create(); onPicked?.() }}><Icon name="plus" size={14} />{tr('Phiên mới')}</button>
    </div> : sessions.length === 0 ? <p className="agent-history-empty">{tr('Không có cuộc trò chuyện khớp')}</p> : <ul className="agent-history-list">
      {pinned.length > 0 && <li className="agent-history-group" role="presentation"><h3>{tr('Đã ghim')}</h3></li>}
      {[...pinned, ...unpinned].map((session, index) => <Fragment key={session.id}>
        {pinned.length > 0 && index === pinned.length && <li className="agent-history-group" role="presentation"><h3>{tr('Khác')}</h3></li>}
        <li className="agent-history-row" aria-current={session.id === work.sessionId ? 'true' : undefined}>
          {renaming?.id === session.id ? <form className="agent-session-rename" onSubmit={(event) => {
            event.preventDefault()
            if (renaming.title.trim()) void work.rename(session.id, renaming.title.trim()).then(() => setRenaming(null))
          }}>
            <input aria-label={tr('Tên cuộc trò chuyện')} value={renaming.title} disabled={locked} autoFocus onChange={(event) => setRenaming({ id: session.id, title: event.target.value })} />
            <button type="submit" disabled={locked || !renaming.title.trim()}>{tr('Lưu tên')}</button>
            <button type="button" disabled={locked} onClick={() => setRenaming(null)}>{tr('Hủy')}</button>
          </form> : <>
            <button type="button" className="agent-history-title" disabled={locked} title={`${session.provider} · ${session.model}`}
              onClick={() => { void work.switchTo(session.id); onPicked?.() }}>
              <span>{session.title}</span><time dateTime={new Date(session.updatedAt).toISOString()}>{ago(session.updatedAt)}</time>
            </button>
            <span className="agent-history-actions">
              <button type="button" className="agent-icon-button agent-history-pin" disabled={locked} aria-pressed={work.pinnedIds.includes(session.id)}
                aria-label={`${pinText(work.pinnedIds.includes(session.id))} ${session.title}`}
                title={`${pinText(work.pinnedIds.includes(session.id))} ${session.title}`}
                onClick={() => work.togglePin(session.id)}>{pinText(work.pinnedIds.includes(session.id))}</button>
              <button type="button" className="agent-icon-button" disabled={locked} aria-label={tr('Tạo nhánh từ {name}', { name: session.title })} title={tr('Tạo nhánh từ {name}', { name: session.title })}
                onClick={() => { void work.fork(session.id, onPicked) }}><Icon name="branch" size={13} /></button>
              <button type="button" className="agent-icon-button" disabled={locked} aria-label={tr('Đổi tên {name}', { name: session.title })} title={tr('Đổi tên {name}', { name: session.title })} onClick={() => setRenaming({ id: session.id, title: session.title })}><Icon name="pencil" size={13} /></button>
              <button type="button" className="agent-icon-button" disabled={locked} aria-label={tr('Xóa {name}', { name: session.title })} title={tr('Xóa {name}', { name: session.title })} onClick={() => runConfirmed({ message: tr('Xóa cuộc trò chuyện “{name}”?', { name: session.title }), confirmLabel: tr('Xóa'), danger: true }, () => { void work.remove(session.id) })}><Icon name="trash" size={13} /></button>
            </span>
          </>}
        </li>
      </Fragment>)}
    </ul>}
  </section>
}

export type PolicyEffectView = 'blocked' | 'read_only' | 'ask' | 'allow'

export interface PolicyLayerStepView {
  layer: 'profile' | 'project_policy' | 'workspace_trust' | 'runtime'
  decision: PolicyEffectView | 'inherit'
  reason: string
}

export interface ToolPolicyEntryView {
  tool: string
  category: string
  effect: PolicyEffectView
  source: string
  publicReason: string
  chain: PolicyLayerStepView[]
}

export interface SourcePolicyEntryView {
  id: string
  kind: string
  name: string
  origin: string
  effect: PolicyEffectView
  loaded: boolean
  sharedDataScope: string
  publicReason: string
  chain: PolicyLayerStepView[]
}

export interface ToolPolicyMetadataView {
  mode: AgentMode
  workspaceTrust: {
    trusted: boolean
    level: 'restricted' | 'trusted'
    normalizedPath: string
    note: string
  }
  subagentEnabled: boolean
  tools: ToolPolicyEntryView[]
  sources: SourcePolicyEntryView[]
  summary: {
    allow: number
    readOnly: number
    ask: number
    blocked: number
  }
  metadataOnly: true
}

const EFFECT_LABELS: Record<PolicyEffectView, () => string> = {
  blocked: () => tr('Bị chặn'),
  read_only: () => tr('Chỉ đọc'),
  ask: () => tr('Cần duyệt'),
  allow: () => tr('Cho phép')
}

export function WorkbenchSettings({
  projectId,
  work,
  busy,
  mode,
  onSuggest,
  policyReport,
  onLoadPolicy,
  onToggleWorkspaceTrust
}: {
  projectId: string
  work: AgentWorkbench
  busy: boolean
  mode: AgentMode | null
  onSuggest?: (text: string) => void
  policyReport?: ToolPolicyMetadataView | null
  onLoadPolicy?: () => Promise<ToolPolicyMetadataView>
  onToggleWorkspaceTrust?: (trusted: boolean) => Promise<void>
}) {
  const [commands, setCommands] = useState<ProjectCommands | null>(null)
  const [localError, setLocalError] = useState<Message | null>(null)
  const [commandsLoading, setCommandsLoading] = useState(false)
  const [loadedPolicy, setLoadedPolicy] = useState<ToolPolicyMetadataView | null>(null)
  const [policyLoading, setPolicyLoading] = useState(false)
  const [catalogOpen, setCatalogOpen] = useState(false)
  const [catalogEntries, setCatalogEntries] = useState<ToolCatalogPopoverEntry[] | undefined>(undefined)
  const [studioTemplates, setStudioTemplates] = useState<QueryStudioTemplateView[] | undefined>(undefined)
  const commandRead = useRef(0)
  const policyRead = useRef(0)
  useEffect(() => {
    void projectId
    commandRead.current++
    policyRead.current++
    setCommands(null); setLocalError(''); setCommandsLoading(false)
    setLoadedPolicy(null); setPolicyLoading(false)
    setCatalogOpen(false); setCatalogEntries(undefined); setStudioTemplates(undefined)
    return () => { commandRead.current++; policyRead.current++ }
  }, [projectId])
  const locked = busy || work.pending || work.loading
  const activePolicy = policyReport ?? loadedPolicy
  const loadCommands = async () => {
    const read = ++commandRead.current
    setCommandsLoading(true); setLocalError('')
    try {
      const result = await window.nexgraph.agent.projectCommands(projectId)
      if (read === commandRead.current) setCommands(result)
    } catch (e) {
      if (read === commandRead.current) setLocalError(errorMsg(e))
    } finally { if (read === commandRead.current) setCommandsLoading(false) }
  }
  const inspectPolicy = async () => {
    if (!onLoadPolicy) return
    const read = ++policyRead.current
    setPolicyLoading(true); setLocalError('')
    try {
      const result = await onLoadPolicy()
      if (read === policyRead.current) setLoadedPolicy(result)
    } catch (e) {
      if (read === policyRead.current) setLocalError(errorMsg(e))
    } finally { if (read === policyRead.current) setPolicyLoading(false) }
  }
  return <section className="agent-subpanel" aria-label={tr('Quyền và giới hạn AI')}>
    <label>{tr('Thực thi')}<select disabled={locked || mode !== 'edit'} value={work.execution.policy} onChange={(event) => {
      const policy = event.target.value === 'auto' ? 'auto' : 'review'
      if (policy === 'auto') {
        runConfirmed({ message: tr('Tự động ghi các tệp được phép trong dự án cho phiên này? Lệnh build/test luôn cần bạn duyệt riêng và chỉ chạy khi bạn bật quyền chạy lệnh.'), confirmLabel: tr('Bật tự động') }, () => {
          void work.saveExecution({ ...work.execution, policy })
        })
        return
      }
      void work.saveExecution({ ...work.execution, policy })
    }}><option value="review">{tr('Duyệt từng thay đổi')}</option><option value="auto">{tr('Tự động trong phiên này')}</option></select></label>
    <label><input type="checkbox" checked={work.execution.allowCommands} disabled={locked || mode !== 'edit'} onChange={(event) => {
      const allowCommands = event.target.checked
      if (allowCommands) {
        runConfirmed({ message: tr('Cho phép chạy script/lệnh của dự án bằng quyền tài khoản Windows/macOS hiện tại? Chỉ bật với dự án bạn tin cậy. Checkpoint lưu mã nguồn văn bản được phép; không hoàn tác mọi tác động bên ngoài của lệnh.'), confirmLabel: tr('Cho phép') }, () => {
          void work.saveExecution({ ...work.execution, allowCommands })
        })
        return
      }
      void work.saveExecution({ ...work.execution, allowCommands })
    }} />{tr('Cho phép chạy lệnh build/test')}</label>
    <p className="muted small">{tr('Hỏi và Lập kế hoạch luôn chỉ đọc. Quyền chạy lệnh không được bật lại tự động khi mở ứng dụng.')}</p>
    <button type="button" disabled={locked || commandsLoading} onClick={() => void loadCommands()}>{commandsLoading ? tr('Đang nhận diện lệnh…') : tr('Nhận diện lệnh dự án')}</button>
    {commands && <div className="agent-command-suggestions">{commands.commands.map((command) => <button type="button" key={command.id} disabled={locked} title={`${command.executable} ${command.args.join(' ')}`} onClick={() => onSuggest?.(tr('Hãy chạy {command} và phân tích kết quả. Nếu thất bại, tìm nguyên nhân và đề xuất hoặc thực hiện sửa phù hợp với chế độ hiện tại.', { command: `${command.executable} ${command.args.join(' ')}` }))}>{command.label}</button>)}{commands.warnings.map((warning) => <p className="muted small" key={warning}>{warning}</p>)}</div>}
    {(onLoadPolicy || activePolicy) && (
      <div className="agent-policy-panel" aria-label={tr('Quyền và nguồn')}>
        {onLoadPolicy && (
          <button type="button" disabled={locked || policyLoading} onClick={() => void inspectPolicy()}>
            {policyLoading ? tr('Đang đọc bảng quyền…') : tr('Xem quyền và nguồn')}
          </button>
        )}
        {activePolicy && (
          <div className="agent-policy-details">
            <p className="muted small">
              {tr('Workspace Trust: {level} · {note}', {
                level: activePolicy.workspaceTrust.trusted ? tr('Tin cậy') : tr('Hạn chế'),
                note: activePolicy.workspaceTrust.note
              })}
            </p>
            {onToggleWorkspaceTrust && (
              <button
                type="button"
                disabled={locked}
                onClick={() => {
                  setLocalError('')
                  void onToggleWorkspaceTrust(!activePolicy.workspaceTrust.trusted)
                    .then(() => inspectPolicy())
                    .catch((err) => { setLocalError(errorMsg(err)) })
                }}
              >
                {activePolicy.workspaceTrust.trusted ? tr('Đặt lại workspace hạn chế') : tr('Tin cậy workspace này')}
              </button>
            )}
            <p className="muted small">
              {tr('{subagentLabel} · Chỉ đọc {readOnly} · Cần duyệt {ask} · Bị chặn {blocked}', {
                subagentLabel: activePolicy.subagentEnabled
                  ? tr('Subagent: Chỉ đọc (nexgraph_reader · cô lập 3 tầng)')
                  : tr('Subagent: TẮT (Hoãn có điều kiện · P0-16)'),
                readOnly: activePolicy.summary.readOnly,
                ask: activePolicy.summary.ask,
                blocked: activePolicy.summary.blocked
              })}
            </p>
            <div style={{ margin: '6px 0' }}>
              <button
                type="button"
                aria-expanded={catalogOpen}
                onClick={() => {
                  const next = !catalogOpen
                  setCatalogOpen(next)
                  if (next) {
                    const catalogFn = window.nexgraph.agent?.toolCatalog
                    if (typeof catalogFn === 'function') {
                      void catalogFn(projectId, mode ? { mode } : undefined)
                        .then((r) => setCatalogEntries(r.tools))
                        .catch((err) => setLocalError(errorMsg(err)))
                    }
                    const listFn = window.nexgraph.agent?.queryStudioList
                    if (typeof listFn === 'function') {
                      void listFn(projectId)
                        .then(setStudioTemplates)
                        .catch((err) => setLocalError(errorMsg(err)))
                    }
                  }
                }}
              >
                {tr('Danh mục công cụ (@tools.catalog)')}
              </button>
              {catalogOpen && (() => {
                const saveFn = window.nexgraph.agent?.queryStudioSave
                const delFn = window.nexgraph.agent?.queryStudioDelete
                return (
                  <div style={{ marginTop: 6, maxWidth: '100%', overflowX: 'auto' }}>
                    <ToolCatalogPopover
                      open
                      mode={mode ?? 'ask'}
                      allowCommands={work.execution.allowCommands}
                      subagentEnabled={activePolicy.subagentEnabled}
                      projectId={projectId}
                      entries={catalogEntries}
                      templates={studioTemplates}
                      onInsert={(snippet) => { onSuggest?.(snippet); setCatalogOpen(false) }}
                      onInsertCatalog={(catalogText) => { onSuggest?.(catalogText); setCatalogOpen(false) }}
                      onSaveTemplate={typeof saveFn === 'function'
                        ? async (draft) => {
                            const saved = await saveFn(projectId, draft)
                            setStudioTemplates((prev) => [saved, ...(prev ?? []).filter((t) => t.id !== saved.id)])
                            return saved
                          }
                        : undefined}
                      onDeleteTemplate={typeof delFn === 'function'
                        ? async (tid) => {
                            await delFn(projectId, tid)
                            setStudioTemplates((prev) => (prev ?? []).filter((t) => t.id !== tid))
                          }
                        : undefined}
                      onClose={() => setCatalogOpen(false)}
                    />
                  </div>
                )
              })()}
            </div>
            <details>
              <summary>{tr('Công cụ ({count})', { count: activePolicy.tools.length })}</summary>
              <ul>
                {activePolicy.tools.map((item) => (
                  <li key={item.tool}>
                    <strong>{item.tool}</strong> · <span>{EFFECT_LABELS[item.effect]()}</span> · <small>{item.source}</small>
                    <div className="muted small">{item.publicReason}</div>
                  </li>
                ))}
              </ul>
            </details>
            <details>
              <summary>{tr('Nguồn tác động ({count})', { count: activePolicy.sources.length })}</summary>
              <ul>
                {activePolicy.sources.map((src) => (
                  <li key={src.id}>
                    <strong>{src.name}</strong> · <span>{EFFECT_LABELS[src.effect]()}</span> · <small>{src.origin}</small> · <small>{src.loaded ? tr('Đã nạp') : tr('Không nạp')}</small>
                    <div className="muted small">{src.publicReason}</div>
                    <div className="muted small">{tr('Dữ liệu chia sẻ: {scope}', { scope: src.sharedDataScope })}</div>
                  </li>
                ))}
              </ul>
            </details>
          </div>
        )}
      </div>
    )}
    {localError && <p role="alert" className="error">{msgText(localError)}</p>}
  </section>
}

/** Trạng thái tác vụ, token và công cụ của phiên; nằm ngay trên ô soạn tin. */
export function WorkbenchStatus({ projectId, work, busy, onInspect, onPreview }: { projectId: string; work: AgentWorkbench; busy: boolean; onInspect?: (inspection: AgentInspection) => void; onPreview?: (request: AgentPreviewRequest) => void }) {
  const [localError, setLocalError] = useState<Message | null>(null)
  const rollbackTask = work.rollbackTask ?? (work.task?.checkpointIds?.length ? work.task : null)
  const displayTask = work.task ?? rollbackTask
  const activeRollbackTask = useRef(rollbackTask?.id)
  activeRollbackTask.current = rollbackTask?.id
  useEffect(() => { void projectId; setLocalError('') }, [projectId])
  const taskLabels = { running: tr('Đang thực hiện'), waiting_approval: tr('Chờ duyệt'), completed: tr('Hoàn tất'), failed: tr('Thất bại'), cancelled: tr('Đã dừng') }
  return <>
    {work.error && <p role="alert" className="error">{msgText(work.error)}</p>}
    {localError && <p role="alert" className="error">{msgText(localError)}</p>}
    {work.notice && <p role="status" className="agent-notice">{msgText(work.notice)}</p>}
    {work.notice && work.noticeDetail && <details className="agent-notice-detail"><summary>{tr('Chi tiết kỹ thuật')}</summary><pre>{work.noticeDetail}</pre></details>}
    {displayTask && <div className="agent-task-status" role="status"><span>{taskLabels[displayTask.status]}{tr(' · {turns} lượt', { turns: displayTask.turns })}</span>
      {!busy && !!rollbackTask?.checkpointIds?.length && <>
        <button type="button" disabled={work.pending || work.loading} onClick={() => {
          const taskId = rollbackTask.id
          if (!taskId) return
          void window.nexgraph.agent.checkpoints(projectId, taskId).then((checkpoints) => {
            if (activeRollbackTask.current !== taskId) return
            for (const checkpoint of checkpoints) onInspect?.({ id: checkpoint.id, title: tr('Thay đổi · {path}', { path: checkpoint.path }), file: checkpoint.path, before: checkpoint.before, after: checkpoint.after })
          }).catch((e) => setLocalError(errorMsg(e)))
        }}>{tr('Xem thay đổi')}</button>
        <button
          type="button"
          disabled={work.pending || work.hunkRollbackBusy}
          onClick={() => {
            if (typeof window.nexgraph.agent.previewHunkRollback === 'function') {
              void work.previewHunkRollback()
            } else {
              runConfirmed(
                {
                  message: tr('Khôi phục mã nguồn đã lưu trong checkpoint của tác vụ? Tệp đã bị sửa thêm sẽ được giữ và báo xung đột.'),
                  confirmLabel: tr('Hoàn tác'),
                  danger: true
                },
                () => { void work.rollback() }
              )
            }
          }}
        >
          {work.hunkRollbackBusy ? tr('Đang tải xem trước…') : tr('Hoàn tác')}
        </button>
      </>}
    </div>}
    {work.hunkRollbackPreview && (
      <HunkRollbackPreview
        preview={work.hunkRollbackPreview}
        result={work.hunkRollbackResult}
        selectedHunkIds={work.selectedHunkIds}
        disabled={busy || work.pending}
        busy={work.hunkRollbackBusy}
        error={work.hunkRollbackError ? msgText(work.hunkRollbackError) : null}
        onToggleHunk={work.toggleHunkSelection}
        onSelectGroup={work.selectHunkGroup}
        onSelectAll={work.selectAllHunks}
        onApplyRollback={(ids) => { void work.rollbackHunks(ids, { approved: true }) }}
        onCancel={work.dismissHunkRollback}
        onInspectHunk={onInspect ? (item) => onInspect({
          id: item.hunk_id,
          title: tr('Hoàn tác hunk · {path}', { path: item.path }),
          file: item.path,
          text: item.preview_diff
        }) : undefined}
      />
    )}
    {work.tools.length > 0 && <details className="agent-timeline"><summary>{tr('Công cụ ({count})', { count: work.tools.length })}</summary>{work.tools.map((tool) => {
      const artMatch = /@artifact\.read\(id="([A-Za-z0-9_-]+)",\s*offset=(\d+)\)/.exec(tool.output)
      const hiddenMatch = /đã ẩn\s+(\d+)\s+byte/i.exec(tool.output)
      const artifactId = artMatch?.[1]
      const nextOffset = artMatch ? Number(artMatch[2]) : null
      const hiddenBytes = hiddenMatch ? Number(hiddenMatch[1]) : undefined
      const readArtifact = window.nexgraph.agent.readArtifact
      const sessionId = work.sessionId
      return <details key={tool.id}><summary>{tool.status === 'running' ? '◌' : tool.status === 'failed' ? '×' : '✓'} {tool.name} {tool.durationMs !== undefined && <small>{(tool.durationMs / 1000).toFixed(1)}s</small>}</summary><pre>{tool.input}</pre><pre>{tool.output || tr('Đang chờ kết quả…')}</pre>{onPreview && <button type="button" onClick={() => onPreview({
        kind: 'document',
        file: tool.name,
        title: tool.name,
        text: tr('Tham số\n{input}\n\nKết quả\n{output}', { input: tool.input, output: tool.output })
      })}>{tr('Xem trước')}</button>}{onInspect && <button type="button" onClick={() => onInspect({
        id: tool.id,
        title: tool.name,
        text: tr('Tham số\n{input}\n\nKết quả\n{output}', { input: tool.input, output: tool.output }),
        ...(artifactId ? {
          artifactId,
          sessionId: sessionId ?? undefined,
          nextOffset,
          ...(hiddenBytes !== undefined ? { hiddenBytes } : {}),
          ...(sessionId && readArtifact
            ? {
                onReadArtifact: (id: string, offset: number) => readArtifact(projectId, sessionId, id, offset)
              }
            : {})
        } : {})
      })}>{tr('Mở ở vùng làm việc')}</button>}</details>
    })}</details>}
  </>
}

/** Token tích lũy, hiện ở dòng chân dưới ô soạn tin. */
export function workbenchUsage(work: AgentWorkbench): string | null {
  if (work.usage.inputTokens + work.usage.outputTokens === 0) return null
  const cost = work.usage.costUsd === null ? tr('Chi phí: chưa xác định') : `≈ $${work.usage.costUsd.toFixed(4)}`
  return tr('{input} vào · {output} ra · {cost}', { input: work.usage.inputTokens.toLocaleString(), output: work.usage.outputTokens.toLocaleString(), cost })
}
