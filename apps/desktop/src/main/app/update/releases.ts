import semver from 'semver'

export const UPDATE_REPO = 'twotnguyen/nexgraph'

/** Một bản phát hành như GitHub REST API trả về (chỉ các trường dùng tới). */
export interface GithubRelease {
  tag_name: string
  html_url: string
  draft: boolean
  prerelease: boolean
  assets: Array<{ name: string; browser_download_url: string; size?: number }>
}

export interface LatestYmlFile {
  url: string
  sha512: string
  size?: number
}

export interface LatestYmlInfo {
  version: string
  files: LatestYmlFile[]
  path?: string
  sha512?: string
  releaseDate?: string
}

export interface MacUpdate {
  version: string
  /** Trang Release (ghi chú thay đổi). */
  pageUrl: string
  /** Tệp DMG đúng kiến trúc máy. */
  dmgUrl: string
  /** Tên tệp DMG an toàn (không chứa dấu gạch chéo). */
  dmgName: string
  /** Kích thước tệp DMG (byte), dùng cho preflight dung lượng & hiển thị UI. */
  sizeBytes?: number
  /** Băm SHA-512 dạng base64 từ `latest-mac.yml` để xác thực toàn vẹn trước khi cài đè. */
  sha512?: string
}

/** Đang chạy bản thử (alpha/beta/rc) thì nhận cả pre-release; bản chính thức chỉ nhận bản chính thức. */
export function acceptsPrerelease(currentVersion: string): boolean {
  return semver.prerelease(currentVersion) !== null
}

/** Kiểm tra chuỗi băm SHA-512 base64 đúng chuẩn (giải mã ra đúng 64 byte). */
export function isValidSha512Base64(value: string | undefined): value is string {
  if (!value) return false
  const trimmed = value.trim()
  if (!/^[A-Za-z0-9+/]+=*$/.test(trimmed)) return false
  try {
    return Buffer.from(trimmed, 'base64').length === 64
  } catch {
    return false
  }
}

const SAFE_MAC_DMG_NAME = /^NexGraph-[0-9A-Za-z._-]+-macos-(arm64|x64)\.dmg$/

/**
 * Phân tích tệp `latest.yml` / `latest-mac.yml` do `electron-builder` sinh ra (không cần thư viện YAML ngoài).
 * Trả `null` nếu thiếu `version` semver hợp lệ.
 */
export function parseLatestYml(raw: string): LatestYmlInfo | null {
  if (!raw || raw.length > 64 * 1024) return null
  const lines = raw.split(/\r?\n/)
  let version: string | null = null
  let topPath: string | undefined
  let topSha512: string | undefined
  let releaseDate: string | undefined
  const files: LatestYmlFile[] = []
  let inFiles = false
  let current: Partial<LatestYmlFile> | null = null

  const unquote = (v: string): string => {
    const t = v.trim()
    if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
      return t.slice(1, -1).trim()
    }
    return t
  }

  const flushFile = (): void => {
    if (current?.url && isValidSha512Base64(current.sha512)) {
      files.push({
        url: current.url,
        sha512: current.sha512.trim(),
        size: typeof current.size === 'number' && Number.isFinite(current.size) && current.size > 0 ? current.size : undefined
      })
    }
    current = null
  }

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    if (!line.trim() || line.trimStart().startsWith('#')) continue

    if (/^[A-Za-z0-9_-]+\s*:/.test(line)) {
      flushFile()
      inFiles = false
      const idx = line.indexOf(':')
      const key = line.slice(0, idx).trim()
      const val = unquote(line.slice(idx + 1))
      if (key === 'version') version = semver.valid(semver.clean(val) ?? '')
      else if (key === 'path' && val) topPath = val
      else if (key === 'sha512' && isValidSha512Base64(val)) topSha512 = val
      else if (key === 'releaseDate' && val) releaseDate = val
      else if (key === 'files') inFiles = true
      continue
    }

    if (inFiles) {
      const itemStart = /^\s+-\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
      if (itemStart) {
        flushFile()
        current = {}
        const key = itemStart[1]
        const val = unquote(itemStart[2])
        if (key === 'url') current.url = val
        else if (key === 'sha512') current.sha512 = val
        else if (key === 'size') current.size = Number(val)
        continue
      }
      const field = /^\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
      if (field && current) {
        const key = field[1]
        const val = unquote(field[2])
        if (key === 'url') current.url = val
        else if (key === 'sha512') current.sha512 = val
        else if (key === 'size') current.size = Number(val)
      }
    }
  }
  flushFile()

  if (!version) return null
  if (files.length === 0 && topPath && topSha512) {
    files.push({ url: topPath, sha512: topSha512 })
  }
  return { version, files, path: topPath, sha512: topSha512, releaseDate }
}

/**
 * Tạo `MacUpdate` từ `latest-mac.yml` (dùng trực tiếp cho kênh ổn định để tránh rate-limit 60 req/giờ
 * của GitHub REST API, đồng thời lấy sẵn `sha512` và `size`).
 */
export function pickMacUpdateFromYml(
  yml: LatestYmlInfo | null,
  currentVersion: string,
  arch: string,
  repo: string = UPDATE_REPO
): MacUpdate | null {
  if (!yml) return null
  if (!acceptsPrerelease(currentVersion) && semver.prerelease(yml.version) !== null) return null
  if (!semver.gt(yml.version, currentVersion)) return null
  const expectedName = `NexGraph-${yml.version}-macos-${arch}.dmg`
  if (!SAFE_MAC_DMG_NAME.test(expectedName)) return null
  const entry = yml.files.find((f) => f.url === expectedName)
  if (!entry || !isValidSha512Base64(entry.sha512)) return null
  const tag = `v${yml.version}`
  const pageUrl = `https://github.com/${repo}/releases/tag/${tag}`
  const dmgUrl = `https://github.com/${repo}/releases/download/${tag}/${expectedName}`
  if (!isGithubDownload(dmgUrl) || !isGithubDownload(pageUrl)) return null
  return {
    version: yml.version,
    pageUrl,
    dmgUrl,
    dmgName: expectedName,
    sizeBytes: entry.size,
    sha512: entry.sha512
  }
}

/**
 * Chọn bản mới nhất có DMG cho kiến trúc `arch` và mới hơn `currentVersion` từ danh sách GitHub Releases.
 * Bỏ bản nháp, tag không phải semver, và pre-release khi đang chạy bản chính thức.
 */
export function pickMacUpdate(releases: readonly GithubRelease[], currentVersion: string, arch: string): MacUpdate | null {
  const prerelease = acceptsPrerelease(currentVersion)
  let best: MacUpdate | null = null
  for (const release of releases) {
    if (release.draft || (release.prerelease && !prerelease)) continue
    const version = semver.valid(semver.clean(release.tag_name) ?? '')
    if (!version || !semver.gt(version, currentVersion)) continue
    if (best && !semver.gt(version, best.version)) continue
    const expectedName = `NexGraph-${version}-macos-${arch}.dmg`
    if (!SAFE_MAC_DMG_NAME.test(expectedName)) continue
    const dmg = release.assets.find((asset) => asset.name === expectedName)
    if (!dmg || !isGithubDownload(dmg.browser_download_url) || !isGithubDownload(release.html_url)) continue
    best = {
      version,
      pageUrl: release.html_url,
      dmgUrl: dmg.browser_download_url,
      dmgName: expectedName,
      sizeBytes: typeof dmg.size === 'number' && dmg.size > 0 ? dmg.size : undefined
    }
  }
  return best
}

/** Chỉ mở/tải từ liên kết `https://github.com/...` không chứa thông tin đăng nhập. */
export function isGithubDownload(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && url.hostname === 'github.com' && !url.username && !url.password
  } catch {
    return false
  }
}

/** Kiểm tra URL đích sau redirect khi tải asset GitHub Releases (chỉ cho HTTPS github.com / *.githubusercontent.com). */
export function isTrustedGithubAssetUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password) return false
    return url.hostname === 'github.com'
      || url.hostname === 'githubusercontent.com'
      || url.hostname.endsWith('.githubusercontent.com')
  } catch {
    return false
  }
}

export const latestMacYmlUrl = (tag?: string, repo: string = UPDATE_REPO): string =>
  tag
    ? `https://github.com/${repo}/releases/download/${tag}/latest-mac.yml`
    : `https://github.com/${repo}/releases/latest/download/latest-mac.yml`

export const releasePageUrl = (version: string, repo: string = UPDATE_REPO): string =>
  `https://github.com/${repo}/releases/tag/v${version}`
