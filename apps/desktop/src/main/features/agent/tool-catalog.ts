import { randomUUID } from 'node:crypto'
import type { AgentExecutionSettings, AgentMode } from '@nexgraph/contracts/agent-types'
import type {
  BatchQueryStep,
  BatchQueryToolName,
  ToolCatalogEffect,
  ToolCatalogEntry
} from '@nexgraph/contracts/m5-extensions'
import { escapeDisplayIdentifier, scrubPromptWhitespace } from '@nexgraph/contracts/text-sanitize'
import { readJson, writeJson } from '../../platform/settings'
import { NEX_DISABLED_TOOLS } from './nex/config'
import { getDisabledTools } from './tool-profiles'
import { TOOL_DEFS } from './tools'
import { scrubPolicyMetadata } from './trust'

export type ToolPermissionLabel = 'read_only' | 'write_gated' | 'disabled'

export type ToolCatalogGroup =
  | 'graph'
  | 'file'
  | 'edit'
  | 'command'
  | 'web'
  | 'memory'
  | 'mcp'
  | 'builtin_disabled'

export interface ToolCatalogItem extends ToolCatalogEntry {
  permission_label: ToolPermissionLabel
  group: ToolCatalogGroup
  version: string
  limits: string
  runtime_sources: readonly ('tools_list' | 'profile' | 'session_permission' | 'runtime')[]
}

export interface SubagentControlOptions {
  /** P0-16: mặc định false. Chỉ cho phép mở khi cả enabled && isolationVerified đều true. */
  enabled?: boolean
  isolationVerified?: boolean
  reason?: string
}

export interface BuildToolCatalogInput {
  mode: AgentMode
  execution?: Partial<AgentExecutionSettings>
  projectId?: string
  disabledTools?: readonly string[]
  trusted?: boolean
  subagentControl?: SubagentControlOptions
  runtimeTools?: readonly string[]
  batchQueryEnabled?: boolean
}

export interface ToolCatalogReport {
  mention: '@tools.catalog'
  mode: AgentMode
  allowCommands: boolean
  subagentEnabled: boolean
  counts: {
    total: number
    read_only: number
    write_gated: number
    disabled: number
    loaded: number
  }
  groups: ToolCatalogGroup[]
  tools: ToolCatalogItem[]
  metadataOnly: true
}

export interface FilterToolCatalogOptions {
  group?: 'all' | ToolCatalogGroup
  permission?: 'all' | ToolPermissionLabel
  search?: string
  includeDisabled?: boolean
}

export type ToolAliasResolution =
  | { allowed: true; entry: ToolCatalogItem }
  | { allowed: false; reason: string; entry?: ToolCatalogItem }

export const CATALOG_SCHEMA_VERSION = 'v1'

export const QUERY_STUDIO_PREFS_KEY = 'queryStudioTemplates'
export const QUERY_STUDIO_SCHEMA_VERSION = 1
export const MAX_QUERY_TEMPLATE_STEPS = 10
export const MAX_QUERY_STUDIO_TEMPLATES = 50

/** Danh sách cứng công cụ READ_ONLY được phép trong Query Studio / batch_query (`G041` / `D06`). */
export const READ_ONLY_BATCH_TOOLS: readonly BatchQueryToolName[] = [
  'search',
  'get_node',
  'get_neighbors',
  'get_impact',
  'trace_flow',
  'list_routes',
  'list_screens',
  'get_architecture',
  'recall'
]

const READ_ONLY_BATCH_SET = new Set<string>(READ_ONLY_BATCH_TOOLS)
const FORBIDDEN_TEMPLATE_TOOLS = new Set([
  'batch_query',
  'nexgraph_batch_query',
  'edit',
  'write',
  'shell',
  'run_process',
  'execute',
  'subagent',
  'nexgraph_remember',
  'remember',
  'webfetch',
  'websearch'
])
const FORBIDDEN_PARAM_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'sql',
  'cypher',
  'script',
  'eval',
  'code',
  'exec',
  'shell',
  'command'
])

export interface SavedQueryTemplate {
  id: string
  version: number
  name: string
  description?: string
  projectId?: string
  steps: BatchQueryStep[]
  readOnly: true
  createdAt: number
  updatedAt: number
}

export interface SaveQueryTemplateInput {
  id?: string
  name: string
  description?: string
  projectId?: string
  steps: readonly BatchQueryStep[]
}

export type QueryTemplateValidationResult =
  | { ok: true; value: { id?: string; name: string; description?: string; projectId?: string; steps: BatchQueryStep[] } }
  | { ok: false; error: string }

interface StaticToolSpec {
  name: string
  group: ToolCatalogGroup
  purpose: string
  candidateAliases: readonly string[]
  profileKeys: readonly string[]
  parametersSummary: string
  limits: string
  redactedExample: unknown
  kind: 'read_only' | 'edit' | 'command' | 'memory' | 'web' | 'mcp_resource' | 'batch_conditional'
}

const TOOL_DEF_DESCRIPTION_BY_NAME = new Map(
  TOOL_DEFS.map((def) => [def.function.name, def.function.description])
)

const STATIC_TOOL_SPECS: readonly StaticToolSpec[] = [
  {
    name: 'nexgraph_explore',
    group: 'graph',
    purpose: 'Mega-tool khám phá mã nguồn hợp nhất (RRF + RWR + luồng + blast radius) qua SourcePolicy.',
    candidateAliases: ['explore'],
    profileKeys: ['explore', 'nexgraph_explore'],
    parametersSummary: 'query: string, mode?: keyword|semantic|hybrid|entity|topic|text, budget?: number',
    limits: 'Chỉ đọc · tối đa theo budget token · lọc SourcePolicy',
    redactedExample: { query: 'auth guard', mode: 'hybrid', budget: 4000 },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_get_context',
    group: 'graph',
    purpose: TOOL_DEF_DESCRIPTION_BY_NAME.get('get_context') ?? 'Lấy các nút và đoạn mã liên quan nhất tới một câu hỏi.',
    candidateAliases: ['get_context'],
    profileKeys: ['get_context', 'nexgraph_get_context'],
    parametersSummary: 'question: string, budget?: integer',
    limits: 'Chỉ đọc · cắt gọn theo ngân sách token',
    redactedExample: { question: 'Luồng xác thực JWT hoạt động thế nào?', budget: 3200 },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_search',
    group: 'graph',
    purpose: TOOL_DEF_DESCRIPTION_BY_NAME.get('search') ?? 'Tìm ký hiệu hoặc tệp theo tên/từ khoá.',
    candidateAliases: ['search'],
    profileKeys: ['search', 'nexgraph_search'],
    parametersSummary: 'query: string, kinds?: string[], limit?: integer',
    limits: 'Chỉ đọc · tối đa 50 kết quả/trang',
    redactedExample: { query: 'AuthService', kinds: ['class'], limit: 10 },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_find',
    group: 'graph',
    purpose: 'Tìm danh sách nút theo loại cụ thể (class, function, route, table, document…).',
    candidateAliases: [],
    profileKeys: ['nexgraph_find'],
    parametersSummary: 'kind: string, query?: string, limit?: integer',
    limits: 'Chỉ đọc · lọc qua ModelGraph/SourcePolicy',
    redactedExample: { kind: 'route', limit: 20 },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_get_node',
    group: 'graph',
    purpose: TOOL_DEF_DESCRIPTION_BY_NAME.get('get_node') ?? 'Lấy chi tiết một nút đồ thị theo ID.',
    candidateAliases: ['get_node'],
    profileKeys: ['get_node', 'nexgraph_get_node'],
    parametersSummary: 'node_id: string, sections?: string[]',
    limits: 'Chỉ đọc · tối đa 1 nút + metadata liên quan',
    redactedExample: { node_id: 'src/auth/service.ts::AuthService.login#method' },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_get_neighbors',
    group: 'graph',
    purpose: TOOL_DEF_DESCRIPTION_BY_NAME.get('get_neighbors') ?? 'Truy vấn láng giềng gọi hàm / import / kế thừa của một nút.',
    candidateAliases: ['get_neighbors'],
    profileKeys: ['get_neighbors', 'nexgraph_get_neighbors'],
    parametersSummary: 'node_id: string, direction?: in|out|both, depth?: integer, limit?: integer',
    limits: 'Chỉ đọc · phân trang theo cursor',
    redactedExample: { node_id: 'src/auth/service.ts::AuthService.login#method', direction: 'in', limit: 20 },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_get_callers',
    group: 'graph',
    purpose: 'Liệt kê nơi gọi hoặc import một nút kèm đối chiếu văn bản/bí danh (cross_check).',
    candidateAliases: ['get_callers'],
    profileKeys: ['get_callers', 'nexgraph_get_callers'],
    parametersSummary: 'node_id: string, cross_check?: boolean, limit?: integer',
    limits: 'Chỉ đọc · kèm bằng chứng file:line',
    redactedExample: { node_id: 'src/auth/guard.ts::canActivate#method', cross_check: true },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_tests_for',
    group: 'graph',
    purpose: 'Tìm các tệp và ca kiểm thử liên quan tới một ký hiệu.',
    candidateAliases: ['tests_for'],
    profileKeys: ['tests_for', 'nexgraph_tests_for'],
    parametersSummary: 'node_id: string, include_paths?: boolean',
    limits: 'Chỉ đọc · tối đa theo độ phủ đồ thị',
    redactedExample: { node_id: 'src/auth/service.ts::AuthService.login#method', include_paths: true },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_list_flows',
    group: 'graph',
    purpose: TOOL_DEF_DESCRIPTION_BY_NAME.get('list_flows') ?? 'Liệt kê các luồng thực thi từ điểm vào.',
    candidateAliases: ['list_flows'],
    profileKeys: ['list_flows', 'nexgraph_list_flows'],
    parametersSummary: 'query?: string, kind?: string, limit?: integer',
    limits: 'Chỉ đọc · tối đa 50 luồng',
    redactedExample: { query: 'checkout', limit: 15 },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_trace_flow',
    group: 'graph',
    purpose: TOOL_DEF_DESCRIPTION_BY_NAME.get('trace_flow') ?? 'Truy vết các bước của một luồng kèm hàm gọi và dòng gọi.',
    candidateAliases: ['trace_flow'],
    profileKeys: ['trace_flow', 'nexgraph_trace_flow'],
    parametersSummary: 'flow_id?: integer, entry?: string',
    limits: 'Chỉ đọc · giữ thứ tự gọi xác định',
    redactedExample: { flow_id: 12 },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_get_architecture',
    group: 'graph',
    purpose: TOOL_DEF_DESCRIPTION_BY_NAME.get('get_architecture') ?? 'Xem các khối kiến trúc và cạnh giữa chúng.',
    candidateAliases: ['get_architecture'],
    profileKeys: ['get_architecture', 'nexgraph_get_architecture'],
    parametersSummary: 'view?: blocks|folder|c4|atlas, parent?: string',
    limits: 'Chỉ đọc · tối đa 12 khối/cấp',
    redactedExample: { view: 'blocks' },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_get_impact',
    group: 'graph',
    purpose: TOOL_DEF_DESCRIPTION_BY_NAME.get('get_impact') ?? 'Phân tích vùng ảnh hưởng và test liên quan khi sửa một nút.',
    candidateAliases: ['get_impact'],
    profileKeys: ['get_impact', 'nexgraph_get_impact'],
    parametersSummary: 'node_id: string, token_budget?: integer, include_cochange?: boolean',
    limits: 'Chỉ đọc · giới hạn theo token_budget',
    redactedExample: { node_id: 'src/orders/service.ts::createOrder#method', token_budget: 2400 },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_read_code',
    group: 'graph',
    purpose: TOOL_DEF_DESCRIPTION_BY_NAME.get('read_code') ?? 'Đọc đoạn mã của tệp đã lập chỉ mục.',
    candidateAliases: ['read_code'],
    profileKeys: ['read_code', 'nexgraph_read_code'],
    parametersSummary: 'file: string, start?: integer, end?: integer',
    limits: 'Chỉ đọc · tối đa 2.000 dòng · lọc SourcePolicy',
    redactedExample: { file: 'src/auth/service.ts', start: 1, end: 60 },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_query_graph',
    group: 'graph',
    purpose: 'Truy vấn đồ thị con theo câu hỏi và bộ lọc chỉ đọc.',
    candidateAliases: ['query_graph'],
    profileKeys: ['query_graph', 'nexgraph_query_graph'],
    parametersSummary: 'query: string, view?: string',
    limits: 'Chỉ đọc · không nhận SQL/Cypher tự do',
    redactedExample: { query: 'auth middleware dependencies' },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_graph_stats',
    group: 'graph',
    purpose: 'Xem độ tươi (stale), độ phủ và thống kê tổng của đồ thị.',
    candidateAliases: ['graph_stats'],
    profileKeys: ['graph_stats', 'nexgraph_graph_stats'],
    parametersSummary: 'sections?: string[]',
    limits: 'Chỉ đọc · metadata thống kê',
    redactedExample: { sections: ['freshness', 'stats'] },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_list_routes',
    group: 'graph',
    purpose: 'Liệt kê HTTP endpoint, middleware, DTO và bảng DB liên quan.',
    candidateAliases: ['list_routes'],
    profileKeys: ['list_routes', 'nexgraph_list_routes'],
    parametersSummary: 'view?: string, run_id?: string',
    limits: 'Chỉ đọc · dữ liệu runtime đã bỏ secret/query/cookie',
    redactedExample: { view: 'catalog' },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_list_screens',
    group: 'graph',
    purpose: 'Liệt kê màn hình UI, điều hướng, state và design tokens.',
    candidateAliases: ['list_screens'],
    profileKeys: ['list_screens', 'nexgraph_list_screens'],
    parametersSummary: 'sections?: string[]',
    limits: 'Chỉ đọc · không tiêm CSS thô',
    redactedExample: { sections: ['screens'] },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_recall',
    group: 'memory',
    purpose: 'Tra cứu bài học, quyết định và ghi chú đã lưu trong bộ nhớ đồ thị.',
    candidateAliases: ['recall'],
    profileKeys: ['recall', 'nexgraph_recall'],
    parametersSummary: 'node_id?: string, scope?: investigation|annotations|lessons|all',
    limits: 'Chỉ đọc · lọc SourcePolicy',
    redactedExample: { scope: 'lessons' },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_batch_query',
    group: 'graph',
    purpose: 'Thực thi chuỗi bước đọc có whitelist cứng (tối đa 10 bước, fail-closed theo ngân sách).',
    candidateAliases: ['batch_query'],
    profileKeys: ['batch_query', 'nexgraph_batch_query'],
    parametersSummary: 'steps: BatchQueryStep[], token_budget?: number, byte_budget?: number',
    limits: 'Chỉ đọc · cấm đệ quy · tối đa 10 bước · đã đạt đối chứng G041',
    redactedExample: {
      steps: [
        { id: 's1', tool: 'search', params: { query: 'AuthService', limit: 5 } },
        { id: 's2', tool: 'get_neighbors', params: { direction: 'in' }, depends_on: 's1', ref_field: 'node_id' }
      ]
    },
    kind: 'batch_conditional'
  },
  {
    name: 'nexgraph_search_tools',
    group: 'graph',
    purpose: 'Tìm kiếm và khám phá dần công cụ đọc phù hợp theo chế độ hiện hành (giảm chi phí schema).',
    candidateAliases: ['search_tools'],
    profileKeys: ['search_tools', 'nexgraph_search_tools'],
    parametersSummary: 'query?: string, limit?: integer, read_only_only?: boolean, include_schema?: boolean, exclude_tools?: string[]',
    limits: 'Chỉ đọc · chỉ trả công cụ đúng quyền · không lộ bí danh bị cấm',
    redactedExample: { query: 'vùng ảnh hưởng blast radius', limit: 3, read_only_only: true },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_read_file',
    group: 'file',
    purpose: 'Đọc tệp hoặc liệt kê thư mục thông qua SourcePolicy, che secret và --file-guard.',
    candidateAliases: ['read'],
    profileKeys: ['read', 'nexgraph_read_file'],
    parametersSummary: 'path: string, start?: integer, end?: integer, view?: outline',
    limits: 'Chỉ đọc · ẩn .env/khoá/.git · che [redacted]',
    redactedExample: { path: 'src/app.ts', start: 1, end: 40 },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_grep',
    group: 'file',
    purpose: 'Tìm chuỗi hoặc biểu thức chính quy trong tệp dự án qua SourcePolicy.',
    candidateAliases: ['grep'],
    profileKeys: ['grep', 'nexgraph_grep'],
    parametersSummary: 'pattern: string, path?: string, enclosing?: boolean',
    limits: 'Chỉ đọc · bỏ qua node_modules/dist/.env',
    redactedExample: { pattern: 'Authorization', path: 'src' },
    kind: 'read_only'
  },
  {
    name: 'nexgraph_glob',
    group: 'file',
    purpose: 'Tìm đường dẫn tệp theo mẫu glob qua SourcePolicy.',
    candidateAliases: ['find', 'ls'],
    profileKeys: ['find', 'ls', 'nexgraph_glob'],
    parametersSummary: 'pattern: string, path?: string',
    limits: 'Chỉ đọc · ẩn tệp bị loại trừ bởi SourcePolicy',
    redactedExample: { pattern: '**/*.ts', path: 'src' },
    kind: 'read_only'
  },
  {
    name: 'edit',
    group: 'edit',
    purpose: 'Chỉnh sửa từng phần tệp dự án qua ApprovalGate kèm bản xem trước diff.',
    candidateAliases: [],
    profileKeys: ['edit'],
    parametersSummary: 'path: string, edits: Array<{ oldText, newText }>',
    limits: 'Cần duyệt ở chế độ Sửa · chặn .env/.git/hooks/symlink · chống TOCTOU',
    redactedExample: { path: 'src/auth/service.ts', edits: [{ oldText: 'timeout = 5', newText: 'timeout = 10' }] },
    kind: 'edit'
  },
  {
    name: 'write',
    group: 'edit',
    purpose: 'Tạo tệp mới hoặc ghi tệp trong dự án qua ApprovalGate kèm bản xem trước.',
    candidateAliases: [],
    profileKeys: ['write'],
    parametersSummary: 'path: string, content: string',
    limits: 'Cần duyệt ở chế độ Sửa · chặn .env/.git/hooks/symlink',
    redactedExample: { path: 'src/auth/types.ts', content: 'export type SessionState = "active" | "expired"\n' },
    kind: 'edit'
  },
  {
    name: 'shell',
    group: 'command',
    purpose: 'Chạy lệnh build/test trong thư mục dự án qua ApprovalGate và lọc biến môi trường bí mật.',
    candidateAliases: ['run_process'],
    profileKeys: ['run_process', 'shell'],
    parametersSummary: 'command: string, cwd?: string',
    limits: 'Tắt mặc định (allowCommands=false) · chỉ chạy ở chế độ Sửa khi được duyệt từng lệnh',
    redactedExample: { command: 'pnpm test --filter auth' },
    kind: 'command'
  },
  {
    name: 'nexgraph_remember',
    group: 'memory',
    purpose: 'Ghi bền bài học, quyết định hoặc sự cố vào bảng ky_uc của đồ thị.',
    candidateAliases: ['remember'],
    profileKeys: ['nexgraph_remember', 'remember'],
    parametersSummary: 'node_id: string, kind: string, content: string',
    limits: 'Cần duyệt ở chế độ Sửa · bị chặn ở chế độ Hỏi và Kế hoạch',
    redactedExample: { node_id: 'src/auth/service.ts#file', kind: 'decision', content: 'Luôn kiểm tra token expiry trước refresh.' },
    kind: 'memory'
  },
  {
    name: 'webfetch',
    group: 'web',
    purpose: 'Đọc tài liệu từ URL công khai qua ApprovalGate và bộ lọc chống SSRF.',
    candidateAliases: [],
    profileKeys: ['webfetch'],
    parametersSummary: 'url: string',
    limits: 'Luôn hỏi duyệt · chặn localhost/LAN/metadata/credentials',
    redactedExample: { url: 'https://nodejs.org/api/fs.html' },
    kind: 'web'
  },
  {
    name: 'websearch',
    group: 'web',
    purpose: 'Tìm kiếm thông tin kỹ thuật ngoài dự án qua nhà cung cấp Exa và ApprovalGate.',
    candidateAliases: [],
    profileKeys: ['websearch'],
    parametersSummary: 'query: string',
    limits: 'Luôn hỏi duyệt · không đưa secret/mã nguồn nội bộ vào câu tìm',
    redactedExample: { query: 'SQLite PRAGMA trusted_schema OFF' },
    kind: 'web'
  },
  {
    name: 'opencode_list_mcp_resources',
    group: 'mcp',
    purpose: 'Liệt kê tài nguyên báo cáo chỉ đọc từ MCP server nexgraph.',
    candidateAliases: [],
    profileKeys: ['opencode_list_mcp_resources'],
    parametersSummary: 'server: "nexgraph"',
    limits: 'Chỉ đọc · khoá cứng namespace nexgraph',
    redactedExample: { server: 'nexgraph' },
    kind: 'mcp_resource'
  },
  {
    name: 'opencode_read_mcp_resource',
    group: 'mcp',
    purpose: 'Đọc tài nguyên nexgraph://report, god-nodes, surprises, audit, stats.',
    candidateAliases: [],
    profileKeys: ['opencode_read_mcp_resource'],
    parametersSummary: 'uri: "nexgraph://report" | "nexgraph://audit" | ...',
    limits: 'Chỉ đọc · khoá cứng URI nexgraph:*',
    redactedExample: { uri: 'nexgraph://report' },
    kind: 'mcp_resource'
  },
  {
    name: 'question',
    group: 'mcp',
    purpose: 'Mở phiếu hỏi cấu trúc làm rõ với người dùng qua FormBridge (tách biệt hoàn toàn ApprovalGate).',
    candidateAliases: [],
    profileKeys: ['question'],
    parametersSummary: 'questions: Array<{ header, question, options, multiple? }>',
    limits: 'Không cấp quyền sửa tệp/chạy lệnh (approval_granting=false) · hỗ trợ huỷ im lặng & huỷ kèm ghi chú',
    redactedExample: { questions: [{ header: 'Ưu tiên', question: 'Chọn phạm vi xử lý?', options: [{ label: 'Chỉ đọc' }] }] },
    kind: 'read_only'
  }
]

const DISABLED_BUILTIN_DETAILS: Record<string, { purpose: string; blockedReason: string; aliases: readonly string[] }> = {
  subagent: {
    purpose: 'Tạo tác tử con (subagent) chạy nhánh độc lập.',
    blockedReason: 'P0-16: subagent ở trạng thái TẮT mặc định cho tới khi kiểm chứng cô lập 3 tầng trên cả Windows và macOS.',
    aliases: ['spawn_subagent', 'task']
  },
  execute: {
    purpose: 'Code Mode thực thi mã/tool gộp trực tiếp trong OpenCode.',
    blockedReason: 'Bị chặn để mọi thao tác tệp/lệnh đều đi qua ApprovalGate và SourcePolicy của NexGraph.',
    aliases: ['codemode']
  },
  skill: {
    purpose: 'Tự động nạp skill từ thư mục dự án.',
    blockedReason: 'Tắt mặc định để tránh nạp/thực thi chỉ dẫn không kiểm soát từ repo ngoài.',
    aliases: []
  },
  glob: {
    purpose: 'Tool glob gốc của OpenCode (đọc thẳng đĩa).',
    blockedReason: 'Bỏ qua SourcePolicy nên bị vô hiệu hoá; dùng nexgraph_glob thay thế.',
    aliases: []
  },
  grep: {
    purpose: 'Tool grep gốc của OpenCode (đọc thẳng đĩa).',
    blockedReason: 'Bỏ qua SourcePolicy nên bị vô hiệu hoá; dùng nexgraph_grep thay thế.',
    aliases: []
  },
  question: {
    purpose: 'Tool question gốc của OpenCode.',
    blockedReason: 'Bị thay thế bởi luồng @session.form có kiểm soát và tách rời ApprovalGate.',
    aliases: []
  },
  generate_image: {
    purpose: 'Sinh hình ảnh bằng AI.',
    blockedReason: 'Không bật trong phiên trợ lý phân tích mã nguồn.',
    aliases: []
  },
  generate_video: {
    purpose: 'Sinh video bằng AI.',
    blockedReason: 'Không bật trong phiên trợ lý phân tích mã nguồn.',
    aliases: []
  },
  classify: {
    purpose: 'Tool phân loại nội bộ của OpenCode.',
    blockedReason: 'Không phục vụ trong NexGraph runtime.',
    aliases: []
  },
  opencode_session_interrupt: {
    purpose: 'Ngắt phiên khác từ bên trong model.',
    blockedReason: 'Ngắt phiên chỉ do người dùng điều khiển qua Main.',
    aliases: []
  },
  opencode_session_create: {
    purpose: 'Tạo phiên mới từ bên trong model.',
    blockedReason: 'Tạo phiên chỉ do Main điều khiển để giữ cô lập luồng.',
    aliases: []
  },
  opencode_session_prompt: {
    purpose: 'Gửi prompt chéo giữa các phiên.',
    blockedReason: 'Bị chặn để giữ cô lập hoàn toàn giữa các phiên và dự án.',
    aliases: []
  },
  browser: {
    purpose: 'Tự động hoá trình duyệt bên ngoài.',
    blockedReason: 'Bị gỡ/cấm ở tầng plugin và rule bảo mật của NexGraph.',
    aliases: []
  }
}

function sanitizeExampleValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return scrubPolicyMetadata(value, 240)
  }
  if (Array.isArray(value)) {
    return value.slice(0, 12).map((item) => sanitizeExampleValue(item))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 12)) {
      if (FORBIDDEN_PARAM_KEYS.has(k.toLowerCase())) continue
      out[escapeDisplayIdentifier(k)] = sanitizeExampleValue(v)
    }
    return out
  }
  return value
}

function resolveRuntimeLoaded(
  name: string,
  aliases: readonly string[],
  effect: ToolCatalogEffect,
  runtimeSet: ReadonlySet<string> | null
): boolean {
  if (effect === 'blocked') return false
  if (!runtimeSet) return true
  if (runtimeSet.has(name)) return true
  return aliases.some((alias) => runtimeSet.has(alias))
}

/**
 * Xây dựng danh mục `@tools.catalog` phản ánh chính xác chế độ hiện hành (`ask`/`plan`/`edit`),
 * hồ sơ tắt tool của dự án, `allowCommands`, và hàng rào `P0-16` cho `subagent`.
 * - Tuyệt đối không cấp thêm quyền và không trả alias khả dụng cho tool bị tắt.
 */
export function buildToolCatalog(input: BuildToolCatalogInput): ToolCatalogReport {
  const mode: AgentMode = input.mode
  const allowCommands = Boolean(input.execution?.allowCommands)
  const rawDisabled = input.disabledTools ?? (input.projectId ? getDisabledTools(input.projectId) : [])
  const disabledSet = new Set(rawDisabled.map((item) => item.trim()).filter(Boolean))
  const runtimeSet = input.runtimeTools ? new Set(input.runtimeTools) : null
  const subagentControlledOpen = Boolean(
    input.subagentControl?.enabled === true && input.subagentControl?.isolationVerified === true
  )
  const batchQueryEnabled = Boolean(input.batchQueryEnabled)

  const tools: ToolCatalogItem[] = []

  for (const spec of STATIC_TOOL_SPECS) {
    const blockedByProfile = spec.name === 'nexgraph_glob'
      ? disabledSet.has('nexgraph_glob') || (disabledSet.has('find') && disabledSet.has('ls'))
      : spec.profileKeys.some((k) => disabledSet.has(k))
        || (spec.name === 'nexgraph_read_file' && disabledSet.has('read'))
        || (spec.name === 'nexgraph_grep' && disabledSet.has('grep'))

    let effect: ToolCatalogEffect
    let permissionLabel: ToolPermissionLabel
    let blockedReason: string | null = null

    if (blockedByProfile) {
      effect = 'blocked'
      permissionLabel = 'disabled'
      blockedReason = `Công cụ ${spec.name} đã bị tắt trong hồ sơ công cụ của dự án.`
    } else if (spec.kind === 'batch_conditional') {
      if (!batchQueryEnabled) {
        effect = 'blocked'
        permissionLabel = 'disabled'
        blockedReason = 'Hoãn có điều kiện: +batch_query chỉ bật khi vượt paired benchmark G041.'
      } else {
        effect = 'read_only'
        permissionLabel = 'read_only'
      }
    } else if (spec.kind === 'read_only' || spec.kind === 'mcp_resource') {
      effect = 'read_only'
      permissionLabel = 'read_only'
    } else if (spec.kind === 'edit') {
      if (mode !== 'edit') {
        effect = 'blocked'
        permissionLabel = 'disabled'
        blockedReason = `Chế độ ${mode === 'plan' ? 'Kế hoạch' : 'Hỏi'} chỉ đọc: vô hiệu hoá thao tác ghi ${spec.name}.`
      } else {
        effect = 'ask'
        permissionLabel = 'write_gated'
      }
    } else if (spec.kind === 'command') {
      if (mode !== 'edit') {
        effect = 'blocked'
        permissionLabel = 'disabled'
        blockedReason = `Chế độ ${mode === 'plan' ? 'Kế hoạch' : 'Hỏi'} chỉ đọc: không cho phép chạy lệnh.`
      } else if (!allowCommands) {
        effect = 'blocked'
        permissionLabel = 'disabled'
        blockedReason = 'Quyền chạy lệnh (allowCommands) đang tắt mặc định.'
      } else {
        effect = 'ask'
        permissionLabel = 'write_gated'
      }
    } else if (spec.kind === 'memory') {
      if (mode !== 'edit') {
        effect = 'blocked'
        permissionLabel = 'disabled'
        blockedReason = 'Chế độ Hỏi và Kế hoạch chỉ đọc: chặn ghi bộ nhớ nexgraph_remember.'
      } else {
        effect = 'ask'
        permissionLabel = 'write_gated'
      }
    } else {
      // webfetch / websearch: luôn hỏi duyệt ở mọi chế độ nếu chưa bị tắt trong profile
      effect = 'ask'
      permissionLabel = 'write_gated'
    }

    // Alias của tool bị cấm (hoặc alias nằm trong disabledSet) bị loại hoàn toàn khỏi tập gọi.
    const activeAliases = effect === 'blocked'
      ? []
      : spec.candidateAliases.filter((alias) => !disabledSet.has(alias))

    const loaded = resolveRuntimeLoaded(spec.name, activeAliases, effect, runtimeSet)

    tools.push({
      name: spec.name,
      purpose: spec.purpose,
      effect,
      permission_label: permissionLabel,
      mode,
      loaded_in_runtime: loaded,
      aliases: activeAliases,
      blocked_reason: blockedReason,
      parameters_summary: spec.parametersSummary,
      redacted_example: sanitizeExampleValue(spec.redactedExample),
      group: spec.group,
      version: CATALOG_SCHEMA_VERSION,
      limits: spec.limits,
      runtime_sources: ['tools_list', 'profile', 'session_permission', 'runtime']
    })
  }

  // Luôn liệt kê tường minh `subagent` (kể cả sau khi gỡ khỏi NEX_DISABLED_TOOLS với hàng rào 3 tầng P0-16).
  {
    const meta = DISABLED_BUILTIN_DETAILS.subagent
    if (subagentControlledOpen) {
      tools.push({
        name: 'subagent',
        purpose: meta.purpose,
        effect: 'read_only',
        permission_label: 'read_only',
        mode,
        loaded_in_runtime: runtimeSet ? runtimeSet.has('subagent') : true,
        aliases: [],
        blocked_reason: null,
        parameters_summary: 'agent: "nexgraph_reader", description: string, prompt: string',
        redacted_example: { agent: 'nexgraph_reader', description: 'Đọc phụ thuộc', prompt: 'Kiểm tra các hàm gọi AuthService (chỉ đọc)' },
        group: 'mcp',
        version: CATALOG_SCHEMA_VERSION,
        limits: 'Cô lập 3 tầng đã xác minh · chỉ đọc ở mọi chế độ (nexgraph_reader, depth <= 1, steps <= 8)',
        runtime_sources: ['tools_list', 'profile', 'session_permission', 'runtime']
      })
    } else {
      const blockedReason = input.subagentControl?.enabled === true && input.subagentControl?.isolationVerified !== true
        ? 'P0-16: Không thể bật subagent khi chưa xác minh cô lập 3 tầng trên cả 2 OS.'
        : input.subagentControl?.reason || meta.blockedReason
      tools.push({
        name: 'subagent',
        purpose: meta.purpose,
        effect: 'blocked',
        permission_label: 'disabled',
        mode,
        loaded_in_runtime: false,
        aliases: [],
        blocked_reason: blockedReason,
        parameters_summary: 'Đang khoá (P0-16)',
        redacted_example: null,
        group: 'builtin_disabled',
        version: CATALOG_SCHEMA_VERSION,
        limits: 'TẮT mặc định theo P0-16 · tối đa 1 tầng khi được mở có kiểm soát',
        runtime_sources: ['tools_list', 'profile', 'session_permission', 'runtime']
      })
    }
  }

  for (const builtinName of NEX_DISABLED_TOOLS) {
    // `grep` và `glob` gốc của OpenCode được phân biệt rõ với `nexgraph_grep`/`nexgraph_glob`
    const displayName = builtinName === 'grep' || builtinName === 'glob' ? `opencode.${builtinName}` : builtinName
    const meta = DISABLED_BUILTIN_DETAILS[builtinName] ?? {
      purpose: `Công cụ mặc định ${builtinName} của OpenCode.`,
      blockedReason: `Công cụ ${builtinName} bị khoá ở tầng cấu hình runtime Nex.`,
      aliases: []
    }

    tools.push({
      name: displayName,
      purpose: meta.purpose,
      effect: 'blocked',
      permission_label: 'disabled',
      mode,
      loaded_in_runtime: false,
      aliases: [],
      blocked_reason: meta.blockedReason,
      parameters_summary: 'Bị vô hiệu hoá trong runtime',
      redacted_example: null,
      group: 'builtin_disabled',
      version: CATALOG_SCHEMA_VERSION,
      limits: 'Khoá cứng ở NEX_DISABLED_TOOLS & NEX_REMOVED_PLUGINS',
      runtime_sources: ['tools_list', 'session_permission', 'runtime']
    })
  }

  let readOnlyCount = 0
  let writeGatedCount = 0
  let disabledCount = 0
  let loadedCount = 0
  const groupSet = new Set<ToolCatalogGroup>()

  for (const item of tools) {
    groupSet.add(item.group)
    if (item.permission_label === 'read_only') readOnlyCount += 1
    else if (item.permission_label === 'write_gated') writeGatedCount += 1
    else disabledCount += 1
    if (item.loaded_in_runtime) loadedCount += 1
  }

  return {
    mention: '@tools.catalog',
    mode,
    allowCommands,
    subagentEnabled: subagentControlledOpen,
    counts: {
      total: tools.length,
      read_only: readOnlyCount,
      write_gated: writeGatedCount,
      disabled: disabledCount,
      loaded: loadedCount
    },
    groups: [...groupSet],
    tools,
    metadataOnly: true
  }
}

/** Lọc danh mục công cụ theo nhóm, nhãn quyền, từ khoá tìm kiếm và tuỳ chọn ẩn tool bị tắt. */
export function filterToolCatalog(
  report: Pick<ToolCatalogReport, 'tools'>,
  options: FilterToolCatalogOptions = {}
): ToolCatalogItem[] {
  const group = options.group ?? 'all'
  const permission = options.permission ?? 'all'
  const includeDisabled = options.includeDisabled ?? true
  const needle = (options.search ?? '').trim().toLowerCase()

  return report.tools.filter((item) => {
    if (!includeDisabled && item.permission_label === 'disabled') return false
    if (group !== 'all' && item.group !== group) return false
    if (permission !== 'all' && item.permission_label !== permission) return false
    if (!needle) return true
    const haystack = [
      item.name,
      item.purpose,
      item.parameters_summary ?? '',
      ...item.aliases
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(needle)
  })
}

/**
 * Kiểm giải bí danh công cụ: alias của tool bị tắt hoặc không tồn tại sẽ luôn bị từ chối,
 * không bao giờ làm lộ đường gọi tắt tới tool bị cấm.
 */
export function resolveCatalogToolAlias(
  report: Pick<ToolCatalogReport, 'tools'>,
  rawName: string
): ToolAliasResolution {
  const target = rawName.trim()
  if (!target) {
    return { allowed: false, reason: 'Tên công cụ rỗng.' }
  }

  for (const item of report.tools) {
    if (item.name === target || item.aliases.includes(target)) {
      if (item.permission_label === 'disabled' || item.effect === 'blocked') {
        return {
          allowed: false,
          reason: item.blocked_reason ?? `Công cụ ${item.name} đang bị tắt trong chế độ ${item.mode}.`,
          entry: item
        }
      }
      return { allowed: true, entry: item }
    }
  }

  // Kiểm tra các bí danh tiềm năng của tool đã bị chặn để trả lời từ chối tường minh.
  for (const spec of STATIC_TOOL_SPECS) {
    if (spec.candidateAliases.includes(target)) {
      const blockedItem = report.tools.find((t) => t.name === spec.name)
      return {
        allowed: false,
        reason: blockedItem?.blocked_reason ?? `Alias "${target}" thuộc công cụ đang bị tắt.`,
        ...(blockedItem ? { entry: blockedItem } : {})
      }
    }
  }
  for (const [builtinName, meta] of Object.entries(DISABLED_BUILTIN_DETAILS)) {
    if (builtinName === target || meta.aliases.includes(target)) {
      const blockedItem = report.tools.find((t) => t.name === builtinName || t.name === `opencode.${builtinName}`)
      return {
        allowed: false,
        reason: blockedItem?.blocked_reason ?? meta.blockedReason,
        ...(blockedItem ? { entry: blockedItem } : {})
      }
    }
  }

  return { allowed: false, reason: `Không tìm thấy công cụ "${scrubPolicyMetadata(target, 60)}" trong danh mục.` }
}

/** Định dạng văn bản metadata-only cho đề cập `@tools.catalog` gửi vào ngữ cảnh Nex. */
export function formatToolCatalogMentionText(report: ToolCatalogReport): string {
  const modeText = report.mode === 'edit' ? 'Sửa (edit)' : report.mode === 'plan' ? 'Kế hoạch (plan)' : 'Hỏi (ask)'
  const lines: string[] = [
    '## @tools.catalog (chỉ metadata)',
    `- Chế độ: ${modeText} · Chạy lệnh: ${report.allowCommands ? 'bật (hỏi từng lệnh)' : 'tắt'} · Subagent (P0-16): ${report.subagentEnabled ? 'BẬT có kiểm soát' : 'TẮT'}`,
    `- Tổng hợp: ${report.counts.read_only} chỉ đọc · ${report.counts.write_gated} cần duyệt · ${report.counts.disabled} bị tắt · ${report.counts.loaded} đã nạp`,
    '### Công cụ khả dụng & trạng thái'
  ]
  for (const tool of report.tools) {
    const aliasNote = tool.aliases.length > 0 ? ` (alias: ${tool.aliases.join(', ')})` : ''
    const reasonNote = tool.blocked_reason ? ` — ${scrubPolicyMetadata(tool.blocked_reason, 140)}` : ''
    lines.push(
      `- ${scrubPolicyMetadata(tool.name, 60)}${aliasNote}: [${tool.permission_label}/${tool.effect}] ${scrubPolicyMetadata(tool.purpose, 120)}${reasonNote}`
    )
  }
  return lines.join('\n')
}

// =================================================================================================
// Query Studio · Lưu mẫu truy vấn đọc cục bộ an toàn trong prefs.json (KHÔNG đụng DDL app.db)
// =================================================================================================

function sanitizeTemplateParams(raw: unknown): { ok: true; params: Record<string, unknown> } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, params: {} }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Tham số bước truy vấn phải là object.' }
  }
  const out: Record<string, unknown> = {}
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > 16) {
    return { ok: false, error: 'Mỗi bước chỉ nhận tối đa 16 tham số.' }
  }
  for (const [key, val] of entries) {
    const cleanKey = scrubPromptWhitespace(key).slice(0, 64)
    if (!cleanKey) continue
    if (FORBIDDEN_PARAM_KEYS.has(cleanKey.toLowerCase())) {
      return { ok: false, error: `Tham số "${cleanKey}" bị cấm (không nhận SQL/Cypher/script tự do).` }
    }
    if (typeof val === 'string') {
      out[cleanKey] = scrubPolicyMetadata(scrubPromptWhitespace(val), 240)
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out[cleanKey] = val
    } else if (typeof val === 'boolean') {
      out[cleanKey] = val
    } else if (Array.isArray(val)) {
      out[cleanKey] = val.slice(0, 20).map((item) =>
        typeof item === 'string' ? scrubPolicyMetadata(scrubPromptWhitespace(item), 120) : item
      ).filter((item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
    } else if (val === null) {
      out[cleanKey] = null
    } else {
      return { ok: false, error: `Kiểu giá trị của tham số "${cleanKey}" không hợp lệ.` }
    }
  }
  return { ok: true, params: out }
}

/** Kiểm tra hợp lệ mẫu truy vấn đọc của Query Studio (whitelist cứng READ_ONLY, cấm đệ quy & ghi). */
export function validateQueryTemplateInput(raw: unknown): QueryTemplateValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Mẫu truy vấn không hợp lệ.' }
  }
  const rec = raw as Record<string, unknown>
  const name = scrubPolicyMetadata(scrubPromptWhitespace(typeof rec.name === 'string' ? rec.name : ''), 80).trim()
  if (!name) {
    return { ok: false, error: 'Tên mẫu truy vấn không được để trống.' }
  }

  const descriptionRaw = typeof rec.description === 'string'
    ? scrubPolicyMetadata(scrubPromptWhitespace(rec.description), 240).trim()
    : ''
  const projectId = typeof rec.projectId === 'string'
    ? scrubPolicyMetadata(scrubPromptWhitespace(rec.projectId), 128).trim()
    : undefined

  if (!Array.isArray(rec.steps) || rec.steps.length === 0) {
    return { ok: false, error: 'Mẫu truy vấn phải có ít nhất 1 bước đọc.' }
  }
  if (rec.steps.length > MAX_QUERY_TEMPLATE_STEPS) {
    return { ok: false, error: `Mẫu truy vấn chỉ cho phép tối đa ${MAX_QUERY_TEMPLATE_STEPS} bước.` }
  }

  const steps: BatchQueryStep[] = []
  const seenIds = new Set<string>()
  for (let i = 0; i < rec.steps.length; i += 1) {
    const rawStep = rec.steps[i]
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
      return { ok: false, error: `Bước thứ ${i + 1} không hợp lệ.` }
    }
    const s = rawStep as Record<string, unknown>
    const toolRaw = typeof s.tool === 'string' ? s.tool.trim() : ''
    if (FORBIDDEN_TEMPLATE_TOOLS.has(toolRaw) || !READ_ONLY_BATCH_SET.has(toolRaw)) {
      return {
        ok: false,
        error: `Công cụ "${scrubPolicyMetadata(toolRaw || 'unknown', 40)}" không nằm trong whitelist READ_ONLY của Query Studio.`
      }
    }

    const stepId = typeof s.id === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(s.id.trim())
      ? s.id.trim()
      : `step_${i + 1}`
    if (seenIds.has(stepId)) {
      return { ok: false, error: `Trùng mã bước "${stepId}".` }
    }
    seenIds.add(stepId)

    const checkedParams = sanitizeTemplateParams(s.params)
    if (!checkedParams.ok) return checkedParams

    const dependsOn = typeof s.depends_on === 'string' && s.depends_on.trim()
      ? s.depends_on.trim()
      : undefined
    if (dependsOn && !seenIds.has(dependsOn)) {
      return { ok: false, error: `Bước "${stepId}" tham chiếu depends_on="${dependsOn}" chưa được khai báo trước đó.` }
    }

    const refField = typeof s.ref_field === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(s.ref_field.trim())
      ? s.ref_field.trim()
      : undefined

    let limit: number | undefined
    if (s.limit !== undefined && s.limit !== null) {
      if (typeof s.limit !== 'number' || !Number.isSafeInteger(s.limit) || s.limit < 1 || s.limit > 200) {
        return { ok: false, error: `Giới hạn limit của bước "${stepId}" phải nằm trong [1..200].` }
      }
      limit = s.limit
    }

    steps.push({
      id: stepId,
      tool: toolRaw as BatchQueryToolName,
      params: checkedParams.params,
      ...(dependsOn ? { depends_on: dependsOn } : {}),
      ...(refField ? { ref_field: refField } : {}),
      ...(limit !== undefined ? { limit } : {})
    })
  }

  const id = typeof rec.id === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(rec.id.trim())
    ? rec.id.trim()
    : undefined

  return {
    ok: true,
    value: {
      ...(id ? { id } : {}),
      name,
      ...(descriptionRaw ? { description: descriptionRaw } : {}),
      ...(projectId ? { projectId } : {}),
      steps
    }
  }
}

/** Chuẩn hoá payload `queryStudioTemplates` trong `prefs.json` (bỏ qua bản ghi hỏng/không hợp lệ). */
export function normalizeQueryTemplatesPrefsPayload(raw: unknown): SavedQueryTemplate[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const container = raw as Record<string, unknown>
  const list = Array.isArray(container.items) ? container.items : []
  const valid: SavedQueryTemplate[] = []
  const seenIds = new Set<string>()
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const checked = validateQueryTemplateInput(rec)
    if (!checked.ok || !checked.value.id || seenIds.has(checked.value.id)) continue
    seenIds.add(checked.value.id)
    const createdAt = typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0
    const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : createdAt
    valid.push({
      id: checked.value.id,
      version: QUERY_STUDIO_SCHEMA_VERSION,
      name: checked.value.name,
      ...(checked.value.description ? { description: checked.value.description } : {}),
      ...(checked.value.projectId ? { projectId: checked.value.projectId } : {}),
      steps: checked.value.steps,
      readOnly: true,
      createdAt,
      updatedAt
    })
    if (valid.length >= MAX_QUERY_STUDIO_TEMPLATES) break
  }
  return valid
}

/** Đọc danh sách mẫu truy vấn Query Studio từ `prefs.json` (không chạm `app.db`). */
export function readQueryTemplatesFromPrefs(prefsPath: string, projectId?: string): SavedQueryTemplate[] {
  const prefs = readJson(prefsPath)
  const all = normalizeQueryTemplatesPrefsPayload(prefs[QUERY_STUDIO_PREFS_KEY])
  if (!projectId) return all
  return all.filter((item) => !item.projectId || item.projectId === projectId)
}

/** Lưu (hoặc cập nhật theo `id`) mẫu truy vấn đọc an toàn vào `prefs.json`, giữ nguyên các khoá preferences khác. */
export function saveQueryTemplateToPrefs(prefsPath: string, input: SaveQueryTemplateInput): SavedQueryTemplate {
  const checked = validateQueryTemplateInput(input)
  if (!checked.ok) {
    throw new Error(checked.error)
  }
  const prefs = readJson(prefsPath)
  const existing = normalizeQueryTemplatesPrefsPayload(prefs[QUERY_STUDIO_PREFS_KEY])
  const now = Date.now()
  const targetId = checked.value.id ?? `qt-${randomUUID().slice(0, 12)}`
  const prev = existing.find((item) => item.id === targetId)
  const nextItem: SavedQueryTemplate = {
    id: targetId,
    version: QUERY_STUDIO_SCHEMA_VERSION,
    name: checked.value.name,
    ...(checked.value.description ? { description: checked.value.description } : {}),
    ...(checked.value.projectId ? { projectId: checked.value.projectId } : {}),
    steps: checked.value.steps,
    readOnly: true,
    createdAt: prev?.createdAt ?? now,
    updatedAt: now
  }

  const nextList = [
    nextItem,
    ...existing.filter((item) => item.id !== targetId)
  ].slice(0, MAX_QUERY_STUDIO_TEMPLATES)

  writeJson(prefsPath, {
    ...prefs,
    [QUERY_STUDIO_PREFS_KEY]: {
      version: QUERY_STUDIO_SCHEMA_VERSION,
      items: nextList
    }
  })

  return nextItem
}

/** Xoá một mẫu truy vấn khỏi `prefs.json` theo `templateId` (giới hạn phạm vi `projectId` khi có). */
export function deleteQueryTemplateFromPrefs(prefsPath: string, templateId: string, projectId?: string): boolean {
  const prefs = readJson(prefsPath)
  const existing = normalizeQueryTemplatesPrefsPayload(prefs[QUERY_STUDIO_PREFS_KEY])
  const nextList = existing.filter((item) => {
    if (item.id !== templateId) return true
    if (projectId !== undefined && item.projectId !== undefined && item.projectId !== projectId) return true
    return false
  })
  if (nextList.length === existing.length) return false
  writeJson(prefsPath, {
    ...prefs,
    [QUERY_STUDIO_PREFS_KEY]: {
      version: QUERY_STUDIO_SCHEMA_VERSION,
      items: nextList
    }
  })
  return true
}
