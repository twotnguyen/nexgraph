import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  DbCrudGroup,
  DbDfdLevel,
  DbDiagnostic,
  DbExportFormat,
  DbExportResult,
  DbRelation,
  DbSchemaGraph,
  DbTable
} from '@nexgraph/contracts/db-types'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { useLocale } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { useTheme } from '../../shared/lib/useTheme'
import { CanvasState } from '../../shared/ui/CanvasState'
import { ErrorBoundary } from '../../shared/ui/ErrorBoundary'
import { Icon } from '../../shared/ui/icons'
import { DbModeBar, modePanelId, modeTabId } from './DbModeBar'
import { DbTableInspector, type DbInspectorTab } from './DbTableInspector'
import { DB_MODES, DEFAULT_DB_MODE, readStoredMode, storeMode, type DbModeId } from './dbModes'
import { PhysicalErdMode } from './modes/PhysicalErdMode'
import './database.css'

// Các chế độ ngoài ERD vật lý tải lười: người chỉ xem ERD vật lý không phải nạp mã của chúng.
const UmlClassMode = lazy(() => import('./modes/UmlClassMode').then((m) => ({ default: m.UmlClassMode })))
const StatsMode = lazy(() => import('./modes/StatsMode').then((m) => ({ default: m.StatsMode })))
const ConceptualErdMode = lazy(() => import('./modes/ConceptualErdMode').then((m) => ({ default: m.ConceptualErdMode })))
const RelationalSchemaMode = lazy(() => import('./modes/RelationalSchemaMode').then((m) => ({ default: m.RelationalSchemaMode })))
const DataDictionaryMode = lazy(() => import('./modes/DataDictionaryMode').then((m) => ({ default: m.DataDictionaryMode })))
const DependencyMode = lazy(() => import('./modes/DependencyMode').then((m) => ({ default: m.DependencyMode })))
const CascadeTreeMode = lazy(() => import('./modes/CascadeTreeMode').then((m) => ({ default: m.CascadeTreeMode })))
const CrudMatrixMode = lazy(() => import('./modes/CrudMatrixMode').then((m) => ({ default: m.CrudMatrixMode })))
const AccessFlowMode = lazy(() => import('./modes/AccessFlowMode').then((m) => ({ default: m.AccessFlowMode })))
const DfdMode = lazy(() => import('./modes/DfdMode').then((m) => ({ default: m.DfdMode })))

export interface DatabaseViewProps {
  projectId: string
  revision?: number
  onOpenCode: (file: string, line?: number, lineEnd?: number) => void
  onOpenNode: (nodeId: string) => void
}

const PAPER_STORAGE_KEY = 'nexgraph.db.paperMode'
const outdatedDismissKey = (projectId: string) => `nexgraph.db.outdatedDismissed.${projectId}`

function readOutdatedDismissed(projectId: string): boolean {
  try {
    return sessionStorage.getItem(outdatedDismissKey(projectId)) === '1'
  } catch {
    return false
  }
}
/** Thời gian thông báo xuất (thành công hoặc thông tin) tự tắt; thông báo lỗi không tự tắt. */
const TOAST_TIMEOUT_MS = 10_000

const SUPPORTED_SOURCES = [
  'SQL DDL / Migrations',
  'Prisma',
  'Drizzle',
  'TypeORM',
  'Sequelize / Knex',
  'Mongoose',
  'SQLAlchemy',
  'Django / Alembic',
  'EF Core',
  'Drift / sqflite',
  'SQLite',
  'PostgreSQL'
]

const SEVERITY_RANK: Record<DbDiagnostic['severity'], number> = {
  error: 3,
  warning: 2,
  info: 1
}

function readPaperPref(): boolean {
  try {
    return localStorage.getItem(PAPER_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function matchesSearch(table: DbTable, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  if (table.full_name.toLowerCase().includes(q)) return true
  if (table.name.toLowerCase().includes(q)) return true
  if (table.schema.toLowerCase().includes(q)) return true
  return table.columns.some(
    (col) => col.name.toLowerCase().includes(q) || col.data_type.toLowerCase().includes(q)
  )
}

/**
 * Thẻ Cơ sở dữ liệu (ERD Canvas theo chuẩn `diagram-design` + DB ↔ Code Inspector + Chẩn đoán & Xuất offline).
 */
export function DatabaseView({ projectId, revision = 0, onOpenCode, onOpenNode }: DatabaseViewProps) {
  const theme = useTheme()
  const locale = useLocale()
  const [schema, setSchema] = useState<DbSchemaGraph | null>(null)
  const [diagnostics, setDiagnostics] = useState<DbDiagnostic[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [mode, setMode] = useState<DbModeId>(() => readStoredMode(projectId, DB_MODES, DEFAULT_DB_MODE))

  const [query, setQuery] = useState('')
  const [schemaFilter, setSchemaFilter] = useState<string | null>(null)
  const [paperMode, setPaperMode] = useState<boolean>(readPaperPref)
  const [expandedTables, setExpandedTables] = useState<Set<string>>(() => new Set())

  const [selectedTableId, setSelectedTableId] = useState<string | null>(null)
  const [selectedRelationId, setSelectedRelationId] = useState<string | null>(null)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [inspectorTab, setInspectorTab] = useState<DbInspectorTab>('columns')
  const [fitSeq, setFitSeq] = useState(0)
  // "Vừa đọc được": phóng tới mức chữ đọc được rồi đưa bảng đang chọn vào giữa khung (khác "Vừa khung" là nhìn cả sơ đồ).
  const [readableSeq, setReadableSeq] = useState(0)
  // Nhóm hàng của Ma trận CRUD nằm ở vỏ vì lệnh xuất CSV (ở menu Xuất) phải xuất đúng cách gộp đang xem.
  const [crudGroup, setCrudGroup] = useState<DbCrudGroup>('file')
  // Luồng và chế độ gọn/đủ của Luồng truy cập dữ liệu cũng nằm ở vỏ: lệnh xuất Mermaid sequence phải xuất đúng sơ đồ đang xem.
  const [flowId, setFlowId] = useState<number | null>(null)
  const [flowFull, setFlowFull] = useState(false)
  // DFD nhiều cấp: mức đang xem và (ở mức 2) tiến trình mức 1 đang chia nhỏ. Nằm ở vỏ để menu Xuất biết đang xuất mức nào.
  const [dfdNav, setDfdNav] = useState<{ project: string; level: DbDfdLevel; processId: string | null }>({
    project: projectId,
    level: 1,
    processId: null
  })
  // Lựa chọn của dự án khác không áp dụng cho dự án đang mở. Tính ngay khi vẽ (không đợi effect) để không kịp xin sơ đồ mức 2 của
  // một tiến trình không tồn tại ở dự án mới.
  const dfdLevel: DbDfdLevel = dfdNav.project === projectId ? dfdNav.level : 1
  const dfdProcessId = dfdNav.project === projectId ? dfdNav.processId : null

  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportToast, setExportToast] = useState<
    | { kind: 'ok'; result: DbExportResult }
    | { kind: 'info'; message: Message }
    | { kind: 'error'; message: Message }
    | null
  >(null)

  // Thông báo xuất tự tắt sau 10 giây (lỗi thì giữ cho tới khi bấm ×); rê chuột hay đưa tiêu điểm vào thì tạm dừng
  // để người dùng kịp bấm "Mở thư mục" hay "Sao chép nội dung".
  const [toastPaused, setToastPaused] = useState(false)
  useEffect(() => {
    if (!exportToast) {
      setToastPaused(false)
      return
    }
    if (exportToast.kind === 'error' || toastPaused) return
    const timer = window.setTimeout(() => setExportToast(null), TOAST_TIMEOUT_MS)
    return () => window.clearTimeout(timer)
  }, [exportToast, toastPaused])

  const [reindexing, setReindexing] = useState(false)
  const [reindexError, setReindexError] = useState<Message | null>(null)
  // Dải "chỉ mục cũ" tắt theo phiên và theo dự án; mở lại app thì nhắc lại.
  const [dismissedFor, setDismissedFor] = useState<string | null>(null)
  const exportWrapRef = useRef<HTMLDivElement>(null)

  // Mỗi dự án nhớ chế độ riêng; đổi dự án thì đọc lại.
  useEffect(() => {
    setMode(readStoredMode(projectId, DB_MODES, DEFAULT_DB_MODE))
    // Luồng đang xem thuộc về dự án cũ: bỏ để dự án mới không xin sơ đồ của một mã luồng không tồn tại.
    setFlowId(null)
    setFlowFull(false)
  }, [projectId])

  const handleDfdLevelChange = useCallback(
    (level: DbDfdLevel, processId?: string) => setDfdNav({ project: projectId, level, processId: level === 2 ? (processId ?? null) : null }),
    [projectId]
  )

  // Tải lược đồ DB và danh sách chẩn đoán mỗi khi đổi dự án hoặc đồ thị cập nhật.
  useEffect(() => {
    void revision
    void reloadSeq
    let alive = true
    setLoading(true)
    setError(null)
    setSelectedTableId(null)
    setSelectedRelationId(null)
    setInspectorOpen(false)
    setSchemaFilter(null)
    Promise.all([
      window.nexgraph.database.schema(projectId),
      window.nexgraph.database.diagnostics(projectId).catch(() => [] as DbDiagnostic[])
    ])
      .then(([schemaData, diagData]) => {
        if (!alive) return
        setSchema(schemaData)
        setDiagnostics(diagData)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setError(errorMsg(err))
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, revision, reloadSeq])

  // Theo dõi job reindex 1-click khi ở trạng thái `needs_reindex` / `empty`.
  useEffect(() => {
    if (!reindexing) return
    return window.nexgraph.index.onEvent((event) => {
      if (event.project_id !== projectId) return
      if (event.type === 'graph_updated') {
        setReindexing(false)
        setReloadSeq((n) => n + 1)
      } else if (event.type === 'job_progress') {
        if (event.state === 'done') {
          setReindexing(false)
          setReloadSeq((n) => n + 1)
        } else if (event.state === 'error' || event.state === 'cancelled') {
          setReindexing(false)
          setReindexError(msg('Lập chỉ mục lại chưa hoàn tất. Hãy thử lại.'))
        }
      }
    })
  }, [projectId, reindexing])

  // Đóng menu Xuất khi click ra ngoài hoặc nhấn Escape.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (exportMenuOpen) setExportMenuOpen(false)
        else if (inspectorOpen) {
          setInspectorOpen(false)
          setSelectedTableId(null)
          setSelectedRelationId(null)
        }
      }
    }
    const onClickOutside = (event: MouseEvent) => {
      if (exportMenuOpen && exportWrapRef.current && !exportWrapRef.current.contains(event.target as globalThis.Node)) {
        setExportMenuOpen(false)
      }
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onClickOutside)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onClickOutside)
    }
  }, [exportMenuOpen, inspectorOpen])

  const togglePaperMode = () => {
    setPaperMode((prev) => {
      const next = !prev
      try {
        localStorage.setItem(PAPER_STORAGE_KEY, next ? '1' : '0')
      } catch {
        /* bỏ qua lỗi storage */
      }
      return next
    })
  }

  const dismissOutdated = () => {
    setDismissedFor(projectId)
    try {
      sessionStorage.setItem(outdatedDismissKey(projectId), '1')
    } catch {
      /* bỏ qua lỗi storage */
    }
  }

  const triggerReindex = async () => {
    if (reindexing) return
    setReindexing(true)
    setReindexError(null)
    try {
      await window.nexgraph.index.start(projectId, { force: true })
    } catch (err: unknown) {
      setReindexing(false)
      setReindexError(errorMsg(err))
    }
  }

  const tablesById = useMemo(() => {
    const map = new Map<string, DbTable>()
    for (const t of schema?.tables ?? []) map.set(t.id, t)
    return map
  }, [schema])

  const filteredTables = useMemo(() => {
    if (!schema) return []
    return schema.tables.filter((table) => {
      if (schemaFilter && table.schema !== schemaFilter) return false
      return matchesSearch(table, query)
    })
  }, [schema, schemaFilter, query])

  const filteredRelations = useMemo(() => {
    if (!schema) return []
    const visibleIds = new Set(filteredTables.map((t) => t.id))
    return schema.relations.filter((rel) => visibleIds.has(rel.source_table_id) && visibleIds.has(rel.target_table_id))
  }, [schema, filteredTables])

  const visibleTableIds = useMemo(() => new Set(filteredTables.map((t) => t.id)), [filteredTables])

  const diagnosticsByTable = useMemo(() => {
    const map = new Map<string, { count: number; severity: DbDiagnostic['severity'] }>()
    for (const diag of diagnostics) {
      const cur = map.get(diag.table_id)
      if (!cur) {
        map.set(diag.table_id, { count: 1, severity: diag.severity })
      } else {
        const severity = SEVERITY_RANK[diag.severity] > SEVERITY_RANK[cur.severity] ? diag.severity : cur.severity
        map.set(diag.table_id, { count: cur.count + 1, severity })
      }
    }
    return map
  }, [diagnostics])

  const handleToggleExpand = useCallback((tableId: string) => {
    setExpandedTables((prev) => {
      const next = new Set(prev)
      if (next.has(tableId)) next.delete(tableId)
      else next.add(tableId)
      return next
    })
  }, [])

  const handleSelectSchema = useCallback((targetSchema: string) => {
    setSchemaFilter((cur) => (cur === targetSchema ? null : targetSchema))
  }, [])

  const selectedTable = selectedTableId ? (tablesById.get(selectedTableId) ?? null) : null
  const selectedRelation: DbRelation | null =
    selectedRelationId && schema ? (schema.relations.find((r) => r.id === selectedRelationId) ?? null) : null

  const handleSelectTable = useCallback((tableId: string) => {
    setSelectedTableId(tableId)
    setSelectedRelationId(null)
    setInspectorOpen(true)
    setInspectorTab('columns')
  }, [])

  const handleSelectRelation = useCallback((relation: DbRelation) => {
    setSelectedRelationId(relation.id)
    setSelectedTableId(relation.source_table_id)
    setInspectorOpen(true)
    setInspectorTab('columns')
  }, [])

  const handleClearSelection = useCallback(() => {
    setSelectedTableId(null)
    setSelectedRelationId(null)
    setInspectorOpen(false)
  }, [])

  const handleResetFilters = useCallback(() => {
    setQuery('')
    setSchemaFilter(null)
  }, [])

  // Lỗi dựng bố cục ELK đưa cả thẻ về trạng thái lỗi có nút thử lại, như trước khi tách chế độ.
  const handleLayoutError = useCallback((err: unknown) => setError(errorMsg(err)), [])

  const handleSelectMode = useCallback(
    (next: DbModeId) => {
      setMode(next)
      storeMode(projectId, next)
    },
    [projectId]
  )

  // Từ góc nhìn khác nhảy sang ERD vật lý với đúng bảng đó đang được chọn (Inspector mở sẵn).
  const handleOpenPhysical = useCallback(
    (tableId: string) => {
      handleSelectTable(tableId)
      handleSelectMode('physical')
    },
    [handleSelectTable, handleSelectMode]
  )

  const handleSelectTableFromInspector = (tableId: string) => {
    setSelectedTableId(tableId)
    setSelectedRelationId(null)
    setInspectorOpen(true)
  }

  const handleExport = async (format: DbExportFormat) => {
    setExportMenuOpen(false)
    if (exporting) return
    setExporting(true)
    setExportToast(null)
    try {
      const exportTheme = paperMode ? 'light' : theme
      const result = await window.nexgraph.database.export(projectId, {
        format,
        theme: exportTheme,
        lang: locale,
        ...(format === 'csv' ? { group: crudGroup } : {}),
        ...(format === 'mermaid-seq' && flowId !== null ? { flow_id: flowId, full: flowFull } : {}),
        // Mức 2 không có tiến trình cha thì giao diện đang vẽ mức 1, nên xuất mức 1 (không gửi gì).
        ...(format === 'mermaid-dfd' && dfdLevel === 0 ? { dfd_level: 0 as const } : {}),
        ...(format === 'mermaid-dfd' && dfdLevel === 2 && dfdProcessId ? { dfd_level: 2 as const, process_id: dfdProcessId } : {})
      })
      setExportToast({ kind: 'ok', result })
    } catch (err: unknown) {
      setExportToast({ kind: 'error', message: errorMsg(err) })
    } finally {
      setExporting(false)
    }
  }

  const handlePickExportDir = async () => {
    setExportMenuOpen(false)
    try {
      const picked = await window.nexgraph.exporter.pickDir(projectId)
      if (picked) {
        setExportToast({ kind: 'info', message: msg('Đã chọn thư mục xuất: {path}', { path: picked }) })
      }
    } catch (err: unknown) {
      setExportToast({ kind: 'error', message: errorMsg(err) })
    }
  }

  const handleRevealExport = (filePath: string) => {
    void window.nexgraph.exporter.reveal(projectId, filePath).catch((err: unknown) => {
      setExportToast({ kind: 'error', message: errorMsg(err) })
    })
  }

  const handleCopyExport = (content: string) => {
    void navigator.clipboard?.writeText(content).then(
      () => setExportToast({ kind: 'info', message: msg('Đã sao chép nội dung xuất vào clipboard.') }),
      (err: unknown) => setExportToast({ kind: 'error', message: errorMsg(err) })
    )
  }

  const schemaCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const table of schema?.tables ?? []) {
      const s = table.schema || 'public'
      counts.set(s, (counts.get(s) ?? 0) + 1)
    }
    return counts
  }, [schema])

  const hasErrorDiag = diagnostics.some((d) => d.severity === 'error')
  const hasWarnDiag = diagnostics.some((d) => d.severity === 'warning')
  const diagBtnClass = hasErrorDiag ? ' is-diag-error' : hasWarnDiag ? ' is-diag-alert' : ''

  if (loading) {
    return (
      <div className="db-view" aria-busy="true">
        <CanvasState kind="loading" message={tr('Đang tải lược đồ cơ sở dữ liệu…')} />
      </div>
    )
  }

  if (error) {
    return (
      <div className="db-view">
        <CanvasState kind="error" message={msgText(error)} onRetry={() => setReloadSeq((n) => n + 1)} />
      </div>
    )
  }

  if (schema?.status === 'needs_reindex') {
    return (
      <div className="db-view">
        <section className="db-zero-state" aria-label={tr('Cần lập chỉ mục lại lược đồ cơ sở dữ liệu')}>
          <div className="db-zero-card">
            <div className="db-zero-head">
              <span className="db-zero-icon">
                <Icon name="database" size={20} />
              </span>
              <h2>{tr('Cần lập chỉ mục lại để phân tích Database Schema')}</h2>
            </div>
            <p>
              {tr('Dự án có chứa tệp định nghĩa cơ sở dữ liệu (SQL, Prisma hoặc ORM), nhưng đồ thị hiện tại được dựng trước khi bật bộ phân tích lược đồ DB.')}
            </p>
            {reindexError && (
              <p role="alert" className="inline-message error">
                {msgText(reindexError)}
              </p>
            )}
            <div className="db-zero-actions">
              <button
                type="button"
                className="db-primary-btn"
                disabled={reindexing}
                onClick={() => void triggerReindex()}
              >
                <Icon name="refresh" size={14} />
                <span>
                  {reindexing
                    ? tr('Đang lập chỉ mục lại…')
                    : tr('Index lại để phân tích Database Schema')}
                </span>
              </button>
            </div>
          </div>
        </section>
      </div>
    )
  }

  if (!schema || schema.status === 'empty' || schema.tables.length === 0) {
    return (
      <div className="db-view">
        <section className="db-zero-state" aria-label={tr('Chưa phát hiện lược đồ cơ sở dữ liệu')}>
          <div className="db-zero-card">
            <div className="db-zero-head">
              <span className="db-zero-icon">
                <Icon name="database" size={20} />
              </span>
              <h2>{tr('Chưa phát hiện bảng cơ sở dữ liệu trong dự án')}</h2>
            </div>
            <p>
              {tr('NexGraph tự động trích xuất lược đồ ERD, khoá ngoại ON DELETE và truy vết DB ↔ Code từ các nguồn sau:')}
            </p>
            <div className="db-source-tags">
              {SUPPORTED_SOURCES.map((label) => (
                <span key={label} className="db-source-tag">
                  {label}
                </span>
              ))}
            </div>
            {reindexError && (
              <p role="alert" className="inline-message error">
                {msgText(reindexError)}
              </p>
            )}
            <div className="db-zero-actions">
              <button
                type="button"
                className="db-tool-btn"
                disabled={reindexing}
                onClick={() => void triggerReindex()}
              >
                <Icon name="refresh" size={14} />
                <span>{reindexing ? tr('Đang lập chỉ mục lại…') : tr('Quét lại dự án')}</span>
              </button>
            </div>
          </div>
        </section>
      </div>
    )
  }

  // Thanh chế độ chỉ hiện từ hai chế độ trở lên; khi đó vùng nội dung là tabpanel của tab đang chọn.
  const modeIdBase = `db-mode-${projectId}`
  const modePanelProps =
    DB_MODES.length > 1
      ? { id: modePanelId(modeIdBase), role: 'tabpanel', 'aria-labelledby': modeTabId(modeIdBase, mode) }
      : {}

  const activeMode = DB_MODES.find((m) => m.id === mode)
  // Chế độ tài liệu (Lược đồ quan hệ, Từ điển) không vẽ canvas nên không có Diagram Paper, Vừa khung và xuất sơ đồ.
  const isCanvasMode = activeMode?.canvas ?? true
  // Bốn định dạng sơ đồ (HTML, SVG, Mermaid, SQL) xuất ERD vật lý; ở góc nhìn khác chỉ cho xuất tài liệu để không xuất nhầm.
  const exportsPhysicalDiagram = mode === 'physical'
  const refreshKey = `${revision}:${reloadSeq}`

  const showOutdated = schema.analyzer?.outdated === true && dismissedFor !== projectId && !readOutdatedDismissed(projectId)

  const exportedFile = exportToast?.kind === 'ok' ? (exportToast.result.path || exportToast.result.files?.[0] || '') : ''

  return (
    <div className={`db-view${paperMode ? ' db-paper-mode' : ''}`} data-paper-mode={paperMode ? 'true' : undefined}>
      <DbModeBar idBase={modeIdBase} modes={DB_MODES} active={mode} onSelect={handleSelectMode} />
      <header className="db-toolbar" role="toolbar" aria-label={tr('Công cụ sơ đồ cơ sở dữ liệu')}>
        <div className="db-toolbar-left">
          <div className="db-search-wrap">
            <span className="db-search-icon">
              <Icon name="search" size={13} />
            </span>
            <input
              type="search"
              className="db-search-input"
              aria-label={tr('Tìm bảng hoặc cột')}
              placeholder={tr('Tìm bảng hoặc cột…')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query && (
              <button
                type="button"
                className="db-search-clear"
                aria-label={tr('Xoá từ khoá tìm kiếm')}
                onClick={() => setQuery('')}
              >
                ×
              </button>
            )}
          </div>

          {schema.schemas.length > 0 && (
            <div className="db-schema-pills" role="group" aria-label={tr('Lọc theo schema')}>
              <button
                type="button"
                className="db-pill-btn"
                aria-pressed={schemaFilter === null}
                onClick={() => setSchemaFilter(null)}
              >
                {tr('Tất cả')} ({schema.tables.length})
              </button>
              {schema.schemas.map((s) => (
                <button
                  key={s}
                  type="button"
                  className="db-pill-btn"
                  aria-pressed={schemaFilter === s}
                  onClick={() => handleSelectSchema(s)}
                >
                  {s} ({schemaCounts.get(s) ?? 0})
                </button>
              ))}
            </div>
          )}

          <span className="db-stats-summary">
            {tr('{tables} bảng · {fks} FK · {cascades} CASCADE', {
              tables: schema.tables.length,
              fks: schema.stats.foreign_keys,
              cascades: schema.stats.cascade_edges
            })}
          </span>
        </div>

        <div className="db-toolbar-right">
          {isCanvasMode && (
            <button
              type="button"
              className="db-tool-btn"
              aria-pressed={paperMode}
              title={tr('Chuyển sang nền sáng sắc nét kiểu ấn phẩm (Diagram Paper)')}
              onClick={togglePaperMode}
            >
              <Icon name="sun" size={14} />
              <span>{tr('Nền giấy')}</span>
            </button>
          )}

          <button
            type="button"
            className={`db-tool-btn${diagBtnClass}`}
            aria-pressed={inspectorOpen && inspectorTab === 'diagnostics'}
            onClick={() => {
              if (inspectorOpen && inspectorTab === 'diagnostics') {
                setInspectorOpen(false)
              } else {
                setInspectorOpen(true)
                setInspectorTab('diagnostics')
              }
            }}
          >
            <Icon name="info" size={14} />
            <span>{tr('Chẩn đoán')}</span>
            <span className="db-diag-badge">{diagnostics.length}</span>
          </button>

          {isCanvasMode && (
            <button
              type="button"
              className="db-tool-btn"
              title={tr('Vừa khung xem')}
              onClick={() => setFitSeq((n) => n + 1)}
            >
              {tr('Vừa khung')}
            </button>
          )}
          {isCanvasMode && (
            <button
              type="button"
              className="db-tool-btn"
              title={tr('Phóng tới mức chữ đọc được và đưa bảng đang chọn (hoặc bảng nhiều quan hệ nhất) vào giữa khung')}
              onClick={() => setReadableSeq((n) => n + 1)}
            >
              {tr('Vừa đọc được')}
            </button>
          )}

          <div className="db-export-wrap" ref={exportWrapRef}>
            <button
              type="button"
              className="db-tool-btn"
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              disabled={exporting}
              onClick={() => setExportMenuOpen((open) => !open)}
            >
              <Icon name="export" size={14} />
              <span>{exporting ? tr('Đang xuất…') : exportsPhysicalDiagram ? tr('Xuất sơ đồ') : tr('Xuất tài liệu')}</span>
            </button>
            {exportMenuOpen && (
              <div className="db-export-menu" role="menu" aria-label={tr('Định dạng xuất sơ đồ DB')}>
                {exportsPhysicalDiagram && (
                  <>
                    <button type="button" role="menuitem" className="db-export-item" onClick={() => void handleExport('html')}>
                      <span>{tr('HTML độc lập (offline)')}</span>
                      <span className="db-export-item-ext">.html</span>
                    </button>
                    <button type="button" role="menuitem" className="db-export-item" onClick={() => void handleExport('svg')}>
                      <span>{tr('SVG vector (offline)')}</span>
                      <span className="db-export-item-ext">.svg</span>
                    </button>
                    <button type="button" role="menuitem" className="db-export-item" onClick={() => void handleExport('mermaid')}>
                      <span>Mermaid erDiagram</span>
                      <span className="db-export-item-ext">.mmd</span>
                    </button>
                    <button type="button" role="menuitem" className="db-export-item" onClick={() => void handleExport('sql')}>
                      <span>SQL DDL</span>
                      <span className="db-export-item-ext">.sql</span>
                    </button>
                  </>
                )}
                {mode === 'crud' && (
                  <button type="button" role="menuitem" className="db-export-item" onClick={() => void handleExport('csv')}>
                    <span>{tr('Ma trận CRUD (bảng tính)')}</span>
                    <span className="db-export-item-ext">.csv</span>
                  </button>
                )}
                {mode === 'flows' && (
                  <button
                    type="button"
                    role="menuitem"
                    className="db-export-item"
                    disabled={flowId === null}
                    onClick={() => void handleExport('mermaid-seq')}
                  >
                    <span>{tr('Mermaid sequenceDiagram (luồng đang xem)')}</span>
                    <span className="db-export-item-ext">.mmd</span>
                  </button>
                )}
                {mode === 'dfd' && (
                  <button type="button" role="menuitem" className="db-export-item" onClick={() => void handleExport('mermaid-dfd')}>
                    <span>{tr('Mermaid DFD (flowchart, mức đang xem)')}</span>
                    <span className="db-export-item-ext">.mmd</span>
                  </button>
                )}
                <button type="button" role="menuitem" className="db-export-item" onClick={() => void handleExport('markdown')}>
                  <span>{tr('Tài liệu Markdown (lược đồ quan hệ + từ điển)')}</span>
                  <span className="db-export-item-ext">.md</span>
                </button>
                <button type="button" role="menuitem" className="db-export-item" onClick={() => void handleExport('docx')}>
                  <span>{tr('Tài liệu Word (kèm chẩn đoán)')}</span>
                  <span className="db-export-item-ext">.docx</span>
                </button>
                <div className="db-export-sep" role="separator" />
                <button type="button" role="menuitem" className="db-export-item" onClick={() => void handlePickExportDir()}>
                  <span>{tr('Chọn thư mục xuất…')}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {showOutdated && (
        <div className="db-outdated" role="status">
          <span className="db-outdated-text">
            {reindexError
              ? msgText(reindexError)
              : tr('Lược đồ này được dựng bằng bộ phân tích cũ nên có thể thiếu hoặc sai. Lập chỉ mục lại để cập nhật.')}
          </span>
          <button type="button" className="db-tool-btn" disabled={reindexing} onClick={() => void triggerReindex()}>
            <Icon name="refresh" size={14} />
            <span>{reindexing ? tr('Đang lập chỉ mục lại…') : tr('Lập chỉ mục lại')}</span>
          </button>
          <button type="button" className="db-inspector-close" aria-label={tr('Ẩn thông báo')} onClick={dismissOutdated}>
            ×
          </button>
        </div>
      )}

      {exportToast && (
        <div
          className={`db-toast${exportToast.kind === 'error' ? ' is-error' : ''}`}
          role={exportToast.kind === 'error' ? 'alert' : 'status'}
          onMouseEnter={() => setToastPaused(true)}
          onMouseLeave={() => setToastPaused(false)}
          onFocus={() => setToastPaused(true)}
          onBlur={() => setToastPaused(false)}
        >
          <div className="db-toast-body">
            {exportToast.kind === 'ok' ? (
              <>
                <strong>
                  {exportToast.result.format === 'markdown'
                    ? tr('Đã xuất tài liệu Markdown')
                    : exportToast.result.format === 'docx'
                      ? tr('Đã xuất tài liệu Word')
                    : exportToast.result.format === 'csv'
                      ? tr('Đã xuất ma trận CRUD (CSV)')
                      : exportToast.result.format === 'mermaid-seq'
                        ? tr('Đã xuất sơ đồ tuần tự (Mermaid)')
                        : exportToast.result.format === 'mermaid-dfd'
                          ? tr('Đã xuất DFD (Mermaid)')
                          : tr('Đã xuất sơ đồ {format}', { format: exportToast.result.format.toUpperCase() })}
                </strong>
                {exportedFile && (
                  <span className="db-toast-path" title={exportedFile}>
                    {exportedFile}
                  </span>
                )}
              </>
            ) : (
              <span>{msgText(exportToast.message)}</span>
            )}
          </div>
          {exportToast.kind === 'ok' && exportedFile && (
            <button
              type="button"
              className="db-toast-action"
              onClick={() => handleRevealExport(exportedFile)}
            >
              {tr('Mở thư mục')}
            </button>
          )}
          {exportToast.kind === 'ok' && exportToast.result.content && (
            <button
              type="button"
              className="db-toast-action"
              onClick={() => handleCopyExport(exportToast.result.content as string)}
            >
              {tr('Sao chép nội dung')}
            </button>
          )}
          <button
            type="button"
            className="db-inspector-close"
            aria-label={tr('Đóng thông báo')}
            onClick={() => setExportToast(null)}
          >
            ×
          </button>
        </div>
      )}

      <div className="db-body" {...modePanelProps}>
        {mode === 'physical' && (
          <PhysicalErdMode
            tables={filteredTables}
            relations={filteredRelations}
            expandedTables={expandedTables}
            onToggleExpand={handleToggleExpand}
            diagnosticsByTable={diagnosticsByTable}
            selectedTableId={selectedTableId}
            selectedRelationId={selectedRelationId}
            schemaFilter={schemaFilter}
            paperMode={paperMode}
            theme={theme}
            fitSeq={fitSeq}
            readableSeq={readableSeq}
            onSelectTable={handleSelectTable}
            onSelectRelation={handleSelectRelation}
            onClearSelection={handleClearSelection}
            onSelectSchema={handleSelectSchema}
            onResetFilters={handleResetFilters}
            onLayoutError={handleLayoutError}
          />
        )}

        {mode !== 'physical' && (
          <ErrorBoundary name="db-mode" resetKey={`${projectId}:${mode}`}>
            <Suspense fallback={<CanvasState kind="loading" message={tr('Đang tải góc nhìn…')} />}>
              {mode === 'conceptual' && (
                <ConceptualErdMode
                  projectId={projectId}
                  refreshKey={refreshKey}
                  schemaFilter={schemaFilter}
                  query={query}
                  selectedTableId={selectedTableId}
                  paperMode={paperMode}
                  theme={theme}
                  fitSeq={fitSeq}
                  readableSeq={readableSeq}
                  onSelectTable={handleSelectTable}
                  onClearSelection={handleClearSelection}
                  onResetFilters={handleResetFilters}
                />
              )}
              {mode === 'uml' && (
                <UmlClassMode
                  projectId={projectId}
                  refreshKey={refreshKey}
                  schemaFilter={schemaFilter}
                  query={query}
                  selectedTableId={selectedTableId}
                  tablesById={tablesById}
                  paperMode={paperMode}
                  theme={theme}
                  fitSeq={fitSeq}
                  readableSeq={readableSeq}
                  onSelectTable={handleSelectTable}
                  onClearSelection={handleClearSelection}
                  onResetFilters={handleResetFilters}
                />
              )}
              {mode === 'dependency' && (
                <DependencyMode
                  projectId={projectId}
                  refreshKey={refreshKey}
                  schemaFilter={schemaFilter}
                  query={query}
                  selectedTableId={selectedTableId}
                  paperMode={paperMode}
                  theme={theme}
                  fitSeq={fitSeq}
                  readableSeq={readableSeq}
                  onSelectTable={handleSelectTable}
                  onOpenPhysical={handleOpenPhysical}
                  onClearSelection={handleClearSelection}
                  onResetFilters={handleResetFilters}
                />
              )}
              {mode === 'cascade' && (
                <CascadeTreeMode
                  projectId={projectId}
                  refreshKey={refreshKey}
                  tables={filteredTables}
                  relations={filteredRelations}
                  selectedTableId={selectedTableId}
                  onSelectTable={handleSelectTable}
                  onResetFilters={handleResetFilters}
                />
              )}
              {mode === 'crud' && (
                <CrudMatrixMode
                  projectId={projectId}
                  refreshKey={refreshKey}
                  group={crudGroup}
                  onGroupChange={setCrudGroup}
                  visibleTableIds={visibleTableIds}
                  selectedTableId={selectedTableId}
                  onSelectTable={handleSelectTable}
                  onOpenCode={onOpenCode}
                  onResetFilters={handleResetFilters}
                />
              )}
              {mode === 'flows' && (
                <AccessFlowMode
                  // key theo dự án: dữ liệu của dự án cũ không còn hiện (và không bị dùng để xin sơ đồ) trong khung hình đầu sau khi đổi dự án.
                  key={projectId}
                  projectId={projectId}
                  refreshKey={refreshKey}
                  visibleTableIds={visibleTableIds}
                  flowId={flowId}
                  onFlowChange={setFlowId}
                  full={flowFull}
                  onFullChange={setFlowFull}
                  selectedTableId={selectedTableId}
                  onSelectTable={handleSelectTable}
                  onOpenCode={onOpenCode}
                  onResetFilters={handleResetFilters}
                />
              )}
              {mode === 'dfd' && (
                <DfdMode
                  key={projectId}
                  projectId={projectId}
                  refreshKey={refreshKey}
                  visibleTableIds={visibleTableIds}
                  selectedTableId={selectedTableId}
                  onSelectTable={handleSelectTable}
                  onOpenCode={onOpenCode}
                  onResetFilters={handleResetFilters}
                  level={dfdLevel}
                  processId={dfdProcessId}
                  onLevelChange={handleDfdLevelChange}
                />
              )}
              {mode === 'relational' && (
                <RelationalSchemaMode
                  projectId={projectId}
                  refreshKey={refreshKey}
                  tables={filteredTables}
                  relations={filteredRelations}
                  selectedTableId={selectedTableId}
                  onSelectTable={handleSelectTable}
                  onResetFilters={handleResetFilters}
                />
              )}
              {mode === 'dictionary' && (
                <DataDictionaryMode
                  projectId={projectId}
                  refreshKey={refreshKey}
                  visibleTableIds={visibleTableIds}
                  selectedTableId={selectedTableId}
                  onInspectTable={handleSelectTable}
                  onOpenCode={onOpenCode}
                  onResetFilters={handleResetFilters}
                />
              )}
              {mode === 'stats' && (
                <StatsMode
                  tables={filteredTables}
                  relations={filteredRelations}
                  selectedTableId={selectedTableId}
                  onSelectTable={handleSelectTable}
                  onResetFilters={handleResetFilters}
                />
              )}
            </Suspense>
          </ErrorBoundary>
        )}

        {inspectorOpen && (
          <DbTableInspector
            projectId={projectId}
            table={selectedTable}
            selectedRelation={selectedRelation}
            tablesById={tablesById}
            diagnostics={diagnostics}
            activeTab={inspectorTab}
            onTabChange={setInspectorTab}
            onSelectTable={handleSelectTableFromInspector}
            onOpenCode={onOpenCode}
            onOpenNode={onOpenNode}
            onClose={() => {
              setInspectorOpen(false)
              setSelectedTableId(null)
              setSelectedRelationId(null)
            }}
          />
        )}
      </div>
    </div>
  )
}
