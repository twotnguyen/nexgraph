import { spawn } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import { accessSync, constants as fsConstants, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isTrustedGithubAssetUrl, isValidSha512Base64 } from './releases'

const MAX_DMG_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB (trần GitHub Releases)
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000 // 30 phút cho tệp ~875 MB trên mạng chậm
const MAX_REDIRECTS = 6

export interface MacBundleCheck {
  bundlePath: string | null
  canAutoInstall: boolean
  reason?: string
}

export interface MacDownloadProgress {
  percent: number
  transferredBytes: number
  totalBytes: number
  bytesPerSecond: number
}

export interface MacReadyInstall {
  version: string
  dmgPath: string
  targetAppPath: string
  logPath: string
}

/**
 * Xác định đường dẫn `.app` đang chạy trên macOS và kiểm tra xem ứng dụng có đủ điều kiện tự thay thế
 * tại chỗ không:
 * - Từ chối chạy trực tiếp từ DMG gắn chỉ đọc (`/Volumes/...`).
 * - Từ chối App Translocation (`/AppTranslocation/...`).
 * - Từ chối bundle là symlink hoặc thư mục cha/bundle không có quyền ghi.
 */
export function detectMacAppBundle(
  execPath: string,
  fsProbe: {
    lstat?: (p: string) => { isSymbolicLink: () => boolean; isDirectory: () => boolean }
    accessWritable?: (p: string) => boolean
  } = {}
): MacBundleCheck {
  if (!execPath) return { bundlePath: null, canAutoInstall: false, reason: 'missing_exec_path' }
  const normalized = execPath.replace(/\\/g, '/')
  if (normalized.includes('/AppTranslocation/')) {
    return { bundlePath: null, canAutoInstall: false, reason: 'app_translocation' }
  }
  const marker = '.app/Contents/MacOS/'
  const idx = normalized.indexOf(marker)
  if (idx <= 0) {
    return { bundlePath: null, canAutoInstall: false, reason: 'not_app_bundle' }
  }
  const bundlePath = normalized.slice(0, idx + 4)
  if (bundlePath.startsWith('/Volumes/')) {
    return { bundlePath, canAutoInstall: false, reason: 'running_from_volume' }
  }
  const lstat = fsProbe.lstat ?? ((p: string) => lstatSync(p))
  const accessWritable = fsProbe.accessWritable ?? ((p: string) => {
    try {
      accessSync(p, fsConstants.W_OK)
      return true
    } catch {
      return false
    }
  })
  try {
    const st = lstat(bundlePath)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { bundlePath, canAutoInstall: false, reason: 'unsafe_bundle_path' }
    }
  } catch {
    return { bundlePath, canAutoInstall: false, reason: 'bundle_missing' }
  }
  const parentDir = dirname(bundlePath)
  if (!accessWritable(parentDir) || !accessWritable(bundlePath)) {
    return { bundlePath, canAutoInstall: false, reason: 'not_writable' }
  }
  return { bundlePath, canAutoInstall: true }
}

/** Dọn thư mục tạm tải bản cập nhật cũ trong `<userData>/updates/`, giữ lại phiên bản hiện hành nếu chỉ định. */
export function cleanupStaleUpdateFiles(updatesRoot: string, keepVersion?: string): void {
  try {
    if (!existsSync(updatesRoot)) return
    for (const entry of readdirSync(updatesRoot)) {
      if (keepVersion && entry === keepVersion) continue
      try {
        rmSync(join(updatesRoot, entry), { recursive: true, force: true })
      } catch { /* bỏ qua tệp đang khoá */ }
    }
  } catch { /* bỏ qua */ }
}

/**
 * Tải tệp DMG từ GitHub Releases qua HTTPS (chỉ cho phép redirect trong `github.com` / `*.githubusercontent.com`),
 * tính song song SHA-512 trong lúc ghi đĩa và đối chiếu constant-time với `expectedSha512`.
 * Fail-closed: sai chữ ký SHA-512 hoặc vượt 2 GiB → xoá ngay tệp `.part` và ném lỗi.
 */
export async function downloadAndVerifyMacDmg(opts: {
  dmgUrl: string
  dmgName: string
  expectedSha512: string
  expectedSizeBytes?: number
  targetDir: string
  fetchFn?: typeof fetch
  onProgress?: (info: MacDownloadProgress) => void
  onVerifying?: () => void
  signal?: AbortSignal
}): Promise<{ dmgPath: string; bytes: number; sha512: string }> {
  if (!isTrustedGithubAssetUrl(opts.dmgUrl)) {
    throw new Error('URL tải bản cập nhật macOS không hợp lệ.')
  }
  if (!isValidSha512Base64(opts.expectedSha512)) {
    throw new Error('Thiếu mã kiểm tra toàn vẹn SHA-512 hợp lệ từ latest-mac.yml.')
  }
  if (!/^NexGraph-[0-9A-Za-z._-]+-macos-(arm64|x64)\.dmg$/.test(opts.dmgName)) {
    throw new Error('Tên tệp DMG cập nhật không hợp lệ.')
  }

  mkdirSync(opts.targetDir, { recursive: true })
  const finalPath = resolve(opts.targetDir, opts.dmgName)
  const partPath = `${finalPath}.part`
  try { unlinkSync(partPath) } catch { /* chưa tồn tại */ }

  const doFetch = opts.fetchFn ?? fetch
  const timeoutController = new AbortController()
  const timer = setTimeout(() => timeoutController.abort(), DOWNLOAD_TIMEOUT_MS)
  timer.unref?.()
  const onParentAbort = () => timeoutController.abort()
  opts.signal?.addEventListener('abort', onParentAbort, { once: true })

  let response: Response
  try {
    let currentUrl = opts.dmgUrl
    let redirects = 0
    while (true) {
      response = await doFetch(currentUrl, {
        headers: { 'User-Agent': 'NexGraph-updater' },
        redirect: 'manual',
        signal: timeoutController.signal
      })
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        if (!location || redirects >= MAX_REDIRECTS) {
          throw new Error(`Chuyển hướng tải DMG không hợp lệ (${response.status}).`)
        }
        const nextUrl = new URL(location, currentUrl).toString()
        if (!isTrustedGithubAssetUrl(nextUrl)) {
          throw new Error('Chặn chuyển hướng tải DMG tới máy chủ ngoài GitHub.')
        }
        currentUrl = nextUrl
        redirects += 1
        continue
      }
      break
    }
    if (!response.ok || !response.body) {
      throw new Error(`Tải bản cập nhật thất bại (HTTP ${response.status}).`)
    }

    const headerLen = Number(response.headers.get('content-length') ?? '0')
    const totalBytes = headerLen > 0 ? headerLen : (opts.expectedSizeBytes ?? 0)
    if (totalBytes > MAX_DMG_BYTES) {
      throw new Error('Tệp cập nhật vượt quá giới hạn dung lượng cho phép.')
    }

    const hash = createHash('sha512')
    const out = createWriteStream(partPath, { mode: 0o600 })
    const reader = response.body.getReader()
    let transferredBytes = 0
    const startedAt = Date.now()
    let lastEmit = 0

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        transferredBytes += value.byteLength
        if (transferredBytes > MAX_DMG_BYTES) {
          throw new Error('Tệp cập nhật vượt quá giới hạn dung lượng cho phép.')
        }
        hash.update(value)
        if (!out.write(value)) {
          await new Promise<void>((res, rej) => {
            out.once('drain', res)
            out.once('error', rej)
          })
        }
        const now = Date.now()
        if (opts.onProgress && (now - lastEmit >= 150 || (totalBytes > 0 && transferredBytes >= totalBytes))) {
          lastEmit = now
          const elapsedSec = Math.max(0.05, (now - startedAt) / 1000)
          const denom = totalBytes > 0 ? totalBytes : transferredBytes
          const percent = denom > 0 ? Math.min(100, (transferredBytes / denom) * 100) : 0
          opts.onProgress({
            percent,
            transferredBytes,
            totalBytes: denom,
            bytesPerSecond: Math.round(transferredBytes / elapsedSec)
          })
        }
      }
      await new Promise<void>((res, rej) => {
        out.end(() => res())
        out.once('error', rej)
      })
    } catch (err) {
      out.destroy()
      throw err
    }

    opts.onVerifying?.()
    const actualBuf = hash.digest()
    const expectedBuf = Buffer.from(opts.expectedSha512.trim(), 'base64')
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      throw new Error('Mã kiểm tra SHA-512 của bản cập nhật macOS không khớp — đã huỷ cài đặt.')
    }

    try { unlinkSync(finalPath) } catch { /* không tồn tại */ }
    renameSync(partPath, finalPath)
    return { dmgPath: finalPath, bytes: transferredBytes, sha512: actualBuf.toString('base64') }
  } catch (err) {
    try { unlinkSync(partPath) } catch { /* dọn tệp dở */ }
    throw err
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onParentAbort)
  }
}

/**
 * Script POSIX `/bin/sh` thay thế nguyên tử `NexGraph.app` trên macOS sau khi tiến trình cũ thoát hẳn.
 * Toàn bộ tham số truyền qua `$1..$4` (không nội suy chuỗi đường dẫn vào mã shell):
 * - `$1`: PID tiến trình Electron cha cần chờ thoát.
 * - `$2`: Đường dẫn tệp `.dmg` đã xác thực SHA-512.
 * - `$3`: Đường dẫn `NexGraph.app` đích (vd `/Applications/NexGraph.app`).
 * - `$4`: Đường dẫn tệp nhật ký cài đặt.
 */
export function buildMacInstallScript(): string {
  return [
    'set -eu',
    'PARENT_PID="$1"',
    'DMG_PATH="$2"',
    'TARGET_APP="$3"',
    'LOG_PATH="$4"',
    'exec >>"$LOG_PATH" 2>&1',
    'echo "[nexgraph-mac-updater] started pid=$$ parent=$PARENT_PID target=$TARGET_APP"',
    'i=0',
    'while [ "$i" -lt 150 ]; do',
    '  if ! kill -0 "$PARENT_PID" 2>/dev/null; then break; fi',
    '  sleep 0.1',
    '  i=$((i + 1))',
    'done',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: cú pháp mở rộng biến của POSIX /bin/sh
    'MNT="$(mktemp -d "${TMPDIR:-/tmp}/nexgraph-update-mnt-XXXXXX")"',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: cú pháp mở rộng biến của POSIX /bin/sh
    'BACKUP="${TARGET_APP}.nexgraph-old.$$"',
    'cleanup() {',
    '  hdiutil detach "$MNT" -force >/dev/null 2>&1 || true',
    '  rmdir "$MNT" >/dev/null 2>&1 || true',
    '}',
    'trap cleanup EXIT',
    'hdiutil attach "$DMG_PATH" -nobrowse -readonly -mountpoint "$MNT" >/dev/null',
    'SRC_APP="$MNT/NexGraph.app"',
    'if [ ! -x "$SRC_APP/Contents/MacOS/NexGraph" ]; then',
    '  echo "[nexgraph-mac-updater] invalid dmg: NexGraph.app missing"',
    '  exit 1',
    'fi',
    'rm -rf "$BACKUP" 2>/dev/null || true',
    'mv "$TARGET_APP" "$BACKUP"',
    'if ditto "$SRC_APP" "$TARGET_APP"; then',
    '  xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true',
    '  rm -rf "$BACKUP" 2>/dev/null || true',
    '  cleanup',
    '  trap - EXIT',
    '  rm -f "$DMG_PATH" 2>/dev/null || true',
    '  echo "[nexgraph-mac-updater] installed successfully, relaunching"',
    '  open -n "$TARGET_APP"',
    'else',
    '  echo "[nexgraph-mac-updater] ditto failed, rolling back"',
    '  rm -rf "$TARGET_APP" 2>/dev/null || true',
    '  mv "$BACKUP" "$TARGET_APP" || true',
    '  cleanup',
    '  trap - EXIT',
    '  open -n "$TARGET_APP" || true',
    '  exit 1',
    'fi'
  ].join('\n')
}

/** Khởi chạy helper tách rời trên macOS để thay thế `NexGraph.app` và tự khởi động lại sau khi app thoát. */
export function spawnMacInstallHelper(ready: MacReadyInstall, parentPid: number = process.pid): void {
  mkdirSync(dirname(ready.logPath), { recursive: true })
  const child = spawn(
    '/bin/sh',
    ['-c', buildMacInstallScript(), 'nexgraph-mac-updater', String(parentPid), ready.dmgPath, ready.targetAppPath, ready.logPath],
    {
      detached: true,
      stdio: 'ignore',
      env: {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        TMPDIR: process.env.TMPDIR ?? '/tmp',
        HOME: process.env.HOME ?? ''
      }
    }
  )
  child.unref()
}
