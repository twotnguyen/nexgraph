import type {
  TabularColumnSchema,
  TabularInspectInput,
  TabularInspectResult
} from '@nexgraph/contracts/m5-extensions'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber } from '../../shared/lib/locale'
import { type Message, msgText } from '../../shared/lib/messages'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import { FileTypeIcon } from '../../shared/ui/FileTypeIcon'
import { Icon } from '../../shared/ui/icons'
import { breakablePath, type ViewAskContext } from '../../shared/ui/ViewShell'

const DEFAULT_PAGE_SIZE = 50
const PAGE_SIZE_OPTIONS = [25, 50, 100, 200] as const

export interface SqliteAskNexContext extends ViewAskContext {
  file: string
  table: string
  selectedColumns: string[]
  rows: Array<{
    row_id: string
    cells: Record<string, string | number | boolean | null>
  }>
  readOnly: true
  trustedSchemaOff: true
}

export interface SqliteExternalViewerProps {
  projectId: string
  file: string
  active?: boolean
  side?: boolean
  tables?: string[]
  initialTable?: string
  pageSize?: number
  loadError?: string | null
  onListTables?: (projectId: string, file: string, signal?: AbortSignal) => Promise<string[]>
  onInspectTabular?: (
    projectId: string,
    input: TabularInspectInput,
    signal?: AbortSignal
  ) => Promise<TabularInspectResult>
  onAskNex?: (context: SqliteAskNexContext) => void
  onClose?: () => void
}

interface OptionalTabularBridge {
  fs?: {
    listTabularTables?: (projectId: string, file: string) => Promise<string[]>
    inspectTabular?: (projectId: string, input: TabularInspectInput) => Promise<TabularInspectResult>
  }
}

const SQLITE_VIEWER_CSS = `
.sev-root {
  container-type: inline-size;
  container-name: sqlite-external-viewer;
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  overflow-x: hidden;
  overflow-y: hidden;
  box-sizing: border-box;
  background: var(--color-surface);
  color: var(--color-text);
  font-family: var(--font-sans);
}
.sev-root.code-viewer {
  width: auto;
  max-width: none;
}
.sev-root *,
.sev-root *::before,
.sev-root *::after {
  box-sizing: border-box;
}
.sev-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--color-border);
  background: var(--panel);
  min-width: 0;
}
.sev-head-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  flex: 1 1 200px;
}
.sev-file-path {
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text);
  min-width: 0;
  overflow-wrap: anywhere;
}
.sev-readonly-badge {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 5px;
  max-width: 100%;
  padding: 2px 8px;
  border: 1px solid var(--green);
  border-radius: 999px;
  background: var(--success-soft);
  color: var(--green);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.35;
  white-space: normal;
  overflow-wrap: anywhere;
}
.sev-snapshot-pill {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 2px 8px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-family: var(--font-mono);
  font-size: 11px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.sev-head-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  min-width: 0;
  max-width: 100%;
}
.sev-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 28px;
  padding: 4px 10px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.sev-btn:hover:not(:disabled) {
  border-color: var(--blue);
  background: var(--panel-raised);
}
.sev-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.sev-btn.is-primary {
  border-color: var(--blue);
  background: var(--accent-soft);
  color: var(--blue);
  font-weight: 600;
}
.sev-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--color-border);
  background: var(--panel-raised);
  font-size: 12px;
  min-width: 0;
}
.sev-toolbar-group {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.sev-spacer {
  flex: 1 1 auto;
}
.sev-control {
  min-height: 28px;
  padding: 3px 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-text);
  font: inherit;
  min-width: 0;
  max-width: 100%;
}
.sev-control:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.sev-alert {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--color-error-red);
  background: var(--error-soft);
  color: var(--color-error-red);
  font-size: 12px;
}
.sev-warn {
  margin: 0;
  padding: 7px 12px;
  border-bottom: 1px solid var(--color-border);
  background: var(--amber-soft);
  color: var(--amber);
  font-size: 12px;
}
.sev-schema-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--color-border);
  background: var(--panel);
  min-width: 0;
}
.sev-schema-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text);
}
.sev-schema-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.sev-schema-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 11.5px;
  max-width: 100%;
}
.sev-schema-chip.is-blocked {
  border-color: var(--amber);
  background: var(--amber-soft);
  color: var(--amber);
}
.sev-schema-type {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--color-muted);
}
.sev-table-wrap {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  background: var(--color-surface);
}
.sev-table {
  width: max-content;
  min-width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font: 12px/1.5 var(--font-mono);
}
.sev-table th,
.sev-table td {
  max-width: 340px;
  padding: 4px 10px;
  border-right: 1px solid var(--color-border);
  border-bottom: 1px solid var(--color-border);
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sev-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--panel-raised);
  color: var(--color-text);
}
.sev-table tbody th {
  position: sticky;
  left: 0;
  z-index: 1;
  background: var(--panel);
  color: var(--color-muted);
  font-weight: 400;
  text-align: right;
  min-width: 5ch;
}
.sev-table thead th:first-child {
  left: 0;
  z-index: 3;
  text-align: right;
}
.sev-table tbody tr:hover > td {
  background: var(--track);
}
.sev-sort-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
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
.sev-sort-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.sev-null {
  color: var(--color-muted);
  font-style: italic;
}
.sev-redacted {
  color: var(--amber);
  font-style: italic;
}
.sev-trunc-badge {
  display: inline-block;
  margin-left: 6px;
  padding: 0 5px;
  border: 1px solid var(--amber);
  border-radius: 4px;
  background: var(--amber-soft);
  color: var(--amber);
  font-size: 10px;
  font-weight: 600;
}
.sev-state-box {
  padding: 18px 20px;
  color: var(--color-muted);
  font-size: 13px;
}
.sev-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  border-top: 1px solid var(--color-border);
  background: var(--panel);
  font-size: 12px;
  color: var(--color-muted);
  min-width: 0;
}
@container sqlite-external-viewer (max-width: 1060px) {
  .sev-toolbar {
    gap: 6px 8px;
  }
  .sev-table th,
  .sev-table td {
    max-width: 240px;
  }
}
@container sqlite-external-viewer (max-width: 600px) {
  .sev-head {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }
  .sev-head-title,
  .sev-head-actions {
    flex: 0 0 auto;
    width: 100%;
  }
}
`

function formatCellText(val: string | number | boolean | null | undefined): string {
  if (val === null || val === undefined) return 'NULL'
  return String(val)
}

function SortIconSvg({ dir }: { dir?: 'asc' | 'desc' }) {
  return (
    <svg viewBox="0 0 12 12" width={11} height={11} fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      {dir === 'asc' ? (
        <path d="M3.5 7.5 6 4.5l2.5 3" />
      ) : dir === 'desc' ? (
        <path d="M3.5 4.5 6 7.5l2.5-3" />
      ) : (
        <path d="M4 4.5 6 2.5l2 2M4 7.5 6 9.5l2-2" />
      )}
    </svg>
  )
}

/** Trình xem SQLite ngoài chỉ đọc (G048 / E10): 100% truy vấn qua Engine Python (`trusted_schema = OFF`, `?mode=ro`). */
export function SqliteExternalViewer({
  projectId,
  file,
  active = true,
  side = false,
  tables: tablesProp,
  initialTable,
  pageSize: pageSizeProp = DEFAULT_PAGE_SIZE,
  loadError,
  onListTables,
  onInspectTabular,
  onAskNex,
  onClose
}: SqliteExternalViewerProps) {
  const [tableList, setTableList] = useState<string[]>(() => tablesProp ?? [])
  const [selectedTable, setSelectedTable] = useState<string>(() => {
    if (initialTable) return initialTable
    return tablesProp?.[0] ?? ''
  })
  const [currentPageSize, setCurrentPageSize] = useState<number>(pageSizeProp)
  const [offset, setOffset] = useState(0)
  const [cursorHistory, setCursorHistory] = useState<(string | null)[]>([null])
  const [pageIndex, setPageIndex] = useState(0)
  const [sortBy, setSortBy] = useState<string | undefined>(undefined)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [filterColumn, setFilterColumn] = useState<string>('')
  const [filterValue, setFilterValue] = useState('')
  const [appliedFilter, setAppliedFilter] = useState<{ column: string; value: string } | null>(null)
  const [schemaOpen, setSchemaOpen] = useState(true)
  const [selectedAskColumns, setSelectedAskColumns] = useState<string[] | null>(null)

  const [result, setResult] = useState<TabularInspectResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [cancelledNotice, setCancelledNotice] = useState(false)
  const [fetchError, setFetchError] = useState<Message | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const reqSeqRef = useRef(0)

  const resolveBridge = useCallback((): OptionalTabularBridge['fs'] | undefined => {
    if (typeof window === 'undefined') return undefined
    return (window as unknown as { nexgraph?: OptionalTabularBridge }).nexgraph?.fs
  }, [])

  // Đồng bộ danh sách bảng khi `tablesProp` hoặc `projectId`/`file` thay đổi.
  useEffect(() => {
    setOffset(0)
    setCursorHistory([null])
    setPageIndex(0)
    setSortBy(undefined)
    setSortDir('asc')
    setFilterColumn('')
    setFilterValue('')
    setAppliedFilter(null)
    setSelectedAskColumns(null)
    setResult(null)
    setFetchError(null)
    setCancelledNotice(false)

    if (tablesProp !== undefined) {
      setTableList(tablesProp)
      setSelectedTable((prev) => {
        if (initialTable && tablesProp.includes(initialTable)) return initialTable
        if (prev && tablesProp.includes(prev)) return prev
        return tablesProp[0] ?? ''
      })
      return
    }

    const listFn = onListTables ?? resolveBridge()?.listTabularTables
    if (!listFn) {
      setTableList([])
      setSelectedTable(initialTable ?? '')
      return
    }

    let alive = true
    const controller = new AbortController()
    void Promise.resolve(listFn(projectId, file, controller.signal))
      .then((list) => {
        if (!alive) return
        const clean = Array.isArray(list) ? list.filter((t): t is string => typeof t === 'string' && t.length > 0) : []
        setTableList(clean)
        setSelectedTable((prev) => {
          if (initialTable && clean.includes(initialTable)) return initialTable
          if (prev && clean.includes(prev)) return prev
          return clean[0] ?? ''
        })
      })
      .catch((err: unknown) => {
        if (!alive || controller.signal.aborted) return
        setFetchError(errorMsg(err))
      })

    return () => {
      alive = false
      controller.abort()
    }
  }, [projectId, file, tablesProp, initialTable, onListTables, resolveBridge])

  const currentCursor = cursorHistory[pageIndex] ?? null

  const runInspect = useCallback(() => {
    if (loadError) return
    if (tableList.length > 0 && !selectedTable) return
    const inspectFn = onInspectTabular ?? resolveBridge()?.inspectTabular
    if (!inspectFn) return

    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const seq = ++reqSeqRef.current

    setLoading(true)
    setFetchError(null)
    setCancelledNotice(false)

    const input: TabularInspectInput = {
      path: file,
      format: 'sqlite',
      ...(selectedTable ? { table: selectedTable } : {}),
      offset,
      ...(currentCursor ? { cursor: currentCursor } : {}),
      limit: currentPageSize,
      ...(sortBy ? { sort_by: sortBy, sort_dir: sortDir } : {}),
      ...(appliedFilter?.value.trim()
        ? { filter_column: appliedFilter.column, filter_value: appliedFilter.value }
        : {})
    }

    void Promise.resolve(inspectFn(projectId, input, controller.signal))
      .then((data) => {
        if (controller.signal.aborted || seq !== reqSeqRef.current) return
        setResult(data)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== reqSeqRef.current) return
        setLoading(false)
        setFetchError(errorMsg(err))
      })
  }, [
    projectId,
    file,
    selectedTable,
    tableList.length,
    offset,
    currentCursor,
    currentPageSize,
    sortBy,
    sortDir,
    appliedFilter,
    loadError,
    onInspectTabular,
    resolveBridge
  ])

  // Nạp trang dữ liệu từ Engine `/files/tabular`.
  useEffect(() => {
    runInspect()
    return () => {
      abortRef.current?.abort()
    }
  }, [runInspect])

  const handleCancelLoad = () => {
    if (!loading) return
    reqSeqRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    setLoading(false)
    setCancelledNotice(true)
  }

  const columns: TabularColumnSchema[] = useMemo(() => result?.columns ?? [], [result?.columns])
  const readableColumns = useMemo(() => {
    if (!result) return []
    const fromSchema = new Set(columns.filter((c) => c.readable).map((c) => c.name))
    if (Array.isArray(result.readable_columns)) {
      return result.readable_columns.filter((name) => fromSchema.size === 0 || fromSchema.has(name))
    }
    return columns.filter((c) => c.readable).map((c) => c.name)
  }, [result, columns])
  const readableSet = useMemo(() => new Set(readableColumns), [readableColumns])

  // Chặn hoàn toàn sort/filter khi `byte_truncated` hoặc `error_code === 'column-evaluation'`.
  const sortFilterGloballyBlocked = Boolean(
    result?.byte_truncated || result?.error_code === 'column-evaluation'
  )

  const activeFilterCol = filterColumn && readableSet.has(filterColumn)
    ? filterColumn
    : (readableColumns[0] ?? '')

  // Giữ lựa chọn cột hỏi Nex chỉ nằm trong `readableColumns`.
  const effectiveAskColumns = useMemo(() => {
    if (!selectedAskColumns) return readableColumns
    return selectedAskColumns.filter((col) => readableSet.has(col))
  }, [selectedAskColumns, readableSet, readableColumns])

  const toggleAskColumn = (colName: string) => {
    if (!readableSet.has(colName)) return
    setSelectedAskColumns((prev) => {
      const current = prev ? prev.filter((c) => readableSet.has(c)) : [...readableColumns]
      if (current.includes(colName)) {
        return current.filter((c) => c !== colName)
      }
      return [...current, colName]
    })
  }

  const handleSort = (colName: string) => {
    if (sortFilterGloballyBlocked || !readableSet.has(colName)) return
    setOffset(0)
    setCursorHistory([null])
    setPageIndex(0)
    if (sortBy !== colName) {
      setSortBy(colName)
      setSortDir('asc')
    } else if (sortDir === 'asc') {
      setSortDir('desc')
    } else {
      setSortBy(undefined)
      setSortDir('asc')
    }
  }

  const handleApplyFilter = () => {
    if (sortFilterGloballyBlocked || !activeFilterCol || !readableSet.has(activeFilterCol)) return
    setOffset(0)
    setCursorHistory([null])
    setPageIndex(0)
    const trimmed = filterValue.trim()
    setAppliedFilter(trimmed ? { column: activeFilterCol, value: trimmed } : null)
  }

  const handleClearSortFilter = () => {
    setOffset(0)
    setCursorHistory([null])
    setPageIndex(0)
    setSortBy(undefined)
    setSortDir('asc')
    setFilterValue('')
    setAppliedFilter(null)
  }

  const handleSelectTable = (nextTable: string) => {
    setSelectedTable(nextTable)
    setOffset(0)
    setCursorHistory([null])
    setPageIndex(0)
    setSortBy(undefined)
    setSortDir('asc')
    setFilterColumn('')
    setFilterValue('')
    setAppliedFilter(null)
    setSelectedAskColumns(null)
  }

  const handleNextPage = () => {
    if (!result) return
    const nextCursor = result.next_page_cursor ?? result.continuation ?? null
    if (!nextCursor && result.rows.length < currentPageSize) return
    setCursorHistory((prev) => {
      const next = prev.slice(0, pageIndex + 1)
      next.push(nextCursor)
      return next
    })
    setPageIndex((prev) => prev + 1)
    setOffset((prev) => prev + Math.max(1, result.rows.length))
  }

  const handlePrevPage = () => {
    if (pageIndex === 0 && offset === 0) return
    setPageIndex((prev) => Math.max(0, prev - 1))
    setOffset((prev) => Math.max(0, prev - currentPageSize))
  }

  const handleAskNex = () => {
    if (!onAskNex || !result || effectiveAskColumns.length === 0) return
    const allowedSet = new Set(effectiveAskColumns.filter((c) => readableSet.has(c)))
    const projectedCols = [...allowedSet]
    const projectedRows = result.rows.slice(0, 20).map((row) => {
      const safeCells: Record<string, string | number | boolean | null> = {}
      for (const colName of projectedCols) {
        if (Object.hasOwn(row.cells, colName)) {
          safeCells[colName] = row.cells[colName] ?? null
        }
      }
      return {
        row_id: row.row_id,
        cells: safeCells
      }
    })
    onAskNex({
      viewId: 'sqlite-external-viewer',
      title: selectedTable ? `${file} · ${selectedTable}` : file,
      summary: tr('SQLite chỉ đọc (trusted_schema = OFF · query_only = ON) · {rows} hàng · {cols} cột được phép', {
        rows: result.match_count ?? result.rows.length,
        cols: projectedCols.length
      }),
      file,
      table: selectedTable,
      selectedColumns: projectedCols,
      rows: projectedRows,
      filters: {
        ...(selectedTable ? { table: selectedTable } : {}),
        ...(appliedFilter ? { filter: `${appliedFilter.column}=${appliedFilter.value}` } : {}),
        ...(sortBy ? { sort: `${sortBy}:${sortDir}` } : {})
      },
      entityIds: [file, ...(selectedTable ? [`${file}#${selectedTable}`] : [])],
      readOnly: true,
      trustedSchemaOff: true
    })
  }

  const rootRef = useRef<HTMLElement>(null)
  const filterInputRef = useRef<HTMLInputElement>(null)

  const hasBridge = Boolean(onInspectTabular ?? resolveBridge()?.inspectTabular)
  const hasPrev = pageIndex > 0 || offset > 0
  const nextCursor = result?.next_page_cursor ?? result?.continuation ?? null
  const hasNext = Boolean(nextCursor) || Boolean(result && result.rows.length >= currentPageSize && result.match_count !== null && result.match_count !== undefined && offset + result.rows.length < result.match_count)

  useViewShortcuts(rootRef, {
    enabled: active,
    scopeLabel: 'SqliteExternalViewer',
    onLocalSearch: () => {
      if (!sortFilterGloballyBlocked && readableColumns.length > 0) {
        filterInputRef.current?.focus()
        filterInputRef.current?.select()
      }
    },
    onPagePrev: hasPrev && !loading ? handlePrevPage : undefined,
    onPageNext: hasNext && !loading ? handleNextPage : undefined
  })

  const pageSizeOptions = useMemo(() => {
    const set = new Set<number>(PAGE_SIZE_OPTIONS)
    if (pageSizeProp > 0) set.add(pageSizeProp)
    return [...set].sort((a, b) => a - b)
  }, [pageSizeProp])

  const effectiveErrorText = loadError
    ? loadError
    : fetchError
      ? msgText(fetchError)
      : !hasBridge
        ? tr('Chưa kết nối kênh đọc SQLite ngoài qua Engine (/files/tabular).')
        : null

  return (
    <section
      ref={rootRef}
      tabIndex={-1}
      className={`code-viewer editor-tab sev-root${side ? ' editor-side' : ''}`}
      aria-label={tr('Trình xem SQLite ngoài chỉ đọc: {name}', { name: file })}
      style={active ? undefined : { display: 'none' }}
    >
      <style>{SQLITE_VIEWER_CSS}</style>

      <header className="sev-head">
        <div className="sev-head-title">
          <FileTypeIcon name={file} size={15} />
          <span className="sev-file-path" title={file}>{breakablePath(file)}</span>
          <span
            className="sev-readonly-badge"
            title={tr('Mở qua Engine Python với ?mode=ro, PRAGMA query_only = ON và PRAGMA trusted_schema = OFF')}
          >
            <Icon name="shield" size={12} />
            {tr('chỉ đọc (trusted_schema = OFF · query_only = ON)')}
          </span>
          {result?.snapshot_id && (
            <span className="sev-snapshot-pill" title={tr('Snapshot phân trang ổn định')}>
              {tr('Snapshot: {id}', { id: result.snapshot_id })}
            </span>
          )}
        </div>

        <div className="sev-head-actions">
          {loading && (
            <button type="button" className="sev-btn" onClick={handleCancelLoad}>
              {tr('Huỷ')}
            </button>
          )}
          <button
            type="button"
            className="sev-btn"
            disabled={loading || !hasBridge}
            onClick={runInspect}
          >
            <Icon name="refresh" size={13} />
            {tr('Tải lại')}
          </button>
          {onAskNex && (
            <button
              type="button"
              className="sev-btn is-primary"
              disabled={!result || effectiveAskColumns.length === 0 || Boolean(effectiveErrorText)}
              onClick={handleAskNex}
            >
              <Icon name="chat" size={13} />
              {tr('Hỏi Nex')}
            </button>
          )}
          {onClose && (
            <button type="button" className="sev-btn" aria-label={tr('Đóng')} onClick={onClose}>
              <Icon name="close" size={14} />
            </button>
          )}
        </div>
      </header>

      <div className="sev-toolbar" role="toolbar" aria-label={tr('Điều khiển bảng SQLite')}>
        <div className="sev-toolbar-group">
          <label className="sev-toolbar-group">
            <span>{tr('Bảng')}:</span>
            <select
              className="sev-control"
              aria-label={tr('Chọn bảng SQLite')}
              value={selectedTable}
              disabled={tableList.length === 0}
              onChange={(event) => handleSelectTable(event.target.value)}
            >
              {tableList.length === 0 ? (
                <option value="">{tr('— Chưa có bảng —')}</option>
              ) : (
                tableList.map((tableName) => (
                  <option key={`tbl-${tableName}`} value={tableName}>
                    {tableName}
                  </option>
                ))
              )}
            </select>
          </label>

          <button
            type="button"
            className="sev-btn"
            aria-expanded={schemaOpen}
            onClick={() => setSchemaOpen((prev) => !prev)}
          >
            {schemaOpen ? tr('Ẩn schema') : tr('Hiện schema')} ({columns.length})
          </button>
        </div>

        <div className="sev-toolbar-group">
          <select
            className="sev-control"
            aria-label={tr('Cột lọc SQLite')}
            value={activeFilterCol}
            disabled={sortFilterGloballyBlocked || readableColumns.length === 0}
            onChange={(event) => setFilterColumn(event.target.value)}
          >
            {columns.length === 0 ? (
              <option value="">{tr('— Cột —')}</option>
            ) : (
              columns.map((col) => {
                const blocked = !col.readable || !readableSet.has(col.name)
                return (
                  <option key={`fcol-${col.name}`} value={col.name} disabled={blocked}>
                    {blocked ? `${col.name} (${tr('bị khoá')})` : col.name}
                  </option>
                )
              })
            )}
          </select>
          <input
            ref={filterInputRef}
            type="search"
            className="sev-control"
            aria-label={tr('Giá trị lọc SQLite')}
            placeholder={sortFilterGloballyBlocked ? tr('Lọc bị chặn') : tr('Lọc chính xác…')}
            value={filterValue}
            disabled={sortFilterGloballyBlocked || readableColumns.length === 0}
            onChange={(event) => setFilterValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') handleApplyFilter()
            }}
          />
          <button
            type="button"
            className="sev-btn"
            disabled={sortFilterGloballyBlocked || !activeFilterCol}
            onClick={handleApplyFilter}
          >
            {tr('Lọc')}
          </button>
          {(appliedFilter !== null || sortBy !== undefined) && (
            <button type="button" className="sev-btn" onClick={handleClearSortFilter}>
              {tr('Xoá lọc')}
            </button>
          )}
        </div>

        <span className="sev-spacer" />

        <div className="sev-toolbar-group">
          <select
            className="sev-control"
            aria-label={tr('Số dòng mỗi trang SQLite')}
            value={currentPageSize}
            onChange={(event) => {
              setCurrentPageSize(Number(event.target.value))
              setOffset(0)
              setCursorHistory([null])
              setPageIndex(0)
            }}
          >
            {pageSizeOptions.map((size) => (
              <option key={`sps-${size}`} value={size}>
                {tr('{n} dòng', { n: formatNumber(size) })}
              </option>
            ))}
          </select>
          <button type="button" className="sev-btn" disabled={!hasPrev || loading} onClick={handlePrevPage}>
            {tr('Trang trước')}
          </button>
          <button type="button" className="sev-btn" disabled={!hasNext || loading} onClick={handleNextPage}>
            {tr('Trang sau')}
          </button>
        </div>
      </div>

      {effectiveErrorText && (
        <div role="alert" className="sev-alert">
          <span>{effectiveErrorText}</span>
          {hasBridge && (
            <button type="button" className="sev-btn" onClick={runInspect}>
              {tr('Thử lại')}
            </button>
          )}
        </div>
      )}

      {result?.error_code === 'column-evaluation' && (
        <div role="alert" className="sev-alert" data-testid="sev-column-evaluation-alert">
          <span>
            {tr('Lỗi column-evaluation: một số cột vượt trần byte hoặc không thể đánh giá an toàn; đã khoá sắp xếp và lọc.')}{' '}
            {readableColumns.length > 0
              ? tr('Cột đọc được (readableColumns): {cols}', { cols: readableColumns.join(', ') })
              : tr('Không có cột nào đủ điều kiện đọc.')}
          </span>
        </div>
      )}

      {result?.byte_truncated && (
        <p role="status" className="sev-warn" data-testid="sev-byte-truncated-banner">
          {tr('Dữ liệu bị cắt theo giới hạn byte (byte_truncated); thao tác sắp xếp và lọc đã bị chặn để bảo đảm tính đúng đắn.')}
        </p>
      )}

      {cancelledNotice && (
        <p role="status" className="sev-warn">
          {tr('Đã huỷ truy vấn đang chạy.')}
        </p>
      )}

      {schemaOpen && columns.length > 0 && (
        <section className="sev-schema-section" aria-label={tr('Schema bảng')}>
          <div className="sev-schema-head">
            <span>{tr('Schema ({count} cột · {readable} đọc được)', { count: columns.length, readable: readableColumns.length })}</span>
          </div>
          <div className="sev-schema-list">
            {columns.map((col) => {
              const isReadable = col.readable && readableSet.has(col.name)
              const checked = isReadable && effectiveAskColumns.includes(col.name)
              return (
                <label
                  key={`schema-${col.name}`}
                  className={`sev-schema-chip${isReadable ? '' : ' is-blocked'}`}
                  title={col.redacted_reason ?? (isReadable ? tr('Chọn cột gửi cho Nex') : tr('Cột bị hạn chế / không đọc được'))}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!isReadable}
                    aria-label={tr('Chọn cột {name} cho Nex', { name: col.name })}
                    onChange={() => toggleAskColumn(col.name)}
                  />
                  <span>{col.name}</span>
                  <span className="sev-schema-type">{col.data_type || 'TEXT'}</span>
                  {col.max_cell_bytes !== undefined && (
                    <span className="sev-schema-type">{formatNumber(col.max_cell_bytes)} B</span>
                  )}
                  {!isReadable && (
                    <span className="sev-redacted">{col.redacted_reason || tr('bị ẩn')}</span>
                  )}
                </label>
              )
            })}
          </div>
        </section>
      )}

      <div className="sev-table-wrap">
        {loading && !result ? (
          <p role="status" className="sev-state-box">{tr('Đang tải dữ liệu bảng qua Engine…')}</p>
        ) : !result ? (
          <p className="sev-state-box">
            {tableList.length === 0
              ? tr('Chưa có bảng nào được chọn hoặc tệp SQLite không có bảng đọc được.')
              : tr('Chọn một bảng để xem dữ liệu.')}
          </p>
        ) : columns.length === 0 ? (
          <p className="sev-state-box">{tr('Bảng không có cột đọc được.')}</p>
        ) : (
          <table className="sev-table" aria-label={selectedTable || file}>
            <thead>
              <tr>
                <th scope="col">#</th>
                {columns.map((col) => {
                  const isReadable = col.readable && readableSet.has(col.name)
                  const disabled = sortFilterGloballyBlocked || !isReadable
                  const dir = sortBy === col.name ? sortDir : undefined
                  return (
                    <th
                      key={`col-${col.name}`}
                      scope="col"
                      aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                      title={disabled ? tr('Sắp xếp bị chặn ({reason})', { reason: result.error_code ?? (result.byte_truncated ? 'byte_truncated' : 'restricted') }) : `${col.name} (${col.data_type})`}
                    >
                      <button
                        type="button"
                        className="sev-sort-btn"
                        disabled={disabled}
                        onClick={() => handleSort(col.name)}
                      >
                        <span>{col.name}</span>
                        <SortIconSvg dir={dir} />
                      </button>
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody>
              {result.rows.length === 0 ? (
                <tr>
                  <td colSpan={columns.length + 1} className="sev-state-box">
                    {tr('Không có hàng dữ liệu nào khớp.')}
                  </td>
                </tr>
              ) : (
                result.rows.map((row, rowIndex) => (
                  <tr key={row.row_id}>
                    <th scope="row">{offset + rowIndex + 1}</th>
                    {columns.map((col) => {
                      const isReadable = col.readable && readableSet.has(col.name)
                      if (!isReadable) {
                        return (
                          <td key={`cell-${row.row_id}-${col.name}`} data-redacted="true">
                            <span className="sev-redacted">{tr('Đã ẩn')}</span>
                          </td>
                        )
                      }
                      const rawValue = Object.hasOwn(row.cells, col.name) ? row.cells[col.name] : null
                      const isNull = rawValue === null || rawValue === undefined
                      const byteLen = result.cell_byte_lengths?.[col.name]?.[rowIndex]
                      const isCellTruncated = Boolean(
                        byteLen !== undefined &&
                        col.max_cell_bytes !== undefined &&
                        byteLen > col.max_cell_bytes
                      )
                      return (
                        <td
                          key={`cell-${row.row_id}-${col.name}`}
                          title={formatCellText(rawValue)}
                          data-byte-truncated={isCellTruncated ? 'true' : undefined}
                        >
                          {isNull ? (
                            <span className="sev-null">NULL</span>
                          ) : (
                            <span>{formatCellText(rawValue)}</span>
                          )}
                          {isCellTruncated && (
                            <span className="sev-trunc-badge">
                              byte_truncated ({formatNumber(byteLen ?? 0)} B)
                            </span>
                          )}
                        </td>
                      )
                    })}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}
      </div>

      <footer className="sev-footer">
        <span>
          {result
            ? tr('Hiển thị {shown} hàng · Tổng khớp: {match}', {
                shown: formatNumber(result.rows.length),
                match: result.match_count !== null && result.match_count !== undefined
                  ? formatNumber(result.match_count)
                  : '?'
              })
            : tr('Sẵn sàng')}
        </span>
        <span>
          {nextCursor ? tr('Con trỏ tiếp: {cursor}', { cursor: nextCursor }) : tr('Cuối tập kết quả')}
        </span>
      </footer>
    </section>
  )
}
