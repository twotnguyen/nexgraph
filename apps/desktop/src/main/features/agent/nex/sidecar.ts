import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { readdir, readFile, stat, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { signalProcessTree } from '../../../platform/engine/launcher'
import { safeProcessEnv } from '../../../platform/process-env'
import { NEX_SHELL_ISOLATED_HOME_ENV } from './shell-env-plugin'

const execFileAsync = promisify(execFile)

/** Biến môi trường trỏ tới binary Nex bản dev/QA (thay cho binary đóng gói). */
export const NEX_BIN_ENV = 'NEX_OPENCODE_BIN'
/** Phiên bản runtime OpenCode đóng gói hiện hành (dùng để đánh dấu và sao lưu `opencode.db` trước khi nâng cấp migration). */
export const NEX_RUNTIME_VERSION = '2.6.7'
export const NEX_MAX_RESTARTS = 3
const OPENCODE_DB_BACKUP_KEEP = 3
const OPENCODE_DB_MARKER = '.nex-runtime-version'

const safeVersionToken = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) || 'unknown'

/**
 * [P0-18] Sao lưu một lần `opencode.db` (cùng `-wal`/`-shm` nếu có) trước khi binary OpenCode mới chạy migration.
 * Chỉ chạy khi phiên bản ghi trong `.nex-runtime-version` khác `targetVersion`, giữ tối đa 3 bản sao lưu gần nhất.
 */
export function backupOpencodeDbOnVersionChange(home: string, targetVersion: string, log?: (line: string) => void): string | null {
  try {
    const dbDir = join(home, '.local', 'share', 'opencode')
    const dbFile = join(dbDir, 'opencode.db')
    const markerFile = join(dbDir, OPENCODE_DB_MARKER)
    const previousVersion = existsSync(markerFile) ? readFileSync(markerFile, 'utf8').trim() : ''
    if (previousVersion === targetVersion) return null
    mkdirSync(dbDir, { recursive: true, mode: 0o700 })
    let backupPath: string | null = null
    if (existsSync(dbFile)) {
      const backupDir = join(dbDir, 'backups')
      mkdirSync(backupDir, { recursive: true, mode: 0o700 })
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
      const prefix = `pre-${safeVersionToken(targetVersion)}-from-${safeVersionToken(previousVersion || 'legacy')}-${timestamp}-opencode.db`
      for (const suffix of ['', '-wal', '-shm']) {
        const src = `${dbFile}${suffix}`
        if (!existsSync(src)) continue
        const dest = join(backupDir, `${prefix}${suffix}`)
        copyFileSync(src, dest)
        if (process.platform !== 'win32') {
          try { chmodSync(dest, 0o600) } catch { /* bỏ qua nếu hệ tệp không hỗ trợ chmod */ }
        }
        if (suffix === '') backupPath = dest
      }
      // Giữ tối đa OPENCODE_DB_BACKUP_KEEP bản sao lưu gốc gần nhất (kèm -wal/-shm cùng prefix).
      const roots = readdirSync(backupDir)
        .filter((name) => name.endsWith('-opencode.db'))
        .sort()
      const expired = roots.slice(0, Math.max(0, roots.length - OPENCODE_DB_BACKUP_KEEP))
      for (const baseName of expired) {
        for (const suffix of ['', '-wal', '-shm']) {
          try { unlinkSync(join(backupDir, `${baseName}${suffix}`)) } catch { /* đã xoá */ }
        }
      }
      log?.(`Đã sao lưu opencode.db trước khi nâng cấp runtime (${previousVersion || 'legacy'} -> ${targetVersion})`)
    }
    writeFileSync(markerFile, `${targetVersion}\n`, { mode: 0o600 })
    return backupPath
  } catch (error) {
    log?.(`Không sao lưu được opencode.db trước nâng cấp: ${(error as Error).message}`)
    return null
  }
}
const STARTUP_TIMEOUT_MS = 30_000
const READY_POLL_MS = 100
const STDERR_TAIL = 4000
const KILL_GRACE_MS = 3000
const WIN_TERMINATE_TIMEOUT_MS = 5_000
const GROUP_EMPTY_TIMEOUT_MS = 2_000
const GROUP_EMPTY_POLL_MS = 50

/**
 * Tên tệp phụ trong thư mục cấu hình: không bắt đầu bằng dấu chấm (chặn `..`), không dấu phân cách, trừ
 * đúng một tiền tố `plugins/` (OpenCode chỉ nạp plugin cục bộ từ thư mục này).
 */
const SAFE_FILE_NAME = /^(?:plugins\/)?[A-Za-z0-9_-][A-Za-z0-9._-]*$/

export type NexSidecarOptions = {
  bin: string
  /** `<userData>/nex`; mỗi dự án có HOME riêng bên dưới. */
  dataDir: string
  projectKey: string
  /** Thư mục HOME dùng chung cho mọi phiên (đăng nhập một lần dùng cho cả dự án); mặc định `<dataDir>/<projectKey>/home`. */
  homeDir?: string
  /** Thư mục cấu hình OpenCode (opencode.json, skill, plugin); mặc định `<home>/.config/opencode`. */
  configDir?: string
  cwd: string
  config: () => Record<string, unknown>
  /** Tệp ghi cạnh `opencode.json` trước mỗi lần khởi động (tên tệp trần, không có thư mục). */
  files?: () => Record<string, string>
  /** Env riêng của provider (có key). Không bao giờ được ghi ra đĩa/log. */
  env?: Record<string, string>
  envSource?: NodeJS.ProcessEnv
  spawnImpl?: typeof spawn
  fetchImpl?: typeof fetch
  startupTimeoutMs?: number
  terminateTimeoutMs?: number
  platform?: NodeJS.Platform
  signalTreeImpl?: typeof signalProcessTree
  maxRestarts?: number
  /** Phiên bản runtime dùng để sao lưu `opencode.db` khi nâng cấp (mặc định `NEX_RUNTIME_VERSION`). */
  runtimeVersion?: string
  /** Nhận dòng log của tiến trình con (đã lọc) để chẩn đoán; không chứa key. */
  log?: (line: string) => void
}

export class NexStartError extends Error {
  constructor(message: string, public readonly stderrTail: string) {
    super(message)
    this.name = 'NexStartError'
  }
}

export type NexSidecarStatus = 'stopped' | 'starting' | 'running' | 'failed'

/**
 * Binary Nex (M-05):
 * - Bản đóng gói (`isPackaged: true`): CHỈ dùng binary đóng gói trong `<resources>/opencode/opencode`,
 *   bỏ qua hoàn toàn `NEX_OPENCODE_BIN` và `~/.opencode/bin/opencode`.
 * - Bản dev (`isPackaged: false`): `NEX_OPENCODE_BIN` → `~/.opencode/bin/opencode` → binary trên
 *   `PATH` (kể cả bản npm `@opencode/cli` trong `<thư mục PATH>/node_modules/@opencode/cli/bin`)
 *   → CLI của app OpenCode Desktop (`%APPDATA%/ai.opencode.desktop/cli/<bản>/opencode-cli.exe`, Windows).
 *   Máy dev cài OpenCode qua npm/Desktop mà không đặt biến môi trường vẫn chạy được trợ lý.
 */
export function resolveNexBinary(o: {
  env?: NodeJS.ProcessEnv
  isPackaged?: boolean
  resourcesPath?: string
  home?: string
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
} = {}): string | null {
  const platform = o.platform ?? process.platform
  const exe = platform === 'win32' ? 'opencode.exe' : 'opencode'
  const exists = o.exists ?? existsSync
  if (o.isPackaged) {
    if (!o.resourcesPath) return null
    const bundled = join(o.resourcesPath, 'opencode', exe)
    return exists(bundled) ? bundled : null
  }
  const candidates: string[] = []
  const envMap = o.env ?? process.env
  const fromEnv = envMap[NEX_BIN_ENV]
  if (fromEnv) candidates.push(fromEnv)
  candidates.push(join(o.home ?? homedir(), '.opencode', 'bin', exe))
  const pathEnv = Object.entries(envMap).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    candidates.push(join(dir, exe), join(dir, 'node_modules', '@opencode', 'cli', 'bin', exe))
  }
  if (platform === 'win32' && envMap.APPDATA) {
    try {
      for (const entry of readdirSync(join(envMap.APPDATA, 'ai.opencode.desktop', 'cli'))) {
        candidates.push(join(envMap.APPDATA, 'ai.opencode.desktop', 'cli', entry, 'opencode-cli.exe'))
      }
    } catch { /* không có OpenCode Desktop: bỏ qua */ }
  }
  return candidates.find((path) => exists(path)) ?? null
}

/** Thư mục ghi pid các sidecar đang chạy (`<dataDir>/pids/<pid>.json`), để lần mở sau dọn tiến trình mồ côi. */
const PID_DIR = 'pids'

type PidRecord = { pid: number; bin: string }

/** Dòng lệnh của tiến trình `pid`; '' khi không còn hoặc không đọc được. */
export function processCommand(pid: number, platform: NodeJS.Platform = process.platform): string {
  try {
    if (platform === 'win32') {
      return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }).trim()
    }
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 }).trim()
  } catch { return '' }
}

/**
 * [N1-A1-orphan] Main chết đột ngột (SIGKILL, crash) thì sidecar Nex nhóm riêng vẫn sống. Lần mở app sau dọn
 * các pid đã ghi nếu tiến trình đó vẫn là `<bin> serve` của NexGraph (so dòng lệnh để không giết nhầm pid tái dùng).
 */
export function reapOrphanNexSidecars(dataDir: string, o: {
  commandOf?: (pid: number) => string
  kill?: (pid: number) => void
  platform?: NodeJS.Platform
  /** Chỉ dọn bản ghi ghi trước mốc này (lúc app khởi động), không đụng sidecar của lần chạy hiện tại. */
  before?: number
} = {}): number[] {
  const dir = join(dataDir, PID_DIR)
  let names: string[] = []
  try { names = readdirSync(dir).filter((name) => /^\d+\.json$/.test(name)) } catch { return [] }
  const platform = o.platform ?? process.platform
  const commandOf = o.commandOf ?? ((pid: number) => processCommand(pid, platform))
  const kill = o.kill ?? ((pid: number) => {
    if (platform === 'win32') {
      try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000, stdio: 'ignore' }) } catch { /* đã thoát */ }
      return
    }
    try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* đã thoát */ } }
  })
  const killed: number[] = []
  for (const name of names) {
    const file = join(dir, name)
    try { if (o.before !== undefined && statSync(file).mtimeMs >= o.before) continue } catch { continue }
    try {
      const record = JSON.parse(readFileSync(file, 'utf8')) as Partial<PidRecord>
      const pid = Number(record.pid)
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && typeof record.bin === 'string' && record.bin) {
        const command = commandOf(pid)
        if (command.includes(record.bin) && /\bserve\b/.test(command)) { kill(pid); killed.push(pid) }
      }
    } catch { /* bản ghi hỏng: bỏ */ }
    try { unlinkSync(file) } catch { /* đã xoá */ }
  }
  return killed
}

/** Bản bất đồng bộ của `processCommand`: không chặn vòng lặp sự kiện chính trên Windows khi khởi động app. */
export async function processCommandAsync(pid: number, platform: NodeJS.Platform = process.platform): Promise<string> {
  try {
    if (platform === 'win32') {
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
      return stdout.trim()
    }
    const { stdout } = await execFileAsync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 })
    return stdout.trim()
  } catch { return '' }
}

/** Bản bất đồng bộ của `reapOrphanNexSidecars`: chạy nền hoàn toàn, không chặn main thread khi mở app. */
export async function reapOrphanNexSidecarsAsync(dataDir: string, o: {
  commandOf?: (pid: number) => Promise<string> | string
  kill?: (pid: number) => Promise<void> | void
  platform?: NodeJS.Platform
  /** Chỉ dọn bản ghi ghi trước mốc này (lúc app khởi động), không đụng sidecar của lần chạy hiện tại. */
  before?: number
} = {}): Promise<number[]> {
  const dir = join(dataDir, PID_DIR)
  let names: string[] = []
  try { names = (await readdir(dir)).filter((name) => /^\d+\.json$/.test(name)) } catch { return [] }
  const platform = o.platform ?? process.platform
  const commandOf = o.commandOf ?? ((pid: number) => processCommandAsync(pid, platform))
  const kill = o.kill ?? (async (pid: number) => {
    if (platform === 'win32') {
      try { await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }) } catch { /* đã thoát */ }
      return
    }
    try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* đã thoát */ } }
  })
  const killed: number[] = []
  for (const name of names) {
    const file = join(dir, name)
    try { if (o.before !== undefined && (await stat(file)).mtimeMs >= o.before) continue } catch { continue }
    try {
      const record = JSON.parse(await readFile(file, 'utf8')) as Partial<PidRecord>
      const pid = Number(record.pid)
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && typeof record.bin === 'string' && record.bin) {
        const command = await commandOf(pid)
        if (command.includes(record.bin) && /\bserve\b/.test(command)) { await kill(pid); killed.push(pid) }
      }
    } catch { /* bản ghi hỏng: bỏ */ }
    try { await unlink(file) } catch { /* đã xoá */ }
  }
  return killed
}

const basicAuth = (password: string): string => `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`

/**
 * Tiến trình `nex serve` (OpenCode) cô lập: HOME/XDG/OPENCODE_CONFIG_DIR trong `<userData>/nex/<dự án>`,
 * cổng ngẫu nhiên trên loopback, Basic Auth bằng mật khẩu mới mỗi lần chạy, giới hạn khởi động lại.
 */
export class NexSidecar {
  private child: ChildProcess | null = null
  private stopping: Promise<void> | null = null
  private password = ''
  private baseUrl = ''
  private restarts = 0
  private stopped = true
  private startup: Promise<{ baseUrl: string; password: string }> | null = null
  private stderrTail = ''
  private restartTimer: NodeJS.Timeout | null = null
  private exitListeners = new Set<(code: number | null) => void>()
  private _status: NexSidecarStatus = 'stopped'
  private isolatedShellHome: string | null = null

  /**
   * Chuỗi khởi động theo HOME: mọi NexSidecar chia sẻ `homeDir` (chat, tài khoản, generate) đều nối
   * vào cùng một chuỗi, nên hai tiến trình `opencode serve` không bao giờ spawn đồng thời trên cùng
   * một `opencode.db` — spawn chồng nhau sẽ đua migration ở lần chạy đầu và một bên chết ngay.
   * stop() từ chối ngay các lượt của chính instance đó; lượt đã huỷ khi còn chờ không bao giờ spawn,
   * lượt đang spawn vẫn giữ chỗ trong chuỗi tới khi tiến trình của nó được thu hồi xong.
   */
  private static startupChains = new Map<string, Promise<unknown>>()
  private pendingStartupCancels = new Set<() => void>()

  private withHomeStartupLock<T>(run: (isAborted: () => boolean) => Promise<T>): Promise<T> {
    const key = this.home
    const prev = NexSidecar.startupChains.get(key) ?? Promise.resolve()
    let aborted = false
    let cancel!: () => void
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => {
        aborted = true
        reject(new NexStartError('Đã dừng tiến trình Nex', this.stderrTail))
      }
    })
    this.pendingStartupCancels.add(cancel)
    const turn = prev.then(() => (aborted ? cancelled : run(() => aborted)))
    const settled: Promise<void> = turn.then(() => undefined, () => undefined).then(() => {
      this.pendingStartupCancels.delete(cancel)
      if (NexSidecar.startupChains.get(key) === settled) NexSidecar.startupChains.delete(key)
    })
    NexSidecar.startupChains.set(key, settled)
    return Promise.race([turn, cancelled])
  }

  /** Huỷ mọi lượt khởi động đang chờ/đang chạy của riêng instance này. */
  private cancelPendingStartup(): void {
    for (const cancel of this.pendingStartupCancels) cancel()
    this.pendingStartupCancels.clear()
  }

  constructor(private readonly o: NexSidecarOptions) {}

  get status(): NexSidecarStatus { return this._status }
  get isRunning(): boolean { return this._status === 'running' }
  get url(): string { return this.baseUrl }
  /** Mật khẩu chỉ dùng cho client HTTP trong bộ nhớ, không ghi ra đĩa. */
  get secret(): string { return this.password }

  private get home(): string { return this.o.homeDir ?? join(this.o.dataDir, this.o.projectKey, 'home') }
  private get configDir(): string { return this.o.configDir ?? join(this.home, '.config', 'opencode') }

  async start(): Promise<{ baseUrl: string; password: string }> {
    if (this._status === 'running') return { baseUrl: this.baseUrl, password: this.password }
    if (this.startup) return this.startup
    // Đang chờ tự khởi động lại sau khi tiến trình chết: khởi động ngay thay cho hẹn giờ, không sinh
    // thêm tiến trình thứ hai (NEX-auth-nonblock).
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.stopped = false
    this.restarts = 0
    this._status = 'starting'
    // Lần chạy cũ (đã bị stop() hoặc lần mới thay chỗ) lỗi muộn thì không được xoá `startup`/ghi đè
    // trạng thái của lần chạy hiện tại, nếu không start() kế tiếp sinh thêm tiến trình.
    // Spawn chạy trong chuỗi theo HOME: instance khác cùng HOME phải đợi lần spawn này xong (kể cả lỗi)
    // rồi mới spawn — tránh hai `opencode serve` đua migration trên cùng một opencode.db.
    const run: Promise<{ baseUrl: string; password: string }> = this.withHomeStartupLock((isAborted) => this.spawnOnce(isAborted)).catch((error: unknown) => {
      if (this.startup === run) {
        this.startup = null
        if (!this.stopped) this._status = 'failed'
      }
      throw error
    })
    this.startup = run
    return run
  }

  private hardenPosixPermissions(home: string, configDir: string): void {
    if (process.platform === 'win32') return
    const dbDir = join(home, '.local', 'share', 'opencode')
    for (const dir of [this.o.dataDir, home, join(home, '.local'), join(home, '.local', 'share'), dbDir, configDir]) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        chmodSync(dir, 0o700)
      } catch { /* bỏ qua nếu hệ tệp không hỗ trợ chmod */ }
    }
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const dbFile = join(dbDir, `opencode.db${suffix}`)
      if (existsSync(dbFile)) {
        try { chmodSync(dbFile, 0o600) } catch { /* bỏ qua */ }
      }
    }
  }

  private ensureIsolatedShellHome(): string {
    if (this.isolatedShellHome && existsSync(this.isolatedShellHome)) return this.isolatedShellHome
    const dir = mkdtempSync(join(tmpdir(), 'nexgraph-shell-'))
    if (process.platform !== 'win32') {
      try { chmodSync(dir, 0o700) } catch { /* bỏ qua */ }
    }
    this.isolatedShellHome = dir
    return dir
  }

  private cleanupIsolatedShellHome(): void {
    const dir = this.isolatedShellHome
    this.isolatedShellHome = null
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* bỏ qua */ }
    }
  }

  private async spawnOnce(isAborted: () => boolean): Promise<{ baseUrl: string; password: string }> {
    if (isAborted() || this.stopped) throw new NexStartError('Đã dừng tiến trình Nex', this.stderrTail)
    const home = this.home
    const configDir = this.configDir
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    this.hardenPosixPermissions(home, configDir)
    backupOpencodeDbOnVersionChange(home, this.o.runtimeVersion ?? NEX_RUNTIME_VERSION, this.o.log)
    const isolatedShellHome = this.ensureIsolatedShellHome()
    for (const [name, content] of Object.entries(this.o.files?.() ?? {})) {
      if (!SAFE_FILE_NAME.test(name)) throw new NexStartError(`Tên tệp cấu hình Nex không hợp lệ: ${name}`, '')
      if (name.includes('/')) mkdirSync(join(configDir, name.slice(0, name.indexOf('/'))), { recursive: true, mode: 0o700 })
      writeFileSync(join(configDir, name), content, { mode: 0o600 })
    }
    writeFileSync(join(configDir, 'opencode.json'), `${JSON.stringify(this.o.config(), null, 2)}\n`, { mode: 0o600 })
    const password = randomBytes(24).toString('base64url')
    const env = safeProcessEnv(this.o.envSource ?? process.env, {
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      XDG_CACHE_HOME: join(home, '.cache'),
      OPENCODE_CONFIG_DIR: configDir,
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      [NEX_SHELL_ISOLATED_HOME_ENV]: isolatedShellHome,
      ...(this.o.env ?? {})
    })
    if (isAborted() || this.stopped) throw new NexStartError('Đã dừng tiến trình Nex', this.stderrTail)
    const spawnImpl = this.o.spawnImpl ?? spawn
    const child = spawnImpl(this.o.bin, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd: this.o.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      detached: process.platform !== 'win32' // Nhóm POSIX riêng cho sidecar và các worker.
    })
    this.child = child
    this.password = password
    this.stderrTail = ''
    const childPid = child.pid
    const pidFile = childPid ? join(this.o.dataDir, PID_DIR, `${childPid}.json`) : null
    if (childPid && pidFile) {
      try {
        mkdirSync(join(this.o.dataDir, PID_DIR), { recursive: true })
        writeFileSync(pidFile, JSON.stringify({ pid: childPid, bin: this.o.bin } satisfies PidRecord), { mode: 0o600 })
      } catch { /* không ghi được thì chỉ mất khả năng dọn mồ côi */ }
      child.once('exit', () => { try { unlinkSync(pidFile) } catch { /* đã xoá */ } })
    }
    let buffered = ''
    let stderr = ''
    let port = 0
    child.stdout?.on('data', (chunk: Buffer | string) => {
      buffered += chunk.toString()
      const lines = buffered.split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        const match = /server listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(line)
        if (match) port = Number(match[1])
        this.o.log?.(line)
      }
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL)
      this.stderrTail = stderr
      for (const line of chunk.toString().split('\n')) if (line) this.o.log?.(line)
    })
    child.once('exit', (code, signal) => this.onChildExit(child, code, signal))
    let spawnError: Error | null = null
    child.once('error', (error: Error) => { spawnError = error })
    try {
      const ready = await this.waitReady(child, () => port, this.o.startupTimeoutMs ?? STARTUP_TIMEOUT_MS, () => spawnError, isAborted)
      if (isAborted() || this.stopped || this.child !== child) throw new NexStartError('Đã dừng tiến trình Nex', this.stderrTail)
      const baseUrl = `http://127.0.0.1:${ready}`
      const fetchImpl = this.o.fetchImpl ?? fetch
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        if (isAborted() || this.stopped || this.child !== child) throw new NexStartError('Đã dừng tiến trình Nex', this.stderrTail)
        if (child.exitCode !== null || child.signalCode !== null) throw new NexStartError('Tiến trình Nex thoát khi khởi động', this.stderrTail)
        try {
          const response = await fetchImpl(`${baseUrl}/api/info`, { headers: { Authorization: basicAuth(password) }, signal: AbortSignal.timeout(2_000) })
          if (isAborted() || this.stopped || this.child !== child) throw new NexStartError('Đã dừng tiến trình Nex', this.stderrTail)
          if (response.ok) {
            this.hardenPosixPermissions(home, configDir)
            if (isAborted() || this.stopped || this.child !== child) throw new NexStartError('Đã dừng tiến trình Nex', this.stderrTail)
            this.baseUrl = baseUrl
            this._status = 'running'
            this.startup = null
            return { baseUrl, password }
          }
        } catch (err) {
          if (err instanceof NexStartError) throw err
          /* chưa sẵn sàng */
        }
        await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS))
      }
      throw new NexStartError('Tiến trình Nex không phản hồi sau khi khởi động', this.stderrTail)
    } catch (error) {
      // Mọi lỗi khởi động đều phải thu hồi child và đợi nó thoát: binary sống nhưng không báo
      // ready không được để lại tiến trình mồ côi.
      await this.terminate(child)
      throw error
    }
  }

  private async terminate(child: ChildProcess): Promise<void> {
    const pid = child.pid
    if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return
    const platform = this.o.platform ?? process.platform
    const signalTree = this.o.signalTreeImpl ?? signalProcessTree
    let onExit: (() => void) | null = null
    const exited = new Promise<void>((resolve) => {
      onExit = () => resolve()
      child.once('exit', onExit)
    })
    if (platform === 'win32') {
      // taskkill /T /F phải xử lý cây khi PID gốc còn sống; giới hạn thời gian chờ để không treo before-quit nếu taskkill lỗi.
      const timeoutMs = this.o.terminateTimeoutMs ?? WIN_TERMINATE_TIMEOUT_MS
      let timer: NodeJS.Timeout | null = null
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      })
      try {
        await Promise.race([
          Promise.all([signalTree(child, 'SIGTERM').catch(() => {}), exited]),
          timedOut
        ])
      } finally {
        if (timer) clearTimeout(timer)
        if (onExit) child.removeListener('exit', onExit)
      }
      return
    }
    const timer = setTimeout(() => void signalTree(child, 'SIGKILL'), KILL_GRACE_MS)
    try {
      await signalTree(child, 'SIGTERM')
      await exited
    } finally {
      clearTimeout(timer)
      if (onExit) child.removeListener('exit', onExit)
    }
    // Wrapper (leader nhóm) có thể thoát trước khi tiến trình opencode thật chết (wrapper chỉ chuyển SIGTERM
    // cho con trực tiếp rồi process.exit sau ~1.5s), để lại survivor trong nhóm không còn leader. Một lần
    // SIGKILL có thể đua với dọn dẹp lúc wrapper thoát hoặc bỏ sót survivor, nên gửi SIGKILL cả nhóm lặp lại
    // mỗi GROUP_EMPTY_POLL_MS cho tới khi nhóm trống (ESRCH), tối đa GROUP_EMPTY_TIMEOUT_MS kể từ lúc leader thoát, để
    // không còn worker giữ khoá SQLite WAL khi lần spawn kế tiếp bắt đầu và stop() không treo.
    const groupDeadline = Date.now() + GROUP_EMPTY_TIMEOUT_MS
    while (true) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch (error) {
        // ESRCH: nhóm đã trống. EPERM: chưa thể kill, tiếp tục thử cho tới hạn.
        if ((error as NodeJS.ErrnoException)?.code !== 'EPERM') break
      }
      if (Date.now() >= groupDeadline) break
      await new Promise<void>((resolve) => setTimeout(resolve, GROUP_EMPTY_POLL_MS))
    }
  }

  /** Chờ dòng `server listening on …` hoặc tiến trình thoát/lỗi spawn. */
  private waitReady(
    child: ChildProcess,
    port: () => number,
    timeoutMs: number,
    spawnError?: () => Error | null,
    isAborted?: () => boolean
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now()
      let done = false
      const finish = (err: Error | null, readyPort?: number) => {
        if (done) return
        done = true
        clearInterval(timer)
        child.removeListener('exit', onExit)
        child.removeListener('error', onError)
        if (err) reject(err)
        else resolve(readyPort ?? 0)
      }
      const check = () => {
        if (isAborted?.() || this.stopped) {
          finish(new NexStartError('Đã dừng tiến trình Nex', this.stderrTail))
          return
        }
        const failed = spawnError?.()
        if (failed) {
          finish(new NexStartError(`Không chạy được tiến trình Nex: ${failed.message}`, this.stderrTail))
          return
        }
        const readyPort = port()
        if (readyPort > 0) {
          finish(null, readyPort)
          return
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          finish(new NexStartError('Tiến trình Nex thoát trước khi sẵn sàng', this.stderrTail))
          return
        }
        if (Date.now() - startedAt > timeoutMs) {
          finish(new NexStartError('Hết thời gian chờ tiến trình Nex khởi động', this.stderrTail))
        }
      }
      const onExit = () => check()
      const onError = () => check()
      child.once('exit', onExit)
      child.once('error', onError)
      const timer = setInterval(check, 20)
      check()
    })
  }

  private onChildExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return
    const wasRunning = this._status === 'running'
    this.child = null
    this.baseUrl = ''
    if (this.stopped) {
      this._status = 'stopped'
      return
    }
    // Thoát khi đang khởi động: để `waitReady`/`/api/info` báo lỗi, không khởi động lại vô hạn.
    if (!wasRunning) {
      this._status = 'failed'
      return
    }
    for (const listener of [...this.exitListeners]) {
      try { listener(code ?? (signal ? 1 : null)) } catch { /* listener của app không được làm sập sidecar */ }
    }
    const max = this.o.maxRestarts ?? NEX_MAX_RESTARTS
    if (this.restarts >= max) {
      this._status = 'failed'
      return
    }
    this.restarts++
    this._status = 'starting'
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.stopped) return
      // Ghi vào `startup` để start() gọi trong lúc đang khởi động lại chờ chung, không spawn thêm.
      const run: Promise<{ baseUrl: string; password: string }> = this.withHomeStartupLock((isAborted) => this.spawnOnce(isAborted)).catch((error: unknown) => {
        if (this.startup === run) {
          this.startup = null
          if (!this.stopped) this._status = 'failed'
        }
        throw error
      })
      this.startup = run
      run.catch(() => {})
    }, 250)
  }

  /** Theo dõi tiến trình chết bất thường (sau khi đã sẵn sàng). Trả hàm huỷ đăng ký. */
  onUnexpectedExit(listener: (code: number | null) => void): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  async stop(): Promise<void> {
    this.stopped = true
    this._status = 'stopped'
    this.startup = null
    // Gỡ lần spawn đang chờ tới lượt trong chuỗi HOME của chính instance này: nếu không, lần start
    // cũ sẽ chạy tiếp sau stop() và lỗi muộn của nó có thể ghi đè trạng thái lần start mới.
    this.cancelPendingStartup()
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const child = this.child
    this.child = null
    this.baseUrl = ''
    if (child) {
      const pending = this.terminate(child).finally(() => {
        if (this.stopping === pending) this.stopping = null
      })
      this.stopping = pending
    }
    if (this.stopping) await this.stopping
    this.cleanupIsolatedShellHome()
  }
}
