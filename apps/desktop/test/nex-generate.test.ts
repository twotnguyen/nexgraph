import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountService, type AccountNexBackend } from '../src/main/features/agent/accounts'
import { NexClient } from '../src/main/features/agent/nex/client'
import { FREE_GENERATE_PERMISSIONS, nexGenerateText } from '../src/main/features/agent/nex/generate'
import { directTransport, nexComplete, selectedModelLabel } from '../src/main/features/semantic/semantic-models'
import { SecretStore, type SecretBox } from '../src/main/platform/settings'

vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }]
}))

const box: SecretBox = {
  available: () => true,
  encrypt: (s) => Buffer.from(s).toString('base64'),
  decrypt: (b) => Buffer.from(b, 'base64').toString('utf8')
}

const servers: Server[] = []
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type RouteHandler = (req: IncomingMessage, res: ServerResponse, body: string) => void

async function fakeOpenCode(routes: Record<string, RouteHandler>): Promise<{
  client: NexClient
  requests: { method: string; url: string; body: string }[]
  emitSse: (type: string, data: Record<string, unknown>) => void
}> {
  const requests: { method: string; url: string; body: string }[] = []
  const sseClients: ServerResponse[] = []

  const server = createServer((req, res) => {
    const method = req.method ?? 'GET'
    const url = req.url ?? '/'
    if (method === 'GET' && url === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write(': ok\n\n')
      sseClients.push(res)
      req.on('close', () => {
        const idx = sseClients.indexOf(res)
        if (idx >= 0) sseClients.splice(idx, 1)
      })
      return
    }
    let body = ''
    req.on('data', (chunk) => { body += String(chunk) })
    req.on('end', () => {
      requests.push({ method, url, body })
      const pathOnly = url.split('?')[0]
      const handler = routes[`${method} ${url}`] ?? routes[`${method} ${pathOnly}`]
      if (handler) {
        handler(req, res, body)
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not found' }))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    client: new NexClient({ baseUrl: `http://127.0.0.1:${port}`, secret: 'test-pw' }),
    requests,
    emitSse: (type, data) => {
      const payload = `data: ${JSON.stringify({ type, data })}\n\n`
      for (const clientRes of sseClients) clientRes.write(payload)
    }
  }
}

const json = (res: ServerResponse, data: unknown, status = 200): void => {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(data))
}

describe('nexGenerateText (R2d — gọi model không tool qua OpenCode 2.4.1)', () => {
  it('provider trả phí / tuỳ chỉnh: làm ấm GET /api/model?location[directory]= rồi gọi POST /api/experimental/generate/text, không tạo phiên', async () => {
    const { client, requests } = await fakeOpenCode({
      'GET /api/model': (_req, res) => json(res, { data: [{ providerID: 'nexgraph', id: 'm1' }] }),
      'POST /api/experimental/generate/text': (_req, res) => json(res, { data: { text: 'feat: thêm nút lưu' } })
    })
    const result = await nexGenerateText(client, {
      system: 'Viết thông điệp commit',
      user: 'diff --git a/a.ts b/a.ts',
      model: { providerID: 'nexgraph', id: 'm1' },
      configDir: '/tmp/nex-cfg',
      freeOpencode: false
    })
    expect(result.text).toBe('feat: thêm nút lưu')
    // B02: endpoint stateless không trả usage → ước lượng bảo thủ theo độ dài prompt/output (> 0) để chặn ngân sách token.
    expect(result.inputTokens).toBeGreaterThan(0)
    expect(result.outputTokens).toBeGreaterThan(0)
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /api/model?location%5Bdirectory%5D=%2Ftmp%2Fnex-cfg',
      'POST /api/experimental/generate/text'
    ])
    const payload = JSON.parse(requests[1].body) as Record<string, unknown>
    expect(payload.model).toEqual({ providerID: 'nexgraph', id: 'm1' })
    expect(payload.prompt).toContain('Viết thông điệp commit')
    expect(payload.prompt).toContain('diff --git a/a.ts b/a.ts')
    expect(payload).not.toHaveProperty('tools')
  })

  it('tự phục hồi lỗi cold-start 404 trên POST /api/experimental/generate/text (R0 §4.1)', async () => {
    let calls = 0
    const { client, requests } = await fakeOpenCode({
      'GET /api/model': (_req, res) => json(res, { data: [] }),
      'POST /api/experimental/generate/text': (_req, res) => {
        calls++
        if (calls === 1) json(res, { error: 'Provider not found' }, 404)
        else json(res, { data: { text: 'ok-after-warmup' } })
      }
    })
    const result = await nexGenerateText(client, {
      user: 'ping',
      model: { providerID: 'openai', id: 'gpt-5' }
    })
    expect(result.text).toBe('ok-after-warmup')
    expect(calls).toBe(2)
    expect(requests.filter((r) => r.url.startsWith('/api/model'))).toHaveLength(2)
  })

  it('model miễn phí opencode/*: tạo phiên tạm với FREE_GENERATE_PERMISSIONS, gọi session/:id/generate và luôn xoá phiên tạm', async () => {
    let createdPayload: Record<string, unknown> | null = null
    const { client, requests } = await fakeOpenCode({
      'POST /api/session': (_req, res, body) => {
        createdPayload = JSON.parse(body) as Record<string, unknown>
        json(res, { data: { id: 'ses_tmp_free' } })
      },
      'POST /api/session/ses_tmp_free/generate': (_req, res) => {
        json(res, { data: { text: 'fix: sửa lỗi đọc tệp', tokens: { input: 120, output: 18, reasoning: 4, cache: { read: 10, write: 0 } } } })
      },
      'DELETE /api/session/ses_tmp_free': (_req, res) => { res.statusCode = 204; res.end() }
    })
    const result = await nexGenerateText(client, {
      system: 'Tóm tắt ngắn',
      user: 'Nội dung mẫu',
      model: { providerID: 'opencode', id: 'big-pickle' },
      freeOpencode: true
    })
    expect(result).toEqual({ text: 'fix: sửa lỗi đọc tệp', inputTokens: 130, outputTokens: 22 })
    expect(createdPayload).toMatchObject({
      model: { providerID: 'opencode', id: 'big-pickle' },
      permissions: FREE_GENERATE_PERMISSIONS
    })
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'POST /api/session',
      'POST /api/session/ses_tmp_free/generate',
      'DELETE /api/session/ses_tmp_free'
    ])
  })

  it('model miễn phí opencode/* lỗi vẫn xoá phiên tạm (không rò phiên mồ côi trong opencode.db)', async () => {
    const { client, requests } = await fakeOpenCode({
      'POST /api/session': (_req, res) => json(res, { data: { id: 'ses_err' } }),
      'POST /api/session/ses_err/generate': (_req, res) => json(res, { error: 'rate limit' }, 429),
      'DELETE /api/session/ses_err': (_req, res) => { res.statusCode = 204; res.end() }
    })
    await expect(nexGenerateText(client, {
      user: 'hi',
      model: { providerID: 'opencode', id: 'big-pickle' },
      freeOpencode: true
    })).rejects.toThrow()
    expect(requests.some((r) => r.method === 'DELETE' && r.url === '/api/session/ses_err')).toBe(true)
  })

  it('model miễn phí opencode/* tự phục hồi 503 cold-start (khi plugin read-alias chưa kích hoạt xong)', async () => {
    let attempts = 0
    const { client, requests } = await fakeOpenCode({
      'GET /api/model': (_req, res) => json(res, { data: [] }),
      'POST /api/session': (_req, res) => json(res, { data: { id: 'ses_503' } }),
      'POST /api/session/ses_503/generate': (_req, res) => {
        attempts++
        if (attempts === 1) json(res, { error: 'FreeUsageLimitError' }, 503)
        else json(res, { data: { text: 'ok-after-503', tokens: { input: 50, output: 10 } } })
      },
      'DELETE /api/session/ses_503': (_req, res) => { res.statusCode = 204; res.end() }
    })
    const result = await nexGenerateText(client, {
      user: 'hi',
      model: { providerID: 'opencode', id: 'big-pickle' },
      freeOpencode: true
    })
    expect(result).toEqual({ text: 'ok-after-503', inputTokens: 50, outputTokens: 10 })
    expect(attempts).toBe(2)
    expect(requests.some((r) => r.method === 'DELETE' && r.url === '/api/session/ses_503')).toBe(true)
  })

  it('chunk kèm ảnh (W9): gửi files data-URI qua phiên tạm, từ chối mọi permission.asked và xoá phiên sau khi xong', async () => {
    const captured: { promptBody?: Record<string, unknown>; rejectedPerm?: Record<string, unknown> } = {}
    const mock = await fakeOpenCode({
      'POST /api/session': (_req, res) => json(res, { data: { id: 'ses_img' } }),
      'POST /api/session/ses_img/prompt': (_req, res, body) => {
        captured.promptBody = JSON.parse(body) as Record<string, unknown>
        res.statusCode = 204
        res.end()
        setTimeout(() => {
          mock.emitSse('permission.asked', { sessionID: 'ses_img', id: 'perm_1', action: 'shell' })
          mock.emitSse('session.text.delta', { sessionID: 'ses_img', delta: '{"nodes":' })
          mock.emitSse('session.text.delta', { sessionID: 'ses_img', delta: '[]}' })
          mock.emitSse('session.step.ended', { sessionID: 'ses_img', tokens: { input: 200, output: 30, cache: { read: 0, write: 0 } } })
          mock.emitSse('session.execution.succeeded', { sessionID: 'ses_img' })
        }, 15)
      },
      'POST /api/session/ses_img/permission/perm_1/reply': (_req, res, body) => {
        captured.rejectedPerm = JSON.parse(body) as Record<string, unknown>
        res.statusCode = 204
        res.end()
      },
      'DELETE /api/session/ses_img': (_req, res) => { res.statusCode = 204; res.end() }
    })
    const result = await nexGenerateText(mock.client, {
      system: 'Trích xuất khái niệm từ sơ đồ',
      user: 'Phân tích ảnh',
      model: { providerID: 'nexgraph', id: 'vision-m' },
      images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]
    })
    expect(result).toEqual({ text: '{"nodes":[]}', inputTokens: 200, outputTokens: 30 })
    expect(captured.promptBody?.files).toEqual([{ uri: 'data:image/png;base64,iVBORw0KGgo=', name: 'image-1.png' }])
    expect(captured.rejectedPerm).toMatchObject({ decision: 'reject' })
    expect(mock.requests.some((r) => r.method === 'DELETE' && r.url === '/api/session/ses_img')).toBe(true)
  })
})

describe('semantic-models (W9 đường A nexComplete & đường B directTransport)', () => {
  it('nexComplete chạy được cả đường nhà cung cấp trả phí/tuỳ chỉnh lẫn model miễn phí OpenCode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-sem-models-'))
    dirs.push(dir)
    const calls: { model?: { providerID: string; id: string }; freeOpencode?: boolean; images?: unknown[] }[] = []
    const backend: AccountNexBackend = {
      listIntegrations: async () => [],
      listModels: async () => [
        { providerID: 'opencode', id: 'big-pickle', name: 'Big Pickle', cost: { input: 0, output: 0 }, limit: { context: 200_000, output: 8_192 } }
      ],
      defaultModel: async () => ({ providerID: 'opencode', id: 'big-pickle' }),
      startOAuth: async () => ({ attemptID: 'a', url: 'https://auth.example' }),
      oauthStatus: async () => ({ status: 'pending' }),
      completeOAuth: async () => {},
      cancelOAuth: async () => {},
      removeCredential: async () => {},
      generate: async (req) => {
        calls.push({ model: req.model, freeOpencode: req.freeOpencode, images: req.images })
        return { text: '{"concepts":[]}', inputTokens: 50, outputTokens: 12 }
      }
    }
    const svc = await AccountService.create({
      dataDir: dir,
      prefsFile: join(dir, 'prefs.json'),
      secrets: new SecretStore(join(dir, 'key.json'), box),
      openExternal: () => {}, notify: () => {}, notice: () => {}, modelsChanged: () => {}, ask: async () => null,
      nex: backend
    })

    // 1. Mặc định model miễn phí OpenCode
    await svc.ensureSelectionReady()
    expect(selectedModelLabel(svc)).toBe('opencode / big-pickle')
    const freeRes = await nexComplete(svc)({ chunk_id: 'c1', system: 'sys', user: 'doc', max_output_tokens: 500 }, new AbortController().signal)
    expect(freeRes).toEqual({ text: '{"concepts":[]}', inputTokens: 50, outputTokens: 12 })
    expect(calls[0]).toMatchObject({ model: { providerID: 'opencode', id: 'big-pickle' }, freeOpencode: true })
    await expect(directTransport(svc)).rejects.toMatchObject({ code: 'ai_not_configured' })

    // 2. Chuyển sang nhà cung cấp tuỳ chỉnh (OpenAI-compatible)
    await svc.saveCustomProvider({ id: 'acme', label: 'Acme', baseUrl: 'https://acme.example/v1', model: 'm-sem' }, 'sk-sem')
    svc.selectModel('acme', 'm-sem')
    expect(selectedModelLabel(svc)).toBe('acme / m-sem')
    const paidRes = await nexComplete(svc)({
      chunk_id: 'c2', system: 'sys', user: 'img', max_output_tokens: 500, images: ['AAAA'], image_types: ['image/webp']
    }, new AbortController().signal)
    expect(paidRes.text).toBe('{"concepts":[]}')
    expect(calls[1]).toMatchObject({
      model: { providerID: 'nexgraph', id: 'm-sem' },
      freeOpencode: false,
      images: [{ data: 'AAAA', mimeType: 'image/webp' }]
    })
    await expect(directTransport(svc)).resolves.toEqual({
      kind: 'direct', base_url: 'https://acme.example/v1', api_key: 'sk-sem', model: 'm-sem', provider: 'openai_compat'
    })
  })
})
