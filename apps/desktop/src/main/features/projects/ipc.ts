import { app } from 'electron'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { IpcContext } from '../../platform/ipc-context'
import { isProtectedRel } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'

const sameDir = (a: string, b: string): boolean => {
  const norm = (p: string): string => {
    let resolved = p
    try { resolved = realpathSync.native(p) } catch { /* giữ nguyên */ }
    return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved
  }
  return norm(a) === norm(b)
}

/** H-07: kiểm chứng đường dẫn cho `project:open` — phải là thư mục thật, không nhạy cảm, và ở bản đóng gói phải đi qua đường dẫn đã duyệt / dự án đã đăng ký. */
export async function validateProjectOpenPath(
  rawPath: unknown,
  opts: {
    isPackaged: boolean
    isApproved: (dirPath: string) => boolean
    listProjects: () => Promise<{ project_id: string; path: string }[]>
  }
): Promise<string> {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0') || !isAbsolute(rawPath)) {
    throw new UserError('bad_param', 'Đường dẫn thư mục dự án không hợp lệ.')
  }
  let realPath: string
  try {
    realPath = realpathSync.native(rawPath)
    if (!statSync(realPath).isDirectory()) {
      throw new UserError('bad_param', 'Đường dẫn được chọn không phải là thư mục.')
    }
  } catch (error) {
    if (error instanceof UserError) throw error
    throw new UserError('bad_param', 'Không truy cập được thư mục dự án.')
  }
  // Chặn mở thẳng thư mục chứa bí mật nhạy cảm (.ssh, .aws, .kube, .git, .nexgraph).
  if (isProtectedRel(realPath)) {
    throw new UserError('protected_path', 'Không thể mở thư mục hệ thống hoặc thư mục chứa thông tin nhạy cảm.')
  }
  if (opts.isPackaged) {
    const approved = opts.isApproved(realPath) || opts.isApproved(rawPath)
    if (!approved) {
      const existing = await opts.listProjects()
      if (!existing.some((p) => sameDir(p.path, realPath))) {
        throw new UserError('forbidden_project_path', 'Thư mục dự án chưa được chọn qua hộp thoại hệ thống hoặc đăng ký trước đó.')
      }
    }
  }
  return realPath
}

/** Danh sách dự án của engine. Gỡ dự án chạy việc dọn mà các tính năng khác đăng ký qua `onProjectRemove`. */
export function registerProjectsIpc(ctx: IpcContext): void {
  const { on, api } = ctx
  on('project:open', async (path: string) => {
    const safePath = await validateProjectOpenPath(path, {
      isPackaged: app?.isPackaged === true,
      isApproved: ctx.isApprovedProjectPath,
      listProjects: ctx.listProjects
    })
    const opened = await api().openProject(safePath)
    ctx.invalidateProjectRoot()
    return opened
  })
  on('project:list', () => api().listProjects())
  on('project:remove', async (pid: string) => {
    await api().removeProject(pid)
    ctx.invalidateProjectRoot(pid)
    await ctx.projectRemoved(pid)
  })
}
