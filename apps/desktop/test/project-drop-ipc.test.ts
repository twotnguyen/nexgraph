// H-07: kiểm thử kênh `project:open-dropped` và preload `project.openDropped` / `project.pathForFile`.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NexGraphApi } from '@nexgraph/contracts/api'
import type { ProjectSummary } from '@nexgraph/contracts/graph-types'

const h = vi.hoisted(() => ({
  isPackaged: false,
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  exposed: null as [string, unknown] | null,
  projects: [] as ProjectSummary[],
  openedPaths: [] as string[],
  showMessageBox: vi.fn(async () => ({ response: 0 })),
  getPathForFile: vi.fn((file: File) => (file as File & { __path?: string }).__path ?? ''),
  windowObj: { isDestroyed: () => false }
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged() { return h.isPackaged },
    getPath: () => '/tmp',
    getVersion: () => '0.2.0'
  },
  dialog: {
    showMessageBox: h.showMessageBox,
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn()
  },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      h.handlers.set(channel, fn)
    }
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => {
      const frame = {}
      return h.handlers.get(channel)!({ sender: { mainFrame: frame }, senderFrame: frame }, ...args)
    },
    on: vi.fn(),
    removeListener: vi.fn()
  },
  contextBridge: {
    exposeInMainWorld: (name: string, api: unknown) => { h.exposed = [name, api] }
  },
  webUtils: {
    getPathForFile: (file: File) => h.getPathForFile(file)
  },
  BrowserWindow: {
    fromWebContents: () => h.windowObj
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString()
  }
}))

vi.mock('../src/main/platform/engine/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/platform/engine/api')>()
  class FakeEngineApi {
    listProjects() { return Promise.resolve(h.projects) }
    openProject(dirPath: string) {
      h.openedPaths.push(dirPath)
      const summary: ProjectSummary = { project_id: `p-${h.openedPaths.length}`, path: dirPath, name: dirPath.split(/[\\/]/).pop() ?? 'proj', storage: 'in_project' }
      return Promise.resolve(summary)
    }
    removeProject() { return Promise.resolve() }
  }
  return { ...actual, EngineApi: FakeEngineApi }
})

import { createIpcContext } from '../src/main/platform/ipc-context'
import { registerProjectsIpc, resolveDroppedProjectPath } from '../src/main/features/projects/ipc'
import '../src/preload/index'

type IpcResult<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } }

const mainFrame = {}
const trustedEvent = { sender: { mainFrame }, senderFrame: mainFrame }

const invoke = <T = unknown>(channel: string, ...args: unknown[]): Promise<IpcResult<T>> =>
  h.handlers.get(channel)!(trustedEvent, ...args) as Promise<IpcResult<T>>

describe('H-07 project:open-dropped & preload drag-drop', () => {
  let base: string
  let projDir: string
  let listedDir: string
  let filePath: string
  let sshDir: string
  let sshLink: string
  let approvePath: (p: string) => void
  let isApproved: (p: string) => boolean

  beforeAll(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'ng-drop-h07-')))
    projDir = join(base, 'dropped-app')
    listedDir = join(base, 'listed-app')
    filePath = join(base, 'not-a-dir.txt')
    sshDir = join(base, '.ssh')
    sshLink = join(base, 'innocent-link')
    mkdirSync(projDir, { recursive: true })
    mkdirSync(listedDir, { recursive: true })
    mkdirSync(sshDir, { recursive: true })
    writeFileSync(filePath, 'hello')
    symlinkSync(sshDir, sshLink, process.platform === 'win32' ? 'junction' : 'dir')

    const ctx = createIpcContext({
      getHandle: () => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }) as never,
      getWindow: () => h.windowObj as never,
      getCommand: () => ({ command: 'engine', args: [] }) as never,
      dataDir: base
    })
    approvePath = ctx.approveProjectPath
    isApproved = ctx.isApprovedProjectPath
    registerProjectsIpc(ctx)
  })

  afterAll(() => {
    rmSync(base, { recursive: true, force: true })
  })

  beforeEach(() => {
    h.isPackaged = false
    h.projects = [{ project_id: 'p-listed', path: listedDir, name: 'listed-app', storage: 'in_project' }]
    h.openedPaths.length = 0
    h.showMessageBox.mockReset()
    h.showMessageBox.mockResolvedValue({ response: 0 })
    h.getPathForFile.mockReset()
    h.getPathForFile.mockImplementation((file: File) => (file as File & { __path?: string }).__path ?? '')
  })

  it('từ chối đường dẫn tương đối, không tồn tại, tệp thường và thư mục nhạy cảm (kể cả symlink)', async () => {
    expect(await invoke('project:open-dropped', 'relative/dir')).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invoke('project:open-dropped', `${projDir}\0evil`)).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invoke('project:open-dropped', join(base, 'missing-dir'))).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invoke('project:open-dropped', filePath)).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    expect(await invoke('project:open-dropped', sshDir)).toMatchObject({ ok: false, error: { code: 'protected_path' } })
    expect(await invoke('project:open-dropped', sshLink)).toMatchObject({ ok: false, error: { code: 'protected_path' } })
    expect(h.openedPaths).toEqual([])

    // Tên thư mục dự án bình thường chứa từ "credentials" (không phải thư mục bí mật `.ssh`/`.aws`) vẫn mở được.
    const credsSvcDir = join(base, 'credentials-service')
    mkdirSync(credsSvcDir, { recursive: true })
    expect(await invoke('project:open-dropped', credsSvcDir)).toMatchObject({ ok: true, data: { path: credsSvcDir } })
  })

  it('ở chế độ dev mở ngay thư mục hợp lệ mà không hiện hộp xác nhận', async () => {
    h.isPackaged = false
    const result = await invoke<ProjectSummary>('project:open-dropped', projDir)
    expect(result.ok).toBe(true)
    expect(h.showMessageBox).not.toHaveBeenCalled()
    expect(h.openedPaths).toEqual([projDir])
  })

  it('ở bản đóng gói hỏi xác nhận async: huỷ thì trả null và không phê duyệt; đồng ý thì phê duyệt và mở', async () => {
    const freshDir = join(base, 'packaged-confirm')
    mkdirSync(freshDir, { recursive: true })
    h.isPackaged = true

    // Người dùng chọn Hủy (response: 1).
    h.showMessageBox.mockResolvedValueOnce({ response: 1 })
    const cancelled = await invoke<ProjectSummary | null>('project:open-dropped', freshDir)
    expect(cancelled).toEqual({ ok: true, data: null })
    expect(h.showMessageBox).toHaveBeenCalledTimes(1)
    expect(isApproved(freshDir)).toBe(false)
    expect(h.openedPaths).toEqual([])

    // Người dùng chọn Mở thư mục (response: 0).
    h.showMessageBox.mockResolvedValueOnce({ response: 0 })
    const confirmed = await invoke<ProjectSummary | null>('project:open-dropped', freshDir)
    expect(confirmed).toMatchObject({ ok: true, data: { path: freshDir } })
    expect(h.showMessageBox).toHaveBeenCalledTimes(2)
    expect(isApproved(freshDir)).toBe(true)
    expect(h.openedPaths).toEqual([freshDir])

    // Lần kéo thả kế tiếp cùng thư mục đã phê duyệt → không hỏi lại.
    const second = await invoke<ProjectSummary | null>('project:open-dropped', freshDir)
    expect(second).toMatchObject({ ok: true, data: { path: freshDir } })
    expect(h.showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('ở bản đóng gói mở ngay dự án đã có trong danh sách hoặc đã phê duyệt trước đó', async () => {
    h.isPackaged = true
    const listedResult = await invoke<ProjectSummary>('project:open-dropped', listedDir)
    expect(listedResult).toMatchObject({ ok: true, data: { path: listedDir } })
    expect(h.showMessageBox).not.toHaveBeenCalled()

    const preApproved = join(base, 'pre-approved')
    mkdirSync(preApproved, { recursive: true })
    approvePath(preApproved)
    const approvedResult = await invoke<ProjectSummary>('project:open-dropped', preApproved)
    expect(approvedResult).toMatchObject({ ok: true, data: { path: preApproved } })
    expect(h.showMessageBox).not.toHaveBeenCalled()
  })

  it('resolveDroppedProjectPath chỉ gọi approve khi confirm trả true', async () => {
    const approve = vi.fn()
    const denied = await resolveDroppedProjectPath(projDir, {
      isPackaged: true,
      isApproved: () => false,
      approve,
      listProjects: async () => [],
      confirm: async () => false
    })
    expect(denied).toBeNull()
    expect(approve).not.toHaveBeenCalled()

    const accepted = await resolveDroppedProjectPath(projDir, {
      isPackaged: true,
      isApproved: () => false,
      approve,
      listProjects: async () => [],
      confirm: async () => true
    })
    expect(accepted).toBe(projDir)
    expect(approve).toHaveBeenCalledWith(projDir)
  })

  it('preload pathForFile và openDropped chỉ nhận File hợp lệ qua webUtils.getPathForFile', async () => {
    expect(h.exposed?.[0]).toBe('nexgraph')
    const api = h.exposed?.[1] as NexGraphApi

    expect(api.project.pathForFile({ path: projDir } as unknown as File)).toBe('')
    await expect(api.project.openDropped({ path: projDir } as unknown as File))
      .rejects.toMatchObject({ code: 'bad_param' })

    const file = Object.assign(new File([''], 'dropped-app'), { __path: projDir })
    expect(api.project.pathForFile(file)).toBe(projDir)
    const opened = await api.project.openDropped(file)
    expect(opened).toMatchObject({ path: projDir })
    expect(h.getPathForFile).toHaveBeenCalledWith(file)
  })
})
