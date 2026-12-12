import type { ArchBlock, ArchLink, FlowSummary } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { useLocale } from '../../shared/lib/locale'

export interface CapabilityGroup {
  id: string
  label: string
  blockIds: string[]
  flowIds: number[]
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

const blockMatchesFile = (block: ArchBlock, file: string | null): boolean => {
  if (!file) return false
  const norm = file.replace(/\\/g, '/')
  if (block.id.startsWith('file:')) return norm === block.id.slice('file:'.length)
  if (block.id.startsWith('dir:')) {
    const dir = block.id.slice('dir:'.length).replace(/\/+$/, '')
    return norm === dir || norm.startsWith(`${dir}/`)
  }
  return false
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
  if (blocks.length === 0) return []
  const adjacency = new Map<string, Set<string>>()
  for (const l of links) {
    if (!adjacency.has(l.from)) adjacency.set(l.from, new Set())
    if (!adjacency.has(l.to)) adjacency.set(l.to, new Set())
    adjacency.get(l.from)?.add(l.to)
    adjacency.get(l.to)?.add(l.from)
  }

  const out: CapabilityGroup[] = []
  for (const rule of DOMAIN_RULES) {
    const seeds = new Set<string>()
    const matchedFlows: number[] = []
    for (const b of blocks) {
      if (rule.pattern.test(`${b.id} ${b.label}`)) seeds.add(b.id)
    }
    for (const f of flows) {
      const hay = `${f.name} ${f.detail ?? ''} ${f.entry.label} ${f.entry.file ?? ''}`
      if (!rule.pattern.test(hay)) continue
      matchedFlows.push(f.id)
      for (const b of blocks) {
        if (blockMatchesFile(b, f.entry.file)) seeds.add(b.id)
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
    out.push({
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
    const expanded = new Set<string>([seed.id])
    for (const neighbor of adjacency.get(seed.id) ?? []) expanded.add(neighbor)
    if (expanded.size < 2) continue
    out.push({
      id: `flow:${f.id}`,
      label: f.name,
      blockIds: [...expanded],
      flowIds: [f.id]
    })
  }

  return out
}

interface Props {
  capabilities: readonly CapabilityGroup[]
  activeId: string | null
  onSelect: (id: string | null) => void
}

/** Thanh Lăng kính năng lực (W3.5): làm nổi bật các khối xuyên tầng cùng tham gia một năng lực. */
export function CapabilityLens({ capabilities, activeId, onSelect }: Props) {
  useLocale()
  if (capabilities.length === 0) return null
  return (
    <div className="capability-lens-bar" role="toolbar" aria-label={tr('Lăng kính năng lực')}>
      <span className="capability-lens-label">{tr('Năng lực')}</span>
      <button
        type="button"
        className="arch-layer-filter-btn"
        aria-pressed={activeId === null}
        onClick={() => onSelect(null)}
      >
        {tr('Tất cả')}
      </button>
      {capabilities.map((cap) => {
        const active = activeId === cap.id
        return (
          <button
            key={cap.id}
            type="button"
            className="arch-layer-filter-btn"
            aria-pressed={active}
            title={tr('{n} khối tham gia năng lực {name}', { n: cap.blockIds.length, name: cap.label })}
            onClick={() => onSelect(active ? null : cap.id)}
          >
            <span>{cap.label}</span>
            <span className="muted tabular-num">{cap.blockIds.length}</span>
          </button>
        )
      })}
    </div>
  )
}
