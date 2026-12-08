import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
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
  readonly readOnly: boolean
  readonly migrated: boolean

  private constructor(
    private readonly filePath: string,
    header: SessionLogHeader,
    entries: SessionLogEntry[],
    opts: { persisted: boolean; readOnly?: boolean; migrated?: boolean }
  ) {
    this.header = header
    this.entries = entries
    this.persisted = opts.persisted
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
    const branch = activeRawBranch(rawEntries)
    const converted = convertBranch(branch)

    if (hadCorruptLine) {
      // Không crash và không ghi đè tệp hỏng: mở chế độ chỉ đọc với các dòng đọc được.
      return new NexGraphSessionLog(filePath, header, converted, { persisted: true, readOnly: true, migrated: false })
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
        writeAtomic(filePath, serializeLog(migratedHeader, converted))
        return new NexGraphSessionLog(filePath, migratedHeader, converted, { persisted: true, readOnly: false, migrated: true })
      } catch {
        // Không ghi được (ví dụ đĩa chỉ đọc): mở chế độ chỉ đọc, không crash.
        return new NexGraphSessionLog(filePath, header, converted, { persisted: true, readOnly: true, migrated: false })
      }
    }

    return new NexGraphSessionLog(filePath, header, converted, { persisted: true, readOnly: false, migrated: false })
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
    writeAtomic(filePath, serializeLog(header, copied))
    return new NexGraphSessionLog(filePath, header, copied, { persisted: true, readOnly: false })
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
    this.entries.push(entry)
    this.byId.set(entry.id, entry)
    this.leafId = entry.id
    if (entry.type === 'oc_session') this.ocId = entry.ocId
    if (!this.persisted || !existsSync(this.filePath)) {
      mkdirSync(join(this.filePath, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(this.filePath, serializeLog(this.header, this.entries), { encoding: 'utf8', mode: 0o600 })
      this.persisted = true
    } else {
      appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
    }
    return entry.id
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
