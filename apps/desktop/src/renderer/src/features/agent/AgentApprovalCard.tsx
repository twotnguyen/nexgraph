import type { ApprovalRequest, RejectedApprovalInfo } from '@nexgraph/contracts/agent-types'
import { tr } from '../../i18n/strings'
import { ApprovalCard } from './ApprovalCard'
import type { AgentInspection } from './useAgentWorkbench'

export interface RejectedApprovalItem {
  request: ApprovalRequest
  reason?: string
  feedback?: string
}

export interface AgentApprovalCardProps {
  approvals: ApprovalRequest[]
  rejectedApprovals?: RejectedApprovalItem[]
  disabled: boolean
  onDecide: (id: string, allow: boolean, feedback?: string) => void
  onReopen?: (rejectedRequestId: string) => void
  onInspect?: (inspection: AgentInspection) => void
}

/** Khối danh sách thẻ duyệt thao tác (sửa/ghi tệp, chạy lệnh, truy cập web) đang chờ người dùng xác nhận. */
export function AgentApprovalCard({
  approvals,
  rejectedApprovals = [],
  disabled,
  onDecide,
  onReopen,
  onInspect
}: AgentApprovalCardProps) {
  if (approvals.length === 0 && rejectedApprovals.length === 0) return null
  return (
    <div className="approvals">
      {approvals.map((request) => (
        <ApprovalCard
          key={request.id}
          request={request}
          disabled={disabled}
          onDecide={(allow, feedback) => onDecide(request.id, allow, feedback)}
          onRejectWithFeedback={(feedback) => onDecide(request.id, false, feedback)}
          onInspect={(fileRequest) => onInspect?.({
            id: fileRequest.id,
            title: tr('Đề xuất · {path}', { path: fileRequest.path }),
            file: fileRequest.path,
            before: fileRequest.before,
            after: fileRequest.after
          })}
        />
      ))}
      {rejectedApprovals.map((item) => {
        const rejectedState: RejectedApprovalInfo = {
          requestId: item.request.id,
          ...(item.reason ? { reason: item.reason } : {}),
          ...(item.feedback ? { feedback: item.feedback } : {})
        }
        return (
          <ApprovalCard
            key={`rejected:${item.request.id}`}
            request={item.request}
            disabled={disabled}
            rejectedState={rejectedState}
            onDecide={(allow, feedback) => onDecide(item.request.id, allow, feedback)}
            onReopen={onReopen ? () => onReopen(item.request.id) : undefined}
          />
        )
      })}
    </div>
  )
}
