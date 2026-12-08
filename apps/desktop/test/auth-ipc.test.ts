import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  userData: '', dataDir: '',
  create: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: () => h.userData },
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => h.handlers.set(channel, fn) },
  BrowserWindow: { fromWebContents: () => ({}) },
  dialog: {}, shell: {}, safeStorage: { isEncryptionAvailable: () => false }
}))
vi.mock('../src/main/platform/engine/api', async (original) => {
  const actual = await original<typeof import('../src/main/platform/engine/api')>()
  return { ...actual, EngineApi: class { listProjects() { return [] } } }
})
vi.mock('../src/main/features/integrations/mcp-http', () => ({ McpHttpManager: class {} }))
vi.mock('../src/main/features/agent/accounts', () => ({ AccountService: { create: (...args: unknown[]) => h.create(...args) } }))
vi.mock('../src/main/features/agent/session', async () => {
  const { UserError } = await import('../src/main/platform/user-error')
  return {
    AgentError: class extends UserError {},
    AgentService: class { selectionChanged() {} prompt() {} forkSession() {} snapshot() { return { runtime: 'pi' } } }
  }
})

import { registerIpc } from '../src/main/ipc'

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } }
const mainFrame = {}
const appEvent = { sender: { mainFrame }, senderFrame: mainFrame }
const invoke = <T = unknown,>(channel: string, ...args: unknown[]) => h.handlers.get(channel)!(appEvent, ...args) as Promise<Result<T>>

beforeEach(() => {
  vi.resetAllMocks()
  const base = mkdtempSync(join(tmpdir(), 'ng-auth-ipc-'))
  h.dataDir = base
  h.userData = join(base, 'user')
  mkdirSync(h.userData)
  writeFileSync(join(h.userData, 'prefs.json'), JSON.stringify({ aiRuntime: 'pi' }))
  h.handlers.clear()
  registerIpc(() => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }) as never, () => null, () => ({ command: 'engine', args: [] }), base)
})

describe('auth IPC khởi tạo AccountService', () => {
  it('một lần tạo AccountService lỗi không làm chết mọi lần gọi auth sau đó', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {}) // toIpcResult log lỗi nội bộ, test không cần
    h.create.mockRejectedValueOnce(new Error('kho khoá tạm thời không mở được'))
      .mockResolvedValue({ listProviders: async () => [{ id: 'openai', label: 'OpenAI' }] })
    expect(await invoke('auth:list')).toMatchObject({ ok: false })
    expect(await invoke('auth:list')).toMatchObject({ ok: true, data: [{ id: 'openai', label: 'OpenAI' }] })
    expect(h.create).toHaveBeenCalledTimes(2)
  })
})
