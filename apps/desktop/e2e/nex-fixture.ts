import { expect, type Locator, type Page } from '@playwright/test'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import http, { type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundledNexBinary, type E2ESession, launchApp, scrubDiagnostics } from './helpers'
import { classifyNexFailure, formatNexChildReport, installNexWrapper, newStartupErrors, readNexChildReports } from './nex-diagnostics'

type ChatMessage = {
  role?: string
  content?: string | Array<{ text?: string }> | null
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
}

type ToolDef = {
  function?: {
    name?: string
    parameters?: { properties?: Record<string, unknown> }
  }
}

const msgText = (m: ChatMessage | undefined): string =>
  typeof m?.content === 'string' ? m.content : (m?.content ?? []).map((part) => part.text ?? '').join('')

function findTool(advertised: ToolDef[] | undefined, baseName: string): ToolDef | null {
  if (!Array.isArray(advertised)) return null
  return advertised.find((item) => item.function?.name === baseName)
    ?? advertised.find((item) => item.function?.name === `nexgraph_${baseName}`)
    ?? advertised.find((item) => typeof item.function?.name === 'string' && item.function.name.endsWith(`_${baseName}`))
    ?? null
}

function buildEditCall(advertised: ToolDef[] | undefined, filePath: string, oldText: string, newText: string, suffix: string): ChatMessage {
  const def = findTool(advertised, 'edit')
  const name = def?.function?.name ?? 'edit'
  const props = def?.function?.parameters?.properties ?? {}
  if ('oldString' in props || 'newString' in props) {
    const pathKey = 'filePath' in props ? 'filePath' : 'path'
    return {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `call_edit${suffix}`, type: 'function', function: { name, arguments: JSON.stringify({ [pathKey]: filePath, oldString: oldText, newString: newText }) } }]
    }
  }
  if ('old_string' in props || 'new_string' in props) {
    const pathKey = 'file_path' in props ? 'file_path' : 'path'
    return {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `call_edit${suffix}`, type: 'function', function: { name, arguments: JSON.stringify({ [pathKey]: filePath, old_string: oldText, new_string: newText }) } }]
    }
  }
  return {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: `call_edit${suffix}`, type: 'function', function: { name, arguments: JSON.stringify({ path: filePath, oldString: oldText, newString: newText }) } }]
  }
}

/**
 * Máy chủ OpenAI-compatible siêu nhẹ trên loopback cho E2E Nex (mock provider, 100% deterministic,
 * không gọi mạng ngoài, không cần bất kỳ API key/secret nào).
 */
export async function startLoopbackLlm(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      if (!req.url?.endsWith('/chat/completions')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      const payload = JSON.parse(raw || '{}') as { messages?: ChatMessage[]; tools?: ToolDef[]; stream?: boolean }
      const messages = payload.messages ?? []
      let lastUserIdx = -1
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === 'user') { lastUserIdx = i; break }
      }
      const question = msgText(messages[lastUserIdx]).trim()
      const toolResults = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1).filter((m) => m.role === 'tool') : []

      let replyMsg: ChatMessage
      if (question.includes('E2E_ASK_CITATIONS')) {
        replyMsg = {
          role: 'assistant',
          content: 'Hàm đăng nhập nằm tại [[service.py:5-7]] và điểm vào [[app.py:5-6]]. Kiểm tra tệp không có thật [[khong-ton-tai.py:1-2]].'
        }
      } else if (question.includes('E2E_EDIT_SERVICE')) {
        replyMsg = toolResults.length === 0
          ? buildEditCall(payload.tools, 'service.py', '    return user', '    return user  # e2e-nex-approved', `_${lastUserIdx}`)
          : { role: 'assistant', content: 'Đã cập nhật [[service.py:5-7]].' }
      } else {
        replyMsg = { role: 'assistant', content: 'pong' }
      }

      if (!payload.stream) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: replyMsg }] }))
        return
      }
      const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
        `data: ${JSON.stringify({ id: 'e2e', object: 'chat.completion.chunk', created: 1, model: 'e2e-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const toolCalls = replyMsg.tool_calls?.map((tc, index) => ({ index, ...tc }))
      res.write(chunk({ role: 'assistant', content: replyMsg.content, ...(toolCalls ? { tool_calls: toolCalls } : {}) }))
      res.write(chunk({}, toolCalls ? 'tool_calls' : 'stop'))
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: async () => {
      if (!server.listening) return
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      server.closeAllConnections()
      await closed
    }
  }
}

/** Tùy chọn khởi chạy app trỏ Nex tới mock provider loopback (không secret, không mạng ngoài). */
export function nexLaunchOptions(projectName: string, baseUrl: string) {
  return {
    projectName,
    env: { NEXGRAPH_ALLOW_HTTP_PROVIDER: '1' },
    userDataPrefs: {
      aiMigrated: true,
      aiCustomProviders: [{ id: 'e2e-nex', label: 'E2E Loopback', baseUrl, model: 'e2e-model' }],
      aiSelectedModel: { provider: 'e2e-nex', id: 'e2e-model' },
      nexSelectedModel: { provider: 'e2e-nex', id: 'e2e-model' }
    }
  }
}

export function activeNexPidFiles(userDataDir: string): string[] {
  const dir = join(userDataDir, 'nex', 'pids')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => /^\d+\.json$/.test(name))
}

/** Thư mục chẩn đoán wrapper của từng phiên (null = không có wrapper, ví dụ Windows). */
const diagDirs = new WeakMap<E2ESession, string | null>()

/**
 * Mở app với Nex trỏ mock provider loopback. Trên POSIX, `NEX_OPENCODE_BIN` trỏ tới wrapper test-only bao đúng
 * binary Nex thật (cùng argv/env) để ghi exit code/signal + loại lỗi khi sidecar chết lúc khởi động trong app thật.
 * Không mồi cache, không retry; thư mục chẩn đoán bị xoá khi `session.close()` hoặc khi launch thất bại.
 */
export async function launchNexApp(projectName: string, baseUrl: string): Promise<E2ESession> {
  const base = nexLaunchOptions(projectName, baseUrl)
  const realBin = process.env.NEX_OPENCODE_BIN || bundledNexBinary()
  const diagDir = realBin ? mkdtempSync(join(tmpdir(), 'ng-nex-diag-')) : null
  const cleanup = () => { if (diagDir) rmSync(diagDir, { recursive: true, force: true, maxRetries: 3 }) }
  const wrapper = realBin && diagDir ? installNexWrapper(diagDir, realBin, process.execPath) : null
  let session: E2ESession
  try {
    session = await launchApp(wrapper ? { ...base, env: { ...base.env, NEX_OPENCODE_BIN: wrapper } } : base)
  } catch (error) {
    cleanup()
    throw error
  }
  diagDirs.set(session, wrapper ? diagDir : null)
  const close = session.close
  session.close = async () => {
    try { await close() } finally { cleanup() }
  }
  return session
}

/**
 * Chạy `body` với mock provider + app Nex; luôn đóng app và mock server kể cả khi launch hoặc body ném lỗi.
 */
export async function withNexApp(projectName: string, body: (ctx: { session: E2ESession }) => Promise<void>): Promise<void> {
  const llm = await startLoopbackLlm()
  let session: E2ESession | undefined
  try {
    session = await launchNexApp(projectName, llm.baseUrl)
    await body({ session })
  } finally {
    try {
      await session?.close()
    } finally {
      await llm.close()
    }
  }
}

const agentAlerts = (page: Page): Locator => page.locator('aside.agent-panel [role="alert"]')

/** Ảnh chụp nội dung alert hiện có (gọi TRƯỚC khi gửi tin) để phân biệt alert cũ với lỗi mới. */
export async function snapshotAgentAlerts(page: Page): Promise<string[]> {
  const items = await agentAlerts(page).all()
  const texts = await Promise.all(items.map((item) => item.innerText().catch(() => '')))
  return texts.map((text) => text.trim()).filter(Boolean)
}

/**
 * Chẩn đoán đã sanitize của sidecar Nex: loại lỗi + exit/signal (wrapper POSIX), hoặc — khi không có wrapper
 * (Windows) — chạy lại đúng binary trên bản sao cấu hình/HOME app đã sinh để lấy loại lỗi. Không in stderr thô.
 */
async function nexSidecarDiagnostics(session: E2ESession): Promise<string> {
  const dir = diagDirs.get(session) ?? null
  if (dir) {
    const reports = readNexChildReports(dir)
    return reports.length > 0 ? reports.map(formatNexChildReport).join('\n') : '(wrapper không ghi nhận tiến trình sidecar nào)'
  }
  try {
    const replay = await replayNexOnAppState(session.userDataDir, session.projectDir)
    return `replay trên cấu hình app đã sinh: ${replay}`
  } catch (error) {
    return `không chẩn đoán được: ${scrubDiagnostics(error instanceof Error ? error.message : String(error)).slice(0, 200)}`
  }
}

/**
 * Chờ `target` hiện, nhưng thất bại NGAY nếu panel Trợ lý AI hiện lỗi KHỞI ĐỘNG Nex MỚI (không có trong `baseline`,
 * không phải thông báo từ chối chủ đích) thay vì để hết 60 s rồi chỉ báo "không tìm thấy chip".
 * Không làm yếu kiểm tra: `target` vẫn phải hiện thật với đúng timeout cũ.
 */
export async function expectVisibleOrFailFast(
  session: E2ESession,
  target: Locator,
  what: string,
  opts: { timeout?: number; baseline?: readonly string[] } = {}
): Promise<void> {
  const { page } = session
  const { timeout = 60_000, baseline = [] } = opts
  let startupErrors: string[] = []
  await expect
    .poll(
      async () => {
        if (await target.isVisible()) return 'ok'
        startupErrors = newStartupErrors(await snapshotAgentAlerts(page), baseline)
        return startupErrors.length > 0 ? 'startup-error' : 'wait'
      },
      { timeout, intervals: [250], message: `Chờ ${what}` }
    )
    .not.toBe('wait')
  if (await target.isVisible()) return
  const tail = session.mainLog().split('\n').slice(-30).join('\n')
  throw new Error(
    `Không có ${what}: Nex báo lỗi khởi động — "${scrubDiagnostics(startupErrors.join(' | '))}".\n`
    + `PID sidecar còn ghi: ${JSON.stringify(activeNexPidFiles(session.userDataDir))}\n`
    + `--- chẩn đoán sidecar (đã sanitize: loại lỗi + exit info, không stderr thô) ---\n${await nexSidecarDiagnostics(session)}\n`
    + `--- đuôi log main (đã che bí mật) ---\n${tail}`
  )
}

/** Mở panel Trợ lý AI nếu đang ẩn và trả ô nhập. */
export async function openAgentComposer(page: Page): Promise<Locator> {
  const composer = page.locator('aside.agent-panel textarea[aria-label="Tin nhắn cho trợ lý AI"]')
  if (!(await composer.isVisible())) {
    await page.locator('header.ws-head button[aria-label="Ẩn/hiện trợ lý AI"]').click()
  }
  await expect(composer).toBeVisible()
  return composer
}

/**
 * Cold start thật của runtime Nex, TÁCH khỏi UI: chạy đúng `opencode serve --hostname 127.0.0.1 --port 0`
 * với HOME/XDG/OPENCODE_* cô lập trong thư mục tạm và môi trường theo allowlist (không kế thừa secret).
 * Fail-closed: thiếu binary hoặc binary thoát/không báo "server listening" trong hạn → lỗi kèm exit code, signal
 * và loại lỗi (không in stderr thô). Chỉ chạy binary đã ghim sha256 (`fetch-nex-runtime.mjs`) hoặc `NEX_OPENCODE_BIN`.
 */
export async function coldStartNexRuntime(timeoutMs = 60_000): Promise<{ elapsedMs: number; version: string }> {
  const bin = process.env.NEX_OPENCODE_BIN || bundledNexBinary()
  if (!bin || !existsSync(bin)) {
    throw new Error('Thiếu runtime Nex (apps/desktop/build-resources/opencode hoặc NEX_OPENCODE_BIN). Chạy `node apps/desktop/scripts/fetch-nex-runtime.mjs`.')
  }
  const root = mkdtempSync(join(tmpdir(), 'ng-nex-cold-'))
  try {
    const home = join(root, 'home')
    const configDir = join(home, '.config', 'opencode')
    mkdirSync(configDir, { recursive: true })
    const run = await runNexServe(bin, { root, home, configDir, cwd: root, timeoutMs })
    if (run.listening) return { elapsedMs: run.elapsedMs, version: run.version }
    throw new Error(`Cold start runtime Nex thất bại (${process.platform}/${process.arch}, version="${scrubDiagnostics(run.version)}"): ${run.summary}.`)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

type NexServeRun = { listening: boolean; elapsedMs: number; version: string; summary: string }

/**
 * Chạy `opencode serve` một lần với env allowlist + HOME/XDG/OPENCODE_* trỏ vào `home`/`configDir`.
 * Kết quả chỉ gồm trạng thái + loại lỗi + exit info (không stderr/stdout thô). Không retry; luôn kill cây tiến trình.
 */
async function runNexServe(
  bin: string,
  o: { root: string; home: string; configDir: string; cwd: string; timeoutMs: number }
): Promise<NexServeRun> {
  const { root, home, configDir } = o
  const passthrough = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC', 'PATHEXT', 'WINDIR', 'LANG']
  const env: NodeJS.ProcessEnv = {}
  for (const key of passthrough) if (process.env[key] !== undefined) env[key] = process.env[key]
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_SERVER_PASSWORD: 'e2e-preflight-not-a-secret',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1'
  })
  const versionRun = spawnSync(bin, ['--version'], { env, cwd: o.cwd, encoding: 'utf8', timeout: 30_000, windowsHide: true })
  const version = (versionRun.stdout ?? '').trim().split('\n')[0] ?? ''
  const startedAt = Date.now()
  const child = spawn(bin, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    env, cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32'
  })
  let out = ''
  let err = ''
  let spawnError = false
  child.stdout?.on('data', (c: Buffer) => { out = (out + c.toString()).slice(-8_000) })
  child.stderr?.on('data', (c: Buffer) => { err = (err + c.toString()).slice(-8_000) })
  child.once('error', () => { spawnError = true })
  const stop = () => {
    if (child.pid === undefined || child.exitCode !== null) return
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
    else { try { process.kill(-child.pid, 'SIGKILL') } catch { /* nhóm đã trống */ } }
  }
  try {
    while (Date.now() - startedAt < o.timeoutMs) {
      if (/server listening on http:\/\/127\.0\.0\.1:\d+/.test(out + err)) return { listening: true, elapsedMs: Date.now() - startedAt, version, summary: 'listening' }
      if (spawnError || child.exitCode !== null || child.signalCode !== null) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const category = classifyNexFailure(err)
    const state = spawnError
      ? 'không spawn được binary'
      : child.exitCode !== null || child.signalCode !== null
        ? `thoát exit=${child.exitCode} signal=${child.signalCode} sau ${Date.now() - startedAt}ms`
        : `quá ${o.timeoutMs}ms không báo "server listening"`
    return { listening: false, elapsedMs: Date.now() - startedAt, version, summary: `${state}; stderr=${Buffer.byteLength(err)}B loại=${category}` }
  } finally {
    stop()
  }
}

/**
 * Chẩn đoán khi không có wrapper (Windows): chạy lại đúng binary trên BẢN SAO HOME + cấu hình Nex mà app vừa sinh
 * (không đụng thư mục thật, không mồi cache trước assertion vì chỉ chạy sau khi test đã thất bại).
 */
async function replayNexOnAppState(userDataDir: string, projectDir: string): Promise<string> {
  const bin = process.env.NEX_OPENCODE_BIN || bundledNexBinary()
  if (!bin) return 'thiếu binary Nex'
  const nexRoot = join(userDataDir, 'nex')
  const projectsDir = join(nexRoot, 'projects')
  const keys = existsSync(projectsDir) ? readdirSync(projectsDir) : []
  if (keys.length === 0 || !existsSync(join(nexRoot, 'home'))) return 'app chưa sinh cấu hình Nex để replay'
  const root = mkdtempSync(join(tmpdir(), 'ng-nex-replay-'))
  try {
    cpSync(join(nexRoot, 'home'), join(root, 'home'), { recursive: true })
    cpSync(join(projectsDir, keys[0], 'config'), join(root, 'config'), { recursive: true })
    const run = await runNexServe(bin, { root, home: join(root, 'home'), configDir: join(root, 'config'), cwd: projectDir, timeoutMs: 30_000 })
    return run.summary
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
