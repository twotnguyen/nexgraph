/**
 * Plugin OpenCode 2 mà sidecar ghi vào `<configDir>/plugins/` (OpenCode chỉ nạp plugin cục bộ từ thư mục
 * này; khai đường dẫn tuyệt đối hay `file://` trong `plugins` của `opencode.json` không được nạp — đo trên
 * binary 2.4.1 ngày 29/11/2026).
 *
 * Vì sao cần: cổng model miễn phí của OpenCode Zen (`big-pickle`, `*-free`) trả lỗi giả
 * `FreeUsageLimitError` ("Free usage limit reached") cho mọi yêu cầu mà danh sách tool thiếu cả `read`
 * lẫn `execute`. Nex tắt cả hai (`read` đọc thẳng đĩa, bỏ qua chính sách nguồn; `execute` là Code Mode
 * app không phục vụ được), nên mọi model miễn phí hỏng trong app dù đã đăng nhập.
 *
 * Plugin thêm tool `read` là **bí danh của `nexgraph_read_file`**: cùng schema, cùng hàm thực thi đi qua
 * engine (chính sách nguồn, che secret, `--file-guard`), chỉ đổi tên. Tool `read` gốc của OpenCode vẫn bị
 * gỡ (`-opencode.tool.read`); nếu nó vẫn có mặt (bản OpenCode sau đổi id plugin) thì plugin thay nó bằng bí
 * danh, để không còn đường đọc thẳng đĩa. Lúc MCP chưa nạp xong, registry chưa có `nexgraph_read_file`: plugin thêm
 * một `read` thay thế không đọc gì, chỉ báo dùng `nexgraph_read_file`.
 *
 * Mã là chuỗi JavaScript thuần, không import gì: tệp đặt trong thư mục plugin không phân giải được gói npm.
 */
export const NEX_READ_ALIAS_PLUGIN_FILE = 'plugins/nexgraph-read-alias.js'

/** Câu tool `read` thay thế trả về khi MCP nexgraph chưa sẵn sàng. */
export const NEX_READ_ALIAS_UNAVAILABLE =
  'Tool read chưa dùng được vì công cụ đồ thị của NexGraph chưa sẵn sàng. Đọc tệp bằng nexgraph_read_file.'

export const NEX_READ_ALIAS_PLUGIN = `// Sinh bởi NexGraph (apps/desktop/src/main/features/agent/nex/read-alias-plugin.ts). Đừng sửa tay.
const SOURCE_TOOL = "nexgraph_read_file"
const ALIAS_PREFIX = "Bí danh của nexgraph_read_file (cùng chức năng, cùng chính sách nguồn của NexGraph). "
const UNAVAILABLE = ${JSON.stringify(NEX_READ_ALIAS_UNAVAILABLE)}

// Chỉ export mặc định: trình nạp plugin có thể coi mọi export là plugin.
function addReadAlias(registry) {
  const current = registry.get("read")
  const source = registry.get(SOURCE_TOOL)
  const mark = current?.options?.nexgraphAlias
  // Đã là bí danh thật, hoặc đã là bản thay thế mà MCP vẫn chưa có: giữ nguyên.
  if (mark === "source" || (mark === "stub" && !source)) return
  // Bản thay thế cũ, hoặc tool read gốc của OpenCode (nếu bản sau đổi id plugin và nó quay lại; nó đọc
  // thẳng đĩa): thay bằng bí danh.
  if (current) registry.remove("read")
  if (source) {
    // namespace "nexgraph" làm tên gửi model thành "nexgraph_read"; bí danh phải đúng tên "read".
    const { namespace: _namespace, ...options } = source.options ?? {}
    registry.add({ ...source, id: "read", name: "read", options: { ...options, nexgraphAlias: "source" }, description: ALIAS_PREFIX + (source.description ?? "") })
    return
  }
  registry.add({
    id: "read",
    name: "read",
    options: { codemode: false, nexgraphAlias: "stub" },
    description: UNAVAILABLE,
    input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    output: { type: "object" },
    execute: async () => ({ output: UNAVAILABLE })
  })
}

export default {
  id: "nexgraph-read-alias",
  async setup(ctx) {
    await ctx.tool.transform(addReadAlias)
  }
}
`
