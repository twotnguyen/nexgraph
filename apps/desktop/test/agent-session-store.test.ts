import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionStore, type SessionScope } from '../src/main/features/agent/session-store'
import { transcript } from '../src/main/features/agent/session-transcript'

const roots: string[] = []
function setup() {
  const base = mkdtempSync(join(tmpdir(), 'ng-durable-'))
  roots.push(base)
  const project = join(base, 'Đồ án')
  mkdirSync(project)
  const scope: SessionScope = {
    projectId: 'p1', root: realpathSync.native(project), provider: 'provider-a', baseUrl: 'https://ai.example/v1', account: 'account-a'
  }
  const dataDir = join(base, 'data')
  return { base, dataDir, scope, store: new SessionStore(dataDir) }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('persistent NexGraph session store (R2b)', () => {
  it('reopens the NexGraph JSONL conversation by ID and preserves an empty new conversation', async () => {
    const { store, dataDir, scope } = setup()
    const first = await store.open(scope, 'model-a')
    first.manager.appendMessage({ role: 'user', content: 'Explain login', timestamp: Date.now() })
    store.touch(first, 'model-a', 'Explain login')
    const id = first.record.id
    const reopened = await new SessionStore(dataDir).open(scope, 'model-b')
    expect(reopened.record.id).toBe(id)
    expect(reopened.manager.buildSessionContext().messages).toMatchObject([{ role: 'user', content: 'Explain login' }])
    const blank = await store.open(scope, 'model-a', undefined, true)
    expect(blank.record.id).not.toBe(id)
    expect(existsSync(blank.manager.getSessionFile())).toBe(false)
    const restoredBlank = await new SessionStore(dataDir).open(scope, 'model-a')
    expect(restoredBlank.record.id).toBe(blank.record.id)
    expect(restoredBlank.manager.buildSessionContext().messages).toEqual([])
  })

  it('forks an independent branch with the source title and model-visible history but no task', async () => {
    const { store, scope } = setup()
    const source = await store.open(scope, 'model-a')
    source.manager.appendMessage({ role: 'user', content: 'Original question', timestamp: 1 })
    store.touch(source, 'model-a', 'Original question')
    store.task(source, { id: randomUUID(), sessionId: source.record.id, status: 'completed', startedAt: 1, turns: 1,
      limits: { maxTurns: 2, maxDurationMs: 1000, maxTokens: 100 }, checkpointIds: ['a'.repeat(64)] })
    store.rename(scope, source.record.id, 'Named conversation')
    const before = readFileSync(source.manager.getSessionFile()!, 'utf8')

    const fork = await store.fork(scope, 'model-a', source.record.id)
    expect(fork.record.id).not.toBe(source.record.id)
    expect(fork.record.title).toBe('Named conversation')
    expect(fork.record.task).toBeUndefined()
    expect(fork.manager.buildSessionContext().messages).toMatchObject([{ role: 'user', content: 'Original question' }])
    fork.manager.appendMessage({ role: 'user', content: 'Fork only', timestamp: 2 })
    store.touch(fork, 'model-a')
    expect(readFileSync(source.manager.getSessionFile()!, 'utf8')).toBe(before)
    await expect(store.fork({ ...scope, account: 'other' }, 'model-a', source.record.id)).rejects.toMatchObject({ code: 'session_not_found' })
  })

  it('forks an empty conversation without needing a source JSONL file', async () => {
    const { store, scope } = setup()
    const source = await store.open(scope, 'model-a')
    const fork = await store.fork(scope, 'model-a', source.record.id)
    expect(fork.record.id).not.toBe(source.record.id)
    expect(fork.manager.buildSessionContext().messages).toEqual([])
  })

  it('refuses to fork a symlinked transcript outside the scoped store', async () => {
    const { store, scope, base } = setup()
    const source = await store.open(scope, 'model-a')
    source.manager.appendMessage({ role: 'user', content: 'secret', timestamp: 1 })
    store.touch(source, 'model-a')
    const path = source.manager.getSessionFile()!
    const external = join(base, 'external.jsonl')
    const original = readFileSync(path)
    writeFileSync(external, original)
    rmSync(path)
    symlinkSync(external, path)
    await expect(store.fork(scope, 'model-a', source.record.id)).rejects.toMatchObject({ code: 'session_corrupt' })
    expect(readFileSync(external)).toEqual(original)
  })

  it.each(['projectId', 'root', 'provider', 'baseUrl', 'account'] as const)('isolates a session when %s changes', async (field) => {
    const { store, scope, base } = setup()
    const original = await store.open(scope, 'model-a')
    original.manager.appendMessage({ role: 'user', content: 'private project history', timestamp: Date.now() })
    store.touch(original, 'model-a')
    const otherRoot = join(base, 'other')
    mkdirSync(otherRoot)
    const other = { ...scope, [field]: field === 'root' ? realpathSync.native(otherRoot) : scope[field] + '-other' }
    expect(store.list(other)).toEqual([])
    await expect(store.open(other, 'model-a', original.record.id)).rejects.toMatchObject({ code: 'session_not_found' })
  })

  it('marks a persisted running task cancelled after an application restart, including its manifest', async () => {
    const { store, dataDir, scope } = setup()
    const session = await store.open(scope, 'model-a')
    session.manager.appendMessage({ role: 'user', content: 'work', timestamp: Date.now() })
    const task = {
      id: randomUUID(), sessionId: session.record.id, status: 'running' as const, startedAt: Date.now(), turns: 2,
      limits: { maxTurns: 10, maxDurationMs: 10000, maxTokens: 5000 }
    }
    store.task(session, task)
    const restored = await new SessionStore(dataDir).open(scope, 'model-a')
    expect(restored.record.task).toMatchObject({ id: task.id, status: 'cancelled', finishedAt: expect.any(Number) })
    expect(JSON.parse(readFileSync(join(session.directory, 'tasks', task.id + '.json'), 'utf8')).status).toBe('cancelled')
  })

  it('rejects a transcript whose header belongs to another root and leaves the original bytes intact', async () => {
    const { store, scope } = setup()
    const session = await store.open(scope, 'model-a')
    session.manager.appendMessage({ role: 'user', content: 'private', timestamp: Date.now() })
    store.touch(session, 'model-a')
    const file = session.manager.getSessionFile()!
    const original = readFileSync(file, 'utf8')
    const lines = original.split('\n')
    const header = JSON.parse(lines[0])
    lines[0] = JSON.stringify({ ...header, cwd: 'another project' })
    const tampered = lines.join('\n')
    writeFileSync(file, tampered)
    await expect(store.open(scope, 'model-a')).rejects.toMatchObject({ code: 'session_corrupt' })
    expect(readFileSync(file, 'utf8')).toBe(tampered)
  })

  it('refuses a malformed index rather than silently replacing conversation metadata', async () => {
    const { store, scope } = setup()
    await store.open(scope, 'model-a')
    const file = join(store.directory(scope), 'index.json')
    writeFileSync(file, '{broken')
    expect(() => store.list(scope)).toThrow(expect.objectContaining({ code: 'session_corrupt' }))
    await expect(store.open(scope, 'model-a')).rejects.toMatchObject({ code: 'session_corrupt' })
    expect(readFileSync(file, 'utf8')).toBe('{broken')
  })

  it('does not recreate a missing populated transcript and deletes the canonical file when requested', async () => {
    const { store, scope } = setup()
    const session = await store.open(scope, 'model-a')
    session.manager.appendMessage({ role: 'user', content: 'private', timestamp: Date.now() })
    store.touch(session, 'model-a')
    const file = session.manager.getSessionFile()!
    const bytes = readFileSync(file)
    rmSync(file)
    await expect(store.open(scope, 'model-a')).rejects.toMatchObject({ code: 'session_missing' })
    writeFileSync(file, bytes)
    store.remove(scope, session.record.id)
    expect(existsSync(file)).toBe(false)
    expect(store.list(scope)).toEqual([])
    await expect(store.open(scope, 'model-a', '../foreign')).rejects.toMatchObject({ code: 'bad_param' })
  })

  it('lưu bền vững ocId cùng phiên và truyền forkFromOcId khi tách nhánh', async () => {
    const { store, dataDir, scope } = setup()
    const first = await store.open(scope, 'model-a')
    first.manager.appendMessage({ role: 'user', content: 'Ghi nhớ ALPHA-999', timestamp: 1 })
    store.setOcId(first, 'ses_opencode_123')
    store.touch(first, 'model-a', 'Ghi nhớ ALPHA-999')

    const reopened = await new SessionStore(dataDir).open(scope, 'model-a', first.record.id)
    expect(reopened.record.ocId).toBe('ses_opencode_123')
    expect(reopened.manager.getOcId()).toBe('ses_opencode_123')

    const forked = await store.fork(scope, 'model-a', first.record.id)
    expect(forked.forkFromOcId).toBe('ses_opencode_123')
    expect(forked.record.ocId).toBeUndefined()
  })

  it('tự động di trú 1 lần tệp JSONL Pi cũ sang định dạng NexGraph và giữ nguyên lịch sử hiển thị', async () => {
    const { store, dataDir, scope } = setup()
    const id = randomUUID()
    const dir = store.directory(scope)
    mkdirSync(dir, { recursive: true })
    const fileName = `2026-11-20T00-00-00-000Z_${id}.jsonl`
    const filePath = join(dir, fileName)
    const piLines = [
      JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-11-20T00:00:00.000Z', cwd: scope.root }),
      JSON.stringify({ type: 'model_change', id: 'e1', parentId: null, timestamp: '2026-11-20T00:00:01.000Z', provider: 'openai', modelId: 'gpt-5' }),
      JSON.stringify({ type: 'custom', id: 'e2', parentId: 'e1', timestamp: '2026-11-20T00:00:02.000Z', customType: 'nexgraph_input', data: { text: 'Hàm login ở đâu?' } }),
      JSON.stringify({ type: 'message', id: 'e3', parentId: 'e2', timestamp: '2026-11-20T00:00:02.000Z', message: { role: 'user', content: 'Hàm login ở đâu? (prompt gốc)', timestamp: 1700000002000 } }),
      JSON.stringify({ type: 'message', id: 'e4', parentId: 'e3', timestamp: '2026-11-20T00:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Ở src/auth.ts' }], timestamp: 1700000005000 } }),
      JSON.stringify({ type: 'custom', id: 'e5', parentId: 'e4', timestamp: '2026-11-20T00:00:05.000Z', customType: 'nexgraph_result', data: { text: 'Ở [[src/auth.ts:1-10]]', citations: [], tools: [] } }),
      JSON.stringify({ type: 'compaction', id: 'e6', parentId: 'e5', timestamp: '2026-11-20T00:01:00.000Z', summary: 'Đã tóm tắt phiên', firstKeptEntryId: 'e3', tokensBefore: 5000 })
    ]
    writeFileSync(filePath, `${piLines.join('\n')}\n`)
    writeFileSync(join(dir, 'index.json'), JSON.stringify({
      version: 1,
      scope: dir.split(/[/\\]/).at(-1),
      activeId: id,
      sessions: [{ id, title: 'Phiên Pi cũ', provider: scope.provider, baseUrl: scope.baseUrl, model: 'gpt-5', createdAt: 1, updatedAt: 2, messageCount: 2, file: fileName }]
    }))

    const firstOpen = await new SessionStore(dataDir).open(scope, 'model-a', id)
    expect(firstOpen.readOnly).toBe(false)
    expect(firstOpen.manager.migrated).toBe(true)
    const migratedHeader = JSON.parse(readFileSync(filePath, 'utf8').split('\n')[0])
    expect(migratedHeader).toMatchObject({ type: 'session', format: 'nexgraph', migratedFrom: 'pi', id, cwd: scope.root })
    const msgs = transcript(firstOpen, (t) => t)
    expect(msgs.map((m) => ({ role: m.role, text: m.text }))).toEqual([
      { role: 'user', text: 'Hàm login ở đâu?' },
      { role: 'assistant', text: 'Ở [[src/auth.ts:1-10]]' }
    ])

    // Mở lại lần hai: đã ở định dạng NexGraph nên không di trú lại.
    const secondOpen = await new SessionStore(dataDir).open(scope, 'model-a', id)
    expect(secondOpen.manager.migrated).toBe(false)
    expect(secondOpen.readOnly).toBe(false)
  })

  it('tệp JSONL Pi cũ có dòng hỏng ở phần thân: mở chế độ chỉ đọc (không crash, không ghi đè đĩa)', async () => {
    const { store, dataDir, scope } = setup()
    const id = randomUUID()
    const dir = store.directory(scope)
    mkdirSync(dir, { recursive: true })
    const fileName = `2026-11-20T00-00-00-000Z_${id}.jsonl`
    const filePath = join(dir, fileName)
    const brokenContent = [
      JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-11-20T00:00:00.000Z', cwd: scope.root }),
      JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-11-20T00:00:01.000Z', message: { role: 'user', content: 'Tin nhắn còn nguyên', timestamp: 1 } }),
      '{"type":"message","id":"m2", TRUNCATED_JSON'
    ].join('\n') + '\n'
    writeFileSync(filePath, brokenContent)
    writeFileSync(join(dir, 'index.json'), JSON.stringify({
      version: 1,
      scope: dir.split(/[/\\]/).at(-1),
      activeId: id,
      sessions: [{ id, title: 'Phiên hỏng', provider: scope.provider, baseUrl: scope.baseUrl, model: 'gpt-5', createdAt: 1, updatedAt: 2, messageCount: 1, file: fileName }]
    }))

    const opened = await new SessionStore(dataDir).open(scope, 'model-a', id)
    expect(opened.readOnly).toBe(true)
    expect(opened.record.readOnly).toBe(true)
    // Giữ nguyên byte tệp hỏng trên đĩa, vẫn đọc được tin nhắn hợp lệ để hiển thị.
    expect(readFileSync(filePath, 'utf8')).toBe(brokenContent)
    expect(transcript(opened, (t) => t)).toMatchObject([{ role: 'user', text: 'Tin nhắn còn nguyên' }])
    expect(() => opened.manager.appendMessage({ role: 'user', content: 'ghi mới' })).toThrow(expect.objectContaining({ code: 'session_readonly' }))
  })
})
