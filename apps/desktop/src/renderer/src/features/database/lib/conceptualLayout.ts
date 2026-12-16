import type { ElkNode } from 'elkjs/lib/elk-api'
import type { Edge, Node } from '@xyflow/react'
import type { DbConceptualEntity, DbConceptualRelationship } from '@nexgraph/contracts/db-types'
import { runElkLayout, type ElkLayoutRunner } from '../../../shared/lib/elkWorker'

/** Kích thước thực thể trên canvas; hằng số riêng để bố cục ELK và React Flow dùng cùng một số. */
export const CONCEPT_NODE_W = 232
export const CONCEPT_HEADER_H = 30
export const CONCEPT_ROW_H = 22
export const CONCEPT_MORE_H = 22
export const CONCEPT_PAD_B = 6
/** Tối đa số dòng thuộc tính (gồm khoá) trên một thực thể; phần còn lại gộp thành "+ N thuộc tính nữa". */
export const CONCEPT_MAX_ROWS = 6

export interface ConceptualRow {
  name: string
  isKey: boolean
}

export interface MeasuredEntity {
  rows: ConceptualRow[]
  hiddenCount: number
  width: number
  height: number
}

export interface ConceptualEntityData extends Record<string, unknown> {
  entity: DbConceptualEntity
  rows: ConceptualRow[]
  hiddenCount: number
  selected: boolean
}

export interface ConceptualEdgeData extends Record<string, unknown> {
  relationship: DbConceptualRelationship
  selfLoop: boolean
  highlighted: boolean
  /** Tên hiển thị hai đầu, để đọc được nghĩa của đường nối (tooltip, trình đọc màn hình). */
  fromLabel: string
  toLabel: string
  /** Ký pháp vẽ bản số: `erd` (1..1, 0..1, 0..*) hoặc `uml` (1, 0..1, *). Mặc định `erd`. */
  notation?: 'erd' | 'uml'
  /** Nhãn giữa đường; không có thì dùng tên cột khoá ngoại. */
  label?: string
  /** Có giá trị: nhãn bấm được để sửa. */
  onEditLabel?: () => void
}

/** Phần trang trí dây của ERD khái niệm: nhãn và thao tác sửa nhãn. UML không dùng. */
export interface ConceptualEdgeDecor {
  labelOf: (rel: DbConceptualRelationship) => string
  onEditLabel: (rel: DbConceptualRelationship) => void
}

/** Chiều của hộp thực thể trên canvas; ERD khái niệm và UML class đo khác nhau nhưng bố cục ELK dùng chung. */
export interface EntitySize {
  width: number
  height: number
}

export interface ConceptualBox {
  x: number
  y: number
  width: number
  height: number
}

export function measureEntity(entity: DbConceptualEntity): MeasuredEntity {
  const all: ConceptualRow[] = [
    ...entity.key.map((name) => ({ name, isKey: true })),
    ...entity.attributes.map((name) => ({ name, isKey: false }))
  ]
  const rows = all.slice(0, CONCEPT_MAX_ROWS)
  const hiddenCount = all.length - rows.length
  const height =
    CONCEPT_HEADER_H + Math.max(rows.length, 1) * CONCEPT_ROW_H + (hiddenCount > 0 ? CONCEPT_MORE_H : 0) + CONCEPT_PAD_B
  return { rows, hiddenCount, width: CONCEPT_NODE_W, height }
}

export function buildConceptualElkGraph(
  entities: readonly DbConceptualEntity[],
  relationships: readonly DbConceptualRelationship[],
  sizes: ReadonlyMap<string, EntitySize>
): ElkNode {
  const ids = new Set(entities.map((e) => e.id))
  return {
    id: 'concept-root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.spacing.nodeNode': '56',
      'elk.layered.spacing.nodeNodeBetweenLayers': '132',
      'elk.spacing.edgeNode': '32',
      'elk.spacing.edgeEdge': '20',
      'elk.padding': '[top=24,left=24,bottom=24,right=24]'
    },
    children: entities.map((e) => ({ id: e.id, width: sizes.get(e.id)?.width ?? CONCEPT_NODE_W, height: sizes.get(e.id)?.height ?? 120 })),
    edges: relationships
      .filter((r) => r.from !== r.to && ids.has(r.from) && ids.has(r.to))
      .map((r) => ({ id: r.id, sources: [r.from], targets: [r.to] }))
  }
}

/** Tính vị trí từng thực thể bằng ELK `layered`; `runner` thay được trong test để không cần Web Worker. */
export async function layoutConceptual(
  entities: readonly DbConceptualEntity[],
  relationships: readonly DbConceptualRelationship[],
  runner: ElkLayoutRunner = runElkLayout
): Promise<Record<string, ConceptualBox>> {
  return layoutEntities(entities, relationships, new Map(entities.map((e) => [e.id, measureEntity(e)])), runner)
}

/** Bố cục ELK `layered` cho thực thể đã biết kích thước; ERD khái niệm và UML class cùng dùng. */
export async function layoutEntities(
  entities: readonly DbConceptualEntity[],
  relationships: readonly DbConceptualRelationship[],
  sizes: ReadonlyMap<string, EntitySize>,
  runner: ElkLayoutRunner = runElkLayout
): Promise<Record<string, ConceptualBox>> {
  if (entities.length === 0) return {}
  const out = await runner(buildConceptualElkGraph(entities, relationships, sizes))
  const boxes: Record<string, ConceptualBox> = {}
  for (const child of out.children ?? []) {
    const size = sizes.get(child.id)
    if (!size) continue
    boxes[child.id] = { x: child.x ?? 0, y: child.y ?? 0, width: size.width, height: size.height }
  }
  return boxes
}

/**
 * Chọn cạnh gắn dây theo vị trí hai thực thể: bên trái nối sang bên phải, ngược lại, còn chồng cột thì cùng bên phải.
 * Handle: `sr`/`sl` là điểm bắt đầu bên phải/trái của bảng con; `tl`/`tr` là điểm kết thúc bên trái/phải của bảng cha.
 */
export function pickHandles(
  from: Pick<ConceptualBox, 'x' | 'width'>,
  to: Pick<ConceptualBox, 'x' | 'width'>,
  selfLoop: boolean
): { sourceHandle: 'sr' | 'sl'; targetHandle: 'tl' | 'tr' } {
  if (selfLoop) return { sourceHandle: 'sr', targetHandle: 'tr' }
  if (from.x + from.width <= to.x) return { sourceHandle: 'sr', targetHandle: 'tl' }
  if (to.x + to.width <= from.x) return { sourceHandle: 'sl', targetHandle: 'tr' }
  return { sourceHandle: 'sr', targetHandle: 'tr' }
}

export function buildConceptualFlow(params: {
  entities: readonly DbConceptualEntity[]
  relationships: readonly DbConceptualRelationship[]
  boxes: Readonly<Record<string, ConceptualBox>>
  selectedId: string | null
  decor?: ConceptualEdgeDecor
}): { nodes: Node[]; edges: Edge[] } {
  const { entities, relationships, boxes, selectedId, decor } = params
  const nodes: Node[] = []
  for (const entity of entities) {
    const box = boxes[entity.id]
    if (!box) continue
    const measured = measureEntity(entity)
    const data: ConceptualEntityData = {
      entity,
      rows: measured.rows,
      hiddenCount: measured.hiddenCount,
      selected: entity.id === selectedId
    }
    nodes.push({
      id: entity.id,
      type: 'conceptualEntity',
      position: { x: box.x, y: box.y },
      width: box.width,
      height: box.height,
      data,
      zIndex: 10
    })
  }
  return { nodes, edges: buildConceptualEdges(entities, relationships, boxes, selectedId, 'erd', decor) }
}

/** Dây quan hệ giữa các thực thể đã có vị trí; bỏ dây có đầu nào chưa được đặt (bị lọc hay vượt giới hạn). */
export function buildConceptualEdges(
  entities: readonly DbConceptualEntity[],
  relationships: readonly DbConceptualRelationship[],
  boxes: Readonly<Record<string, ConceptualBox>>,
  selectedId: string | null,
  notation: 'erd' | 'uml',
  decor?: ConceptualEdgeDecor
): Edge[] {
  const labels = new Map(entities.map((e) => [e.id, e.label]))
  const edges: Edge[] = []
  for (const rel of relationships) {
    const from = boxes[rel.from]
    const to = boxes[rel.to]
    if (!from || !to) continue
    const selfLoop = rel.from === rel.to
    const data: ConceptualEdgeData = {
      relationship: rel,
      selfLoop,
      highlighted: selectedId !== null && (rel.from === selectedId || rel.to === selectedId),
      fromLabel: labels.get(rel.from) ?? rel.from,
      toLabel: labels.get(rel.to) ?? rel.to,
      notation,
      ...(decor ? { label: decor.labelOf(rel), onEditLabel: () => decor.onEditLabel(rel) } : {})
    }
    edges.push({ id: rel.id, type: 'conceptualRel', source: rel.from, target: rel.to, ...pickHandles(from, to, selfLoop), data })
  }
  return edges
}
