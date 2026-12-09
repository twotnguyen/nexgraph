// [NEX-ipc-consent-test] Định tuyến ai:has-consent / ai:grant-consent cho đích Nex qua IPC thật (registerIpc),
// và đổi lựa chọn Nex thì phiên agent được huỷ (selectionChanged).
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  userData: '', root: '', nexSelected: { provider: 'openai', id: 'gpt-x' } as { provider: string; id: string } | null,
  accountId: 'acc-A' as string | undefined,
  piHasConsent: vi.fn(async () => false), piGrant: vi.fn(async () => {}),
  revokeConsent: vi.fn(),
  selectionChanged: vi.fn(), nexSelect: vi.fn(async (_provider: string, _id: string) => {}),
  nexLogout: vi.fn(async (_id: string) => {})
}))

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, isPackaged: false, getAppPath: () => h.userData },
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => h.handlers.set(channel, fn) },
  BrowserWindow: { fromWebContents: () => ({}) },
  dialog: {}, shell: { openExternal: async () => {} }, safeStorage: { isEncryptionAvailable: () => false }
}))
vi.mock('../src/main/platform/engine/api', async (original) => {
  const actual = await original<typeof import('../src/main/platform/engine/api')>()
  return { ...actual, EngineApi: class { listProjects() { return [{ project_id: 'p1', path: h.root }] } } }
})
vi.mock('../src/main/features/integrations/mcp-http', () => ({ McpHttpManager: class {} }))
vi.mock('../src/main/features/agent/nex/runtime', () => ({ nexAvailable: () => true, createNexSession: vi.fn() }))
vi.mock('../src/main/features/agent/nex/accounts', async (original) => {
  const actual = await original<typeof import('../src/main/features/agent/nex/accounts')>()
  return { ...actual, NexAccountManager: class {
    selectModel(provider: string, id: string) { h.nexSelected = { provider, id }; return h.nexSelect(provider, id) }
    logout(id: string) { return h.nexLogout(id) }
    saveSelection() {}
    stop() { return Promise.resolve() }
    resetClient() {}
  } }
})
vi.mock('../src/main/features/agent/accounts', () => ({ AccountService: {
  create: async () => ({
    modelRuntime: {},
    nexSelectedModel: () => h.nexSelected,
    nexProviderFor: () => null, // tài khoản đăng nhập trong sidecar: baseUrl = nex-account:<provider>
    nexProvider: () => null,
    accountIdentityFor: () => h.accountId,
    ensureSelectionReady: async () => h.nexSelected,
    revokeConsent: (id: string) => h.revokeConsent(id),
    refreshCatalog: async () => {},
    getSelectedModel: () => null, hasKey: () => false,
    listProviders: async () => [], listModels: async () => [],
    hasConsent: (...args: unknown[]) => h.piHasConsent(...(args as [])),
    grantConsent: (...args: unknown[]) => h.piGrant(...(args as []))
  })
} }))
vi.mock('../src/main/features/agent/session', async () => {
  const { UserError } = await import('../src/main/platform/user-error')
  return {
    AgentError: class extends UserError {},
    AgentService: class {
      selectionChanged() { h.selectionChanged() }
      snapshot() { return { runtime: 'nex' } }
      hasActiveTurn() { return false }
    }
  }
})

import { registerIpc } from '../src/main/ipc'

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } }
const frame = {}
const event = { sender: { mainFrame: frame }, senderFrame: frame }
const invoke = <T = unknown,>(channel: string, ...args: unknown[]) => h.handlers.get(channel)!(event, ...args) as Promise<Result<T>>
const nexTarget = (provider = 'openai', accountId = h.accountId) => ({
  runtime: 'nex', provider, baseUrl: `nex-account:${provider}`, ...(accountId ? { accountId } : {})
})

describe('[NEX-ipc-consent-test] consent đích Nex qua IPC', () => {
  beforeEach(() => {
    h.handlers.clear()
    h.userData = mkdtempSync(join(tmpdir(), 'nex-consent-ud-'))
    h.root = mkdtempSync(join(tmpdir(), 'nex-consent-root-'))
    writeFileSync(join(h.userData, 'prefs.json'), JSON.stringify({ aiRuntime: 'nex' }))
    h.nexSelected = { provider: 'openai', id: 'gpt-x' }
    h.accountId = 'acc-A'
    vi.clearAllMocks()
    registerIpc(() => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }) as never, () => null, () => ({ command: 'engine', args: [] }), h.userData)
  })

  it('cấp consent đúng điểm đến Nex hiện tại: has-consent đổi thành true, không đụng consent của Pi', async () => {
    expect(await invoke('ai:has-consent', 'p1', nexTarget())).toEqual({ ok: true, data: false })
    expect(await invoke('ai:grant-consent', 'p1', nexTarget())).toMatchObject({ ok: true })
    expect(await invoke('ai:has-consent', 'p1', nexTarget())).toEqual({ ok: true, data: true })
    expect(h.piGrant).not.toHaveBeenCalled()
    expect(h.piHasConsent).not.toHaveBeenCalled()
  })

  it('renderer xin consent cho điểm đến khác điểm đến Nex đang chọn: từ chối ai_provider_changed', async () => {
    expect(await invoke('ai:grant-consent', 'p1', nexTarget('anthropic'))).toMatchObject({ ok: false, error: { code: 'ai_provider_changed' } })
    expect(await invoke('ai:has-consent', 'p1', nexTarget('anthropic'))).toEqual({ ok: true, data: false })
  })

  it('consent khoá theo nhà cung cấp: đổi lựa chọn Nex thì consent cũ không áp cho điểm đến mới, phiên bị huỷ', async () => {
    await invoke('ai:grant-consent', 'p1', nexTarget())
    expect(await invoke('nex:select-model', 'anthropic', 'claude-x')).toMatchObject({ ok: true })
    expect(h.selectionChanged).toHaveBeenCalled()
    expect(await invoke('ai:has-consent', 'p1', nexTarget('anthropic'))).toEqual({ ok: true, data: false })
    expect(await invoke('ai:grant-consent', 'p1', nexTarget())).toMatchObject({ ok: false, error: { code: 'ai_provider_changed' } })
  })

  it('[NEX-consent-identity] hai tài khoản cùng provider tách biệt consent và đăng xuất xoá sạch consent', async () => {
    const targetA = nexTarget('openai', 'acc-A')
    expect(await invoke('ai:grant-consent', 'p1', targetA)).toMatchObject({ ok: true })
    expect(await invoke('ai:has-consent', 'p1', targetA)).toEqual({ ok: true, data: true })

    // Đổi sang tài khoản B trên cùng provider openai → không dùng lại consent của A.
    h.accountId = 'acc-B'
    const targetB = nexTarget('openai', 'acc-B')
    expect(await invoke('ai:has-consent', 'p1', targetB)).toEqual({ ok: true, data: false })
    expect(await invoke('ai:grant-consent', 'p1', targetA)).toMatchObject({ ok: false, error: { code: 'ai_provider_changed' } })

    // Đăng xuất qua nex:auth-logout → consent của A và B trên openai đều bị thu hồi.
    expect(await invoke('ai:grant-consent', 'p1', targetB)).toMatchObject({ ok: true })
    expect(await invoke('nex:auth-logout', 'openai')).toMatchObject({ ok: true })
    expect(await invoke('ai:has-consent', 'p1', targetA)).toEqual({ ok: true, data: false })
    expect(await invoke('ai:has-consent', 'p1', targetB)).toEqual({ ok: true, data: false })
    expect(h.revokeConsent).toHaveBeenCalledWith('openai')
  })
})
