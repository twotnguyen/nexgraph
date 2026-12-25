// F4 mục 1 (A2-F1): context window của nhà cung cấp tuỳ chỉnh + kiểm tra cấu hình Nex.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  evaluateCompactionTrigger,
  normalizeContextUsage,
  resolveCompactionThresholds
} from '../src/main/features/agent/context-window'
import { AccountService, CUSTOM_MODEL_SPEC, type AccountNexBackend } from '../src/main/features/agent/accounts'
import { nexAccountConfig, nexConfig, nexRuntimePolicyMetadata } from '../src/main/features/agent/nex/config'
import { contextWindowFailure, CONTEXT_WINDOW_MESSAGE } from '../src/main/features/agent/session'
import { SecretStore } from '../src/main/platform/settings'
import { fakeProvider, type Seen } from './fake-provider'

const KEY = 'sk-f4-provider-that'

describe('F4 mục 1 — context window provider tuỳ chỉnh (Nex)', () => {
  const seen: Seen = { bodies: [], paths: [], auth: [] }
  let llm: Awaited<ReturnType<typeof fakeProvider>>
  let base: string
  let root: string
  let dataDir: string

  beforeAll(async () => {
    process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER = '1'
    llm = await fakeProvider(seen)
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'ng-f4-context-')))
    root = join(base, 'proj')
    dataDir = join(base, 'data')
    mkdirSync(root)
    mkdirSync(dataDir)
    writeFileSync(join(root, 'a.py'), 'print(1)\n')
  }, 30_000)

  afterAll(async () => {
    await llm?.close()
    delete process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER
    rmSync(base, { recursive: true, force: true })
  })

  const fakeNex = (): AccountNexBackend => ({
    listIntegrations: async () => [],
    listModels: async () => [],
    defaultModel: async () => null,
    startOAuth: async () => ({ attemptID: 'a', url: 'https://auth.example' }),
    oauthStatus: async () => ({ status: 'pending' }),
    completeOAuth: async () => {},
    cancelOAuth: async () => {},
    removeCredential: async () => {},
    generate: async () => ({ text: 'pong', inputTokens: 10, outputTokens: 2 })
  })

  const account = async (): Promise<AccountService> => AccountService.create({
    dataDir, prefsFile: join(base, `prefs-${Math.random().toString(16).slice(2)}.json`),
    secrets: new SecretStore(join(base, 'key.json'), { available: () => true, encrypt: (s) => `enc:${s}`, decrypt: (s) => s.slice(4) }),
    openExternal: () => {}, notify: () => {}, notice: () => {}, modelsChanged: () => {}, ask: async () => null,
    nex: fakeNex()
  })

  it('model tuỳ chỉnh chưa khai báo dùng context window mặc định 128k, không phải 4096', async () => {
    const accounts = await account()
    await accounts.saveCustomProvider({ id: 'defaults', label: 'Defaults', baseUrl: 'https://example.com/v1', model: 'm' })
    const model = accounts.modelRuntime.getModel('defaults', 'm') as { contextWindow: number; maxTokens: number }
    expect(model.contextWindow).toBe(128_000)
    expect(model.maxTokens).toBe(4096)
    expect(CUSTOM_MODEL_SPEC('m').contextWindow).toBe(128_000)
  })

  it('lấy context_length từ /v1/models khi người dùng để trống ô context window và truyền sang nexConfig', async () => {
    const accounts = await account()
    await accounts.saveCustomProvider({ id: 'discover', label: 'Discover', baseUrl: llm.url, model: 'fake-1' }, KEY)
    expect(seen.paths.some((p) => p === 'GET /v1/models')).toBe(true)
    expect((accounts.modelRuntime.getModel('discover', 'fake-1') as { contextWindow: number }).contextWindow).toBe(65_536)
    accounts.selectModel('discover', 'fake-1')
    const cfg = nexConfig({
      root, engine: { command: 'engine', args: [] }, dataDir, configDir: join(base, 'cfg'),
      provider: accounts.nexProvider()!
    })
    const providers = cfg.providers as Record<string, { models: Record<string, { limit: { context: number } }> }>
    expect(providers.nexgraph.models['fake-1'].limit.context).toBe(65_536)
  })

  it('ô context window người dùng nhập thắng giá trị dò được, và không gọi /v1/models', async () => {
    const accounts = await account()
    const before = seen.paths.filter((p) => p.endsWith('/models')).length
    await accounts.saveCustomProvider({ id: 'explicit', label: 'Explicit', baseUrl: llm.url, model: 'fake-1', contextWindow: 20_000 }, KEY)
    expect(seen.paths.filter((p) => p.endsWith('/models')).length).toBe(before)
    expect((accounts.modelRuntime.getModel('explicit', 'fake-1') as { contextWindow: number }).contextWindow).toBe(20_000)
  })

  it('câu lỗi ngữ cảnh theo đúng cửa sổ: nhỏ thì chỉ model lớn hơn, đủ rộng thì giữ câu cũ', () => {
    expect(contextWindowFailure(6000)).toMatchObject({
      code: 'ai_context_small', message: 'Mô hình chỉ có 6000 token ngữ cảnh, không đủ cho system prompt + công cụ — chọn mô hình lớn hơn.'
    })
    expect(contextWindowFailure(8000)).toEqual({ code: 'ai_context_window', message: CONTEXT_WINDOW_MESSAGE })
    expect(contextWindowFailure(128_000)).toEqual({ code: 'ai_context_window', message: CONTEXT_WINDOW_MESSAGE })
  })

  it('MIN-46 M2: sửa provider khi /v1/models lỗi vẫn giữ contextWindow đã dò của cùng model', async () => {
    const accounts = await account()
    await accounts.saveCustomProvider({ id: 'keep', label: 'Keep', baseUrl: llm.url, model: 'fake-1' }, KEY)
    expect((accounts.modelRuntime.getModel('keep', 'fake-1') as { contextWindow: number }).contextWindow).toBe(65_536)
    const offline = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    try {
      await accounts.saveCustomProvider({ id: 'keep', label: 'Keep đổi tên', baseUrl: llm.url, model: 'fake-1' })
    } finally { offline.mockRestore() }
    accounts.selectModel('keep', 'fake-1')
    expect((await accounts.listModels()).find((m) => m.provider === 'keep')?.contextWindow).toBe(65_536)
    expect(accounts.selectedModelWindowKnown()).toBe(true)
  })

  it('MIN-46 M3: Kiểm tra kết nối cảnh báo ngay khi cửa sổ ngữ cảnh quá nhỏ', async () => {
    const small = await account()
    await small.saveCustomProvider({ id: 'small', label: 'Small', baseUrl: llm.url, model: 'fake-1', contextWindow: 6000 }, KEY)
    small.selectModel('small', 'fake-1')
    await expect(small.test()).resolves.toMatchObject({ ok: true, contextWarning: 6000 })
    const wide = await account()
    await wide.saveCustomProvider({ id: 'wide', label: 'Wide', baseUrl: llm.url, model: 'fake-1' }, KEY)
    wide.selectModel('wide', 'fake-1')
    const wideResult = await wide.test()
    expect(wideResult).toMatchObject({ ok: true })
    expect(wideResult.contextWarning).toBeUndefined()
  })

  it('G033 J07 & K10: normalizeContextUsage, compaction 2 ngưỡng và cô lập cấu hình thread', () => {
    expect(normalizeContextUsage({ tokens: 100, window: 0 })).toBeNull()
    expect(normalizeContextUsage({ inputTokens: 1200, outputTokens: 300, cacheReadTokens: 500, window: 65_536 })).toEqual({
      tokens: 2000,
      window: 65_536
    })

    const thresholds = resolveCompactionThresholds(128_000, {
      reserveTokens: 10_000,
      backgroundTokens: 25_000,
      modelOverrides: { 'small-m': { reserveTokens: 4_000, backgroundTokens: 12_000 } }
    }, 'small-m')
    expect(thresholds.reserveTokens).toBe(4_000)
    expect(thresholds.backgroundTokens).toBe(12_000)
    expect(evaluateCompactionTrigger(118_000, 128_000, thresholds, 'small-m').mode).toBe('background')
    expect(evaluateCompactionTrigger(125_000, 128_000, thresholds, 'small-m').mode).toBe('sync')

    const threadCfg = nexAccountConfig({
      root,
      engine: { command: 'engine', args: [] },
      dataDir,
      configDir: join(base, 'cfg-thread'),
      providerID: 'openai',
      model: 'gpt-5',
      threadOverrides: { thinking: { level: 'high', budgetTokens: 4096 } }
    })
    expect(threadCfg.thinking).toEqual({ level: 'high', budgetTokens: 4096 })
    expect(nexRuntimePolicyMetadata().threadModelIsolation).toBe(true)
  })
})
