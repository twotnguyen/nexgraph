import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveScipBinary, runScipTypescript } from '../src/main/features/tools/scip'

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
  fs.writeFileSync(path.join(process.cwd(), 'index.scip'), 'scip-bytes')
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

  it('env NEXGRAPH_SCIP_BIN thắng PATH', () => {
    expect(resolveScipBinary({ env: { NEXGRAPH_SCIP_BIN: '/y/env-scip', PATH: '/z' } }))
      .toEqual({ command: '/y/env-scip', argsPrefix: [] })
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

  it('không có gì thì rơi về npx tải theo yêu cầu', () => {
    expect(resolveScipBinary({ env: { PATH: '/khong-ton-tai-nexgraph-test' } }))
      .toEqual({ command: 'npx', argsPrefix: ['--yes', '@sourcegraph/scip-typescript'] })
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

  it('chạy thành công: indexPath đúng, argv có --no-global-caches, cwd là gốc dự án, heap qua NODE_OPTIONS', async () => {
    const f = makeFixture()
    const result = await runScipTypescript(f.root, { binary: f.fake, env: fakeEnv(f, 'ok') })
    expect(result.indexPath).toBe(join(f.root, 'index.scip'))
    expect(result.binary).toBe(f.fake)
    expect(readFileSync(result.indexPath, 'utf8')).toBe('scip-bytes')
    const record = readRecord(f)
    expect(record.argv).toContain('--no-global-caches')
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
