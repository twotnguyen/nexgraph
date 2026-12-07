import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  userData: '', dataDir: '', root: '',
  piProvider: 'google', piModel: 'api-model',
  nexAvailable: true,
  nexSelected: { provider: 'openai', id: 'gpt-x' } as { provider: string; id: string } | null,
  piModels: vi.fn(), piTest: vi.fn(),
  piPrompt: vi.fn(), nexPrompt: vi.fn(),
  piFork: vi.fn(), nexFork: vi.fn(),
  piChanged: vi.fn(), nexChanged: vi.fn(),
  piSelect: vi.fn(), setApiKey: vi.fn(),
  piBusy: false, nexBusy: false
}))

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, isPackaged: false, getAppPath: () => h.userData },
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => h.handlers.set(channel, fn) },
  BrowserWindow: { fromWebContents: () => ({}) },
  dialog: {}, shell: {}, safeStorage: { isEncryptionAvailable: () => false }
}))
vi.mock('../src/main/platform/engine/api', async (original) => {
  const actual = await original<typeof import('../src/main/platform/engine/api')>()
  return { ...actual, EngineApi: class { listProjects() { return [{ project_id: 'p1', path: h.root }] } } }
})
vi.mock('../src/main/features/integrations/mcp-http', () => ({ McpHttpManager: class {} }))
vi.mock('../src/main/features/agent/nex/runtime', () => ({
  nexAvailable: () => h.nexAvailable,
  createNexSession: vi.fn()
}))
vi.mock('../src/main/features/agent/accounts', () => ({ AccountService: {
  create: async () => ({
    modelRuntime: {},
    nexSelectedModel: () => h.nexSelected,
    nexProviderFor: () => null,
    nexProvider: () => null,
    getConsentTarget: async () => ({ provider: h.piProvider, baseUrl: 'https://api.example.com/v1' }),
    getSelectedModel: () => ({ provider: h.piProvider, id: h.piModel }), hasKey: () => true,
    listProviders: async () => [],
    listModels: (...args: unknown[]) => h.piModels(...args), test: (...args: unknown[]) => h.piTest(...args),
    selectModel: (...args: unknown[]) => h.piSelect(...args), setApiKey: (...args: unknown[]) => h.setApiKey(...args)
  })
} }))
vi.mock('../src/main/features/agent/session', () => ({
  AgentError: class extends Error { constructor(public code: string, message: string) { super(message) } },
  AgentService: class {
    private readonly isNex: boolean
    constructor(deps: { createSession?: unknown }) { this.isNex = !!deps.createSession }
    selectionChanged() { (this.isNex ? h.nexChanged : h.piChanged)() }
    prompt(...args: unknown[]) { return (this.isNex ? h.nexPrompt : h.piPrompt)(...args) }
    forkSession(...args: unknown[]) { return (this.isNex ? h.nexFork : h.piFork)(...args) }
    snapshot() { return { runtime: this.isNex ? 'nex' : 'pi' } }
    hasActiveTurn() { return this.isNex ? h.nexBusy : h.piBusy }
  }
}))

import { registerIpc } from '../src/main/ipc'

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } }
const trustedFrame = {}
const trustedEvent = { sender: { mainFrame: trustedFrame }, senderFrame: trustedFrame }
const invoke = <T = unknown,>(channel: string, ...args: unknown[]) => h.handlers.get(channel)!(trustedEvent, ...args) as Promise<Result<T>>
const prefs = () => JSON.parse(readFileSync(join(h.userData, 'prefs.json'), 'utf8')) as Record<string, unknown>

const mountIpc = () => {
  h.handlers.clear()
  registerIpc(() => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }) as never, () => null, () => ({ command: 'engine', args: [] }), h.dataDir)
}

beforeEach(() => {
  vi.resetAllMocks()
  const base = mkdtempSync(join(tmpdir(), 'ng-agent-ipc-'))
  h.dataDir = base
  h.userData = join(base, 'user'); h.root = join(base, 'source')
  mkdirSync(h.userData); mkdirSync(h.root)
  writeFileSync(join(h.userData, 'prefs.json'), JSON.stringify({ aiRuntime: 'pi' }))
  h.piProvider = 'google'; h.piModel = 'api-model'
  h.nexAvailable = true
  h.nexSelected = { provider: 'openai', id: 'gpt-x' }
  h.piBusy = false; h.nexBusy = false
  h.piModels.mockResolvedValue([{ provider: 'google', id: 'api-model', label: 'Google API key' }])
  h.piTest.mockResolvedValue({ ok: true, message: 'Pi ready' })
  h.piSelect.mockImplementation((provider: string, id: string) => { h.piProvider = provider; h.piModel = id })
  h.piPrompt.mockResolvedValue(undefined); h.nexPrompt.mockResolvedValue(undefined)
  mountIpc()
})

describe('agent attachments and fork IPC', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aX0AAAAASUVORK5CYII='
  const target = { provider: 'google', baseUrl: 'https://api.example.com/v1' }

  it('rejects malformed, oversized and mismatched image payloads before dispatch', async () => {
    for (const images of [
      'not-an-array',
      [{ mimeType: 'image/svg+xml', data: png }],
      [{ mimeType: 'image/jpeg', data: png }],
      [{ mimeType: 'image/png', data: 'data:image/png;base64,' + png }],
      [{ mimeType: 'image/png', data: 'AAAA===' }],
      [{ mimeType: 'image/png', data: Buffer.from('not a real image').toString('base64') }],
      [{ mimeType: 'image/png', data: 'A'.repeat(32 * 1024 * 1024 + 4) }]
    ]) {
      const result = await invoke('agent:prompt', 'p1', 'hello', target, { images })
      expect(result).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    }
    expect(h.piPrompt).not.toHaveBeenCalled()
  })

  it('passes a validated base64 image through and routes forks to the selected runtime', async () => {
    expect(await invoke('agent:prompt', 'p1', 'hello', target, { images: [{ mimeType: 'image/png', data: png }] })).toMatchObject({ ok: true })
    expect(h.piPrompt).toHaveBeenCalledWith('p1', 'hello', target, { images: [{ mimeType: 'image/png', data: png }] }, expect.any(Function))
    h.piFork.mockResolvedValueOnce({ session: { id: 'fork' } })
    expect(await invoke('agent:fork-session', 'p1', 'source')).toMatchObject({ ok: true, data: { session: { id: 'fork' } } })
    expect(h.piFork).toHaveBeenCalledWith('p1', 'source')

    expect(await invoke('ai:set-runtime', 'nex')).toMatchObject({ ok: true })
    h.nexFork.mockResolvedValueOnce({ session: { id: 'nex-fork' } })
    expect(await invoke('agent:fork-session', 'p1', 'source')).toMatchObject({ ok: true, data: { session: { id: 'nex-fork' } } })
    expect(h.nexFork).toHaveBeenCalledWith('p1', 'source')
  })
})

describe('Di trú prefs aiRuntime cũ (R1)', () => {
  it.each(['antigravity-cli', 'gemini-cli'])('khởi động với prefs cũ %s tự chuyển sang nex và dọn aiGeminiEnabled', async (savedRuntime) => {
    writeFileSync(join(h.userData, 'prefs.json'), JSON.stringify({ aiRuntime: savedRuntime, aiGeminiEnabled: '1' }))
    mountIpc()
    expect(prefs()).toEqual({ aiRuntime: 'nex' })
    expect(await invoke('ai:get-runtime')).toMatchObject({ ok: true, data: { runtime: 'nex', nexAvailable: true, nexReady: true } })
    expect(await invoke('ai:get-settings')).toMatchObject({ ok: true, data: { runtime: 'nex', provider: 'openai', model: 'gpt-x' } })
  })

  it('đọc trực tiếp prefs.json mang giá trị antigravity-cli cũng trả về nex', async () => {
    writeFileSync(join(h.userData, 'prefs.json'), JSON.stringify({ aiRuntime: 'antigravity-cli' }))
    expect(await invoke('ai:get-runtime')).toMatchObject({ ok: true, data: { runtime: 'nex', nexAvailable: true } })
    expect(await invoke('ai:get-settings')).toMatchObject({ ok: true, data: { runtime: 'nex' } })
  })

  it('khi chưa có binary Nex, prefs antigravity-cli vẫn di trú trên đĩa sang nex và lùi an toàn về pi', async () => {
    h.nexAvailable = false
    writeFileSync(join(h.userData, 'prefs.json'), JSON.stringify({ aiRuntime: 'antigravity-cli', aiGeminiEnabled: '1' }))
    mountIpc()
    expect(prefs()).toEqual({ aiRuntime: 'nex' })
    expect(await invoke('ai:get-runtime')).toMatchObject({ ok: true, data: { runtime: 'pi', nexAvailable: false } })
    expect(await invoke('ai:get-settings')).toMatchObject({ ok: true, data: { runtime: 'pi' } })
  })

  it('không còn đăng ký bất kỳ kênh IPC gemini:* nào', () => {
    expect([...h.handlers.keys()].filter((channel) => channel.startsWith('gemini:'))).toEqual([])
  })
})

describe('Runtime agent IPC (review #66 Important 2, 4)', () => {
  it('chặn đổi runtime khi có lượt đang chạy hoặc đang chờ duyệt, không đổi prefs', async () => {
    h.piBusy = true
    expect(await invoke('ai:set-runtime', 'nex')).toMatchObject({ ok: false, error: { code: 'runtime_switch_blocked' } })
    expect(prefs().aiRuntime).toBe('pi')
    h.piBusy = false
  })

  it('chỉ nhận nex|pi tại runtime, giá trị cũ antigravity-cli/gemini-cli hoặc lạ trả bad_param', async () => {
    expect(await invoke('ai:set-runtime', 'antigravity-cli')).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invoke('ai:set-runtime', 'gemini-cli')).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invoke('ai:set-runtime', 'nex/../pi')).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(prefs().aiRuntime).toBe('pi')
  })

  it('từ chối khung không phải cửa sổ NexGraph (onTrusted)', async () => {
    const handler = h.handlers.get('ai:set-runtime')!
    expect(await handler({}, 'pi')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    const getter = h.handlers.get('ai:get-runtime')!
    expect(await getter({})).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
  })

  it('đổi sang Pi và sang Nex khi rảnh vẫn chạy', async () => {
    expect(await invoke('ai:set-runtime', 'nex')).toMatchObject({ ok: true })
    expect(prefs().aiRuntime).toBe('nex')
    expect(await invoke('ai:set-runtime', 'pi')).toMatchObject({ ok: true })
    expect(prefs().aiRuntime).toBe('pi')
  })
})
