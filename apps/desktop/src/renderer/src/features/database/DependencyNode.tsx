import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { memo, type CSSProperties } from 'react'
import { tr } from '../../i18n/strings'
import type { DepBandData, DepNodeData } from './lib/dependencyLayout'

const hiddenHandle = (position: 'start' | 'end', axis: 'x' | 'y'): CSSProperties => {
  const offset = position === 'start' ? '38%' : '62%'
  return {
    ...(axis === 'x' ? { left: offset } : { top: offset }),
    width: 2,
    height: 2,
    minWidth: 2,
    minHeight: 2,
    opacity: 0,
    border: 0,
    background: 'transparent',
    pointerEvents: 'none'
  }
}

/**
 * Bảng trong "Phụ thuộc và thứ tự" (`type-dependency.md`): tên bảng và huy hiệu `N in` (số bảng khác phụ thuộc vào nó).
 * Tám handle ẩn: `s*` là điểm xuất phát (bảng con), `t*` là điểm đến (bảng cha) ở bốn cạnh; lệch 38% / 62% để hai đường
 * cùng cạnh không chồng lên nhau.
 */
export const DependencyNode = memo(function DependencyNode({ data, selected }: NodeProps<Node<DepNodeData>>) {
  const { table } = data
  const isSelected = Boolean(selected || data.selected)
  const classes = ['db-dep-node', isSelected ? 'is-selected' : '', table.in_cycle ? 'is-cycle' : ''].filter(Boolean).join(' ')
  return (
    <div className={classes} data-table-id={table.id} data-rank={table.rank} title={table.full_name}>
      <Handle id="st" type="source" position={Position.Top} style={hiddenHandle('start', 'x')} isConnectable={false} />
      <Handle id="sb" type="source" position={Position.Bottom} style={hiddenHandle('start', 'x')} isConnectable={false} />
      <Handle id="sl" type="source" position={Position.Left} style={hiddenHandle('start', 'y')} isConnectable={false} />
      <Handle id="sr" type="source" position={Position.Right} style={hiddenHandle('start', 'y')} isConnectable={false} />
      <Handle id="tt" type="target" position={Position.Top} style={hiddenHandle('end', 'x')} isConnectable={false} />
      <Handle id="tb" type="target" position={Position.Bottom} style={hiddenHandle('end', 'x')} isConnectable={false} />
      <Handle id="tl" type="target" position={Position.Left} style={hiddenHandle('end', 'y')} isConnectable={false} />
      <Handle id="tr" type="target" position={Position.Right} style={hiddenHandle('end', 'y')} isConnectable={false} />

      <span className="db-dep-name">{table.label}</span>
      {table.self_reference && (
        <span className="db-dep-mark" title={tr('Tự tham chiếu (không phải vòng khoá ngoại)')} aria-label={tr('Tự tham chiếu (không phải vòng khoá ngoại)')}>
          ↺
        </span>
      )}
      {table.fan_in > 0 && (
        <span className="db-dep-badge" title={tr('{count} bảng phụ thuộc vào bảng này', { count: table.fan_in })}>
          {table.fan_in} in
        </span>
      )}
    </div>
  )
})

/** Dải nền của một hạng: chỉ là nhãn "Hạng N" và đường kẻ ngăn cách, không nhận chuột. */
export const DependencyBandNode = memo(function DependencyBandNode({ data }: NodeProps<Node<DepBandData>>) {
  return (
    <div className="db-dep-band" data-rank={data.rank}>
      <span className="db-dep-band-label">
        {tr('Hạng {rank}', { rank: data.rank })}
        {data.rank === 0 && <small>{tr('tạo trước')}</small>}
      </span>
    </div>
  )
})
