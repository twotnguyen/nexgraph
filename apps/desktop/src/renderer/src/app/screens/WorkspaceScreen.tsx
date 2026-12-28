import { useCallback, useEffect, useId, useState } from 'react'
import { useArchPattern } from '../../features/architecture/archPatternModel'
import { TerminalPanel } from '../../features/terminal/TerminalPanel'
import { ActivityBar } from '../layout/ActivityBar'
import { WorkspaceShell } from '../layout/WorkspaceShell'
import { WorkbenchCenter } from '../layout/WorkbenchCenter'
import { WORKBENCH_PANELS, getWorkbenchPanel, type WorkbenchPanelContext } from '../workbenchPanels'
import { ErrorBoundary } from '../../shared/ui/ErrorBoundary'
import { Icon } from '../../shared/ui/icons'
import { notify } from '../../shared/ui/NotificationCenter'
import { setActiveContext, type ActiveFileKind } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { msg, msgId, msgText, type Message } from '../../shared/lib/messages'
import { tr, vi } from '../../i18n/strings'
import type { CrossLinkEntity, CrossLinkTarget } from '@nexgraph/contracts/view-shell'
import { classifyFileKind, MAIN_TABS, type MainTab, type Tab, type WorkspaceProps } from './workspace/types'
import { useWorkspaceProject } from './workspace/useWorkspaceProject'
import { useWorkspaceEditorTabs } from './workspace/useWorkspaceEditorTabs'
import { useWorkspaceGraph } from './workspace/useWorkspaceGraph'
import {
  releaseProjectOverlayStore,
  setChatPlacement,
  useChatPlacement,
  useWorkspaceDockAndTasks
} from './workspace/useWorkspaceDockAndTasks'
import { useWorkspaceCommands } from './workspace/useWorkspaceCommands'
import { useMainTabPrefs } from './workspace/workspaceTabsStore'
import { WorkspaceHeader } from './workspace/WorkspaceHeader'
import { WorkspaceTabBar } from './workspace/WorkspaceTabBar'
import { WorkspaceMainViews } from './workspace/WorkspaceMainViews'
import { WorkspaceChatDock } from './workspace/WorkspaceChatDock'
import { WorkspaceDialogs } from './workspace/WorkspaceDialogs'
import './workspace.css'

export function WorkspaceScreen({
  project,
  initialTab,
  initialFlowId,
  initialLayerId,
  onBack,
  onOpenSettings,
  onOpenProject,
  onOpenProjects,
  onReindex,
  backLabel = vi.workspace.back,
  indexNotice,
  initialCommand,
  hidden = false
}: WorkspaceProps) {
  const hosted = !!window.nexgraph?.host
  const id = useId()
  const chatPlacement = useChatPlacement(project.project_id)
  useEffect(() => () => { releaseProjectOverlayStore(project.project_id) }, [project.project_id])
  const [feedback, setFeedbackText] = useState<Message | null>(null)
  const [integrationsOpen, setIntegrationsOpen] = useState(false)
  const [indexOptionsOpen, setIndexOptionsOpen] = useState(false)
  const [searchModeState, setSearchModeState] = useState<{ mode: 'symbol' | 'ask'; seq: number }>({ mode: 'symbol', seq: 0 })
  const [verifyRequest, setVerifyRequest] = useState(0)
  // Mọi lỗi/feedback của Workspace cũng vào trung tâm thông báo để chuông trên thanh công cụ đếm đúng.
  const setFeedback = useCallback((message: Message | null) => {
    setFeedbackText(message)
    if (message) notify(msgText(message), msgId(message) ?? undefined)
  }, [])

  const editorTabs = useWorkspaceEditorTabs({
    projectId: project.project_id,
    initialTab,
    hidden,
    setFeedback
  })

  const dockAndTasks = useWorkspaceDockAndTasks({
    projectId: project.project_id,
    initialTab,
    hosted,
    tab: editorTabs.tab,
    lastMain: editorTabs.lastMain,
    activeFile: editorTabs.activeFile,
    setTab: editorTabs.setTab,
    openCode: editorTabs.openCode,
    setFeedback
  })

  const graph = useWorkspaceGraph({
    projectId: project.project_id,
    initialFlowId,
    initialLayerId,
    hidden,
    tab: editorTabs.tab,
    setTab: editorTabs.setTab,
    setPanel: dockAndTasks.setPanel,
    nextOpenSeq: editorTabs.nextOpenSeq,
    setFeedback
  })

  const projectState = useWorkspaceProject({
    project,
    initialTab,
    tab: editorTabs.tab,
    setTab: editorTabs.setTab,
    setFeedback,
    setFeedbackText,
    onGraphUpdated: graph.resetGraphState
  })

  const mainTabPrefs = useMainTabPrefs({
    projectId: project.project_id,
    hasPages: projectState.hasPages,
    tab: editorTabs.tab,
    setTab: editorTabs.setTab
  })

  const { pattern: archPattern } = useArchPattern(project.project_id, projectState.revision)
  const [studyInvRefreshKey, setStudyInvRefreshKey] = useState(0)

  const openArchPattern = (layerId?: string) => {
    projectState.markPagesManuallyChosen()
    graph.setArchParent(undefined)
    graph.setArchLayerId(layerId ?? null)
    editorTabs.setTab('arch')
  }

  const selectView = (view: MainTab | 'tree') => {
    // Người dùng tự chọn thẻ (kể cả bấm lại Kiến trúc đang mở): trạng thái trang đồ thị về muộn không
    // được tự chuyển sang Sơ đồ nữa (SMOKE-dev-arch).
    projectState.markPagesManuallyChosen()
    if (view === 'tree') {
      dockAndTasks.setPanel('explorer')
      return
    }
    if (view === 'arch') graph.setArchParent(undefined)
    editorTabs.setTab(view)
  }

  const openTourPanel = () => {
    if (dockAndTasks.leftChat) dockAndTasks.setChatOpen(false)
    dockAndTasks.setPanel('tour')
  }

  const handleCrossLink = (target: CrossLinkTarget, entity?: CrossLinkEntity) => {
    if (target === 'graph') {
      if (entity?.id) graph.openNodeId(entity.id)
      else selectView('graph')
      return
    }
    if (target === 'flows') {
      projectState.markPagesManuallyChosen()
      const numericId = entity?.id != null ? Number(entity.id) : NaN
      if (entity?.kind === 'flow' && Number.isSafeInteger(numericId) && numericId >= 1) {
        graph.openFlow(numericId)
      } else {
        selectView('flows')
      }
      return
    }
    if (target === 'database' || target === 'api' || target === 'history') {
      selectView(target)
      return
    }
    if (target === 'changes') {
      if (dockAndTasks.leftChat) dockAndTasks.setChatOpen(false)
      if (entity?.id) void graph.showImpactById(entity.id)
      else dockAndTasks.setPanel('changes')
    }
  }

  const openWorkspaceSettings = onOpenSettings && ((page?: string) => {
    if (hosted) editorTabs.guardLeave(() => onOpenSettings(page))?.()
    else onOpenSettings(page)
  })

  // Worktree mở như một dự án: project.open đăng ký thư mục, App chuyển màn hình; còn tệp chưa lưu thì hỏi trước.
  const openWorktree = onOpenProject && !hosted && ((path: string) => editorTabs.guardLeave(() => {
    void window.nexgraph.project.open(path).then(onOpenProject, (e: unknown) => setFeedback(errorMsg(e)))
  })?.())

  // Đồng bộ ngữ cảnh hiện hành cho bộ phân phối phím tắt (Contextual Zoom, MD/CSV/SVG, Diff, Split, Debug F11).
  useEffect(() => {
    if (hidden) {
      setActiveContext({ activeView: null, activeFileKind: null, splitOpen: false, canPinReport: false })
      return
    }
    const currentTab = editorTabs.tab
    let activeView: string | null = null
    let activeFileKind: ActiveFileKind = null
    let canPinReport = false
    if (MAIN_TABS.includes(currentTab as MainTab) || currentTab === 'prs') {
      activeView = currentTab
      canPinReport = currentTab !== 'report'
    } else if (currentTab.startsWith('file:') || currentTab.startsWith('preview:')) {
      activeFileKind = classifyFileKind(editorTabs.activeFile ?? editorTabs.previewFile)
    } else if (currentTab.startsWith('diff:')) {
      activeView = 'diff'
    } else if (currentTab.startsWith('multi:') || currentTab === 'collab') {
      activeFileKind = 'code'
    }
    setActiveContext({
      activeView,
      activeFileKind,
      splitOpen: editorTabs.sideShown,
      debugStatus: dockAndTasks.debugState.status === 'starting' ? 'running' : dockAndTasks.debugState.status,
      canPinReport
    })
  }, [
    hidden,
    editorTabs.tab,
    editorTabs.activeFile,
    editorTabs.previewFile,
    editorTabs.sideShown,
    dockAndTasks.debugState.status
  ])

  useEffect(() => () => {
    setActiveContext({ activeView: null, activeFileKind: null, splitOpen: false, canPinReport: false })
  }, [])

  const tabId = (name: Tab) => `${id}-${encodeURIComponent(name)}`
  const viewId = `${id}-view`
  const toolsId = `${id}-tools`
  const chatId = `${id}-chat`
  const featureTabsForStep: Tab[] = [
    ...mainTabPrefs.visibleMainTabs,
    ...(projectState.prsAvailable ? (['prs'] as const) : [])
  ]

  useWorkspaceCommands({
    projectId: project.project_id,
    hosted,
    hidden,
    initialCommand,
    tab: editorTabs.tab,
    setTab: editorTabs.setTab,
    lastMain: editorTabs.lastMain,
    activeFile: editorTabs.activeFile,
    previewFile: editorTabs.previewFile,
    files: editorTabs.files,
    orderedFiles: editorTabs.orderedFiles,
    pinned: editorTabs.pinned,
    dirtyFiles: editorTabs.dirtyFiles,
    diffs: editorTabs.diffs,
    multiBuffers: editorTabs.multiBuffers,
    setPreviews: editorTabs.setPreviews,
    setInspections: editorTabs.setInspections,
    setSide: editorTabs.setSide,
    setPreviewSide: editorTabs.setPreviewSide,
    openCode: editorTabs.openCode,
    closeFile: editorTabs.closeFile,
    closePreview: editorTabs.closePreview,
    closeDiff: editorTabs.closeDiff,
    closeMulti: editorTabs.closeMulti,
    togglePinned: editorTabs.togglePinned,
    toggleLocked: editorTabs.toggleLocked,
    cycleFiles: editorTabs.cycleFiles,
    stepTab: (step) => editorTabs.stepTab(
      step,
      featureTabsForStep,
      dockAndTasks.collab.role === 'guest' ? dockAndTasks.collab.file : null
    ),
    closeAllDocumentTabs: editorTabs.closeAllDocumentTabs,
    closeOtherDocumentTabs: editorTabs.closeOtherDocumentTabs,
    activateFile: editorTabs.activateFile,
    reopenClosedTab: editorTabs.reopenClosedTab,
    splitTo: editorTabs.splitTo,
    openDiff: editorTabs.openDiff,
    guardLeave: editorTabs.guardLeave,
    onBack,
    onOpenSettings,
    openWorkspaceSettings,
    onOpenProjects,
    openWorktree: openWorktree || undefined,
    chatId,
    chatDock: dockAndTasks.chatDock,
    chatOpen: dockAndTasks.chatOpen,
    chatPlacement,
    setChatPlacement: (placement) => setChatPlacement(project.project_id, placement),
    leftChat: dockAndTasks.leftChat,
    setChatOpen: dockAndTasks.setChatOpen,
    askNex: dockAndTasks.askNex,
    askNexAboutView: dockAndTasks.askNexAboutView,
    graphContext: graph.graphContext,
    panel: dockAndTasks.panel,
    setPanel: dockAndTasks.setPanel,
    previousPanel: dockAndTasks.previousPanel,
    togglePanel: dockAndTasks.togglePanel,
    setFindFocus: dockAndTasks.setFindFocus,
    setFinder: dockAndTasks.setFinder,
    setWorktrees: dockAndTasks.setWorktrees,
    setJoining: dockAndTasks.setJoining,
    setTaskPicker: dockAndTasks.setTaskPicker,
    terminal: dockAndTasks.terminal,
    setTerminal: dockAndTasks.setTerminal,
    setTerminalNew: dockAndTasks.setTerminalNew,
    rerunTask: dockAndTasks.rerunTask,
    toggleAllDocks: dockAndTasks.toggleAllDocks,
    setZoomPane: dockAndTasks.setZoomPane,
    setCentered: dockAndTasks.setCentered,
    lastPicker: dockAndTasks.lastPicker,
    openTheme: dockAndTasks.openTheme,
    debugStatus: dockAndTasks.debugState.status,
    debugTarget: dockAndTasks.debugTarget,
    collab: dockAndTasks.collab,
    hasPages: projectState.hasPages,
    prsAvailable: projectState.prsAvailable,
    selectView,
    highlightFromChat: graph.highlightFromChat,
    exportCurrent: graph.exportCurrent,
    onReindex: onReindex ? () => editorTabs.guardLeave(() => onReindex({}))?.() : undefined,
    onOpenIndexOptions: onReindex ? () => setIndexOptionsOpen(true) : undefined,
    onRecluster: () => {
      void window.nexgraph.graph.recluster(project.project_id).then(
        (res) => setFeedback(msg('Đã chia {n} cụm', { n: res.communities })),
        (err: unknown) => setFeedback(errorMsg(err))
      )
    },
    onAskGraphCommand: () => {
      if (dockAndTasks.leftChat) dockAndTasks.setChatOpen(false)
      dockAndTasks.setPanel('search')
      setSearchModeState((current) => ({ mode: 'ask', seq: current.seq + 1 }))
    },
    onShortestPath: () => {
      selectView('graph')
      if (graph.selected) {
        graph.clearOverlay()
        graph.setPathFrom(graph.selected)
      } else {
        if (dockAndTasks.leftChat) dockAndTasks.setChatOpen(false)
        dockAndTasks.setPanel('search')
        setFeedback(msg('Chọn một nút trên đồ thị rồi dùng Tìm đường tới…'))
      }
    },
    onOpenIntegrations: () => setIntegrationsOpen(true),
    onVerify: () => {
      if (dockAndTasks.leftChat) dockAndTasks.setChatOpen(false)
      dockAndTasks.setPanel('changes')
      graph.live.reload()
      setVerifyRequest((n) => n + 1)
    },
    setFeedback
  })

  const activePanel = dockAndTasks.panel ? getWorkbenchPanel(dockAndTasks.panel) : undefined

  const panelCtx: WorkbenchPanelContext = {
    projectId: project.project_id,
    projectName: project.name,
    projectPath: project.path,
    revision: projectState.revision,
    activeFile: editorTabs.activeFile,
    previewFile: editorTabs.previewFile,
    dirtyFiles: editorTabs.dirtyFiles,
    findFocus: dockAndTasks.findFocus,
    searchMode: searchModeState.mode,
    searchModeRequest: searchModeState.seq,
    editor: editorTabs.activeEditor,
    symbols: editorTabs.documentSymbols.symbols,
    symbolError: editorTabs.documentSymbols.error,
    symbolSource: editorTabs.documentSymbols.source,
    symbolSupported: editorTabs.documentSymbols.supported,
    symbolPartial: editorTabs.documentSymbols.partial,
    symbolUnsupportedLanguage: editorTabs.documentSymbols.unsupportedLanguage,
    debugTarget: dockAndTasks.debugTarget,
    worktreeAvailable: !!openWorktree && !!window.nexgraph.git,
    chatDock: dockAndTasks.chatDock,
    hosted,
    openFlow: graph.openFlow,
    openArch: graph.openArch,
    openImpact: (nodeId) => { void graph.showImpactById(nodeId) },
    openNode: graph.openNode,
    openNodeId: graph.openNodeId,
    openCode: editorTabs.openCode,
    previewCode: editorTabs.previewCode,
    pickTarget: !!graph.pathFrom,
    pinFile: editorTabs.pinFile,
    closeFile: editorTabs.closeFile,
    renamePath: editorTabs.renamedPath,
    trashPath: editorTabs.trashedPath,
    showSubgraph: (g) => graph.highlightFromChat(g.nodes, g.edges, null),
    openDiff: editorTabs.openDiff,
    openWorktrees: openWorktree ? () => dockAndTasks.setWorktrees(true) : undefined,
    nodeImpact: graph.nodeImpact,
    impactPending: graph.impactPending,
    changes: graph.changes,
    changesLoading: graph.live.loading,
    changesError: graph.live.error,
    callResolutionRate: graph.live.callResolutionRate,
    unresolvedRefCount: graph.live.unresolvedRefCount,
    reloadChanges: graph.live.reload,
    reloadImpact: () => { if (graph.nodeImpact?.node) void graph.showImpact(graph.nodeImpact.node) },
    clearImpact: () => graph.setNodeImpact(null),
    verifyRequest,
    runTargetedTests: !hosted && window.nexgraph.tasks ? () => dockAndTasks.setTaskPicker(true) : undefined
  }

  return (
    <WorkspaceShell hidden={hidden} hosted={hosted} dockSide={dockAndTasks.chatDock}
      sidebarId={toolsId} openDockId={dockAndTasks.chatOpen && chatPlacement === 'dock' && !dockAndTasks.zoomPane ? chatId : undefined}
      rail={!hosted && (
        <ErrorBoundary name={tr('Thanh hoạt động')} resetKey={project.project_id}>
          <ActivityBar
            items={WORKBENCH_PANELS.filter((entry) => !entry.visible || entry.visible(panelCtx))
              .sort((a, b) => Number(b.group === 'dock') - Number(a.group === 'dock'))
              .map((entry) => ({
                id: entry.id,
                title: entry.title(),
                icon: entry.icon,
                ...(entry.id === 'changes' ? { badge: graph.live.changes?.changed_files.length } : {})
              }))}
            active={dockAndTasks.leftChat ? 'agent' : dockAndTasks.panel}
            panelId={dockAndTasks.leftChat ? chatId : toolsId}
            onToggle={dockAndTasks.togglePanel}
            manage={[
              ...(openWorkspaceSettings ? [{ label: tr('Cài đặt'), icon: 'sliders' as const, onSelect: () => openWorkspaceSettings() }] : []),
              { label: tr('Chọn chủ đề màu…'), icon: 'palette', onSelect: dockAndTasks.openTheme }
            ]}
          />
        </ErrorBoundary>
      )}
      sidebar={dockAndTasks.panel && !dockAndTasks.leftChat && !dockAndTasks.zoomPane && (
        <aside id={toolsId} className={`sidebar ws-tools ws-tools-${dockAndTasks.panel}`} aria-label={activePanel?.title()}>
          <div className="ws-tools-head">
            <h2>{activePanel?.title()}</h2>
            {dockAndTasks.panel === 'changes' && graph.changes && (graph.changes.changed_nodes.length > 0 || graph.changes.impacted.length > 0) && (
              <button
                type="button"
                className="ws-icon-button"
                aria-label={tr('Hỏi tại đây về vùng ảnh hưởng')}
                title={tr('Hỏi Nex về các nút đang đổi và bị ảnh hưởng')}
                onClick={() => {
                  const currentChanges = graph.changes
                  if (!currentChanges) return
                  const ids = Array.from(new Set([
                    ...currentChanges.changed_nodes.map((n) => n.id),
                    ...currentChanges.impacted.map((i) => i.node.id)
                  ]))
                  dockAndTasks.askNex(
                    tr('Phân tích {n} nút thay đổi và ảnh hưởng hiện tại.', { n: ids.length }),
                    {
                      mode: 'ask',
                      context: {
                        kind: 'view',
                        viewId: 'changes-selection',
                        title: tr('Thay đổi & Vùng ảnh hưởng ({n} nút)', { n: ids.length }),
                        summary: currentChanges.changed_nodes.slice(0, 5).map((n) => n.label).join(', '),
                        entityIds: ids
                      }
                    }
                  )
                }}
              >
                <Icon name="spark" size={14} />
              </button>
            )}
            <button type="button" className="ws-icon-button" aria-label={vi.workspace.closePanel} title={vi.workspace.closePanel}
              onClick={() => dockAndTasks.setPanel(null)}><Icon name="close" size={15} /></button>
          </div>
          <ErrorBoundary name={activePanel?.title() ?? tr('Thanh bên')} resetKey={`${project.project_id}:${dockAndTasks.panel}`}>
            {activePanel?.render(panelCtx)}
          </ErrorBoundary>
        </aside>
      )}
      center={
        <WorkbenchCenter centered={dockAndTasks.centered}>
          <WorkspaceHeader
            projectPath={project.path}
            archPattern={archPattern}
            freshness={
              graph.live.freshness &&
              ((graph.live.stats?.files ?? 0) > 0 ||
                graph.live.freshness.indexed_at != null ||
                graph.live.freshness.stale ||
                Boolean(graph.live.freshness.resolution_config_changed))
                ? graph.live.freshness
                : null
            }
            lastIndexedFallback={project.last_indexed_at}
            freshnessRefreshing={graph.live.refreshing}
            freshnessError={graph.live.refreshError}
            hosted={hosted}
            hidden={hidden}
            showQuickActions={Boolean(editorTabs.activeFile || editorTabs.previewFile)}
            chatOpen={dockAndTasks.chatOpen}
            chatId={chatId}
            backLabel={backLabel}
            indexNotice={indexNotice}
            pathFrom={graph.pathFrom}
            pathMaxHops={graph.pathMaxHops}
            pathDirected={graph.pathDirected}
            onChangePathMaxHops={graph.setPathMaxHops}
            onChangePathDirected={graph.setPathDirected}
            onBack={editorTabs.guardLeave(onBack)}
            onOpenArchPattern={openArchPattern}
            onAskNex={dockAndTasks.askNex}
            onRefreshGraph={graph.live.triggerRefresh}
            onReindex={onReindex ? () => editorTabs.guardLeave(() => onReindex({}))?.() : undefined}
            onOpenCode={(file, line) => editorTabs.openCode(file, line)}
            onToggleChat={() => {
              if (dockAndTasks.chatOpen && chatPlacement === 'center') {
                setChatPlacement(project.project_id, 'dock')
                dockAndTasks.setChatOpen(false)
              } else {
                dockAndTasks.setChatOpen((v) => !v)
              }
            }}
            onExport={graph.exportCurrent}
            onCancelPath={() => graph.setPathFrom(null)}
          />
          <WorkspaceTabBar
            tab={editorTabs.tab} viewId={viewId} tabId={tabId} hasPages={projectState.hasPages}
            prsAvailable={projectState.prsAvailable}
            visibleMainTabs={mainTabPrefs.visibleMainTabs}
            availableTabPrefs={mainTabPrefs.availableTabPrefs}
            onToggleMainTabPin={mainTabPrefs.togglePin}
            onToggleMainTabHidden={mainTabPrefs.toggleHidden}
            onReorderMainTabs={mainTabPrefs.reorder}
            onResetMainTabs={mainTabPrefs.reset}
            onSelectHiddenMainTab={(view) => {
              projectState.markPagesManuallyChosen()
              mainTabPrefs.ensureVisibleAndSelect(view)
            }}
            orderedFiles={editorTabs.orderedFiles}
            previews={editorTabs.previews} ephemeralPreview={editorTabs.ephemeralPreview} inspections={editorTabs.inspections} diffs={editorTabs.diffs}
            multiBuffers={editorTabs.multiBuffers} collab={dockAndTasks.collab} dirtyFiles={editorTabs.dirtyFiles}
            lockedFiles={editorTabs.lockedFiles} pinned={editorTabs.pinned} dropTarget={editorTabs.dropTarget}
            setDropTarget={editorTabs.setDropTarget} draggedTab={editorTabs.draggedTab} tabCycle={editorTabs.tabCycle}
            focusTabAfterClose={editorTabs.focusTabAfterClose} tabMenu={editorTabs.tabMenu} setTabMenu={editorTabs.setTabMenu}
            onSelectView={selectView} onSelectTab={editorTabs.setTab} onMoveTab={editorTabs.moveTab}
            onCloseFile={editorTabs.closeFile} onCloseFiles={editorTabs.closeFiles} onToggleLocked={editorTabs.toggleLocked}
            onTogglePinned={editorTabs.togglePinned} onPinPreview={editorTabs.pinFile} onClosePreview={editorTabs.closePreview} onCloseInspect={editorTabs.closeInspect}
            onCloseDiff={editorTabs.closeDiff} onCloseMulti={editorTabs.closeMulti} />
          <div data-split={editorTabs.sideShown ? editorTabs.splitSide : undefined}
            className={`canvas-wrap${editorTabs.sideShown ? ' split' : ''}`} id={viewId} role="tabpanel"
            aria-labelledby={tabId(editorTabs.tab)} tabIndex={0}>
            <ErrorBoundary name={tr('Vùng làm việc chính')} resetKey={`${project.project_id}:${editorTabs.tab}`}>
              <WorkspaceMainViews
                projectId={project.project_id} projectName={project.name} revision={projectState.revision} hidden={hidden} tab={editorTabs.tab}
                chatOpen={dockAndTasks.chatOpen}
                openSeq={editorTabs.openSeq} pagesStatus={projectState.pagesStatus} hasPages={projectState.hasPages}
                archParent={graph.archParent} archPattern={archPattern} archLayerId={graph.archLayerId} flowId={graph.flowId}
                flowStepIndex={graph.flowStepIndex} flowSiteByStep={graph.flowSiteByStep} flowReturnAnchor={graph.flowReturnAnchor}
                graphFocusMode={graph.graphFocusMode} graphFocusBackStack={graph.graphFocusBackStack} graphFocusSelection={graph.graphFocusSelection}
                studyNav={graph.studyNav} studyInvRefreshKey={studyInvRefreshKey}
                focus={graph.focus} highlights={graph.highlights} changes={graph.changes}
                overlay={graph.overlay} restoreViewport={graph.restoreViewport}
                onViewportReady={graph.setViewportApi} onOverlayPageChange={graph.changeOverlayPage}
                notice={graph.notice} selected={graph.selected} menu={graph.menu}
                files={editorTabs.files} multiBuffers={editorTabs.multiBuffers} previewFile={editorTabs.previewFile}
                previewSide={editorTabs.previewSide} previewSideShown={editorTabs.previewSideShown}
                side={editorTabs.side} sideShown={editorTabs.sideShown} readOnlyFiles={editorTabs.readOnlyFiles}
                lockedFiles={editorTabs.lockedFiles} dirtyFiles={editorTabs.dirtyFiles} activeEditor={editorTabs.activeEditor}
                viewerErrors={editorTabs.viewerErrors} inspections={editorTabs.inspections}
                collab={dockAndTasks.collab} diffs={editorTabs.diffs} feedback={feedback}
                onOpenProjects={onOpenProjects ? editorTabs.guardLeave(onOpenProjects) : undefined}
                onArchContextChange={graph.setArchContext} onArchLayerChange={graph.setArchLayerId} onFlowContextChange={graph.setFlowContext}
                onFlowIdChange={graph.selectFlowId} onFlowStepIndexChange={graph.setFlowStepIndex}
                onFlowSiteByStepChange={graph.setFlowSiteByStep} onFlowReturnAnchorChange={graph.setFlowReturnAnchor}
                onGraphFocusModeChange={graph.setGraphFocusMode} onGraphFocusBackStackChange={graph.setGraphFocusBackStack}
                onGraphFocusSelectionChange={graph.setGraphFocusSelection}
                onStudyNavChange={graph.setStudyNav}
                onOpenNode={graph.openNode} onOpenNodeId={graph.openNodeId} onOpenCode={editorTabs.openCode}
                onOpenArch={graph.openArch} onSelectView={selectView} onOpenTour={openTourPanel} onOpenSettings={openWorkspaceSettings}
                onOpenDiagnostics={() => dockAndTasks.togglePanel('diagnostics')}
                onOpenDiff={editorTabs.openDiff}
                onImpactById={(nodeId) => void graph.showImpactById(nodeId)}
                onImpactNode={(node) => void graph.showImpact(node)} onAskNex={dockAndTasks.askNex}
                onAskNexView={dockAndTasks.askNexAboutView}
                onAskDrawView={dockAndTasks.askNexToDraw}
                onPinReport={dockAndTasks.pinToReport}
                onCrossLink={handleCrossLink}
                onReindex={onReindex ? () => editorTabs.guardLeave(() => onReindex({}))?.() : undefined}
                onAskGraph={(q) => void graph.askOnGraph(q)} onSelectGraphNode={graph.selectGraphNode}
                onNodeContextMenu={(node, x, y) => graph.setMenu({ node, x, y })} onClearOverlay={graph.clearOverlay}
                onClearSelected={() => graph.setSelected(null)} onBackToRoot={graph.backToRoot}
                onCloseNodeMenu={() => graph.setMenu(null)} onFindPathFrom={(n) => { graph.clearOverlay(); graph.setPathFrom(n) }}
                onOpenExport={graph.openExport} onCloseFile={editorTabs.closeFile} onDirtyChange={editorTabs.onDirtyChange}
                onContextReady={editorTabs.contextReady} onSplitFile={(file) => { editorTabs.setPreviewSide(null); editorTabs.setSide(file) }}
                onReadOnlyChange={editorTabs.onReadOnlyChange} onLoadError={editorTabs.onLoadError}
                onSavedAs={editorTabs.onSavedAs} onCloseMulti={editorTabs.closeMulti} onClosePreview={editorTabs.closePreview}
                onClosePreviewSide={() => editorTabs.setPreviewSide(null)} onCloseSide={() => editorTabs.setSide(null)}
                onCloseDiff={editorTabs.closeDiff} onDismissFeedback={() => setFeedback(null)} />
            </ErrorBoundary>
          </div>
          {dockAndTasks.terminal !== 'closed' && (
            <ErrorBoundary name={tr('Terminal')} resetKey={project.project_id} className="terminal-panel"
              hidden={hidden || dockAndTasks.zoomPane || dockAndTasks.terminal === 'hidden'}>
              <TerminalPanel projectId={project.project_id} projectPath={project.path} newRequest={dockAndTasks.terminalNew}
                taskRequest={dockAndTasks.taskRequest} hidden={hidden || dockAndTasks.zoomPane || dockAndTasks.terminal === 'hidden'}
                onOpenFile={(file, line, column) => editorTabs.openCode(file, line, undefined, column)}
                onHide={() => dockAndTasks.setTerminal('hidden')}
                onCloseAll={() => { dockAndTasks.setTerminal('closed'); dockAndTasks.setTaskRequest(null) }} />
            </ErrorBoundary>
          )}
        </WorkbenchCenter>
      }
      dock={!hosted && (
        <WorkspaceChatDock
          chatId={chatId} projectId={project.project_id} projectName={project.name}
          chatDock={dockAndTasks.chatDock} chatOpen={dockAndTasks.chatOpen} zoomHidden={dockAndTasks.zoomPane}
          chatFile={editorTabs.chatFile} activeFile={editorTabs.activeFile ?? editorTabs.previewFile} editorContexts={editorTabs.editorContexts}
          graphContext={graph.graphContext} ask={dockAndTasks.ask}
          beforePrompt={editorTabs.flushEditorState}
          onOpenChat={() => dockAndTasks.setChatOpen(true)}
          onClose={() => dockAndTasks.setChatOpen(false)}
          onConnectOpenCode={() => dockAndTasks.setConnectOpenCode(true)} onInspect={editorTabs.inspect}
          onCloseInspect={editorTabs.closeInspect} onOpenCode={editorTabs.openCode}
          onHighlight={graph.highlightFromChat} onOpenSettings={openWorkspaceSettings ?? (() => {})}
          onToggleDock={dockAndTasks.toggleDock}
          onDiagramPinned={(result) => {
            projectState.markPagesManuallyChosen()
            projectState.refreshPagesStatus()
            setFeedback(msg('Đã ghim sơ đồ "{title}" vào thẻ Sơ đồ.', { title: result.title }))
          }}
          onOpenStudyInvestigation={() => {
            setStudyInvRefreshKey((k) => k + 1)
            graph.setStudyNav((prev) => ({ ...prev, subView: 'investigation' }))
            selectView('study')
          }} />
      )}>
      <ErrorBoundary name={tr('Bảng phụ')} resetKey={project.project_id}>
        <WorkspaceDialogs
          project={project} hidden={hidden} activeEditor={editorTabs.activeEditor}
          symbols={editorTabs.documentSymbols.symbols} symbolsError={editorTabs.documentSymbols.error}
          exportScope={graph.exportScope} exportScopeLabel={graph.exportScopeLabel} exportFormat={graph.exportFormat}
          connectOpenCode={dockAndTasks.connectOpenCode} integrationsOpen={integrationsOpen} indexOptionsOpen={indexOptionsOpen}
          finder={dockAndTasks.finder} recentFiles={editorTabs.recentFiles}
          taskPicker={dockAndTasks.taskPicker} taskHistory={dockAndTasks.taskHistory} worktrees={dockAndTasks.worktrees}
          openWorktree={openWorktree || undefined} joining={dockAndTasks.joining}
          onOpenCode={editorTabs.openCode} onOpenNodeId={graph.openNodeId} onOpenDiagnostics={() => dockAndTasks.togglePanel('diagnostics')}
          onError={setFeedback} onCloseExport={graph.closeExport}
          onCloseConnectOpenCode={() => dockAndTasks.setConnectOpenCode(false)}
          onCloseIntegrations={() => setIntegrationsOpen(false)}
          onCloseIndexOptions={() => setIndexOptionsOpen(false)}
          onSubmitIndexOptions={(opts) => { setIndexOptionsOpen(false); onReindex?.(opts) }}
          onCloseFinder={() => dockAndTasks.setFinder(false)}
          onRunTask={(task, oneshot) => void dockAndTasks.runTask(task, oneshot)} onCloseTaskPicker={() => dockAndTasks.setTaskPicker(false)}
          onCloseWorktrees={() => dockAndTasks.setWorktrees(false)} onCloseJoining={() => dockAndTasks.setJoining(false)}
          onJoinedCollab={() => editorTabs.setTab('collab')} />
      </ErrorBoundary>
    </WorkspaceShell>
  )
}
