/** Gộp các điểm đọc/ghi của một bảng theo hàm, để một hàm chạm bảng ở ba dòng chỉ hiện một lần kèm thao tác của nó. */
import type { DbCrudMatrix, DbCrudOp, DbUsageRef } from '@nexgraph/contracts/db-types'
import { CRUD_OPS } from './crudView'

export interface UsageFunction {
  nodeId: string
  label: string
  file: string | null
  /** Các dòng mã chạm bảng, tăng dần, không trùng. */
  lines: number[]
  /** C/R/U/D theo Ma trận CRUD; chưa có ma trận thì chỉ biết R (đọc) hay W (ghi chung). */
  ops: DbCrudOp[]
}

export function groupUsageByFunction(
  readers: readonly DbUsageRef[],
  writers: readonly DbUsageRef[],
  tableId: string,
  matrix: DbCrudMatrix | null
): UsageFunction[] {
  const groups = new Map<string, { ref: DbUsageRef; lines: Set<number>; coarse: Set<DbCrudOp> }>()
  const add = (refs: readonly DbUsageRef[], op: DbCrudOp) => {
    for (const ref of refs) {
      let group = groups.get(ref.node_id)
      if (!group) {
        group = { ref, lines: new Set(), coarse: new Set() }
        groups.set(ref.node_id, group)
      }
      if (ref.line !== null) group.lines.add(ref.line)
      group.coarse.add(op)
    }
  }
  add(readers, 'R')
  add(writers, 'W')
  const precise = new Map((matrix?.rows ?? []).map((row) => [row.id, row.cells[tableId]?.ops]))
  return [...groups].map(([nodeId, group]) => {
    const ops = precise.get(nodeId) ?? CRUD_OPS.filter((op) => group.coarse.has(op))
    return {
      nodeId,
      label: group.ref.label,
      file: group.ref.file,
      lines: [...group.lines].sort((a, b) => a - b),
      ops: [...ops]
    }
  })
}
