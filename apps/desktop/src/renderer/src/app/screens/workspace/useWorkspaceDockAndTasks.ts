import { useEffect, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react'
import type { TaskDefinition } from '@nexgraph/contracts/api'
import type { AgentContextItem, AgentMode, ChatPlacement, ContextPreviewKind } from '@nexgraph/contracts/agent-types'
import type { CreatePinnedReportInput } from '@nexgraph/contracts/view-shell'
import type { ViewAskContext } from '../../../shared/ui/ViewShell'
import type { AgentAskRequest } from '../../../features/agent/agentPanelModel'
import { beginAgentDockMove } from '../../../features/agent/useAgentController'
import { sharedPreviewMedia } from '../../../features/agent/agentActivity'
import { readTaskHistory, rememberTask } from '../../../features/terminal/TaskPicker'
import { debugKindOf } from '../../../features/debug/DebugPanel'
import { setDebugOpener, setDebugProject, useDebugState } from '../../../features/debug/debugState'
import { useCollab } from '../../../features/collab/collab'
import { getActiveEditor } from '../../../features/editor/activeEditor'
import { getWorkbenchPanel } from '../../workbenchPanels'
import { openThemePicker } from '../../layout/ThemePicker'
import { getExplorerOpen, setChatDock, useChatDock } from '../../../shared/lib/layoutPrefs'
import { errorMsg } from '../../../shared/lib/errorText'
import { msg, type Message } from '../../../shared/lib/messages'
import { tr } from '../../../i18n/strings'
import type { InitialTab, Panel, Tab, TerminalState } from './types'

interface UseWorkspaceDockAndTasksOptions {
  projectId: string
  initialTab?: InitialTab
  hosted: boolean
  tab: Tab
  lastMain: Tab
  activeFile?: string
  setTab: Dispatch<SetStateAction<Tab>>
  openCode: (file: string, line?: number, lineEnd?: number, column?: number, record?: boolean) => void
  setFeedback: (message: Message | null) => void
}

/**
 * Quản lý các bảng phụ và trạng thái bố cục của Không gian làm việc:
 * thanh công cụ trái, khung Trợ lý AI (dock trái/phải), terminal, task runner, gỡ lỗi và cộng tác LAN.
 */
export function useWorkspaceDockAndTasks({
  projectId,
  initialTab,
  hosted,
  tab,
  lastMain,
  activeFile,
  setTab,
  openCode,
  setFeedback
}: UseWorkspaceDockAndTasksOptions) {
  const chatDock = useChatDock()
  // Kiểu Wu (trái): khung chat dùng chung chỗ với bảng công cụ nên mặc định đóng để cây tệp hiện trước.
  const [chatOpen, setChatOpen] = useState(
    () => !hosted && chatDock === 'right' && (window.matchMedia?.('(min-width: 980px)').matches ?? true)
  )
  const toggleDock = () => {
    beginAgentDockMove(projectId)
    setChatDock(chatDock === 'left' ? 'right' : 'left')
  }
  const leftChat = !hosted && chatOpen && chatDock === 'left'

  // Cây dùng cùng bảng duyệt tệp ở cả ứng dụng độc lập và Code-OSS.
  const [panel, setPanel] = useState<Panel | null>((!hosted && getExplorerOpen()) || initialTab === 'tree' ? 'explorer' : null)
  const previousPanel = useRef<Panel>('explorer')
  useEffect(() => { if (panel) previousPanel.current = panel }, [panel])

  // Ở bên trái, mở một bảng công cụ (cây tệp, ảnh hưởng…) thì nhường chỗ: đóng khung chat. Chỉ chạy khi bảng đổi.
  const dockRef = useRef(chatDock)
  dockRef.current = chatDock
  useEffect(() => { if (panel && dockRef.current === 'left') setChatOpen(false) }, [panel])

  const [findFocus, setFindFocus] = useState(0)
  const [zoomPane, setZoomPane] = useState(false)
  const [centered, setCentered] = useState(false)
  const [connectOpenCode, setConnectOpenCode] = useState(false)
  const [finder, setFinder] = useState(false)
  const [worktrees, setWorktrees] = useState(false)
  const [joining, setJoining] = useState(false)

  // NG-ACT-1 / PR-4: "Hỏi Nex" / Advisor điền câu hỏi (+ chế độ và ngữ cảnh tùy chọn) vào ô chat của agent (không tự gửi).
  const askSeq = useRef(0)
  const [ask, setAsk] = useState<AgentAskRequest | null>(null)
  const askNex = (text: string, opts?: { mode?: AgentMode; context?: AgentContextItem; contexts?: AgentContextItem[] }) => {
    setAsk({
      text,
      nonce: ++askSeq.current,
      ...(opts?.mode ? { mode: opts.mode } : {}),
      ...(opts?.context ? { context: opts.context } : {}),
      ...(opts?.contexts?.length ? { contexts: opts.contexts } : {})
    })
    setChatOpen(true)
  }

  const askNexAboutView = (viewCtx: ViewAskContext, customPrompt?: string) => {
    const title = viewCtx.title?.trim() || viewCtx.viewId
    const prompt = customPrompt ?? tr('Giải thích và phân tích góc nhìn "{title}" trong dự án này.', { title })
    askNex(prompt, {
      mode: 'ask',
      context: {
        kind: 'view',
        viewId: viewCtx.viewId,
        title,
        summary: viewCtx.summary ?? '',
        ...(viewCtx.filters ? { filters: viewCtx.filters } : {}),
        ...(viewCtx.entityIds ? { entityIds: viewCtx.entityIds } : {})
      }
    })
  }

  const askNexToDraw = (viewCtxOrTitle: ViewAskContext | string, prompt?: string) => {
    const isString = typeof viewCtxOrTitle === 'string'
    const title = isString ? viewCtxOrTitle : (viewCtxOrTitle.title?.trim() || viewCtxOrTitle.viewId)
    const defaultPrompt = tr('Hãy vẽ sơ đồ Mermaid (trong khối ```mermaid) minh họa "{title}".', { title })
    if (isString) {
      askNex(prompt ?? defaultPrompt, { mode: 'ask' })
      return
    }
    askNexAboutView(viewCtxOrTitle, prompt ?? defaultPrompt)
  }

  const pinToReport = async (input: CreatePinnedReportInput) => {
    const pinFn = window.nexgraph.report?.pin
    if (!pinFn) return null
    try {
      const created = await pinFn(projectId, input)
      setFeedback(msg('Đã ghim "{title}" vào Báo cáo.', { title: created.title }))
      return created
    } catch (err) {
      setFeedback(errorMsg(err))
      return null
    }
  }

  const togglePanel = (key: string) => {
    if (key === 'agent') return setChatOpen((v) => !v)
    const entry = getWorkbenchPanel(key)
    if (!entry || entry.group === 'dock') return
    if (leftChat) {
      setChatOpen(false)
      setPanel(key as Panel)
    } else setPanel((cur) => cur === key ? null : key as Panel)
  }

  // Gỡ lỗi: tệp đích là tệp .js/.py mở gần nhất; phiên sống ngoài bảng (state/debugState) nên phím F5… dùng được khi bảng đóng.
  const debugState = useDebugState()
  const [debugTarget, setDebugTarget] = useState<string | undefined>(undefined)
  useEffect(() => { setDebugProject(projectId) }, [projectId])
  useEffect(() => {
    if (debugKindOf(activeFile) && debugState.status === 'idle') setDebugTarget(activeFile)
  }, [activeFile, debugState.status])
  useEffect(() => {
    setDebugOpener((file, line) => openCode(file, line))
    return () => setDebugOpener(null)
  }, [openCode])

  // Cộng tác LAN: chia sẻ tệp đang mở hoặc tham gia phiên của máy khác (thẻ "collab").
  const collab = useCollab()
  useEffect(() => {
    if (collab.role !== 'guest' && tab === 'collab') setTab(lastMain)
  }, [collab.role, tab, lastMain, setTab])

  // Terminal: 'closed' chưa mở (không có phiên), 'hidden' ẩn nhưng phiên vẫn chạy như Wu.
  const [terminal, setTerminal] = useState<TerminalState>('closed')
  const [terminalNew, setTerminalNew] = useState(0)
  const [taskPicker, setTaskPicker] = useState(false)
  const [taskHistory, setTaskHistory] = useState(() => readTaskHistory(projectId))
  const [taskRequest, setTaskRequest] = useState<{ seq: number; task?: TaskDefinition; command?: string } | null>(null)
  const taskSequence = useRef(0)
  const lastTask = useRef<{ task?: TaskDefinition; command?: string } | null>(null)
  const taskProject = useRef(projectId)
  taskProject.current = projectId

  useEffect(() => {
    lastTask.current = null
    setTaskRequest(null)
    setTaskHistory(readTaskHistory(projectId))
  }, [projectId])

  const queueTask = (request: { task?: TaskDefinition; command?: string }) => {
    lastTask.current = request
    setTaskRequest({ seq: ++taskSequence.current, ...request })
    setTerminal('open')
  }

  const runTask = async (task: TaskDefinition, oneshot: boolean) => {
    const api = window.nexgraph.tasks
    if (!api) return
    const pid = projectId
    const editor = getActiveEditor()
    const file = activeFile
    const line = editor && editor.file === file ? editor.handle.getPosition?.()?.line : undefined
    try {
      // REV-13: lệnh gõ tay không phải task của dự án nên không xin chữ ký; gõ vào shell như người dùng.
      if (oneshot) {
        setTaskHistory(rememberTask(pid, task, true))
        queueTask({ command: task.command })
        return
      }
      const resolved = await api.resolve(pid, task, { file, line })
      if (taskProject.current !== pid) return
      setTaskHistory(rememberTask(pid, task, oneshot))
      queueTask({ task: resolved })
    } catch (e) {
      if (taskProject.current === pid) setFeedback(errorMsg(e))
    }
  }

  const rerunTask = async () => {
    if (lastTask.current) return queueTask(lastTask.current)
    const recent = taskHistory[0]
    if (!recent) return setTaskPicker(true)
    try {
      if (recent.oneshot) return queueTask({ command: recent.command })
      const task = (await window.nexgraph.tasks?.list(projectId))?.find((item) => item.label === recent.label && item.command === recent.command)
      if (task) await runTask(task, false)
      else setTaskPicker(true)
    } catch (e) {
      setFeedback(errorMsg(e))
    }
  }

  const docked = useRef<{
    saved: { panel: Panel | null; chatOpen: boolean; terminal: TerminalState }
    hidden: { panel: Panel | null; chatOpen: boolean; terminal: TerminalState }
  } | null>(null)

  useEffect(() => {
    const snapshot = docked.current
    if (snapshot && (panel !== snapshot.hidden.panel || chatOpen !== snapshot.hidden.chatOpen || terminal !== snapshot.hidden.terminal)) {
      docked.current = null
    }
  }, [panel, chatOpen, terminal])

  const toggleAllDocks = () => {
    const snapshot = docked.current
    if (snapshot) {
      docked.current = null
      setPanel(snapshot.saved.panel)
      setChatOpen(snapshot.saved.chatOpen)
      setTerminal(snapshot.saved.terminal)
    } else {
      const nextHidden = { panel: null, chatOpen: false, terminal: terminal === 'closed' ? 'closed' as const : 'hidden' as const }
      docked.current = { saved: { panel, chatOpen, terminal }, hidden: nextHidden }
      setPanel(nextHidden.panel)
      setChatOpen(nextHidden.chatOpen)
      setTerminal(nextHidden.terminal)
    }
  }

  const lastPicker = useRef<'theme' | 'file' | 'task' | 'worktree'>('file')
  useEffect(() => {
    if (finder) lastPicker.current = 'file'
    else if (taskPicker) lastPicker.current = 'task'
    else if (worktrees) lastPicker.current = 'worktree'
  }, [finder, taskPicker, worktrees])

  const openTheme = () => {
    lastPicker.current = 'theme'
    openThemePicker()
  }

  return {
    chatDock,
    chatOpen,
    setChatOpen,
    toggleDock,
    leftChat,
    panel,
    setPanel,
    previousPanel,
    togglePanel,
    findFocus,
    setFindFocus,
    zoomPane,
    setZoomPane,
    centered,
    setCentered,
    connectOpenCode,
    setConnectOpenCode,
    finder,
    setFinder,
    worktrees,
    setWorktrees,
    joining,
    setJoining,
    ask,
    askNex,
    askNexAboutView,
    askNexToDraw,
    pinToReport,
    debugState,
    debugTarget,
    collab,
    terminal,
    setTerminal,
    terminalNew,
    setTerminalNew,
    taskPicker,
    setTaskPicker,
    taskHistory,
    taskRequest,
    setTaskRequest,
    runTask,
    rerunTask,
    toggleAllDocks,
    lastPicker,
    openTheme
  }
}

// --- J10: Trạng thái chuyển vùng dock ↔ giữa (không huỷ controller) & Preview Overlay cô lập bằng `inert` ---

export type PreviewOverlayState = {
  handleId: string
  kind: ContextPreviewKind
  file: string
  title: string
  line?: number
  lineEnd?: number
  text?: string
  before?: string
  after?: string
  imageUrl?: string
  pinnedSentences: string[]
}

export type OpenPreviewOverlayRequest = Omit<PreviewOverlayState, 'handleId' | 'pinnedSentences'> & {
  handleId?: string
  pinnedSentences?: string[]
}

type ProjectWorkspaceOverlayStore = {
  placement: ChatPlacement
  dockSlot: HTMLElement | null
  centerSlot: HTMLElement | null
  stableContainer: HTMLDivElement | null
  previewOverlay: PreviewOverlayState | null
  revokedHandles: Set<string>
  revokedFiles: Set<string>
  listeners: Set<() => void>
}

const OVERLAY_STORE_KEY = '__nexgraphWorkspaceOverlayStores__'
const projectStores: Map<string, ProjectWorkspaceOverlayStore> = (() => {
  const host = globalThis as Record<string, unknown>
  const existing = host[OVERLAY_STORE_KEY]
  if (existing instanceof Map) return existing as Map<string, ProjectWorkspaceOverlayStore>
  const created = new Map<string, ProjectWorkspaceOverlayStore>()
  host[OVERLAY_STORE_KEY] = created
  return created
})()
let handleSeq = 0

function getProjectStore(projectId: string): ProjectWorkspaceOverlayStore {
  let store = projectStores.get(projectId)
  if (!store) {
    store = {
      placement: 'dock',
      dockSlot: null,
      centerSlot: null,
      stableContainer: null,
      previewOverlay: null,
      revokedHandles: new Set(),
      revokedFiles: new Set(),
      listeners: new Set()
    }
    projectStores.set(projectId, store)
  }
  return store
}

function notifyProjectStore(projectId: string): void {
  const store = projectStores.get(projectId)
  if (!store) return
  for (const listener of store.listeners) listener()
}

function syncChatPortalContainer(projectId: string): void {
  const store = getProjectStore(projectId)
  const container = store.stableContainer
  if (!container) return
  const target = store.placement === 'center' && store.centerSlot ? store.centerSlot : store.dockSlot
  if (target && container.parentElement !== target) {
    target.appendChild(container)
  }
}

export function getOrCreateStableChatContainer(projectId: string): HTMLDivElement | null {
  if (typeof document === 'undefined') return null
  const store = getProjectStore(projectId)
  if (!store.stableContainer) {
    const el = document.createElement('div')
    el.className = 'ws-chat-portal-inner'
    store.stableContainer = el
    syncChatPortalContainer(projectId)
  }
  return store.stableContainer
}

export function registerChatPortalContainer(
  projectId: string,
  container: HTMLDivElement | null,
  expected?: HTMLDivElement | null
): void {
  const store = getProjectStore(projectId)
  if (container) {
    store.stableContainer = container
    syncChatPortalContainer(projectId)
    return
  }
  if (!expected || store.stableContainer === expected) {
    store.stableContainer?.remove()
    store.stableContainer = null
  }
}

export function registerDockChatSlot(
  projectId: string,
  el: HTMLElement | null,
  expected?: HTMLElement | null
): void {
  const store = getProjectStore(projectId)
  if (el === null && expected && store.dockSlot !== expected) return
  store.dockSlot = el
  syncChatPortalContainer(projectId)
}

export function registerCenterChatSlot(
  projectId: string,
  el: HTMLElement | null,
  expected?: HTMLElement | null
): void {
  const store = getProjectStore(projectId)
  if (el === null && expected && store.centerSlot !== expected) return
  store.centerSlot = el
  syncChatPortalContainer(projectId)
}

export function setChatPlacement(projectId: string, placement: ChatPlacement): void {
  const store = getProjectStore(projectId)
  if (store.placement === placement) return
  beginAgentDockMove(projectId)
  store.placement = placement
  syncChatPortalContainer(projectId)
  notifyProjectStore(projectId)
}

export function toggleChatPlacement(projectId: string): ChatPlacement {
  const store = getProjectStore(projectId)
  const next: ChatPlacement = store.placement === 'dock' ? 'center' : 'dock'
  setChatPlacement(projectId, next)
  return next
}

export function useChatPlacement(projectId: string): ChatPlacement {
  return useSyncExternalStore(
    (cb) => {
      const store = getProjectStore(projectId)
      store.listeners.add(cb)
      return () => { store.listeners.delete(cb) }
    },
    () => getProjectStore(projectId).placement,
    () => 'dock'
  )
}

function disposePreviewMedia(overlay: PreviewOverlayState | null): void {
  if (!overlay) return
  if (overlay.imageUrl?.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try { URL.revokeObjectURL(overlay.imageUrl) } catch { /* bỏ qua lỗi môi trường test */ }
  }
  sharedPreviewMedia.revokeByFile(overlay.file)
}

export function openPreviewOverlay(
  projectId: string,
  req: OpenPreviewOverlayRequest
): { ok: true; handleId: string } | { ok: false; reason: 'revoked' } {
  const store = getProjectStore(projectId)
  if ((req.handleId && store.revokedHandles.has(req.handleId)) || store.revokedFiles.has(req.file)) {
    return { ok: false, reason: 'revoked' }
  }
  disposePreviewMedia(store.previewOverlay)
  const handleId = req.handleId ?? `prev_${++handleSeq}`
  store.previewOverlay = {
    handleId,
    kind: req.kind,
    file: req.file,
    title: req.title,
    line: req.line,
    lineEnd: req.lineEnd,
    text: req.text,
    before: req.before,
    after: req.after,
    imageUrl: req.imageUrl,
    pinnedSentences: req.pinnedSentences ? [...req.pinnedSentences] : []
  }
  notifyProjectStore(projectId)
  return { ok: true, handleId }
}

export function closePreviewOverlay(projectId: string): void {
  const store = getProjectStore(projectId)
  if (!store.previewOverlay) return
  store.revokedHandles.add(store.previewOverlay.handleId)
  disposePreviewMedia(store.previewOverlay)
  store.previewOverlay = null
  notifyProjectStore(projectId)
}

export function revokePreviewAccess(projectId: string, target: { handleId?: string; file?: string }): void {
  const store = getProjectStore(projectId)
  if (target.handleId) store.revokedHandles.add(target.handleId)
  if (target.file) {
    store.revokedFiles.add(target.file)
    sharedPreviewMedia.revokeByFile(target.file)
  }
  if (
    store.previewOverlay &&
    ((target.handleId && store.previewOverlay.handleId === target.handleId) ||
      (target.file && store.previewOverlay.file === target.file))
  ) {
    store.revokedHandles.add(store.previewOverlay.handleId)
    disposePreviewMedia(store.previewOverlay)
    store.previewOverlay = null
  }
  notifyProjectStore(projectId)
}

export function pinPreviewSentence(projectId: string, sentence: string): void {
  const clean = sentence.trim()
  if (!clean) return
  const store = getProjectStore(projectId)
  if (!store.previewOverlay) return
  if (!store.previewOverlay.pinnedSentences.includes(clean)) {
    store.previewOverlay = {
      ...store.previewOverlay,
      pinnedSentences: [...store.previewOverlay.pinnedSentences, clean]
    }
    notifyProjectStore(projectId)
  }
}

export function usePreviewOverlay(projectId: string): PreviewOverlayState | null {
  return useSyncExternalStore(
    (cb) => {
      const store = getProjectStore(projectId)
      store.listeners.add(cb)
      return () => { store.listeners.delete(cb) }
    },
    () => getProjectStore(projectId).previewOverlay,
    () => null
  )
}

export function releaseProjectOverlayStore(projectId: string): void {
  const store = projectStores.get(projectId)
  if (!store) return
  disposePreviewMedia(store.previewOverlay)
  store.previewOverlay = null
  store.revokedHandles.clear()
  store.revokedFiles.clear()
  // Chỉ xoá hẳn slot/container khi không còn WorkspaceChatDock/WorkspaceMainViews nào đang gắn
  // (tránh StrictMode double-invoke hoặc key-remount xoá mất dockSlot/stableContainer của bản sống).
  if (!store.dockSlot && !store.centerSlot && store.listeners.size === 0) {
    store.placement = 'dock'
    store.stableContainer?.remove()
    store.stableContainer = null
    projectStores.delete(projectId)
  }
}

export function resetWorkspaceOverlayStoreForTest(projectId?: string): void {
  if (projectId) {
    const store = projectStores.get(projectId)
    if (store) disposePreviewMedia(store.previewOverlay)
    projectStores.delete(projectId)
    return
  }
  for (const store of projectStores.values()) disposePreviewMedia(store.previewOverlay)
  projectStores.clear()
}
