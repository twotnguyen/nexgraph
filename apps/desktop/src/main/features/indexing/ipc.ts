import { app, BrowserWindow, dialog } from 'electron'
import type { WebContents } from 'electron'
import { realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import type { GraphifyRcConfig, IndexOptions, ScanOptions, ScipFallbackInfo, WatcherStatus, WhisperModelName } from '@nexgraph/contracts/graph-types'
import { SecretStore } from '../../platform/settings'
import { EngineApiError } from '../../platform/engine/api'
import { FsError, resolveAbsoluteInside, resolveInside } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'
import { readProjectGraphifyRc, writeProjectGraphifyRc } from './graphifyrc'
import { IndexOptionsStore } from './index-options'
import { IndexSourceStore } from './index-sources'
import { type IpcContext, ownerIdOf, sendOwned } from '../../platform/ipc-context'
import { secretBox } from '../../platform/prefs'
import { WatchErrorNotifier } from './error-notice'
import { ProjectWatcher } from './project-watcher'
import { WhisperModelManager } from './whisper-models'
import { prepareScipIndex, ScipRunError } from '../tools/scip'

const watchers = new Map<string, ProjectWatcher>()
const watchStarts = new Map<string, symbol>()
/** Cửa sổ đang theo dõi từng dự án (`projectId -> Map<webContents.id, WebContents>`), giúp tách sạch đa cửa sổ. */
const watchSubscribers = new Map<string, Map<number, WebContents>>()
/** Dự án đang tạm dừng File Watcher theo yêu cầu người dùng (CH-19). */
const pausedWatchProjects = new Set<string>()
let activeWatchErrors: WatchErrorNotifier | null = null

const stopWatcherProcessOnly = (pid: string): void => {
  watchStarts.delete(pid)
  watchers.get(pid)?.stop()
  watchers.delete(pid)
  activeWatchErrors?.clear(pid)
}

const stopWatcherForProject = (pid: string): void => {
  stopWatcherProcessOnly(pid)
  watchSubscribers.delete(pid)
  pausedWatchProjects.delete(pid)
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
  pausedWatchProjects.clear()
}

function sanitizeStringList(val: unknown, maxItems = 200): string[] | undefined {
  if (!Array.isArray(val)) return undefined
  const out: string[] = []
  for (const item of val) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.includes('\0') || trimmed.length > 512) continue
    out.push(trimmed)
    if (out.length >= maxItems) break
  }
  return out
}

function sanitizeScanOpts(opts: unknown): ScanOptions | undefined {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) return undefined
  const raw = opts as Record<string, unknown>
  const out: ScanOptions = {}
  if (typeof raw.subdir === 'string' && raw.subdir.trim() && !raw.subdir.includes('\0')) {
    out.subdir = raw.subdir.trim()
  }
  const exclude = sanitizeStringList(raw.exclude)
  if (exclude?.length) out.exclude = exclude
  const policyExclude = sanitizeStringList(raw.policyExclude)
  if (policyExclude?.length) out.policyExclude = policyExclude
  const includeGlobs = sanitizeStringList(raw.includeGlobs)
  if (includeGlobs?.length) out.includeGlobs = includeGlobs
  if (typeof raw.includeDocs === 'boolean') out.includeDocs = raw.includeDocs
  if (typeof raw.includeMedia === 'boolean') out.includeMedia = raw.includeMedia
  if (typeof raw.includeConfig === 'boolean') out.includeConfig = raw.includeConfig
  if (typeof raw.includeImages === 'boolean') out.includeImages = raw.includeImages
  return Object.keys(out).length ? out : undefined
}

function resolveProjectScipPath(root: string, rawPath: unknown): string | undefined {
  if (typeof rawPath !== 'string') return undefined
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) return undefined
  try {
    return isAbsolute(trimmed) ? resolveAbsoluteInside(root, trimmed) : resolveInside(root, trimmed)
  } catch (err) {
    if (err instanceof FsError && err.code === 'protected_path') {
      throw err
    }
    throw new UserError('outside_project', `Đường dẫn tệp SCIP nằm ngoài dự án: ${trimmed}`)
  }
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
    // Chỉ fallback khi watcher dự án vẫn còn sống; tránh gửi lỗi trễ từ dự án đã đóng/xoá sang cửa sổ khác.
    if (watchers.has(pid) || watchStarts.has(pid)) {
      sendOwned(getWindow()?.webContents, channel, payload)
    }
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
  const devBundledWhisperDir =
    !app.isPackaged && typeof app.getAppPath === 'function'
      ? join(app.getAppPath(), 'build-resources', 'whisper')
      : undefined
  const whisperModels = new WhisperModelManager({
    userModelsDir: join(app.getPath('userData'), 'models', 'whisper'),
    bundledModelsDir: app.isPackaged
      ? (process.resourcesPath ? join(process.resourcesPath, 'models', 'whisper') : undefined)
      : (devBundledWhisperDir ?? (process.resourcesPath ? join(process.resourcesPath, 'models', 'whisper') : undefined))
  })
  const watchStatusOf = (pid: string): WatcherStatus => ({
    watching: watchers.has(pid) && !pausedWatchProjects.has(pid),
    paused: pausedWatchProjects.has(pid)
  })
  const startWatcherIfNeeded = async (pid: string, ownerKey: number): Promise<void> => {
    if (pausedWatchProjects.has(pid) || watchers.has(pid)) return
    const generation = Symbol()
    watchStarts.set(pid, generation)
    try {
      const root = await rootOf(pid)
      if (watchStarts.get(pid) !== generation || pausedWatchProjects.has(pid) || !(watchSubscribers.get(pid)?.size)) return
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
  }
  ctx.onProjectRemove((pid) => {
    indexSources.forget(pid)
    indexOptions.forget(pid)
    stopWatcherForProject(pid)
  })
  on('index:scan', (pid: string, opts?: ScanOptions) => {
    const safeOpts = sanitizeScanOpts(opts)
    return safeOpts ? api().scan(pid, safeOpts) : api().scan(pid)
  })
  on('index:options', async (pid: string) => indexOptions.remembered(pid))
  on('index:start', async (pid: string, opts?: IndexOptions) => {
    ctx.invalidateProjectRoot(pid)
    try {
      // Kiểm tra đường dẫn SCIP trước khi ghi vào kho lựa chọn dính để đường dẫn bất hợp lệ
      // không bao giờ đầu độc `index-options.json` / `index-sources.json` cho lần gọi sau.
      if (opts?.existingScipPath || opts?.sources?.scipFiles?.length) {
        const preRoot = await rootOf(pid)
        if (opts.existingScipPath) {
          resolveProjectScipPath(preRoot, opts.existingScipPath)
        }
        for (const p of opts.sources?.scipFiles ?? []) {
          if (typeof p === 'string' && p.trim() && !p.trim().toLowerCase().endsWith('.json')) {
            resolveProjectScipPath(preRoot, p)
          }
        }
      }
      // Lựa chọn dính của dự án (includeDocs…) áp trước, rồi nguồn bổ sung; renderer không phải gửi lại.
      const resolved = indexSources.resolve(pid, indexOptions.resolve(pid, opts))
      let effectiveOpts = resolved.opts
      if (effectiveOpts && (effectiveOpts.scopeSnapshot || effectiveOpts.includeGlobs?.length)) {
        const frozenSnapshot = Object.freeze({
          ...(effectiveOpts.scopeSnapshot ?? {}),
          ...(effectiveOpts.subdir ? { subdir: effectiveOpts.subdir } : {}),
          ...(effectiveOpts.exclude ? { exclude: Object.freeze([...effectiveOpts.exclude]) } : {}),
          ...(effectiveOpts.includeGlobs ? { includeGlobs: Object.freeze([...effectiveOpts.includeGlobs]) } : {}),
          precisionMode: effectiveOpts.precisionMode ?? 'standard'
        })
        effectiveOpts = { ...effectiveOpts, scopeSnapshot: frozenSnapshot }
      }
      let scipFallback: ScipFallbackInfo | undefined
      if (effectiveOpts?.precisionMode === 'scip') {
        const root = await rootOf(pid)
        const explicitScip = resolveProjectScipPath(root, effectiveOpts.existingScipPath)
        const protoScipFiles = (effectiveOpts.sources?.scipFiles ?? [])
          .filter((p) => typeof p === 'string' && p.trim() && !p.trim().toLowerCase().endsWith('.json'))
          .map((p) => resolveProjectScipPath(root, p))
          .filter((p): p is string => Boolean(p))
        try {
          await prepareScipIndex(root, {
            ...(explicitScip ? { existingScipPath: explicitScip } : {}),
            ...(protoScipFiles.length ? { existingScipPaths: protoScipFiles } : {})
          })
          if (explicitScip) {
            const relExplicit = relative(realpathSync.native(root), explicitScip).split('\\').join('/')
            const prevScipFiles = effectiveOpts.sources?.scipFiles ?? []
            const seen = new Set(prevScipFiles.map((p) => p.trim().replace(/\\/g, '/')))
            const mergedScipFiles = seen.has(relExplicit) || seen.has(explicitScip)
              ? prevScipFiles
              : [...prevScipFiles, relExplicit]
            effectiveOpts = {
              ...effectiveOpts,
              sources: {
                cargo: effectiveOpts.sources?.cargo ?? false,
                manifests: effectiveOpts.sources?.manifests ?? false,
                postgres: effectiveOpts.sources?.postgres ?? false,
                mcpFiles: effectiveOpts.sources?.mcpFiles ?? [],
                ...effectiveOpts.sources,
                scipFiles: mergedScipFiles
              }
            }
          }
        } catch (err) {
          if (err instanceof ScipRunError) {
            if (err.code !== 'scip_aborted' && err.fallback && effectiveOpts.scipFallbackToStandard) {
              scipFallback = {
                code: err.code,
                message: err.message,
                fallbackParser: err.fallbackParser,
                previousHash: err.previousHash
              }
              effectiveOpts = { ...effectiveOpts, precisionMode: 'standard' }
            } else {
              throw new UserError(err.code, err.message)
            }
          } else {
            throw err
          }
        }
      }
      const started = await api().startIndex(pid, effectiveOpts, resolved.postgresDsn)
      return scipFallback ? { jobId: started.job_id, scipFallback } : { jobId: started.job_id }
    } catch (error) {
      if (error instanceof EngineApiError && error.code === 'index_running' && error.jobId) return { jobId: error.jobId }
      throw error
    }
  })
  on('index:status', (jobId: string) => api().getJob(jobId))
  on('index:cancel', async (jobId: string) => void (await api().cancelJob(jobId)))
  on('index:refresh', (pid: string) => api().refresh(pid))
  on('index:read-rc', async (pid: string) => readProjectGraphifyRc(await rootOf(pid)))
  on('index:write-rc', async (pid: string, config: GraphifyRcConfig) => writeProjectGraphifyRc(await rootOf(pid), config))
  on('index:whisper-models', async () => whisperModels.listAsync())
  on('index:download-whisper-model', async (model: WhisperModelName) => whisperModels.download(model))
  on('graph:changes', (pid: string, opts?: { refresh?: boolean; includeHttp?: boolean; includeCochange?: boolean; scope?: string; window?: string }) => {
    const safeOpts = opts && typeof opts === 'object' && !Array.isArray(opts)
      ? {
          ...(typeof opts.refresh === 'boolean' ? { refresh: opts.refresh } : {}),
          ...(typeof opts.includeHttp === 'boolean' ? { includeHttp: opts.includeHttp } : {}),
          ...(typeof opts.includeCochange === 'boolean' ? { includeCochange: opts.includeCochange } : {}),
          ...(typeof opts.scope === 'string' && opts.scope.trim() && !opts.scope.includes('\0') && !opts.scope.includes('..')
            ? { scope: opts.scope.trim().slice(0, 512) }
            : {}),
          ...(typeof opts.window === 'string' && opts.window.trim() && !opts.window.includes('\0') && !opts.window.trim().startsWith('-')
            ? { window: opts.window.trim().slice(0, 64) }
            : {})
        }
      : undefined
    return api().changes(pid, safeOpts)
  })
  onFrom('watch:start', async (owner, pid: string) => {
    const subs = watchSubscribers.get(pid) ?? new Map<number, WebContents>()
    const ownerKey = ownerIdOf(owner)
    subs.set(ownerKey, owner)
    watchSubscribers.set(pid, subs)
    // Nếu watcher của dự án đã chạy (do cửa sổ khác mở) hoặc đang tạm dừng, chỉ đăng ký cửa sổ này.
    await startWatcherIfNeeded(pid, ownerKey)
  })
  onFrom('watch:stop', async (owner, pid: string) => {
    const subs = watchSubscribers.get(pid)
    if (subs) {
      subs.delete(ownerIdOf(owner))
      if (subs.size === 0) stopWatcherForProject(pid)
    }
    await ctx.projectLeft(pid, owner)
  })
  on('watch:status', async (pid: string) => {
    await rootOf(pid)
    return watchStatusOf(pid)
  })
  onFrom('watch:set-paused', async (owner, pid: string, paused: boolean) => {
    await rootOf(pid)
    if (paused === true) {
      pausedWatchProjects.add(pid)
      stopWatcherProcessOnly(pid)
      return watchStatusOf(pid)
    }
    pausedWatchProjects.delete(pid)
    const ownerKey = ownerIdOf(owner)
    const subs = watchSubscribers.get(pid) ?? new Map<number, WebContents>()
    subs.set(ownerKey, owner)
    watchSubscribers.set(pid, subs)
    await startWatcherIfNeeded(pid, ownerKey)
    return watchStatusOf(pid)
  })
  // Nguồn bổ sung (W11): DSN chỉ đi một chiều renderer → main; renderer chỉ biết đã có DSN hay chưa.
  on('index-sources:has-dsn', async (pid: string) => indexSources.hasDsn(pid))
  on('index-sources:remembered', async (pid: string) => indexSources.remembered(pid))
  on('index-sources:save-dsn', async (pid: string, dsn: string | null) => indexSources.saveDsn(pid, dsn))
  onFrom('index-sources:pick-file', async (owner, kind: 'scip' | 'mcp') => {
    const win = BrowserWindow.fromWebContents(owner) ?? getWindow()
    const opts = {
      properties: ['openFile' as const],
      filters: [{ name: kind === 'scip' ? 'SCIP (.scip, .json)' : 'MCP', extensions: kind === 'scip' ? ['scip', 'json'] : ['json'] }]
    }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0]
  })
}
