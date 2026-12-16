import { useMemo, useState } from 'react'
import type { DbTableUsage } from '@nexgraph/contracts/db-types'
import { tr } from '../../i18n/strings'
import { CRUD_OP_LABEL, fileName } from './lib/crudView'
import { groupUsageByFunction, type UsageFunction } from './lib/usageGroups'
import { useDbData } from './lib/useDbData'

export interface DbUsageFunctionsProps {
  projectId: string
  refreshKey: string | number
  usage: DbTableUsage
  onOpenCode: (file: string, line?: number) => void
  onOpenNode: (nodeId: string) => void
}

function FunctionRow({ item, onOpenCode, onOpenNode }: { item: UsageFunction } & Pick<DbUsageFunctionsProps, 'onOpenCode' | 'onOpenNode'>) {
  const [open, setOpen] = useState(false)
  const file = item.file
  const many = item.lines.length > 1
  const activate = () => {
    if (many) setOpen(!open)
    else if (file) onOpenCode(file, item.lines[0])
    else onOpenNode(item.nodeId)
  }
  return (
    <li className="db-usage-fn">
      <button type="button" className="db-usage-fn-head" aria-expanded={many ? open : undefined} title={file ?? undefined} onClick={activate}>
        <span className="db-usage-fn-ops">
          {item.ops.map((op) => (
            <span key={op} className={`db-crud-chip is-${op.toLowerCase()}`} title={CRUD_OP_LABEL[op]()}>
              {op}
            </span>
          ))}
        </span>
        <span className="db-ref-label">{item.label}</span>
        <span className="db-ref-loc">
          {file ? fileName(file) : ''}
          {item.lines.length === 1 ? `:${item.lines[0]}` : ''}
          {many ? ` · ${tr('{count} dòng', { count: item.lines.length })}` : ''}
        </span>
      </button>
      {many && open && file && (
        <ul className="db-usage-fn-lines">
          {item.lines.map((line) => (
            <li key={line}>
              <button type="button" className="db-dict-link mono" onClick={() => onOpenCode(file, line)}>
                {`${file}:${line}`}
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}

/** Các hàm đọc hoặc ghi bảng đang xem, mỗi hàm một dòng kèm thao tác C/R/U/D lấy từ Ma trận CRUD theo hàm. */
export function DbUsageFunctions({ projectId, refreshKey, usage, onOpenCode, onOpenNode }: DbUsageFunctionsProps) {
  const { data } = useDbData('crudMatrix', projectId, refreshKey, 'function')
  const items = useMemo(() => groupUsageByFunction(usage.readers, usage.writers, usage.table.id, data), [usage, data])
  return (
    <section className="db-section">
      <h4 className="db-section-title">{tr('Hàm đọc và ghi bảng này ({count})', { count: items.length })}</h4>
      {items.length === 0 ? (
        <p className="muted">{tr('Chưa phát hiện hàm nào đọc hoặc ghi trực tiếp bảng này.')}</p>
      ) : (
        <ul className="db-usage-fns">
          {items.map((item) => (
            <FunctionRow key={item.nodeId} item={item} onOpenCode={onOpenCode} onOpenNode={onOpenNode} />
          ))}
        </ul>
      )}
    </section>
  )
}
