import type { LspDiagnostic } from '@nexgraph/contracts/api'
import type {
  DiagnosticEvidenceOrigin,
  DiagnosticOrigin,
  DiagnosticRange,
  DiagnosticSeverity,
  UnifiedDiagnosticItem,
  UnifiedDiagnosticsResult
} from '@nexgraph/contracts/m3-analysis'
import { useMemo, useSyncExternalStore } from 'react'

type DiagnosticEvent = { projectId: string; file: string; diagnostics: LspDiagnostic[] }
const empty: Record<string, LspDiagnostic[]> = {}
const emptyFile: LspDiagnostic[] = []
const projects = new Map<string, Record<string, LspDiagnostic[]>>()
const listeners = new Set<() => void>()
const eventListeners = new Set<(event: DiagnosticEvent) => void>()
let off: (() => void) | undefined
let mounts = 0
let readOpenBuffer: ((projectId: string, file: string) => string | null) | null = null

/** Đăng ký hàm đọc nội dung bộ đệm đang mở trong Monaco để tránh ghi đè buffer chưa lưu khi làm mới chẩn đoán. */
export function registerOpenBufferReader(reader: ((projectId: string, file: string) => string | null) | null): void {
  readOpenBuffer = reader
}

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

export interface RendererDiagnosticInput {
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

type OriginBucket = {
  entries: RendererDiagnosticInput[]
  revision: string | null
  limitation?: { available: boolean; reason?: string | null }
}

type ProjectMultiSourceState = {
  version: number
  currentRevision: string | null
  byOrigin: Partial<Record<DiagnosticOrigin, OriginBucket>>
}

const multiSourceProjects = new Map<string, ProjectMultiSourceState>()
const multiListeners = new Set<() => void>()

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const subscribeMulti = (listener: () => void) => {
  multiListeners.add(listener)
  return () => { multiListeners.delete(listener) }
}

function notifyMulti() {
  for (const listener of multiListeners) listener()
}

function ensureMultiProject(projectId: string): ProjectMultiSourceState {
  let state = multiSourceProjects.get(projectId)
  if (!state) {
    state = { version: 0, currentRevision: null, byOrigin: {} }
    multiSourceProjects.set(projectId, state)
  }
  return state
}

function normalizeSeverity(severity?: DiagnosticSeverity | number | null): DiagnosticSeverity {
  if (severity === 'error' || severity === 'warning' || severity === 'info' || severity === 'hint') {
    return severity
  }
  if (severity === 1) return 'error'
  if (severity === 2) return 'warning'
  if (severity === 3) return 'info'
  if (severity === 4) return 'hint'
  return 'warning'
}

function normalizeRange(range: RendererDiagnosticInput['range']): DiagnosticRange {
  const startLine = Math.max(1, Math.trunc(Number.isFinite(range.start_line) ? range.start_line : 1))
  const startCol = Math.max(1, Math.trunc(Number.isFinite(range.start_col) ? (range.start_col ?? 1) : 1))
  const endLine = Math.max(startLine, Math.trunc(Number.isFinite(range.end_line) ? (range.end_line ?? startLine) : startLine))
  const rawEndCol = Math.max(1, Math.trunc(Number.isFinite(range.end_col) ? (range.end_col ?? startCol) : startCol))
  const endCol = endLine === startLine ? Math.max(startCol, rawEndCol) : rawEndCol
  return { start_line: startLine, start_col: startCol, end_line: endLine, end_col: endCol }
}

function normalizeRendererFile(rawPathOrUri: string): { file: string; inScope: boolean; rawUri: string | null } {
  const trimmed = rawPathOrUri.trim()
  if (!trimmed || trimmed.includes('\0')) {
    return { file: trimmed, inScope: false, rawUri: trimmed || null }
  }
  let candidate = trimmed
  let rawUri: string | null = null
  if (/^file:\/\//i.test(trimmed)) {
    rawUri = trimmed
    candidate = trimmed.replace(/^file:\/\/\/?/i, '')
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return { file: trimmed, inScope: false, rawUri: trimmed }
  }
  const slashed = candidate.replace(/\\/g, '/')
  if (slashed.startsWith('/') || /^[A-Za-z]:\//.test(slashed)) {
    return { file: slashed, inScope: false, rawUri }
  }
  const parts = slashed.replace(/^\.\//, '').split('/').filter(Boolean)
  if (parts.length === 0 || parts.some((p) => p === '..' || p === '.')) {
    return { file: slashed, inScope: false, rawUri }
  }
  return { file: parts.join('/'), inScope: true, rawUri }
}

function mergeKey(file: string, range: DiagnosticRange, ruleId: string | null, message: string): string {
  const loc = `${range.start_line}:${range.start_col}-${range.end_line}:${range.end_col}`
  const rulePart = ruleId ? `rule:${ruleId}` : `msg:${message.trim().toLowerCase()}`
  return `${file}::${loc}::${rulePart}`
}

function stableId(key: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    h = Math.imul(h ^ key.charCodeAt(i), 0x01000193) >>> 0
  }
  return `diag-${h.toString(16).padStart(8, '0')}`
}

function lspEventsToInputs(
  file: string,
  diagnostics: readonly LspDiagnostic[],
  revision: string | null = null
): RendererDiagnosticInput[] {
  return diagnostics.map((diag) => {
    const startLine = Math.max(1, (diag.range?.start?.line ?? 0) + 1)
    const startCol = Math.max(1, (diag.range?.start?.character ?? 0) + 1)
    const endLine = Math.max(startLine, (diag.range?.end?.line ?? 0) + 1)
    const endCol = Math.max(1, (diag.range?.end?.character ?? 0) + 1)
    const ruleId = diag.code !== undefined && diag.code !== null
      ? String(diag.code)
      : (diag.source ? diag.source : null)
    return {
      origin: 'lsp',
      file,
      range: {
        start_line: startLine,
        start_col: startCol,
        end_line: endLine,
        end_col: endLine === startLine ? Math.max(startCol, endCol) : endCol
      },
      severity: normalizeSeverity(diag.severity),
      rule_id: ruleId,
      code: diag.code ?? null,
      message: diag.message,
      revision
    }
  })
}

/**
 * Hợp nhất chẩn đoán đa nguồn phía renderer, bảo toàn mọi `origins` và `source_evidences`
 * khi lọc theo nguồn (`sources`), và tách riêng hai rule khác mã tại cùng vị trí.
 */
export function mergeRendererDiagnostics(
  entries: readonly RendererDiagnosticInput[],
  opts: {
    scope?: string
    currentRevision?: string | null
    sources?: readonly DiagnosticOrigin[]
    file?: string
    includeStale?: boolean
    adapterLimitations?: UnifiedDiagnosticsResult['adapter_limitations']
    maxItems?: number
  } = {}
): UnifiedDiagnosticsResult {
  const currentRevision = opts.currentRevision ?? null
  const includeStale = opts.includeStale ?? true
  const maxItems = Math.max(1, Math.min(opts.maxItems ?? 2000, 5000))
  const mergedMap = new Map<string, UnifiedDiagnosticItem>()

  for (const entry of entries) {
    const normPath = normalizeRendererFile(entry.file)
    const file = normPath.file
    const range = normalizeRange(entry.range)
    const ruleId = entry.rule_id?.trim()
      ? entry.rule_id.trim()
      : (entry.code !== undefined && entry.code !== null && String(entry.code).trim()
          ? String(entry.code).trim()
          : null)
    const severity = normalizeSeverity(entry.severity)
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

    const key = mergeKey(file, range, ruleId, entry.message)
    const existing = mergedMap.get(key)
    if (!existing) {
      mergedMap.set(key, {
        id: stableId(key),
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
  const fileFilter = opts.file ? normalizeRendererFile(opts.file).file : null
  const filtered = allMerged.filter((item) => {
    if (fileFilter && item.file !== fileFilter) return false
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
    scope: opts.scope ?? (fileFilter ? `file:${fileFilter}` : 'project'),
    revision: currentRevision,
    items,
    counts_by_origin: countsByOrigin,
    counts_by_severity: countsBySeverity,
    adapter_limitations: opts.adapterLimitations ?? [],
    truncated
  }
}

/**
 * Khử trùng lặp kết quả chẩn đoán hợp nhất (đặc biệt khi main + engine trả 2 bản ghi LSP trùng nhau),
 * vẫn bảo toàn mọi nguồn độc lập (`origins` / `source_evidences`) và tính lại `counts_by_origin` / `counts_by_severity`.
 */
export function deduplicateUnifiedDiagnostics(result: UnifiedDiagnosticsResult): UnifiedDiagnosticsResult {
  const normFile = (file: string) => file.replace(/\\/g, '/').replace(/^\.\//, '').trim()
  const normRule = (ruleId?: string | null) =>
    (ruleId ?? '').trim().toLowerCase().replace(/^ts(\d+)$/i, '$1')
  const normMsg = (message: string) => message.trim().replace(/\s+/g, ' ').toLowerCase()

  const mergeInto = (target: UnifiedDiagnosticItem, incoming: UnifiedDiagnosticItem): void => {
    for (const origin of incoming.origins) {
      if (!target.origins.includes(origin)) target.origins.push(origin)
    }
    const existingEv = target.source_evidences
    for (const ev of incoming.source_evidences ?? []) {
      const evRule = normRule(ev.rule_id)
      const evMsg = normMsg(ev.message)
      const dup = existingEv.some(
        (cur) => cur.origin === ev.origin && normRule(cur.rule_id) === evRule && normMsg(cur.message) === evMsg
      )
      if (!dup) existingEv.push(ev)
    }
    if (SEVERITY_ORDER[incoming.severity] < SEVERITY_ORDER[target.severity]) {
      target.severity = incoming.severity
      target.message = incoming.message
    }
    if (!target.rule_id && incoming.rule_id) target.rule_id = incoming.rule_id
    if (!target.enclosing_symbol && incoming.enclosing_symbol) target.enclosing_symbol = incoming.enclosing_symbol
    if (target.working_tree_status === 'stale' && incoming.working_tree_status === 'current') {
      target.stale = false
      target.working_tree_status = 'current'
    }
  }

  const byPrimary = new Map<string, UnifiedDiagnosticItem>()
  for (const item of result.items) {
    const file = normFile(item.file)
    const rule = normRule(item.rule_id)
    const msgKey = normMsg(item.message)
    const loc = `${item.range.start_line}:${item.range.start_col}`
    const key = rule ? `${file}::${loc}::rule:${rule}` : `${file}::${loc}::msg:${msgKey}`
    const cloneEv: DiagnosticEvidenceOrigin[] = []
    for (const ev of item.source_evidences ?? []) {
      const dup = cloneEv.some(
        (cur) => cur.origin === ev.origin && normRule(cur.rule_id) === normRule(ev.rule_id) && normMsg(cur.message) === normMsg(ev.message)
      )
      if (!dup) cloneEv.push({ ...ev })
    }
    const clone: UnifiedDiagnosticItem = {
      ...item,
      file,
      origins: [...new Set(item.origins)],
      source_evidences: cloneEv
    }
    const existing = byPrimary.get(key)
    if (!existing) {
      byPrimary.set(key, clone)
    } else {
      mergeInto(existing, clone)
    }
  }

  // Bước 2: gộp mục thiếu rule_id nếu trùng khít (file, start_line, start_col, message) với mục đã có rule_id.
  const byFileLocMsg = new Map<string, UnifiedDiagnosticItem>()
  const mergedItems: UnifiedDiagnosticItem[] = []
  for (const item of byPrimary.values()) {
    const mKey = `${item.file}::${item.range.start_line}:${item.range.start_col}::${normMsg(item.message)}`
    const prev = byFileLocMsg.get(mKey)
    if (prev && (!prev.rule_id || !item.rule_id || normRule(prev.rule_id) === normRule(item.rule_id))) {
      mergeInto(prev, item)
      continue
    }
    byFileLocMsg.set(mKey, item)
    mergedItems.push(item)
  }

  const countsByOrigin: Partial<Record<DiagnosticOrigin, number>> = {}
  const countsBySeverity: Record<DiagnosticSeverity, number> = { error: 0, warning: 0, info: 0, hint: 0 }
  for (const item of mergedItems) {
    for (const origin of item.origins) {
      countsByOrigin[origin] = (countsByOrigin[origin] ?? 0) + 1
    }
    countsBySeverity[item.severity] = (countsBySeverity[item.severity] ?? 0) + 1
  }

  return {
    ...result,
    items: mergedItems,
    counts_by_origin: countsByOrigin,
    counts_by_severity: countsBySeverity
  }
}

/**
 * Lọc danh sách đã hợp nhất theo tập nguồn mà KHÔNG làm mất các nguồn khác trong `origins`/`source_evidences`.
 */
export function filterUnifiedDiagnosticsByOrigins(
  result: UnifiedDiagnosticsResult,
  origins: readonly DiagnosticOrigin[]
): UnifiedDiagnosticsResult {
  if (origins.length === 0) return result
  const allowed = new Set(origins)
  const items = result.items.filter((item) => item.origins.some((origin) => allowed.has(origin)))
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
    ...result,
    items,
    counts_by_severity: countsBySeverity
  }
}

/** Cập nhật chẩn đoán cho MỘT nguồn cụ thể mà không ghi đè các nguồn khác của dự án. */
export function setDiagnosticsForOrigin(
  projectId: string,
  origin: DiagnosticOrigin,
  entries: readonly Omit<RendererDiagnosticInput, 'origin'>[],
  opts: {
    revision?: string | null
    currentRevision?: string | null
    limitation?: { available: boolean; reason?: string | null }
  } = {}
): void {
  const state = ensureMultiProject(projectId)
  if (opts.currentRevision !== undefined) {
    state.currentRevision = opts.currentRevision
  }
  state.byOrigin[origin] = {
    entries: entries.map((entry) => ({
      ...entry,
      origin,
      revision: entry.revision !== undefined ? entry.revision : (opts.revision ?? null)
    })),
    revision: opts.revision ?? null,
    ...(opts.limitation ? { limitation: opts.limitation } : {})
  }
  state.version += 1
  notifyMulti()
}

export function clearDiagnosticsForOrigin(projectId: string, origin: DiagnosticOrigin): void {
  const state = multiSourceProjects.get(projectId)
  if (!state || !state.byOrigin[origin]) return
  delete state.byOrigin[origin]
  state.version += 1
  notifyMulti()
}

export function getUnifiedDiagnostics(
  projectId: string,
  opts: {
    sources?: readonly DiagnosticOrigin[]
    file?: string
    currentRevision?: string | null
    includeStale?: boolean
  } = {}
): UnifiedDiagnosticsResult {
  const state = multiSourceProjects.get(projectId)
  if (!state) {
    return mergeRendererDiagnostics([], {
      currentRevision: opts.currentRevision ?? null,
      sources: opts.sources,
      file: opts.file,
      includeStale: opts.includeStale
    })
  }
  const allEntries: RendererDiagnosticInput[] = []
  const limitations: UnifiedDiagnosticsResult['adapter_limitations'] = []
  for (const origin of ALL_DIAGNOSTIC_ORIGINS) {
    const bucket = state.byOrigin[origin]
    if (!bucket) continue
    allEntries.push(...bucket.entries)
    if (bucket.limitation) {
      limitations.push({
        origin,
        available: bucket.limitation.available,
        ...(bucket.limitation.reason !== undefined ? { reason: bucket.limitation.reason } : {})
      })
    }
  }
  return mergeRendererDiagnostics(allEntries, {
    currentRevision: opts.currentRevision !== undefined ? opts.currentRevision : state.currentRevision,
    sources: opts.sources,
    file: opts.file,
    includeStale: opts.includeStale,
    adapterLimitations: limitations
  })
}

export function useUnifiedDiagnostics(
  projectId: string,
  opts: {
    sources?: readonly DiagnosticOrigin[]
    file?: string
    currentRevision?: string | null
    includeStale?: boolean
  } = {}
): UnifiedDiagnosticsResult {
  const version = useSyncExternalStore(
    subscribeMulti,
    () => multiSourceProjects.get(projectId)?.version ?? 0,
    () => 0
  )
  const { sources, file, currentRevision, includeStale } = opts
  const sourcesKey = sources?.join(',') ?? ''
  return useMemo(() => {
    const activeSources = sourcesKey ? (sourcesKey.split(',') as DiagnosticOrigin[]) : undefined
    const res = getUnifiedDiagnostics(projectId, {
      sources: activeSources,
      file,
      currentRevision,
      includeStale
    })
    return version >= 0 ? res : res
  }, [version, projectId, sourcesKey, file, currentRevision, includeStale])
}

export function subscribeDiagnostics(listener: (event: DiagnosticEvent) => void): () => void {
  eventListeners.add(listener)
  const stop = startDiagnostics()
  return () => { eventListeners.delete(listener); stop() }
}

export function getDiagnostics(projectId: string, file: string): LspDiagnostic[] {
  return projects.get(projectId)?.[file] ?? emptyFile
}

export function useDiagnostics(projectId: string): Record<string, LspDiagnostic[]> {
  return useSyncExternalStore(subscribe, () => projects.get(projectId) ?? empty, () => empty)
}

/** Gắn trước khi editor mở language server. */
export function startDiagnostics(): () => void {
  mounts++
  if (!off) off = window.nexgraph?.lsp?.onDiagnostics?.((event) => {
    const prev = projects.get(event.projectId) ?? empty
    if (event.diagnostics.length === 0) {
      if (event.file in prev) {
        const next = { ...prev }
        delete next[event.file]
        projects.set(event.projectId, next)
      }
    } else {
      projects.set(event.projectId, { ...prev, [event.file]: event.diagnostics })
    }
    const state = ensureMultiProject(event.projectId)
    const prevLsp = state.byOrigin.lsp?.entries ?? []
    const otherFileEntries = prevLsp.filter((item) => item.file !== event.file)
    state.byOrigin.lsp = {
      entries: [...otherFileEntries, ...lspEventsToInputs(event.file, event.diagnostics, state.currentRevision)],
      revision: state.currentRevision
    }
    state.version += 1
    notifyMulti()
    for (const listener of eventListeners) listener(event)
    for (const listener of listeners) listener()
  })
  return () => {
    if (--mounts === 0) { off?.(); off = undefined }
  }
}

/** Gửi lại tài liệu cho language server để lấy diagnostic mới; ưu tiên buffer đang mở trong Monaco để không mất chỉnh sửa chưa lưu. */
export async function refreshDiagnostics(projectId: string): Promise<void> {
  const api = window.nexgraph
  if (!api?.lsp?.open) return
  for (const file of Object.keys(projects.get(projectId) ?? empty)) {
    try {
      const liveText = readOpenBuffer?.(projectId, file)
      const text = liveText ?? (await api.fs?.read(projectId, file))?.text
      if (text === undefined) continue
      await api.lsp.close?.(projectId, file)
      await api.lsp.open(projectId, file, text)
    } catch { /* tệp có thể đã bị xoá hoặc nằm ngoài dự án */ }
  }
}
