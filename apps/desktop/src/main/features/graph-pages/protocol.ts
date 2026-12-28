// NG-UI-1: nối lớp phục vụ (`pages.ts`) vào Electron — scheme riêng, partition riêng,
// allowlist mạng, chặn điều hướng/popup/quyền của khung nhúng.
import * as electron from 'electron'
import type { WebContents } from 'electron'
import { fileURLToPath } from 'node:url'
import { GRAPH_PAGE_SHORTCUT_CHANNEL, type GraphPageShortcutEvent } from '@nexgraph/contracts/graph-pages'
import { handlePageRequest, handleWebRequest, isAllowedRequest, SVG_CSP, type PageServeOptions } from './pages'

export { SVG_CSP }

export const PAGES_SCHEME = 'nxpage'
/** Partition riêng, không lưu đĩa: trang chỉ đọc thư viện cục bộ nên không cần dữ liệu bền. */
export const PAGES_PARTITION = 'nexgraph-pages'

/** Phần của `Session` mà lớp này dùng; khai báo cấu trúc để test được bằng đối tượng giả. */
export interface SessionLike {
  protocol: { handle(scheme: string, handler: (request: Request) => Promise<Response> | Response): void }
  webRequest: { onBeforeRequest(cb: (details: { url: string }, done: (response: { cancel?: boolean }) => void) => void): void }
  setPermissionRequestHandler(cb: (contents: unknown, permission: string, done: (granted: boolean) => void) => void): void
  setPermissionCheckHandler(cb: (contents: unknown, permission: string) => boolean): void
  on(event: 'will-download', cb: (event: { preventDefault(): void }) => void): void
}

/** Gọi MỘT lần trước app.whenReady(): scheme phải privileged mới chạy được SRI/CORS như https. */
export function registerGraphPageScheme(): void {
  // Namespace + `?.`: test main giả lập 'electron' có thể thiếu `protocol`; tiến trình thật luôn có.
  electron.protocol?.registerSchemesAsPrivileged?.([
    { scheme: PAGES_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
  ])
}

export const pageUrl = (projectId: string, file: string): string => `${PAGES_SCHEME}://${projectId}/${encodeURIComponent(file)}`

/** projectId của trang từ URL do chính khung nhúng tải; null nếu không phải scheme của mình. */
export function projectFromPageUrl(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.protocol === `${PAGES_SCHEME}:` && parsed.hostname ? parsed.hostname : null
  } catch {
    return null
  }
}

/**
 * Phục vụ `nxpage://` + chặn toàn bộ https/http của partition. Chỉ gắn lên session của
 * partition (không gắn defaultSession: sẽ chặn nhầm devtools/CSP của chính app — spike A3 §3.1).
 */
export function installGraphPagesProtocol(
  ses: SessionLike,
  opts: PageServeOptions & { onBlockedExternalRequest?: (url: string) => void }
): void {
  ses.protocol.handle(PAGES_SCHEME, (request) => handlePageRequest(request.url, opts))
  ses.protocol.handle('https', (request) => {
    opts.onBlockedExternalRequest?.(request.url)
    return handleWebRequest(request.url, opts)
  })
  ses.protocol.handle('http', (request) => {
    opts.onBlockedExternalRequest?.(request.url)
    return new Response('blocked by NexGraph offline policy', { status: 403 })
  })
  ses.webRequest.onBeforeRequest((details, done) => {
    if (isAllowedRequest(details.url)) {
      done({})
      return
    }
    opts.onBlockedExternalRequest?.(details.url)
    done({ cancel: true })
  })
  ses.setPermissionRequestHandler((_contents, _permission, done) => done(false))
  ses.setPermissionCheckHandler(() => false)
  ses.on('will-download', (event) => event.preventDefault())
}

/** Trang nhúng chỉ được điều hướng trong `nxpage://` của CHÍNH dự án đã gắn lúc attach. */
export function navigationAllowed(url: string, binding: GuestBinding): boolean {
  return projectFromPageUrl(url) === binding.projectId
}

export interface GuestBinding {
  guestId: number
  ownerId: number
  projectId: string
  root: string
}

interface PendingAttach { projectId: string; root: string; createdAt: number }
const PENDING_ATTACH_TTL_MS = 30_000
const PENDING_ATTACH_MAX_PER_OWNER = 16
/** Hàng đợi attach theo cửa sổ chủ; web-contents-created lấy ra để gắn cho guest. */
const pendingByOwner = new Map<number, PendingAttach[]>()
const guestBindings = new Map<number, GuestBinding>()

function prunePendingQueue(ownerId: number, now = Date.now()): PendingAttach[] {
  const queue = pendingByOwner.get(ownerId)
  if (!queue) return []
  const fresh = queue.filter((item) => now - item.createdAt <= PENDING_ATTACH_TTL_MS)
  if (fresh.length === 0) pendingByOwner.delete(ownerId)
  else if (fresh.length !== queue.length) pendingByOwner.set(ownerId, fresh)
  return fresh
}

export function clearPendingGraphPageOwner(ownerId: number): void {
  pendingByOwner.delete(ownerId)
}

/** Binding của một guest đã gắn (dùng cho cả điều hướng lẫn IPC cầu nối). */
export function guestBinding(guestId: number): GuestBinding | null {
  return guestBindings.get(guestId) ?? null
}

export function forgetGraphPageGuest(guestId: number): void {
  guestBindings.delete(guestId)
}

/**
 * Gắn binding (owner + gốc dự án) cho guest vừa được tạo. Chỉ guest có pending attach
 * (đã qua will-attach-webview) mới có binding; URL đầu tiên phải đúng dự án đã duyệt.
 */
export function bindGraphPageGuest(contents: {
  id: number
  getType(): string
  getURL?(): string
  hostWebContents?: { id: number } | null
}): GuestBinding | null {
  if (contents.getType() !== 'webview') return null
  const owner = contents.hostWebContents
  if (!owner) return null
  const queue = prunePendingQueue(owner.id)
  if (!queue.length) return null
  const url = contents.getURL?.() ?? ''
  const index = url ? queue.findIndex((pending) => pending.projectId === projectFromPageUrl(url)) : 0
  if (index < 0) return null
  const [pending] = queue.splice(index, 1)
  if (!queue.length) pendingByOwner.delete(owner.id)
  const binding: GuestBinding = { guestId: contents.id, ownerId: owner.id, projectId: pending.projectId, root: pending.root }
  guestBindings.set(contents.id, binding)
  return binding
}

export interface GraphPageBeforeInput {
  type: string
  key: string
  code: string
  isAutoRepeat?: boolean
  control?: boolean
  meta?: boolean
  alt?: boolean
  shift?: boolean
}

export interface GraphPageShortcutMatch {
  focusHost: boolean
  ignoreAutoRepeat: boolean
}

const FORWARDED_MOD_CODES = new Set(['KeyK', 'KeyP', 'KeyB', 'KeyJ', 'KeyL', 'KeyW', 'Comma'])
const FORWARDED_MOD_KEYS = new Set(['k', 'p', 'b', 'j', 'l', 'w', ','])

/**
 * Nhận diện các phím điều hướng toàn cục cần chuyển tiếp từ `<webview>` (`nxpage://`) về cửa sổ chủ:
 * Mod+Shift+P, Mod+K (chuyển focus để nhận bước 2 của chord), Mod+P/B/J/L/W/,,
 * Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+F6 / Ctrl+Shift+F6 (+ Mod+F6 / Mod+Shift+F6 trên macOS),
 * và F11 (Win/Linux) / Ctrl+Cmd+F (macOS).
 */
export function matchGraphPageShortcut(
  input: GraphPageBeforeInput,
  platform: NodeJS.Platform = process.platform
): GraphPageShortcutMatch | null {
  if (input.type !== 'keyDown') return null
  const isMac = platform === 'darwin'
  const ctrl = Boolean(input.control)
  const meta = Boolean(input.meta)
  const alt = Boolean(input.alt)
  const shift = Boolean(input.shift)
  const mod = isMac ? meta : ctrl
  const otherMod = isMac ? ctrl : meta
  const code = input.code ?? ''
  const key = (input.key ?? '').toLowerCase()

  // Mod+Shift+P (Command Palette)
  if (mod && !otherMod && !alt && shift && (code === 'KeyP' || (!code && key === 'p'))) {
    return { focusHost: true, ignoreAutoRepeat: true }
  }
  // Mod+K, Mod+P, Mod+B, Mod+J, Mod+L, Mod+W, Mod+,
  if (mod && !otherMod && !alt && !shift && (FORWARDED_MOD_CODES.has(code) || (!code && FORWARDED_MOD_KEYS.has(key)))) {
    return { focusHost: true, ignoreAutoRepeat: true }
  }
  // Ctrl+Tab / Ctrl+Shift+Tab (chuyển thẻ MRU)
  if (ctrl && !meta && !alt && (code === 'Tab' || key === 'tab')) {
    return { focusHost: true, ignoreAutoRepeat: false }
  }
  // Ctrl+F6 / Ctrl+Shift+F6 (và Mod+F6 / Mod+Shift+F6 trên macOS để rời khung nhúng)
  if (((ctrl && !meta) || (isMac && meta && !ctrl)) && !alt && (code === 'F6' || key === 'f6')) {
    return { focusHost: true, ignoreAutoRepeat: false }
  }
  // Toàn màn hình: F11 (Windows/Linux) hoặc Ctrl+Cmd+F (macOS)
  if (!isMac && !ctrl && !meta && !alt && !shift && (code === 'F11' || key === 'f11')) {
    return { focusHost: false, ignoreAutoRepeat: true }
  }
  if (isMac && ctrl && meta && !alt && !shift && (code === 'KeyF' || (!code && key === 'f'))) {
    return { focusHost: false, ignoreAutoRepeat: true }
  }
  return null
}

/** Trang nhúng không được điều hướng sang dự án khác/ra ngoài (kể cả subframe), không mở cửa sổ và chuyển tiếp phím điều hướng toàn cục về chủ. */
export function wireGraphPageContents(contents: WebContents, binding: GuestBinding): void {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event, url) => {
    if (!navigationAllowed(url, binding)) event.preventDefault()
  })
  contents.on('will-frame-navigate', (details) => {
    if (!navigationAllowed(details.url, binding)) details.preventDefault()
  })
  contents.on('before-input-event', (event, input) => {
    const matched = matchGraphPageShortcut(input, process.platform)
    if (!matched) return
    event.preventDefault()
    if (matched.ignoreAutoRepeat && input.isAutoRepeat) return
    const owner = contents.hostWebContents
    if (!owner || (typeof owner.isDestroyed === 'function' && owner.isDestroyed())) return
    if (typeof owner.id === 'number' && owner.id !== binding.ownerId) return
    if (matched.focusHost) owner.focus?.()
    const payload: GraphPageShortcutEvent = {
      key: input.key,
      code: input.code,
      ctrlKey: Boolean(input.control),
      metaKey: Boolean(input.meta),
      altKey: Boolean(input.alt),
      shiftKey: Boolean(input.shift)
    }
    owner.send(GRAPH_PAGE_SHORTCUT_CHANNEL, payload)
  })
  contents.on('destroyed', () => forgetGraphPageGuest(binding.guestId))
}

/**
 * `will-attach-webview`: chỉ cho khung nhúng của tính năng này gắn vào cửa sổ app.
 * Mọi `<webview>` khác (partition lạ, src lạ, preload lạ, dự án chưa mở) bị chặn; dự án
 * và gốc dự án được ghi vào binding cho guest (owner = cửa sổ gọi).
 */
export function attachGraphPageWebview(
  event: { preventDefault(): void },
  webPreferences: { preload?: string; nodeIntegration?: boolean; contextIsolation?: boolean; sandbox?: boolean },
  params: { partition?: string; src?: string },
  expected: { preloadUrl: string; roots: Map<string, string> },
  owner: { id: number }
): boolean {
  // Electron đưa preload vào webPreferences dạng đường dẫn tuyệt đối (không phải file:// URL).
  const preload = webPreferences.preload
  const preloadOk = preload === expected.preloadUrl || (() => {
    try {
      return preload === fileURLToPath(expected.preloadUrl)
    } catch {
      return false
    }
  })()
  const projectId = params.src ? projectFromPageUrl(params.src) : null
  const root = projectId ? expected.roots.get(projectId) : undefined
  if (params.partition !== PAGES_PARTITION || !projectId || !root || !preloadOk) {
    event.preventDefault()
    return false
  }
  webPreferences.nodeIntegration = false
  webPreferences.contextIsolation = true
  webPreferences.sandbox = true
  const now = Date.now()
  const queue = prunePendingQueue(owner.id, now)
  queue.push({ projectId, root, createdAt: now })
  if (queue.length > PENDING_ATTACH_MAX_PER_OWNER) {
    queue.splice(0, queue.length - PENDING_ATTACH_MAX_PER_OWNER)
  }
  pendingByOwner.set(owner.id, queue)
  return true
}
