import { join } from 'node:path'
import type { EngineCommand } from '../../../platform/engine/launcher'
import { PYTHON_ENV_GUARD } from '../../../platform/engine/python-env'
import { NEX_INSTRUCTIONS_FILE, nexInstructions } from './instructions'
import { NEX_READ_ALIAS_PLUGIN, NEX_READ_ALIAS_PLUGIN_FILE } from './read-alias-plugin'
import {
  NEX_DENY_ALL_TOOLS_PLUGIN, NEX_DENY_ALL_TOOLS_PLUGIN_FILE,
  NEX_SHELL_ENV_PLUGIN, NEX_SHELL_ENV_PLUGIN_FILE
} from './shell-env-plugin'
import { NEX_SUBAGENT_GUARD_PLUGIN, NEX_SUBAGENT_GUARD_PLUGIN_FILE } from './subagent-guard-plugin'
import type { NexPermissionRule } from './client'

/** Mã provider bên trong tiến trình Nex; không dùng id nhà cung cấp của app để không lộ cấu hình nội bộ. */
export const NEX_PROVIDER_ID = 'nexgraph'
/** Biến môi trường của tiến trình con chứa thông tin provider. Key KHÔNG BAO GIỜ ghi vào tệp cấu hình. */
export const NEX_PROVIDER_ENV = {
  baseUrl: 'NEXGRAPH_NEX_PROVIDER_BASE_URL',
  apiKey: 'NEXGRAPH_NEX_PROVIDER_API_KEY'
} as const

/** Tài khoản AI đang chọn, đủ để dựng provider OpenAI-compatible trong cấu hình Nex. */
export type NexProvider = {
  id: string
  label: string
  baseUrl: string
  /** Chỉ nằm trong env của tiến trình con; hàm trả cấu hình không nhận/không trả khoá này. */
  apiKey: string
  model: string
  contextWindow?: number
  maxTokens?: number
  supportsTools?: boolean
}

export type NexThreadOverrides = {
  /** Tuỳ chọn mức suy nghĩ riêng cho từng thread (`zed@168964ea32`), không ghi đè mặc định toàn cục. */
  thinking?: { level?: 'low' | 'medium' | 'high'; budgetTokens?: number }
}

export type NexConfigInput = {
  root: string
  engine: EngineCommand
  dataDir: string
  /** Thư mục cấu hình OpenCode của dự án (`OPENCODE_CONFIG_DIR`), nơi sidecar ghi `nexConfigFiles()`. */
  configDir: string
  provider: Pick<NexProvider, 'label' | 'model' | 'contextWindow' | 'maxTokens' | 'supportsTools'>
  threadOverrides?: NexThreadOverrides
}

/** Env riêng của tiến trình con: giá trị thật của `{env:…}` trong cấu hình. */
export function nexProviderEnv(provider: NexProvider): Record<string, string> {
  return {
    [NEX_PROVIDER_ENV.baseUrl]: provider.baseUrl,
    [NEX_PROVIDER_ENV.apiKey]: provider.apiKey
  }
}

/**
 * Cấu hình OpenCode định dạng v2 (spike A2 §3.3): `providers`, `mcp.servers`, `permissions`.
 * Chỉ chứa tham chiếu `{env:…}` cho base URL và key; không bao giờ chứa giá trị key.
 */
export function nexConfig(input: NexConfigInput): Record<string, unknown> {
  const model = input.provider.model
  const context = input.provider.contextWindow && input.provider.contextWindow > 0 ? input.provider.contextWindow : 128_000
  const output = input.provider.maxTokens && input.provider.maxTokens > 0 ? input.provider.maxTokens : 8_192
  const thinking = input.threadOverrides?.thinking
  return {
    $schema: 'https://opencode.ai/config.json',
    model: `${NEX_PROVIDER_ID}/${model}`,
    ...(thinking ? { thinking } : {}),
    providers: {
      [NEX_PROVIDER_ID]: {
        name: input.provider.label || 'NexGraph',
        package: '@opencode/ai/providers/openai-compatible',
        settings: {
          baseURL: `{env:${NEX_PROVIDER_ENV.baseUrl}}`,
          apiKey: `{env:${NEX_PROVIDER_ENV.apiKey}}`
        },
        models: {
          [model]: {
            name: model,
            capabilities: {
              tools: input.provider.supportsTools !== false,
              input: ['text', 'image'],
              output: ['text'],
              temperature: true
            },
            limit: { context, output }
          }
        }
      }
    },
    ...nexBaseConfig(input)
  }
}

/**
 * Tool có sẵn của OpenCode mà Nex được dùng (tệp chỉ dẫn giới thiệu đúng các tool này). Hai tool
 * `opencode_*_mcp_resource(s)` đọc resource của MCP `nexgraph` (báo cáo, god nodes, kết nối bất ngờ,
 * câu hỏi gợi ý, audit), thứ Graphify cấp cho agent kết nối vào qua `graphify://…`. `webfetch` và
 * `websearch` luôn hỏi duyệt (hộp duyệt hiện URL hoặc câu tìm), ở mọi chế độ.
 *
 * Không có `read`/`glob`/`grep` của OpenCode: chúng đọc thẳng đĩa, bỏ qua chính sách nguồn của NexGraph
 * (`.env`, khoá, `.gitignore`, mẫu loại trừ AI, che secret). Nex đọc và tìm tệp bằng `nexgraph_read_file`,
 * `nexgraph_grep`, `nexgraph_glob` của engine (`analysis/query/project_files.py`). Tên `read` vẫn có trong
 * danh sách tool nhưng là bí danh của `nexgraph_read_file` do plugin `read-alias-plugin.ts` thêm (cổng model
 * miễn phí của OpenCode từ chối yêu cầu thiếu tool `read`).
 */
export const NEX_ENABLED_TOOLS = [
  'edit', 'write', 'shell', 'webfetch', 'websearch', 'question', 'subagent',
  'opencode_list_mcp_resources', 'opencode_read_mcp_resource'
] as const

/** Mã duy nhất của trợ lý phụ chỉ đọc được phép gọi qua tool `subagent` (`G050` / `K08`). */
export const NEX_READONLY_SUBAGENT_ID = 'nexgraph_reader'

/**
 * Nhà cung cấp tìm web chọn sẵn. Không chọn thì lần tìm đầu OpenCode mở form chọn nhà cung cấp mà app
 * không vẽ được, tool treo 1 phút rồi báo huỷ. Exa (`mcp.exa.ai`) chạy không cần key; người dùng có
 * `EXA_API_KEY` thì OpenCode dùng key đó.
 */
export const NEX_WEBSEARCH_PROVIDER = 'exa'

/**
 * Tool có sẵn của OpenCode 2.6.7 mà app không phục vụ được: `onPermission` (nex/session.ts) chỉ dựng
 * hộp duyệt cho sửa tệp, lệnh và web, từ chối mọi quyền khác; `question` đi qua kênh `FormBridge`
 * tách rời cổng duyệt (`G049`), và `subagent` chỉ được phép sinh duy nhất `nexgraph_reader` chỉ đọc
 * đã cô lập 3 tầng (`G050` / `P0-16`). Luật `deny` trên `*` làm OpenCode bỏ tool khỏi danh sách gửi model
 * (`tool.ts` whollyDisabled). `execute` là Code Mode. Không có `read`: luật deny sẽ ẩn luôn bí danh
 * `read` của plugin (`read-alias-plugin.ts`); tool `read` gốc vẫn bị gỡ qua `NEX_REMOVED_PLUGINS`.
 */
export const NEX_DISABLED_TOOLS = [
  'generate_image', 'generate_video', 'execute', 'skill', 'glob', 'grep',
  'classify', 'opencode_session_interrupt', 'opencode_session_create', 'opencode_session_prompt',
  'browser'
] as const

/**
 * Plugin tool có sẵn của OpenCode 2.6.7 bị gỡ hẳn (`plugins: ["-<id>"]`). Chỉ `deny` thì chưa đủ:
 * tắt `execute` làm các tool Code Mode (`automation_*`, `opencode_*`) thành tool gọi thẳng, và
 * `opencode_worktree_remove` xin quyền `edit` nên luật quyền không ẩn được. `opencode.tool.cross-session`
 * mở không gate khi `environment.local === true` và không gọi `permission.assert`; `opencode.browser`
 * nằm ở mảng `post` và đăng ký hàng loạt tool `browser.*`. Đo trên binary thật: còn đúng
 * `NEX_ENABLED_TOOLS` + tool `nexgraph_*` (provider giả trên loopback), cộng bí danh `read` của
 * `read-alias-plugin.ts`.
 * Giữ `opencode.tools.mcp-resources` (đọc resource `nexgraph://…`), `opencode.tool.question` (`G049`)
 * và `opencode.tool.subagent` (khoá cứng chỉ đọc `nexgraph_reader`, `G050`).
 */
export const NEX_REMOVED_PLUGINS = [
  'opencode.tool.automation', 'opencode.tools', 'opencode.tools.mcp-events',
  'opencode.tool.skill',
  'opencode.tool.image-generate', 'opencode.tool.video-generate',
  'opencode.tool.read', 'opencode.tool.grep', 'opencode.tool.glob',
  'opencode.tool.classify', 'opencode.tool.session-interrupt',
  'opencode.tool.cross-session', 'opencode.browser', 'opencode.warming'
] as const

/** Danh sách plugin bị gỡ cho sidecar không phải phiên chat (gỡ thêm cả `question` và `subagent`). */
export const NEX_NON_CHAT_REMOVED_PLUGINS = [
  ...NEX_REMOVED_PLUGINS,
  'opencode.tool.question',
  'opencode.tool.subagent'
] as const

/**
 * Các tính năng runtime OpenCode 2.6.7 bắt buộc giữ tắt trong mô hình cô lập của NexGraph (`K03`).
 * Khớp đồng thời với `NEX_DISABLED_TOOLS`, `NEX_REMOVED_PLUGINS` và `warming: false`.
 */
export const NEX_THREAD_DISABLED_FEATURES = [
  'opencode.tool.cross-session',
  'opencode.browser',
  'opencode.warming',
  'classify',
  'session-interrupt'
] as const

/** Chế độ chốt "tra đồ thị trước" của tool tệp MCP cho Nex (`nexgraph-engine mcp --file-guard`). */
export const NEX_FILE_GUARD = 'strict'

/** Các tệp sidecar ghi vào thư mục cấu hình cạnh `opencode.json` (đường dẫn tương đối với thư mục đó). */
export function nexConfigFiles(): Record<string, string> {
  return {
    [NEX_INSTRUCTIONS_FILE]: nexInstructions(),
    [NEX_READ_ALIAS_PLUGIN_FILE]: NEX_READ_ALIAS_PLUGIN,
    [NEX_SHELL_ENV_PLUGIN_FILE]: NEX_SHELL_ENV_PLUGIN,
    [NEX_SUBAGENT_GUARD_PLUGIN_FILE]: NEX_SUBAGENT_GUARD_PLUGIN
  }
}

/** Các tệp sidecar ghi vào thư mục cấu hình cạnh `opencode.json` cho sidecar không phải phiên chat (SEC-01). */
export function nexNonChatConfigFiles(): Record<string, string> {
  return {
    [NEX_READ_ALIAS_PLUGIN_FILE]: NEX_READ_ALIAS_PLUGIN,
    [NEX_SHELL_ENV_PLUGIN_FILE]: NEX_SHELL_ENV_PLUGIN,
    [NEX_DENY_ALL_TOOLS_PLUGIN_FILE]: NEX_DENY_ALL_TOOLS_PLUGIN
  }
}

/** Cấu hình gia cố cho sidecar quản lý tài khoản / generate một lượt (SEC-01): gỡ plugin tool và cấm mọi quyền. */
export function nexAccountsSidecarConfig(): Record<string, unknown> {
  return {
    $schema: 'https://opencode.ai/config.json',
    warming: false,
    plugins: NEX_NON_CHAT_REMOVED_PLUGINS.map((id) => `-${id}`),
    permissions: [{ action: '*', resource: '*', effect: 'deny' }]
  }
}

/** Bộ luật quyền riêng của trợ lý phụ chỉ đọc `nexgraph_reader` (Tầng 1 đóng P0-16). */
export function nexReadonlySubagentPermissions(): NexPermissionRule[] {
  return [
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'nexgraph_*', resource: '*', effect: 'allow' },
    { action: 'nexgraph_remember', resource: '*', effect: 'deny' },
    { action: 'read', resource: '*', effect: 'allow' },
    { action: 'opencode_list_mcp_resources', resource: 'nexgraph', effect: 'allow' },
    { action: 'opencode_read_mcp_resource', resource: 'nexgraph:*', effect: 'allow' },
    { action: 'edit', resource: '*', effect: 'deny' },
    { action: 'write', resource: '*', effect: 'deny' },
    { action: 'shell', resource: '*', effect: 'deny' },
    { action: 'webfetch', resource: '*', effect: 'deny' },
    { action: 'websearch', resource: '*', effect: 'deny' },
    { action: 'question', resource: '*', effect: 'deny' },
    { action: 'subagent', resource: '*', effect: 'deny' },
    { action: 'external_directory', resource: '*', effect: 'deny' }
  ]
}

/** Bộ luật quyền nền của Nex (dùng chung cho cấu hình khởi tạo và `PATCH /api/session/:id` khi đổi tool). */
export function nexBasePermissionRules(): NexPermissionRule[] {
  return [
    { action: 'nexgraph_*', resource: '*', effect: 'allow' },
    // SEC-05 / H-05: `remember` ghi bền vào bảng `ky_uc`, phải hỏi duyệt tường minh (và bị chặn ở Ask/Plan).
    { action: 'nexgraph_remember', resource: '*', effect: 'ask' },
    // Chỉ server `nexgraph`; resource của server khác rơi vào hỏi quyền, onPermission từ chối.
    { action: 'opencode_list_mcp_resources', resource: 'nexgraph', effect: 'allow' },
    { action: 'opencode_read_mcp_resource', resource: 'nexgraph:*', effect: 'allow' },
    // G049: `question` chỉ mở phiếu hỏi làm rõ qua FormBridge (`approval_granting: false`), tách biệt ApprovalGate.
    { action: 'question', resource: '*', effect: 'allow' },
    // G050 / P0-16: chặn mọi built-in subagent, chỉ cho phép duy nhất `nexgraph_reader` chỉ đọc.
    { action: 'subagent', resource: '*', effect: 'deny' },
    { action: 'subagent', resource: NEX_READONLY_SUBAGENT_ID, effect: 'allow' },
    { action: 'edit', resource: '*', effect: 'ask' },
    { action: 'shell', resource: '*', effect: 'ask' },
    // Hỏi từng lần: URL hay câu tìm có thể mang dữ liệu dự án ra ngoài.
    { action: 'webfetch', resource: '*', effect: 'ask' },
    { action: 'websearch', resource: '*', effect: 'ask' },
    ...NEX_DISABLED_TOOLS.map((action): NexPermissionRule => ({ action, resource: '*', effect: 'deny' }))
  ]
}

/** Phần chung của cấu hình Nex: MCP engine, chỉ dẫn hệ thống, quyền, và cấu hình subagent chỉ đọc 3 tầng. */
function nexBaseConfig(input: Pick<NexConfigInput, 'root' | 'engine' | 'dataDir' | 'configDir'>): Record<string, unknown> {
  return {
    // Đường dẫn tuyệt đối: OpenCode nạp mục `instructions` đã khai kể cả khi tắt khám phá cấu hình dự án.
    instructions: [join(input.configDir, NEX_INSTRUCTIONS_FILE)],
    warming: false,
    plugins: NEX_REMOVED_PLUGINS.map((id) => `-${id}`),
    websearch: { provider: NEX_WEBSEARCH_PROVIDER },
    // Chạm ngưỡng cửa sổ ngữ cảnh của model: OpenCode tự tóm tắt rồi tiếp tục lượt (không cắt tác vụ).
    compaction: { auto: true },
    // G050 / P0-16: khóa cứng độ sâu subagent tối đa 1 tầng và gỡ hẳn `general`/`explore` mặc định.
    experimental: { subagent_depth: 1 },
    agents: {
      general: { disabled: true },
      explore: { disabled: true },
      [NEX_READONLY_SUBAGENT_ID]: {
        mode: 'subagent',
        description: 'Trợ lý phụ chỉ đọc của NexGraph: chỉ dùng công cụ đồ thị và đọc tệp qua SourcePolicy, không sửa tệp, không chạy lệnh, không ra mạng và không gọi subagent lồng nhau.',
        steps: 8,
        permissions: nexReadonlySubagentPermissions()
      }
    },
    mcp: {
      servers: {
        nexgraph: {
          type: 'local',
          // `--file-guard strict`: lần đầu Nex đọc/tìm tệp thô khi chưa tra đồ thị (và đồ thị còn mới) bị từ chối
          // một lần kèm lời nhắc, như `graphify hook-guard --strict` với agent ngoài.
          command: [input.engine.command, ...input.engine.args, 'mcp', '--project', input.root, '--data-dir', input.dataDir,
            '--file-guard', NEX_FILE_GUARD],
          cwd: input.root,
          codemode: false,
          environment: { ...PYTHON_ENV_GUARD },
          timeout: { startup: 60_000, catalog: 30_000 }
        }
      }
    },
    // Mặc định của OpenCode khi không khớp rule là `ask` (spike A2 §3.3): vẫn khai báo rõ để không
    // phụ thuộc mặc định của bản cài. Chế độ Hỏi/Lập kế hoạch do lớp duyệt của app chặn thêm.
    permissions: nexBasePermissionRules()
  }
}

/**
 * Cấu hình cho nhà cung cấp đã đăng nhập trong sidecar (ChatGPT, Copilot, OpenCode…):
 * model trỏ thẳng `<integration>/<model>`, không khai báo `providers` và không cần key trên đĩa.
 */
export function nexAccountConfig(input: Pick<NexConfigInput, 'root' | 'engine' | 'dataDir' | 'configDir' | 'threadOverrides'> & {
  providerID: string
  model: string
}): Record<string, unknown> {
  const thinking = input.threadOverrides?.thinking
  return {
    $schema: 'https://opencode.ai/config.json',
    model: `${input.providerID}/${input.model}`,
    ...(thinking ? { thinking } : {}),
    ...nexBaseConfig(input)
  }
}

/**
 * Cấu hình tối giản cho phiên tạo văn bản không tool (`test()`, W9, gợi ý commit) với nhà cung cấp tuỳ chỉnh:
 * không khởi động MCP server, không nạp chỉ dẫn agent, cấm mọi công cụ.
 */
export function nexGenerateConfig(provider: Pick<NexProvider, 'label' | 'model' | 'contextWindow' | 'maxTokens' | 'supportsTools'>): Record<string, unknown> {
  const model = provider.model
  const context = provider.contextWindow && provider.contextWindow > 0 ? provider.contextWindow : 128_000
  const output = provider.maxTokens && provider.maxTokens > 0 ? provider.maxTokens : 8_192
  return {
    $schema: 'https://opencode.ai/config.json',
    model: `${NEX_PROVIDER_ID}/${model}`,
    providers: {
      [NEX_PROVIDER_ID]: {
        name: provider.label || 'NexGraph',
        package: '@opencode/ai/providers/openai-compatible',
        settings: {
          baseURL: `{env:${NEX_PROVIDER_ENV.baseUrl}}`,
          apiKey: `{env:${NEX_PROVIDER_ENV.apiKey}}`
        },
        models: {
          [model]: {
            name: model,
            capabilities: {
              tools: false,
              input: ['text', 'image'],
              output: ['text'],
              temperature: true
            },
            limit: { context, output }
          }
        }
      }
    },
    warming: false,
    plugins: NEX_NON_CHAT_REMOVED_PLUGINS.map((id) => `-${id}`),
    permissions: [{ action: '*', resource: '*', effect: 'deny' }]
  }
}

/** Tên thư mục cấu hình/dữ liệu của một dự án trong `<userData>/nex`; chỉ ký tự an toàn. */
export function nexProjectKey(projectId: string): string {
  const safe = projectId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
  return safe || 'project'
}

export type NexRuntimePolicyMetadata = {
  enabledTools: readonly string[]
  disabledTools: readonly string[]
  removedPlugins: readonly string[]
  disabledFeatures: readonly string[]
  fileGuard: typeof NEX_FILE_GUARD
  websearchProvider: typeof NEX_WEBSEARCH_PROVIDER
  basePermissionRules: NexPermissionRule[]
  subagentEnabled: boolean
  readonlySubagentId: typeof NEX_READONLY_SUBAGENT_ID
  threadModelIsolation: true
  clientImpersonationAllowed: false
  projectConfigIsolated: true
  managedInstructionFile: typeof NEX_INSTRUCTIONS_FILE
  managedPlugins: readonly string[]
}

/** Chỉ trả metadata chính sách runtime Nex (không chứa API key, env bí mật hay nội dung system prompt). */
export function nexRuntimePolicyMetadata(): NexRuntimePolicyMetadata {
  return {
    enabledTools: [...NEX_ENABLED_TOOLS],
    disabledTools: [...NEX_DISABLED_TOOLS],
    removedPlugins: [...NEX_REMOVED_PLUGINS],
    disabledFeatures: [...NEX_THREAD_DISABLED_FEATURES],
    fileGuard: NEX_FILE_GUARD,
    websearchProvider: NEX_WEBSEARCH_PROVIDER,
    basePermissionRules: nexBasePermissionRules(),
    subagentEnabled: true,
    readonlySubagentId: NEX_READONLY_SUBAGENT_ID,
    threadModelIsolation: true,
    clientImpersonationAllowed: false,
    projectConfigIsolated: true,
    managedInstructionFile: NEX_INSTRUCTIONS_FILE,
    managedPlugins: [NEX_READ_ALIAS_PLUGIN_FILE, NEX_SHELL_ENV_PLUGIN_FILE, NEX_SUBAGENT_GUARD_PLUGIN_FILE]
  }
}
