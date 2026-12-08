import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  userData: '',
  sidecarEnvs: [] as Record<string, string | undefined>[],
  sidecarUrl: '',
  modelsChangedEvents: [] as unknown[]
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: (name: string) => (name === 'userData' ? h.userData : '/tmp')
  },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      h.handlers.set(channel, fn)
    }
  },
  BrowserWindow: {
    fromWebContents: () => ({ isDestroyed: () => false })
  },
  shell: { openExternal: vi.fn(async () => {}) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8')
  }
}))

vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }]
}))

vi.mock('../src/main/features/agent/nex/sidecar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/features/agent/nex/sidecar')>()
  class FakeNexSidecar {
    private readonly env: Record<string, string | undefined>
    constructor(opts: { env?: Record<string, string | undefined> }) {
      this.env = { ...(opts.env ?? {}) }
      h.sidecarEnvs.push(this.env)
    }
    get url(): string { return h.sidecarUrl }
    get secret(): string { return 'pw' }
    onUnexpectedExit(): () => void { return () => {} }
    async start(): Promise<{ baseUrl: string; password: string }> {
      return { baseUrl: h.sidecarUrl, password: 'pw' }
    }
    async stop(): Promise<void> {}
  }
  return {
    ...actual,
    resolveNexBinary: () => '/fake/opencode',
    NexSidecar: FakeNexSidecar
  }
})

import { registerAgentIpc, stopNexAccounts } from '../src/main/features/agent/ipc'
import { createIpcContext } from '../src/main/platform/ipc-context'
import { SecretStore } from '../src/main/platform/settings'

const dirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  await stopNexAccounts()
  h.handlers.clear()
  h.sidecarEnvs.length = 0
  h.modelsChangedEvents.length = 0
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const mainFrame = {}
const appEvent = { sender: { mainFrame }, senderFrame: mainFrame }
const invoke = async <T = unknown>(channel: string, ...args: unknown[]): Promise<{ ok: boolean; data?: T; error?: { code: string; message: string } }> => {
  const fn = h.handlers.get(channel)
  if (!fn) throw new Error(`Thiếu handler ${channel}`)
  return (await fn(appEvent, ...args)) as { ok: boolean; data?: T; error?: { code: string; message: string } }
}

async function setupEnv(state: {
  integrations: unknown[]
  models: unknown[]
  deletedCreds: string[]
}): Promise<{ dataDir: string; prefsFile: string; keyFile: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'ng-b03-b05-'))
  dirs.push(dir)
  h.userData = dir
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.method === 'GET' && req.url === '/api/integration') {
      res.end(JSON.stringify({ data: state.integrations }))
      return
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/model')) {
      res.end(JSON.stringify({ data: state.models }))
      return
    }
    if (req.method === 'DELETE' && req.url?.startsWith('/api/credential/')) {
      state.deletedCreds.push(decodeURIComponent(req.url.slice('/api/credential/'.length)))
      res.statusCode = 204
      res.end()
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  h.sidecarUrl = `http://127.0.0.1:${port}`

  const ctx = createIpcContext({
    getHandle: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'tok', pid: 1, stop: async () => {}, onExit: () => {} }),
    getWindow: () => ({
      isDestroyed: () => false,
      webContents: {
        send: (ch: string, payload: unknown) => {
          if (ch === 'auth:models-changed') h.modelsChangedEvents.push(payload)
        }
      }
    }) as never,
    getCommand: () => ({ command: 'echo', args: [] }),
    dataDir: dir,
    rebuildMenu: () => {}
  })
  registerAgentIpc(ctx)
  return { dataDir: dir, prefsFile: join(dir, 'prefs.json'), keyFile: join(dir, 'ai-key.json') }
}

describe('B03 & B05 qua IPC thật của registerAgentIpc', () => {
  it('B03: gọi nex:accounts ngay lúc cold-start vẫn khởi tạo AccountService trước và bơm đủ API key safeStorage vào sidecar', async () => {
    const state = {
      integrations: [
        { id: 'openai', name: 'OpenAI', methods: [{ type: 'key' }, { id: 'chatgpt-token-sharing', type: 'oauth', label: 'ChatGPT' }], connections: [] }
      ],
      models: [{ providerID: 'openai', id: 'gpt-5', name: 'GPT-5' }],
      deletedCreds: [] as string[]
    }
    const { keyFile } = await setupEnv(state)
    const secrets = new SecretStore(keyFile, {
      available: () => true,
      encrypt: (s) => Buffer.from(s, 'utf8').toString('base64'),
      decrypt: (b) => Buffer.from(b, 'base64').toString('utf8')
    })
    secrets.set('openai', 'sk-cold-start-key')

    // Gọi thẳng `nex:accounts` khi chưa từng gọi `auth:*` trước đó (cold-start thật).
    const res = await invoke<{ available: boolean; providers: { id: string; connected: boolean }[] }>('nex:accounts')
    expect(res.ok).toBe(true)
    expect(res.data?.available).toBe(true)
    expect(res.data?.providers.find((p) => p.id === 'openai')?.connected).toBe(true)
    // Sidecar đầu tiên phải nhận ngay `OPENAI_API_KEY` từ safeStorage, không bị rỗng `{}`.
    expect(h.sidecarEnvs.length).toBeGreaterThanOrEqual(1)
    expect(h.sidecarEnvs[0].OPENAI_API_KEY).toBe('sk-cold-start-key')
  })

  it('B05: nex:auth-logout xoá sạch cả custom provider lẫn built-in API key safeStorage, và nex:select-model(p, "") bỏ chọn model sạch', async () => {
    const state = {
      integrations: [
        {
          id: 'openai', name: 'OpenAI',
          methods: [{ type: 'key' }, { id: 'chatgpt-token-sharing', type: 'oauth', label: 'ChatGPT' }],
          connections: [{ type: 'credential', id: 'cred_oai', label: 'me', method: 'oauth' }]
        }
      ],
      models: [{ providerID: 'openai', id: 'gpt-5', name: 'GPT-5' }],
      deletedCreds: [] as string[]
    }
    const { prefsFile } = await setupEnv(state)

    // 1. Lưu custom provider + chọn model → bỏ chọn bằng `id = ''` không ném bad_param.
    const saved = await invoke('auth:save-custom', {
      id: 'my-proxy', label: 'My Proxy', baseUrl: 'https://proxy.example/v1', model: 'proxy-1'
    }, 'sk-custom-key')
    expect(saved.ok).toBe(true)
    expect((await invoke('nex:select-model', 'my-proxy', 'proxy-1')).ok).toBe(true)
    expect((await invoke('nex:select-model', 'my-proxy', '')).ok).toBe(true)
    expect(JSON.parse(readFileSync(prefsFile, 'utf8')).nexSelectedModel).toBeUndefined()

    // 2. Đăng xuất custom provider qua `nex:auth-logout`: KHÔNG báo bad_param, xoá sạch key và ngắt kết nối.
    expect((await invoke('nex:select-model', 'my-proxy', 'proxy-1')).ok).toBe(true)
    const customLogout = await invoke('nex:auth-logout', 'my-proxy')
    expect(customLogout.ok).toBe(true)
    const afterCustomLogout = await invoke<{ providers: { id: string; connected: boolean }[] }>('nex:accounts')
    expect(afterCustomLogout.data?.providers.find((p) => p.id === 'my-proxy')?.connected).toBe(false)

    // 3. Built-in provider vừa có credential sidecar vừa có API key safeStorage → `nex:auth-logout` xoá CẢ HAI.
    expect((await invoke('nex:save-key', 'openai', 'sk-built-in-key')).ok).toBe(true)
    const builtinLogout = await invoke('nex:auth-logout', 'openai')
    expect(builtinLogout.ok).toBe(true)
    expect(state.deletedCreds).toContain('cred_oai')
    // Sau khi xoá credential + key, tích hợp hết kết nối.
    state.integrations = [
      { id: 'openai', name: 'OpenAI', methods: [{ type: 'key' }, { id: 'chatgpt-token-sharing', type: 'oauth', label: 'ChatGPT' }], connections: [] }
    ]
    const afterBuiltinLogout = await invoke<{ providers: { id: string; connected: boolean }[] }>('nex:accounts')
    expect(afterBuiltinLogout.data?.providers.find((p) => p.id === 'openai')?.connected).toBe(false)
  })
})
