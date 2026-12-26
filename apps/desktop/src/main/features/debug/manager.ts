import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DebugBreakpoint, DebugBreakpoints, DebugEvaluation, DebugEvent, DebugFrame, DebugLoadedSource, DebugModule, DebugScope, DebugVariable } from '@nexgraph/contracts/api'
import type { DebugFrameGeneration, DebugSnapshotPayload } from '@nexgraph/contracts/m5-extensions'
import { isProtectedRel, resolveInside } from '../../platform/project-fs'
import { safeProcessEnv } from '../../platform/process-env'
import { ADAPTERS, adapterDir, findPython, type DebugKind } from './adapters'
import { DapClient } from './dap-client'
import { launchSpec, type DebugSpec } from './launch-config'
import { captureDebugSnapshot, sanitizeDebugSourcePath, type CaptureDebugSnapshotOptions } from './snapshot'
import { UserError } from '../../platform/user-error'

const fail = (code: string, message: string) => new UserError(code, message)
const MAX_STDERR_TAIL = 4096
let sessionSeq = 0

function captureStderrTail(adapter: ChildProcess): () => string {
  let tail = ''
  adapter.stderr?.on('data', (chunk: Buffer) => {
    tail += chunk.toString('utf8')
    if (tail.length > MAX_STDERR_TAIL) tail = tail.slice(-MAX_STDERR_TAIL)
  })
  return () => tail.trim()
}

function killAdapterTree(adapter: ChildProcess | null): void {
  if (!adapter) return
  if (process.platform === 'win32' && typeof adapter.pid === 'number' && adapter.pid > 0) {
    try {
      const killer = spawn('taskkill', ['/PID', String(adapter.pid), '/T', '/F'], {
        env: safeProcessEnv(),
        stdio: 'ignore',
        windowsHide: true
      })
      killer.on('error', () => {})
      killer.unref()
    } catch {
      /* fallback below */
    }
  }
  try {
    adapter.kill()
  } catch {
    /* already exited */
  }
}

/** Adapter debug chỉ nhận biến hệ thống; `extra` là phần NexGraph tự đặt (PYTHONPATH của adapter). */
export const debugEnv = (extra: NodeJS.ProcessEnv = {}, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  safeProcessEnv(source, extra)

export const toDapBreakpoints = (breakpoints: DebugBreakpoint[]) => breakpoints.filter((bp) => bp.enabled).map((bp) => ({
  line: bp.line,
  ...(bp.condition ? { condition: bp.condition } : {}),
  ...(bp.hitCondition ? { hitCondition: bp.hitCondition } : {}),
  ...(bp.logMessage ? { logMessage: bp.logMessage } : {})
}))

export type DebugAdapterStage = 'idle' | 'starting_adapter' | 'initializing_dap' | 'configuring_breakpoints' | 'running' | 'stopped' | 'terminated'

type Session = {
  sessionId: string
  projectId: string | null
  generation: number
  activeThreadId: number
  activeFrameId: number | null
  activeFrameName: string
  activeSourcePath: string | null
  activeLine: number | null
  lastStackFrames: DebugFrame[]
  stopAbort: AbortController
  stage: DebugAdapterStage
  spec: DebugSpec
  root: string
  supportsRestart: boolean
  state: 'starting' | 'running' | 'stopped'
  supportsModules: boolean
  supportsLoadedSources: boolean
  /** Tiến trình adapter do app chạy; null khi nối TCP thẳng vào adapter của tiến trình đích (attach Python). */
  adapter: ChildProcess | null
  /** Phiên điều khiển (js-debug: phiên con do startDebugging tạo; debugpy: chính phiên gốc). */
  control: DapClient
  clients: DapClient[]
  sockets: Socket[]
  breakpoints: DebugBreakpoints
  threadWaiters: Set<(id: number | null) => void>
}

/**
 * Một phiên gỡ lỗi tại một thời điểm, như bảng Debug của Wu: chạy tệp đang mở, một cấu hình trong dự án hoặc attach vào tiến trình đang chạy
 * bằng js-debug (Node) hoặc debugpy (Python), điểm dừng theo dòng, chạy tiếp/bước qua/bước vào/bước ra, xem ngăn xếp và biến.
 */
export class DebugManager {
  private session: Session | null = null
  private readonly adapterTimeoutMs: number
  private readonly spawnImpl: typeof spawn

  constructor(
    private readonly adaptersBase: string,
    private readonly emit: (event: DebugEvent) => void,
    opts: { adapterTimeoutMs?: number; spawnImpl?: typeof spawn } = {}
  ) {
    this.adapterTimeoutMs = opts.adapterTimeoutMs ?? 20_000
    this.spawnImpl = opts.spawnImpl ?? spawn
  }

  private nextSessionId(): string {
    sessionSeq += 1
    return `dbg-${sessionSeq}-${randomUUID()}`
  }

  private createSession(init: {
    projectId: string | null
    spec: DebugSpec
    root: string
    adapter: ChildProcess | null
    control: DapClient
    clients: DapClient[]
    sockets: Socket[]
    breakpoints: DebugBreakpoints
  }): Session {
    return {
      sessionId: this.nextSessionId(),
      projectId: init.projectId,
      generation: 0,
      activeThreadId: 0,
      activeFrameId: null,
      activeFrameName: '',
      activeSourcePath: null,
      activeLine: null,
      lastStackFrames: [],
      stopAbort: new AbortController(),
      stage: 'starting_adapter',
      spec: init.spec,
      root: init.root,
      supportsRestart: false,
      supportsModules: false,
      supportsLoadedSources: false,
      state: 'starting',
      adapter: init.adapter,
      control: init.control,
      clients: init.clients,
      sockets: init.sockets,
      breakpoints: init.breakpoints,
      threadWaiters: new Set()
    }
  }

  private invalidateStopped(session: Session, nextStage: DebugAdapterStage): void {
    session.generation = (session.generation ?? 0) + 1
    session.activeThreadId = 0
    session.activeFrameId = null
    session.activeFrameName = ''
    session.activeSourcePath = null
    session.activeLine = null
    session.lastStackFrames = []
    session.stage = nextStage
    session.stopAbort?.abort()
    session.stopAbort = new AbortController()
  }

  private abs(root: string, file: string) { return resolveInside(root, file) }
  private rel(root: string, path: string): string | null {
    if (!isAbsolute(path)) return null
    const r = relative(root, path)
    if (r.startsWith('..') || isAbsolute(r)) return null
    const normalized = r.split(sep).join('/')
    return isProtectedRel(normalized) ? null : normalized
  }

  getAdapterStage(): DebugAdapterStage {
    return this.session?.stage ?? 'idle'
  }

  setProjectId(projectId: string | null): void {
    if (!this.session) return
    if (this.session.projectId !== projectId) {
      this.session.projectId = projectId
      this.invalidateStopped(this.session, this.session.stage)
    }
  }

  getGenerationInfo(): DebugFrameGeneration | null {
    const session = this.session
    if (!session || session.state !== 'stopped' || session.activeFrameId === null) return null
    return {
      project_id: session.projectId ?? '',
      session_id: session.sessionId,
      generation: session.generation,
      thread_id: session.activeThreadId,
      frame_id: session.activeFrameId,
      frame_name: session.activeFrameName,
      source_path: sanitizeDebugSourcePath(session.activeSourcePath),
      line: session.activeLine
    }
  }

  selectFrame(threadId: number, frame: DebugFrame): DebugFrameGeneration | null {
    const session = this.session
    if (!session || session.state !== 'stopped') return null
    if (session.activeThreadId && session.activeThreadId !== threadId) return null
    session.activeThreadId = threadId
    session.activeFrameId = frame.id
    session.activeFrameName = frame.name
    session.activeSourcePath = sanitizeDebugSourcePath(frame.file)
    session.activeLine = frame.line
    return this.getGenerationInfo()
  }

  /** Chụp lát cắt biến `@debug.snapshot` thuần đọc (0 lần gọi `evaluate`), khóa chặt theo thế hệ dừng. */
  async captureSnapshot(opts: CaptureDebugSnapshotOptions): Promise<DebugSnapshotPayload> {
    const session = this.session
    const source = {
      isStopped: () => this.session === session && session?.state === 'stopped',
      currentGeneration: () => (this.session === session ? this.getGenerationInfo() : null),
      scopes: (frameId: number) => this.scopes(frameId),
      variables: (variablesReference: number) => this.variables(variablesReference)
    }
    return captureDebugSnapshot(source, opts)
  }

  /** F5 mặc định: chạy tệp đang mở bằng adapter của `kind`. */
  async start(kind: DebugKind, projectRoot: string, file: string, breakpoints: DebugBreakpoints, opts?: { projectId?: string }): Promise<void> {
    await this.stop()
    // Đường dẫn thật (macOS: /var → /private/var) để khớp đường dẫn adapter trả về và đường dẫn điểm dừng.
    const root = realpathSync.native(projectRoot)
    return this.run(root, launchSpec(kind, { program: this.abs(root, file), cwd: root }), breakpoints, opts)
  }

  /** Chạy launch hoặc attach theo tham số adapter đã dựng (cấu hình trong dự án, form Attach); phiên đang có bị dừng trước. */
  async run(projectRoot: string, spec: DebugSpec, breakpoints: DebugBreakpoints, opts?: { projectId?: string }): Promise<void> {
    await this.stop()
    const root = realpathSync.native(projectRoot)
    this.emit({ type: 'state', state: 'starting' })
    try {
      const session = spec.kind === 'python'
        ? await this.startPython(root, spec, breakpoints, opts?.projectId ?? null)
        : await this.startNode(root, spec, breakpoints, opts?.projectId ?? null)
      session.adapter?.once('exit', () => this.finish(session))
      if (this.session === session && session.state === 'starting') {
        session.state = 'running'
        session.stage = 'running'
        this.emit({ type: 'state', state: 'running' })
      }
    } catch (error) {
      if (this.session) this.finish(this.session)
      else this.emit({ type: 'state', state: 'terminated' })
      throw error
    }
  }

  private wire(session: Session, client: DapClient) {
    client.onEvent = ({ event, body = {} }) => {
      // Đầu ra đến từ mọi phiên (js-debug in lệnh chạy ở phiên gốc, stdout ở phiên con).
      if (event === 'output' && typeof body.output === 'string' && body.category !== 'telemetry') return this.emit({ type: 'output', category: String(body.category ?? 'console'), text: body.output })
      // Kết thúc khi phiên gốc kết thúc: phiên con của js-debug báo terminated trước khi đầu ra cuối kịp về.
      if (event === 'terminated' && client === session.clients[0]) return this.finish(session)
      if (client !== session.control) return
      if (event === 'thread' && body.reason === 'started' && typeof body.threadId === 'number') {
        for (const waiter of session.threadWaiters) waiter(body.threadId)
      }
      if (event === 'stopped') {
        session.state = 'stopped'
        session.stage = 'stopped'
        session.generation += 1
        session.activeThreadId = Number(body.threadId ?? 0)
        session.activeFrameId = null
        session.activeFrameName = ''
        session.activeSourcePath = null
        session.activeLine = null
        session.lastStackFrames = []
        session.stopAbort?.abort()
        session.stopAbort = new AbortController()
        this.emit({ type: 'state', state: 'stopped', reason: String(body.reason ?? ''), threadId: session.activeThreadId })
      } else if (event === 'continued' && session.state !== 'running') {
        session.state = 'running'
        this.invalidateStopped(session, 'running')
        this.emit({ type: 'state', state: 'running' })
      }
    }
  }

  /** Sau sự kiện initialized: gửi điểm dừng của mọi tệp rồi configurationDone (thứ tự bắt buộc của DAP). */
  private async configure(client: DapClient, root: string, breakpoints: DebugBreakpoints) {
    for (const [file, points] of Object.entries(breakpoints)) {
      await client.request('setBreakpoints', { source: { path: this.abs(root, file) }, breakpoints: toDapBreakpoints(points) })
    }
    await client.request('configurationDone')
  }

  private waitInitialized(client: DapClient): Promise<void> {
    return new Promise((resolveInit) => {
      const prior = client.onEvent
      client.onEvent = (event) => {
        if (event.event === 'initialized') { client.onEvent = prior; resolveInit() }
        prior(event)
      }
    })
  }

  /** Chờ initialized; launch/attach bị adapter từ chối ngay (không có initialized) thì ném lỗi thay vì treo. */
  private ready(initialized: Promise<void>, started: Promise<unknown>): Promise<void> {
    return Promise.race([initialized, started.then(() => initialized)])
  }

  private async dial(host: string, port: number): Promise<Socket> {
    const socket = connect(port, host)
    await new Promise<void>((ok, err) => {
      const onConnect = () => {
        socket.off('error', onError)
        ok()
      }
      const onError = () => {
        socket.off('connect', onConnect)
        socket.destroy()
        err(fail('connect_failed', `Không kết nối được tới ${host}:${port}`))
      }
      socket.once('connect', onConnect)
      socket.once('error', onError)
    })
    // Lỗi sau khi đã nối (tiến trình đích thoát đột ngột) kết thúc phiên qua sự kiện close; không được thành ngoại lệ của main.
    socket.on('error', () => {})
    return socket
  }

  private async startPython(root: string, spec: DebugSpec, breakpoints: DebugBreakpoints, projectId: string | null): Promise<Session> {
    let adapter: ChildProcess | null = null
    let python = ''
    let client: DapClient
    const sockets: Socket[] = []
    if (spec.request === 'attach') {
      // `debugpy.listen` của tiến trình đích đã tự chạy một adapter nghe DAP trên cổng đó: nối TCP thẳng thay vì chạy adapter riêng.
      const socket = await this.dial(spec.host, spec.port)
      sockets.push(socket)
      client = new DapClient(socket, socket)
    } else {
      python = await findPython()
      adapter = this.spawnImpl(python, ['-m', 'debugpy.adapter'], {
        cwd: root, env: debugEnv({ PYTHONPATH: adapterDir(this.adaptersBase, 'python') }), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
      })
      const readStderr = captureStderrTail(adapter)
      adapter.on('error', () => {})
      if (!adapter.stdout || !adapter.stdin) {
        const detail = readStderr()
        throw fail('adapter_exit', detail ? `debugpy.adapter không mở được stdio: ${detail.slice(0, 400)}` : 'debugpy.adapter không mở được stdio')
      }
      client = new DapClient(adapter.stdout, adapter.stdin)
      adapter.stdin.on('error', () => {})
    }
    const session = this.createSession({ projectId, spec, root, adapter, control: client, clients: [client], sockets, breakpoints })
    this.session = session
    if (!adapter) sockets[0].once('close', () => this.finish(session))
    this.wire(session, client)
    session.stage = 'initializing_dap'
    const capabilities = await client.request<{ supportsRestartRequest?: boolean; supportsModulesRequest?: boolean; supportsLoadedSourcesRequest?: boolean }>('initialize', { clientID: 'nexgraph', adapterID: 'debugpy', linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path' })
    session.supportsRestart = capabilities.supportsRestartRequest === true
    session.supportsModules = capabilities.supportsModulesRequest === true
    session.supportsLoadedSources = capabilities.supportsLoadedSourcesRequest === true
    const initialized = this.waitInitialized(client)
    // debugpy chỉ trả lời launch/attach sau configurationDone: không chờ trả lời trước.
    const started = client.request(spec.request, spec.request === 'launch' ? { ...spec.args, python: [python] } : spec.args, 60_000)
    started.catch(() => {})
    await this.ready(initialized, started)
    session.stage = 'configuring_breakpoints'
    await this.configure(client, root, breakpoints)
    await started
    return session
  }

  private async startNode(root: string, spec: DebugSpec, breakpoints: DebugBreakpoints, projectId: string | null): Promise<Session> {
    const server = join(adapterDir(this.adaptersBase, 'node'), ...ADAPTERS.node.entry)
    const adapter = this.spawnImpl(process.execPath, [server, '0', '127.0.0.1'], {
      cwd: root, env: debugEnv({ ELECTRON_RUN_AS_NODE: '1' }), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
    })
    const readStderr = captureStderrTail(adapter)
    let port: number
    let rootSocket: Socket
    try {
      // BUG-09: luôn gỡ listener stdout/exit/error sau khi lấy cổng hoặc lỗi, và kill tiến trình con nếu timeout/dial lỗi.
      port = await new Promise<number>((resolvePort, reject) => {
        let text = ''
        const cleanup = () => {
          clearTimeout(timer)
          adapter.stdout?.off('data', onData)
          adapter.off('exit', onExit)
          adapter.off('error', onError)
        }
        const withStderr = (base: string) => {
          const detail = readStderr()
          return detail ? `${base}: ${detail.slice(0, 400)}` : base
        }
        const onData = (chunk: Buffer) => {
          text += chunk.toString()
          if (text.length > 65_536) text = text.slice(-4096)
          const match = /listening at .*?:(\d+)/i.exec(text)
          if (match) { cleanup(); resolvePort(Number(match[1])) }
        }
        const onExit = () => { cleanup(); reject(fail('adapter_exit', withStderr('js-debug đã dừng'))) }
        const onError = () => { cleanup(); reject(fail('adapter_exit', withStderr('js-debug đã dừng'))) }
        const timer = setTimeout(() => { cleanup(); reject(fail('adapter_timeout', withStderr('js-debug không khởi động'))) }, this.adapterTimeoutMs)
        if (!adapter.stdout) { cleanup(); reject(fail('adapter_exit', withStderr('js-debug không mở được stdout'))); return }
        adapter.stdout.on('data', onData)
        adapter.once('exit', onExit)
        adapter.once('error', onError)
      })
      adapter.on('error', () => {})
      adapter.stdout?.resume()
      rootSocket = await this.dial('127.0.0.1', port)
    } catch (error) {
      killAdapterTree(adapter)
      throw error
    }
    const open = () => this.dial('127.0.0.1', port)
    const client = new DapClient(rootSocket, rootSocket)
    const session = this.createSession({ projectId, spec, root, adapter, control: client, clients: [client], sockets: [rootSocket], breakpoints })
    this.session = session
    this.wire(session, client)
    // js-debug chạy chương trình trong phiên con: yêu cầu startDebugging → mở kết nối mới tới cùng server.
    client.onRequest = async (command, args) => {
      if (command !== 'startDebugging') throw new Error(`Không hỗ trợ ${command}`)
      const socket = await open()
      const child = new DapClient(socket, socket)
      session.sockets.push(socket)
      session.clients.push(child)
      session.control = child
      this.wire(session, child)
      const childCaps = await child.request<{ supportsModulesRequest?: boolean; supportsLoadedSourcesRequest?: boolean }>('initialize', { clientID: 'nexgraph', adapterID: 'pwa-node', linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path', supportsStartDebuggingRequest: true })
      session.supportsModules = childCaps.supportsModulesRequest === true
      session.supportsLoadedSources = childCaps.supportsLoadedSourcesRequest === true
      const initialized = this.waitInitialized(child)
      const configuration = (args.configuration ?? {}) as Record<string, unknown>
      const started = child.request(args.request === 'attach' ? 'attach' : 'launch', configuration, 60_000)
      started.catch(() => {})
      await this.ready(initialized, started)
      await this.configure(child, root, session.breakpoints)
      return {}
    }
    session.stage = 'initializing_dap'
    const capabilities = await client.request<{ supportsRestartRequest?: boolean; supportsModulesRequest?: boolean; supportsLoadedSourcesRequest?: boolean }>('initialize', { clientID: 'nexgraph', adapterID: 'pwa-node', linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path', supportsStartDebuggingRequest: true })
    session.supportsRestart = capabilities.supportsRestartRequest === true
    session.supportsModules = capabilities.supportsModulesRequest === true
    session.supportsLoadedSources = capabilities.supportsLoadedSourcesRequest === true
    const initialized = this.waitInitialized(client)
    // Như Wu: js-debug luôn nhận cwd (mặc định gốc dự án), kể cả attach.
    const launched = client.request(spec.request, { cwd: root, ...spec.args }, 60_000)
    launched.catch(() => {})
    await this.ready(initialized, launched)
    session.stage = 'configuring_breakpoints'
    await client.request('configurationDone')
    await launched
    return session
  }

  private active(): Session {
    if (!this.session) throw fail('no_session', 'Không có phiên gỡ lỗi nào')
    return this.session
  }

  async setBreakpoints(file: string, points: DebugBreakpoint[]): Promise<void> {
    const session = this.session
    if (!session) return
    const path = this.abs(session.root, file)
    session.breakpoints = { ...session.breakpoints, [file]: points }
    await session.control.request('setBreakpoints', { source: { path }, breakpoints: toDapBreakpoints(points) })
  }

  async step(action: 'continue' | 'next' | 'stepIn' | 'stepOut', threadId: number): Promise<void> {
    const session = this.active()
    session.state = 'running'
    this.invalidateStopped(session, 'running')
    this.emit({ type: 'state', state: 'running' })
    try { await session.control.request(action, { threadId }) }
    catch (error) {
      if (this.session === session && session.state === 'running') {
        session.state = 'stopped'
        session.stage = 'stopped'
        session.generation += 1
        session.activeThreadId = threadId
        session.stopAbort = new AbortController()
        this.emit({ type: 'state', state: 'stopped', threadId })
      }
      throw error
    }
  }

  async pause(): Promise<void> {
    const session = this.active()
    let notify: (id: number | null) => void = () => {}
    const started = new Promise<number | null>((resolveThread) => { notify = resolveThread })
    session.threadWaiters.add(notify)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const body = await session.control.request<{ threads?: { id: number }[] }>('threads')
      const threadId = body.threads?.[0]?.id ?? await Promise.race([
        started,
        new Promise<null>((resolveTimeout) => { timer = setTimeout(() => resolveTimeout(null), 30_000) })
      ])
      if (threadId === null || this.session !== session) throw fail('no_thread', 'Không tìm thấy luồng đang chạy')
      await session.control.request('pause', { threadId })
    } finally {
      session.threadWaiters.delete(notify)
      if (timer) clearTimeout(timer)
    }
  }

  async restart(): Promise<void> {
    const session = this.active()
    // Attach không có tiến trình do app chạy để khởi động lại: nối lại từ cấu hình cũ.
    if (session.supportsRestart && session.spec.request === 'launch') {
      session.state = 'starting'
      this.invalidateStopped(session, 'starting_adapter')
      this.emit({ type: 'state', state: 'starting' })
      try {
        await session.clients[0].request('restart', {})
        if (this.session === session && session.state === 'starting') {
          session.state = 'running'
          session.stage = 'running'
          this.emit({ type: 'state', state: 'running' })
        }
        return
      } catch {
        // Adapter có thể báo hỗ trợ nhưng từ chối restart; chạy lại từ cấu hình cũ.
      }
    }
    await this.run(session.root, session.spec, session.breakpoints, session.projectId ? { projectId: session.projectId } : undefined)
  }

  async evaluate(expression: string, frameId: number, context: 'watch' | 'repl'): Promise<DebugEvaluation> {
    const session = this.active()
    if (session.state && session.state !== 'stopped') throw fail('not_stopped', 'Phiên gỡ lỗi không ở trạng thái dừng')
    const gen = session.generation ?? 0
    const signal = session.stopAbort?.signal
    const body = await session.control.request<{ result: string; variablesReference?: number }>(
      'evaluate',
      { expression, frameId, context },
      30_000,
      signal
    )
    if (this.session !== session || (session.generation ?? 0) !== gen || (session.state && session.state !== 'stopped')) {
      throw fail('stale_generation', 'Thế hệ dừng đã thay đổi trước khi nhận kết quả evaluate')
    }
    return { result: body.result, variablesReference: body.variablesReference ?? 0 }
  }

  async stackTrace(threadId: number): Promise<DebugFrame[]> {
    const session = this.active()
    if (session.state && session.state !== 'stopped') throw fail('not_stopped', 'Phiên gỡ lỗi không ở trạng thái dừng')
    const gen = session.generation ?? 0
    const signal = session.stopAbort?.signal
    const body = await session.control.request<{ stackFrames?: { id: number; name: string; line: number; column: number; source?: { path?: string } }[] }>(
      'stackTrace',
      { threadId, startFrame: 0, levels: 50 },
      30_000,
      signal
    )
    if (this.session !== session || (session.generation ?? 0) !== gen || (session.state && session.state !== 'stopped')) {
      throw fail('stale_generation', 'Thế hệ dừng đã thay đổi trước khi nhận stackTrace')
    }
    const frames = (body.stackFrames ?? []).map((f) => ({ id: f.id, name: f.name, line: f.line, column: f.column, file: f.source?.path ? this.rel(session.root, resolve(f.source.path)) : null }))
    session.lastStackFrames = frames
    if (session.activeFrameId === null && frames.length > 0) {
      const top = frames.find((f) => f.file) ?? frames[0]
      session.activeThreadId = threadId
      session.activeFrameId = top.id
      session.activeFrameName = top.name
      session.activeSourcePath = sanitizeDebugSourcePath(top.file)
      session.activeLine = top.line
    }
    return frames
  }

  async scopes(frameId: number): Promise<DebugScope[]> {
    const session = this.active()
    if (session.state && session.state !== 'stopped') throw fail('not_stopped', 'Phiên gỡ lỗi không ở trạng thái dừng')
    const gen = session.generation ?? 0
    const signal = session.stopAbort?.signal
    const body = await session.control.request<{ scopes?: { name: string; variablesReference: number; expensive?: boolean }[] }>('scopes', { frameId }, 30_000, signal)
    if (this.session !== session || (session.generation ?? 0) !== gen || (session.state && session.state !== 'stopped')) {
      throw fail('stale_generation', 'Thế hệ dừng đã thay đổi trước khi nhận scopes')
    }
    const matched = session.lastStackFrames.find((f) => f.id === frameId)
    if (matched) {
      this.selectFrame(session.activeThreadId, matched)
    } else {
      session.activeFrameId = frameId
    }
    return (body.scopes ?? []).map((s) => ({ name: s.name, variablesReference: s.variablesReference, expensive: !!s.expensive }))
  }

  async variables(variablesReference: number): Promise<DebugVariable[]> {
    const session = this.active()
    if (session.state && session.state !== 'stopped') throw fail('not_stopped', 'Phiên gỡ lỗi không ở trạng thái dừng')
    const gen = session.generation ?? 0
    const signal = session.stopAbort?.signal
    const body = await session.control.request<{ variables?: { name: string; value: string; type?: string; variablesReference: number }[] }>('variables', { variablesReference }, 30_000, signal)
    if (this.session !== session || (session.generation ?? 0) !== gen || (session.state && session.state !== 'stopped')) {
      throw fail('stale_generation', 'Thế hệ dừng đã thay đổi trước khi nhận variables')
    }
    return (body.variables ?? []).map((v) => ({ name: v.name, value: v.value, type: v.type ?? '', variablesReference: v.variablesReference }))
  }

  /** Chỉ hỏi adapter có khai báo capability tương ứng; lỗi coi như danh sách rỗng và báo nhẹ. */
  async modules(): Promise<DebugModule[]> {
    const session = this.active()
    if (!session.supportsModules) return []
    try {
      const body = await session.control.request<{ modules?: { id: number | string; name: string; path?: string | null; version?: string | null }[] }>('modules')
      return (body.modules ?? []).map((m) => ({ id: m.id, name: m.name, path: m.path ?? null, version: m.version ?? null }))
    } catch (error) {
      this.emit({ type: 'notice', target: 'modules', code: 'debug.modules_failed', detail: error instanceof Error ? error.message : String(error) })
      return []
    }
  }

  async loadedSources(): Promise<DebugLoadedSource[]> {
    const session = this.active()
    if (!session.supportsLoadedSources) return []
    try {
      const body = await session.control.request<{ sources?: { name?: string; path?: string | null; sourceReference?: number }[] }>('loadedSources')
      return body.sources ?? []
    } catch (error) {
      this.emit({ type: 'notice', target: 'loadedSources', code: 'debug.sources_failed', detail: error instanceof Error ? error.message : String(error) })
      return []
    }
  }

  private finish(session: Session) {
    if (this.session !== session) return
    this.invalidateStopped(session, 'terminated')
    this.session = null
    for (const waiter of session.threadWaiters) waiter(null)
    session.threadWaiters.clear()
    for (const client of session.clients) client.close('Phiên gỡ lỗi đã kết thúc')
    for (const socket of session.sockets) socket.destroy()
    killAdapterTree(session.adapter)
    this.emit({ type: 'state', state: 'terminated' })
  }

  async stop(): Promise<void> {
    const session = this.session
    if (!session) return
    // Attach chỉ ngắt kết nối: tiến trình đích không do app chạy nên không được tắt.
    await Promise.race([session.control.request('disconnect', { terminateDebuggee: session.spec.request === 'launch' }, 3_000).catch(() => {}), new Promise((r) => setTimeout(r, 3_000))])
    this.finish(session)
  }
}
