import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  userData: '',
  root: '',
  stagedFiles: 'src/app.ts\0',
  stagedDiff: 'diff --git a/src/app.ts b/src/app.ts\n+console.log("ok")\n',
  selected: { provider: 'opencode', id: 'big-pickle' } as { provider: string; id: string },
  freeOpencode: true,
  customProvider: null as { id: string; label: string; baseUrl: string; apiKey: string; model: string } | null,
  generateOneShot: vi.fn(async () => ({ text: 'feat: thêm log khởi tạo', inputTokens: 20, outputTokens: 8 }))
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
vi.mock('../src/main/features/git/repo', () => ({
  git: vi.fn(async (_root: string, args: string[]) => args.includes('--name-only') ? h.stagedFiles : h.stagedDiff)
}))
vi.mock('../src/main/features/agent/nex/runtime', () => ({ nexAvailable: () => true, createNexSession: vi.fn() }))
vi.mock('../src/main/features/agent/accounts', () => ({
  AccountService: {
    create: async () => ({
      modelRuntime: { getModel: () => ({ provider: h.selected.provider, id: h.selected.id, baseUrl: h.customProvider?.baseUrl ?? 'nex-free:opencode' }) },
      ensureSelectionReady: async () => h.selected,
      nexSelectedModel: () => h.selected,
      getSelectedModel: () => h.selected,
      nexProviderFor: () => h.customProvider,
      nexProvider: () => h.customProvider,
      isFreeOpencodeModel: () => h.freeOpencode,
      accountIdentityFor: () => (h.freeOpencode ? 'opencode-free' : 'acc-custom'),
      hasKey: () => true,
      listProviders: async () => [],
      listModels: async () => [],
      generateOneShot: (...args: unknown[]) => h.generateOneShot(...(args as [])),
      builtinProviderEnv: () => ({}),
      revokeConsent: () => {},
      refreshCatalog: async () => {}
    })
  }
}))
vi.mock('../src/main/features/agent/session', async () => {
  const { UserError } = await import('../src/main/platform/user-error')
  return {
    AgentError: class extends UserError {},
    AgentService: class {
      selectionChanged() {}
      hasActiveTurn() { return false }
    }
  }
})

import { registerIpc } from '../src/main/ipc'

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } }
const mainFrame = {}
const appEvent = { sender: { mainFrame }, senderFrame: mainFrame }
const invoke = <T = unknown,>(channel: string, ...args: unknown[]) => h.handlers.get(channel)!(appEvent, ...args) as Promise<Result<T>>

beforeEach(() => {
  vi.clearAllMocks()
  const base = mkdtempSync(join(tmpdir(), 'ng-git-suggest-'))
  h.userData = join(base, 'user')
  h.root = join(base, 'repo')
  mkdirSync(h.userData)
  mkdirSync(join(h.root, 'src'), { recursive: true })
  writeFileSync(join(h.root, 'src', 'app.ts'), 'export {}\n')
  writeFileSync(join(h.userData, 'prefs.json'), '{}')
  h.stagedFiles = 'src/app.ts\0'
  h.stagedDiff = 'diff --git a/src/app.ts b/src/app.ts\n+console.log("ok")\n'
  h.selected = { provider: 'opencode', id: 'big-pickle' }
  h.freeOpencode = true
  h.customProvider = null
  h.handlers.clear()
  registerIpc(() => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }) as never, () => null, () => ({ command: 'engine', args: [] }), base)
})

describe('git:suggest-message qua Nex (R2d)', () => {
  it('chặn khi chưa cấp consent cho đích Nex hiện tại', async () => {
    const res = await invoke('git:suggest-message', 'p1')
    expect(res).toMatchObject({ ok: false, error: { code: 'consent_required' } })
    expect(h.generateOneShot).not.toHaveBeenCalled()
  })

  it('hoạt động với model miễn phí OpenCode sau khi đã đồng ý gửi dữ liệu', async () => {
    const target = { runtime: 'nex', provider: 'opencode', baseUrl: 'nex-free:opencode', accountId: 'opencode-free', freeTier: true }
    expect(await invoke('ai:grant-consent', 'p1', target)).toMatchObject({ ok: true })
    const res = await invoke<string>('git:suggest-message', 'p1')
    expect(res).toEqual({ ok: true, data: 'feat: thêm log khởi tạo' })
    expect(h.generateOneShot).toHaveBeenCalledWith(expect.objectContaining({
      user: h.stagedDiff,
      system: expect.stringContaining('thông điệp commit')
    }))
  })

  it('hoạt động với nhà cung cấp OpenAI-compatible tuỳ chỉnh trên Nex', async () => {
    h.selected = { provider: 'acme', id: 'gpt-custom' }
    h.freeOpencode = false
    h.customProvider = { id: 'acme', label: 'Acme', baseUrl: 'https://acme.example/v1', apiKey: 'sk-1', model: 'gpt-custom' }
    const target = { runtime: 'nex', provider: 'acme', baseUrl: 'https://acme.example/v1', accountId: 'acc-custom' }
    expect(await invoke('ai:grant-consent', 'p1', target)).toMatchObject({ ok: true })
    const res = await invoke<string>('git:suggest-message', 'p1')
    expect(res).toEqual({ ok: true, data: 'feat: thêm log khởi tạo' })
    expect(h.generateOneShot).toHaveBeenCalledOnce()
  })

  it('từ chối khi chưa stage thay đổi nào', async () => {
    h.stagedDiff = '   \n'
    const res = await invoke('git:suggest-message', 'p1')
    expect(res).toMatchObject({ ok: false, error: { code: 'bad_param' } })
  })
})
