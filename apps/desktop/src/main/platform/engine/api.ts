import type {
  AffectedOptions, AffectedResult, IndexOptions,
  ArchDelta, ArchDeltaOptions, ArchEvidence, ArchPattern, ArchView, ArchViewOptions, AskOptions, AskResult, CallersOptions, CallersResult, Changes, CloneOptions, CodeSlice,
  CommunityViewResult, ContextRequestOptions, DeadCodeReport, EdgeEvidenceDetail, ExplainOptions, ExportFormat, ExportOptions, ExportResult, ExportScope,
  FileGrepResult, FileOutlineResult, ContextPack, TourStep, FlowDetail, FlowList, FlowQuery, HealthScore, ImpactOfOptions, ImplementationsResult, ImportCycles, PathsOptions, ProjectMap,
  DocSection, GraphNode, GraphNodeDetail, GraphReport, GraphStats, Job, NodeExplain,
  NeighborQuery, Neighborhood, NodeImpact, PartialExtractionInfo, PathResult, ProjectSummary, PushRequest, PushResult, ReadingOrderGoal, RefreshResult, ScanInfo, ScanOptions, ScipStatsResult, SearchHit,
  SemanticTwinData, SourceAddOptions, SourceItem, SymbolProfileData, ProjectAiSettings, SemanticEstimate, SemanticProvider, SemanticTarget, TestsForResult,
  AstSearchOptions, AstSearchResult, NarrativeResult, NarrativeTarget, TopoOrderDirection, TopoOrderOptions, TopoOrderResult,
  CycleOptions, VerifyLspDiagnostic
} from '@nexgraph/contracts/graph-types'
import type { LocalWikiData } from '@nexgraph/contracts/graph-pages'
import type {
  AnswerRating, Lessons, MemoryAddOptions, MemoryAddResult, MemoryDeleteResult, MemoryItem, MemoryKind, MemoryPatch,
  MemoryQuery, MemoryRecall
} from '@nexgraph/contracts/graph-types'
import type { GlobalExportResult, GlobalGraph, GlobalMember, GlobalSearchHit } from '@nexgraph/contracts/graph-types'
import type { PrAvailability, PrDetail, PrFilterOptions, PrList } from '@nexgraph/contracts/graph-types'
import type {
  DbAnnotation,
  DbAnnotationKind,
  DbConceptualModel,
  DbDataDictionary,
  DbCrudGroup,
  DbAccessFlowDetail,
  DbAccessFlowList,
  DbCrudMatrix,
  DbDependencyOrder,
  DbDfd,
  DbDfdLevel,
  DbDiagnostic,
  DbExportOptions,
  DbExportResult,
  DbSchemaGraph,
  DbTableUsage
} from '@nexgraph/contracts/db-types'
import type { AdvisorSignalsPayload } from '@nexgraph/contracts/advisor-types'
import type { ApiRouteSequence, ApiRoutesCatalog, ApiRoutesExportResult, FeatureLesson, FeatureLessonStep, ProjectOverviewData } from '@nexgraph/contracts/overview-api'
import type {
  C4Edge,
  C4Level,
  C4ModelData,
  C4Node,
  C4NodeKind,
  InfraConfigData,
  InfraContainerItem,
  InfraPipelineItem,
  InfraPipelineStep,
  PatternCompareData,
  TechStackData
} from '@nexgraph/contracts/m2-views'
import type {
  AstRuleDefinition,
  AstRuleScanResult,
  C4ProjectionMode,
  CouplingReport,
  DiagramDiffResult,
  DiagramInputFormat,
  DiagramIr,
  DiagramKind,
  DiagramPlanSuggestion,
  DiagramReviewResult,
  DiagnosticOrigin,
  DiagnosticSeverity,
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
  StoryFilmstripData,
  TaintSimulationResult,
  TaintSliceDirection,
  TaintSliceResult,
  TaintTraceResult,
  UnifiedDiagnosticsResult
} from '@nexgraph/contracts/m3-analysis'
import type {
  ComponentFlatItem,
  ComponentTreeData,
  ComponentTreeNode,
  CrossServiceTraceView,
  ScreenApiCallRef,
  ScreenItem,
  ScreenNavEdge,
  ScreensBundleData,
  ScreensStoryboardData,
  StateEventFlow,
  StateManagementData,
  StateReaderWriterRef,
  StateStoreItem,
  UserJourneyItem,
  UserJourneysData,
  UserJourneyStep
} from '@nexgraph/contracts/m3-screens'
import type { CreatePinnedReportInput, PinnedReportItem, TabPrefItem, ViewConfidence, ViewEvidenceItem } from '@nexgraph/contracts/view-shell'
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
} from '@nexgraph/contracts/m4-review'
import type {
  BehaviorChallenge,
  EngineReportBundleResponse,
  GitRewindSnapshotItem,
  GradeChallengeResult,
  InvestigationClaimItem,
  InvestigationEvidenceItem,
  InvestigationEvidenceRole,
  InvestigationQuestion,
  InvestigationRevisionPair,
  InvestigationStatus,
  SavedTrail,
  SaveStudyInvestigationInput,
  SaveTrailPayload,
  StudyGlossaryEntry,
  StudyInvestigationItem,
  StudyPlanData,
  StudyProgressInput,
  StudyProgressResult,
  StudyQuizQuestion,
  StudyStage,
  StudyStageNodeRef,
  StudyStageStatus
} from '@nexgraph/contracts/m4-views'
import type { EngineHandle } from './launcher'
import type {
  SemanticChunkProvenance,
  SemanticExplorePageResult,
  SemanticSearchCursor,
  SemanticSearchMode,
  SemanticSearchStatus,
  VectorProvenanceStatus
} from '@nexgraph/contracts/semantic-search-types'
import type {
  BatchQueryRequest,
  BatchQueryResult,
  DesignTokensPayload,
  EvalSummaryPayload,
  GlobalContractItem,
  GlobalContractsResult,
  ObservedHttpDiffReport,
  ObservedHttpStatus,
  TabularInspectInput,
  TabularInspectResult,
  VoiceTranscribeResult
} from '@nexgraph/contracts/m5-extensions'

/** Payload thô từ endpoint `/v1/projects/{id}/git/hotspots` của Engine (M4). */
export interface EngineGitHotspotsPayload {
  has_git: boolean
  reason?: string | null
  head_sha: string | null
  branch?: string | null
  shallow_clone?: boolean
  history_limited?: boolean
  history_limit_reason?: string | null
  scope?: string | null
  window?: string | null
  timeline: Array<{
    sha: string
    short_sha: string
    author: string
    email_hash_or_name?: string
    timestamp: string
    message: string
    files_changed: number
    insertions?: number
    deletions?: number
    files?: string[]
  }>
  hotspots: Array<{
    file: string
    commits_count: number
    churn: number
    complexity: number
    hotspot_score: number
    last_modified: string
    top_authors: string[]
    insertions?: number
    deletions?: number
    authors_count?: number
    shallow_clone?: boolean
    history_limited?: boolean
    history_limit_reason?: string | null
    coupling_max?: number | null
    max_denom?: number | null
    role_summary?: Record<string, number>
    session_edits?: number
    community_id?: number | null
    community_label?: string | null
    trend?: 'up' | 'down' | 'flat' | null
  }>
  bus_factor: Array<{
    area: string
    files_count: number
    primary_author: string
    primary_share_pct: number
    contributors_count: number
    at_risk: boolean
    total_commits?: number
    contributors?: Array<{ author: string; commits: number; share_pct: number }>
    files?: string[]
  }>
  change_coupling: Array<{
    file_a: string
    file_b: string
    co_changes: number
    support_pct: number
    commits_a?: number
    commits_b?: number
    coupling_pct?: number
    max_denom?: number
    coupling_max?: number
    cross_cluster?: boolean
    hidden_dependency?: boolean
    shared_commits?: Array<{ sha: string; subject?: string; message?: string; timestamp?: number | string }>
  }>
  cochange?: Record<string, unknown> | null
  snapshots: Array<{
    id: number
    commit_sha: string
    short_sha: string
    created_at: number
    blocks_count: number
    links_count: number
    delta_from_previous?: ArchDelta | null
  }>
  rewind_timeline?: GitRewindSnapshotItem[]
  stats?: Record<string, number>
  evidence?: ViewEvidenceItem[]
}

/** Khối do `GET /v1/jobs/{id}/llm/next` trả về (đặt ở tầng platform để tránh đảo tầng sang features). */
export interface LlmChunk {
  chunk_id: string
  system: string
  user: string
  images?: string[]
  image_types?: string[]
  max_output_tokens: number
}

export class EngineApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly jobId?: string
  ) {
    super(message)
    this.name = 'EngineApiError'
  }
}

type Target = Pick<EngineHandle, 'baseUrl' | 'token'>

/** `?lang=` chỉ có khi renderer truyền ngôn ngữ UI; không truyền thì engine giữ mặc định cũ. */
const langQuery = (lang?: 'vi' | 'en'): string => lang ? `?${new URLSearchParams({ lang })}` : ''

export class EngineApi {
  constructor(private readonly h: Target, private readonly modelAudience = false) {}

  forModel(): EngineApi {
    return new EngineApi(this.h, true)
  }

  private async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`${this.h.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.h.token}`,
        ...(this.modelAudience ? { 'X-NexGraph-Audience': 'model' } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal
    }).catch((error: unknown) => {
      if (signal?.aborted) throw new EngineApiError(504, 'engine_timeout', 'Engine không phản hồi kịp. Hãy thử lại.')
      if (error instanceof TypeError) throw new EngineApiError(503, 'engine_unavailable', 'Không kết nối được engine.')
      throw error
    })
    if (!res.ok) {
      let code = 'http_error'
      let message = `Engine trả về ${res.status} cho ${path}`
      let jobId: string | undefined
      try {
        const e = (await res.json()) as { error?: { code?: string; message?: string; job_id?: string } }
        code = e.error?.code ?? code
        message = e.error?.message ?? message
        if (typeof e.error?.job_id === 'string') jobId = e.error.job_id
      } catch {
        /* thân không phải JSON */
      }
      throw new EngineApiError(res.status, code, message, jobId)
    }
    return (await res.json()) as T
  }

  openProject(path: string): Promise<ProjectSummary> {
    return this.request('POST', '/v1/projects', { path }, AbortSignal.timeout(15_000))
  }
  listProjects(): Promise<ProjectSummary[]> {
    return this.request('GET', '/v1/projects', undefined, AbortSignal.timeout(15_000))
  }
  async removeProject(pid: string): Promise<void> {
    await this.request('DELETE', `/v1/projects/${encodeURIComponent(pid)}`, undefined, AbortSignal.timeout(15_000))
  }
  /** `postgresDsn` chỉ do main đọc từ kho khoá (W11); renderer không bao giờ thấy nó. */
  startIndex(pid: string, o?: IndexOptions, postgresDsn?: string): Promise<{ job_id: string }> {
    const s = o?.sources
    const mergedExclude = Array.from(new Set([...(o?.exclude ?? []), ...(o?.policyExclude ?? [])]))
    const body = {
      ...(o?.subdir ? { subdir: o.subdir } : {}), ...(mergedExclude.length ? { exclude: mergedExclude } : {}),
      ...(o?.includeGlobs?.length ? { include_globs: o.includeGlobs } : {}),
      ...(o?.scopeSnapshot ? { scope_snapshot: o.scopeSnapshot } : {}),
      // Không gửi cờ = engine giữ tuỳ chọn lần trước; false là tắt tường minh.
      ...(o?.includeDocs !== undefined ? { include_docs: o.includeDocs } : {}),
      ...(o?.includeMedia !== undefined ? { include_media: o.includeMedia } : {}),
      ...(o?.includeImages !== undefined ? { include_images: o.includeImages } : {}),
      ...(o?.includeConfig !== undefined ? { include_config: o.includeConfig } : {}),
      ...(o?.graphifyCompat !== undefined ? { graphify_compat: o.graphifyCompat } : {}),
      ...(o?.whisperModel ? { whisper_model: o.whisperModel } : {}),
      ...(o?.precisionMode ? { precision_mode: o.precisionMode } : {}),
      ...(o?.workers ? { workers: o.workers } : {}), ...(o?.force ? { force: true } : {}),
      ...(s ? { sources: { cargo: !!s.cargo, manifests: !!s.manifests, scip_files: s.scipFiles ?? [], mcp_files: s.mcpFiles ?? [],
        ...(s.postgres && postgresDsn ? { postgres_dsn: postgresDsn } : {}) } } : {})
    }
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/index`, Object.keys(body).length ? body : undefined,
      AbortSignal.timeout(15_000))
  }
  scan(pid: string, o?: ScanOptions): Promise<ScanInfo> {
    const p = new URLSearchParams()
    if (o?.subdir?.trim()) p.set('subdir', o.subdir.trim())
    for (const item of o?.exclude ?? []) if (item.trim()) p.append('exclude', item.trim())
    for (const item of o?.policyExclude ?? []) if (item.trim()) p.append('policy_exclude', item.trim())
    for (const item of o?.includeGlobs ?? []) if (item.trim()) p.append('include_globs', item.trim())
    if (o?.includeDocs !== undefined) p.set('include_docs', String(Boolean(o.includeDocs)))
    if (o?.includeMedia !== undefined) p.set('include_media', String(Boolean(o.includeMedia)))
    if (o?.includeConfig !== undefined) p.set('include_config', String(Boolean(o.includeConfig)))
    if (o?.includeImages !== undefined) p.set('include_images', String(Boolean(o.includeImages)))
    const qs = p.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/scan${qs ? `?${qs}` : ''}`, undefined, AbortSignal.timeout(20_000))
  }
  async aiSourceExcludes(pid: string): Promise<string[]> {
    try {
      const result = await this.request<{ exclude: string[] }>('GET', `/v1/projects/${encodeURIComponent(pid)}/ai/source-scope`,
        undefined, AbortSignal.timeout(5_000))
      return result.exclude
    } catch (error) {
      if (error instanceof EngineApiError && (error.code === 'not_indexed' || error.code === 'index_running')) return []
      throw error
    }
  }
  search(pid: string, q: string, o?: { kinds?: string[]; limit?: number; mode?: SemanticSearchMode; explain?: boolean }): Promise<SearchHit[]> {
    const p = new URLSearchParams({ q })
    if (o?.kinds?.length) p.set('kinds', o.kinds.join(','))
    if (o?.limit !== undefined) p.set('limit', String(o.limit))
    if (o?.mode && o.mode !== 'keyword') p.set('mode', o.mode)
    if (o?.explain) p.set('explain', 'true')
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/search?${p}`)
  }
  callers(pid: string, q: CallersOptions): Promise<CallersResult> {
    const p = new URLSearchParams({ node: q.node })
    if (q.depth !== undefined) p.set('depth', String(q.depth))
    if (q.limit !== undefined) p.set('limit', String(q.limit))
    if (q.crossCheck !== undefined) p.set('cross_check', String(Boolean(q.crossCheck)))
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/callers?${p}`)
  }
  semanticSearchStatus(pid: string): Promise<SemanticSearchStatus> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/semantic-search`, undefined, AbortSignal.timeout(15_000))
  }
  semanticSearchConfigure(pid: string, enabled: boolean, weight?: number): Promise<SemanticSearchStatus> {
    return this.request('PUT', `/v1/projects/${encodeURIComponent(pid)}/semantic-search`,
      weight === undefined ? { enabled } : { enabled, weight }, AbortSignal.timeout(15_000))
  }
  semanticSearchStartIndex(pid: string, force = false): Promise<SemanticSearchStatus> {
    const q = force ? '?force=true' : ''
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/semantic-search/index${q}`, undefined, AbortSignal.timeout(15_000))
  }
  semanticSearchCancelIndex(pid: string): Promise<SemanticSearchStatus> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/semantic-search/index/cancel`, undefined, AbortSignal.timeout(15_000))
  }
  semanticSearchStartDownload(pid: string): Promise<SemanticSearchStatus> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/semantic-search/download`, undefined, AbortSignal.timeout(15_000))
  }
  semanticSearchCancelDownload(pid: string): Promise<SemanticSearchStatus> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/semantic-search/download/cancel`, undefined, AbortSignal.timeout(15_000))
  }
  architecture(
    pid: string,
    parentOrOpts?: string | (Omit<ArchViewOptions, 'view'> & {
      view?: ArchViewOptions['view'] | 'story' | 'deployment'
      projection?: C4ProjectionMode
      level?: C4Level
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
  ): Promise<ArchView> {
    const opts = typeof parentOrOpts === 'string' ? { parent: parentOrOpts } : parentOrOpts
    const p = new URLSearchParams()
    if (opts?.parent) p.set('parent', opts.parent)
    if (opts?.view) p.set('view', opts.view)
    if (opts?.projection) p.set('projection', opts.projection)
    if (opts?.level) p.set('level', opts.level)
    if (opts?.focus) p.set('focus', opts.focus)
    if (opts?.sections !== undefined) {
      const sec = Array.isArray(opts.sections) ? opts.sections.join(',') : opts.sections
      if (sec.trim()) p.set('sections', sec.trim())
    }
    if (opts?.scope) p.set('scope', opts.scope)
    if (opts?.lang) p.set('lang', opts.lang)
    if (opts?.detail !== undefined) p.set('detail', String(opts.detail))
    if (opts?.mode) p.set('mode', opts.mode)
    if (opts?.webglAvailable !== undefined) p.set('webgl_available', String(opts.webglAvailable))
    if (opts?.reducedMotion !== undefined) p.set('reduced_motion', String(opts.reducedMotion))
    if (opts?.selectedId) p.set('selected_id', opts.selectedId)
    if (opts?.sceneId) p.set('scene_id', opts.sceneId)
    if (opts?.communityFilter) p.set('community_filter', opts.communityFilter)
    if (opts?.relationFilter) p.set('relation_filter', opts.relationFilter)
    if (opts?.searchQuery) p.set('search_query', opts.searchQuery)
    if (opts?.evidenceOnly !== undefined) p.set('evidence_only', String(opts.evidenceOnly))
    const qs = p.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture${qs ? `?${qs}` : ''}`)
  }
  community(
    pid: string,
    cid: string,
    opts?: { limit?: number; includeBoundary?: boolean; sections?: string[] | string }
  ): Promise<CommunityViewResult> {
    const p = new URLSearchParams()
    if (opts?.limit !== undefined) p.set('limit', String(opts.limit))
    if (opts?.includeBoundary) p.set('include_boundary', 'true')
    if (opts?.sections !== undefined) {
      const sec = Array.isArray(opts.sections) ? opts.sections.join(',') : opts.sections
      if (sec.trim()) p.set('sections', sec.trim())
    }
    const qs = p.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/communities/${encodeURIComponent(cid)}${qs ? `?${qs}` : ''}`)
  }
  archEvidence(pid: string, from: string, to: string, limit?: number): Promise<ArchEvidence[]> {
    const p = new URLSearchParams({ from, to })
    if (limit !== undefined) p.set('limit', String(limit))
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture/evidence?${p}`)
  }
  edgeEvidence(pid: string, opts: { sourceId: string; targetId: string; line?: number }): Promise<EdgeEvidenceDetail> {
    const p = new URLSearchParams({ source_id: opts.sourceId, target_id: opts.targetId })
    if (opts.line !== undefined) p.set('line', String(opts.line))
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture/edge-evidence?${p}`)
  }
  evidence(
    pid: string,
    opts: {
      fromBlock?: string
      toBlock?: string
      edge?: { sourceId: string; targetId: string; line?: number }
      claim?: Record<string, unknown> | string
      view?: 'diagram_diff'
      diagramSource?: string
      diagramFormat?: DiagramInputFormat
      scopeNodeIds?: string[]
      limit?: number
    }
  ): Promise<unknown> {
    const body: Record<string, unknown> = {}
    if (opts.fromBlock !== undefined) body.from_block = opts.fromBlock
    if (opts.toBlock !== undefined) body.to_block = opts.toBlock
    if (opts.edge !== undefined) {
      body.edge = {
        source_id: opts.edge.sourceId,
        target_id: opts.edge.targetId,
        ...(opts.edge.line !== undefined ? { line: opts.edge.line } : {})
      }
    }
    if (opts.claim !== undefined) body.claim = opts.claim
    if (opts.view !== undefined) body.view = opts.view
    if (opts.diagramSource !== undefined) body.diagram_source = opts.diagramSource
    if (opts.diagramFormat !== undefined) body.diagram_format = opts.diagramFormat
    if (opts.scopeNodeIds !== undefined) body.scope_node_ids = opts.scopeNodeIds
    if (opts.limit !== undefined) body.limit = opts.limit
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/evidence`, body, AbortSignal.timeout(20_000))
  }
  archPattern(pid: string, lang?: 'vi' | 'en'): Promise<ArchPattern> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture/pattern${langQuery(lang)}`)
  }
  archDelta(pid: string, o?: ArchDeltaOptions & { parent?: string }): Promise<ArchDelta> {
    const params = new URLSearchParams()
    if (o?.base?.trim()) params.set('base', o.base.trim())
    if (o?.head?.trim()) params.set('head', o.head.trim())
    if (o?.parent?.trim()) params.set('parent', o.parent.trim())
    if (o?.scope?.trim()) params.set('scope', o.scope.trim())
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture/delta${q ? `?${q}` : ''}`,
      undefined, AbortSignal.timeout(30_000))
  }
  getArchRules(pid: string, ruleId?: string): Promise<ArchRuleSetPayload | null> {
    const params = new URLSearchParams()
    if (ruleId?.trim()) params.set('rule_id', ruleId.trim())
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture/rules${q ? `?${q}` : ''}`,
      undefined, AbortSignal.timeout(15_000))
  }
  saveArchRules(pid: string, body: ArchRuleSetPayload & { expected_version?: number }): Promise<ArchRuleSetPayload> {
    return this.request('PUT', `/v1/projects/${encodeURIComponent(pid)}/architecture/rules`, body, AbortSignal.timeout(15_000))
  }
  checkArchRules(
    pid: string,
    body?: {
      scope?: ArchRuleScope
      rule_set?: ArchRuleSetPayload
      baseline?: ArchBaselineRecord
      baseline_id?: string
      reduce_debt_only?: boolean
    }
  ): Promise<ArchRulesCheckResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/architecture/rules/check`, body ?? {}, AbortSignal.timeout(30_000))
  }
  getArchBaseline(
    pid: string,
    opts?: { baseline_id?: string; rule_set_hash?: string; scope_digest?: string }
  ): Promise<ArchBaselineRecord | null> {
    const params = new URLSearchParams()
    if (opts?.baseline_id?.trim()) params.set('baseline_id', opts.baseline_id.trim())
    if (opts?.rule_set_hash?.trim()) params.set('rule_set_hash', opts.rule_set_hash.trim())
    if (opts?.scope_digest?.trim()) params.set('scope_digest', opts.scope_digest.trim())
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture/baseline${q ? `?${q}` : ''}`,
      undefined, AbortSignal.timeout(15_000))
  }
  saveArchBaseline(
    pid: string,
    body: {
      id?: string
      rule_set_hash: string
      scope_digest?: string
      scope?: ArchRuleScope
      violations: ArchRuleViolation[]
    }
  ): Promise<ArchBaselineRecord> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/architecture/baseline`, body, AbortSignal.timeout(15_000))
  }
  dbSchema(pid: string): Promise<DbSchemaGraph> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/database/schema`, undefined, AbortSignal.timeout(30_000))
  }
  dbTableUsage(pid: string, tableId: string): Promise<DbTableUsage> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/database/table/${encodeURIComponent(tableId)}/usage`, undefined, AbortSignal.timeout(30_000))
  }
  dbDiagnostics(pid: string): Promise<DbDiagnostic[]> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/database/diagnostics`, undefined, AbortSignal.timeout(30_000))
  }
  dbConceptual(pid: string): Promise<DbConceptualModel> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/database/conceptual`, undefined, AbortSignal.timeout(30_000))
  }
  dbDictionary(pid: string): Promise<DbDataDictionary> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/database/dictionary`, undefined, AbortSignal.timeout(30_000))
  }
  dbDependencyOrder(pid: string): Promise<DbDependencyOrder> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/database/dependency-order`, undefined, AbortSignal.timeout(30_000))
  }
  dbCrudMatrix(pid: string, group: DbCrudGroup = 'file'): Promise<DbCrudMatrix> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/database/crud-matrix?group=${group}`, undefined, AbortSignal.timeout(30_000))
  }
  dbAccessFlows(pid: string): Promise<DbAccessFlowList> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/database/access-flows`, undefined, AbortSignal.timeout(30_000))
  }
  dbAccessFlow(pid: string, flowId: number, full = false): Promise<DbAccessFlowDetail> {
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/database/access-flows/${flowId}${full ? '?full=true' : ''}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
  }
  dbDfd(pid: string, level: DbDfdLevel = 1, processId?: string): Promise<DbDfd> {
    const params = new URLSearchParams()
    if (level !== 1) params.set('level', String(level))
    if (processId !== undefined) params.set('process', processId)
    const query = params.toString()
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/database/dfd${query ? `?${query}` : ''}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
  }
  dbAnnotations(pid: string): Promise<DbAnnotation[]> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/database/annotations`, undefined, AbortSignal.timeout(15_000))
  }
  dbSetAnnotation(pid: string, kind: DbAnnotationKind, key: string, value: string): Promise<DbAnnotation[]> {
    return this.request('PUT', `/v1/projects/${encodeURIComponent(pid)}/database/annotations`, { kind, key, value }, AbortSignal.timeout(15_000))
  }
  dbExport(pid: string, opts: DbExportOptions): Promise<DbExportResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/database/export-html`, opts, AbortSignal.timeout(60_000))
  }
  refresh(pid: string): Promise<RefreshResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/refresh`)
  }
  changes(
    pid: string,
    o?: { refresh?: boolean; includeHttp?: boolean; includeCochange?: boolean; scope?: string; window?: string }
  ): Promise<Changes> {
    const params = new URLSearchParams()
    if (o?.refresh === false) params.set('refresh', 'false')
    if (o?.includeHttp === false) params.set('include_http', 'false')
    if (o?.includeCochange !== undefined) params.set('include_cochange', String(o.includeCochange))
    if (o?.scope?.trim()) params.set('scope', o.scope.trim())
    if (o?.window?.trim()) params.set('window', o.window.trim())
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/changes${q ? `?${q}` : ''}`)
  }
  verify(
    pid: string,
    body?: {
      files?: string[]
      lsp_diagnostics?: VerifyLspDiagnostic[]
      include_http?: boolean
      include_hunks?: boolean
      claims?: (Record<string, unknown> | string)[]
      sections?: string[] | string
      base?: string
      head?: string
      scope?: string
    }
  ): Promise<VerifyChanges> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/verify`, body ?? {}, AbortSignal.timeout(30_000))
  }
  getDocDrift(
    pid: string,
    opts?: {
      files?: string[]
      base?: string
      head?: string
      scope?: string
      include_ok?: boolean
    }
  ): Promise<DocDriftReport> {
    const params = new URLSearchParams()
    if (opts?.files?.length) params.set('files', opts.files.join(','))
    if (opts?.base?.trim()) params.set('base', opts.base.trim())
    if (opts?.head?.trim()) params.set('head', opts.head.trim())
    if (opts?.scope?.trim()) params.set('scope', opts.scope.trim())
    if (opts?.include_ok !== undefined) params.set('include_ok', String(opts.include_ok))
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/doc-drift${q ? `?${q}` : ''}`, undefined, AbortSignal.timeout(30_000))
  }
  getJob(id: string): Promise<Job> {
    return this.request('GET', `/v1/jobs/${encodeURIComponent(id)}`, undefined, AbortSignal.timeout(5_000))
  }
  cancelJob(id: string): Promise<{ cancelled: boolean }> {
    return this.request('DELETE', `/v1/jobs/${encodeURIComponent(id)}`, undefined, AbortSignal.timeout(15_000))
  }
  stats(pid: string, o?: { sections?: string[] | string }): Promise<GraphStats & { eval?: EvalSummaryPayload }> {
    const p = new URLSearchParams()
    const rawSections = Array.isArray(o?.sections) ? o.sections.join(',') : o?.sections
    if (rawSections?.trim()) p.set('sections', rawSections.trim())
    const qs = p.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/stats${qs ? `?${qs}` : ''}`, undefined, AbortSignal.timeout(20_000))
  }
  getNode(
    pid: string,
    id: string,
    o?: { sections?: string[] | string; anchor?: string; readingLevel?: 'plain' | 'technical' }
  ): Promise<GraphNodeDetail> {
    const p = new URLSearchParams()
    const rawSections = Array.isArray(o?.sections) ? o.sections.join(',') : o?.sections
    if (rawSections?.trim()) p.set('sections', rawSections.trim())
    if (o?.anchor?.trim()) p.set('anchor', o.anchor.trim())
    if (o?.readingLevel) p.set('reading_level', o.readingLevel)
    const qs = p.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/nodes/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`)
  }
  implementations(pid: string, o: { node: string; line?: number; argCount?: number }): Promise<ImplementationsResult> {
    const p = new URLSearchParams({ node: o.node })
    if (o.line !== undefined) p.set('line', String(o.line))
    if (o.argCount !== undefined) p.set('arg_count', String(o.argCount))
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/implementations?${p}`)
  }
  scipStats(pid: string): Promise<ScipStatsResult> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/scip`, undefined, AbortSignal.timeout(15_000))
  }
  neighbors(pid: string, q: NeighborQuery): Promise<Neighborhood> {
    const p = new URLSearchParams({ node: q.node })
    if (q.types?.length) p.set('types', q.types.join(','))
    if (q.relations?.length) p.set('relations', q.relations.join(','))
    if (q.direction) p.set('direction', q.direction)
    if (q.depth !== undefined) p.set('depth', String(q.depth))
    if (q.limit !== undefined) p.set('limit', String(q.limit))
    if (q.cursor) p.set('cursor', q.cursor)
    if (q.cross_check !== undefined) p.set('cross_check', String(Boolean(q.cross_check)))
    if (q.view) p.set('view', q.view)
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/neighbors?${p}`)
  }
  code(pid: string, file: string, start?: number, end?: number): Promise<CodeSlice> {
    const p = new URLSearchParams({ file })
    if (start !== undefined) p.set('start', String(start))
    if (end !== undefined) p.set('end', String(end))
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/code?${p}`)
  }
  explain(pid: string, nodeId: string, o?: ExplainOptions): Promise<NodeExplain> {
    const params = new URLSearchParams({ node: nodeId })
    if (o?.limit !== undefined) params.set('limit', String(o.limit))
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/explain?${params}`)
  }
  section(pid: string, nodeId: string, opts?: { includeContributions?: boolean }): Promise<DocSection> {
    const params = new URLSearchParams({ node: nodeId })
    if (opts?.includeContributions) params.set('include_contributions', 'true')
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/section?${params}`)
  }
  /** Công cụ ngoài có trên máy (ffmpeg, faster-whisper, git, gh, yt-dlp). */
  tools(): Promise<Record<string, boolean>> {
    return this.request('GET', '/v1/tools')
  }
  report(pid: string, lang?: 'vi' | 'en'): Promise<GraphReport> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/report${langQuery(lang)}`)
  }
  reportHealth(pid: string): Promise<HealthScore> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/report/health`, undefined, AbortSignal.timeout(30_000))
  }
  reportDeadCode(
    pid: string,
    opts?: { limit?: number; mode?: 'summary' | 'full'; include_exempted?: boolean; include_clones?: boolean }
  ): Promise<DeadCodeReport & Partial<DeadCodeResult>> {
    const params = new URLSearchParams()
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit))
    if (opts?.mode) params.set('mode', opts.mode)
    if (opts?.include_exempted !== undefined) params.set('include_exempted', String(opts.include_exempted))
    if (opts?.include_clones !== undefined) params.set('include_clones', String(opts.include_clones))
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/report/dead-code${q ? `?${q}` : ''}`,
      undefined, AbortSignal.timeout(30_000))
  }
  paths(pid: string, nodeIds: string[], o?: PathsOptions): Promise<PathResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/paths`, {
      node_ids: nodeIds,
      ...(o?.maxHops !== undefined ? { max_hops: o.maxHops } : {}),
      ...(o?.directed !== undefined ? { directed: o.directed } : {}),
      ...(o?.alternatives !== undefined ? { alternatives: o.alternatives } : {}),
      ...(o?.relations !== undefined ? { relations: o.relations } : {}),
      ...(o?.direction !== undefined ? { direction: o.direction } : {})
    })
  }
  impactOf(
    pid: string,
    nodeId?: string,
    opts?: ImpactOfOptions & {
      includeCochange?: boolean
      scope?: string
      window?: string
      files?: string[]
      minCoChanges?: number
      minCoupling?: number
    }
  ): Promise<NodeImpact> {
    const p = new URLSearchParams()
    if (nodeId) p.set('node', nodeId)
    if (opts?.anchor) p.set('anchor', JSON.stringify(opts.anchor))
    if (opts?.diffScope) p.set('diff_scope', opts.diffScope)
    if (opts?.includeCochange !== undefined) p.set('include_cochange', String(opts.includeCochange))
    if (opts?.scope?.trim()) p.set('scope', opts.scope.trim())
    if (opts?.window?.trim()) p.set('window', opts.window.trim())
    if (opts?.files?.length) p.set('files', opts.files.join(','))
    if (opts?.minCoChanges !== undefined) p.set('min_co_changes', String(opts.minCoChanges))
    if (opts?.minCoupling !== undefined) p.set('min_coupling', String(opts.minCoupling))
    if (!p.has('node') && !p.has('anchor') && !p.has('diff_scope') && !p.has('include_cochange')) {
      p.set('node', nodeId ?? '')
    }
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/impact?${p}`)
  }
  getCochange(
    pid: string,
    opts?: {
      files?: string[]
      scope?: string
      window?: string
      minCoChanges?: number
      minCoupling?: number
      maxCommits?: number
      limit?: number
    }
  ): Promise<CochangeResult> {
    return this.request(
      'POST',
      `/v1/projects/${encodeURIComponent(pid)}/cochange`,
      {
        ...(opts?.files?.length ? { files: opts.files } : {}),
        ...(opts?.scope?.trim() ? { scope: opts.scope.trim() } : {}),
        ...(opts?.window?.trim() ? { window: opts.window.trim() } : {}),
        ...(opts?.minCoChanges !== undefined ? { min_co_changes: opts.minCoChanges } : {}),
        ...(opts?.minCoupling !== undefined ? { min_coupling: opts.minCoupling } : {}),
        ...(opts?.maxCommits !== undefined ? { max_commits: opts.maxCommits } : {}),
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {})
      },
      AbortSignal.timeout(30_000)
    )
  }
  async affected(pid: string, opts: AffectedOptions): Promise<AffectedResult> {
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
      throw new EngineApiError(400, 'bad_param', 'Thiếu tham số truy vấn affected')
    }
    const rawSeed = opts.seed
    let seed: string | string[]
    if (typeof rawSeed === 'string') {
      if (!rawSeed.trim()) throw new EngineApiError(400, 'bad_param', 'Hạt giống affected không được rỗng')
      seed = rawSeed
    } else if (Array.isArray(rawSeed) && rawSeed.length > 0) {
      const cleaned: string[] = []
      for (const item of rawSeed) {
        if (typeof item !== 'string' || !item.trim()) {
          throw new EngineApiError(400, 'bad_param', 'Hạt giống affected không được rỗng')
        }
        cleaned.push(item)
      }
      seed = cleaned
    } else {
      throw new EngineApiError(400, 'bad_param', 'Hạt giống affected không hợp lệ')
    }
    let depth = 3
    if (opts.depth !== undefined) {
      if (typeof opts.depth !== 'number' || !Number.isFinite(opts.depth)) {
        throw new EngineApiError(400, 'bad_param', 'Độ sâu affected không hợp lệ')
      }
      depth = Math.min(3, Math.max(1, Math.floor(opts.depth)))
    }
    const body: Record<string, unknown> = { seed, depth }
    if (opts.relation_filter !== undefined) body.relation_filter = opts.relation_filter
    if (opts.exclude_hubs !== undefined) body.exclude_hubs = Boolean(opts.exclude_hubs)
    if (opts.exclude_hubs_percentile !== undefined) body.exclude_hubs_percentile = opts.exclude_hubs_percentile
    if (opts.include_http !== undefined) body.include_http = Boolean(opts.include_http)
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/affected`, body)
  }
  testsFor(pid: string, nodeId: string, opts?: { includePaths?: boolean }): Promise<TestsForResult> {
    const p = new URLSearchParams({ node_id: nodeId })
    if (opts?.includePaths) p.set('include_paths', 'true')
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/tests-for?${p}`)
  }
  ask(pid: string, question: string, o?: AskOptions): Promise<AskResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/ask`, { question, ...o })
  }
  recluster(pid: string): Promise<{ communities: number }> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/communities`)
  }
  flows(pid: string, opts?: FlowQuery): Promise<FlowList> {
    const params = new URLSearchParams()
    if (opts?.q) params.set('q', opts.q)
    if (opts?.kind) params.set('kind', opts.kind)
    if (opts?.node) params.set('node', opts.node)
    if (opts?.limit != null) params.set('limit', String(opts.limit))
    if (opts?.offset != null) params.set('offset', String(opts.offset))
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/flows${q ? `?${q}` : ''}`)
  }
  async flow(
    pid: string,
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
  ): Promise<FlowDetail> {
    if (typeof flowId !== 'number' || !Number.isSafeInteger(flowId) || flowId < 1) {
      throw new EngineApiError(400, 'bad_param', 'flow_id không hợp lệ')
    }
    const params = new URLSearchParams()
    if (opts?.view) params.set('view', opts.view)
    if (opts?.include_boundaries !== undefined) params.set('include_boundaries', String(opts.include_boundaries))
    if (opts?.depth !== undefined) params.set('depth', String(opts.depth))
    if (opts?.include_guards !== undefined) params.set('include_guards', String(opts.include_guards))
    if (opts?.include_effects !== undefined) params.set('include_effects', String(opts.include_effects))
    if (opts?.includeRuntime !== undefined) params.set('include_runtime', String(Boolean(opts.includeRuntime)))
    if (opts?.runId) params.set('run_id', opts.runId)
    if (opts?.compare !== undefined) params.set('compare', String(opts.compare))
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/flows/${flowId}${q ? `?${q}` : ''}`)
  }
  async flowMotifs(
    pid: string,
    opts: { flowAId: number; flowBId?: number; hideUtility?: boolean; hideTest?: boolean; minLength?: number }
  ): Promise<FlowMotifsComparisonResult> {
    if (typeof opts.flowAId !== 'number' || !Number.isSafeInteger(opts.flowAId) || opts.flowAId < 1) {
      throw new EngineApiError(400, 'bad_param', 'flowAId không hợp lệ')
    }
    const params = new URLSearchParams()
    if (opts.flowBId !== undefined) {
      if (!Number.isSafeInteger(opts.flowBId) || opts.flowBId < 1) {
        throw new EngineApiError(400, 'bad_param', 'flowBId không hợp lệ')
      }
      params.set('compare', String(opts.flowBId))
    }
    if (opts.hideUtility !== undefined) params.set('exclude_utilities', String(Boolean(opts.hideUtility)))
    if (opts.hideTest !== undefined) params.set('exclude_tests', String(Boolean(opts.hideTest)))
    if (opts.minLength !== undefined) params.set('min_length', String(opts.minLength))
    const q = params.toString()
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/flows/${opts.flowAId}/motifs${q ? `?${q}` : ''}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
  }
  getFlowsCrossService(pid: string): Promise<CrossServiceTraceView> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/flows/cross-service`, undefined, AbortSignal.timeout(30_000))
  }
  traceFlow(
    pid: string,
    opts?: {
      flowId?: number
      entry?: string
      includeHttp?: boolean
      view?: string
      includeBoundaries?: boolean
      depth?: number
      includeGuards?: boolean
      includeEffects?: boolean
      includeRuntime?: boolean
      runId?: string
      compare?: number
    }
  ): Promise<unknown> {
    const params = new URLSearchParams()
    if (opts?.flowId !== undefined) params.set('flow_id', String(opts.flowId))
    if (opts?.entry) params.set('entry', opts.entry)
    if (opts?.includeHttp !== undefined) params.set('include_http', String(Boolean(opts.includeHttp)))
    if (opts?.view) params.set('view', opts.view)
    if (opts?.includeBoundaries !== undefined) params.set('include_boundaries', String(Boolean(opts.includeBoundaries)))
    if (opts?.depth !== undefined) params.set('depth', String(opts.depth))
    if (opts?.includeGuards !== undefined) params.set('include_guards', String(Boolean(opts.includeGuards)))
    if (opts?.includeEffects !== undefined) params.set('include_effects', String(Boolean(opts.includeEffects)))
    if (opts?.includeRuntime !== undefined) params.set('include_runtime', String(Boolean(opts.includeRuntime)))
    if (opts?.runId) params.set('run_id', opts.runId)
    if (opts?.compare !== undefined) params.set('compare', String(opts.compare))
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/trace${q ? `?${q}` : ''}`, undefined, AbortSignal.timeout(30_000))
  }
  async semanticTwin(pid: string, opts: { nodeId?: string; file?: string }): Promise<SemanticTwinData> {
    const node = opts?.nodeId?.trim()
    const file = opts?.file?.trim()
    if (Boolean(node) === Boolean(file)) {
      throw new EngineApiError(400, 'bad_param', 'Phải cung cấp đúng một trong hai tham số: nodeId hoặc file')
    }
    const params = new URLSearchParams()
    if (node) params.set('node', node)
    else if (file) params.set('file', file)
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/flows/twin?${params}`)
  }
  symbolProfile(
    pid: string,
    opts: { nodeId?: string; label?: string; file?: string; kind?: string; anchor?: string; readingLevel?: 'plain' | 'technical' }
  ): Promise<SymbolProfileData> {
    const params = new URLSearchParams()
    if (opts?.nodeId?.trim()) params.set('node_id', opts.nodeId.trim())
    if (opts?.label?.trim()) params.set('label', opts.label.trim())
    if (opts?.file?.trim()) params.set('file', opts.file.trim())
    if (opts?.kind?.trim()) params.set('kind', opts.kind.trim())
    if (opts?.anchor?.trim()) params.set('anchor', opts.anchor.trim())
    if (opts?.readingLevel) params.set('reading_level', opts.readingLevel)
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/symbol-profile?${params}`)
  }
  fileOutline(pid: string, path: string, opts?: { offset?: number; limit?: number }): Promise<FileOutlineResult> {
    const params = new URLSearchParams({ path, view: 'outline' })
    if (opts?.offset !== undefined) params.set('offset', String(opts.offset))
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit))
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/files/read?${params}`)
  }
  fileGrep(
    pid: string,
    opts: { pattern: string; path?: string; include?: string; literal?: boolean; caseSensitive?: boolean; limit?: number; enclosing?: boolean }
  ): Promise<FileGrepResult> {
    const params = new URLSearchParams({ pattern: opts.pattern })
    if (opts.path?.trim()) params.set('path', opts.path.trim())
    if (opts.include?.trim()) params.set('include', opts.include.trim())
    if (opts.literal !== undefined) params.set('literal', String(opts.literal))
    if (opts.caseSensitive !== undefined) params.set('case_sensitive', String(opts.caseSensitive))
    if (opts.limit !== undefined) params.set('limit', String(opts.limit))
    if (opts.enclosing !== undefined) params.set('enclosing', String(opts.enclosing))
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/files/grep?${params}`)
  }
  tour(pid: string, lang?: 'vi' | 'en'): Promise<{ steps: TourStep[] }> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/tour${langQuery(lang)}`)
  }
  locate(pid: string, file: string, line: number): Promise<{ node: GraphNode; partial_extraction?: PartialExtractionInfo | null }> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/locate?${new URLSearchParams({ file, line: String(line) })}`)
  }
  context(
    pid: string,
    question: string,
    budget?: number,
    opts?: ContextRequestOptions & { nodeId?: string; file?: string; limit?: number }
  ): Promise<ContextPack> {
    const body: Record<string, unknown> = { question, ...(budget != null ? { budget } : {}) }
    if (opts?.sections !== undefined) body.sections = opts.sections
    if (opts?.excerpts !== undefined) body.excerpts = opts.excerpts
    if (opts?.offset !== undefined) body.offset = opts.offset
    if (opts?.byteBudget !== undefined) body.byte_budget = opts.byteBudget
    if (opts?.mode !== undefined) body.mode = opts.mode
    if (opts?.groupBy !== undefined && opts.groupBy !== null) body.group_by = opts.groupBy
    if (opts?.explain !== undefined) body.explain = Boolean(opts.explain)
    if (opts?.exclude?.length) body.exclude = opts.exclude
    if (opts?.tokenBudget !== undefined) body.token_budget = opts.tokenBudget
    if (opts?.measuredTokens !== undefined) body.measured_tokens = opts.measuredTokens
    if (opts?.selectionItems?.length) body.selection_items = opts.selectionItems
    if (opts?.historyTokens !== undefined) body.history_tokens = opts.historyTokens
    if (opts?.toolOutputTokens !== undefined) body.tool_output_tokens = opts.toolOutputTokens
    if (opts?.view !== undefined) body.view = opts.view
    if (opts?.nodeId !== undefined) body.node_id = opts.nodeId
    if (opts?.file !== undefined) body.file = opts.file
    if (opts?.limit !== undefined) body.limit = opts.limit
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/context`, body)
  }
  map(pid: string, o?: { parent?: string; detail?: number; includeHyperedges?: boolean }): Promise<ProjectMap> {
    const params = new URLSearchParams()
    if (o?.parent) params.set('parent', o.parent)
    if (o?.detail != null) params.set('detail', String(o.detail))
    if (o?.includeHyperedges !== undefined) params.set('include_hyperedges', String(Boolean(o.includeHyperedges)))
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/map${q ? `?${q}` : ''}`)
  }
  cycles(pid: string, opts?: number | CycleOptions): Promise<ImportCycles> {
    const normalized: CycleOptions = typeof opts === 'number' ? { limit: opts } : (opts ?? {})
    const params = new URLSearchParams()
    if (normalized.limit != null) params.set('limit', String(normalized.limit))
    if (normalized.scope) params.set('scope', normalized.scope)
    if (normalized.relations !== undefined) {
      params.set('relations', Array.isArray(normalized.relations) ? normalized.relations.join(',') : normalized.relations)
    }
    if (normalized.excludeEdges?.length) {
      params.set('exclude_edges', JSON.stringify(normalized.excludeEdges))
    }
    if (normalized.includeDetails !== undefined) params.set('include_details', String(Boolean(normalized.includeDetails)))
    if (normalized.partialScan !== undefined) params.set('partial_scan', String(Boolean(normalized.partialScan)))
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/cycles${q ? `?${q}` : ''}`)
  }
  topoOrder(
    pid: string,
    order: TopoOrderDirection,
    limit = 200,
    opts?: TopoOrderOptions
  ): Promise<TopoOrderResult> {
    const params = new URLSearchParams({ order, limit: String(limit) })
    if (opts?.goal) params.set('goal', opts.goal)
    if (opts?.flow_id !== undefined) params.set('flow_id', String(opts.flow_id))
    if (opts?.scope) params.set('scope', opts.scope)
    if (opts?.direction) params.set('direction', opts.direction)
    if (opts?.excludeTypeOnly !== undefined) params.set('exclude_type_only', String(Boolean(opts.excludeTypeOnly)))
    if (opts?.excludeEdges?.length) params.set('exclude_edges', JSON.stringify(opts.excludeEdges))
    if (opts?.relations !== undefined) {
      params.set('relations', Array.isArray(opts.relations) ? opts.relations.join(',') : opts.relations)
    }
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/topo?${params}`)
  }
  astSearch(
    pid: string,
    pattern: string,
    opts?: AstSearchOptions & {
      file?: string
      line?: number
      utf16Col?: number
      byteOffset?: number
      bufferVersion?: string | number
      rules?: AstRuleDefinition[] | string[]
      runTests?: boolean
      category?: string
      textOverride?: string
    }
  ): Promise<AstSearchResult> {
    const mode = opts?.mode === 'pattern' ? 'ast' : opts?.mode
    const route = opts?.mode === 'rewrite_preview' ? 'ast-search' : 'search/ast'
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/${route}`, {
      pattern,
      ...(opts?.lang ? { lang: opts.lang } : {}),
      ...(opts?.limit != null ? { limit: opts.limit } : {}),
      ...(opts?.timeoutS != null ? { timeout_s: opts.timeoutS } : {}),
      ...(opts?.captures !== undefined ? { captures: Boolean(opts.captures) } : {}),
      ...(opts?.context !== undefined ? { context: opts.context } : {}),
      ...(opts?.excludePattern ? { exclude_pattern: opts.excludePattern } : {}),
      ...(mode ? { mode } : {}),
      ...(opts?.file ? { file: opts.file } : {}),
      ...(opts?.line !== undefined ? { line: opts.line } : {}),
      ...(opts?.utf16Col !== undefined ? { utf16_col: opts.utf16Col } : {}),
      ...(opts?.byteOffset !== undefined ? { byte_offset: opts.byteOffset } : {}),
      ...(opts?.bufferVersion !== undefined ? { buffer_version: opts.bufferVersion } : {}),
      ...(opts?.rules !== undefined ? { rules: opts.rules } : {}),
      ...(opts?.runTests !== undefined ? { run_tests: Boolean(opts.runTests) } : {}),
      ...(opts?.category ? { category: opts.category } : {}),
      ...(opts?.textOverride !== undefined ? { text_override: opts.textOverride } : {}),
      ...(opts?.action ? { action: opts.action } : {}),
      ...(opts?.target !== undefined ? { target: opts.target } : {}),
      ...(opts?.replacement !== undefined ? { replacement: opts.replacement } : {}),
      ...(opts?.new_name !== undefined ? { new_name: opts.new_name } : {}),
      ...(opts?.move_to !== undefined ? { move_to: opts.move_to } : {}),
      ...(opts?.rule_set !== undefined ? { rule_set: opts.rule_set } : {}),
      ...(opts?.scope_files !== undefined ? { scope_files: opts.scope_files } : {}),
      ...(opts?.expected_revision !== undefined ? { expected_revision: opts.expected_revision } : {})
    }, AbortSignal.timeout(60_000))
  }
  exportGraph(
    pid: string,
    format: ExportFormat,
    scope: ExportScope,
    outDir: string,
    lang?: 'vi' | 'en',
    opts?: ExportOptions,
    signal?: AbortSignal
  ): Promise<ExportResult> {
    const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(120_000), signal]) : AbortSignal.timeout(120_000)
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/export`, {
      format,
      scope,
      out_dir: outDir,
      ...(lang ? { lang } : {}),
      ...(opts?.idMode ? { id_mode: opts.idMode } : {}),
      ...(opts?.qualityGate !== undefined ? { quality_gate: opts.qualityGate } : {}),
      ...(opts?.enforcePolicy !== undefined ? { enforce_policy: opts.enforcePolicy } : {})
    }, reqSignal)
  }
  reviewDiagramExport(
    pid: string,
    opts?: {
      scope?: ExportScope
      lang?: 'vi' | 'en'
      density?: 'compact' | 'balanced' | 'detailed' | 'normal' | 'spacious'
      direction?: 'TB' | 'LR' | 'TD'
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
    }
  ): Promise<DiagramReviewResult> {
    const density = opts?.density === 'balanced' ? 'normal' : opts?.density === 'detailed' ? 'spacious' : opts?.density
    const direction = opts?.direction === 'TB' ? 'TD' : opts?.direction
    const fontSize = clampExportFontSize(opts?.fontSize)
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/export/review`, {
      ...(opts?.scope ? { scope: opts.scope } : {}),
      ...(opts?.lang ? { lang: opts.lang } : {}),
      ...(density ? { density } : {}),
      ...(direction ? { direction } : {}),
      ...(fontSize !== undefined ? { font_size: fontSize } : {}),
      ...(opts?.labelLimit !== undefined ? { label_limit: opts.labelLimit } : {}),
      ...(opts?.targetWidth !== undefined ? { target_width: opts.targetWidth } : {}),
      ...(opts?.targetHeight !== undefined ? { target_height: opts.targetHeight } : {}),
      ...(opts?.measureGeometry !== undefined ? { measure_geometry: opts.measureGeometry } : {}),
      ...(opts?.includeNotes !== undefined ? { include_notes: opts.includeNotes } : {}),
      ...(opts?.expectedRevision !== undefined ? { expected_revision: opts.expectedRevision } : {}),
      ...(opts?.svgText !== undefined ? { svg_text: opts.svgText } : {}),
      ...(opts?.boxes !== undefined ? { boxes: opts.boxes } : {}),
      ...(opts?.privateMarkers !== undefined ? { private_markers: opts.privateMarkers } : {}),
      ...(opts?.requireEvidence !== undefined ? { require_evidence: opts.requireEvidence } : {})
    })
  }
  previewOfflineExport(
    pid: string,
    opts?: {
      formats?: OfflineExportFormat[]
      scope?: ExportScope
      lang?: 'vi' | 'en'
      includeNotes?: boolean
      density?: 'compact' | 'balanced' | 'detailed' | 'normal' | 'spacious'
      direction?: 'TB' | 'LR' | 'TD'
      fontSize?: number
      labelLimit?: number
      targetWidth?: number
      targetHeight?: number
      requireEvidence?: boolean
    }
  ): Promise<{
    manifest: OfflineExportManifest
    formats: Array<{ format: OfflineExportFormat; estimated_filename: string; ready: boolean }>
  }> {
    const density = opts?.density === 'balanced' ? 'normal' : opts?.density === 'detailed' ? 'spacious' : opts?.density
    const direction = opts?.direction === 'TB' ? 'TD' : opts?.direction
    const fontSize = clampExportFontSize(opts?.fontSize)
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/export/preview`, {
      ...(opts?.formats ? { formats: opts.formats } : {}),
      ...(opts?.scope ? { scope: opts.scope } : {}),
      ...(opts?.lang ? { lang: opts.lang } : {}),
      ...(opts?.includeNotes !== undefined ? { include_notes: opts.includeNotes } : {}),
      ...(density ? { density } : {}),
      ...(direction ? { direction } : {}),
      ...(fontSize !== undefined ? { font_size: fontSize } : {}),
      ...(opts?.labelLimit !== undefined ? { label_limit: opts.labelLimit } : {}),
      ...(opts?.targetWidth !== undefined ? { target_width: opts.targetWidth } : {}),
      ...(opts?.targetHeight !== undefined ? { target_height: opts.targetHeight } : {}),
      ...(opts?.requireEvidence !== undefined ? { require_evidence: opts.requireEvidence } : {})
    })
  }
  runOfflineExport(
    pid: string,
    req: {
      formats?: OfflineExportFormat[]
      outDir: string
      scope?: ExportScope
      lang?: 'vi' | 'en'
      includeNotes?: boolean
      overwrite?: boolean
      allowQualityOverride?: boolean
      expectedRevision?: string | null
      density?: 'compact' | 'balanced' | 'detailed' | 'normal' | 'spacious'
      direction?: 'TB' | 'LR' | 'TD'
      fontSize?: number
      labelLimit?: number
      targetWidth?: number
      targetHeight?: number
      requireEvidence?: boolean
      cancelled?: boolean
    },
    signal?: AbortSignal
  ): Promise<OfflineExportRunResult> {
    const density = req.density === 'balanced' ? 'normal' : req.density === 'detailed' ? 'spacious' : req.density
    const direction = req.direction === 'TB' ? 'TD' : req.direction
    const fontSize = clampExportFontSize(req.fontSize)
    const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(120_000), signal]) : AbortSignal.timeout(120_000)
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/export/offline`, {
      ...(req.formats ? { formats: req.formats } : {}),
      out_dir: req.outDir,
      ...(req.scope ? { scope: req.scope } : {}),
      ...(req.lang ? { lang: req.lang } : {}),
      ...(req.includeNotes !== undefined ? { include_notes: req.includeNotes } : {}),
      ...(req.overwrite !== undefined ? { overwrite: req.overwrite } : {}),
      ...(req.allowQualityOverride !== undefined ? { allow_quality_override: req.allowQualityOverride } : {}),
      ...(req.expectedRevision !== undefined ? { expected_revision: req.expectedRevision } : {}),
      ...(density ? { density } : {}),
      ...(direction ? { direction } : {}),
      ...(fontSize !== undefined ? { font_size: fontSize } : {}),
      ...(req.labelLimit !== undefined ? { label_limit: req.labelLimit } : {}),
      ...(req.targetWidth !== undefined ? { target_width: req.targetWidth } : {}),
      ...(req.targetHeight !== undefined ? { target_height: req.targetHeight } : {}),
      ...(req.requireEvidence !== undefined ? { require_evidence: req.requireEvidence } : {}),
      ...(req.cancelled !== undefined ? { cancelled: req.cancelled } : {})
    }, reqSignal)
  }
  pushGraph(pid: string, req: PushRequest): Promise<PushResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/export/push`, req)
  }
  cloneProject(url: string, o?: CloneOptions): Promise<{ job_id: string }> {
    const branch = o?.branch?.trim()
    return this.request('POST', '/v1/projects/clone', {
      url,
      ...(branch ? { branch } : {}),
      ...(o?.depth !== undefined ? { depth: o.depth } : {})
    }, AbortSignal.timeout(15_000))
  }
  listSources(pid: string): Promise<SourceItem[]> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/sources`, undefined, AbortSignal.timeout(15_000))
  }
  addSource(pid: string, url: string, o?: SourceAddOptions): Promise<{ job_id: string }> {
    const author = o?.author?.trim()
    const contributor = o?.contributor?.trim()
    // Route kiểm URL (có phân giải DNS) trước khi tạo job.
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/sources`, {
      url,
      ...(author ? { author } : {}),
      ...(contributor ? { contributor } : {})
    }, AbortSignal.timeout(20_000))
  }
  async removeSource(pid: string, name: string): Promise<void> {
    await this.request('DELETE', `/v1/projects/${encodeURIComponent(pid)}/sources?${new URLSearchParams({ name })}`)
  }
  recallMemory(pid: string, q: MemoryQuery): Promise<MemoryRecall> {
    const params = new URLSearchParams()
    if (q.node) params.set('node', q.node)
    else if (q.nodeIds?.length === 1) params.set('node', q.nodeIds[0])
    if (q.nodeIds?.length) params.set('node_ids', q.nodeIds.join(','))
    if (q.q) params.set('q', q.q)
    if (q.includeHistory === true) params.set('include_history', 'true')
    if (q.limit !== undefined) params.set('limit', String(q.limit))
    if (q.as_of !== undefined && q.as_of !== null) params.set('as_of', String(q.as_of))
    if (q.known_at !== undefined && q.known_at !== null) params.set('known_at', String(q.known_at))
    if (q.scope) params.set('scope', q.scope)
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/memory?${params}`)
  }
  addMemory(pid: string, kind: MemoryKind, text: string, nodeIds: string[], opts?: MemoryAddOptions): Promise<MemoryAddResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/memory`, {
      kind,
      text,
      node_ids: nodeIds,
      ...(opts?.supersedesId != null ? { supersedes_id: opts.supersedesId } : {})
    })
  }
  async updateMemory(pid: string, id: number, patch: MemoryPatch): Promise<MemoryItem> {
    if (!Number.isSafeInteger(id) || id < 1) throw new EngineApiError(400, 'bad_param', 'ID ghi nhớ không hợp lệ')
    return this.request('PATCH', `/v1/projects/${encodeURIComponent(pid)}/memory/${id}`, patch)
  }
  async removeMemory(pid: string, id: number): Promise<MemoryDeleteResult> {
    if (!Number.isSafeInteger(id) || id < 1) throw new EngineApiError(400, 'bad_param', 'ID ghi nhớ không hợp lệ')
    return this.request('DELETE', `/v1/projects/${encodeURIComponent(pid)}/memory/${id}`)
  }
  rateAnswer(pid: string, r: AnswerRating): Promise<{ id: number; node_ids: string[] }> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/memory/ratings`, r)
  }
  lessons(pid: string): Promise<Lessons> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/lessons`)
  }
  // Graph chung nhiều repo (W8)
  globalList(): Promise<GlobalMember[]> {
    return this.request('GET', '/v1/global/projects')
  }
  globalAdd(pid: string): Promise<{ project_id: string; job_id: string }> {
    return this.request('POST', '/v1/global/projects', { project_id: pid })
  }
  async globalRemove(pid: string): Promise<void> {
    await this.request('DELETE', `/v1/global/projects/${encodeURIComponent(pid)}`)
  }
  globalSearch(q: string, limit?: number, pids?: string[]): Promise<GlobalSearchHit[]> {
    const params = new URLSearchParams({ q })
    if (limit != null) params.set('limit', String(limit))
    if (pids?.length) params.set('projects', pids.join(','))
    return this.request('GET', `/v1/global/search?${params}`)
  }
  globalGraph(pids: string[], limit?: number): Promise<GlobalGraph> {
    const params = new URLSearchParams({ projects: pids.join(',') })
    if (limit != null) params.set('limit', String(limit))
    return this.request('GET', `/v1/global/graph?${params}`, undefined, AbortSignal.timeout(60_000))
  }
  globalExport(pids: string[], outDir: string): Promise<GlobalExportResult> {
    return this.request('POST', '/v1/global/export', { out_dir: outDir, projects: pids }, AbortSignal.timeout(120_000))
  }
  getGlobalContracts(query: {
    projectIds?: string[]
    cursor?: string | null
    limit?: number
    protocol?: string
    status?: string
    repoId?: string
    includeUnmatched?: boolean
    q?: string
  }): Promise<GlobalContractsResult> {
    const params = new URLSearchParams()
    if (query.projectIds?.length) params.set('projects', query.projectIds.join(','))
    if (query.cursor) params.set('cursor', query.cursor)
    if (query.limit != null) params.set('limit', String(query.limit))
    if (query.protocol) params.set('protocol', query.protocol)
    if (query.status) params.set('status', query.status)
    if (query.repoId) params.set('repo_id', query.repoId)
    if (query.includeUnmatched !== undefined) params.set('include_unmatched', String(query.includeUnmatched))
    if (query.q) params.set('q', query.q)
    const qs = params.toString()
    return this.request('GET', `/v1/global/contracts${qs ? `?${qs}` : ''}`, undefined, AbortSignal.timeout(30_000))
  }
  getGlobalContractDetail(contractId: string, projectIds?: string[]): Promise<GlobalContractItem> {
    const params = new URLSearchParams()
    if (projectIds?.length) params.set('projects', projectIds.join(','))
    const qs = params.toString()
    return this.request(
      'GET',
      `/v1/global/contracts/${encodeURIComponent(contractId)}${qs ? `?${qs}` : ''}`,
      undefined,
      AbortSignal.timeout(20_000)
    )
  }
  // Mỗi lời gọi `gh` trong engine có timeout 30 s; danh sách gồm `repo view` + `pr list`, chi tiết thêm `pr view` + `pr diff`.
  prStatus(pid: string): Promise<PrAvailability> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/prs/status`, undefined, AbortSignal.timeout(40_000))
  }
  listPrs(pid: string, o?: PrFilterOptions): Promise<PrList> {
    const params = new URLSearchParams()
    if (o?.state) params.set('state', o.state)
    if (o?.base?.trim()) params.set('base', o.base.trim())
    if (o?.wrongBase !== undefined) params.set('wrong_base', String(o.wrongBase))
    if (o?.limit !== undefined) params.set('limit', String(o.limit))
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/prs${q ? `?${q}` : ''}`, undefined, AbortSignal.timeout(75_000))
  }
  async prDetail(pid: string, n: number): Promise<PrDetail> {
    if (!Number.isSafeInteger(n) || n < 1) throw new EngineApiError(400, 'bad_param', 'Số pull request không hợp lệ')
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/prs/${n}`, undefined, AbortSignal.timeout(100_000))
  }
  triagePrs(
    pid: string,
    opts?: PrFilterOptions & {
      repo?: string
      sections?: string[] | string
      fetchDiffs?: boolean
      allowDegradedAvailability?: boolean
    }
  ): Promise<PrTriageResult> {
    if (opts?.allowDegradedAvailability !== undefined) {
      return this.request(
        'POST',
        `/v1/projects/${encodeURIComponent(pid)}/prs/triage`,
        {
          ...(opts.state ? { state: opts.state } : {}),
          ...(opts.base?.trim() ? { base: opts.base.trim() } : {}),
          ...(opts.wrongBase !== undefined ? { wrong_base: opts.wrongBase } : {}),
          ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
          ...(opts.repo?.trim() ? { repo: opts.repo.trim() } : {}),
          ...(opts.sections !== undefined ? { sections: opts.sections } : {}),
          ...(opts.fetchDiffs !== undefined ? { fetch_diffs: opts.fetchDiffs } : {}),
          allow_degraded_availability: opts.allowDegradedAvailability
        },
        AbortSignal.timeout(75_000)
      )
    }
    const params = new URLSearchParams()
    if (opts?.state) params.set('state', opts.state)
    if (opts?.base?.trim()) params.set('base', opts.base.trim())
    if (opts?.wrongBase !== undefined) params.set('wrong_base', String(opts.wrongBase))
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit))
    if (opts?.repo?.trim()) params.set('repo', opts.repo.trim())
    if (opts?.sections !== undefined) {
      params.set('sections', Array.isArray(opts.sections) ? opts.sections.join(',') : opts.sections)
    }
    if (opts?.fetchDiffs !== undefined) params.set('fetch_diffs', String(opts.fetchDiffs))
    const q = params.toString()
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/prs/triage${q ? `?${q}` : ''}`,
      undefined,
      AbortSignal.timeout(75_000)
    )
  }
  async getPrImpact(
    pid: string,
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
  > {
    if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
      throw new EngineApiError(400, 'bad_param', 'Số pull request không hợp lệ')
    }
    const params = new URLSearchParams()
    if (opts?.sections !== undefined) {
      params.set('sections', Array.isArray(opts.sections) ? opts.sections.join(',') : opts.sections)
    }
    if (opts?.view) params.set('view', opts.view)
    if (opts?.goal) params.set('goal', opts.goal)
    if (opts?.includeHidden !== undefined) params.set('include_hidden', String(opts.includeHidden))
    if (opts?.baseSha) params.set('base_sha', opts.baseSha)
    if (opts?.headSha) params.set('head_sha', opts.headSha)
    if (opts?.repoKey) params.set('repo_key', opts.repoKey)
    if (opts?.repo?.trim()) params.set('repo', opts.repo.trim())
    const q = params.toString()
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/prs/${prNumber}/impact${q ? `?${q}` : ''}`,
      undefined,
      AbortSignal.timeout(100_000)
    )
  }
  getPrDiffTour(
    pid: string,
    opts?: {
      pr_number?: number
      repo?: string
      repo_key?: string
      base_sha?: string
      head_sha?: string
      goal?: PrReviewGoal
      include_hidden?: boolean
    }
  ): Promise<PrDiffTourResult> {
    const params = new URLSearchParams()
    if (opts?.pr_number !== undefined) params.set('pr_number', String(opts.pr_number))
    if (opts?.repo_key) params.set('repo_key', opts.repo_key)
    if (opts?.base_sha) params.set('base_sha', opts.base_sha)
    if (opts?.head_sha) params.set('head_sha', opts.head_sha)
    if (opts?.goal) params.set('goal', opts.goal)
    if (opts?.include_hidden !== undefined) params.set('include_hidden', String(opts.include_hidden))
    if (opts?.repo?.trim()) params.set('repo', opts.repo.trim())
    const q = params.toString()
    const path = opts?.pr_number !== undefined
      ? `/v1/projects/${encodeURIComponent(pid)}/prs/${opts.pr_number}/diff-tour${q ? `?${q}` : ''}`
      : `/v1/projects/${encodeURIComponent(pid)}/prs/diff-tour${q ? `?${q}` : ''}`
    return this.request('GET', path, undefined, AbortSignal.timeout(75_000))
  }
  markPrHunkRead(
    pid: string,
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
  }> {
    return this.request(
      'POST',
      `/v1/projects/${encodeURIComponent(pid)}/prs/hunks/read`,
      { ...input, project_id: pid },
      AbortSignal.timeout(30_000)
    )
  }
  // ----- Phân tích ngữ nghĩa (W9) -----
  aiSettings(pid: string): Promise<ProjectAiSettings> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/ai`, undefined, AbortSignal.timeout(15_000))
  }
  setAiSettings(pid: string, s: ProjectAiSettings): Promise<ProjectAiSettings> {
    return this.request('PUT', `/v1/projects/${encodeURIComponent(pid)}/ai`, s, AbortSignal.timeout(15_000))
  }
  semanticEstimate(
    pid: string,
    target: SemanticTarget,
    noCache = false,
    codeSemantic?: { code_semantic_mode?: 'off' | 'local_full' | 'cloud_skeleton'; code_semantic_consent?: boolean }
  ): Promise<SemanticEstimate> {
    return this.request(
      'POST',
      `/v1/projects/${encodeURIComponent(pid)}/semantic/estimate`,
      { targets: target, no_cache: noCache, ...(codeSemantic ?? {}) },
      AbortSignal.timeout(60_000)
    )
  }
  /** `transport.api_key` (đường B) chỉ do main đọc từ kho khoá; renderer không bao giờ thấy nó. */
  startSemantic(pid: string, body: { targets: SemanticTarget; transport: { kind: 'app'; model_label: string } | { kind: 'direct'; base_url: string; api_key: string; model: string; provider?: SemanticProvider; track_cost?: boolean }; max_tokens_budget?: number; prs?: unknown[]; no_cache?: boolean; code_semantic_mode?: 'off' | 'local_full' | 'cloud_skeleton'; code_semantic_consent?: boolean }): Promise<{ job_id: string }> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/semantic`, body, AbortSignal.timeout(15_000))
  }
  /** Bản tường thuật đã lưu theo commit (0 gọi LLM); `narrative` null khi chưa có. */
  narrativeCached(
    pid: string,
    target: NarrativeTarget,
    lang: 'vi' | 'en' = 'vi'
  ): Promise<{ cached: boolean; narrative: NarrativeResult | null }> {
    const params = new URLSearchParams({ target, lang })
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/semantic/narrative?${params}`, undefined, AbortSignal.timeout(30_000))
  }
  /** Sinh tường thuật mới qua transport trực tiếp (đường B); main đã gắn đồng ý/model nền trước khi gọi. */
  narrativeGenerate(
    pid: string,
    body: {
      target: NarrativeTarget
      transport: { kind: 'direct'; base_url: string; api_key: string; model: string; provider?: SemanticProvider; track_cost?: boolean }
      lang?: 'vi' | 'en'
      no_cache?: boolean
      max_tokens_budget?: number
    }
  ): Promise<NarrativeResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/semantic/narrative`, body, AbortSignal.timeout(180_000))
  }
  async llmNext(jobId: string): Promise<LlmChunk | null> {
    const res = await fetch(`${this.h.baseUrl}/v1/jobs/${encodeURIComponent(jobId)}/llm/next`, {
      headers: { Authorization: `Bearer ${this.h.token}` }, signal: AbortSignal.timeout(15_000)
    })
    if (res.status === 204) return null
    if (!res.ok) throw new EngineApiError(res.status, 'http_error', `Engine trả về ${res.status} khi lấy khối AI`)
    return (await res.json()) as LlmChunk
  }
  async llmAnswer(jobId: string, chunkId: string, body: { text: string } | { error: string }): Promise<void> {
    await this.request('POST', `/v1/jobs/${encodeURIComponent(jobId)}/llm/${encodeURIComponent(chunkId)}`, body, AbortSignal.timeout(30_000))
  }
  // ----- AI Upgrade Advisor (PR-4) -----
  advisorSignals(pid: string, opts?: { scope?: string; lang?: 'vi' | 'en' }): Promise<AdvisorSignalsPayload> {
    const params = new URLSearchParams()
    if (opts?.scope) params.set('scope', opts.scope)
    if (opts?.lang) params.set('lang', opts.lang)
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/advisor/signals${q ? `?${q}` : ''}`, undefined, AbortSignal.timeout(30_000))
  }
  // ----- Workspace Tab Prefs & Pinned Reports (M0) -----
  getTabPrefs(pid: string): Promise<{ items: TabPrefItem[] }> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/workspace/tab-prefs`, undefined, AbortSignal.timeout(15_000))
  }
  saveTabPrefs(pid: string, items: TabPrefItem[]): Promise<{ items: TabPrefItem[] }> {
    return this.request('PUT', `/v1/projects/${encodeURIComponent(pid)}/workspace/tab-prefs`, { items }, AbortSignal.timeout(15_000))
  }
  listPins(pid: string): Promise<{ items: PinnedReportItem[] }> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/report/pinned`, undefined, AbortSignal.timeout(15_000))
  }
  pinReport(pid: string, input: CreatePinnedReportInput): Promise<PinnedReportItem> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/report/pinned`, input, AbortSignal.timeout(15_000))
  }
  unpinReport(pid: string, pinId: number): Promise<{ deleted: true; id: number }> {
    return this.request('DELETE', `/v1/projects/${encodeURIComponent(pid)}/report/pinned/${pinId}`, undefined, AbortSignal.timeout(15_000))
  }
  // ----- Tổng quan dự án & Danh mục API (M1) -----
  getOverview(
    pid: string,
    opts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; goal?: ReadingOrderGoal }
  ): Promise<ProjectOverviewData> {
    const lang = typeof opts === 'string' ? opts : opts?.lang
    const goal = typeof opts === 'object' && opts ? opts.goal : undefined
    const params = new URLSearchParams()
    if (lang) params.set('lang', lang)
    if (goal) params.set('goal', goal)
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/overview${q ? `?${q}` : ''}`, undefined, AbortSignal.timeout(30_000))
  }
  getApiRoutes(
    pid: string,
    opts?: { method?: string; module?: string; q?: string; limit?: number; drift?: boolean }
  ): Promise<ApiRoutesCatalog> {
    const params = new URLSearchParams()
    if (opts?.method) params.set('method', opts.method)
    if (opts?.module) params.set('module', opts.module)
    if (opts?.q) params.set('q', opts.q)
    if (opts?.limit != null) params.set('limit', String(opts.limit))
    if (opts?.drift) params.set('drift', 'true')
    const q = params.toString()
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/api/routes${q ? `?${q}` : ''}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
  }
  getRouteSequence(
    pid: string,
    routeId: string,
    opts: boolean | { full?: boolean; includeContract?: boolean } = false
  ): Promise<ApiRouteSequence> {
    const norm = typeof opts === 'boolean' ? { full: opts } : opts
    const params = new URLSearchParams({ route_id: routeId })
    if (norm.full) params.set('full', 'true')
    if (norm.includeContract) params.set('include_contract', 'true')
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/api/route-sequence?${params}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
  }
  exportApiRoutes(
    pid: string,
    opts?: { format?: 'openapi' | 'markdown'; method?: string; module?: string; q?: string }
  ): Promise<ApiRoutesExportResult> {
    const params = new URLSearchParams()
    if (opts?.format) params.set('format', opts.format)
    if (opts?.method) params.set('method', opts.method)
    if (opts?.module) params.set('module', opts.module)
    if (opts?.q) params.set('q', opts.q)
    const q = params.toString()
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/api/routes/export${q ? `?${q}` : ''}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
  }
  async getObservedRoutesDiff(
    pid: string,
    opts?: { runId?: string; status?: ObservedHttpStatus; method?: string; q?: string }
  ): Promise<ObservedHttpDiffReport | null> {
    const params = new URLSearchParams({ view: 'observed_diff' })
    if (opts?.runId) params.set('run_id', opts.runId)
    if (opts?.method) params.set('method', opts.method)
    if (opts?.q) params.set('q', opts.q)
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/api/routes?${params.toString()}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
    if (raw && typeof raw === 'object' && 'observed_diff' in raw) {
      return (raw.observed_diff as ObservedHttpDiffReport | null | undefined) ?? null
    }
    return raw as unknown as ObservedHttpDiffReport | null
  }
  importObservedTrace(
    pid: string,
    body: {
      run_id?: string
      file_path?: string
      trace?: unknown
      opt_in: true
      format?: 'har' | 'playwright_trace'
      replace?: boolean
      replace_run?: boolean
      commit_sha?: string | null
    }
  ): Promise<Record<string, unknown>> {
    return this.request(
      'POST',
      `/v1/projects/${encodeURIComponent(pid)}/api/observed-traces/import`,
      body,
      AbortSignal.timeout(45_000)
    )
  }
  async listObservedTraceRuns(pid: string): Promise<Record<string, unknown>[]> {
    const raw = await this.request<{ runs?: Record<string, unknown>[] }>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/api/observed-traces/runs`,
      undefined,
      AbortSignal.timeout(15_000)
    )
    return Array.isArray(raw.runs) ? raw.runs : []
  }
  deleteObservedTraceRun(pid: string, runId: string): Promise<{ run_id: string; deleted: boolean }> {
    return this.request(
      'DELETE',
      `/v1/projects/${encodeURIComponent(pid)}/api/observed-traces/runs/${encodeURIComponent(runId)}`,
      undefined,
      AbortSignal.timeout(15_000)
    )
  }
  inspectTabular(pid: string, input: TabularInspectInput, signal?: AbortSignal): Promise<TabularInspectResult> {
    const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(15_000), signal]) : AbortSignal.timeout(15_000)
    return this.request(
      'POST',
      `/v1/projects/${encodeURIComponent(pid)}/files/tabular`,
      input,
      reqSignal
    )
  }
  getVoiceStatus(modelId?: string): Promise<Record<string, unknown>> {
    const params = new URLSearchParams()
    if (modelId) params.set('model_id', modelId)
    const qs = params.toString()
    return this.request('GET', `/v1/voice/status${qs ? `?${qs}` : ''}`, undefined, AbortSignal.timeout(10_000))
  }
  transcribeVoice(
    body: {
      project_id: string
      capture_id?: string
      session_id?: string | null
      model_id?: string
      model_path?: string
      language?: string
      mime_type?: string
      duration_ms?: number
      audio_base64?: string
      audio_path?: string
    },
    signal?: AbortSignal
  ): Promise<VoiceTranscribeResult> {
    const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(120_000), signal]) : AbortSignal.timeout(120_000)
    return this.request('POST', '/v1/voice/transcribe', body, reqSignal)
  }
  cancelVoiceTranscribe(captureId: string): Promise<{ capture_id: string; cancelled: boolean; status: string }> {
    return this.request(
      'POST',
      `/v1/voice/transcribe/${encodeURIComponent(captureId)}/cancel`,
      undefined,
      AbortSignal.timeout(10_000)
    )
  }
  batchQuery(
    pid: string,
    request: BatchQueryRequest & { compact?: boolean },
    signal?: AbortSignal
  ): Promise<BatchQueryResult> {
    const reqSignal = signal ? AbortSignal.any([AbortSignal.timeout(30_000), signal]) : AbortSignal.timeout(30_000)
    return this.request(
      'POST',
      `/v1/projects/${encodeURIComponent(pid)}/batch-query`,
      request,
      reqSignal
    )
  }
  // ----- C4, Tech Stack, Hạ tầng & So sánh mô hình (M2 & M3 G027) -----
  async getC4(
    pid: string,
    levelOrOpts?: C4Level | { level?: C4Level; lang?: 'vi' | 'en'; projection?: C4ProjectionMode },
    lang?: 'vi' | 'en'
  ): Promise<C4ModelData> {
    const opts = typeof levelOrOpts === 'object' && levelOrOpts !== null ? levelOrOpts : { level: levelOrOpts, lang }
    const params = new URLSearchParams()
    if (opts.lang) params.set('lang', opts.lang)
    if (opts.projection) params.set('projection', opts.projection)
    if (opts.level && opts.projection) params.set('level', opts.level)
    const qs = params.toString()
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/c4${qs ? `?${qs}` : ''}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
    return normalizeC4Payload(raw, opts.level)
  }
  async getTechStack(
    pid: string,
    langOrOpts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; sections?: string[] | string }
  ): Promise<TechStackData> {
    const opts = typeof langOrOpts === 'string' ? { lang: langOrOpts } : (langOrOpts ?? {})
    const params = new URLSearchParams()
    if (opts.lang) params.set('lang', opts.lang)
    if (opts.sections !== undefined) {
      const sec = Array.isArray(opts.sections) ? opts.sections.join(',') : opts.sections
      if (sec.trim()) params.set('sections', sec.trim())
    }
    const qs = params.toString()
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/stack${qs ? `?${qs}` : ''}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
    return normalizeTechStackPayload(raw)
  }
  async getInfraConfig(
    pid: string,
    langOrOpts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; view?: 'config' | 'deployment' }
  ): Promise<InfraConfigData & Partial<Omit<InfraDeploymentView, 'security_note'>>> {
    const opts = typeof langOrOpts === 'string' ? { lang: langOrOpts } : (langOrOpts ?? {})
    const params = new URLSearchParams()
    if (opts.lang) params.set('lang', opts.lang)
    if (opts.view) params.set('view', opts.view)
    const qs = params.toString()
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/infra${qs ? `?${qs}` : ''}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
    if (opts.view === 'deployment') {
      return raw as unknown as InfraConfigData & Partial<Omit<InfraDeploymentView, 'security_note'>>
    }
    return normalizeInfraPayload(raw)
  }
  getPatternCompare(pid: string, lang?: 'vi' | 'en'): Promise<PatternCompareData> {
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/architecture/compare${langQuery(lang)}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
  }
  // ----- Màn hình & Giao diện (M3) -----
  async getScreensStoryboard(
    pid: string,
    langOrOpts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; sections?: string[] | string; includeEvents?: boolean }
  ): Promise<ScreensStoryboardData> {
    const opts = typeof langOrOpts === 'string' ? { lang: langOrOpts } : (langOrOpts ?? {})
    const params = new URLSearchParams()
    if (opts.lang) params.set('lang', opts.lang)
    if (opts.sections !== undefined) {
      const sec = Array.isArray(opts.sections) ? opts.sections.join(',') : opts.sections
      if (sec.trim()) params.set('sections', sec.trim())
    }
    if (opts.includeEvents) params.set('include_events', 'true')
    const q = params.toString()
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/screens${q ? `?${q}` : ''}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
    return normalizeScreensStoryboard(raw)
  }
  async getScreensComponents(
    pid: string,
    langOrOpts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; sections?: string[] | string; includeEvents?: boolean }
  ): Promise<ComponentTreeData> {
    const opts = typeof langOrOpts === 'string' ? { lang: langOrOpts } : (langOrOpts ?? {})
    const params = new URLSearchParams()
    if (opts.lang) params.set('lang', opts.lang)
    if (opts.sections !== undefined) {
      const sec = Array.isArray(opts.sections) ? opts.sections.join(',') : opts.sections
      if (sec.trim()) params.set('sections', sec.trim())
    }
    if (opts.includeEvents) params.set('include_events', 'true')
    const q = params.toString()
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/screens/components${q ? `?${q}` : ''}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
    return normalizeScreensComponents(raw)
  }
  async getScreensState(pid: string, lang?: 'vi' | 'en'): Promise<StateManagementData> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/screens/state${langQuery(lang)}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
    return normalizeScreensState(raw)
  }
  async getScreensJourneys(pid: string, lang?: 'vi' | 'en'): Promise<UserJourneysData> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/screens/journeys${langQuery(lang)}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
    return normalizeScreensJourneys(raw)
  }
  async getScreensBundle(
    pid: string,
    langOrOpts?: 'vi' | 'en' | { lang?: 'vi' | 'en'; sections?: string[] | string; includeEvents?: boolean }
  ): Promise<ScreensBundleData> {
    const lang = typeof langOrOpts === 'string' ? langOrOpts : langOrOpts?.lang
    const [storyboard, components, state, journeys] = await Promise.all([
      this.getScreensStoryboard(pid, langOrOpts),
      this.getScreensComponents(pid, langOrOpts),
      this.getScreensState(pid, lang),
      this.getScreensJourneys(pid, lang)
    ])
    const evidence = [
      ...(storyboard.evidence ?? []),
      ...(components.evidence ?? []),
      ...(state.evidence ?? []),
      ...(journeys.evidence ?? [])
    ]
    const confidence =
      storyboard.confidence === 'EXTRACTED' ||
      components.confidence === 'EXTRACTED' ||
      state.confidence === 'EXTRACTED' ||
      journeys.confidence === 'EXTRACTED'
        ? 'EXTRACTED'
        : (storyboard.confidence ?? components.confidence ?? state.confidence ?? journeys.confidence ?? 'INFERRED')
    return {
      storyboard,
      components,
      state,
      journeys,
      supported_frameworks: storyboard.supported_frameworks,
      confidence,
      evidence
    }
  }
  // ----- Lịch sử Git, Học dự án & Báo cáo tổng hợp (M4) -----
  getGitHotspots(
    pid: string,
    opts?: { maxCommits?: number; lang?: 'vi' | 'en'; scope?: string; window?: string }
  ): Promise<EngineGitHotspotsPayload> {
    const params = new URLSearchParams()
    if (opts?.maxCommits != null) params.set('max_commits', String(opts.maxCommits))
    if (opts?.lang) params.set('lang', opts.lang)
    if (opts?.scope?.trim()) params.set('scope', opts.scope.trim())
    if (opts?.window?.trim()) params.set('window', opts.window.trim())
    const q = params.toString()
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/git/hotspots${q ? `?${q}` : ''}`,
      undefined,
      AbortSignal.timeout(45_000)
    )
  }
  async getStudyPlan(pid: string, lang?: 'vi' | 'en'): Promise<StudyPlanData> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/study${langQuery(lang)}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
    return normalizeStudyPlanPayload(raw)
  }
  async updateStudyProgress(pid: string, input: StudyProgressInput): Promise<StudyProgressResult> {
    const raw = await this.request<Record<string, unknown>>(
      'PUT',
      `/v1/projects/${encodeURIComponent(pid)}/study/progress`,
      {
        stage_id: input.stage_id,
        status: input.status,
        ...(input.quiz_score !== undefined ? { quiz_score: input.quiz_score } : {})
      },
      AbortSignal.timeout(15_000)
    )
    return normalizeStudyProgressPayload(raw, input)
  }
  async listTrails(pid: string, opts?: { rebind?: boolean }): Promise<SavedTrail[]> {
    const params = new URLSearchParams()
    if (opts?.rebind) params.set('rebind', 'true')
    const q = params.toString()
    const raw = await this.request<{ items?: SavedTrail[] }>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/study/trails${q ? `?${q}` : ''}`,
      undefined,
      AbortSignal.timeout(20_000)
    )
    return Array.isArray(raw.items) ? raw.items : []
  }
  saveTrail(pid: string, trail: SaveTrailPayload): Promise<SavedTrail> {
    if (trail.id) {
      return this.request(
        'PUT',
        `/v1/projects/${encodeURIComponent(pid)}/study/trails/${encodeURIComponent(trail.id)}`,
        trail,
        AbortSignal.timeout(15_000)
      )
    }
    return this.request(
      'POST',
      `/v1/projects/${encodeURIComponent(pid)}/study/trails`,
      trail,
      AbortSignal.timeout(15_000)
    )
  }
  async deleteTrail(pid: string, trailId: string): Promise<void> {
    await this.request(
      'DELETE',
      `/v1/projects/${encodeURIComponent(pid)}/study/trails/${encodeURIComponent(trailId)}`,
      undefined,
      AbortSignal.timeout(15_000)
    )
  }
  resolveTrailStep(pid: string, trailId: string, stepIndex: number, nodeId: string): Promise<SavedTrail> {
    return this.request(
      'POST',
      `/v1/projects/${encodeURIComponent(pid)}/study/trails/${encodeURIComponent(trailId)}/steps/${stepIndex}/resolve`,
      { chosen_node_id: nodeId },
      AbortSignal.timeout(15_000)
    )
  }
  rebindTrail(pid: string, trailId: string): Promise<SavedTrail> {
    return this.request(
      'POST',
      `/v1/projects/${encodeURIComponent(pid)}/study/trails/${encodeURIComponent(trailId)}/rebind`,
      undefined,
      AbortSignal.timeout(20_000)
    )
  }
  gradeChallenge(
    pid: string,
    challengeId: string,
    submittedNodeId: string,
    opts?: { currentRevision?: string; lang?: 'vi' | 'en' }
  ): Promise<GradeChallengeResult> {
    return this.request(
      'POST',
      `/v1/projects/${encodeURIComponent(pid)}/study/challenges/${encodeURIComponent(challengeId)}/grade`,
      {
        submitted_node_id: submittedNodeId,
        ...(opts?.currentRevision ? { current_revision: opts.currentRevision } : {}),
        ...(opts?.lang ? { lang: opts.lang } : {})
      },
      AbortSignal.timeout(20_000)
    )
  }
  async listInvestigations(pid: string): Promise<StudyInvestigationItem[]> {
    const raw = await this.request<{ items?: Record<string, unknown>[] }>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/study/investigations`,
      undefined,
      AbortSignal.timeout(20_000)
    )
    const items = Array.isArray(raw.items) ? raw.items : []
    return items.map((item) => mapEngineInvestigation(item))
  }
  async saveInvestigation(pid: string, input: SaveStudyInvestigationInput): Promise<StudyInvestigationItem> {
    const claims: Record<string, unknown>[] = Array.isArray(input.claims)
      ? input.claims.map((c) => ({
          claim_id: c.claimId,
          text: c.text,
          role: c.role,
          anchor_valid: c.anchorValid,
          claim_supported: c.claimSupported,
          evidence_ids: c.evidenceIds,
          notes: c.note ?? ''
        }))
      : []
    const seenIds = new Set(claims.map((c) => String(c.claim_id ?? '')))
    for (const q of input.questions ?? []) {
      if (seenIds.has(q.id)) continue
      claims.push({
        claim_id: q.id,
        text: q.text,
        role: q.open ? 'unknown' : 'supporting',
        claim_supported: !q.open,
        notes: 'question'
      })
      seenIds.add(q.id)
    }
    const payload: Record<string, unknown> = {
      ...(input.id ? { id: input.id } : {}),
      title: input.title,
      question: input.title,
      hypothesis: input.hypothesis,
      status: input.status,
      ...(input.expected_version !== undefined ? { expected_version: input.expected_version } : {}),
      ...(input.session_id !== undefined ? { session_id: input.session_id } : {}),
      shared: input.shared ?? true,
      claims,
      evidence: (input.evidence ?? []).map((ev) => ({
        evidence_id: ev.id,
        role: ev.role,
        label: ev.label,
        ...(ev.file ? { file: ev.file } : {}),
        ...(ev.line != null ? { line: ev.line } : {}),
        ...(ev.endLine != null ? { end_line: ev.endLine } : {}),
        ...(ev.nodeId ? { node_id: ev.nodeId } : {}),
        summary: ev.note ?? ''
      })),
      notes: input.new_content ?? '',
      old_content: input.old_content ?? '',
      new_content: input.new_content ?? '',
      author: input.actor ?? 'user'
    }
    const res = input.id
      ? await this.request<Record<string, unknown>>(
          'PUT',
          `/v1/projects/${encodeURIComponent(pid)}/study/investigations/${encodeURIComponent(input.id)}`,
          payload,
          AbortSignal.timeout(15_000)
        )
      : await this.request<Record<string, unknown>>(
          'POST',
          `/v1/projects/${encodeURIComponent(pid)}/study/investigations`,
          payload,
          AbortSignal.timeout(15_000)
        )
    return mapEngineInvestigation(res)
  }
  async deleteInvestigation(pid: string, investigationId: string): Promise<void> {
    await this.request(
      'DELETE',
      `/v1/projects/${encodeURIComponent(pid)}/study/investigations/${encodeURIComponent(investigationId)}`,
      undefined,
      AbortSignal.timeout(15_000)
    )
  }
  localWiki(pid: string, opts?: { changedFiles?: string[]; lang?: 'vi' | 'en' }): Promise<LocalWikiData> {
    const params = new URLSearchParams()
    if (opts?.lang) params.set('lang', opts.lang)
    for (const f of opts?.changedFiles ?? []) {
      if (f.trim()) params.append('changed_files', f.trim())
    }
    const q = params.toString()
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/pages/wiki${q ? `?${q}` : ''}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
  }
  getReportBundle(
    pid: string,
    format: 'html' | 'docx' = 'html',
    opts?: { title?: string; lang?: 'vi' | 'en' }
  ): Promise<EngineReportBundleResponse> {
    const params = new URLSearchParams({ format })
    if (opts?.title?.trim()) params.set('title', opts.title.trim())
    if (opts?.lang) params.set('lang', opts.lang)
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/report/bundle?${params}`,
      undefined,
      AbortSignal.timeout(45_000)
    )
  }
  // ----- M3.1-int: Diagnostics, Role Metrics, Coupling, Hyperedges, Diagram IR/Plan/Diff, Semantic Search -----
  getDiagnostics(
    pid: string,
    opts?: {
      scope?: string
      sources?: DiagnosticOrigin[]
      severities?: DiagnosticSeverity[]
      file?: string
      includeAstRules?: boolean
      includeParser?: boolean
      includeScip?: boolean
      includeStale?: boolean
      limit?: number
    }
  ): Promise<UnifiedDiagnosticsResult> {
    const p = new URLSearchParams()
    if (opts?.scope) p.set('scope', opts.scope)
    if (opts?.sources?.length) p.set('source', opts.sources.join(','))
    if (opts?.severities?.length) p.set('severity', opts.severities.join(','))
    if (opts?.file) p.set('file', opts.file)
    if (opts?.includeAstRules !== undefined) p.set('include_ast_rules', String(Boolean(opts.includeAstRules)))
    if (opts?.includeParser !== undefined) p.set('include_parser', String(Boolean(opts.includeParser)))
    if (opts?.includeScip !== undefined) p.set('include_scip', String(Boolean(opts.includeScip)))
    if (opts?.includeStale !== undefined) p.set('include_stale', String(Boolean(opts.includeStale)))
    if (opts?.limit !== undefined) p.set('limit', String(opts.limit))
    const qs = p.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/diagnostics${qs ? `?${qs}` : ''}`, undefined, AbortSignal.timeout(30_000))
  }
  queryDiagnostics(
    pid: string,
    opts: {
      scope?: string
      sources?: DiagnosticOrigin[]
      severities?: DiagnosticSeverity[]
      file?: string
      lspDiagnostics?: unknown[]
      scipDiagnostics?: unknown[]
      parserDiagnostics?: unknown[]
      lintDiagnostics?: unknown[]
      sarifReports?: unknown[]
      astRules?: AstRuleDefinition[]
      includeAstRules?: boolean
      includeParser?: boolean
      includeScip?: boolean
      workingTreeRevision?: string
      includeStale?: boolean
      limit?: number
    }
  ): Promise<UnifiedDiagnosticsResult> {
    const body: Record<string, unknown> = {}
    if (opts.scope !== undefined) body.scope = opts.scope
    if (opts.sources !== undefined) body.sources = opts.sources
    if (opts.severities !== undefined) body.severities = opts.severities
    if (opts.file !== undefined) body.file = opts.file
    if (opts.lspDiagnostics !== undefined) body.lsp_diagnostics = opts.lspDiagnostics
    if (opts.scipDiagnostics !== undefined) body.scip_diagnostics = opts.scipDiagnostics
    if (opts.parserDiagnostics !== undefined) body.parser_diagnostics = opts.parserDiagnostics
    if (opts.lintDiagnostics !== undefined) body.lint_diagnostics = opts.lintDiagnostics
    if (opts.sarifReports !== undefined) body.sarif_reports = opts.sarifReports
    if (opts.astRules !== undefined) body.ast_rules = opts.astRules
    if (opts.includeAstRules !== undefined) body.include_ast_rules = Boolean(opts.includeAstRules)
    if (opts.includeParser !== undefined) body.include_parser = Boolean(opts.includeParser)
    if (opts.includeScip !== undefined) body.include_scip = Boolean(opts.includeScip)
    if (opts.workingTreeRevision !== undefined) body.working_tree_revision = opts.workingTreeRevision
    if (opts.includeStale !== undefined) body.include_stale = Boolean(opts.includeStale)
    if (opts.limit !== undefined) body.limit = opts.limit
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/diagnostics`, body, AbortSignal.timeout(45_000))
  }
  evaluateDiagnosticRules(
    pid: string,
    opts: {
      rules: AstRuleDefinition[] | unknown[]
      files?: string[]
      lang?: string
      category?: string
      limit?: number
      timeoutS?: number
      runTests?: boolean
      textOverrides?: Record<string, string>
    }
  ): Promise<AstRuleScanResult> {
    const body: Record<string, unknown> = { rules: opts.rules }
    if (opts.files !== undefined) body.files = opts.files
    if (opts.lang !== undefined) body.lang = opts.lang
    if (opts.category !== undefined) body.category = opts.category
    if (opts.limit !== undefined) body.limit = opts.limit
    if (opts.timeoutS !== undefined) body.timeout_s = opts.timeoutS
    if (opts.runTests !== undefined) body.run_tests = Boolean(opts.runTests)
    if (opts.textOverrides !== undefined) body.text_overrides = opts.textOverrides
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/diagnostics/rules/evaluate`, body, AbortSignal.timeout(45_000))
  }
  roleMetrics(
    pid: string,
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
  ): Promise<RoleMetricsReport> {
    const p = new URLSearchParams()
    if (opts?.metric) p.set('metric', opts.metric)
    if (opts?.scope) p.set('scope', opts.scope)
    if (opts?.direction) p.set('direction', opts.direction)
    if (opts?.parent) p.set('parent', opts.parent)
    if (opts?.excludeHubs !== undefined) p.set('exclude_hubs', String(Boolean(opts.excludeHubs)))
    if (opts?.excludeHubsPercentile !== undefined) p.set('exclude_hubs_percentile', String(opts.excludeHubsPercentile))
    if (opts?.duplicateEdgePolicy) p.set('duplicate_edge_policy', opts.duplicateEdgePolicy)
    if (opts?.relations?.length) p.set('relations', opts.relations.join(','))
    if (opts?.limit !== undefined) p.set('limit', String(opts.limit))
    if (opts?.sampleCount !== undefined) p.set('sample_count', String(opts.sampleCount))
    if (opts?.snapshotLabel) p.set('snapshot_label', opts.snapshotLabel)
    const qs = p.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/map/metrics${qs ? `?${qs}` : ''}`, undefined, AbortSignal.timeout(30_000))
  }
  simulateHide(
    pid: string,
    opts: {
      hiddenNodeIds: string[]
      scope?: RoleProjectionUnit
      direction?: RoleGraphDirection
      parent?: string
      duplicateEdgePolicy?: string
      relations?: string[]
    }
  ): Promise<NodeHideSimulationResult> {
    const body: Record<string, unknown> = { hidden_node_ids: opts.hiddenNodeIds }
    if (opts.scope !== undefined) body.scope = opts.scope
    if (opts.direction !== undefined) body.direction = opts.direction
    if (opts.parent !== undefined) body.parent = opts.parent
    if (opts.duplicateEdgePolicy !== undefined) body.duplicate_edge_policy = opts.duplicateEdgePolicy
    if (opts.relations !== undefined) body.relations = opts.relations
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/map/simulate-hide`, body, AbortSignal.timeout(30_000))
  }
  archCoupling(
    pid: string,
    opts?: {
      scope?: RoleProjectionUnit | string
      parent?: string
      includeAbstractness?: boolean
      relations?: string[]
      maxSampleEdges?: number
      snapshotLabel?: string
    }
  ): Promise<CouplingReport> {
    const p = new URLSearchParams()
    if (opts?.scope) p.set('scope', opts.scope)
    if (opts?.parent) p.set('parent', opts.parent)
    if (opts?.includeAbstractness !== undefined) p.set('include_abstractness', String(Boolean(opts.includeAbstractness)))
    if (opts?.relations?.length) p.set('relations', opts.relations.join(','))
    if (opts?.maxSampleEdges !== undefined) p.set('max_sample_edges', String(opts.maxSampleEdges))
    if (opts?.snapshotLabel) p.set('snapshot_label', opts.snapshotLabel)
    const qs = p.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture/coupling${qs ? `?${qs}` : ''}`, undefined, AbortSignal.timeout(30_000))
  }
  archStory(pid: string, opts?: { parent?: string; focus?: string; lang?: 'vi' | 'en' }): Promise<StoryFilmstripData> {
    const p = new URLSearchParams()
    if (opts?.parent) p.set('parent', opts.parent)
    if (opts?.focus) p.set('focus', opts.focus)
    if (opts?.lang) p.set('lang', opts.lang)
    const qs = p.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture/story${qs ? `?${qs}` : ''}`, undefined, AbortSignal.timeout(30_000))
  }
  hyperedges(
    pid: string,
    opts?: {
      projection?: RoleProjectionUnit | string
      parent?: string
      communityId?: string
      includeInferred?: boolean
      nguon?: string
      limit?: number
    }
  ): Promise<HyperedgeLayerData> {
    const p = new URLSearchParams()
    if (opts?.projection) p.set('projection', opts.projection)
    if (opts?.parent) p.set('parent', opts.parent)
    if (opts?.communityId) p.set('community_id', opts.communityId)
    if (opts?.includeInferred !== undefined) p.set('include_inferred', String(Boolean(opts.includeInferred)))
    if (opts?.nguon) p.set('nguon', opts.nguon)
    if (opts?.limit !== undefined) p.set('limit', String(opts.limit))
    const qs = p.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/hyperedges${qs ? `?${qs}` : ''}`, undefined, AbortSignal.timeout(30_000))
  }
  diagramIr(
    pid: string,
    opts: {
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
  ): Promise<DiagramIr> {
    const body: Record<string, unknown> = {}
    if (opts.intent !== undefined) body.intent = opts.intent
    if (opts.kind !== undefined) body.kind = opts.kind
    if (opts.focusNodeIds !== undefined) body.focus_node_ids = opts.focusNodeIds
    if (opts.parentBlock !== undefined) body.parent_block = opts.parentBlock
    if (opts.flowId !== undefined) body.flow_id = opts.flowId
    if (opts.candidateEdges !== undefined) body.candidate_edges = opts.candidateEdges
    if (opts.preset !== undefined) body.preset = opts.preset
    if (opts.nodeBudget !== undefined) body.node_budget = opts.nodeBudget
    if (opts.edgeBudget !== undefined) body.edge_budget = opts.edgeBudget
    if (opts.maxInferredRatio !== undefined) body.max_inferred_ratio = opts.maxInferredRatio
    if (opts.allowHypothesis !== undefined) body.allow_hypothesis = Boolean(opts.allowHypothesis)
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/diagram/ir`, body, AbortSignal.timeout(30_000))
  }
  diagramPlan(
    pid: string,
    opts: {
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
  ): Promise<DiagramPlanSuggestion> {
    const body: Record<string, unknown> = {}
    if (opts.question !== undefined) body.question = opts.question
    if (opts.intent !== undefined) body.intent = opts.intent
    if (opts.kind !== undefined) body.kind = opts.kind
    if (opts.focusNodeIds !== undefined) body.focus_node_ids = opts.focusNodeIds
    if (opts.parentBlock !== undefined) body.parent_block = opts.parentBlock
    if (opts.flowId !== undefined) body.flow_id = opts.flowId
    if (opts.candidateEdges !== undefined) body.candidate_edges = opts.candidateEdges
    if (opts.nodeBudget !== undefined) body.node_budget = opts.nodeBudget
    if (opts.edgeBudget !== undefined) body.edge_budget = opts.edgeBudget
    if (opts.allowHypothesis !== undefined) body.allow_hypothesis = Boolean(opts.allowHypothesis)
    if (opts.lang !== undefined) body.lang = opts.lang
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/diagram/plan`, body, AbortSignal.timeout(30_000))
  }
  diagramDiff(
    pid: string,
    opts: { diagramSource: string; diagramFormat?: DiagramInputFormat; scopeNodeIds?: string[] }
  ): Promise<DiagramDiffResult> {
    const body: Record<string, unknown> = { diagram_source: opts.diagramSource }
    if (opts.diagramFormat !== undefined) body.diagram_format = opts.diagramFormat
    if (opts.scopeNodeIds !== undefined) body.scope_node_ids = opts.scopeNodeIds
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/diagram/diff`, body, AbortSignal.timeout(30_000))
  }
  semanticSearchHealth(pid: string): Promise<Record<string, unknown>> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/semantic-search/health`, undefined, AbortSignal.timeout(20_000))
  }
  semanticSearchChunks(
    pid: string,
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
  }> {
    const p = new URLSearchParams()
    if (opts?.limit !== undefined) p.set('limit', String(opts.limit))
    if (opts?.offset !== undefined) p.set('offset', String(opts.offset))
    if (opts?.status) p.set('status', opts.status)
    if (opts?.nodeId) p.set('node_id', opts.nodeId)
    if (opts?.file) p.set('file', opts.file)
    const qs = p.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/semantic-search/chunks${qs ? `?${qs}` : ''}`, undefined, AbortSignal.timeout(20_000))
  }
  semanticSearchExplore<TItem = unknown>(
    pid: string,
    body: {
      query: string
      mode?: SemanticSearchMode
      kinds?: string[]
      scope?: string
      page_size?: number
      cursor?: string | SemanticSearchCursor | null
      snapshot?: Record<string, unknown> | null
      hide_utilities?: boolean
      compact_tree?: boolean
      include_tests?: boolean
    }
  ): Promise<SemanticExplorePageResult<TItem>> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/explore`, body, AbortSignal.timeout(20_000))
  }
  semanticSearchQuery<TItem = unknown>(
    pid: string,
    body: {
      query: string
      mode?: SemanticSearchMode
      kinds?: string[]
      scope?: string
      page_size?: number
      cursor?: string | SemanticSearchCursor | null
      snapshot?: Record<string, unknown> | null
      hide_utilities?: boolean
      compact_tree?: boolean
      include_tests?: boolean
    }
  ): Promise<SemanticExplorePageResult<TItem>> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/semantic-search/query`, body, AbortSignal.timeout(20_000))
  }
  // ----- M3.2-int: Taint Trace / Slice / Simulate (G028) -----
  taintTrace(
    pid: string,
    body: {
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
  ): Promise<TaintTraceResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/taint/trace`, body, AbortSignal.timeout(30_000))
  }
  taintSlice(
    pid: string,
    body: {
      file: string
      line: number
      col?: number | null
      direction: TaintSliceDirection
      anchor_binding?: string | null
      text_override?: string | null
    }
  ): Promise<TaintSliceResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/taint/slice`, body, AbortSignal.timeout(30_000))
  }
  taintSimulate(
    pid: string,
    body: {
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
  ): Promise<TaintSimulationResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/taint/simulate`, body, AbortSignal.timeout(30_000))
  }
}

function mapC4Kind(rawKind: unknown, role: unknown, isDb: unknown): C4NodeKind {
  const k = typeof rawKind === 'string' ? rawKind : ''
  if (k === 'actor' || k === 'person') return 'person'
  if (k === 'system') return 'system'
  if (k === 'container_db' || k === 'database') return 'database'
  if (k === 'container') return 'container'
  if (k === 'external_service' || k === 'external') {
    return role === 'database' || isDb === true ? 'database' : 'external'
  }
  return 'component'
}

function normalizeC4Bucket(bucket: Record<string, unknown> | undefined): { nodes: C4Node[]; edges: C4Edge[] } {
  const rawNodes = Array.isArray(bucket?.nodes) ? (bucket.nodes as Record<string, unknown>[]) : []
  const rawEdges = Array.isArray(bucket?.edges) ? (bucket.edges as Record<string, unknown>[]) : []
  const nodes: C4Node[] = rawNodes.map((n) => {
    const rawKind = n.kind
    const kind = mapC4Kind(rawKind, n.role, n.is_db)
    const isExt = Boolean(n.external || rawKind === 'external_service' || rawKind === 'external')
    return {
      id: String(n.id ?? ''),
      label: String(n.label ?? ''),
      kind,
      technology: typeof n.technology === 'string' ? n.technology : null,
      description: typeof n.description === 'string' ? n.description : null,
      external: isExt,
      file: typeof n.file === 'string' ? n.file : null,
      line: typeof n.line === 'number' ? n.line : null,
      node_id: typeof n.node_id === 'string' ? n.node_id : null,
      block_id: typeof n.block_id === 'string' ? n.block_id : null,
      confidence: n.confidence as C4Node['confidence'],
      metrics: typeof n.metrics === 'object' && n.metrics !== null ? (n.metrics as C4Node['metrics']) : undefined
    }
  })
  const extIds = new Set(nodes.filter((n) => n.external || n.kind === 'external').map((n) => n.id))
  const edges: C4Edge[] = rawEdges.map((e, idx) => {
    const source = String(e.source ?? '')
    const target = String(e.target ?? '')
    return {
      id: String(e.id ?? `e:${idx}`),
      source,
      target,
      label: typeof e.label === 'string' ? e.label : null,
      technology: typeof e.technology === 'string' ? e.technology : null,
      protocol: typeof e.protocol === 'string' ? e.protocol : null,
      edge_count: typeof e.edge_count === 'number' ? e.edge_count : (typeof e.count === 'number' ? e.count : undefined),
      confidence: e.confidence as C4Edge['confidence'],
      is_external: typeof e.is_external === 'boolean' ? e.is_external : extIds.has(target)
    }
  })
  return { nodes, edges }
}

function normalizeC4Payload(raw: Record<string, unknown>, level?: C4Level): C4ModelData {
  const rawLevels = raw.levels as Partial<Record<C4Level, Record<string, unknown>>> | undefined
  const levels: C4ModelData['levels'] = rawLevels
    ? {
        context: normalizeC4Bucket(rawLevels.context),
        container: normalizeC4Bucket(rawLevels.container),
        component: normalizeC4Bucket(rawLevels.component)
      }
    : undefined
  const rawStats = (raw.stats as Record<string, number> | undefined) ?? {}
  return {
    ...(raw as C4ModelData),
    ...(level ? { level } : {}),
    ...(levels ? { levels } : {}),
    stats: {
      ...rawStats,
      persons: rawStats.persons ?? rawStats.actors,
      externals: rawStats.externals ?? rawStats.external_services
    }
  }
}

function normalizeTechStackPayload(raw: Record<string, unknown>): TechStackData {
  const rawManifests = Array.isArray(raw.manifests) ? (raw.manifests as Record<string, unknown>[]) : []
  const manifests = rawManifests.map((m) => {
    const lockfile = typeof m.lockfile === 'string' ? m.lockfile : (typeof m.lockfile_path === 'string' ? m.lockfile_path : null)
    return {
      ...(m as unknown as TechStackData['manifests'][number]),
      lockfile_path: lockfile,
      has_lockfile: typeof m.has_lockfile === 'boolean' ? m.has_lockfile : Boolean(lockfile)
    }
  })
  return {
    ...(raw as unknown as TechStackData),
    manifests
  }
}

function normalizeInfraPayload(raw: Record<string, unknown>): InfraConfigData {
  const rawContainers = Array.isArray(raw.containers) ? (raw.containers as Record<string, unknown>[]) : []
  const containers: InfraContainerItem[] = rawContainers.map((c, idx) => {
    const images = Array.isArray(c.images) ? c.images.filter((x): x is string => typeof x === 'string') : []
    const kind = String(c.kind ?? 'dockerfile')
    const file = String(c.file ?? '')
    const name = String(c.name ?? '')
    return {
      id: typeof c.id === 'string' ? c.id : `${file}:${kind}:${name}:${idx}`,
      name,
      kind,
      image: typeof c.image === 'string' ? c.image : (kind !== 'dockerfile' ? (images[0] ?? null) : null),
      base_image: typeof c.base_image === 'string' ? c.base_image : (kind === 'dockerfile' ? (images[0] ?? null) : null),
      ports: Array.isArray(c.ports) ? c.ports.map(String) : [],
      depends_on: Array.isArray(c.depends_on) ? c.depends_on.map(String) : [],
      replicas: typeof c.replicas === 'number' ? c.replicas : null,
      env_keys: Array.isArray(c.env_keys) ? c.env_keys.map(String) : [],
      file,
      line: typeof c.line === 'number' ? c.line : 1,
      confidence: (c.confidence as InfraContainerItem['confidence']) ?? 'EXTRACTED'
    }
  })

  const rawPipelines = Array.isArray(raw.pipelines) ? (raw.pipelines as Record<string, unknown>[]) : []
  const pipelines: InfraPipelineItem[] = rawPipelines.map((p, idx) => {
    const file = String(p.file ?? '')
    const provider = String(p.provider ?? 'other')
    const name = String(p.name ?? '')
    let steps: InfraPipelineStep[] = []
    if (Array.isArray(p.steps)) {
      steps = (p.steps as Record<string, unknown>[]).map((s, sIdx) => ({
        id: typeof s.id === 'string' ? s.id : `step:${idx}:${sIdx}`,
        name: String(s.name ?? `step-${sIdx + 1}`),
        job: typeof s.job === 'string' ? s.job : null,
        stage: typeof s.stage === 'string' ? s.stage : null,
        uses_or_run: typeof s.uses_or_run === 'string' ? s.uses_or_run : null,
        line: typeof s.line === 'number' ? s.line : null
      }))
    } else if (Array.isArray(p.jobs)) {
      let stepSeq = 0
      for (const job of p.jobs as Record<string, unknown>[]) {
        const jobId = String(job.id ?? job.name ?? 'job')
        const jobName = String(job.name ?? jobId)
        const stage = typeof job.stage === 'string' ? job.stage : (typeof job.runs_on === 'string' && job.runs_on ? job.runs_on : null)
        const jobSteps = Array.isArray(job.steps) ? (job.steps as Record<string, unknown>[]) : []
        for (const s of jobSteps) {
          stepSeq += 1
          const usesOrRun = typeof s.uses === 'string' ? s.uses : (s.has_run ? 'run' : null)
          steps.push({
            id: `${jobId}:step:${stepSeq}`,
            name: String(s.name ?? `step-${stepSeq}`),
            job: jobName,
            stage,
            uses_or_run: usesOrRun,
            line: typeof s.line === 'number' ? s.line : null
          })
        }
      }
    }
    return {
      id: typeof p.id === 'string' ? p.id : `${file}:${provider}:${name}:${idx}`,
      name,
      provider,
      triggers: Array.isArray(p.triggers) ? p.triggers.map(String) : [],
      file,
      line: typeof p.line === 'number' ? p.line : 1,
      env_keys: Array.isArray(p.env_keys) ? p.env_keys.map(String) : [],
      steps,
      confidence: (p.confidence as InfraPipelineItem['confidence']) ?? 'EXTRACTED'
    }
  })

  const rawEnvVars = Array.isArray(raw.env_vars) ? (raw.env_vars as InfraConfigData['env_vars']) : []
  const rawStats = (raw.stats as Record<string, number> | undefined) ?? {}
  return {
    ...(raw as unknown as InfraConfigData),
    containers,
    pipelines,
    env_vars: rawEnvVars,
    stats: {
      ...rawStats,
      containers: rawStats.containers ?? containers.length,
      pipelines: rawStats.pipelines ?? rawStats.ci_pipelines ?? pipelines.length,
      env_vars: rawStats.env_vars ?? rawStats.env_keys ?? rawEnvVars.length,
      missing_in_example: rawStats.missing_in_example ?? rawStats.missing_example_keys ?? rawEnvVars.filter((e) => e.missing_in_example).length
    }
  }
}

function normalizeEvidence(raw: unknown): ViewEvidenceItem[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return (raw as Record<string, unknown>[]).map((item) => ({
    id: typeof item.id === 'string' ? item.id : undefined,
    file: String(item.file ?? ''),
    line: typeof item.line === 'number' ? item.line : 1,
    endLine: typeof item.endLine === 'number' ? item.endLine : undefined,
    label: typeof item.label === 'string' ? item.label : undefined,
    snippet: typeof item.snippet === 'string' ? item.snippet : undefined,
    confidence: item.confidence as ViewConfidence | undefined
  }))
}

function normalizeScreensStoryboard(raw: Record<string, unknown>): ScreensStoryboardData {
  const rawScreens = Array.isArray(raw.screens) ? (raw.screens as Record<string, unknown>[]) : []
  const screens: ScreenItem[] = rawScreens.map((s) => {
    const route = typeof s.route === 'string'
      ? s.route
      : (typeof s.route_path === 'string' ? s.route_path : (typeof s.path === 'string' ? s.path : null))
    const rawStateUsed = Array.isArray(s.states_used)
      ? s.states_used
      : (Array.isArray(s.state_used) ? s.state_used : [])
    const statesUsed = rawStateUsed
      .map((st) => (typeof st === 'string' ? st : (st && typeof st === 'object' ? String((st as Record<string, unknown>).name ?? '') : '')))
      .filter(Boolean)
    const rawApis = Array.isArray(s.apis_called) ? s.apis_called : []
    const apisCalled: (string | ScreenApiCallRef)[] = rawApis.map((a) => {
      if (typeof a === 'string') return a
      const obj = a as Record<string, unknown>
      return {
        id: typeof obj.id === 'string' ? obj.id : undefined,
        method: typeof obj.method === 'string' ? obj.method : null,
        path: typeof obj.path === 'string' ? obj.path : null,
        route_id: typeof obj.route_id === 'string' ? obj.route_id : (typeof obj.id === 'string' ? obj.id : null),
        label: typeof obj.label === 'string' ? obj.label : undefined,
        file: typeof obj.file === 'string' ? obj.file : null,
        line: typeof obj.line === 'number' ? obj.line : null,
        confidence: obj.confidence as ViewConfidence | undefined
      }
    })
    return {
      id: String(s.id ?? ''),
      name: String(s.name ?? ''),
      route,
      path: typeof s.path === 'string' ? s.path : route,
      framework: typeof s.framework === 'string' ? s.framework : null,
      params: Array.isArray(s.params) ? s.params.map(String) : [],
      apis_called: apisCalled,
      states_used: statesUsed,
      components: Array.isArray(s.components) ? s.components.map(String) : undefined,
      file: typeof s.file === 'string' ? s.file : null,
      line: typeof s.line === 'number' ? s.line : null,
      confidence: s.confidence as ViewConfidence | undefined,
      description: typeof s.description === 'string' ? s.description : null
    }
  })

  const rawEdges = Array.isArray(raw.edges) ? (raw.edges as Record<string, unknown>[]) : []
  const edges: ScreenNavEdge[] = rawEdges.map((e, idx) => ({
    id: typeof e.id === 'string' ? e.id : `nav:${idx}`,
    source: String(e.source ?? ''),
    target: String(e.target ?? ''),
    label: typeof e.label === 'string' ? e.label : null,
    trigger: typeof e.trigger === 'string' ? e.trigger : null,
    params: Array.isArray(e.params) ? e.params.map(String) : undefined,
    file: typeof e.file === 'string' ? e.file : null,
    line: typeof e.line === 'number' ? e.line : null,
    confidence: e.confidence as ViewConfidence | undefined
  }))

  const rawStats = (raw.stats as Record<string, unknown> | undefined) ?? {}
  const frameworks = Array.isArray(raw.frameworks)
    ? raw.frameworks.map(String)
    : (Array.isArray(rawStats.frameworks) ? rawStats.frameworks.map(String) : undefined)

  return {
    screens,
    edges,
    frameworks,
    supported_frameworks: Array.isArray(raw.supported_frameworks) ? raw.supported_frameworks.map(String) : undefined,
    stats: {
      total_screens: typeof rawStats.total_screens === 'number' ? rawStats.total_screens : screens.length,
      total_routes: typeof rawStats.total_routes === 'number'
        ? rawStats.total_routes
        : (typeof rawStats.routes_count === 'number' ? rawStats.routes_count : undefined),
      total_nav_edges: typeof rawStats.total_nav_edges === 'number'
        ? rawStats.total_nav_edges
        : (typeof rawStats.nav_edges === 'number' ? rawStats.nav_edges : edges.length),
      apis_linked: typeof rawStats.apis_linked === 'number' ? rawStats.apis_linked : undefined,
      states_used: typeof rawStats.states_used === 'number' ? rawStats.states_used : undefined
    },
    confidence: raw.confidence as ViewConfidence | undefined,
    evidence: normalizeEvidence(raw.evidence),
    ...(raw.design_tokens !== undefined ? { design_tokens: raw.design_tokens as DesignTokensPayload | null } : {})
  }
}

function normalizeComponentTreeNode(raw: Record<string, unknown>): ComponentTreeNode {
  const rawChildren = Array.isArray(raw.children) ? (raw.children as Record<string, unknown>[]) : undefined
  return {
    id: String(raw.id ?? ''),
    name: String(raw.name ?? ''),
    kind: typeof raw.kind === 'string' ? raw.kind : null,
    framework: typeof raw.framework === 'string' ? raw.framework : null,
    file: typeof raw.file === 'string' ? raw.file : null,
    line: typeof raw.line === 'number' ? raw.line : null,
    loc: typeof raw.loc === 'number' ? raw.loc : undefined,
    self_loc: typeof raw.self_loc === 'number' ? raw.self_loc : undefined,
    usages: typeof raw.usages === 'number'
      ? raw.usages
      : (typeof raw.usages_count === 'number' ? raw.usages_count : 0),
    props: Array.isArray(raw.props) ? raw.props.map(String) : [],
    states: Array.isArray(raw.states) ? raw.states.map(String) : undefined,
    children: rawChildren?.map(normalizeComponentTreeNode),
    confidence: raw.confidence as ViewConfidence | undefined
  }
}

function normalizeScreensComponents(raw: Record<string, unknown>): ComponentTreeData {
  const rawTree = Array.isArray(raw.tree)
    ? (raw.tree as Record<string, unknown>[])
    : (Array.isArray(raw.roots) ? (raw.roots as Record<string, unknown>[]) : [])
  const tree = rawTree.map(normalizeComponentTreeNode)

  const rawFlat = Array.isArray(raw.flat)
    ? (raw.flat as Record<string, unknown>[])
    : (Array.isArray(raw.flat_items) ? (raw.flat_items as Record<string, unknown>[]) : [])
  const flat: ComponentFlatItem[] = rawFlat.map((item) => ({
    id: String(item.id ?? ''),
    name: String(item.name ?? ''),
    kind: typeof item.kind === 'string' ? item.kind : null,
    framework: typeof item.framework === 'string' ? item.framework : null,
    parent_id: typeof item.parent_id === 'string' ? item.parent_id : null,
    file: typeof item.file === 'string' ? item.file : null,
    line: typeof item.line === 'number' ? item.line : null,
    loc: typeof item.loc === 'number' ? item.loc : 1,
    self_loc: typeof item.self_loc === 'number' ? item.self_loc : undefined,
    usages: typeof item.usages === 'number'
      ? item.usages
      : (typeof item.usages_count === 'number' ? item.usages_count : 0),
    props: Array.isArray(item.props) ? item.props.map(String) : [],
    depth: typeof item.depth === 'number' ? item.depth : undefined
  }))

  const rawStats = (raw.stats as Record<string, unknown> | undefined) ?? {}
  const totalComponents = typeof raw.total_components === 'number'
    ? raw.total_components
    : (typeof rawStats.total_components === 'number' ? rawStats.total_components : flat.length)
  const totalLoc = typeof raw.total_loc === 'number'
    ? raw.total_loc
    : (typeof rawStats.total_loc === 'number' ? rawStats.total_loc : flat.reduce((acc, it) => acc + it.loc, 0))

  return {
    tree,
    flat,
    total_loc: totalLoc,
    total_components: totalComponents,
    stats: {
      total_components: totalComponents,
      total_loc: totalLoc,
      max_depth: typeof rawStats.max_depth === 'number' ? rawStats.max_depth : undefined,
      top_component: typeof rawStats.top_component === 'string' ? rawStats.top_component : null
    },
    confidence: raw.confidence as ViewConfidence | undefined,
    evidence: normalizeEvidence(raw.evidence),
    ...(raw.design_tokens !== undefined ? { design_tokens: raw.design_tokens as DesignTokensPayload | null } : {})
  }
}

function normalizeStateRW(item: unknown): string | StateReaderWriterRef {
  if (typeof item === 'string') return item
  const obj = (item ?? {}) as Record<string, unknown>
  return {
    id: typeof obj.id === 'string' ? obj.id : undefined,
    label: String(obj.label ?? obj.name ?? ''),
    kind: typeof obj.kind === 'string' ? obj.kind : null,
    file: typeof obj.file === 'string' ? obj.file : null,
    line: typeof obj.line === 'number' ? obj.line : null,
    action: typeof obj.action === 'string' ? obj.action : null
  }
}

function normalizeScreensState(raw: Record<string, unknown>): StateManagementData {
  const rawStores = Array.isArray(raw.stores) ? (raw.stores as Record<string, unknown>[]) : []
  const stores: StateStoreItem[] = rawStores.map((st) => ({
    id: String(st.id ?? ''),
    name: String(st.name ?? ''),
    framework: typeof st.framework === 'string'
      ? st.framework
      : (typeof st.library === 'string' ? st.library : null),
    kind: typeof st.kind === 'string' ? st.kind : null,
    file: typeof st.file === 'string' ? st.file : null,
    line: typeof st.line === 'number' ? st.line : null,
    actions: Array.isArray(st.actions) ? st.actions.map(String) : [],
    fields: Array.isArray(st.fields) ? st.fields.map(String) : undefined,
    readers: Array.isArray(st.readers) ? st.readers.map(normalizeStateRW) : [],
    writers: Array.isArray(st.writers) ? st.writers.map(normalizeStateRW) : [],
    confidence: st.confidence as ViewConfidence | undefined
  }))

  const rawFlows = Array.isArray(raw.event_flows) ? (raw.event_flows as Record<string, unknown>[]) : []
  const eventFlows: StateEventFlow[] = rawFlows.map((ef, idx) => {
    const trigger = String(ef.trigger ?? ef.trigger_label ?? 'action')
    const screenName = typeof ef.screen_name === 'string' ? ef.screen_name : null
    return {
      id: String(ef.id ?? `ev:${idx}`),
      label: typeof ef.label === 'string'
        ? ef.label
        : (screenName ? `${screenName}: ${trigger}` : trigger),
      trigger,
      handler: typeof ef.handler === 'string'
        ? ef.handler
        : (typeof ef.handler_name === 'string' ? ef.handler_name : null),
      state_store: typeof ef.state_store === 'string'
        ? ef.state_store
        : (typeof ef.state_name === 'string' ? ef.state_name : null),
      state_mutation: typeof ef.state_mutation === 'string' ? ef.state_mutation : null,
      api_call: typeof ef.api_call === 'string'
        ? ef.api_call
        : (typeof ef.api_label === 'string' ? ef.api_label : null),
      rerender_target: typeof ef.rerender_target === 'string' ? ef.rerender_target : null,
      file: typeof ef.file === 'string' ? ef.file : null,
      line: typeof ef.line === 'number' ? ef.line : null,
      confidence: ef.confidence as ViewConfidence | undefined
    }
  })

  const rawStats = (raw.stats as Record<string, unknown> | undefined) ?? {}
  const frameworks = Array.isArray(raw.frameworks)
    ? raw.frameworks.map(String)
    : [...new Set(stores.map((s) => s.framework).filter((fw): fw is string => Boolean(fw)))].sort()

  return {
    stores,
    event_flows: eventFlows,
    frameworks,
    stats: {
      total_stores: typeof rawStats.total_stores === 'number' ? rawStats.total_stores : stores.length,
      total_readers: typeof rawStats.total_readers === 'number' ? rawStats.total_readers : undefined,
      total_writers: typeof rawStats.total_writers === 'number' ? rawStats.total_writers : undefined,
      total_event_flows: typeof rawStats.total_event_flows === 'number' ? rawStats.total_event_flows : eventFlows.length
    },
    confidence: raw.confidence as ViewConfidence | undefined,
    evidence: normalizeEvidence(raw.evidence),
    ...(raw.design_tokens !== undefined ? { design_tokens: raw.design_tokens as DesignTokensPayload | null } : {})
  }
}

function normalizeScreensJourneys(raw: Record<string, unknown>): UserJourneysData {
  const rawJourneys = Array.isArray(raw.journeys) ? (raw.journeys as Record<string, unknown>[]) : []
  let totalSteps = 0
  const journeys: UserJourneyItem[] = rawJourneys.map((j, idx) => {
    const rawSteps = Array.isArray(j.steps) ? (j.steps as Record<string, unknown>[]) : []
    const steps: UserJourneyStep[] = rawSteps.map((st, sIdx) => ({
      order: typeof st.order === 'number' ? st.order : sIdx + 1,
      kind: String(st.kind ?? 'action'),
      id: typeof st.id === 'string' ? st.id : undefined,
      label: String(st.label ?? ''),
      detail: typeof st.detail === 'string' ? st.detail : null,
      method: typeof st.method === 'string' ? st.method : null,
      path: typeof st.path === 'string' ? st.path : null,
      table: typeof st.table === 'string' ? st.table : null,
      file: typeof st.file === 'string' ? st.file : null,
      line: typeof st.line === 'number' ? st.line : null,
      target_tab: typeof st.target_tab === 'string' ? st.target_tab : null,
      confidence: st.confidence as ViewConfidence | undefined
    }))
    totalSteps += steps.length
    const tables = Array.isArray(j.tables)
      ? j.tables.map(String)
      : (Array.isArray(j.tables_touched) ? j.tables_touched.map(String) : [])
    const apis = Array.isArray(j.apis)
      ? j.apis.map(String)
      : steps.filter((st) => st.kind === 'api').map((st) => st.label)
    return {
      id: String(j.id ?? `journey:${idx}`),
      name: String(j.name ?? ''),
      screen_id: typeof j.screen_id === 'string' ? j.screen_id : null,
      screen_name: typeof j.screen_name === 'string'
        ? j.screen_name
        : (typeof j.entry_screen === 'string' ? j.entry_screen : null),
      framework: typeof j.framework === 'string' ? j.framework : null,
      steps,
      apis,
      tables,
      confidence: j.confidence as ViewConfidence | undefined
    }
  })

  const rawStats = (raw.stats as Record<string, unknown> | undefined) ?? {}
  return {
    journeys,
    stats: {
      total_journeys: typeof rawStats.total_journeys === 'number' ? rawStats.total_journeys : journeys.length,
      total_steps: typeof rawStats.total_steps === 'number' ? rawStats.total_steps : totalSteps,
      apis_reached: typeof rawStats.apis_reached === 'number'
        ? rawStats.apis_reached
        : (typeof rawStats.apis_covered === 'number' ? rawStats.apis_covered : undefined),
      tables_reached: typeof rawStats.tables_reached === 'number'
        ? rawStats.tables_reached
        : (typeof rawStats.tables_covered === 'number' ? rawStats.tables_covered : undefined)
    },
    confidence: raw.confidence as ViewConfidence | undefined,
    evidence: normalizeEvidence(raw.evidence),
    ...(raw.design_tokens !== undefined ? { design_tokens: raw.design_tokens as DesignTokensPayload | null } : {})
  }
}

function normalizeStudyStageStatus(raw: unknown): StudyStageStatus {
  if (raw === 'dang_hoc' || raw === 'da_hieu') return raw
  return 'chua_hoc'
}

function clampExportFontSize(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(10, Math.min(20, Math.round(value)))
}

function normalizeStudyPlanPayload(raw: Record<string, unknown>): StudyPlanData {
  const rawProgress = (raw.progress as Record<string, unknown> | undefined) ?? {}
  const rawStages = Array.isArray(raw.stages) ? (raw.stages as Record<string, unknown>[]) : []
  const stages: StudyStage[] = rawStages.map((s, idx) => {
    const stageId = String(s.id ?? `stage_${idx + 1}`)
    const rawItems = Array.isArray(s.focus_nodes)
      ? (s.focus_nodes as Record<string, unknown>[])
      : (Array.isArray(s.items) ? (s.items as Record<string, unknown>[]) : [])
    const focusNodes: StudyStageNodeRef[] = rawItems.map((item) => ({
      id: typeof item.id === 'string'
        ? item.id
        : (typeof item.node_id === 'string' ? item.node_id : undefined),
      label: String(item.label ?? ''),
      kind: typeof item.kind === 'string' ? item.kind : null,
      file: typeof item.file === 'string' ? item.file : null,
      line: typeof item.line === 'number' ? item.line : null,
      summary: typeof item.summary === 'string' ? item.summary : null
    }))

    const rawQuizzes = Array.isArray(s.quizzes)
      ? (s.quizzes as Record<string, unknown>[])
      : (Array.isArray(s.quiz) ? (s.quiz as Record<string, unknown>[]) : [])
    const quizzes: StudyQuizQuestion[] = rawQuizzes.map((q, qIdx) => {
      const choices = Array.isArray(q.choices)
        ? q.choices.map(String)
        : (Array.isArray(q.options) ? q.options.map(String) : [])
      const rawEv = q.evidence
      const evObj = rawEv && !Array.isArray(rawEv) && typeof rawEv === 'object'
        ? (rawEv as Record<string, unknown>)
        : null
      const evList = Array.isArray(rawEv)
        ? normalizeEvidence(rawEv)
        : (evObj && typeof evObj.file === 'string'
            ? [{ file: evObj.file, line: typeof evObj.line === 'number' ? evObj.line : 1 }]
            : undefined)
      return {
        id: String(q.id ?? `${stageId}:q${qIdx + 1}`),
        stage_id: typeof q.stage_id === 'string' ? q.stage_id : stageId,
        question: String(q.question ?? ''),
        choices,
        correct_index: typeof q.correct_index === 'number' ? q.correct_index : 0,
        explanation: String(q.explanation ?? ''),
        file: typeof q.file === 'string'
          ? q.file
          : (typeof evObj?.file === 'string' ? evObj.file : null),
        line: typeof q.line === 'number'
          ? q.line
          : (typeof evObj?.line === 'number' ? evObj.line : null),
        evidence: evList,
        confidence: (q.confidence as ViewConfidence | undefined) ?? 'EXTRACTED'
      }
    })

    return {
      id: stageId,
      order: typeof s.order === 'number' ? s.order : idx + 1,
      title: String(s.title ?? stageId),
      subtitle: typeof s.subtitle === 'string' ? s.subtitle : null,
      description: String(s.description ?? ''),
      status: normalizeStudyStageStatus(s.status),
      quiz_score: typeof s.quiz_score === 'number' ? s.quiz_score : null,
      updated_at: typeof s.updated_at === 'number' ? s.updated_at : null,
      estimated_minutes: typeof s.estimated_minutes === 'number' ? s.estimated_minutes : undefined,
      focus_nodes: focusNodes,
      quizzes,
      evidence: normalizeEvidence(s.evidence)
    }
  })

  const rawGlossary = Array.isArray(raw.glossary) ? (raw.glossary as Record<string, unknown>[]) : []
  const glossary: StudyGlossaryEntry[] = rawGlossary.map((g, idx) => {
    const term = String(g.term ?? '')
    const kind = String(g.kind ?? 'concept')
    const file = typeof g.file === 'string' ? g.file : null
    const line = typeof g.line === 'number' ? g.line : null
    return {
      id: typeof g.id === 'string' ? g.id : `${kind}:${term}:${file ?? ''}:${line ?? idx}`,
      term,
      kind,
      summary: typeof g.summary === 'string'
        ? g.summary
        : (typeof g.definition === 'string' ? g.definition : ''),
      file,
      line,
      node_id: typeof g.node_id === 'string' ? g.node_id : null,
      confidence: (g.confidence as ViewConfidence | undefined) ?? 'EXTRACTED'
    }
  })

  const stagesDone = typeof raw.stages_done === 'number'
    ? raw.stages_done
    : (typeof rawProgress.completed_stages === 'number'
        ? rawProgress.completed_stages
        : stages.filter((s) => s.status === 'da_hieu').length)
  const stagesTotal = typeof raw.stages_total === 'number'
    ? raw.stages_total
    : (typeof rawProgress.total_stages === 'number' ? rawProgress.total_stages : stages.length)
  const understoodPct = typeof raw.understood_pct === 'number'
    ? raw.understood_pct
    : (typeof rawProgress.understood_pct === 'number'
        ? rawProgress.understood_pct
        : (stagesTotal > 0 ? Math.round((stagesDone * 100) / stagesTotal) : 0))

  const featureLessons = normalizeFeatureLessonsPayload(raw.feature_lessons)
  const lessons = normalizeFeatureLessonsPayload(raw.lessons)
  const challenges = Array.isArray(raw.challenges) ? (raw.challenges as BehaviorChallenge[]) : undefined

  return {
    project_id: typeof raw.project_id === 'string' ? raw.project_id : undefined,
    project_name: typeof raw.project_name === 'string' ? raw.project_name : undefined,
    understood_pct: understoodPct,
    stages_total: stagesTotal,
    stages_done: stagesDone,
    stages,
    glossary,
    ...(featureLessons ? { feature_lessons: featureLessons } : {}),
    ...(lessons ? { lessons } : {}),
    ...(challenges ? { challenges } : {}),
    ...(typeof raw.source_revision === 'string' ? { source_revision: raw.source_revision } : {}),
    confidence: (raw.confidence as ViewConfidence | undefined) ?? 'EXTRACTED',
    evidence: normalizeEvidence(raw.evidence)
  }
}

function normalizeFeatureLessonSteps(rawSteps: unknown): FeatureLessonStep[] {
  if (!Array.isArray(rawSteps)) return []
  return rawSteps
    .filter((st): st is Record<string, unknown> => Boolean(st) && typeof st === 'object')
    .map((st, idx) => ({
      id: typeof st.id === 'string' ? st.id : undefined,
      step: typeof st.step === 'number' ? st.step : idx + 1,
      order: typeof st.order === 'number' ? st.order : undefined,
      title: typeof st.title === 'string' ? st.title : null,
      label: typeof st.label === 'string' ? st.label : null,
      phase: typeof st.phase === 'string' ? st.phase : null,
      kind: typeof st.kind === 'string' ? st.kind : null,
      file: typeof st.file === 'string' ? st.file : '',
      line_start: typeof st.line_start === 'number' ? st.line_start : 1,
      line_end: typeof st.line_end === 'number' ? st.line_end : (typeof st.line_start === 'number' ? st.line_start : 1),
      purpose: typeof st.purpose === 'string' ? st.purpose : '',
      return_anchor: (st.return_anchor as FeatureLessonStep['return_anchor']) ?? null,
      node_id: typeof st.node_id === 'string' ? st.node_id : null
    }))
}

function normalizeFeatureLessonsPayload(rawList: unknown): FeatureLesson[] | undefined {
  if (!Array.isArray(rawList)) return undefined
  const out: FeatureLesson[] = []
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const item = rawList[idx]
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawByGoal = rec.by_goal && typeof rec.by_goal === 'object' ? (rec.by_goal as Record<string, unknown>) : null
    const byGoal: FeatureLesson['by_goal'] = rawByGoal
      ? {
          ...(Array.isArray(rawByGoal.learn) ? { learn: normalizeFeatureLessonSteps(rawByGoal.learn) } : {}),
          ...(Array.isArray(rawByGoal.debug) ? { debug: normalizeFeatureLessonSteps(rawByGoal.debug) } : {}),
          ...(Array.isArray(rawByGoal.modify) ? { modify: normalizeFeatureLessonSteps(rawByGoal.modify) } : {})
        }
      : undefined
    out.push({
      id: typeof rec.id === 'string' && rec.id ? rec.id : `feature_lesson_${idx + 1}`,
      feature_id: typeof rec.feature_id === 'string' ? rec.feature_id : null,
      flow_id: typeof rec.flow_id === 'number' ? rec.flow_id : null,
      title: typeof rec.title === 'string' ? rec.title : (typeof rec.id === 'string' ? rec.id : `Bài học ${idx + 1}`),
      goal: typeof rec.goal === 'string' ? rec.goal : null,
      rationale: typeof rec.rationale === 'string' ? rec.rationale : null,
      description: typeof rec.description === 'string' ? rec.description : null,
      ephemeral: typeof rec.ephemeral === 'boolean' ? rec.ephemeral : undefined,
      ...(Array.isArray(rec.steps) ? { steps: normalizeFeatureLessonSteps(rec.steps) } : {}),
      ...(byGoal && Object.keys(byGoal).length > 0 ? { by_goal: byGoal } : {})
    })
  }
  return out
}

function normalizeStudyProgressPayload(
  raw: Record<string, unknown>,
  input: StudyProgressInput
): StudyProgressResult {
  const items = Array.isArray(raw.items) ? (raw.items as Record<string, unknown>[]) : []
  const matched = items.find((item) => item.stage_id === input.stage_id)
  return {
    stage_id: input.stage_id,
    status: normalizeStudyStageStatus(matched?.status ?? input.status),
    quiz_score: typeof matched?.quiz_score === 'number'
      ? matched.quiz_score
      : (input.quiz_score ?? null),
    understood_pct: typeof raw.understood_pct === 'number' ? raw.understood_pct : 0,
    updated_at: typeof matched?.updated_at === 'number' ? matched.updated_at : Date.now()
  }
}

function normalizeInvestigationRole(raw: unknown): InvestigationEvidenceRole {
  return raw === 'supporting' || raw === 'contradicting' ? raw : 'unknown'
}

function normalizeInvestigationStatus(raw: unknown): InvestigationStatus {
  return raw === 'inconclusive' || raw === 'resolved' || raw === 'verified' || raw === 'closed' ? raw : 'open'
}

function mapEngineInvestigation(raw: Record<string, unknown>): StudyInvestigationItem {
  const rawClaims = Array.isArray(raw.claims) ? (raw.claims as Record<string, unknown>[]) : []
  const claims: InvestigationClaimItem[] = rawClaims.map((c, idx) => ({
    claimId: typeof c.claim_id === 'string' && c.claim_id ? c.claim_id : (typeof c.id === 'string' && c.id ? c.id : `claim-${idx + 1}`),
    text: typeof c.text === 'string' ? c.text : '',
    role: normalizeInvestigationRole(c.role),
    anchorValid: Boolean(c.anchor_valid),
    claimSupported: Boolean(c.claim_supported),
    evidenceIds: Array.isArray(c.evidence_ids) ? c.evidence_ids.map((id) => String(id)) : [],
    note: typeof c.notes === 'string' && c.notes ? c.notes : null
  }))
  const questionClaims = rawClaims.filter((c) => c.notes === 'question')
  const questions: InvestigationQuestion[] = Array.isArray(raw.questions)
    ? (raw.questions as Record<string, unknown>[]).map((q, idx) => ({
        id: typeof q.id === 'string' && q.id ? q.id : `q-${idx + 1}`,
        text: typeof q.text === 'string' ? q.text : '',
        open: typeof q.open === 'boolean' ? q.open : true
      }))
    : questionClaims.map((c, idx) => ({
        id: typeof c.claim_id === 'string' && c.claim_id ? c.claim_id : `q-${idx + 1}`,
        text: typeof c.text === 'string' ? c.text : '',
        open: c.role === 'unknown' || c.claim_supported === false
      }))
  const rawEvidence = Array.isArray(raw.evidence) ? (raw.evidence as Record<string, unknown>[]) : []
  const evidence: InvestigationEvidenceItem[] = rawEvidence.map((ev, idx) => {
    const id = typeof ev.evidence_id === 'string' && ev.evidence_id
      ? ev.evidence_id
      : (typeof ev.id === 'string' && ev.id ? ev.id : `ev-${idx + 1}`)
    const label = typeof ev.label === 'string' && ev.label
      ? ev.label
      : (typeof ev.summary === 'string' && ev.summary
          ? ev.summary
          : (typeof ev.file === 'string' && ev.file ? ev.file : id))
    return {
      id,
      role: normalizeInvestigationRole(ev.role),
      label,
      file: typeof ev.file === 'string' ? ev.file : null,
      line: typeof ev.line === 'number' ? ev.line : null,
      endLine: typeof ev.end_line === 'number' ? ev.end_line : null,
      nodeId: typeof ev.node_id === 'string' ? ev.node_id : null,
      note: typeof ev.summary === 'string' ? ev.summary : (typeof ev.note === 'string' ? ev.note : null)
    }
  })
  const rawRevisions = Array.isArray(raw.revisions) ? (raw.revisions as Record<string, unknown>[]) : []
  const revisions: InvestigationRevisionPair[] = rawRevisions.map((rev, idx) => {
    const oldSnap = rev.old && typeof rev.old === 'object' ? (rev.old as Record<string, unknown>) : null
    const newSnap = rev.new && typeof rev.new === 'object' ? (rev.new as Record<string, unknown>) : null
    const oldContent = typeof rev.oldContent === 'string'
      ? rev.oldContent
      : (typeof oldSnap?.notes === 'string' && oldSnap.notes
          ? oldSnap.notes
          : (typeof oldSnap?.hypothesis === 'string' ? oldSnap.hypothesis : ''))
    const newContent = typeof rev.newContent === 'string'
      ? rev.newContent
      : (typeof newSnap?.notes === 'string' && newSnap.notes
          ? newSnap.notes
          : (typeof newSnap?.hypothesis === 'string' ? newSnap.hypothesis : ''))
    return {
      version: typeof rev.version === 'number' ? rev.version : idx + 1,
      oldContent,
      newContent,
      updatedAt: typeof rev.edited_at === 'number' ? rev.edited_at : (typeof rev.updatedAt === 'number' ? rev.updatedAt : 0),
      actor: rev.author === 'nex' || rev.actor === 'nex' ? 'nex' : 'user',
      note: typeof rev.note === 'string' ? rev.note : null
    }
  })
  const hypothesis = typeof raw.hypothesis === 'string' ? raw.hypothesis : ''
  const notes = typeof raw.notes === 'string' ? raw.notes : ''
  const lastRev = revisions.length > 0 ? revisions[revisions.length - 1] : null
  return {
    id: typeof raw.id === 'string' ? raw.id : 'inv-1',
    project_id: typeof raw.project_id === 'string' ? raw.project_id : undefined,
    session_id: typeof raw.session_id === 'string' && raw.session_id ? raw.session_id : null,
    title: typeof raw.title === 'string' ? raw.title : (typeof raw.question === 'string' ? raw.question : ''),
    status: normalizeInvestigationStatus(raw.status),
    version: typeof raw.version === 'number' ? raw.version : 1,
    created_at: typeof raw.created_at === 'number' ? raw.created_at : undefined,
    updated_at: typeof raw.updated_at === 'number' ? raw.updated_at : 0,
    shared: typeof raw.shared === 'boolean' ? raw.shared : true,
    hypothesis,
    claims,
    questions,
    evidence,
    revisions,
    old_content: typeof raw.old_content === 'string' ? raw.old_content : (lastRev ? lastRev.oldContent : hypothesis),
    new_content: typeof raw.new_content === 'string' ? raw.new_content : (notes || hypothesis)
  }
}
