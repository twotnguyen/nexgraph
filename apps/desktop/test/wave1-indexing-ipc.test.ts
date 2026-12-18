import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  parseGraphifyRc, readProjectGraphifyRc, serializeGraphifyRc, writeProjectGraphifyRc
} from '../src/main/features/indexing/graphifyrc'
import {
  DEFAULT_WHISPER_CATALOG, WhisperModelManager, assertTrustedModelUrl, parseLfsSha256
} from '../src/main/features/indexing/whisper-models'
import { EngineApi } from '../src/main/platform/engine/api'
import { classifyProvider } from '../src/main/features/agent/accounts'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  userData: '',
  root: '',
  watcherStarts: 0,
  watcherStops: 0
}))

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? h.userData : '/tmp'), isPackaged: false, getVersion: () => '0.3.0' },
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => h.handlers.set(channel, fn) },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn(async () => {}) },
  webContents: { fromId: () => null },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
}))

vi.mock('../src/main/features/indexing/project-watcher', () => ({
  ProjectWatcher: class {
    start() { h.watcherStarts++ }
    stop() { h.watcherStops++ }
  }
}))

import { createIpcContext } from '../src/main/platform/ipc-context'
import { registerIndexingIpc } from '../src/main/features/indexing/ipc'

const tmpDirs: string[] = []
const mkTmp = (prefix: string): string => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('.graphifyrc (CH-19)', () => {
  it('đọc/ghi đầy đủ 5 khoá chuẩn, hỗ trợ UTF-8 BOM và giữ chú thích/khoá lạ', () => {
    const root = mkTmp('ng-rc-')
    expect(readProjectGraphifyRc(root)).toEqual({ languages: {} })

    writeFileSync(join(root, '.graphifyrc'), '\uFEFF# cấu hình nhóm\ncustom_flag=keep\nlanguage.inc=php\nviz_node_limit=3000\nquery_budget=4000\nquery_depth=4\ndemote_docs=true\n')
    const parsed = readProjectGraphifyRc(root)
    expect(parsed).toEqual({
      languages: { inc: 'php' },
      viz_node_limit: 3000,
      query_budget: 4000,
      query_depth: 4,
      demote_docs: true
    })

    const saved = writeProjectGraphifyRc(root, {
      languages: { '.h': 'cpp', inc: 'pascal' },
      viz_node_limit: 2500,
      query_budget: 3500,
      query_depth: 3,
      demote_docs: false
    })
    expect(saved).toEqual({
      languages: { h: 'cpp', inc: 'pascal' },
      viz_node_limit: 2500,
      query_budget: 3500,
      query_depth: 3,
      demote_docs: false
    })
    const text = readFileSync(join(root, '.graphifyrc'), 'utf8')
    expect(text).toContain('# cấu hình nhóm')
    expect(text).toContain('custom_flag=keep')
    expect(text).toContain('language.h=cpp')
    expect(text).toContain('language.inc=pascal')
    expect(text).toContain('demote_docs=false')
    expect(parseGraphifyRc(text)).toEqual(saved)
  })

  it('từ chối giá trị ngoài biên hoặc phần mở rộng/ngôn ngữ không hợp lệ', () => {
    expect(() => serializeGraphifyRc({ languages: {}, query_depth: 9 })).toThrow(expect.objectContaining({ code: 'bad_param' }))
    expect(() => serializeGraphifyRc({ languages: {}, query_budget: 0 })).toThrow(expect.objectContaining({ code: 'bad_param' }))
    expect(() => serializeGraphifyRc({ languages: { 'bad\next': 'php' } })).toThrow(expect.objectContaining({ code: 'bad_param' }))
  })

  it('chặn symlink .graphifyrc trỏ ra ngoài dự án qua resolveInside', () => {
    const root = mkTmp('ng-rc-sym-')
    const outside = mkTmp('ng-rc-out-')
    writeFileSync(join(outside, 'secret.rc'), 'query_budget=999\n')
    symlinkSync(join(outside, 'secret.rc'), join(root, '.graphifyrc'))
    expect(() => readProjectGraphifyRc(root)).toThrow(expect.objectContaining({ code: 'outside_project' }))
    expect(() => writeProjectGraphifyRc(root, { languages: {}, query_budget: 1000 })).toThrow(expect.objectContaining({ code: 'outside_project' }))
  })
})

describe('WhisperModelManager (1D)', () => {
  const fullSet = (weights: Buffer): Record<string, Buffer> => ({
    'model.bin': weights,
    'config.json': Buffer.from('{"model_type":"whisper"}'),
    'tokenizer.json': Buffer.from('{"tokenizer":"fake"}'),
    'vocabulary.txt': Buffer.from('hello\nworld\n')
  })
  const pinnedCatalogFor = (files: Record<string, Buffer>) => {
    const pins = Object.fromEntries(Object.entries(files).map(([name, data]) => [name, {
      sha256: createHash('sha256').update(data).digest('hex'),
      bytes: data.length
    }]))
    return DEFAULT_WHISPER_CATALOG.map((entry) => entry.name === 'small'
      ? { ...entry, sha256: pins['model.bin'].sha256, files: pins }
      : entry)
  }

  it('liệt kê 5 model với small INT8 là mặc định và nhận diện bản đóng gói sẵn (đủ bộ tệp, đúng hash)', () => {
    const userDir = mkTmp('ng-whisper-user-')
    const bundledDir = mkTmp('ng-whisper-bundle-')
    const weights = Buffer.from('small-weights')
    const files = fullSet(weights)
    mkdirSync(join(bundledDir, 'small'), { recursive: true })
    for (const [name, data] of Object.entries(files)) writeFileSync(join(bundledDir, 'small', name), data)

    const mgr = new WhisperModelManager({ userModelsDir: userDir, bundledModelsDir: bundledDir, catalog: pinnedCatalogFor(files) })
    const list = mgr.list()
    expect(list.map((m) => m.name)).toEqual(['tiny', 'base', 'small', 'medium', 'large-v3'])
    const small = list.find((m) => m.name === 'small')!
    expect(small).toMatchObject({ isDefault: true, bundled: true, installed: true, path: join(bundledDir, 'small') })
    const medium = list.find((m) => m.name === 'medium')!
    expect(medium).toMatchObject({ isDefault: false, bundled: false, installed: false, path: null, downloadable: true })
  })

  it('tải On-Demand vào <userData>/models/whisper/<name> có kiểm SHA-256 (LFS pointer & pinned) và đủ bộ tệp', async () => {
    const userDir = mkTmp('ng-whisper-dl-')
    const payload = Buffer.from('verified-whisper-model-bytes')
    const digest = createHash('sha256').update(payload).digest('hex')
    const lfsPointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${payload.byteLength}\n`
    expect(parseLfsSha256(lfsPointer)).toBe(digest)

    const files = fullSet(payload)
    const fakeFetch = vi.fn(async (url: string) => {
      if (url.includes('/raw/')) return new Response(lfsPointer, { status: 200 })
      const name = new URL(url).pathname.split('/').pop() ?? ''
      return files[name] ? new Response(new Uint8Array(files[name]), { status: 200 }) : new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const mgr = new WhisperModelManager({ userModelsDir: userDir, fetchImpl: fakeFetch })
    const info = await mgr.download('medium')
    expect(info).toMatchObject({ name: 'medium', installed: true, bundled: false, sha256: digest, path: join(userDir, 'medium') })
    expect(readFileSync(join(userDir, 'medium', 'model.bin'))).toEqual(payload)
    for (const name of ['config.json', 'tokenizer.json', 'vocabulary.txt']) {
      expect(readFileSync(join(userDir, 'medium', name))).toEqual(files[name])
    }
    expect(JSON.parse(readFileSync(join(userDir, 'medium', 'manifest.json'), 'utf8')).sha256).toBe(digest)
  })

  it('huỷ tệp và ném checksum_mismatch khi SHA-256 không khớp; chặn URL không tin cậy và tên model lạ', async () => {
    const userDir = mkTmp('ng-whisper-bad-')
    const badFetch = vi.fn(async () => new Response(Buffer.from('corrupted-bytes'), { status: 200 })) as unknown as typeof fetch
    const mgr = new WhisperModelManager({
      userModelsDir: userDir,
      fetchImpl: badFetch,
      catalog: [{
        name: 'medium',
        sizeMb: 1500,
        isDefault: false,
        downloadUrl: 'https://huggingface.co/Systran/faster-whisper-medium/resolve/main/model.bin',
        sha256: 'a'.repeat(64)
      }]
    })
    await expect(mgr.download('medium')).rejects.toMatchObject({ code: 'checksum_mismatch' })
    expect(existsSync(join(userDir, 'medium'))).toBe(false)
    await expect(mgr.download('../evil' as never)).rejects.toMatchObject({ code: 'bad_param' })
    expect(() => assertTrustedModelUrl('http://huggingface.co/model.bin')).toThrow(expect.objectContaining({ code: 'bad_url' }))
    expect(() => assertTrustedModelUrl('https://evil.example/model.bin')).toThrow(expect.objectContaining({ code: 'bad_url' }))
  })
})

describe('Watcher toggle IPC & .graphifyrc IPC (CH-19)', () => {
  const mainFrame = {}
  const event = { sender: { id: 1, mainFrame, isDestroyed: () => false, send: vi.fn() }, senderFrame: mainFrame }
  const invoke = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!(event, ...args) as Promise<{ ok: boolean; data?: unknown; error?: { code: string } }>

  beforeEach(() => {
    h.handlers.clear()
    h.watcherStarts = 0
    h.watcherStops = 0
    h.userData = mkTmp('ng-idx-ud-')
    h.root = mkTmp('ng-idx-root-')
    const ctx = createIpcContext({
      getHandle: () => ({ baseUrl: 'http://127.0.0.1:1', token: 't', pid: 1, stop: async () => {}, onExit: () => {} }),
      getWindow: () => null,
      getCommand: () => ({ command: 'engine', args: [] }),
      dataDir: h.userData
    })
    vi.spyOn(ctx, 'rootOf').mockImplementation(async (pid: string) => {
      if (pid !== 'p1') throw Object.assign(new Error('unknown'), { code: 'unknown_project' })
      return h.root
    })
    registerIndexingIpc(ctx)
  })

  it('watch:set-paused tạm dừng và bật lại watcher theo dự án mà vẫn tôn trọng khi gọi watch:start', async () => {
    expect((await invoke('watch:start', 'p1')).ok).toBe(true)
    expect(h.watcherStarts).toBe(1)
    expect(await invoke('watch:status', 'p1')).toEqual({ ok: true, data: { watching: true, paused: false } })

    expect(await invoke('watch:set-paused', 'p1', true)).toEqual({ ok: true, data: { watching: false, paused: true } })
    expect(h.watcherStops).toBe(1)

    // Gọi lại watch:start khi đang tạm dừng không được tự bật lại watcher.
    await invoke('watch:start', 'p1')
    expect(h.watcherStarts).toBe(1)
    expect(await invoke('watch:status', 'p1')).toEqual({ ok: true, data: { watching: false, paused: true } })

    // Bật lại watcher.
    expect(await invoke('watch:set-paused', 'p1', false)).toEqual({ ok: true, data: { watching: true, paused: false } })
    expect(h.watcherStarts).toBe(2)
  })

  it('index:read-rc / index:write-rc đọc ghi .graphifyrc qua projectId', async () => {
    expect(await invoke('index:read-rc', 'p1')).toEqual({ ok: true, data: { languages: {} } })
    const written = await invoke('index:write-rc', 'p1', { languages: { inc: 'php' }, query_depth: 5, demote_docs: true })
    expect(written).toEqual({ ok: true, data: { languages: { inc: 'php' }, query_depth: 5, demote_docs: true } })
    expect(await invoke('index:read-rc', 'p1')).toEqual(written)
  })
})

describe('EngineApi Wave 1 forwarding & classifyProvider', () => {
  it('chuyển tiếp đủ tham số explain(limit), prs(state/base/wrong_base), clone(branch), sources(author/contributor), index(whisper_model), export(canvas/tree_html)', async () => {
    const calls: { url: string; method: string; body?: unknown }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    const api = new EngineApi({ baseUrl: 'http://127.0.0.1:9999', token: 'tok' })
    await api.explain('p1', 'node:1', { limit: 200 })
    await api.listPrs('p1', { state: 'all', base: 'main', wrongBase: true, limit: 25 })
    await api.cloneProject('https://github.com/org/repo', { branch: 'develop', depth: 5 })
    await api.addSource('p1', 'https://example.com/doc', { author: 'Alice', contributor: 'Bob' })
    await api.startIndex('p1', { includeMedia: true, whisperModel: 'base' })
    await api.exportGraph('p1', 'tree_html', { kind: 'all' }, '/tmp/out', 'vi')
    await api.exportGraph('p1', 'canvas', { kind: 'all' }, '/tmp/out')
    await api.recallMemory('p1', { q: 'auth', nodeIds: ['n1', 'n2'], limit: 30 })

    expect(calls[0].url).toBe('http://127.0.0.1:9999/v1/projects/p1/explain?node=node%3A1&limit=200')
    expect(calls[1].url).toBe('http://127.0.0.1:9999/v1/projects/p1/prs?state=all&base=main&wrong_base=true&limit=25')
    expect(calls[2].body).toEqual({ url: 'https://github.com/org/repo', branch: 'develop', depth: 5 })
    expect(calls[3].body).toEqual({ url: 'https://example.com/doc', author: 'Alice', contributor: 'Bob' })
    expect(calls[4].body).toEqual({ include_media: true, whisper_model: 'base' })
    expect(calls[5].body).toMatchObject({ format: 'tree_html', lang: 'vi' })
    expect(calls[6].body).toMatchObject({ format: 'canvas' })
    expect(calls[7].url).toBe('http://127.0.0.1:9999/v1/projects/p1/memory?node_ids=n1%2Cn2&q=auth&limit=30')
  })

  it('classifyProvider phân loại đúng anthropic/google/openai_compat/custom', () => {
    expect(classifyProvider('anthropic')).toMatchObject({ builtin: true, nativeApi: 'anthropic', directProvider: 'anthropic', usesCustomCompat: false })
    expect(classifyProvider('google')).toMatchObject({ builtin: true, nativeApi: 'google', directProvider: 'gemini', usesCustomCompat: false })
    expect(classifyProvider('openai')).toMatchObject({ builtin: true, nativeApi: 'openai-completions', directProvider: 'openai_compat', usesCustomCompat: false })
    expect(classifyProvider('my-custom')).toMatchObject({ builtin: false, nativeApi: 'openai-completions', directProvider: 'openai_compat', usesCustomCompat: true })
  })
})
