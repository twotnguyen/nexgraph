import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  userData: '',
  stopGates: [] as { resolve: () => void; promise: Promise<void> }[],
  stopCalls: 0
}))

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? h.userData : '/tmp') },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      h.handlers.set(channel, fn)
    }
  },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) }
}))

vi.mock('../src/main/features/debug/adapters', () => ({
  adapterInstalled: () => true,
  installAdapter: vi.fn(async () => {})
}))

vi.mock('../src/main/features/debug/manager', () => ({
  DebugManager: class {
    async start() {}
    async stop() {
      h.stopCalls++
      const gate = h.stopGates.shift()
      if (gate) await gate.promise
    }
  }
}))

import { registerDebugIpc, stopDebugger, stopDebuggerOwnedBy } from '../src/main/features/debug/ipc'
import { stopEditorProcesses } from '../src/main/ipc'
import { createIpcContext } from '../src/main/platform/ipc-context'

const dirs: string[] = []
const makeGate = () => {
  let resolve!: () => void
  const promise = new Promise<void>((res) => { resolve = res })
  return { resolve, promise }
}

afterEach(async () => {
  for (const gate of h.stopGates.splice(0)) gate.resolve()
  await stopDebugger(50)
  h.handlers.clear()
  h.stopCalls = 0
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('stopDebugger & stopEditorProcesses khi thoát ứng dụng', () => {
  it('stopEditorProcesses() đợi stopDebugger() dừng xong adapter đang mở (kể cả vừa bắt đầu từ đóng cửa sổ)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'ng-dbg-stop-'))
    dirs.push(base)
    h.userData = join(base, 'ud')
    const root = join(base, 'proj')
    const ctx = createIpcContext({
      getHandle: () => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }) as never,
      getWindow: () => null,
      getCommand: () => ({ command: 'engine', args: [] }),
      dataDir: join(base, 'data')
    })
    ctx.rootOf = async () => root
    registerDebugIpc(ctx)

    const frame1 = {}
    const owner1 = { id: 101, mainFrame: frame1, send: vi.fn(), isDestroyed: () => false }
    const frame2 = {}
    const owner2 = { id: 102, mainFrame: frame2, send: vi.fn(), isDestroyed: () => false }

    const startHandler = h.handlers.get('debug:start')
    if (!startHandler) throw new Error('missing debug:start handler')
    await startHandler({ sender: owner1, senderFrame: frame1 }, 'p1', 'node', 'app.js', {})
    await startHandler({ sender: owner2, senderFrame: frame2 }, 'p1', 'node', 'app.js', {})

    const gate1 = makeGate()
    const gate2 = makeGate()
    h.stopGates.push(gate1, gate2)

    // Cửa sổ 1 đóng trước (stopDebuggerOwnedBy), sau đó app thoát (stopEditorProcesses → stopDebugger).
    stopDebuggerOwnedBy(owner1 as never)
    let done = false
    const stopping = stopEditorProcesses().then(() => { done = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(done).toBe(false)
    expect(h.stopCalls).toBe(2)

    gate1.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(done).toBe(false)

    gate2.resolve()
    await stopping
    expect(done).toBe(true)
  })

  it('stopDebugger(timeoutMs) không treo mãi khi adapter.stop() bị treo', async () => {
    const base = mkdtempSync(join(tmpdir(), 'ng-dbg-timeout-'))
    dirs.push(base)
    h.userData = join(base, 'ud')
    const ctx = createIpcContext({
      getHandle: () => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }) as never,
      getWindow: () => null,
      getCommand: () => ({ command: 'engine', args: [] }),
      dataDir: join(base, 'data')
    })
    ctx.rootOf = async () => join(base, 'proj')
    registerDebugIpc(ctx)

    const frame = {}
    const owner = { id: 201, mainFrame: frame, send: vi.fn(), isDestroyed: () => false }
    const startHandler = h.handlers.get('debug:start')
    if (!startHandler) throw new Error('missing debug:start handler')
    await startHandler({ sender: owner, senderFrame: frame }, 'p1', 'node', 'app.js', {})

    const hung = makeGate()
    h.stopGates.push(hung)
    const started = Date.now()
    await stopDebugger(60)
    expect(Date.now() - started).toBeLessThan(1_000)
    hung.resolve()
  })
})
