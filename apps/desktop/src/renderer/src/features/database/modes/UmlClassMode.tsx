/**
 * Góc nhìn "UML class": mỗi bảng là một lớp (tên lớp = tên bảng, thuộc tính = cột có kiểu), mỗi khoá ngoại là một đường kết hợp
 * với bội số UML (`1`, `0..1`, `*`, `1..*`). Bảng trung gian của quan hệ N-N thu thành một đường kết hợp nét đứt "suy ra".
 *
 * Dùng chung mô hình khái niệm của engine (thực thể, quan hệ, bản số) với ERD khái niệm; khác ở cách vẽ nút (có kiểu dữ liệu,
 * tiền kiểu `«table»`) và ký pháp bội số. Không có ngăn phương thức vì lược đồ CSDL không có hành vi.
 * Giới hạn 150 lớp như ERD khái niệm; vượt thì lọc theo schema hoặc chọn một lớp để xem vùng lân cận.
 */
import { Background, Controls, ReactFlow, ReactFlowProvider } from '@xyflow/react'
import { useCallback, useState } from 'react'
import type { DbConceptualEntity, DbConceptualRelationship, DbTable } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'
import { errorMsg } from '../../../shared/lib/errorText'
import { msgText, type Message } from '../../../shared/lib/messages'
import { AutoFit } from '../../../shared/ui/AutoFit'
import { CanvasState } from '../../../shared/ui/CanvasState'
import { ConceptualRelEdge } from '../ConceptualRelEdge'
import { FitTrigger } from '../FitTrigger'
import { ReadableTrigger } from '../ReadableTrigger'
import { UmlClassNode } from '../UmlClassNode'
import type { ConceptualBox } from '../lib/conceptualLayout'
import { CONCEPTUAL_ENTITY_CAP } from '../lib/conceptualView'
import { buildUmlFlow, layoutUml } from '../lib/umlLayout'
import { umlToMermaid } from '../lib/umlMermaid'
import { useConceptualCanvas } from '../lib/useConceptualCanvas'

const umlNodeTypes = { umlClass: UmlClassNode }
const umlEdgeTypes = { conceptualRel: ConceptualRelEdge }

export interface UmlClassModeProps {
  projectId: string
  /** Đổi giá trị này để tải lại (đồ thị cập nhật hoặc vỏ bấm "Thử lại"). */
  refreshKey: string | number
  schemaFilter: string | null
  query: string
  selectedTableId: string | null
  /** Toàn bộ bảng của lược đồ (chưa lọc) để tra kiểu dữ liệu của từng cột. */
  tablesById: ReadonlyMap<string, DbTable>
  paperMode: boolean
  theme: 'light' | 'dark'
  fitSeq: number
  readableSeq?: number
  onSelectTable: (tableId: string) => void
  onClearSelection: () => void
  onResetFilters: () => void
}

type CopyState = { kind: 'ok' } | { kind: 'error'; message: Message } | null

function UmlLegend({ copyState, onCopy }: { copyState: CopyState; onCopy: () => void }) {
  return (
    <footer className="db-legend-bar" aria-label={tr('Chú giải UML class')}>
      <span className="db-legend-eyebrow">LEGEND</span>
      <span className="db-legend-item">
        <code>«table»</code>
        <span>{tr('Lớp = bảng, cột kèm kiểu')}</span>
      </span>
      <span className="db-legend-item" title={tr('Bội số: một, không hoặc một, nhiều')}>
        <code>1 · 0..1 · *</code>
        <span>{tr('Bội số')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-legend-line is-set-null" aria-hidden="true" />
        <span>{tr('N-N suy ra từ bảng trung gian')}</span>
      </span>
      <span className="db-legend-item" title={tr('Lược đồ CSDL không lưu hành vi nên lớp không có phương thức')}>
        <span>{tr('Không có phương thức')}</span>
      </span>
      {/* Nhãn nút tự đổi thành "Đã sao chép Mermaid" thay vì thêm một dòng trạng thái: chú giải đã chiếm nhiều chỗ của khung vẽ. */}
      <span className="db-legend-actions" role="status">
        {copyState?.kind === 'error' && <span className="db-doc-status is-error">{msgText(copyState.message)}</span>}
        <button type="button" className="db-tool-btn" onClick={onCopy}>
          {copyState?.kind === 'ok' ? tr('Đã sao chép Mermaid') : tr('Sao chép Mermaid')}
        </button>
      </span>
    </footer>
  )
}

export function UmlClassMode({
  projectId,
  refreshKey,
  schemaFilter,
  query,
  selectedTableId,
  tablesById,
  paperMode,
  theme,
  fitSeq,
  readableSeq = 0,
  onSelectTable,
  onClearSelection,
  onResetFilters
}: UmlClassModeProps) {
  const [copyState, setCopyState] = useState<CopyState>(null)
  const layout = useCallback(
    (entities: readonly DbConceptualEntity[], relationships: readonly DbConceptualRelationship[]) =>
      layoutUml(entities, relationships, tablesById),
    [tablesById]
  )
  const build = useCallback(
    (params: {
      entities: readonly DbConceptualEntity[]
      relationships: readonly DbConceptualRelationship[]
      boxes: Readonly<Record<string, ConceptualBox>>
      selectedId: string | null
    }) => buildUmlFlow({ ...params, tablesById }),
    [tablesById]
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

  if (loading) return <CanvasState kind="loading" message={tr('Đang dựng UML class…')} />
  if (error) return <CanvasState kind="error" message={msgText(error)} onRetry={reload} />
  if (layoutError) return <CanvasState kind="error" message={msgText(layoutError)} onRetry={reload} />
  if (!model || !view) return null

  // Chép đúng các lớp đang hiện (sau lọc và giới hạn 150), nhưng đủ cột: cắt 8 dòng chỉ để canvas còn đọc được.
  const handleCopy = () => {
    void navigator.clipboard?.writeText(umlToMermaid(view.entities, view.relationships, tablesById)).then(
      () => setCopyState({ kind: 'ok' }),
      (err: unknown) => setCopyState({ kind: 'error', message: errorMsg(err) })
    )
  }

  return (
    <div className="db-canvas-area">
      {view.hidden > 0 && (
        <p className="db-concept-notice" role="status">
          {tr('Đang hiện {shown}/{total} lớp (giới hạn {cap}). Lọc theo schema hoặc chọn một lớp để xem vùng lân cận.', {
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
            <h2>{tr('Không có lớp phù hợp')}</h2>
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
            nodeTypes={umlNodeTypes}
            edgeTypes={umlEdgeTypes}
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
            <AutoFit />
            <FitTrigger seq={fitSeq} />
            <ReadableTrigger seq={readableSeq} selectedId={selectedTableId} />
          </ReactFlow>
        </ReactFlowProvider>
      )}
      <UmlLegend copyState={copyState} onCopy={handleCopy} />
    </div>
  )
}
