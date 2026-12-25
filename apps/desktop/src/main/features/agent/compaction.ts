import type {
  AgentTranscriptMessage,
  CompactionPreviewResult,
  CompactionThresholds
} from '@nexgraph/contracts/agent-types'
import { escapeDisplayIdentifier } from '@nexgraph/contracts/text-sanitize'
import ignore from 'ignore'
import { isProtectedRel } from '../../platform/project-fs'
import { evaluateCompactionTrigger, resolveCompactionThresholds } from './context-window'

export type CompactionSourceMessage = AgentTranscriptMessage & {
  sourceRefs?: string[]
  derivedFrom?: string[]
  private?: boolean
}

export type CompactionPrepareInput = {
  sessionId: string
  messages: readonly CompactionSourceMessage[]
  contextWindow?: number
  modelId?: string | null
  thresholds?: Partial<CompactionThresholds> | null
  /** Số tin nhắn gần nhất ưu tiên giữ nguyên sau nén (mặc định 4). */
  keepRecentMessages?: number
  /** Danh sách nguồn/tệp bị thu hồi (`SourcePolicy`), ví dụ nguồn `S` vừa bị bỏ quyền. */
  revokedSources?: readonly string[]
  /** Các mẫu loại trừ `.gitignore` / AI source policy từ Engine. */
  excludePatterns?: readonly string[]
  /** Kiểm tra động quyền từng nguồn/tệp trước khi đưa vào bản nén. */
  isSourceAllowed?: (sourceRef: string) => Promise<boolean> | boolean
  /** Danh sách tệp đã đổi trên đĩa so với lúc tạo neo (cần đánh dấu trong `recheckAnchors`). */
  staleFiles?: readonly string[]
  /** Nếu true (không xác minh được chính sách nguồn), từ chối nén fail-closed. */
  sourcePolicyUnavailable?: boolean
}

export type CompactionCommitPayload = {
  sessionId: string
  preview: CompactionPreviewResult
  retainedMessages: CompactionSourceMessage[]
  summaryText: string
  thresholds: CompactionThresholds
}

export type CompactionExecuteInput = CompactionPrepareInput & {
  signal?: AbortSignal
  confirmed?: boolean
  /** Tóm tắt bổ sung trên bản sao đã lọc (nếu lỗi hoặc bị huỷ sẽ giữ nguyên lịch sử gốc). */
  summarize?: (filteredCopy: CompactionSourceMessage[], draft: CompactionPreviewResult) => Promise<{
    goalSummary?: string
    remainingTasks?: string[]
  }> | {
    goalSummary?: string
    remainingTasks?: string[]
  }
  /** Chỉ được gọi sau khi xác nhận thành công và chưa bị huỷ. */
  commit?: (payload: CompactionCommitPayload) => Promise<void> | void
}

export type CompactionExecuteResult = {
  preview: CompactionPreviewResult
  committed: boolean
  originalIntact: boolean
  thresholds: CompactionThresholds
  triggerMode: 'none' | 'background' | 'sync'
  retainedMessages: CompactionSourceMessage[]
}

const SECRET_RE = /\b(sk-|gsk_|AIza|xoxb-|ghp_)[A-Za-z0-9_-]{6,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\bBearer\s+\S+/gi

function sanitizePublicText(raw: string, limit = 600): string {
  return escapeDisplayIdentifier(raw.replace(SECRET_RE, '***').replace(/\s+/g, ' ').trim()).slice(0, limit)
}

function normalizeSourceRef(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

function extractMessageSourceRefs(msg: CompactionSourceMessage): string[] {
  const refs = new Set<string>()
  for (const r of msg.sourceRefs ?? []) {
    if (typeof r === 'string' && r.trim()) refs.add(normalizeSourceRef(r))
  }
  for (const d of msg.derivedFrom ?? []) {
    if (typeof d === 'string' && d.trim()) refs.add(normalizeSourceRef(d))
  }
  for (const c of msg.citations ?? []) {
    if (typeof c.file === 'string' && c.file.trim()) refs.add(normalizeSourceRef(c.file))
  }
  for (const claim of msg.claims ?? []) {
    for (const c of claim.citations ?? []) {
      if (typeof c.file === 'string' && c.file.trim()) refs.add(normalizeSourceRef(c.file))
    }
  }
  for (const t of msg.tools ?? []) {
    const fileMatch = /"file"\s*:\s*"([^"]+)"/.exec(t.input) ?? /"path"\s*:\s*"([^"]+)"/.exec(t.input)
    if (fileMatch?.[1]) refs.add(normalizeSourceRef(fileMatch[1]))
  }
  return [...refs]
}

function cloneMessage(msg: CompactionSourceMessage): CompactionSourceMessage {
  return {
    ...msg,
    citations: Array.isArray(msg.citations) ? msg.citations.map((c) => ({ ...c })) : [],
    tools: Array.isArray(msg.tools) ? msg.tools.map((t) => ({ ...t })) : [],
    ...(msg.claims ? { claims: msg.claims.map((cl) => ({ ...cl, citations: cl.citations.map((cc) => ({ ...cc })) })) } : {}),
    ...(msg.sourceRefs ? { sourceRefs: [...msg.sourceRefs] } : {}),
    ...(msg.derivedFrom ? { derivedFrom: [...msg.derivedFrom] } : {})
  }
}

function estimateTokensFromMessages(messages: readonly CompactionSourceMessage[]): number {
  let chars = 0
  for (const msg of messages) {
    chars += msg.text.length
    for (const tool of msg.tools ?? []) {
      chars += tool.input.length + tool.output.length
    }
  }
  return Math.ceil(chars / 4)
}

function extractRemainingTasks(messages: readonly CompactionSourceMessage[]): string[] {
  const tasks: string[] = []
  const seen = new Set<string>()
  for (const msg of messages) {
    if (msg.role === 'user' && msg.text.trim()) {
      const clean = sanitizePublicText(msg.text, 180)
      if (clean && !seen.has(clean)) {
        seen.add(clean)
        tasks.push(clean)
      }
    }
    for (const line of msg.text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (/^(?:- \[ \]|TODO:|Còn lại:|Next:)/i.test(trimmed)) {
        const clean = sanitizePublicText(trimmed.replace(/^- \[ \]\s*/, ''), 180)
        if (clean && !seen.has(clean)) {
          seen.add(clean)
          tasks.push(clean)
        }
      }
    }
  }
  return tasks.slice(-5)
}

async function filterTranscriptCopy(input: CompactionPrepareInput): Promise<{
  filteredCopy: CompactionSourceMessage[]
  revokedExcluded: string[]
  sharedAnchors: string[]
  recheckAnchors: string[]
}> {
  const revokedSet = new Set((input.revokedSources ?? []).map(normalizeSourceRef).filter(Boolean))
  const staleSet = new Set((input.staleFiles ?? []).map(normalizeSourceRef).filter(Boolean))
  const excludePatterns = (input.excludePatterns ?? []).filter((p) => typeof p === 'string' && p.trim().length > 0)
  const excludeMatcher = excludePatterns.length > 0
    ? ignore({ ignorecase: process.platform === 'darwin' || process.platform === 'win32' }).add(excludePatterns)
    : null

  const decisionCache = new Map<string, boolean>()
  const checkAllowed = async (ref: string): Promise<boolean> => {
    const clean = normalizeSourceRef(ref)
    if (!clean) return true
    if (decisionCache.has(clean)) return decisionCache.get(clean) as boolean
    let allowed = true
    if (revokedSet.has(clean)) allowed = false
    else {
      for (const revoked of revokedSet) {
        if (clean.startsWith(`${revoked}/`) || clean.endsWith(`/${revoked}`)) {
          allowed = false
          break
        }
      }
    }
    if (allowed && isProtectedRel(clean)) allowed = false
    if (allowed && excludeMatcher) {
      try {
        if (excludeMatcher.ignores(clean)) allowed = false
      } catch {
        allowed = false
      }
    }
    if (allowed && input.isSourceAllowed) {
      try {
        if (!(await input.isSourceAllowed(clean))) allowed = false
      } catch {
        allowed = false
      }
    }
    decisionCache.set(clean, allowed)
    return allowed
  }

  const revokedExcluded = new Set<string>()
  const sharedAnchors = new Set<string>()
  const recheckAnchors = new Set<string>()
  const filteredCopy: CompactionSourceMessage[] = []

  // Sao chép sâu trước khi lọc: lịch sử gốc của caller không bao giờ bị sửa đổi.
  const copy = input.messages.map(cloneMessage)

  for (const msg of copy) {
    if (msg.private === true) {
      for (const ref of extractMessageSourceRefs(msg)) revokedExcluded.add(escapeDisplayIdentifier(ref))
      continue
    }

    const refs = extractMessageSourceRefs(msg)
    let hasBlockedSource = false
    for (const ref of refs) {
      const ok = await checkAllowed(ref)
      if (!ok) {
        revokedExcluded.add(escapeDisplayIdentifier(ref))
        hasBlockedSource = true
      }
    }
    // Bỏ hoàn toàn tin nhắn hoặc dữ kiện phát sinh trực tiếp từ nguồn vừa bị thu hồi (S)
    // để không lọt đoạn mã cấm hay suy diễn riêng tư từ S vào bản tóm tắt nén.
    if (hasBlockedSource) {
      continue
    }

    // Lọc bỏ các token/tên tệp trùng chuỗi nguồn bị thu hồi nếu xuất hiện rải rác trong text.
    const keptCitations = []
    for (const citation of msg.citations ?? []) {
      const fileRef = normalizeSourceRef(citation.file)
      if (await checkAllowed(fileRef)) {
        keptCitations.push(citation)
        const anchor = `${escapeDisplayIdentifier(fileRef)}:${citation.start}-${citation.end}`
        sharedAnchors.add(anchor)
        if (staleSet.has(fileRef)) recheckAnchors.add(anchor)
      } else {
        revokedExcluded.add(escapeDisplayIdentifier(fileRef))
      }
    }
    msg.citations = keptCitations

    if (Array.isArray(msg.claims)) {
      const keptClaims = []
      for (const claim of msg.claims) {
        const keptClaimCitations = []
        let claimBlocked = false
        for (const c of claim.citations ?? []) {
          const fileRef = normalizeSourceRef(c.file)
          if (await checkAllowed(fileRef)) {
            keptClaimCitations.push(c)
          } else {
            revokedExcluded.add(escapeDisplayIdentifier(fileRef))
            claimBlocked = true
          }
        }
        if (!claimBlocked) {
          keptClaims.push({ ...claim, citations: keptClaimCitations })
        }
      }
      msg.claims = keptClaims
    }

    const keptTools = []
    for (const tool of msg.tools ?? []) {
      const fileMatch = /"file"\s*:\s*"([^"]+)"/.exec(tool.input) ?? /"path"\s*:\s*"([^"]+)"/.exec(tool.input)
      if (fileMatch?.[1] && !(await checkAllowed(fileMatch[1]))) {
        revokedExcluded.add(escapeDisplayIdentifier(normalizeSourceRef(fileMatch[1])))
        continue
      }
      keptTools.push(tool)
    }
    msg.tools = keptTools

    filteredCopy.push(msg)
  }

  // Kiểm tra lần hai trên text để bảo đảm không giữ lại câu trích dẫn hay đường dẫn của nguồn bị thu hồi.
  const revokedList = [...revokedExcluded]
  const sanitizedCopy = filteredCopy.filter((msg) => {
    for (const revoked of revokedSet) {
      if (revoked.length >= 3 && msg.text.includes(revoked)) {
        revokedExcluded.add(escapeDisplayIdentifier(revoked))
        return false
      }
    }
    return true
  })

  return {
    filteredCopy: sanitizedCopy,
    revokedExcluded: revokedList.length === revokedExcluded.size ? revokedList : [...revokedExcluded],
    sharedAnchors: [...sharedAnchors],
    recheckAnchors: [...recheckAnchors]
  }
}

/**
 * Chuẩn bị xem trước nén ngữ cảnh trên bản sao (`K10` Bước 03):
 * - Rà quyền `SourcePolicy` từng nguồn, lọc bỏ nguồn bị thu hồi `S` & dữ kiện từ `S` trước khi tóm tắt.
 * - Tuyệt đối không sửa bản gốc.
 */
export async function previewCompaction(input: CompactionPrepareInput): Promise<{
  preview: CompactionPreviewResult
  filteredCopy: CompactionSourceMessage[]
  retainedMessages: CompactionSourceMessage[]
  thresholds: CompactionThresholds
  triggerMode: 'none' | 'background' | 'sync'
}> {
  const contextWindow = input.contextWindow && input.contextWindow > 0 ? input.contextWindow : 128_000
  const thresholds = resolveCompactionThresholds(contextWindow, input.thresholds, input.modelId)
  const rawTokens = estimateTokensFromMessages(input.messages)
  const trigger = evaluateCompactionTrigger(rawTokens, contextWindow, thresholds, input.modelId)

  if (input.sourcePolicyUnavailable) {
    return {
      preview: {
        sessionId: input.sessionId,
        status: 'failed',
        goalSummary: '',
        remainingTasks: [],
        retainedMessageCount: input.messages.length,
        droppedMessageCount: 0,
        sharedAnchors: [],
        revokedSourcesExcluded: [],
        recheckAnchors: [],
        copyBasedSafe: true,
        error: 'Không xác minh được chính sách nguồn (SourcePolicy); huỷ nén để tránh lộ dữ liệu bị loại trừ.'
      },
      filteredCopy: [],
      retainedMessages: [],
      thresholds,
      triggerMode: trigger.mode
    }
  }

  const { filteredCopy, revokedExcluded, sharedAnchors, recheckAnchors } = await filterTranscriptCopy(input)
  const keepRecent = Math.max(1, input.keepRecentMessages ?? 4)
  const retainedMessages = filteredCopy.slice(-keepRecent)
  const droppedMessages = filteredCopy.slice(0, Math.max(0, filteredCopy.length - retainedMessages.length))

  const firstUserGoal = filteredCopy.find((m) => m.role === 'user' && m.text.trim())?.text ?? ''
  const goalSummary = firstUserGoal
    ? sanitizePublicText(firstUserGoal, 300)
    : filteredCopy.length > 0
      ? sanitizePublicText(filteredCopy[0].text, 300)
      : 'Không có mục tiêu công khai còn hiệu lực sau khi lọc nguồn.'

  const remainingTasks = extractRemainingTasks(retainedMessages.length > 0 ? retainedMessages : filteredCopy)

  for (const dropped of droppedMessages) {
    for (const c of dropped.citations ?? []) {
      const anchor = `${escapeDisplayIdentifier(normalizeSourceRef(c.file))}:${c.start}-${c.end}`
      if (sharedAnchors.includes(anchor)) recheckAnchors.push(anchor)
    }
  }

  return {
    preview: {
      sessionId: input.sessionId,
      status: 'completed',
      goalSummary,
      remainingTasks,
      retainedMessageCount: retainedMessages.length,
      droppedMessageCount: droppedMessages.length + Math.max(0, input.messages.length - filteredCopy.length),
      sharedAnchors,
      revokedSourcesExcluded: revokedExcluded,
      recheckAnchors: [...new Set(recheckAnchors)],
      copyBasedSafe: true
    },
    filteredCopy,
    retainedMessages,
    thresholds,
    triggerMode: trigger.mode
  }
}

/**
 * Thực thi nén 2 ngưỡng trên bản sao transcript (`K10` Bước 03):
 * - Chỉ chuyển sang bản nén khi tóm tắt + kiểm tra `SourcePolicy` thành công và được xác nhận.
 * - Huỷ (`AbortSignal`) hoặc lỗi tóm tắt luôn giữ nguyên lịch sử gốc (`originalIntact: true`, `committed: false`).
 */
export async function executeCompaction(input: CompactionExecuteInput): Promise<CompactionExecuteResult> {
  const { preview, filteredCopy, retainedMessages, thresholds, triggerMode } = await previewCompaction(input)

  if (input.signal?.aborted) {
    return {
      preview: {
        ...preview,
        status: 'cancelled',
        error: 'Đã huỷ nén ngữ cảnh; lịch sử gốc được giữ nguyên.'
      },
      committed: false,
      originalIntact: true,
      thresholds,
      triggerMode,
      retainedMessages: []
    }
  }

  if (preview.status === 'failed') {
    return {
      preview,
      committed: false,
      originalIntact: true,
      thresholds,
      triggerMode,
      retainedMessages: []
    }
  }

  let finalPreview: CompactionPreviewResult = preview
  if (input.summarize) {
    try {
      const custom = await input.summarize(filteredCopy, preview)
      if (input.signal?.aborted) {
        return {
          preview: {
            ...preview,
            status: 'cancelled',
            error: 'Đã huỷ nén ngữ cảnh; lịch sử gốc được giữ nguyên.'
          },
          committed: false,
          originalIntact: true,
          thresholds,
          triggerMode,
          retainedMessages: []
        }
      }
      const nextGoal = custom.goalSummary ? sanitizePublicText(custom.goalSummary, 400) : preview.goalSummary
      const nextTasks = custom.remainingTasks
        ? custom.remainingTasks.map((t) => sanitizePublicText(t, 200)).filter(Boolean)
        : preview.remainingTasks

      // Chốt an toàn: nếu summarizer vô tình lặp lại đường dẫn/tên nguồn đã thu hồi S, lọc lại lần cuối.
      const revokedLower = preview.revokedSourcesExcluded.map((s) => s.toLowerCase()).filter((s) => s.length >= 3)
      const safeGoal = revokedLower.some((r) => nextGoal.toLowerCase().includes(r)) ? preview.goalSummary : nextGoal
      const safeTasks = nextTasks.filter((t) => !revokedLower.some((r) => t.toLowerCase().includes(r)))

      finalPreview = {
        ...preview,
        goalSummary: safeGoal,
        remainingTasks: safeTasks
      }
    } catch (err) {
      return {
        preview: {
          ...preview,
          status: 'failed',
          error: err instanceof Error ? sanitizePublicText(err.message, 300) : 'Tóm tắt ngữ cảnh thất bại.'
        },
        committed: false,
        originalIntact: true,
        thresholds,
        triggerMode,
        retainedMessages: []
      }
    }
  }

  if (input.confirmed === false) {
    return {
      preview: {
        ...finalPreview,
        status: 'idle'
      },
      committed: false,
      originalIntact: true,
      thresholds,
      triggerMode,
      retainedMessages
    }
  }

  if (input.commit) {
    try {
      await input.commit({
        sessionId: input.sessionId,
        preview: finalPreview,
        retainedMessages,
        summaryText: formatCompactionForNex(finalPreview),
        thresholds
      })
    } catch (err) {
      return {
        preview: {
          ...finalPreview,
          status: 'failed',
          error: err instanceof Error ? sanitizePublicText(err.message, 300) : 'Không lưu được kết quả nén.'
        },
        committed: false,
        originalIntact: true,
        thresholds,
        triggerMode,
        retainedMessages: []
      }
    }
  }

  return {
    preview: {
      ...finalPreview,
      status: 'completed'
    },
    committed: true,
    originalIntact: false,
    thresholds,
    triggerMode,
    retainedMessages
  }
}

/** Định dạng kết quả nén thành ngữ cảnh `@context.compaction` chỉ đọc cho Nex nối mạch (`K10`). */
export function formatCompactionForNex(preview: CompactionPreviewResult): string {
  const lines = [
    `## @context.compaction (${preview.sessionId} · trạng thái: ${preview.status})`,
    `- Mục tiêu: ${preview.goalSummary || 'chưa rõ'}`,
    `- Tin giữ lại: ${preview.retainedMessageCount} · Tin đã lược: ${preview.droppedMessageCount}`
  ]
  if (preview.remainingTasks.length > 0) {
    lines.push('### Việc còn lại')
    for (const task of preview.remainingTasks) lines.push(`- ${task}`)
  }
  if (preview.sharedAnchors.length > 0) {
    lines.push(`- Neo được chia sẻ: ${preview.sharedAnchors.join(', ')}`)
  }
  if (preview.revokedSourcesExcluded.length > 0) {
    lines.push(`- Đã loại nguồn bị thu hồi: ${preview.revokedSourcesExcluded.join(', ')}`)
  }
  if (preview.recheckAnchors.length > 0) {
    lines.push(`- Neo cần kiểm lại: ${preview.recheckAnchors.join(', ')}`)
  }
  return lines.join('\n')
}
