/** Danh mục agent cụ thể cần dò trên máy (W4.3). Kiểu `RuntimeAgentDef` nằm ở packages/contracts. */
import type { RuntimeAgentDef } from '@nexgraph/contracts/runtime-agents'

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
    ten: 'Nex',
    cli: ['opencode'],
    configDirs: { darwin: ['~/.config/opencode'], linux: ['~/.config/opencode'], win32: ['%APPDATA%/opencode', '%USERPROFILE%/.config/opencode'] },
    supports: ['mcp', 'rules', 'skill', 'hook']
  }
] as const)
