import { afterEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  events: new Map<string, (event: { preventDefault(): void }) => void>(),
  closed: null as (() => void) | null,
  quit: vi.fn(),
  reapAsync: vi.fn(async () => [])
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/nexgraph-quit-timeout-test',
    getAppPath: () => '/tmp/nexgraph-quit-timeout-test',
    isPackaged: false,
    getName: () => 'NexGraph',
    commandLine: { hasSwitch: () => false },
    whenReady: () => Promise.resolve(),
    quit: h.quit,
    on: (name: string, cb: (event: { preventDefault(): void }) => void) => h.events.set(name, cb)
  },
  BrowserWindow: class {
    static getAllWindows() { return [] }
    webContents = {
      on: vi.fn(),
      send: vi.fn(),
      getURL: () => 'file:///C:/NexGraph/index.html',
      setWindowOpenHandler: vi.fn(),
      session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() }
    }
    once = vi.fn()
    isDestroyed() { return false }
    close = vi.fn()
    loadFile = vi.fn(async () => {})
    loadURL = vi.fn(async () => {})
    on(name: string, cb: () => void) { if (name === 'closed') h.closed = cb }
  },
  dialog: { showMessageBoxSync: vi.fn() },
  shell: { openExternal: vi.fn(async () => {}) },
  protocol: { registerSchemesAsPrivileged: vi.fn() },
  session: { fromPartition: () => null },
  Menu: { setApplicationMenu: vi.fn(), buildFromTemplate: vi.fn(() => ({ items: [] })) }
}))

vi.mock('../src/main/ipc', () => ({
  registerIpc: vi.fn(),
  closeAllAgents: vi.fn(() => new Promise<void>(() => {})),
  closeWindowResources: vi.fn(),
  stopAllWatchers: vi.fn(),
  stopAllMcpHttp: vi.fn(async () => {}),
  stopEditorProcesses: vi.fn(() => new Promise<void>(() => {})),
  stopNexAccounts: vi.fn(async () => {})
}))

vi.mock('../src/main/features/agent/nex/sidecar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/features/agent/nex/sidecar')>()
  return { ...actual, reapOrphanNexSidecarsAsync: h.reapAsync }
})

vi.mock('../src/main/platform/engine/supervisor', () => ({
  EngineSupervisor: class {
    startEngine = vi.fn(async () => {})
    stop = vi.fn(async () => {})
    getStatus = vi.fn()
    restart = vi.fn(async () => {})
  }
}))

afterEach(() => {
  vi.useRealTimers()
})

it('before-quit không treo mãi khi tiến trình con treo: vượt trần 8 giây vẫn gọi quitOrInstall() và whenReady dùng reapOrphanNexSidecarsAsync', async () => {
  vi.useFakeTimers()
  await import('../src/main/index')
  await vi.advanceTimersByTimeAsync(10)
  expect(h.reapAsync).toHaveBeenCalledOnce()

  const request = h.events.get('before-quit')
  if (!request || !h.closed) throw new Error('missing lifecycle callbacks')
  h.closed()
  request({ preventDefault: vi.fn() })
  await vi.advanceTimersByTimeAsync(7_900)
  expect(h.quit).not.toHaveBeenCalled()

  await vi.advanceTimersByTimeAsync(200)
  expect(h.quit).toHaveBeenCalledOnce()
})
