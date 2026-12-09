import type { AiSettings } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { Icon } from '../../shared/ui/icons'
import { PopoverMenu, type MenuItem } from '../../shared/ui/PopoverMenu'
import type { AgentViewMode } from './agentPanelModel'

export interface AgentToolbarProps {
  view: AgentViewMode
  sessionTitle?: string
  cfg: AiSettings | null
  busy: boolean
  checking: boolean
  workLocked: boolean
  dock?: 'left' | 'right'
  onSetView: (view: AgentViewMode) => void
  onToggleHistory: () => void
  onNewSession: () => void
  onOpenConnect: () => void
  onConnectOpenCode?: () => void
  onToggleDock?: () => void
  onOpenSettings: () => void
  onClose?: () => void
}

/** Thanh tiêu đề của khung Trợ lý AI: tiêu đề phiên, nút lịch sử, phiên mới, menu thao tác và đóng. */
export function AgentToolbar({
  view,
  sessionTitle,
  cfg,
  busy,
  checking,
  workLocked,
  dock,
  onSetView,
  onToggleHistory,
  onNewSession,
  onOpenConnect,
  onConnectOpenCode,
  onToggleDock,
  onOpenSettings,
  onClose
}: AgentToolbarProps) {
  const menu: MenuItem[] = [
    { label: tr('Kết nối AI'), icon: 'plug', disabled: busy || checking, onSelect: onOpenConnect },
    ...(onConnectOpenCode ? [{ label: vi.chat.connectOpenCode, icon: 'plug' as const, onSelect: onConnectOpenCode }] : []),
    { label: tr('Quyền & giới hạn'), icon: 'shield', onSelect: () => onSetView('settings') },
    // Chuyển bên làm khung dựng lại từ đầu, nên khoá khi đang có lượt chạy để không huỷ lượt đó.
    ...(onToggleDock ? [{ label: dock === 'left' ? tr('Chuyển khung chat sang phải') : tr('Chuyển khung chat sang trái'), icon: dock === 'left' ? 'panelRight' as const : 'panelLeft' as const, disabled: busy || checking, onSelect: onToggleDock }] : []),
    { label: vi.chat.settings, icon: 'sliders', onSelect: onOpenSettings }
  ]

  return (
    <header className="agent-head">
      {view !== 'chat' && (
        <button type="button" className="agent-icon-button" aria-label={tr('Về cuộc trò chuyện')} title={tr('Về cuộc trò chuyện')} onClick={() => onSetView('chat')}>
          <Icon name="back" size={16} />
        </button>
      )}
      <h2 title={view === 'chat' ? sessionTitle : undefined}>
        {view === 'history' ? tr('Trò chuyện') : view === 'settings' ? tr('Quyền & giới hạn') : sessionTitle ?? vi.chat.title}
      </h2>
      {cfg && view === 'chat' && (
        <span className="agent-model agent-runtime" title={tr('Runtime agent')}>
          {cfg.runtime === 'nex' ? 'Nex' : 'Pi'}
        </span>
      )}
      <div className="agent-actions">
        <button type="button" className="agent-icon-button" aria-label={tr('Lịch sử')} title={tr('Lịch sử trò chuyện')} aria-pressed={view === 'history'} disabled={workLocked} onClick={onToggleHistory}>
          <Icon name="history" size={16} />
        </button>
        <button type="button" className="agent-icon-button" aria-label={tr('Phiên mới')} title={tr('Phiên mới')} disabled={workLocked} onClick={onNewSession}>
          <Icon name="plus" size={16} />
        </button>
        <PopoverMenu label={tr('Thêm thao tác')} buttonClass="agent-icon-button" trigger={<Icon name="more" size={16} />} items={menu} />
        {onClose && (
          <button type="button" className="agent-icon-button" onClick={onClose} aria-label={vi.chat.close} title={vi.chat.close}>
            <Icon name="close" size={15} />
          </button>
        )}
      </div>
    </header>
  )
}
