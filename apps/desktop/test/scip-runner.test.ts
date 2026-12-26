import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildScipCommandArgs,
  importExistingScipIndex,
  prepareScipIndex,
  resolveScipBinary,
  runScipTypescript,
  unwrapWindowsCmdShim,
  validateScipProtobuf,
  type SpawnLike
} from '../src/main/features/tools/scip'

// Minimal valid scip.Index protobuf: field 1 (metadata) -> field 3 (project_root = "proj")
const VALID_SCIP_PROTOBUF = Buffer.from([0x0a, 0x06, 0x1a, 0x04, 0x70, 0x72, 0x6f, 0x6a])
const VALID_SCIP_PROTOBUF_ALT = Buffer.from([0x0a, 0x07, 0x1a, 0x05, 0x70, 0x72, 0x6f, 0x6a, 0x32])
const sha256 = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex')

interface FakeRecord {
  argv: string[]
  cwd: string
  pid: number
  nodeOptions: string
}

const FAKE_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const mode = process.env.FAKE_SCIP_MODE || 'ok'
const recordPath = process.env.FAKE_SCIP_RECORD
const writeRecord = () => {
  if (recordPath) {
    fs.writeFileSync(recordPath, JSON.stringify({
      argv: process.argv.slice(2), cwd: process.cwd(), pid: process.pid,
      nodeOptions: process.env.NODE_OPTIONS || ''
    }))
  }
}
if (mode === 'sleep') {
  writeRecord()
  const heartbeat = process.env.FAKE_SCIP_HEARTBEAT
  const beat = () => { if (heartbeat) fs.writeFileSync(heartbeat, String(Date.now())) }
  beat()
  setInterval(beat, 25)
} else if (mode === 'fail') {
  writeRecord()
  process.stderr.write('boom from scip\\n')
  process.exit(3)
} else {
  writeRecord()
  const outIdx = process.argv.indexOf('--output')
  const outPath = outIdx !== -1 && process.argv[outIdx + 1] ? process.argv[outIdx + 1] : path.join(process.cwd(), 'index.scip')
  fs.writeFileSync(outPath, Buffer.from([0x0a, 0x06, 0x1a, 0x04, 0x70, 0x72, 0x6f, 0x6a]))
}
`

interface Fixture {
  tmp: string
  root: string
  fake: string
  recordPath: string
  heartbeatPath: string
}

const tmpDirs: string[] = []
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeFixture = (opts: { tsconfig?: boolean; nodeModules?: boolean } = {}): Fixture => {
  const tmp = mkdtempSync(join(tmpdir(), 'nexgraph-scip-test-'))
  tmpDirs.push(tmp)
  const root = join(tmp, 'proj')
  mkdirSync(root, { recursive: true })
  if (opts.tsconfig !== false) writeFileSync(join(root, 'tsconfig.json'), '{}')
  if (opts.nodeModules !== false) mkdirSync(join(root, 'node_modules'))
  const fake = join(tmp, 'fake-scip.cjs')
  writeFileSync(fake, FAKE_SCRIPT)
  chmodSync(fake, 0o755)
  return { tmp, root, fake, recordPath: join(tmp, 'record.json'), heartbeatPath: join(tmp, 'heartbeat.txt') }
}

const fakeEnv = (f: Fixture, mode: string): NodeJS.ProcessEnv => ({
  FAKE_SCIP_MODE: mode,
  FAKE_SCIP_RECORD: f.recordPath,
  FAKE_SCIP_HEARTBEAT: f.heartbeatPath
})

const readRecord = (f: Fixture): FakeRecord => JSON.parse(readFileSync(f.recordPath, 'utf8')) as FakeRecord

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Heartbeat ngừng đập nghĩa là tiến trình giả đã bị giết (không còn ghi nữa).
 * Ngoại lệ đồng hồ thật: tiến trình con nằm ngoài phạm vi fake-timer của tiến trình test,
 * nên chỉ chờ thật ngắn rồi đọc lại tệp heartbeat mới chứng minh được nó đã chết.
 */
const expectHeartbeatStopped = async (f: Fixture): Promise<void> => {
  await wait(50)
  const first = existsSync(f.heartbeatPath) ? readFileSync(f.heartbeatPath, 'utf8') : ''
  expect(first).not.toBe('')
  await wait(150)
  const second = readFileSync(f.heartbeatPath, 'utf8')
  expect(second).toBe(first)
}

describe('resolveScipBinary', () => {
  it('binary truyền vào thắng env và PATH', () => {
    expect(resolveScipBinary({ binary: '/x/my-scip', env: { NEXGRAPH_SCIP_BIN: '/y/env-scip', PATH: '/z' } }))
      .toEqual({ command: '/x/my-scip', argsPrefix: [] })
  })

  it('env NEXGRAPH_SCIP_BIN thắng PATH khi dev và bị bỏ qua khi đóng gói (isPackaged=true)', () => {
    expect(resolveScipBinary({ env: { NEXGRAPH_SCIP_BIN: '/y/env-scip', PATH: '/z' }, isPackaged: false }))
      .toEqual({ command: '/y/env-scip', argsPrefix: [] })
    expect(() => resolveScipBinary({ env: { NEXGRAPH_SCIP_BIN: '/y/env-scip', PATH: '/khong-ton-tai-nexgraph-test' }, isPackaged: true }))
      .toThrow(expect.objectContaining({ code: 'scip_spawn_failed', fallback: true }))
  })

  it.skipIf(process.platform === 'win32')('tìm scip-typescript trên PATH', () => {
    const f = makeFixture()
    const binDir = join(f.tmp, 'bin')
    mkdirSync(binDir)
    const onPath = join(binDir, 'scip-typescript')
    writeFileSync(onPath, FAKE_SCRIPT)
    chmodSync(onPath, 0o755)
    expect(resolveScipBinary({ env: { PATH: binDir } })).toEqual({ command: onPath, argsPrefix: [] })
  })

  it('không tự rơi về npx --yes khi thiếu binary cục bộ (fail-closed về Tree-sitter)', () => {
    expect(() => resolveScipBinary({ env: { PATH: '/khong-ton-tai-nexgraph-test' } }))
      .toThrow(expect.objectContaining({ code: 'scip_spawn_failed', fallback: true, fallbackParser: 'tree-sitter' }))
  })

  it('tìm @sourcegraph/scip-typescript trong node_modules cục bộ của dự án', () => {
    const f = makeFixture()
    const entry = join(f.root, 'node_modules', '@sourcegraph', 'scip-typescript', 'dist', 'src', 'main.js')
    mkdirSync(join(f.root, 'node_modules', '@sourcegraph', 'scip-typescript', 'dist', 'src'), { recursive: true })
    writeFileSync(entry, 'console.log("ok")\n')
    const res = resolveScipBinary({ root: f.root, env: { PATH: '/khong-ton-tai-nexgraph-test' } })
    expect(res.argsPrefix).toEqual([entry])
  })

  it('Windows shim .cmd được bóc sang node <entry.js> không dùng shell: true; shim lạ bị từ chối', () => {
    const f = makeFixture()
    const entry = join(f.tmp, 'node_modules', '@sourcegraph', 'scip-typescript', 'dist', 'src', 'main.js')
    mkdirSync(join(f.tmp, 'node_modules', '@sourcegraph', 'scip-typescript', 'dist', 'src'), { recursive: true })
    writeFileSync(entry, 'console.log("ok")\n')
    const npmShim = join(f.tmp, 'scip-typescript.cmd')
    writeFileSync(npmShim, '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@sourcegraph\\scip-typescript\\dist\\src\\main.js" %*\r\n')
    const unwrapped = unwrapWindowsCmdShim(npmShim, { PATH: '' }, 'win32')
    expect(unwrapped).not.toBeNull()
    expect(unwrapped?.argsPrefix).toEqual([entry])

    const rawCmd = join(f.tmp, 'evil.cmd')
    writeFileSync(rawCmd, '@echo hi\r\n')
    expect(() => resolveScipBinary({ binary: rawCmd, env: { PATH: '' }, platform: 'win32' }))
      .toThrow(expect.objectContaining({ code: 'scip_spawn_failed', fallback: true }))
  })
})

describe.skipIf(process.platform === 'win32')('runScipTypescript', () => {
  it('thiếu tsconfig.json → đúng code scip_no_tsconfig, không chạy binary', async () => {
    const f = makeFixture({ tsconfig: false })
    await expect(runScipTypescript(f.root, { binary: f.fake, env: fakeEnv(f, 'ok') }))
      .rejects.toMatchObject({ code: 'scip_no_tsconfig' })
    expect(existsSync(f.recordPath)).toBe(false)
  })

  it('thiếu node_modules → đúng code scip_no_node_modules, không chạy binary', async () => {
    const f = makeFixture({ nodeModules: false })
    await expect(runScipTypescript(f.root, { binary: f.fake, env: fakeEnv(f, 'ok') }))
      .rejects.toMatchObject({ code: 'scip_no_node_modules' })
    expect(existsSync(f.recordPath)).toBe(false)
  })

  it('chạy thành công: indexPath đúng, argv có index + --no-global-caches + --output, cwd là gốc dự án, heap qua NODE_OPTIONS', async () => {
    const f = makeFixture()
    const result = await runScipTypescript(f.root, { binary: f.fake, env: fakeEnv(f, 'ok') })
    expect(result.indexPath).toBe(join(f.root, 'index.scip'))
    expect(result.binary).toBe(f.fake)
    expect(result.source).toBe('generated')
    expect(readFileSync(result.indexPath)).toEqual(VALID_SCIP_PROTOBUF)
    const record = readRecord(f)
    expect(record.argv[0]).toBe('index')
    expect(record.argv).toContain('--no-global-caches')
    expect(record.argv).toContain('--output')
    expect(record.cwd).toBe(realpathSync(f.root))
    expect(record.nodeOptions).toContain('--max-old-space-size=4096')
  })

  it('binary thoát khác 0 → lỗi kèm đuôi stderr', async () => {
    const f = makeFixture()
    await expect(runScipTypescript(f.root, { binary: f.fake, env: fakeEnv(f, 'fail') }))
      .rejects.toMatchObject({ code: 'scip_failed' })
    await expect(runScipTypescript(f.root, { binary: f.fake, env: fakeEnv(f, 'fail') }))
      .rejects.toThrow(/boom from scip/)
  })

  it('binary ngủ quá timeout → reject scip_timeout và tiến trình bị giết', async () => {
    const f = makeFixture()
    // Đủ dài để Node của tiến trình giả kịp khởi động và ghi heartbeat cả khi máy bận; nó ngủ mãi nên vẫn quá hạn.
    await expect(runScipTypescript(f.root, { binary: f.fake, env: fakeEnv(f, 'sleep'), timeoutMs: 2000 }))
      .rejects.toMatchObject({ code: 'scip_timeout' })
    await expectHeartbeatStopped(f)
  })

  it('AbortSignal huỷ → reject scip_aborted và tiến trình bị giết', async () => {
    const f = makeFixture()
    const controller = new AbortController()
    const running = runScipTypescript(f.root, { binary: f.fake, env: fakeEnv(f, 'sleep'), signal: controller.signal })
    await vi.waitFor(() => expect(existsSync(f.recordPath)).toBe(true))
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'scip_aborted' })
    await expectHeartbeatStopped(f)
  })
})


describe('A07: scip-typescript CLI, existing .scip & atomic swap (cross-platform spawn-mock)', () => {
  interface SpawnCapture {
    command: string
    argv: string[]
    cwd: string | undefined
    env: NodeJS.ProcessEnv | undefined
    shell: boolean | string | undefined
    exitCode: number | null
  }

  function makeMockSpawn(
    handler: (cap: { command: string; argv: string[]; cwd: string | undefined; outPath: string }, child: EventEmitter & { pid: number; stdout: EventEmitter; stderr: EventEmitter & { setEncoding: (e: string) => void }; kill: () => boolean }) => void
  ): { spawnFn: SpawnLike; captures: SpawnCapture[] } {
    const captures: SpawnCapture[] = []
    const spawnFn = ((command: string, argv: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; shell?: boolean | string }) => {
      const child = new EventEmitter() as EventEmitter & {
        pid: number
        stdout: EventEmitter
        stderr: EventEmitter & { setEncoding: (e: string) => void }
        kill: () => boolean
      }
      child.pid = 424242
      child.stdout = new EventEmitter()
      child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} })
      child.kill = () => true
      const outIdx = argv.indexOf('--output')
      const outPath = outIdx !== -1 && argv[outIdx + 1] ? argv[outIdx + 1] : ''
      const cap: SpawnCapture = { command, argv: [...argv], cwd: options.cwd, env: options.env, shell: options.shell, exitCode: null }
      captures.push(cap)
      child.on('close', (code: number | null) => { cap.exitCode = code })
      queueMicrotask(() => handler({ command, argv, cwd: options.cwd, outPath }, child))
      return child
    }) as unknown as SpawnLike
    return { spawnFn, captures }
  }

  it('chỉ truyền safeProcessEnv (lọc sạch API key/token) và luôn đặt shell: false', async () => {
    const f = makeFixture()
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret-aws')
    vi.stubEnv('OPENAI_API_KEY', 'sk-secret-openai')
    vi.stubEnv('OPENCODE_API_KEY', 'oc-secret-key')
    vi.stubEnv('NEXGRAPH_TOKEN', 'internal-engine-token')
    try {
      const { spawnFn, captures } = makeMockSpawn(({ outPath }, child) => {
        writeFileSync(outPath, VALID_SCIP_PROTOBUF)
        child.emit('close', 0, null)
      })
      await runScipTypescript(f.root, { binary: 'scip-typescript', spawnFn })
      expect(captures).toHaveLength(1)
      expect(captures[0].shell).toBe(false)
      expect(captures[0].env).not.toHaveProperty('AWS_SECRET_ACCESS_KEY')
      expect(captures[0].env).not.toHaveProperty('OPENAI_API_KEY')
      expect(captures[0].env).not.toHaveProperty('OPENCODE_API_KEY')
      expect(captures[0].env).not.toHaveProperty('NEXGRAPH_TOKEN')
      expect(captures[0].env?.NODE_OPTIONS).toContain('--max-old-space-size=4096')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('ghi nhận argv khớp scip-typescript --help (index --no-global-caches --output), cwd và exit status rồi swap atomic', async () => {
    const f = makeFixture()
    const target = join(f.root, 'index.scip')
    writeFileSync(target, VALID_SCIP_PROTOBUF)
    const oldHash = sha256(VALID_SCIP_PROTOBUF)
    const newHash = sha256(VALID_SCIP_PROTOBUF_ALT)

    const { spawnFn, captures } = makeMockSpawn(({ outPath }, child) => {
      expect(outPath).not.toBe(target)
      expect(outPath).toContain('.index.scip.tmp-')
      writeFileSync(outPath, VALID_SCIP_PROTOBUF_ALT)
      child.emit('close', 0, null)
    })

    const res = await runScipTypescript(f.root, { binary: 'scip-typescript', spawnFn })
    expect(captures).toHaveLength(1)
    expect(captures[0].argv).toEqual(buildScipCommandArgs([], captures[0].argv[3]))
    expect(captures[0].argv.slice(0, 3)).toEqual(['index', '--no-global-caches', '--output'])
    expect(captures[0].cwd).toBe(f.root)
    expect(captures[0].exitCode).toBe(0)
    expect(res.source).toBe('generated')
    expect(res.previousHash).toBe(oldHash)
    expect(res.hash).toBe(newHash)
    expect(sha256(readFileSync(target))).toBe(newHash)
    expect(readdirSync(f.root).filter((n) => n.startsWith('.index.scip.tmp-'))).toEqual([])
  })

  it('nạp tệp .scip có sẵn trên dự án Python (không tsconfig.json / node_modules) với 0 lần spawn và tách biệt JSON', async () => {
    const f = makeFixture({ tsconfig: false, nodeModules: false })
    writeFileSync(join(f.root, 'app.py'), 'def main(): pass\n')
    const existingScip = join(f.root, 'prebuilt.scip')
    writeFileSync(existingScip, VALID_SCIP_PROTOBUF)
    const jsonFile = join(f.root, 'graph.json')
    writeFileSync(jsonFile, '{"nodes":[]}')

    const { spawnFn, captures } = makeMockSpawn((_ctx, child) => child.emit('close', 0, null))
    const res = await prepareScipIndex(f.root, { existingScipPath: existingScip, spawnFn })
    expect(captures).toHaveLength(0)
    expect(res.source).toBe('existing')
    expect(res.binary).toBe('existing')
    expect(res.hash).toBe(sha256(VALID_SCIP_PROTOBUF))

    const direct = await runScipTypescript(f.root, { existingScipPath: existingScip, spawnFn })
    expect(captures).toHaveLength(0)
    expect(direct.indexPath).toBe(existingScip)

    expect(() => importExistingScipIndex(jsonFile)).toThrowError(/json/i)
    expect(validateScipProtobuf(jsonFile)).toMatchObject({ ok: false, code: 'scip_json_not_protobuf' })
  })

  it('giữ nguyên hash index.scip cũ và báo fallback Tree-sitter khi lỗi, hỏng protobuf, hủy hoặc thiếu binary', async () => {
    const f = makeFixture()
    const target = join(f.root, 'index.scip')
    writeFileSync(target, VALID_SCIP_PROTOBUF)
    const oldHash = sha256(VALID_SCIP_PROTOBUF)

    // 1. Lỗi exit != 0
    const failMock = makeMockSpawn(({ outPath }, child) => {
      writeFileSync(outPath, VALID_SCIP_PROTOBUF_ALT)
      child.stderr.emit('data', 'compiler crashed')
      child.emit('close', 2, null)
    })
    await expect(runScipTypescript(f.root, { binary: 'scip-typescript', spawnFn: failMock.spawnFn }))
      .rejects.toMatchObject({ code: 'scip_failed', fallback: true, fallbackParser: 'tree-sitter', previousHash: oldHash })
    expect(sha256(readFileSync(target))).toBe(oldHash)
    expect(failMock.captures[0].exitCode).toBe(2)

    // 2. Output tạm bị hỏng (không phải protobuf hợp lệ)
    const corruptMock = makeMockSpawn(({ outPath }, child) => {
      writeFileSync(outPath, '{"not":"protobuf"}')
      child.emit('close', 0, null)
    })
    await expect(runScipTypescript(f.root, { binary: 'scip-typescript', spawnFn: corruptMock.spawnFn }))
      .rejects.toMatchObject({ code: 'scip_json_not_protobuf', fallback: true, fallbackParser: 'tree-sitter', previousHash: oldHash })
    expect(sha256(readFileSync(target))).toBe(oldHash)

    // 3. Thiếu binary (spawn error ENOENT)
    const missingMock = makeMockSpawn((_ctx, child) => {
      child.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    })
    await expect(runScipTypescript(f.root, { binary: 'missing-scip-bin', spawnFn: missingMock.spawnFn }))
      .rejects.toMatchObject({ code: 'scip_spawn_failed', fallback: true, fallbackParser: 'tree-sitter', previousHash: oldHash })
    expect(sha256(readFileSync(target))).toBe(oldHash)

    // 4. Hủy qua AbortSignal
    const controller = new AbortController()
    const abortMock = makeMockSpawn((_ctx, child) => {
      controller.abort()
      queueMicrotask(() => child.emit('close', null, 'SIGTERM'))
    })
    await expect(runScipTypescript(f.root, { binary: 'scip-typescript', signal: controller.signal, spawnFn: abortMock.spawnFn }))
      .rejects.toMatchObject({ code: 'scip_aborted', fallback: true, fallbackParser: 'tree-sitter', previousHash: oldHash })
    expect(sha256(readFileSync(target))).toBe(oldHash)
    expect(readdirSync(f.root).filter((n) => n.startsWith('.index.scip.tmp-'))).toEqual([])
  })
})
