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

function parseLang(lang: unknown): 'vi' | 'en' {
  if (lang === undefined || lang === null || lang === 'vi') return 'vi'
  if (lang === 'en') return 'en'
  throw new UserError('bad_param', 'Ngôn ngữ không hợp lệ.')
}

function parseSections(raw: unknown): string[] | string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed || undefined
  }
  if (Array.isArray(raw)) {
    const items = raw.filter((s): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= 64).map((s) => s.trim())
    return items.length > 0 ? items : undefined
  }
  throw new UserError('bad_param', 'Tham số sections Tech Stack không hợp lệ.')
}

/** Kênh IPC cho danh mục Tech Stack & Phụ thuộc (M2 & M3 E06). */
export function registerStackIpc(ctx: IpcContext): void {
  const { onTrusted, api } = ctx
  onTrusted('stack:get', (pid: string, langOrOpts?: unknown) => {
    const safePid = assertProjectId(pid)
    if (langOrOpts !== undefined && langOrOpts !== null && typeof langOrOpts === 'object') {
      if (Array.isArray(langOrOpts)) throw new UserError('bad_param', 'Tuỳ chọn Tech Stack không hợp lệ.')
      const rec = langOrOpts as Record<string, unknown>
      const safeLang = parseLang(rec.lang)
      const sections = parseSections(rec.sections)
      return api().getTechStack(safePid, { lang: safeLang, ...(sections !== undefined ? { sections } : {}) })
    }
    const safeLang = parseLang(langOrOpts)
    return api().getTechStack(safePid, safeLang)
  })
}
