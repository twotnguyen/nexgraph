import type {
  ApprovalRequest,
  HunkRollbackPreview as HunkRollbackPreviewType,
  HunkRollbackPreviewItem,
  HunkRollbackResult,
  RejectedApprovalInfo
} from '@nexgraph/contracts/agent-types'
import { tr } from '../../i18n/strings'
import { ApprovalCard } from './ApprovalCard'
import { HunkRollbackPreview } from './HunkRollbackPreview'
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
  hunkRollbackPreview?: HunkRollbackPreviewType | null
  hunkRollbackResult?: HunkRollbackResult | null
  selectedHunkIds?: string[]
  hunkRollbackBusy?: boolean
  hunkRollbackError?: string | null
  onToggleHunkSelection?: (hunkId: string, selected: boolean) => void
  onSelectHunkGroup?: (groupId: string, selected: boolean) => void
  onSelectAllHunks?: (selected: boolean) => void
  onApplyHunkRollback?: (selectedHunkIds: string[]) => void
  onCancelHunkRollback?: () => void
  onInspectHunk?: (item: HunkRollbackPreviewItem) => void
  onDecide: (id: string, allow: boolean, feedback?: string) => void
  onReopen?: (rejectedRequestId: string) => void
  onInspect?: (inspection: AgentInspection) => void
}

/** Khối danh sách thẻ duyệt thao tác (sửa/ghi tệp, chạy lệnh, truy cập web) đang chờ người dùng xác nhận. */
export function AgentApprovalCard({
  approvals,
  rejectedApprovals = [],
  disabled,
  hunkRollbackPreview,
  hunkRollbackResult,
  selectedHunkIds,
  hunkRollbackBusy,
  hunkRollbackError,
  onToggleHunkSelection,
  onSelectHunkGroup,
  onSelectAllHunks,
  onApplyHunkRollback,
  onCancelHunkRollback,
  onInspectHunk,
  onDecide,
  onReopen,
  onInspect
}: AgentApprovalCardProps) {
  if (approvals.length === 0 && rejectedApprovals.length === 0 && !hunkRollbackPreview) return null
  return (
    <div className="approvals">
      {approvals.map((request, index) => (
        <ApprovalCard
          key={request.id}
          request={request}
          disabled={disabled}
          {...(index === 0 && hunkRollbackPreview
            ? {
                hunkRollbackPreview,
                hunkRollbackResult,
                selectedHunkIds,
                hunkRollbackBusy,
                hunkRollbackError,
                onToggleHunkSelection,
                onSelectHunkGroup,
                onSelectAllHunks,
                onApplyHunkRollback,
                onInspectHunk
              }
            : {})}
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
      {approvals.length === 0 && hunkRollbackPreview && (
        <HunkRollbackPreview
          preview={hunkRollbackPreview}
          result={hunkRollbackResult}
          selectedHunkIds={selectedHunkIds}
          disabled={disabled}
          busy={hunkRollbackBusy}
          error={hunkRollbackError}
          onToggleHunk={onToggleHunkSelection}
          onSelectGroup={onSelectHunkGroup}
          onSelectAll={onSelectAllHunks}
          onApplyRollback={onApplyHunkRollback}
          onCancel={onCancelHunkRollback}
          onInspectHunk={onInspectHunk}
        />
      )}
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
