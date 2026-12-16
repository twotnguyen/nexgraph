/**
 * Góc nhìn "ERD khái niệm": chỉ thực thể và quan hệ kèm bản số, đúng kiểu vẽ trong giáo trình CSDL.
 *
 * Luật cấu trúc theo `diagram-design` (type-er.md):
 *  - Thực thể là hộp có tên và khoá chính; khoá ngoại KHÔNG lặp thành dòng mà thể hiện bằng đường quan hệ.
 *  - Cột ghi vết (`createdAt`, `deleted_by`...) ẩn mặc định. Nhãn quan hệ là động từ, bấm vào để đặt tên nghiệp vụ.
 *  - Bản số viết bằng chữ ở hai đầu dây (`1..1`, `0..1`, `0..*`); bảng trung gian thu thành một đường N-N nét đứt.
 *    Có thể đổi sang ký hiệu Chen (hình thoi cho quan hệ, bản số 1/N/M).
 *  - Điểm nhấn duy nhất là thực thể đang chọn và các đường nối vào nó (`--db-accent`); còn lại là mực và xám.
 *  - Chế độ khám phá giới hạn 150 thực thể (kế hoạch mục 3.4); vượt thì lọc schema hoặc chọn một thực thể để xem lân cận.
 * Mọi suy luận (bản số 1-1, bảng trung gian) do engine tính từ ràng buộc khai báo; phần heuristic mang nhãn "suy ra".
 */
import { Background, Controls, ReactFlow, ReactFlowProvider, type Edge, type Node } from '@xyflow/react'
import { useCallback, useState } from 'react'
import type { DbConceptualEntity, DbConceptualRelationship } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'
import { msgText } from '../../../shared/lib/messages'
import { CanvasState } from '../../../shared/ui/CanvasState'
import { ChenEntityNode, ChenRelationNode } from '../ChenNodes'
import { ConceptualEntityNode } from '../ConceptualEntityNode'
import { ConceptualRelEdge } from '../ConceptualRelEdge'
import { DbCanvasControls } from '../DbCanvasControls'
import { DbRelationLabelEditor } from '../DbRelationLabelEditor'
import { buildChenFlow, CHEN_COMFORT_LIMIT, layoutChen, type ChenRelationData } from '../lib/chenLayout'
import {
  readConceptualNotation,
  readShowAudit,
  storeConceptualNotation,
  storeShowAudit,
  type ConceptualNotation
} from '../lib/conceptualPrefs'
import { CONCEPTUAL_ENTITY_CAP, withoutAuditAttributes } from '../lib/conceptualView'
import { buildConceptualFlow, layoutConceptual, type ConceptualBox } from '../lib/conceptualLayout'
import { useDbAnnotations } from '../lib/dbAnnotations'
import { defaultRelationLabel, relationLabelKey } from '../lib/relationLabels'
import { useConceptualCanvas } from '../lib/useConceptualCanvas'

const conceptNodeTypes = { conceptualEntity: ConceptualEntityNode, chenEntity: ChenEntityNode, chenRelation: ChenRelationNode }
const conceptEdgeTypes = { conceptualRel: ConceptualRelEdge }

export interface ConceptualErdModeProps {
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
  onClearSelection: () => void
  onResetFilters: () => void
}

function ConceptualLegend({
  notation,
  onNotation,
  showAudit,
  onShowAudit
}: {
  notation: ConceptualNotation
  onNotation: (value: ConceptualNotation) => void
  showAudit: boolean
  onShowAudit: (value: boolean) => void
}) {
  const actions = (
    <span className="db-legend-actions">
      {notation === 'default' && (
        <label className="db-legend-check">
          <input type="checkbox" checked={showAudit} onChange={(event) => onShowAudit(event.target.checked)} />
          <span>{tr('Hiện thuộc tính kỹ thuật')}</span>
        </label>
      )}
      <span className="db-segment" role="group" aria-label={tr('Ký hiệu ERD')}>
        <span aria-hidden="true">{tr('Ký hiệu')}</span>
        <button type="button" className="db-pill-btn" aria-pressed={notation === 'default'} onClick={() => onNotation('default')}>
          {tr('Mặc định')}
        </button>
        <button type="button" className="db-pill-btn" aria-pressed={notation === 'chen'} onClick={() => onNotation('chen')}>
          Chen
        </button>
      </span>
    </span>
  )
  if (notation === 'chen') {
    return (
      <footer className="db-legend-bar" aria-label={tr('Chú giải ERD khái niệm')}>
        <span className="db-legend-eyebrow">LEGEND</span>
        <span className="db-legend-item">
          <code>▭</code>
          <span>{tr('Thực thể')}</span>
        </span>
        <span className="db-legend-item">
          <code>◇</code>
          <span>{tr('Quan hệ')}</span>
        </span>
        <span className="db-legend-item">
          <code>1 · N · M</code>
          <span>{tr('một, nhiều')}</span>
        </span>
        {actions}
      </footer>
    )
  }
  return (
    <footer className="db-legend-bar" aria-label={tr('Chú giải ERD khái niệm')}>
      <span className="db-legend-eyebrow">LEGEND</span>
      <span className="db-legend-item">
        <span className="db-concept-legend-key" aria-hidden="true">
          id
        </span>
        <span>{tr('Khoá chính (gạch chân)')}</span>
      </span>
      <span className="db-legend-item">
        <code>1..1</code>
        <span>{tr('đúng một')}</span>
      </span>
      <span className="db-legend-item">
        <code>0..1</code>
        <span>{tr('không hoặc một')}</span>
      </span>
      <span className="db-legend-item">
        <code>0..*</code>
        <span>{tr('không hoặc nhiều')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-legend-line is-fk" aria-hidden="true" />
        <span>{tr('Quan hệ khai báo (khoá ngoại)')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-legend-line is-set-null" aria-hidden="true" />
        <span>{tr('Quan hệ N-N suy ra từ bảng trung gian')}</span>
      </span>
      {actions}
    </footer>
  )
}

export function ConceptualErdMode({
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
  onClearSelection,
  onResetFilters
}: ConceptualErdModeProps) {
  const notes = useDbAnnotations()
  const [notation, setNotation] = useState<ConceptualNotation>(readConceptualNotation)
  const [showAudit, setShowAudit] = useState(readShowAudit)
  const [editing, setEditing] = useState<DbConceptualRelationship | null>(null)
  const changeNotation = useCallback((value: ConceptualNotation) => {
    setNotation(value)
    storeConceptualNotation(value)
  }, [])
  const changeShowAudit = useCallback((value: boolean) => {
    setShowAudit(value)
    storeShowAudit(value)
  }, [])

  const getNote = notes.get
  const labelOf = useCallback(
    (rel: DbConceptualRelationship) => getNote('relation_label', relationLabelKey(rel)) || defaultRelationLabel(rel),
    [getNote]
  )
  const layout = useCallback(
    (entities: readonly DbConceptualEntity[], relationships: readonly DbConceptualRelationship[]) =>
      notation === 'chen'
        ? layoutChen(entities, relationships)
        : layoutConceptual(showAudit ? entities : withoutAuditAttributes(entities), relationships),
    [notation, showAudit]
  )
  const build = useCallback(
    (params: {
      entities: readonly DbConceptualEntity[]
      relationships: readonly DbConceptualRelationship[]
      boxes: Readonly<Record<string, ConceptualBox>>
      selectedId: string | null
    }): { nodes: Node[]; edges: Edge[] } =>
      notation === 'chen'
        ? buildChenFlow({ ...params, labelOf })
        : buildConceptualFlow({
            ...params,
            entities: showAudit ? params.entities : withoutAuditAttributes(params.entities),
            decor: { labelOf, onEditLabel: setEditing }
          }),
    [notation, showAudit, labelOf]
  )
  const { model, view, loading, error, reload, layoutError, flow, handleNodesChange } = useConceptualCanvas({
    projectId,
    refreshKey,
    schemaFilter,
    query,
    selectedTableId,
    layout,
    build
  })

  if (loading) return <CanvasState kind="loading" message={tr('Đang dựng ERD khái niệm…')} />
  if (error) return <CanvasState kind="error" message={msgText(error)} onRetry={reload} />
  if (layoutError) return <CanvasState kind="error" message={msgText(layoutError)} onRetry={reload} />
  if (!model || !view) return null

  const labelFor = (id: string) => model.entities.find((entity) => entity.id === id)?.label ?? id

  return (
    <div className="db-canvas-area">
      {notation === 'chen' && view.entities.length > CHEN_COMFORT_LIMIT && (
        <p className="db-concept-notice" role="status">
          {tr('Ký hiệu Chen khó đọc khi có hơn {limit} thực thể. Lọc theo schema hoặc từ khoá để xem từng phần.', { limit: CHEN_COMFORT_LIMIT })}
        </p>
      )}
      {editing && (
        <DbRelationLabelEditor
          key={relationLabelKey(editing)}
          relationship={editing}
          fromLabel={labelFor(editing.from)}
          toLabel={labelFor(editing.to)}
          onClose={() => setEditing(null)}
        />
      )}
      {view.hidden > 0 && (
        <p className="db-concept-notice" role="status">
          {tr('Đang hiện {shown}/{total} thực thể (giới hạn {cap}). Lọc theo schema hoặc chọn một thực thể để xem vùng lân cận.', {
            shown: view.entities.length,
            total: view.total,
            totalCount: view.total,
            cap: CONCEPTUAL_ENTITY_CAP
          })}
        </p>
      )}
      {view.entities.length === 0 ? (
        <div className="db-zero-state">
          <div className="db-zero-card">
            <h2>{tr('Không có thực thể phù hợp')}</h2>
            <p>{tr('Thử từ khoá khác hoặc bỏ lọc schema để xem lại toàn bộ lược đồ.')}</p>
            <div className="db-zero-actions">
              <button type="button" className="db-tool-btn" onClick={onResetFilters}>
                {tr('Xoá bộ lọc')}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <ReactFlowProvider>
          <ReactFlow
            colorMode={paperMode ? 'light' : theme}
            nodes={flow.nodes}
            edges={flow.edges}
            nodeTypes={conceptNodeTypes}
            edgeTypes={conceptEdgeTypes}
            minZoom={0.15}
            maxZoom={2}
            nodesDraggable
            nodesConnectable={false}
            onNodesChange={handleNodesChange}
            onNodeClick={(_, node) => {
              if (node.type === 'chenRelation') setEditing((node.data as ChenRelationData).relationship)
              else onSelectTable(node.id)
            }}
            proOptions={{ hideAttribution: true }}
            onPaneClick={onClearSelection}
          >
            <Background gap={20} size={1} />
            <Controls position="top-right" showInteractive={false} aria-label={tr('Điều khiển sơ đồ')} />
            <DbCanvasControls fitSeq={fitSeq} readableSeq={readableSeq} selectedId={selectedTableId} />
          </ReactFlow>
        </ReactFlowProvider>
      )}
      <ConceptualLegend notation={notation} onNotation={changeNotation} showAudit={showAudit} onShowAudit={changeShowAudit} />
    </div>
  )
}
