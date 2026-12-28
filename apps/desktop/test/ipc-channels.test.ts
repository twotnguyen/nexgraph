// ADR 0026 pha 2: kênh IPC chia theo tính năng (`features/<x>/ipc.ts`). Khoá rằng việc chia không làm
// mất/trùng kênh, và việc dọn khi gỡ dự án vẫn chạy ở mọi tính năng giữ trạng thái theo dự án.
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  GRAPH_PAGE_LOCALE_CHANNEL,
  GRAPH_PAGE_NODE_CHANNEL,
  GRAPH_PAGE_NODE_SELECTED,
  GRAPH_PAGE_SHORTCUT_CHANNEL,
  GRAPH_PAGE_THEME_CHANNEL
} from '@nexgraph/contracts/graph-pages'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
  duplicates: [] as string[],
  projects: [] as { project_id: string; path: string }[],
  removed: [] as string[],
  mcpStops: [] as string[],
  watcherStops: [] as string[],
  userData: ''
}))

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? h.userData : '/tmp'), isPackaged: false, getVersion: () => '0.0.0' },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      if (h.handlers.has(channel)) h.duplicates.push(channel)
      h.handlers.set(channel, fn)
    },
    on: (channel: string, fn: (event: unknown, ...args: unknown[]) => void) => {
      h.listeners.set(channel, fn)
    },
    removeListener: vi.fn()
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn(async () => {}) },
  webContents: { fromId: () => null },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
}))

vi.mock('../src/main/platform/engine/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/platform/engine/api')>()
  class FakeEngineApi {
    listProjects() { return h.projects }
    removeProject(pid: string) { h.removed.push(pid); h.projects = h.projects.filter((p) => p.project_id !== pid); return Promise.resolve() }
  }
  return { ...actual, EngineApi: FakeEngineApi }
})

vi.mock('../src/main/features/integrations/mcp-http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/features/integrations/mcp-http')>()
  class FakeMcpHttpManager {
    start() { return Promise.resolve({ url: 'http://127.0.0.1:1/mcp', key: 'k' }) }
    stop(pid: string) { h.mcpStops.push(pid); return Promise.resolve() }
    stopAll() { return Promise.resolve() }
    status() { return null }
  }
  return { ...actual, McpHttpManager: FakeMcpHttpManager }
})

vi.mock('../src/main/features/indexing/project-watcher', () => ({
  ProjectWatcher: class {
    constructor(private readonly o: { root: string }) {}
    start() {}
    stop() { h.watcherStops.push(this.o.root) }
  }
}))

import { registerIpc } from '../src/main/ipc'

/** Kênh renderer gọi qua preload (`call('kênh', …)` / `ipcRenderer.invoke('kênh', …)`). */
const preloadChannels = (): Set<string> => {
  const source = readFileSync(join(__dirname, '../src/preload/index.ts'), 'utf8')
  return new Set([...source.matchAll(/(?:call|invoke)(?:<[^>]*>)?\(['"]([a-z0-9-]+:[a-z0-9:-]+)['"]/g)].map((m) => m[1]))
}

/** Kênh sự kiện đẩy main → renderer mà preload đăng ký (`subscribe('kênh', …)` / `ipcRenderer.on('kênh', …)`). */
const preloadPushChannels = (): Set<string> => {
  const source = readFileSync(join(__dirname, '../src/preload/index.ts'), 'utf8')
  return new Set([...source.matchAll(/(?:subscribe|ipcRenderer\.on)(?:<[^>]*>)?\(\s*['"]([a-z0-9-]+:[a-z0-9:-]+)['"]/g)].map((m) => m[1]))
}

const walkTsFiles = (dir: string, out: string[] = []): string[] => {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) walkTsFiles(full, out)
    else if (ent.name.endsWith('.ts')) out.push(full)
  }
  return out
}

describe('kênh IPC theo tính năng', () => {
  const root = mkdtempSync(join(tmpdir(), 'ng-ipc-channels-'))
  beforeAll(() => {
    h.userData = mkdtempSync(join(tmpdir(), 'ng-ipc-channels-ud-'))
    registerIpc(() => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }) as never, () => null, () => ({ command: 'x', args: [] }) as never,
      h.userData, undefined, () => {}, () => {}, { getStatus: () => ({ state: 'ready', engineVersion: '0.2.0', vendorCommit: 'abc' }), restart: async () => {} })
  })

  it('mọi kênh preload gọi đều có handler, không còn handler thừa', () => {
    const expected = [...preloadChannels()].sort()
    expect(expected.length).toBeGreaterThan(200)
    expect([...h.handlers.keys()].sort()).toEqual(expected)
  })

  it('không kênh nào bị hai tính năng đăng ký', () => {
    expect(h.duplicates).toEqual([])
  })

  it('mọi kênh push/event preload đăng ký đều có nơi phát ở main và không còn kênh phát bị bỏ rơi', () => {
    const subscribed = preloadPushChannels()
    expect(subscribed.size).toBeGreaterThanOrEqual(17)
    const mainDir = join(__dirname, '../src/main')
    const mainSources = walkTsFiles(mainDir).map((f) => readFileSync(f, 'utf8')).join('\n')
    const missingEmitters = [...subscribed].filter((ch) => {
      if (ch === GRAPH_PAGE_NODE_SELECTED) {
        return !mainSources.includes('GRAPH_PAGE_NODE_SELECTED') && !mainSources.includes(`'${ch}'`) && !mainSources.includes(`"${ch}"`)
      }
      if (ch === GRAPH_PAGE_SHORTCUT_CHANNEL) {
        return !mainSources.includes('GRAPH_PAGE_SHORTCUT_CHANNEL') && !mainSources.includes(`'${ch}'`) && !mainSources.includes(`"${ch}"`)
      }
      return !mainSources.includes(`'${ch}'`) && !mainSources.includes(`"${ch}"`)
    })
    expect(missingEmitters).toEqual([])

    const emittedLiterals = new Set(
      [...mainSources.matchAll(/(?:\.send|sendOwned|broadcast|broadcastToWindows)\s*\([^)\n]*['"]([a-z][a-z0-9-]*:[a-z0-9:-]+)['"]/g)].map((m) => m[1])
    )
    const unsubscribedEmitters = [...emittedLiterals].filter(
      (ch) => !subscribed.has(ch) && ch !== GRAPH_PAGE_THEME_CHANNEL && ch !== GRAPH_PAGE_LOCALE_CHANNEL
    )
    expect(unsubscribedEmitters).toEqual([])
  })

  it('preload/graph-page.ts dùng đúng hằng kênh dùng chung và khớp listener main', () => {
    const gpPreload = readFileSync(join(__dirname, '../src/preload/graph-page.ts'), 'utf8')
    expect(gpPreload).toContain('GRAPH_PAGE_NODE_CHANNEL')
    expect(gpPreload).toContain('GRAPH_PAGE_THEME_CHANNEL')
    expect(gpPreload).toContain('GRAPH_PAGE_LOCALE_CHANNEL')
    const gpMain = readFileSync(join(__dirname, '../src/main/features/graph-pages/ipc.ts'), 'utf8')
    expect(gpMain).toContain('PAGE_NODE_CHANNEL')
    expect(GRAPH_PAGE_NODE_CHANNEL).toBe('graph-pages:node')
  })

  it('gỡ dự án chạy việc dọn của các tính năng (watcher, MCP HTTP) sau khi engine gỡ xong', async () => {
    const mainFrame = {}
    const appEvent = { sender: { mainFrame }, senderFrame: mainFrame }
    h.projects = [{ project_id: 'p1', path: root }]
    await h.handlers.get('watch:start')!(appEvent, 'p1')
    const result = await h.handlers.get('project:remove')!(appEvent, 'p1') as { ok: boolean }
    expect(result.ok).toBe(true)
    expect(h.removed).toEqual(['p1'])
    expect(h.watcherStops).toEqual([root])
    expect(h.mcpStops).toEqual(['p1'])
  })
})
