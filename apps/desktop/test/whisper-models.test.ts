import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_WHISPER_CATALOG,
  WhisperModelManager,
  missingWhisperModelFiles,
  type WhisperCatalogEntry,
  type WhisperModelFile
} from '../src/main/features/indexing/whisper-models'

const dirs: string[] = []
const mkTmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const sha = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')
const body = (data: Buffer | string): BodyInit =>
  typeof data === 'string' ? data : (new Uint8Array(data) as unknown as BodyInit)
const asFetch = (mock: ReturnType<typeof fakeModelFetch>): typeof fetch => mock as unknown as typeof fetch

const SMALL_FILES: Record<string, Buffer> = {
  'model.bin': Buffer.from('fake-small-ct2-weights'),
  'config.json': Buffer.from('{"model_type":"whisper"}'),
  'tokenizer.json': Buffer.from('{"tokenizer":"fake"}'),
  'vocabulary.txt': Buffer.from('hello\nworld\n')
}

const pinsFor = (files: Record<string, Buffer>): Record<string, WhisperModelFile> =>
  Object.fromEntries(Object.entries(files).map(([name, data]) => [name, { sha256: sha(data), bytes: data.length }]))

function writeFiles(dir: string, files: Record<string, Buffer | string>): void {
  mkdirSync(dir, { recursive: true })
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data)
}

function pinnedSmall(overrides: Partial<WhisperCatalogEntry> = {}): WhisperCatalogEntry {
  const files = pinsFor(SMALL_FILES)
  return {
    name: 'small',
    sizeMb: 465,
    isDefault: true,
    downloadUrl: 'https://huggingface.co/Systran/faster-whisper-small/resolve/main/model.bin',
    sha256: files['model.bin'].sha256,
    files,
    ...overrides
  }
}

/** Fetch giả: URL .../resolve/main/<file> trả nội dung theo tên tệp; /raw/ trả con trỏ LFS của model.bin. */
function fakeModelFetch(files: Record<string, Buffer | string>, override: Record<string, Buffer | string> = {}) {
  return vi.fn(async (url: string) => {
    if (url.includes('/raw/')) {
      const digest = sha(files['model.bin'])
      return new Response(`version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${Buffer.byteLength(files['model.bin'])}\n`, { status: 200 })
    }
    const name = new URL(url).pathname.split('/').pop() ?? ''
    const payload = override[name] ?? files[name]
    if (payload === undefined) return new Response('not found', { status: 404 })
    return new Response(body(payload), { status: 200 })
  })
}

describe('whisper-models: ghim SHA-256 và đủ bộ tệp small (H1)', () => {
  it('catalog small ghim đủ 4 tệp khớp whisper-small.json, model.bin lấy hash từ LFS', () => {
    const manifest = JSON.parse(readFileSync(new URL('../whisper-small.json', import.meta.url), 'utf8')) as {
      model: string
      revision: string
      files: Record<string, { sha256: string; bytes: number; url: string }>
    }
    const small = DEFAULT_WHISPER_CATALOG.find((entry) => entry.name === 'small')!
    expect(small.isDefault).toBe(true)
    expect(small.sha256).toBe(manifest.files['model.bin'].sha256)
    expect(small.sha256).toBe('3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671')
    expect(Object.keys(small.files ?? {}).sort()).toEqual(['config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt'])
    for (const [name, pinned] of Object.entries(manifest.files)) {
      expect(small.files?.[name]?.sha256, name).toBe(pinned.sha256)
      expect(small.files?.[name]?.bytes, name).toBe(pinned.bytes)
      expect(pinned.url, name).toContain(manifest.revision)
      expect(pinned.sha256, name).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(manifest.files['model.bin'].url).toBe(small.downloadUrl)
  })

  it('thiếu tệp nào trong bộ (kể cả từ vựng) cũng báo thiếu; vocabulary.json thay được vocabulary.txt', () => {
    const dir = mkTmp('ng-whisper-files-')
    writeFiles(dir, SMALL_FILES)
    expect(missingWhisperModelFiles(dir)).toEqual([])
    rmSync(join(dir, 'tokenizer.json'))
    expect(missingWhisperModelFiles(dir)).toEqual(['tokenizer.json'])
    rmSync(join(dir, 'vocabulary.txt'))
    expect(missingWhisperModelFiles(dir)).toContain('vocabulary.txt|vocabulary.json')
    writeFileSync(join(dir, 'vocabulary.json'), '["hello"]')
    expect(missingWhisperModelFiles(dir)).toEqual(['tokenizer.json'])
  })
})

describe('whisper-models: nhận model đóng sẵn, ưu tiên model người dùng, từ chối bộ thiếu/sai hash', () => {
  it('model đóng sẵn đủ tệp đúng hash được nhận là đã cài', () => {
    const userDir = mkTmp('ng-whisper-user-')
    const bundledDir = mkTmp('ng-whisper-bundle-')
    writeFiles(join(bundledDir, 'small'), SMALL_FILES)
    const mgr = new WhisperModelManager({ userModelsDir: userDir, bundledModelsDir: bundledDir, catalog: [pinnedSmall()] })
    expect(mgr.list()).toEqual([expect.objectContaining({
      name: 'small', bundled: true, installed: true, isDefault: true,
      path: join(bundledDir, 'small'), sha256: sha(SMALL_FILES['model.bin'])
    })])
  })

  it('model người dùng tải thắng model đóng sẵn', () => {
    const userDir = mkTmp('ng-whisper-user-')
    const bundledDir = mkTmp('ng-whisper-bundle-')
    writeFiles(join(bundledDir, 'small'), SMALL_FILES)
    writeFiles(join(userDir, 'small'), SMALL_FILES)
    writeFileSync(join(userDir, 'small', 'manifest.json'), JSON.stringify({ model: 'small', sha256: sha(SMALL_FILES['model.bin']) }))
    const mgr = new WhisperModelManager({ userModelsDir: userDir, bundledModelsDir: bundledDir, catalog: [pinnedSmall()] })
    const info = mgr.list()[0]
    expect(info).toMatchObject({ bundled: true, installed: true, path: join(userDir, 'small'), sha256: sha(SMALL_FILES['model.bin']) })
  })

  it('thiếu một tệp trong bản đóng sẵn thì không coi là đã cài; bản user thiếu tệp không che bản đóng sẵn', () => {
    const userDir = mkTmp('ng-whisper-user-')
    const bundledDir = mkTmp('ng-whisper-bundle-')
    const incomplete = { ...SMALL_FILES }
    delete incomplete['config.json']
    writeFiles(join(bundledDir, 'small'), incomplete)
    const mgr = new WhisperModelManager({ userModelsDir: userDir, bundledModelsDir: bundledDir, catalog: [pinnedSmall()] })
    expect(mgr.list()[0]).toMatchObject({ bundled: false, installed: false, path: null })

    writeFiles(join(bundledDir, 'small'), SMALL_FILES)
    writeFiles(join(userDir, 'small'), SMALL_FILES)
    rmSync(join(userDir, 'small', 'tokenizer.json'))
    expect(mgr.list()[0]).toMatchObject({ bundled: true, installed: true, path: join(bundledDir, 'small') })
  })

  it('sai hash một tệp thì từ chối: bản đóng sẵn không được nhận; tải về sai hash bị xoá và ném checksum_mismatch', async () => {
    const userDir = mkTmp('ng-whisper-user-')
    const bundledDir = mkTmp('ng-whisper-bundle-')
    writeFiles(join(bundledDir, 'small'), { ...SMALL_FILES, 'model.bin': Buffer.from('tampered-weights') })
    const mgr = new WhisperModelManager({ userModelsDir: userDir, bundledModelsDir: bundledDir, catalog: [pinnedSmall()] })
    expect(mgr.list()[0]).toMatchObject({ bundled: false, installed: false, path: null })

    // Download sai hash ở tệp nhỏ (config.json): phải xoá cả thư mục tạm, không để lại model dở.
    const badFetch = fakeModelFetch(SMALL_FILES, { 'config.json': Buffer.from('{"tampered":true}') })
    const dl = new WhisperModelManager({ userModelsDir: userDir, fetchImpl: asFetch(badFetch), catalog: [pinnedSmall()] })
    await expect(dl.download('small')).rejects.toMatchObject({ code: 'checksum_mismatch' })
    expect(existsSync(join(userDir, 'small'))).toBe(false)
    expect(readdirSync(userDir).filter((name) => name.startsWith('.tmp-'))).toEqual([])
  })

  it('model chưa ghim: sai hash model.bin theo con trỏ LFS cũng bị từ chối', async () => {
    const userDir = mkTmp('ng-whisper-user-')
    const files = { ...SMALL_FILES }
    const catalog: WhisperCatalogEntry[] = [{
      name: 'medium', sizeMb: 1500, isDefault: false,
      downloadUrl: 'https://huggingface.co/Systran/faster-whisper-medium/resolve/main/model.bin',
      lfsPointerUrl: 'https://huggingface.co/Systran/faster-whisper-medium/raw/main/model.bin',
      sha256: ''
    }]
    const dl = new WhisperModelManager({
      userModelsDir: userDir, catalog,
      fetchImpl: asFetch(fakeModelFetch(files, { 'model.bin': Buffer.from('sai-model-weights') }))
    })
    await expect(dl.download('medium')).rejects.toMatchObject({ code: 'checksum_mismatch' })
    expect(existsSync(join(userDir, 'medium'))).toBe(false)
  })
})

describe('whisper-models: tải theo yêu cầu đủ bộ tệp', () => {
  it('small đã ghim: tải đủ 4 tệp, kiểm hash từng tệp, ghi manifest rồi mới kích hoạt', async () => {
    const userDir = mkTmp('ng-whisper-dl-')
    const fetchImpl = fakeModelFetch(SMALL_FILES)
    const mgr = new WhisperModelManager({ userModelsDir: userDir, catalog: [pinnedSmall()], fetchImpl: asFetch(fetchImpl) })
    const info = await mgr.download('small')
    expect(info).toMatchObject({ installed: true, bundled: false, path: join(userDir, 'small'), sha256: sha(SMALL_FILES['model.bin']) })
    for (const name of Object.keys(SMALL_FILES)) {
      expect(readFileSync(join(userDir, 'small', name)), name).toEqual(SMALL_FILES[name])
    }
    expect(JSON.parse(readFileSync(join(userDir, 'small', 'manifest.json'), 'utf8')).sha256).toBe(sha(SMALL_FILES['model.bin']))
    // Đã cài rồi thì gọi lại không tải mạng nữa.
    const before = fetchImpl.mock.calls.length
    await mgr.download('small')
    expect(fetchImpl.mock.calls.length).toBe(before)
  })

  it('model chưa ghim (medium): tra LFS cho model.bin rồi tải đủ model.bin/config/tokenizer/vocabulary.txt', async () => {
    const userDir = mkTmp('ng-whisper-dl-')
    const fetchImpl = fakeModelFetch(SMALL_FILES)
    const catalog: WhisperCatalogEntry[] = [{
      name: 'medium', sizeMb: 1500, isDefault: false,
      downloadUrl: 'https://huggingface.co/Systran/faster-whisper-medium/resolve/main/model.bin',
      lfsPointerUrl: 'https://huggingface.co/Systran/faster-whisper-medium/raw/main/model.bin',
      sha256: ''
    }]
    const mgr = new WhisperModelManager({ userModelsDir: userDir, catalog, fetchImpl: asFetch(fetchImpl) })
    const info = await mgr.download('medium')
    expect(info.installed).toBe(true)
    for (const name of ['model.bin', 'config.json', 'tokenizer.json', 'vocabulary.txt']) {
      expect(readFileSync(join(userDir, 'medium', name)), name).toEqual(SMALL_FILES[name])
    }
    expect(fetchImpl.mock.calls.map(([url]) => new URL(url).pathname.split('/').pop())).toEqual(
      expect.arrayContaining(['model.bin', 'config.json', 'tokenizer.json', 'vocabulary.txt'])
    )
  })

  it('large-v3 tải vocabulary.json thay vocabulary.txt', async () => {
    const userDir = mkTmp('ng-whisper-dl-')
    const files: Record<string, Buffer> = { ...SMALL_FILES, 'vocabulary.json': Buffer.from('["hello"]') }
    delete files['vocabulary.txt']
    const catalog: WhisperCatalogEntry[] = [{
      name: 'large-v3', sizeMb: 3000, isDefault: false,
      downloadUrl: 'https://huggingface.co/Systran/faster-whisper-large-v3/resolve/main/model.bin',
      lfsPointerUrl: 'https://huggingface.co/Systran/faster-whisper-large-v3/raw/main/model.bin',
      sha256: '', vocabularyFile: 'vocabulary.json'
    }]
    const mgr = new WhisperModelManager({ userModelsDir: userDir, catalog, fetchImpl: asFetch(fakeModelFetch(files)) })
    const info = await mgr.download('large-v3')
    expect(info.installed).toBe(true)
    expect(existsSync(join(userDir, 'large-v3', 'vocabulary.json'))).toBe(true)
    expect(existsSync(join(userDir, 'large-v3', 'vocabulary.txt'))).toBe(false)
    expect(missingWhisperModelFiles(join(userDir, 'large-v3'))).toEqual([])
  })

  it('thiếu tệp sau khi tải (server trả tệp rỗng) thì không kích hoạt model', async () => {
    const userDir = mkTmp('ng-whisper-dl-')
    const fetchImpl = fakeModelFetch(SMALL_FILES, { 'tokenizer.json': Buffer.alloc(0) })
    const mgr = new WhisperModelManager({ userModelsDir: userDir, catalog: [pinnedSmall()], fetchImpl: asFetch(fetchImpl) })
    await expect(mgr.download('small')).rejects.toMatchObject({ code: 'checksum_mismatch' })
    expect(existsSync(join(userDir, 'small'))).toBe(false)
  })

  it('P0-01: listAsync xác minh hash streaming bất đồng bộ và download gộp yêu cầu trùng (single-flight)', async () => {
    const userDir = mkTmp('ng-whisper-sf-')
    const fetchImpl = fakeModelFetch(SMALL_FILES)
    const mgr = new WhisperModelManager({ userModelsDir: userDir, catalog: [pinnedSmall()], fetchImpl: asFetch(fetchImpl) })
    const [a, b] = await Promise.all([mgr.download('small'), mgr.download('small')])
    expect(a.installed).toBe(true)
    expect(b.installed).toBe(true)
    expect(fetchImpl.mock.calls.length).toBe(4)

    const listed = await mgr.listAsync()
    expect(listed[0]).toMatchObject({ name: 'small', installed: true, path: join(userDir, 'small'), sha256: sha(SMALL_FILES['model.bin']) })
  })
})
