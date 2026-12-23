import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ reads: [] as string[], spawned: [] as string[] }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      h.reads.push(String(args[0]))
      return actual.readFileSync(...args)
    }) as typeof actual.readFileSync
  }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const record = (name: string) => (..._args: unknown[]) => {
    h.spawned.push(name)
    throw new Error(`detectAgents không được gọi child_process.${name}`)
  }
  return {
    ...actual,
    spawn: record('spawn'), spawnSync: record('spawnSync'), exec: record('exec'), execSync: record('execSync'),
    execFile: record('execFile'), execFileSync: record('execFileSync'), fork: record('fork')
  }
})

import { applyIntegration } from '../src/main/features/integrations/integrations'
import { clearAgentDetectionCache, detectAgents, DETECT_CACHE_TTL_MS } from '../src/main/features/integrations/detect-agents'

const CMD = { command: '/ghi-danh/engine', args: ['serve'] }
let root: string

function makeBin(dir: string, name: string, executable = true): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, '#!/bin/sh\nexit 0\n')
  if (executable && process.platform !== 'win32') chmodSync(file, 0o755)
  return file
}

function base() {
  return { projectRoot: join(root, 'proj'), cmd: CMD, dataDir: join(root, 'data'), homeDir: join(root, 'home') } as const
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ng-detect-agents-'))
  h.reads.length = 0
  h.spawned.length = 0
  clearAgentDetectionCache()
})
afterEach(() => {
  clearAgentDetectionCache()
  rmSync(root, { recursive: true, force: true })
})

describe('detectAgents — dò agent đã cài', () => {
  it('macOS: tìm binary theo PATH, thư mục cấu hình và agent không có là Không thấy', async () => {
    const bin = join(root, 'bin')
    const claude = makeBin(bin, 'claude')
    mkdirSync(join(base().homeDir, '.claude'), { recursive: true })
    mkdirSync(join(base().homeDir, '.gemini'), { recursive: true })
    // codex là symlink tới binary thật trong thư mục khác (như ~/.local/bin/codex trên máy thật)
    const codexTarget = makeBin(join(root, 'tool', 'codex-versions', 'v1'), 'codex')
    symlinkSync(codexTarget, join(bin, 'codex'))
    const list = await detectAgents({ ...base(), env: { PATH: bin }, platform: 'darwin', refresh: true })
    const byId = Object.fromEntries(list.map((item) => [item.id, item]))
    expect(byId.claude).toMatchObject({ installed: true, binaryPath: claude, configDir: join(base().homeDir, '.claude'), nexgraphConfigured: false })
    expect(byId.codex.installed).toBe(true)
    expect(byId.codex.binaryPath).toBe(join(bin, 'codex'))
    expect(byId.gemini.installed).toBe(true)
    expect(byId.gemini.binaryPath).toBeUndefined()
    expect(byId.gemini.configDir).toBe(join(base().homeDir, '.gemini'))
    expect(byId.cursor.installed).toBe(false)
    expect(byId.cursor.unknown).toBeFalsy()
    expect(byId.opencode.installed).toBe(false)
  })

  it('Windows: dò đúng đuôi theo PATHEXT (CMD/EXE) và biến USERPROFILE/APPDATA', async () => {
    const bin = join(root, 'bin-win')
    makeBin(bin, 'claude.CMD')
    makeBin(bin, 'codex.EXE')
    const userProfile = join(root, 'Users', 'tinh')
    const appData = join(userProfile, 'AppData', 'Roaming')
    mkdirSync(join(userProfile, '.claude'), { recursive: true })
    mkdirSync(join(appData, 'opencode'), { recursive: true })
    const list = await detectAgents({
      ...base(),
      homeDir: userProfile,
      env: { PATH: bin, PATHEXT: '.CMD;.EXE', USERPROFILE: userProfile, APPDATA: appData },
      platform: 'win32',
      refresh: true
    })
    const byId = Object.fromEntries(list.map((item) => [item.id, item]))
    expect(byId.claude.binaryPath).toBe(join(bin, 'claude.CMD'))
    expect(byId.codex.binaryPath).toBe(join(bin, 'codex.EXE'))
    expect(byId.claude.configDir).toBe(join(userProfile, '.claude'))
    expect(byId.opencode.configDir).toBe(join(appData, 'opencode'))
    expect(byId.gemini.installed).toBe(false)
  })

  it('symlink thư mục cấu hình trỏ ra ngoài không bị đi theo và không gây lỗi', async () => {
    const home = join(root, 'home-link')
    mkdirSync(home, { recursive: true })
    const outside = join(root, 'outside-claude')
    mkdirSync(outside, { recursive: true })
    symlinkSync(outside, join(home, '.claude'), process.platform === 'win32' ? 'junction' : 'dir')
    const list = await detectAgents({ ...base(), homeDir: home, env: { PATH: join(root, 'empty-bin') }, platform: 'darwin', refresh: true })
    const claude = list.find((item) => item.id === 'claude')!
    expect(claude.installed).toBe(false)
    expect(claude.configDir).toBeUndefined()
    expect(claude.unknown).toBeFalsy()
  })

  it('lỗi quyền truy cập coi như không rõ, không ném lỗi lên UI', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return
    const home = join(root, 'home-denied')
    mkdirSync(home, { recursive: true })
    chmodSync(home, 0o000)
    try {
      const list = await detectAgents({ ...base(), homeDir: home, env: { PATH: join(root, 'empty-bin') }, platform: 'darwin', refresh: true })
      expect(list.length).toBeGreaterThan(0)
      expect(list.some((item) => item.unknown === true)).toBe(true)
      expect(list.every((item) => item.installed === false)).toBe(true)
    } finally {
      chmodSync(home, 0o755)
    }
  })

  it('có timeout: hết hạn thì trả các agent còn lại là không rõ, không treo', async () => {
    const list = await detectAgents({ ...base(), now: () => 1000, timeoutMs: 0, env: { PATH: join(root, 'empty-bin') }, platform: 'darwin', refresh: true })
    expect(list.length).toBeGreaterThan(0)
    expect(list.every((item) => item.unknown === true && item.installed === false)).toBe(true)
    expect(h.spawned).toEqual([])
  })

  it('cache ngắn 30 giây; refresh bỏ qua cache và hết hạn thì dò lại', async () => {
    const bin = join(root, 'bin-cache')
    mkdirSync(bin, { recursive: true })
    let now = 1000
    const opts = { ...base(), env: { PATH: bin }, platform: 'darwin' as const, now: () => now }
    expect((await detectAgents(opts)).find((item) => item.id === 'claude')!.installed).toBe(false)
    makeBin(bin, 'claude')
    expect((await detectAgents(opts)).find((item) => item.id === 'claude')!.installed).toBe(false)
    expect((await detectAgents({ ...opts, refresh: true })).find((item) => item.id === 'claude')!.installed).toBe(true)
    now += DETECT_CACHE_TTL_MS + 1
    expect((await detectAgents(opts)).find((item) => item.id === 'claude')!.installed).toBe(true)
  })

  it('nexgraphConfigured đổi theo tệp MCP NexGraph tự ghi (project scope)', async () => {
    const b = base()
    const bin = join(root, 'bin-cfg')
    makeBin(bin, 'claude')
    mkdirSync(b.projectRoot, { recursive: true })
    const env = { PATH: bin }
    expect((await detectAgents({ ...b, env, platform: 'darwin', refresh: true })).find((item) => item.id === 'claude')!.nexgraphConfigured).toBe(false)
    applyIntegration('claude', b.projectRoot, b.cmd, b.dataDir)
    expect((await detectAgents({ ...b, env, platform: 'darwin', refresh: true })).find((item) => item.id === 'claude')!.nexgraphConfigured).toBe(true)
    rmSync(join(b.projectRoot, '.mcp.json'))
    expect((await detectAgents({ ...b, env, platform: 'darwin', refresh: true })).find((item) => item.id === 'claude')!.nexgraphConfigured).toBe(false)
  })

  it('bảo mật: không spawn tiến trình, không đọc token/cấu hình bí mật, không trả secret trong kết quả', async () => {
    const b = base()
    const bin = join(root, 'bin-sec')
    makeBin(bin, 'claude')
    mkdirSync(b.projectRoot, { recursive: true })
    mkdirSync(join(b.homeDir, '.claude'), { recursive: true })
    mkdirSync(join(b.homeDir, '.codex'), { recursive: true })
    mkdirSync(join(b.homeDir, '.gemini'), { recursive: true })
    const secrets = ['sk-ant-secret-token-xyz', 'codex-secret-token-abc', 'gemini-secret-token-123']
    writeFileSync(join(b.homeDir, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: secrets[0] } }))
    writeFileSync(join(b.homeDir, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: secrets[1] }))
    writeFileSync(join(b.homeDir, '.gemini', 'oauth_creds.json'), JSON.stringify({ access_token: secrets[2] }))
    writeFileSync(join(b.projectRoot, '.env'), 'SECRET=top-secret\n')
    h.reads.length = 0
    h.spawned.length = 0
    const list = await detectAgents({ ...b, env: { PATH: bin }, platform: 'darwin', refresh: true })
    expect(h.spawned).toEqual([])
    // Chỉ được đọc tệp cấu hình MCP mà NexGraph ghi (gemini dùng chung .gemini/settings.json);
    // tuyệt đối không đọc settings/auth/oauth/.env chứa bí mật.
    expect(h.reads.filter((path) => /(\.claude\/settings\.json|auth\.json|oauth_creds\.json|\.env)/.test(path))).toEqual([])
    expect(h.reads.every((path) => path.endsWith('settings.json') ? path.includes('.gemini') : true)).toBe(true)
    const dumped = JSON.stringify(list)
    for (const secret of [...secrets, 'top-secret']) expect(dumped).not.toContain(secret)
    expect(list.find((item) => item.id === 'claude')!.installed).toBe(true)
  })
})
