import { createHash } from 'node:crypto'
import { type Dirent, lstatSync, realpathSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { escapeDisplayIdentifier } from '@nexgraph/contracts/text-sanitize'
import ignore, { type Ignore } from 'ignore'
import { FsError, isProtectedRel, readProjectFileBytes, resolveInside } from '../../platform/project-fs'
import { toProjectRelative } from './approval'

const DEFAULT_SKIP_DIRS = new Set(['build', '.dart_tool', 'node_modules'])
const MAX_ENTRIES = 20_000
const MAX_IGNORE_BYTES = 1024 * 1024
const posix = (path: string) => path.split(sep).join('/')
const blocked = () => new FsError('protected_path', 'Đường dẫn không khả dụng theo phạm vi truy cập của AI')

export type ScopedEntry = {
  absolute: string
  relative: string
  directory: boolean
}

export type ScopedTargetInspection = {
  relativePath: string
  displayPath: string
  escapedPath: string
  hasHiddenChars: boolean
  absolutePath: string
  exists: boolean
  sha256: string | null
  mtimeMs: number | null
}

/**
 * Xác minh trước khi dựng preview/diff (`K05`):
 * chuẩn hoá đường dẫn tương đối, kiểm tra `isProtectedRel` (`.git`, `.nexgraph`, `.opencode`, `.env`…),
 * containment symlink qua `resolveInside`, phát hiện ký tự Bidi/vô hình và chụp dấu revision SHA-256.
 */
export function inspectScopedFileTarget(root: string, rawPath: string): ScopedTargetInspection {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new FsError('bad_param', 'Thiếu đường dẫn tệp')
  }
  const relRaw = toProjectRelative(root, rawPath)
  const normalizedRel = relRaw.split('\\').join('/').replace(/^\.\//, '')
  if (!normalizedRel || normalizedRel === '.') {
    throw new FsError('bad_param', 'Đường dẫn tệp không hợp lệ')
  }
  if (isProtectedRel(normalizedRel)) {
    throw new FsError('protected_path', `Tệp hoặc thư mục được bảo vệ: ${escapeDisplayIdentifier(normalizedRel)}`)
  }
  const absolutePath = resolveInside(root, normalizedRel)
  const realRoot = realpathSync.native(root)
  const canonicalRel = posix(relative(realRoot, absolutePath))
  if (isProtectedRel(canonicalRel)) {
    throw new FsError('protected_path', `Tệp hoặc thư mục được bảo vệ: ${escapeDisplayIdentifier(canonicalRel)}`)
  }
  const escapedPath = escapeDisplayIdentifier(canonicalRel)
  const hasHiddenChars = escapedPath !== canonicalRel

  let exists = false
  let sha256: string | null = null
  let mtimeMs: number | null = null
  try {
    const stat = lstatSync(absolutePath)
    if (stat.isSymbolicLink()) throw new FsError('outside_project', `Từ chối symlink: ${escapedPath}`)
    if (stat.isDirectory()) throw new FsError('bad_param', `Đích là thư mục: ${escapedPath}`)
    if (stat.isFile()) {
      exists = true
      mtimeMs = stat.mtimeMs
      const bytes = readProjectFileBytes(realRoot, canonicalRel)
      sha256 = createHash('sha256').update(bytes).digest('hex')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
  }

  return {
    relativePath: canonicalRel,
    displayPath: canonicalRel,
    escapedPath,
    hasHiddenChars,
    absolutePath,
    exists,
    sha256,
    mtimeMs
  }
}

/** Phạm vi cho một lần gọi tool. Luật bỏ qua của dự án và từng thư mục không được đưa vào kết quả. */
export class AgentFileScope {
  private readonly root: string
  private readonly inputRoot: string
  private readonly caseInsensitive: boolean
  private readonly exclude: Ignore
  private readonly gitignore = new Map<string, Ignore | undefined>()

  constructor(root: string, exclude: string[], opts: { caseInsensitive?: boolean } = {}) {
    this.inputRoot = root
    this.root = realpathSync.native(root)
    // SEC-03: trên hệ tệp không phân biệt hoa/thường (macOS APFS, Windows NTFS), mẫu loại trừ/.gitignore phải đối khớp không phân biệt hoa/thường.
    this.caseInsensitive = opts.caseInsensitive ?? (process.platform === 'darwin' || process.platform === 'win32')
    this.exclude = ignore({ ignorecase: this.caseInsensitive }).add(exclude)
  }

  private rules(directory: string): Ignore | undefined {
    const key = this.caseInsensitive ? directory.toLowerCase() : directory
    if (!this.gitignore.has(key)) {
      let rules: Ignore | undefined
      const path = join(directory, '.gitignore')
      // Git không áp dụng .gitignore qua symlink.
      try {
        if (lstatSync(join(this.root, path)).isFile()) {
          const bytes = readProjectFileBytes(this.root, path, MAX_IGNORE_BYTES)
          const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
          rules = ignore({ ignorecase: this.caseInsensitive }).add(text)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw blocked()
      }
      this.gitignore.set(key, rules)
    }
    return this.gitignore.get(key)
  }

  private ignored(path: string, directory: boolean): boolean {
    if (!path) return false
    const parts = path.split('/')
    const dirParts = directory ? parts : parts.slice(0, -1)
    if (dirParts.some((part) => DEFAULT_SKIP_DIRS.has(part.toLowerCase()))) return true
    const marker = directory ? '/' : ''
    // Một thư mục bị bỏ qua ở cấp cha không thể được mở lại bởi luật của chính thư mục đó.
    if (this.exclude.ignores(path + marker)) return true
    for (let depth = 0; depth < parts.length; depth++) {
      const rules = this.rules(parts.slice(0, depth).join('/'))
      if (rules?.ignores(parts.slice(depth).join('/') + marker)) return true
    }
    return false
  }

  entry(path: string): ScopedEntry {
    try {
      const lex = toProjectRelative(this.inputRoot, path)
      const absolute = resolveInside(this.root, lex)
      const stat = lstatSync(absolute)
      if (!stat.isFile() && !stat.isDirectory()) throw blocked()
      const display = posix(relative(this.root, resolve(this.root, lex)))
      const canonical = posix(relative(this.root, absolute))
      if (this.ignored(display, stat.isDirectory()) ||
          (display !== canonical && this.ignored(canonical, stat.isDirectory()))) throw blocked()
      return { absolute, relative: display, directory: stat.isDirectory() }
    } catch {
      throw blocked()
    }
  }

  bytes(entry: ScopedEntry): Buffer {
    const path = entry.relative
    if (this.entry(path).absolute !== entry.absolute) throw blocked()
    const bytes = readProjectFileBytes(this.root, relative(this.root, entry.absolute))
    if (this.entry(path).absolute !== entry.absolute) throw blocked()
    return bytes
  }

  async *entries(start: ScopedEntry, recursive: boolean, state: { limited: boolean }, signal?: AbortSignal): AsyncGenerator<ScopedEntry> {
    const queue = [start]
    let inspected = 0
    while (queue.length) {
      signal?.throwIfAborted()
      const directory = queue.pop()
      if (!directory) break
      let names: Dirent[]
      try {
        if (this.entry(directory.relative).absolute !== directory.absolute) continue
        names = await readdir(directory.absolute, { withFileTypes: true })
        if (this.entry(directory.relative).absolute !== directory.absolute) continue
      } catch {
        continue
      }
      names.sort((a, b) => a.name.localeCompare(b.name))
      for (const name of names) {
        if (++inspected > MAX_ENTRIES) {
          state.limited = true
          return
        }
        if (inspected % 64 === 0) {
          signal?.throwIfAborted()
          await setImmediate()
        }
        // POSIX cho phép dấu \ trong tên; tên đó không biểu diễn nhất quán trong giao thức đường dẫn.
        if (name.name.includes('\\')) continue
        let entry: ScopedEntry
        try {
          entry = this.entry(join(directory.relative, name.name))
        } catch {
          continue
        }
        yield entry
        // Không đệ quy qua alias thư mục, tránh vòng lặp và giữ đường dẫn tìm kiếm nhất quán.
        if (recursive && name.isDirectory() && entry.directory && entry.absolute === join(directory.absolute, name.name)) {
          queue.push(entry)
        }
      }
    }
  }
}
