/**
 * Số hiệu, tên người dùng đặt và tác nhân đã tách của DFD. Cùng luật với bản xuất Mermaid ở engine
 * (`analysis/export/db_dfd_display.py`): tiến trình mức 1 là `1.0, 2.0…` theo thứ tự engine trả, mức 2 là `<số cha>.1…`,
 * kho dữ liệu là `D1, D2…` theo tên bảng của mức 1.
 */
import type { DbAnnotationKind, DbDfd, DbDfdEntry, DbDfdExternal } from '@nexgraph/contracts/db-types'

type GetNote = (kind: DbAnnotationKind, key: string) => string | null | undefined

export interface DfdDisplay {
  /** DFD với tác nhân đã tách theo gán của người dùng; tiến trình và kho giữ nguyên. */
  dfd: DbDfd
  processNumber: ReadonlyMap<string, string>
  storeNumber: ReadonlyMap<string, string>
}

export const ACTOR_PREFIX = 'actor:'

export function decorateDfd(dfd: DbDfd, level1: DbDfd | null, get: GetNote): DfdDisplay {
  const level = dfd.level ?? 1
  const parentId = dfd.parent?.id ?? null

  const processNumber = new Map<string, string>()
  if (level === 1) dfd.processes.forEach((p, i) => processNumber.set(p.id, `${i + 1}.0`))
  if (level === 2 && level1 && parentId) {
    const parentNo = level1.processes.findIndex((p) => p.id === parentId) + 1
    if (parentNo > 0) dfd.processes.forEach((p, i) => processNumber.set(p.id, `${parentNo}.${i + 1}`))
  }

  const storeNumber = new Map<string, string>()
  const numbered = (level === 2 && level1 ? level1 : dfd).stores
    .filter((s) => s.kind !== 'database')
    .map((s) => ({ id: s.id, key: s.full_name.toLowerCase() }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : 1))
  numbered.forEach((s, i) => storeNumber.set(s.id, `D${i + 1}`))

  if (level === 0) return { dfd, processNumber, storeNumber }

  const kinds = new Map(dfd.externals.map((e) => [e.id, e.kind]))
  const entries = new Map<string, DbDfdEntry>()
  const actors = new Map<string, DbDfdExternal>()
  for (const entry of dfd.entries) {
    const owner = level === 2 && parentId ? parentId : entry.to
    const actor = get('dfd_actor', owner)
    const from = actor ? `${ACTOR_PREFIX}${actor}` : entry.from
    if (actor && !actors.has(from)) actors.set(from, { id: from, kind: kinds.get(entry.from) ?? 'root', flows: 0, inferred: true })
    const node = actors.get(from)
    if (node) node.flows += entry.flows
    const key = `${from}>${entry.to}`
    const merged = entries.get(key)
    if (merged) merged.flows += entry.flows
    else entries.set(key, { ...entry, from })
  }
  if (actors.size === 0) return { dfd, processNumber, storeNumber }
  const used = new Set([...entries.values()].map((e) => e.from))
  return {
    dfd: { ...dfd, externals: [...dfd.externals.filter((e) => used.has(e.id)), ...actors.values()], entries: [...entries.values()] },
    processNumber,
    storeNumber
  }
}
