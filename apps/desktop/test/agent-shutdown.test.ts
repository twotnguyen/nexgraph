import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EngineApi } from '../src/main/platform/engine/api'
import { AgentService, type PiSession, type SessionSpec } from '../src/main/features/agent/session'
import { createNexSession } from '../src/main/features/agent/nex/runtime'

const TARGET = { runtime: 'nex' as const, provider: 'nexgraph-custom', baseUrl: 'https://test.example/v1' }
const dirs: string[] = []
const makeTmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const deferred = <T = void>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeFakeSession(disposeGate: Promise<void>, disposed: () => void): PiSession {
  return {
    subscribe: () => () => {},
    prompt: async () => {},
    abort: async () => {},
    dispose: async () => { await disposeGate; disposed() },
    setActiveToolsByName: () => {},
    getActiveToolNames: () => [],
    setModel: async () => {},
    model: undefined,
    messages: []
  } as unknown as PiSession
}

describe('AgentService.closeAll & createNexSession shutdown', () => {
  it('closeAll() chờ session.dispose() bất đồng bộ hoàn tất trước khi resolve', async () => {
    const base = makeTmp('ng-shutdown-')
    const root = join(base, 'proj')
    mkdirSync(root)
    const disposeGate = deferred()
    let disposed = false
    const model = { ...TARGET, id: 'm1' }
    const svc = new AgentService({
      api: {} as EngineApi,
      dataDir: join(base, 'data'),
      accounts: async () => ({
        modelRuntime: { getModel: () => model } as never,
        getSelectedModel: () => model,
        hasConsent: async () => true
      }),
      rootOf: async () => root,
      emit: () => {},
      createSession: async () => makeFakeSession(disposeGate.promise, () => { disposed = true })
    })
    await svc.prompt('p1', 'hello', TARGET)
    let settled = false
    const closing = svc.closeAll().then(() => { settled = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(disposed).toBe(false)
    disposeGate.resolve()
    await closing
    expect(settled).toBe(true)
    expect(disposed).toBe(true)
  })

  it('closeAll() quét cả this.opening đang chờ rootOf để không lọt phiên tạo muộn', async () => {
    const base = makeTmp('ng-opening-')
    const root = join(base, 'proj')
    mkdirSync(root)
    const rootGate = deferred<string>()
    const createSession = vi.fn(async () => makeFakeSession(Promise.resolve(), () => {}))
    const model = { ...TARGET, id: 'm1' }
    const svc = new AgentService({
      api: {} as EngineApi,
      dataDir: join(base, 'data'),
      accounts: async () => ({
        modelRuntime: { getModel: () => model } as never,
        getSelectedModel: () => model,
        hasConsent: async () => true
      }),
      rootOf: () => rootGate.promise,
      emit: () => {},
      createSession
    })
    const pendingSnapshot = svc.snapshot('p1').catch(() => null)
    await Promise.resolve()
    await Promise.resolve()
    let closed = false
    const closing = svc.closeAll().then(() => { closed = true })
    await Promise.resolve()
    expect(closed).toBe(false)
    rootGate.resolve(root)
    await closing
    await pendingSnapshot
    expect(closed).toBe(true)
    expect(createSession).not.toHaveBeenCalled()
  })

  it('closeAll() hủy AbortSignal truyền cho createSession ngay khi sidecar đang khởi động', async () => {
    const base = makeTmp('ng-abort-')
    const root = join(base, 'proj')
    mkdirSync(root)
    let capturedSignal: AbortSignal | undefined
    const createGate = deferred<PiSession>()
    const model = { ...TARGET, id: 'm1' }
    const svc = new AgentService({
      api: {} as EngineApi,
      dataDir: join(base, 'data'),
      accounts: async () => ({
        modelRuntime: { getModel: () => model } as never,
        getSelectedModel: () => model,
        hasConsent: async () => true
      }),
      rootOf: async () => root,
      emit: () => {},
      createSession: async (spec) => {
        capturedSignal = spec.signal
        return createGate.promise
      }
    })
    const pendingPrompt = svc.prompt('p1', 'hello', TARGET).catch(() => null)
    await vi.waitFor(() => expect(capturedSignal?.aborted).toBe(false))
    let closed = false
    const closing = svc.closeAll().then(() => { closed = true })
    expect(capturedSignal?.aborted).toBe(true)
    expect(closed).toBe(false)
    createGate.reject(new Error('aborted'))
    await closing
    await pendingPrompt
    expect(closed).toBe(true)
  })

  it('GUI-06: snapshot(), newSession() không khởi chạy sidecar (createSession) cho tới khi người dùng gửi prompt', async () => {
    const base = makeTmp('ng-lazy-')
    const root = join(base, 'proj')
    mkdirSync(root)
    const createSession = vi.fn(async () => makeFakeSession(Promise.resolve(), () => {}))
    const model = { ...TARGET, id: 'm1' }
    const svc = new AgentService({
      api: {} as EngineApi,
      dataDir: join(base, 'data'),
      accounts: async () => ({
        modelRuntime: { getModel: () => model } as never,
        getSelectedModel: () => model,
        hasConsent: async () => true
      }),
      rootOf: async () => root,
      emit: () => {},
      createSession
    })
    const snap = await svc.snapshot('p1')
    expect(snap.session).not.toBeNull()
    expect(createSession).not.toHaveBeenCalled()
    await svc.newSession('p1')
    expect(createSession).not.toHaveBeenCalled()
    await svc.prompt('p1', 'xin chào', TARGET)
    expect(createSession).toHaveBeenCalledTimes(1)
    await svc.closeAll()
  })

  it('createNexSession dừng sidecar tức thì khi AbortSignal bị hủy trong lúc đang khởi động', async () => {
    const base = makeTmp('ng-nex-abort-')
    const root = join(base, 'proj')
    mkdirSync(root)
    const script = join(base, 'hang-nex.mjs')
    // Tiến trình giả không bao giờ in "server listening": mô phỏng sidecar đang khởi động chậm.
    writeFileSync(script, '#!/usr/bin/env node\nsetInterval(() => {}, 1000)\n')
    let bin = script
    if (process.platform === 'win32') {
      bin = join(base, 'hang-nex.cmd')
      writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
    } else {
      chmodSync(script, 0o755)
    }
    const controller = new AbortController()
    const started = Date.now()
    setTimeout(() => controller.abort(), 120)
    await expect(createNexSession({
      cwd: root,
      agentDir: join(base, 'agent'),
      tools: [],
      modelRuntime: {} as never,
      model: { ...TARGET, id: 'm1' } as never,
      projectId: 'p1',
      signal: controller.signal
    } satisfies SessionSpec, {
      dataDir: join(base, 'data'),
      isPackaged: false,
      resourcesPath: base,
      engineCommand: () => ({ command: 'engine', args: [] }),
      getProvider: async () => ({ id: 'fake', label: 'fake', baseUrl: 'http://127.0.0.1:1/v1', model: 'm1', apiKey: '' }),
      binPath: bin,
      startupTimeoutMs: 10_000
    })).rejects.toThrow()
    // Phải dừng nhanh sau khi abort, không chờ hết startupTimeoutMs 10s.
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})
