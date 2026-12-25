import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineApi, EngineApiError } from '../src/main/platform/engine/api'
import { subscribeEvents } from '../src/main/platform/engine/events'
import { startEngine, type EngineHandle } from '../src/main/platform/engine/launcher'
import { toIpcResult } from '../src/main/platform/ipc-result'
import type { EngineEvent } from '@nexgraph/contracts/graph-types'

const fake = {
  command: process.execPath,
  args: [fileURLToPath(new URL('./fixtures/fake-engine.mjs', import.meta.url))]
}
let h: EngineHandle
let api: EngineApi

beforeEach(async () => {
  h = await startEngine(fake, { dataDir: mkdtempSync(join(tmpdir(), 'ng-')), env: { ...process.env, FAKE_MODE: 'ok' } })
  api = new EngineApi(h)
})
afterEach(async () => h.stop())

describe('EngineApi', () => {
  it('opens a project with a unicode path intact', async () => {
    const p = await api.openProject('/Đồ án/ứng dụng app')
    expect(p.project_id).toBe('p1')
    expect(p.path).toBe('/Đồ án/ứng dụng app')
  })

  it('lists projects and starts/cancels jobs', async () => {
    expect((await api.listProjects())[0].name).toBe('demo')
    expect(await api.startIndex('p1')).toMatchObject({ job_id: 'j1' })
    expect(await api.cancelJob('j1')).toEqual({ cancelled: true })
  })

  it('sends neighbors query with comma-joined types', async () => {
    const r = (await api.neighbors('p1', { node: 'lib/a.dart#file', types: ['CALLS', 'IMPORTS'], direction: 'out', depth: 2, limit: 50 })) as unknown as {
      query: Record<string, string>
    }
    expect(r.query).toEqual({ node: 'lib/a.dart#file', types: 'CALLS,IMPORTS', direction: 'out', depth: '2', limit: '50' })
  })

  it('encodes node ids containing / :: and # in the path', async () => {
    const id = 'lib/services/auth_service.dart::AuthService.login#method'
    expect((await api.getNode('p1', id)).id).toBe(id)
  })

  it('throws EngineApiError with the engine error code', async () => {
    const err = await api.neighbors('p1', { node: 'nope' }).catch((e) => e)
    expect(err).toBeInstanceOf(EngineApiError)
    expect(err.code).toBe('unknown_node')
    expect(err.status).toBe(404)
    const bad = await api.openProject('/missing').catch((e) => e)
    expect(bad.code).toBe('bad_path')
  })

  it('subscribeEvents receives events (including one split across packets) and can be cancelled', async () => {
    const got: EngineEvent[] = []
    let closed = false
    const stop = subscribeEvents(h, (e) => got.push(e), () => (closed = true))
    await new Promise((r) => setTimeout(r, 400))
    stop()
    expect(got.map((e) => e.type)).toEqual(['job_progress', 'graph_updated', 'changes_updated'])
    await new Promise((r) => setTimeout(r, 50))
    expect(closed).toBe(false) // huỷ chủ động không gọi onClose
  })
})

describe('EngineApi: search, architecture, scan', () => {
  it('search encodes unicode and spaces, joins kinds, sends limit', async () => {
    const hits = (await api.search('p1', 'đăng nhập LoginScreen', { kinds: ['method', 'class'], limit: 30 })) as unknown as {
      score: number
      query: Record<string, string>
    }[]
    expect(hits).toHaveLength(2)
    expect(hits[0].score).toBeGreaterThan(hits[1].score)
    expect(hits[0].query).toEqual({ q: 'đăng nhập LoginScreen', kinds: 'method,class', limit: '30' })
    expect(await api.search('p1', 'nope')).toEqual([])
  })

  it('search gửi mode semantic/hybrid, bỏ trống với keyword', async () => {
    const semantic = (await api.search('p1', 'thanh toán', { mode: 'semantic' })) as unknown as { query: Record<string, string> }[]
    expect(semantic[0].query).toEqual({ q: 'thanh toán', mode: 'semantic' })
    const hybrid = (await api.search('p1', 'thanh toán', { limit: 5, mode: 'hybrid' })) as unknown as { query: Record<string, string> }[]
    expect(hybrid[0].query).toEqual({ q: 'thanh toán', limit: '5', mode: 'hybrid' })
    const keyword = (await api.search('p1', 'thanh toán', { mode: 'keyword' })) as unknown as { query: Record<string, string> }[]
    expect(keyword[0].query).toEqual({ q: 'thanh toán' })
  })

  it('semantic-search: trạng thái, cấu hình, tải model, nhúng và huỷ gọi đúng đường dẫn', async () => {
    expect(await api.semanticSearchStatus('p1')).toMatchObject({ method: 'GET', path: '/v1/projects/p1/semantic-search' })
    expect(await api.semanticSearchConfigure('p1', true, 1.5)).toMatchObject({
      method: 'PUT', path: '/v1/projects/p1/semantic-search', body: { enabled: true, weight: 1.5 }
    })
    expect(await api.semanticSearchConfigure('p1', false)).toMatchObject({ body: { enabled: false } })
    expect(await api.semanticSearchStartIndex('p1')).toMatchObject({ method: 'POST', path: '/v1/projects/p1/semantic-search/index' })
    expect(await api.semanticSearchStartIndex('p1', true)).toMatchObject({ query: { force: 'true' } })
    expect(await api.semanticSearchCancelIndex('p1')).toMatchObject({ method: 'POST', path: '/v1/projects/p1/semantic-search/index/cancel' })
    expect(await api.semanticSearchStartDownload('p1')).toMatchObject({ method: 'POST', path: '/v1/projects/p1/semantic-search/download' })
    expect(await api.semanticSearchCancelDownload('p1')).toMatchObject({ method: 'POST', path: '/v1/projects/p1/semantic-search/download/cancel' })
  })

  it('search surfaces bad_param from the engine', async () => {
    const err = await api.search('p1', '"').catch((e) => e)
    expect(err).toBeInstanceOf(EngineApiError)
    expect(err.code).toBe('bad_param')
  })

  it('architecture omits parent at the root and encodes it otherwise', async () => {
    const root = (await api.architecture('p1')) as unknown as { parent: unknown; received_parent: string | null }
    expect(root.parent).toBeNull()
    expect(root.received_parent).toBeNull()
    const sub = (await api.architecture('p1', 'dir:lib/màn hình')) as unknown as { parent: { id: string }; received_parent: string }
    expect(sub.received_parent).toBe('dir:lib/màn hình')
    expect(sub.parent.id).toBe('dir:lib/màn hình')
    const err = await api.architecture('p1', 'dir:nope').catch((e) => e)
    expect(err.code).toBe('unknown_block')
  })

  it('archEvidence sends from, to and limit', async () => {
    const ev = await api.archEvidence('p1', 'dir:lib/screens', 'dir:lib/services', 20)
    expect(ev[0].line).toBe(12)
    const sent = new URLSearchParams(ev[0].file)
    expect(Object.fromEntries(sent)).toEqual({ from: 'dir:lib/screens', to: 'dir:lib/services', limit: '20' })
    const err = await api.archEvidence('p1', 'dir:nope', 'dir:lib').catch((e) => e)
    expect(err.code).toBe('unknown_block')
  })

  it('scan returns top_dirs', async () => {
    const s = await api.scan('p1')
    expect(s.large).toBe(true)
    expect(s.top_dirs[1]).toEqual({ path: 'lib/Đồ án', files: 3000 })
  })

  it('startIndex sends a JSON body only when a subdir is given', async () => {
    expect(await api.startIndex('p1')).toMatchObject({ job_id: 'j1', received_body: null })
    expect(await api.startIndex('p1', { subdir: 'lib/Đồ án' })).toMatchObject({ received_body: { subdir: 'lib/Đồ án' } })
  })
})

describe('EngineApi: refresh and changes', () => {
  it('refresh posts to the project and returns the engine summary', async () => {
    expect(await api.refresh('p1')).toMatchObject({ status: 'ok', changed: 1 })
    expect(await api.refresh('p1')).toMatchObject({ received_count: 2 })
  })

  it('changes sends refresh=false only when asked and returns the report', async () => {
    const a = (await api.changes('p1')) as unknown as { base: string; query: Record<string, string> }
    expect(a.base).toBe('git_head')
    expect(a.query).toEqual({})
    const b = (await api.changes('p1', { refresh: false })) as unknown as { query: Record<string, string> }
    expect(b.query).toEqual({ refresh: 'false' })
    const err = await api.changes('nope').catch((e) => e)
    expect(err.code).toBe('unknown_project')
  })
})

describe('toIpcResult', () => {
  it('wraps success and keeps engine error codes across the IPC boundary', async () => {
    expect(await toIpcResult(async () => 5)).toEqual({ ok: true, data: 5 })
    const e = await toIpcResult(async () => {
      throw new EngineApiError(404, 'unknown_node', 'Không có nút')
    })
    expect(e).toEqual({ ok: false, error: { code: 'unknown_node', message: 'Không có nút' } })
    const other = await toIpcResult(async () => {
      throw new Error('boom')
    })
    expect(other).toEqual({ ok: false, error: { code: 'internal', message: 'Máy chủ nội bộ gặp lỗi. Vui lòng thử lại.' } })
  })
})

type Echo = { method: string; path: string; query: Record<string, string>; body: unknown }
const echo = (p: Promise<unknown>): Promise<Echo> => p as Promise<Echo>

describe('EngineApi: F10 wave 1 routes', () => {
  it('report is a GET', async () => {
    expect(await echo(api.report('p1'))).toMatchObject({ method: 'GET', path: '/v1/projects/p1/report' })
  })

  it('DESK-LANG: report, tour và export nhận ngôn ngữ giao diện', async () => {
    // Không có `lang` thì giữ nguyên hành vi cũ (engine tự lấy mặc định).
    expect(await echo(api.report('p1'))).toMatchObject({ query: {} })
    expect(await echo(api.tour('p1'))).toMatchObject({ query: {} })
    expect(await echo(api.report('p1', 'en'))).toMatchObject({ method: 'GET', path: '/v1/projects/p1/report', query: { lang: 'en' } })
    expect(await echo(api.tour('p1', 'vi'))).toMatchObject({ method: 'GET', path: '/v1/projects/p1/tour', query: { lang: 'vi' } })
    const e = await echo(api.exportGraph('p1', 'callflow_html', { kind: 'all' }, '/tmp/Đồ án', 'vi'))
    expect(e.body).toMatchObject({ format: 'callflow_html', lang: 'vi' })
  })

  it('paths posts node ids with snake_case options', async () => {
    const r = await echo(api.paths('p1', ['a#file', 'b#file'], { maxHops: 3, directed: false }))
    expect(r).toMatchObject({ method: 'POST', path: '/v1/projects/p1/paths' })
    expect(r.body).toEqual({ node_ids: ['a#file', 'b#file'], max_hops: 3, directed: false })
    expect((await echo(api.paths('p1', ['a', 'b']))).body).toEqual({ node_ids: ['a', 'b'] })
  })

  it('impactOf sends the node id and anchor/diff_scope via GET query parameters', async () => {
    const id = 'lib/a.dart::A.run#method'
    expect(await echo(api.impactOf('p1', id))).toMatchObject({ method: 'GET', query: { node: id } })
    const anchor = { kind: 'diff_line' as const, file: 'src/a.ts', line: 12, side: 'left' as const, ref: 'HEAD~1' }
    expect(await echo(api.impactOf('p1', undefined, { anchor, diffScope: 'staged' }))).toMatchObject({
      method: 'GET',
      query: { anchor: JSON.stringify(anchor), diff_scope: 'staged' }
    })
  })

  it('affected posts to /affected, clamps depth to 1..3 and rejects empty seed', async () => {
    const rDefault = await echo(api.affected('p1', { seed: 'D' }))
    expect(rDefault.method).toBe('POST')
    expect(rDefault.path).toBe('/v1/projects/p1/affected')
    expect(rDefault.body).toEqual({ seed: 'D', depth: 3 })

    const rClampedMax = await echo(api.affected('p1', {
      seed: ['D', 'E'],
      depth: 6,
      relation_filter: ['CALLS', 'HTTP_CALLS'],
      exclude_hubs: true,
      exclude_hubs_percentile: 95,
      include_http: true
    }))
    expect(rClampedMax.body).toEqual({
      seed: ['D', 'E'],
      depth: 3,
      relation_filter: ['CALLS', 'HTTP_CALLS'],
      exclude_hubs: true,
      exclude_hubs_percentile: 95,
      include_http: true
    })

    const rClampedMin = await echo(api.affected('p1', { seed: 'D', depth: 0 }))
    expect(rClampedMin.body).toEqual({ seed: 'D', depth: 1 })

    for (const bad of [{ seed: '' }, { seed: '   ' }, { seed: [] }, { seed: ['D', ''] }, { seed: 'D', depth: Number.NaN }]) {
      await expect(api.affected('p1', bad as never)).rejects.toMatchObject({ status: 400, code: 'bad_param' })
    }
  })

  it('ask posts the question and options', async () => {
    const r = await echo(api.ask('p1', 'đăng nhập ở đâu', { depth: 3, budget: 500, mode: 'dfs' }))
    expect(r.body).toEqual({ question: 'đăng nhập ở đâu', depth: 3, budget: 500, mode: 'dfs' })
  })

  it('recluster posts to communities', async () => {
    expect(await echo(api.recluster('p1'))).toMatchObject({ method: 'POST', path: '/v1/projects/p1/communities' })
  })

  it('tools reads which external tools are installed', async () => {
    expect(await api.tools()).toEqual({ ffmpeg: true, faster_whisper: false, git: true, gh: false, yt_dlp: false })
  })

  it('startIndex sends document and media flags', async () => {
    expect(await api.startIndex('p1', { includeDocs: true })).toMatchObject({ received_body: { include_docs: true } })
    expect(await api.startIndex('p1', { includeDocs: true, includeMedia: true })).toMatchObject({ received_body: { include_docs: true, include_media: true } })
    expect(await api.startIndex('p1', { includeDocs: false, includeMedia: false })).toMatchObject({ received_body: { include_docs: false, include_media: false } })
    expect(await api.startIndex('p1', { graphifyCompat: true })).toMatchObject({ received_body: { graphify_compat: true } })
    expect(await api.startIndex('p1', { graphifyCompat: false })).toMatchObject({ received_body: { graphify_compat: false } })
    expect((await api.startIndex('p1', { exclude: ['a/'] }) as unknown as { received_body: object }).received_body).toEqual({ exclude: ['a/'] })
  })

  it('startIndex sends extra sources; DSN only when PostgreSQL is on (W11)', async () => {
    const body = async (o: Parameters<EngineApi['startIndex']>[1], dsn?: string) =>
      ((await api.startIndex('p1', o, dsn)) as unknown as { received_body: Record<string, unknown> }).received_body
    expect(await body({ sources: { cargo: true, scipFiles: ['a.json'] } }, 'postgresql://x'))
      .toEqual({ sources: { cargo: true, manifests: false, scip_files: ['a.json'], mcp_files: [] } })
    expect(await body({ sources: { postgres: true } }, 'postgresql://x'))
      .toEqual({ sources: { cargo: false, manifests: false, scip_files: [], mcp_files: [], postgres_dsn: 'postgresql://x' } })
  })

  it('startIndex sends exclude patterns', async () => {
    expect(await api.startIndex('p1', { exclude: ['vendor/', '*.g.dart'] })).toMatchObject({ received_body: { exclude: ['vendor/', '*.g.dart'] } })
    expect(await api.startIndex('p1', { subdir: 'lib', exclude: [] })).toMatchObject({ received_body: { subdir: 'lib' } })
  })

  it('exportGraph and pushGraph post format, scope and target', async () => {
    const e = await echo(api.exportGraph('p1', 'obsidian', { kind: 'community', value: 'com:2' }, '/tmp/Đồ án'))
    expect(e.body).toEqual({ format: 'obsidian', scope: { kind: 'community', value: 'com:2' }, out_dir: '/tmp/Đồ án' })
    const p = await echo(api.pushGraph('p1', { target: 'neo4j', uri: 'bolt://localhost:7687', user: 'neo4j', password: 'x', scope: { kind: 'all' } }))
    expect(p).toMatchObject({ path: '/v1/projects/p1/export/push', body: { target: 'neo4j', uri: 'bolt://localhost:7687' } })
  })

  it('flows builds query string with unicode q, kind and limit', async () => {
    const r = await echo(api.flows('p 1', { q: 'đăng nhập', kind: 'route', limit: 5 }))
    expect(r.path).toBe('/v1/projects/p%201/flows')
    expect(r.query).toEqual({ q: 'đăng nhập', kind: 'route', limit: '5' })
  })

  it('map and cycles build their query strings', async () => {
    const m = await echo(api.map('p1', { parent: 'dir:src', detail: 400 }))
    expect(m.path).toBe('/v1/projects/p1/map')
    expect(m.query).toEqual({ parent: 'dir:src', detail: '400' })
    expect((await echo(api.cycles('p1', 20))).query).toEqual({ limit: '20' })
  })

  it('flow requests flow detail by id with optional view/include_boundaries/depth', async () => {
    const r = await echo(api.flow('p1', 7))
    expect(r.path).toBe('/v1/projects/p1/flows/7')
    expect(r.query).toEqual({})

    const rOpts = await echo(api.flow('p1', 7, { view: 'code_order', include_boundaries: true, depth: 3 }))
    expect(rOpts.path).toBe('/v1/projects/p1/flows/7')
    expect(rOpts.query).toEqual({ view: 'code_order', include_boundaries: 'true', depth: '3' })
  })

  it('topoOrder, edgeEvidence and getOverview pass M1.3c optional params cleanly', async () => {
    const t = await echo(api.topoOrder('p1', 'execution', 50, { goal: 'debug', flow_id: 7 }))
    expect(t.path).toBe('/v1/projects/p1/topo')
    expect(t.query).toEqual({ order: 'execution', limit: '50', goal: 'debug', flow_id: '7' })

    const ev = await echo(api.edgeEvidence('p1', { sourceId: 'a.ts::f#function', targetId: 'b.ts::g#function', line: 12 }))
    expect(ev.path).toBe('/v1/projects/p1/architecture/edge-evidence')
    expect(ev.query).toEqual({ source_id: 'a.ts::f#function', target_id: 'b.ts::g#function', line: '12' })

    const ov1 = await echo(api.getOverview('p1'))
    expect(ov1.path).toBe('/v1/projects/p1/overview')
    expect(ov1.query).toEqual({})

    const ov2 = await echo(api.getOverview('p1', { lang: 'en', goal: 'modify' }))
    expect(ov2.path).toBe('/v1/projects/p1/overview')
    expect(ov2.query).toEqual({ lang: 'en', goal: 'modify' })
  })

  it('testsFor requests GET /tests-for with encoded node_id', async () => {
    const r = await echo(api.testsFor('p1', 'src/orders.service.ts::confirmPayment#method'))
    expect(r.method).toBe('GET')
    expect(r.path).toBe('/v1/projects/p1/tests-for')
    expect(r.query).toEqual({ node_id: 'src/orders.service.ts::confirmPayment#method' })
  })

  it('flow rejects invalid flowId before issuing an HTTP request', async () => {
    for (const badId of [0, -1, 1.5, NaN, '7' as unknown as number]) {
      await expect(api.flow('p1', badId)).rejects.toMatchObject({ status: 400, code: 'bad_param' })
    }
  })

  it('getStudyPlan preserves feature_lessons and lessons returned by engine H01', async () => {
    const plan = await api.getStudyPlan('p1')
    expect(plan.feature_lessons).toHaveLength(1)
    expect(plan.feature_lessons?.[0]).toMatchObject({
      id: 'lesson-orders',
      feature_id: 'fg-orders',
      flow_id: 7,
      title: 'Luồng đặt hàng',
      goal: 'learn'
    })
    expect(plan.feature_lessons?.[0].steps?.[0]).toMatchObject({
      file: 'src/orders.ts',
      line_start: 10,
      line_end: 25
    })
    expect(plan.lessons).toHaveLength(1)
  })

  it('dbDfd chỉ thêm tham số khi khác mức 1 và mã hoá id tiến trình', async () => {
    const plain = await echo(api.dbDfd('p1'))
    expect(plain.path).toBe('/v1/projects/p1/database/dfd')
    expect(plain.query).toEqual({})
    expect((await echo(api.dbDfd('p1', 1))).query).toEqual({})
    expect((await echo(api.dbDfd('p1', 0))).query).toEqual({ level: '0' })
    const split = await echo(api.dbDfd('p 1', 2, 'proc:dir:src/api&x'))
    expect(split.path).toBe('/v1/projects/p%201/database/dfd')
    expect(split.query).toEqual({ level: '2', process: 'proc:dir:src/api&x' })
  })

  it('M2.1-int: scan/startIndex/stats/node/implementations/scip/flow/semanticTwin/symbolProfile/outline/grep/context forward Wave 1 options', async () => {
    const scanned = (await api.scan('p1', {
      subdir: 'src',
      exclude: ['dist/'],
      policyExclude: ['secret/'],
      includeGlobs: ['src/**/*.ts', 'lib/*.ts'],
      includeDocs: true
    })) as unknown as { query: Record<string, string>; queryAll: Record<string, string[]> }
    expect(scanned.query.subdir).toBe('src')
    expect(scanned.query.include_docs).toBe('true')
    expect(scanned.queryAll).toEqual({
      exclude: ['dist/'],
      policy_exclude: ['secret/'],
      include_globs: ['src/**/*.ts', 'lib/*.ts']
    })

    const started = (await api.startIndex('p1', {
      includeGlobs: ['src/**'],
      scopeSnapshot: { subdir: null, precisionMode: 'standard' }
    })) as unknown as { received_body: Record<string, unknown> }
    expect(started.received_body).toEqual({
      include_globs: ['src/**'],
      scope_snapshot: { subdir: null, precisionMode: 'standard' }
    })

    const st = (await api.stats('p1', { sections: ['preflight', 'scip', 'health'] })) as unknown as { query: Record<string, string> }
    expect(st.query).toEqual({ sections: 'preflight,scip,health' })

    const nd = (await api.getNode('p1', 'src/a.ts::fn#function', {
      sections: ['scip', 'twin', 'profile'],
      anchor: 'src/a.ts:5',
      readingLevel: 'technical'
    })) as unknown as { query: Record<string, string> }
    expect(nd.query).toEqual({ sections: 'scip,twin,profile', anchor: 'src/a.ts:5', reading_level: 'technical' })

    const nb = (await api.neighbors('p1', { node: 'src/a.ts::IAuth#class', relations: ['implementations'] })) as unknown as { query: Record<string, string> }
    expect(nb.query).toEqual({ node: 'src/a.ts::IAuth#class', relations: 'implementations' })

    const impls = await echo(api.implementations('p1', { node: 'src/a.ts::IAuth#class', line: 10, argCount: 2 }))
    expect(impls.path).toBe('/v1/projects/p1/implementations')
    expect(impls.query).toEqual({ node: 'src/a.ts::IAuth#class', line: '10', arg_count: '2' })

    const scip = await echo(api.scipStats('p1'))
    expect(scip.path).toBe('/v1/projects/p1/scip')

    const fl = await echo(api.flow('p1', 7, { view: 'code_order', include_guards: true, include_effects: true }))
    expect(fl.query).toEqual({ view: 'code_order', include_guards: 'true', include_effects: 'true' })

    const twinFile = await echo(api.semanticTwin('p1', { file: 'src/a.ts' }))
    expect(twinFile.path).toBe('/v1/projects/p1/flows/twin')
    expect(twinFile.query).toEqual({ file: 'src/a.ts' })
    await expect(api.semanticTwin('p1', {})).rejects.toMatchObject({ status: 400, code: 'bad_param' })
    await expect(api.semanticTwin('p1', { nodeId: 'x', file: 'y' })).rejects.toMatchObject({ status: 400, code: 'bad_param' })

    const prof = await echo(api.symbolProfile('p1', { label: 'load', file: 'a.py', kind: 'function', readingLevel: 'technical' }))
    expect(prof.path).toBe('/v1/projects/p1/symbol-profile')
    expect(prof.query).toEqual({ label: 'load', file: 'a.py', kind: 'function', reading_level: 'technical' })

    const outl = await echo(api.fileOutline('p1', 'src/a.ts', { offset: 5, limit: 50 }))
    expect(outl.path).toBe('/v1/projects/p1/files/read')
    expect(outl.query).toEqual({ path: 'src/a.ts', view: 'outline', offset: '5', limit: '50' })

    const grep = await echo(api.fileGrep('p1', { pattern: 'login', include: '*.ts', literal: true, enclosing: true }))
    expect(grep.path).toBe('/v1/projects/p1/files/grep')
    expect(grep.query).toEqual({ pattern: 'login', include: '*.ts', literal: 'true', enclosing: 'true' })

    const ctx = await echo(api.context('p1', '', 4000, {
      sections: 'excerpts',
      excerpts: [{ file: 'src/a.ts', start_line: 1, end_line: 5 }],
      offset: 0,
      byteBudget: 2048
    }))
    expect(ctx.path).toBe('/v1/projects/p1/context')
    expect(ctx.body).toEqual({
      question: '',
      budget: 4000,
      sections: 'excerpts',
      excerpts: [{ file: 'src/a.ts', start_line: 1, end_line: 5 }],
      offset: 0,
      byte_budget: 2048
    })

    const archLogic = (await api.architecture('p1', { view: 'logic', focus: 'dir:src' })) as unknown as { query: Record<string, string> }
    expect(archLogic.query).toEqual({ view: 'logic', focus: 'dir:src' })

    const comm = await echo(api.community('p1', 'c1', { includeBoundary: true }))
    expect(comm.path).toBe('/v1/projects/p1/communities/c1')
    expect(comm.query).toEqual({ include_boundary: 'true' })

    const callers = await echo(api.callers('p1', { node: 'a.ts::fn#function', depth: 2, limit: 50, crossCheck: true }))
    expect(callers.path).toBe('/v1/projects/p1/callers')
    expect(callers.query).toEqual({ node: 'a.ts::fn#function', depth: '2', limit: '50', cross_check: 'true' })

    const explained = (await api.search('p1', 'pay', { explain: true })) as unknown as Array<{ query: Record<string, string> }>
    expect(explained[0].query).toEqual({ q: 'pay', explain: 'true' })

    const ast = await echo(api.astSearch('p1', 'pay($ARG)', { lang: 'ts', captures: true, context: 2, excludePattern: 'old($ARG)' }))
    expect(ast.path).toBe('/v1/projects/p1/search/ast')
    expect(ast.body).toEqual({ pattern: 'pay($ARG)', lang: 'ts', captures: true, context: 2, exclude_pattern: 'old($ARG)' })

    const tf = await echo(api.testsFor('p1', 'a.ts::fn#function', { includePaths: true }))
    expect(tf.path).toBe('/v1/projects/p1/tests-for')
    expect(tf.query).toEqual({ node_id: 'a.ts::fn#function', include_paths: 'true' })

    const imp = await echo(api.impactOf('p1', 'a.ts::fn#function', {
      anchor: { kind: 'diff_line', node_id: 'a.ts::fn#function', file: 'a.ts', line: 5 },
      diffScope: 'unstaged'
    }))
    expect(imp.method).toBe('GET')
    expect(imp.path).toBe('/v1/projects/p1/impact')
    expect(imp.body).toBeNull()
    expect(imp.query).toEqual({
      node: 'a.ts::fn#function',
      anchor: JSON.stringify({ kind: 'diff_line', node_id: 'a.ts::fn#function', file: 'a.ts', line: 5 }),
      diff_scope: 'unstaged'
    })
  })

  it('M2.3-int: paths, cycles, topoOrder, study trails, challenges và localWiki gửi đúng query/body', async () => {
    const p = await echo(api.paths('p1', ['a', 'b'], { maxHops: 4, directed: true, alternatives: 3, relations: ['CALLS'], direction: 'out' }))
    expect(p.path).toBe('/v1/projects/p1/paths')
    expect(p.body).toEqual({
      node_ids: ['a', 'b'],
      max_hops: 4,
      directed: true,
      alternatives: 3,
      relations: ['CALLS'],
      direction: 'out'
    })

    const cyc = await echo(api.cycles('p1', {
      limit: 10,
      scope: 'module',
      relations: ['IMPORTS', 'CALLS'],
      excludeEdges: [['a.ts', 'b.ts']],
      includeDetails: true,
      partialScan: false
    }))
    expect(cyc.path).toBe('/v1/projects/p1/cycles')
    expect(cyc.query).toEqual({
      limit: '10',
      scope: 'module',
      relations: 'IMPORTS,CALLS',
      exclude_edges: '[["a.ts","b.ts"]]',
      include_details: 'true',
      partial_scan: 'false'
    })

    const topo = await echo(api.topoOrder('p1', 'build', 50, {
      goal: 'debug',
      flow_id: 2,
      scope: 'module',
      direction: 'build',
      excludeTypeOnly: true,
      excludeEdges: ['e1']
    }))
    expect(topo.path).toBe('/v1/projects/p1/topo')
    expect(topo.query).toEqual({
      order: 'build',
      limit: '50',
      goal: 'debug',
      flow_id: '2',
      scope: 'module',
      direction: 'build',
      exclude_type_only: 'true',
      exclude_edges: '["e1"]'
    })

    const saved = await echo(api.saveTrail('p1', { title: 'T1', steps: [], current_step: 0, path: [] }))
    expect(saved.method).toBe('POST')
    expect(saved.path).toBe('/v1/projects/p1/study/trails')

    const updated = await echo(api.saveTrail('p1', { id: 't1', title: 'T1', steps: [], current_step: 0, path: [] }))
    expect(updated.method).toBe('PUT')
    expect(updated.path).toBe('/v1/projects/p1/study/trails/t1')

    const resStep = await echo(api.resolveTrailStep('p1', 't1', 0, 'n1'))
    expect(resStep.path).toBe('/v1/projects/p1/study/trails/t1/steps/0/resolve')
    expect(resStep.body).toEqual({ chosen_node_id: 'n1' })

    const reb = await echo(api.rebindTrail('p1', 't1'))
    expect(reb.method).toBe('POST')
    expect(reb.path).toBe('/v1/projects/p1/study/trails/t1/rebind')

    const grade = await echo(api.gradeChallenge('p1', 'ch-1', 'n1', { currentRevision: 'rev-1', lang: 'vi' }))
    expect(grade.path).toBe('/v1/projects/p1/study/challenges/ch-1/grade')
    expect(grade.body).toEqual({ submitted_node_id: 'n1', current_revision: 'rev-1', lang: 'vi' })

    const wiki = await echo(api.localWiki('p1', { changedFiles: ['src/a.ts'], lang: 'vi' }))
    expect(wiki.path).toBe('/v1/projects/p1/pages/wiki')
    expect(wiki.query).toEqual({ lang: 'vi', changed_files: 'src/a.ts' })
  })
})
