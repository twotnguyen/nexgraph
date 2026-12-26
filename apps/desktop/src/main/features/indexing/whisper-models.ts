import { createHash, randomUUID } from 'node:crypto'
import { closeSync, createReadStream, createWriteStream, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { stat as statAsync } from 'node:fs/promises'
import { join } from 'node:path'
import type { WhisperModelInfo, WhisperModelName } from '@nexgraph/contracts/graph-types'
import whisperSmall from '../../../../whisper-small.json'
import { UserError } from '../../platform/user-error'

export interface WhisperModelFile {
  /** SHA-256 (64 ký tự hex) của tệp. */
  sha256: string
  /** Kích thước kỳ vọng (byte) nếu đã ghim; so trước để tránh băm tệp hỏng. */
  bytes?: number
}

export interface WhisperCatalogEntry {
  name: WhisperModelName
  sizeMb: number
  isDefault: boolean
  /** URL tải tệp trọng số CTranslate2 INT8 (`model.bin`) trên HuggingFace (HTTPS). */
  downloadUrl: string
  /** URL con trỏ Git LFS (chứa `oid sha256:<64-hex>`) dùng khi chưa ghim cứng SHA-256 cục bộ. */
  lfsPointerUrl?: string
  /** SHA-256 kỳ vọng của `model.bin` (64 ký tự hex) nếu ghim cứng; rỗng thì tra từ `lfsPointerUrl`. */
  sha256: string
  /** Bộ tệp đã ghim SHA-256 (vd. `small`): kiểm đủ tệp và từng hash khi nhận/tải. */
  files?: Readonly<Record<string, WhisperModelFile>>
  /** Tệp từ vựng của model (mặc định `vocabulary.txt`; `large-v3` dùng `vocabulary.json`). */
  vocabularyFile?: 'vocabulary.txt' | 'vocabulary.json'
}

export const WHISPER_MODEL_NAMES: readonly WhisperModelName[] = ['tiny', 'base', 'small', 'medium', 'large-v3'] as const

/** faster-whisper nạp model cục bộ cần đủ các tệp này (và một trong hai tệp từ vựng). */
export const REQUIRED_WHISPER_FILES = ['model.bin', 'config.json', 'tokenizer.json'] as const
export const WHISPER_VOCAB_FILES = ['vocabulary.txt', 'vocabulary.json'] as const

const HF_BASE = 'https://huggingface.co/Systran'

export const DEFAULT_WHISPER_CATALOG: readonly WhisperCatalogEntry[] = Object.freeze([
  {
    name: 'tiny',
    sizeMb: 75,
    isDefault: false,
    downloadUrl: `${HF_BASE}/faster-whisper-tiny/resolve/main/model.bin`,
    lfsPointerUrl: `${HF_BASE}/faster-whisper-tiny/raw/main/model.bin`,
    sha256: ''
  },
  {
    name: 'base',
    sizeMb: 145,
    isDefault: false,
    downloadUrl: `${HF_BASE}/faster-whisper-base/resolve/main/model.bin`,
    lfsPointerUrl: `${HF_BASE}/faster-whisper-base/raw/main/model.bin`,
    sha256: ''
  },
  {
    name: 'small',
    sizeMb: 465,
    isDefault: true,
    // URL trỏ đúng revision đã ghim trong whisper-small.json (không phải nhánh main đang trôi).
    downloadUrl: whisperSmall.files['model.bin'].url,
    lfsPointerUrl: `${HF_BASE}/faster-whisper-small/raw/main/model.bin`,
    sha256: whisperSmall.files['model.bin'].sha256,
    files: whisperSmall.files
  },
  {
    name: 'medium',
    sizeMb: 1500,
    isDefault: false,
    downloadUrl: `${HF_BASE}/faster-whisper-medium/resolve/main/model.bin`,
    lfsPointerUrl: `${HF_BASE}/faster-whisper-medium/raw/main/model.bin`,
    sha256: ''
  },
  {
    name: 'large-v3',
    sizeMb: 3000,
    isDefault: false,
    downloadUrl: `${HF_BASE}/faster-whisper-large-v3/resolve/main/model.bin`,
    lfsPointerUrl: `${HF_BASE}/faster-whisper-large-v3/raw/main/model.bin`,
    sha256: '',
    vocabularyFile: 'vocabulary.json'
  }
])

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'huggingface.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co',
  'cdn-lfs-eu-1.huggingface.co',
  'hf.co'
])

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const LFS_OID_RE = /^oid\s+sha256:([0-9a-f]{64})$/m

/** Kiểm tra tên model hợp lệ (ngăn path traversal như `../evil`). */
export function isWhisperModelName(value: unknown): value is WhisperModelName {
  return typeof value === 'string' && (WHISPER_MODEL_NAMES as readonly string[]).includes(value)
}

/** Kiểm URL tải model chỉ dùng HTTPS và thuộc danh sách host tin cậy. */
export function assertTrustedModelUrl(rawUrl: string, allowedHosts: ReadonlySet<string> = ALLOWED_DOWNLOAD_HOSTS): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new UserError('bad_url', 'URL tải model Whisper không hợp lệ.')
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new UserError('bad_url', 'Chỉ cho phép tải model Whisper qua HTTPS an toàn.')
  }
  const host = url.hostname.toLowerCase()
  const ok = [...allowedHosts].some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
  if (!ok) {
    throw new UserError('bad_url', `Tên miền tải model không nằm trong danh sách tin cậy: ${host}`)
  }
  return url
}

/** Trích SHA-256 64 ký tự hex từ con trỏ Git LFS (`oid sha256:<hex>`). */
export function parseLfsSha256(pointerText: string): string | null {
  const match = LFS_OID_RE.exec(pointerText)
  return match ? match[1].toLowerCase() : null
}

function isNonEmptyFile(path: string): boolean {
  try {
    const stat = statSync(path)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

/** Liệt kê tệp còn thiếu để faster-whisper nạp được model (rỗng = đủ bộ). */
export function missingWhisperModelFiles(dir: string): string[] {
  const missing: string[] = REQUIRED_WHISPER_FILES.filter((name) => !isNonEmptyFile(join(dir, name)))
  if (!WHISPER_VOCAB_FILES.some((name) => isNonEmptyFile(join(dir, name)))) missing.push(WHISPER_VOCAB_FILES.join('|'))
  return missing
}

const SHA256_CACHE_MAX = 64
const sha256StatCache = new Map<string, { size: number; mtimeMs: number; digest: string }>()

function getCachedSha256(path: string, size: number, mtimeMs: number): string | null {
  const hit = sha256StatCache.get(path)
  if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit.digest
  return null
}

function setCachedSha256(path: string, size: number, mtimeMs: number, digest: string): void {
  if (sha256StatCache.size >= SHA256_CACHE_MAX && !sha256StatCache.has(path)) {
    const oldest = sha256StatCache.keys().next().value
    if (oldest !== undefined) sha256StatCache.delete(oldest)
  }
  sha256StatCache.set(path, { size, mtimeMs, digest })
}

/** Băm đồng bộ theo khối (có cache theo size+mtime) cho caller đồng bộ/unit test. */
function sha256FileSync(path: string, size?: number, mtimeMs?: number): string {
  if (size !== undefined && mtimeMs !== undefined) {
    const cached = getCachedSha256(path, size, mtimeMs)
    if (cached) return cached
  }
  const fd = openSync(path, 'r')
  try {
    const hash = createHash('sha256')
    const buf = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const read = readSync(fd, buf, 0, buf.length, null)
      if (read === 0) break
      hash.update(buf.subarray(0, read))
    }
    const digest = hash.digest('hex')
    if (size !== undefined && mtimeMs !== undefined) setCachedSha256(path, size, mtimeMs, digest)
    return digest
  } finally {
    closeSync(fd)
  }
}

/** Băm bất đồng bộ theo luồng (có cache theo size+mtime) — không bao giờ chặn event loop Electron main. */
async function sha256FileAsync(path: string, size: number, mtimeMs: number): Promise<string> {
  const cached = getCachedSha256(path, size, mtimeMs)
  if (cached) return cached
  const digest = await new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path, { highWaterMark: 1024 * 1024 })
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
  setCachedSha256(path, size, mtimeMs, digest)
  return digest
}

function isWhisperModelReady(dir: string, files?: Readonly<Record<string, WhisperModelFile>>): boolean {
  if (missingWhisperModelFiles(dir).length > 0) return false
  if (!files) return true
  for (const [name, expected] of Object.entries(files)) {
    try {
      const filePath = join(dir, name)
      const stat = statSync(filePath)
      if (!stat.isFile() || stat.size === 0) return false
      if (expected.bytes !== undefined && stat.size !== expected.bytes) return false
      if (sha256FileSync(filePath, stat.size, stat.mtimeMs) !== expected.sha256.toLowerCase()) return false
    } catch {
      return false
    }
  }
  return true
}

async function isWhisperModelReadyAsync(dir: string, files?: Readonly<Record<string, WhisperModelFile>>): Promise<boolean> {
  if (missingWhisperModelFiles(dir).length > 0) return false
  if (!files) return true
  for (const [name, expected] of Object.entries(files)) {
    try {
      const filePath = join(dir, name)
      const stat = await statAsync(filePath)
      if (!stat.isFile() || stat.size === 0) return false
      if (expected.bytes !== undefined && stat.size !== expected.bytes) return false
      if ((await sha256FileAsync(filePath, stat.size, stat.mtimeMs)) !== expected.sha256.toLowerCase()) return false
    } catch {
      return false
    }
  }
  return true
}

function readRecordedSha256(dir: string): string {
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { sha256?: unknown }
    if (typeof raw.sha256 === 'string' && SHA256_HEX_RE.test(raw.sha256.toLowerCase())) {
      return raw.sha256.toLowerCase()
    }
  } catch { /* không có manifest */ }
  return ''
}

export interface WhisperModelManagerOptions {
  /** Thư mục lưu model tải On-Demand: mặc định `<userData>/models/whisper`. */
  userModelsDir: string
  /** Thư mục chứa model đóng gói sẵn (`small` INT8): `<resourcesPath>/models/whisper`. */
  bundledModelsDir?: string
  catalog?: readonly WhisperCatalogEntry[]
  fetchImpl?: typeof fetch
  allowedHosts?: ReadonlySet<string>
  maxBytes?: number
}

const DEFAULT_MAX_MODEL_BYTES = 4 * 1024 * 1024 * 1024 // 4 GiB trần an toàn

/** Ghi response vào `dest` và băm trong lúc ghi; sai hash thì xoá sạch tệp dở/tệp đích và ném lỗi. */
async function saveResponseToFile(response: Response, dest: string, maxBytes: number, modelName: string): Promise<string> {
  const hash = createHash('sha256')
  let totalBytes = 0
  if (response.body) {
    const reader = response.body.getReader()
    const out = createWriteStream(dest)
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        totalBytes += value.byteLength
        if (totalBytes > maxBytes) {
          throw new UserError('too_large', `Model Whisper ${modelName} vượt quá giới hạn dung lượng cho phép.`)
        }
        hash.update(value)
        if (!out.write(value)) {
          await new Promise<void>((resolve, reject) => {
            out.once('drain', resolve)
            out.once('error', reject)
          })
        }
      }
      await new Promise<void>((resolve, reject) => {
        out.end(() => resolve())
        out.once('error', reject)
      })
    } catch (err) {
      out.destroy()
      throw err
    }
  } else {
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new UserError('too_large', `Model Whisper ${modelName} vượt quá giới hạn dung lượng cho phép.`)
    }
    hash.update(buf)
    writeFileSync(dest, buf)
  }
  return hash.digest('hex').toLowerCase()
}

/**
 * Quản lý model Whisper (1D): giữ `small` INT8 mặc định đóng gói sẵn, hỗ trợ chọn `tiny`/`base`,
 * và tải On-Demand (`medium`/`large-v3` hoặc model chưa có) vào `<userData>/models/whisper/<name>/`
 * với kiểm tra toàn vẹn đủ bộ tệp + SHA-256 trước khi kích hoạt. Model người dùng tải thắng bản đóng sẵn.
 */
export class WhisperModelManager {
  private readonly catalog: readonly WhisperCatalogEntry[]
  private readonly fetchImpl: typeof fetch
  private readonly allowedHosts: ReadonlySet<string>
  private readonly maxBytes: number
  private readonly inFlightDownloads = new Map<WhisperModelName, Promise<WhisperModelInfo>>()

  constructor(private readonly opts: WhisperModelManagerOptions) {
    this.catalog = opts.catalog ?? DEFAULT_WHISPER_CATALOG
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.allowedHosts = opts.allowedHosts ?? ALLOWED_DOWNLOAD_HOSTS
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_MODEL_BYTES
  }

  list(): WhisperModelInfo[] {
    return this.catalog.map((entry) => this.inspect(entry))
  }

  async listAsync(): Promise<WhisperModelInfo[]> {
    return Promise.all(this.catalog.map((entry) => this.inspectAsync(entry)))
  }

  private async inspectAsync(entry: WhisperCatalogEntry): Promise<WhisperModelInfo> {
    const bundledDir = this.opts.bundledModelsDir ? join(this.opts.bundledModelsDir, entry.name) : null
    const isBundled = bundledDir !== null && (await isWhisperModelReadyAsync(bundledDir, entry.files))
    const userDir = join(this.opts.userModelsDir, entry.name)
    const isUserInstalled = await isWhisperModelReadyAsync(userDir, entry.files)
    const activeDir = isUserInstalled ? userDir : isBundled ? bundledDir : null
    const sha256 = (activeDir ? readRecordedSha256(activeDir) : '') || entry.sha256
    return {
      name: entry.name,
      sizeMb: entry.sizeMb,
      bundled: isBundled,
      installed: isBundled || isUserInstalled,
      isDefault: entry.isDefault,
      path: activeDir,
      sha256,
      downloadable: true
    }
  }

  private inspect(entry: WhisperCatalogEntry): WhisperModelInfo {
    const bundledDir = this.opts.bundledModelsDir ? join(this.opts.bundledModelsDir, entry.name) : null
    const isBundled = bundledDir !== null && isWhisperModelReady(bundledDir, entry.files)
    const userDir = join(this.opts.userModelsDir, entry.name)
    const isUserInstalled = isWhisperModelReady(userDir, entry.files)
    const activeDir = isUserInstalled ? userDir : isBundled ? bundledDir : null
    const sha256 = (activeDir ? readRecordedSha256(activeDir) : '') || entry.sha256
    return {
      name: entry.name,
      sizeMb: entry.sizeMb,
      bundled: isBundled,
      installed: isBundled || isUserInstalled,
      isDefault: entry.isDefault,
      path: activeDir,
      sha256,
      downloadable: true
    }
  }

  private async resolveExpectedSha256(entry: WhisperCatalogEntry, signal?: AbortSignal): Promise<string> {
    if (entry.sha256 && SHA256_HEX_RE.test(entry.sha256.toLowerCase())) {
      return entry.sha256.toLowerCase()
    }
    if (!entry.lfsPointerUrl) {
      throw new UserError('checksum_missing', `Thiếu mã kiểm SHA-256 cho model Whisper ${entry.name}.`)
    }
    const pointerUrl = assertTrustedModelUrl(entry.lfsPointerUrl, this.allowedHosts)
    const res = await this.fetchTrustedStream(pointerUrl.href, signal)
    const text = (await res.text()).slice(0, 4096)
    const digest = parseLfsSha256(text)
    if (!digest) {
      throw new UserError('checksum_missing', `Không đọc được SHA-256 hợp lệ từ con trỏ LFS của model ${entry.name}.`)
    }
    return digest
  }

  /** Theo dõi tối đa 3 bước redirect, kiểm tra host tin cậy trên từng bước trước khi nhận dữ liệu. */
  private async fetchTrustedStream(rawUrl: string, signal?: AbortSignal): Promise<Response> {
    let current = assertTrustedModelUrl(rawUrl, this.allowedHosts).href
    for (let hops = 0; hops < 4; hops++) {
      const res = await this.fetchImpl(current, { method: 'GET', redirect: 'manual', signal })
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        if (!location) throw new UserError('download_failed', 'Máy chủ chuyển hướng thiếu đích Location.')
        const nextUrl = new URL(location, current).href
        current = assertTrustedModelUrl(nextUrl, this.allowedHosts).href
        continue
      }
      if (!res.ok) {
        throw new UserError('download_failed', `Tải model Whisper thất bại (HTTP ${res.status}).`)
      }
      return res
    }
    throw new UserError('download_failed', 'Quá nhiều lần chuyển hướng khi tải model Whisper.')
  }

  async download(name: WhisperModelName, signal?: AbortSignal): Promise<WhisperModelInfo> {
    if (!isWhisperModelName(name)) {
      throw new UserError('bad_param', `Model Whisper không hợp lệ: ${String(name)}`)
    }
    const entry = this.catalog.find((item) => item.name === name)
    if (!entry) {
      throw new UserError('bad_param', `Không tìm thấy cấu hình cho model Whisper: ${name}`)
    }
    const existingFlight = this.inFlightDownloads.get(name)
    if (existingFlight) return existingFlight
    const task = this.downloadSingleFlight(entry, name, signal).finally(() => {
      if (this.inFlightDownloads.get(name) === task) this.inFlightDownloads.delete(name)
    })
    this.inFlightDownloads.set(name, task)
    return task
  }

  private async downloadSingleFlight(entry: WhisperCatalogEntry, name: WhisperModelName, signal?: AbortSignal): Promise<WhisperModelInfo> {
    const existing = await this.inspectAsync(entry)
    if (existing.installed) return existing

    // Model đã ghim đủ bộ tệp thì kiểm hash cả bộ; model chưa ghim thì lấy SHA model.bin từ con trỏ LFS.
    const pinned = entry.files && Object.keys(entry.files).length > 0 ? entry.files : null
    const expectedShas: Record<string, string> = {}
    let fileNames: string[]
    if (pinned) {
      for (const [file, meta] of Object.entries(pinned)) expectedShas[file] = meta.sha256.toLowerCase()
      fileNames = Object.keys(pinned)
    } else {
      expectedShas['model.bin'] = await this.resolveExpectedSha256(entry, signal)
      fileNames = [...REQUIRED_WHISPER_FILES, entry.vocabularyFile ?? 'vocabulary.txt']
    }

    mkdirSync(this.opts.userModelsDir, { recursive: true })
    const tmpDir = join(this.opts.userModelsDir, `.tmp-${name}-${randomUUID()}`)
    const finalDir = join(this.opts.userModelsDir, name)
    mkdirSync(tmpDir, { recursive: true })

    try {
      for (const file of fileNames) {
        const fileUrl = new URL(file, entry.downloadUrl).href
        const response = await this.fetchTrustedStream(fileUrl, signal)
        const actualSha256 = await saveResponseToFile(response, join(tmpDir, file), this.maxBytes, name)
        const expected = expectedShas[file]
        if (expected && actualSha256 !== expected) {
          throw new UserError(
            'checksum_mismatch',
            `Mã kiểm SHA-256 của tệp ${file} (model Whisper ${name}) không khớp (kỳ vọng ${expected.slice(0, 12)}…, nhận ${actualSha256.slice(0, 12)}…). Đã huỷ tệp tải.`
          )
        }
      }

      const missing = missingWhisperModelFiles(tmpDir)
      if (missing.length > 0) {
        throw new UserError('download_failed', `Bộ tệp model Whisper ${name} tải về còn thiếu: ${missing.join(', ')}.`)
      }

      writeFileSync(join(tmpDir, 'manifest.json'), JSON.stringify({
        model: name,
        sha256: expectedShas['model.bin'],
        downloadedAt: Date.now()
      }, null, 2))

      // Windows: đích vừa xoá có thể còn khoá thoáng qua (AV/indexer) nên rename dễ EPERM; thử lại bất đồng bộ không chặn main.
      for (let attempt = 0; ; attempt++) {
        try {
          rmSync(finalDir, { recursive: true, force: true })
          renameSync(tmpDir, finalDir)
          break
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY')) throw err
          await new Promise<void>((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
        }
      }
      return this.inspectAsync(entry)
    } catch (err) {
      rmSync(tmpDir, { recursive: true, force: true })
      throw err
    }
  }
}
