import type { SaveTrailPayload, SavedTrailStep, StudyProgressInput, StudyStageStatus } from '@nexgraph/contracts/m4-views'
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
}
