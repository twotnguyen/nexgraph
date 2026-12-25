import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { backupOpencodeDbOnVersionChange, NexSidecar, reapOrphanNexSidecars, reapOrphanNexSidecarsAsync, resolveNexBinary } from '../src/main/features/agent/nex/sidecar'
import { nexConfig } from '../src/main/features/agent/nex/config'

const FAKE = `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
const log = process.env.FAKE_NEX_LOG
if (log) appendFileSync(log, 'launch\\n')
if (process.env.FAKE_NEX_DUMP) writeFileSync(process.env.FAKE_NEX_DUMP, JSON.stringify({
  home: process.env.HOME, configDir: process.env.OPENCODE_CONFIG_DIR,
  hasPassword: !!process.env.OPENCODE_SERVER_PASSWORD, leaked: process.env.OPENAI_API_KEY ?? null,
  providerKey: process.env.NEXGRAPH_NEX_PROVIDER_API_KEY ?? null,
  disableModelsFetch: process.env.OPENCODE_DISABLE_MODELS_FETCH ?? null
}))
const mode = process.env.FAKE_NEX_MODE || 'stay'
const server = createServer((req, res) => {
  if (req.url === '/api/info') { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}') }
  else { res.statusCode = 404; res.end('{}') }
})
setTimeout(() => server.listen(0, '127.0.0.1', () => {
  console.log('server listening on http://127.0.0.1:' + server.address().port)
  if (mode === 'exit') setTimeout(() => process.exit(1), 80)
  const once = process.env.FAKE_NEX_ONCE
  if (mode === 'exit-once' && once && !existsSync(once)) { writeFileSync(once, ''); setTimeout(() => process.exit(1), 80) }
}), Number(process.env.FAKE_NEX_DELAY || 0))
`

function fixture(): { bin: string; dir: string; spawnImpl?: typeof spawn } {
  const dir = mkdtempSync(join(tmpdir(), 'n1a1-sidecar-'))
  const script = join(dir, 'fake-nex.mjs')
  writeFileSync(script, FAKE)
  // Windows không chạy được script có shebang: dùng .cmd gọi node và spawn qua shell.
  if (process.platform === 'win32') {
    const cmd = join(dir, 'fake-nex.cmd')
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
    return { bin: cmd, dir, spawnImpl: ((file: string, args: string[], opts: object) => spawn(file, args, { ...opts, shell: true })) as typeof spawn }
  }
  const bin = join(dir, 'fake-nex')
  writeFileSync(bin, FAKE)
  chmodSync(bin, 0o755)
  return { bin, dir }
}

const config = (root: string) => nexConfig({
  root, engine: { command: 'engine', args: [] }, dataDir: join(root, '.nexgraph'), configDir: join(root, 'config'),
  provider: { label: 'QA', model: 'gpt-6-luna' }
})

const waitFor = async (predicate: () => boolean, ms = 8000): Promise<void> => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  throw new Error('timeout')
}

describe('reapOrphanNexSidecars [N1-A1-orphan]', () => {
  const record = (dir: string, pid: number, bin: string) => {
    mkdirSync(join(dir, 'pids'), { recursive: true })
    writeFileSync(join(dir, 'pids', `${pid}.json`), JSON.stringify({ pid, bin }))
  }

  it('chỉ giết pid còn chạy đúng `<bin> serve`, bỏ pid tái dùng cho tiến trình khác, xoá mọi bản ghi', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nex-reap-'))
    const bin = '/Apps/NexGraph.app/Contents/Resources/opencode/opencode'
    record(dir, 101, bin)   // mồ côi thật
    record(dir, 102, bin)   // pid đã bị tiến trình khác dùng lại
    record(dir, 103, bin)   // đã thoát
    writeFileSync(join(dir, 'pids', '104.json'), '{hỏng')
    const commands: Record<number, string> = { 101: `${bin} serve --hostname 127.0.0.1 --port 0`, 102: '/usr/bin/vim notes.txt' }
    const killed: number[] = []
    const result = reapOrphanNexSidecars(dir, { commandOf: (pid) => commands[pid] ?? '', kill: (pid) => killed.push(pid) })
    expect(result).toEqual([101])
    expect(killed).toEqual([101])
    expect(readdirSync(join(dir, 'pids'))).toEqual([])
  })

  it('không đụng bản ghi của lần chạy hiện tại (ghi sau mốc khởi động) và chịu được thư mục chưa có', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nex-reap-'))
    expect(reapOrphanNexSidecars(join(dir, 'chua-co'))).toEqual([])
    record(dir, 201, '/bin/opencode')
    const killed: number[] = []
    reapOrphanNexSidecars(dir, { before: Date.now() - 60_000, commandOf: () => '/bin/opencode serve', kill: (pid) => killed.push(pid) })
    expect(killed).toEqual([])
    expect(readdirSync(join(dir, 'pids'))).toEqual(['201.json'])
  })

  it('reapOrphanNexSidecarsAsync dọn bất đồng bộ đúng `<bin> serve`, bỏ pid tái dùng và không đụng bản ghi mới', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nex-reap-async-'))
    expect(await reapOrphanNexSidecarsAsync(join(dir, 'chua-co'))).toEqual([])
    const bin = 'C:\\Program Files\\NexGraph\\resources\\opencode\\opencode.exe'
    record(dir, 301, bin)
    record(dir, 302, bin)
    writeFileSync(join(dir, 'pids', '303.json'), '{bad')
    const commands: Record<number, string> = {
      301: `"${bin}" serve --hostname 127.0.0.1 --port 0`,
      302: 'notepad.exe readme.txt'
    }
    const killed: number[] = []
    const result = await reapOrphanNexSidecarsAsync(dir, {
      commandOf: async (pid) => { await Promise.resolve(); return commands[pid] ?? '' },
      kill: async (pid) => { await Promise.resolve(); killed.push(pid) }
    })
    expect(result).toEqual([301])
    expect(killed).toEqual([301])
    expect(readdirSync(join(dir, 'pids'))).toEqual([])

    record(dir, 304, bin)
    expect(await reapOrphanNexSidecarsAsync(dir, {
      before: Date.now() - 60_000,
      commandOf: async () => `${bin} serve`,
      kill: async (pid) => { killed.push(pid) }
    })).toEqual([])
    expect(killed).toEqual([301])
  })
})

describe('NexSidecar', () => {
  it('khởi động server giả qua NEXGRAPH_NEX_OPENCODE_BIN, cô lập HOME, không chuyển key lạ sang tiến trình con', async () => {
    const { bin, dir, spawnImpl } = fixture()
    const root = mkdtempSync(join(tmpdir(), 'n1a1-project-'))
    const dump = join(dir, 'env.json')
    const sidecar = new NexSidecar({
      bin, dataDir: join(dir, 'nex'), projectKey: 'p1', cwd: root, config: () => config(root),
      spawnImpl,
      env: { FAKE_NEX_DUMP: dump, NEXGRAPH_NEX_PROVIDER_API_KEY: 'sk-provider-sentinel' },
      envSource: { ...process.env, OPENAI_API_KEY: 'sk-parent-must-not-leak', OPENCODE_DISABLE_MODELS_FETCH: '1' }
    })
    const ready = await sidecar.start()
    expect(ready.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(sidecar.isRunning).toBe(true)
    const env = JSON.parse(readFileSync(dump, 'utf8')) as Record<string, unknown>
    expect(String(env.home)).toContain(join('nex', 'p1', 'home'))
    expect(String(env.configDir)).toContain(join('.config', 'opencode'))
    expect(env.hasPassword).toBe(true)
    expect(env.leaked).toBeNull()
    expect(env.providerKey).toBe('sk-provider-sentinel')
    expect(env.disableModelsFetch).toBeNull()
    // Cấu hình trên đĩa đúng v2 và không chứa key provider.
    const written = JSON.parse(readFileSync(join(dir, 'nex', 'p1', 'home', '.config', 'opencode', 'opencode.json'), 'utf8')) as Record<string, unknown>
    expect(written).toHaveProperty('mcp.servers.nexgraph')
    expect(JSON.stringify(written)).not.toContain('sk-provider-sentinel')
    // [N1-A1-orphan] pid của sidecar đang chạy được ghi để lần mở sau dọn nếu main chết đột ngột.
    const pids = readdirSync(join(dir, 'nex', 'pids'))
    expect(pids).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(dir, 'nex', 'pids', pids[0]), 'utf8'))).toMatchObject({ bin })
    await sidecar.stop()
    expect(existsSync(dump)).toBe(true)
    expect(sidecar.status).toBe('stopped')
    await waitFor(() => readdirSync(join(dir, 'nex', 'pids')).length === 0)
  }, 30_000)

  it('khởi động lại có giới hạn khi tiến trình chết liên tục', async () => {
    const { bin, dir, spawnImpl } = fixture()
    const root = mkdtempSync(join(tmpdir(), 'n1a1-project-'))
    const log = join(dir, 'launches.txt')
    const sidecar = new NexSidecar({
      bin, dataDir: join(dir, 'nex'), projectKey: 'p2', cwd: root, config: () => config(root),
      spawnImpl, env: { FAKE_NEX_MODE: 'exit', FAKE_NEX_LOG: log }, maxRestarts: 2
    })
    await sidecar.start()
    await waitFor(() => sidecar.status === 'failed')
    const launches = readFileSync(log, 'utf8').trim().split('\n').length
    expect(launches).toBe(3) // lần đầu + 2 lần khởi động lại, không lặp vô hạn
    await sidecar.stop()
  }, 30_000)

  const homeLockPair = () => {
    const { bin, dir, spawnImpl } = fixture()
    const root = mkdtempSync(join(tmpdir(), 'n1a1-project-'))
    const homeDir = join(dir, 'nex-home')
    /** Mỗi lần spawn ghi: instance nào, và lúc đó đã có instance nào sẵn sàng chưa. */
    const spawns: { key: string; otherReady: boolean }[] = []
    const all: NexSidecar[] = []
    const mk = (key: string) => {
      const recording = ((file: string, args: string[], opts: object) => {
        spawns.push({ key, otherReady: all.some((s) => s.isRunning) })
        return (spawnImpl ?? spawn)(file, args, opts)
      }) as typeof spawn
      const sidecar = new NexSidecar({
        bin, dataDir: join(dir, 'nex'), projectKey: key, cwd: root, config: () => config(root),
        homeDir, spawnImpl: recording, env: { FAKE_NEX_DELAY: '300' }
      })
      all.push(sidecar)
      return sidecar
    }
    return { a: mk('p-a'), b: mk('p-b'), spawns }
  }

  it('[NEX-home-lock] hai instance cùng homeDir: lần spawn sau chỉ bắt đầu khi lần trước đã sẵn sàng', async () => {
    const { a, b, spawns } = homeLockPair()
    await Promise.all([a.start(), b.start()])
    expect(spawns).toEqual([{ key: 'p-a', otherReady: false }, { key: 'p-b', otherReady: true }])
    await a.stop()
    await b.stop()
  }, 30_000)

  it('[NEX-home-lock] stop() lần đang chờ lượt thì từ chối ngay, không spawn', async () => {
    const { a, b, spawns } = homeLockPair()
    const first = a.start()
    const waiting = expect(b.start()).rejects.toThrow('Đã dừng tiến trình Nex')
    await b.stop()
    await waiting
    expect(a.isRunning).toBe(false) // không phải đợi instance đang giữ lượt
    await first
    expect(spawns.map((s) => s.key)).toEqual(['p-a'])
    await a.stop()
  }, 30_000)

  it('[NEX-home-lock] stop() rồi start() lại khi đang chờ: lượt đã huỷ không sống lại, chỉ spawn một lần', async () => {
    const { a, b, spawns } = homeLockPair()
    const first = a.start()
    const cancelled = expect(b.start()).rejects.toThrow('Đã dừng tiến trình Nex')
    await b.stop()
    const again = b.start()
    await Promise.all([first, cancelled, again])
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(spawns).toEqual([{ key: 'p-a', otherReady: false }, { key: 'p-b', otherReady: true }])
    await a.stop()
    await b.stop()
  }, 30_000)

  it('[NEX-auth-nonblock] start() trong lúc đang chờ tự khởi động lại không sinh tiến trình thứ hai', async () => {
    const { bin, dir, spawnImpl } = fixture()
    const root = mkdtempSync(join(tmpdir(), 'n1a1-project-'))
    const log = join(dir, 'launches.txt')
    const sidecar = new NexSidecar({
      bin, dataDir: join(dir, 'nex'), projectKey: 'p-race', cwd: root, config: () => config(root),
      spawnImpl, env: { FAKE_NEX_MODE: 'exit-once', FAKE_NEX_ONCE: join(dir, 'once'), FAKE_NEX_LOG: log }
    })
    await sidecar.start()
    await waitFor(() => sidecar.status === 'starting') // tiến trình đầu vừa chết, đang chờ 250 ms
    const results = await Promise.all([sidecar.start(), sidecar.start(), sidecar.start()])
    expect(new Set(results.map((r) => r.baseUrl)).size).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 600)) // quá hạn hẹn giờ khởi động lại
    expect(sidecar.status).toBe('running')
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(2)
    await sidecar.stop()
  }, 30_000)

  it('[NEX-auth-nonblock] lần start bị stop() lỗi muộn không xoá lần start mới (không sinh tiến trình thứ hai)', async () => {
    const { bin, dir, spawnImpl } = fixture()
    const root = mkdtempSync(join(tmpdir(), 'n1a1-project-'))
    let spawned = 0
    const counting = ((...args: Parameters<typeof spawn>) => { spawned++; return (spawnImpl ?? spawn)(...args) }) as typeof spawn
    const sidecar = new NexSidecar({
      bin, dataDir: join(dir, 'nex'), projectKey: 'p-stop-race', cwd: root, config: () => config(root),
      spawnImpl: counting
    })
    // Gắn handler ngay: trên Windows taskkill chậm hơn nhịp poll của waitReady nên `first` có thể
    // bị từ chối trước khi stop() xong, gắn muộn thì Vitest báo Unhandled Rejection.
    const firstSettled = sidecar.start().catch(() => {})
    await waitFor(() => spawned === 1) // lần đầu đã spawn thật rồi mới dừng
    await sidecar.stop()
    const second = sidecar.start()
    await firstSettled
    expect(sidecar.status).not.toBe('failed')
    const [a, b] = await Promise.all([second, sidecar.start()])
    expect(a.baseUrl).toBe(b.baseUrl)
    expect(spawned).toBe(2)
    await sidecar.stop()
  }, 30_000)

  it('[NEX-auth-nonblock] stop() khi /api/info đang chờ không để lần cũ đánh dấu running đè lên stop/start mới', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nex-fetch-race-'))
    const root = mkdtempSync(join(tmpdir(), 'nex-fetch-proj-'))
    let spawned = 0
    let resolveFirstFetch!: (res: Response) => void
    let fetchCount = 0
    const children: (EventEmitter & {
      pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null
      stdout: PassThrough; stderr: PassThrough; kill: () => boolean
    })[] = []
    const sidecar = new NexSidecar({
      bin: '/fake/opencode', dataDir: join(dir, 'nex'), projectKey: 'p-fetch-race', cwd: root, config: () => config(root),
      platform: 'win32',
      terminateTimeoutMs: 40,
      signalTreeImpl: async (child) => {
        const idx = children.findIndex((c) => c === (child as unknown))
        if (idx >= 0) {
          children[idx].exitCode = 1
          children[idx].emit('exit', 1, null)
        }
      },
      spawnImpl: (() => {
        spawned++
        const port = 42000 + spawned
        const child = Object.assign(new EventEmitter(), {
          pid: 9700 + spawned, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
          stdout: new PassThrough(), stderr: new PassThrough(),
          kill: () => true
        })
        children.push(child)
        setImmediate(() => child.stdout.write(`server listening on http://127.0.0.1:${port}\n`))
        return child as unknown as ChildProcess
      }) as unknown as typeof spawn,
      fetchImpl: (async () => {
        fetchCount++
        if (fetchCount === 1) {
          return await new Promise<Response>((resolve) => { resolveFirstFetch = resolve })
        }
        return new Response('{"ok":true}', { status: 200 })
      }) as typeof fetch
    })

    const firstSettled = sidecar.start().catch(() => {})
    await waitFor(() => fetchCount === 1)
    const stopPromise = sidecar.stop()
    // /api/info của lần 1 trả 200 OK đúng lúc stop() đang chạy: tuyệt đối không được set _status = 'running'.
    resolveFirstFetch(new Response('{"ok":true}', { status: 200 }))
    await stopPromise
    await firstSettled
    expect(sidecar.status).toBe('stopped')

    const second = await sidecar.start()
    expect(second.baseUrl).toBe('http://127.0.0.1:42002')
    expect(spawned).toBe(2)
    await sidecar.stop()
  })

  it('dùng HOME dùng chung + thư mục cấu hình riêng khi được chỉ định (tài khoản dùng cho mọi dự án)', async () => {
    const { bin, dir, spawnImpl } = fixture()
    const root = mkdtempSync(join(tmpdir(), 'n1a1-project-'))
    const dump = join(dir, 'env-shared.json')
    const homeDir = join(dir, 'nex', 'home')
    const configDir = join(dir, 'nex', 'projects', 'p1', 'config')
    const sidecar = new NexSidecar({
      bin, dataDir: join(dir, 'nex'), projectKey: 'p1', homeDir, configDir, cwd: root,
      // Windows: fixture là .cmd, phải chạy qua shell như các ca khác (không có thì spawn EINVAL).
      spawnImpl, config: () => config(root), env: { FAKE_NEX_DUMP: dump }
    })
    await sidecar.start()
    const env = JSON.parse(readFileSync(dump, 'utf8')) as Record<string, unknown>
    expect(env.home).toBe(homeDir)
    expect(env.configDir).toBe(configDir)
    expect(JSON.parse(readFileSync(join(configDir, 'opencode.json'), 'utf8'))).toHaveProperty('mcp.servers.nexgraph')
    await sidecar.stop()
  }, 30_000)

  it('ghi các tệp phụ (chỉ dẫn hệ thống) vào thư mục cấu hình trước khi khởi động', async () => {
    const { bin, dir, spawnImpl } = fixture()
    const root = mkdtempSync(join(tmpdir(), 'n1a1-project-'))
    const configDir = join(dir, 'nex', 'projects', 'p1', 'config')
    const sidecar = new NexSidecar({
      bin, dataDir: join(dir, 'nex'), projectKey: 'p1', configDir, cwd: root, spawnImpl,
      config: () => config(root), files: () => ({ 'nexgraph-instructions.md': '# Nex\n', 'plugins/nexgraph-read-alias.js': 'export default {}\n' })
    })
    await sidecar.start()
    expect(readFileSync(join(configDir, 'nexgraph-instructions.md'), 'utf8')).toBe('# Nex\n')
    expect(readFileSync(join(configDir, 'plugins', 'nexgraph-read-alias.js'), 'utf8')).toBe('export default {}\n')
    await sidecar.stop()
  }, 30_000)

  it('từ chối tên tệp phụ có dấu phân cách thư mục (không ghi ra ngoài thư mục cấu hình)', async () => {
    const { bin, dir, spawnImpl } = fixture()
    const root = mkdtempSync(join(tmpdir(), 'n1a1-project-'))
    for (const name of ['../escape.md', 'a/b.md', 'a\\b.md', '..', '', 'plugins/../escape.js', 'plugins/a/b.js', 'plugins/', 'plugins/.x.js', '/plugins/x.js']) {
      const sidecar = new NexSidecar({
        bin, dataDir: join(dir, 'nex'), projectKey: 'p3', cwd: root, spawnImpl,
        config: () => config(root), files: () => ({ [name]: 'x' })
      })
      await expect(sidecar.start(), name).rejects.toThrow()
      await sidecar.stop()
    }
    expect(existsSync(join(dir, 'nex', 'p3', 'home', '.config', 'escape.md'))).toBe(false)
  }, 30_000)

  it('[M-05] bản đóng gói chỉ dùng binary trong resourcesPath, bỏ qua NEX_OPENCODE_BIN và ~/.opencode; bản dev vẫn nhận env', () => {
    // join() theo hệ đang chạy: Windows dùng dấu \ nên không so chuỗi posix cứng.
    const packaged = join('/res', 'opencode', 'opencode')
    const dev = join('/home', '.opencode', 'bin', 'opencode')
    const existsAll = (path: string) => path === '/env/opencode' || path === packaged || path === dev
    // Khi isPackaged: true → bỏ qua NEX_OPENCODE_BIN dù tệp đó tồn tại, dùng bản trong resourcesPath.
    expect(resolveNexBinary({ env: { NEX_OPENCODE_BIN: '/env/opencode' }, isPackaged: true, resourcesPath: '/res', home: '/home', platform: 'darwin', exists: existsAll })).toBe(packaged)
    expect(resolveNexBinary({ env: {}, isPackaged: true, resourcesPath: '/res', home: '/home', platform: 'darwin', exists: existsAll })).toBe(packaged)
    // Khi isPackaged: true và thiếu binary đóng gói → trả null, không rơi sang env hay ~/.opencode/bin.
    expect(resolveNexBinary({
      env: { NEX_OPENCODE_BIN: '/env/opencode' }, isPackaged: true, resourcesPath: '/res', home: '/home', platform: 'darwin',
      exists: (path) => path === '/env/opencode' || path === dev
    })).toBeNull()
    // Khi isPackaged: false (dev) → vẫn nhận NEX_OPENCODE_BIN rồi mới rơi về ~/.opencode/bin.
    expect(resolveNexBinary({ env: { NEX_OPENCODE_BIN: '/env/opencode' }, isPackaged: false, resourcesPath: '/res', home: '/home', platform: 'darwin', exists: existsAll })).toBe('/env/opencode')
    expect(resolveNexBinary({ env: {}, isPackaged: false, home: '/home', platform: 'linux', exists: (path) => path === dev })).toBe(dev)
    expect(resolveNexBinary({ env: {}, isPackaged: false, home: '/home', platform: 'win32', exists: (path) => path.endsWith('opencode.exe') })).toBe(join('/home', '.opencode', 'bin', 'opencode.exe'))
    expect(resolveNexBinary({ env: {}, isPackaged: false, home: '/nope', exists: () => false })).toBeNull()
  })

  it('[M-05] bản dev tìm binary Nex qua PATH (npm @opencode/cli) và CLI của OpenCode Desktop khi thiếu ~/.opencode/bin', () => {
    const base = mkdtempSync(join(tmpdir(), 'nex-bin-'))
    const exe = process.platform === 'win32' ? 'opencode.exe' : 'opencode'
    const npmBin = join(base, 'node', 'node_modules', '@opencode', 'cli', 'bin', exe)
    mkdirSync(join(base, 'node', 'node_modules', '@opencode', 'cli', 'bin'), { recursive: true })
    writeFileSync(npmBin, '')
    const home = join(base, 'home')
    mkdirSync(home, { recursive: true })
    expect(resolveNexBinary({ env: { PATH: join(base, 'node') }, isPackaged: false, home, platform: process.platform })).toBe(npmBin)
    if (process.platform === 'win32') {
      const desktopBin = join(base, 'AppData', 'ai.opencode.desktop', 'cli', '2.6.7-x64', 'opencode-cli.exe')
      mkdirSync(join(base, 'AppData', 'ai.opencode.desktop', 'cli', '2.6.7-x64'), { recursive: true })
      writeFileSync(desktopBin, '')
      expect(resolveNexBinary({ env: { APPDATA: join(base, 'AppData') }, isPackaged: false, home, platform: 'win32' })).toBe(desktopBin)
    }
    // Bản đóng gói vẫn chỉ dùng binary trong resources, không rơi sang PATH/Desktop.
    expect(resolveNexBinary({ env: { PATH: join(base, 'node'), APPDATA: join(base, 'AppData') }, isPackaged: true, resourcesPath: join(base, 'res'), home, platform: process.platform })).toBeNull()
  })

  it('onChildExit bỏ qua sự kiện exit muộn của child cũ, không phá trạng thái của child mới', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nex-stale-exit-'))
    const root = mkdtempSync(join(tmpdir(), 'nex-stale-proj-'))
    const children: (EventEmitter & {
      pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null
      stdout: PassThrough; stderr: PassThrough; kill: () => boolean
    })[] = []
    const makeFakeChild = (pid: number, port: number) => {
      const child = Object.assign(new EventEmitter(), {
        pid, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
        stdout: new PassThrough(), stderr: new PassThrough(),
        kill: () => true
      })
      children.push(child)
      setImmediate(() => child.stdout.write(`server listening on http://127.0.0.1:${port}\n`))
      return child as unknown as ChildProcess
    }
    let nextPid = 9001
    let nextPort = 41001
    const sidecar = new NexSidecar({
      bin: '/fake/opencode', dataDir: join(dir, 'nex'), projectKey: 'p-stale', cwd: root, config: () => config(root),
      platform: 'win32',
      terminateTimeoutMs: 40,
      signalTreeImpl: async () => {},
      spawnImpl: (() => makeFakeChild(nextPid++, nextPort++)) as unknown as typeof spawn,
      fetchImpl: (async () => new Response('{"ok":true}', { status: 200 })) as typeof fetch
    })
    const unexpected = vi.fn()
    sidecar.onUnexpectedExit(unexpected)

    const first = await sidecar.start()
    expect(first.baseUrl).toBe('http://127.0.0.1:41001')
    // stop() kết thúc theo timeout dù child1 chưa bắn 'exit', rồi start() tạo child2.
    await sidecar.stop()
    const second = await sidecar.start()
    expect(second.baseUrl).toBe('http://127.0.0.1:41002')
    expect(children).toHaveLength(2)

    // child1 bắn 'exit' muộn sau khi child2 đã chạy: phải bị bỏ qua hoàn toàn.
    children[0].exitCode = 1
    children[0].emit('exit', 1, null)

    expect(sidecar.status).toBe('running')
    expect(sidecar.isRunning).toBe(true)
    expect(sidecar.url).toBe('http://127.0.0.1:41002')
    expect(unexpected).not.toHaveBeenCalled()

    children[1].exitCode = 0
    children[1].emit('exit', 0, null)
    await sidecar.stop()
  })

  it('terminate(child) trên win32 có giới hạn timeout, không treo before-quit khi taskkill lỗi và child không bắn exit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nex-win-term-'))
    const root = mkdtempSync(join(tmpdir(), 'nex-win-proj-'))
    const child = Object.assign(new EventEmitter(), {
      pid: 9555, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
      stdout: new PassThrough(), stderr: new PassThrough(),
      kill: () => false
    })
    const signalTreeImpl = vi.fn(async () => {})
    const sidecar = new NexSidecar({
      bin: 'C:\\opencode\\opencode.exe', dataDir: join(dir, 'nex'), projectKey: 'p-win', cwd: root, config: () => config(root),
      platform: 'win32',
      terminateTimeoutMs: 60,
      signalTreeImpl,
      spawnImpl: (() => {
        setImmediate(() => child.stdout.write('server listening on http://127.0.0.1:41999\n'))
        return child as unknown as ChildProcess
      }) as unknown as typeof spawn,
      fetchImpl: (async () => new Response('{"ok":true}', { status: 200 })) as typeof fetch
    })

    await sidecar.start()
    const started = Date.now()
    await sidecar.stop()
    const elapsed = Date.now() - started
    expect(signalTreeImpl).toHaveBeenCalledOnce()
    expect(elapsed).toBeLessThan(1_000)
    expect(sidecar.status).toBe('stopped')
  })

  it('[P0-18] sao lưu opencode.db (kèm -wal/-shm) khi đổi phiên bản runtime, không sao lưu lặp và giữ tối đa 3 bản', () => {
    const home = mkdtempSync(join(tmpdir(), 'nex-db-backup-'))
    const dbDir = join(home, '.local', 'share', 'opencode')
    const dbFile = join(dbDir, 'opencode.db')
    const backupDir = join(dbDir, 'backups')
    const markerFile = join(dbDir, '.nex-runtime-version')
    mkdirSync(dbDir, { recursive: true })

    // Chưa có opencode.db: chỉ ghi marker, không tạo bản sao lưu.
    expect(backupOpencodeDbOnVersionChange(home, '2.5.1')).toBeNull()
    expect(readFileSync(markerFile, 'utf8').trim()).toBe('2.5.1')

    // Tạo DB + WAL + SHM rồi nâng từ 2.5.1 -> 2.6.7.
    writeFileSync(dbFile, 'sqlite-data-v1')
    writeFileSync(`${dbFile}-wal`, 'wal-data-v1')
    writeFileSync(`${dbFile}-shm`, 'shm-data-v1')
    const logs: string[] = []
    const backup1 = backupOpencodeDbOnVersionChange(home, '2.6.7', (line) => logs.push(line))
    expect(backup1).toBeTruthy()
    expect(readFileSync(backup1!, 'utf8')).toBe('sqlite-data-v1')
    expect(readFileSync(`${backup1!}-wal`, 'utf8')).toBe('wal-data-v1')
    expect(readFileSync(`${backup1!}-shm`, 'utf8')).toBe('shm-data-v1')
    expect(readFileSync(markerFile, 'utf8').trim()).toBe('2.6.7')
    expect(logs.join('\n')).toContain('2.5.1 -> 2.6.7')

    // Khởi động lại cùng phiên bản: không tạo thêm bản sao lưu.
    expect(backupOpencodeDbOnVersionChange(home, '2.6.7')).toBeNull()

    // Đổi phiên bản thêm 3 lần: chỉ giữ tối đa 3 bản sao lưu gốc gần nhất.
    expect(backupOpencodeDbOnVersionChange(home, '2.6.8')).toBeTruthy()
    expect(backupOpencodeDbOnVersionChange(home, '2.6.9')).toBeTruthy()
    expect(backupOpencodeDbOnVersionChange(home, '2.7.0')).toBeTruthy()
    const roots = readdirSync(backupDir).filter((name) => name.endsWith('-opencode.db'))
    expect(roots).toHaveLength(3)
    expect(roots.some((name) => name.includes('pre-2.6.7-'))).toBe(false)
    expect(roots.some((name) => name.includes('pre-2.7.0-'))).toBe(true)

    // Trường hợp legacy (xoá marker nhưng DB tồn tại): sao lưu với nhãn from-legacy.
    writeFileSync(markerFile, '')
    const legacyBackup = backupOpencodeDbOnVersionChange(home, '2.7.1')
    expect(legacyBackup).toContain('pre-2.7.1-from-legacy-')
  })
})
