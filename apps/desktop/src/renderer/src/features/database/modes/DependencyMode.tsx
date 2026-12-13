/**
 * Góc nhìn "Phụ thuộc và thứ tự": bảng nào phải tạo trước, bảng nào xoá trước, bảng nào là trung tâm, có vòng khoá ngoại không.
 *
 * Luật cấu trúc theo `diagram-design` (type-dependency.md):
 *  - Mỗi hạng một dải nằm ngang, hạng 0 (không phụ thuộc bảng nào, tạo trước) ở trên cùng; đường đi từ bảng con lên bảng cha.
 *  - Huy hiệu `N in` là số bảng khác phụ thuộc vào bảng đó (bảng "trung tâm" có số lớn).
 *  - Một điểm nhấn: bảng đang chọn và các đường chạm nó (`--db-accent`); vòng khoá ngoại là nét đứt màu cảnh báo nhãn `CYCLE`.
 *  - Chế độ khám phá giới hạn 150 bảng (kế hoạch mục 3.4); vượt thì lọc schema hoặc chọn một bảng để xem vùng lân cận.
 * Hạng, vòng và fan-in do engine tính từ khoá ngoại khai báo (không suy đoán); tự tham chiếu không tính là vòng.
 */
import { Background, Controls, ReactFlow, ReactFlowProvider } from '@xyflow/react'
import { useMemo, useState } from 'react'
import { tr } from '../../../i18n/strings'
import { msgText } from '../../../shared/lib/messages'
import { errorMsg } from '../../../shared/lib/errorText'
import type { Message } from '../../../shared/lib/messages'
import { AutoFit } from '../../../shared/ui/AutoFit'
import { CanvasState } from '../../../shared/ui/CanvasState'
import { DbMarkerDefs } from '../DbMarkerDefs'
import { DependencyEdge } from '../DependencyEdge'
import { DependencyBandNode, DependencyNode } from '../DependencyNode'
import { FitTrigger } from '../FitTrigger'
import { ReadableTrigger } from '../ReadableTrigger'
import { displayTableName } from '../lib/cascadeTree'
import { buildDependencyFlow, layoutDependency } from '../lib/dependencyLayout'
import { DEPENDENCY_TABLE_CAP, dependencyOrderToText, filterDependencyOrder } from '../lib/dependencyView'
import { useDbData } from '../lib/useDbData'

const depNodeTypes = { depTable: DependencyNode, depBand: DependencyBandNode }
const depEdgeTypes = { depEdge: DependencyEdge }

export interface DependencyModeProps {
  projectId: string
  /** Đổi giá trị này để tải lại (đồ thị cập nhật hoặc vỏ bấm "Thử lại"). */
  refreshKey: string | number
  schemaFilter: string | null
  query: string
  selectedTableId: string | null
  paperMode: boolean
  theme: 'light' | 'dark'
  fitSeq: number
  /** Tăng để phóng tới mức chữ đọc được và đưa bảng đang chọn vào giữa khung (nút "Vừa đọc được"). */
  readableSeq?: number
  onSelectTable: (tableId: string) => void
  /** Chuyển sang ERD vật lý với bảng này đang được chọn. */
  onOpenPhysical: (tableId: string) => void
  onClearSelection: () => void
  onResetFilters: () => void
}

function DependencyLegend() {
  return (
    <footer className="db-legend-bar" aria-label={tr('Chú giải phụ thuộc và thứ tự')}>
      <span className="db-legend-eyebrow">LEGEND</span>
      <span className="db-legend-item">
        <span className="db-dep-legend-badge" aria-hidden="true">
          N in
        </span>
        <span>{tr('Số bảng khác phụ thuộc vào bảng này')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-legend-line is-fk" aria-hidden="true" />
        <span>{tr('Khoá ngoại: từ bảng con lên bảng cha')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-legend-line is-set-null" aria-hidden="true" />
        <span>{tr('Vòng khoá ngoại (CYCLE)')}</span>
      </span>
      <span className="db-legend-item">
        <span aria-hidden="true">↺</span>
        <span>{tr('Tự tham chiếu (không phải vòng)')}</span>
      </span>
    </footer>
  )
}

export function DependencyMode({
  projectId,
  refreshKey,
  schemaFilter,
  query,
  selectedTableId,
  paperMode,
  theme,
  fitSeq,
  readableSeq = 0,
  onSelectTable,
  onOpenPhysical,
  onClearSelection,
  onResetFilters
}: DependencyModeProps) {
  const { data: order, loading, error, reload } = useDbData('dependencyOrder', projectId, refreshKey)
  const [copyState, setCopyState] = useState<{ kind: 'ok'; count: number } | { kind: 'error'; message: Message } | null>(null)

  // Chỉ phụ thuộc bảng đang chọn khi vượt giới hạn: chọn bảng khác chỉ đổi vùng lân cận, không đổi bố cục khi còn dưới giới hạn.
  const overCap = (order?.tables.length ?? 0) > DEPENDENCY_TABLE_CAP
  const focusId = overCap ? selectedTableId : null
  const view = useMemo(
    () => (order ? filterDependencyOrder(order, { schemaFilter, query, selectedId: focusId }) : null),
    [order, schemaFilter, query, focusId]
  )
  const layout = useMemo(() => (view ? layoutDependency(view.tables, view.edges) : null), [view])
  const flow = useMemo(
    () => (view && layout ? buildDependencyFlow({ tables: view.tables, edges: view.edges, layout, selectedId: selectedTableId }) : null),
    [view, layout, selectedTableId]
  )

  const names = useMemo(() => new Map((order?.tables ?? []).map((t) => [t.id, displayTableName(t.full_name)])), [order])
  const visibleIds = useMemo(() => new Set((view?.tables ?? []).map((t) => t.id)), [view])
  const selected = selectedTableId ? (view?.tables.find((t) => t.id === selectedTableId) ?? null) : null

  const copy = (kind: 'create' | 'drop') => {
    if (!order) return
    void navigator.clipboard?.writeText(dependencyOrderToText(order, kind)).then(
      () => setCopyState({ kind: 'ok', count: order.tables.length }),
      (err: unknown) => setCopyState({ kind: 'error', message: errorMsg(err) })
    )
  }

  if (loading) return <CanvasState kind="loading" message={tr('Đang dựng sơ đồ phụ thuộc…')} />
  if (error) return <CanvasState kind="error" message={msgText(error)} onRetry={reload} />
  if (!order || !view || !flow) return null

  const cycleText = order.cycles
    .map((cycle) => {
      const members = cycle.map((id) => names.get(id) ?? id)
      return [...members, members[0]].join(' → ')
    })
    .join('; ')

  return (
    <div className="db-canvas-area">
      <div className="db-dep-bar">
        <span className="db-dep-stats">
          {tr('{tables} bảng · {ranks} hạng · {cycles} vòng khoá ngoại', {
            tables: order.stats.tables,
            tableCount: order.stats.tables,
            ranks: order.stats.ranks,
            rankCount: order.stats.ranks,
            cycles: order.stats.cycles,
            cycleCount: order.stats.cycles
          })}
        </span>
        <span className="db-dep-bar-actions">
          {copyState?.kind === 'ok' && (
            <span className="db-doc-status" role="status">
              {tr('Đã sao chép {count} bảng', { count: copyState.count })}
            </span>
          )}
          {copyState?.kind === 'error' && (
            <span className="db-doc-status is-error" role="alert">
              {msgText(copyState.message)}
            </span>
          )}
          <button type="button" className="db-tool-btn" onClick={() => copy('create')}>
            {tr('Sao chép thứ tự tạo')}
          </button>
          <button type="button" className="db-tool-btn" onClick={() => copy('drop')}>
            {tr('Sao chép thứ tự xoá')}
          </button>
        </span>
        {selected && (
          <span className="db-dep-selected" role="status">
            <strong>{selected.label}</strong>
            <span>{tr('Hạng {rank}', { rank: selected.rank })}</span>
            <span>{tr('{count} bảng phụ thuộc vào bảng này', { count: selected.fan_in })}</span>
            <span>{tr('Phụ thuộc {count} bảng', { count: selected.fan_out })}</span>
            <button type="button" className="db-tool-btn" onClick={() => onOpenPhysical(selected.id)}>
              {tr('Xem trong ERD vật lý')}
            </button>
          </span>
        )}
      </div>

      {order.cycles.length > 0 && (
        <details className="db-dep-cycles">
          <summary>{tr('Có {count} vòng khoá ngoại: {cycles}', { count: order.cycles.length, cycles: cycleText })}</summary>
          <p>{tr('Chỉ dựa vào khoá ngoại thì không xếp được thứ tự tạo bảng; hãy tạo bảng trước rồi thêm ràng buộc bằng ALTER TABLE.')}</p>
        </details>
      )}
      {view.hidden > 0 && (
        <p className="db-concept-notice" role="status">
          {tr('Đang hiện {shown}/{total} bảng (giới hạn {cap}). Lọc theo schema hoặc chọn một bảng để xem vùng lân cận.', {
            shown: view.tables.length,
            total: view.total,
            totalCount: view.total,
            cap: DEPENDENCY_TABLE_CAP
          })}
        </p>
      )}

      {view.tables.length === 0 ? (
        <div className="db-zero-state">
          <div className="db-zero-card">
            <h2>{tr('Không tìm thấy bảng hoặc cột phù hợp')}</h2>
            <p>{tr('Thử từ khoá khác hoặc bỏ lọc schema để xem lại toàn bộ lược đồ.')}</p>
            <div className="db-zero-actions">
              <button type="button" className="db-tool-btn" onClick={onResetFilters}>
                {tr('Xoá bộ lọc')}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <>
          {order.edges.length === 0 && <p className="db-dep-hint">{tr('Chưa có khoá ngoại giữa các bảng nên mọi bảng đều ở hạng 0.')}</p>}
          <ReactFlowProvider>
            <ReactFlow
              colorMode={paperMode ? 'light' : theme}
              nodes={flow.nodes}
              edges={flow.edges}
              nodeTypes={depNodeTypes}
              edgeTypes={depEdgeTypes}
              minZoom={0.15}
              maxZoom={2}
              nodesDraggable={false}
              nodesConnectable={false}
              // Nháy đúp bảng dùng để mở ERD vật lý nên không được đồng thời phóng to sơ đồ.
              zoomOnDoubleClick={false}
              onNodeClick={(_, node) => {
                if (node.type === 'depTable') onSelectTable(node.id)
              }}
              onNodeDoubleClick={(_, node) => {
                if (node.type === 'depTable') onOpenPhysical(node.id)
              }}
              onPaneClick={onClearSelection}
            >
              <DbMarkerDefs />
              <Background gap={20} size={1} />
              <Controls showInteractive={false} aria-label={tr('Điều khiển sơ đồ')} />
              <AutoFit />
              <FitTrigger seq={fitSeq} />
              <ReadableTrigger seq={readableSeq} selectedId={selectedTableId} />
            </ReactFlow>
          </ReactFlowProvider>
          <details className="db-dep-list">
            <summary>{tr('Danh sách thứ tự tạo bảng')}</summary>
            <ol>
              {order.create_order
                .filter((id) => visibleIds.has(id))
                .map((id) => {
                  const table = view.tables.find((t) => t.id === id)
                  return (
                    <li key={id} className={id === selectedTableId ? 'is-selected' : undefined}>
                      <button type="button" className="db-dict-link" onClick={() => onSelectTable(id)}>
                        {names.get(id) ?? id}
                      </button>
                      <span className="db-dep-list-rank">{tr('Hạng {rank}', { rank: table?.rank ?? 0 })}</span>
                    </li>
                  )
                })}
            </ol>
          </details>
        </>
      )}
      <DependencyLegend />
    </div>
  )
}
