import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountService, type AccountNexBackend } from '../../../src/main/features/agent/accounts'
import type { NexAttemptState, NexIntegration, NexModelEntry, NexOAuthAttempt } from '../../../src/main/features/agent/nex/client'
import type { NexProvider } from '../../../src/main/features/agent/nex/config'
import { NEX_FREE_ACCOUNT_ID, NEX_FREE_ENDPOINT, nexDestination } from '../../../src/main/features/agent/nex/destination'
import type { NexGenerateRequest, NexGenerateResult } from '../../../src/main/features/agent/nex/generate'
import { SecretStore, type SecretBox } from '../../../src/main/platform/settings'

// DNS giả: hostname công khai phân giải tới IP công khai; IP literal giữ nguyên để test chặn link-local.
vi.mock('node:dns/promises', () => ({
  lookup: async (host: string) => [{ address: /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host : '93.184.216.34', family: 4 }]
}))

const box: SecretBox = {
  available: () => true,
  encrypt: (s) => Buffer.from([...s].reverse().join('')).toString('base64'),
  decrypt: (b) => [...Buffer.from(b, 'base64').toString()].reverse().join('')
}

let base: string
const opens: string[] = []

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'ng-acc-'))
  opens.length = 0
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  rmSync(base, { recursive: true, force: true })
})

type FakeNexState = {
  integrations: NexIntegration[]
  models: NexModelEntry[]
  defaultModel: { providerID: string; id: string } | null
  oauthAttempts: Map<string, { state: NexAttemptState; providerId: string; onComplete?: () => void }>
  removedCredentials: string[]
  credentialsChangedCalls: number
  generateCalls: { req: NexGenerateRequest; customProvider?: NexProvider | null }[]
  generateImpl?: (req: NexGenerateRequest, customProvider?: NexProvider | null) => Promise<NexGenerateResult>
  startOAuthImpl?: (providerId: string, methodId: string) => Promise<NexOAuthAttempt>
  completeOAuthCalls: { providerId: string; attemptId: string; code?: string }[]
  cancelOAuthCalls: { providerId: string; attemptId: string }[]
}

const makeFakeNex = (init: Partial<Pick<FakeNexState, 'integrations' | 'models' | 'defaultModel'>> = {}): {
  state: FakeNexState
  backend: AccountNexBackend
} => {
  const state: FakeNexState = {
    integrations: init.integrations ?? [
      { id: 'opencode', name: 'OpenCode Console', methods: [{ id: 'device', type: 'oauth', label: 'Sign in with OpenCode' }, { type: 'key' }], connections: [] },
      { id: 'opencode-go', name: 'OpenCode Go', methods: [{ type: 'key' }], connections: [] },
      { id: 'openai', name: 'OpenAI', methods: [{ id: 'chatgpt-token-sharing', type: 'oauth', label: 'Sign in with ChatGPT' }, { type: 'key' }], connections: [] },
      { id: 'anthropic', name: 'Anthropic', methods: [{ type: 'key' }], connections: [] },
      { id: 'github-copilot', name: 'GitHub Copilot', methods: [{ id: 'device', type: 'oauth', label: 'GitHub Copilot' }], connections: [] }
    ],
    models: init.models ?? [
      { providerID: 'opencode', id: 'big-pickle', name: 'Big Pickle', cost: { input: 0, output: 0 }, limit: { context: 200_000, output: 16_384 }, capabilities: { input: ['text', 'image'], tools: true } },
      { providerID: 'opencode', id: 'deepseek-v4.1-flash-free', name: 'DeepSeek Flash Free', cost: { input: 0, output: 0 }, limit: { context: 128_000, output: 8_192 }, capabilities: { input: ['text'], tools: true } },
      { providerID: 'opencode-go', id: 'glm-5', name: 'GLM-5', cost: { input: 0.5, output: 1.5 }, limit: { context: 128_000, output: 8_192 }, capabilities: { input: ['text'], tools: true } },
      { providerID: 'openai', id: 'gpt-5', name: 'GPT-5', cost: { input: 2, output: 8 }, limit: { context: 256_000, output: 16_384 }, capabilities: { input: ['text', 'image'], tools: true } },
      { providerID: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', cost: { input: 3, output: 15 }, limit: { context: 200_000, output: 16_384 }, capabilities: { input: ['text', 'image'], tools: true } }
    ],
    defaultModel: init.defaultModel === undefined ? { providerID: 'opencode', id: 'big-pickle' } : init.defaultModel,
    oauthAttempts: new Map(),
    removedCredentials: [],
    credentialsChangedCalls: 0,
    generateCalls: [],
    completeOAuthCalls: [],
    cancelOAuthCalls: []
  }

  let seq = 0
  const backend: AccountNexBackend = {
    listIntegrations: async () => state.integrations,
    listModels: async () => state.models,
    defaultModel: async () => state.defaultModel,
    startOAuth: async (providerId, methodId) => {
      if (state.startOAuthImpl) return state.startOAuthImpl(providerId, methodId)
      const attemptID = `att_${++seq}`
      state.oauthAttempts.set(attemptID, { state: { status: 'complete' }, providerId })
      const integration = state.integrations.find((i) => i.id === providerId)
      if (integration) {
        integration.connections = [{ type: 'credential', id: `cred_${seq}`, label: `user-${seq}@example.com`, method: 'oauth' }]
      }
      return { attemptID, url: `https://auth.openai.com/authorize?attempt=${attemptID}`, instructions: 'Hoàn tất trong trình duyệt', mode: 'auto' }
    },
    oauthStatus: async (_providerId, attemptId) => state.oauthAttempts.get(attemptId)?.state ?? { status: 'failed', message: 'Không tìm thấy phiên' },
    completeOAuth: async (providerId, attemptId, code) => {
      state.completeOAuthCalls.push({ providerId, attemptId, code })
      const entry = state.oauthAttempts.get(attemptId)
      if (entry) {
        entry.state = { status: 'complete' }
        entry.onComplete?.()
      }
    },
    cancelOAuth: async (providerId, attemptId) => {
      state.cancelOAuthCalls.push({ providerId, attemptId })
      state.oauthAttempts.delete(attemptId)
    },
    removeCredential: async (credentialId) => {
      state.removedCredentials.push(credentialId)
      for (const integration of state.integrations) {
        integration.connections = integration.connections.filter((c) => c.id !== credentialId)
      }
    },
    generate: async (req, customProvider) => {
      state.generateCalls.push({ req, customProvider })
      if (state.generateImpl) return state.generateImpl(req, customProvider)
      return { text: 'pong', inputTokens: 10, outputTokens: 2 }
    },
    onCredentialsChanged: async () => { state.credentialsChangedCalls++ }
  }

  return { state, backend }
}

const make = async (over: {
  notify?: (e: unknown) => void
  notice?: (m: string) => void
  ask?: (p: unknown) => Promise<string | null>
  secretBox?: SecretBox
  modelsChanged?: (providerId: string) => void
  onConsentRevoked?: (providerId: string) => void
  nex?: AccountNexBackend
} = {}) => {
  const prefs = join(base, 'prefs.json')
  const svc = await AccountService.create({
    dataDir: base, prefsFile: prefs,
    secrets: new SecretStore(join(base, 'ai-key.json'), over.secretBox ?? box),
    openExternal: (url) => opens.push(url),
    notify: over.notify ?? (() => {}),
    notice: over.notice ?? (() => {}),
    ask: over.ask ?? (async () => 'answer'),
    modelsChanged: over.modelsChanged ?? (() => {}),
    ...(over.onConsentRevoked ? { onConsentRevoked: over.onConsentRevoked } : {}),
    ...(over.nex ? { nex: over.nex } : {})
  })
  return { svc, prefs }
}

/** Quét mọi tệp dưới dataDir, báo nếu chứa chuỗi bí mật dạng thường. */
const scan = (needle: string): string[] => {
  const hits: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (readFileSync(p).includes(needle)) hits.push(p)
    }
  }
  walk(base)
  return hits
}

describe('AccountService (Nex / OpenCode 2.4.1 — R2c)', () => {
  it('setApiKey lưu bản mã hoá trong safeStorage, không ghi khoá dạng thường ra đĩa và bơm qua builtinProviderEnv()', async () => {
    const { state, backend } = makeFakeNex()
    const { svc } = await make({ nex: backend })
    const key = 'sk-secret-khong-tren-dia'
    await svc.setApiKey('anthropic', key)
    expect(scan(key)).toEqual([])
    expect(JSON.parse(readFileSync(join(base, 'ai-key.json'), 'utf8')).anthropic).toBeTruthy()
    expect(svc.builtinProviderEnv()).toEqual({ ANTHROPIC_API_KEY: key })
    expect(state.credentialsChangedCalls).toBe(1)
  })

  it('khởi động lại: khoá được nạp lại, listProviders báo hasKey', async () => {
    const { backend } = makeFakeNex()
    const { svc: first } = await make({ nex: backend })
    await first.setApiKey('anthropic', 'sk-again')
    const { svc } = await make({ nex: backend })
    const list = await svc.listProviders()
    expect(list.find((p) => p.id === 'anthropic')).toMatchObject({ hasKey: true, oauth: false, custom: false, authMethods: ['api_key'] })
    expect(svc.builtinProviderEnv()).toEqual({ ANTHROPIC_API_KEY: 'sk-again' })
  })

  it('model miễn phí OpenCode là lựa chọn mặc định khi người dùng chưa cấu hình tài khoản nào', async () => {
    const { backend } = makeFakeNex()
    const { svc } = await make({ nex: backend })
    const selected = await svc.ensureSelectionReady()
    expect(selected).toEqual({ provider: 'opencode', id: 'big-pickle' })
    expect(svc.isFreeOpencodeModel(selected)).toBe(true)
    expect(svc.selectedModelPricing()).toBe('free')
    const target = await svc.getConsentTarget()
    expect(target).toEqual({
      runtime: 'nex',
      provider: 'opencode',
      baseUrl: NEX_FREE_ENDPOINT,
      accountId: NEX_FREE_ACCOUNT_ID,
      freeTier: true
    })
  })

  it('chọn Big Pickle ngay lần gửi đầu khi danh mục OpenCode ban đầu rỗng', async () => {
    const { backend } = makeFakeNex()
    vi.spyOn(backend, 'listModels').mockResolvedValueOnce([])
    vi.spyOn(backend, 'defaultModel').mockResolvedValueOnce(null)
    const { svc } = await make({ nex: backend })

    await expect(svc.ensureSelectionReady()).resolves.toEqual({ provider: 'opencode', id: 'big-pickle' })
    await expect(svc.getConsentTarget()).resolves.toMatchObject({
      provider: 'opencode', accountId: NEX_FREE_ACCOUNT_ID, freeTier: true
    })
  })

  it('[NEX-consent-identity] hai tài khoản OAuth khác nhau của cùng provider có accountId khác nhau, không dùng chung consent; đăng xuất xoá sạch consent', async () => {
    const revoked: string[] = []
    const { state, backend } = makeFakeNex()
    const { svc } = await make({ nex: backend, onConsentRevoked: (id) => revoked.push(id) })
    await svc.refreshCatalog()

    // Đăng nhập Tài khoản A (cred_A) trên OpenAI
    state.integrations.find((i) => i.id === 'openai')!.connections = [
      { type: 'credential', id: 'cred_A', label: 'alice@example.com', method: 'oauth' }
    ]
    await svc.refreshCatalog()
    svc.selectModel('openai', 'gpt-5')
    const targetA = (await svc.getConsentTarget())!
    expect(targetA).toMatchObject({ runtime: 'nex', provider: 'openai', baseUrl: 'nex-account:openai', accountId: expect.any(String) })
    await svc.grantConsent('proj-1', targetA)
    await expect(svc.hasConsent('proj-1', targetA)).resolves.toBe(true)

    // Đổi sang Tài khoản B (cred_B) trên cùng provider OpenAI → accountId khác → consent của A KHÔNG áp cho B!
    state.integrations.find((i) => i.id === 'openai')!.connections = [
      { type: 'credential', id: 'cred_B', label: 'bob@example.com', method: 'oauth' }
    ]
    await svc.refreshCatalog()
    const targetB = (await svc.getConsentTarget())!
    expect(targetB.accountId).not.toBe(targetA.accountId)
    await expect(svc.hasConsent('proj-1', targetA)).rejects.toMatchObject({ code: 'ai_provider_changed' })
    await expect(svc.hasConsent('proj-1', targetB)).resolves.toBe(false)

    // Cấp consent cho B rồi đăng xuất → consent tự bị xoá khỏi prefs và gọi onConsentRevoked!
    await svc.grantConsent('proj-1', targetB)
    await expect(svc.hasConsent('proj-1', targetB)).resolves.toBe(true)
    await svc.logout('openai')
    expect(state.removedCredentials).toContain('cred_B')
    expect(revoked).toContain('openai')
    // Sau đăng xuất, aiConsent trên đĩa không còn mục nào của openai.
    const rawPrefs = JSON.parse(readFileSync(join(base, 'prefs.json'), 'utf8')) as { aiConsent?: string[] }
    expect((rawPrefs.aiConsent ?? []).some((item) => item.includes('"openai"'))).toBe(false)
  })

  it('[NEX-consent-identity] tầng miễn phí OpenCode tách biệt consent với tài khoản OpenCode đã nhập API key', async () => {
    const { backend } = makeFakeNex()
    const { svc } = await make({ nex: backend })
    await svc.ensureSelectionReady()
    const freeTarget = (await svc.getConsentTarget())!
    expect(freeTarget).toMatchObject({ provider: 'opencode', baseUrl: NEX_FREE_ENDPOINT, accountId: NEX_FREE_ACCOUNT_ID, freeTier: true })
    await svc.grantConsent('p1', freeTarget)
    await expect(svc.hasConsent('p1', freeTarget)).resolves.toBe(true)

    // Người dùng lưu API key OpenCode → hết free tier, consent cũ bị thu hồi và target mới khác hẳn!
    await svc.setApiKey('opencode', 'oc_sk_paid_user_key')
    svc.selectModel('opencode', 'big-pickle')
    const paidTarget = (await svc.getConsentTarget())!
    expect(paidTarget.freeTier).toBeUndefined()
    expect(paidTarget.accountId).not.toBe(NEX_FREE_ACCOUNT_ID)
    await expect(svc.hasConsent('p1', freeTarget)).rejects.toMatchObject({ code: 'ai_provider_changed' })
    await expect(svc.hasConsent('p1', paidTarget)).resolves.toBe(false)
  })

  it('saveCustomProvider baseUrl sai → bad_param; hợp lệ → listModels có model đó', async () => {
    const { svc } = await make()
    await expect(svc.saveCustomProvider({ id: 'smoke', label: 'S', baseUrl: 'ftp://x', model: 'fake' }))
      .rejects.toMatchObject({ code: 'bad_param' })
    process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER = '1'
    try {
      await svc.saveCustomProvider({ id: 'smoke', label: 'Smoke', baseUrl: 'http://127.0.0.1:9/v1', model: 'fake' })
    } finally {
      delete process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER
    }
    expect((await svc.listModels()).find((m) => m.provider === 'smoke' && m.id === 'fake')).toBeTruthy()
    const providers = await svc.listProviders()
    expect(providers.find((p) => p.id === 'smoke')).toMatchObject({ custom: true, label: 'Smoke' })
  })

  it('listModels không nạp lại danh mục khi đã nạp: hai lần gọi liên tiếp chỉ chạm backend một lần', async () => {
    const { state, backend } = makeFakeNex()
    const listIntegrations = vi.spyOn(backend, 'listIntegrations')
    const listBackendModels = vi.spyOn(backend, 'listModels')
    const { svc } = await make({ nex: backend })

    const first = await svc.listModels()
    const integrationsAfterFirst = listIntegrations.mock.calls.length
    const modelsAfterFirst = listBackendModels.mock.calls.length
    const second = await svc.listModels()

    expect(integrationsAfterFirst).toBeGreaterThan(0)
    expect(modelsAfterFirst).toBeGreaterThan(0)
    expect(listIntegrations.mock.calls.length).toBe(integrationsAfterFirst)
    expect(listBackendModels.mock.calls.length).toBe(modelsAfterFirst)
    expect(second).toEqual(first)
    expect(state.models.length).toBeGreaterThan(0)
  })

  it('listModels đồng thời (panel kích hoạt): chỉ nạp danh mục một lần', async () => {
    const { backend } = makeFakeNex()
    const listIntegrations = vi.spyOn(backend, 'listIntegrations')
    const { svc } = await make({ nex: backend })

    await Promise.all([svc.listModels(), svc.listModels()])

    expect(listIntegrations.mock.calls.length).toBe(1)
  })

  it('refreshCatalog gọi sau thay đổi không bám vào lượt nạp cũ đang chạy', async () => {
    const { backend } = makeFakeNex()
    const listModels = backend.listModels.bind(backend)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const spy = vi.spyOn(backend, 'listModels').mockImplementationOnce(async () => {
      const before = await listModels()
      await gate
      return before
    })
    const { svc } = await make({ nex: backend })

    const stale = svc.refreshCatalog()
    await vi.waitFor(() => expect(spy).toHaveBeenCalled())
    spy.mockImplementation(async () => [...(await listModels()), { providerID: 'opencode', id: 'sau-thay-doi', name: 'Sau thay đổi' }])
    const fresh = svc.refreshCatalog()
    release()
    await Promise.all([stale, fresh])

    expect((await svc.listModels()).map((m) => m.id)).toContain('sau-thay-doi')
  })

  it('listModels nạp lại khi lần trước chưa lấy được model nào', async () => {
    const { backend } = makeFakeNex()
    const listModels = backend.listModels.bind(backend)
    const spy = vi.spyOn(backend, 'listModels').mockRejectedValue(new Error('sidecar chưa sẵn sàng'))
    const { svc } = await make({ nex: backend })

    await svc.listModels()
    spy.mockImplementation(listModels)

    expect((await svc.listModels()).length).toBeGreaterThan(0)
  })

  it('chặn HTTP công khai và IP link-local/private, kể cả khi có cờ dev cho localhost', async () => {
    const { svc } = await make()
    await expect(svc.saveCustomProvider({ id: 'pub', label: 'P', baseUrl: 'http://api.example.com/v1', model: 'm' }))
      .rejects.toMatchObject({ code: 'bad_param' })
    await expect(svc.saveCustomProvider({ id: 'link', label: 'L', baseUrl: 'http://169.254.169.254/latest', model: 'm' }))
      .rejects.toMatchObject({ code: 'bad_param' })
    await expect(svc.saveCustomProvider({ id: 'priv', label: 'R', baseUrl: 'https://10.0.0.5/v1', model: 'm' }))
      .rejects.toMatchObject({ code: 'bad_param' })
    process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER = '1'
    try {
      await expect(svc.saveCustomProvider({ id: 'link2', label: 'L', baseUrl: 'http://169.254.169.254/latest', model: 'm' }))
        .rejects.toMatchObject({ code: 'bad_param' })
    } finally {
      delete process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER
    }
    expect((await svc.listProviders()).filter((p) => p.custom)).toHaveLength(0)
  })

  it('không đăng ký lại provider tuỳ chỉnh không an toàn từ cấu hình cũ', async () => {
    writeFileSync(join(base, 'prefs.json'), JSON.stringify({
      aiCustomProviders: [{ id: 'old', label: 'Old', baseUrl: 'http://169.254.169.254/v1', model: 'm' }]
    }))
    const { svc } = await make()
    expect((await svc.listProviders()).find((p) => p.id === 'old')).toBeUndefined()
  })

  it('di trú cấu hình cũ một lần, không nhân đôi khi chạy lại', async () => {
    writeFileSync(join(base, 'prefs.json'), JSON.stringify({ aiBaseUrl: 'https://old.example/v1', aiModel: 'm-cũ', aiConsent: ['p1|old.example'] }))
    writeFileSync(join(base, 'ai-key.json'), JSON.stringify({ key: box.encrypt('sk-cũ') }))
    const { svc, prefs } = await make()
    const providers = await svc.listProviders()
    expect(providers.find((p) => p.id === 'custom-1')).toMatchObject({ custom: true, hasKey: true })
    expect(svc.getSelectedModel()).toEqual({ provider: 'custom-1', id: 'm-cũ' })
    await expect(svc.hasConsent('p1', (await svc.getConsentTarget())!)).resolves.toBe(false)
    const { svc: again } = await make()
    expect((await again.listProviders()).filter((p) => p.id === 'custom-1')).toHaveLength(1)
    expect(JSON.parse(readFileSync(prefs, 'utf8')).aiCustomProviders).toHaveLength(1)
  })

  it('removeApiKey xoá cả bản mã hoá và thu hồi consent', async () => {
    const revoked: string[] = []
    const { backend } = makeFakeNex()
    const { svc } = await make({ nex: backend, onConsentRevoked: (id) => revoked.push(id) })
    await svc.setApiKey('anthropic', 'sk-remove')
    await svc.removeApiKey('anthropic')
    expect(JSON.parse(readFileSync(join(base, 'ai-key.json'), 'utf8')).anthropic).toBeUndefined()
    expect((await svc.listProviders()).find((p) => p.id === 'anthropic')?.hasKey).toBe(false)
    expect(revoked).toContain('anthropic')
  })

  it('selectModel chọn được và báo modelsChanged; chọn model lạ → bad_param', async () => {
    const changed = vi.fn()
    const { svc } = await make({ modelsChanged: changed })
    await svc.saveCustomProvider({ id: 'c1', label: 'C', baseUrl: 'https://a.example/v1', model: 'm1' })
    changed.mockClear()
    svc.selectModel('c1', 'm1')
    expect(svc.getSelectedModel()).toEqual({ provider: 'c1', id: 'm1' })
    expect(changed).toHaveBeenCalledWith('c1')
    changed.mockClear()
    expect(() => svc.selectModel('c1', 'm-không')).toThrow(expect.objectContaining({ code: 'bad_param' }))
    expect(changed).not.toHaveBeenCalled()
  })

  it('đổi API key cùng endpoint làm consent cũ hết hiệu lực, accountId ổn định sau restart', async () => {
    const { svc } = await make()
    await svc.saveCustomProvider({ id: 'account-test', label: 'Account', baseUrl: 'https://example.com/v1', model: 'm' }, 'first-key-123456')
    svc.selectModel('account-test', 'm')
    const before = (await svc.getConsentTarget())!
    const identity = svc.sessionIdentity()
    await svc.grantConsent('project', before)
    await svc.setApiKey('account-test', 'second-key-123456')
    const after = (await svc.getConsentTarget())!
    expect(after.accountId).not.toBe(before.accountId)
    expect(svc.sessionIdentity()).not.toBe(identity)
    expect(scan('first-key-123456')).toEqual([])
    expect(scan('second-key-123456')).toEqual([])
    await expect(svc.hasConsent('project', before)).rejects.toMatchObject({ code: 'ai_provider_changed' })
    await expect(svc.hasConsent('project', after)).resolves.toBe(false)
    const { svc: restarted } = await make()
    expect((await restarted.getConsentTarget())!.accountId).toBe(after.accountId)
  })

  it('đổi origin custom không mang key cũ sang máy chủ mới; cùng origin vẫn giữ key', async () => {
    const { svc } = await make()
    const p = { id: 'local', label: 'Local', baseUrl: 'https://old.example/v1', model: 'm' }
    await svc.saveCustomProvider(p, 'sk-old-origin-only')
    await svc.saveCustomProvider({ ...p, baseUrl: 'https://old.example/v2' })
    expect(svc.hasKey('local')).toBe(true)
    await svc.saveCustomProvider({ ...p, baseUrl: 'https://new.example/v1' })
    expect(svc.hasKey('local')).toBe(false)
  })

  it('ID custom không thay thế provider có sẵn và dùng nhầm key của provider đó', async () => {
    const { svc } = await make()
    await svc.setApiKey('openai', 'sk-openai-only')
    await expect(svc.saveCustomProvider({
      id: 'openai', label: 'Endpoint khác', baseUrl: 'https://other.example/v1', model: 'm'
    })).rejects.toMatchObject({ code: 'bad_param' })
    expect((await svc.listProviders()).find((p) => p.id === 'openai')).toMatchObject({ custom: false, hasKey: true })
  })

  it('loginOAuth đi qua OpenCode integration API, mở URL và không che khuất OAuth bằng API key cũ', async () => {
    const { state, backend } = makeFakeNex()
    const { svc } = await make({ nex: backend })
    await svc.setApiKey('openai', 'sk-saved-key')
    expect(svc.builtinProviderEnv().OPENAI_API_KEY).toBe('sk-saved-key')

    await svc.loginOAuth('openai')
    expect(opens.some((url) => url.startsWith('https://auth.openai.com/'))).toBe(true)
    expect(svc.isUsingOAuth('openai')).toBe(true)
    // Khi đang dùng OAuth, API key cũ không được bơm qua env để tránh che khuất phiên OAuth.
    expect(svc.builtinProviderEnv().OPENAI_API_KEY).toBeUndefined()

    // Sau đăng xuất OAuth, API key đã lưu dùng lại ngay trong builtinProviderEnv().
    await svc.logout('openai')
    expect(state.removedCredentials.length).toBeGreaterThan(0)
    expect(svc.isUsingOAuth('openai')).toBe(false)
    expect(svc.builtinProviderEnv().OPENAI_API_KEY).toBe('sk-saved-key')
  })

  it('loginOAuth hỗ trợ chế độ dán mã thủ công (paste: true → completeOAuth)', async () => {
    const { state, backend } = makeFakeNex()
    state.startOAuthImpl = async (providerId) => {
      const attemptID = 'att_paste'
      state.oauthAttempts.set(attemptID, {
        state: { status: 'pending' },
        providerId,
        onComplete: () => {
          state.integrations.find((i) => i.id === providerId)!.connections = [
            { type: 'credential', id: 'cred_paste', label: 'pasted', method: 'oauth' }
          ]
        }
      })
      return { attemptID, url: 'https://auth.openai.com/paste', instructions: 'Dán mã', mode: 'code', paste: true }
    }
    const { svc } = await make({ nex: backend, ask: async () => 'manual-code-123' })
    await svc.loginOAuth('openai')
    expect(state.completeOAuthCalls).toEqual([{ providerId: 'openai', attemptId: 'att_paste', code: 'manual-code-123' }])
    expect(svc.isUsingOAuth('openai')).toBe(true)
  })

  it('không cho đăng nhập Anthropic OAuth qua chat NexGraph', async () => {
    const { backend } = makeFakeNex()
    const { svc } = await make({ nex: backend })
    await expect(svc.loginOAuth('anthropic')).rejects.toMatchObject({ code: 'bad_param' })
    expect((await svc.listProviders()).find((p) => p.id === 'anthropic')?.oauth).toBe(false)
  })

  it('[P0-13] lọc và chặn hoàn toàn claude-agent ở mọi entrypoint dù sidecar có trả về', async () => {
    const { state, backend } = makeFakeNex()
    state.integrations.push({
      id: 'claude-agent',
      name: 'Claude Agent',
      methods: [{ id: 'claude-login', type: 'external', label: 'Claude Code' }],
      connections: [{ type: 'credential', id: 'cred_claude', label: 'claude@example.com', method: 'oauth' }]
    })
    state.models.push({
      providerID: 'claude-agent',
      id: 'claude-sonnet-4-5',
      name: 'Claude Sonnet 4.5',
      cost: { input: 3, output: 15 },
      limit: { context: 200_000, output: 16_384 },
      capabilities: { input: ['text', 'image'], tools: true }
    })
    const { svc, prefs } = await make({ nex: backend })
    const models = await svc.listModels()
    expect(models.some((m) => m.provider === 'claude-agent')).toBe(false)
    expect(() => svc.selectModel('claude-agent', 'claude-sonnet-4-5')).toThrow(expect.objectContaining({ code: 'bad_param' }))
    await expect(svc.setApiKey('claude-agent', 'sk-blocked')).rejects.toMatchObject({ code: 'bad_param' })
    expect(svc.modelRuntime.getModel('claude-agent', 'claude-sonnet-4-5')).toBeUndefined()

    // Ngay cả khi prefs cũ trên đĩa có lưu claude-agent, getSelectedModel, ensureSelectionReady, nexDestination và getConsentTarget đều không trả claude-agent.
    writeFileSync(prefs, JSON.stringify({
      aiSelectedModel: { provider: 'claude-agent', id: 'claude-sonnet-4-5' },
      nexSelectedModel: { provider: 'claude-agent', id: 'claude-sonnet-4-5' }
    }))
    expect(svc.getSelectedModel()).not.toMatchObject({ provider: 'claude-agent' })
    await expect(svc.ensureSelectionReady()).resolves.toEqual({ provider: 'opencode', id: 'big-pickle' })
    expect(nexDestination(svc)).toMatchObject({ provider: 'opencode', model: 'big-pickle' })
    expect(nexDestination({
      ...svc,
      nexSelectedModel: () => ({ provider: 'claude-agent', id: 'claude-sonnet-4-5' }),
      getSelectedModel: () => ({ provider: 'claude-agent', id: 'claude-sonnet-4-5' }),
      nexProviderFor: () => null,
      nexProvider: () => null,
      modelRuntime: { getModel: () => undefined },
      hasConsent: async () => false
    })).toBeNull()
    await expect(svc.getConsentTarget()).resolves.toMatchObject({ provider: 'opencode', freeTier: true })
  })

  it('test() đi qua Nex cho cả model miễn phí OpenCode lẫn provider tuỳ chỉnh và cảnh báo context quá nhỏ', async () => {
    const { state, backend } = makeFakeNex()
    const { svc } = await make({ nex: backend })
    // Mặc định chọn model miễn phí OpenCode → freeOpencode: true
    await expect(svc.test()).resolves.toMatchObject({ ok: true, capabilities: { streaming: true, tools: true } })
    expect(state.generateCalls[0].req.freeOpencode).toBe(true)
    expect(state.generateCalls[0].req.model).toEqual({ providerID: 'opencode', id: 'big-pickle' })

    // Provider tuỳ chỉnh có contextWindow quá nhỏ → cảnh báo contextWarning
    await svc.saveCustomProvider({ id: 'tiny', label: 'Tiny', baseUrl: 'https://example.com/v1', model: 'm-tiny', contextWindow: 4096 }, 'sk-tiny')
    svc.selectModel('tiny', 'm-tiny')
    const r = await svc.test()
    expect(r).toMatchObject({ ok: true, contextWarning: 4096 })
    expect(state.generateCalls[1].req.freeOpencode).toBe(false)
    expect(state.generateCalls[1].customProvider).toMatchObject({ id: 'tiny', baseUrl: 'https://example.com/v1', model: 'm-tiny' })
  })

  it('directTransportConfig() hỗ trợ 3 REST adapters (openai_compat/anthropic/gemini) có API key / Ollama, từ chối OAuth và free tier', async () => {
    const { backend } = makeFakeNex({
      integrations: [
        { id: 'opencode', name: 'OpenCode Console', methods: [{ id: 'device', type: 'oauth', label: 'Sign in with OpenCode' }, { type: 'key' }], connections: [] },
        { id: 'anthropic', name: 'Anthropic', methods: [{ type: 'key' }], connections: [] },
        { id: 'google', name: 'Google', methods: [{ type: 'key' }], connections: [] }
      ],
      models: [
        { providerID: 'opencode', id: 'big-pickle', name: 'Big Pickle', cost: { input: 0, output: 0 }, limit: { context: 200_000, output: 16_384 }, capabilities: { input: ['text', 'image'], tools: true } },
        { providerID: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', cost: { input: 3, output: 15 }, limit: { context: 200_000, output: 16_384 }, capabilities: { input: ['text', 'image'], tools: true } },
        { providerID: 'google', id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', cost: { input: 0.1, output: 0.4 }, limit: { context: 1_000_000, output: 8_192 }, capabilities: { input: ['text', 'image'], tools: true } }
      ]
    })
    const { svc } = await make({ nex: backend })
    await svc.ensureSelectionReady()
    await expect(svc.directTransportConfig()).rejects.toMatchObject({ code: 'ai_not_configured' })

    await svc.saveCustomProvider({ id: 'c-direct', label: 'Direct', baseUrl: 'https://direct.example/v1', model: 'm1' }, 'sk-direct')
    svc.selectModel('c-direct', 'm1')
    await expect(svc.directTransportConfig()).resolves.toEqual({
      kind: 'direct', base_url: 'https://direct.example/v1', api_key: 'sk-direct', model: 'm1', provider: 'openai_compat'
    })

    // Built-in Anthropic & Google API key: chọn đúng REST adapter tương ứng (1B).
    await svc.setApiKey('anthropic', 'sk-ant-test')
    svc.selectModel('anthropic', 'claude-sonnet-4-5')
    await expect(svc.directTransportConfig()).resolves.toEqual({
      kind: 'direct', base_url: 'https://api.anthropic.com/v1', api_key: 'sk-ant-test', model: 'claude-sonnet-4-5', provider: 'anthropic'
    })

    await svc.setApiKey('google', 'AIzaTestKey123')
    svc.selectModel('google', 'gemini-2.5-flash')
    await expect(svc.directTransportConfig()).resolves.toEqual({
      kind: 'direct', base_url: 'https://generativelanguage.googleapis.com/v1beta', api_key: 'AIzaTestKey123', model: 'gemini-2.5-flash', provider: 'gemini'
    })
  })

  it('Ollama local khám phá model, đọc context/công cụ, lưu và mở lại không cần cờ dev', async () => {
    const { svc } = await make()
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      return new Response(JSON.stringify(url.endsWith('/api/tags')
        ? { models: [{ name: 'coder:7b', size: 4200000000 }] }
        : { capabilities: ['completion', 'tools'], parameters: 'num_ctx 32768\n', model_info: { 'qwen3.context_length': 32768 } }))
    })
    expect(await svc.discoverLocal()).toEqual([{ id: 'coder:7b', label: 'coder:7b', sizeBytes: 4200000000 }])
    await svc.connectLocal('http://127.0.0.1:11434/v1', 'coder:7b')
    expect(svc.getSelectedModel()).toEqual({ provider: 'ollama-local', id: 'coder:7b' })
    expect((await svc.listModels()).find((m) => m.provider === 'ollama-local')).toMatchObject({
      contextWindow: 32768, maxTokens: 8192, supportsTools: true, pricing: 'local', cost: { input: null, output: null }
    })
    expect(request).toHaveBeenCalledWith('http://127.0.0.1:11434/api/show', expect.objectContaining({ method: 'POST', redirect: 'error' }))
    const { svc: restarted } = await make()
    expect((await restarted.listProviders()).find((p) => p.id === 'ollama-local')).toMatchObject({ kind: 'local', authMethods: ['none'] })
    expect(restarted.selectedModelPricing()).toBe('local')
  })

  it('Ollama chỉ chấp nhận loopback, không dò IP riêng/public hoặc URL chứa credential', async () => {
    const { svc } = await make()
    const request = vi.spyOn(globalThis, 'fetch')
    for (const url of ['http://10.0.0.2:11434/v1', 'http://169.254.169.254/v1', 'https://example.com/v1', 'http://u:p@localhost:11434/v1']) {
      await expect(svc.discoverLocal(url)).rejects.toMatchObject({ code: 'bad_param' })
    }
    expect(request).not.toHaveBeenCalled()
  })

  it('OpenCode Go có trong listProviders với authMethods api_key, lưu khoá mã hoá và đọc model từ OpenCode sidecar', async () => {
    const { backend } = makeFakeNex()
    const { svc } = await make({ nex: backend })
    const list = await svc.listProviders()
    expect(list.find((p) => p.id === 'opencode-go')).toMatchObject({
      label: 'OpenCode Go', hasKey: false, oauth: false, custom: false, authMethods: ['api_key']
    })
    await svc.setApiKey('opencode-go', 'oc_sk_test_go')
    expect(scan('oc_sk_test_go')).toEqual([])
    expect((await svc.listProviders()).find((p) => p.id === 'opencode-go')?.hasKey).toBe(true)
    expect((await svc.listModels()).some((m) => m.provider === 'opencode-go' && m.id === 'glm-5')).toBe(true)
    expect(svc.builtinProviderEnv().OPENCODE_API_KEY).toBe('oc_sk_test_go')
  })
})
