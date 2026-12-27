// Cập nhật trong app (Hướng A): parse latest-mac.yml, xác thực SHA-512, cài đè & khởi động lại trên cả Windows & macOS.
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { UpdateState } from '@nexgraph/contracts/update-types'

vi.mock('electron', () => ({ app: {}, dialog: {}, shell: {} }))

import {
  acceptsPrerelease,
  isValidSha512Base64,
  parseLatestYml,
  pickMacUpdate,
  pickMacUpdateFromYml,
  type GithubRelease
} from '../src/main/app/update/releases'
import {
  buildMacInstallScript,
  detectMacAppBundle,
  downloadAndVerifyMacDmg,
  type MacReadyInstall
} from '../src/main/app/update/mac-installer'
import { Updater, hasSignedUpdateConfig, updatesEnabled, type UpdateEnv } from '../src/main/app/update/updater'

const sha512Of = (buf: Buffer | string): string => createHash('sha512').update(buf).digest('base64')
const VALID_SHA512 = sha512Of('nexgraph-dmg-payload')

const release = (tag: string, patch: Partial<GithubRelease> = {}): GithubRelease => {
  const version = tag.replace(/^v/, '')
  return {
    tag_name: tag,
    html_url: `https://github.com/twotnguyen/nexgraph/releases/tag/${tag}`,
    draft: false,
    prerelease: version.includes('-'),
    assets: ['arm64', 'x64'].map((arch) => ({
      name: `NexGraph-${version}-macos-${arch}.dmg`,
      browser_download_url: `https://github.com/twotnguyen/nexgraph/releases/download/${tag}/NexGraph-${version}-macos-${arch}.dmg`,
      size: 872_000_000
    })),
    ...patch
  }
}

const makeLatestMacYml = (version: string, sha512 = VALID_SHA512, size = 872_394_823, arch = 'arm64'): string => [
  `version: ${version}`,
  'files:',
  `  - url: NexGraph-${version}-macos-${arch}.dmg`,
  `    sha512: ${sha512}`,
  `    size: ${size}`,
  `path: NexGraph-${version}-macos-${arch}.dmg`,
  `sha512: ${sha512}`,
  "releaseDate: '2026-12-27T12:00:00.000Z'"
].join('\n')

describe('parseLatestYml & pickMacUpdateFromYml', () => {
  it('phân tích đúng latest-mac.yml thật từ electron-builder kèm sha512 và size', () => {
    const parsed = parseLatestYml(makeLatestMacYml('1.2.0'))
    expect(parsed?.version).toBe('1.2.0')
    expect(parsed?.files).toEqual([{
      url: 'NexGraph-1.2.0-macos-arm64.dmg',
      sha512: VALID_SHA512,
      size: 872_394_823
    }])
    const picked = pickMacUpdateFromYml(parsed, '1.1.0', 'arm64')
    expect(picked).toEqual({
      version: '1.2.0',
      pageUrl: 'https://github.com/twotnguyen/nexgraph/releases/tag/v1.2.0',
      dmgUrl: 'https://github.com/twotnguyen/nexgraph/releases/download/v1.2.0/NexGraph-1.2.0-macos-arm64.dmg',
      dmgName: 'NexGraph-1.2.0-macos-arm64.dmg',
      sizeBytes: 872_394_823,
      sha512: VALID_SHA512
    })
  })

  it('từ chối sha512 sai độ dài và bỏ qua pre-release khi đang chạy bản chính thức', () => {
    expect(isValidSha512Base64('not-64-bytes')).toBe(false)
    expect(isValidSha512Base64(VALID_SHA512)).toBe(true)
    const badSha = parseLatestYml(makeLatestMacYml('1.2.0', 'YWJj'))
    expect(badSha?.files).toEqual([])
    expect(pickMacUpdateFromYml(badSha, '1.1.0', 'arm64')).toBeNull()

    const preYml = parseLatestYml(makeLatestMacYml('1.2.0-rc.1'))
    expect(pickMacUpdateFromYml(preYml, '1.1.0', 'arm64')).toBeNull()
    expect(pickMacUpdateFromYml(preYml, '1.1.0-rc.1', 'arm64')?.version).toBe('1.2.0-rc.1')
  })
})

describe('pickMacUpdate', () => {
  it('chọn bản mới nhất có DMG đúng kiến trúc kèm kích thước', () => {
    const update = pickMacUpdate([release('v0.1.2'), release('v0.2.0'), release('v0.1.9')], '0.1.2', 'arm64')
    expect(update).toEqual({
      version: '0.2.0',
      pageUrl: 'https://github.com/twotnguyen/nexgraph/releases/tag/v0.2.0',
      dmgUrl: 'https://github.com/twotnguyen/nexgraph/releases/download/v0.2.0/NexGraph-0.2.0-macos-arm64.dmg',
      dmgName: 'NexGraph-0.2.0-macos-arm64.dmg',
      sizeBytes: 872_000_000
    })
  })

  it('không có bản mới hơn thì trả null', () => {
    expect(pickMacUpdate([release('v0.2.0'), release('v0.1.0')], '0.2.0', 'arm64')).toBeNull()
  })

  it('bản thử nhận pre-release mới hơn; bản chính thức bỏ qua pre-release', () => {
    const list = [release('v0.2.0-alpha.2'), release('v0.1.2')]
    expect(pickMacUpdate(list, '0.2.0-alpha.1', 'arm64')?.version).toBe('0.2.0-alpha.2')
    expect(pickMacUpdate(list, '0.1.2', 'arm64')).toBeNull()
    expect(pickMacUpdate([release('v0.2.0')], '0.2.0-alpha.1', 'arm64')?.version).toBe('0.2.0')
  })

  it('bỏ bản nháp, tag không phải semver, thiếu DMG của kiến trúc, và URL không phải github.com', () => {
    const evil = release('v0.3.0', { assets: [{ name: 'NexGraph-0.3.0-macos-arm64.dmg', browser_download_url: 'https://evil.example/x.dmg' }] })
    const list = [release('v0.9.0', { draft: true }), release('nightly'), release('v0.4.0', { assets: [] }), evil, release('v0.2.0')]
    expect(pickMacUpdate(list, '0.1.0', 'arm64')?.version).toBe('0.2.0')
  })

  it('acceptsPrerelease theo phiên bản đang chạy', () => {
    expect(acceptsPrerelease('0.2.0-alpha.1')).toBe(true)
    expect(acceptsPrerelease('0.2.0')).toBe(false)
  })
})

describe('mac-installer: detectMacAppBundle, downloadAndVerifyMacDmg & script', () => {
  it('cho phép tự cài khi chạy từ /Applications/NexGraph.app ghi được; từ chối DMG, AppTranslocation, symlink, read-only', () => {
    const ok = detectMacAppBundle('/Applications/NexGraph.app/Contents/MacOS/NexGraph', {
      lstat: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
      accessWritable: () => true
    })
    expect(ok).toEqual({ bundlePath: '/Applications/NexGraph.app', canAutoInstall: true })

    expect(detectMacAppBundle('/private/var/folders/x/AppTranslocation/abc/d/NexGraph.app/Contents/MacOS/NexGraph').reason).toBe('app_translocation')
    expect(detectMacAppBundle('/Volumes/NexGraph 1.1.0/NexGraph.app/Contents/MacOS/NexGraph').reason).toBe('running_from_volume')
    expect(detectMacAppBundle('/Applications/NexGraph.app/Contents/MacOS/NexGraph', {
      lstat: () => ({ isSymbolicLink: () => true, isDirectory: () => false }),
      accessWritable: () => true
    }).reason).toBe('unsafe_bundle_path')
    expect(detectMacAppBundle('/Applications/NexGraph.app/Contents/MacOS/NexGraph', {
      lstat: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
      accessWritable: () => false
    }).reason).toBe('not_writable')
  })

  it('tải luồng DMG kèm redirect GitHub hợp lệ, báo tiến độ & xác thực SHA-512; sai SHA-512 thì xoá tệp dở (fail-closed)', async () => {
    const payload = Buffer.from('mock-mac-dmg-binary-contents-for-sha512-verification')
    const expected = sha512Of(payload)
    const dir = mkdtempSync(join(tmpdir(), 'ng-mac-dmg-'))
    const progressEvents: number[] = []
    let verified = false

    const fakeFetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url)
      if (s.includes('github.com/twotnguyen')) {
        return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/releases/dmg.bin' } })
      }
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(payload.subarray(0, 20))
          ctrl.enqueue(payload.subarray(20))
          ctrl.close()
        }
      })
      return new Response(stream, { status: 200, headers: { 'content-length': String(payload.length) } })
    }) as unknown as typeof fetch

    const res = await downloadAndVerifyMacDmg({
      dmgUrl: 'https://github.com/twotnguyen/nexgraph/releases/download/v1.2.0/NexGraph-1.2.0-macos-arm64.dmg',
      dmgName: 'NexGraph-1.2.0-macos-arm64.dmg',
      expectedSha512: expected,
      targetDir: dir,
      fetchFn: fakeFetch,
      onProgress: (p) => progressEvents.push(Math.round(p.percent)),
      onVerifying: () => { verified = true }
    })

    expect(res.sha512).toBe(expected)
    expect(res.bytes).toBe(payload.length)
    expect(readFileSync(res.dmgPath)).toEqual(payload)
    expect(verified).toBe(true)
    expect(progressEvents.at(-1)).toBe(100)

    // Sai SHA-512 phải thất bại và xoá sạch tệp .part
    const dirBad = mkdtempSync(join(tmpdir(), 'ng-mac-dmg-bad-'))
    await expect(downloadAndVerifyMacDmg({
      dmgUrl: 'https://github.com/twotnguyen/nexgraph/releases/download/v1.2.0/NexGraph-1.2.0-macos-arm64.dmg',
      dmgName: 'NexGraph-1.2.0-macos-arm64.dmg',
      expectedSha512: sha512Of('different-content'),
      targetDir: dirBad,
      fetchFn: fakeFetch
    })).rejects.toThrow(/SHA-512/)
    expect(existsSync(join(dirBad, 'NexGraph-1.2.0-macos-arm64.dmg'))).toBe(false)
    expect(existsSync(join(dirBad, 'NexGraph-1.2.0-macos-arm64.dmg.part'))).toBe(false)

    // Chặn redirect tới host ngoài GitHub
    const evilFetch = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'https://evil.example/payload.dmg' }
    })) as unknown as typeof fetch
    await expect(downloadAndVerifyMacDmg({
      dmgUrl: 'https://github.com/twotnguyen/nexgraph/releases/download/v1.2.0/NexGraph-1.2.0-macos-arm64.dmg',
      dmgName: 'NexGraph-1.2.0-macos-arm64.dmg',
      expectedSha512: expected,
      targetDir: dirBad,
      fetchFn: evilFetch
    })).rejects.toThrow(/ngoài GitHub/)
  })

  it('buildMacInstallScript dùng tham số vị trí, có backup, ditto, rollback và open -n khởi động lại', () => {
    const script = buildMacInstallScript()
    expect(script).toContain('PARENT_PID="$1"')
    expect(script).toContain('hdiutil attach "$DMG_PATH" -nobrowse -readonly -mountpoint "$MNT"')
    expect(script).toContain('mv "$TARGET_APP" "$BACKUP"')
    expect(script).toContain('ditto "$SRC_APP" "$TARGET_APP"')
    expect(script).toContain('mv "$BACKUP" "$TARGET_APP"')
    expect(script).toContain('open -n "$TARGET_APP"')
  })
})

describe('updatesEnabled', () => {
  const base = { platform: 'win32' as NodeJS.Platform, isPackaged: true, env: {} }
  it('chỉ bộ cài thật trên Windows/macOS, không khi smoke/E2E hoặc tắt bằng biến môi trường', () => {
    expect(updatesEnabled(base)).toBe(true)
    expect(updatesEnabled({ ...base, platform: 'darwin' })).toBe(true)
    expect(updatesEnabled({ ...base, platform: 'linux' })).toBe(false)
    expect(updatesEnabled({ ...base, isPackaged: false })).toBe(false)
    expect(updatesEnabled({ ...base, env: { NEXGRAPH_SMOKE: '1' } })).toBe(false)
    expect(updatesEnabled({ ...base, env: { NEXGRAPH_USER_DATA_DIR: '/tmp/x' } })).toBe(false)
    expect(updatesEnabled({ ...base, env: { NEXGRAPH_UPDATE_CHECK: '0' } })).toBe(false)
  })
})

/** electron-updater giả: đủ các hàm Updater dùng. */
class FakeAppUpdater extends EventEmitter {
  autoDownload = true
  autoInstallOnAppQuit = false
  allowPrerelease = false
  logger: unknown = console
  next: string | null = null
  sizeBytes = 849_659_805
  downloadFails = false
  checkForUpdates = vi.fn(async () => this.next
    ? { isUpdateAvailable: true, updateInfo: { version: this.next, files: [{ url: `NexGraph-${this.next}-windows-x64.exe`, size: this.sizeBytes }] } }
    : { isUpdateAvailable: false, updateInfo: { version: '1.1.0-rc.1', files: [] } })
  downloadUpdate = vi.fn(async () => {
    this.emit('download-progress', { percent: 50, transferred: 425_000_000, total: this.sizeBytes, bytesPerSecond: 15_000_000 })
    if (this.downloadFails) throw new Error('mất mạng')
    return ['x.exe']
  })
  quitAndInstall = vi.fn()
}

function makeEnv(patch: Partial<UpdateEnv> & { releases?: unknown; ymlText?: string | null } = {}) {
  const states: UpdateState[] = []
  const boxes: Array<{ message: string; buttons?: string[] }> = []
  const progress: number[] = []
  const spawnedMac: MacReadyInstall[] = []
  const fake = new FakeAppUpdater()
  const tmpUpdates = mkdtempSync(join(tmpdir(), 'ng-upd-test-'))
  mkdirSync(tmpUpdates, { recursive: true })

  const env: UpdateEnv = {
    platform: 'win32',
    arch: 'arm64',
    isPackaged: true,
    isSigned: false,
    version: '1.1.0-rc.1',
    env: {},
    getWindow: () => ({ setProgressBar: (value: number) => progress.push(value) }) as never,
    getLocale: () => 'vi',
    showMessageBox: vi.fn(async (_win, options) => {
      boxes.push({ message: options.message, buttons: options.buttons })
      return options.cancelId ?? 0
    }),
    openExternal: vi.fn(async () => {}),
    fetchJson: vi.fn(async () => patch.releases ?? []),
    fetchText: vi.fn(async () => patch.ymlText ?? null),
    loadWindowsUpdater: vi.fn(async () => fake as never),
    updatesDir: () => tmpUpdates,
    detectMacBundle: () => ({ bundlePath: '/Applications/NexGraph.app', canAutoInstall: true }),
    downloadMacDmg: vi.fn(async (opts) => {
      opts.onProgress?.({ percent: 60, transferredBytes: 500_000_000, totalBytes: 872_394_823, bytesPerSecond: 20_000_000 })
      opts.onVerifying?.()
      const dmgPath = join(opts.targetDir, opts.dmgName)
      mkdirSync(opts.targetDir, { recursive: true })
      writeFileSync(dmgPath, 'dmg')
      return { dmgPath, bytes: 872_394_823, sha512: opts.expectedSha512 }
    }),
    spawnMacInstall: vi.fn((ready) => { spawnedMac.push(ready) }),
    onStateChange: (s) => states.push(s),
    freeBytes: () => 10 * 1024 * 1024 * 1024,
    quit: vi.fn(),
    ...patch
  }
  return { env, fake, states, boxes, progress, spawnedMac, updater: new Updater(env) }
}

describe('hasSignedUpdateConfig [M-05]', () => {
  it('chỉ trả true khi app-update.yml khai báo publisherName không rỗng', () => {
    expect(hasSignedUpdateConfig(undefined)).toBe(false)
    const missing = mkdtempSync(join(tmpdir(), 'ng-upd-empty-'))
    expect(hasSignedUpdateConfig(missing)).toBe(false)

    const unsigned = mkdtempSync(join(tmpdir(), 'ng-upd-unsigned-'))
    writeFileSync(join(unsigned, 'app-update.yml'), 'provider: github\nowner: twotnguyen\nrepo: nexgraph\n')
    expect(hasSignedUpdateConfig(unsigned)).toBe(false)

    const emptyVal = mkdtempSync(join(tmpdir(), 'ng-upd-emptyval-'))
    writeFileSync(join(emptyVal, 'app-update.yml'), 'provider: github\npublisherName: []\n')
    expect(hasSignedUpdateConfig(emptyVal)).toBe(false)

    const signedInline = mkdtempSync(join(tmpdir(), 'ng-upd-signed1-'))
    writeFileSync(join(signedInline, 'app-update.yml'), 'provider: github\npublisherName: NexGraph Studio\n')
    expect(hasSignedUpdateConfig(signedInline)).toBe(true)

    const signedList = mkdtempSync(join(tmpdir(), 'ng-upd-signed2-'))
    writeFileSync(join(signedList, 'app-update.yml'), 'provider: github\npublisherName:\n  - CN=NexGraph\n')
    expect(hasSignedUpdateConfig(signedList)).toBe(true)
  })
})

describe('Updater — Windows (Hướng A: thông báo UI → xác nhận tải → khởi động lại cài đè)', () => {
  it('bản chưa ký giữ autoInstallOnAppQuit = false, nhưng cho phép tải & cài đè sau khi người dùng xác nhận', async () => {
    const { env, fake, states, progress, updater } = makeEnv({ isSigned: false })
    fake.next = '1.1.0-rc.2'

    // 1. Tự kiểm tra lúc mở app → phát trạng thái available kèm kích thước thật (không bật dialog OS chặn màn hình)
    const available = await updater.check(false)
    expect(available.phase).toBe('available')
    expect(available.availableVersion).toBe('1.1.0-rc.2')
    expect(available.sizeBytes).toBe(849_659_805)
    expect(available.canAutoInstall).toBe(true)
    expect(available.signed).toBe(false)
    expect(fake.autoDownload).toBe(false)
    expect(fake.autoInstallOnAppQuit).toBe(false)
    expect(env.showMessageBox).not.toHaveBeenCalled()

    // 2. Người dùng bấm "Cập nhật ngay" → tải nền có tiến độ % → chuyển sang ready
    const ready = await updater.download()
    expect(ready.phase).toBe('ready')
    expect(fake.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(progress).toEqual([0.5, -1])
    expect(states.some((s) => s.phase === 'downloading' && s.percent === 50)).toBe(true)

    // 3. Nếu người dùng chưa bấm Khởi động lại mà thoát bình thường → KHÔNG tự chạy quitAndInstall
    updater.quitOrInstall()
    expect(fake.quitAndInstall).not.toHaveBeenCalled()
    expect(env.quit).toHaveBeenCalledTimes(1)

    // 4. Người dùng bấm "Khởi động lại & cập nhật" → đi qua quit() chuẩn rồi before-quit gọi quitOrInstall()
    await updater.installAndRestart()
    expect(env.quit).toHaveBeenCalledTimes(2)
    updater.quitOrInstall()
    expect(fake.quitAndInstall).toHaveBeenCalledWith(true, true)
  })

  it('nếu người dùng chọn Ở lại ở hộp thoại tệp chưa lưu (cancelInstallOnQuit), huỷ lịch cài đè', async () => {
    const { fake, updater } = makeEnv({ isSigned: false })
    fake.next = '1.1.0-rc.2'
    await updater.check(false)
    await updater.download()
    await updater.installAndRestart()
    updater.cancelInstallOnQuit()
    updater.quitOrInstall()
    expect(fake.quitAndInstall).not.toHaveBeenCalled()
  })

  it('preflight dung lượng dùng đúng kích thước thật 850 MB (cần ~1.1 GB) và chặn tải khi ổ thiếu chỗ', async () => {
    const { fake, updater } = makeEnv({ freeBytes: () => 700 * 1024 * 1024 })
    fake.next = '1.1.0-rc.2'
    await updater.check(false)
    const after = await updater.download()
    expect(after.phase).toBe('error')
    expect(after.detail).toContain('MB')
    expect(fake.downloadUpdate).not.toHaveBeenCalled()
  })

  it('đã mới nhất & lỗi mạng: lượt khởi động im lặng, lượt thủ công phát trạng thái UI', async () => {
    const silent = makeEnv()
    await silent.updater.check(false)
    expect(silent.states).toHaveLength(0)

    const manual = makeEnv()
    const st = await manual.updater.check(true)
    expect(st.phase).toBe('up-to-date')
    expect(st.message).toContain('1.1.0-rc.1')

    const errEnv = makeEnv()
    errEnv.fake.checkForUpdates.mockRejectedValueOnce(new Error('offline'))
    const errSt = await errEnv.updater.check(true)
    expect(errSt.phase).toBe('error')
  })

  it('bản chạy từ mã nguồn: lượt thủ công báo unsupported, không gọi mạng', async () => {
    const { env, updater } = makeEnv({ isPackaged: false })
    const st = await updater.check(true)
    expect(st.phase).toBe('unsupported')
    expect(env.loadWindowsUpdater).not.toHaveBeenCalled()
  })
})

describe('Updater — macOS (Hướng A: latest-mac.yml SHA-512 → tải DMG → helper ditto + open -n)', () => {
  it('kênh ổn định đọc thẳng latest-mac.yml (không gọi REST API), tải & xác thực SHA-512 rồi chạy helper khi thoát', async () => {
    const { env, states, spawnedMac, updater } = makeEnv({
      platform: 'darwin',
      version: '1.0.0',
      ymlText: makeLatestMacYml('1.2.0')
    })

    const avail = await updater.check(false)
    expect(avail.phase).toBe('available')
    expect(avail.availableVersion).toBe('1.2.0')
    expect(avail.sizeBytes).toBe(872_394_823)
    expect(avail.canAutoInstall).toBe(true)
    expect(env.fetchJson).not.toHaveBeenCalled()

    const ready = await updater.download()
    expect(ready.phase).toBe('ready')
    expect(states.some((s) => s.phase === 'downloading')).toBe(true)
    expect(states.some((s) => s.phase === 'verifying')).toBe(true)

    await updater.installAndRestart()
    expect(env.quit).toHaveBeenCalledTimes(1)
    updater.quitOrInstall()
    expect(spawnedMac).toHaveLength(1)
    expect(spawnedMac[0]?.targetAppPath).toBe('/Applications/NexGraph.app')
    expect(spawnedMac[0]?.dmgPath).toContain('NexGraph-1.2.0-macos-arm64.dmg')
    expect(env.quit).toHaveBeenCalledTimes(2)
  })

  it('kênh pre-release lấy release mới từ API + tải latest-mac.yml để bổ sung SHA-512', async () => {
    const { env, updater } = makeEnv({
      platform: 'darwin',
      version: '1.1.0-rc.1',
      releases: [release('v1.1.0-rc.2')],
      ymlText: makeLatestMacYml('1.1.0-rc.2')
    })
    const avail = await updater.check(false)
    expect(avail.phase).toBe('available')
    expect(avail.availableVersion).toBe('1.1.0-rc.2')
    expect(avail.canAutoInstall).toBe(true)
    expect(env.fetchJson).toHaveBeenCalledTimes(1)
  })

  it('khi chạy từ DMG chỉ đọc / App Translocation: canAutoInstall = false, bấm tải mở thẳng URL DMG thủ công', async () => {
    const { env, updater } = makeEnv({
      platform: 'darwin',
      version: '1.0.0',
      ymlText: makeLatestMacYml('1.2.0'),
      detectMacBundle: () => ({ bundlePath: '/Volumes/NexGraph/NexGraph.app', canAutoInstall: false, reason: 'running_from_volume' })
    })
    const avail = await updater.check(false)
    expect(avail.phase).toBe('available')
    expect(avail.canAutoInstall).toBe(false)

    await updater.download()
    expect(env.openExternal).toHaveBeenCalledWith('https://github.com/twotnguyen/nexgraph/releases/download/v1.2.0/NexGraph-1.2.0-macos-arm64.dmg')
    expect(env.downloadMacDmg).not.toHaveBeenCalled()
  })

  it('lúc khởi động không bật cảnh báo ổ đĩa trước khi người dùng bấm Cập nhật', async () => {
    const { env, updater } = makeEnv({
      platform: 'darwin',
      version: '1.0.0',
      ymlText: makeLatestMacYml('1.2.0'),
      freeBytes: () => 500 * 1024 * 1024
    })
    const avail = await updater.check(false)
    expect(avail.phase).toBe('available')
    expect(env.showMessageBox).not.toHaveBeenCalled()

    const blocked = await updater.download()
    expect(blocked.phase).toBe('error')
    expect(blocked.detail).toContain('MB')
  })
})
