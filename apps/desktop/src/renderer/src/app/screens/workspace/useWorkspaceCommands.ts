import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { GraphEdge, GraphNode } from '@nexgraph/contracts/graph-types'
import type { HostCommand } from '@nexgraph/contracts/api'
import type { AgentInspection } from '../../../features/agent/useAgentWorkbench'
import { clearNotifications, notify, toggleNotifications } from '../../../shared/ui/NotificationCenter'
import { debugKindOf } from '../../../features/debug/DebugPanel'
import { clearAllBreakpoints, debugStep, pauseDebugging, restartDebugging, startDebugging, stopDebugging, type DebugStatus } from '../../../features/debug/debugState'
import { leaveSession, shareActiveFile, type CollabState } from '../../../features/collab/collab'
import { getWorkbenchPanel } from '../../workbenchPanels'
import { registerFileMenuActions } from '../../fileMenuActions'
import { runCommand, useCommand } from '../../../shared/lib/commands'
import { getFileSaver, revertFile, saveAllFiles } from '../../../features/editor/fileSaveRegistry'
import { setChatDock } from '../../../shared/lib/layoutPrefs'
import { getActiveEditor } from '../../../features/editor/activeEditor'
import { listBookmarks } from '../../../features/editor/bookmarks'
import { navigationBack, navigationForward, type NavigationEntry } from '../../../features/editor/navigationHistory'
import { errorText } from '../../../shared/lib/errorText'
import { mergeExcerpts, requestMultiBuffer, type MultiBufferRequest } from '../../../features/editor/multiBuffer'
import { confirmAction } from '../../../shared/ui/ConfirmDialog'
import { msg, type Message } from '../../../shared/lib/messages'
import { tr } from '../../../i18n/strings'
import { diffKey, isMarkdownFile, MAIN_TABS, type DiffTab, type MainTab, type OpenFile, type Panel, type SplitSide, type Tab, type TerminalState } from './types'

interface UseWorkspaceCommandsOptions {
  projectId: string
  hosted: boolean
  hidden: boolean
  initialCommand?: HostCommand
  tab: Tab
  setTab: Dispatch<SetStateAction<Tab>>
  lastMain: Tab
  activeFile?: string
  previewFile?: string
  files: OpenFile[]
  orderedFiles: OpenFile[]
  pinned: ReadonlySet<string>
  dirtyFiles: ReadonlySet<string>
  diffs: DiffTab[]
  multiBuffers: MultiBufferRequest[]
  setPreviews: Dispatch<SetStateAction<string[]>>
  setInspections: Dispatch<SetStateAction<AgentInspection[]>>
  setSide: Dispatch<SetStateAction<string | null>>
  setPreviewSide: Dispatch<SetStateAction<string | null>>
  openCode: (file: string, line?: number, lineEnd?: number, column?: number, record?: boolean) => void
  closeFile: (file: string) => void
  closePreview: (file: string) => void
  closeDiff: (d: DiffTab) => void
  closeMulti: (request: MultiBufferRequest) => void
  togglePinned: (file: string) => void
  toggleLocked: (file: string) => void
  cycleFiles: (step: number) => void
  activateFile: (index: number) => void
  reopenClosedTab: () => void
  splitTo: (direction: SplitSide) => void
  guardLeave: (go?: () => void) => (() => void) | undefined
  onBack?: () => void
  onOpenSettings?: (page?: string) => void
  openWorkspaceSettings?: (page?: string) => void
  onOpenProjects?: () => void
  openWorktree?: (path: string) => void
  chatDock: 'left' | 'right'
  leftChat: boolean
  setChatOpen: Dispatch<SetStateAction<boolean>>
  panel: Panel | null
  setPanel: Dispatch<SetStateAction<Panel | null>>
  previousPanel: MutableRefObject<Panel>
  togglePanel: (key: string) => void
  setFindFocus: Dispatch<SetStateAction<number>>
  setFinder: Dispatch<SetStateAction<boolean>>
  setWorktrees: Dispatch<SetStateAction<boolean>>
  setJoining: Dispatch<SetStateAction<boolean>>
  setTaskPicker: Dispatch<SetStateAction<boolean>>
  terminal: TerminalState
  setTerminal: Dispatch<SetStateAction<TerminalState>>
  setTerminalNew: Dispatch<SetStateAction<number>>
  rerunTask: () => Promise<void>
  toggleAllDocks: () => void
  setZoomPane: Dispatch<SetStateAction<boolean>>
  setCentered: Dispatch<SetStateAction<boolean>>
  lastPicker: MutableRefObject<'theme' | 'file' | 'task' | 'worktree'>
  openTheme: () => void
  debugStatus: DebugStatus
  debugTarget?: string
  collab: CollabState
  hasPages?: boolean
  prsAvailable?: boolean
  selectView: (view: MainTab | 'tree') => void
  highlightFromChat: (nodes: GraphNode[], edges: GraphEdge[], note: string | null) => void
  exportCurrent: () => void
  onReindex?: () => void
  onOpenIndexOptions?: () => void
  onRecluster?: () => void
  onAskGraphCommand?: () => void
  onShortestPath?: () => void
  onOpenIntegrations?: () => void
  onVerify?: () => void
  setFeedback: (message: Message | null) => void
}

function focusPart(step: number) {
  const parts = Array.from(document.querySelectorAll<HTMLElement>(
    '.workspace-shell > [data-ws-part]:not([data-ws-part="center"]), .workspace-shell .ws-head, .workspace-shell .canvas-wrap'
  )).filter((part) => !part.hidden && !part.querySelector(':scope > [hidden]'))
  if (!parts.length) return
  const current = parts.findIndex((part) => part.contains(document.activeElement))
  const index = current < 0 ? (step > 0 ? -1 : 0) : current
  const part = parts[(index + step + parts.length) % parts.length]
  const target = part.querySelector<HTMLElement>('button, [tabindex="0"], input, textarea') ?? (part.tabIndex >= 0 ? part : null)
  target?.focus()
}

/**
 * Đăng ký bảng lệnh, phím tắt, hành động menu Tệp và cầu lệnh từ host mở rộng cho Không gian làm việc.
 */
export function useWorkspaceCommands(o: UseWorkspaceCommandsOptions) {
  const host = window.nexgraph?.host
  const hostInitialHandled = useRef(false)
  const applyHostCommandRef = useRef<(name: string, arg?: unknown) => void>(() => {})
  applyHostCommandRef.current = (c: string, arg?: unknown) => {
    if (c.startsWith('view:')) {
      const view = c.slice(5) as MainTab | 'tree'
      if (view !== 'tree' && !MAIN_TABS.includes(view)) return
      o.selectView(view)
    } else if (c.startsWith('panel:')) {
      const tool = c.slice(6)
      const target = getWorkbenchPanel(tool)
      if (target && target.group !== 'dock') o.setPanel((cur) => cur === tool ? null : tool as Panel)
    } else if (c === 'highlight') {
      const h = arg as { nodes: GraphNode[]; edges: GraphEdge[]; note: string | null } | undefined
      if (Array.isArray(h?.nodes) && Array.isArray(h?.edges)) o.highlightFromChat(h.nodes, h.edges, h.note)
    } else if (c === 'export') o.exportCurrent()
    else if (c === 'overview') o.guardLeave(o.onBack)?.()
    else if (c === 'settings') o.guardLeave(o.onOpenSettings)?.()
  }

  // Đăng ký kênh lệnh từ host chỉ khi đối tượng host đổi; handler mới nhất luôn đọc qua ref để không có stale closure.
  useEffect(() => {
    if (!host) return
    return host.onCommand((c, arg) => applyHostCommandRef.current(c, arg))
  }, [host])

  useEffect(() => {
    if (!o.hosted || !o.initialCommand || hostInitialHandled.current) return
    hostInitialHandled.current = true
    applyHostCommandRef.current(o.initialCommand.name, o.initialCommand.arg)
  }, [o.hosted, o.initialCommand])

  // Menu Tệp mở đường dẫn trong dự án hiện tại.
  useEffect(() => registerFileMenuActions({
    openFile: (_path, relative) => {
      // Chỉ mở được tệp trong dự án đang làm việc; tệp ngoài project cần mở project chứa nó.
      if (!relative) { notify(tr('Chọn tệp trong dự án hiện tại để mở.')); return }
      o.openCode(relative)
    }
  }), [o.openCode])

  // Lệnh cho bảng lệnh và phím tắt (shared/lib/commands.ts); rời màn hình thì hỏi trước nếu còn tệp chưa lưu.
  useCommand('agent.toggle', () => o.setChatOpen((v) => !v), !o.hosted)
  useCommand('file_finder.toggle', () => o.setFinder((v) => !v))
  useCommand('file.new', () => o.setFinder(true))
  useCommand('file.new_dialog', () => o.setFinder(true))
  useCommand('file.open_recent', () => o.setFinder(true))
  useCommand('editor.close_f4', () => runCommand('tab.close'))
  useCommand('file.revert', () => {
    const file = o.activeFile
    if (!file) return
    void confirmAction({
      message: tr('Khôi phục “{path}” về nội dung trên đĩa? Các thay đổi chưa lưu sẽ mất.', { path: file }),
      confirmLabel: tr('Khôi phục'),
      danger: true
    }).then((ok) => {
      if (!ok) return
      // Hoàn tác = đọc lại đúng nội dung đang có trên đĩa; không gọi git.restore (xoá cả thay đổi đã commit).
      void revertFile(o.projectId, file).then((result) => {
        if (result === 'reverted') notify(tr('Đã khôi phục tệp {file}', { file }))
        else if (result === 'unsupported') notify(tr('NexGraph chưa hỗ trợ tính năng này.'))
      }).catch((e) => notify(errorText(e)))
    })
  }, !!o.activeFile)
  useCommand('folder.close', () => o.guardLeave(o.onOpenProjects)?.(), !!o.onOpenProjects)
  useCommand('file.save_all', () => {
    void saveAllFiles(o.projectId, [...o.dirtyFiles]).then((failed) => {
      for (const file of failed) notify(tr('Không lưu được tệp {file}', { file }))
    })
  }, o.dirtyFiles.size > 0)
  useCommand('file.save_as', () => {
    const current = o.activeFile ?? o.previewFile
    if (current) void getFileSaver(o.projectId, current)?.saveAs()
  }, !!(o.activeFile ?? o.previewFile))

  const openHistoryLocation = (entry: NavigationEntry | null) => {
    if (entry) o.openCode(entry.file, entry.line, undefined, entry.column, false)
  }
  useCommand('navigation.back', () => openHistoryLocation(navigationBack(o.projectId)))
  useCommand('navigation.forward', () => openHistoryLocation(navigationForward(o.projectId)))

  useCommand('explorer.toggle', () => o.togglePanel('explorer'))
  useCommand('graph_search.toggle', () => o.togglePanel('search'))
  useCommand('changes.toggle', () => o.togglePanel('changes'))
  useCommand('git_panel.toggle', () => o.togglePanel('git'))
  useCommand('git.worktree', () => o.setWorktrees(true), !!o.openWorktree && !!window.nexgraph.git)

  useCommand('debug.toggle', () => o.togglePanel('debug'))
  useCommand('debug.start', () => {
    if (o.debugStatus === 'stopped') return debugStep('continue')
    const kind = debugKindOf(o.debugTarget)
    if (o.panel !== 'debug') o.togglePanel('debug')
    if (o.debugStatus === 'idle') void startDebugging(o.projectId, kind, o.debugTarget ?? null)
  })
  useCommand('debug.step_over', () => debugStep('next'), o.debugStatus === 'stopped')
  useCommand('debug.step_into', () => debugStep('stepIn'), o.debugStatus === 'stopped')
  useCommand('debug.step_out', () => debugStep('stepOut'), o.debugStatus === 'stopped')
  useCommand('debug.stop', stopDebugging, o.debugStatus !== 'idle')
  useCommand('debug.pause', pauseDebugging, o.debugStatus === 'running')
  useCommand('debug.restart', restartDebugging, o.debugStatus !== 'idle' && o.debugStatus !== 'starting')
  useCommand('debug.clear_breakpoints', clearAllBreakpoints)

  useCommand('collab.share', () => void shareActiveFile(), !o.hosted)
  useCommand('collab.join', () => o.setJoining(true), !o.hosted)
  useCommand('collab.leave', leaveSession, !!o.collab.role)

  // Dấu trang và tệp đang mở thành một thẻ nhiều đoạn; mỗi đoạn dựng một editor.
  useCommand('editor.view_bookmarks', () => {
    const marks = listBookmarks(o.projectId)
    if (!marks.length) return o.setFeedback(msg('Không có dấu trang nào trong dự án này.'))
    requestMultiBuffer({ id: `bookmarks-${Date.now()}`, title: msg('Dấu trang'), excerpts: mergeExcerpts(marks, 2) })
  })
  // Tệp đang hiện đứng đầu (dòng con trỏ nếu biết) để không bị cắt khi mở quá 8 tệp.
  useCommand('editor.open_multibuffer', () => {
    const editor = getActiveEditor()
    const cursor = editor && editor.file === o.activeFile ? editor.handle.getPosition?.()?.line : undefined
    const shown = [...o.files].sort((a, b) => Number(b.file === o.activeFile) - Number(a.file === o.activeFile)).slice(0, 8)
    if (!shown.length) return o.setFeedback(msg('Chưa mở tệp'))
    requestMultiBuffer({
      id: `open-files-${Date.now()}`,
      title: msg('Nhiều đoạn mã'),
      excerpts: mergeExcerpts(shown.map((item) => ({ file: item.file, line: item.file === o.activeFile ? cursor ?? item.line : item.line })), 2)
    })
  })

  useCommand('tour.toggle', () => o.togglePanel('tour'))
  useCommand('view.overview', () => o.selectView('overview'))
  useCommand('view.arch', () => o.selectView('arch'))
  useCommand('view.c4', () => o.selectView('c4'))
  useCommand('view.pages', () => o.selectView('pages'), o.hasPages !== false)
  useCommand('view.api', () => o.selectView('api'))
  useCommand('view.stack', () => o.selectView('stack'))
  useCommand('view.infra', () => o.selectView('infra'))
  useCommand('view.screens', () => o.selectView('screens'))
  useCommand('view.map', () => o.selectView('map'))
  useCommand('view.flows', () => o.selectView('flows'))
  useCommand('view.database', () => o.selectView('database'))
  useCommand('view.graph', () => o.selectView('graph'))
  useCommand('view.tree', () => o.selectView('tree'))
  useCommand('view.report', () => o.selectView('report'))
  useCommand('view.history', () => o.selectView('history'))
  useCommand('view.study', () => o.selectView('study'))
  useCommand('view.upgrades', () => o.selectView('upgrades'))
  useCommand('view.prs', () => o.setTab('prs'), Boolean(o.prsAvailable))
  useCommand('graph.export', () => o.exportCurrent())
  useCommand('graph.reindex', () => o.onReindex?.(), !!o.onReindex)
  useCommand('graph.index_options', () => o.onOpenIndexOptions?.(), !!o.onOpenIndexOptions)
  useCommand('graph.recluster', () => o.onRecluster?.(), !!o.onRecluster)
  useCommand('graph.ask', () => o.onAskGraphCommand?.(), !!o.onAskGraphCommand)
  useCommand('graph.shortest_path', () => o.onShortestPath?.(), !!o.onShortestPath)
  useCommand('graph.integrations', () => o.onOpenIntegrations?.(), !!o.onOpenIntegrations)
  useCommand('graph.verify', () => o.onVerify?.(), !!o.onVerify)
  useCommand('project.overview', () => o.guardLeave(o.onBack)?.(), !!o.onBack)
  useCommand('settings.open', () => o.openWorkspaceSettings?.(), !!o.openWorkspaceSettings)
  useCommand('keymap.open', () => o.openWorkspaceSettings?.('keymap'), !!o.openWorkspaceSettings)

  useCommand('tab.close', () => {
    const currentMulti = o.multiBuffers.find((item) => `multi:${item.id}` === o.tab)
    if (currentMulti) return o.closeMulti(currentMulti)
    if (o.previewFile) return o.closePreview(o.previewFile)
    const currentDiff = o.diffs.find((item) => diffKey(item) === o.tab)
    if (currentDiff) return o.closeDiff(currentDiff)
    if (o.activeFile && o.pinned.has(o.activeFile)) {
      const next = o.orderedFiles.find((item) => !o.pinned.has(item.file))
      if (next) o.setTab(`file:${next.file}`)
    } else if (o.activeFile) o.closeFile(o.activeFile)
    else if (o.tab.startsWith('task:')) {
      o.setInspections((current) => current.filter((item) => `task:${item.id}` !== o.tab))
      o.setTab(o.lastMain)
    }
  })
  useCommand('tab.next_mru', () => o.cycleFiles(1), !o.hosted)
  useCommand('tab.previous_mru', () => o.cycleFiles(-1), !o.hosted)
  useCommand('tab.reopen', o.reopenClosedTab, !o.hosted)
  useCommand('tab.pin', () => { if (o.activeFile) o.togglePinned(o.activeFile) }, !o.hosted && !!o.activeFile)
  useCommand('editor.toggle_read_only', () => { if (o.activeFile) o.toggleLocked(o.activeFile) }, !!o.activeFile)
  useCommand('tab.activate_0', () => o.activateFile(0), !o.hosted)
  useCommand('tab.activate_1', () => o.activateFile(1), !o.hosted)
  useCommand('tab.activate_2', () => o.activateFile(2), !o.hosted)
  useCommand('tab.activate_3', () => o.activateFile(3), !o.hosted)
  useCommand('tab.activate_4', () => o.activateFile(4), !o.hosted)
  useCommand('tab.activate_5', () => o.activateFile(5), !o.hosted)
  useCommand('tab.activate_6', () => o.activateFile(6), !o.hosted)
  useCommand('tab.activate_7', () => o.activateFile(7), !o.hosted)
  useCommand('tab.activate_8', () => o.activateFile(8), !o.hosted)
  useCommand('tab.activate_9', () => o.activateFile(9), !o.hosted)

  useCommand('dock.left', () => {
    if (o.leftChat) o.setChatOpen(false)
    else o.setPanel((current) => current ? null : o.previousPanel.current)
  }, !o.hosted)

  useCommand('editor.split_right', () => o.splitTo('right'))
  useCommand('editor.split_up', () => o.splitTo('up'))
  useCommand('editor.split_down', () => o.splitTo('down'))
  useCommand('editor.split_left', () => o.splitTo('left'))

  useCommand('markdown.preview', () => {
    if (o.previewFile) return o.closePreview(o.previewFile)
    if (!o.activeFile) return
    const target = o.activeFile
    o.setPreviews((cur) => cur.includes(target) ? cur : [...cur, target])
    o.setTab(`preview:${target}`)
  }, !o.hidden && (!!o.previewFile || (!!o.activeFile && isMarkdownFile(o.activeFile))))
  useCommand('markdown.preview_side', () => {
    if (!o.activeFile) return
    o.setSide(null)
    o.setPreviewSide(o.activeFile)
  }, !o.hidden && !!o.activeFile && isMarkdownFile(o.activeFile))

  useCommand('task.spawn', () => o.setTaskPicker(true), !o.hosted && !!window.nexgraph.tasks)
  useCommand('task.rerun', () => void o.rerunTask(), !o.hosted && !!window.nexgraph.tasks)
  useCommand('terminal.toggle', () => o.setTerminal((cur) => (cur === 'open' ? 'hidden' : 'open')), !o.hosted)
  useCommand('dock.bottom', () => o.setTerminal((cur) => cur === 'open' ? 'hidden' : 'open'), !o.hosted && !o.hidden)
  useCommand('terminal.new', () => { if (o.terminal === 'open') o.setTerminalNew((n) => n + 1); else o.setTerminal('open') }, !o.hosted)
  useCommand('project_search.toggle', () => {
    if (o.leftChat) o.setChatOpen(false)
    o.setPanel('find')
    o.setFindFocus((n) => n + 1)
  })
  useCommand('notifications.toggle', toggleNotifications)
  useCommand('notification.clear', clearNotifications)
  useCommand('dock.right', () => {
    if (o.chatDock !== 'right') { setChatDock('right'); o.setChatOpen(true) }
    else o.setChatOpen((value) => !value)
  }, !o.hosted)
  useCommand('dock.all', o.toggleAllDocks, !o.hosted)
  useCommand('view.zoom_pane', () => o.setZoomPane((value) => !value))
  useCommand('view.centered_layout', () => o.setCentered((value) => !value))
  useCommand('focus.next_part', () => focusPart(1))
  useCommand('focus.previous_part', () => focusPart(-1))
  useCommand('picker.reopen', () => {
    if (o.lastPicker.current === 'theme') o.openTheme()
    else if (o.lastPicker.current === 'task') o.setTaskPicker(true)
    else if (o.lastPicker.current === 'worktree' && o.openWorktree) o.setWorktrees(true)
    else { o.lastPicker.current = 'file'; o.setFinder(true) }
  })
}
