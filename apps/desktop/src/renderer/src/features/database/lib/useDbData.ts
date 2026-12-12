import { useCallback, useEffect, useState } from 'react'
import type { DbConceptualModel, DbDataDictionary, DbDependencyOrder } from '@nexgraph/contracts/db-types'
import { errorMsg } from '../../../shared/lib/errorText'
import type { Message } from '../../../shared/lib/messages'

/** Các góc nhìn cần dữ liệu riêng từ engine (ngoài `schema` mà vỏ đã tải). */
export interface DbDataKinds {
  conceptual: DbConceptualModel
  dictionary: DbDataDictionary
  dependencyOrder: DbDependencyOrder
}

export interface DbData<T> {
  data: T | null
  loading: boolean
  error: Message | null
  reload: () => void
}

/**
 * Tải dữ liệu của một góc nhìn: tải lại khi đổi dự án hoặc `refreshKey` (đồ thị cập nhật / vỏ bấm thử lại) và bỏ kết quả
 * của yêu cầu cũ (`alive`), nên chuyển dự án nhanh không hiện nhầm dữ liệu.
 */
export function useDbData<K extends keyof DbDataKinds>(kind: K, projectId: string, refreshKey: string | number): DbData<DbDataKinds[K]> {
  const [data, setData] = useState<DbDataKinds[K] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Message | null>(null)
  const [seq, setSeq] = useState(0)

  useEffect(() => {
    void refreshKey
    void seq
    let alive = true
    setLoading(true)
    setError(null)
    ;(window.nexgraph.database[kind](projectId) as Promise<DbDataKinds[K]>)
      .then((result) => {
        if (!alive) return
        setData(result)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setError(errorMsg(err))
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [kind, projectId, refreshKey, seq])

  const reload = useCallback(() => setSeq((n) => n + 1), [])
  return { data, loading, error, reload }
}
