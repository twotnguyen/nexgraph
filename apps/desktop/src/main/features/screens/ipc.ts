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
  if (lang === 'en') return 'en'
  if (typeof lang === 'object' && lang !== null && (lang as { lang?: unknown }).lang === 'en') {
    return 'en'
  }
  return 'vi'
}

function sanitizeScreensOpts(
  raw: unknown
): 'vi' | 'en' | { lang: 'vi' | 'en'; sections?: string[] | string; includeEvents?: boolean } {
  if (raw === undefined || raw === null || typeof raw === 'string') {
    return safeLang(raw)
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('bad_param', 'Tuỳ chọn màn hình không hợp lệ.')
  }
  const rec = raw as Record<string, unknown>
  const lang = safeLang(rec.lang)
  let sections: string[] | string | undefined
  if (rec.sections !== undefined && rec.sections !== null) {
    if (typeof rec.sections === 'string') {
      const trimmed = rec.sections.trim()
      if (trimmed.includes('\0') || trimmed.length > 256) {
        throw new UserError('bad_param', 'sections màn hình không hợp lệ.')
      }
      if (trimmed) sections = trimmed
    } else if (Array.isArray(rec.sections) && rec.sections.length <= 16) {
      const items = rec.sections.map((s) => {
        if (typeof s !== 'string' || !s.trim() || s.includes('\0') || s.length > 64) {
          throw new UserError('bad_param', 'section màn hình không hợp lệ.')
        }
        return s.trim()
      })
      if (items.length) sections = items
    } else {
      throw new UserError('bad_param', 'sections màn hình không hợp lệ.')
    }
  }
  if (rec.includeEvents !== undefined && typeof rec.includeEvents !== 'boolean') {
    throw new UserError('bad_param', 'includeEvents không hợp lệ.')
  }
  const includeEvents = rec.includeEvents === true ? true : undefined
  if (sections === undefined && includeEvents === undefined) {
    return lang
  }
  return {
    lang,
    ...(sections !== undefined ? { sections } : {}),
    ...(includeEvents !== undefined ? { includeEvents } : {})
  }
}

/** Kênh IPC cho góc nhìn Màn hình & Giao diện (M3). */
export function registerScreensIpc(ctx: IpcContext): void {
  const { onTrusted, api } = ctx
  onTrusted('screens:bundle', (pid: string, opts?: unknown) =>
    api().getScreensBundle(assertProjectId(pid), sanitizeScreensOpts(opts))
  )
  onTrusted('screens:storyboard', (pid: string, opts?: unknown) =>
    api().getScreensStoryboard(assertProjectId(pid), sanitizeScreensOpts(opts))
  )
  onTrusted('screens:components', (pid: string, opts?: unknown) =>
    api().getScreensComponents(assertProjectId(pid), sanitizeScreensOpts(opts))
  )
  onTrusted('screens:state', (pid: string, lang?: unknown) =>
    api().getScreensState(assertProjectId(pid), safeLang(lang))
  )
  onTrusted('screens:journeys', (pid: string, lang?: unknown) =>
    api().getScreensJourneys(assertProjectId(pid), safeLang(lang))
  )
}
