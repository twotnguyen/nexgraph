import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CollabEvent } from '@nexgraph/contracts/api'
import type { GraphNode } from '@nexgraph/contracts/graph-types'
import { CollabHub } from '../src/main/features/collab/hub'
import { NexClient } from '../src/main/features/agent/nex/client'
import { estimateTokens, nexGenerateText } from '../src/main/features/agent/nex/generate'
import { runSemanticJob, type LlmChunk, type SemanticEngine } from '../src/main/features/semantic/semantic-runner'
import { AccountService, type AccountNexBackend } from '../src/main/features/agent/accounts'
import { NexAccountManager } from '../src/main/features/agent/nex/accounts'
import { SecretStore, type SecretBox } from '../src/main/platform/settings'
import { DebugManager } from '../src/main/features/debug/manager'
import { LspManager } from '../src/main/features/lsp/manager'
import { NexSession, type NexSessionClient } from '../src/main/features/agent/nex/session'
import { handlePageNodeMessage } from '../src/main/features/graph-pages/bridge'
import { pageUrl } from '../src/main/features/graph-pages/protocol'
import { requestGracefulShutdown, startEngine } from '../src/main/platform/engine/launcher'

vi.mock('electron', () => ({
  protocol: { registerSchemesAsPrivileged: vi.fn() }
}))

vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }]
}))

const box: SecretBox = {
  available: () => true,
  encrypt: (s) => Buffer.from(s).toString('base64'),
  decrypt: (b) => Buffer.from(b, 'base64').toString('utf8')
}

const dirs: string[] = []
const servers: Server[] = []
const hubs: CollabHub[] = []

const tmp = (prefix = 'ng-pr3a-'): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const hub of hubs.splice(0)) hub.stop()
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('B01: CollabHub xử lý lỗi socket ECONNRESET bền vững không làm sập main', () => {
  it('peer socket và client socket đều giữ listener error sau handshake; phát ECONNRESET không ném uncaught', async () => {
    const hostEvents: CollabEvent[] = []
    const clientEvents: CollabEvent[] = []
    const host = new CollabHub((e) => hostEvents.push(e))
    const client = new CollabHub((e) => clientEvents.push(e))
    hubs.push(host, client)

    const info = await host.host({ file: 'a.ts', host: 'Máy A' }, 0, '127.0.0.1')
    const hello = await client.join(`127.0.0.1:${info.port}`, info.code)
    expect(hello).toEqual({ file: 'a.ts', host: 'Máy A' })

    const clientSocket = (client as unknown as { client: EventEmitter | null }).client!
    const peerSocket = [...(host as unknown as { peers: Set<EventEmitter> }).peers][0]
    expect(clientSocket.listenerCount('error')).toBeGreaterThanOrEqual(1)
    expect(peerSocket.listenerCount('error')).toBeGreaterThanOrEqual(1)

    // Giả lập ECONNRESET đột ngột sau khi đã nhận hello — trước khi vá sẽ ném uncaught error sập Electron main.
    const err = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    expect(() => clientSocket.emit('error', err)).not.toThrow()
    expect(clientEvents).toContainEqual({ type: 'closed' })

    // Giả lập ECONNRESET trên peer phía host.
    expect(() => peerSocket.emit('error', err)).not.toThrow()
    expect(hostEvents).toContainEqual({ type: 'peers', count: 0 })
  })
})

describe('B02: Bộ đếm token Semantic Đường A & nexGenerateText chặn ngân sách thật trên provider trả phí/tuỳ chỉnh', () => {
  it('nexGenerateText dùng usage thật nếu endpoint trả về, ngược lại ước lượng Math.ceil(chars/4)', async () => {
    let mode: 'usage' | 'none' = 'usage'
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url?.startsWith('/api/model')) {
        res.end(JSON.stringify({ data: [{ providerID: 'openai', id: 'gpt-5' }] }))
        return
      }
      if (req.url === '/api/experimental/generate/text') {
        if (mode === 'usage') {
          res.end(JSON.stringify({ data: { text: 'ok', usage: { prompt_tokens: 120, completion_tokens: 35 } } }))
        } else {
          res.end(JSON.stringify({ data: { text: '12345678' } }))
        }
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port
    const client = new NexClient({ baseUrl: `http://127.0.0.1:${port}`, secret: 'pw' })

    const withUsage = await nexGenerateText(client, { user: 'hello', model: { providerID: 'openai', id: 'gpt-5' } })
    expect(withUsage).toEqual({ text: 'ok', inputTokens: 120, outputTokens: 35 })

    mode = 'none'
    const prompt = 'a'.repeat(40)
    const fallback = await nexGenerateText(client, { user: prompt, model: { providerID: 'openai', id: 'gpt-5' } })
    expect(fallback.inputTokens).toBe(estimateTokens(prompt))
    expect(fallback.outputTokens).toBe(estimateTokens('12345678'))
    expect(fallback.inputTokens).toBe(10)
    expect(fallback.outputTokens).toBe(2)
  })

  it('runSemanticJob vẫn chặn ngân sách khi complete trả 0 token (phòng vệ lớp hai)', async () => {
    const chunks: LlmChunk[] = [
      { chunk_id: 'c1', system: 's'.repeat(200), user: 'u'.repeat(200), max_output_tokens: 100 },
      { chunk_id: 'c2', system: 's'.repeat(200), user: 'u'.repeat(200), max_output_tokens: 100 }
    ]
    const queue = [...chunks]
    const answers: [string, { text?: string; error?: string }][] = []
    const engine: SemanticEngine = {
      jobState: async () => 'waiting_llm',
      next: async () => queue.shift() ?? null,
      answer: async (_job, id, body) => { answers.push([id, body]) }
    }
    const complete = vi.fn(async () => ({ text: 'x'.repeat(80), inputTokens: 0, outputTokens: 0 }))
    const out = await runSemanticJob('j-paid', engine, complete, {
      signal: new AbortController().signal,
      budget: 100,
      pollMs: 1
    })
    expect(complete).toHaveBeenCalledTimes(1)
    expect(out.tokens).toBe(120) // (200+200)/4 + 80/4 = 100 + 20
    expect(answers[1][0]).toBe('c2')
    expect(answers[1][1].error).toMatch(/ngân sách/)
  })
})

describe('B03 & B05: Ưu tiên OAuth vs API key lúc cold-start, đăng xuất & bỏ chọn model', () => {
  const fakeBackend = (integrations: unknown[]): AccountNexBackend => ({
    listIntegrations: async () => integrations as never,
    listModels: async () => [{ providerID: 'openai', id: 'gpt-5' }, { providerID: 'anthropic', id: 'claude-4' }],
    defaultModel: async () => null,
    startOAuth: async () => ({ attemptID: 'a', url: 'https://auth.openai.com/x' }),
    oauthStatus: async () => ({ status: 'pending' }),
    completeOAuth: async () => {},
    cancelOAuth: async () => {},
    removeCredential: async () => {},
    generate: async () => ({ text: 'ok', inputTokens: 1, outputTokens: 1 })
  })

  it('B03: AccountService nhớ provider OAuth trong prefs nên cold-start không bơm API key đè lên OAuth', async () => {
    const dir = tmp()
    const prefsFile = join(dir, 'prefs.json')
    const secrets = new SecretStore(join(dir, 'key.json'), box)
    secrets.set('openai', 'sk-openai-stored')
    secrets.set('anthropic', 'sk-anthropic-stored')

    // Phiên 1: phát hiện OpenAI đang đăng nhập OAuth → ghi nhớ vào prefs.aiOAuthProviders.
    const svc1 = await AccountService.create({
      dataDir: dir, prefsFile, secrets,
      openExternal: () => {}, notify: () => {}, notice: () => {}, modelsChanged: () => {}, ask: async () => null,
      nex: fakeBackend([
        { id: 'openai', name: 'OpenAI', methods: [{ type: 'oauth' }], connections: [{ type: 'credential', id: 'cred_1', label: 'me', method: 'oauth' }] },
        { id: 'anthropic', name: 'Anthropic', methods: [{ type: 'key' }], connections: [] }
      ])
    })
    await svc1.refreshCatalog()
    expect(svc1.isUsingOAuth('openai')).toBe(true)
    expect(svc1.builtinProviderEnv()).toEqual({ ANTHROPIC_API_KEY: 'sk-anthropic-stored' })

    // Phiên 2 (cold-start, CHƯA gọi refreshCatalog): vẫn ưu tiên OAuth cho openai, vẫn bơm ANTHROPIC_API_KEY cho anthropic.
    const svc2 = await AccountService.create({
      dataDir: dir, prefsFile, secrets: new SecretStore(join(dir, 'key.json'), box),
      openExternal: () => {}, notify: () => {}, notice: () => {}, modelsChanged: () => {}, ask: async () => null,
      nex: fakeBackend([])
    })
    expect(svc2.isUsingOAuth('openai')).toBe(true)
    expect(svc2.builtinProviderEnv()).toEqual({ ANTHROPIC_API_KEY: 'sk-anthropic-stored' })
    expect(svc2.builtinEnvProviderIds()).toEqual(['anthropic'])
  })

  it('B05: NexAccountManager.selectModel cho phép id="" để bỏ chọn và logout hỗ trợ ignoreMissing cho provider chỉ dùng key', async () => {
    const dir = tmp()
    const prefsFile = join(dir, 'prefs.json')
    writeFileSync(prefsFile, JSON.stringify({ nexSelectedModel: { provider: 'openai', id: 'gpt-5' } }))
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/api/integration') { res.end(JSON.stringify({ data: [] })); return }
      if (req.url === '/api/model') { res.end(JSON.stringify({ data: [] })); return }
      res.statusCode = 404
      res.end('{}')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    const manager = new NexAccountManager({
      connect: async () => ({ baseUrl: `http://127.0.0.1:${port}`, password: 'pw' }),
      openExternal: () => {},
      prefsFile
    })
    await manager.selectModel('openai', '')
    expect(manager.selected()).toBeNull()

    // Provider chỉ dùng API key không có trong /api/integration: ignoreMissing=true không ném bad_param.
    writeFileSync(prefsFile, JSON.stringify({ nexSelectedModel: { provider: 'openrouter', id: 'or-1' } }))
    await expect(manager.logout('openrouter')).rejects.toMatchObject({ code: 'bad_param' })
    await expect(manager.logout('openrouter', { ignoreMissing: true })).resolves.toBeUndefined()
    expect(manager.selected()).toBeNull()
  })
})

describe('B04: Cầu nối trang đồ thị ánh xạ ngược id Graphify sang node_id thật trong graph.db', () => {
  it('khi getNode lỗi với id Graphify, resolveGraphNode trả nút graph.db để selection.id dùng được cho Vùng ảnh hưởng', async () => {
    const realNode: GraphNode = {
      id: 'src/service/order.ts::createOrder#function',
      kind: 'function',
      label: 'createOrder',
      qualified_name: 'src/service/order.ts::createOrder',
      language: 'typescript',
      file: 'src/service/order.ts',
      line_start: 14,
      line_end: 30,
      is_test: false,
      origin: 'ast',
      signature: null,
      community: null
    }
    const resolveGraphNode = vi.fn(async () => realNode)
    const result = await handlePageNodeMessage({
      sender: { id: 7, getType: () => 'webview', getURL: () => pageUrl('pid-1', 'graph.html') },
      senderFrame: { parent: null },
      binding: { guestId: 7, ownerId: 3, projectId: 'pid-1', root: '/proj/one' },
      payload: { id: 'src_service_order_createorder', label: 'createOrder()' },
      getNode: async () => { throw new Error('404 not found') },
      getPageNode: async () => ({ file: 'src/service/order.ts', line: 14 }),
      resolveGraphNode
    })
    expect(resolveGraphNode).toHaveBeenCalledWith('pid-1', {
      file: 'src/service/order.ts',
      line: 14,
      label: 'createOrder()',
      id: 'src_service_order_createorder'
    })
    expect(result?.selection).toMatchObject({
      id: 'src/service/order.ts::createOrder#function',
      label: 'createOrder',
      sourceFile: 'src/service/order.ts',
      sourceLine: 14,
      sourceLocation: 'src/service/order.ts:14'
    })
  })
})

describe('BUG-09: Dọn tiến trình con & listener khi DebugManager / LspManager timeout hoặc lỗi khởi tạo', () => {
  function fakeChild(): ChildProcess & { killMock: ReturnType<typeof vi.fn>; stdoutStream: PassThrough; stdinStream: PassThrough } {
    const emitter = new EventEmitter()
    const stdoutStream = new PassThrough()
    const stdinStream = new PassThrough()
    const killMock = vi.fn(() => {
      Object.assign(emitter, { exitCode: 1 })
      emitter.emit('exit', 1, 'SIGTERM')
      return true
    })
    return Object.assign(emitter, {
      stdout: stdoutStream,
      stdin: stdinStream,
      stderr: null,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: killMock,
      killMock,
      stdoutStream,
      stdinStream
    }) as unknown as ChildProcess & { killMock: ReturnType<typeof vi.fn>; stdoutStream: PassThrough; stdinStream: PassThrough }
  }

  it('DebugManager.startNode timeout → gỡ listener stdout và kill tiến trình js-debug', async () => {
    const root = tmp()
    const child = fakeChild()
    const manager = new DebugManager(root, () => {}, {
      adapterTimeoutMs: 40,
      spawnImpl: (() => child) as unknown as typeof import('node:child_process').spawn
    })
    await expect(manager.run(root, { kind: 'node', request: 'launch', args: { program: join(root, 'a.js') } }, {}))
      .rejects.toMatchObject({ code: 'adapter_timeout' })
    expect(child.killMock).toHaveBeenCalledTimes(1)
    expect(child.stdoutStream.listenerCount('data')).toBe(0)
  })

  it('LspManager initialize timeout → kill child và xoá khỏi cache servers để lần gọi kế tiếp khởi tạo mới', async () => {
    const root = tmp()
    writeFileSync(join(root, 'a.ts'), 'export const x = 1\n')
    const children: ReturnType<typeof fakeChild>[] = []
    const manager = new LspManager({
      initTimeoutMs: 40,
      launchImpl: () => {
        const c = fakeChild()
        children.push(c)
        return c
      }
    })
    await expect(manager.open(root, 'a.ts', 'export const x = 1\n')).rejects.toThrow()
    expect(children).toHaveLength(1)
    expect(children[0].killMock).toHaveBeenCalledTimes(1)

    // Lần mở tiếp theo KHÔNG tái sử dụng Promise reject cũ mà spawn tiến trình mới.
    await expect(manager.open(root, 'a.ts', 'export const x = 1\n')).rejects.toThrow()
    expect(children).toHaveLength(2)
    expect(children[1].killMock).toHaveBeenCalledTimes(1)
    manager.stopAll()
  })
})

describe('BUG-10: NexSession tách pendingEdits & crlfFixups theo callId, tool lỗi không xoá checkpoint của tool khác', () => {
  it('call-2 thất bại không xoá bản chụp checkpoint và CRLF fixup của call-1', async () => {
    const root = tmp()
    writeFileSync(join(root, 'a.ts'), 'const a = 1\r\n')
    writeFileSync(join(root, 'b.ts'), 'const b = 1\n')

    let listener: ((event: { type: string; data?: Record<string, unknown> }) => void) | null = null
    const recorded: { path: string; before: string | null; after: string | null }[] = []
    const client: NexSessionClient = {
      createSession: async () => ({ id: 'ses_1' }),
      prompt: async () => {},
      interrupt: async () => {},
      setModel: async () => {},
      replyPermission: async () => {},
      subscribe: (cb) => { listener = cb; return () => { listener = null } }
    }

    const session = new NexSession({
      root,
      client,
      model: { provider: 'openai', id: 'gpt-5' },
      isEdit: () => true,
      gate: {
        request: async () => ({ allow: true }),
        checkCommand: async () => ({ allow: false, reason: 'off' })
      },
      getCheckpoints: () => ({
        recordExternalWrite: async ({ path, before, after }) => {
          recorded.push({ path, before: before?.text ?? null, after: after?.text ?? null })
          return true
        }
      })
    })
    session.subscribe(() => {})

    const promptPromise = session.prompt('sửa hai tệp')
    // Đợi tạo phiên & subscribe xong.
    await new Promise((r) => setTimeout(r, 20))

    // Duyệt song song hai tool edit `call-1` (a.ts CRLF) và `call-2` (b.ts).
    listener!({ type: 'session.tool.input.started', data: { sessionID: 'ses_1', id: 'call-1', name: 'edit' } })
    listener!({ type: 'session.tool.input.started', data: { sessionID: 'ses_1', id: 'call-2', name: 'edit' } })
    listener!({
      type: 'permission.asked',
      data: {
        sessionID: 'ses_1', id: 'perm_1', action: 'edit',
        source: { type: 'tool', messageID: 'm1', id: 'call-1' },
        metadata: { filepath: 'a.ts', diff: '@@ -1,1 +1,1 @@\n-const a = 1\n+const a = 2\n' }
      }
    })
    listener!({
      type: 'permission.asked',
      data: {
        sessionID: 'ses_1', id: 'perm_2', action: 'edit',
        source: { type: 'tool', messageID: 'm1', id: 'call-2' },
        metadata: { filepath: 'b.ts', diff: '@@ -1,1 +1,1 @@\n-const b = 1\n+const b = 2\n' }
      }
    })
    await new Promise((r) => setTimeout(r, 30))

    // OpenCode ghi a.ts bằng LF (mất CRLF); call-2 thất bại trước khi call-1 thành công.
    writeFileSync(join(root, 'a.ts'), 'const a = 2\n')
    listener!({ type: 'session.tool.failed', data: { sessionID: 'ses_1', id: 'call-2', error: 'patch failed' } })
    listener!({ type: 'session.tool.success', data: { sessionID: 'ses_1', id: 'call-1', content: [] } })
    listener!({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await promptPromise

    // Checkpoint của a.ts (call-1) VẪN được ghi đầy đủ và CRLF được khôi phục; b.ts (call-2 lỗi) không bị ghi nhầm.
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('const a = 2\r\n')
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ path: 'a.ts', before: 'const a = 1\n', after: 'const a = 2\n' })
    await session.dispose()
  })

  it('B27-17: OpenCode 2.6.7 gửi source.id khác toolCallId vẫn chốt checkpoint và gọi onCheckpoint trước khi prompt xong', async () => {
    const root = tmp()
    writeFileSync(join(root, 'demo.js'), 'export const x = 1\n')

    const listenerRef: { fn: ((event: { type: string; data?: Record<string, unknown> }) => void) | null } = { fn: null }
    const recorded: { path: string; before: string | null; after: string | null }[] = []
    let checkpointNotifications = 0
    const client: NexSessionClient = {
      createSession: async () => ({ id: 'ses_b27_17' }),
      prompt: async () => {},
      interrupt: async () => {},
      setModel: async () => {},
      replyPermission: async () => {},
      subscribe: (cb) => { listenerRef.fn = cb; return () => { listenerRef.fn = null } }
    }

    const session = new NexSession({
      root,
      client,
      model: { provider: 'opencode', id: 'deepseek' },
      isEdit: () => true,
      gate: {
        request: async () => ({ allow: true }),
        checkCommand: async () => ({ allow: false, reason: 'off' })
      },
      getCheckpoints: () => ({
        recordExternalWrite: async ({ path, before, after }) => {
          recorded.push({ path, before: before?.text ?? null, after: after?.text ?? null })
          return true
        }
      }),
      onCheckpoint: () => { checkpointNotifications++ }
    })
    session.subscribe(() => {})

    const promptPromise = session.prompt('thêm JSDoc')
    await new Promise((r) => setTimeout(r, 20))

    // OpenCode 2.6.7: toolCallId là `call_abc`, nhưng permission.asked gắn `source.id` là `prt_xyz` (khác `call_abc`)
    const emit = listenerRef.fn
    expect(emit).not.toBeNull()
    if (!emit) throw new Error('missing listener')
    emit({ type: 'session.tool.input.started', data: { sessionID: 'ses_b27_17', id: 'call_abc', name: 'edit' } })
    emit({
      type: 'permission.asked',
      data: {
        sessionID: 'ses_b27_17', id: 'perm_b27', action: 'edit',
        source: { type: 'part', id: 'prt_xyz' },
        metadata: { filepath: 'demo.js', diff: '@@ -1,1 +1,2 @@\n+/** JSDoc */\n export const x = 1\n' }
      }
    })
    await new Promise((r) => setTimeout(r, 30))

    writeFileSync(join(root, 'demo.js'), '/** JSDoc */\nexport const x = 1\n')
    emit({ type: 'session.tool.success', data: { sessionID: 'ses_b27_17', id: 'call_abc', content: [] } })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_b27_17' } })
    await promptPromise

    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({
      path: 'demo.js',
      before: 'export const x = 1\n',
      after: '/** JSDoc */\nexport const x = 1\n'
    })
    expect(checkpointNotifications).toBe(1)
    await session.dispose()
  })
})

describe('ENG-09 (Desktop): tắt êm engine qua POST /v1/shutdown có Bearer token trước khi SIGTERM/SIGKILL', () => {
  it('requestGracefulShutdown gửi POST /v1/shutdown với Authorization Bearer', async () => {
    let seenAuth = ''
    let seenPath = ''
    let seenMethod = ''
    const server = createServer((req, res) => {
      seenAuth = String(req.headers.authorization ?? '')
      seenPath = req.url ?? ''
      seenMethod = req.method ?? ''
      res.statusCode = 200
      res.end('{"ok":true}')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    const ok = await requestGracefulShutdown(`http://127.0.0.1:${port}`, 'tok-123')
    expect(ok).toBe(true)
    expect(seenMethod).toBe('POST')
    expect(seenPath).toBe('/v1/shutdown')
    expect(seenAuth).toBe('Bearer tok-123')
  })

  it('startEngine.stop() gọi POST /v1/shutdown và thoát êm không cần chờ timeout hay SIGKILL', async () => {
    const dir = tmp()
    const marker = join(dir, 'shutdown.txt')
    const script = join(dir, 'graceful-engine.mjs')
    writeFileSync(script, `
import http from 'node:http'
import { writeFileSync } from 'node:fs'
const token = process.env.NEXGRAPH_TOKEN
const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/v1/shutdown' && req.headers.authorization === 'Bearer ' + token) {
    writeFileSync(${JSON.stringify(marker)}, 'graceful-ok')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
    setTimeout(() => server.close(() => process.exit(0)), 10)
    return
  }
  res.writeHead(404); res.end('{}')
})
server.listen(0, '127.0.0.1', () => {
  console.log(JSON.stringify({ event: 'ready', port: server.address().port, pid: process.pid }))
})
`)
    const handle = await startEngine({ command: process.execPath, args: [script] }, { dataDir: dir })
    const startMs = Date.now()
    await handle.stop()
    expect(Date.now() - startMs).toBeLessThan(1500)
    expect(readFileSync(marker, 'utf8')).toBe('graceful-ok')
  })
})
