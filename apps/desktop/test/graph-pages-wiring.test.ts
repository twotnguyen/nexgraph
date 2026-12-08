// NG-UI-1: nối protocol vào session giả (install + will-attach-webview).
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  PAGES_PARTITION, attachGraphPageWebview, bindGraphPageGuest, guestBinding, installGraphPagesProtocol,
  navigationAllowed, pageUrl, projectFromPageUrl, wireGraphPageContents
} from '../src/main/features/graph-pages/protocol'

vi.mock('electron', () => ({ protocol: { registerSchemesAsPrivileged: vi.fn() } }))

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'ng-wire-'))
  const dir = join(root, '.nexgraph')
  mkdirSync(dir)
  writeFileSync(join(dir, 'graph.html'), '<html><head><title>graphify - graphify-out/graph.html</title></head><body></body></html>')
  return root
}

const libsDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ng-wire-libs-'))
  writeFileSync(join(dir, 'vis-network-9.1.6.min.js'), '/* vis */')
  writeFileSync(join(dir, 'd3.v7.min.js'), '/* d3 */')
  writeFileSync(join(dir, 'mermaid-11.min.js'), '/* mermaid */')
  return dir
}

const fakeSession = () => {
  const handlers = new Map<string, (request: Request) => Promise<Response>>()
  const state: { before?: (details: { url: string }, done: (r: { cancel?: boolean }) => void) => void; permissions: boolean[] } = { permissions: [] }
  const ses = {
    protocol: { handle: (scheme: string, handler: (request: Request) => Promise<Response>) => { handlers.set(scheme, handler) } },
    webRequest: { onBeforeRequest: (cb: (details: { url: string }, done: (r: { cancel?: boolean }) => void) => void) => { state.before = cb } },
    setPermissionRequestHandler: (cb: (c: unknown, p: string, done: (granted: boolean) => void) => void) => { cb({}, 'media', (v) => state.permissions.push(v)) },
    setPermissionCheckHandler: (cb: () => boolean) => { state.permissions.push(cb()) },
    on: () => {}
  }
  return { ses, handlers, state }
}

describe('gắn protocol vào session của partition', () => {
  it('phục vụ trang và thư viện cục bộ qua nxpage:// và chặn toàn bộ https/http ngoài', async () => {
    const root = fixture()
    const { ses, handlers, state } = fakeSession()
    installGraphPagesProtocol(ses as never, { roots: new Map([['pid-1', root]]), libsDir: libsDir() })
    const page = await handlers.get('nxpage')!(new Request(pageUrl('pid-1', 'graph.html')))
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).not.toMatch(/https?:\/\//i)
    expect(await page.text()).toContain('<title>NexGraph - .nexgraph/graph.html</title>')
    const localLib = await handlers.get('nxpage')!(new Request('nxpage://pid-1/_libs/vis-network-9.1.6.min.js'))
    expect(localLib.status).toBe(200)
    expect((await handlers.get('https')!(new Request('https://example.com/x.js'))).status).toBe(403)
    expect((await handlers.get('https')!(new Request('https://unpkg.com/vis-network@9.1.6/standalone/umd/vis-network.min.js'))).status).toBe(403)
    expect((await handlers.get('http')!(new Request('http://127.0.0.1/x'))).status).toBe(403)
    let cancelled: { cancel?: boolean } | null = null
    state.before!({ url: 'https://example.com/track.js' }, (r) => { cancelled = r })
    expect(cancelled).toEqual({ cancel: true })
    cancelled = null
    state.before!({ url: 'https://unpkg.com/vis-network@9.1.6/standalone/umd/vis-network.min.js' }, (r) => { cancelled = r })
    expect(cancelled).toEqual({ cancel: true })
    cancelled = null
    state.before!({ url: 'nxpage://pid-1/graph.html' }, (r) => { cancelled = r })
    expect(cancelled).toEqual({})
    expect(state.permissions).toEqual([false, false])
  })

  it('URL trang mang đúng projectId', () => {
    expect(projectFromPageUrl(pageUrl('abc', 'GRAPH_TREE.html'))).toBe('abc')
    expect(projectFromPageUrl('https://example.com/x')).toBeNull()
    expect(projectFromPageUrl('nxpage:///x')).toBeNull()
  })
})

describe('chỉ khung nhúng của tính năng được gắn vào cửa sổ', () => {
  // Dựng bằng API native: Windows trả `C:\…` và `file:///C:/…`, không phải chuỗi POSIX.
  const preloadPath = join(tmpdir(), 'ng-preload', 'graphPage.js')
  const root = join(tmpdir(), 'ng-project-one')
  const preloadUrl = pathToFileURL(preloadPath).toString()
  const roots = new Map([['pid-1', root]])
  const expected = { preloadUrl, roots }
  const okParams = { partition: PAGES_PARTITION, src: pageUrl('pid-1', 'graph.html') }

  it('chấp nhận đúng partition/src/preload và ép sandbox', () => {
    const event = { preventDefault: vi.fn() }
    const prefs = { preload: expected.preloadUrl, nodeIntegration: false, contextIsolation: true, sandbox: true }
    expect(attachGraphPageWebview(event, prefs, okParams, expected, { id: 1 })).toBe(true)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(prefs).toMatchObject({ nodeIntegration: false, contextIsolation: true, sandbox: true })
  })

  it('chấp nhận preload dạng đường dẫn tuyệt đối (Electron chuẩn hoá từ file:// URL)', () => {
    const event = { preventDefault: vi.fn() }
    const prefs = { preload: preloadPath }
    expect(attachGraphPageWebview(event, prefs, okParams, expected, { id: 2 })).toBe(true)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(prefs).toMatchObject({ nodeIntegration: false, contextIsolation: true, sandbox: true })
  })

  it('chặn partition lạ, src lạ, preload lạ và dự án chưa mở', () => {
    const bad = [
      [{ ...okParams, partition: 'persist:x' }, expected],
      [{ ...okParams, src: 'https://example.com' }, expected],
      [{ partition: PAGES_PARTITION }, expected],
      [okParams, { ...expected, roots: new Map() }]
    ] as const
    for (const [params, exp] of bad) {
      const event = { preventDefault: vi.fn() }
      expect(attachGraphPageWebview(event, { preload: expected.preloadUrl }, params as never, exp as never, { id: 3 })).toBe(false)
      expect(event.preventDefault).toHaveBeenCalled()
    }
    const event = { preventDefault: vi.fn() }
    expect(attachGraphPageWebview(event, { preload: pathToFileURL(join(tmpdir(), 'ng-evil', 'evil.js')).toString() }, okParams, expected, { id: 3 })).toBe(false)
    expect(event.preventDefault).toHaveBeenCalled()
  })

  it('ghi binding owner + gốc dự án cho guest; điều hướng chỉ trong dự án đó', () => {
    const owner = { id: 20 }
    expect(attachGraphPageWebview({ preventDefault: vi.fn() }, { preload: preloadPath }, okParams, expected, owner)).toBe(true)
    const guest = bindGraphPageGuest({ id: 71, getType: () => 'webview', getURL: () => pageUrl('pid-1', 'graph.html'), hostWebContents: owner })
    expect(guest).toMatchObject({ guestId: 71, ownerId: 20, projectId: 'pid-1', root })
    expect(guestBinding(71)).toEqual(guest)
    expect(navigationAllowed(pageUrl('pid-1', 'GRAPH_TREE.html'), guest!)).toBe(true)
    expect(navigationAllowed(pageUrl('pid-2', 'graph.html'), guest!)).toBe(false)
    expect(navigationAllowed('https://example.com/x', guest!)).toBe(false)
  })

  it('guest không có attach hợp lệ thì không có binding', () => {
    expect(bindGraphPageGuest({ id: 80, getType: () => 'webview', hostWebContents: { id: 99 } })).toBeNull()
    expect(bindGraphPageGuest({ id: 81, getType: () => 'window', hostWebContents: { id: 20 } })).toBeNull()
    expect(guestBinding(80)).toBeNull()
  })

  it('wireGraphPageContents chặn điều hướng sang dự án khác (kể cả subframe), cho phép cùng dự án', () => {
    const listeners = new Map<string, (...args: never[]) => void>()
    const contents = { id: 72, setWindowOpenHandler: vi.fn(), on: (name: string, cb: (...args: never[]) => void) => listeners.set(name, cb) }
    wireGraphPageContents(contents as never, { guestId: 72, ownerId: 20, projectId: 'pid-1', root })
    const navigate = listeners.get('will-navigate')!
    const blocked = { preventDefault: vi.fn() }
    navigate(blocked as never, pageUrl('pid-2', 'graph.html') as never)
    expect(blocked.preventDefault).toHaveBeenCalled()
    const allowed = { preventDefault: vi.fn() }
    navigate(allowed as never, pageUrl('pid-1', 'GRAPH_TREE.html') as never)
    expect(allowed.preventDefault).not.toHaveBeenCalled()

    const frameNavigate = listeners.get('will-frame-navigate')
    expect(frameNavigate).toBeTypeOf('function')
    const blockedFrame = { url: 'https://example.com/phish', preventDefault: vi.fn() }
    frameNavigate!(blockedFrame as never)
    expect(blockedFrame.preventDefault).toHaveBeenCalled()
    const blockedOtherProject = { url: pageUrl('pid-2', 'graph.html'), preventDefault: vi.fn() }
    frameNavigate!(blockedOtherProject as never)
    expect(blockedOtherProject.preventDefault).toHaveBeenCalled()
    const allowedFrame = { url: pageUrl('pid-1', 'GRAPH_TREE.html'), preventDefault: vi.fn() }
    frameNavigate!(allowedFrame as never)
    expect(allowedFrame.preventDefault).not.toHaveBeenCalled()
  })
})
