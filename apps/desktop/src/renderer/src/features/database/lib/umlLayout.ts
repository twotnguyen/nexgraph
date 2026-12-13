import type { Edge, Node } from '@xyflow/react'
import type { DbConceptualEntity, DbConceptualRelationship, DbTable } from '@nexgraph/contracts/db-types'
import { runElkLayout, type ElkLayoutRunner } from '../../../shared/lib/elkWorker'
import { buildConceptualEdges, layoutEntities, type ConceptualBox } from './conceptualLayout'

/**
 * UML class từ mô hình ORM/CSDL. Mỗi bảng là một lớp: tên lớp là tên bảng, thuộc tính là cột (`+ tên : kiểu`),
 * khoá chính ghi `{PK}`. Khoá ngoại không lặp thành thuộc tính vì đã là đường kết hợp (association) giữa hai lớp.
 * Không có ngăn phương thức: lược đồ CSDL không lưu hành vi nên không bịa ra.
 */
export const UML_NODE_W = 256
/** Một dòng tiền kiểu `«table»` (nhỏ) và một dòng tên lớp. */
export const UML_HEADER_H = 44
export const UML_ROW_H = 22
export const UML_MORE_H = 22
export const UML_PAD_B = 6
/** Tối đa số thuộc tính hiện trên một lớp; phần còn lại gộp thành "+ N thuộc tính nữa". */
export const UML_MAX_ROWS = 8

export interface UmlRow {
  name: string
  /** Kiểu dữ liệu của cột; rỗng khi engine chưa biết (`unknown`) để không in `: unknown` gây hiểu nhầm. */
  type: string
  isKey: boolean
}

export interface MeasuredUmlClass {
  rows: UmlRow[]
  hiddenCount: number
  width: number
  height: number
}

export interface UmlClassData extends Record<string, unknown> {
  entity: DbConceptualEntity
  rows: UmlRow[]
  hiddenCount: number
  selected: boolean
}

/** Tên cột → kiểu, tra theo bảng; thiếu bảng (đã lọc mất) hay thiếu cột thì không có kiểu. */
function typeOf(table: DbTable | undefined, name: string): string {
  const raw = table?.columns.find((col) => col.name === name)?.data_type.trim() ?? ''
  return raw.toLowerCase() === 'unknown' ? '' : raw
}

export function measureUmlClass(entity: DbConceptualEntity, tablesById: ReadonlyMap<string, DbTable>): MeasuredUmlClass {
  const table = tablesById.get(entity.id)
  const all: UmlRow[] = [
    ...entity.key.map((name) => ({ name, type: typeOf(table, name), isKey: true })),
    ...entity.attributes.map((name) => ({ name, type: typeOf(table, name), isKey: false }))
  ]
  const rows = all.slice(0, UML_MAX_ROWS)
  const hiddenCount = all.length - rows.length
  const height = UML_HEADER_H + Math.max(rows.length, 1) * UML_ROW_H + (hiddenCount > 0 ? UML_MORE_H : 0) + UML_PAD_B
  return { rows, hiddenCount, width: UML_NODE_W, height }
}

/** Bản số theo ký pháp UML: `0..*` viết gọn thành `*`, còn lại giữ nguyên (`1..1` thành `1`). */
export function umlMultiplicity(card: string): string {
  if (card === '1..1') return '1'
  if (card === '0..*') return '*'
  return card
}

export async function layoutUml(
  entities: readonly DbConceptualEntity[],
  relationships: readonly DbConceptualRelationship[],
  tablesById: ReadonlyMap<string, DbTable>,
  runner: ElkLayoutRunner = runElkLayout
): Promise<Record<string, ConceptualBox>> {
  const sizes = new Map(entities.map((e) => [e.id, measureUmlClass(e, tablesById)]))
  return layoutEntities(entities, relationships, sizes, runner)
}

export function buildUmlFlow(params: {
  entities: readonly DbConceptualEntity[]
  relationships: readonly DbConceptualRelationship[]
  boxes: Readonly<Record<string, ConceptualBox>>
  selectedId: string | null
  tablesById: ReadonlyMap<string, DbTable>
}): { nodes: Node[]; edges: Edge[] } {
  const { entities, relationships, boxes, selectedId, tablesById } = params
  const nodes: Node[] = []
  for (const entity of entities) {
    const box = boxes[entity.id]
    if (!box) continue
    const measured = measureUmlClass(entity, tablesById)
    const data: UmlClassData = {
      entity,
      rows: measured.rows,
      hiddenCount: measured.hiddenCount,
      selected: entity.id === selectedId
    }
    nodes.push({
      id: entity.id,
      type: 'umlClass',
      position: { x: box.x, y: box.y },
      width: box.width,
      height: box.height,
      data,
      zIndex: 10
    })
  }
  return { nodes, edges: buildConceptualEdges(entities, relationships, boxes, selectedId, 'uml') }
}
