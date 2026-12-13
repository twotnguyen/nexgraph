// F4 mục 2 (A2-F2): lỗi HTTP 4xx phải phân loại đúng, chỉ lỗi mạng mới là ai_unreachable.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AccountService, type AccountNexBackend } from '../src/main/features/agent/accounts'
import { NexHttpError } from '../src/main/features/agent/nex/client'
import { NexSession, type NexSessionClient } from '../src/main/features/agent/nex/session'
import { AgentService, classifyProviderStatus } from '../src/main/features/agent/session'
import { SecretStore } from '../src/main/platform/settings'
import type { EngineApi } from '../src/main/platform/engine/api'
import type { AgentEvent, AiConsentTarget } from '@nexgraph/contracts/agent-types'

const KEY = 'sk-f4-provider-that'

describe('F4 mục 2 — phân loại lỗi nhà cung cấp (Nex)', () => {
  let base: string
  let root: string
  let dataDir: string

  beforeAll(() => {
    process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER = '1'
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'ng-f4-errors-')))
    root = join(base, 'proj')
    dataDir = join(base, 'data')
    mkdirSync(root)
    mkdirSync(dataDir)
    writeFileSync(join(root, 'a.py'), 'print(1)\n')
  })

  afterAll(() => {
    delete process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER
    rmSync(base, { recursive: true, force: true })
  })

  const account = async (nex?: AccountNexBackend): Promise<AccountService> => AccountService.create({
    dataDir, prefsFile: join(base, `prefs-${Math.random().toString(16).slice(2)}.json`),
    secrets: new SecretStore(join(base, 'key.json'), { available: () => true, encrypt: (s) => `enc:${s}`, decrypt: (s) => s.slice(4) }),
    openExternal: () => {}, notify: () => {}, notice: () => {}, modelsChanged: () => {}, ask: async () => null,
    ...(nex ? { nex } : {})
  })

  const turnWithFailure = async (rawError: string, out?: { accounts?: AccountService }, throwError?: Error): Promise<AgentEvent[]> => {
    const accounts = await account()
    if (out) out.accounts = accounts
    await accounts.saveCustomProvider({ id: 'err-p', label: 'Err', baseUrl: 'http://127.0.0.1:9/v1', model: 'm1' }, KEY)
    accounts.selectModel('err-p', 'm1')
    const target = (await accounts.getConsentTarget()) as AiConsentTarget
    await accounts.grantConsent('p1', target)
    const events: AgentEvent[] = []
    const svc = new AgentService({
      api: { forModel() { return this }, aiSourceExcludes: async () => [], search: async () => [], code: async (_p: string, f: string, start: number, end: number) => ({ file: f, start, end, text: 'print(1)' }) } as unknown as EngineApi,
      dataDir, accounts: async () => accounts, rootOf: async () => root, emit: (_pid, e) => events.push(e),
      createSession: async (spec) => {
        let listener: ((event: { type: string; data?: Record<string, unknown> }) => void) = () => {}
        const client: NexSessionClient = {
          createSession: async () => ({ id: 'ses_err' }),
          prompt: async () => {
            if (throwError) throw throwError
            setTimeout(() => listener({ type: 'session.execution.failed', data: { sessionID: 'ses_err', error: { message: rawError } } }), 0)
          },
          interrupt: async () => {},
          setModel: async () => {},
          replyPermission: async () => {},
          subscribe: (fn) => { listener = fn; return () => { listener = () => {} } }
        }
        return new NexSession({ root: spec.cwd, client, model: { provider: spec.model.provider, id: spec.model.id }, onProviderFailure: spec.onProviderFailure })
      }
    })
    try {
      await svc.prompt('p1', 'chào', target)
      return events
    } finally {
      await svc.closeAll()
    }
  }
  const lastError = (events: AgentEvent[]) => events.filter((e) => e.type === 'error').at(-1) as { code: string; message: string; detail?: string }

  it('provider trả 400: mã ai_bad_request kèm thông điệp ngắn của provider, không phải ai_unreachable', async () => {
    const end = lastError(await turnWithFailure('400 {"error":{"message":"max_output_tokens must be >= 16"}}'))
    expect(end.code).toBe('ai_bad_request')
    expect(end.message).toMatch(/từ chối yêu cầu/)
    expect(end.detail).toContain('max_output_tokens')
  })

  it('model không tồn tại: mã ai_model_not_found kèm thông điệp provider', async () => {
    const end = lastError(await turnWithFailure('404 {"error":{"message":"model does not exist"}}'))
    expect(end.code).toBe('ai_model_not_found')
    expect(end.message).toMatch(/Không tìm thấy mô hình/)
    expect(end.detail).toContain('does not exist')
  })

  it('sai key: mã ai_unauthorized', async () => {
    expect(lastError(await turnWithFailure('401 Unauthorized')).code).toBe('ai_unauthorized')
  })

  it('key hết hạn: tự xoá key đã lưu để lượt sau không kẹt 401, key sai thường không bị xoá', async () => {
    const secretsOf = (a: AccountService): SecretStore =>
      (a as unknown as { deps: { secrets: SecretStore } }).deps.secrets
    const expiredOut: { accounts?: AccountService } = {}
    const expired = await turnWithFailure(
      '401 {"error":{"message":"This API key has expired. Create a new API key in OpenCode Console"}}',
      expiredOut
    )
    expect(lastError(expired).code).toBe('ai_unauthorized')
    expect(secretsOf(expiredOut.accounts!).get('err-p')).toBeFalsy()

    const wrongOut: { accounts?: AccountService } = {}
    await turnWithFailure('401 {"error":{"message":"Invalid API key"}}', wrongOut)
    expect(secretsOf(wrongOut.accounts!).get('err-p')).toBe(KEY)
  })

  it('prompt ném HTTP 401 hết hạn (không qua stream): vẫn tự xoá key đã lưu', async () => {
    const out: { accounts?: AccountService } = {}
    const events = await turnWithFailure('', out, new NexHttpError(
      401,
      'Nex trả lỗi HTTP 401 cho /api/session/ses_err/message',
      '{"error":{"message":"This API key has expired."}}'
    ))
    expect(lastError(events).code).toBe('ai_unauthorized')
    expect((out.accounts as unknown as { deps: { secrets: SecretStore } }).deps.secrets.get('err-p')).toBeFalsy()
  })

  it('generateOneShot gặp 401 hết hạn: xoá key đã lưu rồi vẫn ném lỗi gốc', async () => {
    const nex = {
      generate: async () => { throw new NexHttpError(401, 'Nex trả lỗi HTTP 401', '{"error":{"message":"API key has expired"}}') }
    } as unknown as AccountNexBackend
    const accounts = await account(nex)
    await accounts.saveCustomProvider({ id: 'gen-p', label: 'Gen', baseUrl: 'http://127.0.0.1:9/v1', model: 'm1' }, KEY)
    accounts.selectModel('gen-p', 'm1')
    await expect(accounts.generateOneShot({ prompt: 'hi' } as never)).rejects.toBeInstanceOf(NexHttpError)
    expect((accounts as unknown as { deps: { secrets: SecretStore } }).deps.secrets.get('gen-p')).toBeFalsy()
  })

  it('clearExpiredApiKey: không có key lưu thì là no-op', async () => {
    const accounts = await account()
    await expect(accounts.clearExpiredApiKey('chua-co')).resolves.toBeUndefined()
  })

  it('server chết hẳn: vẫn là ai_unreachable (chỉ lỗi mạng mới là unreachable)', async () => {
    const end = lastError(await turnWithFailure('fetch failed: connect ECONNREFUSED 127.0.0.1:9'))
    expect(end.code).toBe('ai_unreachable')
  })

  it('phân loại đủ mã 4xx/5xx, che khoá trong thông điệp provider', () => {
    expect(classifyProviderStatus(400, '{"error":{"message":"bad param"}}')).toMatchObject({ code: 'ai_bad_request', detail: 'bad param' })
    expect(classifyProviderStatus(401)).toMatchObject({ code: 'ai_unauthorized' })
    expect(classifyProviderStatus(403)).toMatchObject({ code: 'ai_unauthorized' })
    expect(classifyProviderStatus(404, '{"error":{"message":"model not found"}}')).toMatchObject({ code: 'ai_model_not_found', detail: 'model not found' })
    expect(classifyProviderStatus(422, '{"error":{"message":"schema invalid"}}')).toMatchObject({ code: 'ai_bad_request', detail: 'schema invalid' })
    expect(classifyProviderStatus(429)).toMatchObject({ code: 'ai_rate_limited' })
    expect(classifyProviderStatus(500, 'upstream down')).toMatchObject({ code: 'ai_provider_error', detail: 'upstream down' })
    expect(classifyProviderStatus(400, `{"error":{"message":"bad key ${KEY}"}}`).detail).not.toContain(KEY)
  })
})
