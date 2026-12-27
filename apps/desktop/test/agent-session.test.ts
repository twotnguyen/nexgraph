import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AgentService, rememberSecret, scrub, type AgentAccounts, type PiSession, type SessionSpec } from '../src/main/features/agent/session'
import { NexSession, type NexSessionClient } from '../src/main/features/agent/nex/session'
import { ASK_TOOLS, EDIT_TOOLS } from '../src/main/features/agent/tool-profiles'
import { TOOL_DEFS } from '../src/main/features/agent/tools'
import { modeInstruction } from '../src/main/features/agent/skill'
import type { EngineApi } from '../src/main/platform/engine/api'
import type { AgentEvent } from '@nexgraph/contracts/agent-types'

const GRAPH = TOOL_DEFS.map((t) => t.function.name)
const TARGET = { runtime: 'nex' as const, provider: 'nexgraph-custom', baseUrl: 'https://test.example/v1' }
type ToolCallHandler = (e: { type: 'tool_call'; toolName: string; toolCallId: string; input: Record<string, unknown> }) => Promise<{ block: true; reason: string } | undefined>
type Listener = (e: unknown) => void
const tick = () => new Promise((r) => setTimeout(r, 0))

/** Phiên pi giả: chạy extension thật trên một `pi` giả, prompt() chạy kịch bản của test. */
class FakeSession {
  handler!: ToolCallHandler
  startTurn?: () => void
  listeners: Listener[] = []
  active: string[]
  messages: { role: string; stopReason?: string; errorMessage?: string }[] = []
  model: { provider: string; id: string } | undefined
  aborted = false
  output = ''
  disposed = false
  script: (s: FakeSession, text: string) => Promise<void> = async (s) => s.finish()
  promptOptions?: Parameters<PiSession['prompt']>[1]
  decisions: ({ block: true; reason: string } | undefined)[] = []
  /** Số context mà `getContextUsage()` của Pi trả về (đặt trong kịch bản của từng test). */
  contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined
  contextFails = false
  constructor(public spec: SessionSpec) {
    this.active = [...spec.tools]
    this.messages = [...(spec.sessionManager?.buildSessionContext().messages ?? [])] as typeof this.messages
    this.handler = async ({ toolName, input }) => {
      if ((toolName === 'edit' || toolName === 'write') && spec.gate) {
        const res = await spec.gate.check(toolName, input)
        if (!res.allow) return { block: true, reason: res.reason }
      }
      return undefined
    }
  }
  subscribe(l: Listener) { this.listeners.push(l); return () => { this.listeners = this.listeners.filter((x) => x !== l) } }
  emit(e: unknown) { for (const l of this.listeners) l(e) }
  delta(t: string) { this.output += t; this.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: t } }) }
  async call(toolName: string, input: Record<string, unknown>) {
    this.emit({ type: 'tool_execution_start', toolName })
    const d = await this.handler({ type: 'tool_call', toolName, toolCallId: 'c1', input })
    this.decisions.push(d)
    this.emit({ type: 'tool_execution_end', toolName, isError: !!d })
    return d
  }
  finish(stopReason = 'stop', errorMessage?: string) {
    this.messages.push({ role: 'assistant', stopReason: this.aborted ? 'aborted' : stopReason, errorMessage })
    this.spec.sessionManager?.appendMessage({
      role: 'assistant', content: [{ type: 'text', text: this.output }], api: 'openai-completions', provider: TARGET.provider,
      model: 'm1', stopReason: this.aborted ? 'aborted' : stopReason, errorMessage, timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
    } as never)
  }
  async prompt(text: string, options?: Parameters<PiSession['prompt']>[1]): Promise<void> {
    this.promptOptions = options
    this.output = ''
    this.aborted = false
    this.startTurn?.()
    this.messages.push({ role: 'user' })
    this.spec.sessionManager?.appendMessage({ role: 'user', content: text, timestamp: Date.now() })
    this.spec.beforeModelTurn?.()
    await this.script(this, text)
  }
  async abort() { this.aborted = true }
  dispose() { this.disposed = true; this.aborted = true }
  setActiveToolsByName(names: string[]) { this.active = names }
  getActiveToolNames() { return this.active }
  getContextUsage() { if (this.contextFails) throw new Error('Pi không tính được context'); return this.contextUsage }
  async setModel(m: { provider: string; id: string }) { this.model = m }
}

function setup(over: {
  consent?: boolean
  selected?: null
  accounts?: () => Promise<AgentAccounts>
  rootOf?: (pid: string) => Promise<string>
  getDiagramReviewText?: (pid: string) => Promise<string> | string
  getExportPreviewText?: (pid: string) => Promise<string> | string
} = {}) {
  const base = mkdtempSync(join(tmpdir(), 'ng-sess-'))
  const roots: Record<string, string> = { p1: join(base, 'p1'), p2: join(base, 'p2') }
  for (const r of Object.values(roots)) { mkdirSync(r); writeFileSync(join(r, 'a.py'), 'x\n') }
  const events: { pid: string; e: AgentEvent }[] = []
  const sessions: FakeSession[] = []
  const code = vi.fn(async (_pid: string, file: string, start: number, end: number) => {
    if (file !== 'a.py') throw Object.assign(new Error('no'), { code: 'file_not_found' })
    return { file, start, end, text: 'x' }
  })
  const stats = vi.fn(async () => ({
    files: 1,
    nodes_by_kind: {},
    edges_by_type: {},
    languages: {},
    unresolved: 0,
    indexed_at: null,
    index_commit: null
  }))
  const aiSourceExcludes = vi.fn(async () => [])
  const fakeModel = { ...TARGET, id: 'm1' }
  const { getDiagramReviewText, getExportPreviewText } = over
  const svc = new AgentService({
    api: { code, stats, aiSourceExcludes } as unknown as EngineApi,
    dataDir: join(base, 'data'),
    accounts: over.accounts ?? (async () => ({
      modelRuntime: { getModel: () => fakeModel } as never,
      getSelectedModel: () => over.selected === null ? null : fakeModel,
      hasConsent: async () => over.consent ?? true,
    })),
    rootOf: over.rootOf ?? (async (pid) => { if (!roots[pid]) throw new Error('unknown'); return roots[pid] }),
    ...(getDiagramReviewText ? { getDiagramReviewText: (pid) => getDiagramReviewText(pid) } : {}),
    ...(getExportPreviewText ? { getExportPreviewText: (pid) => getExportPreviewText(pid) } : {}),
    emit: (pid, e) => events.push({ pid, e }),
    createSession: async (spec) => { const s = new FakeSession(spec); sessions.push(s); return s as unknown as PiSession }
  })
  const of = (pid: string, type: AgentEvent['type']) => events.filter((x) => x.pid === pid && x.e.type === type).map((x) => x.e)
  return { svc, events, sessions, roots, base, of }
}

/** Promise có resolve gọi được từ ngoài (không dùng timer). */
const deferred = <T,>() => {
  let resolve: (v: T) => void = () => {}
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
/** Kịch bản: gọi write trong dự án rồi kết thúc. */
const writeScript = (input: Record<string, unknown> = { path: 'b.txt', content: 'mới' }) => async (s: FakeSession) => {
  await s.call('write', input)
  s.finish()
}

describe('AgentService (phiên giả)', () => {
  it('chế độ mặc định là ask; phiên tạo ở gốc dự án (realpath), agentDir riêng, tool đọc + 9 tool đồ thị', async () => {
    const { svc, sessions, roots, base } = setup()
    expect(svc.getMode('p1')).toBe('ask')
    await svc.prompt('p1', 'chào', TARGET)
    const spec = sessions[0].spec
    expect(spec.cwd).toBe(realpathSync.native(roots.p1))
    expect(spec.agentDir.startsWith(join(base, 'data'))).toBe(true)
    expect(sessions[0].active.sort()).toEqual([...ASK_TOOLS, ...GRAPH].sort())
    expect(ASK_TOOLS).toEqual(['read', 'grep', 'find', 'ls'])
    expect(EDIT_TOOLS).toEqual(['read', 'grep', 'find', 'ls', 'edit', 'write', 'run_process'])
    expect(sessions[0].model).toEqual({ ...TARGET, id: 'm1' })
  })

  it('text_delta → sự kiện text; kết thúc → done có citations đã kiểm chứng (trích dẫn sai bị đánh dấu)', async () => {
    const { svc, sessions, of } = setup()
    await svc.prompt('p1', 'hỏi', TARGET) // phiên được tạo ở lượt đầu; kịch bản đặt cho lượt sau
    sessions[0].script = async (s) => { s.delta('Xem [[a.py:1-1]] '); s.delta('và [[sai.py:1-2]]'); s.finish() }
    await svc.prompt('p1', 'hỏi tiếp', TARGET)
    expect(of('p1', 'text')).toEqual([{ type: 'text', delta: 'Xem [[a.py:1-1]] ' }, { type: 'text', delta: 'và [[sai.py:1-2]]' }])
    const done = of('p1', 'done').at(-1) as Extract<AgentEvent, { type: 'done' }>
    expect(done.text).toBe('Xem [[a.py:1-1]] và [[sai.py:1-2]]')
    expect(done.citations.map((c) => [c.file, c.valid])).toEqual([['a.py', true], ['sai.py', false]])
  })

  it('tool_execution_start/end → sự kiện tool', async () => {
    const { svc, sessions, of } = setup()
    await svc.prompt('p1', 'a', TARGET)
    sessions[0].script = async (s) => { await s.call('search', { query: 'x' }); s.finish() }
    await svc.prompt('p1', 'b', TARGET)
    expect(of('p1', 'tool')).toEqual([{ type: 'tool', name: 'search', status: 'start' }, { type: 'tool', name: 'search', status: 'end', error: false }])
  })

  it('setMode("edit") cấu hình lại phiên tại chỗ với tool sửa, giữ nguyên phiên', async () => {
    const { svc, sessions } = setup()
    await svc.prompt('p1', 'a', TARGET)
    svc.setMode('p1', 'edit')
    expect(svc.getMode('p1')).toBe('edit')
    await tick()
    expect(sessions).toHaveLength(1)
    expect(sessions[0].active.sort()).toEqual([...EDIT_TOOLS, ...GRAPH].sort())
    svc.setMode('p1', 'ask')
    await tick()
    expect(sessions[0].active.sort()).toEqual([...ASK_TOOLS, ...GRAPH].sort())
  })

  it('chế độ đặt trước khi có phiên được áp dụng khi tạo phiên', async () => {
    const { svc, sessions } = setup()
    svc.setMode('p1', 'edit')
    await svc.prompt('p1', 'a', TARGET)
    expect(sessions[0].active.sort()).toEqual([...EDIT_TOOLS, ...GRAPH].sort())
  })

  it('lượt Sửa: write → approval; approve(true) cho qua, approve(false) chặn kèm lý do cho mô hình', async () => {
    const { svc, sessions, of } = setup()
    svc.setMode('p1', 'edit')
    await svc.prompt('p1', 'a', TARGET)
    const s = sessions[0]
    s.script = writeScript()
    let run = svc.prompt('p1', 'viết b.txt', TARGET)
    await vi.waitFor(() => expect(of('p1', 'approval')).toHaveLength(1))
    const req = (of('p1', 'approval')[0] as Extract<AgentEvent, { type: 'approval' }>).request
    expect(req).toMatchObject({ tool: 'write', path: 'b.txt', before: '', after: 'mới' })
    expect(svc.pending('p1')).toBe(1)
    svc.approve('p1', req.id, true)
    await run
    expect(s.decisions.at(-1)).toBeUndefined()
    expect(of('p1', 'approval_closed')).toEqual([{ type: 'approval_closed', id: req.id }])

    run = svc.prompt('p1', 'viết lại', TARGET)
    await vi.waitFor(() => expect(of('p1', 'approval')).toHaveLength(2))
    const req2 = (of('p1', 'approval')[1] as Extract<AgentEvent, { type: 'approval' }>).request
    svc.approve('p1', req2.id, false)
    await run
    expect(s.decisions.at(-1)).toEqual({ block: true, reason: 'Người dùng từ chối thao tác này' })
    expect(svc.pending('p1')).toBe(0)
  })

  it('abort khi đang chờ duyệt → approval_closed, yêu cầu bị từ chối, prompt() kết thúc, không còn yêu cầu treo', async () => {
    const { svc, sessions, of } = setup()
    svc.setMode('p1', 'edit')
    await svc.prompt('p1', 'a', TARGET)
    sessions[0].script = writeScript()
    const run = svc.prompt('p1', 'viết', TARGET)
    await vi.waitFor(() => expect(svc.pending('p1')).toBe(1))
    await svc.abort('p1')
    await run
    expect(sessions[0].decisions.at(-1)).toMatchObject({ block: true })
    expect(of('p1', 'approval_closed')).toHaveLength(1)
    expect(svc.pending('p1')).toBe(0)
    expect(of('p1', 'error').at(-1)).toEqual({ type: 'error', code: 'ai_cancelled', message: 'Đã dừng' })
  })

  it('setMode("ask") khi đang chờ duyệt → từ chối', async () => {
    const { svc, sessions } = setup()
    svc.setMode('p1', 'edit')
    await svc.prompt('p1', 'a', TARGET)
    sessions[0].script = writeScript()
    const run = svc.prompt('p1', 'viết', TARGET)
    await vi.waitFor(() => expect(svc.pending('p1')).toBe(1))
    svc.setMode('p1', 'ask')
    await run
    expect(sessions[0].decisions.at(-1)).toMatchObject({ block: true })
    expect(svc.pending('p1')).toBe(0)
  })

  it('setMode("edit") khi đang chờ duyệt cũng từ chối yêu cầu cũ', async () => {
    const { svc, sessions } = setup()
    svc.setMode('p1', 'edit')
    await svc.prompt('p1', 'a', TARGET)
    sessions[0].script = writeScript()
    const run = svc.prompt('p1', 'viết', TARGET)
    await vi.waitFor(() => expect(svc.pending('p1')).toBe(1))
    svc.setMode('p1', 'edit')
    await run
    expect(svc.pending('p1')).toBe(0)
  })

  it.each([
    ['401 Unauthorized', 'ai_unauthorized', 'API key bị từ chối. Kiểm tra lại trong Cài đặt.'],
    ['429 Too Many Requests', 'ai_rate_limited', 'Đã chạm hạn mức hoặc giới hạn tốc độ của nhà cung cấp. Kiểm tra hạn mức rồi thử lại.'],
    // [NEX-free-limit-msg]: cổng miễn phí của OpenCode (Nex) trả FreeUsageLimitError hoặc provider.free-limit, kể cả kèm mã 429.
    ['FreeUsageLimitError: Free usage limit reached', 'ai_rate_limited', 'Model miễn phí OpenCode đã chạm hạn mức tạm thời hoặc chưa đăng nhập. Hãy thử lại sau, chọn model miễn phí khác (ví dụ deepseek-v4.1-flash-free), hoặc kết nối tài khoản dự phòng trong Cài đặt.'],
    ['429 {"error":{"type":"FreeUsageLimitError","message":"Free usage limit reached"}}', 'ai_rate_limited', 'Model miễn phí OpenCode đã chạm hạn mức tạm thời hoặc chưa đăng nhập. Hãy thử lại sau, chọn model miễn phí khác (ví dụ deepseek-v4.1-flash-free), hoặc kết nối tài khoản dự phòng trong Cài đặt.'],
    ['429 {"error":{"code":"provider.free-limit"}}', 'ai_rate_limited', 'Model miễn phí OpenCode đã chạm hạn mức tạm thời hoặc chưa đăng nhập. Hãy thử lại sau, chọn model miễn phí khác (ví dụ deepseek-v4.1-flash-free), hoặc kết nối tài khoản dự phòng trong Cài đặt.'],
    ['fetch failed: ECONNREFUSED', 'ai_unreachable', 'Không kết nối được tới nhà cung cấp AI.'],
    // AI-05: stream đứt giữa câu trả lời cũng là mất kết nối, không phải "Trợ lý AI gặp lỗi" chung.
    ['stream ended without a finish reason', 'ai_unreachable', 'Không kết nối được tới nhà cung cấp AI.'],
    ['Premature close', 'ai_unreachable', 'Không kết nối được tới nhà cung cấp AI.'],
    ['socket hang up', 'ai_unreachable', 'Không kết nối được tới nhà cung cấp AI.']
  ])('nhà cung cấp lỗi "%s" → sự kiện error tiếng Việt, prompt() không ném, lượt sau vẫn chạy', async (raw, code, message) => {
    const { svc, sessions, of } = setup()
    await svc.prompt('p1', 'a', TARGET)
    sessions[0].script = async (s) => { s.finish('error', raw) }
    await expect(svc.prompt('p1', 'b', TARGET)).resolves.toBeUndefined()
    expect(of('p1', 'error').at(-1)).toMatchObject({ type: 'error', code, message })
    sessions[0].script = async (s) => { s.delta('ok'); s.finish() }
    await svc.prompt('p1', 'c', TARGET)
    expect(of('p1', 'done').at(-1)).toMatchObject({ type: 'done', text: 'ok' })
  })

  it('session.prompt ném lỗi → sự kiện error, prompt() vẫn resolve', async () => {
    const { svc, sessions, of } = setup()
    await svc.prompt('p1', 'a', TARGET)
    sessions[0].script = async () => { throw new Error('fetch failed') }
    await expect(svc.prompt('p1', 'b', TARGET)).resolves.toBeUndefined()
    expect(of('p1', 'error').at(-1)).toMatchObject({ code: 'ai_unreachable' })
  })

  it('chưa đồng ý gửi mã → consent_required; chưa cấu hình → ai_not_configured; không tạo phiên', async () => {
    const a = setup({ consent: false })
    await expect(a.svc.prompt('p1', 'x', TARGET)).rejects.toMatchObject({ code: 'consent_required' })
    const b = setup({ selected: null })
    await expect(b.svc.prompt('p1', 'x', TARGET)).rejects.toMatchObject({ code: 'ai_not_configured' })
    expect(a.sessions.length + b.sessions.length).toBe(0)
  })

  it('đang trả lời thì lượt mới bị từ chối với agent_busy', async () => {
    const { svc, sessions } = setup()
    await svc.prompt('p1', 'a', TARGET)
    let release = () => {}
    sessions[0].script = (s) => new Promise<void>((r) => { release = () => { s.finish(); r() } })
    const run = svc.prompt('p1', 'b', TARGET)
    await tick()
    await expect(svc.prompt('p1', 'c', TARGET)).rejects.toMatchObject({ code: 'agent_busy' })
    release()
    await run
  })

  it('hai dự án có phiên riêng; close(pid) dispose phiên và từ chối yêu cầu treo', async () => {
    const { svc, sessions, of } = setup()
    svc.setMode('p1', 'edit')
    await svc.prompt('p1', 'a', TARGET)
    await svc.prompt('p2', 'a', TARGET)
    expect(sessions).toHaveLength(2)
    expect(svc.getMode('p2')).toBe('ask')
    sessions[0].script = writeScript()
    const run = svc.prompt('p1', 'viết', TARGET)
    await vi.waitFor(() => expect(svc.pending('p1')).toBe(1))
    svc.close('p1')
    await run
    expect(sessions[0].disposed).toBe(true)
    expect(sessions[1].disposed).toBe(false)
    expect(sessions[0].decisions.at(-1)).toMatchObject({ block: true })
    expect(of('p1', 'approval_closed')).toHaveLength(1)
    expect(svc.pending('p1')).toBe(0)
    await svc.prompt('p1', 'mở lại', TARGET)
    expect(sessions).toHaveLength(3)
    svc.closeAll()
    await tick()
    expect(sessions[1].disposed && sessions[2].disposed).toBe(true)
  })

  it('approve với id lạ hoặc dự án chưa có phiên không ném', () => {
    const { svc } = setup()
    expect(() => svc.approve('p9', 'x', true)).not.toThrow()
    expect(svc.pending('p9')).toBe(0)
  })

  it('sau khi abort bắt đầu, tool_call write đến muộn bị từ chối ngay, không có sự kiện approval', async () => {
    const { svc, sessions, of } = setup()
    svc.setMode('p1', 'edit')
    await svc.prompt('p1', 'a', TARGET)
    let release = () => {}
    const gateOpen = new Promise<void>((r) => { release = r })
    sessions[0].script = async (s) => { await gateOpen; await s.call('write', { path: 'b.txt', content: 'x' }); s.finish() }
    const run = svc.prompt('p1', 'viết', TARGET)
    await tick()
    await svc.abort('p1')
    release()
    await run
    expect(sessions[0].decisions.at(-1)).toMatchObject({ block: true })
    expect(of('p1', 'approval')).toHaveLength(0)
    expect(svc.pending('p1')).toBe(0)
    // lượt mới bỏ cờ dừng: lại hỏi duyệt bình thường
    sessions[0].script = writeScript()
    const next = svc.prompt('p1', 'viết lại', TARGET)
    await vi.waitFor(() => expect(of('p1', 'approval')).toHaveLength(1))
    svc.close('p1')
    await next
  })

  it('allows a queued prompt after abort and the old prompt have both settled', async () => {
    const { svc, sessions } = setup()
    await svc.prompt('p1', 'first', TARGET)
    const gate = deferred<void>()
    sessions[0].script = async (session) => { await gate.promise; session.finish() }
    const oldPrompt = svc.prompt('p1', 'old', TARGET)
    await tick()
    await svc.abort('p1')
    await expect(svc.prompt('p1', 'too early', TARGET)).rejects.toMatchObject({ code: 'agent_busy' })
    gate.resolve()
    await oldPrompt
    sessions[0].script = async (session) => { session.finish() }
    await expect(svc.prompt('p1', 'queued', TARGET)).resolves.toBeUndefined()
    expect((await svc.snapshot('p1')).messages.at(-1)?.text).toBe('queued')
  })

  it('sau close() không phát sự kiện approval cho tool_call đến muộn', async () => {
    const { svc, sessions, of } = setup()
    svc.setMode('p1', 'edit')
    await svc.prompt('p1', 'a', TARGET)
    const s = sessions[0]
    svc.close('p1')
    expect(await s.handler({ type: 'tool_call', toolName: 'write', toolCallId: 'c', input: { path: 'b.txt', content: 'x' } })).toMatchObject({ block: true })
    expect(of('p1', 'approval')).toHaveLength(0)
  })

  it('abort khi tạo phiên thất bại không ném', async () => {
    const { svc } = setup()
    ;(svc as unknown as { deps: { createSession: () => Promise<never> } }).deps.createSession = async () => { throw new Error('nạp pi lỗi') }
    await svc.prompt('p1', 'a', TARGET)
    await expect(svc.abort('p1')).resolves.toBeUndefined()
  })

  it('ai_error không chứa nguyên văn lỗi nhà cung cấp có dạng khoá, chi tiết bị cắt ngắn', async () => {
    const { svc, sessions, of } = setup()
    await svc.prompt('p1', 'a', TARGET)
    sessions[0].script = async (s) => { s.finish('error', `weird failure sk-abcdef1234567890 Bearer xyz.secret ${'z'.repeat(500)}`) }
    await svc.prompt('p1', 'b', TARGET)
    const e = of('p1', 'error').at(-1) as Extract<AgentEvent, { type: 'error' }>
    expect(e.code).toBe('ai_error')
    expect(e.message).toMatch(/^Trợ lý AI gặp lỗi/)
    expect(e.message).not.toContain('sk-abcdef1234567890')
    expect(e.message).not.toContain('xyz.secret')
    expect(e.message.length).toBeLessThanOrEqual(260)
  })

  it('lỗi có mã ai_* từ lúc tạo phiên (thiếu runtime Nex) giữ nguyên mã thay vì thành ai_error chung', async () => {
    const { svc, of } = setup()
    ;(svc as unknown as { deps: { createSession: () => Promise<never> } }).deps.createSession = async () => {
      throw Object.assign(new Error('Chưa tìm thấy runtime Nex (OpenCode) trên máy này.'), { code: 'ai_runtime_missing' })
    }
    await svc.prompt('p1', 'a', TARGET)
    const e = of('p1', 'error').at(-1) as Extract<AgentEvent, { type: 'error' }>
    expect(e.code).toBe('ai_runtime_missing')
    expect(e.message).toContain('runtime Nex')
  })

  it('tiến trình Nex chết lúc khởi động hiện câu gốc ở detail thay vì chỉ ai_error trống', async () => {
    const { svc, of } = setup()
    ;(svc as unknown as { deps: { createSession: () => Promise<never> } }).deps.createSession = async () => {
      const error = new Error('Tiến trình Nex thoát khi khởi động')
      error.name = 'NexStartError'
      throw error
    }
    await svc.prompt('p1', 'a', TARGET)
    const e = of('p1', 'error').at(-1) as Extract<AgentEvent, { type: 'error' }>
    expect(e.code).toBe('ai_error')
    expect(e.detail).toContain('Tiến trình Nex thoát')
  })
})

describe('AgentService durable conversations and long tasks', () => {
  it('restores the selected Pi transcript after close/reopen, with original user text and verified citations', async () => {
    const { svc, sessions } = setup()
    await svc.prompt('p1', 'bắt đầu', TARGET)
    sessions[0].script = async (session) => { session.delta('Xem [[a.py:1-1]]'); session.finish() }
    await svc.prompt('p1', 'tìm hàm', TARGET)
    const before = await svc.snapshot('p1')
    const id = before.session!.id
    svc.close('p1')
    await tick()
    const reopened = new AgentService((svc as unknown as { deps: ConstructorParameters<typeof AgentService>[0] }).deps)
    const restored = await reopened.snapshot('p1')
    expect(restored.session?.id).toBe(id)
    expect(restored.messages.filter((message) => message.role === 'user').map((message) => message.text)).toEqual(['bắt đầu', 'tìm hàm'])
    expect(restored.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'Xem [[a.py:1-1]]', citations: [{ file: 'a.py', valid: true }] })
    expect(restored.task).toMatchObject({ status: 'completed', sessionId: id, turns: 1 })
    expect(restored.usage.costUsd).toBeNull()
    reopened.closeAll()
  })

  it('forks Pi history without its task or execution grants and keeps the source unchanged', async () => {
    const { svc, sessions } = setup()
    await svc.prompt('p1', 'question originale', TARGET)
    const source = await svc.snapshot('p1')
    await svc.renameSession('p1', source.session!.id, 'Conversation nommée')
    svc.setExecution('p1', { policy: 'auto', allowCommands: true })
    const fork = await svc.forkSession('p1', source.session!.id)
    expect(fork.session?.id).not.toBe(source.session!.id)
    expect(fork.session?.title).toBe('Conversation nommée')
    expect(fork.messages.map((message) => message.text)).toEqual(source.messages.map((message) => message.text))
    expect(fork.task).toBeNull()
    expect(fork.execution).toEqual({ policy: 'review', allowCommands: false })
    await svc.prompt('p1', 'dans la branche', TARGET)
    expect(sessions.at(-1)!.spec.sessionManager!.buildSessionContext().messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: expect.stringContaining('question originale') })
    ]))
    expect((await svc.switchSession('p1', source.session!.id)).messages.map((message) => message.text)).toEqual(source.messages.map((message) => message.text))
  })

  it('passes image attachments to capable Pi models and rejects unknown or unsupported capability', async () => {
    const model = { ...TARGET, id: 'm1', input: ['text', 'image'] }
    const { svc, sessions } = setup({ accounts: async () => ({
      modelRuntime: { getModel: () => model } as never, getSelectedModel: () => model, hasConsent: async () => true
    }) })
    const image = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aX0AAAAASUVORK5CYII=' }
    await svc.prompt('p1', '', TARGET, { images: [image] })
    expect(sessions[0].promptOptions?.images).toEqual([{ type: 'image', ...image }])
    model.input = ['text']
    await expect(svc.prompt('p1', 'x', TARGET, { images: [image] })).rejects.toMatchObject({ code: 'image_not_supported' })
    model.input = []
    await expect(svc.prompt('p1', 'x', TARGET, { images: [image] })).rejects.toMatchObject({ code: 'image_not_supported' })
    const unconfigured = setup({ selected: null })
    await expect(unconfigured.svc.prompt('p1', 'x', TARGET, { images: [image] })).rejects.toMatchObject({ code: 'image_not_supported' })
  })

  it('new, rename, switch and delete operate on the canonical session without mixing projects or accounts', async () => {
    let account = 'account-a'
    const model = { ...TARGET, id: 'm1' }
    const { svc } = setup({ accounts: async () => ({
      modelRuntime: { getModel: () => model } as never, getSelectedModel: () => model,
      hasConsent: async () => true, sessionIdentity: () => account
    }) })
    await svc.prompt('p1', 'private-first', TARGET)
    const first = (await svc.snapshot('p1')).session!.id
    const next = await svc.newSession('p1')
    expect(next.session?.id).not.toBe(first)
    expect(next.messages).toEqual([])
    await svc.renameSession('p1', first, 'Phân tích đăng nhập')
    expect((await svc.listSessions('p1')).find((item) => item.id === first)?.title).toBe('Phân tích đăng nhập')
    await svc.switchSession('p1', first)
    expect((await svc.snapshot('p1')).messages[0].text).toBe('private-first')
    await expect(svc.switchSession('p2', first)).rejects.toMatchObject({ code: 'session_not_found' })
    account = 'account-b'
    svc.selectionChanged()
    expect(await svc.listSessions('p1')).toEqual([])
    await expect(svc.switchSession('p1', first)).rejects.toMatchObject({ code: 'session_not_found' })
    account = 'account-a'
    await svc.deleteSession('p1', first)
    expect((await svc.listSessions('p1')).some((item) => item.id === first)).toBe(false)
    await expect(svc.switchSession('p1', first)).rejects.toMatchObject({ code: 'session_not_found' })
    svc.closeAll()
  })

  it('plan is read-only, and command/automatic execution grants reset when the project closes', async () => {
    const { svc, sessions } = setup()
    svc.setMode('p1', 'plan')
    svc.setExecution('p1', { policy: 'auto', allowCommands: true })
    await svc.prompt('p1', 'lập kế hoạch', TARGET)
    expect(sessions[0].getActiveToolNames()).not.toContain('edit')
    expect(sessions[0].getActiveToolNames()).not.toContain('run_process')
    sessions[0].script = writeScript()
    await svc.prompt('p1', 'đề xuất thay đổi', TARGET)
    expect(sessions[0].decisions.at(-1)).toMatchObject({ block: true })
    svc.close('p1')
    expect(svc.getExecution('p1')).toEqual({ policy: 'review', allowCommands: false })
  })

  it('AI-03: chế độ Kế hoạch gửi kèm chỉ dẫn nêu tệp và kiểm thử dự kiến', async () => {
    const { svc, sessions } = setup()
    await svc.prompt('p1', 'mở phiên', TARGET)
    const seen: string[] = []
    sessions[0].script = async (s, text) => { seen.push(text); s.finish() }
    svc.setMode('p1', 'plan')
    await svc.prompt('p1', 'lập kế hoạch', TARGET)
    expect(seen.at(-1)).toContain(modeInstruction('plan'))
    svc.setMode('p1', 'ask')
    await svc.prompt('p1', 'hỏi', TARGET)
    expect(seen.at(-1)).not.toContain(modeInstruction('plan'))
    expect(seen.at(-1)).toContain(modeInstruction('ask'))
  })

  it('isolates history when resolved provider credentials change despite the same synchronous identity', async () => {
    let accountId = 'runtime-credential-a'
    const model = { ...TARGET, id: 'm1' }
    const { svc } = setup({ accounts: async () => ({
      modelRuntime: { getModel: () => model } as never, getSelectedModel: () => model,
      getConsentTarget: async () => ({ ...TARGET, accountId }),
      hasConsent: async () => true, sessionIdentity: () => 'stable-installed-account'
    }) })
    await svc.prompt('p1', 'private-runtime-history', { ...TARGET, accountId })
    const first = (await svc.snapshot('p1')).session!.id
    accountId = 'runtime-credential-b'
    const rotated = await svc.snapshot('p1')
    expect(rotated.session?.id).not.toBe(first)
    expect(rotated.messages).toEqual([])
    await expect(svc.switchSession('p1', first)).rejects.toMatchObject({ code: 'session_not_found' })
    svc.closeAll()
  })

  it('tác vụ dài không bị cắt theo ngân sách token/lượt: tiếp tục đến khi model kết thúc', async () => {
    const { svc, sessions, of } = setup()
    await svc.prompt('p1', 'initialize', TARGET)
    sessions[0].script = async (session) => {
      for (let turn = 0; turn < 42; turn++) {
        session.spec.beforeModelTurn!()
        session.emit({ type: 'message_end', message: { role: 'assistant', usage: { input: 10_000, output: 250, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } })
      }
      session.delta('finished'); session.finish()
    }
    await svc.prompt('p1', 'long tool work', TARGET)
    expect(of('p1', 'error')).toEqual([])
    expect(of('p1', 'done').at(-1)).toMatchObject({ text: 'finished' })
    const snap = await svc.snapshot('p1')
    expect(snap.task?.status).toBe('completed')
    expect(snap.task?.turns).toBeGreaterThanOrEqual(42)
    expect(snap.usage.inputTokens).toBe(420_000)
    svc.closeAll()
  })

  it('tool arguments/results and retry telemetry are bounded and redact the active secret', async () => {
    const { svc, sessions, of } = setup()
    rememberSecret('telemetry-test-credential')
    await svc.prompt('p1', 'initialize', TARGET)
    sessions[0].script = async (session) => {
      session.emit({ type: 'tool_execution_start', toolName: 'read', toolCallId: 'tool-a', args: { path: 'a.py', key: 'telemetry-test-credential' } })
      session.emit({ type: 'tool_execution_end', toolName: 'read', toolCallId: 'tool-a', isError: false, result: { content: [{ type: 'text', text: 'telemetry-test-credential ' + 'x'.repeat(50_000) }] } })
      session.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 1000, errorMessage: 'telemetry-test-credential timeout' })
      session.delta('done'); session.finish()
    }
    await svc.prompt('p1', 'inspect', TARGET)
    const detail = of('p1', 'tool_detail').at(-1) as Extract<AgentEvent, { type: 'tool_detail' }>
    expect(detail.tool).toMatchObject({ id: 'tool-a', status: 'completed', durationMs: expect.any(Number) })
    expect(detail.tool.output.length).toBeLessThanOrEqual(32_000)
    expect(detail.tool.input + detail.tool.output).not.toContain('telemetry-test-credential')
    expect(JSON.stringify(of('p1', 'retry'))).not.toContain('telemetry-test-credential')
    expect((await svc.snapshot('p1')).messages.at(-1)?.tools[0].id).toBe('tool-a')
    svc.closeAll()
  })

  it.each([
    ['known', 0.25], ['unknown', null], ['subscription', null], ['local', null], ['free', 0]
  ] as const)('preserves honest %s pricing and accumulates each task only once', async (pricing, expectedCost) => {
    const model = { ...TARGET, id: 'm1' }
    const { svc, sessions, of } = setup({ accounts: async () => ({
      modelRuntime: { getModel: () => model } as never, getSelectedModel: () => model,
      hasConsent: async () => true, selectedModelPricing: () => pricing
    }) })
    await svc.prompt('p1', 'initialize', TARGET)
    sessions[0].script = async (session) => {
      for (let turn = 0; turn < 2; turn++) session.emit({ type: 'message_end', message: {
        role: 'assistant', usage: { input: 4, output: 2, cacheRead: 1, cacheWrite: 0, cost: { total: 0.125 } }
      } })
      session.finish()
    }
    await svc.prompt('p1', 'first task', TARGET)
    expect((await svc.snapshot('p1')).usage).toMatchObject({ inputTokens: 8, outputTokens: 4, cacheReadTokens: 2, costUsd: expectedCost })
    await svc.prompt('p1', 'second task', TARGET)
    expect((of('p1', 'usage').at(-1) as Extract<AgentEvent, { type: 'usage' }>).usage).toMatchObject({
      inputTokens: 16, outputTokens: 8, cacheReadTokens: 4, costUsd: expectedCost === null ? null : expectedCost * 2
    })
    svc.closeAll()
  })

  it('retains completed model usage when cancellation interrupts the rest of a task', async () => {
    const { svc, sessions } = setup()
    await svc.prompt('p1', 'initialize', TARGET)
    const received = deferred<void>()
    sessions[0].script = (session) => new Promise<void>((resolve) => {
      session.emit({ type: 'message_end', message: {
        role: 'assistant', usage: { input: 9, output: 3, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }
      } })
      session.abort = async () => { session.aborted = true; session.finish(); resolve() }
      received.resolve()
    })
    const run = svc.prompt('p1', 'work then wait', TARGET)
    await received.promise
    await svc.abort('p1')
    await run
    svc.close('p1')
    const restored = await svc.snapshot('p1')
    expect(restored.task?.status).toBe('cancelled')
    expect(restored.usage).toMatchObject({ inputTokens: 9, outputTokens: 3, costUsd: null })
    svc.closeAll()
  })

  it('ghi usage của lượt tóm tắt context vào task/session và phát sự kiện compaction', async () => {
    const { svc, sessions, of } = setup()
    await svc.prompt('p1', 'initialize', TARGET)
    sessions[0].script = async (session) => {
      session.emit({ type: 'compaction_start', reason: 'threshold' })
      session.emit({ type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false, result: {
        summary: 'short context', usage: { input: 8, output: 4, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }
      } })
      session.delta('đã tóm tắt xong'); session.finish()
    }
    await svc.prompt('p1', 'summarize', TARGET)
    expect(of('p1', 'error')).toEqual([])
    expect(of('p1', 'done').at(-1)).toMatchObject({ text: 'đã tóm tắt xong' })
    expect((await svc.snapshot('p1')).usage).toMatchObject({ inputTokens: 8, outputTokens: 4, costUsd: null })
    expect(of('p1', 'compaction')).toEqual([{ type: 'compaction', active: true }, { type: 'compaction', active: false }])
    svc.closeAll()
  })

  it('phát số context của Pi sau mỗi lượt gọi model, chỉ khi số đổi, và đưa vào snapshot', async () => {
    const { svc, sessions, of } = setup()
    await svc.prompt('p1', 'initialize', TARGET)
    expect((await svc.snapshot('p1')).context).toBeUndefined() // phiên trống: Pi chưa có số nào
    const report = (tokens: number | null) => { sessions[0].contextUsage = { tokens, contextWindow: 200_000, percent: tokens === null ? null : tokens / 2000 } }
    sessions[0].script = async (session) => {
      report(5_000); session.emit({ type: 'turn_end' })
      session.emit({ type: 'turn_end' }) // số không đổi thì không phát lại
      report(12_000); session.emit({ type: 'turn_end' })
      session.delta('xong'); session.finish()
    }
    await svc.prompt('p1', 'làm việc', TARGET)
    expect(of('p1', 'context')).toEqual([
      { type: 'context', context: { tokens: 5_000, window: 200_000 } },
      { type: 'context', context: { tokens: 12_000, window: 200_000 } }
    ])
    expect((await svc.snapshot('p1')).context).toEqual({ tokens: 12_000, window: 200_000 })
    // Sau khi tóm tắt Pi chưa có số mới (tokens null): phải ẩn chứ không giữ số cũ.
    sessions[0].script = async (session) => {
      report(null)
      session.emit({ type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false })
      session.finish()
    }
    await svc.prompt('p1', 'tóm tắt', TARGET)
    expect(of('p1', 'context').at(-1)).toEqual({ type: 'context', context: null })
    expect((await svc.snapshot('p1')).context).toBeUndefined()
    svc.closeAll()
  })

  it.each([[0, 200_000], [-5, 200_000], [Number.NaN, 200_000], [1_000, 0], [1_000, Number.POSITIVE_INFINITY]])('không phát số context vô nghĩa (%s / %s)', async (tokens, contextWindow) => {
    const { svc, sessions, of } = setup()
    await svc.prompt('p1', 'initialize', TARGET)
    sessions[0].contextUsage = { tokens, contextWindow, percent: null }
    sessions[0].script = async (session) => { session.emit({ type: 'turn_end' }); session.finish() }
    await svc.prompt('p1', 'x', TARGET)
    expect(of('p1', 'context')).toEqual([])
    expect((await svc.snapshot('p1')).context).toBeUndefined()
    svc.closeAll()
  })

  it('Pi ném lỗi khi tính context thì lượt vẫn xong bình thường, chỉ không có vòng', async () => {
    const { svc, sessions, of } = setup()
    await svc.prompt('p1', 'initialize', TARGET)
    sessions[0].contextFails = true
    sessions[0].script = async (session) => { session.emit({ type: 'turn_end' }); session.delta('vẫn xong'); session.finish() }
    await svc.prompt('p1', 'x', TARGET)
    expect(of('p1', 'done').at(-1)).toMatchObject({ text: 'vẫn xong' })
    expect(of('p1', 'context')).toEqual([])
    expect((await svc.snapshot('p1')).context).toBeUndefined()
    svc.closeAll()
  })

  it('ẩn vòng context khi cửa sổ của model tuỳ chỉnh chỉ là giá trị mặc định chứ không phải số người dùng khai', async () => {
    const model = { ...TARGET, id: 'm1' }
    const { svc, sessions, of } = setup({ accounts: async () => ({
      modelRuntime: { getModel: () => model } as never, getSelectedModel: () => model,
      hasConsent: async () => true, selectedModelWindowKnown: () => false
    }) })
    await svc.prompt('p1', 'initialize', TARGET)
    sessions[0].contextUsage = { tokens: 3_000, contextWindow: 4096, percent: 73 }
    sessions[0].script = async (session) => { session.emit({ type: 'turn_end' }); session.finish() }
    await svc.prompt('p1', 'x', TARGET)
    expect(of('p1', 'context')).toEqual([])
    expect((await svc.snapshot('p1')).context).toBeUndefined()
    svc.closeAll()
  })

  it('snapshot dùng cửa sổ của model đang chọn vì phiên Pi chỉ đổi model ở lượt gửi kế tiếp', async () => {
    const model = { ...TARGET, id: 'm2', contextWindow: 1_000_000 }
    const { svc, sessions } = setup({ accounts: async () => ({
      modelRuntime: { getModel: () => model } as never, getSelectedModel: () => model, hasConsent: async () => true
    }) })
    await svc.prompt('p1', 'initialize', TARGET)
    sessions[0].contextUsage = { tokens: 40_000, contextWindow: 128_000, percent: 31 } // model cũ của phiên
    expect((await svc.snapshot('p1')).context).toEqual({ tokens: 40_000, window: 1_000_000 })
    svc.closeAll()
  })
})

describe('scrub', () => {
  it('che gsk_, AIza, JWT, Bearer và giá trị key đang active', () => {
    rememberSecret('active-key-value-xyz')
    const raw = 'gsk_abcdef123456 AIzaSyA123456789 AIza eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig active-key-value-xyz Bearer tok sk-abcdef123456'
    const out = scrub(raw)
    for (const needle of ['gsk_abcdef123456', 'AIzaSyA123456789', 'eyJhbGciOiJIUzI1NiJ9', 'active-key-value-xyz', 'tok', 'sk-abcdef123456'])
      expect(out).not.toContain(needle)
    expect(out).toContain('***')
    expect(out.length).toBeLessThanOrEqual(200)
  })
})

describe('AgentService (huỷ lượt đang khởi động)', () => {
  const modelChoice: AgentAccounts = {
    modelRuntime: { getModel: () => ({ ...TARGET, id: 'm1' }) } as unknown as AgentAccounts['modelRuntime'],
    getSelectedModel: () => ({ provider: TARGET.provider, id: 'm1' }),
    hasConsent: async () => true,
  }

  it('đổi đích nhận lúc chờ kết quả đồng ý cũ → không tạo phiên', async () => {
    const checked = deferred<void>()
    const consent = deferred<boolean>()
    let selection = { ...TARGET, id: 'm1' }
    const { svc, sessions, events } = setup({
      accounts: async () => ({
        modelRuntime: { getModel: () => selection } as unknown as AgentAccounts['modelRuntime'],
        getSelectedModel: () => selection,
        hasConsent: async () => { checked.resolve(undefined); return consent.promise },
      }),
    })
    const run = svc.prompt('p1', 'hỏi', TARGET)
    await checked.promise
    selection = { ...selection, baseUrl: 'https://test.example/another-endpoint' }
    consent.resolve(true)

    await expect(run).rejects.toMatchObject({ code: 'ai_provider_changed' })
    expect(sessions).toHaveLength(0)
    expect(events).toHaveLength(0)
  })

  it('closeAll trong lúc nạp model: lượt cũ không tạo phiên, không phát done/error', async () => {
    const gate = deferred<typeof modelChoice>()
    const { svc, events, sessions, base } = setup({ accounts: () => gate.promise })
    const run = svc.prompt('p1', 'hỏi', TARGET)
    svc.closeAll()
    gate.resolve(modelChoice)
    await expect(run).resolves.toBeUndefined()
    expect(sessions).toHaveLength(0)
    expect(events).toHaveLength(0)
    rmSync(base, { recursive: true, force: true })
  })

  it('close trong lúc chờ root: không tạo phiên sau khi root về', async () => {
    const asked = deferred<void>()
    const gate = deferred<string>()
    const { svc, events, sessions, roots, base } = setup({
      rootOf: () => { asked.resolve(undefined); return gate.promise }
    })
    const run = svc.prompt('p1', 'hỏi', TARGET)
    await asked.promise
    svc.close('p1')
    gate.resolve(roots.p1)
    await expect(run).resolves.toBeUndefined()
    expect(sessions).toHaveLength(0)
    expect(events).toHaveLength(0)
    rmSync(base, { recursive: true, force: true })
  })

  it('abort trong lúc nạp model: panel nhận ai_cancelled ngay, phiên không được tạo', async () => {
    const gate = deferred<typeof modelChoice>()
    const { svc, of, sessions, base } = setup({ accounts: () => gate.promise })
    const run = svc.prompt('p1', 'hỏi', TARGET)
    await svc.abort('p1')
    expect(of('p1', 'error').at(-1)).toMatchObject({ type: 'error', code: 'ai_cancelled' })
    gate.resolve(modelChoice)
    await expect(run).resolves.toBeUndefined()
    expect(sessions).toHaveLength(0)
    expect(of('p1', 'done')).toHaveLength(0)
    rmSync(base, { recursive: true, force: true })
  })

  it('lượt mới sau closeAll không nhận done/error trễ của lượt cũ', async () => {
    const gate = deferred<typeof modelChoice>()
    const { svc, of, base } = setup({ accounts: () => gate.promise })
    const old = svc.prompt('p1', 'cũ', TARGET)
    svc.closeAll()
    gate.resolve(modelChoice)
    await old
    await svc.prompt('p1', 'mới', TARGET)
    await svc.prompt('p1', 'mới nữa', TARGET)
    expect(of('p1', 'done')).toHaveLength(2) // chỉ hai lượt mới, lượt cũ bị huỷ không phát gì
    expect(of('p1', 'error')).toHaveLength(0)
    rmSync(base, { recursive: true, force: true })
  })
})

describe('AgentService + NexSession (checkpoint, rollback, retry)', () => {
  function setupNex() {
    const base = mkdtempSync(join(tmpdir(), 'ng-nex-svc-'))
    const root = join(base, 'p1')
    mkdirSync(root)
    writeFileSync(join(root, 'a.py'), 'x = 1\n')
    const events: { pid: string; e: AgentEvent }[] = []
    let listener: ((event: { type: string; data?: Record<string, unknown> }) => void) | null = null
    let interrupts = 0
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_nex' } },
      async prompt() {},
      async interrupt() { interrupts++ },
      async setModel() {},
      async replyPermission() {},
      subscribe(fn) { listener = fn; return () => { listener = null } }
    }
    const refresh = vi.fn(async () => ({}))
    const code = vi.fn(async (_pid: string, file: string, start: number, end: number) => ({ file, start, end, text: 'x = 1' }))
    const fakeModel = { ...TARGET, id: 'm1' }
    const svc = new AgentService({
      api: { code, refresh } as unknown as EngineApi,
      dataDir: join(base, 'data'),
      accounts: async () => ({
        modelRuntime: { getModel: () => fakeModel } as never,
        getSelectedModel: () => fakeModel,
        hasConsent: async () => true,
      }),
      rootOf: async () => root,
      emit: (pid, e) => events.push({ pid, e }),
      createSession: async (spec) => new NexSession({
        root: spec.cwd,
        client,
        model: spec.model,
        gate: spec.gate,
        isEdit: () => (spec.getMode?.() ?? 'edit') === 'edit',
        getCheckpoints: () => spec.getTask?.()?.checkpoints ?? null,
        assertEditable: spec.assertEditable,
        onCheckpoint: spec.onCheckpoint,
        onProviderFailure: spec.onProviderFailure,
        onTurn: spec.beforeModelTurn,
      }) as unknown as PiSession
    })
    const emit = (event: { type: string; data?: Record<string, unknown> }) => listener?.(event)
    const of = (type: AgentEvent['type']) => events.filter((x) => x.pid === 'p1' && x.e.type === type).map((x) => x.e)
    return { svc, root, base, refresh, emit, of, interrupts: () => interrupts }
  }

  it.each([false, true])('[P1-R2-1] Nex bảo vệ checkpoint và rollback đúng tệp (đổi hội thoại: %s)', async (switchBack) => {
    const { svc, root, base, refresh, emit, of } = setupNex()
    try {
      svc.setMode('p1', 'edit')
      const run = svc.prompt('p1', 'sửa a.py', TARGET)
      await vi.waitFor(() => expect(of('session')).toHaveLength(1))
      await tick()
      emit({ type: 'session.tool.input.started', data: { sessionID: 'ses_nex', id: 'c_edit', name: 'edit' } })
      const diff = '--- a.py\n+++ a.py\n@@ -1,1 +1,2 @@\n x = 1\n+y = 2\n'
      emit({ type: 'permission.asked', data: { sessionID: 'ses_nex', id: 'per_1', action: 'edit', resources: ['a.py'], metadata: { filepath: 'a.py', diff } } })
      await vi.waitFor(() => expect(of('approval')).toHaveLength(1))
      const req = (of('approval')[0] as Extract<AgentEvent, { type: 'approval' }>).request
      svc.approve('p1', req.id, true)
      await tick()
      // OpenCode ghi tệp sau khi nhận replyPermission('once').
      writeFileSync(join(root, 'a.py'), 'x = 1\ny = 2\n')
      emit({ type: 'session.tool.success', data: { sessionID: 'ses_nex', id: 'c_edit', content: [] } })
      emit({ type: 'session.text.delta', data: { sessionID: 'ses_nex', delta: 'Đã sửa a.py.' } })
      emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_nex' } })
      await run

      const lastTask = (of('task').at(-1) as Extract<AgentEvent, { type: 'task' }>).task
      expect(lastTask.status).toBe('completed')
      expect(lastTask.checkpointIds).toHaveLength(1)
      expect(refresh).toHaveBeenCalledTimes(1)

      const cps = await svc.checkpoints('p1', lastTask.id)
      expect(cps).toHaveLength(1)
      expect(cps[0]).toMatchObject({ path: 'a.py', before: 'x = 1\n', after: 'x = 1\ny = 2\n', state: 'applied', restored: false })

      if (switchBack) {
        // Cùng dự án và tài khoản, chỉ hội thoại sở hữu mới được xem hoặc hoàn tác checkpoint.
        const other = await svc.newSession('p1')
        expect(other.session?.id).not.toBe(lastTask.sessionId)
        await expect(svc.checkpoints('p1', lastTask.id)).rejects.toMatchObject({ code: 'task_not_found' })
        await expect(svc.rollback('p1', lastTask.id)).rejects.toMatchObject({ code: 'task_not_found' })
        expect(readFileSync(join(root, 'a.py'), 'utf8')).toBe('x = 1\ny = 2\n')
        expect(refresh).toHaveBeenCalledTimes(1)
        await svc.switchSession('p1', lastTask.sessionId)
        expect(await svc.checkpoints('p1', lastTask.id)).toEqual(cps)
      }
      const rolled = await svc.rollback('p1', lastTask.id)
      expect(rolled).toEqual({ restored: ['a.py'], conflicts: [] })
      expect(readFileSync(join(root, 'a.py'), 'utf8')).toBe('x = 1\n')
      const afterRollbackTask = switchBack ? (await svc.snapshot('p1')).task
        : (of('task').at(-1) as Extract<AgentEvent, { type: 'task' }>).task
      expect(afterRollbackTask?.checkpointIds).toEqual([])
      expect(refresh).toHaveBeenCalledTimes(2)
    } finally {
      svc.closeAll()
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('xả cờ bận trước khi phát done/task(completed) khi refreshGraph chậm để rollbackWithApproval gọi ngay không dính agent_busy', async () => {
    const { svc, root, base, refresh, emit, of } = setupNex()
    const refreshGate = deferred<Record<string, never>>()
    refresh.mockImplementationOnce(() => refreshGate.promise)
    try {
      svc.setMode('p1', 'edit')
      const run = svc.prompt('p1', 'sửa a.py', TARGET)
      await vi.waitFor(() => expect(of('session')).toHaveLength(1))
      await tick()
      emit({ type: 'session.tool.input.started', data: { sessionID: 'ses_nex', id: 'c_edit_idle', name: 'edit' } })
      const diff = '--- a.py\n+++ a.py\n@@ -1,1 +1,2 @@\n x = 1\n+y = 2\n'
      emit({ type: 'permission.asked', data: { sessionID: 'ses_nex', id: 'per_idle', action: 'edit', resources: ['a.py'], metadata: { filepath: 'a.py', diff } } })
      await vi.waitFor(() => expect(of('approval')).toHaveLength(1))
      const req = (of('approval')[0] as Extract<AgentEvent, { type: 'approval' }>).request
      svc.approve('p1', req.id, true)
      await tick()
      writeFileSync(join(root, 'a.py'), 'x = 1\ny = 2\n')
      emit({ type: 'session.tool.success', data: { sessionID: 'ses_nex', id: 'c_edit_idle', content: [] } })
      emit({ type: 'session.text.delta', data: { sessionID: 'ses_nex', delta: 'Đã sửa a.py.' } })
      emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_nex' } })

      // Trong lúc refreshGraph còn đang chờ, chưa được phát `done` hay task `completed`.
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      expect(of('done')).toHaveLength(0)
      expect(svc.hasActiveTurn()).toBe(true)

      // Ngay khi refreshGraph xong, `done` phát ra khi hasActiveTurn() đã false -> rollbackWithApproval chạy ngay không lỗi.
      refreshGate.resolve({})
      await vi.waitFor(() => expect(of('done')).toHaveLength(1))
      expect(svc.hasActiveTurn()).toBe(false)
      const lastTask = (of('task').at(-1) as Extract<AgentEvent, { type: 'task' }>).task
      expect(lastTask.status).toBe('completed')
      expect(lastTask.checkpointIds).toHaveLength(1)

      const preview = await svc.previewHunkRollback('p1', lastTask.id)
      const rolled = await svc.rollbackWithApproval('p1', lastTask.id, true, { hunkIds: preview.hunks.map((h) => h.hunk_id) })
      expect(rolled.applied_hunks).toHaveLength(1)
      expect(readFileSync(join(root, 'a.py'), 'utf8')).toBe('x = 1\n')
      await run
    } finally {
      svc.closeAll()
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('B27-17b: enqueueDelivery(send_now) không tự bắn đúp lượt thứ 2 và snapshot giữ checkpointTask qua lượt hỏi chỉ đọc kế tiếp', async () => {
    const { svc, root, base, emit, of } = setupNex()
    try {
      svc.setMode('p1', 'edit')
      // Khởi tạo phiên rồi xếp `send_now` giống hệt luồng useAgentController.run()
      const initRun = svc.prompt('p1', 'khởi tạo', TARGET)
      await vi.waitFor(() => expect(of('session')).toHaveLength(1))
      await tick()
      emit({ type: 'session.text.delta', data: { sessionID: 'ses_nex', delta: 'Sẵn sàng.' } })
      emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_nex' } })
      await initRun

      const sid = (await svc.snapshot('p1')).session?.id ?? ''
      expect(sid).toBeTruthy()
      const dlv = await svc.enqueueDelivery('p1', { sessionId: sid, kind: 'send_now', text: 'sửa a.py', status: 'queued' })

      const tasksBefore = of('task').length
      const editRun = svc.prompt('p1', 'sửa a.py', TARGET)
      await tick()
      emit({ type: 'session.tool.input.started', data: { sessionID: 'ses_nex', id: 'c_edit_b27', name: 'edit' } })
      const diff = '--- a.py\n+++ a.py\n@@ -1,1 +1,2 @@\n x = 1\n+y = 2\n'
      emit({
        type: 'permission.asked',
        data: { sessionID: 'ses_nex', id: 'per_b27', action: 'edit', resources: ['a.py'], metadata: { filepath: 'a.py', diff } }
      })
      await vi.waitFor(() => expect(of('approval').length).toBeGreaterThanOrEqual(1))
      const req = (of('approval').at(-1) as Extract<AgentEvent, { type: 'approval' }>).request
      svc.approve('p1', req.id, true)
      await tick()
      writeFileSync(join(root, 'a.py'), 'x = 1\ny = 2\n')
      emit({ type: 'session.tool.success', data: { sessionID: 'ses_nex', id: 'c_edit_b27', content: [] } })
      emit({ type: 'session.text.delta', data: { sessionID: 'ses_nex', delta: 'Đã sửa a.py.' } })
      emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_nex' } })
      await editRun

      // Chờ vài tick để chắc chắn không có lượt ma nào tự chạy thêm từ deliveryQueue
      await new Promise((r) => setTimeout(r, 40))
      const editTasks = of('task').slice(tasksBefore) as Extract<AgentEvent, { type: 'task' }>[]
      const distinctTaskIds = new Set(editTasks.map((ev) => ev.task.id))
      expect(distinctTaskIds.size).toBe(1)
      const editTask = editTasks.at(-1)?.task
      expect(editTask?.checkpointIds).toHaveLength(1)
      const dlvAfter = (await svc.getDeliveryState('p1', sid)).items.find((i) => i.id === dlv.id)
      expect(dlvAfter?.status).toBe('acknowledged')

      // Lượt hỏi tiếp theo (chỉ đọc, checkpointIds: []) KHÔNG làm mất checkpointTask trong snapshot
      const followRun = svc.prompt('p1', 'giải thích ngắn', TARGET)
      await tick()
      emit({ type: 'session.text.delta', data: { sessionID: 'ses_nex', delta: 'Đã thêm y = 2.' } })
      emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_nex' } })
      await followRun

      const snap = await svc.snapshot('p1')
      expect(snap.task?.id).not.toBe(editTask?.id)
      expect(snap.task?.checkpointIds).toEqual([])
      expect(snap.checkpointTask?.id).toBe(editTask?.id)
      expect(snap.checkpointTask?.checkpointIds).toHaveLength(1)

      // Hoàn tác editTask -> checkpointTask trên snapshot sạch
      await svc.rollback('p1', editTask?.id ?? '')
      const snapAfter = await svc.snapshot('p1')
      expect(snapAfter.checkpointTask).toBeUndefined()
    } finally {
      svc.closeAll()
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('[P1-R2-2] Nex gặp session.retry.scheduled (ECONNREFUSED) → hiện retry rồi kết thúc bằng ai_unreachable', async () => {
    const { svc, base, emit, of, interrupts } = setupNex()
    try {
      const run = svc.prompt('p1', 'hỏi khi provider sập', TARGET)
      await vi.waitFor(() => expect(of('session')).toHaveLength(1))
      await tick()
      const sendRetry = (attempt: number) => emit({
        type: 'session.retry.scheduled',
        data: { sessionID: 'ses_nex', attempt, at: Date.now() + 2000, error: { type: 'provider.transport', message: 'ECONNREFUSED 127.0.0.1:41234' } }
      })
      sendRetry(2)
      sendRetry(3)
      sendRetry(4)
      await run

      expect(interrupts()).toBe(1)
      expect(of('retry')).toHaveLength(2)
      expect(of('retry')[0]).toMatchObject({ type: 'retry', attempt: 1, maxAttempts: 2 })
      expect(of('retry')[1]).toMatchObject({ type: 'retry', attempt: 2, maxAttempts: 2 })
      expect(of('error').at(-1)).toEqual({
        type: 'error',
        code: 'ai_unreachable',
        message: 'Không kết nối được tới nhà cung cấp AI.'
      })
    } finally {
      svc.closeAll()
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('G020 J06: NexGraphSessionLog public activity timeline', () => {
  it('khử trùng lặp sự kiện phát lại, lọc suy luận riêng tư và giữ trạng thái interrupted khi mất kết thúc', async () => {
    const { NexGraphSessionLog } = await import('../src/main/features/agent/session-log')
    const base = mkdtempSync(join(tmpdir(), 'ng-activity-log-'))
    try {
      const log = NexGraphSessionLog.create(base, base, { id: '11111111-1111-4111-8111-111111111111' })
      const sid = log.getSessionId()

      // Suy luận riêng tư phải bị bỏ hoàn toàn, không ghi đĩa cũng không vào timeline công khai.
      expect(log.appendActivityEvent({ sessionId: sid, turnId: 't1', kind: 'thinking', text: 'PRIVATE_THOUGHT_1' })).toBeNull()
      expect(log.appendActivityEvent({ sessionId: sid, turnId: 't1', kind: 'text', text: 'PRIVATE_FLAG', private: true })).toBeNull()

      // Lượt 1: tool c1 phát started hai lần (phát lại), sau đó completed.
      log.appendActivityEvent({ eventId: 'e1', sessionId: sid, turnId: 't1', callId: 'c1', kind: 'tool_start', toolName: 'search', timestamp: 100 })
      log.appendActivityEvent({ eventId: 'e1', sessionId: sid, turnId: 't1', callId: 'c1', kind: 'tool_start', toolName: 'search', timestamp: 105 })
      log.appendActivityEvent({ eventId: 'e2', sessionId: sid, turnId: 't1', callId: 'c1', kind: 'tool_end', toolName: 'search', isError: false, timestamp: 150 })
      log.appendActivityEvent({ eventId: 'e3', sessionId: sid, turnId: 't1', kind: 'turn_end', text: 'Tóm tắt công khai t1', timestamp: 160 })

      // Lượt 2: tool c2 thiếu sự kiện kết thúc -> phải là interrupted (tuyệt đối không completed).
      log.appendActivityEvent({ eventId: 'e4', sessionId: sid, turnId: 't2', callId: 'c2', kind: 'tool_start', toolName: 'read_code', timestamp: 200 })

      const timeline = log.getPublicActivityTimeline({ finalizeUnclosed: true, now: 300 })
      expect(timeline.stats).toEqual({ toolCalls: 2, complete: 1, interrupted: 1, failed: 0, running: 0 })
      expect(timeline.turns[0]?.status).toBe('completed')
      expect(timeline.turns[0]?.publicSummary).toBe('Tóm tắt công khai t1')
      expect(timeline.turns[1]?.status).toBe('interrupted')
      expect(timeline.turns[1]?.calls[0]?.status).toBe('interrupted')

      const rawDisk = readFileSync(log.getSessionFile(), 'utf8')
      expect(rawDisk).not.toContain('PRIVATE_THOUGHT_1')
      expect(rawDisk).not.toContain('PRIVATE_FLAG')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('M2.2-int: hydrateTranscriptArtifacts và sessionActivity nạp đầu ra dài (> 20_480 ký tự) qua defaultArtifactStore và đọc lại bằng readSessionArtifact', async () => {
    const { readSessionArtifact } = await import('../src/main/features/agent/artifacts')
    const { svc, sessions, base } = setup()
    try {
      await svc.prompt('p1', 'initialize', TARGET)
      const huge = `HEAD_MARKER ${'a'.repeat(4000)}\n{"api_key":"opaque_secret_artifact"}\nTypeError: boom in middle\n${'z'.repeat(20_000)} TAIL_MARKER`
      sessions[0].script = async (session) => {
        session.emit({ type: 'tool_execution_start', toolName: 'read_code', toolCallId: 'tool-big', args: { file: 'a.py' } })
        session.emit({
          type: 'tool_execution_end',
          toolName: 'read_code',
          toolCallId: 'tool-big',
          isError: false,
          result: { content: [{ type: 'text', text: huge }] }
        })
        session.delta('Đã đọc xong')
        session.finish()
      }
      await svc.prompt('p1', 'read big file', TARGET)

      const snap = await svc.snapshot('p1')
      const sid = snap.session!.id
      const snapTool = snap.messages.at(-1)?.tools[0]
      expect(snapTool?.output).toContain('@artifact.read(id="art_')
      expect(snapTool?.output).not.toContain('opaque_secret_artifact')

      const activity = await svc.sessionActivity('p1', sid)
      const actCall = activity.turns.flatMap((t) => t.calls).find((c) => c.callId === 'tool-big')
      expect(actCall?.artifactId).toMatch(/^art_/)
      expect(actCall?.output).toContain('@artifact.read(id="')

      const m = /@artifact\.read\(id="([^"]+)",\s*offset=(\d+)\)/.exec(actCall!.output!)
      expect(m).not.toBeNull()
      const page = readSessionArtifact('p1', sid, m![1], Number(m![2]), 4096)
      expect(page.text.length).toBeGreaterThan(0)
      expect(page.text).not.toContain('opaque_secret_artifact')
    } finally {
      svc.closeAll()
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('fail-closed khi aiSourceExcludes lỗi: không chạy storeFilteredOutput với excludePatterns undefined và không làm lọt đầu ra tool', async () => {
    const base = mkdtempSync(join(tmpdir(), 'ng-sess-excl-fail-'))
    const root = join(base, 'p1')
    mkdirSync(root)
    writeFileSync(join(root, 'a.py'), 'x\n')
    const sessions: FakeSession[] = []
    const fakeModel = { ...TARGET, id: 'm1' }
    const svc = new AgentService({
      api: {
        code: vi.fn(async (_pid: string, file: string, start: number, end: number) => ({ file, start, end, text: 'x' })),
        aiSourceExcludes: vi.fn(async () => {
          throw new Error('source scope unavailable')
        })
      } as unknown as EngineApi,
      dataDir: join(base, 'data'),
      accounts: async () => ({
        modelRuntime: { getModel: () => fakeModel } as never,
        getSelectedModel: () => fakeModel,
        hasConsent: async () => true
      }),
      rootOf: async () => root,
      emit: () => {},
      createSession: async (spec) => {
        const s = new FakeSession(spec)
        sessions.push(s)
        return s as unknown as PiSession
      }
    })
    try {
      await svc.prompt('p1', 'init', TARGET)
      const huge = `EXCLUDED_SECRET_PAYLOAD ${'x'.repeat(25_000)}`
      sessions[0].script = async (session) => {
        session.emit({ type: 'tool_execution_start', toolName: 'read_code', toolCallId: 'tool-fail', args: { file: 'secret.ts' } })
        session.emit({
          type: 'tool_execution_end',
          toolName: 'read_code',
          toolCallId: 'tool-fail',
          isError: false,
          result: { content: [{ type: 'text', text: huge }] }
        })
        session.delta('ok')
        session.finish()
      }
      await svc.prompt('p1', 'read', TARGET)

      const snap = await svc.snapshot('p1')
      const snapOut = snap.messages.at(-1)?.tools[0]?.output ?? ''
      expect(snapOut).not.toContain('EXCLUDED_SECRET_PAYLOAD')
      expect(snapOut).not.toContain('@artifact.read(')
      expect(snapOut).toContain('không xác minh được phạm vi loại trừ nguồn AI')

      const act = await svc.sessionActivity('p1', snap.session!.id)
      const actCall = act.turns.flatMap((t) => t.calls).find((c) => c.callId === 'tool-fail')
      expect(actCall?.output).not.toContain('EXCLUDED_SECRET_PAYLOAD')
      expect(actCall?.artifactId).toBeUndefined()
    } finally {
      svc.closeAll()
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('G034 K01 & K02: Branching, Rewind Workspace Isolation, Delivery Queue & Lost-ACK Safety', () => {
  const hashFile = (filePath: string) => createHash('sha256').update(readFileSync(filePath)).digest('hex')

  it('K01 test_fork_preserves_parent: previewBranch, forkSession(beforeMessageId, initial|asOf) và missingHistoryReplay', async () => {
    const { svc, sessions, base } = setup()
    try {
      await svc.prompt('p1', 'M1', TARGET)
      sessions[0].script = async (s) => { s.delta('M2'); s.finish() }
      await svc.prompt('p1', 'M2-ask', TARGET)
      await svc.prompt('p1', 'M3', TARGET)

      const parentSnap = await svc.snapshot('p1')
      const parentId = parentSnap.session!.id
      const userM3 = parentSnap.messages.filter((m) => m.role === 'user').at(-1)!
      // Phiên sống không hỗ trợ forkOcSession nhưng có ocId -> phải báo missingHistoryReplay rõ ràng
      const liveOcMock = sessions[0] as unknown as { forkOcSession?: (before?: string) => Promise<string | null> }
      expect(liveOcMock.forkOcSession).toBeUndefined()

      const preview = await svc.previewBranch('p1', {
        sessionId: parentId,
        beforeMessageId: userM3.id,
        forkPolicy: 'asOf'
      })
      expect(preview).toMatchObject({
        sessionId: parentId,
        beforeMessageId: userM3.id,
        forkPolicy: 'asOf',
        firstDroppedMessageId: userM3.id,
        keptCount: 4, // M1 (user+assistant) + M2-ask (user+assistant) trước M3 (user)
        droppedCount: 2, // M3 (user+assistant)
        workspaceFilesUntouched: true
      })

      const forked = await svc.forkSession('p1', {
        sessionId: parentId,
        beforeMessageId: userM3.id,
        forkPolicy: 'initial'
      })
      expect(forked.session!.id).not.toBe(parentId)
      expect(forked.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['M1', 'M2-ask'])
      expect(forked.messages.map((m) => m.text)).toContain('M2')
      expect(forked.messages.map((m) => m.text)).not.toContain('M3')

      // Mở lại nhánh gốc: còn đủ M3 và không nhân bản tin nhắn
      const switchedParent = await svc.switchSession('p1', parentId)
      expect(switchedParent.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['M1', 'M2-ask', 'M3'])
      expect(switchedParent.messages.map((m) => m.text)).toContain('M2')

      // Kiểm tra search & export đã lọc trên nhánh vừa tạo
      const hits = await svc.searchSessionMessages('p1', forked.session!.id, 'M2')
      expect(hits.length).toBeGreaterThanOrEqual(1)
      const exported = await svc.exportFilteredSession('p1', forked.session!.id)
      expect(exported.lineage?.parentSessionId).toBe(parentId)
      expect(exported.lineage?.forkPolicy).toBe('initial')
    } finally {
      svc.closeAll()
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('K01 ràng buộc bảo mật cứng: session/rewind ở Hỏi và Kế hoạch KHÔNG làm đổi hash tệp workspace trên đĩa, tách biệt rollback có cổng duyệt', async () => {
    const { svc, sessions, roots, base } = setup()
    try {
      const targetFile = join(roots.p1, 'a.py')
      writeFileSync(targetFile, 'original = 1\n')
      const beforeHash = hashFile(targetFile)

      await svc.prompt('p1', 'M1', TARGET)
      sessions[0].script = async (s) => { s.delta('M2'); s.finish() }
      await svc.prompt('p1', 'M2-q', TARGET)
      await svc.prompt('p1', 'M3', TARGET)

      const snap = await svc.snapshot('p1')
      const m2Id = snap.messages[2].id // M2 assistant

      // Chế độ Hỏi (ask)
      svc.setMode('p1', 'ask')
      const rewindAsk = await svc.rewindSession('p1', m2Id)
      expect(rewindAsk.workspaceFilesModified).toBe(false)
      expect(hashFile(targetFile)).toBe(beforeHash)
      expect((await svc.snapshot('p1')).messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['M1', 'M2-q'])
      expect((await svc.snapshot('p1')).messages.map((m) => m.text)).toContain('M2')

      // Chế độ Kế hoạch (plan)
      svc.setMode('p1', 'plan')
      const m1Id = snap.messages[0].id
      const rewindPlan = await svc.rewindSession('p1', m1Id)
      expect(rewindPlan.workspaceFilesModified).toBe(false)
      expect(hashFile(targetFile)).toBe(beforeHash)
      expect((await svc.snapshot('p1')).messages.map((m) => m.text)).toEqual(['M1'])

      // Khôi phục tệp qua CheckpointStore bị chặn cứng ở ask/plan hoặc khi chưa duyệt
      const { CheckpointStore } = await import('../src/main/features/agent/checkpoints')
      const cp = new CheckpointStore(roots.p1, join(base, 'cp'), '00000000-0000-4000-8000-000000000001')
      await expect(cp.rollbackWithApproval({ mode: 'ask', approved: true })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(cp.rollbackWithApproval({ mode: 'plan', approved: true })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(cp.rollbackWithApproval({ mode: 'edit', approved: false })).rejects.toMatchObject({ code: 'forbidden' })
      expect(hashFile(targetFile)).toBe(beforeHash)
    } finally {
      svc.closeAll()
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('K02: hàng đợi Q1/Q2/Q3, steer degrade khi không hỗ trợ, steer giữa lượt không kết thúc sớm Q1, rút Q2, và an toàn mất ACK (autoReplayAllowed: false)', async () => {
    const { svc, sessions, base } = setup()
    try {
      await svc.prompt('p1', 'init', TARGET)
      const s1Id = (await svc.snapshot('p1')).session!.id

      // 1. Khi không hỗ trợ steer: gửi 'steer' phải tự hạ về 'queue_next'
      svc.setSteerSupported(s1Id, false)
      const q1 = await svc.enqueueDelivery(s1Id === '' ? 'p1' : 'p1', { sessionId: s1Id, kind: 'send_now', text: 'Q1' })
      const q2 = await svc.enqueueDelivery('p1', { sessionId: s1Id, kind: 'steer', text: 'Q2' })
      const q3 = await svc.enqueueDelivery('p1', { sessionId: s1Id, kind: 'side_question', text: 'Q3 bên lề' })
      expect(q2.kind).toBe('queue_next')
      expect(q2.autoRetryAllowed).toBe(false)
      expect(q3.kind).toBe('side_question')

      // Rút Q2 để sửa và giữ đúng thứ tự các mục còn lại
      const q2b = await svc.enqueueDelivery('p1', { sessionId: s1Id, kind: 'queue_next', text: 'Q2b' })
      const withdrawn = svc.withdrawDelivery('p1', s1Id, q2.id)
      expect(withdrawn?.item.id).toBe(q2.id)
      expect(svc.takeNextDelivery('p1', s1Id)?.id).toBe(q1.id)

      // 2. Q1 gửi đi rồi mất ACK -> đánh dấu unknown_ack (autoRetryAllowed: false), TUYỆT ĐỐI không tự gửi lại
      svc.beginDeliverySend('p1', s1Id, q1.id, 'turn-q1')
      const lost = svc.markDeliveryAckLost('p1', s1Id, q1.id, 'Mất kết nối sau khi gửi')
      expect(lost.status).toBe('unknown_ack')
      expect(lost.autoRetryAllowed).toBe(false)
      // takeNextDelivery bỏ qua q1 đang unknown_ack, không gửi đúp!
      expect(svc.takeNextDelivery('p1', s1Id)?.id).toBe(q2b.id)

      // Đối chiếu khi server chưa trả đủ danh sách -> giữ unknown_ack, autoReplayCount === 0
      const partialReconcile = svc.reconcileDelivery('p1', s1Id, [], { completeAuthoritativeList: false })
      expect(partialReconcile.stillUncertain.map((i) => i.id)).toEqual([q1.id])
      expect(partialReconcile.autoReplayCount).toBe(0)

      // Đối chiếu thấy turn-q1 đã trên server -> chuyển acknowledged, autoReplayCount === 0
      const okReconcile = svc.reconcileDelivery('p1', s1Id, ['turn-q1'])
      expect(okReconcile.acknowledged.map((i) => i.id)).toEqual([q1.id])
      expect(okReconcile.autoReplayCount).toBe(0)

      // 3. Chuyển nhánh giữa lúc chờ: hàng đợi của s1Id KHÔNG đi nhầm sang s2Id
      const s2 = await svc.newSession('p1')
      const s2Id = s2.session!.id
      expect(svc.takeNextDelivery('p1', s2Id)).toBeNull()
      expect((await svc.getDeliveryState('p1', s2Id)).items).toEqual([])
      expect((await svc.getDeliveryState('p1', s1Id)).items.some((i) => i.id === q2b.id)).toBe(true)

      // 4. Hồi quy wu@0df3a5c9: steer giữa lượt không làm trạng thái Q1 tưởng kết thúc sớm
      svc.setSteerSupported(s2Id, true)
      const { MidTurnSteerTracker } = await import('../src/main/features/agent/delivery-queue')
      const tracker = new MidTurnSteerTracker()
      tracker.beginMainTurn(s2Id, 'turn-main')
      tracker.recordMidTurnSteer(s2Id, 'steer-1')
      expect(tracker.shouldKeepTurnRunning(s2Id, { kind: 'step_end' })).toBe(true)
      expect(tracker.shouldKeepTurnRunning(s2Id, { kind: 'steer_ack' })).toBe(true)
      expect(tracker.shouldKeepTurnRunning(s2Id, { kind: 'execution_terminal' })).toBe(false)

      // 5. @session.delivery định dạng trạng thái trung thực cho Nex
      const deliveryText = await svc.formatDeliveryMention('p1', s1Id)
      expect(deliveryText).toContain('@session.delivery')
      expect(deliveryText).toContain('acknowledged')

      // 6. Khi prompt lỗi ai_unreachable trên phiên live đang có sending item -> tự đánh dấu unknown_ack
      await svc.switchSession('p1', s2Id)
      await svc.prompt('p1', 'init s2', TARGET)
      const qLive = await svc.enqueueDelivery('p1', { sessionId: s2Id, kind: 'send_now', text: 'Ghi chú quan trọng' })
      svc.beginDeliverySend('p1', s2Id, qLive.id, 'turn-live')
      sessions.at(-1)!.script = async () => { throw new Error('fetch failed') }
      await svc.prompt('p1', 'Ghi chú quan trọng', TARGET)
      const afterDrop = (await svc.getDeliveryState('p1', s2Id)).items.find((i) => i.id === qLive.id)
      expect(afterDrop?.status).toBe('unknown_ack')
      expect(afterDrop?.autoRetryAllowed).toBe(false)
    } finally {
      svc.closeAll()
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('M3.3-int: AgentService.prompt nối getDiagramReviewText & getExportPreviewText vào prepareAgentContext cho Nex thật', async () => {
    const getDiagramReviewText = vi.fn(async () => '## @diagram.review\n- Khớp nguồn: 100% · Cổng fail-closed: ĐẠT')
    const getExportPreviewText = vi.fn(async () => '## @export.preview\n- privateMarkerCount: 0 · Yêu cầu mạng ngoài: 0')
    const { svc, sessions, base } = setup({ getDiagramReviewText, getExportPreviewText })
    let capturedPrompt = ''
    try {
      await svc.prompt('p1', 'khởi tạo', TARGET)
      sessions[0].script = async (s, promptText) => {
        capturedPrompt = promptText
        s.finish()
      }
      await svc.prompt('p1', 'Đánh giá trước khi xuất', TARGET, {
        context: [{ kind: 'diagram_review' }, { kind: 'export_preview' }]
      })
      expect(getDiagramReviewText).toHaveBeenCalledWith('p1')
      expect(getExportPreviewText).toHaveBeenCalledWith('p1')
      expect(capturedPrompt).toContain('Khớp nguồn: 100%')
      expect(capturedPrompt).toContain('privateMarkerCount: 0')
    } finally {
      svc.closeAll()
      rmSync(base, { recursive: true, force: true })
    }
  })
})
