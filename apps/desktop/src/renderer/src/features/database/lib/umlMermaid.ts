import type { DbConceptualEntity, DbConceptualRelationship, DbEnum, DbTable } from '@nexgraph/contracts/db-types'
import { umlMultiplicity, usedEnums } from './umlLayout'
import { umlColumnType, type UmlTypeMode } from './umlTypes'

/**
 * Xuất UML class thành Mermaid `classDiagram`, để dán vào báo cáo hay Markdown mà không phải chụp màn hình.
 *
 * Quy ước khớp với canvas: lớp = bảng với tiền kiểu `<<table>>`, thuộc tính là cột khoá chính rồi cột thường (khoá ngoại không
 * lặp thành thuộc tính vì đã là đường kết hợp), không có phương thức. Khác canvas ở một điểm: bản này in ĐỦ cột, không cắt ở 8
 * dòng, vì giới hạn đó chỉ để sơ đồ trên màn hình còn đọc được.
 *
 * Mermaid kén ký tự trong tên và kiểu, nên mọi định danh được làm sạch (chỉ chữ, số, gạch dưới). Kiểu bị rút gọn theo cùng cách:
 * `NUMERIC(10,2)` thành `NUMERIC_10_2`, `TEXT[]` thành `TEXT_array`. Tên gốc vẫn giữ làm nhãn khi khác định danh.
 *
 * Các luật dưới đây đều kiểm bằng bộ phân tích Mermaid thật (12.4.1), không đoán từ tài liệu: xem mục 10.15 của kế hoạch.
 */

/**
 * Ký tự được giữ trong định danh: ASCII và chữ Latin có dấu (Latin-1, Latin Extended-A/B và Latin Extended Additional, nơi có đủ
 * chữ tiếng Việt). Từng ký tự trong các khoảng này đã được thử với bộ phân tích; chữ ngoài chúng (số La Mã, chữ toàn chiều rộng...)
 * bị từ chối nên vẫn đổi thành gạch dưới. Tên CJK hay Kirin vì vậy mất chữ ở định danh nhưng vẫn còn nguyên ở nhãn của lớp.
 */
const NOT_IDENT = /[^A-Za-z0-9_\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF]+/g

/**
 * Từ khoá của ngữ pháp `classDiagram`: một lớp tên đúng như vậy làm vỡ cả sơ đồ (`class note {` hay `note "1" -- "*" A` đều là lỗi cú
 * pháp). Phân biệt hoa thường: `Note` hay `NOTE` vẫn dùng được. `o` là toán tử gộp (`o--`). Gặp tên trùng thì thêm gạch dưới và giữ
 * tên gốc làm nhãn. (`_self`, `_blank`... cũng là từ khoá nhưng định danh không bao giờ bắt đầu bằng gạch dưới trừ khi bắt đầu bằng số.)
 */
const RESERVED_IDS: ReadonlySet<string> = new Set([
  'style',
  'classDef',
  'namespace',
  'class',
  'cssClass',
  'callback',
  'link',
  'click',
  'note',
  'href',
  'call',
  'classDiagram',
  'accTitle',
  'accDescr',
  'o'
])

function ident(raw: string): string {
  const cleaned = raw.normalize('NFC').replace(NOT_IDENT, '_').replace(/^_+|_+$/g, '')
  if (cleaned === '') return '_'
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned
}

/** Kiểu cột an toàn cho Mermaid; rỗng khi engine chưa biết kiểu (không in `unknown` gây hiểu nhầm). */
export function mermaidType(raw: string): string {
  const t = raw.trim()
  if (t === '' || t.toLowerCase() === 'unknown') return ''
  const cleaned = t
    .normalize('NFC')
    .replace(/\[\]/g, '_array')
    .replace(NOT_IDENT, '_')
    .replace(/^_+|_+$/g, '')
  return cleaned === '' ? '' : cleaned
}

/** Nhãn sau dấu hai chấm của một đường nối: bỏ xuống dòng, dấu hai chấm và chấm phẩy (dấu ngăn câu lệnh) để không vỡ cú pháp. */
function edgeLabel(raw: string): string {
  return raw.replace(/[\r\n:]+/g, ' ').replace(/;/g, ',').replace(/\s+/g, ' ').trim()
}

/** Định danh của một lớp: tên bị trùng từ khoá được thêm gạch dưới. */
function classId(raw: string): string {
  const id = ident(raw)
  return RESERVED_IDS.has(id) ? `${id}_` : id
}

function typeOf(table: DbTable | undefined, name: string, mode: UmlTypeMode): string {
  return mermaidType(umlColumnType(table?.columns.find((col) => col.name === name), mode))
}

/** Mỗi thực thể một định danh duy nhất: dùng tên bảng, trùng thì dùng tên đầy đủ, vẫn trùng thì thêm số thứ tự. */
function assignIds(entities: readonly DbConceptualEntity[]): Map<string, string> {
  const ids = new Map<string, string>()
  const taken = new Set<string>()
  for (const entity of entities) {
    const candidates = [classId(entity.label), classId(entity.full_name)]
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
  tablesById: ReadonlyMap<string, DbTable>,
  options: { typeMode?: UmlTypeMode; enums?: readonly DbEnum[] } = {}
): string {
  const typeMode = options.typeMode ?? 'sql'
  // `classDiagram` đứng một mình (không lớp nào) là lỗi cú pháp; `direction` là dòng hợp lệ ngắn nhất và vẽ ra sơ đồ trống.
  if (entities.length === 0) return 'classDiagram\n  direction TB'
  const ids = assignIds(entities)
  const lines: string[] = ['classDiagram']

  for (const entity of entities) {
    const id = ids.get(entity.id) as string
    const table = tablesById.get(entity.id)
    const name = entity.label.normalize('NFC')
    const label = name.replace(/"/g, "'")
    lines.push(id === name ? `  class ${id} {` : `  class ${id}["${label}"] {`)
    lines.push(`    <<${entity.kind}>>`)
    for (const name of entity.key) {
      const type = typeOf(table, name, typeMode)
      lines.push(`    +${type === '' ? '' : `${type} `}${ident(name)} PK`)
    }
    for (const name of entity.attributes) {
      const type = typeOf(table, name, typeMode)
      lines.push(`    +${type === '' ? '' : `${type} `}${ident(name)}`)
    }
    lines.push('  }')
  }

  const taken = new Set(ids.values())
  for (const use of usedEnums(entities, tablesById, options.enums ?? [])) {
    const base = classId(use.name)
    let id = base
    for (let n = 2; taken.has(id); n += 1) id = `${base}_${n}`
    taken.add(id)
    lines.push(id === use.name ? `  class ${id} {` : `  class ${id}["${use.name.replace(/"/g, "'")}"] {`)
    lines.push('    <<enumeration>>')
    for (const value of use.values) lines.push(`    ${ident(value)}`)
    lines.push('  }')
    for (const user of use.users) lines.push(`  ${ids.get(user)} ..> ${id}`)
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
