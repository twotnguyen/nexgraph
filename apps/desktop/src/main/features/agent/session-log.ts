import { randomUUID } from 'node:crypto'
import {
  appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync
} from 'node:fs'
import { basename, join } from 'node:path'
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
 * Từ chối khi ID trùng/không hợp lệ, thiếu cha, có vòng lặp hoặc bản ghi `message` sai cấu trúc.
 * Tệp tuyến tính cũ (v1, không có id/parentId) vẫn được chấp nhận.
 */
function inspectRawEntries(rawEntries: RawEntry[]): RawInspection {
  const invalid = (): RawInspection => ({ valid: false, branch: activeRawBranch(rawEntries) })
  const byId = new Map<string, RawEntry>()
  for (const entry of rawEntries) {
    if (entry.id !== undefined && (typeof entry.id !== 'string' || !entry.id)) return invalid()
    if (typeof entry.id === 'string' && entry.id) {
      if (byId.has(entry.id)) return invalid()
      byId.set(entry.id, entry)
    }
  }
  const hasParentChain = rawEntries.some((entry) => typeof entry.id === 'string' && entry.id && entry.parentId !== undefined)
  if (!hasParentChain) {
    // Định dạng tuyến tính cũ: chỉ cần bản ghi message đúng cấu trúc.
    const valid = rawEntries.every((entry) => entry.type !== 'message' || (isRecord(entry.message) && typeof entry.message.role === 'string'))
    return { valid, branch: valid ? rawEntries : activeRawBranch(rawEntries) }
  }
  // Định dạng cây Pi v2/v3: mọi bản ghi phải có id và parentId trỏ tới bản ghi có thật, không vòng lặp.
  for (const entry of rawEntries) {
    if (typeof entry.id !== 'string' || !entry.id) return invalid()
    if (entry.parentId !== null && entry.parentId !== undefined && typeof entry.parentId !== 'string') return invalid()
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
  /** Kích thước byte đã ghi thành công; lệch nghĩa là lần ghi trước bị dở (S2). */
  private persistedBytes = 0
  readonly readOnly: boolean
  readonly migrated: boolean

  private constructor(
    private readonly filePath: string,
    header: SessionLogHeader,
    entries: SessionLogEntry[],
    opts: { persisted: boolean; readOnly?: boolean; migrated?: boolean; persistedBytes?: number }
  ) {
    this.header = header
    this.entries = entries
    this.persisted = opts.persisted
    this.persistedBytes = opts.persistedBytes ?? 0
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
    let rawText: string
    try {
      rawText = readFileSync(filePath, 'utf8')
    } catch {
      throw coded('session_corrupt', 'Không đọc được bản ghi hội thoại')
    }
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
    const inspection = inspectRawEntries(rawEntries)
    const branch = inspection.valid ? inspection.branch : activeRawBranch(rawEntries)
    const converted = convertBranch(branch)

    if (hadCorruptLine || !inspection.valid) {
      // Không crash và không ghi đè tệp hỏng: mở chế độ chỉ đọc với các dòng đọc được.
      return new NexGraphSessionLog(filePath, header, converted, {
        persisted: true, readOnly: true, migrated: false, persistedBytes: statSync(filePath).size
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
          persisted: true, readOnly: false, migrated: true, persistedBytes: Buffer.byteLength(serialized, 'utf8')
        })
      } catch {
        // Không ghi được (ví dụ đĩa chỉ đọc): mở chế độ chỉ đọc, không crash.
        return new NexGraphSessionLog(filePath, header, converted, {
          persisted: true, readOnly: true, migrated: false, persistedBytes: statSync(filePath).size
        })
      }
    }

    return new NexGraphSessionLog(filePath, header, converted, {
      persisted: true, readOnly: false, migrated: false, persistedBytes: statSync(filePath).size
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
      persisted: true, readOnly: false, persistedBytes: Buffer.byteLength(serialized, 'utf8')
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

  private append(entry: SessionLogEntry): string {
    this.assertWritable()
    // S2: chỉ cập nhật bộ nhớ sau khi ghi đĩa thành công. Nếu lần ghi trước để lại tệp dở
    // (kích thước lệch) hoặc tệp biến mất, dựng lại toàn bộ từ trạng thái đã xác nhận thay vì
    // nối vào đuôi hỏng (bảo vệ S1).
    const complete = this.persisted && this.fileSize() === this.persistedBytes
    if (complete) {
      appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
    } else {
      mkdirSync(join(this.filePath, '..'), { recursive: true, mode: 0o700 })
      const serialized = serializeLog(this.header, [...this.entries, entry])
      writeAtomic(this.filePath, serialized)
      this.persistedBytes = Buffer.byteLength(serialized, 'utf8')
    }
    if (complete) {
      this.persistedBytes += Buffer.byteLength(`${JSON.stringify(entry)}\n`, 'utf8')
    }
    this.persisted = true
    this.entries.push(entry)
    this.byId.set(entry.id, entry)
    this.leafId = entry.id
    if (entry.type === 'oc_session') this.ocId = entry.ocId
    return entry.id
  }

  private fileSize(): number {
    try {
      return statSync(this.filePath).size
    } catch {
      return -1
    }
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
}
