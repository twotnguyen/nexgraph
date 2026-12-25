import type { C4Level } from '@nexgraph/contracts/m2-views'
import type { C4ProjectionMode } from '@nexgraph/contracts/m3-analysis'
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
  if (level === undefined || level === null) return undefined
  if (level === 'context' || level === 'container' || level === 'component') return level
  throw new UserError('bad_param', 'Cấp độ C4 không hợp lệ.')
}

function parseProjection(projection: unknown): C4ProjectionMode | undefined {
  if (projection === undefined || projection === null) return undefined
  if (projection === 'structure' || projection === 'sequence' || projection === 'deployment') return projection
  throw new UserError('bad_param', 'Chế độ chiếu C4 không hợp lệ.')
}

function parseLang(lang: unknown): 'vi' | 'en' {
  if (lang === undefined || lang === null || lang === 'vi') return 'vi'
  if (lang === 'en') return 'en'
  throw new UserError('bad_param', 'Ngôn ngữ không hợp lệ.')
}

/** Kênh IPC cho sơ đồ kiến trúc C4 3 mức (M2 & M3 B13). */
export function registerC4Ipc(ctx: IpcContext): void {
  const { onTrusted, api } = ctx
  onTrusted('c4:get', (pid: string, levelOrOpts?: unknown, lang?: unknown) => {
    const safePid = assertProjectId(pid)
    if (levelOrOpts !== undefined && levelOrOpts !== null && typeof levelOrOpts === 'object') {
      if (Array.isArray(levelOrOpts)) throw new UserError('bad_param', 'Tuỳ chọn C4 không hợp lệ.')
      const rec = levelOrOpts as Record<string, unknown>
      const safeLevel = parseC4Level(rec.level)
      const safeLang = parseLang(rec.lang ?? lang)
      const projection = parseProjection(rec.projection)
      return api().getC4(safePid, {
        ...(safeLevel ? { level: safeLevel } : {}),
        lang: safeLang,
        ...(projection ? { projection } : {})
      })
    }
    const safeLang = parseLang(lang)
    return api().getC4(safePid, parseC4Level(levelOrOpts), safeLang)
  })
}
