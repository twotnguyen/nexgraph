import { lstatSync } from 'node:fs'
import { relative, sep } from 'node:path'
import { dialog } from 'electron'
import type { ObservedHttpStatus } from '@nexgraph/contracts/m5-extensions'
import type { IpcContext } from '../../platform/ipc-context'
import { isProtectedRel, resolveAbsoluteInside, resolveInside } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'
import {
  ALLOWED_OBSERVED_TRACE_EXTENSIONS,
  MAX_OBSERVED_TRACE_BYTES,
  normalizeObservedDiffReport,
  normalizeObservedRunsList,
  sanitizeObservedDiffQuery,
  sanitizeObservedImportInput,
  sanitizeObservedRunId
} from './observed-diff'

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
  const { onTrusted, api, getWindow, rootOf } = ctx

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

  onTrusted('api-routes:observed-diff', async (pid: string, opts?: unknown) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    const safeQuery = sanitizeObservedDiffQuery(opts)
    const raw = await api().getObservedRoutesDiff(safePid, safeQuery)
    if (!raw) return null
    const report = normalizeObservedDiffReport(raw, safeQuery.runId ?? 'default')
    if (!safeQuery.status && !safeQuery.method && !safeQuery.q) return report
    const needle = safeQuery.q?.toLowerCase() ?? ''
    const items = report.items.filter((item) => {
      if (safeQuery.status && item.status !== safeQuery.status) return false
      if (safeQuery.method && safeQuery.method !== 'ALL' && item.method.toUpperCase() !== safeQuery.method) return false
      if (needle && !item.path_pattern.toLowerCase().includes(needle) && !item.method.toLowerCase().includes(needle)) return false
      return true
    })
    const countOf = (st: ObservedHttpStatus) => items.filter((item) => item.status === st).length
    return {
      ...report,
      items,
      counts: {
        matched: countOf('matched'),
        static_unobserved: countOf('static_unobserved'),
        observed_only: countOf('observed_only')
      }
    }
  })

  onTrusted('api-routes:pick-observed-trace', async (pid: string) => {
    const safePid = assertProjectId(pid)
    const root = await rootOf(safePid)
    const win = getWindow()
    const pickerOpts = {
      title: 'Chọn tệp HTTP trace (HAR 1.2 / Playwright trace ZIP)',
      defaultPath: root,
      properties: ['openFile' as const],
      filters: [{ name: 'HTTP Trace', extensions: ['har', 'zip'] }]
    }
    const picked = win ? await dialog.showOpenDialog(win, pickerOpts) : await dialog.showOpenDialog(pickerOpts)
    if (picked.canceled || !picked.filePaths[0]) return null
    const abs = resolveAbsoluteInside(root, picked.filePaths[0])
    const st = lstatSync(abs)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new UserError('outside_project', 'Từ chối tệp trace không phải tệp thường hoặc là symlink.')
    }
    if (st.size > MAX_OBSERVED_TRACE_BYTES) {
      throw new UserError('too_large', 'Tệp HTTP trace vượt quá giới hạn 32 MiB.')
    }
    const rel = relative(root, abs).split(sep).join('/')
    if (!rel || isProtectedRel(rel)) {
      throw new UserError('protected_path', 'Tệp trace thuộc đường dẫn được bảo vệ.')
    }
    const lower = rel.toLowerCase()
    if (!ALLOWED_OBSERVED_TRACE_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
      throw new UserError('bad_param', 'Chỉ hỗ trợ tệp .har hoặc .zip.')
    }
    return { path: rel, sizeBytes: st.size }
  })

  onTrusted('api-routes:import-observed-trace', async (pid: string, req: unknown) => {
    const safePid = assertProjectId(pid)
    const root = await rootOf(safePid)
    const sanitized = sanitizeObservedImportInput(req)
    const abs = resolveInside(root, sanitized.file_path)
    const st = lstatSync(abs)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new UserError('outside_project', 'Từ chối tệp trace là symlink hoặc không phải tệp thường.')
    }
    if (st.size > MAX_OBSERVED_TRACE_BYTES) {
      throw new UserError('too_large', 'Tệp HTTP trace vượt quá giới hạn 32 MiB.')
    }
    const imported = await api().importObservedTrace(safePid, {
      run_id: sanitized.run_id,
      file_path: sanitized.file_path,
      format: sanitized.format,
      opt_in: sanitized.opt_in,
      replace_run: sanitized.replace_run
    })
    const effectiveRunId = typeof imported?.run_id === 'string' && imported.run_id ? imported.run_id : sanitized.run_id
    const diff = await api().getObservedRoutesDiff(safePid, { runId: effectiveRunId })
    if (!diff) {
      throw new UserError('not_found', 'Không đọc được kết quả đối chiếu HTTP trace sau khi nạp.')
    }
    return normalizeObservedDiffReport(diff, effectiveRunId)
  })

  onTrusted('api-routes:list-observed-runs', async (pid: string) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    const raw = await api().listObservedTraceRuns(safePid)
    return normalizeObservedRunsList(raw)
  })

  onTrusted('api-routes:delete-observed-run', async (pid: string, runId: unknown) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    const safeRunId = sanitizeObservedRunId(runId)
    return api().deleteObservedTraceRun(safePid, safeRunId)
  })
}
