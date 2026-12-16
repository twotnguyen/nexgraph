/**
 * Ký hiệu Chen cho ERD khái niệm: thực thể là hình chữ nhật, mỗi quan hệ là một hình thoi nằm giữa hai thực thể,
 * bản số viết bằng chữ (1, N, M) trên hai nhánh nối vào hình thoi.
 */
import type { Edge, Node } from '@xyflow/react'
import type { DbConceptualEntity, DbConceptualRelationship } from '@nexgraph/contracts/db-types'
import { runElkLayout, type ElkLayoutRunner } from '../../../shared/lib/elkWorker'
import { layoutEntities, pickHandles, type ConceptualBox, type EntitySize } from './conceptualLayout'

export const CHEN_ENTITY = { width: 200, height: 46 }
export const CHEN_DIAMOND = { width: 172, height: 84 }
/** Quá số thực thể này thì hình thoi và dây chồng chéo, khó đọc: giao diện gợi ý lọc bớt. */
export const CHEN_COMFORT_LIMIT = 12

export interface ChenEntityData extends Record<string, unknown> {
  entity: DbConceptualEntity
  selected: boolean
}

export interface ChenRelationData extends Record<string, unknown> {
  relationship: DbConceptualRelationship
  label: string
  highlighted: boolean
}

export const diamondId = (rel: DbConceptualRelationship): string => `chen:${rel.id}`

/** Bản số kiểu Chen ở hai nhánh: `from` là bảng con, `to` là bảng cha. */
export function chenCardinality(rel: DbConceptualRelationship): { from: string; to: string } {
  if (rel.kind === 'many_to_many') return { from: 'M', to: 'N' }
  if (rel.kind === 'one_to_one') return { from: '1', to: '1' }
  return { from: 'N', to: '1' }
}

export async function layoutChen(
  entities: readonly DbConceptualEntity[],
  relationships: readonly DbConceptualRelationship[],
  runner: ElkLayoutRunner = runElkLayout
): Promise<Record<string, ConceptualBox>> {
  const sizes = new Map<string, EntitySize>(entities.map((e) => [e.id, CHEN_ENTITY]))
  const nodes: DbConceptualEntity[] = [...entities]
  const links: DbConceptualRelationship[] = []
  for (const rel of relationships) {
    const id = diamondId(rel)
    sizes.set(id, CHEN_DIAMOND)
    nodes.push({ id, label: rel.via, schema: '', full_name: rel.via, kind: 'table', key: [], attributes: [] })
    links.push({ ...rel, id: `${id}:from`, from: rel.from, to: id }, { ...rel, id: `${id}:to`, from: id, to: rel.to })
  }
  return layoutEntities(nodes, links, sizes, runner)
}

export function buildChenFlow(params: {
  entities: readonly DbConceptualEntity[]
  relationships: readonly DbConceptualRelationship[]
  boxes: Readonly<Record<string, ConceptualBox>>
  selectedId: string | null
  labelOf: (rel: DbConceptualRelationship) => string
}): { nodes: Node[]; edges: Edge[] } {
  const { entities, relationships, boxes, selectedId, labelOf } = params
  const nodes: Node[] = []
  const edges: Edge[] = []
  for (const entity of entities) {
    const box = boxes[entity.id]
    if (!box) continue
    const data: ChenEntityData = { entity, selected: entity.id === selectedId }
    nodes.push({ id: entity.id, type: 'chenEntity', position: { x: box.x, y: box.y }, width: box.width, height: box.height, data, zIndex: 10 })
  }
  for (const rel of relationships) {
    const id = diamondId(rel)
    const box = boxes[id]
    const from = boxes[rel.from]
    const to = boxes[rel.to]
    if (!box || !from || !to) continue
    const highlighted = selectedId !== null && (rel.from === selectedId || rel.to === selectedId)
    const data: ChenRelationData = { relationship: rel, label: labelOf(rel), highlighted }
    nodes.push({ id, type: 'chenRelation', position: { x: box.x, y: box.y }, width: box.width, height: box.height, data, zIndex: 10, selectable: false })
    const card = chenCardinality(rel)
    const className = `db-chen-edge${rel.inferred ? ' is-inferred' : ''}${highlighted ? ' is-highlighted' : ''}`
    const intoDiamond = pickHandles(from, box, false)
    edges.push({ id: `${id}:from`, type: 'smoothstep', className, source: rel.from, target: id, ...intoDiamond, label: card.from, focusable: false, data: { relationship: rel } })
    // Quan hệ tự tham chiếu: hai nhánh về cùng một thực thể nên nhánh thứ hai đi mép còn lại để không chồng lên nhánh đầu.
    const outOfDiamond = rel.from === rel.to ? ({ sourceHandle: 'sl', targetHandle: 'tl' } as const) : pickHandles(box, to, false)
    edges.push({ id: `${id}:to`, type: 'smoothstep', className, source: id, target: rel.to, ...outOfDiamond, label: card.to, focusable: false, data: { relationship: rel } })
  }
  return { nodes, edges }
}
