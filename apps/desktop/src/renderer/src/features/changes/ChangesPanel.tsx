import type { Changes, GraphNode, StructuralDelta } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import { msgText, type Message } from '../../shared/lib/messages'
import { HIGHLIGHT_COLORS } from '../graph/kindStyle'
import { VerifyCard } from './VerifyCard'

interface Props {
  projectId?: string
  verifyRequest?: number
  changes: Changes | null
  loading: boolean
  error: Message | null
  callResolutionRate?: number | null
  unresolvedRefCount?: number | null
  onReload: () => void
  onOpenNode: (nodeId: string) => void
  onOpenCode?: (file: string, line?: number) => void
  onRunTargetedTests?: () => void
}

const score = (n: number) => n.toLocaleString('vi-VN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

const axisLabel = (axis: string): string => {
  if (axis === 'no_flows') return tr('chưa có luồng (no_flows)')
  if (axis === 'no_tests') return tr('chưa có test (no_tests)')
  if (axis === 'no_git') return tr('không dùng lịch sử Git')
  return axis
}

const hasDeltaIssues = (d: StructuralDelta | null | undefined): d is StructuralDelta =>
  !!d && (
    d.dangling_callers.length > 0
    || d.dangling_importers.length > 0
    || d.signature_changes.length > 0
    || d.new_import_cycles.length > 0
    || d.parse_errors.length > 0
    || d.suppressed_files.length > 0
  )

export function ChangesPanel({
  projectId,
  verifyRequest,
  changes,
  loading,
  error,
  callResolutionRate,
  unresolvedRefCount,
  onReload,
  onOpenNode,
  onOpenCode,
  onRunTargetedTests
}: Props) {
  const codeButton = (node: GraphNode) =>
    onOpenCode && node.file ? (
      <button type="button" className="link" onClick={() => onOpenCode(node.file as string, node.line_start ?? undefined)}>
        {vi.changes.openCode}
      </button>
    ) : null
  const nodeRow = (node: GraphNode, extra?: React.ReactNode) => (
    <li key={node.id} className="changes-row">
      <div className="changes-row-main">
        <button type="button" className="entry" onClick={() => onOpenNode(node.id)} title={node.file ?? undefined}>{((node.kind === 'method' || node.kind === 'function') && !node.is_test && node.qualified_name) || node.label}</button>
        {codeButton(node)}
      </div>
      {extra && <div className="changes-row-meta">{extra}</div>}
    </li>
  )

  const base = !changes
    ? null
    : changes.base === 'git_head' && changes.base_commit
      ? vi.changes.baseGit(changes.base_commit.slice(0, 7))
      : (changes.note ?? vi.changes.baseIndex)
  // Xem "Vùng ảnh hưởng nếu sửa" một node không có tệp thay đổi: nút nguồn nằm ở changed_nodes,
  // nên không được gate cả panel theo changed_files (A3 #1).
  const hasFiles = !!changes && changes.changed_files.length > 0
  const hasNodes = !!changes && changes.changed_nodes.length > 0
  const nodeOnly = hasNodes && !hasFiles
  const nothing = !!changes && !hasFiles && !hasNodes && changes.impacted.length === 0 && changes.tests.length === 0
  const delta = hasDeltaIssues(changes?.structural_delta) ? changes.structural_delta : null
  const risk = changes?.risk_summary ?? null
  const coupling = changes?.git_coupling ?? []

  return (
    <div className="changes-panel">
      <header className="changes-head">
        <h3>{vi.changes.title}</h3>
        <button type="button" onClick={onReload}>{vi.changes.reload}</button>
      </header>
      {base && <p className="muted">{base}</p>}
      {callResolutionRate != null && (
        <p className="muted small">
          {tr('Tỷ lệ phân giải lời gọi: {pct}%', { pct: Math.round(callResolutionRate * 100) })}
          {unresolvedRefCount != null ? ` · ${tr('{n} chưa phân giải', { n: formatNumber(unresolvedRefCount) })}` : ''}
        </p>
      )}
      {loading && <p role="status" className="muted">{vi.changes.loading}</p>}
      {error && <p role="alert" className="error">{msgText(error)}</p>}
      {delta && (
        <section className="delta-alert-card" role="alert" aria-label={tr('Cảnh báo vỡ cấu trúc')}>
          <h4>{tr('Cảnh báo vỡ cấu trúc')}</h4>
          {delta.suppressed_files.length > 0 && (
            <p className="small">
              {tr('Bỏ qua cảnh báo vỡ do lỗi cú pháp tại: {files}', { files: delta.suppressed_files.join(', ') })}
            </p>
          )}
          {delta.parse_errors.length > 0 && (
            <ul className="small">
              {delta.parse_errors.map((pe, i) => (
                <li key={`${pe.file}:${pe.line ?? i}`}>
                  <span className="mono">{pe.file}{pe.line ? `:${pe.line}` : ''}</span>: {pe.message}
                </li>
              ))}
            </ul>
          )}
          {delta.dangling_callers.length > 0 && (
            <div>
              <b className="small">{tr('Nơi gọi bị đứt ({n})', { n: delta.dangling_callers.length })}</b>
              <ul>
                {delta.dangling_callers.map((dc) => (
                  <li key={`${dc.caller_id}->${dc.target_id}:${dc.line ?? 0}`} className="small">
                    <button type="button" className="link" onClick={() => onOpenNode(dc.caller_id)}>{dc.caller_label}</button>
                    {' → '}<span className="mono">{dc.target_label}</span>
                    {dc.caller_file && onOpenCode && (
                      <button type="button" className="link mono" onClick={() => onOpenCode(dc.caller_file as string, dc.line ?? undefined)}>
                        {dc.caller_file}{dc.line ? `:${dc.line}` : ''}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {delta.dangling_importers.length > 0 && (
            <div>
              <b className="small">{tr('Import bị đứt ({n})', { n: delta.dangling_importers.length })}</b>
              <ul className="small mono">
                {delta.dangling_importers.map((di, i) => (
                  <li key={`${di.importer_file}:${di.target_file}:${i}`}>
                    {di.importer_file}{di.line ? `:${di.line}` : ''} → {di.target_file}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {delta.signature_changes.length > 0 && (
            <div>
              <b className="small">{tr('Đổi chữ ký hàm ({n})', { n: delta.signature_changes.length })}</b>
              <ul>
                {delta.signature_changes.map((sc) => (
                  <li key={sc.node_id} className="small">
                    <button type="button" className="link" onClick={() => onOpenNode(sc.node_id)}>{sc.qualified_name || sc.label}</button>
                    <div className="mono muted">{sc.old_signature ?? '—'} → {sc.new_signature ?? '—'}</div>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {delta.new_import_cycles.length > 0 && (
            <div>
              <b className="small">{tr('Vòng import mới ({n})', { n: delta.new_import_cycles.length })}</b>
              <ul className="small mono">
                {delta.new_import_cycles.map((c) => <li key={c.files.join('|')}>{c.files.join(' → ')}</li>)}
              </ul>
            </div>
          )}
        </section>
      )}
      {risk && (
        <section className="risk-card" aria-label={tr('Mức rủi ro ảnh hưởng')}>
          <div className="row">
            <span className="risk-badge" data-level={risk.level}>{risk.level}</span>
            <span className="muted small">
              {tr('{direct} trực tiếp · {impacted} ảnh hưởng · {flows} luồng · {modules} mô-đun', {
                direct: formatNumber(risk.direct),
                impacted: formatNumber(risk.impacted),
                flows: formatNumber(risk.flows),
                modules: formatNumber(risk.modules)
              })}
            </span>
          </div>
          {risk.unused_axes.length > 0 && (
            <p className="muted small">
              {tr('Thiếu trục dữ liệu: {axes}', { axes: risk.unused_axes.map(axisLabel).join(', ') })}
            </p>
          )}
        </section>
      )}
      {projectId && (
        <VerifyCard
          projectId={projectId}
          verifyRequest={verifyRequest}
          onOpenNode={onOpenNode}
          onOpenCode={onOpenCode}
          onRunTargetedTests={onRunTargetedTests}
        />
      )}
      {nothing && <p className="muted">{vi.changes.none}</p>}
      {changes?.truncated && <p className="muted">{vi.changes.truncated}</p>}
      {changes && hasFiles && (
        <section aria-label={vi.changes.changedFiles}>
          <h4>{vi.changes.changedFiles}</h4>
          <ul>
            {changes.changed_files.map((f) => (
              <li key={f.path}>
                <span className="status">{f.status}</span> <span className="mono">{f.path}</span>
                {onOpenCode && f.status !== 'D' && (
                  <button type="button" className="link" onClick={() => onOpenCode(f.path, undefined)}>{vi.changes.openCode}</button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {changes && hasNodes && (
        <section aria-label={nodeOnly ? vi.impact.sourceNode : vi.changes.changedNodes}>
          <h4>{nodeOnly ? vi.impact.sourceNode : vi.changes.changedNodes}</h4>
          <ul>{changes.changed_nodes.map((n) => nodeRow(n))}</ul>
        </section>
      )}
      {changes && (hasFiles || hasNodes) && (
        <>
          <section aria-label={vi.changes.impacted} style={{ color: HIGHLIGHT_COLORS.impacted }}>
            <h4>{vi.changes.impacted}</h4>
            {changes.impacted.length === 0 && <p className="muted">{vi.changes.noneImpacted}</p>}
            <ul>
              {changes.impacted.map((i) =>
                nodeRow(i.node, (
                  <>
                    <span className="changes-score tabular-num">{score(i.score)}</span>
                    <span className="changes-hop">{vi.changes.hops(i.hops)}</span>
                  </>
                ))
              )}
            </ul>
          </section>
          <section aria-label={vi.changes.tests} style={{ color: HIGHLIGHT_COLORS.test }}>
            <h4>{vi.changes.tests}</h4>
            {changes.tests.length === 0 && <p className="muted">{vi.changes.noneTests}</p>}
            <ul>{changes.tests.map((n) => nodeRow(n))}</ul>
          </section>
          {hasFiles && (
            <section aria-label={vi.changes.gaps} style={{ color: HIGHLIGHT_COLORS.gap }}>
              <h4>{vi.changes.gaps}</h4>
              {changes.test_gaps.length === 0 && <p className="muted">{vi.changes.noneGaps}</p>}
              <ul>{changes.test_gaps.map((n) => nodeRow(n))}</ul>
            </section>
          )}
        </>
      )}
      {coupling.length > 0 && (
        <section aria-label={tr('Tệp thường sửa cùng nhau (lịch sử Git)')}>
          <h4>{tr('Tệp thường sửa cùng nhau (lịch sử Git)')}</h4>
          <ul>
            {coupling.map((pair) => (
              <li key={`${pair.file_a}|${pair.file_b}`} className="changes-row">
                <div className="changes-row-main small">
                  {onOpenCode ? (
                    <button type="button" className="link mono" onClick={() => onOpenCode(pair.file_b, undefined)}>
                      {pair.file_a} ↔ {pair.file_b}
                    </button>
                  ) : (
                    <span className="mono">{pair.file_a} ↔ {pair.file_b}</span>
                  )}
                </div>
                <div className="changes-row-meta muted small tabular-num">
                  {tr('{n} lần · {pct}%', { n: pair.co_changes, pct: Math.round(pair.coupling * 100) })}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
