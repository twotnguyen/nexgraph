import type { DbConceptualEntity, DbConceptualRelationship, DbTable } from '@nexgraph/contracts/db-types'
import { umlMultiplicity } from './umlLayout'

/**
 * Xuất UML class thành Mermaid `classDiagram`, để dán vào báo cáo hay Markdown mà không phải chụp màn hình.
 *
 * Quy ước khớp với canvas: lớp = bảng với tiền kiểu `<<table>>`, thuộc tính là cột khoá chính rồi cột thường (khoá ngoại không
 * lặp thành thuộc tính vì đã là đường kết hợp), không có phương thức. Khác canvas ở một điểm: bản này in ĐỦ cột, không cắt ở 8
 * dòng, vì giới hạn đó chỉ để sơ đồ trên màn hình còn đọc được.
 *
 * Mermaid kén ký tự trong tên và kiểu, nên mọi định danh được làm sạch (chỉ chữ, số, gạch dưới). Kiểu bị rút gọn theo cùng cách:
 * `NUMERIC(10,2)` thành `NUMERIC_10_2`, `TEXT[]` thành `TEXT_array`. Tên gốc vẫn giữ làm nhãn khi khác định danh.
 */

const NOT_IDENT = /[^A-Za-z0-9_]+/g

function ident(raw: string): string {
  const cleaned = raw.replace(NOT_IDENT, '_').replace(/^_+|_+$/g, '')
  if (cleaned === '') return '_'
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned
}

/** Kiểu cột an toàn cho Mermaid; rỗng khi engine chưa biết kiểu (không in `unknown` gây hiểu nhầm). */
export function mermaidType(raw: string): string {
  const t = raw.trim()
  if (t === '' || t.toLowerCase() === 'unknown') return ''
  const cleaned = t.replace(/\[\]/g, '_array').replace(NOT_IDENT, '_').replace(/^_+|_+$/g, '')
  return cleaned === '' ? '' : cleaned
}

/** Nhãn sau dấu hai chấm của một đường nối: bỏ xuống dòng và dấu hai chấm để không vỡ cú pháp. */
function edgeLabel(raw: string): string {
  return raw.replace(/[\r\n:]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function typeOf(table: DbTable | undefined, name: string): string {
  return mermaidType(table?.columns.find((col) => col.name === name)?.data_type ?? '')
}

/** Mỗi thực thể một định danh duy nhất: dùng tên bảng, trùng thì dùng tên đầy đủ, vẫn trùng thì thêm số thứ tự. */
function assignIds(entities: readonly DbConceptualEntity[]): Map<string, string> {
  const ids = new Map<string, string>()
  const taken = new Set<string>()
  for (const entity of entities) {
    const candidates = [ident(entity.label), ident(entity.full_name)]
    let id = candidates.find((c) => !taken.has(c))
    if (id === undefined) {
      const base = candidates[1] as string
      let n = 2
      while (taken.has(`${base}_${n}`)) n += 1
      id = `${base}_${n}`
    }
    taken.add(id)
    ids.set(entity.id, id)
  }
  return ids
}

export function umlToMermaid(
  entities: readonly DbConceptualEntity[],
  relationships: readonly DbConceptualRelationship[],
  tablesById: ReadonlyMap<string, DbTable>
): string {
  const ids = assignIds(entities)
  const lines: string[] = ['classDiagram']

  for (const entity of entities) {
    const id = ids.get(entity.id) as string
    const table = tablesById.get(entity.id)
    const label = entity.label.replace(/"/g, "'")
    lines.push(id === entity.label ? `  class ${id} {` : `  class ${id}["${label}"] {`)
    lines.push(`    <<${entity.kind}>>`)
    for (const name of entity.key) {
      const type = typeOf(table, name)
      lines.push(`    +${type === '' ? '' : `${type} `}${ident(name)} PK`)
    }
    for (const name of entity.attributes) {
      const type = typeOf(table, name)
      lines.push(`    +${type === '' ? '' : `${type} `}${ident(name)}`)
    }
    lines.push('  }')
  }

  for (const rel of relationships) {
    const from = ids.get(rel.from)
    const to = ids.get(rel.to)
    if (from === undefined || to === undefined) continue
    const label = edgeLabel(rel.via)
    const suffix = label === '' ? '' : ` : ${label}`
    if (rel.kind === 'many_to_many') {
      // Nối đứt: quan hệ N-N được suy ra từ bảng trung gian, không phải ràng buộc khai báo.
      lines.push(`  ${from} "*" .. "*" ${to}${suffix}`)
      continue
    }
    // `from` giữ khoá ngoại (bảng con), `to` là bảng cha; bản số của từng phía đặt cạnh lớp tương ứng.
    lines.push(`  ${to} "${umlMultiplicity(rel.to_card)}" -- "${umlMultiplicity(rel.from_card)}" ${from}${suffix}`)
  }

  return lines.join('\n')
}
