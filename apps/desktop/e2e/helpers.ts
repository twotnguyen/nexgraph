import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NexGraphApi } from '@nexgraph/contracts/api'
import { addDataDirOwner, prepareDataDir } from './data-dir'

const APP_DIR = join(__dirname, '..')
const electronPath = require('electron') as string

export function bundledNexBinary(): string | null {
  const exe = process.platform === 'win32' ? 'opencode.exe' : 'opencode'
  const candidate = join(APP_DIR, 'build-resources', 'opencode', exe)
  return existsSync(candidate) ? candidate : null
}

/**
 * Che thông tin nhạy cảm trước khi đưa vào thông báo lỗi/log CI: đường dẫn home/tmp, token dài, giá trị `KEY=...`
 * của biến có tên bí mật và header Authorization. Không bao giờ in nguyên env hay stderr thô.
 */
export function scrubDiagnostics(text: string): string {
  let out = text
  for (const dir of [homedir(), tmpdir(), process.env.RUNNER_TEMP ?? '']) {
    if (dir && dir.length > 3) out = out.split(dir).join('<dir>')
  }
  return out
    .replace(/(authorization:?\s*(?:basic|bearer)\s+)\S+/gi, '$1<redacted>')
    .replace(/\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)[A-Z0-9_]*)=\S+/g, '$1=<redacted>')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '<redacted>')
}

const MAIN_LOG_LIMIT = 16_000

export const DEFAULT_PROJECT_NAME = 'ng-e2e-project'

export const DEFAULT_FIXTURE: Record<string, string> = {
  'app.py': [
    '"""Điểm vào mẫu cho E2E."""',
    'from service import login_user',
    '',
    '',
    'def main():',
    '    return login_user("an")',
    ''
  ].join('\n'),
  'service.py': [
    '"""Nghiệp vụ đăng nhập."""',
    'from repo import find_user',
    '',
    '',
    'def login_user(body):',
    '    user = find_user(body)',
    '    return user',
    ''
  ].join('\n'),
  'repo.py': [
    '"""Truy cập dữ liệu."""',
    '',
    '',
    'def find_user(body):',
    '    return {"name": body}',
    ''
  ].join('\n')
}

export interface E2ESession {
  app: ElectronApplication
  page: Page
  root: string
  userDataDir: string
  projectDir: string
  projectPath: string
  projectName: string
  /** Đuôi stdout/stderr của tiến trình main (đã che bí mật) để chẩn đoán khi sidecar/engine lỗi. */
  mainLog: () => string
  close: () => Promise<void>
}

export interface LaunchOptions {
  projectName?: string
  fixture?: Record<string, string>
  initGit?: boolean
  env?: Record<string, string>
  userDataPrefs?: Record<string, unknown>
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.PYTHONPATH
  delete env.PYTHONHOME
  return env
}

export async function closeApp(app: ElectronApplication): Promise<void> {
  const child = app.process()
  await Promise.race([app.close().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 15_000))])
  if (child && child.exitCode === null) child.kill('SIGKILL')
}

/**
 * Dọn tiến trình Nex còn sót của chính lượt này (wrapper chết trước con thật khi app bị đóng cứng).
 * Bản ghi PID ghi tiến trình con trực tiếp của main (wrapper ở E2E), còn tiến trình opencode thật nằm
 * trong CÙNG nhóm tiến trình đó nên phải SIGKILL cả nhóm (`-pid` trên POSIX), không chỉ một PID.
 * Chỉ đọc `<userDataDir>/nex/pids/*.json` của lượt này — tuyệt đối không quét máy.
 * Trên Windows không có nhóm POSIX: giữ nguyên SIGKILL từng PID (taskkill /T là việc của production).
 * Trả về số nhóm/PID đã gửi tín hiệu; gọi sau closeApp để lượt sau mở cùng HOME không dính SQLite locked.
 */
export function reapSessionNexOrphans(userDataDir: string): number[] {
  const dir = join(userDataDir, 'nex', 'pids')
  const killed: number[] = []
  let names: string[] = []
  try { names = readdirSync(dir).filter((name) => /^\d+\.json$/.test(name)) } catch { return [] }
  for (const name of names) {
    let pid = Number.NaN
    try { pid = Number((JSON.parse(readFileSync(join(dir, name), 'utf8')) as { pid?: unknown }).pid) } catch { continue }
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue
    try {
      // POSIX: giết cả nhóm của leader để con thật (cùng nhóm) không sót khi wrapper đã chết.
      if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL')
      else process.kill(pid, 'SIGKILL')
      killed.push(pid)
    } catch {
      try { process.kill(pid, 'SIGKILL'); killed.push(pid) } catch { /* đã thoát */ }
    }
    try { rmSync(join(dir, name), { force: true }) } catch { /* bỏ qua */ }
  }
  return killed
}

export async function launchApp(opts: LaunchOptions = {}): Promise<E2ESession> {
  const projectName = opts.projectName ?? DEFAULT_PROJECT_NAME
  const fixture = opts.fixture ?? DEFAULT_FIXTURE
  const root = mkdtempSync(join(tmpdir(), 'ng-e2e-'))
  const projectDir = join(root, projectName)
  mkdirSync(projectDir)
  const projectPath = realpathSync(projectDir)

  for (const [name, text] of Object.entries(fixture)) {
    writeFileSync(join(projectDir, name), text)
  }

  if (opts.initGit) {
    const git = (args: string[]) => execFileSync('git', args, { cwd: projectDir, stdio: 'pipe' })
    git(['init'])
    git(['config', 'user.name', 'NexGraph E2E'])
    git(['config', 'user.email', 'e2e@nexgraph.local'])
    git(['add', '.'])
    git(['commit', '-m', 'init fixture'])
  }

  const engineDataDir = process.env.NEXGRAPH_E2E_DATA_DIR ?? join(root, 'engine-data')
  await prepareDataDir(engineDataDir, { pids: [process.pid] })

  const userDataDir = join(root, 'user-data')
  if (opts.userDataPrefs) {
    mkdirSync(userDataDir, { recursive: true })
    writeFileSync(join(userDataDir, 'prefs.json'), JSON.stringify(opts.userDataPrefs, null, 2))
  }

  const env = cleanEnv()
  const bundledNex = !env.NEX_OPENCODE_BIN && !opts.env?.NEX_OPENCODE_BIN ? bundledNexBinary() : null

  const app = await electron.launch({
    executablePath: electronPath,
    args: [APP_DIR],
    timeout: 90_000,
    env: {
      ...env,
      ...(bundledNex ? { NEX_OPENCODE_BIN: bundledNex } : {}),
      ...(opts.env ?? {}),
      NEXGRAPH_DATA_DIR: engineDataDir,
      NEXGRAPH_USER_DATA_DIR: userDataDir
    }
  })

  const appPid = app.process().pid
  if (appPid !== undefined) addDataDirOwner(engineDataDir, appPid)

  let mainLogTail = ''
  const collect = (chunk: Buffer | string) => {
    mainLogTail = (mainLogTail + chunk.toString()).slice(-MAIN_LOG_LIMIT)
  }
  app.process().stdout?.on('data', collect)
  app.process().stderr?.on('data', collect)

  let page: Page
  try {
    page = await app.firstWindow()
    page.setDefaultTimeout(30_000)
    await page.waitForLoadState('domcontentloaded')

    await expect
      .poll(
        () =>
          page.evaluate(async () =>
            (window as unknown as { nexgraph: NexGraphApi }).nexgraph.engine.status().then((s) => s.state)
          ),
        { timeout: 120_000, intervals: [500] }
      )
      .toBe('ready')
  } catch (error) {
    // Không để app/sidecar mồ côi và thư mục tạm khi launch thất bại sau electron.launch; ném lại đúng lỗi gốc.
    try { await closeApp(app) } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
    throw error
  }

  return {
    app,
    page,
    root,
    userDataDir,
    projectDir,
    projectPath,
    projectName,
    mainLog: () => scrubDiagnostics(mainLogTail),
    close: async () => {
      await closeApp(app)
      // Wrapper có thể chết trước tiến trình opencode thật (SIGTERM chỉ chuyển cho con trực tiếp rồi tự thoát):
      // dọn nốt PID còn ghi trong pids/ của lượt này để không sót tiến trình giữ khoá SQLite.
      reapSessionNexOrphans(userDataDir)
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}

export async function openAndIndexProject(session: E2ESession): Promise<void> {
  const { page, projectDir, projectName } = session
  await page.evaluate(
    (path) => (window as unknown as { nexgraph: NexGraphApi }).nexgraph.project.open(path),
    projectDir
  )
  await page.reload()
  const recent = page.locator('.recent-open', { hasText: projectName })
  await expect(recent).toBeVisible()
  await recent.click()

  const workspaceTabs = page.getByRole('tablist', { name: 'Các thẻ không gian làm việc' })
  const doneHeading = page.getByRole('heading', { name: `Đã lập chỉ mục: ${projectName}` })
  await expect(doneHeading.or(workspaceTabs)).toBeVisible({ timeout: 180_000 })
  if (await doneHeading.isVisible()) {
    const explore = page.getByRole('button', { name: 'Bắt đầu khám phá' })
    if (await explore.isVisible()) await explore.click().catch(() => undefined)
  }
  await expect(workspaceTabs).toBeVisible({ timeout: 30_000 })
}
