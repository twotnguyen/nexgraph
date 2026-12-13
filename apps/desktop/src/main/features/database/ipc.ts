import { app } from 'electron'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { DbCrudGroup, DbExportFormat, DbExportOptions, DbExportTheme } from '@nexgraph/contracts/db-types'
import type { IpcContext } from '../../platform/ipc-context'
import { prefsFile, readJson } from '../../platform/prefs'
import { UserError } from '../../platform/user-error'
import { isWithin } from '../../platform/project-fs'

const VALID_FORMATS = new Set<DbExportFormat>(['html', 'svg', 'mermaid', 'sql', 'markdown', 'csv', 'mermaid-seq', 'mermaid-dfd'])
const VALID_GROUPS = new Set<DbCrudGroup>(['file', 'block', 'function'])
const VALID_THEMES = new Set<DbExportTheme>(['light', 'dark'])

/** Mã luồng đi vào URL của engine nên chỉ nhận số nguyên dương. */
function isFlowId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

function isRealDir(path: string | undefined): path is string {
  if (!path) return false
  const st = lstatOrNull(path)
  return Boolean(st && !st.isSymbolicLink() && st.isDirectory())
}

/**
 * Xác minh (và tạo nếu chưa có) thư mục con nằm gọn trong `container`, tuyệt đối không đi qua symlink (H-04).
 */
function ensureContainedNonSymlinkDir(container: string, candidate: string): boolean {
  try {
    const existing = lstatOrNull(candidate)
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) return false
    } else {
      if (!isWithin(container, candidate)) return false
      mkdirSync(candidate, { recursive: true })
    }
    const after = lstatOrNull(candidate)
    if (!after || after.isSymbolicLink() || !after.isDirectory()) return false
    return isWithin(realpathSync.native(container), realpathSync.native(candidate))
  } catch {
    return false
  }
}

/**
 * Chọn thư mục lưu tệp xuất lược đồ DB ở tiến trình main (renderer không gửi đường dẫn tuỳ ý):
 * ưu tiên `NEXGRAPH_EXPORT_ROOT`, thư mục xuất đã lưu của dự án, `<project>/.nexgraph` (chặn symlink),
 * rồi `<dataDir>/exports/<projectId>` (chặn symlink).
 */
export function resolveDbExportDir(projectRoot: string, projectId: string, dataDir: string): string {
  const exportRoot = process.env.NEXGRAPH_EXPORT_ROOT
  if (isRealDir(exportRoot)) return exportRoot

  const saved = readJson(prefsFile())[`exportDir:${projectId}`]
  if (isRealDir(saved)) return saved

  const projectExportDir = join(projectRoot, '.nexgraph')
  if (ensureContainedNonSymlinkDir(projectRoot, projectExportDir)) {
    return projectExportDir
  }

  const exportsBase = join(dataDir, 'exports')
  const fallbackDir = join(exportsBase, projectId)
  if (ensureContainedNonSymlinkDir(dataDir, exportsBase) && ensureContainedNonSymlinkDir(exportsBase, fallbackDir)) {
    return fallbackDir
  }

  return app.getPath('downloads')
}

/** Kênh IPC cho phân tích Database Schema (ERD), DB↔Code lineage, chẩn đoán và xuất offline. */
export function registerDatabaseIpc(ctx: IpcContext): void {
  const { on, api, rootOf, dataDir } = ctx
  on('db:schema', (pid: string) => api().dbSchema(pid))
  on('db:table-usage', (pid: string, tableId: string) => api().dbTableUsage(pid, tableId))
  on('db:diagnostics', (pid: string) => api().dbDiagnostics(pid))
  on('db:conceptual', (pid: string) => api().dbConceptual(pid))
  on('db:dictionary', (pid: string) => api().dbDictionary(pid))
  on('db:dependency-order', (pid: string) => api().dbDependencyOrder(pid))
  on('db:crud-matrix', (pid: string, group?: DbCrudGroup) =>
    api().dbCrudMatrix(pid, group && VALID_GROUPS.has(group) ? group : 'file')
  )
  on('db:access-flows', (pid: string) => api().dbAccessFlows(pid))
  on('db:access-flow', (pid: string, flowId: number, full?: boolean) => {
    if (!isFlowId(flowId)) throw new UserError('bad_param', 'Mã luồng không hợp lệ.')
    return api().dbAccessFlow(pid, flowId, full === true)
  })
  on('db:dfd', (pid: string) => api().dbDfd(pid))
  on('db:export', async (pid: string, opts?: Omit<DbExportOptions, 'out_dir'>) => {
    const root = await rootOf(pid)
    const format: DbExportFormat = opts?.format && VALID_FORMATS.has(opts.format) ? opts.format : 'html'
    const theme: DbExportTheme = opts?.theme && VALID_THEMES.has(opts.theme) ? opts.theme : 'light'
    const lang: 'vi' | 'en' = opts?.lang === 'en' ? 'en' : 'vi'
    const outDir = resolveDbExportDir(root, pid, dataDir)
    // `group` chỉ đi kèm khi hợp lệ nên các lệnh xuất cũ giữ nguyên nội dung gửi tới engine.
    const group = opts?.group && VALID_GROUPS.has(opts.group) ? { group: opts.group } : {}
    // `flow_id`/`full` chỉ đi kèm `mermaid-seq` và chỉ khi hợp lệ (mã luồng là số nguyên dương).
    const flow = format === 'mermaid-seq' && isFlowId(opts?.flow_id) ? { flow_id: opts.flow_id, ...(opts.full === true ? { full: true } : {}) } : {}
    return api().dbExport(pid, { format, theme, out_dir: outDir, lang, ...group, ...flow })
  })
}
