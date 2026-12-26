import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import type { IPty } from 'node-pty'
import type { TaskDefinition } from '@nexgraph/contracts/api'
import { isProtectedRel, isWithin, resolveInside } from '../../platform/project-fs'
import { userShellEnv } from '../../platform/process-env'
import { shellQuote } from './quote'
import { sanitizeTaskEnv } from './tasks'
import { UserError } from '../../platform/user-error'

const PWSH_UTF8_INIT =
  '[Console]::InputEncoding=[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding'

type PtyModule = typeof import('node-pty')
// Nạp khi mở terminal đầu tiên: module native, không cần lúc khởi động app.
let pty: PtyModule | null = null
const loadPty = async (): Promise<PtyModule> => (pty ??= await import('node-pty'))

/** Shell mặc định của người dùng, như terminal của Wu: $SHELL trên macOS/Linux, PowerShell (hoặc COMSPEC) trên Windows. */
export function defaultShell(platform = process.platform, env = process.env): { file: string; args: string[] } {
  if (platform === 'win32') {
    const pwsh = `${env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
    return existsSync(pwsh) ? { file: pwsh, args: ['-NoLogo'] } : { file: env.COMSPEC ?? 'cmd.exe', args: [] }
  }
  const shell = env.SHELL && existsSync(env.SHELL) ? env.SHELL : platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
  // Shell đăng nhập để nạp PATH của người dùng (app mở từ Finder không có PATH của shell).
  return { file: shell, args: ['-l'] }
}

/** Đường dẫn trên terminal chỉ mở được tệp thực sự nằm trong dự án (hỗ trợ cả đường dẫn tương đối và tuyệt đối trong gốc dự án). */
export function resolveTerminalPath(root: string, path: string): string | null {
  if (typeof path !== 'string' || !path || path.includes('\0')) return null
  try {
    const realRoot = realpathSync.native(root)
    let abs: string
    if (isAbsolute(path)) {
      const candidate = resolve(path)
      if (!isWithin(realRoot, candidate)) return null
      const realTarget = realpathSync.native(candidate)
      if (!isWithin(realRoot, realTarget)) return null
      const rel = relative(realRoot, realTarget)
      if (!rel || isProtectedRel(rel)) return null
      abs = realTarget
    } else {
      abs = resolveInside(realRoot, path)
    }
    return statSync(abs).isFile() ? relative(realRoot, abs).split(sep).join('/') : null
  } catch {
    return null
  }
}

export function validateTask(task: unknown): asserts task is TaskDefinition {
  if (!task || typeof task !== 'object') throw new UserError('bad_task', 'Task không hợp lệ')
  const t = task as Record<string, unknown>
  if (typeof t.label !== 'string' || typeof t.command !== 'string' || !t.command.trim() ||
    (t.type !== undefined && t.type !== 'shell' && t.type !== 'process') ||
    (t.cwd !== undefined && typeof t.cwd !== 'string') ||
    (t.args !== undefined && (!Array.isArray(t.args) || t.args.some((arg) => typeof arg !== 'string'))) ||
    (t.env !== undefined && (!t.env || typeof t.env !== 'object' || Array.isArray(t.env) || Object.values(t.env).some((v) => typeof v !== 'string')))) {
    throw new UserError('bad_task', 'Task không hợp lệ')
  }
}

function isPowerShell(shellFile: string): boolean {
  return /^(?:powershell|pwsh)(?:\.exe)?$/i.test(basename(shellFile))
}

function shellTask(shell: string, task: TaskDefinition): string[] {
  const windows = process.platform === 'win32'
  const cmd = windows && /^cmd(?:\.exe)?$/i.test(basename(shell))
  const quote = shellQuote(shell)
  const rawCmd = task.command.trimStart()
  // Trong PowerShell, chuỗi lệnh bắt đầu bằng dấu nháy ('...' hoặc "...") phải có toán tử gọi `&` mới thực thi được.
  const invoked = windows && !cmd && (rawCmd.startsWith("'") || rawCmd.startsWith('"')) ? `& ${rawCmd}` : task.command
  const command = [invoked, ...(task.args ?? []).map(quote)].join(' ')
  if (!windows) return ['-l', '-c', command]
  if (cmd) return ['/d', '/s', '/c', command]
  return ['-NoLogo', '-Command', `${PWSH_UTF8_INIT}; ${command}`]
}

export interface TerminalSink {
  data(id: number, chunk: string): void
  exit(id: number, code: number): void
}

/** Các phiên terminal (pty) của app; mỗi phiên chạy trong gốc một dự án và thuộc cửa sổ đã mở nó. */
export class TerminalManager {
  private readonly sessions = new Map<number, IPty>()
  /** Cửa sổ (webContents) đã mở từng phiên: dữ liệu chỉ gửi về đó, reload/đóng cửa sổ chỉ kill của nó. */
  private readonly owners = new Map<number, unknown>()
  private nextId = 1

  constructor(private readonly sink: TerminalSink) {}

  async create(root: string, cols: number, rows: number, task?: TaskDefinition, owner?: unknown): Promise<{ id: number; shell: string; cwd: string }> {
    if (task !== undefined) validateTask(task)
    const { spawn } = await loadPty()
    const shell = defaultShell()
    const cwd = task?.cwd ? resolveInside(root, relative(root, resolve(root, task.cwd))) : root
    const program = task?.type === 'process' ? task.command : shell.file
    const interactivePwsh = !task && process.platform === 'win32' && isPowerShell(shell.file)
    const args = task?.type === 'process'
      ? task.args ?? []
      : task
        ? shellTask(shell.file, task)
        : interactivePwsh
          ? ['-NoLogo', '-NoExit', '-Command', PWSH_UTF8_INIT]
          : shell.args
    const winUtf8Env: NodeJS.ProcessEnv = process.platform === 'win32'
      ? {
          ...(process.env.PYTHONUTF8 === undefined ? { PYTHONUTF8: '1' } : {}),
          ...(process.env.PYTHONIOENCODING === undefined ? { PYTHONIOENCODING: 'utf-8' } : {})
        }
      : {}
    let term: IPty
    try {
      term = spawn(program, args, {
        name: 'xterm-256color',
        cols: Math.max(2, Math.floor(cols) || 80),
        rows: Math.max(1, Math.floor(rows) || 24),
        cwd,
        // Shell của người dùng: giữ env người dùng (CLI aws/gh/npm của họ cần), lọc biến nguy hiểm từ task.env và NEXGRAPH_TOKEN.
        env: userShellEnv(process.env, { ...winUtf8Env, ...sanitizeTaskEnv(task?.env), TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'NexGraph' }) as Record<string, string>
      })
    } catch (error) {
      throw new UserError('terminal_spawn', `Không mở được ${program}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const id = this.nextId++
    this.sessions.set(id, term)
    this.owners.set(id, owner)
    term.onData((chunk) => this.sink.data(id, chunk))
    term.onExit(({ exitCode }) => {
      // Gửi exit trước khi quên chủ: sink tra ownerOf(id) để biết gửi về cửa sổ nào.
      try { this.sink.exit(id, exitCode) } finally {
        this.sessions.delete(id)
        this.owners.delete(id)
      }
    })
    return { id, shell: basename(program), cwd }
  }

  /** Cửa sổ đã mở phiên; undefined khi phiên không còn. */
  ownerOf(id: number): unknown {
    return this.owners.get(id)
  }

  write(id: number, data: string): void {
    try {
      this.sessions.get(id)?.write(data)
    } catch {
      /* ConPTY trên Windows có thể ném đồng bộ nếu tiến trình vừa thoát */
    }
  }

  resize(id: number, cols: number, rows: number): void {
    if (cols < 2 || rows < 1) return
    try {
      this.sessions.get(id)?.resize(Math.floor(cols), Math.floor(rows))
    } catch {
      /* Bỏ qua lỗi ConPTY khi PTY đã thoát trong lúc đổi kích thước */
    }
  }

  kill(id: number): void {
    const term = this.sessions.get(id)
    this.sessions.delete(id)
    this.owners.delete(id)
    if (!term) return
    try {
      term.kill()
    } catch {
      /* PTY đã thoát */
    }
  }

  /** Kill mọi phiên do một cửa sổ mở (cửa sổ reload/crash/đóng) — không đụng phiên cửa sổ khác. */
  killOwned(owner: unknown): void {
    const ownerId = owner && typeof owner === 'object' && 'id' in owner && typeof (owner as { id?: unknown }).id === 'number'
      ? (owner as { id: number }).id
      : undefined
    for (const [id, term] of [...this.sessions]) {
      const held = this.owners.get(id)
      const same = held === owner || (
        ownerId !== undefined && held !== null && typeof held === 'object' && 'id' in held && (held as { id?: unknown }).id === ownerId
      )
      if (!same) continue
      this.sessions.delete(id)
      this.owners.delete(id)
      try {
        term.kill()
      } catch {
        /* Tiếp tục dọn các phiên còn lại, không rò rỉ PTY */
      }
    }
  }

  killAll(): void {
    const terms = [...this.sessions.values()]
    this.sessions.clear()
    this.owners.clear()
    for (const term of terms) {
      try {
        term.kill()
      } catch {
        /* Tiếp tục dọn các phiên còn lại */
      }
    }
  }
}
