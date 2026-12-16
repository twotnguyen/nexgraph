import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { memo, type CSSProperties } from 'react'
import { tr } from '../../i18n/strings'
import { UML_NODE_W, type UmlEnumData } from './lib/umlLayout'

const handleStyle = (top: string): CSSProperties => ({
  top,
  width: 2,
  height: 2,
  minWidth: 2,
  minHeight: 2,
  opacity: 0,
  border: 0,
  background: 'transparent',
  pointerEvents: 'none'
})

/** Kiểu enum của lược đồ, vẽ thành lớp `«enumeration»` với các giá trị cho phép. */
export const UmlEnumNode = memo(function UmlEnumNode({ data }: NodeProps<Node<UmlEnumData>>) {
  return (
    <div className="db-uml-node is-enum" style={{ width: UML_NODE_W }}>
      <Handle id="tl" type="target" position={Position.Left} style={handleStyle('50%')} isConnectable={false} />
      <Handle id="tr" type="target" position={Position.Right} style={handleStyle('50%')} isConnectable={false} />
      <div className="db-uml-head">
        <span className="db-uml-stereo">«enumeration»</span>
        <span className="db-uml-name" title={data.name}>
          {data.name}
        </span>
      </div>
      <ul className="db-uml-rows">
        {data.values.map((value) => (
          <li key={value} className="db-uml-row">
            <span className="db-uml-attr">{value}</span>
          </li>
        ))}
      </ul>
      {data.hiddenCount > 0 && <div className="db-uml-more">{tr('+ {count} giá trị nữa', { count: data.hiddenCount })}</div>}
    </div>
  )
})
