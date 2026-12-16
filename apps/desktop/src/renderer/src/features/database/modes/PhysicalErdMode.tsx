/**
 * Góc nhìn "ERD vật lý": đúng bảng, cột và khoá ngoại như trong cơ sở dữ liệu (canvas React Flow + bố cục ELK).
 *
 * Luật cấu trúc theo `diagram-design` (type-db-schema / type-er), áp cho chế độ khám phá trên màn hình:
 *  - Ngân sách bản in là 5 bảng, 8 cột mỗi bảng, 6 khoá ngoại. Trên màn hình **không ép** ngân sách: lọc theo
 *    schema/tìm kiếm thay vì cắt bảng, và thu gọn cột (bung bằng "+ N cột nữa").
 *  - Một điểm nhấn duy nhất (`--db-accent`) dành cho đường ON DELETE CASCADE; còn lại là mực và xám.
 *  - Đường nối vuông góc, bo góc 8px (ELK `ORTHOGONAL`, `roundedPath` ở DbFkEdge); đầu mũi tên đặt ở bảng được tham chiếu.
 * Bản xuất **Diagram Paper** (HTML/SVG offline) mới là nơi tuân đủ ngân sách.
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
import type { DbDiagnostic, DbRelation, DbTable } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'
import { DbFkEdge } from '../DbFkEdge'
import { DbLegendBar } from '../DbLegendBar'
import { DbMarkerDefs } from '../DbMarkerDefs'
import { DbSchemaGroupNode } from '../DbSchemaGroupNode'
import { DbTableNode } from '../DbTableNode'
import { DbCanvasControls } from '../DbCanvasControls'
import { buildDbFlowElements, layoutDbSchema, type DbLayoutResult } from '../dbElkLayout'

const dbNodeTypes = {
  dbTable: DbTableNode,
  dbGroup: DbSchemaGroupNode
}

const dbEdgeTypes = {
  dbFk: DbFkEdge
}

export interface PhysicalErdModeProps {
  /** Bảng đã qua bộ lọc tìm kiếm và schema. */
  tables: DbTable[]
  /** Khoá ngoại có cả hai đầu nằm trong `tables`. */
  relations: DbRelation[]
  expandedTables: ReadonlySet<string>
  onToggleExpand: (tableId: string) => void
  diagnosticsByTable: ReadonlyMap<string, { count: number; severity: DbDiagnostic['severity'] }>
  selectedTableId: string | null
  selectedRelationId: string | null
  schemaFilter: string | null
  paperMode: boolean
  theme: 'light' | 'dark'
  /** Tăng số này để yêu cầu canvas "Vừa khung". */
  fitSeq: number
  /** Tăng để phóng tới mức chữ đọc được và đưa bảng đang chọn vào giữa khung (nút "Vừa đọc được"). */
  readableSeq?: number
  /** Khi Inspector mở, canvas chừa 360px bên phải lúc tự vừa khung. */
  onSelectTable: (tableId: string) => void
  onSelectRelation: (relation: DbRelation) => void
  onClearSelection: () => void
  onSelectSchema: (schema: string) => void
  onResetFilters: () => void
  /** Phải ổn định giữa các lần vẽ (dùng trong dependency của effect bố cục). */
  onLayoutError: (error: unknown) => void
}

export function PhysicalErdMode({
  tables,
  relations,
  expandedTables,
  onToggleExpand,
  diagnosticsByTable,
  selectedTableId,
  selectedRelationId,
  schemaFilter,
  paperMode,
  theme,
  fitSeq,
  readableSeq = 0,
  onSelectTable,
  onSelectRelation,
  onClearSelection,
  onSelectSchema,
  onResetFilters,
  onLayoutError
}: PhysicalErdModeProps) {
  const [layout, setLayout] = useState<DbLayoutResult | null>(null)
  const [dragPositions, setDragPositions] = useState<Record<string, { x: number; y: number }>>({})
  const [hoveredTableId, setHoveredTableId] = useState<string | null>(null)

  // Chạy bố cục ELK phân cấp mỗi khi danh sách bảng lọc hoặc trạng thái bung/thu gọn thay đổi.
  useEffect(() => {
    setDragPositions({})
    if (tables.length === 0) {
      setLayout(null)
      return
    }
    let alive = true
    void layoutDbSchema(tables, relations, expandedTables)
      .then((res) => {
        if (alive) setLayout(res)
      })
      .catch((err: unknown) => {
        if (alive) onLayoutError(err)
      })
    return () => {
      alive = false
    }
  }, [tables, relations, expandedTables, onLayoutError])

  const handleNodesChange = useCallback((changes: NodeChange[]) => {
    const moved: Record<string, { x: number; y: number }> = {}
    let hasMoved = false
    for (const change of changes) {
      if (change.type === 'position' && change.position) {
        moved[change.id] = change.position
        hasMoved = true
      }
    }
    if (hasMoved) {
      setDragPositions((prev) => ({ ...prev, ...moved }))
    }
  }, [])

  const flowElements = useMemo(() => {
    if (!layout) return { nodes: [] as Node[], edges: [] as Edge[] }
    const built = buildDbFlowElements({
      tables,
      layout,
      expandedTables,
      selectedTableId,
      selectedRelationId,
      hoveredTableId: tables.some((t) => t.id === hoveredTableId) ? hoveredTableId : null,
      activeSchemaFilter: schemaFilter,
      diagnosticsByTable,
      onToggleExpand,
      onSelectSchema
    })
    if (Object.keys(dragPositions).length === 0) return built
    return {
      edges: built.edges,
      nodes: built.nodes.map((node) => (dragPositions[node.id] ? { ...node, position: dragPositions[node.id] } : node))
    }
  }, [
    layout,
    tables,
    expandedTables,
    selectedTableId,
    selectedRelationId,
    hoveredTableId,
    schemaFilter,
    diagnosticsByTable,
    onToggleExpand,
    onSelectSchema,
    dragPositions
  ])

  const handleNodeClick = (_: unknown, node: Node) => {
    if (node.type !== 'dbTable') return
    onSelectTable(node.id)
  }

  const handleEdgeClick = (_: unknown, edge: Edge) => {
    const rel = relations.find((r) => r.id === edge.id)
    if (rel) onSelectRelation(rel)
  }

  return (
    <div className="db-canvas-area">
      {tables.length === 0 ? (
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
        <ReactFlowProvider>
          <ReactFlow
            colorMode={paperMode ? 'light' : theme}
            nodes={flowElements.nodes}
            edges={flowElements.edges}
            nodeTypes={dbNodeTypes}
            edgeTypes={dbEdgeTypes}
            minZoom={0.15}
            maxZoom={2}
            nodesDraggable
            nodesConnectable={false}
            onNodesChange={handleNodesChange}
            onNodeClick={handleNodeClick}
            onEdgeClick={handleEdgeClick}
            onNodeMouseEnter={(_, node) => {
              if (node.type === 'dbTable') setHoveredTableId(node.id)
            }}
            onNodeMouseLeave={() => setHoveredTableId(null)}
            onPaneClick={onClearSelection}
            proOptions={{ hideAttribution: true }}
          >
            <DbMarkerDefs />
            <Background gap={20} size={1} />
            <Controls position="top-right" showInteractive={false} aria-label={tr('Điều khiển sơ đồ')} />
            <DbCanvasControls fitSeq={fitSeq} readableSeq={readableSeq} selectedId={selectedTableId} />
          </ReactFlow>
        </ReactFlowProvider>
      )}
      <DbLegendBar />
    </div>
  )
}
