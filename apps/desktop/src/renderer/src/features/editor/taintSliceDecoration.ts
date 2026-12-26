import type { TaintSliceResult } from '@nexgraph/contracts/m3-analysis'

export const TAINT_SLICE_STYLE_ID = 'nexgraph-taint-slice-styles'

export interface TaintMonacoRange {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}

export interface TaintDecorationOptions {
  isWholeLine: boolean
  className?: string
  inlineClassName?: string
  linesDecorationsClassName?: string
  hoverMessage?: { value: string } | Array<{ value: string }>
}

export interface TaintModelDeltaDecoration {
  range: TaintMonacoRange
  options: TaintDecorationOptions
}

export interface TaintDecorationsCollectionLike {
  set(newDecorations: TaintModelDeltaDecoration[]): string[]
  clear(): void
}

export interface TaintModelLike {
  uri?: { path?: string; toString?: () => string }
  getLineCount(): number
}

export interface TaintSliceEditorLike {
  createDecorationsCollection?(decorations?: TaintModelDeltaDecoration[]): TaintDecorationsCollectionLike
  deltaDecorations?(oldDecorations: string[], newDecorations: TaintModelDeltaDecoration[]): string[]
  getModel?(): TaintModelLike | null
  onDidChangeModel?(listener: () => void): { dispose(): void }
  onDidDispose?(listener: () => void): { dispose(): void }
}

export type TaintSliceDecorationTarget = TaintSliceEditorLike | TaintDecorationsCollectionLike

export interface TaintSliceLinePlan {
  active: boolean
  file: string
  includedLines: number[]
  dimmedLines: number[]
  anchorLine: number | null
  conditionLines: number[]
  definitionLines: number[]
  usageLines: number[]
}

export interface TaintLineRange {
  startLine: number
  endLine: number
}

export function normalizeSliceFilePath(file: string | null | undefined): string {
  if (!file) return ''
  return file.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '').trim()
}

function validUniqueSortedLines(lines: readonly number[] | undefined, totalLines: number): number[] {
  if (!lines || lines.length === 0 || totalLines < 1) return []
  const set = new Set<number>()
  for (const line of lines) {
    if (typeof line === 'number' && Number.isSafeInteger(line) && line >= 1 && line <= totalLines) {
      set.add(line)
    }
  }
  return [...set].sort((a, b) => a - b)
}

export function groupContiguousLines(lines: readonly number[]): TaintLineRange[] {
  if (lines.length === 0) return []
  const ranges: TaintLineRange[] = []
  let start = lines[0]
  let end = lines[0]
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (line === end + 1) {
      end = line
    } else {
      ranges.push({ startLine: start, endLine: end })
      start = line
      end = line
    }
  }
  ranges.push({ startLine: start, endLine: end })
  return ranges
}

export function computeTaintSliceLinePlan(opts: {
  slice: TaintSliceResult | null
  currentFile: string
  totalLines: number
  enabled?: boolean
}): TaintSliceLinePlan {
  const enabled = opts.enabled ?? true
  const currentNorm = normalizeSliceFilePath(opts.currentFile)
  const slice = opts.slice
  const empty: TaintSliceLinePlan = {
    active: false,
    file: currentNorm,
    includedLines: [],
    dimmedLines: [],
    anchorLine: null,
    conditionLines: [],
    definitionLines: [],
    usageLines: []
  }

  if (!enabled || !slice || !currentNorm || opts.totalLines < 1) {
    return empty
  }

  const anchorNorm = normalizeSliceFilePath(slice.anchor?.file)
  if (!anchorNorm || anchorNorm !== currentNorm) {
    return empty
  }

  const includedSet = new Set(validUniqueSortedLines(slice.included_lines, opts.totalLines))
  const anchorLine =
    typeof slice.anchor.line === 'number' &&
    Number.isSafeInteger(slice.anchor.line) &&
    slice.anchor.line >= 1 &&
    slice.anchor.line <= opts.totalLines
      ? slice.anchor.line
      : null

  const rawExcluded = validUniqueSortedLines(slice.excluded_lines, opts.totalLines)
  const dimmedLines: number[] = []
  if (rawExcluded.length > 0) {
    for (const line of rawExcluded) {
      if (!includedSet.has(line)) dimmedLines.push(line)
    }
  } else if (includedSet.size > 0) {
    for (let line = 1; line <= opts.totalLines; line++) {
      if (!includedSet.has(line)) dimmedLines.push(line)
    }
  }

  const conditionLines = validUniqueSortedLines(
    (slice.control_conditions ?? []).map((c) => c.line),
    opts.totalLines
  )
  const definitionLines = validUniqueSortedLines(
    (slice.definitions ?? [])
      .filter((s) => !s.file || normalizeSliceFilePath(s.file) === currentNorm)
      .map((s) => s.line),
    opts.totalLines
  )
  const usageLines = validUniqueSortedLines(
    (slice.usages ?? [])
      .filter((s) => !s.file || normalizeSliceFilePath(s.file) === currentNorm)
      .map((s) => s.line),
    opts.totalLines
  )

  return {
    active: includedSet.size > 0 || dimmedLines.length > 0 || conditionLines.length > 0,
    file: currentNorm,
    includedLines: [...includedSet].sort((a, b) => a - b),
    dimmedLines,
    anchorLine,
    conditionLines,
    definitionLines,
    usageLines
  }
}

function directionLabel(direction: TaintSliceResult['direction']): string {
  if (direction === 'backward') return 'lần ngược (backward)'
  if (direction === 'forward') return 'lần xuôi (forward)'
  return 'hai chiều (both)'
}

export function buildTaintSliceDecorations(
  plan: TaintSliceLinePlan,
  slice: TaintSliceResult | null
): TaintModelDeltaDecoration[] {
  if (!plan.active || !slice) return []
  const decorations: TaintModelDeltaDecoration[] = []

  for (const span of groupContiguousLines(plan.dimmedLines)) {
    decorations.push({
      range: { startLineNumber: span.startLine, startColumn: 1, endLineNumber: span.endLine, endColumn: 1 },
      options: {
        isWholeLine: true,
        className: 'taint-slice-dimmed',
        inlineClassName: 'taint-slice-dimmed-inline'
      }
    })
  }

  for (const span of groupContiguousLines(plan.includedLines)) {
    decorations.push({
      range: { startLineNumber: span.startLine, startColumn: 1, endLineNumber: span.endLine, endColumn: 1 },
      options: {
        isWholeLine: true,
        className: 'taint-slice-included',
        linesDecorationsClassName: 'taint-slice-gutter-in'
      }
    })
  }

  const condByLine = new Map<number, string[]>()
  for (const cond of slice.control_conditions ?? []) {
    if (!plan.conditionLines.includes(cond.line)) continue
    const list = condByLine.get(cond.line) ?? []
    list.push(cond.branch ? `${cond.condition} [${cond.branch}]` : cond.condition)
    condByLine.set(cond.line, list)
  }

  for (const line of plan.conditionLines) {
    const labels = condByLine.get(line) ?? []
    decorations.push({
      range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
      options: {
        isWholeLine: true,
        className: 'taint-slice-condition',
        linesDecorationsClassName: 'taint-slice-gutter-cond',
        ...(labels.length > 0 ? { hoverMessage: { value: `Điều kiện nhánh: ${labels.join(' · ')}` } } : {})
      }
    })
  }

  if (plan.anchorLine !== null) {
    const binding = slice.anchor.binding_name ? `\`${slice.anchor.binding_name}\`` : `dòng ${plan.anchorLine}`
    decorations.push({
      range: { startLineNumber: plan.anchorLine, startColumn: 1, endLineNumber: plan.anchorLine, endColumn: 1 },
      options: {
        isWholeLine: true,
        className: 'taint-slice-anchor',
        linesDecorationsClassName: 'taint-slice-gutter-anchor',
        hoverMessage: { value: `Neo lát cắt taint ${directionLabel(slice.direction)}: ${binding}` }
      }
    })
  }

  return decorations
}

export function ensureTaintSliceStyles(): void {
  if (typeof document === 'undefined' || !document.head) return
  if (document.getElementById(TAINT_SLICE_STYLE_ID)) return
  const style = document.createElement('style')
  style.id = TAINT_SLICE_STYLE_ID
  style.textContent = [
    '.taint-slice-included{background:color-mix(in srgb,var(--blue,#205eac) 12%,transparent)}',
    '.taint-slice-anchor{background:color-mix(in srgb,var(--blue,#205eac) 22%,transparent)}',
    '.taint-slice-condition{background:color-mix(in srgb,var(--amber,#8a530a) 16%,transparent)}',
    '.taint-slice-dimmed{opacity:.55}',
    '.taint-slice-dimmed-inline{opacity:.35}',
    '.taint-slice-gutter-in{border-left:3px solid var(--blue,#205eac);margin-left:2px}',
    '.taint-slice-gutter-anchor{border-left:3px solid var(--teal,#08746d);margin-left:2px}',
    '.taint-slice-gutter-cond{border-left:3px solid var(--amber,#8a530a);margin-left:2px}'
  ].join('')
  document.head.appendChild(style)
}

function isCollectionTarget(target: TaintSliceDecorationTarget): target is TaintDecorationsCollectionLike {
  return typeof (target as TaintDecorationsCollectionLike).set === 'function' &&
    typeof (target as TaintDecorationsCollectionLike).clear === 'function'
}

export interface TaintSliceApplyInput {
  file: string
  totalLines?: number
  slice: TaintSliceResult | null
  enabled: boolean
}

export interface TaintSliceDecorator {
  apply(input: TaintSliceApplyInput): TaintSliceLinePlan
  clear(): void
  dispose(): void
  getState(): {
    activeFile: string | null
    enabled: boolean
    decorationCount: number
    plan: TaintSliceLinePlan | null
  }
}

export function createTaintSliceDecorator(target: TaintSliceDecorationTarget): TaintSliceDecorator {
  let collection: TaintDecorationsCollectionLike | null = isCollectionTarget(target)
    ? target
    : (typeof target.createDecorationsCollection === 'function' ? target.createDecorationsCollection() : null)
  let deltaIds: string[] = []
  let activeFile: string | null = null
  let enabled = false
  let lastPlan: TaintSliceLinePlan | null = null
  let activeDecorationCount = 0
  let disposed = false

  const applyDecorations = (next: TaintModelDeltaDecoration[]): void => {
    activeDecorationCount = next.length
    if (collection) {
      if (next.length === 0) collection.clear()
      else collection.set(next)
      return
    }
    if (!isCollectionTarget(target) && typeof target.deltaDecorations === 'function') {
      deltaIds = target.deltaDecorations(deltaIds, next)
    }
  }

  const clear = (): void => {
    applyDecorations([])
    activeFile = null
    enabled = false
    lastPlan = null
  }

  const subscriptions: Array<{ dispose(): void }> = []
  if (!isCollectionTarget(target)) {
    if (typeof target.onDidChangeModel === 'function') {
      subscriptions.push(
        target.onDidChangeModel(() => {
          if (!disposed) clear()
        })
      )
    }
    if (typeof target.onDidDispose === 'function') {
      subscriptions.push(
        target.onDidDispose(() => {
          dispose()
        })
      )
    }
  }

  const apply = (input: TaintSliceApplyInput): TaintSliceLinePlan => {
    if (disposed) {
      return {
        active: false,
        file: normalizeSliceFilePath(input.file),
        includedLines: [],
        dimmedLines: [],
        anchorLine: null,
        conditionLines: [],
        definitionLines: [],
        usageLines: []
      }
    }

    const totalLines =
      input.totalLines ??
      (!isCollectionTarget(target) ? target.getModel?.()?.getLineCount() : undefined) ??
      0

    const plan = computeTaintSliceLinePlan({
      slice: input.slice,
      currentFile: input.file,
      totalLines,
      enabled: input.enabled
    })

    if (!plan.active) {
      clear()
      lastPlan = plan
      return plan
    }

    ensureTaintSliceStyles()
    const decorations = buildTaintSliceDecorations(plan, input.slice)
    applyDecorations(decorations)
    activeFile = plan.file
    enabled = true
    lastPlan = plan
    return plan
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    clear()
    collection = null
    for (const sub of subscriptions) sub.dispose()
    subscriptions.length = 0
  }

  return {
    apply,
    clear,
    dispose,
    getState: () => ({
      activeFile,
      enabled,
      decorationCount: activeDecorationCount,
      plan: lastPlan
    })
  }
}

export interface ActiveTaintSliceDetail {
  projectId?: string
  slice: TaintSliceResult | null
  enabled: boolean
}

let activeTaintSliceDetail: ActiveTaintSliceDetail | null = null
let activeTaintSliceListenerBound = false

function handleGlobalTaintSliceEvent(ev: Event): void {
  const detail = (ev as CustomEvent<ActiveTaintSliceDetail | null>).detail
  if (!detail || !detail.enabled || !detail.slice) {
    if (!detail?.projectId || activeTaintSliceDetail?.projectId === detail.projectId) {
      activeTaintSliceDetail = null
    }
    return
  }
  activeTaintSliceDetail = detail
}

export function ensureTaintSliceListener(): void {
  if (activeTaintSliceListenerBound || typeof window === 'undefined') return
  activeTaintSliceListenerBound = true
  window.addEventListener('nexgraph:taint-slice', handleGlobalTaintSliceEvent)
}

export function getActiveTaintSlice(projectId?: string): ActiveTaintSliceDetail | null {
  ensureTaintSliceListener()
  if (!activeTaintSliceDetail || !activeTaintSliceDetail.enabled || !activeTaintSliceDetail.slice) return null
  if (projectId && activeTaintSliceDetail.projectId && activeTaintSliceDetail.projectId !== projectId) {
    return null
  }
  return activeTaintSliceDetail
}

export function clearActiveTaintSlice(): void {
  activeTaintSliceDetail = null
}

ensureTaintSliceListener()
