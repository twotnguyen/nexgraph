import { useState, type ReactNode } from 'react'
import type { CreatePinnedReportInput } from '@nexgraph/contracts/view-shell'
import { tr } from '../../i18n/strings'
import { ViewActionBar, type ViewAskContext } from './ViewShell'
import './legacy-view-frame.css'

export interface LegacyViewFrameProps {
  viewId: string
  title: string
  summary: string
  projectId: string
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => Promise<unknown>
  children: ReactNode
}

/**
 * Thanh hành động chuẩn (Hỏi Nex · Nhờ Nex vẽ · Ghim vào Báo cáo) cho các thẻ canvas có sẵn từ trước
 * (Bản đồ, Luồng, Cơ sở dữ liệu, Graph) để mọi góc nhìn dùng chung một cách hỏi/ghim như các thẻ mới.
 */
export function LegacyViewFrame({
  viewId,
  title,
  summary,
  projectId,
  onAskNex,
  onAskDraw,
  onPinReport,
  children
}: LegacyViewFrameProps) {
  const [pinned, setPinned] = useState(false)
  const [busy, setBusy] = useState<'pin' | null>(null)
  const hasActions = Boolean(onAskNex || onAskDraw || onPinReport)

  const pin = onPinReport
    ? async () => {
        setBusy('pin')
        try {
          await onPinReport({ view_id: viewId, title, kind: 'summary', data: { project_id: projectId, summary } })
          setPinned(true)
        } finally {
          setBusy(null)
        }
      }
    : undefined

  return (
    <div className="legacy-view-frame" data-view-id={viewId}>
      {hasActions && (
        <ViewActionBar
          className="legacy-view-frame-actions"
          viewId={viewId}
          title={tr(title)}
          summary={tr(summary)}
          onAskNex={onAskNex}
          onAskDraw={onAskDraw}
          onPinReport={pin}
          pinned={pinned}
          busyAction={busy}
        />
      )}
      <div className="legacy-view-frame-body">{children}</div>
    </div>
  )
}
