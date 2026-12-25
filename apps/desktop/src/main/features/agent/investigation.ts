import { randomUUID } from 'node:crypto'
import type { AgentMode, ApprovalRequest } from '@nexgraph/contracts/agent-types'
import { escapeDisplayIdentifier, scrubPromptWhitespace } from '@nexgraph/contracts/text-sanitize'
import type { ApprovalGate } from './approval'

export type InvestigationStatus = 'open' | 'inconclusive' | 'verified' | 'closed'
export type InvestigationEvidenceRole = 'supporting' | 'contradicting' | 'unknown'

export interface InvestigationEvidenceItem {
  id: string
  role: InvestigationEvidenceRole
  label: string
  file?: string | null
  line?: number | null
  endLine?: number | null
  nodeId?: string | null
  excerpt?: string | null
  note?: string | null
  anchorValid?: boolean
}

export interface InvestigationQuestion {
  id: string
  text: string
  open: boolean
  claimId?: string | null
}

export interface InvestigationClaimItem {
  id: string
  text: string
  role: InvestigationEvidenceRole
  supported: boolean
}

export interface InvestigationRevisionPair {
  version: number
  oldContent: string
  newContent: string
  updatedAt: number
  actor: 'user' | 'nex'
  note?: string | null
}

export interface InvestigationRecord {
  id: string
  project_id: string
  title: string
  status: InvestigationStatus
  version: number
  created_at: number
  updated_at: number
  session_id?: string | null
  shared?: boolean
  hypothesis: string
  claims: InvestigationClaimItem[]
  questions: InvestigationQuestion[]
  evidence: InvestigationEvidenceItem[]
  revisions: InvestigationRevisionPair[]
  old_content?: string
  new_content?: string
}

export interface SaveInvestigationInput {
  id?: string
  title: string
  status: InvestigationStatus
  expected_version?: number
  session_id?: string | null
  shared?: boolean
  hypothesis: string
  claims: InvestigationClaimItem[]
  questions: InvestigationQuestion[]
  evidence: InvestigationEvidenceItem[]
  old_content: string
  new_content: string
  actor: 'user' | 'nex'
  note?: string | null
}

export interface InvestigationStoreAdapter {
  get(projectId: string, investigationId: string): Promise<InvestigationRecord | null>
  list(projectId: string): Promise<InvestigationRecord[]>
  save(projectId: string, input: SaveInvestigationInput): Promise<InvestigationRecord>
}

export interface InvestigationProposalPayload {
  projectId: string
  sessionId: string
  investigationId?: string
  title: string
  status?: InvestigationStatus
  expectedVersion?: number
  shared?: boolean
  hypothesis?: string
  claims?: InvestigationClaimItem[]
  questions?: InvestigationQuestion[]
  evidence?: InvestigationEvidenceItem[]
  oldContent?: string
  newContent?: string
  note?: string | null
}

export type InvestigationProposalOutcome =
  | {
      status: 'read_only_suggestion'
      written: false
      mode: AgentMode
      reason: string
      suggestion: {
        title: string
        hypothesis: string
        questions: InvestigationQuestion[]
        evidence: InvestigationEvidenceItem[]
        proposedStatus: InvestigationStatus
      }
    }
  | {
      status: 'forbidden'
      written: false
      mode: AgentMode
      reason: string
    }
  | {
      status: 'insufficient_evidence'
      written: false
      mode: AgentMode
      reason: string
    }
  | {
      status: 'pending_approval'
      written: false
      mode: 'edit'
      approvalRequest: ApprovalRequest
      saveInput: SaveInvestigationInput
      existing: InvestigationRecord | null
    }

export type InvestigationApplyResult =
  | {
      ok: true
      written: true
      status: 'applied'
      record: InvestigationRecord
    }
  | {
      ok: false
      written: false
      status: 'read_only_suggestion' | 'read_only_blocked' | 'rejected' | 'forbidden' | 'insufficient_evidence' | 'conflict'
      reason: string
      code?: string
      feedback?: string
      preservedRecord?: InvestigationRecord | null
      suggestion?: Extract<InvestigationProposalOutcome, { status: 'read_only_suggestion' }>['suggestion']
      draft?: InvestigationProposalPayload
    }

function sanitizeText(raw: string, maxLen = 4000): string {
  return escapeDisplayIdentifier(scrubPromptWhitespace(raw)).slice(0, maxLen)
}

function readOnlyReason(mode: AgentMode): string {
  return mode === 'plan'
    ? 'Chế độ Kế hoạch chỉ cho phép đọc — trả về gợi ý điều tra, không ghi vào sổ.'
    : 'Chế độ Hỏi chỉ cho phép đọc — trả về gợi ý điều tra, không ghi vào sổ.'
}

function canSessionAccessRecord(record: InvestigationRecord, sessionId: string, forWrite: boolean): boolean {
  if (record.shared === true) {
    return !forWrite || (typeof record.session_id === 'string' && record.session_id === sessionId)
  }
  if (!record.session_id) return false
  return record.session_id === sessionId
}

/**
 * H09: Không cho phép đóng hoặc đánh dấu `verified` khi vẫn còn câu hỏi mở hoặc thiếu bằng chứng ủng hộ.
 */
export function canVerifyOrCloseInvestigation(input: {
  status: InvestigationStatus
  questions: readonly InvestigationQuestion[]
  evidence: readonly InvestigationEvidenceItem[]
}): { ok: boolean; reason?: string } {
  if (input.status !== 'verified' && input.status !== 'closed') return { ok: true }
  const hasOpenQuestion = input.questions.some((q) => q.open)
  if (hasOpenQuestion) {
    return { ok: false, reason: 'Còn câu hỏi mở chưa giải đáp — không thể chuyển sang trạng thái đã xác minh/đóng.' }
  }
  const hasSupporting = input.evidence.some((e) => e.role === 'supporting')
  if (!hasSupporting) {
    return { ok: false, reason: 'Thiếu bằng chứng ủng hộ trực tiếp — không thể chuyển sang trạng thái đã xác minh/đóng.' }
  }
  return { ok: true }
}

/**
 * H09: Đọc sổ điều tra theo cô lập phiên:
 * - `scope='shared'` (`recall(scope=investigation)`): chỉ đọc phần được chia sẻ (`shared === true`).
 * - `scope='session'`: đọc mục của chính `sessionId` và các mục đã chia sẻ; phiên B không bao giờ đọc được mục riêng của phiên A.
 */
export async function recallInvestigationsForSession(
  store: Pick<InvestigationStoreAdapter, 'list'>,
  opts: { projectId: string; sessionId: string; scope?: 'shared' | 'session' }
): Promise<InvestigationRecord[]> {
  const all = await store.list(opts.projectId)
  const scope = opts.scope ?? 'session'
  if (scope === 'shared') {
    return all.filter((rec) => rec.shared === true)
  }
  return all.filter((rec) => rec.shared === true || rec.session_id === opts.sessionId)
}

function buildSaveInput(
  proposal: InvestigationProposalPayload,
  existing: InvestigationRecord | null
): SaveInvestigationInput {
  const cleanTitle = sanitizeText(proposal.title || existing?.title || 'Điều tra mới', 255) || 'Điều tra mới'
  const cleanHypothesis = sanitizeText(proposal.hypothesis ?? existing?.hypothesis ?? '', 4000)
  const questions = (proposal.questions ?? existing?.questions ?? []).map((q) => ({
    ...q,
    text: sanitizeText(q.text, 1000)
  }))
  const evidence = (proposal.evidence ?? existing?.evidence ?? []).map((e) => ({
    ...e,
    label: sanitizeText(e.label, 300),
    ...(e.file ? { file: escapeDisplayIdentifier(e.file) } : {}),
    ...(e.note ? { note: sanitizeText(e.note, 1000) } : {})
  }))
  const claims = (proposal.claims ?? existing?.claims ?? []).map((c) => ({
    ...c,
    text: sanitizeText(c.text, 1000)
  }))

  const oldContent = proposal.oldContent ?? existing?.new_content ?? existing?.hypothesis ?? ''
  const newContent = proposal.newContent ?? (cleanHypothesis || cleanTitle)
  const nextStatus: InvestigationStatus = proposal.status ?? existing?.status ?? 'open'

  return {
    ...(existing?.id || proposal.investigationId ? { id: existing?.id ?? proposal.investigationId } : {}),
    title: cleanTitle,
    status: nextStatus,
    ...(proposal.expectedVersion !== undefined
      ? { expected_version: proposal.expectedVersion }
      : existing
        ? { expected_version: existing.version }
        : {}),
    session_id: proposal.sessionId,
    shared: proposal.shared ?? existing?.shared ?? false,
    hypothesis: cleanHypothesis,
    claims,
    questions,
    evidence,
    old_content: oldContent,
    new_content: newContent,
    actor: 'nex',
    note: proposal.note ? sanitizeText(proposal.note, 500) : null
  }
}

/**
 * H09 (`+record_open_question` / đề nghị ghi sổ từ Nex):
 * - Ở chế độ **Hỏi / Kế hoạch**: chặn hoàn toàn ghi, chỉ trả về gợi ý read-only.
 * - Ở chế độ **Sửa**: dựng yêu cầu duyệt có cặp `before ↔ after` để đi qua `ApprovalGate`.
 */
export async function proposeInvestigationUpdate(deps: {
  getMode(): AgentMode
  sessionId: string
  store: Pick<InvestigationStoreAdapter, 'get'>
  proposal: InvestigationProposalPayload
}): Promise<InvestigationProposalOutcome> {
  const mode = deps.getMode()
  const existing = deps.proposal.investigationId
    ? await deps.store.get(deps.proposal.projectId, deps.proposal.investigationId)
    : null

  if (existing && !canSessionAccessRecord(existing, deps.sessionId, mode === 'edit')) {
    return {
      status: 'forbidden',
      written: false,
      mode,
      reason: 'Mục điều tra thuộc phiên riêng khác; không được phép đọc hoặc sửa chéo phiên.'
    }
  }

  const saveInput = buildSaveInput(deps.proposal, existing)
  if (mode !== 'edit') {
    return {
      status: 'read_only_suggestion',
      written: false,
      mode,
      reason: readOnlyReason(mode),
      suggestion: {
        title: saveInput.title,
        hypothesis: saveInput.hypothesis,
        questions: saveInput.questions,
        evidence: saveInput.evidence,
        proposedStatus: saveInput.status
      }
    }
  }

  const closureCheck = canVerifyOrCloseInvestigation({
    status: saveInput.status,
    questions: saveInput.questions,
    evidence: saveInput.evidence
  })
  if (!closureCheck.ok) {
    return {
      status: 'insufficient_evidence',
      written: false,
      mode,
      reason: closureCheck.reason ?? 'Chưa đủ bằng chứng để xác minh/đóng điều tra.'
    }
  }

  const targetId = saveInput.id ?? 'new'
  const beforePayload = existing
    ? JSON.stringify(
        {
          id: existing.id,
          version: existing.version,
          title: existing.title,
          status: existing.status,
          hypothesis: existing.hypothesis,
          questions: existing.questions,
          evidence: existing.evidence,
          content: existing.new_content ?? existing.hypothesis
        },
        null,
        2
      )
    : ''
  const afterPayload = JSON.stringify(
    {
      id: targetId,
      expected_version: saveInput.expected_version ?? 1,
      title: saveInput.title,
      status: saveInput.status,
      hypothesis: saveInput.hypothesis,
      questions: saveInput.questions,
      evidence: saveInput.evidence,
      old_content: saveInput.old_content,
      new_content: saveInput.new_content
    },
    null,
    2
  )

  const approvalRequest: ApprovalRequest = {
    id: randomUUID(),
    tool: 'write',
    path: `.nexgraph/investigations/${escapeDisplayIdentifier(targetId)}.json`,
    before: beforePayload,
    after: afterPayload
  }

  return {
    status: 'pending_approval',
    written: false,
    mode: 'edit',
    approvalRequest,
    saveInput,
    existing
  }
}

function isConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const status = 'status' in err ? Number((err as { status?: unknown }).status) : 0
  const code = 'code' in err ? String((err as { code?: unknown }).code) : ''
  return status === 409 || code === 'conflict' || code === 'version_conflict' || code === 'investigation_conflict'
}

/**
 * Thực thi đề nghị ghi sổ điều tra của Nex qua cổng duyệt `ApprovalGate` (`H09`):
 * - Chế độ Hỏi/Kế hoạch: chặn tuyệt đối, chỉ trả gợi ý read-only.
 * - Chế độ Sửa: bắt buộc qua `gate.request(approvalRequest)`, kiểm lại `getMode() === 'edit'` sau khi duyệt,
 *   giữ nguyên bản cũ nếu bị từ chối/huỷ, và trả `conflict` giữ nguyên nháp khi gặp `409`.
 */
export async function applyInvestigationProposalWithApproval(deps: {
  gate: Pick<ApprovalGate, 'request'>
  getMode(): AgentMode
  sessionId: string
  store: InvestigationStoreAdapter
  proposal: InvestigationProposalPayload
}): Promise<InvestigationApplyResult> {
  const proposed = await proposeInvestigationUpdate({
    getMode: deps.getMode,
    sessionId: deps.sessionId,
    store: deps.store,
    proposal: deps.proposal
  })

  if (proposed.status === 'read_only_suggestion') {
    return {
      ok: false,
      written: false,
      status: 'read_only_suggestion',
      reason: proposed.reason,
      suggestion: proposed.suggestion
    }
  }
  if (proposed.status === 'forbidden' || proposed.status === 'insufficient_evidence') {
    return {
      ok: false,
      written: false,
      status: proposed.status,
      reason: proposed.reason
    }
  }

  const decision = await deps.gate.request(proposed.approvalRequest)
  if (!decision.allow) {
    return {
      ok: false,
      written: false,
      status: 'rejected',
      reason: decision.reason,
      ...(decision.feedback ? { feedback: decision.feedback } : {}),
      preservedRecord: proposed.existing
    }
  }

  const currentMode = deps.getMode()
  if (currentMode !== 'edit') {
    return {
      ok: false,
      written: false,
      status: 'read_only_blocked',
      reason: readOnlyReason(currentMode),
      preservedRecord: proposed.existing
    }
  }

  try {
    const record = await deps.store.save(deps.proposal.projectId, proposed.saveInput)
    return {
      ok: true,
      written: true,
      status: 'applied',
      record
    }
  } catch (err) {
    if (isConflictError(err)) {
      return {
        ok: false,
        written: false,
        status: 'conflict',
        code: 'conflict',
        reason: 'Xung đột phiên bản (409): sổ điều tra đã thay đổi ở nơi khác.',
        preservedRecord: proposed.existing,
        draft: deps.proposal
      }
    }
    throw err
  }
}
