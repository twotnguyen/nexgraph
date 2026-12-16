import { createContext, useContext } from 'react'
import type { DbDiagnostic } from '@nexgraph/contracts/db-types'
import { tr } from '../../i18n/strings'

export interface DbDiagBadges {
  byTable: ReadonlyMap<string, { count: number; severity: DbDiagnostic['severity'] }>
  /** Chọn bảng và mở bảng thông tin ở thẻ Chẩn đoán. */
  open: (tableId: string) => void
}

const DbDiagBadgeContext = createContext<DbDiagBadges>({ byTable: new Map(), open: () => {} })

export const DbDiagBadgeProvider = DbDiagBadgeContext.Provider

/** Số vấn đề chẩn đoán của một bảng, gắn trên thẻ bảng ở các sơ đồ. Bảng không có vấn đề thì không vẽ gì. */
export function DbDiagBadge({ tableId }: { tableId: string }) {
  const { byTable, open } = useContext(DbDiagBadgeContext)
  const info = byTable.get(tableId)
  if (!info) return null
  const label = tr('{count} chẩn đoán schema', { count: info.count })
  return (
    <button
      type="button"
      className={`db-diag-count is-${info.severity} nodrag nopan`}
      aria-label={label}
      title={label}
      onClick={(event) => {
        event.stopPropagation()
        open(tableId)
      }}
    >
      {info.count}
    </button>
  )
}
