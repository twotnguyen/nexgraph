import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import type { AgentSessionInfo, AgentTask } from '@nexgraph/contracts/agent-types'
import { writeJson } from '../../platform/settings'
import { NexGraphSessionLog } from './session-log'

export type SessionScope = {
  projectId: string
  root: string
  provider: string
  baseUrl: string
  account: string
}

type SessionRecord = AgentSessionInfo & {
  file: string
  task?: AgentTask
  /** ID phiên OpenCode gắn với hội thoại này (bền vững trong opencode.db qua restart sidecar). */
  ocId?: string
  /** Tệp JSONL Pi cũ bị hỏng một phần và không thể di trú: mở ở chế độ chỉ đọc. */
  readOnly?: boolean
}
type SessionIndex = { version: 1; scope: string; activeId: string | null; sessions: SessionRecord[] }
export type StoredSession = {
  scope: SessionScope
  directory: string
  record: SessionRecord
  manager: NexGraphSessionLog
  readOnly: boolean
  /** ID phiên OpenCode của phiên gốc khi vừa fork; dùng để gọi POST /api/session/:id/fork ở lượt đầu. */
  forkFromOcId?: string
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

export function sessionScopeId(scope: SessionScope): string {
  return createHash('sha256').update(JSON.stringify([
    scope.projectId, scope.root, scope.provider, scope.baseUrl, scope.account
  ])).digest('hex')
}

function assertSafeSessionFile(directory: string, path: string): void {
  if (lstatSync(path).isSymbolicLink()) {
    throw failure('session_corrupt', 'Đường dẫn hội thoại nằm ngoài kho dữ liệu')
  }
  const canonical = realpathSync.native(path)
  const inside = relative(realpathSync.native(directory), canonical)
  if (inside.startsWith(`..${sep}`) || inside === '..') {
    throw failure('session_corrupt', 'Đường dẫn hội thoại nằm ngoài kho dữ liệu')
  }
}

/**
 * Kho hội thoại JSONL riêng của NexGraph (ADR 0029 — R2b).
 * Lưu metadata, ánh xạ `ocId` ↔ phiên OpenCode, kết quả tác vụ và di trú một lần tệp Pi cũ.
 */
export class SessionStore {
  constructor(private readonly dataDir: string, _unusedLegacySdk?: unknown) {}

  directory(scope: SessionScope): string {
    return join(this.dataDir, 'agent', 'sessions', sessionScopeId(scope))
  }

  private index(scope: SessionScope): SessionIndex {
    const key = sessionScopeId(scope)
    let raw: string
    try { raw = readFileSync(join(this.directory(scope), 'index.json'), 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, scope: key, activeId: null, sessions: [] }
      throw error
    }
    let value: SessionIndex
    try { value = JSON.parse(raw) as SessionIndex } catch {
      throw failure('session_corrupt', 'Danh sách hội thoại bị hỏng. Chưa thay đổi dữ liệu đã lưu.')
    }
    if (!value || typeof value !== 'object' || value.version !== 1 || value.scope !== key || !Array.isArray(value.sessions) ||
      (value.activeId !== null && (!ID.test(value.activeId) || !value.sessions.some((item) => item?.id === value.activeId))) ||
      new Set(value.sessions.map((item) => item?.id)).size !== value.sessions.length ||
      value.sessions.some((item) => !item || !ID.test(item.id) || typeof item.file !== 'string' || basename(item.file) !== item.file ||
        !item.file.endsWith(`_${item.id}.jsonl`) || typeof item.title !== 'string' || typeof item.createdAt !== 'number' ||
        !Number.isFinite(item.createdAt) || !Number.isFinite(item.updatedAt) || typeof item.model !== 'string' ||
        !Number.isSafeInteger(item.messageCount) || item.messageCount < 0 || item.provider !== scope.provider || item.baseUrl !== scope.baseUrl ||
        (item.ocId !== undefined && (typeof item.ocId !== 'string' || !item.ocId || item.ocId.length > 256)) ||
        (item.readOnly !== undefined && typeof item.readOnly !== 'boolean') ||
        (item.task && (!ID.test(item.task.id) || item.task.sessionId !== item.id)))) {
      throw failure('session_corrupt', 'Hội thoại không khớp dự án hoặc tài khoản đang chọn.')
    }
    return value
  }

  private save(scope: SessionScope, index: SessionIndex): void {
    mkdirSync(this.directory(scope), { recursive: true, mode: 0o700 })
    writeJson(join(this.directory(scope), 'index.json'), index)
  }

  list(scope: SessionScope): AgentSessionInfo[] {
    return this.index(scope).sessions.map(({ file: _file, task: _task, ocId: _ocId, readOnly: _readOnly, ...info }) => info)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async open(scope: SessionScope, model: string, requestedId?: string, forceNew = false): Promise<StoredSession> {
    if (requestedId !== undefined && !ID.test(requestedId)) throw failure('bad_param', 'Mã hội thoại không hợp lệ')
    const index = this.index(scope)
    let record = forceNew ? undefined : index.sessions.find((item) => item.id === (requestedId ?? index.activeId))
    if (requestedId && !record) throw failure('session_not_found', 'Hội thoại không thuộc dự án và tài khoản đang chọn')
    const directory = this.directory(scope)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    let manager: NexGraphSessionLog
    if (record && existsSync(join(directory, record.file))) {
      const path = join(directory, record.file)
      assertSafeSessionFile(directory, path)
      manager = NexGraphSessionLog.open(path, directory, scope.root, record.id)
      const existingOcId = manager.getOcId()
      if (!record.ocId && existingOcId) record.ocId = existingOcId
      if (manager.readOnly) record.readOnly = true
      else delete record.readOnly
    } else {
      if (record && record.messageCount > 0) throw failure('session_missing', 'Tệp hội thoại đã lưu bị thiếu')
      manager = NexGraphSessionLog.create(scope.root, directory, {
        id: record?.id ?? randomUUID(),
        ...(record?.ocId ? { ocId: record.ocId } : {})
      })
      const now = Date.now()
      const ensured = record ?? {
        id: manager.getSessionId(), title: 'Hội thoại mới', provider: scope.provider, baseUrl: scope.baseUrl,
        model, createdAt: now, updatedAt: now, messageCount: 0, file: basename(manager.getSessionFile())
      }
      ensured.file = basename(manager.getSessionFile())
      if (!index.sessions.some((item) => item.id === ensured.id)) index.sessions.push(ensured)
      record = ensured
    }
    if (record.task && (record.task.status === 'running' || record.task.status === 'waiting_approval')) {
      record.task = { ...record.task, status: 'cancelled', finishedAt: Date.now(), error: 'Ứng dụng đã đóng trước khi tác vụ hoàn tất' }
      const tasks = join(directory, 'tasks')
      mkdirSync(tasks, { recursive: true, mode: 0o700 })
      writeJson(join(tasks, `${record.task.id}.json`), record.task)
    }
    index.activeId = record.id
    this.save(scope, index)
    return { scope, directory, record, manager, readOnly: manager.readOnly }
  }

  async fork(scope: SessionScope, model: string, sourceId: string, ocId?: string): Promise<StoredSession> {
    const source = await this.open(scope, model, sourceId)
    const sourcePath = source.manager.getSessionFile()
    const id = randomUUID()
    if (existsSync(sourcePath)) assertSafeSessionFile(source.directory, sourcePath)
    const manager = existsSync(sourcePath)
      ? NexGraphSessionLog.forkFrom(sourcePath, scope.root, source.directory, { id, ...(ocId ? { ocId } : {}) })
      : NexGraphSessionLog.create(scope.root, source.directory, { id, ...(ocId ? { ocId } : {}) })
    const sourceLeaf = source.manager.getLeafId()
    if (sourceLeaf && !existsSync(sourcePath)) {
      manager.appendCustomEntry('nexgraph_fork')
    } else if (existsSync(sourcePath) && manager.getLeafId()) {
      manager.appendCustomEntry('nexgraph_fork')
    }
    const now = Date.now()
    const record: SessionRecord = {
      id, title: source.record.title, provider: scope.provider, baseUrl: scope.baseUrl,
      model: source.record.model, createdAt: now, updatedAt: now,
      messageCount: manager.messageCount(),
      file: basename(manager.getSessionFile()),
      ...(ocId ? { ocId } : {})
    }
    const index = this.index(scope)
    index.sessions.push(record)
    index.activeId = id
    this.save(scope, index)
    return {
      scope, directory: source.directory, record, manager, readOnly: false,
      ...(!ocId && source.record.ocId ? { forkFromOcId: source.record.ocId } : {})
    }
  }

  setOcId(session: StoredSession, ocId: string | null): void {
    const index = this.index(session.scope)
    const record = index.sessions.find((item) => item.id === session.record.id)
    if (!record) return
    if (ocId) record.ocId = ocId
    else delete record.ocId
    session.record = record
    if (!session.readOnly) {
      try { session.manager.appendOcSession(ocId) } catch { /* chỉ đọc thì chỉ giữ metadata */ }
    }
    this.save(session.scope, index)
  }

  touch(session: StoredSession, model: string, firstPrompt?: string): void {
    const index = this.index(session.scope)
    const record = index.sessions.find((item) => item.id === session.record.id)
    if (!record) throw failure('session_not_found', 'Hội thoại đã bị xóa')
    if (record.messageCount === 0 && firstPrompt && record.title === 'Hội thoại mới') record.title = firstPrompt.replace(/\s+/g, ' ').slice(0, 72)
    record.messageCount = session.manager.messageCount()
    record.model = model
    record.updatedAt = Date.now()
    if (session.record.task) record.task = session.record.task
    if (session.record.ocId) record.ocId = session.record.ocId
    session.record = record
    index.activeId = record.id
    this.save(session.scope, index)
  }

  task(session: StoredSession, task: AgentTask): void {
    session.record.task = task
    const tasks = join(session.directory, 'tasks')
    mkdirSync(tasks, { recursive: true, mode: 0o700 })
    writeJson(join(tasks, `${task.id}.json`), task)
    this.touch(session, session.record.model)
  }

  recordRollback(scope: SessionScope, taskId: string, checkpointIds: string[]): AgentTask {
    if (!ID.test(taskId)) throw failure('bad_param', 'Mã tác vụ không hợp lệ')
    const index = this.index(scope)
    const file = join(this.directory(scope), 'tasks', `${taskId}.json`)
    const task = JSON.parse(readFileSync(file, 'utf8')) as AgentTask
    const record = index.sessions.find((item) => item.id === task.sessionId)
    if (!record || task.id !== taskId) throw failure('task_not_found', 'Tác vụ không thuộc kho hội thoại đang chọn')
    const updated = { ...task, checkpointIds }
    writeJson(file, updated)
    if (record.task?.id === taskId) {
      record.task = updated
      this.save(scope, index)
    }
    return updated
  }

  rename(scope: SessionScope, id: string, title: string): void {
    if (!ID.test(id) || typeof title !== 'string' || !title.trim() || title.length > 160) throw failure('bad_param', 'Tên hội thoại phải dài từ 1 đến 160 ký tự')
    const index = this.index(scope)
    const record = index.sessions.find((item) => item.id === id)
    if (!record) throw failure('session_not_found', 'Không tìm thấy hội thoại')
    record.title = title.trim()
    record.updatedAt = Date.now()
    this.save(scope, index)
  }

  private ownedTaskFiles(scope: SessionScope, id: string): { tasks: AgentTask[]; transcriptFiles: { name: string; task: AgentTask }[] } {
    const directory = this.directory(scope)
    const tasksDir = join(directory, 'tasks')
    // S4: đọc và xác thực toàn bộ tác vụ TRƯỚC khi xóa bất kỳ tệp nào. Tác vụ hỏng không xác định
    // được chủ sở hữu thì dừng thao tác để không làm mất dữ liệu của phiên khác.
    const owned: { name: string; task: AgentTask }[] = []
    for (const name of existsSync(tasksDir) ? readdirSync(tasksDir) : []) {
      if (!/^[0-9a-f-]{36}\.json$/i.test(name)) continue
      const taskFile = join(tasksDir, name)
      let task: AgentTask
      try {
        task = JSON.parse(readFileSync(taskFile, 'utf8')) as AgentTask
      } catch {
        throw failure('session_corrupt', 'Tệp tác vụ bị hỏng. Chưa thay đổi dữ liệu đã lưu.')
      }
      if (!task || typeof task !== 'object' || !ID.test(task.id) || task.id !== name.slice(0, -5) ||
          typeof task.sessionId !== 'string') {
        throw failure('session_corrupt', 'Tệp tác vụ bị hỏng. Chưa thay đổi dữ liệu đã lưu.')
      }
      if (task.sessionId === id) owned.push({ name, task })
    }
    return { tasks: owned.map((item) => item.task), transcriptFiles: owned }
  }

  private sessionTranscripts(scope: SessionScope, id: string, recordFile?: string): string[] {
    const directory = this.directory(scope)
    const names = new Set<string>()
    if (recordFile) names.add(recordFile)
    try {
      for (const name of readdirSync(directory)) {
        if (name.endsWith(`_${id}.jsonl`) && basename(name) === name) names.add(name)
      }
    } catch { /* thư mục chưa có */ }
    return [...names].map((name) => join(directory, name))
  }

  remove(scope: SessionScope, id: string): void {
    if (!ID.test(id)) throw failure('bad_param', 'Mã hội thoại không hợp lệ')
    const directory = this.directory(scope)
    const index = this.index(scope)
    const record = index.sessions.find((item) => item.id === id)
    const { tasks, transcriptFiles } = this.ownedTaskFiles(scope, id)
    const transcripts = this.sessionTranscripts(scope, id, record?.file)
    const checkpoints = join(directory, 'checkpoints', 'checkpoints', createHash('sha256').update(scope.root).digest('hex'))
    const hasOrphans = transcripts.length > 0 || transcriptFiles.length > 0 ||
      tasks.some((task) => existsSync(join(checkpoints, `${createHash('sha256').update(task.id).digest('hex')}.json`)))
    if (!record) {
      // S4: lượt trước đã cập nhật index nhưng lỗi khi dọn tệp. Tiếp tục dọn đúng tệp còn sót
      // thay vì trả `session_not_found`, để thao tác xóa có thể thử lại và hoàn tất.
      if (!hasOrphans) throw failure('session_not_found', 'Không tìm thấy hội thoại')
    }
    if (record) {
      // Cập nhật index trước: lỗi ghi index thì chưa xóa tệp nào (thử lại được); lỗi xóa tệp sau đó
      // cũng không để lại mục index trỏ tới tệp đã mất, và lần gọi sau dọn tiếp tệp mồ côi.
      const next: SessionIndex = {
        ...index,
        sessions: index.sessions.filter((item) => item.id !== id),
        activeId: index.activeId === id ? null : index.activeId
      }
      this.save(scope, next)
    }
    // Thứ tự dọn: checkpoint trước (còn task file để lần sau tìm lại được), rồi task, rồi JSONL.
    const cleanup = [
      ...tasks.map((task) => join(checkpoints, `${createHash('sha256').update(task.id).digest('hex')}.json`)),
      ...transcriptFiles.map((item) => join(directory, 'tasks', item.name)),
      ...transcripts
    ]
    for (const file of cleanup) {
      try {
        unlinkSync(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
}
