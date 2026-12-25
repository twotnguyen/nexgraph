import { useCallback, useEffect, useRef, useState } from 'react'
import {
  sameConsentTarget,
  type AgentContextItem,
  type AgentContextPreviewResult,
  type AgentMode,
  type AiConsentTarget,
  type ApprovalRequest,
  type ClaimRole,
  type ModelInfo,
  type ToolPolicyMetadataView
} from '@nexgraph/contracts/agent-types'
import type { AiSettings, Citation, GraphNode } from '@nexgraph/contracts/graph-types'
import { scrubPromptWhitespace } from '@nexgraph/contracts/text-sanitize'
import { tr, vi } from '../../i18n/strings'
import { runCommand } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { msg, msgError, msgText, type Message } from '../../shared/lib/messages'
import { confirmAction } from '../../shared/ui/ConfirmDialog'
import { announceAgent } from './agentNotify'
import type { CreateInvestigationQuestionRequest, MarkClaimStatusRequest } from './AgentMessageList'
import {
  disposeImageAttachments,
  errorCode,
  errorMessage,
  fileReference,
  hasOversizedUnconfirmedView,
  isApproval,
  resetViewSummaryConfirmed,
  slashCommands,
  targetOf,
  type ActiveTurn,
  type AgentMsg,
  type AgentPanelProps,
  type AgentViewMode,
  type ComposerDraft,
  type FileContext,
  type ImageAttachment,
  type QueuedPrompt
} from './agentPanelModel'
import { sharedPreviewMedia } from './agentActivity'
import { matchProfile, useAgentProfiles, type AgentProfile } from './agentProfiles'
import { removeQueued, replaceQueued, takeQueued } from './composer'
import { highlightFlow } from './highlightFlow'
import { useAgentWorkbench } from './useAgentWorkbench'

type PreservedControllerState = {
  msgs: AgentMsg[]
  draft: string
  busy: boolean
  tool: string | null
  approvals: ApprovalRequest[]
  turn: ActiveTurn | null
  mode: AgentMode | null
}

const dockHandoffMap = new Map<string, { state?: PreservedControllerState; timer: ReturnType<typeof setTimeout> }>()

/** Đánh dấu chuyển vùng dock ↔ trung tâm đang diễn ra để giữ nguyên lượt stream, không abort hay nhân đôi listener. */
export function beginAgentDockMove(projectId: string): void {
  const existing = dockHandoffMap.get(projectId)
  if (existing) clearTimeout(existing.timer)
  const timer = setTimeout(() => { dockHandoffMap.delete(projectId) }, 5000)
  dockHandoffMap.set(projectId, { state: existing?.state, timer })
}

export function clearAgentDockMove(projectId: string): void {
  const existing = dockHandoffMap.get(projectId)
  if (existing) {
    clearTimeout(existing.timer)
    dockHandoffMap.delete(projectId)
  }
}

/** Bộ điều phối phiên, lượt chạy, hàng đợi, duyệt thao tác và đồng bộ IPC cho AgentPanel. */
export function useAgentController({
  projectId,
  projectName = projectId,
  hidden,
  lazy = false,
  activeFile,
  getEditorContext,
  beforePrompt,
  onCloseInspect,
  onHighlight,
  onOpenSettings,
  onOpenStudyInvestigation,
  ask
}: AgentPanelProps) {
  const [activated, setActivated] = useState(!lazy || !!ask)
  const [bootstrapped, setBootstrapped] = useState(!lazy)
  const dormant = !activated
  const [view, setView] = useState<AgentViewMode>('chat')
  const [cfg, setCfg] = useState<AiSettings | null>(null)
  const handoffInitial = dockHandoffMap.get(projectId)?.state
  const [msgs, setMsgs] = useState<AgentMsg[]>(() => handoffInitial?.msgs ?? [])
  const [text, setText] = useState('')
  const [fileContext, setFileContext] = useState<FileContext>()
  const [attachments, setAttachments] = useState<AgentContextItem[]>([])
  const [images, setImagesState] = useState<ImageAttachment[]>([])
  const setImages = useCallback((next: ImageAttachment[] | ((current: ImageAttachment[]) => ImageAttachment[])) => {
    setImagesState((current) => {
      const resolved = typeof next === 'function' ? next(current) : next
      const keptIds = new Set(resolved.map((img) => img.id))
      const removed = current.filter((img) => !keptIds.has(img.id))
      if (removed.length > 0) disposeImageAttachments(removed)
      return resolved
    })
  }, [])
  const [queue, setQueue] = useState<QueuedPrompt[]>([])
  const [editingQueue, setEditingQueue] = useState<{ id: number; draft: ComposerDraft } | null>(null)
  const [stopping, setStopping] = useState(false)
  const [stagingImages, setStagingImages] = useState(false)
  const [cursor, setCursor] = useState(0)
  const [queueWake, setQueueWake] = useState(0)
  const [connect, setConnect] = useState(false)
  const [savedOpen, setSavedOpen] = useState(false)
  const [models, setModels] = useState<ModelInfo[]>([])
  const [busy, setBusy] = useState(() => handoffInitial?.busy ?? false)
  const [tool, setTool] = useState<string | null>(() => handoffInitial?.tool ?? null)
  const [error, setError] = useState<Message | null>(null)
  const [checking, setChecking] = useState(false)
  const [openTools, setOpenTools] = useState<number | string | null>(null)
  const [draft, setDraft] = useState(() => handoffInitial?.draft ?? '')
  const [approvals, setApprovals] = useState<ApprovalRequest[]>(() => handoffInitial?.approvals ?? [])
  const [rejectedApprovals, setRejectedApprovals] = useState<Array<{ request: ApprovalRequest; feedback?: string; reason?: string }>>([])
  const [policyReport, setPolicyReport] = useState<ToolPolicyMetadataView | null>(null)
  const [mode, setMode] = useState<AgentMode | null>(() => handoffInitial?.mode ?? null)
  const [changingMode, setChangingMode] = useState(!lazy || !!ask)
  const profiles = useAgentProfiles()
  const [disabledTools, setDisabledToolsState] = useState<string[]>([])
  const [contextPreview, setContextPreview] = useState<AgentContextPreviewResult | null>(null)
  const [contextPreviewLoading, setContextPreviewLoading] = useState(false)
  const [contextPreviewError, setContextPreviewError] = useState<Message | null>(null)
  const previewSeq = useRef(0)
  const highlightAbortRef = useRef<AbortController | null>(null)
  const highlightSeqRef = useRef(0)

  const pendingSubmit = useRef(false)
  const pendingModeRef = useRef<AgentMode | null>(null)
  const modeRef = useRef<AgentMode | null>(handoffInitial?.mode ?? null)
  const modePending = useRef(!lazy || !!ask)
  const turn = useRef<ActiveTurn | null>(handoffInitial?.turn ?? null)
  const msgsRef = useRef(msgs)
  msgsRef.current = msgs
  const draftRef = useRef(draft)
  draftRef.current = draft
  const busyRef = useRef(busy)
  busyRef.current = busy
  const toolRef = useRef(tool)
  toolRef.current = tool
  const approvalsRef = useRef(approvals)
  approvalsRef.current = approvals
  const turnSeq = useRef(0)
  const queueSeq = useRef(0)
  const queueRef = useRef<QueuedPrompt[]>([])
  const queueReady = useRef(false)
  const activeRun = useRef<Promise<void> | null>(null)
  const composerRef = useRef<ComposerDraft>({ text: '', attachments: [], images: [] })
  composerRef.current = { text, context: fileContext, attachments, images }
  const failedTurns = useRef(new Set<number>())
  const editWarned = useRef(false)
  const mounted = useRef(true)
  const projectGeneration = useRef(0)
  const visible = useRef(!hidden)
  visible.current = !hidden
  const alertTitle = useRef(projectName)
  const scope = useRef<AiConsentTarget | null>(null)
  const operation = useRef<number | null>(null)
  const operationSeq = useRef(0)
  const refreshWanted = useRef(false)
  const refreshNow = useRef<() => void>(() => {})
  const messagesRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const modelSelectRef = useRef<HTMLSelectElement>(null)
  const followMessages = useRef(true)
  const lastAskNonce = useRef<number | null>(null)
  const editingQueueRef = useRef(editingQueue)
  editingQueueRef.current = editingQueue
  const reopenedIdsRef = useRef(new Set<string>())
  const reopeningRef = useRef(false)

  const activate = useCallback(() => {
    setActivated((cur) => {
      if (cur) return cur
      modePending.current = true
      setChangingMode(true)
      return true
    })
  }, [])

  useEffect(() => {
    if (!activated) return
    let live = true
    window.nexgraph.agent.getDisabledTools?.(projectId).then((tools) => { if (live) setDisabledToolsState(tools) }).catch(() => {})
    return () => { live = false }
  }, [projectId, activated])

  const work = useAgentWorkbench(projectId, (snapshot) => {
    if (turn.current || operation.current !== null) return
    setMsgs(snapshot.messages.map((message) => message.role === 'user'
      ? { id: message.id, role: 'user', content: message.text }
      : {
          id: message.id,
          role: 'assistant',
          content: message.text,
          citations: message.citations,
          tools: message.tools.map((item) => item.name),
          ...(message.claims ? { claims: message.claims } : {})
        }))
    setApprovals([])
    setOpenTools(null)
    modeRef.current = snapshot.mode
    setMode(snapshot.mode)
    if (snapshot.mode === 'edit') editWarned.current = true
  }, activated)

  const workRef = useRef(work)
  workRef.current = work
  const sessionIdRef = useRef(work.sessionId)
  const activeTarget = targetOf(cfg ?? { baseUrl: '', model: '', hasKey: false })
  const sessionQueue = queue.filter((item) => item.sessionId === work.sessionId && sameConsentTarget(item.target, activeTarget))
  useEffect(() => { sessionIdRef.current = work.sessionId }, [work.sessionId])

  const setComposer = useCallback((value: ComposerDraft) => {
    composerRef.current = value
    setText(value.text)
    setFileContext(value.context)
    setAttachments(value.attachments)
    setImages(value.images)
    setCursor(value.text.length)
  }, [setImages])

  // NG-ACT-1 / PR-4 / G008: "Hỏi Nex" / Advisor điền câu hỏi đã khử ký tự ẩn + ngữ cảnh vào ô soạn, không tự gửi.
  useEffect(() => {
    if (!ask || lastAskNonce.current === ask.nonce) return
    lastAskNonce.current = ask.nonce
    activate()
    setView('chat')
    const safeContext = ask.context ? resetViewSummaryConfirmed([ask.context])[0] : undefined
    setComposer({ text: scrubPromptWhitespace(ask.text), attachments: safeContext ? [safeContext] : [], images: [] })
    if (ask.mode) pendingModeRef.current = ask.mode
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [ask, activate, setComposer])

  // G008 (@context.preview): kiểm tra và dựng bản xem trước ngữ cảnh từ Main mỗi khi tệp/vùng chọn đính kèm đổi.
  useEffect(() => {
    const seq = ++previewSeq.current
    setContextPreview(null)
    setContextPreviewError(null)
    if (attachments.length === 0) {
      setContextPreviewLoading(false)
      return
    }
    const previewFn = typeof window !== 'undefined' ? window.nexgraph?.agent?.previewContext : undefined
    if (typeof previewFn !== 'function') {
      setContextPreviewLoading(false)
      return
    }
    let alive = true
    setContextPreviewLoading(true)
    void previewFn(projectId, attachments)
      .then((res) => {
        if (!alive || seq !== previewSeq.current) return
        setContextPreview(res)
        setContextPreviewError(null)
      })
      .catch((e) => {
        if (!alive || seq !== previewSeq.current) return
        setContextPreview(null)
        setContextPreviewError(errorMessage(e))
      })
      .finally(() => {
        if (alive && seq === previewSeq.current) setContextPreviewLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, attachments])

  // G008 (J02): lắng nghe yêu cầu huỷ highlight đang chờ khi người dùng bấm Esc trên Workspace.
  useEffect(() => {
    const onCancelHighlight = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId?: string }>).detail
      if (detail?.projectId && detail.projectId !== projectId) return
      highlightAbortRef.current?.abort()
      highlightAbortRef.current = null
    }
    window.addEventListener('nexgraph:cancel-highlight', onCancelHighlight)
    return () => {
      window.removeEventListener('nexgraph:cancel-highlight', onCancelHighlight)
      highlightAbortRef.current?.abort()
      highlightAbortRef.current = null
    }
  }, [projectId])

  const updateQueue = useCallback((update: (current: QueuedPrompt[]) => QueuedPrompt[]) => {
    queueRef.current = update(queueRef.current)
    setQueue(queueRef.current)
  }, [])

  const queuePrompt = useCallback((value: ComposerDraft, target: AiConsentTarget, model: string, sessionId: string | null): QueuedPrompt =>
    ({ ...value, id: ++queueSeq.current, target, model, sessionId }), [])

  useEffect(() => {
    void msgs
    void draft
    void busy
    if (hidden || !followMessages.current || !messagesRef.current) return
    messagesRef.current.scrollTop = messagesRef.current.scrollHeight
  }, [hidden, msgs, draft, busy])

  const applySettings = useCallback((settings: AiSettings) => {
    const target = targetOf(settings)
    if (scope.current && !sameConsentTarget(scope.current, target)) {
      const currentEdit = editingQueueRef.current
      if (currentEdit) { setComposer(currentEdit.draft); setEditingQueue(null) }
      queueReady.current = false
      workRef.current.invalidate()
      setMsgs([])
      setApprovals([])
      setOpenTools(null)
      failedTurns.current.clear()
      void workRef.current.restore().catch((e) => { if (mounted.current) setError(errorMessage(e)) })
    }
    scope.current = target
    setCfg(settings)
    return target
  }, [setComposer])

  const end = useCallback(() => {
    turn.current = null
    setApprovals([])
    setBusy(false)
    setTool(null)
    setDraft('')
    if (refreshWanted.current) refreshNow.current()
  }, [])

  const fail = useCallback((q: string, message: Message, code?: string) => {
    const current = turn.current
    const id = current?.id ?? ++turnSeq.current
    if (failedTurns.current.has(id)) return
    failedTurns.current.add(id)
    const continueQueue = !!current && sameConsentTarget(scope.current, current.target) && !!queueRef.current.some((item) => item.sessionId === current.sessionId && sameConsentTarget(item.target, current.target))
    if (current) current.completed = continueQueue
    // Tin lỗi là một bubble riêng: không đánh giá/trích dẫn, và câu lỗi chỉ hiện một lần (A1 F5).
    setMsgs((cur) => [...cur, { id, role: 'assistant', content: msgText(message), citations: [], tools: [], error: true, ...(code ? { code } : {}) }])
    if (current) {
      const failed = { text: q, context: current.context, attachments: current.attachments, images: current.images }
      const composing = composerRef.current
      if (continueQueue && !composing.text.trim() && !composing.context && !composing.attachments.length && !composing.images.length) setComposer(failed)
      else if (continueQueue || composing.text.trim() || composing.context || composing.attachments.length || composing.images.length)
        updateQueue((items) => [...items, queuePrompt(failed, current.target, current.model, current.sessionId)])
      else setComposer(failed)
    }
    end()
  }, [end, queuePrompt, setComposer, updateQueue])

  useEffect(() => {
    projectGeneration.current++
    mounted.current = true
    const entry = dockHandoffMap.get(projectId)
    if (entry?.state) {
      clearTimeout(entry.timer)
      dockHandoffMap.delete(projectId)
    }
    if (!activated) return () => { mounted.current = false }
    let alive = true
    let read = 0
    const refresh = () => {
      if (operation.current !== null || turn.current) { refreshWanted.current = true; return }
      refreshWanted.current = false
      const which = ++read
      const beforeSubmit = operationSeq.current
      const stillCurrent = () => alive && which === read && beforeSubmit === operationSeq.current && !turn.current
      void window.nexgraph.ai.getSettings().then((s) => {
        if (stillCurrent()) applySettings(s)
      }).catch((e) => {
        if (!stillCurrent()) return
        applySettings({ baseUrl: '', model: '', hasKey: false })
        setError(errorMessage(e))
      })
      void window.nexgraph.auth.models().then((items) => {
        if (alive && which === read) setModels(items)
      }).catch(() => {})
    }
    refreshNow.current = refresh
    refresh()
    window.addEventListener('focus', refresh)
    const offModels = window.nexgraph.auth.onModelsChanged(() => refresh())
    window.nexgraph.agent.getMode(projectId).then((m) => {
      if (!alive) return
      if (m === 'edit') editWarned.current = true
      modeRef.current = m
      setMode(m)
    }).catch(() => {
      if (alive) setError(msg('Không cập nhật được chế độ trợ lý. Hãy chọn lại chế độ.'))
    }).finally(() => {
      if (!alive) return
      modePending.current = false
      setChangingMode(false)
    })
    const off = window.nexgraph.agent.onEvent((pid, e) => {
      const t = turn.current
      if (!mounted.current || pid !== projectId) return
      if (e.type === 'approval') {
        const { request } = e
        if ((!t && !reopeningRef.current) || !isApproval(request)) return
        const web = request.tool === 'webfetch' || request.tool === 'websearch'
        if (!web && (modeRef.current !== 'edit' || modePending.current || (t && t.mode !== 'edit'))) return
        if (!t && reopeningRef.current) reopenedIdsRef.current.add(request.id)
        setApprovals((cur) => (cur.some((a) => a.id === request.id) ? cur : [...cur, request]))
        announceAgent('approval', alertTitle.current)
        return
      }
      if (e.type === 'approval_closed') {
        reopenedIdsRef.current.delete(e.id)
        setApprovals((cur) => cur.filter((a) => a.id !== e.id))
        return
      }
      if (e.type === 'write_conflict') {
        if (modeRef.current === 'edit') setError(errorMsg(e))
        return
      }
      if (e.type === 'session' && t && t.sessionId === null) {
        t.sessionId = e.sessionId
        sessionIdRef.current = e.sessionId
        updateQueue((items) => items.map((item) => item.sessionId === null && sameConsentTarget(item.target, t.target) ? { ...item, sessionId: e.sessionId } : item))
        return
      }
      if (!t) return
      if (t.cancelled) {
        if (e.type === 'done' || e.type === 'error') end()
        return
      }
      if (e.type === 'tool' && e.status === 'start') {
        t.tools.push(e.name)
        setTool(e.name)
      } else if (e.type === 'text') setDraft((d) => d + e.delta)
      else if (e.type === 'done') {
        t.completed = true
        setMsgs((cur) => [...cur, {
          id: t.id,
          role: 'assistant',
          content: e.text,
          citations: e.citations,
          tools: t.tools,
          ...(e.claims ? { claims: e.claims } : {})
        }])
        end()
        announceAgent('done', alertTitle.current)
      } else if (e.type === 'error') {
        if (e.code !== 'ai_cancelled') announceAgent('error', alertTitle.current)
        const textMsg = msgText(errorMessage({ code: e.code, message: e.message }))
        fail(t.q, `${textMsg}${e.detail ? ` — ${e.detail}` : ''}`, e.code)
      }
    })
    return () => {
      alive = false
      projectGeneration.current++
      mounted.current = false
      operation.current = null
      pendingModeRef.current = null
      refreshNow.current = () => {}
      const handoff = dockHandoffMap.get(projectId)
      if (turn.current && handoff) {
        handoff.state = {
          msgs: msgsRef.current,
          draft: draftRef.current,
          busy: busyRef.current,
          tool: toolRef.current,
          approvals: approvalsRef.current,
          turn: turn.current,
          mode: modeRef.current
        }
      } else if (turn.current) {
        void window.nexgraph.agent.abort(projectId)
      }
      turn.current = null
      disposeImageAttachments(composerRef.current.images)
      sharedPreviewMedia.revokeBySession(sessionIdRef.current)
      window.removeEventListener('focus', refresh)
      offModels()
      off()
    }
  }, [projectId, activated, applySettings, end, fail, updateQueue])

  useEffect(() => {
    if (!hidden) return
    operation.current = null
    setChecking(false)
  }, [hidden])

  const configured = !!cfg && !!targetOf(cfg)
  const availableModels = models.filter((model) => model.provider === cfg?.provider ||
    (model.provider === 'opencode' && model.pricing === 'free'))
  const toolsUnavailable = models.find((model) => model.provider === cfg?.provider && model.id === cfg?.model)?.supportsTools === false

  const isCurrent = (opId: number) => mounted.current && visible.current && operation.current === opId
  const begin = () => {
    if (!visible.current || operation.current !== null || turn.current || activeRun.current || modePending.current || !modeRef.current || work.pending || work.loading || (modeRef.current === 'edit' && toolsUnavailable)) return null
    const opId = ++operationSeq.current
    work.invalidate()
    operation.current = opId
    setChecking(true)
    setError(null)
    return opId
  }

  const finish = (opId: number) => {
    if (!isCurrent(opId)) return
    operation.current = null
    setChecking(false)
    if (refreshWanted.current) refreshNow.current()
  }

  const pickMode = async (m: AgentMode) => {
    if (m === modeRef.current || modePending.current || operation.current !== null || !visible.current || work.pending || work.loading) return
    if (m === 'edit' && (turn.current || toolsUnavailable)) return
    if (m === 'edit' && !editWarned.current) {
      if (!(await confirmAction({ message: vi.agent.editWarn, confirmLabel: tr('Chuyển sang Sửa') }))) return
      editWarned.current = true
    }
    modePending.current = true
    setChangingMode(true)
    setError(null)
    try {
      await window.nexgraph.agent.setMode(projectId, m)
      if (!mounted.current) return
      modeRef.current = m
      setMode(m)
      if (m !== 'edit') setApprovals([])
    } catch {
      if (!mounted.current) return
      modeRef.current = null
      setMode(null)
      setApprovals([])
      setError(msg('Không cập nhật được chế độ trợ lý. Hãy chọn lại chế độ.'))
    } finally {
      modePending.current = false
      if (mounted.current) setChangingMode(false)
    }
  }

  const activeProfile = matchProfile(profiles, mode, disabledTools)
  const applyTools = async (tools: string[]) => {
    if (!window.nexgraph.agent.setDisabledTools || (tools.length === 0 && disabledTools.length === 0)) return
    await window.nexgraph.agent.setDisabledTools(projectId, tools)
    if (mounted.current) setDisabledToolsState(tools)
  }
  const pickProfile = async (profile: AgentProfile | null, m: AgentMode) => {
    try {
      await applyTools(profile?.disabledTools ?? [])
    } catch {
      setError(msg('Không cập nhật được chế độ trợ lý. Hãy chọn lại chế độ.'))
      return
    }
    await pickMode(m)
  }

  const run = (value: ComposerDraft, target: AiConsentTarget, model: string, clearComposer: boolean) => {
    const activeMode = modeRef.current
    if (!activeMode) return
    const cleanedInput = scrubPromptWhitespace(value.text)
    const question = cleanedInput.trim() || (value.images.length ? tr('Hãy xem hình ảnh đính kèm.') : tr('Hãy xem ngữ cảnh đính kèm.'))
    const turnId = ++turnSeq.current
    const current: ActiveTurn = { id: turnId, q: question, context: value.context, attachments: value.attachments, images: value.images, target, model, sessionId: work.sessionId, tools: [], mode: activeMode, cancelled: false, completed: false }
    turn.current = current
    followMessages.current = true
    setMsgs((cur) => [...cur, { id: turnId, role: 'user', content: question, context: value.context }])
    setRejectedApprovals([])
    if (clearComposer) setComposer({ text: '', attachments: [], images: [] })
    setError(null)
    setBusy(true)
    setTool(null)
    setDraft('')
    const task = (async () => {
      try {
        await beforePrompt?.()
        if (!mounted.current || turn.current !== current || current.cancelled) return
        const prompt = value.context ? `${question}\n\n${vi.chat.filePrompt(fileReference(value.context))}` : question
        const imagePayload = value.images.map((image) => ({ mimeType: image.mimeType, data: image.dataUrl.slice(image.dataUrl.indexOf(',') + 1) }))
        if (value.attachments.length || imagePayload.length) await window.nexgraph.agent.prompt(projectId, prompt, target, {
          ...(value.attachments.length ? { context: value.attachments } : {}),
          ...(imagePayload.length ? { images: imagePayload } : {})
        })
        else await window.nexgraph.agent.prompt(projectId, prompt, target)
      } catch (e) {
        if (!mounted.current || turn.current !== current || current.cancelled) return
        if (errorCode(e) === 'ai_provider_changed') setMsgs((cur) => cur.filter((m) => m.id !== turnId))
        fail(question, errorMessage(e))
      }
    })()
    activeRun.current = task
    void task.finally(() => {
      if (activeRun.current !== task) return
      activeRun.current = null
      if (!mounted.current) return
      if (turn.current === current && current.cancelled) end()
      if (current.completed && !current.cancelled) queueReady.current = true
      setQueueWake((count) => count + 1)
    })
  }

  const sendDraft = async (value: ComposerDraft, queued?: QueuedPrompt) => {
    const opId = begin()
    if (opId === null) {
      if (queued) updateQueue((items) => [queued, ...items])
      return
    }
    try {
      const settings = await window.nexgraph.ai.getSettings()
      if (!isCurrent(opId)) {
        if (queued && mounted.current) updateQueue((items) => [queued, ...items])
        return
      }
      const selected = targetOf(settings)
      if (queued && (!sameConsentTarget(selected, queued.target) || settings.model !== queued.model || queued.sessionId !== sessionIdRef.current))
        throw new Error(tr('Phiên hoặc model đã thay đổi. Hãy kiểm tra tin trong hàng đợi trước khi gửi.'))
      const target = applySettings(settings)
      if (!target) throw msgError('Chưa cấu hình trợ lý AI. Mọi tính năng khác vẫn dùng được.')
      const allowed = await window.nexgraph.ai.hasConsent(projectId, target)
      if (!isCurrent(opId)) {
        if (queued && mounted.current) updateQueue((items) => [queued, ...items])
        return
      }
      if (queued && queued.sessionId !== sessionIdRef.current) throw new Error(tr('Phiên đã thay đổi. Hãy kiểm tra tin trong hàng đợi trước khi gửi.'))
      if (!allowed) {
        // Gửi luôn, không hiện hộp thoại đồng ý: tự cấp consent cho đúng đích vừa đọc ở trên
        // (backend vẫn bắt buộc consent trước khi gọi model), rồi đọc lại cấu hình một lần nữa —
        // nếu nhà cung cấp/model đã đổi trong lúc cấp thì dừng, không gửi tới nơi mới.
        await window.nexgraph.ai.grantConsent(projectId, target)
        if (!isCurrent(opId)) {
          if (queued && mounted.current) updateQueue((items) => [queued, ...items])
          return
        }
        if (queued && queued.sessionId !== sessionIdRef.current) throw new Error(tr('Phiên đã thay đổi. Hãy kiểm tra lại tin trong hàng đợi.'))
        const currentSettings = await window.nexgraph.ai.getSettings()
        if (!isCurrent(opId)) {
          if (queued && mounted.current) updateQueue((items) => [queued, ...items])
          return
        }
        const current = applySettings(currentSettings)
        if (queued && queued.sessionId !== sessionIdRef.current) throw new Error(tr('Phiên đã thay đổi. Hãy kiểm tra lại tin trong hàng đợi.'))
        if (!sameConsentTarget(current, target) || currentSettings.model !== settings.model)
          throw msgError('Nhà cung cấp hoặc model AI đã thay đổi. Hãy kiểm tra lại rồi gửi câu hỏi.')
      }
      run(value, target, settings.model, !queued)
    } catch (e) {
      if (isCurrent(opId)) {
        if (queued) updateQueue((items) => [queued, ...items])
        setError(errorMessage(e))
      }
    } finally {
      finish(opId)
    }
  }

  const stop = () => {
    queueReady.current = false
    const current = turn.current
    const running = activeRun.current
    if (current) current.cancelled = true
    setStopping(true)
    void window.nexgraph.agent.abort(projectId).catch((e) => { if (mounted.current) setError(errorMessage(e)) }).finally(() => {
      if (!mounted.current) return
      if (turn.current === current) end()
      if (activeRun.current === running) activeRun.current = null
      setStopping(false)
    })
  }

  const executeSlash = (name: string, erase = true) => {
    if (['new', 'clear', 'model', 'resume', 'login'].includes(name) && (busy || !!activeRun.current || checking || work.pending || work.loading)) {
      setError(msg('Dừng trợ lý trước khi đổi phiên hoặc model.'))
      return false
    }
    if (erase) setComposer({ ...composerRef.current, text: '' })
    if (name === 'new' || name === 'clear') { void work.create(); setView('chat') }
    else if (name === 'resume') { setView('history'); void work.refresh().catch((e) => setError(errorMessage(e))) }
    else if (name === 'model') {
      if (!modelSelectRef.current) setError(msg('Chưa có danh sách model. Hãy kết nối AI trước.'))
      else { modelSelectRef.current.focus(); modelSelectRef.current.showPicker?.() }
    } else if (name === 'stop') stop()
    else if (name === 'login') setConnect(true)
    else if (name === 'settings') onOpenSettings()
    else if (name === 'files') runCommand('explorer.toggle')
    else if (name === 'terminal') runCommand('terminal.toggle')
    else if (name === 'diff') runCommand('changes.toggle')
    else if (name === 'saved') setSavedOpen(true)
    return true
  }

  const summaryGateLocked = (!contextPreviewLoading && contextPreview)
    ? contextPreview.requiresSummaryConfirmation
    : hasOversizedUnconfirmedView(attachments)

  const submit = async () => {
    const value = composerRef.current
    if (operation.current !== null || !visible.current || stopping || stagingImages) return
    const scrubbedText = scrubPromptWhitespace(value.text)
    if (!scrubbedText.trim() && !value.context && !value.attachments.length && !value.images.length) return
    const nextValue: ComposerDraft = scrubbedText === value.text ? value : { ...value, text: scrubbedText }
    if (editingQueue) {
      const existingItem = queueRef.current.find((item) => item.id === editingQueue.id)
      if (existingItem) updateQueue((items) => replaceQueued(items, editingQueue.id, { ...existingItem, ...nextValue, id: editingQueue.id }))
      setComposer(editingQueue.draft)
      setEditingQueue(null)
      setQueueWake((count) => count + 1)
      return
    }
    const command = nextValue.text.trim().match(/^\/([\w-]+)$/)?.[1]
    if (!nextValue.attachments.length && !nextValue.images.length && !nextValue.context && command && slashCommands().some((item) => item.name === command)) {
      executeSlash(command)
      return
    }
    if (summaryGateLocked) {
      setError(msg('Đã chọn vượt quá 20 thực thể. Hãy gỡ bớt về ≤ 20 mục hoặc xác nhận gửi bản tóm tắt.'))
      return
    }
    if (!activated || modePending.current || !modeRef.current || work.loading) {
      pendingSubmit.current = true
      activate()
      return
    }
    const selectedModel = models.find((model) => model.provider === cfg?.provider && model.id === cfg?.model)
    if (nextValue.images.length && selectedModel?.supportsImages === false) { setError(msg('Model hiện tại không nhận ảnh. Hãy đổi sang model hỗ trợ hình ảnh.')); return }
    if (busy || activeRun.current || queueRef.current.some((item) => item.sessionId === work.sessionId && sameConsentTarget(item.target, scope.current))) {
      const target = scope.current
      if (!target || !cfg?.model) { setError(msg('Chưa cấu hình trợ lý AI. Mọi tính năng khác vẫn dùng được.')); return }
      updateQueue((items) => [...items, queuePrompt(nextValue, target, cfg.model, turn.current?.sessionId ?? sessionIdRef.current)])
      setComposer({ text: '', attachments: [], images: [] })
      if (!busy && !activeRun.current) { queueReady.current = true; setQueueWake((count) => count + 1) }
      return
    }
    await sendDraft(nextValue)
  }

  const sendDraftRef = useRef(sendDraft)
  sendDraftRef.current = sendDraft
  const submitRef = useRef(submit)
  submitRef.current = submit
  const pickModeRef = useRef(pickMode)
  pickModeRef.current = pickMode

  // Áp chế độ từ yêu cầu 1-click (`ask.mode`) ngay sau khi lazy bootstrap hoàn tất (giữ nguyên xác nhận `editWarn` và kiểm `toolsUnavailable`).
  useEffect(() => {
    void ask
    const wanted = pendingModeRef.current
    if (!wanted || !activated || hidden || changingMode || checking || work.loading || work.pending || !mode) return
    pendingModeRef.current = null
    if (wanted === modeRef.current) return
    if (wanted === 'edit' && toolsUnavailable) return
    void pickModeRef.current(wanted)
  }, [ask, activated, hidden, changingMode, checking, work.loading, work.pending, mode, toolsUnavailable])

  useEffect(() => {
    if (!editingQueue) return
    const item = queueRef.current.find((entry) => entry.id === editingQueue.id)
    if (item && (item.sessionId !== work.sessionId || !sameConsentTarget(item.target, activeTarget))) {
      setComposer(editingQueue.draft)
      setEditingQueue(null)
    }
  }, [editingQueue, work.sessionId, activeTarget, setComposer])

  useEffect(() => {
    void queueWake
    if (!queueReady.current || busy || activeRun.current || operation.current !== null || checking || stopping || hidden || work.pending || work.loading) return
    const next = takeQueued(queue.filter((item) => item.sessionId === work.sessionId && sameConsentTarget(item.target, scope.current)), editingQueue?.id)
    if (!next) { queueReady.current = false; return }
    queueReady.current = false
    updateQueue((items) => removeQueued(items, next.item.id))
    void sendDraftRef.current(next.item, next.item)
  }, [queue, queueWake, busy, checking, stopping, hidden, work.pending, work.loading, work.sessionId, editingQueue, updateQueue])

  useEffect(() => {
    if (!pendingSubmit.current || !activated || changingMode || work.loading || !mode) return
    pendingSubmit.current = false
    void submitRef.current()
  }, [activated, changingMode, work.loading, mode])

  const highlight = async (citations: Citation[]) => {
    highlightAbortRef.current?.abort()
    const controller = new AbortController()
    highlightAbortRef.current = controller
    const highlightToken = `chat:${projectId}:${++highlightSeqRef.current}`
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('nexgraph:begin-highlight', { detail: { projectId, token: highlightToken } }))
    }

    const PROTECTED_SEGMENTS = new Set(['.git', '.nexgraph', '.npmrc', '.netrc', '.ssh', '.aws', '.kube'])
    const PROTECTED_FILE_PREFIXES = ['.env', 'credentials', 'kubeconfig', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa']
    const isClientProtectedPath = (relPath: string | null | undefined): boolean => {
      if (!relPath) return false
      const clean = relPath.replace(/\\/g, '/')
      if (clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) return true
      const segs = clean.toLowerCase().split('/')
      return segs.some((seg) =>
        seg === '..' ||
        PROTECTED_SEGMENTS.has(seg) ||
        seg.endsWith('.pem') ||
        seg.endsWith('.key') ||
        seg.endsWith('.kubeconfig') ||
        PROTECTED_FILE_PREFIXES.some((prefix) => seg.startsWith(prefix)))
    }

    const allowedById = new Map<string, boolean>()
    const previewFn = typeof window !== 'undefined' ? window.nexgraph?.agent?.previewContext : undefined
    const verifyNodesAllowed = async (nodes: GraphNode[]): Promise<void> => {
      const unknownIds: string[] = []
      for (const n of nodes) {
        if (allowedById.has(n.id)) continue
        if (isClientProtectedPath(n.file)) {
          allowedById.set(n.id, false)
          continue
        }
        if (!unknownIds.includes(n.id)) unknownIds.push(n.id)
      }
      if (unknownIds.length === 0 || typeof previewFn !== 'function') return
      for (let i = 0; i < unknownIds.length; i += 500) {
        if (controller.signal.aborted) return
        const chunk = unknownIds.slice(i, i + 500)
        try {
          const res = await previewFn(projectId, [{
            kind: 'view',
            viewId: 'highlight-scope',
            title: 'Phạm vi tô luồng',
            summary: '',
            entityIds: chunk
          }])
          const viewAllowed = res.allowed.find((entry) => entry.kind === 'view' && entry.reference === 'view:highlight-scope')
            ?? res.allowed.find((entry) => entry.kind === 'view')
          const allowedSet = new Set(viewAllowed?.entityIds ?? [])
          for (const id of chunk) {
            allowedById.set(id, allowedSet.has(id))
          }
        } catch {
          for (const id of chunk) {
            allowedById.set(id, false)
          }
        }
      }
    }

    try {
      const result = await highlightFlow(projectId, citations, {
        locate: async (pid, file, line) => {
          if (isClientProtectedPath(file)) {
            throw Object.assign(new Error('Nút thuộc tệp bị loại khỏi phạm vi AI'), { code: 'protected_source' })
          }
          const res = await window.nexgraph.graph.locate(pid, file, line)
          await verifyNodesAllowed([res.node])
          if (controller.signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
          if (allowedById.get(res.node.id) === false) {
            throw Object.assign(new Error('Nút thuộc tệp bị loại khỏi phạm vi AI'), { code: 'protected_source' })
          }
          return res
        },
        paths: async (pid, ids) => {
          const res = await window.nexgraph.graph.paths(pid, ids)
          await verifyNodesAllowed(res.nodes)
          if (controller.signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
          return res
        }
      }, {
        signal: controller.signal,
        allowNode: (node) => !isClientProtectedPath(node.file) && allowedById.get(node.id) !== false
      })
      if (controller.signal.aborted) return
      const meta = {
        ...(result.pages && result.pages.length > 1
          ? { pages: result.pages, pageIndex: result.pageIndex ?? 0, totalIds: result.totalIds }
          : {}),
        highlightToken
      }
      onHighlight(result.nodes, result.edges, result.note, meta)
    } catch (e) {
      if (controller.signal.aborted || (e instanceof Error && e.name === 'AbortError')) return
      onHighlight([], [], e && typeof e === 'object' && 'message' in e ? String(e.message) : String(e), { highlightToken })
    } finally {
      if (highlightAbortRef.current === controller) {
        highlightAbortRef.current = null
      }
    }
  }

  const decide = (approvalId: string, allow: boolean, feedback?: string) => {
    const request = approvals.find((a) => a.id === approvalId)
    const web = request?.tool === 'webfetch' || request?.tool === 'websearch'
    const isReopened = reopenedIdsRef.current.has(approvalId)
    const modeOk = () => web || (modeRef.current === 'edit' && (isReopened || turn.current?.mode === 'edit'))
    if (!visible.current || modePending.current || !modeOk()) return
    const current = turn.current
    void (async () => {
      if (allow && !web) await beforePrompt?.()
      if (!mounted.current || !visible.current || modePending.current || !modeOk() || (!isReopened && (turn.current !== current || current?.cancelled))) return
      if (feedback !== undefined) await window.nexgraph.agent.approve(projectId, approvalId, allow, feedback)
      else await window.nexgraph.agent.approve(projectId, approvalId, allow)
      if (!allow) {
        if (request && mounted.current) {
          setRejectedApprovals((prev) => [...prev.filter((r) => r.request.id !== request.id), { request, ...(feedback ? { feedback } : {}) }])
        }
        onCloseInspect?.(approvalId)
      }
    })().catch((e) => {
      if (mounted.current) setError(errorMessage(e))
    })
  }

  const reopenApproval = (rejectedRequestId: string) => {
    const fn = window.nexgraph.agent.reopenApproval
    if (!fn) {
      setError(msg('Chưa hỗ trợ mở lại đề xuất đã từ chối.'))
      return
    }
    reopeningRef.current = true
    void fn(projectId, rejectedRequestId)
      .then((reopened) => {
        if (!mounted.current) return
        if (!reopened) {
          setError(msg('Không thể mở lại đề xuất này (phiên hoặc chế độ đã thay đổi).'))
          return
        }
        reopenedIdsRef.current.add(reopened.id)
        setRejectedApprovals((prev) => prev.filter((item) => item.request.id !== rejectedRequestId))
        setApprovals((cur) => (cur.some((a) => a.id === reopened.id) ? cur : [...cur, reopened]))
      })
      .catch((e) => {
        if (mounted.current) setError(errorMessage(e))
      })
      .finally(() => {
        reopeningRef.current = false
      })
  }

  const loadToolPolicy = async (): Promise<ToolPolicyMetadataView> => {
    const fn = window.nexgraph.agent.toolPolicy
    if (!fn) throw msgError('Chưa hỗ trợ đọc ma trận quyền công cụ')
    const report = await fn(projectId)
    if (mounted.current) setPolicyReport(report)
    return report
  }

  const toggleWorkspaceTrust = async (trusted: boolean): Promise<void> => {
    const fn = window.nexgraph.agent.setWorkspaceTrust
    if (!fn) {
      const err = msgError('Chưa hỗ trợ cập nhật trạng thái tin cậy workspace.')
      if (mounted.current) setError(errorMessage(err))
      throw err
    }
    try {
      await fn(projectId, trusted)
      if (window.nexgraph.agent.toolPolicy) {
        await loadToolPolicy()
      }
    } catch (e) {
      if (mounted.current) setError(errorMessage(e))
      throw e
    }
  }

  const changeModel = async (key: string) => {
    if (busy || checking) return
    setChecking(true)
    try {
      const selected = models.find((model) => `${model.provider}\n${model.id}` === key)
      if (!selected) return
      await window.nexgraph.auth.selectModel(selected.provider, selected.id)
      applySettings(await window.nexgraph.ai.getSettings())
      await work.restore()
    } catch (e) { setError(errorMessage(e)) }
    finally { setChecking(false) }
  }

  const attachEditor = () => {
    const item = getEditorContext?.()
    if (item) {
      setAttachments((current) => resetViewSummaryConfirmed([...current.filter((attachment) => attachment.kind !== 'file' || item.kind !== 'file' || attachment.file !== item.file), { ...item }]))
      setFileContext(undefined)
    } else setFileContext(activeFile)
    inputRef.current?.focus()
  }

  const removeViewEntity = useCallback((attachmentIndex: number, entityId: string) => {
    setAttachments((current) => current.flatMap((item, idx) => {
      if (idx !== attachmentIndex || item.kind !== 'view' || !Array.isArray(item.entityIds)) return [item]
      const remaining = item.entityIds.filter((id) => id !== entityId)
      const { summaryConfirmed: _ignored, ...rest } = item
      return [{ ...rest, entityIds: remaining }]
    }))
  }, [])

  const confirmViewSummary = useCallback((attachmentIndex: number) => {
    setAttachments((current) => current.map((item, idx) => {
      if (idx !== attachmentIndex || item.kind !== 'view') return item
      return { ...item, summaryConfirmed: true }
    }))
  }, [])

  const createInvestigationQuestion = useCallback(async (req: CreateInvestigationQuestionRequest): Promise<boolean> => {
    const saveFn = window.nexgraph.study?.saveInvestigation
    if (!saveFn) {
      if (mounted.current) setError(msg('Chưa hỗ trợ lưu sổ điều tra.'))
      return false
    }
    const cleanTitle = req.claimText.trim().slice(0, 120) || 'Câu hỏi điều tra mới'
    try {
      await saveFn(req.projectId, {
        title: cleanTitle,
        status: 'open',
        hypothesis: req.claimText,
        questions: [{ id: req.claimId || 'q-1', text: req.claimText, open: true }],
        evidence: req.citations.map((cit, idx) => ({
          id: `ev-${idx + 1}`,
          role: cit.role,
          label: `${cit.file}:${cit.start}`,
          file: cit.file,
          line: cit.start,
          endLine: cit.end,
          note: cit.reason ?? null
        })),
        old_content: '',
        new_content: req.claimText,
        shared: true
      })
      onOpenStudyInvestigation?.()
      return true
    } catch (err) {
      if (mounted.current) setError(errorMessage(err))
      return false
    }
  }, [onOpenStudyInvestigation])

  const markClaimStatus = useCallback((req: MarkClaimStatusRequest) => {
    const nextRole: ClaimRole = req.status === 'incorrect'
      ? 'contradicting'
      : req.status === 'missing'
        ? 'unknown'
        : req.status
    setMsgs((current) => current.map((m) => {
      if (m.role !== 'assistant' || m.id !== req.messageId || !m.claims) return m
      return {
        ...m,
        claims: m.claims.map((claim) => claim.claimId === req.claimId
          ? {
              ...claim,
              claimRole: nextRole,
              claimSupported: nextRole === 'supporting',
              questionOpen: nextRole !== 'supporting'
            }
          : claim)
      }
    }))
  }, [])

  const sendNow = async (item: QueuedPrompt) => {
    let targetItem = item
    updateQueue((items) => removeQueued(items, targetItem.id))
    queueReady.current = false
    const current = turn.current
    const running = activeRun.current
    if (current) current.cancelled = true
    const generation = projectGeneration.current
    setStopping(true)
    try {
      if (current || running) await window.nexgraph.agent.abort(projectId)
      if (running) await running
      if (!mounted.current || generation !== projectGeneration.current) return
      if (activeRun.current === running) activeRun.current = null
      if (turn.current === current && current) end()
      if (targetItem.sessionId === null && current?.sessionId) targetItem = { ...targetItem, sessionId: current.sessionId }
      if (!visible.current) { updateQueue((items) => [targetItem, ...items]); return }
      await sendDraft(targetItem, targetItem)
    } catch (e) {
      if (mounted.current && generation === projectGeneration.current) { updateQueue((items) => [targetItem, ...items]); setError(errorMessage(e)) }
    } finally {
      if (mounted.current && generation === projectGeneration.current) setStopping(false)
    }
  }

  const onConnected = () => {
    setConnect(false)
    void Promise.all([window.nexgraph.ai.getSettings(), window.nexgraph.auth.models()])
      .then(async ([settings, available]) => { if (!mounted.current) return; applySettings(settings); setModels(available); await work.restore() })
      .catch((e) => setError(errorMessage(e)))
  }

  const editQueued = (item: QueuedPrompt) => {
    const savedDraft = editingQueue?.draft ?? composerRef.current
    setEditingQueue({ id: item.id, draft: savedDraft })
    setComposer(item)
    inputRef.current?.focus()
  }

  const cancelEditQueue = () => {
    if (!editingQueue) return
    setComposer(editingQueue.draft)
    setEditingQueue(null)
    setQueueWake((count) => count + 1)
  }

  useEffect(() => {
    if (!lazy || bootstrapped || !activated) return
    if (error || (mode !== null && cfg !== null && !work.loading)) {
      setBootstrapped(true)
    }
  }, [lazy, bootstrapped, activated, error, mode, cfg, work.loading])

  const bootstrapping = lazy && activated && !bootstrapped && !error
  const modeLocked = changingMode || checking || work.pending || work.loading
  const composerLocked = dormant || bootstrapping ? false : (!configured || !mode || modeLocked || stopping || (mode === 'edit' && toolsUnavailable))
  const workLocked = busy || checking || work.pending || work.loading
  const sessionTitle = work.sessions.find((session) => session.id === work.sessionId)?.title
  alertTitle.current = sessionTitle ?? projectName
  const modeHint = mode === 'edit' ? (work.execution.policy === 'auto' ? tr('Tự động sửa mã trong phạm vi đã cấp quyền.') : vi.agent.editHint) : mode === 'plan' ? tr('Phân tích đồ thị và lập kế hoạch triển khai, chỉ đọc.') : vi.agent.askHint
  const attachedFile = attachments.find((item) => item.kind === 'file')
  const selectedModelInfo = availableModels.find((m) => m.provider === cfg?.provider && m.id === cfg?.model)
  const knownWindow = work.context?.window ?? selectedModelInfo?.contextWindow ?? null
  const effectiveContext = work.context ?? (
    knownWindow && knownWindow > 0 ? { tokens: work.usage.inputTokens, window: knownWindow } : null
  )

  return {
    dormant, activate, view, setView, cfg, configured, msgs, text, setText, cursor, setCursor,
    fileContext, setFileContext, attachments, setAttachments, images, setImages, stagingImages, setStagingImages,
    sessionQueue, editingQueue, editQueued, cancelEditQueue, removeQueuedItem: (itemId: number) => updateQueue((items) => removeQueued(items, itemId)),
    stopping, connect, setConnect, savedOpen, setSavedOpen, availableModels, toolsUnavailable,
    busy, tool, error, setError, checking, openTools, setOpenTools,
    draft, approvals, rejectedApprovals, policyReport, mode, changingMode, modeLocked, composerLocked, workLocked, bootstrapping,
    profiles, activeProfile, disabledTools, work, effectiveContext, sessionTitle, modeHint, attachedFile,
    contextPreview, contextPreviewLoading, contextPreviewError, summaryGateLocked, removeViewEntity, confirmViewSummary,
    messagesRef, inputRef, modelSelectRef, followMessages,
    pickProfile, attachEditor, changeModel, stop, sendNow, executeSlash, submit, highlight, decide, reopenApproval, loadToolPolicy, toggleWorkspaceTrust, onConnected,
    createInvestigationQuestion, markClaimStatus
  }
}
