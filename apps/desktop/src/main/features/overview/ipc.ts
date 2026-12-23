import type { ReadingOrderGoal } from '@nexgraph/contracts/overview-api'
import type { IpcContext } from '../../platform/ipc-context'
import { UserError } from '../../platform/user-error'

const OVERVIEW_GOALS = new Set<ReadingOrderGoal>(['learn', 'debug', 'modify'])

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

/** Kênh IPC cho hồ sơ tổng quan dự án (M1). */
export function registerOverviewIpc(ctx: IpcContext): void {
  const { onTrusted, api } = ctx
  onTrusted('overview:get', (pid: string, opts?: unknown) => {
    const safePid = assertProjectId(pid)
    if (opts === undefined || opts === null) {
      return api().getOverview(safePid, 'vi')
    }
    if (typeof opts === 'string') {
      const safeLang: 'vi' | 'en' = opts === 'en' ? 'en' : 'vi'
      return api().getOverview(safePid, safeLang)
    }
    if (typeof opts === 'object' && !Array.isArray(opts)) {
      const raw = opts as Record<string, unknown>
      const safeLang: 'vi' | 'en' = raw.lang === 'en' ? 'en' : 'vi'
      let goal: ReadingOrderGoal | undefined
      if (raw.goal !== undefined && raw.goal !== null) {
        if (typeof raw.goal !== 'string' || !OVERVIEW_GOALS.has(raw.goal as ReadingOrderGoal)) {
          throw new UserError('bad_param', 'Mục tiêu đọc phải là learn, debug hoặc modify.')
        }
        goal = raw.goal as ReadingOrderGoal
      }
      return api().getOverview(safePid, goal ? { lang: safeLang, goal } : safeLang)
    }
    throw new UserError('bad_param', 'Tuỳ chọn tổng quan không hợp lệ.')
  })
}
