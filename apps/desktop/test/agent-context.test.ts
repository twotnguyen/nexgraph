import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { prepareAgentContext, previewAgentContext, simulateContextBudget } from '../src/main/features/agent/context'
import { SessionArtifactStore, readSessionArtifact } from '../src/main/features/agent/artifacts'
import { runTool } from '../src/main/features/agent/tools'
import { readProjectFile } from '../src/main/platform/project-fs'
import { EngineApiError, type EngineApi } from '../src/main/platform/engine/api'
import { externalWebUrl, isSameDocument } from '../src/main/platform/external-links'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ng-context-'))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'a.ts'), 'first\nsecond\nthird\n')
  writeFileSync(join(root, '.env'), 'FAKE_PRIVATE_TOKEN')
  const api = {
    forModel: vi.fn<() => EngineApi>(),
    stats: vi.fn(async () => ({ indexed_at: '2026-11-19', index_commit: 'old', head_commit: 'new', stale: true })),
    aiSourceExcludes: vi.fn(async () => [] as string[]),
    getNode: vi.fn(async (_pid: string, id: string) => ({ id, label: 'login', file: 'src/a.ts' })),
    neighbors: vi.fn(async () => ({ nodes: [], edges: [], truncated: false })),
    flow: vi.fn(async () => ({ id: 5, steps: [{ file: 'src/a.ts', line: 2 }] })),
    architecture: vi.fn(async () => ({ parent: 'src', blocks: [], links: [] })),
    dbTableUsage: vi.fn(async () => ({ table: { id: 'db:public.orders', full_name: 'public.orders' }, orm_models: [], readers: [], writers: [], tests: [], delete_impact: { cascades_to: [], blocked_by: [], nullifies: [] } })),
    advisorSignals: vi.fn(async () => ({
      project_id: 'p1', scope: 'all', lang: 'vi', index_commit: null, indexed_at: null,
      health: { overall_score: 80, axes: { architecture: 80, modularity: 80, database: null, testing: 80 }, metrics: { god_nodes: 0, cycles: 0, isolated_nodes: 0, layer_violations: 0, test_gaps: 1, db_issues: 0 } },
      baseline_suggestions: [{ id: 'rule:t1:test_gaps', tier: 1, source: 'graph_rule', category: 'testing', priority: 'P1', effort: 'S', title: 'Add tests', problem: 'p', recommendation: 'r', steps: ['s'], expected_impact: 'e', evidence: [], status: 'open' }],
      context_summary: { arch_pattern: { primary_id: 'layered_ntier', primary_name: 'Layered' } }
    }))
  }
  api.forModel.mockReturnValue(api as unknown as EngineApi)
  return { root, api, deps: { root, api: api as unknown as EngineApi, projectId: 'p1' } }
}

const json = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))

describe('explicit AI context', () => {
  it('preserves selected unsaved text, source version and graph provenance', async () => {
    const f = setup()
    const disk = await readProjectFile(f.root, 'src/a.ts')
    const result = await prepareAgentContext({ ...f.deps, items: [
      { kind: 'file', file: 'src/a.ts', start: 2, end: 2, text: 'draft selected text', version: disk.version, dirty: true }
    ] })
    expect(json(result.prompt)).toMatchObject({
      graph: { indexedAt: '2026-11-19', indexCommit: 'old', headCommit: 'new', stale: true },
      attachments: [{ kind: 'file', reference: 'src/a.ts:2-2', data: {
        source: 'unsaved_editor_snapshot', text: 'draft selected text', version: disk.version, start: 2, end: 2
      } }]
    })
    expect(result.items[0]).toMatchObject({ dirty: true, text: 'draft selected text' })
    expect(result.characters).toBe(result.prompt.length)
  })

  it('rejects traversal, protected paths, stale versions and malformed selection metadata', async () => {
    const f = setup()
    for (const file of ['../outside.ts', '.env', '.git/config']) {
      await expect(prepareAgentContext({ ...f.deps, items: [{ kind: 'file', file }] }))
        .rejects.toMatchObject({ code: file.startsWith('..') ? 'outside_project' : 'protected_path' })
    }
    await expect(prepareAgentContext({ ...f.deps, items: [{ kind: 'file', file: 'src/a.ts', version: 'old-version' }] }))
      .rejects.toMatchObject({ code: 'conflict' })
    for (const over of [{ start: 0 }, { start: 3, end: 2 }, { end: 999 }, { dirty: true }]) {
      await expect(prepareAgentContext({ ...f.deps, items: [{ kind: 'file', file: 'src/a.ts', ...over }] }))
        .rejects.toMatchObject({ code: 'bad_param' })
    }
    await expect(prepareAgentContext({ ...f.deps, items: [{ kind: 'node', nodeId: 'x'.repeat(2001) }] }))
      .rejects.toMatchObject({ code: 'bad_param' })
    await expect(prepareAgentContext({ ...f.deps, items: Array.from({ length: 13 }, () => ({ kind: 'file' as const, file: 'src/a.ts' })) }))
      .rejects.toMatchObject({ code: 'bad_param' })
  })

  it('bounds the actual serialized wrapper including escaped source and truncates stored attachment snapshots', async () => {
    const f = setup()
    const result = await prepareAgentContext({ ...f.deps, items: [
      { kind: 'file', file: 'src/a.ts', text: '"\\\n'.repeat(25000), dirty: true },
      { kind: 'node', nodeId: 'not-sent' }
    ] })
    expect(result.prompt.length).toBeLessThanOrEqual(32000)
    expect(result.truncated).toBe(true)
    expect(result.items).toHaveLength(1)
    expect(result.items[0].kind === 'file' && result.items[0].text!.length).toBeLessThan(32000)
    const data = json(result.prompt).attachments[0].data
    expect(data).toMatchObject({ source: 'unsaved_editor_snapshot', file: 'src/a.ts', truncated: true })
    expect(f.api.getNode).not.toHaveBeenCalled()
  })

  it('requests node, flow and architecture data only from the selected project', async () => {
    const f = setup()
    const result = await prepareAgentContext({ ...f.deps, items: [
      { kind: 'node', nodeId: 'src/a.ts::login#function' },
      { kind: 'flow', flowId: 5 },
      { kind: 'architecture', blockId: 'src' }
    ] })
    expect(f.api.getNode).toHaveBeenCalledWith('p1', 'src/a.ts::login#function')
    expect(f.api.neighbors).toHaveBeenCalledWith('p1', expect.objectContaining({ node: 'src/a.ts::login#function', depth: 1, limit: 40 }))
    expect(f.api.flow).toHaveBeenCalledWith('p1', 5)
    expect(f.api.architecture).toHaveBeenCalledWith('p1', 'src')
    expect(f.api.stats).toHaveBeenCalledWith('p1')
    expect(json(result.prompt).attachments.map((item: { kind: string }) => item.kind)).toEqual(['node', 'flow', 'architecture'])
  })

  it('supports database and advisor context attachments via model graph API', async () => {
    const f = setup()
    const result = await prepareAgentContext({ ...f.deps, items: [
      { kind: 'database', tableId: 'db:public.orders', label: 'public.orders' },
      { kind: 'advisor', suggestionId: 'rule:t1:test_gaps' }
    ] })
    expect(f.api.dbTableUsage).toHaveBeenCalledWith('p1', 'db:public.orders')
    expect(f.api.advisorSignals).toHaveBeenCalledWith('p1', { scope: 'all', lang: 'vi' })
    expect(json(result.prompt).attachments.map((item: { kind: string }) => item.kind)).toEqual(['database', 'advisor'])
    expect(result.items).toEqual([
      { kind: 'database', tableId: 'db:public.orders', label: 'public.orders' },
      { kind: 'advisor', suggestionId: 'rule:t1:test_gaps', label: 'Add tests' }
    ])
  })

  it('blocks explicitly excluded drafts and maps root architecture to the real API root', async () => {
    const f = setup()
    f.api.aiSourceExcludes.mockResolvedValue(['src/**'])
    await expect(prepareAgentContext({ ...f.deps, items: [
      { kind: 'file', file: 'src/a.ts', text: 'draft excluded', dirty: true }
    ] })).rejects.toMatchObject({ code: 'protected_path', message: expect.stringContaining('phạm vi truy cập của AI') })
    await prepareAgentContext({ ...f.deps, items: [{ kind: 'architecture', blockId: 'root' }] })
    expect(f.api.architecture).toHaveBeenCalledWith('p1', undefined)
  })

  it('validates view context bounds strictly and rejects raw text or oversized fields', async () => {
    const f = setup()
    const valid = await prepareAgentContext({
      ...f.deps,
      items: [{
        kind: 'view',
        viewId: 'api_catalog-1',
        title: '  Danh mục API  ',
        summary: 'Có 12 endpoint và 2 endpoint mồ côi.',
        filters: { method: 'GET', includeOrphans: true, tags: ['auth', 'orders'] },
        entityIds: ['route:GET:/users', 'route:POST:/orders']
      }]
    })
    expect(valid.items).toEqual([{
      kind: 'view',
      viewId: 'api_catalog-1',
      title: 'Danh mục API',
      summary: 'Có 12 endpoint và 2 endpoint mồ côi.',
      filters: { method: 'GET', includeOrphans: true, tags: ['auth', 'orders'] },
      entityIds: ['route:GET:/users', 'route:POST:/orders']
    }])
    expect(json(valid.prompt).attachments[0]).toMatchObject({
      kind: 'view',
      reference: 'view:api_catalog-1',
      data: { viewId: 'api_catalog-1', title: 'Danh mục API' }
    })

    const badCases: unknown[] = [
      { kind: 'view', viewId: 'INVALID SPACE', title: 'API', summary: 'ok' },
      { kind: 'view', viewId: 'api', title: '   ', summary: 'ok' },
      { kind: 'view', viewId: 'api', title: 'x'.repeat(201), summary: 'ok' },
      { kind: 'view', viewId: 'api', title: 'API', summary: 's'.repeat(1001) },
      { kind: 'view', viewId: 'api', title: 'API', summary: 'ok', filters: { big: 'f'.repeat(2001) } },
      { kind: 'view', viewId: 'api', title: 'API', summary: 'ok', entityIds: Array.from({ length: 21 }, (_, i) => `e${i}`) },
      { kind: 'view', viewId: 'api', title: 'API', summary: 'ok', entityIds: ['e'.repeat(513)] },
      { kind: 'view', viewId: 'api', title: 'API', summary: 'ok', text: 'raw secret file content' }
    ]
    for (const bad of badCases) {
      await expect(prepareAgentContext({ ...f.deps, items: [bad as never] }))
        .rejects.toMatchObject({ code: 'bad_param' })
    }

    // Chặn prototype pollution qua khoá __proto__, constructor, prototype
    const protoPolluting = JSON.parse('{"__proto__": ["polluted"], "safe": "ok"}') as Record<string, string | string[]>
    for (const dangerousFilters of [
      protoPolluting,
      JSON.parse('{"constructor": "polluted"}') as Record<string, string>,
      JSON.parse('{"prototype": "polluted"}') as Record<string, string>
    ]) {
      await expect(prepareAgentContext({
        ...f.deps,
        items: [{ kind: 'view', viewId: 'api', title: 'API', summary: 'ok', filters: dangerousFilters }]
      })).rejects.toMatchObject({ code: 'bad_param' })
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.prototype).not.toHaveProperty('0', 'polluted')
  })

  it('G008 J01: kiểm soát trần 20 vs 21+ ID, loại bỏ thực thể bị chặn trước khi tính tổng và hỗ trợ summaryConfirmed', async () => {
    const f = setup()
    // 20 ID hợp lệ được chấp nhận bình thường
    const twenty = Array.from({ length: 20 }, (_, i) => `src/f${i}.ts::fn${i}#function`)
    const res20 = await prepareAgentContext({
      ...f.deps,
      items: [{ kind: 'view', viewId: 'graph-selection', title: 'Chọn 20', summary: 'ok', entityIds: twenty }]
    })
    expect(res20.items[0].kind === 'view' && res20.items[0].entityIds).toHaveLength(20)

    // 21 ID hợp lệ bị từ chối nếu chưa có summaryConfirmed === true
    const twentyOne = [...twenty, 'src/f20.ts::fn20#function']
    await expect(prepareAgentContext({
      ...f.deps,
      items: [{ kind: 'view', viewId: 'graph-selection', title: 'Chọn 21', summary: 'ok', entityIds: twentyOne }]
    })).rejects.toMatchObject({ code: 'bad_param' })

    // 21 ID có summaryConfirmed === true trả về bản tóm tắt có giới hạn, vẫn giữ trần MAX_CHARACTERS = 32_000
    const res21Confirmed = await prepareAgentContext({
      ...f.deps,
      items: [{
        kind: 'view',
        viewId: 'graph-selection',
        title: 'Chọn 21 có xác nhận',
        summary: 'ok',
        entityIds: twentyOne,
        summaryConfirmed: true
      }]
    })
    const viewData = json(res21Confirmed.prompt).attachments[0].data
    expect(viewData).toMatchObject({
      summaryMode: true,
      totalSelected: 21,
      includedCount: 21,
      droppedExcludedCount: 0,
      omittedCount: 1
    })
    expect(viewData.entityIds).toHaveLength(20)
    expect(res21Confirmed.characters).toBeLessThanOrEqual(32_000)

    // Loại thực thể bị chặn (403 protected_source + aiSourceExcludes) TRƯỚC khi tính tổng
    f.api.aiSourceExcludes.mockResolvedValue(['secret/**'])
    f.api.getNode.mockImplementation(async (_pid: string, id: string) => {
      if (id === 'n_revoked') throw new EngineApiError(403, 'protected_source', 'Nguồn bị loại khỏi phạm vi AI')
      return { id, label: id, file: id.startsWith('secret/') ? 'secret/k.ts' : 'src/a.ts' }
    })

    // 21 ID đầu vào nhưng có 2 ID bị loại -> chỉ còn 19 hợp lệ (<= 20) nên chấp nhận không cần summaryConfirmed
    const nineteenAllowedPlusTwoBlocked = [
      'n_revoked',
      'secret/a.ts::leak#function',
      ...Array.from({ length: 19 }, (_, i) => `src/ok${i}.ts::fn${i}#function`)
    ]
    const filteredRes = await prepareAgentContext({
      ...f.deps,
      items: [{
        kind: 'view',
        viewId: 'graph-selection',
        title: 'Đã lọc',
        summary: 'ok',
        entityIds: nineteenAllowedPlusTwoBlocked
      }]
    })
    const filteredData = json(filteredRes.prompt).attachments[0].data
    expect(filteredData).toMatchObject({
      totalSelected: 21,
      includedCount: 19,
      droppedExcludedCount: 2
    })
    expect(filteredData.entityIds).toHaveLength(19)
    expect(filteredData.entityIds).not.toContain('n_revoked')
    expect(filteredData.entityIds).not.toContain('secret/a.ts::leak#function')

    // Preview Main (@context.preview) không ném lỗi khi 21+ chưa xác nhận mà trả cờ requiresSummaryConfirmation
    const preview = await previewAgentContext({
      ...f.deps,
      items: [{
        kind: 'view',
        viewId: 'graph-selection',
        title: 'Xem trước 22',
        summary: 'ok',
        entityIds: ['n_revoked', ...Array.from({ length: 22 }, (_, i) => `src/ok${i}.ts::fn${i}#function`)]
      }]
    })
    expect(preview.requiresSummaryConfirmation).toBe(true)
    expect(preview.summaryGate).toMatchObject({
      totalSelected: 23,
      includedCount: 22,
      droppedExcludedCount: 1,
      requiresSummaryConfirmation: true,
      summaryMode: false
    })
    expect(preview.excluded[0]?.count).toBe(1)
  })

  it('G008 test_selection_respects_revocation: thoát ký tự Bidi/ẩn trên nhãn gửi Nex và giữ nguyên ID thật', async () => {
    const f = setup()
    f.api.getNode.mockImplementation(async (_pid: string, id: string) => ({
      id,
      label: 'pay\u202EOrder\u200B\u0085\uFE0F',
      file: 'src/a.ts'
    }))
    const res = await prepareAgentContext({
      ...f.deps,
      items: [{ kind: 'node', nodeId: 'src/a.ts::payOrder#function' }]
    })
    const sent = json(res.prompt).attachments[0].data.node
    expect(sent.id).toBe('src/a.ts::payOrder#function')
    expect(sent.label).toBe('pay\\u{202E}Order\\u{200B}\\u{0085}\\u{FE0F}')
    expect(res.items[0]).toMatchObject({ kind: 'node', nodeId: 'src/a.ts::payOrder#function' })
  })

  it('G008 fail-closed: chuẩn hoá isFileBlocked không văng RangeError và chặn các ID nhạy cảm/thiếu getNode/thiếu forModel', async () => {
    const f = setup()
    f.api.aiSourceExcludes.mockResolvedValue(['secret/**'])
    f.api.getNode.mockImplementation(async (_pid: string, id: string) => ({ id, label: id, file: 'src/a.ts' }))

    // 1. Đường dẫn traversal/tuyệt đối/gốc không chứa '/' trong view.entityIds đều bị chặn an toàn (không ném RangeError từ ignore)
    const dangerousIds = [
      '../outside.ts::fn#function',
      '/etc/passwd::x#y',
      'sub/../secret/a.ts#file',
      '.env#file',
      'file:.env',
      'dir:.git',
      'route:GET:/health'
    ]
    const previewTraversal = await previewAgentContext({
      ...f.deps,
      items: [{ kind: 'view', viewId: 'graph-selection', title: 'Kiểm tra an toàn', summary: 'ok', entityIds: dangerousIds }]
    })
    expect(previewTraversal.allowed[0]?.entityIds).toEqual(['route:GET:/health'])
    expect(previewTraversal.excluded[0]?.count).toBe(6)

    // 2. Khi thiếu getNode (hasGetNode === false): fail-closed với ID nút thông thường (n_revoked), chỉ giữ prefix whitelist an toàn
    const noGetNodeApi = { ...f.api, getNode: undefined }
    ;(noGetNodeApi.forModel as ReturnType<typeof vi.fn>).mockReturnValue(noGetNodeApi)
    const previewNoGetNode = await previewAgentContext({
      root: f.root,
      api: noGetNodeApi as unknown as EngineApi,
      projectId: 'p1',
      items: [{
        kind: 'view',
        viewId: 'graph-selection',
        title: 'Thiếu getNode',
        summary: 'ok',
        entityIds: ['n_revoked', '.env#file', 'file:.env', 'dir:.git', 'route:GET:/users']
      }]
    })
    expect(previewNoGetNode.allowed[0]?.entityIds).toEqual(['route:GET:/users'])
    expect(previewNoGetNode.excluded[0]?.count).toBe(4)

    // 3. Khi thiếu forModel trên kind: 'node': needsScope vẫn bật aiSourceExcludes + FileScope để chặn nút và lân cận thuộc vùng loại trừ
    const noForModelApi = {
      ...f.api,
      forModel: undefined,
      getNode: vi.fn(async (_pid: string, id: string) => ({
        id,
        label: id,
        file: id.startsWith('secret/') ? 'secret/key.ts' : 'src/a.ts'
      })),
      neighbors: vi.fn(async () => ({
        nodes: [
          { id: 'secret/key.ts::leak#function', label: 'leak', file: 'secret/key.ts' },
          { id: 'src/a.ts::helper#function', label: 'helper', file: 'src/a.ts' }
        ],
        edges: [
          { id: 1, source: 'src/a.ts::login#function', target: 'secret/key.ts::leak#function', type: 'CALLS' },
          { id: 2, source: 'src/a.ts::login#function', target: 'src/a.ts::helper#function', type: 'CALLS' }
        ],
        truncated: false
      }))
    }
    await expect(prepareAgentContext({
      root: f.root,
      api: noForModelApi as unknown as EngineApi,
      projectId: 'p1',
      items: [{ kind: 'node', nodeId: 'secret/key.ts::leak#function' }]
    })).rejects.toMatchObject({ code: 'protected_path' })

    const safeNodeWithFilteredNeighbor = await prepareAgentContext({
      root: f.root,
      api: noForModelApi as unknown as EngineApi,
      projectId: 'p1',
      items: [{ kind: 'node', nodeId: 'src/a.ts::login#function' }]
    })
    const neighborData = json(safeNodeWithFilteredNeighbor.prompt).attachments[0].data.neighborhood
    expect(neighborData.nodes.map((n: { id: string }) => n.id)).toEqual(['src/a.ts::helper#function'])
    expect(neighborData.edges.map((e: { id: number }) => e.id)).toEqual([2])
  })
})

describe('renderer external links', () => {
  it('opens explicit web URLs and rejects executable protocols and embedded credentials', () => {
    expect(externalWebUrl('https://example.com/docs?q=hello#auth')).toBe('https://example.com/docs?q=hello#auth')
    for (const url of ['javascript:alert(1)', 'file:///C:/secret', 'data:text/html,test', 'https://user:pass@example.com', 'not a url']) {
      expect(externalWebUrl(url)).toBeNull()
    }
    expect(isSameDocument('file:///C:/app/index.html', 'file:///C:/app/index.html#settings')).toBe(true)
    expect(isSameDocument('file:///C:/app/index.html', 'file:///C:/secret')).toBe(false)
    expect(isSameDocument('http://localhost:5173/', 'https://example.com/')).toBe(false)
  })
})

describe('G020 J04 & J05: context budget simulation and session-scoped artifact handles', () => {
  it('simulateContextBudget breaks down 8 layers, separates measured vs estimated, deduplicates and simulates exclude', async () => {
    const f = setup()
    const disk = await readProjectFile(f.root, 'src/a.ts')
    const base = await simulateContextBudget({
      ...f.deps,
      items: [
        { kind: 'file', file: 'src/a.ts', start: 1, end: 3, text: disk.text, version: disk.version },
        { kind: 'file', file: 'src/a.ts', start: 1, end: 3, text: disk.text, version: disk.version },
        { kind: 'node', nodeId: 'src/a.ts::login#function' }
      ],
      tokenBudget: 2000,
      measured: { instructions: 100, history: 320, toolOutputs: 40 }
    })

    expect(base.hiddenInstructionsRedacted).toBe(true)
    expect(base.simulation).toBe(true)
    expect(base.layers.map((l) => l.layer)).toEqual([
      'instructions', 'history', 'selection', 'symbols', 'neighbors', 'docs', 'changes', 'tool_outputs'
    ])
    expect(base.measuredTokens).toBe(460)
    expect(base.estimatedTokens).toBeGreaterThan(0)
    expect(base.dedupedCount).toBe(1)
    expect(base.dedupedTokens).toBeGreaterThan(0)

    const simulated = await simulateContextBudget({
      ...f.deps,
      items: [
        { kind: 'file', file: 'src/a.ts', start: 1, end: 3, text: disk.text, version: disk.version },
        { kind: 'node', nodeId: 'src/a.ts::login#function' }
      ],
      exclude: ['src/a.ts'],
      tokenBudget: 2000,
      measured: { instructions: 100, history: 320, toolOutputs: 40 }
    })
    expect(simulated.estimatedTokens).toBeLessThan(base.estimatedTokens)
    expect(simulated.excludedFiles).toContain('src/a.ts')
  })

  it('test_artifact_is_session_scoped: filters/redacts before truncation, preserves middle error, rejects cross-session/closed/expired/path reads', async () => {
    const f = setup()
    let clock = 1_000_000
    const store = new SessionArtifactStore(() => clock)
    store.openSession('p1', 'sess-A')
    store.openSession('p1', 'sess-B')

    const headChunk = `HEAD_START ${'a'.repeat(5000)}\n`
    const middleSecretAndError = [
      'noise_before_error',
      'sk-secret-token-should-never-appear-123456',
      '.env: DB_PASS=supersecret',
      'TypeError: ENOENT middle failure at auth.ts:42',
      'noise_after_error'
    ].join('\n')
    const tailChunk = `\n${'z'.repeat(18_000)} TAIL_END`
    const longPayload = JSON.stringify({
      text: `${headChunk}${middleSecretAndError}${tailChunk}`
    })

    const api = {
      ...f.api,
      code: vi.fn(async () => ({ file: 'src/a.ts', start: 1, end: 10, text: longPayload }))
    } as unknown as EngineApi
    ;(api as unknown as { forModel: () => EngineApi }).forModel = () => api

    const wrapped = await runTool(api, 'p1', 'read_code', JSON.stringify({ file: 'src/a.ts' }), {
      sessionId: 'sess-A',
      root: f.root,
      excludePatterns: [],
      artifactStore: store,
      ttlMs: 60_000
    })

    expect(wrapped).toContain('HEAD_START')
    expect(wrapped).toContain('TypeError: ENOENT middle failure')
    expect(wrapped).toContain('TAIL_END')
    expect(wrapped).toContain('đã ẩn')
    expect(wrapped).not.toContain('sk-secret-token-should-never-appear-123456')
    expect(wrapped).not.toContain('DB_PASS=supersecret')

    const match = /@artifact\.read\(id="([^"]+)", offset=(\d+)\)/.exec(wrapped)
    expect(match).not.toBeNull()
    const artifactId = match![1]
    const nextOffset = Number(match![2])

    // Đọc tiếp đoạn giữa từ phiên A thành công và không chứa secret thô
    const pageA = readSessionArtifact('p1', 'sess-A', artifactId, nextOffset, 4096, store)
    expect(pageA.artifactId).toBe(artifactId)
    expect(pageA.text.length).toBeGreaterThan(0)
    expect(pageA.text).not.toContain('sk-secret-token-should-never-appear-123456')

    // Phiên B cùng dự án bị từ chối
    expect(() => readSessionArtifact('p1', 'sess-B', artifactId, 0, 1024, store)).toThrowError(/phiên hoặc dự án khác/)
    // Dự án khác bị từ chối
    expect(() => readSessionArtifact('p2', 'sess-A', artifactId, 0, 1024, store)).toThrowError(/phiên hoặc dự án khác/)
    // Đường dẫn tùy ý bị từ chối
    expect(() => readSessionArtifact('p1', 'sess-A', '../.env', 0, 1024, store)).toThrowError(/Handle artifact không hợp lệ/)

    // Hết hạn bị từ chối
    clock += 60_001
    expect(() => readSessionArtifact('p1', 'sess-A', artifactId, 0, 1024, store)).toThrowError(/hết hạn/)

    // Phiên đã đóng bị từ chối
    clock = 1_000_000
    const stored2 = store.storeFilteredOutput({
      projectId: 'p1',
      sessionId: 'sess-A',
      toolName: 'search',
      rawOutput: 'x'.repeat(25_000)
    })
    expect(stored2.meta).not.toBeNull()
    store.closeSession('p1', 'sess-A')
    expect(() => readSessionArtifact('p1', 'sess-A', stored2.meta!.artifactId, 0, 1024, store)).toThrowError(/đã đóng/)
  })

  it('che JSON "api_key": "opaque_secret" và nested key-value secrets trước khi cắt hoặc lưu artifact', () => {
    const store = new SessionArtifactStore()
    store.openSession('p1', 'sess-json')
    const jsonPayload = JSON.stringify({
      api_key: 'opaque_secret_top_level',
      nested: {
        clientSecret: 'opaque_nested_camel_secret',
        auth_token: 'opaque_nested_snake_token',
        innerJson: JSON.stringify({ password: 'opaque_deep_password' })
      },
      padding: 'ok '.repeat(9000)
    })

    const res = store.storeFilteredOutput({
      projectId: 'p1',
      sessionId: 'sess-json',
      toolName: 'read_code',
      rawOutput: jsonPayload
    })

    expect(res.truncated).toBe(true)
    expect(res.meta?.redacted).toBe(true)
    expect(res.inlineText).not.toContain('opaque_secret_top_level')
    expect(res.inlineText).not.toContain('opaque_nested_camel_secret')
    expect(res.inlineText).not.toContain('opaque_nested_snake_token')
    expect(res.inlineText).not.toContain('opaque_deep_password')
    expect(res.inlineText).toContain('"api_key":"***"')

    const artId = res.meta!.artifactId
    const page = readSessionArtifact('p1', 'sess-json', artId, 0, 16_384, store)
    expect(page.text).not.toContain('opaque_secret_top_level')
    expect(page.text).not.toContain('opaque_nested_camel_secret')
    expect(page.text).not.toContain('opaque_nested_snake_token')
    expect(page.text).not.toContain('opaque_deep_password')
  })
})
