/**
 * Plugin OpenCode 2.6.7 cưỡng bức cô lập tầng 2 cho trợ lý phụ chỉ đọc (`G050` / `K08` · đóng `P0-16`).
 *
 * Vì sao cần (tầng 2 của hàng rào 3 tầng):
 * - OpenCode `subagent.ts` không sao chép `parent.permissions` khi tạo phiên con (`sessions.create`),
 *   nên chỉ dựa vào rule phiên cha là chưa đủ.
 * - Tầng 1 (`nex/config.ts`) gỡ hẳn `general` & `explore`, khoá `experimental.subagent_depth = 1`
 *   và chỉ khai báo duy nhất `nexgraph_reader` ở chế độ chỉ đọc.
 * - Tầng 2 (plugin này) chặn trực tiếp trong lõi OpenCode qua hai hook chính thức:
 *   1. `ctx.session.hook("context")` — cắt bỏ toàn bộ tool không nằm trong tập chỉ đọc khỏi `event.tools`
 *      trước khi gửi model của phiên con (model con thậm chí không nhìn thấy `edit`/`write`/`shell`/
 *      `webfetch`/`websearch`/`nexgraph_remember`/`question`/`subagent`).
 *   2. `ctx.permission.hook("evaluate")` — cưỡng bức `effect = "deny"` cho mọi hành động ngoài tập
 *      chỉ đọc nếu phiên con cố gọi trực tiếp bất kỳ công cụ ghi/lệnh/mạng/lồng nhau nào.
 *
 * Mã JS thuần không import gói npm (tệp nằm trong `<configDir>/plugins/`).
 */
export const NEX_SUBAGENT_GUARD_PLUGIN_FILE = 'plugins/nexgraph-subagent-guard.js'

export const NEX_SUBAGENT_GUARD_PLUGIN = `// Sinh bởi NexGraph (apps/desktop/src/main/features/agent/nex/subagent-guard-plugin.ts). Đừng sửa tay.
const PRIMARY_AGENTS = new Set(["build", "plan", "default"])

// Allowlist tường minh các công cụ CHỈ ĐỌC được phép cho tác tử con nexgraph_reader (fail-closed: chặn mọi tool ghi hiện có và tương lai).
const READ_ONLY_NEXGRAPH_TOOLS = new Set([
  "read",
  "opencode_list_mcp_resources",
  "opencode_read_mcp_resource",
  "nexgraph_explore",
  "nexgraph_search",
  "nexgraph_find",
  "nexgraph_get_context",
  "nexgraph_get_node",
  "nexgraph_get_neighbors",
  "nexgraph_get_callers",
  "nexgraph_tests_for",
  "nexgraph_list_flows",
  "nexgraph_trace_flow",
  "nexgraph_get_architecture",
  "nexgraph_get_architecture_delta",
  "nexgraph_get_impact",
  "nexgraph_get_changes",
  "nexgraph_verify_changes",
  "nexgraph_read_code",
  "nexgraph_read_file",
  "nexgraph_grep",
  "nexgraph_glob",
  "nexgraph_ast_search",
  "nexgraph_query_graph",
  "nexgraph_graph_stats",
  "nexgraph_get_section",
  "nexgraph_get_tour",
  "nexgraph_list_routes",
  "nexgraph_route_sequence",
  "nexgraph_list_screens",
  "nexgraph_tech_stack",
  "nexgraph_git_hotspots",
  "nexgraph_list_prs",
  "nexgraph_get_pr_impact",
  "nexgraph_triage_prs",
  "nexgraph_check_arch_rules",
  "nexgraph_dead_code",
  "nexgraph_get_diagnostics",
  "nexgraph_trace_taint",
  "nexgraph_get_database",
  "nexgraph_list_tables",
  "nexgraph_get_table",
  "nexgraph_list_entities",
  "nexgraph_list_repositories",
  "nexgraph_recall",
  "nexgraph_batch_query",
  "nexgraph_search_tools",
  "nexgraph_inspect_tabular_file",
  "nexgraph_get_overview",
  "nexgraph_get_c4",
  "nexgraph_get_infra",
  "nexgraph_list_upgrades"
])

const trackedChildSessions = new Set()

function isReadOnlySubagentTool(name) {
  return typeof name === "string" && READ_ONLY_NEXGRAPH_TOOLS.has(name)
}

function isAllowedSubagentPermission(action, resources) {
  if (action === "opencode_list_mcp_resources") {
    return Array.isArray(resources) && resources.length > 0 && resources.every((r) => r === "nexgraph")
  }
  if (action === "opencode_read_mcp_resource") {
    return Array.isArray(resources) && resources.length > 0 && resources.every((r) => typeof r === "string" && r.startsWith("nexgraph:"))
  }
  return typeof action === "string" && READ_ONLY_NEXGRAPH_TOOLS.has(action)
}

function isSubagentContext(event) {
  if (!event || typeof event !== "object") return false
  const agent = event.agent
  const sid = typeof event.sessionID === "string" ? event.sessionID : ""
  if (typeof agent === "string" && agent.length > 0) {
    if (!PRIMARY_AGENTS.has(agent)) {
      if (sid) trackedChildSessions.add(sid)
      return true
    }
    return false
  }
  // Fail-closed nếu event.agent trống nhưng thuộc phiên con đã ghi nhận
  return Boolean(sid && trackedChildSessions.has(sid))
}

export default {
  id: "nexgraph-subagent-guard",
  async setup(ctx) {
    ctx.session.hook("context", (event) => {
      if (!isSubagentContext(event) || !event.tools || typeof event.tools !== "object") return
      for (const toolName of Object.keys(event.tools)) {
        if (!isReadOnlySubagentTool(toolName)) {
          delete event.tools[toolName]
        }
      }
    })

    ctx.permission.hook("evaluate", (event) => {
      if (!isSubagentContext(event)) return
      if (!isAllowedSubagentPermission(event.action, event.resources)) {
        event.effect = "deny"
        event.message = "Trợ lý phụ chỉ đọc của NexGraph (nexgraph_reader) bị chặn quyền ghi, lệnh, mạng và gọi subagent lồng nhau (P0-16)."
      }
    })
  }
}
`
