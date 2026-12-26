import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { getHealth } from '../src/main/platform/engine/client'
import { DEFAULT_READY_TIMEOUT_MS, EngineStartError, engineEnv, resolveReadyTimeoutMs, startEngine, type EngineCommand } from '../src/main/platform/engine/launcher'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

const tmp = () => mkdtempSync(join(tmpdir(), 'ng-'))
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const fake = (): EngineCommand => ({
  command: process.execPath,
  args: [fileURLToPath(new URL('./fixtures/fake-engine.mjs', import.meta.url))]
})
const run = (mode: string, extra: Partial<Parameters<typeof startEngine>[1]> = {}) =>
  startEngine(fake(), { dataDir: tmp(), env: { FAKE_MODE: mode }, ...extra })
const authedHealth = async (h: { baseUrl: string; token: string }) =>
  (await (await fetch(`${h.baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${h.token}` } })).json()) as {
    argv: string[]
  }

describe('startEngine', () => {
  it('resolves with baseUrl and authorised health', async () => {
    const h = await run('ok')
    try {
      expect(h.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(h.token).toMatch(/^[0-9a-f]{64}$/)
      expect((await getHealth(h)).status).toBe('ok')
    } finally {
      await h.stop()
    }
  })

  it('never puts the token in argv', async () => {
    const h = await run('ok')
    try {
      expect(JSON.stringify((await authedHealth(h)).argv)).not.toContain(h.token)
    } finally {
      await h.stop()
    }
  })

  it('ignores noise before ready', async () => {
    const h = await run('ok')
    await h.stop()
  })

  it('không chuyển PYTHONPATH/PYTHONHOME của tiến trình cha sang engine', async () => {
    // DSK-01: máy dev có PYTHONPATH của công cụ khác thì engine chết ngay ở import (pydantic_core).
    const h = await run('ok', {
      env: { FAKE_MODE: 'ok', PYTHONPATH: '/x/site-packages', PYTHONHOME: '/x/venv' }
    })
    try {
      const env = (vi.mocked(spawn).mock.calls.at(-1)![2] as { env: NodeJS.ProcessEnv }).env
      expect(env.PYTHONPATH).toBeUndefined()
      expect(env.PYTHONHOME).toBeUndefined()
      expect(env.PYTHONNOUSERSITE).toBe('1')
      expect(env.NEXGRAPH_TOKEN).toMatch(/^[0-9a-f]{64}$/)
      expect(env.FAKE_MODE).toBe('ok')
      expect(env.PATH ?? env.Path).toBe(process.env.PATH ?? process.env.Path)
    } finally {
      await h.stop()
    }
  })

  it('engineEnv chỉ chuyển biến hệ thống và thứ engine cần, bỏ credential của tiến trình cha', () => {
    // REV-14/least-privilege: engine parse mã của dự án (không tin được) nên không được nhận
    // AWS_*, token npm, SSH agent…; giữ PATH/HOME/proxy/CA và GH_TOKEN vì `gh pr` đọc env.
    const dirty: NodeJS.ProcessEnv = {
      PATH: '/usr/local/bin:/usr/bin', HOME: '/Users/thử', LANG: 'vi_VN.UTF-8',
      ProgramFiles: 'C:\\Program Files',
      GH_TOKEN: 'ghp_thử', GITHUB_TOKEN: 'ghp_thử', GH_HOST: 'github.com',
      GH_CONFIG_DIR: '/Users/thử/.config/gh', XDG_CONFIG_HOME: '/Users/thử/.config',
      HTTPS_PROXY: 'http://proxy.nội.bộ:3128', NO_PROXY: 'localhost', SSL_CERT_FILE: '/etc/ca.pem',
      NEXGRAPH_SKIP_HOOK: '1', NEXGRAPH_TOKEN: 'token-cũ',
      AWS_ACCESS_KEY_ID: 'AKIA-thử', AWS_SECRET_ACCESS_KEY: 'bí-mật', SSH_AUTH_SOCK: '/tmp/ssh.sock',
      NPM_TOKEN: 'npm_thử', OPENAI_API_KEY: 'sk-thử', PYTHONPATH: '/x/site-packages',
      PYTHONHOME: '/x/venv', NODE_OPTIONS: '--require /tmp/chèn.js', LD_PRELOAD: '/tmp/chèn.so'
    }
    const env = engineEnv(dirty, { NEXGRAPH_TOKEN: 'token-mới' })
    for (const key of ['PATH', 'HOME', 'LANG', 'ProgramFiles', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST',
      'GH_CONFIG_DIR', 'XDG_CONFIG_HOME',
      'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NEXGRAPH_SKIP_HOOK']) {
      expect(env[key], key).toBe(dirty[key])
    }
    expect(env.NEXGRAPH_TOKEN).toBe('token-mới')
    expect(env.PYTHONNOUSERSITE).toBe('1')
    expect(env.PYTHONUTF8).toBe('1')
    expect(env.PYTHONHASHSEED).toBe('0')
    for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'SSH_AUTH_SOCK', 'NPM_TOKEN',
      'OPENAI_API_KEY', 'PYTHONPATH', 'PYTHONHOME', 'NODE_OPTIONS', 'LD_PRELOAD']) {
      expect(env, key).not.toHaveProperty(key)
    }
  })

  it('W1.2 [N2-E2-hashseed-frozen]: ghim PYTHONHASHSEED=0 kể cả chế độ đóng gói PyInstaller và khi nguồn đặt seed khác', async () => {
    const devEnv = engineEnv({ PATH: '/usr/bin', PYTHONHASHSEED: 'random' }, {}, false)
    const pkgEnv = engineEnv({ PATH: '/usr/bin', PYTHONHASHSEED: '42', NEXGRAPH_SMOKE: '1' }, {}, true)
    expect(devEnv.PYTHONHASHSEED).toBe('0')
    expect(pkgEnv.PYTHONHASHSEED).toBe('0')
    expect(pkgEnv).not.toHaveProperty('NEXGRAPH_SMOKE')
    const h = await run('ok', { isPackaged: true })
    try {
      const spawnedEnv = (vi.mocked(spawn).mock.calls.at(-1)![2] as { env: NodeJS.ProcessEnv }).env
      expect(spawnedEnv.PYTHONHASHSEED).toBe('0')
    } finally {
      await h.stop()
    }
  })

  it('truyền env của EngineCommand (NEXGRAPH_WHISPER_DIR) sang engine', async () => {
    const h = await startEngine(
      { ...fake(), env: { NEXGRAPH_WHISPER_DIR: '/R/models/whisper' } },
      { dataDir: tmp(), env: { FAKE_MODE: 'ok' } }
    )
    try {
      const env = (vi.mocked(spawn).mock.calls.at(-1)![2] as { env: NodeJS.ProcessEnv }).env
      expect(env.NEXGRAPH_WHISPER_DIR).toBe('/R/models/whisper')
    } finally {
      await h.stop()
    }
  })

  it('startEngine không chuyển credential từ môi trường của app sang engine', async () => {
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'bí-mật-của-máy')
    vi.stubEnv('SSH_AUTH_SOCK', '/tmp/ssh-agent-của-máy')
    try {
      const h = await run('ok')
      try {
        const env = (vi.mocked(spawn).mock.calls.at(-1)![2] as { env: NodeJS.ProcessEnv }).env
        expect(env).not.toHaveProperty('AWS_SECRET_ACCESS_KEY')
        expect(env).not.toHaveProperty('SSH_AUTH_SOCK')
        expect(env.PATH ?? env.Path).toBe(process.env.PATH ?? process.env.Path)
      } finally {
        await h.stop()
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('passes unicode data dir intact', async () => {
    const dir = join(tmp(), 'Đồ án ứng dụng', 'dữ liệu')
    const h = await run('ok', { dataDir: dir })
    try {
      expect((await authedHealth(h)).argv).toEqual(expect.arrayContaining(['serve', '--data-dir', dir, '--port', '0']))
    } finally {
      await h.stop()
    }
  })

  it('resolveReadyTimeoutMs defaults to 60s and honors explicit or valid env override', () => {
    expect(DEFAULT_READY_TIMEOUT_MS).toBe(60_000)
    expect(resolveReadyTimeoutMs(undefined, {})).toBe(60_000)
    expect(resolveReadyTimeoutMs(undefined, { NEXGRAPH_ENGINE_READY_TIMEOUT_MS: '90000' })).toBe(90_000)
    expect(resolveReadyTimeoutMs(15_000, { NEXGRAPH_ENGINE_READY_TIMEOUT_MS: '90000' })).toBe(15_000)
    expect(resolveReadyTimeoutMs(undefined, { NEXGRAPH_ENGINE_READY_TIMEOUT_MS: '50' })).toBe(60_000)
    expect(resolveReadyTimeoutMs(undefined, { NEXGRAPH_ENGINE_READY_TIMEOUT_MS: 'bad' })).toBe(60_000)
  })

  it('kills process on ready timeout', async () => {
    const err = await run('never-ready', { readyTimeoutMs: 300 }).catch((e) => e)
    expect(err).toBeInstanceOf(EngineStartError)
    expect(isAlive(err.pid)).toBe(false)
  })

  it('rejects with stderr tail when exiting before ready', async () => {
    const err = await run('crash-before-ready').catch((e) => e)
    expect(err).toBeInstanceOf(EngineStartError)
    expect(err.stderrTail).toContain('boom')
  })

  it('reports a failed spawn without waiting for an exit event', async () => {
    const dataDir = tmp()
    const command = join(dataDir, 'missing-engine')
    await expect(startEngine({ command, args: [] }, { dataDir })).rejects.toMatchObject({
      name: 'EngineStartError', pid: -1, message: expect.stringContaining('ENOENT')
    })
  }, 2000)

  it('reports exit after ready', async () => {
    const h = await run('crash-after-ready')
    const code = await new Promise((resolve) => h.onExit((c) => resolve(c)))
    expect(code).toBe(5)
  })

  it('stop terminates process', async () => {
    const h = await run('ok')
    await h.stop()
    expect(isAlive(h.pid)).toBe(false)
  })

  it.skipIf(process.platform !== 'win32')('stop closes engine stdin when Windows denies taskkill', async () => {
    const h = await run('ok')
    const denied = new EventEmitter() as ChildProcess
    vi.mocked(spawn).mockImplementationOnce(() => {
      queueMicrotask(() => denied.emit('exit', 1))
      return denied
    })
    await h.stop()
    expect(spawn).toHaveBeenLastCalledWith('taskkill', ['/pid', String(h.pid), '/T', '/F'], expect.anything())
    expect(isAlive(h.pid)).toBe(false)
  })

  it.skipIf(process.platform !== 'win32').each([0, 300])('stop waits for worker closure and taskkill completion delayed by %i ms', async (helperDelay) => {
    const h = await startEngine({
      command: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/wrapper-engine.mjs', import.meta.url))]
    }, { dataDir: tmp() })
    const wrapper = vi.mocked(spawn).mock.results.at(-1)!.value as ChildProcess
    const wrapperClosed = new Promise<void>((resolve) => wrapper.once('close', () => resolve()))
    const helper = new EventEmitter() as ChildProcess
    let treeStopped = false
    const helperDone = new Promise<void>((resolve) => {
      vi.mocked(spawn).mockImplementationOnce(() => {
        wrapper.stdin!.end()
        setTimeout(() => {
          treeStopped = true
          helper.emit('exit', 0)
          helper.emit('close', 0)
          resolve()
        }, helperDelay)
        return helper
      })
    })
    try {
      const stopping = h.stop()
      expect(h.stop()).toBe(stopping)
      await stopping
      expect(treeStopped).toBe(true)
      const address = new URL(h.baseUrl)
      const connection = await new Promise<string>((resolve) => {
        const socket = createConnection({ host: address.hostname, port: Number(address.port) })
        socket.once('connect', () => { socket.destroy(); resolve('connected') })
        socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'))
      })
      expect(connection).toBe('ECONNREFUSED')
    } finally {
      await Promise.all([helperDone, wrapperClosed])
    }
  })
})