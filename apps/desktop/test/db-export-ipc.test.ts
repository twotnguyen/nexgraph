// Kiểm thử bảo mật H-04 cho db:export (chặn symlink .nexgraph thoát ra ngoài) và export:reveal với thư mục fallback.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { DbExportOptions } from '@nexgraph/contracts/db-types'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  projects: [] as { project_id: string; path: string }[],
  dbExports: [] as { pid: string; opts: DbExportOptions }[],
  annotationWrites: [] as string[][],
  userData: '',
  dataDir: '',
  window: null as unknown,
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
  scaleFactor: 1,
  showItemInFolder: vi.fn(async (_path: string) => {})
}))

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? h.userData : join(h.dataDir, 'downloads')), isPackaged: false, getVersion: () => '0.0.0' },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      h.handlers.set(channel, fn)
    }
  },
  dialog: { showOpenDialog: h.showOpenDialog, showSaveDialog: h.showSaveDialog },
  screen: { getDisplayMatching: () => ({ scaleFactor: h.scaleFactor }) },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
  shell: { showItemInFolder: h.showItemInFolder, openExternal: vi.fn(async () => {}) },
  webContents: { fromId: () => null },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
}))

vi.mock('../src/main/platform/engine/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/platform/engine/api')>()
  class FakeEngineApi {
    listProjects() { return h.projects }
    dbConceptual(pid: string) { return Promise.resolve({ status: 'ready', pid, entities: [] }) }
    dbDictionary(pid: string) { return Promise.resolve({ status: 'ready', pid, tables: [] }) }
    dbDependencyOrder(pid: string) { return Promise.resolve({ status: 'ready', pid, tables: [] }) }
    dbCrudMatrix(pid: string, group: string) { return Promise.resolve({ status: 'ready', pid, group, rows: [] }) }
    dbAccessFlows(pid: string) { return Promise.resolve({ status: 'ready', pid, flows: [] }) }
    dbAccessFlow(pid: string, flowId: number, full: boolean) { return Promise.resolve({ pid, flowId, full }) }
    dbDfd(pid: string, level = 1, processId?: string) { return Promise.resolve({ status: 'ready', pid, level, processId, processes: [] }) }
    dbAnnotations() { return Promise.resolve([]) }
    dbSetAnnotation(pid: string, kind: string, key: string, value: string) {
      h.annotationWrites.push([pid, kind, key, value])
      return Promise.resolve([{ kind, key, value, updated_at: 1 }])
    }
    dbExport(pid: string, opts: DbExportOptions) {
      h.dbExports.push({ pid, opts })
      const file = join(opts.out_dir ?? '', `demo-db-schema.${opts.format ?? 'html'}`)
      return Promise.resolve({ path: file, format: opts.format ?? 'html', bytes: 64, tables: 2, files: [file] })
    }
  }
  return { ...actual, EngineApi: FakeEngineApi }
})

import { registerIpc } from '../src/main/ipc'

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } }
const mainFrame = {}
const appEvent = { sender: { mainFrame }, senderFrame: mainFrame }
const invoke = <T = unknown>(channel: string, ...args: unknown[]): Promise<Result<T>> => {
  const fn = h.handlers.get(channel)
  if (!fn) throw new Error(`Thiếu handler ${channel}`)
  return fn(appEvent, ...args) as Promise<Result<T>>
}

describe('db:export & export:reveal bảo mật đường dẫn (H-04)', () => {
  let base: string
  let normalRoot: string
  let symlinkRoot: string
  let outsideDir: string
  let customExportRoot: string

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'ng-db-export-ipc-'))
    normalRoot = join(base, 'proj-normal')
    symlinkRoot = join(base, 'proj-symlink')
    outsideDir = join(base, 'outside-target')
    customExportRoot = join(base, 'custom-export-root')
    h.userData = join(base, 'user-data')
    h.dataDir = join(base, 'data-dir')
    for (const dir of [normalRoot, symlinkRoot, outsideDir, customExportRoot, h.userData, h.dataDir]) {
      mkdirSync(dir, { recursive: true })
    }
    // Dự án độc hại đặt symlink `.nexgraph -> outsideDir` để thử ghi thoát ra ngoài dự án.
    symlinkSync(outsideDir, join(symlinkRoot, '.nexgraph'), process.platform === 'win32' ? 'junction' : 'dir')
    h.projects = [
      { project_id: 'p-normal', path: normalRoot },
      { project_id: 'p-symlink', path: symlinkRoot }
    ]
    registerIpc(
      () => ({ baseUrl: 'http://127.0.0.1:1', token: 't' }) as never,
      () => h.window as never,
      () => ({ command: 'engine', args: [] }) as never,
      h.dataDir
    )
  })

  afterEach(() => {
    h.dbExports.length = 0
    h.annotationWrites.length = 0
    h.showItemInFolder.mockClear()
    h.showOpenDialog.mockReset()
    h.showSaveDialog.mockReset()
    h.window = null
    delete process.env.NEXGRAPH_EXPORT_ROOT
  })

  it('lần xuất đầu của dự án hỏi nơi lưu (mặc định Downloads), lần sau dùng thư mục đã chọn', async () => {
    h.window = { webContents: { send: vi.fn() } }
    const chosen = join(base, 'chosen-exports')
    mkdirSync(chosen, { recursive: true })

    h.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await invoke('db:export', 'p-normal', { format: 'markdown' })).toEqual({ ok: true, data: null })
    expect(h.dbExports).toHaveLength(0)
    expect(h.showOpenDialog).toHaveBeenLastCalledWith(h.window, expect.objectContaining({ defaultPath: join(h.dataDir, 'downloads') }))

    h.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [chosen] })
    expect(await invoke('db:export', 'p-normal', { format: 'markdown' })).toMatchObject({ ok: true })
    expect(h.dbExports.at(-1)?.opts.out_dir).toBe(chosen)

    expect(await invoke('db:export', 'p-normal', { format: 'sql' })).toMatchObject({ ok: true })
    expect(h.dbExports.at(-1)?.opts.out_dir).toBe(chosen)
    expect(h.showOpenDialog).toHaveBeenCalledTimes(2)
    rmSync(join(h.userData, 'prefs.json'), { force: true })
  })

  it('export:png đặt tên <dự án>-<chế độ>.png, chụp 2x qua debugger và không nhận chế độ lạ vào tên tệp', async () => {
    let attached = false
    const sendCommand = vi.fn(async () => ({ data: Buffer.from('hi-res').toString('base64') }))
    const capturePage = vi.fn(async () => ({ toPNG: () => Buffer.from('plain') }))
    h.window = {
      getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
      webContents: {
        send: vi.fn(),
        capturePage,
        getZoomFactor: () => 1,
        debugger: {
          isAttached: () => attached,
          attach: () => {
            attached = true
          },
          detach: () => {
            attached = false
          },
          sendCommand
        }
      }
    }
    const rect = { x: 10, y: 20, width: 300, height: 200 }
    h.showSaveDialog.mockResolvedValue({ canceled: true })
    expect(await invoke('export:png', 'p-normal', rect, { mode: 'dfd', hiRes: true })).toEqual({ ok: true, data: null })
    expect(sendCommand).toHaveBeenCalledWith('Page.captureScreenshot', { format: 'png', clip: { ...rect, scale: 2 } })
    expect(capturePage).not.toHaveBeenCalled()
    expect(attached).toBe(false)
    expect(h.showSaveDialog).toHaveBeenLastCalledWith(h.window, expect.objectContaining({ defaultPath: expect.stringMatching(/proj-normal-dfd\.png$/) }))

    // Vùng chụp đã bị thu nhỏ 2 lần so với sơ đồ thật thì mật độ chụp nhân đôi; sơ đồ quá dài bị chặn ở 12000 px.
    expect(await invoke('export:png', 'p-normal', rect, { mode: 'dfd', hiRes: true, scale: 2 })).toEqual({ ok: true, data: null })
    expect(sendCommand).toHaveBeenLastCalledWith('Page.captureScreenshot', { format: 'png', clip: { ...rect, scale: 4 } })
    const tall = { x: 0, y: 0, width: 100, height: 800 }
    expect(await invoke('export:png', 'p-normal', tall, { mode: 'flows', hiRes: true, scale: 20 })).toEqual({ ok: true, data: null })
    expect(sendCommand).toHaveBeenLastCalledWith('Page.captureScreenshot', { format: 'png', clip: { ...tall, scale: 15 } })

    sendCommand.mockRejectedValueOnce(new Error('busy'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await invoke('export:png', 'p-normal', rect, { mode: '../../evil', hiRes: true })).toEqual({ ok: true, data: null })
    expect(capturePage).toHaveBeenCalledWith(rect)
    expect(attached).toBe(false)
    expect(h.showSaveDialog).toHaveBeenLastCalledWith(h.window, expect.objectContaining({ defaultPath: expect.stringMatching(/[\\/]nexgraph\.png$/) }))
    warn.mockRestore()
  })

  afterAll(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it('chú thích: chuyển tham số hợp lệ tới engine, chặn loại lạ và giá trị không phải chuỗi', async () => {
    expect(await invoke('db:annotations:get', 'p-normal')).toEqual({ ok: true, data: [] })
    const saved = await invoke('db:annotations:set', 'p-normal', 'column_desc', 'public.Order.status', 'Trạng thái')
    expect(saved).toMatchObject({ ok: true })
    for (const args of [['nope', 'k', 'v'], ['table_desc', 1, 'v'], ['table_desc', 'k', null]]) {
      expect(await invoke('db:annotations:set', 'p-normal', ...args)).toMatchObject({ ok: false, error: { code: 'bad_param' } })
    }
    expect(h.annotationWrites).toEqual([['p-normal', 'column_desc', 'public.Order.status', 'Trạng thái']])
  })

  it('từ chối symlink <projectRoot>/.nexgraph và rơi an toàn về <dataDir>/exports/<pid>', async () => {
    const res = await invoke<{ path: string }>('db:export', 'p-symlink', { format: 'html', theme: 'light', out_dir: outsideDir })
    expect(res.ok).toBe(true)
    expect(h.dbExports).toHaveLength(1)
    const usedDir = h.dbExports[0].opts.out_dir
    expect(usedDir).toBe(join(h.dataDir, 'exports', 'p-symlink'))
    expect(realpathSync.native(usedDir as string)).not.toBe(realpathSync.native(outsideDir))

    // export:reveal cho phép mở tệp nằm trong thư mục fallback <dataDir>/exports/<pid>.
    const exportedFile = join(usedDir as string, 'demo-db-schema.html')
    writeFileSync(exportedFile, '<html>ok</html>')
    const revealRes = await invoke('export:reveal', 'p-symlink', exportedFile)
    expect(revealRes).toEqual({ ok: true, data: undefined })
    expect(h.showItemInFolder).toHaveBeenCalledWith(exportedFile)

    // export:reveal vẫn chặn tệp nằm ở outsideDir.
    const outsideFile = join(outsideDir, 'secret.txt')
    writeFileSync(outsideFile, 'nope')
    const denied = await invoke('export:reveal', 'p-symlink', outsideFile)
    expect(denied).toMatchObject({ ok: false, error: { code: 'outside_project' } })
  })

  it('dùng <projectRoot>/.nexgraph bình thường khi không phải symlink và chuẩn hoá format/theme lạ', async () => {
    const res = await invoke('db:export', 'p-normal', { format: 'exe', theme: 'neon', out_dir: outsideDir })
    expect(res.ok).toBe(true)
    expect(h.dbExports).toHaveLength(1)
    expect(h.dbExports[0].opts).toEqual({
      format: 'html',
      theme: 'light',
      lang: 'vi',
      out_dir: join(normalRoot, '.nexgraph')
    })
  })

  it('tôn trọng NEXGRAPH_EXPORT_ROOT cho cả db:export lẫn export:reveal', async () => {
    process.env.NEXGRAPH_EXPORT_ROOT = customExportRoot
    const res = await invoke('db:export', 'p-normal', { format: 'svg', theme: 'dark', lang: 'en' })
    expect(res.ok).toBe(true)
    expect(h.dbExports[0].opts).toEqual({
      format: 'svg',
      theme: 'dark',
      lang: 'en',
      out_dir: customExportRoot
    })
    const exportedSvg = join(customExportRoot, 'demo-db-schema.svg')
    writeFileSync(exportedSvg, '<svg/>')
    const revealRes = await invoke('export:reveal', 'p-normal', exportedSvg)
    expect(revealRes).toEqual({ ok: true, data: undefined })
    expect(h.showItemInFolder).toHaveBeenCalledWith(exportedSvg)
  })

  it('chấp nhận định dạng markdown (tài liệu Lược đồ quan hệ + Từ điển dữ liệu)', async () => {
    const res = await invoke('db:export', 'p-normal', { format: 'markdown', lang: 'en' })
    expect(res.ok).toBe(true)
    expect(h.dbExports[0].opts.format).toBe('markdown')
    expect(h.dbExports[0].opts.lang).toBe('en')
  })

  it('chấp nhận định dạng csv của Ma trận CRUD và chỉ chuyển nhóm hàng hợp lệ', async () => {
    const csv = await invoke('db:export', 'p-normal', { format: 'csv', group: 'block', lang: 'en' })
    expect(csv.ok).toBe(true)
    expect(h.dbExports[0].opts).toMatchObject({ format: 'csv', group: 'block', lang: 'en' })
    // Nhóm lạ bị bỏ (không gửi tới engine), các lệnh xuất cũ không bao giờ có khoá `group`.
    await invoke('db:export', 'p-normal', { format: 'csv', group: 'nonsense' as never })
    expect(h.dbExports[1].opts).not.toHaveProperty('group')
    await invoke('db:export', 'p-normal', { format: 'markdown' })
    expect(h.dbExports[2].opts).not.toHaveProperty('group')
  })

  it('db:crud-matrix chuyển nhóm hàng hợp lệ tới engine và rơi về "file" khi nhóm lạ hoặc thiếu', async () => {
    await expect(invoke('db:crud-matrix', 'p-normal', 'block')).resolves.toMatchObject({ ok: true, data: { pid: 'p-normal', group: 'block' } })
    await expect(invoke('db:crud-matrix', 'p-normal', 'function')).resolves.toMatchObject({ ok: true, data: { group: 'function' } })
    await expect(invoke('db:crud-matrix', 'p-normal')).resolves.toMatchObject({ ok: true, data: { group: 'file' } })
    await expect(invoke('db:crud-matrix', 'p-normal', 'x/../y')).resolves.toMatchObject({ ok: true, data: { group: 'file' } })
  })

  it('chấp nhận định dạng mermaid-dfd và chỉ gửi flow_id/full của mermaid-seq khi hợp lệ', async () => {
    await invoke('db:export', 'p-normal', { format: 'mermaid-dfd', flow_id: 3, full: true })
    expect(h.dbExports[0].opts.format).toBe('mermaid-dfd')
    expect(h.dbExports[0].opts).not.toHaveProperty('flow_id') // mermaid-dfd không mang mã luồng
    expect(h.dbExports[0].opts).not.toHaveProperty('full')

    await invoke('db:export', 'p-normal', { format: 'mermaid-seq', flow_id: 7, full: true, lang: 'en' })
    expect(h.dbExports[1].opts).toMatchObject({ format: 'mermaid-seq', flow_id: 7, full: true, lang: 'en' })
    await invoke('db:export', 'p-normal', { format: 'mermaid-seq', flow_id: 7 })
    expect(h.dbExports[2].opts).toMatchObject({ format: 'mermaid-seq', flow_id: 7 })
    expect(h.dbExports[2].opts).not.toHaveProperty('full')
    // Mã luồng sai kiểu hoặc không dương bị bỏ để engine báo thiếu thay vì nhận chuỗi tuỳ ý.
    for (const bad of [0, -1, 1.5, Number.NaN, '7', null]) {
      h.dbExports.length = 0
      await invoke('db:export', 'p-normal', { format: 'mermaid-seq', flow_id: bad as never })
      expect(h.dbExports[0].opts).not.toHaveProperty('flow_id')
    }
    // Các định dạng cũ không bao giờ mang flow_id/full.
    h.dbExports.length = 0
    await invoke('db:export', 'p-normal', { format: 'markdown', flow_id: 7, full: true })
    expect(h.dbExports[0].opts).not.toHaveProperty('flow_id')
    expect(h.dbExports[0].opts).not.toHaveProperty('full')
  })

  it('db:access-flows, db:access-flow và db:dfd chuyển tới engine; mã luồng phải là số nguyên dương', async () => {
    await expect(invoke('db:access-flows', 'p-normal')).resolves.toMatchObject({ ok: true, data: { pid: 'p-normal' } })
    await expect(invoke('db:dfd', 'p-normal')).resolves.toMatchObject({ ok: true, data: { pid: 'p-normal' } })
    await expect(invoke('db:access-flow', 'p-normal', 12)).resolves.toMatchObject({ ok: true, data: { pid: 'p-normal', flowId: 12, full: false } })
    await expect(invoke('db:access-flow', 'p-normal', 12, true)).resolves.toMatchObject({ ok: true, data: { flowId: 12, full: true } })
    // `full` chỉ nhận đúng `true`: giá trị lạ rơi về chế độ gọn.
    await expect(invoke('db:access-flow', 'p-normal', 12, 'yes')).resolves.toMatchObject({ ok: true, data: { full: false } })
    for (const bad of [0, -3, 2.5, '12', '12/../x', null, undefined]) {
      await expect(invoke('db:access-flow', 'p-normal', bad)).resolves.toMatchObject({ ok: false, error: { code: 'bad_param' } })
    }
  })

  it('db:dfd nhận mức 0/1/2: mức 1 là mặc định, mức 2 bắt buộc có tiến trình và các mức khác không được kèm tiến trình', async () => {
    await expect(invoke('db:dfd', 'p-normal')).resolves.toMatchObject({ ok: true, data: { level: 1, processId: undefined } })
    await expect(invoke('db:dfd', 'p-normal', 0)).resolves.toMatchObject({ ok: true, data: { level: 0 } })
    await expect(invoke('db:dfd', 'p-normal', 1)).resolves.toMatchObject({ ok: true, data: { level: 1 } })
    await expect(invoke('db:dfd', 'p-normal', 2, 'proc:block:api')).resolves.toMatchObject({
      ok: true,
      data: { level: 2, processId: 'proc:block:api' }
    })
    for (const bad of [3, -1, 1.5, '1', null, Number.NaN]) {
      await expect(invoke('db:dfd', 'p-normal', bad)).resolves.toMatchObject({ ok: false, error: { code: 'bad_param' } })
    }
    for (const missing of [undefined, '', 5, null, 'x'.repeat(401)]) {
      await expect(invoke('db:dfd', 'p-normal', 2, missing)).resolves.toMatchObject({ ok: false, error: { code: 'bad_param' } })
    }
    // Tiến trình chỉ có nghĩa ở mức 2.
    await expect(invoke('db:dfd', 'p-normal', 0, 'proc:block:api')).resolves.toMatchObject({ ok: false, error: { code: 'bad_param' } })
    await expect(invoke('db:dfd', 'p-normal', undefined, 'proc:block:api')).resolves.toMatchObject({ ok: false, error: { code: 'bad_param' } })
  })

  it('db:export mermaid-dfd chỉ gửi mức khác 1 và id tiến trình của mức 2; định dạng khác không mang mức', async () => {
    await invoke('db:export', 'p-normal', { format: 'mermaid-dfd' })
    await invoke('db:export', 'p-normal', { format: 'mermaid-dfd', dfd_level: 1 })
    await invoke('db:export', 'p-normal', { format: 'mermaid-dfd', dfd_level: 0 })
    await invoke('db:export', 'p-normal', { format: 'mermaid-dfd', dfd_level: 2, process_id: 'proc:dir:src' })
    await invoke('db:export', 'p-normal', { format: 'markdown', dfd_level: 0 })
    const [plain, one, zero, two, other] = h.dbExports.map((e) => e.opts)
    expect(plain).not.toHaveProperty('dfd_level')
    expect(one).not.toHaveProperty('dfd_level')
    expect(zero).toMatchObject({ format: 'mermaid-dfd', dfd_level: 0 })
    expect(zero).not.toHaveProperty('process_id')
    expect(two).toMatchObject({ format: 'mermaid-dfd', dfd_level: 2, process_id: 'proc:dir:src' })
    expect(other).not.toHaveProperty('dfd_level')
    h.dbExports.length = 0
    for (const bad of [{ dfd_level: 3 }, { dfd_level: 2 }, { dfd_level: 0, process_id: 'proc:x' }, { dfd_level: 'a' }, { process_id: 'proc:x' }]) {
      await expect(invoke('db:export', 'p-normal', { format: 'mermaid-dfd', ...bad })).resolves.toMatchObject({ ok: false, error: { code: 'bad_param' } })
    }
    expect(h.dbExports).toHaveLength(0)
  })

  it('chuyển db:conceptual, db:dictionary và db:dependency-order tới engine theo id dự án', async () => {
    await expect(invoke('db:conceptual', 'p-normal')).resolves.toMatchObject({ ok: true, data: { pid: 'p-normal' } })
    await expect(invoke('db:dictionary', 'p-normal')).resolves.toMatchObject({ ok: true, data: { pid: 'p-normal' } })
    await expect(invoke('db:dependency-order', 'p-normal')).resolves.toMatchObject({ ok: true, data: { pid: 'p-normal' } })
  })
})
