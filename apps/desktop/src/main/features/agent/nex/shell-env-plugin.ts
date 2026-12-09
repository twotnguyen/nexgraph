/**
 * Plugin OpenCode 2.4.1 lọc sạch biến môi trường bí mật khỏi mọi lệnh `shell` (H-01, R0 câu 7, ADR 0029).
 *
 * Vì sao cần: trong chế độ `opencode serve`, OpenCode KHÔNG xoá `OPENCODE_SERVER_PASSWORD` khỏi `process.env`
 * và `Shell.create` thừa kế `process.env` (chứa API key provider do NexGraph bơm qua env). Plugin đăng ký
 * hook chính thức `ctx.shell.hook("create.before")` và gán `event.env[key] = undefined` (cả `PersistentPty`
 * lẫn `CrossSpawnSpawner` của OpenCode 2.4.1 đều bỏ hẳn biến mang giá trị `undefined`).
 *
 * Giới hạn mô hình mối đe doạ: ngăn tiến trình shell con đọc bí mật từ môi trường của chính nó; không chống
 * lại mã độc cùng UID chủ động đọc `/proc`/bộ nhớ tiến trình cha hoặc đọc `opencode.db` khi người dùng bật
 * `allowCommands` và duyệt lệnh độc hại.
 *
 * Mã là chuỗi JavaScript thuần, không import gì: tệp đặt trong `<configDir>/plugins/` không phân giải được npm.
 */
export const NEX_SHELL_ENV_PLUGIN_FILE = 'plugins/nexgraph-shell-env.js'
export const NEX_DENY_ALL_TOOLS_PLUGIN_FILE = 'plugins/nexgraph-deny-tools.js'

/** Biến nội bộ truyền thư mục HOME tạm rỗng cho lệnh shell con (bị xoá trước khi spawn shell). */
export const NEX_SHELL_ISOLATED_HOME_ENV = 'NEXGRAPH_SHELL_ISOLATED_HOME'

/** Mọi biến môi trường bí mật do NexGraph bơm vào sidecar cần xoá trước khi chạy lệnh shell. */
export const NEX_SHELL_REDACTED_ENV_VARS: readonly string[] = [
  'NEXGRAPH_NEX_PROVIDER_API_KEY',
  'NEXGRAPH_NEX_PROVIDER_BASE_URL',
  NEX_SHELL_ISOLATED_HOME_ENV,
  'OPENCODE_SERVER_PASSWORD',
  'OPENCODE_PASSWORD',
  'OPENCODE_CONFIG_DIR',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'XAI_API_KEY',
  'OPENROUTER_API_KEY',
  'OPENCODE_API_KEY',
  'LMSTUDIO_API_KEY',
  'COPILOT_GITHUB_TOKEN',
  'GITHUB_TOKEN'
]

export const NEX_SHELL_ENV_PLUGIN = `// Sinh bởi NexGraph (apps/desktop/src/main/features/agent/nex/shell-env-plugin.ts). Đừng sửa tay.
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const REDACTED = new Set(${JSON.stringify(NEX_SHELL_REDACTED_ENV_VARS)})
const ISOLATED_ENV = ${JSON.stringify(NEX_SHELL_ISOLATED_HOME_ENV)}
let fallbackHome = ""

function resolveIsolatedHome(env) {
  const provided = typeof env[ISOLATED_ENV] === "string" && env[ISOLATED_ENV].trim() ? env[ISOLATED_ENV].trim() : ""
  if (provided) {
    try { mkdirSync(provided, { recursive: true, mode: 0o700 }) } catch {}
    return provided
  }
  if (!fallbackHome) {
    fallbackHome = mkdtempSync(join(tmpdir(), "nexgraph-shell-home-"))
    try { mkdirSync(fallbackHome, { recursive: true, mode: 0o700 }) } catch {}
  }
  return fallbackHome
}

// Chỉ export mặc định: trình nạp plugin của OpenCode 2.4.1 có thể coi mọi export là plugin.
export default {
  id: "nexgraph-shell-env",
  async setup(ctx) {
    ctx.shell.hook("create.before", (event) => {
      if (!event || !event.env || typeof event.env !== "object") return
      const isolatedHome = resolveIsolatedHome(event.env)
      for (const key of REDACTED) {
        if (key in event.env) event.env[key] = undefined
      }
      for (const key of Object.keys(event.env)) {
        if (/^NEXGRAPH_NEX_/i.test(key) || /^OPENCODE_(?:SERVER_)?PASSWORD$/i.test(key)) {
          event.env[key] = undefined
        }
      }
      // H-04: cô lập HOME/XDG khỏi <userData>/nex/home để lệnh shell được duyệt không đọc được opencode.db (OAuth token).
      event.env.HOME = isolatedHome
      event.env.XDG_DATA_HOME = join(isolatedHome, ".local", "share")
      event.env.XDG_CONFIG_HOME = join(isolatedHome, ".config")
      event.env.XDG_STATE_HOME = join(isolatedHome, ".local", "state")
      event.env.XDG_CACHE_HOME = join(isolatedHome, ".cache")
      event.env.OPENCODE_CONFIG_DIR = undefined
    })
  }
}
`

/**
 * SEC-01: plugin chặn cứng mọi tool trên các sidecar không phải phiên chat (tài khoản, generate một lượt, W9).
 * Ngay cả khi một phiên tạm gửi rule `ask`/`allow` để qua kiểm tra schema cổng miễn phí, hook `permission.evaluate`
 * vẫn cưỡng bức `effect = "deny"` ở lõi OpenCode nên tuyệt đối không có tool nào được thực thi.
 */
export const NEX_DENY_ALL_TOOLS_PLUGIN = `// Sinh bởi NexGraph (apps/desktop/src/main/features/agent/nex/shell-env-plugin.ts). Đừng sửa tay.
export default {
  id: "nexgraph-deny-tools",
  async setup(ctx) {
    ctx.permission.hook("evaluate", (event) => {
      if (!event || typeof event !== "object") return
      event.effect = "deny"
      event.message = "Không cho phép chạy công cụ trên tiến trình phụ không phải phiên chat."
    })
  }
}
`
