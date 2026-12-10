import { app } from 'electron'
import type { WebContents } from 'electron'
import { join } from 'node:path'
import type { DebugBreakpoints } from '@nexgraph/contracts/api'
import { adapterInstalled, installAdapter, type DebugKind } from './adapters'
import { attachSpec, ensureConfigFile, listConfigs, resolveConfig, type DebugSpec } from './launch-config'
import { DebugManager } from './manager'
import { FsError, resolveInside } from '../../platform/project-fs'
import { type IpcContext, ownerIdOf, sendOwned } from '../../platform/ipc-context'

/** Mỗi cửa sổ giữ một DebugManager độc lập theo `webContents.id`, không đè phiên gỡ lỗi của cửa sổ khác. */
const debugManagers = new Map<number, DebugManager>()
const stoppingDebuggers = new Set<Promise<void>>()
const DEBUG_STOP_TIMEOUT_MS = 3_500

const trackStop = (manager: DebugManager): Promise<void> => {
  const pending = manager.stop().catch(() => {}).finally(() => {
    stoppingDebuggers.delete(pending)
  })
  stoppingDebuggers.add(pending)
  return pending
}

/** Dừng phiên gỡ lỗi của MỘT cửa sổ khi reload/crash/đóng cửa sổ. */
export const stopDebuggerOwnedBy = (owner: WebContents): void => {
  const key = ownerIdOf(owner)
  const manager = debugManagers.get(key)
  debugManagers.delete(key)
  if (manager) void trackStop(manager)
}

/** Dừng mọi phiên gỡ lỗi khi thoát app (kể cả phiên đang dừng dở từ lúc đóng cửa sổ), giới hạn thời gian chờ. */
export const stopDebugger = async (timeoutMs = DEBUG_STOP_TIMEOUT_MS): Promise<void> => {
  const active = [...debugManagers.values()]
  debugManagers.clear()
  for (const manager of active) void trackStop(manager)
  if (stoppingDebuggers.size === 0) return
  let timer: NodeJS.Timeout | null = null
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
    timer.unref?.()
  })
  try {
    await Promise.race([
      Promise.allSettled([...stoppingDebuggers]),
      timedOut
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Gỡ lỗi: adapter cài vào thư mục dữ liệu app; mọi đường dẫn tệp là tương đối dự án và phải nằm trong dự án. */
export function registerDebugIpc(ctx: IpcContext): void {
  const { on, onFrom, rootOf } = ctx
  void stopDebugger()
  const adaptersBase = join(app.getPath('userData'), 'debug-adapters')
  const managerFor = (owner: WebContents): DebugManager => {
    const key = ownerIdOf(owner)
    const existing = debugManagers.get(key)
    if (existing) return existing
    const created = new DebugManager(adaptersBase, (event) => sendOwned(owner, 'debug:event', event))
    debugManagers.set(key, created)
    return created
  }
  const debugKind = (kind: unknown): DebugKind => {
    if (kind !== 'node' && kind !== 'python') throw new FsError('bad_param', 'Loại gỡ lỗi không hợp lệ')
    return kind
  }
  const breakpointList = (value: unknown): DebugBreakpoints[string] => {
    if (!Array.isArray(value) || value.length > 10_000) throw new FsError('bad_param', 'Danh sách điểm dừng không hợp lệ')
    return value.map((point: unknown) => {
      if (!point || typeof point !== 'object') throw new FsError('bad_param', 'Điểm dừng không hợp lệ')
      const p = point as Record<string, unknown>
      if (!Number.isInteger(p.line) || (p.line as number) < 1 || typeof p.enabled !== 'boolean' ||
        ['condition', 'hitCondition', 'logMessage'].some((key) => p[key] !== undefined && (typeof p[key] !== 'string' || (p[key] as string).length > 10_000))) {
        throw new FsError('bad_param', 'Điểm dừng không hợp lệ')
      }
      return { line: p.line as number, enabled: p.enabled, ...(p.condition ? { condition: p.condition as string } : {}),
        ...(p.hitCondition ? { hitCondition: p.hitCondition as string } : {}), ...(p.logMessage ? { logMessage: p.logMessage as string } : {}) }
    })
  }
  const cleanBreakpoints = (root: string, breakpoints: DebugBreakpoints | undefined): DebugBreakpoints => {
    const clean: DebugBreakpoints = {}
    for (const [path, points] of Object.entries(breakpoints ?? {})) { resolveInside(root, path); clean[path] = breakpointList(points) }
    return clean
  }
  const needAdapter = (kind: DebugKind): void => {
    if (!adapterInstalled(adaptersBase, kind)) throw new FsError('bad_param', 'Chưa cài debug adapter')
  }
  /** Python attach nối thẳng vào adapter do tiến trình đích tự chạy (`debugpy.listen`) nên không cần debugpy tải về. */
  const runSpec = (owner: WebContents, root: string, spec: DebugSpec, breakpoints: DebugBreakpoints): Promise<void> => {
    if (spec.kind === 'node' || spec.request === 'launch') needAdapter(spec.kind)
    return managerFor(owner).run(root, spec, breakpoints)
  }
  on('debug:adapter-status', async () => ({ node: adapterInstalled(adaptersBase, 'node'), python: adapterInstalled(adaptersBase, 'python') }))
  on('debug:install-adapter', async (kind: string) => installAdapter(adaptersBase, debugKind(kind)))
  onFrom('debug:start', async (owner, pid: string, kind: string, file: string, breakpoints: DebugBreakpoints) => {
    const root = await rootOf(pid)
    const clean = cleanBreakpoints(root, breakpoints)
    needAdapter(debugKind(kind))
    return managerFor(owner).start(debugKind(kind), root, file, clean)
  })
  on('debug:configs', async (pid: string) => listConfigs(await rootOf(pid)))
  on('debug:config-file', async (pid: string) => ensureConfigFile(await rootOf(pid)))
  onFrom('debug:start-config', async (owner, pid: string, config: { source?: unknown; name?: unknown } | null, file: string | null, breakpoints: DebugBreakpoints) => {
    if (!config || typeof config.source !== 'string' || typeof config.name !== 'string' || (file !== null && typeof file !== 'string')) throw new FsError('bad_param', 'Cấu hình gỡ lỗi không hợp lệ')
    const root = await rootOf(pid)
    const clean = cleanBreakpoints(root, breakpoints)
    return runSpec(owner, root, await resolveConfig(root, config.source, config.name, file ?? undefined), clean)
  })
  onFrom('debug:attach', async (owner, pid: string, kind: string, host: unknown, port: unknown, breakpoints: DebugBreakpoints) => {
    const root = await rootOf(pid)
    const clean = cleanBreakpoints(root, breakpoints)
    return runSpec(owner, root, attachSpec(debugKind(kind), host, port), clean)
  })
  onFrom('debug:set-breakpoints', async (owner, file: string, points: unknown) => managerFor(owner).setBreakpoints(file, breakpointList(points)))
  onFrom('debug:step', async (owner, action: string, threadId: number) => {
    if (action !== 'continue' && action !== 'next' && action !== 'stepIn' && action !== 'stepOut') throw new FsError('bad_param', 'Thao tác không hợp lệ')
    return managerFor(owner).step(action, Number(threadId))
  })
  onFrom('debug:pause', async (owner) => managerFor(owner).pause())
  onFrom('debug:restart', async (owner) => managerFor(owner).restart())
  onFrom('debug:evaluate', async (owner, expression: unknown, frameId: unknown, context: unknown) => {
    if (typeof expression !== 'string' || !expression.trim() || expression.length > 10_000 || !Number.isInteger(frameId) ||
      (context !== 'watch' && context !== 'repl')) throw new FsError('bad_param', 'Biểu thức gỡ lỗi không hợp lệ')
    return managerFor(owner).evaluate(expression, frameId as number, context)
  })
  onFrom('debug:stack-trace', async (owner, threadId: number) => managerFor(owner).stackTrace(Number(threadId)))
  onFrom('debug:scopes', async (owner, frameId: number) => managerFor(owner).scopes(Number(frameId)))
  onFrom('debug:variables', async (owner, ref: number) => managerFor(owner).variables(Number(ref)))
  onFrom('debug:modules', async (owner) => managerFor(owner).modules())
  onFrom('debug:loaded-sources', async (owner) => managerFor(owner).loadedSources())
  onFrom('debug:stop', async (owner) => { await debugManagers.get(ownerIdOf(owner))?.stop() })
}
