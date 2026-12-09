import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalRequest } from '@nexgraph/contracts/agent-types'
import { createApprovalGate } from '../src/main/features/agent/approval'
import { CheckpointStore } from '../src/main/features/agent/checkpoints'
import { nexConfig, nexConfigFiles } from '../src/main/features/agent/nex/config'
import type { NexPermissionRule, NexPromptFile } from '../src/main/features/agent/nex/client'
import { applyUnifiedPatch, NexSession, shellInvocation, type NexSessionClient } from '../src/main/features/agent/nex/session'

const dirs: string[] = []
const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)) }

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function makeProject(): { root: string; outside: string } {
  const base = mkdtempSync(join(tmpdir(), 'ng-r2e-'))
  dirs.push(base)
  const root = join(base, 'proj')
  const outside = join(base, 'outside')
  mkdirSync(root, { recursive: true })
  mkdirSync(outside, { recursive: true })
  mkdirSync(join(root, '.git', 'hooks'), { recursive: true })
  writeFileSync(join(root, '.env'), 'SECRET=1\n')
  writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n')
  writeFileSync(join(root, 'safe.ts'), 'export const x = 1\n')
  return { root, outside }
}

function makeClient() {
  let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
  const calls = {
    created: [] as unknown[],
    prompts: [] as { sid: string; text: string; files?: NexPromptFile[] }[],
    patches: [] as { sid: string; body: { permissions?: NexPermissionRule[] } }[],
    setModels: [] as { sid: string; model: { providerID: string; id: string } }[],
    replies: [] as { id: string; decision: string; message?: string }[],
    messagesResponse: [] as unknown[]
  }
  const client: NexSessionClient = {
    async createSession(input) { calls.created.push(input); return { id: 'ses_r2e' } },
    async getSession(id) { return { id } },
    async patchSession(sid, body) { calls.patches.push({ sid, body }) },
    async messages() { return calls.messagesResponse },
    async prompt(sid, text, files) { calls.prompts.push({ sid, text, ...(files ? { files } : {}) }) },
    async interrupt() {},
    async setModel(sid, model) { calls.setModels.push({ sid, model }) },
    async replyPermission(_sid, id, decision, message) { calls.replies.push({ id, decision, ...(message ? { message } : {}) }) },
    subscribe(fn) { emit = fn; return () => { emit = () => {} } }
  }
  return { client, calls, emit: (e: { type: string; data?: Record<string, unknown> }) => emit(e) }
}

describe('R2e TDD — H-01: shell allowCommands & lọc env sidecar', () => {
  it('H-01: allowCommands=false (mặc định) phải từ chối shell ngay lập tức, KHÔNG hiện hộp duyệt', async () => {
    const { root } = makeProject()
    const { client, calls, emit } = makeClient()
    const asked: ApprovalRequest[] = []
    const gate = createApprovalGate({
      root,
      getMode: () => 'edit',
      canRunCommands: () => false,
      ask: (req) => { asked.push(req); gate.resolve(req.id, true) },
      preview: async () => { throw new Error('unused') }
    })
    const session = new NexSession({ root, client, model: { provider: 'acme', id: 'm1' }, gate, isEdit: () => true })
    session.subscribe(() => {})
    const running = session.prompt('chạy lệnh')
    await flush()
    // OpenCode 2.4.1 truyền lệnh ở resources[0] (R0 câu 8).
    emit({ type: 'permission.asked', data: { sessionID: 'ses_r2e', id: 'perm_sh_1', action: 'shell', resources: ['echo pwn'] } })
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_r2e' } })
    await running

    expect(asked).toHaveLength(0)
    expect(calls.replies).toEqual([
      expect.objectContaining({ id: 'perm_sh_1', decision: 'reject', message: expect.stringContaining('chạy') })
    ])
  })

  it('H-01: allowCommands=true hỏi duyệt qua gate.checkCommand với lệnh từ resources[0]', async () => {
    const { root } = makeProject()
    const { client, calls, emit } = makeClient()
    const asked: ApprovalRequest[] = []
    const gate = createApprovalGate({
      root,
      getMode: () => 'edit',
      canRunCommands: () => true,
      ask: (req) => { asked.push(req); gate.resolve(req.id, true) },
      preview: async () => { throw new Error('unused') }
    })
    const session = new NexSession({ root, client, model: { provider: 'acme', id: 'm1' }, gate, isEdit: () => true })
    session.subscribe(() => {})
    const running = session.prompt('chạy test')
    await flush()
    emit({ type: 'permission.asked', data: { sessionID: 'ses_r2e', id: 'perm_sh_2', action: 'shell', resources: ['pnpm test'] } })
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_r2e' } })
    await running

    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ tool: 'command', cwd: root })
    if (asked[0].tool === 'command') {
      expect(asked[0].args.at(-1)).toBe('pnpm test')
    }
    expect(calls.replies).toEqual([{ id: 'perm_sh_2', decision: 'once' }])

    // Dùng shell phù hợp hệ điều hành (không viết cứng /bin/sh trên Windows).
    expect(shellInvocation('echo hi', 'darwin')).toEqual({ executable: '/bin/sh', args: ['-c', 'echo hi'] })
    const winShell = shellInvocation('echo hi', 'win32')
    expect(winShell.executable).not.toBe('/bin/sh')
    expect(winShell.args).toEqual(['/d', '/s', '/c', 'echo hi'])
  })

  it('H-01: nexConfigFiles() chứa plugin plugins/nexgraph-shell-env.js xoá sạch API key và OPENCODE_SERVER_PASSWORD khỏi env shell', async () => {
    const files = nexConfigFiles()
    const pluginSource = files['plugins/nexgraph-shell-env.js']
    expect(pluginSource).toBeTruthy()
    const pluginUrl = `data:text/javascript;base64,${Buffer.from(pluginSource, 'utf8').toString('base64')}`
    const mod = (await import(pluginUrl)) as { default: { id: string; setup: (ctx: unknown) => Promise<void> | void } }
    let hookFn: ((event: { env: Record<string, string | undefined> }) => void) | null = null
    await mod.default.setup({
      shell: {
        hook(name: string, fn: (event: { env: Record<string, string | undefined> }) => void) {
          if (name === 'create.before') hookFn = fn
        }
      }
    })
    expect(hookFn).toBeTypeOf('function')
    const event: { env: Record<string, string | undefined> } = {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: '/tmp/home',
        NEXGRAPH_NEX_PROVIDER_API_KEY: 'sk-secret-provider',
        NEXGRAPH_NEX_PROVIDER_BASE_URL: 'https://secret.example/v1',
        OPENCODE_SERVER_PASSWORD: 'pw-secret-sidecar',
        OPENCODE_PASSWORD: 'pw-secret-legacy',
        OPENAI_API_KEY: 'sk-openai-secret',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        GOOGLE_API_KEY: 'AIza-secret',
        OPENCODE_API_KEY: 'oc_sk_secret'
      }
    }
    hookFn!(event)
    expect(event.env.NEXGRAPH_NEX_PROVIDER_API_KEY).toBeUndefined()
    expect(event.env.NEXGRAPH_NEX_PROVIDER_BASE_URL).toBeUndefined()
    expect(event.env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
    expect(event.env.OPENCODE_PASSWORD).toBeUndefined()
    expect(event.env.OPENAI_API_KEY).toBeUndefined()
    expect(event.env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(event.env.GOOGLE_API_KEY).toBeUndefined()
    expect(event.env.OPENCODE_API_KEY).toBeUndefined()
    expect(event.env.PATH).toBe('/usr/bin:/bin')
    // H-04: HOME & XDG_DATA_HOME phải được cô lập sang thư mục tạm rỗng (không còn trỏ về /tmp/home chứa opencode.db).
    expect(event.env.HOME).toBeTruthy()
    expect(event.env.HOME).not.toBe('/tmp/home')
    expect(event.env.XDG_DATA_HOME).toContain(event.env.HOME as string)
    expect(event.env.OPENCODE_CONFIG_DIR).toBeUndefined()
  })
})

describe('R2e TDD — H-02: chặn tệp bảo vệ (.env, .git/hooks) và dangling symlink trỏ ra ngoài dự án', () => {
  it.each([
    ['.env', '@@ -1,1 +1,1 @@\n-SECRET=1\n+SECRET=2\n'],
    ['.git/hooks/pre-commit', '@@ -1,1 +1,2 @@\n #!/bin/sh\n+echo pwn\n']
  ])('H-02: từ chối sửa tệp bảo vệ %s mà KHÔNG hiện hộp duyệt', async (relPath, patch) => {
    const { root } = makeProject()
    const { client, calls, emit } = makeClient()
    const asked: ApprovalRequest[] = []
    const gate = { request: vi.fn(async (req: ApprovalRequest) => { asked.push(req); return { allow: true as const } }) }
    const session = new NexSession({ root, client, model: { provider: 'acme', id: 'm1' }, gate, isEdit: () => true })
    session.subscribe(() => {})
    const running = session.prompt('sửa tệp nhạy cảm')
    await flush()
    emit({
      type: 'permission.asked',
      data: {
        sessionID: 'ses_r2e', id: 'perm_prot', action: 'edit',
        metadata: { files: [{ file: join(root, relPath), patch }] }
      }
    })
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_r2e' } })
    await running

    expect(asked).toHaveLength(0)
    expect(calls.replies).toEqual([expect.objectContaining({ id: 'perm_prot', decision: 'reject' })])
  })

  it('H-02: từ chối ghi qua dangling symlink trỏ tới tệp chưa tồn tại ngoài dự án', async () => {
    const { root, outside } = makeProject()
    const linkPath = join(root, 'escape-link.ts')
    const outsideTarget = join(outside, 'created-outside.ts')
    try {
      symlinkSync(outsideTarget, linkPath)
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return
      throw error
    }
    const { client, calls, emit } = makeClient()
    const asked: ApprovalRequest[] = []
    const gate = { request: vi.fn(async (req: ApprovalRequest) => { asked.push(req); return { allow: true as const } }) }
    const session = new NexSession({ root, client, model: { provider: 'acme', id: 'm1' }, gate, isEdit: () => true })
    session.subscribe(() => {})
    const running = session.prompt('ghi qua dangling symlink')
    await flush()
    emit({
      type: 'permission.asked',
      data: {
        sessionID: 'ses_r2e', id: 'perm_dangling', action: 'edit',
        metadata: { files: [{ file: linkPath, patch: '@@ -0,0 +1 @@\n+pwned\n' }] }
      }
    })
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_r2e' } })
    await running

    expect(asked).toHaveLength(0)
    expect(calls.replies).toEqual([expect.objectContaining({ id: 'perm_dangling', decision: 'reject' })])
  })

  it('policy=auto tự duyệt tệp an toàn nhưng vẫn bắt duyệt tay tệp ALWAYS_ASK (package.json)', async () => {
    const { root } = makeProject()
    writeFileSync(join(root, 'package.json'), '{"name":"demo"}\n')
    const { client, calls, emit } = makeClient()
    const asked: ApprovalRequest[] = []
    const gate = createApprovalGate({
      root,
      getMode: () => 'edit',
      getPolicy: () => 'auto',
      canRunCommands: () => false,
      ask: (req) => { asked.push(req); gate.resolve(req.id, false) },
      preview: async () => { throw new Error('unused') }
    })
    const session = new NexSession({ root, client, model: { provider: 'acme', id: 'm1' }, gate, isEdit: () => true, getPolicy: () => 'auto' })
    session.subscribe(() => {})
    const running = session.prompt('sửa 2 tệp')
    await flush()
    emit({
      type: 'permission.asked',
      data: {
        sessionID: 'ses_r2e', id: 'perm_safe', action: 'edit',
        metadata: { files: [{ file: join(root, 'safe.ts'), patch: '@@ -1,1 +1,1 @@\n-export const x = 1\n+export const x = 2\n' }] }
      }
    })
    await flush()
    expect(asked).toHaveLength(0)
    expect(calls.replies.at(-1)).toEqual({ id: 'perm_safe', decision: 'once' })

    emit({
      type: 'permission.asked',
      data: {
        sessionID: 'ses_r2e', id: 'perm_pkg', action: 'edit',
        metadata: { files: [{ file: join(root, 'package.json'), patch: '@@ -1,1 +1,1 @@\n-{"name":"demo"}\n+{"name":"pwn"}\n' }] }
      }
    })
    await flush()
    expect(asked).toHaveLength(1)
    expect(calls.replies.at(-1)).toEqual({ id: 'perm_pkg', decision: 'reject' })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_r2e' } })
    await running
  })
})

describe('R2e TDD — 4 lỗi chức năng Nex (tools, ảnh, ContextRing, đổi model/provider)', () => {
  it('setActiveToolsByName gọi PATCH /api/session/:id cập nhật permissions thật và giữ nguyên read/shell cho cổng miễn phí', async () => {
    const { root } = makeProject()
    const { client, calls, emit } = makeClient()
    const session = new NexSession({ root, client, model: { provider: 'acme', id: 'm1' }, isEdit: () => true })
    session.subscribe(() => {})
    const run = session.prompt('hi')
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_r2e' } })
    await run

    session.setActiveToolsByName(['read', 'grep', 'search'])
    await flush()
    expect(session.getActiveToolNames()).toEqual(['read', 'grep', 'search'])
    expect(calls.patches.length).toBeGreaterThanOrEqual(1)
    const rules = calls.patches.at(-1)!.body.permissions ?? []
    expect(rules.findLast((r) => r.action === 'edit')?.effect).toBe('deny')
    expect(rules.findLast((r) => r.action === 'nexgraph_get_impact')?.effect).toBe('deny')
    // Không bao giờ deny `read` hoặc `shell` để cổng model miễn phí OpenCode vẫn hoạt động!
    expect(rules.some((r) => (r.action === 'read' || r.action === 'shell') && r.effect === 'deny')).toBe(false)

    // Bật lại edit → luật cuối cùng cho edit trở về 'ask'
    session.setActiveToolsByName(['read', 'grep', 'find', 'ls', 'edit', 'write', 'search', 'get_impact'])
    await flush()
    const editRules = calls.patches.at(-1)!.body.permissions ?? []
    expect(editRules.findLast((r) => r.action === 'edit')?.effect).toBe('ask')
    expect(editRules.some((r) => r.action === 'nexgraph_get_impact' && r.effect === 'deny')).toBe(false)
  })

  it('gửi ảnh đính kèm: nexConfig bật input image và NexSession.prompt truyền files data-URI cho client', async () => {
    const cfg = nexConfig({
      root: '/tmp/p',
      engine: { command: 'engine', args: [] },
      dataDir: '/tmp/d',
      configDir: '/tmp/c',
      provider: { label: 'P', model: 'vision-1' }
    })
    const providers = cfg.providers as Record<string, { models: Record<string, { capabilities: { input: string[] } }> }>
    expect(providers.nexgraph.models['vision-1'].capabilities.input).toContain('image')

    const { root } = makeProject()
    const { client, calls, emit } = makeClient()
    const session = new NexSession({ root, client, model: { provider: 'acme', id: 'vision-1' } })
    session.subscribe(() => {})
    const run = session.prompt('mô tả ảnh này', {
      images: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }]
    })
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_r2e' } })
    await run

    expect(calls.prompts[0].files).toEqual([
      { uri: 'data:image/png;base64,iVBORw0KGgo=', name: 'attachment-1.png' }
    ])
  })

  it('ContextRing: cập nhật theo từng step từ session.step.ended (bỏ qua session.usage.updated tích luỹ) và khôi phục khi mở phiên cũ', async () => {
    const { root } = makeProject()
    const { client, calls, emit } = makeClient()
    calls.messagesResponse = [
      { id: 'msg_last', type: 'assistant', tokens: { input: 4000, output: 500, reasoning: 100, cache: { read: 400, write: 0 } } }
    ]
    const session = new NexSession({
      root, client, model: { provider: 'openai', id: 'gpt-5' },
      providerId: 'openai', contextWindow: 100_000, initialOcId: 'ses_existing'
    })
    session.subscribe(() => {})
    const run = session.prompt('tiếp tục')
    await flush()
    // Đã nạp số context từ tin assistant cuối khi mở lại phiên cũ (4000 + 500 + 100 + 400 = 5000).
    expect(session.getContextUsage()).toEqual({ tokens: 5000, contextWindow: 100_000, percent: 5 })

    // Step mới: 1200 + 200 + 50 + 500 + 50 = 2000 / 100_000 = 2%
    emit({ type: 'session.step.ended', data: { sessionID: 'ses_existing', tokens: { input: 1200, output: 200, reasoning: 50, cache: { read: 500, write: 50 } } } })
    // session.usage.updated là số tích luỹ cả phiên — KHÔNG được ghi đè ContextRing!
    emit({ type: 'session.usage.updated', data: { sessionID: 'ses_existing', tokens: { input: 90_000, output: 8_000, cache: { read: 0, write: 0 } } } })
    expect(session.getContextUsage()).toEqual({ tokens: 2000, contextWindow: 100_000, percent: 2 })

    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_existing' } })
    await run
  })

  it('setModel gọi client.setModel và cập nhật providerID khi đổi nhà cung cấp (kể cả cùng tên model)', async () => {
    const { root } = makeProject()
    const { client, calls, emit } = makeClient()
    const session = new NexSession({
      root, client, model: { provider: 'openai', id: 'gpt-5' }, providerId: 'openai', contextWindow: 128_000
    })
    session.subscribe(() => {})
    const run = session.prompt('hi')
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_r2e' } })
    await run

    await session.setModel({ provider: 'openrouter', id: 'gpt-5' })
    expect(calls.setModels).toEqual([{ sid: 'ses_r2e', model: { providerID: 'openrouter', id: 'gpt-5' } }])
  })

  it('applyUnifiedPatch xử lý tệp UTF-8 BOM + CRLF khi diff của OpenCode tách BOM', () => {
    const before = '\uFEFFexport function ok(): boolean {\r\n  return true\r\n}\r\n'
    const diff = [
      '@@ -1,3 +1,3 @@',
      ' export function ok(): boolean {',
      '-  return true',
      '+  return false',
      ' }'
    ].join('\n')
    expect(applyUnifiedPatch(before, diff)).toBe('\uFEFFexport function ok(): boolean {\r\n  return false\r\n}\r\n')
  })

  it('lệnh shell được duyệt ghi checkpoint trước/sau lệnh và cho phép hoàn tác tệp mới tạo', async () => {
    const { root, outside } = makeProject()
    const { client, emit } = makeClient()
    const checkpoints = new CheckpointStore(root, outside, 'task_cmd')
    const gate = createApprovalGate({
      root,
      getMode: () => 'edit',
      canRunCommands: () => true,
      ask: (req) => { gate.resolve(req.id, true) },
      preview: async () => { throw new Error('unused') }
    })
    let checkpointEvents = 0
    const session = new NexSession({
      root, client, model: { provider: 'openai', id: 'gpt-5' },
      gate, isEdit: () => true, getCheckpoints: () => checkpoints, onCheckpoint: () => { checkpointEvents++ }
    })
    session.subscribe(() => {})
    const run = session.prompt('tạo tệp bằng lệnh')
    await flush()
    emit({ type: 'session.tool.input.started', data: { sessionID: 'ses_r2e', id: 'tc_sh', name: 'shell' } })
    emit({ type: 'permission.asked', data: { sessionID: 'ses_r2e', id: 'perm_sh', action: 'shell', resources: ['touch gen.ts'] } })
    await flush()
    // Mô phỏng shell tạo tệp mới sau khi được duyệt.
    writeFileSync(join(root, 'gen.ts'), 'export const created = true\n')
    emit({ type: 'session.tool.success', data: { sessionID: 'ses_r2e', id: 'tc_sh', content: [] } })
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_r2e' } })
    await run

    expect(checkpointEvents).toBeGreaterThan(0)
    expect(checkpoints.list().some((c) => c.path === 'gen.ts' && c.created)).toBe(true)
    const rolled = await checkpoints.rollback()
    expect(rolled.conflicts).toEqual([])
    expect(rolled.restored).toContain('gen.ts')
  })

  it('chờ MCP nexgraph xuất hiện ([] -> pending -> connected) trước khi gửi lượt đầu (tránh hụt STARTUP_GRACE_MS 2 s trên CI/Windows)', async () => {
    const { root } = makeProject()
    const { client, calls, emit } = makeClient()
    let mcpPolls = 0
    client.mcpServers = async () => {
      mcpPolls++
      if (mcpPolls === 1) return []
      return [{ name: 'nexgraph', status: mcpPolls < 4 ? 'pending' : 'connected' }]
    }
    const session = new NexSession({ root, client, model: { provider: 'openai', id: 'gpt-5' }, expectMcp: true })
    session.subscribe(() => {})
    const run = session.prompt('hỏi đồ thị')
    // Đợi poll MCP qua đủ 3 pha ([] -> pending -> connected + 200 ms debounce) rồi phát kết thúc lượt.
    await new Promise((r) => setTimeout(r, 950))
    expect(mcpPolls).toBe(4)
    expect(session.getMcpStatus()).toEqual({ name: 'nexgraph', status: 'connected' })
    expect(calls.prompts).toHaveLength(1)
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_r2e' } })
    await run
  })
})
