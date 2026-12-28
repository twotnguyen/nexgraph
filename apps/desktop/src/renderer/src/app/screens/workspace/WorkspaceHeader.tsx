import type { ArchPattern, GraphFreshness, GraphNode } from '@nexgraph/contracts/graph-types'
import { useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArchPatternBadge } from '../../../features/architecture/ArchPatternBadge'
import { FreshnessStatus } from '../../../features/changes/FreshnessStatus'
import { CollabBar } from '../../../features/collab/CollabUi'
import { tr, vi } from '../../../i18n/strings'
import { shortcutHint, useKeybindings } from '../../../shared/lib/commands'
import { shortPath } from '../../../shared/lib/formatPath'
import type { Message } from '../../../shared/lib/messages'
import { Icon } from '../../../shared/ui/icons'
import { QuickActionBar } from '../../layout/WorkbenchBar'

interface WorkspaceHeaderProps {
  projectPath: string
  archPattern?: ArchPattern | null
  freshness?: GraphFreshness | null
  lastIndexedFallback?: number | null
  freshnessRefreshing?: boolean
  freshnessError?: Message | null
  hosted: boolean
  hidden?: boolean
  showQuickActions?: boolean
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
  onRefreshGraph?: () => void | Promise<void>
  onReindex?: () => void
  onOpenCode?: (file: string, line?: number) => void
  onToggleChat: () => void
  onExport: () => void
  onCancelPath: () => void
}

/**
 * Hàng ← Tổng quan + đường dẫn dự án + chip mô hình + thao tác nhanh + Trợ lý AI/Xuất.
 * Khi không hosted và WorkbenchBar (thanh trên cùng của app) có mặt, hàng này được portal lên
 * vùng giữa của thanh đó để cùng hàng với tên dự án/nhánh; banner chỉ mục/cộng tác/chọn đích vẫn
 * ở lại đầu vùng giữa. Hosted, workspace đang ẩn (màn Cài đặt phủ lên) hoặc chưa tìm thấy vùng
 * chứa thì giữ hàng inline ở đầu vùng giữa như cũ. Khi đã portal, chữ "Tổng quan" được canh
 * thẳng dòng với chữ của thẻ tính năng đầu tiên bên dưới (xem effect canh thẳng dòng ở dưới).
 */
export function WorkspaceHeader({
  projectPath,
  archPattern = null,
  freshness = null,
  lastIndexedFallback = null,
  freshnessRefreshing = false,
  freshnessError = null,
  hosted,
  hidden = false,
  showQuickActions = false,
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
  onRefreshGraph,
  onReindex,
  onOpenCode,
  onToggleChat,
  onExport,
  onCancelPath
}: WorkspaceHeaderProps) {
  const [titlebarSlot, setTitlebarSlot] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (hosted) return
    const find = () => document.querySelector<HTMLElement>('[data-workbench-center-actions]')
    const existing = find()
    if (existing) {
      setTitlebarSlot(existing)
      return
    }
    const observer = new MutationObserver(() => {
      const slot = find()
      if (slot) {
        observer.disconnect()
        setTitlebarSlot(slot)
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [hosted])

  // Canh thẳng dòng: chữ "Tổng quan" trên thanh trên cùng thẳng với chữ của thẻ tính năng đầu
  // tiên (Kiến trúc) ở đầu vùng giữa bên dưới, thay vì lệch theo độ rộng cụm project/nhánh.
  // Đo rect thật của hai nhãn rồi bù bằng padding-left cho vùng chứa; sidebar đóng/mở, kéo
  // splitter, nhánh tải muộn hay đổi kích thước cửa sổ đều chạy lại qua ResizeObserver/resize.
  useLayoutEffect(() => {
    if (hosted || hidden || !titlebarSlot) return
    const bar = titlebarSlot.closest('.workbench-bar')
    const brand = bar?.querySelector('.workbench-brand')
    const center = document.querySelector<HTMLElement>('.workspace-shell .center')
    if (!bar || !center) return
    const align = () => {
      if (titlebarSlot.clientWidth > 0 && titlebarSlot.clientWidth < 760) {
        if (titlebarSlot.style.paddingLeft) titlebarSlot.style.paddingLeft = ''
        return
      }
      const backText = titlebarSlot.querySelector<HTMLElement>('.ws-back-text')
      const featureText = center.querySelector<HTMLElement>('.ws-feature-tabs .tab > span')
      const backRect = backText?.getBoundingClientRect()
      const featureRect = featureText?.getBoundingClientRect()
      if (!backRect || !featureRect || backRect.width === 0 || featureRect.width === 0) return
      const current = parseFloat(titlebarSlot.style.paddingLeft || '0') || 0
      const rawNext = Math.max(0, current + (featureRect.left - backRect.left))
      const maxPad = titlebarSlot.clientWidth > 0 ? Math.max(0, titlebarSlot.clientWidth - 520) : rawNext
      const next = Math.min(rawNext, maxPad)
      if (Math.abs(next - current) > 0.5) titlebarSlot.style.paddingLeft = `${next}px`
    }
    align()
    const observer = new ResizeObserver(align)
    observer.observe(center)
    if (brand) observer.observe(brand)
    window.addEventListener('resize', align)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', align)
      titlebarSlot.style.paddingLeft = ''
    }
  }, [hosted, hidden, titlebarSlot])

  useKeybindings()
  const chatToggleShortcut = shortcutHint('agent.toggle')
  const exportShortcut = shortcutHint('graph.export')
  const header = (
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
      {freshness && (
        <FreshnessStatus
          compact
          freshness={freshness}
          lastIndexedFallback={lastIndexedFallback}
          refreshing={freshnessRefreshing}
          refreshError={freshnessError}
          onRefresh={onRefreshGraph}
          onReindex={onReindex}
          onOpenCode={onOpenCode}
        />
      )}
      {showQuickActions && <QuickActionBar />}
      <span className="ws-actions" style={{ flexShrink: 0 }}>
        {!hosted && (
          <button type="button" aria-label={vi.chat.toggle} title={chatToggleShortcut ? `${vi.chat.toggle} · ${chatToggleShortcut}` : vi.chat.toggle} aria-pressed={chatOpen}
            aria-controls={chatId} onClick={onToggleChat} style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
            <Icon name="spark" size={16} /><span>{vi.chat.title}</span>
          </button>
        )}
        <button type="button" aria-label={vi.workspace.export} title={exportShortcut ? `${vi.workspace.export} · ${exportShortcut}` : vi.workspace.export} onClick={onExport} style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
          <Icon name="export" size={16} /><span>{vi.workspace.export}</span>
        </button>
      </span>
    </header>
  )

  return (
    <>
      {!hosted && !hidden && titlebarSlot ? createPortal(header, titlebarSlot) : header}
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
