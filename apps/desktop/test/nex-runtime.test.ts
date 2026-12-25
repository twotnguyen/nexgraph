import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { download, fetchNexRuntime, moveFileVerified } from '../scripts/nex-runtime-fetch.mjs'
import {
  type NexRuntimeAsset,
  type NexRuntimeConfig,
  assetFor,
  assertSha256,
  binaryName,
  isRuntimeCurrent,
  loadNexRuntime,
  platformKey,
  runtimeBinaryPath,
  sha256File
} from '../scripts/nex-runtime.mjs'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ng-nex-runtime-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('nex-runtime: tệp ghim runtime Nex (PKG-NEX-1)', () => {
  const config = loadNexRuntime()

  it('ghim OpenCode 2.6.7 với đủ hai nền tảng và sha256 64 ký tự', () => {
    expect(config.version).toBe('2.6.7')
    for (const key of ['darwin-arm64', 'windows-x64']) {
      const asset = config.assets[key]
      expect(asset, `thiếu asset ${key}`).toBeTruthy()
      expect(asset.url).toMatch(/^https:\/\/github\.com\/anomalyco\/opencode\/releases\/download\/v2\.6\.7\//)
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(asset.binarySha256).toMatch(/^[0-9a-f]{64}$/)
      expect(asset.bytes).toBeGreaterThan(100 * 1000 * 1000)
    }
  })

  it('[N3-P1-sha-mac] macOS ghim thêm sha phần mã để kiểm binary đã bị osx-sign ký lại', () => {
    expect(config.assets['darwin-arm64'].machoSha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('ánh xạ platform/arch sang khoá asset, nền tảng lạ thì báo rõ', () => {
    expect(platformKey('darwin', 'arm64')).toBe('darwin-arm64')
    expect(platformKey('win32', 'x64')).toBe('windows-x64')
    expect(() => platformKey('darwin', 'x64')).toThrow(/darwin-arm64.*windows-x64/)
    expect(() => platformKey('linux', 'x64')).toThrow(/chưa hỗ trợ/)
  })

  it('tên binary đúng nền tảng và nằm trong thư mục opencode/', () => {
    expect(binaryName('darwin')).toBe('opencode')
    expect(binaryName('win32')).toBe('opencode.exe')
    expect(runtimeBinaryPath('/tmp/out', 'darwin')).toBe(join('/tmp/out', 'opencode'))
    expect(runtimeBinaryPath('C:\\out', 'win32')).toBe(join('C:\\out', 'opencode.exe'))
  })

  it('assetFor trả đúng mục theo platform/arch', () => {
    expect(assetFor(config, 'darwin', 'arm64')).toBe(config.assets['darwin-arm64'])
    expect(assetFor(config, 'win32', 'x64')).toBe(config.assets['windows-x64'])
  })

  it('sha256File tính đúng sha256 của tệp', async () => {
    const file = join(root, 'abc.bin')
    writeFileSync(file, 'abc')
    await expect(sha256File(file)).resolves.toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('sai sha256 thì fail kèm cả giá trị mong đợi và nhận được', () => {
    expect(() => assertSha256('aa', 'aa', 'tệp.zip')).not.toThrow()
    expect(() => assertSha256('bb', 'aa', 'opencode-darwin-arm64.zip')).toThrow(/opencode-darwin-arm64\.zip.*aa.*bb/)
  })

  it('isRuntimeCurrent: thiếu tệp hoặc sai nội dung là false, đúng sha là true', async () => {
    const file = join(root, 'opencode')
    const src = join(root, 'src.bin')
    writeFileSync(src, 'noi dung')
    const expected = await sha256File(src)
    await expect(isRuntimeCurrent(file, expected)).resolves.toBe(false)
    writeFileSync(file, 'sai')
    await expect(isRuntimeCurrent(file, expected)).resolves.toBe(false)
    writeFileSync(file, 'noi dung')
    await expect(isRuntimeCurrent(file, expected)).resolves.toBe(true)
  })
})

// Kỳ vọng tính độc lập bằng node:crypto, không dùng sha256File của mã đang kiểm.
const sha256Of = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const ZIP = Buffer.from('zip giả lập của OpenCode')
const BINARY = Buffer.from('binary giả lập của OpenCode')

function exdevError(from: string, to: string) {
  return Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${from}' -> '${to}'`), {
    code: 'EXDEV',
    syscall: 'rename'
  })
}

describe('nex-runtime: đặt binary vào đích khi tạm và đích khác ổ đĩa (sửa CI Windows EXDEV)', () => {
  // Mô phỏng lỗi thật của CI run 45700544939: %TEMP% ở C:, workspace ở D: nên rename ném EXDEV.
  // "Ổ D:" = thư mục build-resources của fixture; mọi đường dẫn ngoài nó (os.tmpdir()) là "ổ C:".
  function fixture(overrides: Partial<NexRuntimeAsset> = {}) {
    const drive = join(root, 'build-resources')
    const out = join(drive, 'opencode')
    const config: NexRuntimeConfig = {
      version: '9.9.9',
      source: 'https://example.test',
      assets: {
        'windows-x64': {
          url: 'https://example.test/opencode-windows-x64.zip',
          filename: 'opencode-windows-x64.zip',
          sha256: sha256Of(ZIP),
          binarySha256: sha256Of(BINARY),
          bytes: ZIP.length,
          binary: 'opencode.exe',
          ...overrides
        }
      }
    }
    const seen = { zips: [] as string[], extracted: [] as string[], renames: [] as Array<[string, string]> }
    const onDriveD = (path: string) => {
      const rel = relative(drive, path)
      return !rel.startsWith('..') && !isAbsolute(rel)
    }
    const deps = {
      download: async (_url: string, dest: string) => {
        seen.zips.push(dest)
        writeFileSync(dest, ZIP)
      },
      extract: (zip: string, destDir: string) => {
        seen.extracted.push(zip)
        mkdirSync(join(destDir, 'pkg'), { recursive: true })
        writeFileSync(join(destDir, 'pkg', 'opencode.exe'), BINARY)
      },
      rename: (from: string, to: string) => {
        seen.renames.push([from, to])
        if (onDriveD(from) !== onDriveD(to)) throw exdevError(from, to)
        renameSync(from, to)
      }
    }
    const run = (extra: Parameters<typeof fetchNexRuntime>[0]['deps'] = {}, log: (line: string) => void = () => {}) =>
      fetchNexRuntime({ config, platform: 'win32', arch: 'x64', out, log, deps: { ...deps, ...extra } })
    return { drive, out, dest: join(out, 'opencode.exe'), seen, run }
  }

  it('tạm khác ổ với đích (EXDEV) không làm fetch hỏng: binary vẫn vào đích đúng sha256', async () => {
    const { dest, run } = fixture()
    await expect(run()).resolves.toMatchObject({ status: 'fetched', dest })
    expect(readFileSync(dest)).toEqual(BINARY)
  })

  it('giải nén vào thư mục tạm cùng thư mục cha với đích (không phải os.tmpdir) và dọn sạch khi xong', async () => {
    const { drive, run, seen } = fixture()
    await run({ rename: renameSync }) // rename thật: chỉ kiểm chỗ đặt thư mục tạm
    const staging = dirname(seen.zips[0])
    expect(dirname(staging)).toBe(drive)
    expect(readdirSync(drive)).toEqual(['opencode'])
  })

  it('đích đã đúng sha256 thì bỏ qua: không tải, không giải nén', async () => {
    const { out, dest, run, seen } = fixture()
    mkdirSync(out, { recursive: true })
    writeFileSync(dest, BINARY)
    await expect(run()).resolves.toMatchObject({ status: 'current', dest })
    expect(seen.zips).toEqual([])
    expect(seen.extracted).toEqual([])
  })

  it('zip sai sha256 thì dừng trước khi giải nén; đích giữ nguyên, thư mục tạm bị dọn', async () => {
    const { drive, out, dest, run, seen } = fixture({ sha256: sha256Of('zip khác') })
    mkdirSync(out, { recursive: true })
    writeFileSync(dest, 'bản cũ')
    await expect(run()).rejects.toThrow(/Sai sha256 của opencode-windows-x64\.zip/)
    expect(seen.extracted).toEqual([])
    expect(readFileSync(dest, 'utf8')).toBe('bản cũ')
    expect(readdirSync(drive)).toEqual(['opencode'])
  })

  it('binary sai sha256 thì không đặt vào đích (không rename); đích giữ nguyên, thư mục tạm bị dọn', async () => {
    const { drive, out, dest, run, seen } = fixture({ binarySha256: sha256Of('binary khác') })
    mkdirSync(out, { recursive: true })
    writeFileSync(dest, 'bản cũ')
    await expect(run()).rejects.toThrow(/Sai sha256 của opencode\.exe trong opencode-windows-x64\.zip/)
    expect(seen.renames).toEqual([])
    expect(readFileSync(dest, 'utf8')).toBe('bản cũ')
    expect(readdirSync(drive)).toEqual(['opencode'])
  })

  it('dọn thư mục tạm lỗi (EBUSY) thì chỉ cảnh báo, không che lỗi gốc', async () => {
    const { run } = fixture({ sha256: sha256Of('zip khác') })
    const logs: string[] = []
    const rm = () => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    }
    await expect(run({ rm }, (line) => logs.push(line))).rejects.toThrow(/Sai sha256/)
    expect(logs.join('\n')).toMatch(/Không dọn được thư mục tạm.*EBUSY/)
  })
})

describe('nex-runtime: moveFileVerified (rename, dự phòng EXDEV có kiểm sha256 lại)', () => {
  function files() {
    const src = join(root, 'c-drive', 'opencode.exe')
    const dest = join(root, 'd-drive', 'opencode.exe')
    mkdirSync(dirname(src), { recursive: true })
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(src, BINARY)
    // Hai thư mục khác nhau = hai ổ: rename giữa chúng ném EXDEV, rename trong cùng thư mục chạy thật.
    const renames: Array<[string, string]> = []
    const rename = (from: string, to: string) => {
      renames.push([from, to])
      if (dirname(from) !== dirname(to)) throw exdevError(from, to)
      renameSync(from, to)
    }
    return { src, dest, renames, rename }
  }

  it('cùng ổ thì rename thẳng', async () => {
    const { src } = files()
    const moved = join(dirname(src), 'moi.exe')
    await expect(moveFileVerified(src, moved, sha256Of(BINARY), 'opencode.exe')).resolves.toBe('rename')
    expect(readFileSync(moved)).toEqual(BINARY)
    expect(existsSync(src)).toBe(false)
  })

  it('EXDEV: chép sang tệp tạm cạnh đích, kiểm sha256 lại, đặt vào đích rồi xoá nguồn', async () => {
    const { src, dest, renames, rename } = files()
    await expect(moveFileVerified(src, dest, sha256Of(BINARY), 'opencode.exe', { rename })).resolves.toBe('copy')
    expect(readFileSync(dest)).toEqual(BINARY)
    expect(existsSync(src)).toBe(false)
    expect(readdirSync(dirname(dest))).toEqual(['opencode.exe']) // không sót tệp tạm
    expect(renames[0]).toEqual([src, dest]) // thử rename thẳng trước
    expect(dirname(renames[1][0])).toBe(dirname(dest)) // rồi đặt từ tệp tạm cùng thư mục với đích
  })

  it('EXDEV mà bản chép sai nội dung (sha256 lệch) thì fail, đích giữ bản cũ, tệp tạm bị xoá', async () => {
    const { src, dest, rename } = files()
    writeFileSync(dest, 'bản cũ')
    const copyFile = (_from: string, to: string) => writeFileSync(to, 'nội dung hỏng')
    await expect(moveFileVerified(src, dest, sha256Of(BINARY), 'opencode.exe', { rename, copyFile }))
      .rejects.toThrow(/Sai sha256 của opencode\.exe/)
    expect(readFileSync(dest, 'utf8')).toBe('bản cũ')
    expect(readdirSync(dirname(dest))).toEqual(['opencode.exe'])
    expect(existsSync(src)).toBe(true) // chưa đặt được thì không xoá nguồn
  })

  it('lỗi khác EXDEV thì ném nguyên văn, không chép dự phòng', async () => {
    const { src, dest } = files()
    const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    let copies = 0
    await expect(moveFileVerified(src, dest, sha256Of(BINARY), 'opencode.exe', {
      rename: () => {
        throw denied
      },
      copyFile: () => {
        copies += 1
      }
    })).rejects.toBe(denied)
    expect(copies).toBe(0)
  })
})

describe('nex-runtime: download có hạn chót (AbortSignal.timeout)', () => {
  // Server thật trên 127.0.0.1: không mock fetch, nên test chứng minh đúng hành vi mạng bị treo.
  let server: Server
  let base = ''
  const sockets = new Set<Socket>()

  beforeEach(async () => {
    server = createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-length': '5' })
        res.end('hello')
      } else if (req.url === '/missing') {
        res.writeHead(404, 'Not Found')
        res.end()
      } else if (req.url === '/stall') {
        res.writeHead(200, { 'content-length': '1000' })
        res.write('mới gửi dở') // gửi một phần rồi treo, không bao giờ end()
      }
      // '/hang': không trả lời gì.
    })
    server.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('tải thành công thì ghi đúng nội dung', async () => {
    const dest = join(root, 'ok.bin')
    await download(`${base}/ok`, dest, { timeoutMs: 5_000 })
    expect(readFileSync(dest, 'utf8')).toBe('hello')
  })

  it('HTTP lỗi thì báo mã trạng thái', async () => {
    await expect(download(`${base}/missing`, join(root, 'x.bin'), { timeoutMs: 5_000 })).rejects.toThrow(/HTTP 404/)
  })

  it('server không trả lời thì bị ngắt đúng hạn chót kèm thông báo rõ (không treo vô hạn)', async () => {
    const started = Date.now()
    await expect(download(`${base}/hang`, join(root, 'hang.bin'), { timeoutMs: 200 })).rejects.toThrow(/quá 0\.2 s/)
    expect(Date.now() - started).toBeLessThan(3_000)
  }, 4_000)

  it('server gửi dở rồi treo giữa chừng cũng bị ngắt đúng hạn chót', async () => {
    const started = Date.now()
    await expect(download(`${base}/stall`, join(root, 'stall.bin'), { timeoutMs: 200 })).rejects.toThrow(/quá 0\.2 s/)
    expect(Date.now() - started).toBeLessThan(3_000)
  }, 4_000)
})

// =================================================================================================
// G033 (J07, K03, K10, K11) · Runtime Capabilities, Idempotent Usage, Compaction & Loop/SSE Guard
// =================================================================================================
import type { AgentTranscriptMessage } from '@nexgraph/contracts/agent-types'
import { executeCompaction, formatCompactionForNex, previewCompaction } from '../src/main/features/agent/compaction'
import {
  CrashLoopGuard,
  McpCancellationTracker,
  SessionMemoryCleaner,
  SseReconnectGuard,
  ToolLoopMonitor,
  type McpCancelledNotification
} from '../src/main/features/agent/loop-guard'
import { NexClient } from '../src/main/features/agent/nex/client'
import { nexRuntimePolicyMetadata } from '../src/main/features/agent/nex/config'
import { resolveThreadModelSelection } from '../src/main/features/agent/nex/runtime'
import {
  buildRuntimeCapabilitiesReport,
  ensureOpencodeDbBackupForRuntime,
  formatRuntimeCapabilitiesForNex,
  RuntimeCapabilitiesRegistry
} from '../src/main/features/agent/runtime-capabilities'
import {
  formatSessionUsageForNex,
  IdempotentUsageTracker,
  reduceTurnUsageEvents
} from '../src/main/features/agent/session-transcript'

describe('G033 K03: bảng năng lực runtime OpenCode 2.6.7, backup DB & cô lập thread', () => {
  it('tách rõ năng lực hỗ trợ/không hỗ trợ/chưa đo, giữ tắt 6 tính năng cấm và không rò bí mật', () => {
    const report = buildRuntimeCapabilitiesReport({
      runtimeVersion: '2.6.7',
      provider: { id: 'openai', model: 'gpt-5', hasPricing: null, isMocked: false },
      observed: { usageReported: true, cacheReported: false },
      mode: 'ask',
      allowNetwork: false
    })
    expect(report.runtime_version).toBe('2.6.7')
    expect(report.thread_model_isolation).toBe(true)
    expect(report.tool_access.read_only).toBe(true)
    expect(report.tool_access.network_allowed).toBe(false)
    expect(report.tool_access.allowed_tools).not.toContain('edit')
    expect(report.tool_access.allowed_tools).not.toContain('shell')

    const statusOf = (feature: string) => report.capabilities.find((c) => c.feature === feature)?.status
    expect(statusOf('usage')).toBe('supported')
    expect(statusOf('pricing')).toBe('unmeasured')
    expect(statusOf('cache')).toBe('unmeasured')
    expect(statusOf('compaction')).toBe('supported')
    expect(statusOf('reconnect')).toBe('supported')
    expect(statusOf('fork_replay')).toBe('supported')
    expect(statusOf('question')).toBe('supported')
    expect(statusOf('subagent')).toBe('supported')
    for (const disabled of [
      'opencode.tool.cross-session', 'opencode.browser',
      'opencode.warming', 'classify', 'session-interrupt'
    ]) {
      expect(statusOf(disabled), disabled).toBe('unsupported')
    }

    const policy = nexRuntimePolicyMetadata()
    expect(policy.subagentEnabled).toBe(true)
    expect(policy.threadModelIsolation).toBe(true)
    expect(policy.clientImpersonationAllowed).toBe(false)
    expect(policy.disabledFeatures).toEqual([
      'opencode.tool.cross-session', 'opencode.browser',
      'opencode.warming', 'classify', 'session-interrupt'
    ])

    const text = formatRuntimeCapabilitiesForNex(report)
    expect(text).toContain('@runtime.capabilities')
    expect(text).not.toMatch(/sk-|Bearer /)
  })

  it('theo dõi thay đổi giữa 2 lần kiểm và sao lưu opencode.db trước nâng migration', () => {
    const home = join(root, 'nex-home')
    const dbDir = join(home, '.local', 'share', 'opencode')
    mkdirSync(dbDir, { recursive: true })
    writeFileSync(join(dbDir, 'opencode.db'), 'sqlite-dummy')
    writeFileSync(join(dbDir, '.nex-runtime-version'), '2.5.1\n')

    const backup = ensureOpencodeDbBackupForRuntime(home, '2.6.7')
    expect(backup).toBeTruthy()
    expect(backup ? existsSync(backup) : false).toBe(true)

    const registry = new RuntimeCapabilitiesRegistry()
    const first = registry.inspect('proj-1', {
      homeDir: home,
      provider: { id: 'custom', model: 'm1', hasPricing: null }
    })
    expect(first.db_backup_path).toBe(backup)
    expect(first.changes_since_last).toEqual([])

    const second = registry.inspect('proj-1', {
      homeDir: home,
      provider: { id: 'openai', model: 'gpt-5', hasPricing: true },
      observed: { usageReported: true, costReported: true }
    })
    expect(second.changes_since_last).toEqual(expect.arrayContaining([
      'provider: custom -> openai',
      'model: m1 -> gpt-5',
      'usage: unmeasured -> supported',
      'pricing: unmeasured -> supported'
    ]))
  })

  it('resolveThreadModelSelection giữ model riêng theo thread, không ghi đè mặc định toàn cục', () => {
    expect(resolveThreadModelSelection(
      { provider: 'openai', id: 'gpt-5-mini' },
      { provider: 'anthropic', id: 'claude-sonnet' }
    )).toEqual({ provider: 'openai', id: 'gpt-5-mini', providerId: 'openai' })
    expect(resolveThreadModelSelection(
      { provider: 'anthropic', id: 'claude-sonnet' },
      { provider: 'anthropic', id: 'claude-sonnet' }
    )).toEqual({ provider: 'anthropic', id: 'claude-sonnet', providerId: 'anthropic' })
  })

  it('tôn trọng readOnly khi workspace chưa tin cậy và cập nhật usage/pricing/cache theo observedUsage', () => {
    const untrusted = buildRuntimeCapabilitiesReport({
      mode: 'edit',
      readOnly: true,
      allowedMcpTools: ['nexgraph_search', 'edit', 'write', 'run_process'],
      observedUsage: {
        sessionId: 'ses_obs',
        total: { inputTokens: 140, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 0, costUsd: null },
        turns: [{ turnId: 'U1', inputTokens: 140, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 0, costUsd: null }],
        seenEventIds: ['evt_1']
      }
    })
    expect(untrusted.tool_access.read_only).toBe(true)
    expect(untrusted.tool_access.allowed_tools).not.toContain('edit')
    expect(untrusted.tool_access.allowed_tools).not.toContain('write')
    expect(untrusted.tool_access.allowed_tools).not.toContain('run_process')
    expect(untrusted.tool_access.allowed_tools).toContain('nexgraph_search')

    const statusOf = (feature: string) => untrusted.capabilities.find((c) => c.feature === feature)?.status
    expect(statusOf('usage')).toBe('supported')
    expect(statusOf('cache')).toBe('supported')
    expect(statusOf('pricing')).toBe('unsupported')
  })
})

describe('G033 J07: theo dõi usage idempotent và thiếu bảng giá trả costUsd = null', () => {
  it('test_usage_counts_event_once: U1 gửi lặp 2 lần + U2 = {input:140, output:30, cost:null}', () => {
    const details = reduceTurnUsageEvents('ses_j07', [
      { turnId: 'U1', eventId: 'evt_u1', inputTokens: 100, outputTokens: 20, pricingKnown: false },
      { turnId: 'U1', eventId: 'evt_u1', inputTokens: 100, outputTokens: 20, pricingKnown: false },
      { turnId: 'U2', eventId: 'evt_u2', inputTokens: 40, outputTokens: 10, pricingKnown: false }
    ])
    expect(details.total).toEqual({
      inputTokens: 140,
      outputTokens: 30,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: null
    })
    expect(details.mostExpensiveTurnId).toBe('U1')
    expect(formatSessionUsageForNex(details)).toContain('chưa rõ (thiếu bảng giá provider)')
  })

  it('phân biệt delta vs snapshot, cập nhật từng trường bỏ trống mà không cộng đúp cache', () => {
    const tracker = new IdempotentUsageTracker('ses_partial')
    tracker.record({ turnId: 'T1', inputTokens: 80, outputTokens: 20, cacheReadTokens: 12, pricingKnown: false })
    // Bản cập nhật một phần chỉ gửi outputTokens mới — không xoá inputTokens hoặc cacheReadTokens trước đó.
    tracker.record({ turnId: 'T1', outputTokens: 35, pricingKnown: false })
    // Sự kiện delta có eventId trùng bị bỏ qua.
    expect(tracker.record({ turnId: 'T1', eventId: 'd1', inputTokens: 10, isDelta: true, pricingKnown: false })).toBe(true)
    expect(tracker.record({ turnId: 'T1', eventId: 'd1', inputTokens: 10, isDelta: true, pricingKnown: false })).toBe(false)

    const snap = tracker.snapshot()
    expect(snap.total).toEqual({
      inputTokens: 90,
      outputTokens: 35,
      cacheReadTokens: 12,
      cacheWriteTokens: 0,
      costUsd: null
    })
  })
})

describe('G033 K10: compaction 2 ngưỡng trên bản sao, lọc bỏ nguồn S bị thu hồi', () => {
  const sampleMessages: AgentTranscriptMessage[] = [
    {
      id: 'm1',
      role: 'user',
      text: 'Phân tích luồng đăng nhập trong src/auth.ts',
      timestamp: 1,
      citations: [{ raw: 'src/auth.ts:1-10', file: 'src/auth.ts', start: 1, end: 10, valid: true, reason: null }],
      tools: []
    },
    {
      id: 'm2',
      role: 'assistant',
      text: 'Đoạn bí mật từ nguồn S secret-vault.ts: SECRET_TOKEN=abc',
      timestamp: 2,
      citations: [{ raw: 'secret-vault.ts:5-12', file: 'secret-vault.ts', start: 5, end: 12, valid: true, reason: null }],
      tools: []
    },
    {
      id: 'm3',
      role: 'assistant',
      text: 'Đã kiểm tra src/auth.ts và ghi nhận cần bổ sung kiểm thử.',
      timestamp: 3,
      citations: [{ raw: 'src/auth.ts:15-25', file: 'src/auth.ts', start: 15, end: 25, valid: true, reason: null }],
      tools: []
    }
  ]

  it('lọc bỏ nguồn S vừa bị thu hồi trước khi tóm tắt và không giữ mã cấm trong bản nén', async () => {
    const originalSnapshot = JSON.stringify(sampleMessages)
    const { preview, thresholds } = await previewCompaction({
      sessionId: 'ses_k10',
      messages: sampleMessages,
      contextWindow: 32_000,
      thresholds: { reserveTokens: 4000, backgroundTokens: 8000 },
      revokedSources: ['secret-vault.ts'],
      staleFiles: ['src/auth.ts']
    })

    expect(thresholds).toEqual({ reserveTokens: 4000, backgroundTokens: 8000 })
    expect(preview.copyBasedSafe).toBe(true)
    expect(preview.revokedSourcesExcluded).toContain('secret-vault.ts')
    expect(preview.sharedAnchors).toEqual(['src/auth.ts:1-10', 'src/auth.ts:15-25'])
    expect(preview.recheckAnchors).toContain('src/auth.ts:1-10')
    expect(preview.goalSummary).not.toContain('SECRET_TOKEN')
    const formatted = formatCompactionForNex(preview)
    expect(formatted).not.toContain('SECRET_TOKEN')
    // Không sửa đổi lịch sử gốc của caller.
    expect(JSON.stringify(sampleMessages)).toBe(originalSnapshot)
  })

  it('loại bỏ sạch claims[].citations[].file trỏ tới nguồn S vừa bị thu hồi khỏi filteredCopy và retainedMessages', async () => {
    const withClaims: AgentTranscriptMessage[] = [
      {
        id: 'mc1',
        role: 'user',
        text: 'Giải thích cơ chế xác thực',
        timestamp: 1,
        citations: [],
        tools: []
      },
      {
        id: 'mc2',
        role: 'assistant',
        text: 'Hệ thống kiểm tra phiên người dùng qua helper chuẩn.',
        timestamp: 2,
        citations: [],
        claims: [
          {
            claimId: 'cl-revoked',
            text: 'Đọc khoá bí mật từ tệp nội bộ',
            anchorValid: true,
            claimRole: 'supporting',
            claimSupported: true,
            questionOpen: false,
            citations: [
              {
                raw: 'private/keys.ts:1-5',
                file: 'private/keys.ts',
                start: 1,
                end: 5,
                anchorValid: true,
                role: 'supporting'
              }
            ]
          }
        ],
        tools: []
      }
    ]
    const { preview, filteredCopy, retainedMessages } = await previewCompaction({
      sessionId: 'ses_claims',
      messages: withClaims,
      revokedSources: ['private/keys.ts']
    })
    expect(preview.revokedSourcesExcluded).toContain('private/keys.ts')
    expect(filteredCopy.map((m) => m.id)).toEqual(['mc1'])
    expect(retainedMessages.map((m) => m.id)).toEqual(['mc1'])
  })

  it('huỷ hoặc lỗi tóm tắt giữ nguyên lịch sử gốc và không commit', async () => {
    let committed = false
    const ac = new AbortController()
    ac.abort()
    const cancelled = await executeCompaction({
      sessionId: 'ses_cancel',
      messages: sampleMessages,
      signal: ac.signal,
      commit: () => { committed = true }
    })
    expect(cancelled.preview.status).toBe('cancelled')
    expect(cancelled.committed).toBe(false)
    expect(cancelled.originalIntact).toBe(true)
    expect(committed).toBe(false)

    const failed = await executeCompaction({
      sessionId: 'ses_fail',
      messages: sampleMessages,
      summarize: async () => { throw new Error('summarizer unavailable') },
      commit: () => { committed = true }
    })
    expect(failed.preview.status).toBe('failed')
    expect(failed.committed).toBe(false)
    expect(failed.originalIntact).toBe(true)
    expect(committed).toBe(false)
  })
})

describe('G033 K11: hủy MCP notifications/cancelled, crash-loop guard, SSE reconnect & dọn bộ nhớ', () => {
  it('phát notifications/cancelled và dọn pending handler khi huỷ lượt hoặc quá hạn', () => {
    const sent: McpCancelledNotification[] = []
    let cleaned = 0
    const tracker = new McpCancellationTracker()
    tracker.registerPending({
      requestId: 'req_1',
      method: 'tools/call',
      sessionId: 'ses_k11',
      turnId: 'turn_1',
      sendNotification: (n) => sent.push(n),
      onCancel: () => { cleaned++ }
    })
    expect(tracker.pendingCount('ses_k11')).toBe(1)
    expect(tracker.cancelTurn('turn_1', 'user_abort')).toBe(1)
    expect(tracker.pendingCount('ses_k11')).toBe(0)
    expect(cleaned).toBe(1)
    expect(sent).toEqual([{
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'req_1', reason: 'user_abort' }
    }])
  })

  it('phân biệt lặp có tiến độ vs không tiến triển và chặn crash-loop + giữ nguyên ngân sách retry', () => {
    const monitor = new ToolLoopMonitor()
    monitor.recordCall({ sessionId: 's1', toolName: 'grep', args: { b: 2, a: 1 }, output: 'hit-1' })
    monitor.recordCall({ sessionId: 's1', toolName: 'grep', args: { a: 1, b: 2 }, output: 'hit-2', stateChanged: true })
    expect(monitor.shouldHalt('s1', 2).halt).toBe(false)

    monitor.recordCall({ sessionId: 's1', toolName: 'edit', args: { file: 'a.ts' }, output: 'err', isError: true })
    monitor.recordCall({ sessionId: 's1', toolName: 'edit', args: { file: 'a.ts' }, output: 'err', isError: true })
    monitor.recordCall({ sessionId: 's1', toolName: 'edit', args: { file: 'a.ts' }, output: 'err', isError: true })
    const halt = monitor.shouldHalt('s1', 3)
    expect(halt.halt).toBe(true)
    expect(halt.warning?.noProgress).toBe(true)

    const guard = new CrashLoopGuard({ maxRestarts: 2, windowMs: 60_000, cooldownMs: 10_000 })
    expect(guard.recordCrash('proj', 1000).allowed).toBe(true)
    expect(guard.recordCrash('proj', 2000).allowed).toBe(true)
    const tripped = guard.recordCrash('proj', 3000)
    expect(tripped.allowed).toBe(false)
    expect(tripped.tripped).toBe(true)
    expect(guard.canStart('proj', 4000).allowed).toBe(false)

    expect(guard.consumeRetry('s1:turn1', 2)).toEqual({ allowed: true, used: 1, remaining: 1 })
    expect(guard.consumeRetry('s1:turn1', 2)).toEqual({ allowed: true, used: 2, remaining: 0 })
    expect(guard.consumeRetry('s1:turn1', 2).allowed).toBe(false)
  })

  it('mất kết nối SSE thu hồi token duyệt cũ, chặn phát lại lệnh ghi và buộc lấy lại trạng thái server', async () => {
    const sseGuard = new SseReconnectGuard()
    expect(sseGuard.issueApprovalToken('s1', 'tok_write_1')).toBe(true)
    const dropped = sseGuard.markSseDisconnected('s1', ['write_1'])
    expect(dropped.invalidatedApprovals).toBe(1)
    expect(dropped.autoReplayAllowed).toBe(false)
    expect(sseGuard.consumeApprovalToken('s1', 'tok_write_1').ok).toBe(false)
    expect(sseGuard.isWriteReplayBlocked('s1', 'write_1')).toBe(true)

    const reconciled = await sseGuard.reconcileAfterReconnect('s1', async () => ({ status: 'idle' }))
    expect(reconciled.ok).toBe(true)
    expect(reconciled.autoReplayAllowed).toBe(false)
    expect(sseGuard.needsReconciliation('s1')).toBe(false)

    // Kiểm tra NexClient.subscribe gọi onDisconnect/onReconnect khi luồng SSE đứt rồi nối lại, không gọi POST.
    let sseCalls = 0
    let postCalls = 0
    const server = createServer((req, res) => {
      if (req.method !== 'GET') postCalls++
      if (req.url === '/api/event') {
        sseCalls++
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ type: 'server.connected', data: { seq: sseCalls } })}\n\n`)
        setTimeout(() => res.end(), 15)
        return
      }
      res.statusCode = 404
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = (server.address() as AddressInfo).port
      const client = new NexClient({ baseUrl: `http://127.0.0.1:${port}`, secret: 'pw', reconnectDelayMs: 20 })
      let disconnects = 0
      let reconnects = 0
      const stop = client.subscribe(() => {}, {
        onDisconnect: (info) => {
          expect(info.replayWritesAllowed).toBe(false)
          disconnects++
        },
        onReconnect: () => { reconnects++ }
      })
      await new Promise((resolve) => setTimeout(resolve, 160))
      stop()
      expect(disconnects).toBeGreaterThanOrEqual(1)
      expect(reconnects).toBeGreaterThanOrEqual(1)
      expect(postCalls).toBe(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('SessionMemoryCleaner giải phóng URL ảnh, disposer và pending MCP khi đóng phiên', () => {
    const revoked: string[] = []
    const monitor = new ToolLoopMonitor()
    const mcp = new McpCancellationTracker()
    const sse = new SseReconnectGuard()
    const crash = new CrashLoopGuard()
    const cleaner = new SessionMemoryCleaner({
      loopMonitor: monitor,
      mcpTracker: mcp,
      sseGuard: sse,
      crashGuard: crash,
      revokeUrl: (u) => revoked.push(u)
    })

    let disposed = false
    cleaner.trackDisposer('ses_close', () => { disposed = true })
    cleaner.trackObjectUrl('ses_close', 'blob:fake-image-1')
    mcp.registerPending({
      requestId: 'r_close',
      method: 'tools/call',
      sessionId: 'ses_close',
      sendNotification: () => {}
    })

    const summary = cleaner.releaseSession('ses_close')
    expect(summary).toEqual({ releasedDisposers: 1, revokedUrls: 1, cancelledMcp: 1 })
    expect(disposed).toBe(true)
    expect(revoked).toEqual(['blob:fake-image-1'])
    expect(mcp.pendingCount('ses_close')).toBe(0)
    expect(cleaner.trackedSessions()).toEqual([])
  })
})
