import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LspDiagnostic } from '@nexgraph/contracts/api'
import type {
  DiagnosticEvidenceOrigin,
  DiagnosticOrigin,
  DiagnosticRange,
  DiagnosticSeverity,
  UnifiedDiagnosticItem,
  UnifiedDiagnosticsResult
} from '@nexgraph/contracts/m3-analysis'

export const ALL_DIAGNOSTIC_ORIGINS: readonly DiagnosticOrigin[] = [
  'lsp',
  'scip',
  'parser',
  'ast_rule',
  'sarif',
  'lint'
]

const SEVERITY_ORDER: Record<DiagnosticSeverity, number> = {
  error: 0,
  warning: 1,
  info: 2,
  hint: 3
}

const DEFAULT_MAX_ITEMS = 2000

export interface RawDiagnosticEntry {
  origin: DiagnosticOrigin
  file: string
  range: {
    start_line: number
    start_col?: number
    end_line?: number
    end_col?: number
  }
  severity?: DiagnosticSeverity | number | null
  rule_id?: string | null
  code?: string | number | null
  message: string
  revision?: string | null
  stale?: boolean
  raw_uri?: string | null
  enclosing_symbol?: {
    id?: string | null
    label: string
    kind?: string | null
  } | null
}

export interface MergeDiagnosticsOptions {
  projectRoot?: string
  currentRevision?: string | null
  scope?: string
  sources?: readonly DiagnosticOrigin[]
  includeStale?: boolean
  includeOutOfScope?: boolean
  adapterLimitations?: UnifiedDiagnosticsResult['adapter_limitations']
  maxItems?: number
}

export function normalizeDiagnosticSeverity(severity?: DiagnosticSeverity | number | null): DiagnosticSeverity {
  if (severity === 'error' || severity === 'warning' || severity === 'info' || severity === 'hint') {
    return severity
  }
  if (severity === 1) return 'error'
  if (severity === 2) return 'warning'
  if (severity === 3) return 'info'
  if (severity === 4) return 'hint'
  return 'warning'
}

export function normalizeDiagnosticRange(range: RawDiagnosticEntry['range']): DiagnosticRange {
  const startLine = Math.max(1, Math.trunc(Number.isFinite(range.start_line) ? range.start_line : 1))
  const startCol = Math.max(1, Math.trunc(Number.isFinite(range.start_col) ? (range.start_col ?? 1) : 1))
  const endLine = Math.max(startLine, Math.trunc(Number.isFinite(range.end_line) ? (range.end_line ?? startLine) : startLine))
  const rawEndCol = Math.max(1, Math.trunc(Number.isFinite(range.end_col) ? (range.end_col ?? startCol) : startCol))
  const endCol = endLine === startLine ? Math.max(startCol, rawEndCol) : rawEndCol
  return {
    start_line: startLine,
    start_col: startCol,
    end_line: endLine,
    end_col: endCol
  }
}

function safeRealpath(target: string): string {
  try {
    return realpathSync.native(target)
  } catch {
    return resolve(target)
  }
}

/**
 * Chuẩn hoá URI/đường dẫn về đường dẫn tương đối POSIX trong gốc dự án.
 * Chặn traversal (`..`), null byte, URI ngoài root và chuẩn hoá dấu gạch chéo.
 */
export function normalizeDiagnosticUri(
  projectRoot: string | undefined,
  rawPathOrUri: string
): { file: string; inScope: boolean; rawUri: string | null } {
  const trimmed = rawPathOrUri.trim()
  if (!trimmed || trimmed.includes('\0')) {
    return { file: trimmed, inScope: false, rawUri: trimmed || null }
  }

  let candidate = trimmed
  let rawUri: string | null = null
  if (/^file:\/\//i.test(trimmed)) {
    rawUri = trimmed
    try {
      const url = new URL(trimmed)
      if (url.protocol !== 'file:' || url.search || url.hash) {
        return { file: trimmed, inScope: false, rawUri }
      }
      candidate = fileURLToPath(url)
    } catch {
      return { file: trimmed, inScope: false, rawUri }
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return { file: trimmed, inScope: false, rawUri: trimmed }
  }

  const normalizedSlashes = candidate.replace(/\\/g, '/')
  if (!projectRoot) {
    if (normalizedSlashes.startsWith('/') || /^[A-Za-z]:\//.test(normalizedSlashes)) {
      return { file: normalizedSlashes, inScope: false, rawUri }
    }
    const cleanParts = normalizedSlashes.replace(/^\.\//, '').split('/').filter(Boolean)
    if (cleanParts.length === 0 || cleanParts.some((p) => p === '..' || p === '.')) {
      return { file: normalizedSlashes, inScope: false, rawUri }
    }
    return { file: cleanParts.join('/'), inScope: true, rawUri }
  }

  const normRoot = resolve(projectRoot)
  const realRoot = safeRealpath(normRoot)
  const isWindowsDrive = /^[A-Za-z]:\//.test(normalizedSlashes)
  if (isWindowsDrive && process.platform !== 'win32') {
    return { file: normalizedSlashes, inScope: false, rawUri }
  }
  const isAbs = isAbsolute(normalizedSlashes) || isWindowsDrive
  const targetAbs = isAbs ? resolve(candidate) : resolve(normRoot, normalizedSlashes)
  const relFromRoot = relative(normRoot, targetAbs)

  const checkRel = (rel: string): string | null => {
    if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
      return null
    }
    return rel.split(sep).join('/')
  }

  const directRel = checkRel(relFromRoot)
  const realTarget = safeRealpath(targetAbs)
  const realRel = checkRel(relative(realRoot, realTarget))
  if (!realRel) {
    return { file: normalizedSlashes, inScope: false, rawUri }
  }
  // Cho phép projectRoot nằm dưới symlink/junction (VD: /var -> /private/var hoặc NTFS junction)
  // khi đường dẫn thật nằm trong realRoot, tương đồng với `protocol.ts:projectFile`.
  if (!directRel && !checkRel(relative(realRoot, targetAbs))) {
    return { file: normalizedSlashes, inScope: false, rawUri }
  }

  return { file: realRel, inScope: true, rawUri }
}

/** Chuyển danh sách `LspDiagnostic` 0-based từ `LspManager` sang chuẩn đầu vào hợp nhất 1-based. */
export function lspDiagnosticsToEntries(
  projectRoot: string,
  byFile: ReadonlyArray<{ file: string; diagnostics: readonly LspDiagnostic[] }>,
  revision: string | null = null
): RawDiagnosticEntry[] {
  const out: RawDiagnosticEntry[] = []
  for (const group of byFile) {
    const norm = normalizeDiagnosticUri(projectRoot, group.file)
    for (const diag of group.diagnostics) {
      const startLine = Math.max(1, (diag.range?.start?.line ?? 0) + 1)
      const startCol = Math.max(1, (diag.range?.start?.character ?? 0) + 1)
      const endLine = Math.max(startLine, (diag.range?.end?.line ?? 0) + 1)
      const endCol = Math.max(1, (diag.range?.end?.character ?? 0) + 1)
      const ruleId = diag.code !== undefined && diag.code !== null
        ? String(diag.code)
        : (diag.source ? diag.source : null)
      out.push({
        origin: 'lsp',
        file: norm.inScope ? norm.file : group.file,
        range: {
          start_line: startLine,
          start_col: startCol,
          end_line: endLine,
          end_col: endLine === startLine ? Math.max(startCol, endCol) : endCol
        },
        severity: normalizeDiagnosticSeverity(diag.severity),
        rule_id: ruleId,
        code: diag.code ?? null,
        message: diag.message,
        revision,
        raw_uri: norm.rawUri
      })
    }
  }
  return out
}

function mapSarifLevel(level: unknown): DiagnosticSeverity {
  if (level === 'error') return 'error'
  if (level === 'warning') return 'warning'
  if (level === 'note') return 'info'
  if (level === 'none') return 'hint'
  return 'warning'
}

/**
 * Đọc kết quả SARIF 2.1.0 ngoại tuyến an toàn (chỉ đọc JSON có giới hạn, không tải URI ngoài).
 */
export function parseSarifToEntries(
  sarif: unknown,
  projectRoot?: string,
  opts: { revision?: string | null; maxResults?: number } = {}
): RawDiagnosticEntry[] {
  if (!sarif || typeof sarif !== 'object' || Array.isArray(sarif)) return []
  const runs = (sarif as { runs?: unknown }).runs
  if (!Array.isArray(runs)) return []
  const cap = Math.max(1, Math.min(opts.maxResults ?? DEFAULT_MAX_ITEMS, 5000))
  const out: RawDiagnosticEntry[] = []

  for (const run of runs) {
    if (!run || typeof run !== 'object' || Array.isArray(run)) continue
    const rec = run as Record<string, unknown>
    const vcs = Array.isArray(rec.versionControlProvenance) ? rec.versionControlProvenance : []
    const firstVcs = vcs[0] && typeof vcs[0] === 'object' ? (vcs[0] as Record<string, unknown>) : null
    const runRevision = typeof firstVcs?.revisionId === 'string' && firstVcs.revisionId.trim()
      ? firstVcs.revisionId.trim()
      : (opts.revision ?? null)

    const results = Array.isArray(rec.results) ? rec.results : []
    for (const item of results) {
      if (out.length >= cap) return out
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const r = item as Record<string, unknown>
      const msgObj = r.message && typeof r.message === 'object' ? (r.message as Record<string, unknown>) : null
      const message = typeof msgObj?.text === 'string' ? msgObj.text.trim() : ''
      if (!message) continue
      const ruleId = typeof r.ruleId === 'string' && r.ruleId.trim() ? r.ruleId.trim() : null
      const locations = Array.isArray(r.locations) ? r.locations : []
      const firstLoc = locations[0] && typeof locations[0] === 'object' ? (locations[0] as Record<string, unknown>) : null
      const phys = firstLoc?.physicalLocation && typeof firstLoc.physicalLocation === 'object'
        ? (firstLoc.physicalLocation as Record<string, unknown>)
        : null
      const artifact = phys?.artifactLocation && typeof phys.artifactLocation === 'object'
        ? (phys.artifactLocation as Record<string, unknown>)
        : null
      const rawUri = typeof artifact?.uri === 'string' ? artifact.uri : ''
      if (!rawUri) continue
      const region = phys?.region && typeof phys.region === 'object'
        ? (phys.region as Record<string, unknown>)
        : null
      const startLine = typeof region?.startLine === 'number' ? region.startLine : 1
      const startCol = typeof region?.startColumn === 'number' ? region.startColumn : 1
      const endLine = typeof region?.endLine === 'number' ? region.endLine : startLine
      const endCol = typeof region?.endColumn === 'number' ? region.endColumn : startCol
      const norm = normalizeDiagnosticUri(projectRoot, rawUri)

      out.push({
        origin: 'sarif',
        file: norm.inScope ? norm.file : rawUri,
        range: {
          start_line: startLine,
          start_col: startCol,
          end_line: endLine,
          end_col: endCol
        },
        severity: mapSarifLevel(r.level),
        rule_id: ruleId,
        code: ruleId,
        message,
        revision: runRevision,
        raw_uri: rawUri
      })
    }
  }
  return out
}

function findingMergeKey(
  file: string,
  range: DiagnosticRange,
  ruleId: string | null,
  message: string
): string {
  const loc = `${range.start_line}:${range.start_col}-${range.end_line}:${range.end_col}`
  const rulePart = ruleId ? `rule:${ruleId}` : `msg:${message.trim().toLowerCase()}`
  return `${file}::${loc}::${rulePart}`
}

function stableFindingId(key: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    h = Math.imul(h ^ key.charCodeAt(i), 0x01000193) >>> 0
  }
  return `diag-${h.toString(16).padStart(8, '0')}`
}

/**
 * Hợp nhất chẩn đoán đa nguồn (`lsp`, `scip`, `parser`, `ast_rule`, `sarif`, `lint`).
 * - Giữ nguyên toàn bộ `origins` và `source_evidences` khi gộp cùng vị trí + cùng rule.
 * - Tách riêng hai rule khác nhau tại cùng vị trí.
 * - Bộ lọc `sources` chỉ lọc kết quả hiển thị, KHÔNG ghi đè mất bằng chứng từ các nguồn khác.
 */
export function mergeMultiSourceDiagnostics(
  entries: readonly RawDiagnosticEntry[],
  opts: MergeDiagnosticsOptions = {}
): UnifiedDiagnosticsResult {
  const currentRevision = opts.currentRevision ?? null
  const includeStale = opts.includeStale ?? true
  const includeOutOfScope = opts.includeOutOfScope ?? true
  const maxItems = Math.max(1, Math.min(opts.maxItems ?? DEFAULT_MAX_ITEMS, 5000))

  const mergedMap = new Map<string, UnifiedDiagnosticItem>()

  for (const entry of entries) {
    const normPath = normalizeDiagnosticUri(opts.projectRoot, entry.file)
    if (!normPath.inScope && !includeOutOfScope) continue

    const file = normPath.inScope ? normPath.file : entry.file.replace(/\\/g, '/')
    const range = normalizeDiagnosticRange(entry.range)
    const ruleId = entry.rule_id?.trim()
      ? entry.rule_id.trim()
      : (entry.code !== undefined && entry.code !== null && String(entry.code).trim()
          ? String(entry.code).trim()
          : null)
    const severity = normalizeDiagnosticSeverity(entry.severity)
    const isStale = Boolean(entry.stale) || (Boolean(currentRevision) && Boolean(entry.revision) && entry.revision !== currentRevision)
    const status: UnifiedDiagnosticItem['working_tree_status'] = !normPath.inScope
      ? 'out_of_scope'
      : isStale ? 'stale' : 'current'

    const evidence: DiagnosticEvidenceOrigin = {
      origin: entry.origin,
      rule_id: ruleId,
      ...(entry.code !== undefined ? { code: entry.code } : {}),
      message: entry.message,
      severity,
      ...(entry.revision !== undefined ? { revision: entry.revision } : {}),
      stale: isStale,
      ...(entry.raw_uri ?? normPath.rawUri ? { raw_uri: entry.raw_uri ?? normPath.rawUri } : {})
    }

    const key = findingMergeKey(file, range, ruleId, entry.message)
    const existing = mergedMap.get(key)
    if (!existing) {
      mergedMap.set(key, {
        id: stableFindingId(key),
        file,
        range,
        severity,
        rule_id: ruleId,
        message: entry.message,
        origins: [entry.origin],
        source_evidences: [evidence],
        ...(entry.enclosing_symbol ? { enclosing_symbol: entry.enclosing_symbol } : {}),
        stale: isStale,
        working_tree_status: status
      })
      continue
    }

    if (!existing.origins.includes(entry.origin)) {
      existing.origins = [...existing.origins, entry.origin]
    }
    const dupEvidence = existing.source_evidences.some(
      (ev) => ev.origin === evidence.origin && ev.rule_id === evidence.rule_id && ev.message === evidence.message
    )
    if (!dupEvidence) {
      existing.source_evidences = [...existing.source_evidences, evidence]
    }
    if (SEVERITY_ORDER[severity] < SEVERITY_ORDER[existing.severity]) {
      existing.severity = severity
      existing.message = entry.message
    }
    if (!existing.enclosing_symbol && entry.enclosing_symbol) {
      existing.enclosing_symbol = entry.enclosing_symbol
    }
    // Chỉ coi là current nếu có ít nhất một bằng chứng không stale và trong scope
    if (existing.working_tree_status === 'stale' && status === 'current') {
      existing.stale = false
      existing.working_tree_status = 'current'
    }
  }

  const allMerged = [...mergedMap.values()].sort((a, b) =>
    a.file.localeCompare(b.file) ||
    a.range.start_line - b.range.start_line ||
    a.range.start_col - b.range.start_col ||
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    (a.rule_id ?? '').localeCompare(b.rule_id ?? '') ||
    a.id.localeCompare(b.id)
  )

  const countsByOrigin: Partial<Record<DiagnosticOrigin, number>> = {}
  for (const item of allMerged) {
    for (const origin of item.origins) {
      countsByOrigin[origin] = (countsByOrigin[origin] ?? 0) + 1
    }
  }

  const sourceSet = opts.sources && opts.sources.length > 0 ? new Set(opts.sources) : null
  const filtered = allMerged.filter((item) => {
    if (!includeStale && item.working_tree_status === 'stale') return false
    if (sourceSet && !item.origins.some((origin) => sourceSet.has(origin))) return false
    return true
  })

  const truncated = filtered.length > maxItems
  const items = truncated ? filtered.slice(0, maxItems) : filtered

  const countsBySeverity: Record<DiagnosticSeverity, number> = {
    error: 0,
    warning: 0,
    info: 0,
    hint: 0
  }
  for (const item of items) {
    countsBySeverity[item.severity] += 1
  }

  return {
    scope: opts.scope ?? 'project',
    revision: currentRevision,
    items,
    counts_by_origin: countsByOrigin,
    counts_by_severity: countsBySeverity,
    adapter_limitations: opts.adapterLimitations ?? [],
    truncated
  }
}
