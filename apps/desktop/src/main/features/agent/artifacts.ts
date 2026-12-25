import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { SessionArtifactMeta, SessionArtifactReadResult } from '@nexgraph/contracts/agent-types'
import { isProtectedRel } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'
import { AgentFileScope } from './file-scope'

export const ARTIFACT_THRESHOLD_BYTES = 20 * 1024
export const ARTIFACT_DEFAULT_TTL_MS = 30 * 60 * 1000
export const ARTIFACT_MAX_ENTRIES_PER_SESSION = 64
export const ARTIFACT_MAX_TOTAL_BYTES = 8 * 1024 * 1024
export const ARTIFACT_DEFAULT_PAGE_BYTES = 16 * 1024

const HEAD_CHARS = 3_600
const TAIL_CHARS = 3_600
const MIDDLE_ERROR_CHARS = 2_400
const ARTIFACT_ID_RE = /^art_[A-Za-z0-9_-]{16,64}$/
const PATH_FIELD_KEYS = new Set([
  'file', 'path', 'old_path', 'source_file', 'target_file', 'caller_file', 'callee_file', 'via_file'
])
const ERROR_LINE_RE = /(?:\berror\b|\bfailed\b|\bfailure\b|\bexception\b|\btraceback\b|\bpanic\b|\bfatal\b|ERR!|TypeError:|ReferenceError:|SyntaxError:|AssertionError:|lỗi)/i

export class ArtifactError extends UserError {
  constructor(code: string, message: string) {
    super(code, message)
    this.name = 'ArtifactError'
  }
}

export type ArtifactFilterOptions = {
  root?: string
  excludePatterns?: string[]
  extraSecrets?: readonly string[]
}

/** Che secret chuẩn trước khi lưu hoặc cắt đầu ra tool (không phụ thuộc vòng vào session.ts). */
export function redactArtifactSecrets(raw: string, extraSecrets: readonly string[] = []): { text: string; redacted: boolean } {
  let out = raw
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6 && out.includes(secret)) {
      out = out.split(secret).join('***')
    }
  }
  out = out
    .replace(/(?:(?<=\\[nrt])|\b)eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '***')
    .replace(/(?:(?<=\\[nrt])|\b)(sk-|gsk_|AIza|xoxb-|ghp_|gho_|AKIA)[A-Za-z0-9_-]{6,}/gi, '$1***')
    .replace(/(?:(?<=\\[nrt])|\b)Bearer\s+\S+/gi, 'Bearer ***')
    .replace(
      /((?:(?<=\\[nrt])|\b)(?:[A-Za-z0-9_]*(?:api[_-]?key|apikey|secret|token|pass(?:word|wd)?|private[_-]?key|access[_-]?token|auth[_-]?token|credential|authorization))\b(?:\\?["'])?\s*[:=]\s*)(?:\\?"[^"\r\n]*\\?"|\\?'[^'\r\n]*\\?'|[^\s,}\]\r\n\\]+)/gi,
      '$1"***"'
    )
  return { text: out, redacted: out !== raw }
}

function isPathAllowed(rawPath: string, fileScope: AgentFileScope | null, excludePatterns: readonly string[]): boolean {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '').trim()
  if (!normalized) return true
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').includes('..')) {
    return false
  }
  if (isProtectedRel(normalized)) return false
  for (const pat of excludePatterns) {
    const cleanPat = pat.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    if (!cleanPat) continue
    if (normalized === cleanPat || normalized.startsWith(`${cleanPat}/`)) return false
  }
  if (fileScope) {
    try {
      fileScope.entry(normalized)
    } catch {
      return false
    }
  }
  return true
}

const PROTECTED_TEXT_TOKEN_RE = /(?:^|[\s"'`(,=]|\\[nrt])((?:[A-Za-z0-9._-]+\/)*(?:\.env(?:\.[A-Za-z0-9_-]+)?|\.git\/[^\s"'`),\\]+|\.ssh\/[^\s"'`),\\]+|\.kube\/[^\s"'`),\\]+|\.opencode\/[^\s"'`),\\]+|\.aws\/[^\s"'`),\\]+|kubeconfig[^\s"'`),\\]*|service[-_.]account[^\s"'`),\\]*|id_rsa[^\s"'`),\\]*|id_ed25519[^\s"'`),\\]*|[^\s"'`),\\]+\.(?:pem|key|kubeconfig)))/gi

function isLineBlockedByPolicy(
  line: string,
  fileScope: AgentFileScope | null,
  excludePatterns: readonly string[]
): boolean {
  PROTECTED_TEXT_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PROTECTED_TEXT_TOKEN_RE.exec(line)) !== null) {
    if (!isPathAllowed(match[1], fileScope, excludePatterns)) {
      return true
    }
  }
  if (excludePatterns.length > 0) {
    for (const pat of excludePatterns) {
      const prefix = pat.replace(/\\/g, '/').replace(/\*.*$/, '').replace(/\/+$/, '')
      if (prefix && line.includes(prefix)) return true
    }
  }
  return false
}

function filterPlainText(
  raw: string,
  fileScope: AgentFileScope | null,
  excludePatterns: readonly string[],
  extraSecrets: readonly string[]
): { text: string; redacted: boolean } {
  let changed = false
  const safeLines = raw.split('\n').map((line) => {
    if (line.includes('\\n')) {
      const segments = line.split('\\n').map((seg) => {
        if (isLineBlockedByPolicy(seg, fileScope, excludePatterns)) {
          changed = true
          return '[đã ẩn nguồn ngoài phạm vi truy cập AI]'
        }
        return seg
      })
      return segments.join('\\n')
    }
    if (isLineBlockedByPolicy(line, fileScope, excludePatterns)) {
      changed = true
      return '[đã ẩn nguồn ngoài phạm vi truy cập AI]'
    }
    return line
  })
  const redacted = redactArtifactSecrets(safeLines.join('\n'), extraSecrets)
  return { text: redacted.text, redacted: changed || redacted.redacted }
}

const SENSITIVE_JSON_KEY_RE = /^(?:[A-Za-z0-9_-]*?(?:api[_-]?key|apikey|secret|password|passwd|token|access[_-]?token|private[_-]?key|auth[_-]?token|credential|authorization))$/i

function filterJsonValue(
  value: unknown,
  fileScope: AgentFileScope | null,
  excludePatterns: readonly string[],
  extraSecrets: readonly string[],
  depth = 0
): unknown {
  if (typeof value === 'string') {
    if (depth < 3 && (value.trimStart().startsWith('{') || value.trimStart().startsWith('['))) {
      try {
        const nested = JSON.parse(value) as unknown
        return JSON.stringify(filterJsonValue(nested, fileScope, excludePatterns, extraSecrets, depth + 1))
      } catch {
        // Không phải JSON lồng hợp lệ: lọc như văn bản thường.
      }
    }
    return filterPlainText(value, fileScope, excludePatterns, extraSecrets).text
  }
  if (Array.isArray(value)) {
    const out: unknown[] = []
    for (const item of value) {
      const next = filterJsonValue(item, fileScope, excludePatterns, extraSecrets, depth + 1)
      if (next !== undefined) out.push(next)
    }
    return out
  }
  if (!value || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  for (const key of PATH_FIELD_KEYS) {
    const candidate = record[key]
    if (typeof candidate === 'string' && !isPathAllowed(candidate, fileScope, excludePatterns)) {
      return undefined
    }
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(record)) {
    if (SENSITIVE_JSON_KEY_RE.test(k) && typeof v === 'string' && v.length > 0) {
      out[k] = '***'
      continue
    }
    const next = filterJsonValue(v, fileScope, excludePatterns, extraSecrets, depth + 1)
    if (next !== undefined) out[k] = next
  }
  return out
}

/** Lọc nội dung qua SourcePolicy và che secret TRƯỚC khi lưu artifact hoặc cắt. */
export function filterAndRedactToolOutput(raw: string, opts: ArtifactFilterOptions = {}): { text: string; redacted: boolean } {
  const excludePatterns = opts.excludePatterns ?? []
  const extraSecrets = opts.extraSecrets ?? []
  const fileScope = opts.root && existsSync(opts.root) ? new AgentFileScope(opts.root, [...excludePatterns]) : null

  let working = raw
  let changed = false

  if (working.trimStart().startsWith('{') || working.trimStart().startsWith('[')) {
    try {
      const parsed = JSON.parse(working) as unknown
      const filtered = filterJsonValue(parsed, fileScope, excludePatterns, extraSecrets)
      const reserialized = JSON.stringify(filtered ?? {})
      if (reserialized !== working) {
        working = reserialized
        changed = true
      }
    } catch {
      // Không phải JSON hợp lệ: xử lý theo dòng bên dưới.
    }
  }

  const finalPass = filterPlainText(working, fileScope, excludePatterns, extraSecrets)
  return { text: finalPass.text, redacted: changed || finalPass.redacted }
}

function findMiddleErrorSlice(middle: string): { slice: string; offsetInMiddle: number } | null {
  const lines = middle.split('\n')
  let hitIndex = -1
  for (let i = 0; i < lines.length; i++) {
    if (ERROR_LINE_RE.test(lines[i])) {
      hitIndex = i
      break
    }
  }
  if (hitIndex < 0) return null
  let charPos = 0
  for (let i = 0; i < hitIndex; i++) charPos += lines[i].length + 1
  const start = Math.max(0, charPos - Math.floor(MIDDLE_ERROR_CHARS / 3))
  const end = Math.min(middle.length, start + MIDDLE_ERROR_CHARS)
  return { slice: middle.slice(start, end), offsetInMiddle: start }
}

function utf8BoundarySlice(buf: Buffer, start: number, maxBytes: number): { text: string; nextByte: number } {
  const rawEnd = Math.min(buf.length, start + maxBytes)
  let end = rawEnd
  if (end < buf.length) {
    // Tránh cắt giữa chuỗi multi-byte UTF-8 (continuation bytes 10xxxxxx = 0x80..0xBF).
    while (end > start && (buf[end] & 0xc0) === 0x80) end--
    if (end === start) end = rawEnd
  }
  return { text: buf.subarray(start, end).toString('utf8'), nextByte: end }
}

type StoredArtifact = {
  meta: SessionArtifactMeta
  buffer: Buffer
}

export class SessionArtifactStore {
  private readonly items = new Map<string, StoredArtifact>()
  private readonly closedSessions = new Set<string>()
  private readonly closedProjects = new Set<string>()
  private totalBytes = 0

  constructor(private readonly now: () => number = () => Date.now()) {}

  private sessionKey(projectId: string, sessionId: string): string {
    return `${projectId}\0${sessionId}`
  }

  private purgeExpired(): void {
    const t = this.now()
    for (const [id, entry] of this.items) {
      if (t >= entry.meta.expiresAt) {
        this.items.delete(id)
        this.totalBytes = Math.max(0, this.totalBytes - entry.buffer.length)
      }
    }
  }

  private evictIfNeeded(incomingBytes: number, projectId: string, sessionId: string): void {
    this.purgeExpired()
    const perSession = [...this.items.values()].filter(
      (e) => e.meta.projectId === projectId && e.meta.sessionId === sessionId
    )
    while (perSession.length >= ARTIFACT_MAX_ENTRIES_PER_SESSION) {
      const oldest = perSession.shift()
      if (!oldest) break
      this.items.delete(oldest.meta.artifactId)
      this.totalBytes = Math.max(0, this.totalBytes - oldest.buffer.length)
    }
    while (this.totalBytes + incomingBytes > ARTIFACT_MAX_TOTAL_BYTES && this.items.size > 0) {
      const first = this.items.keys().next().value
      if (!first) break
      const removed = this.items.get(first)
      this.items.delete(first)
      if (removed) this.totalBytes = Math.max(0, this.totalBytes - removed.buffer.length)
    }
  }

  openSession(projectId: string, sessionId: string): void {
    this.closedProjects.delete(projectId)
    this.closedSessions.delete(this.sessionKey(projectId, sessionId))
  }

  closeSession(projectId: string, sessionId: string): void {
    this.closedSessions.add(this.sessionKey(projectId, sessionId))
    for (const [id, entry] of this.items) {
      if (entry.meta.projectId === projectId && entry.meta.sessionId === sessionId) {
        this.items.delete(id)
        this.totalBytes = Math.max(0, this.totalBytes - entry.buffer.length)
      }
    }
  }

  closeProject(projectId: string): void {
    this.closedProjects.add(projectId)
    for (const [id, entry] of this.items) {
      if (entry.meta.projectId === projectId) {
        this.items.delete(id)
        this.totalBytes = Math.max(0, this.totalBytes - entry.buffer.length)
      }
    }
  }

  /**
   * Lọc qua SourcePolicy và che secret trước khi cắt; lưu phần đầy đủ đã lọc dưới handle ngẫu nhiên
   * gắn chặt `(projectId, sessionId, expiresAt)` và trả bản xem trước giữ đầu + lát lỗi giữa + đuôi.
   */
  storeFilteredOutput(params: {
    projectId: string
    sessionId: string
    toolName: string
    rawOutput: string
    filter?: ArtifactFilterOptions
    thresholdBytes?: number
    maxInlineChars?: number
    ttlMs?: number
  }): { inlineText: string; truncated: boolean; meta: SessionArtifactMeta | null } {
    const {
      projectId,
      sessionId,
      toolName,
      rawOutput,
      filter,
      thresholdBytes = ARTIFACT_THRESHOLD_BYTES,
      maxInlineChars = 12_000,
      ttlMs = ARTIFACT_DEFAULT_TTL_MS
    } = params

    if (!projectId || !sessionId) {
      throw new ArtifactError('bad_param', 'Thiếu projectId hoặc sessionId khi lưu artifact')
    }
    if (this.closedProjects.has(projectId) || this.closedSessions.has(this.sessionKey(projectId, sessionId))) {
      throw new ArtifactError('artifact_session_closed', 'Phiên đã đóng; không thể tạo artifact mới')
    }

    // Bước 1: Luôn lọc SourcePolicy và che secret TRƯỚC khi cắt hay lưu.
    const clean = filterAndRedactToolOutput(rawOutput, filter)
    const buffer = Buffer.from(clean.text, 'utf8')
    const totalBytes = buffer.length
    if (totalBytes <= thresholdBytes && clean.text.length <= maxInlineChars) {
      return { inlineText: clean.text, truncated: false, meta: null }
    }

    // Bước 2: Cắt giữ đầu + lát lỗi giữa (nếu có) + đuôi.
    const headChars = Math.min(HEAD_CHARS, Math.floor(maxInlineChars * 0.35))
    const tailChars = Math.min(TAIL_CHARS, Math.floor(maxInlineChars * 0.35))
    const head = clean.text.slice(0, headChars)
    const tailStart = Math.max(headChars, clean.text.length - tailChars)
    const tail = clean.text.slice(tailStart)
    const middle = clean.text.slice(headChars, tailStart)
    const middleError = middle ? findMiddleErrorSlice(middle) : null

    const headBytes = Buffer.byteLength(head, 'utf8')
    const tailBytes = Buffer.byteLength(tail, 'utf8')
    const middleSliceBytes = middleError ? Buffer.byteLength(middleError.slice, 'utf8') : 0
    const hiddenBytes = Math.max(0, totalBytes - headBytes - middleSliceBytes - tailBytes)
    const nextOffset = headBytes < totalBytes ? headBytes : null

    const createdAt = this.now()
    const expiresAt = createdAt + Math.max(1, ttlMs)
    const artifactId = `art_${randomBytes(18).toString('base64url')}`
    const meta: SessionArtifactMeta = {
      artifactId,
      projectId,
      sessionId,
      toolName,
      totalBytes,
      headBytes,
      middleSliceBytes,
      tailBytes,
      hiddenBytes,
      nextOffset,
      hasErrorSlice: middleError !== null,
      createdAt,
      expiresAt,
      redacted: clean.redacted
    }

    this.evictIfNeeded(totalBytes, projectId, sessionId)
    this.items.set(artifactId, { meta, buffer })
    this.totalBytes += totalBytes

    const parts = [head]
    if (middleError) {
      parts.push(`\n…[lát lỗi ở giữa]…\n${middleError.slice}`)
    }
    parts.push(
      `\n…[đã ẩn ${hiddenBytes} byte; đọc tiếp qua @artifact.read(id="${artifactId}", offset=${nextOffset ?? 0})]…\n`,
      tail
    )
    return {
      inlineText: parts.join(''),
      truncated: true,
      meta
    }
  }

  read(
    projectId: string,
    sessionId: string,
    artifactId: string,
    offset = 0,
    limitBytes = ARTIFACT_DEFAULT_PAGE_BYTES
  ): SessionArtifactReadResult {
    if (!projectId || !sessionId || typeof artifactId !== 'string' || !ARTIFACT_ID_RE.test(artifactId)) {
      throw new ArtifactError('bad_param', 'Handle artifact không hợp lệ (chỉ chấp nhận handle mờ đục, không nhận đường dẫn)')
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new ArtifactError('bad_param', 'offset đọc artifact phải là số nguyên >= 0')
    }
    if (!Number.isSafeInteger(limitBytes) || limitBytes < 1 || limitBytes > 65_536) {
      throw new ArtifactError('bad_param', 'limitBytes đọc artifact phải trong khoảng 1..65536')
    }
    if (this.closedProjects.has(projectId) || this.closedSessions.has(this.sessionKey(projectId, sessionId))) {
      throw new ArtifactError('artifact_session_closed', 'Phiên đã đóng; handle artifact đã bị thu hồi')
    }
    const entry = this.items.get(artifactId)
    if (!entry) {
      throw new ArtifactError('artifact_not_found', 'Không tìm thấy artifact hoặc artifact đã bị thu hồi')
    }
    if (entry.meta.projectId !== projectId || entry.meta.sessionId !== sessionId) {
      throw new ArtifactError('artifact_forbidden', 'Từ chối đọc artifact thuộc phiên hoặc dự án khác')
    }
    if (this.now() >= entry.meta.expiresAt) {
      this.items.delete(artifactId)
      this.totalBytes = Math.max(0, this.totalBytes - entry.buffer.length)
      throw new ArtifactError('artifact_expired', 'Handle artifact đã hết hạn')
    }
    if (offset > entry.buffer.length) {
      throw new ArtifactError('bad_param', 'offset vượt quá kích thước artifact')
    }
    const slice = utf8BoundarySlice(entry.buffer, offset, limitBytes)
    const length = Buffer.byteLength(slice.text, 'utf8')
    const hasMore = slice.nextByte < entry.buffer.length
    return {
      artifactId,
      projectId,
      sessionId,
      offset,
      length,
      totalBytes: entry.buffer.length,
      text: slice.text,
      hasMore,
      nextOffset: hasMore ? slice.nextByte : null,
      expiresAt: entry.meta.expiresAt
    }
  }
}

export const defaultArtifactStore = new SessionArtifactStore()

/** Helper cho `M2.2-int` nối IPC/tool `@artifact.read(id, offset)` gắn chặt theo project & session. */
export function readSessionArtifact(
  projectId: string,
  sessionId: string,
  artifactId: string,
  offset = 0,
  limitBytes = ARTIFACT_DEFAULT_PAGE_BYTES,
  store: SessionArtifactStore = defaultArtifactStore
): SessionArtifactReadResult {
  return store.read(projectId, sessionId, artifactId, offset, limitBytes)
}
