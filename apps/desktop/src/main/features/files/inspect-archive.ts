import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats
} from 'node:fs'
import { inflateRawSync } from 'node:zlib'
import type {
  ReleaseManifestEntry,
  ReleaseManifestFormat
} from '@nexgraph/contracts/m5-extensions'
import { FsError, isProtectedRel, resolveInside } from '../../platform/project-fs'

export const DEFAULT_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024
export const DEFAULT_HEADER_MAX_BYTES = 4 * 1024 * 1024
export const DEFAULT_ENTRY_MAX_BYTES = 512 * 1024
export const DEFAULT_MAX_ENTRIES = 5_000
export const DEFAULT_MAX_DEPTH = 32
export const DEFAULT_MAX_NESTED_DEPTH = 2

export interface ArchiveInspectOptions {
  signal?: AbortSignal
  maxArchiveBytes?: number
  maxHeaderBytes?: number
  maxEntryBytes?: number
  maxEntries?: number
  maxDepth?: number
  maxNestedDepth?: number
  inspectNested?: boolean
}

export interface ArchiveBlockedEntry {
  path: string
  reason: 'traversal' | 'symlink' | 'protected_path' | 'invalid_name'
}

export interface ArchiveInspectEntry {
  path: string
  kind: 'file' | 'directory'
  size: number
  unpacked?: boolean
  nested_archive?: boolean
}

export interface ArchiveInspectResult {
  bundle_path: string
  format: Extract<ReleaseManifestFormat, 'asar' | 'python_wheel' | 'source_map' | 'package_json'>
  status: ReleaseManifestEntry['status']
  package_name: string | null
  version: string | null
  wheel_tags: string[]
  entries: ArchiveInspectEntry[]
  source_files: string[]
  nested_archives: string[]
  blocked_entries: ArchiveBlockedEntry[]
  truncated: boolean
  cancelled: boolean
  redacted_sources_content: true
  warning: string | null
  warnings: string[]
  manifest_entry: ReleaseManifestEntry
}

interface ResolvedLimits {
  maxArchiveBytes: number
  maxHeaderBytes: number
  maxEntryBytes: number
  maxEntries: number
  maxDepth: number
  maxNestedDepth: number
  inspectNested: boolean
}

interface ByteReader {
  size: number
  readAt: (offset: number, length: number) => Buffer
}

const ASAR_SIZE_PICKLE_PAYLOAD = 4
const ZIP_EOCD_SIG = 0x06054b50
const ZIP_CD_SIG = 0x02014b50
const ZIP_LFH_SIG = 0x04034b50
const ZIP_SYMLINK_MODE = 0o120000
const ZIP_FILE_TYPE_MASK = 0o170000
const MAX_ZIP_COMMENT_BYTES = 65_535

function resolveLimits(opts: ArchiveInspectOptions): ResolvedLimits {
  return {
    maxArchiveBytes: Math.max(1, opts.maxArchiveBytes ?? DEFAULT_ARCHIVE_MAX_BYTES),
    maxHeaderBytes: Math.max(1, opts.maxHeaderBytes ?? DEFAULT_HEADER_MAX_BYTES),
    maxEntryBytes: Math.max(1, opts.maxEntryBytes ?? DEFAULT_ENTRY_MAX_BYTES),
    maxEntries: Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES),
    maxDepth: Math.max(1, opts.maxDepth ?? DEFAULT_MAX_DEPTH),
    maxNestedDepth: Math.max(0, opts.maxNestedDepth ?? DEFAULT_MAX_NESTED_DEPTH),
    inspectNested: opts.inspectNested ?? true
  }
}

function normalizeRelDisplay(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '')
}

function sameBigIntStat(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  )
}

function checkArchiveEntryPath(rawPath: string):
  | { ok: true; path: string }
  | { ok: false; reason: ArchiveBlockedEntry['reason'] } {
  if (typeof rawPath !== 'string' || !rawPath) {
    return { ok: false, reason: 'invalid_name' }
  }
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    return { ok: false, reason: 'invalid_name' }
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || /^[a-zA-Z]:/.test(rawPath) || rawPath.includes(':')) {
    return { ok: false, reason: 'traversal' }
  }
  const normalized = rawPath.replace(/\\/g, '/')
  const segments = normalized.split('/').filter((s) => s.length > 0)
  if (segments.length === 0 || segments.some((seg) => seg === '..' || seg === '.')) {
    return { ok: false, reason: 'traversal' }
  }
  const cleanPath = segments.join('/')
  if (isProtectedRel(cleanPath)) {
    return { ok: false, reason: 'protected_path' }
  }
  return { ok: true, path: cleanPath }
}

function sanitizeSourceMapEntryPath(rawPath: string):
  | { ok: true; path: string }
  | { ok: false; reason: ArchiveBlockedEntry['reason'] } {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, reason: 'invalid_name' }
  }
  let candidate = rawPath.trim()
  if (/[\u0000-\u001f\u007f]/.test(candidate)) {
    return { ok: false, reason: 'invalid_name' }
  }
  // Loại bỏ tiền tố webpack://pkg/ hoặc ./ nhưng chặn mọi đường dẫn tuyệt đối, URL ngoài và traversal `..`.
  if (/^https?:\/\//i.test(candidate) || /^file:\/\//i.test(candidate)) {
    return { ok: false, reason: 'traversal' }
  }
  if (candidate.startsWith('webpack://')) {
    candidate = candidate.slice('webpack://'.length).replace(/^[^/]*\//, '')
  }
  candidate = candidate.replace(/^\.\//, '')
  return checkArchiveEntryPath(candidate)
}

function extractSafeSourceMapMetadata(rawJson: string): {
  sourceFiles: string[]
  blocked: ArchiveBlockedEntry[]
  warnings: string[]
  valid: boolean
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return {
      sourceFiles: [],
      blocked: [],
      warnings: ['Source map JSON không hợp lệ hoặc bị cắt cụt.'],
      valid: false
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      sourceFiles: [],
      blocked: [],
      warnings: ['Source map không phải đối tượng JSON hợp lệ.'],
      valid: false
    }
  }
  const obj = parsed as Record<string, unknown>
  // Tuyệt đối không đọc hoặc chuyển tiếp `sourcesContent`.
  if ('sourcesContent' in obj) {
    delete obj.sourcesContent
  }
  const rawSources = Array.isArray(obj.sources) ? obj.sources : []
  const sourceRoot = typeof obj.sourceRoot === 'string' ? obj.sourceRoot.trim().replace(/\/+$/, '') : ''
  const sourceFiles: string[] = []
  const blocked: ArchiveBlockedEntry[] = []
  const seen = new Set<string>()

  for (const item of rawSources) {
    if (typeof item !== 'string') continue
    const combined =
      sourceRoot && !item.startsWith('/') && !item.includes('://')
        ? `${sourceRoot}/${item}`
        : item
    const checked = sanitizeSourceMapEntryPath(combined)
    if (!checked.ok) {
      blocked.push({ path: item, reason: checked.reason })
      continue
    }
    if (!seen.has(checked.path)) {
      seen.add(checked.path)
      sourceFiles.push(checked.path)
    }
  }
  const warnings: string[] = []
  if (blocked.length > 0) {
    warnings.push(`Đã chặn ${blocked.length} đường dẫn source map vượt phạm vi hoặc được bảo vệ.`)
  }
  return { sourceFiles, blocked, warnings, valid: true }
}

export function decodeInlineSourceMapFromBundle(
  bundleText: string,
  maxBytes: number
): {
  found: boolean
  externalUrlBlocked: boolean
  exceedsLimit: boolean
  unreadable: boolean
  sourceFiles: string[]
  blocked: ArchiveBlockedEntry[]
  warnings: string[]
} {
  const matches = [...bundleText.matchAll(/[#@]\s*sourceMappingURL\s*=\s*([^\s*]+)/g)]
  if (matches.length === 0) {
    return {
      found: false,
      externalUrlBlocked: false,
      exceedsLimit: false,
      unreadable: false,
      sourceFiles: [],
      blocked: [],
      warnings: []
    }
  }
  const url = matches[matches.length - 1]?.[1]?.trim() ?? ''
  if (!url) {
    return {
      found: false,
      externalUrlBlocked: false,
      exceedsLimit: false,
      unreadable: false,
      sourceFiles: [],
      blocked: [],
      warnings: []
    }
  }
  if (/^https?:\/\//i.test(url)) {
    return {
      found: true,
      externalUrlBlocked: true,
      exceedsLimit: false,
      unreadable: false,
      sourceFiles: [],
      blocked: [{ path: url, reason: 'traversal' }],
      warnings: ['Đã chặn nạp sourceMappingURL từ URL ngoài (chỉ hỗ trợ source map cục bộ / inline data:).']
    }
  }
  if (url.startsWith('data:')) {
    const commaIdx = url.indexOf(',')
    if (commaIdx < 0) {
      return {
        found: true,
        externalUrlBlocked: false,
        exceedsLimit: false,
        unreadable: true,
        sourceFiles: [],
        blocked: [],
        warnings: ['Inline data: source map bị lỗi cú pháp.']
      }
    }
    const meta = url.slice(5, commaIdx).toLowerCase()
    const payload = url.slice(commaIdx + 1)
    if (Buffer.byteLength(payload, 'utf8') > maxBytes * 2) {
      return {
        found: true,
        externalUrlBlocked: false,
        exceedsLimit: true,
        unreadable: false,
        sourceFiles: [],
        blocked: [],
        warnings: ['Inline data: source map vượt trần dung lượng cho phép.']
      }
    }
    let jsonText: string
    try {
      if (meta.includes(';base64')) {
        const buf = Buffer.from(payload, 'base64')
        if (buf.length > maxBytes) {
          return {
            found: true,
            externalUrlBlocked: false,
            exceedsLimit: true,
            unreadable: false,
            sourceFiles: [],
            blocked: [],
            warnings: ['Inline data: source map sau giải mã vượt trần dung lượng.']
          }
        }
        jsonText = buf.toString('utf8')
      } else {
        jsonText = decodeURIComponent(payload)
        if (Buffer.byteLength(jsonText, 'utf8') > maxBytes) {
          return {
            found: true,
            externalUrlBlocked: false,
            exceedsLimit: true,
            unreadable: false,
            sourceFiles: [],
            blocked: [],
            warnings: ['Inline data: source map vượt trần dung lượng.']
          }
        }
      }
    } catch {
      return {
        found: true,
        externalUrlBlocked: false,
        exceedsLimit: false,
        unreadable: true,
        sourceFiles: [],
        blocked: [],
        warnings: ['Không giải mã được inline data: source map.']
      }
    }
    const extracted = extractSafeSourceMapMetadata(jsonText)
    return {
      found: true,
      externalUrlBlocked: false,
      exceedsLimit: false,
      unreadable: !extracted.valid,
      sourceFiles: extracted.sourceFiles,
      blocked: extracted.blocked,
      warnings: extracted.warnings
    }
  }
  return {
    found: false,
    externalUrlBlocked: false,
    exceedsLimit: false,
    unreadable: false,
    sourceFiles: [],
    blocked: [],
    warnings: []
  }
}

function buildResult(
  partial: Omit<ArchiveInspectResult, 'redacted_sources_content' | 'warning' | 'manifest_entry'>
): ArchiveInspectResult {
  const warning = partial.warnings.length > 0 ? partial.warnings.join(' ') : null
  const manifest_entry: ReleaseManifestEntry = {
    bundle_path: partial.bundle_path,
    format: partial.format,
    package_name: partial.package_name,
    version: partial.version,
    status: partial.status,
    source_files: partial.source_files,
    warning
  }
  return {
    ...partial,
    redacted_sources_content: true,
    warning,
    manifest_entry
  }
}

function createFdReader(fd: number, size: number): ByteReader {
  return {
    size,
    readAt(offset: number, length: number): Buffer {
      if (offset < 0 || length < 0 || offset + length > size) {
        throw new RangeError('Byte range exceeds archive bounds')
      }
      const out = Buffer.allocUnsafe(length)
      let total = 0
      while (total < length) {
        const n = readSync(fd, out, total, length - total, offset + total)
        if (n === 0) break
        total += n
      }
      return total === length ? out : out.subarray(0, total)
    }
  }
}

function createSliceReader(parent: ByteReader, baseOffset: number, sliceSize: number): ByteReader {
  return {
    size: sliceSize,
    readAt(offset: number, length: number): Buffer {
      if (offset < 0 || length < 0 || offset + length > sliceSize) {
        throw new RangeError('Byte range exceeds nested archive bounds')
      }
      return parent.readAt(baseOffset + offset, length)
    }
  }
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error('ARCHIVE_INSPECT_ABORTED')
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.message === 'ARCHIVE_INSPECT_ABORTED'
}

interface AsarNode {
  files?: Record<string, AsarNode>
  offset?: string | number
  size?: number
  unpacked?: boolean
  link?: string
}

async function inspectAsarReader(
  reader: ByteReader,
  bundlePath: string,
  limits: ResolvedLimits,
  signal: AbortSignal | undefined,
  nestedDepth: number
): Promise<ArchiveInspectResult> {
  const entries: ArchiveInspectEntry[] = []
  const sourceFiles: string[] = []
  const sourceSeen = new Set<string>()
  const nestedArchives: string[] = []
  const blockedEntries: ArchiveBlockedEntry[] = []
  const warnings: string[] = []
  let packageName: string | null = null
  let version: string | null = null
  let truncated = false
  let cancelled = false
  let status: ReleaseManifestEntry['status'] = 'unmapped'

  const pushSourceFile = (p: string) => {
    if (!sourceSeen.has(p)) {
      sourceSeen.add(p)
      sourceFiles.push(p)
    }
  }

  try {
    assertNotAborted(signal)

    if (reader.size > limits.maxArchiveBytes) {
      warnings.push(`Tệp ASAR vượt trần ${limits.maxArchiveBytes} bytes.`)
      return buildResult({
        bundle_path: bundlePath,
        format: 'asar',
        status: 'exceeds_limit',
        package_name: null,
        version: null,
        wheel_tags: [],
        entries,
        source_files: sourceFiles,
        nested_archives: nestedArchives,
        blocked_entries: blockedEntries,
        truncated: true,
        cancelled: false,
        warnings
      })
    }

    if (reader.size < 16) {
      warnings.push('Header ASAR bị cắt cụt (< 16 bytes).')
      return buildResult({
        bundle_path: bundlePath,
        format: 'asar',
        status: 'unreadable',
        package_name: null,
        version: null,
        wheel_tags: [],
        entries,
        source_files: sourceFiles,
        nested_archives: nestedArchives,
        blocked_entries: blockedEntries,
        truncated: true,
        cancelled: false,
        warnings
      })
    }

    const prefix = reader.readAt(0, 16)
    if (prefix.length < 16) {
      warnings.push('Không đọc đủ 16 bytes header ASAR.')
      return buildResult({
        bundle_path: bundlePath,
        format: 'asar',
        status: 'unreadable',
        package_name: null,
        version: null,
        wheel_tags: [],
        entries,
        source_files: sourceFiles,
        nested_archives: nestedArchives,
        blocked_entries: blockedEntries,
        truncated: true,
        cancelled: false,
        warnings
      })
    }

    const sizePicklePayload = prefix.readUInt32LE(0)
    const headerPickleTotalSize = prefix.readUInt32LE(4)
    const headerPayloadSize = prefix.readUInt32LE(8)
    const jsonByteLen = prefix.readUInt32LE(12)

    if (sizePicklePayload !== ASAR_SIZE_PICKLE_PAYLOAD || headerPickleTotalSize < 8 || headerPayloadSize < 4) {
      warnings.push('Header ASAR không đúng định dạng Pickle.')
      return buildResult({
        bundle_path: bundlePath,
        format: 'asar',
        status: 'unreadable',
        package_name: null,
        version: null,
        wheel_tags: [],
        entries,
        source_files: sourceFiles,
        nested_archives: nestedArchives,
        blocked_entries: blockedEntries,
        truncated: false,
        cancelled: false,
        warnings
      })
    }

    if (headerPickleTotalSize > limits.maxHeaderBytes || jsonByteLen > limits.maxHeaderBytes) {
      warnings.push(`Header ASAR vượt trần ${limits.maxHeaderBytes} bytes.`)
      return buildResult({
        bundle_path: bundlePath,
        format: 'asar',
        status: 'exceeds_limit',
        package_name: null,
        version: null,
        wheel_tags: [],
        entries,
        source_files: sourceFiles,
        nested_archives: nestedArchives,
        blocked_entries: blockedEntries,
        truncated: true,
        cancelled: false,
        warnings
      })
    }

    const dataStart = 8 + headerPickleTotalSize
    if (
      jsonByteLen === 0 ||
      jsonByteLen > headerPayloadSize - 4 ||
      16 + jsonByteLen > dataStart ||
      dataStart > reader.size
    ) {
      warnings.push('Header ASAR bị cắt cụt hoặc sai độ dài JSON.')
      return buildResult({
        bundle_path: bundlePath,
        format: 'asar',
        status: 'unreadable',
        package_name: null,
        version: null,
        wheel_tags: [],
        entries,
        source_files: sourceFiles,
        nested_archives: nestedArchives,
        blocked_entries: blockedEntries,
        truncated: true,
        cancelled: false,
        warnings
      })
    }

    assertNotAborted(signal)
    const jsonBuf = reader.readAt(16, jsonByteLen)
    if (jsonBuf.length < jsonByteLen) {
      warnings.push('JSON header ASAR bị cắt cụt.')
      return buildResult({
        bundle_path: bundlePath,
        format: 'asar',
        status: 'unreadable',
        package_name: null,
        version: null,
        wheel_tags: [],
        entries,
        source_files: sourceFiles,
        nested_archives: nestedArchives,
        blocked_entries: blockedEntries,
        truncated: true,
        cancelled: false,
        warnings
      })
    }

    let rootMeta: unknown
    try {
      rootMeta = JSON.parse(jsonBuf.toString('utf8'))
    } catch {
      warnings.push('Header JSON của ASAR không hợp lệ.')
      return buildResult({
        bundle_path: bundlePath,
        format: 'asar',
        status: 'unreadable',
        package_name: null,
        version: null,
        wheel_tags: [],
        entries,
        source_files: sourceFiles,
        nested_archives: nestedArchives,
        blocked_entries: blockedEntries,
        truncated: false,
        cancelled: false,
        warnings
      })
    }

    if (!rootMeta || typeof rootMeta !== 'object' || !('files' in rootMeta)) {
      warnings.push('Header ASAR thiếu cây tệp `files`.')
      return buildResult({
        bundle_path: bundlePath,
        format: 'asar',
        status: 'unreadable',
        package_name: null,
        version: null,
        wheel_tags: [],
        entries,
        source_files: sourceFiles,
        nested_archives: nestedArchives,
        blocked_entries: blockedEntries,
        truncated: false,
        cancelled: false,
        warnings
      })
    }

    const rootFiles = (rootMeta as { files?: unknown }).files
    if (!rootFiles || typeof rootFiles !== 'object' || Array.isArray(rootFiles)) {
      warnings.push('Cây tệp `files` trong ASAR không hợp lệ.')
      return buildResult({
        bundle_path: bundlePath,
        format: 'asar',
        status: 'unreadable',
        package_name: null,
        version: null,
        wheel_tags: [],
        entries,
        source_files: sourceFiles,
        nested_archives: nestedArchives,
        blocked_entries: blockedEntries,
        truncated: false,
        cancelled: false,
        warnings
      })
    }

    type StackItem = { parentPath: string; name: string; node: AsarNode; depth: number }
    const stack: StackItem[] = []
    const topNames = Object.keys(rootFiles as Record<string, AsarNode>).reverse()
    for (const name of topNames) {
      stack.push({
        parentPath: '',
        name,
        node: (rootFiles as Record<string, AsarNode>)[name],
        depth: 1
      })
    }

    const seenFileNames = new Set<string>()
    const nestedJobs: Array<{ path: string; offset: number; size: number }> = []

    while (stack.length > 0) {
      assertNotAborted(signal)
      const item = stack.pop()
      if (!item) break

      if (entries.length >= limits.maxEntries) {
        truncated = true
        warnings.push(`Số mục ASAR vượt trần ${limits.maxEntries} entry.`)
        break
      }

      if (item.depth > limits.maxDepth) {
        truncated = true
        warnings.push(`Độ sâu cây ASAR vượt trần ${limits.maxDepth} cấp.`)
        continue
      }

      if (!item.node || typeof item.node !== 'object') continue

      if (
        !item.name ||
        item.name === '.' ||
        item.name === '..' ||
        item.name.includes('/') ||
        item.name.includes('\\') ||
        /[\u0000-\u001f\u007f]/.test(item.name) ||
        item.name.includes(':')
      ) {
        blockedEntries.push({
          path: item.parentPath ? `${item.parentPath}/${item.name}` : item.name,
          reason: item.name === '..' || item.name.includes('..') ? 'traversal' : 'invalid_name'
        })
        continue
      }

      const relEntryPath = item.parentPath ? `${item.parentPath}/${item.name}` : item.name
      const checked = checkArchiveEntryPath(relEntryPath)
      if (!checked.ok) {
        blockedEntries.push({ path: relEntryPath, reason: checked.reason })
        continue
      }

      if (typeof item.node.link === 'string') {
        blockedEntries.push({ path: checked.path, reason: 'symlink' })
        continue
      }

      if (item.node.files && typeof item.node.files === 'object' && !Array.isArray(item.node.files)) {
        entries.push({
          path: checked.path,
          kind: 'directory',
          size: 0
        })
        const childKeys = Object.keys(item.node.files).reverse()
        for (const childName of childKeys) {
          stack.push({
            parentPath: checked.path,
            name: childName,
            node: item.node.files[childName],
            depth: item.depth + 1
          })
        }
        continue
      }

      const entrySize = typeof item.node.size === 'number' && Number.isFinite(item.node.size) && item.node.size >= 0
        ? item.node.size
        : 0
      const unpacked = item.node.unpacked === true
      const rawOffset = item.node.offset
      const parsedOffset =
        typeof rawOffset === 'number'
          ? rawOffset
          : typeof rawOffset === 'string' && /^\d+$/.test(rawOffset)
            ? Number(rawOffset)
            : Number.NaN

      let entryInBounds = unpacked
      if (!unpacked) {
        if (
          !Number.isFinite(parsedOffset) ||
          parsedOffset < 0 ||
          dataStart + parsedOffset + entrySize > reader.size
        ) {
          truncated = true
          warnings.push(`Entry ASAR bị cắt cụt hoặc vượt kích thước tệp: ${checked.path}.`)
        } else {
          entryInBounds = true
        }
      }

      if (seenFileNames.has(checked.path)) {
        warnings.push(`Phát hiện entry trùng tên trong ASAR: ${checked.path}.`)
      }
      seenFileNames.add(checked.path)

      const isNestedAsar = checked.path.toLowerCase().endsWith('.asar')
      entries.push({
        path: checked.path,
        kind: 'file',
        size: entrySize,
        ...(unpacked ? { unpacked: true } : {}),
        ...(isNestedAsar ? { nested_archive: true } : {})
      })

      if (isNestedAsar) {
        nestedArchives.push(checked.path)
        if (limits.inspectNested && !unpacked && entryInBounds && entrySize > 0) {
          if (nestedDepth < limits.maxNestedDepth) {
            nestedJobs.push({
              path: checked.path,
              offset: dataStart + parsedOffset,
              size: entrySize
            })
          } else {
            warnings.push(`Bỏ qua nested ASAR vượt trần độ sâu (${limits.maxNestedDepth}): ${checked.path}.`)
          }
        }
        continue
      }

      if (unpacked || !entryInBounds || entrySize === 0 || entrySize > limits.maxEntryBytes) {
        continue
      }

      const lower = checked.path.toLowerCase()
      if (checked.path === 'package.json' || lower === 'resources/app/package.json') {
        const pkgBuf = reader.readAt(dataStart + parsedOffset, entrySize)
        try {
          const pkgJson = JSON.parse(pkgBuf.toString('utf8')) as Record<string, unknown>
          if (!packageName && typeof pkgJson.name === 'string') packageName = pkgJson.name
          if (!version && typeof pkgJson.version === 'string') version = pkgJson.version
        } catch {
          warnings.push(`Không đọc được ${checked.path} trong ASAR.`)
        }
      } else if (lower.endsWith('.map')) {
        const mapBuf = reader.readAt(dataStart + parsedOffset, entrySize)
        const extracted = extractSafeSourceMapMetadata(mapBuf.toString('utf8'))
        for (const sf of extracted.sourceFiles) pushSourceFile(sf)
        blockedEntries.push(...extracted.blocked)
        warnings.push(...extracted.warnings)
      }
    }

    for (const job of nestedJobs) {
      assertNotAborted(signal)
      await Promise.resolve()
      assertNotAborted(signal)
      if (job.size > limits.maxArchiveBytes) {
        warnings.push(`Nested ASAR vượt trần dung lượng: ${job.path}.`)
        status = 'exceeds_limit'
        continue
      }
      const nestedRes = await inspectAsarReader(
        createSliceReader(reader, job.offset, job.size),
        `${bundlePath}!/${job.path}`,
        limits,
        signal,
        nestedDepth + 1
      )
      if (nestedRes.cancelled) {
        cancelled = true
        warnings.push(...nestedRes.warnings)
        break
      }
      for (const sf of nestedRes.source_files) pushSourceFile(sf)
      blockedEntries.push(...nestedRes.blocked_entries)
      nestedArchives.push(...nestedRes.nested_archives)
      warnings.push(...nestedRes.warnings)
      if (nestedRes.truncated) truncated = true
    }
  } catch (err) {
    if (isAbortError(err)) {
      cancelled = true
      warnings.push('Đã hủy đọc header ASAR (AbortSignal).')
    } else {
      throw err
    }
  }

  if (blockedEntries.length > 0) {
    warnings.push(`Đã chặn ${blockedEntries.length} mục traversal/symlink/bảo vệ trong ASAR.`)
  }

  if (cancelled) {
    status = 'unreadable'
  } else if (warnings.some((w) => w.includes('vượt trần'))) {
    status = 'exceeds_limit'
  } else if (sourceFiles.length > 0) {
    status = 'mapped'
  } else if (packageName) {
    status = 'unmapped'
  }

  return buildResult({
    bundle_path: bundlePath,
    format: 'asar',
    status,
    package_name: packageName,
    version,
    wheel_tags: [],
    entries,
    source_files: sourceFiles,
    nested_archives: nestedArchives,
    blocked_entries: blockedEntries,
    truncated,
    cancelled,
    warnings
  })
}

function findZipEocdOffset(tail: Buffer): number {
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === ZIP_EOCD_SIG) {
      const commentLen = tail.readUInt16LE(i + 20)
      if (i + 22 + commentLen <= tail.length) {
        return i
      }
    }
  }
  return -1
}

function parseWheelTextKv(text: string): {
  name: string | null
  version: string | null
  tags: string[]
} {
  let name: string | null = null
  let version: string | null = null
  const tags: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim()) break
    const colon = rawLine.indexOf(':')
    if (colon <= 0) continue
    const key = rawLine.slice(0, colon).trim()
    const val = rawLine.slice(colon + 1).trim()
    if (!val) continue
    if (key === 'Name' && !name) name = val
    else if (key === 'Version' && !version) version = val
    else if (key === 'Tag') tags.push(val)
  }
  return { name, version, tags }
}

function inspectWheelReader(
  reader: ByteReader,
  bundlePath: string,
  limits: ResolvedLimits,
  signal: AbortSignal | undefined
): ArchiveInspectResult {
  const entries: ArchiveInspectEntry[] = []
  const blockedEntries: ArchiveBlockedEntry[] = []
  const warnings: string[] = []
  const wheelTags: string[] = []
  let packageName: string | null = null
  let version: string | null = null
  let truncated = false
  let cancelled = false
  let exceedsLimit = false

  try {
    assertNotAborted(signal)

    if (reader.size > limits.maxArchiveBytes) {
      warnings.push(`Tệp wheel vượt trần ${limits.maxArchiveBytes} bytes.`)
      return buildResult({
        bundle_path: bundlePath,
        format: 'python_wheel',
        status: 'exceeds_limit',
        package_name: null,
        version: null,
        wheel_tags: wheelTags,
        entries,
        source_files: [],
        nested_archives: [],
        blocked_entries: blockedEntries,
        truncated: true,
        cancelled: false,
        warnings
      })
    }

    if (reader.size < 22) {
      warnings.push('Tệp wheel bị cắt cụt (< 22 bytes).')
      return buildResult({
        bundle_path: bundlePath,
        format: 'python_wheel',
        status: 'unreadable',
        package_name: null,
        version: null,
        wheel_tags: wheelTags,
        entries,
        source_files: [],
        nested_archives: [],
        blocked_entries: blockedEntries,
        truncated: true,
        cancelled: false,
        warnings
      })
    }

    const tailLen = Math.min(reader.size, 22 + MAX_ZIP_COMMENT_BYTES)
    const tailOffset = reader.size - tailLen
    const tail = reader.readAt(tailOffset, tailLen)
    const eocdLocalOffset = findZipEocdOffset(tail)
    if (eocdLocalOffset < 0) {
      warnings.push('Không tìm thấy chữ ký ZIP EOCD trong tệp wheel.')
      return buildResult({
        bundle_path: bundlePath,
        format: 'python_wheel',
        status: 'unreadable',
        package_name: null,
        version: null,
        wheel_tags: wheelTags,
        entries,
        source_files: [],
        nested_archives: [],
        blocked_entries: blockedEntries,
        truncated: false,
        cancelled: false,
        warnings
      })
    }

    const totalEntries = tail.readUInt16LE(eocdLocalOffset + 10)
    const cdSize = tail.readUInt32LE(eocdLocalOffset + 12)
    const cdOffset = tail.readUInt32LE(eocdLocalOffset + 16)

    if (cdSize > limits.maxHeaderBytes) {
      warnings.push(`Central Directory của wheel vượt trần ${limits.maxHeaderBytes} bytes.`)
      return buildResult({
        bundle_path: bundlePath,
        format: 'python_wheel',
        status: 'exceeds_limit',
        package_name: null,
        version: null,
        wheel_tags: wheelTags,
        entries,
        source_files: [],
        nested_archives: [],
        blocked_entries: blockedEntries,
        truncated: true,
        cancelled: false,
        warnings
      })
    }

    if (cdOffset + cdSize > reader.size) {
      warnings.push('Central Directory của wheel bị cắt cụt.')
      return buildResult({
        bundle_path: bundlePath,
        format: 'python_wheel',
        status: 'unreadable',
        package_name: null,
        version: null,
        wheel_tags: wheelTags,
        entries,
        source_files: [],
        nested_archives: [],
        blocked_entries: blockedEntries,
        truncated: true,
        cancelled: false,
        warnings
      })
    }

    assertNotAborted(signal)
    const cd = reader.readAt(cdOffset, cdSize)
    let cursor = 0
    let count = 0

    while (cursor + 46 <= cd.length && count < totalEntries) {
      assertNotAborted(signal)
      if (cd.readUInt32LE(cursor) !== ZIP_CD_SIG) {
        warnings.push('Central Directory entry của wheel sai chữ ký.')
        truncated = true
        break
      }

      const method = cd.readUInt16LE(cursor + 10)
      const compressedSize = cd.readUInt32LE(cursor + 20)
      const uncompressedSize = cd.readUInt32LE(cursor + 24)
      const nameLen = cd.readUInt16LE(cursor + 28)
      const extraLen = cd.readUInt16LE(cursor + 30)
      const commentLen = cd.readUInt16LE(cursor + 32)
      const externalAttrs = cd.readUInt32LE(cursor + 38)
      const localHeaderOffset = cd.readUInt32LE(cursor + 42)

      const headerTotal = 46 + nameLen + extraLen + commentLen
      if (cursor + headerTotal > cd.length) {
        warnings.push('Central Directory entry của wheel bị cắt cụt.')
        truncated = true
        break
      }

      const rawName = cd.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
      cursor += headerTotal
      count += 1

      if (entries.length >= limits.maxEntries) {
        truncated = true
        exceedsLimit = true
        warnings.push(`Số entry trong wheel vượt trần ${limits.maxEntries}.`)
        break
      }

      const unixMode = (externalAttrs >>> 16) & ZIP_FILE_TYPE_MASK
      if (unixMode === ZIP_SYMLINK_MODE) {
        blockedEntries.push({ path: rawName, reason: 'symlink' })
        continue
      }

      const isDir = rawName.endsWith('/')
      const trimmedName = isDir ? rawName.slice(0, -1) : rawName
      if (!trimmedName && isDir) continue

      const checked = checkArchiveEntryPath(trimmedName)
      if (!checked.ok) {
        blockedEntries.push({ path: rawName, reason: checked.reason })
        continue
      }

      entries.push({
        path: checked.path,
        kind: isDir ? 'directory' : 'file',
        size: uncompressedSize
      })

      const isWheelMeta =
        !isDir &&
        (/^[^/]+\.dist-info\/METADATA$/.test(checked.path) ||
          /^[^/]+\.dist-info\/WHEEL$/.test(checked.path))

      if (!isWheelMeta) continue

      if (uncompressedSize > limits.maxEntryBytes || compressedSize > limits.maxEntryBytes) {
        exceedsLimit = true
        warnings.push(`Metadata wheel vượt trần ${limits.maxEntryBytes} bytes: ${checked.path}.`)
        continue
      }

      if (localHeaderOffset + 30 > reader.size) {
        truncated = true
        warnings.push(`Local header của ${checked.path} bị cắt cụt.`)
        continue
      }

      const lfh = reader.readAt(localHeaderOffset, 30)
      if (lfh.readUInt32LE(0) !== ZIP_LFH_SIG) {
        warnings.push(`Local header của ${checked.path} sai chữ ký.`)
        continue
      }
      const lfhNameLen = lfh.readUInt16LE(26)
      const lfhExtraLen = lfh.readUInt16LE(28)
      const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen
      if (dataStart + compressedSize > reader.size) {
        truncated = true
        warnings.push(`Dữ liệu của ${checked.path} bị cắt cụt.`)
        continue
      }

      const compressedBuf = reader.readAt(dataStart, compressedSize)
      let plainBuf: Buffer
      try {
        if (method === 0) {
          plainBuf = compressedBuf
        } else if (method === 8) {
          plainBuf = inflateRawSync(compressedBuf, { maxOutputLength: limits.maxEntryBytes })
        } else {
          warnings.push(`Phương thức nén wheel (${method}) không hỗ trợ cho ${checked.path}.`)
          continue
        }
      } catch {
        exceedsLimit = true
        warnings.push(`Giải nén metadata wheel vượt trần hoặc lỗi định dạng tại ${checked.path}.`)
        continue
      }

      const kv = parseWheelTextKv(plainBuf.toString('utf8'))
      if (kv.name && !packageName) packageName = kv.name
      if (kv.version && !version) version = kv.version
      for (const tag of kv.tags) {
        if (!wheelTags.includes(tag)) wheelTags.push(tag)
      }
    }
  } catch (err) {
    if (isAbortError(err)) {
      cancelled = true
      warnings.push('Đã hủy đọc metadata wheel (AbortSignal).')
    } else {
      throw err
    }
  }

  if (blockedEntries.length > 0) {
    warnings.push(`Đã chặn ${blockedEntries.length} mục traversal/symlink/bảo vệ trong wheel.`)
  }

  let status: ReleaseManifestEntry['status'] = 'declared_only'
  if (cancelled) {
    status = 'unreadable'
  } else if (exceedsLimit) {
    status = 'exceeds_limit'
  } else if (warnings.some((w) => w.includes('cắt cụt') || w.includes('chữ ký'))) {
    status = 'unreadable'
  }

  const versionWithTag =
    version && wheelTags.length > 0
      ? `${version} (${wheelTags[0]})`
      : version ?? (wheelTags.length > 0 ? wheelTags[0] : null)

  return buildResult({
    bundle_path: bundlePath,
    format: 'python_wheel',
    status,
    package_name: packageName,
    version: versionWithTag,
    wheel_tags: wheelTags,
    entries,
    source_files: [],
    nested_archives: [],
    blocked_entries: blockedEntries,
    truncated,
    cancelled,
    warnings
  })
}

function inspectSourceMapOrBundleReader(
  reader: ByteReader,
  bundlePath: string,
  format: 'source_map' | 'package_json',
  limits: ResolvedLimits,
  signal: AbortSignal | undefined
): ArchiveInspectResult {
  const warnings: string[] = []
  const blockedEntries: ArchiveBlockedEntry[] = []
  let sourceFiles: string[] = []
  let packageName: string | null = null
  let version: string | null = null
  let cancelled = false

  try {
    assertNotAborted(signal)
    if (reader.size > limits.maxEntryBytes) {
      warnings.push(`Tệp vượt trần ${limits.maxEntryBytes} bytes cho phép khi đọc tĩnh.`)
      return buildResult({
        bundle_path: bundlePath,
        format,
        status: 'exceeds_limit',
        package_name: null,
        version: null,
        wheel_tags: [],
        entries: [],
        source_files: [],
        nested_archives: [],
        blocked_entries: [],
        truncated: true,
        cancelled: false,
        warnings
      })
    }

    const rawText = reader.readAt(0, reader.size).toString('utf8')
    assertNotAborted(signal)

    if (format === 'source_map') {
      const lower = bundlePath.toLowerCase()
      if (lower.endsWith('.map')) {
        const extracted = extractSafeSourceMapMetadata(rawText)
        sourceFiles = extracted.sourceFiles
        blockedEntries.push(...extracted.blocked)
        warnings.push(...extracted.warnings)
        return buildResult({
          bundle_path: bundlePath,
          format: 'source_map',
          status: !extracted.valid ? 'unreadable' : sourceFiles.length > 0 ? 'mapped' : 'unmapped',
          package_name: null,
          version: null,
          wheel_tags: [],
          entries: [],
          source_files: sourceFiles,
          nested_archives: [],
          blocked_entries: blockedEntries,
          truncated: false,
          cancelled: false,
          warnings
        })
      }

      const inline = decodeInlineSourceMapFromBundle(rawText, limits.maxEntryBytes)
      sourceFiles = inline.sourceFiles
      blockedEntries.push(...inline.blocked)
      warnings.push(...inline.warnings)
      const hasLimitWarning =
        inline.exceedsLimit || inline.warnings.some((w) => w.includes('vượt trần'))
      const hasUnreadableWarning =
        inline.unreadable ||
        inline.warnings.some(
          (w) =>
            w.includes('lỗi cú pháp') ||
            w.includes('Không giải mã được') ||
            w.includes('không hợp lệ')
        )
      const inlineStatus: ReleaseManifestEntry['status'] = hasLimitWarning
        ? 'exceeds_limit'
        : hasUnreadableWarning
          ? 'unreadable'
          : inline.externalUrlBlocked
            ? 'unmapped'
            : sourceFiles.length > 0
              ? 'mapped'
              : 'unmapped'
      return buildResult({
        bundle_path: bundlePath,
        format: 'source_map',
        status: inlineStatus,
        package_name: null,
        version: null,
        wheel_tags: [],
        entries: [],
        source_files: sourceFiles,
        nested_archives: [],
        blocked_entries: blockedEntries,
        truncated: hasLimitWarning,
        cancelled: false,
        warnings
      })
    }

    let pkg: unknown
    try {
      pkg = JSON.parse(rawText)
    } catch {
      warnings.push('Tệp package.json không hợp lệ.')
      return buildResult({
        bundle_path: bundlePath,
        format: 'package_json',
        status: 'unreadable',
        package_name: null,
        version: null,
        wheel_tags: [],
        entries: [],
        source_files: [],
        nested_archives: [],
        blocked_entries: [],
        truncated: false,
        cancelled: false,
        warnings
      })
    }
    if (pkg && typeof pkg === 'object' && !Array.isArray(pkg)) {
      const rec = pkg as Record<string, unknown>
      if (typeof rec.name === 'string') packageName = rec.name
      if (typeof rec.version === 'string') version = rec.version
    }
  } catch (err) {
    if (isAbortError(err)) {
      cancelled = true
      warnings.push('Đã hủy đọc metadata tệp (AbortSignal).')
    } else {
      throw err
    }
  }

  return buildResult({
    bundle_path: bundlePath,
    format,
    status: cancelled ? 'unreadable' : 'declared_only',
    package_name: packageName,
    version,
    wheel_tags: [],
    entries: [],
    source_files: sourceFiles,
    nested_archives: [],
    blocked_entries: blockedEntries,
    truncated: false,
    cancelled,
    warnings
  })
}

function detectFormat(relPath: string): ArchiveInspectResult['format'] | null {
  const lower = relPath.toLowerCase()
  if (lower.endsWith('.asar')) return 'asar'
  if (lower.endsWith('.whl')) return 'python_wheel'
  if (lower.endsWith('.map') || lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return 'source_map'
  }
  if (lower.endsWith('package.json')) return 'package_json'
  return null
}

/**
 * Đọc tĩnh chỉ-đọc metadata của ASAR, Python wheel (.whl), source map hoặc package.json trong dự án.
 * - Kiểm tra `resolveInside` + `isProtectedRel` + `O_NOFOLLOW` + kiểm lại inode chống TOCTOU.
 * - Áp dụng trần dung lượng header/entry/số lượng, hỗ trợ `AbortSignal`, không lộ `sourcesContent`, không thực thi nhị phân.
 */
export async function inspectArchiveMetadata(
  projectRoot: string,
  relPath: string,
  opts: ArchiveInspectOptions = {}
): Promise<ArchiveInspectResult> {
  const limits = resolveLimits(opts)
  const bundlePath = normalizeRelDisplay(relPath)

  if (opts.signal?.aborted) {
    const fmt = detectFormat(bundlePath) ?? 'asar'
    return buildResult({
      bundle_path: bundlePath,
      format: fmt,
      status: 'unreadable',
      package_name: null,
      version: null,
      wheel_tags: [],
      entries: [],
      source_files: [],
      nested_archives: [],
      blocked_entries: [],
      truncated: false,
      cancelled: true,
      warnings: ['Đã hủy đọc gói phát hành trước khi bắt đầu.']
    })
  }

  const absPath = resolveInside(projectRoot, relPath)
  const format = detectFormat(bundlePath)
  if (!format) {
    throw new FsError('bad_param', `Định dạng gói phát hành chưa hỗ trợ: ${relPath}`)
  }
  let stat: BigIntStats
  try {
    stat = lstatSync(absPath, { bigint: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new FsError('file_not_found', `Không tìm thấy tệp: ${relPath}`)
    }
    throw err
  }

  if (stat.isSymbolicLink()) {
    throw new FsError('outside_project', `Từ chối đọc qua symlink: ${relPath}`)
  }
  if (!stat.isFile()) {
    throw new FsError('bad_param', `Đường dẫn không phải tệp thường: ${relPath}`)
  }

  let fd: number
  try {
    fd = openSync(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new FsError('file_not_found', `Không tìm thấy tệp: ${relPath}`)
    if (code === 'ELOOP') throw new FsError('outside_project', `Từ chối đọc qua symlink: ${relPath}`)
    throw err
  }

  try {
    const fdStat = fstatSync(fd, { bigint: true })
    if (!sameBigIntStat(stat, fdStat)) {
      throw new FsError('conflict', `Tệp đã thay đổi trong lúc đọc: ${relPath}`)
    }
    if (resolveInside(projectRoot, relPath) !== absPath) {
      throw new FsError('conflict', `Đường dẫn tệp thay đổi trong lúc đọc: ${relPath}`)
    }

    const fileSize = Number(fdStat.size)
    const reader = createFdReader(fd, fileSize)

    if (format === 'asar') {
      return await inspectAsarReader(reader, bundlePath, limits, opts.signal, 0)
    }
    if (format === 'python_wheel') {
      return inspectWheelReader(reader, bundlePath, limits, opts.signal)
    }
    return inspectSourceMapOrBundleReader(reader, bundlePath, format, limits, opts.signal)
  } finally {
    closeSync(fd)
  }
}

/**
 * Chuyển danh sách kết quả kiểm tra gói thành `ReleaseManifestPayload` chuẩn,
 * luôn giữ `redacted_sources_content: true` và tính đúng `unmapped_count` / `unreadable_count`.
 */
export function buildReleaseManifestPayload(
  results: readonly ArchiveInspectResult[],
  revision: string | null
): {
  revision: string | null
  entries: ReleaseManifestEntry[]
  unmapped_count: number
  unreadable_count: number
  cancelled: boolean
  redacted_sources_content: true
} {
  const entries = results.map((r) => r.manifest_entry)
  return {
    revision,
    entries,
    unmapped_count: entries.filter((e) => e.status === 'unmapped').length,
    unreadable_count: entries.filter((e) => e.status === 'unreadable' || e.status === 'exceeds_limit').length,
    cancelled: results.some((r) => r.cancelled),
    redacted_sources_content: true
  }
}
