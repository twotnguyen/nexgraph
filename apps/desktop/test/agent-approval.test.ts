import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  APPROVAL_TIMEOUT_MS,
  buildApprovalPreviewDetails,
  commitApprovedWrite,
  createApprovalGate,
  formatApprovalPreviewForNex,
  needsExplicitApproval,
  type ApprovalGate
} from '../src/main/features/agent/approval'
import { inspectScopedFileTarget } from '../src/main/features/agent/file-scope'
import { NexSession, type NexSessionClient } from '../src/main/features/agent/nex/session'
import { AgentService } from '../src/main/features/agent/session'
import { previewWrite } from '../src/main/features/agent/tool-profiles'
import { isProtectedRel, resolveInside } from '../src/main/platform/project-fs'
import type { AgentMode, ApprovalRequest } from '@nexgraph/contracts/agent-types'

const input: Record<string, unknown> = {
  edit: { path: 'a.ts', edits: [] },
  write: { path: 'a.ts', content: '' }
}
const flush = () => vi.advanceTimersByTimeAsync(0)

let root: string
let mode: AgentMode
let gate: ApprovalGate
let ask: ReturnType<typeof vi.fn>
let preview: ReturnType<typeof vi.fn>
const asked = (n = 0) => ask.mock.calls[n][0] as ApprovalRequest

beforeEach(() => {
  vi.useFakeTimers()
  root = join(mkdtempSync(join(tmpdir(), 'ng-appr-')), 'proj')
  mkdirSync(root)
  mode = 'edit'
  ask = vi.fn()
  preview = vi.fn(async (_t: string, i: { path: string }) => ({ path: i.path, before: 'B', after: 'A' }))
  gate = createApprovalGate({ root, getMode: () => mode, ask, preview } as never)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('approval gate', () => {
  it('cổng duyệt từ chối loại tool ngoài write/edit ở cả hai chế độ', async () => {
    for (const nextMode of ['ask', 'edit'] as const) {
      mode = nextMode
      for (const tool of ['read', 'bash', 'powershell', 'shell', 'terminal', 'exec']) {
        expect(await gate.check(tool, { command: 'printf test' })).toMatchObject({ allow: false })
      }
    }
    expect(ask).not.toHaveBeenCalled()
    expect(preview).not.toHaveBeenCalled()
  })
  it('chế độ Hỏi chặn edit/write không hỏi', async () => {
    mode = 'ask'
    for (const t of ['edit', 'write'])
      expect(await gate.check(t, input[t])).toEqual({ allow: false, reason: 'Chế độ Hỏi chỉ cho phép đọc' })
    expect(ask).not.toHaveBeenCalled()
  })
  it('đường dẫn ngoài dự án bị chặn không hỏi', async () => {
    for (const p of ['../x', '/etc/hosts', join(root, '..', 'x')])
      for (const t of ['edit', 'write'])
        expect(await gate.check(t, { path: p })).toEqual({ allow: false, reason: 'Đường dẫn nằm ngoài dự án' })
    const outside = join(root, '..', 'out')
    mkdirSync(outside)
    symlinkSync(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(await gate.check('write', { path: 'link/a.txt' })).toMatchObject({ allow: false })
    expect(ask).not.toHaveBeenCalled()
  })
  it('đường dẫn tuyệt đối nằm trong dự án được hỏi', async () => {
    for (const abs of [join(root, 'a.ts'), join(realpathSync.native(root), 'a.ts')]) {
      ask.mockClear()
      const p = gate.check('write', { path: abs })
      await flush()
      expect(ask).toHaveBeenCalledTimes(1)
      gate.resolve(asked().id, true)
      expect(await p).toEqual({
        allow: true, approved: { path: abs, before: 'B', after: 'A', assertCurrent: expect.any(Function) },
      }) // preview giả trả path nguyên văn
    }
  })
  it('thiếu path hợp lệ → từ chối, không hỏi', async () => {
    for (const [t, i] of [['edit', {}], ['write', { path: 1 }], ['write', null]] as const)
      expect(await gate.check(t, i)).toMatchObject({ allow: false })
    expect(ask).not.toHaveBeenCalled()
  })
  it('duyệt → cho qua; từ chối → chặn', async () => {
    const a = gate.check('edit', { path: 'a.ts' })
    await flush()
    expect(asked()).toMatchObject({ tool: 'edit', path: 'a.ts', before: 'B', after: 'A' })
    expect(typeof asked().id).toBe('string')
    gate.resolve(asked().id, true)
    expect(await a).toEqual({
      allow: true, approved: { path: 'a.ts', before: 'B', after: 'A', assertCurrent: expect.any(Function) },
    })

    const b = gate.check('write', { path: 'b.ts' })
    await flush()
    expect(asked(1)).toMatchObject({ tool: 'write', path: 'b.ts', before: 'B', after: 'A' })
    expect(preview).toHaveBeenCalledTimes(2)
    gate.resolve(asked(1).id, false)
    expect(await b).toEqual({ allow: false, reason: 'Người dùng từ chối thao tác này' })
    expect(gate.pending()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('hết 5 phút → từ chối và dọn sạch', async () => {
    const p = gate.check('write', { path: 'a.ts' })
    await flush()
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS)
    expect(await p).toEqual({ allow: false, reason: 'Hết thời gian chờ duyệt' })
    expect(gate.pending()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    gate.resolve(asked().id, true) // no-op
  })
  it('chế độ auto vẫn hỏi tệp có thể biến lần ghi thành chạy mã', async () => {
    // REV-15: auto duyệt mọi tệp trong dự án, kể cả .vscode/tasks.json và .husky/* —
    // ghi được hai chỗ đó là chạy được mã ngoài phạm vi checkpoint.
    gate = createApprovalGate({ root, getMode: () => mode, getPolicy: () => 'auto', ask, preview } as never)
    for (const path of ['.vscode/tasks.json', '.husky/pre-commit', '.github/workflows/ci.yml', 'package.json', 'packages/app/package.json']) {
      ask.mockClear()
      const p = gate.check('write', { path })
      await flush()
      expect(ask, path).toHaveBeenCalledTimes(1)
      gate.resolve(asked().id, true)
      expect(await p).toMatchObject({ allow: true })
    }
  })
  it('REV-15: .npmrc luôn hỏi nếu tới được cổng duyệt; fs deny-list đã chặn hẳn trước đó', async () => {
    expect(needsExplicitApproval('package.json')).toBe(true)
    expect(needsExplicitApproval('node_modules/x/package.json')).toBe(true)
    expect(needsExplicitApproval('src/a.ts')).toBe(false)
    expect(needsExplicitApproval('.npmrc')).toBe(true)
    // project-fs coi .npmrc là tệp bảo vệ: cổng từ chối trước khi kịp hỏi.
    expect(await gate.check('write', { path: '.npmrc' })).toMatchObject({ allow: false })
    expect(ask).not.toHaveBeenCalled()
  })
  it('chế độ auto vẫn tự duyệt tệp nguồn thường', async () => {
    gate = createApprovalGate({ root, getMode: () => mode, getPolicy: () => 'auto', ask, preview } as never)
    expect(await gate.check('write', { path: 'src/a.ts' })).toMatchObject({ allow: true })
    expect(ask).not.toHaveBeenCalled()
  })
  it('denyAll từ chối mọi yêu cầu đang treo', async () => {
    const a = gate.check('write', { path: 'a.ts' })
    const b = gate.check('edit', { path: 'b.ts' })
    await flush()
    expect(gate.pending()).toBe(2)
    gate.denyAll('Đã dừng')
    expect(await a).toEqual({ allow: false, reason: 'Đã dừng' })
    expect(await b).toEqual({ allow: false, reason: 'Đã dừng' })
    expect(gate.pending()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('Dừng ngay sau Duyệt vô hiệu hóa yêu cầu trước khi gate trả snapshot', async () => {
    const result = gate.check('write', { path: 'a.ts' })
    await flush()
    gate.resolve(asked().id, true)
    gate.denyAll('Đã dừng')
    expect(await result).toEqual({ allow: false, reason: 'Đã dừng' })
    expect(gate.pending()).toBe(0)
  })
  it('hai yêu cầu đồng thời được giải quyết độc lập theo id', async () => {
    const a = gate.check('write', { path: 'a.ts' })
    const b = gate.check('edit', { path: 'b.ts' })
    await flush()
    expect(asked(0).id).not.toBe(asked(1).id)
    gate.resolve(asked(1).id, true)
    gate.resolve(asked(0).id, false)
    expect(await a).toMatchObject({ allow: false })
    expect(await b).toMatchObject({ allow: true, approved: { path: 'b.ts' } })
  })
  it('resolve id lạ hoặc resolve hai lần không ném', async () => {
    gate.resolve('x', true)
    const p = gate.check('write', { path: 'a.ts' })
    await flush()
    const id = asked().id
    gate.resolve(id, true)
    gate.resolve(id, false)
    expect(await p).toMatchObject({ allow: true, approved: { path: 'a.ts' } })
  })
  it('preview ném lỗi → từ chối, không hỏi', async () => {
    preview.mockRejectedValueOnce(new Error('boom'))
    expect(await gate.check('edit', { path: 'a.ts' })).toMatchObject({ allow: false })
    expect(ask).not.toHaveBeenCalled()
    expect(gate.pending()).toBe(0)
  })
  it('ask ném lỗi → từ chối và dọn sạch', async () => {
    ask.mockImplementationOnce(() => { throw new Error('boom') })
    expect(await gate.check('write', { path: 'a.ts' })).toMatchObject({ allow: false })
    expect(gate.pending()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('denyAll khi preview đang chạy → không hỏi sau đó', async () => {
    let release!: () => void
    preview.mockImplementationOnce(() => new Promise((r) => { release = () => r({ path: 'a.ts', before: '', after: '' }) }))
    const p = gate.check('edit', { path: 'a.ts' })
    await flush()
    gate.denyAll('Đã dừng')
    release()
    expect(await p).toMatchObject({ allow: false })
    expect(ask).not.toHaveBeenCalled()
  })
  it('closed được gọi một lần cho mỗi yêu cầu đã giải quyết (duyệt, denyAll, hết giờ)', async () => {
    const closed = vi.fn()
    const g = createApprovalGate({ root, getMode: () => 'edit', ask, preview, closed } as never)
    const a = g.check('write', { path: 'a.ts' })
    const b = g.check('edit', { path: 'b.ts' })
    await flush()
    g.resolve(asked(0).id, true)
    g.denyAll('x')
    await Promise.all([a, b])
    const c = g.check('write', { path: 'c.ts' })
    await flush()
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS)
    await c
    expect(closed.mock.calls.map((x) => x[0])).toEqual([asked(0).id, asked(1).id, asked(2).id])
  })
})

describe('K05 & K07: bảo vệ .opencode, Bidi, ràng buộc duyệt, không tái sử dụng (test_approval_not_reusable)', () => {
  it('bảo vệ .opencode/ tương tự .git/ và .nexgraph/ qua isProtectedRel, resolveInside và ApprovalGate', async () => {
    for (const rel of ['.opencode/opencode.json', '.OPENCODE/plugins/evil.js', '.opencode/skills/s/SKILL.md', '.nexgraph/graph.sqlite', '.git/hooks/pre-commit', '.env']) {
      expect(isProtectedRel(rel), rel).toBe(true)
      expect(() => resolveInside(root, rel), rel).toThrow(expect.objectContaining({ code: 'protected_path' }))
      expect(await gate.check('write', { path: rel }), rel).toMatchObject({ allow: false })
    }
    expect(ask).not.toHaveBeenCalled()
  })

  it('trước preview xác minh đường dẫn, Bidi/vô hình, hunk và tác động lệnh; @approval.preview lọc feedback', async () => {
    vi.useRealTimers()
    const bidiName = 'src/\u202Eevil.ts'
    writeFileSync(join(root, 'normal.ts'), 'const a = 1\nconst b = 2\n')
    const safeTarget = inspectScopedFileTarget(root, 'normal.ts')
    expect(safeTarget.hasHiddenChars).toBe(false)
    expect(safeTarget.exists).toBe(true)
    expect(safeTarget.sha256).toBeTruthy()

    mkdirSync(join(root, 'src'), { recursive: true })
    const bidiTarget = inspectScopedFileTarget(root, bidiName)
    expect(bidiTarget.hasHiddenChars).toBe(true)
    expect(bidiTarget.displayPath).toBe(bidiName)
    expect(bidiTarget.escapedPath).toBe('src/\\u{202E}evil.ts')

    expect(() => inspectScopedFileTarget(root, '.opencode/opencode.json')).toThrow(expect.objectContaining({ code: 'protected_path' }))

    const filePreview = buildApprovalPreviewDetails({
      id: 'req-1',
      tool: 'edit',
      path: bidiName,
      before: 'line 1\nline 2\n',
      after: 'line 1\nline 2 edited\n'
    }, 'sess-1', 'rev-1')
    expect(filePreview.hasHiddenChars).toBe(true)
    expect(filePreview.escapedPath).toBe('src/\\u{202E}evil.ts')
    expect(filePreview.hunks).toHaveLength(1)
    expect(filePreview.hunks[0]).toMatchObject({ additions: 1, deletions: 1 })
    expect(filePreview.beforeDigest).not.toBe(filePreview.afterDigest)

    const cmdPreview = buildApprovalPreviewDetails({
      id: 'req-cmd',
      tool: 'command',
      executable: 'sh',
      args: ['-c', 'echo a && rm -rf /tmp/x'],
      cwd: root,
      timeoutMs: 30_000
    }, 'sess-1')
    expect(cmdPreview.commandImpact?.chainedOperators.length).toBeGreaterThan(0)

    const nexPreview = formatApprovalPreviewForNex(
      { id: 'req-1', tool: 'edit', path: bidiName, before: 'a\n', after: 'b\n' },
      { sessionId: 'sess-1', status: 'rejected', feedback: 'Không dùng Bidi\u202E\n\n\n\nvà token sk-secret123456' }
    )
    expect(nexPreview).toContain('@approval.preview (rejected)')
    expect(nexPreview).toContain('src/\\u{202E}evil.ts')
    expect(nexPreview).not.toContain('sk-secret123456')
    expect(nexPreview).toContain('sk-***')
  })

  it('từ chối kèm lý do, hết hạn và đóng cửa sổ đều giải phóng promise với 0 byte ghi; mở lại tạo requestId mới', async () => {
    const file = join(root, 'target.ts')
    writeFileSync(file, 'initial\n')

    const localAsk = vi.fn<(req: ApprovalRequest) => void>()
    const localGate = createApprovalGate({
      root,
      sessionId: 'sess-k05',
      getMode: () => mode,
      ask: localAsk,
      preview: (tool, i) => previewWrite(root, tool, i)
    })

    // 1. Từ chối kèm góp ý (lọc Bidi & dòng trống thừa)
    const pReject = localGate.check('edit', { path: 'target.ts', edits: [{ oldText: 'initial', newText: 'changed' }] })
    await flush()
    const firstReq = localAsk.mock.calls[0][0]
    localGate.resolve(firstReq.id, false, 'Giữ nguyên\u202E\n\n\n\nchỉ thêm comment')
    const rejRes = await pReject
    expect(rejRes).toMatchObject({
      allow: false,
      reason: 'Người dùng từ chối thao tác này',
      feedback: 'Giữ nguyên\n\nchỉ thêm comment'
    })
    expect(readFileSync(file, 'utf8')).toBe('initial\n')

    // 2. Mở lại đề nghị đã từ chối phải tạo requestId mới, không tái sử dụng quyết định cũ
    const reopened = localGate.reopen?.(firstReq.id)
    expect(reopened).toBeTruthy()
    expect(reopened?.id).not.toBe(firstReq.id)
    expect(localGate.getBinding?.(firstReq.id)?.status).toBe('rejected')

    // 3. Hết hạn timeout -> 0 byte ghi
    const pTimeout = localGate.check('edit', { path: 'target.ts', edits: [{ oldText: 'initial', newText: 'timeout' }] })
    await flush()
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS)
    expect(await pTimeout).toEqual({ allow: false, reason: 'Hết thời gian chờ duyệt' })
    expect(readFileSync(file, 'utf8')).toBe('initial\n')

    // 4. Đóng cửa sổ (closeWindow) -> giải phóng toàn bộ promise chờ với 0 byte ghi
    const pClose = localGate.check('edit', { path: 'target.ts', edits: [{ oldText: 'initial', newText: 'closed' }] })
    await flush()
    expect(localGate.pending()).toBe(1)
    localGate.closeWindow?.()
    expect(await pClose).toEqual({ allow: false, reason: 'Đã đóng cửa sổ' })
    expect(localGate.pending()).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe('initial\n')
  })

  it('test_approval_not_reusable: tệp đổi r1 -> r2 trước ghi cuối hoặc tái sử dụng quyết định cũ phải từ chối với writes=0', async () => {
    vi.useRealTimers()
    const file = join(root, 'a.ts')
    writeFileSync(file, 'const r = "r1"\n')

    const localAsk = vi.fn<(req: ApprovalRequest) => void>()
    const localGate = createApprovalGate({
      root,
      sessionId: 'sess-1',
      getMode: () => mode,
      ask: localAsk,
      preview: (tool, i) => previewWrite(root, tool, i)
    })

    // Trường hợp A: Duyệt ở r1, trước khi ghi tệp trên đĩa đổi sang r2 -> từ chối và giữ nguyên r2 (writes=0)
    const p1 = localGate.check('edit', { path: 'a.ts', edits: [{ oldText: 'r1', newText: 'r1-edited' }] })
    await new Promise((r) => setTimeout(r, 10))
    const req1 = localAsk.mock.calls[0][0]
    localGate.resolve(req1.id, true)
    const res1 = await p1
    expect(res1.allow).toBe(true)
    if (!res1.approved) throw new Error('Expected approved1')
    const approved1 = res1.approved

    // Đổi đĩa sang r2 trước bước ghi cuối
    const r2Content = 'const r = "r2"\n'
    writeFileSync(file, r2Content)
    const commitFail = await commitApprovedWrite(root, localGate, approved1, { sessionId: 'sess-1' })
    expect(commitFail).toMatchObject({ ok: false, requiresRefresh: true, writes: 0 })
    expect(readFileSync(file, 'utf8')).toBe(r2Content)

    // Trường hợp B: Duyệt hợp lệ ghi 1 lần (writes=1), nhưng dùng lại cùng quyết định lần thứ 2 -> từ chối (writes=0)
    const p2 = localGate.check('edit', { path: 'a.ts', edits: [{ oldText: 'r2', newText: 'r3' }] })
    await new Promise((r) => setTimeout(r, 10))
    const req2 = localAsk.mock.calls[1][0]
    localGate.resolve(req2.id, true)
    const res2 = await p2
    expect(res2.allow).toBe(true)
    if (!res2.approved) throw new Error('Expected approved2')
    const approved2 = res2.approved

    // Gọi sai sessionId trước khi ghi -> từ chối
    const wrongSession = await commitApprovedWrite(root, localGate, approved2, { sessionId: 'sess-other' })
    expect(wrongSession).toMatchObject({ ok: false, writes: 0 })
    expect(readFileSync(file, 'utf8')).toBe(r2Content)

    // Ghi hợp lệ lần đầu
    const commitOk = await commitApprovedWrite(root, localGate, approved2, { sessionId: 'sess-1' })
    expect(commitOk).toMatchObject({ ok: true, writes: 1 })
    expect(readFileSync(file, 'utf8')).toBe('const r = "r3"\n')

    // Tái sử dụng cùng quyết định đã tiêu thụ -> phải từ chối với writes=0
    const reuse = await commitApprovedWrite(root, localGate, approved2, { sessionId: 'sess-1' })
    expect(reuse).toMatchObject({ ok: false, requiresRefresh: true, writes: 0 })
  })

  it('sau preview đổi đích thành symlink ra ngoài hoặc chuyển mode sang ask/plan đều bị chặn ghi (writes=0)', async () => {
    vi.useRealTimers()
    const outside = mkdtempSync(join(tmpdir(), 'ng-appr-out-'))
    const sub = join(root, 'sub')
    const realSub = join(root, 'sub-real')
    mkdirSync(realSub)
    writeFileSync(join(realSub, 'x.ts'), 'const v = 1\n')
    symlinkSync(realSub, sub, process.platform === 'win32' ? 'junction' : 'dir')

    try {
      const localAsk = vi.fn<(req: ApprovalRequest) => void>()
      const localGate = createApprovalGate({
        root,
        sessionId: 'sess-sym',
        getMode: () => mode,
        ask: localAsk,
        preview: (tool, i) => previewWrite(root, tool, i)
      })
      const p = localGate.check('edit', { path: 'sub/x.ts', edits: [{ oldText: '1', newText: '2' }] })
      await new Promise((r) => setTimeout(r, 10))
      localGate.resolve(localAsk.mock.calls[0][0].id, true)
      const res = await p
      expect(res.allow).toBe(true)

      if (!res.approved) throw new Error('Expected approved')
      // Đổi thư mục đích thành symlink trỏ ra ngoài dự án trước bước ghi cuối
      rmSync(realSub, { recursive: true, force: true })
      symlinkSync(outside, realSub, process.platform === 'win32' ? 'junction' : 'dir')
      const blockedSymlink = await commitApprovedWrite(root, localGate, res.approved, { sessionId: 'sess-sym' })
      expect(blockedSymlink).toMatchObject({ ok: false, writes: 0 })
      expect(existsSync(join(outside, 'x.ts'))).toBe(false)

      // Chế độ Hỏi & Kế hoạch chặn mọi đường ghi trực tiếp (kể cả khi bỏ qua UI)
      for (const roMode of ['ask', 'plan'] as const) {
        mode = roMode
        expect(await localGate.check('write', { path: 'new.ts', content: 'x' })).toMatchObject({ allow: false })
        expect(await localGate.check('edit', { path: 'new.ts', edits: [] })).toMatchObject({ allow: false })
        expect(existsSync(join(root, 'new.ts'))).toBe(false)
      }
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('NexSession giữ cổng duyệt khi workspace tin cậy, chuyển feedback đã lọc và chặn tái sử dụng requestId', async () => {
    vi.useRealTimers()
    const target = join(root, 'nex.ts')
    writeFileSync(target, 'export const a = 1\n')
    let emit: (e: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const replies: { id: string; decision: string; message?: string }[] = []
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_k05' } },
      async prompt() {},
      async interrupt() {},
      async setModel() {},
      async replyPermission(_sid, id, decision, message) { replies.push({ id, decision, ...(message ? { message } : {}) }) },
      subscribe(fn) { emit = fn; return () => {} }
    }
    const gateSpy = createApprovalGate({
      root,
      sessionId: 'ses_k05',
      getMode: () => 'edit',
      ask: (req) => {
        gateSpy.resolve(req.id, false, 'Đổi sang async\u202E\n\n\n\nnhé')
      },
      preview: (tool, i) => previewWrite(root, tool, i)
    })
    const session = new NexSession({
      root,
      client,
      model: { provider: 'acme', id: 'm1' },
      gate: gateSpy,
      isEdit: () => true,
      isTrustedWorkspace: () => true
    })
    session.subscribe(() => {})
    const run = session.prompt('sửa nex.ts')
    await new Promise((r) => setTimeout(r, 15))
    const patch = '--- nex.ts\n+++ nex.ts\n@@ -1,1 +1,1 @@\n-export const a = 1\n+export const a = 2\n'
    emit({ type: 'permission.asked', data: { sessionID: 'ses_k05', id: 'perm_reuse', action: 'edit', metadata: { files: [{ file: 'nex.ts', patch }] } } })
    await new Promise((r) => setTimeout(r, 15))
    // Gửi lại cùng requestId đã từ chối -> bị chặn không hỏi lại
    emit({ type: 'permission.asked', data: { sessionID: 'ses_k05', id: 'perm_reuse', action: 'edit', metadata: { files: [{ file: 'nex.ts', patch }] } } })
    await new Promise((r) => setTimeout(r, 15))
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_k05' } })
    await run

    expect(replies[0]).toEqual({ id: 'perm_reuse', decision: 'reject', message: 'Đổi sang async\n\nnhé' })
    expect(replies[1]).toMatchObject({ id: 'perm_reuse', decision: 'reject', message: expect.stringContaining('không thể dùng lại') })
    expect(readFileSync(target, 'utf8')).toBe('export const a = 1\n')
  })

  it('reopen đăng ký waiting & bindings mới: resolve(false) tạo lại rejectedProposals, resolve(true) settle đúng và ghi được qua commitApprovedWrite', async () => {
    vi.useRealTimers()
    const file = join(root, 'reopen.ts')
    writeFileSync(file, 'export const v = 1\n')

    const localAsk = vi.fn<(req: ApprovalRequest) => void>()
    const localGate = createApprovalGate({
      root,
      sessionId: 'sess-reopen',
      getMode: () => 'edit',
      ask: localAsk,
      preview: (tool, i) => previewWrite(root, tool, i)
    })

    // 1. Từ chối lần 1 -> 0 byte ghi
    const p1 = localGate.check('edit', { path: 'reopen.ts', edits: [{ oldText: '1', newText: '2' }] })
    await new Promise((r) => setTimeout(r, 10))
    const req1 = localAsk.mock.calls[0][0]
    localGate.resolve(req1.id, false, 'Lần 1 chưa ổn')
    expect(await p1).toMatchObject({ allow: false, feedback: 'Lần 1 chưa ổn' })
    expect(readFileSync(file, 'utf8')).toBe('export const v = 1\n')

    // 2. Mở lại lần 1 -> requestId mới đã vào waiting + bindings, không tự ghi trước khi duyệt
    const reopened1 = localGate.reopen?.(req1.id)
    expect(reopened1).toBeTruthy()
    if (!reopened1) throw new Error('Expected reopened1')
    expect(reopened1.id).not.toBe(req1.id)
    expect(localGate.pending()).toBe(1)
    expect(localGate.getBinding?.(reopened1.id)?.status).toBe('pending')
    // Không thể mở lại cùng req1 lần nữa
    expect(localGate.reopen?.(req1.id)).toBeNull()

    // Từ chối lại trên thẻ đã mở lại -> phải settle promise mới và ghi vào rejectedProposals để mở lại tiếp
    localGate.resolve(reopened1.id, false, 'Vẫn cần sửa')
    const reopened1Result = await localGate.waitReopened?.(reopened1.id)
    expect(reopened1Result).toMatchObject({ allow: false, feedback: 'Vẫn cần sửa' })
    expect(localGate.pending()).toBe(0)
    expect(localGate.getBinding?.(reopened1.id)?.status).toBe('rejected')
    expect(readFileSync(file, 'utf8')).toBe('export const v = 1\n')

    // 3. Mở lại lần 2 từ reopened1 -> duyệt -> settle allow: true kèm ApprovedWrite và ghi thành công
    const reopened2 = localGate.reopen?.(reopened1.id)
    expect(reopened2).toBeTruthy()
    if (!reopened2) throw new Error('Expected reopened2')
    expect(reopened2.id).not.toBe(reopened1.id)
    expect(localGate.pending()).toBe(1)

    localGate.resolve(reopened2.id, true)
    const reopened2Result = await localGate.waitReopened?.(reopened2.id)
    expect(reopened2Result?.allow).toBe(true)
    if (!reopened2Result?.approved) throw new Error('Expected approved from reopened2')
    const writeRes = await commitApprovedWrite(root, localGate, reopened2Result.approved, { sessionId: 'sess-reopen' })
    expect(writeRes).toMatchObject({ ok: true, writes: 1 })
    expect(readFileSync(file, 'utf8')).toBe('export const v = 2\n')
  })

  it('AgentService.reopenApproval phát thẻ mới sau khi lượt từ chối kết thúc và ghi tệp khi duyệt hoặc báo write_conflict khi tệp đổi r1 -> r2', async () => {
    vi.useRealTimers()
    const dataDir = mkdtempSync(join(tmpdir(), 'ng-svc-reopen-'))
    const file = join(root, 'svc.ts')
    writeFileSync(file, 'export const step = "r1"\n')
    const events: { type: string; [k: string]: unknown }[] = []

    try {
      const targetModel = {
        provider: 'acme',
        id: 'm1',
        name: 'm1',
        baseUrl: 'https://ai.example.test/v1',
        input: ['text'] as ('text' | 'image')[],
        contextWindow: 128_000,
        maxTokens: 4096
      }
      let emitSession: ((e: { type: string; data?: Record<string, unknown> }) => void) = () => {}
      const svc = new AgentService({
        dataDir,
        api: {
          aiSourceExcludes: async () => [],
          refresh: async () => {},
          verifyCitations: async () => []
        } as never,
        rootOf: async () => root,
        emit: (_pid, e) => events.push(e as { type: string; [k: string]: unknown }),
        accounts: async () => ({
          modelRuntime: { getModel: () => targetModel },
          getSelectedModel: () => ({ provider: 'acme', id: 'm1' }),
          hasConsent: async () => true
        }),
        createSession: async (spec) => new NexSession({
          root: spec.cwd,
          gate: spec.gate,
          isEdit: () => spec.getMode?.() === 'edit',
          model: { provider: 'acme', id: 'm1' },
          client: {
            async createSession() { return { id: 'oc_reopen' } },
            async prompt() {},
            async interrupt() {},
            async setModel() {},
            async replyPermission() {},
            subscribe(fn) { emitSession = fn; return () => {} }
          }
        })
      })

      svc.setMode('p1', 'edit')
      const running = svc.prompt('p1', 'sửa svc.ts', { runtime: 'nex', provider: 'acme', baseUrl: 'https://ai.example.test/v1' })
      await new Promise((r) => setTimeout(r, 20))
      const patch = '--- svc.ts\n+++ svc.ts\n@@ -1,1 +1,1 @@\n-export const step = "r1"\n+export const step = "r2-proposed"\n'
      emitSession({ type: 'permission.asked', data: { sessionID: 'oc_reopen', id: 'perm_orig', action: 'edit', metadata: { files: [{ file: 'svc.ts', patch }] } } })
      await new Promise((r) => setTimeout(r, 20))

      // Từ chối lượt gốc -> kết thúc lượt, 0 byte ghi
      svc.approve('p1', 'perm_orig', false, 'Khoan hãy sửa')
      await new Promise((r) => setTimeout(r, 20))
      emitSession({ type: 'session.execution.interrupted', data: { sessionID: 'oc_reopen' } })
      await running
      expect(readFileSync(file, 'utf8')).toBe('export const step = "r1"\n')

      // Mở lại sau khi lượt đã kết thúc -> phát approval mới với ID mới
      const reopened = svc.reopenApproval('p1', 'perm_orig')
      expect(reopened).toBeTruthy()
      if (!reopened) throw new Error('Expected reopened from AgentService')
      expect(reopened.id).not.toBe('perm_orig')
      expect(events.some((e) => e.type === 'approval' && (e.request as { id?: string })?.id === reopened.id)).toBe(true)

      // Duyệt thẻ đã mở lại -> ghi tệp thật
      svc.approve('p1', reopened.id, true)
      await vi.waitFor(() => expect(readFileSync(file, 'utf8')).toBe('export const step = "r2-proposed"\n'))
      await svc.closeAll()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('G039: ràng buộc (sessionId, taskId, path, version, sha256Before, sha256After), chặn chế độ Kế hoạch và chống TOCTOU', async () => {
    vi.useRealTimers()
    const file = join(root, 'bound.ts')
    writeFileSync(file, 'export const v = 1\n')
    const localAsk = vi.fn<(req: ApprovalRequest) => void>()
    const localGate = createApprovalGate({
      root,
      sessionId: 'sess-g039',
      getTaskId: () => 'task-g039-1',
      getMode: () => mode,
      ask: localAsk,
      preview: (tool, i) => previewWrite(root, tool, i)
    })

    // Chế độ Kế hoạch chỉ đọc -> chặn ngay, không hỏi
    mode = 'plan'
    expect(await localGate.check('edit', { path: 'bound.ts', edits: [{ oldText: '1', newText: '2' }] })).toEqual({
      allow: false,
      reason: 'Chế độ Kế hoạch chỉ cho phép đọc'
    })
    expect(localAsk).not.toHaveBeenCalled()

    // Chế độ Sửa -> binding đủ 6 thành phần và chặn dùng sai taskId
    mode = 'edit'
    const p = localGate.check('edit', { path: 'bound.ts', edits: [{ oldText: '1', newText: '2' }] })
    await new Promise((r) => setTimeout(r, 10))
    const req = localAsk.mock.calls[0][0]
    const binding = localGate.getBinding?.(req.id)
    expect(binding).toMatchObject({
      sessionId: 'sess-g039',
      taskId: 'task-g039-1',
      path: 'bound.ts',
      sha256Before: expect.any(String),
      sha256After: expect.any(String),
      expectedVersion: expect.any(String)
    })

    const previewText = formatApprovalPreviewForNex(req, {
      sessionId: 'sess-g039',
      taskId: 'task-g039-1',
      hunkIds: ['hunk-1'],
      status: 'pending',
      fileVersion: binding?.fileVersion
    })
    expect(previewText).toContain('taskId: task-g039-1')
    expect(previewText).toContain('selectedHunkIds: hunk-1')

    localGate.resolve(req.id, true)
    const res = await p
    expect(res.allow).toBe(true)
    if (!res.approved) throw new Error('Expected approved')

    // Sai taskId -> từ chối với writes=0
    const wrongTask = await commitApprovedWrite(root, localGate, res.approved, {
      sessionId: 'sess-g039',
      taskId: 'task-other'
    })
    expect(wrongTask).toMatchObject({ ok: false, writes: 0 })
    expect(readFileSync(file, 'utf8')).toBe('export const v = 1\n')

    // Đúng taskId & sessionId -> ghi thành công
    const okWrite = await commitApprovedWrite(root, localGate, res.approved, {
      sessionId: 'sess-g039',
      taskId: 'task-g039-1'
    })
    expect(okWrite).toMatchObject({ ok: true, writes: 1 })
    expect(readFileSync(file, 'utf8')).toBe('export const v = 2\n')
  })
})
