// Copyright 2026 Safi Shamsi and the Graphify contributors (original platform integration installer in graphify/install.py)
// Copyright 2026 Nguyễn Ngọc Tình, Nguyễn Hoàng Tùng, Võ Thành Đông (NexGraph TypeScript port & modifications)
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Notice of modification (Apache-2.0 §4(b)):
// Ported and adapted from Graphify (`graphify/install.py`, v0.9.120, Apache-2.0; see
// `engine/third_party/graphify/NOTICE` and `NOTICE`), modified by NexGraph contributors (2026)
// for TypeScript plan/preview/apply/remove flows, `resolveInside` symlink safety, Windows shell
// argument quoting, and NexGraph MCP/skill integration across 21 external agent platforms.

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { AgentId, IntegrationOptions, IntegrationPart, IntegrationPlan, IntegrationScope } from '@nexgraph/contracts/integration-types'
import { ABSTAIN_RULE, CITATION_RULE, UNTRUSTED_DATA_RULE, skillMarkdown } from '../agent/skill'
import { PYTHON_ENV_GUARD } from '../../platform/engine/python-env'
import type { EngineCommand } from '../../platform/engine/launcher'
import { FsError, isProtectedRel, isWithin, resolveInside } from '../../platform/project-fs'

export type { AgentId, IntegrationOptions, IntegrationPlan, IntegrationScope }

type Json = Record<string, unknown>
type Status = IntegrationPlan['status']
interface Ctx {
  /** Gốc thư mục nơi ghi tệp (thư mục dự án ở scope `project`, hoặc thư mục home người dùng ở scope `user`). */
  root: string
  /** Gốc dự án đang mở (dùng cho `--project` của MCP dự án và hook-guard). */
  projectRoot: string
  cmd: EngineCommand
  dataDir: string
  strict: boolean
  scope: IntegrationScope
}
/** Kết quả tính trên nội dung hiện tại của tệp (null = chưa có tệp). */
interface Result { status: Status; after: string; snippet: string }
interface Part {
  part: IntegrationPart
  referenceName?: string
  rel: (root: string) => string
  install: (text: string | null, ctx: Ctx) => Result
  remove: (text: string | null, ctx: Ctx) => Result
}

const OPENCODE_CONFIG_PATHS = [join('.opencode', 'opencode.jsonc'), join('.opencode', 'opencode.json'), 'opencode.jsonc', 'opencode.json']
const openCodeConfigRel = (root: string): string => OPENCODE_CONFIG_PATHS.find((path) => existsSync(join(root, path))) ?? 'opencode.json'

const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v)
const tomlStr = (s: string): string => JSON.stringify(s) // JSON basic string là TOML basic string hợp lệ với đường dẫn thường gặp
const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`
const invalid = (snippet: string): Result => ({ status: 'invalid', after: '', snippet })
const same = (text: string, snippet: string): Result => ({ status: 'up_to_date', after: text, snippet })
const del = (snippet: string): Result => ({ status: 'delete', after: '', snippet })
/** null khi không phải object JSON (hỏng, có chú thích, mảng): không đoán, không ghi. */
const parseObject = (text: string | null): Json | null => {
  if (text === null || text.trim() === '') return {}
  try {
    const v: unknown = JSON.parse(text.replace(/^\uFEFF/, '')) // BOM do trình soạn thảo trên Windows thêm vào
    return isObject(v) ? v : null
  } catch {
    return null
  }
}
/** Ghi lại phần còn lại sau khi bỏ mục NexGraph. Tệp còn rỗng vẫn giữ là {}: không phân biệt được với tệp {} người dùng có từ trước. */
const rewrite = (root: Json, snippet: string): Result => ({ status: 'remove', after: json(root), snippet })
const mcpArgs = (c: Ctx): string[] =>
  c.scope === 'user'
    ? [...c.cmd.args, 'mcp', '--global', '--data-dir', c.dataDir]
    : [...c.cmd.args, 'mcp', '--project', c.projectRoot, '--data-dir', c.dataDir]

// ---- MCP ------------------------------------------------------------------------------------------------
// Đối chiếu nguồn chính thức và giới hạn schema: docs/install-notes.md §Tích hợp trợ lý AI.
// `env` (OpenCode: `environment`) chặn PYTHONPATH/PYTHONHOME của shell cha lọt vào server (A4-F3).
type McpAgent = 'claude' | 'cursor' | 'vscode' | 'opencode' | 'codex' | 'gemini' | 'kiro'
const envGuard = (): Record<string, string> => ({ ...PYTHON_ENV_GUARD })
const MCP_JSON: Record<Exclude<McpAgent, 'codex'>, { rel: (root: string) => string; key: string; entry: (cmd: EngineCommand, args: string[]) => Json }> = {
  claude: { rel: () => '.mcp.json', key: 'mcpServers', entry: (c, a) => ({ type: 'stdio', command: c.command, args: a, env: envGuard() }) },
  cursor: { rel: () => join('.cursor', 'mcp.json'), key: 'mcpServers', entry: (c, a) => ({ type: 'stdio', command: c.command, args: a, env: envGuard() }) },
  vscode: { rel: () => join('.vscode', 'mcp.json'), key: 'servers', entry: (c, a) => ({ type: 'stdio', command: c.command, args: a, env: envGuard() }) },
  opencode: { rel: openCodeConfigRel, key: 'mcp', entry: (c, a) => ({ type: 'local', command: [c.command, ...a], environment: envGuard() }) },
  gemini: { rel: () => join('.gemini', 'settings.json'), key: 'mcpServers', entry: (c, a) => ({ command: c.command, args: a, env: envGuard() }) },
  kiro: { rel: () => join('.kiro', 'settings', 'mcp.json'), key: 'mcpServers', entry: (c, a) => ({ command: c.command, args: a, env: envGuard() }) }
}

function mcpJsonPart(agent: Exclude<McpAgent, 'codex'>, relOverride?: (root: string) => string): Part {
  const spec = MCP_JSON[agent]
  const snippetFor = (entry: Json, nested: boolean): string =>
    JSON.stringify({ [spec.key]: nested ? { servers: { nexgraph: entry } } : { nexgraph: entry } }, null, 2)
  // OpenCode V2 đặt server trong mcp.servers. Giữ cấu trúc V1 khi tệp đã có các server dạng trực tiếp.
  const layout = (settings: Json | undefined): { nested: boolean } => ({
    nested: agent === 'opencode' && !(settings?.servers === undefined && Object.keys(settings ?? {}).some((key) => key !== 'timeout'))
  })
  return {
    part: 'mcp',
    rel: relOverride ?? spec.rel,
    install(text, c) {
      const entry = spec.entry(c.cmd, mcpArgs(c))
      const defaultSnippet = snippetFor(entry, agent === 'opencode')
      if (text === null) return { status: 'new', after: `${defaultSnippet}\n`, snippet: defaultSnippet }
      const root = parseObject(text)
      if (!root) return invalid(defaultSnippet)
      const settings = root[spec.key]
      if (settings !== undefined && !isObject(settings)) return invalid(defaultSnippet)
      const { nested } = layout(settings)
      const snippet = snippetFor(entry, nested)
      const container = nested ? settings?.servers : settings
      if (container !== undefined && !isObject(container)) return invalid(snippet)
      const current = container?.nexgraph
      const legacyNexgraph = nested ? settings?.nexgraph : undefined
      if (legacyNexgraph === undefined && isDeepStrictEqual(current, entry)) return same(text, snippet)
      // Gán vào đối tượng có sẵn: khoá cũ giữ nguyên giá trị và thứ tự, nexgraph thêm cuối (hoặc thay tại chỗ).
      const servers = { ...container, nexgraph: entry }
      root[spec.key] = nested ? { ...settings, servers } : servers
      // Cấu hình lẫn hai dạng chỉ giữ một mục NexGraph để OpenCode không nhận cùng server hai lần.
      if (legacyNexgraph !== undefined) delete (root[spec.key] as Json).nexgraph
      return { status: current === undefined && legacyNexgraph === undefined ? 'add' : 'update', after: json(root), snippet }
    },
    remove(text, c) {
      const snippet = snippetFor(spec.entry(c.cmd, mcpArgs(c)), agent === 'opencode')
      if (text === null) return same('', snippet)
      const root = parseObject(text)
      const settings = root?.[spec.key]
      if (!root || (settings !== undefined && !isObject(settings))) return invalid(snippet)
      if (!isObject(settings)) return same(text, snippet)
      const holders = [settings, ...(isObject(settings.servers) ? [settings.servers] : [])].filter((h) => 'nexgraph' in h)
      if (holders.length === 0) return same(text, snippet)
      for (const h of holders) delete h.nexgraph
      if (isObject(settings.servers) && Object.keys(settings.servers).length === 0) delete settings.servers
      if (Object.keys(settings).length === 0) delete root[spec.key]
      return rewrite(root, snippet)
    }
  }
}

/** Codex đọc TOML; NexGraph chỉ tạo `.codex/config.toml` khi chưa có, không phân tích/sửa TOML hiện có (nguồn: install-notes.md). */
const codexPart: Part = {
  part: 'mcp',
  rel: () => join('.codex', 'config.toml'),
  install(text, c) {
    const envTable = Object.entries(PYTHON_ENV_GUARD).map(([k, v]) => `${k} = ${tomlStr(v)}`).join('\n')
    const snippet = `[mcp_servers.nexgraph]\ncommand = ${tomlStr(c.cmd.command)}\nargs = [${mcpArgs(c).map(tomlStr).join(', ')}]\n\n[mcp_servers.nexgraph.env]\n${envTable}\n`
    return text === null ? { status: 'new', after: snippet, snippet } : text === snippet ? same(text, snippet) : invalid(snippet)
  },
  remove(text, c) {
    const snippet = codexPart.install(null, c).snippet
    if (text === null || !text.includes('[mcp_servers.nexgraph]')) return same(text ?? '', snippet)
    return text === snippet ? del(snippet) : invalid(snippet) // tệp có thêm mục khác: gỡ bằng tay
  }
}

// ---- Khối "hỏi graph trước" và tệp quy tắc ----------------------------------------------------------------
const rulesBody = (): string => skillMarkdown().replace(/^---\n[\s\S]*?\n---\n/, '').trimEnd()
/** Khối giữa hai marker trong tệp dùng chung (AGENTS.md, CLAUDE.md, GEMINI.md…): skillMarkdown bỏ frontmatter. */
export function agentsMdBlock(): string {
  return `<!-- nexgraph:start -->\n${rulesBody()}\n<!-- nexgraph:end -->\n`
}
const BLOCK_RE = /<!-- nexgraph:start -->\r?\n[\s\S]*?<!-- nexgraph:end -->\r?\n?/

function blockPart(rel: string): Part {
  return {
    part: 'rules',
    rel: () => rel,
    install(text) {
      if (text === null) return { status: 'new', after: agentsMdBlock(), snippet: agentsMdBlock() }
      // Chỉ thay khối giữa hai dòng đánh dấu; phần ngoài khối giữ nguyên từng byte. Khối theo kiểu xuống dòng của tệp.
      const eol = text.includes('\r\n') ? '\r\n' : '\n'
      const content = agentsMdBlock().replace(/\n/g, eol)
      const has = BLOCK_RE.test(text)
      const after = has ? text.replace(BLOCK_RE, () => content) : `${text.endsWith('\n') || text === '' ? text : `${text}${eol}`}${content}`
      return { status: after === text ? 'up_to_date' : has ? 'update' : 'add', after, snippet: content }
    },
    remove(text) {
      const content = agentsMdBlock()
      if (text === null || !BLOCK_RE.test(text)) return same(text ?? '', content)
      const after = text.replace(BLOCK_RE, '')
      return after.trim() === '' ? del(content) : { status: 'remove', after, snippet: content }
    }
  }
}

/** Tệp mang tên nexgraph do NexGraph sở hữu hoàn toàn (quy tắc .mdc, steering, plugin): ghi đè khi khác, gỡ thì xoá. */
function ownedPart(part: IntegrationPart, rel: string, content: () => string): Part {
  return {
    part,
    rel: () => rel,
    install(text) {
      const c = content()
      return text === null ? { status: 'new', after: c, snippet: c } : text === c ? same(text, c) : { status: 'update', after: c, snippet: c }
    },
    remove: (text) => (text === null ? same('', content()) : del(content()))
  }
}
const withFrontmatter = (front: string) => (): string => `---\n${front}\n---\n\n${rulesBody().trimStart()}\n`

// ---- Skill & Progressive References (W5 1A, sạch thương hiệu NexGraph) ---------------------------------
export interface ProgressiveReferenceDoc {
  name: string
  content: string
}

/** Bộ tài liệu tham chiếu tiến dần `references/*.md` (clean-room, 100% thương hiệu NexGraph). */
export const PROGRESSIVE_REFERENCES: readonly ProgressiveReferenceDoc[] = Object.freeze([
  {
    name: 'workflow.md',
    content: `# Quy trình tra cứu ưu tiên đồ thị NexGraph

1. **Định vị trước khi đọc tệp thô:** bắt đầu bằng \`nexgraph_explore\` (hoặc \`get_context\` / \`search\` / \`query_graph\`) để lấy đúng tệp và khoảng dòng liên quan.
2. **Đọc mã có đích:** dùng \`read_code\` cho khoảng dòng đồ thị chỉ ra, chỉ dùng \`read_file\` / \`grep\` khi cần kiểm tra văn bản ngoài đồ thị.
3. **Đánh giá tác động trước khi sửa:** luôn gọi \`get_impact\`, \`affected\` và \`tests_for\` cho các nút dự kiến chỉnh sửa.
4. **Kiểm độ mới:** nếu \`graph_stats\` báo \`stale=true\`, đối chiếu lại trực tiếp nội dung tệp hiện tại trước khi kết luận.
`
  },
  {
    name: 'mcp-tools.md',
    content: `# Công cụ & Tài nguyên MCP của NexGraph

## Nhóm công cụ chỉ đọc chính
- **Khám phá ngữ cảnh:** \`nexgraph_explore\`, \`get_context\`, \`query_graph\`, \`search\`, \`find\`.
- **Cấu trúc & quan hệ:** \`get_node\`, \`get_neighbors\`, \`get_callers\`, \`shortest_path\`, \`get_community\`, \`god_nodes\`, \`get_architecture\`, \`get_arch_pattern\`.
- **Luồng & tác động:** \`list_flows\`, \`trace_flow\`, \`get_impact\`, \`affected\`, \`tests_for\`.
- **Review PR & đa kho:** \`list_prs\`, \`get_pr_impact\`, \`triage_prs\`, \`review_status\`, \`list_repositories\` (khi chạy \`--global\`).
- **Bộ nhớ:** \`recall\` (chỉ đọc), \`remember\` (chỉ gọi khi người dùng yêu cầu ghi nhớ).

## 6 tài nguyên MCP (\`nexgraph://\`)
- \`nexgraph://report\` · \`nexgraph://stats\` · \`nexgraph://god-nodes\`
- \`nexgraph://surprises\` · \`nexgraph://questions\` · \`nexgraph://audit\`
`
  },
  {
    name: 'impact-and-flows.md',
    content: `# Truy vết luồng thực thi & phân tích vùng ảnh hưởng trong NexGraph

- Dùng \`list_flows\` để xem các điểm vào (\`main\`, \`route\`, \`cli\`, \`event\`) rồi gọi \`trace_flow\` theo ID luồng.
- Trước khi đổi chữ ký hoặc hành vi hàm, gọi \`get_impact\` (lan truyền 2-hop) hoặc \`affected\` (truy vết ngược theo loại quan hệ và độ sâu).
- Gọi \`tests_for\` để xác định tệp kiểm thử liên quan trực tiếp và phát hiện khoảng trống kiểm thử (\`test_gaps\`).
- Phân biệt rõ mức độ tin cậy của cạnh (\`EXTRACTED\`, \`INFERRED\`, \`AMBIGUOUS\`) khi giải thích mối phụ thuộc.
`
  },
  {
    name: 'memory-and-abstain.md',
    content: `# Trích dẫn, Bộ nhớ dự án & Quy tắc Abstain (NexGraph)

- ${CITATION_RULE}
- ${UNTRUSTED_DATA_RULE}
- ${ABSTAIN_RULE}
- Dùng \`recall\` trước các câu hỏi kiến trúc hoặc quyết định kỹ thuật để kiểm tra bài học/quyết định đã lưu trong dự án.
- Chỉ gọi \`remember\` khi người dùng yêu cầu lưu rõ ràng (không gọi trong chế độ chỉ đọc).
`
  }
])

const SKILL_NAME_RE = /^---\r?\n(?:.*\r?\n)*?name:\s*nexgraph\s*\r?\n/
function skillPart(dir: string): Part {
  return {
    part: 'skill',
    rel: () => join(dir, 'nexgraph', 'SKILL.md'),
    install(text) {
      const content = skillMarkdown()
      if (text === null) return { status: 'new', after: content, snippet: content }
      // SKILL.md đã có nội dung khác: không ghi đè skill của người dùng (spec §5.5), giữ trạng thái invalid để dán tay.
      return text === content ? same(text, content) : invalid(content)
    },
    remove(text) {
      const content = skillMarkdown()
      if (text === null) return same('', content)
      return SKILL_NAME_RE.test(text) ? del(content) : invalid(content)
    }
  }
}

function referenceParts(dir: string): Part[] {
  return PROGRESSIVE_REFERENCES.map((ref) => ({
    part: 'skill' as const,
    referenceName: ref.name,
    rel: () => join(dir, 'nexgraph', 'references', ref.name),
    install(text) {
      if (text === null) return { status: 'new', after: ref.content, snippet: ref.content }
      return text === ref.content ? same(text, ref.content) : { status: 'update', after: ref.content, snippet: ref.content }
    },
    remove(text) {
      return text === null ? same('', ref.content) : del(ref.content)
    }
  }))
}

// ---- Hook nhắc dùng graph ---------------------------------------------------------------------------------
// SEC-10: Bọc "..." an toàn cho POSIX (`$`, `` ` ``, `"`, `\`) và Windows (escape `\"`, gấp đôi `\` trước `"`,
// và phá mở rộng `%VAR%` của cmd.exe bằng `"^%"`).
export function quoteHookArg(s: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    if (s !== '' && !/[\s"'$`\\&|;<>()*?%^!]/.test(s)) return s
    const escaped = s
      .replace(/(\\*)"/g, '$1$1\\"')
      .replace(/(\\+)$/, '$1$1')
      .replace(/%/g, '"^%"')
    return `"${escaped}"`
  }
  if (s !== '' && !/[\s"'$`\\&|;<>()*?]/.test(s)) return s
  return `"${s.replace(/[$`"\\]/g, '\\$&')}"`
}
const sh = (s: string): string => quoteHookArg(s)
const guardCommand = (c: Ctx, kind: string, strict: boolean): string =>
  [c.cmd.command, ...c.cmd.args, 'hook-guard', kind, '--project', c.projectRoot, '--data-dir', c.dataDir].map(sh).join(' ') + (strict ? ' --strict' : '')
/** Lệnh của NexGraph: hook-guard có --project (lệnh của công cụ khác không có). */
const isOurCommand = (h: unknown): boolean =>
  isObject(h) && typeof h.command === 'string' && h.command.includes(' hook-guard ') && h.command.includes(' --project ')
const hasOurs = (list: unknown[]): boolean => list.some((g) => isObject(g) && Array.isArray(g.hooks) && g.hooks.some(isOurCommand))
/** Bỏ từng lệnh NexGraph, giữ lệnh khác cùng nhóm; nhóm chỉ bị bỏ khi không còn lệnh nào (như vendor `_strip_graphify_hooks`). */
const stripOurs = (list: unknown[]): unknown[] => list.flatMap((g) => {
  if (!isObject(g) || !Array.isArray(g.hooks) || !g.hooks.some(isOurCommand)) return [g]
  const kept = g.hooks.filter((h) => !isOurCommand(h))
  return kept.length ? [{ ...g, hooks: kept }] : []
})

function hooksPart(rel: string, event: 'PreToolUse' | 'BeforeTool', groups: (c: Ctx) => Json[]): Part {
  const snippetOf = (c: Ctx): string => JSON.stringify({ hooks: { [event]: groups(c) } }, null, 2)
  const load = (text: string | null): { root: Json; list: unknown[] } | null => {
    const root = parseObject(text)
    const hooks = root?.hooks
    if (!root || (hooks !== undefined && !isObject(hooks))) return null
    const list = isObject(hooks) ? hooks[event] : undefined
    if (list !== undefined && !Array.isArray(list)) return null
    return { root, list: list ?? [] }
  }
  return {
    part: 'hook',
    rel: () => rel,
    install(text, c) {
      const snippet = snippetOf(c)
      const loaded = load(text)
      if (!loaded) return invalid(snippet)
      const { root, list } = loaded
      const next = [...stripOurs(list), ...groups(c)]
      if (text !== null && isDeepStrictEqual(next, list)) return same(text, snippet)
      root.hooks = { ...(root.hooks as Json | undefined), [event]: next }
      return { status: text === null ? 'new' : hasOurs(list) ? 'update' : 'add', after: json(root), snippet }
    },
    remove(text, c) {
      const snippet = snippetOf(c)
      if (text === null) return same('', snippet)
      const loaded = load(text)
      if (!loaded) return invalid(snippet)
      const { root, list } = loaded
      if (!hasOurs(list)) return same(text, snippet)
      const hooks = root.hooks as Json
      const kept = stripOurs(list)
      if (kept.length) hooks[event] = kept
      else delete hooks[event]
      if (Object.keys(hooks).length === 0) delete root.hooks
      return rewrite(root, snippet)
    }
  }
}
// Claude Code và CodeBuddy: matcher và timeout giống bản vendor (install.py `_claude_pretooluse_hooks`).
const preToolUse = (c: Ctx): Json[] => [
  { matcher: 'Bash|Grep', hooks: [{ type: 'command', command: guardCommand(c, 'search', c.strict), timeout: 10 }] },
  { matcher: 'Read|Glob', hooks: [{ type: 'command', command: guardCommand(c, 'read', c.strict), timeout: 10 }] }
]
const beforeTool = (c: Ctx): Json[] => [{ matcher: 'read_file|list_directory', hooks: [{ type: 'command', command: guardCommand(c, 'gemini', false) }] }]

// Plugin nhắc một lần mỗi phiên trước lệnh shell đầu tiên. Không dùng dấu ` hay $(...) trong lời nhắc: nó nằm trong echo "...".
const REMINDER = 'echo "[nexgraph] Du an co do thi tri thuc NexGraph. Goi tool MCP query_graph hoac get_context cua server nexgraph de biet tep va dong can xem truoc khi grep hay doc tep tho." ; '
const OPENCODE_PLUGIN = `// NexGraph OpenCode plugin
// OpenCode 2 đọc id và setup() của default export; OpenCode 1 đọc server(). Mỗi bản bỏ qua hàm của bản kia.
// ';' thay cho '&&' vì Windows PowerShell 5.1 không nhận '&&'.
const REMINDER = ${JSON.stringify(REMINDER)};
const reminded = (globalThis.__nexgraphReminded ??= new Set());

export default {
  id: "nexgraph",
  async setup(ctx) {
    await ctx.tool.hook("execute.before", (event) => {
      if (event.tool !== "shell" || typeof event.input?.command !== "string" || reminded.has(event.sessionID)) return;
      event.input = { ...event.input, command: REMINDER + event.input.command };
      reminded.add(event.sessionID);
    });
  },
  async server({ directory }) {
    return {
      "tool.execute.before": async (input, output) => {
        if (input.tool !== "bash" || typeof output.args?.command !== "string" || reminded.has(directory)) return;
        output.args.command = REMINDER + output.args.command;
        reminded.add(directory);
      },
    };
  },
};
`
const KILO_PLUGIN = `// NexGraph Kilo plugin
// ';' thay cho '&&' vì Windows PowerShell 5.1 không nhận '&&'.
const REMINDER = ${JSON.stringify(REMINDER)};

export const NexgraphPlugin = async () => {
  let reminded = false;
  return {
    "tool.execute.before": async (input, output) => {
      if (reminded || input.tool !== "bash" || typeof output.args?.command !== "string") return;
      output.args.command = REMINDER + output.args.command;
      reminded = true;
    },
  };
};
`
const KILO_PLUGIN_REL = join('.kilo', 'plugins', 'nexgraph.js')
/** Kilo nạp plugin theo danh sách `plugin` trong `.kilo/kilo.json` (URI tệp tuyệt đối, như bản vendor). */
const kiloRegisterPart: Part = {
  part: 'hook',
  rel: () => join('.kilo', 'kilo.json'),
  install(text, c) {
    const entry = pathToFileURL(resolveInside(c.root, KILO_PLUGIN_REL)).href
    const snippet = JSON.stringify({ plugin: [entry] }, null, 2)
    const root = parseObject(text)
    if (!root || (root.plugin !== undefined && !Array.isArray(root.plugin))) return invalid(snippet)
    const list = (root.plugin as unknown[] | undefined) ?? []
    if (text !== null && list.includes(entry)) return same(text, snippet)
    root.plugin = [...list, entry]
    return { status: text === null ? 'new' : 'add', after: json(root), snippet }
  },
  remove(text, c) {
    const entry = pathToFileURL(resolveInside(c.root, KILO_PLUGIN_REL)).href
    const snippet = JSON.stringify({ plugin: [entry] }, null, 2)
    if (text === null) return same('', snippet)
    const root = parseObject(text)
    if (!root || (root.plugin !== undefined && !Array.isArray(root.plugin))) return invalid(snippet)
    const list = (root.plugin as unknown[] | undefined) ?? []
    if (!list.includes(entry)) return same(text, snippet)
    const kept = list.filter((p) => p !== entry)
    if (kept.length) root.plugin = kept
    else delete root.plugin
    return rewrite(root, snippet)
  }
}

// ---- Bảng nền tảng ----------------------------------------------------------------------------------------
// Theo `_project_install` của bản vendor (install.py:2187). AGENTS.md và .agents/skills dùng chung giữa nhiều nền tảng.
const AGENTS_MD = blockPart('AGENTS.md')
const agentsMd = (skillDir: string): Part[] => [AGENTS_MD, skillPart(skillDir)]
const PLATFORMS: Record<AgentId, Part[]> = {
  claude: [mcpJsonPart('claude'), blockPart('CLAUDE.md'), skillPart(join('.claude', 'skills')), hooksPart(join('.claude', 'settings.json'), 'PreToolUse', preToolUse)],
  codex: [codexPart, ...agentsMd(join('.codex', 'skills'))],
  gemini: [mcpJsonPart('gemini'), blockPart('GEMINI.md'), skillPart(join('.gemini', 'skills')), hooksPart(join('.gemini', 'settings.json'), 'BeforeTool', beforeTool)],
  cursor: [mcpJsonPart('cursor'), ownedPart('rules', join('.cursor', 'rules', 'nexgraph.mdc'), withFrontmatter('description: Đồ thị tri thức NexGraph của dự án\nalwaysApply: true'))],
  opencode: [mcpJsonPart('opencode'), ...agentsMd(join('.opencode', 'skills')), ownedPart('hook', join('.opencode', 'plugins', 'nexgraph.js'), () => OPENCODE_PLUGIN)],
  kilo: [...agentsMd(join('.kilo', 'skills')), ownedPart('hook', KILO_PLUGIN_REL, () => KILO_PLUGIN), kiloRegisterPart],
  aider: agentsMd(join('.aider')),
  amp: agentsMd(join('.agents', 'skills')),
  vscode: [mcpJsonPart('vscode'), blockPart(join('.github', 'copilot-instructions.md')), skillPart(join('.copilot', 'skills'))],
  claw: agentsMd(join('.openclaw', 'skills')),
  droid: agentsMd(join('.factory', 'skills')),
  trae: agentsMd(join('.trae', 'skills')),
  'trae-cn': agentsMd(join('.trae-cn', 'skills')),
  antigravity: [ownedPart('rules', join('.agents', 'rules', 'nexgraph.md'), withFrontmatter('trigger: always_on\ndescription: Đồ thị tri thức NexGraph của dự án')), skillPart(join('.agents', 'skills'))],
  hermes: agentsMd(join('.hermes', 'skills')),
  kiro: [mcpJsonPart('kiro'), ownedPart('rules', join('.kiro', 'steering', 'nexgraph.md'), withFrontmatter('inclusion: always')), skillPart(join('.kiro', 'skills'))],
  pi: [skillPart(join('.pi', 'skills'))],
  devin: [ownedPart('rules', join('.windsurf', 'rules', 'nexgraph.md'), withFrontmatter('trigger: always_on')), skillPart(join('.devin', 'skills'))],
  codebuddy: [blockPart('CODEBUDDY.md'), skillPart(join('.codebuddy', 'skills')), hooksPart(join('.codebuddy', 'settings.json'), 'PreToolUse', preToolUse)],
  kimi: [skillPart(join('.kimi', 'skills'))],
  agents: agentsMd(join('.agents', 'skills'))
}

/** Thư mục skill tương đối cho mỗi nền tảng (dùng để gắn `references/*.md` cho cả scope project lẫn user). */
const PROJECT_SKILL_DIRS: Partial<Record<AgentId, string>> = {
  claude: join('.claude', 'skills'),
  codex: join('.codex', 'skills'),
  gemini: join('.gemini', 'skills'),
  opencode: join('.opencode', 'skills'),
  kilo: join('.kilo', 'skills'),
  aider: '.aider',
  amp: join('.agents', 'skills'),
  vscode: join('.copilot', 'skills'),
  claw: join('.openclaw', 'skills'),
  droid: join('.factory', 'skills'),
  trae: join('.trae', 'skills'),
  'trae-cn': join('.trae-cn', 'skills'),
  antigravity: join('.agents', 'skills'),
  hermes: join('.hermes', 'skills'),
  kiro: join('.kiro', 'skills'),
  pi: join('.pi', 'skills'),
  devin: join('.devin', 'skills'),
  codebuddy: join('.codebuddy', 'skills'),
  kimi: join('.kimi', 'skills'),
  agents: join('.agents', 'skills')
}

const USER_OPENCODE_DIR = join('.config', 'opencode')
const USER_SKILL_DIRS: Partial<Record<AgentId, string>> = {
  ...PROJECT_SKILL_DIRS,
  opencode: join(USER_OPENCODE_DIR, 'skills')
}

const userAgentsMd = (dir: string, skillDir: string): Part[] => [blockPart(join(dir, 'AGENTS.md')), skillPart(skillDir)]
const USER_PLATFORMS: Record<AgentId, Part[]> = {
  claude: [mcpJsonPart('claude', () => '.claude.json'), blockPart(join('.claude', 'CLAUDE.md')), skillPart(join('.claude', 'skills')), hooksPart(join('.claude', 'settings.json'), 'PreToolUse', preToolUse)],
  codex: [codexPart, ...userAgentsMd('.codex', join('.codex', 'skills'))],
  gemini: [mcpJsonPart('gemini'), blockPart(join('.gemini', 'GEMINI.md')), skillPart(join('.gemini', 'skills')), hooksPart(join('.gemini', 'settings.json'), 'BeforeTool', beforeTool)],
  cursor: [mcpJsonPart('cursor'), ownedPart('rules', join('.cursor', 'rules', 'nexgraph.mdc'), withFrontmatter('description: Đồ thị tri thức NexGraph toàn người dùng\nalwaysApply: true'))],
  opencode: [mcpJsonPart('opencode', () => join(USER_OPENCODE_DIR, 'opencode.json')), ...userAgentsMd(USER_OPENCODE_DIR, join(USER_OPENCODE_DIR, 'skills')), ownedPart('hook', join(USER_OPENCODE_DIR, 'plugins', 'nexgraph.js'), () => OPENCODE_PLUGIN)],
  kilo: [...userAgentsMd('.kilo', join('.kilo', 'skills')), ownedPart('hook', KILO_PLUGIN_REL, () => KILO_PLUGIN), kiloRegisterPart],
  aider: userAgentsMd('.aider', '.aider'),
  amp: userAgentsMd('.agents', join('.agents', 'skills')),
  vscode: [mcpJsonPart('vscode'), blockPart(join('.copilot', 'copilot-instructions.md')), skillPart(join('.copilot', 'skills'))],
  claw: userAgentsMd('.openclaw', join('.openclaw', 'skills')),
  droid: userAgentsMd('.factory', join('.factory', 'skills')),
  trae: userAgentsMd('.trae', join('.trae', 'skills')),
  'trae-cn': userAgentsMd('.trae-cn', join('.trae-cn', 'skills')),
  antigravity: [ownedPart('rules', join('.agents', 'rules', 'nexgraph.md'), withFrontmatter('trigger: always_on\ndescription: Đồ thị tri thức NexGraph toàn người dùng')), skillPart(join('.agents', 'skills'))],
  hermes: userAgentsMd('.hermes', join('.hermes', 'skills')),
  kiro: [mcpJsonPart('kiro'), ownedPart('rules', join('.kiro', 'steering', 'nexgraph.md'), withFrontmatter('inclusion: always')), skillPart(join('.kiro', 'skills'))],
  pi: [skillPart(join('.pi', 'skills'))],
  devin: [ownedPart('rules', join('.windsurf', 'rules', 'nexgraph.md'), withFrontmatter('trigger: always_on')), skillPart(join('.devin', 'skills'))],
  codebuddy: [blockPart(join('.codebuddy', 'CODEBUDDY.md')), skillPart(join('.codebuddy', 'skills')), hooksPart(join('.codebuddy', 'settings.json'), 'PreToolUse', preToolUse)],
  kimi: [skillPart(join('.kimi', 'skills'))],
  agents: userAgentsMd('.agents', join('.agents', 'skills'))
}

function isOpenCodeOwnedRel(relPath: string): boolean {
  const parts = relPath.toLowerCase().split(/[/\\]/).filter(Boolean)
  return parts[0] === '.opencode' && parts.slice(1).every((seg) => !isProtectedRel(seg))
}

/**
 * Riêng thao tác cài/gỡ tích hợp OpenCode của người dùng được phép chạm `.opencode/` (vẫn chặn
 * symlink, path traversal qua `isWithin` + `lstatSync`, và vẫn chặn mọi tên nhạy cảm khác như `.env`/`.git`).
 * Mọi đường đọc/ghi khác qua `resolveInside` & `isProtectedRel` vẫn khoá cứng `.opencode`.
 */
function resolveIntegrationPartPath(agent: AgentId, root: string, relPath: string): string {
  if (agent !== 'opencode' || !isOpenCodeOwnedRel(relPath)) {
    return resolveInside(root, relPath)
  }
  if (isAbsolute(relPath) || (process.platform === 'win32' && relPath.includes(':'))) {
    throw new FsError('outside_project', `Đường dẫn nằm ngoài dự án: ${relPath}`)
  }
  const realRoot = realpathSync.native(root)
  const target = resolve(realRoot, relPath)
  const segments = relPath.split(/[/\\]/).filter(Boolean)
  let cur = realRoot
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new FsError('outside_project', `Đường dẫn nằm ngoài dự án: ${relPath}`)
    }
    cur = join(cur, seg)
    try {
      if (lstatSync(cur).isSymbolicLink()) {
        throw new FsError('outside_project', `Đường dẫn nằm ngoài dự án: ${relPath}`)
      }
    } catch (error) {
      if (error instanceof FsError) throw error
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  if (!isWithin(realRoot, target)) {
    throw new FsError('outside_project', `Đường dẫn nằm ngoài dự án: ${relPath}`)
  }
  try {
    const realTarget = realpathSync.native(target)
    if (!isOpenCodeOwnedRel(relative(realRoot, realTarget))) {
      throw new FsError('protected_path', `Tệp hoặc thư mục được bảo vệ: ${relPath}`)
    }
  } catch (error) {
    if (error instanceof FsError) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return target
}

/**
 * Tính tuần tự qua lớp phủ trong bộ nhớ: hai phần cùng một tệp (MCP + hook của Gemini) cho xem trước khớp kết quả cuối.
 * Plan không ghi gì; resolveInside (và resolveIntegrationPartPath cho `.opencode/*` của OpenCode) chặn mọi symlink thoát khỏi thư mục gốc đích.
 */
function plan(agent: AgentId, parts: Part[], ctx: Ctx, mode: 'install' | 'remove'): IntegrationPlan[] {
  const overlay = new Map<string, string | null>()
  return parts.map((p) => {
    const path = resolveIntegrationPartPath(agent, ctx.root, p.rel(ctx.root))
    const text = overlay.has(path) ? (overlay.get(path) ?? null) : existsSync(path) ? readFileSync(path, 'utf8') : null
    const r = p[mode](text, ctx)
    if (r.status !== 'up_to_date' && r.status !== 'invalid') overlay.set(path, r.status === 'delete' ? null : r.after)
    return {
      agent,
      part: p.part,
      path,
      exists: text !== null,
      ...r,
      ...(ctx.scope === 'user' ? { scope: 'user' as const } : {}),
      ...(p.referenceName ? { referenceName: p.referenceName } : {})
    }
  })
}

/** Dọn thư mục rỗng còn lại sau khi xoá tệp (vd. `.claude/skills/nexgraph`), dừng ở gốc đích hoặc thư mục còn tệp. */
function removeEmptyParents(path: string, root: string): void {
  const top = realpathSync.native(root) // đường dẫn trong plan đã là realpath (resolveInside)
  for (let dir = dirname(path); dir !== top && dir.startsWith(top + sep); dir = dirname(dir)) {
    try { rmdirSync(dir) } catch { return } // thư mục còn tệp khác
  }
}

/** Ghi theo thứ tự; phần invalid bị bỏ qua (dán tay), không chặn các phần khác. Tính lại từ đĩa ngay lúc ghi. */
function write(plans: IntegrationPlan[], root: string): IntegrationPlan[] {
  for (const p of plans) {
    if (p.status === 'up_to_date' || p.status === 'invalid') continue
    if (p.status === 'delete') {
      rmSync(p.path, { force: true })
      removeEmptyParents(p.path, root)
      continue
    }
    mkdirSync(dirname(p.path), { recursive: true })
    writeFileSync(p.path, p.after)
  }
  return plans
}

const scopeOf = (opts?: IntegrationOptions): IntegrationScope => (opts?.scope === 'user' ? 'user' : 'project')

const partsOf = (agent: AgentId, opts?: IntegrationOptions): Part[] => {
  // agent đến từ renderer qua IPC: tên lạ thì báo lỗi rõ thay vì TypeError.
  if (!Object.hasOwn(PLATFORMS, agent)) throw Object.assign(new Error(`Không có nền tảng ${String(agent)}`), { code: 'unknown_agent' })
  const scope = scopeOf(opts)
  const base = scope === 'user' ? USER_PLATFORMS[agent] : PLATFORMS[agent]
  // Scope `user` bật sẵn progressive `references/*.md` trừ khi tắt tường minh; scope `project` bật qua `includeReferences: true`
  // (giữ nguyên hành vi & snapshot mặc định của dự án khi không truyền tuỳ chọn).
  const wantRefs = opts?.includeReferences === true || (scope === 'user' && opts?.includeReferences !== false)
  if (!wantRefs) return base
  const skillDir = scope === 'user' ? USER_SKILL_DIRS[agent] : PROJECT_SKILL_DIRS[agent]
  return skillDir ? [...base, ...referenceParts(skillDir)] : base
}

const targetRootOf = (projectRoot: string, scope: IntegrationScope, homeOverride?: string): string =>
  scope === 'user' ? (homeOverride ?? homedir()) : projectRoot

const ctxOf = (projectRoot: string, cmd: EngineCommand, dataDir: string, opts?: IntegrationOptions, homeOverride?: string): Ctx => {
  const scope = scopeOf(opts)
  return { root: targetRootOf(projectRoot, scope, homeOverride), projectRoot, cmd, dataDir, strict: !!opts?.strict, scope }
}

export const planPlatform = (
  agent: AgentId,
  root: string,
  cmd: EngineCommand,
  dataDir: string,
  opts?: IntegrationOptions,
  homeOverride?: string
): IntegrationPlan[] =>
  plan(agent, partsOf(agent, opts), ctxOf(root, cmd, dataDir, opts, homeOverride), 'install')

export const applyPlatform = (
  agent: AgentId,
  root: string,
  cmd: EngineCommand,
  dataDir: string,
  opts?: IntegrationOptions,
  homeOverride?: string
): IntegrationPlan[] => {
  const ctx = ctxOf(root, cmd, dataDir, opts, homeOverride)
  return write(plan(agent, partsOf(agent, opts), ctx, 'install'), ctx.root)
}

export const planUninstall = (
  agent: AgentId,
  root: string,
  cmd: EngineCommand,
  dataDir: string,
  opts?: IntegrationOptions,
  homeOverride?: string
): IntegrationPlan[] =>
  plan(agent, partsOf(agent, opts), ctxOf(root, cmd, dataDir, opts, homeOverride), 'remove')

export const applyUninstall = (
  agent: AgentId,
  root: string,
  cmd: EngineCommand,
  dataDir: string,
  opts?: IntegrationOptions,
  homeOverride?: string
): IntegrationPlan[] => {
  const ctx = ctxOf(root, cmd, dataDir, opts, homeOverride)
  return write(plan(agent, partsOf(agent, opts), ctx, 'remove'), ctx.root)
}

/**
 * Chỉ đọc đúng tệp cấu hình MCP mà NexGraph ghi cho một nền tảng (không đọc AGENTS.md/skill/hook/settings).
 * Dùng cho `detectAgents()` (W4.3): trả true khi mục `nexgraph` trong tệp MCP khớp cấu hình NexGraph tạo ra.
 * Không ghi gì; tệp không đọc được/symlink thoát gốc được coi là chưa nối (không ném lỗi).
 */
export function isMcpConfigured(
  agent: AgentId,
  root: string,
  cmd: EngineCommand,
  dataDir: string,
  opts?: IntegrationOptions,
  homeOverride?: string
): boolean {
  try {
    const ctx = ctxOf(root, cmd, dataDir, opts, homeOverride)
    const mcp = partsOf(agent, opts).filter((part) => part.part === 'mcp')
    if (mcp.length === 0) return false
    return plan(agent, mcp, ctx, 'install').some((entry) => entry.status === 'up_to_date')
  } catch {
    return false
  }
}

/** Chỉ phần cấu hình MCP của một nền tảng (giữ cho các test và lệnh sao chép cấu hình cũ). */
export function planIntegration(agent: McpAgent, projectPath: string, cmd: EngineCommand, dataDir: string): IntegrationPlan {
  return plan(agent, [agent === 'codex' ? codexPart : mcpJsonPart(agent)], ctxOf(projectPath, cmd, dataDir), 'install')[0]
}

export function applyIntegration(agent: McpAgent, projectPath: string, cmd: EngineCommand, dataDir: string): IntegrationPlan {
  const p = planIntegration(agent, projectPath, cmd, dataDir)
  if (p.status === 'invalid') throw Object.assign(new Error('Tệp cấu hình hiện có không phải JSON hợp lệ'), { code: 'invalid_config' })
  return write([p], projectPath)[0]
}
