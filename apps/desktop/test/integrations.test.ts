import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  PROGRESSIVE_REFERENCES, agentsMdBlock, applyIntegration, applyPlatform, applyUninstall, planIntegration, planPlatform, planUninstall
} from '../src/main/features/integrations/integrations'
import { mcpGlobalStdioConfig } from '../src/main/features/integrations/mcp-http'
import { skillMarkdown } from '../src/main/features/agent/skill'

const cmd = { command: '/Apps/NexGraph/engine', args: [] as string[] }
const dataDir = '/data dir'
// Junction trên Windows kiểm cùng đường resolveInside và không đòi quyền tạo symlink.
const linkType = process.platform === 'win32' ? 'junction' : 'dir'
let root: string
beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'ng-int-')), 'Đồ án', 'demo app')
  mkdirSync(join(root, '.cursor'), { recursive: true })
  root = realpathSync.native(root)
})
const args = (r: string): string[] => ['mcp', '--project', r, '--data-dir', dataDir]
// A4-F3: env chặn PYTHONPATH/PYTHONHOME của shell cha cho mọi client.
const guard = { PYTHONPATH: '', PYTHONHOME: '', PYTHONNOUSERSITE: '1' }
type Target = 'claude' | 'agents-md'
const pick = (target: Target) => (target === 'claude' ? { agent: 'claude' as const, part: 'skill' } : { agent: 'agents' as const, part: 'rules' })
const planSkill = (target: Target, r: string) => planPlatform(pick(target).agent, r, cmd, dataDir).find((p) => p.part === pick(target).part)!
const applySkill = (target: Target, r: string) => {
  const p = planSkill(target, r)
  if (p.status === 'invalid') throw Object.assign(new Error('invalid'), { code: 'invalid_config' })
  applyPlatform(pick(target).agent, r, cmd, dataDir)
  return p
}

describe('integrations', () => {
  it('tệp chưa có: status new, nội dung đúng định dạng từng agent; plan không ghi', () => {
    const p = planIntegration('claude', root, cmd, dataDir)
    expect(p).toMatchObject({ path: join(root, '.mcp.json'), exists: false, status: 'new' })
    expect(JSON.parse(p.after)).toEqual({ mcpServers: { nexgraph: { type: 'stdio', command: '/Apps/NexGraph/engine', args: args(root), env: guard } } })
    expect(JSON.parse(planIntegration('vscode', root, cmd, dataDir).after).servers.nexgraph.type).toBe('stdio')
    expect(JSON.parse(planIntegration('opencode', root, cmd, dataDir).after).mcp.servers.nexgraph)
      .toEqual({ type: 'local', command: ['/Apps/NexGraph/engine', ...args(root)], environment: guard })
    expect(existsSync(join(root, '.mcp.json'))).toBe(false)
  })

  // A4-F3: PYTHONPATH/PYTHONHOME của shell cha lọt vào MCP server → ImportError pydantic_core.
  it('cấu hình MCP sinh kèm env chặn PYTHONPATH/PYTHONHOME và tắt site người dùng', () => {
    for (const agent of ['claude', 'cursor', 'vscode', 'gemini', 'kiro'] as const) {
      const cfg = JSON.parse(planIntegration(agent, root, cmd, dataDir).after)
      const servers = cfg.mcpServers ?? cfg.servers
      expect(servers.nexgraph.env, agent).toEqual(guard)
    }
    const opencode = JSON.parse(planIntegration('opencode', root, cmd, dataDir).after)
    expect(opencode.mcp.servers.nexgraph.environment).toEqual(guard)
    expect(opencode.mcp.servers.nexgraph.env).toBeUndefined() // OpenCode dùng tên trường environment
    const codex = planIntegration('codex', root, cmd, dataDir).after
    expect(codex).toContain('[mcp_servers.nexgraph.env]')
    expect(codex).toContain('PYTHONPATH = ""')
    expect(codex).toContain('PYTHONNOUSERSITE = "1"')
  })

  it('OpenCode V2: dùng cấu hình .opencode hiện có, giữ server và timeout, thay cấu hình NexGraph cũ', () => {
    const file = join(root, '.opencode', 'opencode.jsonc')
    const lowerPriority = join(root, '.opencode', 'opencode.json')
    mkdirSync(join(root, '.opencode'))
    writeFileSync(lowerPriority, '{"model":"provider/default"}\n')
    const other = { type: 'remote', url: 'https://example.com/mcp' }
    writeFileSync(file, JSON.stringify({
      model: 'provider/model',
      mcp: { timeout: { startup: 7000 }, servers: { other }, nexgraph: { type: 'local', command: ['old'] } }
    }))
    const plan = applyIntegration('opencode', root, cmd, dataDir)
    expect(plan).toMatchObject({ status: 'update', path: file })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      model: 'provider/model',
      mcp: {
        timeout: { startup: 7000 },
        servers: { other, nexgraph: { type: 'local', command: [cmd.command, ...args(root)], environment: guard } }
      }
    })
    expect(planIntegration('opencode', root, cmd, dataDir).status).toBe('up_to_date')
    expect(readFileSync(lowerPriority, 'utf8')).toBe('{"model":"provider/default"}\n')
    expect(existsSync(join(root, 'opencode.json'))).toBe(false)
  })

  it('OpenCode V1: thêm NexGraph trực tiếp vào cấu hình đang có và giữ server khác', () => {
    const file = join(root, 'opencode.json')
    const other = { type: 'remote', url: 'https://example.com/mcp', enabled: false }
    writeFileSync(file, JSON.stringify({ mcp: { other } }))
    const plan = applyIntegration('opencode', root, cmd, dataDir)
    expect(plan.status).toBe('add')
    expect(JSON.parse(plan.snippet)).toEqual({ mcp: { nexgraph: { type: 'local', command: [cmd.command, ...args(root)], environment: guard } } })
    expect(JSON.parse(readFileSync(file, 'utf8')).mcp).toEqual({ other, ...JSON.parse(plan.snippet).mcp })
  })

  it('OpenCode: không ghi đè cấu hình JSONC có chú thích và cho sao chép mục V2', () => {
    const file = join(root, 'opencode.jsonc')
    const text = '{ // dùng tài khoản riêng\n "mcp": { "servers": {} },\n}\n'
    writeFileSync(file, text)
    const plan = planIntegration('opencode', root, cmd, dataDir)
    expect(plan).toMatchObject({ status: 'invalid', path: file })
    expect(JSON.parse(plan.snippet).mcp.servers.nexgraph.type).toBe('local')
    expect(() => applyIntegration('opencode', root, cmd, dataDir)).toThrow(expect.objectContaining({ code: 'invalid_config' }))
    expect(readFileSync(file, 'utf8')).toBe(text)
  })

  it('OpenCode: thư mục cấu hình trỏ ra ngoài dự án bị chặn', () => {
    const external = mkdtempSync(join(tmpdir(), 'ng-int-opencode-out-'))
    const file = join(external, 'opencode.json')
    writeFileSync(file, '{}')
    symlinkSync(external, join(root, '.opencode'), linkType)
    expect(() => applyIntegration('opencode', root, cmd, dataDir)).toThrow(expect.objectContaining({ code: 'outside_project' }))
    expect(readFileSync(file, 'utf8')).toBe('{}')
  })

  it('tệp đã có server khác: giữ nguyên mọi khoá và thứ tự, chỉ thêm nexgraph', () => {
    writeFileSync(join(root, '.mcp.json'), '{"$schema":"x","mcpServers":{"other":{"command":"o"}},"extra":[1,2]}')
    const p = applyIntegration('claude', root, cmd, dataDir)
    expect(p.status).toBe('add')
    const after = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'))
    expect(Object.keys(after)).toEqual(['$schema', 'mcpServers', 'extra'])
    expect(after.mcpServers.other).toEqual({ command: 'o' })
    expect(Object.keys(after.mcpServers)).toEqual(['other', 'nexgraph'])
  })

  it('đã cài đúng: up_to_date và không ghi lại tệp; lệnh cũ khác: update', () => {
    applyIntegration('claude', root, cmd, dataDir)
    const file = join(root, '.mcp.json')
    const old = new Date(2020, 0, 1)
    utimesSync(file, old, old)
    expect(applyIntegration('claude', root, cmd, dataDir).status).toBe('up_to_date')
    expect(statSync(file).mtime.getTime()).toBe(old.getTime())
    expect(planIntegration('claude', root, { command: '/new/engine', args: [] }, dataDir).status).toBe('update')
  })

  it('JSON hỏng hoặc có chú thích: invalid, apply ném invalid_config, tệp không đổi một byte', () => {
    const text = '{ // ghi chú\n "mcpServers": {} }'
    writeFileSync(join(root, '.cursor/mcp.json'), text)
    expect(planIntegration('cursor', root, cmd, dataDir).status).toBe('invalid')
    expect(() => applyIntegration('cursor', root, cmd, dataDir)).toThrow(expect.objectContaining({ code: 'invalid_config' }))
    expect(readFileSync(join(root, '.cursor/mcp.json'), 'utf8')).toBe(text)
  })

  it('khoá chứa có nhưng không phải object (mcpServers: []): invalid', () => {
    writeFileSync(join(root, '.mcp.json'), '{"mcpServers":[]}')
    expect(planIntegration('claude', root, cmd, dataDir).status).toBe('invalid')
  })

  it('ghi tạo thư mục cha còn thiếu', () => {
    applyIntegration('vscode', root, cmd, dataDir)
    expect(existsSync(join(root, '.vscode', 'mcp.json'))).toBe(true)
  })

  it('codex: chưa có .codex/config.toml → new, TOML có lệnh engine và tham số mcp --project', () => {
    const p = planIntegration('codex', root, cmd, dataDir)
    expect(p).toMatchObject({ agent: 'codex', exists: false, status: 'new' })
    expect(p.path.replace(/\\/g, '/').endsWith('/.codex/config.toml')).toBe(true) // Windows dùng \
    expect(p.after).toBe('[mcp_servers.nexgraph]\ncommand = "/Apps/NexGraph/engine"\nargs = ["mcp", "--project", ' + JSON.stringify(root) + ', "--data-dir", ' + JSON.stringify(dataDir) + ']\n\n[mcp_servers.nexgraph.env]\nPYTHONPATH = ""\nPYTHONHOME = ""\nPYTHONNOUSERSITE = "1"\n')
    expect(p.snippet).toBe(p.after)
    expect(existsSync(join(root, '.codex', 'config.toml'))).toBe(false)
  })

  it('codex: tệp TOML đã có → invalid, apply ném invalid_config, tệp không đổi một byte', () => {
    const text = '[mcp_servers.other]\ncommand = "o"\n'
    mkdirSync(join(root, '.codex'), { recursive: true })
    writeFileSync(join(root, '.codex/config.toml'), text)
    const p = planIntegration('codex', root, cmd, dataDir)
    expect(p).toMatchObject({ status: 'invalid', exists: true, after: '' })
    expect(p.snippet).toContain('[mcp_servers.nexgraph]')
    expect(() => applyIntegration('codex', root, cmd, dataDir)).toThrow(expect.objectContaining({ code: 'invalid_config' }))
    expect(readFileSync(join(root, '.codex/config.toml'), 'utf8')).toBe(text)
  })

  it('planSkill claude: chưa có → new với SKILL.md; trùng → up_to_date; khác → invalid không ghi đè', () => {
    const skill = skillMarkdown()
    const p = planSkill('claude', root)
    expect(p).toMatchObject({ agent: 'claude', exists: false, status: 'new', after: skill })
    expect(p.path.replace(/\\/g, '/').endsWith('/.claude/skills/nexgraph/SKILL.md')).toBe(true) // Windows dùng \
    expect(existsSync(p.path)).toBe(false)
    applySkill('claude', root)
    expect(readFileSync(p.path, 'utf8')).toBe(skill)
    expect(planSkill('claude', root).status).toBe('up_to_date')
    writeFileSync(p.path, '# khác\n')
    const p2 = planSkill('claude', root)
    expect(p2).toMatchObject({ status: 'invalid', exists: true, after: '' }) // không ghi đè skill của người dùng (spec §5.5)
    expect(p2.snippet).toBe(skill)
    expect(() => applySkill('claude', root)).toThrow(expect.objectContaining({ code: 'invalid_config' }))
    expect(readFileSync(p.path, 'utf8')).toBe('# khác\n')
  })

  it('planSkill agents-md: chưa có → tệp chỉ gồm khối; chạy hai lần không nhân đôi; ngoài khối giữ nguyên từng byte', () => {
    expect(planSkill('agents-md', root).status).toBe('new')
    applySkill('agents-md', root)
    const file = join(root, 'AGENTS.md')
    const first = readFileSync(file, 'utf8')
    expect(first).toBe(agentsMdBlock())
    expect(first.startsWith('<!-- nexgraph:start -->')).toBe(true) // chỉ gồm khối, không frontmatter
    expect(planSkill('agents-md', root).status).toBe('up_to_date')
    expect(applySkill('agents-md', root).status).toBe('up_to_date')
    expect(readFileSync(file, 'utf8')).toBe(first)
    // tệp đã có nội dung người dùng: chỉ thêm khối, giữ từng byte
    writeFileSync(file, 'Hướng dẫn của nhóm.\n')
    expect(planSkill('agents-md', root).status).toBe('add')
    const custom = 'Hướng dẫn của nhóm.\n<!-- nexgraph:start -->\ncũ\n<!-- nexgraph:end -->\nCuối tệp.\n'
    writeFileSync(file, custom)
    applySkill('agents-md', root)
    expect(readFileSync(file, 'utf8')).toBe(`Hướng dẫn của nhóm.\n${agentsMdBlock()}Cuối tệp.\n`)
    // CRLF (Windows): marker \r?\n được nhận, byte ngoài khối (kể cả \r\n sau marker cuối) giữ nguyên; apply lần hai không nhân đôi
    const crlf = 'Hướng dẫn.\r\n<!-- nexgraph:start -->\r\ncũ\r\n<!-- nexgraph:end -->\r\nCuối tệp.\r\n'
    writeFileSync(file, crlf)
    applySkill('agents-md', root)
    const afterCrlf = `Hướng dẫn.\r\n${agentsMdBlock().replace(/\n/g, '\r\n')}Cuối tệp.\r\n`
    expect(readFileSync(file, 'utf8')).toBe(afterCrlf)
    expect(applySkill('agents-md', root).status).toBe('up_to_date')
    expect(readFileSync(file, 'utf8')).toBe(afterCrlf)
  })

  it('codex: symlink .codex trỏ ngoài dự án (còn tồn tại hoặc treo) bị chặn, không ghi gì', () => {
    const outDir = join(tmpdir(), 'ng-int-codex-out')
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, 'config.toml'), '[x]\n')
    symlinkSync(outDir, join(root, '.codex'), linkType)
    expect(() => planIntegration('codex', root, cmd, dataDir)).toThrow(expect.objectContaining({ code: 'outside_project' }))
    expect(() => applyIntegration('codex', root, cmd, dataDir)).toThrow(expect.objectContaining({ code: 'outside_project' }))
    expect(readFileSync(join(outDir, 'config.toml'), 'utf8')).toBe('[x]\n')
    rmSync(join(root, '.codex'))
    symlinkSync(join(tmpdir(), 'ng-int-codex-dangling'), join(root, '.codex'), linkType)
    expect(() => planIntegration('codex', root, cmd, dataDir)).toThrow(expect.objectContaining({ code: 'outside_project' }))
  })

  it('skill: symlink thoát dự án bị chặn theo resolveInside, plan lẫn apply đều ném', () => {
    mkdirSync(join(root, '.claude'), { recursive: true })
    symlinkSync(join(tmpdir(), 'ng-int-outside'), join(root, '.claude', 'skills'), linkType)
    expect(() => planSkill('claude', root)).toThrow(expect.objectContaining({ code: 'outside_project' }))
    expect(() => applySkill('claude', root)).toThrow(expect.objectContaining({ code: 'outside_project' }))
    symlinkSync(join(tmpdir(), 'ng-int-outside'), join(root, 'AGENTS.md'), linkType)
    expect(() => planSkill('agents-md', root)).toThrow(expect.objectContaining({ code: 'outside_project' }))
  })

  it('W5 1A: scope user-global ghi vào thư mục home (vd ~/.claude, ~/.gemini) với MCP --global và progressive references/*.md', () => {
    const fakeHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'ng-int-home-')))
    const claudePlans = planPlatform('claude', root, cmd, dataDir, { scope: 'user' }, fakeHome)
    expect(claudePlans.every((p) => p.scope === 'user')).toBe(true)
    const mcp = claudePlans.find((p) => p.part === 'mcp')!
    expect(mcp.path).toBe(join(fakeHome, '.claude.json'))
    const mcpJson = JSON.parse(mcp.after)
    expect(mcpJson.mcpServers.nexgraph.args).toEqual(['mcp', '--global', '--data-dir', dataDir])
    expect(mcpJson.mcpServers.nexgraph.env).toEqual(guard)

    const refs = claudePlans.filter((p) => p.referenceName)
    expect(refs.map((r) => r.referenceName)).toEqual(PROGRESSIVE_REFERENCES.map((r) => r.name))
    for (const ref of refs) {
      expect(ref.path).toBe(join(fakeHome, '.claude', 'skills', 'nexgraph', 'references', ref.referenceName!))
      expect(ref.after).toContain('NexGraph')
      expect(ref.after.toLowerCase()).not.toContain('graphify')
    }

    // Ghi thật rồi gỡ sạch trong home giả, không đụng thư mục dự án.
    applyPlatform('claude', root, cmd, dataDir, { scope: 'user' }, fakeHome)
    expect(existsSync(join(root, '.mcp.json'))).toBe(false)
    expect(existsSync(join(fakeHome, '.claude.json'))).toBe(true)
    expect(existsSync(join(fakeHome, '.claude', 'skills', 'nexgraph', 'references', 'workflow.md'))).toBe(true)
    expect(planPlatform('claude', root, cmd, dataDir, { scope: 'user' }, fakeHome).every((p) => p.status === 'up_to_date')).toBe(true)

    const removePlans = planUninstall('claude', root, cmd, dataDir, { scope: 'user' }, fakeHome)
    expect(removePlans.some((p) => p.referenceName === 'workflow.md' && p.status === 'delete')).toBe(true)
    applyUninstall('claude', root, cmd, dataDir, { scope: 'user' }, fakeHome)
    expect(existsSync(join(fakeHome, '.claude', 'skills', 'nexgraph', 'references', 'workflow.md'))).toBe(false)

    // Gemini user-global đặt MCP + hook chung trong ~/.gemini/settings.json.
    const geminiPlans = applyPlatform('gemini', root, cmd, dataDir, { scope: 'user' }, fakeHome)
    expect(geminiPlans.find((p) => p.part === 'mcp')?.path).toBe(join(fakeHome, '.gemini', 'settings.json'))
    const geminiJson = JSON.parse(readFileSync(join(fakeHome, '.gemini', 'settings.json'), 'utf8'))
    expect(geminiJson.mcpServers.nexgraph.args).toEqual(['mcp', '--global', '--data-dir', dataDir])
  })

  it('W5 1A: includeReferences trên scope project tạo và gỡ sạch bộ references/*.md', () => {
    const plans = applyPlatform('claude', root, cmd, dataDir, { scope: 'project', includeReferences: true })
    expect(plans.filter((p) => p.referenceName)).toHaveLength(PROGRESSIVE_REFERENCES.length)
    expect(existsSync(join(root, '.claude', 'skills', 'nexgraph', 'references', 'mcp-tools.md'))).toBe(true)
    applyUninstall('claude', root, cmd, dataDir, { scope: 'project', includeReferences: true })
    expect(existsSync(join(root, '.claude', 'skills', 'nexgraph', 'references', 'mcp-tools.md'))).toBe(false)
  })

  it('CH-09: mcpGlobalStdioConfig sinh JSON cấu hình --global --data-dir kèm PYTHON_ENV_GUARD', () => {
    const parsed = JSON.parse(mcpGlobalStdioConfig(cmd, dataDir))
    expect(parsed).toEqual({
      mcpServers: {
        'nexgraph-global': {
          command: '/Apps/NexGraph/engine',
          args: ['mcp', '--global', '--data-dir', dataDir],
          env: guard
        }
      }
    })
  })
})
