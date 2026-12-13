/**
 * Góc nhìn "Sơ đồ luồng dữ liệu" (DFD, mức 0): tác nhân ngoài → tiến trình → kho dữ liệu. Trả lời "phần nào của hệ thống
 * đọc hay ghi bảng nào, và ai kích hoạt nó". Dạng sơ đồ này có trong giáo trình phân tích thiết kế hệ thống.
 *
 * Luật trình bày (kế hoạch mục 3.2, 3.4 và 7):
 *  - Mọi thứ đều là suy ra, không bịa tên nghiệp vụ: tác nhân ngoài chỉ là loại điểm vào (máy khách HTTP, người dùng dòng lệnh,
 *    nguồn sự kiện, người dùng) và luôn kèm "suy ra từ loại điểm vào"; tiến trình là khối kiến trúc của điểm vào (rơi về thư mục
 *    cấp 1 rồi gốc dự án); kho dữ liệu là bảng.
 *  - Hướng mũi tên đúng với thao tác: đọc đi từ kho tới tiến trình, ghi và di trú đi từ tiến trình tới kho. Chữ cái C/R/U/D nằm
 *    trên đường nối nên màu không phải tín hiệu duy nhất; nét đứt và "~" là liên kết chỉ khớp theo tên.
 *  - Chỉ tính truy cập đi qua một luồng từ điểm vào; mã chạy ngoài mọi luồng (script, seed) chỉ hiện ở Ma trận CRUD.
 *  - Chế độ khám phá giới hạn 12 tiến trình × 24 kho; vượt thì nói rõ còn ẩn bao nhiêu.
 * Bản chữ ngay dưới sơ đồ là cách đọc bằng bàn phím và trình đọc màn hình.
 */
import type { DbDfd, DbDfdFlow, DbDfdProcess, DbFlowTable } from '@nexgraph/contracts/db-types'
import { useMemo, useState, type KeyboardEvent } from 'react'
import { tr } from '../../../i18n/strings'
import { msgText } from '../../../shared/lib/messages'
import { CanvasState } from '../../../shared/ui/CanvasState'
import { displayTableName } from '../lib/cascadeTree'
import { CRUD_OP_LABEL, CRUD_OPS } from '../lib/crudView'
import { buildDfdView, DFD_PROCESS_CAP, DFD_STORE_CAP, layoutDfd, processSourceLabel, processTitle } from '../lib/dfdView'
import { EXTERNAL_LABEL, opsLabel } from '../lib/flowView'
import { truncateLabel } from '../lib/sequenceLayout'
import { useDbData } from '../lib/useDbData'

export interface DfdModeProps {
  projectId: string
  refreshKey: string | number
  /** Id các bảng còn lại sau bộ lọc tìm kiếm và schema của thanh công cụ. */
  visibleTableIds: ReadonlySet<string>
  selectedTableId: string | null
  /** Chọn bảng ở vỏ: mở Inspector (cột, xoá dây chuyền, đọc/ghi mã nguồn). */
  onSelectTable: (tableId: string) => void
  onOpenCode: (file: string, line?: number) => void
  onResetFilters: () => void
}

const DIRECTION_LABEL = {
  read: () => tr('đọc'),
  write: () => tr('ghi'),
  migrate: () => tr('di trú lược đồ')
} as const

/** Chữ trên đường nối: thao tác (C/R/U/D) hoặc "DDL" cho di trú; "~" khi chỉ khớp theo tên. */
function edgeLetters(edge: DbDfdFlow): string {
  const base = edge.direction === 'migrate' ? 'DDL' : edge.ops.join(' ')
  return edge.weak ? `${base} ~` : base
}

function describeEdge(edge: DbDfdFlow, stores: ReadonlyMap<string, DbFlowTable>): string {
  const store = stores.get(edge.store)
  const name = store ? displayTableName(store.full_name) : edge.store
  const what = edge.direction === 'migrate' ? DIRECTION_LABEL.migrate() : opsLabel(edge.ops) || DIRECTION_LABEL[edge.direction]()
  return `${what}: ${name}${edge.weak ? ` (${tr('suy ra từ tên, chắc chắn thấp')})` : ''}`
}

function activate(event: KeyboardEvent, run: () => void) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    run()
  }
}

function DfdLegend() {
  return (
    <footer className="db-legend-bar" aria-label={tr('Chú giải sơ đồ luồng dữ liệu')}>
      <span className="db-legend-eyebrow">LEGEND</span>
      <span className="db-legend-item">
        <span className="db-dfd-key is-external" aria-hidden="true" />
        <span>{tr('Tác nhân ngoài (suy ra từ loại điểm vào)')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-dfd-key is-process" aria-hidden="true" />
        <span>{tr('Tiến trình (khối kiến trúc)')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-dfd-key is-store" aria-hidden="true" />
        <span>{tr('Kho dữ liệu (bảng)')}</span>
      </span>
      {CRUD_OPS.map((op) => (
        <span key={op} className="db-legend-item">
          <span className={`db-crud-chip is-${op.toLowerCase()}`} aria-hidden="true">
            {op}
          </span>
          <span>{CRUD_OP_LABEL[op]()}</span>
        </span>
      ))}
      <span className="db-legend-item">
        <span className="db-crud-chip is-weak" aria-hidden="true">
          ~
        </span>
        <span>{tr('Suy ra từ tên, chắc chắn thấp')}</span>
      </span>
    </footer>
  )
}

function ZeroState({ dfd }: { dfd: DbDfd }) {
  const noFlows = dfd.reason === 'no_flows'
  return (
    <div className="db-zero-state">
      <div className="db-zero-card">
        <h2>{noFlows ? tr('Dự án chưa có luồng nào để dựng sơ đồ') : tr('Chưa có luồng nào đọc hoặc ghi bảng')}</h2>
        <p>
          {noFlows
            ? tr(
                'Sơ đồ luồng dữ liệu được dựng từ các luồng gọi hàm bắt đầu ở điểm vào (route HTTP, lệnh CLI, sự kiện, hàm main). Dự án chưa có luồng nào được nhận ra; nếu vừa cập nhật NexGraph, hãy lập chỉ mục lại dự án.'
              )
            : tr(
                'Có luồng, nhưng chưa hàm nào trong đó đọc hoặc ghi một bảng đã biết. Thử Ma trận CRUD để xem các chỗ mã truy cập bảng, hoặc lập chỉ mục lại dự án.'
              )}
        </p>
      </div>
    </div>
  )
}

export function DfdMode({ projectId, refreshKey, visibleTableIds, selectedTableId, onSelectTable, onOpenCode, onResetFilters }: DfdModeProps) {
  const { data, loading, error, reload } = useDbData('dfd', projectId, refreshKey)
  const [selectedProcessId, setSelectedProcessId] = useState<string | null>(null)

  const view = useMemo(() => (data ? buildDfdView(data, { visibleTableIds }) : null), [data, visibleTableIds])
  const layout = useMemo(() => (view ? layoutDfd(view) : null), [view])
  const stores = useMemo(() => new Map((data?.stores ?? []).map((s) => [s.id, s])), [data])

  if (loading) return <CanvasState kind="loading" message={tr('Đang dựng sơ đồ luồng dữ liệu…')} />
  if (error) return <CanvasState kind="error" message={msgText(error)} onRetry={reload} />
  if (!data || !view || !layout) return null

  if (data.status === 'empty') {
    return (
      <section className="db-doc-area db-dfd" aria-label={tr('Sơ đồ luồng dữ liệu')}>
        <ZeroState dfd={data} />
      </section>
    )
  }

  // Tiến trình đã chọn dựng từ id: dữ liệu mới (lọc, dự án, lập chỉ mục lại) không còn tiến trình đó thì lựa chọn tự biến mất.
  const selected: DbDfdProcess | undefined = view.processes.find((p) => p.id === selectedProcessId)
  const selectedEdges = selected ? view.edges.filter((e) => e.process === selected.id) : []
  const touchesSelected = (edge: DbDfdFlow) => !selected || edge.process === selected.id
  const refsOf = (edge: DbDfdFlow) => edge.refs.filter((ref): ref is { file: string; line: number | null } => ref.file !== null)

  return (
    <section className="db-doc-area db-dfd" aria-label={tr('Sơ đồ luồng dữ liệu')}>
      <header className="db-doc-head">
        <div>
          <h2 className="db-doc-title">{tr('Sơ đồ luồng dữ liệu (DFD)')}</h2>
          <p className="db-doc-hint">
            {tr(
              'Ai kích hoạt phần nào của hệ thống và phần đó đọc hay ghi bảng nào. Mũi tên đọc đi từ bảng tới tiến trình, mũi tên ghi đi từ tiến trình tới bảng. Bấm một tiến trình để làm nổi các đường nối của nó.'
            )}
          </p>
        </div>
      </header>

      <p className="db-crud-summary" role="status">
        {tr('{processes} tiến trình · {stores} kho dữ liệu · {flows} luồng chạm bảng', {
          processes: view.processes.length,
          stores: view.stores.length,
          flows: data.stats.flows_with_access,
          processCount: view.processes.length,
          storeCount: view.stores.length,
          flowCount: data.stats.flows_with_access
        })}
      </p>
      <p className="db-crud-note">
        {tr(
          'Tác nhân ngoài chỉ là loại điểm vào (suy ra, không phải tên nghiệp vụ) và tiến trình là khối kiến trúc của điểm vào. Chỉ tính truy cập đi qua một luồng từ điểm vào; mã chạy ngoài luồng (script, seed) chỉ hiện ở Ma trận CRUD.'
        )}
      </p>
      {(view.processesTotal > DFD_PROCESS_CAP || view.storesTotal > DFD_STORE_CAP) && (
        <p className="db-crud-note" role="status">
          {tr('Đang hiện {processes}/{totalProcesses} tiến trình và {stores}/{totalStores} kho dữ liệu; lọc theo schema hoặc tìm bảng để thu hẹp.', {
            processes: view.processes.length,
            totalProcesses: view.processesTotal,
            stores: view.stores.length,
            totalStores: view.storesTotal,
            processCount: view.processes.length,
            storeCount: view.stores.length
          })}
        </p>
      )}

      {view.processes.length === 0 || view.stores.length === 0 ? (
        <div className="db-zero-card">
          <h2>{tr('Không tìm thấy bảng hoặc tiến trình phù hợp')}</h2>
          <p>{tr('Thử từ khoá khác hoặc bỏ lọc schema để xem lại toàn bộ lược đồ.')}</p>
          <div className="db-zero-actions">
            <button type="button" className="db-tool-btn" onClick={onResetFilters}>
              {tr('Xoá bộ lọc')}
            </button>
          </div>
        </div>
      ) : (
        <div className="db-dfd-scroll">
          <svg
            className="db-dfd-svg"
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            style={{ maxWidth: layout.width, minWidth: Math.round(layout.width * 0.8) }}
            role="group"
            aria-label={tr('Sơ đồ luồng dữ liệu: {processes} tiến trình, {stores} kho dữ liệu', {
              processes: view.processes.length,
              stores: view.stores.length,
              processCount: view.processes.length,
              storeCount: view.stores.length
            })}
          >
            <defs>
              <marker id="db-dfd-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto">
                <path d="M 0 0 L 10 5 L 0 10 z" className="db-dfd-arrowhead" />
              </marker>
            </defs>

            {layout.entries.map(({ entry, path }) => (
              <path
                key={`${entry.from}>${entry.to}`}
                d={path}
                className={`db-dfd-entry${selected && entry.to !== selected.id ? ' is-dim' : ''}`}
                fill="none"
                markerEnd="url(#db-dfd-arrow)"
              />
            ))}
            {layout.edges.map(({ edge, path, labelX, labelY }) => (
              <g key={edge.id} className={`db-dfd-edge is-${edge.direction}${edge.weak ? ' is-weak' : ''}${touchesSelected(edge) ? '' : ' is-dim'}`}>
                <title>{describeEdge(edge, stores)}</title>
                <path d={path} fill="none" markerEnd="url(#db-dfd-arrow)" />
                <text x={labelX} y={labelY - 4} textAnchor="middle" className="db-dfd-edge-label">
                  {edgeLetters(edge)}
                </text>
              </g>
            ))}

            {layout.externals.map(({ item, x, y, w, h }) => (
              <g key={item.id} className="db-dfd-ext">
                <title>{`${EXTERNAL_LABEL[item.kind]()} (${tr('suy ra từ loại điểm vào')})`}</title>
                <rect x={x} y={y} width={w} height={h} rx={4} />
                <text x={x + w / 2} y={y + 19} textAnchor="middle" className="db-dfd-name">
                  {truncateLabel(EXTERNAL_LABEL[item.kind](), 24)}
                </text>
                <text x={x + w / 2} y={y + 34} textAnchor="middle" className="db-dfd-sub">
                  {tr('suy ra từ loại điểm vào')}
                </text>
              </g>
            ))}

            {layout.processes.map(({ item, x, y, w, h }) => {
              const pressed = item.id === selected?.id
              const toggle = () => setSelectedProcessId(pressed ? null : item.id)
              return (
                <g
                  key={item.id}
                  className={`db-dfd-proc${pressed ? ' is-selected' : ''}${selected && !pressed ? ' is-dim' : ''}`}
                  role="button"
                  tabIndex={0}
                  aria-pressed={pressed}
                  aria-label={`${processTitle(item)} — ${tr('{count} luồng', { count: item.flows })}`}
                  onClick={toggle}
                  onKeyDown={(event) => activate(event, toggle)}
                >
                  <title>{`${processTitle(item)} (${processSourceLabel(item.source)})`}</title>
                  <rect x={x} y={y} width={w} height={h} rx={h / 2} />
                  <text x={x + w / 2} y={y + 23} textAnchor="middle" className="db-dfd-name">
                    {truncateLabel(processTitle(item), 26)}
                  </text>
                  <text x={x + w / 2} y={y + 40} textAnchor="middle" className="db-dfd-sub">
                    {tr('{count} luồng', { count: item.flows })} · {processSourceLabel(item.source)}
                  </text>
                </g>
              )
            })}

            {layout.stores.map(({ item, x, y, w, h }) => {
              const choose = () => onSelectTable(item.id)
              return (
                <g
                  key={item.id}
                  className={`db-dfd-store${item.id === selectedTableId ? ' is-selected' : ''}`}
                  role="button"
                  tabIndex={0}
                  aria-pressed={item.id === selectedTableId}
                  aria-label={tr('Kho dữ liệu {name}', { name: displayTableName(item.full_name) })}
                  onClick={choose}
                  onKeyDown={(event) => activate(event, choose)}
                >
                  <title>{item.full_name}</title>
                  <rect x={x} y={y} width={w} height={h} rx={3} />
                  <line x1={x + 12} y1={y} x2={x + 12} y2={y + h} />
                  <text x={x + 20} y={y + h / 2 + 4} className="db-dfd-name">
                    {truncateLabel(displayTableName(item.full_name), 24)}
                  </text>
                </g>
              )
            })}
          </svg>
        </div>
      )}

      {selected && (
        <section className="db-crud-detail" aria-label={tr('Các luồng dữ liệu của tiến trình đang chọn')}>
          <header>
            <h3>{processTitle(selected)}</h3>
            <p className="db-doc-hint">
              {processSourceLabel(selected.source)} · {tr('{count} luồng', { count: selected.flows })}
            </p>
          </header>
          <ul className="db-crud-refs">
            {selectedEdges.map((edge) => (
              <li key={edge.id}>
                <span className={`db-crud-chip ${edge.direction === 'read' ? 'is-r' : 'is-w'}`} aria-hidden="true">
                  {edge.direction === 'migrate' ? 'DDL' : edge.ops.join('')}
                </span>
                <span>{describeEdge(edge, stores)}</span>
                {refsOf(edge).map((ref) => (
                  <button
                    key={`${ref.file}:${ref.line ?? 0}`}
                    type="button"
                    className="db-dict-link mono"
                    onClick={() => onOpenCode(ref.file, ref.line ?? undefined)}
                  >
                    {ref.file}
                    {ref.line ? `:${ref.line}` : ''}
                  </button>
                ))}
              </li>
            ))}
          </ul>
        </section>
      )}

      <details className="db-seq-text">
        <summary>{tr('Xem dạng văn bản')}</summary>
        <ul className="db-dfd-text">
          {view.processes.map((process) => {
            const entries = view.entries.filter((e) => e.to === process.id)
            const edges = view.edges.filter((e) => e.process === process.id)
            return (
              <li key={process.id}>
                <strong>{processTitle(process)}</strong>
                {' — '}
                {entries.length > 0 &&
                  `${tr('được kích hoạt bởi')} ${entries
                    .map((e) => {
                      const ext = view.externals.find((x) => x.id === e.from)
                      return ext ? EXTERNAL_LABEL[ext.kind]() : e.from
                    })
                    .join(', ')} (${tr('suy ra từ loại điểm vào')}); `}
                {edges.map((edge) => describeEdge(edge, stores)).join('; ')}
              </li>
            )
          })}
        </ul>
      </details>

      <DfdLegend />
    </section>
  )
}
