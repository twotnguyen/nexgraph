import { useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import { FileTypeIcon } from '../../shared/ui/FileTypeIcon'
import type { ViewAskContext } from '../../shared/ui/ViewShell'
import {
  DEFAULT_MAX_CELL_BYTES,
  DEFAULT_MAX_PAGE_BYTES,
  delimiterFor,
  paginateDelimited
} from './csv'
import { observeBuffer } from './modelBuffer'
import './table-viewer.css'

/** Số dòng dữ liệu tối đa dựng ra DOM trên một trang mặc định; phần còn lại phân trang hoặc xem ở mã nguồn. */
export const MAX_ROWS = 5000

const PAGE_SIZE_OPTIONS = [50, 100, 500, MAX_ROWS] as const

export interface TableViewerAskContext extends ViewAskContext {
  file: string
  columns: string[]
  rows: Array<{ line: number; endLine: number; cells: Record<string, string> }>
}

interface Props {
  projectId: string
  file: string
  active?: boolean
  loadError?: string | null
  onViewSource: () => void
  onOpenLine?: (line: number) => void
  onAskNex?: (context: TableViewerAskContext) => void
  pageSize?: number
  maxCellBytes?: number
  maxPageBytes?: number
  blockedColumns?: readonly string[]
}

const TABLE_VIEWER_ENHANCED_CSS = `
.table-viewer {
  min-width: 0;
  max-width: 100%;
  overflow-x: hidden;
  box-sizing: border-box;
}
.table-viewer .tv-scroll {
  min-width: 0;
}
.table-viewer .tv-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--color-border);
  background: var(--panel);
  color: var(--color-text);
  font-size: 12px;
  min-width: 0;
}
.table-viewer .tv-toolbar-group {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.table-viewer .tv-spacer {
  flex: 1 1 auto;
}
.table-viewer .tv-control {
  min-height: 26px;
  padding: 2px 8px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-surface);
  color: var(--color-text);
  font: inherit;
  min-width: 0;
}
.table-viewer .tv-control:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.table-viewer .tv-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 26px;
  padding: 2px 9px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-surface);
  color: var(--color-text);
  font: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.table-viewer .tv-btn:hover:not(:disabled) {
  background: var(--panel-raised);
  border-color: var(--blue);
}
.table-viewer .tv-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.table-viewer .tv-btn-primary {
  border-color: var(--blue);
  background: var(--accent-soft);
  color: var(--blue);
  font-weight: 600;
}
.table-viewer .tv-sort-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.table-viewer .tv-sort-btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.table-viewer .tv-sort-btn[data-sort='asc']::after {
  content: '▲';
  font-size: 9px;
  color: var(--blue);
  margin-left: auto;
}
.table-viewer .tv-sort-btn[data-sort='desc']::after {
  content: '▼';
  font-size: 9px;
  color: var(--blue);
  margin-left: auto;
}
.table-viewer .tv-line-btn {
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: right;
  cursor: pointer;
}
.table-viewer .tv-line-btn:hover {
  color: var(--blue);
  text-decoration: underline;
}
.table-viewer .tv-trunc-badge {
  display: inline-block;
  margin-left: 6px;
  padding: 0 5px;
  border: 1px solid var(--amber);
  border-radius: 4px;
  background: var(--amber-soft);
  color: var(--amber);
  font-size: 10px;
  font-weight: 600;
  vertical-align: middle;
}
.table-viewer .tv-banner-warn {
  margin: 0;
  padding: 6px 12px;
  border-bottom: 1px solid var(--color-border);
  background: var(--amber-soft);
  color: var(--amber);
  font-size: 12px;
}
.table-viewer .tv-banner-err {
  margin: 0;
  padding: 6px 12px;
  border-bottom: 1px solid var(--color-border);
  background: var(--error-soft);
  color: var(--color-error-red);
  font-size: 12px;
}
.table-viewer .tv-page-meta {
  color: var(--color-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
`

function SortIndicatorSvg() {
  return (
    <svg viewBox="0 0 12 12" width={10} height={10} fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M4 4.5 6 2.5l2 2M4 7.5 6 9.5l2-2" />
    </svg>
  )
}

/** Xem CSV/TSV dạng bảng trên cùng bộ đệm Monaco, kể cả nội dung chưa lưu. Dòng đầu là tiêu đề; cột # là dòng vật lý trong tệp nguồn. */
export function TableViewer({
  projectId,
  file,
  active = true,
  loadError,
  onViewSource,
  onOpenLine,
  onAskNex,
  pageSize: pageSizeProp,
  maxCellBytes = DEFAULT_MAX_CELL_BYTES,
  maxPageBytes = DEFAULT_MAX_PAGE_BYTES,
  blockedColumns
}: Props) {
  const [text, setText] = useState<string | null>(null)
  const [currentPageSize, setCurrentPageSize] = useState<number>(() => pageSizeProp ?? MAX_ROWS)
  const [offset, setOffset] = useState(0)
  const [sortBy, setSortBy] = useState<number | null>(null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [filterColumn, setFilterColumn] = useState<number | null>(null)
  const [filterValue, setFilterValue] = useState('')

  const host = useRef<HTMLDivElement>(null)
  const filterInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setText(null)
    setOffset(0)
    setSortBy(null)
    setSortDir('asc')
    setFilterColumn(null)
    setFilterValue('')
    const buffer = observeBuffer(projectId, file, setText)
    return () => buffer.dispose()
  }, [projectId, file])

  useEffect(() => {
    if (pageSizeProp !== undefined) {
      setCurrentPageSize(pageSizeProp)
      setOffset(0)
    }
  }, [pageSizeProp])

  useEffect(() => {
    if (active) host.current?.focus()
  }, [active])

  const delimiter = delimiterFor(file) ?? ','
  const blockedNameSet = useMemo(() => new Set(blockedColumns ?? []), [blockedColumns])

  // Bước 1: phân tích bảng để biết danh sách cột và xác định chỉ số các cột bị khóa theo tên.
  const baseMeta = useMemo(() => {
    if (text === null) return null
    return paginateDelimited(text, {
      delimiter,
      offset: 0,
      limit: MAX_ROWS + 1,
      maxCellBytes,
      maxPageBytes: Number.MAX_SAFE_INTEGER
    })
  }, [text, delimiter, maxCellBytes])

  const blockedColumnIndices = useMemo(() => {
    const set = new Set<number>()
    if (!baseMeta) return set
    for (let idx = 0; idx < baseMeta.columns; idx++) {
      const colName = baseMeta.header[idx] ?? ''
      if (blockedNameSet.has(colName) || baseMeta.truncated_columns.includes(idx)) {
        set.add(idx)
      }
    }
    return set
  }, [baseMeta, blockedNameSet])

  const effectiveLimit = Math.max(1, Math.min(currentPageSize, MAX_ROWS))

  const page = useMemo(() => {
    if (text === null) return null
    return paginateDelimited(text, {
      delimiter,
      offset,
      limit: effectiveLimit,
      maxCellBytes,
      maxPageBytes,
      sortBy,
      sortDir,
      filterColumn,
      filterValue,
      blockedColumns: blockedColumnIndices
    })
  }, [text, delimiter, offset, effectiveLimit, maxCellBytes, maxPageBytes, sortBy, sortDir, filterColumn, filterValue, blockedColumnIndices])

  const hasHeader = Boolean(page && page.header.length > 0)
  const totalDataRows = page ? Math.max(0, page.total_records_including_header - 1) : 0
  const exceedsMaxRows = totalDataRows > MAX_ROWS
  const columnIndices = useMemo(
    () => Array.from({ length: page?.columns ?? 0 }, (_, idx) => idx),
    [page?.columns]
  )

  const effectiveFilterCol = filterColumn !== null
    ? filterColumn
    : (page?.readable_columns[0] ?? null)

  const activeFilterColDisabled =
    effectiveFilterCol === null || blockedColumnIndices.has(effectiveFilterCol)

  const toggleSort = (colIdx: number) => {
    if (blockedColumnIndices.has(colIdx)) return
    setOffset(0)
    if (sortBy !== colIdx) {
      setSortBy(colIdx)
      setSortDir('asc')
    } else if (sortDir === 'asc') {
      setSortDir('desc')
    } else {
      setSortBy(null)
      setSortDir('asc')
    }
  }

  const handleAskNex = () => {
    if (!onAskNex || !page || !hasHeader) return
    const allowedIndices = page.readable_columns
    const colNames = allowedIndices.map((idx) => page.header[idx] || tr('Cột {name}', { name: idx + 1 }))
    const projectedRows = page.rows.slice(0, 20).map((row) => {
      const cells: Record<string, string> = {}
      for (let i = 0; i < allowedIndices.length; i++) {
        const colIdx = allowedIndices[i]
        cells[colNames[i]] = row.cells[colIdx] ?? ''
      }
      return { line: row.line, endLine: row.endLine, cells }
    })
    onAskNex({
      viewId: 'table-viewer',
      title: tr('Bảng {name}', { name: file }),
      summary: tr('{rows} dòng khớp · chiếu {cols} cột được phép', {
        rows: page.match_count,
        cols: colNames.length
      }),
      file,
      columns: colNames,
      rows: projectedRows,
      filters: {
        ...(filterValue.trim() && effectiveFilterCol !== null
          ? { filter: `${page.header[effectiveFilterCol] || tr('Cột {name}', { name: effectiveFilterCol + 1 })}=${filterValue}` }
          : {}),
        ...(sortBy !== null ? { sort: `${page.header[sortBy] ?? sortBy}:${sortDir}` } : {})
      },
      entityIds: [file]
    })
  }

  const pageSizeOptions = useMemo(() => {
    const set = new Set<number>(PAGE_SIZE_OPTIONS)
    if (pageSizeProp && pageSizeProp > 0) set.add(pageSizeProp)
    return [...set].sort((a, b) => a - b)
  }, [pageSizeProp])

  const shownStart = page && page.rows.length > 0 ? offset + 1 : 0
  const shownEnd = page ? offset + page.rows.length : 0
  const hasPrev = offset > 0
  const hasNext = Boolean(page && page.next_page_cursor !== null)

  useViewShortcuts(host, {
    enabled: active && hasHeader && !loadError,
    scopeLabel: 'TableViewer',
    onLocalSearch: () => {
      if (!activeFilterColDisabled) {
        filterInputRef.current?.focus()
        filterInputRef.current?.select()
      }
    },
    onPagePrev: hasPrev ? () => setOffset((prev) => Math.max(0, prev - effectiveLimit)) : undefined,
    onPageNext: hasNext ? () => setOffset((prev) => prev + (page?.rows.length ?? effectiveLimit)) : undefined
  })

  return (
    <div
      ref={host}
      tabIndex={-1}
      data-mirror-file={file}
      className="code-viewer editor-tab table-viewer"
      style={active ? undefined : { display: 'none' }}
    >
      <style>{TABLE_VIEWER_ENHANCED_CSS}</style>
      <header className="code-head">
        <span className="editor-path mono" title={file}>
          <FileTypeIcon name={file} size={14} /> {tr('Bảng {name}', { name: file })}
        </span>
        <span className="ws-editor-actions">
          {onAskNex && (
            <button
              type="button"
              className="tv-btn tv-btn-primary"
              disabled={!hasHeader || (page?.readable_columns.length ?? 0) === 0}
              onClick={handleAskNex}
            >
              {tr('Hỏi Nex')}
            </button>
          )}
          <button
            type="button"
            aria-label={tr('Xem mã nguồn')}
            title={tr('Xem mã nguồn')}
            onClick={onViewSource}
          >
            {tr('Mã nguồn')}
          </button>
        </span>
      </header>

      {hasHeader && !loadError && (
        <div className="tv-toolbar" role="toolbar" aria-label={tr('Điều khiển bảng')}>
          <div className="tv-toolbar-group">
            <select
              className="tv-control"
              aria-label={tr('Cột lọc')}
              value={effectiveFilterCol ?? ''}
              disabled={columnIndices.length === 0}
              onChange={(event) => {
                const nextCol = event.target.value === '' ? null : Number(event.target.value)
                setFilterColumn(nextCol)
                setOffset(0)
              }}
            >
              {columnIndices.map((colIdx) => {
                const colLabel = page?.header[colIdx] || tr('Cột {name}', { name: colIdx + 1 })
                const isDisabled = blockedColumnIndices.has(colIdx)
                return (
                  <option key={`filter-col-${colIdx}`} value={colIdx} disabled={isDisabled}>
                    {isDisabled ? `${colLabel} (${tr('không đủ dữ liệu')})` : colLabel}
                  </option>
                )
              })}
            </select>
            <input
              ref={filterInputRef}
              type="search"
              className="tv-control"
              aria-label={tr('Giá trị lọc')}
              placeholder={activeFilterColDisabled ? tr('Cột bị khoá lọc') : tr('Lọc giá trị…')}
              value={filterValue}
              disabled={activeFilterColDisabled}
              onChange={(event) => {
                setFilterValue(event.target.value)
                setOffset(0)
              }}
            />
            {(filterValue !== '' || sortBy !== null) && (
              <button
                type="button"
                className="tv-btn"
                onClick={() => {
                  setFilterValue('')
                  setSortBy(null)
                  setSortDir('asc')
                  setOffset(0)
                }}
              >
                {tr('Xoá lọc/sắp xếp')}
              </button>
            )}
          </div>

          <span className="tv-spacer" />

          <div className="tv-toolbar-group">
            <label className="tv-page-meta">
              {tr('Trang')}{' '}
              <select
                className="tv-control"
                aria-label={tr('Số dòng mỗi trang')}
                value={currentPageSize}
                onChange={(event) => {
                  setCurrentPageSize(Number(event.target.value))
                  setOffset(0)
                }}
              >
                {pageSizeOptions.map((size) => (
                  <option key={`ps-${size}`} value={size}>
                    {formatNumber(size)}
                  </option>
                ))}
              </select>
            </label>
            <span className="tv-page-meta" data-testid="tv-match-count">
              {shownStart}–{shownEnd} / {formatNumber(page?.match_count ?? 0)}
            </span>
            <button
              type="button"
              className="tv-btn"
              disabled={!hasPrev}
              onClick={() => setOffset((prev) => Math.max(0, prev - effectiveLimit))}
            >
              {tr('Trang trước')}
            </button>
            <button
              type="button"
              className="tv-btn"
              disabled={!hasNext}
              onClick={() => setOffset((prev) => prev + (page?.rows.length ?? effectiveLimit))}
            >
              {tr('Trang sau')}
            </button>
          </div>
        </div>
      )}

      {exceedsMaxRows && (
        <p role="status" className="stale-banner">
          {tr('Chỉ hiển thị {count} dòng dữ liệu đầu tiên; xem phần còn lại ở mã nguồn.', { count: MAX_ROWS })}
        </p>
      )}

      {page?.byte_truncated && (
        <p className="tv-banner-warn" data-testid="tv-byte-truncated-banner">
          {tr('Một số ô hoặc trang đã bị cắt theo giới hạn byte (byte_truncated); không thể sắp xếp/lọc trên cột bị cắt.')}
        </p>
      )}

      {page?.error_code === 'column-evaluation' && (
        <p role="alert" className="tv-banner-err">
          {tr('Không thể sắp xếp hoặc lọc trên cột không đủ dữ liệu (column-evaluation).')}
        </p>
      )}

      <div className="tv-scroll">
        {loadError ? (
          <p role="alert" className="error">{loadError}</p>
        ) : !page ? (
          <p className="muted">{tr('Đang mở nội dung…')}</p>
        ) : !hasHeader ? (
          <p className="muted">{tr('Không có dữ liệu để hiển thị (tệp trống, quá lớn hoặc không phải văn bản).')}</p>
        ) : (
          <table aria-label={file}>
            <thead>
              <tr>
                <th scope="col" title={tr('Dòng trong tệp nguồn')}>#</th>
                {columnIndices.map((column) => {
                  const colLabel = page.header[column] || tr('Cột {name}', { name: column + 1 })
                  const isDisabled = blockedColumnIndices.has(column)
                  const activeSort = sortBy === column ? sortDir : undefined
                  return (
                    <th
                      key={`col-${column}`}
                      scope="col"
                      title={isDisabled ? `${colLabel} — ${tr('Không đủ dữ liệu (column-evaluation)')}` : colLabel}
                      aria-sort={activeSort === 'asc' ? 'ascending' : activeSort === 'desc' ? 'descending' : 'none'}
                    >
                      <button
                        type="button"
                        className="tv-sort-btn"
                        data-sort={activeSort}
                        data-column-evaluation={isDisabled ? 'true' : undefined}
                        disabled={isDisabled}
                        onClick={() => toggleSort(column)}
                      >
                        {colLabel}
                        {!isDisabled && !activeSort && <SortIndicatorSvg />}
                      </button>
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody>
              {page.rows.map((row) => {
                const lineNo = row.line
                return (
                  <tr key={row.rowId}>
                    <th scope="row">
                      <button
                        type="button"
                        className="tv-line-btn"
                        title={tr('Mở dòng {line} trong mã nguồn', { line: lineNo })}
                        onClick={() => onOpenLine?.(lineNo)}
                      >
                        {lineNo}
                      </button>
                    </th>
                    {columnIndices.map((column) => {
                      const cellValue = row.cells[column] ?? ''
                      const isTruncated = row.truncatedCells[column] === true
                      const byteLen = row.cellByteLengths[column] ?? 0
                      return (
                        <td
                          key={`cell-${row.rowId}-${column}`}
                          title={cellValue}
                          data-byte-truncated={isTruncated ? 'true' : undefined}
                        >
                          {cellValue}
                          {isTruncated && (
                            <span
                              className="tv-trunc-badge"
                              title={tr('Ô bị cắt theo giới hạn byte ({bytes} B)', { bytes: byteLen })}
                            >
                              byte_truncated
                            </span>
                          )}
                        </td>
                      )
                    })}
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
