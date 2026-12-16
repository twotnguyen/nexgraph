import type {
  DbConceptualEntity,
  DbConceptualModel,
  DbConceptualRelationship
} from '@nexgraph/contracts/db-types'

/** Giới hạn chế độ khám phá (kế hoạch mục 3.4): vượt thì chỉ vẽ tập con để không treo giao diện. */
export const CONCEPTUAL_ENTITY_CAP = 150

export interface ConceptualViewOptions {
  schemaFilter: string | null
  query: string
  selectedId: string | null
  cap?: number
}

export interface ConceptualView {
  entities: DbConceptualEntity[]
  relationships: DbConceptualRelationship[]
  /** Số thực thể thoả bộ lọc trước khi áp giới hạn. */
  total: number
  /** Số thực thể bị ẩn vì vượt giới hạn. */
  hidden: number
}

const AUDIT_ATTRIBUTE = /^(created|updated|deleted|modified)_?(at|by|on|date|time|user)(_?id)?$|^is_?deleted$/i

/** Cột ghi vết (ai tạo, sửa lúc nào, đã xoá mềm chưa): đúng về kỹ thuật nhưng không thuộc mô hình khái niệm. */
export function isAuditAttribute(name: string): boolean {
  return AUDIT_ATTRIBUTE.test(name)
}

export function withoutAuditAttributes(entities: readonly DbConceptualEntity[]): DbConceptualEntity[] {
  return entities.map((entity) => ({ ...entity, attributes: entity.attributes.filter((name) => !isAuditAttribute(name)) }))
}

function matchesQuery(entity: DbConceptualEntity, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  return (
    entity.full_name.toLowerCase().includes(q) ||
    entity.label.toLowerCase().includes(q) ||
    entity.key.some((name) => name.toLowerCase().includes(q)) ||
    entity.attributes.some((name) => name.toLowerCase().includes(q))
  )
}

function adjacencyOf(
  entities: readonly DbConceptualEntity[],
  relationships: readonly DbConceptualRelationship[]
): Map<string, Set<string>> {
  const adjacency = new Map<string, Set<string>>(entities.map((e) => [e.id, new Set<string>()]))
  for (const rel of relationships) {
    if (rel.from === rel.to) continue
    adjacency.get(rel.from)?.add(rel.to)
    adjacency.get(rel.to)?.add(rel.from)
  }
  return adjacency
}

/**
 * Chọn tối đa `cap` thực thể: có thực thể đang chọn thì lấy lân cận của nó theo chiều rộng (xem một vùng liền mạch),
 * phần còn thiếu và trường hợp chưa chọn thì lấy theo số quan hệ giảm dần (bảng "trung tâm" trước).
 */
function capEntities(
  entities: readonly DbConceptualEntity[],
  relationships: readonly DbConceptualRelationship[],
  selectedId: string | null,
  cap: number
): DbConceptualEntity[] {
  if (entities.length <= cap) return [...entities]
  const adjacency = adjacencyOf(entities, relationships)
  const chosen = new Set<string>()
  if (selectedId && adjacency.has(selectedId)) {
    const queue = [selectedId]
    chosen.add(selectedId)
    for (let head = 0; head < queue.length && chosen.size < cap; head += 1) {
      for (const next of adjacency.get(queue[head]) ?? []) {
        if (chosen.size >= cap) break
        if (!chosen.has(next)) {
          chosen.add(next)
          queue.push(next)
        }
      }
    }
  }
  if (chosen.size < cap) {
    const ranked = [...entities]
      .filter((e) => !chosen.has(e.id))
      .sort((a, b) => (adjacency.get(b.id)?.size ?? 0) - (adjacency.get(a.id)?.size ?? 0) || a.label.localeCompare(b.label))
    for (const entity of ranked) {
      if (chosen.size >= cap) break
      chosen.add(entity.id)
    }
  }
  return entities.filter((e) => chosen.has(e.id))
}

/** Áp lọc schema + từ khoá của thanh công cụ, rồi giới hạn số thực thể; quan hệ chỉ giữ khi cả hai đầu còn hiện. */
export function filterConceptualModel(model: DbConceptualModel, options: ConceptualViewOptions): ConceptualView {
  const cap = options.cap ?? CONCEPTUAL_ENTITY_CAP
  const matched = model.entities.filter(
    (e) => (!options.schemaFilter || e.schema === options.schemaFilter) && matchesQuery(e, options.query)
  )
  const matchedIds = new Set(matched.map((e) => e.id))
  const inScope = model.relationships.filter((r) => matchedIds.has(r.from) && matchedIds.has(r.to))
  const shown = capEntities(matched, inScope, options.selectedId, cap)
  const shownIds = new Set(shown.map((e) => e.id))
  return {
    entities: shown,
    relationships: inScope.filter((r) => shownIds.has(r.from) && shownIds.has(r.to)),
    total: matched.length,
    hidden: matched.length - shown.length
  }
}
