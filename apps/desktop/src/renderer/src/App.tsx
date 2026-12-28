import { useCallback, useEffect, useRef, useState } from 'react'
import { vi, tr } from './i18n/strings'
import { useLocale } from './shared/lib/locale'
import type { HostCommand } from '@nexgraph/contracts/api'
import type { EngineStatus } from '@nexgraph/contracts/engine-status'
import type { IndexOptions, ProjectSummary, ScanInfo } from '@nexgraph/contracts/graph-types'
import { EngineStatusBar } from './shared/ui/EngineStatusBar'
import { clearNotifications, notify, toggleNotifications } from './shared/ui/NotificationCenter'
import { ShortcutCheatsheetModal } from './shared/ui/ShortcutCheatsheetModal'
import { errorText } from './shared/lib/errorText'
import { openFileFromMenu } from './app/fileMenuActions'
import { installAppMenuBridge } from './app/appMenuBridge'
import { WorkbenchBar } from './app/layout/WorkbenchBar'
import { UpdateBanner } from './app/layout/UpdateBanner'
import { ErrorBoundary } from './shared/ui/ErrorBoundary'
import { CommandPaletteHost } from './app/layout/CommandPalette'
import { CommandsEnabled, installKeymap, useCommand } from './shared/lib/commands'
import { getEditorPrefs, setBlame, setEditorPrefs, setVimMode, useBlame, useVimMode } from './shared/lib/editorPrefs'
import { loadExtensions } from './features/extensions/extensions'
import { LargeProjectScreen } from './app/screens/LargeProjectScreen'
import { IndexingScreen, IndexingStepper } from './app/screens/IndexingScreen'
import { IndexingGraphStage } from './app/screens/IndexingGraphStage'
import { ConfirmDialogHost } from './shared/ui/ConfirmDialog'
import { shortPath } from './shared/lib/formatPath'
import { ProjectOverviewScreen, type WorkspaceTab } from './app/screens/ProjectOverviewScreen'
import { SettingsScreen } from './app/screens/SettingsScreen'
import { LicensesScreen } from './app/screens/LicensesScreen'
import { ProjectsScreen } from './app/screens/ProjectsScreen'
import { WorkspaceScreen } from './app/screens/WorkspaceScreen'
import { WorkspaceTabsProvider } from './app/screens/workspace/workspaceTabsStore'
import { GlobalViewScreen } from './app/screens/GlobalViewScreen'
import { errorMsg } from './shared/lib/errorText'
import { msgText, type Message } from './shared/lib/messages'

type Screen =
  | { name: 'projects' }
  | { name: 'scan'; project: ProjectSummary }
  | { name: 'large'; project: ProjectSummary; scan: ScanInfo }
  | { name: 'indexing'; project: ProjectSummary; subdir: string | null; options?: IndexOptions; rebuild?: boolean; exploring?: boolean; attempt?: number }
  | { name: 'overview'; project: ProjectSummary }
  | { name: 'workspace'; project: ProjectSummary; tab?: WorkspaceTab; initialLayerId?: string; initialCommand?: HostCommand }
  | { name: 'settings'; back: Screen; page?: string; keymapQuery?: string }
  | { name: 'licenses'; back: Screen }
  | { name: 'global'; projectIds: string[] }

/** Kiểm tra kích thước trước khi lập chỉ mục. Lỗi khi quét không chặn: coi như dự án không lớn. */
function ScanStep({ project, onDone }: { project: ProjectSummary; onDone: (scan: ScanInfo | null) => void }) {
  const onDoneRef = useRef(onDone)
  onDoneRef.current = onDone
  useEffect(() => {
    const api = window.nexgraph
    if (!api) return
    let alive = true
    api.index
      .scan(project.project_id)
      .then((s) => alive && onDoneRef.current(s))
      .catch(() => alive && onDoneRef.current(null))
    return () => {
      alive = false
    }
  }, [project.project_id])
  return (
    <main className="screen task-screen welcome-page indexing-wu" aria-busy="true">
      <div className="welcome welcome-indexing">
        <header className="welcome-head indexing-head">
          <span className="welcome-icon"><span className="canvas-spinner" data-nx-spinner="true" aria-hidden="true" style={{ width: 20, height: 20 }} /></span>
          <div>
            <h1>{project.name}</h1>
            <p className="mono" title={project.path}>{shortPath(project.path, 58)}</p>
          </div>
        </header>
        <IndexingGraphStage state="scanning" progress={0.14} caption={tr('Đang quét cấu trúc thư mục dự án…')} />
        <IndexingStepper activeIndex={0} completed={false} />
        <section className="task-panel welcome-section" role="status" aria-label={vi.large.scanning}>
          <div className="phase">
            <div className="phase-head">
              <strong>{vi.large.scanning}</strong>
              <span className="muted">{tr('Đang chuẩn bị…')}</span>
            </div>
            <div className="bar indeterminate"><div className="bar-fill" /></div>
          </div>
        </section>
      </div>
    </main>
  )
}

function AppInner() {
  const locale = useLocale()
  const [status, setStatus] = useState<EngineStatus>({ state: 'starting' })
  const [screen, setScreen] = useState<Screen>({ name: 'projects' })
  const [cheatsheetOpen, setCheatsheetOpen] = useState(false)
  const initialHostCommand = useRef(window.nexgraph?.host?.initialCommand)
  const [hostError, setHostError] = useState<Message | null>(null)

  useEffect(() => {
    const api = window.nexgraph
    if (!api) return
    let alive = true
    let eventReceived = false
    const off = api.engine.onStatus((status) => {
      eventReceived = true
      setStatus(status)
    })
    const failed = (e: unknown) => {
      if (alive && !eventReceived) setStatus({ state: 'error', message: msgText(errorMsg(e)), messageKey: undefined })
    }
    void api.engine.status().then((s) => alive && !eventReceived && setStatus(s), failed)
    return () => {
      alive = false
      off()
    }
  }, [])

  // Chạy trong extension: thư mục do nền mở sẵn, bỏ qua bước chọn dự án.
  const hostFolder = window.nexgraph?.host?.folder
  useEffect(() => {
    if (hostFolder || initialHostCommand.current?.name !== 'settings') return
    initialHostCommand.current = undefined
    setScreen({ name: 'settings', back: { name: 'projects' } })
  }, [hostFolder])

  const screenNameRef = useRef(screen.name)
  screenNameRef.current = screen.name
  useEffect(() => {
    const api = window.nexgraph
    if (!api || !hostFolder || status.state !== 'ready' || screenNameRef.current !== 'projects') return
    let alive = true
    api.project.open(hostFolder)
      .then((project) => {
        if (!alive) return
        setHostError(null)
        const command = initialHostCommand.current
        const tab = api.host?.initialView as WorkspaceTab | undefined
        const hasGraph = project.last_indexed_at != null
        const base: Screen = hasGraph
          ? { name: 'workspace', project, tab, initialCommand: command?.name === 'settings' ? undefined : command }
          : { name: 'scan', project }
        if (hasGraph || command?.name === 'settings') initialHostCommand.current = undefined
        setScreen((current) => {
          if (current.name === 'settings') return { ...current, back: base }
          if (current.name !== 'projects') return current
          if (command?.name === 'settings') return { name: 'settings', back: base }
          if (command?.name === 'overview' && hasGraph) return { name: 'overview', project }
          return base
        })
      })
      .catch((error: unknown) => { if (alive) setHostError(errorMsg(error)) })
    return () => { alive = false }
  }, [hostFolder, status.state])

  // Lệnh chọn thẻ từ nền khi đang ở màn Tổng quan: vào không gian làm việc đúng thẻ đó.
  // Lệnh từ nền khi không ở không gian làm việc (màn đó tự xử lý lệnh của nó): chọn thẻ, mở Cài đặt, về Tổng quan.
  useEffect(() => window.nexgraph?.host?.onCommand((c, arg) => {
    if (screen.name === 'workspace' || (screen.name === 'indexing' && screen.exploring)) return
    const at = screen.name === 'settings' ? screen.back : screen // màn nằm dưới Cài đặt
    if (c === 'settings' && screen.name !== 'settings') setScreen({ name: 'settings', back: screen })
    else if (c === 'overview' && screen.name === 'settings') setScreen(screen.back)
    else if (c.startsWith('view:') && (at.name === 'overview' || at.name === 'workspace')) setScreen({ name: 'workspace', project: at.project, tab: c.slice(5) as WorkspaceTab })
    else if (c.startsWith('panel:') || c === 'export' || c === 'highlight' || c.startsWith('view:')) {
      if (at.name === 'overview' || at.name === 'workspace') setScreen({ name: 'workspace', project: at.project, initialCommand: { name: c, arg } })
      else initialHostCommand.current = { name: c, arg }
    }
  }), [screen])

  const unwrapOverlay = (s: Screen): Screen => (s.name === 'settings' || s.name === 'licenses') ? unwrapOverlay(s.back) : s
  const underlying = unwrapOverlay(screen)
  const overlayOpen = screen.name === 'settings' || screen.name === 'licenses'
  const indexing = underlying.name === 'indexing' ? underlying : undefined
  const workspace = underlying.name === 'workspace' && (!overlayOpen || !hostFolder) ? underlying : undefined

  const showCompletedGraph = (project: ProjectSummary, name: 'workspace' | 'overview') => {
    const pending = { ...project, last_indexed_at: null, last_index_commit: null }
    const command = initialHostCommand.current
    initialHostCommand.current = undefined
    setScreen(name === 'workspace' && command?.name !== 'overview'
      ? { name: 'workspace', project: pending, initialCommand: command } : { name: 'overview', project: pending })
    void window.nexgraph.project.list().then((projects) => {
      const latest = projects.find((p) => p.project_id === project.project_id && p.last_indexed_at != null)
      if (latest) setScreen((current) =>
        (current.name === 'workspace' || current.name === 'overview') && current.project === pending
          ? { ...current, project: latest } : current)
    }).catch(() => {}) // Tổng quan đọc thêm mốc lập chỉ mục từ số liệu đồ thị.
  }

  // Vào một dự án vừa đăng ký (chọn ở danh sách hoặc mở worktree): đã lập chỉ mục thì vào thẳng không gian làm việc, chưa thì quét trước.
  const enterProject = useCallback((project: ProjectSummary) => {
    setHostError(null)
    setScreen(project.last_indexed_at != null ? { name: 'workspace', project } : { name: 'scan', project })
  }, [])

  useEffect(() => installAppMenuBridge(), [])
  // Nhãn menu hệ thống do main dựng: gửi ngôn ngữ UI mỗi lần đổi để main dựng lại thanh menu.
  useEffect(() => {
    const api = window.nexgraph?.menu
    if (!api?.setLocale) return
    void api.setLocale(locale).catch(() => {})
  }, [locale])
  useEffect(() => (window.nexgraph?.host ? undefined : installKeymap()), [])
  useEffect(() => { if (!window.nexgraph?.host) void loadExtensions() }, [])

  // Menu File: các lệnh cần hộp thoại/cửa sổ thuộc tầng App, không phụ thuộc màn đang mở.
  const desktop = !window.nexgraph?.host
  const activeProjectId = 'project' in underlying ? underlying.project.project_id : undefined
  useCommand('file.open', () => {
    const api = window.nexgraph.file
    if (!api?.pickOpen) { notify(tr('NexGraph chưa hỗ trợ tính năng này.')); return }
    if (!activeProjectId) { notify(tr('Hãy mở một dự án trước khi mở tệp.')); return }
    void api.pickOpen(activeProjectId).then((picked) => {
      if (picked && !openFileFromMenu(picked.path, picked.relative)) {
        notify(tr('Hãy mở không gian làm việc của dự án để xem tệp đã chọn.'))
      }
    }).catch((e) => notify(errorText(e)))
  }, desktop)
  useCommand('folder.open', () => {
    void window.nexgraph.project.pickFolder().then((path) => {
      if (path) return window.nexgraph.project.open(path).then(enterProject)
    }).catch((e) => notify(errorText(e)))
  }, desktop)
  useCommand('window.new', () => {
    void window.nexgraph.window?.openNew?.().catch((e) => notify(errorText(e)))
  }, desktop)
  useCommand('window.close', () => { window.close() }, desktop)
  // Khi Không gian làm việc hiện, màn đó tự đăng ký lệnh; Cài đặt vẫn mở được trang phím tắt.
  const appCommands = !(screen.name === 'workspace' || (screen.name === 'indexing' && screen.exploring))
  const openSettings = (page?: string, keymapQuery?: string) => setScreen((s) =>
    s.name === 'settings'
      ? { ...s, page, ...(keymapQuery !== undefined ? { keymapQuery } : {}) }
      : { name: 'settings', back: s, page, ...(keymapQuery !== undefined ? { keymapQuery } : {}) }
  )
  useCommand('help.shortcuts', () => setCheatsheetOpen((v) => !v))
  useCommand('settings.open', () => openSettings(), appCommands)
  useCommand('keymap.open', () => openSettings('keymap'), appCommands)
  useCommand('extensions.open', () => openSettings('extensions'), appCommands)
  useCommand('notifications.toggle', toggleNotifications, desktop)
  useCommand('notification.clear', clearNotifications, desktop)
  useCommand('window.toggle_fullscreen', () => {
    void window.nexgraph?.window?.toggleFullscreen?.().catch(() => {})
  }, desktop)
  useCommand('app.zoom_in', () => {
    void window.nexgraph?.window?.zoom?.('in').catch(() => {})
  }, desktop)
  useCommand('app.zoom_out', () => {
    void window.nexgraph?.window?.zoom?.('out').catch(() => {})
  }, desktop)
  useCommand('app.zoom_reset', () => {
    void window.nexgraph?.window?.zoom?.('reset').catch(() => {})
  }, desktop)
  useCommand('file.toggle_auto_save', () => {
    const on = getEditorPrefs().autoSave === 'off'
    setEditorPrefs({ autoSave: on ? 'afterDelay' : 'off' })
    notify(on ? tr('Đã bật tự lưu') : tr('Đã tắt tự lưu'))
  }, desktop)
  // Menu Help → Giấy phép mã nguồn mở; mở được từ mọi màn, kể cả khi Không gian làm việc đang hiện.
  useCommand('licenses.open', () => setScreen((s) => (s.name === 'licenses' ? s : { name: 'licenses', back: s })))
  useCommand('projects.open', () => setScreen({ name: 'projects' }), appCommands && screen.name !== 'projects' && !workspace && !indexing?.exploring)
  const vimOn = useVimMode()
  useCommand('editor.toggle_vim', () => setVimMode(!vimOn))
  const blameOn = useBlame()
  useCommand('git.blame', () => setBlame(!blameOn))

  return (
    <WorkspaceTabsProvider>
    <div className="app">
      {!window.nexgraph?.host && <WorkbenchBar project={'project' in screen ? screen.project : null} />}
      {!window.nexgraph?.host && <UpdateBanner />}
      {hostError && screen.name === 'projects' && <p role="alert" className="inline-message error">{msgText(hostError)}</p>}
      {screen.name === 'projects' && (
        <ProjectsScreen engineReady={status.state === 'ready'}
          engineStatus={status}
          onRestartEngine={() => void window.nexgraph.engine.restart()}
          onOpenSettings={() => setScreen({ name: 'settings', back: screen })}
          onOpenGlobal={(projectIds) => setScreen({ name: 'global', projectIds })}
          onOpened={enterProject} />
      )}
      {screen.name === 'scan' && (
        <ScanStep
          project={screen.project}
          onDone={(scan) =>
            setScreen(scan?.large ? { name: 'large', project: screen.project, scan } : { name: 'indexing', project: screen.project, subdir: null })
          }
        />
      )}
      {screen.name === 'large' && (
        <LargeProjectScreen
          project={screen.project}
          scan={screen.scan}
          onChoose={(subdir) => setScreen({ name: 'indexing', project: screen.project, subdir })}
          onCancel={() => setScreen({ name: 'projects' })}
        />
      )}
      {indexing && (
        <CommandsEnabled value={!overlayOpen}>
          <IndexingScreen key={indexing.attempt ?? 0} project={indexing.project} subdir={indexing.subdir} options={indexing.options}
            rebuild={indexing.rebuild} hidden={overlayOpen}
            onRetry={() => setScreen({ ...indexing, exploring: false, attempt: (indexing.attempt ?? 0) + 1 })}
            onExplore={() => showCompletedGraph(indexing.project, 'workspace')}
            onBack={(completed) => completed ? showCompletedGraph(indexing.project, 'overview')
              : setScreen(indexing.rebuild ? { name: 'overview', project: indexing.project } : { name: 'projects' })}
            onShowExisting={(terminal) => setScreen(terminal ? { name: 'workspace', project: indexing.project } : { ...indexing, exploring: true })}
            renderExisting={indexing.exploring && (!overlayOpen || !hostFolder) ? (notice) => (
              <WorkspaceScreen project={indexing.project} hidden={overlayOpen} indexNotice={notice} backLabel={vi.indexing.backToProgress}
                onOpenSettings={(page) => setScreen({ name: 'settings', back: indexing, page })}
                onBack={() => setScreen({ ...indexing, exploring: false })} />
            ) : undefined} />
        </CommandsEnabled>
      )}
      {screen.name === 'overview' && (
        <ProjectOverviewScreen
          project={screen.project}
          onBack={() => setScreen({ name: 'projects' })}
          onOpenSettings={() => setScreen({ name: 'settings', back: screen })}
          onOpenWorkspace={(tab, layerId) => setScreen({ name: 'workspace', project: screen.project, tab, initialLayerId: layerId })}
          onReindex={(options) => setScreen({ name: 'indexing', project: screen.project, subdir: null, options, rebuild: true })}
        />
      )}
      {workspace && (
        <CommandsEnabled value={!overlayOpen}>
          <WorkspaceScreen key={`${workspace.project.project_id}:${workspace.tab ?? 'overview'}`} project={workspace.project} hidden={overlayOpen}
            initialTab={workspace.tab} initialLayerId={workspace.initialLayerId} initialCommand={workspace.initialCommand} onOpenSettings={openSettings} onOpenProject={enterProject}
            onOpenProjects={() => setScreen({ name: 'projects' })}
            onReindex={(options) => setScreen({ name: 'indexing', project: workspace.project, subdir: null, options, rebuild: true })}
            onBack={() => setScreen({ name: 'overview', project: workspace.project })} />
        </CommandsEnabled>
      )}
      {screen.name === 'global' && <GlobalViewScreen projectIds={screen.projectIds} onBack={() => setScreen({ name: 'projects' })} />}
      {screen.name === 'licenses' && <LicensesScreen onBack={() => setScreen(screen.back)} />}
      {screen.name === 'settings' && <SettingsScreen key={screen.page ?? ''} initialPage={screen.page}
        initialKeymapQuery={screen.keymapQuery}
        backLabel={screen.back.name === 'projects' ? vi.settings.back : tr('← Quay lại')}
        onBack={() => setScreen(screen.back)}
        onOpenLicenses={() => setScreen({ name: 'licenses', back: screen })} />}
      <EngineStatusBar status={status} onRestart={() => void window.nexgraph.engine.restart()} />
      {!window.nexgraph?.host && <CommandPaletteHost />}
      <ShortcutCheatsheetModal
        open={cheatsheetOpen}
        onClose={() => setCheatsheetOpen(false)}
        onEditShortcut={(commandId) => {
          setCheatsheetOpen(false)
          openSettings('keymap', commandId)
        }}
      />
      <ConfirmDialogHost />
    </div>
    </WorkspaceTabsProvider>
  )
}

export default function App() {
  return (
    <ErrorBoundary name={tr('Ứng dụng')}>
      <AppInner />
    </ErrorBoundary>
  )
}
