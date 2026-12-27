import { useEffect, useRef, useState } from 'react'
import type { IndexOptions, Job, JobState } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { errorMsg } from './errorText'
import { msg, type Message } from './messages'

const POLL_INTERVAL_MS = 1_000
const REQUEST_TIMEOUT_MS = 5_000
const CANCEL_TIMEOUT_MS = 15_000
const START_TIMEOUT_MS = 15_000
const MAX_STATUS_FAILURES = 3

const order: Record<JobState, number> = { queued: 0, structure: 1, resolve: 2, running: 1, waiting_llm: 1, done: 3, error: 3, cancelled: 3 }
const terminal = (job?: Job): boolean => !!job && order[job.state] === 3

function canApply(previous: Job | undefined, next: Job): boolean {
  if (!previous) return true
  if (terminal(previous)) return false
  if (next.state === previous.state) {
    return next.files_done > previous.files_done || (next.files_done === previous.files_done && next.files_total >= previous.files_total)
  }
  return order[next.state] > order[previous.state]
}

function withTimeout<T>(request: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    request.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

/** Nhận tiến độ qua SSE và kiểm tra trạng thái theo job ID khi luồng sự kiện bị gián đoạn. */
export function useIndexJob(projectId: string, subdir?: string | null, options?: IndexOptions) {
  const [job, setJob] = useState<Job | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [cancelError, setCancelError] = useState<Message | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const startRequest = useRef<{ key: string; result: Promise<{ jobId: string }> } | null>(null)
  const cancelCurrent = useRef<(() => void) | null>(null)
  const opts: IndexOptions = {
    ...(subdir ? { subdir } : {}), ...(options?.exclude?.length ? { exclude: options.exclude } : {}),
    ...(options?.includeGlobs?.length ? { includeGlobs: options.includeGlobs } : {}),
    ...(options?.includeDocs !== undefined ? { includeDocs: options.includeDocs } : {}),
    ...(options?.includeMedia !== undefined ? { includeMedia: options.includeMedia } : {}),
    ...(options?.includeImages !== undefined ? { includeImages: options.includeImages } : {}),
    ...(options?.includeConfig !== undefined ? { includeConfig: options.includeConfig } : {}),
    ...(options?.graphifyCompat !== undefined ? { graphifyCompat: options.graphifyCompat } : {}),
    ...(options?.workers ? { workers: options.workers } : {}), ...(options?.force ? { force: true } : {}),
    ...(options?.whisperModel ? { whisperModel: options.whisperModel } : {}),
    ...(options?.sources ? { sources: options.sources } : {}),
    ...(options?.precisionMode !== undefined ? { precisionMode: options.precisionMode } : {}),
    ...(options?.existingScipPath !== undefined ? { existingScipPath: options.existingScipPath } : {}),
    ...(options?.scipFallbackToStandard !== undefined ? { scipFallbackToStandard: options.scipFallbackToStandard } : {}),
    ...(options?.scopeSnapshot !== undefined ? { scopeSnapshot: options.scopeSnapshot } : {})
  }
  const key = JSON.stringify([projectId, opts])
  const requestRef = useRef({ projectId, opts })
  requestRef.current = { projectId, opts }

  useEffect(() => {
    const { projectId: activeProjectId, opts: activeOpts } = requestRef.current
    setJob(null)
    setError(null)
    setCancelError(null)
    setCancelling(false)
    const api = window.nexgraph.index
    const pendingEvents = new Map<string, Job>()
    let alive = true
    let jobId: string | undefined
    let current: Job | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let polling = false
    let failures = 0
    let cancelInFlight = false
    let pendingCancel = false

    const publish = (next: Job): boolean => {
      if (!alive || !canApply(current, next)) return false
      current = next
      setJob(next)
      setError(null)
      if (terminal(next)) {
        clearTimeout(timer)
        setCancelling(false)
        setCancelError(null)
      }
      return true
    }

    const poll = async (): Promise<void> => {
      if (!alive || !jobId || terminal(current) || polling) return
      polling = true
      try {
        const next = await withTimeout(api.status(jobId), REQUEST_TIMEOUT_MS, tr('Engine không trả trạng thái lập chỉ mục kịp thời'))
        if (!alive) return
        if (next.job_id !== jobId || next.project_id !== activeProjectId) throw new Error(tr('Engine trả trạng thái công việc khác'))
        publish(next)
        failures = 0
      } catch (err) {
        if (!alive || terminal(current)) return
        failures += 1
        if (failures >= MAX_STATUS_FAILURES || (err as { code?: string })?.code === 'unknown_job') {
          setJob(null)
          setCancelling(false)
          setError(msg('Không đọc được tiến độ lập chỉ mục. {detail}. Hãy quay lại và mở dự án.', { detail: errorMsg(err) }))
          return
        }
      } finally {
        polling = false
      }
      if (alive && !terminal(current)) {
        timer = setTimeout(() => {
          timer = undefined
          void poll()
        }, POLL_INTERVAL_MS)
      }
    }

    const sendCancel = (id: string) => {
      if (!alive || terminal(current) || cancelInFlight) return
      cancelInFlight = true
      setCancelling(true)
      setCancelError(null)
      void (async () => {
        let lastErr: unknown = null
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (!alive || terminal(current)) return
          try {
            await withTimeout(api.cancel(id), CANCEL_TIMEOUT_MS, tr('Engine không phản hồi yêu cầu hủy'))
            lastErr = null
            break
          } catch (err) {
            lastErr = err
          }
        }
        cancelInFlight = false
        if (!alive || terminal(current)) return
        if (lastErr) {
          setCancelling(false)
          setCancelError(errorMsg(lastErr))
        } else if (!polling) {
          clearTimeout(timer)
          timer = undefined
          void poll()
        }
      })()
    }

    const off = api.onEvent((event) => {
      if (!alive || event.type !== 'job_progress' || event.project_id !== activeProjectId) return
      if (!jobId) {
        if (canApply(pendingEvents.get(event.job_id), event)) pendingEvents.set(event.job_id, event)
      } else if (event.job_id === jobId && publish(event)) {
        failures = 0
        if (!timer && !polling && !terminal(current)) void poll()
      }
    })

    // StrictMode đăng ký lại effect, nhưng một yêu cầu lập chỉ mục chỉ cần gửi một lần.
    if (startRequest.current?.key !== key) {
      startRequest.current = {
        key,
        result: withTimeout(Object.keys(activeOpts).length ? api.start(activeProjectId, activeOpts) : api.start(activeProjectId),
          START_TIMEOUT_MS, tr('Engine không phản hồi yêu cầu lập chỉ mục. Hãy quay lại và mở dự án.'))
      }
    }
    void startRequest.current.result.then(({ jobId: id }) => {
      if (!alive) return
      jobId = id
      const pending = pendingEvents.get(id)
      pendingEvents.clear()
      if (pending) publish(pending)
      if (pendingCancel) {
        pendingCancel = false
        sendCancel(id)
      }
      void poll()
    }).catch((err) => {
      if (alive) {
        setCancelling(false)
        setError(errorMsg(err))
      }
    })

    cancelCurrent.current = () => {
      if (terminal(current)) return
      if (!jobId) {
        pendingCancel = true
        setCancelling(true)
        return
      }
      sendCancel(jobId)
    }
    return () => {
      alive = false
      cancelCurrent.current = null
      clearTimeout(timer)
      off()
    }
  }, [key])

  return { job, error: error ?? cancelError, cancelling, cancel: () => cancelCurrent.current?.() }
}
