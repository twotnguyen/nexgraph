import type { ComponentTreeNode } from '@nexgraph/contracts/m3-screens'
import { tr } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import { Icon } from '../../shared/ui/icons'
import { breakablePath } from '../../shared/ui/ViewShell'
import { resolveNodeLoc } from './screensModel'

export interface ComponentTreeRowsProps {
  nodes: readonly ComponentTreeNode[]
  depth: number
  collapsedIds: ReadonlySet<string>
  selectedCompId: string | null
  onToggle: (id: string) => void
  onSelect: (id: string) => void
  onOpenCode: (file: string, line?: number, endLine?: number) => void
}

export function ComponentTreeRows({
  nodes,
  depth,
  collapsedIds,
  selectedCompId,
  onToggle,
  onSelect,
  onOpenCode
}: ComponentTreeRowsProps) {
  return (
    <>
      {nodes.map((node) => {
        const children = node.children ?? []
        const hasChildren = children.length > 0
        const isExpanded = !collapsedIds.has(node.id)
        const loc = resolveNodeLoc(node)
        const propsList = node.props ?? []
        const isSelected = selectedCompId === node.id

        return (
          <li key={node.id} className="screens-tree-item">
            <div
              className={`screens-tree-row${isSelected ? ' is-selected' : ''}`}
              style={{ paddingLeft: `${7 + depth * 16}px` }}
            >
              {hasChildren ? (
                <button
                  type="button"
                  className="screens-tree-toggle"
                  aria-expanded={isExpanded}
                  aria-label={isExpanded ? tr('Thu gọn {name}', { name: node.name }) : tr('Mở rộng {name}', { name: node.name })}
                  onClick={() => onToggle(node.id)}
                >
                  <span className={`screens-tree-chevron${isExpanded ? ' is-open' : ''}`} aria-hidden="true">
                    <Icon name="chevron" size={12} />
                  </span>
                </button>
              ) : (
                <span className="screens-tree-toggle-spacer" aria-hidden="true" />
              )}

              <button
                type="button"
                className="screens-tree-select-btn"
                onClick={() => onSelect(node.id)}
              >
                <span className="screens-tree-name">{node.name}</span>
                {node.kind && <span className="screens-chip">{node.kind}</span>}
              </button>

              <span className="screens-tree-metrics">
                {typeof node.usages === 'number' && (
                  <span>{tr('{n} dùng', { n: formatNumber(node.usages) })}</span>
                )}
                <span className="screens-chip">{formatNumber(loc)} LOC</span>
              </span>
            </div>

            {(propsList.length > 0 || node.file) && (
              <div
                className="screens-tree-submeta"
                style={{ paddingLeft: `${31 + depth * 16}px` }}
              >
                {propsList.slice(0, 4).map((p) => (
                  <span key={`${node.id}:prop:${p}`} className="screens-chip is-param">
                    {p}
                  </span>
                ))}
                {propsList.length > 4 && (
                  <span className="screens-muted">+{propsList.length - 4}</span>
                )}
                {node.file && (
                  <button
                    type="button"
                    className="screens-link-btn"
                    title={`${node.file}:${node.line ?? 1}`}
                    onClick={() => onOpenCode(node.file as string, node.line ?? 1)}
                  >
                    {breakablePath(node.file)}:{node.line ?? 1}
                  </button>
                )}
              </div>
            )}

            {hasChildren && isExpanded && (
              <ul className="screens-tree-list" style={{ padding: 0, maxHeight: 'none', overflow: 'visible' }}>
                <ComponentTreeRows
                  nodes={children}
                  depth={depth + 1}
                  collapsedIds={collapsedIds}
                  selectedCompId={selectedCompId}
                  onToggle={onToggle}
                  onSelect={onSelect}
                  onOpenCode={onOpenCode}
                />
              </ul>
            )}
          </li>
        )
      })}
    </>
  )
}
