import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { AdvisorSignalsPayload } from '@nexgraph/contracts/advisor-types'
import type { EngineApi } from '../src/main/platform/engine/api'
import { AgentError } from '../src/main/features/agent/session'
import { AdvisorService, parseAiSuggestions } from '../src/main/features/advisor/service'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function sampleSignals(over: Partial<AdvisorSignalsPayload> = {}): AdvisorSignalsPayload {
  return {
    project_id: 'proj-1',
    scope: 'all',
    lang: 'vi',
    index_commit: 'a'.repeat(40),
    indexed_at: 1_700_000_100,
    health: {
      overall_score: 74,
      axes: {
        architecture: 80,
        modularity: 68,
        database: null,
        testing: 72
      },
      metrics: {
        god_nodes: 1,
        cycles: 1,
        isolated_nodes: 2,
        layer_violations: 0,
        test_gaps: 2,
        db_issues: 0
      }
    },
    baseline_suggestions: [
      {
        id: 'rule:t1:test_gaps',
        tier: 1,
        source: 'graph_rule',
        category: 'testing',
        priority: 'P1',
        effort: 'S',
        title: 'Bổ sung kiểm thử cho 2 điểm vào',
        problem: 'Thiếu kiểm thử',
        recommendation: 'Viết unit test',
        steps: ['Tạo tệp test'],
        expected_impact: 'Giảm lỗi hồi quy',
        evidence: [{ label: 'main', node_id: 'src/main.py::main#function', file: 'src/main.py', line: 10, verified: true }],
        status: 'open'
      }
    ],
    signals: {
      arch_pattern: {
        primary_id: 'layered_ntier',
        primary_name: 'Layered (N-Tier)',
        confidence: 'high',
        score: 0.85,
        summary: 'Layered',
        secondary_tags: [],
        frameworks: [],
        layers: [],
        layer_flows: [],
        violations_count: 0,
        evidence: []
      },
      db_status: 'empty',
      db_stats: { tables: 0, views: 0, columns: 0, foreign_keys: 0, cascade_edges: 0, sources_detected: [] },
      db_diagnostics: [],
      god_nodes: [],
      surprising_connections: [],
      cycles: { total: 1, items: [{ files: ['src/a.py', 'src/b.py'], size: 2 }] },
      isolated: { total: 2, items: [] },
      ambiguous_edges: { total: 0 },
      parse_errors: { total: 0, items: [] },
      test_gaps: { total: 2, items: [] },
      code_hotspots: { oversized: [], deep_flows: [] },
      communities: []
    },
    context_summary: {
      scope: 'all',
      stats: { prod_files: 6, test_files: 1, symbols: 20, communities: 2, db_tables: 0, db_views: 0, db_foreign_keys: 0 },
      arch_pattern: {
        primary_id: 'layered_ntier',
        primary_name: 'Layered (N-Tier)',
        confidence: 'high',
        frameworks: [],
        secondary_tags: [],
        violations_count: 0,
        layers: [],
        violating_flows: []
      },
      health: {
        overall_score: 74,
        axes: { architecture: 80, modularity: 68, database: null, testing: 72 },
        metrics: { god_nodes: 1, cycles: 1, isolated_nodes: 2, layer_violations: 0, test_gaps: 2, db_issues: 0 }
      },
      top_god_nodes: [],
      cycles: [{ files: ['src/a.py', 'src/b.py'], size: 2 }],
      isolated_sample: [],
      test_gaps_sample: [],
      hotspots_sample: [],
      deep_flows_sample: [],
      surprising_connections: [],
      parse_errors_sample: [],
      db_summary: null
    },
    ...over
  }
}

function makeFakeApi(opts: {
  signals?: () => Promise<AdvisorSignalsPayload>
  modelSignals?: () => Promise<AdvisorSignalsPayload>
  code?: (pid: string, file: string, start?: number, end?: number) => Promise<{ file: string; start: number; end: number; text: string }>
  getNode?: (pid: string, nodeId: string) => Promise<{ id: string }>
} = {}) {
  const modelCalls: string[] = []
  const userSignals = vi.fn(opts.signals ?? (async () => sampleSignals()))
  const forModelSignals = vi.fn(async () => {
    modelCalls.push('advisorSignals')
    return (opts.modelSignals ?? opts.signals ?? (async () => sampleSignals()))()
  })
  const codeFn = vi.fn(opts.code ?? (async (_pid, file, start = 1, end = 1) => ({ file, start, end, text: 'def ok(): pass' })))
  const getNodeFn = vi.fn(opts.getNode ?? (async (_pid, id) => ({ id })))

  const modelApi = {
    advisorSignals: forModelSignals,
    code: codeFn,
    getNode: getNodeFn
  } as unknown as EngineApi

  const rootApi = {
    advisorSignals: userSignals,
    forModel: vi.fn(() => modelApi),
    code: codeFn,
    getNode: getNodeFn
  } as unknown as EngineApi

  return { rootApi, modelApi, userSignals, forModelSignals, codeFn, getNodeFn, modelCalls }
}

describe('AdvisorService', () => {
  it('getReport chạy hoàn toàn offline (0 token) và không gọi requireConsent', async () => {
    const userData = makeTempDir('ng-adv-offline-')
    const { rootApi } = makeFakeApi()
    const requireConsent = vi.fn()
    const service = new AdvisorService({
      userDataDir: () => userData,
      api: () => rootApi,
      requireConsent
    })

    const report = await service.getReport('proj-1', { scope: 'all', lang: 'vi' })
    expect(requireConsent).not.toHaveBeenCalled()
    expect(report.model_label).toBeNull()
    expect(report.stale_against_graph).toBe(false)
    expect(report.health.axes.database).toBeNull()
    expect(report.suggestions).toHaveLength(1)
    expect(report.suggestions[0]?.source).toBe('graph_rule')
  })

  it('analyzeWithAi chặn cứng khi chưa có consent (không gọi forModel hay generateOneShot)', async () => {
    const userData = makeTempDir('ng-adv-consent-')
    const { rootApi, forModelSignals } = makeFakeApi()
    const service = new AdvisorService({
      userDataDir: () => userData,
      api: () => rootApi,
      requireConsent: async () => {
        throw new AgentError('consent_required', 'Chưa đồng ý gửi dữ liệu tới nhà cung cấp AI.')
      }
    })

    await expect(service.analyzeWithAi('proj-1')).rejects.toMatchObject({ code: 'consent_required' })
    expect(forModelSignals).not.toHaveBeenCalled()
  })

  it('analyzeWithAi dùng forModel(), parse JSON trong code fence, xác thực citations bằng code() & getNode(), và lưu bền + phát hiện stale', async () => {
    const userData = makeTempDir('ng-adv-full-')
    let currentCommit = 'a'.repeat(40)
    const fake = makeFakeApi({
      signals: async () => sampleSignals({ index_commit: currentCommit }),
      code: async (_pid, file, start = 1, end = 1) => {
        if (file === 'src/a.py' && start <= 25) return { file, start, end, text: 'from src.b import x' }
        throw Object.assign(new Error('not found'), { code: 'file_not_found' })
      },
      getNode: async (_pid, nodeId) => {
        if (nodeId === 'src/a.py::fn_a#function') return { id: nodeId }
        throw Object.assign(new Error('unknown node'), { code: 'unknown_node' })
      }
    })

    const generateOneShot = vi.fn(async () => ({
      text: [
        'Đây là phân tích nâng cấp:',
        '```json',
        '{',
        '  "suggestions": [',
        '    {',
        '      "tier": 2,',
        '      "category": "architecture",',
        '      "priority": "P0",',
        '      "effort": "M",',
        '      "title": "Tách hợp đồng dùng chung để gỡ vòng lặp",',
        '      "problem": "src/a.py và src/b.py phụ thuộc chéo nhau.",',
        '      "recommendation": "Đưa kiểu dùng chung sang src/contracts.py.",',
        '      "steps": ["Tạo src/contracts.py", "Cập nhật import"],',
        '      "expected_impact": "Giảm coupling mô-đun",',
        '      "evidence": [',
        '        {"label": "src/a.py:12", "file": "src/a.py", "line": 12, "node_id": "src/a.py::fn_a#function"},',
        '        {"label": "fake.py:99", "file": "src/fake.py", "line": 99, "node_id": null},',
        '        {"label": "node-only", "file": null, "line": null, "node_id": "src/a.py::fn_a#function"},',
        '        {"label": "bad-node", "file": null, "line": null, "node_id": "missing#function"}',
        '      ],',
        '    }',
        '  ]',
        '}',
        '```'
      ].join('\n')
    }))

    const service = new AdvisorService({
      userDataDir: () => userData,
      api: () => fake.rootApi,
      requireConsent: async () => ({ modelLabel: 'opencode / gpt-free', generateOneShot })
    })

    const analyzed = await service.analyzeWithAi('proj-1', { scope: 'all', lang: 'vi' })
    expect(fake.rootApi.forModel).toHaveBeenCalled()
    expect(fake.forModelSignals).toHaveBeenCalledTimes(1)
    expect(generateOneShot).toHaveBeenCalledTimes(1)
    expect(analyzed.model_label).toBe('opencode / gpt-free')
    expect(analyzed.stale_against_graph).toBe(false)

    const aiSug = analyzed.suggestions.find((s) => s.source === 'ai_nex')
    expect(aiSug).toBeDefined()
    expect(aiSug?.tier).toBe(2)
    expect(aiSug?.priority).toBe('P0')
    expect(aiSug?.evidence).toHaveLength(4)
    expect(aiSug?.evidence[0]).toMatchObject({ file: 'src/a.py', line: 12, node_id: 'src/a.py::fn_a#function', verified: true })
    expect(aiSug?.evidence[1]).toMatchObject({ file: 'src/fake.py', line: 99, verified: false })
    expect(aiSug?.evidence[2]).toMatchObject({ node_id: 'src/a.py::fn_a#function', verified: true })
    expect(aiSug?.evidence[3]).toMatchObject({ node_id: null, verified: false })

    // Kiểm lưu bền trên đĩa và cập nhật trạng thái done/dismissed.
    const storedFile = join(userData, 'advisor', 'proj-1.json')
    expect(JSON.parse(readFileSync(storedFile, 'utf8')).version).toBe(1)

    const afterDone = await service.setStatus('proj-1', aiSug!.id, 'done')
    expect(afterDone.suggestions.find((s) => s.id === aiSug!.id)?.status).toBe('done')

    // Dựng instance mới giả lập khởi động lại app + commit đồ thị đã đổi -> stale_against_graph = true!
    currentCommit = 'b'.repeat(40)
    const restarted = new AdvisorService({
      userDataDir: () => userData,
      api: () => fake.rootApi,
      requireConsent: async () => ({ modelLabel: 'opencode / gpt-free', generateOneShot })
    })
    const reloaded = await restarted.getReport('proj-1')
    expect(reloaded.stale_against_graph).toBe(true)
    expect(reloaded.model_label).toBe('opencode / gpt-free')
    expect(reloaded.suggestions.find((s) => s.id === aiSug!.id)?.status).toBe('done')
  })

  it('parseAiSuggestions có fallback khi model trả gạch đầu dòng văn bản thay vì JSON', () => {
    const items = parseAiSuggestions(
      '- Tách tầng truy cập dữ liệu khỏi controller để giảm vi phạm kiến trúc.\n'
      + '- Bổ sung bộ kiểm thử tích hợp cho các luồng thanh toán trọng yếu.',
      'vi'
    )
    expect(items).toHaveLength(2)
    expect(items[0]?.source).toBe('ai_nex')
    expect(items[0]?.tier).toBe(2)
    expect(items[0]?.evidence).toEqual([])
  })

  it('cancel(pid) huỷ lượt generateOneShot đang chạy bằng AbortSignal', async () => {
    const userData = makeTempDir('ng-adv-abort-')
    const { rootApi } = makeFakeApi()
    let startedResolve!: () => void
    const started = new Promise<void>((r) => { startedResolve = r })

    const service = new AdvisorService({
      userDataDir: () => userData,
      api: () => rootApi,
      requireConsent: async () => ({
        modelLabel: 'openai / gpt-test',
        generateOneShot: ({ signal }) => new Promise((_resolve, reject) => {
          startedResolve()
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      })
    })

    const promise = service.analyzeWithAi('proj-1')
    await started
    service.cancel('proj-1')
    await expect(promise).rejects.toMatchObject({ code: 'ai_cancelled' })
  })

  it('chặn projectId độc hại và thư mục advisor bị symlink trỏ ra ngoài (H-04)', async () => {
    const base = makeTempDir('ng-adv-sec-')
    const userData = join(base, 'ud')
    const outside = join(base, 'outside')
    mkdirSync(userData, { recursive: true })
    mkdirSync(outside, { recursive: true })
    symlinkSync(outside, join(userData, 'advisor'), process.platform === 'win32' ? 'junction' : 'dir')

    const { rootApi } = makeFakeApi()
    const service = new AdvisorService({
      userDataDir: () => userData,
      api: () => rootApi,
      requireConsent: async () => ({ modelLabel: 'test', generateOneShot: async () => ({ text: '[]' }) })
    })

    await expect(service.setStatus('../evil', 'rule:1', 'done')).rejects.toMatchObject({ code: 'bad_param' })
    await expect(service.setStatus('proj-1', 'rule:1', 'done')).rejects.toMatchObject({ code: 'outside_project' })
  })
})
