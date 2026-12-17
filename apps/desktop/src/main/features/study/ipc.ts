import type { StudyProgressInput, StudyStageStatus } from '@nexgraph/contracts/m4-views'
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

/** Kênh IPC cho góc nhìn Học dự án & tiến độ (`tien_do_hoc` trong `app.db`, M4). */
export function registerStudyIpc(ctx: IpcContext): void {
  const { onTrusted, api } = ctx
  onTrusted('study:get', (pid: string, lang?: unknown) =>
    api().getStudyPlan(assertProjectId(pid), safeLang(lang))
  )
  onTrusted('study:update-progress', (pid: string, input: StudyProgressInput) =>
    api().updateStudyProgress(assertProjectId(pid), validateStudyProgressInput(input))
  )
}
