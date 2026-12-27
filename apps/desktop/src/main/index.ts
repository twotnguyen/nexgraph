import { app, BrowserWindow, dialog, shell } from 'electron'
import * as electron from 'electron'
import type { EngineHandle } from './platform/engine/launcher'
import { subscribeEvents } from './platform/engine/events'
import { closeAllAgents, closeWindowResources, registerIpc, registerSmokeLoopbackOrigin, stopAllMcpHttp, stopAllWatchers, stopEditorProcesses, stopNexAccounts } from './ipc'
import { closesAgents, confirmUnload } from './app/unload-guard'
import { basename, join } from 'node:path'
import { resolveEngineCommand } from './platform/engine/resolve-command'
import { getHealth } from './platform/engine/client'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { runRendererSmoke, runWorkspaceAcceptanceSmoke } from './app/smoke-desktop'
import { EngineSupervisor } from './platform/engine/supervisor'
import { runSmoke, runWithSmokeCleanup } from './app/smoke'
import { externalWebUrl, isSameDocument } from './platform/external-links'
import { accountDevHooks, devRendererUrl } from './app/dev-hooks'
import { installPermissionHandlers } from './app/permissions'
import { getMenuLocale, installAppMenu, setCheckUpdatesHandler } from './app/appMenu'
import { titlebarWindowOptions } from './app/titlebar'
import { Updater, electronUpdateEnv } from './app/update/updater'
import { WindowSet } from './app/windows'
import { startupTiming } from './app/diagnostics/startup-timing'
import { rendererCrashLoop } from './app/diagnostics/renderer-crash-loop'
import { memorySampler } from './app/diagnostics/memory-sampler'
import { collectCrashDiagnostics, formatCrashDiagnostics } from './app/diagnostics/crash-diagnostics'
import { PAGES_PARTITION, attachGraphPageWebview, bindGraphPageGuest, installGraphPagesProtocol, registerGraphPageScheme, wireGraphPageContents } from './features/graph-pages/protocol'
import { graphPagesLibsDir } from './features/graph-pages/libs-dir'
import { pageRoots } from './features/graph-pages/roots'
import { pathToFileURL } from 'node:url'
import { reapOrphanNexSidecarsAsync } from './features/agent/nex/sidecar'

const APP_STARTED_AT = Date.now()
const QUIT_SHUTDOWN_TIMEOUT_MS = 8_000

// Scheme `nxpage://` phải đăng ký trước khi app sẵn sàng (SRI/CORS của trang Graphify cần secure).
registerGraphPageScheme()
if (process.platform === 'darwin') {
  // P2-02: ngăn AppKit tự chèn mục "Enter Full Screen" vào menu View trước khi cửa sổ/menu khởi tạo.
  try { electron.systemPreferences?.registerDefaults?.({ NSFullScreenMenuItemEverywhere: false }) } catch { /* bỏ qua trên mock */ }
}

// Kiểm bản cài dùng kho tài khoản riêng, không đọc/ghi cấu hình AI thật của người dùng.
if (process.env.NEXGRAPH_USER_DATA_DIR) {
  mkdirSync(process.env.NEXGRAPH_USER_DATA_DIR, { recursive: true })
  app.setPath('userData', process.env.NEXGRAPH_USER_DATA_DIR)
}

/** Mọi cửa sổ đang mở; menu File → Cửa sổ mới thêm vào đây thay vì ghi đè cửa sổ chính. */
const appWindows = new WindowSet<BrowserWindow>()
const mainWindowRef = (): BrowserWindow | null => appWindows.main()
/** Gửi sự kiện engine tới mọi cửa sổ (mỗi cửa sổ là một renderer độc lập). */
const broadcast = (channel: string, payload: unknown): void => {
  for (const win of appWindows.all()) win.webContents.send(channel, payload)
}

const dataDir = process.env.NEXGRAPH_DATA_DIR ?? join(app.getPath('userData'), 'engine-data')
// apps/desktop -> gốc repo (chỉ dùng lúc dev)
const repoRoot = join(app.getAppPath(), '..', '..')

// Chuyển sự kiện SSE của engine lên renderer; tự mở lại luồng khi engine khởi động lại hoặc luồng đứt.
let stopEvents: (() => void) | null = null
let retry: NodeJS.Timeout | null = null
function followEvents(handle: EngineHandle | null): void {
  stopEvents?.()
  stopEvents = null
  if (retry) clearTimeout(retry)
  if (!handle) return
  stopEvents = subscribeEvents(
    handle,
    (e) => broadcast('engine:event', e),
    () => {
      retry = setTimeout(() => followEvents(supervisor.getHandle()), 1000)
    }
  )
}

const engineCommand = () => resolveEngineCommand({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, repoRoot })
const graphPagePreloadUrl = (): string => pathToFileURL(join(__dirname, '../preload/graphPage.js')).toString()
const supervisor = new EngineSupervisor(
  engineCommand,
  dataDir,
  (status) => {
    broadcast('engine:status-changed', status)
    followEvents(status.state === 'ready' ? supervisor.getHandle() : null)
  },
  undefined,
  {},
  app.isPackaged
)

async function createWindow(show = true): Promise<void> {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    title: 'NexGraph',
    ...titlebarWindowOptions(process.platform),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Khung nhúng trang `.nexgraph/` là <webview>; `will-attach-webview` bên dưới chỉ cho
      // đúng partition/preload/src của tính năng gắn vào, mọi thứ khác bị chặn.
      webviewTag: true,
      webgl: !app.commandLine.hasSwitch('disable-webgl')
    }
  })
  appWindows.add(win)
  startupTiming.mark('window-created')
  // Giữ tham chiếu webContents: sau khi cửa sổ đóng, `win.webContents` không truy cập được nữa
  // nhưng tài nguyên (agent/terminal) vẫn phải được dọn theo đúng chủ cũ.
  const contents = win.webContents
  win.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    attachGraphPageWebview(event, webPreferences, params, { preloadUrl: graphPagePreloadUrl(), roots: pageRoots }, win.webContents)
  })
  // REV-17: từ chối mặc định mọi quyền (camera, vị trí, thông báo, USB…); app không dùng quyền nào.
  installPermissionHandlers(win.webContents.session)
  const openExternal = (raw: string) => {
    const url = externalWebUrl(raw)
    if (url) void shell.openExternal(url).catch(() => {})
  }
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (isSameDocument(win.webContents.getURL(), url)) return
    event.preventDefault()
    openExternal(url)
  })
  if (show) win.once('ready-to-show', () => win.show())
  // Renderer chặn unload khi còn tệp chưa lưu (beforeunload); preventDefault ở đây là cho phép đóng.
  win.webContents.on('will-prevent-unload', (e) => {
    if (confirmUnload((o) => dialog.showMessageBoxSync(win, o))) e.preventDefault()
    else updater.cancelInstallOnQuit()
  })
  // Reload/renderer chết của MỘT cửa sổ chỉ dọn phiên agent + terminal của chính cửa sổ đó.
  win.webContents.on('did-start-navigation', (e) => { if (closesAgents(e)) closeWindowResources(contents) })
  win.webContents.on('render-process-gone', () => {
    closeWindowResources(contents)
    // Chết lặp trong một phút: ghi gói chẩn đoán + hỏi một lần thay vì để renderer tự nạp lại vô hạn (W4.3).
    if (rendererCrashLoop.record()) {
      console.error(formatCrashDiagnostics(collectCrashDiagnostics({
        appVersion: app.getVersion(),
        startup: startupTiming,
        peakRssMb: memorySampler.peakRssMb(),
        rendererCrashesLastMinute: rendererCrashLoop.count
      })))
      if (!win.isDestroyed()) {
        void dialog.showMessageBox(win, {
          type: 'warning',
          title: 'Cửa sổ liên tục bị chết',
          message: 'Cửa sổ ứng dụng đã chết nhiều lần trong thời gian ngắn.',
          detail: 'Tải lại cửa sổ có thể tiếp tục lỗi nếu nguyên nhân nằm ở dữ liệu hoặc phần cứng. Hãy thử lại, hoặc đóng app và gửi nhật ký chẩn đoán khi báo lỗi.',
          buttons: ['Tải lại cửa sổ', 'Đóng app'],
          defaultId: 0,
          cancelId: 1
        }).then(({ response }) => {
          if (response === 0 && !win.isDestroyed()) void win.webContents.reload()
          else app.quit()
        }).catch(() => { /* hộp thoại hỏng không được làm chết main */ })
      }
    }
  })
  win.on('closed', () => {
    // Đóng một trong nhiều cửa sổ không được giết phiên đang chạy ở cửa sổ khác; chỉ cửa sổ
    // cuối đóng mới dọn toàn bộ (và before-quit vẫn dọn toàn bộ khi thoát app).
    closeWindowResources(contents)
    if (appWindows.remove(win).empty) void closeAllAgents()
  })

  const rendererUrl = devRendererUrl(app.isPackaged)
  if (rendererUrl) await win.loadURL(rendererUrl)
  else await win.loadFile(join(__dirname, '../renderer/index.html'))
  startupTiming.mark('window-loaded')
  console.info(`[startup] ${JSON.stringify(startupTiming.summary().marks)}`)
}

const focusedOrMainWindow = (): BrowserWindow | null => BrowserWindow.getFocusedWindow() ?? mainWindowRef()
// Cập nhật từ GitHub Releases: kiểm khi mở app + mục menu/Cài đặt; cài bản mới ở bước cuối của before-quit.
const updater = new Updater(electronUpdateEnv(focusedOrMainWindow, getMenuLocale, (state) => {
  broadcast('update:state-changed', state)
}))
setCheckUpdatesHandler(() => { void updater.check(true) })
const ipc = registerIpc(
  () => supervisor.getHandle(),
  focusedOrMainWindow,
  engineCommand,
  dataDir,
  accountDevHooks(app.isPackaged),
  () => { void createWindow() },
  (locale) => installAppMenu(mainWindowRef, locale),
  { getStatus: () => supervisor.getStatus(), restart: () => supervisor.restart() },
  {
    getState: () => updater.getState(),
    check: () => updater.check(true),
    download: () => updater.download(),
    installAndRestart: () => updater.installAndRestart(),
    openReleasePage: () => updater.openReleasePage(),
    dismiss: () => updater.dismiss()
  }
)

// NEXGRAPH_SMOKE=1: kiểm engine; script smoke:packaged còn kiểm index/fs/agent qua preload và IPC thật.
async function smoke(): Promise<void> {
  const watchdog = setTimeout(() => {
    console.log('SMOKE FAIL timeout 90s')
    app.exit(1)
  }, 90_000)
  try {
    await supervisor.startEngine()
    const handle = supervisor.getHandle()
    if (!handle) {
      const status = supervisor.getStatus()
      throw new Error(status.state === 'error' ? status.message : 'engine not ready')
    }
    let root: string | undefined
    let engineExited = false
    handle.onExit(() => { engineExited = true })
    const result = await runWithSmokeCleanup(
      async () => {
        root = mkdtempSync(join(process.env.NEXGRAPH_SMOKE_SOURCE_PARENT ?? tmpdir(), 'nexgraph-smoke-Đồ án-'))
        ipc.approveProjectPath(root)
        await getHealth(handle)
        const engine = await runSmoke(handle)
        const url = process.env.NEXGRAPH_SMOKE_LLM_URL
        registerSmokeLoopbackOrigin(url ?? null)
        let desktop = ''
        if (url) {
          await createWindow(false)
          const win = mainWindowRef()
          if (!win) throw new Error('main window not created')
          const script = `(${runRendererSmoke.toString()})(window.nexgraph, ${JSON.stringify(root)}, ${JSON.stringify(url)})`
          desktop = await win.webContents.executeJavaScript(script) as string
          await win.loadURL(win.webContents.getURL())
          const check = `(${runWorkspaceAcceptanceSmoke.toString()})(${JSON.stringify(basename(root))}, ${app.commandLine.hasSwitch('disable-webgl')}, window.nexgraph)`
          desktop += ` ${await win.webContents.executeJavaScript(check) as string}`
        }
        return `${engine}${desktop ? ` ${desktop}` : ''}`
      },
      async () => {
        registerSmokeLoopbackOrigin(null)
        for (const win of appWindows.all()) if (!win.isDestroyed()) win.destroy()
        stopAllWatchers()
        await Promise.allSettled([stopEditorProcesses(), closeAllAgents(), supervisor.stop(), stopAllMcpHttp(), stopNexAccounts()])
      },
      () => {
        if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      }
    )
    if (!engineExited) throw new Error(`engine did not exit (PID ${handle.pid})`)
    await new Promise<void>((resolve, reject) => {
      const address = new URL(handle.baseUrl)
      const connection = createConnection({ host: address.hostname, port: Number(address.port) })
      connection.setTimeout(2_000)
      connection.once('connect', () => {
        connection.destroy()
        reject(new Error('engine still accepts connections on its loopback port'))
      })
      connection.once('error', (error: NodeJS.ErrnoException) => error.code === 'ECONNREFUSED' ? resolve() : reject(error))
      connection.once('timeout', () => {
        connection.destroy()
        reject(new Error('engine shutdown loopback probe timed out'))
      })
    })
    console.log(result)
    console.log(`SMOKE ENGINE STOPPED pid=${handle.pid}`)
    clearTimeout(watchdog)
    app.exit(0)
  } catch (err) {
    // Lỗi IPC đôi khi là object {code, message} (không phải Error): in rõ để không ra `[object Object]`.
    const detail = err instanceof Error ? err.message
      : err && typeof err === 'object' ? JSON.stringify(err)
      : String(err)
    console.log(`SMOKE FAIL ${detail}`)
    app.exit(1)
  }
}

app.whenReady().then(() => {
  startupTiming.mark('ready')
  memorySampler.start(30_000, (s) => {
    if (s.rssMb > 1536) console.warn(`[diagnostics] RSS ${(s.rssMb)} MB (heap ${s.heapUsedMb} MB)`)
  })
  // Dọn sidecar Nex mồ côi của lần chạy trước bị kill cứng/crash; chạy bất đồng bộ để không chặn main thread Windows.
  setTimeout(() => { void reapOrphanNexSidecarsAsync(join(app.getPath('userData'), 'nex'), { before: APP_STARTED_AT }).catch(() => { /* bỏ qua */ }) }, 0)
  // Partition riêng cho trang nhúng: chỉ scheme nxpage (cả trang lẫn thư viện đóng gói cục bộ), chặn 100% mạng ngoài.
  // `electron.session?.` vì test main giả lập 'electron' không có session; tiến trình thật luôn có.
  const pagesSession = electron.session?.fromPartition?.(PAGES_PARTITION)
  if (pagesSession) installGraphPagesProtocol(pagesSession, { roots: pageRoots, libsDir: graphPagesLibsDir() })
  app.on('web-contents-created', (_event, contents) => {
    // Chỉ guest đã qua will-attach-webview mới có binding (owner + dự án + gốc dự án).
    const binding = bindGraphPageGuest(contents)
    if (binding) wireGraphPageContents(contents, binding)
  })
  if (process.env.NEXGRAPH_SMOKE === '1') {
    void smoke()
    return
  }
  // Thay menu mặc định File/Edit/View/Window bằng menu chứa đầy đủ lệnh của NexGraph.
  installAppMenu(mainWindowRef)
  void createWindow()
  void supervisor.startEngine()
  updater.scheduleStartupCheck()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.env.NEXGRAPH_SMOKE === '1') return
  app.quit()
})

// [N1-A1-orphan] SIGTERM/SIGINT/SIGHUP (kill, đăng xuất, Ctrl+C khi chạy dev) đi qua đường thoát chuẩn để
// before-quit dừng engine và sidecar Nex; mặc định Node thoát ngay, để lại `opencode serve` mồ côi.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => app.quit())

// Đợi engine dừng hẳn (kể cả cây tiến trình) rồi mới thoát, để không để lại tiến trình mồ côi.
let quitting = false
app.on('before-quit', (e) => {
  if (quitting) return
  e.preventDefault()
  // close() hỏi beforeunload trước; chọn “Ở lại” thì mọi dịch vụ phải tiếp tục chạy.
  // Đóng mọi cửa sổ; cửa sổ cuối đóng → window-all-closed → app.quit() → before-quit lần nữa.
  const open = appWindows.all()
  if (open.length > 0) {
    for (const win of open) win.close()
    return
  }
  quitting = true
  stopAllWatchers()
  // Có bản cập nhật chờ cài (Windows): chạy bộ cài sau khi engine/agent/debugger/sidecar Nex đã dừng (tối đa 8 giây), rồi thoát.
  let quitTimer: NodeJS.Timeout | null = null
  const quitDeadline = new Promise<void>((resolve) => {
    quitTimer = setTimeout(resolve, QUIT_SHUTDOWN_TIMEOUT_MS)
    quitTimer.unref?.()
  })
  void Promise.race([
    Promise.allSettled([stopEditorProcesses(), closeAllAgents(), supervisor.stop(), stopAllMcpHttp(), stopNexAccounts()]),
    quitDeadline
  ]).finally(() => {
    if (quitTimer) clearTimeout(quitTimer)
    memorySampler.stop()
    updater.quitOrInstall()
  })
})
