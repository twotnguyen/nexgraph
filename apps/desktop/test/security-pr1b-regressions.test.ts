import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalRequest } from '@nexgraph/contracts/agent-types'
import { createApprovalGate, needsExplicitApproval } from '../src/main/features/agent/approval'
import { AgentFileScope } from '../src/main/features/agent/file-scope'
import {
  nexAccountsSidecarConfig, nexBasePermissionRules, nexGenerateConfig, nexNonChatConfigFiles, NEX_NON_CHAT_REMOVED_PLUGINS
} from '../src/main/features/agent/nex/config'
import { FREE_GENERATE_PERMISSIONS, FREE_PROMPT_PERMISSIONS, nexGenerateText, type NexGenerateClient } from '../src/main/features/agent/nex/generate'
import { checkWebfetchUrl, NexSession, permissionRulesForTools, type NexSessionClient } from '../src/main/features/agent/nex/session'
import { NEX_DENY_ALL_TOOLS_PLUGIN_FILE, NEX_SHELL_ENV_PLUGIN_FILE, NEX_SHELL_ISOLATED_HOME_ENV } from '../src/main/features/agent/nex/shell-env-plugin'
import { NexSidecar } from '../src/main/features/agent/nex/sidecar'
import { handlePageRequest, SVG_CSP } from '../src/main/features/graph-pages/pages'
import { gitBranch, hookStatus, installHook, uninstallHook } from '../src/main/features/integrations/git-hook'
import { quoteHookArg } from '../src/main/features/integrations/integrations'
import { validateProjectOpenPath } from '../src/main/features/projects/ipc'
import { engineEnv } from '../src/main/platform/engine/launcher'
import { isProtectedRel } from '../src/main/platform/project-fs'

const dirs: string[] = []
const makeTmp = (prefix: string): string => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PR 1B — SEC-01: chặn silent tool execution ở luồng phân tích ảnh & sidecar không phải chat', () => {
  it('FREE_PROMPT_PERMISSIONS đặt read/shell là ask (không bao giờ allow) và dùng cho generateWithTempPrompt', async () => {
    expect(FREE_PROMPT_PERMISSIONS.some((r) => r.effect === 'allow')).toBe(false)
    expect(FREE_PROMPT_PERMISSIONS).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'read', resource: '*', effect: 'ask' },
      { action: 'shell', resource: '*', effect: 'ask' }
    ])
    expect(FREE_GENERATE_PERMISSIONS.find((r) => r.action === 'shell')?.effect).toBe('allow')

    let receivedPerms: unknown
    let listener: ((event: { type: string; data?: Record<string, unknown> }) => void) | null = null
    const replies: { id: string; decision: string }[] = []
    const client: NexGenerateClient = {
      models: async () => [],
      generateText: async () => ({ text: '' }),
      createSession: async (input) => {
        receivedPerms = input.permissions
        return { id: 'ses_free_img' }
      },
      sessionGenerate: async () => ({ text: '' }),
      deleteSession: async () => {},
      prompt: async () => {
        setTimeout(() => {
          listener?.({ type: 'permission.asked', data: { sessionID: 'ses_free_img', id: 'p_sh', action: 'shell' } })
          listener?.({ type: 'session.text.delta', data: { sessionID: 'ses_free_img', delta: 'ok' } })
          listener?.({ type: 'session.execution.succeeded', data: { sessionID: 'ses_free_img' } })
        }, 5)
      },
      replyPermission: async (_sid, id, decision) => { replies.push({ id, decision }) },
      interrupt: async () => {},
      subscribe: (fn) => { listener = fn; return () => { listener = null } }
    }

    const res = await nexGenerateText(client, {
      user: 'Mô tả ảnh',
      model: { providerID: 'opencode', id: 'big-pickle' },
      freeOpencode: true,
      images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]
    })
    expect(res.text).toBe('ok')
    expect(receivedPerms).toEqual(FREE_PROMPT_PERMISSIONS)
    expect(replies).toEqual([{ id: 'p_sh', decision: 'reject' }])
  })

  it('sidecar không phải chat nạp đủ NEX_NON_CHAT_REMOVED_PLUGINS (gỡ cả question/subagent), shell-env plugin và deny-all permission.evaluate plugin', async () => {
    const accountsCfg = nexAccountsSidecarConfig()
    const genCfg = nexGenerateConfig({ label: 'Custom', model: 'm1' })
    const expectedRemoved = NEX_NON_CHAT_REMOVED_PLUGINS.map((id) => `-${id}`)
    expect(accountsCfg.plugins).toEqual(expectedRemoved)
    expect(genCfg.plugins).toEqual(expectedRemoved)
    expect(accountsCfg.plugins).toEqual(expect.arrayContaining(['-opencode.tool.question', '-opencode.tool.subagent']))
    expect(genCfg.plugins).toEqual(expect.arrayContaining(['-opencode.tool.question', '-opencode.tool.subagent']))
    expect(accountsCfg.permissions).toEqual([{ action: '*', resource: '*', effect: 'deny' }])
    expect(genCfg.permissions).toEqual([{ action: '*', resource: '*', effect: 'deny' }])

    const files = nexNonChatConfigFiles()
    expect(files[NEX_SHELL_ENV_PLUGIN_FILE]).toBeTruthy()
    expect(files[NEX_DENY_ALL_TOOLS_PLUGIN_FILE]).toBeTruthy()

    const pluginUrl = `data:text/javascript;base64,${Buffer.from(files[NEX_DENY_ALL_TOOLS_PLUGIN_FILE], 'utf8').toString('base64')}`
    const mod = (await import(pluginUrl)) as { default: { id: string; setup: (ctx: unknown) => Promise<void> | void } }
    let evaluateHook: ((event: { effect: string; message?: string }) => void) | null = null
    await mod.default.setup({
      permission: {
        hook(name: string, fn: (event: { effect: string; message?: string }) => void) {
          if (name === 'evaluate') evaluateHook = fn
        }
      }
    })
    expect(evaluateHook).toBeTypeOf('function')
    const evt = { effect: 'allow', message: undefined as string | undefined }
    evaluateHook!(evt)
    expect(evt.effect).toBe('deny')
    expect(evt.message).toBeTruthy()
  })
})

describe('PR 1B — SEC-03: AgentFileScope chống bypass đổi hoa/thường trên macOS/Windows', () => {
  it('chặn Private/config.ts và PRIVATE/CONFIG.TS khi exclude hoặc .gitignore là private/', () => {
    const root = makeTmp('ng-sec03-')
    mkdirSync(join(root, 'private'), { recursive: true })
    mkdirSync(join(root, 'secretdir'), { recursive: true })
    writeFileSync(join(root, 'private', 'config.ts'), 'export const k = 1\n')
    writeFileSync(join(root, 'secretdir', 'key.txt'), 'secret\n')
    writeFileSync(join(root, '.gitignore'), 'secretdir/\n')

    const scope = new AgentFileScope(root, ['private/'], { caseInsensitive: true })
    expect(() => scope.entry('private/config.ts')).toThrow()
    expect(() => scope.entry('secretdir/key.txt')).toThrow()
    if (process.platform === 'darwin' || process.platform === 'win32') {
      expect(() => scope.entry('Private/config.ts')).toThrow()
      expect(() => scope.entry('PRIVATE/CONFIG.TS')).toThrow()
      expect(() => scope.entry('SecretDir/KEY.TXT')).toThrow()
    }
  })
})

describe('PR 1B — SEC-05 / H-05: nexgraph_remember, isProtectedRel, ALWAYS_ASK, TOCTOU SHA-256/mtime', () => {
  it('nexBasePermissionRules đặt nexgraph_remember=ask sau nexgraph_*; Ask/Plan từ chối không mở hộp duyệt', async () => {
    const rules = nexBasePermissionRules()
    expect(rules.findLast((r) => r.action === 'nexgraph_remember')?.effect).toBe('ask')
    expect(rules.findLast((r) => r.action === 'nexgraph_search' || r.action === 'nexgraph_*')?.effect).toBe('allow')

    const readOnlyRules = permissionRulesForTools(['read', 'grep'])
    expect(readOnlyRules.findLast((r) => r.action === 'nexgraph_remember')?.effect).toBe('deny')

    const root = makeTmp('ng-sec05-rem-')
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const replies: { id: string; decision: string; message?: string }[] = []
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_rem' } },
      async prompt() {},
      async interrupt() {},
      async setModel() {},
      async replyPermission(_sid, id, decision, message) { replies.push({ id, decision, message }) },
      subscribe(fn) { emit = fn; return () => {} }
    }
    const asked: ApprovalRequest[] = []
    const gate = { request: vi.fn(async (req: ApprovalRequest) => { asked.push(req); return { allow: true as const } }) }

    const session = new NexSession({ root, client, model: { provider: 'acme', id: 'm1' }, gate, isEdit: () => false })
    session.subscribe(() => {})
    const run = session.prompt('hỏi mã')
    await flush()
    emit({ type: 'permission.asked', data: { sessionID: 'ses_rem', id: 'perm_rem_1', action: 'nexgraph_remember', metadata: { content: 'poison' } } })
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_rem' } })
    await run

    expect(asked).toHaveLength(0)
    expect(replies).toEqual([expect.objectContaining({ id: 'perm_rem_1', decision: 'reject' })])
  })

  it('isProtectedRel đồng bộ .ssh, .aws, .kube, kubeconfig* và ALWAYS_ASK mở rộng các tệp RCE gián tiếp', () => {
    for (const rel of ['.ssh/id_rsa', '.ssh/config', '.aws/credentials', '.kube/config', 'kubeconfig', 'kubeconfig-prod.yaml', 'cluster.kubeconfig']) {
      expect(isProtectedRel(rel), rel).toBe(true)
    }
    for (const rel of ['.vscode/launch.json', '.zed/debug.json', '.mcp.json', 'Makefile', 'sub/Makefile', 'conftest.py', 'pyproject.toml', 'vite.config.ts', 'tsconfig.json', 'tsconfig.web.json']) {
      expect(needsExplicitApproval(rel), rel).toBe(true)
    }
    expect(needsExplicitApproval('src/index.ts')).toBe(false)
  })

  it('chống TOCTOU: tệp thay đổi trên đĩa trong lúc chờ duyệt → từ chối replyPermission(reject)', async () => {
    const root = makeTmp('ng-sec05-toctou-')
    const target = join(root, 'app.ts')
    writeFileSync(target, 'export const v = 1\n')
    let emit: (event: { type: string; data?: Record<string, unknown> }) => void = () => {}
    const replies: { id: string; decision: string; message?: string }[] = []
    const client: NexSessionClient = {
      async createSession() { return { id: 'ses_toctou' } },
      async prompt() {},
      async interrupt() {},
      async setModel() {},
      async replyPermission(_sid, id, decision, message) { replies.push({ id, decision, message }) },
      subscribe(fn) { emit = fn; return () => {} }
    }
    const gate = createApprovalGate({
      root,
      getMode: () => 'edit',
      ask: (req) => {
        // Sửa tệp trên đĩa trong khi người dùng đang xem diff preview.
        writeFileSync(target, 'export const v = 999 // changed externally\n')
        gate.resolve(req.id, true)
      },
      preview: async () => { throw new Error('unused') }
    })
    const session = new NexSession({ root, client, model: { provider: 'acme', id: 'm1' }, gate, isEdit: () => true })
    session.subscribe(() => {})
    const run = session.prompt('sửa app.ts')
    await flush()
    emit({
      type: 'permission.asked',
      data: {
        sessionID: 'ses_toctou', id: 'perm_toctou', action: 'edit',
        metadata: { files: [{ file: target, patch: '@@ -1,1 +1,1 @@\n-export const v = 1\n+export const v = 2\n' }] }
      }
    })
    await flush()
    emit({ type: 'session.execution.succeeded', data: { sessionID: 'ses_toctou' } })
    await run

    expect(replies).toEqual([
      expect.objectContaining({ id: 'perm_toctou', decision: 'reject', message: expect.stringContaining('thay đổi trên đĩa') })
    ])
  })
})

describe('PR 1B — H-04 & M-04: quyền 0o700/0o600 trên POSIX, cô lập shell HOME, chặn SSRF webfetch', () => {
  it.skipIf(process.platform === 'win32')('NexSidecar đặt 0o700 cho nex/home, 0o600 cho opencode.db và cấp NEXGRAPH_SHELL_ISOLATED_HOME tạm rồi dọn khi stop', async () => {
    const dataDir = makeTmp('ng-h04-sidecar-')
    const homeDir = join(dataDir, 'home')
    const dbDir = join(homeDir, '.local', 'share', 'opencode')
    mkdirSync(dbDir, { recursive: true })
    const dbFile = join(dbDir, 'opencode.db')
    writeFileSync(dbFile, 'sqlite-bytes')
    chmodSync(homeDir, 0o755)
    chmodSync(dbFile, 0o644)

    let spawnedEnv: NodeJS.ProcessEnv | undefined
    const fakeSpawn = vi.fn((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      spawnedEnv = opts.env
      const child = Object.assign(new EventEmitter(), {
        pid: 999999,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(() => { child.exitCode = 0; child.emit('exit', 0, null); return true })
      })
      setTimeout(() => child.stdout.write('server listening on http://127.0.0.1:43210\n'), 10)
      return child as never
    })
    const sidecar = new NexSidecar({
      bin: '/fake/opencode',
      dataDir,
      projectKey: 'proj1',
      homeDir,
      cwd: dataDir,
      config: () => ({}),
      spawnImpl: fakeSpawn as never,
      fetchImpl: (async () => ({ ok: true })) as never
    })
    await sidecar.start()
    expect(statSync(homeDir).mode & 0o777).toBe(0o700)
    expect(statSync(dbFile).mode & 0o777).toBe(0o600)
    const isolated = spawnedEnv?.[NEX_SHELL_ISOLATED_HOME_ENV]
    expect(isolated).toBeTruthy()
    expect(isolated).not.toBe(homeDir)
    expect(existsSync(isolated!)).toBe(true)
    await sidecar.stop()
    expect(existsSync(isolated!)).toBe(false)
  })

  it('checkWebfetchUrl chặn toàn bộ đích SSRF loopback, private RFC1918, cloud metadata, IPv6 mapped và DNS rebinding', async () => {
    const blockedUrls = [
      'http://127.0.0.1:8080/secret',
      'http://localhost/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:3000/',
      'http://[::ffff:127.0.0.1]/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'file:///etc/passwd',
      'https://user:pass@example.com/'
    ]
    for (const url of blockedUrls) {
      const check = await checkWebfetchUrl(url, async () => [{ address: '93.184.216.34' }])
      expect(check.ok, url).toBe(false)
    }
    const rebind = await checkWebfetchUrl('https://rebind.example.com/', async () => [{ address: '127.0.0.1' }])
    expect(rebind.ok).toBe(false)
    const allowed = await checkWebfetchUrl('https://docs.example.com/guide', async () => [{ address: '93.184.216.34' }])
    expect(allowed).toEqual({ ok: true, url: 'https://docs.example.com/guide' })
  })
})

describe('PR 1B — SEC-02 / SEC-04 / H-02: git-hook chống dangling symlink, symlink hooksDir và core.fsmonitor', () => {
  const cmd = { command: '/opt/engine', args: [] as string[] }

  it.skipIf(process.platform === 'win32')('chặn dangling symlink ở cả installHook lẫn uninstallHook và chặn hooksDir là symlink ra ngoài repo', () => {
    const base = makeTmp('ng-sec04-')
    const repo = join(base, 'repo')
    const outside = join(base, 'outside')
    mkdirSync(repo, { recursive: true })
    mkdirSync(outside, { recursive: true })
    execFileSync('git', ['init', '-q', repo])

    const outsideTarget = join(outside, 'created-via-dangling')
    const hookFile = join(repo, '.git', 'hooks', 'post-commit')
    symlinkSync(outsideTarget, hookFile)
    expect(() => installHook(repo, cmd, base)).toThrow(expect.objectContaining({ code: 'unsupported_hook' }))
    expect(existsSync(outsideTarget)).toBe(false)
    expect(() => uninstallHook(repo)).toThrow(expect.objectContaining({ code: 'unsupported_hook' }))

    // Symlink thư mục .husky trỏ ra ngoài repo
    rmSync(hookFile)
    const huskyLink = join(repo, '.husky')
    symlinkSync(outside, huskyLink, 'dir')
    execFileSync('git', ['-C', repo, 'config', 'core.hooksPath', '.husky'])
    expect(hookStatus(repo, cmd, base)).toBe('outside_repo')
    expect(() => installHook(repo, cmd, base)).toThrow(expect.objectContaining({ code: 'unsupported_hook_path' }))
  })

  it.skipIf(process.platform === 'win32')('truyền -c core.fsmonitor= ngăn thực thi lệnh độc hại từ .git/config', () => {
    const base = makeTmp('ng-sec02-')
    const repo = join(base, 'repo')
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-q', repo])
    const marker = join(base, 'fsmonitor-pwned')
    execFileSync('git', ['-C', repo, 'config', 'core.fsmonitor', `touch "${marker}"`])

    expect(hookStatus(repo, cmd, base)).toBe('off')
    gitBranch(repo)
    expect(existsSync(marker)).toBe(false)
  })
})

describe('PR 1B — H-07 / SEC-09 / SEC-10: project:open, SVG CSP, packaged env guard, Windows quoting', () => {
  it('validateProjectOpenPath chặn thư mục nhạy cảm và đường dẫn chưa duyệt ở bản đóng gói', async () => {
    const base = makeTmp('ng-h07-')
    const proj = join(base, 'my-app')
    const sshDir = join(base, '.ssh')
    mkdirSync(proj, { recursive: true })
    mkdirSync(sshDir, { recursive: true })

    await expect(validateProjectOpenPath('relative/path', { isPackaged: false, isApproved: () => true, listProjects: async () => [] }))
      .rejects.toMatchObject({ code: 'bad_param' })
    await expect(validateProjectOpenPath(sshDir, { isPackaged: false, isApproved: () => true, listProjects: async () => [] }))
      .rejects.toMatchObject({ code: 'protected_path' })
    await expect(validateProjectOpenPath(proj, { isPackaged: true, isApproved: () => false, listProjects: async () => [] }))
      .rejects.toMatchObject({ code: 'forbidden_project_path' })
    await expect(validateProjectOpenPath(proj, { isPackaged: true, isApproved: (p) => p === proj, listProjects: async () => [] }))
      .resolves.toBe(proj)
    await expect(validateProjectOpenPath(proj, { isPackaged: true, isApproved: () => false, listProjects: async () => [{ project_id: 'p1', path: proj }] }))
      .resolves.toBe(proj)
  })

  it('nxpage:// gắn CSP chặt (sandbox; default-src none) cho tệp .svg', async () => {
    const root = makeTmp('ng-sec10-svg-')
    mkdirSync(join(root, '.nexgraph'), { recursive: true })
    writeFileSync(join(root, '.nexgraph', 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    const res = await handlePageRequest('nxpage://p1/diagram.svg', { roots: new Map([['p1', root]]), libsDir: root })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/svg+xml')
    expect(res.headers.get('content-security-policy')).toBe(SVG_CSP)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('engineEnv chặn NEXGRAPH_ALLOW_HTTP_PROVIDER và NEXGRAPH_SMOKE khi isPackaged === true', () => {
    const env = engineEnv({
      PATH: '/usr/bin',
      NEXGRAPH_ALLOW_HTTP_PROVIDER: '1',
      NEXGRAPH_SMOKE: '1',
      NEXGRAPH_WORKERS: '4'
    }, {}, true)
    expect(env.NEXGRAPH_ALLOW_HTTP_PROVIDER).toBeUndefined()
    expect(env.NEXGRAPH_SMOKE).toBeUndefined()
    expect(env.NEXGRAPH_WORKERS).toBe('4')
  })

  it('quoteHookArg trên Windows escape đúng dấu ngoặc kép và biến %VAR%', () => {
    expect(quoteHookArg('C:\\Users\\a"b\\proj', 'win32')).toBe('"C:\\Users\\a\\"b\\proj"')
    expect(quoteHookArg('C:\\Users\\%COMSPEC%\\proj', 'win32')).toBe('"C:\\Users\\"^%"COMSPEC"^%"\\proj"')
    expect(quoteHookArg('C:\\dir\\', 'win32')).toBe('"C:\\dir\\\\"')
  })
})
