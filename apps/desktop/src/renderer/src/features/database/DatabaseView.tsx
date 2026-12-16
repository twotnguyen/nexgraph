import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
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
import { DbCanvasProvider } from './DbCanvasControls'
import { CANVAS_TARGET, stageSvg, SVG_TARGETS, visibleRect, type SvgStage } from './lib/capture'
import { DbCopyButton, useCopyFeedback } from './DbCopyButton'
import { DbDiagBadgeProvider } from './DbDiagBadge'
import { DbModeBar, modePanelId, modeTabId } from './DbModeBar'
import { DbTableInspector } from './DbTableInspector'
import { DB_MODES, DEFAULT_DB_MODE, readStoredMode, storeMode, type DbModeId } from './dbModes'
import { DbAnnotationsProvider } from './lib/dbAnnotations'
import { DbEnumsProvider, enumValuesByName } from './lib/dbEnums'
import { DbQueryProvider } from './lib/dbQuery'
import {
  patchDbSession,
  readDbData,
  readDbSession,
  reconcileSelection,
  writeDbData,
  type DbCrudCell,
  type DbInspectorTab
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

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return target.isContentEditable || target.closest('input, textarea, select, [contenteditable="true"]') !== null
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
  // Dải "chỉ mục cũ" tắt theo phiên và theo dự án; mở lại app thì nhắc lại.
  const [dismissedFor, setDismissedFor] = useState<string | null>(null)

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
    Promise.all([
      window.nexgraph.database.schema(projectId),
      window.nexgraph.database.diagnostics(projectId).catch(() => [] as DbDiagnostic[])
    ])
      .then(([schemaData, diagData]) => {
        if (!alive) return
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
  const [fullscreen, setFullscreen] = useState(false)
  const [announcement, setAnnouncement] = useState<Message | null>(null)
  const changeFullscreen = useCallback((next: boolean) => {
    setFullscreen(next)
    setAnnouncement(next ? msg('Đã bật toàn khung. Nhấn Esc để thoát.') : msg('Đã thoát toàn khung.'))
  }, [])

  // Phím tắt của thẻ: F bật/tắt toàn khung (không bắt khi đang gõ chữ hay tiêu điểm ở ngoài thẻ), Esc thoát toàn khung
  // trước rồi mới đóng bảng thông tin. Menu đang mở tự xử lý Esc của nó (`useMenu`).
  const ready = !loading && !error && schema?.status !== 'needs_reindex' && schema?.status !== 'empty' && (schema?.tables.length ?? 0) > 0
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      if (event.key === 'Escape') {
        if (fullscreen) changeFullscreen(false)
        else if (inspectorOpen) {
          setInspectorOpen(false)
          setSelectedTableId(null)
          setSelectedRelationId(null)
        }
        return
      }
      if (event.key.toLowerCase() !== 'f' || event.shiftKey || event.repeat || !ready) return
      const target = event.target
      const inView = target === document.body || (target instanceof globalThis.Node && rootRef.current?.contains(target))
      if (!inView || isTypingTarget(target)) return
      event.preventDefault()
      changeFullscreen(!fullscreen)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [fullscreen, inspectorOpen, ready, changeFullscreen])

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
      className={`db-view${paperMode ? ' db-paper-mode' : ''}${fullscreen ? ' is-fullscreen' : ''}${capturing ? ' is-capturing' : ''}`}
      data-paper-mode={paperMode ? 'true' : undefined}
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
        style={{ '--db-obscured': `${obscuredRight}px` } as CSSProperties}
        {...modePanelProps}
      >
        <DbEnumsProvider value={enumValues}>
        <DbDiagBadgeProvider value={diagBadges}>
        <DbQueryProvider value={searchable ? normalizedQuery : ''}>
        <DbCanvasProvider value={{ projectId, mode, viewKey: `${revision}:${reloadSeq}:${schemaFilter ?? ''}:${normalizedQuery}`, insetRight: paperMode ? 0 : obscuredRight, registerCapture }}>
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
