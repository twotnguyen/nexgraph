import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface SecretBox { available(): boolean; encrypt(s: string): string; decrypt(b64: string): string }

export const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code })

export function readJson(file: string): Record<string, unknown> {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'))
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** Ghi temp cùng thư mục rồi rename để không để lại tệp cấu hình bị cụt. */
export function writeJson(file: string, value: Record<string, unknown>): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = join(dirname(file), `.${file.split(/[\\/]/).at(-1)}.${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
    renameSync(tmp, file)
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* tệp tạm chưa kịp tạo */ }
    throw e
  }
}

/**
 * Kho bí mật nhiều khoá: `{ [providerId]: bản mã hoá safeStorage }` trong một tệp 0600.
 * Key không bao giờ ở dạng rõ trên đĩa và không bao giờ về renderer.
 */
export class SecretStore {
  constructor(private readonly file: string, private readonly box: SecretBox) {}

  withFile(file: string): SecretStore {
    return new SecretStore(file, this.box)
  }

  requireAvailable(): void {
    if (!this.box.available()) throw fail('no_keychain', 'Máy này không có kho khoá an toàn')
  }

  /** Dùng cho di trú OAuth: phân biệt tệp vắng, kho khoá vắng và bản mã bị lỗi. */
  readStrict(id: string): string | null {
    this.requireAvailable()
    try {
      const data: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid secret storage')
      const enc = (data as Record<string, unknown>)[id]
      if (enc === undefined) return null
      if (typeof enc !== 'string') throw new Error('invalid ciphertext')
      return this.box.decrypt(enc)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw fail('oauth_storage', 'Không đọc được kho thông tin đăng nhập AI đã mã hoá.')
    }
  }

  get(id: string): string | null {
    const enc = readJson(this.file)[id]
    if (typeof enc !== 'string' || !this.box.available()) return null
    try {
      return this.box.decrypt(enc)
    } catch {
      return null
    }
  }

  set(id: string, key: string): void {
    this.requireAvailable()
    writeJson(this.file, { ...readJson(this.file), [id]: this.box.encrypt(key) })
  }

  /** Di trú một lần: khoá đơn của AiSettingsStore cũ (`key`) đổi tên thành khoá của một provider. */
  migrateLegacyKey(id: string): boolean {
    const all = readJson(this.file)
    const enc = all.key
    if (typeof enc !== 'string' || all[id] !== undefined) return false
    const { key: _old, ...rest } = all
    writeJson(this.file, { ...rest, [id]: enc })
    return true
  }

  remove(id: string): void {
    const all = readJson(this.file)
    if (!(id in all)) return
    delete all[id]
    writeJson(this.file, all)
  }

  ids(): string[] {
    return Object.keys(readJson(this.file)).filter((id) => id !== 'key')
  }
}
