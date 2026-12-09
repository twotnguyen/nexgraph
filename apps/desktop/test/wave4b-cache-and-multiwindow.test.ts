// Wave 4B: bộ đệm TTL + invalidate của projectRoot() và cô lập đa cửa sổ theo webContents.id
// trên cả 6 subsystem (watch, debug, collab, lsp, terminal, agent) + closeWindowResources.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  type WatchInst = {
    root: string
    onFlush: () => Promise<unknown>
    onError?: (e: Error) => void
    started: number
    stopped: number
  }
  type DebugInst = {
    onEvent: (event: unknown) => void
    runs: string[]
    stopped: number
  }
  type CollabInst = {
    onEvent: (event: unknown) => void
    hosted: string[]
    sent: Uint8Array[]
    stopped: number
  }
  type LspInst = {
    onDiagnostics: (root: string, file: string, diagnostics: unknown[]) => void
    opened: [string, string][]
    stoppedRoots: string[]
    stopAllCalls: number
  }
  type TerminalState = {
    owners: Map<number, unknown>
    nextId: number
    writes: number[]
    killed: number[]
  }
  return {
    handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
    userData: '',
    focused: null as { webContents: FakeContents; isDestroyed: () => boolean } | null,
    projects: [] as { project_id: string; path: string }[],
    listCalls: 0,
    watchers: [] as WatchInst[],
    debuggers: [] as DebugInst[],
    collabs: [] as CollabInst[],
    lsps: [] as LspInst[],
    terminal: { owners: new Map<number, unknown>(), nextId: 1, writes: [], killed: [] } as TerminalState,
    closedAgentProjects: [] as string[],
    refreshResults: new Map<string, { status: string; reason?: string }>()
  }
})

type FakeContents = {
  id: number
  mainFrame: object
  sent: [string, unknown][]
  destroyed: boolean
  send: (channel: string, payload: unknown) => void
  isDestroyed: () => boolean
}

const makeContents = (id: number): FakeContents => ({
  id,
  mainFrame: {},
  sent: [],
  destroyed: false,
  send(channel: string, payload: unknown) { this.sent.push([channel, payload]) },
  isDestroyed() { return this.destroyed }
})

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? h.userData : '/tmp'),
    getAppPath: () => h.userData,
    isPackaged: false,
    getVersion: () => '0.2.0-test'
  },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      h.handlers.set(channel, fn)
    }
  },
  BrowserWindow: {
    fromWebContents: () => ({ isDestroyed: () => false }),
    getAllWindows: () => []
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(async () => {}), showItemInFolder: vi.fn(), trashItem: vi.fn(async () => {}) },
  webContents: { fromId: () => null },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString()
  }
}))

vi.mock('../src/main/platform/engine/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/platform/engine/api')>()
  class FakeEngineApi {
    async listProjects() {
      h.listCalls += 1
      return h.projects.map((p) => ({ ...p }))
    }
    async openProject(path: string) {
      const existing = h.projects.find((p) => p.path === path)
      if (existing) return existing
      const created = { project_id: `p-${h.projects.length + 1}`, path }
      h.projects.push(created)
      return created
    }
    async removeProject(pid: string) {
      h.projects = h.projects.filter((p) => p.project_id !== pid)
    }
    async startIndex() {
      return { job_id: 'job-1' }
    }
    async refresh(pid: string) {
      return h.refreshResults.get(pid) ?? { status: 'ok' }
    }
  }
  return { ...actual, EngineApi: FakeEngineApi }
})

vi.mock('../src/main/features/indexing/project-watcher', () => ({
  ProjectWatcher: class {
    readonly record: {
      root: string
      onFlush: () => Promise<unknown>
      onError?: (e: Error) => void
      started: number
      stopped: number
    }
    constructor(opts: { root: string; onFlush: () => Promise<unknown>; onError?: (e: Error) => void }) {
      this.record = { root: opts.root, onFlush: opts.onFlush, onError: opts.onError, started: 0, stopped: 0 }
      h.watchers.push(this.record)
    }
    start() { this.record.started += 1 }
    stop() { this.record.stopped += 1 }
  }
}))

vi.mock('../src/main/features/debug/manager', () => ({
  DebugManager: class {
    readonly record: { onEvent: (event: unknown) => void; runs: string[]; stopped: number }
    constructor(_base: string, onEvent: (event: unknown) => void) {
      this.record = { onEvent, runs: [], stopped: 0 }
      h.debuggers.push(this.record)
    }
    async run(root: string) { this.record.runs.push(root) }
    async stop() { this.record.stopped += 1 }
  }
}))

vi.mock('../src/main/features/collab/hub', () => ({
  CollabHub: class {
    readonly record: { onEvent: (event: unknown) => void; hosted: string[]; sent: Uint8Array[]; stopped: number }
    constructor(onEvent: (event: unknown) => void) {
      this.record = { onEvent, hosted: [], sent: [], stopped: 0 }
      h.collabs.push(this.record)
    }
    async host(hello: { file: string; host: string }) {
      this.record.hosted.push(hello.file)
      return { address: '127.0.0.1:9999', code: '123456' }
    }
    send(data: Uint8Array) { this.record.sent.push(data) }
    stop() { this.record.stopped += 1 }
  }
}))

vi.mock('../src/main/features/lsp/manager', () => ({
  LspManager: class {
    readonly record: {
      onDiagnostics: (root: string, file: string, diagnostics: unknown[]) => void
      opened: [string, string][]
      stoppedRoots: string[]
      stopAllCalls: number
    }
    constructor() {
      this.record = {
        onDiagnostics: () => {},
        opened: [],
        stoppedRoots: [],
        stopAllCalls: 0
      }
      h.lsps.push(this.record)
    }
    set onDiagnostics(fn: (root: string, file: string, diagnostics: unknown[]) => void) {
      this.record.onDiagnostics = fn
    }
    get onDiagnostics() {
      return this.record.onDiagnostics
    }
    async open(root: string, file: string) { this.record.opened.push([root, file]) }
    stop(root: string) { this.record.stoppedRoots.push(root) }
    stopAll() { this.record.stopAllCalls += 1 }
  }
}))

vi.mock('../src/main/features/terminal/manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/features/terminal/manager')>()
  const sameOwner = (a: unknown, b: unknown): boolean => {
    if (a === b) return true
    const idA = (a as { id?: unknown } | undefined)?.id
    const idB = (b as { id?: unknown } | undefined)?.id
    return typeof idA === 'number' && typeof idB === 'number' && idA === idB
  }
  class FakeTerminalManager {
    create(root: string, _cols: number, _rows: number, _task?: unknown, owner?: unknown) {
      const id = h.terminal.nextId++
      h.terminal.owners.set(id, owner)
      return { id, shell: 'fake-shell', cwd: root }
    }
    ownerOf(id: number) { return h.terminal.owners.get(id) }
    write(id: number) { h.terminal.writes.push(id) }
    resize() {}
    kill(id: number) { h.terminal.killed.push(id); h.terminal.owners.delete(id) }
    killOwned(owner: unknown) {
      for (const [id, held] of [...h.terminal.owners]) {
        if (sameOwner(held, owner)) {
          h.terminal.killed.push(id)
          h.terminal.owners.delete(id)
        }
      }
    }
    killAll() {
      for (const id of [...h.terminal.owners.keys()]) {
        h.terminal.killed.push(id)
        h.terminal.owners.delete(id)
      }
    }
  }
  return { ...actual, TerminalManager: FakeTerminalManager }
})

vi.mock('../src/main/features/agent/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/features/agent/session')>()
  class FakeAgentService {
    getMode() { return 'ask' }
    setMode() {}
    getExecution() { return { policy: 'review', allowCommands: false } }
    setExecution() { return { policy: 'review', allowCommands: false } }
    getLimits() { return { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 60_000 } }
    setLimits() { return { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 60_000 } }
    selectionChanged() {}
    hasActiveTurn() { return false }
    async close(pid: string) { h.closedAgentProjects.push(pid) }
    async closeAll() {}
  }
  return { ...actual, AgentService: FakeAgentService }
})

import { closeWindowResources, registerIpc } from '../src/main/ipc'
import { ownerIdOf } from '../src/main/platform/ipc-context'
import { FsError, projectRoot } from '../src/main/platform/project-fs'
import { WindowOwners } from '../src/main/features/agent/window-owners'

type IpcRes<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } }

const invokeAs = async <T = unknown>(sender: FakeContents, channel: string, ...args: unknown[]): Promise<IpcRes<T>> => {
  const fn = h.handlers.get(channel)
  if (!fn) throw new Error(`Thiếu handler ${channel}`)
  return fn({ sender, senderFrame: sender.mainFrame }, ...args) as Promise<IpcRes<T>>
}

describe('projectRoot() TTL + invalidation cache', () => {
  it('dùng lại cache trong TTL, gộp request đồng thời, làm mới khi hết TTL và khi invalidate()', async () => {
    let clock = 10_000
    let version = 1
    let calls = 0
    const listProjects = vi.fn(async () => {
      calls += 1
      return [
        { project_id: 'p1', path: `/proj/a-v${version}` },
        { project_id: 'p2', path: `/proj/b-v${version}` }
      ]
    })
    const rootOf = projectRoot(listProjects, { ttlMs: 5_000, now: () => clock })

    // Gộp request đồng thời: 3 cuộc gọi song song chỉ tốn 1 listProjects().
    const [r1, r2, r3] = await Promise.all([rootOf('p1'), rootOf('p2'), rootOf('p1')])
    expect([r1, r2, r3]).toEqual(['/proj/a-v1', '/proj/b-v1', '/proj/a-v1'])
    expect(calls).toBe(1)

    // Trong TTL (4.999 ms sau): hit cache, không gọi lại engine.
    clock += 4_999
    expect(await rootOf('p1')).toBe('/proj/a-v1')
    expect(await rootOf('p2')).toBe('/proj/b-v1')
    expect(calls).toBe(1)

    // Hết TTL: tự nạp lại ảnh chụp mới.
    version = 2
    clock += 1
    expect(await rootOf('p1')).toBe('/proj/a-v2')
    expect(calls).toBe(2)

    // Invalidate một projectId: chỉ dự án đó gọi lại, dự án còn lại vẫn dùng cache nếu gọi trước.
    version = 3
    rootOf.invalidate('p1')
    expect(await rootOf('p2')).toBe('/proj/b-v2')
    expect(calls).toBe(2)
    expect(await rootOf('p1')).toBe('/proj/a-v3')
    expect(calls).toBe(3)

    // Invalidate toàn bộ: xoá sạch bộ đệm.
    version = 4
    rootOf.invalidate()
    expect(await rootOf('p2')).toBe('/proj/b-v4')
    expect(calls).toBe(4)

    // Project không tồn tại làm mới một lần rồi báo FsError('unknown_project').
    await expect(rootOf('missing')).rejects.toMatchObject({ code: 'unknown_project' })
    expect(calls).toBe(5)
    await expect(rootOf('missing')).rejects.toBeInstanceOf(FsError)
  })

  it('invalidate() xen giữa lúc listProjects() đang chạy không ghi đè cache bằng dữ liệu cũ', async () => {
    let clock = 1_000
    let resolveFirst!: (list: { project_id: string; path: string }[]) => void
    const firstPromise = new Promise<{ project_id: string; path: string }[]>((resolve) => { resolveFirst = resolve })
    let calls = 0
    const rootOf = projectRoot(() => {
      calls += 1
      if (calls === 1) return firstPromise
      return Promise.resolve([{ project_id: 'p1', path: '/proj/fresh' }])
    }, { ttlMs: 5_000, now: () => clock })

    const pending = rootOf('p1')
    // Dự án đổi giữa chừng trong lúc request #1 đang trên đường mạng.
    rootOf.invalidate('p1')
    resolveFirst([{ project_id: 'p1', path: '/proj/stale' }])
    expect(await pending).toBe('/proj/stale')

    // Lần gọi ngay sau đó (vẫn trong TTL) không được đọc '/proj/stale' mà phải nạp '/proj/fresh'.
    clock += 10
    expect(await rootOf('p1')).toBe('/proj/fresh')
    expect(calls).toBe(2)
  })
})

describe('Wave 4B IPC: invalidation tự động & cô lập đa cửa sổ theo webContents.id', () => {
  let rootA = ''
  let rootB = ''
  let rootC = ''

  beforeEach(() => {
    h.handlers.clear()
    h.watchers.length = 0
    h.debuggers.length = 0
    h.collabs.length = 0
    h.lsps.length = 0
    h.terminal.owners.clear()
    h.terminal.nextId = 1
    h.terminal.writes.length = 0
    h.terminal.killed.length = 0
    h.closedAgentProjects.length = 0
    h.refreshResults.clear()
    h.listCalls = 0
    h.focused = null

    const base = mkdtempSync(join(tmpdir(), 'nx-wave4b-'))
    h.userData = join(base, 'userData')
    rootA = join(base, 'proj-a')
    rootB = join(base, 'proj-b')
    rootC = join(base, 'proj-c')
    mkdirSync(h.userData, { recursive: true })
    mkdirSync(rootA, { recursive: true })
    mkdirSync(rootB, { recursive: true })
    mkdirSync(rootC, { recursive: true })
    writeFileSync(join(rootA, 'a.ts'), 'export const a = 1\n')
    writeFileSync(join(rootB, 'b.ts'), 'export const b = 2\n')
    writeFileSync(join(rootC, 'c.ts'), 'export const c = 3\n')

    h.projects = [
      { project_id: 'p1', path: rootA },
      { project_id: 'p2', path: rootB }
    ]

    registerIpc(
      () => ({ baseUrl: 'http://127.0.0.1:1', token: 'tok' }) as never,
      () => h.focused as never,
      () => ({ command: 'engine', args: [] }),
      h.userData
    )
  })

  it('fs:list dùng chung cache rootOf(); project:open / index:start / project:remove tự huỷ cache ngay', async () => {
    const winA = makeContents(101)
    // Hai lần fs:list liên tiếp chỉ gọi listProjects() 1 lần nhờ TTL cache.
    expect(await invokeAs(winA, 'fs:list', 'p1', '.')).toMatchObject({ ok: true })
    expect(await invokeAs(winA, 'fs:list', 'p1', '.')).toMatchObject({ ok: true })
    expect(h.listCalls).toBe(1)

    // index:start huỷ cache của p1 → lần đọc tiếp theo lấy đường dẫn mới ngay lập tức.
    h.projects = [
      { project_id: 'p1', path: rootC },
      { project_id: 'p2', path: rootB }
    ]
    expect(await invokeAs(winA, 'index:start', 'p1')).toMatchObject({ ok: true })
    const afterReindex = await invokeAs<{ entries: { name: string }[] }>(winA, 'fs:list', 'p1', '.')
    expect(afterReindex).toMatchObject({ ok: true, data: { entries: [{ name: 'c.ts' }] } })
    expect(h.listCalls).toBe(2)

    // project:remove huỷ cache của p2 → đọc p2 ngay sau đó phải báo unknown_project.
    expect(await invokeAs(winA, 'project:remove', 'p2')).toMatchObject({ ok: true })
    const removedRes = await invokeAs(winA, 'fs:list', 'p2', '.')
    expect(removedRes).toMatchObject({ ok: false, error: { code: 'unknown_project' } })
    expect(h.listCalls).toBe(3)

    // project:open huỷ cache toàn bộ → đọc dự án mới tạo ngay không cần chờ TTL.
    const rootD = join(mkdtempSync(join(tmpdir(), 'nx-wave4b-open-')), 'proj-d')
    mkdirSync(rootD, { recursive: true })
    writeFileSync(join(rootD, 'd.ts'), 'export const d = 4\n')
    const opened = await invokeAs<{ project_id: string }>(winA, 'project:open', rootD)
    expect(opened).toMatchObject({ ok: true })
    const newPid = (opened as { ok: true; data: { project_id: string } }).data.project_id
    const listedNew = await invokeAs<{ entries: { name: string }[] }>(winA, 'fs:list', newPid, '.')
    expect(listedNew).toMatchObject({ ok: true, data: { entries: [{ name: 'd.ts' }] } })
  })

  it('watch: ref-count theo cửa sổ, định tuyến watch:error/ok đúng cửa sổ đăng ký và dọn độc lập khi đóng cửa sổ', async () => {
    const winA = makeContents(101)
    const winB = makeContents(202)
    const winC = makeContents(303)
    // Cửa sổ C đang focus nhưng không theo dõi p1.
    h.focused = { webContents: winC, isDestroyed: () => false }

    expect(await invokeAs(winA, 'watch:start', 'p1')).toMatchObject({ ok: true })
    expect(await invokeAs(winB, 'watch:start', 'p1')).toMatchObject({ ok: true })
    // Cùng dự án p1 chỉ tạo 1 ProjectWatcher duy nhất.
    expect(h.watchers).toHaveLength(1)
    expect(h.watchers[0].started).toBe(1)

    // Lỗi và phục hồi đi tới cả A và B, tuyệt đối không đi sang C đang focus.
    h.watchers[0].onError?.(new Error('disk full'))
    await h.watchers[0].onFlush()
    expect(winA.sent).toEqual([
      ['watch:error', { projectId: 'p1', message: 'disk full' }],
      ['watch:ok', 'p1']
    ])
    expect(winB.sent).toEqual([
      ['watch:error', { projectId: 'p1', message: 'disk full' }],
      ['watch:ok', 'p1']
    ])
    expect(winC.sent).toEqual([])

    // B mở thêm p2; đóng B dừng watcher p2 nhưng giữ nguyên watcher p1 vì A vẫn mở.
    expect(await invokeAs(winB, 'watch:start', 'p2')).toMatchObject({ ok: true })
    expect(h.watchers).toHaveLength(2)
    closeWindowResources(winB as never)
    expect(h.watchers[0].stopped).toBe(0)
    expect(h.watchers[1].stopped).toBe(1)

    // Khi A đóng, watcher p1 mới dừng.
    closeWindowResources(winA as never)
    expect(h.watchers[0].stopped).toBe(1)
  })

  it('debug: mỗi cửa sổ có DebugManager riêng, debug:event và closeWindowResources không lẫn nhau', async () => {
    const winA = makeContents(101)
    const winB = makeContents(202)
    h.focused = { webContents: winB, isDestroyed: () => false }

    expect(await invokeAs(winA, 'debug:attach', 'p1', 'python', '127.0.0.1', 5678, {})).toMatchObject({ ok: true })
    expect(await invokeAs(winB, 'debug:attach', 'p2', 'python', '127.0.0.1', 5679, {})).toMatchObject({ ok: true })
    expect(h.debuggers).toHaveLength(2)

    h.debuggers[0].onEvent({ type: 'stopped', threadId: 1 })
    h.debuggers[1].onEvent({ type: 'terminated' })
    expect(winA.sent).toEqual([['debug:event', { type: 'stopped', threadId: 1 }]])
    expect(winB.sent).toEqual([['debug:event', { type: 'terminated' }]])

    closeWindowResources(winB as never)
    expect(h.debuggers[0].stopped).toBe(0)
    expect(h.debuggers[1].stopped).toBe(1)

    expect(await invokeAs(winA, 'debug:stop')).toMatchObject({ ok: true })
    expect(h.debuggers[0].stopped).toBe(1)
  })

  it('collab: mỗi cửa sổ có CollabHub riêng, sự kiện và đóng cửa sổ hoàn toàn độc lập', async () => {
    const winA = makeContents(101)
    const winB = makeContents(202)
    h.focused = { webContents: winB, isDestroyed: () => false }

    expect(await invokeAs(winA, 'collab:host', { file: 'a.ts', host: 'A' })).toMatchObject({ ok: true })
    expect(await invokeAs(winB, 'collab:host', { file: 'b.ts', host: 'B' })).toMatchObject({ ok: true })
    expect(h.collabs).toHaveLength(2)

    h.collabs[0].onEvent({ type: 'peer_joined', count: 2 })
    expect(winA.sent).toEqual([['collab:event', { type: 'peer_joined', count: 2 }]])
    expect(winB.sent).toEqual([])

    const payload = new Uint8Array([1, 2, 3])
    expect(await invokeAs(winB, 'collab:send', payload)).toMatchObject({ ok: true })
    expect(h.collabs[0].sent).toEqual([])
    expect(h.collabs[1].sent).toEqual([payload])

    closeWindowResources(winB as never)
    expect(h.collabs[0].stopped).toBe(0)
    expect(h.collabs[1].stopped).toBe(1)
  })

  it('lsp: mỗi cửa sổ có LspManager riêng; diagnostics, watch:stop và closeWindowResources không ảnh hưởng cửa sổ kia', async () => {
    const winA = makeContents(101)
    const winB = makeContents(202)
    h.focused = { webContents: winB, isDestroyed: () => false }

    expect(await invokeAs(winA, 'lsp:open', 'p1', 'a.ts', 'const a = 1\n')).toMatchObject({ ok: true })
    expect(await invokeAs(winB, 'lsp:open', 'p1', 'a.ts', 'const a = 2\n')).toMatchObject({ ok: true })
    expect(h.lsps).toHaveLength(2)

    h.lsps[0].onDiagnostics(rootA, 'a.ts', [{ message: 'err-a' }])
    expect(winA.sent).toEqual([['lsp:diagnostics', { projectId: 'p1', file: 'a.ts', diagnostics: [{ message: 'err-a' }] }]])
    expect(winB.sent).toEqual([])

    // B rời p1 (watch:stop) chỉ dừng LSP p1 của B, không đụng LSP p1 của A.
    expect(await invokeAs(winB, 'watch:stop', 'p1')).toMatchObject({ ok: true })
    expect(h.lsps[0].stoppedRoots).toEqual([])
    expect(h.lsps[1].stoppedRoots).toEqual([rootA])

    // Đóng B gọi stopAll chỉ trên LspManager của B.
    closeWindowResources(winB as never)
    expect(h.lsps[0].stopAllCalls).toBe(0)
    expect(h.lsps[1].stopAllCalls).toBe(1)
  })

  it('terminal & agent: khớp chủ sở hữu theo webContents.id số và closeWindowResources dọn sạch đúng cửa sổ', async () => {
    const winA = makeContents(101)
    const winASameIdWrapper = makeContents(101)
    const winB = makeContents(202)

    const termA = await invokeAs<{ id: number }>(winA, 'terminal:create', 'p1', 80, 24)
    const termB = await invokeAs<{ id: number }>(winB, 'terminal:create', 'p2', 80, 24)
    expect(termA).toMatchObject({ ok: true })
    expect(termB).toMatchObject({ ok: true })
    const idA = (termA as { ok: true; data: { id: number } }).data.id
    const idB = (termB as { ok: true; data: { id: number } }).data.id

    // Wrapper khác cùng webContents.id vẫn là chủ hợp lệ; cửa sổ khác bị chặn.
    expect(await invokeAs(winB, 'terminal:write', idA, 'nope')).toMatchObject({ ok: true })
    expect(h.terminal.writes).toEqual([])
    expect(await invokeAs(winASameIdWrapper, 'terminal:write', idA, 'ok')).toMatchObject({ ok: true })
    expect(h.terminal.writes).toEqual([idA])

    // Agent: A nhận quyền sở hữu p1, B nhận quyền sở hữu p2.
    expect(await invokeAs(winA, 'agent:get-execution', 'p1')).toMatchObject({ ok: true })
    expect(await invokeAs(winB, 'agent:get-execution', 'p2')).toMatchObject({ ok: true })
    // Wrapper khác cùng webContents.id của A vẫn sửa được execution của p1, còn B bị chặn.
    expect(await invokeAs(winB, 'agent:set-execution', 'p1', { policy: 'review', allowCommands: true }))
      .toMatchObject({ ok: false, error: { code: 'forbidden_owner' } })
    expect(await invokeAs(winASameIdWrapper, 'agent:set-execution', 'p1', { policy: 'review', allowCommands: true }))
      .toMatchObject({ ok: true })

    // Đóng B: chỉ giết terminal của B và chỉ đóng agent project của B.
    closeWindowResources(winB as never)
    expect(h.terminal.killed).toEqual([idB])
    expect(h.closedAgentProjects).toEqual(['p2'])
  })

  it('ownerIdOf & WindowOwners hỗ trợ cả webContents.id số và mock không có .id', () => {
    const a1 = { id: 42 } as never
    const a2 = { id: 42 } as never
    const b = { id: 99 } as never
    const mock1 = {} as never
    const mock2 = {} as never

    expect(ownerIdOf(a1)).toBe(42)
    expect(ownerIdOf(a2)).toBe(42)
    expect(ownerIdOf(mock1)).toBe(ownerIdOf(mock1))
    expect(ownerIdOf(mock1)).not.toBe(ownerIdOf(mock2))

    const owners = new WindowOwners<typeof a1>((x, y) => ownerIdOf(x) === ownerIdOf(y))
    owners.claim('p1', a1)
    owners.claim('p2', b)
    expect(owners.size).toBe(2)
    expect(owners.release(a2)).toEqual(['p1'])
    expect(owners.ownerOf('p1')).toBeUndefined()
    expect(owners.ownerOf('p2')).toBe(b)
    owners.clear()
    expect(owners.size).toBe(0)
  })
})
