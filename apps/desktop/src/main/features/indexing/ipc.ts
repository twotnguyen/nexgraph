import { app, BrowserWindow, dialog } from 'electron'
import type { WebContents } from 'electron'
import { join } from 'node:path'
import type { IndexOptions } from '@nexgraph/contracts/graph-types'
import { SecretStore } from '../../platform/settings'
import { EngineApiError } from '../../platform/engine/api'
import { IndexOptionsStore } from './index-options'
import { IndexSourceStore } from './index-sources'
import { type IpcContext, ownerIdOf, sendOwned } from '../../platform/ipc-context'
import { secretBox } from '../../platform/prefs'
import { WatchErrorNotifier } from './error-notice'
import { ProjectWatcher } from './project-watcher'

const watchers = new Map<string, ProjectWatcher>()
const watchStarts = new Map<string, symbol>()
/** Cửa sổ đang theo dõi từng dự án (`projectId -> Map<webContents.id, WebContents>`), giúp tách sạch đa cửa sổ. */
const watchSubscribers = new Map<string, Map<number, WebContents>>()
let activeWatchErrors: WatchErrorNotifier | null = null

const stopWatcherForProject = (pid: string): void => {
  watchStarts.delete(pid)
  watchers.get(pid)?.stop()
  watchers.delete(pid)
  watchSubscribers.delete(pid)
  activeWatchErrors?.clear(pid)
}

/** Dừng theo dõi của MỘT cửa sổ (reload, renderer chết, đóng cửa sổ); giữ nguyên watcher nếu cửa sổ khác vẫn mở cùng dự án. */
export function stopWatchersOwnedBy(owner: WebContents): void {
  const id = ownerIdOf(owner)
  for (const [pid, subs] of [...watchSubscribers]) {
    if (!subs.delete(id)) continue
    if (subs.size === 0) stopWatcherForProject(pid)
  }
}

/** Dừng mọi watcher (thoát app). */
export function stopAllWatchers(): void {
  watchStarts.clear()
  for (const w of watchers.values()) w.stop()
  watchers.clear()
  watchSubscribers.clear()
}

/** Lập chỉ mục, tuỳ chọn index nhớ theo dự án, nguồn bổ sung (W11) và tự cập nhật khi tệp đổi. */
export function registerIndexingIpc(ctx: IpcContext): void {
  const { on, onFrom, api, rootOf, getWindow } = ctx
  stopAllWatchers()
  const notifyProjectWindows = (pid: string, channel: string, payload: unknown): void => {
    const subs = watchSubscribers.get(pid)
    if (subs && subs.size > 0) {
      for (const wc of subs.values()) sendOwned(wc, channel, payload)
      return
    }
    sendOwned(getWindow()?.webContents, channel, payload)
  }
  // UI-REFRESH-ERR: lỗi refresh nền gửi đúng các cửa sổ đang mở dự án (không gửi nhầm cửa sổ đang focus khác).
  const watchErrors = new WatchErrorNotifier(
    (failure) => notifyProjectWindows(failure.projectId, 'watch:error', failure),
    (projectId) => notifyProjectWindows(projectId, 'watch:ok', projectId)
  )
  activeWatchErrors = watchErrors
  const indexSources = new IndexSourceStore(join(app.getPath('userData'), 'index-sources.json'),
    new SecretStore(join(app.getPath('userData'), 'index-source-secrets.json'), secretBox))
  const indexOptions = new IndexOptionsStore(join(app.getPath('userData'), 'index-options.json'))
  ctx.onProjectRemove((pid) => {
    indexSources.forget(pid)
    indexOptions.forget(pid)
    stopWatcherForProject(pid)
  })
  on('index:scan', (pid: string) => api().scan(pid))
  on('index:options', async (pid: string) => indexOptions.remembered(pid))
  on('index:start', async (pid: string, opts?: IndexOptions) => {
    ctx.invalidateProjectRoot(pid)
    try {
      // Lựa chọn dính của dự án (includeDocs…) áp trước, rồi nguồn bổ sung; renderer không phải gửi lại.
      const resolved = indexSources.resolve(pid, indexOptions.resolve(pid, opts))
      return { jobId: (await api().startIndex(pid, resolved.opts, resolved.postgresDsn)).job_id }
    } catch (error) {
      if (error instanceof EngineApiError && error.code === 'index_running' && error.jobId) return { jobId: error.jobId }
      throw error
    }
  })
  on('index:status', (jobId: string) => api().getJob(jobId))
  on('index:cancel', async (jobId: string) => void (await api().cancelJob(jobId)))
  on('index:refresh', (pid: string) => api().refresh(pid))
  on('graph:changes', (pid: string, opts?: { refresh?: boolean }) => api().changes(pid, opts))
  onFrom('watch:start', async (owner, pid: string) => {
    const subs = watchSubscribers.get(pid) ?? new Map<number, WebContents>()
    const ownerKey = ownerIdOf(owner)
    subs.set(ownerKey, owner)
    watchSubscribers.set(pid, subs)
    // Nếu watcher của dự án đã chạy (do cửa sổ khác mở), chỉ đăng ký thêm cửa sổ này, không giết watcher cũ.
    if (watchers.has(pid)) return
    const generation = Symbol()
    watchStarts.set(pid, generation)
    try {
      const root = await rootOf(pid)
      if (watchStarts.get(pid) !== generation || !(watchSubscribers.get(pid)?.size)) return
      watchers.get(pid)?.stop()
      const w = new ProjectWatcher({
        root,
        onFlush: async () => {
          const result = await api().refresh(pid)
          // Refresh chạy được: gỡ cảnh báo cũ ở renderer và cho lần lỗi sau báo lại, không bị gộp với lỗi cũ.
          watchErrors.recover(pid)
          if (result.status === 'skipped' && (result.reason === 'index_running' || result.reason === 'refresh_running')) {
            return 'retry'
          }
        },
        onError: (e) => {
          console.warn(`[watch] ${pid}: ${e.message}`)
          watchErrors.report(pid, e)
        }
      })
      w.start()
      watchers.set(pid, w)
    } catch (error) {
      if (!watchers.has(pid)) {
        const current = watchSubscribers.get(pid)
        current?.delete(ownerKey)
        if (current && current.size === 0) watchSubscribers.delete(pid)
      }
      throw error
    } finally {
      if (watchStarts.get(pid) === generation) watchStarts.delete(pid)
    }
  })
  onFrom('watch:stop', async (owner, pid: string) => {
    const subs = watchSubscribers.get(pid)
    if (subs) {
      subs.delete(ownerIdOf(owner))
      if (subs.size === 0) stopWatcherForProject(pid)
    }
    await ctx.projectLeft(pid, owner)
  })
  // Nguồn bổ sung (W11): DSN chỉ đi một chiều renderer → main; renderer chỉ biết đã có DSN hay chưa.
  on('index-sources:has-dsn', async (pid: string) => indexSources.hasDsn(pid))
  on('index-sources:remembered', async (pid: string) => indexSources.remembered(pid))
  on('index-sources:save-dsn', async (pid: string, dsn: string | null) => indexSources.saveDsn(pid, dsn))
  onFrom('index-sources:pick-file', async (owner, kind: 'scip' | 'mcp') => {
    const win = BrowserWindow.fromWebContents(owner) ?? getWindow()
    const opts = { properties: ['openFile' as const], filters: [{ name: kind === 'scip' ? 'SCIP JSON' : 'MCP', extensions: ['json'] }] }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0]
  })
}
