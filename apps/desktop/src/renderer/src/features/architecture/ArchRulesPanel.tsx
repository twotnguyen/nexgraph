import type { ArchBlock, ArchLink, ArchPattern } from '@nexgraph/contracts/graph-types'
import type {
  ArchBaselineRecord,
  ArchRuleBaselineComparison,
  ArchRuleGranularity,
  ArchRuleItem,
  ArchRuleKind,
  ArchRuleScope,
  ArchRuleSetPayload,
  ArchRuleSeverity,
  ArchRuleViolation,
  ArchRulesCheckResult
} from '@nexgraph/contracts/m4-review'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'
import { breakablePath } from '../../shared/ui/ViewShell'

interface OptionalArchRulesBridge {
  graph?: {
    getArchRules?: (projectId: string) => Promise<ArchRuleSetPayload | null>
    checkArchRules?: (
      projectId: string,
      opts?: { scope?: ArchRuleScope; rule_set?: ArchRuleSetPayload; reduce_debt_only?: boolean }
    ) => Promise<ArchRulesCheckResult>
    saveArchRules?: (projectId: string, ruleSet: ArchRuleSetPayload) => Promise<ArchRuleSetPayload>
    saveArchBaseline?: (
      projectId: string,
      baseline: {
        id?: string
        rule_set_hash: string
        scope_digest?: string
        scope: ArchRuleScope
        violations: ArchRuleViolation[]
      }
    ) => Promise<ArchBaselineRecord>
  }
  arch?: {
    getRules?: (projectId: string) => Promise<ArchRuleSetPayload | null>
    checkRules?: (
      projectId: string,
      opts?: { scope?: ArchRuleScope; rule_set?: ArchRuleSetPayload; reduce_debt_only?: boolean }
    ) => Promise<ArchRulesCheckResult>
    saveRules?: (projectId: string, ruleSet: ArchRuleSetPayload) => Promise<ArchRuleSetPayload>
    saveBaseline?: (
      projectId: string,
      baseline: {
        id?: string
        rule_set_hash: string
        scope_digest?: string
        scope: ArchRuleScope
        violations: ArchRuleViolation[]
      }
    ) => Promise<ArchBaselineRecord>
  }
}

export interface ArchRulesPanelProps {
  projectId: string
  revision?: number
  blocks?: readonly ArchBlock[]
  links?: readonly ArchLink[]
  pattern?: ArchPattern | null
  onOpenNode?: (nodeId: string) => void
  onOpenCode?: (file: string, line: number) => void
  onOpenTab?: (tabId: string) => void
  onOpenDiagnostics?: () => void
  initialRuleSet?: ArchRuleSetPayload | null
  initialResult?: ArchRulesCheckResult | null
  onCheckRules?: (
    projectId: string,
    opts: { scope?: ArchRuleScope; rule_set?: ArchRuleSetPayload; reduce_debt_only?: boolean }
  ) => Promise<ArchRulesCheckResult>
  onSaveRules?: (projectId: string, ruleSet: ArchRuleSetPayload) => Promise<ArchRuleSetPayload>
  onSaveBaseline?: (
    projectId: string,
    baseline: {
      id?: string
      rule_set_hash: string
      scope_digest?: string
      scope: ArchRuleScope
      violations: ArchRuleViolation[]
    }
  ) => Promise<ArchBaselineRecord>
}

type BaselineBucket = 'all' | 'new' | 'existing' | 'resolved' | 'stale'
type GranularityFilter = 'all' | ArchRuleGranularity

const ALL_GRANULARITIES: readonly ArchRuleGranularity[] = ['file', 'folder', 'block']

const RULE_PRESETS: ReadonlyArray<{ id: string; label: string; rules: ArchRuleItem[] }> = [
  {
    id: 'clean-layers',
    label: 'Phân tầng sạch (Cấm UI → DB trực tiếp)',
    rules: [
      {
        id: 'forbid-ui-to-db-direct',
        version: 1,
        kind: 'forbidden',
        severity: 'error',
        name: 'Cấm tầng giao diện gọi thẳng DB/Storage',
        comment: 'UI phải đi qua tầng Service, không gọi trực tiếp DB hoặc kho lưu trữ.',
        direct_only: true,
        from: { path: '(^|/)(ui|screens|views|components|pages)(/|$)' },
        to: { path: '(^|/)(db|database|storage|sql|repo|repository)(/|$)' },
        enabled: true
      },
      {
        id: 'allow-ui-service-db',
        version: 1,
        kind: 'allowed',
        severity: 'info',
        name: 'Cho phép UI → Service và Service → DB',
        from: { path: '(^|/)(ui|service|application)(/|$)' },
        to: { path: '(^|/)(service|application|db|storage)(/|$)' },
        enabled: true
      }
    ]
  },
  {
    id: 'no-orphans',
    label: 'Chống module cô lập & quá tải fan-out',
    rules: [
      {
        id: 'no-orphan-modules',
        version: 1,
        kind: 'orphan',
        severity: 'warning',
        name: 'Phát hiện module không có liên kết vào/ra',
        from: { path: '(^|/)src(/|$)' },
        enabled: true
      },
      {
        id: 'max-fan-out',
        version: 1,
        kind: 'forbidden',
        severity: 'warning',
        name: 'Giới hạn fan-out tối đa của một khối',
        threshold: { maxFanOut: 12 },
        enabled: true
      }
    ]
  },
  {
    id: 'entry-reachable',
    label: 'Tới được từ điểm vào & qua Repository',
    rules: [
      {
        id: 'service-reachable-from-entry',
        version: 1,
        kind: 'reachable',
        severity: 'warning',
        name: 'Khối dịch vụ phải tới được từ điểm vào',
        from: { path: '(^|/)(main|app|index|api|ui)(/|$)' },
        to: { path: '(^|/)(service|domain)(/|$)' },
        enabled: true
      },
      {
        id: 'require-db-via-repo',
        version: 1,
        kind: 'required',
        severity: 'error',
        name: 'Truy cập DB bắt buộc đi qua Repository',
        module: { path: '(^|/)(db|database)(/|$)' },
        via: { pathNot: '(^|/)(test|__tests__)(/|$)' },
        enabled: true
      }
    ]
  }
]

function simpleStableHash64(input: string): string {
  // Deterministic 64-hex digest for local preview fallback when Engine IPC is not yet connected.
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  let h3 = 0x85ebca6b
  let h4 = 0xc2b2ae35
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
    h3 = Math.imul(h3 ^ (c << 1), 0xc2b2ae35) >>> 0
    h4 = Math.imul(h4 ^ (c ^ 0x5a), 0x27d4eb2f) >>> 0
  }
  const part = (n: number) => n.toString(16).padStart(8, '0')
  return `${part(h1)}${part(h2)}${part(h3)}${part(h4)}${part(h1 ^ h3)}${part(h2 ^ h4)}${part(h1 ^ h4)}${part(h2 ^ h3)}`
}

function detectUnsafeRegex(pattern: string): string | null {
  if (pattern.length > 512) return tr('Biểu thức quá dài (>512 ký tự)')
  if (/(\([^)]*[+*][^)]*\)[+*?])|(\([^)]*\|[^)]*\)[+*])/.test(pattern)) {
    return tr('Nguy cơ ReDoS (lượng từ lồng nhau)')
  }
  try {
    void new RegExp(pattern)
  } catch {
    return tr('Cú pháp RegExp không hợp lệ')
  }
  return null
}

function collectRuleRegexFields(rule: ArchRuleItem): Array<{ field: string; pattern: string }> {
  const out: Array<{ field: string; pattern: string }> = []
  const push = (field: string, val?: string) => {
    if (typeof val === 'string' && val.trim()) out.push({ field, pattern: val.trim() })
  }
  for (const [prefix, matcher] of [
    ['from', rule.from],
    ['to', rule.to],
    ['module', rule.module]
  ] as const) {
    if (!matcher) continue
    push(`${prefix}.path`, matcher.path)
    push(`${prefix}.pathNot`, matcher.pathNot)
    push(`${prefix}.block`, matcher.block)
    push(`${prefix}.folder`, matcher.folder)
    push(`${prefix}.kind`, matcher.kind)
    push(`${prefix}.via.path`, matcher.via?.path)
    push(`${prefix}.via.pathNot`, matcher.via?.pathNot)
    push(`${prefix}.module.path`, matcher.module?.path)
    push(`${prefix}.module.pathNot`, matcher.module?.pathNot)
  }
  push('via.path', rule.via?.path)
  push('via.pathNot', rule.via?.pathNot)
  return out
}

function blockTargetCandidates(b: ArchBlock): string[] {
  const cleanId = b.id.replace(/^(?:file|dir|pkg|com):/, '')
  return [b.label, cleanId, ...(b.files ?? [])].filter((s) => s.length > 0)
}

function folderOfBlock(b: ArchBlock): string {
  const clean = b.id.replace(/^(?:file|dir|pkg|com):/, '')
  if (b.kind === 'file') {
    const idx = clean.lastIndexOf('/')
    return idx > 0 ? clean.slice(0, idx) : '.'
  }
  return clean || b.label
}

function fileOfBlock(b: ArchBlock): string | null {
  if (b.id.startsWith('file:')) return b.id.slice('file:'.length)
  return b.files?.[0] ?? null
}

function matchesMatcher(
  b: ArchBlock,
  matcher: ArchRuleItem['from'] | ArchRuleItem['module'] | undefined
): boolean {
  if (!matcher) return true
  const candidates = blockTargetCandidates(b)
  if (matcher.block && !b.id.includes(matcher.block) && b.label !== matcher.block) return false
  if (matcher.folder && !folderOfBlock(b).includes(matcher.folder)) return false
  if (matcher.kind && b.kind !== matcher.kind) return false
  if (matcher.path) {
    try {
      const re = new RegExp(matcher.path, 'i')
      if (!candidates.some((c) => re.test(c))) return false
    } catch {
      return false
    }
  }
  if (matcher.pathNot) {
    try {
      const re = new RegExp(matcher.pathNot, 'i')
      if (candidates.some((c) => re.test(c))) return false
    } catch {
      return false
    }
  }
  if (matcher.module?.path) {
    try {
      const re = new RegExp(matcher.module.path, 'i')
      if (!candidates.some((c) => re.test(c))) return false
    } catch {
      return false
    }
  }
  if (matcher.module?.pathNot) {
    try {
      const re = new RegExp(matcher.module.pathNot, 'i')
      if (candidates.some((c) => re.test(c))) return false
    } catch {
      return false
    }
  }
  return true
}

function computeLocalPreviewCheck(
  ruleSet: ArchRuleSetPayload,
  scope: ArchRuleScope,
  blocks: readonly ArchBlock[],
  links: readonly ArchLink[],
  savedBaseline: ArchBaselineRecord | null
): ArchRulesCheckResult {
  const rule_set_hash = simpleStableHash64(JSON.stringify(ruleSet.rules))
  const scope_digest = simpleStableHash64(JSON.stringify(scope))
  const regex_errors: Array<{ rule_id: string; field: string; pattern: string; reason: string }> = []

  const collapsedSet = new Set(scope.collapsed ?? [])
  const scopedBlocks = blocks.filter((b) => {
    if (collapsedSet.has(b.id) || collapsedSet.has(b.label)) return false
    if (scope.focus?.trim()) {
      const f = scope.focus.trim().toLowerCase()
      const matchesFocus =
        b.id.toLowerCase().includes(f) ||
        b.label.toLowerCase().includes(f) ||
        links.some((l) => (l.from === b.id || l.to === b.id) && (l.from.toLowerCase().includes(f) || l.to.toLowerCase().includes(f)))
      if (!matchesFocus) return false
    }
    return true
  })
  const blockMap = new Map(scopedBlocks.map((b) => [b.id, b]))
  const scopedLinks = links.filter((l) => blockMap.has(l.from) && blockMap.has(l.to))

  const violations: ArchRuleViolation[] = []
  const granularities: readonly ArchRuleGranularity[] =
    scope.granularity && scope.granularity.length > 0 ? scope.granularity : ['block']

  const pushViolationForGranularities = (
    base: Omit<ArchRuleViolation, 'granularity' | 'stable_id'>,
    fromB: ArchBlock,
    toB?: ArchBlock
  ) => {
    for (const gran of granularities) {
      const fromFile = fileOfBlock(fromB)
      const toFile = toB ? fileOfBlock(toB) : null
      const fromFolder = folderOfBlock(fromB)
      const toFolder = toB ? folderOfBlock(toB) : null
      const stable_id = `${base.rule_id}:${gran}:${fromB.id}->${toB?.id ?? 'self'}`
      violations.push({
        ...base,
        granularity: gran,
        stable_id,
        from_id: fromB.id,
        to_id: toB?.id ?? null,
        from_file: gran === 'file' ? (fromFile ?? `${fromFolder}/index`) : fromFile,
        to_file: toB ? (gran === 'file' ? (toFile ?? `${toFolder}/index`) : toFile) : null,
        from_folder: fromFolder,
        to_folder: toFolder,
        from_block: fromB.label,
        to_block: toB?.label ?? null
      })
    }
  }

  for (const rule of ruleSet.rules) {
    if (rule.enabled === false) continue
    let hasRegexErr = false
    for (const entry of collectRuleRegexFields(rule)) {
      const reason = detectUnsafeRegex(entry.pattern)
      if (reason) {
        regex_errors.push({ rule_id: rule.id, field: entry.field, pattern: entry.pattern, reason })
        hasRegexErr = true
      }
    }
    if (hasRegexErr) continue

    const sev: ArchRuleSeverity = rule.severity ?? 'error'
    if (rule.kind === 'forbidden') {
      if (rule.threshold?.maxFanOut !== undefined) {
        const limit = rule.threshold.maxFanOut
        for (const b of scopedBlocks) {
          if (!matchesMatcher(b, rule.from)) continue
          const fanOut = scopedLinks.filter((l) => l.from === b.id && l.to !== b.id).length
          if (fanOut > limit) {
            pushViolationForGranularities(
              {
                rule_id: rule.id,
                rule_kind: rule.kind,
                severity: sev,
                message: `${b.label} có fan-out ${fanOut} vượt ngưỡng ${limit}`,
                reason: rule.comment ?? rule.name ?? tr('Vượt ngưỡng phụ thuộc ra ngoài')
              },
              b
            )
          }
        }
      } else {
        for (const l of scopedLinks) {
          const fromB = blockMap.get(l.from)
          const toB = blockMap.get(l.to)
          if (!fromB || !toB) continue
          if (matchesMatcher(fromB, rule.from) && matchesMatcher(toB, rule.to)) {
            pushViolationForGranularities(
              {
                rule_id: rule.id,
                rule_kind: rule.kind,
                severity: sev,
                message: `${fromB.label} → ${toB.label} vi phạm luật cấm`,
                reason: rule.comment ?? rule.name ?? tr('Cạnh phụ thuộc trực tiếp bị cấm'),
                evidence_path: [fromB.label, toB.label],
                evidence_edges: [{ from: fromB.id, to: toB.id, relation: Object.keys(l.types ?? {})[0] ?? 'CALLS' }]
              },
              fromB,
              toB
            )
          }
        }
      }
    } else if (rule.kind === 'orphan') {
      for (const b of scopedBlocks) {
        if (!matchesMatcher(b, rule.from ?? rule.module)) continue
        const degree = scopedLinks.filter((l) => l.from === b.id || l.to === b.id).length
        if (degree === 0) {
          pushViolationForGranularities(
            {
              rule_id: rule.id,
              rule_kind: rule.kind,
              severity: sev,
              message: `${b.label} không có liên kết vào/ra trong phạm vi hiện tại`,
              reason: rule.comment ?? rule.name ?? tr('Khối cô lập (orphan)')
            },
            b
          )
        }
      }
    } else if (rule.kind === 'reachable') {
      const seeds = scopedBlocks.filter((b) => matchesMatcher(b, rule.from))
      const reached = new Set<string>(seeds.map((s) => s.id))
      const queue = [...reached]
      while (queue.length > 0) {
        const cur = queue.shift()
        if (cur === undefined) break
        for (const l of scopedLinks) {
          if (l.from === cur && !reached.has(l.to)) {
            reached.add(l.to)
            queue.push(l.to)
          }
        }
      }
      for (const target of scopedBlocks) {
        if (matchesMatcher(target, rule.to) && !reached.has(target.id)) {
          pushViolationForGranularities(
            {
              rule_id: rule.id,
              rule_kind: rule.kind,
              severity: sev,
              message: `${target.label} không tới được từ điểm vào đã khai báo`,
              reason: rule.comment ?? rule.name ?? tr('Không đạt điều kiện reachable')
            },
            target
          )
        }
      }
    } else if (rule.kind === 'allowed') {
      const hasRulesForFrom = scopedBlocks.filter((b) => matchesMatcher(b, rule.from))
      const fromIds = new Set(hasRulesForFrom.map((b) => b.id))
      for (const l of scopedLinks) {
        if (!fromIds.has(l.from)) continue
        const fromB = blockMap.get(l.from)
        const toB = blockMap.get(l.to)
        if (!fromB || !toB || fromB.id === toB.id) continue
        if (!matchesMatcher(toB, rule.to)) {
          pushViolationForGranularities(
            {
              rule_id: rule.id,
              rule_kind: rule.kind,
              severity: sev,
              message: `${fromB.label} → ${toB.label} không nằm trong danh sách cho phép`,
              reason: rule.comment ?? rule.name ?? tr('Ngoài phạm vi allowed'),
              evidence_edges: [{ from: fromB.id, to: toB.id }]
            },
            fromB,
            toB
          )
        }
      }
    } else if (rule.kind === 'required') {
      for (const b of scopedBlocks) {
        if (!matchesMatcher(b, rule.module ?? rule.from)) continue
        const hasValidIncoming = scopedLinks.some((l) => l.to === b.id && l.from !== b.id)
        if (!hasValidIncoming) {
          pushViolationForGranularities(
            {
              rule_id: rule.id,
              rule_kind: rule.kind,
              severity: sev,
              message: `${b.label} thiếu liên kết bắt buộc theo luật`,
              reason: rule.comment ?? rule.name ?? tr('Vi phạm điều kiện required')
            },
            b
          )
        }
      }
    }
  }

  let baseline: ArchRuleBaselineComparison | null = null
  if (savedBaseline) {
    if (savedBaseline.rule_set_hash !== rule_set_hash) {
      baseline = {
        baseline_id: savedBaseline.id,
        new: [],
        existing: [],
        resolved: [],
        stale: true,
        invalidatedReason: 'rule_set_changed',
        can_reduce_debt: false
      }
    } else if (savedBaseline.scope_digest !== scope_digest) {
      baseline = {
        baseline_id: savedBaseline.id,
        new: [],
        existing: [],
        resolved: [],
        stale: true,
        invalidatedReason: 'scope_narrowed',
        can_reduce_debt: false
      }
    } else {
      const oldMap = new Map(savedBaseline.violations.map((v) => [v.stable_id, v]))
      const curIds = new Set(violations.map((v) => v.stable_id))
      const newViols = violations.filter((v) => !oldMap.has(v.stable_id))
      const existingViols = violations.filter((v) => oldMap.has(v.stable_id))
      const resolvedViols = savedBaseline.violations.filter((v) => !curIds.has(v.stable_id))
      baseline = {
        baseline_id: savedBaseline.id,
        new: newViols,
        existing: existingViols,
        resolved: resolvedViols,
        stale: false,
        invalidatedReason: null,
        can_reduce_debt: true
      }
    }
  }

  return {
    rule_set_hash,
    scope_digest,
    scope,
    violations,
    baseline,
    regex_errors
  }
}

function granularityLabel(g: ArchRuleGranularity): string {
  if (g === 'file') return tr('Tệp')
  if (g === 'folder') return tr('Thư mục')
  return tr('Khối')
}

function ruleKindLabel(k: ArchRuleKind): string {
  switch (k) {
    case 'forbidden':
      return tr('Cấm')
    case 'required':
      return tr('Bắt buộc')
    case 'allowed':
      return tr('Cho phép')
    case 'orphan':
      return tr('Cô lập')
    case 'reachable':
      return tr('Tới được')
  }
}

function severityLabel(s: ArchRuleSeverity): string {
  if (s === 'error') return tr('Lỗi')
  if (s === 'warning') return tr('Cảnh báo')
  return tr('Thông tin')
}

function invalidatedReasonText(reason: string | null | undefined): string {
  switch (reason) {
    case 'rule_set_changed':
      return tr('Bộ luật đã thay đổi so với baseline đã lưu — không thể dùng baseline cũ để kết luận 0 vi phạm mới.')
    case 'scope_narrowed':
      return tr('Phạm vi kiểm tra bị thu hẹp so với baseline — baseline cũ không còn hiệu lực (tránh báo sai 0 vi phạm mới).')
    case 'scope_changed':
      return tr('Phạm vi kiểm tra đã thay đổi so với baseline đã lưu.')
    case 'incomplete_scope':
      return tr('Dữ liệu phạm vi chưa đầy đủ để đối chiếu hoặc giảm nợ baseline.')
    case 'missing_baseline':
      return tr('Chưa có baseline phù hợp với bộ luật và phạm vi này.')
    default:
      return tr('Baseline hiện tại đã lỗi thời và không còn hiệu lực so sánh.')
  }
}

export function ArchRulesPanel({
  projectId,
  revision = 0,
  blocks = [],
  links = [],
  pattern,
  onOpenNode,
  onOpenCode,
  onOpenTab,
  onOpenDiagnostics,
  initialRuleSet,
  initialResult,
  onCheckRules,
  onSaveRules,
  onSaveBaseline
}: ArchRulesPanelProps) {
  useLocale()
  const rootRef = useRef<HTMLElement>(null)
  const [compact, setCompact] = useState(false)

  useEffect(() => {
    const el = rootRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const obs = new ResizeObserver(([entry]) => {
      setCompact(entry.contentRect.width < 820)
    })
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  const [selectedPreset, setSelectedPreset] = useState<string>('clean-layers')
  const [rules, setRules] = useState<ArchRuleItem[]>(() =>
    initialRuleSet?.rules ? [...initialRuleSet.rules] : [...RULE_PRESETS[0].rules]
  )
  const [ruleVersion, setRuleVersion] = useState<number>(initialRuleSet?.version ?? 1)
  const [focus, setFocus] = useState<string>(initialRuleSet?.scope?.focus ?? '')
  const [reaches, setReaches] = useState<string>(initialRuleSet?.scope?.reaches ?? '')
  const [collapsedText, setCollapsedText] = useState<string>((initialRuleSet?.scope?.collapsed ?? []).join(', '))
  const [granularities, setGranularities] = useState<ArchRuleGranularity[]>(
    initialRuleSet?.scope?.granularity && initialRuleSet.scope.granularity.length > 0
      ? [...initialRuleSet.scope.granularity]
      : ['file', 'folder', 'block']
  )
  const [includeIndirect, setIncludeIndirect] = useState<boolean>(initialRuleSet?.scope?.include_indirect ?? false)
  const [reduceDebtOnly, setReduceDebtOnly] = useState<boolean>(false)

  const [result, setResult] = useState<ArchRulesCheckResult | null>(initialResult ?? null)
  const [localBaseline, setLocalBaseline] = useState<ArchBaselineRecord | null>(null)
  const [usingLocalPreview, setUsingLocalPreview] = useState<boolean>(false)
  const [loading, setLoading] = useState<boolean>(false)
  const [savingRules, setSavingRules] = useState<boolean>(false)
  const [savingBaseline, setSavingBaseline] = useState<boolean>(false)
  const [loadError, setLoadError] = useState<Message | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)

  const [granFilter, setGranFilter] = useState<GranularityFilter>('all')
  const [baselineBucket, setBaselineBucket] = useState<BaselineBucket>('all')

  // Thêm luật nhanh
  const [newRuleKind, setNewRuleKind] = useState<ArchRuleKind>('forbidden')
  const [newRuleName, setNewRuleName] = useState<string>('')
  const [newRuleFromPath, setNewRuleFromPath] = useState<string>('')
  const [newRuleToPath, setNewRuleToPath] = useState<string>('')
  const [newRuleViaPathNot, setNewRuleViaPathNot] = useState<string>('')
  const [newRuleDirectOnly, setNewRuleDirectOnly] = useState<boolean>(true)

  const currentScope = useMemo<ArchRuleScope>(() => {
    const collapsed = collapsedText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    return {
      focus: focus.trim() || null,
      reaches: reaches.trim() || null,
      collapsed,
      granularity: granularities.length > 0 ? granularities : ['file', 'folder', 'block'],
      include_indirect: includeIndirect
    }
  }, [focus, reaches, collapsedText, granularities, includeIndirect])

  const currentRuleSet = useMemo<ArchRuleSetPayload>(
    () => ({
      id: initialRuleSet?.id ?? `arch-rules-${projectId}`,
      project_id: projectId,
      version: ruleVersion,
      scope: currentScope,
      rules
    }),
    [initialRuleSet?.id, projectId, ruleVersion, currentScope, rules]
  )

  const resolveBridge = useCallback((): OptionalArchRulesBridge | undefined => {
    if (typeof window === 'undefined') return undefined
    return window.nexgraph as unknown as OptionalArchRulesBridge | undefined
  }, [])

  const mountedRef = useRef(true)
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const prevProjectIdRef = useRef(projectId)
  const checkReqRef = useRef(0)
  const saveRulesReqRef = useRef(0)
  const saveBaselineReqRef = useRef(0)
  const ruleSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return
    prevProjectIdRef.current = projectId
    checkReqRef.current += 1
    saveRulesReqRef.current += 1
    saveBaselineReqRef.current += 1
    setSelectedPreset('clean-layers')
    setRules(initialRuleSet?.rules ? [...initialRuleSet.rules] : [...RULE_PRESETS[0].rules])
    setRuleVersion(initialRuleSet?.version ?? 1)
    setFocus(initialRuleSet?.scope?.focus ?? '')
    setReaches(initialRuleSet?.scope?.reaches ?? '')
    setCollapsedText((initialRuleSet?.scope?.collapsed ?? []).join(', '))
    setGranularities(
      initialRuleSet?.scope?.granularity && initialRuleSet.scope.granularity.length > 0
        ? [...initialRuleSet.scope.granularity]
        : ['file', 'folder', 'block']
    )
    setIncludeIndirect(initialRuleSet?.scope?.include_indirect ?? false)
    setResult(initialResult ?? null)
    setLocalBaseline(null)
    setUsingLocalPreview(false)
    setLoading(false)
    setSavingRules(false)
    setSavingBaseline(false)
    setLoadError(null)
    setError(null)
    setNotice(null)
    setGranFilter('all')
    setBaselineBucket('all')
  }, [projectId, initialRuleSet, initialResult])

  const runCheck = useCallback(async () => {
    const reqId = ++checkReqRef.current
    const targetProjectId = projectId
    setLoading(true)
    setError(null)
    setNotice(null)
    try {
      const bridge = resolveBridge()
      const checkFn = onCheckRules ?? bridge?.graph?.checkArchRules ?? bridge?.arch?.checkRules
      if (typeof checkFn === 'function') {
        setUsingLocalPreview(false)
        const res = await checkFn(targetProjectId, {
          scope: currentScope,
          rule_set: currentRuleSet,
          ...(reduceDebtOnly ? { reduce_debt_only: true } : {})
        })
        if (!mountedRef.current || reqId !== checkReqRef.current || projectIdRef.current !== targetProjectId) return
        setResult(res)
      } else {
        setUsingLocalPreview(true)
        const res = computeLocalPreviewCheck(currentRuleSet, currentScope, blocks, links, localBaseline)
        if (!mountedRef.current || reqId !== checkReqRef.current || projectIdRef.current !== targetProjectId) return
        setResult(res)
      }
    } catch (err: unknown) {
      if (!mountedRef.current || reqId !== checkReqRef.current || projectIdRef.current !== targetProjectId) return
      setError(errorMsg(err))
    } finally {
      if (mountedRef.current && reqId === checkReqRef.current && projectIdRef.current === targetProjectId) {
        setLoading(false)
      }
    }
  }, [resolveBridge, onCheckRules, projectId, currentScope, currentRuleSet, reduceDebtOnly, blocks, links, localBaseline])

  useEffect(() => {
    if (initialResult !== undefined) {
      setResult(initialResult)
      return
    }
    void revision
    const bridge = resolveBridge()
    const getFn = bridge?.graph?.getArchRules ?? bridge?.arch?.getRules
    if (typeof getFn === 'function') {
      let alive = true
      setLoadError(null)
      getFn(projectId)
        .then((saved) => {
          if (!alive) return
          setLoadError(null)
          if (!saved) return
          setRules(saved.rules)
          setRuleVersion(saved.version)
          if (saved.scope) {
            setFocus(saved.scope.focus ?? '')
            setReaches(saved.scope.reaches ?? '')
            setCollapsedText((saved.scope.collapsed ?? []).join(', '))
            if (saved.scope.granularity?.length) setGranularities(saved.scope.granularity)
            if (saved.scope.include_indirect !== undefined) setIncludeIndirect(saved.scope.include_indirect)
          }
        })
        .catch((err: unknown) => {
          if (!alive) return
          setLoadError(errorMsg(err))
        })
      return () => {
        alive = false
      }
    }
    return undefined
  }, [projectId, revision, initialResult, resolveBridge])

  const handleSaveRules = useCallback(async () => {
    const reqId = ++saveRulesReqRef.current
    const targetProjectId = projectId
    setSavingRules(true)
    setError(null)
    setNotice(null)
    try {
      const bridge = resolveBridge()
      const saveFn = onSaveRules ?? bridge?.graph?.saveArchRules ?? bridge?.arch?.saveRules
      if (typeof saveFn === 'function') {
        const saved = await saveFn(targetProjectId, currentRuleSet)
        if (!mountedRef.current || reqId !== saveRulesReqRef.current || projectIdRef.current !== targetProjectId) return
        setRuleVersion(saved.version)
        setNotice(msg('Đã lưu bộ luật kiến trúc (phiên bản v{v}).', { v: saved.version }))
      } else {
        setRuleVersion((v) => v + 1)
        setNotice(msg('Đã lưu nháp bộ luật trong phiên làm việc (Engine IPC chưa nối).'))
      }
    } catch (err: unknown) {
      if (!mountedRef.current || reqId !== saveRulesReqRef.current || projectIdRef.current !== targetProjectId) return
      setError(errorMsg(err))
    } finally {
      if (mountedRef.current && reqId === saveRulesReqRef.current && projectIdRef.current === targetProjectId) {
        setSavingRules(false)
      }
    }
  }, [resolveBridge, onSaveRules, projectId, currentRuleSet])

  const handleSaveBaseline = useCallback(async () => {
    if (!result) return
    if (result.regex_errors && result.regex_errors.length > 0) {
      setError(msg('Không thể lưu baseline khi bộ luật còn lỗi RegExp / ReDoS.'))
      return
    }
    const reqId = ++saveBaselineReqRef.current
    const targetProjectId = projectId
    setSavingBaseline(true)
    setError(null)
    setNotice(null)
    try {
      const payload = {
        rule_set_hash: result.rule_set_hash,
        scope_digest: result.scope_digest,
        scope: result.scope,
        violations: result.violations
      }
      const bridge = resolveBridge()
      const saveFn = onSaveBaseline ?? bridge?.graph?.saveArchBaseline ?? bridge?.arch?.saveBaseline
      if (typeof saveFn === 'function') {
        const saved = await saveFn(targetProjectId, payload)
        if (!mountedRef.current || reqId !== saveBaselineReqRef.current || projectIdRef.current !== targetProjectId) return
        setNotice(msg('Đã lưu baseline {id} ({n} vi phạm ở 3 cấp).', { id: saved.id, n: saved.violations.length }))
        await runCheck()
      } else {
        const now = Date.now()
        const rec: ArchBaselineRecord = {
          id: `baseline-local-${now}`,
          project_id: targetProjectId,
          rule_set_hash: result.rule_set_hash,
          scope_digest: result.scope_digest,
          scope: result.scope,
          violations: result.violations,
          created_at: now,
          updated_at: now
        }
        setLocalBaseline(rec)
        setResult(computeLocalPreviewCheck(currentRuleSet, currentScope, blocks, links, rec))
        setNotice(msg('Đã lưu baseline tạm {id} ({n} vi phạm).', { id: rec.id, n: rec.violations.length }))
      }
    } catch (err: unknown) {
      if (!mountedRef.current || reqId !== saveBaselineReqRef.current || projectIdRef.current !== targetProjectId) return
      setError(errorMsg(err))
    } finally {
      if (mountedRef.current && reqId === saveBaselineReqRef.current && projectIdRef.current === targetProjectId) {
        setSavingBaseline(false)
      }
    }
  }, [result, resolveBridge, onSaveBaseline, projectId, runCheck, currentRuleSet, currentScope, blocks, links])

  const applyPreset = (presetId: string) => {
    setSelectedPreset(presetId)
    const found = RULE_PRESETS.find((p) => p.id === presetId)
    if (found) {
      setRules(found.rules.map((r) => ({ ...r })))
    }
  }

  const toggleGranularity = (g: ArchRuleGranularity) => {
    setGranularities((prev) => {
      if (prev.includes(g)) {
        return prev.length > 1 ? prev.filter((x) => x !== g) : prev
      }
      return [...prev, g]
    })
  }

  const handleAddRule = () => {
    const trimmedName = newRuleName.trim()
    const trimmedFrom = newRuleFromPath.trim()
    const trimmedTo = newRuleToPath.trim()
    const trimmedViaNot = newRuleViaPathNot.trim()
    if (!trimmedName && !trimmedFrom && !trimmedTo && !trimmedViaNot) {
      setError(msg('Vui lòng nhập ít nhất tên hoặc biểu thức đường dẫn cho luật mới.'))
      return
    }
    setError(null)
    ruleSeqRef.current += 1
    const idSlug = `rule-${Date.now().toString(36)}-${ruleSeqRef.current}`
    const rule: ArchRuleItem = {
      id: idSlug,
      version: 1,
      kind: newRuleKind,
      severity: newRuleKind === 'forbidden' || newRuleKind === 'required' ? 'error' : 'warning',
      name: trimmedName || `${ruleKindLabel(newRuleKind)} (${idSlug})`,
      ...(newRuleKind === 'forbidden' ? { direct_only: newRuleDirectOnly } : {}),
      ...(newRuleKind === 'required'
        ? {
            ...(trimmedFrom ? { module: { path: trimmedFrom } } : {}),
            ...(trimmedViaNot ? { via: { pathNot: trimmedViaNot } } : {})
          }
        : {
            ...(trimmedFrom ? { from: { path: trimmedFrom } } : {}),
            ...(trimmedTo ? { to: { path: trimmedTo } } : {})
          }),
      enabled: true
    }
    setRules((prev) => [...prev, rule])
    setNewRuleName('')
    setNewRuleFromPath('')
    setNewRuleToPath('')
    setNewRuleViaPathNot('')
  }

  const baseline = result?.baseline ?? null
  const baselineIsInvalidated = Boolean(baseline && (baseline.stale || baseline.invalidatedReason))

  const bucketedViolations = useMemo<Array<{ item: ArchRuleViolation; bucket: 'new' | 'existing' | 'resolved' | 'current' }>>(() => {
    if (!result) return []
    if (baseline && !baselineIsInvalidated) {
      if (baselineBucket === 'all') {
        return [
          ...baseline.new.map((item) => ({ item, bucket: 'new' as const })),
          ...baseline.existing.map((item) => ({ item, bucket: 'existing' as const })),
          ...baseline.resolved.map((item) => ({ item, bucket: 'resolved' as const }))
        ]
      }
      if (baselineBucket === 'new') return baseline.new.map((item) => ({ item, bucket: 'new' as const }))
      if (baselineBucket === 'existing') return baseline.existing.map((item) => ({ item, bucket: 'existing' as const }))
      if (baselineBucket === 'resolved') return baseline.resolved.map((item) => ({ item, bucket: 'resolved' as const }))
      return []
    }
    return result.violations.map((item) => ({ item, bucket: 'current' as const }))
  }, [result, baseline, baselineIsInvalidated, baselineBucket])

  const granularityCounts = useMemo(() => {
    const counts: Record<ArchRuleGranularity, number> = { file: 0, folder: 0, block: 0 }
    for (const entry of bucketedViolations) {
      if (entry.item.granularity in counts) counts[entry.item.granularity] += 1
    }
    return counts
  }, [bucketedViolations])

  const displayedViolations = useMemo<Array<{ item: ArchRuleViolation; bucket: 'new' | 'existing' | 'resolved' | 'current' }>>(() => {
    const items = granFilter === 'all'
      ? [...bucketedViolations]
      : bucketedViolations.filter((entry) => entry.item.granularity === granFilter)
    if (reduceDebtOnly && baseline && !baselineIsInvalidated && baselineBucket === 'all') {
      // Ưu tiên vi phạm mới lên đầu ở chế độ chỉ giảm nợ
      items.sort((a, b) => {
        const rank = (k: string) => (k === 'new' ? 0 : k === 'existing' ? 1 : 2)
        return rank(a.bucket) - rank(b.bucket)
      })
    }
    return items
  }, [bucketedViolations, granFilter, reduceDebtOnly, baseline, baselineIsInvalidated, baselineBucket])

  const openViolationSource = (v: ArchRuleViolation) => {
    if (onOpenCode && v.from_file) {
      onOpenCode(v.from_file, 1)
      return
    }
    if (onOpenNode && v.from_id) {
      onOpenNode(v.from_id)
    }
  }

  return (
    <section
      ref={rootRef}
      className="arch-rules-panel"
      role="region"
      aria-label={tr('Luật kiến trúc & Baseline')}
      style={{
        flex: '1 1 0',
        minHeight: 0,
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: compact ? '12px' : '14px 18px',
        overflowY: 'auto',
        overflowX: 'hidden',
        background: 'var(--color-bg)',
        color: 'var(--color-text)',
        fontSize: 12.5
      }}
    >
      {/* Header & Thanh thao tác chính */}
      <header
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          padding: '10px 14px',
          border: '1px solid var(--color-border)',
          borderRadius: 10,
          background: 'var(--color-surface)'
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: '1 1 280px' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <strong style={{ fontSize: 14 }}>{tr('Luật kiến trúc & Baseline (B09 · B10)')}</strong>
            <span
              className="mono"
              style={{
                padding: '1px 7px',
                borderRadius: 999,
                border: '1px solid var(--color-border)',
                background: 'var(--panel)',
                fontSize: 11,
                color: 'var(--color-muted)'
              }}
            >
              v{ruleVersion}
            </span>
            {pattern?.primary_name && (
              <span
                style={{
                  padding: '1px 8px',
                  borderRadius: 999,
                  background: 'var(--accent-soft)',
                  color: 'var(--blue)',
                  fontSize: 11,
                  fontWeight: 600
                }}
              >
                {pattern.primary_name}
              </span>
            )}
          </div>
          <span className="small muted">
            {tr('Kiểm luật phụ thuộc khai báo trên 3 cấp (Tệp / Thư mục / Khối) — không thực thi file cấu hình của kho mã.')}
          </span>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <button
            type="button"
            className="primary"
            disabled={loading}
            onClick={() => void runCheck()}
          >
            {loading ? tr('Đang kiểm tra…') : tr('Chạy thử luật')}
          </button>
          <button
            type="button"
            disabled={savingRules}
            onClick={() => void handleSaveRules()}
          >
            {savingRules ? tr('Đang lưu…') : tr('Lưu bộ luật')}
          </button>
          <button
            type="button"
            disabled={savingBaseline || !result || (result.regex_errors?.length ?? 0) > 0}
            onClick={() => void handleSaveBaseline()}
          >
            {savingBaseline ? tr('Đang lưu…') : tr('Lưu baseline')}
          </button>
          {(onOpenDiagnostics || onOpenTab) && (
            <button
              type="button"
              onClick={() => (onOpenDiagnostics ? onOpenDiagnostics() : onOpenTab?.('changes'))}
            >
              {tr('Mở chẩn đoán')}
            </button>
          )}
        </div>
      </header>

      {usingLocalPreview && (
        <p
          role="status"
          style={{
            margin: 0,
            padding: '7px 11px',
            borderRadius: 8,
            border: '1px dashed var(--blue)',
            background: 'var(--accent-soft)',
            color: 'var(--color-text)',
            fontSize: 12
          }}
        >
          {tr('Đang chạy ở chế độ xem trước cục bộ trên các khối hiện tại (Engine IPC chưa nối).')}
        </p>
      )}

      {notice && (
        <p
          role="status"
          style={{
            margin: 0,
            padding: '7px 11px',
            borderRadius: 8,
            border: '1px solid color-mix(in srgb, var(--green) 45%, var(--color-border))',
            background: 'var(--success-soft)',
            color: 'var(--green)',
            fontSize: 12
          }}
        >
          {msgText(notice)}
        </p>
      )}

      {loadError && (
        <p
          role="alert"
          aria-label={tr('Lỗi tải bộ luật đã lưu')}
          style={{
            margin: 0,
            padding: '8px 11px',
            borderRadius: 8,
            border: '1px solid color-mix(in srgb, var(--amber) 55%, var(--color-border))',
            background: 'var(--amber-soft)',
            color: 'var(--color-text)',
            fontSize: 12
          }}
        >
          {tr('Không tải được bộ luật đã lưu — đang hiển thị mẫu mặc định: {err}', { err: msgText(loadError) })}
        </p>
      )}

      {error && (
        <p
          role="alert"
          style={{
            margin: 0,
            padding: '8px 11px',
            borderRadius: 8,
            border: '1px solid color-mix(in srgb, var(--color-error-red) 45%, var(--color-border))',
            background: 'var(--error-soft)',
            color: 'var(--color-error-red)',
            fontSize: 12
          }}
        >
          {msgText(error)}
        </p>
      )}

      {/* Lỗi RegExp / ReDoS */}
      {result?.regex_errors && result.regex_errors.length > 0 && (
        <div
          role="alert"
          aria-label={tr('Cảnh báo RegExp / ReDoS')}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: '10px 12px',
            borderRadius: 8,
            border: '1px solid color-mix(in srgb, var(--color-error-red) 50%, var(--color-border))',
            background: 'var(--error-soft)',
            color: 'var(--color-error-red)'
          }}
        >
          <strong>{tr('Phát hiện mẫu RegExp không an toàn hoặc lỗi ReDoS ({n})', { n: result.regex_errors.length })}</strong>
          <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 4 }}>
            {result.regex_errors.map((reErr, i) => (
              <li key={`${reErr.rule_id}:${reErr.field}:${i}`}>
                <span className="mono">{reErr.rule_id}</span> · <code>{reErr.field}</code> (<code>{reErr.pattern}</code>):{' '}
                {reErr.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Cảnh báo Baseline bị vô hiệu / lỗi thời — tuyệt đối KHÔNG hiện "0 vi phạm mới" */}
      {baselineIsInvalidated && baseline && (
        <div
          role="alert"
          aria-label={tr('Cảnh báo baseline lỗi thời')}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '10px 12px',
            borderRadius: 8,
            border: '1px solid color-mix(in srgb, var(--amber) 55%, var(--color-border))',
            background: 'var(--amber-soft)',
            color: 'var(--color-text)'
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: '1 1 300px' }}>
            <strong style={{ color: 'var(--amber)' }}>
              {tr('Baseline bị vô hiệu ({reason}) — Không thể kết luận "0 vi phạm mới"', {
                reason: baseline.invalidatedReason ?? 'stale'
              })}
            </strong>
            <span className="small">{invalidatedReasonText(baseline.invalidatedReason)}</span>
          </div>
          <button
            type="button"
            disabled={savingBaseline}
            onClick={() => void handleSaveBaseline()}
          >
            {tr('Cập nhật baseline mới')}
          </button>
        </div>
      )}

      {/* Bố cục chính: 2 cột trên màn rộng (>=820px), xếp dọc gọn trên 1024x700 */}
      <div
        data-layout={compact ? 'stacked' : 'split'}
        style={{
          display: 'grid',
          gridTemplateColumns: compact ? 'minmax(0, 1fr)' : 'minmax(300px, 0.92fr) minmax(360px, 1.28fr)',
          gap: 12,
          alignItems: 'start',
          minWidth: 0
        }}
      >
        {/* Cột cấu hình bộ luật & phạm vi */}
        <section
          aria-label={tr('Cấu hình bộ luật & phạm vi')}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            padding: 12,
            border: '1px solid var(--color-border)',
            borderRadius: 10,
            background: 'var(--color-surface)',
            minWidth: 0
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <strong>{tr('Bộ luật & Phạm vi lọc')}</strong>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <span className="muted">{tr('Mẫu')}:</span>
              <select
                aria-label={tr('Chọn mẫu luật kiến trúc')}
                value={selectedPreset}
                onChange={(e) => applyPreset(e.target.value)}
                style={{ height: 28, padding: '0 8px', fontSize: 12 }}
              >
                {RULE_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {tr(p.label)}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {/* Phạm vi: focus, reaches, collapsed, granularity */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
              gap: 8,
              padding: 10,
              border: '1px solid var(--color-border)',
              borderRadius: 8,
              background: 'var(--panel)'
            }}
          >
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5 }}>
              <span className="muted">{tr('Tập trung (focus)')}</span>
              <input
                type="text"
                aria-label={tr('Lọc phạm vi focus')}
                placeholder="dir:src/ui"
                value={focus}
                onChange={(e) => setFocus(e.target.value)}
                style={{ height: 28, padding: '0 8px', fontSize: 12 }}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5 }}>
              <span className="muted">{tr('Tới đích (reaches)')}</span>
              <input
                type="text"
                aria-label={tr('Lọc phạm vi reaches')}
                placeholder="dir:src/db"
                value={reaches}
                onChange={(e) => setReaches(e.target.value)}
                style={{ height: 28, padding: '0 8px', fontSize: 12 }}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5, gridColumn: '1 / -1' }}>
              <span className="muted">{tr('Thu gọn khối (collapsed, cách nhau dấu phẩy)')}</span>
              <input
                type="text"
                aria-label={tr('Danh sách khối thu gọn')}
                placeholder="dir:shared, more:"
                value={collapsedText}
                onChange={(e) => setCollapsedText(e.target.value)}
                style={{ height: 28, padding: '0 8px', fontSize: 12 }}
              />
            </label>

            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, gridColumn: '1 / -1' }}>
              <span className="small muted">{tr('Cấp baseline')}:</span>
              {ALL_GRANULARITIES.map((g) => (
                <label key={g} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={granularities.includes(g)}
                    onChange={() => toggleGranularity(g)}
                  />
                  <span>{granularityLabel(g)}</span>
                </label>
              ))}
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, gridColumn: '1 / -1' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={includeIndirect}
                  onChange={(e) => setIncludeIndirect(e.target.checked)}
                />
                <span>{tr('Gồm đường gián tiếp')}</span>
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={reduceDebtOnly}
                  onChange={(e) => setReduceDebtOnly(e.target.checked)}
                />
                <span>{tr('Chế độ chỉ giảm nợ')}</span>
              </label>
            </div>
          </div>

          {/* Danh sách luật hiện hành */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong className="small">{tr('Danh sách luật ({n})', { n: rules.length })}</strong>
              {result && (
                <span className="mono small muted" title={result.rule_set_hash}>
                  hash: {result.rule_set_hash.slice(0, 8)}
                </span>
              )}
            </div>
            {rules.length === 0 ? (
              <p className="muted small" style={{ margin: 0 }}>{tr('Chưa có luật nào. Hãy chọn mẫu hoặc thêm luật mới.')}</p>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
                {rules.map((rule) => {
                  const enabled = rule.enabled !== false
                  return (
                    <li
                      key={rule.id}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                        padding: '8px 10px',
                        border: '1px solid var(--color-border)',
                        borderRadius: 8,
                        background: enabled ? 'var(--panel)' : 'var(--color-surface)',
                        opacity: enabled ? 1 : 0.65
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
                          <input
                            type="checkbox"
                            checked={enabled}
                            aria-label={tr('Bật luật {name}', { name: rule.name ?? rule.id })}
                            onChange={(e) =>
                              setRules((prev) =>
                                prev.map((r) => (r.id === rule.id ? { ...r, enabled: e.target.checked } : r))
                              )
                            }
                          />
                          <span
                            style={{
                              padding: '1px 6px',
                              borderRadius: 999,
                              background: 'var(--accent-soft)',
                              color: 'var(--blue)',
                              fontSize: 10.5,
                              fontWeight: 650,
                              whiteSpace: 'nowrap'
                            }}
                          >
                            {ruleKindLabel(rule.kind)}
                          </span>
                          <strong style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{rule.name ?? rule.id}</strong>
                        </label>
                        <button
                          type="button"
                          className="link small"
                          aria-label={tr('Xoá luật {id}', { id: rule.id })}
                          onClick={() => setRules((prev) => prev.filter((r) => r.id !== rule.id))}
                        >
                          <Icon name="trash" size={13} />
                        </button>
                      </div>
                      <div className="mono small muted" style={{ overflowWrap: 'anywhere' }}>
                        {rule.from?.path && <span>from: /{rule.from.path}/ </span>}
                        {rule.to?.path && <span>→ to: /{rule.to.path}/ </span>}
                        {rule.module?.path && <span>module: /{rule.module.path}/ </span>}
                        {rule.via?.pathNot && <span>viaNot: /{rule.via.pathNot}/ </span>}
                        {rule.direct_only && <span>[{tr('Trực tiếp')}] </span>}
                        {rule.threshold?.maxFanOut !== undefined && <span>maxFanOut={rule.threshold.maxFanOut}</span>}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          {/* Thêm luật mới */}
          <details
            style={{
              padding: '8px 10px',
              border: '1px dashed var(--color-border)',
              borderRadius: 8,
              background: 'var(--panel)'
            }}
          >
            <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 12 }}>
              {tr('+ Thêm luật kiến trúc mới')}
            </summary>
            <div style={{ display: 'grid', gap: 7, marginTop: 8 }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 6 }}>
                <select
                  aria-label={tr('Loại luật mới')}
                  value={newRuleKind}
                  onChange={(e) => setNewRuleKind(e.target.value as ArchRuleKind)}
                  style={{ height: 28, padding: '0 8px', fontSize: 12 }}
                >
                  <option value="forbidden">{tr('Cấm (forbidden)')}</option>
                  <option value="required">{tr('Bắt buộc (required)')}</option>
                  <option value="allowed">{tr('Cho phép (allowed)')}</option>
                  <option value="orphan">{tr('Cô lập (orphan)')}</option>
                  <option value="reachable">{tr('Tới được (reachable)')}</option>
                </select>
                <input
                  type="text"
                  aria-label={tr('Tên luật mới')}
                  placeholder={tr('Tên mô tả luật')}
                  value={newRuleName}
                  onChange={(e) => setNewRuleName(e.target.value)}
                  style={{ height: 28, padding: '0 8px', fontSize: 12 }}
                />
              </div>
              <input
                type="text"
                aria-label={newRuleKind === 'required' ? tr('Regex module.path') : tr('Regex from.path')}
                placeholder={newRuleKind === 'required' ? 'module.path (vd: ^src/db/)' : 'from.path (vd: ^src/ui/)'}
                value={newRuleFromPath}
                onChange={(e) => setNewRuleFromPath(e.target.value)}
                style={{ height: 28, padding: '0 8px', fontSize: 12 }}
              />
              {newRuleKind === 'required' ? (
                <input
                  type="text"
                  aria-label={tr('Regex via.pathNot')}
                  placeholder="via.pathNot (vd: ^src/legacy/)"
                  value={newRuleViaPathNot}
                  onChange={(e) => setNewRuleViaPathNot(e.target.value)}
                  style={{ height: 28, padding: '0 8px', fontSize: 12 }}
                />
              ) : (
                <input
                  type="text"
                  aria-label={tr('Regex to.path')}
                  placeholder="to.path (vd: ^src/db/)"
                  value={newRuleToPath}
                  onChange={(e) => setNewRuleToPath(e.target.value)}
                  style={{ height: 28, padding: '0 8px', fontSize: 12 }}
                />
              )}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                {newRuleKind === 'forbidden' ? (
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={newRuleDirectOnly}
                      onChange={(e) => setNewRuleDirectOnly(e.target.checked)}
                    />
                    <span>{tr('Chỉ cạnh trực tiếp')}</span>
                  </label>
                ) : (
                  <span />
                )}
                <button type="button" onClick={handleAddRule}>
                  {tr('Thêm luật')}
                </button>
              </div>
            </div>
          </details>
        </section>

        {/* Cột kết quả vi phạm & so sánh Baseline */}
        <section
          aria-label={tr('Kết quả kiểm tra & So sánh baseline')}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            padding: 12,
            border: '1px solid var(--color-border)',
            borderRadius: 10,
            background: 'var(--color-surface)',
            minWidth: 0
          }}
        >
          {!result ? (
            <div
              style={{
                padding: '24px 16px',
                textAlign: 'center',
                border: '1px dashed var(--color-border)',
                borderRadius: 8,
                background: 'var(--panel)'
              }}
            >
              <p className="muted" style={{ margin: '0 0 10px' }}>
                {tr('Chọn bộ luật hoặc chỉnh phạm vi rồi bấm "Chạy thử luật" để kiểm tra vi phạm ở cả 3 cấp Tệp / Thư mục / Khối.')}
              </p>
              <button type="button" className="primary" onClick={() => void runCheck()}>
                {tr('Chạy thử luật ngay')}
              </button>
            </div>
          ) : (
            <>
              {/* 4 nhóm so sánh Baseline: Mới / Tồn đọng / Đã hết / Lỗi thời */}
              <div
                role="group"
                aria-label={tr('So sánh baseline 4 nhóm')}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(115px, 1fr))',
                  gap: 8
                }}
              >
                <button
                  type="button"
                  aria-pressed={baselineBucket === 'new'}
                  onClick={() => setBaselineBucket((b) => (b === 'new' ? 'all' : 'new'))}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-start',
                    gap: 2,
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: baselineBucket === 'new' ? '1.5px solid var(--color-error-red)' : '1px solid var(--color-border)',
                    background: baselineIsInvalidated ? 'var(--panel)' : 'var(--error-soft)',
                    textAlign: 'left'
                  }}
                >
                  <span className="small muted">{tr('Mới')}</span>
                  <strong style={{ fontSize: 16, color: baselineIsInvalidated ? 'var(--color-muted)' : 'var(--color-error-red)' }}>
                    {baselineIsInvalidated
                      ? tr('Chưa so được')
                      : baseline
                        ? formatNumber(baseline.new.length)
                        : formatNumber(result.violations.length)}
                  </strong>
                </button>

                <button
                  type="button"
                  aria-pressed={baselineBucket === 'existing'}
                  onClick={() => setBaselineBucket((b) => (b === 'existing' ? 'all' : 'existing'))}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-start',
                    gap: 2,
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: baselineBucket === 'existing' ? '1.5px solid var(--amber)' : '1px solid var(--color-border)',
                    background: 'var(--amber-soft)',
                    textAlign: 'left'
                  }}
                >
                  <span className="small muted">{tr('Tồn đọng')}</span>
                  <strong style={{ fontSize: 16, color: 'var(--amber)' }}>
                    {baselineIsInvalidated ? '—' : formatNumber(baseline?.existing.length ?? 0)}
                  </strong>
                </button>

                <button
                  type="button"
                  aria-pressed={baselineBucket === 'resolved'}
                  onClick={() => setBaselineBucket((b) => (b === 'resolved' ? 'all' : 'resolved'))}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-start',
                    gap: 2,
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: baselineBucket === 'resolved' ? '1.5px solid var(--green)' : '1px solid var(--color-border)',
                    background: 'var(--success-soft)',
                    textAlign: 'left'
                  }}
                >
                  <span className="small muted">{tr('Đã hết')}</span>
                  <strong style={{ fontSize: 16, color: 'var(--green)' }}>
                    {baselineIsInvalidated ? '—' : formatNumber(baseline?.resolved.length ?? 0)}
                  </strong>
                </button>

                <button
                  type="button"
                  aria-pressed={baselineBucket === 'stale'}
                  onClick={() => setBaselineBucket((b) => (b === 'stale' ? 'all' : 'stale'))}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-start',
                    gap: 2,
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: baselineIsInvalidated ? '1.5px solid var(--amber)' : '1px solid var(--color-border)',
                    background: baselineIsInvalidated ? 'var(--amber-soft)' : 'var(--panel)',
                    textAlign: 'left'
                  }}
                >
                  <span className="small muted">{tr('Lỗi thời')}</span>
                  <strong style={{ fontSize: 14, color: baselineIsInvalidated ? 'var(--amber)' : 'var(--color-muted)' }}>
                    {baselineIsInvalidated ? tr('Có (vô hiệu)') : tr('Không')}
                  </strong>
                </button>
              </div>

              {/* Bộ lọc 3 cấp độ: Tệp / Thư mục / Khối */}
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8
                }}
              >
                <div className="arch-mode-switch" role="group" aria-label={tr('Lọc theo cấp độ vi phạm')}>
                  <button
                    type="button"
                    className="arch-mode-btn"
                    aria-pressed={granFilter === 'all'}
                    onClick={() => setGranFilter('all')}
                  >
                    {tr('Tất cả')} ({formatNumber(bucketedViolations.length)})
                  </button>
                  <button
                    type="button"
                    className="arch-mode-btn"
                    aria-pressed={granFilter === 'file'}
                    onClick={() => setGranFilter('file')}
                  >
                    {tr('Tệp')} ({formatNumber(granularityCounts.file)})
                  </button>
                  <button
                    type="button"
                    className="arch-mode-btn"
                    aria-pressed={granFilter === 'folder'}
                    onClick={() => setGranFilter('folder')}
                  >
                    {tr('Thư mục')} ({formatNumber(granularityCounts.folder)})
                  </button>
                  <button
                    type="button"
                    className="arch-mode-btn"
                    aria-pressed={granFilter === 'block'}
                    onClick={() => setGranFilter('block')}
                  >
                    {tr('Khối')} ({formatNumber(granularityCounts.block)})
                  </button>
                </div>

                {baselineBucket !== 'all' && (
                  <button type="button" className="link small" onClick={() => setBaselineBucket('all')}>
                    {tr('Hiện tất cả nhóm baseline')}
                  </button>
                )}
              </div>

              {/* Danh sách vi phạm */}
              {displayedViolations.length === 0 ? (
                <p className="muted" style={{ margin: '6px 0' }}>
                  {baselineIsInvalidated
                    ? tr('Baseline đã vô hiệu — hiển thị {n} vi phạm hiện tại ở mục Tất cả.', { n: result.violations.length })
                    : baselineBucket === 'stale'
                      ? tr('Baseline hiện đang hợp lệ — không có vi phạm lỗi thời.')
                      : tr('Không có vi phạm nào trong nhóm đang chọn.')}
                </p>
              ) : (
                <ul
                  aria-label={tr('Danh sách vi phạm luật kiến trúc')}
                  style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 8 }}
                >
                  {displayedViolations.map(({ item: v, bucket }) => {
                    const bucketLabel =
                      bucket === 'new'
                        ? tr('Mới')
                        : bucket === 'existing'
                          ? tr('Tồn đọng')
                          : bucket === 'resolved'
                            ? tr('Đã hết')
                            : tr('Hiện tại')
                    const bucketBg =
                      bucket === 'new'
                        ? 'var(--error-soft)'
                        : bucket === 'existing'
                          ? 'var(--amber-soft)'
                          : bucket === 'resolved'
                            ? 'var(--success-soft)'
                            : 'var(--panel)'
                    const bucketColor =
                      bucket === 'new'
                        ? 'var(--color-error-red)'
                        : bucket === 'existing'
                          ? 'var(--amber)'
                          : bucket === 'resolved'
                            ? 'var(--green)'
                            : 'var(--color-muted)'

                    return (
                      <li
                        key={`${bucket}:${v.stable_id}`}
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 5,
                          padding: '9px 11px',
                          border: '1px solid var(--color-border)',
                          borderLeft: `3.5px solid ${v.severity === 'error' ? 'var(--color-error-red)' : v.severity === 'warning' ? 'var(--amber)' : 'var(--blue)'}`,
                          borderRadius: 8,
                          background: 'var(--panel)'
                        }}
                      >
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                          <span
                            style={{
                              padding: '1px 7px',
                              borderRadius: 999,
                              background: bucketBg,
                              color: bucketColor,
                              fontSize: 10.5,
                              fontWeight: 650
                            }}
                          >
                            {bucketLabel}
                          </span>
                          <span
                            style={{
                              padding: '1px 7px',
                              borderRadius: 999,
                              border: '1px solid var(--color-border)',
                              background: 'var(--color-surface)',
                              fontSize: 10.5,
                              fontWeight: 600
                            }}
                          >
                            {granularityLabel(v.granularity)}
                          </span>
                          <span className="severity-pill" data-severity={v.severity === 'error' ? 'high' : v.severity === 'warning' ? 'medium' : 'low'}>
                            {severityLabel(v.severity)}
                          </span>
                          <span className="mono small muted">{ruleKindLabel(v.rule_kind)} · {v.rule_id}</span>
                        </div>

                        <strong style={{ fontSize: 12.5, overflowWrap: 'anywhere' }}>{v.message}</strong>
                        {v.reason && <span className="small muted">{v.reason}</span>}

                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                          {(v.from_file || v.from_id) && (
                            <button
                              type="button"
                              className="link mono small"
                              style={{ padding: 0, textAlign: 'left', overflowWrap: 'anywhere' }}
                              onClick={() => openViolationSource(v)}
                            >
                              {v.from_file ? breakablePath(v.from_file) : v.from_block ?? v.from_folder ?? v.from_id}
                            </button>
                          )}
                          {(v.to_file || v.to_folder || v.to_block) && (
                            <>
                              <span className="muted small">→</span>
                              {v.to_file && onOpenCode ? (
                                <button
                                  type="button"
                                  className="link mono small"
                                  style={{ padding: 0, textAlign: 'left', overflowWrap: 'anywhere' }}
                                  onClick={() => {
                                    if (v.to_file) onOpenCode(v.to_file, 1)
                                  }}
                                >
                                  {breakablePath(v.to_file)}
                                </button>
                              ) : (
                                <span className="mono small muted" style={{ overflowWrap: 'anywhere' }}>
                                  {v.to_file ? breakablePath(v.to_file) : v.to_block ?? v.to_folder}
                                </span>
                              )}
                            </>
                          )}
                          {v.evidence_path && v.evidence_path.length > 0 && (
                            <span className="small muted">
                              {tr('Đường dẫn')}: {v.evidence_path.join(' → ')}
                            </span>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </>
          )}
        </section>
      </div>
    </section>
  )
}
