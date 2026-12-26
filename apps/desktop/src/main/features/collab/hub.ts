import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import { networkInterfaces } from 'node:os'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type { CollabEvent, CollabHello } from '@nexgraph/contracts/api'
import { UserError } from '../../platform/user-error'

const MAX_PEERS = 8
const MAX_PENDING_AUTH = 16
const MAX_MESSAGE = 16 * 1024 * 1024
const MAX_FAILURES_PER_IP = 5
const MAX_FAILURES_PER_SESSION = 20
export const DEFAULT_AUTH_TIMEOUT_MS = 5_000
const CLOSE_UNAUTHORIZED = 4001
const TOKEN = /^[A-Za-z0-9_-]{22}$/
const fail = (code: string, message: string) => new UserError(code, message)

const VIRTUAL_IFACE_RE =
  /^(?:vethernet|wsl|hyper-v|docker|br-|veth|virbr|vboxnet|vmnet|utun|tun|tap|wg|tailscale|zerotier|hamachi|loopback|npcap)|(?:\b(?:wsl|default switch|hyper-v|virtual|docker)\b)/i
const HOST_ONLY_VIRTUAL_RE =
  /^(?:vethernet|wsl|hyper-v|docker|br-|veth|virbr|vboxnet|vmnet|loopback|npcap)|(?:\b(?:wsl|default switch|hyper-v|virtualbox|vmware|docker)\b)/i

function isApipaIpv4(addr: string): boolean {
  return addr.startsWith('169.254.')
}

function isPrimaryLanIpv4(addr: string): boolean {
  return addr.startsWith('192.168.') || addr.startsWith('10.')
}

function ifacePriority(name: string, addr: string): number {
  if (HOST_ONLY_VIRTUAL_RE.test(name)) return 3
  if (VIRTUAL_IFACE_RE.test(name)) return 2
  if (isPrimaryLanIpv4(addr)) return 0
  return 1
}

/** Chọn và xếp hạng địa chỉ IPv4 LAN từ danh sách interface (bỏ loopback & APIPA 169.254.*, ưu tiên card vật lý trước vEthernet/WSL/Docker). */
export function selectLanAddresses(ifaces: ReturnType<typeof networkInterfaces>): string[] {
  const candidates: { addr: string; rank: number; order: number }[] = []
  let order = 0
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (!entry || entry.family !== 'IPv4' || entry.internal) continue
      if (isApipaIpv4(entry.address)) continue
      candidates.push({ addr: entry.address, rank: ifacePriority(name, entry.address), order: order++ })
    }
  }
  candidates.sort((a, b) => a.rank - b.rank || a.order - b.order)
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of candidates) {
    if (seen.has(item.addr)) continue
    seen.add(item.addr)
    out.push(item.addr)
  }
  return out
}

/** Địa chỉ IPv4 trong mạng LAN của máy (bỏ loopback & link-local APIPA, ưu tiên LAN vật lý), để người khác nhập khi tham gia. */
export function lanAddresses(): string[] {
  return selectLanAddresses(networkInterfaces())
}

/** Chuẩn hoá địa chỉ tham gia (`192.168.1.5:41234` hoặc `ws://192.168.1.5:41234`), từ chối query `?token=`. */
export function normalizeCollabAddress(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || /[?#@\s]/.test(trimmed)) return null
  const withoutScheme = trimmed.startsWith('ws://') ? trimmed.slice(5).replace(/\/$/, '') : trimmed
  const match = /^([\w.-]+):(\d{1,5})$/.exec(withoutScheme)
  if (!match) return null
  const port = Number(match[2])
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null
  return `${match[1]}:${port}`
}

/** Đọc token từ header `Authorization: Bearer <token>` hoặc `X-NexGraph-Token`; `null` nếu client chưa gửi header. */
function extractHeaderToken(headers: IncomingHttpHeaders): string | null {
  const auth = headers.authorization
  if (auth !== undefined) {
    if (typeof auth !== 'string') return ''
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim())
    return match ? match[1] : ''
  }
  const custom = headers['x-nexgraph-token']
  if (custom !== undefined) {
    return typeof custom === 'string' ? custom.trim() : ''
  }
  return null
}

const asBuffer = (data: RawData): Buffer => (Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data))

/**
 * Cộng tác trong LAN kiểu Wu nhưng ngang hàng, không qua máy chủ đám mây: máy chia sẻ mở WebSocket trên cổng ngẫu nhiên,
 * người tham gia nối thẳng bằng địa chỉ `ws://máy:cổng` + mã mời 22 ký tự truyền qua header `Authorization: Bearer`
 * (hoặc `X-NexGraph-Token` / tin nhắn xác thực đầu `{ type: 'auth', token }`), không bao giờ đặt token trên query URL.
 * Main chỉ chuyển tiếp gói nhị phân (bản cập nhật Yjs, trạng thái con trỏ); tài liệu và CRDT nằm ở renderer mỗi bên.
 */
export class CollabHub {
  private server: WebSocketServer | null = null
  private readonly peers = new Set<WebSocket>()
  private readonly pendingAuth = new Map<WebSocket, NodeJS.Timeout>()
  private readonly failures = new Map<string, number>()
  private readonly locked = new Set<string>()
  private failed = 0
  private client: WebSocket | null = null
  private hello: CollabHello | null = null
  private readonly authTimeoutMs: number

  constructor(private readonly emit: (event: CollabEvent) => void, opts: { authTimeoutMs?: number } = {}) {
    this.authTimeoutMs = opts.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS
  }

  /**
   * Bắt đầu chia sẻ; trả về địa chỉ (`ws://máy:cổng`, không kèm token) và mã mời riêng cho người tham gia.
   * Chỉ lắng nghe trên `bindAddress` (mặc định địa chỉ LAN đầu tiên), không mở trên mọi giao diện.
   */
  async host(hello: CollabHello, port = 0, bindAddress?: string): Promise<{ addresses: string[]; port: number; code: string; url: string }> {
    this.stop()
    const wildcard = !bindAddress || bindAddress === '0.0.0.0' || bindAddress === '::'
    const bind = wildcard ? lanAddresses()[0] : bindAddress
    if (!bind) throw fail('no_lan', 'Không tìm thấy địa chỉ LAN để chia sẻ')
    this.failures.clear()
    this.locked.clear()
    this.failed = 0
    const code = randomBytes(16).toString('base64url')
    const expected = Buffer.from(code)
    const matches = (given: string) => { const got = Buffer.from(given); return got.length === expected.length && timingSafeEqual(got, expected) }
    const authenticatedReqs = new WeakSet<IncomingMessage>()
    const recordFailure = (ip: string): void => {
      // SEC-06 / M-02: cô lập giới hạn lỗi theo IP — một IP đã bị khoá không được tiếp tục cộng vào tổng lỗi
      // để đánh sập (DoS) phiên cộng tác của người khác.
      if (this.locked.has(ip)) return
      const count = (this.failures.get(ip) ?? 0) + 1
      this.failures.set(ip, count)
      if (count >= MAX_FAILURES_PER_IP) this.locked.add(ip)
      this.failed += 1
      if (this.failed >= MAX_FAILURES_PER_SESSION) {
        this.stop()
        this.emit({ type: 'closed', reason: 'too_many_failures' })
      }
    }
    const acceptPeer = (socket: WebSocket): void => {
      this.peers.add(socket)
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(hello), () => {})
      }
      this.emit({ type: 'peers', count: this.peers.size })
      // Người mới cần toàn bộ trạng thái hiện tại: renderer bên chia sẻ gửi lại.
      this.emit({ type: 'joined' })
      socket.on('message', (data, isBinary) => {
        if (!isBinary) return
        const message = asBuffer(data)
        this.emit({ type: 'message', data: new Uint8Array(message) })
        for (const other of this.peers) {
          if (other !== socket && other.readyState === WebSocket.OPEN) other.send(message, () => {})
        }
      })
      socket.on('close', () => {
        if (this.peers.delete(socket)) this.emit({ type: 'peers', count: this.peers.size })
      })
    }
    const server = new WebSocketServer({ host: bind, port, maxPayload: MAX_MESSAGE, verifyClient: ({ req }, done) => {
      // SEC-06 / M-02: chống CSWSH — client NexGraph chạy ở main process không gửi header `Origin`;
      // mọi kết nối mang `Origin` từ trình duyệt bị từ chối 403 ngay và không tính vào giới hạn lỗi phiên.
      if (req.headers.origin !== undefined) return done(false, 403)
      const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
      if (this.locked.has(ip)) return done(false, 401)
      // M-07: từ chối mọi kết nối đặt token trên query URL để không lọt vào log/lịch sử URL.
      const parsedUrl = new URL(req.url ?? '/', 'ws://x')
      if (parsedUrl.searchParams.has('token')) { recordFailure(ip); return done(false, 401) }
      const headerToken = extractHeaderToken(req.headers)
      if (headerToken !== null) {
        if (matches(headerToken)) {
          if (this.peers.size >= MAX_PEERS) return done(false, 401)
          authenticatedReqs.add(req)
          return done(true)
        }
        recordFailure(ip)
        return done(false, 401)
      }
      // Không có header: cho nâng cấp sang đường xác thực bằng tin nhắn đầu `{ type: 'auth', token }`.
      if (this.peers.size >= MAX_PEERS || this.pendingAuth.size >= MAX_PENDING_AUTH) return done(false, 401)
      done(true)
    } })
    await new Promise<void>((ok, err) => { server.once('listening', ok); server.once('error', err) })
    // B01: giữ listener error sau khi lắng nghe để lỗi tầng socket không ném uncaught vào main process.
    server.on('error', () => {})
    this.server = server
    this.hello = hello
    server.on('connection', (socket, req) => {
      // B01: gắn listener error bền vững ngay khi nhận kết nối (cả giai đoạn pendingAuth lẫn sau acceptPeer)
      // để ECONNRESET/EPIPE từ peer LAN không bao giờ làm sập tiến trình main của Electron.
      socket.on('error', () => {
        const pendingTimer = this.pendingAuth.get(socket)
        if (pendingTimer) {
          clearTimeout(pendingTimer)
          this.pendingAuth.delete(socket)
        }
        if (this.peers.delete(socket)) this.emit({ type: 'peers', count: this.peers.size })
        socket.terminate()
      })
      if (authenticatedReqs.has(req)) {
        acceptPeer(socket)
        return
      }
      const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
      const clearPending = () => {
        const timer = this.pendingAuth.get(socket)
        if (timer) {
          clearTimeout(timer)
          this.pendingAuth.delete(socket)
        }
      }
      const timer = setTimeout(() => {
        this.pendingAuth.delete(socket)
        recordFailure(ip)
        socket.close(CLOSE_UNAUTHORIZED, 'auth_timeout')
      }, this.authTimeoutMs)
      this.pendingAuth.set(socket, timer)
      socket.once('close', clearPending)
      socket.once('message', (data, isBinary) => {
        clearPending()
        let given = ''
        if (!isBinary) {
          try {
            const parsed: unknown = JSON.parse(asBuffer(data).toString('utf8'))
            if (parsed && typeof parsed === 'object' && 'type' in parsed && parsed.type === 'auth' && 'token' in parsed && typeof parsed.token === 'string') {
              given = parsed.token
            }
          } catch { /* gói không phải JSON xác thực hợp lệ */ }
        }
        if (!this.locked.has(ip) && matches(given) && this.peers.size < MAX_PEERS) {
          acceptPeer(socket)
          return
        }
        if (this.locked.has(ip) || !matches(given)) recordFailure(ip)
        socket.close(CLOSE_UNAUTHORIZED, 'unauthorized')
      })
    })
    const address = server.address()
    const actualPort = typeof address === 'object' && address ? address.port : port
    return { addresses: [bind], port: actualPort, code, url: `ws://${bind}:${actualPort}` }
  }

  /** Tham gia phiên của máy khác; trả về tệp đang chia sẻ. Token gửi qua header `Authorization`, không trên URL. */
  async join(address: string, code: string): Promise<CollabHello> {
    this.stop()
    const normalized = normalizeCollabAddress(address)
    if (!normalized || !TOKEN.test(code)) throw fail('bad_param', 'Địa chỉ phải dạng máy:cổng (hoặc ws://máy:cổng) và mã mời gồm 22 ký tự')
    const socket = new WebSocket(`ws://${normalized}/`, {
      headers: { Authorization: `Bearer ${code}` },
      maxPayload: MAX_MESSAGE,
      handshakeTimeout: 8_000
    })
    this.client = socket
    // B01: giữ duy nhất một listener `error` bền vững xuyên suốt vòng đời socket (không gỡ khi cleanup),
    // uỷ quyền qua callback đổi pha handshake → runtime để không có cửa sổ nào ném uncaught ECONNRESET.
    let onSocketError: (e: Error) => void = () => {}
    socket.on('error', (e) => onSocketError(e))
    const hello = await new Promise<CollabHello>((ok, err) => {
      const cleanup = () => {
        socket.removeAllListeners('message')
        socket.removeAllListeners('unexpected-response')
        socket.removeAllListeners('close')
        onSocketError = () => {}
      }
      onSocketError = (e) => {
        cleanup()
        if (this.client === socket) this.client = null
        err(fail('connect_failed', `Không nối được ${normalized}: ${e.message}`))
      }
      socket.once('message', (data, isBinary) => {
        cleanup()
        try {
          const parsed: unknown = JSON.parse(asBuffer(data).toString('utf8'))
          if (isBinary || !parsed || typeof parsed !== 'object' || !('file' in parsed) || typeof parsed.file !== 'string') throw new Error()
          ok({ file: parsed.file, host: 'host' in parsed && typeof parsed.host === 'string' ? parsed.host : 'NexGraph' })
        } catch {
          socket.close()
          if (this.client === socket) this.client = null
          err(fail('bad_peer', 'Máy chia sẻ trả lời không hợp lệ'))
        }
      })
      socket.once('unexpected-response', (_req, res) => {
        cleanup()
        if (this.client === socket) this.client = null
        err(fail('connect_failed', res.statusCode === 401 ? 'Sai mã mời hoặc phiên đã đủ người' : `Máy chia sẻ trả về ${res.statusCode}`))
      })
      socket.once('close', () => {
        cleanup()
        if (this.client === socket) this.client = null
        err(fail('connect_failed', 'Sai mã mời hoặc phiên đã đóng'))
      })
    })
    const closeClient = () => {
      if (this.client === socket) {
        this.client = null
        this.emit({ type: 'closed' })
      }
    }
    onSocketError = () => {
      closeClient()
      socket.terminate()
    }
    socket.on('message', (data, isBinary) => { if (isBinary) this.emit({ type: 'message', data: new Uint8Array(asBuffer(data)) }) })
    socket.on('close', closeClient)
    return hello
  }

  /** Gói từ renderer: bên chia sẻ gửi mọi người, bên tham gia gửi về máy chia sẻ. */
  send(data: Uint8Array): void {
    if (data.byteLength > MAX_MESSAGE) return
    if (this.client?.readyState === WebSocket.OPEN) this.client.send(data, () => {})
    for (const peer of this.peers) if (peer.readyState === WebSocket.OPEN) peer.send(data, () => {})
  }

  stop(): void {
    for (const [socket, timer] of this.pendingAuth) {
      clearTimeout(timer)
      socket.close()
    }
    this.pendingAuth.clear()
    for (const peer of this.peers) peer.close()
    this.peers.clear()
    this.server?.close()
    this.server = null
    this.hello = null
    if (this.client) { const c = this.client; this.client = null; c.close() }
  }

  get hosting(): CollabHello | null { return this.hello }
}
