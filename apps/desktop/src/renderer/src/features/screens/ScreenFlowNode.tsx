import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { FLOW_NODE_H, FLOW_NODE_W, type ScreenFlowNodeData } from './screensModel'

export const hiddenHandleStyle = { opacity: 0, pointerEvents: 'none' as const }

export function ScreenFlowNode({ data }: NodeProps<Node<ScreenFlowNodeData>>) {
  return (
    <div
      className={`screens-flow-node${data.selected ? ' is-selected' : ''}`}
      style={{ width: FLOW_NODE_W, minHeight: FLOW_NODE_H }}
      title={data.routeText ? `${data.label} (${data.routeText})` : data.label}
    >
      <Handle type="target" position={Position.Left} style={hiddenHandleStyle} isConnectable={false} />
      <Handle type="source" position={Position.Right} style={hiddenHandleStyle} isConnectable={false} />
      <div className="screens-flow-node-head">
        <span className="screens-flow-node-name">{data.label}</span>
        {data.framework && <span className="screens-flow-node-fw">{data.framework}</span>}
      </div>
      <div className="screens-flow-node-route">{data.routeText || '—'}</div>
      <div className="screens-flow-node-stats">
        <span>{data.apiCount} API</span>
        <span>{data.stateCount} state</span>
      </div>
    </div>
  )
}

export const screenFlowNodeTypes = { screenFlow: ScreenFlowNode }
