import { useMemo, type CSSProperties } from 'react'
import type { SubagentTaskNode, SubagentTaskStatus, SubagentTaskTree } from '@nexgraph/contracts/m5-extensions'
import { escapeDisplayIdentifier } from '@nexgraph/contracts/text-sanitize'
import { tr } from '../../i18n/strings'
import { Icon } from '../../shared/ui/icons'

export interface BackgroundTasksDrawerProps {
  tree: SubagentTaskTree | null
  subagentEnabled?: boolean
  loading?: boolean
  error?: string | null
  cancellingIds?: readonly string[]
  onUnfollow?: (taskId: string) => void
  onCancelTree?: (taskId: string) => void
  onSelectSource?: (sourcePath: string, taskId: string) => void
  onAskNexSummary?: (tree: SubagentTaskTree) => void
  onClose?: () => void
  className?: string
}

const drawerStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
  width: '100%',
  minWidth: 0,
  maxWidth: '100%',
  maxHeight: '100%',
  padding: 12,
  borderRadius: 10,
  border: '1px solid var(--color-border)',
  background: 'var(--color-surface)',
  color: 'var(--color-text)',
  boxSizing: 'border-box',
  overflowY: 'auto'
}

const headerStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  flexWrap: 'wrap',
  minWidth: 0
}

const headerTitleGroupStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  flexWrap: 'wrap',
  minWidth: 0
}

const badgeBaseStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '2px 7px',
  borderRadius: 999,
  fontSize: 11,
  fontWeight: 500,
  lineHeight: 1.4,
  whiteSpace: 'nowrap'
}

const readOnlyBadgeStyle: CSSProperties = {
  ...badgeBaseStyle,
  border: '1px solid color-mix(in srgb, var(--blue) 30%, transparent)',
  background: 'var(--accent-soft, color-mix(in srgb, var(--blue) 14%, transparent))',
  color: 'var(--blue)'
}

const deferredBannerStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  minWidth: 0,
  padding: '8px 10px',
  borderRadius: 8,
  border: '1px solid color-mix(in srgb, var(--amber) 38%, transparent)',
  background: 'var(--amber-soft, color-mix(in srgb, var(--amber) 14%, transparent))',
  color: 'var(--color-text)',
  fontSize: 12,
  overflowWrap: 'anywhere'
}

const alertStyle: CSSProperties = {
  margin: 0,
  padding: '8px 10px',
  borderRadius: 8,
  border: '1px solid color-mix(in srgb, var(--color-error-red) 42%, transparent)',
  background: 'var(--error-soft, color-mix(in srgb, var(--color-error-red) 12%, transparent))',
  color: 'var(--color-text)',
  fontSize: 12,
  overflowWrap: 'anywhere'
}

const metaBarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
  minWidth: 0,
  padding: '6px 8px',
  borderRadius: 8,
  border: '1px solid var(--color-border)',
  background: 'var(--panel-raised, var(--panel, var(--color-surface)))',
  color: 'var(--color-muted)',
  fontSize: 11.5
}

const listStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  margin: 0,
  padding: 0,
  listStyle: 'none',
  minWidth: 0
}

const cardStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  minWidth: 0,
  padding: 10,
  borderRadius: 8,
  border: '1px solid var(--color-border)',
  background: 'var(--panel-raised, var(--color-surface))',
  boxSizing: 'border-box'
}

const rowBetweenStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 8,
  flexWrap: 'wrap',
  minWidth: 0
}

const actionRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  flexWrap: 'wrap',
  minWidth: 0
}

const buttonStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '4px 9px',
  borderRadius: 6,
  border: '1px solid var(--color-border)',
  background: 'var(--color-surface)',
  color: 'var(--color-text)',
  fontSize: 11.5,
  fontWeight: 500,
  cursor: 'pointer'
}

const dangerButtonStyle: CSSProperties = {
  ...buttonStyle,
  border: '1px solid color-mix(in srgb, var(--color-error-red) 45%, transparent)',
  background: 'var(--error-soft, color-mix(in srgb, var(--color-error-red) 12%, transparent))',
  color: 'var(--color-error-red)'
}

const chipStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '1px 6px',
  borderRadius: 5,
  border: '1px solid var(--color-border)',
  background: 'var(--color-bg)',
  color: 'var(--color-muted)',
  fontFamily: 'var(--font-mono)',
  fontSize: 10.5,
  maxWidth: '100%',
  overflowWrap: 'anywhere'
}

function statusBadgeStyle(status: SubagentTaskStatus): CSSProperties {
  switch (status) {
    case 'running':
    case 'queued':
      return {
        ...badgeBaseStyle,
        border: '1px solid color-mix(in srgb, var(--blue) 35%, transparent)',
        background: 'var(--accent-soft, color-mix(in srgb, var(--blue) 14%, transparent))',
        color: 'var(--blue)'
      }
    case 'completed':
      return {
        ...badgeBaseStyle,
        border: '1px solid color-mix(in srgb, var(--green) 35%, transparent)',
        background: 'var(--success-soft, color-mix(in srgb, var(--green) 14%, transparent))',
        color: 'var(--green)'
      }
    case 'failed':
      return {
        ...badgeBaseStyle,
        border: '1px solid color-mix(in srgb, var(--color-error-red) 40%, transparent)',
        background: 'var(--error-soft, color-mix(in srgb, var(--color-error-red) 14%, transparent))',
        color: 'var(--color-error-red)'
      }
    case 'cancelled':
    case 'unfollowed':
      return {
        ...badgeBaseStyle,
        border: '1px solid var(--color-border)',
        background: 'var(--track, var(--color-bg))',
        color: 'var(--color-muted)'
      }
  }
}

function statusLabel(status: SubagentTaskStatus): string {
  switch (status) {
    case 'queued':
      return tr('Đang chờ')
    case 'running':
      return tr('Đang chạy')
    case 'completed':
      return tr('Hoàn tất')
    case 'failed':
      return tr('Lỗi')
    case 'cancelled':
      return tr('Đã huỷ')
    case 'unfollowed':
      return tr('Bỏ theo dõi')
  }
}

interface TreeSummary {
  total: number
  running: number
  unfollowed: number
  totalCost: number
  hasCost: boolean
}

function summarizeTree(roots: readonly SubagentTaskNode[]): TreeSummary {
  let total = 0
  let running = 0
  let unfollowed = 0
  let totalCost = 0
  let hasCost = false

  const visit = (node: SubagentTaskNode) => {
    total += 1
    if (node.status === 'running' || node.status === 'queued') running += 1
    if (!node.following) unfollowed += 1
    if (typeof node.cost_usd === 'number' && Number.isFinite(node.cost_usd)) {
      totalCost += node.cost_usd
      hasCost = true
    }
    for (const child of node.children) visit(child)
  }

  for (const root of roots) visit(root)
  return { total, running, unfollowed, totalCost, hasCost }
}

function formatCost(cost: number | null | undefined): string {
  if (typeof cost !== 'number' || !Number.isFinite(cost)) return '—'
  return `$${cost.toFixed(4)}`
}

interface TaskNodeCardProps {
  node: SubagentTaskNode
  cancellingSet: ReadonlySet<string>
  onUnfollow?: (taskId: string) => void
  onCancelTree?: (taskId: string) => void
  onSelectSource?: (sourcePath: string, taskId: string) => void
}

function TaskNodeCard({
  node,
  cancellingSet,
  onUnfollow,
  onCancelTree,
  onSelectSource
}: TaskNodeCardProps) {
  const safeTitle = escapeDisplayIdentifier(node.title)
  const safeError = node.error ? escapeDisplayIdentifier(node.error) : null
  const isActive = node.status === 'running' || node.status === 'queued'
  const isCancelling = cancellingSet.has(node.task_id)
  const indentPx = Math.min(2, Math.max(0, node.depth)) * 14

  return (
    <li
      data-testid={`task-node-${node.task_id}`}
      data-depth={node.depth}
      style={{ ...cardStyle, marginLeft: indentPx }}
    >
      <div style={rowBetweenStyle}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: '1 1 200px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
            <strong style={{ fontSize: 12.5, overflowWrap: 'anywhere' }}>{safeTitle}</strong>
            <span style={statusBadgeStyle(node.status)}>{statusLabel(node.status)}</span>
            {!node.following && (
              <span
                style={{
                  ...badgeBaseStyle,
                  border: '1px solid var(--color-border)',
                  background: 'var(--color-bg)',
                  color: 'var(--color-muted)'
                }}
              >
                {tr('Đã bỏ theo dõi')}
              </span>
            )}
            <span style={chipStyle}>{tr('Tầng {depth}', { depth: node.depth })}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11, color: 'var(--color-muted)' }}>
            <span>{tr('Chủ cửa sổ #{id}', { id: node.owner_web_contents_id })}</span>
            <span>{tr('Chi phí: {cost}', { cost: formatCost(node.cost_usd) })}</span>
            <span>{tr('Chỉ đọc')}</span>
          </div>
        </div>

        <div style={actionRowStyle}>
          {isActive && (
            <>
              <button
                type="button"
                data-action="unfollow"
                style={{
                  ...buttonStyle,
                  opacity: node.following ? 1 : 0.6
                }}
                disabled={!node.following || !onUnfollow}
                aria-label={tr('Bỏ theo dõi {title}', { title: safeTitle })}
                onClick={() => onUnfollow?.(node.task_id)}
              >
                {node.following ? tr('Bỏ theo dõi') : tr('Đã bỏ theo dõi')}
              </button>
              <button
                type="button"
                data-action="cancel"
                style={{
                  ...dangerButtonStyle,
                  opacity: isCancelling ? 0.65 : 1
                }}
                disabled={isCancelling || !onCancelTree}
                aria-label={tr('Huỷ cây tác vụ {title}', { title: safeTitle })}
                onClick={() => onCancelTree?.(node.task_id)}
              >
                {isCancelling ? tr('Đang chờ xác nhận huỷ…') : tr('Huỷ cây tác vụ')}
              </button>
            </>
          )}
        </div>
      </div>

      {node.permission_intersection.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', minWidth: 0 }}>
          <span style={{ fontSize: 11, color: 'var(--color-muted)' }}>{tr('Quyền giao:')}</span>
          {node.permission_intersection.map((perm) => {
            const safePerm = escapeDisplayIdentifier(perm)
            return (
              <span key={`${node.task_id}-perm-${safePerm}`} style={chipStyle}>
                {safePerm}
              </span>
            )
          })}
        </div>
      )}

      {node.sources_read.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', minWidth: 0 }}>
          <span style={{ fontSize: 11, color: 'var(--color-muted)' }}>{tr('Nguồn đã đọc:')}</span>
          {node.sources_read.map((src) => {
            const safeSrc = escapeDisplayIdentifier(src)
            return onSelectSource ? (
              <button
                key={`${node.task_id}-src-${safeSrc}`}
                type="button"
                style={{
                  ...chipStyle,
                  cursor: 'pointer',
                  color: 'var(--blue)',
                  borderColor: 'color-mix(in srgb, var(--blue) 35%, transparent)'
                }}
                onClick={() => onSelectSource(src, node.task_id)}
              >
                {safeSrc}
              </button>
            ) : (
              <span key={`${node.task_id}-src-${safeSrc}`} style={chipStyle}>
                {safeSrc}
              </span>
            )
          })}
        </div>
      )}

      {safeError && (
        <p role="alert" style={alertStyle}>
          {safeError}
        </p>
      )}

      {node.children.length > 0 && (
        <ul style={listStyle} aria-label={tr('Nhánh con của {title}', { title: safeTitle })}>
          {node.children.map((child) => (
            <TaskNodeCard
              key={child.task_id}
              node={child}
              cancellingSet={cancellingSet}
              onUnfollow={onUnfollow}
              onCancelTree={onCancelTree}
              onSelectSource={onSelectSource}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

/**
 * Ngăn kéo `@tasks.status` chỉ đọc trạng thái tác vụ nền và cây subagent (M5 · G050 / K08).
 * - Tách biệt rõ `Bỏ theo dõi` (chỉ ẩn/tắt thông báo) với `Huỷ cây tác vụ` (gửi interrupt toàn cây).
 * - Hiển thị trạng thái `Hoãn có điều kiện` khi `subagentEnabled === false` (P0-16).
 */
export function BackgroundTasksDrawer({
  tree,
  subagentEnabled,
  loading = false,
  error = null,
  cancellingIds = [],
  onUnfollow,
  onCancelTree,
  onSelectSource,
  onAskNexSummary,
  onClose,
  className
}: BackgroundTasksDrawerProps) {
  const effectiveSubagentEnabled = subagentEnabled ?? tree?.subagent_enabled ?? false
  const roots = useMemo(() => tree?.roots ?? [], [tree])
  const summary = useMemo(() => summarizeTree(roots), [roots])
  const cancellingSet = useMemo(() => new Set(cancellingIds), [cancellingIds])

  return (
    <section
      className={className ? `bg-tasks-drawer ${className}` : 'bg-tasks-drawer'}
      style={drawerStyle}
      aria-label={tr('Theo dõi tác vụ nền (@tasks.status)')}
      data-testid="background-tasks-drawer"
    >
      <header style={headerStyle}>
        <div style={headerTitleGroupStyle}>
          <Icon name="branch" size={16} />
          <h3 style={{ margin: 0, fontSize: 13, fontWeight: 600 }}>
            {tr('Tác vụ nền')}
          </h3>
          <span style={readOnlyBadgeStyle}>@tasks.status · {tr('Chỉ đọc')}</span>
          {!effectiveSubagentEnabled && (
            <span
              data-testid="subagent-deferred-badge"
              style={{
                ...badgeBaseStyle,
                border: '1px solid color-mix(in srgb, var(--amber) 40%, transparent)',
                background: 'var(--amber-soft, color-mix(in srgb, var(--amber) 16%, transparent))',
                color: 'var(--amber)'
              }}
            >
              {tr('Hoãn có điều kiện')}
            </span>
          )}
        </div>

        <div style={actionRowStyle}>
          {tree && onAskNexSummary && (
            <button
              type="button"
              style={buttonStyle}
              onClick={() => onAskNexSummary(tree)}
            >
              {tr('Tóm tắt với Nex')}
            </button>
          )}
          {onClose && (
            <button
              type="button"
              style={buttonStyle}
              aria-label={tr('Đóng ngăn theo dõi tác vụ')}
              onClick={onClose}
            >
              <Icon name="close" size={14} />
            </button>
          )}
        </div>
      </header>

      {!effectiveSubagentEnabled && (
        <div style={deferredBannerStyle} data-testid="subagent-deferred-notice">
          <strong>{tr('Hoãn có điều kiện · Trợ lý phụ (subagent) đang tắt (P0-16)')}</strong>
          <span style={{ color: 'var(--color-muted)' }}>
            {tr('Chỉ hiển thị theo dõi chỉ đọc các tác vụ nền hiện có; sinh worker phụ chỉ bật sau khi kiểm chứng 3 tầng cô lập trên Windows và macOS.')}
          </span>
        </div>
      )}

      {error && (
        <p role="alert" style={alertStyle}>
          {escapeDisplayIdentifier(error)}
        </p>
      )}

      {tree && (
        <div style={metaBarStyle}>
          <span>{tr('Đang chạy: {count}', { count: summary.running })}</span>
          <span>{tr('Tổng tác vụ: {count}', { count: summary.total })}</span>
          {summary.unfollowed > 0 && (
            <span>{tr('Đã bỏ theo dõi: {count}', { count: summary.unfollowed })}</span>
          )}
          <span>{tr('Chi phí: {cost}', { cost: summary.hasCost ? formatCost(summary.totalCost) : '—' })}</span>
          <span>
            {tr('Giới hạn: tối đa {depth} tầng · {children} nhánh con', {
              depth: tree.max_depth,
              children: tree.max_children
            })}
          </span>
        </div>
      )}

      {loading && (
        <p style={{ margin: 0, fontSize: 12, color: 'var(--color-muted)' }}>
          {tr('Đang tải trạng thái tác vụ nền…')}
        </p>
      )}

      {!loading && roots.length === 0 ? (
        <p style={{ margin: 0, fontSize: 12, color: 'var(--color-muted)' }}>
          {tr('Chưa có tác vụ nền nào trong phiên hiện tại.')}
        </p>
      ) : (
        <ul style={listStyle} aria-label={tr('Cây tác vụ nền')}>
          {roots.map((root) => (
            <TaskNodeCard
              key={root.task_id}
              node={root}
              cancellingSet={cancellingSet}
              onUnfollow={onUnfollow}
              onCancelTree={onCancelTree}
              onSelectSource={onSelectSource}
            />
          ))}
        </ul>
      )}
    </section>
  )
}
