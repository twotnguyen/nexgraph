import { app, dialog } from 'electron'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { IpcContext } from '../../platform/ipc-context'
import { UserError } from '../../platform/user-error'

const PROTECTED_PROJECT_DIR_NAMES = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.git',
  '.nexgraph',
  '.opencode',
  '.env',
  '.npmrc',
  '.netrc'
])

/** Chặn mở thẳng thư mục bí mật/hệ thống (.ssh, .aws, .kube, .git, .nexgraph…) mà không chặn nhầm dự án tên như `credentials-service`. */
function isProtectedProjectDirPath(dirPath: string): boolean {
  const parts = dirPath.split(/[\\/]+/).filter(Boolean)
  return parts.some((seg) => PROTECTED_PROJECT_DIR_NAMES.has(seg.toLowerCase()))
}

const sameDir = (a: string, b: string): boolean => {
  const norm = (p: string): string => {
    let resolved = p
    try { resolved = realpathSync.native(p) } catch { /* giữ nguyên */ }
    return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved
  }
  return norm(a) === norm(b)
}

/** Kiểm chứng cơ sở đường dẫn thư mục dự án: tuyệt đối, tồn tại, là thư mục và không nhạy cảm. */
function validateProjectDirectoryPath(rawPath: unknown): string {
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
  // Chặn mở thẳng thư mục chứa bí mật nhạy cảm (.ssh, .aws, .kube, .git, .nexgraph, .opencode).
  if (isProtectedProjectDirPath(rawPath) || isProtectedProjectDirPath(realPath)) {
    throw new UserError('protected_path', 'Không thể mở thư mục hệ thống hoặc thư mục chứa thông tin nhạy cảm.')
  }
  return realPath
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
  const realPath = validateProjectDirectoryPath(rawPath)
  if (opts.isPackaged) {
    const approved = opts.isApproved(realPath) || (typeof rawPath === 'string' && opts.isApproved(rawPath))
    if (!approved) {
      const existing = await opts.listProjects()
      if (!existing.some((p) => sameDir(p.path, realPath))) {
        throw new UserError('forbidden_project_path', 'Thư mục dự án chưa được chọn qua hộp thoại hệ thống hoặc đăng ký trước đó.')
      }
    }
  }
  return realPath
}

/** H-07: kiểm chứng đường dẫn cho `project:open-dropped` — chỉ nhận thư mục thật không nhạy cảm;
 *  ở bản đóng gói, thư mục chưa duyệt/chưa đăng ký phải qua hộp thoại xác nhận async trước khi phê duyệt. */
export async function resolveDroppedProjectPath(
  rawPath: unknown,
  opts: {
    isPackaged: boolean
    isApproved: (dirPath: string) => boolean
    approve: (dirPath: string) => void
    listProjects: () => Promise<{ project_id: string; path: string }[]>
    confirm: (realPath: string) => Promise<boolean>
  }
): Promise<string | null> {
  const realPath = validateProjectDirectoryPath(rawPath)
  if (opts.isPackaged) {
    const approved = opts.isApproved(realPath) || (typeof rawPath === 'string' && opts.isApproved(rawPath))
    if (!approved) {
      const existing = await opts.listProjects()
      if (!existing.some((p) => sameDir(p.path, realPath))) {
        const confirmed = await opts.confirm(realPath)
        if (!confirmed) return null
        opts.approve(realPath)
      }
    }
  }
  return realPath
}

/** Danh sách dự án của engine. Gỡ dự án chạy việc dọn mà các tính năng khác đăng ký qua `onProjectRemove`. */
export function registerProjectsIpc(ctx: IpcContext): void {
  const { on, api, getWindow } = ctx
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
  on('project:open-dropped', async (path: string) => {
    const safePath = await resolveDroppedProjectPath(path, {
      isPackaged: app?.isPackaged === true,
      isApproved: ctx.isApprovedProjectPath,
      approve: ctx.approveProjectPath,
      listProjects: ctx.listProjects,
      confirm: async (realPath) => {
        const win = getWindow()
        const activeWin = win && !win.isDestroyed() ? win : null
        const opts = {
          type: 'question' as const,
          buttons: ['Mở thư mục', 'Hủy'],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
          title: 'Mở thư mục trong NexGraph',
          message: 'Mở thư mục này trong NexGraph?',
          detail: realPath
        }
        const res = activeWin ? await dialog.showMessageBox(activeWin, opts) : await dialog.showMessageBox(opts)
        return res.response === 0
      }
    })
    if (!safePath) return null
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
