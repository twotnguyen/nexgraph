import { useMemo, useSyncExternalStore } from 'react'
import type { DebugBreakpoint, DebugBreakpoints, DebugConfigInfo, DebugEvent, DebugFrame, DebugLoadedSource, DebugModule, DebugScope, DebugVariable, NexGraphApi } from '@nexgraph/contracts/api'
import type { DebugFrameGeneration, DebugSnapshotPayload, DebugVariableSlice } from '@nexgraph/contracts/m5-extensions'
import { errorMsg, errorText } from '../../shared/lib/errorText'
import { setActiveContext } from '../../shared/lib/commands'
import { msg, type Message } from '../../shared/lib/messages'

export type DebugKind = 'node' | 'python'
export type DebugStatus = 'idle' | 'starting' | 'running' | 'stopped'
export type ScopeView = DebugScope & { vars: DebugVariable[]; truncatedCount?: number }
export type WatchView = { expression: string; value: string | null; variablesReference: number }
/** Cấu hình trong .vscode/launch.json hoặc .zed/debug.json, theo (tệp, tên). */
export type ConfigRef = Pick<DebugConfigInfo, 'source' | 'name'>

export const MAX_RENDERER_VARS_PER_SCOPE = 100
export const MAX_RENDERER_SNAPSHOT_VARS = 64
export const MAX_RENDERER_VALUE_BYTES = 512

const PROTECTED_PATH_NAMES = new Set(['.git', '.nexgraph', '.opencode', '.npmrc', '.netrc', '.ssh', '.aws', '.kube'])
const PROTECTED_PATH_PREFIXES = ['.env', 'credentials', 'kubeconfig', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa']
const SENSITIVE_VAR_MARKERS = [
  'token',
  'secret',
  'password',
  'passwd',
  'pwd',
  'apikey',
  'api_key',
  'api-key',
  'authorization',
  'cookie',
  'credential',
  'private_key',
  'privatekey',
  'access_key',
  'accesskey',
  'bearer',
  'dsn',
  'session_id',
  'sessionid'
]
const SECRET_VALUE_PATTERNS = [
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b/i,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/
]

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

export function isProtectedDebugPath(relPath: string): boolean {
  const normalized = relPath.trim()
  if (!normalized || normalized.includes('\0')) return true
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return true
  const parts = normalized.toLowerCase().split(/[/\\]/)
  return parts.some((name) =>
    name === '..' ||
    PROTECTED_PATH_NAMES.has(name) ||
    name.endsWith('.pem') ||
    name.endsWith('.key') ||
    name.endsWith('.kubeconfig') ||
    PROTECTED_PATH_PREFIXES.some((prefix) => name.startsWith(prefix))
  )
}

export function classifyDebugScope(scopeName: string): 'local' | 'closure' | 'global' | string {
  const lowered = scopeName.trim().toLowerCase()
  if (lowered.includes('local') || lowered.includes('argument') || lowered.includes('register')) return 'local'
  if (lowered.includes('closure') || lowered.includes('upvalue') || lowered.includes('free')) return 'closure'
  if (lowered.includes('global') || lowered.includes('builtin') || lowered.includes('module')) return 'global'
  return lowered || 'local'
}

function scopeSortRank(scopeName: string): number {
  const kind = classifyDebugScope(scopeName)
  if (kind === 'local') return 0
  if (kind === 'closure') return 1
  if (kind === 'global') return 2
  return 3
}

export function isSensitiveDebugVariable(name: string, value: string): boolean {
  const loweredName = name.trim().toLowerCase()
  if (SENSITIVE_VAR_MARKERS.some((marker) => loweredName.includes(marker))) return true
  if (SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))) return true
  const tokens = value.split(/[\s'"`=,;()[\]{}]+/).filter(Boolean)
  for (const token of tokens) {
    if ((token.includes('/') || token.includes('\\') || token.startsWith('.env') || token.endsWith('.pem') || token.endsWith('.key')) && isProtectedDebugPath(token)) {
      return true
    }
  }
  return false
}

export function truncateUtf8Preview(text: string, maxBytes = MAX_RENDERER_VALUE_BYTES): { preview: string; truncated: boolean; byteLength: number } {
  const encoded = utf8Encoder.encode(text)
  const byteLength = encoded.byteLength
  if (byteLength <= maxBytes) return { preview: text, truncated: false, byteLength }
  let end = Math.max(0, maxBytes)
  while (end > 0 && (encoded[end] & 0b1100_0000) === 0b1000_0000) end -= 1
  return {
    preview: `${utf8Decoder.decode(encoded.subarray(0, end))}…`,
    truncated: true,
    byteLength
  }
}

export function toDebugVariableSlice(
  variable: DebugVariable,
  scopeName: string,
  maxValueBytes = MAX_RENDERER_VALUE_BYTES
): DebugVariableSlice {
  const scopeKind = classifyDebugScope(scopeName)
  const rawValue = typeof variable.value === 'string' ? variable.value : String(variable.value ?? '')
  const byteLength = utf8Encoder.encode(rawValue).byteLength
  if (isSensitiveDebugVariable(variable.name, rawValue)) {
    return {
      name: variable.name,
      type: variable.type || null,
      value_preview: '[REDACTED]',
      scope_kind: scopeKind,
      redacted: true,
      truncated: false,
      byte_length: byteLength
    }
  }
  const { preview, truncated } = truncateUtf8Preview(rawValue, Math.max(16, maxValueBytes))
  return {
    name: variable.name,
    type: variable.type || null,
    value_preview: preview,
    scope_kind: scopeKind,
    redacted: false,
    truncated,
    byte_length: byteLength
  }
}

/** Các mục có thể thu gọn trong bảng Gỡ lỗi; mỗi adapter/kind giữ một bản riêng. */
export type DebugLayoutSection = 'variables' | 'stack' | 'console' | 'breakpoints' | 'modules' | 'sources' | 'watches'
export type PaneLayout = { collapsed: Partial<Record<DebugLayoutSection, boolean>>; heights: Partial<Record<DebugLayoutSection, number>> }
export type DebugLayout = PaneLayout & {
  toggle: (section: DebugLayoutSection) => void
  setHeight: (section: DebugLayoutSection, height: number) => void
}
const DEBUG_LAYOUT_CHANGED = 'nexgraph:debug-layout'
const layoutKey = (kind: DebugKind) => `nexgraph.debug.layout.${kind}`
const EMPTY_LAYOUT: PaneLayout = { collapsed: {}, heights: {} }
let layoutCache: { kind: DebugKind; raw: string | null; value: PaneLayout } | null = null
function readDebugLayout(kind: DebugKind): PaneLayout {
  let raw: string | null = null
  try { raw = localStorage.getItem(layoutKey(kind)) } catch { /* chỉ là tuỳ chọn */ }
  if (layoutCache?.kind === kind && layoutCache.raw === raw) return layoutCache.value
  const value: PaneLayout = { collapsed: {}, heights: {} }
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const data = parsed as Record<string, unknown>
      const savedCollapsed = data.collapsed && typeof data.collapsed === 'object' && !Array.isArray(data.collapsed) ? data.collapsed as Record<string, unknown> : data
      const savedHeights = data.heights && typeof data.heights === 'object' && !Array.isArray(data.heights) ? data.heights as Record<string, unknown> : null
      for (const [key, on] of Object.entries(savedCollapsed)) if (on === true) value.collapsed[key as DebugLayoutSection] = true
      for (const [key, height] of Object.entries(savedHeights ?? {})) if (typeof height === 'number' && Number.isFinite(height) && height > 0) value.heights[key as DebugLayoutSection] = height
    }
  } catch { /* chỉ là tuỳ chọn */ }
  layoutCache = { kind, raw, value }
  return value
}
const subscribeLayout = (notify: () => void) => {
  window.addEventListener(DEBUG_LAYOUT_CHANGED, notify)
  return () => window.removeEventListener(DEBUG_LAYOUT_CHANGED, notify)
}
function writeDebugLayout(kind: DebugKind, update: (layout: PaneLayout) => void): void {
  const current = readDebugLayout(kind)
  const next: PaneLayout = { collapsed: { ...current.collapsed }, heights: { ...current.heights } }
  update(next)
  try { localStorage.setItem(layoutKey(kind), JSON.stringify(next)) } catch { /* chỉ là tuỳ chọn */ }
  layoutCache = null
  window.dispatchEvent(new Event(DEBUG_LAYOUT_CHANGED))
}
export const useDebugLayout = (kind: DebugKind): DebugLayout => {
  const layout = useSyncExternalStore(subscribeLayout, () => readDebugLayout(kind), () => EMPTY_LAYOUT)
  return useMemo(() => ({
    collapsed: layout.collapsed,
    heights: layout.heights,
    toggle: (section) => setDebugSectionCollapsed(kind, section, !layout.collapsed[section]),
    setHeight: (section, height) => writeDebugLayout(kind, (current) => {
      if (Number.isFinite(height) && height > 0) current.heights[section] = Math.round(height)
    })
  }), [kind, layout])
}
export function setDebugSectionCollapsed(kind: DebugKind, section: DebugLayoutSection, collapsed: boolean): void {
  writeDebugLayout(kind, (layout) => {
    if (collapsed) layout.collapsed[section] = true
    else delete layout.collapsed[section]
  })
}


type State = {
  projectId: string | null
  sessionId: string | null
  stopGeneration: number
  breakpoints: DebugBreakpoints
  at: { file: string; line: number } | null
  status: DebugStatus
  threadId: number
  frames: DebugFrame[]
  frameId: number | null
  frameGeneration: DebugFrameGeneration | null
  scopes: ScopeView[]
  sharedVarNames: string[]
  modules: DebugModule[]
  loadedSources: DebugLoadedSource[]
  moduleError: Message | null
  sourceError: Message | null
  variableError: Message | null
  snapshotError: Message | null
  watches: WatchView[]
  output: string[]
  error: Message | null
  /** Cấu hình đang chọn; null = chạy tệp đang mở như trước. */
  config: ConfigRef | null
}
let state: State = {
  projectId: null,
  sessionId: null,
  stopGeneration: 0,
  breakpoints: {},
  at: null,
  status: 'idle',
  threadId: 0,
  frames: [],
  frameId: null,
  frameGeneration: null,
  scopes: [],
  sharedVarNames: [],
  modules: [],
  loadedSources: [],
  moduleError: null,
  sourceError: null,
  variableError: null,
  snapshotError: null,
  watches: [],
  output: [],
  error: null,
  config: null
}
const listeners = new Set<() => void>()
const toContextDebugStatus = (status: DebugStatus): 'idle' | 'running' | 'stopped' =>
  status === 'stopped' ? 'stopped' : status === 'idle' ? 'idle' : 'running'
const patch = (next: Partial<State>) => {
  const prevStatus = state.status
  state = { ...state, ...next }
  if (state.status !== prevStatus) {
    setActiveContext({ debugStatus: toContextDebugStatus(state.status) })
  }
  for (const l of listeners) l()
}
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
export const useDebugState = (): State => useSyncExternalStore(subscribe, () => state)
const api = () => window.nexgraph?.debug
let project: string | null = null
let generation = 0
let stopGeneration = 0
let frameRequest = 0
let sessionSeq = 0
let starting: Promise<void> | null = null
let switching: Promise<void> | null = null
const storageKey = (id: string) => `nexgraph.debug.breakpoints.${id}`

const nextSessionId = (): string => {
  sessionSeq += 1
  return `dbg-ui-${sessionSeq}-${Math.random().toString(36).slice(2, 8)}`
}

export function isSameDebugGeneration(expected: DebugFrameGeneration | null, current: DebugFrameGeneration | null = state.frameGeneration): boolean {
  if (!expected || !current) return false
  return (
    expected.project_id === current.project_id &&
    expected.session_id === current.session_id &&
    expected.generation === current.generation &&
    expected.thread_id === current.thread_id &&
    expected.frame_id === current.frame_id
  )
}

function loadBreakpoints(id: string): DebugBreakpoints {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(storageKey(id)) ?? '{}')
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
    return Object.fromEntries(Object.entries(data).flatMap(([file, points]) => {
      if (!Array.isArray(points)) return []
      const valid = points.filter((point): point is DebugBreakpoint => point && typeof point === 'object' &&
        Number.isInteger(point.line) && point.line > 0 && typeof point.enabled === 'boolean' &&
        ['condition', 'hitCondition', 'logMessage'].every((key) => point[key] === undefined || typeof point[key] === 'string'))
      return valid.length ? [[file, valid.sort((a, b) => a.line - b.line)]] : []
    }))
  } catch { return {} }
}

export function setDebugProject(id: string): void {
  if (project === id) return
  project = id
  const current = ++generation
  ++stopGeneration
  ++frameRequest
  const debugApi = api()
  const mustStop = (state.status !== 'idle' && typeof debugApi?.stop === 'function') || !!starting || !!switching
  patch({
    projectId: id,
    sessionId: null,
    stopGeneration,
    breakpoints: loadBreakpoints(id),
    watches: [],
    output: [],
    error: null,
    frames: [],
    scopes: [],
    sharedVarNames: [],
    modules: [],
    loadedSources: [],
    moduleError: null,
    sourceError: null,
    variableError: null,
    snapshotError: null,
    frameId: null,
    frameGeneration: null,
    at: null,
    config: null,
    status: mustStop ? 'starting' : 'idle'
  })
  if (mustStop) {
    const stop = switching ?? Promise.resolve(starting).catch(() => {}).then(() => debugApi?.stop?.())
    const pending = stop.then(() => {
      if (generation === current) patch({ status: 'idle', sessionId: null })
    }, (e: unknown) => {
      if (generation === current) patch({ status: 'idle', sessionId: null, error: errorMsg(e) })
    })
    switching = pending
    void pending.finally(() => { if (switching === pending) switching = null })
  }
}

let opener: ((file: string, line: number) => void) | null = null
export const setDebugOpener = (open: typeof opener): void => { opener = open }

function changeBreakpoints(file: string, points: DebugBreakpoint[]): void {
  const breakpoints = { ...state.breakpoints, [file]: points }
  if (!points.length) delete breakpoints[file]
  patch({ breakpoints })
  if (project) {
    try { localStorage.setItem(storageKey(project), JSON.stringify(breakpoints)) }
    catch { patch({ error: msg('Không lưu được điểm dừng cho dự án') }) }
  }
  if (state.status !== 'idle' && !switching) {
    const current = generation
    void api()?.setBreakpoints(file, points).catch((e: unknown) => { if (generation === current) patch({ error: errorMsg(e) }) })
  }
}

export function toggleBreakpoint(file: string, line: number): void {
  const points = state.breakpoints[file] ?? []
  changeBreakpoints(file, points.some((point) => point.line === line)
    ? points.filter((point) => point.line !== line)
    : [...points, { line, enabled: true }].sort((a, b) => a.line - b.line))
}

export function setBreakpoint(file: string, line: number, changes: Partial<Omit<DebugBreakpoint, 'line'>>): void {
  const points = state.breakpoints[file] ?? []
  const existing = points.find((point) => point.line === line) ?? { line, enabled: true }
  const point = { ...existing, ...changes, line }
  changeBreakpoints(file, [...points.filter((item) => item.line !== line), point].sort((a, b) => a.line - b.line))
}

export function clearAllBreakpoints(): void {
  for (const file of Object.keys(state.breakpoints)) changeBreakpoints(file, [])
}

async function refreshWatches(frameId: number, request: number, snapGen: number, snapStop: number, snapSession: string | null): Promise<void> {
  const debug = api()
  if (!debug || state.watches.length === 0) return
  const evaluated = await Promise.all(state.watches.map(async (watch): Promise<WatchView> => {
    try {
      const result = await debug.evaluate(watch.expression, frameId, 'watch')
      return { ...watch, value: result.result, variablesReference: result.variablesReference }
    } catch (e) { return { ...watch, value: errorText(e), variablesReference: 0 } }
  }))
  if (
    generation !== snapGen ||
    stopGeneration !== snapStop ||
    state.sessionId !== snapSession ||
    frameRequest !== request ||
    state.status !== 'stopped' ||
    state.frameId !== frameId
  ) return
  patch({ watches: state.watches.map((watch) => evaluated.find((item) => item.expression === watch.expression) ?? watch) })
}

export function addWatch(expression: string): void {
  expression = expression.trim()
  if (!expression || state.watches.some((watch) => watch.expression === expression)) return
  patch({ watches: [...state.watches, { expression, value: null, variablesReference: 0 }] })
  if (state.status === 'stopped' && state.frameId !== null) {
    void refreshWatches(state.frameId, frameRequest, generation, stopGeneration, state.sessionId)
  }
}
export const removeWatch = (expression: string): void => patch({ watches: state.watches.filter((watch) => watch.expression !== expression) })

export async function selectFrame(frame: DebugFrame): Promise<void> {
  const debug = api()
  if (!debug || state.status !== 'stopped') return
  const request = ++frameRequest
  const snapProject = project
  const snapGen = generation
  const snapStop = stopGeneration
  const snapSession = state.sessionId
  const snapThread = state.threadId
  const safeFile = frame.file && !isProtectedDebugPath(frame.file) ? frame.file : null
  const nextFrameGen: DebugFrameGeneration = {
    project_id: snapProject ?? '',
    session_id: snapSession ?? '',
    generation: snapStop,
    thread_id: snapThread,
    frame_id: frame.id,
    frame_name: frame.name,
    source_path: safeFile,
    line: frame.line
  }
  patch({
    frameId: frame.id,
    frameGeneration: nextFrameGen,
    at: safeFile ? { file: safeFile, line: frame.line } : null,
    scopes: [],
    variableError: null,
    snapshotError: null
  })
  if (safeFile) opener?.(safeFile, frame.line)
  if (state.watches.length > 0) void refreshWatches(frame.id, request, snapGen, snapStop, snapSession)
  const isCurrent = () =>
    project === snapProject &&
    generation === snapGen &&
    stopGeneration === snapStop &&
    state.sessionId === snapSession &&
    frameRequest === request &&
    state.status === 'stopped' &&
    state.frameId === frame.id

  try {
    const scopes = await debug.scopes(frame.id)
    if (!isCurrent()) return
    const orderedScopes = [...scopes].sort((a, b) => scopeSortRank(a.name) - scopeSortRank(b.name))
    let firstVarError: Message | null = null
    const views = await Promise.all(orderedScopes.map(async (s): Promise<ScopeView> => {
      if (s.expensive || s.variablesReference <= 0) return { ...s, vars: [] }
      try {
        const list = await debug.variables(s.variablesReference)
        const capped = list.slice(0, MAX_RENDERER_VARS_PER_SCOPE)
        const truncatedCount = Math.max(0, list.length - capped.length)
        return { ...s, vars: capped, ...(truncatedCount > 0 ? { truncatedCount } : {}) }
      } catch (e) {
        if (!firstVarError) firstVarError = errorMsg(e)
        return { ...s, vars: [] }
      }
    }))
    if (!isCurrent()) return
    patch({
      scopes: views,
      variableError: firstVarError
    })
  } catch (e) {
    if (isCurrent()) patch({ error: errorMsg(e) })
  }
}

export function toggleSharedVariable(name: string): void {
  if (state.status !== 'stopped' || !state.frameGeneration) return
  const exists = state.sharedVarNames.includes(name)
  patch({
    sharedVarNames: exists ? state.sharedVarNames.filter((item) => item !== name) : [...state.sharedVarNames, name],
    snapshotError: null
  })
}

export function setSharedVariables(names: string[]): void {
  if (state.status !== 'stopped' || !state.frameGeneration) return
  patch({ sharedVarNames: [...new Set(names)], snapshotError: null })
}

export function clearSharedVariables(): void {
  patch({ sharedVarNames: [], snapshotError: null })
}

export function buildDebugSnapshot(opts?: {
  sharedNames?: readonly string[]
  maxVariables?: number
  maxValueBytes?: number
}): DebugSnapshotPayload {
  const gen = state.frameGeneration
  if (state.status !== 'stopped' || state.frameId === null || !gen) {
    return {
      mention: '@debug.snapshot',
      readOnly: true,
      evaluate_invoked: 0,
      generation: {
        project_id: project ?? '',
        session_id: state.sessionId ?? '',
        generation: stopGeneration,
        thread_id: state.threadId,
        frame_id: state.frameId ?? 0,
        frame_name: '',
        source_path: null,
        line: null
      },
      variables: [],
      shared_names: [],
      invalidated: true
    }
  }
  const safeGen: DebugFrameGeneration = {
    ...gen,
    source_path: gen.source_path && !isProtectedDebugPath(gen.source_path) ? gen.source_path : null
  }
  const wanted = opts?.sharedNames ? new Set(opts.sharedNames) : new Set(state.sharedVarNames)
  if (wanted.size === 0) {
    return {
      mention: '@debug.snapshot',
      readOnly: true,
      evaluate_invoked: 0,
      generation: safeGen,
      variables: [],
      shared_names: [],
      invalidated: false
    }
  }
  const maxVariables = Math.max(1, Math.min(opts?.maxVariables ?? MAX_RENDERER_SNAPSHOT_VARS, MAX_RENDERER_SNAPSHOT_VARS))
  const maxValueBytes = Math.max(16, Math.min(opts?.maxValueBytes ?? MAX_RENDERER_VALUE_BYTES, 4096))
  const orderedScopes = [...state.scopes]
    .filter((s) => !s.expensive)
    .sort((a, b) => scopeSortRank(a.name) - scopeSortRank(b.name))
  const picked = new Map<string, DebugVariableSlice>()
  for (const scope of orderedScopes) {
    for (const v of scope.vars) {
      if (!wanted.has(v.name)) continue
      // Ưu tiên local scope đứng trước khi trùng tên biến.
      if (picked.has(v.name)) continue
      picked.set(v.name, toDebugVariableSlice(v, scope.name, maxValueBytes))
      if (picked.size >= maxVariables) break
    }
    if (picked.size >= maxVariables) break
  }
  const variables = [...picked.values()]
  return {
    mention: '@debug.snapshot',
    readOnly: true,
    evaluate_invoked: 0,
    generation: safeGen,
    variables,
    shared_names: variables.map((v) => v.name),
    invalidated: false
  }
}

export function formatSnapshotPrompt(payload: DebugSnapshotPayload): string {
  if (payload.invalidated) return ''
  const gen = payload.generation
  const loc = gen.source_path ? `${gen.source_path}${gen.line ? `:${gen.line}` : ''}` : 'ngoài dự án'
  const header = `@debug.snapshot · ${gen.frame_name || `frame#${gen.frame_id}`} (${loc}) · gen #${gen.generation} · thread #${gen.thread_id}`
  const rows = payload.variables.map((v) => {
    const meta = [v.scope_kind, v.type || undefined, v.redacted ? 'đã che' : undefined, v.truncated ? 'đã cắt' : undefined]
      .filter(Boolean)
      .join(', ')
    return `- ${v.name}${meta ? ` [${meta}]` : ''}: ${v.value_preview}`
  })
  return [header, ...rows].join('\n')
}

export function prepareDebugSnapshotForNex(opts?: {
  sharedNames?: readonly string[]
}): { ok: true; payload: DebugSnapshotPayload; prompt: string } | { ok: false; error: Message } {
  const payload = buildDebugSnapshot(opts)
  if (payload.invalidated) {
    const err = msg('Phiên gỡ lỗi đã tiếp tục chạy hoặc kết thúc, @debug.snapshot không còn hiệu lực.')
    patch({ snapshotError: err })
    return { ok: false, error: err }
  }
  if (payload.variables.length === 0) {
    const err = msg('Hãy chọn ít nhất một biến để gửi @debug.snapshot cho Nex.')
    patch({ snapshotError: err })
    return { ok: false, error: err }
  }
  patch({ snapshotError: null })
  return { ok: true, payload, prompt: formatSnapshotPrompt(payload) }
}

export function setDebugVariableError(error: Message | null): void {
  patch({ variableError: error })
}

export function setDebugSnapshotError(error: Message | null): void {
  patch({ snapshotError: error })
}

async function refreshInventory(current: number): Promise<void> {
  const debug = api()
  if (!debug) return
  if (generation === current) patch({ moduleError: null, sourceError: null })
  const [modules, loadedSources] = await Promise.all([
    debug.modules?.().catch((e: unknown) => { if (generation === current) patch({ modules: [], moduleError: errorMsg(e) }); return [] }) ?? [],
    debug.loadedSources?.().catch((e: unknown) => { if (generation === current) patch({ loadedSources: [], sourceError: errorMsg(e) }); return [] }) ?? []
  ])
  if (generation === current) patch({ modules, loadedSources })
}
const NOTICE_TEMPLATES: Record<string, string> = {
  'debug.modules_failed': 'Không lấy được modules: {detail}',
  'debug.sources_failed': 'Không lấy được nguồn đã tải: {detail}'
}
const noticeText = (event: Extract<DebugEvent, { type: 'notice' }>): Message =>
  msg(event.code ? NOTICE_TEMPLATES[event.code] ?? event.code : event.text ?? '', { detail: event.detail ?? '' })

let listenedDebugApi: unknown = null
let unlistenDebugApi: (() => void) | null = null

export function ensureDebugListening(): void {
  listen()
}

function listen() {
  const debug = api()
  if (!debug) return
  if (listenedDebugApi === debug) return
  unlistenDebugApi?.()
  listenedDebugApi = debug
  unlistenDebugApi = debug.onEvent((event) => {
    if (switching) return
    if (event.type === 'output') return patch({ output: [...state.output.slice(-500), event.text] })
    if (event.type === 'notice') {
      const message = noticeText(event)
      if (event.target === 'modules') patch({ modules: [], moduleError: message })
      else patch({ loadedSources: [], sourceError: message })
      return
    }
    const request = ++frameRequest
    const nextStop = ++stopGeneration
    if (event.state === 'stopped') {
      const snapProject = project
      const snapGen = generation
      const activeSessionId = state.sessionId ?? nextSessionId()
      const threadId = event.threadId ?? 0
      patch({
        status: 'stopped',
        sessionId: activeSessionId,
        stopGeneration: nextStop,
        threadId,
        frames: [],
        scopes: [],
        sharedVarNames: [],
        frameId: null,
        frameGeneration: null,
        at: null,
        variableError: null,
        snapshotError: null
      })
      void refreshInventory(snapGen)
      if (typeof debug.stackTrace === 'function') {
        void debug.stackTrace(threadId).then((rawFrames) => {
          if (
            project !== snapProject ||
            generation !== snapGen ||
            stopGeneration !== nextStop ||
            state.sessionId !== activeSessionId ||
            request !== frameRequest ||
            state.status !== 'stopped'
          ) return
          const frames = rawFrames.map((f) => ({
            ...f,
            file: f.file && !isProtectedDebugPath(f.file) ? f.file : null
          }))
          patch({ frames })
          const top = frames.find((f) => f.file) ?? frames[0]
          if (top) void selectFrame(top)
        }).catch((e: unknown) => {
          if (
            project === snapProject &&
            generation === snapGen &&
            stopGeneration === nextStop &&
            request === frameRequest
          ) patch({ error: errorMsg(e) })
        })
      }
      return
    }
    ++generation
    const nextSessionIdValue = event.state === 'terminated' ? null : state.sessionId
    patch({
      status: event.state === 'terminated' ? 'idle' : event.state,
      sessionId: nextSessionIdValue,
      stopGeneration: nextStop,
      threadId: 0,
      frames: [],
      scopes: [],
      sharedVarNames: [],
      modules: [],
      loadedSources: [],
      moduleError: null,
      sourceError: null,
      variableError: null,
      snapshotError: null,
      frameId: null,
      frameGeneration: null,
      at: null,
      watches: state.watches.map((watch) => ({ ...watch, value: null, variablesReference: 0 }))
    })
  })
}

type Launch = (debug: NonNullable<NexGraphApi['debug']>, breakpoints: DebugBreakpoints) => Promise<void>

async function begin(projectId: string, launch: Launch): Promise<void> {
  if (project !== projectId) setDebugProject(projectId)
  const debug = api()
  if (!debug || state.status !== 'idle' || switching) return
  listen()
  const current = ++generation
  const activeSession = nextSessionId()
  patch({
    projectId,
    sessionId: activeSession,
    error: null,
    variableError: null,
    snapshotError: null,
    output: [],
    sharedVarNames: [],
    frameGeneration: null,
    status: 'starting'
  })
  const initial = state.breakpoints
  const task = launch(debug, initial)
  starting = task
  try {
    await task
    if (generation === current) void refreshInventory(current)
    if (generation === current) {
      for (const path of new Set([...Object.keys(initial), ...Object.keys(state.breakpoints)])) {
        if (generation !== current) break
        if (initial[path] !== state.breakpoints[path]) {
          try { await debug.setBreakpoints(path, state.breakpoints[path] ?? []) }
          catch (e) { if (generation === current) patch({ error: errorMsg(e) }) }
        }
      }
    }
  } catch (e) { if (generation === current) patch({ error: errorMsg(e), sessionId: null, status: 'idle' }) }
  finally { if (starting === task) starting = null }
}

export const selectDebugConfig = (config: ConfigRef | null): void => patch({ config })

/** F5 và nút ▶: cấu hình đã chọn nếu có, không thì tệp đang mở (cần `kind` và `file`). */
export function startDebugging(projectId: string, kind: DebugKind | null, file: string | null): Promise<void> {
  if (project !== projectId) setDebugProject(projectId)
  const config = state.config
  if (config) return begin(projectId, (debug, breakpoints) => debug.startConfig(projectId, config, file, breakpoints))
  if (kind && file) return begin(projectId, (debug, breakpoints) => debug.start(projectId, kind, file, breakpoints))
  return Promise.resolve()
}

export const attachDebugging = (projectId: string, kind: DebugKind, host: string, port: number): Promise<void> =>
  begin(projectId, (debug, breakpoints) => debug.attach(projectId, kind, host, port, breakpoints))

export function debugStep(action: 'continue' | 'next' | 'stepIn' | 'stepOut'): void {
  if (state.status !== 'stopped') return
  const threadId = state.threadId
  const nextStop = ++stopGeneration
  ++frameRequest
  ++generation
  patch({
    status: 'running',
    stopGeneration: nextStop,
    frames: [],
    scopes: [],
    sharedVarNames: [],
    frameId: null,
    frameGeneration: null,
    at: null,
    variableError: null,
    snapshotError: null,
    watches: state.watches.map((watch) => ({ ...watch, value: null, variablesReference: 0 }))
  })
  void api()?.step(action, threadId).catch((e: unknown) => patch({ error: errorMsg(e) }))
}
export function pauseDebugging(): void {
  if (state.status === 'running') void api()?.pause().catch((e: unknown) => patch({ error: errorMsg(e) }))
}
export function restartDebugging(): void {
  if (state.status !== 'running' && state.status !== 'stopped') return
  const current = ++generation
  const nextStop = ++stopGeneration
  ++frameRequest
  patch({
    stopGeneration: nextStop,
    frames: [],
    scopes: [],
    sharedVarNames: [],
    frameId: null,
    frameGeneration: null,
    at: null,
    variableError: null,
    snapshotError: null
  })
  const debug = api()
  if (!debug) return
  const initial = state.breakpoints
  const task = debug.restart()
  starting = task
  void task.then(async () => {
    if (generation !== current) return
    for (const path of new Set([...Object.keys(initial), ...Object.keys(state.breakpoints)])) {
      if (generation !== current) break
      if (initial[path] !== state.breakpoints[path]) await debug.setBreakpoints(path, state.breakpoints[path] ?? [])
    }
  }).catch((e: unknown) => { if (generation === current) patch({ error: errorMsg(e) }) })
    .finally(() => { if (starting === task) starting = null })
}
export function evaluateConsole(expression: string): void {
  const debug = api()
  if (!debug || state.status !== 'stopped' || state.frameId === null || !expression.trim()) return
  const frameId = state.frameId
  const current = generation
  const snapStop = stopGeneration
  patch({ output: [...state.output.slice(-500), `> ${expression}\n`] })
  void debug.evaluate(expression, frameId, 'repl').then((result) => {
    if (generation === current && stopGeneration === snapStop) patch({ output: [...state.output.slice(-500), `< ${result.result}\n`] })
  }, (e: unknown) => {
    if (generation === current && stopGeneration === snapStop) patch({ output: [...state.output.slice(-500), `${errorText(e)}\n`] })
  })
}
export const stopDebugging = (): void => {
  ++stopGeneration
  ++frameRequest
  ++generation
  patch({
    stopGeneration,
    frames: [],
    scopes: [],
    sharedVarNames: [],
    frameId: null,
    frameGeneration: null,
    at: null,
    variableError: null,
    snapshotError: null
  })
  void api()?.stop().catch((e: unknown) => patch({ error: errorMsg(e) }))
}
export const setDebugError = (error: Message | null): void => patch({ error })
