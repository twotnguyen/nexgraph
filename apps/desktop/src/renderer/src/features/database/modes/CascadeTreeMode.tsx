/**
 * Góc nhìn "Xoá dây chuyền": chọn một bảng gốc rồi xem điều gì xảy ra khi xoá một bản ghi của nó.
 *
 * Luật cấu trúc theo `diagram-design` (type-tree.md): một gốc, các nhánh thụt lề, mỗi nhánh nói rõ hành vi
 * (`CASCADE` xoá theo và đi tiếp; `RESTRICT`/`NO ACTION` chặn xoá; `SET NULL`/`SET DEFAULT` giữ dòng nhưng đổi cột), kèm chữ
 * chứ không chỉ màu. Cây dựng từ `delete_impact` của engine (cùng nguồn với tab "Cột & Mô phỏng Xoá" của Inspector),
 * nên không có luật xoá thứ hai ở renderer có thể lệch với engine.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { DbRelation, DbTable, DbTableUsage } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'
import { errorMsg } from '../../../shared/lib/errorText'
import { msgText, type Message } from '../../../shared/lib/messages'
import { CanvasState } from '../../../shared/ui/CanvasState'
import { DbCopyButton, useCopyFeedback } from '../DbCopyButton'
import {
  buildCascadeTree,
  cascadeTreeToText,
  cascadeVerdictText,
  displayTableName,
  type CascadeNode,
  type CascadeTree
} from '../lib/cascadeTree'

export interface CascadeTreeModeProps {
  projectId: string
  /** Đổi giá trị này để tải lại (đồ thị cập nhật hoặc vỏ bấm "Thử lại"). */
  refreshKey: string | number
  /** Bảng đã qua bộ lọc tìm kiếm và schema. */
  tables: DbTable[]
  relations: DbRelation[]
  selectedTableId: string | null
  onSelectTable: (tableId: string) => void
  onResetFilters: () => void
}

/** Độ dài chuỗi CASCADE dài nhất bắt đầu từ mỗi bảng (0 = xoá không kéo theo bảng nào). Vòng khoá ngoại dừng ở bảng đang duyệt. */
function cascadeDepths(ids: ReadonlySet<string>, relations: readonly DbRelation[]): Map<string, number> {
  const children = new Map<string, string[]>()
  for (const rel of relations) {
    if (rel.on_delete !== 'CASCADE' || rel.source_table_id === rel.target_table_id) continue
    if (!ids.has(rel.source_table_id) || !ids.has(rel.target_table_id)) continue
    const list = children.get(rel.target_table_id)
    if (list) list.push(rel.source_table_id)
    else children.set(rel.target_table_id, [rel.source_table_id])
  }
  const depths = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (id: string): number => {
    const known = depths.get(id)
    if (known !== undefined) return known
    if (visiting.has(id)) return 0
    visiting.add(id)
    let best = 0
    for (const child of children.get(id) ?? []) best = Math.max(best, 1 + depthOf(child))
    visiting.delete(id)
    depths.set(id, best)
    return best
  }
  for (const id of ids) depthOf(id)
  return depths
}

/**
 * Bảng gốc mặc định khi chưa chọn gì: bảng có chuỗi CASCADE dài nhất (cây xoá có nhiều thứ để xem nhất);
 * hoà hoặc không có CASCADE thì lấy bảng được nhiều bảng khác trỏ tới nhất.
 */
export function defaultCascadeRoot(tables: readonly DbTable[], relations: readonly DbRelation[]): string | null {
  if (tables.length === 0) return null
  const ids = new Set(tables.map((t) => t.id))
  const depths = cascadeDepths(ids, relations)
  const incoming = new Map<string, number>()
  for (const rel of relations) {
    if (rel.source_table_id === rel.target_table_id || !ids.has(rel.source_table_id) || !ids.has(rel.target_table_id)) continue
    incoming.set(rel.target_table_id, (incoming.get(rel.target_table_id) ?? 0) + 1)
  }
  const ranked = [...tables].sort(
    (a, b) => (depths.get(b.id) ?? 0) - (depths.get(a.id) ?? 0) || (incoming.get(b.id) ?? 0) - (incoming.get(a.id) ?? 0) || a.full_name.localeCompare(b.full_name)
  )
  return ranked[0].id
}

function Branch({
  nodes,
  onInspect,
  onReroot
}: {
  nodes: readonly CascadeNode[]
  onInspect: (tableId: string) => void
  onReroot: (tableId: string) => void
}) {
  return (
    <ul className="db-cascade-branch">
      {nodes.map((node) => (
        <li key={node.key} className={`db-cascade-item is-${node.action}`} data-action={node.action}>
          <div className="db-cascade-line">
            <span className="db-cascade-tag">{node.onDelete}</span>
            <span className="db-cascade-glyph" aria-hidden="true">
              {node.action === 'blocked' ? '✕' : '→'}
            </span>
            <button type="button" className="db-dict-link db-cascade-target" onClick={() => onInspect(node.tableId)} title={node.fullName}>
              {node.label}.{node.columns.join(', ')}
            </button>
            {node.action === 'blocked' && <span className="db-cascade-note">{tr('chặn xoá')}</span>}
            {node.repeated && <span className="db-cascade-note">{tr('đã hiện ở nhánh trên')}</span>}
            <button
              type="button"
              className="db-cascade-reroot"
              title={tr('Xem xoá dây chuyền bắt đầu từ bảng này')}
              aria-label={tr('Xem xoá dây chuyền bắt đầu từ {table}', { table: node.label })}
              onClick={() => onReroot(node.tableId)}
            >
              {tr('Xem bảng này')}
            </button>
          </div>
          {node.children.length > 0 && <Branch nodes={node.children} onInspect={onInspect} onReroot={onReroot} />}
        </li>
      ))}
    </ul>
  )
}

export function CascadeTreeMode({ projectId, refreshKey, tables, relations, selectedTableId, onSelectTable, onResetFilters }: CascadeTreeModeProps) {
  const [chosenRoot, setChosenRoot] = useState<string | null>(selectedTableId)
  const [usage, setUsage] = useState<{ rootId: string; data: DbTableUsage } | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Message | null>(null)
  const [seq, setSeq] = useState(0)
  const [rootQuery, setRootQuery] = useState('')
  const [copyError, setCopyError] = useState<Message | null>(null)
  const onCopyError = useCallback((error: unknown) => setCopyError(errorMsg(error)), [])
  const { copied, copy } = useCopyFeedback(onCopyError)

  const sorted = useMemo(() => [...tables].sort((a, b) => a.full_name.localeCompare(b.full_name)), [tables])
  // Bảng gốc đã chọn bị bộ lọc ẩn (hoặc chưa chọn gì) thì rơi về bảng mặc định thay vì để cây trống.
  const rootId = useMemo(() => {
    if (chosenRoot && tables.some((t) => t.id === chosenRoot)) return chosenRoot
    return defaultCascadeRoot(tables, relations)
  }, [chosenRoot, tables, relations])

  useEffect(() => {
    void refreshKey
    void seq
    if (!rootId) {
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    window.nexgraph.database
      .tableUsage(projectId, rootId)
      .then((data) => {
        if (!alive) return
        setUsage({ rootId, data })
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setError(errorMsg(err))
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, rootId, refreshKey, seq])

  const tree: CascadeTree | null = useMemo(
    () => (usage && usage.rootId === rootId ? buildCascadeTree(usage.rootId, usage.data.delete_impact) : null),
    [usage, rootId]
  )
  const cascadeRoots = useMemo(
    () => new Set(relations.filter((rel) => rel.on_delete === 'CASCADE').map((rel) => rel.target_table_id)),
    [relations]
  )
  const needle = rootQuery.trim().toLowerCase()
  // Bảng gốc đang chọn luôn ở lại trong danh sách, kể cả khi không khớp từ khoá, để ô chọn không hiện nhầm bảng khác.
  const options = needle ? sorted.filter((t) => t.id === rootId || t.full_name.toLowerCase().includes(needle)) : sorted
  const root = tables.find((t) => t.id === rootId) ?? null
  const rootLabel = root ? displayTableName(root.full_name) : ''

  if (tables.length === 0 || !rootId) {
    return (
      <div className="db-zero-state">
        <div className="db-zero-card">
          <h2>{tr('Không tìm thấy bảng hoặc cột phù hợp')}</h2>
          <p>{tr('Thử từ khoá khác hoặc bỏ lọc schema để xem lại toàn bộ lược đồ.')}</p>
          <div className="db-zero-actions">
            <button type="button" className="db-tool-btn" onClick={onResetFilters}>
              {tr('Xoá bộ lọc')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  const handleCopy = () => {
    if (!tree) return
    setCopyError(null)
    copy(cascadeTreeToText(rootLabel, tree))
  }

  return (
    <section className="db-doc-area" aria-label={tr('Xoá dây chuyền')}>
      <header className="db-doc-head">
        <div>
          <h2 className="db-doc-title">{tr('Xoá dây chuyền')}</h2>
          <p className="db-doc-hint">{tr('Chọn bảng gốc để xem điều gì xảy ra khi xoá một bản ghi của bảng đó, theo ON DELETE của từng khoá ngoại.')}</p>
        </div>
        <div className="db-doc-actions">
          <span className="db-sr-only" role="status">
            {copied && tr('Đã sao chép cây xoá dây chuyền')}
          </span>
          {copyError && (
            <span className="db-doc-status is-error" role="alert">
              {msgText(copyError)}
            </span>
          )}
          <input
            type="search"
            className="db-cascade-search"
            aria-label={tr('Tìm bảng gốc')}
            placeholder={tr('Tìm bảng gốc…')}
            value={rootQuery}
            onChange={(event) => setRootQuery(event.target.value)}
          />
          <label className="db-cascade-picker">
            <span>{tr('Bảng gốc')}</span>
            <select
              value={rootId}
              onChange={(event) => {
                setChosenRoot(event.target.value)
                setCopyError(null)
              }}
            >
              {options.map((table) => (
                <option key={table.id} value={table.id}>
                  {displayTableName(table.full_name)}
                  {cascadeRoots.has(table.id) ? ` · ${tr('có CASCADE')}` : ''}
                </option>
              ))}
            </select>
          </label>
          {tree && <DbCopyButton label={tr('Sao chép cây')} copied={copied} onClick={handleCopy} />}
        </div>
      </header>

      {error ? (
        <CanvasState kind="error" message={msgText(error)} onRetry={() => setSeq((n) => n + 1)} />
      ) : loading || !tree ? (
        <CanvasState kind="loading" message={tr('Đang mô phỏng xoá dây chuyền…')} />
      ) : (
        <>
          <p className={`db-cascade-verdict is-${tree.verdict.kind}`} role="status">
            {cascadeVerdictText(tree.verdict)}
          </p>
          {(usage?.data.soft_delete_columns?.length ?? 0) > 0 && (
            <p className="db-soft-delete-note">
              {tr('Ứng dụng có thể xoá mềm (cột {columns}). ON DELETE chỉ xảy ra khi xoá thật.', { columns: (usage?.data.soft_delete_columns ?? []).join(', ') })}
            </p>
          )}
          <p className="db-cascade-counts">
            <span>{tr('Xoá theo (CASCADE): {count}', { count: tree.counts.cascade })}</span>
            <span>{tr('Chặn xoá: {count}', { count: tree.counts.blocked })}</span>
            <span>{tr('Đặt NULL hoặc mặc định: {count}', { count: tree.counts.nullify })}</span>
          </p>
          <div className="db-cascade-tree" role="group" aria-label={tr('Cây xoá dây chuyền của {table}', { table: rootLabel })}>
            <p className="db-cascade-root">
              <strong>{tr('Xoá 1 bản ghi {table}', { table: rootLabel })}</strong>
            </p>
            {tree.nodes.length === 0 ? (
              <p className="db-cascade-empty">{tr('Không có bảng nào tham chiếu tới bảng này, nên xoá không ảnh hưởng nơi khác.')}</p>
            ) : (
              <Branch nodes={tree.nodes} onInspect={onSelectTable} onReroot={(id) => setChosenRoot(id)} />
            )}
          </div>
        </>
      )}
      <footer className="db-legend-bar" aria-label={tr('Chú giải xoá dây chuyền')}>
        <span className="db-legend-eyebrow">LEGEND</span>
        <span className="db-legend-item">
          <code>CASCADE</code>
          <span>{tr('xoá bản ghi con theo và đi tiếp')}</span>
        </span>
        <span className="db-legend-item">
          <code>RESTRICT ✕</code>
          <span>{tr('chặn xoá khi còn bản ghi con (NO ACTION giống vậy)')}</span>
        </span>
        <span className="db-legend-item">
          <code>SET NULL</code>
          <span>{tr('giữ bản ghi con, đặt cột khoá ngoại về NULL (hoặc mặc định)')}</span>
        </span>
      </footer>
    </section>
  )
}
