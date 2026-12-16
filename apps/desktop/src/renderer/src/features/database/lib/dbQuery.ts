import { createContext, useContext } from 'react'

const DbQueryContext = createContext('')

/** Từ khoá tìm kiếm đang gõ, đã cắt trắng và viết thường; các chế độ dùng để tô sáng cột khớp. */
export const DbQueryProvider = DbQueryContext.Provider

export function useColumnMatcher(): (name: string, type?: string | null) => boolean {
  const query = useContext(DbQueryContext)
  return (name, type) => query !== '' && (name.toLowerCase().includes(query) || (type ?? '').toLowerCase().includes(query))
}
