import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { Changes, GraphFreshness, GraphStats } from '@nexgraph/contracts/graph-types'
import { errorMsg } from '../../shared/lib/errorText'
import { msg, type Message } from '../../shared/lib/messages'
import { emitGraphRefreshed, GRAPH_REFRESHED_EVENT, skippedRefreshMessage } from './coverageHelpers'

const RELOAD_MS = 300

const RUNNING_JOB_STATES = new Set(['queued', 'structure', 'resolve', 'running', 'waiting_llm'])

/**
 * Báo cáo thay đổi và độ mới đồ thị của project. Giữ nguyên snapshot đã công bố kèm cảnh báo `stale`
 * trong khi job làm mới/lập chỉ mục đang chạy; khi hủy hoặc lỗi tuyệt đối không xóa `stale` hay ghi đè snapshot.
 */
export function useChanges(projectId: string): {
  changes: Changes | null
  stats: GraphStats | null
  freshness: GraphFreshness | null
  loading: boolean
  refreshing: boolean
  error: Message | null
  statsError: Message | null
  refreshError: Message | null
  callResolutionRate: number | null
  unresolvedRefCount: number | null
  reload: () => void
  triggerRefresh: () => Promise<void>
} {
  const instanceId = useId()
  const [changes, setChanges] = useState<Changes | null>(null)
  const [stats, setStats] = useState<GraphStats | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const [statsError, setStatsError] = useState<Message | null>(null)
  const [refreshError, setRefreshError] = useState<Message | null>(null)
  const [callResolutionRate, setCallResolutionRate] = useState<number | null>(null)
  const [unresolvedRefCount, setUnresolvedRefCount] = useState<number | null>(null)
  const latestChanges = useRef(0)
  const latestStats = useRef(0)
  const latestRefresh = useRef(0)

  const load = useCallback(
    (opts?: { refresh?: boolean }) => {
      const mineChanges = ++latestChanges.current
      const mineStats = ++latestStats.current
      setLoading(true)
      window.nexgraph.graph
        .changes(projectId, opts)
        .then((c) => {
          if (mineChanges !== latestChanges.current) return // câu trả lời cũ đến muộn
          setChanges(c)
          setError(null)
        })
        .catch((e: { message?: string }) => {
          if (mineChanges === latestChanges.current) {
            setError(typeof e?.message === 'string' && e.message ? errorMsg(e.message) : msg('Không đọc được thay đổi'))
          }
        })
        .finally(() => {
          if (mineChanges === latestChanges.current) setLoading(false)
        })
      const statsCall = window.nexgraph.graph.stats?.(projectId)
      if (statsCall) {
        statsCall
          .then((nextStats) => {
            if (mineStats !== latestStats.current) return
            setStats(nextStats)
            setStatsError(null)
            setCallResolutionRate(nextStats.call_resolution_rate ?? null)
            setUnresolvedRefCount(nextStats.unresolved_ref_count ?? null)
          })
          .catch((e: unknown) => {
            if (mineStats !== latestStats.current) return
            // Ghi nhận lỗi thống kê để UI hiển thị, không ghi đè hoặc xóa snapshot cũ.
            setStatsError(errorMsg(e))
          })
      }
    },
    [projectId]
  )

  const triggerRefresh = useCallback(async () => {
    const req = ++latestRefresh.current
    setRefreshing(true)
    setRefreshError(null)
    try {
      const refreshFn = window.nexgraph.index?.refresh
      if (!refreshFn) {
        load({ refresh: true })
        return
      }
      const res = await refreshFn(projectId)
      if (req !== latestRefresh.current) return // Đã có lượt mới hơn hoặc job bị hủy
      if (res?.status === 'ok') {
        load({ refresh: false })
        emitGraphRefreshed(projectId, instanceId)
      } else if (res?.status === 'skipped') {
        setRefreshError(skippedRefreshMessage(res.reason))
      }
    } catch (e: unknown) {
      if (req !== latestRefresh.current) return
      setRefreshError(errorMsg(e))
      // Không xóa stale hoặc ghi đè snapshot khi refresh thất bại.
    } finally {
      if (req === latestRefresh.current) setRefreshing(false)
    }
  }, [projectId, load, instanceId])

  useEffect(() => {
    setChanges(null)
    setStats(null)
    setError(null)
    setStatsError(null)
    setRefreshError(null)
    setRefreshing(false)
    setCallResolutionRate(null)
    setUnresolvedRefCount(null)
    load()
    let timer: ReturnType<typeof setTimeout> | null = null
    const scheduleReload = () => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        load({ refresh: false })
      }, RELOAD_MS)
    }
    const onRefreshed = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId?: string; source?: string }>).detail
      if (!detail || detail.projectId !== projectId || detail.source === instanceId) return
      load({ refresh: false })
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(GRAPH_REFRESHED_EVENT, onRefreshed)
    }
    const off = window.nexgraph.index.onEvent((e) => {
      if (e.project_id !== projectId) return
      if (e.type === 'job_progress') {
        if (RUNNING_JOB_STATES.has(e.state)) {
          setRefreshing(true)
          setRefreshError(null)
        } else if (e.state === 'cancelled') {
          latestRefresh.current++
          setRefreshing(false)
          // Hủy job: giữ nguyên snapshot đã công bố và trạng thái stale.
        } else if (e.state === 'error') {
          latestRefresh.current++
          setRefreshing(false)
          setRefreshError(e.message ? errorMsg(e.message) : msg('Lập chỉ mục thất bại'))
          // Lỗi job: giữ nguyên snapshot đã công bố và trạng thái stale.
        } else if (e.state === 'done') {
          latestRefresh.current++
          setRefreshing(false)
          setRefreshError(null)
          scheduleReload()
        }
        return
      }
      if (e.type !== 'changes_updated' && e.type !== 'graph_updated') return
      if (e.type === 'graph_updated') {
        latestRefresh.current++
        setRefreshing(false)
        setRefreshError(null)
      }
      scheduleReload()
    })
    return () => {
      off()
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(GRAPH_REFRESHED_EVENT, onRefreshed)
      }
      if (timer) clearTimeout(timer)
      latestChanges.current++
      latestStats.current++
      latestRefresh.current++
    }
  }, [projectId, load, instanceId])

  const freshness = useMemo<GraphFreshness | null>(() => {
    if (!stats) return null
    return {
      indexed_at: stats.indexed_at ?? null,
      index_commit: stats.index_commit ?? null,
      head_commit: stats.head_commit ?? null,
      changed_files: stats.changed_files ?? null,
      stale: Boolean(stats.stale),
      pipeline_mismatch: stats.pipeline_mismatch,
      resolution_config_changed: stats.resolution_config_changed,
      stale_reasons: stats.stale_reasons,
      changed_file_paths: stats.changed_file_paths
    }
  }, [stats])

  return {
    changes,
    stats,
    freshness,
    loading,
    refreshing,
    error,
    statsError,
    refreshError,
    callResolutionRate,
    unresolvedRefCount,
    reload: () => load(),
    triggerRefresh
  }
}
