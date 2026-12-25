import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { DbAnnotationKind, DbCrudGroup, DbDfdLevel, DbExportFormat, DbExportOptions, DbExportTheme } from '@nexgraph/contracts/db-types'
import { app, dialog } from 'electron'
import type { IpcContext } from '../../platform/ipc-context'
import { prefsFile, readJson } from '../../platform/prefs'
import { isWithin } from '../../platform/project-fs'
import { writeJson } from '../../platform/settings'
import { UserError } from '../../platform/user-error'

const VALID_FORMATS = new Set<DbExportFormat>(['html', 'svg', 'mermaid', 'sql', 'markdown', 'csv', 'mermaid-seq', 'mermaid-dfd', 'docx'])
const VALID_ANNOTATION_KINDS = new Set<DbAnnotationKind>(['column_desc', 'table_desc', 'relation_label', 'dfd_label', 'dfd_actor'])
const VALID_GROUPS = new Set<DbCrudGroup>(['file', 'block', 'function'])
const VALID_THEMES = new Set<DbExportTheme>(['light', 'dark'])

function assertProjectId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 128 ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('..') ||
    value.includes('\0')
  ) {
    throw new UserError('bad_param', 'Mã dự án không hợp lệ.')
  }
  return value
}

function assertTableId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || value.includes('\0')) {
    throw new UserError('bad_param', 'Mã bảng cơ sở dữ liệu không hợp lệ.')
  }
  return value
}

/** Mã luồng đi vào URL của engine nên chỉ nhận số nguyên dương. */
function isFlowId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isDfdLevel(value: unknown): value is DbDfdLevel {
  return value === 0 || value === 1 || value === 2
}

/** Id tiến trình đi vào URL của engine: chuỗi ngắn, không rỗng (engine tự báo nếu không có tiến trình đó). */
function isProcessId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 400
}

/** `level` và `process` của DFD: mức 2 bắt buộc có tiến trình, các mức khác không được kèm tiến trình. */
function dfdQuery(level: unknown, processId: unknown): { level: DbDfdLevel; processId?: string } {
  const lv = level === undefined ? 1 : level
  if (!isDfdLevel(lv)) throw new UserError('bad_param', 'Mức DFD không hợp lệ.')
  if (lv === 2) {
    if (!isProcessId(processId)) throw new UserError('bad_param', 'Thiếu tiến trình để chia nhỏ DFD mức 2.')
    return { level: lv, processId }
  }
  if (processId !== undefined) throw new UserError('bad_param', 'Chỉ DFD mức 2 mới có tiến trình.')
  return { level: lv }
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

/**
 * Lần xuất đầu tiên của một dự án hỏi nơi lưu (mặc định Downloads) rồi nhớ lại; các lần sau không hỏi.
 * Trả `false` khi người dùng huỷ hộp thoại. Không có cửa sổ thì không hỏi, `resolveDbExportDir` tự chọn như cũ.
 */
async function ensureExportDirChosen(projectId: string, getWindow: IpcContext['getWindow']): Promise<boolean> {
  if (isRealDir(process.env.NEXGRAPH_EXPORT_ROOT)) return true
  const key = `exportDir:${projectId}`
  if (isRealDir(readJson(prefsFile())[key])) return true
  const win = getWindow()
  if (!win) return true
  const picked = await dialog.showOpenDialog(win, {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Chọn thư mục lưu kết quả xuất',
    defaultPath: app.getPath('downloads')
  })
  const dir = picked.filePaths[0]
  if (picked.canceled || !dir) return false
  const file = prefsFile()
  writeJson(file, { ...readJson(file), [key]: dir })
  return true
}

/** Kênh IPC cho phân tích Database Schema (ERD), DB↔Code lineage, chẩn đoán và xuất offline. */
export function registerDatabaseIpc(ctx: IpcContext): void {
  const { on, api, rootOf, dataDir, getWindow } = ctx
  on('db:schema', (pid: string) => api().dbSchema(assertProjectId(pid)))
  on('db:table-usage', (pid: string, tableId: string) => api().dbTableUsage(assertProjectId(pid), assertTableId(tableId)))
  on('db:diagnostics', (pid: string) => api().dbDiagnostics(assertProjectId(pid)))
  on('db:conceptual', (pid: string) => api().dbConceptual(assertProjectId(pid)))
  on('db:dictionary', (pid: string) => api().dbDictionary(assertProjectId(pid)))
  on('db:dependency-order', (pid: string) => api().dbDependencyOrder(assertProjectId(pid)))
  on('db:crud-matrix', (pid: string, group?: DbCrudGroup) =>
    api().dbCrudMatrix(assertProjectId(pid), group && VALID_GROUPS.has(group) ? group : 'file')
  )
  on('db:access-flows', (pid: string) => api().dbAccessFlows(assertProjectId(pid)))
  on('db:access-flow', (pid: string, flowId: number, full?: boolean) => {
    const projectId = assertProjectId(pid)
    if (!isFlowId(flowId)) throw new UserError('bad_param', 'Mã luồng không hợp lệ.')
    return api().dbAccessFlow(projectId, flowId, full === true)
  })
  on('db:dfd', (pid: string, level?: number, processId?: string) => {
    const projectId = assertProjectId(pid)
    const q = dfdQuery(level, processId)
    return api().dbDfd(projectId, q.level, q.processId)
  })
  on('db:annotations:get', (pid: string) => api().dbAnnotations(assertProjectId(pid)))
  on('db:annotations:set', (pid: string, kind: unknown, key: unknown, value: unknown) => {
    const projectId = assertProjectId(pid)
    if (!VALID_ANNOTATION_KINDS.has(kind as DbAnnotationKind) || typeof key !== 'string' || typeof value !== 'string') {
      throw new UserError('bad_param', 'Chú thích không hợp lệ.')
    }
    return api().dbSetAnnotation(projectId, kind as DbAnnotationKind, key, value)
  })
  on('db:export', async (pid: string, opts?: Omit<DbExportOptions, 'out_dir'>) => {
    const projectId = assertProjectId(pid)
    const format: DbExportFormat = opts?.format && VALID_FORMATS.has(opts.format) ? opts.format : 'html'
    // S5: mọi yêu cầu Mermaid DFD đều qua dfdQuery, kể cả khi chỉ có `process_id` mà thiếu mức —
    // trả `bad_param` trước khi tra dự án/gọi engine thay vì âm thầm xuất mức 1.
    const dfd = format === 'mermaid-dfd' ? dfdQuery(opts?.dfd_level, opts?.process_id) : null
    const root = await rootOf(projectId)
    const theme: DbExportTheme = opts?.theme && VALID_THEMES.has(opts.theme) ? opts.theme : 'light'
    const lang: 'vi' | 'en' = opts?.lang === 'en' ? 'en' : 'vi'
    if (!(await ensureExportDirChosen(projectId, getWindow))) return null
    const outDir = resolveDbExportDir(root, projectId, dataDir)
    // `group` chỉ đi kèm khi hợp lệ nên các lệnh xuất cũ giữ nguyên nội dung gửi tới engine.
    const group = opts?.group && VALID_GROUPS.has(opts.group) ? { group: opts.group } : {}
    // `flow_id`/`full` chỉ đi kèm `mermaid-seq` và chỉ khi hợp lệ (mã luồng là số nguyên dương).
    const flow = format === 'mermaid-seq' && isFlowId(opts?.flow_id) ? { flow_id: opts.flow_id, ...(opts.full === true ? { full: true } : {}) } : {}
    const dfdBody = dfd && dfd.level !== 1 ? { dfd_level: dfd.level, ...(dfd.processId ? { process_id: dfd.processId } : {}) } : {}
    return api().dbExport(projectId, { format, theme, out_dir: outDir, lang, ...group, ...flow, ...dfdBody })
  })
}
