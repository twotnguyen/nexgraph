import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ApprovalDecision, ApprovalRequest } from '@nexgraph/contracts/agent-types'
import { createApprovalGate } from '../src/main/features/agent/approval'
import { toolsFor } from '../src/main/features/agent/tool-profiles'
import type { NexPermissionRule } from '../src/main/features/agent/nex/client'
import { CheckpointStore } from '../src/main/features/agent/checkpoints'
import type { ProviderFailure } from '../src/main/features/agent/session'
import { applyUnifiedPatch, NexSession, type NexSessionClient } from '../src/main/features/agent/nex/session'

const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)) }

/** Client giả phát lại chuỗi sự kiện ghi từ spike A2 (drive2.py/events2.jsonl). */
function fakeClient() {
  let listener: ((event: { type: string; data?: Record<string, unknown> }) => void) | null = null
  const calls = { prompt: [] as string[], interrupt: 0, replies: [] as { id: string; decision: string; message?: string }[], created: [] as unknown[] }
  const client: NexSessionClient = {
    async createSession(input) { calls.created.push(input); return { id: 'ses_1' } },
    async prompt(_sid, text) { calls.prompt.push(text) },
    async interrupt() { calls.interrupt++ },
    async setModel() {},
    async replyPermission(_sid, id, decision, message) { calls.replies.push({ id, decision, ...(message ? { message } : {}) }) },
    subscribe(fn) { listener = fn; return () => { listener = null } }
  }
  return { client, calls, emit: (event: { type: string; data?: Record<string, unknown> }) => listener?.(event) }
}

const sessionOf = (client: NexSessionClient, extra: Partial<ConstructorParameters<typeof NexSession>[0]> = {}) =>
  new NexSession({ root: '/tmp/proj', client, model: { provider: 'custom-1', id: 'gpt-6-luna' }, isEdit: () => true, ...extra })

describe('applyUnifiedPatch', () => {
  it('dựng nội dung tệp mới từ hunk @@ -0,0 +1 @@', () => {
    const diff = 'Index: /tmp/proj/note.txt\n===\n--- /tmp/proj/note.txt\n+++ /tmp/proj/note.txt\n@@ -0,0 +1 @@\n+hello from opencode.\n'
    expect(applyUnifiedPatch('', diff)).toBe('hello from opencode.')
  })

  it('áp hunk sửa tệp có sẵn và giữ phần sau hunk', () => {
    const diff = '@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n'
    expect(applyUnifiedPatch('one\ntwo\nthree\n', diff)).toBe('one\nTWO\nthree\n')
  })

  it('công cụ patch (apply_patch) của OpenCode 2.4.1: patch đã bỏ thụt lề chung vẫn áp đúng lên mã thụt lề', () => {
    // Bộ cài alpha.3, model gpt-6-luna: metadata.files[].patch qua TG() bỏ 2 dấu cách chung của mọi dòng.
    const before = 'export class StringUtilService {\n  async hash(value: string) {\n    return value\n  }\n\n  async compare(value: string, valueHashed: string) {\n    return await bcrypt.compare(value, valueHashed);\n  }\n}\n'
    const dedented = '--- a.ts\n+++ a.ts\n@@ -4,4 +4,5 @@\n }\n \n+// So khớp mật khẩu với bản đã băm\n async compare(value: string, valueHashed: string) {\n   return await bcrypt.compare(value, valueHashed);\n'
    expect(applyUnifiedPatch(before, dedented)).toBe(before.replace('  async compare(', '  // So khớp mật khẩu với bản đã băm\n  async compare('))
    // Không đoán bừa: ngữ cảnh khác nội dung thì vẫn null.
    expect(applyUnifiedPatch(before, '@@ -6,1 +6,1 @@\n-async khac() {\n+async x() {\n')).toBeNull()
  })

  it('tệp CRLF (Windows, core.autocrlf=true): áp được patch LF của OpenCode, bản xem trước giữ CRLF', () => {
    // Bộ cài alpha.4 trên Windows 11: tệp checkout có CRLF, OpenCode bỏ \r khi dựng patch → mọi dòng lệch,
    // chế độ Sửa tự từ chối "đoạn cần thay không khớp" với cả `patch` lẫn `edit`.
    const lf = 'export class StringUtilService {\n  async compare(value: string, valueHashed: string) {\n    return await bcrypt.compare(value, valueHashed);\n  }\n}\n'
    const crlf = lf.replace(/\n/g, '\r\n')
    const dedented = '@@ -2,3 +2,4 @@\n+// So sánh mật khẩu thô với bản băm bcrypt\n async compare(value: string, valueHashed: string) {\n   return await bcrypt.compare(value, valueHashed);\n }\n'
    const expected = lf.replace('  async compare(', '  // So sánh mật khẩu thô với bản băm bcrypt\n  async compare(').replace(/\n/g, '\r\n')
    expect(applyUnifiedPatch(crlf, dedented)).toBe(expected)
    expect(applyUnifiedPatch(crlf, '@@ -1,2 +1,2 @@\n export class StringUtilService {\n-  async compare(value: string, valueHashed: string) {\n+  async compare(a: string, b: string) {\n')).toBe(crlf.replace('compare(value: string, valueHashed: string)', 'compare(a: string, b: string)'))
  })

  it('trả null khi bối cảnh không khớp (không đoán bừa cho hộp duyệt)', () => {
    expect(applyUnifiedPatch('a\nb\n', '@@ -1,2 +1,2 @@\n a\n-c\n+d\n')).toBeNull()
    expect(applyUnifiedPatch('', 'not a diff')).toBeNull()
  })
})

describe('NexSession (adapter sự kiện OpenCode → Pi)', () => {
  it.each(['ask', 'plan', 'edit'] as const)('đối chiếu quyền phiên %s với quyết định của Main', async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'ng-modes-'))
    const { client, calls, emit } = fakeClient()
    const asked: ApprovalRequest[] = []
    const gate = createApprovalGate({
      root, getMode: () => mode, ask: (req) => asked.push(req),
      preview: async () => { throw new Error('Không dùng preview của Pi') }
    })
    const session = sessionOf(client, { root, gate, initialTools: toolsFor(mode), isEdit: () => mode === 'edit' })
    const writable = mode === 'edit'
    try {
      writeFileSync(join(root, 'a.py'), 'x = 1\n')
      session.subscribe(() => {})
      const running = session.prompt('kiểm quyền')
      await flush()
      const { permissions } = calls.created[0] as { permissions: NexPermissionRule[] }
      const effect = (action: string) => permissions.findLast((r) => r.action === action ||
        (r.action === 'nexgraph_*' && action.startsWith('nexgraph_')))?.effect
      expect(effect('nexgraph_read_code')).toBe('allow')
      expect(effect('nexgraph_remember')).toBe(writable ? 'ask' : 'deny')
      expect(effect('edit')).toBe(writable ? 'ask' : 'deny')
      expect(effect('shell')).toBe('ask')

      const request = (id: string, action: string, resources: string[], metadata = {}) =>
        emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id, action, resources, metadata } })
      request('cmd', 'shell', ['echo test'])
      request('memo', 'nexgraph_remember', ['lesson'], { text: 'decision' })
      request('file', 'edit', ['a.py'], { filepath: 'a.py', diff: '@@ -1 +1 @@\n-x = 1\n+x = 2\n' })
      await flush()
      const granted = () => calls.replies.filter((r) => r.decision === 'once').map((r) => r.id)
      expect(granted()).toEqual([])
      expect(calls.replies).toContainEqual(expect.objectContaining({ id: 'cmd', decision: 'reject' }))
      if (writable) {
        expect(asked).toMatchObject([{ path: '.nexgraph/memory' }, { path: 'a.py', after: 'x = 2\n' }])
        gate.resolve('wrong-id', true)
        await flush()
        expect(granted()).toEqual([])
        gate.resolve(asked[0].id, true)
        await flush()
        expect(granted()).toEqual(['memo'])
        gate.resolve(asked[1].id, true)
        await flush()
        expect(granted()).toEqual(['memo', 'file'])
      } else {
        expect(asked).toEqual([])
        expect(calls.replies.map((r) => r.id).sort()).toEqual(['cmd', 'file', 'memo'])
        expect(calls.replies.every((r) => r.decision === 'reject')).toBe(true)
      }
      emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
      await running
      expect(readFileSync(join(root, 'a.py'), 'utf8')).toBe('x = 1\n')
    } finally {
      gate.denyAll('Đã dừng')
      await session.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('ánh xạ text, tool call/result, usage và kết thúc lượt', async () => {
    const { client, calls, emit } = fakeClient()
    const session = sessionOf(client)
    const events: Record<string, unknown>[] = []
    session.subscribe((event) => events.push(event))
    const running = session.prompt('dùng tool graph_stats cho biết số tệp')
    await flush()
    emit({ type: 'session.step.started', data: { sessionID: 'ses_1' } })
    emit({ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'Đang' } })
    emit({ type: 'session.tool.input.started', data: { sessionID: 'ses_1', id: 'call_1', name: 'nexgraph_graph_stats' } })
    emit({ type: 'session.tool.called', data: { sessionID: 'ses_1', id: 'call_1', input: {} } })
    emit({ type: 'session.tool.success', data: { sessionID: 'ses_1', id: 'call_1', content: [{ type: 'text', text: '{"files":11}' }] } })
    emit({ type: 'session.step.ended', data: { sessionID: 'ses_1', tokens: { input: 238, output: 17, cache: { read: 24064, write: 0 } }, cost: 0 } })
    emit({ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: ' xong' } })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running
    expect(calls.created[0]).toMatchObject({ model: { providerID: 'nexgraph', id: 'gpt-6-luna' } })
    expect(calls.prompt).toEqual(['dùng tool graph_stats cho biết số tệp'])
    const text = events.filter((event) => event.type === 'message_update').map((event) => (event.assistantMessageEvent as { delta: string }).delta)
    expect(text).toEqual(['Đang', ' xong'])
    expect(events.find((event) => event.type === 'tool_execution_start')).toMatchObject({ toolCallId: 'call_1', toolName: 'nexgraph_graph_stats' })
    const end = events.find((event) => event.type === 'tool_execution_end') as { isError: boolean; result: { content: unknown[] } }
    expect(end.isError).toBe(false)
    expect(end.result.content).toEqual([{ type: 'text', text: '{"files":11}' }])
    const usage = (events.find((event) => event.type === 'message_end') as { message: { usage: Record<string, unknown> } }).message.usage
    expect(usage).toMatchObject({ input: 238, output: 17, cacheRead: 24064, cacheWrite: 0 })
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' })
  })

  it('lỗi provider kết thúc lượt bằng lỗi và ghi stopReason=error', async () => {
    const { client, emit } = fakeClient()
    const session = sessionOf(client)
    session.subscribe(() => {})
    const running = session.prompt('hỏi')
    await flush()
    emit({ type: 'session.execution.failed', data: { sessionID: 'ses_1', error: { message: 'Provider trả 401' } } })
    await expect(running).rejects.toThrow('Provider trả 401')
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'error', errorMessage: 'Provider trả 401' })
  })

  it('ánh xạ compaction của OpenCode (auto tóm tắt context) sang sự kiện của app và ghi usage', async () => {
    const { client, emit } = fakeClient()
    const session = sessionOf(client)
    const events: Record<string, unknown>[] = []
    session.subscribe((event) => events.push(event))
    const running = session.prompt('việc dài chạm cửa sổ ngữ cảnh')
    await flush()
    emit({ type: 'session.compaction.started', data: { sessionID: 'ses_1', reason: 'auto' } })
    emit({ type: 'session.compaction.ended', data: {
      sessionID: 'ses_1', reason: 'auto', text: 'Tóm tắt ngữ cảnh', cost: 0, tokens: { input: 120, output: 30, cache: { read: 5, write: 0 } }
    } })
    emit({ type: 'session.compaction.failed', data: { sessionID: 'ses_1', reason: 'auto', error: { message: 'lỗi tóm tắt' } } })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running
    expect(events.filter((event) => String(event.type).startsWith('compaction_'))).toEqual([
      { type: 'compaction_start' },
      { type: 'compaction_end', result: { usage: { input: 120, output: 30, cacheRead: 5, cacheWrite: 0, cost: { total: 0 } } } },
      { type: 'compaction_end' }
    ])
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' })
  })

  it('abort gọi interrupt và kết thúc lượt là aborted', async () => {
    const { client, calls } = fakeClient()
    const session = sessionOf(client)
    session.subscribe(() => {})
    const running = session.prompt('hỏi')
    await flush()
    await session.abort()
    await running
    expect(calls.interrupt).toBe(1)
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'aborted' })
  })

  it('permission.asked edit đi qua hộp duyệt: diff, allow → once; từ chối → reject', async () => {
    const { client, calls, emit } = fakeClient()
    const decisions: ApprovalDecision[] = [{ allow: true }, { allow: false, reason: 'x' }]
    const request = vi.fn(async (_req: ApprovalRequest): Promise<ApprovalDecision> => decisions.shift() ?? { allow: false, reason: 'x' })
    const root = mkdtempSync(join(tmpdir(), 'n1a1-session-'))
    writeFileSync(join(root, 'note.txt'), 'old\n')
    const session = sessionOf(client, { root, gate: { request } })
    session.subscribe(() => {})
    const running = session.prompt('tạo tệp')
    await flush()
    const diff = 'Index: /tmp/proj/note.txt\n--- /tmp/proj/note.txt\n+++ /tmp/proj/note.txt\n@@ -1,1 +1,2 @@\n old\n+new\n'
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_1', action: 'edit', resources: ['note.txt'], metadata: { filepath: 'note.txt', diff } } })
    await flush()
    expect(request).toHaveBeenCalledWith({ id: 'per_1', tool: 'write', path: 'note.txt', before: 'old\n', after: 'old\nnew\n' })
    expect(calls.replies.at(-1)).toEqual({ id: 'per_1', decision: 'once' })
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_2', action: 'edit', resources: ['note.txt'], metadata: { filepath: 'note.txt', diff } } })
    await flush()
    expect(calls.replies.at(-1)).toMatchObject({ id: 'per_2', decision: 'reject', message: expect.any(String) })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running
  })

  it('edit kiểu OpenCode 2.4.1 (metadata.files = [{ file, patch }]) đi qua hộp duyệt', async () => {
    const { client, calls, emit } = fakeClient()
    const request = vi.fn(async (_req: ApprovalRequest): Promise<ApprovalDecision> => ({ allow: true }))
    const root = mkdtempSync(join(tmpdir(), 'n1a1-session-'))
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src', 'util.ts'), 'export class U {\n  async compare(a: string) {\n    return a\n  }\n}\n')
    const session = sessionOf(client, { root, gate: { request } })
    session.subscribe(() => {})
    const running = session.prompt('thêm comment')
    await flush()
    // Payload ghi lại từ binary OpenCode 2.4.1 đóng gói (29/11/2026): không có filepath/diff, chỉ có files.
    const patch = 'Index: src/util.ts\n===================================================================\n--- src/util.ts\n+++ src/util.ts\n@@ -1,4 +1,5 @@\n export class U {\n+  // So sánh chuỗi\n   async compare(a: string) {\n     return a\n   }\n'
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_files', action: 'edit', resources: ['src/util.ts'], metadata: { files: [{ file: 'src/util.ts', patch, status: 'modified', additions: 1, deletions: 0 }] } } })
    await flush()
    expect(request).toHaveBeenCalledWith({
      id: 'per_files', tool: 'write', path: 'src/util.ts',
      before: 'export class U {\n  async compare(a: string) {\n    return a\n  }\n}\n',
      after: 'export class U {\n  // So sánh chuỗi\n  async compare(a: string) {\n    return a\n  }\n}\n'
    })
    expect(calls.replies.at(-1)).toEqual({ id: 'per_files', decision: 'once' })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running
  })

  it('[MIN-crlf-mixed] tệp CRLF: sau khi duyệt, OpenCode ghi dòng mới bằng LF → app trả tệp về CRLF', async () => {
    const { client, emit } = fakeClient()
    const request = vi.fn(async (_req: ApprovalRequest): Promise<ApprovalDecision> => ({ allow: true }))
    const root = mkdtempSync(join(tmpdir(), 'nex-crlf-'))
    const lf = 'export class U {\n  async compare(a: string) {\n    return a\n  }\n}\n'
    const crlf = lf.replace(/\n/g, '\r\n')
    writeFileSync(join(root, 'util.ts'), crlf)
    writeFileSync(join(root, 'other.ts'), crlf)
    const session = sessionOf(client, { root, gate: { request } })
    session.subscribe(() => {})
    const running = session.prompt('thêm comment')
    await flush()
    const patch = '--- util.ts\n+++ util.ts\n@@ -1,4 +1,5 @@\n export class U {\n+  // So sánh chuỗi\n   async compare(a: string) {\n     return a\n   }\n'
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_crlf', action: 'edit', resources: ['util.ts'], metadata: { files: [{ file: 'util.ts', patch }] } } })
    await flush()
    const expected = crlf.replace('export class U {\r\n', 'export class U {\r\n  // So sánh chuỗi\r\n')
    // Giả công cụ `patch` của OpenCode 2.4.1: dòng thêm vào ghi bằng LF (biên bản alpha.5, 37 CR / 39 LF).
    writeFileSync(join(root, 'util.ts'), crlf.replace('export class U {\r\n', 'export class U {\r\n  // So sánh chuỗi\n'))
    emit({ type: 'session.tool.success', data: { sessionID: 'ses_1', id: 'call_1', content: [] } })
    await flush()
    expect(readFileSync(join(root, 'util.ts'), 'utf8')).toBe(expected)
    expect(readFileSync(join(root, 'other.ts'), 'utf8')).toBe(crlf)
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running
  })

  it('[MIN-crlf-mixed] không đụng tệp khi nội dung đã khác bản đã duyệt hoặc người dùng từ chối', async () => {
    const { client, emit } = fakeClient()
    const decisions: ApprovalDecision[] = [{ allow: true }, { allow: false, reason: 'Người dùng từ chối thao tác này' }]
    const request = vi.fn(async (_req: ApprovalRequest): Promise<ApprovalDecision> => decisions.shift() ?? { allow: true })
    const root = mkdtempSync(join(tmpdir(), 'nex-crlf-'))
    const crlf = 'a\r\nb\r\n'
    writeFileSync(join(root, 'a.txt'), crlf)
    writeFileSync(join(root, 'b.txt'), crlf)
    const session = sessionOf(client, { root, gate: { request } })
    session.subscribe(() => {})
    const running = session.prompt('sửa')
    running.catch(() => {})
    await flush()
    const add = (f: string) => `--- ${f}\n+++ ${f}\n@@ -1,2 +1,3 @@\n a\n+x\n b\n`
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_a', action: 'edit', resources: ['a.txt'], metadata: { files: [{ file: 'a.txt', patch: add('a.txt') }] } } })
    await flush()
    // Sau khi duyệt, tệp bị đổi thêm (người dùng gõ tiếp/ công cụ khác): nội dung không khớp bản đã duyệt → giữ nguyên.
    const edited = 'a\r\nx\nb\r\nmới\n'
    writeFileSync(join(root, 'a.txt'), edited)
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_b', action: 'edit', resources: ['b.txt'], metadata: { files: [{ file: 'b.txt', patch: add('b.txt') }] } } })
    await flush()
    const mixedB = 'a\r\nx\nb\r\n'
    writeFileSync(join(root, 'b.txt'), mixedB)
    emit({ type: 'session.tool.success', data: { sessionID: 'ses_1', id: 'call_1', content: [] } })
    await flush()
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe(edited)
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe(mixedB)
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await flush()
  })

  it('edit nhiều tệp: duyệt từng tệp, một tệp bị từ chối thì từ chối cả thao tác; tệp ngoài dự án thì không hỏi', async () => {
    const { client, calls, emit } = fakeClient()
    const decisions: ApprovalDecision[] = [{ allow: true }, { allow: false, reason: 'x' }]
    const request = vi.fn(async (_req: ApprovalRequest): Promise<ApprovalDecision> => decisions.shift() ?? { allow: true })
    const root = mkdtempSync(join(tmpdir(), 'n1a1-session-'))
    writeFileSync(join(root, 'a.txt'), 'a\n')
    writeFileSync(join(root, 'b.txt'), 'b\n')
    const session = sessionOf(client, { root, gate: { request } })
    session.subscribe(() => {})
    const running = session.prompt('sửa hai tệp')
    await flush()
    const add = (name: string, line: string) => `--- ${name}\n+++ ${name}\n@@ -1,1 +1,2 @@\n ${line}\n+thêm\n`
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_multi', action: 'edit', resources: ['a.txt', 'b.txt'], metadata: { files: [{ file: 'a.txt', patch: add('a.txt', 'a') }, { file: 'b.txt', patch: add('b.txt', 'b') }] } } })
    await flush()
    expect(request.mock.calls.map(([item]) => [item.id, (item as { path: string }).path])).toEqual([['per_multi#1', 'a.txt'], ['per_multi#2', 'b.txt']])
    expect(calls.replies.at(-1)).toMatchObject({ id: 'per_multi', decision: 'reject', message: expect.any(String) })
    request.mockClear()
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_out', action: 'edit', resources: ['a.txt'], metadata: { files: [{ file: 'a.txt', patch: add('a.txt', 'a') }, { file: '../ngoai.txt', patch: add('../ngoai.txt', 'x') }] } } })
    await flush()
    expect(request).not.toHaveBeenCalled()
    expect(calls.replies.at(-1)).toMatchObject({ id: 'per_out', decision: 'reject', message: expect.any(String) })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running
  })

  it('[NEX-edit-silent-reject] patch không khớp: không hỏi người dùng, gửi lý do cho model; người dùng từ chối thì không kèm lý do', async () => {
    const { client, calls, emit } = fakeClient()
    const request = vi.fn(async (): Promise<ApprovalDecision> => ({ allow: false, reason: 'Người dùng từ chối thao tác này' }))
    const root = mkdtempSync(join(tmpdir(), 'n1a1-session-'))
    writeFileSync(join(root, 'a.ts'), 'const a = 1\nconst b = 2\n')
    const failures: ProviderFailure[] = []
    const session = sessionOf(client, { root, gate: { request }, onProviderFailure: (f) => failures.push(f) })
    session.subscribe(() => {})
    const running = session.prompt('sửa')
    await flush()
    // oldString có "\\n" dạng chữ: OpenCode dựng patch với dòng không có trong tệp.
    const bad = '--- a.ts\n+++ a.ts\n@@ -1,1 +1,1 @@\n-const a = 1\\nconst b = 2\n+const a = 3\n'
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_bad', action: 'edit', resources: ['a.ts'], metadata: { files: [{ file: 'a.ts', patch: bad }] } } })
    await flush()
    expect(request).not.toHaveBeenCalled()
    expect(calls.replies.at(-1)).toMatchObject({ id: 'per_bad', decision: 'reject', message: expect.stringContaining('a.ts') })
    expect(calls.replies.at(-1)?.message).toContain('oldString')
    expect(failures).toEqual([])
    const good = '--- a.ts\n+++ a.ts\n@@ -1,1 +1,1 @@\n-const a = 1\n+const a = 3\n'
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_no', action: 'edit', resources: ['a.ts'], metadata: { files: [{ file: 'a.ts', patch: good }] } } })
    await flush()
    expect(request).toHaveBeenCalledTimes(1)
    expect(calls.replies.at(-1)).toEqual({ id: 'per_no', decision: 'reject' })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running.catch(() => {})
  })

  it('chế độ Hỏi không hỏi duyệt ghi/lệnh, trả reject ngay', async () => {
    const { client, calls, emit } = fakeClient()
    const request = vi.fn(async (): Promise<ApprovalDecision> => ({ allow: true }))
    const session = sessionOf(client, {
      gate: { request },
      isEdit: () => false,
      lookupHost: async () => [{ address: '93.184.216.34' }]
    })
    session.subscribe(() => {})
    const running = session.prompt('sửa')
    await flush()
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_3', action: 'shell', resources: ['rm -rf .'] } })
    await flush()
    expect(request).not.toHaveBeenCalled()
    expect(calls.replies.at(-1)).toMatchObject({ id: 'per_3', decision: 'reject', message: expect.stringContaining('chỉ đọc') })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running
  })

  it('webfetch/websearch hỏi duyệt ở mọi chế độ (không đụng tệp dự án), hiện đúng URL/câu tìm', async () => {
    const { client, calls, emit } = fakeClient()
    const decisions: ApprovalDecision[] = [{ allow: true }, { allow: false, reason: 'Người dùng từ chối thao tác này' }]
    const request = vi.fn(async (_req: ApprovalRequest): Promise<ApprovalDecision> => decisions.shift() ?? { allow: false, reason: 'x' })
    const session = sessionOf(client, {
      gate: { request },
      isEdit: () => false,
      lookupHost: async () => [{ address: '93.184.216.34' }]
    })
    session.subscribe(() => {})
    const running = session.prompt('tra tài liệu')
    await flush()
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_web', action: 'webfetch', resources: ['https://docs.example.test/api'], metadata: { url: 'https://docs.example.test/api', format: 'markdown' } } })
    await flush()
    expect(request).toHaveBeenLastCalledWith({ id: 'per_web', tool: 'webfetch', target: 'https://docs.example.test/api' })
    expect(calls.replies.at(-1)).toEqual({ id: 'per_web', decision: 'once' })
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_search', action: 'websearch', resources: ['vitest mock timers'], metadata: { query: 'vitest mock timers' } } })
    await flush()
    expect(request).toHaveBeenLastCalledWith({ id: 'per_search', tool: 'websearch', target: 'vitest mock timers' })
    expect(calls.replies.at(-1)).toEqual({ id: 'per_search', decision: 'reject' })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running
  })

  it('webfetch thiếu URL: không hỏi duyệt, trả reject', async () => {
    const { client, calls, emit } = fakeClient()
    const request = vi.fn(async (): Promise<ApprovalDecision> => ({ allow: true }))
    const session = sessionOf(client, { gate: { request } })
    session.subscribe(() => {})
    const running = session.prompt('tra')
    await flush()
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_empty', action: 'webfetch', resources: [], metadata: {} } })
    await flush()
    expect(request).not.toHaveBeenCalled()
    expect(calls.replies.at(-1)).toMatchObject({ id: 'per_empty', decision: 'reject', message: expect.any(String) })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running
  })

  it('symlink ra ngoài dự án: không đọc ngoài, không hỏi duyệt, trả reject', async () => {
    const root = mkdtempSync(join(tmpdir(), 'n1a1-session-'))
    const outside = mkdtempSync(join(tmpdir(), 'n1a1-outside-'))
    writeFileSync(join(outside, 'secret.txt'), 'secret\n')
    symlinkSync(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    const { client, calls, emit } = fakeClient()
    const request = vi.fn(async (): Promise<ApprovalDecision> => ({ allow: true }))
    const session = sessionOf(client, { root, gate: { request } })
    session.subscribe(() => {})
    const running = session.prompt('sửa')
    await flush()
    const diff = '--- a/secret.txt\n+++ b/secret.txt\n@@ -1,1 +1,1 @@\n-secret\n+leaked\n'
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_link', action: 'edit', resources: ['link/secret.txt'], metadata: { filepath: 'link/secret.txt', diff } } })
    await flush()
    expect(request).not.toHaveBeenCalled()
    expect(calls.replies.at(-1)).toMatchObject({ id: 'per_link', decision: 'reject', message: expect.any(String) })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running
  })

  it('đường dẫn .. hoặc không đọc được an toàn bị từ chối, không coi là tệp rỗng', async () => {
    const root = mkdtempSync(join(tmpdir(), 'n1a1-session-'))
    mkdirSync(join(root, 'dir'))
    const { client, calls, emit } = fakeClient()
    const request = vi.fn(async (): Promise<ApprovalDecision> => ({ allow: true }))
    const session = sessionOf(client, { root, gate: { request } })
    session.subscribe(() => {})
    const running = session.prompt('sửa')
    await flush()
    const diff = '--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-a\n+b\n'
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_dotdot', action: 'edit', resources: ['../outside.txt'], metadata: { filepath: '../outside.txt', diff } } })
    await flush()
    expect(request).not.toHaveBeenCalled()
    expect(calls.replies.at(-1)).toMatchObject({ id: 'per_dotdot', decision: 'reject', message: expect.any(String) })
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_dir', action: 'edit', resources: ['dir'], metadata: { filepath: 'dir', diff } } })
    await flush()
    expect(request).not.toHaveBeenCalled()
    expect(calls.replies.at(-1)).toMatchObject({ id: 'per_dir', decision: 'reject', message: expect.any(String) })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running
  })

  it('người dùng Từ chối thao tác: lượt kết thúc bằng mã ai_tool_rejected, không phải "Đã dừng"', async () => {
    const root = mkdtempSync(join(tmpdir(), 'n1a1-session-'))
    writeFileSync(join(root, 'note.txt'), 'old\n')
    const { client, calls, emit } = fakeClient()
    const failures: ProviderFailure[] = []
    const gate = { request: vi.fn(async (): Promise<ApprovalDecision> => ({ allow: false, reason: 'Người dùng từ chối thao tác này' })) }
    const session = sessionOf(client, { root, gate, onProviderFailure: (failure) => failures.push(failure) })
    session.subscribe(() => {})
    const running = session.prompt('sửa tệp')
    await flush()
    const diff = '--- a/note.txt\n+++ b/note.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n'
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_reject', action: 'edit', resources: ['note.txt'], metadata: { filepath: 'note.txt', diff } } })
    await flush()
    expect(calls.replies.at(-1)).toEqual({ id: 'per_reject', decision: 'reject' })
    emit({ type: 'session.execution.interrupted', data: { sessionID: 'ses_1' } })
    await expect(running).rejects.toThrow('Đã từ chối thao tác.')
    expect(failures.at(-1)).toMatchObject({ code: 'ai_tool_rejected', message: 'Đã từ chối thao tác.' })
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'error', errorMessage: 'Đã từ chối thao tác.' })
  })

  it('gọi onTurn đúng một lần cho mỗi bước mô hình và dừng ngay khi onTurn báo chạm giới hạn', async () => {
    const { client, calls, emit } = fakeClient()
    let turns = 0
    const session = sessionOf(client, { onTurn: () => { turns++ } })
    session.subscribe(() => {})
    const running = session.prompt('phân tích')
    await flush()
    emit({ type: 'session.step.started', data: { sessionID: 'ses_1' } })
    emit({ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'Bước 1' } })
    emit({ type: 'session.tool.called', data: { sessionID: 'ses_1', id: 'c1', input: {} } })
    emit({ type: 'session.step.ended', data: { sessionID: 'ses_1', tokens: { input: 10, output: 5 } } })
    expect(turns).toBe(1)
    // Bước 2 không phát step.started trước text.delta vẫn được đếm đúng 1 lần.
    emit({ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'Bước 2' } })
    emit({ type: 'session.step.ended', data: { sessionID: 'ses_1', tokens: { input: 12, output: 6 } } })
    expect(turns).toBe(2)
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
    await running

    // Lỗi từ onTurn của tầng trên → ngắt sidecar và kết thúc lượt bằng lỗi.
    const { client: c2, calls: calls2, emit: emit2 } = fakeClient()
    const limited = sessionOf(c2, { onTurn: () => { throw new Error('Đã chạm giới hạn lượt') } })
    limited.subscribe(() => {})
    const run2 = limited.prompt('quá lượt')
    await flush()
    emit2({ type: 'session.step.started', data: { sessionID: 'ses_1' } })
    await expect(run2).rejects.toThrow('Đã chạm giới hạn lượt')
    expect(calls2.interrupt).toBe(1)
    expect(calls.interrupt).toBe(0)
  })

  it('session.retry / session.status(retry) phát auto_retry_start và session.error kết thúc lượt ngay', async () => {
    const { client, emit } = fakeClient()
    const session = sessionOf(client)
    const events: Record<string, unknown>[] = []
    session.subscribe((event) => events.push(event))
    const running = session.prompt('hỏi')
    await flush()
    emit({ type: 'session.retry', data: { sessionID: 'ses_1', attempt: 1, maxAttempts: 3, delayMs: 1500, error: 'rate limit' } })
    emit({ type: 'session.status', data: { sessionID: 'ses_1', status: { type: 'retry', attempt: 2, maxAttempts: 3, message: 'retry 2' } } })
    const retries = events.filter((e) => e.type === 'auto_retry_start')
    expect(retries).toHaveLength(2)
    expect(retries[0]).toMatchObject({ attempt: 1, maxAttempts: 3, delayMs: 1500, errorMessage: 'rate limit' })
    expect(retries[1]).toMatchObject({ attempt: 2, maxAttempts: 3, errorMessage: 'retry 2' })
    emit({ type: 'session.error', data: { sessionID: 'ses_1', error: { message: 'SSE bị ngắt' } } })
    await expect(running).rejects.toThrow('SSE bị ngắt')
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'error', errorMessage: 'SSE bị ngắt' })
  })

  it('watchdog ngắt lượt khi SSE im lặng quá idleTimeoutMs, nhưng tạm dừng khi đang chờ người dùng duyệt', async () => {
    const flushMicrotasks = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve() }
    vi.useFakeTimers()
    const root = mkdtempSync(join(tmpdir(), 'nex-idle-'))
    try {
      const { client, calls } = fakeClient()
      const failures: ProviderFailure[] = []
      const session = sessionOf(client, { idleTimeoutMs: 5_000, onProviderFailure: (f) => failures.push(f) })
      session.subscribe(() => {})
      const running = session.prompt('treo')
      const rejected = expect(running).rejects.toThrow(/quá thời gian chờ|gián đoạn/)
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(5_000)
      await rejected
      expect(calls.interrupt).toBe(1)
      expect(failures.at(-1)?.code).toBe('ai_connection_error')

      // Khi hộp duyệt đang mở lâu hơn idleTimeoutMs thì không ngắt sớm.
      const { client: c2, calls: c2Calls, emit: emit2 } = fakeClient()
      writeFileSync(join(root, 'a.txt'), 'old\n')
      let resolveGate!: (d: ApprovalDecision) => void
      const gate = { request: vi.fn(() => new Promise<ApprovalDecision>((r) => { resolveGate = r })) }
      const session2 = sessionOf(c2, { root, gate, idleTimeoutMs: 5_000 })
      session2.subscribe(() => {})
      const run2 = session2.prompt('sửa')
      await flushMicrotasks()
      const diff = '--- a/a.txt\n+++ a/a.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n'
      emit2({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_wait', action: 'edit', resources: ['a.txt'], metadata: { filepath: 'a.txt', diff } } })
      await flushMicrotasks()
      expect(gate.request).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(15_000)
      resolveGate({ allow: true })
      await flushMicrotasks()
      expect(c2Calls.replies).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2_000)
      emit2({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
      await expect(run2).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('[P1-R2-1] duyệt sửa Nex ghi checkpoint thật (cả tệp cũ & tệp mới), hoàn tác sạch không xung đột và không bị tool đọc xen ngang', async () => {
    const base = mkdtempSync(join(tmpdir(), 'nex-cp-'))
    const root = join(base, 'proj')
    const storeDir = join(base, 'store')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'note.txt'), 'dòng 1\n')
    try {
      const { client, emit } = fakeClient()
      const store = new CheckpointStore(root, storeDir, 'task-nex-1')
      const onCheckpoint = vi.fn()
      const request = vi.fn(async (): Promise<ApprovalDecision> => ({ allow: true }))
      const session = sessionOf(client, {
        root, gate: { request }, getCheckpoints: () => store, onCheckpoint
      })
      session.subscribe(() => {})
      const running = session.prompt('sửa note.txt và tạo new.txt')
      await flush()

      emit({ type: 'session.tool.input.started', data: { sessionID: 'ses_1', id: 'call_read', name: 'nexgraph_graph_stats' } })
      emit({ type: 'session.tool.input.started', data: { sessionID: 'ses_1', id: 'call_edit', name: 'edit' } })
      const diffExisting = '--- note.txt\n+++ note.txt\n@@ -1,1 +1,2 @@\n dòng 1\n+dòng 2\n'
      const diffNew = '--- new.txt\n+++ new.txt\n@@ -0,0 +1 @@\n+tệp mới\n'
      emit({
        type: 'permission.asked',
        data: {
          sessionID: 'ses_1', id: 'per_cp', action: 'edit', resources: ['note.txt', 'new.txt'],
          metadata: { files: [{ file: 'note.txt', patch: diffExisting }, { file: 'new.txt', patch: diffNew }] }
        }
      })
      await flush()

      // Tool đọc xong song song trước khi OpenCode ghi xong tệp → không được xả pendingEdits sớm.
      emit({ type: 'session.tool.success', data: { sessionID: 'ses_1', id: 'call_read', content: [] } })
      await flush()
      expect(store.list()).toHaveLength(0)

      // OpenCode ghi xong đĩa rồi phát tool.success của edit.
      writeFileSync(join(root, 'note.txt'), 'dòng 1\ndòng 2\n')
      writeFileSync(join(root, 'new.txt'), 'tệp mới\n')
      emit({ type: 'session.tool.success', data: { sessionID: 'ses_1', id: 'call_edit', content: [] } })
      emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
      await running

      // Checkpoint phải đã flush xong trước khi prompt() resolve.
      expect(onCheckpoint).toHaveBeenCalledTimes(1)
      const list = store.list()
      expect(list.map((c) => [c.path, c.created, c.state])).toEqual([
        ['note.txt', false, 'applied'],
        ['new.txt', true, 'applied']
      ])
      expect(list[0].before).toBe('dòng 1\n')
      expect(list[0].after).toBe('dòng 1\ndòng 2\n')

      // Hoàn tác phải khôi phục sạch cả tệp sửa lẫn xoá tệp mới tạo, 0 xung đột.
      const rolled = await store.rollback()
      expect(rolled.conflicts).toEqual([])
      expect(rolled.restored.sort()).toEqual(['new.txt', 'note.txt'])
      expect(readFileSync(join(root, 'note.txt'), 'utf8')).toBe('dòng 1\n')
      expect(existsSync(join(root, 'new.txt'))).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('[P1-R2-1] assertEditable chặn sửa tệp đang có bản nháp chưa lưu và tool.failed dọn pendingEdits', async () => {
    const base = mkdtempSync(join(tmpdir(), 'nex-dirty-'))
    const root = join(base, 'proj')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'a.txt'), 'old\n')
    try {
      const { client, calls, emit } = fakeClient()
      const store = new CheckpointStore(root, join(base, 'store'), 'task-nex-2')
      let dirty = true
      const request = vi.fn(async (): Promise<ApprovalDecision> => ({ allow: true }))
      const session = sessionOf(client, {
        root, gate: { request }, getCheckpoints: () => store,
        assertEditable: (path) => { if (dirty && path === 'a.txt') throw new Error('Tệp đang có bản nháp chưa lưu') }
      })
      session.subscribe(() => {})
      const running = session.prompt('sửa')
      await flush()
      const diff = '--- a.txt\n+++ a.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n'
      emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_dirty', action: 'edit', resources: ['a.txt'], metadata: { filepath: 'a.txt', diff } } })
      await flush()
      expect(request).not.toHaveBeenCalled()
      expect(calls.replies.at(-1)).toMatchObject({ id: 'per_dirty', decision: 'reject', message: 'Tệp đang có bản nháp chưa lưu' })

      // Khi hết dirty, duyệt thành công nhưng tool thất bại → không tạo checkpoint.
      dirty = false
      emit({ type: 'session.tool.input.started', data: { sessionID: 'ses_1', id: 'call_fail', name: 'edit' } })
      emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_ok', action: 'edit', resources: ['a.txt'], metadata: { filepath: 'a.txt', diff } } })
      await flush()
      expect(request).toHaveBeenCalledTimes(1)
      emit({ type: 'session.tool.failed', data: { sessionID: 'ses_1', id: 'call_fail', error: 'disk error' } })
      emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
      await running
      expect(store.list()).toEqual([])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('[P1-R2-2] session.retry.scheduled của OpenCode 2.4.5 phát auto_retry_start rồi cắt phiên sau maxRetries', async () => {
    const { client, calls, emit } = fakeClient()
    const session = sessionOf(client, { maxRetries: 2 })
    const events: Record<string, unknown>[] = []
    session.subscribe((event) => events.push(event))
    const running = session.prompt('hỏi khi provider sập')
    await flush()

    const now = Date.now()
    const payload = (attempt: number) => ({
      type: 'session.retry.scheduled',
      data: {
        sessionID: 'ses_1',
        attempt,
        at: now + 2000,
        error: { type: 'provider.transport', message: 'ECONNREFUSED 127.0.0.1:41234' }
      }
    })
    emit(payload(2))
    emit(payload(3))
    const retries = events.filter((e) => e.type === 'auto_retry_start')
    expect(retries).toHaveLength(2)
    expect(retries[0]).toMatchObject({ attempt: 1, maxAttempts: 2, errorMessage: 'ECONNREFUSED 127.0.0.1:41234' })
    expect(retries[1]).toMatchObject({ attempt: 2, maxAttempts: 2, errorMessage: 'ECONNREFUSED 127.0.0.1:41234' })
    expect(calls.interrupt).toBe(0)

    // Lần retry thứ 3 (attempt=4) vượt maxRetries=2 → ngắt sidecar và báo lỗi ngay.
    emit(payload(4))
    await expect(running).rejects.toThrow('ECONNREFUSED 127.0.0.1:41234')
    expect(calls.interrupt).toBe(1)
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'error', errorMessage: 'ECONNREFUSED 127.0.0.1:41234' })
  })

  it('[P1-R2-2] tiến triển thật đặt lại bộ đếm retry và sự kiện retry không kéo dài idleTimer', async () => {
    const flushMicrotasks = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve() }
    vi.useFakeTimers()
    try {
      // 1. Có text delta giữa chừng thì bộ đếm retry liên tiếp được đặt lại.
      const { client: c1, calls: calls1, emit: emit1 } = fakeClient()
      const s1 = sessionOf(c1, { maxRetries: 2, idleTimeoutMs: 10_000 })
      s1.subscribe(() => {})
      const run1 = s1.prompt('có tiến triển')
      await flushMicrotasks()
      emit1({ type: 'session.retry.scheduled', data: { sessionID: 'ses_1', attempt: 2, at: Date.now() + 500, error: { type: 'provider.transport', message: 'ECONNREFUSED' } } })
      emit1({ type: 'session.retry.scheduled', data: { sessionID: 'ses_1', attempt: 3, at: Date.now() + 500, error: { type: 'provider.transport', message: 'ECONNREFUSED' } } })
      emit1({ type: 'session.text.delta', data: { sessionID: 'ses_1', delta: 'Đã nối lại' } })
      emit1({ type: 'session.retry.scheduled', data: { sessionID: 'ses_1', attempt: 2, at: Date.now() + 500, error: { type: 'provider.transport', message: 'ECONNREFUSED' } } })
      emit1({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } })
      await expect(run1).resolves.toBeUndefined()
      expect(calls1.interrupt).toBe(0)

      // 2. Sự kiện retry không reset idleTimer → nếu sidecar kẹt mãi giữa các lần retry vẫn bị cắt đúng hạn.
      const { client: c2, calls: calls2, emit: emit2 } = fakeClient()
      const s2 = sessionOf(c2, { maxRetries: 5, idleTimeoutMs: 5_000 })
      s2.subscribe(() => {})
      const run2 = s2.prompt('treo retry')
      const rejected = expect(run2).rejects.toThrow(/quá thời gian chờ|gián đoạn/)
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(3_000)
      emit2({ type: 'session.retry.scheduled', data: { sessionID: 'ses_1', attempt: 2, at: Date.now() + 60_000, error: { type: 'provider.transport', message: 'ECONNREFUSED' } } })
      await vi.advanceTimersByTimeAsync(2_100)
      await rejected
      expect(calls2.interrupt).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('R2b: giữ nguyên ocId qua restart sidecar và tiếp tục đúng phiên nếu GET /api/session/:id tồn tại', async () => {
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const calls = { created: 0, get: [] as string[], prompt: [] as { sid: string; text: string }[] }
    const client: NexSessionClient = {
      async createSession() { calls.created++; return { id: 'ses_new' } },
      async getSession(id) { calls.get.push(id); return { id } },
      async prompt(sid, text) { calls.prompt.push({ sid, text }) },
      async interrupt() {},
      async setModel() {},
      async replyPermission() {},
      subscribe(fn) { emit = fn; return () => { emit = () => {} } }
    }
    const saved: string[] = []
    const session = sessionOf(client, { initialOcId: 'ses_existing', onOcId: (id) => saved.push(id) })
    session.subscribe(() => {})

    const t1 = session.prompt('lượt 1')
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_existing' } })
    await t1
    expect(calls.created).toBe(0)
    expect(calls.get).toEqual(['ses_existing'])
    expect(calls.prompt).toEqual([{ sid: 'ses_existing', text: 'lượt 1' }])

    // Giả lập sidecar khởi động lại (cùng opencode.db): không được xoá ocId.
    session.noticeSidecarRestarted()
    expect(session.getOcId()).toBe('ses_existing')

    const t2 = session.prompt('lượt 2')
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_existing' } })
    await t2
    expect(calls.created).toBe(0)
    expect(calls.get).toEqual(['ses_existing', 'ses_existing'])
    expect(calls.prompt.at(-1)).toEqual({ sid: 'ses_existing', text: 'lượt 2' })
    expect(saved).toEqual([])
  })

  it('R2b: khi ocId trả 404 (hoặc phiên Pi cũ không có ocId), tạo phiên mới và phát lại lịch sử JSONL làm ngữ cảnh', async () => {
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const prompts: { sid: string; text: string }[] = []
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_recreated' } },
      async getSession() { throw Object.assign(new Error('not found'), { status: 404 }) },
      async prompt(sid, text) { prompts.push({ sid, text }) },
      async interrupt() {},
      async setModel() {},
      async replyPermission() {},
      subscribe(fn) { emit = fn; return () => { emit = () => {} } }
    }
    const saved: string[] = []
    const session = sessionOf(client, {
      initialOcId: 'ses_missing',
      onOcId: (id) => saved.push(id),
      replayHistory: () => [
        { role: 'user', text: 'Nhớ mã ALPHA-999' },
        { role: 'assistant', text: 'Đã nhớ ALPHA-999' }
      ]
    })
    session.subscribe(() => {})

    const t1 = session.prompt('Mã bí mật là gì?')
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_recreated' } })
    await t1

    expect(saved).toEqual(['ses_recreated'])
    expect(session.getOcId()).toBe('ses_recreated')
    expect(prompts).toHaveLength(1)
    expect(prompts[0].sid).toBe('ses_recreated')
    expect(prompts[0].text).toContain('<previous_conversation_context>')
    expect(prompts[0].text).toContain('ALPHA-999')
    expect(prompts[0].text).toContain('Mã bí mật là gì?')
  })

  it('R2b: tách nhánh gọi POST /api/session/:id/fork và lưu ocId mới', async () => {
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const forkedFrom: string[] = []
    const prompts: { sid: string; text: string }[] = []
    const client: NexSessionClient = {
      async createSession() { throw new Error('không nên tạo phiên trống khi fork thành công') },
      async forkSession(id) { forkedFrom.push(id); return { id: 'ses_forked_1' } },
      async prompt(sid, text) { prompts.push({ sid, text }) },
      async interrupt() {},
      async setModel() {},
      async replyPermission() {},
      subscribe(fn) { emit = fn; return () => { emit = () => {} } }
    }
    const saved: string[] = []
    const session = sessionOf(client, {
      forkFromOcId: 'ses_parent_1',
      onOcId: (id) => saved.push(id),
      replayHistory: () => [{ role: 'user', text: 'nội dung cũ' }]
    })
    session.subscribe(() => {})

    const t1 = session.prompt('Tiếp tục nhánh mới')
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_forked_1' } })
    await t1

    expect(forkedFrom).toEqual(['ses_parent_1'])
    expect(saved).toEqual(['ses_forked_1'])
    expect(prompts).toEqual([{ sid: 'ses_forked_1', text: 'Tiếp tục nhánh mới' }])
  })

  it('[FLAKY-smoke-edit-stop-mac] sự kiện session.execution.interrupted đến muộn sau abort không huỷ nhầm lượt prompt kế tiếp', async () => {
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const calls = { prompt: [] as string[], interrupt: 0, replies: [] as { id: string; decision: string; message?: string }[] }
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_race' } },
      async prompt(_sid, text) { calls.prompt.push(text) },
      async interrupt() { calls.interrupt++; return { interrupted: true } },
      async setModel() {},
      async replyPermission(_sid, id, decision, message) { calls.replies.push({ id, decision, ...(message ? { message } : {}) }) },
      subscribe(fn) { emit = fn; return () => { emit = () => {} } }
    }
    const gateRequest = vi.fn(async (): Promise<ApprovalDecision> => ({ allow: true }))
    const session = sessionOf(client, { gate: { request: gateRequest }, settleTimeoutMs: 2_000 })
    const deltas: string[] = []
    session.subscribe((event) => {
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        deltas.push(event.assistantMessageEvent.delta)
      }
    })

    const turn1 = session.prompt('lượt 1 bị dừng')
    await flush()
    emit({ type: 'session.execution.started', data: { sessionID: 'ses_race' } })

    // abort() gọi POST /interrupt (fire-and-forget trên OpenCode 2.4.1) và kết thúc turn1 ngay,
    // nhưng chờ sự kiện kết thúc SSE của turn1 trước khi kết thúc hẳn.
    let abortDone = false
    const aborting = session.abort().then(() => { abortDone = true })
    await turn1
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'aborted' })
    expect(abortDone).toBe(false)

    // Ngay cả khi lượt 2 được gửi lập tức trước khi turn1 phát interrupted, lượt 2 phải chờ turn1 xả xong.
    const turn2 = session.prompt('lượt 2 tiếp nối')
    await flush()
    expect(calls.prompt).toEqual(['lượt 1 bị dừng'])

    // Mọi sự kiện sót của turn1 (text delta, permission.asked) bị xả sạch, không rò sang turn2.
    emit({ type: 'session.text.delta', data: { sessionID: 'ses_race', delta: 'rác-lượt-1' } })
    emit({ type: 'permission.asked', data: { sessionID: 'ses_race', id: 'per_stale', action: 'edit', resources: ['a.ts'], metadata: {} } })
    await flush()
    expect(gateRequest).not.toHaveBeenCalled()
    expect(calls.replies).toEqual([{ id: 'per_stale', decision: 'reject' }])
    expect(deltas).toEqual([])

    // Khi turn1 cuối cùng phát session.execution.interrupted: cả abort() lẫn lượt 2 đều được mở khoá cleanly.
    emit({ type: 'session.execution.interrupted', data: { sessionID: 'ses_race', reason: 'user' } })
    await aborting
    await flush()
    expect(abortDone).toBe(true)
    expect(calls.prompt).toEqual(['lượt 1 bị dừng', 'lượt 2 tiếp nối'])

    emit({ type: 'session.execution.started', data: { sessionID: 'ses_race' } })
    emit({ type: 'session.text.delta', data: { sessionID: 'ses_race', delta: 'OK_LUOT_2' } })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_race' } })
    await turn2
    expect(deltas).toEqual(['OK_LUOT_2'])
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' })
  })

  it('nếu session.execution.interrupted đã tới trong lúc await interrupt(), không tăng bộ đếm mồ côi và không nuốt sự kiện lượt kế tiếp', async () => {
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const calls = { prompt: [] as string[] }
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_fast' } },
      async prompt(_sid, text) { calls.prompt.push(text) },
      async interrupt() {
        emit({ type: 'session.execution.interrupted', data: { sessionID: 'ses_fast', reason: 'user' } })
        return { interrupted: true }
      },
      async setModel() {},
      async replyPermission() {},
      subscribe(fn) { emit = fn; return () => { emit = () => {} } }
    }
    const session = sessionOf(client, { settleTimeoutMs: 5_000 })
    session.subscribe(() => {})

    const turn1 = session.prompt('lượt 1')
    await flush()
    emit({ type: 'session.execution.started', data: { sessionID: 'ses_fast' } })
    await session.abort()
    await turn1

    const turn2 = session.prompt('lượt 2')
    await flush()
    expect(calls.prompt).toEqual(['lượt 1', 'lượt 2'])
    emit({ type: 'session.execution.started', data: { sessionID: 'ses_fast' } })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_fast' } })
    await turn2
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' })
  })

  it('khi abort đóng hộp duyệt với lý do "Đã dừng", replyPermission không gửi message để tránh vòng lặp CorrectedError', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nex-stop-perm-'))
    writeFileSync(join(root, 'note.txt'), 'old\n')
    const { client, calls, emit } = fakeClient()
    let resolveGate!: (d: ApprovalDecision) => void
    const gate = { request: vi.fn(() => new Promise<ApprovalDecision>((r) => { resolveGate = r })) }
    const session = sessionOf(client, { root, gate })
    session.subscribe(() => {})

    const running = session.prompt('sửa tệp')
    await flush()
    const diff = '--- a/note.txt\n+++ b/note.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n'
    emit({ type: 'permission.asked', data: { sessionID: 'ses_1', id: 'per_stop', action: 'edit', resources: ['note.txt'], metadata: { filepath: 'note.txt', diff } } })
    await flush()
    resolveGate({ allow: false, reason: 'Đã dừng' })
    await session.abort()
    await running
    await flush()
    expect(calls.replies).toEqual([{ id: 'per_stop', decision: 'reject' }])
    rmSync(root, { recursive: true, force: true })
  })

  it('ngắt do vượt giới hạn onTurn vẫn xả session.execution.interrupted cũ trước khi gửi lượt kế tiếp', async () => {
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const calls = { prompt: [] as string[], interrupt: 0 }
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_limit' } },
      async prompt(_sid, text) { calls.prompt.push(text) },
      async interrupt() { calls.interrupt++; return { interrupted: true } },
      async setModel() {},
      async replyPermission() {},
      subscribe(fn) { emit = fn; return () => { emit = () => {} } }
    }
    let failFirst = true
    const session = sessionOf(client, {
      settleTimeoutMs: 2_000,
      onTurn: () => {
        if (failFirst) { failFirst = false; throw new Error('Đã chạm giới hạn lượt') }
      }
    })
    session.subscribe(() => {})

    const turn1 = session.prompt('lượt vượt giới hạn')
    await flush()
    emit({ type: 'session.execution.started', data: { sessionID: 'ses_limit' } })
    emit({ type: 'session.step.started', data: { sessionID: 'ses_limit' } })
    await expect(turn1).rejects.toThrow('Đã chạm giới hạn lượt')
    expect(calls.interrupt).toBe(1)

    const turn2 = session.prompt('lượt sau giới hạn')
    await flush()
    expect(calls.prompt).toEqual(['lượt vượt giới hạn'])
    emit({ type: 'session.execution.interrupted', data: { sessionID: 'ses_limit', reason: 'user' } })
    await flush()
    expect(calls.prompt).toEqual(['lượt vượt giới hạn', 'lượt sau giới hạn'])
    emit({ type: 'session.execution.started', data: { sessionID: 'ses_limit' } })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_limit' } })
    await turn2
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' })
  })

  it('trần thời gian settleTimeoutMs giải phóng phiên nếu SSE mất sự kiện kết thúc của lượt bị ngắt', async () => {
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const calls = { prompt: [] as string[] }
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_cap' } },
      async prompt(_sid, text) { calls.prompt.push(text) },
      async interrupt() { return { interrupted: true } },
      async setModel() {},
      async replyPermission() {},
      subscribe(fn) { emit = fn; return () => { emit = () => {} } }
    }
    const session = sessionOf(client, { settleTimeoutMs: 40 })
    session.subscribe(() => {})

    const turn1 = session.prompt('lượt 1')
    await flush()
    emit({ type: 'session.execution.started', data: { sessionID: 'ses_cap' } })
    await session.abort()
    await turn1

    const turn2 = session.prompt('lượt 2')
    await flush()
    expect(calls.prompt).toEqual(['lượt 1', 'lượt 2'])
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_cap' } })
    await turn2
    expect(session.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' })
  })

  it('abort lượt 2 khi đang chờ xả lượt 1 dừng ngay và không gửi POST /prompt thừa', async () => {
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const calls = { prompt: [] as string[], interrupt: 0 }
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_double_abort' } },
      async prompt(_sid, text) { calls.prompt.push(text) },
      async interrupt() { calls.interrupt++; return { interrupted: true } },
      async setModel() {},
      async replyPermission() {},
      subscribe(fn) { emit = fn; return () => { emit = () => {} } }
    }
    const session = sessionOf(client, { settleTimeoutMs: 2_000 })
    session.subscribe(() => {})

    const turn1 = session.prompt('lượt 1')
    await flush()
    emit({ type: 'session.execution.started', data: { sessionID: 'ses_double_abort' } })
    const abort1 = session.abort()
    await turn1

    const turn2 = session.prompt('lượt 2 bị huỷ khi đang chờ')
    await flush()
    expect(calls.prompt).toEqual(['lượt 1'])
    const abort2 = session.abort()
    await turn2
    expect(calls.prompt).toEqual(['lượt 1'])
    expect(calls.interrupt).toBe(1)

    emit({ type: 'session.execution.interrupted', data: { sessionID: 'ses_double_abort', reason: 'user' } })
    await Promise.all([abort1, abort2])
  })

  it('G034 K01: forkOcSession(beforeMessageId) truyền đúng { before } sang client.forkSession và trả null an toàn khi thiếu hỗ trợ', async () => {
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const forkCalls: Array<{ id: string; before?: string }> = []
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_parent_fork' } },
      async forkSession(id, input) {
        forkCalls.push({ id, before: input?.before })
        return { id: 'ses_child_at_m2' }
      },
      async prompt() {},
      async interrupt() {},
      async setModel() {},
      async replyPermission() {},
      subscribe(fn) { emit = fn; return () => { emit = () => {} } }
    }
    const session = sessionOf(client)
    session.subscribe(() => {})
    const run = session.prompt('M1')
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_parent_fork' } })
    await run

    const childOcId = await session.forkOcSession('msg_M3')
    expect(childOcId).toBe('ses_child_at_m2')
    expect(forkCalls).toEqual([{ id: 'ses_parent_fork', before: 'msg_M3' }])

    // Khi client không hỗ trợ forkSession hoặc lỗi: trả null thay vì ném lỗi sập luồng
    const noForkClient: NexSessionClient = {
      async createSession() { return { id: 'ses_no_fork' } },
      async forkSession() { throw new Error('not supported') },
      async prompt() {},
      async interrupt() {},
      async setModel() {},
      async replyPermission() {},
      subscribe(fn) { emit = fn; return () => { emit = () => {} } }
    }
    const s2 = sessionOf(noForkClient)
    s2.subscribe(() => {})
    const r2 = s2.prompt('M1')
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_no_fork' } })
    await r2
    await expect(s2.forkOcSession('msg_M3')).resolves.toBeNull()
  })

  it('G049: form.created tạm dừng idleTimer, chuyển tiếp reply/cancel qua client và tự huỷ form khi abort', async () => {
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const formReplies: Array<{ sid: string; formID: string; values: Record<string, unknown> }> = []
    const formCancels: Array<{ sid: string; formID: string; message?: string }> = []
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_form' } },
      async prompt() {},
      async interrupt() {},
      async setModel() {},
      async replyPermission() {},
      async replyForm(sid, formID, values) { formReplies.push({ sid, formID, values }) },
      async cancelForm(sid, formID, message) { formCancels.push({ sid, formID, ...(message ? { message } : {}) }) },
      subscribe(fn) { emit = fn; return () => { emit = () => {} } }
    }
    const requested: string[] = []
    const closed: Array<{ formID: string; reason: string }> = []
    const session = sessionOf(client, {
      onFormRequested: (form, actions) => {
        requested.push(form.id)
        if (form.id === 'frm_reply') void actions.reply({ q0: 'Atlas 3D' })
      },
      onFormSettled: (formID, reason) => closed.push({ formID, reason })
    })
    session.subscribe(() => {})

    const t1 = session.prompt('hỏi cấu trúc')
    await flush()
    emit({
      type: 'form.created',
      data: {
        sessionID: 'ses_form',
        form: {
          id: 'frm_reply',
          sessionID: 'ses_form',
          title: 'Questions',
          fields: [{ key: 'q0', title: 'Chọn', type: 'string' }]
        }
      }
    })
    await flush()
    expect(requested).toEqual(['frm_reply'])
    expect(formReplies).toEqual([{ sid: 'ses_form', formID: 'frm_reply', values: { q0: 'Atlas 3D' } }])
    emit({ type: 'form.replied', data: { sessionID: 'ses_form', formID: 'frm_reply' } })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_form' } })
    await t1
    expect(closed).toContainEqual({ formID: 'frm_reply', reason: 'replied' })

    // Khi người dùng bấm dừng giữa lúc đang mở form -> tự động huỷ im lặng form đó.
    const t2 = session.prompt('hỏi rồi huỷ')
    await flush()
    emit({
      type: 'form.created',
      data: {
        sessionID: 'ses_form',
        form: { id: 'frm_abort', sessionID: 'ses_form', title: 'Questions', fields: [] }
      }
    })
    await flush()
    await session.abort()
    await t2
    expect(formCancels).toContainEqual({ sid: 'ses_form', formID: 'frm_abort' })
  })

  it('G050 Tầng 3: chặn cứng permission.asked & form.created từ phiên con, không chạm ApprovalGate và lan truyền abort sang phiên con', async () => {
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const interrupts: string[] = []
    const replies: Array<{ sid: string; id: string; decision: string }> = []
    const formCancels: Array<{ sid: string; formID: string }> = []
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_parent' } },
      async prompt() {},
      async interrupt(sid) { interrupts.push(sid) },
      async setModel() {},
      async replyPermission(sid, id, decision) { replies.push({ sid, id, decision }) },
      async cancelForm(sid, formID) { formCancels.push({ sid, formID }) },
      subscribe(fn) { emit = fn; return () => { emit = () => {} } }
    }
    const gateRequest = vi.fn(async (): Promise<ApprovalDecision> => ({ allow: true }))
    const childEvents: Array<{ childSessionId: string; kind: string }> = []
    const session = sessionOf(client, {
      gate: { request: gateRequest },
      onChildSessionEvent: (ev) => childEvents.push({ childSessionId: ev.childSessionId, kind: ev.kind }),
      settleTimeoutMs: 40
    })
    session.subscribe(() => {})

    const run = session.prompt('chạy subagent chỉ đọc')
    await flush()
    emit({ type: 'session.created', data: { session: { id: 'ses_child_1', parentID: 'ses_parent', title: 'Đọc phụ thuộc' } } })
    expect(session.getChildSessionIds()).toEqual(['ses_child_1'])

    // Phiên con cố xin quyền edit & mở form -> Layer 3 chặn ngay, ApprovalGate cha = 0 lần!
    emit({ type: 'permission.asked', data: { sessionID: 'ses_child_1', id: 'per_child_edit', action: 'edit', resources: ['a.ts'], metadata: {} } })
    emit({ type: 'form.created', data: { sessionID: 'ses_child_1', form: { id: 'frm_child', sessionID: 'ses_child_1', title: 'X', fields: [] } } })
    await flush()

    expect(gateRequest).not.toHaveBeenCalled()
    expect(replies).toEqual([{ sid: 'ses_child_1', id: 'per_child_edit', decision: 'reject' }])
    expect(formCancels).toEqual([{ sid: 'ses_child_1', formID: 'frm_child' }])

    // Dừng phiên cha -> stopTree lan truyền interrupt sang cả phiên con lẫn phiên cha.
    await session.abort()
    await run
    expect(interrupts).toContain('ses_child_1')
    expect(interrupts).toContain('ses_parent')
    expect(childEvents.some((e) => e.childSessionId === 'ses_child_1' && e.kind === 'created')).toBe(true)
    expect(childEvents.some((e) => e.childSessionId === 'ses_child_1' && e.kind === 'interrupted')).toBe(true)
  })
})
