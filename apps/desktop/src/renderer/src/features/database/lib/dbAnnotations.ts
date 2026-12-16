/**
 * Chú thích người dùng tự nhập (mô tả bảng/cột, nhãn quan hệ), lưu ở `app.db` qua engine nên không mất khi lập chỉ mục lại.
 * Vỏ tải một lần cho cả thẻ và phát qua context; góc nhìn nào cần thì đọc, sửa xong mọi nơi cùng thấy.
 */
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { DbAnnotation, DbAnnotationKind } from '@nexgraph/contracts/db-types'

export interface DbAnnotations {
  list: readonly DbAnnotation[]
  get: (kind: DbAnnotationKind, key: string) => string | undefined
  /** Giá trị rỗng là xoá. Ném lỗi khi lưu thất bại để ô đang sửa giữ nguyên chữ đang gõ. */
  save: (kind: DbAnnotationKind, key: string, value: string) => Promise<void>
}

const EMPTY: DbAnnotations = { list: [], get: () => undefined, save: async () => {} }

const DbAnnotationsContext = createContext<DbAnnotations>(EMPTY)

export const columnDescKey = (tableFullName: string, column: string): string => `${tableFullName}.${column}`

export function useDbAnnotations(): DbAnnotations {
  return useContext(DbAnnotationsContext)
}

export function DbAnnotationsProvider({ projectId, children }: { projectId: string; children: ReactNode }) {
  const [list, setList] = useState<readonly DbAnnotation[]>([])
  // Lần tải đầu trả về sau một lần lưu thì đã cũ: bỏ.
  const saved = useRef(false)

  useEffect(() => {
    let alive = true
    saved.current = false
    Promise.resolve(window.nexgraph.database.annotations(projectId))
      .then((result) => {
        if (alive && !saved.current && Array.isArray(result)) setList(result)
      })
      .catch(() => {
        /* Không tải được thì vẫn xem được lược đồ, chỉ thiếu chú thích tự nhập. */
      })
    return () => {
      alive = false
    }
  }, [projectId])

  const save = useCallback(
    async (kind: DbAnnotationKind, key: string, value: string) => {
      const result = await window.nexgraph.database.setAnnotation(projectId, kind, key, value)
      saved.current = true
      setList(result)
    },
    [projectId]
  )

  const value = useMemo<DbAnnotations>(() => {
    const index = new Map(list.map((note) => [`${note.kind}\n${note.key}`, note.value]))
    return { list, save, get: (kind, key) => index.get(`${kind}\n${key}`) }
  }, [list, save])

  return createElement(DbAnnotationsContext.Provider, { value }, children)
}
