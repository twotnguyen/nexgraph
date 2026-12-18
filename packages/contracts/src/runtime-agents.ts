/** Danh sách AI agent được dò trên máy (W4.3): lệnh CLI, thư mục cấu hình theo OS và loại tích hợp hỗ trợ. */
import type { AgentId, IntegrationPart } from './integration-types'

export type RuntimeAgentPlatform = 'darwin' | 'win32' | 'linux'

export interface RuntimeAgentDef {
  id: AgentId
  /** Tên hiển thị cho người dùng. */
  ten: string
  /** Các tên lệnh cần dò trên PATH (không bao giờ chạy). */
  cli: readonly string[]
  /** Thư mục cấu hình theo OS, dùng `~`, `%USERPROFILE%`, `%APPDATA%`, `%LOCALAPPDATA%`. Chỉ kiểm tồn tại. */
  configDirs: Readonly<Partial<Record<RuntimeAgentPlatform, readonly string[]>>>
  /** Loại tích hợp NexGraph hỗ trợ cho agent này. */
  supports: readonly IntegrationPart[]
}

export interface DetectedAgent {
  id: AgentId
  ten: string
  installed: boolean
  binaryPath?: string
  configDir?: string
  nexgraphConfigured: boolean
  /** Lỗi quyền truy cập khi dò: UI hiện "Không rõ" thay vì "Không thấy". */
  unknown?: boolean
}

/** Thứ tự cố định để UI ổn định; 5 agent phổ biến có tích hợp MCP trong `integrations.ts`. */
export const RUNTIME_AGENT_DEFS: readonly RuntimeAgentDef[] = Object.freeze([
  {
    id: 'claude',
    ten: 'Claude Code',
    cli: ['claude'],
    configDirs: { darwin: ['~/.claude'], linux: ['~/.claude'], win32: ['%USERPROFILE%/.claude', '%APPDATA%/Claude'] },
    supports: ['mcp', 'rules', 'skill', 'hook']
  },
  {
    id: 'codex',
    ten: 'Codex CLI',
    cli: ['codex'],
    configDirs: { darwin: ['~/.codex'], linux: ['~/.codex'], win32: ['%USERPROFILE%/.codex'] },
    supports: ['mcp', 'rules', 'skill']
  },
  {
    id: 'gemini',
    ten: 'Gemini CLI',
    cli: ['gemini'],
    configDirs: { darwin: ['~/.gemini'], linux: ['~/.gemini'], win32: ['%USERPROFILE%/.gemini'] },
    supports: ['mcp', 'rules', 'skill', 'hook']
  },
  {
    id: 'cursor',
    ten: 'Cursor',
    cli: ['cursor-agent', 'cursor'],
    configDirs: { darwin: ['~/.cursor'], linux: ['~/.cursor'], win32: ['%USERPROFILE%/.cursor'] },
    supports: ['mcp', 'rules']
  },
  {
    id: 'opencode',
    ten: 'OpenCode',
    cli: ['opencode'],
    configDirs: { darwin: ['~/.config/opencode'], linux: ['~/.config/opencode'], win32: ['%APPDATA%/opencode', '%USERPROFILE%/.config/opencode'] },
    supports: ['mcp', 'rules', 'skill', 'hook']
  }
 ] as const)
