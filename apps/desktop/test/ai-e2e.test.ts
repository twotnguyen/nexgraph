// Kiểm đầu-cuối phiên agent (Nex / OpenCode 2.4.1 thật) với engine Python thật + LLM giả.
// Chạy: NEXGRAPH_E2E=1 pnpm --filter @nexgraph/desktop test ai-e2e
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AgentEvent } from '@nexgraph/contracts/agent-types'
import { AccountService } from '../src/main/features/agent/accounts'
import { createNexSession } from '../src/main/features/agent/nex/runtime'
import { resolveNexBinary } from '../src/main/features/agent/nex/sidecar'
import { AgentService } from '../src/main/features/agent/session'
import { EngineApi } from '../src/main/platform/engine/api'
import { startEngine, type EngineCommand, type EngineHandle } from '../src/main/platform/engine/launcher'
import { resolveEngineCommand } from '../src/main/platform/engine/resolve-command'
import { SecretStore } from '../src/main/platform/settings'
// @ts-expect-error mjs không có kiểu
import { createFakeLlm } from '../scripts/fake-llm.mjs'

const run = process.env.NEXGRAPH_E2E ? describe : describe.skip
const repo = resolve(__dirname, '../../..')

function findNexBinary(): string {
  const exe = process.platform === 'win32' ? 'opencode.exe' : 'opencode'
  const devBin = join(repo, 'apps/desktop/build-resources/opencode', exe)
  const bin = process.env.NEX_OPENCODE_BIN
    ?? (existsSync(devBin) ? devBin : resolveNexBinary({ env: process.env, isPackaged: false, resourcesPath: '' }))
  if (!bin) throw new Error('Không tìm thấy binary Nex (OpenCode) để chạy ai-e2e')
  return bin
}

run('AI end-to-end (Nex + engine thật + LLM giả)', () => {
  let h: EngineHandle
  let engineCmd: EngineCommand
  let engineDataDir: string
  let tempRoot: string
  let llm: ReturnType<typeof createFakeLlm>
  let pid: string
  beforeAll(async () => {
    process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER = '1' // LLM giả chạy trên 127.0.0.1
    tempRoot = mkdtempSync(join(tmpdir(), 'ng-e2e-'))
    engineDataDir = join(tempRoot, 'data')
    cpSync(join(repo, 'engine/tests/fixtures/flow_app'), join(tempRoot, 'proj'), { recursive: true })
    engineCmd = resolveEngineCommand({ isPackaged: false, resourcesPath: '', repoRoot: repo })
    h = await startEngine(engineCmd, { dataDir: engineDataDir, env: process.env })
    const api = new EngineApi(h)
    pid = (await api.openProject(join(tempRoot, 'proj'))).project_id
    const { job_id } = await api.startIndex(pid)
    let state = ''
    for (;;) {
      const job = await (await fetch(`${h.baseUrl}/v1/jobs/${job_id}`, { headers: { Authorization: `Bearer ${h.token}` } })).json() as { state: string; error?: string }
      state = job.state
      if (['done', 'error', 'cancelled'].includes(job.state)) {
        if (job.state !== 'done') throw new Error(`Lập chỉ mục flow_app thất bại: ${job.state} (${job.error ?? ''})`)
        break
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(state).toBe('done')
    llm = createFakeLlm()
    await new Promise<void>((r) => llm.listen(0, '127.0.0.1', r))
  }, 120_000)
  afterAll(async () => {
    llm?.closeAllConnections?.()
    llm?.close()
    await h?.stop()
    delete process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER
    if (tempRoot) {
      try { rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* Windows handle release */ }
    }
  })

  it('hỏi luồng đăng nhập: gọi list_flows, trace_flow; trích dẫn thật hợp lệ, trích dẫn bịa bị đánh dấu', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-e2e-s-'))
    const binPath = findNexBinary()
    const accounts = await AccountService.create({
      dataDir: dir, prefsFile: join(dir, 'p.json'),
      secrets: new SecretStore(join(dir, 'k.json'), { available: () => true, encrypt: (s) => s, decrypt: (s) => s }),
      openExternal: () => {}, notify: () => {}, notice: () => {}, modelsChanged: () => {}, ask: async () => null
    })
    await accounts.saveCustomProvider({ id: 'fake', label: 'Fake', baseUrl: `http://127.0.0.1:${llm.address().port}/v1`, model: 'fake' })
    accounts.selectModel('fake', 'fake')
    const target = (await accounts.getConsentTarget())!
    await accounts.grantConsent(pid, target)
    const events: AgentEvent[] = []
    const sidecarLogs: string[] = []
    const sessions: { getMcpStatus?: () => unknown }[] = []
    const svc = new AgentService({
      api: new EngineApi(h),
      dataDir: dir,
      accounts: async () => accounts,
      rootOf: async () => (await new EngineApi(h).listProjects()).find((p) => p.project_id === pid)!.path,
      emit: (_p, e) => events.push(e),
      createSession: async (spec) => {
        const s = await createNexSession(spec, {
          dataDir: engineDataDir,
          nexDataDir: join(dir, 'nex'),
          isPackaged: false,
          resourcesPath: '',
          engineCommand: () => engineCmd,
          getProvider: async () => accounts.nexProvider(),
          env: {
            ...(process.env.UV_CACHE_DIR ? { UV_CACHE_DIR: process.env.UV_CACHE_DIR } : {}),
            ...(process.env.UV_PYTHON_INSTALL_DIR ? { UV_PYTHON_INSTALL_DIR: process.env.UV_PYTHON_INSTALL_DIR } : {})
          },
          log: (line) => { if (sidecarLogs.length < 40) sidecarLogs.push(line) },
          binPath
        })
        sessions.push(s as { getMcpStatus?: () => unknown })
        return s
      }
    })
    try {
      await svc.prompt(pid, 'luồng đăng nhập chạy thế nào?', target)
    } finally {
      await svc.closeAll()
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* Windows handle release */ }
    }
    const mcpStatus = sessions.at(-1)?.getMcpStatus?.()
    const diag = `mcp=${JSON.stringify(mcpStatus)} logs=${JSON.stringify(sidecarLogs.slice(-10))}`
    expect(mcpStatus, diag).toEqual({ name: 'nexgraph', status: 'connected' })
    const rawTools = events
      .filter((e) => e.type === 'tool' && e.status === 'start')
      .map((e) => (e as { name: string }).name)
    expect(rawTools, diag).toEqual(['nexgraph_list_flows', 'nexgraph_trace_flow'])
    // Usage/task telemetry may follow completion; inspect the terminal result,
    // rather than coupling success to the last event in the stream.
    const done = events.findLast((e) => e.type === 'done' || e.type === 'error')
    expect(done?.type, diag).toBe('done')
    if (done?.type !== 'done') throw new Error(`Lượt hỏi không hoàn tất thành công (${diag})`)
    const usage = events.findLast((e) => e.type === 'usage')
    expect(usage).toMatchObject({ type: 'usage', usage: { costUsd: null } })
    if (usage?.type === 'usage') {
      expect(Number.isFinite(usage.usage.inputTokens)).toBe(true)
      expect(usage.usage.inputTokens).toBeGreaterThanOrEqual(0)
      expect(usage.usage.outputTokens).toBeGreaterThanOrEqual(0)
    }
    const valid = done.citations.filter((c) => c.valid)
    expect(valid.length, `${diag} done.text=${JSON.stringify(done.text)} citations=${JSON.stringify(done.citations)}`).toBeGreaterThanOrEqual(3)
    expect(done.citations.find((c) => c.file === 'khong-co.ts')).toMatchObject({ valid: false, reason: 'file_not_found' })
    expect(valid[0].file).toBe('app.py')
  }, 120_000)
})
