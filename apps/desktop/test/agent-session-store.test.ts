import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionStore, type SessionScope } from '../src/main/features/agent/session-store'
import { transcript } from '../src/main/features/agent/session-transcript'

const fsState = vi.hoisted(() => ({ beforeAppend: null as (() => void) | null, partialAppendBytes: null as number | null, failUnlink: null as ((path: string) => boolean) | null, forceSymlinkPath: null as string | null }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    lstatSync: ((file: Parameters<typeof actual.lstatSync>[0], options?: Parameters<typeof actual.lstatSync>[1]) => {
      const stat = actual.lstatSync(file, options as never)
      if (fsState.forceSymlinkPath && String(file) === fsState.forceSymlinkPath) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { isSymbolicLink: () => true })
      }
      return stat
    }) as typeof actual.lstatSync,
    appendFileSync: ((file: Parameters<typeof actual.appendFileSync>[0], data: Parameters<typeof actual.appendFileSync>[1], options: Parameters<typeof actual.appendFileSync>[2]) => {
      const hook = fsState.beforeAppend
      fsState.beforeAppend = null
      hook?.()
      if (fsState.partialAppendBytes !== null) {
        const bytes = fsState.partialAppendBytes
        fsState.partialAppendBytes = null
        actual.appendFileSync(file, Buffer.from(String(data), 'utf8').subarray(0, bytes), options)
        throw Object.assign(new Error('mô phỏng ghi dở'), { code: 'EIO' })
      }
      return actual.appendFileSync(file, data, options)
    }) as typeof actual.appendFileSync,
    unlinkSync: ((file: Parameters<typeof actual.unlinkSync>[0]) => {
      if (fsState.failUnlink?.(String(file))) {
        throw Object.assign(new Error('mô phỏng lỗi xóa'), { code: 'EIO' })
      }
      return actual.unlinkSync(file)
    }) as typeof actual.unlinkSync
  }
})

const settingsState = vi.hoisted(() => ({ failIndexSave: false }))
vi.mock('../src/main/platform/settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/platform/settings')>()
  return {
    ...actual,
    writeJson: (file: string, value: Record<string, unknown>) => {
      if (settingsState.failIndexSave && file.endsWith('index.json')) {
        throw Object.assign(new Error('mô phỏng lỗi ghi index'), { code: 'EIO' })
      }
      actual.writeJson(file, value)
    }
  }
})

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
      checkpointIds: ['a'.repeat(64)] })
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
      id: randomUUID(), sessionId: session.record.id, status: 'running' as const, startedAt: Date.now(), turns: 2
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

  const writePiTree = (store: SessionStore, scope: SessionScope, entries: Record<string, unknown>[], version = 3) => {
    const id = randomUUID()
    const dir = store.directory(scope)
    mkdirSync(dir, { recursive: true })
    const fileName = `2026-11-20T00-00-00-000Z_${id}.jsonl`
    const filePath = join(dir, fileName)
    const content = [
      JSON.stringify({ type: 'session', version, id, timestamp: '2026-11-20T00:00:00.000Z', cwd: scope.root }),
      ...entries.map((entry) => JSON.stringify(entry))
    ].join('\n') + '\n'
    writeFileSync(filePath, content)
    writeFileSync(join(dir, 'index.json'), JSON.stringify({
      version: 1,
      scope: dir.split(/[/\\]/).at(-1),
      activeId: id,
      sessions: [{ id, title: 'Phiên Pi', provider: scope.provider, baseUrl: scope.baseUrl, model: 'gpt-5', createdAt: 1, updatedAt: 2, messageCount: 1, file: fileName }]
    }))
    return { id, filePath, content }
  }

  it('S1: tệp cây Pi thiếu cha mở chỉ đọc, giữ nguyên từng byte qua hai lần mở', async () => {
    const { store, dataDir, scope } = setup()
    const { id, filePath, content } = writePiTree(store, scope, [
      { type: 'message', id: 'm1', parentId: null, timestamp: '2026-11-20T00:00:01.000Z', message: { role: 'user', content: 'gốc', timestamp: 1 } },
      { type: 'message', id: 'm2', parentId: 'thieu-cha', timestamp: '2026-11-20T00:00:02.000Z', message: { role: 'assistant', content: 'mồ côi', timestamp: 2 } }
    ])
    const first = await new SessionStore(dataDir).open(scope, 'model-a', id)
    expect(first.readOnly).toBe(true)
    expect(first.manager.migrated).toBe(false)
    expect(readFileSync(filePath, 'utf8')).toBe(content)
    const second = await new SessionStore(dataDir).open(scope, 'model-a', id)
    expect(second.readOnly).toBe(true)
    expect(second.manager.migrated).toBe(false)
    expect(readFileSync(filePath, 'utf8')).toBe(content)
  })

  it('S1: ID trùng, vòng lặp và message sai cấu trúc đều mở chỉ đọc, không ghi đè', async () => {
    const cases: Record<string, Record<string, unknown>[]> = {
      'ID trùng': [
        { type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: 'a', timestamp: 1 } },
        { type: 'message', id: 'm1', parentId: 'm1', message: { role: 'assistant', content: 'b', timestamp: 2 } }
      ],
      'vòng lặp': [
        { type: 'message', id: 'm1', parentId: 'm2', message: { role: 'user', content: 'a', timestamp: 1 } },
        { type: 'message', id: 'm2', parentId: 'm1', message: { role: 'assistant', content: 'b', timestamp: 2 } }
      ],
      'message sai cấu trúc': [
        { type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: 'a', timestamp: 1 } },
        { type: 'message', id: 'm2', parentId: 'm1', message: { content: 'thiếu role' } }
      ]
    }
    for (const [label, entries] of Object.entries(cases)) {
      const { store, dataDir, scope } = setup()
      const { id, filePath, content } = writePiTree(store, scope, entries)
      const opened = await new SessionStore(dataDir).open(scope, 'model-a', id)
      expect(opened.readOnly, label).toBe(true)
      expect(opened.manager.migrated, label).toBe(false)
      await new SessionStore(dataDir).open(scope, 'model-a', id)
      expect(readFileSync(filePath, 'utf8'), label).toBe(content)
    }
  })

  it('S1: cây Pi v3 thiếu khóa parentId hoặc parentId rỗng mở chỉ đọc, không ghi đè', async () => {
    const variants: Record<string, Record<string, unknown>> = {
      'thiếu khóa parentId': { type: 'message', id: 'b', timestamp: '2026-11-20T00:00:02.000Z', message: { role: 'assistant', content: 'B', timestamp: 2 } },
      'parentId rỗng': { type: 'message', id: 'b', parentId: '', timestamp: '2026-11-20T00:00:02.000Z', message: { role: 'assistant', content: 'B', timestamp: 2 } },
    }
    for (const [label, second] of Object.entries(variants)) {
      const { store, dataDir, scope } = setup()
      const { id, filePath, content } = writePiTree(store, scope, [
        { type: 'message', id: 'a', parentId: null, timestamp: '2026-11-20T00:00:01.000Z', message: { role: 'user', content: 'A', timestamp: 1 } },
        second
      ])
      const first = await new SessionStore(dataDir).open(scope, 'model-a', id)
      expect(first.readOnly, label).toBe(true)
      expect(first.manager.migrated, label).toBe(false)
      expect(readFileSync(filePath, 'utf8'), label).toBe(content)
      const secondOpen = await new SessionStore(dataDir).open(scope, 'model-a', id)
      expect(secondOpen.readOnly, label).toBe(true)
      expect(secondOpen.manager.migrated, label).toBe(false)
      expect(readFileSync(filePath, 'utf8'), label).toBe(content)
    }
  })

  it('S1: cây v3 có B trỏ đúng A di trú một lần và còn cả A lẫn B', async () => {
    const { store, dataDir, scope } = setup()
    const { id } = writePiTree(store, scope, [
      { type: 'message', id: 'a', parentId: null, timestamp: '2026-11-20T00:00:01.000Z', message: { role: 'user', content: 'A', timestamp: 1 } },
      { type: 'message', id: 'b', parentId: 'a', timestamp: '2026-11-20T00:00:02.000Z', message: { role: 'assistant', content: 'B', timestamp: 2 } }
    ])
    const first = await new SessionStore(dataDir).open(scope, 'model-a', id)
    expect(first.readOnly).toBe(false)
    expect(first.manager.migrated).toBe(true)
    expect(transcript(first, (text) => text).map((item) => item.text)).toEqual(['A', 'B'])
    const second = await new SessionStore(dataDir).open(scope, 'model-a', id)
    expect(second.manager.migrated).toBe(false)
    expect(transcript(second, (text) => text).map((item) => item.text)).toEqual(['A', 'B'])
  })

  it('S1: phiên v1 tuyến tính không có id/parentId vẫn di trú một lần', async () => {
    const { store, dataDir, scope } = setup()
    const { id } = writePiTree(store, scope, [
      { type: 'message', timestamp: '2026-11-20T00:00:01.000Z', message: { role: 'user', content: 'A', timestamp: 1 } },
      { type: 'message', timestamp: '2026-11-20T00:00:02.000Z', message: { role: 'assistant', content: 'B', timestamp: 2 } }
    ], 1)
    const first = await new SessionStore(dataDir).open(scope, 'model-a', id)
    expect(first.readOnly).toBe(false)
    expect(first.manager.migrated).toBe(true)
    expect(transcript(first, (text) => text).map((item) => item.text)).toEqual(['A', 'B'])
    const second = await new SessionStore(dataDir).open(scope, 'model-a', id)
    expect(second.manager.migrated).toBe(false)
    expect(transcript(second, (text) => text).map((item) => item.text)).toEqual(['A', 'B'])
  })

  it('S1: phiên cây hợp lệ di trú một lần và giữ đúng nhánh đang dùng', async () => {
    const { store, dataDir, scope } = setup()
    const { id } = writePiTree(store, scope, [
      { type: 'message', id: 'h', parentId: null, timestamp: '2026-11-20T00:00:01.000Z', message: { role: 'user', content: 'câu gốc', timestamp: 1 } },
      { type: 'message', id: 'm1', parentId: 'h', timestamp: '2026-11-20T00:00:02.000Z', message: { role: 'assistant', content: 'nhánh cũ', timestamp: 2 } },
      { type: 'message', id: 'm2', parentId: 'h', timestamp: '2026-11-20T00:00:03.000Z', message: { role: 'assistant', content: 'nhánh đang dùng', timestamp: 3 } }
    ])
    const first = await new SessionStore(dataDir).open(scope, 'model-a', id)
    expect(first.readOnly).toBe(false)
    expect(first.manager.migrated).toBe(true)
    expect(transcript(first, (text) => text).map((item) => item.text)).toEqual(['câu gốc', 'nhánh đang dùng'])
    const second = await new SessionStore(dataDir).open(scope, 'model-a', id)
    expect(second.manager.migrated).toBe(false)
    expect(transcript(second, (text) => text).map((item) => item.text)).toEqual(['câu gốc', 'nhánh đang dùng'])
  })

  it('S2: mở tệp thiếu LF cuối rồi ghi tiếp vẫn giữ đủ ba tin nhắn', async () => {
    const { store, scope, dataDir } = setup()
    const first = await store.open(scope, 'model-a')
    const file = first.manager.getSessionFile()!
    first.manager.appendMessage({ role: 'user', content: 'A', timestamp: 1 })
    first.manager.appendMessage({ role: 'assistant', content: 'B', timestamp: 2 })
    store.touch(first, 'model-a')
    writeFileSync(file, readFileSync(file).subarray(0, -1))
    const second = await new SessionStore(dataDir).open(scope, 'model-a', first.record.id)
    second.manager.appendMessage({ role: 'user', content: 'C', timestamp: 3 })
    const third = await new SessionStore(dataDir).open(scope, 'model-a', first.record.id)
    expect(third.manager.buildSessionContext().messages.map((m) => m.content)).toEqual(['A', 'B', 'C'])
  })

  it('S2: writer đang ghi không bị cướp khóa dù thời gian giữ khóa đã quá 30 giây', async () => {
    const { store, scope, dataDir } = setup()
    const first = await store.open(scope, 'model-a')
    first.manager.appendMessage({ role: 'user', content: 'A', timestamp: 1 })
    store.touch(first, 'model-a')
    const second = await new SessionStore(dataDir).open(scope, 'model-a', first.record.id)
    const appendC = () => second.manager.appendMessage({ role: 'user', content: 'C', timestamp: 3 })
    const overlap = vi.fn(() => {
      utimesSync(first.manager.getSessionFile()! + '.lock', 1, 1)
      expect(appendC).toThrow(expect.objectContaining({ code: 'session_busy' }))
    })
    fsState.beforeAppend = overlap
    first.manager.appendMessage({ role: 'assistant', content: 'B', timestamp: 2 })
    expect(overlap).toHaveBeenCalledOnce()
    appendC()
    const third = await new SessionStore(dataDir).open(scope, 'model-a', first.record.id)
    expect(third.manager.buildSessionContext().messages.map((m) => m.content)).toEqual(['A', 'B', 'C'])
  })

  it('S2: thu hồi khóa khi xác nhận tiến trình chủ đã kết thúc', async () => {
    const { store, scope } = setup()
    const { manager } = await store.open(scope, 'model-a')
    manager.appendMessage({ role: 'user', content: 'A', timestamp: 1 })
    const lock = manager.getSessionFile()! + '.lock'
    mkdirSync(lock)
    writeFileSync(join(lock, '1234-' + randomUUID()), '')
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
    })
    try {
      manager.appendMessage({ role: 'assistant', content: 'B', timestamp: 2 })
      expect(probe).toHaveBeenCalledWith(1234, 0)
      expect(existsSync(lock)).toBe(false)
    } finally {
      probe.mockRestore()
    }
  })

  it('S2: lần ghi đầu lỗi không cập nhật bộ nhớ; ghi lại thành công mới lưu', async () => {
    const { store, dataDir, scope } = setup()
    const session = await store.open(scope, 'model-a')
    const file = session.manager.getSessionFile()!
    mkdirSync(file)
    expect(() => session.manager.appendMessage({ role: 'user', content: 'A', timestamp: 1 })).toThrow()
    expect(session.manager.getLeafId()).toBeNull()
    expect(session.manager.messageCount()).toBe(0)
    rmSync(file, { recursive: true, force: true })
    session.manager.appendMessage({ role: 'user', content: 'A', timestamp: 1 })
    store.touch(session, 'model-a')
    const reopened = await new SessionStore(dataDir).open(scope, 'model-a')
    expect(reopened.manager.buildSessionContext().messages).toMatchObject([{ role: 'user', content: 'A' }])
  })

  it('S2: A thành công, B lỗi, C thành công — mở lại thấy A → C', async () => {
    const { store, dataDir, scope } = setup()
    const session = await store.open(scope, 'model-a')
    const file = session.manager.getSessionFile()!
    session.manager.appendMessage({ role: 'user', content: 'A', timestamp: 1 })
    const afterA = readFileSync(file)
    rmSync(file)
    mkdirSync(file)
    expect(() => session.manager.appendMessage({ role: 'assistant', content: 'B', timestamp: 2 })).toThrow()
    expect(session.manager.getLeafId()).not.toBeNull()
    rmSync(file, { recursive: true, force: true })
    writeFileSync(file, afterA)
    session.manager.appendMessage({ role: 'user', content: 'C', timestamp: 3 })
    store.touch(session, 'model-a')
    const reopened = await new SessionStore(dataDir).open(scope, 'model-a')
    expect(reopened.manager.buildSessionContext().messages).toMatchObject([
      { role: 'user', content: 'A' },
      { role: 'user', content: 'C' }
    ])
    expect(readFileSync(file, 'utf8')).not.toContain('"B"')
  })

  it('S2: lần ghi dở do chính manager để lại thì dựng lại toàn bộ trước khi ghi tiếp', async () => {
    const { store, dataDir, scope } = setup()
    const session = await store.open(scope, 'model-a')
    const file = session.manager.getSessionFile()!
    session.manager.appendMessage({ role: 'user', content: 'A', timestamp: 1 })
    fsState.partialAppendBytes = 24
    expect(() => session.manager.appendMessage({ role: 'assistant', content: 'B', timestamp: 2 })).toThrow()
    expect(readFileSync(file, 'utf8')).toContain('"type":"message"')
    session.manager.appendMessage({ role: 'user', content: 'C', timestamp: 3 })
    store.touch(session, 'model-a')
    const text = readFileSync(file, 'utf8')
    for (const line of text.trimEnd().split('\n').slice(1)) expect(() => JSON.parse(line)).not.toThrow()
    expect(text).not.toContain('"B"')
    const reopened = await new SessionStore(dataDir).open(scope, 'model-a')
    expect(reopened.manager.buildSessionContext().messages).toMatchObject([
      { role: 'user', content: 'A' },
      { role: 'user', content: 'C' }
    ])
  })

  it('S2: không ghi an toàn được thì từ chối C, giữ A → B và thử lại sau khi mở lại', async () => {
    const { store, dataDir, scope } = setup()
    const first = await store.open(scope, 'model-a')
    const id = first.record.id
    const file = first.manager.getSessionFile()!
    first.manager.appendMessage({ role: 'user', content: 'A', timestamp: 1 })
    store.touch(first, 'model-a')
    const second = await new SessionStore(dataDir).open(scope, 'model-a', id)
    first.manager.appendMessage({ role: 'assistant', content: 'B', timestamp: 2 })
    store.touch(first, 'model-a')
    const afterB = readFileSync(file)
    const lock = `${file}.lock`
    mkdirSync(lock, { recursive: true })
    try {
      expect(() => second.manager.appendMessage({ role: 'user', content: 'C', timestamp: 3 })).toThrow(
        expect.objectContaining({ code: 'session_busy' })
      )
      expect(readFileSync(file)).toEqual(afterB)
      rmSync(lock, { recursive: true, force: true })
      const third = await new SessionStore(dataDir).open(scope, 'model-a', id)
      expect(third.manager.buildSessionContext().messages.map((m) => m.content)).toEqual(['A', 'B'])
      third.manager.appendMessage({ role: 'user', content: 'C', timestamp: 3 })
      store.touch(third, 'model-a')
      const fourth = await new SessionStore(dataDir).open(scope, 'model-a', id)
      expect(fourth.manager.buildSessionContext().messages.map((m) => m.content)).toEqual(['A', 'B', 'C'])
    } finally {
      rmSync(lock, { recursive: true, force: true })
    }
  })

  it('S2: thay đổi hỏng từ bên ngoài bị từ chối, không ghi đè và giữ nguyên byte', async () => {
    const { store, dataDir, scope } = setup()
    const session = await store.open(scope, 'model-a')
    const file = session.manager.getSessionFile()!
    session.manager.appendMessage({ role: 'user', content: 'A', timestamp: 1 })
    appendFileSync(file, '{"type":"message","id":"truncated"')
    const before = readFileSync(file)
    expect(() => session.manager.appendMessage({ role: 'user', content: 'C', timestamp: 3 })).toThrow(expect.objectContaining({ code: 'session_corrupt' }))
    expect(readFileSync(file)).toEqual(before)
    const reopened = await new SessionStore(dataDir).open(scope, 'model-a')
    expect(reopened.readOnly).toBe(true)
    expect(readFileSync(file)).toEqual(before)
  })

  it('S2: hai manager cùng tệp, manager cũ ghi sau vẫn giữ A → B → C đúng parent', async () => {
    const { store, dataDir, scope } = setup()
    const first = await store.open(scope, 'model-a')
    const id = first.record.id
    const file = first.manager.getSessionFile()!
    first.manager.appendMessage({ role: 'user', content: 'A', timestamp: 1 })
    store.touch(first, 'model-a')
    const second = await new SessionStore(dataDir).open(scope, 'model-a', id)
    expect(second.manager.getLeafId()).toBe(first.manager.getLeafId())
    first.manager.appendMessage({ role: 'assistant', content: 'B', timestamp: 2 })
    store.touch(first, 'model-a')
    // Manager 2 mở trước khi B được ghi, nhưng không được ghi đè mất B.
    second.manager.appendMessage({ role: 'user', content: 'C', timestamp: 3 })
    store.touch(second, 'model-a')
    const third = await new SessionStore(dataDir).open(scope, 'model-a', id)
    const branch = third.manager.getBranch().filter((entry) => entry.type === 'message')
    expect(branch.map((entry) => entry.type === 'message' ? (entry.message.content) : '')).toEqual(['A', 'B', 'C'])
    const parents = branch.map((entry) => entry.parentId)
    expect(parents).toEqual([null, branch[0].id, branch[1].id])
    expect(branch.map((entry) => entry.id).length).toBe(new Set(branch.map((entry) => entry.id)).size)
    for (const line of readFileSync(file, 'utf8').trimEnd().split('\n').slice(1)) expect(() => JSON.parse(line)).not.toThrow()
  })

  it('S2: cập nhật ocId lỗi không đổi bộ nhớ và không chèn bản ghi dở', async () => {
    const { store, dataDir, scope } = setup()
    const session = await store.open(scope, 'model-a')
    const file = session.manager.getSessionFile()!
    session.manager.appendMessage({ role: 'user', content: 'A', timestamp: 1 })
    const afterA = readFileSync(file)
    rmSync(file)
    mkdirSync(file)
    expect(() => session.manager.appendOcSession('ses_loi')).toThrow()
    expect(session.manager.getOcId()).toBeNull()
    rmSync(file, { recursive: true, force: true })
    writeFileSync(file, afterA)
    session.manager.appendOcSession('ses_ok')
    store.touch(session, 'model-a')
    const reopened = await new SessionStore(dataDir).open(scope, 'model-a')
    expect(reopened.manager.getOcId()).toBe('ses_ok')
    expect(reopened.manager.buildSessionContext().messages).toMatchObject([{ role: 'user', content: 'A' }])
  })

  it('S4: lỗi xóa từng loại tệp (checkpoint, task, JSONL) có thể thử lại dọn sạch tệp còn sót', async () => {
    for (const kind of ['index', 'checkpoint', 'task', 'transcript'] as const) {
      const { store, dataDir, scope } = setup()
      const keep = await store.open(scope, 'model-a')
      keep.manager.appendMessage({ role: 'user', content: 'giữ', timestamp: 1 })
      const keepTask = { id: randomUUID(), sessionId: keep.record.id, status: 'completed' as const, startedAt: 1, turns: 1 }
      store.task(keep, keepTask)
      const drop = await store.open(scope, 'model-a', undefined, true)
      drop.manager.appendMessage({ role: 'user', content: 'xóa', timestamp: 2 })
      const dropTask = { id: randomUUID(), sessionId: drop.record.id, status: 'completed' as const, startedAt: 1, turns: 1 }
      store.task(drop, dropTask)
      const checkpointDir = join(store.directory(scope), 'checkpoints', 'checkpoints',
        createHash('sha256').update(scope.root).digest('hex'))
      mkdirSync(checkpointDir, { recursive: true })
      const keepCheckpoint = join(checkpointDir, `${createHash('sha256').update(keepTask.id).digest('hex')}.json`)
      const dropCheckpoint = join(checkpointDir, `${createHash('sha256').update(dropTask.id).digest('hex')}.json`)
      writeFileSync(keepCheckpoint, '{"keep":true}')
      writeFileSync(dropCheckpoint, '{"drop":true}')
      const dropFile = drop.manager.getSessionFile()!
      const dropTaskFile = join(drop.directory, 'tasks', `${dropTask.id}.json`)
      const keepBytes = readFileSync(keep.manager.getSessionFile()!)
      const target = kind === 'checkpoint' ? dropCheckpoint : kind === 'task' ? dropTaskFile : dropFile
      const before = [dropFile, dropTaskFile, dropCheckpoint].map((file) => readFileSync(file))
      settingsState.failIndexSave = kind === 'index'
      if (kind !== 'index') fsState.failUnlink = (path) => path === target
      try {
        expect(() => store.remove(scope, drop.record.id), kind).toThrow()
      } finally {
        settingsState.failIndexSave = false
        fsState.failUnlink = null
      }
      if (kind === 'index') {
        const retry = new SessionStore(dataDir)
        expect(retry.list(scope).map((item) => item.id).sort()).toEqual([keep.record.id, drop.record.id].sort())
        expect(JSON.parse(readFileSync(join(drop.directory, 'index.json'), 'utf8')).activeId).toBe(drop.record.id)
        expect([dropFile, dropTaskFile, dropCheckpoint].map((file) => readFileSync(file))).toEqual(before)
        retry.remove(scope, drop.record.id)
      }
      // Index đã bỏ phiên đích (không còn mục trỏ tới tệp mất); phiên còn lại nguyên vẹn.
      const reopened = new SessionStore(dataDir)
      expect(reopened.list(scope).map((item) => item.id), kind).toEqual([keep.record.id])
      const index = JSON.parse(readFileSync(join(store.directory(scope), 'index.json'), 'utf8'))
      expect(index.activeId, kind).toBeNull()
      expect(readFileSync(keep.manager.getSessionFile()!), kind).toEqual(keepBytes)
      expect(existsSync(keepCheckpoint), kind).toBe(true)
      expect(existsSync(join(keep.directory, 'tasks', `${keepTask.id}.json`)), kind).toBe(true)
      // Thử lại thao tác xóa không trả session_not_found khi vẫn còn tệp mồ côi.
      if (kind !== 'index') expect(() => reopened.remove(scope, drop.record.id), kind).not.toThrow()
      for (const file of [dropFile, dropTaskFile, dropCheckpoint]) {
        expect(existsSync(file), `${kind}: ${file}`).toBe(false)
      }
      expect(reopened.list(scope).map((item) => item.id), kind).toEqual([keep.record.id])
      const keptSession = await reopened.open(scope, 'model-a', keep.record.id)
      expect(keptSession.manager.buildSessionContext().messages, kind).toMatchObject([{ role: 'user', content: 'giữ' }])
      expect(existsSync(keep.manager.getSessionFile()!), kind).toBe(true)
      expect(existsSync(keepCheckpoint), kind).toBe(true)
    }
  })

  it('S4: task JSON hỏng ở phiên khác không làm mất JSONL trước khi xác thực xong', async () => {
    const { store, dataDir, scope } = setup()
    const first = await store.open(scope, 'model-a')
    first.manager.appendMessage({ role: 'user', content: 'phiên một', timestamp: 1 })
    const firstTask = { id: randomUUID(), sessionId: first.record.id, status: 'completed' as const, startedAt: 1, turns: 1 }
    store.task(first, firstTask)
    const second = await store.open(scope, 'model-a', undefined, true)
    second.manager.appendMessage({ role: 'user', content: 'phiên hai', timestamp: 2 })
    store.touch(second, 'model-a')
    const taskFile = join(first.directory, 'tasks', `${firstTask.id}.json`)
    writeFileSync(taskFile, '{broken')
    const firstBytes = readFileSync(first.manager.getSessionFile()!)
    expect(() => store.remove(scope, second.record.id)).toThrow(expect.objectContaining({ code: 'session_corrupt' }))
    expect(readFileSync(first.manager.getSessionFile()!, 'utf8')).toBe(firstBytes.toString('utf8'))
    expect(existsSync(second.manager.getSessionFile()!)).toBe(true)
    const reopened = await new SessionStore(dataDir).open(scope, 'model-a', second.record.id)
    expect(reopened.manager.buildSessionContext().messages).toMatchObject([{ role: 'user', content: 'phiên hai' }])
  })

  it('S4: lỗi ghi index không xóa tệp và có thể thử lại', async () => {
    const { store, dataDir, scope } = setup()
    const session = await store.open(scope, 'model-a')
    session.manager.appendMessage({ role: 'user', content: 'giữ lại', timestamp: 1 })
    store.touch(session, 'model-a')
    settingsState.failIndexSave = true
    try {
      expect(() => store.remove(scope, session.record.id)).toThrow()
    } finally {
      settingsState.failIndexSave = false
    }
    expect(existsSync(session.manager.getSessionFile()!)).toBe(true)
    const afterFailure = new SessionStore(dataDir)
    expect(afterFailure.list(scope).map((item) => item.id)).toContain(session.record.id)
    expect(JSON.parse(readFileSync(join(store.directory(scope), 'index.json'), 'utf8')).activeId).toBe(session.record.id)
    const reopened = await afterFailure.open(scope, 'model-a', session.record.id)
    expect(reopened.manager.buildSessionContext().messages).toMatchObject([{ role: 'user', content: 'giữ lại' }])
    afterFailure.remove(scope, session.record.id)
    expect(existsSync(session.manager.getSessionFile()!)).toBe(false)
  })

  it('S4: lỗi xóa tệp sau khi cập nhật index không để lại mục trỏ tới tệp mất', async () => {
    const { store, dataDir, scope } = setup()
    const other = await store.open(scope, 'model-a')
    other.manager.appendMessage({ role: 'user', content: 'phiên khác', timestamp: 1 })
    store.touch(other, 'model-a')
    const session = await store.open(scope, 'model-a', undefined, true)
    session.manager.appendMessage({ role: 'user', content: 'sẽ xóa', timestamp: 2 })
    store.touch(session, 'model-a')
    const file = session.manager.getSessionFile()!
    rmSync(file)
    mkdirSync(file)
    expect(() => store.remove(scope, session.record.id)).toThrow()
    const reopened = new SessionStore(dataDir)
    expect(reopened.list(scope).map((item) => item.id)).toEqual([other.record.id])
    await expect(reopened.open(scope, 'model-a', session.record.id)).rejects.toMatchObject({ code: 'session_not_found' })
    const restored = await reopened.open(scope, 'model-a', other.record.id)
    expect(restored.manager.buildSessionContext().messages).toMatchObject([{ role: 'user', content: 'phiên khác' }])
  })

  it('S4: xóa phiên dọn task và checkpoint đúng phiên, giữ phiên khác nguyên vẹn', async () => {
    const { store, scope } = setup()
    const keep = await store.open(scope, 'model-a')
    keep.manager.appendMessage({ role: 'user', content: 'giữ', timestamp: 1 })
    const keepTask = { id: randomUUID(), sessionId: keep.record.id, status: 'completed' as const, startedAt: 1, turns: 1 }
    store.task(keep, keepTask)
    const drop = await store.open(scope, 'model-a', undefined, true)
    drop.manager.appendMessage({ role: 'user', content: 'xóa', timestamp: 2 })
    const dropTask = { id: randomUUID(), sessionId: drop.record.id, status: 'completed' as const, startedAt: 1, turns: 1 }
    store.task(drop, dropTask)
    const checkpointDir = join(store.directory(scope), 'checkpoints', 'checkpoints',
      createHash('sha256').update(scope.root).digest('hex'))
    mkdirSync(checkpointDir, { recursive: true })
    const keepCheckpoint = join(checkpointDir, `${createHash('sha256').update(keepTask.id).digest('hex')}.json`)
    const dropCheckpoint = join(checkpointDir, `${createHash('sha256').update(dropTask.id).digest('hex')}.json`)
    writeFileSync(keepCheckpoint, '{}')
    writeFileSync(dropCheckpoint, '{}')
    store.remove(scope, drop.record.id)
    expect(existsSync(drop.manager.getSessionFile()!)).toBe(false)
    expect(existsSync(join(drop.directory, 'tasks', `${dropTask.id}.json`))).toBe(false)
    expect(existsSync(dropCheckpoint)).toBe(false)
    expect(existsSync(keep.manager.getSessionFile()!)).toBe(true)
    expect(existsSync(join(keep.directory, 'tasks', `${keepTask.id}.json`))).toBe(true)
    expect(existsSync(keepCheckpoint)).toBe(true)
    expect(store.list(scope).map((item) => item.id)).toEqual([keep.record.id])
  })

  it('G034 K01 test_fork_preserves_parent: rẽ nhánh tại beforeMessageId giữ [M1, M2], không nhân M2, giữ nguyên gốc [M1, M2, M3] và lưu quan hệ nhánh', async () => {
    const { store, dataDir, scope } = setup()
    const source = await store.open(scope, 'model-a')
    const m1Id = source.manager.appendMessage({ role: 'user', content: 'M1', timestamp: 1 })
    const m2Id = source.manager.appendMessage({ role: 'assistant', content: 'M2', timestamp: 2 })
    const m3Id = source.manager.appendMessage({ role: 'user', content: 'M3', timestamp: 3 })
    store.touch(source, 'model-a', 'M1')

    const preview = await store.previewFork(scope, 'model-a', source.record.id, {
      beforeMessageId: m3Id,
      forkPolicy: 'asOf'
    })
    expect(preview).toMatchObject({
      sessionId: source.record.id,
      beforeMessageId: m3Id,
      forkPolicy: 'asOf',
      lastKeptMessageId: m2Id,
      lastKeptPreview: 'M2',
      firstDroppedMessageId: m3Id,
      firstDroppedPreview: 'M3',
      keptCount: 2,
      droppedCount: 1,
      workspaceFilesUntouched: true
    })

    const child = await store.fork(scope, 'model-a', source.record.id, {
      beforeMessageId: m3Id,
      forkPolicy: 'asOf'
    })
    expect(child.parentSessionId).toBe(source.record.id)
    expect(child.forkedFromMessageId).toBe(m3Id)
    expect(child.forkPolicy).toBe('asOf')

    const reopenedStore = new SessionStore(dataDir)
    const reopenedParent = await reopenedStore.open(scope, 'model-a', source.record.id)
    const reopenedChild = await reopenedStore.open(scope, 'model-a', child.record.id)

    expect(reopenedParent.manager.listMessages().map((m) => m.text)).toEqual(['M1', 'M2', 'M3'])
    expect(reopenedChild.manager.listMessages().map((m) => m.text)).toEqual(['M1', 'M2'])
    expect(reopenedChild.manager.listMessages().map((m) => m.id)).toEqual([m1Id, m2Id])
    expect(reopenedChild.manager.getBranchMetadata()).toMatchObject({
      sessionId: child.record.id,
      parentSessionId: source.record.id,
      forkedFromMessageId: m3Id,
      forkPolicy: 'asOf',
      ownerAccount: scope.account
    })
    expect(reopenedStore.listWithLineage(scope).find((s) => s.id === child.record.id)).toMatchObject({
      parentSessionId: source.record.id,
      forkedFromMessageId: m3Id,
      forkPolicy: 'asOf',
      ownerAccount: scope.account
    })
  })

  it('G034 K01: chính sách fork initial đặt lại dữ liệu phụ (usage/activity), asOf giữ dữ liệu tới đúng mốc rẽ', async () => {
    const { store, scope } = setup()
    const source = await store.open(scope, 'model-a')
    source.manager.appendMessage({ role: 'user', content: 'M1', timestamp: 1 })
    source.manager.appendMessage({ role: 'assistant', content: 'M2', timestamp: 2 })
    source.manager.appendCustomEntry('nexgraph_usage', {
      turnId: 't1', inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null
    })
    source.manager.appendActivityEvent({ eventId: 'a1', sessionId: source.record.id, turnId: 't1', callId: 'c1', kind: 'tool_start', toolName: 'read_code', timestamp: 10 })
    const m3Id = source.manager.appendMessage({ role: 'user', content: 'M3', timestamp: 3 })
    source.manager.appendCustomEntry('nexgraph_usage', {
      turnId: 't2', inputTokens: 500, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null
    })
    store.touch(source, 'model-a', 'M1')

    const forkAsOf = await store.fork(scope, 'model-a', source.record.id, { beforeMessageId: m3Id, forkPolicy: 'asOf' })
    const { transcriptUsage } = await import('../src/main/features/agent/session-transcript')
    expect(transcriptUsage(forkAsOf)).toMatchObject({ inputTokens: 100, outputTokens: 20 })
    expect(forkAsOf.manager.getPublicActivityTimeline().turns).toHaveLength(1)

    const forkInitial = await store.fork(scope, 'model-a', source.record.id, { beforeMessageId: m3Id, forkPolicy: 'initial' })
    expect(forkInitial.manager.listMessages().map((m) => m.text)).toEqual(['M1', 'M2'])
    expect(transcriptUsage(forkInitial)).toMatchObject({ inputTokens: 0, outputTokens: 0 })
    expect(forkInitial.manager.getPublicActivityTimeline().turns).toHaveLength(0)
  })

  it('G034 K01: session/rewind tua lại nhánh JSONL bền vững qua reopen và từ chối symlink ở previewFork/rewind', async () => {
    const { store, dataDir, scope } = setup()
    const source = await store.open(scope, 'model-a')
    source.manager.appendMessage({ role: 'user', content: 'M1', timestamp: 1 })
    const m2Id = source.manager.appendMessage({ role: 'assistant', content: 'M2', timestamp: 2 })
    source.manager.appendMessage({ role: 'user', content: 'M3', timestamp: 3 })
    store.setOcId(source, 'ses_oc_parent')
    store.touch(source, 'model-a', 'M1')

    const rewound = await store.rewind(scope, 'model-a', source.record.id, m2Id)
    expect(rewound.workspaceFilesModified).toBe(false)
    expect(rewound.targetMessageId).toBe(m2Id)

    const reopened = await new SessionStore(dataDir).open(scope, 'model-a', source.record.id)
    expect(reopened.manager.listMessages().map((m) => m.text)).toEqual(['M1', 'M2'])
    expect(reopened.record.ocId).toBeUndefined()
    expect(reopened.manager.searchMessages('M2').map((m) => m.id)).toEqual([m2Id])

    fsState.forceSymlinkPath = reopened.manager.getSessionFile()
    try {
      await expect(store.previewFork(scope, 'model-a', source.record.id)).rejects.toMatchObject({ code: 'session_corrupt' })
      await expect(store.fork(scope, 'model-a', source.record.id)).rejects.toMatchObject({ code: 'session_corrupt' })
      await expect(store.rewind(scope, 'model-a', source.record.id, m2Id)).rejects.toMatchObject({ code: 'session_corrupt' })
    } finally {
      fsState.forceSymlinkPath = null
    }
  })
})
