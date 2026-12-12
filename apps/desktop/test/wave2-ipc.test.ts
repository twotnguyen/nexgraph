import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import type { ChildProcess } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  userData: '',
  projects: [] as { project_id: string; path: string }[],
  fetchCalls: [] as { url: string; method: string; body: unknown }[],
  fetchReply: (_url: string, _method: string, _body: unknown): unknown => ({})
}))

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? h.userData : '/tmp'), isPackaged: false, getVersion: () => '0.3.1' },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      h.handlers.set(channel, fn)
    }
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn(async () => {}) },
  webContents: { fromId: () => null },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
}))

import { EngineApi } from '../src/main/platform/engine/api'
import { LspManager } from '../src/main/features/lsp/manager'
import { collectProjectLspDiagnostics, lspSeverityName, registerLspIpc, stopLanguageServers } from '../src/main/features/lsp/ipc'
import { registerGraphIpc } from '../src/main/features/graph/ipc'
import { registerIndexingIpc, stopAllWatchers } from '../src/main/features/indexing/ipc'
import { registerExportIpc } from '../src/main/features/export/ipc'
import { registerIntegrationsIpc, stopAllMcpHttp } from '../src/main/features/integrations/ipc'
import { createIpcContext } from '../src/main/platform/ipc-context'

function frameLsp(payload: unknown): string {
  const json = JSON.stringify(payload)
  return `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`
}

/** Tạo tiến trình language server giả in-process để kiểm chứng `LspManager.getDiagnostics` trong < 20ms. */
function fakeLspProcess(onReady?: (send: (msg: unknown) => void) => void): {
  child: ChildProcess
  send: (msg: unknown) => void
} {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stdin,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(() => {
      child.exitCode = 0
      child.emit('exit', 0, null)
      return true
    })
  })
  const send = (msg: unknown): void => {
    stdout.write(frameLsp(msg))
  }
  let buf = ''
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    for (;;) {
      const sep = buf.indexOf('\r\n\r\n')
      if (sep < 0) break
      const header = buf.slice(0, sep)
      const lenMatch = /Content-Length:\s*(\d+)/i.exec(header)
      if (!lenMatch) break
      const len = Number(lenMatch[1])
      const bodyStart = sep + 4
      if (Buffer.byteLength(buf.slice(bodyStart), 'utf8') < len) break
      const body = buf.slice(bodyStart, bodyStart + len)
      buf = buf.slice(bodyStart + len)
      const msg = JSON.parse(body) as { id?: number; method?: string }
      if (msg.method === 'initialize' && msg.id !== undefined) {
        send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } })
      } else if (msg.method === 'initialized') {
        onReady?.(send)
      }
    }
  })
  return { child: child as unknown as ChildProcess, send }
}

describe('Wave 2 EngineApi & IPC contracts', () => {
  const origFetch = globalThis.fetch

  beforeEach(() => {
    h.handlers.clear()
    h.fetchCalls = []
    h.userData = realpathSync(mkdtempSync(join(tmpdir(), 'ng-wave2-ud-')))
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      h.fetchCalls.push({ url, method, body })
      const data = h.fetchReply(url, method, body)
      return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch
  })

  afterEach(async () => {
    globalThis.fetch = origFetch
    stopLanguageServers()
    stopAllWatchers()
    await stopAllMcpHttp()
  })

  it('EngineApi chuyển đúng URL, phương thức và tham số Wave 2', async () => {
    const api = new EngineApi({ baseUrl: 'http://127.0.0.1:9999', token: 'tok' })
    h.fetchReply = () => ({ ok: true })

    await api.exportGraph('p1', 'json', { kind: 'all' }, '/out', 'vi', { idMode: 'graphify' })
    await api.reportHealth('p1')
    await api.reportDeadCode('p1')
    await api.archDelta('p1', { base: 'abc123', head: 'def456' })
    await api.changes('p1', { refresh: false, includeHttp: false })
    await api.verify('p1', {
      files: ['src/a.ts'],
      lsp_diagnostics: [{ file: 'src/a.ts', line: 3, column: 2, severity: 'error', message: 'Type mismatch', source: 'ts' }],
      include_http: true
    })
    await api.recallMemory('p1', { node: 'n1', includeHistory: true, limit: 25 })
    await api.addMemory('p1', 'decision', 'Use SQLite v10', ['n1'], { supersedesId: 4 })
    await api.updateMemory('p1', 4, { confirm: true, trang_thai: 'hieu_luc' })
    await api.removeMemory('p1', 4)
    await api.globalGraph(['p1', 'p2'], 0)

    expect(h.fetchCalls).toEqual([
      {
        url: 'http://127.0.0.1:9999/v1/projects/p1/export',
        method: 'POST',
        body: { format: 'json', scope: { kind: 'all' }, out_dir: '/out', lang: 'vi', id_mode: 'graphify' }
      },
      { url: 'http://127.0.0.1:9999/v1/projects/p1/report/health', method: 'GET', body: undefined },
      { url: 'http://127.0.0.1:9999/v1/projects/p1/report/dead-code', method: 'GET', body: undefined },
      { url: 'http://127.0.0.1:9999/v1/projects/p1/architecture/delta?base=abc123&head=def456', method: 'GET', body: undefined },
      { url: 'http://127.0.0.1:9999/v1/projects/p1/changes?refresh=false&include_http=false', method: 'GET', body: undefined },
      {
        url: 'http://127.0.0.1:9999/v1/projects/p1/verify',
        method: 'POST',
        body: {
          files: ['src/a.ts'],
          lsp_diagnostics: [{ file: 'src/a.ts', line: 3, column: 2, severity: 'error', message: 'Type mismatch', source: 'ts' }],
          include_http: true
        }
      },
      { url: 'http://127.0.0.1:9999/v1/projects/p1/memory?node=n1&include_history=true&limit=25', method: 'GET', body: undefined },
      {
        url: 'http://127.0.0.1:9999/v1/projects/p1/memory',
        method: 'POST',
        body: { kind: 'decision', text: 'Use SQLite v10', node_ids: ['n1'], supersedes_id: 4 }
      },
      {
        url: 'http://127.0.0.1:9999/v1/projects/p1/memory/4',
        method: 'PATCH',
        body: { confirm: true, trang_thai: 'hieu_luc' }
      },
      { url: 'http://127.0.0.1:9999/v1/projects/p1/memory/4', method: 'DELETE', body: undefined },
      { url: 'http://127.0.0.1:9999/v1/global/graph?projects=p1%2Cp2&limit=0', method: 'GET', body: undefined }
    ])

    await expect(api.updateMemory('p1', 0, { confirm: true })).rejects.toThrow(/ID ghi nhớ/)
    await expect(api.removeMemory('p1', -5)).rejects.toThrow(/ID ghi nhớ/)
  })

  it('LspManager.getDiagnostics gom chẩn đoán hiện có và xoá sạch khi close/stop', async () => {
    expect(lspSeverityName(1)).toBe('error')
    expect(lspSeverityName(2)).toBe('warning')
    expect(lspSeverityName(3)).toBe('info')
    expect(lspSeverityName(4)).toBe('hint')
    expect(lspSeverityName(undefined)).toBe('warning')

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ng-lsp-diag-')))
    mkdirSync(join(root, 'src'), { recursive: true })
    const fileA = join(root, 'src', 'a.ts')
    writeFileSync(fileA, 'const x: number = "bad"\n')

    let sendDiag: ((msg: unknown) => void) | null = null
    const manager = new LspManager({
      launchImpl: () => {
        const fake = fakeLspProcess((send) => { sendDiag = send })
        return fake.child
      }
    })
    await manager.open(root, 'src/a.ts', 'const x: number = "bad"\n')
    expect(sendDiag).not.toBeNull()
    sendDiag!({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: {
        uri: pathToFileURL(fileA).href,
        diagnostics: [{
          range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
          severity: 1,
          message: "Type 'string' is not assignable to type 'number'",
          source: 'ts',
          code: 2322
        }]
      }
    })
    await vi.waitFor(() => expect(manager.getDiagnostics(root).length).toBe(1))
    expect(manager.getDiagnostics(root)).toEqual([
      {
        file: 'src/a.ts',
        diagnostics: [
          expect.objectContaining({ severity: 1, message: "Type 'string' is not assignable to type 'number'", source: 'ts', code: 2322 })
        ]
      }
    ])

    manager.close(root, 'src/a.ts')
    expect(manager.getDiagnostics(root)).toEqual([])
    manager.stopAll()
  })

  it('IPC verify:run, report, arch, memory, export và merge-driver kiểm tra đầu vào chặt chẽ', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ng-ipc-w2-')))
    h.projects = [{ project_id: 'p1', path: root }]
    h.fetchReply = (url) => {
      if (url.endsWith('/v1/projects')) return h.projects
      return { ok: true, files: [], truncated: false, collapsed_edges: 3 }
    }

    const ctx = createIpcContext({
      getHandle: () => ({ baseUrl: 'http://127.0.0.1:9999', token: 'tok' }) as never,
      getWindow: () => null,
      getCommand: () => ({ command: '/Apps/NexGraph/nexgraph-engine', args: [] }),
      dataDir: h.userData
    })
    registerLspIpc(ctx)
    registerGraphIpc(ctx)
    registerIndexingIpc(ctx)
    registerExportIpc(ctx)
    registerIntegrationsIpc(ctx)

    const mainFrame = {}
    const sender = { id: 42, mainFrame, send: vi.fn(), isDestroyed: () => false }
    const appEvent = { sender, senderFrame: mainFrame }

    // 1. verify:run gửi kèm mảng lsp_diagnostics (rỗng khi chưa mở LSP) và chặn files không hợp lệ
    expect(collectProjectLspDiagnostics('p1', sender as never)).toEqual([])
    const verifyOk = await h.handlers.get('verify:run')!(appEvent, 'p1', { files: ['src/app.ts'], includeHttp: false }) as { ok: boolean }
    expect(verifyOk.ok).toBe(true)
    const verifyCall = h.fetchCalls.find((c) => c.url.endsWith('/v1/projects/p1/verify'))
    expect(verifyCall?.body).toEqual({ files: ['src/app.ts'], lsp_diagnostics: [], include_http: false })

    const verifyBad = await h.handlers.get('verify:run')!(appEvent, 'p1', { files: ['bad\0file.ts'] }) as { ok: boolean; error?: { code: string } }
    expect(verifyBad.ok).toBe(false)
    expect(verifyBad.error?.code).toBe('bad_param')

    // 2. report:health, report:dead-code, arch:delta
    expect(((await h.handlers.get('report:health')!(appEvent, 'p1')) as { ok: boolean }).ok).toBe(true)
    expect(((await h.handlers.get('report:dead-code')!(appEvent, 'p1')) as { ok: boolean }).ok).toBe(true)
    expect(((await h.handlers.get('arch:delta')!(appEvent, 'p1', { base: 'main', head: 'HEAD' })) as { ok: boolean }).ok).toBe(true)
    expect(h.fetchCalls.some((c) => c.url.endsWith('/v1/projects/p1/architecture/delta?base=main&head=HEAD'))).toBe(true)

    // 3. memory:add / memory:update / memory:remove sanitization
    const badSupersede = await h.handlers.get('memory:add')!(appEvent, 'p1', 'decision', 'txt', ['n1'], { supersedesId: 0 }) as { ok: boolean; error?: { code: string } }
    expect(badSupersede.ok).toBe(false)
    expect(badSupersede.error?.code).toBe('bad_param')

    const badStatus = await h.handlers.get('memory:update')!(appEvent, 'p1', 1, { trang_thai: 'invalid_state' }) as { ok: boolean; error?: { code: string } }
    expect(badStatus.ok).toBe(false)
    expect(badStatus.error?.code).toBe('bad_param')

    const goodUpdate = await h.handlers.get('memory:update')!(appEvent, 'p1', 1, { confirm: true, trang_thai: 'hieu_luc' }) as { ok: boolean }
    expect(goodUpdate.ok).toBe(true)

    const goodRemove = await h.handlers.get('memory:remove')!(appEvent, 'p1', 1) as { ok: boolean }
    expect(goodRemove.ok).toBe(true)

    // 4. hook:merge-driver-status trên thư mục không phải git → trả no_git sạch
    const mdStatus = await h.handlers.get('hook:merge-driver-status')!(appEvent, 'p1') as { ok: boolean; data: { status: string } }
    expect(mdStatus.ok).toBe(true)
    expect(mdStatus.data.status).toBe('no_git')

    // 5. export:run chuyển đúng idMode hợp lệ ('graphify') và lọc bỏ idMode lạ
    const exportOutDir = realpathSync(mkdtempSync(join(tmpdir(), 'ng-exp-w2-')))
    const { dialog } = await import('electron')
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [exportOutDir] })
    await h.handlers.get('export:pick-dir')!(appEvent, 'p1')
    const expOk = await h.handlers.get('export:run')!(appEvent, 'p1', 'json', { kind: 'all' }, 'vi', { idMode: 'graphify' }) as {
      ok: boolean
      data: { collapsed_edges?: number }
    }
    expect(expOk.ok).toBe(true)
    expect(expOk.data.collapsed_edges).toBe(3)
    const expCall1 = h.fetchCalls.filter((c) => c.url.endsWith('/v1/projects/p1/export')).at(-1)
    expect(expCall1?.body).toEqual({
      format: 'json',
      scope: { kind: 'all' },
      out_dir: exportOutDir,
      lang: 'vi',
      id_mode: 'graphify'
    })
    await h.handlers.get('export:run')!(appEvent, 'p1', 'json', { kind: 'all' }, 'vi', { idMode: 'invalid' })
    const expCall2 = h.fetchCalls.filter((c) => c.url.endsWith('/v1/projects/p1/export')).at(-1)
    expect(expCall2?.body).toEqual({
      format: 'json',
      scope: { kind: 'all' },
      out_dir: exportOutDir,
      lang: 'vi'
    })

    // 6. verify:run gom chẩn đoán LSP đang chạy từ LspManager và đổi toạ độ 0-based sang 1-based
    const diagSpy = vi.spyOn(LspManager.prototype, 'getDiagnostics').mockReturnValueOnce([
      {
        file: 'src/app.ts',
        diagnostics: [{
          range: { start: { line: 4, character: 9 }, end: { line: 4, character: 15 } },
          severity: 1,
          message: 'Cannot find name foo',
          source: 'ts',
          code: 2304
        }]
      }
    ])
    const openSpy = vi.spyOn(LspManager.prototype, 'open').mockResolvedValueOnce(undefined)
    await h.handlers.get('lsp:open')!(appEvent, 'p1', 'src/app.ts', 'const a = foo\n')
    await h.handlers.get('verify:run')!(appEvent, 'p1')
    const verifyWithDiag = h.fetchCalls.filter((c) => c.url.endsWith('/v1/projects/p1/verify')).at(-1)
    expect(verifyWithDiag?.body).toEqual({
      lsp_diagnostics: [{
        file: 'src/app.ts',
        line: 5,
        column: 10,
        end_line: 5,
        severity: 'error',
        message: 'Cannot find name foo',
        source: 'ts',
        code: 2304
      }]
    })
    diagSpy.mockRestore()
    openSpy.mockRestore()

    // 7. Kênh từ iframe/webview lạ bị chặn
    const untrusted = await h.handlers.get('verify:run')!({ sender, senderFrame: {} }, 'p1') as { ok: boolean; error?: { code: string } }
    expect(untrusted.ok).toBe(false)
    expect(untrusted.error?.code).toBe('forbidden_sender')
  })
})
