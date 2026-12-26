import { realpathSync } from 'node:fs'
import { relative, sep } from 'node:path'
import type { AgentMode } from '@nexgraph/contracts/agent-types'
import { readJson } from '../../platform/prefs'
import { FsError, readProjectFile, resolveInside } from '../../platform/project-fs'
import { writeJson } from '../../platform/settings'
import { UserError } from '../../platform/user-error'
import { toProjectRelative, type WritePreview } from './approval'
import { TOOL_DEFS } from './tools'

const GRAPH_TOOLS = TOOL_DEFS.map((t) => t.function.name)
export const ASK_TOOLS = ['read', 'grep', 'find', 'ls']
export const EDIT_TOOLS = [...ASK_TOOLS, 'edit', 'write', 'run_process']
const ALL_TOOLS = [...EDIT_TOOLS, ...GRAPH_TOOLS]
const ALLOWED = new Set(ALL_TOOLS)
const DISABLED_TOOLS_PREFIX = 'agentDisabledTools:'

// Hồ sơ trợ lý kiểu Wu: mỗi dự án có thể tắt bớt tool (ví dụ không cho chạy lệnh), đồng bộ bền vững qua prefs.json khi gắn store.
const disabledTools = new Map<string, ReadonlySet<string>>()
let prefsPathProvider: (() => string) | null = null
const hydratedProjects = new Set<string>()

export function bindDisabledToolsPrefs(getPrefsPath: (() => string) | null): void {
  prefsPathProvider = getPrefsPath
  hydratedProjects.clear()
}

function hydrateDisabledTools(projectId: string): void {
  if (!prefsPathProvider || hydratedProjects.has(projectId)) return
  hydratedProjects.add(projectId)
  if (disabledTools.has(projectId)) return
  try {
    const raw = readJson(prefsPathProvider())[`${DISABLED_TOOLS_PREFIX}${projectId}`]
    if (!raw) return
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return
    const valid = parsed.filter((t): t is string => typeof t === 'string' && ALLOWED.has(t))
    if (valid.length) disabledTools.set(projectId, new Set(valid))
  } catch { /* prefs chưa sẵn sàng hoặc hỏng: giữ mặc định */ }
}

function persistDisabledTools(projectId: string, tools: readonly string[]): void {
  if (!prefsPathProvider) return
  try {
    const file = prefsPathProvider()
    const prefs = readJson(file)
    const key = `${DISABLED_TOOLS_PREFIX}${projectId}`
    if (tools.length) prefs[key] = JSON.stringify(tools)
    else delete prefs[key]
    writeJson(file, prefs)
  } catch { /* không làm lỗi luồng thiết lập khi ổ đĩa chỉ đọc */ }
}

/** P0-16 (G050): đã đóng bằng hàng rào cô lập 3 tầng (`nexgraph_reader` chỉ đọc, `subagent_depth=1`, plugin guard + Main) và kiểm chéo 2 HĐH. */
export const SUBAGENT_DEFERRED_STATUS = {
  subagentEnabled: true as const,
  status: 'Đã xác minh cô lập 3 tầng' as const,
  reason: 'Đã đóng P0-16: gỡ built-in general/explore, chỉ bật nexgraph_reader chỉ đọc với 3 tầng cô lập kiểm chứng trên Windows x64 và macOS arm64.'
} as const

/** Tên mọi tool NexGraph cho trợ lý (để màn Hồ sơ liệt kê; luôn loại trừ subagent). */
export const allToolNames = (): string[] => [...ALL_TOOLS]

export function setDisabledTools(projectId: string, tools: unknown): void {
  if (!Array.isArray(tools) || tools.some((t) => typeof t !== 'string' || !ALLOWED.has(t))) {
    throw new UserError('bad_param', 'Danh sách tool không hợp lệ')
  }
  const unique = [...new Set(tools as string[])]
  hydratedProjects.add(projectId)
  if (unique.length) disabledTools.set(projectId, new Set(unique))
  else disabledTools.delete(projectId)
  persistDisabledTools(projectId, unique)
}

export const getDisabledTools = (projectId: string): string[] => {
  hydrateDisabledTools(projectId)
  return [...(disabledTools.get(projectId) ?? [])]
}

/** Tool được bật theo chế độ và hồ sơ của dự án. */
export const toolsFor = (mode: AgentMode, projectId?: string): string[] => {
  if (projectId) hydrateDisabledTools(projectId)
  const off = projectId ? disabledTools.get(projectId) : undefined
  return [...(mode === 'edit' ? EDIT_TOOLS : ASK_TOOLS), ...GRAPH_TOOLS].filter((name) => !off?.has(name))
}

const toLF = (t: string): string => t.replace(/\r\n?/g, '\n')

type Edit = { oldText: string; newText: string }

function applyEdits(before: string, edits: Edit[]): string {
  const found = edits.map((e, i) => {
    if (typeof e?.oldText !== 'string' || typeof e.newText !== 'string' || e.oldText === '') {
      throw new Error(`edits[${i}] không hợp lệ`)
    }
    const oldText = toLF(e.oldText)
    const at = before.indexOf(oldText)
    if (at === -1) throw new Error(`Không tìm thấy edits[${i}]`)
    if (before.indexOf(oldText, at + 1) !== -1) throw new Error(`edits[${i}] xuất hiện nhiều lần`)
    return { at, end: at + oldText.length, newText: toLF(e.newText) }
  }).sort((a, b) => a.at - b.at)
  let out = ''
  let pos = 0
  for (const f of found) {
    if (f.at < pos) throw new Error('Các edit chồng nhau')
    out += before.slice(pos, f.at) + f.newText
    pos = f.end
  }
  out += before.slice(pos)
  if (out === before) throw new Error('Edit không thay đổi nội dung')
  return out
}

/** Dựng bản xem trước diff an toàn qua `resolveInside` + `readProjectFile` cho `ApprovalGate`. */
export async function previewWrite(
  root: string,
  tool: 'edit' | 'write',
  input: unknown,
  assertEditable?: (path: string) => void
): Promise<WritePreview> {
  const i = (input ?? {}) as { path?: unknown; content?: unknown; edits?: unknown }
  if (typeof i.path !== 'string') throw new Error('Thiếu đường dẫn tệp')
  const abs = resolveInside(root, toProjectRelative(root, i.path))
  const path = relative(realpathSync.native(root), abs).split(sep).join('/')
  assertEditable?.(path)
  let before = ''
  let file: WritePreview['file']
  try {
    const f = await readProjectFile(root, path)
    if (f.readOnly) throw new Error(`Không xem trước được tệp (${f.reason ?? 'chỉ đọc'})`)
    before = toLF(f.text)
    file = { eol: f.eol, bom: f.bom, version: f.version }
  } catch (e) {
    if (!(tool === 'write' && e instanceof FsError && e.code === 'file_not_found')) throw e
  }
  if (tool === 'write') {
    if (typeof i.content !== 'string') throw new Error('Thiếu nội dung')
    return { path, before, after: toLF(i.content), file }
  }
  if (!Array.isArray(i.edits)) throw new Error('Thiếu edits')
  return { path, before, after: applyEdits(before, i.edits as Edit[]), file }
}
