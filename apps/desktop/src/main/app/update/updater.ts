import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { app, dialog, shell, type BrowserWindow, type MessageBoxOptions } from 'electron'
import type { AppUpdater, ProgressInfo } from 'electron-updater'
import type { UpdateState } from '@nexgraph/contracts/update-types'
import type { MenuLocale } from '../app-menu-labels'
import { checkUpdatePreflight, freeBytesAt } from '../diagnostics/update-preflight'
import { updateLabels } from './labels'
import {
  cleanupStaleUpdateFiles,
  detectMacAppBundle,
  downloadAndVerifyMacDmg,
  spawnMacInstallHelper,
  type MacBundleCheck,
  type MacDownloadProgress,
  type MacReadyInstall
} from './mac-installer'
import {
  UPDATE_REPO,
  acceptsPrerelease,
  isGithubDownload,
  isValidSha512Base64,
  latestMacYmlUrl,
  parseLatestYml,
  pickMacUpdate,
  pickMacUpdateFromYml,
  releasePageUrl,
  type GithubRelease,
  type MacUpdate
} from './releases'

/**
 * Kiểm tra, tải nền (xác thực SHA-512), cài đè và tự khởi động lại NexGraph từ GitHub Releases
 * trên cả Windows x64 lẫn macOS arm64.
 *
 * - Windows (NSIS): `electron-updater` đọc `latest.yml`, xác thực `SHA-512`, tải bộ cài theo yêu cầu
 *   người dùng (`autoDownload = false`), sau đó ở bước cuối của `before-quit` (khi Engine/Nex đã dừng)
 *   gọi `quitAndInstall(true, true)` để cài đè và tự mở lại bản mới. Với bản chưa ký Authenticode,
 *   `autoInstallOnAppQuit` luôn tắt để không bao giờ tự cài ngầm nếu người dùng không bấm xác nhận.
 * - macOS (DMG): đọc `latest-mac.yml` (hoặc GitHub Releases API cho pre-release + `latest-mac.yml` lấy
 *   `sha512`), tải DMG ngay trong app có tiến độ %, xác thực `SHA-512`, rồi ở cuối `before-quit` chạy
 *   helper thay thế nguyên tử `NexGraph.app` (`ditto` + rollback tự động) và `open -n` khởi động lại.
 *   Nếu đang chạy từ DMG chỉ đọc / App Translocation / thư mục không ghi được, tự lùi về mở DMG thủ công.
 */
const STARTUP_DELAY_MS = 10_000
const FETCH_TIMEOUT_MS = 15_000

/**
 * M-05: bộ cài Windows chỉ được coi là đã ký số khi `app-update.yml` (do `electron-builder` sinh
 * vào `resources/`) khai báo `publisherName` không rỗng — lúc đó `electron-updater` xác thực thêm
 * chữ ký Authenticode bên cạnh SHA-512. Mặc định fail-closed (`false`).
 */
export function hasSignedUpdateConfig(resourcesPath: string | undefined): boolean {
  if (!resourcesPath) return false
  try {
    const yml = readFileSync(join(resourcesPath, 'app-update.yml'), 'utf8')
    const match = /^publisherName\s*:\s*(.*)$/m.exec(yml)
    if (!match) return false
    const inline = match[1].trim()
    if (inline && inline !== 'null' && inline !== '~' && inline !== '[]' && inline !== '""' && inline !== "''") return true
    const after = yml.slice(match.index + match[0].length)
    return /^\r?\n[ \t]+-\s+\S+/.test(after)
  } catch {
    return false
  }
}

export interface UpdateEnv {
  platform: NodeJS.Platform
  arch: string
  isPackaged: boolean
  /** Chỉ `true` khi bộ cài hiện tại có ký số OS (`publisherName` trên Windows). */
  isSigned?: boolean
  version: string
  env: NodeJS.ProcessEnv
  getWindow: () => BrowserWindow | null
  getLocale: () => MenuLocale
  showMessageBox: (win: BrowserWindow | null, options: MessageBoxOptions) => Promise<number>
  openExternal: (url: string) => Promise<void>
  fetchJson: (url: string) => Promise<unknown>
  fetchText?: (url: string) => Promise<string | null>
  loadWindowsUpdater: () => Promise<AppUpdater>
  /** Thư mục tạm chứa bộ cài tải về (vd `<userData>/updates`). */
  updatesDir?: () => string
  /** macOS: kiểm tra bundle `.app` hiện hành có thể tự thay thế tại chỗ không. */
  detectMacBundle?: () => MacBundleCheck
  /** macOS: tải và kiểm tra SHA-512 cho tệp DMG. */
  downloadMacDmg?: (opts: {
    dmgUrl: string
    dmgName: string
    expectedSha512: string
    expectedSizeBytes?: number
    targetDir: string
    onProgress?: (info: MacDownloadProgress) => void
    onVerifying?: () => void
  }) => Promise<{ dmgPath: string; bytes: number; sha512: string }>
  /** macOS: khởi chạy helper tách rời thay `.app` và mở lại bản mới sau khi app thoát. */
  spawnMacInstall?: (ready: MacReadyInstall) => void
  /** Phát sự kiện trạng thái cập nhật mới xuống toàn bộ cửa sổ Renderer. */
  onStateChange?: (state: UpdateState) => void
  quit: () => void
  /** Byte trống tại thư mục dữ liệu app; vắng/null = không đo được, preflight không chặn. */
  freeBytes?: () => number | null
}

/** Môi trường thật: Electron, `fetch` của Node, `electron-updater` nạp trễ (chỉ Windows dùng). */
export function electronUpdateEnv(
  getWindow: () => BrowserWindow | null,
  getLocale: () => MenuLocale,
  onStateChange?: (state: UpdateState) => void
): UpdateEnv {
  return {
    platform: process.platform,
    arch: process.arch,
    get isPackaged() { return app.isPackaged },
    get isSigned() { return app.isPackaged && hasSignedUpdateConfig(process.resourcesPath) },
    get version() { return app.getVersion() },
    env: process.env,
    getWindow,
    getLocale,
    onStateChange,
    showMessageBox: async (win, options) => (win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)).response,
    openExternal: (url) => shell.openExternal(url),
    fetchJson: async (url) => {
      const response = await fetch(url, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'NexGraph-updater' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })
      if (!response.ok) throw new Error(`GitHub API ${response.status}`)
      return response.json()
    },
    fetchText: async (url) => {
      try {
        const response = await fetch(url, {
          headers: { 'User-Agent': 'NexGraph-updater' },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        })
        if (!response.ok) return null
        return await response.text()
      } catch {
        return null
      }
    },
    loadWindowsUpdater: async () => loadElectronUpdater().autoUpdater,
    updatesDir: () => join(app.getPath('userData'), 'updates'),
    detectMacBundle: () => detectMacAppBundle(process.execPath),
    downloadMacDmg: (opts) => downloadAndVerifyMacDmg(opts),
    spawnMacInstall: (ready) => spawnMacInstallHelper(ready),
    freeBytes: () => freeBytesAt(app.getPath('userData')),
    quit: () => app.quit()
  }
}

/**
 * Nạp `electron-updater` bằng `require`, không bằng `import()`: gói xuất `autoUpdater` qua getter của
 * CommonJS nên namespace ESM không có tên này (`(await import(...)).autoUpdater` là `undefined`).
 */
export function loadElectronUpdater(): typeof import('electron-updater') {
  return createRequire(__filename)('electron-updater') as typeof import('electron-updater')
}

/**
 * Chỉ bộ cài thật trên Windows/macOS mới kiểm tra. Bỏ qua khi chạy từ mã nguồn, khi smoke/E2E
 * (hai đường này đặt `NEXGRAPH_SMOKE` hoặc `NEXGRAPH_USER_DATA_DIR`) và khi `NEXGRAPH_UPDATE_CHECK=0`,
 * để banner/hộp thoại không chặn kịch bản tự động.
 */
export function updatesEnabled(env: Pick<UpdateEnv, 'platform' | 'isPackaged' | 'env'>): boolean {
  return env.isPackaged
    && (env.platform === 'win32' || env.platform === 'darwin')
    && env.env.NEXGRAPH_UPDATE_CHECK !== '0'
    && !env.env.NEXGRAPH_SMOKE
    && !env.env.NEXGRAPH_USER_DATA_DIR
}

function normalizePlatform(p: NodeJS.Platform): UpdateState['platform'] {
  return p === 'win32' || p === 'darwin' ? p : 'other'
}

export class Updater {
  private checking = false
  private downloading = false
  private installOnQuit = false
  private windowsUpdater: AppUpdater | null = null
  private pendingMacUpdate: MacUpdate | null = null
  private pendingMacBundlePath: string | null = null
  private macReadyInstall: MacReadyInstall | null = null
  private state: UpdateState

  constructor(private readonly env: UpdateEnv) {
    this.state = {
      phase: 'idle',
      currentVersion: '',
      platform: normalizePlatform(env.platform),
      canAutoInstall: env.platform === 'win32' || env.platform === 'darwin',
      signed: false
    }
  }

  /** Đọc ảnh chụp trạng thái cập nhật hiện hành (khởi tạo đồng bộ `currentVersion` / `signed` an toàn). */
  getState(): UpdateState {
    return {
      ...this.state,
      currentVersion: this.safeVersion(),
      platform: normalizePlatform(this.env.platform),
      signed: this.env.isSigned === true
    }
  }

  /** Kiểm một lần sau khi mở app; lỗi (mất mạng…) thì giữ yên lặng. */
  scheduleStartupCheck(delayMs = STARTUP_DELAY_MS): void {
    if (!updatesEnabled(this.env)) return
    setTimeout(() => { void this.check(false) }, delayMs).unref?.()
  }

  /** Kiểm tra bản mới từ GitHub Releases; phát trạng thái xuống UI (`update:state-changed`). */
  async check(manual: boolean): Promise<UpdateState> {
    const t = updateLabels[this.env.getLocale()]
    const currentVersion = this.safeVersion()
    if (!updatesEnabled(this.env)) {
      const next: UpdateState = {
        phase: 'unsupported',
        currentVersion,
        platform: normalizePlatform(this.env.platform),
        canAutoInstall: false,
        signed: false,
        message: t.unsupported,
        detail: t.unsupportedDetail,
        manual,
        dismissed: !manual
      }
      if (manual) {
        this.emit(next)
        if (!this.env.getWindow()) await this.info(t.unsupported, t.unsupportedDetail)
      }
      return this.getState()
    }
    if (this.downloading || this.state.phase === 'ready') {
      if (manual && this.state.dismissed) this.emit({ ...this.state, dismissed: false, manual: true })
      return this.getState()
    }
    if (this.checking) return this.getState()
    this.checking = true
    if (manual) {
      this.emit({
        ...this.getState(),
        phase: 'checking',
        message: t.checking,
        detail: undefined,
        manual: true,
        dismissed: false
      })
    }
    try {
      if (this.env.platform === 'darwin') await this.checkMac(manual)
      else await this.checkWindows(manual)
    } catch {
      if (manual) {
        this.emit({
          ...this.getState(),
          phase: 'error',
          message: t.failedCheck,
          detail: t.failedDetail,
          manual: true,
          dismissed: false
        })
        if (!this.env.getWindow()) await this.info(t.failedCheck, t.failedDetail, 'warning')
      }
    } finally {
      this.checking = false
    }
    return this.getState()
  }

  /** Người dùng bấm xác nhận "Cập nhật ngay" trong banner hoặc Cài đặt → Giới thiệu. */
  async download(): Promise<UpdateState> {
    if (this.downloading) return this.getState()
    if (this.state.phase === 'ready') return this.getState()
    if (!this.state.availableVersion) return this.getState()

    const locale = this.env.getLocale()
    const t = updateLabels[locale]

    // macOS fallback khi không đủ điều kiện thay thế tại chỗ (DMG chỉ đọc / App Translocation / thiếu SHA-512).
    if (this.env.platform === 'darwin' && !this.state.canAutoInstall) {
      const target = this.pendingMacUpdate?.dmgUrl ?? this.state.releaseUrl
      if (target && isGithubDownload(target)) await this.env.openExternal(target)
      return this.getState()
    }

    const pf = checkUpdatePreflight({
      freeBytes: this.env.freeBytes?.() ?? null,
      updateSizeBytes: this.state.sizeBytes,
      locale
    })
    if (!pf.ok) {
      this.emit({
        ...this.getState(),
        phase: 'error',
        message: t.insufficientSpace,
        detail: pf.reason ?? undefined,
        manual: true,
        dismissed: false
      })
      return this.getState()
    }

    this.downloading = true
    try {
      if (this.env.platform === 'darwin') await this.downloadMac()
      else await this.downloadWindows()
    } finally {
      this.downloading = false
    }
    return this.getState()
  }

  /** Người dùng bấm "Khởi động lại & cập nhật" sau khi tải & xác thực SHA-512 xong. */
  async installAndRestart(): Promise<void> {
    if (this.state.phase !== 'ready') return
    if (this.env.platform === 'win32' && !this.windowsUpdater) return
    if (this.env.platform === 'darwin' && !this.macReadyInstall) return
    this.installOnQuit = true
    this.emit({ ...this.getState(), installOnQuit: true, dismissed: false })
    // Đi qua đường thoát chuẩn của app: hỏi tệp chưa lưu (beforeunload), dừng Engine/Nex, rồi gọi quitOrInstall().
    this.env.quit()
  }

  /** Nếu người dùng chọn "Ở lại" ở hộp thoại tệp chưa lưu khi đang chuẩn bị khởi động lại, huỷ cờ cài đặt. */
  cancelInstallOnQuit(): void {
    if (!this.installOnQuit) return
    this.installOnQuit = false
    this.emit({ ...this.getState(), installOnQuit: false })
  }

  /** Mở trang GitHub Releases của bản mới (chỉ cho URL https://github.com/twotnguyen/nexgraph/...). */
  async openReleasePage(): Promise<void> {
    const url = this.state.releaseUrl
      ?? (this.state.availableVersion ? releasePageUrl(this.state.availableVersion) : `https://github.com/${UPDATE_REPO}/releases`)
    if (isGithubDownload(url)) await this.env.openExternal(url)
  }

  /** Ẩn banner nổi trong phiên này (trạng thái vẫn xem/thao tác được ở Cài đặt → Giới thiệu). */
  dismiss(): UpdateState {
    this.emit({ ...this.getState(), dismissed: true })
    return this.getState()
  }

  /**
   * Gọi ở bước cuối của `before-quit`, sau khi Engine, Nex sidecar, LSP/DAP/Terminal đã dừng hoàn toàn:
   * - Windows: chạy `quitAndInstall(true, true)` (cài đè NSIS và tự khởi động lại bản mới).
   * - macOS: chạy helper tách rời thay thế nguyên tử `NexGraph.app` (`ditto` + `open -n`) rồi thoát app cũ.
   */
  quitOrInstall(): void {
    if (this.installOnQuit && this.env.platform === 'win32' && this.windowsUpdater) {
      this.installOnQuit = false
      this.windowsUpdater.quitAndInstall(true, true)
      return
    }
    if (this.installOnQuit && this.env.platform === 'darwin' && this.macReadyInstall) {
      const ready = this.macReadyInstall
      this.macReadyInstall = null
      this.installOnQuit = false
      const spawnHelper = this.env.spawnMacInstall ?? ((r: MacReadyInstall) => spawnMacInstallHelper(r))
      spawnHelper(ready)
      this.env.quit()
      return
    }
    this.env.quit()
  }

  private async checkWindows(manual: boolean): Promise<void> {
    const t = updateLabels[this.env.getLocale()]
    const currentVersion = this.safeVersion()
    const updater = await this.loadWindowsUpdater()
    const result = await updater.checkForUpdates()
    if (!result?.isUpdateAvailable) {
      if (manual) {
        this.emit({
          phase: 'up-to-date',
          currentVersion,
          platform: 'win32',
          canAutoInstall: true,
          signed: this.env.isSigned === true,
          message: t.upToDate(currentVersion),
          manual: true,
          dismissed: false
        })
        if (!this.env.getWindow()) await this.info(t.upToDate(currentVersion))
      }
      return
    }
    const next = result.updateInfo.version
    const sizeBytes = result.updateInfo.files?.[0]?.size
    const signed = this.env.isSigned === true
    const url = releasePageUrl(next)
    this.emit({
      phase: 'available',
      currentVersion,
      platform: 'win32',
      availableVersion: next,
      sizeBytes: typeof sizeBytes === 'number' && sizeBytes > 0 ? sizeBytes : undefined,
      releaseUrl: url,
      canAutoInstall: true,
      signed,
      message: t.available(next, currentVersion),
      detail: signed ? t.winDetail : t.winUnsignedDetail,
      manual,
      dismissed: false
    })
    if (manual && !this.env.getWindow()) {
      const choice = await this.ask(t.available(next, currentVersion), signed ? t.winDetail : t.winUnsignedDetail, [t.update, t.notes, t.later])
      if (choice === 0) await this.download()
      else if (choice === 1) await this.env.openExternal(url)
    }
  }

  private async downloadWindows(): Promise<void> {
    const t = updateLabels[this.env.getLocale()]
    const next = this.state.availableVersion
    if (!next) return
    const updater = await this.loadWindowsUpdater()
    const win = this.env.getWindow()

    this.emit({
      ...this.getState(),
      phase: 'downloading',
      percent: 0,
      transferredBytes: 0,
      totalBytes: this.state.sizeBytes,
      bytesPerSecond: 0,
      message: t.downloading(next, 0),
      detail: undefined,
      manual: true,
      dismissed: false
    })

    const progress = (info: ProgressInfo) => {
      const pct = Math.max(0, Math.min(100, info.percent ?? 0))
      win?.setProgressBar(pct / 100)
      this.emit({
        ...this.getState(),
        phase: 'downloading',
        percent: pct,
        transferredBytes: info.transferred,
        totalBytes: info.total || this.state.sizeBytes,
        bytesPerSecond: info.bytesPerSecond,
        message: t.downloading(next, pct),
        dismissed: false
      })
    }
    updater.on('download-progress', progress)
    try {
      await updater.downloadUpdate()
    } catch {
      this.emit({
        ...this.getState(),
        phase: 'error',
        message: t.failed,
        detail: t.failedDetail,
        manual: true,
        dismissed: false
      })
      return
    } finally {
      updater.removeListener('download-progress', progress)
      win?.setProgressBar(-1)
    }

    const signed = this.env.isSigned === true
    this.emit({
      ...this.getState(),
      phase: 'ready',
      percent: 100,
      message: t.downloaded(next),
      detail: signed ? t.downloadedDetail : t.downloadedDetailManual,
      manual: true,
      dismissed: false
    })
  }

  private async checkMac(manual: boolean): Promise<void> {
    const t = updateLabels[this.env.getLocale()]
    const currentVersion = this.safeVersion()
    const update = await this.resolveMacUpdate(currentVersion)
    if (!update) {
      this.pendingMacUpdate = null
      this.pendingMacBundlePath = null
      if (manual) {
        this.emit({
          phase: 'up-to-date',
          currentVersion,
          platform: 'darwin',
          canAutoInstall: false,
          signed: false,
          message: t.upToDate(currentVersion),
          manual: true,
          dismissed: false
        })
        if (!this.env.getWindow()) await this.info(t.upToDate(currentVersion))
      }
      return
    }

    const bundle = this.env.detectMacBundle ? this.env.detectMacBundle() : detectMacAppBundle(process.execPath)
    const canAutoInstall = Boolean(bundle.canAutoInstall && bundle.bundlePath && isValidSha512Base64(update.sha512))
    this.pendingMacUpdate = update
    this.pendingMacBundlePath = bundle.bundlePath

    this.emit({
      phase: 'available',
      currentVersion,
      platform: 'darwin',
      availableVersion: update.version,
      sizeBytes: update.sizeBytes,
      releaseUrl: update.pageUrl,
      canAutoInstall,
      signed: false,
      message: t.available(update.version, currentVersion),
      detail: canAutoInstall ? t.macAutoDetail : t.macManualDetail,
      manual,
      dismissed: false
    })

    if (manual && !this.env.getWindow()) {
      const primary = canAutoInstall ? t.update : t.download
      const choice = await this.ask(t.available(update.version, currentVersion), canAutoInstall ? t.macAutoDetail : t.macManualDetail, [primary, t.notes, t.later])
      if (choice === 0) await this.download()
      else if (choice === 1) await this.env.openExternal(update.pageUrl)
    }
  }

  private async resolveMacUpdate(currentVersion: string): Promise<MacUpdate | null> {
    const allowPre = acceptsPrerelease(currentVersion)

    // Kênh bản chính thức: ưu tiên đọc thẳng `latest-mac.yml` từ GitHub Releases (không tốn rate-limit REST API).
    if (!allowPre && this.env.fetchText) {
      const rawYml = await this.env.fetchText(latestMacYmlUrl())
      if (rawYml) {
        const yml = parseLatestYml(rawYml)
        if (yml) {
          const fromYml = pickMacUpdateFromYml(yml, currentVersion, this.env.arch)
          if (fromYml) return fromYml
          // latest-mac.yml hợp lệ nhưng phiên bản <= currentVersion → đã mới nhất, không cần gọi REST API.
          return null
        }
      }
    }

    // Kênh pre-release (vd 1.1.0-rc.1) hoặc fallback khi latest-mac.yml không tải được.
    const releases = await this.env.fetchJson(`https://api.github.com/repos/${UPDATE_REPO}/releases?per_page=20`)
    if (!Array.isArray(releases)) throw new Error('GitHub API trả dữ liệu không phải danh sách')
    const picked = pickMacUpdate(releases as GithubRelease[], currentVersion, this.env.arch)
    if (!picked) return null

    // Bổ sung SHA-512 + kích thước từ `latest-mac.yml` của đúng tag để bật xác thực toàn vẹn + tự cài.
    if (this.env.fetchText) {
      const tagYmlRaw = await this.env.fetchText(latestMacYmlUrl(`v${picked.version}`))
      const parsed = tagYmlRaw ? parseLatestYml(tagYmlRaw) : null
      const fileEntry = parsed?.files.find((f) => f.url === picked.dmgName)
      if (fileEntry && isValidSha512Base64(fileEntry.sha512)) {
        return {
          ...picked,
          sha512: fileEntry.sha512,
          sizeBytes: fileEntry.size ?? picked.sizeBytes
        }
      }
    }
    return picked
  }

  private async downloadMac(): Promise<void> {
    const t = updateLabels[this.env.getLocale()]
    const update = this.pendingMacUpdate
    const targetAppPath = this.pendingMacBundlePath
    if (!update || !update.sha512 || !targetAppPath) return

    const updatesRoot = this.env.updatesDir ? this.env.updatesDir() : join(app.getPath('userData'), 'updates')
    cleanupStaleUpdateFiles(updatesRoot, update.version)
    const targetDir = join(updatesRoot, update.version)
    const win = this.env.getWindow()

    this.emit({
      ...this.getState(),
      phase: 'downloading',
      percent: 0,
      transferredBytes: 0,
      totalBytes: update.sizeBytes,
      bytesPerSecond: 0,
      message: t.downloading(update.version, 0),
      detail: undefined,
      manual: true,
      dismissed: false
    })

    const downloader = this.env.downloadMacDmg ?? ((opts) => downloadAndVerifyMacDmg(opts))
    try {
      const result = await downloader({
        dmgUrl: update.dmgUrl,
        dmgName: update.dmgName,
        expectedSha512: update.sha512,
        expectedSizeBytes: update.sizeBytes,
        targetDir,
        onProgress: (info) => {
          win?.setProgressBar(Math.max(0, Math.min(1, info.percent / 100)))
          this.emit({
            ...this.getState(),
            phase: 'downloading',
            percent: info.percent,
            transferredBytes: info.transferredBytes,
            totalBytes: info.totalBytes,
            bytesPerSecond: info.bytesPerSecond,
            message: t.downloading(update.version, info.percent),
            dismissed: false
          })
        },
        onVerifying: () => {
          this.emit({
            ...this.getState(),
            phase: 'verifying',
            percent: 100,
            message: t.verifying(update.version),
            dismissed: false
          })
        }
      })

      this.macReadyInstall = {
        version: update.version,
        dmgPath: result.dmgPath,
        targetAppPath,
        logPath: join(updatesRoot, 'mac-update.log')
      }

      this.emit({
        ...this.getState(),
        phase: 'ready',
        percent: 100,
        transferredBytes: result.bytes,
        totalBytes: result.bytes,
        message: t.downloaded(update.version),
        detail: t.downloadedDetail,
        manual: true,
        dismissed: false
      })
    } catch (err) {
      const errDetail = err instanceof Error && err.message ? err.message : t.failedDetail
      this.emit({
        ...this.getState(),
        phase: 'error',
        message: t.failed,
        detail: errDetail,
        manual: true,
        dismissed: false
      })
    } finally {
      win?.setProgressBar(-1)
    }
  }

  private async loadWindowsUpdater(): Promise<AppUpdater> {
    if (this.windowsUpdater) return this.windowsUpdater
    const updater = await this.env.loadWindowsUpdater()
    updater.autoDownload = false
    // M-05: chỉ bật tự cài khi thoát ở bộ cài có ký số Authenticode; bản chưa ký buộc người dùng bấm Khởi động lại & cập nhật.
    updater.autoInstallOnAppQuit = this.env.isSigned === true
    updater.allowPrerelease = acceptsPrerelease(this.safeVersion())
    updater.logger = null
    this.windowsUpdater = updater
    return updater
  }

  private safeVersion(): string {
    try {
      return this.env.version || ''
    } catch {
      return ''
    }
  }

  private emit(next: UpdateState): void {
    this.state = next
    this.env.onStateChange?.(next)
  }

  private async ask(message: string, detail: string, buttons: string[]): Promise<number> {
    const t = updateLabels[this.env.getLocale()]
    return this.env.showMessageBox(this.env.getWindow(), {
      type: 'info', title: t.title, message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true
    })
  }

  private async info(message: string, detail?: string, type: 'info' | 'warning' = 'info'): Promise<void> {
    const t = updateLabels[this.env.getLocale()]
    await this.env.showMessageBox(this.env.getWindow(), { type, title: t.title, message, detail, buttons: [t.ok], noLink: true })
  }
}
