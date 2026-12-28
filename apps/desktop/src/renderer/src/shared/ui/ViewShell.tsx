import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import {
  CROSS_LINK_TARGETS,
  type CrossLinkEntity,
  type CrossLinkTarget,
  type ViewConfidence,
  type ViewEvidenceItem,
  type ViewExportFormat,
  type ViewMetricItem,
  type ViewSummaryData
} from '@nexgraph/contracts/view-shell'
import { tr } from '../../i18n/strings'
import { shortcutHint, useCommand } from '../lib/commands'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../lib/escapeStack'
import { Icon, type IconName } from './icons'
import './view-shell.css'

/** Chèn cơ hội ngắt dòng (<wbr />) sau dấu phân cách `/` hoặc `\` để đường dẫn dài không bị cắt giữa phần mở rộng. */
export function breakablePath(filePath: string): ReactNode {
  const parts = filePath.split(/([\\/])/)
  let offset = 0
  return parts.map((part) => {
    const start = offset
    offset += part.length
    if (!part) return null
    if (part === '/' || part === '\\') {
      return (
        <Fragment key={`sep-${start}`}>
          {part}
          <wbr />
        </Fragment>
      )
    }
    return <Fragment key={`seg-${start}-${part}`}>{part}</Fragment>
  })
}

const CONFIDENCE_META: Record<ViewConfidence, { label: string; className: string; detail: string }> = {
  EXTRACTED: {
    label: 'Chắc chắn',
    className: 'is-extracted',
    detail: 'Trích xuất trực tiếp từ mã nguồn hoặc schema.'
  },
  INFERRED: {
    label: 'Suy luận',
    className: 'is-inferred',
    detail: 'Suy luận từ quy ước framework hoặc phân giải tĩnh.'
  },
  AMBIGUOUS: {
    label: 'Chưa chắc',
    className: 'is-ambiguous',
    detail: 'Có nhiều ứng viên hoặc thiếu liên kết tường minh.'
  },
  AI: {
    label: 'AI',
    className: 'is-ai',
    detail: 'Nội dung tổng hợp bởi AI dựa trên bằng chứng đồ thị.'
  }
}

export interface ConfidenceBadgeProps {
  confidence: ViewConfidence
  reason?: string
  className?: string
}

/** Huy hiệu mức độ tin cậy cho dữ liệu tĩnh (Chắc chắn / Suy luận / Chưa chắc) và kết quả AI. */
export function ConfidenceBadge({ confidence, reason, className }: ConfidenceBadgeProps) {
  const meta = CONFIDENCE_META[confidence]
  const label = confidence === 'AI' ? 'AI' : tr(meta.label)
  const detail = reason ? `${tr(meta.detail)} — ${reason}` : tr(meta.detail)
  return (
    <span
      className={`confidence-badge ${meta.className}${className ? ` ${className}` : ''}`}
      data-confidence={confidence}
      title={detail}
      aria-label={`${tr('Độ tin cậy')}: ${label}. ${detail}`}
    >
      {label}
    </span>
  )
}

export interface SummaryStripProps {
  title?: string
  description: string
  metrics: readonly ViewMetricItem[]
  confidence?: ViewConfidence
  confidenceReason?: string
  aiSlot?: ReactNode
  headerExtra?: ReactNode
  className?: string
}

/** Dải tóm tắt đầu góc nhìn: tiêu đề, mức tin cậy, mô tả tất định 1 câu, 3–6 chỉ số chính và khe AI tuỳ chọn. */
export function SummaryStrip({
  title,
  description,
  metrics,
  confidence,
  confidenceReason,
  aiSlot,
  headerExtra,
  className
}: SummaryStripProps) {
  return (
    <div className={`view-shell-summary${className ? ` ${className}` : ''}`}>
      {(title || confidence || headerExtra) && (
        <div className="view-shell-summary-head">
          {title && <h2 className="view-shell-title">{title}</h2>}
          {confidence && <ConfidenceBadge confidence={confidence} reason={confidenceReason} />}
          {headerExtra}
        </div>
      )}
      {description && <p className="view-shell-desc">{description}</p>}
      {metrics.length > 0 && (
        <div className="view-shell-metrics" role="list" aria-label={tr('Chỉ số tóm tắt')}>
          {metrics.map((metric) => (
            <div
              key={metric.id}
              role="listitem"
              className="view-shell-metric"
              data-tone={metric.tone && metric.tone !== 'neutral' ? metric.tone : undefined}
              title={metric.hint}
            >
              <span className="view-shell-metric-label">{metric.label}</span>
              <span className="view-shell-metric-value">{metric.value}</span>
            </div>
          ))}
        </div>
      )}
      {aiSlot && <div className="view-shell-ai-slot">{aiSlot}</div>}
    </div>
  )
}

interface PortalMenuItem {
  id: string
  label: string
  icon?: IconName
  disabled?: boolean
  onSelect: () => void
}

function PortalMenu({
  label,
  triggerContent,
  triggerClassName,
  menuTitle,
  items,
  disabled = false,
  testId
}: {
  label: string
  triggerContent: ReactNode
  triggerClassName?: string
  menuTitle?: string
  items: readonly PortalMenuItem[]
  disabled?: boolean
  testId?: string
}) {
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const close = useCallback((restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) {
      triggerRef.current?.focus()
    }
  }, [])

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const viewportW = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024
    const viewportH = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 768
    const estimatedWidth = menuRef.current?.offsetWidth || 220
    const estimatedHeight = menuRef.current?.offsetHeight || 220
    const rawLeft = rect.right >= estimatedWidth + 8 ? rect.right - estimatedWidth : rect.left
    const left = Math.max(8, Math.min(rawLeft, Math.max(8, viewportW - estimatedWidth - 8)))
    const fitsBelow = rect.bottom + 6 + estimatedHeight <= viewportH - 8
    const top = fitsBelow
      ? rect.bottom + 6
      : Math.max(8, rect.top - estimatedHeight - 6)
    setCoords({ top, left })
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
  }, [open, updatePosition])

  useEscapeLayer(ESCAPE_PRIORITY.MENU, open, () => close(true))

  useEffect(() => {
    if (!open) return
    const onOutside = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      close(false)
    }
    const onReposition = () => updatePosition()
    document.addEventListener('pointerdown', onOutside)
    window.addEventListener('resize', onReposition)
    window.addEventListener('scroll', onReposition, true)
    return () => {
      document.removeEventListener('pointerdown', onOutside)
      window.removeEventListener('resize', onReposition)
      window.removeEventListener('scroll', onReposition, true)
    }
  }, [open, close, updatePosition])

  useEffect(() => {
    if (!open) return
    const firstItem = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
    firstItem?.focus()
  }, [open])

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = menuRef.current
      ? [...menuRef.current.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')]
      : []
    if (buttons.length === 0) return
    const activeIndex = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      buttons[(activeIndex + 1 + buttons.length) % buttons.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      buttons[(activeIndex - 1 + buttons.length) % buttons.length]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      buttons[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      buttons[buttons.length - 1]?.focus()
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName ? `view-shell-btn ${triggerClassName}` : 'view-shell-btn'}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled || items.length === 0}
        data-testid={testId}
        onClick={() => setOpen((prev) => !prev)}
      >
        {triggerContent}
      </button>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={label}
            className="view-shell-popover"
            style={{ top: `${coords.top}px`, left: `${coords.left}px` }}
            onKeyDown={onMenuKeyDown}
          >
            {menuTitle && <div className="view-shell-popover-title">{menuTitle}</div>}
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className="view-shell-popover-item"
                disabled={item.disabled}
                onClick={() => {
                  if (item.disabled) return
                  close(false)
                  item.onSelect()
                }}
              >
                {item.icon && <Icon name={item.icon} size={14} />}
                <span>{item.label}</span>
              </button>
            ))}
          </div>,
          document.body
        )}
    </>
  )
}

const CROSS_LINK_ICON: Record<CrossLinkTarget, IconName> = {
  graph: 'graph',
  flows: 'flows',
  database: 'database',
  api: 'plug',
  changes: 'commit',
  history: 'history'
}

export interface CrossLinkMenuProps {
  entity?: CrossLinkEntity
  targets?: readonly CrossLinkTarget[]
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  label?: string
  disabled?: boolean
  className?: string
  /** Chỉ hiện biểu tượng (bảng dày đặc); nhãn vẫn nằm trong aria-label và tooltip. */
  iconOnly?: boolean
}

/** Menu điều hướng chéo tới Graph · Luồng · DB · API · Ảnh hưởng · Lịch sử (dùng portal tránh bị cắt). */
export function CrossLinkMenu({
  entity,
  targets,
  onCrossLink,
  label,
  disabled = false,
  className,
  iconOnly = false
}: CrossLinkMenuProps) {
  const triggerLabel = label ?? tr('Xem trong')
  const allowed = targets ? new Set(targets) : null
  const entries = CROSS_LINK_TARGETS.filter((entry) => !allowed || allowed.has(entry.target))
  const items: PortalMenuItem[] = entries.map((entry) => ({
    id: entry.target,
    label: tr(entry.label),
    icon: CROSS_LINK_ICON[entry.target],
    disabled: !onCrossLink,
    onSelect: () => onCrossLink?.(entry.target, entity)
  }))

  return (
    <PortalMenu
      label={triggerLabel}
      menuTitle={entity?.label ? `${tr('Xem trong')}: ${entity.label}` : tr('Xem trong góc nhìn khác')}
      triggerClassName={className}
      disabled={disabled || !onCrossLink}
      items={items}
      triggerContent={
        <>
          <Icon name="branch" size={14} />
          {!iconOnly && <span>{triggerLabel}</span>}
          <span className="view-shell-btn-chevron" aria-hidden="true">
            <Icon name="chevron" size={11} />
          </span>
        </>
      }
    />
  )
}

const EXPORT_FORMAT_LABELS: Record<ViewExportFormat, string> = {
  png: 'PNG (Ảnh)',
  svg: 'SVG (Vector)',
  mermaid: 'Mermaid (.mmd)',
  markdown: 'Markdown (.md)',
  csv: 'CSV (Bảng dữ liệu)',
  openapi: 'OpenAPI 3.0 (.yaml)',
  html: 'HTML (.html)',
  docx: 'Word (.docx)',
  pdf: 'PDF (.pdf)'
}

export interface ViewAskContext {
  viewId: string
  title?: string
  summary?: string
  filters?: Record<string, string | number | boolean | string[]>
  entityIds?: string[]
}

export interface ViewActionBarProps {
  viewId: string
  title?: string
  summary?: string
  filters?: Record<string, string | number | boolean | string[]>
  entityIds?: string[]
  exportFormats?: readonly ViewExportFormat[]
  onExport?: (format: ViewExportFormat) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: () => void
  crossLinkEntity?: CrossLinkEntity
  crossLinkTargets?: readonly CrossLinkTarget[]
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  extraActions?: ReactNode
  busyAction?: 'export' | 'pin' | 'ask' | 'draw' | null
  pinned?: boolean
  className?: string
}

/** Thanh hành động chuẩn hoá của góc nhìn: Xuất, Hỏi Nex, Nhờ Nex vẽ, Ghim vào Báo cáo và Xem trong. */
export function ViewActionBar({
  viewId,
  title,
  summary,
  filters,
  entityIds,
  exportFormats,
  onExport,
  onAskNex,
  onAskDraw,
  onPinReport,
  crossLinkEntity,
  crossLinkTargets,
  onCrossLink,
  extraActions,
  busyAction = null,
  pinned = false,
  className
}: ViewActionBarProps) {
  const buildContext = (): ViewAskContext => ({
    viewId,
    title,
    summary,
    ...(filters ? { filters } : {}),
    ...(entityIds ? { entityIds } : {})
  })

  useCommand(
    'view.pin_to_report',
    () => {
      if (busyAction !== 'pin') onPinReport?.()
    },
    Boolean(onPinReport)
  )

  const pinHint = shortcutHint('view.pin_to_report')
  const pinLabel = pinned ? tr('Đã ghim vào Báo cáo') : tr('Ghim vào Báo cáo')

  const exportItems: PortalMenuItem[] = (exportFormats ?? []).map((format) => ({
    id: format,
    label: EXPORT_FORMAT_LABELS[format] ?? format.toUpperCase(),
    icon: 'export',
    onSelect: () => onExport?.(format)
  }))

  return (
    <div className={`view-shell-actions${className ? ` ${className}` : ''}`} role="toolbar" aria-label={tr('Thao tác góc nhìn')}>
      {extraActions}
      {exportItems.length > 0 && onExport && (
        <PortalMenu
          label={tr('Xuất')}
          menuTitle={tr('Chọn định dạng xuất')}
          disabled={busyAction === 'export'}
          items={exportItems}
          triggerContent={
            <>
              <Icon name="export" size={14} />
              <span>{busyAction === 'export' ? tr('Đang xuất…') : tr('Xuất')}</span>
              <span className="view-shell-btn-chevron" aria-hidden="true">
                <Icon name="chevron" size={11} />
              </span>
            </>
          }
        />
      )}
      {onAskNex && (
        <button
          type="button"
          className="view-shell-btn"
          disabled={busyAction === 'ask'}
          onClick={() => onAskNex(buildContext())}
        >
          <Icon name="chat" size={14} />
          <span>{tr('Hỏi Nex')}</span>
        </button>
      )}
      {onAskDraw && (
        <button
          type="button"
          className="view-shell-btn"
          disabled={busyAction === 'draw'}
          onClick={() => onAskDraw(buildContext())}
        >
          <Icon name="spark" size={14} />
          <span>{tr('Nhờ Nex vẽ')}</span>
        </button>
      )}
      {onPinReport && (
        <button
          type="button"
          className="view-shell-btn"
          disabled={busyAction === 'pin'}
          aria-pressed={pinned}
          title={pinHint ? `${pinLabel} (${pinHint})` : undefined}
          onClick={onPinReport}
        >
          <Icon name="bookmark" size={14} />
          <span>{pinLabel}</span>
        </button>
      )}
      {onCrossLink && (
        <CrossLinkMenu
          entity={crossLinkEntity}
          targets={crossLinkTargets}
          onCrossLink={onCrossLink}
        />
      )}
    </div>
  )
}

export interface EvidenceDrawerProps {
  items: readonly ViewEvidenceItem[]
  onOpenCode?: (file: string, line: number, endLine?: number) => void
  defaultOpen?: boolean
  open?: boolean
  onToggle?: (open: boolean) => void
  title?: string
  maxItems?: number
  className?: string
}

/** Ngăn kéo bằng chứng file:line có thể thu gọn, bấm vào để mở tệp tại dòng tương ứng trong Monaco. */
export function EvidenceDrawer({
  items,
  onOpenCode,
  defaultOpen = false,
  open: controlledOpen,
  onToggle,
  title,
  maxItems,
  className
}: EvidenceDrawerProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen)
  const isControlled = controlledOpen !== undefined
  const isOpen = isControlled ? controlledOpen : internalOpen

  const handleToggle = () => {
    const next = !isOpen
    if (!isControlled) {
      setInternalOpen(next)
    }
    onToggle?.(next)
  }

  const visibleItems = maxItems !== undefined && maxItems >= 0 ? items.slice(0, maxItems) : items
  const hiddenCount = Math.max(0, items.length - visibleItems.length)
  const drawerLabel = title ?? tr('Bằng chứng mã nguồn')
  const keyCounts = new Map<string, number>()

  return (
    <section
      className={`view-shell-evidence${className ? ` ${className}` : ''}`}
      aria-label={drawerLabel}
      data-open={isOpen ? 'true' : 'false'}
    >
      <button
        type="button"
        className="view-shell-evidence-toggle"
        aria-expanded={isOpen}
        onClick={handleToggle}
      >
        <span className={`view-shell-evidence-chevron${isOpen ? ' is-open' : ''}`} aria-hidden="true">
          <Icon name="chevron" size={13} />
        </span>
        <span>{drawerLabel}</span>
        <span className="view-shell-evidence-count">{items.length}</span>
      </button>
      {isOpen && (
        items.length === 0 ? (
          <p className="view-shell-evidence-empty">{tr('Chưa có tham chiếu mã nguồn cho góc nhìn này.')}</p>
        ) : (
          <ul className="view-shell-evidence-list">
            {visibleItems.map((item) => {
              const baseKey = item.id ?? `${item.file}:${item.line}:${item.label ?? ''}`
              const seen = keyCounts.get(baseKey) ?? 0
              keyCounts.set(baseKey, seen + 1)
              const rowKey = seen === 0 ? baseKey : `${baseKey}#${seen}`
              const fullLoc = `${item.file}:${item.line}`
              return (
                <li key={rowKey} className="view-shell-evidence-row">
                  {onOpenCode ? (
                    <button
                      type="button"
                      className="view-shell-evidence-link"
                      title={fullLoc}
                      onClick={() => onOpenCode(item.file, item.line, item.endLine)}
                    >
                      <span>{breakablePath(item.file)}</span>
                      <span className="view-shell-evidence-line">:{item.line}</span>
                    </button>
                  ) : (
                    <span className="view-shell-evidence-path-static" title={fullLoc}>
                      {breakablePath(item.file)}:{item.line}
                    </span>
                  )}
                  <span className="view-shell-evidence-meta" title={item.snippet ?? item.label}>
                    {item.label && <span className="view-shell-evidence-label">{item.label}</span>}
                    {item.snippet && <span className="view-shell-evidence-snippet">{item.snippet}</span>}
                  </span>
                  {item.confidence && <ConfidenceBadge confidence={item.confidence} />}
                </li>
              )
            })}
            {hiddenCount > 0 && (
              <li className="view-shell-evidence-more">
                {tr('Còn {n} bằng chứng khác…', { n: hiddenCount })}
              </li>
            )}
          </ul>
        )
      )}
    </section>
  )
}

export interface EmptyStateGuideProps {
  title: string
  reason: string
  supportedItems?: readonly string[]
  supportedLabel?: string
  actionLabel?: string
  onAction?: () => void
  secondaryActionLabel?: string
  onSecondaryAction?: () => void
  icon?: IconName
  className?: string
}

/** Hướng dẫn khi góc nhìn trống: giải thích lý do, liệt kê định dạng/framework hỗ trợ và nút hành động. */
export function EmptyStateGuide({
  title,
  reason,
  supportedItems,
  supportedLabel,
  actionLabel,
  onAction,
  secondaryActionLabel,
  onSecondaryAction,
  icon = 'info',
  className
}: EmptyStateGuideProps) {
  return (
    <section className={`view-shell-empty${className ? ` ${className}` : ''}`} aria-label={title}>
      <div className="view-shell-empty-head">
        <span className="view-shell-empty-icon" aria-hidden="true">
          <Icon name={icon} size={18} />
        </span>
        <h3 className="view-shell-empty-title">{title}</h3>
      </div>
      <p className="view-shell-empty-reason">{reason}</p>
      {supportedItems && supportedItems.length > 0 && (
        <div className="view-shell-empty-supported">
          <span className="view-shell-empty-supported-label">
            {supportedLabel ?? tr('Định dạng & framework hỗ trợ')}
          </span>
          <ul className="view-shell-empty-chips">
            {supportedItems.map((item) => (
              <li key={item} className="view-shell-empty-chip">
                {item}
              </li>
            ))}
          </ul>
        </div>
      )}
      {(onAction || onSecondaryAction) && (
        <div className="view-shell-empty-actions">
          {onAction && actionLabel && (
            <button type="button" className="primary" onClick={onAction}>
              {actionLabel}
            </button>
          )}
          {onSecondaryAction && secondaryActionLabel && (
            <button type="button" className="view-shell-btn" onClick={onSecondaryAction}>
              {secondaryActionLabel}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

export interface ViewShellProps {
  viewId: string
  title?: string
  summary?: ViewSummaryData
  aiSlot?: ReactNode
  headerExtra?: ReactNode
  exportFormats?: readonly ViewExportFormat[]
  onExport?: (format: ViewExportFormat) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: () => void
  crossLinkEntity?: CrossLinkEntity
  crossLinkTargets?: readonly CrossLinkTarget[]
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  extraActions?: ReactNode
  pinned?: boolean
  busyAction?: 'export' | 'pin' | 'ask' | 'draw' | null
  filters?: Record<string, string | number | boolean | string[]>
  entityIds?: string[]
  evidence?: readonly ViewEvidenceItem[]
  evidenceTitle?: string
  evidenceDefaultOpen?: boolean
  onOpenCode?: (file: string, line: number, endLine?: number) => void
  empty?: boolean
  emptyGuide?: EmptyStateGuideProps
  toolbar?: ReactNode
  children?: ReactNode
  className?: string
}

/**
 * Bộ khung 3 tầng dùng chung cho các góc nhìn phân tích:
 * 1. Đầu trang cố định (`SummaryStrip` + `ViewActionBar` + `toolbar`)
 * 2. Thân cuộn nội dung chính (tự chuyển `EmptyStateGuide` khi `empty` là true)
 * 3. Ngăn kéo `EvidenceDrawer` ở đáy có thể thu gọn/mở rộng.
 */
export function ViewShell({
  viewId,
  title,
  summary,
  aiSlot,
  headerExtra,
  exportFormats,
  onExport,
  onAskNex,
  onAskDraw,
  onPinReport,
  crossLinkEntity,
  crossLinkTargets,
  onCrossLink,
  extraActions,
  pinned,
  busyAction,
  filters,
  entityIds,
  evidence,
  evidenceTitle,
  evidenceDefaultOpen = false,
  onOpenCode,
  empty = false,
  emptyGuide,
  toolbar,
  children,
  className
}: ViewShellProps) {
  const effectiveTitle = summary?.title ?? title
  const hasActions = Boolean(
    (exportFormats && exportFormats.length > 0 && onExport) ||
      onAskNex ||
      onAskDraw ||
      onPinReport ||
      onCrossLink ||
      extraActions
  )
  const hasHeader = Boolean(summary || hasActions || toolbar)

  return (
    <section
      className={`view-shell${className ? ` ${className}` : ''}`}
      data-view-id={viewId}
      aria-label={effectiveTitle ?? viewId}
    >
      {hasHeader && (
        <header className="view-shell-header">
          {(summary || hasActions) && (
            <div className="view-shell-header-top">
              {summary ? (
                <SummaryStrip
                  title={effectiveTitle}
                  description={summary.description}
                  metrics={summary.metrics}
                  confidence={summary.confidence}
                  confidenceReason={summary.confidenceReason}
                  aiSlot={aiSlot}
                  headerExtra={headerExtra}
                />
              ) : (
                effectiveTitle && (
                  <div className="view-shell-summary">
                    <div className="view-shell-summary-head">
                      <h2 className="view-shell-title">{effectiveTitle}</h2>
                      {headerExtra}
                    </div>
                  </div>
                )
              )}
              {hasActions && (
                <ViewActionBar
                  viewId={viewId}
                  title={effectiveTitle}
                  summary={summary?.description}
                  filters={filters}
                  entityIds={entityIds}
                  exportFormats={exportFormats}
                  onExport={onExport}
                  onAskNex={onAskNex}
                  onAskDraw={onAskDraw}
                  onPinReport={onPinReport}
                  crossLinkEntity={crossLinkEntity}
                  crossLinkTargets={crossLinkTargets}
                  onCrossLink={onCrossLink}
                  extraActions={extraActions}
                  busyAction={busyAction}
                  pinned={pinned}
                />
              )}
            </div>
          )}
          {toolbar && <div className="view-shell-toolbar">{toolbar}</div>}
        </header>
      )}
      <div className="view-shell-body">
        {empty && emptyGuide ? <EmptyStateGuide {...emptyGuide} /> : children}
      </div>
      {!empty && evidence && evidence.length > 0 && (
        <footer className="view-shell-footer">
          <EvidenceDrawer
            items={evidence}
            title={evidenceTitle}
            defaultOpen={evidenceDefaultOpen}
            onOpenCode={onOpenCode}
          />
        </footer>
      )}
    </section>
  )
}
