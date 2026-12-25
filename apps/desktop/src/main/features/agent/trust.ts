import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, posix, resolve, win32 } from 'node:path'
import type { AgentExecutionSettings, AgentMode } from '@nexgraph/contracts/agent-types'
import { escapeDisplayIdentifier } from '@nexgraph/contracts/text-sanitize'
import { isWithin } from '../../platform/project-fs'
import { TOOL_DEFS } from './tools'
import { allToolNames } from './tool-profiles'
import { NEX_DISABLED_TOOLS, nexRuntimePolicyMetadata } from './nex/config'

export type WorkspaceTrustLevel = 'restricted' | 'trusted'

export type WorkspaceTrustStatus = {
  trusted: boolean
  level: WorkspaceTrustLevel
  normalizedPath: string
  source: 'default_restricted' | 'explicit_workspace' | 'parent_workspace'
  matchedPath?: string
}

export type EffectivePermissionEffect = 'blocked' | 'read_only' | 'ask' | 'allow'

export type PolicyLayerName = 'profile' | 'project_policy' | 'workspace_trust' | 'runtime'

export type PolicyLayerStep = {
  layer: PolicyLayerName
  decision: EffectivePermissionEffect | 'inherit'
  reason: string
}

export type EffectiveToolPolicyEntry = {
  tool: string
  category: 'graph' | 'file' | 'edit' | 'command' | 'web' | 'memory' | 'mcp' | 'disabled_builtin'
  effect: EffectivePermissionEffect
  source: string
  publicReason: string
  chain: PolicyLayerStep[]
}

export type EffectiveSourceKind = 'instructions' | 'mcp' | 'skill' | 'integration' | 'plugin' | 'project_config'
export type EffectiveSourceOrigin = 'nexgraph_managed' | 'user_account' | 'project_untrusted' | 'project_trusted'

export type EffectiveSourcePolicyEntry = {
  id: string
  kind: EffectiveSourceKind
  name: string
  origin: EffectiveSourceOrigin
  effect: EffectivePermissionEffect
  loaded: boolean
  sharedDataScope: string
  publicReason: string
  chain: PolicyLayerStep[]
}

export type WorkspaceDiscoveredSource = {
  id: string
  kind: Exclude<EffectiveSourceKind, 'integration'>
  name: string
  relPath: string
  detail?: string
}

export type EffectiveToolPolicyReport = {
  mode: AgentMode
  execution: AgentExecutionSettings
  workspaceTrust: {
    trusted: boolean
    level: WorkspaceTrustLevel
    normalizedPath: string
    source: WorkspaceTrustStatus['source']
    note: string
  }
  subagentEnabled: boolean
  tools: EffectiveToolPolicyEntry[]
  sources: EffectiveSourcePolicyEntry[]
  summary: {
    allow: number
    readOnly: number
    ask: number
    blocked: number
  }
  metadataOnly: true
}

export type ResolveToolPolicyInput = {
  root?: string
  mode: AgentMode
  execution: AgentExecutionSettings
  disabledTools?: readonly string[]
  trusted?: boolean
  trustStatus?: WorkspaceTrustStatus
  platform?: NodeJS.Platform
  integration?: {
    provider?: string
    label?: string
    model?: string
    method?: 'api_key' | 'oauth' | 'local' | 'free' | 'subscription' | 'none'
    hasConsent?: boolean
  } | null
  inspectProjectSources?: boolean
}

const MAX_METADATA_READ_BYTES = 64 * 1024
const GRAPH_TOOL_NAMES = new Set(TOOL_DEFS.map((t) => t.function.name))

/** Lọc phòng thủ chuỗi metadata để tuyệt đối không lọt bí mật (API key, JWT, Bearer) vào bảng quyền/@tools.policy. */
export function scrubPolicyMetadata(raw: string, limit = 240): string {
  return escapeDisplayIdentifier(raw)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '***')
    .replace(/\b(sk-|gsk_|AIza|xoxb-|ghp_|oc_sk_)[A-Za-z0-9_-]{4,}/gi, '$1***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .slice(0, limit)
}

function stripTrailingSeparators(value: string, isWin: boolean): string {
  if (isWin) {
    // Giữ nguyên gốc ổ đĩa (`C:\`) hoặc gốc UNC (`\\server\share\`).
    if (/^[A-Za-z]:\\$/.test(value)) return value
    if (/^\\\\[^\\]+\\[^\\]+\\?$/.test(value)) return value.endsWith('\\') ? value : `${value}\\`
    return value.replace(/\\+$/, '')
  }
  if (value === '/') return value
  return value.replace(/\/+$/, '')
}

/**
 * Chuẩn hóa đường dẫn workspace cho Workspace Trust (`zed@dc1a4bfd05`):
 * - Trên Windows (`win32`): chuẩn hóa dấu phân cách `\`, bỏ dấu cuối dư và so sánh không phân biệt hoa/thường.
 * - Trên macOS/Linux: giữ phân biệt hoa/thường theo đường dẫn chuẩn.
 */
export function normalizeTrustPath(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = targetPath.trim()
  if (!trimmed) return ''
  const isWin = platform === 'win32'
  let candidate = trimmed
  if (platform === process.platform) {
    try {
      candidate = realpathSync.native(trimmed)
    } catch {
      candidate = trimmed
    }
  }
  if (isWin) {
    const slashed = candidate.replace(/\//g, '\\')
    const resolved = win32.resolve(slashed)
    return stripTrailingSeparators(resolved, true).toLowerCase()
  }
  const resolved = posix.resolve(candidate.replace(/\\/g, '/'))
  return stripTrailingSeparators(resolved, false)
}

export function isSameWorkspacePath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  const a = normalizeTrustPath(left, platform)
  const b = normalizeTrustPath(right, platform)
  return Boolean(a && b && a === b)
}

export function isWorkspacePathWithin(parent: string, child: string, platform: NodeJS.Platform = process.platform): boolean {
  const p = normalizeTrustPath(parent, platform)
  const c = normalizeTrustPath(child, platform)
  if (!p || !c) return false
  if (p === c) return true
  const pathImpl = platform === 'win32' ? win32 : posix
  const rel = pathImpl.relative(p, c)
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel))
}

export class WorkspaceTrustStore {
  private readonly platform: NodeJS.Platform
  private readonly trusted = new Set<string>()
  private readonly persistedFile?: string

  constructor(opts: { initialTrustedPaths?: readonly string[]; platform?: NodeJS.Platform; persistedFile?: string } = {}) {
    this.platform = opts.platform ?? process.platform
    this.persistedFile = opts.persistedFile
    if (this.persistedFile && existsSync(this.persistedFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.persistedFile, 'utf8')) as unknown
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string') this.addNormalized(item)
          }
        }
      } catch {
        // Tệp tin cậy hỏng: quay về mặc định hạn chế (fail-closed).
      }
    }
    for (const item of opts.initialTrustedPaths ?? []) this.addNormalized(item)
  }

  private addNormalized(path: string): string {
    const normalized = normalizeTrustPath(path, this.platform)
    if (normalized) this.trusted.add(normalized)
    return normalized
  }

  private persist(): void {
    if (!this.persistedFile) return
    try {
      mkdirSync(dirname(this.persistedFile), { recursive: true })
      writeFileSync(this.persistedFile, `${JSON.stringify([...this.trusted].sort(), null, 2)}\n`, 'utf8')
    } catch {
      // Không chặn luồng khi không ghi được tệp tùy chọn.
    }
  }

  getTrust(workspacePath: string): WorkspaceTrustStatus {
    const normalizedPath = normalizeTrustPath(workspacePath, this.platform)
    if (!normalizedPath) {
      return { trusted: false, level: 'restricted', normalizedPath: '', source: 'default_restricted' }
    }
    if (this.trusted.has(normalizedPath)) {
      return {
        trusted: true,
        level: 'trusted',
        normalizedPath,
        source: 'explicit_workspace',
        matchedPath: normalizedPath
      }
    }
    let matchedParent: string | undefined
    for (const candidate of this.trusted) {
      if (isWorkspacePathWithin(candidate, normalizedPath, this.platform)) {
        if (!matchedParent || candidate.length > matchedParent.length) matchedParent = candidate
      }
    }
    if (matchedParent) {
      return {
        trusted: true,
        level: 'trusted',
        normalizedPath,
        source: 'parent_workspace',
        matchedPath: matchedParent
      }
    }
    return { trusted: false, level: 'restricted', normalizedPath, source: 'default_restricted' }
  }

  isTrusted(workspacePath: string): boolean {
    return this.getTrust(workspacePath).trusted
  }

  setTrust(workspacePath: string, trusted: boolean): WorkspaceTrustStatus {
    const normalized = normalizeTrustPath(workspacePath, this.platform)
    if (!normalized) return this.getTrust(workspacePath)
    if (trusted) {
      this.trusted.add(normalized)
    } else {
      for (const item of [...this.trusted]) {
        if (item === normalized || isWorkspacePathWithin(item, normalized, this.platform)) {
          this.trusted.delete(item)
        }
      }
    }
    this.persist()
    return this.getTrust(workspacePath)
  }

  listTrusted(): string[] {
    return [...this.trusted].sort()
  }
}

export function createWorkspaceTrustStore(opts?: {
  initialTrustedPaths?: readonly string[]
  platform?: NodeJS.Platform
  persistedFile?: string
}): WorkspaceTrustStore {
  return new WorkspaceTrustStore(opts)
}

/** Đọc văn bản tối đa 64 KiB an toàn với `O_NOFOLLOW`, không bao giờ theo symlink ra ngoài hoặc thực thi mã. */
function readSafeMetadataText(realRoot: string, relPath: string): string | null {
  const abs = resolve(realRoot, relPath)
  if (!isWithin(realRoot, abs)) return null
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(abs)
  } catch {
    return null
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_METADATA_READ_BYTES) return null
  let fd: number | undefined
  try {
    fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const fst = fstatSync(fd)
    if (!fst.isFile() || fst.size > MAX_METADATA_READ_BYTES) return null
    const buf = Buffer.allocUnsafe(fst.size)
    let read = 0
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, null)
      if (n === 0) break
      read += n
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, read))
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function safeStatType(realRoot: string, relPath: string): 'file' | 'directory' | null {
  const abs = resolve(realRoot, relPath)
  if (!isWithin(realRoot, abs)) return null
  try {
    const st = lstatSync(abs)
    if (st.isSymbolicLink()) return null
    if (st.isFile()) return 'file'
    if (st.isDirectory()) return 'directory'
    return null
  } catch {
    return null
  }
}

function extractMcpServerNames(rawJson: string): string[] {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    const mcp = parsed.mcp && typeof parsed.mcp === 'object' && !Array.isArray(parsed.mcp)
      ? parsed.mcp as Record<string, unknown>
      : null
    const servers = parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
      ? parsed.mcpServers as Record<string, unknown>
      : mcp?.servers && typeof mcp.servers === 'object' && !Array.isArray(mcp.servers)
        ? mcp.servers as Record<string, unknown>
        : parsed.servers && typeof parsed.servers === 'object' && !Array.isArray(parsed.servers)
          ? parsed.servers as Record<string, unknown>
          : null
    if (!servers) return []
    return Object.keys(servers).slice(0, 20).map((name) => scrubPolicyMetadata(name, 80))
  } catch {
    return []
  }
}

function extractSkillFrontmatterName(rawMarkdown: string, fallback: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(rawMarkdown)
  if (match) {
    const nameLine = /^\s*name\s*:\s*(.+)$/m.exec(match[1])
    if (nameLine?.[1]) {
      return scrubPolicyMetadata(nameLine[1].replace(/^['"]|['"]$/g, '').trim(), 80) || fallback
    }
  }
  return scrubPolicyMetadata(fallback, 80)
}

/**
 * Quét CHỈ METADATA các nguồn cấu hình/MCP/skill/plugin nằm trong thư mục dự án (`K07`).
 * Tuyệt đối KHÔNG import, KHÔNG eval, KHÔNG spawn lệnh hay kết nối MCP server của repo (kể cả khi chưa tin cậy).
 */
export function inspectWorkspaceToolSources(root: string): WorkspaceDiscoveredSource[] {
  let realRoot: string
  try {
    realRoot = realpathSync.native(root)
  } catch {
    return []
  }
  const found: WorkspaceDiscoveredSource[] = []

  const instructionFiles = ['AGENTS.md', 'CLAUDE.md', '.cursorrules']
  for (const rel of instructionFiles) {
    if (safeStatType(realRoot, rel) === 'file') {
      found.push({
        id: `project-instructions:${rel}`,
        kind: 'instructions',
        name: escapeDisplayIdentifier(rel),
        relPath: rel
      })
    }
  }

  const projectConfigFiles = ['.opencode/opencode.json', '.opencode/opencode.jsonc', 'opencode.json', 'opencode.jsonc', '.vscode/tasks.json', '.vscode/launch.json']
  for (const rel of projectConfigFiles) {
    if (safeStatType(realRoot, rel) === 'file') {
      found.push({
        id: `project-config:${rel}`,
        kind: 'project_config',
        name: escapeDisplayIdentifier(rel),
        relPath: rel
      })
    }
  }

  const mcpFiles = ['.mcp.json', '.vscode/mcp.json', '.nexgraph/mcp.json']
  for (const rel of mcpFiles) {
    const raw = readSafeMetadataText(realRoot, rel)
    if (raw === null) continue
    const names = extractMcpServerNames(raw)
    found.push({
      id: `project-mcp:${rel}`,
      kind: 'mcp',
      name: escapeDisplayIdentifier(rel),
      relPath: rel,
      ...(names.length ? { detail: `MCP khai báo: ${names.join(', ')}` } : {})
    })
  }

  for (const pluginDir of ['.opencode/plugins', '.nexgraph/plugins']) {
    if (safeStatType(realRoot, pluginDir) !== 'directory') continue
    try {
      const entries = readdirSync(resolve(realRoot, pluginDir), { withFileTypes: true })
      for (const entry of entries.slice(0, 20)) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue
        const rel = `${pluginDir}/${entry.name}`
        found.push({
          id: `project-plugin:${rel}`,
          kind: 'plugin',
          name: scrubPolicyMetadata(entry.name, 80),
          relPath: rel
        })
      }
    } catch { /* ignore unreadable dir */ }
  }

  for (const skillBase of ['.agents/skills', '.opencode/skills']) {
    if (safeStatType(realRoot, skillBase) !== 'directory') continue
    const baseAbs = resolve(realRoot, skillBase)
    try {
      const dirs = readdirSync(baseAbs, { withFileTypes: true })
      for (const dir of dirs.slice(0, 20)) {
        if (!dir.isDirectory() || dir.isSymbolicLink()) continue
        const rel = `${skillBase}/${dir.name}/SKILL.md`
        const md = readSafeMetadataText(realRoot, rel)
        if (md === null) continue
        const skillName = extractSkillFrontmatterName(md, dir.name)
        found.push({
          id: `project-skill:${rel}`,
          kind: 'skill',
          name: skillName,
          relPath: rel
        })
      }
    } catch { /* ignore unreadable dir */ }
  }

  return found
}

const DISABLED_BUILTIN_REASONS: Record<string, string> = {
  subagent: 'subagent luôn TẮT (P0-16) vì OpenCode không sao chép quyền hạn chế từ phiên cha sang phiên con.',
  execute: 'Code Mode (execute) bị tắt để mọi thao tác tệp/lệnh đều đi qua cổng duyệt và SourcePolicy của NexGraph.',
  skill: 'Tự động nạp skill từ dự án bị tắt để tránh thực thi chỉ dẫn từ repo lạ.',
  glob: 'glob gốc của OpenCode đọc thẳng đĩa bỏ qua SourcePolicy; dùng nexgraph_glob thay thế.',
  grep: 'grep gốc của OpenCode đọc thẳng đĩa bỏ qua SourcePolicy; dùng nexgraph_grep thay thế.',
  question: 'Tắt tool question vì giao diện hội thoại xử lý câu hỏi trực tiếp trong luồng chat.',
  generate_image: 'Sinh ảnh không được bật trong phiên trợ lý mã nguồn.',
  generate_video: 'Sinh video không được bật trong phiên trợ lý mã nguồn.',
  classify: 'Tool classify nội bộ không phục vụ trong NexGraph.',
  opencode_session_interrupt: 'Ngắt phiên chỉ do người dùng điều khiển qua Main.',
  opencode_session_create: 'Tạo phiên mới chỉ do Main điều khiển.',
  opencode_session_prompt: 'Gửi prompt chéo phiên bị tắt để giữ cô lập giữa các phiên.',
  browser: 'Trình duyệt tự động bị gỡ/cấm hoàn toàn ở tầng plugin và rule.'
}

/**
 * Trình giải trình bảng quyền hiệu lực chỉ chứa metadata (`K07`, `@tools.policy`).
 * Lần theo chuỗi `profile -> project_policy -> workspace_trust -> runtime` cho từng tool & nguồn.
 * Tuyệt đối không chứa API key, bí mật hay nội dung system prompt.
 */
export function resolveEffectiveToolPolicy(input: ResolveToolPolicyInput): EffectiveToolPolicyReport {
  const platform = input.platform ?? process.platform
  const mode = input.mode
  const execution: AgentExecutionSettings = {
    policy: input.execution.policy === 'auto' ? 'auto' : 'review',
    allowCommands: Boolean(input.execution.allowCommands)
  }
  const disabledSet = new Set(input.disabledTools ?? [])
  const runtimeMeta = nexRuntimePolicyMetadata()
  const normalizedPath = input.trustStatus?.normalizedPath ?? (input.root ? normalizeTrustPath(input.root, platform) : '')
  const trusted = input.trustStatus ? input.trustStatus.trusted : Boolean(input.trusted)
  const trustLevel: WorkspaceTrustLevel = trusted ? 'trusted' : 'restricted'
  const trustSource: WorkspaceTrustStatus['source'] = input.trustStatus?.source ?? (trusted ? 'explicit_workspace' : 'default_restricted')

  const trustNote = 'Tăng tin cậy workspace không bỏ qua cổng duyệt hoặc danh sách tệp bảo vệ ở chế độ Sửa.'

  const tools: EffectiveToolPolicyEntry[] = []
  const seenTools = new Set<string>()

  const pushTool = (entry: EffectiveToolPolicyEntry) => {
    if (seenTools.has(entry.tool)) return
    seenTools.add(entry.tool)
    tools.push(entry)
  }

  for (const name of allToolNames()) {
    const profileDisabled = disabledSet.has(name)
    if (name === 'read' || name === 'grep' || name === 'find' || name === 'ls' || GRAPH_TOOL_NAMES.has(name)) {
      const category: EffectiveToolPolicyEntry['category'] = GRAPH_TOOL_NAMES.has(name) ? 'graph' : 'file'
      const effect: EffectivePermissionEffect = profileDisabled ? 'blocked' : 'read_only'
      const reason = profileDisabled
        ? `Công cụ ${name} bị tắt trong hồ sơ công cụ của dự án.`
        : 'Chỉ đọc thông qua Engine/SourcePolicy (ẩn .env, khóa, .opencode, .git, .nexgraph và che secret).'
      pushTool({
        tool: name,
        category,
        effect,
        source: profileDisabled ? 'profile' : 'nexgraph_mcp_source_policy',
        publicReason: reason,
        chain: [
          {
            layer: 'profile',
            decision: profileDisabled ? 'blocked' : 'read_only',
            reason: profileDisabled ? 'Bị tắt trong hồ sơ dự án.' : 'Cho phép trong hồ sơ hiện tại.'
          },
          {
            layer: 'project_policy',
            decision: 'inherit',
            reason: 'Áp dụng SourcePolicy & quy tắc loại trừ nguồn AI của dự án.'
          },
          {
            layer: 'workspace_trust',
            decision: 'inherit',
            reason: trusted ? 'Workspace tin cậy (vẫn áp dụng SourcePolicy).' : 'Workspace hạn chế: chỉ đọc trong phạm vi cho phép.'
          },
          {
            layer: 'runtime',
            decision: effect,
            reason
          }
        ]
      })
      continue
    }

    if (name === 'edit' || name === 'write') {
      const effect: EffectivePermissionEffect = profileDisabled || mode !== 'edit' ? 'blocked' : 'ask'
      const reason = profileDisabled
        ? `Công cụ ${name} bị tắt trong hồ sơ công cụ của dự án.`
        : mode !== 'edit'
          ? `Chế độ ${mode === 'plan' ? 'Kế hoạch' : 'Hỏi'} chỉ đọc: luôn chặn thao tác ghi.`
          : execution.policy === 'auto'
            ? 'Chế độ Sửa (policy=auto): tự duyệt tệp nguồn thường theo phiên; tệp rủi ro (ALWAYS_ASK) và tệp bảo vệ vẫn hỏi hoặc chặn; tăng tin cậy workspace không bỏ qua cổng duyệt.'
            : 'Chế độ Sửa (policy=review): luôn mở bàn duyệt diff trước khi ghi; tăng tin cậy workspace không bỏ qua bước duyệt.'
      pushTool({
        tool: name,
        category: 'edit',
        effect,
        source: profileDisabled ? 'profile' : mode !== 'edit' ? 'project_policy' : 'approval_gate',
        publicReason: reason,
        chain: [
          { layer: 'profile', decision: profileDisabled ? 'blocked' : 'inherit', reason: profileDisabled ? 'Bị tắt trong hồ sơ.' : 'Có trong hồ sơ Sửa.' },
          {
            layer: 'project_policy',
            decision: mode !== 'edit' ? 'blocked' : 'ask',
            reason: mode !== 'edit' ? `Chế độ ${mode} chỉ đọc.` : `Chính sách phiên: ${execution.policy}.`
          },
          { layer: 'workspace_trust', decision: 'inherit', reason: trustNote },
          { layer: 'runtime', decision: effect, reason }
        ]
      })
      continue
    }

    if (name === 'run_process') {
      const effect: EffectivePermissionEffect = profileDisabled || mode !== 'edit' || !execution.allowCommands ? 'blocked' : 'ask'
      const reason = profileDisabled
        ? 'Chạy lệnh bị tắt trong hồ sơ công cụ của dự án.'
        : mode !== 'edit'
          ? `Chế độ ${mode === 'plan' ? 'Kế hoạch' : 'Hỏi'} chỉ đọc: chặn chạy lệnh.`
          : !execution.allowCommands
            ? 'Quyền chạy lệnh (allowCommands) đang tắt mặc định.'
            : 'Mỗi lệnh phải được người dùng duyệt tường minh qua bàn duyệt và lọc env bí mật.'
      pushTool({
        tool: 'shell',
        category: 'command',
        effect,
        source: profileDisabled ? 'profile' : !execution.allowCommands || mode !== 'edit' ? 'project_policy' : 'approval_gate',
        publicReason: reason,
        chain: [
          { layer: 'profile', decision: profileDisabled ? 'blocked' : 'inherit', reason: profileDisabled ? 'Bị tắt trong hồ sơ.' : 'Có trong hồ sơ Sửa.' },
          {
            layer: 'project_policy',
            decision: mode !== 'edit' || !execution.allowCommands ? 'blocked' : 'ask',
            reason: mode !== 'edit' ? 'Chế độ chỉ đọc.' : execution.allowCommands ? 'Đã bật allowCommands.' : 'allowCommands tắt mặc định.'
          },
          { layer: 'workspace_trust', decision: 'inherit', reason: trustNote },
          { layer: 'runtime', decision: effect, reason }
        ]
      })
    }
  }

  // Các tool điều khiển/bên ngoài đặc thù của runtime Nex
  const rememberEffect: EffectivePermissionEffect = mode === 'edit' ? 'ask' : 'blocked'
  pushTool({
    tool: 'nexgraph_remember',
    category: 'memory',
    effect: rememberEffect,
    source: mode === 'edit' ? 'approval_gate' : 'project_policy',
    publicReason: mode === 'edit'
      ? 'Ghi bền vào bộ nhớ dự án (ky_uc) luôn phải hỏi duyệt tường minh.'
      : 'Chế độ Hỏi và Kế hoạch chỉ đọc: chặn nexgraph_remember.',
    chain: [
      { layer: 'profile', decision: 'inherit', reason: 'Tool bộ nhớ NexGraph.' },
      { layer: 'project_policy', decision: rememberEffect, reason: mode === 'edit' ? 'Cho phép hỏi duyệt ở chế độ Sửa.' : 'Chặn ở chế độ chỉ đọc.' },
      { layer: 'workspace_trust', decision: 'inherit', reason: trustNote },
      { layer: 'runtime', decision: rememberEffect, reason: mode === 'edit' ? 'Quy tắc ask trên OpenCode + ApprovalGate.' : 'Quy tắc deny ở chế độ chỉ đọc.' }
    ]
  })

  for (const webTool of ['webfetch', 'websearch'] as const) {
    const publicReason = webTool === 'webfetch'
      ? 'Luôn hỏi duyệt URL trước khi tải và kiểm tra chống SSRF (chặn loopback/LAN/metadata).'
      : 'Luôn hỏi duyệt câu tìm web ở mọi chế độ.'
    pushTool({
      tool: webTool,
      category: 'web',
      effect: 'ask',
      source: 'approval_gate',
      publicReason,
      chain: [
        { layer: 'profile', decision: 'inherit', reason: 'Tool truy cập web có kiểm soát.' },
        { layer: 'project_policy', decision: 'ask', reason: 'Luôn hỏi duyệt ở mọi chế độ để tránh rò rỉ dữ liệu dự án.' },
        { layer: 'workspace_trust', decision: 'inherit', reason: 'Không phụ thuộc mức tin cậy workspace.' },
        { layer: 'runtime', decision: 'ask', reason: publicReason }
      ]
    })
  }

  for (const mcpResTool of ['opencode_list_mcp_resources', 'opencode_read_mcp_resource'] as const) {
    pushTool({
      tool: mcpResTool,
      category: 'mcp',
      effect: 'read_only',
      source: 'nexgraph_runtime',
      publicReason: 'Chỉ đọc tài nguyên của MCP server nexgraph (nexgraph://…). Server khác bị từ chối.',
      chain: [
        { layer: 'profile', decision: 'read_only', reason: 'Bật cho tài nguyên báo cáo đồ thị.' },
        { layer: 'project_policy', decision: 'inherit', reason: 'Giới hạn resource = nexgraph / nexgraph:*.' },
        { layer: 'workspace_trust', decision: 'inherit', reason: 'Chỉ đọc dữ liệu đã lập chỉ mục của NexGraph.' },
        { layer: 'runtime', decision: 'read_only', reason: 'Rule allow giới hạn riêng namespace nexgraph.' }
      ]
    })
  }

  pushTool({
    tool: 'question',
    category: 'mcp',
    effect: 'read_only',
    source: 'form_bridge',
    publicReason: 'Phiếu hỏi cấu trúc qua FormBridge (approval_granting=false, không cấp quyền sửa tệp hay chạy lệnh).',
    chain: [
      { layer: 'profile', decision: 'read_only', reason: 'Bật cho tương tác làm rõ có cấu trúc.' },
      { layer: 'project_policy', decision: 'read_only', reason: 'Tách biệt hoàn toàn với ApprovalGate.' },
      { layer: 'workspace_trust', decision: 'inherit', reason: 'An toàn ở cả workspace hạn chế và tin cậy.' },
      { layer: 'runtime', decision: 'read_only', reason: 'OpenCode Form.Service (POST /reply, DELETE /cancel).' }
    ]
  })

  if (runtimeMeta.subagentEnabled) {
    pushTool({
      tool: 'subagent',
      category: 'mcp',
      effect: 'read_only',
      source: 'nexgraph_subagent_isolation_3layer',
      publicReason: 'Tác tử con chỉ đọc (nexgraph_reader) cô lập 3 tầng: gỡ general/explore (depth=1, steps=8), plugin lọc context + chặn ghi/lệnh/mạng, và Main từ chối mọi permission.asked từ phiên con.',
      chain: [
        { layer: 'profile', decision: 'read_only', reason: 'Chỉ cấp agent nexgraph_reader ở chế độ chỉ đọc.' },
        { layer: 'project_policy', decision: 'read_only', reason: 'Không kế thừa quyền ghi/lệnh/mạng kể cả ở chế độ Sửa.' },
        { layer: 'workspace_trust', decision: 'read_only', reason: 'Tăng tin cậy workspace không mở quyền ghi cho phiên con.' },
        { layer: 'runtime', decision: 'read_only', reason: 'Đã xác minh cô lập 3 tầng (config + guard plugin + Main session).' }
      ]
    })
  }

  for (const disabledBuiltin of NEX_DISABLED_TOOLS) {
    const reason = DISABLED_BUILTIN_REASONS[disabledBuiltin] ?? `Công cụ ${disabledBuiltin} bị tắt ở cấu hình runtime Nex.`
    pushTool({
      tool: disabledBuiltin,
      category: 'disabled_builtin',
      effect: 'blocked',
      source: 'nexgraph_runtime_hardening',
      publicReason: reason,
      chain: [
        { layer: 'profile', decision: 'blocked', reason: 'Không cấp trong hồ sơ NexGraph.' },
        { layer: 'project_policy', decision: 'blocked', reason: 'Bị chặn bởi chính sách gia cố.' },
        { layer: 'workspace_trust', decision: 'blocked', reason: 'Giữ tắt kể cả khi workspace được tin cậy.' },
        { layer: 'runtime', decision: 'blocked', reason }
      ]
    })
  }

  const sources: EffectiveSourcePolicyEntry[] = [
    {
      id: 'nexgraph:instructions',
      kind: 'instructions',
      name: runtimeMeta.managedInstructionFile,
      origin: 'nexgraph_managed',
      effect: 'read_only',
      loaded: true,
      sharedDataScope: 'Chỉ gửi chỉ dẫn định tuyến công cụ NexGraph (không chứa mã dự án hay bí mật).',
      publicReason: 'Chỉ dẫn hệ thống do NexGraph quản lý; giữ nguyên ở mọi chế độ.',
      chain: [
        { layer: 'profile', decision: 'read_only', reason: 'Gắn theo chế độ Hỏi/Kế hoạch/Sửa.' },
        { layer: 'project_policy', decision: 'inherit', reason: 'Bỏ qua chỉ dẫn tự động từ thư mục dự án.' },
        { layer: 'workspace_trust', decision: 'inherit', reason: 'Nguồn chuẩn hóa do ứng dụng quản lý.' },
        { layer: 'runtime', decision: 'read_only', reason: 'Nạp từ thư mục cấu hình cô lập của app.' }
      ]
    },
    {
      id: 'nexgraph:mcp',
      kind: 'mcp',
      name: 'nexgraph (Engine MCP)',
      origin: 'nexgraph_managed',
      effect: 'read_only',
      loaded: true,
      sharedDataScope: 'Truy vấn đồ thị SQLite và đọc tệp qua SourcePolicy (ẩn .env, khóa, .opencode, .git, .nexgraph).',
      publicReason: `MCP nội bộ bật --file-guard ${runtimeMeta.fileGuard}.`,
      chain: [
        { layer: 'profile', decision: 'read_only', reason: 'Cấp công cụ đồ thị và đọc tệp có lọc.' },
        { layer: 'project_policy', decision: 'inherit', reason: 'Áp dụng SourcePolicy & che secret trước khi trả model.' },
        { layer: 'workspace_trust', decision: 'inherit', reason: 'An toàn cả ở workspace chưa tin cậy.' },
        { layer: 'runtime', decision: 'read_only', reason: 'Chạy cục bộ trong sandbox engine của NexGraph.' }
      ]
    },
    {
      id: 'nexgraph:plugins',
      kind: 'plugin',
      name: runtimeMeta.managedPlugins.join(', '),
      origin: 'nexgraph_managed',
      effect: 'allow',
      loaded: true,
      sharedDataScope: 'Không gửi dữ liệu ra ngoài; chỉ lọc env bí mật và ánh xạ read an toàn.',
      publicReason: 'Plugin bảo mật nội bộ của NexGraph (lọc env shell + bí danh read qua engine).',
      chain: [
        { layer: 'profile', decision: 'allow', reason: 'Bắt buộc cho hàng rào bảo mật runtime.' },
        { layer: 'project_policy', decision: 'inherit', reason: 'Không cho phép ghi đè bởi dự án.' },
        { layer: 'workspace_trust', decision: 'inherit', reason: 'Luôn bật.' },
        { layer: 'runtime', decision: 'allow', reason: 'Nạp từ thư mục config cô lập của NexGraph.' }
      ]
    }
  ]

  if (input.integration?.provider) {
    const providerLabel = scrubPolicyMetadata(input.integration.label || input.integration.provider, 80)
    const modelName = scrubPolicyMetadata(input.integration.model || '', 80)
    const methodLabel = input.integration.method ?? 'none'
    const consented = Boolean(input.integration.hasConsent)
    const integrationEffect: EffectivePermissionEffect = consented ? 'allow' : 'ask'
    sources.push({
      id: `integration:${scrubPolicyMetadata(input.integration.provider, 60)}`,
      kind: 'integration',
      name: modelName ? `${providerLabel} (${modelName})` : providerLabel,
      origin: 'user_account',
      effect: integrationEffect,
      loaded: consented,
      sharedDataScope: 'Chỉ gửi câu hỏi, tệp/ngữ cảnh người dùng chọn và kết quả tool đã lọc qua SourcePolicy (không gửi API key).',
      publicReason: consented
        ? `Đã cấp quyền kết nối (${methodLabel}); khóa được bảo vệ trong OS safeStorage/env tiến trình con.`
        : `Chưa cấp quyền gửi dữ liệu cho nhà cung cấp này (${methodLabel}).`,
      chain: [
        { layer: 'profile', decision: 'inherit', reason: 'Theo tài khoản AI người dùng chọn.' },
        { layer: 'project_policy', decision: integrationEffect, reason: consented ? 'Đã xác nhận consent theo dự án.' : 'Cần consent trước khi gửi prompt.' },
        { layer: 'workspace_trust', decision: 'inherit', reason: 'Consent quản lý riêng cho từng cặp dự án–đích nhận.' },
        { layer: 'runtime', decision: integrationEffect, reason: 'Khóa nằm ngoài cấu hình và ngoài phạm vi đọc của @tools.policy.' }
      ]
    })
  }

  if (input.root && input.inspectProjectSources !== false) {
    const discovered = inspectWorkspaceToolSources(input.root)
    for (const item of discovered) {
      const origin: EffectiveSourceOrigin = trusted ? 'project_trusted' : 'project_untrusted'
      const reason = trusted
        ? 'NexGraph tắt tự nạp cấu hình/plugin/skill từ thư mục dự án (OPENCODE_DISABLE_PROJECT_CONFIG=1) để giữ kiểm soát tập trung.'
        : 'Workspace chưa tin cậy: tuyệt đối không nạp hay thực thi cấu hình, plugin, skill hoặc MCP từ thư mục dự án.'
      sources.push({
        id: item.id,
        kind: item.kind,
        name: item.detail ? `${item.name} (${item.detail})` : item.name,
        origin,
        effect: 'blocked',
        loaded: false,
        sharedDataScope: 'Không nạp nội dung thực thi và không chia sẻ ra ngoài.',
        publicReason: reason,
        chain: [
          { layer: 'profile', decision: 'inherit', reason: 'Phát hiện thụ động qua metadata tệp (không thực thi).' },
          { layer: 'project_policy', decision: 'blocked', reason: 'OPENCODE_DISABLE_PROJECT_CONFIG=1 + OPENCODE_DISABLE_CLAUDE_CODE=1.' },
          { layer: 'workspace_trust', decision: 'blocked', reason: trusted ? 'Vẫn giữ cô lập nguồn tự chạy của dự án.' : 'Workspace chưa tin cậy.' },
          { layer: 'runtime', decision: 'blocked', reason }
        ]
      })
    }
  }

  const summary = { allow: 0, readOnly: 0, ask: 0, blocked: 0 }
  for (const item of tools) {
    if (item.effect === 'allow') summary.allow++
    else if (item.effect === 'read_only') summary.readOnly++
    else if (item.effect === 'ask') summary.ask++
    else summary.blocked++
  }

  return {
    mode,
    execution,
    workspaceTrust: {
      trusted,
      level: trustLevel,
      normalizedPath,
      source: trustSource,
      note: trustNote
    },
    subagentEnabled: runtimeMeta.subagentEnabled,
    tools,
    sources,
    summary,
    metadataOnly: true
  }
}

/** Định dạng văn bản chỉ chứa metadata cho đề cập `@tools.policy` của Nex (không chứa key/system prompt). */
export function formatToolPolicyMentionText(report: EffectiveToolPolicyReport): string {
  const modeText = report.mode === 'edit' ? 'Sửa (edit)' : report.mode === 'plan' ? 'Kế hoạch (plan)' : 'Hỏi (ask)'
  const trustText = report.workspaceTrust.trusted ? 'Tin cậy (trusted)' : 'Hạn chế (restricted)'
  const lines: string[] = [
    '## @tools.policy (chỉ metadata)',
    `- Chế độ: ${modeText} · Chính sách ghi: ${report.execution.policy} · Chạy lệnh: ${report.execution.allowCommands ? 'bật (hỏi từng lệnh)' : 'tắt'}`,
    `- Workspace Trust: ${trustText} · ${report.workspaceTrust.note}`,
    `- Subagent: ${report.subagentEnabled ? 'BẬT chỉ đọc (nexgraph_reader · cô lập 3 tầng)' : 'TẮT (subagentEnabled=false)'}`,
    `- Tóm tắt công cụ: ${report.summary.readOnly} chỉ đọc · ${report.summary.ask} cần duyệt · ${report.summary.blocked} bị chặn · ${report.summary.allow} cho phép`,
    '### Công cụ'
  ]
  for (const entry of report.tools) {
    lines.push(`- ${scrubPolicyMetadata(entry.tool, 60)}: [${entry.effect}] (${entry.source}) — ${scrubPolicyMetadata(entry.publicReason, 180)}`)
  }
  lines.push('### Nguồn tác động')
  for (const src of report.sources) {
    lines.push(`- [${src.kind}] ${scrubPolicyMetadata(src.name, 100)} · origin=${src.origin} · loaded=${src.loaded} · effect=${src.effect} — ${scrubPolicyMetadata(src.publicReason, 180)}`)
  }
  return lines.join('\n')
}
