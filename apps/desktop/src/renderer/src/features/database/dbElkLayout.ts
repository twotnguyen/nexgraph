import type { ElkNode } from 'elkjs/lib/elk-api'
import { Position, type Edge, type Node } from '@xyflow/react'
import type { DbColumn, DbReferentialAction, DbRelation, DbTable } from '@nexgraph/contracts/db-types'
import { runElkLayout, type ElkLayoutRunner } from '../../shared/lib/elkWorker'

/** Kích thước chuẩn theo chuẩn thị giác Editorial Precision (`diagram-design`). */
export const DB_HEADER_H = 28
export const DB_ROW_H = 24
export const DB_MORE_ROW_H = 24
export const DB_INDEX_HEADER_H = 22
export const DB_INDEX_ROW_H = 20
export const DB_INDEX_BOTTOM_PAD = 6
export const DB_COLLAPSE_THRESHOLD = 8
export const DB_MAX_INDEXES_SHOWN = 6
export const DB_MIN_TABLE_W = 250
export const DB_MAX_TABLE_W = 360

const DEFAULT_SCHEMAS = new Set(['public', 'main', 'default', 'dbo'])

export interface MeasuredTableBox {
  tableId: string
  width: number
  height: number
  visibleColumns: DbColumn[]
  hiddenColumnCount: number
  canCollapse: boolean
  visibleIndexes: DbTable['indexes']
  hiddenIndexCount: number
  columnRowY: Record<string, number>
}

export interface DbSchemaGroupData extends Record<string, unknown> {
  schema: string
  tableCount: number
  activeFilter?: boolean
  onSelectSchema?: (schema: string) => void
}

export interface DbTableNodeData extends Record<string, unknown> {
  table: DbTable
  box: MeasuredTableBox
  expanded: boolean
  selected?: boolean
  dimmed?: boolean
  diagnosticCount: number
  diagnosticSeverity: 'error' | 'warning' | 'info' | null
  onToggleExpand: (tableId: string) => void
}

export interface DbFkEdgeData extends Record<string, unknown> {
  relation: DbRelation
  onDelete: DbReferentialAction
  sourceOffsetY: number
  targetOffsetY: number
  laneIndex: number
  selfLoop: boolean
  dimmed?: boolean
}

export interface DbGroupLayout {
  id: string
  schema: string
  x: number
  y: number
  width: number
  height: number
  tableCount: number
}

export interface DbTableLayout {
  id: string
  parentId?: string
  /** Toạ độ tương đối so với node cha (hoặc gốc canvas nếu không có nhóm). */
  x: number
  y: number
  /** Toạ độ tuyệt đối trên canvas để chọn hướng mũi tên trái/phải. */
  absX: number
  absY: number
  box: MeasuredTableBox
}

export interface DbEdgeAnchor {
  relation: DbRelation
  sourceSide: 'left' | 'right'
  targetSide: 'left' | 'right'
  sourceHandle: string
  targetHandle: string
  sourceOffsetY: number
  targetOffsetY: number
  laneIndex: number
  selfLoop: boolean
}

export interface DbLayoutResult {
  groups: DbGroupLayout[]
  tables: Record<string, DbTableLayout>
  edges: DbEdgeAnchor[]
}

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value))

export function columnChips(col: DbColumn): string[] {
  const chips: string[] = []
  if (col.is_pk) chips.push('PK')
  if (col.is_fk) chips.push('FK')
  if (col.is_unique && !col.is_pk) chips.push('UQ')
  if (!col.is_nullable && !col.is_pk) chips.push('NN')
  if (col.enum) chips.push('ENUM')
  return chips
}

/** Chọn danh sách cột hiển thị (ưu tiên PK/FK khi bảng > 8 cột đang thu gọn để FK neo đúng hàng). */
export function selectVisibleColumns(columns: DbColumn[], expanded: boolean): { visible: DbColumn[]; hiddenCount: number } {
  const sorted = [...columns].sort((a, b) => a.order - b.order)
  if (expanded || sorted.length <= DB_COLLAPSE_THRESHOLD) {
    return { visible: sorted, hiddenCount: 0 }
  }
  const keyCols = sorted.filter((c) => c.is_pk || c.is_fk)
  const restCols = sorted.filter((c) => !c.is_pk && !c.is_fk)
  const visible = [...keyCols, ...restCols].slice(0, DB_COLLAPSE_THRESHOLD)
  return { visible, hiddenCount: sorted.length - visible.length }
}

/** Đo kích thước động chính xác của thẻ bảng trước khi đưa vào ELK. */
export function measureTableBox(table: DbTable, expanded: boolean): MeasuredTableBox {
  const { visible, hiddenCount } = selectVisibleColumns(table.columns, expanded)
  const canCollapse = table.columns.length > DB_COLLAPSE_THRESHOLD
  const showMoreRow = canCollapse
  const visibleIndexes = table.indexes.slice(0, DB_MAX_INDEXES_SHOWN)
  const hiddenIndexCount = Math.max(0, table.indexes.length - visibleIndexes.length)

  const badgeText = table.kind === 'table' ? '' : table.kind.toUpperCase()
  let maxWidth = table.full_name.length * 7.4 + badgeText.length * 6.2 + 44
  for (const col of visible) {
    const chips = columnChips(col)
    const chipsW = chips.length * 24 + Math.max(0, chips.length - 1) * 4
    const rowW = col.name.length * 7.2 + chipsW + col.data_type.length * 6.0 + 44
    if (rowW > maxWidth) maxWidth = rowW
  }
  for (const idx of visibleIndexes) {
    const idxW = idx.name.length * 6.0 + 32
    if (idxW > maxWidth) maxWidth = idxW
  }
  const width = Math.round(clamp(maxWidth, DB_MIN_TABLE_W, DB_MAX_TABLE_W))

  const columnRowY: Record<string, number> = {}
  visible.forEach((col, index) => {
    columnRowY[col.id] = DB_HEADER_H + index * DB_ROW_H + DB_ROW_H / 2
  })

  const rowsCount = Math.max(1, visible.length)
  const bodyH = rowsCount * DB_ROW_H + (showMoreRow ? DB_MORE_ROW_H : 0)
  const indexH =
    visibleIndexes.length > 0
      ? 1 + DB_INDEX_HEADER_H + (visibleIndexes.length + (hiddenIndexCount > 0 ? 1 : 0)) * DB_INDEX_ROW_H + DB_INDEX_BOTTOM_PAD
      : 0

  return {
    tableId: table.id,
    width,
    height: DB_HEADER_H + bodyH + indexH,
    visibleColumns: visible,
    hiddenColumnCount: hiddenCount,
    canCollapse,
    visibleIndexes,
    hiddenIndexCount,
    columnRowY
  }
}

/** Quyết định những schema nào cần bọc khung nhóm (`group:<schema>`). */
export function groupedSchemasOf(tables: DbTable[]): Set<string> {
  const unique = [...new Set(tables.map((t) => t.schema || 'public'))]
  if (unique.length >= 2) return new Set(unique)
  if (unique.length === 1 && !DEFAULT_SCHEMAS.has(unique[0].toLowerCase())) {
    return new Set(unique)
  }
  return new Set()
}

/** Dựng đồ thị phân cấp đầu vào cho ELK (`INCLUDE_CHILDREN` + padding khung nhóm schema). */
export function buildDbElkGraph(
  tables: DbTable[],
  relations: DbRelation[],
  boxes: Record<string, MeasuredTableBox>
): { elkGraph: ElkNode; groupedSchemas: Set<string> } {
  const groupedSchemas = groupedSchemasOf(tables)
  const tableIds = new Set(tables.map((t) => t.id))

  const bySchema = new Map<string, DbTable[]>()
  const ungrouped: DbTable[] = []
  for (const table of tables) {
    const schema = table.schema || 'public'
    if (groupedSchemas.has(schema)) {
      const list = bySchema.get(schema) ?? []
      list.push(table)
      bySchema.set(schema, list)
    } else {
      ungrouped.push(table)
    }
  }

  const children: ElkNode[] = []
  for (const [schema, list] of [...bySchema.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    children.push({
      id: `group:${schema}`,
      layoutOptions: {
        'elk.padding': '[top=40,left=24,bottom=24,right=24]',
        'elk.spacing.nodeNode': '40',
        'elk.layered.spacing.nodeNodeBetweenLayers': '96'
      },
      children: list.map((t) => ({
        id: t.id,
        width: boxes[t.id].width,
        height: boxes[t.id].height
      }))
    })
  }
  for (const table of ungrouped) {
    children.push({
      id: table.id,
      width: boxes[table.id].width,
      height: boxes[table.id].height
    })
  }

  const edges = relations
    .filter((rel) => tableIds.has(rel.source_table_id) && tableIds.has(rel.target_table_id) && rel.source_table_id !== rel.target_table_id)
    .map((rel) => ({
      id: rel.id,
      sources: [rel.source_table_id],
      targets: [rel.target_table_id]
    }))

  const elkGraph: ElkNode = {
    id: 'db-root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.spacing.nodeNode': '48',
      'elk.layered.spacing.nodeNodeBetweenLayers': '116',
      'elk.spacing.edgeNode': '28',
      'elk.spacing.edgeEdge': '18',
      'elk.layered.spacing.edgeNodeBetweenLayers': '28',
      'elk.layered.spacing.edgeEdgeBetweenLayers': '18',
      'elk.padding': '[top=24,left=24,bottom=24,right=24]'
    },
    children,
    edges
  }
  return { elkGraph, groupedSchemas }
}

/** Tính phía neo trái/phải, handle ID theo từng cột và độ lệch ±8px khi nhiều FK neo vào cùng một cột. */
export function computeDbEdgeAnchors(
  relations: DbRelation[],
  tableLayouts: Record<string, DbTableLayout>
): DbEdgeAnchor[] {
  const valid = relations.filter((rel) => tableLayouts[rel.source_table_id] && tableLayouts[rel.target_table_id])

  type Draft = {
    relation: DbRelation
    sourceSide: 'left' | 'right'
    targetSide: 'left' | 'right'
    sourceHandle: string
    targetHandle: string
    sourceAbsY: number
    targetAbsY: number
    selfLoop: boolean
    pairKey: string
  }

  const drafts: Draft[] = valid.map((rel) => {
    const src = tableLayouts[rel.source_table_id]
    const tgt = tableLayouts[rel.target_table_id]
    const selfLoop = rel.source_table_id === rel.target_table_id

    let sourceSide: 'left' | 'right' = 'right'
    let targetSide: 'left' | 'right' = 'left'
    if (selfLoop) {
      sourceSide = 'right'
      targetSide = 'right'
    } else if (src.absX + src.box.width + 24 <= tgt.absX) {
      sourceSide = 'right'
      targetSide = 'left'
    } else if (tgt.absX + tgt.box.width + 24 <= src.absX) {
      sourceSide = 'left'
      targetSide = 'right'
    } else {
      // Hai bảng xếp dọc gần thẳng cột (như order_items dưới orders): nối cùng mép phải để không cắt ngang thân bảng.
      sourceSide = 'right'
      targetSide = 'right'
    }

    const srcColY = src.box.columnRowY[rel.source_column_id]
    const tgtColY = tgt.box.columnRowY[rel.target_column_id]
    const sourceHandle = srcColY !== undefined ? `src:${rel.source_column_id}:${sourceSide}` : `src:header:${sourceSide}`
    const targetHandle = tgtColY !== undefined ? `tgt:${rel.target_column_id}:${targetSide}` : `tgt:header:${targetSide}`

    const [a, b] = [rel.source_table_id, rel.target_table_id].sort()
    return {
      relation: rel,
      sourceSide,
      targetSide,
      sourceHandle,
      targetHandle,
      sourceAbsY: src.absY + (srcColY ?? DB_HEADER_H / 2),
      targetAbsY: tgt.absY + (tgtColY ?? DB_HEADER_H / 2),
      selfLoop,
      pairKey: `${a}|${b}|${sourceSide}|${targetSide}`
    }
  })

  // Tính ±8px offset khi >= 2 FK neo vào cùng một cột trên cùng một cạnh bảng.
  const sourceAnchorGroups = new Map<string, number[]>()
  const targetAnchorGroups = new Map<string, number[]>()
  const pairGroups = new Map<string, number[]>()

  drafts.forEach((d, idx) => {
    const srcKey = `${d.relation.source_table_id}|${d.sourceHandle}`
    const tgtKey = `${d.relation.target_table_id}|${d.targetHandle}`
    const sList = sourceAnchorGroups.get(srcKey) ?? []
    sList.push(idx)
    sourceAnchorGroups.set(srcKey, sList)

    const tList = targetAnchorGroups.get(tgtKey) ?? []
    tList.push(idx)
    targetAnchorGroups.set(tgtKey, tList)

    const pList = pairGroups.get(d.pairKey) ?? []
    pList.push(idx)
    pairGroups.set(d.pairKey, pList)
  })

  const sourceOffsets = new Array<number>(drafts.length).fill(0)
  const targetOffsets = new Array<number>(drafts.length).fill(0)
  const laneIndices = new Array<number>(drafts.length).fill(0)

  const assignOffsets = (groups: Map<string, number[]>, targetArr: number[], sortY: (idx: number) => number) => {
    for (const indices of groups.values()) {
      if (indices.length <= 1) continue
      const ordered = [...indices].sort((a, b) => sortY(a) - sortY(b))
      const step = ordered.length === 2 ? 16 : 16 / (ordered.length - 1)
      ordered.forEach((idx, pos) => {
        targetArr[idx] = Math.round(-8 + pos * step)
      })
    }
  }

  assignOffsets(sourceAnchorGroups, sourceOffsets, (idx) => drafts[idx].targetAbsY)
  assignOffsets(targetAnchorGroups, targetOffsets, (idx) => drafts[idx].sourceAbsY)

  for (const indices of pairGroups.values()) {
    indices.forEach((idx, pos) => {
      laneIndices[idx] = pos
    })
  }

  return drafts.map((d, idx) => ({
    relation: d.relation,
    sourceSide: d.sourceSide,
    targetSide: d.targetSide,
    sourceHandle: d.sourceHandle,
    targetHandle: d.targetHandle,
    sourceOffsetY: sourceOffsets[idx],
    targetOffsetY: targetOffsets[idx],
    laneIndex: laneIndices[idx],
    selfLoop: d.selfLoop
  }))
}

/** Chạy bố cục ELK phân cấp cho toàn bộ lược đồ Database đang hiển thị. */
export async function layoutDbSchema(
  tables: DbTable[],
  relations: DbRelation[],
  expandedTables: ReadonlySet<string>,
  runner: ElkLayoutRunner = runElkLayout
): Promise<DbLayoutResult> {
  if (tables.length === 0) return { groups: [], tables: {}, edges: [] }

  const boxes: Record<string, MeasuredTableBox> = {}
  for (const table of tables) {
    boxes[table.id] = measureTableBox(table, expandedTables.has(table.id))
  }

  const { elkGraph } = buildDbElkGraph(tables, relations, boxes)
  const out = await runner(elkGraph)

  const groups: DbGroupLayout[] = []
  const tableLayouts: Record<string, DbTableLayout> = {}

  for (const node of out.children ?? []) {
    if (node.id.startsWith('group:')) {
      const schema = node.id.slice('group:'.length)
      const gx = node.x ?? 0
      const gy = node.y ?? 0
      const gw = node.width ?? 300
      const gh = node.height ?? 180
      const children = node.children ?? []
      groups.push({
        id: node.id,
        schema,
        x: gx,
        y: gy,
        width: gw,
        height: gh,
        tableCount: children.length
      })
      for (const child of children) {
        const box = boxes[child.id]
        if (!box) continue
        const cx = child.x ?? 24
        const cy = child.y ?? 40
        tableLayouts[child.id] = {
          id: child.id,
          parentId: node.id,
          x: cx,
          y: cy,
          absX: gx + cx,
          absY: gy + cy,
          box
        }
      }
    } else {
      const box = boxes[node.id]
      if (!box) continue
      const tx = node.x ?? 0
      const ty = node.y ?? 0
      tableLayouts[node.id] = {
        id: node.id,
        x: tx,
        y: ty,
        absX: tx,
        absY: ty,
        box
      }
    }
  }

  const edges = computeDbEdgeAnchors(relations, tableLayouts)
  return { groups, tables: tableLayouts, edges }
}

/**
 * Chuyển kết quả bố cục ELK sang mảng `nodes` và `edges` của React Flow.
 * Đảm bảo bất biến Subflow: MỌI node nhóm (`zIndex: 0`) luôn đứng TRƯỚC mọi node bảng con (`zIndex: 10`).
 */
export function buildDbFlowElements(params: {
  tables: DbTable[]
  layout: DbLayoutResult
  expandedTables: ReadonlySet<string>
  selectedTableId: string | null
  selectedRelationId: string | null
  /** Bảng đang được rê chuột lên: tạm thời lấy nó làm tâm tô sáng thay cho bảng đang chọn. */
  hoveredTableId?: string | null
  activeSchemaFilter: string | null
  diagnosticsByTable: ReadonlyMap<string, { count: number; severity: 'error' | 'warning' | 'info' }>
  onToggleExpand: (tableId: string) => void
  onSelectSchema: (schema: string) => void
}): { nodes: Node[]; edges: Edge[] } {
  const {
    tables,
    layout,
    expandedTables,
    selectedTableId,
    selectedRelationId,
    hoveredTableId = null,
    activeSchemaFilter,
    diagnosticsByTable,
    onToggleExpand,
    onSelectSchema
  } = params
  const focusId = hoveredTableId ?? selectedTableId

  // Tập bảng liên kết trực tiếp với bảng/cạnh đang chọn để làm nổi bật quan hệ.
  const focusedTables = new Set<string>()
  if (focusId) {
    focusedTables.add(focusId)
    for (const edge of layout.edges) {
      if (edge.relation.source_table_id === focusId) focusedTables.add(edge.relation.target_table_id)
      if (edge.relation.target_table_id === focusId) focusedTables.add(edge.relation.source_table_id)
    }
  } else if (selectedRelationId) {
    const activeRel = layout.edges.find((e) => e.relation.id === selectedRelationId)
    if (activeRel) {
      focusedTables.add(activeRel.relation.source_table_id)
      focusedTables.add(activeRel.relation.target_table_id)
    }
  }
  const hasFocus = focusedTables.size > 0

  const groupNodes: Node<DbSchemaGroupData>[] = layout.groups.map((group) => ({
    id: group.id,
    type: 'dbGroup',
    position: { x: group.x, y: group.y },
    style: { width: group.width, height: group.height },
    initialWidth: group.width,
    initialHeight: group.height,
    zIndex: 0,
    selectable: false,
    draggable: false,
    data: {
      schema: group.schema,
      tableCount: group.tableCount,
      activeFilter: activeSchemaFilter === group.schema,
      onSelectSchema
    }
  }))

  const tableNodes: Node<DbTableNodeData>[] = tables
    .filter((t) => Boolean(layout.tables[t.id]))
    .map((table) => {
      const placed = layout.tables[table.id]
      const diag = diagnosticsByTable.get(table.id)
      const isSelected = table.id === selectedTableId
      const isDimmed = hasFocus && !focusedTables.has(table.id)
      return {
        id: table.id,
        type: 'dbTable',
        parentId: placed.parentId,
        position: { x: placed.x, y: placed.y },
        initialWidth: placed.box.width,
        initialHeight: placed.box.height,
        zIndex: 10,
        selected: isSelected,
        data: {
          table,
          box: placed.box,
          expanded: expandedTables.has(table.id),
          selected: isSelected,
          dimmed: isDimmed,
          diagnosticCount: diag?.count ?? 0,
          diagnosticSeverity: diag?.severity ?? null,
          onToggleExpand
        }
      }
    })

  const edges: Edge<DbFkEdgeData>[] = layout.edges.map((anchor) => {
    const rel = anchor.relation
    const isCascade = rel.on_delete === 'CASCADE'
    const isSelected = rel.id === selectedRelationId
    const touchesFocus =
      !hasFocus ||
      (hoveredTableId === null && rel.id === selectedRelationId) ||
      (focusId !== null && (rel.source_table_id === focusId || rel.target_table_id === focusId))
    return {
      id: rel.id,
      type: 'dbFk',
      source: rel.source_table_id,
      target: rel.target_table_id,
      sourceHandle: anchor.sourceHandle,
      targetHandle: anchor.targetHandle,
      zIndex: isCascade || isSelected ? 15 : 5,
      selected: isSelected,
      data: {
        relation: rel,
        onDelete: rel.on_delete,
        sourceOffsetY: anchor.sourceOffsetY,
        targetOffsetY: anchor.targetOffsetY,
        laneIndex: anchor.laneIndex,
        selfLoop: anchor.selfLoop,
        dimmed: hasFocus && !touchesFocus
      }
    }
  })

  // Parent group nodes ALWAYS precede child table nodes.
  return { nodes: [...groupNodes, ...tableNodes], edges }
}

export const sideToPosition = (side: 'left' | 'right'): Position => (side === 'left' ? Position.Left : Position.Right)
