import { type CSSProperties, type MutableRefObject, useEffect, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import {
  VoiceCaptureController,
  type VoiceCaptureSnapshot,
  type VoiceCaptureTranscribeParams,
  type VoiceDraftReadyPayload,
  type VoiceTranscribeResponseLike
} from './voiceCapture'

export type { VoiceDraftReadyPayload, VoiceTranscribeResponseLike }

export interface VoiceDraftButtonProps {
  projectId: string
  sessionId?: string | null
  disabled?: boolean
  modelStatus?: 'ready' | 'model_missing' | 'checking'
  modelId?: string
  /** Chỉ điền kết quả vào bản nháp soạn tin (`@composer.draft`); tuyệt đối không tự gửi. */
  onDraftReady: (payload: VoiceDraftReadyPayload) => void
  onTranscribe?: (params: VoiceCaptureTranscribeParams, signal: AbortSignal) => Promise<VoiceTranscribeResponseLike>
  onCancelRemote?: (captureId: string, projectId: string) => Promise<void> | void
  onCleanupProject?: (projectId: string) => Promise<void> | void
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  createRecorder?: (stream: MediaStream, options?: MediaRecorderOptions) => MediaRecorder
  /** Cho phép phím tắt của AgentPanel bật/tắt nhanh ghi âm cục bộ. */
  toggleRef?: MutableRefObject<(() => void) | null>
}

function MicIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3M8.5 21h7" />
    </svg>
  )
}

function StopIcon({ size = 12 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="2.5" />
    </svg>
  )
}

function CloseIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  )
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

const pillBaseStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '6px',
  flex: 'none'
}

const floatingNoticeStyle: CSSProperties = {
  boxSizing: 'border-box',
  zIndex: 8
}

const activeBarStyle: CSSProperties = {
  display: 'inline-flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '6px',
  minWidth: 0,
  maxWidth: '100%',
  padding: '3px 8px',
  borderRadius: '14px',
  border: '1px solid var(--color-border)',
  background: 'var(--color-surface)',
  color: 'var(--color-text)',
  fontSize: '12px'
}

const recordingDotStyle: CSSProperties = {
  width: '8px',
  height: '8px',
  borderRadius: '50%',
  background: 'var(--color-error-red)',
  flex: 'none'
}

const actionChipStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '4px',
  height: '22px',
  padding: '0 8px',
  borderRadius: '11px',
  border: '1px solid var(--color-border)',
  background: 'var(--panel)',
  color: 'var(--color-text)',
  fontSize: '11px',
  cursor: 'pointer'
}

const alertBannerStyle: CSSProperties = {
  display: 'inline-flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '6px',
  minWidth: 0,
  maxWidth: '100%',
  padding: '4px 8px',
  borderRadius: '8px',
  border: '1px solid var(--color-error-red)',
  background: 'var(--error-soft)',
  color: 'var(--color-error-red)',
  fontSize: '11.5px'
}

const deferredBannerStyle: CSSProperties = {
  display: 'inline-flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '6px',
  minWidth: 0,
  maxWidth: '100%',
  padding: '3px 8px',
  borderRadius: '8px',
  border: '1px solid var(--color-border)',
  background: 'var(--amber-soft)',
  color: 'var(--amber)',
  fontSize: '11px'
}

const draftReadyBannerStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '6px',
  minWidth: 0,
  maxWidth: '100%',
  padding: '3px 8px',
  borderRadius: '8px',
  border: '1px solid var(--color-border)',
  background: 'var(--success-soft)',
  color: 'var(--green)',
  fontSize: '11px'
}

/**
 * Nút nhập giọng nói cục bộ cho composer (`G051` / `K09` — `@composer.draft`).
 * - Chỉ xin mic khi người dùng bấm nút.
 * - Dừng 100% track mic & dọn tệp tạm khi dừng, bấm Huỷ, Escape, đổi dự án, unmount hoặc `beforeunload`.
 * - Điền transcript vào ô nháp (`onDraftReady`), tuyệt đối không tự gửi (`auto_sent: false`).
 * - Khi thiếu model Whisper cục bộ hoặc thiếu micro: hiện trạng thái `Hoãn có điều kiện` an toàn, không crash.
 */
export function VoiceDraftButton({
  projectId,
  sessionId = null,
  disabled = false,
  modelStatus = 'ready',
  modelId = 'small',
  onDraftReady,
  onTranscribe,
  onCancelRemote,
  onCleanupProject,
  getUserMedia,
  createRecorder,
  toggleRef
}: VoiceDraftButtonProps) {
  const callbacksRef = useRef({
    onDraftReady,
    onTranscribe,
    onCancelRemote,
    onCleanupProject,
    getUserMedia,
    createRecorder,
    modelStatus,
    modelId,
    sessionId
  })
  callbacksRef.current = {
    onDraftReady,
    onTranscribe,
    onCancelRemote,
    onCleanupProject,
    getUserMedia,
    createRecorder,
    modelStatus,
    modelId,
    sessionId
  }

  const controllerRef = useRef<VoiceCaptureController | null>(null)
  const [snap, setSnap] = useState<VoiceCaptureSnapshot>(() => ({
    status: modelStatus === 'model_missing' ? 'model_missing' : 'idle',
    captureId: null,
    projectId,
    sessionId,
    durationMs: 0,
    error: null,
    deferredReason: modelStatus === 'model_missing' ? 'model_missing' : null
  }))
  const [elapsedMs, setElapsedMs] = useState(0)
  const [missingNoticeOpen, setMissingNoticeOpen] = useState(false)

  useEffect(() => {
    const initial = callbacksRef.current
    const ctrl = new VoiceCaptureController({
      projectId,
      sessionId: initial.sessionId,
      modelId: initial.modelId,
      initialModelStatus: initial.modelStatus,
      onDraftReady: (payload) => callbacksRef.current.onDraftReady(payload),
      onTranscribe: initial.onTranscribe
        ? (params, signal) => {
            const fn = callbacksRef.current.onTranscribe
            if (!fn) return Promise.reject(new Error('onTranscribe unavailable'))
            return fn(params, signal)
          }
        : undefined,
      onCancelRemote: (captureId, pid) => callbacksRef.current.onCancelRemote?.(captureId, pid),
      onCleanupProject: (pid) => callbacksRef.current.onCleanupProject?.(pid),
      getUserMedia: initial.getUserMedia
        ? (constraints) => {
            const fn = callbacksRef.current.getUserMedia
            if (!fn) return Promise.reject(new Error('getUserMedia unavailable'))
            return fn(constraints)
          }
        : undefined,
      createRecorder: initial.createRecorder
        ? (stream, options) => {
            const fn = callbacksRef.current.createRecorder
            if (!fn) throw new Error('createRecorder unavailable')
            return fn(stream, options)
          }
        : undefined
    })
    controllerRef.current = ctrl
    setSnap(ctrl.snapshot())
    setElapsedMs(0)
    setMissingNoticeOpen(false)
    const unsubscribe = ctrl.subscribe((next) => {
      setSnap(next)
      if (next.status !== 'recording') setElapsedMs(next.durationMs)
    })

    const handleBeforeUnload = (): void => {
      ctrl.dispose()
    }
    window.addEventListener('beforeunload', handleBeforeUnload)

    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
      unsubscribe()
      ctrl.dispose()
      if (controllerRef.current === ctrl) {
        controllerRef.current = null
      }
    }
  }, [projectId])

  const hasTranscribe = Boolean(onTranscribe)
  const hasGetUserMedia = Boolean(getUserMedia)
  const hasCreateRecorder = Boolean(createRecorder)

  useEffect(() => {
    controllerRef.current?.updateOptions({
      sessionId,
      modelId,
      initialModelStatus: modelStatus,
      onTranscribe: hasTranscribe
        ? (params, signal) => {
            const fn = callbacksRef.current.onTranscribe
            if (!fn) return Promise.reject(new Error('onTranscribe unavailable'))
            return fn(params, signal)
          }
        : undefined,
      onCancelRemote: (captureId, pid) => callbacksRef.current.onCancelRemote?.(captureId, pid),
      onCleanupProject: (pid) => callbacksRef.current.onCleanupProject?.(pid),
      getUserMedia: hasGetUserMedia
        ? (constraints) => {
            const fn = callbacksRef.current.getUserMedia
            if (!fn) return Promise.reject(new Error('getUserMedia unavailable'))
            return fn(constraints)
          }
        : undefined,
      createRecorder: hasCreateRecorder
        ? (stream, options) => {
            const fn = callbacksRef.current.createRecorder
            if (!fn) throw new Error('createRecorder unavailable')
            return fn(stream, options)
          }
        : undefined
    })
  }, [sessionId, modelId, modelStatus, hasTranscribe, hasGetUserMedia, hasCreateRecorder])

  useEffect(() => {
    if (snap.status !== 'recording') return
    const started = Date.now()
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - started)
    }, 500)
    return () => {
      window.clearInterval(timer)
    }
  }, [snap.status])

  const isActive = snap.status === 'requesting_mic' || snap.status === 'recording' || snap.status === 'transcribing'

  useEscapeLayer(ESCAPE_PRIORITY.FULLSCREEN, isActive, () => {
    controllerRef.current?.cancel()
  })

  const isModelMissing = snap.status === 'model_missing' || modelStatus === 'model_missing'
  const isCheckingModel = modelStatus === 'checking'

  useEffect(() => {
    if (!isModelMissing) setMissingNoticeOpen(false)
  }, [isModelMissing])

  const containerRef = useRef<HTMLDivElement>(null)

  useEscapeLayer(ESCAPE_PRIORITY.MENU, missingNoticeOpen, () => {
    setMissingNoticeOpen(false)
  })

  useEffect(() => {
    if (!missingNoticeOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Node && containerRef.current?.contains(target)) return
      setMissingNoticeOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
    }
  }, [missingNoticeOpen])

  useEffect(() => {
    if (!toggleRef) return
    toggleRef.current = () => {
      if (disabled || isCheckingModel) return
      if (snap.status === 'recording') {
        void controllerRef.current?.stopAndTranscribe()
        return
      }
      if (snap.status === 'requesting_mic' || snap.status === 'transcribing') {
        controllerRef.current?.cancel()
        return
      }
      if (isModelMissing) {
        setMissingNoticeOpen((v) => !v)
        return
      }
      void controllerRef.current?.start()
    }
    return () => {
      if (toggleRef.current) toggleRef.current = null
    }
  }, [toggleRef, disabled, isCheckingModel, isModelMissing, snap.status])

  return (
    <div ref={containerRef} className="agent-voice-draft" style={pillBaseStyle}>
      {snap.status === 'requesting_mic' && (
        <div style={activeBarStyle} role="status" aria-live="polite">
          <span>{tr('Đang xin quyền micro…')}</span>
          <button
            type="button"
            style={actionChipStyle}
            aria-label={tr('Hủy xin quyền micro')}
            onClick={() => controllerRef.current?.cancel()}
          >
            {tr('Hủy')}
          </button>
        </div>
      )}

      {snap.status === 'recording' && (
        <div style={activeBarStyle} role="status" aria-live="polite">
          <span style={recordingDotStyle} aria-hidden="true" />
          <span>{tr('Đang thu âm')} {formatDuration(elapsedMs)}</span>
          <button
            type="button"
            style={{ ...actionChipStyle, background: 'var(--accent-soft)', color: 'var(--blue)' }}
            aria-label={tr('Dừng thu âm và chuyển chữ')}
            onClick={() => { void controllerRef.current?.stopAndTranscribe() }}
          >
            <StopIcon size={10} />
            {tr('Dừng')}
          </button>
          <button
            type="button"
            style={actionChipStyle}
            aria-label={tr('Hủy thu âm')}
            onClick={() => controllerRef.current?.cancel()}
          >
            <CloseIcon size={10} />
            {tr('Hủy')}
          </button>
        </div>
      )}

      {snap.status === 'transcribing' && (
        <div style={activeBarStyle} role="status" aria-live="polite">
          <span>{tr('Đang chuyển giọng nói cục bộ…')}</span>
          <button
            type="button"
            style={actionChipStyle}
            aria-label={tr('Hủy chuyển giọng nói')}
            onClick={() => controllerRef.current?.cancel()}
          >
            <CloseIcon size={10} />
            {tr('Hủy')}
          </button>
        </div>
      )}

      {!isActive && (
        <button
          type="button"
          className="agent-round"
          aria-label={tr('Nhập bằng giọng nói')}
          aria-pressed={isModelMissing ? missingNoticeOpen : false}
          aria-disabled={isModelMissing || undefined}
          style={isModelMissing ? { opacity: 0.55 } : undefined}
          title={
            isModelMissing
              ? tr('Hoãn có điều kiện: thiếu model faster-whisper cục bộ. Hãy gõ văn bản bình thường.')
              : isCheckingModel
                ? tr('Đang kiểm tra model giọng nói cục bộ…')
                : tr('Nhập bằng giọng nói (cục bộ, không tự gửi)')
          }
          disabled={disabled || isCheckingModel}
          onClick={() => {
            if (isModelMissing) {
              setMissingNoticeOpen((v) => !v)
              return
            }
            void controllerRef.current?.start()
          }}
        >
          <MicIcon size={15} />
        </button>
      )}

      {isModelMissing && missingNoticeOpen && (
        <div className="agent-voice-notice" style={{ ...deferredBannerStyle, ...floatingNoticeStyle }} role="status">
          <span>{tr('Hoãn có điều kiện: thiếu model faster-whisper cục bộ. Hãy gõ văn bản bình thường.')}</span>
          <button
            type="button"
            className="agent-icon-button"
            aria-label={tr('Đóng thông báo giọng nói')}
            onClick={() => setMissingNoticeOpen(false)}
            style={{ width: '18px', height: '18px', color: 'currentColor', flex: 'none' }}
          >
            <CloseIcon size={10} />
          </button>
        </div>
      )}

      {snap.status === 'draft_ready' && (
        <span className="agent-voice-notice" style={{ ...draftReadyBannerStyle, ...floatingNoticeStyle }} role="status">
          {tr('Đã điền @composer.draft — kiểm tra rồi bấm Gửi')}
        </span>
      )}

      {snap.status === 'error' && snap.error && (
        <div className="agent-voice-notice" style={{ ...alertBannerStyle, ...floatingNoticeStyle }} role="alert">
          <span>{snap.error}</span>
          <button
            type="button"
            className="agent-icon-button"
            aria-label={tr('Đóng thông báo lỗi micro')}
            onClick={() => controllerRef.current?.dismissError()}
            style={{ width: '18px', height: '18px', color: 'currentColor', flex: 'none' }}
          >
            <CloseIcon size={10} />
          </button>
        </div>
      )}
    </div>
  )
}
