import type { ComposerDraftMentionPayload } from '@nexgraph/contracts/agent-types'
import type { VoiceTranscribeResult, VoiceTranscribeStatus } from '@nexgraph/contracts/m5-extensions'
import { tr } from '../../i18n/strings'

export type VoiceCaptureUiStatus = VoiceTranscribeStatus | 'model_missing'
export type VoiceDeferredReason = 'model_missing' | 'mic_unavailable' | 'mic_denied' | null

export interface VoiceCaptureTranscribeParams {
  captureId: string
  projectId: string
  sessionId?: string | null
  audioBuffer: ArrayBuffer
  mimeType: string
  durationMs: number
  modelId: string
}

export interface VoiceTranscribeResponseLike {
  status?: VoiceCaptureUiStatus | 'deferred_unavailable' | 'runtime_unavailable'
  state?: string
  deferred_unavailable?: boolean
  result?: VoiceTranscribeResult
  mention?: ComposerDraftMentionPayload
  transcript?: string
  language?: string
  model_id?: string
  duration_ms?: number
  message?: string
  error_code?: string
}

export interface VoiceDraftReadyPayload {
  result: VoiceTranscribeResult
  mention: ComposerDraftMentionPayload
}

export interface VoiceCaptureSnapshot {
  status: VoiceCaptureUiStatus
  captureId: string | null
  projectId: string
  sessionId: string | null
  durationMs: number
  error: string | null
  deferredReason: VoiceDeferredReason
}

export interface VoiceCaptureControllerOptions {
  projectId: string
  sessionId?: string | null
  modelId?: string
  initialModelStatus?: 'ready' | 'model_missing' | 'checking'
  onDraftReady: (payload: VoiceDraftReadyPayload) => void
  onTranscribe?: (params: VoiceCaptureTranscribeParams, signal: AbortSignal) => Promise<VoiceTranscribeResponseLike>
  onCancelRemote?: (captureId: string, projectId: string) => Promise<void> | void
  onCleanupProject?: (projectId: string) => Promise<void> | void
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  createRecorder?: (stream: MediaStream, options?: MediaRecorderOptions) => MediaRecorder
}

const PREFERRED_AUDIO_MIMES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/wav'
] as const

export function pickAudioMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return 'audio/webm'
  }
  for (const mime of PREFERRED_AUDIO_MIMES) {
    if (MediaRecorder.isTypeSupported(mime)) return mime
  }
  return 'audio/webm'
}

/** Dừng 100% track của MediaStream, bảo đảm các track còn lại vẫn được stop dù một track ném lỗi. */
export function stopMediaStreamTracks(stream: MediaStream | null | undefined): number {
  if (!stream) return 0
  const tracks = new Set<MediaStreamTrack>()
  try {
    for (const track of stream.getTracks?.() ?? []) tracks.add(track)
  } catch { /* bỏ qua lỗi liệt kê track */ }
  try {
    for (const track of stream.getAudioTracks?.() ?? []) tracks.add(track)
  } catch { /* bỏ qua lỗi liệt kê audio track */ }

  let stopped = 0
  for (const track of tracks) {
    try {
      track.stop()
      stopped++
    } catch { /* tiếp tục dừng các track còn lại */ }
  }
  return stopped
}

export function classifyMicError(err: unknown): { reason: VoiceDeferredReason; message: string } {
  const name = err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return {
      reason: 'mic_denied',
      message: tr('Chưa có quyền dùng micro — Hoãn có điều kiện. Bạn vẫn có thể gõ yêu cầu bằng bàn phím.')
    }
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'NotReadableError' || name === 'TrackStartError') {
    return {
      reason: 'mic_unavailable',
      message: tr('Không tìm thấy hoặc không mở được micro — Hoãn có điều kiện. Hãy gõ văn bản bình thường.')
    }
  }
  return {
    reason: null,
    message: tr('Không thu âm được giọng nói. Vui lòng thử lại hoặc gõ trực tiếp.')
  }
}

function createCaptureId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `voice_${crypto.randomUUID()}`
  }
  return `voice_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function normalizeDraftPayload(
  raw: VoiceTranscribeResponseLike,
  fallback: { captureId: string; projectId: string; sessionId: string | null; modelId: string; durationMs: number }
): VoiceDraftReadyPayload {
  const base = raw.result ?? raw.mention?.result
  const transcript = base?.transcript ?? raw.transcript ?? ''
  const result: VoiceTranscribeResult = {
    capture_id: base?.capture_id ?? fallback.captureId,
    project_id: base?.project_id ?? fallback.projectId,
    ...(base?.session_id !== undefined
      ? { session_id: base.session_id }
      : fallback.sessionId !== null
        ? { session_id: fallback.sessionId }
        : {}),
    status: 'draft_ready',
    transcript,
    ...(base?.language ?? raw.language ? { language: base?.language ?? raw.language } : {}),
    model_id: base?.model_id ?? raw.model_id ?? fallback.modelId,
    duration_ms: base?.duration_ms ?? raw.duration_ms ?? fallback.durationMs,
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
  return { result, mention }
}

/**
 * Bộ điều khiển vòng đời thu âm cục bộ trong Renderer (G051 / K09).
 * - Chỉ xin quyền micro khi người dùng bấm nút thu âm.
 * - Dừng 100% mic track ngay khi dừng thu, khi bấm Huỷ, khi unmount, khi đổi projectId hoặc `beforeunload`.
 * - Chặn hoàn toàn kết quả giải mã đến muộn sau khi huỷ / đổi dự án.
 * - Không bao giờ tự gửi (`auto_sent: false`) hay ghi transcript ra log.
 */
export class VoiceCaptureController {
  private status: VoiceCaptureUiStatus
  private captureId: string | null = null
  private projectId: string
  private sessionId: string | null
  private modelId: string
  private durationMs = 0
  private error: string | null = null
  private deferredReason: VoiceDeferredReason = null

  private stream: MediaStream | null = null
  private recorder: MediaRecorder | null = null
  private chunks: Blob[] = []
  private abortController: AbortController | null = null
  private generation = 0
  private startedAt = 0
  private disposed = false
  private mimeType = 'audio/webm'
  private stopResolver: (() => void) | null = null
  private readonly listeners = new Set<(snap: VoiceCaptureSnapshot) => void>()

  constructor(private opts: VoiceCaptureControllerOptions) {
    this.projectId = opts.projectId
    this.sessionId = opts.sessionId ?? null
    this.modelId = opts.modelId ?? 'small'
    this.status = opts.initialModelStatus === 'model_missing' ? 'model_missing' : 'idle'
    if (this.status === 'model_missing') {
      this.deferredReason = 'model_missing'
    }
  }

  updateOptions(next: Partial<VoiceCaptureControllerOptions>): void {
    this.opts = { ...this.opts, ...next }
    if (next.modelId) this.modelId = next.modelId
    if (next.initialModelStatus === 'model_missing' && this.status === 'idle') {
      this.status = 'model_missing'
      this.deferredReason = 'model_missing'
      this.emit()
    } else if (next.initialModelStatus === 'ready' && this.status === 'model_missing') {
      this.status = 'idle'
      this.deferredReason = null
      this.error = null
      this.emit()
    }
  }

  snapshot(): VoiceCaptureSnapshot {
    return {
      status: this.status,
      captureId: this.captureId,
      projectId: this.projectId,
      sessionId: this.sessionId,
      durationMs: this.durationMs,
      error: this.error,
      deferredReason: this.deferredReason
    }
  }

  subscribe(listener: (snap: VoiceCaptureSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    const snap = this.snapshot()
    for (const listener of this.listeners) listener(snap)
  }

  /** Bắt đầu thu âm theo thao tác bấm nút tường minh của người dùng. */
  async start(): Promise<void> {
    if (this.disposed) return
    if (this.status === 'requesting_mic' || this.status === 'recording' || this.status === 'transcribing') return
    if (this.opts.initialModelStatus === 'model_missing' || this.status === 'model_missing') {
      this.status = 'model_missing'
      this.deferredReason = 'model_missing'
      this.error = tr('Thiếu model faster-whisper cục bộ — Hoãn có điều kiện. Hãy gõ văn bản bình thường.')
      this.emit()
      return
    }

    const requestMic = this.opts.getUserMedia
      ?? (typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia
        ? (constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints)
        : null)

    if (!requestMic || (typeof MediaRecorder === 'undefined' && !this.opts.createRecorder)) {
      this.status = 'error'
      this.deferredReason = 'mic_unavailable'
      this.error = tr('Trình duyệt hoặc thiết bị chưa hỗ trợ thu âm micro — Hoãn có điều kiện.')
      this.emit()
      return
    }

    const myGen = ++this.generation
    const captureId = createCaptureId()
    this.captureId = captureId
    this.durationMs = 0
    this.error = null
    this.deferredReason = null
    this.chunks = []
    this.status = 'requesting_mic'
    this.emit()

    let acquiredStream: MediaStream
    try {
      acquiredStream = await requestMic({ audio: true })
    } catch (err) {
      if (this.disposed || myGen !== this.generation) return
      const classified = classifyMicError(err)
      this.captureId = null
      this.status = 'error'
      this.deferredReason = classified.reason
      this.error = classified.message
      this.emit()
      return
    }

    // Nếu người dùng huỷ / đổi dự án / đóng cửa sổ trong lúc chờ cấp quyền mic -> tắt 100% track ngay.
    if (this.disposed || myGen !== this.generation) {
      stopMediaStreamTracks(acquiredStream)
      return
    }

    this.stream = acquiredStream
    this.mimeType = pickAudioMimeType()

    let recorder: MediaRecorder
    try {
      recorder = this.opts.createRecorder
        ? this.opts.createRecorder(acquiredStream, { mimeType: this.mimeType })
        : new MediaRecorder(acquiredStream, { mimeType: this.mimeType })
    } catch (err) {
      stopMediaStreamTracks(acquiredStream)
      this.stream = null
      this.captureId = null
      const classified = classifyMicError(err)
      this.status = 'error'
      this.deferredReason = classified.reason
      this.error = classified.message
      this.emit()
      return
    }

    this.recorder = recorder
    recorder.ondataavailable = (event: BlobEvent) => {
      if (myGen !== this.generation || this.disposed) return
      if (event.data && event.data.size > 0) {
        this.chunks.push(event.data)
      }
    }
    recorder.onerror = () => {
      if (myGen !== this.generation || this.disposed) return
      this.cleanupLocalMedia()
      this.status = 'error'
      this.error = tr('Quá trình thu âm gặp sự cố. Đã dừng micro an toàn.')
      this.emit()
    }
    recorder.onstop = () => {
      const resolve = this.stopResolver
      this.stopResolver = null
      resolve?.()
    }

    this.startedAt = Date.now()
    this.status = 'recording'
    this.emit()
    recorder.start()
  }

  /** Dừng ghi âm, giải phóng ngay 100% mic track rồi gọi chuyển chữ cục bộ để điền nháp (không auto-send). */
  async stopAndTranscribe(): Promise<void> {
    if (this.disposed || this.status !== 'recording' || !this.captureId) return

    const myGen = this.generation
    const activeCaptureId = this.captureId
    const activeProjectId = this.projectId
    const activeSessionId = this.sessionId
    const elapsed = Math.max(0, Date.now() - this.startedAt)
    this.durationMs = elapsed

    const rec = this.recorder
    if (rec && rec.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        this.stopResolver = resolve
        try {
          rec.stop()
        } catch {
          this.stopResolver = null
          resolve()
        }
      })
    }

    // Dừng 100% track micro ngay lập tức trước khi chuyển chữ (không giữ mic mở trong lúc chờ Whisper).
    const activeStream = this.stream
    this.stream = null
    this.recorder = null
    stopMediaStreamTracks(activeStream)

    if (this.disposed || myGen !== this.generation) {
      this.chunks = []
      return
    }

    const mime = rec?.mimeType || this.mimeType || 'audio/webm'
    const blob = new Blob(this.chunks, { type: mime })
    this.chunks = []

    if (blob.size === 0) {
      this.captureId = null
      this.status = 'error'
      this.error = tr('Không ghi nhận được âm thanh nào. Hãy thử nói lại gần micro hơn.')
      this.emit()
      return
    }

    const transcribe = this.opts.onTranscribe
    if (!transcribe) {
      this.captureId = null
      this.status = 'model_missing'
      this.deferredReason = 'model_missing'
      this.error = tr('Dịch vụ chuyển giọng nói cục bộ chưa sẵn sàng — Hoãn có điều kiện.')
      this.emit()
      return
    }

    this.status = 'transcribing'
    this.emit()

    const controller = new AbortController()
    this.abortController = controller

    try {
      const audioBuffer = await blob.arrayBuffer()
      if (this.disposed || myGen !== this.generation || controller.signal.aborted) return

      const response = await transcribe(
        {
          captureId: activeCaptureId,
          projectId: activeProjectId,
          sessionId: activeSessionId,
          audioBuffer,
          mimeType: mime,
          durationMs: elapsed,
          modelId: this.modelId
        },
        controller.signal
      )

      // Kiểm tra lại generation sau await: huỷ / đổi projectId / unmount không được điền draft trễ!
      if (this.disposed || myGen !== this.generation || controller.signal.aborted) return

      const status = response.status ?? (response.state as VoiceTranscribeResponseLike['status'])
      const isModelMissing =
        status === 'model_missing'
        || status === 'deferred_unavailable'
        || status === 'runtime_unavailable'
        || response.deferred_unavailable === true
        || response.error_code === 'model_missing'

      if (isModelMissing) {
        this.abortController = null
        this.captureId = null
        this.status = 'model_missing'
        this.deferredReason = 'model_missing'
        this.error = response.message || tr('Thiếu model faster-whisper cục bộ — Hoãn có điều kiện. Hãy gõ văn bản bình thường.')
        this.emit()
        return
      }

      if (status === 'cancelled') {
        this.abortController = null
        this.captureId = null
        this.status = 'cancelled'
        this.emit()
        return
      }

      if (status === 'error') {
        this.abortController = null
        this.captureId = null
        this.status = 'error'
        this.error = response.message || tr('Chuyển giọng nói thất bại. Bạn vẫn có thể gõ văn bản bình thường.')
        this.emit()
        return
      }

      const payload = normalizeDraftPayload(response, {
        captureId: activeCaptureId,
        projectId: activeProjectId,
        sessionId: activeSessionId,
        modelId: this.modelId,
        durationMs: elapsed
      })

      this.abortController = null
      this.captureId = null
      this.status = 'draft_ready'
      this.error = null
      this.emit()

      // Chỉ điền vào ô nháp soạn tin; TUYỆT ĐỐI KHÔNG tự gửi (auto_sent: false).
      this.opts.onDraftReady(payload)
    } catch (err) {
      if (this.disposed || myGen !== this.generation || controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return
      }
      this.abortController = null
      this.captureId = null
      this.status = 'error'
      this.error = err instanceof Error && err.message ? err.message : tr('Chuyển giọng nói thất bại. Bạn vẫn có thể gõ văn bản bình thường.')
      this.emit()
    }
  }

  /** Huỷ thu âm / giải mã hiện tại, tắt 100% mic tracks và báo Main xoá tệp tạm. */
  cancel(): void {
    const activeCaptureId = this.captureId
    const activeProjectId = this.projectId
    this.generation++
    this.abortController?.abort()
    this.abortController = null
    this.cleanupLocalMedia()
    this.captureId = null
    this.error = null

    if (activeCaptureId) {
      void Promise.resolve(this.opts.onCancelRemote?.(activeCaptureId, activeProjectId)).catch(() => {})
    }

    if (this.status !== 'model_missing') {
      this.status = 'cancelled'
    }
    this.emit()
  }

  /** Xoá thông báo lỗi để quay về trạng thái nghỉ. */
  dismissError(): void {
    if (this.status === 'error' || this.status === 'cancelled' || this.status === 'draft_ready') {
      this.error = null
      this.deferredReason = null
      this.status = this.opts.initialModelStatus === 'model_missing' ? 'model_missing' : 'idle'
      this.emit()
    }
  }

  /** Đổi dự án: huỷ phiên thu âm đang chạy, dừng 100% mic tracks và báo Main dọn tệp tạm của dự án cũ. */
  switchProject(nextProjectId: string, nextSessionId?: string | null): void {
    const prevProjectId = this.projectId
    const prevCaptureId = this.captureId
    if (prevProjectId === nextProjectId) {
      this.sessionId = nextSessionId ?? null
      return
    }
    this.generation++
    this.abortController?.abort()
    this.abortController = null
    this.cleanupLocalMedia()
    this.captureId = null
    this.error = null
    this.durationMs = 0

    if (prevCaptureId) {
      void Promise.resolve(this.opts.onCancelRemote?.(prevCaptureId, prevProjectId)).catch(() => {})
    }
    void Promise.resolve(this.opts.onCleanupProject?.(prevProjectId)).catch(() => {})

    this.projectId = nextProjectId
    this.sessionId = nextSessionId ?? null
    this.status = this.opts.initialModelStatus === 'model_missing' ? 'model_missing' : 'idle'
    this.deferredReason = this.status === 'model_missing' ? 'model_missing' : null
    this.emit()
  }

  /** Dọn toàn bộ tài nguyên khi unmount hoặc đóng/reload cửa sổ (`beforeunload`). */
  dispose(): void {
    if (this.disposed) return
    const activeCaptureId = this.captureId
    const activeProjectId = this.projectId
    this.disposed = true
    this.generation++
    this.abortController?.abort()
    this.abortController = null
    this.cleanupLocalMedia()
    this.captureId = null

    if (activeCaptureId) {
      void Promise.resolve(this.opts.onCancelRemote?.(activeCaptureId, activeProjectId)).catch(() => {})
    }
    void Promise.resolve(this.opts.onCleanupProject?.(activeProjectId)).catch(() => {})
  }

  private cleanupLocalMedia(): void {
    const rec = this.recorder
    this.recorder = null
    if (rec) {
      rec.ondataavailable = null
      rec.onerror = null
      rec.onstop = null
      if (rec.state !== 'inactive') {
        try { rec.stop() } catch { /* bỏ qua khi huỷ */ }
      }
    }
    const resolver = this.stopResolver
    this.stopResolver = null
    resolver?.()

    const stream = this.stream
    this.stream = null
    stopMediaStreamTracks(stream)
    this.chunks = []
  }
}
