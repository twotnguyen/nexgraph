/**
 * Kiểu phiên, sự kiện, mô hình và ngữ cảnh nội bộ của trợ lý AI NexGraph (ADR 0029 — R2a).
 * Không phụ thuộc kiểu của `@earendil-works/pi-coding-agent` hay `@mariozechner/pi-ai`.
 */

export type AgentImageContent = {
  type: 'image'
  mimeType: string
  data: string
}

export type AgentSessionPromptOptions = {
  expandPromptTemplates?: boolean
  images?: AgentImageContent[]
}

export type AgentModel = {
  provider: string
  id: string
  name: string
  baseUrl: string
  api?: string
  reasoning?: boolean
  input: ('text' | 'image')[]
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }
  contextWindow: number
  maxTokens: number
  type?: string
}

export type AgentModelLookup = {
  getModel(provider: string, id: string): AgentModel | undefined
}

export type ContextUsage = {
  tokens: number | null
  contextWindow: number
  percent?: number | null
}

export type AgentMessageUsage = {
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
  cost?: { total?: number }
}

export type AgentMessageContentPart =
  | { type: 'text'; text: string }
  | { type: 'toolCall'; id: string; name: string; arguments?: unknown }
  | { type: 'image'; mimeType: string; data: string }
  | { type: string; [key: string]: unknown }

export type AgentMessage = {
  role: 'user' | 'assistant' | 'toolResult' | (string & {})
  content?: string | AgentMessageContentPart[]
  timestamp?: number
  stopReason?: 'stop' | 'length' | 'toolUse' | 'error' | 'aborted' | (string & {})
  errorMessage?: string
  toolCallId?: string
  isError?: boolean
  usage?: AgentMessageUsage
}

export type AssistantMessage = AgentMessage & {
  role: 'assistant'
}

export type AssistantMessageEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'other'; [key: string]: unknown }

export type ToolExecutionContent = {
  content?: unknown
  details?: unknown
}

export type AgentSessionEvent =
  | { type: 'message_update'; assistantMessageEvent: AssistantMessageEvent }
  | { type: 'tool_execution_start'; toolCallId?: string; toolName: string; args?: unknown }
  | { type: 'tool_execution_update'; toolCallId?: string; toolName: string; partialResult?: ToolExecutionContent }
  | { type: 'tool_execution_end'; toolCallId?: string; toolName: string; isError?: boolean; result?: ToolExecutionContent }
  | { type: 'message_end'; message: AgentMessage }
  | { type: 'turn_end' }
  | { type: 'auto_retry_start'; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
  | { type: 'compaction_start' }
  | { type: 'compaction_end'; result?: { usage?: AgentMessageUsage } }

export interface AgentSession {
  readonly model?: { provider: string; id: string; contextWindow?: number }
  readonly messages: readonly AgentMessage[]
  subscribe(listener: (event: AgentSessionEvent) => void): () => void
  prompt(text: string, options?: AgentSessionPromptOptions): Promise<void>
  abort(): Promise<void>
  dispose(): Promise<void>
  setActiveToolsByName(toolNames: string[]): void | Promise<void>
  getActiveToolNames(): string[]
  setModel(model: Pick<AgentModel, 'provider' | 'id'> & { contextWindow?: number }): Promise<void>
  getContextUsage?(): ContextUsage | undefined
  /** ID phiên OpenCode hiện tại (nếu có) để SessionStore lưu bền vững. */
  getOcId?(): string | null
  /** Tách nhánh phiên tại OpenCode sidecar (POST /api/session/:id/fork). */
  forkOcSession?(beforeMessageId?: string): Promise<string | null>
}
