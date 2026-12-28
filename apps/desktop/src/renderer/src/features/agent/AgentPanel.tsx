import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { eventToStroke, setActiveContext } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { getEscapeLayerCount } from '../../shared/lib/escapeStack'
import { subscribeLocale } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { registerActiveLocalShortcuts, type LocalShortcutMeta } from '../../shared/lib/viewShortcuts'
import type { AgentContextItem, AgentContextItemM5Extension, CompactionPreviewResult } from '@nexgraph/contracts/agent-types'
import type { PinDiagramRequest } from '@nexgraph/contracts/graph-pages'
import type { SubagentTaskTree } from '@nexgraph/contracts/m5-extensions'
import { AgentApprovalCard } from './AgentApprovalCard'
import { AgentComposer, type AgentComposerShortcutActions } from './AgentComposer'
import { AgentMessageList } from './AgentMessageList'
import { AgentToolbar } from './AgentToolbar'
import { BackgroundTasksDrawer } from './BackgroundTasksDrawer'
import { BranchPreviewDialog } from './BranchPreviewDialog'
import { CompactionCard } from './CompactionCard'
import { resetViewSummaryConfirmed, type AgentPanelProps } from './agentPanelModel'
import { ConnectionDialog } from './ConnectionDialog'
import type { QuestionFormCancelResult, QuestionFormRequest, QuestionFormSubmitResult } from './QuestionFormCard'
import { useAgentController } from './useAgentController'
import { WorkbenchHistory, WorkbenchSettings, WorkbenchStatus, workbenchUsage } from './WorkbenchControls'
import './agent-panel.css'

export function AgentPanel(props: AgentPanelProps) {
  return <ProjectAgentPanel key={props.projectId} {...props} />
}

function ProjectAgentPanel(props: AgentPanelProps) {
  const {
    id,
    projectId,
    projectName = projectId,
    hidden,
    activeFile,
    getEditorContext,
    graphContext,
    onInspect,
    onPreview,
    onClose,
    onConnectOpenCode,
    onOpenCode,
    onOpenSettings,
    dock,
    onToggleDock,
    placement,
    onTogglePlacement,
    onDiagramPinned
  } = props
  const c = useAgentController(props)
  const composerShortcutsRef = useRef<AgentComposerShortcutActions | null>(null)
  const pendingFocusRef = useRef(0)
  const lastEscStopAtRef = useRef(0)
  const usage = workbenchUsage(c.work)
  const sessionTokenHints = useMemo(() => {
    let historyChars = 0
    for (const m of c.msgs) historyChars += m.content.length
    let toolChars = 0
    for (const t of c.work.tools) toolChars += (t.input?.length ?? 0) + (t.output?.length ?? 0)
    const totalInputTokens = Math.max(c.work.usage.inputTokens || 0, c.effectiveContext?.tokens || 0)
    return {
      totalInputTokens,
      historyEstTokens: historyChars > 0 ? Math.max(1, Math.ceil(historyChars / 4)) : 0,
      toolOutputEstTokens: toolChars > 0
        ? Math.max(1, Math.ceil(toolChars / 4))
        : c.work.tools.length > 0
          ? c.work.tools.length * 140
          : 0,
      messageCount: c.msgs.length,
      toolCount: c.work.tools.length
    }
  }, [c.msgs, c.work.tools, c.work.usage.inputTokens, c.effectiveContext?.tokens])
  const [compactionPreview, setCompactionPreview] = useState<CompactionPreviewResult | null>(null)
  const [compactionLoading, setCompactionLoading] = useState(false)
  const compactionSeqRef = useRef(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      compactionSeqRef.current += 1
    }
  }, [])
  const activeSessionId = c.work.sessionId
  useEffect(() => {
    void activeSessionId
    compactionSeqRef.current += 1
    setCompactionLoading(false)
    setCompactionPreview(null)
  }, [activeSessionId])
  const [tasksDrawerOpen, setTasksDrawerOpen] = useState(false)
  const [tasksTree, setTasksTree] = useState<SubagentTaskTree | null>(null)
  const [tasksLoading, setTasksLoading] = useState(false)
  const [tasksError, setTasksError] = useState<Message | null>(null)
  const [cancellingTaskIds, setCancellingTaskIds] = useState<string[]>([])
  const [activeFormRequest, setActiveFormRequest] = useState<QuestionFormRequest | null>(null)
  const [formSubmitting, setFormSubmitting] = useState(false)
  const [formError, setFormError] = useState<Message | null>(null)

  const loadBackgroundTasks = useCallback(async () => {
    const listFn = window.nexgraph.agent?.listBackgroundTasks
    if (typeof listFn !== 'function') {
      setTasksError(msg('Trình theo dõi tác vụ nền chưa sẵn sàng trên host hiện tại.'))
      return
    }
    setTasksLoading(true)
    setTasksError(null)
    try {
      const tree = await listFn(projectId, c.work.sessionId ?? undefined)
      setTasksTree(tree)
    } catch (err) {
      setTasksError(errorMsg(err))
    } finally {
      setTasksLoading(false)
    }
  }, [projectId, c.work.sessionId])

  useEffect(() => {
    const onFormEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId?: string; request?: QuestionFormRequest | null; error?: string | null }>).detail
      if (!detail || (detail.projectId && detail.projectId !== projectId)) return
      if (detail.error) {
        setFormError(msg(detail.error))
        return
      }
      setActiveFormRequest(detail.request ?? null)
      setFormError(null)
    }
    window.addEventListener('nexgraph:agent-form', onFormEvent)
    const subscribeForm = window.nexgraph.agent?.onFormEvent
    const unsubForm = typeof subscribeForm === 'function'
      ? subscribeForm((pid, req, err) => {
          if (pid !== projectId) return
          if (err) {
            setFormError(msg(err))
            return
          }
          setActiveFormRequest(req ?? null)
          setFormError(null)
        })
      : undefined
    return () => {
      window.removeEventListener('nexgraph:agent-form', onFormEvent)
      unsubForm?.()
    }
  }, [projectId])

  const handleSubmitForm = async (result: QuestionFormSubmitResult) => {
    const submitFn = window.nexgraph.agent?.submitForm
    if (typeof submitFn !== 'function') {
      setFormError(msg('Kênh gửi phiếu hỏi chưa sẵn sàng trên host hiện tại.'))
      return
    }
    setFormSubmitting(true)
    setFormError(null)
    try {
      await submitFn(projectId, {
        requestId: result.requestId,
        sessionId: result.sessionId,
        turnId: result.turnId,
        idempotencyKey: result.idempotencyKey,
        answers: result.answers
      })
      setActiveFormRequest(null)
    } catch (err) {
      setFormError(errorMsg(err))
    } finally {
      setFormSubmitting(false)
    }
  }

  const handleCancelForm = async (result: QuestionFormCancelResult) => {
    const cancelFn = window.nexgraph.agent?.cancelForm
    if (typeof cancelFn !== 'function') {
      setFormError(msg('Kênh huỷ phiếu hỏi chưa sẵn sàng trên host hiện tại.'))
      return
    }
    setFormSubmitting(true)
    setFormError(null)
    try {
      await cancelFn(projectId, {
        requestId: result.requestId,
        sessionId: result.sessionId,
        ...(result.note ? { note: result.note } : {})
      })
      setActiveFormRequest(null)
    } catch (err) {
      setFormError(errorMsg(err))
    } finally {
      setFormSubmitting(false)
    }
  }

  const previewCompactionFn = window.nexgraph.agent?.previewCompaction
  const executeCompactionFn = window.nexgraph.agent?.executeCompaction

  const handlePreviewCompaction = previewCompactionFn
    ? () => {
        const seq = ++compactionSeqRef.current
        setCompactionLoading(true)
        void previewCompactionFn(projectId, c.work.sessionId ? { sessionId: c.work.sessionId } : undefined)
          .then((res) => { if (mountedRef.current && compactionSeqRef.current === seq) setCompactionPreview(res) })
          .catch((err) => { if (mountedRef.current && compactionSeqRef.current === seq) c.setError(errorMsg(err)) })
          .finally(() => { if (mountedRef.current && compactionSeqRef.current === seq) setCompactionLoading(false) })
      }
    : undefined

  const handleExecuteCompaction = executeCompactionFn
    ? () => {
        const seq = ++compactionSeqRef.current
        setCompactionLoading(true)
        void executeCompactionFn(projectId, c.work.sessionId ? { sessionId: c.work.sessionId } : undefined)
          .then((res) => { if (mountedRef.current && compactionSeqRef.current === seq) setCompactionPreview(res) })
          .catch((err) => { if (mountedRef.current && compactionSeqRef.current === seq) c.setError(errorMsg(err)) })
          .finally(() => { if (mountedRef.current && compactionSeqRef.current === seq) setCompactionLoading(false) })
      }
    : undefined

  const handleCancelCompaction = () => {
    compactionSeqRef.current += 1
    setCompactionLoading(false)
    setCompactionPreview(null)
  }

  const pinDiagramFn = window.nexgraph.graphPages?.pinDiagram
  const handlePinDiagram = pinDiagramFn
    ? async (req: PinDiagramRequest): Promise<boolean> => {
        try {
          const result = await pinDiagramFn(projectId, req)
          onDiagramPinned?.(result)
          return true
        } catch (err) {
          c.setError(errorMsg(err))
          return false
        }
      }
    : undefined

  const focusComposerNow = useCallback(() => {
    c.activate()
    c.setView('chat')
    c.inputRef.current?.focus()
    requestAnimationFrame(() => {
      if (mountedRef.current) c.inputRef.current?.focus()
    })
  }, [c.activate, c.setView, c.inputRef])

  useEffect(() => {
    const onFocusComposer = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId?: string } | undefined>).detail
      if (detail?.projectId && detail.projectId !== projectId) return
      if (hidden) {
        pendingFocusRef.current = Date.now()
        return
      }
      pendingFocusRef.current = 0
      focusComposerNow()
    }
    window.addEventListener('nexgraph:focus-agent-composer', onFocusComposer)
    return () => window.removeEventListener('nexgraph:focus-agent-composer', onFocusComposer)
  }, [projectId, hidden, focusComposerNow])

  useEffect(() => {
    if (hidden || !pendingFocusRef.current) return
    const fresh = Date.now() - pendingFocusRef.current < 1000
    pendingFocusRef.current = 0
    if (fresh) focusComposerNow()
  }, [hidden, focusComposerNow])

  useEffect(() => {
    setActiveContext({
      agentBusy: hidden ? false : c.busy,
      hasPendingApproval: hidden ? false : c.approvals.length > 0
    })
  }, [hidden, c.busy, c.approvals.length])

  useEffect(() => () => {
    setActiveContext({ agentBusy: false, hasPendingApproval: false })
  }, [])

  useEffect(() => {
    if (hidden) return
    const buildItems = (): LocalShortcutMeta[] => {
      const category = tr('Trợ lý AI')
      const scope = 'AgentPanel'
      return [
        { key: 'mod+shift+backspace', title: tr('Dừng sinh phản hồi AI (hoặc 2× Esc)'), category, scope },
        { key: 'mod+alt+n', title: tr('Tạo phiên trò chuyện AI mới'), category, scope },
        { key: 'mod+shift+.', title: tr('Đổi vòng chế độ (Hỏi → Kế hoạch → Sửa)'), category, scope },
        { key: 'mod+alt+enter', title: tr('Duyệt đề xuất đang chờ đầu tiên'), category, scope },
        { key: 'mod+alt+backspace', title: tr('Từ chối đề xuất đang chờ đầu tiên'), category, scope },
        { key: 'mod+alt+e', title: tr('Đính kèm tệp / vùng chọn Editor'), category, scope },
        { key: 'mod+alt+p', title: tr('Mở bộ chọn Model AI'), category, scope },
        { key: 'mod+alt+shift+y', title: tr('Bật/tắt Lịch sử trò chuyện'), category, scope },
        { key: 'mod+alt+q', title: tr('Mở Tin nhắn đã lưu & Playbook'), category, scope },
        { key: 'mod+alt+v', title: tr('Bật/tắt Nhập giọng nói cục bộ'), category, scope },
        { key: 'mod+alt+z', title: tr('Mở rộng/thu gọn khung Chat'), category, scope },
        { key: 'mod+alt+shift+z', title: tr('Đổi phía khung Chat Trái ↔ Phải'), category, scope },
        { key: 'mod+alt+t', title: tr('Mở Danh mục công cụ & Query Studio'), category, scope },
        { key: 'mod+alt+u', title: tr('Mở Phân rã Ngữ cảnh & Chi phí'), category, scope },
        { key: 'mod+alt+x', title: tr('Xem trước Hoàn tác theo hunk'), category, scope },
        { key: 'mod+alt+j', title: tr('Bật/tắt Ngăn Tác vụ nền'), category, scope },
        { key: 'mod+alt+shift+n', title: tr('Mở Xem trước Rẽ nhánh & Tua lại'), category, scope },
        { key: 'mod+alt+shift+q', title: tr('Mở Quyền & giới hạn / Nén ngữ cảnh'), category, scope },
        { key: 'mod+enter', title: tr('Chèn hướng xử lý khi AI đang chạy (steer)'), category, scope },
        { key: 'alt+enter', title: tr('Hỏi bên lề khi AI đang chạy (side_question)'), category, scope },
        { key: { win: 'alt+d', mac: 'ctrl+alt+d' }, title: tr('Mở diff của thẻ duyệt ở vùng giữa'), category, scope },
        { key: { win: 'alt+r', mac: 'ctrl+alt+r' }, title: tr('Bật & focus ô Góp ý từ chối'), category, scope }
      ]
    }
    let unregister = registerActiveLocalShortcuts(buildItems())
    const offLocale = subscribeLocale(() => {
      unregister()
      unregister = registerActiveLocalShortcuts(buildItems())
    })
    return () => {
      offLocale()
      unregister()
    }
  }, [hidden])

  const openModelPicker = () => {
    const select = c.modelSelectRef.current
    if (!select) {
      c.setError(msg('Chưa có danh sách model. Hãy kết nối AI trước.'))
      return
    }
    select.focus()
    try {
      select.showPicker?.()
    } catch {
      // Trình duyệt không hỗ trợ hoặc từ chối showPicker ngoài tương tác trực tiếp: giữ focus trên select.
    }
  }

  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (hidden || event.defaultPrevented || event.nativeEvent.isComposing) return
    const targetEl = event.target instanceof Element ? event.target : null
    if (targetEl?.closest('[data-keymap-recorder]')) return
    if (
      c.connect
      || c.branchPreviewOpen
      || targetEl?.closest('[role="dialog"][aria-modal="true"], [role="alertdialog"]')
    ) {
      lastEscStopAtRef.current = 0
      return
    }
    const stroke = eventToStroke(event)
    if (!stroke) return

    if (stroke === 'escape') {
      if (!c.busy || c.stopping || c.savedOpen || getEscapeLayerCount() > 0) {
        lastEscStopAtRef.current = 0
        return
      }
      const now = Date.now()
      if (lastEscStopAtRef.current > 0 && now - lastEscStopAtRef.current <= 600) {
        lastEscStopAtRef.current = 0
        event.preventDefault()
        event.stopPropagation()
        c.stop()
        return
      }
      lastEscStopAtRef.current = now
      return
    }
    lastEscStopAtRef.current = 0

    const consume = () => {
      event.preventDefault()
      event.stopPropagation()
    }

    switch (stroke) {
      case 'mod+shift+backspace':
        if (c.busy && !c.stopping) {
          consume()
          c.stop()
        }
        return
      case 'mod+alt+n':
        consume()
        if (!c.workLocked) {
          c.activate()
          void c.work.create()
          c.setView('chat')
          requestAnimationFrame(() => c.inputRef.current?.focus())
        }
        return
      case 'mod+shift+.': {
        consume()
        if (c.modeLocked || c.busy) return
        const current = c.mode ?? 'ask'
        const nextMode =
          current === 'ask'
            ? 'plan'
            : current === 'plan'
              ? (c.toolsUnavailable ? 'ask' : 'edit')
              : 'ask'
        c.activate()
        void c.pickProfile(null, nextMode)
        return
      }
      case 'mod+alt+enter':
        if (c.approvals.length > 0 && !c.changingMode) {
          consume()
          c.decide(c.approvals[0].id, true)
        }
        return
      case 'mod+alt+backspace':
        if (c.approvals.length > 0 && !c.changingMode) {
          consume()
          c.decide(c.approvals[0].id, false)
        }
        return
      case 'mod+alt+e':
        consume()
        if (!c.composerLocked && (activeFile || getEditorContext)) {
          c.activate()
          if (c.view !== 'chat') c.setView('chat')
          c.attachEditor()
        }
        return
      case 'mod+alt+p':
        consume()
        if (c.busy || c.modeLocked) return
        c.activate()
        if (c.view !== 'chat') {
          c.setView('chat')
          requestAnimationFrame(() => { if (mountedRef.current) openModelPicker() })
        } else {
          openModelPicker()
        }
        return
      case 'mod+alt+shift+y':
        consume()
        if (!c.workLocked) {
          c.activate()
          c.setView(c.view === 'history' ? 'chat' : 'history')
          void c.work.refresh().catch(() => {})
        }
        return
      case 'mod+alt+q':
        consume()
        c.activate()
        if (c.view !== 'chat') c.setView('chat')
        c.setSavedOpen((open) => !open)
        return
      case 'mod+alt+v':
        consume()
        if (!c.composerLocked) {
          c.activate()
          if (c.view !== 'chat') c.setView('chat')
          composerShortcutsRef.current?.toggleVoice()
        }
        return
      case 'mod+alt+z':
        consume()
        onTogglePlacement?.()
        return
      case 'mod+alt+shift+z':
        consume()
        if (!c.busy && !c.checking) onToggleDock?.()
        return
      case 'mod+alt+t':
        consume()
        if (!c.composerLocked) {
          c.activate()
          if (c.view !== 'chat') c.setView('chat')
          composerShortcutsRef.current?.toggleCatalog()
        }
        return
      case 'mod+alt+u':
        consume()
        c.activate()
        if (c.view !== 'chat') c.setView('chat')
        composerShortcutsRef.current?.toggleContextRing()
        return
      case 'mod+alt+x': {
        consume()
        const rollbackTask = c.work.rollbackTask ?? (c.work.task?.checkpointIds?.length ? c.work.task : null)
        if (!c.busy && rollbackTask?.checkpointIds?.length && !c.work.pending && !c.work.hunkRollbackBusy) {
          if (c.view !== 'chat') c.setView('chat')
          if (c.work.hunkRollbackPreview) c.work.dismissHunkRollback()
          else void c.work.previewHunkRollback()
        }
        return
      }
      case 'mod+alt+j': {
        consume()
        c.activate()
        if (c.view !== 'chat') c.setView('chat')
        const next = !tasksDrawerOpen
        setTasksDrawerOpen(next)
        if (next) void loadBackgroundTasks()
        return
      }
      case 'mod+alt+shift+n':
        consume()
        if (c.work.sessionId && !c.busy && !c.checking && !c.branchPreviewLoading) {
          void c.openBranchPreview()
        }
        return
      case 'mod+alt+shift+q':
        consume()
        c.activate()
        c.setView(c.view === 'settings' ? 'chat' : 'settings')
        return
    }
  }

  return (
    <aside
      id={id}
      className="chat agent-panel"
      data-dock={dock}
      aria-label={vi.chat.title}
      hidden={hidden}
      onPointerDownCapture={c.activate}
      onFocusCapture={c.activate}
      onKeyDownCapture={c.activate}
      onKeyDown={handlePanelKeyDown}
    >
      <AgentToolbar
        view={c.view}
        sessionTitle={c.sessionTitle}
        cfg={c.cfg}
        busy={c.busy}
        checking={c.checking}
        workLocked={c.workLocked}
        dock={dock}
        placement={placement}
        onSetView={c.setView}
        onToggleHistory={() => {
          c.setView(c.view === 'history' ? 'chat' : 'history')
          void c.work.refresh().catch(() => {})
        }}
        onNewSession={() => {
          void c.work.create()
          c.setView('chat')
        }}
        onOpenConnect={() => c.setConnect(true)}
        onConnectOpenCode={onConnectOpenCode}
        onToggleDock={onToggleDock}
        onTogglePlacement={onTogglePlacement}
        onOpenSettings={onOpenSettings}
        onClose={onClose}
      />

      {c.view === 'history' && (
        <WorkbenchHistory work={c.work} busy={c.busy || c.checking} onPicked={() => c.setView('chat')} />
      )}
      {c.view === 'settings' && (
        <div className="agent-settings-view">
          <WorkbenchSettings
            projectId={projectId}
            work={c.work}
            busy={c.busy || c.checking}
            mode={c.mode}
            policyReport={c.policyReport}
            onLoadPolicy={window.nexgraph.agent.toolPolicy ? c.loadToolPolicy : undefined}
            onToggleWorkspaceTrust={window.nexgraph.agent.setWorkspaceTrust ? c.toggleWorkspaceTrust : undefined}
            onSuggest={(suggestion) => {
              c.setText(suggestion)
              c.setView('chat')
              c.inputRef.current?.focus()
            }}
          />
          <CompactionCard
            preview={compactionPreview}
            loading={compactionLoading}
            onPreview={handlePreviewCompaction}
            onConfirmCompact={handleExecuteCompaction}
            onCancel={handleCancelCompaction}
            onAttachForNex={(preview) => {
              c.setAttachments((current) => {
                if (current.some((item) => item.kind === 'context_compaction')) return current
                return resetViewSummaryConfirmed([
                  ...current,
                  { kind: 'context_compaction', sessionId: preview.sessionId, label: '@context.compaction' }
                ])
              })
              c.setView('chat')
              c.inputRef.current?.focus()
            }}
          />
        </div>
      )}

      <div className="agent-thread" hidden={c.view !== 'chat'}>
        {c.toolsUnavailable && (
          <p className="agent-notice">{tr('Model này không hỗ trợ gọi công cụ. Hãy đổi model để sửa mã và chạy kiểm thử.')}</p>
        )}
        {c.rewindNotice && <p role="status" className="agent-notice">{msgText(c.rewindNotice)}</p>}
        {c.error && <p role="alert" className="error">{msgText(c.error)}</p>}

        <AgentMessageList
          projectId={projectId}
          projectName={projectName}
          sessionId={c.work.sessionId}
          cfg={c.cfg}
          dormant={c.dormant}
          bootstrapping={c.bootstrapping}
          configured={c.configured}
          modeLocked={c.modeLocked}
          msgs={c.msgs}
          busy={c.busy}
          draft={c.draft}
          tool={c.tool}
          openTools={c.openTools}
          activity={c.work.activity}
          listRef={c.messagesRef}
          onScrollFollow={(follow) => { c.followMessages.current = follow }}
          onPickStarter={(suggestion) => {
            c.setText(suggestion)
            c.inputRef.current?.focus()
          }}
          onOpenConnect={() => c.setConnect(true)}
          onOpenCode={onOpenCode}
          onHighlight={(citations) => { void c.highlight(citations) }}
          onToggleTools={(msgId) => c.setOpenTools(c.openTools === msgId ? null : msgId)}
          onPinDiagram={handlePinDiagram}
          onCreateInvestigationQuestion={c.createInvestigationQuestion}
          onMarkClaimStatus={c.markClaimStatus}
          mode={c.mode}
          activeFormRequest={activeFormRequest}
          formSubmitting={formSubmitting}
          formError={formError ? msgText(formError) : null}
          onSubmitForm={handleSubmitForm}
          onCancelForm={handleCancelForm}
        />

        <div className="agent-workbench-status">
          <WorkbenchStatus projectId={projectId} work={c.work} busy={c.busy || c.checking} onInspect={onInspect} onPreview={onPreview} />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
            {c.work.sessionId && (
              <button
                type="button"
                className="agent-chip"
                disabled={c.busy || c.checking || c.branchPreviewLoading}
                onClick={() => { void c.openBranchPreview() }}
              >
                {tr('Xem trước rẽ nhánh')}
              </button>
            )}
            <button
              type="button"
              className="agent-chip"
              aria-expanded={tasksDrawerOpen}
              onClick={() => {
                const next = !tasksDrawerOpen
                setTasksDrawerOpen(next)
                if (next) void loadBackgroundTasks()
              }}
            >
              {tr('Tác vụ nền (chỉ đọc)')}
            </button>
          </div>
          {tasksDrawerOpen && (
            <div style={{ marginTop: 6 }}>
              <BackgroundTasksDrawer
                tree={tasksTree}
                subagentEnabled={tasksTree?.subagent_enabled ?? true}
                loading={tasksLoading}
                error={tasksError ? msgText(tasksError) : null}
                cancellingIds={cancellingTaskIds}
                onUnfollow={(taskId) => {
                  const fn = window.nexgraph.agent?.unfollowTask
                  if (typeof fn !== 'function') {
                    setTasksError(msg('Kênh bỏ theo dõi tác vụ nền chưa sẵn sàng trên host hiện tại.'))
                    return
                  }
                  setTasksError(null)
                  void fn(projectId, taskId, c.work.sessionId ?? undefined)
                    .then(setTasksTree)
                    .catch((err) => setTasksError(errorMsg(err)))
                }}
                onCancelTree={(taskId) => {
                  const fn = window.nexgraph.agent?.cancelTaskTree
                  if (typeof fn !== 'function') {
                    setTasksError(msg('Kênh huỷ cây tác vụ nền chưa sẵn sàng trên host hiện tại.'))
                    return
                  }
                  setTasksError(null)
                  setCancellingTaskIds((prev) => [...prev, taskId])
                  void fn(projectId, taskId, c.work.sessionId ?? undefined)
                    .then(setTasksTree)
                    .catch((err) => setTasksError(errorMsg(err)))
                    .finally(() => setCancellingTaskIds((prev) => prev.filter((id) => id !== taskId)))
                }}
                onSelectSource={(file) => onOpenCode(file, 1)}
                onAskNexSummary={(tree) => {
                  const taskItem: AgentContextItemM5Extension = {
                    kind: 'tasks_status',
                    sessionId: tree.session_id,
                    label: '@tasks.status'
                  }
                  c.setAttachments((current) => resetViewSummaryConfirmed([
                    ...current.filter((item) => (item as AgentContextItem | AgentContextItemM5Extension).kind !== 'tasks_status'),
                    taskItem as unknown as AgentContextItem
                  ]))
                  c.inputRef.current?.focus()
                }}
                onClose={() => setTasksDrawerOpen(false)}
              />
            </div>
          )}
        </div>

        <AgentApprovalCard
          approvals={c.approvals}
          rejectedApprovals={c.rejectedApprovals}
          disabled={c.changingMode}
          onDecide={c.decide}
          onReopen={window.nexgraph.agent.reopenApproval ? c.reopenApproval : undefined}
          onInspect={onInspect}
        />

        <AgentComposer
          projectId={projectId}
          cfg={c.cfg}
          configured={c.configured}
          dormant={c.dormant}
          bootstrapping={c.bootstrapping}
          busy={c.busy}
          checking={c.checking}
          stopping={c.stopping}
          mode={c.mode}
          modeLocked={c.modeLocked}
          composerLocked={c.composerLocked}
          toolsUnavailable={c.toolsUnavailable}
          modeHint={c.modeHint}
          disabledTools={c.disabledTools}
          allowCommands={c.work.execution.allowCommands}
          profiles={c.profiles}
          activeProfile={c.activeProfile}
          availableModels={c.availableModels}
          usage={usage}
          context={c.effectiveContext}
          sessionTokenHints={sessionTokenHints}
          workPending={c.work.pending}
          workLoading={c.work.loading}
          activeFile={activeFile}
          getEditorContext={getEditorContext}
          graphContext={graphContext}
          text={c.text}
          cursor={c.cursor}
          fileContext={c.fileContext}
          attachments={c.attachments}
          images={c.images}
          stagingImages={c.stagingImages}
          contextPreview={c.contextPreview}
          contextPreviewLoading={c.contextPreviewLoading}
          contextPreviewError={c.contextPreviewError}
          summaryGateLocked={c.summaryGateLocked}
          sessionQueue={c.sessionQueue}
          deliveryItems={c.deliveryItems}
          steerSupported={c.steerSupported}
          editingQueue={c.editingQueue}
          savedOpen={c.savedOpen}
          inputRef={c.inputRef}
          modelSelectRef={c.modelSelectRef}
          shortcutsRef={composerShortcutsRef}
          onTextChange={(next, pos) => { c.setText(next); c.setCursor(pos) }}
          onCursorChange={c.setCursor}
          onFileContextChange={c.setFileContext}
          onAttachmentsChange={c.setAttachments}
          onRemoveViewEntity={c.removeViewEntity}
          onConfirmViewSummary={c.confirmViewSummary}
          onImagesChange={c.setImages}
          onStagingImagesChange={c.setStagingImages}
          onSavedOpenChange={c.setSavedOpen}
          onError={c.setError}
          onAttachEditor={c.attachEditor}
          onChangeModel={(key) => { void c.changeModel(key) }}
          onPickProfile={(profile, nextMode) => { void c.pickProfile(profile, nextMode) }}
          onSubmit={() => { void c.submit() }}
          onSubmitWithKind={(kind) => { void c.submitWithKind(kind) }}
          onStop={c.stop}
          onExecuteSlash={c.executeSlash}
          onCancelEditQueue={c.cancelEditQueue}
          onRemoveQueued={c.removeQueuedItem}
          onWithdrawQueued={c.withdrawQueuedItem}
          onReorderQueued={c.reorderQueuedItem}
          onReconcileDelivery={c.reconcileDeliveryItem}
          onEditQueued={c.editQueued}
          onSendNow={(item) => { void c.sendNow(item) }}
          onPreview={onPreview}
        />
      </div>

      <BranchPreviewDialog
        open={c.branchPreviewOpen}
        preview={c.branchPreview}
        mode={c.mode}
        loading={c.branchPreviewLoading}
        busy={c.busy || c.checking}
        onChangeForkPolicy={c.changeBranchForkPolicy}
        onConfirmFork={(policy) => { void c.confirmForkBranch(policy) }}
        onConfirmRewind={() => { void c.confirmRewindBranch() }}
        onExplainWithNex={(preview) => {
          c.setAttachments((current) => {
            if (current.some((item) => item.kind === 'branch_preview')) return current
            return resetViewSummaryConfirmed([
              ...current,
              {
                kind: 'branch_preview',
                sessionId: preview.sessionId,
                ...(preview.beforeMessageId ? { beforeMessageId: preview.beforeMessageId } : {}),
                forkPolicy: preview.forkPolicy,
                label: '@session.branch_preview'
              }
            ])
          })
          c.closeBranchPreview()
          c.setView('chat')
          c.inputRef.current?.focus()
        }}
        onClose={c.closeBranchPreview}
      />

      {c.attachedFile?.kind === 'file' && c.attachedFile.dirty && (
        <span className="sr-only">{tr('Ngữ cảnh gồm bản nháp chưa lưu.')}</span>
      )}
      {c.connect && !hidden && (
        <ConnectionDialog
          projectId={projectId}
          initialProvider={c.cfg?.provider === 'google' ? 'gemini' : c.cfg?.provider?.startsWith('openai') ? 'openai' : c.cfg?.provider === 'ollama-local' ? 'local' : c.cfg?.provider ? 'other' : undefined}
          initialMethod={c.cfg?.provider === 'google' ? 'api_key' : undefined}
          onClose={() => c.setConnect(false)}
          onConnected={c.onConnected}
        />
      )}
    </aside>
  )
}
