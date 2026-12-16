import type { Edge, Node } from '@xyflow/react'
import type { DbConceptualEntity, DbConceptualRelationship, DbEnum, DbTable } from '@nexgraph/contracts/db-types'
import { runElkLayout, type ElkLayoutRunner } from '../../../shared/lib/elkWorker'
import { buildConceptualEdges, layoutEntities, pickHandles, type ConceptualBox } from './conceptualLayout'
import { umlColumnType, type UmlTypeMode } from './umlTypes'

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

export interface UmlEnumData extends Record<string, unknown> {
  name: string
  values: readonly string[]
  hiddenCount: number
}

/** Tối đa số giá trị hiện trên một lớp `«enumeration»`. */
export const UML_MAX_ENUM_VALUES = 12

/** Tên cột → kiểu, tra theo bảng; thiếu bảng (đã lọc mất) hay thiếu cột thì không có kiểu. */
function typeOf(table: DbTable | undefined, name: string, mode: UmlTypeMode): string {
  return umlColumnType(table?.columns.find((col) => col.name === name), mode)
}

export interface UmlEnumUse {
  id: string
  name: string
  values: readonly string[]
  /** Id các lớp có cột dùng enum này. */
  users: string[]
}

/** Các enum mà lớp đang hiện dùng tới; enum không lớp nào dùng thì không vẽ. */
export function usedEnums(
  entities: readonly DbConceptualEntity[],
  tablesById: ReadonlyMap<string, DbTable>,
  enums: readonly DbEnum[]
): UmlEnumUse[] {
  const byName = new Map<string, DbEnum>()
  for (const item of enums) if (!byName.has(item.name.toLowerCase())) byName.set(item.name.toLowerCase(), item)
  const out = new Map<string, UmlEnumUse>()
  for (const entity of entities) {
    for (const column of tablesById.get(entity.id)?.columns ?? []) {
      const found = column.enum ? byName.get(column.enum.toLowerCase()) : undefined
      if (!found) continue
      const id = `enum:${found.name.toLowerCase()}`
      const use = out.get(id) ?? { id, name: found.name, values: found.values, users: [] }
      if (!use.users.includes(entity.id)) use.users.push(entity.id)
      out.set(id, use)
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function measureEnum(use: UmlEnumUse): { width: number; height: number } {
  const shown = Math.min(use.values.length, UML_MAX_ENUM_VALUES)
  const more = use.values.length > UML_MAX_ENUM_VALUES ? UML_MORE_H : 0
  return { width: UML_NODE_W, height: UML_HEADER_H + Math.max(shown, 1) * UML_ROW_H + more + UML_PAD_B }
}

export function measureUmlClass(
  entity: DbConceptualEntity,
  tablesById: ReadonlyMap<string, DbTable>,
  mode: UmlTypeMode = 'sql'
): MeasuredUmlClass {
  const table = tablesById.get(entity.id)
  const all: UmlRow[] = [
    ...entity.key.map((name) => ({ name, type: typeOf(table, name, mode), isKey: true })),
    ...entity.attributes.map((name) => ({ name, type: typeOf(table, name, mode), isKey: false }))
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
  enums: readonly DbEnum[] = [],
  runner: ElkLayoutRunner = runElkLayout
): Promise<Record<string, ConceptualBox>> {
  const sizes = new Map<string, { width: number; height: number }>(entities.map((e) => [e.id, measureUmlClass(e, tablesById)]))
  // Lớp enumeration đi vào bố cục như một thực thể nữa, có dây giả từ từng lớp dùng nó để ELK đặt nó cạnh các lớp đó.
  const uses = usedEnums(entities, tablesById, enums)
  const nodes: DbConceptualEntity[] = [...entities]
  const links: DbConceptualRelationship[] = [...relationships]
  for (const use of uses) {
    sizes.set(use.id, measureEnum(use))
    nodes.push({ id: use.id, label: use.name, schema: '', full_name: use.name, kind: 'table', key: [], attributes: [] })
    for (const user of use.users) {
      links.push({ id: `${user}->${use.id}`, from: user, to: use.id, from_card: '0..*', to_card: '1..1', kind: 'one_to_many', via: '', junction: null, on_delete: null, self_reference: false, inferred: false })
    }
  }
  return layoutEntities(nodes, links, sizes, runner)
}

export function buildUmlFlow(params: {
  entities: readonly DbConceptualEntity[]
  relationships: readonly DbConceptualRelationship[]
  boxes: Readonly<Record<string, ConceptualBox>>
  selectedId: string | null
  tablesById: ReadonlyMap<string, DbTable>
  enums?: readonly DbEnum[]
  typeMode?: UmlTypeMode
}): { nodes: Node[]; edges: Edge[] } {
  const { entities, relationships, boxes, selectedId, tablesById, enums = [], typeMode = 'sql' } = params
  const nodes: Node[] = []
  for (const entity of entities) {
    const box = boxes[entity.id]
    if (!box) continue
    const measured = measureUmlClass(entity, tablesById, typeMode)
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
  const edges = buildConceptualEdges(entities, relationships, boxes, selectedId, 'uml')
  for (const use of usedEnums(entities, tablesById, enums)) {
    const box = boxes[use.id]
    if (!box) continue
    const data: UmlEnumData = {
      name: use.name,
      values: use.values.slice(0, UML_MAX_ENUM_VALUES),
      hiddenCount: Math.max(0, use.values.length - UML_MAX_ENUM_VALUES)
    }
    nodes.push({ id: use.id, type: 'umlEnum', position: { x: box.x, y: box.y }, width: box.width, height: box.height, data, zIndex: 10, selectable: false })
    for (const user of use.users) {
      const from = boxes[user]
      if (!from) continue
      edges.push({ id: `${user}->${use.id}`, type: 'smoothstep', className: 'db-uml-enum-edge', source: user, target: use.id, ...pickHandles(from, box, false), selectable: false, focusable: false })
    }
  }
  return { nodes, edges }
}
