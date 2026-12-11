import { app } from 'electron'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DbExportFormat, DbExportOptions, DbExportTheme } from '@nexgraph/contracts/db-types'
import type { IpcContext } from '../../platform/ipc-context'
import { prefsFile, readJson } from '../../platform/prefs'

const VALID_FORMATS = new Set<DbExportFormat>(['html', 'svg', 'mermaid', 'sql'])
const VALID_THEMES = new Set<DbExportTheme>(['light', 'dark'])

function isExistingDir(path: string | undefined): path is string {
  if (!path) return false
  try {
    return existsSync(path) && statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Chọn thư mục lưu tệp xuất lược đồ DB ở tiến trình main (renderer không gửi đường dẫn tuỳ ý):
 * ưu tiên thư mục xuất đã lưu của dự án, sau đó `<project>/.nexgraph`, rồi thư mục con trong `dataDir`.
 */
function resolveDbExportDir(projectRoot: string, projectId: string, dataDir: string): string {
  const exportRoot = process.env.NEXGRAPH_EXPORT_ROOT
  if (isExistingDir(exportRoot)) return exportRoot

  const saved = readJson(prefsFile())[`exportDir:${projectId}`]
  if (isExistingDir(saved)) return saved

  const projectExportDir = join(projectRoot, '.nexgraph')
  try {
    mkdirSync(projectExportDir, { recursive: true })
    if (isExistingDir(projectExportDir)) return projectExportDir
  } catch {
    /* Thư mục dự án chỉ đọc: rơi về thư mục dữ liệu ứng dụng */
  }

  const fallbackDir = join(dataDir, 'exports', projectId)
  try {
    mkdirSync(fallbackDir, { recursive: true })
    if (isExistingDir(fallbackDir)) return fallbackDir
  } catch {
    /* Thử Downloads làm dự phòng cuối */
  }
  return app.getPath('downloads')
}

/** Kênh IPC cho phân tích Database Schema (ERD), DB↔Code lineage, chẩn đoán và xuất offline. */
export function registerDatabaseIpc(ctx: IpcContext): void {
  const { on, api, rootOf, dataDir } = ctx
  on('db:schema', (pid: string) => api().dbSchema(pid))
  on('db:table-usage', (pid: string, tableId: string) => api().dbTableUsage(pid, tableId))
  on('db:diagnostics', (pid: string) => api().dbDiagnostics(pid))
  on('db:export', async (pid: string, opts?: Omit<DbExportOptions, 'out_dir'>) => {
    const root = await rootOf(pid)
    const format: DbExportFormat = opts?.format && VALID_FORMATS.has(opts.format) ? opts.format : 'html'
    const theme: DbExportTheme = opts?.theme && VALID_THEMES.has(opts.theme) ? opts.theme : 'light'
    const lang: 'vi' | 'en' = opts?.lang === 'en' ? 'en' : 'vi'
    const outDir = resolveDbExportDir(root, pid, dataDir)
    return api().dbExport(pid, { format, theme, out_dir: outDir, lang })
  })
}
