/** Dấu phân cách theo đuôi tệp; null nếu không phải CSV/TSV. */
export const delimiterFor = (file: string): string | null => /\.csv$/i.test(file) ? ',' : /\.tsv$/i.test(file) ? '\t' : null

export const DEFAULT_MAX_CELL_BYTES = 64 * 1024
export const DEFAULT_MAX_PAGE_BYTES = 2 * 1024 * 1024

export interface ParsedTable {
  /** Mỗi bản ghi giữ đúng số ô đọc được; dòng thiếu cột không được độn. */
  rows: string[][]
  /** Số ô của bản ghi dài nhất. */
  columns: number
  /** Dòng (từ 1) trong tệp nguồn nơi mỗi bản ghi bắt đầu; ô có xuống dòng làm một bản ghi trải nhiều dòng. */
  lines: number[]
  /** Còn bản ghi phía sau `limit` dòng đã trả về. */
  truncated: boolean
}

export interface ParsedPhysicalRow {
  rowId: string
  line: number
  endLine: number
  cells: string[]
  cellByteLengths: number[]
  truncatedCells: boolean[]
  rowByteTruncated: boolean
}

export interface DelimitedChunkParserOptions {
  delimiter: string
  maxCellBytes?: number
}

export interface DelimitedPageOptions {
  delimiter: string
  offset?: number
  cursor?: string | null
  limit?: number
  maxCellBytes?: number
  maxPageBytes?: number
  sortBy?: number | null
  sortDir?: 'asc' | 'desc'
  filterColumn?: number | null
  filterValue?: string
  blockedColumns?: ReadonlySet<number>
}

export interface DelimitedPageResult {
  header: string[]
  headerLine: number
  columns: number
  rows: ParsedPhysicalRow[]
  /** Chỉ số dòng bắt đầu vật lý của header (nếu có) và các hàng dữ liệu đang trả về. */
  lines: number[]
  byte_truncated: boolean
  truncated: boolean
  next_page_cursor: string | null
  continuation: string | null
  match_count: number
  total_records_including_header: number
  cell_byte_lengths: number[][]
  truncated_columns: number[]
  readable_columns: number[]
  error_code?: 'column-evaluation'
}

/**
 * Tách CSV/TSV theo RFC 4180: ô trong ngoặc kép có thể chứa dấu phân cách, xuống dòng và `""` (một dấu "). Chấp nhận `\n`, `\r\n`, `\r`.
 * Ngoặc kép chỉ mở ô ở đầu ô; ở giữa ô được giữ nguyên chữ. Dòng trống không phải bản ghi. Dừng sớm sau `limit` bản ghi.
 */
export function parseDelimited(text: string, delimiter: string, limit = Infinity): ParsedTable {
  const table: ParsedTable = { rows: [], columns: 0, lines: [], truncated: false }
  let row: string[] = []
  let field = ''
  let atStart = true
  let quoted = false
  let line = 1
  let rowLine = 1
  // true khi dừng vì bản ghi này vượt `limit`.
  const endRow = (): boolean => {
    row.push(field)
    if (row.length > 1 || row[0].trim()) {
      if (table.rows.length === limit) {
        table.truncated = true
        return true
      }
      table.rows.push(row)
      table.lines.push(rowLine)
      table.columns = Math.max(table.columns, row.length)
    }
    row = []
    field = ''
    atStart = true
    rowLine = line
    return false
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c !== '"') {
        if (c === '\r') {
          if (text[i + 1] === '\n') {
            field += '\r\n'
            i++
          } else {
            field += '\r'
          }
          line++
        } else {
          field += c
          if (c === '\n') line++
        }
      } else if (text[i + 1] === '"') {
        field += '"'
        i++
      } else quoted = false
    } else if (c === delimiter) {
      row.push(field)
      field = ''
      atStart = true
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      line++
      if (endRow()) return table
    } else if (c === '"' && atStart) {
      quoted = true
      atStart = false
    } else {
      field += c
      atStart = false
    }
  }
  endRow()
  return table
}

function utf8CodePointBytes(cp: number): number {
  if (cp <= 0x7f) return 1
  if (cp <= 0x7ff) return 2
  if (cp <= 0xffff) return 3
  return 4
}

export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i)
    if (cp === undefined) break
    bytes += utf8CodePointBytes(cp)
    if (cp > 0xffff) i++
  }
  return bytes
}

/**
 * Bộ phân tích CSV/TSV dạng luồng theo khối (chunk):
 * - Giữ trạng thái quote, escape `""`, CRLF vắt qua ranh giới hai khối
 * - Giữ bộ giải mã UTF-8 (`TextDecoder(..., { stream: true })`) để không gãy ký tự đa byte
 * - Cắt ô vượt `maxCellBytes` đúng ranh giới code point (kể cả ô đầu tiên quá dài).
 */
export function createDelimitedChunkParser(options: DelimitedChunkParserOptions) {
  const delimiter = options.delimiter
  const maxCellBytes = Math.max(1, Math.floor(options.maxCellBytes ?? DEFAULT_MAX_CELL_BYTES))
  const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true })

  let started = false
  let row: string[] = []
  let rowBytes: number[] = []
  let rowTruncated: boolean[] = []

  let field = ''
  let fieldKeptBytes = 0
  let fieldTotalBytes = 0
  let fieldTruncated = false
  let fieldHasNonWhitespace = false

  let atStart = true
  let quoted = false
  let pendingCloseQuote = false
  let pendingCr = false

  let line = 1
  let rowStartLine = 1
  let recordSeq = 0
  const buffered: ParsedPhysicalRow[] = []

  const appendChar = (ch: string, charBytes: number) => {
    fieldTotalBytes += charBytes
    if (!fieldHasNonWhitespace && ch.trim().length > 0) {
      fieldHasNonWhitespace = true
    }
    if (fieldKeptBytes + charBytes <= maxCellBytes) {
      field += ch
      fieldKeptBytes += charBytes
    } else {
      fieldTruncated = true
    }
  }

  const pushCell = () => {
    row.push(field)
    rowBytes.push(fieldTotalBytes)
    rowTruncated.push(fieldTruncated)
    field = ''
    fieldKeptBytes = 0
    fieldTotalBytes = 0
    fieldTruncated = false
    fieldHasNonWhitespace = false
  }

  const endRow = (endLine: number) => {
    const firstCellNonBlank = fieldHasNonWhitespace
    pushCell()
    if (row.length > 1 || firstCellNonBlank) {
      recordSeq += 1
      buffered.push({
        rowId: `line-${rowStartLine}-${recordSeq}`,
        line: rowStartLine,
        endLine,
        cells: row,
        cellByteLengths: rowBytes,
        truncatedCells: rowTruncated,
        rowByteTruncated: rowTruncated.some(Boolean)
      })
    }
    row = []
    rowBytes = []
    rowTruncated = []
    atStart = true
    rowStartLine = line
  }

  const processChar = (ch: string, cp: number, charBytes: number) => {
    if (quoted) {
      if (ch === '"') {
        pendingCloseQuote = true
        return
      }
      if (ch === '\r') {
        pendingCr = true
        return
      }
      appendChar(ch, charBytes)
      if (ch === '\n') line++
      return
    }

    if (ch === delimiter) {
      pushCell()
      atStart = true
      return
    }
    if (ch === '\r') {
      pendingCr = true
      return
    }
    if (ch === '\n') {
      const endLine = line
      line++
      endRow(endLine)
      return
    }
    if (ch === '"' && atStart) {
      quoted = true
      atStart = false
      return
    }
    appendChar(ch, charBytes)
    atStart = false
    void cp
  }

  const pushText = (rawText: string) => {
    if (!rawText) return
    const text = rawText
    let i = 0
    if (!started) {
      started = true
      if (text.charCodeAt(0) === 0xfeff) i = 1
    }

    while (i < text.length) {
      const cp = text.codePointAt(i)
      if (cp === undefined) break
      const step = cp > 0xffff ? 2 : 1
      const ch = step === 1 ? text[i] : String.fromCodePoint(cp)
      const charBytes = utf8CodePointBytes(cp)

      if (pendingCr) {
        pendingCr = false
        if (quoted) {
          if (ch === '\n') {
            appendChar('\r', 1)
            appendChar('\n', 1)
            line++
            i += step
            continue
          }
          appendChar('\r', 1)
          line++
          // Tiếp tục xử lý `ch` hiện tại.
        } else {
          const endLine = line
          line++
          endRow(endLine)
          if (ch === '\n') {
            rowStartLine = line
            i += step
            continue
          }
          // Tiếp tục xử lý `ch` hiện tại cho dòng mới.
        }
      }

      if (pendingCloseQuote) {
        pendingCloseQuote = false
        if (ch === '"') {
          appendChar('"', 1)
          i += step
          continue
        }
        quoted = false
        // Tiếp tục xử lý `ch` hiện tại ở trạng thái ngoài ngoặc kép.
      }

      if (quoted) {
        if (ch === '"') {
          if (i + step < text.length) {
            if (text[i + step] === '"') {
              appendChar('"', 1)
              i += step + 1
              continue
            }
            quoted = false
          } else {
            pendingCloseQuote = true
          }
          i += step
          continue
        }
        if (ch === '\r') {
          if (i + step < text.length) {
            if (text[i + step] === '\n') {
              appendChar('\r', 1)
              appendChar('\n', 1)
              line++
              i += step + 1
              continue
            }
            appendChar('\r', 1)
            line++
          } else {
            pendingCr = true
          }
          i += step
          continue
        }
        appendChar(ch, charBytes)
        if (ch === '\n') line++
        i += step
        continue
      }

      if (ch === '\r') {
        if (i + step < text.length) {
          const endLine = line
          if (text[i + step] === '\n') {
            line++
            endRow(endLine)
            i += step + 1
            continue
          }
          line++
          endRow(endLine)
        } else {
          pendingCr = true
        }
        i += step
        continue
      }

      processChar(ch, cp, charBytes)
      i += step
    }
  }

  return {
    pushText,
    pushBytes(chunk: Uint8Array) {
      if (chunk.byteLength === 0) return
      pushText(decoder.decode(chunk, { stream: true }))
    },
    drainRows(): ParsedPhysicalRow[] {
      if (buffered.length === 0) return []
      return buffered.splice(0, buffered.length)
    },
    finish(): ParsedPhysicalRow[] {
      const rest = decoder.decode()
      if (rest) pushText(rest)
      if (pendingCr) {
        pendingCr = false
        if (quoted) {
          appendChar('\r', 1)
          line++
        } else {
          const endLine = line
          line++
          endRow(endLine)
        }
      }
      if (pendingCloseQuote) {
        pendingCloseQuote = false
        quoted = false
      }
      endRow(line)
      return buffered.splice(0, buffered.length)
    }
  }
}

function parseCursorOffset(cursor: string | null | undefined): number | null {
  if (!cursor) return null
  const m = /^offset:(\d+)$/.exec(cursor.trim())
  if (!m) return null
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

function compareCells(a: string, b: string): number {
  const ta = a.trim()
  const tb = b.trim()
  if (ta !== '' && tb !== '') {
    const na = Number(ta)
    const nb = Number(tb)
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return na - nb
    }
  }
  return a.localeCompare(b, undefined, { numeric: true })
}

/**
 * Phân tích + lọc + sắp xếp ổn định + phân trang CSV/TSV có kiểm soát trần byte & dòng vật lý (G048).
 * Hỗ trợ đầu vào đơn khối hoặc danh sách các chunk `string`/`Uint8Array`.
 */
export function paginateDelimited(
  input: string | Uint8Array | readonly (string | Uint8Array)[],
  options: DelimitedPageOptions
): DelimitedPageResult {
  const maxCellBytes = Math.max(1, Math.floor(options.maxCellBytes ?? DEFAULT_MAX_CELL_BYTES))
  const maxPageBytes = Math.max(1, Math.floor(options.maxPageBytes ?? DEFAULT_MAX_PAGE_BYTES))
  const limit = options.limit === undefined ? Infinity : Math.max(1, Math.floor(options.limit))
  const requestedOffset = parseCursorOffset(options.cursor) ?? Math.max(0, Math.floor(options.offset ?? 0))

  const parser = createDelimitedChunkParser({
    delimiter: options.delimiter,
    maxCellBytes
  })

  if (typeof input === 'string') {
    parser.pushText(input)
  } else if (input instanceof Uint8Array) {
    parser.pushBytes(input)
  } else {
    for (const chunk of input) {
      if (typeof chunk === 'string') parser.pushText(chunk)
      else parser.pushBytes(chunk)
    }
  }

  const allRecords = parser.finish()
  if (allRecords.length === 0) {
    return {
      header: [],
      headerLine: 1,
      columns: 0,
      rows: [],
      lines: [],
      byte_truncated: false,
      truncated: false,
      next_page_cursor: null,
      continuation: null,
      match_count: 0,
      total_records_including_header: 0,
      cell_byte_lengths: [],
      truncated_columns: [],
      readable_columns: []
    }
  }

  const [headerRow, ...dataRows] = allRecords
  let columns = headerRow.cells.length
  const truncatedColSet = new Set<number>()
  for (let col = 0; col < headerRow.truncatedCells.length; col++) {
    if (headerRow.truncatedCells[col]) truncatedColSet.add(col)
  }
  for (const r of dataRows) {
    columns = Math.max(columns, r.cells.length)
    for (let col = 0; col < r.truncatedCells.length; col++) {
      if (r.truncatedCells[col]) truncatedColSet.add(col)
    }
  }

  const blocked = new Set<number>(options.blockedColumns ?? [])
  for (const col of truncatedColSet) blocked.add(col)

  const readableColumns: number[] = []
  for (let col = 0; col < columns; col++) {
    if (!blocked.has(col)) readableColumns.push(col)
  }

  const filterCol = options.filterColumn
  const filterVal = options.filterValue?.trim().toLowerCase() ?? ''
  const sortCol = options.sortBy

  const invalidFilterCol =
    filterCol !== null && filterCol !== undefined && (filterCol < 0 || filterCol >= columns || blocked.has(filterCol))
  const invalidSortCol =
    sortCol !== null && sortCol !== undefined && (sortCol < 0 || sortCol >= columns || blocked.has(sortCol))

  let matched = dataRows
  if (!invalidFilterCol && filterCol !== null && filterCol !== undefined && filterVal !== '') {
    matched = dataRows.filter((row) => (row.cells[filterCol] ?? '').toLowerCase().includes(filterVal))
  }

  if (!invalidSortCol && sortCol !== null && sortCol !== undefined) {
    const dir = options.sortDir === 'desc' ? -1 : 1
    matched = [...matched].sort((a, b) => {
      const cmp = compareCells(a.cells[sortCol] ?? '', b.cells[sortCol] ?? '')
      if (cmp !== 0) return cmp * dir
      // Khóa phụ ổn định theo dòng vật lý khi khóa chính trùng nhau.
      return a.line - b.line
    })
  }

  const start = Math.min(requestedOffset, matched.length)
  const pageRows: ParsedPhysicalRow[] = []
  let pageBytes = 0
  let pageByteTruncated = headerRow.rowByteTruncated

  for (let i = start; i < matched.length; i++) {
    if (pageRows.length >= limit) break
    const candidate = matched[i]
    const rowShownBytes = candidate.cells.reduce((sum, cell) => sum + utf8ByteLength(cell), 0)
    if (pageRows.length > 0 && pageBytes + rowShownBytes > maxPageBytes) {
      pageByteTruncated = true
      break
    }
    pageRows.push(candidate)
    pageBytes += rowShownBytes
    if (candidate.rowByteTruncated || (pageRows.length === 1 && rowShownBytes > maxPageBytes)) {
      pageByteTruncated = true
    }
  }

  const nextOffset = start + pageRows.length
  const hasMore = nextOffset < matched.length
  const nextCursor = hasMore ? `offset:${nextOffset}` : null
  const lines = [headerRow.line, ...pageRows.map((r) => r.line)]
  const errorCode = invalidFilterCol || invalidSortCol ? 'column-evaluation' : undefined

  return {
    header: headerRow.cells,
    headerLine: headerRow.line,
    columns,
    rows: pageRows,
    lines,
    byte_truncated: pageByteTruncated,
    truncated: hasMore,
    next_page_cursor: nextCursor,
    continuation: nextCursor,
    match_count: matched.length,
    total_records_including_header: allRecords.length,
    cell_byte_lengths: pageRows.map((r) => r.cellByteLengths),
    truncated_columns: [...truncatedColSet].sort((a, b) => a - b),
    readable_columns: readableColumns,
    ...(errorCode ? { error_code: errorCode } : {})
  }
}
