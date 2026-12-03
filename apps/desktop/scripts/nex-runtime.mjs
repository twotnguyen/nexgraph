// Runtime Nex (OpenCode) đóng kèm bộ cài: đọc tệp ghim, kiểm sha256, kiểm binary trong gói.
// Phần thuần (không mạng) ở đây để test được; việc tải/giải nén nằm ở fetch-nex-runtime.mjs.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, copyFileSync, createReadStream, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resourcesDir } from './license-files.mjs'

export const NEX_RUNTIME_CONFIG = fileURLToPath(new URL('../nex-runtime.json', import.meta.url))
export const NEX_RUNTIME_SUPPORTED = ['darwin-arm64', 'windows-x64']

/** Đọc tệp ghim; mọi script khác dùng chung để version/sha chỉ có một nguồn. */
export function loadNexRuntime(file = NEX_RUNTIME_CONFIG) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** Khoá asset theo platform/arch; chỉ hỗ trợ mac arm64 và win x64 (brief N3-P1). */
export function platformKey(platform = process.platform, arch = process.arch) {
  const key = platform === 'win32' ? `windows-${arch}` : `${platform}-${arch}`
  if (!NEX_RUNTIME_SUPPORTED.includes(key)) {
    throw new Error(`Nền tảng ${platform}/${arch} chưa hỗ trợ runtime Nex; chỉ có ${NEX_RUNTIME_SUPPORTED.join(', ')}.`)
  }
  return key
}

/** Đổi khoá asset ('windows-x64') về tên nền tảng Node ('win32'). */
export function platformOs(key) {
  const os = key.split('-')[0]
  return os === 'windows' ? 'win32' : os
}

export function binaryName(platform = process.platform) {
  return platform === 'win32' ? 'opencode.exe' : 'opencode'
}

/** Đường dẫn binary trong thư mục đích của fetch (build-resources/opencode/). */
export function runtimeBinaryPath(dir, platform = process.platform) {
  return join(dir, binaryName(platform))
}

export function assetFor(config = loadNexRuntime(), platform = process.platform, arch = process.arch) {
  const key = platformKey(platform, arch)
  const asset = config.assets[key]
  if (!asset) throw new Error(`Tệp ghim runtime Nex thiếu asset ${key}.`)
  return asset
}

export async function sha256File(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** So sha256 và fail kèm cả hai giá trị để thấy ngay tệp tải hỏng hay ghim sai. */
export function assertSha256(actual, expected, label = 'tệp') {
  if (actual !== expected) {
    throw new Error(
      `Sai sha256 của ${label}: mong đợi ${expected}, nhận ${actual}. ` +
      'Tệp tải có thể hỏng hoặc đã bị thay đổi; xoá tệp tạm và kiểm lại URL/sha256 trong nex-runtime.json.'
    )
  }
}

/** Idempotent: binary đã đúng sha thì không tải lại. */
export async function isRuntimeCurrent(path, expectedSha256) {
  try {
    if (!statSync(path).isFile()) return false
    return (await sha256File(path)) === expectedSha256
  } catch {
    return false
  }
}

const MH_MAGIC_64 = 0xfeedfacf
const LC_SEGMENT_64 = 0x19
const LC_CODE_SIGNATURE = 0x1d

/**
 * sha256 phần mã của Mach-O 64-bit đã bỏ chữ ký (N3-P1-sha-mac): xoá `vmsize` của `__LINKEDIT` — trường
 * duy nhất còn khác sau `codesign --remove-signature`, vì nó làm tròn theo độ dài chữ ký cũ. Bản upstream
 * (Developer ID) và mọi bản ký lại ad-hoc cho cùng một giá trị; sửa bất kỳ byte mã nào thì khác.
 */
export function machoContentSha256(buffer) {
  const bytes = Buffer.from(buffer)
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== MH_MAGIC_64) throw new Error('Không phải Mach-O 64-bit (little-endian).')
  const ncmds = bytes.readUInt32LE(16)
  let offset = 32
  let linkedit = false
  for (let i = 0; i < ncmds; i++) {
    if (offset + 8 > bytes.length) throw new Error('Mach-O hỏng: load command vượt cuối tệp.')
    const cmd = bytes.readUInt32LE(offset)
    const size = bytes.readUInt32LE(offset + 4)
    if (size < 8) throw new Error('Mach-O hỏng: load command rỗng.')
    if (cmd === LC_CODE_SIGNATURE) throw new Error('Mach-O còn chữ ký: bỏ chữ ký trước khi tính.')
    if (cmd === LC_SEGMENT_64 && bytes.subarray(offset + 8, offset + 24).toString('latin1').replace(/\0+$/, '') === '__LINKEDIT') {
      bytes.writeBigUInt64LE(0n, offset + 32)
      linkedit = true
    }
    offset += size
  }
  if (!linkedit) throw new Error('Mach-O thiếu segment __LINKEDIT.')
  return createHash('sha256').update(bytes).digest('hex')
}

/** Chép binary ra thư mục tạm, `codesign --remove-signature`, rồi tính `machoContentSha256`. */
export function unsignedMachoSha256(bin) {
  const dir = mkdtempSync(join(tmpdir(), 'ng-nex-sha-'))
  try {
    const copy = join(dir, 'bin')
    copyFileSync(bin, copy)
    execFileSync('codesign', ['--remove-signature', copy], { stdio: 'pipe', timeout: 120_000 })
    return machoContentSha256(readFileSync(copy))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function packagedBinaryPath(appDir, platform = process.platform) {
  // Dùng join của nền tảng đích để test trên macOS vẫn so được đường dẫn Windows (bài học QA #63).
  const path = platform === 'win32' ? win32 : posix
  return path.join(resourcesDir(appDir, platform), 'opencode', binaryName(platform))
}

/**
 * Kiểm runtime Nex trong app đã đóng gói: có tệp, có quyền thực thi (macOS), đúng sha256,
 * và chạy được `--version` đúng bản ghim. Dùng chung cho check-installer và smoke bộ cài.
 */
export async function assertPackagedNexRuntime({
  appDir,
  platform = process.platform,
  file = NEX_RUNTIME_CONFIG,
  log = console.log
}) {
  const config = loadNexRuntime(file)
  const asset = assetFor(config, platform, platform === 'win32' ? 'x64' : 'arm64')
  const bin = packagedBinaryPath(appDir, platform)
  if (!existsSync(bin)) {
    throw new Error(`Bản đóng gói thiếu runtime Nex tại ${bin}. Chạy fetch-nex-runtime.mjs trước khi package.`)
  }
  const stat = statSync(bin)
  if (stat.size < 1_000_000) throw new Error(`Runtime Nex ${bin} chỉ ${stat.size} B — tệp rỗng hoặc chép thiếu.`)
  if (platform !== 'win32' && (stat.mode & 0o111) === 0) {
    throw new Error(`Runtime Nex ${bin} không có quyền thực thi (mode ${(stat.mode & 0o777).toString(8)}).`)
  }
  // Windows chép nguyên .exe nên sha phải khớp tệp ghim. macOS bị @electron/osx-sign ký lại ad-hoc cùng app
  // (không tất định: mỗi lần ký một sha) nên byte đổi. Khi đó phải đủ cả hai: chữ ký hợp lệ VÀ phần mã đúng
  // bản ghim (`machoSha256`) — chỉ chữ ký hợp lệ thì binary lạ ký ad-hoc cũng qua (N3-P1-sha-mac).
  const actual = await sha256File(bin)
  if (platform !== 'win32' && actual !== asset.binarySha256) {
    const label = `${bin} (binary OpenCode ${config.version})`
    try {
      execFileSync('codesign', ['--verify', '--strict', bin], { stdio: 'pipe', timeout: 60_000 })
    } catch {
      throw new Error(
        `Sai sha256 của ${label}: mong đợi ${asset.binarySha256}, nhận ${actual}; ` +
        'binary cũng không có chữ ký codesign hợp lệ.'
      )
    }
    if (!asset.machoSha256) throw new Error(`Tệp ghim thiếu machoSha256 cho ${label}: không kiểm được binary đã ký lại.`)
    const content = unsignedMachoSha256(bin)
    if (content !== asset.machoSha256) {
      throw new Error(
        `Sai phần mã của ${label}: binary đã ký lại nhưng sha phần mã (bỏ chữ ký) ${content} ` +
        `khác bản ghim ${asset.machoSha256}. Binary có thể đã bị thay.`
      )
    }
    log(`Runtime Nex đã ký lại: chữ ký hợp lệ, phần mã khớp bản ghim (${asset.machoSha256.slice(0, 12)}…)`)
  } else {
    assertSha256(actual, asset.binarySha256, `${bin} (binary OpenCode ${config.version})`)
  }
  const printed = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 120_000 }).trim()
  if (!printed.includes(config.version)) {
    throw new Error(`Runtime Nex in "${printed}", mong đợi bản ${config.version}.`)
  }
  log(`Runtime Nex trong gói: ${printed} · ${(stat.size / 1e6).toFixed(1)} MB · ${bin}`)
  return printed
}

/** Binary không được nằm trong app.asar: đọc header asar và tìm đúng tên tệp binary. */
export function assertNoNexBinaryInAsar(appDir, platform = process.platform) {
  const archive = join(resourcesDir(appDir, platform), 'app.asar')
  if (!existsSync(archive)) throw new Error(`Không thấy ${archive} để kiểm asar.`)
  // Định dạng asar: [pickle 8 B: độ dài headerBuf][headerBuf: 4 B độ dài + 4 B độ dài JSON + JSON].
  const size = Buffer.alloc(8)
  const fd = openSync(archive, 'r')
  try {
    readSync(fd, size, 0, 8, 0)
  } finally {
    closeSync(fd)
  }
  const headerBuf = Buffer.alloc(size.readUInt32LE(4))
  const fd2 = openSync(archive, 'r')
  try {
    readSync(fd2, headerBuf, 0, headerBuf.length, 8)
  } finally {
    closeSync(fd2)
  }
  const jsonSize = headerBuf.readUInt32LE(4)
  const header = JSON.parse(headerBuf.subarray(8, 8 + jsonSize).toString('utf8'))
  const hits = []
  const walk = (node, prefix) => {
    for (const [name, child] of Object.entries(node ?? {})) {
      if (!child || typeof child !== 'object') continue
      const path = prefix ? `${prefix}/${name}` : name
      if (child.files) walk(child.files, path)
      else if (name === 'opencode' || name === 'opencode.exe') hits.push(path)
    }
  }
  walk(header.files, '')
  if (hits.length > 0) {
    throw new Error(`app.asar chứa binary runtime Nex (${hits.join(', ')}); phải để ngoài asar trong resources/opencode/.`)
  }
}
