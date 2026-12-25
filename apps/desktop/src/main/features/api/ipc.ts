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

function asOptionsObject(opts: unknown): Record<string, unknown> | undefined {
  if (opts === undefined || opts === null) return undefined
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new UserError('bad_param', 'Tuỳ chọn bộ lọc API không hợp lệ.')
  }
  return opts as Record<string, unknown>
}

/** Kênh IPC cho danh mục HTTP API routes, sơ đồ tuần tự và xuất OpenAPI/Markdown (M1 & M3 G025). */
export function registerApiRoutesIpc(ctx: IpcContext): void {
  const { onTrusted, api } = ctx

  onTrusted(
    'api-routes:list',
    (pid: string, opts?: { method?: string; module?: string; q?: string; limit?: number; drift?: boolean }) => {
      const safeOpts = asOptionsObject(opts)
      const rawLimit = safeOpts?.limit
      const safeLimit =
        typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit)
          ? Math.max(1, Math.min(rawLimit, 2000))
          : undefined
      if (safeOpts?.drift !== undefined && typeof safeOpts.drift !== 'boolean') {
        throw new UserError('bad_param', 'Tuỳ chọn drift không hợp lệ.')
      }
      return api().getApiRoutes(assertProjectId(pid), {
        method: cleanFilter(safeOpts?.method, 32),
        module: cleanFilter(safeOpts?.module, 200),
        q: cleanFilter(safeOpts?.q, 200),
        limit: safeLimit,
        ...(safeOpts?.drift === true ? { drift: true } : {})
      })
    }
  )

  onTrusted('api-routes:sequence', (pid: string, routeId: unknown, opts?: unknown) => {
    if (typeof routeId !== 'string' || !routeId.trim() || routeId.length > 1024 || routeId.includes('\0')) {
      throw new UserError('bad_param', 'Mã route không hợp lệ.')
    }
    if (opts !== undefined && opts !== null && typeof opts !== 'boolean') {
      const safeOpts = asOptionsObject(opts)
      if (safeOpts?.full !== undefined && typeof safeOpts.full !== 'boolean') {
        throw new UserError('bad_param', 'Tuỳ chọn full không hợp lệ.')
      }
      if (safeOpts?.includeContract !== undefined && typeof safeOpts.includeContract !== 'boolean') {
        throw new UserError('bad_param', 'Tuỳ chọn includeContract không hợp lệ.')
      }
      return api().getRouteSequence(assertProjectId(pid), routeId, {
        full: safeOpts?.full === true,
        includeContract: safeOpts?.includeContract === true
      })
    }
    return api().getRouteSequence(assertProjectId(pid), routeId, opts === true)
  })

  onTrusted('api-routes:cross-service', (pid: string) =>
    api().getFlowsCrossService(assertProjectId(pid))
  )

  onTrusted(
    'api-routes:export',
    (pid: string, opts?: { format?: 'openapi' | 'markdown'; method?: string; module?: string; q?: string }) => {
      const safeOpts = asOptionsObject(opts)
      const format: 'openapi' | 'markdown' = safeOpts?.format === 'markdown' ? 'markdown' : 'openapi'
      return api().exportApiRoutes(assertProjectId(pid), {
        format,
        method: cleanFilter(safeOpts?.method, 32),
        module: cleanFilter(safeOpts?.module, 200),
        q: cleanFilter(safeOpts?.q, 200)
      })
    }
  )
}
