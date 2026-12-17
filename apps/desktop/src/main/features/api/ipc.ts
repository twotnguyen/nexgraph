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

function cleanFilter(value: unknown, maxLen = 200): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxLen) : undefined
}

/** Kênh IPC cho danh mục HTTP API routes, sơ đồ tuần tự và xuất OpenAPI/Markdown (M1). */
export function registerApiRoutesIpc(ctx: IpcContext): void {
  const { onTrusted, api } = ctx

  onTrusted(
    'api-routes:list',
    (pid: string, opts?: { method?: string; module?: string; q?: string; limit?: number }) => {
      const safeLimit =
        typeof opts?.limit === 'number' && Number.isSafeInteger(opts.limit)
          ? Math.max(1, Math.min(opts.limit, 2000))
          : undefined
      return api().getApiRoutes(assertProjectId(pid), {
        method: cleanFilter(opts?.method, 32),
        module: cleanFilter(opts?.module, 200),
        q: cleanFilter(opts?.q, 200),
        limit: safeLimit
      })
    }
  )

  onTrusted('api-routes:sequence', (pid: string, routeId: unknown, full?: unknown) => {
    if (typeof routeId !== 'string' || !routeId.trim() || routeId.length > 1024) {
      throw new UserError('bad_param', 'Mã route không hợp lệ.')
    }
    return api().getRouteSequence(assertProjectId(pid), routeId, full === true)
  })

  onTrusted(
    'api-routes:export',
    (pid: string, opts?: { format?: 'openapi' | 'markdown'; method?: string; module?: string; q?: string }) => {
      const format: 'openapi' | 'markdown' = opts?.format === 'markdown' ? 'markdown' : 'openapi'
      return api().exportApiRoutes(assertProjectId(pid), {
        format,
        method: cleanFilter(opts?.method, 32),
        module: cleanFilter(opts?.module, 200),
        q: cleanFilter(opts?.q, 200)
      })
    }
  )
}
