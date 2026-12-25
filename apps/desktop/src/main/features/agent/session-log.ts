import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync
} from 'node:fs'
import { basename, join } from 'node:path'
import {
  buildActivityTimeline,
  type AgentActivityEventInput,
  type AgentActivityTimeline
} from '@nexgraph/contracts/agent-types'
import type { AgentMessage } from './types'

export const NEXGRAPH_SESSION_FORMAT = 'nexgraph' as const
export const NEXGRAPH_SESSION_VERSION = 2

export type SessionLogHeader = {
  type: 'session'
  version: number
  format?: 'nexgraph'
  id: string
  timestamp: string
  cwd: string
  parentSession?: string
  ocId?: string
  migratedFrom?: 'pi'
}

type EntryBase = {
  id: string
  parentId: string | null
  timestamp: string
}

export type SessionLogMessageEntry = EntryBase & {
  type: 'message'
  message: AgentMessage
}

export type SessionLogCustomEntry = EntryBase & {
  type: 'custom'
  customType: string
  data?: unknown
}

export type SessionLogInfoEntry = EntryBase & {
  type: 'session_info'
  name?: string
}

export type SessionLogOcEntry = EntryBase & {
  type: 'oc_session'
  ocId: string | null
}

export type SessionLogEntry =
  | SessionLogMessageEntry
  | SessionLogCustomEntry
  | SessionLogInfoEntry
  | SessionLogOcEntry

function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function fileNameFor(id: string, timestamp: string): string {
  return `${timestamp.replace(/[:.]/g, '-')}_${id}.jsonl`
}

function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* bỏ qua lỗi dọn tệp tạm */ }
    throw error
  }
}

function serializeLog(header: SessionLogHeader, entries: readonly SessionLogEntry[]): string {
  const lines = [JSON.stringify(header), ...entries.map((entry) => JSON.stringify(entry))]
  return `${lines.join('\n')}\n`
}

function digestOf(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

type RawEntry = Record<string, unknown> & { type: string; id?: string; parentId?: string | null; timestamp?: string }

/**
 * Chiếu nhánh đang hoạt động từ danh sách bản ghi JSONL (hỗ trợ cả định dạng cây Pi v2/v3
 * lẫn danh sách tuyến tính v1 không có id/parentId).
 */
function activeRawBranch(rawEntries: RawEntry[]): RawEntry[] {
  if (rawEntries.length === 0) return []
  const byId = new Map<string, RawEntry>()
  let hasParentChain = false
  for (const entry of rawEntries) {
    if (typeof entry.id === 'string' && entry.id) {
      byId.set(entry.id, entry)
      if (entry.parentId !== undefined) hasParentChain = true
    }
  }
  if (!hasParentChain || byId.size === 0) return rawEntries
  const leaf = rawEntries.at(-1)
  if (!leaf || typeof leaf.id !== 'string' || !byId.has(leaf.id)) return rawEntries
  const chain: RawEntry[] = []
  const visited = new Set<string>()
  let current: RawEntry | undefined = leaf
  while (current) {
    const id = typeof current.id === 'string' ? current.id : ''
    if (id && visited.has(id)) break
    if (id) visited.add(id)
    chain.push(current)
    const parentId: string | null = typeof current.parentId === 'string' ? current.parentId : null
    current = parentId ? byId.get(parentId) : undefined
  }
  return chain.reverse()
}

function convertRawEntry(raw: RawEntry, parentId: string | null): SessionLogEntry | null {
  const id = typeof raw.id === 'string' && raw.id ? raw.id : randomUUID()
  const timestamp = typeof raw.timestamp === 'string' && raw.timestamp ? raw.timestamp : new Date().toISOString()
  if (raw.type === 'message' && isRecord(raw.message) && typeof raw.message.role === 'string') {
    return { type: 'message', id, parentId, timestamp, message: raw.message as AgentMessage }
  }
  if (raw.type === 'custom' && typeof raw.customType === 'string') {
    return { type: 'custom', id, parentId, timestamp, customType: raw.customType, ...(raw.data !== undefined ? { data: raw.data } : {}) }
  }
  if (raw.type === 'session_info') {
    return { type: 'session_info', id, parentId, timestamp, ...(typeof raw.name === 'string' ? { name: raw.name } : {}) }
  }
  if (raw.type === 'oc_session') {
    const ocId = typeof raw.ocId === 'string' ? raw.ocId : null
    return { type: 'oc_session', id, parentId, timestamp, ocId }
  }
  // Bản ghi Pi cũ: chuyển tóm tắt compaction / custom_message sang định dạng tương đương của NexGraph.
  if (raw.type === 'compaction' && typeof raw.summary === 'string') {
    return { type: 'custom', id, parentId, timestamp, customType: 'nexgraph_compaction', data: { summary: raw.summary } }
  }
  if (raw.type === 'custom_message' && (typeof raw.content === 'string' || Array.isArray(raw.content))) {
    return {
      type: 'message', id, parentId, timestamp,
      message: { role: 'user', content: raw.content as AgentMessage['content'], timestamp: Date.parse(timestamp) || Date.now() }
    }
  }
  // Metadata riêng của Pi (model_change, thinking_level_change, label, usage, branch_summary, context_edit): bỏ qua khi di trú.
  return null
}

function convertBranch(rawBranch: RawEntry[]): SessionLogEntry[] {
  const out: SessionLogEntry[] = []
  let parentId: string | null = null
  for (const raw of rawBranch) {
    const converted = convertRawEntry(raw, parentId)
    if (!converted) continue
    out.push(converted)
    parentId = converted.id
  }
  return out
}

type RawInspection = { valid: boolean; branch: RawEntry[] }

/**
 * S1: xác thực cấu trúc cây trước khi chuyển đổi (di trú) tệp JSONL Pi.
 * Từ chối khi ID trùng/không hợp lệ, thiếu khóa `parentId`/chuỗi rỗng, thiếu cha, có vòng lặp
 * hoặc bản ghi `message` sai cấu trúc. Tệp tuyến tính cũ (v1, không có id/parentId) vẫn được chấp nhận.
 */
function inspectRawEntries(rawEntries: RawEntry[], headerVersion: number): RawInspection {
  const invalid = (): RawInspection => ({ valid: false, branch: activeRawBranch(rawEntries) })
  const byId = new Map<string, RawEntry>()
  for (const entry of rawEntries) {
    if (entry.id !== undefined && (typeof entry.id !== 'string' || !entry.id)) return invalid()
    if (typeof entry.id === 'string' && entry.id) {
      if (byId.has(entry.id)) return invalid()
      byId.set(entry.id, entry)
    }
  }
  // Không suy ra phiên tuyến tính chỉ vì thiếu thông tin cha: tiêu đề v2/v3 hoặc bất kỳ bản ghi nào
  // có khóa `parentId` đều buộc kiểm theo định dạng cây.
  const isTreeFormat = headerVersion >= 2 || rawEntries.some((entry) => Object.hasOwn(entry, 'parentId'))
  if (!isTreeFormat) {
    // Định dạng tuyến tính cũ: chỉ cần bản ghi message đúng cấu trúc.
    const valid = rawEntries.every((entry) => entry.type !== 'message' || (isRecord(entry.message) && typeof entry.message.role === 'string'))
    return { valid, branch: valid ? rawEntries : activeRawBranch(rawEntries) }
  }
  // Định dạng cây Pi v2/v3: mọi bản ghi phải có id và khóa parentId (null hoặc chuỗi không rỗng)
  // trỏ tới bản ghi có thật, không vòng lặp.
  for (const entry of rawEntries) {
    if (typeof entry.id !== 'string' || !entry.id) return invalid()
    if (!Object.hasOwn(entry, 'parentId')) return invalid()
    if (entry.parentId !== null && (typeof entry.parentId !== 'string' || !entry.parentId)) return invalid()
    if (entry.type === 'message' && !(isRecord(entry.message) && typeof entry.message.role === 'string')) return invalid()
    const parentId = typeof entry.parentId === 'string' ? entry.parentId : null
    if (parentId && !byId.has(parentId)) return invalid()
  }
  // Phát hiện vòng lặp trên toàn bộ chuỗi cha (không chỉ nhánh đang dùng).
  const state = new Map<string, 1 | 2>()
  for (const entry of rawEntries) {
    let current: RawEntry | undefined = entry
    const path: string[] = []
    while (current) {
      const id = current.id as string
      if (state.get(id) === 2) break
      if (state.get(id) === 1) return invalid()
      state.set(id, 1)
      path.push(id)
      const parentId: string | null = typeof current.parentId === 'string' ? current.parentId : null
      current = parentId ? byId.get(parentId) : undefined
    }
    for (const id of path) state.set(id, 2)
  }
  const leaf = rawEntries.at(-1)
  if (!leaf || typeof leaf.id !== 'string' || !byId.has(leaf.id)) return invalid()
  const branch: RawEntry[] = []
  const visited = new Set<string>()
  let current: RawEntry | undefined = leaf
  while (current) {
    const id = current.id as string
    if (visited.has(id)) return invalid()
    visited.add(id)
    branch.push(current)
    const parentId: string | null = typeof current.parentId === 'string' ? current.parentId : null
    current = parentId ? byId.get(parentId) : undefined
  }
  return { valid: true, branch: branch.reverse() }
}

function convertAllEntries(rawEntries: RawEntry[]): SessionLogEntry[] {
  const out: SessionLogEntry[] = []
  for (const raw of rawEntries) {
    const parentId = typeof raw.parentId === 'string' ? raw.parentId : null
    const converted = convertRawEntry(raw, parentId)
    if (converted) out.push(converted)
  }
  return out
}

function parsePersistedLog(
  rawText: string,
  expected: { id: string; cwd: string }
): { entries: SessionLogEntry[]; leafId: string | null; ocId: string | null } | null {
  const lines = rawText.split(/\r?\n/)
  let header: Record<string, unknown>
  try {
    const parsed = JSON.parse(lines[0]?.trim() ?? '') as unknown
    if (!isRecord(parsed)) return null
    header = parsed
  } catch {
    return null
  }
  if (header.type !== 'session' || header.id !== expected.id || header.cwd !== expected.cwd ||
      header.format !== NEXGRAPH_SESSION_FORMAT) return null
  const version = typeof header.version === 'number' ? header.version : 1
  if (version < 2) return null
  const rawEntries: RawEntry[] = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line) as unknown
      if (!isRecord(parsed) || typeof parsed.type !== 'string') return null
      rawEntries.push(parsed as RawEntry)
    } catch {
      return null
    }
  }
  if (!inspectRawEntries(rawEntries, version).valid) return null
  const entries = convertAllEntries(rawEntries)
  if (entries.length !== rawEntries.length) return null
  let ocId = typeof header.ocId === 'string' && header.ocId ? header.ocId : null
  for (const entry of entries) {
    if (entry.type === 'oc_session') ocId = entry.ocId
  }
  return { entries, leafId: entries.at(-1)?.id ?? null, ocId }
}

/**
 * Bản ghi hội thoại JSONL định dạng riêng của NexGraph (R2b, ADR 0029).
 * - Ghi chắp thêm (append-only), tạo tệp lười khi có bản ghi đầu tiên.
 * - Lưu `ocId` (ID phiên OpenCode) để tiếp tục đúng phiên sau khi mở lại hoặc khởi động lại sidecar.
 * - Tự động di trú 1 lần tệp JSONL Pi cũ; nếu phần thân bị hỏng thì mở ở chế độ chỉ đọc (không crash, không ghi đè).
 */
export class NexGraphSessionLog {
  private header: SessionLogHeader
  private entries: SessionLogEntry[]
  private byId = new Map<string, SessionLogEntry>()
  private leafId: string | null = null
  private ocId: string | null = null
  private persisted: boolean
  /** Kích thước + vân tay byte đã ghi thành công; lệch nghĩa là tệp đã đổi từ bên ngoài hoặc ghi dở. */
  private persistedBytes = 0
  private persistedDigest: string | null = null
  /** Lần ghi chắp thêm vừa thất bại của chính manager này (để phân biệt với thay đổi bên ngoài). */
  private pendingPartial: { baseSize: number; baseDigest: string; line: string } | null = null
  readonly readOnly: boolean
  readonly migrated: boolean

  private constructor(
    private readonly filePath: string,
    header: SessionLogHeader,
    entries: SessionLogEntry[],
    opts: {
      persisted: boolean; readOnly?: boolean; migrated?: boolean; persistedBytes?: number; persistedDigest?: string | null
    }
  ) {
    this.header = header
    this.entries = entries
    this.persisted = opts.persisted
    this.persistedBytes = opts.persistedBytes ?? 0
    this.persistedDigest = opts.persistedDigest ?? null
    this.readOnly = opts.readOnly === true
    this.migrated = opts.migrated === true
    this.ocId = typeof header.ocId === 'string' && header.ocId ? header.ocId : null
    for (const entry of entries) {
      this.byId.set(entry.id, entry)
      this.leafId = entry.id
      if (entry.type === 'oc_session') this.ocId = entry.ocId
    }
  }

  static create(cwd: string, directory: string, options: { id?: string; ocId?: string; parentSession?: string } = {}): NexGraphSessionLog {
    const id = options.id ?? randomUUID()
    const timestamp = new Date().toISOString()
    const header: SessionLogHeader = {
      type: 'session',
      version: NEXGRAPH_SESSION_VERSION,
      format: NEXGRAPH_SESSION_FORMAT,
      id,
      timestamp,
      cwd,
      ...(options.parentSession ? { parentSession: options.parentSession } : {}),
      ...(options.ocId ? { ocId: options.ocId } : {})
    }
    const filePath = join(directory, fileNameFor(id, timestamp))
    return new NexGraphSessionLog(filePath, header, [], { persisted: false })
  }

  static open(filePath: string, _directory: string, expectedCwd: string, expectedId?: string): NexGraphSessionLog {
    let rawBuffer: Buffer
    try {
      rawBuffer = readFileSync(filePath)
    } catch {
      throw coded('session_corrupt', 'Không đọc được bản ghi hội thoại')
    }
    const rawText = rawBuffer.toString('utf8')
    const rawDigest = digestOf(rawBuffer)
    const lines = rawText.split(/\r?\n/)
    const firstLine = lines[0]?.trim() ?? ''
    let parsedHeader: unknown
    try {
      parsedHeader = JSON.parse(firstLine)
    } catch {
      throw coded('session_corrupt', 'Không đọc được bản ghi hội thoại')
    }
    if (!isRecord(parsedHeader) || parsedHeader.type !== 'session' || typeof parsedHeader.id !== 'string' ||
        typeof parsedHeader.cwd !== 'string' || parsedHeader.cwd !== expectedCwd ||
        (expectedId !== undefined && parsedHeader.id !== expectedId)) {
      throw coded('session_corrupt', 'Hội thoại đã lưu không khớp gốc dự án')
    }

    const header: SessionLogHeader = {
      type: 'session',
      version: typeof parsedHeader.version === 'number' ? parsedHeader.version : 1,
      ...(parsedHeader.format === NEXGRAPH_SESSION_FORMAT ? { format: NEXGRAPH_SESSION_FORMAT } : {}),
      id: parsedHeader.id,
      timestamp: typeof parsedHeader.timestamp === 'string' ? parsedHeader.timestamp : new Date().toISOString(),
      cwd: parsedHeader.cwd,
      ...(typeof parsedHeader.parentSession === 'string' ? { parentSession: parsedHeader.parentSession } : {}),
      ...(typeof parsedHeader.ocId === 'string' ? { ocId: parsedHeader.ocId } : {}),
      ...(parsedHeader.migratedFrom === 'pi' ? { migratedFrom: 'pi' } : {})
    }

    const rawEntries: RawEntry[] = []
    let hadCorruptLine = false
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim()
      if (!line) continue
      try {
        const parsed = JSON.parse(line) as unknown
        if (!isRecord(parsed) || typeof parsed.type !== 'string') {
          hadCorruptLine = true
          continue
        }
        rawEntries.push(parsed as RawEntry)
      } catch {
        hadCorruptLine = true
      }
    }

    const isLegacyPi = header.format !== NEXGRAPH_SESSION_FORMAT
    const inspection = inspectRawEntries(rawEntries, header.version)
    const branch = inspection.valid ? inspection.branch : activeRawBranch(rawEntries)
    const converted = convertBranch(branch)

    if (hadCorruptLine || !inspection.valid) {
      // Không crash và không ghi đè tệp hỏng: mở chế độ chỉ đọc với các dòng đọc được.
      return new NexGraphSessionLog(filePath, header, converted, {
        persisted: true, readOnly: true, migrated: false, persistedBytes: rawBuffer.length, persistedDigest: rawDigest
      })
    }

    if (isLegacyPi) {
      const migratedHeader: SessionLogHeader = {
        type: 'session',
        version: NEXGRAPH_SESSION_VERSION,
        format: NEXGRAPH_SESSION_FORMAT,
        id: header.id,
        timestamp: header.timestamp,
        cwd: header.cwd,
        ...(header.parentSession ? { parentSession: header.parentSession } : {}),
        ...(header.ocId ? { ocId: header.ocId } : {}),
        migratedFrom: 'pi'
      }
      try {
        const serialized = serializeLog(migratedHeader, converted)
        writeAtomic(filePath, serialized)
        return new NexGraphSessionLog(filePath, migratedHeader, converted, {
          persisted: true, readOnly: false, migrated: true,
          persistedBytes: Buffer.byteLength(serialized, 'utf8'), persistedDigest: digestOf(serialized)
        })
      } catch {
        // Không ghi được (ví dụ đĩa chỉ đọc): mở chế độ chỉ đọc, không crash.
        return new NexGraphSessionLog(filePath, header, converted, {
          persisted: true, readOnly: true, migrated: false, persistedBytes: rawBuffer.length, persistedDigest: rawDigest
        })
      }
    }

    return new NexGraphSessionLog(filePath, header, converted, {
      persisted: true, readOnly: false, migrated: false, persistedBytes: rawBuffer.length, persistedDigest: rawDigest
    })
  }

  static forkFrom(sourcePath: string, cwd: string, directory: string, options: { id: string; ocId?: string }): NexGraphSessionLog {
    const source = NexGraphSessionLog.open(sourcePath, directory, cwd)
    const timestamp = new Date().toISOString()
    const header: SessionLogHeader = {
      type: 'session',
      version: NEXGRAPH_SESSION_VERSION,
      format: NEXGRAPH_SESSION_FORMAT,
      id: options.id,
      timestamp,
      cwd,
      parentSession: basename(sourcePath),
      ...(options.ocId ? { ocId: options.ocId } : {})
    }
    const copied: SessionLogEntry[] = []
    let parentId: string | null = null
    for (const entry of source.getBranch()) {
      if (entry.type === 'oc_session') continue
      const clone: SessionLogEntry = { ...entry, parentId }
      copied.push(clone)
      parentId = clone.id
    }
    const filePath = join(directory, fileNameFor(options.id, timestamp))
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const serialized = serializeLog(header, copied)
    writeAtomic(filePath, serialized)
    return new NexGraphSessionLog(filePath, header, copied, {
      persisted: true, readOnly: false,
      persistedBytes: Buffer.byteLength(serialized, 'utf8'), persistedDigest: digestOf(serialized)
    })
  }

  getSessionId(): string { return this.header.id }
  getSessionFile(): string { return this.filePath }
  getLeafId(): string | null { return this.leafId }
  getOcId(): string | null { return this.ocId }

  getBranch(): SessionLogEntry[] {
    if (!this.leafId) return []
    const chain: SessionLogEntry[] = []
    const visited = new Set<string>()
    let current = this.byId.get(this.leafId)
    while (current) {
      if (visited.has(current.id)) break
      visited.add(current.id)
      chain.push(current)
      current = current.parentId ? this.byId.get(current.parentId) : undefined
    }
    return chain.reverse()
  }

  messageCount(): number {
    return this.getBranch().filter((entry) => entry.type === 'message').length
  }

  buildSessionContext(): { messages: AgentMessage[] } {
    const messages: AgentMessage[] = []
    for (const entry of this.getBranch()) {
      if (entry.type === 'message') messages.push(entry.message)
    }
    return { messages }
  }

  branch(leafId: string): void {
    if (!this.byId.has(leafId)) throw coded('session_corrupt', 'Không tìm thấy điểm tách nhánh trong hội thoại')
    this.leafId = leafId
  }

  private assertWritable(): void {
    if (this.readOnly) {
      throw coded('session_readonly', 'Hội thoại cũ bị hỏng một phần và đang mở ở chế độ chỉ đọc. Hãy tạo hội thoại mới hoặc tách nhánh.')
    }
  }

  private withLock<T>(work: () => T): T {
    const lockPath = `${this.filePath}.lock`
    const owner = join(lockPath, `${process.pid}-${randomUUID()}`)
    try {
      mkdirSync(lockPath, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      // Chỉ thu hồi khóa của tiến trình đã chết. Tên riêng ngăn hai bên thu hồi nhầm khóa mới.
      const busy = coded('session_busy', 'Hội thoại đang được ghi bởi tiến trình khác. Hãy thử lại.')
      try {
        if (!lstatSync(lockPath).isDirectory()) throw busy
        const [previous] = readdirSync(lockPath)
        const match = /^([1-9]\d*)-[\da-f-]{36}$/.exec(previous ?? '')
        if (!match) throw busy
        try {
          process.kill(Number(match[1]), 0)
          throw busy
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') throw busy
        }
        unlinkSync(join(lockPath, previous))
        rmdirSync(lockPath)
        mkdirSync(lockPath, { mode: 0o700 })
      } catch {
        throw busy
      }
    }
    try {
      writeFileSync(owner, '', { flag: 'wx', mode: 0o600 })
      return work()
    } finally {
      try { unlinkSync(owner) } catch { /* chưa ghi được chủ khóa */ }
      try { rmdirSync(lockPath) } catch { /* không xóa thư mục có chủ khác */ }
    }
  }

  private commitState(entries: SessionLogEntry[], persistedBytes: number, persistedDigest: string): void {
    this.entries = entries
    this.byId = new Map()
    for (const entry of entries) this.byId.set(entry.id, entry)
    this.leafId = entries.at(-1)?.id ?? null
    this.ocId = typeof this.header.ocId === 'string' && this.header.ocId ? this.header.ocId : null
    for (const entry of entries) {
      if (entry.type === 'oc_session') this.ocId = entry.ocId
    }
    this.persisted = true
    this.persistedBytes = persistedBytes
    this.persistedDigest = persistedDigest
    this.pendingPartial = null
  }

  private append(entry: SessionLogEntry): string {
    this.assertWritable()
    mkdirSync(join(this.filePath, '..'), { recursive: true, mode: 0o700 })
    return this.withLock(() => {
      const writeFull = (baseEntries: SessionLogEntry[], parentId: string | null): string => {
        const actual = { ...entry, parentId } as SessionLogEntry
        const entries = [...baseEntries, actual]
        const serialized = serializeLog(this.header, entries)
        writeAtomic(this.filePath, serialized)
        this.commitState(entries, Buffer.byteLength(serialized, 'utf8'), digestOf(serialized))
        return actual.id
      }
      if (!existsSync(this.filePath)) {
        return writeFull(this.entries, this.leafId)
      }
      const rawBuffer = readFileSync(this.filePath)
      const digest = digestOf(rawBuffer)
      const unchanged = this.persisted && rawBuffer.length === this.persistedBytes && digest === this.persistedDigest
      if (unchanged) {
        const actual = { ...entry, parentId: this.leafId } as SessionLogEntry
        const line = `${rawBuffer.at(-1) === 10 ? '' : '\n'}${JSON.stringify(actual)}\n`
        const lineBuffer = Buffer.from(line, 'utf8')
        // S2: nhớ đúng lần ghi chắp thêm này để lần sau phân biệt ghi dở của chính mình với thay đổi bên ngoài.
        this.pendingPartial = { baseSize: rawBuffer.length, baseDigest: digest, line }
        appendFileSync(this.filePath, line, { encoding: 'utf8', mode: 0o600 })
        this.commitState(
          [...this.entries, actual],
          rawBuffer.length + lineBuffer.length,
          digestOf(Buffer.concat([rawBuffer, lineBuffer]))
        )
        return actual.id
      }
      const partial = this.pendingPartial
      if (partial !== null && rawBuffer.length > partial.baseSize) {
        const lineBuffer = Buffer.from(partial.line, 'utf8')
        const tail = rawBuffer.subarray(partial.baseSize)
        if (tail.length <= lineBuffer.length &&
            digestOf(rawBuffer.subarray(0, partial.baseSize)) === partial.baseDigest &&
            tail.equals(lineBuffer.subarray(0, tail.length))) {
          // Đuôi dở do chính lần ghi trước của manager này để lại: dựng lại từ trạng thái đã xác nhận.
          return writeFull(this.entries, this.leafId)
        }
      }
      // Tệp đã đổi từ bên ngoài (manager khác ghi hoặc tệp hỏng): chỉ nhận nếu xác thực được toàn bộ cấu trúc,
      // rồi nối bản ghi mới sau leaf hiện tại thay vì ghi đè bằng trạng thái cũ trong bộ nhớ.
      const parsed = parsePersistedLog(rawBuffer.toString('utf8'), this.header)
      if (parsed === null) {
        throw coded('session_corrupt', 'Tệp hội thoại đã thay đổi bên ngoài hoặc ghi dở. Chưa ghi thêm để tránh ghi đè dữ liệu.')
      }
      return writeFull(parsed.entries, parsed.leafId)
    })
  }

  appendMessage(message: AgentMessage): string {
    return this.append({
      type: 'message',
      id: randomUUID(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      message
    })
  }

  appendCustomEntry(customType: string, data?: unknown): string {
    return this.append({
      type: 'custom',
      id: randomUUID(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      customType,
      ...(data !== undefined ? { data } : {})
    })
  }

  appendSessionInfo(name: string): string {
    return this.append({
      type: 'session_info',
      id: randomUUID(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      name
    })
  }

  appendOcSession(ocId: string | null): string {
    return this.append({
      type: 'oc_session',
      id: randomUUID(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      ocId
    })
  }

  /** Ghi sự kiện hoạt động công khai (tự động lọc bỏ suy luận riêng tư `thinking`/`reasoning`/`private`). */
  appendActivityEvent(event: AgentActivityEventInput): string | null {
    if (!event || event.kind === 'thinking' || event.kind === 'reasoning' || event.private === true) {
      return null
    }
    const sanitized: AgentActivityEventInput = {
      ...event,
      sessionId: event.sessionId || this.header.id,
      private: false
    }
    return this.appendCustomEntry('nexgraph_activity', sanitized)
  }

  /** Dựng dòng thời gian hoạt động công khai từ nhánh hiện tại (`@session.activity` cho M2.2-int). */
  getPublicActivityTimeline(opts: { finalizeUnclosed?: boolean; now?: number } = {}): AgentActivityTimeline {
    const events: AgentActivityEventInput[] = []
    for (const entry of this.getBranch()) {
      if (entry.type === 'custom' && entry.customType === 'nexgraph_activity' && isRecord(entry.data)) {
        const kind = entry.data.kind
        if (typeof kind !== 'string' || kind === 'thinking' || kind === 'reasoning' || entry.data.private === true) {
          continue
        }
        events.push({
          ...(entry.data as AgentActivityEventInput),
          sessionId: typeof entry.data.sessionId === 'string' && entry.data.sessionId ? entry.data.sessionId : this.header.id,
          private: false
        })
      }
    }
    return buildActivityTimeline(this.header.id, events, {
      finalizeUnclosed: opts.finalizeUnclosed ?? true,
      now: opts.now
    })
  }
}
