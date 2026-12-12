/**
 * Góc nhìn "ERD khái niệm": chỉ thực thể và quan hệ kèm bản số, đúng kiểu vẽ trong giáo trình CSDL.
 *
 * Luật cấu trúc theo `diagram-design` (type-er.md):
 *  - Thực thể là hộp có tên và khoá chính; khoá ngoại KHÔNG lặp thành dòng mà thể hiện bằng đường quan hệ.
 *  - Bản số viết bằng chữ ở hai đầu dây (`1..1`, `0..1`, `0..*`); bảng trung gian thu thành một đường N-N nét đứt.
 *  - Điểm nhấn duy nhất là thực thể đang chọn và các đường nối vào nó (`--db-accent`); còn lại là mực và xám.
 *  - Chế độ khám phá giới hạn 150 thực thể (kế hoạch mục 3.4); vượt thì lọc schema hoặc chọn một thực thể để xem lân cận.
 * Mọi suy luận (bản số 1-1, bảng trung gian) do engine tính từ ràng buộc khai báo; phần heuristic mang nhãn "suy ra".
 */
import {
  Background,
  Controls,
  ReactFlow,
  ReactFlowProvider,
  type Edge,
  type Node,
  type NodeChange
} from '@xyflow/react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { tr } from '../../../i18n/strings'
import { errorMsg } from '../../../shared/lib/errorText'
import { msgText, type Message } from '../../../shared/lib/messages'
import { AutoFit } from '../../../shared/ui/AutoFit'
import { CanvasState } from '../../../shared/ui/CanvasState'
import { ConceptualEntityNode } from '../ConceptualEntityNode'
import { ConceptualRelEdge } from '../ConceptualRelEdge'
import { FitTrigger } from '../FitTrigger'
import { CONCEPTUAL_ENTITY_CAP, filterConceptualModel } from '../lib/conceptualView'
import { buildConceptualFlow, layoutConceptual, type ConceptualBox } from '../lib/conceptualLayout'
import { useDbData } from '../lib/useDbData'

const conceptNodeTypes = { conceptualEntity: ConceptualEntityNode }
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
  inspectorOpen: boolean
  onSelectTable: (tableId: string) => void
  onClearSelection: () => void
  onResetFilters: () => void
}

function ConceptualLegend() {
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
  inspectorOpen,
  onSelectTable,
  onClearSelection,
  onResetFilters
}: ConceptualErdModeProps) {
  const { data: model, loading, error, reload } = useDbData('conceptual', projectId, refreshKey)
  const [boxes, setBoxes] = useState<Record<string, ConceptualBox> | null>(null)
  const [dragged, setDragged] = useState<Record<string, { x: number; y: number }>>({})
  const [layoutError, setLayoutError] = useState<Message | null>(null)

  // Chỉ phụ thuộc thực thể được chọn khi vượt giới hạn: chọn bảng khác chỉ đổi vùng lân cận, không đổi bố cục khi còn dưới giới hạn.
  const overCap = (model?.entities.length ?? 0) > CONCEPTUAL_ENTITY_CAP
  const focusId = overCap ? selectedTableId : null
  const view = useMemo(
    () => (model ? filterConceptualModel(model, { schemaFilter, query, selectedId: focusId }) : null),
    [model, schemaFilter, query, focusId]
  )

  useEffect(() => {
    setDragged({})
    setLayoutError(null)
    if (!view || view.entities.length === 0) {
      setBoxes(null)
      return
    }
    let alive = true
    void layoutConceptual(view.entities, view.relationships)
      .then((result) => {
        if (alive) setBoxes(result)
      })
      .catch((err: unknown) => {
        if (alive) setLayoutError(errorMsg(err))
      })
    return () => {
      alive = false
    }
  }, [view])

  const handleNodesChange = useCallback((changes: NodeChange[]) => {
    const moved: Record<string, { x: number; y: number }> = {}
    for (const change of changes) {
      if (change.type === 'position' && change.position) moved[change.id] = change.position
    }
    if (Object.keys(moved).length > 0) setDragged((prev) => ({ ...prev, ...moved }))
  }, [])

  const flow = useMemo(() => {
    if (!view || !boxes) return { nodes: [] as Node[], edges: [] as Edge[] }
    const placed: Record<string, ConceptualBox> = {}
    for (const [id, box] of Object.entries(boxes)) placed[id] = dragged[id] ? { ...box, ...dragged[id] } : box
    return buildConceptualFlow({
      entities: view.entities,
      relationships: view.relationships,
      boxes: placed,
      selectedId: selectedTableId
    })
  }, [view, boxes, dragged, selectedTableId])

  if (loading) return <CanvasState kind="loading" message={tr('Đang dựng ERD khái niệm…')} />
  if (error) return <CanvasState kind="error" message={msgText(error)} onRetry={reload} />
  if (layoutError) return <CanvasState kind="error" message={msgText(layoutError)} onRetry={reload} />
  if (!model || !view) return null

  return (
    <div className="db-canvas-area">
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
            onNodeClick={(_, node) => onSelectTable(node.id)}
            onPaneClick={onClearSelection}
          >
            <Background gap={20} size={1} />
            <Controls showInteractive={false} aria-label={tr('Điều khiển sơ đồ')} />
            <AutoFit insetRight={inspectorOpen ? 360 : 0} />
            <FitTrigger seq={fitSeq} />
          </ReactFlow>
        </ReactFlowProvider>
      )}
      <ConceptualLegend />
    </div>
  )
}
