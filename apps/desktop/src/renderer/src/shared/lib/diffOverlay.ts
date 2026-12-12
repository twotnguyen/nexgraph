import type { Changes } from '@nexgraph/contracts/graph-types'

export type DiffBadgeKind = 'changed' | 'impacted' | 'test' | 'gap'

const PRIORITY: Record<DiffBadgeKind, number> = {
  impacted: 1,
  test: 2,
  changed: 3,
  gap: 4
}

export const DIFF_BADGE_COLORS: Record<DiffBadgeKind, string> = {
  changed: 'var(--orange)',
  impacted: 'var(--amber)',
  test: 'var(--green)',
  gap: 'var(--color-error-red)'
}

export const DIFF_BADGE_HEX: Record<DiffBadgeKind, string> = {
  changed: '#ea580c',
  impacted: '#d97706',
  test: '#16a34a',
  gap: '#dc2626'
}

function setHigher(map: Map<string, DiffBadgeKind>, file: string | null | undefined, kind: DiffBadgeKind): void {
  if (!file) return
  const norm = file.replace(/\\/g, '/')
  const prev = map.get(norm)
  if (!prev || PRIORITY[kind] > PRIORITY[prev]) map.set(norm, kind)
}

/** Ánh xạ từng tệp trong dự án sang mức Diff Overlay (ưu tiên: gap > changed > test > impacted). */
export function buildFileDiffMap(changes: Changes | null | undefined): Map<string, DiffBadgeKind> {
  const map = new Map<string, DiffBadgeKind>()
  if (!changes) return map
  for (const item of changes.impacted) setHigher(map, item.node.file, 'impacted')
  for (const node of changes.tests) setHigher(map, node.file, 'test')
  for (const cf of changes.changed_files) setHigher(map, cf.path, 'changed')
  for (const node of changes.changed_nodes) setHigher(map, node.file, 'changed')
  for (const node of changes.test_gaps) setHigher(map, node.file, 'gap')
  return map
}

/** Xác định trạng thái Diff Overlay cho một khối (`file:<p>` hoặc `dir:<p>`) từ bản đồ tệp đổi. */
export function diffKindForBlockId(blockId: string, fileMap: Map<string, DiffBadgeKind>): DiffBadgeKind | null {
  if (fileMap.size === 0) return null
  if (blockId.startsWith('file:')) {
    return fileMap.get(blockId.slice('file:'.length)) ?? null
  }
  if (blockId.startsWith('dir:')) {
    const dir = blockId.slice('dir:'.length).replace(/\/+$/, '')
    const prefix = dir ? `${dir}/` : ''
    let best: DiffBadgeKind | null = null
    for (const [file, kind] of fileMap.entries()) {
      if (file === dir || (prefix ? file.startsWith(prefix) : true)) {
        if (!best || PRIORITY[kind] > PRIORITY[best]) best = kind
      }
    }
    return best
  }
  return null
}

export interface DiffOverlaySummary {
  changed: number
  impacted: number
  test: number
  gap: number
  total: number
}

export function summarizeFileDiffMap(fileMap: Map<string, DiffBadgeKind>): DiffOverlaySummary {
  let changed = 0
  let impacted = 0
  let test = 0
  let gap = 0
  for (const kind of fileMap.values()) {
    if (kind === 'changed') changed++
    else if (kind === 'impacted') impacted++
    else if (kind === 'test') test++
    else if (kind === 'gap') gap++
  }
  return { changed, impacted, test, gap, total: fileMap.size }
}
