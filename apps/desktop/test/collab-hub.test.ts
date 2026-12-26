import { afterEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import type { CollabEvent } from '@nexgraph/contracts/api'
import { CollabHub, selectLanAddresses } from '../src/main/features/collab/hub'

const hubs: CollabHub[] = []
const sockets: WebSocket[] = []
const make = (opts?: { authTimeoutMs?: number }) => {
  const events: CollabEvent[] = []
  const hub = new CollabHub((e) => events.push(e), opts)
  hubs.push(hub)
  return { hub, events }
}
const rawWs = (url: string, opts?: ConstructorParameters<typeof WebSocket>[2]) => {
  const ws = new WebSocket(url, opts)
  sockets.push(ws)
  return ws
}
afterEach(() => {
  for (const s of sockets.splice(0)) {
    try { s.terminate() } catch { /* đã đóng */ }
  }
  for (const h of hubs.splice(0)) h.stop()
})

/** Token hợp lệ về định dạng nhưng chắc chắn sai. */
const wrongToken = (token: string) => (token === 'A'.repeat(22) ? 'B'.repeat(22) : 'A'.repeat(22))
const serverAddress = (hub: CollabHub) => (hub as unknown as { server: { address(): { address: string } } }).server.address().address

it('máy chia sẻ và hai người tham gia chuyển gói cho nhau; sai mã bị từ chối', async () => {
  const host = make()
  const { port, code } = await host.hub.host({ file: 'src/app.ts', host: 'Máy A' }, 0, '127.0.0.1')
  const wrong = make()
  await expect(wrong.hub.join(`127.0.0.1:${port}`, wrongToken(code))).rejects.toMatchObject({ code: 'connect_failed' })
  const a = make()
  const b = make()
  expect(await a.hub.join(`127.0.0.1:${port}`, code)).toEqual({ file: 'src/app.ts', host: 'Máy A' })
  await b.hub.join(`127.0.0.1:${port}`, code)
  await vi.waitFor(() => expect(host.events).toContainEqual({ type: 'peers', count: 2 }))
  expect(host.events.filter((e) => e.type === 'joined')).toHaveLength(2)

  // Người tham gia A gửi: máy chia sẻ và B nhận; A không nhận lại gói của mình.
  a.hub.send(new Uint8Array([1, 2, 3]))
  const got = (events: CollabEvent[]) => events.filter((e): e is Extract<CollabEvent, { type: 'message' }> => e.type === 'message').map((e) => [...e.data])
  await vi.waitFor(() => expect(got(host.events)).toEqual([[1, 2, 3]]))
  await vi.waitFor(() => expect(got(b.events)).toEqual([[1, 2, 3]]))
  expect(got(a.events)).toEqual([])
  // Máy chia sẻ gửi: mọi người tham gia nhận.
  host.hub.send(new Uint8Array([9]))
  await vi.waitFor(() => expect(got(a.events)).toEqual([[9]]))
  await vi.waitFor(() => expect(got(b.events)).toEqual([[1, 2, 3], [9]]))

  host.hub.stop()
  await vi.waitFor(() => expect(a.events).toContainEqual({ type: 'closed' }))
  await expect(make().hub.join('không hợp lệ', '12')).rejects.toMatchObject({ code: 'bad_param' })
})

it('mã mời dài 22 ký tự base64url và server chỉ lắng nghe trên địa chỉ được chỉ định', async () => {
  const host = make()
  const { port, code, addresses } = await host.hub.host({ file: 'src/app.ts', host: 'Máy A' }, 0, '127.0.0.1')
  expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/)
  expect(addresses).toEqual(['127.0.0.1'])
  expect(serverAddress(host.hub)).toBe('127.0.0.1')
  expect(serverAddress(host.hub)).not.toBe('0.0.0.0')
  const wrong = make()
  await expect(wrong.hub.join(`127.0.0.1:${port}`, wrongToken(code))).rejects.toMatchObject({ code: 'connect_failed' })
})

it('một IP sai 5 lần thì bị khoá tới hết phiên dù sau đó nhập đúng', async () => {
  const host = make()
  const { port, code } = await host.hub.host({ file: 'src/app.ts', host: 'Máy A' }, 0, '127.0.0.1')
  for (let i = 0; i < 5; i++) {
    await expect(make().hub.join(`127.0.0.1:${port}`, wrongToken(code))).rejects.toMatchObject({ code: 'connect_failed' })
  }
  await expect(make().hub.join(`127.0.0.1:${port}`, code)).rejects.toMatchObject({ code: 'connect_failed' })
  expect(host.hub.hosting).toEqual({ file: 'src/app.ts', host: 'Máy A' })
})

it('[SEC-06/M-02] một IP sai lặp lại chỉ bị khoá riêng IP đó, không đánh sập phiên của người khác; từ chối Origin lạ (CSWSH)', async () => {
  const host = make()
  const { port, code } = await host.hub.host({ file: 'src/app.ts', host: 'Máy A' }, 0, '127.0.0.1')
  // CSWSH: trình duyệt gửi header Origin bị chặn 403 ngay và không cộng lỗi phiên.
  const originStatus = await new Promise<number>((resolve, reject) => {
    const ws = rawWs(`ws://127.0.0.1:${port}/`, { headers: { Origin: 'https://evil.example', Authorization: `Bearer ${code}` } })
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
    ws.once('open', () => resolve(101))
    ws.once('error', reject)
  })
  expect(originStatus).toBe(403)
  expect(host.hub.hosting).toEqual({ file: 'src/app.ts', host: 'Máy A' })

  // 20 lần sai từ cùng một IP chỉ khoá riêng IP đó, không làm đóng phiên của chủ nhà.
  for (let i = 0; i < 20; i++) {
    await expect(make().hub.join(`127.0.0.1:${port}`, wrongToken(code))).rejects.toMatchObject({ code: 'connect_failed' })
  }
  expect(host.events).not.toContainEqual({ type: 'closed', reason: 'too_many_failures' })
  expect(host.hub.hosting).toEqual({ file: 'src/app.ts', host: 'Máy A' })
})

it('join từ chối định dạng mã 6 số cũ và từ chối địa chỉ chứa ?token=', async () => {
  const { hub } = make()
  await expect(hub.join('127.0.0.1:41234', '123456')).rejects.toMatchObject({ code: 'bad_param' })
  await expect(hub.join('ws://127.0.0.1:41234/?token=AAAAAAAAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAAAA')).rejects.toMatchObject({ code: 'bad_param' })
})

it('[M-07] URL phát ra không chứa token; kết nối mang ?token=... trên URL bị từ chối kể cả đúng mã', async () => {
  const host = make()
  const hosted = await host.hub.host({ file: 'src/app.ts', host: 'Máy A' }, 0, '127.0.0.1')
  expect(hosted.url).toBe(`ws://127.0.0.1:${hosted.port}`)
  expect(hosted.url).not.toContain('token')
  expect(hosted.url).not.toContain(hosted.code)

  const statusFor = (url: string, headers?: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const ws = rawWs(url, headers ? { headers } : undefined)
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
      ws.once('open', () => resolve(101))
      ws.once('error', (err) => reject(err))
    })

  // ?token= trên URL bị từ chối 401 dù token đúng và dù có kèm header hợp lệ.
  expect(await statusFor(`ws://127.0.0.1:${hosted.port}/?token=${hosted.code}`)).toBe(401)
  expect(await statusFor(`ws://127.0.0.1:${hosted.port}/?token=${hosted.code}`, { Authorization: `Bearer ${hosted.code}` })).toBe(401)
  expect(host.events.filter((e) => e.type === 'joined')).toHaveLength(0)

  // join() chấp nhận cả ws://host:port và xác thực không đặt token trên URL.
  const peer = make()
  expect(await peer.hub.join(hosted.url, hosted.code)).toEqual({ file: 'src/app.ts', host: 'Máy A' })
})

it('[M-07] hỗ trợ xác thực qua header X-NexGraph-Token và tin nhắn đầu { type: "auth", token }', async () => {
  const host = make({ authTimeoutMs: 500 })
  const { port, code } = await host.hub.host({ file: 'src/app.ts', host: 'Máy A' }, 0, '127.0.0.1')

  // 1) Header X-NexGraph-Token
  const byHeader = rawWs(`ws://127.0.0.1:${port}/`, { headers: { 'X-NexGraph-Token': code } })
  const helloHeader = await new Promise<string>((resolve, reject) => {
    byHeader.once('message', (d) => resolve(d.toString()))
    byHeader.once('error', reject)
    byHeader.once('unexpected-response', (_r, res) => reject(new Error(`status ${res.statusCode}`)))
  })
  expect(JSON.parse(helloHeader)).toEqual({ file: 'src/app.ts', host: 'Máy A' })

  // 2) Tin nhắn đầu { type: 'auth', token }
  const byFirstMsg = rawWs(`ws://127.0.0.1:${port}/`)
  await new Promise<void>((resolve, reject) => {
    byFirstMsg.once('open', () => resolve())
    byFirstMsg.once('error', reject)
  })
  const helloFirstPromise = new Promise<string>((resolve, reject) => {
    byFirstMsg.once('message', (d) => resolve(d.toString()))
    byFirstMsg.once('close', (c) => reject(new Error(`closed ${c}`)))
  })
  byFirstMsg.send(JSON.stringify({ type: 'auth', token: code }))
  expect(JSON.parse(await helloFirstPromise)).toEqual({ file: 'src/app.ts', host: 'Máy A' })

  // Gửi gói nhị phân sau khi xác thực bằng tin nhắn đầu → máy chia sẻ nhận được.
  byFirstMsg.send(new Uint8Array([7, 8]))
  const got = () => host.events.filter((e): e is Extract<CollabEvent, { type: 'message' }> => e.type === 'message').map((e) => [...e.data])
  await vi.waitFor(() => expect(got()).toEqual([[7, 8]]))
})

it('[M-07] không gửi auth trong hạn hoặc gửi gói collab trước auth đều bị đóng và không lọt dữ liệu', async () => {
  const host = make({ authTimeoutMs: 120 })
  const { port, code } = await host.hub.host({ file: 'src/app.ts', host: 'Máy A' }, 0, '127.0.0.1')

  // Im lặng quá hạn → đóng mã 4001.
  const silent = rawWs(`ws://127.0.0.1:${port}/`)
  const silentClose = await new Promise<number>((resolve, reject) => {
    silent.once('close', (c) => resolve(c))
    silent.once('error', reject)
  })
  expect(silentClose).toBe(4001)

  // Gửi gói nhị phân trước auth → đóng 4001, không phát sự kiện message.
  const sneaky = rawWs(`ws://127.0.0.1:${port}/`)
  await new Promise<void>((resolve, reject) => {
    sneaky.once('open', () => resolve())
    sneaky.once('error', reject)
  })
  const sneakyClose = new Promise<number>((resolve) => sneaky.once('close', (c) => resolve(c)))
  sneaky.send(new Uint8Array([42, 43]))
  expect(await sneakyClose).toBe(4001)

  // Gửi auth sai token → đóng 4001.
  const badAuth = rawWs(`ws://127.0.0.1:${port}/`)
  await new Promise<void>((resolve, reject) => {
    badAuth.once('open', () => resolve())
    badAuth.once('error', reject)
  })
  const badClose = new Promise<number>((resolve) => badAuth.once('close', (c) => resolve(c)))
  badAuth.send(JSON.stringify({ type: 'auth', token: wrongToken(code) }))
  expect(await badClose).toBe(4001)

  expect(host.events.filter((e) => e.type === 'message' || e.type === 'joined')).toHaveLength(0)
})

it('[COL-01] selectLanAddresses loại bỏ loopback/APIPA 169.254.* và ưu tiên LAN vật lý trước vEthernet/WSL/Docker', () => {
  const mk = (address: string, internal = false) => ({
    address,
    netmask: '255.255.255.0',
    family: 'IPv4' as const,
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`
  })
  const picked = selectLanAddresses({
    Loopback: [mk('127.0.0.1', true)],
    'vEthernet (WSL (Hyper-V firewall))': [mk('172.28.144.1')],
    'Ethernet 2': [mk('169.254.12.34')],
    'Wi-Fi': [mk('192.168.1.42')],
    tailscale0: [mk('100.64.0.9')]
  })
  expect(picked).toEqual(['192.168.1.42', '100.64.0.9', '172.28.144.1'])
})
