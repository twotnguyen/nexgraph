// Model Whisper small INT8 đóng kèm bộ cài: đọc tệp ghim (whisper-small.json), tải/kiểm sha256 từng tệp,
// và kiểm model trong app đã đóng gói. Dùng chung cho fetch-whisper-model.mjs và check-installer.mjs.
// Phần thuần (không mạng) để test được; CLI nằm ở fetch-whisper-model.mjs.
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join, posix, win32 } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { resourcesDir } from './license-files.mjs'

export const WHISPER_SMALL_CONFIG = fileURLToPath(new URL('../whisper-small.json', import.meta.url))
/** Hạn chót một lượt tải (model.bin ~484 MB; runner CI tải nhanh, mạng chậm vẫn đủ). */
export const DOWNLOAD_TIMEOUT_MS = 15 * 60_000

/** Đọc tệp ghim SHA-256 của model small. Ném lỗi nếu thiếu trường bắt buộc. */
export function loadWhisperSmall(file = WHISPER_SMALL_CONFIG) {
  const config = JSON.parse(readFileSync(file, 'utf8'))
  if (!config.model || !config.files || !config.files['model.bin']?.sha256) {
    throw new Error(`Tệp ghim Whisper không hợp lệ: ${file}`)
  }
  for (const [name, entry] of Object.entries(config.files)) {
    if (!/^[0-9a-f]{64}$/i.test(entry.sha256 ?? '')) throw new Error(`Sai sha256 của ${name} trong ${file}`)
    if (!entry.url) throw new Error(`Thiếu url của ${name} trong ${file}`)
  }
  return config
}

export async function sha256File(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** Tên tệp thiếu hoặc sai sha256 so với tệp ghim (rỗng = model đầy đủ và khớp). */
export async function missingOrBadWhisperFiles(dir, files) {
  const bad = []
  for (const [name, expected] of Object.entries(files)) {
    const path = join(dir, name)
    try {
      const stat = statSync(path)
      if (!stat.isFile() || stat.size === 0) {
        bad.push(`${name} (thiếu)`); continue
      }
      if (expected.bytes !== undefined && stat.size !== expected.bytes) {
        bad.push(`${name} (sai kích thước)`); continue
      }
      if (await sha256File(path) !== expected.sha256.toLowerCase()) bad.push(`${name} (sai sha256)`)
    } catch {
      bad.push(`${name} (thiếu)`)
    }
  }
  return bad
}

export async function isWhisperModelCurrent(dir, files) {
  return (await missingOrBadWhisperFiles(dir, files)).length === 0
}

/** Thư mục model trong app đã đóng gói (extraResources `models/whisper`). */
export function packagedWhisperModelDir(appDir, platform = process.platform, model = 'small') {
  // Dùng path của nền tảng đích để test trên macOS vẫn so được đường dẫn Windows.
  const path = platform === 'win32' ? win32 : posix
  return path.join(resourcesDir(appDir, platform), 'models', 'whisper', model)
}

/** Chép response vào dest (đồng thời băm sha256), dọn tệp dở khi lỗi. */
async function saveResponse(response, dest, expectedSha256, label) {
  const tmp = `${dest}.part-${randomBytes(4).toString('hex')}`
  const hash = createHash('sha256')
  const hasher = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk)
      cb(null, chunk)
    }
  })
  try {
    if (!response.ok || !response.body) throw new Error(`Tải ${label} thất bại: HTTP ${response.status} ${response.statusText}`)
    await pipeline(Readable.fromWeb(response.body), hasher, createWriteStream(tmp))
    const actual = hash.digest('hex')
    if (actual !== expectedSha256.toLowerCase()) {
      throw new Error(
        `Sai sha256 của ${label}: mong đợi ${expectedSha256}, nhận ${actual}. ` +
        'Tệp tải có thể hỏng hoặc đã bị thay đổi; đã xoá tệp tải và dừng.'
      )
    }
    renameSync(tmp, dest)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* không che lỗi gốc */ }
    try { rmSync(dest, { force: true }) } catch { /* không che lỗi gốc */ }
    throw error
  }
}

/**
 * Tải bộ tệp model small vào `<out>/<model>/`, kiểm sha256 từng tệp.
 * Idempotent: tệp đã có và đúng sha thì bỏ qua; tệp sai/thiếu được tải lại. Sai sha thì xoá và ném lỗi.
 */
export async function fetchWhisperModel({
  config = loadWhisperSmall(),
  out,
  log = console.log,
  fetchImpl = fetch,
  timeoutMs = DOWNLOAD_TIMEOUT_MS
} = {}) {
  if (!out) throw new Error('Thiếu thư mục đích (--out) cho model Whisper.')
  const dest = join(out, config.model)
  mkdirSync(dest, { recursive: true })
  let fetched = 0
  for (const [name, entry] of Object.entries(config.files)) {
    const file = join(dest, name)
    if (existsSync(file)) {
      const current = await isWhisperModelCurrent(dest, { [name]: entry })
      if (current) {
        log(`Đã có và đúng sha256 — bỏ qua: ${file}`)
        continue
      }
      log(`Tệp cũ sai sha256/kích thước — xoá và tải lại: ${file}`)
      rmSync(file, { force: true })
    }
    log(`Tải ${name} (${(entry.bytes / 1e6).toFixed(1)} MB): ${entry.url}`)
    const signal = AbortSignal.timeout(timeoutMs)
    let response
    try {
      response = await fetchImpl(entry.url, { redirect: 'follow', signal })
    } catch (error) {
      if (signal.aborted) throw new Error(`Tải ${name} quá ${timeoutMs / 1000} s — mạng treo hoặc quá chậm.`,
        { cause: error })
      throw error
    }
    await saveResponse(response, file, entry.sha256, name)
    fetched += 1
  }
  log(`Model Whisper ${config.model} sẵn sàng tại ${dest} (${Object.keys(config.files).length} tệp, đúng sha256).`)
  return { status: fetched > 0 ? 'fetched' : 'current', dest, fetched }
}

/** Kiểm model Whisper trong app đã đóng gói (dùng bởi check-installer.mjs như assertPackagedNexRuntime). */
export async function assertPackagedWhisperModel({
  appDir,
  platform = process.platform,
  config = loadWhisperSmall(),
  log = console.log
} = {}) {
  const dir = packagedWhisperModelDir(appDir, platform, config.model)
  const bad = await missingOrBadWhisperFiles(dir, config.files)
  if (bad.length > 0) {
    throw new Error(
      `Bản đóng gói thiếu hoặc sai model Whisper ${config.model} tại ${dir}: ${bad.join(', ')}. ` +
      'Chạy fetch-whisper-model.mjs trước khi package.'
    )
  }
  const bytes = Object.keys(config.files).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0)
  log(`Model Whisper ${config.model} trong gói: ${Object.keys(config.files).length} tệp · ` +
    `${(bytes / 1e6).toFixed(1)} MB · sha256 khớp tệp ghim · ${dir}`)
  return dir
}

