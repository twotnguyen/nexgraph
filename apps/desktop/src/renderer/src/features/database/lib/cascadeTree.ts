import type { DbDeleteImpactItem, DbTableUsage } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'

/**
 * Cây "Xoá dây chuyền" dựng từ `delete_impact` của engine (không tự tính lại luật xoá ở renderer, nên cây luôn khớp
 * với tab "Cột & Mô phỏng Xoá" của Inspector).
 *
 * Mỗi khoá ngoại trong `delete_impact` chỉ có một bảng cha trực tiếp (`parent_id`): bảng gốc hoặc một bảng đã bị xoá lan
 * truyền. Gom theo `parent_id` là ra cây. CASCADE mở rộng tiếp; RESTRICT / NO ACTION (chặn xoá) và SET NULL / SET DEFAULT
 * là lá, vì engine chỉ đi tiếp qua CASCADE.
 */
export type CascadeAction = 'blocked' | 'cascade' | 'nullify'

export interface CascadeNode {
  /** Khoá ổn định trong cây (duyệt chuỗi khoá từ gốc), dùng làm `key` của React. */
  key: string
  action: CascadeAction
  tableId: string
  fullName: string
  /** Tên hiển thị: bỏ tiền tố `public.`. */
  label: string
  /** Cột khoá ngoại của bảng con trỏ lên bảng cha (gộp khi cùng một bảng, cùng loại, cùng bảng cha). */
  columns: string[]
  /** Hành vi ON DELETE gốc, ví dụ `CASCADE`, `NO ACTION`, `SET DEFAULT`. */
  onDelete: string
  /** `true` khi bảng này đã được mở rộng ở nhánh trước: nhánh này không lặp lại cây con để cây không phình ra. */
  repeated: boolean
  children: CascadeNode[]
}

export type CascadeVerdictKind = 'blocked' | 'cascades' | 'nullifies' | 'free'

export interface CascadeTree {
  rootId: string
  nodes: CascadeNode[]
  /** Số mục của `delete_impact` theo loại (đã khử trùng ở engine theo bảng con + cột). */
  counts: { cascade: number; blocked: number; nullify: number }
  verdict: { kind: CascadeVerdictKind; tables: string[] }
}

const ACTION_ORDER: Record<CascadeAction, number> = { blocked: 0, cascade: 1, nullify: 2 }
const DEFAULT_ON_DELETE: Record<CascadeAction, string> = { blocked: 'RESTRICT', cascade: 'CASCADE', nullify: 'SET NULL' }

/** Bỏ tiền tố `public.` cho gọn; schema khác vẫn hiện đủ để không nhập nhằng giữa hai schema cùng tên bảng. */
export function displayTableName(fullName: string): string {
  return fullName.startsWith('public.') ? fullName.slice('public.'.length) : fullName
}

interface Entry {
  action: CascadeAction
  item: DbDeleteImpactItem
}

interface Group {
  action: CascadeAction
  tableId: string
  fullName: string
  columns: string[]
  onDelete: string
}

function groupUnder(entries: readonly Entry[]): Group[] {
  const groups = new Map<string, Group>()
  for (const { action, item } of entries) {
    const key = `${action}|${item.table_id}`
    const existing = groups.get(key)
    if (existing) {
      if (!existing.columns.includes(item.via_column)) existing.columns.push(item.via_column)
      continue
    }
    groups.set(key, {
      action,
      tableId: item.table_id,
      fullName: item.full_name,
      columns: [item.via_column],
      onDelete: item.on_delete ?? DEFAULT_ON_DELETE[action]
    })
  }
  return [...groups.values()].sort(
    (a, b) => ACTION_ORDER[a.action] - ACTION_ORDER[b.action] || a.fullName.localeCompare(b.fullName) || a.columns[0].localeCompare(b.columns[0])
  )
}

/**
 * Dựng cây xoá một bản ghi của bảng `rootId` từ `usage.delete_impact`.
 * Mục thiếu `parent_id` (engine cũ) coi bảng gốc là cha: cây phẳng nhưng vẫn đủ và đúng loại.
 */
export function buildCascadeTree(rootId: string, impact: DbTableUsage['delete_impact']): CascadeTree {
  const entries: Entry[] = [
    ...impact.blocked_by.map((item) => ({ action: 'blocked' as const, item })),
    ...impact.cascades_to.map((item) => ({ action: 'cascade' as const, item })),
    ...impact.nullifies.map((item) => ({ action: 'nullify' as const, item }))
  ]
  const byParent = new Map<string, Entry[]>()
  for (const entry of entries) {
    const parent = entry.item.parent_id ?? rootId
    const list = byParent.get(parent)
    if (list) list.push(entry)
    else byParent.set(parent, [entry])
  }

  const expanded = new Set<string>([rootId])
  const placed = new Set<string>()
  const build = (parentId: string, path: string): CascadeNode[] => {
    const groups = groupUnder(byParent.get(parentId) ?? [])
    byParent.delete(parentId)
    return groups.map((group) => {
      const key = `${path}/${group.action}:${group.tableId}`
      placed.add(group.tableId)
      const node: CascadeNode = {
        key,
        action: group.action,
        tableId: group.tableId,
        fullName: group.fullName,
        label: displayTableName(group.fullName),
        columns: group.columns,
        onDelete: group.onDelete,
        repeated: false,
        children: []
      }
      if (group.action === 'cascade') {
        if (expanded.has(group.tableId)) node.repeated = true
        else {
          expanded.add(group.tableId)
          node.children = build(group.tableId, key)
        }
      }
      return node
    })
  }
  const nodes = build(rootId, '')

  // Mục có `parent_id` không nối được vào cây (không xảy ra với engine hiện tại) vẫn hiện dưới gốc thay vì biến mất.
  for (const leftover of [...byParent.values()]) nodes.push(...build(leftover[0].item.parent_id ?? rootId, '~'))

  const names = (items: readonly DbDeleteImpactItem[]) => [...new Set(items.map((i) => displayTableName(i.full_name)))]
  const verdict: CascadeTree['verdict'] =
    impact.blocked_by.length > 0
      ? { kind: 'blocked', tables: names(impact.blocked_by) }
      : impact.cascades_to.length > 0
        ? { kind: 'cascades', tables: names(impact.cascades_to) }
        : impact.nullifies.length > 0
          ? { kind: 'nullifies', tables: names(impact.nullifies) }
          : { kind: 'free', tables: [] }

  return {
    rootId,
    nodes,
    counts: { cascade: impact.cascades_to.length, blocked: impact.blocked_by.length, nullify: impact.nullifies.length },
    verdict
  }
}

/** Số nút (không tính nút lặp) trong cây: dùng để kiểm cây không làm mất mục nào của `delete_impact`. */
export function countCascadeNodes(nodes: readonly CascadeNode[]): number {
  return nodes.reduce((sum, node) => sum + 1 + countCascadeNodes(node.children), 0)
}

/** Câu kết luận có tiền tố "Kết luận:", dùng cho cả giao diện và bản sao chép. */
export function cascadeVerdictText(verdict: CascadeTree['verdict']): string {
  const tables = verdict.tables.join(', ')
  switch (verdict.kind) {
    case 'blocked':
      return tr('Kết luận: không xoá được khi còn bản ghi ở {tables} tham chiếu tới.', { tables })
    case 'cascades':
      return tr('Kết luận: xoá được; kéo theo xoá bản ghi ở {tables}.', { tables })
    case 'nullifies':
      return tr('Kết luận: xoá được; đặt NULL (hoặc giá trị mặc định) ở cột khoá ngoại của {tables}.', { tables })
    default:
      return tr('Kết luận: xoá được; không ảnh hưởng bảng nào khác.')
  }
}

function nodeLine(node: CascadeNode): string {
  const target = `${node.label}.${node.columns.join(', ')}`
  if (node.action === 'blocked') return `${node.onDelete} ✕ ${target} (${tr('chặn xoá')})`
  if (node.action === 'cascade') return `${node.onDelete} → ${target}${node.repeated ? ` (${tr('đã hiện ở nhánh trên')})` : ''}`
  return `${node.onDelete} → ${target}`
}

/** Cây dạng chữ (├─ └─) để dán vào báo cáo, theo phác thảo ở kế hoạch mục 4.4. */
export function cascadeTreeToText(rootLabel: string, tree: CascadeTree): string {
  const lines = [tr('Xoá 1 bản ghi {table}', { table: rootLabel })]
  const walk = (nodes: readonly CascadeNode[], prefix: string) => {
    nodes.forEach((node, index) => {
      const last = index === nodes.length - 1
      lines.push(`${prefix}${last ? '└─ ' : '├─ '}${nodeLine(node)}`)
      walk(node.children, `${prefix}${last ? '   ' : '│  '}`)
    })
  }
  walk(tree.nodes, '')
  lines.push(cascadeVerdictText(tree.verdict))
  return lines.join('\n')
}
