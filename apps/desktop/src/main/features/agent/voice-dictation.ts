import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ComposerDraftMentionPayload } from '@nexgraph/contracts/agent-types'
import type { WhisperModelInfo } from '@nexgraph/contracts/graph-types'
import type { VoiceTranscribeResult } from '@nexgraph/contracts/m5-extensions'
import type { EngineHandle } from '../../platform/engine/launcher'
import { UserError } from '../../platform/user-error'

export const MAX_VOICE_AUDIO_BYTES = 25 * 1024 * 1024 // 25 MiB cap
export const DEFAULT_VOICE_TIMEOUT_MS = 120_000
export const DEFAULT_WHISPER_MODEL_ID = 'small'

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const LOCAL_ENGINE_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

const MIME_TO_EXT: Readonly<Record<string, { ext: string; canonicalMime: string }>> = {
  'audio/wav': { ext: '.wav', canonicalMime: 'audio/wav' },
  'audio/wave': { ext: '.wav', canonicalMime: 'audio/wav' },
  'audio/x-wav': { ext: '.wav', canonicalMime: 'audio/wav' },
  'audio/webm': { ext: '.webm', canonicalMime: 'audio/webm' },
  'audio/ogg': { ext: '.ogg', canonicalMime: 'audio/ogg' }
}

export type VoiceDictationStatus = VoiceTranscribeResult['status'] | 'model_missing'

export interface VoiceDictationRequest {
  projectId: string
  captureId: string
  audio: Buffer | Uint8Array | ArrayBuffer
  mimeType: string
  sessionId?: string | null
  windowId?: number | null
  modelId?: string
  language?: string
  durationMs?: number
  signal?: AbortSignal
}

export interface VoiceDictationOutcome {
  status: VoiceDictationStatus
  result?: VoiceTranscribeResult
  mention?: ComposerDraftMentionPayload
  model_id: string
  local_only: true
  temp_file_cleaned: true
  auto_sent: false
  logged_draft: false
  deferred_unavailable?: boolean
  error_code?: string
  message?: string
}

export interface VoiceModelAvailability {
  available: boolean
  status: 'ready' | 'model_missing'
  modelId: string
  modelPath: string | null
}

export interface VoiceDictationServiceOptions {
  getEngineHandle: () => EngineHandle | null
  modelManager?: { list(): WhisperModelInfo[] }
  tempDir?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  maxBytes?: number
  /** Hook siêu nhẹ chỉ ghi metadata (tuyệt đối không nhận transcript hay audio). */
  onAuditEvent?: (meta: { event: 'started' | 'completed' | 'cancelled' | 'model_missing' | 'error'; captureId: string; projectId: string; status: string }) => void
}

interface ActiveVoiceJob {
  captureId: string
  projectId: string
  windowId: number | null
  tempFilePath: string
  controller: AbortController
  cancelled: boolean
}

function toAudioBuffer(audio: Buffer | Uint8Array | ArrayBuffer): Buffer {
  if (Buffer.isBuffer(audio)) return audio
  if (audio instanceof ArrayBuffer) return Buffer.from(audio)
  return Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)
}

function normalizeMime(rawMime: string): { ext: string; canonicalMime: string } {
  const base = rawMime.split(';')[0]?.trim().toLowerCase() ?? ''
  const entry = MIME_TO_EXT[base]
  if (!entry) {
    throw new UserError('bad_param', 'Định dạng âm thanh không được hỗ trợ (chỉ nhận WAV, WebM hoặc OGG).')
  }
  return entry
}

function validateSafeId(value: string, label: string): string {
  const trimmed = value.trim()
  if (!trimmed || !SAFE_ID_RE.test(trimmed)) {
    throw new UserError('bad_param', `${label} không hợp lệ.`)
  }
  return trimmed
}

/** Chỉ cho phép gọi Engine nội bộ trên loopback (127.0.0.1 / localhost / ::1). */
export function assertLocalEngineBaseUrl(rawBaseUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawBaseUrl)
  } catch {
    throw new UserError('forbidden', 'Địa chỉ Engine cục bộ không hợp lệ.')
  }
  if (url.protocol !== 'http:' || url.username || url.password) {
    throw new UserError('forbidden', 'Chỉ cho phép giao tiếp HTTP cục bộ với Engine.')
  }
  const host = url.hostname.toLowerCase()
  if (!LOCAL_ENGINE_HOSTS.has(host)) {
    throw new UserError('forbidden', 'Từ chối gửi âm thanh ra ngoài máy cục bộ.')
  }
  return url
}

function safeUnlink(filePath: string): boolean {
  if (!filePath) return true
  try {
    unlinkSync(filePath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      throw err
    }
  }
  return !existsSync(filePath)
}

/**
 * Dịch vụ chuyển giọng nói thành bản nháp văn bản ở tiến trình Main (G051 / K09).
 * - Ghi âm thanh tạm với quyền `0o600` (POSIX) trong thư mục tạm bảo vệ.
 * - Chỉ gọi Engine cục bộ `/v1/voice/transcribe` (chặn host ngoài loopback).
 * - Luôn `unlink` tệp tạm trong `finally`, khi huỷ, khi đổi dự án hoặc khi đóng cửa sổ.
 * - Không bao giờ tự gửi tin (`auto_sent: false`) hay ghi draft vào log/telemetry (`logged_draft: false`).
 */
export class VoiceDictationService {
  private readonly activeJobs = new Map<string, ActiveVoiceJob>()
  private readonly projectGeneration = new Map<string, number>()
  private readonly windowGeneration = new Map<number, number>()
  private readonly tempDir: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly maxBytes: number

  constructor(private readonly opts: VoiceDictationServiceOptions) {
    this.tempDir = opts.tempDir ?? join(tmpdir(), 'nexgraph-voice-tmp')
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_VOICE_TIMEOUT_MS
    this.maxBytes = opts.maxBytes ?? MAX_VOICE_AUDIO_BYTES
  }

  /** Kiểm tra model faster-whisper cục bộ đã sẵn sàng chưa (không tải mạng). */
  checkModelAvailability(requestedModelId = DEFAULT_WHISPER_MODEL_ID): VoiceModelAvailability {
    const modelId = requestedModelId.trim() || DEFAULT_WHISPER_MODEL_ID
    if (!this.opts.modelManager) {
      return { available: true, status: 'ready', modelId, modelPath: null }
    }
    const models = this.opts.modelManager.list()
    const match = models.find((m) => m.name === modelId) ?? models.find((m) => m.installed)
    if (!match || !match.installed || !match.path) {
      return { available: false, status: 'model_missing', modelId, modelPath: null }
    }
    return { available: true, status: 'ready', modelId: match.name, modelPath: match.path }
  }

  async transcribe(req: VoiceDictationRequest): Promise<VoiceDictationOutcome> {
    const projectId = validateSafeId(req.projectId, 'projectId')
    const captureId = validateSafeId(req.captureId, 'captureId')
    const windowId = typeof req.windowId === 'number' && Number.isFinite(req.windowId) ? req.windowId : null
    const { ext, canonicalMime } = normalizeMime(req.mimeType)
    const audioBuf = toAudioBuffer(req.audio)

    if (audioBuf.byteLength === 0) {
      throw new UserError('bad_param', 'Bản ghi âm rỗng.')
    }
    if (audioBuf.byteLength > this.maxBytes) {
      throw new UserError('too_large', 'Bản ghi âm vượt quá giới hạn dung lượng cho phép.')
    }

    const modelCheck = this.checkModelAvailability(req.modelId)
    if (!modelCheck.available) {
      this.emitAudit('model_missing', captureId, projectId, 'model_missing')
      return {
        status: 'model_missing',
        model_id: modelCheck.modelId,
        local_only: true,
        temp_file_cleaned: true,
        auto_sent: false,
        logged_draft: false,
        error_code: 'model_missing',
        message: 'Thiếu model faster-whisper cục bộ. Đang dùng chế độ gõ văn bản bình thường.'
      }
    }

    const handle = this.opts.getEngineHandle()
    if (!handle) {
      throw new UserError('engine_unavailable', 'Engine chưa sẵn sàng.')
    }
    const engineUrl = assertLocalEngineBaseUrl(handle.baseUrl)

    mkdirSync(this.tempDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      try { chmodSync(this.tempDir, 0o700) } catch { /* bỏ qua nếu filesystem không hỗ trợ chmod */ }
    }

    const tempFilePath = join(this.tempDir, `voice-${randomUUID()}${ext}`)
    const controller = new AbortController()
    const startProjectGen = this.projectGeneration.get(projectId) ?? 0
    const startWindowGen = windowId !== null ? (this.windowGeneration.get(windowId) ?? 0) : 0

    const job: ActiveVoiceJob = {
      captureId,
      projectId,
      windowId,
      tempFilePath,
      controller,
      cancelled: false
    }

    const onExternalAbort = (): void => {
      job.cancelled = true
      controller.abort()
      try { safeUnlink(tempFilePath) } catch { /* cleanup trong finally sẽ báo nếu còn lỗi */ }
    }

    if (req.signal?.aborted) {
      return this.cancelledOutcome(modelCheck.modelId)
    }
    req.signal?.addEventListener('abort', onExternalAbort, { once: true })

    const timeoutTimer = setTimeout(() => {
      controller.abort()
    }, this.timeoutMs)

    this.activeJobs.set(captureId, job)
    this.emitAudit('started', captureId, projectId, 'transcribing')

    try {
      // Ghi tệp tạm với cờ tạo độc quyền ('wx') và quyền 0o600 trên POSIX.
      writeFileSync(tempFilePath, audioBuf, { mode: 0o600, flag: 'wx' })
      if (process.platform !== 'win32') {
        chmodSync(tempFilePath, 0o600)
      }

      if (job.cancelled || controller.signal.aborted) {
        this.emitAudit('cancelled', captureId, projectId, 'cancelled')
        return this.cancelledOutcome(modelCheck.modelId)
      }

      const endpoint = new URL('/v1/voice/transcribe', engineUrl.origin).href
      const res = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${handle.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          audio_path: tempFilePath,
          mime_type: canonicalMime,
          project_id: projectId,
          capture_id: captureId,
          model_id: modelCheck.modelId,
          ...(req.sessionId !== undefined ? { session_id: req.sessionId } : {}),
          ...(typeof req.durationMs === 'number' ? { duration_ms: req.durationMs } : {}),
          ...(modelCheck.modelPath ? { model_path: modelCheck.modelPath } : {}),
          ...(req.language ? { language: req.language } : {})
        }),
        signal: controller.signal
      })

      const isStale =
        job.cancelled
        || controller.signal.aborted
        || (this.projectGeneration.get(projectId) ?? 0) !== startProjectGen
        || (windowId !== null && (this.windowGeneration.get(windowId) ?? 0) !== startWindowGen)

      if (isStale) {
        this.emitAudit('cancelled', captureId, projectId, 'cancelled')
        return this.cancelledOutcome(modelCheck.modelId)
      }

      let payload: Record<string, unknown> = {}
      try {
        payload = (await res.json()) as Record<string, unknown>
      } catch {
        payload = {}
      }

      const errorObj = payload.error && typeof payload.error === 'object' ? (payload.error as Record<string, unknown>) : null
      const errorCode = typeof errorObj?.code === 'string'
        ? errorObj.code
        : typeof payload.code === 'string'
          ? payload.code
          : ''
      const rawStatus = typeof payload.status === 'string'
        ? payload.status
        : typeof payload.state === 'string'
          ? payload.state
          : ''
      const isModelMissing =
        rawStatus === 'model_missing'
        || rawStatus === 'deferred_unavailable'
        || rawStatus === 'runtime_unavailable'
        || payload.deferred_unavailable === true
        || errorCode === 'model_missing'
        || errorCode === 'whisper_model_missing'
        || errorCode === 'deferred_unavailable'
        || errorCode === 'runtime_unavailable'

      if (isModelMissing) {
        this.emitAudit('model_missing', captureId, projectId, 'model_missing')
        return {
          status: 'model_missing',
          model_id: modelCheck.modelId,
          local_only: true,
          temp_file_cleaned: true,
          auto_sent: false,
          logged_draft: false,
          deferred_unavailable: true,
          error_code: errorCode || rawStatus || 'model_missing',
          message: typeof errorObj?.message === 'string'
            ? errorObj.message
            : typeof payload.reason === 'string'
              ? payload.reason
              : 'Thiếu model faster-whisper cục bộ. Đang dùng chế độ gõ văn bản bình thường.'
        }
      }

      if (!res.ok) {
        const errMsg = typeof errorObj?.message === 'string'
          ? errorObj.message
          : `Engine từ chối giải mã giọng nói (HTTP ${res.status}).`
        this.emitAudit('error', captureId, projectId, 'error')
        throw new UserError(errorCode || 'voice_transcribe_failed', errMsg)
      }

      const transcript = typeof payload.transcript === 'string'
        ? payload.transcript
        : typeof payload.text === 'string'
          ? payload.text
          : ''

      const result: VoiceTranscribeResult = {
        capture_id: captureId,
        project_id: projectId,
        ...(req.sessionId !== undefined ? { session_id: req.sessionId } : {}),
        status: 'draft_ready',
        transcript,
        ...(typeof payload.language === 'string' ? { language: payload.language } : req.language ? { language: req.language } : {}),
        model_id: typeof payload.model_id === 'string' ? payload.model_id : modelCheck.modelId,
        ...(typeof payload.duration_ms === 'number'
          ? { duration_ms: payload.duration_ms }
          : typeof req.durationMs === 'number'
            ? { duration_ms: req.durationMs }
            : {}),
        local_only: true,
        temp_file_cleaned: true,
        auto_sent: false,
        logged_draft: false
      }

      const mention: ComposerDraftMentionPayload = {
        mention: '@composer.draft',
        readOnly: true,
        local_only: true,
        auto_sent: false,
        result
      }

      this.emitAudit('completed', captureId, projectId, 'draft_ready')
      return {
        status: 'draft_ready',
        result,
        mention,
        model_id: result.model_id,
        local_only: true,
        temp_file_cleaned: true,
        auto_sent: false,
        logged_draft: false
      }
    } catch (err) {
      if (job.cancelled || controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        this.emitAudit('cancelled', captureId, projectId, 'cancelled')
        return this.cancelledOutcome(modelCheck.modelId)
      }
      this.emitAudit('error', captureId, projectId, 'error')
      throw err
    } finally {
      clearTimeout(timeoutTimer)
      req.signal?.removeEventListener('abort', onExternalAbort)
      this.activeJobs.delete(captureId)
      safeUnlink(tempFilePath)
    }
  }

  /** Kiểm tra trạng thái voice qua Engine cục bộ (`GET /v1/voice/status`). */
  async checkEngineStatus(requestedModelId = DEFAULT_WHISPER_MODEL_ID): Promise<VoiceModelAvailability> {
    const localCheck = this.checkModelAvailability(requestedModelId)
    if (!localCheck.available) return localCheck
    const handle = this.opts.getEngineHandle()
    if (!handle) return localCheck
    const engineUrl = assertLocalEngineBaseUrl(handle.baseUrl)
    const statusParams = new URLSearchParams({ model: localCheck.modelId })
    if (localCheck.modelPath) statusParams.set('model_path', localCheck.modelPath)
    const statusUrl = new URL(`/v1/voice/status?${statusParams}`, engineUrl.origin)
    try {
      const res = await this.fetchImpl(statusUrl.href, {
        method: 'GET',
        headers: { Authorization: `Bearer ${handle.token}` },
        signal: AbortSignal.timeout(5_000)
      })
      if (!res.ok) return { available: false, status: 'model_missing', modelId: localCheck.modelId, modelPath: null }
      const data = (await res.json()) as { available?: boolean; state?: string; deferred_unavailable?: boolean; model_id?: string }
      const available = Boolean(data.available) && data.state === 'ready' && !data.deferred_unavailable
      return {
        available,
        status: available ? 'ready' : 'model_missing',
        modelId: typeof data.model_id === 'string' ? data.model_id : localCheck.modelId,
        modelPath: localCheck.modelPath
      }
    } catch {
      return localCheck
    }
  }

  /** Huỷ một phiên thu âm đang chờ giải mã và xoá ngay tệp tạm của nó. */
  cancelCapture(captureId: string): boolean {
    const job = this.activeJobs.get(captureId)
    if (!job) return false
    job.cancelled = true
    job.controller.abort()
    this.activeJobs.delete(captureId)
    safeUnlink(job.tempFilePath)
    this.notifyEngineCancel(captureId)
    return true
  }

  private notifyEngineCancel(captureId: string): void {
    const handle = this.opts.getEngineHandle()
    if (!handle) return
    try {
      const engineUrl = assertLocalEngineBaseUrl(handle.baseUrl)
      const cancelUrl = new URL(`/v1/voice/transcribe/${encodeURIComponent(captureId)}/cancel`, engineUrl.origin).href
      void this.fetchImpl(cancelUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${handle.token}` },
        signal: AbortSignal.timeout(2_000)
      }).catch(() => {})
    } catch { /* bỏ qua lỗi mạng khi dọn cục bộ */ }
  }

  /** Dọn toàn bộ tác vụ giọng nói và tệp tạm thuộc dự án khi chuyển/đóng dự án. */
  cleanupProjectVoice(projectId: string): number {
    this.projectGeneration.set(projectId, (this.projectGeneration.get(projectId) ?? 0) + 1)
    let cleaned = 0
    for (const [id, job] of this.activeJobs) {
      if (job.projectId !== projectId) continue
      job.cancelled = true
      job.controller.abort()
      this.activeJobs.delete(id)
      safeUnlink(job.tempFilePath)
      this.notifyEngineCancel(id)
      cleaned++
    }
    return cleaned
  }

  /** Dọn toàn bộ tác vụ giọng nói và tệp tạm thuộc một cửa sổ khi đóng/reload cửa sổ. */
  cleanupWindowVoice(windowId: number): number {
    this.windowGeneration.set(windowId, (this.windowGeneration.get(windowId) ?? 0) + 1)
    let cleaned = 0
    for (const [id, job] of this.activeJobs) {
      if (job.windowId !== windowId) continue
      job.cancelled = true
      job.controller.abort()
      this.activeJobs.delete(id)
      safeUnlink(job.tempFilePath)
      this.notifyEngineCancel(id)
      cleaned++
    }
    return cleaned
  }

  /** Dọn mọi tác vụ đang hoạt động (khi tắt ứng dụng). */
  dispose(): void {
    for (const [id, job] of this.activeJobs) {
      job.cancelled = true
      job.controller.abort()
      this.activeJobs.delete(id)
      safeUnlink(job.tempFilePath)
    }
  }

  get activeCount(): number {
    return this.activeJobs.size
  }

  private cancelledOutcome(modelId: string): VoiceDictationOutcome {
    return {
      status: 'cancelled',
      model_id: modelId,
      local_only: true,
      temp_file_cleaned: true,
      auto_sent: false,
      logged_draft: false
    }
  }

  private emitAudit(
    event: 'started' | 'completed' | 'cancelled' | 'model_missing' | 'error',
    captureId: string,
    projectId: string,
    status: string
  ): void {
    this.opts.onAuditEvent?.({ event, captureId, projectId, status })
  }
}
