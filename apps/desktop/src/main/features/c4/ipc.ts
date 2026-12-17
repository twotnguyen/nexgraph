import type { C4Level } from '@nexgraph/contracts/m2-views'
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

function parseC4Level(level: unknown): C4Level | undefined {
  if (level === 'context' || level === 'container' || level === 'component') return level
  return undefined
}

/** Kênh IPC cho sơ đồ kiến trúc C4 3 mức (M2). */
export function registerC4Ipc(ctx: IpcContext): void {
  const { onTrusted, api } = ctx
  onTrusted('c4:get', (pid: string, level?: unknown, lang?: unknown) => {
    const safeLang: 'vi' | 'en' = lang === 'en' ? 'en' : 'vi'
    return api().getC4(assertProjectId(pid), parseC4Level(level), safeLang)
  })
}
