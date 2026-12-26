/**
 * Góc nhìn "Sơ đồ luồng dữ liệu" (DFD, ba mức): tác nhân ngoài → tiến trình → kho dữ liệu. Trả lời "phần nào của hệ thống
 * đọc hay ghi bảng nào, và ai kích hoạt nó". Dạng sơ đồ này có trong giáo trình phân tích thiết kế hệ thống.
 * Mức 0 là sơ đồ ngữ cảnh (cả hệ thống là một tiến trình, cả CSDL là một kho), mức 1 chia theo khối kiến trúc, mức 2 chia một
 * tiến trình của mức 1 thành từng điểm vào kèm tệp và dòng khai báo.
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
import type { DbDfd, DbDfdExternal, DbDfdFlow, DbDfdLevel, DbDfdProcess, DbFlowTable } from '@nexgraph/contracts/db-types'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { tr } from '../../../i18n/strings'
import { msgText } from '../../../shared/lib/messages'
import { CanvasState } from '../../../shared/ui/CanvasState'
import { DbDfdEditor, type DbDfdTarget } from '../DbDfdEditor'
import { useDbAnnotations } from '../lib/dbAnnotations'
import { ACTOR_PREFIX, decorateDfd } from '../lib/dfdDisplay'
import { CRUD_OP_LABEL, CRUD_OPS } from '../lib/crudView'
import { buildDfdView, edgeLabelText, isDatabaseStore, layoutDfd, processSourceLabel, processTitle, storeTitle } from '../lib/dfdView'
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
  /** Mức DFD đang xem; mức 2 cần `processId` (tiến trình mức 1 đang chia nhỏ). */
  level: DbDfdLevel
  processId: string | null
  /** Đổi mức: lên mức 2 kèm id tiến trình mức 1; về mức 0 hoặc 1 thì bỏ id. */
  onLevelChange: (level: DbDfdLevel, processId?: string) => void
}

const LEVELS: { id: DbDfdLevel; label: () => string }[] = [
  { id: 0, label: () => tr('Mức 0 · Ngữ cảnh') },
  { id: 1, label: () => tr('Mức 1 · Tiến trình') },
  { id: 2, label: () => tr('Mức 2 · Điểm vào') }
]

function dfdHint(level: DbDfdLevel): string {
  if (level === 0) {
    return tr(
      'Sơ đồ ngữ cảnh: cả hệ thống là một tiến trình và cả cơ sở dữ liệu là một kho. Mũi tên cho biết ai kích hoạt hệ thống và hệ thống đọc hay ghi cơ sở dữ liệu. Chuyển sang mức 1 để thấy từng khối kiến trúc.'
    )
  }
  if (level === 2) {
    return tr(
      'Một tiến trình của mức 1 chia thành từng điểm vào (route, lệnh, sự kiện) và các bảng mỗi điểm vào đọc hay ghi. Bấm một điểm vào để xem dòng khai báo của nó trong mã.'
    )
  }
  return tr(
    'Ai kích hoạt phần nào của hệ thống và phần đó đọc hay ghi bảng nào. Mũi tên đọc đi từ bảng tới tiến trình, mũi tên ghi đi từ tiến trình tới bảng. Bấm một tiến trình để làm nổi các đường nối của nó.'
  )
}

function dfdNote(level: DbDfdLevel): string {
  if (level === 0) {
    return tr(
      'Tác nhân ngoài chỉ là loại điểm vào (suy ra, không phải tên nghiệp vụ). Mức 0 gom mọi khối kiến trúc thành một hệ thống và mọi bảng thành một cơ sở dữ liệu nên bộ lọc bảng không áp dụng ở mức này.'
    )
  }
  if (level === 2) {
    return tr(
      'Mỗi tiến trình là một điểm vào của khối đang chia nhỏ; kho dữ liệu là các bảng mà luồng từ điểm vào đó đọc hoặc ghi, kể cả qua các hàm gọi nhau. Chỉ tính truy cập đi qua một luồng từ điểm vào.'
    )
  }
  return tr(
    'Tác nhân ngoài chỉ là loại điểm vào (suy ra, không phải tên nghiệp vụ) và tiến trình là khối kiến trúc của điểm vào. Chỉ tính truy cập đi qua một luồng từ điểm vào; mã chạy ngoài luồng (script, seed) chỉ hiện ở Ma trận CRUD.'
  )
}

/** Chọn mức DFD. Mức 2 chỉ bật khi đang ở mức 2 hoặc đã chọn một tiến trình ở mức 1 để chia nhỏ. */
function DfdLevelSwitch({ level, canSplit, onChoose }: { level: DbDfdLevel; canSplit: boolean; onChoose: (level: DbDfdLevel) => void }) {
  return (
    <div className="db-crud-groups" role="group" aria-label={tr('Mức DFD')}>
      {LEVELS.map((item) => {
        const blocked = item.id === 2 && level !== 2 && !canSplit
        return (
          <button
            key={item.id}
            type="button"
            className="db-pill-btn"
            aria-pressed={level === item.id}
            disabled={blocked}
            title={blocked ? tr('Chọn một tiến trình ở mức 1 để chia nhỏ') : undefined}
            onClick={() => onChoose(item.id)}
          >
            {item.label()}
          </button>
        )
      })}
    </div>
  )
}

const DIRECTION_LABEL = {
  read: () => tr('đọc'),
  write: () => tr('ghi'),
  migrate: () => tr('di trú lược đồ')
} as const

function externalName(item: DbDfdExternal, get: (kind: 'dfd_label', key: string) => string | null | undefined): string {
  if (item.id.startsWith(ACTOR_PREFIX)) return item.id.slice(ACTOR_PREFIX.length)
  return get('dfd_label', item.id) || EXTERNAL_LABEL[item.kind]()
}

function describeEdge(edge: DbDfdFlow, stores: ReadonlyMap<string, DbFlowTable>, tableCount: number): string {
  const store = stores.get(edge.store)
  const name = store ? storeTitle(store, tableCount) : edge.store
  const what = edge.direction === 'migrate' ? DIRECTION_LABEL.migrate() : opsLabel(edge.ops) || DIRECTION_LABEL[edge.direction]()
  return `${what}: ${name}${edge.weak ? ` (${tr('suy ra từ tên, chắc chắn thấp')})` : ''}`
}

function activate(event: KeyboardEvent, run: () => void) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    run()
  }
}

function DfdLegend({ level }: { level: DbDfdLevel }) {
  return (
    <footer className="db-legend-bar" aria-label={tr('Chú giải sơ đồ luồng dữ liệu')}>
      <span className="db-legend-eyebrow">LEGEND</span>
      <span className="db-legend-item">
        <span className="db-dfd-key is-external" aria-hidden="true" />
        <span>{tr('Tác nhân ngoài (suy ra từ loại điểm vào)')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-dfd-key is-process" aria-hidden="true" />
        <span>
          {level === 2 ? tr('Tiến trình (điểm vào)') : level === 0 ? tr('Tiến trình (toàn hệ thống)') : tr('Tiến trình (khối kiến trúc)')}
        </span>
      </span>
      <span className="db-legend-item">
        <span className="db-dfd-key is-store" aria-hidden="true" />
        <span>{level === 0 ? tr('Kho dữ liệu (cả cơ sở dữ liệu)') : tr('Kho dữ liệu (bảng)')}</span>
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

export function DfdMode({
  projectId,
  refreshKey,
  visibleTableIds,
  selectedTableId,
  onSelectTable,
  onOpenCode,
  onResetFilters,
  level,
  processId,
  onLevelChange
}: DfdModeProps) {
  // Mức 2 không có tiến trình cha thì không có gì để chia nhỏ: coi như mức 1.
  const effLevel: DbDfdLevel = level === 2 && !processId ? 1 : level
  // Mức 1 gọi như trước (chỉ `pid`) nên hợp đồng cũ không đổi; mức 0 và 2 thêm tham số.
  const { data, loading, error, reload } = useDbData(
    'dfd',
    projectId,
    refreshKey,
    effLevel === 1 ? undefined : effLevel,
    effLevel === 2 ? (processId ?? undefined) : undefined
  )
  const [selectedProcessId, setSelectedProcessId] = useState<string | null>(null)
  const [editing, setEditing] = useState<DbDfdTarget | null>(null)
  const { list: notes, get: getNote } = useDbAnnotations()
  // Số hiệu ở mức 2 lấy theo mức 1 đã xem (số của tiến trình cha, số của từng kho).
  const level1 = useRef<DbDfd | null>(null)
  if (effLevel === 1 && data && (data.level ?? 1) === 1) level1.current = data
  const display = useMemo(() => (data ? decorateDfd(data, level1.current, getNote) : null), [data, getNote])
  const actorNames = useMemo(
    () => [...new Set(notes.filter((note) => note.kind === 'dfd_actor' && note.value).map((note) => note.value))].sort(),
    [notes]
  )

  // Tiến trình của mức 2 không còn (404 / không tìm thấy sau khi lập chỉ mục lại): về mức 1; lỗi tạm thời thì giữ để người dùng bấm Thử lại.
  useEffect(() => {
    if (!error || effLevel !== 2) return
    const text = msgText(error).toLowerCase()
    if (/404|not[_ ]found|unknown[_ ]?process|không tìm thấy|không còn/.test(text)) onLevelChange(1)
  }, [error, effLevel, onLevelChange])

  const view = useMemo(() => (display ? buildDfdView(display.dfd, { visibleTableIds }) : null), [display, visibleTableIds])
  const layout = useMemo(() => (view ? layoutDfd(view) : null), [view])
  const stores = useMemo(() => new Map((data?.stores ?? []).map((s) => [s.id, s])), [data])

  if (loading) return <CanvasState kind="loading" message={tr('Đang dựng sơ đồ luồng dữ liệu…')} />
  if (error) return <CanvasState kind="error" message={msgText(error)} onRetry={reload} />
  if (!data || !display || !view || !layout) return null
  const nameOf = (process: Pick<DbDfdProcess, 'id' | 'label' | 'source'>) => getNote('dfd_label', process.id) || processTitle(process)
  const numbered = (process: DbDfdProcess) => {
    const number = display.processNumber.get(process.id)
    return number ? `${number} ${nameOf(process)}` : nameOf(process)
  }
  const editProcess = (process: DbDfdProcess) =>
    setEditing({ kind: 'process', id: process.id, defaultName: processTitle(process), assignActor: effLevel === 1 })

  if (data.status === 'empty') {
    return (
      <section className="db-doc-area db-dfd" aria-label={tr('Sơ đồ luồng dữ liệu')}>
        {effLevel !== 1 && (
          <div className="db-doc-actions">
            <DfdLevelSwitch level={effLevel} canSplit={false} onChoose={(next) => onLevelChange(next)} />
          </div>
        )}
        <ZeroState dfd={data} />
      </section>
    )
  }

  // Tiến trình đã chọn dựng từ id: dữ liệu mới (lọc, dự án, lập chỉ mục lại) không còn tiến trình đó thì lựa chọn tự biến mất.
  // Mức 0 chỉ có một tiến trình "cả hệ thống": chọn nó không làm nổi gì nên không cho chọn.
  const selectable = effLevel !== 0
  const selected: DbDfdProcess | undefined = selectable ? view.processes.find((p) => p.id === selectedProcessId) : undefined
  const describe = (edge: DbDfdFlow) => describeEdge(edge, stores, view.tableCount)
  const selectedEdges = selected ? view.edges.filter((e) => e.process === selected.id) : []
  const touchesSelected = (edge: DbDfdFlow) => !selected || edge.process === selected.id
  // Vẽ các đường đang nổi sau các đường mờ để nhãn CRUD của tiến trình đang chọn luôn hiện rõ ở lớp trên.
  const orderedEdges = selected
    ? [...layout.edges.filter((item) => !touchesSelected(item.edge)), ...layout.edges.filter((item) => touchesSelected(item.edge))]
    : layout.edges
  const refsOf = (edge: DbDfdFlow) => edge.refs.filter((ref): ref is { file: string; line: number | null } => ref.file !== null)

  return (
    <section className="db-doc-area db-dfd" aria-label={tr('Sơ đồ luồng dữ liệu')}>
      <header className="db-doc-head">
        <div>
          <h2 className="db-doc-title">{tr('Sơ đồ luồng dữ liệu (DFD)')}</h2>
          <p className="db-doc-hint">{dfdHint(effLevel)}</p>
        </div>
        <div className="db-doc-actions">
          <DfdLevelSwitch
            level={effLevel}
            canSplit={Boolean(selected)}
            onChoose={(next) => (next === 2 ? selected && onLevelChange(2, selected.id) : onLevelChange(next))}
          />
        </div>
      </header>

      {effLevel === 2 && data.parent && (
        <nav className="db-crud-note db-dfd-trail" aria-label={tr('Đường dẫn mức DFD')}>
          <button type="button" className="db-dict-link" onClick={() => onLevelChange(1)}>
            {tr('Về mức 1')}
          </button>
          <span aria-hidden="true"> › </span>
          <strong>{nameOf(data.parent)}</strong>
          <span> · {processSourceLabel(data.parent.source)}</span>
        </nav>
      )}
      <p className="db-crud-summary" role="status">
        {effLevel === 0
          ? tr('Toàn hệ thống · {tables} bảng · {flows} luồng chạm bảng', {
              tables: view.tableCount,
              flows: data.stats.flows_with_access,
              tableCount: view.tableCount,
              flowCount: data.stats.flows_with_access
            })
          : tr('{processes} tiến trình · {stores} kho dữ liệu · {flows} luồng chạm bảng', {
              processes: view.processes.length,
              stores: view.stores.length,
              flows: data.stats.flows_with_access,
              processCount: view.processes.length,
              storeCount: view.stores.length,
              flowCount: data.stats.flows_with_access
            })}
      </p>
      <p className="db-crud-note">{dfdNote(effLevel)}</p>
      {(view.processesTotal > view.processCap || view.storesTotal > view.storeCap) && (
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

      {editing && <DbDfdEditor key={editing.id} target={editing} actorNames={actorNames} onClose={() => setEditing(null)} />}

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
            style={{ maxWidth: layout.width, minWidth: Math.min(660, Math.round(layout.width * 0.7)) }}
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
            {orderedEdges.map(({ edge, path }) => (
              <g
                key={`${edge.id}:path`}
                className={`db-dfd-edge-path is-${edge.direction}${edge.weak ? ' is-weak' : ''}${touchesSelected(edge) ? '' : ' is-dim'}`}
              >
                <title>{describe(edge)}</title>
                <path d={path} fill="none" markerEnd="url(#db-dfd-arrow)" />
              </g>
            ))}
            {orderedEdges.map(({ edge, labelX, labelY, labelW, labelH }) => (
              <g
                key={edge.id}
                className={`db-dfd-edge is-${edge.direction}${edge.weak ? ' is-weak' : ''}${touchesSelected(edge) ? '' : ' is-dim'}`}
              >
                <title>{describe(edge)}</title>
                <rect
                  x={labelX - labelW / 2}
                  y={labelY - labelH / 2}
                  width={labelW}
                  height={labelH}
                  rx={3}
                  className="db-dfd-edge-badge"
                />
                <text x={labelX} y={labelY + 3.5} textAnchor="middle" className="db-dfd-edge-label">
                  {edgeLabelText(edge)}
                </text>
              </g>
            ))}

            {layout.externals.map(({ item, x, y, w, h }) => {
              const actor = item.id.startsWith(ACTOR_PREFIX)
              const name = externalName(item, getNote)
              // Mức 0 chỉ để xem; tên đặt ở mức 1 hay 2 vẫn áp dụng cho nó.
              const editable = !actor && selectable
              const origin = actor ? tr('tác nhân bạn đặt') : tr('suy ra từ loại điểm vào')
              const rename = () => setEditing({ kind: 'external', id: item.id, defaultName: EXTERNAL_LABEL[item.kind]() })
              return (
                <g
                  key={item.id}
                  className={`db-dfd-ext${editable ? ' is-editable' : ''}`}
                  role={editable ? 'button' : 'img'}
                  tabIndex={editable ? 0 : undefined}
                  aria-label={editable ? tr('Đổi tên tác nhân {name}', { name }) : name}
                  onDoubleClick={editable ? rename : undefined}
                  onKeyDown={editable ? (event) => activate(event, rename) : undefined}
                >
                  <title>{`${name} (${origin})`}</title>
                  <rect x={x} y={y} width={w} height={h} rx={4} />
                  <text x={x + w / 2} y={y + 19} textAnchor="middle" className="db-dfd-name">
                    {truncateLabel(name, 24)}
                  </text>
                  <text x={x + w / 2} y={y + 34} textAnchor="middle" className="db-dfd-sub">
                    {origin}
                  </text>
                </g>
              )
            })}

            {layout.processes.map(({ item, x, y, w, h }) => {
              const pressed = item.id === selected?.id
              const toggle = () => setSelectedProcessId(pressed ? null : item.id)
              const label = `${nameOf(item)} — ${tr('{count} luồng', { count: item.flows })}`
              return (
                <g
                  key={item.id}
                  className={`db-dfd-proc${selectable ? '' : ' is-static'}${pressed ? ' is-selected' : ''}${selected && !pressed ? ' is-dim' : ''}`}
                  role={selectable ? 'button' : 'img'}
                  tabIndex={selectable ? 0 : undefined}
                  aria-pressed={selectable ? pressed : undefined}
                  aria-label={label}
                  onClick={selectable ? toggle : undefined}
                  onDoubleClick={effLevel === 1 ? () => editProcess(item) : undefined}
                  onKeyDown={selectable ? (event) => activate(event, toggle) : undefined}
                >
                  <title>{`${numbered(item)} (${processSourceLabel(item.source)})`}</title>
                  <rect x={x} y={y} width={w} height={h} rx={h / 2} />
                  <text x={x + w / 2} y={y + 23} textAnchor="middle" className="db-dfd-name">
                    {truncateLabel(numbered(item), 26)}
                  </text>
                  <text x={x + w / 2} y={y + 40} textAnchor="middle" className="db-dfd-sub">
                    {tr('{count} luồng', { count: item.flows })} · {processSourceLabel(item.source)}
                  </text>
                </g>
              )
            })}

            {layout.stores.map(({ item, x, y, w, h }) => {
              const choose = () => onSelectTable(item.id)
              // Kho "cả cơ sở dữ liệu" của mức 0 không phải một bảng nên không mở được Inspector.
              const whole = isDatabaseStore(item)
              const title = storeTitle(item, view.tableCount)
              const number = display.storeNumber.get(item.id)
              const split = number ? 34 : 12
              return (
                <g
                  key={item.id}
                  className={`db-dfd-store${whole ? ' is-static' : ''}${item.id === selectedTableId ? ' is-selected' : ''}`}
                  role={whole ? 'img' : 'button'}
                  tabIndex={whole ? undefined : 0}
                  aria-pressed={whole ? undefined : item.id === selectedTableId}
                  aria-label={tr('Kho dữ liệu {name}', { name: title })}
                  onClick={whole ? undefined : choose}
                  onKeyDown={whole ? undefined : (event) => activate(event, choose)}
                >
                  <title>{whole ? title : item.full_name}</title>
                  <rect x={x} y={y} width={w} height={h} rx={3} />
                  <line x1={x + split} y1={y} x2={x + split} y2={y + h} />
                  {number && (
                    <text x={x + split / 2} y={y + h / 2 + 4} textAnchor="middle" className="db-dfd-sub">
                      {number}
                    </text>
                  )}
                  <text x={x + split + 8} y={y + h / 2 + 4} className="db-dfd-name">
                    {truncateLabel(title, number ? 21 : 24)}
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
            <h3>{numbered(selected)}</h3>
            <p className="db-doc-hint">
              {processSourceLabel(selected.source)} · {tr('{count} luồng', { count: selected.flows })}
            </p>
            {effLevel === 1 && (
              <div className="db-edit-actions db-dfd-selected-actions">
                <button type="button" className="db-tool-btn is-primary" onClick={() => onLevelChange(2, selected.id)}>
                  {tr('Chia nhỏ thành điểm vào (mức 2)')}
                </button>
                <button type="button" className="db-tool-btn" onClick={() => editProcess(selected)}>
                  {tr('Đổi tên và tác nhân')}
                </button>
              </div>
            )}
            {selected.file && (
              <p className="db-doc-hint">
                {tr('Điểm vào:')}{' '}
                <button type="button" className="db-dict-link mono" onClick={() => onOpenCode(selected.file ?? '', selected.line ?? undefined)}>
                  {selected.file}
                  {selected.line ? `:${selected.line}` : ''}
                </button>
              </p>
            )}
          </header>
          <ul className="db-crud-refs">
            {selectedEdges.map((edge) => (
              <li key={edge.id}>
                <span className={`db-crud-chip ${edge.direction === 'read' ? 'is-r' : 'is-w'}`} aria-hidden="true">
                  {edge.direction === 'migrate' ? 'DDL' : edge.ops.join('')}
                </span>
                <span>{describe(edge)}</span>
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
                <strong>{numbered(process)}</strong>
                {' — '}
                {entries.length > 0 &&
                  `${tr('được kích hoạt bởi')} ${entries
                    .map((e) => {
                      const ext = view.externals.find((x) => x.id === e.from)
                      if (!ext) return e.from
                      const origin = ext.id.startsWith(ACTOR_PREFIX) ? tr('tác nhân bạn đặt') : tr('suy ra từ loại điểm vào')
                      return `${externalName(ext, getNote)} (${origin})`
                    })
                    .join(', ')}; `}
                {edges.map((edge) => describe(edge)).join('; ')}
              </li>
            )
          })}
        </ul>
      </details>

      <DfdLegend level={effLevel} />
    </section>
  )
}
