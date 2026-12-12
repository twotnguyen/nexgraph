import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  userData: '',
  root: '',
  model: null as string | null,
  transport: null as 'app' | 'direct' | null,
  selectedProvider: 'openai',
  selectedModelId: 'm1',
  started: [] as Record<string, unknown>[]
}))

vi.mock('electron', () => ({
  app: { getPath: () => h.userData },
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => h.handlers.set(channel, fn) },
  BrowserWindow: { fromWebContents: () => ({}) },
  dialog: {}, shell: {}, safeStorage: { isEncryptionAvailable: () => false }
}))
vi.mock('../src/main/platform/engine/api', async (original) => {
  const actual = await original<typeof import('../src/main/platform/engine/api')>()
  return {
    ...actual,
    EngineApi: class {
      listProjects() { return [{ project_id: 'p1', path: h.root, name: 'x', storage: 'in_project' }] }
      aiSettings() { return { enabled: h.model !== null, transport: h.transport ?? (h.model ? 'app' : null), model: h.model } }
      setAiSettings(_pid: string, s: { enabled: boolean; transport: 'app' | 'direct' | null; model: string | null }) {
        h.model = s.enabled ? s.model : null
        h.transport = s.transport
        return s
      }
      startSemantic(_pid: string, body: Record<string, unknown>) { h.started.push(body); return { job_id: 'job-1' } }
    }
  }
})
vi.mock('../src/main/features/integrations/mcp-http', () => ({ McpHttpManager: class {} }))
vi.mock('../src/main/features/agent/accounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/features/agent/accounts')>()
  return {
    ...actual,
    AccountService: {
      create: async () => ({
        getSelectedModel: () => ({ provider: h.selectedProvider, id: h.selectedModelId }),
        modelRuntime: {
          getModel: (provider: string, id: string) => ({ provider, id, name: id, baseUrl: 'https://api.example.com/v1', api: provider, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 })
        },
        getConsentTarget: async () => ({ provider: h.selectedProvider, baseUrl: 'https://api.example.com/v1' }),
        hasKey: () => true,
        listModels: async () => [],
        directTransportConfig: async (preferred?: string | null) => ({
          kind: 'direct' as const,
          base_url: h.selectedProvider === 'anthropic' ? 'https://api.anthropic.com/v1'
            : h.selectedProvider === 'google' ? 'https://generativelanguage.googleapis.com/v1beta'
              : 'https://api.openai.com/v1',
          api_key: 'sk-test-key',
          model: h.selectedModelId,
          provider: (preferred ?? actual.classifyProvider(h.selectedProvider).directProvider ?? 'openai_compat')
        })
      })
    }
  }
})
vi.mock('../src/main/features/agent/session', async () => {
  const { UserError } = await import('../src/main/platform/user-error')
  return {
    AgentError: class extends UserError {},
    AgentService: class {}
  }
})

import { registerIpc } from '../src/main/ipc'

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } }
const mainFrame = {}
const appEvent = { sender: { mainFrame }, senderFrame: mainFrame }
const invoke = <T = unknown,>(channel: string, ...args: unknown[]) => h.handlers.get(channel)!(appEvent, ...args) as Promise<Result<T>>

beforeEach(() => {
  vi.resetAllMocks()
  const base = mkdtempSync(join(tmpdir(), 'ng-semantic-ipc-'))
  h.userData = join(base, 'user')
  h.root = join(base, 'source')
  mkdirSync(h.userData)
  mkdirSync(h.root)
  writeFileSync(join(h.userData, 'prefs.json'), JSON.stringify({}))
  h.model = null
  h.transport = null
  h.selectedProvider = 'openai'
  h.selectedModelId = 'm1'
  h.started = []
  h.handlers.clear()
  registerIpc(() => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }) as never, () => null, () => ({ command: 'engine', args: [] }), base)
})

describe('semantic:start', () => {
  it('AI-08: dedup chạy được khi chưa bật AI/chọn model', async () => {
    expect(await invoke('semantic:start', 'p1', 'dedup', undefined, false)).toMatchObject({ ok: true, data: { jobId: 'job-1' } })
    expect(h.started).toHaveLength(1)
    expect(h.started[0]).toMatchObject({ targets: 'dedup' })
  })

  it('AI-08: target cần gửi dữ liệu vẫn bị chặn khi chưa bật AI', async () => {
    expect(await invoke('semantic:start', 'p1', 'docs')).toMatchObject({ ok: false, error: { code: 'ai_disabled' } })
    expect(h.started).toHaveLength(0)
  })

  it('1B: semantic:set-settings/start truyền đủ 3 giao thức REST (openai_compat/anthropic/gemini) và track_cost xuống engine', async () => {
    h.selectedProvider = 'anthropic'
    h.selectedModelId = 'claude-sonnet-4-5'
    const saved = await invoke<{ enabled: boolean; transport: string; provider?: string; trackCost?: boolean }>(
      'semantic:set-settings', 'p1', { enabled: true, transport: 'direct', model: null, trackCost: true }
    )
    expect(saved).toMatchObject({ ok: true, data: { enabled: true, transport: 'direct', provider: 'anthropic', trackCost: true } })
    expect(await invoke('semantic:get-settings', 'p1')).toMatchObject({
      ok: true, data: { enabled: true, transport: 'direct', provider: 'anthropic', trackCost: true }
    })
    const started = await invoke('semantic:start', 'p1', 'docs', 5000, false)
    expect(started).toMatchObject({ ok: true, data: { jobId: 'job-1' } })
    expect(h.started[0]).toMatchObject({
      targets: 'docs',
      transport: {
        kind: 'direct',
        base_url: 'https://api.anthropic.com/v1',
        model: 'claude-sonnet-4-5',
        provider: 'anthropic',
        track_cost: true
      }
    })

    // Chuyển sang Google / Gemini và xác minh suy giao thức `gemini`.
    h.selectedProvider = 'google'
    h.selectedModelId = 'gemini-2.5-flash'
    await invoke('semantic:set-settings', 'p1', { enabled: true, transport: 'direct', model: null, provider: 'gemini', trackCost: false })
    await invoke('semantic:start', 'p1', 'labels', 5000, false)
    expect(h.started[1]).toMatchObject({
      targets: 'labels',
      transport: {
        kind: 'direct',
        base_url: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-2.5-flash',
        provider: 'gemini'
      }
    })
  })
})
