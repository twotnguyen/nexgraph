import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { NexClient, NexHttpError } from '../src/main/features/agent/nex/client'

const servers: Server[] = []
afterEach(() => { for (const server of servers.splice(0)) server.close() })

const start = async (handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; auth: () => string | undefined }> => {
  let authorization: string | undefined
  const server = createServer((req, res) => { authorization = req.headers.authorization; handler(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return { url: `http://127.0.0.1:${port}`, auth: () => authorization }
}

describe('NexClient', () => {
  it('gửi Basic Auth, tạo phiên với model và bóc envelope data', async () => {
    const { url, auth } = await start((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/api/session' && req.method === 'POST') { res.end(JSON.stringify({ data: { id: 'ses_1' } })); return }
      res.statusCode = 404; res.end('{}')
    })
    const client = new NexClient({ baseUrl: url, secret: 'pw' })
    const session = await client.createSession({ title: 'qa', model: { providerID: 'nexgraph', id: 'gpt' } })
    expect(session.id).toBe('ses_1')
    expect(auth()).toBe(`Basic ${Buffer.from('opencode:pw').toString('base64')}`)
  })

  it('ném NexHttpError khi sai mật khẩu, không trả body', async () => {
    const { url } = await start((_req, res) => { res.statusCode = 401; res.end('{"apiKey":"sk-leak"}') })
    const client = new NexClient({ baseUrl: url, secret: 'wrong' })
    await expect(client.info()).rejects.toBeInstanceOf(NexHttpError)
    await expect(client.info()).rejects.not.toThrow('sk-leak')
  })

  it('đọc frame SSE và bỏ qua heartbeat/frame hỏng', async () => {
    const { url } = await start((req, res) => {
      if (req.url !== '/api/event') { res.statusCode = 404; res.end('{}'); return }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': heartbeat\n\n')
      res.write(`data: ${JSON.stringify({ type: 'server.connected', data: {} })}\n\n`)
      res.write('data: {hỏng\n\n')
      res.write(`data: ${JSON.stringify({ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'Xin chào' } })}\n\n`)
      setTimeout(() => res.end(), 20)
    })
    const client = new NexClient({ baseUrl: url, secret: 'pw', reconnectDelayMs: 5_000 })
    const events: string[] = []
    const stop = client.subscribe((event) => events.push(event.type))
    await new Promise((resolve) => setTimeout(resolve, 150))
    stop()
    expect(events).toEqual(['server.connected', 'session.text.delta'])
  })

  it('trả lời permission đúng đường dẫn và decision', async () => {
    const seen: string[] = []
    const bodies: unknown[] = []
    const { url } = await start((req, res) => {
      seen.push(`${req.method} ${req.url}`)
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => { if (req.url?.includes('/permission/')) bodies.push(JSON.parse(raw)); res.statusCode = 204; res.end() })
    })
    const client = new NexClient({ baseUrl: url, secret: 'pw' })
    await client.replyPermission('ses_1', 'per_1', 'once')
    await client.replyPermission('ses_1', 'per_2', 'reject', 'đoạn cần thay không khớp')
    await client.interrupt('ses_1')
    expect(seen).toEqual(['POST /api/session/ses_1/permission/per_1/reply', 'POST /api/session/ses_1/permission/per_2/reply', 'POST /api/session/ses_1/interrupt'])
    expect(bodies).toEqual([{ decision: 'once' }, { decision: 'reject', message: 'đoạn cần thay không khớp' }])
  })

  it('models() đọc cost dạng mảng của OpenCode 2.6.7 và tương thích ngược dạng object', async () => {
    const { url } = await start((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/api/model') {
        res.end(JSON.stringify({
          data: [
            { providerID: 'opencode', id: 'big-pickle', name: 'Big Pickle', cost: [], settings: { apiKey: 'sk-secret' } },
            {
              providerID: 'opencode',
              id: 'promo-model',
              cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }]
            },
            {
              providerID: 'openai',
              id: 'gpt-5',
              cost: [
                { tier: { type: 'context', size: 200_000 }, input: 10, output: 20, cache: { read: 1, write: 2 } },
                { input: 2.5, output: 10, cache: { read: 0.25, write: 0.5 } }
              ]
            },
            { providerID: 'custom', id: 'unknown-price', cost: [] },
            { providerID: 'legacy', id: 'old-shape', cost: { input: 1, output: 2 } }
          ]
        }))
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
    const client = new NexClient({ baseUrl: url, secret: 'pw' })
    const models = await client.models()
    expect(models.find((m) => m.id === 'big-pickle')?.cost).toEqual({ input: 0, output: 0 })
    expect(models.find((m) => m.id === 'promo-model')?.cost).toEqual({ input: 0, output: 0 })
    expect(models.find((m) => m.id === 'gpt-5')?.cost).toEqual({ input: 2.5, output: 10 })
    expect(models.find((m) => m.id === 'unknown-price')?.cost).toBeUndefined()
    expect(models.find((m) => m.id === 'old-shape')?.cost).toEqual({ input: 1, output: 2 })
    expect(JSON.stringify(models)).not.toContain('sk-secret')
  })
})
