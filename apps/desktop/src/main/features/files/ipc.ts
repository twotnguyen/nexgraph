import { shell } from 'electron'
import type { TextSearchQuery, WriteOpts } from '@nexgraph/contracts/api'
import type { TabularInspectInput, TabularInspectResult } from '@nexgraph/contracts/m5-extensions'
import { AgentFileScope } from '../agent/file-scope'
import { FsError, fsHandlers, isProtectedRel, readProjectFileBytes } from '../../platform/project-fs'
import { inspectArchiveMetadata } from './inspect-archive'
import { projectOperations } from './project-operations'
import { assertTabularRelPath, createTabularProxy } from './tabular-proxy'
import type { IpcContext } from '../../platform/ipc-context'
import { GENERATED_DIRS, replaceText, searchText } from './text-search'

/** Cây tệp, đọc/ghi, thao tác tệp, tìm tệp (⌘P), tìm/thay văn bản, đọc bảng/SQLite qua Engine và metadata gói phát hành. */
export function registerFilesIpc(ctx: IpcContext): void {
  const { on, listProjects, rootOf, api } = ctx
  const fsh = fsHandlers(listProjects, rootOf)
  const tabularProxy = createTabularProxy({
    rootOf,
    caller: {
      inspectTabular: (pid, input, signal) => api().inspectTabular(pid, input, signal)
    }
  })
  on('fs:list', fsh.list)
  on('fs:read', fsh.read)
  const fsOps = projectOperations(listProjects, shell, rootOf)
  on('fs:create-file', fsOps.createFile)
  on('fs:create-dir', fsOps.createDir)
  on('fs:rename', fsOps.rename)
  on('fs:copy', fsOps.copy)
  on('fs:trash', fsOps.trash)
  on('fs:reveal', fsOps.reveal)
  on('fs:read-binary', async (pid: string, relPath: string) => {
    const bytes = readProjectFileBytes(await rootOf(pid), relPath, 50 * 1024 * 1024)
    return { data: bytes.toString('base64'), size: bytes.length }
  })
  // Tìm tệp (⌘P): mọi tệp theo .gitignore, bỏ thư mục sinh ra và tệp được bảo vệ; tối đa 20.000 mục duyệt.
  on('fs:files', async (pid: string) => {
    const scope = new AgentFileScope(await rootOf(pid), GENERATED_DIRS)
    const state = { limited: false }
    const files: string[] = []
    for await (const entry of scope.entries(scope.entry('.'), true, state)) {
      if (!entry.directory && !isProtectedRel(entry.relative)) files.push(entry.relative)
    }
    return { files, truncated: state.limited }
  })
  on('fs:search-text', async (pid: string, query: TextSearchQuery) => searchText(await rootOf(pid), query))
  on('fs:replace-text', async (pid: string, query: TextSearchQuery, replacement: string, files: string[]) =>
    replaceText(await rootOf(pid), query, String(replacement ?? ''), Array.isArray(files) ? files.filter((f) => typeof f === 'string') : []))
  on('fs:write', async (pid: string, relPath: string, text: string, opts: WriteOpts) => {
    const version = opts?.expectedVersion
    if (version !== null && (typeof version !== 'string' || !version)) {
      throw new FsError('conflict', 'Cần đọc lại tệp trước khi lưu')
    }
    return fsh.write(pid, relPath, text, opts)
  })
  on('fs:list-tabular-tables', async (pid: string, relPath: unknown) => {
    const safeRel = assertTabularRelPath(relPath)
    const res = (await tabularProxy.inspectTabular(pid, { path: safeRel, format: 'sqlite', limit: 1 })) as TabularInspectResult & { tables?: string[] }
    return Array.isArray(res.tables) ? res.tables : []
  })
  on('fs:inspect-tabular', async (pid: string, input: TabularInspectInput | unknown) =>
    tabularProxy.inspectTabular(pid, input)
  )
  on('files:inspect-archive', async (pid: string, relPath: unknown) => {
    if (typeof pid !== 'string' || !pid.trim() || pid.length > 128 || pid.includes('/') || pid.includes('\\') || pid.includes('..') || pid.includes('\0')) {
      throw new FsError('bad_param', 'Mã dự án không hợp lệ.')
    }
    if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0') || relPath.length > 1024) {
      throw new FsError('bad_param', 'Đường dẫn gói phát hành không hợp lệ.')
    }
    const root = await rootOf(pid)
    const res = await inspectArchiveMetadata(root, relPath.trim())
    return res.manifest_entry
  })
}
