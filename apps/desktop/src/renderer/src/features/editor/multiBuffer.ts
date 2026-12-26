import type { AgentContextItem } from '@nexgraph/contracts/agent-types'
import type { Message } from '../../shared/lib/messages'

export type ExcerptAnchor = {
  id: string
  file: string
  startLine: number
  endLine: number
  focusLine: number
  revision?: string
  label?: string
}

export type BufferExcerpt = {
  id: string
  file: string
  startLine: number
  endLine: number
  label?: string
  revision?: string
  anchors?: ExcerptAnchor[]
  stale?: boolean
  currentRevision?: string
}

export type ExcerptRangeInput = {
  id?: string
  file: string
  startLine?: number
  endLine?: number
  line?: number
  focusLine?: number
  revision?: string
  label?: string
}

export type MultiBufferRequest = {
  id: string
  title: Message
  excerpts: BufferExcerpt[]
  fetchExcerptPage?: (offset: number, signal: AbortSignal) => Promise<BufferExcerpt[] | null>
}

let pending: MultiBufferRequest | null = null
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }

export function requestMultiBuffer(req: MultiBufferRequest): void {
  pending = req
  notify()
}

export function subscribeMultiBuffer(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getPendingMultiBuffer(): MultiBufferRequest | null {
  return pending
}

export function consumePendingMultiBuffer(): void {
  if (!pending) return
  pending = null
  notify()
}

/** Mỗi dòng thành một đoạn quanh dòng đó; các đoạn chồng lắp (hoặc kề nhau) cùng `(file, revision)` gộp thành một. */
export function buildExcerpts(files: { file: string; line: number; revision?: string }[], contextLines = 2): BufferExcerpt[] {
  const byGroup = new Map<string, BufferExcerpt[]>()
  for (const { file, line, revision } of files) {
    const startLine = Math.max(1, line - contextLines)
    const endLine = line + contextLines
    const groupKey = `${file}\0${revision ?? ''}`
    const ranges = byGroup.get(groupKey) ?? []
    ranges.push({
      id: `${file}:${startLine}-${endLine}`,
      file,
      startLine,
      endLine,
      ...(revision ? { revision } : {})
    })
    byGroup.set(groupKey, ranges)
  }
  const result: BufferExcerpt[] = []
  for (const ranges of byGroup.values()) {
    ranges.sort((a, b) => a.startLine - b.startLine)
    for (const next of ranges) {
      const last = result.at(-1)
      if (last && last.file === next.file && (last.revision ?? '') === (next.revision ?? '') && next.startLine <= last.endLine + 1) {
        last.endLine = Math.max(last.endLine, next.endLine)
        last.id = `${last.file}:${last.startLine}-${last.endLine}`
      } else {
        result.push({ ...next })
      }
    }
  }
  return result
}

/**
 * Chuẩn hoá theo `(file, revision)`, gộp khoảng chồng/kề nhau không nhân đôi dòng nhưng bảo toàn toàn bộ `anchors[]` gốc.
 * Ví dụ: `A:4-8` + `A:7-11` + `B:4-8` → `[A:4-11 (2 anchors), B:4-8 (1 anchor)]`.
 */
export function mergeExcerpts(inputs: readonly ExcerptRangeInput[], contextLines = 0): BufferExcerpt[] {
  type IndexedAnchor = ExcerptAnchor & { order: number }
  const groups = new Map<string, IndexedAnchor[]>()

  inputs.forEach((input, order) => {
    const startLine = Math.max(1, input.startLine ?? Math.max(1, (input.line ?? 1) - contextLines))
    const endLine = Math.max(startLine, input.endLine ?? (input.line !== undefined ? input.line + contextLines : startLine))
    const focusLine = Math.max(1, input.focusLine ?? input.line ?? startLine)
    const key = `${input.file}\0${input.revision ?? ''}`
    const list = groups.get(key) ?? []
    list.push({
      id: input.id ?? `${input.file}:${startLine}-${endLine}#${order}`,
      file: input.file,
      startLine,
      endLine,
      focusLine,
      ...(input.revision ? { revision: input.revision } : {}),
      ...(input.label ? { label: input.label } : {}),
      order
    })
    groups.set(key, list)
  })

  const result: BufferExcerpt[] = []
  for (const rawAnchors of groups.values()) {
    const sorted = [...rawAnchors].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine || a.order - b.order)
    const merged: { file: string; revision?: string; startLine: number; endLine: number; anchors: IndexedAnchor[] }[] = []
    for (const anc of sorted) {
      const last = merged.at(-1)
      if (last && anc.startLine <= last.endLine + 1) {
        last.endLine = Math.max(last.endLine, anc.endLine)
        last.anchors.push(anc)
      } else {
        merged.push({
          file: anc.file,
          revision: anc.revision,
          startLine: anc.startLine,
          endLine: anc.endLine,
          anchors: [anc]
        })
      }
    }
    for (const item of merged) {
      item.anchors.sort((a, b) => a.order - b.order)
      const anchors: ExcerptAnchor[] = item.anchors.map(({ order: _order, ...rest }) => rest)
      result.push({
        id: `${item.file}:${item.startLine}-${item.endLine}`,
        file: item.file,
        startLine: item.startLine,
        endLine: item.endLine,
        ...(item.revision ? { revision: item.revision } : {}),
        anchors
      })
    }
  }
  return result
}

/** Cập nhật cục bộ một đoạn đơn lẻ mà giữ nguyên tham chiếu các đoạn khác (tránh quét/render lại toàn bộ buffer). */
export function updateExcerptInList(excerpts: readonly BufferExcerpt[], updated: BufferExcerpt): BufferExcerpt[] {
  const index = excerpts.findIndex((item) => item.id === updated.id)
  if (index === -1) return [...excerpts, updated]
  const next = excerpts.slice()
  next[index] = updated
  return next
}

export function isExcerptStale(excerpt: BufferExcerpt, currentRevisions?: Readonly<Record<string, string>>): boolean {
  if (excerpt.stale) return true
  if (!excerpt.revision || !currentRevisions) return false
  const diskRev = currentRevisions[excerpt.file]
  return Boolean(diskRev && diskRev !== excerpt.revision)
}

export type NexExcerptPreview = {
  items: BufferExcerpt[]
  contextItems: AgentContextItem[]
  bytesUsed: number
  totalSelected: number
  offset: number
  nextOffset: number | null
  hasMore: boolean
  staleIds: string[]
}

/** Chuẩn bị gói xem trước cho Nex theo thứ tự chọn và ngân sách byte (C10). */
export function buildNexExcerptPreview(
  excerpts: readonly BufferExcerpt[],
  opts: {
    selectedIds?: ReadonlySet<string>
    byteBudget?: number
    offset?: number
    currentRevisions?: Readonly<Record<string, string>>
    textsById?: Readonly<Record<string, string>>
  } = {}
): NexExcerptPreview {
  const selectedSet = opts.selectedIds
  const selected = selectedSet
    ? excerpts.filter((item) => selectedSet.has(item.id))
    : [...excerpts]
  const safeOffset = Math.max(0, opts.offset ?? 0)
  const byteBudget = Math.max(64, opts.byteBudget ?? 16_384)
  const items: BufferExcerpt[] = []
  const contextItems: AgentContextItem[] = []
  const staleIds: string[] = []
  let bytesUsed = 0
  let nextOffset: number | null = null

  for (let i = safeOffset; i < selected.length; i++) {
    const item = selected[i]
    const text = opts.textsById?.[item.id] ?? `${item.file}:${item.startLine}-${item.endLine}`
    const size = new TextEncoder().encode(text).length
    if (items.length > 0 && bytesUsed + size > byteBudget) {
      nextOffset = i
      break
    }
    bytesUsed += size
    items.push(item)
    if (isExcerptStale(item, opts.currentRevisions)) staleIds.push(item.id)
    contextItems.push({
      kind: 'file',
      file: item.file,
      start: item.startLine,
      end: item.endLine,
      ...(item.revision ? { version: item.revision } : {}),
      ...(opts.textsById?.[item.id] !== undefined ? { text: opts.textsById[item.id] } : {})
    })
  }

  return {
    items,
    contextItems,
    bytesUsed,
    totalSelected: selected.length,
    offset: safeOffset,
    nextOffset,
    hasMore: nextOffset !== null,
    staleIds
  }
}
