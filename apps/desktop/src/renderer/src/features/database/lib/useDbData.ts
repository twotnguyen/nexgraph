import { useCallback, useEffect, useState } from 'react'
import type { DbCommandArgs } from '@nexgraph/contracts/api'
import type {
  DbAccessFlowDetail,
  DbAccessFlowList,
  DbConceptualModel,
  DbCrudMatrix,
  DbDataDictionary,
  DbDependencyOrder,
  DbDfd
} from '@nexgraph/contracts/db-types'
import { errorMsg } from '../../../shared/lib/errorText'
import type { Message } from '../../../shared/lib/messages'

/** Các góc nhìn cần dữ liệu riêng từ engine (ngoài `schema` mà vỏ đã tải). */
export interface DbDataKinds {
  conceptual: DbConceptualModel
  dictionary: DbDataDictionary
  dependencyOrder: DbDependencyOrder
  crudMatrix: DbCrudMatrix
  accessFlows: DbAccessFlowList
  /** Cần `flowId` (số) và tuỳ chọn `full` (boolean) làm tham số thêm. */
  accessFlow: DbAccessFlowDetail
  dfd: DbDfd
}

/** Tham số thêm của lệnh (nhóm hàng, mã luồng, cờ `full`...). */
export type DbDataArg = string | number | boolean

/** Lệnh có dữ liệu riêng trong `DbDataKinds` và có chữ ký tương ứng trong contracts. */
type DbDataKind = keyof DbDataKinds & keyof DbCommandArgs

export interface DbData<T> {
  data: T | null
  loading: boolean
  error: Message | null
  reload: () => void
}

/**
 * Tải dữ liệu của một góc nhìn: tải lại khi đổi dự án hoặc `refreshKey` (đồ thị cập nhật / vỏ bấm thử lại) và bỏ kết quả
 * của yêu cầu cũ (`alive`), nên chuyển dự án nhanh không hiện nhầm dữ liệu. `arg` và `arg2` là tham số thứ hai và thứ ba tuỳ chọn
 * của lệnh (vd nhóm hàng của ma trận CRUD; mã luồng và cờ `full` của sơ đồ tuần tự); đổi một trong hai cũng tải lại.
 */
export function useDbData<K extends DbDataKind>(
  kind: K,
  projectId: string,
  refreshKey: string | number,
  ...args: DbCommandArgs[K]
): DbData<DbDataKinds[K]> {
  // Chỉ dùng cho phụ thuộc hiệu ứng và gọi runtime; kiểu tuple đã được contracts kiểm ở nơi gọi.
  const [arg, arg2] = args as DbDataArg[]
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
    // Không truyền `undefined` thừa làm đối số: các lệnh một tham số vẫn được gọi đúng như trước.
    const call = window.nexgraph.database[kind] as (pid: string, ...extra: DbDataArg[]) => Promise<DbDataKinds[K]>
    const extra = [arg, arg2]
    while (extra.length > 0 && extra[extra.length - 1] === undefined) extra.pop()
    call(projectId, ...(extra as DbDataArg[]))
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
  }, [kind, projectId, refreshKey, seq, arg, arg2])

  const reload = useCallback(() => setSeq((n) => n + 1), [])
  return { data, loading, error, reload }
}
