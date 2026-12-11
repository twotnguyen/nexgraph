import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  userData: '', dataDir: '', root: '',
  nexAvailable: true,
  nexSelected: { provider: 'openai', id: 'gpt-x' } as { provider: string; id: string } | null,
  models: vi.fn(), test: vi.fn(),
  nexPrompt: vi.fn(), nexFork: vi.fn(),
  nexChanged: vi.fn(), selectModel: vi.fn(), setApiKey: vi.fn(),
  ensureSelectionReady: vi.fn(), getConsentTarget: vi.fn(), refreshCatalog: vi.fn(),
  nexBusy: false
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
    ensureSelectionReady: (...args: unknown[]) => h.ensureSelectionReady(...args),
    getConsentTarget: (...args: unknown[]) => h.getConsentTarget(...args),
    getSelectedModel: () => h.nexSelected, hasKey: () => true,
    listProviders: async () => [],
    listModels: (...args: unknown[]) => h.models(...args), test: (...args: unknown[]) => h.test(...args),
    selectModel: (...args: unknown[]) => h.selectModel(...args), setApiKey: (...args: unknown[]) => h.setApiKey(...args),
    builtinProviderEnv: () => ({}),
    revokeConsent: vi.fn(),
    refreshCatalog: (...args: unknown[]) => h.refreshCatalog(...args)
  })
} }))
vi.mock('../src/main/features/agent/session', async () => {
  const { UserError } = await import('../src/main/platform/user-error')
  return {
    AgentError: class extends UserError {},
    AgentService: class {
      selectionChanged() { h.nexChanged() }
      prompt(...args: unknown[]) { return h.nexPrompt(...args) }
      forkSession(...args: unknown[]) { return h.nexFork(...args) }
      snapshot() { return { runtime: 'nex' } }
      hasActiveTurn() { return h.nexBusy }
    }
  }
})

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
  writeFileSync(join(h.userData, 'prefs.json'), JSON.stringify({ aiRuntime: 'nex' }))
  h.nexAvailable = true
  h.nexSelected = { provider: 'openai', id: 'gpt-x' }
  h.nexBusy = false
  h.models.mockResolvedValue([{ provider: 'openai', id: 'gpt-x', label: 'GPT X' }])
  h.test.mockResolvedValue({ ok: true, message: 'Nex ready' })
  h.selectModel.mockImplementation((provider: string, id: string) => { h.nexSelected = { provider, id } })
  h.ensureSelectionReady.mockImplementation(async () => h.nexSelected)
  h.getConsentTarget.mockImplementation(async () => (h.nexSelected ? { runtime: 'nex', provider: h.nexSelected.provider, baseUrl: `nex-account:${h.nexSelected.provider}` } : null))
  h.refreshCatalog.mockResolvedValue(undefined)
  h.nexPrompt.mockResolvedValue(undefined)
  mountIpc()
})

describe('agent attachments and fork IPC (Nex duy nhất)', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aX0AAAAASUVORK5CYII='
  const target = { runtime: 'nex', provider: 'openai', baseUrl: 'nex-account:openai' }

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
    expect(h.nexPrompt).not.toHaveBeenCalled()
  })

  it('passes a validated base64 image through and routes forks to Nex', async () => {
    expect(await invoke('agent:prompt', 'p1', 'hello', target, { images: [{ mimeType: 'image/png', data: png }] })).toMatchObject({ ok: true })
    expect(h.nexPrompt).toHaveBeenCalledWith('p1', 'hello', target, { images: [{ mimeType: 'image/png', data: png }] }, expect.any(Function))
    h.nexFork.mockResolvedValueOnce({ session: { id: 'nex-fork' } })
    expect(await invoke('agent:fork-session', 'p1', 'source')).toMatchObject({ ok: true, data: { session: { id: 'nex-fork' } } })
    expect(h.nexFork).toHaveBeenCalledWith('p1', 'source')
  })
})

describe('Di trú prefs aiRuntime cũ sang Nex duy nhất (R1 + R2c, ADR 0029)', () => {
  it.each(['pi', 'antigravity-cli', 'gemini-cli'])('khởi động với prefs cũ %s tự chuyển sang nex và dọn aiGeminiEnabled', async (savedRuntime) => {
    writeFileSync(join(h.userData, 'prefs.json'), JSON.stringify({ aiRuntime: savedRuntime, aiGeminiEnabled: '1' }))
    mountIpc()
    expect(prefs()).toEqual({ aiRuntime: 'nex' })
    expect(await invoke('ai:get-runtime')).toMatchObject({ ok: true, data: { runtime: 'nex', nexAvailable: true, nexReady: true } })
    expect(await invoke('ai:get-settings')).toMatchObject({ ok: true, data: { runtime: 'nex', provider: 'openai', model: 'gpt-x' } })
  })

  it('không còn đăng ký bất kỳ kênh IPC gemini:* nào', () => {
    expect([...h.handlers.keys()].filter((channel) => channel.startsWith('gemini:'))).toEqual([])
  })
})

describe('Runtime agent IPC (chỉ còn Nex)', () => {
  it('chặn đổi runtime khi có lượt đang chạy hoặc đang chờ duyệt', async () => {
    h.nexBusy = true
    expect(await invoke('ai:set-runtime', 'nex')).toMatchObject({ ok: false, error: { code: 'runtime_switch_blocked' } })
    h.nexBusy = false
  })

  it('chỉ nhận nex; mọi giá trị cũ pi/antigravity-cli/gemini-cli hoặc lạ trả bad_param', async () => {
    expect(await invoke('ai:set-runtime', 'pi')).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invoke('ai:set-runtime', 'antigravity-cli')).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invoke('ai:set-runtime', 'gemini-cli')).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invoke('ai:set-runtime', 'nex/../pi')).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invoke('ai:set-runtime', 'nex')).toMatchObject({ ok: true })
  })

  it('từ chối khung không phải cửa sổ NexGraph (onTrusted)', async () => {
    const handler = h.handlers.get('ai:set-runtime')!
    expect(await handler({}, 'nex')).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
    const getter = h.handlers.get('ai:get-runtime')!
    expect(await getter({})).toMatchObject({ ok: false, error: { code: 'forbidden_sender' } })
  })

  it('ai:get-settings với { passive: true } đọc trạng thái cục bộ và không gọi ensureSelectionReady/getConsentTarget/refreshCatalog (GUI-06)', async () => {
    h.nexSelected = null
    const emptyRes = await invoke('ai:get-settings', { passive: true })
    expect(emptyRes).toMatchObject({ ok: true, data: { runtime: 'nex', baseUrl: '', model: '', hasKey: false } })
    expect(h.ensureSelectionReady).not.toHaveBeenCalled()
    expect(h.getConsentTarget).not.toHaveBeenCalled()
    expect(h.refreshCatalog).not.toHaveBeenCalled()

    h.nexSelected = { provider: 'openai', id: 'gpt-x' }
    const selectedRes = await invoke('ai:get-settings', { passive: true })
    expect(selectedRes).toMatchObject({ ok: true, data: { runtime: 'nex', provider: 'openai', model: 'gpt-x' } })
    expect(h.ensureSelectionReady).not.toHaveBeenCalled()
    expect(h.getConsentTarget).not.toHaveBeenCalled()
    expect(h.refreshCatalog).not.toHaveBeenCalled()

    // Gọi không truyền passive vẫn chạy ensureSelectionReady như cũ.
    await invoke('ai:get-settings')
    expect(h.ensureSelectionReady).toHaveBeenCalledTimes(1)
  })
})
