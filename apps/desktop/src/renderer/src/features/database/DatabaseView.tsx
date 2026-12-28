import type {
  DbCrudCell as DbCrudCellContract,
  DbCrudGroup,
  DbCrudMatrix,
  DbCrudRef,
  DbCrudRow,
  DbCrudTable,
  DbDdlParseWarning,
  DbDfdLevel,
  DbDiagnostic,
  DbExportFormat,
  DbExportResult,
  DbRelation,
  DbSchemaGraph,
  DbTable
} from '@nexgraph/contracts/db-types'
import { type CSSProperties, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { useCommand } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { useLocale } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { useTheme } from '../../shared/lib/useTheme'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import { CanvasState } from '../../shared/ui/CanvasState'
import { ErrorBoundary } from '../../shared/ui/ErrorBoundary'
import { Icon } from '../../shared/ui/icons'
import { DbCanvasProvider, type DbViewportApi } from './DbCanvasControls'
import { DbCopyButton, useCopyFeedback } from './DbCopyButton'
import { DbDiagBadgeProvider } from './DbDiagBadge'
import { DbModeBar, modePanelId, modeTabId } from './DbModeBar'
import { DbTableInspector } from './DbTableInspector'
import { DB_MODES, type DbModeId, DEFAULT_DB_MODE, readStoredMode, storeMode } from './dbModes'
import { CANVAS_TARGET, SVG_TARGETS, type SvgStage, stageSvg, visibleRect } from './lib/capture'
import { DbAnnotationsProvider } from './lib/dbAnnotations'
import { DbEnumsProvider, enumValuesByName } from './lib/dbEnums'
import { DbQueryProvider } from './lib/dbQuery'
import {
  type DbCrudCell,
  type DbInspectorTab,
  patchDbSession,
  readDbData,
  readDbSession,
  reconcileSelection,
  writeDbData
} from './lib/dbSession'
import { INSPECTOR_COLLAPSED_WIDTH, readInspectorWidth, storeInspectorWidth } from './lib/inspectorWidth'
import { useMenu } from './lib/useMenu'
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

type E04Filter = 'all' | 'static' | 'dynamic' | 'columns' | 'transactions' | 'ambiguous'

interface E04Entry {
  key: string
  row: DbCrudRow
  table: DbCrudTable
  cell: DbCrudCellContract
  ref: DbCrudRef
  isDynamic: boolean
}

function isDynamicCrudRef(ref: DbCrudRef): boolean {
  return Boolean(ref.dynamic_sql || ref.source === 'raw_dynamic')
}

function formatCrudSourceLabel(ref: DbCrudRef): string {
  if (isDynamicCrudRef(ref)) return tr('SQL động · chưa phân giải')
  switch (ref.source) {
    case 'sql':
      return tr('SQL tĩnh')
    case 'orm':
      return 'ORM'
    case 'prisma':
      return 'Prisma'
    default:
      return tr('Suy luận tĩnh')
  }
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
 * Mỗi dự án là một cây state riêng (`key`), khởi tạo từ `dbSession` nên rời thẻ rồi quay lại vẫn còn nguyên.
 */
export function DatabaseView(props: DatabaseViewProps) {
  return (
    <DbAnnotationsProvider key={props.projectId} projectId={props.projectId}>
      <DatabaseProjectView {...props} />
    </DbAnnotationsProvider>
  )
}

function DatabaseProjectView({ projectId, revision = 0, onOpenCode, onOpenNode }: DatabaseViewProps) {
  const theme = useTheme()
  const locale = useLocale()
  const [initial] = useState(() => ({ state: readDbSession(projectId), data: readDbData(projectId, revision) }))
  const [schema, setSchema] = useState<DbSchemaGraph | null>(initial.data?.schema ?? null)
  const [diagnostics, setDiagnostics] = useState<DbDiagnostic[]>(initial.data?.diagnostics ?? [])
  const [loading, setLoading] = useState(initial.data === null)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [mode, setMode] = useState<DbModeId>(() => readStoredMode(projectId, DB_MODES, DEFAULT_DB_MODE))

  const [query, setQuery] = useState(initial.state.query)
  const [schemaFilter, setSchemaFilter] = useState<string | null>(initial.state.schemaFilter)
  const [paperMode, setPaperMode] = useState<boolean>(readPaperPref)
  const [expandedTables, setExpandedTables] = useState<Set<string>>(() => new Set(initial.state.expandedTables))

  const [selectedTableId, setSelectedTableId] = useState<string | null>(initial.state.selectedTableId)
  const [selectedRelationId, setSelectedRelationId] = useState<string | null>(initial.state.selectedRelationId)
  const [inspectorOpen, setInspectorOpen] = useState(initial.state.inspectorOpen)
  const [inspectorTab, setInspectorTab] = useState<DbInspectorTab>(initial.state.inspectorTab)
  const [inspectorWidth, setInspectorWidth] = useState(readInspectorWidth)
  const [inspectorCollapsed, setInspectorCollapsed] = useState(false)
  const [fitSeq, setFitSeq] = useState(0)
  // "Vừa đọc được": phóng tới mức chữ đọc được rồi đưa bảng đang chọn vào giữa khung (khác "Vừa khung" là nhìn cả sơ đồ).
  const [readableSeq, setReadableSeq] = useState(0)
  // Nhóm hàng của Ma trận CRUD nằm ở vỏ vì lệnh xuất CSV (ở menu Xuất) phải xuất đúng cách gộp đang xem.
  const [crudGroup, setCrudGroup] = useState<DbCrudGroup>(initial.state.crudGroup)
  // Luồng và chế độ gọn/đủ của Luồng truy cập dữ liệu cũng nằm ở vỏ: lệnh xuất Mermaid sequence phải xuất đúng sơ đồ đang xem.
  const [flowId, setFlowId] = useState<number | null>(initial.state.flowId)
  const [flowFull, setFlowFull] = useState(initial.state.flowFull)
  // DFD nhiều cấp: mức đang xem và (ở mức 2) tiến trình mức 1 đang chia nhỏ. Nằm ở vỏ để menu Xuất biết đang xuất mức nào.
  const [dfdLevel, setDfdLevel] = useState<DbDfdLevel>(initial.state.dfdLevel)
  const [dfdProcessId, setDfdProcessId] = useState<string | null>(initial.state.dfdProcessId)

  useEffect(() => {
    patchDbSession(projectId, {
      query,
      schemaFilter,
      expandedTables: [...expandedTables],
      selectedTableId,
      selectedRelationId,
      inspectorOpen,
      inspectorTab,
      crudGroup,
      flowId,
      flowFull,
      dfdLevel,
      dfdProcessId
    })
  }, [
    projectId,
    query,
    schemaFilter,
    expandedTables,
    selectedTableId,
    selectedRelationId,
    inspectorOpen,
    inspectorTab,
    crudGroup,
    flowId,
    flowFull,
    dfdLevel,
    dfdProcessId
  ])

  const exportMenu = useMenu()
  const displayMenu = useMenu()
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
  const [diagError, setDiagError] = useState<Message | null>(null)
  // Dải "chỉ mục cũ" tắt theo phiên và theo dự án; mở lại app thì nhắc lại.
  const [dismissedFor, setDismissedFor] = useState<string | null>(null)
  // Thu gọn mặc định cảnh báo DDL để khung vẽ ERD luôn đủ chiều cao ngay cả khi dự án có nhiều cảnh báo (L2-P0-02).
  const [ddlWarningsOpen, setDdlWarningsOpen] = useState(false)
  const [e04Open, setE04Open] = useState(false)
  const [e04Filter, setE04Filter] = useState<E04Filter>('all')
  const [e04Matrix, setE04Matrix] = useState<DbCrudMatrix | null>(null)
  const [e04Loading, setE04Loading] = useState(false)
  const [e04Error, setE04Error] = useState<Message | null>(null)
  const [e04RetrySeq, setE04RetrySeq] = useState(0)

  const handleDfdLevelChange = useCallback((level: DbDfdLevel, processId?: string) => {
    setDfdLevel(level)
    setDfdProcessId(level === 2 ? (processId ?? null) : null)
  }, [])

  const handleCrudCellChange = useCallback(
    (cell: DbCrudCell | null) => patchDbSession(projectId, { crudCell: cell }),
    [projectId]
  )

  // Tải lược đồ DB và danh sách chẩn đoán mỗi khi đồ thị cập nhật. Có bản đệm đúng phiên bản (quay lại từ thẻ khác) thì hiện ngay
  // rồi kiểm lại ở nền; lựa chọn chỉ bị bỏ khi bảng, quan hệ hay schema tương ứng không còn.
  const selectionRef = useRef({ selectedTableId, selectedRelationId, inspectorOpen, schemaFilter })
  selectionRef.current = { selectedTableId, selectedRelationId, inspectorOpen, schemaFilter }
  useEffect(() => {
    let alive = true
    const cached = reloadSeq === 0 ? readDbData(projectId, revision) : null
    setLoading(cached === null)
    setError(null)
    setDiagError(null)
    Promise.all([
      window.nexgraph.database.schema(projectId),
      window.nexgraph.database.diagnostics(projectId).then(
        (items) => ({ items, err: null as Message | null }),
        (err: unknown) => {
          console.warn('[DatabaseView] diagnostics failed:', err)
          return { items: [] as DbDiagnostic[], err: errorMsg(err) }
        }
      )
    ])
      .then(([schemaData, diagResult]) => {
        if (!alive) return
        setDiagError(diagResult.err)
        const diagData = diagResult.items
        if (!cached || JSON.stringify([cached.schema, cached.diagnostics]) !== JSON.stringify([schemaData, diagData])) {
          setSchema(schemaData)
          setDiagnostics(diagData)
          if (schemaData.status === 'ready') {
            const kept = reconcileSelection(selectionRef.current, schemaData)
            setSelectedTableId(kept.selectedTableId)
            setSelectedRelationId(kept.selectedRelationId)
            setInspectorOpen(kept.inspectorOpen)
            setSchemaFilter(kept.schemaFilter)
          }
        }
        writeDbData(projectId, { revision, schema: schemaData, diagnostics: diagData })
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

  // Tải chi tiết E04 (ma trận theo hàm/cột, SQL tĩnh vs động, transaction) khi người dùng mở bảng chi tiết E04.
  useEffect(() => {
    if (!e04Open) return
    void revision
    void reloadSeq
    void e04RetrySeq
    let alive = true
    setE04Loading(true)
    setE04Error(null)
    window.nexgraph.database
      .crudMatrix(projectId, 'function')
      .then((res) => {
        if (!alive) return
        setE04Matrix(res)
        setE04Loading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setE04Error(errorMsg(err))
        setE04Loading(false)
      })
    return () => {
      alive = false
    }
  }, [e04Open, projectId, revision, reloadSeq, e04RetrySeq])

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

  const rootRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const viewportApiRef = useRef<DbViewportApi | null>(null)
  const registerViewportApi = useCallback((api: DbViewportApi | null) => {
    viewportApiRef.current = api
  }, [])
  const [crudTransposeSig, setCrudTransposeSig] = useState(0)
  const [fullscreen, setFullscreen] = useState(false)
  const [announcement, setAnnouncement] = useState<Message | null>(null)
  const changeFullscreen = useCallback((next: boolean) => {
    setFullscreen(next)
    setAnnouncement(next ? msg('Đã bật toàn khung. Nhấn Esc để thoát.') : msg('Đã thoát toàn khung.'))
  }, [])

  const ready = !loading && !error && schema?.status !== 'needs_reindex' && schema?.status !== 'empty' && (schema?.tables.length ?? 0) > 0
  const activeModeForShortcuts = DB_MODES.find((m) => m.id === mode)
  const isCanvasModeForShortcuts = activeModeForShortcuts?.canvas ?? true
  const searchableForShortcuts = mode !== 'stats' && !(mode === 'dfd' && dfdLevel === 0)

  const handleZoomIn = useCallback(() => { viewportApiRef.current?.zoomIn() }, [])
  const handleZoomOut = useCallback(() => { viewportApiRef.current?.zoomOut() }, [])
  const handleZoomReset = useCallback(() => { viewportApiRef.current?.zoomReset() }, [])
  const handleFitView = useCallback(() => { setFitSeq((n) => n + 1) }, [])

  useCommand('canvas.zoom_in', handleZoomIn, ready && isCanvasModeForShortcuts)
  useCommand('canvas.zoom_out', handleZoomOut, ready && isCanvasModeForShortcuts)
  useCommand('canvas.zoom_reset', handleZoomReset, ready && isCanvasModeForShortcuts)
  useCommand('canvas.fit_to_view', handleFitView, ready && isCanvasModeForShortcuts)

  useEscapeLayer(ESCAPE_PRIORITY.FULLSCREEN, fullscreen, () => changeFullscreen(false))
  useEscapeLayer(ESCAPE_PRIORITY.INSPECTOR, inspectorOpen, () => {
    setInspectorOpen(false)
    setSelectedTableId(null)
    setSelectedRelationId(null)
  })
  useEscapeLayer(ESCAPE_PRIORITY.OVERLAY, e04Open, () => setE04Open(false))

  const togglePaperMode = useCallback(() => {
    setPaperMode((prev) => {
      const next = !prev
      try {
        localStorage.setItem(PAPER_STORAGE_KEY, next ? '1' : '0')
      } catch {
        /* bỏ qua lỗi storage */
      }
      return next
    })
  }, [])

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

  const schemaTables = useMemo(
    () => (schema?.tables ?? []).filter((table) => !schemaFilter || table.schema === schemaFilter),
    [schema, schemaFilter]
  )
  // Thống kê không có ô tìm kiếm nên chỉ tính theo bộ lọc schema: từ khoá gõ ở chế độ khác không lặng lẽ đổi số liệu.
  const schemaRelations = useMemo(() => {
    const ids = new Set(schemaTables.map((t) => t.id))
    return (schema?.relations ?? []).filter((rel) => ids.has(rel.source_table_id) && ids.has(rel.target_table_id))
  }, [schema, schemaTables])

  const enumValues = useMemo(() => enumValuesByName(schema?.enums), [schema])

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

  const diagBadges = useMemo(
    () => ({
      byTable: diagnosticsByTable,
      open: (tableId: string) => {
        setSelectedTableId(tableId)
        setSelectedRelationId(null)
        setInspectorOpen(true)
        setInspectorCollapsed(false)
        setInspectorTab('diagnostics')
      }
    }),
    [diagnosticsByTable]
  )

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
    setInspectorCollapsed(false)
    setInspectorTab('columns')
  }, [])

  const handleSelectRelation = useCallback((relation: DbRelation) => {
    setSelectedRelationId(relation.id)
    setSelectedTableId(relation.source_table_id)
    setInspectorOpen(true)
    setInspectorCollapsed(false)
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

  useViewShortcuts(rootRef, {
    enabled: ready,
    scopeLabel: 'DatabaseView',
    onFullscreen: () => changeFullscreen(!fullscreen),
    onZoomIn: isCanvasModeForShortcuts ? handleZoomIn : undefined,
    onZoomOut: isCanvasModeForShortcuts ? handleZoomOut : undefined,
    onZoomReset: isCanvasModeForShortcuts ? handleZoomReset : undefined,
    onFit: isCanvasModeForShortcuts ? handleFitView : undefined,
    onResetView: isCanvasModeForShortcuts ? handleFitView : undefined,
    onLocalSearch: searchableForShortcuts
      ? () => {
          searchInputRef.current?.focus()
          searchInputRef.current?.select()
        }
      : undefined,
    onSubtabPrev: () => {
      const idx = DB_MODES.findIndex((m) => m.id === mode)
      const prev = DB_MODES[(idx - 1 + DB_MODES.length) % DB_MODES.length]
      if (prev) handleSelectMode(prev.id)
    },
    onSubtabNext: () => {
      const idx = DB_MODES.findIndex((m) => m.id === mode)
      const next = DB_MODES[(idx + 1) % DB_MODES.length]
      if (next) handleSelectMode(next.id)
    },
    onSubtabIndex: (num) => {
      const target = DB_MODES[num - 1]
      if (target) handleSelectMode(target.id)
    },
    onToggleInspector: () => {
      if (inspectorOpen && !inspectorCollapsed) {
        setInspectorOpen(false)
      } else {
        setInspectorOpen(true)
        setInspectorCollapsed(false)
        if (!selectedTableId && filteredTables[0]) {
          setSelectedTableId(filteredTables[0].id)
        }
      }
    },
    onToggleDiffDiag: () => {
      if (inspectorOpen && !inspectorCollapsed && inspectorTab === 'diagnostics') {
        setInspectorOpen(false)
      } else {
        setInspectorOpen(true)
        setInspectorCollapsed(false)
        setInspectorTab('diagnostics')
      }
    },
    onToggleAnomaly: () => {
      if (mode === 'crud') setCrudTransposeSig((n) => n + 1)
    },
    onCustomKey: {
      p: () => {
        if (isCanvasModeForShortcuts) togglePaperMode()
      }
    },
    localShortcuts: [
      { key: 'p', title: tr('Bật/tắt Nền giấy (Diagram Paper)'), scope: 'DatabaseView' }
    ]
  })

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
    exportMenu.close()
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
      if (result) setExportToast({ kind: 'ok', result })
    } catch (err: unknown) {
      setExportToast({ kind: 'error', message: errorMsg(err) })
    } finally {
      setExporting(false)
    }
  }

  const [capturing, setCapturing] = useState(false)
  const captureFit = useRef<(() => Promise<() => void>) | null>(null)
  const registerCapture = useCallback((fit: (() => Promise<() => void>) | null) => {
    captureFit.current = fit
  }, [])
  const handleExportPng = async () => {
    exportMenu.close()
    if (exporting) return
    setExporting(true)
    setExportToast(null)
    setCapturing(true)
    let restore: (() => void) | undefined
    let stage: SvgStage | null = null
    try {
      restore = await captureFit.current?.()
      const viewport = { width: window.innerWidth, height: window.innerHeight }
      const svg = rootRef.current?.querySelector<SVGSVGElement>(SVG_TARGETS)
      if (svg) stage = stageSvg(svg, viewport, paperMode)
      // Chờ React ẩn nút điều khiển và trình duyệt vẽ xong khung nhìn hoặc lớp phủ rồi mới chụp.
      await new Promise((resolve) => window.setTimeout(resolve, 200))
      const canvas = rootRef.current?.querySelector(CANVAS_TARGET)
      const rect = stage?.rect ?? (canvas ? visibleRect(canvas.getBoundingClientRect(), viewport) : null)
      if (!rect) {
        setExportToast({ kind: 'error', message: msg('Không có sơ đồ nào đang hiện để chụp.') })
        return
      }
      const saved = await window.nexgraph.exporter.png(projectId, rect, { mode, hiRes: true, ...(stage ? { scale: stage.scale } : {}) })
      if (saved) setExportToast({ kind: 'info', message: msg('Đã lưu ảnh: {path}', { path: saved }) })
    } catch (err: unknown) {
      setExportToast({ kind: 'error', message: errorMsg(err) })
    } finally {
      stage?.remove()
      restore?.()
      setCapturing(false)
      setExporting(false)
    }
  }

  const handlePickExportDir = async () => {
    exportMenu.close()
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

  const onCopyExportError = useCallback((err: unknown) => setExportToast({ kind: 'error', message: errorMsg(err) }), [])
  const exportCopy = useCopyFeedback(onCopyExportError)

  const schemaCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const table of schema?.tables ?? []) {
      const s = table.schema || 'public'
      counts.set(s, (counts.get(s) ?? 0) + 1)
    }
    return counts
  }, [schema])

  const duplicateTableGroups = useMemo(() => {
    const byName = new Map<string, DbTable[]>()
    for (const table of schema?.tables ?? []) {
      const key = table.name.trim().toLowerCase()
      const list = byName.get(key)
      if (list) list.push(table)
      else byName.set(key, [table])
    }
    return [...byName.values()].filter((group) => {
      const schemas = new Set(group.map((t) => t.schema || 'public'))
      return group.length > 1 && schemas.size > 1
    })
  }, [schema])

  const ddlWarnings = useMemo<DbDdlParseWarning[]>(() => {
    const combined = [...(schema?.ddl_warnings ?? []), ...(e04Matrix?.ddl_warnings ?? [])]
    const seen = new Set<string>()
    const unique: DbDdlParseWarning[] = []
    for (const w of combined) {
      const key = `${w.file}:${w.line ?? ''}:${w.message}`
      if (seen.has(key)) continue
      seen.add(key)
      unique.push(w)
    }
    return unique
  }, [schema, e04Matrix])

  const e04Entries = useMemo<E04Entry[]>(() => {
    if (!e04Matrix) return []
    const tablesByMatrixId = new Map<string, DbCrudTable>(e04Matrix.tables.map((t) => [t.id, t]))
    const entries: E04Entry[] = []
    for (const row of e04Matrix.rows) {
      for (const [tableId, cell] of Object.entries(row.cells)) {
        const table = tablesByMatrixId.get(tableId)
        if (!table) continue
        if (schemaFilter && table.schema !== schemaFilter) continue
        const q = query.trim().toLowerCase()
        const refs = cell.refs.length > 0 ? cell.refs : [{ file: row.file, line: row.line, op: cell.ops.join('') }]
        refs.forEach((ref, idx) => {
          if (q) {
            const hay = [
              row.label,
              row.file ?? '',
              table.full_name,
              ref.column ?? '',
              ref.file ?? '',
              ref.source ?? ''
            ]
              .join(' ')
              .toLowerCase()
            if (!hay.includes(q)) return
          }
          entries.push({
            key: `${row.id}|${table.id}|${ref.file ?? ''}|${ref.line ?? ''}|${ref.column ?? ''}|${ref.op}|${idx}`,
            row,
            table,
            cell,
            ref,
            isDynamic: isDynamicCrudRef(ref)
          })
        })
      }
    }
    return entries
  }, [e04Matrix, schemaFilter, query])

  const e04UnresolvedQueries = useMemo(() => {
    const raw = e04Matrix?.unresolved_dynamic_queries ?? []
    const q = query.trim().toLowerCase()
    if (!q) return raw
    return raw.filter((item) => `${item.file}:${item.line} ${item.snippet ?? ''}`.toLowerCase().includes(q))
  }, [e04Matrix, query])

  const e04Counts = useMemo(() => {
    let staticOps = 0
    let dynamicOps = 0
    let withColumn = 0
    let withTransaction = 0
    let ambiguousSchema = 0
    for (const entry of e04Entries) {
      if (entry.isDynamic) dynamicOps += 1
      else staticOps += 1
      if (entry.ref.column) withColumn += 1
      if (entry.ref.transaction) withTransaction += 1
      if (entry.ref.schema_ambiguous) ambiguousSchema += 1
    }
    const hasQuery = query.trim().length > 0
    const unresolvedDynamic = hasQuery
      ? e04UnresolvedQueries.length
      : (e04Matrix?.unresolved_dynamic_count ?? e04UnresolvedQueries.length)
    return {
      total: e04Entries.length + unresolvedDynamic,
      staticOps,
      dynamicOps: dynamicOps + unresolvedDynamic,
      withColumn,
      withTransaction,
      ambiguousSchema,
      unresolvedDynamic
    }
  }, [e04Entries, e04Matrix, e04UnresolvedQueries.length, query])

  const e04ShowUnresolvedDynamic = (e04Filter === 'all' || e04Filter === 'dynamic') && e04Counts.unresolvedDynamic > 0

  const e04FilteredEntries = useMemo(() => {
    switch (e04Filter) {
      case 'static':
        return e04Entries.filter((e) => !e.isDynamic)
      case 'dynamic':
        return e04Entries.filter((e) => e.isDynamic)
      case 'columns':
        return e04Entries.filter((e) => Boolean(e.ref.column))
      case 'transactions':
        return e04Entries.filter((e) => Boolean(e.ref.transaction))
      case 'ambiguous':
        return e04Entries.filter((e) => Boolean(e.ref.schema_ambiguous))
      default:
        return e04Entries
    }
  }, [e04Entries, e04Filter])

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
  // Chế độ tài liệu (Lược đồ quan hệ, Từ điển) không vẽ canvas nên không có menu Hiển thị, và bảng thông tin là cột chứ không nổi.
  const isCanvasMode = activeMode?.canvas ?? true
  const refreshKey = `${revision}:${reloadSeq}`
  const searchable = mode !== 'stats' && !(mode === 'dfd' && dfdLevel === 0)
  const normalizedQuery = query.trim().toLowerCase()
  const obscuredRight = isCanvasMode && inspectorOpen ? (inspectorCollapsed ? INSPECTOR_COLLAPSED_WIDTH : inspectorWidth) : 0

  const showOutdated = schema.analyzer?.outdated === true && dismissedFor !== projectId && !readOutdatedDismissed(projectId)

  const exportedFile = exportToast?.kind === 'ok' ? (exportToast.result.path || exportToast.result.files?.[0] || '') : ''

  const exportItem = (format: DbExportFormat, label: string, ext: string, disabled = false) => (
    <button type="button" role="menuitem" className="db-export-item" disabled={disabled} onClick={() => void handleExport(format)}>
      <span>{label}</span>
      <span className="db-export-item-ext">{ext}</span>
    </button>
  )
  // Sơ đồ xuất được của góc nhìn đang mở; góc nhìn chưa có định dạng riêng thì menu chỉ còn nhóm tài liệu, để không xuất nhầm ERD.
  const pngItem =
    isCanvasMode || mode === 'flows' || mode === 'dfd' ? (
      <button type="button" role="menuitem" className="db-export-item" onClick={() => void handleExportPng()}>
        <span>{tr('Ảnh PNG (khung đang xem)')}</span>
        <span className="db-export-item-ext">.png</span>
      </button>
    ) : null

  const modeExports =
    mode === 'physical' ? (
      <>
        {exportItem('html', tr('HTML độc lập (offline)'), '.html')}
        {exportItem('svg', tr('SVG vector (offline)'), '.svg')}
        {exportItem('mermaid', 'Mermaid erDiagram', '.mmd')}
      </>
    ) : mode === 'flows' ? (
      exportItem('mermaid-seq', tr('Mermaid sequenceDiagram (luồng đang xem)'), '.mmd', flowId === null)
    ) : mode === 'dfd' ? (
      exportItem('mermaid-dfd', tr('Mermaid DFD (flowchart, mức đang xem)'), '.mmd')
    ) : null
  const diagramExports =
    pngItem || modeExports ? (
      <>
        {pngItem}
        {modeExports}
      </>
    ) : null

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-shortcut-scope="canvas"
      className={`db-view${paperMode ? ' db-paper-mode' : ''}${fullscreen ? ' is-fullscreen' : ''}${capturing ? ' is-capturing' : ''}`}
      data-paper-mode={paperMode ? 'true' : undefined}
      style={{ '--db-obscured': `${obscuredRight}px` } as CSSProperties}
    >
      <span className="db-sr-only" aria-live="polite">
        {announcement ? msgText(announcement) : ''}
      </span>
      <header className="db-toolbar" role="toolbar" aria-label={tr('Công cụ sơ đồ cơ sở dữ liệu')}>
        <DbModeBar idBase={modeIdBase} modes={DB_MODES} active={mode} onSelect={handleSelectMode} />
        <div className="db-toolbar-left">
          {searchable && (
            <div className="db-search-wrap">
              <span className="db-search-icon">
                <Icon name="search" size={13} />
              </span>
              <input
                ref={searchInputRef}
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
          )}
          {searchable && normalizedQuery && (
            <span className="db-search-count" role="status">
              {tr('{shown}/{total} khớp', { shown: filteredTables.length, total: schemaTables.length })}
            </span>
          )}

          {schema.schemas.length > 1 && (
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
            <div className="db-menu-wrap" ref={displayMenu.wrapRef}>
              <button
                ref={displayMenu.triggerRef}
                type="button"
                className="db-tool-btn"
                aria-haspopup="menu"
                aria-expanded={displayMenu.open}
                title={tr('Hiển thị')}
                onClick={displayMenu.toggle}
              >
                <Icon name="sun" size={14} />
                <span className="db-tool-label">{tr('Hiển thị')}</span>
                <span className="db-caret" aria-hidden="true">▾</span>
              </button>
              {displayMenu.open && (
                <div className="db-export-menu" role="menu" aria-label={tr('Hiển thị')} onKeyDown={displayMenu.onMenuKeyDown}>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    className="db-export-item"
                    aria-checked={paperMode}
                    title={tr('Chuyển sang nền sáng sắc nét kiểu ấn phẩm (Diagram Paper)')}
                    onClick={togglePaperMode}
                  >
                    <span>{tr('Nền giấy')}</span>
                    <span className="db-export-item-ext" aria-hidden="true">{paperMode ? '✓' : ''}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="db-export-item"
                    title={tr('Vừa khung xem')}
                    onClick={() => {
                      displayMenu.close()
                      setFitSeq((n) => n + 1)
                    }}
                  >
                    <span>{tr('Vừa khung')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="db-export-item"
                    title={tr('Phóng tới mức chữ đọc được và đưa bảng đang chọn (hoặc bảng nhiều quan hệ nhất) vào giữa khung')}
                    onClick={() => {
                      displayMenu.close()
                      setReadableSeq((n) => n + 1)
                    }}
                  >
                    <span>{tr('Vừa đọc được')}</span>
                  </button>
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            className="db-tool-btn"
            aria-pressed={e04Open}
            title={tr('Xem ma trận CRUD tới vị trí hàm/cột và phân biệt đọc tĩnh vs SQL động')}
            onClick={() => setE04Open((open) => !open)}
          >
            <Icon name="sliders" size={14} />
            <span className="db-tool-label">{tr('Hàm/Cột & SQL động')}</span>
          </button>

          <button
            type="button"
            className={`db-tool-btn${diagBtnClass}`}
            aria-pressed={inspectorOpen && inspectorTab === 'diagnostics'}
            title={tr('Chẩn đoán')}
            onClick={() => {
              if (inspectorOpen && !inspectorCollapsed && inspectorTab === 'diagnostics') {
                setInspectorOpen(false)
              } else {
                setInspectorOpen(true)
                setInspectorCollapsed(false)
                setInspectorTab('diagnostics')
              }
            }}
          >
            <Icon name="info" size={14} />
            <span className="db-tool-label">{tr('Chẩn đoán')}</span>
            <span className="db-diag-badge">{diagnostics.length}</span>
          </button>

          <button
            type="button"
            className="db-tool-btn"
            aria-pressed={fullscreen}
            aria-keyshortcuts="F"
            title={fullscreen ? tr('Thoát toàn khung (Esc)') : tr('Toàn khung (F)')}
            onClick={() => changeFullscreen(!fullscreen)}
          >
            <span aria-hidden="true">{fullscreen ? '⤡' : '⤢'}</span>
            <span className="db-tool-label">{tr('Toàn khung')}</span>
          </button>

          <div className="db-export-wrap db-menu-wrap" ref={exportMenu.wrapRef}>
            <button
              ref={exportMenu.triggerRef}
              type="button"
              className="db-tool-btn"
              aria-haspopup="menu"
              aria-expanded={exportMenu.open}
              disabled={exporting}
              title={tr('Xuất')}
              onClick={exportMenu.toggle}
            >
              <Icon name="export" size={14} />
              <span className="db-tool-label">{exporting ? tr('Đang xuất…') : tr('Xuất')}</span>
              <span className="db-caret" aria-hidden="true">▾</span>
            </button>
            {exportMenu.open && (
              <div className="db-export-menu" role="menu" aria-label={tr('Định dạng xuất sơ đồ DB')} onKeyDown={exportMenu.onMenuKeyDown}>
                {diagramExports && (
                  <div className="db-menu-group" role="group" aria-label={tr('Sơ đồ đang xem')}>
                    <span className="db-modebar-group-label" aria-hidden="true">{tr('Sơ đồ đang xem')}</span>
                    {diagramExports}
                  </div>
                )}
                <div className="db-menu-group" role="group" aria-label={tr('Tài liệu cả CSDL')}>
                  <span className="db-modebar-group-label" aria-hidden="true">{tr('Tài liệu cả CSDL')}</span>
                  {exportItem('docx', tr('Tài liệu Word (kèm chẩn đoán)'), '.docx')}
                  {exportItem('markdown', tr('Tài liệu Markdown (lược đồ quan hệ + từ điển)'), '.md')}
                  {exportItem('sql', 'SQL DDL', '.sql')}
                  {exportItem('csv', tr('Ma trận CRUD (bảng tính)'), '.csv')}
                </div>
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

      {diagError && (
        <div className="db-ddl-warnings is-error" role="alert">
          <span className="db-ddl-summary">
            {tr('Không tải được chẩn đoán lược đồ: {err}', { err: msgText(diagError) })}
          </span>
        </div>
      )}

      {ddlWarnings.length > 0 && (
        <section className="db-ddl-warnings" aria-label={tr('Cảnh báo phân tích DDL')}>
          <div className="db-ddl-warnings-head">
            <span className="db-ddl-summary">
              {tr('{count} cảnh báo DDL hỏng một phần — các bảng hợp lệ vẫn được giữ nguyên', {
                count: ddlWarnings.length
              })}
            </span>
            <button
              type="button"
              className="db-pill-btn"
              aria-expanded={ddlWarningsOpen}
              onClick={() => setDdlWarningsOpen((open) => !open)}
            >
              {ddlWarningsOpen ? tr('Thu gọn') : tr('Xem chi tiết')}
            </button>
          </div>
          {ddlWarningsOpen && (
            <ul className="db-ddl-warning-list">
              {ddlWarnings.map((w) => (
                <li key={`${w.file}:${w.line ?? 0}:${w.message}`} className="db-ddl-warning-item">
                  {w.file ? (
                    <button
                      type="button"
                      className="db-ddl-file mono"
                      title={`${w.file}${w.line ? `:${w.line}` : ''}`}
                      onClick={() => onOpenCode(w.file, w.line ?? 1)}
                    >
                      {w.file}
                      {w.line ? `:${w.line}` : ''}
                    </button>
                  ) : (
                    <span className="db-ddl-file mono">{tr('(không rõ tệp)')}</span>
                  )}
                  <span className="db-ddl-msg">{w.message}</span>
                  <span className={`db-ddl-badge${w.partial_recovered ? ' is-recovered' : ''}`}>
                    {w.partial_recovered ? tr('Giữ bảng hợp lệ') : tr('Bỏ qua đoạn lỗi')}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {duplicateTableGroups.length > 0 && (
        <section className="db-schema-disambiguation" aria-label={tr('Bảng trùng tên khác schema')}>
          <span className="db-disambig-label">
            {tr('Bảng trùng tên ở khác schema (tách riêng theo schema):')}
          </span>
          <div className="db-disambig-list">
            {duplicateTableGroups.map((group) => (
              <div key={group[0].name.toLowerCase()} className="db-disambig-group">
                {group.map((table) => (
                  <button
                    key={table.id}
                    type="button"
                    className="db-pill-btn"
                    title={table.full_name}
                    aria-pressed={selectedTableId === table.id}
                    onClick={() => handleSelectTable(table.id)}
                  >
                    {table.full_name}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </section>
      )}

      {e04Open && (
        <section className="db-e04-panel" aria-label={tr('Chi tiết CRUD theo hàm, cột và SQL động')}>
          <header className="db-e04-head">
            <div className="db-e04-title-wrap">
              <h3>{tr('Ma trận CRUD chi tiết · Hàm, Cột & SQL tĩnh / động')}</h3>
              {e04Counts.unresolvedDynamic > 0 && (
                <span className="db-e04-dynamic-warn" role="status">
                  {tr('{count} truy vấn SQL động chưa phân giải được đích tĩnh (không tự đoán bảng)', {
                    count: e04Counts.unresolvedDynamic
                  })}
                </span>
              )}
            </div>
            <button
              type="button"
              className="db-inspector-close"
              aria-label={tr('Đóng chi tiết hàm/cột & SQL động')}
              onClick={() => setE04Open(false)}
            >
              ×
            </button>
          </header>

          {e04Loading && <p className="muted db-e04-status">{tr('Đang tải chi tiết thao tác theo hàm/cột…')}</p>}

          {e04Error && (
            <div className="db-e04-error" role="alert">
              <span>{msgText(e04Error)}</span>
              <button type="button" className="db-tool-btn" onClick={() => setE04RetrySeq((n) => n + 1)}>
                {tr('Thử lại')}
              </button>
            </div>
          )}

          {!e04Loading && !e04Error && e04Matrix && (
            <>
              <div className="db-e04-filters" role="group" aria-label={tr('Lọc thao tác hàm và cột')}>
                <button
                  type="button"
                  className="db-pill-btn"
                  aria-pressed={e04Filter === 'all'}
                  onClick={() => setE04Filter('all')}
                >
                  {tr('Tất cả')} ({e04Counts.total})
                </button>
                <button
                  type="button"
                  className="db-pill-btn"
                  aria-pressed={e04Filter === 'static'}
                  onClick={() => setE04Filter('static')}
                >
                  {tr('Đọc/ghi tĩnh')} ({e04Counts.staticOps})
                </button>
                <button
                  type="button"
                  className="db-pill-btn"
                  aria-pressed={e04Filter === 'dynamic'}
                  onClick={() => setE04Filter('dynamic')}
                >
                  {tr('SQL động')} ({e04Counts.dynamicOps})
                </button>
                <button
                  type="button"
                  className="db-pill-btn"
                  aria-pressed={e04Filter === 'columns'}
                  onClick={() => setE04Filter('columns')}
                >
                  {tr('Có cột cụ thể')} ({e04Counts.withColumn})
                </button>
                <button
                  type="button"
                  className="db-pill-btn"
                  aria-pressed={e04Filter === 'transactions'}
                  onClick={() => setE04Filter('transactions')}
                >
                  {tr('Transaction')} ({e04Counts.withTransaction})
                </button>
                <button
                  type="button"
                  className="db-pill-btn"
                  aria-pressed={e04Filter === 'ambiguous'}
                  onClick={() => setE04Filter('ambiguous')}
                >
                  {tr('Schema mơ hồ')} ({e04Counts.ambiguousSchema})
                </button>
              </div>

              {e04FilteredEntries.length === 0 && !e04ShowUnresolvedDynamic ? (
                <p className="muted db-e04-status">{tr('Không có thao tác nào khớp bộ lọc hiện tại.')}</p>
              ) : (
                <div className="db-e04-table-wrap">
                  <table className="db-e04-table">
                    <thead>
                      <tr>
                        <th scope="col">{tr('Hàm / Vị trí')}</th>
                        <th scope="col">{tr('Bảng (Schema)')}</th>
                        <th scope="col">{tr('Cột')}</th>
                        <th scope="col">{tr('Thao tác')}</th>
                        <th scope="col">{tr('Nguồn & Loại')}</th>
                        <th scope="col">{tr('Transaction / Schema')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {e04ShowUnresolvedDynamic && e04UnresolvedQueries.map((dq) => (
                        <tr key={`unresolved-dyn:${dq.file}:${dq.line}`}>
                          <td>
                            <div className="db-e04-fn-cell">
                              <span className="db-e04-fn-name">{tr('Truy vấn SQL động')}</span>
                              <button
                                type="button"
                                className="db-e04-path mono"
                                title={`${dq.file}:${dq.line}`}
                                onClick={() => onOpenCode(dq.file, dq.line)}
                              >
                                {`${dq.file}:${dq.line}`}
                              </button>
                            </div>
                          </td>
                          <td>
                            <span className="muted">{tr('(Chưa phân giải bảng)')}</span>
                          </td>
                          <td className="mono">—</td>
                          <td>
                            <span className="db-crud-chip">?</span>
                          </td>
                          <td>
                            <span className="db-e04-source-badge is-dynamic">
                              {tr('SQL động · chưa phân giải')}
                            </span>
                          </td>
                          <td>
                            <span className="muted mono" title={dq.snippet}>
                              {dq.snippet ? dq.snippet.slice(0, 72) : tr('Không tự đoán bảng')}
                            </span>
                          </td>
                        </tr>
                      ))}
                      {e04ShowUnresolvedDynamic && e04UnresolvedQueries.length === 0 && e04FilteredEntries.length === 0 && (
                        <tr>
                          <td colSpan={6} className="muted">
                            {tr('Phát hiện {count} truy vấn SQL động chưa phân giải được bảng đích (không tự đoán bảng).', {
                              count: e04Counts.unresolvedDynamic
                            })}
                          </td>
                        </tr>
                      )}
                      {e04FilteredEntries.map((entry) => {
                        const filePath = entry.ref.file ?? entry.row.file
                        const lineNum = entry.ref.line ?? entry.row.line
                        const tx = entry.ref.transaction
                        return (
                          <tr key={entry.key}>
                            <td>
                              <div className="db-e04-fn-cell">
                                <span className="db-e04-fn-name">{entry.row.label || tr('(không rõ hàm)')}</span>
                                {filePath ? (
                                  <button
                                    type="button"
                                    className="db-e04-path mono"
                                    title={`${filePath}${lineNum ? `:${lineNum}` : ''}`}
                                    onClick={() => onOpenCode(filePath, lineNum ?? 1)}
                                  >
                                    {filePath}
                                    {lineNum ? `:${lineNum}` : ''}
                                  </button>
                                ) : (
                                  <span className="muted mono">{tr('(không rõ tệp)')}</span>
                                )}
                              </div>
                            </td>
                            <td>
                              <button
                                type="button"
                                className="db-crud-col"
                                title={entry.table.full_name}
                                aria-current={selectedTableId === entry.table.id ? 'true' : undefined}
                                onClick={() => handleSelectTable(entry.table.id)}
                              >
                                {entry.table.full_name}
                              </button>
                            </td>
                            <td className="mono">{entry.ref.column || '—'}</td>
                            <td>
                              <span className="db-crud-chip">{entry.ref.op || entry.cell.ops.join('')}</span>
                            </td>
                            <td>
                              <span className={`db-e04-source-badge${entry.isDynamic ? ' is-dynamic' : ' is-static'}`}>
                                {formatCrudSourceLabel(entry.ref)}
                              </span>
                            </td>
                            <td>
                              <div className="db-e04-meta-cell">
                                {tx && (
                                  <button
                                    type="button"
                                    className="db-e04-tx-btn mono"
                                    title={`${tx.file}:${tx.line_start}${tx.line_end ? `–${tx.line_end}` : ''}`}
                                    onClick={() => onOpenCode(tx.file, tx.line_start, tx.line_end ?? undefined)}
                                  >
                                    {`${tx.kind} L${tx.line_start}`}
                                  </button>
                                )}
                                {entry.ref.schema_ambiguous && (
                                  <span
                                    className="db-e04-ambig-badge"
                                    title={(entry.ref.schema_candidates ?? []).join(', ')}
                                  >
                                    {tr('Schema mơ hồ: {schemas}', {
                                      schemas: (entry.ref.schema_candidates ?? []).join(', ') || '?'
                                    })}
                                  </span>
                                )}
                                {!tx && !entry.ref.schema_ambiguous && <span className="muted">—</span>}
                              </div>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </section>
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
            <button type="button" className="db-toast-action" onClick={() => void handlePickExportDir()}>
              {tr('Đổi thư mục')}
            </button>
          )}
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
            <DbCopyButton
              className="db-toast-action"
              label={tr('Sao chép nội dung')}
              copied={exportCopy.copied}
              onClick={() => exportCopy.copy(exportToast.result.content as string)}
            />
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

      <div
        className={`db-body${obscuredRight > 0 ? ' has-floating' : ''}`}
        {...modePanelProps}
      >
        <DbEnumsProvider value={enumValues}>
        <DbDiagBadgeProvider value={diagBadges}>
        <DbQueryProvider value={searchable ? normalizedQuery : ''}>
        <DbCanvasProvider value={{ projectId, mode, viewKey: `${revision}:${reloadSeq}:${schemaFilter ?? ''}:${normalizedQuery}`, insetRight: paperMode ? 0 : obscuredRight, registerCapture, registerViewportApi }}>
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
                  enums={schema.enums}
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
                  initialCell={readDbSession(projectId).crudCell}
                  onCellChange={handleCrudCellChange}
                  transposeSignal={crudTransposeSig}
                />
              )}
              {mode === 'flows' && (
                <AccessFlowMode
                  expanded={fullscreen}
                  onExpandedChange={changeFullscreen}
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
                  tables={schemaTables}
                  relations={schemaRelations}
                  enumCount={(schema.enums ?? []).filter((item) => !schemaFilter || item.schema === schemaFilter).length}
                  diagnostics={diagnostics}
                  selectedTableId={selectedTableId}
                  onSelectTable={handleSelectTable}
                  onResetFilters={handleResetFilters}
                />
              )}
            </Suspense>
          </ErrorBoundary>
        )}
        </DbCanvasProvider>
        </DbQueryProvider>

        {inspectorOpen && (
          <DbTableInspector
            projectId={projectId}
            refreshKey={refreshKey}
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
            floating={
              isCanvasMode
                ? {
                    width: inspectorWidth,
                    onResize: (width, commit) => {
                      setInspectorWidth(width)
                      if (commit) storeInspectorWidth(width)
                    },
                    collapsed: inspectorCollapsed,
                    onToggleCollapse: () => setInspectorCollapsed((value) => !value)
                  }
                : undefined
            }
          />
        )}
        </DbDiagBadgeProvider>
        </DbEnumsProvider>
      </div>
    </div>
  )
}
