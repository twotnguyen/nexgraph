import type {
  InvestigationEvidenceItem,
  InvestigationEvidenceRole,
  InvestigationQuestion,
  InvestigationStatus,
  SaveStudyInvestigationInput,
  SaveTrailPayload,
  SavedTrailStep,
  StudyProgressInput,
  StudyStageStatus
} from '@nexgraph/contracts/m4-views'
import type { IpcContext } from '../../platform/ipc-context'
import { UserError } from '../../platform/user-error'

const VALID_STATUSES = new Set<StudyStageStatus>(['chua_hoc', 'dang_hoc', 'da_hieu'])

function assertProjectId(pid: unknown): string {
  if (
    typeof pid !== 'string' ||
    !pid.trim() ||
    pid.length > 128 ||
    pid.includes('/') ||
    pid.includes('\\') ||
    pid.includes('..') ||
    pid.includes('\0')
  ) {
    throw new UserError('bad_param', 'Mã dự án không hợp lệ.')
  }
  return pid
}

function safeLang(lang: unknown): 'vi' | 'en' {
  return lang === 'en' ? 'en' : 'vi'
}

function validateStudyProgressInput(raw: unknown): StudyProgressInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('bad_param', 'Dữ liệu tiến độ học không hợp lệ.')
  }
  const obj = raw as Record<string, unknown>
  const stageId = typeof obj.stage_id === 'string' ? obj.stage_id.trim() : ''
  if (stageId.length < 1 || stageId.length > 128) {
    throw new UserError('bad_param', 'Mã chặng học không hợp lệ.')
  }
  if (typeof obj.status !== 'string' || !VALID_STATUSES.has(obj.status as StudyStageStatus)) {
    throw new UserError('bad_param', 'Trạng thái chặng học không hợp lệ.')
  }
  let quizScore: number | null | undefined
  if (obj.quiz_score !== undefined && obj.quiz_score !== null) {
    if (
      typeof obj.quiz_score !== 'number' ||
      !Number.isInteger(obj.quiz_score) ||
      obj.quiz_score < 0 ||
      obj.quiz_score > 100
    ) {
      throw new UserError('bad_param', 'Điểm quiz phải là số nguyên từ 0 đến 100.')
    }
    quizScore = obj.quiz_score
  } else if (obj.quiz_score === null) {
    quizScore = null
  }
  return {
    stage_id: stageId,
    status: obj.status as StudyStageStatus,
    ...(quizScore !== undefined ? { quiz_score: quizScore } : {})
  }
}

function assertNonEmptyId(raw: unknown, label: string, maxLen = 128): string {
  if (
    typeof raw !== 'string' ||
    !raw.trim() ||
    raw.length > maxLen ||
    raw.includes('\0')
  ) {
    throw new UserError('bad_param', `${label} không hợp lệ.`)
  }
  return raw.trim()
}

function validateSaveTrailPayload(raw: unknown): SaveTrailPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('bad_param', 'Dữ liệu lộ trình học không hợp lệ.')
  }
  const obj = raw as Record<string, unknown>
  const title = assertNonEmptyId(obj.title, 'Tiêu đề lộ trình', 255)
  if (!Array.isArray(obj.steps) || obj.steps.length > 200) {
    throw new UserError('bad_param', 'Danh sách bước lộ trình không hợp lệ.')
  }
  const steps: SavedTrailStep[] = obj.steps.map((s, idx) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      throw new UserError('bad_param', `Bước ${idx + 1} của lộ trình không hợp lệ.`)
    }
    return s as SavedTrailStep
  })
  const currentStep = typeof obj.current_step === 'number' && Number.isSafeInteger(obj.current_step) && obj.current_step >= 0
    ? obj.current_step
    : 0
  const path = Array.isArray(obj.path) ? obj.path.filter((p): p is string => typeof p === 'string') : []
  const rawExpectedRevision = obj.expected_revision !== undefined ? obj.expected_revision : obj.revision
  return {
    ...(typeof obj.id === 'string' && obj.id.trim() ? { id: assertNonEmptyId(obj.id, 'Mã lộ trình', 128) } : {}),
    title,
    steps,
    current_step: currentStep,
    path,
    ...(obj.viewport && typeof obj.viewport === 'object' && !Array.isArray(obj.viewport)
      ? { viewport: obj.viewport as Record<string, unknown> }
      : {}),
    ...(obj.filters && typeof obj.filters === 'object' && !Array.isArray(obj.filters)
      ? { filters: obj.filters as Record<string, unknown> }
      : {}),
    ...(Array.isArray(obj.anchors) ? { anchors: obj.anchors as Record<string, unknown>[] } : {}),
    ...(typeof obj.notes === 'string' ? { notes: obj.notes } : {}),
    ...(typeof rawExpectedRevision === 'number' && Number.isSafeInteger(rawExpectedRevision) && rawExpectedRevision >= 0
      ? { expected_revision: rawExpectedRevision }
      : {}),
    ...(typeof obj.base_user_edited_at === 'number' && Number.isSafeInteger(obj.base_user_edited_at) && obj.base_user_edited_at >= 0
      ? { base_user_edited_at: obj.base_user_edited_at }
      : {}),
    ...(typeof obj.user_edited_at === 'number' && Number.isSafeInteger(obj.user_edited_at) && obj.user_edited_at >= 0
      ? { user_edited_at: obj.user_edited_at }
      : {})
  }
}

const VALID_INVESTIGATION_STATUSES = new Set<InvestigationStatus>([
  'open',
  'inconclusive',
  'resolved',
  'verified',
  'closed'
])
const VALID_INVESTIGATION_ROLES = new Set<InvestigationEvidenceRole>(['supporting', 'contradicting', 'unknown'])

function validateSaveInvestigationInput(raw: unknown): SaveStudyInvestigationInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('bad_param', 'Dữ liệu sổ điều tra không hợp lệ.')
  }
  const obj = raw as Record<string, unknown>
  const title = assertNonEmptyId(obj.title, 'Tiêu đề sổ điều tra', 255)
  const rawStatus = typeof obj.status === 'string' ? obj.status.trim() : 'open'
  if (!VALID_INVESTIGATION_STATUSES.has(rawStatus as InvestigationStatus)) {
    throw new UserError('bad_param', 'Trạng thái sổ điều tra không hợp lệ.')
  }
  const hypothesis = typeof obj.hypothesis === 'string' ? obj.hypothesis : ''
  const oldContent = typeof obj.old_content === 'string' ? obj.old_content : ''
  const newContent = typeof obj.new_content === 'string' ? obj.new_content : ''
  if (!Array.isArray(obj.questions) || obj.questions.length > 200) {
    throw new UserError('bad_param', 'Danh sách câu hỏi điều tra không hợp lệ.')
  }
  const questions: InvestigationQuestion[] = obj.questions.map((q, idx) => {
    if (!q || typeof q !== 'object' || Array.isArray(q)) {
      throw new UserError('bad_param', `Câu hỏi điều tra ${idx + 1} không hợp lệ.`)
    }
    const rec = q as Record<string, unknown>
    return {
      id: typeof rec.id === 'string' && rec.id.trim() ? assertNonEmptyId(rec.id, 'Mã câu hỏi', 128) : `q-${idx + 1}`,
      text: typeof rec.text === 'string' ? rec.text : '',
      open: typeof rec.open === 'boolean' ? rec.open : true
    }
  })
  if (!Array.isArray(obj.evidence) || obj.evidence.length > 200) {
    throw new UserError('bad_param', 'Danh sách bằng chứng điều tra không hợp lệ.')
  }
  const evidence: InvestigationEvidenceItem[] = obj.evidence.map((ev, idx) => {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      throw new UserError('bad_param', `Bằng chứng điều tra ${idx + 1} không hợp lệ.`)
    }
    const rec = ev as Record<string, unknown>
    const role = typeof rec.role === 'string' ? rec.role.trim() : 'unknown'
    if (!VALID_INVESTIGATION_ROLES.has(role as InvestigationEvidenceRole)) {
      throw new UserError('bad_param', 'Vai trò bằng chứng không hợp lệ.')
    }
    return {
      id: typeof rec.id === 'string' && rec.id.trim() ? assertNonEmptyId(rec.id, 'Mã bằng chứng', 128) : `ev-${idx + 1}`,
      role: role as InvestigationEvidenceRole,
      label: typeof rec.label === 'string' ? rec.label : '',
      file: typeof rec.file === 'string' ? rec.file : null,
      line: typeof rec.line === 'number' && Number.isSafeInteger(rec.line) && rec.line >= 1 ? rec.line : null,
      endLine: typeof rec.endLine === 'number' && Number.isSafeInteger(rec.endLine) && rec.endLine >= 1 ? rec.endLine : null,
      nodeId: typeof rec.nodeId === 'string' ? rec.nodeId : null,
      note: typeof rec.note === 'string' ? rec.note : null
    }
  })
  const expectedVersion = obj.expected_version
  if (
    expectedVersion !== undefined &&
    (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
  ) {
    throw new UserError('bad_param', 'Phiên bản kỳ vọng của sổ điều tra không hợp lệ.')
  }
  let sessionId: string | null | undefined
  if (obj.session_id !== undefined) {
    if (obj.session_id === null) {
      sessionId = null
    } else if (
      typeof obj.session_id === 'string' &&
      obj.session_id.trim() &&
      obj.session_id.length <= 128 &&
      !obj.session_id.includes('\0')
    ) {
      sessionId = obj.session_id.trim()
    } else {
      throw new UserError('bad_param', 'Mã phiên của sổ điều tra không hợp lệ.')
    }
  }
  return {
    ...(typeof obj.id === 'string' && obj.id.trim() ? { id: assertNonEmptyId(obj.id, 'Mã sổ điều tra', 128) } : {}),
    title,
    status: rawStatus as InvestigationStatus,
    ...(expectedVersion !== undefined ? { expected_version: expectedVersion } : {}),
    ...(sessionId !== undefined ? { session_id: sessionId } : {}),
    ...(typeof obj.shared === 'boolean' ? { shared: obj.shared } : {}),
    hypothesis,
    ...(Array.isArray(obj.claims) ? { claims: obj.claims as SaveStudyInvestigationInput['claims'] } : {}),
    questions,
    evidence,
    old_content: oldContent,
    new_content: newContent,
    ...(obj.actor === 'nex' || obj.actor === 'user' ? { actor: obj.actor } : {}),
    ...(typeof obj.note === 'string' ? { note: obj.note } : {})
  }
}

/** Kênh IPC cho góc nhìn Học dự án & tiến độ (`tien_do_hoc`, `lo_trinh_hoc` trong `app.db`, M4). */
export function registerStudyIpc(ctx: IpcContext): void {
  const { onTrusted, api, rootOf } = ctx
  onTrusted('study:get', (pid: string, lang?: unknown) =>
    api().getStudyPlan(assertProjectId(pid), safeLang(lang))
  )
  onTrusted('study:update-progress', (pid: string, input: StudyProgressInput) =>
    api().updateStudyProgress(assertProjectId(pid), validateStudyProgressInput(input))
  )
  onTrusted('study:trails', async (pid: string, opts?: unknown) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    const rebind = Boolean(opts && typeof opts === 'object' && (opts as Record<string, unknown>).rebind === true)
    return api().listTrails(safePid, rebind ? { rebind: true } : undefined)
  })
  onTrusted('study:save-trail', async (pid: string, rawTrail: unknown) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    return api().saveTrail(safePid, validateSaveTrailPayload(rawTrail))
  })
  onTrusted('study:delete-trail', async (pid: string, trailId: unknown) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    return api().deleteTrail(safePid, assertNonEmptyId(trailId, 'Mã lộ trình', 128))
  })
  onTrusted('study:resolve-trail-step', async (pid: string, trailId: unknown, stepIndex: unknown, nodeId: unknown) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    const safeTrailId = assertNonEmptyId(trailId, 'Mã lộ trình', 128)
    if (typeof stepIndex !== 'number' || !Number.isSafeInteger(stepIndex) || stepIndex < 0) {
      throw new UserError('bad_param', 'Chỉ số bước lộ trình không hợp lệ.')
    }
    const safeNodeId = assertNonEmptyId(nodeId, 'Mã nút đích', 1024)
    return api().resolveTrailStep(safePid, safeTrailId, stepIndex, safeNodeId)
  })
  onTrusted('study:rebind-trail', async (pid: string, trailId: unknown) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    return api().rebindTrail(safePid, assertNonEmptyId(trailId, 'Mã lộ trình', 128))
  })
  onTrusted('study:grade-challenge', async (pid: string, challengeId: unknown, submittedNodeId: unknown, opts?: unknown) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    const safeChallengeId = assertNonEmptyId(challengeId, 'Mã thử thách', 128)
    if (typeof submittedNodeId !== 'string' || submittedNodeId.includes('\0') || submittedNodeId.length > 1024) {
      throw new UserError('bad_param', 'Mã nút trả lời không hợp lệ.')
    }
    const rec = opts && typeof opts === 'object' && !Array.isArray(opts) ? (opts as Record<string, unknown>) : {}
    const currentRevision = typeof rec.currentRevision === 'string' && rec.currentRevision.trim()
      ? rec.currentRevision.trim()
      : undefined
    return api().gradeChallenge(safePid, safeChallengeId, submittedNodeId, {
      ...(currentRevision ? { currentRevision } : {}),
      lang: safeLang(rec.lang)
    })
  })
  onTrusted('study:investigations', async (pid: string) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    return api().listInvestigations(safePid)
  })
  onTrusted('study:save-investigation', async (pid: string, rawInput: unknown) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    return api().saveInvestigation(safePid, validateSaveInvestigationInput(rawInput))
  })
  onTrusted('study:delete-investigation', async (pid: string, investigationId: unknown) => {
    const safePid = assertProjectId(pid)
    await rootOf(safePid)
    return api().deleteInvestigation(safePid, assertNonEmptyId(investigationId, 'Mã sổ điều tra', 128))
  })
}
