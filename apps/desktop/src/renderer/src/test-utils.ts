import type { AdvisorReport } from '@nexgraph/contracts/advisor-types'
import type { AgentContextItem, AgentEvent, AgentSessionSnapshot } from '@nexgraph/contracts/agent-types'
import type { NexGraphApi } from '@nexgraph/contracts/api'
import type { GraphPageShortcutEvent } from '@nexgraph/contracts/graph-pages'
import type { AgentFormRequest } from '@nexgraph/contracts/m5-extensions'
import type { DbExportFormat, DbSchemaGraph } from '@nexgraph/contracts/db-types'
import type {
  ArchDelta, ArchPattern, Changes, DeadCodeReport, EngineEvent, ExportScope, GitMergeDriverStatus, HealthScore, Job, JobState,
  MemoryAddResult, MemoryDeleteResult, MemoryItem, MemoryRecall, ProjectSummary, VerificationReport
} from '@nexgraph/contracts/graph-types'
import type { SemanticSearchStatus } from '@nexgraph/contracts/semantic-search-types'
import type { UpdateState } from '@nexgraph/contracts/update-types'
import { vi } from 'vitest'

export const emptyAgentSnapshot = (): AgentSessionSnapshot => ({
  session: null, messages: [], task: null, mode: 'ask', policy: 'review',
  execution: { policy: 'review', allowCommands: false },
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null }
})

export const emptySemanticSearchStatus = (over: Partial<SemanticSearchStatus> = {}): SemanticSearchStatus => ({
  enabled: false, weight: 1, available: false,
  model: { id: 'multilingual-e5-small', ten: 'multilingual-e5-small INT8', license: 'MIT', license_url: '', source_url: '',
    dim: 384, size_bytes: 0, sha256: '', installed: false, verified: false, path: null, files: [] },
  index: { state: 'idle', model: null, embedded: 0, total: 0, done: 0, last_embedded: 0, last_unchanged: 0, last_removed: 0, updated_at: 0, error: null },
  download: { state: 'idle', file: null, received: 0, total: 0, percent: 0, error: null },
  ...over
})

export const project = (over: Partial<ProjectSummary> = {}): ProjectSummary => ({
  project_id: 'p1', path: '/Đồ án/demo', name: 'demo', storage: 'in_project', ...over
})

export const emptyChanges = (over: Partial<Changes> = {}): Changes => ({
  base: 'git_head', base_commit: 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0', note: null, changed_files: [], changed_nodes: [],
  impacted: [], tests: [], test_gaps: [], truncated: false, ...over
})

export const emptyArchPattern = (over: Partial<ArchPattern> = {}): ArchPattern => ({
  primary_id: 'modular_flat',
  primary_name: 'Modular Flat',
  confidence: 'low',
  score: 0.25,
  summary: '',
  secondary_tags: [],
  frameworks: [],
  layers: [],
  layer_flows: [],
  violations_count: 0,
  evidence: [],
  ...over
})

export const emptyDbSchema = (over: Partial<DbSchemaGraph> = {}): DbSchemaGraph => ({
  status: 'empty',
  schemas: [],
  tables: [],
  relations: [],
  stats: {
    tables: 0,
    views: 0,
    columns: 0,
    foreign_keys: 0,
    cascade_edges: 0,
    sources_detected: []
  },
  ...over
})

export const emptyAdvisorReport = (over: Partial<AdvisorReport> = {}): AdvisorReport => ({
  project_id: 'p1',
  scope: 'all',
  index_commit: null,
  indexed_at: 1_700_000_000,
  generated_at: 1_700_000_000,
  model_label: null,
  stale_against_graph: false,
  health: {
    overall_score: 86,
    axes: {
      architecture: 88,
      modularity: 84,
      database: null,
      testing: 86
    },
    metrics: {
      god_nodes: 0,
      cycles: 0,
      isolated_nodes: 0,
      layer_violations: 0,
      test_gaps: 0,
      db_issues: 0
    }
  },
  suggestions: [],
  ...over
})

export const emptyHealthScore = (over: Partial<HealthScore> = {}): HealthScore => ({
  score: 92,
  grade: 'A',
  metrics: {
    total_files: 10,
    total_symbols: 40,
    cycle_count: 0,
    cycle_file_ratio: 0,
    avg_cohesion: 0.85,
    god_node_count: 0,
    god_node_ratio: 0,
    orphan_module_count: 0,
    orphan_module_ratio: 0,
    dead_code_count: 0,
    dead_code_ratio: 0
  },
  breakdown: {
    cycles: { score: 100, penalty: 0, weight: 0.25 },
    cohesion: { score: 85, penalty: 15, weight: 0.25 },
    god_nodes: { score: 100, penalty: 0, weight: 0.2 },
    orphan_modules: { score: 100, penalty: 0, weight: 0.15 },
    dead_code: { score: 100, penalty: 0, weight: 0.15 }
  },
  anti_patterns: [],
  ...over
})

export const emptyDeadCodeReport = (over: Partial<DeadCodeReport> = {}): DeadCodeReport => ({
  items: [],
  total: 0,
  scanned_symbols: 0,
  filtered_out: {
    tests_and_entrypoints: 0,
    exported: 0,
    overrides: 0,
    implements_and_builtins: 0
  },
  ...over
})

export const emptyArchDelta = (over: Partial<ArchDelta> = {}): ArchDelta => ({
  base_commit: null,
  head_commit: null,
  base_source: 'empty',
  head_source: 'current',
  added_blocks: [],
  removed_blocks: [],
  changed_blocks: [],
  added_links: [],
  removed_links: [],
  changed_links: [],
  new_reverse_links: [],
  new_cycle_link: false,
  new_cycle_links: [],
  summary: {
    added_blocks: 0,
    removed_blocks: 0,
    changed_blocks: 0,
    added_links: 0,
    removed_links: 0,
    changed_links: 0,
    new_reverse_links: 0,
    new_cycle_links: 0
  },
  ...over
})

export const emptyVerificationReport = (over: Partial<VerificationReport> = {}): VerificationReport => ({
  ok: true,
  status: 'pass',
  elapsed_ms: 12,
  structural_delta: {
    status: 'pass',
    issue_count: 0,
    data: {
      touched_files: [],
      removed_symbols: [],
      renamed_symbols: [],
      dangling_callers: [],
      dangling_importers: [],
      signature_changes: [],
      new_import_cycles: [],
      parse_errors: [],
      suppressed_files: [],
      elapsed_ms: 4
    }
  },
  lsp_diagnostics: {
    status: 'pass',
    error_count: 0,
    warning_count: 0,
    items: []
  },
  architecture_rules: {
    status: 'pass',
    new_cycles: [],
    new_reverse_links: [],
    total_cycles: 0
  },
  targeted_tests: {
    status: 'pass',
    tests: [],
    test_gaps: [],
    changed_count: 0,
    impacted_count: 0
  },
  risk_summary: {
    level: 'LOW',
    direct: 0,
    impacted: 0,
    flows: 0,
    modules: 0,
    unused_axes: []
  },
  ...over
})

export const emptyMergeDriverStatus = (over: Partial<GitMergeDriverStatus> = {}): GitMergeDriverStatus => ({
  status: 'off',
  trackedPaths: [],
  configuredPaths: [],
  driver: null,
  ...over
})

/** Dựng `window.nexgraph` giả; `emit` bắn sự kiện engine, `emitAgent` bắn sự kiện agent tới mọi người đăng ký. */
export function installNexgraph(over: { [K in keyof NexGraphApi]?: Partial<NexGraphApi[K]> } = {}) {
  const handlers = new Set<(e: EngineEvent) => void>()
  const agentHandlers = new Set<(pid: string, e: AgentEvent) => void>()
  const formHandlers = new Set<(pid: string, req: AgentFormRequest | null, error?: string | null) => void>()
  const watchHandlers = new Set<(failure: { projectId: string; message: string }) => void>()
  const watchRecoveredHandlers = new Set<(projectId: string) => void>()
  const graphPageShortcutHandlers = new Set<(shortcut: GraphPageShortcutEvent) => void>()
  const api = {
    engine: { status: vi.fn(async () => ({ state: 'ready' as const, engineVersion: '0.1.0', vendorCommit: 'x' })),
      restart: vi.fn(async () => {}),
      tools: vi.fn(async () => ({ ffmpeg: true, faster_whisper: true, git: true, gh: true, yt_dlp: true })), onStatus: vi.fn(() => () => {}), ...over.engine },
    project: {
      pickFolder: vi.fn(async () => '/Đồ án/demo'),
      open: vi.fn(async () => project()),
      pathForFile: vi.fn((file: File) => (file as File & { path?: string }).path || `/${file.name}`),
      openDropped: vi.fn(async () => project()),
      list: vi.fn(async () => []),
      remove: vi.fn(async () => {}),
      ...over.project
    },
    licenses: { read: vi.fn(async () => ({ text: '# Phần mềm bên thứ ba\n', path: '/x/THIRD_PARTY_LICENSES.md' })), ...over.licenses },
    window: {
      openNew: vi.fn(async () => {}),
      customTitlebar: false,
      setTitlebarColors: vi.fn(async () => {}),
      toggleFullscreen: vi.fn(async () => true),
      zoom: vi.fn(async () => 0),
      ...over.window
    },
    menu: {
      onAction: vi.fn(() => () => {}),
      setLocale: vi.fn(async () => {}),
      popup: vi.fn(async () => {}),
      syncAccelerators: vi.fn(async () => {}),
      ...over.menu
    },
    app: { version: vi.fn(async () => '0.0.0-test'), ...over.app },
    update: {
      getState: vi.fn(async (): Promise<UpdateState> => ({
        phase: 'idle', currentVersion: '0.0.0-test', platform: 'win32', canAutoInstall: false, signed: false
      })),
      check: vi.fn(async (): Promise<UpdateState> => ({
        phase: 'up-to-date', currentVersion: '0.0.0-test', platform: 'win32', canAutoInstall: false, signed: false
      })),
      download: vi.fn(async (): Promise<UpdateState> => ({
        phase: 'ready', currentVersion: '0.0.0-test', platform: 'win32', canAutoInstall: true, signed: false
      })),
      installAndRestart: vi.fn(async () => {}),
      openReleasePage: vi.fn(async () => {}),
      dismiss: vi.fn(async (): Promise<UpdateState> => ({
        phase: 'idle', currentVersion: '0.0.0-test', platform: 'win32', canAutoInstall: false, signed: false, dismissed: true
      })),
      onState: vi.fn(() => () => {}),
      ...over.update
    },
    index: {
      scan: vi.fn(async () => ({ files: 10, by_language: {}, large: false, threshold: 5000, top_dirs: [] })),
      start: vi.fn(async () => ({ jobId: 'j1' })), options: vi.fn(async () => null), status: vi.fn(async () => progress('queued', 0, 0)), cancel: vi.fn(async () => {}),
      refresh: vi.fn(async () => ({ status: 'ok' as const, reason: null, added: 0, changed: 0, removed: 0, seconds: 0 })),
      readGraphifyRc: vi.fn(async () => ({ languages: {} })),
      writeGraphifyRc: vi.fn(async (_pid: string, config: { languages: Record<string, string> }) => config),
      listWhisperModels: vi.fn(async () => [
        { name: 'small' as const, sizeMb: 465, bundled: true, installed: true, isDefault: true, path: '/models/small', sha256: '', downloadable: true }
      ]),
      downloadWhisperModel: vi.fn(async (model: 'tiny' | 'base' | 'small' | 'medium' | 'large-v3') => ({
        name: model, sizeMb: 465, bundled: model === 'small', installed: true, isDefault: model === 'small', path: `/models/${model}`, sha256: '', downloadable: true
      })),
      onEvent: vi.fn((cb: (e: EngineEvent) => void) => { handlers.add(cb); return () => handlers.delete(cb) }),
      ...over.index
    },
    graph: { stats: vi.fn(async () => ({ files: 0, nodes_by_kind: {}, edges_by_type: {}, languages: {}, unresolved: 0 })),
      neighbors: vi.fn(async () => ({ nodes: [], edges: [], truncated: false })),
      explain: vi.fn(async () => ({ node: null, degree: 0, community: null, groups: [] })), section: vi.fn(), node: vi.fn(async (_p: string, id: string) => ({ id, kind: 'file' as const, label: id, qualified_name: id,
      language: null, file: null, line_start: null, line_end: null, is_test: false, origin: 'ast', signature: null, community: null })),
      implementations: vi.fn(async () => ({
        target: { node: null },
        candidates: [],
        overloads: [],
        incompatible_arity: [],
        lsp_enabled: false,
        comparison: {
          graph_count: 0,
          scip_count: 0,
          lsp_count: 0,
          overlap_count: 0,
          only_graph: [],
          only_scip: [],
          only_lsp: []
        },
        all_execute_at_runtime: false,
        note: null,
        implementations: [],
        total: 0
      })),
      scip: vi.fn(async () => ({ present: false })),
      code: vi.fn(), search: vi.fn(async () => []),
      callers: vi.fn(async () => ({ nodes: [], edges: [], total: 0, truncated: false, cross_check: null })),
      architecture: vi.fn(async () => ({ parent: null, blocks: [], links: [] })),
      community: vi.fn(async (_p: string, cid: string) => ({
        community: { id: cid, label: cid, size: 0, cohesion: 1, file_count: 0 },
        nodes: [],
        representatives: [],
        truncated: false
      })),
      archEvidence: vi.fn(async () => []),
      archPattern: vi.fn(async () => emptyArchPattern()),
      changes: vi.fn(async () => emptyChanges()), report: vi.fn(), paths: vi.fn(), impactOf: vi.fn(),
      affected: vi.fn(async (_p: string, opts: { depth?: number }) => ({
        seeds: [],
        hits: [],
        total: 0,
        depth: opts?.depth ?? 3,
        relations: ['CALLS'],
        exclude_hubs: false,
        truncated: false
      })),
      testsFor: vi.fn(async (_p: string, nodeId: string) => ({ node_id: nodeId, tests: [], source: 'none' as const })), ask: vi.fn(),
      recluster: vi.fn(async () => ({ communities: 3 })),
      flows: vi.fn(async () => ({ flows: [], total: 0, truncated: false })), flow: vi.fn(),
      semanticTwin: vi.fn(async (_p: string, opts: { nodeId?: string; file?: string }) => (
        opts.file
          ? {
              file: opts.file,
              revision: null,
              stale: false,
              provenance: 'deterministic' as const,
              twins: [],
              blocks: []
            }
          : {
              file: null,
              node_id: opts.nodeId,
              provenance: 'deterministic' as const,
              deterministic: { summary: '', blocks: [] }
            }
      )),
      symbolProfile: vi.fn(async (_p: string, opts: { nodeId?: string; label?: string }) => ({
        resolved: false,
        ambiguous: false,
        ...(opts.nodeId ? { node: { id: opts.nodeId, kind: 'function' as const, label: opts.label ?? opts.nodeId, qualified_name: opts.nodeId, language: null, file: null, line_start: null, line_end: null, is_test: false, origin: 'ast', signature: null, community: null } } : {})
      })),
      fileOutline: vi.fn(async (_p: string, path: string) => ({
        path,
        kind: 'outline' as const,
        source: 'cst',
        supported: true,
        revision: '',
        offset: 0,
        limit: 200,
        total: 0,
        truncated: false,
        next_offset: null,
        redacted: false,
        symbols: []
      })),
      fileGrep: vi.fn(async () => ({ matches: [], truncated: false, files_scanned: 0 })),
      tour: vi.fn(async () => ({ steps: [] })), locate: vi.fn(), context: vi.fn(),
      trace: vi.fn(async () => ({ steps: [], edges: [] })),
      map: vi.fn(async () => ({ parent: null, nodes: [], edges: [], truncated: false, totals: { files: 0, nodes: 0 } })),
      cycles: vi.fn(async () => ({ cycles: [], total: 0 })),
      topoOrder: vi.fn(async (_p: string, order: string, _limit?: number, opts?: { goal?: 'learn' | 'debug' | 'modify'; flow_id?: number }) => ({
        order,
        ...(opts?.goal ? { goal: opts.goal } : {}),
        ...(opts?.flow_id !== undefined ? { flow_id: opts.flow_id } : {}),
        items: [],
        total: 0,
        truncated: false,
        scc_count: 0
      })),
      edgeEvidence: vi.fn(async (_p: string, opts: { sourceId: string; targetId: string; line?: number }) => ({
        source_id: opts.sourceId,
        target_id: opts.targetId,
        edge_count: 0,
        source_file: null,
        line: opts.line ?? null,
        col: null,
        resolution_method: null,
        confidence: null,
        confidence_score: null,
        rationale: null,
        missing_reason: null,
        resolution_chain: []
      })),
      evidence: vi.fn(async () => ({
        claim_id: 'claim-1',
        text: '',
        anchor_valid: false,
        line_exists: false,
        claim_role: 'unknown',
        claim_supported: false,
        question_open: true,
        citations: []
      })),
      astSearch: vi.fn(async () => ({ matches: [], truncated: false, lang: null, elapsed_s: 0 })),
      roleMetrics: vi.fn(async () => ({
        meta: {
          graph_direction: 'directed' as const,
          projection_unit: 'file' as const,
          scope: 'project',
          duplicate_edge_policy: 'collapse' as const,
          approximated: false,
          sample_count: null,
          iterations: null,
          converged: true,
          budget_exhausted: false,
          hub_excluded: false,
          snapshot_label: null,
          cancelled: false
        },
        metric: 'pagerank' as const,
        total_nodes: 0,
        total_edges: 0,
        nodes: [],
        bridges: [],
        articulation_points: [],
        max_k_core: null,
        max_onion_layer: null
      })),
      archMetrics: vi.fn(async () => ({
        meta: {
          graph_direction: 'directed' as const,
          projection_unit: 'file' as const,
          scope: 'project',
          duplicate_edge_policy: 'collapse' as const,
          approximated: false,
          sample_count: null,
          iterations: null,
          converged: true,
          budget_exhausted: false,
          hub_excluded: false,
          snapshot_label: null,
          cancelled: false
        },
        metric: 'pagerank' as const,
        total_nodes: 0,
        total_edges: 0,
        nodes: [],
        bridges: [],
        articulation_points: [],
        max_k_core: null,
        max_onion_layer: null
      })),
      simulateHideNodes: vi.fn(async (_p: string, opts: { hiddenNodeIds: string[] }) => ({
        hidden_node_ids: opts.hiddenNodeIds,
        components_before: 0,
        components_after: 0,
        broken_edges: 0,
        disconnected_node_ids: [],
        meta: {
          graph_direction: 'undirected' as const,
          projection_unit: 'file' as const,
          scope: 'project',
          duplicate_edge_policy: 'collapse' as const,
          approximated: false,
          sample_count: null,
          iterations: null,
          converged: true,
          budget_exhausted: false,
          hub_excluded: false
        }
      })),
      coupling: vi.fn(async () => ({
        scope: 'module' as const,
        delta_convention: 'from_minus_to' as const,
        modules: [],
        cells: [],
        sdp_violations: []
      })),
      hyperedges: vi.fn(async () => ({
        projection: 'file' as const,
        total_before_filter: 0,
        total_after_filter: 0,
        hyperedges: [],
        hulls: []
      })),
      archMetricsCancel: vi.fn(async () => ({ cancelled: false })),
      archStory: vi.fn(async (pid: string) => ({
        project_id: pid,
        revision: null,
        deterministic: true,
        scenes: [],
        ir_ids: []
      })),
      ...(over.graph?.flow || over.graph?.trace
        ? {}
        : {
            flowMotifs: vi.fn(async (_p: string, opts: { flowAId: number; flowBId?: number }) => ({
              flow_a_id: opts.flowAId,
              flow_b_id: opts.flowBId ?? opts.flowAId,
              flow_a_name: `flow-${opts.flowAId}`,
              flow_b_name: `flow-${opts.flowBId ?? opts.flowAId}`,
              steps_a: [],
              steps_b: [],
              shared_subsequences: [],
              first_divergence: null,
              divergences: [],
              truncated: false,
              limits: { max_steps: 200, max_pairs: 50 }
            }))
          }),
      taintTrace: vi.fn(async () => ({
        verdict: 'NO_FLOW' as const,
        scope: 'project',
        paths: [],
        gaps: [],
        budget: { max_depth: 8, max_paths: 50, exhausted: false },
        simulated: false
      })),
      taintSlice: vi.fn(async (_p: string, opts: { file: string; line: number; col?: number | null; direction: 'backward' | 'forward' | 'both'; anchor_binding?: string | null }) => ({
        anchor: {
          file: opts.file,
          line: opts.line,
          col: opts.col ?? null,
          binding_name: opts.anchor_binding ?? null,
          scope_id: null
        },
        direction: opts.direction,
        included_lines: [],
        excluded_lines: [],
        definitions: [],
        usages: [],
        control_conditions: [],
        cfg_nodes: [],
        cfg_edges: [],
        partial_cfg: false,
        missing_reason: null
      })),
      taintSimulate: vi.fn(async () => ({
        simulated: true as const,
        baseline_verdict: 'NO_FLOW' as const,
        simulated_verdict: 'NO_FLOW' as const,
        applied_rules: [],
        baseline_path_ids: [],
        remaining_paths: [],
        eliminated_path_ids: [],
        gaps: [],
        disclaimer: 'Giả định mô phỏng tạm — không sửa dữ liệu gốc'
      })),
      batchQuery: vi.fn(async () => ({
        steps: [],
        total_bytes: 0,
        estimated_tokens: 0,
        truncated: false,
        cancelled: false,
        stopped_at_step_id: null
      })),
      ...over.graph } as NexGraphApi['graph'],
    report: {
      health: vi.fn(async () => emptyHealthScore()),
      deadCode: vi.fn(async () => emptyDeadCodeReport()),
      pins: vi.fn(async () => ({ items: [] })),
      pin: vi.fn(async (pid: string, input: { view_id: string; title: string; kind: 'summary' | 'table' | 'diagram' | 'metrics' | 'evidence'; data: Record<string, unknown> }) => ({
        id: 1,
        project_id: pid,
        view_id: input.view_id,
        title: input.title,
        kind: input.kind,
        data: input.data,
        created_at: 1_700_000_000_000
      })),
      unpin: vi.fn(async (_pid: string, pinId: number) => ({ deleted: true as const, id: pinId })),
      exportBundle: vi.fn(async (pid: string, format: 'html' | 'docx' | 'pdf') => ({
        format,
        path: `/tmp/${pid}-report-bundle.${format}`,
        filename: `${pid}-report-bundle.${format}`,
        bytes: 128,
        pinned_count: 0,
        ...(format === 'html' ? { content: '<!DOCTYPE html><html></html>' } : {})
      })),
      ...over.report
    },
    history: {
      get: vi.fn(async () => ({
        has_git: false,
        head_sha: null,
        branch: null,
        commits: [],
        hotspots: [],
        bus_factor: [],
        change_coupling: [],
        snapshots: [],
        rewind_timeline: [],
        stats: {
          total_commits: 0,
          total_authors: 0,
          total_files: 0,
          hotspot_count: 0,
          at_risk_areas: 0,
          coupling_pairs: 0,
          snapshots_count: 0
        },
        confidence: 'EXTRACTED' as const,
        evidence: []
      })),
      ...over.history
    },
    study: {
      get: vi.fn(async (pid: string) => ({
        project_id: pid,
        project_name: 'demo',
        understood_pct: 0,
        stages_total: 0,
        stages_done: 0,
        stages: [],
        glossary: [],
        confidence: 'EXTRACTED' as const,
        evidence: []
      })),
      updateProgress: vi.fn(async (_pid: string, input: { stage_id: string; status: 'chua_hoc' | 'dang_hoc' | 'da_hieu'; quiz_score?: number | null }) => ({
        stage_id: input.stage_id,
        status: input.status,
        quiz_score: input.quiz_score ?? null,
        understood_pct: input.status === 'da_hieu' ? 100 : 0,
        updated_at: 1_700_000_000_000
      })),
      listTrails: vi.fn(async () => []),
      saveTrail: vi.fn(async (pid: string, trail: { id?: string; title: string; steps: unknown[]; current_step: number; path: string[]; notes?: string }) => ({
        id: trail.id ?? 'trail-1',
        project_id: pid,
        title: trail.title,
        steps: trail.steps as never[],
        current_step: trail.current_step,
        path: trail.path,
        notes: trail.notes ?? '',
        revision: 1,
        updated_at: 1_700_000_000_000,
        user_edited_at: 1_700_000_000_000
      })),
      deleteTrail: vi.fn(async () => {}),
      resolveTrailStep: vi.fn(async (pid: string, trailId: string) => ({
        id: trailId,
        project_id: pid,
        title: trailId,
        steps: [],
        current_step: 0,
        path: [],
        revision: 2,
        updated_at: 1_700_000_000_000,
        user_edited_at: 1_700_000_000_000
      })),
      rebindTrail: vi.fn(async (pid: string, trailId: string) => ({
        id: trailId,
        project_id: pid,
        title: trailId,
        steps: [],
        current_step: 0,
        path: [],
        revision: 2,
        updated_at: 1_700_000_000_000,
        user_edited_at: 1_700_000_000_000
      })),
      gradeChallenge: vi.fn(async (_pid: string, challengeId: string) => ({
        challenge_id: challengeId,
        status: 'graded',
        graded: true,
        correct: false,
        reason: null
      })),
      listInvestigations: vi.fn(async () => []),
      saveInvestigation: vi.fn(async (pid: string, input: { id?: string; title: string; status: 'open' | 'inconclusive' | 'resolved' | 'verified' | 'closed'; hypothesis: string; questions: unknown[]; evidence: unknown[]; old_content: string; new_content: string }) => ({
        id: input.id ?? 'inv-1',
        project_id: pid,
        title: input.title,
        status: input.status,
        version: 1,
        updated_at: 1_700_000_000_000,
        hypothesis: input.hypothesis,
        questions: input.questions as never[],
        evidence: input.evidence as never[],
        revisions: [],
        old_content: input.old_content,
        new_content: input.new_content
      })),
      deleteInvestigation: vi.fn(async () => {}),
      ...over.study
    },
    graphPages: {
      status: vi.fn(async () => ({
        dir: '/Đồ án/demo/.nexgraph',
        graph: false,
        tree: false,
        callflow: null,
        wiki: [],
        partition: 'nexgraph-pages',
        preload: 'file:///preload/graphPage.js'
      })),
      pinDiagram: vi.fn(async (_pid: string, req: { title: string; mermaid: string }) => ({
        filename: 'nex-diagram-test.html',
        title: req.title,
        fallbackDirUsed: false
      })),
      validateDiagram: vi.fn(async (_pid: string, input: { source: string }) => ({
        valid: Boolean(input.source.trim()),
        shortMessage: input.source.trim() ? null : 'Nội dung sơ đồ Mermaid rỗng (1:1)',
        line: input.source.trim() ? null : 1,
        column: input.source.trim() ? null : 1,
        allowedLocation: input.source.trim() ? null : 'line 1:1',
        edgeCount: 0,
        nodeIds: []
      })),
      localWiki: vi.fn(async () => ({
        offline: true,
        pages: [],
        stale_pages: [],
        glossary: []
      })),
      diagramIr: vi.fn(async (_pid: string, req?: { intent?: string }) => ({
        id: 'ir-1',
        kind: 'architecture' as const,
        intent: req?.intent ?? null,
        nodes: [],
        edges: [],
        node_budget: 9,
        edge_budget: 12,
        truncated: false
      })),
      diagramPlan: vi.fn(async (_pid: string, req: { intent?: string; question?: string; kind?: 'architecture' }) => ({
        kind: req.kind ?? ('architecture' as const),
        title: req.intent ?? req.question ?? 'Kế hoạch sơ đồ',
        intent: req.intent ?? req.question ?? '',
        node_ids: [],
        coverage_pct: 100,
        warnings: []
      })),
      diagramDiff: vi.fn(async (_pid: string, req: { diagramFormat?: 'mermaid' }) => ({
        format: req.diagramFormat ?? ('mermaid' as const),
        revision: null,
        summary: { match: 0, reversed: 0, missing: 0, extra: 0, ambiguous: 0 },
        items: []
      })),
      saveDirectEditDraft: vi.fn(async () => ({ saved: true as const, updatedAt: 1_700_000_000_000 })),
      loadDirectEditDraft: vi.fn(async () => null),
      clearDirectEditDraft: vi.fn(async () => ({ cleared: true })),
      story: vi.fn(async (pid: string) => ({
        project_id: pid,
        scenes: [],
        total_scenes: 0
      })),
      onNodeSelected: vi.fn(() => () => {}),
      onShortcut: vi.fn((cb: (shortcut: GraphPageShortcutEvent) => void) => {
        graphPageShortcutHandlers.add(cb)
        return () => graphPageShortcutHandlers.delete(cb)
      }),
      ...over.graphPages
    },
    workspace: {
      tabPrefs: vi.fn(async () => ({ items: [] })),
      saveTabPrefs: vi.fn(async (_pid: string, items: { id: string; pinned: boolean; hidden: boolean; order: number }[]) => ({ items })),
      ...over.workspace
    },
    overview: {
      get: vi.fn(async (pid: string) => ({
        project_id: pid,
        project_name: 'demo',
        identity: {
          project_type: 'library' as const,
          languages: [],
          frameworks: [],
          arch_pattern: null
        },
        metrics: {
          files: 0,
          loc: 0,
          functions: 0,
          routes: 0,
          tables: 0,
          screens: 0,
          tests: 0,
          health_score: 100,
          health_grade: 'A' as const
        },
        start_here: {
          entry_points: [],
          central_files: [],
          recommended_tour_available: false
        },
        preview_cards: [],
        confidence: 'INFERRED' as const,
        evidence: []
      })),
      ...over.overview
    },
    apiRoutes: {
      list: vi.fn(async () => ({
        routes: [],
        unmatched_client_calls: [],
        stats: {
          total_routes: 0,
          matched_routes: 0,
          orphan_routes: 0,
          unmatched_calls: 0,
          methods_breakdown: {},
          modules_breakdown: {}
        },
        supported_frameworks: []
      })),
      sequence: vi.fn(async (_pid: string, routeId: string) => ({
        route: { id: routeId, method: 'GET', path: '/', controller_or_module: null, file: null, line: null },
        detail: {
          flow: {
            id: 0,
            name: 'GET /',
            kind: 'http' as const,
            detail: routeId,
            file: null,
            line: null,
            block: null,
            steps: 0,
            access_steps: 0,
            tables: [],
            reads: 0,
            writes: 0,
            criticality: 0,
            truncated: false
          },
          lifelines: [],
          messages: [],
          compact: true,
          truncated: false,
          stats: { messages_total: 0, messages_shown: 0, messages_hidden: 0, lifelines_shown: 0, tables: 0, steps_total: 0, access_steps: 0 }
        },
        mermaid: 'sequenceDiagram\n'
      })),
      export: vi.fn(async (_pid: string, opts?: { format?: 'openapi' | 'markdown' }) => ({
        format: opts?.format ?? ('openapi' as const),
        content: opts?.format === 'markdown' ? '# API Routes Catalog\n' : 'openapi: "3.0.3"\npaths: {}\n',
        filename: opts?.format === 'markdown' ? 'demo-api-routes.md' : 'demo-openapi.yaml'
      })),
      crossService: vi.fn(async () => ({
        view: 'cross_service' as const,
        channels: [],
        unlinked_channels: [],
        protocol_status: [],
        confidence: 'INFERRED' as const,
        evidence: []
      })),
      observedDiff: vi.fn(async () => ({
        run_id: 'default',
        revision: null,
        items: [],
        counts: { matched: 0, static_unobserved: 0, observed_only: 0 }
      })),
      pickObservedTrace: vi.fn(async () => null),
      importObservedTrace: vi.fn(async (_pid: string, req: { run_id: string }) => ({
        run_id: req.run_id,
        revision: null,
        items: [],
        counts: { matched: 0, static_unobserved: 0, observed_only: 0 }
      })),
      deleteObservedRun: vi.fn(async (_pid: string, runId: string) => ({ run_id: runId, deleted: true })),
      listObservedRuns: vi.fn(async () => []),
      ...over.apiRoutes
    },
    arch: {
      delta: vi.fn(async () => emptyArchDelta()),
      patternCompare: vi.fn(async () => ({
        pattern_id: 'modular_flat',
        pattern_name: 'Modular Flat',
        confidence: 'medium' as const,
        score: 0.8,
        summary: '',
        canonical_layers: [],
        actual_layers: [],
        layer_flows: [],
        violations: [],
        stats: { adherence_pct: 100, total_flows: 0, violations_count: 0, canonical_layers_count: 0 },
        evidence: []
      })),
      coupling: vi.fn(async () => ({
        scope: 'module' as const,
        delta_convention: 'from_minus_to' as const,
        modules: [],
        cells: [],
        sdp_violations: []
      })),
      story: vi.fn(async (pid: string) => ({
        project_id: pid,
        scenes: [],
        total_scenes: 0
      })),
      ...over.arch
    },
    c4: {
      get: vi.fn(async () => ({
        project_name: 'demo',
        levels: {
          context: { nodes: [], edges: [] },
          container: { nodes: [], edges: [] },
          component: { nodes: [], edges: [] }
        },
        stats: { actors: 0, external_services: 0, containers: 0, components: 0, edges: 0 },
        evidence: [],
        mermaid: { context: 'C4Context\n', container: 'C4Container\n', component: 'C4Component\n' },
        plantuml: { context: '@startuml\n@enduml\n', container: '@startuml\n@enduml\n', component: '@startuml\n@enduml\n' }
      })),
      ...over.c4
    },
    stack: {
      get: vi.fn(async () => ({
        manifests: [],
        dependencies: [],
        ecosystems: [],
        categories: [],
        stats: { total_deps: 0, runtime_deps: 0, dev_deps: 0, unused_count: 0, manifests_count: 0, ecosystems: [] },
        confidence: 'INFERRED' as const,
        evidence: []
      })),
      releaseManifest: vi.fn(async () => ({
        revision: null,
        entries: [],
        unmapped_count: 0,
        unreadable_count: 0,
        cancelled: false,
        redacted_sources_content: true as const
      })),
      inspectArchive: vi.fn(async () => null),
      ...over.stack
    },
    infra: {
      get: vi.fn(async () => ({
        containers: [],
        pipelines: [],
        env_vars: [],
        stats: { dockerfiles: 0, compose_services: 0, k8s_resources: 0, ci_pipelines: 0, env_keys: 0, missing_example_keys: 0 },
        confidence: 'INFERRED' as const,
        evidence: []
      })),
      releaseManifest: vi.fn(async () => ({
        revision: null,
        entries: [],
        unmapped_count: 0,
        unreadable_count: 0,
        cancelled: false,
        redacted_sources_content: true as const
      })),
      ...over.infra
    },
    screens: {
      bundle: vi.fn(async () => ({
        storyboard: {
          screens: [],
          edges: [],
          frameworks: [],
          stats: { total_screens: 0, total_routes: 0, total_nav_edges: 0, apis_linked: 0 },
          confidence: 'INFERRED' as const,
          evidence: []
        },
        components: {
          tree: [],
          flat: [],
          total_loc: 0,
          total_components: 0,
          stats: { total_components: 0, total_loc: 0, max_depth: 0 },
          confidence: 'INFERRED' as const,
          evidence: []
        },
        state: {
          stores: [],
          event_flows: [],
          frameworks: [],
          stats: { total_stores: 0, total_readers: 0, total_writers: 0, total_event_flows: 0 },
          confidence: 'INFERRED' as const,
          evidence: []
        },
        journeys: {
          journeys: [],
          stats: { total_journeys: 0, total_steps: 0, apis_reached: 0, tables_reached: 0 },
          confidence: 'INFERRED' as const,
          evidence: []
        },
        confidence: 'INFERRED' as const,
        evidence: []
      })),
      storyboard: vi.fn(async () => ({
        screens: [],
        edges: [],
        frameworks: [],
        stats: { total_screens: 0, total_routes: 0, total_nav_edges: 0, apis_linked: 0 },
        confidence: 'INFERRED' as const,
        evidence: []
      })),
      components: vi.fn(async () => ({
        tree: [],
        flat: [],
        total_loc: 0,
        total_components: 0,
        stats: { total_components: 0, total_loc: 0, max_depth: 0 },
        confidence: 'INFERRED' as const,
        evidence: []
      })),
      state: vi.fn(async () => ({
        stores: [],
        event_flows: [],
        frameworks: [],
        stats: { total_stores: 0, total_readers: 0, total_writers: 0, total_event_flows: 0 },
        confidence: 'INFERRED' as const,
        evidence: []
      })),
      journeys: vi.fn(async () => ({
        journeys: [],
        stats: { total_journeys: 0, total_steps: 0, apis_reached: 0, tables_reached: 0 },
        confidence: 'INFERRED' as const,
        evidence: []
      })),
      designTokens: vi.fn(async () => ({
        tokens: [],
        stats: { total_tokens: 0, declared: 0, aliases: 0, cycles: 0, usages: 0 }
      })),
      ...over.screens
    },
    verify: {
      run: vi.fn(async () => emptyVerificationReport()),
      docDrift: vi.fn(async () => ({
        base_sha: null,
        head_sha: null,
        comparable: true,
        reason: null,
        items: [],
        summary: {
          missing_target: 0,
          renamed: 0,
          unindexed: 0,
          conflict: 0,
          yaml_json_key_drift: 0
        }
      })),
      ...over.verify
    },
    database: {
      annotations: vi.fn(async () => []),
      setAnnotation: vi.fn(async () => []),
      schema: vi.fn(async () => emptyDbSchema()),
      tableUsage: vi.fn(async () => ({
        table: {
          id: 'db:public.items',
          node_id: null,
          schema: 'public',
          name: 'items',
          full_name: 'public.items',
          kind: 'table' as const,
          source: 'sql' as const,
          file: null,
          line_start: null,
          line_end: null,
          description: null,
          columns: [],
          indexes: [],
          has_cascade_in: false
        },
        orm_models: [],
        readers: [],
        writers: [],
        tests: [],
        delete_impact: { cascades_to: [], blocked_by: [], nullifies: [] }
      })),
      diagnostics: vi.fn(async () => []),
      conceptual: vi.fn(async () => ({
        status: 'empty' as const,
        entities: [],
        relationships: [],
        junctions: [],
        stats: { entities: 0, relationships: 0, junctions: 0, inferred: 0 }
      })),
      dictionary: vi.fn(async () => ({ status: 'empty' as const, tables: [], stats: { tables: 0, columns: 0 } })),
      dependencyOrder: vi.fn(async () => ({
        status: 'empty' as const,
        tables: [],
        edges: [],
        ranks: [],
        create_order: [],
        drop_order: [],
        cycles: [],
        stats: { tables: 0, edges: 0, ranks: 0, cycles: 0, self_references: 0, views_skipped: 0 }
      })),
      crudMatrix: vi.fn(async (_pid: string, group?: 'file' | 'block' | 'function') => ({
        status: 'empty' as const,
        group: group ?? ('file' as const),
        tables: [],
        rows: [],
        truncated: false,
        stats: {
          tables: 0,
          tables_covered: 0,
          rows: 0,
          cells: 0,
          reads: 0,
          writes: 0,
          unclassified_writes: 0,
          test_refs_skipped: 0
        }
      })),
      accessFlows: vi.fn(async () => ({
        status: 'empty' as const,
        reason: 'no_flows' as const,
        flows: [],
        tables: [],
        truncated: false,
        stats: {
          flows_total: 0,
          flows_with_access: 0,
          tables: 0,
          tables_touched: 0,
          by_kind: { route: 0, cli: 0, event: 0, main: 0, root: 0 }
        }
      })),
      accessFlow: vi.fn(async (_pid: string, flowId: number, full?: boolean) => ({
        flow: {
          id: flowId,
          name: 'flow',
          kind: 'route' as const,
          detail: null,
          file: null,
          line: null,
          block: null,
          steps: 0,
          access_steps: 0,
          tables: [],
          reads: 0,
          writes: 0,
          criticality: 0,
          truncated: false
        },
        lifelines: [],
        messages: [],
        compact: full !== true,
        truncated: false,
        stats: { messages_total: 0, messages_shown: 0, messages_hidden: 0, lifelines_shown: 0, tables: 0, steps_total: 0, access_steps: 0 }
      })),
      dfd: vi.fn(async () => ({
        status: 'empty' as const,
        reason: 'no_flows' as const,
        level: 1 as const,
        parent: null,
        externals: [],
        processes: [],
        stores: [],
        entries: [],
        flows: [],
        stats: { flows_total: 0, flows_with_access: 0, flows_in_block: 0, processes: 0, stores: 0, externals: 0 }
      })),
      export: vi.fn(async (_pid: string, opts?: { format?: DbExportFormat; theme?: 'light' | 'dark' }) => ({
        path: '/Đồ án/xuất/demo-db-schema.html',
        format: opts?.format ?? 'html',
        bytes: 128,
        tables: 0,
        theme: opts?.theme ?? 'light',
        files: ['/Đồ án/xuất/demo-db-schema.html'],
        content: '<!DOCTYPE html>'
      })),
      ...over.database
    },
    advisor: {
      get: vi.fn(async () => emptyAdvisorReport()),
      analyze: vi.fn(async () => emptyAdvisorReport({ model_label: 'opencode / gpt-free' })),
      cancel: vi.fn(async () => {}),
      setStatus: vi.fn(async () => emptyAdvisorReport()),
      ...over.advisor
    },
    fs: { read: vi.fn(async () => ({ text: '', eol: '\n' as const, bom: false, mtimeMs: 1, version: 'initial', readOnly: false })),
      write: vi.fn(async () => ({ mtimeMs: 2, version: 'saved' })),
      listTabularTables: vi.fn(async () => []),
      inspectTabular: vi.fn(async (_pid: string, input: { path: string; format?: 'csv' | 'tsv' | 'sqlite'; table?: string }) => ({
        path: input.path,
        format: input.format ?? ('sqlite' as const),
        table: input.table ?? null,
        tables: [],
        snapshot_id: 'snap-1',
        columns: [],
        readable_columns: [],
        rows: [],
        cell_byte_lengths: [],
        byte_truncated: false,
        total_rows: 0,
        match_count: 0,
        offset: 0,
        limit: 100,
        next_page_cursor: null,
        continuation: null
      })),
      inspectArchive: vi.fn(async () => null),
      ...over.fs },
    exporter: {
      pickDir: vi.fn(async () => '/Đồ án/xuất'),
      run: vi.fn(async () => ({ files: [], truncated: false })),
      push: vi.fn(async () => ({ nodes: 0, edges: 0, truncated: false })),
      png: vi.fn(async () => null),
      reveal: vi.fn(async () => {}),
      offline: vi.fn(async (_pid: string, req?: { scope?: ExportScope; expectedRevision?: string | null }) => ({
        manifest: {
          revision: req?.expectedRevision ?? null,
          scope: req?.scope?.kind ?? 'all',
          ...(req?.scope && req.scope.kind !== 'all' ? { scope_value: req.scope.value } : {}),
          included_node_ids: [],
          included_edge_count: 0,
          excluded_node_count: 0,
          included_annotation_ids: [],
          private_marker_count: 0,
          external_network_requests: 0,
          quality_gate: {
            revision: req?.expectedRevision ?? null,
            measured_geometry: true,
            fail_closed_blocked: false,
            issues: [],
            stats: {
              source_match_pct: 100,
              simplified_edges: 0,
              hidden_nodes: 0,
              overlapping_labels: 0,
              clipped_labels: 0,
              private_marker_count: 0
            },
            fix_suggestions: []
          }
        },
        results: [],
        cancelled: false,
        destination_preserved: false
      })),
      cancel: vi.fn(async () => true),
      ...over.exporter
    } as NexGraphApi['exporter'],
    hook: {
      status: vi.fn(async () => 'off' as const),
      preview: vi.fn(async () => '# >>> nexgraph >>>'),
      install: vi.fn(async () => {}),
      uninstall: vi.fn(async () => {}),
      branch: vi.fn(async () => 'main'),
      mergeDriverStatus: vi.fn(async () => emptyMergeDriverStatus()),
      installMergeDriver: vi.fn(async (_pid: string, relPath?: string) => emptyMergeDriverStatus({
        status: 'on',
        configuredPaths: [relPath ?? 'graphify-out/graph.json'],
        driver: `'engine' merge-driver %O %A %B`
      })),
      uninstallMergeDriver: vi.fn(async () => emptyMergeDriverStatus()),
      ...over.hook
    },
    ai: { getSettings: vi.fn(async () => ({ baseUrl: '', model: '', hasKey: false })), getRuntime: vi.fn(async () => ({ runtime: 'nex' as const, nexAvailable: true, nexReady: true })), setRuntime: vi.fn(async () => {}), hasConsent: vi.fn(async () => false), grantConsent: vi.fn(async () => {}), ...over.ai },
    auth: {
      list: vi.fn(async () => []), setKey: vi.fn(async () => {}), removeKey: vi.fn(async () => {}),
      saveCustom: vi.fn(async () => {}), removeCustom: vi.fn(async () => {}), login: vi.fn(async () => {}),
      forgetRegistration: vi.fn(async () => {}), loginCancel: vi.fn(async () => {}), promptReply: vi.fn(async () => {}), logout: vi.fn(async () => {}),
      models: vi.fn(async () => []), selectModel: vi.fn(async () => {}), test: vi.fn(async () => ({ ok: true, message: '' })),
      discoverLocal: vi.fn(async () => []), connectLocal: vi.fn(async () => {}),
      onEvent: vi.fn(() => () => {}), onPrompt: vi.fn(() => () => {}), onNotice: vi.fn(() => () => {}),
      onModelsChanged: vi.fn(() => () => {}), ...over.auth
    },
    nex: {
      accounts: vi.fn(async () => ({ available: true, providers: [], selected: null })),
      authStart: vi.fn(async () => ({ kind: 'oauth' as const, integrationId: 'openai', attemptId: 'a', opened: true })),
      authStatus: vi.fn(async () => ({ status: 'pending' as const })),
      authComplete: vi.fn(async () => {}),
      authCancel: vi.fn(async () => {}), saveKey: vi.fn(async () => {}), logout: vi.fn(async () => {}),
      selectModel: vi.fn(async () => {}), ...over.nex
    },
    agent: { prompt: vi.fn(async () => {}), abort: vi.fn(async () => {}), setMode: vi.fn(async () => {}), getMode: vi.fn(async () => 'ask' as const),
      approve: vi.fn(async () => {}),
      reopenApproval: vi.fn(async () => null),
      toolPolicy: vi.fn(async () => ({
        mode: 'ask' as const,
        workspaceTrust: { trusted: false, level: 'restricted' as const, normalizedPath: '/demo', note: 'Workspace chưa tin cậy' },
        subagentEnabled: true,
        tools: [],
        sources: [],
        summary: { allow: 0, readOnly: 0, ask: 0, blocked: 0 },
        metadataOnly: true as const
      })),
      getWorkspaceTrust: vi.fn(async () => ({
        trusted: false,
        level: 'restricted' as const,
        normalizedPath: '/demo',
        source: 'default_restricted' as const
      })),
      setWorkspaceTrust: vi.fn(async (_pid: string, trusted: boolean) => ({
        trusted,
        level: trusted ? ('trusted' as const) : ('restricted' as const),
        normalizedPath: '/demo',
        source: trusted ? ('explicit_workspace' as const) : ('default_restricted' as const)
      })),
      close: vi.fn(async () => {}),
      snapshot: vi.fn(async () => emptyAgentSnapshot()), listSessions: vi.fn(async () => []),
      newSession: vi.fn(async () => emptyAgentSnapshot()),
      forkSession: vi.fn(async () => emptyAgentSnapshot()),
      previewBranch: vi.fn(async (_pid: string, req: { sessionId: string; beforeMessageId?: string; forkPolicy?: 'initial' | 'asOf' }) => ({
        sessionId: req.sessionId,
        beforeMessageId: req.beforeMessageId ?? null,
        forkPolicy: req.forkPolicy ?? ('asOf' as const),
        lastKeptMessageId: null,
        lastKeptPreview: null,
        firstDroppedMessageId: null,
        firstDroppedPreview: null,
        keptCount: 0,
        droppedCount: 0,
        missingHistoryReplay: false,
        workspaceFilesUntouched: true as const
      })),
      forkSessionWithOptions: vi.fn(async () => emptyAgentSnapshot()),
      rewindSession: vi.fn(async (_pid: string, targetMessageId: string, opts?: { sessionId?: string }) => ({
        sessionId: opts?.sessionId ?? 's1',
        targetMessageId,
        workspaceFilesModified: false as const,
        note: null
      })),
      deliveryState: vi.fn(async (_pid: string, sessionId?: string) => ({
        sessionId: sessionId ?? 's1',
        steerSupported: false,
        items: []
      })),
      enqueueDelivery: vi.fn(async (_pid: string, input: { id?: string; sessionId?: string; kind: 'send_now' | 'steer' | 'queue_next' | 'side_question'; text: string; status?: 'composing' | 'queued'; turnId?: string | null }) => ({
        id: input.id ?? 'dlv-1',
        sessionId: input.sessionId ?? 's1',
        turnId: input.turnId ?? null,
        kind: input.kind,
        status: input.status ?? ('queued' as const),
        text: input.text,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        steerSupported: false,
        autoRetryAllowed: false as const
      })),
      withdrawDelivery: vi.fn(async () => null),
      reorderDelivery: vi.fn(async () => []),
      reconcileDelivery: vi.fn(async () => ({
        acknowledged: [],
        stillUncertain: [],
        provenAbsent: [],
        autoReplayCount: 0 as const
      })),
      switchSession: vi.fn(async () => emptyAgentSnapshot()),
      renameSession: vi.fn(async () => {}), deleteSession: vi.fn(async () => {}),
      setExecution: vi.fn(async () => {}), getExecution: vi.fn(async () => ({ policy: 'review' as const, allowCommands: false })),
      projectCommands: vi.fn(async () => ({ commands: [], warnings: [] })),
      checkpoints: vi.fn(async () => []),
      rollback: vi.fn(async () => ({ restored: [], conflicts: [] })),
      previewHunkRollback: vi.fn(async (_pid: string, taskId: string) => ({
        sessionId: 's1',
        taskId,
        hunks: [],
        requiredGroups: [],
        conflicts: [],
        can_apply: true,
        preserved_preview: true as const
      })),
      rollbackHunks: vi.fn(async (_pid: string, taskId: string) => ({
        sessionId: 's1',
        taskId,
        applied_hunks: [],
        conflicted_hunks: [],
        files_not_restored: [],
        preserved_preview: false,
        eol_preserved: true as const
      })),
      editorState: vi.fn(async () => {}),
      previewContext: vi.fn(async (_pid: string, items: AgentContextItem[]) => {
        const viewWithOver20 = items.find((item) => item.kind === 'view' && (item.entityIds?.length ?? 0) > 20)
        const totalSelected = viewWithOver20?.kind === 'view' ? (viewWithOver20.entityIds?.length ?? 0) : 0
        const summaryConfirmed = viewWithOver20?.kind === 'view' ? viewWithOver20.summaryConfirmed === true : false
        return {
          items,
          allowed: items.map((item) => ({
            kind: item.kind,
            reference: item.kind === 'view' ? `view:${item.viewId}` : item.kind,
            label: item.kind === 'view' ? item.title : item.kind,
            ...(item.kind === 'view' && item.entityIds ? { entityIds: item.entityIds } : {})
          })),
          excluded: [],
          truncated: false,
          characters: JSON.stringify(items).length,
          requiresSummaryConfirmation: Boolean(viewWithOver20 && !summaryConfirmed),
          summaryGate: viewWithOver20
            ? {
                totalSelected,
                includedCount: totalSelected,
                droppedExcludedCount: 0,
                requiresSummaryConfirmation: !summaryConfirmed,
                summaryMode: summaryConfirmed,
                maxEntityIds: 20
              }
            : null
        }
      }),
      verifyCitationClick: vi.fn(async () => ({ ok: true as const })),
      readArtifact: vi.fn(async (projectId: string, sessionId: string, artifactId: string, offset = 0) => ({
        artifactId,
        projectId,
        sessionId,
        offset,
        length: 0,
        totalBytes: 0,
        text: '',
        hasMore: false,
        nextOffset: null,
        expiresAt: Date.now() + 60_000
      })),
      sessionActivity: vi.fn(async (_projectId: string, sessionId?: string) => ({
        sessionId: sessionId ?? null,
        turns: [],
        stats: { toolCalls: 0, complete: 0, interrupted: 0, failed: 0, running: 0 },
        seenEventKeys: []
      })),
      simulateContextBudget: vi.fn(async () => ({
        budget: null,
        totalTokens: 0,
        measuredTokens: 0,
        estimatedTokens: 0,
        dedupedTokens: 0,
        dedupedCount: 0,
        truncated: false,
        excludedFiles: [],
        layers: [],
        simulation: true
      })),
      runtimeCapabilities: vi.fn(async () => ({
        runtime: 'nex' as const,
        runtime_version: '2.6.7',
        db_backup_path: null,
        thread_model_isolation: true,
        provider: null,
        model: null,
        capabilities: [],
        tool_access: { read_only: true, allowed_tools: ['nexgraph_*'], network_allowed: false },
        checked_at: 1_700_000_000_000,
        changes_since_last: []
      })),
      usageDetails: vi.fn(async (_pid: string, sessionId?: string) => ({
        sessionId: sessionId ?? 's1',
        total: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null },
        turns: [],
        seenEventIds: [],
        mostExpensiveTurnId: null
      })),
      previewCompaction: vi.fn(async (_pid: string, opts?: { sessionId?: string }) => ({
        sessionId: opts?.sessionId ?? 's1',
        status: 'idle' as const,
        goalSummary: '',
        remainingTasks: [],
        retainedMessageCount: 0,
        droppedMessageCount: 0,
        sharedAnchors: [],
        revokedSourcesExcluded: [],
        recheckAnchors: [],
        copyBasedSafe: true as const
      })),
      executeCompaction: vi.fn(async (_pid: string, opts?: { sessionId?: string }) => ({
        sessionId: opts?.sessionId ?? 's1',
        status: 'completed' as const,
        goalSummary: '',
        remainingTasks: [],
        retainedMessageCount: 0,
        droppedMessageCount: 0,
        sharedAnchors: [],
        revokedSourcesExcluded: [],
        recheckAnchors: [],
        copyBasedSafe: true as const,
        compacted: true
      })),
      submitForm: vi.fn(async () => ({ ok: true, approval_granting: false as const })),
      cancelForm: vi.fn(async () => ({ ok: true, approval_granting: false as const })),
      listBackgroundTasks: vi.fn(async (_pid: string, sessionId?: string) => ({
        session_id: sessionId ?? 's1',
        max_depth: 2,
        max_children: 3,
        subagent_enabled: true,
        roots: []
      })),
      unfollowTask: vi.fn(async (_pid: string, _taskId: string, sessionId?: string) => ({
        session_id: sessionId ?? 's1',
        max_depth: 2,
        max_children: 3,
        subagent_enabled: true,
        roots: []
      })),
      cancelTaskTree: vi.fn(async (_pid: string, _taskId: string, sessionId?: string) => ({
        session_id: sessionId ?? 's1',
        max_depth: 2,
        max_children: 3,
        subagent_enabled: true,
        roots: []
      })),
      voiceStatus: vi.fn(async () => ({
        available: false,
        status: 'model_missing' as const,
        modelId: 'small',
        local_only: true as const
      })),
      voiceTranscribe: vi.fn(async (pid: string, input: { captureId: string; sessionId?: string | null; modelId?: string }) => ({
        capture_id: input.captureId,
        project_id: pid,
        session_id: input.sessionId ?? null,
        status: 'draft_ready' as const,
        transcript: '',
        model_id: input.modelId ?? 'small',
        local_only: true as const,
        temp_file_cleaned: true as const,
        auto_sent: false as const,
        logged_draft: false as const
      })),
      voiceCancelTranscribe: vi.fn(async () => ({ cancelled: true })),
      voiceCleanupProject: vi.fn(async () => ({ cleaned: 0 })),
      toolCatalog: vi.fn(async () => ({
        mention: '@tools.catalog' as const,
        mode: 'ask' as const,
        allowCommands: false,
        subagentEnabled: true,
        counts: { total: 1, read_only: 1, write_gated: 0, disabled: 0, loaded: 1 },
        groups: ['graph' as const],
        tools: [],
        metadataOnly: true as const
      })),
      queryStudioList: vi.fn(async () => []),
      queryStudioSave: vi.fn(async (_pid: string, input: { id?: string; name: string; description?: string; projectId?: string; steps: import('@nexgraph/contracts/m5-extensions').BatchQueryStep[] }) => ({
        id: input.id ?? 'qt-1',
        version: 1,
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        steps: input.steps,
        readOnly: true as const,
        createdAt: 1,
        updatedAt: 1
      })),
      queryStudioDelete: vi.fn(async () => ({ deleted: true })),
      onEvent: vi.fn((cb: (pid: string, e: AgentEvent) => void) => { agentHandlers.add(cb); return () => agentHandlers.delete(cb) }),
      onFormEvent: vi.fn((cb: (pid: string, req: AgentFormRequest | null, error?: string | null) => void) => { formHandlers.add(cb); return () => formHandlers.delete(cb) }),
      ...over.agent },
    mcp: { config: vi.fn(async () => ({ stdio: '{}' })), globalConfig: vi.fn(async () => ({ stdio: '{}' })), plan: vi.fn(), apply: vi.fn(), planRemove: vi.fn(), remove: vi.fn(), startHttp: vi.fn(async () => ({ url: 'http://127.0.0.1:1/mcp', key: 'k' })),
      stopHttp: vi.fn(async () => {}), httpStatus: vi.fn(async () => null), ...over.mcp },
    integrations: { detectAgents: vi.fn(async () => []), ...over.integrations },
    semanticSearch: {
      status: vi.fn(async (_pid: string) => emptySemanticSearchStatus()),
      configure: vi.fn(async (_pid: string, enabled: boolean, weight?: number) => emptySemanticSearchStatus({ enabled, weight: weight ?? 1 })),
      startIndex: vi.fn(async (_pid: string) => emptySemanticSearchStatus({ enabled: true })),
      cancelIndex: vi.fn(async (_pid: string) => emptySemanticSearchStatus()),
      startDownload: vi.fn(async (_pid: string) => emptySemanticSearchStatus()),
      cancelDownload: vi.fn(async (_pid: string) => emptySemanticSearchStatus()),
      health: vi.fn(async () => ({ status: 'ok', verified: 0, unverified: 0, orphaned: 0, incompatible_encoder: 0 })),
      chunks: vi.fn(async () => ({
        chunks: [],
        items: [],
        total: 0,
        model: null,
        unfolded_name: null,
        encoder_version: null,
        dim: null,
        schema_version: null,
        unverified_count: 0,
        orphaned_count: 0,
        incompatible_count: 0
      })),
      ...(over.graph?.search ? {} : {
        explore: vi.fn(async () => ({
          items: [],
          cursor: null,
          next_cursor: null,
          has_more: false,
          skipped_count: 0,
          stale_index_required: false
        }))
      }),
      query: vi.fn(async () => ({
        items: [],
        cursor: null,
        next_cursor: null,
        has_more: false,
        skipped_count: 0,
        stale_index_required: false
      })),
      listSlices: vi.fn(async () => []),
      saveSlice: vi.fn(async (pid: string, input: { id?: string; query: string; mode: 'keyword' | 'semantic' | 'hybrid'; scope: string; index_fingerprint: string; compact_tree?: boolean }) => ({
        id: input.id ?? 'slice-1',
        project_id: pid,
        query: input.query,
        mode: input.mode,
        scope: input.scope,
        index_fingerprint: input.index_fingerprint,
        cursor: null,
        compact_tree: input.compact_tree ?? false,
        created_at: 1_700_000_000_000
      })),
      deleteSlice: vi.fn(async () => {}),
      onChanged: vi.fn(() => () => {}),
      ...over.semanticSearch
    },
    lsp: {
      onDiagnostics: vi.fn(() => () => {}),
      close: vi.fn(async () => {}),
      open: vi.fn(async () => {}),
      unifiedDiagnostics: vi.fn(async () => ({
        scope: 'project',
        revision: null,
        items: [],
        counts_by_origin: {},
        counts_by_severity: { error: 0, warning: 0, info: 0, hint: 0 },
        adapter_limitations: [],
        truncated: false
      })),
      evaluateRules: vi.fn(async () => ({
        mode: 'rules' as const,
        rules_evaluated: 0,
        rules_failed: 0,
        files_scanned: 0,
        findings: [],
        exempted_findings: [],
        rule_errors: [],
        test_outcomes: [],
        truncated: false,
        elapsed_s: 0
      })),
      ...over.lsp
    } as NexGraphApi['lsp'],
    watch: { start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
      status: vi.fn(async () => ({ watching: true, paused: false })),
      setPaused: vi.fn(async (_pid: string, paused: boolean) => ({ watching: !paused, paused })),
      onError: vi.fn((cb: (failure: { projectId: string; message: string }) => void) => { watchHandlers.add(cb); return () => watchHandlers.delete(cb) }),
      onRecovered: vi.fn((cb: (projectId: string) => void) => { watchRecoveredHandlers.add(cb); return () => watchRecoveredHandlers.delete(cb) }),
      ...over.watch },
    sources: { clone: vi.fn(async () => ({ jobId: 'c1' })), list: vi.fn(async () => []), add: vi.fn(async () => ({ jobId: 's1' })),
      remove: vi.fn(async () => {}),
      contributions: vi.fn(async () => ({
        source_name: '',
        content_hash: null,
        independent_sources: 0,
        holder_names: [],
        contributions: [],
        untrusted_warnings: []
      })),
      previewRemove: vi.fn(async () => ({
        source_id: '',
        source_name: '',
        content_hash: null,
        identical_copies: [],
        holder_after_removal: null,
        exclusive_targets: [],
        shared_targets: [],
        removed_links_count: 0,
        independent_sources_before: 0,
        independent_sources_after: 0,
        untrusted_warnings: []
      })),
      ...over.sources },
    indexSources: { hasDsn: vi.fn(async () => false), saveDsn: vi.fn(async () => {}), pickFile: vi.fn(async () => null), remembered: vi.fn(async () => null), ...over.indexSources },
    memory: {
      recall: vi.fn(async (): Promise<MemoryRecall> => ({ memories: [] })),
      add: vi.fn(async (): Promise<MemoryAddResult> => ({ id: 1, created: true, trang_thai: 'hieu_luc' })),
      remember: vi.fn(async (): Promise<MemoryAddResult> => ({ id: 1, created: true, trang_thai: 'hieu_luc' })),
      update: vi.fn(async (_pid: string, id: number): Promise<MemoryItem> => ({
        id,
        kind: 'decision',
        text: 'updated',
        node_ids: [],
        missing_node_ids: [],
        outcome: null,
        created_at: 1_700_000_000,
        source: 'nguoi_dung',
        trang_thai: 'hieu_luc',
        needs_review: false
      })),
      remove: vi.fn(async (_pid: string, id: number): Promise<MemoryDeleteResult> => ({ deleted: true, id, trang_thai: 'het_hieu_luc' })),
      rate: vi.fn(async () => ({ id: 1, node_ids: [] })),
      lessons: vi.fn(async () => ({ total: 0, min_corroboration: 2, counts: { useful: 0, dead_end: 0, corrected: 0, unmarked: 0 },
        preferred: [], tentative: [], contested: [], dead_ends: [], corrections: [], labels: {} })),
      recallBiTemporal: vi.fn(async (): Promise<MemoryRecall> => ({ memories: [] })),
      ...(over.memory?.recall && !over.memory?.annotationsList
        ? {}
        : { annotationsList: vi.fn(async () => []) }),
      annotationsCreate: vi.fn(async (pid: string, input: { rel_path: string; line: number; node_id?: string | null; body: string; shared?: boolean; author?: 'user' | 'nex_pinned' }) => ({
        id: 'ann-1',
        project_id: pid,
        rel_path: input.rel_path,
        line: input.line,
        node_id: input.node_id ?? null,
        content_digest: '0'.repeat(64),
        body: input.body,
        shared: input.shared === true,
        rebind_status: 'bound' as const,
        author: input.author ?? ('user' as const),
        created_at: 1_700_000_000,
        updated_at: 1_700_000_000
      })),
      annotationsUpdate: vi.fn(async (pid: string, annotationId: string, patch: { body?: string; shared?: boolean; line?: number; node_id?: string | null }) => ({
        id: annotationId,
        project_id: pid,
        rel_path: 'src/app.ts',
        line: patch.line ?? 1,
        node_id: patch.node_id ?? null,
        content_digest: '0'.repeat(64),
        body: patch.body ?? '',
        shared: patch.shared === true,
        rebind_status: 'bound' as const,
        author: 'user' as const,
        created_at: 1_700_000_000,
        updated_at: 1_700_000_000
      })),
      annotationsDelete: vi.fn(async (_pid: string, annotationId: string) => ({ deleted: true, id: annotationId })),
      annotationsRebind: vi.fn(async (pid: string, input: { annotationId: string; targetLine?: number; targetNodeId?: string | null }) => ({
        id: input.annotationId,
        project_id: pid,
        rel_path: 'src/app.ts',
        line: input.targetLine ?? 1,
        node_id: input.targetNodeId ?? null,
        content_digest: '0'.repeat(64),
        body: '',
        shared: false,
        rebind_status: 'bound' as const,
        author: 'user' as const,
        created_at: 1_700_000_000,
        updated_at: 1_700_000_000
      })),
      annotationsRebindAll: vi.fn(async () => ({ annotations: [], updated: 0 })),
      ...over.memory
    } as NexGraphApi['memory'],
    ...(over.debug ? {
      debug: {
        adapterStatus: vi.fn(async () => ({ node: false, python: false })),
        installAdapter: vi.fn(async () => {}),
        start: vi.fn(async () => {}),
        configs: vi.fn(async () => []),
        configFile: vi.fn(async () => '.vscode/launch.json'),
        startConfig: vi.fn(async () => {}),
        attach: vi.fn(async () => {}),
        setBreakpoints: vi.fn(async () => {}),
        step: vi.fn(async () => {}),
        pause: vi.fn(async () => {}),
        restart: vi.fn(async () => {}),
        evaluate: vi.fn(async () => ({ result: '', variablesReference: 0 })),
        stackTrace: vi.fn(async () => []),
        scopes: vi.fn(async () => []),
        variables: vi.fn(async () => []),
        modules: vi.fn(async () => []),
        loadedSources: vi.fn(async () => []),
        stop: vi.fn(async () => {}),
        runtimeTracePick: vi.fn(async () => null),
        runtimeTracePreview: vi.fn(async () => ({
          format: 'nexgraph_json' as const,
          signal_type: 'call_count' as const,
          source_fingerprint: '0'.repeat(64),
          commit_sha: null,
          observation_count: 0,
          matched_nodes: 0,
          skipped_items: [],
          sample_observations: []
        })),
        runtimeTraceImport: vi.fn(async (_pid: string, req: { run_id: string }) => ({
          run: {
            run_id: req.run_id,
            format: 'nexgraph_json' as const,
            signal_type: 'call_count' as const,
            source_fingerprint: '0'.repeat(64),
            commit_sha: null,
            imported_at: 1_700_000_000,
            observation_count: 0
          },
          observations_recorded: 0,
          edges_added: 0,
          skipped_count: 0,
          skipped_items: []
        })),
        runtimeTraceRuns: vi.fn(async () => []),
        runtimeTraceDelete: vi.fn(async (_pid: string, runId: string) => ({
          run_id: runId,
          deleted: true,
          observations_removed: 0
        })),
        runtimeDiff: vi.fn(async () => ({
          run_ids: [],
          graph_revision: null,
          items: [],
          counts: { matched: 0, runtime_only: 0, static_unobserved: 0, stale_revision: 0, coverage_only: 0 },
          adapters: []
        })),
        tracebackInvestigate: vi.fn(async () => ({
          raw_truncated: false,
          separator_truncated: false,
          frames: [],
          linked_flows: [],
          linked_diagnostics: [],
          suggested_checks: [],
          stale: false,
          revision: null
        })),
        captureSnapshot: vi.fn(async (pid: string) => ({
          mention: '@debug.snapshot' as const,
          readOnly: true as const,
          evaluate_invoked: 0 as const,
          generation: {
            project_id: pid,
            session_id: 'dbg-1',
            generation: 0,
            thread_id: 0,
            frame_id: 0,
            frame_name: '',
            source_path: null,
            line: null
          },
          variables: [],
          shared_names: [],
          invalidated: true
        })),
        onEvent: vi.fn(() => () => {}),
        ...over.debug
      }
    } : {}),
    globalGraph: { list: vi.fn(async () => []), add: vi.fn(async () => ({ jobId: 'g1' })), remove: vi.fn(async () => {}),
      search: vi.fn(async () => []), graph: vi.fn(async () => ({ projects: [], nodes: [], edges: [], truncated: false, skipped: [] })),
      export: vi.fn(async () => null),
      contracts: vi.fn(async () => ({
        active_project_ids: [],
        items: [],
        next_cursor: null,
        has_more: false,
        total: 0
      })),
      contractDetail: vi.fn(async () => null),
      ...over.globalGraph },
    prs: {
      status: vi.fn(async () => ({ available: false, reason: 'gh_missing' as const, repo: null, default_branch: null })),
      list: vi.fn(),
      detail: vi.fn(),
      triage: vi.fn(async () => ({
        repo: 'acme/demo',
        base: 'main',
        availability: { available: true, reason: null, repo: 'acme/demo', default_branch: 'main' },
        local_diff_available: false,
        items: [],
        conflict_matrix: []
      })),
      ...(over.prs?.detail && !over.prs?.impact
        ? {}
        : {
            impact: over.prs?.impact ?? vi.fn(async (_pid: string, prNumber: number) => ({
              pr: {
                number: prNumber,
                title: `PR #${prNumber}`,
                branch: 'feat',
                base: 'main',
                author: 'dev',
                draft: false,
                review: null,
                ci: 'SUCCESS',
                updated_at: '2026-12-01T00:00:00Z',
                days_old: 1,
                status: 'READY' as const,
                url: null,
                files: [],
                nodes_affected: 0
              },
              changed_files: [],
              changed_nodes: [],
              impacted: [],
              tests: [],
              test_gaps: [],
              stale_docs: [],
              unreferenced: [],
              test_selection: { files: [], commands: [], run_all: false, reasons: [] },
              cross_repo: null,
              comment: '',
              truncated: false,
              risk_breakdown: [],
              unmeasured_factors: []
            }))
          }),
      diffTour: vi.fn(async (_pid: string, prNumberOrOpts?: unknown) => ({
        pr_number: typeof prNumberOrOpts === 'number' ? prNumberOrOpts : null,
        repo_key: 'acme/demo',
        base_sha: '0'.repeat(40),
        head_sha: '1'.repeat(40),
        hunks: [],
        read_count: 0,
        total_count: 0
      })),
      markHunkRead: vi.fn(async (pid: string, input: { repo_key: string; base_sha: string; head_sha: string; file_path: string; hunk_digest: string; read: boolean }) => ({
        project_id: pid,
        repo_key: input.repo_key,
        base_sha: input.base_sha,
        head_sha: input.head_sha,
        file_path: input.file_path,
        hunk_digest: input.hunk_digest,
        read: input.read,
        read_at: input.read ? 1_700_000_000_000 : null
      })),
      ...over.prs
    },
    semantic: { getSettings: vi.fn(async () => ({ enabled: false, transport: null, model: null })), setSettings: vi.fn(async (_pid: string, s: { enabled: boolean; transport: 'app' | 'direct' | null }) => ({ ...s, model: s.enabled ? 'openai / gpt-test' : null })),
      estimate: vi.fn(async () => ({ files: ['README.md'], chunks: 1, cached_chunks: 0, input_tokens: 1200, output_tokens: 300, model: 'openai / gpt-test' })),
      start: vi.fn(async () => ({ jobId: 'sem1' })), usage: vi.fn(async () => null), cancel: vi.fn(async () => {}),
      narrative: vi.fn(async () => ({ target: 'overview_narrative', lang: 'vi', commit_sha: null, cached: false, text: '', sections: [], labels: {}, citations: [], evidence_ratio: { verified: 0, total: 0 } })),
      getModelRouting: vi.fn(async () => ({ chatModel: null, backgroundModel: null, ollamaWarning: null })),
      setModelRouting: vi.fn(async (c: { chatModel: string | null; backgroundModel: string | null }) => ({ ...c, ollamaWarning: null })),
      ...over.semantic },
    ...(over.git ? {
      git: {
        archDelta: vi.fn(async () => emptyArchDelta()),
        hotspots: vi.fn(async () => ({
          has_git: false,
          head_sha: null,
          branch: null,
          commits: [],
          hotspots: [],
          bus_factor: [],
          change_coupling: [],
          snapshots: [],
          rewind_timeline: [],
          stats: {
            total_commits: 0,
            total_authors: 0,
            total_files: 0,
            hotspot_count: 0,
            at_risk_areas: 0,
            coupling_pairs: 0,
            snapshots_count: 0
          },
          confidence: 'EXTRACTED' as const,
          evidence: []
        })),
        cochangePartners: vi.fn(async () => ({
          status: 'ok',
          reason: null,
          pairs: [],
          missing_partners: [],
          coupling_max: null,
          commits: []
        })),
        ...over.git
      } as NexGraphApi['git']
    } : {})
  }
  ;(window as unknown as { nexgraph: unknown }).nexgraph = api
  return { api, emit: (e: EngineEvent) => handlers.forEach((h) => h(e)), emitAgent: (pid: string, e: AgentEvent) => agentHandlers.forEach((h) => h(pid, e)),
    emitFormEvent: (pid: string, req: AgentFormRequest | null, error?: string | null) => formHandlers.forEach((h) => h(pid, req, error ?? null)),
    emitWatchError: (failure: { projectId: string; message: string }) => watchHandlers.forEach((handler) => handler(failure)),
    emitWatchRecovered: (projectId: string) => watchRecoveredHandlers.forEach((handler) => handler(projectId)),
    emitGraphPageShortcut: (shortcut: GraphPageShortcutEvent) => graphPageShortcutHandlers.forEach((handler) => handler(shortcut)) }
}

export const progress = (state: JobState, done: number, total: number, extra: Partial<Job> = {}): Extract<EngineEvent, { type: 'job_progress' }> =>
  ({ type: 'job_progress', job_id: 'j1', project_id: 'p1', state, files_done: done, files_total: total, message: null, ...extra })

/** Thu hẹp giá trị khác null/undefined trong test thay cho toán tử `!`. */
export function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`)
  return value
}
