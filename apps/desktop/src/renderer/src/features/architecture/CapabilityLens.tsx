import type { ArchBlock, ArchLink, FlowSummary } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { useLocale } from '../../shared/lib/locale'

export const UNGROUPED_CAPABILITY_ID = 'cap:ungrouped'
const PROJECTION_PREFIX_RE = /^(?:cap|layer|swimlane|logic|c4):[^:]+::/

export function canonicalBlockId(rawId: string): string {
  const cleaned = rawId.trim().replace(/\\/g, '/').replace(PROJECTION_PREFIX_RE, '')
  const childIdx = cleaned.lastIndexOf('::child::')
  return childIdx >= 0 ? cleaned.slice(childIdx + '::child::'.length) : cleaned
}

export interface CapabilityGroup {
  id: string
  label: string
  blockIds: string[]
  flowIds: number[]
  isUngrouped?: boolean
}

export interface CapabilityProjection {
  groups: CapabilityGroup[]
  sharedServices: { nodeId: string; groups: string[] }[]
  ungroupedBlockIds: string[]
  ungroupedGroup: CapabilityGroup | null
}

interface DomainRule {
  id: string
  label: () => string
  pattern: RegExp
}

const DOMAIN_RULES: readonly DomainRule[] = [
  { id: 'cap:auth', label: () => tr('Xác thực (Auth)'), pattern: /\b(auth|login|oauth|jwt|session|token|guard|permission|role|account)\b/i },
  { id: 'cap:payment', label: () => tr('Thanh toán (Payment)'), pattern: /\b(pay|payment|billing|invoice|checkout|stripe|wallet|order|cart)\b/i },
  { id: 'cap:upload', label: () => tr('Tải lên & Tệp (Upload)'), pattern: /\b(upload|media|storage|file|asset|image|video|s3|blob|attachment)\b/i },
  { id: 'cap:search', label: () => tr('Tìm kiếm (Search)'), pattern: /\b(search|query|index|filter|suggest|fts|rank)\b/i },
  { id: 'cap:notify', label: () => tr('Thông báo (Notify)'), pattern: /\b(notif|mail|email|sms|push|webhook|event|queue|worker)\b/i },
  { id: 'cap:data', label: () => tr('Dữ liệu & CSDL (Data)'), pattern: /\b(db|database|repo|repository|store|schema|model|entity|prisma|sql|migration)\b/i }
]

const snapshotAdjacencyCache = new WeakMap<readonly ArchLink[], Map<string, Set<string>>>()

function getAdjacencyForSnapshot(links: readonly ArchLink[]): Map<string, Set<string>> {
  const cached = snapshotAdjacencyCache.get(links)
  if (cached) return cached
  const adjacency = new Map<string, Set<string>>()
  for (const l of links) {
    const from = canonicalBlockId(l.from)
    const to = canonicalBlockId(l.to)
    let fromSet = adjacency.get(from)
    if (!fromSet) {
      fromSet = new Set()
      adjacency.set(from, fromSet)
    }
    let toSet = adjacency.get(to)
    if (!toSet) {
      toSet = new Set()
      adjacency.set(to, toSet)
    }
    fromSet.add(to)
    toSet.add(from)
  }
  snapshotAdjacencyCache.set(links, adjacency)
  return adjacency
}

const blockMatchesFile = (block: ArchBlock, file: string | null): boolean => {
  if (!file) return false
  const norm = file.replace(/\\/g, '/')
  const cid = canonicalBlockId(block.id)
  if (cid.startsWith('file:')) return norm === cid.slice('file:'.length)
  if (cid.startsWith('dir:')) {
    const dir = cid.slice('dir:'.length).replace(/\/+$/, '')
    return norm === dir || norm.startsWith(`${dir}/`)
  }
  return false
}

/**
 * Chiếu các khối kiến trúc thành nhóm năng lực dùng chung 1 bộ luật với Engine:
 * - Dịch vụ dùng chung giữa >= 2 nhóm giữ đúng 1 `canonicalBlockId`.
 * - Các khối chưa khớp quy tắc/luồng được giữ trong `ungroupedBlockIds` / `ungroupedGroup`.
 * - Dùng cache kề theo snapshot của `links` để đổi góc nhìn không quét lại toàn bộ cạnh.
 */
export function buildCapabilityProjection(
  blocks: readonly ArchBlock[],
  links: readonly ArchLink[],
  flows: readonly FlowSummary[] = []
): CapabilityProjection {
  if (blocks.length === 0) {
    return { groups: [], sharedServices: [], ungroupedBlockIds: [], ungroupedGroup: null }
  }
  const adjacency = getAdjacencyForSnapshot(links)
  const out: CapabilityGroup[] = []
  const membership = new Map<string, string[]>()

  const recordGroup = (group: CapabilityGroup) => {
    out.push(group)
    for (const bid of group.blockIds) {
      const list = membership.get(bid) ?? []
      list.push(group.id)
      membership.set(bid, list)
    }
  }

  for (const rule of DOMAIN_RULES) {
    const seeds = new Set<string>()
    const matchedFlows: number[] = []
    for (const b of blocks) {
      const cid = canonicalBlockId(b.id)
      if (rule.pattern.test(`${cid} ${b.label}`)) seeds.add(cid)
    }
    for (const f of flows) {
      const hay = `${f.name} ${f.detail ?? ''} ${f.entry.label} ${f.entry.file ?? ''}`
      if (!rule.pattern.test(hay)) continue
      matchedFlows.push(f.id)
      for (const b of blocks) {
        if (blockMatchesFile(b, f.entry.file)) seeds.add(canonicalBlockId(b.id))
      }
    }
    if (seeds.size === 0) continue
    // Mở rộng 1 bước theo cạnh kiến trúc thật để thấy chuỗi khối xuyên tầng tham gia năng lực này.
    const expanded = new Set<string>(seeds)
    for (const seed of seeds) {
      for (const neighbor of adjacency.get(seed) ?? []) {
        expanded.add(neighbor)
      }
    }
    recordGroup({
      id: rule.id,
      label: rule.label(),
      blockIds: [...expanded],
      flowIds: matchedFlows
    })
  }

  // Bổ sung tối đa 3 luồng vào nổi bật chưa rơi vào quy tắc miền nào ở trên.
  const usedFlowIds = new Set(out.flatMap((c) => c.flowIds))
  for (const f of flows) {
    if (out.length >= 8) break
    if (usedFlowIds.has(f.id)) continue
    const seed = blocks.find((b) => blockMatchesFile(b, f.entry.file))
    if (!seed) continue
    const seedCid = canonicalBlockId(seed.id)
    const expanded = new Set<string>([seedCid])
    for (const neighbor of adjacency.get(seedCid) ?? []) expanded.add(neighbor)
    if (expanded.size < 2) continue
    recordGroup({
      id: `flow:${f.id}`,
      label: f.name,
      blockIds: [...expanded],
      flowIds: [f.id]
    })
  }

  const assigned = new Set(out.flatMap((g) => g.blockIds))
  const ungroupedBlockIds = blocks
    .map((b) => canonicalBlockId(b.id))
    .filter((cid) => !assigned.has(cid))
  const ungroupedGroup: CapabilityGroup | null = ungroupedBlockIds.length > 0
    ? {
        id: UNGROUPED_CAPABILITY_ID,
        label: tr('Chưa phân nhóm'),
        blockIds: ungroupedBlockIds,
        flowIds: [],
        isUngrouped: true
      }
    : null

  const sharedServices = [...membership.entries()]
    .filter(([, groupIds]) => groupIds.length >= 2)
    .map(([nodeId, groupIds]) => ({ nodeId, groups: groupIds }))

  return {
    groups: out,
    sharedServices,
    ungroupedBlockIds,
    ungroupedGroup
  }
}

/**
 * Rút trích các nhóm năng lực xuyên tầng (Auth, Payment, Upload, luồng nghiệp vụ...)
 * từ tập khối kiến trúc, liên kết có bằng chứng và danh sách luồng của dự án (W3.5).
 */
export function buildCapabilities(
  blocks: readonly ArchBlock[],
  links: readonly ArchLink[],
  flows: readonly FlowSummary[] = []
): CapabilityGroup[] {
  return buildCapabilityProjection(blocks, links, flows).groups
}

interface Props {
  capabilities: readonly CapabilityGroup[]
  activeId: string | null
  onSelect: (id: string | null) => void
  ungroupedGroup?: CapabilityGroup | null
}

/** Thanh Lăng kính năng lực (W3.5): làm nổi bật các khối xuyên tầng cùng tham gia một năng lực. */
export function CapabilityLens({ capabilities, activeId, onSelect, ungroupedGroup = null }: Props) {
  useLocale()
  const items = ungroupedGroup ? [...capabilities, ungroupedGroup] : capabilities
  if (items.length === 0) return null
  return (
    <label className="arch-filter">
      <span>{tr('Năng lực')}</span>
      <select aria-label={tr('Lăng kính năng lực')} value={activeId ?? ''} onChange={(e) => onSelect(e.target.value || null)}>
        <option value="">{tr('Tất cả')}</option>
        {items.map((cap) => (
          <option key={cap.id} value={cap.id} title={tr('{n} khối tham gia năng lực {name}', { n: cap.blockIds.length, name: cap.label })}>
            {`${cap.label} (${cap.blockIds.length})`}
          </option>
        ))}
      </select>
    </label>
  )
}
