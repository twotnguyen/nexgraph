import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertPackagedWhisperModel, packagedWhisperModelDir, type WhisperSmallConfig } from '../scripts/whisper-model.mjs'

const dirs: string[] = []
const mkTmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex')
const FILES: Record<string, Buffer> = {
  'model.bin': Buffer.from('fake-small-weights'),
  'config.json': Buffer.from('{"model_type":"whisper"}'),
  'tokenizer.json': Buffer.from('{"tokenizer":"fake"}'),
  'vocabulary.txt': Buffer.from('hello\n')
}
const CONFIG: WhisperSmallConfig = {
  model: 'small',
  source: 'https://huggingface.co/Systran/faster-whisper-small',
  revision: 'test',
  license: 'MIT',
  files: Object.fromEntries(Object.entries(FILES).map(([name, data]) => [
    name, { url: `https://example.test/${name}`, sha256: sha(data), bytes: data.length }
  ]))
}

function installModel(appDir: string, platform: NodeJS.Platform, files: Record<string, Buffer> = FILES): string {
  const dir = packagedWhisperModelDir(appDir, platform, 'small')
  mkdirSync(dir, { recursive: true })
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data)
  return dir
}

describe('check-installer: model Whisper trong app đã đóng gói (H1)', () => {
  it('đường dẫn đúng cấu trúc extraResources cho macOS/Windows', () => {
    expect(packagedWhisperModelDir('/x/NexGraph.app', 'darwin')).toBe(
      posix.join('/x/NexGraph.app', 'Contents', 'Resources', 'models', 'whisper', 'small')
    )
    expect(packagedWhisperModelDir('C:\\x\\win-unpacked', 'win32')).toBe(
      win32.join('C:\\x\\win-unpacked', 'resources', 'models', 'whisper', 'small')
    )
  })

  it('đủ models/whisper/small/* đúng sha256 → qua và in tổng dung lượng', async () => {
    const appDir = mkTmp('ng-whisper-app-')
    installModel(appDir, 'darwin')
    const lines: string[] = []
    await expect(assertPackagedWhisperModel({ appDir, platform: 'darwin', config: CONFIG, log: (l) => lines.push(l) }))
      .resolves.toContain(posix.join('Contents', 'Resources', 'models', 'whisper', 'small'))
    expect(lines.join('\n')).toMatch(/Model Whisper small trong gói: 4 tệp/)
  })

  it('thiếu một tệp hoặc sai hash → ném lỗi nêu tệp và hướng dẫn fetch', async () => {
    const appDir = mkTmp('ng-whisper-app-')
    const dir = installModel(appDir, 'darwin')
    rmSync(join(dir, 'vocabulary.txt'))
    await expect(assertPackagedWhisperModel({ appDir, platform: 'darwin', config: CONFIG, log: () => {} }))
      .rejects.toThrow(/thiếu hoặc sai model Whisper small.*vocabulary\.txt \(thiếu\)/s)

    installModel(appDir, 'darwin', { ...FILES, 'model.bin': Buffer.from('tampered') })
    await expect(assertPackagedWhisperModel({ appDir, platform: 'darwin', config: CONFIG, log: () => {} }))
      .rejects.toThrow(/model\.bin \(sai kích thước\)/)
  })

  it('không có thư mục model → fail rõ (chưa chạy fetch trước khi package)', async () => {
    const appDir = mkTmp('ng-whisper-app-')
    await expect(assertPackagedWhisperModel({ appDir, platform: 'win32', config: CONFIG, log: () => {} }))
      .rejects.toThrow(/thiếu hoặc sai model Whisper small.*Chạy fetch-whisper-model\.mjs/s)
  })
})
