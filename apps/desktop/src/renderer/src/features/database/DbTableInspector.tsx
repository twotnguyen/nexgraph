import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import type { DbDiagnostic, DbRelation, DbTable, DbTableUsage, DbUsageRef } from '@nexgraph/contracts/db-types'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { columnChips } from './dbElkLayout'
import type { DbInspectorTab } from './lib/dbSession'
import { INSPECTOR_MAX_WIDTH, INSPECTOR_MIN_WIDTH, clampInspectorWidth } from './lib/inspectorWidth'

export type { DbInspectorTab }

export interface DbInspectorFloating {
  width: number
  /** `commit` là false trong lúc kéo và true khi thả tay hoặc bấm phím: chỉ lúc đó mới ghi nhớ. */
  onResize: (width: number, commit: boolean) => void
  collapsed: boolean
  onToggleCollapse: () => void
}

/** Tay kéo ở mép trái của bảng thông tin nổi: kéo bằng chuột hoặc chỉnh bằng phím mũi tên. */
function ResizeHandle({ width, onResize }: Pick<DbInspectorFloating, 'width' | 'onResize'>) {
  const drag = useRef<{ startX: number; startWidth: number } | null>(null)
  const widthAt = (clientX: number) => clampInspectorWidth((drag.current?.startWidth ?? width) + (drag.current?.startX ?? clientX) - clientX)

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    drag.current = { startX: event.clientX, startWidth: width }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current) onResize(widthAt(event.clientX), false)
  }
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return
    onResize(widthAt(event.clientX), true)
    drag.current = null
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let next: number
    if (event.key === 'ArrowLeft') next = width + 20
    else if (event.key === 'ArrowRight') next = width - 20
    else if (event.key === 'Home') next = INSPECTOR_MIN_WIDTH
    else if (event.key === 'End') next = INSPECTOR_MAX_WIDTH
    else return
    event.preventDefault()
    onResize(clampInspectorWidth(next), true)
  }

  return (
    <div
      className="db-inspector-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label={tr('Chiều rộng bảng thông tin')}
      aria-valuemin={INSPECTOR_MIN_WIDTH}
      aria-valuemax={INSPECTOR_MAX_WIDTH}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onKeyDown={onKeyDown}
    />
  )
}

export interface DbTableInspectorProps {
  projectId: string
  table: DbTable | null
  selectedRelation: DbRelation | null
  tablesById: ReadonlyMap<string, DbTable>
  diagnostics: DbDiagnostic[]
  activeTab: DbInspectorTab
  onTabChange: (tab: DbInspectorTab) => void
  onSelectTable: (tableId: string) => void
  onOpenCode: (file: string, line?: number, lineEnd?: number) => void
  onOpenNode: (nodeId: string) => void
  onClose: () => void
  /** Có giá trị: bảng thông tin nổi đè lên khung vẽ (chế độ canvas). Không có: cột cạnh nội dung (chế độ tài liệu). */
  floating?: DbInspectorFloating
}

function UsageRefList({
  title,
  items,
  emptyText,
  onOpenCode,
  onOpenNode
}: {
  title: string
  items: DbUsageRef[]
  emptyText: string
  onOpenCode: (file: string, line?: number, lineEnd?: number) => void
  onOpenNode: (nodeId: string) => void
}) {
  return (
    <section className="db-section">
      <h4>{`${title} (${items.length})`}</h4>
      {items.length === 0 ? (
        <p className="muted">{emptyText}</p>
      ) : (
        <ul className="db-ref-list">
          {items.map((ref) => {
            const location = ref.file ? `${ref.file}${ref.line ? `:${ref.line}` : ''}` : ref.node_id
            return (
              <li key={`${ref.node_id}:${ref.file ?? ''}:${ref.line ?? 0}`}>
                <button
                  type="button"
                  className="db-ref-btn"
                  title={location}
                  onClick={() => {
                    if (ref.file) onOpenCode(ref.file, ref.line ?? 1)
                    else onOpenNode(ref.node_id)
                  }}
                >
                  <span className="db-ref-main">
                    <span className="db-ref-label">{ref.label}</span>
                    <span className="db-ref-loc">{location}</span>
                  </span>
                  <span className="db-export-item-ext">{ref.file ? tr('Mã') : 'Graph'}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

/** Drawer chi tiết bên phải cho bảng / khoá ngoại với 4 thẻ con: Cột, Mô phỏng xoá, DB ↔ Code, Chẩn đoán Schema. */
export function DbTableInspector({
  projectId,
  table,
  selectedRelation,
  tablesById,
  diagnostics,
  activeTab,
  onTabChange,
  onSelectTable,
  onOpenCode,
  onOpenNode,
  onClose,
  floating
}: DbTableInspectorProps) {
  const [usage, setUsage] = useState<DbTableUsage | null>(null)
  const [usageLoading, setUsageLoading] = useState(false)
  const [usageError, setUsageError] = useState<Message | null>(null)
  const tableId = table?.id ?? null
  const [diagScope, setDiagScope] = useState<'table' | 'all'>(tableId ? 'table' : 'all')

  useEffect(() => {
    setDiagScope(tableId ? 'table' : 'all')
  }, [tableId])

  useEffect(() => {
    if (!tableId) {
      setUsage(null)
      setUsageLoading(false)
      setUsageError(null)
      return
    }
    let alive = true
    setUsage(null)
    setUsageLoading(true)
    setUsageError(null)
    void window.nexgraph.database
      .tableUsage(projectId, tableId)
      .then((res) => {
        if (alive) {
          setUsage(res)
          setUsageLoading(false)
        }
      })
      .catch((err: unknown) => {
        if (alive) {
          setUsageError(errorMsg(err))
          setUsageLoading(false)
        }
      })
    return () => {
      alive = false
    }
  }, [projectId, tableId])

  const tableDiagnostics = table ? diagnostics.filter((d) => d.table_id === table.id) : diagnostics
  const shownDiagnostics = table && diagScope === 'table' ? tableDiagnostics : diagnostics

  const cascadesByDepth = new Map<number, DbTableUsage['delete_impact']['cascades_to']>()
  for (const item of usage?.delete_impact.cascades_to ?? []) {
    const group = cascadesByDepth.get(item.depth) ?? []
    group.push(item)
    cascadesByDepth.set(item.depth, group)
  }
  const sortedDepths = [...cascadesByDepth.keys()].sort((a, b) => a - b)

  const hasDeleteImpact = Boolean(
    usage &&
      (usage.delete_impact.cascades_to.length > 0 ||
        usage.delete_impact.blocked_by.length > 0 ||
        usage.delete_impact.nullifies.length > 0)
  )

  if (floating?.collapsed) {
    return (
      <aside className="db-inspector is-floating is-collapsed" role="complementary" aria-label={tr('Chi tiết bảng cơ sở dữ liệu')}>
        <button
          type="button"
          className="db-inspector-close"
          aria-label={tr('Mở rộng bảng thông tin')}
          title={tr('Mở rộng bảng thông tin')}
          onClick={floating.onToggleCollapse}
        >
          «
        </button>
        <span className="db-inspector-rail-name">{table ? table.name : tr('Chẩn đoán')}</span>
        <button type="button" className="db-inspector-close" aria-label={tr('Đóng chi tiết bảng')} title={tr('Đóng')} onClick={onClose}>
          ×
        </button>
      </aside>
    )
  }

  return (
    <aside
      className={`db-inspector${floating ? ' is-floating' : ''}`}
      role="complementary"
      style={floating ? { width: floating.width } : undefined}
      aria-label={tr('Chi tiết bảng cơ sở dữ liệu')}
    >
      {floating && <ResizeHandle width={floating.width} onResize={floating.onResize} />}
      <header className="db-inspector-head">
        <div className="db-inspector-title">
          <h3 title={table ? table.full_name : tr('Chẩn đoán Schema')}>
            {table ? table.full_name : tr('Chẩn đoán Schema')}
          </h3>
          {table ? (
            <div className="db-inspector-meta">
              <span className="db-inspector-pill">{table.kind}</span>
              <span className="db-inspector-pill">{table.source}</span>
              {table.has_cascade_in && (
                <span className="db-inspector-pill is-cascade">CASCADE</span>
              )}
              <span>{tr('{count} cột', { count: table.columns.length })}</span>
            </div>
          ) : (
            <div className="db-inspector-meta">
              <span>{tr('{count} vấn đề được phát hiện', { count: diagnostics.length })}</span>
            </div>
          )}
        </div>
        <div className="db-inspector-head-actions">
          {floating && (
            <button
              type="button"
              className="db-inspector-close"
              aria-label={tr('Thu nhỏ bảng thông tin')}
              title={tr('Thu nhỏ bảng thông tin')}
              onClick={floating.onToggleCollapse}
            >
              »
            </button>
          )}
          <button
            type="button"
            className="db-inspector-close"
            aria-label={tr('Đóng chi tiết bảng')}
            title={tr('Đóng')}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </header>

      {table && (table.file || table.node_id) && (
        <div className="db-inspector-quick-actions">
          {table.file && (
            <button
              type="button"
              className="db-tool-btn"
              onClick={() => onOpenCode(table.file as string, table.line_start ?? 1, table.line_end ?? undefined)}
            >
              {tr('Mở định nghĩa')}
            </button>
          )}
          {table.node_id && (
            <button
              type="button"
              className="db-tool-btn"
              onClick={() => onOpenNode(table.node_id as string)}
            >
              {tr('Xem ở Graph')}
            </button>
          )}
        </div>
      )}

      <div className="db-inspector-tabs" role="tablist" aria-label={tr('Mục chi tiết bảng')}>
        {table && (
          <>
            <button
              type="button"
              role="tab"
              className="db-inspector-tab"
              aria-selected={activeTab === 'columns'}
              onClick={() => onTabChange('columns')}
            >
              {tr('Cột')}
            </button>
            <button
              type="button"
              role="tab"
              className="db-inspector-tab"
              aria-selected={activeTab === 'delete'}
              onClick={() => onTabChange('delete')}
            >
              {tr('Mô phỏng xoá')}
            </button>
            <button
              type="button"
              role="tab"
              className="db-inspector-tab"
              aria-selected={activeTab === 'code'}
              onClick={() => onTabChange('code')}
            >
              {tr('DB ↔ Code')}
            </button>
          </>
        )}
        <button
          type="button"
          role="tab"
          className="db-inspector-tab"
          aria-selected={activeTab === 'diagnostics' || !table}
          onClick={() => onTabChange('diagnostics')}
        >
          <span>{tr('Chẩn đoán')}</span>
          <span className="db-diag-badge">{table ? tableDiagnostics.length : diagnostics.length}</span>
        </button>
      </div>

      <div className="db-inspector-content">
        {table && activeTab === 'columns' && (
          <>
            {selectedRelation && (
              <section className="db-section">
                <h4>{tr('Khoá ngoại đang chọn')}</h4>
                <div className={`db-impact-group${selectedRelation.on_delete === 'CASCADE' ? ' is-cascade' : ''}`}>
                  <div className="db-impact-heading">
                    {`${tablesById.get(selectedRelation.source_table_id)?.full_name ?? selectedRelation.source_table_id}.${selectedRelation.source_column_name} → ${tablesById.get(selectedRelation.target_table_id)?.full_name ?? selectedRelation.target_table_id}.${selectedRelation.target_column_name}`}
                  </div>
                  <div className="db-impact-row">
                    <span>{`ON DELETE ${selectedRelation.on_delete}`}</span>
                    <span>{`ON UPDATE ${selectedRelation.on_update}`}</span>
                  </div>
                  {selectedRelation.file && (
                    <div className="db-diag-actions">
                      <button
                        type="button"
                        className="db-toast-action"
                        onClick={() => onOpenCode(selectedRelation.file as string, selectedRelation.line ?? 1)}
                      >
                        {tr('Mở dòng khai báo')}
                      </button>
                    </div>
                  )}
                </div>
              </section>
            )}

            <section className="db-section">
              <h4>{tr('Cột & Ràng buộc ({count})', { count: table.columns.length })}</h4>
              <ul className="db-col-list">
                {[...table.columns]
                  .sort((a, b) => a.order - b.order)
                  .map((col) => {
                    const chips = columnChips(col)
                    return (
                      <li key={col.id}>
                        <span className="db-col-list-left">
                          <span className="db-col-list-name" title={col.name}>
                            {col.name}
                          </span>
                          {chips.map((chip) => (
                            <span key={chip} className={`db-chip is-${chip.toLowerCase()}`}>
                              {chip}
                            </span>
                          ))}
                        </span>
                        <span className="db-col-list-type" title={col.default_value ? `${col.data_type} · default ${col.default_value}` : col.data_type}>
                          {col.data_type}
                        </span>
                      </li>
                    )
                  })}
              </ul>
            </section>

            {table.indexes.length > 0 && (
              <section className="db-section">
                <h4>{tr('Chỉ mục ({count})', { count: table.indexes.length })}</h4>
                <ul className="db-col-list">
                  {table.indexes.map((idx) => (
                    <li key={idx.name}>
                      <span className="db-col-list-left">
                        <span className="db-col-list-name mono" title={idx.name}>
                          {idx.name}
                        </span>
                        {idx.is_unique && <span className="db-chip">UQ</span>}
                      </span>
                      <span className="db-col-list-type">{idx.columns.join(', ')}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}

        {table && activeTab === 'delete' && (
            <section className="db-section">
              <h4>{tr('Mô phỏng ảnh hưởng khi Xoá bản ghi')}</h4>
              {usageLoading && <p className="muted">{tr('Đang phân tích ảnh hưởng xoá…')}</p>}
              {usageError && (
                <p role="alert" className="inline-message error">
                  {msgText(usageError)}
                </p>
              )}
              {usage && !hasDeleteImpact && (
                <p className="muted">{tr('Xoá bản ghi không ảnh hưởng lan truyền sang bảng khác.')}</p>
              )}
              {usage && usage.delete_impact.cascades_to.length > 0 && (
                <div className="db-impact-group is-cascade">
                  <div className="db-impact-heading">
                    {tr('Xoá lan truyền — ON DELETE CASCADE ({count})', { count: usage.delete_impact.cascades_to.length })}
                  </div>
                  {sortedDepths.map((depth) => (
                    <div key={depth} className="db-section">
                      <span className="db-diag-rule">{tr('Bậc {depth}', { depth })}</span>
                      {(cascadesByDepth.get(depth) ?? []).map((item) => (
                        <button
                          key={`${item.table_id}:${item.via_column}:${depth}`}
                          type="button"
                          className="db-ref-btn"
                          onClick={() => onSelectTable(item.table_id)}
                        >
                          <span className="db-ref-label">{item.full_name}</span>
                          <span className="db-ref-loc">{item.via_column}</span>
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
              )}
              {usage && usage.delete_impact.blocked_by.length > 0 && (
                <div className="db-impact-group">
                  <div className="db-impact-heading">
                    {tr('Bị chặn xoá — RESTRICT / NO ACTION ({count})', { count: usage.delete_impact.blocked_by.length })}
                  </div>
                  {usage.delete_impact.blocked_by.map((item) => (
                    <button
                      key={`${item.table_id}:${item.via_column}`}
                      type="button"
                      className="db-ref-btn"
                      onClick={() => onSelectTable(item.table_id)}
                    >
                      <span className="db-ref-label">{item.full_name}</span>
                      <span className="db-ref-loc">{item.via_column}</span>
                    </button>
                  ))}
                </div>
              )}
              {usage && usage.delete_impact.nullifies.length > 0 && (
                <div className="db-impact-group is-nullify">
                  <div className="db-impact-heading">
                    {tr('Đặt NULL / Mặc định ({count})', { count: usage.delete_impact.nullifies.length })}
                  </div>
                  {usage.delete_impact.nullifies.map((item) => (
                    <button
                      key={`${item.table_id}:${item.via_column}`}
                      type="button"
                      className="db-ref-btn"
                      onClick={() => onSelectTable(item.table_id)}
                    >
                      <span className="db-ref-label">{item.full_name}</span>
                      <span className="db-ref-loc">{item.via_column}</span>
                    </button>
                  ))}
                </div>
              )}
            </section>
        )}

        {table && activeTab === 'code' && (
          <>
            {usageLoading && <p className="muted">{tr('Đang tải liên kết mã nguồn…')}</p>}
            {usageError && (
              <p role="alert" className="inline-message error">
                {msgText(usageError)}
              </p>
            )}
            {usage && (
              <>
                <UsageRefList
                  title={tr('Mô hình ORM / Entity')}
                  items={usage.orm_models}
                  emptyText={tr('Chưa phát hiện lớp ORM nào gắn trực tiếp.')}
                  onOpenCode={onOpenCode}
                  onOpenNode={onOpenNode}
                />
                <UsageRefList
                  title={tr('Điểm đọc dữ liệu (Readers)')}
                  items={usage.readers}
                  emptyText={tr('Chưa phát hiện hàm đọc trực tiếp bảng này.')}
                  onOpenCode={onOpenCode}
                  onOpenNode={onOpenNode}
                />
                <UsageRefList
                  title={tr('Điểm ghi dữ liệu (Writers)')}
                  items={usage.writers}
                  emptyText={tr('Chưa phát hiện hàm ghi trực tiếp bảng này.')}
                  onOpenCode={onOpenCode}
                  onOpenNode={onOpenNode}
                />
                <UsageRefList
                  title={tr('Kiểm thử liên quan (Tests)')}
                  items={usage.tests}
                  emptyText={tr('Chưa phát hiện tệp kiểm thử nào tham chiếu bảng này.')}
                  onOpenCode={onOpenCode}
                  onOpenNode={onOpenNode}
                />
              </>
            )}
          </>
        )}

        {(activeTab === 'diagnostics' || !table) && (
          <section className="db-section">
            {table && (
              <div className="db-schema-pills" role="group" aria-label={tr('Phạm vi chẩn đoán')}>
                <button
                  type="button"
                  className="db-pill-btn"
                  aria-pressed={diagScope === 'table'}
                  onClick={() => setDiagScope('table')}
                >
                  {tr('Bảng này ({count})', { count: tableDiagnostics.length })}
                </button>
                <button
                  type="button"
                  className="db-pill-btn"
                  aria-pressed={diagScope === 'all'}
                  onClick={() => setDiagScope('all')}
                >
                  {tr('Tất cả ({count})', { count: diagnostics.length })}
                </button>
              </div>
            )}

            {shownDiagnostics.length === 0 ? (
              <p className="muted">{tr('Không có cảnh báo chẩn đoán nào cho phạm vi này.')}</p>
            ) : (
              <ul className="db-diag-list">
                {shownDiagnostics.map((diag) => {
                  const targetTable = tablesById.get(diag.table_id)
                  return (
                    <li key={diag.id} className={`db-diag-card is-${diag.severity}`}>
                      <div className="db-diag-head">
                        <strong>{diag.title}</strong>
                        <span className="db-diag-rule">{diag.rule}</span>
                      </div>
                      <p className="db-diag-detail">{diag.detail}</p>
                      <div className="db-diag-actions">
                        {targetTable && (!table || targetTable.id !== table.id) && (
                          <button
                            type="button"
                            className="db-toast-action"
                            onClick={() => {
                              onSelectTable(targetTable.id)
                              onTabChange('columns')
                            }}
                          >
                            {targetTable.full_name}
                          </button>
                        )}
                        {diag.file && (
                          <button
                            type="button"
                            className="db-toast-action"
                            onClick={() => onOpenCode(diag.file as string, diag.line ?? 1)}
                          >
                            {tr('Mở mã')}
                          </button>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        )}
      </div>
    </aside>
  )
}
