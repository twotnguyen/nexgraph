import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { AgentMode } from '@nexgraph/contracts/agent-types'
import type {
  BatchQueryStep,
  BatchQueryToolName,
  ToolCatalogEntry
} from '@nexgraph/contracts/m5-extensions'
import { escapeDisplayIdentifier, scrubPromptWhitespace } from '@nexgraph/contracts/text-sanitize'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'

export type ToolCatalogPermissionLabel = 'read_only' | 'write_gated' | 'disabled'

export type ToolCatalogUiGroup =
  | 'graph'
  | 'file'
  | 'edit'
  | 'command'
  | 'web'
  | 'memory'
  | 'mcp'
  | 'builtin_disabled'

export interface ToolCatalogPopoverEntry extends ToolCatalogEntry {
  permission_label?: ToolCatalogPermissionLabel
  group?: ToolCatalogUiGroup
  limits?: string
}

export interface QueryStudioTemplateView {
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

export interface QueryStudioTemplateDraft {
  id?: string
  name: string
  description?: string
  projectId?: string
  steps: BatchQueryStep[]
}

export interface ToolCatalogPopoverProps {
  open?: boolean
  embedded?: boolean
  mode: AgentMode
  allowCommands?: boolean
  disabledTools?: readonly string[]
  subagentEnabled?: boolean
  entries?: readonly ToolCatalogPopoverEntry[]
  projectId?: string
  initialTab?: 'catalog' | 'studio'
  templates?: readonly QueryStudioTemplateView[]
  onInsert: (text: string) => void
  onInsertCatalog?: (text: string) => void
  onSaveTemplate?: (draft: QueryStudioTemplateDraft) => Promise<QueryStudioTemplateView> | QueryStudioTemplateView
  onDeleteTemplate?: (templateId: string) => Promise<void> | void
  onRunTemplate?: (template: QueryStudioTemplateView) => Promise<void> | void
  onClose?: () => void
  className?: string
}

export const STUDIO_READ_ONLY_TOOLS: readonly BatchQueryToolName[] = [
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

const STUDIO_TOOL_SET = new Set<string>(STUDIO_READ_ONLY_TOOLS)
const STUDIO_STORAGE_KEY = 'nexgraph.queryStudio.templates.v1'
const MAX_STUDIO_STEPS = 10
const MAX_STUDIO_TEMPLATES = 50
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

const TOOL_CATALOG_POPOVER_CSS = `
.ng-tool-catalog-popover {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-sizing: border-box;
  width: min(640px, 94vw);
  max-width: 100%;
  max-height: min(420px, 60vh);
  min-width: 0;
  overflow-y: auto;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: 12px;
  background: var(--color-surface);
  color: var(--color-text);
  box-shadow: var(--shadow);
  font-family: var(--font-sans);
  font-size: 13px;
  line-height: 1.42;
}
.ng-tool-catalog-popover.is-embedded {
  width: 100%;
  max-width: 100%;
  max-height: none;
  overflow: visible;
  padding: 12px 14px;
  border-radius: 10px;
  box-shadow: none;
  background: color-mix(in srgb, var(--panel) 50%, var(--color-surface));
}
.ng-tool-catalog-popover.is-embedded .ng-tc-list {
  max-height: 540px;
  overflow-y: auto;
}
.ng-tc-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.ng-tc-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ng-tc-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--color-text);
}
.ng-tc-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--panel);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
}
.ng-tc-pill[data-tone='read_only'] {
  border-color: color-mix(in srgb, var(--green) 42%, var(--color-border));
  background: var(--success-soft);
  color: var(--green);
}
.ng-tc-pill[data-tone='write_gated'] {
  border-color: color-mix(in srgb, var(--amber) 45%, var(--color-border));
  background: var(--amber-soft);
  color: var(--amber);
}
.ng-tc-pill[data-tone='disabled'] {
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  background: var(--error-soft);
  color: var(--color-error-red);
}
.ng-tc-pill[data-tone='info'] {
  border-color: color-mix(in srgb, var(--blue) 40%, var(--color-border));
  background: var(--accent-soft);
  color: var(--blue);
}
.ng-tc-head-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.ng-tc-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 28px;
  padding: 4px 10px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--panel-raised);
  color: var(--color-text);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.ng-tc-btn:hover:not(:disabled) {
  background: var(--panel);
}
.ng-tc-btn:focus-visible,
.ng-tc-input:focus-visible,
.ng-tc-select:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 1px;
}
.ng-tc-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.ng-tc-btn-primary {
  border-color: var(--button-primary);
  background: var(--button-primary);
  color: var(--on-primary);
}
.ng-tc-btn-primary:hover:not(:disabled) {
  background: var(--button-primary-hover);
}
.ng-tc-btn-danger {
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  background: var(--error-soft);
  color: var(--color-error-red);
}
.ng-tc-tabs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--color-border);
}
.ng-tc-tablist {
  display: flex;
  gap: 4px;
}
.ng-tc-tab {
  padding: 4px 10px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--color-muted);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.ng-tc-tab[aria-selected='true'] {
  border-color: var(--color-border);
  background: var(--panel);
  color: var(--color-text);
  font-weight: 600;
}
.ng-tc-counts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11px;
  color: var(--color-muted);
}
.ng-tc-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.ng-tc-input,
.ng-tc-select {
  box-sizing: border-box;
  height: auto;
  min-height: 32px;
  max-height: 38px;
  flex-shrink: 0;
  padding: 4px 9px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--color-bg);
  color: var(--color-text);
  font: inherit;
  font-size: 12px;
}
.ng-tc-search {
  flex: 1 1 200px;
  min-width: 140px;
  height: auto;
  min-height: 32px;
  max-height: 38px;
  flex-shrink: 0;
}
.ng-tc-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--color-muted);
  cursor: pointer;
  white-space: nowrap;
}
.ng-tc-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  flex: 1 1 auto;
  overflow-y: auto;
  padding-inline-end: 2px;
}
.ng-tc-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.ng-tc-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--panel-raised);
  min-width: 0;
}
.ng-tc-card[data-permission='disabled'] {
  border-color: color-mix(in srgb, var(--color-error-red) 32%, var(--color-border));
  background: color-mix(in srgb, var(--error-soft) 35%, var(--panel));
}
.ng-tc-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}
.ng-tc-card-name-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ng-tc-code {
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text);
  overflow-wrap: anywhere;
}
.ng-tc-purpose {
  margin: 0;
  font-size: 12px;
  color: var(--color-text);
  overflow-wrap: anywhere;
}
.ng-tc-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  font-size: 11px;
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.ng-tc-warning {
  padding: 6px 8px;
  border: 1px solid color-mix(in srgb, var(--amber) 45%, var(--color-border));
  border-radius: 6px;
  background: var(--amber-soft);
  color: var(--amber);
  font-size: 11.5px;
  overflow-wrap: anywhere;
}
.ng-tc-example {
  margin: 0;
  padding: 6px 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg);
  color: var(--color-muted);
  font-family: var(--font-mono);
  font-size: 11px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ng-tc-studio-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px 10px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--panel);
}
.ng-tc-step-row {
  display: grid;
  grid-template-columns: 90px 140px minmax(0, 1fr) auto;
  gap: 6px;
  align-items: center;
}
.ng-tc-alert {
  margin: 0;
  padding: 6px 9px;
  border: 1px solid color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  border-radius: 7px;
  background: var(--error-soft);
  color: var(--color-error-red);
  font-size: 12px;
  overflow-wrap: anywhere;
}
@media (max-width: 1120px), (max-height: 760px) {
  .ng-tool-catalog-popover {
    width: min(560px, 95vw);
    max-height: min(400px, 58vh);
    padding: 10px 11px;
    gap: 8px;
  }
  .ng-tc-step-row {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
}
@container (max-width: 460px) {
  .ng-tc-filters {
    flex-direction: column;
    align-items: stretch;
  }
  .ng-tc-search {
    flex: 0 0 auto;
    width: 100%;
  }
  .ng-tc-step-row {
    grid-template-columns: minmax(0, 1fr);
  }
  .ng-tc-head-actions {
    width: 100%;
  }
  .ng-tc-head-actions .ng-tc-btn {
    flex: 1 1 auto;
  }
}
@media (prefers-reduced-motion: reduce) {
  .ng-tool-catalog-popover * {
    transition: none !important;
    animation: none !important;
  }
}
`

function sanitizeDisplay(raw: string): string {
  return escapeDisplayIdentifier(raw.replace(/\r\n?/g, '\n'))
}

function scrubSecretText(raw: string, limit = 240): string {
  return sanitizeDisplay(scrubPromptWhitespace(raw))
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '***')
    .replace(/\b(sk-|gsk_|AIza|xoxb-|ghp_|oc_sk_)[A-Za-z0-9_-]{4,}/gi, '$1***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .slice(0, limit)
}

function derivePermissionLabel(entry: ToolCatalogPopoverEntry): ToolCatalogPermissionLabel {
  if (entry.permission_label) return entry.permission_label
  if (entry.effect === 'blocked') return 'disabled'
  if (entry.effect === 'ask') return 'write_gated'
  return 'read_only'
}

function deriveGroup(entry: ToolCatalogPopoverEntry): ToolCatalogUiGroup {
  if (entry.group) return entry.group
  if (entry.name === 'edit' || entry.name === 'write') return 'edit'
  if (entry.name === 'shell' || entry.name === 'run_process') return 'command'
  if (entry.name === 'webfetch' || entry.name === 'websearch') return 'web'
  if (entry.name === 'nexgraph_remember' || entry.name === 'nexgraph_recall') return 'memory'
  if (entry.name.startsWith('opencode_')) return 'mcp'
  if (entry.name === 'nexgraph_read_file' || entry.name === 'nexgraph_grep' || entry.name === 'nexgraph_glob') {
    return 'file'
  }
  if (entry.effect === 'blocked' && entry.name === 'subagent') return 'builtin_disabled'
  return 'graph'
}

/** Danh mục mặc định thuần client (dùng khi chưa nối kết quả IPC từ Main) bám sát chế độ & P0-16. */
export function buildRendererToolCatalog(
  mode: AgentMode,
  options: {
    allowCommands?: boolean
    disabledTools?: readonly string[]
    subagentEnabled?: boolean
  } = {}
): ToolCatalogPopoverEntry[] {
  const allowCommands = Boolean(options.allowCommands)
  const disabledSet = new Set((options.disabledTools ?? []).map((t) => t.trim()).filter(Boolean))
  const subagentEnabled = Boolean(options.subagentEnabled)

  const readTool = (
    name: string,
    group: ToolCatalogUiGroup,
    purpose: string,
    aliases: string[],
    parameters_summary: string,
    redacted_example: unknown
  ): ToolCatalogPopoverEntry => {
    const off = disabledSet.has(name) || aliases.some((a) => disabledSet.has(a))
    const activeAliases = off ? [] : aliases.filter((a) => !disabledSet.has(a))
    return {
      name,
      group,
      purpose,
      effect: off ? 'blocked' : 'read_only',
      permission_label: off ? 'disabled' : 'read_only',
      mode,
      loaded_in_runtime: !off,
      aliases: activeAliases,
      blocked_reason: off ? tr('Công cụ {name} bị tắt trong hồ sơ công cụ dự án.', { name }) : null,
      parameters_summary,
      redacted_example
    }
  }

  const modeReadOnlyReason = (name: string): string =>
    mode === 'plan'
      ? tr('Chế độ Kế hoạch chỉ đọc: vô hiệu hoá {name}.', { name })
      : tr('Chế độ Hỏi chỉ đọc: vô hiệu hoá {name}.', { name })

  const items: ToolCatalogPopoverEntry[] = [
    readTool(
      'nexgraph_explore',
      'graph',
      'Khám phá ngữ cảnh đồ thị hợp nhất (RRF + RWR + luồng + vùng ảnh hưởng).',
      ['explore'],
      'query: string, mode?: keyword|semantic|hybrid, budget?: integer',
      { query: 'auth guard', mode: 'hybrid', budget: 4000 }
    ),
    readTool(
      'nexgraph_search_tools',
      'graph',
      'Tìm công cụ đọc phù hợp và tải dần schema đúng quyền theo chế độ hiện hành.',
      ['search_tools'],
      'query?: string, limit?: integer, read_only_only?: boolean, include_schema?: boolean, exclude_tools?: string[]',
      { query: 'vùng ảnh hưởng', limit: 3, read_only_only: true }
    ),
    readTool(
      'nexgraph_search',
      'graph',
      'Tìm ký hiệu hoặc tệp theo tên/từ khoá.',
      ['search'],
      'query: string, kinds?: string[], limit?: integer',
      { query: 'AuthService', limit: 10 }
    ),
    readTool(
      'nexgraph_get_node',
      'graph',
      'Lấy chi tiết một nút đồ thị theo ID.',
      ['get_node'],
      'node_id: string',
      { node_id: 'src/auth/service.ts::AuthService.login#method' }
    ),
    readTool(
      'nexgraph_get_neighbors',
      'graph',
      'Xem nút gọi vào / gọi ra của một ký hiệu.',
      ['get_neighbors'],
      'node_id: string, direction?: in|out|both, limit?: integer',
      { node_id: 'src/auth/service.ts::AuthService.login#method', direction: 'in' }
    ),
    readTool(
      'nexgraph_get_impact',
      'graph',
      'Phân tích vùng ảnh hưởng và test liên quan khi sửa nút.',
      ['get_impact'],
      'node_id: string, token_budget?: integer',
      { node_id: 'src/orders/service.ts::createOrder#method', token_budget: 2400 }
    ),
    readTool(
      'nexgraph_trace_flow',
      'graph',
      'Truy vết từng bước của một luồng thực thi.',
      ['trace_flow'],
      'flow_id?: integer, entry?: string',
      { flow_id: 12 }
    ),
    readTool(
      'nexgraph_get_architecture',
      'graph',
      'Xem các khối kiến trúc và cạnh phụ thuộc giữa chúng.',
      ['get_architecture'],
      'view?: blocks|folder|c4|atlas, parent?: string',
      { view: 'blocks' }
    ),
    readTool(
      'nexgraph_read_file',
      'file',
      'Đọc tệp hoặc liệt kê thư mục qua SourcePolicy và --file-guard.',
      ['read'],
      'path: string, start?: integer, end?: integer',
      { path: 'src/app.ts', start: 1, end: 40 }
    ),
    readTool(
      'nexgraph_grep',
      'file',
      'Tìm chuỗi/regex trong nội dung tệp qua SourcePolicy.',
      ['grep'],
      'pattern: string, path?: string',
      { pattern: 'Authorization', path: 'src' }
    ),
    readTool(
      'nexgraph_glob',
      'file',
      'Tìm tệp theo mẫu tên qua SourcePolicy.',
      ['find', 'ls'],
      'pattern: string, path?: string',
      { pattern: '**/*.ts', path: 'src' }
    ),
    readTool(
      'nexgraph_recall',
      'memory',
      'Tra cứu bài học và quyết định đã lưu trong bộ nhớ đồ thị.',
      ['recall'],
      'node_id?: string, scope?: investigation|annotations|lessons|all',
      { scope: 'lessons' }
    )
  ]

  for (const editName of ['edit', 'write'] as const) {
    const offByProfile = disabledSet.has(editName)
    const allowed = !offByProfile && mode === 'edit'
    items.push({
      name: editName,
      group: 'edit',
      purpose: editName === 'edit'
        ? 'Sửa từng phần tệp dự án qua ApprovalGate kèm bản xem trước diff.'
        : 'Tạo hoặc ghi tệp mới trong dự án qua ApprovalGate.',
      effect: allowed ? 'ask' : 'blocked',
      permission_label: allowed ? 'write_gated' : 'disabled',
      mode,
      loaded_in_runtime: allowed,
      aliases: [],
      blocked_reason: offByProfile
        ? tr('Công cụ {name} bị tắt trong hồ sơ công cụ dự án.', { name: editName })
        : allowed
          ? null
          : modeReadOnlyReason(editName),
      parameters_summary: editName === 'edit' ? 'path: string, edits: Array<{ oldText, newText }>' : 'path: string, content: string',
      redacted_example: editName === 'edit'
        ? { path: 'src/auth/service.ts', edits: [{ oldText: 'timeout = 5', newText: 'timeout = 10' }] }
        : { path: 'src/auth/types.ts', content: 'export type State = "ok"\n' }
    })
  }

  const shellBlockedByProfile = disabledSet.has('shell') || disabledSet.has('run_process')
  const shellAllowed = !shellBlockedByProfile && mode === 'edit' && allowCommands
  items.push({
    name: 'shell',
    group: 'command',
    purpose: 'Chạy lệnh build/test qua ApprovalGate và lọc biến môi trường bí mật.',
    effect: shellAllowed ? 'ask' : 'blocked',
    permission_label: shellAllowed ? 'write_gated' : 'disabled',
    mode,
    loaded_in_runtime: shellAllowed,
    aliases: shellAllowed ? ['run_process'] : [],
    blocked_reason: shellBlockedByProfile
      ? tr('Chạy lệnh bị tắt trong hồ sơ công cụ dự án.')
      : mode !== 'edit'
        ? modeReadOnlyReason('shell')
        : !allowCommands
          ? tr('Quyền chạy lệnh (allowCommands) đang tắt mặc định.')
          : null,
    parameters_summary: 'command: string, cwd?: string',
    redacted_example: { command: 'pnpm test --filter auth' }
  })

  const rememberBlockedByProfile = disabledSet.has('nexgraph_remember') || disabledSet.has('remember')
  const rememberAllowed = !rememberBlockedByProfile && mode === 'edit'
  items.push({
    name: 'nexgraph_remember',
    group: 'memory',
    purpose: 'Ghi bền bài học hoặc quyết định vào bảng ky_uc qua ApprovalGate.',
    effect: rememberAllowed ? 'ask' : 'blocked',
    permission_label: rememberAllowed ? 'write_gated' : 'disabled',
    mode,
    loaded_in_runtime: rememberAllowed,
    aliases: rememberAllowed ? ['remember'] : [],
    blocked_reason: rememberBlockedByProfile
      ? tr('Công cụ nexgraph_remember bị tắt trong hồ sơ.')
      : rememberAllowed
        ? null
        : tr('Chế độ Hỏi và Kế hoạch chỉ đọc: chặn ghi bộ nhớ nexgraph_remember.'),
    parameters_summary: 'node_id: string, kind: string, content: string',
    redacted_example: { node_id: 'src/auth/service.ts#file', kind: 'decision', content: 'Kiểm tra token expiry.' }
  })

  items.push({
    name: 'question',
    group: 'mcp',
    purpose: 'Mở phiếu hỏi cấu trúc làm rõ với người dùng qua FormBridge (approval_granting=false).',
    effect: 'read_only',
    permission_label: 'read_only',
    mode,
    loaded_in_runtime: true,
    aliases: [],
    blocked_reason: null,
    parameters_summary: 'questions: Array<{ header, question, options, multiple? }>',
    redacted_example: { questions: [{ header: 'Ưu tiên', question: 'Chọn phạm vi xử lý?', options: [{ label: 'Chỉ đọc' }] }] }
  })

  items.push({
    name: 'subagent',
    group: subagentEnabled ? 'mcp' : 'builtin_disabled',
    purpose: 'Tạo tác tử con chỉ đọc (nexgraph_reader) cô lập 3 tầng.',
    effect: subagentEnabled ? 'read_only' : 'blocked',
    permission_label: subagentEnabled ? 'read_only' : 'disabled',
    mode,
    loaded_in_runtime: subagentEnabled,
    aliases: [],
    blocked_reason: subagentEnabled
      ? null
      : tr('P0-16: subagent ở trạng thái TẮT mặc định cho tới khi kiểm chứng cô lập 3 tầng trên cả Windows và macOS.'),
    parameters_summary: subagentEnabled ? 'agent: "nexgraph_reader", description: string, prompt: string' : tr('Đang khoá (P0-16)'),
    redacted_example: subagentEnabled ? { agent: 'nexgraph_reader', description: 'Đọc phụ thuộc', prompt: 'Chỉ đọc' } : null
  })

  return items
}

function defaultParamHintForTool(tool: BatchQueryToolName): { key: string; value: string } {
  switch (tool) {
    case 'search':
      return { key: 'query', value: 'AuthService' }
    case 'get_node':
    case 'get_neighbors':
    case 'get_impact':
      return { key: 'node_id', value: 'src/auth/service.ts::AuthService#class' }
    case 'trace_flow':
      return { key: 'flow_id', value: '1' }
    case 'list_routes':
      return { key: 'view', value: 'catalog' }
    case 'list_screens':
      return { key: 'sections', value: 'screens' }
    case 'get_architecture':
      return { key: 'view', value: 'blocks' }
    case 'recall':
      return { key: 'scope', value: 'lessons' }
  }
}

interface StudioDraftStep {
  uid: string
  id: string
  tool: BatchQueryToolName
  paramKey: string
  paramValue: string
  dependsOn: string
  refField: string
}

function createDraftStep(index: number, tool: BatchQueryToolName = 'search'): StudioDraftStep {
  const hint = defaultParamHintForTool(tool)
  return {
    uid: `row_${index}`,
    id: `step_${index}`,
    tool,
    paramKey: hint.key,
    paramValue: hint.value,
    dependsOn: '',
    refField: ''
  }
}

function compileStudioSteps(draftSteps: readonly StudioDraftStep[]): { ok: true; steps: BatchQueryStep[] } | { ok: false; error: Message } {
  if (draftSteps.length === 0) {
    return { ok: false, error: msg('Cần ít nhất 1 bước đọc trong Query Studio.') }
  }
  if (draftSteps.length > MAX_STUDIO_STEPS) {
    return { ok: false, error: msg('Tối đa {max} bước trong một mẫu truy vấn.', { max: MAX_STUDIO_STEPS }) }
  }
  const seen = new Set<string>()
  const compiled: BatchQueryStep[] = []
  for (const raw of draftSteps) {
    if (!STUDIO_TOOL_SET.has(raw.tool)) {
      return { ok: false, error: msg('Chỉ cho phép công cụ đọc trong danh sách an toàn.') }
    }
    const id = scrubPromptWhitespace(raw.id).trim()
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(id)) {
      return { ok: false, error: msg('Mã bước "{id}" không hợp lệ.', { id: raw.id }) }
    }
    if (seen.has(id)) {
      return { ok: false, error: msg('Trùng mã bước "{id}".', { id }) }
    }
    seen.add(id)
    const key = scrubPromptWhitespace(raw.paramKey).trim()
    if (key && FORBIDDEN_PARAM_KEYS.has(key.toLowerCase())) {
      return { ok: false, error: msg('Tham số "{key}" bị cấm trong Query Studio.', { key }) }
    }
    const val = scrubSecretText(raw.paramValue, 240).trim()
    const params: Record<string, unknown> = {}
    if (key && val) {
      if (key === 'flow_id' && /^\d+$/.test(val)) {
        params[key] = Number(val)
      } else if (key === 'sections') {
        params[key] = val.split(',').map((s) => s.trim()).filter(Boolean)
      } else {
        params[key] = val
      }
    }
    const dependsOn = raw.dependsOn.trim()
    if (dependsOn && !seen.has(dependsOn)) {
      return { ok: false, error: msg('Bước "{id}" tham chiếu bước "{dep}" chưa có trước đó.', { id, dep: dependsOn }) }
    }
    const refField = raw.refField.trim()
    compiled.push({
      id,
      tool: raw.tool,
      params,
      ...(dependsOn ? { depends_on: dependsOn } : {}),
      ...(refField ? { ref_field: refField } : {})
    })
  }
  return { ok: true, steps: compiled }
}

function readLocalStudioTemplates(projectId?: string): QueryStudioTemplateView[] {
  try {
    const raw = window.localStorage.getItem(STUDIO_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const valid = parsed.filter((item): item is QueryStudioTemplateView => {
      if (!item || typeof item !== 'object') return false
      const rec = item as Partial<QueryStudioTemplateView>
      return typeof rec.id === 'string'
        && typeof rec.name === 'string'
        && Array.isArray(rec.steps)
        && rec.steps.length > 0
        && rec.steps.every((s) => s && typeof s === 'object' && STUDIO_TOOL_SET.has(String(s.tool)))
    })
    return projectId ? valid.filter((t) => !t.projectId || t.projectId === projectId) : valid
  } catch {
    return []
  }
}

function writeLocalStudioTemplates(list: readonly QueryStudioTemplateView[]): void {
  try {
    window.localStorage.setItem(STUDIO_STORAGE_KEY, JSON.stringify(list.slice(0, MAX_STUDIO_TEMPLATES)))
  } catch {
    // Bỏ qua nếu storage bị chặn trong môi trường kiểm thử hạn chế
  }
}

function permissionBadgeText(label: ToolCatalogPermissionLabel): string {
  switch (label) {
    case 'read_only':
      return tr('Chỉ đọc')
    case 'write_gated':
      return tr('Cần duyệt')
    case 'disabled':
      return tr('Bị tắt')
  }
}

function modeBadgeText(mode: AgentMode): string {
  if (mode === 'plan') return tr('Kế hoạch')
  if (mode === 'edit') return tr('Sửa')
  return tr('Hỏi')
}

function groupOptionLabel(group: ToolCatalogUiGroup): string {
  switch (group) {
    case 'graph':
      return tr('Đồ thị')
    case 'file':
      return tr('Tệp (SourcePolicy)')
    case 'edit':
      return tr('Sửa tệp')
    case 'command':
      return tr('Lệnh')
    case 'web':
      return tr('Web')
    case 'memory':
      return tr('Bộ nhớ')
    case 'mcp':
      return tr('Tài nguyên MCP')
    case 'builtin_disabled':
      return tr('Công cụ bị khoá')
  }
}

/**
 * Popover `@tools.catalog` & `Query Studio` mini (`G041` / `J09`):
 * - Hiển thị danh mục công cụ theo chế độ `ask`/`plan`/`edit`, gắn nhãn quyền & trạng thái `subagent` (`P0-16`).
 * - Hỗ trợ ẩn hoặc hiện cảnh báo lý do bị tắt theo chế độ, tìm kiếm & lọc theo nhóm, chèn `@tools.catalog` vào composer.
 * - `Query Studio` mini chỉ cho phép xây dựng, lưu và gọi lại mẫu truy vấn đọc (`READ_ONLY`), không cho ghi hay đệ quy.
 */
export function ToolCatalogPopover({
  open = true,
  embedded = false,
  mode,
  allowCommands = false,
  disabledTools = [],
  subagentEnabled = false,
  entries,
  projectId,
  initialTab = 'catalog',
  templates: controlledTemplates,
  onInsert,
  onInsertCatalog,
  onSaveTemplate,
  onDeleteTemplate,
  onRunTemplate,
  onClose,
  className
}: ToolCatalogPopoverProps) {
  const uid = useId()
  const [tab, setTab] = useState<'catalog' | 'studio'>(initialTab)
  const [search, setSearch] = useState('')
  const [groupFilter, setGroupFilter] = useState<'all' | ToolCatalogUiGroup>('all')
  const [hideDisabled, setHideDisabled] = useState(false)

  // Query Studio mini state
  const [templateName, setTemplateName] = useState('')
  const [templateDescription, setTemplateDescription] = useState('')
  const [studioSteps, setStudioSteps] = useState<StudioDraftStep[]>(() => [
    createDraftStep(1, 'search'),
    {
      uid: 'row_2',
      id: 'step_2',
      tool: 'get_neighbors',
      paramKey: 'direction',
      paramValue: 'in',
      dependsOn: 'step_1',
      refField: 'node_id'
    }
  ])
  const [studioError, setStudioError] = useState<Message | null>(null)
  const [localTemplates, setLocalTemplates] = useState<QueryStudioTemplateView[]>(() =>
    controlledTemplates ? [...controlledTemplates] : readLocalStudioTemplates(projectId)
  )
  const nextStepSeq = useRef(3)

  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  useEffect(() => {
    if (!controlledTemplates) {
      setLocalTemplates(readLocalStudioTemplates(projectId))
    }
  }, [controlledTemplates, projectId])

  const activeTemplates = controlledTemplates ?? localTemplates

  const allEntries = useMemo<ToolCatalogPopoverEntry[]>(() => {
    if (entries) return [...entries]
    return buildRendererToolCatalog(mode, { allowCommands, disabledTools, subagentEnabled })
  }, [allowCommands, disabledTools, entries, mode, subagentEnabled])

  const counts = useMemo(() => {
    let readOnly = 0
    let writeGated = 0
    let disabled = 0
    for (const entry of allEntries) {
      const label = derivePermissionLabel(entry)
      if (label === 'read_only') readOnly += 1
      else if (label === 'write_gated') writeGated += 1
      else disabled += 1
    }
    return { readOnly, writeGated, disabled }
  }, [allEntries])

  const availableGroups = useMemo(() => {
    const set = new Set<ToolCatalogUiGroup>()
    for (const entry of allEntries) set.add(deriveGroup(entry))
    return [...set]
  }, [allEntries])

  const filteredEntries = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return allEntries.filter((entry) => {
      const label = derivePermissionLabel(entry)
      if (hideDisabled && label === 'disabled') return false
      const grp = deriveGroup(entry)
      if (groupFilter !== 'all' && grp !== groupFilter) return false
      if (!needle) return true
      const textBlob = [
        entry.name,
        entry.purpose,
        entry.parameters_summary ?? '',
        ...(label === 'disabled' ? [] : entry.aliases)
      ]
        .join(' ')
        .toLowerCase()
      return textBlob.includes(needle)
    })
  }, [allEntries, groupFilter, hideDisabled, search])

  const subagentEntry = useMemo(
    () => allEntries.find((entry) => entry.name === 'subagent') ?? null,
    [allEntries]
  )
  const effectiveSubagentEnabled = subagentEntry
    ? derivePermissionLabel(subagentEntry) !== 'disabled'
    : subagentEnabled

  const handleInsertCatalog = useCallback(() => {
    if (onInsertCatalog) {
      onInsertCatalog('@tools.catalog')
    } else {
      onInsert('@tools.catalog')
    }
  }, [onInsert, onInsertCatalog])

  const handleInsertTool = useCallback(
    (entry: ToolCatalogPopoverEntry) => {
      if (derivePermissionLabel(entry) === 'disabled') return
      onInsert(`@tools.catalog ${entry.name}`)
    },
    [onInsert]
  )

  const addStudioStep = useCallback(() => {
    if (studioSteps.length >= MAX_STUDIO_STEPS) {
      setStudioError(msg('Tối đa {max} bước trong một mẫu truy vấn.', { max: MAX_STUDIO_STEPS }))
      return
    }
    setStudioError(null)
    const seq = nextStepSeq.current++
    setStudioSteps((prev) =>
      prev.length >= MAX_STUDIO_STEPS ? prev : [...prev, createDraftStep(seq, 'get_node')]
    )
  }, [studioSteps.length])

  const removeStudioStep = useCallback((uidValue: string) => {
    setStudioError(null)
    setStudioSteps((prev) => prev.filter((s) => s.uid !== uidValue))
  }, [])

  const updateStudioStep = useCallback((uidValue: string, patch: Partial<StudioDraftStep>) => {
    setStudioError(null)
    setStudioSteps((prev) => prev.map((step) => {
      if (step.uid !== uidValue) return step
      if (patch.tool && patch.tool !== step.tool) {
        const hint = defaultParamHintForTool(patch.tool)
        return { ...step, ...patch, paramKey: hint.key, paramValue: hint.value }
      }
      return { ...step, ...patch }
    }))
  }, [])

  const compiledStudio = useMemo(() => compileStudioSteps(studioSteps), [studioSteps])

  const handleSaveTemplate = useCallback(async () => {
    const cleanName = scrubSecretText(templateName, 80).trim()
    if (!cleanName) {
      setStudioError(msg('Vui lòng nhập tên mẫu truy vấn trước khi lưu.'))
      return
    }
    const compiled = compileStudioSteps(studioSteps)
    if (!compiled.ok) {
      setStudioError(compiled.error)
      return
    }
    const cleanDesc = scrubSecretText(templateDescription, 240).trim()
    const draft: QueryStudioTemplateDraft = {
      name: cleanName,
      ...(cleanDesc ? { description: cleanDesc } : {}),
      ...(projectId ? { projectId } : {}),
      steps: compiled.steps
    }
    setStudioError(null)
    if (onSaveTemplate) {
      try {
        const saved = await onSaveTemplate(draft)
        if (!controlledTemplates) {
          setLocalTemplates((prev) => [saved, ...prev.filter((item) => item.id !== saved.id)])
        }
        setTemplateName('')
        setTemplateDescription('')
      } catch (err) {
        setStudioError(err ? errorMsg(err) : msg('Không lưu được mẫu truy vấn.'))
      }
      return
    }
    const now = Date.now()
    const created: QueryStudioTemplateView = {
      id: `qt-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      version: 1,
      name: draft.name,
      ...(draft.description ? { description: draft.description } : {}),
      ...(draft.projectId ? { projectId: draft.projectId } : {}),
      steps: draft.steps,
      readOnly: true,
      createdAt: now,
      updatedAt: now
    }
    const nextList = [created, ...localTemplates].slice(0, MAX_STUDIO_TEMPLATES)
    setLocalTemplates(nextList)
    writeLocalStudioTemplates(nextList)
    setTemplateName('')
    setTemplateDescription('')
  }, [controlledTemplates, localTemplates, onSaveTemplate, projectId, studioSteps, templateDescription, templateName])

  const handleLoadTemplate = useCallback((tpl: QueryStudioTemplateView) => {
    setStudioError(null)
    setTemplateName(tpl.name)
    setTemplateDescription(tpl.description ?? '')
    const mapped: StudioDraftStep[] = tpl.steps.map((step) => {
      const seq = nextStepSeq.current++
      const firstEntry = Object.entries(step.params ?? {})[0]
      const paramKey = firstEntry?.[0] ?? defaultParamHintForTool(step.tool).key
      const rawVal = firstEntry?.[1]
      const paramValue = Array.isArray(rawVal)
        ? rawVal.join(', ')
        : rawVal === undefined || rawVal === null
          ? ''
          : String(rawVal)
      return {
        uid: `row_${seq}`,
        id: step.id,
        tool: step.tool,
        paramKey,
        paramValue,
        dependsOn: step.depends_on ?? '',
        refField: step.ref_field ?? ''
      }
    })
    setStudioSteps(mapped)
  }, [])

  const handleInsertTemplate = useCallback((tpl: QueryStudioTemplateView) => {
    const payload = JSON.stringify({ steps: tpl.steps })
    onInsert(`@tools.catalog query_template="${sanitizeDisplay(tpl.name)}" ${payload}`)
  }, [onInsert])

  const handleDeleteTemplate = useCallback(async (id: string) => {
    setStudioError(null)
    if (onDeleteTemplate) {
      try {
        await onDeleteTemplate(id)
      } catch (err) {
        setStudioError(err ? errorMsg(err) : msg('Không xoá được mẫu truy vấn.'))
        return
      }
    }
    if (!controlledTemplates) {
      const next = localTemplates.filter((item) => item.id !== id)
      setLocalTemplates(next)
      writeLocalStudioTemplates(next)
    }
  }, [controlledTemplates, localTemplates, onDeleteTemplate])

  const handleRunTemplate = useCallback(async (tpl: QueryStudioTemplateView) => {
    if (!onRunTemplate) return
    setStudioError(null)
    try {
      await onRunTemplate(tpl)
    } catch (err) {
      setStudioError(err ? errorMsg(err) : msg('Không chạy được mẫu truy vấn.'))
    }
  }, [onRunTemplate])

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape' && onClose) {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
  }, [onClose])

  if (!open) return null

  return (
    <section
      className={`ng-tool-catalog-popover${embedded ? ' is-embedded' : ''}${className ? ` ${className}` : ''}`}
      role={embedded ? 'region' : 'dialog'}
      aria-label={tr('Danh mục công cụ @tools.catalog và Query Studio')}
      data-testid="tool-catalog-popover"
      data-mode={mode}
      onKeyDown={handleKeyDown}
    >
      <style>{TOOL_CATALOG_POPOVER_CSS}</style>

      <header className="ng-tc-head">
        <div className="ng-tc-title-row">
          <Icon name="shield" size={16} />
          <h3 className="ng-tc-title">@tools.catalog</h3>
          <span className="ng-tc-pill" data-tone="info" data-testid="catalog-mode-badge">
            {tr('Chế độ: {mode}', { mode: modeBadgeText(mode) })}
          </span>
          <span
            className="ng-tc-pill"
            data-tone={effectiveSubagentEnabled ? 'read_only' : 'disabled'}
            data-testid="catalog-subagent-badge"
          >
            {effectiveSubagentEnabled ? tr('Subagent: Chỉ đọc (3 tầng)') : tr('Subagent: TẮT (P0-16)')}
          </span>
        </div>

        <div className="ng-tc-head-actions">
          <button
            type="button"
            className="ng-tc-btn ng-tc-btn-primary"
            style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
            onClick={handleInsertCatalog}
          >
            {embedded ? tr('Sao chép @tools.catalog') : tr('Chèn @tools.catalog')}
          </button>
          {onClose && (
            <button
              type="button"
              className="ng-tc-btn"
              aria-label={tr('Đóng danh mục công cụ')}
              onClick={onClose}
            >
              <Icon name="close" size={14} />
            </button>
          )}
        </div>
      </header>

      <div className="ng-tc-tabs">
        <div className="ng-tc-tablist" role="tablist" aria-label={tr('Chuyển chế độ danh mục hoặc Query Studio')}>
          <button
            type="button"
            role="tab"
            className="ng-tc-tab"
            aria-selected={tab === 'catalog'}
            onClick={() => setTab('catalog')}
          >
            {tr('Danh mục công cụ')} ({allEntries.length})
          </button>
          <button
            type="button"
            role="tab"
            className="ng-tc-tab"
            aria-selected={tab === 'studio'}
            onClick={() => setTab('studio')}
          >
            {tr('Query Studio')} ({activeTemplates.length})
          </button>
        </div>

        <div className="ng-tc-counts" aria-label={tr('Thống kê quyền công cụ')}>
          <span>{tr('Chỉ đọc: {count}', { count: counts.readOnly })}</span>
          <span>·</span>
          <span>{tr('Cần duyệt: {count}', { count: counts.writeGated })}</span>
          <span>·</span>
          <span>{tr('Bị tắt: {count}', { count: counts.disabled })}</span>
        </div>
      </div>

      {tab === 'catalog' ? (
        <>
          <div className="ng-tc-filters">
            <input
              type="search"
              className="ng-tc-input ng-tc-search"
              aria-label={tr('Tìm công cụ')}
              placeholder={tr('Tìm công cụ theo tên, mục đích hoặc alias…')}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <select
              className="ng-tc-select"
              aria-label={tr('Lọc theo nhóm công cụ')}
              value={groupFilter}
              onChange={(event) => setGroupFilter(event.target.value as 'all' | ToolCatalogUiGroup)}
            >
              <option value="all">{tr('Tất cả nhóm')}</option>
              {availableGroups.map((grp) => (
                <option key={grp} value={grp}>
                  {groupOptionLabel(grp)}
                </option>
              ))}
            </select>
            <label className="ng-tc-toggle">
              <input
                type="checkbox"
                checked={hideDisabled}
                onChange={(event) => setHideDisabled(event.target.checked)}
              />
              <span>{tr('Ẩn công cụ bị tắt')}</span>
            </label>
          </div>

          <div className="ng-tc-body">
            {filteredEntries.length === 0 ? (
              <p className="ng-tc-purpose">{tr('Không có công cụ nào khớp bộ lọc hiện tại.')}</p>
            ) : (
              <ul className="ng-tc-list" aria-label={tr('Danh sách công cụ')}>
                {filteredEntries.map((entry) => {
                  const permLabel = derivePermissionLabel(entry)
                  const isDisabled = permLabel === 'disabled'
                  const cleanName = sanitizeDisplay(entry.name)
                  const cleanPurpose = sanitizeDisplay(entry.purpose)
                  const safeExample = entry.redacted_example !== undefined && entry.redacted_example !== null
                    ? scrubSecretText(JSON.stringify(entry.redacted_example), 260)
                    : null
                  const activeAliases = isDisabled ? [] : entry.aliases

                  return (
                    <li
                      key={entry.name}
                      className="ng-tc-card"
                      data-testid={`tool-entry-${entry.name}`}
                      data-permission={permLabel}
                    >
                      <div className="ng-tc-card-head">
                        <div className="ng-tc-card-name-group">
                          <code className="ng-tc-code">{cleanName}</code>
                          <span className="ng-tc-pill" data-tone={permLabel}>
                            {permissionBadgeText(permLabel)}
                          </span>
                          <span className="ng-tc-pill">
                            {entry.loaded_in_runtime ? tr('Đã nạp') : tr('Chưa nạp')}
                          </span>
                        </div>

                        {!isDisabled && (
                          <button
                            type="button"
                            className="ng-tc-btn"
                            aria-label={embedded ? tr('Sao chép công cụ {name}', { name: cleanName }) : tr('Chèn công cụ {name}', { name: cleanName })}
                            onClick={() => handleInsertTool(entry)}
                          >
                            {embedded ? tr('Sao chép') : tr('Chèn công cụ')}
                          </button>
                        )}
                      </div>

                      <p className="ng-tc-purpose">{cleanPurpose}</p>

                      <div className="ng-tc-meta">
                        {activeAliases.length > 0 && (
                          <span>
                            {tr('Alias:')}{' '}
                            <code>{activeAliases.map((a) => sanitizeDisplay(a)).join(', ')}</code>
                          </span>
                        )}
                        {entry.parameters_summary && (
                          <span>
                            {tr('Tham số:')} <code>{sanitizeDisplay(entry.parameters_summary)}</code>
                          </span>
                        )}
                        {entry.limits && <span>{sanitizeDisplay(entry.limits)}</span>}
                      </div>

                      {isDisabled && entry.blocked_reason && (
                        <div className="ng-tc-warning" role="note">
                          {sanitizeDisplay(entry.blocked_reason)}
                        </div>
                      )}

                      {!isDisabled && safeExample && (
                        <pre className="ng-tc-example">{safeExample}</pre>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </>
      ) : (
        <div className="ng-tc-body" data-testid="query-studio-mini">
          <div className="ng-tc-studio-section">
            <div className="ng-tc-head">
              <strong>{tr('Trình tạo mẫu truy vấn đọc (READ_ONLY)')}</strong>
              <span className="ng-tc-pill" data-tone="read_only">
                {tr('Chỉ đọc · Tối đa {max} bước', { max: MAX_STUDIO_STEPS })}
              </span>
            </div>

            <div className="ng-tc-filters">
              <input
                type="text"
                className="ng-tc-input ng-tc-search"
                aria-label={tr('Tên mẫu truy vấn')}
                placeholder={tr('Ví dụ: Truy vết caller AuthService')}
                value={templateName}
                maxLength={80}
                onChange={(event) => {
                  setStudioError(null)
                  setTemplateName(event.target.value)
                }}
              />
              <input
                type="text"
                className="ng-tc-input ng-tc-search"
                aria-label={tr('Mô tả ngắn mẫu truy vấn')}
                placeholder={tr('Mô tả ngắn (tuỳ chọn)')}
                value={templateDescription}
                maxLength={240}
                onChange={(event) => setTemplateDescription(event.target.value)}
              />
            </div>

            {studioSteps.map((step) => (
              <div key={step.uid} className="ng-tc-step-row" data-testid={`studio-step-${step.id}`}>
                <input
                  type="text"
                  className="ng-tc-input"
                  aria-label={tr('Mã bước {id}', { id: step.id })}
                  value={step.id}
                  onChange={(event) => updateStudioStep(step.uid, { id: event.target.value })}
                />
                <select
                  className="ng-tc-select"
                  aria-label={tr('Công cụ bước {id}', { id: step.id })}
                  value={step.tool}
                  onChange={(event) =>
                    updateStudioStep(step.uid, { tool: event.target.value as BatchQueryToolName })
                  }
                >
                  {STUDIO_READ_ONLY_TOOLS.map((toolName) => (
                    <option key={toolName} value={toolName}>
                      {toolName}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  className="ng-tc-input"
                  aria-label={tr('Giá trị tham số bước {id}', { id: step.id })}
                  placeholder={`${step.paramKey}...`}
                  value={step.paramValue}
                  onChange={(event) => updateStudioStep(step.uid, { paramValue: event.target.value })}
                />
                <button
                  type="button"
                  className="ng-tc-btn ng-tc-btn-danger"
                  disabled={studioSteps.length <= 1}
                  aria-label={tr('Xoá bước {id}', { id: step.id })}
                  onClick={() => removeStudioStep(step.uid)}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            ))}

            {studioError && (
              <p role="alert" className="ng-tc-alert">
                {msgText(studioError)}
              </p>
            )}

            <div className="ng-tc-head-actions">
              <button
                type="button"
                className="ng-tc-btn"
                disabled={studioSteps.length >= MAX_STUDIO_STEPS}
                onClick={addStudioStep}
              >
                <Icon name="plus" size={13} />
                {tr('Thêm bước đọc')}
              </button>
              <button
                type="button"
                className="ng-tc-btn ng-tc-btn-primary"
                onClick={() => { void handleSaveTemplate() }}
              >
                <Icon name="save" size={13} />
                {tr('Lưu mẫu')}
              </button>
              {compiledStudio.ok && (
                <button
                  type="button"
                  className="ng-tc-btn"
                  onClick={() =>
                    onInsert(`@tools.catalog ${JSON.stringify({ steps: compiledStudio.steps })}`)
                  }
                >
                  {tr('Chèn truy vấn hiện tại')}
                </button>
              )}
            </div>

            {compiledStudio.ok && (
              <pre className="ng-tc-example" aria-label={tr('Xem trước mẫu truy vấn')}>
                {JSON.stringify({ steps: compiledStudio.steps }, null, 2)}
              </pre>
            )}
          </div>

          <div className="ng-tc-studio-section" aria-labelledby={`${uid}-saved-heading`}>
            <strong id={`${uid}-saved-heading`}>
              {tr('Mẫu truy vấn đã lưu cục bộ')} ({activeTemplates.length})
            </strong>
            {activeTemplates.length === 0 ? (
              <p className="ng-tc-purpose">
                {tr('Chưa có mẫu truy vấn nào được lưu. Tạo mẫu đọc ở trên rồi bấm Lưu mẫu.')}
              </p>
            ) : (
              <ul className="ng-tc-list" aria-label={tr('Danh sách mẫu đã lưu')}>
                {activeTemplates.map((tpl) => (
                  <li key={tpl.id} className="ng-tc-card" data-testid={`saved-template-${tpl.id}`}>
                    <div className="ng-tc-card-head">
                      <div className="ng-tc-card-name-group">
                        <strong>{sanitizeDisplay(tpl.name)}</strong>
                        <span className="ng-tc-pill" data-tone="read_only">
                          {tr('{count} bước đọc', { count: tpl.steps.length })}
                        </span>
                      </div>
                      <div className="ng-tc-head-actions">
                        <button
                          type="button"
                          className="ng-tc-btn"
                          onClick={() => handleLoadTemplate(tpl)}
                        >
                          {tr('Nạp mẫu')}
                        </button>
                        <button
                          type="button"
                          className="ng-tc-btn ng-tc-btn-primary"
                          onClick={() => handleInsertTemplate(tpl)}
                        >
                          {tr('Chèn vào composer')}
                        </button>
                        {onRunTemplate && (
                          <button
                            type="button"
                            className="ng-tc-btn"
                            onClick={() => { void handleRunTemplate(tpl) }}
                          >
                            {tr('Chạy thử')}
                          </button>
                        )}
                        <button
                          type="button"
                          className="ng-tc-btn ng-tc-btn-danger"
                          aria-label={tr('Xoá mẫu {name}', { name: sanitizeDisplay(tpl.name) })}
                          onClick={() => { void handleDeleteTemplate(tpl.id) }}
                        >
                          {tr('Xoá')}
                        </button>
                      </div>
                    </div>
                    {tpl.description && (
                      <p className="ng-tc-purpose">{sanitizeDisplay(tpl.description)}</p>
                    )}
                    <div className="ng-tc-meta">
                      <span>{tpl.steps.map((s) => `${s.id}:${s.tool}`).join(' → ')}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
