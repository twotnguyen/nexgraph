import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msg, type Message } from '../../shared/lib/messages'
import { retryNotice } from './retry'

import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  AgentActivityTimeline,
  AgentContextUsage,
  AgentExecutionSettings,
  AgentSessionInfo,
  AgentSessionSnapshot,
  AgentTask,
  AgentToolRun,
  AgentUsage,
  HunkRollbackPreview as HunkRollbackPreviewType,
  HunkRollbackResult,
  SessionArtifactReadResult
} from '@nexgraph/contracts/agent-types'
import { createEmptyActivityTimeline, finalizeInterruptedActivity, reduceAgentActivity, sharedPreviewMedia } from './agentActivity'

export type AgentInspection = {
  id: string
  title: string
  text?: string
  before?: string
  after?: string
  file?: string
  artifactId?: string
  sessionId?: string
  hiddenBytes?: number
  nextOffset?: number | null
  expiresAt?: number
  imageUrl?: string
  onReadArtifact?: (artifactId: string, offset: number) => Promise<SessionArtifactReadResult>
}
const emptyUsage: AgentUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null }
/** Lỗi từ main: `errorMsg` giữ khoá (knownErrors) để `msgText` dịch lúc render, câu lạ giữ nguyên. */
const pinKeyPrefix = 'nexgraph.agent.pinned.'
const readPins = (projectId: string): string[] => {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(pinKeyPrefix + projectId) ?? '[]')
    return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))] : []
  } catch { return [] }
}
const writePins = (projectId: string, ids: string[]): boolean => {
  try { localStorage.setItem(pinKeyPrefix + projectId, JSON.stringify(ids)); return true } catch { return false }
}

const resolveRollbackTask = (currentTask: AgentTask | null, savedCheckpointTask: AgentTask | null): AgentTask | null => {
  if (currentTask?.checkpointIds?.length) return currentTask
  if (savedCheckpointTask?.checkpointIds?.length) return savedCheckpointTask
  return null
}

/** Telemetry and durable history are separate from the in-flight composer draft. */
export function useAgentWorkbench(projectId: string, onSnapshot: (snapshot: AgentSessionSnapshot) => void, enabled = true) {
  const alive = useRef(true)
  const activeProject = useRef(projectId)
  activeProject.current = projectId
  const readSeq = useRef(0)
  const mutationSeq = useRef(0)
  const loadingSeq = useRef(0)
  const loadingRef = useRef(enabled)
  const mutating = useRef(false)
  const receive = useRef(onSnapshot)
  receive.current = onSnapshot
  const [sessions, setSessions] = useState<AgentSessionInfo[]>([])
  const [pins, setPins] = useState(() => ({ projectId, ids: readPins(projectId) }))
  const pinnedIds = pins.projectId === projectId ? pins.ids : readPins(projectId)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [task, setTask] = useState<AgentTask | null>(null)
  const [checkpointTask, setCheckpointTask] = useState<AgentTask | null>(null)
  const checkpointTaskRef = useRef<AgentTask | null>(null)
  checkpointTaskRef.current = checkpointTask
  const [tools, setTools] = useState<AgentToolRun[]>([])
  const [activity, setActivity] = useState<AgentActivityTimeline>(() => createEmptyActivityTimeline(null))
  const [usage, setUsage] = useState<AgentUsage>(emptyUsage)
  const [context, setContext] = useState<AgentContextUsage | null>(null)
  const [execution, setExecution] = useState<AgentExecutionSettings>({ policy: 'review', allowCommands: false })
  const [notice, setNotice] = useState<Message>('')
  const [noticeDetail, setNoticeDetail] = useState('')
  const [error, setError] = useState<Message>('')
  const [pending, setPending] = useState(false)
  const [loading, setLoading] = useState(enabled)
  const [hunkRollbackPreview, setHunkRollbackPreview] = useState<HunkRollbackPreviewType | null>(null)
  const [hunkRollbackResult, setHunkRollbackResult] = useState<HunkRollbackResult | null>(null)
  const [selectedHunkIds, setSelectedHunkIds] = useState<string[]>([])
  const [hunkRollbackBusy, setHunkRollbackBusy] = useState(false)
  const [hunkRollbackError, setHunkRollbackError] = useState<Message | null>(null)
  const activeTurnIdRef = useRef('turn-1')
  const sessionIdRef = useRef<string | null>(null)
  sessionIdRef.current = sessionId
  const apply = useCallback((snapshot: AgentSessionSnapshot) => {
    if (!alive.current) return
    const nextSessionId = snapshot.session?.id ?? null
    setSessionId(nextSessionId)
    setTask(snapshot.task)
    setCheckpointTask(resolveRollbackTask(snapshot.task, snapshot.checkpointTask ?? null))
    setHunkRollbackPreview(null)
    setHunkRollbackResult(null)
    setSelectedHunkIds([])
    setHunkRollbackError(null)
    setTools(snapshot.messages.flatMap((m) => m.tools))
    setActivity(() => {
      let next = createEmptyActivityTimeline(nextSessionId)
      if (nextSessionId) {
        snapshot.messages.forEach((m, idx) => {
          const turnId = `snap-${m.id || idx}`
          for (const tool of m.tools) {
            next = reduceAgentActivity(next, {
              eventId: `snap-start-${turnId}-${tool.id}`,
              sessionId: nextSessionId,
              turnId,
              callId: tool.id,
              kind: 'tool_start',
              toolName: tool.name,
              input: tool.input,
              timestamp: tool.startedAt
            })
            if (tool.status === 'completed' || tool.status === 'failed') {
              next = reduceAgentActivity(next, {
                eventId: `snap-end-${turnId}-${tool.id}`,
                sessionId: nextSessionId,
                turnId,
                callId: tool.id,
                kind: 'tool_end',
                toolName: tool.name,
                output: tool.output,
                isError: tool.status === 'failed',
                timestamp: tool.startedAt + (tool.durationMs ?? 0)
              })
            }
          }
          if (m.tools.length > 0 && snapshot.task?.status !== 'running') {
            next = reduceAgentActivity(next, {
              eventId: `snap-turn-end-${turnId}`,
              sessionId: nextSessionId,
              turnId,
              kind: 'turn_end',
              timestamp: m.timestamp
            })
          }
        })
        if (snapshot.task && snapshot.task.status !== 'running' && snapshot.task.status !== 'waiting_approval') {
          next = finalizeInterruptedActivity(next, snapshot.task.finishedAt ?? Date.now())
        }
      }
      return next
    })
    setUsage(snapshot.usage)
    setContext(snapshot.context ?? null)
    setExecution(snapshot.execution)
    receive.current(snapshot)
  }, [])
  const refresh = useCallback(async (restore = false) => {
    const seq = ++readSeq.current
    const current = () => alive.current && seq === readSeq.current
    try {
      const snapshot = await window.nexgraph.agent.snapshot(projectId)
      if (!current()) return
      if (restore) apply(snapshot)
      else {
        const nextSid = snapshot.session?.id ?? null
        setSessionId(nextSid)
        setTask(snapshot.task)
        if (snapshot.task?.checkpointIds?.length) {
          setCheckpointTask(snapshot.task)
        } else if (snapshot.checkpointTask?.checkpointIds?.length) {
          setCheckpointTask(snapshot.checkpointTask)
        } else if (snapshot.checkpointTask === null) {
          setCheckpointTask(null)
        } else if (checkpointTaskRef.current && (checkpointTaskRef.current.sessionId !== nextSid || snapshot.task?.id === checkpointTaskRef.current.id)) {
          setCheckpointTask(null)
        }
        setUsage(snapshot.usage)
        setContext(snapshot.context ?? null)
      }
      if (restore && snapshot.session?.id && typeof window.nexgraph.agent.sessionActivity === 'function') {
        try {
          const persisted = await window.nexgraph.agent.sessionActivity(projectId, snapshot.session.id)
          if (current() && persisted && persisted.turns.length > 0) {
            setActivity(persisted)
          }
        } catch (e) {
          if (current()) setError(errorMsg(e))
          throw e
        }
      }
      const list = await window.nexgraph.agent.listSessions(projectId)
      if (current()) setSessions(list)
    } catch (e) { if (current()) throw e }
  }, [projectId, apply])
  const restore = useCallback(async () => {
    const load = ++loadingSeq.current
    loadingRef.current = true
    setLoading(true)
    setSessions([]); setSessionId(null); setTask(null); setCheckpointTask(null); setTools([]); setActivity(createEmptyActivityTimeline(null)); setUsage(emptyUsage); setContext(null)
    try { await refresh(true) }
    finally {
      if (alive.current && load === loadingSeq.current) { loadingRef.current = false; setLoading(false) }
    }
  }, [refresh])
  useEffect(() => {
    alive.current = true
    const generation = ++mutationSeq.current
    mutating.current = false
    setPins({ projectId, ids: readPins(projectId) })
    setPending(false); setError('')
    setHunkRollbackPreview(null); setHunkRollbackResult(null); setSelectedHunkIds([]); setHunkRollbackBusy(false); setHunkRollbackError(null)
    if (!enabled) {
      loadingRef.current = false
      setLoading(false)
      return () => { alive.current = false }
    }
    void restore().catch((e) => { if (alive.current && generation === mutationSeq.current) setError(errorMsg(e)) })
    const off = window.nexgraph.agent.onEvent((pid, event) => {
      if (pid !== projectId || !alive.current) return
      if (!mutating.current && ['session', 'task', 'tool_detail', 'usage', 'command_output'].includes(event.type)) readSeq.current++
      if (event.type === 'session') {
        setSessionId(event.sessionId)
        if (checkpointTaskRef.current && checkpointTaskRef.current.sessionId !== event.sessionId) {
          setCheckpointTask(null)
        }
        setActivity((cur) => cur.sessionId === event.sessionId ? cur : createEmptyActivityTimeline(event.sessionId))
      }
      if (event.type === 'task') {
        setTask(event.task)
        if (event.task.checkpointIds?.length) {
          setCheckpointTask(event.task)
        } else if (checkpointTaskRef.current && (event.task.id === checkpointTaskRef.current.id || event.task.sessionId !== checkpointTaskRef.current.sessionId)) {
          setCheckpointTask(null)
        }
        activeTurnIdRef.current = event.task.id
        if (event.task.status === 'running' && event.task.turns === 0) {
          setTools([]); setNotice(''); setNoticeDetail('')
          setHunkRollbackPreview(null); setHunkRollbackResult(null); setSelectedHunkIds([]); setHunkRollbackError(null)
        }
        if (event.task.status === 'failed' || event.task.status === 'cancelled' || event.task.status === 'completed') {
          setNotice(''); setNoticeDetail('')
          setActivity((cur) => finalizeInterruptedActivity(cur, event.task.finishedAt ?? Date.now()))
        }
      }
      if (event.type === 'tool_detail') {
        setTools((current) => current.some((t) => t.id === event.tool.id)
          ? current.map((t) => t.id === event.tool.id ? event.tool : t) : [...current, event.tool])
        const sid = sessionIdRef.current ?? 'active'
        const turnId = activeTurnIdRef.current
        setActivity((cur) => {
          const base = cur.sessionId === sid ? cur : createEmptyActivityTimeline(sid)
          let next = reduceAgentActivity(base, {
            sessionId: sid,
            turnId,
            callId: event.tool.id,
            kind: 'tool_start',
            toolName: event.tool.name,
            input: event.tool.input,
            timestamp: event.tool.startedAt
          })
          if (event.tool.status === 'completed' || event.tool.status === 'failed') {
            next = reduceAgentActivity(next, {
              sessionId: sid,
              turnId,
              callId: event.tool.id,
              kind: 'tool_end',
              toolName: event.tool.name,
              output: event.tool.output,
              isError: event.tool.status === 'failed',
              timestamp: event.tool.startedAt + (event.tool.durationMs ?? 0)
            })
          }
          return next
        })
      }
      if (event.type === 'usage') setUsage(event.usage)
      if (event.type === 'context') setContext(event.context)
      if (event.type === 'retry') { setNotice(retryNotice(event)); setNoticeDetail(event.message) }
      if (event.type === 'compaction') { setNotice(msg(event.active ? 'Đang tóm tắt ngữ cảnh để tiếp tục…' : 'Đã tóm tắt ngữ cảnh.')); setNoticeDetail('') }
      if (event.type === 'command_output') setTools((current) => current.map((t) => t.id === event.id ? { ...t, output: (t.output + event.delta).slice(-65_536) } : t))
      if (event.type === 'done' || event.type === 'error') {
        const sid = sessionIdRef.current ?? 'active'
        const turnId = activeTurnIdRef.current
        setActivity((cur) => {
          const base = cur.sessionId === sid ? cur : createEmptyActivityTimeline(sid)
          return event.type === 'done'
            ? reduceAgentActivity(base, {
                sessionId: sid,
                turnId,
                kind: 'turn_end',
                text: event.text,
                timestamp: Date.now()
              })
            : finalizeInterruptedActivity(
                reduceAgentActivity(base, {
                  sessionId: sid,
                  turnId,
                  kind: 'stream_lost',
                  text: event.message,
                  timestamp: Date.now()
                }),
                Date.now()
              )
        })
        setNotice(''); setNoticeDetail(''); void refresh().catch(() => {})
      }
    })
    return () => { alive.current = false; readSeq.current++; mutationSeq.current++; loadingSeq.current++; off() }
  }, [projectId, enabled, refresh, restore])
  const mutate = async <T,>(fn: () => Promise<T>, update?: (value: T) => void, onApplied?: () => void) => {
    if (mutating.current || loadingRef.current) return
    mutating.current = true
    const mutation = ++mutationSeq.current
    const seq = ++readSeq.current
    const current = () => alive.current && seq === readSeq.current && mutation === mutationSeq.current
    setPending(true); setError('')
    try {
      const value = await fn()
      if (!current()) return
      update?.(value)
      onApplied?.()
      const list = await window.nexgraph.agent.listSessions(projectId)
      if (current()) setSessions(list)
    } catch (e) { if (current()) setError(errorMsg(e)) }
    finally {
      if (alive.current && mutation === mutationSeq.current) {
        mutating.current = false
        setPending(false)
      }
    }
  }
  const rollbackTask = resolveRollbackTask(task, checkpointTask)

  const previewHunkRollback = useCallback(async (opts?: { hunkIds?: string[]; requiredGroups?: Array<{ group_id: string; hunk_ids: string[]; reason: string }> }): Promise<HunkRollbackPreviewType | null> => {
    const targetTask = resolveRollbackTask(task, checkpointTask)
    if (!targetTask) return null
    const previewFn = window.nexgraph.agent.previewHunkRollback
    if (typeof previewFn !== 'function') {
      const m = msg('Chức năng xem trước hoàn tác theo hunk chưa được tích hợp trên runtime này.')
      setHunkRollbackError(m)
      setError(m)
      return null
    }
    const seq = ++readSeq.current
    setHunkRollbackBusy(true)
    setHunkRollbackError(null)
    try {
      const preview = await previewFn(projectId, targetTask.id, opts)
      if (!alive.current || seq !== readSeq.current) return null
      setHunkRollbackPreview(preview)
      setHunkRollbackResult(null)
      setSelectedHunkIds(
        preview.selectedHunkIds ?? preview.hunks.filter((h) => h.can_restore).map((h) => h.hunk_id)
      )
      return preview
    } catch (e) {
      if (alive.current && seq === readSeq.current) {
        const m = errorMsg(e)
        setHunkRollbackError(m)
        setError(m)
      }
      return null
    } finally {
      if (alive.current && seq === readSeq.current) setHunkRollbackBusy(false)
    }
  }, [projectId, task, checkpointTask])

  const rollbackHunks = useCallback(async (hunkIds: string[], opts?: { approved?: boolean; requiredGroups?: Array<{ group_id: string; hunk_ids: string[]; reason: string }> }): Promise<HunkRollbackResult | null> => {
    const targetTask = resolveRollbackTask(task, checkpointTask)
    if (!targetTask) return null
    const rollbackHunksFn = window.nexgraph.agent.rollbackHunks
    if (typeof rollbackHunksFn !== 'function') {
      const m = msg('Chức năng hoàn tác theo hunk chưa được tích hợp trên runtime này.')
      setHunkRollbackError(m)
      setError(m)
      return null
    }
    if (mutating.current || loadingRef.current) return null
    mutating.current = true
    const mutation = ++mutationSeq.current
    const seq = ++readSeq.current
    const current = () => alive.current && seq === readSeq.current && mutation === mutationSeq.current
    setPending(true)
    setHunkRollbackBusy(true)
    setError('')
    setHunkRollbackError(null)
    try {
      const res = await rollbackHunksFn(projectId, targetTask.id, opts?.approved ?? true, {
        ...(sessionIdRef.current ? { sessionId: sessionIdRef.current } : {}),
        hunkIds,
        ...(opts?.requiredGroups ? { requiredGroups: opts.requiredGroups } : {})
      })
      const checkpoints = await window.nexgraph.agent.checkpoints(projectId, targetTask.id)
      if (!current()) return null
      const remaining = checkpoints.filter((c) => !c.restored).map((c) => c.id)
      const updatedTarget = { ...targetTask, checkpointIds: remaining }
      if (task && task.id === targetTask.id) setTask(updatedTarget)
      setCheckpointTask(remaining.length > 0 ? updatedTarget : null)
      setHunkRollbackResult(res)
      const keepPreview =
        res.files_not_restored.length > 0 ||
        res.conflicted_hunks.length > 0 ||
        res.atomic_aborted === true ||
        res.preserved_preview === true ||
        (typeof res.preserved_preview === 'object' && res.preserved_preview !== null)
      if (typeof res.preserved_preview === 'object' && res.preserved_preview !== null) {
        setHunkRollbackPreview(res.preserved_preview)
        setSelectedHunkIds(
          res.preserved_preview.selectedHunkIds ??
            res.preserved_preview.hunks.filter((h) => h.can_restore).map((h) => h.hunk_id)
        )
      } else if (!keepPreview) {
        if (remaining.length > 0 && typeof window.nexgraph.agent.previewHunkRollback === 'function') {
          const refreshed = await window.nexgraph.agent.previewHunkRollback(projectId, targetTask.id)
          if (current()) {
            setHunkRollbackPreview(refreshed)
            setSelectedHunkIds(refreshed.selectedHunkIds ?? refreshed.hunks.filter((h) => h.can_restore).map((h) => h.hunk_id))
          }
        } else {
          setHunkRollbackPreview(null)
          setSelectedHunkIds([])
        }
      }
      const conflictNote = res.conflicted_hunks.length
        ? tr(' Xung đột: {items}', { items: res.conflicted_hunks.map((c) => `${c.path}: ${c.detail || c.reason}`).join('; ') })
        : ''
      const notRestoredNote = res.files_not_restored.length
        ? tr(' Chưa khôi phục: {items}', { items: res.files_not_restored.map((f) => `${f.path}: ${f.reason}`).join('; ') })
        : ''
      setNotice(msg('Đã hoàn tác {count} hunk.{conflicts}', {
        count: res.applied_hunks.length,
        conflicts: `${conflictNote}${notRestoredNote}`
      }))
      return res
    } catch (e) {
      if (current()) {
        const m = errorMsg(e)
        setHunkRollbackError(m)
        setError(m)
      }
      return null
    } finally {
      if (alive.current && mutation === mutationSeq.current) {
        mutating.current = false
        setPending(false)
        setHunkRollbackBusy(false)
      }
    }
  }, [projectId, task, checkpointTask])

  const toggleHunkSelection = useCallback((hunkId: string, selected: boolean) => {
    setSelectedHunkIds((prev) => selected ? [...new Set([...prev, hunkId])] : prev.filter((id) => id !== hunkId))
  }, [])

  const selectHunkGroup = useCallback((groupId: string, selected: boolean) => {
    setHunkRollbackPreview((preview) => {
      if (!preview) return preview
      const group = preview.requiredGroups.find((g) => g.group_id === groupId)
      if (!group) return preview
      const groupSet = new Set(group.hunk_ids)
      setSelectedHunkIds((prev) =>
        selected
          ? [...new Set([...prev, ...group.hunk_ids])]
          : prev.filter((id) => !groupSet.has(id))
      )
      return preview
    })
  }, [])

  const selectAllHunks = useCallback((selected: boolean) => {
    setHunkRollbackPreview((preview) => {
      if (!preview) return preview
      setSelectedHunkIds(selected ? preview.hunks.filter((h) => h.can_restore).map((h) => h.hunk_id) : [])
      return preview
    })
  }, [])

  const dismissHunkRollback = useCallback(() => {
    setHunkRollbackPreview(null)
    setHunkRollbackResult(null)
    setSelectedHunkIds([])
    setHunkRollbackError(null)
  }, [])

  return { sessions, pinnedIds, sessionId, task, rollbackTask, tools, activity, usage, context, execution, notice, noticeDetail, error, pending, loading,
    hunkRollbackPreview,
    hunkRollbackResult,
    selectedHunkIds,
    hunkRollbackBusy,
    hunkRollbackError,
    previewHunkRollback,
    rollbackHunks,
    toggleHunkSelection,
    selectHunkGroup,
    selectAllHunks,
    dismissHunkRollback,
    invalidate: () => { readSeq.current++ },
    restore,
    refresh,
    create: () => mutate(() => { sharedPreviewMedia.revokeBySession(sessionIdRef.current); return window.nexgraph.agent.newSession(projectId) }, apply),
    switchTo: (id: string) => mutate(() => { sharedPreviewMedia.revokeBySession(sessionIdRef.current); return window.nexgraph.agent.switchSession(projectId, id) }, apply),
    fork: (id: string, onApplied?: () => void) => mutate(() => { sharedPreviewMedia.revokeBySession(sessionIdRef.current); return window.nexgraph.agent.forkSession(projectId, id) }, apply, onApplied),
    togglePin: (id: string) => {
      const next = pinnedIds.includes(id) ? pinnedIds.filter((pin) => pin !== id) : [...pinnedIds, id]
      setPins({ projectId, ids: next })
      setError(writePins(projectId, next) ? '' : msg('Không thể lưu danh sách đã ghim. Các thay đổi có thể không được lưu.'))
    },
    rename: (id: string, title: string) => mutate(() => window.nexgraph.agent.renameSession(projectId, id, title)),
    remove: (id: string) => mutate(async () => {
      const generation = mutationSeq.current
      await window.nexgraph.agent.deleteSession(projectId, id)
      const saved = readPins(projectId)
      if (saved.includes(id) && !writePins(projectId, saved.filter((pin) => pin !== id)) && alive.current && activeProject.current === projectId) setError(msg('Không thể lưu danh sách đã ghim. Các thay đổi có thể không được lưu.'))
      if (alive.current && activeProject.current === projectId)
        setPins((current) => ({ projectId, ids: (current.projectId === projectId ? current.ids : saved).filter((pin) => pin !== id) }))
      return alive.current && generation === mutationSeq.current ? window.nexgraph.agent.snapshot(projectId) : null
    }, (snapshot) => { if (snapshot) apply(snapshot) }),
    saveExecution: (value: AgentExecutionSettings) => mutate(() => window.nexgraph.agent.setExecution(projectId, value), () => setExecution(value)),
    rollback: (opts?: { hunkIds?: string[] }) => {
      const targetTask = resolveRollbackTask(task, checkpointTask)
      if (!targetTask) return Promise.resolve()
      if (opts?.hunkIds) return rollbackHunks(opts.hunkIds).then(() => undefined)
      return mutate(async () => {
        const result = await window.nexgraph.agent.rollback(projectId, targetTask.id)
        const checkpoints = await window.nexgraph.agent.checkpoints(projectId, targetTask.id)
        return { result, remaining: checkpoints.filter((checkpoint) => !checkpoint.restored).map((checkpoint) => checkpoint.id) }
      }, ({ result, remaining }) => {
        const conflicts = result.conflicts.length ? tr(' Xung đột: {items}', { items: result.conflicts.map((c) => `${c.path}: ${c.reason}`).join('; ') }) : ''
        setNotice(msg('Đã khôi phục {count} tệp.{conflicts}', { count: result.restored.length, conflicts }))
        const updatedTarget = { ...targetTask, checkpointIds: remaining }
        if (task && task.id === targetTask.id) setTask(updatedTarget)
        setCheckpointTask(remaining.length > 0 ? updatedTarget : null)
      })
    }
  }
}

export type AgentWorkbench = ReturnType<typeof useAgentWorkbench>
