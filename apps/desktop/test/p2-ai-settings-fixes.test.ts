import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AccountService } from '../src/main/features/agent/accounts'
import { buildToolCatalog, deleteQueryTemplateFromPrefs, saveQueryTemplateToPrefs } from '../src/main/features/agent/tool-catalog'
import { bindDisabledToolsPrefs, getDisabledTools, setDisabledTools } from '../src/main/features/agent/tool-profiles'
import { ExtensionRegistry } from '../src/main/features/extensions/registry'
import { detectAgents } from '../src/main/features/integrations/detect-agents'
import { SecretStore } from '../src/main/platform/settings'

const temps: string[] = []
const makeTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  bindDisabledToolsPrefs(null)
  while (temps.length) {
    const dir = temps.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('Phase 2 Main AI/Extensions/Integrations regressions', () => {
  it('buildToolCatalog đánh dấu blockedByProfile đúng cho tool đồ thị và shell + lưu bền disabledTools', () => {
    const dir = makeTemp('ng-p2-tools-')
    const prefsPath = join(dir, 'prefs.json')
    bindDisabledToolsPrefs(() => prefsPath)
    setDisabledTools('proj-p2', ['search', 'run_process'])

    const report = buildToolCatalog({
      mode: 'edit',
      execution: { policy: 'review', allowCommands: true },
      projectId: 'proj-p2'
    })
    const searchEntry = report.tools.find((t) => t.name === 'nexgraph_search')
    const shellEntry = report.tools.find((t) => t.name === 'shell')
    expect(searchEntry?.effect).toBe('blocked')
    expect(shellEntry?.effect).toBe('blocked')

    // Re-bind để kiểm tra nạp lại từ prefs.json
    bindDisabledToolsPrefs(() => prefsPath)
    expect(getDisabledTools('proj-p2')).toEqual(['search', 'run_process'])
    setDisabledTools('proj-p2', [])
  })

  it('deleteQueryTemplateFromPrefs kiểm tra quyền sở hữu projectId', () => {
    const dir = makeTemp('ng-p2-qs-')
    const prefsPath = join(dir, 'prefs.json')
    const saved = saveQueryTemplateToPrefs(prefsPath, {
      name: 'Mẫu dự án A',
      projectId: 'proj-a',
      steps: [{ id: 's1', tool: 'search', params: { query: 'Auth', limit: 5 } }]
    })
    // Dự án khác không thể xoá mẫu của proj-a
    expect(deleteQueryTemplateFromPrefs(prefsPath, saved.id, 'proj-b')).toBe(false)
    // Đúng chủ dự án mới xoá được
    expect(deleteQueryTemplateFromPrefs(prefsPath, saved.id, 'proj-a')).toBe(true)
  })

  it('AccountService từ chối API key cho provider apiKey=false và tránh opencode-go ghi đè opencode', async () => {
    const dir = makeTemp('ng-p2-acc-')
    const secrets = new SecretStore(join(dir, 'secrets.json'), {
      available: () => true,
      encrypt: (v) => Buffer.from(v, 'utf8').toString('base64'),
      decrypt: (v) => Buffer.from(v, 'base64').toString('utf8')
    })
    const service = await AccountService.create({
      dataDir: dir,
      prefsFile: join(dir, 'prefs.json'),
      secrets,
      openExternal: () => {},
      notify: () => {},
      notice: () => {},
      modelsChanged: () => {},
      ask: async () => null
    })

    await expect(service.setApiKey('github-copilot', 'secret-token')).rejects.toThrow(/không hỗ trợ nhập API key/i)

    secrets.set('opencode', 'oc-primary-key')
    secrets.set('opencode-go', 'oc-go-key')
    const env = service.builtinProviderEnv()
    expect(env.OPENCODE_API_KEY).toBe('oc-primary-key')
  })

  it('ExtensionRegistry cài nguyên tử và chỉ lọc node_modules theo đường dẫn tương đối', async () => {
    const root = makeTemp('ng-p2-ext-')
    // Đặt thư mục nguồn bên trong thư mục cha tên node_modules để chứng minh không lọc nhầm đường dẫn tuyệt đối
    const parent = join(root, 'node_modules', 'demo-ext')
    mkdirSync(join(parent, 'node_modules'), { recursive: true })
    writeFileSync(join(parent, 'extension.json'), JSON.stringify({
      id: 'demo-ext',
      name: 'Demo Ext',
      version: '1.0.0',
      contributes: {
        commands: [{ id: 'hello', title: 'Hello', action: { type: 'insertText', text: 'hi' } }]
      }
    }))
    writeFileSync(join(parent, 'node_modules', 'ignored.txt'), 'skip')
    const reg = new ExtensionRegistry(join(root, 'installed'))
    const info = await reg.install(parent)
    expect(info.id).toBe('demo-ext')
    const listed = await reg.list()
    expect(listed.extensions.map((e) => e.id)).toEqual(['demo-ext'])
    expect(listed.errors).toEqual([])
  })

  it('detectAgents trên Windows ưu tiên USERPROFILE thay vì HOME của MSYS/Git Bash', async () => {
    const root = makeTemp('ng-p2-detect-')
    const userProfile = join(root, 'win-user')
    const msysHome = join(root, 'msys-home')
    mkdirSync(join(userProfile, '.cursor'), { recursive: true })
    mkdirSync(msysHome, { recursive: true })
    const res = await detectAgents({
      projectRoot: root,
      cmd: { command: 'nexgraph-engine', args: [] },
      dataDir: root,
      platform: 'win32',
      env: { HOME: msysHome, USERPROFILE: userProfile, PATH: '' },
      refresh: true
    })
    const cursor = res.find((item) => item.id === 'cursor')
    expect(cursor?.installed).toBe(true)
    expect(cursor?.configDir).toContain('win-user')
  })
})
