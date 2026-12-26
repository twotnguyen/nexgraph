/**
 * Chạy `scip-typescript index` để tạo `index.scip` qua tệp tạm + atomic swap, hoặc nạp `.scip` protobuf có sẵn (A07).
 * - Khi người dùng chọn `.scip` có sẵn: kiểm tra định dạng protobuf nhị phân (tách biệt với JSON) và KHÔNG BAO GIỜ
 *   gọi `runScipTypescript` (0 lần spawn, chạy được trên repo Python / không có `tsconfig.json`).
 * - Khi sinh `.scip` mới: ghi ra tệp tạm, xác nhận parse protobuf thành công mới đổi atomic sang `index.scip`;
 *   nếu lỗi/hủy/timeout/thiếu binary thì giữ nguyên hash `index.scip` cũ và báo fallback về Tree-sitter.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, openSync, readFileSync, readSync, renameSync, rmSync, statSync, closeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, extname, join, resolve } from 'node:path'
import { safeProcessEnv } from '../../platform/process-env'

export type SpawnLike = typeof spawn

export interface ScipRunOptions {
  timeoutMs?: number
  signal?: AbortSignal
  binary?: string
  env?: NodeJS.ProcessEnv
  /** Đường dẫn `.scip` protobuf có sẵn: nếu truyền vào sẽ bỏ qua `runScipTypescript` (0 lần spawn). */
  existingScipPath?: string
  /** Tiêm hàm spawn phục vụ kiểm thử mock trên mọi HĐH (kể cả Windows). */
  spawnFn?: SpawnLike
  /** Ghi đè trạng thái đóng gói (mặc định đọc `electron.app.isPackaged` khi chạy trong Electron). */
  isPackaged?: boolean
}

export interface ScipBinaryResolution {
  command: string
  argsPrefix: string[]
}

export interface ScipRunResult {
  indexPath: string
  binary: string
  source: 'generated' | 'existing'
  hash: string
  previousHash: string | null
  fallback: boolean
  fallbackReason: string | null
}

export type ScipErrorCode =
  | 'scip_no_tsconfig'
  | 'scip_no_node_modules'
  | 'scip_spawn_failed'
  | 'scip_failed'
  | 'scip_timeout'
  | 'scip_aborted'
  | 'scip_no_output'
  | 'scip_invalid_protobuf'
  | 'scip_json_not_protobuf'

export interface ScipErrorDetails {
  fallback?: boolean
  fallbackParser?: 'tree-sitter'
  previousHash?: string | null
}

export class ScipRunError extends Error {
  readonly code: ScipErrorCode
  readonly fallback: boolean
  readonly fallbackParser: 'tree-sitter'
  readonly previousHash: string | null

  constructor(code: ScipErrorCode, message: string, details: ScipErrorDetails = {}) {
    super(message)
    this.name = 'ScipRunError'
    this.code = code
    this.fallback = details.fallback ?? true
    this.fallbackParser = details.fallbackParser ?? 'tree-sitter'
    this.previousHash = details.previousHash ?? null
  }
}

const DEFAULT_TIMEOUT_MS = 300_000
const KILL_GRACE_MS = 3_000
const STDERR_TAIL_LIMIT = 8 * 1024
const HEAP_FLAG = '--max-old-space-size=4096'
const MAX_PROTO_VALIDATE_BYTES = 256 * 1024 * 1024

function sha256FileIfExists(filePath: string): string | null {
  try {
    if (!statSync(filePath).isFile()) return null
    return createHash('sha256').update(readFileSync(filePath)).digest('hex')
  } catch {
    return null
  }
}

function readVarint(buf: Buffer, pos: number): { value: number; nextPos: number } | null {
  let result = 0
  let shift = 0
  let idx = pos
  while (idx < buf.length) {
    const byte = buf[idx++]
    // JS bitwise shift chỉ chính xác tới 30 bit; với độ dài/tag SCIP dùng nhân để tránh tràn dấu.
    result += (byte & 0x7f) * (2 ** shift)
    if ((byte & 0x80) === 0) return { value: result, nextPos: idx }
    shift += 7
    if (shift >= 63) return null
  }
  return null
}

export type ScipValidationResult =
  | { ok: true; size: number; sha256: string }
  | { ok: false; code: 'scip_no_output' | 'scip_invalid_protobuf' | 'scip_json_not_protobuf'; reason: string }

/**
 * Xác nhận tệp `.scip` là protobuf `scip.Index` hợp lệ (khác hẳn tệp JSON nhập nguồn).
 * Kiểm tra framing varint + wire type top-level không nạp dư thừa vào heap.
 */
export function validateScipProtobuf(filePath: string): ScipValidationResult {
  let size = 0
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return { ok: false, code: 'scip_no_output', reason: `Không tìm thấy tệp SCIP hợp lệ tại ${filePath}.` }
    size = st.size
  } catch {
    return { ok: false, code: 'scip_no_output', reason: `Không tìm thấy tệp SCIP tại ${filePath}.` }
  }
  if (size <= 0) {
    return { ok: false, code: 'scip_no_output', reason: `Tệp SCIP rỗng (0 byte): ${filePath}.` }
  }
  if (extname(filePath).toLowerCase() === '.json') {
    return { ok: false, code: 'scip_json_not_protobuf', reason: 'Tệp .json không phải định dạng nhị phân SCIP protobuf (.scip).' }
  }
  if (size > MAX_PROTO_VALIDATE_BYTES) {
    // Với tệp quá lớn, chỉ kiểm đầu tệp để tránh giữ buffer lớn trong RAM main process; engine sẽ stream kiểm tra đầy đủ.
    const fd = openSync(filePath, 'r')
    try {
      const head = Buffer.alloc(4096)
      const read = readSync(fd, head, 0, head.length, 0)
      const slice = head.subarray(0, read)
      const trimmed = slice.toString('utf8', 0, Math.min(64, slice.length)).trimStart()
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        return { ok: false, code: 'scip_json_not_protobuf', reason: 'Nội dung là JSON, không phải protobuf SCIP nhị phân.' }
      }
      const firstTag = readVarint(slice, 0)
      if (!firstTag) return { ok: false, code: 'scip_invalid_protobuf', reason: 'Header protobuf SCIP không hợp lệ.' }
      const field = Math.floor(firstTag.value / 8)
      const wire = firstTag.value % 8
      if (field === 0 || ![0, 1, 2, 5].includes(wire)) {
        return { ok: false, code: 'scip_invalid_protobuf', reason: 'Wire type protobuf SCIP không hợp lệ.' }
      }
      const sha = createHash('sha256').update(slice).digest('hex')
      return { ok: true, size, sha256: sha }
    } finally {
      closeSync(fd)
    }
  }

  const data = readFileSync(filePath)
  const headText = data.subarray(0, Math.min(64, data.length)).toString('utf8').trimStart()
  if (headText.startsWith('{') || headText.startsWith('[')) {
    return { ok: false, code: 'scip_json_not_protobuf', reason: 'Nội dung là JSON, không phải protobuf SCIP nhị phân.' }
  }

  let pos = 0
  let sawKnownIndexField = false
  while (pos < data.length) {
    const tag = readVarint(data, pos)
    if (!tag) return { ok: false, code: 'scip_invalid_protobuf', reason: 'Varint tag bị cắt cụt trong tệp SCIP.' }
    pos = tag.nextPos
    const field = Math.floor(tag.value / 8)
    const wire = tag.value % 8
    if (field === 0) return { ok: false, code: 'scip_invalid_protobuf', reason: 'Số trường protobuf bằng 0 trong tệp SCIP.' }
    if (field >= 1 && field <= 3 && wire === 2) sawKnownIndexField = true
    if (wire === 0) {
      const v = readVarint(data, pos)
      if (!v) return { ok: false, code: 'scip_invalid_protobuf', reason: 'Varint giá trị bị cắt cụt trong tệp SCIP.' }
      pos = v.nextPos
    } else if (wire === 1) {
      if (pos + 8 > data.length) return { ok: false, code: 'scip_invalid_protobuf', reason: 'Trường fixed64 bị cắt cụt trong tệp SCIP.' }
      pos += 8
    } else if (wire === 2) {
      const len = readVarint(data, pos)
      if (!len || !Number.isSafeInteger(len.value) || len.value < 0 || len.nextPos + len.value > data.length) {
        return { ok: false, code: 'scip_invalid_protobuf', reason: 'Trường length-delimited vượt quá kích thước tệp SCIP.' }
      }
      pos = len.nextPos + len.value
    } else if (wire === 5) {
      if (pos + 4 > data.length) return { ok: false, code: 'scip_invalid_protobuf', reason: 'Trường fixed32 bị cắt cụt trong tệp SCIP.' }
      pos += 4
    } else {
      return { ok: false, code: 'scip_invalid_protobuf', reason: `Wire type protobuf không hỗ trợ (${wire}) trong tệp SCIP.` }
    }
  }
  if (!sawKnownIndexField) {
    return { ok: false, code: 'scip_invalid_protobuf', reason: 'Tệp không chứa metadata hoặc document SCIP hợp lệ.' }
  }
  return { ok: true, size, sha256: createHash('sha256').update(data).digest('hex') }
}

/** Tìm lệnh trên PATH của `env` (không chạy tiến trình con); trả đường dẫn tuyệt đối hoặc `undefined`. */
function findOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? ''
  if (!pathValue) return undefined
  const isWin = process.platform === 'win32'
  const extensions = isWin
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((ext) => ext.toLowerCase())
    : ['']
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue
    for (const ext of extensions) {
      const candidate = join(dir, `${name}${ext}`)
      try {
        if (!statSync(candidate).isFile()) continue
        if (!isWin) accessSync(candidate, constants.X_OK)
        return candidate
      } catch { /* thử ứng viên tiếp theo */ }
    }
  }
  return undefined
}

const isWinCmdScript = (filePath: string): boolean => /\.(cmd|bat)$/i.test(filePath)

/** Kiểm tra trạng thái đóng gói Electron an toàn cả trong môi trường Node test không có Electron. */
function isElectronPackaged(override?: boolean): boolean {
  if (typeof override === 'boolean') return override
  if (!process.versions?.electron) return false
  try {
    const req = createRequire(import.meta.url)
    const electron = req('electron') as { app?: { isPackaged?: boolean } }
    return electron.app?.isPackaged === true
  } catch {
    return false
  }
}

/**
 * Tìm tệp JS entry trong `node_modules/@sourcegraph/scip-typescript` của dự án để chạy thẳng bằng `node`
 * với `shell: false` (tránh shim `.cmd` và không tải gói từ mạng).
 */
function findLocalScipJsEntry(root: string): string | undefined {
  const pkgRoot = join(root, 'node_modules', '@sourcegraph', 'scip-typescript')
  const pkgJsonPath = join(pkgRoot, 'package.json')
  try {
    if (statSync(pkgJsonPath).isFile()) {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { bin?: string | Record<string, string> }
      const relBin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.['scip-typescript']
      if (typeof relBin === 'string' && relBin.trim()) {
        const candidate = resolve(pkgRoot, relBin)
        if (statSync(candidate).isFile() && /\.(?:js|cjs|mjs)$/i.test(candidate)) return candidate
      }
    }
  } catch { /* thử đường dẫn chuẩn bên dưới */ }
  for (const rel of ['dist/src/main.js', 'dist/main.js']) {
    const candidate = join(pkgRoot, rel)
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch { /* tiếp */ }
  }
  return undefined
}

/**
 * Bóc shim `.cmd`/`.bat` chuẩn của npm/pnpm trên Windows sang `node <entry.js>` để tuyệt đối không cần `shell: true`.
 */
export function unwrapWindowsCmdShim(
  cmdPath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): ScipBinaryResolution | null {
  if (!isWinCmdScript(cmdPath)) return { command: cmdPath, argsPrefix: [] }
  try {
    if (!statSync(cmdPath).isFile()) return null
    const text = readFileSync(cmdPath, 'utf8')
    const baseDir = dirname(cmdPath)
    // npm shim: "%_prog%"  "%dp0%\node_modules\...\main.js" %* hoặc "%~dp0\..."
    const match = text.match(/["']%(?:~?dp0|basedir)%[/\\]([^"'\r\n]+?\.(?:m?js|cjs))["']/i)
    if (!match) return null
    const scriptPath = resolve(baseDir, match[1].replace(/\\/g, '/'))
    if (!statSync(scriptPath).isFile()) return null
    const nodeBin = findOnPath('node', env) ?? (platform === 'win32' && !process.versions?.electron ? process.execPath : 'node')
    return { command: nodeBin, argsPrefix: [scriptPath] }
  } catch {
    return null
  }
}

/**
 * Phân giải binary cục bộ theo thứ tự: `opts.binary` > env `NEXGRAPH_SCIP_BIN` (chỉ khi `!isPackaged`) >
 * `@sourcegraph/scip-typescript` trong `root/node_modules` > `scip-typescript` trên PATH.
 * Tuyệt đối không rơi về `npx --yes` tải gói chưa ghim từ mạng và không chạy `.cmd`/`.bat` qua `shell: true`.
 */
export function resolveScipBinary(
  opts: Pick<ScipRunOptions, 'binary' | 'env' | 'isPackaged'> & { root?: string; platform?: NodeJS.Platform } = {}
): ScipBinaryResolution {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const packaged = isElectronPackaged(opts.isPackaged)

  const finalizeCandidate = (candidate: string, label: string): ScipBinaryResolution => {
    if (platform === 'win32' && isWinCmdScript(candidate)) {
      const unwrapped = unwrapWindowsCmdShim(candidate, env, platform)
      if (unwrapped) return unwrapped
      throw new ScipRunError(
        'scip_spawn_failed',
        `Từ chối chạy shim ${label} (${candidate}) qua shell trên Windows; hãy trỏ tới binary trực tiếp hoặc cài @sourcegraph/scip-typescript cục bộ.`,
        { fallback: true, fallbackParser: 'tree-sitter' }
      )
    }
    return { command: candidate, argsPrefix: [] }
  }

  const direct = opts.binary?.trim()
  if (direct) return finalizeCandidate(direct, 'binary')

  if (!packaged) {
    const fromEnv = env.NEXGRAPH_SCIP_BIN?.trim()
    if (fromEnv) return finalizeCandidate(fromEnv, 'NEXGRAPH_SCIP_BIN')
  }

  if (opts.root) {
    const localJs = findLocalScipJsEntry(opts.root)
    if (localJs) {
      const nodeBin = findOnPath('node', env) ?? (!process.versions?.electron ? process.execPath : 'node')
      return { command: nodeBin, argsPrefix: [localJs] }
    }
  }

  const onPath = findOnPath('scip-typescript', env)
  if (onPath) return finalizeCandidate(onPath, 'scip-typescript')

  throw new ScipRunError(
    'scip_spawn_failed',
    'Không tìm thấy scip-typescript cục bộ (không tự tải gói chưa ghim qua npx). Hãy cài @sourcegraph/scip-typescript cục bộ hoặc chọn tệp .scip có sẵn; giữ parser Tree-sitter chuẩn.',
    { fallback: true, fallbackParser: 'tree-sitter' }
  )
}

/** Tạo argv chuẩn đối chiếu `scip-typescript --help`: `index --no-global-caches --output <path>`. */
export function buildScipCommandArgs(argsPrefix: string[], outputPath: string): string[] {
  return [...argsPrefix, 'index', '--no-global-caches', '--output', outputPath]
}

/**
 * Nạp tệp `.scip` protobuf có sẵn mà KHÔNG BAO GIỜ gọi `runScipTypescript` (0 lần spawn).
 * Hoạt động trên mọi ngôn ngữ (Python/Go/Rust/TS không cần `tsconfig.json`), tách biệt rõ với nguồn JSON.
 */
export function importExistingScipIndex(scipPath: string): ScipRunResult {
  const validation = validateScipProtobuf(scipPath)
  if (!validation.ok) {
    throw new ScipRunError(validation.code, validation.reason, { fallback: true, fallbackParser: 'tree-sitter' })
  }
  return {
    indexPath: scipPath,
    binary: 'existing',
    source: 'existing',
    hash: validation.sha256,
    previousHash: validation.sha256,
    fallback: false,
    fallbackReason: null
  }
}

/** Gửi tín hiệu cho cả cây: POSIX theo nhóm tiến trình (spawn `detached`), Windows bằng taskkill /T. */
function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid === undefined) return
  if (process.platform === 'win32') {
    const args = signal === 'SIGKILL' ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/T']
    const killer = spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' })
    const fallback = (): void => { try { child.kill(signal) } catch { /* tiến trình đã thoát */ } }
    killer.once('error', fallback)
    killer.once('exit', (code) => { if (code !== 0) fallback() })
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    try { child.kill(signal) } catch { /* nhóm đã trống */ }
  }
}

const isDirectory = (path: string): boolean => {
  try { return statSync(path).isDirectory() } catch { return false }
}
const isFile = (path: string): boolean => {
  try { return statSync(path).isFile() } catch { return false }
}

/**
 * Chạy `scip-typescript index` tại `root` ra tệp tạm, xác nhận protobuf rồi đổi tên atomic sang `index.scip`.
 * Nếu `opts.existingScipPath` được cung cấp: bỏ qua sinh mới hoàn toàn (0 lần spawn).
 * Mọi lỗi/huỷ/timeout/thiếu binary giữ nguyên hash `index.scip` cũ và gắn `fallbackParser: 'tree-sitter'`.
 */
export async function runScipTypescript(root: string, opts: ScipRunOptions = {}): Promise<ScipRunResult> {
  if (opts.existingScipPath) {
    return importExistingScipIndex(opts.existingScipPath)
  }

  const targetPath = join(root, 'index.scip')
  const previousHash = sha256FileIfExists(targetPath)

  if (!isFile(join(root, 'tsconfig.json'))) {
    throw new ScipRunError('scip_no_tsconfig',
      `Chế độ SCIP cần tsconfig.json ở gốc dự án (${root}) nhưng không tìm thấy; giữ parser Tree-sitter chuẩn.`,
      { fallback: true, fallbackParser: 'tree-sitter', previousHash })
  }
  if (!isDirectory(join(root, 'node_modules'))) {
    throw new ScipRunError('scip_no_node_modules',
      `Chế độ SCIP cần node_modules ở gốc dự án (${root}) nhưng không tìm thấy; giữ parser Tree-sitter chuẩn.`,
      { fallback: true, fallbackParser: 'tree-sitter', previousHash })
  }
  if (opts.signal?.aborted) {
    throw new ScipRunError('scip_aborted',
      'Đã huỷ chạy scip-typescript trước khi bắt đầu; giữ nguyên index cũ và dùng parser Tree-sitter.',
      { fallback: true, fallbackParser: 'tree-sitter', previousHash })
  }

  // Chỉ chuyển tiếp biến hệ thống an toàn (safeProcessEnv) + override tường minh từ caller;
  // tuyệt đối không rò API key/token từ process.env sang tiến trình con chạy trong repo không tin cậy.
  const env: NodeJS.ProcessEnv = safeProcessEnv(process.env, opts.env)
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'NEXGRAPH_TOKEN') delete env[key]
  }
  const resolveEnv: NodeJS.ProcessEnv = isElectronPackaged(opts.isPackaged)
    ? env
    : { ...(process.env.NEXGRAPH_SCIP_BIN ? { NEXGRAPH_SCIP_BIN: process.env.NEXGRAPH_SCIP_BIN } : {}), ...env }
  let resolved: ScipBinaryResolution
  try {
    resolved = resolveScipBinary({ binary: opts.binary, env: resolveEnv, isPackaged: opts.isPackaged, root })
  } catch (err) {
    if (err instanceof ScipRunError) {
      throw new ScipRunError(err.code, err.message, {
        fallback: err.fallback,
        fallbackParser: err.fallbackParser,
        previousHash
      })
    }
    throw err
  }
  const nodeOptions = env.NODE_OPTIONS ?? ''
  if (!nodeOptions.includes('--max-old-space-size')) {
    env.NODE_OPTIONS = nodeOptions ? `${nodeOptions} ${HEAP_FLAG}` : HEAP_FLAG
  }

  const timeoutMs = opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
    ? Math.max(0, opts.timeoutMs)
    : DEFAULT_TIMEOUT_MS
  const tempPath = join(root, `.index.scip.tmp-${process.pid}-${randomUUID()}`)
  const argv = buildScipCommandArgs(resolved.argsPrefix, tempPath)
  const spawnImpl = opts.spawnFn ?? spawn

  return await new Promise<ScipRunResult>((resolve, reject) => {
    const child = spawnImpl(resolved.command, argv, {
      cwd: root,
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    let stderrTail = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT)
    })
    child.stdout?.on('data', () => {})

    let settled = false
    let timedOut = false
    let aborted = false
    let killTimer: NodeJS.Timeout | undefined
    let timeoutTimer: NodeJS.Timeout | undefined

    const cleanupTemp = (): void => {
      try { rmSync(tempPath, { force: true }) } catch { /* bỏ qua lỗi dọn tệp tạm */ }
    }
    const beginKill = (): void => {
      if (killTimer) return
      signalProcessTree(child, 'SIGTERM')
      killTimer = setTimeout(() => signalProcessTree(child, 'SIGKILL'), KILL_GRACE_MS)
      killTimer.unref?.()
    }
    const onAbort = (): void => {
      aborted = true
      beginKill()
    }
    const cleanup = (): void => {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      timeoutTimer = undefined
      killTimer = undefined
      opts.signal?.removeEventListener('abort', onAbort)
    }
    const settle = (finish: () => void): void => {
      if (settled) return
      settled = true
      cleanup()
      finish()
    }

    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true })
    timeoutTimer = setTimeout(() => {
      timedOut = true
      beginKill()
    }, timeoutMs)
    timeoutTimer.unref?.()

    child.once('error', (error) => {
      cleanupTemp()
      settle(() => reject(new ScipRunError('scip_spawn_failed',
        `Không chạy được ${resolved.command}: ${error.message}; giữ nguyên index cũ và fallback về Tree-sitter.${stderrTail ? `\n${stderrTail}` : ''}`,
        { fallback: true, fallbackParser: 'tree-sitter', previousHash })))
    })
    child.once('close', (code, signal) => {
      if (timedOut) {
        cleanupTemp()
        settle(() => reject(new ScipRunError('scip_timeout',
          `scip-typescript vượt quá thời gian chờ ${timeoutMs}ms; giữ nguyên index cũ và fallback về Tree-sitter.${stderrTail ? `\n${stderrTail}` : ''}`,
          { fallback: true, fallbackParser: 'tree-sitter', previousHash })))
        return
      }
      if (aborted) {
        cleanupTemp()
        settle(() => reject(new ScipRunError('scip_aborted',
          'Đã huỷ chạy scip-typescript; giữ nguyên index cũ và fallback về Tree-sitter.',
          { fallback: true, fallbackParser: 'tree-sitter', previousHash })))
        return
      }
      if (code !== 0) {
        cleanupTemp()
        settle(() => reject(new ScipRunError('scip_failed',
          `scip-typescript thoát với ${signal ? `tín hiệu ${signal}` : `mã ${code ?? 'không xác định'}`}; giữ nguyên index cũ và fallback về Tree-sitter.${stderrTail ? `\n${stderrTail}` : ''}`,
          { fallback: true, fallbackParser: 'tree-sitter', previousHash })))
        return
      }
      const validation = validateScipProtobuf(tempPath)
      if (!validation.ok) {
        cleanupTemp()
        settle(() => reject(new ScipRunError(validation.code,
          `${validation.reason} Giữ nguyên index cũ và fallback về Tree-sitter.`,
          { fallback: true, fallbackParser: 'tree-sitter', previousHash })))
        return
      }
      try {
        renameSync(tempPath, targetPath)
      } catch (swapError) {
        cleanupTemp()
        const msgText = swapError instanceof Error ? swapError.message : String(swapError)
        settle(() => reject(new ScipRunError('scip_failed',
          `Không đổi atomic được index.scip: ${msgText}; giữ nguyên index cũ và fallback về Tree-sitter.`,
          { fallback: true, fallbackParser: 'tree-sitter', previousHash })))
        return
      }
      settle(() => resolve({
        indexPath: targetPath,
        binary: resolved.command,
        source: 'generated',
        hash: validation.sha256,
        previousHash,
        fallback: false,
        fallbackReason: null
      }))
    })
  })
}

/** Điều phối đường nhập có sẵn vs sinh mới (tương thích helper cho `indexing/ipc.ts` ở M2.1-int). */
export async function prepareScipIndex(
  root: string,
  opts: ScipRunOptions & { existingScipPaths?: string[] } = {}
): Promise<ScipRunResult> {
  const existing = opts.existingScipPath?.trim()
    || opts.existingScipPaths?.map((p) => p.trim()).find(Boolean)
  if (existing) {
    return importExistingScipIndex(existing)
  }
  return runScipTypescript(root, opts)
}
