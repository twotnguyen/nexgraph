import type { AgentContextItem, AgentMode } from '@nexgraph/contracts/agent-types'
import type { GraphPagesStatus } from '@nexgraph/contracts/graph-pages'
import type { C4ProjectionMode } from '@nexgraph/contracts/m3-analysis'
import type { ArchPattern, Changes, ExportFormat, ExportScope, FocusBackEntry, FocusSelectionState, GraphEdge, GraphNode } from '@nexgraph/contracts/graph-types'
import type { PrDiffTourHunk } from '@nexgraph/contracts/m4-review'
import type { StudyNavigationState } from '@nexgraph/contracts/m4-views'
import type { CreatePinnedReportInput, CrossLinkEntity, CrossLinkTarget, ViewExportFormat } from '@nexgraph/contracts/view-shell'
import type { Viewport } from '@xyflow/react'
import { type Dispatch, type SetStateAction, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { UpgradeAdvisorView } from '../../../features/advisor/UpgradeAdvisorView'
import { TaskInspector } from '../../../features/agent/TaskInspector'
import type { AgentInspection } from '../../../features/agent/useAgentWorkbench'
import { ApiView, buildApiCsv, buildApiMarkdown, buildApiSvg, buildOpenApiYaml } from '../../../features/api/ApiView'
import { ArchitectureCanvas } from '../../../features/architecture/ArchitectureCanvas'
import { C4View } from '../../../features/c4/C4View'
import { CollabTab } from '../../../features/collab/CollabUi'
import type { CollabState } from '../../../features/collab/collab'
import { DatabaseView } from '../../../features/database/DatabaseView'
import type { ActiveEditor } from '../../../features/editor/activeEditor'
import type { EditorContextGetter } from '../../../features/editor/EditorTab'
import type { MultiBufferRequest } from '../../../features/editor/multiBuffer'
import { SplitEditor, type SplitEditorSelection } from '../../../features/editor/SplitEditor'
import type { FlowReturnAnchor } from '../../../features/flows/FlowStepPanel'
import { FlowsView } from '../../../features/flows/FlowsView'
import { GitDiffView } from '../../../features/git/GitDiffView'
import { GraphCanvas, type GraphOverlayPayload, type GraphViewportHandle } from '../../../features/graph/GraphCanvas'
import type { HighlightKind } from '../../../features/graph/kindStyle'
import { NodeContextMenu } from '../../../features/graph/NodeContextMenu'
import { NodeInspector } from '../../../features/graph/NodeInspector'
import { buildHistoryCsv, buildHistoryMarkdown, buildHistorySvg, HistoryView } from '../../../features/history/HistoryView'
import { InfraView } from '../../../features/infra/InfraView'
import { MapView } from '../../../features/map/MapView'
import { GraphPagesView } from '../../../features/pages/GraphPagesView'
import { buildOverviewCsv, buildOverviewMarkdown, buildOverviewSvg, ProjectOverviewTab } from '../../../features/project-overview/ProjectOverviewTab'
import { PrsView } from '../../../features/prs/PrsView'
import { ReportView } from '../../../features/report/ReportView'
import { ScreensView } from '../../../features/screens/ScreensView'
import {
  buildScreensCsv,
  buildScreensMarkdown,
  buildScreensMermaid,
  buildScreensSvg
} from '../../../features/screens/screensExport'
import { TechStackView } from '../../../features/stack/TechStackView'
import { buildStudyCsv, buildStudyMarkdown, buildStudySvg, StudyView } from '../../../features/study/StudyView'
import { FileView } from '../../../features/viewers/FileView'
import { MarkdownPreview } from '../../../features/viewers/MarkdownPreview'
import { MultiBufferView } from '../../../features/viewers/MultiBufferView'
import { tr } from '../../../i18n/strings'
import { getLocale } from '../../../shared/lib/locale'
import { type Message, msgText } from '../../../shared/lib/messages'
import { LegacyViewFrame } from '../../../shared/ui/LegacyViewFrame'
import { notify } from '../../../shared/ui/NotificationCenter'
import { sequenceToMermaid } from '../../../shared/ui/sequence/sequenceLabels'
import type { ViewAskContext } from '../../../shared/ui/ViewShell'
import { type DiffTab, diffKey, isMarkdownFile, MAIN_TABS, type MainTab, type OpenFile, type Tab } from './types'
import {
  closePreviewOverlay,
  openPreviewOverlay,
  pinPreviewSentence,
  registerCenterChatSlot,
  revokePreviewAccess,
  useChatPlacement,
  usePreviewOverlay
} from './useWorkspaceDockAndTasks'
import './WorkspaceMainViews.css'

interface WorkspaceMainViewsProps {
  projectId: string
  projectName: string
  revision: number
  hidden: boolean
  tab: Tab
  chatOpen?: boolean
  openSeq: number
  pagesStatus: GraphPagesStatus | null
  hasPages: boolean
  archParent?: string
  archPattern?: ArchPattern | null
  archLayerId?: string | null
  flowId?: number
  flowStepIndex?: number
  flowSiteByStep?: Record<number, number>
  flowReturnAnchor?: FlowReturnAnchor | null
  graphFocusMode?: boolean
  graphFocusBackStack?: FocusBackEntry[]
  graphFocusSelection?: FocusSelectionState | null
  studyNav?: StudyNavigationState
  studyInvRefreshKey?: number
  focus: string | null
  highlights: Record<string, HighlightKind>
  changes?: Changes | null
  overlay: GraphOverlayPayload | null
  restoreViewport?: (Viewport & { seq: number }) | null
  onViewportReady?: (api: GraphViewportHandle | null) => void
  onOverlayPageChange?: (pageIndex: number) => void
  notice: Message | null
  selected: GraphNode | null
  menu: { node: GraphNode; x: number; y: number } | null
  files: OpenFile[]
  multiBuffers: MultiBufferRequest[]
  previewFile?: string
  previewSide: string | null
  previewSideShown: boolean
  side: string | null
  sideShown: boolean
  readOnlyFiles: Record<string, boolean>
  lockedFiles: ReadonlySet<string>
  dirtyFiles?: ReadonlySet<string>
  activeEditor?: ActiveEditor | null
  viewerErrors: Record<string, string | null>
  inspections: AgentInspection[]
  collab: CollabState
  diffs: DiffTab[]
  feedback: Message | null
  onOpenProjects?: () => void
  onArchContextChange: (parent: string | undefined) => void
  onArchLayerChange?: (layerId: string | null) => void
  onFlowContextChange: (flowId: number | undefined) => void
  onFlowIdChange?: (flowId: number | null) => void
  onFlowStepIndexChange?: (index: number) => void
  onFlowSiteByStepChange?: (next: Record<number, number>) => void
  onFlowReturnAnchorChange?: (anchor: FlowReturnAnchor | null) => void
  onGraphFocusModeChange?: Dispatch<SetStateAction<boolean>>
  onGraphFocusBackStackChange?: Dispatch<SetStateAction<FocusBackEntry[]>>
  onGraphFocusSelectionChange?: Dispatch<SetStateAction<FocusSelectionState | null>>
  onStudyNavChange?: Dispatch<SetStateAction<StudyNavigationState>>
  onOpenNode: (node: GraphNode) => void
  onOpenNodeId: (id: string) => void
  onOpenCode: (file: string, line?: number, lineEnd?: number, column?: number) => void
  onOpenArch: (blockId: string) => void
  onSelectView: (view: MainTab) => void
  onOpenTour?: () => void
  onOpenSettings?: (page?: string) => void
  onOpenDiagnostics?: () => void
  onOpenDiff?: (file: string, staged: boolean, rev?: string, from?: string) => void
  reportSubView?: 'overview' | 'drift'
  reportSubViewRequest?: number
  onImpactById: (nodeId: string) => void
  onImpactNode: (node: GraphNode) => void
  onAskNex: (text: string, opts?: { mode?: AgentMode; context?: AgentContextItem; contexts?: AgentContextItem[] }) => void
  onAskNexView?: (context: ViewAskContext) => void
  onAskDrawView?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => Promise<unknown>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
  onAskGraph: (question: string) => void
  onSelectGraphNode: (node: GraphNode) => void
  onNodeContextMenu: (node: GraphNode, x: number, y: number) => void
  onClearOverlay: () => void
  onClearSelected: () => void
  onBackToRoot: () => void
  onCloseNodeMenu: () => void
  onFindPathFrom: (node: GraphNode) => void
  onOpenExport: (scope: ExportScope, format?: ExportFormat, label?: string) => void
  onCloseFile: (file: string) => void
  onDirtyChange: (file: string, dirty: boolean) => void
  onContextReady: (file: string, get: EditorContextGetter | null) => void
  onSplitFile: (file: string) => void
  onReadOnlyChange: (file: string, readOnly: boolean) => void
  onLoadError: (file: string, error: string | null) => void
  onSavedAs: (from: string, to: string) => void
  onCloseMulti: (request: MultiBufferRequest) => void
  onClosePreview: (file: string) => void
  onClosePreviewSide: () => void
  onCloseSide: () => void
  onCloseDiff: (diff: DiffTab) => void
  onDismissFeedback: () => void
}

function triggerTextDownload(filename: string, content: string, mime: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

/** Nội dung thẻ vùng giữa (tổng quan, đồ thị, kiến trúc, API, bản đồ, luồng, báo cáo, PR, editor tệp, xem trước, diff, multibuffer, chat vùng giữa và preview overlay cô lập bằng `inert`). */
export function WorkspaceMainViews(p: WorkspaceMainViewsProps) {
  const [graphEdges, setGraphEdges] = useState<GraphEdge[]>([])
  const [sideEditorState, setSideEditorState] = useState<{
    file: string
    activeLine: number | null
    selectedRange: SplitEditorSelection | null
  } | null>(null)
  const chatPlacement = useChatPlacement(p.projectId)
  const previewOverlay = usePreviewOverlay(p.projectId)
  const centerSlotRef = useRef<HTMLDivElement>(null)
  const backgroundRef = useRef<HTMLDivElement>(null)
  const overlayDialogRef = useRef<HTMLElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const [pinDraft, setPinDraft] = useState('')
  const [studyRevState, setStudyRevState] = useState<{
    projectId: string
    revision: number
    sourceRevision: string | null
  } | null>(null)
  const [docDriftSignal, setDocDriftSignal] = useState<{ view: 'overview' | 'drift'; seq: number }>({
    view: p.reportSubView ?? 'overview',
    seq: p.reportSubViewRequest ?? 0
  })
  const [prDiffMetaByKey, setPrDiffMetaByKey] = useState<
    Record<string, { hunk: PrDiffTourHunk; repoKey?: string | null; initialCursor?: { side?: 'left' | 'right'; line?: number } }>
  >({})
  const [cachedPrRepoKey, setCachedPrRepoKey] = useState<{ projectId: string; repoKey: string | null } | null>(null)
  const onAskNexRef = useRef(p.onAskNex)
  onAskNexRef.current = p.onAskNex

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ text?: string; mode?: AgentMode; context?: AgentContextItem }>).detail
      if (!detail || typeof detail.text !== 'string') return
      onAskNexRef.current?.(detail.text, {
        ...(detail.mode ? { mode: detail.mode } : {}),
        ...(detail.context ? { context: detail.context } : {})
      })
    }
    window.addEventListener('nexgraph:ask-nex', handler)
    return () => window.removeEventListener('nexgraph:ask-nex', handler)
  }, [])

  const openPrHunkInDiff = useCallback(
    (filePath: string, line?: number, hunk?: PrDiffTourHunk, repoKey?: string | null) => {
      if (!p.onOpenDiff) {
        p.onOpenCode(filePath, line ?? (hunk ? Math.max(1, hunk.new_start) : undefined))
        return
      }
      const rev = hunk?.head_sha
      const from = hunk?.old_path ?? undefined
      const key = diffKey({ file: filePath, staged: false, rev, from })
      const effectiveRepoKey = repoKey ?? (cachedPrRepoKey?.projectId === p.projectId ? cachedPrRepoKey.repoKey : undefined)
      if (hunk) {
        setPrDiffMetaByKey((prev) => ({
          ...prev,
          [key]: {
            hunk,
            ...(effectiveRepoKey !== undefined ? { repoKey: effectiveRepoKey } : {}),
            initialCursor: { side: 'right', line: Math.max(1, line ?? hunk.new_start ?? 1) }
          }
        }))
        if (!effectiveRepoKey && typeof window.nexgraph.prs?.status === 'function') {
          const pid = p.projectId
          void window.nexgraph.prs.status(pid).then((st) => {
            const rk = st.repo ?? null
            setCachedPrRepoKey({ projectId: pid, repoKey: rk })
            setPrDiffMetaByKey((prev) =>
              prev[key] ? { ...prev, [key]: { ...prev[key], repoKey: rk } } : prev
            )
          }).catch((err: unknown) => {
            notify(
              tr('Không lấy được thông tin kho GitHub của dự án ({err}).', {
                err: err instanceof Error ? err.message : String(err)
              })
            )
          })
        }
      }
      p.onOpenDiff(filePath, false, rev, from)
    },
    [p, cachedPrRepoKey]
  )

  useEffect(() => {
    if (p.reportSubViewRequest !== undefined || p.reportSubView !== undefined) {
      setDocDriftSignal((prev) => ({
        view: p.reportSubView ?? prev.view,
        seq: p.reportSubViewRequest ?? prev.seq
      }))
    }
  }, [p.reportSubView, p.reportSubViewRequest])

  useEffect(() => {
    const onOpenDocDrift = () => {
      setDocDriftSignal((prev) => ({ view: 'drift', seq: prev.seq + 1 }))
      p.onSelectView('report')
    }
    window.addEventListener('nexgraph:open-doc-drift', onOpenDocDrift)
    return () => window.removeEventListener('nexgraph:open-doc-drift', onOpenDocDrift)
  }, [p])
  const currentStudySourceRevision =
    studyRevState && studyRevState.projectId === p.projectId
      ? studyRevState.revision === p.revision
        ? studyRevState.sourceRevision
        : `${studyRevState.sourceRevision ?? 'rev'}@${p.revision}`
      : null
  const changedFilesKey = (p.changes?.changed_files ?? []).map((f) => f.path).join('\0')
  const loadLocalWiki = useCallback(
    (pid: string) => {
      const fn = window.nexgraph.graphPages?.localWiki
      if (!fn) return Promise.resolve({ offline: true, pages: [], stale_pages: [], glossary: [] })
      const changedFiles = changedFilesKey ? changedFilesKey.split('\0') : []
      return fn(pid, {
        ...(changedFiles.length > 0 ? { changedFiles } : {}),
        lang: getLocale()
      })
    },
    [changedFilesKey]
  )

  const showCenterChat = chatPlacement === 'center' && p.chatOpen !== false

  useLayoutEffect(() => {
    if (!showCenterChat) {
      registerCenterChatSlot(p.projectId, null)
      return
    }
    const slotEl = centerSlotRef.current
    registerCenterChatSlot(p.projectId, slotEl)
    return () => registerCenterChatSlot(p.projectId, null, slotEl)
  }, [p.projectId, showCenterChat])

  const previewHandleId = previewOverlay?.handleId
  useEffect(() => {
    void previewHandleId
    setPinDraft('')
  }, [previewHandleId])

  // J10 (PageInert): đặt thuộc tính `inert` lên mọi vùng nền khi mở preview overlay để bàn phím/screen reader không lọt ra sau.
  useEffect(() => {
    if (!previewOverlay) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const touched: { el: HTMLElement; hadAttr: boolean; prevInert: boolean }[] = []
    const applyInert = (el: HTMLElement | null) => {
      if (!el || overlayDialogRef.current?.contains(el) || el.contains(overlayDialogRef.current)) return
      touched.push({ el, hadAttr: el.hasAttribute('inert'), prevInert: Boolean(el.inert) })
      el.inert = true
      el.setAttribute('inert', '')
    }
    applyInert(backgroundRef.current)
    const shell = backgroundRef.current?.closest('.workspace-shell')
    if (shell) {
      for (const selector of ['.ws-part-rail', '.ws-part-sidebar', '.ws-part-dock', '.ws-head', '.ws-tabs']) {
        shell.querySelectorAll<HTMLElement>(selector).forEach((el) => applyInert(el))
      }
    }
    overlayDialogRef.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closePreviewOverlay(p.projectId)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      for (const { el, hadAttr, prevInert } of touched) {
        el.inert = prevInert
        if (!hadAttr) el.removeAttribute('inert')
      }
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      if (prev?.isConnected) prev.focus()
    }
  }, [previewOverlay, p.projectId])
  useEffect(() => {
    const editor = p.activeEditor
    const sideFile = p.side
    if (!p.sideShown || !sideFile || !editor || editor.file !== sideFile) {
      setSideEditorState(null)
      return
    }
    const readSelection = (): SplitEditorSelection | null => {
      const sel = editor.handle.getSelection?.()
      return sel && sel.text.trim().length > 0
        ? { file: sideFile, lineStart: sel.start, lineEnd: sel.end, text: sel.text }
        : null
    }
    setSideEditorState({
      file: sideFile,
      activeLine: editor.handle.getPosition?.()?.line ?? null,
      selectedRange: readSelection()
    })
    const offCursor = editor.handle.onCursor?.((line) => {
      setSideEditorState((prev) => ({
        file: sideFile,
        activeLine: line,
        selectedRange: prev?.file === sideFile ? prev.selectedRange : readSelection()
      }))
    })
    const offSelection = editor.handle.onSelection?.(() => {
      const nextSelection = readSelection()
      setSideEditorState((prev) => ({
        file: sideFile,
        activeLine: prev?.file === sideFile ? prev.activeLine : (editor.handle.getPosition?.()?.line ?? null),
        selectedRange: nextSelection
      }))
    })
    return () => {
      offCursor?.()
      offSelection?.()
    }
  }, [p.sideShown, p.side, p.activeEditor])
  const openTabOrCrossLink = (tabId: string) => {
    if (MAIN_TABS.includes(tabId as MainTab)) {
      p.onSelectView(tabId as MainTab)
    } else if (tabId === 'changes' || tabId === 'history') {
      p.onCrossLink?.(tabId)
    }
  }
  const handleOverviewExport = async (format: ViewExportFormat, data: Parameters<typeof buildOverviewMarkdown>[0]) => {
    const safeName = (p.projectName || data.project_name || 'nexgraph-project').replace(/[^a-zA-Z0-9_-]+/g, '-')
    if (format === 'markdown') {
      triggerTextDownload(`${safeName}-overview.md`, buildOverviewMarkdown(data), 'text/markdown;charset=utf-8')
    } else if (format === 'csv') {
      triggerTextDownload(`${safeName}-overview.csv`, buildOverviewCsv(data), 'text/csv;charset=utf-8')
    } else if (format === 'svg') {
      triggerTextDownload(`${safeName}-overview.svg`, buildOverviewSvg(data), 'image/svg+xml;charset=utf-8')
    } else if (format === 'png') {
      await window.nexgraph.exporter?.png?.(p.projectId, undefined, { mode: 'overview', hiRes: true })
    }
  }
  const handleApiExport = async (
    format: ViewExportFormat,
    payload: Parameters<NonNullable<Parameters<typeof ApiView>[0]['onExport']>>[1]
  ) => {
    const safeName = (p.projectName || 'nexgraph-api').replace(/[^a-zA-Z0-9_-]+/g, '-')
    if (format === 'openapi') {
      const exported = await window.nexgraph.apiRoutes?.export?.(p.projectId, { format: 'openapi' }).catch(() => null)
      const content = exported?.content || buildOpenApiYaml(payload.catalog, p.projectName)
      const filename = exported?.filename || `${safeName}-openapi.yaml`
      triggerTextDownload(filename, content, 'application/yaml;charset=utf-8')
    } else if (format === 'markdown') {
      const exported = await window.nexgraph.apiRoutes?.export?.(p.projectId, { format: 'markdown' }).catch(() => null)
      const content = exported?.content || buildApiMarkdown(payload.catalog)
      const filename = exported?.filename || `${safeName}-api-routes.md`
      triggerTextDownload(filename, content, 'text/markdown;charset=utf-8')
    } else if (format === 'csv') {
      triggerTextDownload(`${safeName}-api.csv`, buildApiCsv(payload.catalog), 'text/csv;charset=utf-8')
    } else if (format === 'mermaid') {
      const mmd = payload.sequence
        ? (payload.sequence.mermaid || sequenceToMermaid(payload.sequence.detail))
        : 'sequenceDiagram\n  Note over Client,Server: Chọn một endpoint để xuất sequence\n'
      triggerTextDownload(`${safeName}-route-sequence.mmd`, mmd, 'text/plain;charset=utf-8')
    } else if (format === 'svg') {
      triggerTextDownload(`${safeName}-api.svg`, buildApiSvg(payload.catalog), 'image/svg+xml;charset=utf-8')
    } else if (format === 'png') {
      await window.nexgraph.exporter?.png?.(p.projectId, undefined, { mode: 'api', hiRes: true })
    }
  }
  const handleScreensExport = async (
    format: ViewExportFormat,
    data: Parameters<typeof buildScreensMarkdown>[0]
  ) => {
    const safeName = (p.projectName || 'nexgraph-screens').replace(/[^a-zA-Z0-9_-]+/g, '-')
    if (format === 'mermaid') {
      triggerTextDownload(`${safeName}-screens.mmd`, buildScreensMermaid(data), 'text/plain;charset=utf-8')
    } else if (format === 'markdown') {
      triggerTextDownload(`${safeName}-screens.md`, buildScreensMarkdown(data), 'text/markdown;charset=utf-8')
    } else if (format === 'csv') {
      triggerTextDownload(`${safeName}-screens.csv`, buildScreensCsv(data), 'text/csv;charset=utf-8')
    } else if (format === 'svg') {
      triggerTextDownload(`${safeName}-screens.svg`, buildScreensSvg(data), 'image/svg+xml;charset=utf-8')
    } else if (format === 'png') {
      await window.nexgraph.exporter?.png?.(p.projectId, undefined, { mode: 'screens', hiRes: true })
    }
  }
  const handleHistoryExport = async (
    format: ViewExportFormat,
    data: Parameters<typeof buildHistoryMarkdown>[0]
  ) => {
    const safeName = (p.projectName || 'nexgraph-history').replace(/[^a-zA-Z0-9_-]+/g, '-')
    if (format === 'markdown') {
      triggerTextDownload(`${safeName}-history.md`, buildHistoryMarkdown(data), 'text/markdown;charset=utf-8')
    } else if (format === 'csv') {
      triggerTextDownload(`${safeName}-hotspots.csv`, buildHistoryCsv(data), 'text/csv;charset=utf-8')
    } else if (format === 'svg') {
      triggerTextDownload(`${safeName}-hotspots.svg`, buildHistorySvg(data), 'image/svg+xml;charset=utf-8')
    } else if (format === 'png') {
      await window.nexgraph.exporter?.png?.(p.projectId, undefined, { mode: 'history', hiRes: true })
    }
  }
  const handleStudyExport = async (
    format: ViewExportFormat,
    data: Parameters<typeof buildStudyMarkdown>[0]
  ) => {
    const safeName = (p.projectName || 'nexgraph-study').replace(/[^a-zA-Z0-9_-]+/g, '-')
    if (format === 'markdown') {
      triggerTextDownload(`${safeName}-study.md`, buildStudyMarkdown(data), 'text/markdown;charset=utf-8')
    } else if (format === 'csv') {
      triggerTextDownload(`${safeName}-study.csv`, buildStudyCsv(data), 'text/csv;charset=utf-8')
    } else if (format === 'svg') {
      triggerTextDownload(`${safeName}-study.svg`, buildStudySvg(data), 'image/svg+xml;charset=utf-8')
    } else if (format === 'png') {
      await window.nexgraph.exporter?.png?.(p.projectId, undefined, { mode: 'study', hiRes: true })
    }
  }
  return (
    <>
      <div ref={backgroundRef} className="ws-main-background">
      {showCenterChat && (
        <section className="ws-center-chat" aria-label={tr('Khung trò chuyện ở vùng giữa')}>
          <div ref={centerSlotRef} className="ws-center-chat-slot" />
        </section>
      )}
      <div className="ws-center-tabs" hidden={showCenterChat}>
      {p.tab === 'overview' && (
        <ProjectOverviewTab
          projectId={p.projectId}
          projectName={p.projectName}
          revision={p.revision}
          loadOverview={(pid) => window.nexgraph.overview.get(pid, getLocale())}
          onOpenCode={(file, line) => p.onOpenCode(file, line)}
          onOpenTab={openTabOrCrossLink}
          onOpenTour={p.onOpenTour}
          onAskNex={p.onAskNexView}
          onAskDraw={p.onAskDrawView}
          onPinReport={p.onPinReport ? async (item) => { await p.onPinReport?.(item) } : undefined}
          onCrossLink={p.onCrossLink}
          onReindex={p.onReindex}
          onExport={handleOverviewExport}
        />
      )}
      {p.tab === 'pages' && p.pagesStatus && p.hasPages && (
        <LegacyViewFrame viewId="pages" title="Sơ đồ" summary="Các trang sơ đồ HTML sinh từ đồ thị dự án (cộng đồng, luồng gọi, sơ đồ đã ghim)" projectId={p.projectId} confidence="INFERRED" metricKeys={['files', 'functions', 'routes']} revision={p.revision}
          onAskNex={p.onAskNexView} onAskDraw={p.onAskDrawView} onPinReport={p.onPinReport}>
          <GraphPagesView projectId={p.projectId} status={p.pagesStatus} revision={p.revision}
            loadLocalWiki={window.nexgraph.graphPages?.localWiki ? loadLocalWiki : undefined}
            onOpenCode={(file, line) => p.onOpenCode(file, line)}
            onImpact={p.onImpactById}
            onAsk={p.onAskNex} />
        </LegacyViewFrame>
      )}
      {p.tab === 'api' && (
        <ApiView
          projectId={p.projectId}
          projectName={p.projectName}
          revision={p.revision}
          onOpenCode={(file, line) => p.onOpenCode(file, line)}
          onOpenTab={openTabOrCrossLink}
          onAskNex={p.onAskNexView}
          onAskDraw={p.onAskDrawView}
          onPinReport={p.onPinReport ? async (item) => { await p.onPinReport?.(item) } : undefined}
          onCrossLink={p.onCrossLink}
          onReindex={p.onReindex}
          onExport={handleApiExport}
        />
      )}
      {p.tab === 'arch' && (
        <LegacyViewFrame viewId="arch-canvas" title="Kiến trúc" summary="Khối kiến trúc, tầng và phụ thuộc giữa chúng suy ra từ đồ thị mã nguồn" projectId={p.projectId} confidence="INFERRED" metricKeys={['files', 'functions', 'health']} revision={p.revision}
          onAskNex={p.onAskNexView} onAskDraw={p.onAskDrawView} onPinReport={p.onPinReport}>
        <ArchitectureCanvas key={`${p.archParent ?? 'root'}:${p.openSeq}`} projectId={p.projectId} projectName={p.projectName} revision={p.revision}
          changes={p.changes}
          initialParent={p.archParent} onParentChange={p.onArchContextChange} onOpenNode={p.onOpenNodeId}
          onOpenCode={p.onOpenCode} onOpenProjects={p.onOpenProjects}
          pattern={p.archPattern} initialLayerId={p.archLayerId} onLayerChange={p.onArchLayerChange}
          onOpenTab={openTabOrCrossLink}
          onOpenDiagnostics={p.onOpenDiagnostics}
          onAskNex={p.onAskNexView}
          onAskDraw={p.onAskDrawView}
          onPinReport={p.onPinReport ? async (item) => { await p.onPinReport?.(item) } : undefined}
          onCrossLink={p.onCrossLink}
          onReindex={p.onReindex} />
        </LegacyViewFrame>
      )}
      {p.tab === 'c4' && (
        <C4View
          projectId={p.projectId}
          projectName={p.projectName}
          revision={p.revision}
          loadC4={(pid, lvl, proj?: C4ProjectionMode) =>
            window.nexgraph.c4.get(pid, { level: lvl, lang: getLocale(), ...(proj !== undefined ? { projection: proj } : {}) })
          }
          onOpenCode={(file, line) => p.onOpenCode(file, line)}
          onOpenNode={p.onOpenNodeId}
          onOpenTab={openTabOrCrossLink}
          onAskNex={p.onAskNexView}
          onAskDraw={p.onAskDrawView}
          onPinReport={p.onPinReport ? async (item) => { await p.onPinReport?.(item) } : undefined}
          onCrossLink={p.onCrossLink}
          onReindex={p.onReindex}
        />
      )}
      {p.tab === 'stack' && (
        <TechStackView
          projectId={p.projectId}
          projectName={p.projectName}
          revision={p.revision}
          loadTechStack={(pid) => window.nexgraph.stack.get(pid, { lang: getLocale(), sections: ['usage', 'deprecations'] })}
          onOpenCode={(file, line) => p.onOpenCode(file, line)}
          onOpenTab={openTabOrCrossLink}
          onAskNex={p.onAskNexView}
          onAskDraw={p.onAskDrawView}
          onPinReport={p.onPinReport ? async (item) => { await p.onPinReport?.(item) } : undefined}
          onCrossLink={p.onCrossLink}
          onReindex={p.onReindex}
        />
      )}
      {p.tab === 'infra' && (
        <InfraView
          projectId={p.projectId}
          projectName={p.projectName}
          revision={p.revision}
          loadInfra={(pid) => window.nexgraph.infra.get(pid, getLocale())}
          onOpenCode={(file, line) => p.onOpenCode(file, line)}
          onOpenTab={openTabOrCrossLink}
          onAskNex={p.onAskNexView}
          onAskDraw={p.onAskDrawView}
          onPinReport={p.onPinReport ? async (item) => { await p.onPinReport?.(item) } : undefined}
          onCrossLink={p.onCrossLink}
          onReindex={p.onReindex}
        />
      )}
      {p.tab === 'screens' && (
        <ScreensView
          projectId={p.projectId}
          projectName={p.projectName}
          revision={p.revision}
          loadBundle={(pid) => window.nexgraph.screens.bundle(pid, { lang: getLocale(), sections: 'props', includeEvents: true })}
          onOpenCode={(file, line) => p.onOpenCode(file, line)}
          onOpenTab={openTabOrCrossLink}
          onAskNex={p.onAskNexView}
          onAskDraw={p.onAskDrawView}
          onPinReport={p.onPinReport ? async (item) => { await p.onPinReport?.(item) } : undefined}
          onCrossLink={p.onCrossLink}
          onExport={handleScreensExport}
          onReindex={p.onReindex}
        />
      )}
      {p.tab === 'map' && (
        <LegacyViewFrame viewId="map" title="Bản đồ dự án" summary="Bản đồ thư mục, cụm chức năng và vùng thay đổi của dự án" projectId={p.projectId} confidence="EXTRACTED" metricKeys={['files', 'loc', 'functions']} revision={p.revision}
          onAskNex={p.onAskNexView} onAskDraw={p.onAskDrawView} onPinReport={p.onPinReport}>
          <MapView projectId={p.projectId} revision={p.revision} changes={p.changes} onOpenNode={p.onOpenNodeId} onOpenCode={p.onOpenCode} onOpenArch={p.onOpenArch} />
        </LegacyViewFrame>
      )}
      {p.tab === 'flows' && (
        <LegacyViewFrame viewId="flows" title="Luồng xử lý" summary="Các luồng gọi hàm từ điểm vào đến tầng dữ liệu" projectId={p.projectId} confidence="INFERRED" metricKeys={['routes', 'functions', 'tests']} revision={p.revision}
          onAskNex={p.onAskNexView} onAskDraw={p.onAskDrawView} onPinReport={p.onPinReport}>
          <FlowsView projectId={p.projectId} revision={p.revision} initialFlowId={p.flowId} openRequest={p.openSeq}
            onSelectedFlowChange={p.onFlowContextChange} onSelectedFlowIdChange={p.onFlowIdChange}
            selectedStepIndex={p.flowStepIndex} onSelectedStepChange={p.onFlowStepIndexChange}
            selectedSiteByStep={p.flowSiteByStep} onSelectedSiteByStepChange={p.onFlowSiteByStepChange}
            returnAnchor={p.flowReturnAnchor} onReturnAnchorChange={p.onFlowReturnAnchorChange}
            onOpenCode={p.onOpenCode} onOpenNode={p.onOpenNodeId} />
        </LegacyViewFrame>
      )}
      {p.tab === 'database' && (
        <LegacyViewFrame viewId="database" title="Cơ sở dữ liệu" summary="Lược đồ bảng, quan hệ và luồng truy cập dữ liệu từ mã nguồn" projectId={p.projectId} confidence="EXTRACTED" metricKeys={['tables', 'routes', 'files']} revision={p.revision}
          onAskNex={p.onAskNexView} onAskDraw={p.onAskDrawView} onPinReport={p.onPinReport}>
          <DatabaseView projectId={p.projectId} revision={p.revision} onOpenCode={p.onOpenCode} onOpenNode={p.onOpenNodeId} />
        </LegacyViewFrame>
      )}
      {p.tab === 'graph' && (
        <>
          <LegacyViewFrame viewId="graph" title="Đồ thị tri thức" summary="Đồ thị nút mã nguồn và quan hệ gọi, import, kế thừa của dự án" projectId={p.projectId} confidence="EXTRACTED" metricKeys={['files', 'functions', 'loc']} revision={p.revision}
          onAskNex={p.onAskNexView} onAskDraw={p.onAskDrawView} onPinReport={p.onPinReport}>
          <GraphCanvas projectId={p.projectId} revision={p.revision} startNodeId=".#repository" focusNodeId={p.focus} highlights={p.highlights}
            focusMode={p.graphFocusMode}
            onFocusModeChange={p.onGraphFocusModeChange}
            focusBackStack={p.graphFocusBackStack}
            onFocusBackStackChange={p.onGraphFocusBackStackChange}
            focusSelection={p.graphFocusSelection}
            onFocusSelectionChange={p.onGraphFocusSelectionChange}
            onSelect={p.onSelectGraphNode}
            onAskSelection={(nodes) => {
              p.onAskNex(
                tr('Giải thích {n} nút đã chọn trên đồ thị và mối liên hệ giữa chúng.', { n: nodes.length }),
                {
                  mode: 'ask',
                  context: {
                    kind: 'view',
                    viewId: 'graph-selection',
                    title: tr('Vùng chọn đồ thị ({n} nút)', { n: nodes.length }),
                    summary: nodes.slice(0, 5).map((n) => n.label).join(', '),
                    entityIds: nodes.map((n) => n.id)
                  }
                }
              )
            }}
            onNodeContextMenu={p.onNodeContextMenu}
            overlay={p.overlay} onOverlayPageChange={p.onOverlayPageChange}
            onViewportReady={p.onViewportReady} restoreViewport={p.restoreViewport}
            onClearOverlay={p.onClearOverlay}
            onPaneClick={p.onClearSelected}
            onBackToRoot={p.onBackToRoot}
            onOpenCode={(file, line, lineEnd, column) => p.onOpenCode(file, line, lineEnd, column)}
            onEdgesLoaded={setGraphEdges}
            insetRight={p.selected ? 312 : 0} />
          </LegacyViewFrame>
          {p.notice && <p role="status" className="path-notice">{msgText(p.notice)}</p>}
          {p.selected && <NodeInspector node={p.selected} onOpenCode={p.onOpenCode} projectId={p.projectId} edges={graphEdges} onOpenNode={p.onOpenNode} onClose={p.onClearSelected} />}
          {p.menu && (
            <NodeContextMenu node={p.menu.node} x={p.menu.x} y={p.menu.y} onClose={p.onCloseNodeMenu}
              onFindPath={p.onFindPathFrom}
              onImpact={p.onImpactNode}
              onExport={(n) => p.onOpenExport({ kind: 'node', value: n.id })} />
          )}
        </>
      )}
      {p.tab === 'prs' && (
        <LegacyViewFrame viewId="prs" title="Pull request" summary="Các pull request của dự án và vùng mã chúng chạm tới" projectId={p.projectId} confidence="EXTRACTED" metricKeys={['files', 'tests', 'health']} revision={p.revision}
          onAskNex={p.onAskNexView} onAskDraw={p.onAskDrawView} onPinReport={p.onPinReport}>
          <PrsView
            projectId={p.projectId}
            onOpenNode={p.onOpenNodeId}
            onOpenCode={(file, line) => p.onOpenCode(file, line)}
            onOpenHunk={(hunk) => openPrHunkInDiff(hunk.file_path, hunk.new_start, hunk)}
            onOpenDiff={(filePath, line, hunk) => openPrHunkInDiff(filePath, line, hunk)}
          />
        </LegacyViewFrame>
      )}
      {p.tab === 'report' && (
        <ReportView projectId={p.projectId} projectName={p.projectName} revision={p.revision} onOpenNode={p.onOpenNodeId} onOpenCode={p.onOpenCode} onAsk={p.onAskGraph}
          initialSubView={docDriftSignal.view}
          subViewRequest={docDriftSignal.seq}
          onOpenHunk={(ref) => {
            if (p.onOpenDiff) {
              p.onOpenDiff(ref.file, false, ref.head_sha ?? undefined, ref.base_sha ?? undefined)
            } else {
              p.onOpenCode(ref.file, 1)
            }
          }}
          onExportMarkdown={() => p.onOpenExport({ kind: 'all' }, 'markdown')}
          onExportCommunity={(id, label) => p.onOpenExport({ kind: 'community', value: id }, 'html', label)}
          onOpenUpgrades={() => p.onSelectView('upgrades')}
          onOpenView={openTabOrCrossLink} />
      )}
      {p.tab === 'history' && (
        <HistoryView
          projectId={p.projectId}
          projectName={p.projectName}
          revision={p.revision}
          onOpenCode={(file, line, lineEnd) => p.onOpenCode(file, line, lineEnd)}
          onOpenTab={openTabOrCrossLink}
          onAskNex={p.onAskNexView}
          onAskDraw={p.onAskDrawView}
          onPinReport={p.onPinReport ? async (item) => { await p.onPinReport?.(item) } : undefined}
          onCrossLink={p.onCrossLink}
          onExport={handleHistoryExport}
          onReindex={p.onReindex}
        />
      )}
      {p.tab === 'study' && (
        <StudyView
          projectId={p.projectId}
          projectName={p.projectName}
          revision={p.revision}
          currentSourceRevision={currentStudySourceRevision}
          navigationState={p.studyNav}
          investigationRefreshKey={p.studyInvRefreshKey}
          onNavigationStateChange={p.onStudyNavChange}
          onLoadInvestigations={window.nexgraph.study?.listInvestigations}
          onSaveInvestigation={window.nexgraph.study?.saveInvestigation}
          onDeleteInvestigation={window.nexgraph.study?.deleteInvestigation}
          onDataLoaded={(data) => {
            setStudyRevState({
              projectId: p.projectId,
              revision: p.revision,
              sourceRevision: data.source_revision ?? null
            })
          }}
          onGradeChallenge={(() => {
            const fn = window.nexgraph.study?.gradeChallenge
            return fn
              ? (
                  challengeId: string,
                  submittedNodeId: string,
                  opts?: { currentRevision?: string; lang?: 'vi' | 'en' }
                ) => {
                  const currentRevision = opts?.currentRevision ?? currentStudySourceRevision ?? undefined
                  return fn(p.projectId, challengeId, submittedNodeId, {
                    ...(currentRevision ? { currentRevision } : {}),
                    ...(opts?.lang ? { lang: opts.lang } : {})
                  })
                }
              : undefined
          })()}
          onOpenCode={(file, line, lineEnd) => p.onOpenCode(file, line, lineEnd)}
          onOpenNode={p.onOpenNodeId}
          onOpenTab={openTabOrCrossLink}
          onAskNex={p.onAskNexView}
          onAskDraw={p.onAskDrawView}
          onPinReport={p.onPinReport ? async (item) => { await p.onPinReport?.(item) } : undefined}
          onCrossLink={p.onCrossLink}
          onExport={handleStudyExport}
          onReindex={p.onReindex}
        />
      )}
      {p.tab === 'upgrades' && (
        <LegacyViewFrame viewId="upgrades" title="Nâng cấp" summary="Điểm sức khoẻ 4 trục và gợi ý nâng cấp 3 cấp độ cho dự án" projectId={p.projectId} confidence="INFERRED" metricKeys={['files', 'tests', 'functions']} revision={p.revision}
          onAskNex={p.onAskNexView} onAskDraw={p.onAskDrawView} onPinReport={p.onPinReport}>
          <UpgradeAdvisorView
            projectId={p.projectId}
            projectName={p.projectName}
            revision={p.revision}
            onOpenCode={(file, line) => p.onOpenCode(file, line)}
            onOpenNode={p.onOpenNodeId}
            onOpenDatabase={() => p.onSelectView('database')}
            onOpenSettings={p.onOpenSettings ? () => p.onOpenSettings?.('ai') : undefined}
            onAskNex={p.onAskNex}
          />
        </LegacyViewFrame>
      )}
      {p.files.map((f) => (
        <FileView key={f.file} projectId={p.projectId} file={f.file} line={f.line} column={f.column} lineEnd={f.lineEnd} revealRequest={f.seq}
          active={!p.hidden && (p.tab === `file:${f.file}` || (p.tab === `preview:${f.file}` && !isMarkdownFile(f.file)))}
          locked={p.lockedFiles.has(f.file)}
          onClose={() => p.onCloseFile(f.file)} onDirtyChange={p.onDirtyChange} onContextReady={p.onContextReady}
          onSplit={() => p.onSplitFile(f.file)}
          onOpenFile={(file, line, column) => p.onOpenCode(file, line, undefined, column)}
          onAskNex={p.onAskNex}
          onReadOnlyChange={p.onReadOnlyChange}
          onLoadError={p.onLoadError}
          onSavedAs={p.onSavedAs} />
      ))}
      {p.multiBuffers.map((request) => (
        <MultiBufferView key={request.id} projectId={p.projectId} request={request}
          active={!p.hidden && p.tab === `multi:${request.id}`} onClose={() => p.onCloseMulti(request)} onDirtyChange={p.onDirtyChange}
          lockedFiles={p.lockedFiles} onOpenFile={(file, line) => p.onOpenCode(file, line)}
          fetchExcerptPage={request.fetchExcerptPage}
          onShareToNex={(items) => {
            if (items.length === 0) return
            p.onAskNex(
              tr('Giải thích và đối chiếu {count} đoạn mã đã chọn từ MultiBuffer.', { count: items.length }),
              { mode: 'ask', contexts: items }
            )
          }} />
      ))}
      {p.previewFile && isMarkdownFile(p.previewFile) && (() => {
        const previewPath = p.previewFile
        return (
          <MarkdownPreview key={previewPath} projectId={p.projectId} file={previewPath} active={!p.hidden}
            loadError={p.viewerErrors[previewPath]} readOnly={p.readOnlyFiles[previewPath] !== false}
            onClose={() => p.onClosePreview(previewPath)} onOpenFile={p.onOpenCode} />
        )
      })()}
      {p.previewSideShown && p.previewSide && isMarkdownFile(p.previewSide) && (
        <MarkdownPreview key={`side:${p.previewSide}`} projectId={p.projectId} file={p.previewSide} active={!p.hidden}
          loadError={p.viewerErrors[p.previewSide]} readOnly={p.readOnlyFiles[p.previewSide] !== false}
          side onClose={p.onClosePreviewSide} onOpenFile={p.onOpenCode} />
      )}
      {p.sideShown && !p.previewSideShown && p.side && (() => {
        const sideFile = p.side
        const sideActiveLine = (sideEditorState?.file === sideFile ? sideEditorState.activeLine : null)
          ?? p.files.find((f) => f.file === sideFile)?.line
          ?? null
        const sideSelectedRange = sideEditorState?.file === sideFile ? sideEditorState.selectedRange : null
        return (
          <SplitEditor
            key={sideFile}
            projectId={p.projectId}
            file={sideFile}
            locked={p.lockedFiles.has(sideFile)}
            isDirty={p.dirtyFiles?.has(sideFile) ?? false}
            activeLine={sideActiveLine}
            selectedRange={sideSelectedRange}
            onRevealRange={(file, lineStart, lineEnd) => p.onOpenCode(file, lineStart, lineEnd)}
            onSyncScrollLine={(file, lineStart, lineEnd) => {
              if (p.activeEditor?.file === file && p.activeEditor.handle.revealLines) {
                p.activeEditor.handle.revealLines(lineStart, lineEnd)
              } else {
                p.onOpenCode(file, lineStart, lineEnd)
              }
            }}
            onSendToNex={(sel) => {
              p.onAskNex(
                tr('Giải thích đoạn mã {file}:{start}-{end}:\n```\n{text}\n```', {
                  file: sel.file,
                  start: sel.lineStart,
                  end: sel.lineEnd,
                  text: sel.text
                }),
                {
                  mode: 'ask',
                  context: {
                    kind: 'file',
                    file: sel.file,
                    start: sel.lineStart,
                    end: sel.lineEnd,
                    text: sel.text
                  }
                }
              )
            }}
            onClose={p.onCloseSide}
          />
        )
      })()}
      {p.inspections.filter((inspection) => p.tab === `task:${inspection.id}`).map((inspection) => (
        <TaskInspector
          key={inspection.id}
          inspection={inspection}
          onPreview={(req) => { openPreviewOverlay(p.projectId, req) }}
        />
      ))}
      {p.tab === 'collab' && p.collab.role === 'guest' && p.collab.file && <CollabTab key={p.collab.file} file={p.collab.file} />}
      {p.diffs.filter((d) => p.tab === diffKey(d)).map((d) => {
        const key = diffKey(d)
        const prMeta = prDiffMetaByKey[key]
        const diffRepoKey = prMeta?.repoKey ?? (cachedPrRepoKey?.projectId === p.projectId ? cachedPrRepoKey.repoKey : null)
        return (
          <GitDiffView key={key} projectId={p.projectId} file={d.file} staged={d.staged} rev={d.rev} from={d.from}
            initialCursor={prMeta?.initialCursor}
            prHunk={prMeta?.hunk ?? null}
            prRepoKey={diffRepoKey}
            onClose={() => {
              setPrDiffMetaByKey((prev) => {
                if (!prev[key]) return prev
                const next = { ...prev }
                delete next[key]
                return next
              })
              p.onCloseDiff(d)
            }}
            onOpenFile={() => p.onOpenCode(d.file)}
            onOpenNode={p.onOpenNodeId}
            onOpenCode={(file, line) => p.onOpenCode(file, line)}
            onAskNex={(text) => p.onAskNex(text, { mode: 'ask' })} />
        )
      })}
      {p.feedback && (
        <div className="ws-feedback">
          <span role="alert">{msgText(p.feedback)}</span>
          <button type="button" className="ws-icon-button" aria-label={tr('Đóng thông báo')} onClick={p.onDismissFeedback}>×</button>
        </div>
      )}
      </div>
      </div>
      {previewOverlay && (
        <div
          className="ws-preview-overlay-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) closePreviewOverlay(p.projectId)
          }}
        >
          <section
            ref={overlayDialogRef}
            className="ws-preview-overlay"
            role="dialog"
            aria-modal="true"
            aria-label={previewOverlay.title || previewOverlay.file}
          >
            <header className="ws-preview-overlay-head">
              <strong className="mono">{previewOverlay.title || previewOverlay.file}</strong>
              <button
                type="button"
                onClick={() => {
                  p.onOpenCode(previewOverlay.file, previewOverlay.line, previewOverlay.lineEnd)
                  closePreviewOverlay(p.projectId)
                }}
              >
                {tr('Mở ở tab')}
              </button>
              <button
                type="button"
                onClick={() => revokePreviewAccess(p.projectId, { handleId: previewOverlay.handleId, file: previewOverlay.file })}
              >
                {tr('Thu hồi quyền xem')}
              </button>
              <button
                type="button"
                aria-label={tr('Đóng xem trước')}
                onClick={() => closePreviewOverlay(p.projectId)}
              >
                ×
              </button>
            </header>
            <div className="ws-preview-overlay-body">
              {previewOverlay.kind === 'image' ? (
                previewOverlay.imageUrl ? (
                  <img src={previewOverlay.imageUrl} alt={previewOverlay.title || previewOverlay.file} />
                ) : (
                  <FileView
                    projectId={p.projectId}
                    file={previewOverlay.file}
                    line={previewOverlay.line ?? 1}
                    active
                    onClose={() => closePreviewOverlay(p.projectId)}
                    onDirtyChange={p.onDirtyChange}
                    onAskNex={p.onAskNex}
                    onOpenFile={(file, line) => p.onOpenCode(file, line)}
                  />
                )
              ) : previewOverlay.kind === 'diff' && previewOverlay.before !== undefined && previewOverlay.after !== undefined ? (
                <TaskInspector
                  inspection={{
                    id: previewOverlay.handleId,
                    title: previewOverlay.title,
                    file: previewOverlay.file,
                    before: previewOverlay.before,
                    after: previewOverlay.after
                  }}
                />
              ) : previewOverlay.kind === 'document' && isMarkdownFile(previewOverlay.file) ? (
                <MarkdownPreview
                  projectId={p.projectId}
                  file={previewOverlay.file}
                  active
                  readOnly
                  onClose={() => closePreviewOverlay(p.projectId)}
                  onOpenFile={p.onOpenCode}
                />
              ) : previewOverlay.text !== undefined ? (
                <pre className="mono">{previewOverlay.text}</pre>
              ) : (
                <FileView
                  projectId={p.projectId}
                  file={previewOverlay.file}
                  line={previewOverlay.line ?? 1}
                  lineEnd={previewOverlay.lineEnd}
                  active
                  onClose={() => closePreviewOverlay(p.projectId)}
                  onDirtyChange={p.onDirtyChange}
                  onAskNex={p.onAskNex}
                  onOpenFile={(file, line) => p.onOpenCode(file, line)}
                />
              )}
            </div>
            <footer className="ws-preview-overlay-pins">
              <input
                type="text"
                aria-label={tr('Câu trọng tâm')}
                placeholder={tr('Ghim câu trọng tâm…')}
                value={pinDraft}
                onChange={(event) => setPinDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && pinDraft.trim()) {
                    event.preventDefault()
                    pinPreviewSentence(p.projectId, pinDraft)
                    setPinDraft('')
                  }
                }}
              />
              <button
                type="button"
                disabled={!pinDraft.trim()}
                onClick={() => {
                  pinPreviewSentence(p.projectId, pinDraft)
                  setPinDraft('')
                }}
              >
                {tr('Ghim câu trọng tâm')}
              </button>
              {previewOverlay.pinnedSentences.map((sentence) => (
                <span key={sentence} className="agent-attachment">{sentence}</span>
              ))}
            </footer>
          </section>
        </div>
      )}
    </>
  )
}
