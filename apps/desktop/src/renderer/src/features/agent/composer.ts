import type { AgentContextItem, AgentContextItemM5Extension, DeliveryQueueKind, DeliveryQueueStatus } from '@nexgraph/contracts/agent-types'
import { tr } from '../../i18n/strings'

export type CompletionToken = { kind: 'command' | 'mention'; start: number; end: number; query: string }

/** Chỉ mở gợi ý ở đầu một từ; đường dẫn tuyệt đối không phải lệnh. */
export function completionToken(text: string, cursor: number): CompletionToken | null {
  if (cursor < 0 || cursor > text.length) return null
  let start = cursor
  while (start > 0 && !/[\s([{>]/.test(text[start - 1])) start--
  const marker = text[start]
  if (marker !== '/' && marker !== '@') return null
  const kind = marker === '/' ? 'command' : 'mention'
  const valid = kind === 'command' ? /[\p{L}\p{N}_.:-]/u : /[^\s@`]/u
  const query = text.slice(start + 1, cursor)
  if (![...query].every((character) => valid.test(character))) return null
  let end = cursor
  while (end < text.length && valid.test(text[end])) end++
  if (kind === 'command' && text[end] === '/') return null
  return { kind, start, end, query }
}

export function filterSlashCommands<T extends { name: string }>(commands: readonly T[], query: string): T[] {
  const needle = query.toLowerCase()
  const prefix: T[] = []
  const rest: T[] = []
  for (const command of commands) {
    const name = command.name.toLowerCase()
    if (name.startsWith(needle)) prefix.push(command)
    else if (name.includes(needle)) rest.push(command)
  }
  return [...prefix, ...rest]
}

export function imageError(file: Pick<File, 'name' | 'type' | 'size'>): string | null {
  if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type)) return tr('{name}: chỉ hỗ trợ ảnh PNG, JPG, GIF hoặc WebP.', { name: file.name })
  if (file.size === 0) return tr('{name}: tệp ảnh rỗng.', { name: file.name })
  if (file.size > 24 * 1024 * 1024) return tr('{name}: ảnh lớn hơn 24 MB.', { name: file.name })
  return null
}

export function removeQueued<T extends { id: number }>(queue: readonly T[], id: number): T[] {
  return queue.filter((item) => item.id !== id)
}

export function replaceQueued<T extends { id: number }>(queue: readonly T[], id: number, replacement: T): T[] {
  return queue.map((item) => item.id === id ? replacement : item)
}

export function takeQueued<T extends { id: number }>(queue: readonly T[], editing?: number | null): { item: T; queue: T[] } | null {
  const index = queue.findIndex((item) => item.id !== editing)
  return index < 0 ? null : { item: queue[index], queue: [...queue.slice(0, index), ...queue.slice(index + 1)] }
}

export type QueuedDeliveryMeta = {
  deliveryKind?: DeliveryQueueKind
  deliveryStatus?: DeliveryQueueStatus
  autoRetryAllowed?: false
  ackUncertain?: boolean
}

export function resolveDeliveryKind(requested: DeliveryQueueKind, steerSupported: boolean): DeliveryQueueKind {
  return requested === 'steer' && !steerSupported ? 'queue_next' : requested
}

export function canAutoReplayDelivery(item: QueuedDeliveryMeta): boolean {
  if (item.autoRetryAllowed === false || item.ackUncertain === true) return false
  if (item.deliveryStatus === 'unknown_ack' || item.deliveryStatus === 'sending' || item.deliveryStatus === 'acknowledged') {
    return false
  }
  return false
}

export function reorderQueued<T extends { id: number }>(
  queue: readonly T[],
  id: number,
  target: 'up' | 'down' | number
): T[] {
  const from = queue.findIndex((item) => item.id === id)
  if (from < 0) return [...queue]
  const to = target === 'up'
    ? Math.max(0, from - 1)
    : target === 'down'
      ? Math.min(queue.length - 1, from + 1)
      : Math.max(0, Math.min(queue.length - 1, Math.floor(target)))
  if (from === to) return [...queue]
  const next = [...queue]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

export function withdrawQueued<T extends { id: number } & QueuedDeliveryMeta>(
  queue: readonly T[],
  id: number
): { item: T; queue: T[] } | null {
  const index = queue.findIndex((entry) => entry.id === id)
  if (index < 0) return null
  const target = queue[index]
  if (
    target.deliveryStatus === 'sending'
    || target.deliveryStatus === 'acknowledged'
    || target.deliveryStatus === 'unknown_ack'
  ) {
    return null
  }
  return {
    item: target,
    queue: [...queue.slice(0, index), ...queue.slice(index + 1)]
  }
}

export function markQueueUnknownAck<T extends { id: number } & QueuedDeliveryMeta>(
  queue: readonly T[],
  id: number
): T[] {
  return queue.map((item) =>
    item.id === id
      ? { ...item, deliveryStatus: 'unknown_ack' as const, ackUncertain: true, autoRetryAllowed: false as const }
      : item
  )
}

export function filterEligibleQueued<T extends { id: number; sessionId?: string | null } & QueuedDeliveryMeta>(
  queue: readonly T[],
  sessionId: string | null,
  opts: { includeSideQuestions?: boolean } = {}
): T[] {
  return queue.filter((item) => {
    if (item.sessionId !== sessionId) return false
    if (item.ackUncertain === true) return false
    if (
      item.deliveryStatus === 'unknown_ack'
      || item.deliveryStatus === 'sending'
      || item.deliveryStatus === 'composing'
      || item.deliveryStatus === 'cancelled'
      || item.deliveryStatus === 'acknowledged'
    ) {
      return false
    }
    if (!opts.includeSideQuestions && item.deliveryKind === 'side_question') return false
    return true
  })
}

export interface M5MentionOption {
  name: 'debug.snapshot' | 'session.form' | 'tasks.status' | 'composer.draft'
  kind: 'debug_snapshot' | 'session_form' | 'tasks_status' | 'composer_draft'
  detail: string
}

export function m5SpecialMentions(): M5MentionOption[] {
  return [
    { name: 'debug.snapshot', kind: 'debug_snapshot', detail: tr('Lát cắt biến khung dừng gỡ lỗi hiện tại (0 evaluate)') },
    { name: 'session.form', kind: 'session_form', detail: tr('Phiếu hỏi cấu trúc hiện tại của phiên (chỉ đọc)') },
    { name: 'tasks.status', kind: 'tasks_status', detail: tr('Trạng thái cây tác vụ nền chỉ đọc (subagent tắt)') },
    { name: 'composer.draft', kind: 'composer_draft', detail: tr('Bản nháp giọng nói cục bộ (không tự gửi)') }
  ]
}

export function buildM5MentionItem(kind: M5MentionOption['kind']): AgentContextItem {
  if (kind === 'debug_snapshot') {
    return { kind: 'view', viewId: 'debug-snapshot', title: '@debug.snapshot', summary: '' }
  }
  if (kind === 'session_form') {
    return { kind: 'session_form', label: '@session.form' } as unknown as AgentContextItem
  }
  if (kind === 'tasks_status') {
    return { kind: 'tasks_status', label: '@tasks.status' } as unknown as AgentContextItem
  }
  return { kind: 'composer_draft', label: '@composer.draft' } as unknown as AgentContextItem
}

const M5_DIRECTIVE_RE = /(^|[\s(])@(debug\.snapshot|session\.form|tasks\.status|composer\.draft)(?=$|[\s.,;:!?)\]])/g

export function extractM5DirectiveMentions(
  rawText: string,
  existingAttachments: readonly AgentContextItem[] = []
): { cleanedText: string; addedItems: AgentContextItem[] } {
  if (!rawText || !rawText.includes('@')) {
    return { cleanedText: rawText, addedItems: [] }
  }
  const codeSpans: Array<{ start: number; end: number }> = []
  const fenceRe = /```[\s\S]*?```|`[^`\n]+`/g
  let spanMatch: RegExpExecArray | null
  while ((spanMatch = fenceRe.exec(rawText)) !== null) {
    codeSpans.push({ start: spanMatch.index, end: spanMatch.index + spanMatch[0].length })
  }
  const inCodeSpan = (idx: number) => codeSpans.some((s) => idx >= s.start && idx < s.end)

  const found: M5MentionOption['name'][] = []
  const ranges: Array<{ start: number; end: number }> = []
  M5_DIRECTIVE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = M5_DIRECTIVE_RE.exec(rawText)) !== null) {
    const start = match.index + match[1].length
    const end = start + 1 + match[2].length
    if (inCodeSpan(start)) continue
    found.push(match[2] as M5MentionOption['name'])
    ranges.push({ start, end })
  }
  if (found.length === 0) return { cleanedText: rawText, addedItems: [] }

  let cleaned = ''
  let cursor = 0
  for (const r of ranges) {
    cleaned += rawText.slice(cursor, r.start)
    cursor = r.end
  }
  cleaned += rawText.slice(cursor)
  cleaned = cleaned.replace(/[ \t]{2,}/g, ' ').replace(/^ +| +$/gm, '').trim()

  const addedItems: AgentContextItem[] = []
  const sameKind = (cand: AgentContextItem) => {
    const ck = (cand as AgentContextItem | AgentContextItemM5Extension).kind
    if (cand.kind === 'view' && cand.viewId === 'debug-snapshot') {
      return existingAttachments.some((x) => x.kind === 'view' && x.viewId === 'debug-snapshot')
        || addedItems.some((x) => x.kind === 'view' && x.viewId === 'debug-snapshot')
    }
    return existingAttachments.some((x) => (x as AgentContextItem | AgentContextItemM5Extension).kind === ck)
      || addedItems.some((x) => (x as AgentContextItem | AgentContextItemM5Extension).kind === ck)
  }
  for (const name of found) {
    const kind: M5MentionOption['kind'] =
      name === 'debug.snapshot' ? 'debug_snapshot'
        : name === 'session.form' ? 'session_form'
          : name === 'tasks.status' ? 'tasks_status'
            : 'composer_draft'
    const item = buildM5MentionItem(kind)
    if (!sameKind(item)) addedItems.push(item)
  }
  return { cleanedText: cleaned, addedItems }
}

export function appendVoiceDraft(currentText: string, transcript: string): string {
  const clean = transcript.trim()
  if (!clean) return currentText
  const existing = currentText.trimEnd()
  return existing ? `${existing} ${clean}` : clean
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}
