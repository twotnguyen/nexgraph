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

function safeLang(lang: unknown): 'vi' | 'en' {
  return lang === 'en' ? 'en' : 'vi'
}

/** Kênh IPC cho góc nhìn Màn hình & Giao diện (M3). */
export function registerScreensIpc(ctx: IpcContext): void {
  const { onTrusted, api } = ctx
  onTrusted('screens:bundle', (pid: string, lang?: unknown) =>
    api().getScreensBundle(assertProjectId(pid), safeLang(lang))
  )
  onTrusted('screens:storyboard', (pid: string, lang?: unknown) =>
    api().getScreensStoryboard(assertProjectId(pid), safeLang(lang))
  )
  onTrusted('screens:components', (pid: string, lang?: unknown) =>
    api().getScreensComponents(assertProjectId(pid), safeLang(lang))
  )
  onTrusted('screens:state', (pid: string, lang?: unknown) =>
    api().getScreensState(assertProjectId(pid), safeLang(lang))
  )
  onTrusted('screens:journeys', (pid: string, lang?: unknown) =>
    api().getScreensJourneys(assertProjectId(pid), safeLang(lang))
  )
}
