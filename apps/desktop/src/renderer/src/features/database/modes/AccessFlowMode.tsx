/**
 * Góc nhìn "Luồng truy cập dữ liệu": chọn một luồng (route, lệnh CLI, sự kiện, main) và xem sơ đồ tuần tự từ điểm vào, qua các
 * hàm, tới bảng mà nó đọc hoặc ghi. Trả lời "một yêu cầu đi qua những lớp nào để chạm vào dữ liệu nào".
 *
 * Luật trình bày (kế hoạch mục 3.2, 3.4 và 7):
 *  - Chỉ liệt kê luồng chạm ít nhất một bảng, và trong mỗi luồng chỉ vẽ chuỗi gọi dẫn tới bảng (không phải mọi lời gọi).
 *  - Chế độ gọn mặc định: tối đa 5 lifeline và 12 thông điệp; chuỗi qua lớp bị ẩn thu thành "+N bước ẩn", bảng gộp vào một
 *    lifeline CSDL khi quá chỗ. "Hiện đủ" bỏ giới hạn. Mọi cắt bớt đều được nói rõ, không âm thầm bỏ.
 *  - Mũi tên tới bảng luôn có chữ (tạo/đọc/sửa/xoá kèm C/R/U/D); liên kết chỉ khớp theo tên có "~". Không đoán ý định:
 *    ghi không phân loại được hiện là "ghi (W)".
 * Dữ liệu do engine suy ra từ luồng gọi hàm và liên kết mã ↔ bảng lúc lập chỉ mục; dự án chưa lập chỉ mục lại sau khi cập nhật sẽ trống.
 */
import type { DbAccessFlowList, DbAccessFlowSummary, DbFlowKind } from '@nexgraph/contracts/db-types'
import { useEffect, useMemo, useState } from 'react'
import { tr } from '../../../i18n/strings'
import { msgText } from '../../../shared/lib/messages'
import { CanvasState } from '../../../shared/ui/CanvasState'
import { displayTableName } from '../lib/cascadeTree'
import { CRUD_OP_LABEL, CRUD_OPS } from '../lib/crudView'
import { FLOW_KIND_LABEL, FLOW_KINDS, filterFlows, flowMethod, pageFlows } from '../lib/flowView'
import { useDbData } from '../lib/useDbData'
import { SequenceDiagram } from '../../../shared/ui/sequence/SequenceDiagram'

export interface AccessFlowModeProps {
  projectId: string
  refreshKey: string | number
  /** Id các bảng còn lại sau bộ lọc tìm kiếm và schema của thanh công cụ. */
  visibleTableIds: ReadonlySet<string>
  /** Luồng đang xem nằm ở vỏ vì lệnh xuất Mermaid sequence (ở menu Xuất) phải xuất đúng luồng và chế độ gọn/đủ đang xem. */
  flowId: number | null
  onFlowChange: (flowId: number | null) => void
  full: boolean
  onFullChange: (full: boolean) => void
  selectedTableId: string | null
  /** Chọn bảng ở vỏ: mở Inspector (cột, xoá dây chuyền, đọc/ghi mã nguồn). */
  onSelectTable: (tableId: string) => void
  onOpenCode: (file: string, line?: number) => void
  onResetFilters: () => void
  /** Toàn khung của thẻ: nút "Mở rộng" dùng nó và ẩn danh sách luồng để sơ đồ có hết chiều ngang. */
  expanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
}

function FlowLegend() {
  return (
    <footer className="db-legend-bar" aria-label={tr('Chú giải luồng truy cập dữ liệu')}>
      <span className="db-legend-eyebrow">LEGEND</span>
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

function ZeroState({ list }: { list: DbAccessFlowList }) {
  const noFlows = list.reason === 'no_flows'
  return (
    <div className="db-zero-state">
      <div className="db-zero-card">
        <h2>{noFlows ? tr('Dự án chưa có luồng nào để lần theo') : tr('Chưa có luồng nào đọc hoặc ghi bảng')}</h2>
        <p>
          {noFlows
            ? tr(
                'Sơ đồ này đi theo luồng gọi hàm từ điểm vào (route HTTP, lệnh CLI, sự kiện, hàm main). Dự án chưa có luồng nào được nhận ra; nếu vừa cập nhật NexGraph, hãy lập chỉ mục lại dự án.'
              )
            : tr(
                'Có luồng, nhưng chưa hàm nào trong đó đọc hoặc ghi một bảng đã biết (qua ORM như Prisma, TypeORM, hoặc câu SQL trong mã). Thử Ma trận CRUD để xem các chỗ mã truy cập bảng, hoặc lập chỉ mục lại dự án.'
              )}
        </p>
      </div>
    </div>
  )
}

interface FlowPanelProps {
  projectId: string
  refreshKey: string | number
  flow: DbAccessFlowSummary
  tableLabels: ReadonlyMap<string, string>
  full: boolean
  onFullChange: (full: boolean) => void
  selectedTableId: string | null
  onSelectTable: (tableId: string) => void
  onOpenCode: (file: string, line?: number) => void
  expanded: boolean
  onExpandedChange?: (expanded: boolean) => void
}

/** Sơ đồ của một luồng; đứng riêng để chỉ tải chi tiết khi đã chọn luồng, và tải lại khi đổi luồng hay chế độ gọn/đủ. */
function FlowSequencePanel({
  projectId,
  refreshKey,
  flow,
  tableLabels,
  full,
  onFullChange,
  selectedTableId,
  onSelectTable,
  onOpenCode,
  expanded,
  onExpandedChange
}: FlowPanelProps) {
  const { data, loading, error, reload } = useDbData('accessFlow', projectId, refreshKey, flow.id, full)

  const collapsed = data ? data.messages.filter((m) => m.collapsed > 0).length : 0
  const mergedDb = data ? data.lifelines.some((life) => life.id === 'D') : false
  const reduced = data ? data.compact && (data.stats.messages_hidden > 0 || collapsed > 0 || mergedDb) : false

  return (
    <section className="db-flow-panel" aria-label={tr('Sơ đồ tuần tự của luồng {name}', { name: flow.name })}>
      <header className="db-flow-head">
        <div>
          <h3 className="db-flow-title">{flow.name}</h3>
          <p className="db-doc-hint">
            {FLOW_KIND_LABEL[flow.kind]()}
            {flow.detail ? ` · ${flow.detail}` : ''}
            {flow.block ? ` · ${flow.block}` : ''}
            {flow.file && (
              <>
                {' · '}
                <button
                  type="button"
                  className="db-dict-link mono"
                  onClick={() => onOpenCode(flow.file as string, flow.line ?? undefined)}
                >
                  {flow.file}
                  {flow.line ? `:${flow.line}` : ''}
                </button>
              </>
            )}
          </p>
        </div>
        <div className="db-flow-head-actions">
          {onExpandedChange && (
            <button type="button" className="db-pill-btn" aria-pressed={expanded} onClick={() => onExpandedChange(!expanded)}>
              {expanded ? tr('Thu lại') : tr('Mở rộng')}
            </button>
          )}
          {data && (reduced || !data.compact) && (
            <button type="button" className="db-pill-btn" aria-pressed={full} onClick={() => onFullChange(!full)}>
              {full ? tr('Hiện gọn') : tr('Hiện đủ')}
            </button>
          )}
        </div>
      </header>

      <ul className="db-flow-tables" aria-label={tr('Bảng luồng này chạm tới')}>
        {flow.tables.map((id) => (
          <li key={id}>
            <button
              type="button"
              className="db-crud-col"
              aria-current={id === selectedTableId ? 'true' : undefined}
              onClick={() => onSelectTable(id)}
            >
              {displayTableName(tableLabels.get(id) ?? id)}
            </button>
          </li>
        ))}
      </ul>

      {loading && <CanvasState kind="loading" message={tr('Đang dựng sơ đồ tuần tự…')} />}
      {!loading && error && <CanvasState kind="error" message={msgText(error)} onRetry={reload} />}
      {!loading && !error && data && (
        <>
          {reduced && (
            <p className="db-crud-note" role="status">
              {tr(
                'Đang hiện gọn: tối đa 5 lifeline và 12 thông điệp. Chuỗi qua lớp bị ẩn thu thành "+N bước ẩn", các bảng gộp vào một lifeline CSDL khi hết chỗ.'
              )}
              {data.stats.messages_hidden > 0 &&
                ` ${tr('Còn {count} thông điệp ở cuối luồng chưa hiện; bấm "Hiện đủ" để xem hết.', { count: data.stats.messages_hidden })}`}
            </p>
          )}
          {!data.compact && (
            <p className="db-crud-note" role="status">
              {tr('Đang hiện đủ {count} thông điệp, không giới hạn lifeline.', { count: data.stats.messages_shown })}
            </p>
          )}
          {flow.truncated && (
            <p className="db-crud-note">
              {tr('Luồng gọi hàm gốc bị cắt ở giới hạn độ sâu hoặc số bước của engine nên có thể thiếu một vài nhánh.')}
            </p>
          )}
          <SequenceDiagram detail={data} onOpenCode={onOpenCode} />
        </>
      )}
    </section>
  )
}

export function AccessFlowMode({
  projectId,
  refreshKey,
  visibleTableIds,
  flowId,
  onFlowChange,
  full,
  onFullChange,
  selectedTableId,
  onSelectTable,
  onOpenCode,
  onResetFilters,
  expanded = false,
  onExpandedChange
}: AccessFlowModeProps) {
  const { data, loading, error, reload } = useDbData('accessFlows', projectId, refreshKey)
  const [kind, setKind] = useState<DbFlowKind | null>(null)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [pickedMethod, setMethod] = useState<string | null>(null)
  const methods = useMemo(
    () => [...new Set((data?.flows ?? []).flatMap((flow) => flowMethod(flow) ?? []))].sort(),
    [data]
  )
  const method = pickedMethod && methods.includes(pickedMethod) ? pickedMethod : null

  const filtered = useMemo(() => {
    if (!data) return []
    const list = filterFlows(data, { visibleTableIds, kind, query })
    return method ? list.filter((flow) => flowMethod(flow) === method) : list
  }, [data, visibleTableIds, kind, query, method])
  const paged = useMemo(() => pageFlows(filtered, page), [filtered, page])
  const tableLabels = useMemo(() => new Map((data?.tables ?? []).map((t) => [t.id, t.full_name])), [data])

  // Luồng đang chọn không còn trong danh sách (đổi bộ lọc, lập chỉ mục lại, chuyển dự án) thì chọn luồng đầu tiên còn lại.
  const effectiveId = filtered.some((f) => f.id === flowId) ? flowId : (filtered[0]?.id ?? null)
  const ready = data !== null
  useEffect(() => {
    if (ready && effectiveId !== flowId) onFlowChange(effectiveId)
  }, [ready, effectiveId, flowId, onFlowChange])

  const selected = filtered.find((f) => f.id === effectiveId) ?? null
  const kindCounts = useMemo(() => {
    const counts = new Map<DbFlowKind, number>()
    for (const flow of data?.flows ?? []) counts.set(flow.kind, (counts.get(flow.kind) ?? 0) + 1)
    return counts
  }, [data])

  if (loading) return <CanvasState kind="loading" message={tr('Đang tìm các luồng chạm bảng…')} />
  if (error) return <CanvasState kind="error" message={msgText(error)} onRetry={reload} />
  if (!data) return null

  if (data.status === 'empty') {
    return (
      <section className="db-doc-area db-flows" aria-label={tr('Luồng truy cập dữ liệu')}>
        <ZeroState list={data} />
      </section>
    )
  }

  const kinds = FLOW_KINDS.filter((k) => (kindCounts.get(k) ?? 0) > 0)

  return (
    <section className="db-doc-area db-flows" aria-label={tr('Luồng truy cập dữ liệu')}>
      <header className="db-doc-head">
        <div>
          <h2 className="db-doc-title">{tr('Luồng truy cập dữ liệu')}</h2>
          <p className="db-doc-hint">
            {tr(
              'Chọn một luồng để xem yêu cầu đi từ điểm vào, qua các hàm, tới bảng nào và tạo, đọc, sửa hay xoá dữ liệu. Suy ra từ mã nguồn; bấm vào một mũi tên để mở đúng dòng mã.'
            )}
          </p>
        </div>
        <div className="db-doc-actions">
          {kinds.length > 1 && (
            <div className="db-crud-groups" role="group" aria-label={tr('Lọc theo điểm vào')}>
              <span className="db-crud-groups-label">{tr('Điểm vào')}</span>
              <button
                type="button"
                className="db-pill-btn"
                aria-pressed={kind === null}
                onClick={() => {
                  setKind(null)
                  setPage(0)
                }}
              >
                {tr('Tất cả')}
              </button>
              {kinds.map((k) => (
                <button
                  key={k}
                  type="button"
                  className="db-pill-btn"
                  aria-pressed={kind === k}
                  onClick={() => {
                    setKind(k)
                    setPage(0)
                  }}
                >
                  {FLOW_KIND_LABEL[k]()} ({kindCounts.get(k)})
                </button>
              ))}
            </div>
          )}
          {methods.length > 1 && (
            <div className="db-crud-groups" role="group" aria-label={tr('Lọc theo method')}>
              <span className="db-crud-groups-label">Method</span>
              {[null, ...methods].map((item) => (
                <button
                  key={item ?? '*'}
                  type="button"
                  className="db-pill-btn"
                  aria-pressed={method === item}
                  onClick={() => {
                    setMethod(item)
                    setPage(0)
                  }}
                >
                  {item ?? tr('Mọi method')}
                </button>
              ))}
            </div>
          )}
          <input
            type="search"
            className="db-flows-search"
            value={query}
            placeholder={tr('Tìm luồng, tệp, khối…')}
            aria-label={tr('Tìm luồng')}
            onChange={(event) => {
              setQuery(event.target.value)
              setPage(0)
            }}
          />
        </div>
      </header>

      <p className="db-crud-summary" role="status">
        {tr('{flows} luồng chạm bảng · {tables} bảng được chạm', {
          flows: filtered.length,
          tables: new Set(filtered.flatMap((flow) => flow.tables)).size,
          flowCount: filtered.length,
          tableCount: new Set(filtered.flatMap((flow) => flow.tables)).size
        })}
        {data.stats.flows_total > data.stats.flows_with_access &&
          ` · ${tr('{count} luồng khác không chạm bảng nào', { count: data.stats.flows_total - data.stats.flows_with_access })}`}
      </p>
      {data.truncated && (
        <p className="db-crud-note" role="status">
          {tr('Engine chỉ trả 1000 luồng quan trọng nhất; hãy lọc theo điểm vào hoặc tìm theo tên.')}
        </p>
      )}

      {filtered.length === 0 ? (
        <div className="db-zero-card">
          <h2>{tr('Không tìm thấy luồng phù hợp')}</h2>
          <p>{tr('Thử từ khoá khác, chọn "Tất cả" điểm vào hoặc bỏ lọc schema để xem lại toàn bộ luồng.')}</p>
          <div className="db-zero-actions">
            <button
              type="button"
              className="db-tool-btn"
              onClick={() => {
                setKind(null)
                setMethod(null)
                setQuery('')
                setPage(0)
                onResetFilters()
              }}
            >
              {tr('Xoá bộ lọc')}
            </button>
          </div>
        </div>
      ) : (
        <div className={`db-flows-body${expanded ? ' is-expanded' : ''}`}>
          <nav className="db-flows-list" aria-label={tr('Danh sách luồng')}>
            <ul>
              {paged.items.map((flow) => (
                <li key={flow.id}>
                  <button
                    type="button"
                    className="db-flow-item"
                    aria-current={flow.id === effectiveId ? 'true' : undefined}
                    onClick={() => onFlowChange(flow.id)}
                  >
                    <span className="db-flow-kind">{FLOW_KIND_LABEL[flow.kind]()}</span>
                    <span className="db-flow-name">{flow.name}</span>
                    {flow.detail && <span className="db-flow-detail-line">{flow.detail}</span>}
                    <span className="db-flow-meta">
                      {tr('{tables} bảng · {reads} đọc · {writes} ghi', {
                        tables: flow.tables.length,
                        reads: flow.reads,
                        writes: flow.writes,
                        tableCount: flow.tables.length
                      })}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {paged.pageCount > 1 && (
              <div className="db-flows-pager">
                <button type="button" className="db-pill-btn" disabled={paged.page === 0} onClick={() => setPage(paged.page - 1)}>
                  {tr('Trước')}
                </button>
                <span role="status">{tr('Trang {page}/{pages}', { page: paged.page + 1, pages: paged.pageCount })}</span>
                <button
                  type="button"
                  className="db-pill-btn"
                  disabled={paged.page >= paged.pageCount - 1}
                  onClick={() => setPage(paged.page + 1)}
                >
                  {tr('Sau')}
                </button>
              </div>
            )}
          </nav>
          <div className="db-flows-detail">
            {selected && (
              <FlowSequencePanel
                key={selected.id}
                projectId={projectId}
                refreshKey={refreshKey}
                flow={selected}
                tableLabels={tableLabels}
                full={full}
                onFullChange={onFullChange}
                selectedTableId={selectedTableId}
                onSelectTable={onSelectTable}
                onOpenCode={onOpenCode}
                expanded={expanded}
                onExpandedChange={onExpandedChange}
              />
            )}
          </div>
        </div>
      )}

      <FlowLegend />
    </section>
  )
}
