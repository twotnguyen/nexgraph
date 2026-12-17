import type {
  IndexOptions,
  ArchDelta, ArchDeltaOptions, ArchEvidence, ArchPattern, ArchView, AskOptions, AskResult, Changes, CloneOptions, CodeSlice,
  DeadCodeReport, ExplainOptions, ExportFormat, ExportOptions, ExportResult, ExportScope,
  ContextPack, TourStep, FlowDetail, FlowList, FlowQuery, HealthScore, ImportCycles, PathsOptions, ProjectMap,
  DocSection, GraphNode, GraphReport, GraphStats, Job, NodeExplain,
  NeighborQuery, Neighborhood, NodeImpact, PathResult, ProjectSummary, PushRequest, PushResult, RefreshResult, ScanInfo, SearchHit,
  SourceAddOptions, SourceItem, ProjectAiSettings, SemanticEstimate, SemanticProvider, SemanticTarget,
  AstSearchOptions, AstSearchResult, NarrativeResult, NarrativeTarget, TopoOrderDirection, TopoOrderResult,
  VerificationReport, VerifyLspDiagnostic
} from '@nexgraph/contracts/graph-types'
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
import type { ApiRouteSequence, ApiRoutesCatalog, ApiRoutesExportResult, ProjectOverviewData } from '@nexgraph/contracts/overview-api'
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
import type { CreatePinnedReportInput, PinnedReportItem, TabPrefItem } from '@nexgraph/contracts/view-shell'
import type { EngineHandle } from './launcher'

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
    const body = {
      ...(o?.subdir ? { subdir: o.subdir } : {}), ...(o?.exclude?.length ? { exclude: o.exclude } : {}),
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
  scan(pid: string): Promise<ScanInfo> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/scan`, undefined, AbortSignal.timeout(20_000))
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
  search(pid: string, q: string, o?: { kinds?: string[]; limit?: number }): Promise<SearchHit[]> {
    const p = new URLSearchParams({ q })
    if (o?.kinds?.length) p.set('kinds', o.kinds.join(','))
    if (o?.limit !== undefined) p.set('limit', String(o.limit))
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/search?${p}`)
  }
  architecture(pid: string, parent?: string): Promise<ArchView> {
    const qs = parent ? `?${new URLSearchParams({ parent })}` : ''
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture${qs}`)
  }
  archEvidence(pid: string, from: string, to: string, limit?: number): Promise<ArchEvidence[]> {
    const p = new URLSearchParams({ from, to })
    if (limit !== undefined) p.set('limit', String(limit))
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture/evidence?${p}`)
  }
  archPattern(pid: string, lang?: 'vi' | 'en'): Promise<ArchPattern> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture/pattern${langQuery(lang)}`)
  }
  archDelta(pid: string, o?: ArchDeltaOptions): Promise<ArchDelta> {
    const params = new URLSearchParams()
    if (o?.base?.trim()) params.set('base', o.base.trim())
    if (o?.head?.trim()) params.set('head', o.head.trim())
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/architecture/delta${q ? `?${q}` : ''}`,
      undefined, AbortSignal.timeout(30_000))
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
  changes(pid: string, o?: { refresh?: boolean; includeHttp?: boolean }): Promise<Changes> {
    const params = new URLSearchParams()
    if (o?.refresh === false) params.set('refresh', 'false')
    if (o?.includeHttp === false) params.set('include_http', 'false')
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/changes${q ? `?${q}` : ''}`)
  }
  verify(
    pid: string,
    body?: { files?: string[]; lsp_diagnostics?: VerifyLspDiagnostic[]; include_http?: boolean }
  ): Promise<VerificationReport> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/verify`, body ?? {}, AbortSignal.timeout(30_000))
  }
  getJob(id: string): Promise<Job> {
    return this.request('GET', `/v1/jobs/${encodeURIComponent(id)}`, undefined, AbortSignal.timeout(5_000))
  }
  cancelJob(id: string): Promise<{ cancelled: boolean }> {
    return this.request('DELETE', `/v1/jobs/${encodeURIComponent(id)}`, undefined, AbortSignal.timeout(5_000))
  }
  stats(pid: string): Promise<GraphStats> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/stats`, undefined, AbortSignal.timeout(20_000))
  }
  getNode(pid: string, id: string): Promise<GraphNode> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/nodes/${encodeURIComponent(id)}`)
  }
  neighbors(pid: string, q: NeighborQuery): Promise<Neighborhood> {
    const p = new URLSearchParams({ node: q.node })
    if (q.types?.length) p.set('types', q.types.join(','))
    if (q.direction) p.set('direction', q.direction)
    if (q.depth !== undefined) p.set('depth', String(q.depth))
    if (q.limit !== undefined) p.set('limit', String(q.limit))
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
  section(pid: string, nodeId: string): Promise<DocSection> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/section?${new URLSearchParams({ node: nodeId })}`)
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
  reportDeadCode(pid: string): Promise<DeadCodeReport> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/report/dead-code`, undefined, AbortSignal.timeout(30_000))
  }
  paths(pid: string, nodeIds: string[], o?: PathsOptions): Promise<PathResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/paths`, {
      node_ids: nodeIds,
      ...(o?.maxHops !== undefined ? { max_hops: o.maxHops } : {}),
      ...(o?.directed !== undefined ? { directed: o.directed } : {})
    })
  }
  impactOf(pid: string, nodeId: string): Promise<NodeImpact> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/impact?${new URLSearchParams({ node: nodeId })}`)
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
  flow(pid: string, flowId: number): Promise<FlowDetail> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/flows/${flowId}`)
  }
  tour(pid: string, lang?: 'vi' | 'en'): Promise<{ steps: TourStep[] }> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/tour${langQuery(lang)}`)
  }
  locate(pid: string, file: string, line: number): Promise<{ node: GraphNode }> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/locate?${new URLSearchParams({ file, line: String(line) })}`)
  }
  context(pid: string, question: string, budget?: number): Promise<ContextPack> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/context`, { question, ...(budget != null ? { budget } : {}) })
  }
  map(pid: string, o?: { parent?: string; detail?: number }): Promise<ProjectMap> {
    const params = new URLSearchParams()
    if (o?.parent) params.set('parent', o.parent)
    if (o?.detail != null) params.set('detail', String(o.detail))
    const q = params.toString()
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/map${q ? `?${q}` : ''}`)
  }
  cycles(pid: string, limit?: number): Promise<ImportCycles> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/cycles${limit != null ? `?limit=${limit}` : ''}`)
  }
  topoOrder(pid: string, order: TopoOrderDirection, limit = 200): Promise<TopoOrderResult> {
    const params = new URLSearchParams({ order, limit: String(limit) })
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/topo?${params}`)
  }
  astSearch(pid: string, pattern: string, opts?: AstSearchOptions): Promise<AstSearchResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/search/ast`, {
      pattern,
      ...(opts?.lang ? { lang: opts.lang } : {}),
      ...(opts?.limit != null ? { limit: opts.limit } : {}),
      ...(opts?.timeoutS != null ? { timeout_s: opts.timeoutS } : {})
    }, AbortSignal.timeout(60_000))
  }
  exportGraph(
    pid: string,
    format: ExportFormat,
    scope: ExportScope,
    outDir: string,
    lang?: 'vi' | 'en',
    opts?: ExportOptions
  ): Promise<ExportResult> {
    return this.request('POST', `/v1/projects/${encodeURIComponent(pid)}/export`, {
      format,
      scope,
      out_dir: outDir,
      ...(lang ? { lang } : {}),
      ...(opts?.idMode ? { id_mode: opts.idMode } : {})
    })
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
  getOverview(pid: string, lang?: 'vi' | 'en'): Promise<ProjectOverviewData> {
    return this.request('GET', `/v1/projects/${encodeURIComponent(pid)}/overview${langQuery(lang)}`, undefined, AbortSignal.timeout(30_000))
  }
  getApiRoutes(
    pid: string,
    opts?: { method?: string; module?: string; q?: string; limit?: number }
  ): Promise<ApiRoutesCatalog> {
    const params = new URLSearchParams()
    if (opts?.method) params.set('method', opts.method)
    if (opts?.module) params.set('module', opts.module)
    if (opts?.q) params.set('q', opts.q)
    if (opts?.limit != null) params.set('limit', String(opts.limit))
    const q = params.toString()
    return this.request(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/api/routes${q ? `?${q}` : ''}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
  }
  getRouteSequence(pid: string, routeId: string, full = false): Promise<ApiRouteSequence> {
    const params = new URLSearchParams({ route_id: routeId })
    if (full) params.set('full', 'true')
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
  // ----- C4, Tech Stack, Hạ tầng & So sánh mô hình (M2) -----
  async getC4(pid: string, level?: C4Level, lang?: 'vi' | 'en'): Promise<C4ModelData> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/c4${langQuery(lang)}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
    return normalizeC4Payload(raw, level)
  }
  async getTechStack(pid: string, lang?: 'vi' | 'en'): Promise<TechStackData> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/stack${langQuery(lang)}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
    return normalizeTechStackPayload(raw)
  }
  async getInfraConfig(pid: string, lang?: 'vi' | 'en'): Promise<InfraConfigData> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/projects/${encodeURIComponent(pid)}/infra${langQuery(lang)}`,
      undefined,
      AbortSignal.timeout(30_000)
    )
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
