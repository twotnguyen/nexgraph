import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { AppMenuAction, NexGraphApi } from '@nexgraph/contracts/api'
import type { GraphPageShortcutEvent } from '@nexgraph/contracts/graph-pages'
import type { EngineStatus } from '@nexgraph/contracts/engine-status'
import type { UpdateState } from '@nexgraph/contracts/update-types'
import type { EngineEvent } from '@nexgraph/contracts/graph-types'
import type { AgentEvent, AuthEventView, AuthPromptView } from '@nexgraph/contracts/agent-types'
import type { AgentFormRequest } from '@nexgraph/contracts/m5-extensions'

type IpcResult<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } }

function makeEngineError(code: string, message: string): Error {
  return Object.assign(Object.create(Error.prototype) as Error, { name: 'EngineError', code, message })
}

async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  const r = (await ipcRenderer.invoke(channel, ...args)) as IpcResult<T>
  // Giữ prototype Error để `instanceof Error` đúng, đồng thời giữ các thuộc tính own (name/code/message)
  // vì contextBridge chỉ chuyển message của Error thật và làm mất thuộc tính tuỳ biến.
  if (!r.ok) throw makeEngineError(r.error.code, r.error.message)
  return r.data
}

function subscribe<T>(channel: string, cb: (v: T) => void): () => void {
  const listener = (_e: unknown, v: T): void => cb(v)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: NexGraphApi = {
  engine: {
    status: () => call('engine:status'),
    restart: () => call('engine:restart'),
    tools: () => call('engine:tools'),
    onStatus: (cb) => subscribe<EngineStatus>('engine:status-changed', cb)
  },
  project: {
    pickFolder: () => call('project:pick-folder'),
    open: (path) => call('project:open', path),
    pathForFile: (file) => (file instanceof File ? webUtils.getPathForFile(file) : ''),
    openDropped: (file) => {
      if (!(file instanceof File)) {
        return Promise.reject(makeEngineError('bad_param', 'Đường dẫn thư mục dự án không hợp lệ.'))
      }
      const droppedPath = webUtils.getPathForFile(file)
      if (!droppedPath) {
        return Promise.reject(makeEngineError('bad_param', 'Không đọc được đường dẫn thư mục được kéo thả.'))
      }
      return call('project:open-dropped', droppedPath)
    },
    list: () => call('project:list'),
    remove: (pid) => call('project:remove', pid)
  },
  file: { pickOpen: (projectId) => call('file:pick-open', projectId) },
  window: {
    openNew: () => call('window:open-new'),
    // Khớp `usesCustomTitlebar` ở main/app/titlebar.ts.
    customTitlebar: process.platform !== 'darwin',
    setTitlebarColors: (colors) => call('window:titlebar-colors', colors),
    toggleFullscreen: () => call('window:toggle-fullscreen'),
    zoom: (action) => call('window:zoom', action)
  },
  menu: {
    onAction: (cb) => subscribe<AppMenuAction>('app-menu:action', cb),
    setLocale: (locale) => call('app-menu:set-locale', locale),
    popup: (at) => call('app-menu:popup', at),
    syncAccelerators: (accelerators) => call('app-menu:sync-accelerators', accelerators)
  },
  licenses: { read: () => call('licenses:read') },
  app: { version: () => call('app:version') },
  update: {
    getState: () => call('update:state'),
    check: () => call('update:check'),
    download: () => call('update:download'),
    installAndRestart: () => call('update:install'),
    openReleasePage: () => call('update:open-release'),
    dismiss: () => call('update:dismiss'),
    onState: (cb) => subscribe<UpdateState>('update:state-changed', cb)
  },
  index: {
    scan: (projectId, opts) => call('index:scan', projectId, opts),
    start: (projectId, opts) => call('index:start', projectId, opts),
    options: (projectId) => call('index:options', projectId),
    status: (jobId) => call('index:status', jobId),
    cancel: (jobId) => call('index:cancel', jobId),
    refresh: (projectId) => call('index:refresh', projectId),
    readGraphifyRc: (projectId) => call('index:read-rc', projectId),
    writeGraphifyRc: (projectId, config) => call('index:write-rc', projectId, config),
    listWhisperModels: () => call('index:whisper-models'),
    downloadWhisperModel: (model) => call('index:download-whisper-model', model),
    onEvent: (cb) => subscribe<EngineEvent>('engine:event', cb)
  },
  graph: {
    stats: (pid, opts) => call('graph:stats', pid, opts),
    neighbors: (pid, q) => call('graph:neighbors', pid, q),
    node: (pid, id, opts) => call('graph:node', pid, id, opts),
    implementations: (pid, opts) => call('graph:implementations', pid, opts),
    scip: (pid) => call('graph:scip', pid),
    code: (pid, file, start, end) => call('graph:code', pid, file, start, end),
    search: (pid, q, opts) => call('graph:search', pid, q, opts),
    callers: (pid, opts) => call('graph:callers', pid, opts),
    architecture: (pid, parent) => call('graph:architecture', pid, parent),
    community: (pid, cid, opts) => call('graph:community', pid, cid, opts),
    archEvidence: (pid, from, to, limit) => call('graph:arch-evidence', pid, from, to, limit),
    archPattern: (pid, lang) => call('graph:arch-pattern', pid, lang),
    changes: (pid, opts) => call('graph:changes', pid, opts),
    report: (pid, lang) => call('graph:report', pid, lang),
    explain: (pid, nodeId, opts) => call('graph:explain', pid, nodeId, opts),
    section: (pid, nodeId, opts) => call('graph:section', pid, nodeId, opts),
    paths: (pid, nodeIds, opts) => call('graph:paths', pid, nodeIds, opts),
    impactOf: (pid, nodeId, opts) => call('graph:impact-of', pid, nodeId, opts),
    affected: (pid, opts) => call('graph:affected', pid, opts),
    testsFor: (pid, nodeId, opts) => call('graph:tests-for', pid, nodeId, opts),
    ask: (pid, question, opts) => call('graph:ask', pid, question, opts),
    recluster: (pid) => call('graph:recluster', pid),
    flows: (pid, opts) => call('graph:flows', pid, opts),
    flow: (pid, flowId, opts) => call('graph:flow', pid, flowId, opts),
    flowMotifs: (pid, opts) => call('graph:flow-motifs', pid, opts),
    trace: (pid, opts) => call('graph:trace', pid, opts),
    semanticTwin: (pid, opts) => call('graph:semantic-twin', pid, opts),
    symbolProfile: (pid, opts) => call('graph:symbol-profile', pid, opts),
    fileOutline: (pid, path, opts) => call('graph:file-outline', pid, path, opts),
    fileGrep: (pid, opts) => call('graph:file-grep', pid, opts),
    tour: (pid, lang) => call('graph:tour', pid, lang),
    locate: (pid, file, line) => call('graph:locate', pid, file, line),
    context: (pid, q, budget, opts) => call('graph:context', pid, q, budget, opts),
    map: (pid, opts) => call('graph:map', pid, opts),
    cycles: (pid, opts) => call('graph:cycles', pid, opts),
    topoOrder: (pid, order, limit, opts) => call('graph:topo-order', pid, order, limit, opts),
    edgeEvidence: (pid, opts) => call('graph:edge-evidence', pid, opts),
    evidence: (pid, opts) => call('graph:evidence', pid, opts),
    astSearch: (pid, pattern, opts) => call('graph:ast-search', pid, pattern, opts),
    roleMetrics: (pid, opts) => call('graph:arch-metrics', pid, opts),
    archMetrics: (pid, opts) => call('graph:arch-metrics', pid, opts),
    simulateHideNodes: (pid, opts) => call('graph:simulate-hide', pid, opts),
    coupling: (pid, opts) => call('graph:coupling', pid, opts),
    hyperedges: (pid, opts) => call('graph:hyperedges', pid, opts),
    archMetricsCancel: (pid, kind) => call('graph:arch-metrics-cancel', pid, kind),
    archStory: (pid, opts) => call('graph:arch-story', pid, opts),
    taintTrace: (pid, opts) => call('graph:taint-trace', pid, opts),
    taintSlice: (pid, opts) => call('graph:taint-slice', pid, opts),
    taintSimulate: (pid, opts) => call('graph:taint-simulate', pid, opts),
    getArchRules: (pid, ruleId) => call('graph:arch-rules:get', pid, ruleId),
    saveArchRules: (pid, ruleSet) => call('graph:arch-rules:save', pid, ruleSet),
    checkArchRules: (pid, opts) => call('graph:arch-rules:check', pid, opts),
    getArchBaseline: (pid, opts) => call('graph:arch-baseline:get', pid, opts),
    saveArchBaseline: (pid, baseline) => call('graph:arch-baseline:save', pid, baseline),
    batchQuery: (pid, request) => call('graph:batch-query', pid, request)
  },
  report: {
    health: (pid) => call('report:health', pid),
    deadCode: (pid, opts) => call('report:dead-code', pid, opts),
    pins: (pid) => call('report:pins', pid),
    pin: (pid, input) => call('report:pin', pid, input),
    unpin: (pid, pinId) => call('report:unpin', pid, pinId),
    exportBundle: (pid, format, opts) => call('report:export-bundle', pid, format, opts)
  },
  history: {
    get: (pid, opts) => call('history:get', pid, opts)
  },
  study: {
    get: (pid, lang) => call('study:get', pid, lang),
    updateProgress: (pid, input) => call('study:update-progress', pid, input),
    listTrails: (pid, opts) => call('study:trails', pid, opts),
    saveTrail: (pid, trail) => call('study:save-trail', pid, trail),
    deleteTrail: (pid, trailId) => call('study:delete-trail', pid, trailId),
    resolveTrailStep: (pid, trailId, stepIndex, nodeId) => call('study:resolve-trail-step', pid, trailId, stepIndex, nodeId),
    rebindTrail: (pid, trailId) => call('study:rebind-trail', pid, trailId),
    gradeChallenge: (pid, challengeId, submittedNodeId, opts) => call('study:grade-challenge', pid, challengeId, submittedNodeId, opts),
    listInvestigations: (pid) => call('study:investigations', pid),
    saveInvestigation: (pid, input) => call('study:save-investigation', pid, input),
    deleteInvestigation: (pid, investigationId) => call('study:delete-investigation', pid, investigationId)
  },
  arch: {
    delta: (pid, opts) => call('arch:delta', pid, opts),
    patternCompare: (pid, lang) => call('arch:pattern-compare', pid, lang),
    coupling: (pid, opts) => call('graph:coupling', pid, opts),
    story: (pid, opts) => call('graph:arch-story', pid, opts)
  },
  c4: {
    get: (pid, levelOrOpts, lang) => call('c4:get', pid, levelOrOpts, lang)
  },
  stack: {
    get: (pid, langOrOpts) => call('stack:get', pid, langOrOpts),
    releaseManifest: (pid, opts) =>
      call<{ release_manifest?: import('@nexgraph/contracts/m5-extensions').ReleaseManifestPayload | null }>(
        'stack:get',
        pid,
        { lang: opts?.lang ?? 'vi', sections: ['release_manifest'] }
      ).then((res) => res?.release_manifest ?? null),
    inspectArchive: (pid, relPath) => call('files:inspect-archive', pid, relPath)
  },
  infra: {
    get: (pid, langOrOpts) => call('infra:get', pid, langOrOpts),
    releaseManifest: (pid, opts) =>
      call<{ release_manifest?: import('@nexgraph/contracts/m5-extensions').ReleaseManifestPayload | null }>(
        'stack:get',
        pid,
        { lang: opts?.lang ?? 'vi', sections: ['release_manifest'] }
      ).then((res) => res?.release_manifest ?? null)
  },
  screens: {
    bundle: (pid, lang) => call('screens:bundle', pid, lang),
    storyboard: (pid, lang) => call('screens:storyboard', pid, lang),
    components: (pid, lang) => call('screens:components', pid, lang),
    state: (pid, lang) => call('screens:state', pid, lang),
    journeys: (pid, lang) => call('screens:journeys', pid, lang),
    designTokens: (pid, opts) => {
      const normalized =
        typeof opts === 'string'
          ? { lang: opts, sections: ['design_tokens'] }
          : { ...(opts ?? {}), sections: opts?.sections ?? ['design_tokens'] }
      return call<{ design_tokens?: import('@nexgraph/contracts/m5-extensions').DesignTokensPayload | null }>(
        'screens:storyboard',
        pid,
        normalized
      ).then((res) => res?.design_tokens ?? null)
    }
  },
  verify: {
    run: (pid, opts) => call('verify:run', pid, opts),
    docDrift: (pid, opts) => call('verify:doc-drift', pid, opts)
  },
  graphPages: {
    status: (pid) => call('graph-pages:status', pid),
    pinDiagram: (pid, req) => call('graph-pages:pin-diagram', pid, req),
    validateDiagram: (pid, input) => call('graph-pages:validate-diagram', pid, input),
    localWiki: (pid, opts) => call('graph-pages:local-wiki', pid, opts),
    diagramIr: (pid, req) => call('graph-pages:diagram-ir', pid, req),
    diagramPlan: (pid, req) => call('graph-pages:diagram-plan', pid, req),
    diagramDiff: (pid, req) => call('graph-pages:diagram-diff', pid, req),
    saveDirectEditDraft: (pid, diagramId, patch) => call('graph-pages:diagram-draft-save', pid, diagramId, patch),
    loadDirectEditDraft: (pid, diagramId) => call('graph-pages:diagram-draft-load', pid, diagramId),
    clearDirectEditDraft: (pid, diagramId) => call('graph-pages:diagram-draft-clear', pid, diagramId),
    story: (pid, opts) => call('graph-pages:story', pid, opts),
    onNodeSelected: (cb) => subscribe('graph-pages:node-selected', cb),
    onShortcut: (cb) => subscribe<GraphPageShortcutEvent>('graph-pages:shortcut', cb)
  },
  workspace: {
    tabPrefs: (pid) => call('workspace:tab-prefs', pid),
    saveTabPrefs: (pid, items) => call('workspace:save-tab-prefs', pid, items)
  },
  overview: {
    get: (pid, opts) => call('overview:get', pid, opts)
  },
  apiRoutes: {
    list: (pid, opts) => call('api-routes:list', pid, opts),
    sequence: (pid, routeId, opts) => call('api-routes:sequence', pid, routeId, opts),
    crossService: (pid) => call('api-routes:cross-service', pid),
    export: (pid, opts) => call('api-routes:export', pid, opts),
    observedDiff: (pid, opts) => call('api-routes:observed-diff', pid, opts),
    pickObservedTrace: (pid) => call('api-routes:pick-observed-trace', pid),
    importObservedTrace: (pid, req) => call('api-routes:import-observed-trace', pid, req),
    deleteObservedRun: (pid, runId) => call('api-routes:delete-observed-run', pid, runId),
    listObservedRuns: (pid) => call('api-routes:list-observed-runs', pid)
  },
  database: {
    schema: (pid) => call('db:schema', pid),
    tableUsage: (pid, tableId) => call('db:table-usage', pid, tableId),
    diagnostics: (pid) => call('db:diagnostics', pid),
    conceptual: (pid) => call('db:conceptual', pid),
    dictionary: (pid) => call('db:dictionary', pid),
    dependencyOrder: (pid) => call('db:dependency-order', pid),
    crudMatrix: (pid, group) => call('db:crud-matrix', pid, group),
    accessFlows: (pid) => call('db:access-flows', pid),
    accessFlow: (pid, flowId, full) => call('db:access-flow', pid, flowId, full),
    dfd: (pid, level, processId) => call('db:dfd', pid, level, processId),
    export: (pid, opts) => call('db:export', pid, opts),
    annotations: (pid) => call('db:annotations:get', pid),
    setAnnotation: (pid, kind, key, value) => call('db:annotations:set', pid, kind, key, value)
  },
  advisor: {
    get: (pid, opts) => call('advisor:get', pid, opts),
    analyze: (pid, opts) => call('advisor:analyze', pid, opts),
    cancel: (pid) => call('advisor:cancel', pid),
    setStatus: (pid, suggestionId, status, opts) => call('advisor:set-status', pid, suggestionId, status, opts)
  },
  fs: {
    list: (pid, directory) => call('fs:list', pid, directory),
    read: (pid, relPath) => call('fs:read', pid, relPath),
    readBinary: (pid, relPath) => call('fs:read-binary', pid, relPath),
    files: (pid) => call('fs:files', pid),
    write: (pid, relPath, text, opts) => call('fs:write', pid, relPath, text, opts),
    createFile: (pid, path) => call('fs:create-file', pid, path),
    createDir: (pid, path) => call('fs:create-dir', pid, path),
    rename: (pid, from, to) => call('fs:rename', pid, from, to),
    copy: (pid, from, directory) => call('fs:copy', pid, from, directory),
    trash: (pid, path) => call('fs:trash', pid, path),
    reveal: (pid, path) => call('fs:reveal', pid, path),
    searchText: (pid, query) => call('fs:search-text', pid, query),
    replaceText: (pid, query, replacement, files) => call('fs:replace-text', pid, query, replacement, files),
    listTabularTables: (pid, relPath) => call('fs:list-tabular-tables', pid, relPath),
    inspectTabular: (pid, input) => call('fs:inspect-tabular', pid, input),
    inspectArchive: (pid, relPath) => call('files:inspect-archive', pid, relPath)
  },
  lsp: {
    definition: (pid, file, text, line, column) => call('lsp:definition', pid, file, text, line, column),
    declaration: (pid, file, text, line, column) => call('lsp:declaration', pid, file, text, line, column),
    typeDefinition: (pid, file, text, line, column) => call('lsp:type-definition', pid, file, text, line, column),
    completion: (pid, file, text, line, column) => call('lsp:completion', pid, file, text, line, column),
    hover: (pid, file, text, line, column) => call('lsp:hover', pid, file, text, line, column),
    references: (pid, file, text, line, column) => call('lsp:references', pid, file, text, line, column),
    implementation: (pid, file, text, line, column) => call('lsp:implementation', pid, file, text, line, column),
    rename: (pid, file, text, line, column, newName) => call('lsp:rename', pid, file, text, line, column, newName),
    format: (pid, file, text, options) => call('lsp:format', pid, file, text, options),
    documentSymbols: (pid, file, text) => call('lsp:document-symbols', pid, file, text),
    callHierarchyPrepare: (pid, file, text, line, column) => call('lsp:call-hierarchy-prepare', pid, file, text, line, column),
    callHierarchyIncoming: (pid, file, text, line, column, item) => call('lsp:call-hierarchy-incoming', pid, file, text, line, column, item),
    callHierarchyOutgoing: (pid, file, text, line, column, item) => call('lsp:call-hierarchy-outgoing', pid, file, text, line, column, item),
    workspaceSymbols: (pid, query) => call('lsp:workspace-symbols', pid, query),
    signatureHelp: (pid, file, text, line, column) => call('lsp:signature-help', pid, file, text, line, column),
    codeActions: (pid, file, text, range) => call('lsp:code-actions', pid, file, text, range),
    onDiagnostics: (cb) => subscribe('lsp:diagnostics', cb),
    close: (pid, file) => call('lsp:close', pid, file),
    open: (pid, file, text) => call('lsp:open', pid, file, text),
    unifiedDiagnostics: (pid, opts) => call('lsp:unified-diagnostics', pid, opts),
    evaluateRules: (pid, opts) => call('lsp:evaluate-rules', pid, opts)
  },
  terminal: {
    create: (pid, cols, rows, task) => call('terminal:create', pid, cols, rows, task),
    write: (id, data) => call('terminal:write', id, data),
    resize: (id, cols, rows) => call('terminal:resize', id, cols, rows),
    kill: (id) => call('terminal:kill', id),
    resolvePath: (pid, path) => call('terminal:resolve-path', pid, path),
    onEvent: (cb) => subscribe('terminal:event', cb)
  },
  tasks: {
    list: (pid) => call('tasks:list', pid),
    configFile: (pid) => call('tasks:config-file', pid),
    resolve: (pid, task, context) => call('tasks:resolve', pid, task, context)
  },
  git: {
    status: (pid) => call('git:status', pid),
    stage: (pid, files) => call('git:stage', pid, files),
    unstage: (pid, files) => call('git:unstage', pid, files),
    commit: (pid, message, amend, coAuthors) => call('git:commit', pid, message, amend, coAuthors),
    diff: (pid, file, staged, base) => call('git:diff', pid, file, staged, base),
    blame: (pid, file) => call('git:blame', pid, file),
    restore: (pid, file) => call('git:restore', pid, file),
    branches: (pid) => call('git:branches', pid),
    switchBranch: (pid, name, create) => call('git:switch-branch', pid, name, create),
    remote: (pid, op) => call('git:remote', pid, op),
    history: (pid, all) => call('git:history', pid, all),
    commitFiles: (pid, sha) => call('git:commit-files', pid, sha),
    commitDiff: (pid, sha, file, from) => call('git:commit-diff', pid, sha, file, from),
    hunks: (pid, file, staged) => call('git:hunks', pid, file, staged),
    applyHunk: (pid, file, staged, id) => call('git:apply-hunk', pid, file, staged, id),
    stashes: (pid) => call('git:stashes', pid),
    stashSave: (pid, message) => call('git:stash-save', pid, message),
    stashAction: (pid, ref, action) => call('git:stash-action', pid, ref, action),
    suggestMessage: (pid) => call('git:suggest-message', pid),
    worktrees: (pid) => call('git:worktrees', pid),
    worktreeAdd: (pid, branch, existing) => call('git:worktree-add', pid, branch, existing),
    worktreeRemove: (pid, path) => call('git:worktree-remove', pid, path),
    permalink: (pid, file, start, end, text) => call('git:permalink', pid, file, start, end, text),
    archDelta: (pid, opts) => call('git:arch-delta', pid, opts),
    hotspots: (pid, opts) => call('git:hotspots', pid, opts),
    cochangePartners: (pid, opts) => call('git:cochange-partners', pid, opts)
  },
  debug: {
    adapterStatus: () => call('debug:adapter-status'),
    installAdapter: (kind) => call('debug:install-adapter', kind),
    start: (pid, kind, file, breakpoints) => call('debug:start', pid, kind, file, breakpoints),
    configs: (pid) => call('debug:configs', pid),
    configFile: (pid) => call('debug:config-file', pid),
    startConfig: (pid, config, file, breakpoints) => call('debug:start-config', pid, config, file, breakpoints),
    attach: (pid, kind, host, port, breakpoints) => call('debug:attach', pid, kind, host, port, breakpoints),
    setBreakpoints: (file, points) => call('debug:set-breakpoints', file, points),
    step: (action, threadId) => call('debug:step', action, threadId),
    pause: () => call('debug:pause'),
    restart: () => call('debug:restart'),
    evaluate: (expression, frameId, context) => call('debug:evaluate', expression, frameId, context),
    stackTrace: (threadId) => call('debug:stack-trace', threadId),
    scopes: (frameId) => call('debug:scopes', frameId),
    variables: (ref) => call('debug:variables', ref),
    modules: () => call('debug:modules'),
    loadedSources: () => call('debug:loaded-sources'),
    stop: () => call('debug:stop'),
    runtimeTracePick: (pid) => call('debug:runtime-trace-pick', pid),
    runtimeTracePreview: (pid, opts) => call('debug:runtime-trace-preview', pid, opts),
    runtimeTraceImport: (pid, req) => call('debug:runtime-trace-import', pid, req),
    runtimeTraceRuns: (pid) => call('debug:runtime-trace-runs', pid),
    runtimeTraceDelete: (pid, runId) => call('debug:runtime-trace-delete', pid, runId),
    runtimeDiff: (pid, opts) => call('debug:runtime-diff', pid, opts),
    tracebackInvestigate: (pid, opts) => call('debug:traceback-investigate', pid, opts),
    captureSnapshot: (pid, opts) => call('debug:capture-snapshot', pid, opts),
    onEvent: (cb) => subscribe('debug:event', cb)
  },
  collab: {
    host: (hello) => call('collab:host', hello),
    join: (address, code) => call('collab:join', address, code),
    send: (data) => call('collab:send', data),
    stop: () => call('collab:stop'),
    onEvent: (cb) => subscribe('collab:event', cb)
  },
  extensions: {
    list: () => call('extensions:list'),
    install: () => call('extensions:install'),
    remove: (id) => call('extensions:remove', id)
  },
  exporter: {
    pickDir: (pid) => call('export:pick-dir', pid),
    run: (pid, format, scope, lang, opts) => call('export:run', pid, format, scope, lang, opts),
    push: (pid, req) => call('export:push', pid, req),
    png: (pid, rect, options) => call('export:png', pid, rect, options),
    reveal: (pid, path) => call('export:reveal', pid, path),
    qualityCheck: (pid, params) => call('export:quality-check', pid, params),
    previewManifest: (pid, params) => call('export:preview-manifest', pid, params),
    offline: (pid, req) => call('export:offline', pid, req),
    cancel: (pid) => call('export:cancel', pid)
  },
  hook: {
    status: (pid) => call('hook:status', pid),
    preview: (pid) => call('hook:preview', pid),
    install: (pid) => call('hook:install', pid),
    uninstall: (pid) => call('hook:uninstall', pid),
    branch: (pid) => call('hook:branch', pid),
    mergeDriverStatus: (pid) => call('hook:merge-driver-status', pid),
    installMergeDriver: (pid, relPath) => call('hook:merge-driver-install', pid, relPath),
    uninstallMergeDriver: (pid) => call('hook:merge-driver-uninstall', pid)
  },
  ai: {
    getSettings: (opts) => (opts ? call('ai:get-settings', opts) : call('ai:get-settings')),
    getRuntime: () => call('ai:get-runtime'),
    setRuntime: (runtime) => call('ai:set-runtime', runtime),
    hasConsent: (pid, target) => call('ai:has-consent', pid, target),
    grantConsent: (pid, target) => call('ai:grant-consent', pid, target)
  },
  auth: {
    list: () => call('auth:list'),
    setKey: (providerId, key) => call('auth:set-key', providerId, key),
    removeKey: (providerId) => call('auth:remove-key', providerId),
    saveCustom: (p, apiKey) => call('auth:save-custom', p, apiKey),
    removeCustom: (id) => call('auth:remove-custom', id),
    login: (providerId) => call('auth:login', providerId),
    loginCancel: () => call('auth:login-cancel'),
    promptReply: (id, value) => call('auth:prompt-reply', id, value),
    logout: (providerId) => call('auth:logout', providerId),
    forgetRegistration: () => call('auth:forget-registration'),
    models: () => call('auth:models'),
    selectModel: (provider, id) => call('auth:select-model', provider, id),
    test: () => call('auth:test'),
    discoverLocal: (baseUrl) => call('auth:discover-local', baseUrl),
    connectLocal: (baseUrl, modelId) => call('auth:connect-local', baseUrl, modelId),
    onEvent: (cb) => subscribe<AuthEventView>('auth:login-event', cb),
    onPrompt: (cb) => subscribe<AuthPromptView>('auth:login-prompt', cb),
    onNotice: (cb) => subscribe<{ message: string }>('auth:notice', cb),
    onModelsChanged: (cb) => subscribe<{ providerId: string }>('auth:models-changed', cb)
  },
  nex: {
    accounts: () => call('nex:accounts'),
    authStart: (integrationId, methodId, answers) => call('nex:auth-start', integrationId, methodId, answers),
    authStatus: (kind, integrationId, attemptId) => call('nex:auth-status', kind, integrationId, attemptId),
    authComplete: (integrationId, attemptId, code) => call('nex:auth-complete', integrationId, attemptId, code),
    authCancel: (kind, integrationId, attemptId) => call('nex:auth-cancel', kind, integrationId, attemptId),
    saveKey: (integrationId, key) => call('nex:save-key', integrationId, key),
    logout: (integrationId) => call('nex:auth-logout', integrationId),
    selectModel: (provider, id) => call('nex:select-model', provider, id)
  },
  agent: {
    prompt: (pid, text, target, options) => call('agent:prompt', pid, text, target, options),
    abort: (pid) => call('agent:abort', pid),
    setMode: (pid, mode) => call('agent:set-mode', pid, mode),
    getMode: (pid) => call('agent:get-mode', pid),
    setDisabledTools: (pid, tools) => call('agent:set-disabled-tools', pid, tools),
    getDisabledTools: (pid) => call('agent:get-disabled-tools', pid),
    toolNames: () => call('agent:tool-names'),
    approve: (pid, id, allow, feedback) => call('agent:approve', pid, id, allow, feedback),
    reopenApproval: (pid, rejectedRequestId) => call('agent:reopen-approval', pid, rejectedRequestId),
    toolPolicy: (pid) => call('agent:tool-policy', pid),
    getWorkspaceTrust: (pid) => call('agent:get-workspace-trust', pid),
    setWorkspaceTrust: (pid, trusted) => call('agent:set-workspace-trust', pid, trusted),
    close: (pid) => call('agent:close', pid),
    snapshot: (pid) => call('agent:snapshot', pid),
    listSessions: (pid) => call('agent:list-sessions', pid),
    newSession: (pid) => call('agent:new-session', pid),
    forkSession: (pid, sessionIdOrRequest) => call('agent:fork-session', pid, sessionIdOrRequest),
    previewBranch: (pid, request) => call('agent:preview-branch', pid, request),
    forkSessionWithOptions: (pid, request) => call('agent:fork-session-options', pid, request),
    rewindSession: (pid, targetMessageId, opts) => call('agent:rewind-session', pid, targetMessageId, opts),
    deliveryState: (pid, sessionId) => call('agent:delivery-state', pid, sessionId),
    enqueueDelivery: (pid, input) => call('agent:enqueue-delivery', pid, input),
    withdrawDelivery: (pid, sessionId, itemId) => call('agent:withdraw-delivery', pid, sessionId, itemId),
    reorderDelivery: (pid, sessionId, orderedQueuedIds) => call('agent:reorder-delivery', pid, sessionId, orderedQueuedIds),
    reconcileDelivery: (pid, sessionId, serverDeliveredIds, opts) => call('agent:reconcile-delivery', pid, sessionId, serverDeliveredIds, opts),
    switchSession: (pid, sessionId) => call('agent:switch-session', pid, sessionId),
    renameSession: (pid, sessionId, title) => call('agent:rename-session', pid, sessionId, title),
    deleteSession: (pid, sessionId) => call('agent:delete-session', pid, sessionId),
    setExecution: (pid, settings) => call('agent:set-execution', pid, settings),
    getExecution: (pid) => call('agent:get-execution', pid),
    projectCommands: (pid) => call('agent:project-commands', pid),
    checkpoints: (pid, taskId) => call('agent:checkpoints', pid, taskId),
    rollback: ((pid: string, taskId: string, opts?: unknown) =>
      opts === undefined ? call('agent:rollback', pid, taskId) : call('agent:rollback', pid, taskId, opts)) as NexGraphApi['agent']['rollback'],
    previewHunkRollback: (pid, taskId, opts) => call('agent:preview-hunk-rollback', pid, taskId, opts),
    rollbackHunks: (pid, taskId, approved, opts) => call('agent:rollback-hunks', pid, taskId, approved, opts),
    editorState: (pid, states) => call('agent:editor-state', pid, states),
    previewContext: (pid, items) => call('agent:preview-context', pid, items),
    readArtifact: (pid, sessionId, artifactId, offset, limitBytes) => call('agent:read-artifact', pid, sessionId, artifactId, offset, limitBytes),
    sessionActivity: (pid, sessionId, opts) => call('agent:session-activity', pid, sessionId, opts),
    simulateContextBudget: (pid, opts) => call('agent:simulate-context-budget', pid, opts),
    verifyCitationClick: (pid, citation) => call('agent:verify-citation-click', pid, citation),
    runtimeCapabilities: (pid) => call('agent:runtime-capabilities', pid),
    usageDetails: (pid, sessionId) => call('agent:usage-details', pid, sessionId),
    previewCompaction: (pid, opts) => call('agent:preview-compaction', pid, opts),
    executeCompaction: (pid, opts) => call('agent:execute-compaction', pid, opts),
    submitForm: (pid, input) => call('agent:submit-form', pid, input),
    cancelForm: (pid, input) => call('agent:cancel-form', pid, input),
    listBackgroundTasks: (pid, sessionId) => call('agent:list-background-tasks', pid, sessionId),
    unfollowTask: (pid, taskId, sessionId) => call('agent:unfollow-task', pid, taskId, sessionId),
    cancelTaskTree: (pid, taskId, sessionId) => call('agent:cancel-task-tree', pid, taskId, sessionId),
    voiceStatus: (pid, modelId) => call('agent:voice-status', pid, modelId),
    voiceTranscribe: (pid, input) => call('agent:voice-transcribe', pid, input),
    voiceCancelTranscribe: (pid, captureId) => call('agent:voice-cancel-transcribe', pid, captureId),
    voiceCleanupProject: (pid) => call('agent:voice-cleanup-project', pid),
    toolCatalog: (pid, opts) => call('agent:tool-catalog', pid, opts),
    queryStudioList: (pid) => call('agent:query-studio-list', pid),
    queryStudioSave: (pid, input) => call('agent:query-studio-save', pid, input),
    queryStudioDelete: (pid, templateId) => call('agent:query-studio-delete', pid, templateId),
    notify: (title, body) => call('agent:notify', title, body),
    onEvent: (cb) => subscribe<{ projectId: string; event: AgentEvent }>('agent:event', (v) => cb(v.projectId, v.event)),
    onFormEvent: (cb) =>
      subscribe<{ projectId: string; request?: AgentFormRequest | null; error?: string | null }>(
        'agent:form-event',
        (v) => cb(v.projectId, v.request ?? null, v.error ?? null)
      )
  },
  mcp: {
    config: (pid) => call('mcp:config', pid),
    globalConfig: () => call('mcp:global-config'),
    plan: (agent, pid, opts) => call('mcp:plan', agent, pid, opts),
    apply: (agent, pid, opts) => call('mcp:apply', agent, pid, opts),
    planRemove: (agent, pid, opts) => call('mcp:plan-remove', agent, pid, opts),
    remove: (agent, pid, opts) => call('mcp:remove', agent, pid, opts),
    startHttp: (pid) => call('mcp:start-http', pid),
    stopHttp: (pid) => call('mcp:stop-http', pid),
    httpStatus: (pid) => call('mcp:http-status', pid)
  },
  integrations: {
    detectAgents: (pid, opts) => call('integrations:detect-agents', pid, opts)
  },
  semanticSearch: {
    status: (pid) => call('semantic-search:status', pid),
    configure: (pid, enabled, weight) => call('semantic-search:configure', pid, enabled, weight),
    startIndex: (pid, force) => call('semantic-search:start-index', pid, force),
    cancelIndex: (pid) => call('semantic-search:cancel-index', pid),
    startDownload: (pid) => call('semantic-search:start-download', pid),
    cancelDownload: (pid) => call('semantic-search:cancel-download', pid),
    health: (pid) => call('semantic-search:health', pid),
    chunks: (pid, opts) => call('semantic-search:chunks', pid, opts),
    explore: (pid, params) => call('semantic-search:explore', pid, params),
    query: (pid, params) => call('semantic-search:query', pid, params),
    listSlices: (pid) => call('semantic-search:slices', pid),
    saveSlice: (pid, input) => call('semantic-search:save-slice', pid, input),
    deleteSlice: (pid, sliceId) => call('semantic-search:delete-slice', pid, sliceId),
    onChanged: (cb) => subscribe<string>('semantic-search:changed', cb)
  },
  watch: {
    start: (pid) => call('watch:start', pid),
    stop: (pid) => call('watch:stop', pid),
    status: (pid) => call('watch:status', pid),
    setPaused: (pid, paused) => call('watch:set-paused', pid, paused),
    onError: (cb) => subscribe('watch:error', cb),
    onRecovered: (cb) => subscribe('watch:ok', cb)
  },
  sources: {
    clone: (url, opts) => call('sources:clone', url, opts),
    list: (pid) => call('sources:list', pid),
    add: (pid, url, opts) => call('sources:add', pid, url, opts),
    remove: (pid, name) => call('sources:remove', pid, name),
    contributions: (pid, sourceOrOpts) => call('sources:contributions', pid, typeof sourceOrOpts === 'string' ? { name: sourceOrOpts } : sourceOrOpts),
    previewRemove: (pid, sourceOrOpts) => call('sources:preview-remove', pid, typeof sourceOrOpts === 'string' ? { name: sourceOrOpts } : sourceOrOpts)
  },
  indexSources: {
    hasDsn: (pid) => call('index-sources:has-dsn', pid),
    saveDsn: (pid, dsn) => call('index-sources:save-dsn', pid, dsn),
    pickFile: (kind) => call('index-sources:pick-file', kind),
    remembered: (pid) => call('index-sources:remembered', pid)
  },
  memory: {
    recall: (pid, q) => call('memory:recall', pid, q),
    add: (pid, kind, text, nodeIds, opts) => call('memory:add', pid, kind, text, nodeIds, opts),
    remember: (pid, kind, text, nodeIds, opts) => call('memory:add', pid, kind, text, nodeIds, opts),
    update: (pid, id, patch) => call('memory:update', pid, id, patch),
    remove: (pid, id) => call('memory:remove', pid, id),
    rate: (pid, rating) => call('memory:rate', pid, rating),
    lessons: (pid) => call('memory:lessons', pid),
    recallBiTemporal: (pid, query) => call('memory:recall-bitemporal', pid, query),
    annotationsList: (pid, opts) => call('memory:annotations:list', pid, opts),
    annotationsCreate: (pid, input) => call('memory:annotations:create', pid, input),
    annotationsUpdate: (pid, annotationId, patch) => call('memory:annotations:update', pid, annotationId, patch),
    annotationsDelete: (pid, annotationId) => call('memory:annotations:delete', pid, annotationId),
    annotationsRebind: (pid, input) => call('memory:annotations:rebind', pid, input),
    annotationsRebindAll: (pid, input) => call('memory:annotations:rebind-all', pid, input)
  },
  globalGraph: {
    list: () => call('global:list'),
    add: (pid) => call('global:add', pid),
    remove: (pid) => call('global:remove', pid),
    search: (q, limit, pids) => call('global:search', q, limit, pids),
    graph: (pids, limit) => call('global:graph', pids, limit),
    export: (pids) => call('global:export', pids),
    contracts: (query) => call('global:contracts', query),
    contractDetail: (contractId, query) => call('global:contract-detail', contractId, query)
  },
  prs: {
    status: (pid) => call('prs:status', pid),
    list: (pid, opts) => call('prs:list', pid, opts),
    detail: (pid, n) => call('prs:detail', pid, n),
    triage: (pid, opts) => call('prs:triage', pid, opts),
    impact: (pid, prNumber, opts) => call('prs:impact', pid, prNumber, opts),
    diffTour: (pid, prNumberOrOpts, opts) => call('prs:diff-tour', pid, prNumberOrOpts, opts),
    markHunkRead: (pid, input) => call('prs:mark-hunk-read', pid, input)
  },
  semantic: {
    getSettings: (pid) => call('semantic:get-settings', pid),
    setSettings: (pid, settings) => call('semantic:set-settings', pid, settings),
    estimate: (pid, target, noCache, opts) => call('semantic:estimate', pid, target, noCache, opts),
    start: (pid, target, budget, noCache, opts) => call('semantic:start', pid, target, budget, noCache, opts),
    narrative: (pid, target, opts) => call('semantic:narrative', pid, target, opts),
    getModelRouting: () => call('semantic:get-model-routing'),
    setModelRouting: (config) => call('semantic:set-model-routing', config),
    usage: (jobId) => call('semantic:usage', jobId),
    cancel: (jobId) => call('semantic:cancel', jobId)
  }
}

contextBridge.exposeInMainWorld('nexgraph', api)
