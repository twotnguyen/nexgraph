import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { WhisperModelInfo, WhisperModelName } from '@nexgraph/contracts/graph-types'
import { UserError } from '../../platform/user-error'

export interface WhisperCatalogEntry {
  name: WhisperModelName
  sizeMb: number
  isDefault: boolean
  /** URL tải tệp trọng số CTranslate2 INT8 (`model.bin`) trên HuggingFace (HTTPS). */
  downloadUrl: string
  /** URL con trỏ Git LFS (chứa `oid sha256:<64-hex>`) dùng khi chưa ghim cứng SHA-256 cục bộ. */
  lfsPointerUrl?: string
  /** SHA-256 kỳ vọng (64 ký tự hex) nếu ghim cứng; rỗng thì tra từ `lfsPointerUrl` trên máy chủ gốc. */
  sha256: string
}

export const WHISPER_MODEL_NAMES: readonly WhisperModelName[] = ['tiny', 'base', 'small', 'medium', 'large-v3'] as const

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
    downloadUrl: `${HF_BASE}/faster-whisper-small/resolve/main/model.bin`,
    lfsPointerUrl: `${HF_BASE}/faster-whisper-small/raw/main/model.bin`,
    sha256: ''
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
    sha256: ''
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

function hasModelBinary(dir: string): boolean {
  try {
    const bin = join(dir, 'model.bin')
    return existsSync(bin) && statSync(bin).isFile() && statSync(bin).size > 0
  } catch {
    return false
  }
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

/**
 * Quản lý model Whisper (1D): giữ `small` INT8 mặc định đóng gói sẵn, hỗ trợ chọn `tiny`/`base`,
 * và tải On-Demand (`medium`/`large-v3` hoặc model chưa có) vào `<userData>/models/whisper/<name>/`
 * với kiểm tra toàn vẹn SHA-256 trước khi kích hoạt.
 */
export class WhisperModelManager {
  private readonly catalog: readonly WhisperCatalogEntry[]
  private readonly fetchImpl: typeof fetch
  private readonly allowedHosts: ReadonlySet<string>
  private readonly maxBytes: number

  constructor(private readonly opts: WhisperModelManagerOptions) {
    this.catalog = opts.catalog ?? DEFAULT_WHISPER_CATALOG
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.allowedHosts = opts.allowedHosts ?? ALLOWED_DOWNLOAD_HOSTS
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_MODEL_BYTES
  }

  list(): WhisperModelInfo[] {
    return this.catalog.map((entry) => this.inspect(entry))
  }

  private inspect(entry: WhisperCatalogEntry): WhisperModelInfo {
    const bundledDir = this.opts.bundledModelsDir ? join(this.opts.bundledModelsDir, entry.name) : null
    const isBundled = bundledDir !== null && hasModelBinary(bundledDir)
    const userDir = join(this.opts.userModelsDir, entry.name)
    const isUserInstalled = hasModelBinary(userDir)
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
    const res = await this.fetchImpl(pointerUrl.href, { method: 'GET', redirect: 'error', signal })
    if (!res.ok) {
      throw new UserError('download_failed', `Không lấy được mã kiểm SHA-256 cho model ${entry.name} (HTTP ${res.status}).`)
    }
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
    const existing = this.inspect(entry)
    if (existing.installed) return existing

    const expectedSha256 = await this.resolveExpectedSha256(entry, signal)
    const response = await this.fetchTrustedStream(entry.downloadUrl, signal)

    mkdirSync(this.opts.userModelsDir, { recursive: true })
    const tmpDir = join(this.opts.userModelsDir, `.tmp-${name}-${randomUUID()}`)
    const finalDir = join(this.opts.userModelsDir, name)
    mkdirSync(tmpDir, { recursive: true })
    const tmpBin = join(tmpDir, 'model.bin')

    try {
      const hash = createHash('sha256')
      let totalBytes = 0
      if (response.body) {
        const reader = response.body.getReader()
        const out = createWriteStream(tmpBin)
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value || value.byteLength === 0) continue
            totalBytes += value.byteLength
            if (totalBytes > this.maxBytes) {
              throw new UserError('too_large', `Model Whisper ${name} vượt quá giới hạn dung lượng cho phép.`)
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
        if (buf.byteLength > this.maxBytes) {
          throw new UserError('too_large', `Model Whisper ${name} vượt quá giới hạn dung lượng cho phép.`)
        }
        hash.update(buf)
        writeFileSync(tmpBin, buf)
      }

      const actualSha256 = hash.digest('hex').toLowerCase()
      if (actualSha256 !== expectedSha256) {
        throw new UserError(
          'checksum_mismatch',
          `Mã kiểm SHA-256 của model Whisper ${name} không khớp (kỳ vọng ${expectedSha256.slice(0, 12)}…, nhận ${actualSha256.slice(0, 12)}…). Đã huỷ tệp tải.`
        )
      }

      writeFileSync(join(tmpDir, 'manifest.json'), JSON.stringify({
        model: name,
        sha256: actualSha256,
        downloadedAt: Date.now()
      }, null, 2))

      // Windows: đích vừa xoá có thể còn khoá thoáng qua (AV/indexer) nên rename dễ EPERM; thử lại kèm xoá đích mỗi lượt.
      for (let attempt = 0; ; attempt++) {
        try {
          rmSync(finalDir, { recursive: true, force: true })
          renameSync(tmpDir, finalDir)
          break
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY')) throw err
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1))
        }
      }
      return this.inspect(entry)
    } catch (err) {
      rmSync(tmpDir, { recursive: true, force: true })
      throw err
    }
  }
}
