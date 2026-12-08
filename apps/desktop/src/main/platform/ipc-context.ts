import { BrowserWindow, ipcMain } from 'electron'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { EngineApi, EngineApiError } from './engine/api'
import type { EngineCommand, EngineHandle } from './engine/launcher'
import { projectRoot } from './project-fs'
import { toIpcResult } from './ipc-result'
import { UserError } from './user-error'

/** Hook kiểm thử tài khoản dành cho môi trường chưa đóng gói (đặt ở tầng platform để tránh đảo tầng sang features). */
export type AccountDevHooks = {
  failRestoreKey?: boolean
}

type Handler<A extends unknown[], R> = (...args: A) => Promise<R>
type ProjectRemoveHook = (projectId: string) => void | Promise<void>
type ProjectLeaveHook = (projectId: string, owner?: WebContents) => void | Promise<void>

const fallbackOwnerIds = new WeakMap<object, number>()
let nextFallbackOwnerId = -1

/** Khoá số duy nhất theo `webContents.id` để cô lập trạng thái đa cửa sổ (dự phòng WeakMap cho mock không có `.id`). */
export function ownerIdOf(owner: WebContents): number {
  const raw = (owner as { id?: unknown }).id
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  const existing = fallbackOwnerIds.get(owner)
  if (existing !== undefined) return existing
  const assigned = nextFallbackOwnerId--
  fallbackOwnerIds.set(owner, assigned)
  return assigned
}

/** Tham số `registerIpc` nhận từ `index.ts` (và extension Code-OSS ở labs/). */
export interface IpcHost {
  getHandle: () => EngineHandle | null
  getWindow: () => BrowserWindow | null
  getCommand: () => EngineCommand
  dataDir: string
  devHooks?: AccountDevHooks
  openWindow?: () => void
  /** Dựng lại menu hệ thống sau khi đổi ngôn ngữ (index.ts nối vào appMenu). */
  rebuildMenu?: (locale: 'vi' | 'en') => void
}

/**
 * Những gì mỗi tính năng cần để đăng ký kênh IPC của nó (`register<Tính năng>Ipc(ctx)`).
 * Mọi path đi vào engine/git/MCP suy từ projectId đã đăng ký qua `rootOf`, không tin path renderer gửi.
 */
export interface IpcContext extends IpcHost {
  /** Engine hiện tại; chưa sẵn sàng thì ném lỗi 503 `engine_unavailable`. */
  handle: () => EngineHandle
  api: () => EngineApi
  listProjects: () => Promise<{ project_id: string; path: string }[]>
  /** Gốc của dự án đã đăng ký (có bộ đệm TTL ngắn); id lạ → FsError('unknown_project'). */
  rootOf: (projectId: string) => Promise<string>
  /** Huỷ bộ đệm `projectRoot()` khi mở, gỡ hoặc lập chỉ mục lại dự án. */
  invalidateProjectRoot: (projectId?: string) => void
  /**
   * H-07 / SEC-10: mặc định MỌI kênh `on()`, `onFrom()`, `onTrusted()` đều xác thực yêu cầu đến từ
   * `mainFrame` của một `BrowserWindow` thuộc NexGraph (chặn `<webview>` / iframe lạ gọi kênh đặc quyền).
   */
  on: <A extends unknown[], R>(channel: string, fn: Handler<A, R>) => void
  /** Như on() nhưng truyền webContents đã gọi vào handler (tài nguyên gắn cửa sổ đã mở nó). */
  onFrom: <A extends unknown[], R>(channel: string, fn: (owner: WebContents, ...args: A) => Promise<R>) => void
  /** Bí danh tường minh của `on()` (cùng kiểm tra `senderFrame === sender.mainFrame && BrowserWindow.fromWebContents(sender)`). */
  onTrusted: <A extends unknown[], R>(channel: string, fn: Handler<A, R>) => void
  /** Ghi nhận thư mục do người dùng chọn qua hộp thoại OS hoặc worktree hợp lệ để `project:open` chấp nhận (H-07). */
  approveProjectPath: (dirPath: string) => void
  isApprovedProjectPath: (dirPath: string) => boolean
  /** Tính năng giữ trạng thái theo dự án đăng ký việc dọn khi `project:remove`, chạy theo thứ tự đăng ký. */
  onProjectRemove: (hook: ProjectRemoveHook) => void
  /** Chạy các việc dọn đã đăng ký. Phần đồng bộ chạy lần lượt ngay, phần async được chờ cùng lúc. */
  projectRemoved: (projectId: string) => Promise<void>
  /** Dọn tài nguyên nền gắn với Workspace (ví dụ language server) khi một cửa sổ rời dự án (`watch:stop`). */
  onProjectLeave: (hook: ProjectLeaveHook) => void
  projectLeft: (projectId: string, owner?: WebContents) => Promise<void>
}

/** H-07 / SEC-10: xác thực IPC invoke đến từ `mainFrame` của một `BrowserWindow` thuộc NexGraph. */
export function assertTrustedSender(event: Partial<IpcMainInvokeEvent> | null | undefined): WebContents {
  const sender = event?.sender
  const frame = event?.senderFrame
  if (!sender || !frame || frame !== sender.mainFrame || !BrowserWindow.fromWebContents(sender)) {
    throw new UserError('forbidden_sender', 'Yêu cầu không đến từ cửa sổ NexGraph.')
  }
  return sender
}

function canonicalProjectKey(dirPath: string): string {
  let abs: string
  try {
    abs = realpathSync.native(dirPath)
  } catch {
    abs = resolve(dirPath)
  }
  return process.platform === 'win32' || process.platform === 'darwin' ? abs.toLowerCase() : abs
}

export function createIpcContext(host: IpcHost): IpcContext {
  const handle = (): EngineHandle => {
    const h = host.getHandle()
    if (!h) throw new EngineApiError(503, 'engine_unavailable', 'Engine chưa sẵn sàng.')
    return h
  }
  const api = (): EngineApi => new EngineApi(handle())
  const listProjects = (): Promise<{ project_id: string; path: string }[]> => api().listProjects()
  const rootLookup = projectRoot(listProjects)
  const removeHooks: ProjectRemoveHook[] = []
  const leaveHooks: ProjectLeaveHook[] = []
  const approvedPaths = new Set<string>()
  const runRemoveHooks = async (projectId: string): Promise<void> => {
    const pending: Promise<void>[] = []
    for (const hook of removeHooks) {
      const result = hook(projectId)
      if (result) pending.push(result)
    }
    await Promise.all(pending)
  }
  const runLeaveHooks = async (projectId: string, owner?: WebContents): Promise<void> => {
    const pending: Promise<void>[] = []
    for (const hook of leaveHooks) {
      const result = hook(projectId, owner)
      if (result) pending.push(result)
    }
    await Promise.all(pending)
  }
  const registerTrusted = <A extends unknown[], R>(channel: string, fn: Handler<A, R>): void => {
    ipcMain.handle(channel, (event, ...args) => toIpcResult(async () => {
      assertTrustedSender(event)
      return fn(...(args as A))
    }))
  }
  return {
    ...host,
    handle,
    api,
    listProjects,
    rootOf: rootLookup,
    invalidateProjectRoot: (projectId?: string) => rootLookup.invalidate(projectId),
    on: registerTrusted,
    onFrom: (channel, fn) => {
      ipcMain.handle(channel, (event, ...args) => toIpcResult(async () => {
        const sender = assertTrustedSender(event)
        return fn(sender, ...(args as never))
      }))
    },
    onTrusted: registerTrusted,
    approveProjectPath: (dirPath) => {
      if (typeof dirPath === 'string' && dirPath.trim()) approvedPaths.add(canonicalProjectKey(dirPath))
    },
    isApprovedProjectPath: (dirPath) => typeof dirPath === 'string' && !!dirPath.trim() && approvedPaths.has(canonicalProjectKey(dirPath)),
    onProjectRemove: (hook) => { removeHooks.push(hook) },
    projectRemoved: async (projectId) => {
      rootLookup.invalidate(projectId)
      await runRemoveHooks(projectId)
    },
    onProjectLeave: (hook) => { leaveHooks.push(hook) },
    projectLeft: (projectId, owner) => runLeaveHooks(projectId, owner)
  }
}

/** Gửi sự kiện của tài nguyên về đúng cửa sổ sở hữu; cửa sổ đã đóng thì bỏ, không gửi sang cửa sổ khác. */
export const sendOwned = (owner: unknown, channel: string, payload: unknown): void => {
  const contents = owner as WebContents | undefined
  if (!contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed())) return
  contents.send(channel, payload)
}
