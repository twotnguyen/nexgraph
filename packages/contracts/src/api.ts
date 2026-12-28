import type { EngineStatus } from './engine-status'
import type { UpdateState } from './update-types'
import type { AgentId, IntegrationOptions, IntegrationPlan } from './integration-types'
import type { DetectedAgent } from './runtime-agents'
import type { SemanticChunkProvenance, SemanticExplorePageResult, SemanticSavedSlice, SemanticSearchCursor, SemanticSearchMode, SemanticSearchStatus, VectorProvenanceStatus } from './semantic-search-types'
import type {
  AnchorAnnotation,
  AnchorRebindStatus,
  AstRuleDefinition,
  AstRuleScanResult,
  C4ProjectionMode,
  CouplingReport,
  DiagramDiffResult,
  DiagramDirectEditPatch,
  DiagramInputFormat,
  DiagramIr,
  DiagramKind,
  DiagramPlanSuggestion,
  DiagramReviewResult,
  DiagnosticOrigin,
  DiagnosticSeverity,
  DocContributionItem,
  FlowMotifsComparisonResult,
  HyperedgeLayerData,
  InfraDeploymentView,
  NodeHideSimulationResult,
  OfflineExportFormat,
  OfflineExportManifest,
  OfflineExportRunResult,
  RoleGraphDirection,
  RoleMetricKind,
  RoleMetricsReport,
  RoleProjectionUnit,
  RuntimeDiffStatus,
  RuntimeStaticDiffResult,
  RuntimeTraceDeleteResult,
  RuntimeTraceFormat,
  RuntimeTraceImportPreview,
  RuntimeTraceImportRequest,
  RuntimeTraceImportResult,
  RuntimeTraceRun,
  StoryFilmstripData,
  TaintSimulationResult,
  TaintSliceDirection,
  TaintSliceResult,
  TaintTraceResult,
  TracebackInvestigationResult,
  UnifiedDiagnosticsResult
} from './m3-analysis'
import type {
  AgentActivityTimeline, AgentContextItem, AgentContextPreviewResult, AgentEvent, AgentMode, AgentSessionUsageDetails, AiConsentTarget, ApprovalRequest, AuthEventView, AuthPromptView, BranchPreviewResult, CompactionPreviewResult, ContextBudgetBreakdown, CustomProvider, DeliveryQueueItem, DeliveryQueueKind, ForkSessionRequest, ModelInfo, ProviderInfo,
  LocalModelInfo, AgentPromptOptions, AgentExecutionSettings, AgentSessionInfo, AgentSessionSnapshot,
  ProjectCommands, AgentCheckpointInfo, AgentRollbackResult, AgentEditorState, HunkRollbackPreview, HunkRollbackResult, NexAccountsView, NexAuthStartView, NexAuthStatusView, RuntimeCapabilitiesReport, SessionArtifactReadResult, SessionDeliveryState, SessionRewindResult, ToolPolicyMetadataView, WorkspaceTrustStatus
} from './agent-types'
import type {
  AffectedOptions, AffectedResult, AiSettings,
  ArchDelta, ArchDeltaOptions, ArchEvidence, ArchPattern, ArchView, ArchViewOptions, AskOptions, AskResult, CallersOptions, CallersResult, Changes, Citation, CloneOptions, CodeSlice,
  CommunityViewResult, ContextRequestOptions, CycleOptions, DeadCodeReport, EdgeEvidenceDetail, EngineEvent, ExplainOptions, ExportFormat, ExportOptions, ExportResult, ExportScope,
  FileGrepResult, FileOutlineResult, ContextPack, TourStep, FlowDetail, FlowList, FlowQuery, GitMergeDriverStatus, GraphifyRcConfig, HealthScore, ImpactOfOptions, ImplementationsResult, ImportCycles,
  IndexStartResult, PathsOptions, ProjectMap, DocSection, GraphNode, GraphNodeDetail, GraphReport, GraphStats, IndexOptions, Job, NeighborQuery, Neighborhood,
  NodeExplain, NodeImpact, PartialExtractionInfo, PathResult, ProjectSummary, PushRequest, PushResult, ReadingOrderGoal, RefreshResult, ScanInfo, ScanOptions, ScipStatsResult, SearchHit,
  SemanticTwinData, SourceAddOptions, SourceItem, SymbolProfileData, TestsForResult, VerifyCitationClickResult, VerifyOptions, WatcherStatus, WhisperModelInfo, WhisperModelName
} from './graph-types'
import type { IndexSources } from './graph-types'
import type {
  AnswerRating, Lessons, MemoryAddOptions, MemoryAddResult, MemoryDeleteResult, MemoryItem, MemoryKind, MemoryPatch,
  MemoryQuery, MemoryRecall
} from './graph-types'
import type { GlobalExportResult, GlobalGraph, GlobalMember, GlobalSearchHit } from './graph-types'
import type { PrAvailability, PrDetail, PrFilterOptions, PrList } from './graph-types'
import type {
  AstSearchOptions, AstSearchResult, ModelRoutingView, NarrativeOptions, NarrativeResult, NarrativeTarget,
  ProjectAiSettings, SemanticEstimate, SemanticRunOptions, SemanticTarget, TopoOrderDirection, TopoOrderOptions, TopoOrderResult
} from './graph-types'
import type { DiagramValidateInput, DiagramValidateResult, GraphPagesStatus, GraphPageSelection, GraphPageShortcutEvent, LocalWikiData, PinDiagramRequest, PinDiagramResult } from './graph-pages'
import type { CreatePinnedReportInput, PinnedReportItem, TabPrefItem } from './view-shell'
import type {
  DbAccessFlowDetail,
  DbAccessFlowList,
  DbAnnotation,
  DbAnnotationKind,
  DbConceptualModel,
  DbDataDictionary,
  DbCrudGroup,
  DbCrudMatrix,
  DbDependencyOrder,
  DbDfd,
  DbDfdLevel,
  DbDiagnostic,
  DbExportOptions,
  DbExportResult,
  DbSchemaGraph,
  DbTableUsage
} from './db-types'
import type { AdvisorAnalyzeOptions, AdvisorReport, UpgradeStatus } from './advisor-types'
import type { ApiRouteSequence, ApiRoutesCatalog, ApiRoutesExportResult, ProjectOverviewData } from './overview-api'
import type { C4Level, C4ModelData, InfraConfigData, PatternCompareData, TechStackData } from './m2-views'
import type {
  ArchBaselineRecord,
  ArchRuleScope,
  ArchRuleSetPayload,
  ArchRuleViolation,
  ArchRulesCheckResult,
  CochangeResult,
  DeadCodeResult,
  DocDriftReport,
  PrDiffTourResult,
  PrReviewGoal,
  PrRiskBreakdownItem,
  PrTriageResult,
  ReadPrHunkInput,
  VerifyChanges
} from './m4-review'
import type {
  GitHistoryData,
  GradeChallengeResult,
  ReportBundleExportFormat,
  ReportBundleExportResult,
  SavedTrail,
  SaveStudyInvestigationInput,
  SaveTrailPayload,
  StudyInvestigationItem,
  StudyPlanData,
  StudyProgressInput,
  StudyProgressResult
} from './m4-views'
import type {
  AgentFormRequest,
  BatchQueryRequest,
  BatchQueryResult,
  BatchQueryStep,
  DebugSnapshotPayload,
  DesignTokensPayload,
  EvalSummaryPayload,
  GlobalContractItem,
  GlobalContractsResult,
  ObservedHttpDiffReport,
  ObservedHttpStatus,
  ReleaseManifestEntry,
  ReleaseManifestPayload,
  SubagentTaskTree,
  TabularInspectInput,
  TabularInspectResult,
  ToolCatalogEntry,
  VoiceTranscribeResult
} from './m5-extensions'
import type {
  ComponentTreeData,
  CrossServiceTraceView,
  ScreensBundleData,
  ScreensStoryboardData,
  StateManagementData,
  UserJourneysData
} from './m3-screens'

export type FileRevision = { mtimeMs: number; version: string }
export type FileContent = FileRevision & {
  text: string
  eol: '\n' | '\r\n'
  bom: boolean
  readOnly: boolean
  reason?: 'too_large' | 'not_text'
}
export type WriteOpts = {
  eol: '\n' | '\r\n'
  bom: boolean
  /** Phiên bản từ lúc đọc hoặc `null` nếu tệp phải chưa tồn tại. */
  expectedVersion?: string | null
  expectedMtimeMs?: number
}

export type ProjectDirectory = {
  entries: { path: string; name: string; kind: 'directory' | 'file' }[]
  truncated: boolean
}

/** Tìm trong tệp (⌘⇧F). `include`/`exclude`: glob cách nhau dấu phẩy. */
export type TextSearchQuery = { query: string; regex?: boolean; caseSensitive?: boolean; wholeWord?: boolean; include?: string; exclude?: string }
/** `column` tính từ 1; `preview` là dòng chứa (cắt quanh chỗ khớp nếu dài), bắt đầu ở ký tự `previewStart` của dòng. */
export type TextSearchMatch = { line: number; column: number; length: number; preview: string; previewStart: number }
export type TextSearchResult = { files: { file: string; matches: TextSearchMatch[] }[]; truncated: boolean }
export type TextReplaceResult = { files: number; replacements: number; skipped: string[] }
/** Kết quả language server: dòng/cột tính từ 1 như Monaco. */
export type LspLocation = { file: string; line: number; column: number }
/** `kind`: CompletionItemKind của LSP (1–25). */
export type LspCompletionItem = {
  label: string
  kind: number
  detail?: string
  insertText: string
  sortText?: string
  filterText?: string
  documentation?: LspMarkup
  textEdit?: LspTextEdit
  additionalTextEdits?: LspTextEdit[]
}
/** Phạm vi LSP tính từ 0; vị trí truyền vào các phương thức editor vẫn tính từ 1. */
export type LspPosition = { line: number; character: number }
export type LspRange = { start: LspPosition; end: LspPosition }
export type LspDiagnostic = { range: LspRange; severity?: number; message: string; source?: string; code?: string | number; tags?: number[] }
export type LspTextEdit = { range: LspRange; newText: string }
export type LspWorkspaceEdit = Record<string, LspTextEdit[]>
export type LspDocumentSymbol = { name: string; kind: number; range: LspRange; selectionRange: LspRange; children?: LspDocumentSymbol[] }
export type LspWorkspaceSymbol = { name: string; kind: number; file: string; range: LspRange; containerName?: string }
/** Mục phân cấp lời gọi; `data` do server tạo và phải gửi lại nguyên vẹn cho incoming/outgoing. */
export type LspCallHierarchyItem = { name: string; kind: number; file: string; range: LspRange; selectionRange: LspRange; detail?: string; data?: unknown }
export type LspCallHierarchyCall = { from: LspCallHierarchyItem; fromRanges: LspRange[] }
export type LspMarkup = string | { kind: 'plaintext' | 'markdown'; value: string }
export type LspSignatureHelp = {
  signatures: { label: string; documentation?: LspMarkup; parameters?: { label: string | [number, number]; documentation?: LspMarkup }[]; activeParameter?: number }[]
  activeSignature?: number
  activeParameter?: number
}
export type LspCodeAction = { title: string; kind?: string; edit: LspWorkspaceEdit }
export type LspDiagnosticsEvent = { projectId: string; file: string; diagnostics: LspDiagnostic[] }
export type TerminalEvent = { id: number; type: 'data'; data: string } | { id: number; type: 'exit'; code: number }
export type TaskDefinition = {
  label: string
  command: string
  args?: string[]
  type?: 'shell' | 'process'
  cwd?: string
  env?: Record<string, string>
  /** Chữ ký do main cấp trong `tasks:resolve`; renderer chỉ chuyển tiếp, không tự đặt. */
  signature?: string
}
/** `status`: chữ trạng thái của `git status --porcelain` (M, A, D, R, C, U, ? cho tệp mới chưa theo dõi). */
export type GitFileChange = { path: string; status: string; from?: string; added?: number | null; deleted?: number | null }
export type GitStatus = {
  repo: boolean; branch: string | null; staged: GitFileChange[]; unstaged: GitFileChange[]; conflicts: GitFileChange[]
  upstream: string | null; ahead: number; behind: number; remote: string | null
  lastCommit: { sha: string; subject: string; message: string; hasParent: boolean; pushed: boolean } | null
}
export type GitCommit = { sha: string; parents: string[]; subject: string; author: string; time: number; refs: string }
export type GitHunk = { id: string; header: string; oldStart: number; newStart: number }
export type GitStash = { ref: string; message: string }
/** `head`: mã commit đầy đủ; `current`: worktree chứa thư mục dự án đang mở; `prunable`: thư mục đã mất khỏi đĩa. */
export type GitWorktree = { path: string; head: string; branch: string | null; detached: boolean; locked: boolean; prunable: boolean; main: boolean; current: boolean }
export type GitBlameLine = { line: number; sha: string; author: string; time: number; summary: string; uncommitted: boolean }
/** Điểm dừng theo tệp (đường dẫn tương đối dự án → các dòng, tính từ 1). */
export type DebugBreakpoint = { line: number; enabled: boolean; condition?: string; hitCondition?: string; logMessage?: string }
export type DebugBreakpoints = Record<string, DebugBreakpoint[]>
export type DebugEvaluation = { result: string; variablesReference: number }
export type DebugModule = { id: number | string; name: string; path?: string | null; version?: string | null }
export type DebugLoadedSource = { name?: string; path?: string | null; sourceReference?: number }
export type DebugEvent =
   | { type: 'state'; state: 'starting' | 'running' | 'stopped' | 'terminated'; reason?: string; threadId?: number }
   | { type: 'output'; category: string; text: string }
  | { type: 'notice'; target: 'modules' | 'loadedSources'; code?: string; detail?: string; text?: string }
/** `file` null khi khung ngăn xếp nằm ngoài dự án (thư viện, mã nội bộ). */
export type DebugFrame = { id: number; name: string; file: string | null; line: number; column: number }
export type DebugScope = { name: string; variablesReference: number; expensive: boolean }
export type DebugVariable = { name: string; value: string; type: string; variablesReference: number }
/** Cấu hình gỡ lỗi đọc từ `.vscode/launch.json` hoặc `.zed/debug.json` (đã bỏ loại chưa hỗ trợ); `source` là đường dẫn tương đối của tệp. */
export type DebugConfigInfo = { name: string; source: string; kind: 'node' | 'python'; request: 'launch' | 'attach' }
/** Cộng tác LAN: lời chào máy chia sẻ gửi khi có người nối vào. */
export type CollabHello = { file: string; host: string }
export type CollabEvent =
  | { type: 'message'; data: Uint8Array }
  | { type: 'peers'; count: number }
  | { type: 'joined' }
  | { type: 'closed'; reason?: 'too_many_failures' }
/** Extension nạp từ thư mục: theme (biến màu) và lệnh khai báo (không chạy mã của extension). */
export type ExtensionTheme = { id: string; name: string; appearance: 'light' | 'dark'; colors: Record<string, string> }
export type ExtensionCommand = { id: string; title: string; action: { type: 'insertText'; text: string } | { type: 'runCommands'; commands: string[] } }
export type ExtensionInfo = { id: string; name: string; version: string; description: string; themes: ExtensionTheme[]; commands: ExtensionCommand[] }

export type HostCommand = { name: string; arg?: unknown }
/** Lệnh do menu hệ thống (File/Edit/View) gửi sang renderer. */
export type AppMenuAction = { id: string }
/** Thao tác thu phóng toàn cửa sổ (Contextual App Zoom). */
export type WindowZoomAction = 'in' | 'out' | 'reset'

/** API mà preload phơi ra renderer qua `window.nexgraph`. Lỗi từ engine là đối tượng `{ name, code, message }` (không phải Error: contextBridge làm mất thuộc tính của Error). */
/** Lỗi refresh nền do watcher gửi sang renderer; main đã gộp lỗi lặp. */
export type WatchFailure = { projectId: string; message: string }

export interface NexGraphApi {
  /** Chỉ có khi chạy trong extension (nền Code-OSS): thư mục đang mở và lệnh mở tệp bằng editor của nền. */
  host?: {
    folder: string | null
    openFile(file: string, line?: number, lineEnd?: number): Promise<void>
    /** Thẻ cần mở đầu tiên (do lệnh của nền chọn). */
    initialView?: string
    /** Lệnh đã mở webview Code-OSS, gồm cả lệnh chuyển thẻ và công cụ. */
    initialCommand?: HostCommand
    /** Lệnh từ giao diện của nền hoặc từ view khác: `view:<thẻ>`, `panel:<tên>`, `export`, `overview`, `settings`, `highlight` (kèm `arg`). Trả về hàm huỷ đăng ký. */
    onCommand(cb: (name: string, arg?: unknown) => void): () => void
    /** Gửi một lệnh sang tab NexGraph chính (dùng từ view Trợ lý AI). */
    emit(name: string, arg?: unknown): Promise<void>
  }
  engine: {
    status(): Promise<EngineStatus>
    restart(): Promise<void>
    /** Công cụ ngoài có trên máy: `{ ffmpeg, faster_whisper, git, gh, yt_dlp }`. */
    tools(): Promise<Record<string, boolean>>
    /** Trả về hàm huỷ đăng ký. */
    onStatus(cb: (s: EngineStatus) => void): () => void
  }
  project: {
    /** Hộp thoại chọn thư mục; `null` khi người dùng huỷ. */
    pickFolder(): Promise<string | null>
    open(path: string): Promise<ProjectSummary>
    /** Trích đường dẫn thật của tệp/thư mục kéo thả qua `webUtils.getPathForFile`. */
    pathForFile(file: File): string
    /** Mở thư mục được kéo thả (H-07: xác nhận trên bản đóng gói); trả `null` nếu người dùng huỷ. */
    openDropped(file: File): Promise<ProjectSummary | null>
    list(): Promise<ProjectSummary[]>
    /** Gỡ đăng ký tại ứng dụng. Mở lại cùng thư mục sẽ dùng lại đồ thị đã lưu. */
    remove(projectId: string): Promise<void>
  }
  /** Hộp thoại mở tệp cho menu File. `relative` có giá trị khi tệp nằm trong dự án đã cho. */
  file?: {
    pickOpen(projectId?: string): Promise<{ path: string; relative?: string } | null>
  }
  /** Tạo cửa sổ NexGraph mới (menu File → New Window) và điều khiển cửa sổ hiện tại. */
  window?: {
    openNew(): Promise<void>
    /** Windows/Linux: thanh trên cùng của app thay thanh tiêu đề native (nút ☰ + vùng kéo + chừa chỗ nút cửa sổ). macOS: false. */
    customTitlebar?: boolean
    /** Đổi màu nút thu nhỏ/phóng to/đóng theo theme (chỉ có tác dụng khi `customTitlebar`). Màu hex hoặc rgb(). */
    setTitlebarColors?(colors: { color: string; symbolColor: string }): Promise<void>
    /** Bật/tắt chế độ toàn màn hình của cửa sổ hiện tại (trả về trạng thái mới). */
    toggleFullscreen?(): Promise<boolean>
    /** Thu phóng mức zoom cửa sổ hiện tại theo bước 0.5 hoặc đặt lại về 0 (trả về mức zoom mới). */
    zoom?(action: WindowZoomAction): Promise<number>
  }
  /** Menu hệ thống File/Edit/View do main dựng; renderer đăng ký để chạy lệnh. */
  menu?: {
    onAction(cb: (action: AppMenuAction) => void): () => void
    /** Đổi nhãn menu native theo ngôn ngữ UI (main dựng lại thanh menu). */
    setLocale(locale: 'vi' | 'en'): Promise<void>
    /** Mở menu ứng dụng dạng popup tại toạ độ trong cửa sổ (nút ☰ khi `window.customTitlebar`). */
    popup?(at: { x: number; y: number }): Promise<void>
    /** Đồng bộ phím tắt 1 bước hiện hành sang menu native (chỉ hiển thị, không tranh bắt phím). */
    syncAccelerators?(accelerators: Record<string, string>): Promise<void>
  }
  /** Màn Giấy phép mã nguồn mở: đọc `THIRD_PARTY_LICENSES.md` đã đóng gói (Resources) hoặc ở gốc repo khi dev. */
  licenses?: {
    read(): Promise<{ text: string; path: string }>
  }
  /** Thông tin phiên bản cho mục Giới thiệu trong Cài đặt. */
  app?: {
    version(): Promise<string>
  }
  /** Tự động kiểm tra, tải (kèm xác thực SHA-512), cài đặt và khởi động lại bản mới (Windows & macOS). */
  update?: {
    getState(): Promise<UpdateState>
    check(): Promise<UpdateState>
    download(): Promise<UpdateState>
    installAndRestart(): Promise<void>
    openReleasePage(): Promise<void>
    dismiss(): Promise<UpdateState>
    onState(cb: (state: UpdateState) => void): () => void
  }
  index: {
    scan(projectId: string, opts?: ScanOptions): Promise<ScanInfo>
    start(projectId: string, opts?: IndexOptions): Promise<IndexStartResult>
    /** Lựa chọn lập chỉ mục đã lưu theo dự án (hộp thoại mở lại đúng trạng thái). */
    options(projectId: string): Promise<IndexOptions | null>
    status(jobId: string): Promise<Job>
    cancel(jobId: string): Promise<void>
    /** Lập chỉ mục tăng dần; `status: 'skipped'` khi đang lập chỉ mục đầy đủ hoặc đang refresh. */
    refresh(projectId: string): Promise<RefreshResult>
    /** Đọc cấu hình `.graphifyrc` trong gốc dự án (an toàn qua `resolveInside`, CH-19). */
    readGraphifyRc(projectId: string): Promise<GraphifyRcConfig>
    /** Ghi cấu hình `.graphifyrc` trong gốc dự án (an toàn qua `resolveInside`, CH-19). */
    writeGraphifyRc(projectId: string, config: GraphifyRcConfig): Promise<GraphifyRcConfig>
    /** Danh sách model Whisper (đóng gói sẵn `small` INT8 + tuỳ chọn `base`/`tiny` + tải On-Demand `medium`/`large-v3`, 1D). */
    listWhisperModels(): Promise<WhisperModelInfo[]>
    /** Tải On-Demand model Whisper vào `<userData>/models/` có kiểm SHA-256 (1D). */
    downloadWhisperModel(model: WhisperModelName): Promise<WhisperModelInfo>
    onEvent(cb: (e: EngineEvent) => void): () => void
  }
  graph: {
    stats(projectId: string, opts?: { sections?: string[] | string }): Promise<GraphStats & { eval?: EvalSummaryPayload }>
    neighbors(projectId: string, q: NeighborQuery): Promise<Neighborhood>
    node(projectId: string, id: string, opts?: { sections?: string[] | string; anchor?: string; readingLevel?: 'plain' | 'technical' }): Promise<GraphNodeDetail>
    implementations?(projectId: string, opts: { node: string; line?: number; argCount?: number }): Promise<ImplementationsResult>
    scip?(projectId: string): Promise<ScipStatsResult>
    code(projectId: string, file: string, start?: number, end?: number): Promise<CodeSlice>
    search(projectId: string, q: string, opts?: { kinds?: string[]; limit?: number; mode?: SemanticSearchMode; explain?: boolean }): Promise<SearchHit[]>
    callers?(projectId: string, opts: CallersOptions): Promise<CallersResult>
    architecture(
      projectId: string,
      parent?: string | (Omit<ArchViewOptions, 'view'> & {
        view?: ArchViewOptions['view'] | 'story'
        sections?: string[] | string
        scope?: string
        lang?: 'vi' | 'en'
        detail?: number
        mode?: '2d' | '3d' | 'list'
        webglAvailable?: boolean
        reducedMotion?: boolean
        selectedId?: string
        sceneId?: string
        communityFilter?: string
        relationFilter?: string
        searchQuery?: string
        evidenceOnly?: boolean
      })
    ): Promise<ArchView>
    community?(projectId: string, cid: string, opts?: { limit?: number; includeBoundary?: boolean; sections?: string[] | string }): Promise<CommunityViewResult>
    archEvidence(projectId: string, from: string, to: string, limit?: number): Promise<ArchEvidence[]>
    archPattern(projectId: string, lang?: 'vi' | 'en'): Promise<ArchPattern>
    /** `refresh: false` chỉ đọc, không cập nhật đồ thị trước; `includeHttp` mặc định `true` (W2.6). */
    changes(projectId: string, opts?: { refresh?: boolean; includeHttp?: boolean; includeCochange?: boolean; scope?: string; window?: string }): Promise<Changes>
    /** `lang` là ngôn ngữ UI hiện tại: câu hỏi/lý do do engine sinh theo ngôn ngữ đó. */
    report(projectId: string, lang?: 'vi' | 'en'): Promise<GraphReport>
    explain(projectId: string, nodeId: string, opts?: ExplainOptions): Promise<NodeExplain>
    section(projectId: string, nodeId: string, opts?: { includeContributions?: boolean }): Promise<DocSection>
    paths(projectId: string, nodeIds: string[], opts?: PathsOptions): Promise<PathResult>
    impactOf(
      projectId: string,
      nodeId?: string,
      opts?: ImpactOfOptions & {
        includeCochange?: boolean
        scope?: string
        window?: string
        files?: string[]
        minCoChanges?: number
        minCoupling?: number
      }
    ): Promise<NodeImpact>
    affected(projectId: string, opts: AffectedOptions): Promise<AffectedResult>
    testsFor(projectId: string, nodeId: string, opts?: { includePaths?: boolean }): Promise<TestsForResult>
    ask(projectId: string, question: string, opts?: AskOptions): Promise<AskResult>
    /** Tính lại cộng đồng (khối kiến trúc) trên đồ thị đã có. */
    recluster(projectId: string): Promise<{ communities: number }>
    flows(projectId: string, opts?: FlowQuery): Promise<FlowList>
    flow(
      projectId: string,
      flowId: number,
      opts?: {
        view?: 'bfs' | 'code_order' | 'cross_service' | 'motifs' | 'runtime_diff'
        include_boundaries?: boolean
        depth?: number
        include_guards?: boolean
        include_effects?: boolean
        includeRuntime?: boolean
        runId?: string
        compare?: number
      }
    ): Promise<FlowDetail>
    flowMotifs?(
      projectId: string,
      opts: { flowAId: number; flowBId?: number; hideUtility?: boolean; hideTest?: boolean; minLength?: number }
    ): Promise<FlowMotifsComparisonResult>
    trace?(
      projectId: string,
      opts?: {
        flowId?: number
        entry?: string
        includeHttp?: boolean
        view?: 'cross_service' | 'motifs' | 'runtime_diff' | 'default' | string
        includeBoundaries?: boolean
        depth?: number
        includeGuards?: boolean
        includeEffects?: boolean
        includeRuntime?: boolean
        runId?: string
        compare?: number
      }
    ): Promise<unknown>
    semanticTwin?(projectId: string, opts: { nodeId?: string; file?: string }): Promise<SemanticTwinData>
    symbolProfile?(projectId: string, opts: { nodeId?: string; label?: string; file?: string; kind?: string; anchor?: string; readingLevel?: 'plain' | 'technical' }): Promise<SymbolProfileData>
    fileOutline?(projectId: string, path: string, opts?: { offset?: number; limit?: number }): Promise<FileOutlineResult>
    fileGrep?(projectId: string, opts: { pattern: string; path?: string; include?: string; literal?: boolean; caseSensitive?: boolean; limit?: number; enclosing?: boolean }): Promise<FileGrepResult>
    tour(projectId: string, lang?: 'vi' | 'en'): Promise<{ steps: TourStep[] }>
    locate(projectId: string, file: string, line: number): Promise<{ node: GraphNode; partial_extraction?: PartialExtractionInfo | null }>
    context(projectId: string, question: string, budget?: number, opts?: ContextRequestOptions & { nodeId?: string; file?: string; limit?: number }): Promise<ContextPack>
    map(projectId: string, opts?: { parent?: string; detail?: number; includeHyperedges?: boolean }): Promise<ProjectMap>
    cycles(projectId: string, opts?: number | CycleOptions): Promise<ImportCycles>
    /** Thứ tự đọc topo hai chiều (W3.1); `limit` mặc định 200, engine kẹp 1..2000. */
    topoOrder(projectId: string, order: TopoOrderDirection, limit?: number, opts?: TopoOrderOptions): Promise<TopoOrderResult>
    /** Chuỗi bằng chứng và phương pháp phân giải cho từng cạnh giữa hai nút (`C12`). */
    edgeEvidence(projectId: string, opts: { sourceId: string; targetId: string; line?: number }): Promise<EdgeEvidenceDetail>
    /** G018 / G031: Lấy bằng chứng theo cặp khối `(fromBlock, toBlock)`, `edge`, `claim`, hoặc `view: 'diagram_diff'`. */
    evidence?(projectId: string, opts: {
      fromBlock?: string
      toBlock?: string
      edge?: { sourceId: string; targetId: string; line?: number }
      claim?: Record<string, unknown> | string
      view?: 'diagram_diff'
      diagramSource?: string
      diagramFormat?: DiagramInputFormat
      scopeNodeIds?: string[]
      limit?: number
    }): Promise<unknown>
    /** Tìm kiếm cấu trúc AST/CST/Rules chỉ đọc (W4.1 / M3) và xem trước tái cấu trúc trong RAM (G039 G08); kết quả đã lọc qua SourcePolicy phía engine. */
    astSearch(
      projectId: string,
      pattern: string,
      opts?: AstSearchOptions & {
        file?: string
        line?: number
        utf16Col?: number
        byteOffset?: number
        bufferVersion?: number
        rules?: AstRuleDefinition[] | string[]
        runTests?: boolean
        category?: string
        textOverride?: string
      }
    ): Promise<AstSearchResult>
    /** M3 / G022–G023: Chỉ số vai trò đồ thị (PageRank, HITS, betweenness, k-core, onion, disparity). */
    roleMetrics?(
      projectId: string,
      opts?: {
        metric?: RoleMetricKind
        scope?: RoleProjectionUnit
        direction?: RoleGraphDirection
        parent?: string
        excludeHubs?: boolean
        excludeHubsPercentile?: number
        duplicateEdgePolicy?: string
        relations?: string[]
        limit?: number
        sampleCount?: number
        snapshotLabel?: string
      }
    ): Promise<RoleMetricsReport>
    archMetrics?(
      projectId: string,
      opts?: {
        metric?: RoleMetricKind
        scope?: RoleProjectionUnit
        direction?: RoleGraphDirection
        parent?: string
        excludeHubs?: boolean
        excludeHubsPercentile?: number
        duplicateEdgePolicy?: string
        relations?: string[]
        limit?: number
        sampleCount?: number
        snapshotLabel?: string
      }
    ): Promise<RoleMetricsReport>
    simulateHideNodes?(
      projectId: string,
      opts: {
        hiddenNodeIds: string[]
        scope?: RoleProjectionUnit
        direction?: RoleGraphDirection
        parent?: string
        duplicateEdgePolicy?: string
        relations?: string[]
      }
    ): Promise<NodeHideSimulationResult>
    coupling?(
      projectId: string,
      opts?: {
        scope?: RoleProjectionUnit | string
        parent?: string
        includeAbstractness?: boolean
        relations?: string[]
        maxSampleEdges?: number
        snapshotLabel?: string
      }
    ): Promise<CouplingReport>
    hyperedges?(
      projectId: string,
      opts?: {
        projection?: RoleProjectionUnit | string
        parent?: string
        communityId?: string
        includeInferred?: boolean
        nguon?: string
        limit?: number
      }
    ): Promise<HyperedgeLayerData>
    archMetricsCancel?(
      projectId: string,
      kind?: 'metrics' | 'coupling' | 'hyperedges' | 'simulate'
    ): Promise<{ cancelled: boolean }>
    archStory?(projectId: string, opts?: { parent?: string; focus?: string; lang?: 'vi' | 'en' }): Promise<StoryFilmstripData>
    /** G028: Truy vết taint từ source -> sink, cắt lát mã theo dòng và mô phỏng What-if sanitizer. */
    taintTrace?(
      projectId: string,
      opts: {
        sources: string[]
        sinks: string[]
        sanitizers?: string[]
        scope?: 'project' | 'file' | 'function'
        files?: string[] | null
        entry?: string | null
        max_depth?: number
        max_paths?: number
        max_iterations?: number
        text_overrides?: Record<string, string> | null
      }
    ): Promise<TaintTraceResult>
    taintSlice?(
      projectId: string,
      opts: {
        file: string
        line: number
        col?: number | null
        direction: TaintSliceDirection
        anchor_binding?: string | null
        text_override?: string | null
      }
    ): Promise<TaintSliceResult>
    taintSimulate?(
      projectId: string,
      opts: {
        sources: string[]
        sinks: string[]
        sanitizers?: string[]
        rules: Array<{
          id: string
          function_name: string
          signature?: string | null
          clears_property_paths?: string[] | null
          enabled: boolean
        }>
        scope?: 'project' | 'file' | 'function'
        files?: string[] | null
        entry?: string | null
        max_depth?: number
        max_paths?: number
        max_iterations?: number
        text_overrides?: Record<string, string> | null
      }
    ): Promise<TaintSimulationResult>
    /** G035 (B09, B10): Đọc/lưu/kiểm tra luật kiến trúc & baseline lưu trong `app.db`. */
    getArchRules?(projectId: string, ruleId?: string): Promise<ArchRuleSetPayload | null>
    saveArchRules?(projectId: string, ruleSet: ArchRuleSetPayload & { expected_version?: number }): Promise<ArchRuleSetPayload>
    checkArchRules?(
      projectId: string,
      opts?: {
        scope?: ArchRuleScope
        rule_set?: ArchRuleSetPayload
        baseline?: ArchBaselineRecord
        baseline_id?: string
        reduce_debt_only?: boolean
      }
    ): Promise<ArchRulesCheckResult>
    getArchBaseline?(
      projectId: string,
      opts?: { baseline_id?: string; rule_set_hash?: string; scope_digest?: string }
    ): Promise<ArchBaselineRecord | null>
    saveArchBaseline?(
      projectId: string,
      baseline: {
        id?: string
        rule_set_hash: string
        scope_digest?: string
        scope: ArchRuleScope
        violations: ArchRuleViolation[]
      }
    ): Promise<ArchBaselineRecord>
    /** G041 (D06): Truy vấn gộp READ_ONLY tối đa 10 bước trong phạm vi 1 dự án. */
    batchQuery?(projectId: string, request: BatchQueryRequest & { compact?: boolean }): Promise<BatchQueryResult>
  }
  /** Báo cáo chuyên sâu offline: Architecture Health Score (0–100), Dead Code 5 lượt (W2.4 / F09) và các mục ghim vào Báo cáo (M0, M4). */
  report: {
    health(projectId: string): Promise<HealthScore>
    deadCode(
      projectId: string,
      opts?: { mode?: 'summary' | 'full'; include_exempted?: boolean; include_clones?: boolean; limit?: number }
    ): Promise<DeadCodeReport & Partial<DeadCodeResult>>
    pins?(projectId: string): Promise<{ items: PinnedReportItem[] }>
    pin?(projectId: string, input: CreatePinnedReportInput): Promise<PinnedReportItem>
    unpin?(projectId: string, pinId: number): Promise<{ deleted: true; id: number }>
    exportBundle?(
      projectId: string,
      format: ReportBundleExportFormat,
      opts?: { title?: string; lang?: 'vi' | 'en' }
    ): Promise<ReportBundleExportResult>
  }
  /** Lịch sử Git, Hotspot, Bus Factor, Change Coupling & Tua lại Kiến trúc (M4). */
  history?: {
    get(projectId: string, opts?: { maxCommits?: number; lang?: 'vi' | 'en'; scope?: string; window?: string }): Promise<GitHistoryData>
  }
  /** Lộ trình học dự án, quiz tất định, tiến độ & bảng thuật ngữ (M4). */
  study?: {
    get(projectId: string, lang?: 'vi' | 'en'): Promise<StudyPlanData>
    updateProgress(projectId: string, input: StudyProgressInput): Promise<StudyProgressResult>
    listTrails?(projectId: string, opts?: { rebind?: boolean }): Promise<SavedTrail[]>
    saveTrail?(projectId: string, trail: SaveTrailPayload): Promise<SavedTrail>
    deleteTrail?(projectId: string, trailId: string): Promise<void>
    resolveTrailStep?(projectId: string, trailId: string, stepIndex: number, nodeId: string): Promise<SavedTrail>
    rebindTrail?(projectId: string, trailId: string): Promise<SavedTrail>
    gradeChallenge?(
      projectId: string,
      challengeId: string,
      submittedNodeId: string,
      opts?: { currentRevision?: string; lang?: 'vi' | 'en' }
    ): Promise<GradeChallengeResult>
    listInvestigations?(projectId: string): Promise<StudyInvestigationItem[]>
    saveInvestigation?(projectId: string, input: SaveStudyInvestigationInput): Promise<StudyInvestigationItem>
    deleteInvestigation?(projectId: string, investigationId: string): Promise<void>
  }
  /** So sánh biến động kiến trúc giữa hai commit/snapshot (W2.5) và so sánh mô hình phát triển (M2). */
  arch: {
    delta(projectId: string, opts?: ArchDeltaOptions): Promise<ArchDelta>
    patternCompare(projectId: string, lang?: 'vi' | 'en'): Promise<PatternCompareData>
    coupling?(
      projectId: string,
      opts?: {
        scope?: RoleProjectionUnit | string
        parent?: string
        includeAbstractness?: boolean
        relations?: string[]
        maxSampleEdges?: number
        snapshotLabel?: string
      }
    ): Promise<CouplingReport>
    story?(projectId: string, opts?: { parent?: string; focus?: string; lang?: 'vi' | 'en' }): Promise<StoryFilmstripData>
  }
  /** Sơ đồ kiến trúc C4 3 mức Context / Container / Component kèm Mermaid và PlantUML (M2 & M3 G027). */
  c4: {
    get(
      projectId: string,
      levelOrOpts?: C4Level | { level?: C4Level; lang?: 'vi' | 'en'; projection?: C4ProjectionMode },
      lang?: 'vi' | 'en'
    ): Promise<C4ModelData>
  }
  /** Danh mục Tech Stack, manifest/lockfile, import thực tế và Tech Radar (M2 & M3 G027 & M5 G047). */
  stack: {
    get(projectId: string, langOrOpts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; sections?: string[] | string }): Promise<TechStackData & { release_manifest?: ReleaseManifestPayload | null }>
    releaseManifest?(projectId: string, opts?: { lang?: 'vi' | 'en' }): Promise<ReleaseManifestPayload | null>
    inspectArchive?(projectId: string, relPath: string): Promise<ReleaseManifestEntry | null>
  }
  /** Hạ tầng Container/K8s, CI/CD pipeline và khoá biến môi trường (M2 & M3 G027 & M5 G047). */
  infra: {
    get(
      projectId: string,
      langOrOpts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; view?: 'config' | 'deployment' }
    ): Promise<InfraConfigData & Partial<Omit<InfraDeploymentView, 'security_note'>> & { release_manifest?: ReleaseManifestPayload | null }>
    releaseManifest?(projectId: string, opts?: { lang?: 'vi' | 'en' }): Promise<ReleaseManifestPayload | null>
  }
  /** Màn hình & Giao diện: Storyboard, cây Component/Treemap, State Management và Luồng người dùng (M3 & M5 G046). */
  screens: {
    bundle(projectId: string, opts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; sections?: string[] | string; includeEvents?: boolean }): Promise<ScreensBundleData>
    storyboard(projectId: string, opts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; sections?: string[] | string; includeEvents?: boolean }): Promise<ScreensStoryboardData & { design_tokens?: DesignTokensPayload | null }>
    components(projectId: string, opts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; sections?: string[] | string; includeEvents?: boolean }): Promise<ComponentTreeData>
    state(projectId: string, lang?: 'vi' | 'en'): Promise<StateManagementData>
    journeys(projectId: string, lang?: 'vi' | 'en'): Promise<UserJourneysData>
    designTokens?(projectId: string, opts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; sections?: string[] | string; includeEvents?: boolean }): Promise<DesignTokensPayload | null>
  }
  /** Xác minh tất định 4 lớp sau khi sửa mã nguồn (Structural Delta, LSP, Kiến trúc, Test mục tiêu — 2D). */
  verify: {
    run(projectId: string, opts?: VerifyOptions & { includeHunks?: boolean }): Promise<VerifyChanges>
    docDrift?(
      projectId: string,
      opts?: { files?: string[]; base?: string; head?: string; scope?: string; includeOk?: boolean }
    ): Promise<DocDriftReport | null>
  }
  /** Các trang HTML trong `<project>/.nexgraph/` (Đồ thị/Cây/Luồng gọi, ADR 0024). */
  graphPages: {
    /** Trang nào đã có; `null` nghĩa là dự án chưa có `.nexgraph/` (giao diện cũ, R-N3). */
    status(projectId: string): Promise<GraphPagesStatus>
    /** Ghim một sơ đồ Mermaid do trợ lý Nex vẽ vào thẻ Sơ đồ. */
    pinDiagram?(projectId: string, req: PinDiagramRequest): Promise<PinDiagramResult>
    /** Xác minh cú pháp & giới hạn sơ đồ Mermaid chuẩn 1 dòng (`@diagram.validate`, G019). */
    validateDiagram?(projectId: string, input: DiagramValidateInput): Promise<DiagramValidateResult>
    /** G017 H03: sinh dữ liệu wiki cục bộ 4 trang theo cộng đồng (offline). */
    localWiki?(projectId: string, opts?: { changedFiles?: string[]; lang?: 'vi' | 'en' }): Promise<LocalWikiData>
    /** G031: Dựng Diagram IR có giới hạn mật độ và chứng cứ. */
    diagramIr?(
      projectId: string,
      req: {
        intent?: string
        kind?: DiagramKind
        focusNodeIds?: string[]
        parentBlock?: string
        flowId?: number
        candidateEdges?: unknown[]
        preset?: string
        nodeBudget?: number
        edgeBudget?: number
        maxInferredRatio?: number
        allowHypothesis?: boolean
      }
    ): Promise<DiagramIr>
    /** G031: Lập kế hoạch chọn loại sơ đồ (`@diagram.plan`). */
    diagramPlan?(
      projectId: string,
      req: {
        question?: string
        intent?: string
        kind?: DiagramKind
        focusNodeIds?: string[]
        parentBlock?: string
        flowId?: number
        candidateEdges?: unknown[]
        nodeBudget?: number
        edgeBudget?: number
        allowHypothesis?: boolean
        lang?: 'vi' | 'en'
      }
    ): Promise<DiagramPlanSuggestion>
    /** G031: Đối chiếu sơ đồ Mermaid/DrawIO/Excalidraw/SVG với đồ thị sự thật. */
    diagramDiff?(
      projectId: string,
      req: { diagramSource: string; diagramFormat?: DiagramInputFormat; scopeNodeIds?: string[] }
    ): Promise<DiagramDiffResult>
    /** G031: Lưu/đọc/xoá bản nháp kéo thả/đổi nhãn trên sơ đồ. */
    saveDirectEditDraft?(projectId: string, diagramId: string, patch: DiagramDirectEditPatch): Promise<{ saved: true; updatedAt: number }>
    loadDirectEditDraft?(projectId: string, diagramId: string): Promise<DiagramDirectEditPatch | null>
    clearDirectEditDraft?(projectId: string, diagramId: string): Promise<{ cleared: boolean }>
    /** G031: Kịch bản Story filmstrip kiến trúc. */
    story?(projectId: string, opts?: { parent?: string; focus?: string; lang?: 'vi' | 'en' }): Promise<StoryFilmstripData>
    /** Nút được chọn trong trang nhúng; trả về hàm huỷ đăng ký. */
    onNodeSelected(cb: (selection: GraphPageSelection) => void): () => void
    /** Phím tắt điều hướng toàn cục chuyển tiếp từ `<webview>` (`nxpage://`) về cửa sổ chủ; trả về hàm huỷ đăng ký. */
    onShortcut?(cb: (shortcut: GraphPageShortcutEvent) => void): () => void
  }
  /** Tuỳ chọn thẻ không gian làm việc lưu trong `app.db` (M0). */
  workspace?: {
    tabPrefs(projectId: string): Promise<{ items: TabPrefItem[] }>
    saveTabPrefs(projectId: string, items: TabPrefItem[]): Promise<{ items: TabPrefItem[] }>
  }
  /** Hồ sơ tổng quan dự án (M1). */
  overview: {
    get(projectId: string, opts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; goal?: ReadingOrderGoal }): Promise<ProjectOverviewData>
  }
  /** Danh mục HTTP API routes, sơ đồ tuần tự end-to-end, đối chiếu trace thực tế (G043) và xuất OpenAPI/Markdown (M1). */
  apiRoutes: {
    list(projectId: string, opts?: { method?: string; module?: string; q?: string; limit?: number; drift?: boolean }): Promise<ApiRoutesCatalog>
    sequence(projectId: string, routeId: string, opts?: boolean | { full?: boolean; includeContract?: boolean }): Promise<ApiRouteSequence>
    crossService?(projectId: string): Promise<CrossServiceTraceView>
    export(projectId: string, opts?: { format?: 'openapi' | 'markdown'; method?: string; module?: string; q?: string }): Promise<ApiRoutesExportResult>
    observedDiff?(projectId: string, opts?: { runId?: string; status?: ObservedHttpStatus; method?: string; q?: string }): Promise<ObservedHttpDiffReport | null>
    pickObservedTrace?(projectId: string): Promise<{ path: string; sizeBytes?: number } | null>
    importObservedTrace?(
      projectId: string,
      req: { run_id: string; file_path: string; format?: 'har' | 'playwright_trace'; opt_in: true; replace_run?: boolean }
    ): Promise<ObservedHttpDiffReport>
    deleteObservedRun?(projectId: string, runId: string): Promise<{ run_id: string; deleted: boolean }>
    listObservedRuns?(projectId: string): Promise<Array<{ run_id: string; format: 'har' | 'playwright_trace'; imported_at?: number; observation_count?: number; revision?: string | null }>>
  }
  /** Phân tích lược đồ cơ sở dữ liệu (ERD), truy vết DB ↔ Code, chẩn đoán và xuất offline (PR-3). */
  database: {
    schema(projectId: string): Promise<DbSchemaGraph>
    tableUsage(projectId: string, tableId: string): Promise<DbTableUsage>
    diagnostics(projectId: string): Promise<DbDiagnostic[]>
    /** ERD khái niệm: thực thể, quan hệ kèm bản số, bảng trung gian gộp thành N-N (suy ra, có cờ `inferred`). */
    conceptual(projectId: string): Promise<DbConceptualModel>
    /** Từ điển dữ liệu: cột, kiểu, NULL, khoá, mặc định, tham chiếu xuôi/ngược và chỉ mục của từng bảng. */
    dictionary(projectId: string): Promise<DbDataDictionary>
    /** Phụ thuộc và thứ tự: hạng topo, thứ tự tạo/xoá bảng, vòng khoá ngoại, fan-in/fan-out (chỉ cần khoá ngoại). */
    dependencyOrder(projectId: string): Promise<DbDependencyOrder>
    /** Ma trận CRUD: hàng (tệp/khối/hàm) × bảng, ô là các thao tác C/R/U/D kèm dòng bằng chứng; hàng gộp theo `group` (mặc định `file`). */
    crudMatrix(projectId: string, group?: DbCrudGroup): Promise<DbCrudMatrix>
    /** Luồng truy cập dữ liệu: các luồng (điểm vào → hàm → bảng) chạm ít nhất một bảng, theo độ quan trọng. */
    accessFlows(projectId: string): Promise<DbAccessFlowList>
    /** Sơ đồ tuần tự của một luồng chạm bảng; `full` bỏ giới hạn 5 lifeline / 12 thông điệp của chế độ gọn. */
    accessFlow(projectId: string, flowId: number, full?: boolean): Promise<DbAccessFlowDetail>
    /**
     * DFD: tác nhân ngoài (suy ra từ loại điểm vào) → tiến trình (module tính năng) → kho dữ liệu (bảng). `level` 0 là ngữ cảnh,
     * 1 (mặc định) theo module tính năng, 2 chia nhỏ tiến trình `processId` (id của mức 1) thành các điểm vào.
     */
    dfd(projectId: string, level?: DbDfdLevel, processId?: string): Promise<DbDfd>
    /** Xuất sơ đồ DB (HTML/SVG/Mermaid/SQL), tài liệu Markdown, CSV Ma trận CRUD hoặc Mermaid Sequence/DFD; main tự chọn thư mục lưu an toàn, renderer không gửi đường dẫn. */
    /** `null`: lần xuất đầu của dự án hỏi nơi lưu và người dùng đã huỷ. */
    export(projectId: string, opts?: Omit<DbExportOptions, 'out_dir'>): Promise<DbExportResult | null>
    /** Chú thích người dùng tự nhập (mô tả cột/bảng, nhãn quan hệ, tên DFD), lưu cục bộ trong `app.db`. */
    annotations(projectId: string): Promise<DbAnnotation[]>
    /** Ghi một chú thích (giá trị rỗng = xoá) và trả toàn bộ chú thích của dự án. */
    setAnnotation(projectId: string, kind: DbAnnotationKind, key: string, value: string): Promise<DbAnnotation[]>
  }
  /** Gợi ý nâng cấp dự án 3 cấp độ: Health Score 4 trục, baseline offline và tổng hợp AI (PR-4). */
  advisor: {
    get(projectId: string, opts?: { scope?: string; lang?: 'vi' | 'en' }): Promise<AdvisorReport>
    analyze(projectId: string, opts?: AdvisorAnalyzeOptions): Promise<AdvisorReport>
    cancel(projectId: string): Promise<void>
    setStatus(projectId: string, suggestionId: string, status: UpgradeStatus, opts?: { scope?: string; lang?: 'vi' | 'en' }): Promise<AdvisorReport>
  }
  fs: {
    /** Liệt kê một cấp trong thư mục dự án, dùng đường dẫn tương đối hoặc `.` cho gốc. */
    list?(projectId: string, directory: string): Promise<ProjectDirectory>
    /** Đọc tệp trong gốc dự án; lỗi có `code` là `outside_project` | `file_not_found`. */
    read(projectId: string, relPath: string): Promise<FileContent>
    /** Đọc byte gốc tối đa 50 MiB, mã hoá base64; `size` là số byte trước mã hoá. */
    readBinary?(projectId: string, relPath: string): Promise<{ data: string; size: number }>
    /** Mọi tệp của dự án (đường dẫn tương đối, theo .gitignore) cho ô tìm tệp; `truncated` khi vượt giới hạn duyệt. */
    files?(projectId: string): Promise<{ files: string[]; truncated: boolean }>
    /** Ghi nguyên tử trong gốc dự án. Nếu tệp lệch phiên bản yêu cầu thì báo `conflict`. */
    write(projectId: string, relPath: string, text: string, opts: WriteOpts & { expectedVersion: string | null }): Promise<FileRevision>
    /** Thao tác với đường dẫn tương đối bên trong dự án, không ghi đè mục có sẵn. */
    createFile?(projectId: string, path: string): Promise<void>
    createDir?(projectId: string, path: string): Promise<void>
    rename?(projectId: string, from: string, to: string): Promise<void>
    copy?(projectId: string, from: string, directory: string): Promise<string>
    trash?(projectId: string, path: string): Promise<void>
    reveal?(projectId: string, path: string): Promise<void>
    /** Tìm văn bản trong mọi tệp của dự án (theo .gitignore). */
    searchText?(projectId: string, query: TextSearchQuery): Promise<TextSearchResult>
    /** Thay mọi chỗ khớp trong các tệp `files`; tệp đổi giữa chừng nằm trong `skipped`. */
    replaceText?(projectId: string, query: TextSearchQuery, replacement: string, files: string[]): Promise<TextReplaceResult>
    /** G048: Liệt kê bảng hợp lệ từ tệp SQLite ngoài chỉ đọc qua Engine Python. */
    listTabularTables?(projectId: string, relPath: string): Promise<string[]>
    /** G048: Truy vấn bảng CSV/TSV/SQLite ngoài chỉ đọc qua Engine Python (`PRAGMA trusted_schema = OFF`). */
    inspectTabular?(projectId: string, input: TabularInspectInput): Promise<TabularInspectResult>
    /** G047: Đọc tĩnh chỉ-đọc metadata của gói phát hành (.asar/.whl/.map/.js/package.json). */
    inspectArchive?(projectId: string, relPath: string): Promise<ReleaseManifestEntry | null>
  }
  /** Language server (TypeScript/JavaScript, Python) cho editor; mỗi yêu cầu gửi kèm nội dung hiện tại của tệp. */
  lsp?: {
    definition(projectId: string, file: string, text: string, line: number, column: number): Promise<LspLocation[]>
    declaration(projectId: string, file: string, text: string, line: number, column: number): Promise<LspLocation[]>
    typeDefinition(projectId: string, file: string, text: string, line: number, column: number): Promise<LspLocation[]>
    completion(projectId: string, file: string, text: string, line: number, column: number): Promise<LspCompletionItem[]>
    hover(projectId: string, file: string, text: string, line: number, column: number): Promise<string | null>
    references(projectId: string, file: string, text: string, line: number, column: number): Promise<LspLocation[]>
    implementation(projectId: string, file: string, text: string, line: number, column: number): Promise<LspLocation[]>
    rename(projectId: string, file: string, text: string, line: number, column: number, newName: string): Promise<LspWorkspaceEdit>
    format(projectId: string, file: string, text: string, options: { tabSize: number; insertSpaces: boolean }): Promise<LspTextEdit[]>
    documentSymbols(projectId: string, file: string, text: string): Promise<LspDocumentSymbol[]>
    callHierarchyPrepare(projectId: string, file: string, text: string, line: number, column: number): Promise<LspCallHierarchyItem[] | null>
    callHierarchyIncoming(projectId: string, file: string, text: string, line: number, column: number, item: LspCallHierarchyItem): Promise<LspCallHierarchyCall[]>
    callHierarchyOutgoing(projectId: string, file: string, text: string, line: number, column: number, item: LspCallHierarchyItem): Promise<LspCallHierarchyCall[]>
    workspaceSymbols(projectId: string, query: string): Promise<LspWorkspaceSymbol[]>
    signatureHelp(projectId: string, file: string, text: string, line: number, column: number): Promise<LspSignatureHelp | null>
    codeActions(projectId: string, file: string, text: string, range: LspRange): Promise<LspCodeAction[]>
    onDiagnostics(cb: (event: LspDiagnosticsEvent) => void): () => void
    close(projectId: string, file: string): Promise<void>
    open(projectId: string, file: string, text: string): Promise<void>
    /** M3 / G024: Hợp nhất chẩn đoán đa nguồn (LSP, SCIP, Parser, AST Rule, SARIF, Lint). */
    unifiedDiagnostics?(
      projectId: string,
      opts?: {
        scope?: string
        sources?: DiagnosticOrigin[]
        severities?: DiagnosticSeverity[]
        file?: string
        sarifReports?: unknown[]
        astRules?: AstRuleDefinition[]
        includeAstRules?: boolean
        includeParser?: boolean
        includeScip?: boolean
        includeStale?: boolean
        workingTreeRevision?: string
        limit?: number
      }
    ): Promise<UnifiedDiagnosticsResult>
    /** M3 / G024: Đánh giá quy tắc AST tuỳ biến + test case trên dự án (chỉ đọc). */
    evaluateRules?(
      projectId: string,
      opts: {
        rules: AstRuleDefinition[] | unknown[]
        files?: string[]
        lang?: string
        category?: string
        limit?: number
        runTests?: boolean
        textOverrides?: Record<string, string>
      }
    ): Promise<AstRuleScanResult>
  }
  /** Terminal tích hợp (node-pty): shell của người dùng trong gốc dự án. */
  terminal?: {
    create(projectId: string, cols: number, rows: number, task?: TaskDefinition): Promise<{ id: number; shell: string; cwd: string }>
    write(id: number, data: string): Promise<void>
    resize(id: number, cols: number, rows: number): Promise<void>
    kill(id: number): Promise<void>
    resolvePath(projectId: string, path: string): Promise<string | null>
    onEvent(cb: (event: TerminalEvent) => void): () => void
  }
  /** Task khai báo trong dự án và thay biến theo ngữ cảnh editor. */
  tasks?: {
    list(projectId: string): Promise<TaskDefinition[]>
    resolve(projectId: string, task: TaskDefinition, context: { file?: string; line?: number }): Promise<TaskDefinition>
    /** Tệp cấu hình để mở trong editor (đường dẫn tương đối); tạo `.vscode/tasks.json` mẫu nếu dự án chưa có tệp nào. */
    configFile(projectId: string): Promise<string>
  }
  /** Git panel: trạng thái, stage/unstage từng tệp, commit, diff và blame trong gốc dự án. */
  git?: {
    status(projectId: string): Promise<GitStatus>
    stage(projectId: string, files: string[]): Promise<void>
    unstage(projectId: string, files: string[]): Promise<void>
    commit(projectId: string, message: string, amend?: boolean, coAuthors?: string[]): Promise<string>
    diff(projectId: string, file: string, staged: boolean, base?: string): Promise<{ before: string; after: string; binary?: boolean; deleted?: boolean; missingBaseSnapshot?: boolean }>
    blame(projectId: string, file: string): Promise<GitBlameLine[]>
    restore(projectId: string, file: string): Promise<void>
    branches(projectId: string): Promise<string[]>
    switchBranch(projectId: string, name: string, create: boolean): Promise<void>
    remote(projectId: string, op: 'fetch' | 'pull' | 'push'): Promise<string>
    history(projectId: string, all: boolean): Promise<GitCommit[]>
    commitFiles(projectId: string, sha: string): Promise<GitFileChange[]>
    commitDiff(projectId: string, sha: string, file: string, from?: string): Promise<{ before: string; after: string; binary?: boolean; deleted?: boolean }>
    hunks(projectId: string, file: string, staged: boolean): Promise<GitHunk[]>
    applyHunk(projectId: string, file: string, staged: boolean, id: string): Promise<void>
    stashes(projectId: string): Promise<GitStash[]>
    stashSave(projectId: string, message: string): Promise<void>
    stashAction(projectId: string, ref: string, action: 'apply' | 'pop' | 'drop'): Promise<void>
    suggestMessage(projectId: string): Promise<string>
    worktrees(projectId: string): Promise<GitWorktree[]>
    /** Tạo worktree cạnh kho cho nhánh mới (từ HEAD) hoặc nhánh có sẵn; trả về thư mục đã tạo. */
    worktreeAdd(projectId: string, branch: string, existing: boolean): Promise<string>
    /** Không cưỡng bức: worktree còn thay đổi chưa commit thì lỗi `worktree_dirty`. */
    worktreeRemove(projectId: string, path: string): Promise<void>
    /** URL web của tệp tại commit HEAD (có `#L…` khi có dòng); `text` là nội dung đang soạn, để ánh xạ đúng cả khi chưa lưu. `published` false khi remote chưa có HEAD. */
    permalink(projectId: string, file: string, start?: number, end?: number, text?: string): Promise<{ url: string; published: boolean }>
    /** G036 (G03, G07, G10): So sánh kiến trúc 2 mốc, Hotspot có giới hạn lịch sử và cặp đồng thay đổi. */
    archDelta?(projectId: string, opts?: ArchDeltaOptions): Promise<ArchDelta>
    hotspots?(projectId: string, opts?: { maxCommits?: number; lang?: 'vi' | 'en'; scope?: string; window?: string }): Promise<GitHistoryData>
    cochangePartners?(
      projectId: string,
      opts?: {
        scope?: string
        window?: string
        node?: string
        diffScope?: string
        files?: string[]
        minCoChanges?: number
        minCoupling?: number
        includeHttp?: boolean
      }
    ): Promise<CochangeResult>
  }
  /** Gỡ lỗi (DAP): js-debug cho Node, debugpy cho Python; adapter tải về khi người dùng đồng ý. */
  debug?: {
    adapterStatus(): Promise<{ node: boolean; python: boolean }>
    installAdapter(kind: 'node' | 'python'): Promise<void>
    start(projectId: string, kind: 'node' | 'python', file: string, breakpoints: DebugBreakpoints): Promise<void>
    /** Cấu hình đọc được trong dự án; tệp JSON sai cú pháp báo lỗi. */
    configs(projectId: string): Promise<DebugConfigInfo[]>
    /** Tệp cấu hình để mở trong editor (đường dẫn tương đối); tạo `.vscode/launch.json` mẫu nếu dự án chưa có tệp nào. */
    configFile(projectId: string): Promise<string>
    /** Chạy cấu hình theo (tệp, tên); `file` là tệp đang mở để thay `${file}`. */
    startConfig(projectId: string, config: { source: string; name: string }, file: string | null, breakpoints: DebugBreakpoints): Promise<void>
    /** Nối vào tiến trình đang chờ gỡ lỗi: Node qua `--inspect` (js-debug), Python qua `debugpy.listen`. Dừng chỉ ngắt kết nối, không tắt tiến trình. */
    attach(projectId: string, kind: 'node' | 'python', host: string, port: number, breakpoints: DebugBreakpoints): Promise<void>
    setBreakpoints(file: string, breakpoints: DebugBreakpoint[]): Promise<void>
    step(action: 'continue' | 'next' | 'stepIn' | 'stepOut', threadId: number): Promise<void>
    pause(): Promise<void>
    restart(): Promise<void>
    evaluate(expression: string, frameId: number, context: 'watch' | 'repl'): Promise<DebugEvaluation>
    stackTrace(threadId: number): Promise<DebugFrame[]>
    scopes(frameId: number): Promise<DebugScope[]>
    variables(ref: number): Promise<DebugVariable[]>
    modules(): Promise<DebugModule[]>
    loadedSources(): Promise<DebugLoadedSource[]>
    stop(): Promise<void>
    /** G029: Nạp vết chạy opt-in theo run_id, so sánh tĩnh vs thực tế và điều tra traceback. */
    runtimeTracePick?(projectId: string): Promise<{ path: string; sizeBytes: number } | null>
    runtimeTracePreview?(
      projectId: string,
      opts: { filePath: string; format?: RuntimeTraceFormat; headCommitSha?: string | null; runId?: string }
    ): Promise<RuntimeTraceImportPreview & { redacted_secret_count?: number; commit_mismatch?: boolean; current_head_sha?: string | null }>
    runtimeTraceImport?(projectId: string, req: RuntimeTraceImportRequest): Promise<RuntimeTraceImportResult>
    runtimeTraceRuns?(projectId: string): Promise<RuntimeTraceRun[]>
    runtimeTraceDelete?(projectId: string, runId: string): Promise<RuntimeTraceDeleteResult>
    runtimeDiff?(
      projectId: string,
      opts?: { runIds?: string[]; status?: RuntimeDiffStatus; flowId?: number }
    ): Promise<RuntimeStaticDiffResult>
    tracebackInvestigate?(
      projectId: string,
      opts: { rawTraceback: string; selectedCandidates?: Record<number, string> }
    ): Promise<TracebackInvestigationResult>
    /** G044: Thu thập lát cắt biến `@debug.snapshot` chỉ đọc theo frame generation (0 `evaluate`). */
    captureSnapshot?(
      projectId: string,
      opts?: { sessionId?: string; threadId?: number; frameId?: number; sharedNames?: string[]; maxVariables?: number; maxValueBytes?: number }
    ): Promise<DebugSnapshotPayload>
    onEvent(cb: (event: DebugEvent) => void): () => void
  }
  /** Cộng tác trong LAN (WebSocket ngang hàng): chia sẻ một tệp đang mở, người khác nối bằng địa chỉ + mã. */
  collab?: {
    host(hello: CollabHello): Promise<{ addresses: string[]; port: number; code: string; url?: string }>
    join(address: string, code: string): Promise<CollabHello>
    send(data: Uint8Array): Promise<void>
    stop(): Promise<void>
    onEvent(cb: (event: CollabEvent) => void): () => void
  }
  /** Extension cài từ thư mục vào thư mục dữ liệu app. */
  extensions?: {
    list(): Promise<{ extensions: ExtensionInfo[]; errors: { folder: string; message: string }[] }>
    /** Mở hộp thoại chọn thư mục extension rồi cài; `null` khi huỷ. */
    install(): Promise<ExtensionInfo | null>
    remove(id: string): Promise<void>
  }
  exporter: {
    /** Hộp thoại chọn thư mục đích; main nhớ theo projectId, `null` khi huỷ. */
    pickDir(projectId: string): Promise<string | null>
    /** Chỉ dùng thư mục đã lưu theo projectId; renderer không gửi path. */
    /** `lang` áp cho HTML callflow và chuỗi do engine sinh trong tệp xuất; `opts.idMode` áp cho `json` (Trụ cột 1). */
    run(projectId: string, format: ExportFormat, scope: ExportScope, lang?: 'vi' | 'en', opts?: ExportOptions): Promise<ExportResult>
    push(projectId: string, req: PushRequest): Promise<PushResult>
    /** Chụp vùng `rect` của cửa sổ (toạ độ CSS; vắng thì cả cửa sổ) và lưu PNG vào thư mục xuất đã lưu theo projectId; `null` khi huỷ. */
    /**
     * `mode` đặt tên tệp gợi ý `<dự án>-<mode>.png`; `hiRes` chụp ở mật độ 2× để in rõ; `scale` là số lần vùng chụp đã bị
     * thu nhỏ so với cỡ thật của sơ đồ, nhân thêm vào mật độ chụp.
     */
    png(
      projectId: string,
      rect?: { x: number; y: number; width: number; height: number },
      options?: { mode?: string; hiRes?: boolean; scale?: number }
    ): Promise<string | null>
    /** Chỉ cho path nằm trong gốc dự án hoặc thư mục xuất đã lưu. */
    reveal(projectId: string, path: string): Promise<void>
    /** Kiểm chất lượng 4 nhóm I04 + xem trước manifest I05 cho hộp thoại xuất (G032). */
    qualityCheck?(
      projectId: string,
      params?: {
        scope?: ExportScope
        format?: ExportFormat | 'png' | 'neo4j' | 'falkordb'
        lang?: 'vi' | 'en'
        density?: 'compact' | 'balanced' | 'detailed' | 'normal' | 'spacious'
        direction?: 'TB' | 'LR' | 'TD'
        /** Cỡ chữ nhãn sơ đồ (px), khớp giới hạn Engine `10..20`. */
        fontSize?: number
        labelLimit?: number
        targetWidth?: number
        targetHeight?: number
        measureGeometry?: boolean
        includeNotes?: boolean
        expectedRevision?: string | null
        svgText?: string | null
        boxes?: Array<Record<string, unknown>>
        privateMarkers?: string[]
        requireEvidence?: boolean
        formats?: OfflineExportFormat[]
      }
    ): Promise<{ review: DiagramReviewResult; manifest?: OfflineExportManifest | null }>
    /** Xem trước manifest xuất bản ngoại tuyến (không ghi tệp, G032 I05). */
    previewManifest?(
      projectId: string,
      params?: {
        scope?: ExportScope
        format?: ExportFormat | 'png' | 'neo4j' | 'falkordb'
        lang?: 'vi' | 'en'
        density?: 'compact' | 'balanced' | 'detailed' | 'normal' | 'spacious'
        direction?: 'TB' | 'LR' | 'TD'
        /** Cỡ chữ nhãn sơ đồ (px), khớp giới hạn Engine `10..20`. */
        fontSize?: number
        labelLimit?: number
        targetWidth?: number
        targetHeight?: number
        includeNotes?: boolean
        requireEvidence?: boolean
        formats?: OfflineExportFormat[]
      }
    ): Promise<OfflineExportManifest>
    /** Xuất bản trọn gói ngoại tuyến 7 định dạng M3 qua atomic publish + SourcePolicy (G032 I05). */
    offline?(
      projectId: string,
      req?: {
        formats?: OfflineExportFormat[]
        outDir?: string
        scope?: ExportScope
        lang?: 'vi' | 'en'
        includeNotes?: boolean
        overwrite?: boolean
        allowQualityOverride?: boolean
        expectedRevision?: string | null
        density?: 'compact' | 'balanced' | 'detailed' | 'normal' | 'spacious'
        direction?: 'TB' | 'LR' | 'TD'
        /** Cỡ chữ nhãn sơ đồ (px), khớp giới hạn Engine `10..20`. */
        fontSize?: number
        labelLimit?: number
        targetWidth?: number
        targetHeight?: number
        requireEvidence?: boolean
        cancelled?: boolean
      }
    ): Promise<OfflineExportRunResult>
    /** Hủy tác vụ xuất đang chạy trên main/engine cho dự án (giữ nguyên tệp đích cũ). */
    cancel?(projectId: string): Promise<boolean>
  }
  hook: {
    status(projectId: string): Promise<'no_git' | 'off' | 'on' | 'outdated' | 'outside_repo'>
    preview(projectId: string): Promise<string>
    install(projectId: string): Promise<void>
    uninstall(projectId: string): Promise<void>
    /** Nhánh git đang checkout, `null` khi không có. */
    branch(projectId: string): Promise<string | null>
    /** Trạng thái bộ gộp Git 3-way opt-in cho `graph.json` và danh sách `graph.json` đang track (Trụ cột 1). */
    mergeDriverStatus(projectId: string): Promise<GitMergeDriverStatus>
    /** Cài bộ gộp 3-way vào `.git/config` cục bộ và `.gitattributes` (opt-in, không đụng global git config). */
    installMergeDriver(projectId: string, relPath?: string): Promise<GitMergeDriverStatus>
    /** Gỡ bộ gộp 3-way khỏi `.git/config` cục bộ và `.gitattributes`. */
    uninstallMergeDriver(projectId: string): Promise<GitMergeDriverStatus>
  }
  ai: {
    /** Cấu hình của đích nhận dữ liệu đang chọn. `passive: true` chỉ đọc trạng thái cục bộ, không khởi chạy sidecar Nex (GUI-06). */
    getSettings(opts?: { passive?: boolean }): Promise<AiSettings>
    /** Runtime agent duy nhất: `nex` (OpenCode 2.4.1 sidecar, ADR 0029). */
    getRuntime(): Promise<{ runtime: 'nex'; nexAvailable: boolean; nexReady: boolean }>
    setRuntime(runtime: 'nex'): Promise<void>
    hasConsent(projectId: string, target: AiConsentTarget): Promise<boolean>
    grantConsent(projectId: string, target: AiConsentTarget): Promise<void>
  }
  /** Tài khoản AI: key chỉ ở main (safeStorage), renderer chỉ nhận `hasKey`. */
  auth: {
    list(): Promise<ProviderInfo[]>
    setKey(providerId: string, key: string): Promise<void>
    removeKey(providerId: string): Promise<void>
    saveCustom(p: CustomProvider, apiKey?: string): Promise<void>
    removeCustom(id: string): Promise<void>
    /** Đăng nhập OAuth; resolve khi xong. Sự kiện/câu hỏi qua `onEvent`/`onPrompt`, trả lời `promptReply`. */
    login(providerId: string): Promise<void>
    loginCancel(): Promise<void>
    promptReply(id: string, value: string | null): Promise<void>
    logout(providerId: string): Promise<void>
    /** Quên đăng ký ChatGPT đã đăng xuất để chọn tài khoản/workspace khác. */
    forgetRegistration(): Promise<void>
    models(): Promise<ModelInfo[]>
    selectModel(provider: string, id: string): Promise<void>
    /** Gọi provider thật với model đang chọn. */
    /** `contextWarning`: số token cửa sổ ngữ cảnh của model khi quá nhỏ để chạy trợ lý. */
    test(): Promise<{ ok: boolean; message: string; detail?: string; capabilities?: { streaming: boolean; tools: boolean }; contextWarning?: number }>
    discoverLocal(baseUrl?: string): Promise<LocalModelInfo[]>
    connectLocal(baseUrl: string, modelId: string): Promise<void>
    onEvent(cb: (e: AuthEventView) => void): () => void
    onPrompt(cb: (p: AuthPromptView) => void): () => void
    /** Thông báo không thuộc luồng đăng nhập (ví dụ Đăng xuất không nạp lại được API key). */
    onNotice(cb: (n: { message: string }) => void): () => void
    /** Catalog model đổi ở main (refresh nền xong): renderer tải lại danh sách model. */
    onModelsChanged(cb: (e: { providerId: string }) => void): () => void
  }
  /** Tài khoản AI của Nex: integration của sidecar (đăng nhập gói/API key) + model mặc định. */
  nex: {
    /** Danh sách nhà cung cấp, trạng thái kết nối và model; gồm cả nhà cung cấp tuỳ chỉnh của app. */
    accounts(): Promise<NexAccountsView>
    /** Bắt đầu đăng nhập (OAuth/device/CLI/key); URL chỉ được mở sau khi main kiểm https + host. */
    authStart(integrationId: string, methodId: string, answers?: Record<string, unknown>): Promise<NexAuthStartView>
    authStatus(kind: 'oauth' | 'command', integrationId: string, attemptId: string): Promise<NexAuthStatusView>
    authComplete(integrationId: string, attemptId: string, code?: string): Promise<void>
    authCancel(kind: 'oauth' | 'command', integrationId: string, attemptId: string): Promise<void>
    /** Lưu API key vào kho bí mật của app (không gửi key qua sidecar). */
    saveKey(integrationId: string, key: string): Promise<void>
    logout(integrationId: string): Promise<void>
    selectModel(provider: string, id: string): Promise<void>
  }
  /** Phiên agent lưu theo dự án, tài khoản và đích nhận dữ liệu. */
  agent: {
    /** Gửi một lượt; kết quả đến qua `onEvent` (`text`… rồi `done` hoặc `error`). Resolve khi lượt kết thúc. */
    prompt(projectId: string, text: string, target: AiConsentTarget, options?: AgentPromptOptions): Promise<void>
    abort(projectId: string): Promise<void>
    /** Đổi chế độ; yêu cầu duyệt đang chờ bị từ chối. */
    setMode(projectId: string, mode: AgentMode): Promise<void>
    getMode(projectId: string): Promise<AgentMode>
    /** Hồ sơ trợ lý: tắt bớt tool cho dự án (rỗng = bật hết theo chế độ). */
    setDisabledTools?(projectId: string, tools: string[]): Promise<void>
    getDisabledTools?(projectId: string): Promise<string[]>
    /** Mọi tool NexGraph cho trợ lý. */
    toolNames?(): Promise<string[]>
    approve(projectId: string, id: string, allow: boolean, feedback?: string): Promise<void>
    /** G021: mở lại một đề xuất bị từ chối trong phiên hiện tại. */
    reopenApproval?(projectId: string, rejectedRequestId: string): Promise<ApprovalRequest | null>
    /** G021: xem ma trận quyền công cụ hiệu lực (@tools.policy, chỉ metadata). */
    toolPolicy?(projectId: string): Promise<ToolPolicyMetadataView>
    /** G021: trạng thái Workspace Trust của thư mục dự án hiện tại. */
    getWorkspaceTrust?(projectId: string): Promise<WorkspaceTrustStatus>
    /** G021: cập nhật Workspace Trust của thư mục dự án (không bao giờ tự động bỏ cổng duyệt). */
    setWorkspaceTrust?(projectId: string, trusted: boolean): Promise<WorkspaceTrustStatus>
    /** Rời dự án: từ chối yêu cầu đang chờ, huỷ phiên. */
    close(projectId: string): Promise<void>
    snapshot(projectId: string): Promise<AgentSessionSnapshot>
    listSessions(projectId: string): Promise<AgentSessionInfo[]>
    newSession(projectId: string): Promise<AgentSessionSnapshot>
    forkSession(projectId: string, sessionIdOrRequest: string | ForkSessionRequest): Promise<AgentSessionSnapshot>
    /** G034: Xem trước điểm rẽ nhánh & cảnh báo thiếu history replay. */
    previewBranch?(projectId: string, request: ForkSessionRequest): Promise<BranchPreviewResult>
    /** G034: Tách nhánh hội thoại kèm tùy chọn beforeMessageId & forkPolicy. */
    forkSessionWithOptions?(projectId: string, request: ForkSessionRequest): Promise<AgentSessionSnapshot>
    /** G034: Tua lại lịch sử hội thoại (tách cứng khỏi tệp workspace). */
    rewindSession?(projectId: string, targetMessageId: string, opts?: { sessionId?: string }): Promise<SessionRewindResult>
    /** G034: Trạng thái & điều phối hàng đợi giao nhận theo phiên (`@session.delivery`). */
    deliveryState?(projectId: string, sessionId?: string): Promise<SessionDeliveryState>
    enqueueDelivery?(
      projectId: string,
      input: { id?: string; sessionId?: string; kind: DeliveryQueueKind; text: string; status?: 'composing' | 'queued'; turnId?: string | null }
    ): Promise<DeliveryQueueItem>
    withdrawDelivery?(projectId: string, sessionId: string, itemId: string): Promise<{ item: DeliveryQueueItem; remaining: DeliveryQueueItem[] } | null>
    reorderDelivery?(projectId: string, sessionId: string, orderedQueuedIds: string[]): Promise<DeliveryQueueItem[]>
    reconcileDelivery?(
      projectId: string,
      sessionId: string,
      serverDeliveredIds: string[],
      opts?: { completeAuthoritativeList?: boolean }
    ): Promise<{ acknowledged: DeliveryQueueItem[]; stillUncertain: DeliveryQueueItem[]; provenAbsent: unknown[]; autoReplayCount: 0 }>
    switchSession(projectId: string, sessionId: string): Promise<AgentSessionSnapshot>
    renameSession(projectId: string, sessionId: string, title: string): Promise<void>
    deleteSession(projectId: string, sessionId: string): Promise<void>
    setExecution(projectId: string, settings: AgentExecutionSettings): Promise<void>
    getExecution(projectId: string): Promise<AgentExecutionSettings>
    projectCommands(projectId: string): Promise<ProjectCommands>
    checkpoints(projectId: string, taskId: string): Promise<AgentCheckpointInfo[]>
    rollback(
      projectId: string,
      taskId: string,
      opts?: {
        sessionId?: string
        hunkIds?: string[]
        requiredGroups?: Array<
          | { id?: string; label?: string; paths?: string[]; hunkIds?: string[] }
          | { group_id: string; hunk_ids: string[]; reason: string }
        >
      }
    ): Promise<AgentRollbackResult>
    /** G039 (K06): Xem trước hoàn tác chọn lọc từng hunk trước khi áp dụng qua cổng duyệt. */
    previewHunkRollback?(
      projectId: string,
      taskId: string,
      opts?: {
        hunkIds?: string[]
        requiredGroups?: Array<{ group_id: string; hunk_ids: string[]; reason: string }>
      }
    ): Promise<HunkRollbackPreview>
    /** G039 (K06): Hoàn tác các hunk đã chọn sau khi qua cổng duyệt (bị chặn ở chế độ Hỏi/Kế hoạch). */
    rollbackHunks?(
      projectId: string,
      taskId: string,
      approved: boolean,
      opts?: {
        sessionId?: string
        hunkIds?: string[]
        requiredGroups?: Array<{ group_id: string; hunk_ids: string[]; reason: string }>
      }
    ): Promise<HunkRollbackResult>
    editorState(projectId: string, states: AgentEditorState[]): Promise<void>
    /** G008 (@context.preview): xem trước ngữ cảnh đã qua kiểm Main (bản được phép, mục bị loại, cổng 20 vs 21+). */
    previewContext?(projectId: string, items: AgentContextItem[]): Promise<AgentContextPreviewResult>
    /** G020 (@artifact.read): đọc phân trang đầu ra dài theo handle ngẫu nhiên gắn chặt dự án & phiên. */
    readArtifact?(projectId: string, sessionId: string, artifactId: string, offset?: number, limitBytes?: number): Promise<SessionArtifactReadResult>
    /** G020 (@session.activity): lấy dòng thời gian hoạt động tất định công khai (đã ẩn suy nghĩ nội bộ). */
    sessionActivity?(projectId: string, sessionId?: string, opts?: { offset?: number; limit?: number }): Promise<AgentActivityTimeline>
    /** G020: mô phỏng ngân sách ngữ cảnh theo 8 lớp + loại trừ nguồn mà không sửa lịch sử phiên. */
    simulateContextBudget?(
      projectId: string,
      opts: {
        items?: AgentContextItem[]
        exclude?: string[]
        tokenBudget?: number | null
        measured?: { instructions?: number; history?: number; toolOutputs?: number }
      }
    ): Promise<ContextBudgetBreakdown>
    /** G003: xác minh trích dẫn tại thời điểm bấm (tồn tại, quyền truy cập AI và băm đoạn mã). */
    verifyCitationClick?(
      projectId: string,
      citation: Pick<Citation, 'file' | 'start' | 'end' | 'snippet_hash'>
    ): Promise<VerifyCitationClickResult>
    /** G033: Báo cáo năng lực runtime thực tế (`@runtime.capabilities`). */
    runtimeCapabilities?(projectId: string): Promise<RuntimeCapabilitiesReport>
    /** G033: Chi tiết chi phí & token idempotent theo phiên (`@session.usage`). */
    usageDetails?(projectId: string, sessionId?: string): Promise<AgentSessionUsageDetails>
    /** G033: Xem trước nén ngữ cảnh sao chép an toàn (`@context.compaction`). */
    previewCompaction?(
      projectId: string,
      opts?: { sessionId?: string; reserveTokens?: number; backgroundTokens?: number }
    ): Promise<CompactionPreviewResult>
    /** G033: Thực thi nén ngữ cảnh sao chép an toàn cho phiên hiện tại. */
    executeCompaction?(
      projectId: string,
      opts?: { sessionId?: string; reserveTokens?: number; backgroundTokens?: number }
    ): Promise<CompactionPreviewResult & { compacted: boolean }>
    /** G049: Gửi/huỷ phiếu hỏi cấu trúc (`@session.form`, `approval_granting: false`). */
    submitForm?(
      projectId: string,
      input: { requestId: string; sessionId: string; turnId?: string; idempotencyKey?: string; answers: Record<string, string | string[]> }
    ): Promise<{ ok: boolean; approval_granting: false }>
    cancelForm?(
      projectId: string,
      input: { requestId: string; sessionId: string; reason?: string; note?: string }
    ): Promise<{ ok: boolean; approval_granting: false }>
    /** G050: Theo dõi & điều khiển cây tác vụ nền chỉ đọc (`subagentEnabled: true` chỉ đọc 3 tầng `nexgraph_reader`). */
    listBackgroundTasks?(projectId: string, sessionId?: string): Promise<SubagentTaskTree>
    unfollowTask?(projectId: string, taskId: string, sessionId?: string): Promise<SubagentTaskTree>
    cancelTaskTree?(projectId: string, taskId: string, sessionId?: string): Promise<SubagentTaskTree>
    /** G051: Đọc giọng nói cục bộ (`@composer.draft`, `local_only: true`, `auto_sent: false`). */
    voiceStatus?(projectId?: string, modelId?: string): Promise<{ available: boolean; status: 'ready' | 'model_missing'; modelId: string; local_only: true }>
    voiceTranscribe?(
      projectId: string,
      input: { captureId: string; sessionId?: string | null; audioBase64: string; mimeType: string; durationMs?: number; modelId?: string }
    ): Promise<VoiceTranscribeResult>
    voiceCancelTranscribe?(projectId: string, captureId: string): Promise<{ cancelled: boolean }>
    voiceCleanupProject?(projectId: string): Promise<{ cleaned: number }>
    /** G041 (J09): Danh mục công cụ `@tools.catalog` và Query Studio mini (lưu ở prefs.json, P0-16 subagent tắt). */
    toolCatalog?(
      projectId: string,
      opts?: { mode?: AgentMode; runtimeTools?: string[] }
    ): Promise<{
      mention: '@tools.catalog'
      mode: AgentMode
      allowCommands: boolean
      subagentEnabled: boolean
      counts: { total: number; read_only: number; write_gated: number; disabled: number; loaded: number }
      groups: Array<'graph' | 'file' | 'edit' | 'command' | 'web' | 'memory' | 'mcp' | 'builtin_disabled'>
      tools: Array<
        ToolCatalogEntry & {
          permission_label: 'read_only' | 'write_gated' | 'disabled'
          group: 'graph' | 'file' | 'edit' | 'command' | 'web' | 'memory' | 'mcp' | 'builtin_disabled'
          version: string
          limits: string
          runtime_sources: readonly string[]
        }
      >
      metadataOnly: true
    }>
    queryStudioList?(projectId: string): Promise<Array<{
      id: string
      version: number
      name: string
      description?: string
      projectId?: string
      steps: BatchQueryStep[]
      readOnly: true
      createdAt: number
      updatedAt: number
    }>>
    queryStudioSave?(
      projectId: string,
      input: { id?: string; name: string; description?: string; projectId?: string; steps: BatchQueryStep[] }
    ): Promise<{
      id: string
      version: number
      name: string
      description?: string
      projectId?: string
      steps: BatchQueryStep[]
      readOnly: true
      createdAt: number
      updatedAt: number
    }>
    queryStudioDelete?(projectId: string, templateId: string): Promise<{ deleted: boolean }>
    /** Thông báo hệ thống; bấm vào thì đưa cửa sổ lên. Renderer tự quyết định có gửi hay không (cửa sổ không focus, đúng cài đặt). Vắng ở host không có thông báo. */
    notify?(title: string, body: string): Promise<void>
    onEvent(cb: (projectId: string, e: AgentEvent) => void): () => void
    /** G049: Sự kiện mở/đóng/lỗi phiếu hỏi cấu trúc từ Main (`FormBridge`) sang AgentPanel. */
    onFormEvent?(cb: (projectId: string, request: AgentFormRequest | null, error?: string | null) => void): () => void
  }
  mcp: {
    /** JSON `mcpServers` cho trợ lý AI chạy MCP qua stdio. */
    config(projectId: string): Promise<{ stdio: string }>
    /** JSON `mcpServers` cho chế độ MCP toàn cục đa kho (`--global --data-dir`, CH-09). */
    globalConfig(): Promise<{ stdio: string }>
    /** Xem trước các tệp sẽ ghi cho một nền tảng (MCP, khối quy tắc, skill, hook); không ghi gì. */
    plan(agent: AgentId, projectId: string, opts?: IntegrationOptions): Promise<IntegrationPlan[]>
    apply(agent: AgentId, projectId: string, opts?: IntegrationOptions): Promise<IntegrationPlan[]>
    /** Xem trước phần NexGraph sẽ gỡ khỏi các tệp của nền tảng. */
    planRemove(agent: AgentId, projectId: string, opts?: IntegrationOptions): Promise<IntegrationPlan[]>
    remove(agent: AgentId, projectId: string, opts?: IntegrationOptions): Promise<IntegrationPlan[]>
    startHttp(projectId: string): Promise<{ url: string; key: string }>
    stopHttp(projectId: string): Promise<void>
    httpStatus(projectId: string): Promise<{ url: string } | null>
  }
  /** Dò AI agent đã cài trên máy cho hộp thoại Tích hợp (W4.3). Chỉ đọc tồn tại + tệp MCP NexGraph tự ghi. */
  integrations: {
    /** `opts.refresh` bỏ qua cache ngắn 30 s (nút "Dò lại" hoặc sau khi nối). */
    detectAgents(projectId: string, opts?: { refresh?: boolean }): Promise<DetectedAgent[]>
  }
  /** Tìm kiếm ngữ nghĩa cục bộ opt-in theo dự án (H2): trạng thái, bật/tắt, tải model, nhúng nền. */
  semanticSearch: {
    status(projectId: string): Promise<SemanticSearchStatus>
    configure(projectId: string, enabled: boolean, weight?: number): Promise<SemanticSearchStatus>
    startIndex(projectId: string, force?: boolean): Promise<SemanticSearchStatus>
    cancelIndex(projectId: string): Promise<SemanticSearchStatus>
    startDownload(projectId: string): Promise<SemanticSearchStatus>
    cancelDownload(projectId: string): Promise<SemanticSearchStatus>
    /** G025: Kiểm tra sức khoẻ kho vector & độ phủ provenance. */
    health?(projectId: string): Promise<Record<string, unknown>>
    /** G025: Danh sách chunk kèm trạng thái provenance (`verified`/`unverified`/`orphaned`/`incompatible_encoder`). */
    chunks?(
      projectId: string,
      opts?: { limit?: number; offset?: number; status?: VectorProvenanceStatus; nodeId?: string; file?: string }
    ): Promise<{
      chunks: SemanticChunkProvenance[]
      items?: SemanticChunkProvenance[]
      total?: number
      model?: string | null
      unfolded_name?: string | null
      encoder_version?: string | null
      dim?: number | null
      schema_version?: number | null
      unverified_count?: number
      orphaned_count?: number
      incompatible_count?: number
    }>
    /** G025: Phân trang ổn định theo cursor + snapshot. */
    explore?(
      projectId: string,
      params: {
        query: string
        mode?: SemanticSearchMode
        kinds?: string[]
        scope?: string
        page_size?: number
        cursor?: string | SemanticSearchCursor | null
        snapshot?: { revision?: string | null; policy_digest?: string; index_fingerprint?: string } | null
        hide_utilities?: boolean
        compact_tree?: boolean
        include_tests?: boolean
      }
    ): Promise<SemanticExplorePageResult>
    /** G025: Truy vấn ngữ nghĩa trực tiếp qua Engine `/semantic-search/query`. */
    query?(
      projectId: string,
      params: {
        query: string
        mode?: SemanticSearchMode
        kinds?: string[]
        scope?: string
        page_size?: number
        cursor?: string | SemanticSearchCursor | null
        snapshot?: { revision?: string | null; policy_digest?: string; index_fingerprint?: string } | null
        hide_utilities?: boolean
        compact_tree?: boolean
        include_tests?: boolean
      }
    ): Promise<SemanticExplorePageResult>
    listSlices?(projectId: string): Promise<SemanticSavedSlice[]>
    saveSlice?(
      projectId: string,
      input: Omit<SemanticSavedSlice, 'id' | 'created_at'> & { id?: string }
    ): Promise<SemanticSavedSlice>
    deleteSlice?(projectId: string, sliceId: string): Promise<void>
    /** Phát khi cấu hình/tải model thay đổi (để SearchPanel/IndexOptionsDialog cập nhật). */
    onChanged(cb: (projectId: string) => void): () => void
  }
  /** Theo dõi thư mục project; sự thay đổi làm main gọi refresh và engine phát `changes_updated`. */
  watch: {
    start(projectId: string): Promise<void>
    stop(projectId: string): Promise<void>
    /** Trạng thái watcher hiện tại của dự án (CH-19). */
    status(projectId: string): Promise<WatcherStatus>
    /** Tạm dừng hoặc bật lại watcher của dự án (CH-19). */
    setPaused(projectId: string, paused: boolean): Promise<WatcherStatus>
    /** Refresh nền thất bại (ví dụ graph.db chỉ đọc): renderer phải báo rõ thay vì chỉ "graph cũ hơn mã nguồn". Đã gộp lỗi lặp ở main. */
    onError(cb: (failure: WatchFailure) => void): () => void
    /** Refresh nền chạy được trở lại sau lỗi: gỡ cảnh báo cũ của dự án. */
    onRecovered(cb: (projectId: string) => void): () => void
  }
  /** Nguồn ngoài thư mục. Tiến độ job theo dõi bằng `index.status`/`index.cancel`. */
  sources: {
    /** Clone repo `https://github.com/…` hoặc `https://gitlab.com/…` vào thư mục dữ liệu app; `result.project` khi xong. */
    clone(url: string, opts?: CloneOptions): Promise<{ jobId: string }>
    list(projectId: string): Promise<SourceItem[]>
    /** Tải URL vào nguồn của dự án rồi cập nhật đồ thị; lỗi `bad_url` khi URL bị chặn. */
    add(projectId: string, url: string, opts?: SourceAddOptions): Promise<{ jobId: string }>
    remove(projectId: string, name: string): Promise<void>
    /** G030 H10: Xem đóng góp theo vị trí tài liệu ngoài và mô phỏng tác động gỡ nguồn. */
    contributions?(
      projectId: string,
      sourceOrOpts: string | { name: string }
    ): Promise<{
      source_name?: string
      content_hash?: string | null
      independent_sources: number
      holder_names?: string[]
      contributions: DocContributionItem[]
      untrusted_warnings?: string[]
    }>
    previewRemove?(
      projectId: string,
      sourceOrOpts: string | { name: string }
    ): Promise<{
      source_id: string
      source_name?: string
      content_hash: string | null
      identical_copies: string[]
      holder_after_removal: string | null
      exclusive_targets: Array<{ node_id: string; label: string; kind: string; surviving_sources?: string[] }>
      shared_targets: Array<{ node_id: string; label: string; kind: string; surviving_sources: string[] }>
      removed_links_count: number
      independent_sources_before: number
      independent_sources_after: number
      untrusted_warnings?: string[]
    }>
  },
  /** Nguồn bổ sung của Tuỳ chọn index (W11). DSN chỉ gửi xuống main, không bao giờ đọc lại được. */
  indexSources: {
    hasDsn(projectId: string): Promise<boolean>
    saveDsn(projectId: string, dsn: string | null): Promise<void>
    pickFile(kind: 'scip' | 'mcp'): Promise<string | null>
    /** Lựa chọn nguồn đã nhớ (không gồm DSN) để hộp thoại hiện lại. */
    remembered(projectId: string): Promise<IndexSources | null>
  }
  /** Bộ nhớ làm việc (W10 / W2.1 bi-temporal): đánh giá câu trả lời, Bài học, Memory neo vào node. Ghi bị từ chối (`index_running`) khi đang index. */
  memory: {
    recall(projectId: string, q: MemoryQuery): Promise<MemoryRecall>
    add(projectId: string, kind: MemoryKind, text: string, nodeIds: string[], opts?: MemoryAddOptions): Promise<MemoryAddResult>
    /** Bí danh của `add` hỗ trợ rõ `supersedesId` (W2.1). */
    remember(projectId: string, kind: MemoryKind, text: string, nodeIds: string[], opts?: MemoryAddOptions): Promise<MemoryAddResult>
    /** Xác nhận còn hiệu lực (`confirm: true`) hoặc cập nhật nội dung/trạng thái ghi nhớ (W2.1). */
    update(projectId: string, id: number, patch: MemoryPatch): Promise<MemoryItem>
    /** Xoá mềm ghi nhớ (chuyển sang `het_hieu_luc`, W2.1). */
    remove(projectId: string, id: number): Promise<MemoryDeleteResult>
    /** Engine đổi trích dẫn tệp:dòng sang node. */
    rate(projectId: string, rating: AnswerRating): Promise<{ id: number; node_ids: string[] }>
    lessons(projectId: string): Promise<Lessons>
    /** G030: Truy hồi hai trục thời gian & ghi chú neo cạnh dòng mã. */
    recallBiTemporal?(projectId: string, query: MemoryQuery): Promise<MemoryRecall>
    annotationsList?(
      projectId: string,
      opts?: { relPath?: string; nodeId?: string; includePrivate?: boolean }
    ): Promise<AnchorAnnotation[]>
    annotationsCreate?(
      projectId: string,
      input: {
        rel_path: string
        line: number
        node_id?: string | null
        content_digest?: string
        line_text?: string
        body: string
        shared?: boolean
        author?: 'user' | 'nex_pinned'
      }
    ): Promise<AnchorAnnotation>
    annotationsUpdate?(
      projectId: string,
      annotationId: string,
      patch: {
        body?: string
        shared?: boolean
        line?: number
        node_id?: string | null
        content_digest?: string
        line_text?: string
        rebind_status?: AnchorRebindStatus
      }
    ): Promise<AnchorAnnotation>
    annotationsDelete?(projectId: string, annotationId: string): Promise<{ deleted: boolean; id: string }>
    annotationsRebind?(
      projectId: string,
      input: { annotationId: string; targetLine?: number; targetNodeId?: string | null }
    ): Promise<AnchorAnnotation>
    annotationsRebindAll?(
      projectId: string,
      input?: { relPath?: string; annotationId?: string }
    ): Promise<{ annotations: AnchorAnnotation[]; updated: number }>
  }
  /** Graph chung nhiều repo (W8 & M5 G042). Thêm/gỡ chạy lại job nối cạnh liên repo; theo dõi bằng `index.status`. */
  globalGraph: {
    list(): Promise<GlobalMember[]>
    add(projectId: string): Promise<{ jobId: string }>
    remove(projectId: string): Promise<void>
    /** `projectIds` rỗng hoặc vắng: mọi dự án trong graph chung. */
    search(q: string, limit?: number, projectIds?: string[]): Promise<GlobalSearchHit[]>
    graph(projectIds: string[], limit?: number): Promise<GlobalGraph>
    /** Hộp thoại chọn thư mục ở main rồi ghi graph.json gộp; `null` khi huỷ. */
    export(projectIds: string[]): Promise<GlobalExportResult | null>
    /** G042: Truy vấn hợp đồng API liên repo với lọc giao thức, phân trang cursor. */
    contracts?(query: {
      projectIds: string[]
      protocol?: string
      repoId?: string
      cursor?: string | null
      limit?: number
      status?: string
      includeUnmatched?: boolean
      q?: string
    }): Promise<GlobalContractsResult>
    contractDetail?(contractId: string, query?: { projectIds?: string[] }): Promise<GlobalContractItem | null>
  }
  /** Pull request của GitHub qua `gh` (W7), chỉ đọc. Lỗi có `code`: `gh_missing` | `gh_auth` | `not_github` | `gh_timeout` | `gh_failed` | `pr_not_found`. */
  prs: {
    /** Tab Pull request chỉ hiện khi `available`. */
    status(projectId: string): Promise<PrAvailability>
    list(projectId: string, opts?: PrFilterOptions): Promise<PrList>
    detail(projectId: string, prNumber: number): Promise<PrDetail>
    /** G038 (G05): Hàng đợi ưu tiên PR kèm risk breakdown & ma trận xung đột. */
    triage?(
      projectId: string,
      opts?: PrFilterOptions & {
        repo?: string
        sections?: string[] | string
        fetchDiffs?: boolean
        allowDegradedAvailability?: boolean
      }
    ): Promise<PrTriageResult>
    /** G038 (G05, G11): Chi tiết tác động PR mở rộng với risk breakdown & diff tour. */
    impact?(
      projectId: string,
      prNumber: number,
      opts?: {
        repo?: string
        repoKey?: string
        sections?: string[] | string
        view?: 'default' | 'review_first'
        goal?: PrReviewGoal
        includeHidden?: boolean
        baseSha?: string
        headSha?: string
      }
    ): Promise<
      PrDetail & {
        risk_breakdown?: PrRiskBreakdownItem[]
        unmeasured_factors?: string[]
        diff_tour?: PrDiffTourResult | null
        arch_rule_violations?: ArchRuleViolation[]
      }
    >
    /** G038 (G11): Tour đọc diff theo thứ tự tác động, gắn base_sha/head_sha. */
    diffTour?(
      projectId: string,
      prNumberOrOpts?:
        | number
        | {
            pr_number?: number
            prNumber?: number
            repo?: string
            repo_key?: string
            repoKey?: string
            base_sha?: string
            baseSha?: string
            head_sha?: string
            headSha?: string
            goal?: PrReviewGoal
            include_hidden?: boolean
            includeHidden?: boolean
          },
      opts?: {
        repo?: string
        repo_key?: string
        repoKey?: string
        base_sha?: string
        baseSha?: string
        head_sha?: string
        headSha?: string
        goal?: PrReviewGoal
        include_hidden?: boolean
        includeHidden?: boolean
      }
    ): Promise<PrDiffTourResult>
    /** G038 (G11): Đánh dấu hunk đã đọc / chưa đọc theo repo_key + base_sha + head_sha + hunk_digest. */
    markHunkRead?(
      projectId: string,
      input: ReadPrHunkInput
    ): Promise<{
      project_id: string
      repo_key: string
      base_sha: string
      head_sha: string
      file_path: string
      hunk_digest: string
      read: boolean
      read_at?: number | null
      removed?: boolean
    }>
  }
  /** Phân tích ngữ nghĩa bằng AI (W9). Tiến độ job theo dõi bằng `index.status`. */
  semantic: {
    getSettings(projectId: string): Promise<ProjectAiSettings>
    setSettings(projectId: string, settings: ProjectAiSettings): Promise<ProjectAiSettings>
    estimate(projectId: string, target: SemanticTarget, noCache?: boolean, opts?: SemanticRunOptions): Promise<SemanticEstimate>
    /** Main chọn đường theo cấu hình dự án. Đường A: main tự kéo khối và gọi model đang chọn. Đường B: main gửi key xuống engine. */
    start(projectId: string, target: SemanticTarget, budget?: number, noCache?: boolean, opts?: SemanticRunOptions): Promise<{ jobId: string }>
    /**
     * Tường thuật AI tuỳ chọn đã kiểm chứng trích dẫn (W3.6), mặc định tắt (0 gọi LLM khi chưa bấm).
     * Cache đọc trước; thiếu cache cần đường B (engine chỉ sinh bản mới với transport trực tiếp).
     */
    narrative(projectId: string, target: NarrativeTarget, opts?: NarrativeOptions): Promise<NarrativeResult>
    /** Định tuyến mô hình theo vai trò (W3.6) kèm cảnh báo cửa sổ ngữ cảnh cho model đang chọn. */
    getModelRouting(): Promise<ModelRoutingView>
    setModelRouting(config: ModelRoutingView): Promise<ModelRoutingView>
    /** Token usage đường A do main đếm (engine chỉ cộng usage cho đường B); null khi job chưa chạy xong hoặc chạy đường B. */
    usage(jobId: string): Promise<{ input_tokens: number; output_tokens: number } | null>
    cancel(jobId: string): Promise<void>
  }
}

/**
 * Tham số sau `projectId` của từng lệnh `database`, suy trực tiếp từ chữ ký trong `NexGraphApi`.
 * Dùng để hook tải dữ liệu buộc đúng tuple theo lệnh: thiếu `flowId` hay đảo kiểu `level`/`processId`
 * là lỗi biên dịch, không lọt tới IPC.
 */
export type DbCommandArgs = {
  [K in keyof NexGraphApi['database']]:
    NexGraphApi['database'][K] extends (projectId: string, ...args: infer A) => unknown ? A : never
}
