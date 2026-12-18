import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchWhisperModel, loadWhisperSmall, type WhisperSmallConfig } from '../scripts/whisper-model.mjs'

const execFileAsync = promisify(execFile)
const CLI = fileURLToPath(new URL('../scripts/fetch-whisper-model.mjs', import.meta.url))
const dirs: string[] = []
const servers: Server[] = []
const mkTmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex')
const body = (data: Buffer | string): BodyInit =>
  typeof data === 'string' ? data : (new Uint8Array(data) as unknown as BodyInit)
const FILES: Record<string, Buffer> = {
  'model.bin': Buffer.from('fake-small-ct2-weights'),
  'config.json': Buffer.from('{"model_type":"whisper"}'),
  'tokenizer.json': Buffer.from('{"tokenizer":"fake"}'),
  'vocabulary.txt': Buffer.from('hello\nworld\n')
}

function makeConfig(baseUrl: string, files: Record<string, Buffer> = FILES): WhisperSmallConfig {
  return {
    model: 'small',
    source: baseUrl,
    revision: 'test-rev',
    license: 'MIT',
    files: Object.fromEntries(Object.entries(files).map(([name, data]) => [
      name, { url: `${baseUrl}/${name}`, sha256: sha(data), bytes: data.length }
    ]))
  }
}

/** Server HTTP giả trong tiến trình: đếm request theo tên tệp, trả payload hoặc 404. */
async function startServer(payloads: Record<string, Buffer>, override: Record<string, Buffer> = {}) {
  const hits: string[] = []
  const server = createServer((req, res) => {
    const name = new URL(req.url ?? '/', 'http://127.0.0.1').pathname.slice(1)
    hits.push(name)
    const body = override[name] ?? payloads[name]
    if (!body) { res.statusCode = 404; res.end('not found'); return }
    res.setHeader('content-length', String(body.length))
    res.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const port = (server.address() as AddressInfo).port
  return { baseUrl: `http://127.0.0.1:${port}`, hits }
}

describe('fetch-whisper-model: tải, kiểm hash và idempotent (module)', () => {
  it('đúng hash: tải đủ 4 tệp; chạy lại không tải mạng và không ghi lại tệp', async () => {
    const out = mkTmp('ng-whisper-fetch-')
    const config = makeConfig('http://127.0.0.1:1')
    const fetchImpl = vi.fn(async (url: string) => {
      const name = new URL(url).pathname.split('/').pop() ?? ''
      return new Response(body(FILES[name]), { status: 200 })
    })
    const first = await fetchWhisperModel({ config, out, fetchImpl: fetchImpl as unknown as typeof fetch, log: () => {} })
    expect(first).toMatchObject({ status: 'fetched', dest: join(out, 'small'), fetched: 4 })
    for (const [name, data] of Object.entries(FILES)) {
      expect(readFileSync(join(out, 'small', name)), name).toEqual(data)
    }
    const mtimes = Object.keys(FILES).map((name) => statSync(join(out, 'small', name)).mtimeMs)
    const calls = fetchImpl.mock.calls.length
    const second = await fetchWhisperModel({ config, out, fetchImpl: fetchImpl as unknown as typeof fetch, log: () => {} })
    expect(second).toMatchObject({ status: 'current', fetched: 0 })
    expect(fetchImpl.mock.calls.length).toBe(calls)
    expect(Object.keys(FILES).map((name) => statSync(join(out, 'small', name)).mtimeMs)).toEqual(mtimes)
  })

  it('sai hash: xoá tệp tải dở và ném lỗi; tệp cũ sai hash bị thay bằng bản đúng', async () => {
    const out = mkTmp('ng-whisper-fetch-bad-')
    const config = makeConfig('http://127.0.0.1:1')
    const badFetch = vi.fn(async (url: string) => {
      const name = new URL(url).pathname.split('/').pop() ?? ''
      return new Response(body(name === 'model.bin' ? Buffer.from('corrupted-weights') : FILES[name]), { status: 200 })
    })
    await expect(fetchWhisperModel({ config, out, fetchImpl: badFetch as unknown as typeof fetch, log: () => {} })).rejects.toThrow(/Sai sha256 của model.bin/)
    expect(existsSync(join(out, 'small', 'model.bin'))).toBe(false)
    expect(readdirSync(join(out, 'small')).filter((name) => name.includes('.part-'))).toEqual([])

    // Tệp cũ hỏng (không đúng sha) bị xoá rồi tải lại bản đúng; các tệp đúng còn lại được giữ nguyên.
    for (const [name, data] of Object.entries(FILES)) writeFileSync(join(out, 'small', name), data)
    writeFileSync(join(out, 'small', 'model.bin'), 'stale-corrupt')
    const goodFetch = vi.fn(async (url: string) => {
      const name = new URL(url).pathname.split('/').pop() ?? ''
      return new Response(body(FILES[name]), { status: 200 })
    })
    const result = await fetchWhisperModel({ config, out, fetchImpl: goodFetch as unknown as typeof fetch, log: () => {} })
    expect(result).toMatchObject({ status: 'fetched', fetched: 1 })
    expect(readFileSync(join(out, 'small', 'model.bin'))).toEqual(FILES['model.bin'])
  })
})

describe('fetch-whisper-model: CLI thật với HTTP server giả (exit code, idempotent)', () => {
  it('đúng hash → exit 0; chạy lại → exit 0 và không gửi request lại', async () => {
    const out = mkTmp('ng-whisper-cli-')
    const { baseUrl, hits } = await startServer(FILES)
    const configPath = join(out, 'config.json')
    writeFileSync(configPath, JSON.stringify(makeConfig(baseUrl)))
    const args = [CLI, '--config', configPath, '--out', join(out, 'build')]
    const first = await execFileAsync(process.execPath, args, { encoding: 'utf8' })
    expect(first.stdout).toMatch(/Model Whisper small sẵn sàng/)
    expect(hits.sort()).toEqual(Object.keys(FILES).sort())
    const mtimes = Object.keys(FILES).map((name) => statSync(join(out, 'build', 'small', name)).mtimeMs)

    const second = await execFileAsync(process.execPath, args, { encoding: 'utf8' })
    expect(second.stdout).toMatch(/đã có và đúng sha256/i)
    expect(hits.length).toBe(4)
    expect(Object.keys(FILES).map((name) => statSync(join(out, 'build', 'small', name)).mtimeMs)).toEqual(mtimes)
  })

  it('sai hash → exit khác 0, tệp sai bị xoá, stderr nêu tên tệp', async () => {
    const out = mkTmp('ng-whisper-cli-bad-')
    const { baseUrl } = await startServer(FILES, { 'tokenizer.json': Buffer.from('corrupted-tokenizer') })
    const configPath = join(out, 'config.json')
    writeFileSync(configPath, JSON.stringify(makeConfig(baseUrl)))
    const result = await execFileAsync(process.execPath, [CLI, '--config', configPath, '--out', join(out, 'build')], { encoding: 'utf8' })
      .then(() => ({ status: 0, stderr: '' }), (error: { code?: number; stderr?: string }) => ({ status: error.code, stderr: error.stderr ?? '' }))
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/fetch-whisper-model:.*Sai sha256 của tokenizer\.json/)
    expect(existsSync(join(out, 'build', 'small', 'tokenizer.json'))).toBe(false)
    expect(readdirSync(join(out, 'build', 'small')).filter((name) => name.includes('.part-'))).toEqual([])
  })
})

describe('whisper-small.json: tệp ghim thật', () => {
  it('đọc được, đủ 4 tệp model small với sha256 64 hex', () => {
    const config = loadWhisperSmall()
    expect(config.model).toBe('small')
    expect(Object.keys(config.files).sort()).toEqual(['config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt'])
    for (const [name, file] of Object.entries(config.files)) {
      expect(file.sha256, name).toMatch(/^[0-9a-f]{64}$/)
      expect(file.bytes, name).toBeGreaterThan(0)
      expect(file.url, name).toMatch(/^https:\/\/huggingface\.co\/Systran\/faster-whisper-small\//)
    }
  })
})
