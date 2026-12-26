// @vitest-environment jsdom
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VoiceDictationService } from '../../../../main/features/agent/voice-dictation'
import { VoiceDraftButton, type VoiceDraftReadyPayload } from './VoiceDraftButton'

const tempDirs: string[] = []
function mkVoiceTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ng-voice-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

interface MockStreamHandle {
  stream: MediaStream
  tracks: Array<{ stop: ReturnType<typeof vi.fn> }>
}

function createMockMediaStream(trackCount = 2): MockStreamHandle {
  const tracks = Array.from({ length: trackCount }, () => ({ stop: vi.fn() }))
  const stream = {
    getTracks: () => tracks as unknown as MediaStreamTrack[],
    getAudioTracks: () => tracks as unknown as MediaStreamTrack[]
  } as unknown as MediaStream
  return { stream, tracks }
}

interface MockRecorderHandle {
  recorder: MediaRecorder
  emitChunk: (data?: Blob) => void
}

function createMockRecorder(mimeType = 'audio/webm'): MockRecorderHandle {
  let state: RecordingState = 'inactive'
  const rec: {
    state: RecordingState
    mimeType: string
    ondataavailable: ((ev: BlobEvent) => void) | null
    onerror: ((ev: Event) => void) | null
    onstop: ((ev: Event) => void) | null
    start: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
  } = {
    get state() {
      return state
    },
    set state(v: RecordingState) {
      state = v
    },
    mimeType,
    ondataavailable: null,
    onerror: null,
    onstop: null,
    start: vi.fn(() => {
      state = 'recording'
    }),
    stop: vi.fn(() => {
      if (state === 'inactive') return
      state = 'inactive'
      rec.ondataavailable?.({
        data: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3])], { type: mimeType })
      } as BlobEvent)
      rec.onstop?.(new Event('stop'))
    })
  }
  return {
    recorder: rec as unknown as MediaRecorder,
    emitChunk: (blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: mimeType })) => {
      rec.ondataavailable?.({ data: blob } as BlobEvent)
    }
  }
}

describe('G051 VoiceDictationService (Main)', () => {
  it('ghi file tạm 0o600, gọi Engine cục bộ /v1/voice/transcribe, unlink trong finally và không log draft', async () => {
    const dir = mkVoiceTmp()
    const secretDraft = 'mở hàm xác nhận thanh toán confirmPayment'
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const auditEvents: Array<Record<string, unknown>> = []

    let seenAudioPath = ''
    let seenModeOnPosix: number | null = null
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { audio_path: string }
      seenAudioPath = body.audio_path
      expect(existsSync(seenAudioPath)).toBe(true)
      if (process.platform !== 'win32') {
        seenModeOnPosix = statSync(seenAudioPath).mode & 0o777
      }
      return new Response(
        JSON.stringify({
          status: 'draft_ready',
          transcript: secretDraft,
          language: 'vi',
          model_id: 'small'
        }),
        { status: 200 }
      )
    })

    const service = new VoiceDictationService({
      tempDir: dir,
      getEngineHandle: () => ({
        baseUrl: 'http://127.0.0.1:43210',
        token: 'tok-local',
        pid: 123,
        stop: async () => {},
        onExit: () => {}
      }),
      modelManager: {
        list: () => [{
          name: 'small',
          sizeMb: 465,
          bundled: true,
          installed: true,
          isDefault: true,
          path: '/models/whisper/small',
          sha256: 'a'.repeat(64),
          downloadable: true
        }]
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
      onAuditEvent: (meta) => auditEvents.push(meta)
    })

    const outcome = await service.transcribe({
      projectId: 'proj-1',
      captureId: 'cap-1',
      sessionId: 'ses-1',
      audio: new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]),
      mimeType: 'audio/wav',
      durationMs: 1200,
      windowId: 7
    })

    expect(outcome.status).toBe('draft_ready')
    expect(outcome.local_only).toBe(true)
    expect(outcome.temp_file_cleaned).toBe(true)
    expect(outcome.auto_sent).toBe(false)
    expect(outcome.logged_draft).toBe(false)
    expect(outcome.result?.transcript).toBe(secretDraft)
    expect(outcome.mention).toMatchObject({
      mention: '@composer.draft',
      readOnly: true,
      local_only: true,
      auto_sent: false
    })
    if (process.platform !== 'win32') {
      expect(seenModeOnPosix).toBe(0o600)
    }
    // Tệp tạm phải bị xoá sạch trong finally
    expect(existsSync(seenAudioPath)).toBe(false)
    expect(readdirSync(dir)).toEqual([])
    expect(service.activeCount).toBe(0)

    // Tuyệt đối không ghi draft ra console hay audit log
    const allLogs = [
      ...logSpy.mock.calls.flat(),
      ...infoSpy.mock.calls.flat(),
      ...warnSpy.mock.calls.flat(),
      ...errorSpy.mock.calls.flat(),
      ...auditEvents.map((e) => JSON.stringify(e))
    ].join(' ')
    expect(allLogs).not.toContain(secretDraft)
    expect(allLogs).not.toContain('confirmPayment')
  })

  it('chặn Engine URL không phải loopback và không giữ tệp tạm', async () => {
    const dir = mkVoiceTmp()
    const fetchMock = vi.fn()
    const service = new VoiceDictationService({
      tempDir: dir,
      getEngineHandle: () => ({
        baseUrl: 'https://cloud.example.com',
        token: 'tok',
        pid: 1,
        stop: async () => {},
        onExit: () => {}
      }),
      fetchImpl: fetchMock as unknown as typeof fetch
    })

    await expect(
      service.transcribe({
        projectId: 'proj-1',
        captureId: 'cap-cloud',
        audio: Buffer.from('RIFFdemo'),
        mimeType: 'audio/wav'
      })
    ).rejects.toThrow()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(readdirSync(dir)).toEqual([])
  })

  it('xoá tệp tạm 100% khi huỷ qua AbortController, đổi dự án (cleanupProjectVoice) và đóng cửa sổ (cleanupWindowVoice)', async () => {
    const dir = mkVoiceTmp()
    const resolvers: Array<() => void> = []
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted) {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          return
        }
        signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
        }, { once: true })
        resolvers.push(() => resolve(new Response(JSON.stringify({ transcript: 'late' }), { status: 200 })))
      })
    })

    const service = new VoiceDictationService({
      tempDir: dir,
      getEngineHandle: () => ({
        baseUrl: 'http://127.0.0.1:43210',
        token: 'tok',
        pid: 1,
        stop: async () => {},
        onExit: () => {}
      }),
      fetchImpl: fetchMock as unknown as typeof fetch
    })

    // 1. Huỷ qua AbortController
    const ac = new AbortController()
    const p1 = service.transcribe({
      projectId: 'proj-a',
      captureId: 'cap-abort',
      audio: Buffer.from('RIFF1234'),
      mimeType: 'audio/wav',
      signal: ac.signal
    })
    await waitFor(() => expect(readdirSync(dir).length).toBe(1))
    ac.abort()
    const r1 = await p1
    expect(r1.status).toBe('cancelled')
    expect(r1.temp_file_cleaned).toBe(true)
    expect(readdirSync(dir)).toEqual([])

    // 2. Đổi dự án -> cleanupProjectVoice xoá ngay tệp tạm & huỷ job
    const p2 = service.transcribe({
      projectId: 'proj-b',
      captureId: 'cap-proj',
      audio: Buffer.from('RIFF5678'),
      mimeType: 'audio/webm'
    })
    await waitFor(() => expect(readdirSync(dir).length).toBe(1))
    expect(service.cleanupProjectVoice('proj-b')).toBe(1)
    const r2 = await p2
    expect(r2.status).toBe('cancelled')
    expect(readdirSync(dir)).toEqual([])

    // 3. Đóng cửa sổ -> cleanupWindowVoice xoá ngay tệp tạm & huỷ job
    const p3 = service.transcribe({
      projectId: 'proj-c',
      captureId: 'cap-win',
      windowId: 42,
      audio: Buffer.from('RIFF9999'),
      mimeType: 'audio/wav'
    })
    await waitFor(() => expect(readdirSync(dir).length).toBe(1))
    expect(service.cleanupWindowVoice(42)).toBe(1)
    const r3 = await p3
    expect(r3.status).toBe('cancelled')
    expect(readdirSync(dir)).toEqual([])
    expect(service.activeCount).toBe(0)
  })

  it('trả trạng thái model_missing rõ ràng khi thiếu model faster-whisper hoặc Engine báo deferred_unavailable', async () => {
    const dir = mkVoiceTmp()
    const fetchNoCall = vi.fn()
    const missingLocal = new VoiceDictationService({
      tempDir: dir,
      getEngineHandle: () => ({
        baseUrl: 'http://127.0.0.1:43210',
        token: 'tok',
        pid: 1,
        stop: async () => {},
        onExit: () => {}
      }),
      modelManager: {
        list: () => [{
          name: 'small',
          sizeMb: 465,
          bundled: false,
          installed: false,
          isDefault: true,
          path: null,
          sha256: 'a'.repeat(64),
          downloadable: true
        }]
      },
      fetchImpl: fetchNoCall as unknown as typeof fetch
    })

    const out1 = await missingLocal.transcribe({
      projectId: 'proj-1',
      captureId: 'cap-missing-1',
      audio: Buffer.from('RIFF1234'),
      mimeType: 'audio/wav'
    })
    expect(out1.status).toBe('model_missing')
    expect(fetchNoCall).not.toHaveBeenCalled()
    expect(readdirSync(dir)).toEqual([])

    const engineDeferred = new VoiceDictationService({
      tempDir: dir,
      getEngineHandle: () => ({
        baseUrl: 'http://127.0.0.1:43210',
        token: 'tok',
        pid: 1,
        stop: async () => {},
        onExit: () => {}
      }),
      fetchImpl: vi.fn(async () => new Response(
        JSON.stringify({ error: { code: 'deferred_unavailable', message: 'Thiếu faster-whisper' } }),
        { status: 503 }
      )) as unknown as typeof fetch
    })

    const out2 = await engineDeferred.transcribe({
      projectId: 'proj-1',
      captureId: 'cap-missing-2',
      audio: Buffer.from('RIFF1234'),
      mimeType: 'audio/wav'
    })
    expect(out2.status).toBe('model_missing')
    expect(out2.deferred_unavailable).toBe(true)
    expect(out2.temp_file_cleaned).toBe(true)
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('G051 VoiceDraftButton + voiceCapture (Renderer)', () => {
  it('test_voice_requires_explicit_send: điền @composer.draft tiếng Việt, cho phép sửa thành confirmPayment, tuyệt đối không auto-send', async () => {
    const mockStream = createMockMediaStream(2)
    const mockRec = createMockRecorder()
    const getUserMedia = vi.fn(async () => mockStream.stream)
    const submitSpy = vi.fn()
    const audioSent = 0

    const onTranscribe = vi.fn(async () => ({
      status: 'draft_ready' as const,
      transcript: 'mở hàm xác nhận thanh toán confirmPaymnt',
      language: 'vi',
      model_id: 'small'
    }))

    function ComposerHarness() {
      const [draftText, setDraftText] = useState('')
      const [attachedMention, setAttachedMention] = useState<VoiceDraftReadyPayload['mention'] | null>(null)

      const handleDraftReady = (payload: VoiceDraftReadyPayload) => {
        expect(payload.result.auto_sent).toBe(false)
        expect(payload.result.local_only).toBe(true)
        expect(payload.result.temp_file_cleaned).toBe(true)
        expect(payload.result.logged_draft).toBe(false)
        expect(payload.mention.mention).toBe('@composer.draft')
        expect(payload.mention.auto_sent).toBe(false)
        setDraftText(payload.result.transcript)
        setAttachedMention(payload.mention)
      }

      return (
        <div>
          <textarea
            aria-label="Ô soạn nháp"
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
          />
          <VoiceDraftButton
            projectId="proj-1"
            onDraftReady={handleDraftReady}
            onTranscribe={onTranscribe}
            getUserMedia={getUserMedia}
            createRecorder={() => mockRec.recorder}
          />
          <button
            type="button"
            onClick={() => {
              submitSpy({ sentText: draftText, audioSent, mention: attachedMention?.mention ?? null })
            }}
          >
            Gửi
          </button>
        </div>
      )
    }

    render(<ComposerHarness />)
    // Chỉ xin mic khi bấm nút — không tự xin khi mount
    expect(getUserMedia).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Nhập bằng giọng nói' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Dừng thu âm và chuyển chữ' })).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: 'Dừng thu âm và chuyển chữ' }))

    // 100% mic track dừng ngay khi dừng thu âm
    await waitFor(() => {
      for (const t of mockStream.tracks) expect(t.stop).toHaveBeenCalledTimes(1)
    })

    const box = screen.getByRole('textbox', { name: 'Ô soạn nháp' })
    await waitFor(() => expect(box).toHaveValue('mở hàm xác nhận thanh toán confirmPaymnt'))
    // Trước khi bấm Gửi: submitCount = 0, audioSent = 0
    expect(submitSpy).not.toHaveBeenCalled()

    await userEvent.clear(box)
    await userEvent.type(box, 'confirmPayment')
    await userEvent.click(screen.getByRole('button', { name: 'Gửi' }))

    expect(submitSpy).toHaveBeenCalledTimes(1)
    expect(submitSpy).toHaveBeenCalledWith({
      sentText: 'confirmPayment',
      audioSent: 0,
      mention: '@composer.draft'
    })
  })

  it('tắt 100% mic tracks & huỷ job khi bấm Huỷ, nhấn Escape, đổi projectId, unmount và beforeunload', async () => {
    // A. Bấm Huỷ khi đang thu -> stop 100% tracks, không gọi onDraftReady
    const s1 = createMockMediaStream(3)
    const r1 = createMockRecorder()
    const onDraftReady = vi.fn()
    const onCancelRemote = vi.fn()
    const onCleanupProject = vi.fn()

    const view = render(
      <VoiceDraftButton
        projectId="proj-1"
        onDraftReady={onDraftReady}
        onTranscribe={vi.fn()}
        onCancelRemote={onCancelRemote}
        onCleanupProject={onCleanupProject}
        getUserMedia={async () => s1.stream}
        createRecorder={() => r1.recorder}
      />
    )

    await userEvent.click(screen.getByRole('button', { name: 'Nhập bằng giọng nói' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hủy thu âm' })).toBeInTheDocument())
    await userEvent.click(screen.getByRole('button', { name: 'Hủy thu âm' }))
    for (const t of s1.tracks) expect(t.stop).toHaveBeenCalledTimes(1)
    expect(onCancelRemote).toHaveBeenCalledTimes(1)
    expect(onDraftReady).not.toHaveBeenCalled()

    // B. Nhấn Escape khi đang chuyển chữ -> bỏ kết quả giải mã đến muộn
    const s2 = createMockMediaStream(2)
    const r2 = createMockRecorder()
    let resolveLateTranscribe!: (val: { status: 'draft_ready'; transcript: string }) => void
    const lateTranscribe = vi.fn(
      () => new Promise<{ status: 'draft_ready'; transcript: string }>((resolve) => {
        resolveLateTranscribe = resolve
      })
    )

    view.rerender(
      <VoiceDraftButton
        projectId="proj-1"
        onDraftReady={onDraftReady}
        onTranscribe={lateTranscribe}
        onCancelRemote={onCancelRemote}
        onCleanupProject={onCleanupProject}
        getUserMedia={async () => s2.stream}
        createRecorder={() => r2.recorder}
      />
    )

    await userEvent.click(screen.getByRole('button', { name: 'Nhập bằng giọng nói' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Dừng thu âm và chuyển chữ' })).toBeInTheDocument())
    await userEvent.click(screen.getByRole('button', { name: 'Dừng thu âm và chuyển chữ' }))
    await waitFor(() => expect(lateTranscribe).toHaveBeenCalledTimes(1))
    for (const t of s2.tracks) expect(t.stop).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(window, { key: 'Escape' })
    await act(async () => {
      resolveLateTranscribe({ status: 'draft_ready', transcript: 'transcript đến muộn phải bị bỏ' })
    })
    expect(onDraftReady).not.toHaveBeenCalled()

    // C. Đổi projectId giữa lúc thu -> dừng 100% mic tracks & dọn dự án cũ
    const s3 = createMockMediaStream(2)
    const r3 = createMockRecorder()
    view.rerender(
      <VoiceDraftButton
        projectId="proj-1"
        onDraftReady={onDraftReady}
        onTranscribe={lateTranscribe}
        onCancelRemote={onCancelRemote}
        onCleanupProject={onCleanupProject}
        getUserMedia={async () => s3.stream}
        createRecorder={() => r3.recorder}
      />
    )
    await userEvent.click(screen.getByRole('button', { name: 'Nhập bằng giọng nói' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hủy thu âm' })).toBeInTheDocument())

    view.rerender(
      <VoiceDraftButton
        projectId="proj-2"
        onDraftReady={onDraftReady}
        onTranscribe={lateTranscribe}
        onCancelRemote={onCancelRemote}
        onCleanupProject={onCleanupProject}
        getUserMedia={async () => s3.stream}
        createRecorder={() => r3.recorder}
      />
    )
    await waitFor(() => {
      for (const t of s3.tracks) expect(t.stop).toHaveBeenCalledTimes(1)
    })
    expect(onCleanupProject).toHaveBeenCalledWith('proj-1')

    // D. Sự kiện beforeunload khi đang thu -> dừng 100% mic tracks
    const s4 = createMockMediaStream(2)
    const r4 = createMockRecorder()
    view.rerender(
      <VoiceDraftButton
        projectId="proj-2"
        onDraftReady={onDraftReady}
        onTranscribe={lateTranscribe}
        onCancelRemote={onCancelRemote}
        onCleanupProject={onCleanupProject}
        getUserMedia={async () => s4.stream}
        createRecorder={() => r4.recorder}
      />
    )
    await userEvent.click(screen.getByRole('button', { name: 'Nhập bằng giọng nói' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hủy thu âm' })).toBeInTheDocument())
    fireEvent(window, new Event('beforeunload'))
    for (const t of s4.tracks) expect(t.stop).toHaveBeenCalledTimes(1)

    // E. Unmount khi đang thu -> dừng 100% mic tracks
    view.unmount()
    expect(onCleanupProject).toHaveBeenCalledWith('proj-2')
  })

  it('hiển thị Hoãn có điều kiện khi thiếu model Whisper và role="alert" khi từ chối/thiếu micro', async () => {
    const onDraftReady = vi.fn()
    const { rerender } = render(
      <VoiceDraftButton
        projectId="proj-1"
        modelStatus="model_missing"
        onDraftReady={onDraftReady}
      />
    )

    const micBtn = screen.getByRole('button', { name: 'Nhập bằng giọng nói' })
    expect(micBtn).toHaveAttribute('aria-disabled', 'true')
    expect(micBtn.title).toContain('Hoãn có điều kiện')
    // Không chèn banner inline vào hàng nút khi người dùng chưa bấm mic
    expect(screen.queryByRole('status')).toBeNull()

    // Bấm nút mic khi thiếu model -> bật popover nổi giải thích Hoãn có điều kiện và đóng được
    await userEvent.click(micBtn)
    expect(screen.getByRole('status')).toHaveTextContent('Hoãn có điều kiện')
    await userEvent.click(screen.getByRole('button', { name: 'Đóng thông báo giọng nói' }))
    expect(screen.queryByRole('status')).toBeNull()

    // Khi có model nhưng từ chối quyền micro -> hiện role="alert" rõ ràng, không crash
    const deniedMic = vi.fn(async () => {
      throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })
    })
    rerender(
      <VoiceDraftButton
        projectId="proj-1"
        modelStatus="ready"
        onDraftReady={onDraftReady}
        getUserMedia={deniedMic}
        createRecorder={() => createMockRecorder().recorder}
      />
    )
    await userEvent.click(screen.getByRole('button', { name: 'Nhập bằng giọng nói' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Hoãn có điều kiện')

    // Đóng thông báo lỗi
    await userEvent.click(screen.getByRole('button', { name: 'Đóng thông báo lỗi micro' }))
    expect(screen.queryByRole('alert')).toBeNull()

    // Khi không có micro / thiếu MediaRecorder API -> hiện role="alert" an toàn, không crash
    rerender(
      <VoiceDraftButton
        projectId="proj-1"
        modelStatus="ready"
        onDraftReady={onDraftReady}
      />
    )
    await userEvent.click(screen.getByRole('button', { name: 'Nhập bằng giọng nói' }))
    const missingAlert = await screen.findByRole('alert')
    expect(missingAlert).toHaveTextContent('Hoãn có điều kiện')
  })

  it('tắt mic track ngay nếu unmount xảy ra trong lúc getUserMedia đang chờ cấp quyền', async () => {
    const pendingStream = createMockMediaStream(2)
    let resolveMic!: (stream: MediaStream) => void
    const slowMic = vi.fn(
      () => new Promise<MediaStream>((resolve) => {
        resolveMic = resolve
      })
    )

    const { unmount } = render(
      <VoiceDraftButton
        projectId="proj-race"
        onDraftReady={vi.fn()}
        getUserMedia={slowMic}
        createRecorder={() => createMockRecorder().recorder}
      />
    )

    await userEvent.click(screen.getByRole('button', { name: 'Nhập bằng giọng nói' }))
    expect(screen.getByText('Đang xin quyền micro…')).toBeInTheDocument()

    // Unmount trước khi người dùng bấm Allow trên dialog OS
    unmount()
    await act(async () => {
      resolveMic(pendingStream.stream)
    })

    for (const t of pendingStream.tracks) {
      expect(t.stop).toHaveBeenCalledTimes(1)
    }
  })
})
