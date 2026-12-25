import { lstatSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type {
  TabularColumnSchema,
  TabularFileFormat,
  TabularInspectInput,
  TabularInspectResult
} from '@nexgraph/contracts/m5-extensions'
import { EngineApiError } from '../../platform/engine/api'
import type { EngineHandle } from '../../platform/engine/launcher'
import { FsError, isProtectedRel, resolveInside } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'

export const ALLOWED_TABULAR_EXTENSIONS = ['.csv', '.tsv', '.sqlite', '.db', '.sqlite3'] as const
export const DEFAULT_TABULAR_LIMIT = 100
export const MAX_TABULAR_LIMIT = 500
export const MAX_TABULAR_OFFSET = 10_000_000
export const MAX_TABULAR_COLUMNS = 200
export const TABULAR_TIMEOUT_MS = 20_000

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const SAFE_PROJECT_ID_RE = /^[A-Za-z0-9._:@+-]{1,128}$/
const SQL_COMMENT_OR_SEMI_RE = /;|--|\/\*|\*\//
const VALID_FORMATS = new Set<TabularFileFormat>(['csv', 'tsv', 'sqlite'])
const VALID_SORT_DIRS = new Set<'asc' | 'desc'>(['asc', 'desc'])

export interface TabularSchemaHints {
  readableColumns?: Iterable<string>
  blockedColumns?: Iterable<string>
}

export interface SanitizedTabularInspectInput {
  path: string
  format: TabularFileFormat
  table?: string
  columns?: string[]
  offset: number
  cursor?: string | null
  limit: number
  sort_by?: string
  sort_dir?: 'asc' | 'desc'
  filter_column?: string
  filter_value?: string
}

export interface TabularEngineCaller {
  inspectTabular: (
    projectId: string,
    input: SanitizedTabularInspectInput,
    signal?: AbortSignal
  ) => Promise<unknown>
}

export interface TabularProxyDeps {
  rootOf: (projectId: string) => Promise<string>
  handle?: () => Pick<EngineHandle, 'baseUrl' | 'token'>
  caller?: TabularEngineCaller
  fetchImpl?: typeof fetch
}

/** Xác thực `projectId` tại ranh giới IPC trước khi tra gốc dự án hoặc gọi Engine. */
export function assertTabularProjectId(projectId: unknown): string {
  if (typeof projectId !== 'string') {
    throw new UserError('bad_param', 'Mã dự án không hợp lệ.')
  }
  const trimmed = projectId.trim()
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    CONTROL_CHAR_RE.test(trimmed) ||
    !SAFE_PROJECT_ID_RE.test(trimmed)
  ) {
    throw new UserError('bad_param', 'Mã dự án không hợp lệ.')
  }
  return trimmed
}

/**
 * Kiểm tra đường dẫn tương đối tới tệp bảng:
 * - Chặn tuyệt đối URI scheme, đường dẫn tuyệt đối, `..`, ký tự điều khiển, `?`, `#`, `:`
 * - Chặn mọi đường dẫn nhạy cảm qua `isProtectedRel`
 * - Chỉ nhận `.csv`, `.tsv`, `.sqlite`, `.db`, `.sqlite3`.
 */
export function assertTabularRelPath(rawPath: unknown): string {
  if (typeof rawPath !== 'string') {
    throw new UserError('bad_param', 'Đường dẫn tệp bảng không hợp lệ.')
  }
  const raw = rawPath.trim()
  if (!raw || raw.length > 2048 || CONTROL_CHAR_RE.test(raw)) {
    throw new UserError('bad_param', 'Đường dẫn tệp bảng không hợp lệ.')
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    throw new FsError('outside_project', 'Đường dẫn tệp bảng phải là đường dẫn tương đối trong dự án.')
  }
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\/+/, '')
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.includes(':') ||
    normalized.includes('?') ||
    normalized.includes('#')
  ) {
    throw new FsError('outside_project', 'Đường dẫn tệp bảng nằm ngoài dự án.')
  }
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some((seg) => seg === '..' || seg === '.')) {
    throw new FsError('outside_project', 'Đường dẫn tệp bảng không được chứa .. hoặc đoạn không hợp lệ.')
  }
  const cleanRel = segments.join('/')
  if (isProtectedRel(cleanRel)) {
    throw new FsError('protected_path', `Tệp hoặc thư mục được bảo vệ: ${cleanRel}`)
  }
  const lower = cleanRel.toLowerCase()
  if (!ALLOWED_TABULAR_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
    throw new UserError(
      'bad_param',
      'Chỉ hỗ trợ tệp bảng định dạng .csv, .tsv, .sqlite, .db hoặc .sqlite3.'
    )
  }
  return cleanRel
}

/** Suy ra và kiểm tra chéo định dạng tệp bảng từ phần mở rộng. */
export function inferTabularFormat(
  relPath: string,
  explicitFormat?: unknown
): TabularFileFormat {
  const lower = relPath.toLowerCase()
  const inferred: TabularFileFormat = lower.endsWith('.csv')
    ? 'csv'
    : lower.endsWith('.tsv')
      ? 'tsv'
      : 'sqlite'

  if (explicitFormat !== undefined && explicitFormat !== null && explicitFormat !== '') {
    if (typeof explicitFormat !== 'string' || !VALID_FORMATS.has(explicitFormat as TabularFileFormat)) {
      throw new UserError('bad_param', 'Định dạng bảng phải là csv, tsv hoặc sqlite.')
    }
    if (explicitFormat !== inferred) {
      throw new UserError('bad_param', `Định dạng ${explicitFormat} không khớp phần mở rộng của tệp ${relPath}.`)
    }
  }
  return inferred
}

/**
 * Xác thực đường dẫn tệp bảng trên đĩa trong `projectRootPath`:
 * - Áp dụng `resolveInside` (chặn traversal, symlink treo, đường dẫn bảo vệ)
 * - Kiểm tra từng đoạn thư mục & tệp bằng `lstatSync` để từ chối symlink kể cả khi trỏ vào trong dự án
 * - Bảo đảm đích là tệp thường nếu đã tồn tại.
 */
export function resolveTabularProjectFile(
  projectRootPath: string,
  rawRelPath: unknown
): { relPath: string; absPath: string } {
  const relPath = assertTabularRelPath(rawRelPath)
  const absPath = resolveInside(projectRootPath, relPath)
  const realRoot = resolve(projectRootPath)

  let current = realRoot
  for (const part of relPath.split('/')) {
    current = resolve(current, part)
    const rel = relative(realRoot, current)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new FsError('outside_project', `Đường dẫn nằm ngoài dự án: ${relPath}`)
    }
    let st: ReturnType<typeof lstatSync> | undefined
    try {
      st = lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new FsError('file_not_found', `Không tìm thấy tệp bảng: ${relPath}`)
      }
      throw error
    }
    if (st.isSymbolicLink()) {
      throw new FsError('outside_project', `Không hỗ trợ đọc tệp bảng qua symlink: ${relPath}`)
    }
  }

  const targetStat = lstatSync(absPath)
  if (targetStat.isSymbolicLink()) {
    throw new FsError('outside_project', `Không hỗ trợ đọc tệp bảng qua symlink: ${relPath}`)
  }
  if (!targetStat.isFile()) {
    throw new UserError('bad_param', `Đường dẫn không phải tệp thường: ${relPath}`)
  }

  return { relPath, absPath }
}

function sanitizeColumnIdentifier(raw: unknown, label: string): string {
  if (typeof raw !== 'string') {
    throw new UserError('bad_param', `${label} không hợp lệ.`)
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 128 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new UserError('bad_param', `${label} không hợp lệ.`)
  }
  return trimmed
}

function sanitizeTableName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new UserError('bad_param', 'Tên bảng SQLite không hợp lệ.')
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 128 || CONTROL_CHAR_RE.test(trimmed) || SQL_COMMENT_OR_SEMI_RE.test(trimmed)) {
    throw new UserError('bad_param', 'Tên bảng SQLite không hợp lệ.')
  }
  return trimmed
}

function assertColumnAllowed(column: string, hints: TabularSchemaHints | undefined, actionLabel: string): void {
  if (!hints) return
  if (hints.blockedColumns) {
    for (const blocked of hints.blockedColumns) {
      if (blocked === column) {
        throw new UserError('bad_param', `Không được phép ${actionLabel} trên cột bị hạn chế: ${column}`)
      }
    }
  }
  if (hints.readableColumns) {
    let found = false
    for (const readable of hints.readableColumns) {
      if (readable === column) {
        found = true
        break
      }
    }
    if (!found) {
      throw new UserError('bad_param', `Cột không tồn tại hoặc không đủ quyền ${actionLabel}: ${column}`)
    }
  }
}

/**
 * Chuẩn hoá và kiểm tra whitelist cho đầu vào truy vấn bảng gửi xuống Engine `/files/tabular`.
 * Hỗ trợ kiểm tra trước cột được phép đọc (`readableColumns`) để từ chối sort/filter trên cột bị loại.
 */
export function sanitizeTabularInspectInput(
  rawInput: unknown,
  schemaHints?: TabularSchemaHints
): SanitizedTabularInspectInput {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new UserError('bad_param', 'Tham số đọc bảng không hợp lệ.')
  }
  const rec = rawInput as Record<string, unknown>
  const path = assertTabularRelPath(rec.path)
  const format = inferTabularFormat(path, rec.format)

  let table: string | undefined
  if (rec.table !== undefined && rec.table !== null && rec.table !== '') {
    if (format !== 'sqlite') {
      throw new UserError('bad_param', 'Tham số table chỉ áp dụng cho tệp SQLite.')
    }
    table = sanitizeTableName(rec.table)
  }

  let columns: string[] | undefined
  if (rec.columns !== undefined && rec.columns !== null) {
    if (!Array.isArray(rec.columns)) {
      throw new UserError('bad_param', 'Danh sách cột phải là mảng chuỗi.')
    }
    if (rec.columns.length > MAX_TABULAR_COLUMNS) {
      throw new UserError('bad_param', `Số cột yêu cầu vượt giới hạn ${MAX_TABULAR_COLUMNS}.`)
    }
    const seen = new Set<string>()
    const cleaned: string[] = []
    for (const col of rec.columns) {
      const name = sanitizeColumnIdentifier(col, 'Tên cột')
      assertColumnAllowed(name, schemaHints, 'chiếu')
      if (!seen.has(name)) {
        seen.add(name)
        cleaned.push(name)
      }
    }
    columns = cleaned
  }

  let offset = 0
  if (rec.offset !== undefined && rec.offset !== null) {
    if (typeof rec.offset !== 'number' || !Number.isSafeInteger(rec.offset) || rec.offset < 0 || rec.offset > MAX_TABULAR_OFFSET) {
      throw new UserError('bad_param', 'Giá trị offset phân trang không hợp lệ.')
    }
    offset = rec.offset
  }

  let cursor: string | null | undefined
  if (rec.cursor !== undefined) {
    if (rec.cursor === null || rec.cursor === '') {
      cursor = null
    } else if (typeof rec.cursor === 'string' && rec.cursor.length <= 512 && !CONTROL_CHAR_RE.test(rec.cursor)) {
      cursor = rec.cursor
    } else {
      throw new UserError('bad_param', 'Con trỏ phân trang cursor không hợp lệ.')
    }
  }

  let limit = DEFAULT_TABULAR_LIMIT
  if (rec.limit !== undefined && rec.limit !== null) {
    if (typeof rec.limit !== 'number' || !Number.isSafeInteger(rec.limit) || rec.limit < 1) {
      throw new UserError('bad_param', 'Giá trị limit phải là số nguyên dương.')
    }
    limit = Math.min(rec.limit, MAX_TABULAR_LIMIT)
  }

  const rawSortBy = rec.sort_by !== undefined ? rec.sort_by : rec.sortBy
  let sort_by: string | undefined
  if (rawSortBy !== undefined && rawSortBy !== null && rawSortBy !== '') {
    sort_by = sanitizeColumnIdentifier(rawSortBy, 'Cột sắp xếp (sort_by)')
    assertColumnAllowed(sort_by, schemaHints, 'sắp xếp')
  }

  const rawSortDir = rec.sort_dir !== undefined ? rec.sort_dir : rec.sortDir
  let sort_dir: 'asc' | 'desc' | undefined
  if (rawSortDir !== undefined && rawSortDir !== null && rawSortDir !== '') {
    if (!sort_by) {
      throw new UserError('bad_param', 'Không thể chỉ định sort_dir khi thiếu sort_by.')
    }
    if (typeof rawSortDir !== 'string' || !VALID_SORT_DIRS.has(rawSortDir as 'asc' | 'desc')) {
      throw new UserError('bad_param', 'Hướng sắp xếp sort_dir phải là asc hoặc desc.')
    }
    sort_dir = rawSortDir as 'asc' | 'desc'
  } else if (sort_by) {
    sort_dir = 'asc'
  }

  const rawFilterColumn = rec.filter_column !== undefined ? rec.filter_column : rec.filterColumn
  let filter_column: string | undefined
  if (rawFilterColumn !== undefined && rawFilterColumn !== null && rawFilterColumn !== '') {
    filter_column = sanitizeColumnIdentifier(rawFilterColumn, 'Cột lọc (filter_column)')
    assertColumnAllowed(filter_column, schemaHints, 'lọc')
  }

  const rawFilterValue = rec.filter_value !== undefined ? rec.filter_value : rec.filterValue
  let filter_value: string | undefined
  if (rawFilterValue !== undefined && rawFilterValue !== null) {
    if (!filter_column) {
      throw new UserError('bad_param', 'Không thể truyền filter_value khi chưa chọn filter_column.')
    }
    if (typeof rawFilterValue !== 'string' || rawFilterValue.length > 1024 || rawFilterValue.includes('\0')) {
      throw new UserError('bad_param', 'Giá trị lọc filter_value không hợp lệ.')
    }
    filter_value = rawFilterValue
  }

  return {
    path,
    format,
    ...(table !== undefined ? { table } : {}),
    ...(columns !== undefined ? { columns } : {}),
    offset,
    ...(cursor !== undefined ? { cursor } : {}),
    limit,
    ...(sort_by !== undefined ? { sort_by } : {}),
    ...(sort_dir !== undefined ? { sort_dir } : {}),
    ...(filter_column !== undefined ? { filter_column } : {}),
    ...(filter_value !== undefined ? { filter_value } : {})
  }
}

function sanitizeCellValue(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  return String(value)
}

/**
 * Làm sạch kết quả `TabularInspectResult` trả về từ Engine trước khi đưa qua IPC xuống renderer:
 * - Chỉ giữ lại giá trị ô & `cell_byte_lengths` của các cột nằm trong `readable_columns` và có `readable === true`
 * - Chặn rò cột bị ẩn/loại bỏ ngay cả khi Engine trả thừa ô
 * - Kiểm lại sort_by/filter_column đã yêu cầu phải nằm trong tập cột đọc được nếu không báo `column-evaluation`.
 */
export function sanitizeTabularInspectResult(
  raw: unknown,
  request?: Pick<SanitizedTabularInspectInput, 'path' | 'format' | 'sort_by' | 'filter_column'>
): TabularInspectResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EngineApiError(502, 'bad_response', 'Phản hồi đọc bảng từ Engine không hợp lệ.')
  }
  const rec = raw as Record<string, unknown>

  const path = typeof rec.path === 'string' && rec.path.trim()
    ? assertTabularRelPath(rec.path)
    : (request?.path ?? '')
  const format = inferTabularFormat(path || 'data.csv', rec.format ?? request?.format)

  const rawColumns = Array.isArray(rec.columns) ? rec.columns : []
  const columns: TabularColumnSchema[] = []
  const columnMap = new Map<string, TabularColumnSchema>()
  for (const entry of rawColumns) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const colRec = entry as Record<string, unknown>
    if (typeof colRec.name !== 'string' || !colRec.name.trim() || CONTROL_CHAR_RE.test(colRec.name)) continue
    const name = colRec.name
    const schema: TabularColumnSchema = {
      name,
      data_type: typeof colRec.data_type === 'string' ? colRec.data_type : 'TEXT',
      readable: colRec.readable === true,
      ...(typeof colRec.redacted_reason === 'string' ? { redacted_reason: colRec.redacted_reason } : {}),
      ...(typeof colRec.max_cell_bytes === 'number' && Number.isFinite(colRec.max_cell_bytes) && colRec.max_cell_bytes >= 0
        ? { max_cell_bytes: Math.floor(colRec.max_cell_bytes) }
        : {})
    }
    columns.push(schema)
    columnMap.set(name, schema)
  }

  const rawReadableList = Array.isArray(rec.readable_columns)
    ? rec.readable_columns.filter((c): c is string => typeof c === 'string' && !CONTROL_CHAR_RE.test(c))
    : null
  const readableColumns: string[] = []
  const readableSet = new Set<string>()

  if (rawReadableList) {
    for (const colName of rawReadableList) {
      const schema = columnMap.get(colName)
      if (schema && !schema.readable) continue
      if (!readableSet.has(colName)) {
        readableSet.add(colName)
        readableColumns.push(colName)
      }
    }
  } else {
    for (const schema of columns) {
      if (schema.readable && !readableSet.has(schema.name)) {
        readableSet.add(schema.name)
        readableColumns.push(schema.name)
      }
    }
  }

  const errorCode = typeof rec.error_code === 'string' && rec.error_code.trim()
    ? rec.error_code.trim()
    : undefined

  if (errorCode !== 'column-evaluation') {
    if (request?.sort_by && !readableSet.has(request.sort_by)) {
      throw new UserError('bad_param', `Cột sắp xếp không được phép hoặc không đọc được: ${request.sort_by}`)
    }
    if (request?.filter_column && !readableSet.has(request.filter_column)) {
      throw new UserError('bad_param', `Cột lọc không được phép hoặc không đọc được: ${request.filter_column}`)
    }
  }

  const rawRows = Array.isArray(rec.rows) ? rec.rows : []
  const rows: TabularInspectResult['rows'] = []
  for (let index = 0; index < rawRows.length; index++) {
    const entry = rawRows[index]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rowRec = entry as Record<string, unknown>
    const rowId = typeof rowRec.row_id === 'string' && rowRec.row_id.trim() && !CONTROL_CHAR_RE.test(rowRec.row_id)
      ? rowRec.row_id.trim().slice(0, 256)
      : `row-${index + 1}`
    const physicalLine = typeof rowRec.physical_line === 'number' && Number.isSafeInteger(rowRec.physical_line) && rowRec.physical_line >= 1
      ? rowRec.physical_line
      : null
    const physicalEndLine = typeof rowRec.physical_end_line === 'number' && Number.isSafeInteger(rowRec.physical_end_line) && rowRec.physical_end_line >= 1
      ? rowRec.physical_end_line
      : null

    const rawCells = rowRec.cells && typeof rowRec.cells === 'object' && !Array.isArray(rowRec.cells)
      ? (rowRec.cells as Record<string, unknown>)
      : {}
    const cells: Record<string, string | number | boolean | null> = {}
    for (const colName of readableColumns) {
      if (Object.hasOwn(rawCells, colName)) {
        cells[colName] = sanitizeCellValue(rawCells[colName])
      }
    }

    rows.push({
      row_id: rowId,
      ...(physicalLine !== null ? { physical_line: physicalLine } : {}),
      ...(physicalEndLine !== null ? { physical_end_line: physicalEndLine } : {}),
      cells
    })
  }

  const rawByteLengths = rec.cell_byte_lengths && typeof rec.cell_byte_lengths === 'object' && !Array.isArray(rec.cell_byte_lengths)
    ? (rec.cell_byte_lengths as Record<string, unknown>)
    : {}
  const cellByteLengths: Record<string, number[]> = {}
  for (const colName of readableColumns) {
    const arr = rawByteLengths[colName]
    if (Array.isArray(arr)) {
      cellByteLengths[colName] = arr.map((v) =>
        typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
      )
    }
  }

  const snapshotId = typeof rec.snapshot_id === 'string' && rec.snapshot_id.trim() && !CONTROL_CHAR_RE.test(rec.snapshot_id)
    ? rec.snapshot_id.trim().slice(0, 128)
    : null
  const nextPageCursor = typeof rec.next_page_cursor === 'string' && rec.next_page_cursor.trim() && !CONTROL_CHAR_RE.test(rec.next_page_cursor)
    ? rec.next_page_cursor
    : null
  const continuation = typeof rec.continuation === 'string' && rec.continuation.trim() && !CONTROL_CHAR_RE.test(rec.continuation)
    ? rec.continuation
    : null
  const matchCount = typeof rec.match_count === 'number' && Number.isFinite(rec.match_count) && rec.match_count >= 0
    ? Math.floor(rec.match_count)
    : null
  const tables = Array.isArray(rec.tables)
    ? rec.tables
        .filter((t): t is string => typeof t === 'string' && Boolean(t.trim()) && !CONTROL_CHAR_RE.test(t))
        .slice(0, 512)
    : undefined

  return {
    path,
    format,
    snapshot_id: snapshotId,
    ...(tables ? { tables } : {}),
    columns,
    readable_columns: readableColumns,
    rows,
    cell_byte_lengths: cellByteLengths,
    byte_truncated: Boolean(rec.byte_truncated),
    next_page_cursor: nextPageCursor,
    continuation,
    match_count: matchCount,
    ...(errorCode ? { error_code: errorCode } : {})
  } as TabularInspectResult
}

async function callEngineTabularHttp(
  handle: Pick<EngineHandle, 'baseUrl' | 'token'>,
  projectId: string,
  input: SanitizedTabularInspectInput,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<unknown> {
  const path = `/v1/projects/${encodeURIComponent(projectId)}/files/tabular`
  const timeoutSignal = AbortSignal.timeout(TABULAR_TIMEOUT_MS)
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

  const res = await fetchImpl(`${handle.baseUrl}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${handle.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(input),
    signal: combinedSignal
  }).catch((error: unknown) => {
    if (signal?.aborted) {
      throw new UserError('cancelled', 'Đã huỷ yêu cầu đọc bảng.')
    }
    if (timeoutSignal.aborted) {
      throw new EngineApiError(504, 'engine_timeout', 'Engine không phản hồi kịp. Hãy thử lại.')
    }
    if (error instanceof TypeError) {
      throw new EngineApiError(503, 'engine_unavailable', 'Không kết nối được engine.')
    }
    throw error
  })

  if (!res.ok) {
    let code = 'http_error'
    let message = `Engine trả về ${res.status} cho ${path}`
    try {
      const errBody = (await res.json()) as { error?: { code?: string; message?: string } }
      code = errBody.error?.code ?? code
      message = errBody.error?.message ?? message
    } catch {
      /* thân lỗi không phải JSON */
    }
    throw new EngineApiError(res.status, code, message)
  }

  return res.json()
}

/**
 * Tạo proxy đọc bảng & SQLite ngoài an toàn ở Desktop Main (G048 / E10).
 * Toàn bộ việc mở và truy vấn SQLite ngoài ủy quyền 100% qua Engine Python `/files/tabular`.
 */
export function createTabularProxy(deps: TabularProxyDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch

  return {
    async inspectTabular(
      projectId: unknown,
      rawInput: TabularInspectInput | unknown,
      opts?: { schemaHints?: TabularSchemaHints; signal?: AbortSignal; skipDiskCheck?: boolean }
    ): Promise<TabularInspectResult> {
      const pid = assertTabularProjectId(projectId)
      const root = await deps.rootOf(pid)
      const sanitized = sanitizeTabularInspectInput(rawInput, opts?.schemaHints)

      if (!opts?.skipDiskCheck) {
        const resolved = resolveTabularProjectFile(root, sanitized.path)
        sanitized.path = resolved.relPath
      }

      let rawPayload: unknown
      if (deps.caller) {
        rawPayload = await deps.caller.inspectTabular(pid, sanitized, opts?.signal)
      } else if (deps.handle) {
        rawPayload = await callEngineTabularHttp(deps.handle(), pid, sanitized, fetchImpl, opts?.signal)
      } else {
        throw new EngineApiError(503, 'engine_unavailable', 'Engine chưa sẵn sàng.')
      }

      return sanitizeTabularInspectResult(rawPayload, {
        path: sanitized.path,
        format: sanitized.format,
        sort_by: sanitized.sort_by,
        filter_column: sanitized.filter_column
      })
    }
  }
}
