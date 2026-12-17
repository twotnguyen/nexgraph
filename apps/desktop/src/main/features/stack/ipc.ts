import type { IpcContext } from '../../platform/ipc-context'
import { UserError } from '../../platform/user-error'

function assertProjectId(pid: unknown): string {
  if (
    typeof pid !== 'string' ||
    !pid.trim() ||
    pid.length > 128 ||
    pid.includes('/') ||
    pid.includes('\\') ||
    pid.includes('..') ||
    pid.includes('\0')
  ) {
    throw new UserError('bad_param', 'Mã dự án không hợp lệ.')
  }
  return pid
}

/** Kênh IPC cho danh mục Tech Stack & Phụ thuộc (M2). */
export function registerStackIpc(ctx: IpcContext): void {
  const { onTrusted, api } = ctx
  onTrusted('stack:get', (pid: string, lang?: unknown) => {
    const safeLang: 'vi' | 'en' = lang === 'en' ? 'en' : 'vi'
    return api().getTechStack(assertProjectId(pid), safeLang)
  })
}
