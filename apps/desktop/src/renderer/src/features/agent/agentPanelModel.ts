import {
  type AgentContextItem,
  type AgentMode,
  type AiConsentTarget,
  type ApprovalRequest,
  type ContextPreviewKind,
  consentTargetForSettings,
  type FileApprovalRequest,
  type VerifiedClaim
} from '@nexgraph/contracts/agent-types'
import type { PinDiagramResult } from '@nexgraph/contracts/graph-pages'
import type { AiSettings, Citation, GraphEdge, GraphNode } from '@nexgraph/contracts/graph-types'
import { escapeDisplayIdentifier } from '@nexgraph/contracts/text-sanitize'
import { tr, viSource } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { type Message, msg } from '../../shared/lib/messages'
import type { FlowHighlightPage } from './highlightFlow'
import type { AgentInspection } from './useAgentWorkbench'

export type AgentAskRequest = {
  text: string
  nonce: number
  mode?: AgentMode
  context?: AgentContextItem
  contexts?: AgentContextItem[]
}

export type AgentPreviewRequest = {
  handleId?: string
  kind: ContextPreviewKind
  file: string
  title: string
  line?: number
  lineEnd?: number
  text?: string
  before?: string
  after?: string
  imageUrl?: string
  pinnedSentences?: string[]
}

export interface AgentPanelProps {
  id?: string
  projectId: string
  projectName?: string
  hidden?: boolean
  activeFile?: FileContext
  getEditorContext?: () => AgentContextItem | null
  graphContext?: AgentContextItem
  beforePrompt?: () => Promise<void>
  onInspect?: (inspection: AgentInspection) => void
  onCloseInspect?: (id: string) => void
  onPreview?: (request: AgentPreviewRequest) => void
  onClose?: () => void
  onConnectOpenCode?: () => void
  onOpenCode: (file: string, line: number, lineEnd?: number) => void
  onHighlight: (
    nodes: GraphNode[],
    edges: GraphEdge[],
    notice: string | null,
    meta?: { pages?: FlowHighlightPage[]; pageIndex?: number; totalIds?: number; highlightToken?: string }
  ) => void
  onOpenSettings: () => void
  /** Khung đang nằm bên nào; có thì menu ⋯ hiện mục chuyển sang bên kia. */
  dock?: 'left' | 'right'
  onToggleDock?: () => void
  /** J10: khung đang gắn ở thanh bên hay mở rộng vào vùng giữa. */
  placement?: 'dock' | 'center'
  onTogglePlacement?: () => void
  /** NG-ACT-1 / PR-4: câu hỏi điền sẵn từ "Hỏi Nex" / Advisor (kèm chế độ và ngữ cảnh tùy chọn). Không tự gửi. */
  ask?: AgentAskRequest | null
  /** M0: gọi sau khi người dùng ghim sơ đồ Mermaid từ câu trả lời của Nex vào thẻ Sơ đồ. */
  onDiagramPinned?: (result: PinDiagramResult) => void
  /** G018: mở thẻ Học › Điều tra sau khi tạo câu hỏi điều tra từ nhận định. */
  onOpenStudyInvestigation?: () => void
  /** GUI-06: trì hoãn gọi IPC khởi động sidecar AI cho tới khi người dùng tương tác với khung AI. */
  lazy?: boolean
}

export type AgentViewMode = 'chat' | 'history' | 'settings'
export type FileContext = { file: string; line: number; lineEnd?: number }
export type AgentMsg =
  | { id: number | string; role: 'user'; content: string; context?: FileContext }
  | { id: number | string; role: 'assistant'; content: string; citations: Citation[]; tools: string[]; claims?: VerifiedClaim[]; error?: boolean; code?: string }
export type ImageAttachment = { id: number; name: string; mimeType: string; dataUrl: string; objectUrl?: string }

export function disposeImageAttachments(images: readonly ImageAttachment[]): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return
  for (const img of images) {
    if (img.objectUrl?.startsWith('blob:')) {
      try { URL.revokeObjectURL(img.objectUrl) } catch { /* bỏ qua lỗi môi trường test */ }
    }
    if (img.dataUrl?.startsWith('blob:')) {
      try { URL.revokeObjectURL(img.dataUrl) } catch { /* bỏ qua lỗi môi trường test */ }
    }
  }
}
export type ComposerDraft = { text: string; context?: FileContext; attachments: AgentContextItem[]; images: ImageAttachment[] }
export type QueuedPrompt = ComposerDraft & { id: number; target: AiConsentTarget; model: string; sessionId: string | null }

export const NO_CITATIONS: Citation[] = []

export function slashCommands() {
  return [
    { name: 'new', detail: tr('Tạo phiên mới') },
    { name: 'model', detail: tr('Chọn model') },
    { name: 'resume', detail: tr('Mở lịch sử trò chuyện') },
    { name: 'clear', detail: tr('Bắt đầu phiên mới') },
    { name: 'stop', detail: tr('Dừng trợ lý') },
    { name: 'login', detail: tr('Kết nối AI') },
    { name: 'settings', detail: tr('Mở cài đặt') },
    { name: 'files', detail: tr('Mở cây tệp') },
    { name: 'terminal', detail: tr('Mở terminal') },
    { name: 'diff', detail: tr('Mở thay đổi') },
    { name: 'saved', detail: tr('Tin nhắn đã lưu') }
  ]
}

export interface MentionCommandItem {
  name:
    | 'study.trail'
    | 'investigation'
    | 'playbook.preview'
    | 'tools.policy'
    | 'diagram.validate'
    | 'runtime.capabilities'
    | 'session.usage'
    | 'context.compaction'
    | 'session.delivery'
    | 'session.branch_preview'
    | 'diagram.plan'
    | 'diagram.review'
    | 'export.preview'
  kind:
    | 'study_trail'
    | 'investigation'
    | 'playbook_preview'
    | 'tools_policy'
    | 'diagram_validate'
    | 'runtime_capabilities'
    | 'session_usage'
    | 'context_compaction'
    | 'session_delivery'
    | 'branch_preview'
    | 'diagram_plan'
    | 'diagram_review'
    | 'export_preview'
  detail: string
}

export function specialMentions(): MentionCommandItem[] {
  return [
    { name: 'study.trail', kind: 'study_trail', detail: tr('Lộ trình học đã lưu của dự án') },
    { name: 'investigation', kind: 'investigation', detail: tr('Sổ điều tra đã chia sẻ của dự án') },
    { name: 'playbook.preview', kind: 'playbook_preview', detail: tr('Xem trước playbook chỉ đọc & phân giải symbol') },
    { name: 'tools.policy', kind: 'tools_policy', detail: tr('Chính sách công cụ & phạm vi truy cập hiện tại') },
    { name: 'diagram.validate', kind: 'diagram_validate', detail: tr('Kiểm tra cú pháp sơ đồ Mermaid') },
    { name: 'runtime.capabilities', kind: 'runtime_capabilities', detail: tr('Bảng năng lực runtime OpenCode & quyền công cụ') },
    { name: 'session.usage', kind: 'session_usage', detail: tr('Chi tiết token & chi phí của phiên hiện tại') },
    { name: 'context.compaction', kind: 'context_compaction', detail: tr('Xem trước nén ngữ cảnh sao chép an toàn') },
    { name: 'session.delivery', kind: 'session_delivery', detail: tr('Trạng thái hàng đợi điều phối yêu cầu của phiên') },
    { name: 'session.branch_preview', kind: 'branch_preview', detail: tr('Xem trước rẽ nhánh & tua lại hội thoại') },
    { name: 'diagram.plan', kind: 'diagram_plan', detail: tr('Lập kế hoạch chọn loại sơ đồ kiến trúc/luồng') },
    { name: 'diagram.review', kind: 'diagram_review', detail: tr('Kiểm duyệt chất lượng sơ đồ 4 nhóm (I04)') },
    { name: 'export.preview', kind: 'export_preview', detail: tr('Xem trước manifest xuất bản ngoại tuyến (I05)') }
  ]
}

export function filterSpecialMentions(mentions: readonly MentionCommandItem[], query: string): MentionCommandItem[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...mentions]
  return mentions.filter((item) => item.name.toLowerCase().startsWith(needle))
}

const DIRECTIVE_MENTION_RE = /(^|[\s(])@(runtime\.capabilities|session\.usage|context\.compaction|session\.delivery|session\.branch_preview|diagram\.plan|diagram\.review|export\.preview|tools\.policy|study\.trail|diagram\.validate|investigation|playbook\.preview)(?=$|[\s.,;:!?)\]])/g

/**
 * Tách các directive `@<tên>` người dùng gõ trực tiếp trong ô chat (ngoài block code)
 * thành `AgentContextItem` chuẩn khi bấm Gửi mà không cần chọn qua menu autocomplete.
 */
export function extractDirectiveMentions(
  rawText: string,
  existingAttachments: readonly AgentContextItem[] = []
): { cleanedText: string; addedItems: AgentContextItem[] } {
  if (!rawText || !rawText.includes('@')) {
    return { cleanedText: rawText, addedItems: [] }
  }

  // Không đụng vào đoạn nằm trong ```...``` (ví dụ khối Mermaid cho @diagram.validate).
  const codeSpans: Array<{ start: number; end: number }> = []
  const fenceRe = /```[\s\S]*?```|`[^`\n]+`/g
  let spanMatch: RegExpExecArray | null
  while ((spanMatch = fenceRe.exec(rawText)) !== null) {
    codeSpans.push({ start: spanMatch.index, end: spanMatch.index + spanMatch[0].length })
  }
  const inCodeSpan = (idx: number) => codeSpans.some((s) => idx >= s.start && idx < s.end)

  const foundNames: MentionCommandItem['name'][] = []
  const removeRanges: Array<{ start: number; end: number }> = []
  DIRECTIVE_MENTION_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = DIRECTIVE_MENTION_RE.exec(rawText)) !== null) {
    const tokenStart = match.index + match[1].length
    const tokenEnd = tokenStart + 1 + match[2].length
    if (inCodeSpan(tokenStart)) continue
    foundNames.push(match[2] as MentionCommandItem['name'])
    removeRanges.push({ start: tokenStart, end: tokenEnd })
  }

  if (foundNames.length === 0) {
    return { cleanedText: rawText, addedItems: [] }
  }

  let cleaned = ''
  let cursor = 0
  for (const range of removeRanges) {
    cleaned += rawText.slice(cursor, range.start)
    cursor = range.end
  }
  cleaned += rawText.slice(cursor)
  cleaned = cleaned
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^ +| +$/gm, '')
    .trim()

  const firstDiagram = extractMermaidDiagrams(cleaned)[0]
  const addedItems: AgentContextItem[] = []
  const hasSameAttachment = (candidate: AgentContextItem) =>
    existingAttachments.some((item) => item.kind === candidate.kind && contextLabel(item) === contextLabel(candidate))
    || addedItems.some((item) => item.kind === candidate.kind && contextLabel(item) === contextLabel(candidate))

  for (const name of foundNames) {
    let item: AgentContextItem
    switch (name) {
      case 'runtime.capabilities':
        item = { kind: 'runtime_capabilities', label: '@runtime.capabilities' }
        break
      case 'session.usage':
        item = { kind: 'session_usage', label: '@session.usage' }
        break
      case 'context.compaction':
        item = { kind: 'context_compaction', label: '@context.compaction' }
        break
      case 'session.delivery':
        item = { kind: 'session_delivery', label: '@session.delivery' }
        break
      case 'session.branch_preview':
        item = { kind: 'branch_preview', label: '@session.branch_preview' }
        break
      case 'diagram.plan':
        item = { kind: 'diagram_plan', intent: cleaned || 'Lập kế hoạch sơ đồ kiến trúc và luồng chính', title: '@diagram.plan' }
        break
      case 'diagram.review':
        item = { kind: 'diagram_review', title: '@diagram.review' }
        break
      case 'export.preview':
        item = { kind: 'export_preview', title: '@export.preview' }
        break
      case 'tools.policy':
        item = { kind: 'tools_policy' }
        break
      case 'study.trail':
        item = { kind: 'study_trail', label: '@study.trail' }
        break
      case 'diagram.validate':
        item = {
          kind: 'diagram_validate',
          source: firstDiagram ? firstDiagram.mermaid : '',
          title: firstDiagram ? firstDiagram.title : '@diagram.validate'
        }
        break
      case 'investigation':
        item = { kind: 'investigation', label: '@investigation' }
        break
      case 'playbook.preview':
        item = { kind: 'playbook_preview', playbookKind: 'architecture', label: '@playbook.preview:architecture' }
        break
    }
    if (!hasSameAttachment(item)) addedItems.push(item)
  }

  return { cleanedText: cleaned, addedItems }
}

/** Câu hỏi của lượt mà câu trả lời thứ `i` thuộc về. */
export function questionBefore(msgs: AgentMsg[], i: number): string {
  for (let j = i - 1; j >= 0; j--) if (msgs[j].role === 'user') return msgs[j].content
  return ''
}

export function fileReference(context: FileContext): string {
  const { file, line, lineEnd } = context
  if (lineEnd && lineEnd > line) return `${file}:${line}-${lineEnd}`
  return line > 1 ? `${file}:${line}` : file
}

export function targetOf(settings: AiSettings): AiConsentTarget | null {
  return consentTargetForSettings(settings)
}

export function connectionLabel(settings: AiSettings | null): string {
  const runtime = settings?.runtime === 'nex' ? 'Nex · ' : ''
  return runtime + (settings?.freeTier ? tr('OpenCode · Miễn phí')
    : settings?.provider === 'opencode' ? 'OpenCode Console'
    : settings?.provider === 'opencode-go' ? 'OpenCode Go'
    : settings?.provider === 'google' ? 'Gemini · API key'
    : settings?.provider === 'ollama-local' || settings?.provider === 'ollama' ? tr('Ollama · Trên máy')
    : settings?.provider === 'openai' ? 'ChatGPT / OpenAI'
    : settings?.provider === 'openai-codex' ? 'Codex · ChatGPT'
    : settings?.provider === 'anthropic' ? 'Claude · API key'
    : settings?.provider === 'openrouter' ? 'OpenRouter · API key'
    : settings?.provider ?? tr('Chưa có kết nối'))
}

export function errorCode(e: unknown): string {
  return e && typeof e === 'object' && 'code' in e ? String(e.code) : ''
}

export function errorMessage(e: unknown): Message {
  // Mã cũ có câu riêng trong `chat.errors`; mã mới (conflict, bad_param, …) dịch câu Việt của main qua `errorMsg`
  // để không lọt tiếng Việt khi giao diện English (review #47 Minor 6). Khoá VI giữ trong `Msg`, dịch lúc render (I1).
  const key = viSource.chat.errors[errorCode(e)]
  return key ? msg(key) : errorMsg(e)
}

export function isFileApproval(value: unknown): value is FileApprovalRequest {
  if (!value || typeof value !== 'object') return false
  const request = value as Partial<FileApprovalRequest>
  return (request.tool === 'edit' || request.tool === 'write')
    && typeof request.id === 'string' && request.id.trim() !== ''
    && typeof request.path === 'string' && request.path.trim() !== ''
    && typeof request.before === 'string' && typeof request.after === 'string'
}

export function isApproval(value: unknown): value is ApprovalRequest {
  if (isFileApproval(value)) return true
  const web = value as Partial<Extract<ApprovalRequest, { tool: 'webfetch' | 'websearch' }>> | null
  if (web && (web.tool === 'webfetch' || web.tool === 'websearch')) {
    return typeof web.id === 'string' && !!web.id && typeof web.target === 'string' && web.target.trim() !== ''
  }
  const request = value as Partial<Extract<ApprovalRequest, { tool: 'command' }>> | null
  return !!request && request.tool === 'command' && typeof request.id === 'string' && !!request.id
    && typeof request.executable === 'string' && Array.isArray(request.args) && request.args.every((arg) => typeof arg === 'string')
    && typeof request.cwd === 'string' && Number.isFinite(request.timeoutMs)
}

export const VIEW_ENTITY_PREVIEW_MAX = 20

export function hasOversizedUnconfirmedView(items: readonly AgentContextItem[]): boolean {
  return items.some(
    (item) => item.kind === 'view' && Array.isArray(item.entityIds) && item.entityIds.length > VIEW_ENTITY_PREVIEW_MAX && item.summaryConfirmed !== true
  )
}

export function resetViewSummaryConfirmed(items: readonly AgentContextItem[]): AgentContextItem[] {
  return items.map((item) => {
    if (item.kind !== 'view' || item.summaryConfirmed === undefined) return item
    const { summaryConfirmed: _ignored, ...rest } = item
    return rest
  })
}

export const contextLabel = (item: AgentContextItem): string => {
  if (item.kind === 'file') {
    return escapeDisplayIdentifier(`${item.file}${item.start ? `:${item.start}${item.end && item.end !== item.start ? `-${item.end}` : ''}` : ''}${item.dirty ? ` · ${tr('bản nháp')}` : ''}`)
  }
  if (item.kind === 'view') return escapeDisplayIdentifier(item.title)
  if (item.kind === 'tools_policy') return '@tools.policy'
  if (item.kind === 'approval_preview') return '@approval.preview'
  if (item.kind === 'diagram_validate') return escapeDisplayIdentifier(item.title ?? '@diagram.validate')
  if (item.kind === 'runtime_capabilities') return escapeDisplayIdentifier(item.label ?? '@runtime.capabilities')
  if (item.kind === 'session_usage') return escapeDisplayIdentifier(item.label ?? '@session.usage')
  if (item.kind === 'context_compaction') return escapeDisplayIdentifier(item.label ?? '@context.compaction')
  if (item.kind === 'session_delivery') return escapeDisplayIdentifier(item.label ?? '@session.delivery')
  if (item.kind === 'branch_preview') return escapeDisplayIdentifier(item.label ?? '@session.branch_preview')
  if (item.kind === 'diagram_plan') return escapeDisplayIdentifier(item.title ?? '@diagram.plan')
  if (item.kind === 'diagram_review') return escapeDisplayIdentifier(item.title ?? '@diagram.review')
  if (item.kind === 'export_preview') return escapeDisplayIdentifier(item.title ?? '@export.preview')
  if (item.kind === 'study_trail') return escapeDisplayIdentifier(item.label ?? (item.trailId ? `@study.trail:${item.trailId}` : '@study.trail'))
  if (item.kind === 'investigation') return escapeDisplayIdentifier(item.label ?? (item.investigationId ? `@investigation:${item.investigationId}` : '@investigation'))
  if (item.kind === 'playbook_preview') return escapeDisplayIdentifier(item.label ?? (item.playbookKind ? `@playbook.preview:${item.playbookKind}` : '@playbook.preview'))
  if (item.label) return escapeDisplayIdentifier(item.label)
  if (item.kind === 'node') return escapeDisplayIdentifier(item.nodeId)
  if (item.kind === 'flow') return tr('Luồng {id}', { id: item.flowId })
  if (item.kind === 'database') return escapeDisplayIdentifier(item.tableId.replace(/^db:/, ''))
  if (item.kind === 'advisor') return tr('Gợi ý {id}', { id: item.suggestionId })
  return escapeDisplayIdentifier(item.blockId)
}

export interface MermaidBlockInfo {
  index: number
  title: string
  mermaid: string
}

const MERMAID_FENCE_RE = /```mermaid[ \t]*\r?\n([\s\S]*?)```/gi

/** Trích xuất các khối ```mermaid``` hợp lệ từ câu trả lời của trợ lý Nex để ghim vào thẻ Sơ đồ. */
export function extractMermaidDiagrams(text: string): MermaidBlockInfo[] {
  if (!text) return []
  const blocks: MermaidBlockInfo[] = []
  let match: RegExpExecArray | null
  MERMAID_FENCE_RE.lastIndex = 0
  while ((match = MERMAID_FENCE_RE.exec(text)) !== null) {
    const mermaid = match[1].trim()
    if (!mermaid) continue
    const before = text.slice(0, match.index).trimEnd()
    const prevLine = before.split(/\r?\n/).pop()?.trim() ?? ''
    const headingMatch = prevLine.match(/^#{1,6}\s+(.+)$/) ?? prevLine.match(/^\*\*(.+?)\*\*[:：]?$/)
    const titleDirective = mermaid.match(/^(?:title|accTitle)\s*[: ]\s*(.+)$/im)
    const rawTitle = (headingMatch?.[1] ?? titleDirective?.[1] ?? '').trim().slice(0, 80)
    const index = blocks.length
    blocks.push({
      index,
      title: rawTitle || (index === 0 ? 'Sơ đồ Nex' : `Sơ đồ Nex ${index + 1}`),
      mermaid
    })
  }
  if (blocks.length > 1) {
    const used = new Map<string, number>()
    for (const block of blocks) {
      const count = (used.get(block.title) ?? 0) + 1
      used.set(block.title, count)
      if (count > 1) block.title = `${block.title} (${count})`
    }
  }
  return blocks
}

export function readImageFiles(files: File[], nextId: () => number): Promise<ImageAttachment[]> {
  return Promise.all(files.map((file) => new Promise<ImageAttachment>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string'
      ? resolve({ id: nextId(), name: file.name || tr('Ảnh'), mimeType: file.type, dataUrl: reader.result })
      : reject(new Error(tr('Không đọc được ảnh.')))
    reader.onerror = () => reject(new Error(tr('Không đọc được {name}.', { name: file.name })))
    reader.onabort = () => reject(new Error(tr('Đã hủy đọc {name}.', { name: file.name })))
    reader.readAsDataURL(file)
  })))
}

export type ActiveTurn = {
  id: number
  q: string
  context?: FileContext
  attachments: AgentContextItem[]
  images: ImageAttachment[]
  target: AiConsentTarget
  model: string
  sessionId: string | null
  tools: string[]
  mode: AgentMode
  cancelled?: boolean
  completed?: boolean
}
