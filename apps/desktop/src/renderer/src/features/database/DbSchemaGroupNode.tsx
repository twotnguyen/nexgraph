import type { Node, NodeProps } from '@xyflow/react'
import { memo } from 'react'
import { tr } from '../../i18n/strings'
import type { DbSchemaGroupData } from './dbElkLayout'

/**
 * Khung nhóm Schema dạng nét đứt (MIT tham chiếu `RepoTrace/FolderGroupNode` & `diagram-design`):
 * - Thân khung đặt `pointer-events: none` và `zIndex: 0` để không chặn click vào bảng con (`zIndex: 10`) hay cạnh FK.
 * - Nhãn schema kiểu eyebrow chữ in hoa mono ở góc trên trái (`pointer-events: auto`) cho phép lọc nhanh theo schema.
 */
export const DbSchemaGroupNode = memo(function DbSchemaGroupNode({ data }: NodeProps<Node<DbSchemaGroupData>>) {
  return (
    <div
      className={`db-schema-group${data.activeFilter ? ' is-active' : ''}`}
      data-schema-group={data.schema}
    >
      <div className="db-schema-group-head">
        <button
          type="button"
          className="db-schema-group-label nodrag nopan"
          title={tr('Lọc theo schema {schema}', { schema: data.schema })}
          onClick={(event) => {
            event.stopPropagation()
            data.onSelectSchema?.(data.schema)
          }}
        >
          <span>{data.schema.toUpperCase()}</span>
          <span className="db-schema-group-count">{data.tableCount}</span>
        </button>
      </div>
    </div>
  )
})
