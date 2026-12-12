import type { ArchPattern, GraphNode } from '@nexgraph/contracts/graph-types'
import { ArchPatternBadge } from '../../../features/architecture/ArchPatternBadge'
import { CollabBar } from '../../../features/collab/CollabUi'
import { QuickActionBar } from '../../layout/WorkbenchBar'
import { Icon } from '../../../shared/ui/icons'
import { PersonaToggle } from '../../../shared/ui/PersonaToggle'
import { shortPath } from '../../../shared/lib/formatPath'
import { tr, vi } from '../../../i18n/strings'

interface WorkspaceHeaderProps {
  projectPath: string
  archPattern?: ArchPattern | null
  hosted: boolean
  chatOpen: boolean
  chatId: string
  backLabel: string
  indexNotice?: string
  pathFrom: GraphNode | null
  pathMaxHops?: number
  pathDirected?: boolean
  onChangePathMaxHops?: (hops: number) => void
  onChangePathDirected?: (directed: boolean) => void
  onBack?: () => void
  onOpenArchPattern?: (layerId?: string) => void
  onAskNex?: (prompt: string) => void
  onToggleChat: () => void
  onExport: () => void
  onCancelPath: () => void
}

/** Thanh tiêu đề vùng giữa: quay lại, đường dẫn dự án, chip mô hình kiến trúc, thao tác nhanh, cộng tác và biểu ngữ chọn đích tìm đường. */
export function WorkspaceHeader({
  projectPath,
  archPattern = null,
  hosted,
  chatOpen,
  chatId,
  backLabel,
  indexNotice,
  pathFrom,
  pathMaxHops = 4,
  pathDirected = true,
  onChangePathMaxHops,
  onChangePathDirected,
  onBack,
  onOpenArchPattern,
  onAskNex,
  onToggleChat,
  onExport,
  onCancelPath
}: WorkspaceHeaderProps) {
  return (
    <>
      <header className="ws-head">
        {onBack && (
          <button type="button" className="ws-back" title={backLabel} aria-label={backLabel} onClick={onBack}>
            <span aria-hidden="true">←</span>
            <span className="ws-back-text">{backLabel.replace(/^←\s*/, '')}</span>
          </button>
        )}
        <span className="ws-path muted mono" title={projectPath}>{shortPath(projectPath, 52)}</span>
        <ArchPatternBadge
          pattern={archPattern}
          onOpenArch={onOpenArchPattern}
          onAskNex={!hosted ? onAskNex : undefined}
        />
        <QuickActionBar />
        <PersonaToggle compact />
        <span className="ws-actions">
          {!hosted && (
            <button type="button" aria-label={vi.chat.toggle} title={`${vi.chat.toggle} · Ctrl+L`} aria-pressed={chatOpen}
              aria-controls={chatId} onClick={onToggleChat}>
              <Icon name="spark" size={16} /><span>{vi.chat.title}</span>
            </button>
          )}
          <button type="button" aria-label={vi.workspace.export} title={vi.workspace.export} onClick={onExport}>
            <Icon name="export" size={16} /><span>{vi.workspace.export}</span>
          </button>
        </span>
      </header>
      {indexNotice && <div role="status" className="ws-index-status muted">{indexNotice}</div>}
      <CollabBar />
      {pathFrom && (
        <div role="status" aria-label={vi.path.pickingLabel} className="pick-banner">
          <span>{vi.path.picking(pathFrom.label)}</span>
          {onChangePathMaxHops && (
            <label className="pick-opt">
              <span>{tr('Tối đa')}</span>
              <select aria-label={tr('Số bước tối đa')} value={pathMaxHops}
                onChange={(e) => onChangePathMaxHops(Number.parseInt(e.target.value, 10))}>
                {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
          )}
          {onChangePathDirected && (
            <label className="pick-opt">
              <input type="checkbox" checked={pathDirected} onChange={(e) => onChangePathDirected(e.target.checked)} />
              <span>{tr('Có hướng')}</span>
            </label>
          )}
          <button type="button" onClick={onCancelPath}>{vi.path.cancel}</button>
        </div>
      )}
    </>
  )
}
