/** Giá trị enum của lược đồ, tra theo tên enum mà cột dùng làm kiểu. Vỏ cấp qua context cho thẻ bảng và bảng thông tin. */
import { createContext, useContext } from 'react'
import type { DbEnum } from '@nexgraph/contracts/db-types'

export type DbEnumValues = ReadonlyMap<string, readonly string[]>

/** Khoá là tên enum viết thường; trùng tên ở hai schema thì giữ enum đầu tiên, giống từ điển dữ liệu của engine. */
export function enumValuesByName(enums: readonly DbEnum[] | undefined): DbEnumValues {
  const out = new Map<string, readonly string[]>()
  for (const item of enums ?? []) {
    const key = item.name.toLowerCase()
    if (!out.has(key)) out.set(key, item.values)
  }
  return out
}

const DbEnumsContext = createContext<DbEnumValues>(new Map())

export const DbEnumsProvider = DbEnumsContext.Provider

export function useEnumValues(): (name: string | null | undefined) => readonly string[] | null {
  const values = useContext(DbEnumsContext)
  return (name) => (name ? (values.get(name.toLowerCase()) ?? null) : null)
}
