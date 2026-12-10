import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  userData: '',
  generateStopCalls: 0,
  generateStopGate: null as { promise: Promise<void>; resolve: () => void } | null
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
    fromWebContents: () => ({ isDestroyed: () => false }),
    getAllWindows: () => []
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
    private readonly projectKey: string
    constructor(opts: { projectKey: string }) {
      this.projectKey = opts.projectKey
    }
    get url(): string { return 'http://127.0.0.1:1' }
    get secret(): string { return 'pw' }
    onUnexpectedExit(): () => void { return () => {} }
    async start(): Promise<{ baseUrl: string; password: string }> {
      return { baseUrl: 'http://127.0.0.1:1', password: 'pw' }
    }
    async stop(): Promise<void> {
      if (this.projectKey.startsWith('generate-')) {
        h.generateStopCalls++
        if (h.generateStopGate) await h.generateStopGate.promise
      }
    }
  }
  return {
    ...actual,
    resolveNexBinary: () => '/fake/opencode',
    NexSidecar: FakeNexSidecar
  }
})

vi.mock('../src/main/features/agent/nex/generate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/features/agent/nex/generate')>()
  return {
    ...actual,
    nexGenerateText: vi.fn(async () => ({ text: 'pong', usage: { inputTokens: 1, outputTokens: 1 } }))
  }
})

vi.mock('../src/main/features/agent/nex/accounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/features/agent/nex/accounts')>()
  class FakeNexAccountManager {
    async snapshot() { return { integrations: [], models: [] } }
    async listModelsDetailed() { return [] }
    async defaultModel() { return null }
    saveSelection() {}
    async stop() {}
    resetClient() {}
  }
  return { ...actual, NexAccountManager: FakeNexAccountManager }
})

import { closeAllAgents, registerAgentIpc, stopNexAccounts } from '../src/main/features/agent/ipc'
import { createIpcContext } from '../src/main/platform/ipc-context'

const dirs: string[] = []
afterEach(async () => {
  h.generateStopGate?.resolve()
  h.generateStopGate = null
  h.generateStopCalls = 0
  await stopNexAccounts()
  h.handlers.clear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const mainFrame = {}
const appEvent = { sender: { mainFrame }, senderFrame: mainFrame }
const invoke = (channel: string, ...args: unknown[]) => {
  const fn = h.handlers.get(channel)
  if (!fn) throw new Error(`missing handler ${channel}`)
  return fn(appEvent, ...args)
}

describe('stopGenerateSidecar đồng thời giữa win.on(closed) và before-quit', () => {
  it('stopNexAccounts() và closeAllAgents() gọi chồng phải đợi đúng promise dừng đang chạy', async () => {
    const base = mkdtempSync(join(tmpdir(), 'ng-gen-stop-'))
    dirs.push(base)
    h.userData = join(base, 'ud')
    const ctx = createIpcContext({
      getHandle: () => null,
      getWindow: () => null,
      getCommand: () => ({ command: 'engine', args: [] }),
      dataDir: join(base, 'data')
    })
    registerAgentIpc(ctx)

    // Lưu & chọn nhà cung cấp tuỳ chỉnh, rồi gọi auth:test để khởi chạy nexGenerateSidecar.
    const saved = await invoke('auth:save-custom', {
      id: 'custom-stop-test', label: 'Test Custom', model: 'm1', baseUrl: 'https://example.com/v1'
    }, 'sk-test-key') as { ok: boolean }
    expect(saved.ok).toBe(true)
    const selected = await invoke('auth:select-model', 'custom-stop-test', 'm1') as { ok: boolean }
    expect(selected.ok).toBe(true)
    const tested = await invoke('auth:test') as { ok: boolean; data?: { ok: boolean } }
    expect(tested).toMatchObject({ ok: true, data: { ok: true } })

    let releaseStop!: () => void
    h.generateStopGate = {
      promise: new Promise<void>((resolve) => { releaseStop = resolve }),
      resolve: () => releaseStop()
    }

    // Lượt 1 (mô phỏng win.on('closed') gọi void closeAllAgents()) xoá biến nexGenerateSidecar và bắt đầu stop().
    let firstDone = false
    const first = closeAllAgents().then(() => { firstDone = true })
    await Promise.resolve()

    // Lượt 2 (mô phỏng before-quit gọi stopNexAccounts() ngay tick sau): phải chờ promise dừng đang chạy!
    let secondDone = false
    const second = stopNexAccounts().then(() => { secondDone = true })
    await Promise.resolve()
    await Promise.resolve()

    expect(h.generateStopCalls).toBe(1)
    expect(firstDone).toBe(false)
    expect(secondDone).toBe(false)

    releaseStop()
    await Promise.all([first, second])
    expect(firstDone).toBe(true)
    expect(secondDone).toBe(true)
    expect(h.generateStopCalls).toBe(1)
  })
})
