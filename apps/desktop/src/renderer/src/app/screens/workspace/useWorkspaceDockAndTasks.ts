import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { TaskDefinition } from '@nexgraph/contracts/api'
import { readTaskHistory, rememberTask } from '../../../features/terminal/TaskPicker'
import { debugKindOf } from '../../../features/debug/DebugPanel'
import { setDebugOpener, setDebugProject, useDebugState } from '../../../features/debug/debugState'
import { useCollab } from '../../../features/collab/collab'
import { getActiveEditor } from '../../../features/editor/activeEditor'
import { getWorkbenchPanel } from '../../workbenchPanels'
import { openThemePicker } from '../../layout/ThemePicker'
import { getExplorerOpen, setChatDock, setChatWidth, useChatDock, useChatWidth } from '../../../shared/lib/layoutPrefs'
import { errorMsg } from '../../../shared/lib/errorText'
import type { Message } from '../../../shared/lib/messages'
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
 * thanh công cụ trái, khung Trợ lý AI (dock trái/phải, kéo độ rộng), terminal, task runner, gỡ lỗi và cộng tác LAN.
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
  const chatWidth = useChatWidth()
  const resize = useRef<{ x: number; width: number } | null>(null)
  // Cửa sổ hẹp thì khung chat không được chiếm quá nửa; giới hạn 300–640 do kho tuỳ chọn tự áp.
  const saveChatWidth = (width: number) => setChatWidth(Math.min(width, Math.max(300, window.innerWidth - 560)))
  const toggleDock = () => setChatDock(chatDock === 'left' ? 'right' : 'left')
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

  // NG-ACT-1: "Hỏi Nex" điền câu hỏi vào ô chat của agent (không tự gửi), nonce đổi mỗi lần bấm.
  const askSeq = useRef(0)
  const [ask, setAsk] = useState<{ text: string; nonce: number } | null>(null)
  const askNex = (text: string) => {
    setAsk({ text, nonce: ++askSeq.current })
    setChatOpen(true)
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
    chatWidth,
    saveChatWidth,
    toggleDock,
    leftChat,
    resize,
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
