// Rời Workspace dự án (`watch:stop`) → dừng language server đã mở cho dự án đó để không tích luỹ RAM.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  stoppedRoots: [] as string[],
  opened: [] as [string, string][],
  userData: ''
}))

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? h.userData : '/tmp') },
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => { h.handlers.set(channel, fn) } },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
  dialog: { showOpenDialog: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
}))

vi.mock('../src/main/features/lsp/manager', () => ({
  LspManager: class {
    onDiagnostics?: (root: string, file: string, diagnostics: unknown[]) => void
    open(root: string, file: string) { h.opened.push([root, file]); return Promise.resolve() }
    stop(root: string) { h.stoppedRoots.push(root) }
    stopAll() {}
  }
}))

import { createIpcContext } from '../src/main/platform/ipc-context'
import { registerIndexingIpc } from '../src/main/features/indexing/ipc'
import { registerLspIpc } from '../src/main/features/lsp/ipc'

describe('dọn LSP khi rời dự án', () => {
  it('watch:stop gọi projectLeft và dừng language server của đúng dự án đó', async () => {
    h.userData = mkdtempSync(join(tmpdir(), 'nx-lsp-leave-'))
    const roots: Record<string, string> = { p1: '/tmp/proj-a', p2: '/tmp/proj-b' }
    const ctx = createIpcContext({
      getHandle: () => null,
      getWindow: () => null,
      getCommand: () => ({ command: 'echo', args: [], env: {} }),
      dataDir: h.userData
    })
    ctx.rootOf = async (pid: string) => roots[pid]
    registerIndexingIpc(ctx)
    registerLspIpc(ctx)

    const mainFrame = {}
    const appEvent = { sender: { mainFrame }, senderFrame: mainFrame }
    await h.handlers.get('lsp:open')!(appEvent, 'p1', 'src/a.ts', 'export const a = 1\n')
    await h.handlers.get('lsp:open')!(appEvent, 'p2', 'src/b.ts', 'export const b = 2\n')
    expect(h.opened).toEqual([['/tmp/proj-a', 'src/a.ts'], ['/tmp/proj-b', 'src/b.ts']])

    await h.handlers.get('watch:stop')!(appEvent, 'p1')
    expect(h.stoppedRoots).toEqual(['/tmp/proj-a'])

    // Rời p1 lần nữa không gọi stop lặp lại.
    await h.handlers.get('watch:stop')!(appEvent, 'p1')
    expect(h.stoppedRoots).toEqual(['/tmp/proj-a'])

    // Rời p2 mới dừng p2.
    await h.handlers.get('watch:stop')!(appEvent, 'p2')
    expect(h.stoppedRoots).toEqual(['/tmp/proj-a', '/tmp/proj-b'])
  })
})
