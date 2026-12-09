import type { ApprovalRequest } from '@nexgraph/contracts/agent-types'
import { tr } from '../../i18n/strings'
import { ApprovalCard } from './ApprovalCard'
import type { AgentInspection } from './useAgentWorkbench'

export interface AgentApprovalCardProps {
  approvals: ApprovalRequest[]
  disabled: boolean
  onDecide: (id: string, allow: boolean) => void
  onInspect?: (inspection: AgentInspection) => void
}

/** Khối danh sách thẻ duyệt thao tác (sửa/ghi tệp, chạy lệnh, truy cập web) đang chờ người dùng xác nhận. */
export function AgentApprovalCard({ approvals, disabled, onDecide, onInspect }: AgentApprovalCardProps) {
  if (approvals.length === 0) return null
  return (
    <div className="approvals">
      {approvals.map((request) => (
        <ApprovalCard
          key={request.id}
          request={request}
          disabled={disabled}
          onDecide={(allow) => onDecide(request.id, allow)}
          onInspect={(fileRequest) => onInspect?.({
            id: fileRequest.id,
            title: tr('Đề xuất · {path}', { path: fileRequest.path }),
            file: fileRequest.path,
            before: fileRequest.before,
            after: fileRequest.after
          })}
        />
      ))}
    </div>
  )
}
