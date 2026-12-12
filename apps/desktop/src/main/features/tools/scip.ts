/**
 * Chạy `scip-typescript` để tạo `index.scip` ở gốc dự án (W4.2, chế độ chính xác SCIP).
 * Chỉ đọc kết quả: tiến trình con ghi `index.scip`, engine tự nạp khi `precision_mode='scip'`.
 * Runner không tự lùi về chế độ chuẩn khi lỗi — người dùng đã chọn SCIP tường minh ở hộp thoại tuỳ chọn.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

export interface ScipRunOptions {
  timeoutMs?: number
  signal?: AbortSignal
  binary?: string
  env?: NodeJS.ProcessEnv
}

export interface ScipBinaryResolution {
  command: string
  argsPrefix: string[]
}

export interface ScipRunResult {
  indexPath: string
  binary: string
}

export type ScipErrorCode =
  | 'scip_no_tsconfig'
  | 'scip_no_node_modules'
  | 'scip_spawn_failed'
  | 'scip_failed'
  | 'scip_timeout'
  | 'scip_aborted'
  | 'scip_no_output'

export class ScipRunError extends Error {
  readonly code: ScipErrorCode
  constructor(code: ScipErrorCode, message: string) {
    super(message)
    this.name = 'ScipRunError'
    this.code = code
  }
}

const DEFAULT_TIMEOUT_MS = 300_000
const KILL_GRACE_MS = 3_000
const STDERR_TAIL_LIMIT = 8 * 1024
const HEAP_FLAG = '--max-old-space-size=4096'

/** Tìm lệnh trên PATH của `env` (không chạy tiến trình con); trả đường dẫn tuyệt đối hoặc tên trần nếu không thấy. */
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

/**
 * Phân giải binary theo thứ tự: `opts.binary` > env `NEXGRAPH_SCIP_BIN` > `scip-typescript` trên PATH >
 * `npx --yes @sourcegraph/scip-typescript` (tải theo yêu cầu, npx tự cache sau lần đầu).
 */
export function resolveScipBinary(opts: Pick<ScipRunOptions, 'binary' | 'env'> = {}): ScipBinaryResolution {
  const direct = opts.binary?.trim()
  if (direct) return { command: direct, argsPrefix: [] }
  const env = opts.env ?? process.env
  const fromEnv = env.NEXGRAPH_SCIP_BIN?.trim()
  if (fromEnv) return { command: fromEnv, argsPrefix: [] }
  const onPath = findOnPath('scip-typescript', env)
  if (onPath) return { command: onPath, argsPrefix: [] }
  const npx = process.platform === 'win32' ? findOnPath('npx', env) : undefined
  return { command: npx ?? 'npx', argsPrefix: ['--yes', '@sourcegraph/scip-typescript'] }
}

/** Gửi tín hiệu cho cả cây: POSIX theo nhóm tiến trình (spawn `detached`), Windows bằng taskkill /T. */
function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid === undefined) return
  if (process.platform === 'win32') {
    // SIGTERM: taskkill không /F để tiến trình tự tắt; SIGKILL: /F ép chết cả cây.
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
 * Chạy scip-typescript tại `root`. Thiếu `tsconfig.json`/`node_modules` → ném `ScipRunError` có `code` riêng;
 * chạy xong phải có `index.scip` > 0 byte. Timeout/huỷ: SIGTERM cả cây, chờ 3s rồi SIGKILL.
 */
export async function runScipTypescript(root: string, opts: ScipRunOptions = {}): Promise<ScipRunResult> {
  if (!isFile(join(root, 'tsconfig.json'))) {
    throw new ScipRunError('scip_no_tsconfig',
      `Chế độ SCIP cần tsconfig.json ở gốc dự án (${root}) nhưng không tìm thấy. Hãy tạo tsconfig.json hoặc chọn chế độ Chuẩn (Tree-sitter).`)
  }
  if (!isDirectory(join(root, 'node_modules'))) {
    throw new ScipRunError('scip_no_node_modules',
      `Chế độ SCIP cần node_modules ở gốc dự án (${root}) nhưng không tìm thấy. Hãy chạy cài đặt gói (ví dụ npm install) hoặc chọn chế độ Chuẩn (Tree-sitter).`)
  }
  if (opts.signal?.aborted) {
    throw new ScipRunError('scip_aborted', 'Đã huỷ chạy scip-typescript trước khi bắt đầu.')
  }

  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env }
  const resolved = resolveScipBinary({ binary: opts.binary, env })
  // Giới hạn heap đặt qua NODE_OPTIONS chứ không qua argv: cả binary trực tiếp (script node qua shebang)
  // lẫn `npx` đều khởi động tiến trình node mới và thừa hưởng biến này; một cờ `--max-old-space-size`
  // đứng trong argv sẽ bị scip-typescript hiểu lầm là đối số của nó.
  const nodeOptions = env.NODE_OPTIONS ?? ''
  if (!nodeOptions.includes('--max-old-space-size')) {
    env.NODE_OPTIONS = nodeOptions ? `${nodeOptions} ${HEAP_FLAG}` : HEAP_FLAG
  }

  const timeoutMs = opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
    ? Math.max(0, opts.timeoutMs)
    : DEFAULT_TIMEOUT_MS

  // tsconfig chưa có lib es2024 (Promise.withResolvers) — xem features/files/text-search.ts inWorker.
  return await new Promise<ScipRunResult>((resolve, reject) => {
    const child = spawn(resolved.command, [...resolved.argsPrefix, '--no-global-caches'], {
      cwd: root,
      env,
      windowsHide: true,
      // Nhóm tiến trình riêng (ngoài Windows) để SIGTERM/SIGKILL diệt được cả cây con.
      detached: process.platform !== 'win32',
      // `./x.cmd` trên Windows không spawn trực tiếp được qua CreateProcess, phải qua shell.
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved.command),
      stdio: ['ignore', 'pipe', 'pipe']
    })

    let stderrTail = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT)
    })
    // Hút stdout để pipe không nghẽn; đầu ra chuẩn không dùng cho thông điệp lỗi.
    child.stdout?.on('data', () => {})

    let settled = false
    let timedOut = false
    let aborted = false
    let killTimer: NodeJS.Timeout | undefined
    let timeoutTimer: NodeJS.Timeout | undefined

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
      settle(() => reject(new ScipRunError('scip_spawn_failed',
        `Không chạy được ${resolved.command}: ${error.message}${stderrTail ? `\n${stderrTail}` : ''}`)))
    })
    child.once('close', (code, signal) => {
      if (timedOut) {
        settle(() => reject(new ScipRunError('scip_timeout',
          `scip-typescript vượt quá thời gian chờ ${timeoutMs}ms và đã bị dừng.${stderrTail ? `\n${stderrTail}` : ''}`)))
        return
      }
      if (aborted) {
        settle(() => reject(new ScipRunError('scip_aborted', 'Đã huỷ chạy scip-typescript.')))
        return
      }
      if (code !== 0) {
        settle(() => reject(new ScipRunError('scip_failed',
          `scip-typescript thoát với ${signal ? `tín hiệu ${signal}` : `mã ${code ?? 'không xác định'}`}.${stderrTail ? `\n${stderrTail}` : ''}`)))
        return
      }
      const indexPath = join(root, 'index.scip')
      let size = 0
      try { size = statSync(indexPath).size } catch { size = 0 }
      if (size <= 0 || !existsSync(indexPath)) {
        settle(() => reject(new ScipRunError('scip_no_output',
          `scip-typescript chạy xong nhưng không tạo index.scip hợp lệ tại ${root}.`)))
        return
      }
      settle(() => resolve({ indexPath, binary: resolved.command }))
    })
  })
}
