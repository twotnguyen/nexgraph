import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import type { DeadCodeReport, GraphReport, HealthScore } from '@nexgraph/contracts/graph-types'
import { vi, tr } from '../../i18n/strings'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { kindLabel, kindStyle } from '../graph/kindStyle'
import { CanvasState } from '../../shared/ui/CanvasState'
import { AnimatedNumber } from '../../shared/ui/AnimatedNumber'
import { LessonsSection } from './LessonsSection'
import { PinnedReportBundle } from './PinnedReportBundle'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'

interface Props {
  projectId: string
  projectName?: string
  revision?: number
  onOpenNode: (id: string) => void
  /** Mở thẳng tệp:dòng trong editor cho Anti-pattern và Dead Code (W2.4). */
  onOpenCode?: (file: string, line?: number) => void
  onAsk: (question: string) => void
  onExportMarkdown: () => void
  /** Xuất đúng cộng đồng của dòng được bấm (P1-F2): id phạm vi `com:<n>` và nhãn để hộp thoại hiện. */
  onExportCommunity: (id: string, label: string) => void
  /** Chuyển nhanh sang tab Cố vấn nâng cấp dự án (PR-4). */
  onOpenUpgrades?: () => void
  /** Chuyển nhanh về tab gốc của mục đã ghim trong Báo cáo tổng hợp (M4). */
  onOpenView?: (viewId: string) => void
}

/** Chèn điểm ngắt sau dấu `/` để đường dẫn dài xuống dòng theo đoạn, không bẻ giữa tên tệp. */
const breakablePath = (file: string) =>
  file.split('/').flatMap((part, index, parts) => index < parts.length - 1 ? [`${part}/`, <wbr key={parts.slice(0, index + 1).join('/')} />] : [part])

const COMMUNITIES_PREVIEW_LIMIT = 10

const formatCommunityLabel = (label: string, locale: string): string => {
  if (locale === 'en') return label
  const m = /^Community\s+(\d+)$/.exec(label.trim())
  if (m) return `Cộng đồng ${m[1]}`
  if (label.startsWith('Cluster around ')) return `Cụm quanh ${label.slice('Cluster around '.length)}`
  return label
}

const formatReportFile = (file: string): string =>
  file === '__(graphify-external)' ? tr('Thư viện ngoài') : file

/** Chuyển chuỗi có dấu backtick thành nút `<code>` để không lộ ký tự `` ` `` thô trong Báo cáo (GUI-07). */
export function renderInlineCode(text?: string | null): ReactNode {
  if (!text) return text ?? ''
  if (!text.includes('`')) return text
  const parts = text.split(/`([^`]+)`/g)
  let offset = 0
  return parts.map((part, index) => {
    const start = offset
    offset += part.length + 1
    return index % 2 === 1 ? <code key={`${start}:${part}`} className="mono">{part}</code> : part
  })
}

const RELATION_LABELS: Record<string, { vi: string; en: string }> = {
  calls: { vi: 'gọi', en: 'calls' },
  imports: { vi: 'import', en: 'imports' },
  inherits: { vi: 'kế thừa', en: 'inherits' },
  implements: { vi: 'triển khai', en: 'implements' },
  tested_by: { vi: 'kiểm thử bởi', en: 'tested by' },
  documents: { vi: 'tài liệu cho', en: 'documents' },
  references: { vi: 'tham chiếu', en: 'references' },
  semantically_similar_to: { vi: 'tương đồng ngữ nghĩa', en: 'semantically similar' }
}

const formatRelation = (relation: string, locale: string): string => {
  const entry = RELATION_LABELS[relation.toLowerCase()]
  if (!entry) return relation
  return locale === 'en' ? entry.en : entry.vi
}

const shortNodeId = (id?: string | null): string => {
  if (!id) return ''
  const afterFile = id.includes('::') ? id.slice(id.indexOf('::') + 2) : id
  const hash = afterFile.indexOf('#')
  return hash > 0 ? afterFile.slice(0, hash) : afterFile
}

const formatWhyConfidence = (why: string, locale: string): string => {
  if (locale === 'en') return why
  return why
    .replace(/\bkết nối INFERRED\b/g, 'kết nối suy luận (INFERRED)')
    .replace(/\bkết nối AMBIGUOUS\b/g, 'kết nối chưa chắc (AMBIGUOUS)')
}

export function ReportView({ projectId, projectName, revision = 0, onOpenNode, onOpenCode, onAsk, onExportMarkdown, onExportCommunity, onOpenUpgrades, onOpenView }: Props) {
  const [report, setReport] = useState<GraphReport | null>(null)
  const [health, setHealth] = useState<HealthScore | null>(null)
  const [deadCode, setDeadCode] = useState<DeadCodeReport | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [retry, setRetry] = useState(0)
  const [showAllCommunities, setShowAllCommunities] = useState(false)
  const locale = useLocale()

  useEffect(() => {
    void projectId
    void revision
    setShowAllCommunities(false)
  }, [projectId, revision])

  useEffect(() => {
    void revision
    void retry
    let alive = true
    setReport(null)
    setHealth(null)
    setDeadCode(null)
    setError(null)
    window.nexgraph.graph
      .report(projectId, locale)
      .then((r) => alive && setReport(r))
      .catch((e: unknown) => alive && setError(errorMsg(e)))
    window.nexgraph.report?.health?.(projectId)
      .then((h) => alive && setHealth(h))
      .catch(() => {})
    window.nexgraph.report?.deadCode?.(projectId)
      .then((d) => alive && setDeadCode(d))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [projectId, revision, retry, locale])

  if (error) return <CanvasState kind="error" message={msgText(error)} onRetry={() => setRetry((n) => n + 1)} />
  if (!report) return <CanvasState kind="loading" message={vi.report.loading} />

  const maxDegree = Math.max(1, ...report.god_nodes.map((g) => g.degree))
  return (
    <div className="report-view">
      <header className="report-head">
        <h2>{vi.report.title}</h2>
        <button type="button" onClick={onExportMarkdown}>{vi.report.exportMd}</button>
      </header>
      <div className="report-kpis" aria-hidden="true">
        <div className="report-kpi" style={{ '--kpi-tone': 'var(--blue)' } as CSSProperties}>
          <strong><AnimatedNumber value={report.god_nodes.length} /></strong>
          <span>{tr('Node trung tâm')}</span>
        </div>
        <div className="report-kpi" style={{ '--kpi-tone': 'var(--teal)' } as CSSProperties}>
          <strong><AnimatedNumber value={report.communities.length} /></strong>
          <span>{tr('Cộng đồng')}</span>
        </div>
        <div className="report-kpi" style={{ '--kpi-tone': report.cycles.total > 0 ? 'var(--amber)' : 'var(--green)' } as CSSProperties}>
          <strong><AnimatedNumber value={report.cycles.total} /></strong>
          <span>{tr('Vòng import')}</span>
        </div>
        <div
          className="report-kpi"
          style={{ '--kpi-tone': report.gaps.isolated.total > 0 ? 'var(--violet)' : 'var(--green)' } as CSSProperties}
          title={tr('Nút đồ thị tách rời hoàn toàn (loại trừ khai báo đã nối qua cạnh chứa tệp/lớp CONTAINS/DEFINES); khác với chỉ số ký hiệu cô lập trong tab Nâng cấp.')}
        >
          <strong><AnimatedNumber value={report.gaps.isolated.total} /></strong>
          <span>{tr('Điểm cô lập')}</span>
        </div>
      </div>
      <p className="muted small report-scope-note" role="note">
        {tr('Lưu ý: Số nút và cạnh trong Báo cáo và Sơ đồ chỉ tính các thực thể mã nguồn và tài liệu tham gia phân tích (không gồm nút kho mã, thư mục và cạnh chứa cấu trúc), nên có thể nhỏ hơn tổng số nút/quan hệ trong CSDL ở màn Tổng quan.')}
      </p>
      {onOpenUpgrades && (
        <div className="report-advisor-banner">
          <div className="report-advisor-banner-text">
            <strong>{tr('Muốn biến các chỉ số này thành lộ trình cải thiện cụ thể?')}</strong>
            <span>{tr('Xem điểm sức khỏe 4 trục và gợi ý nâng cấp 3 cấp độ cùng trợ lý AI Nex.')}</span>
          </div>
          <button type="button" className="report-advisor-cta" onClick={onOpenUpgrades}>
            {tr('Mở tab Nâng cấp →')}
          </button>
        </div>
      )}
      {report.truncated && <p className="warn">{vi.report.truncated}</p>}
      {report.warnings?.map((warning) => <p className="warn" role="status" key={warning}>{warning}</p>)}

      <PinnedReportBundle projectId={projectId} projectName={projectName} revision={revision} onOpenView={onOpenView} />

      <section>
        <h3>{vi.report.godNodes}</h3>
        <p className="muted small">{vi.report.godNodesHint}</p>
        <table className="report-nodes">
          <thead><tr><th>{vi.report.colName}</th><th>{vi.report.colKind}</th><th>{vi.report.colFile}</th><th>{vi.report.colDegree}</th></tr></thead>
          <tbody>
            {report.god_nodes.length === 0 && <tr><td colSpan={4} className="muted">{tr('Chưa có nút phù hợp.')}</td></tr>}
            {report.god_nodes.map(({ node, degree }) => {
              const color = kindStyle(node.kind).color
              return (
              <tr key={node.id}>
                <td data-label={vi.report.colName}><button type="button" className="link" onClick={() => onOpenNode(node.id)}>{node.label}</button></td>
                <td data-label={vi.report.colKind}><span className="kind report-kind-pill" style={{ '--kind-c': color, color } as CSSProperties}>{kindLabel(node.kind)}</span></td>
                <td className="mono muted" data-label={vi.report.colFile} title={node.file ? `${node.file}${node.line_start ? `:${node.line_start}` : ''}` : undefined}>{node.file ? <>{breakablePath(node.file)}{node.line_start ? `:${node.line_start}` : ''}</> : ''}</td>
                <td data-label={vi.report.colDegree}>
                  <span className="report-bar-cell">
                    <span className="tabular-num">{formatNumber(degree)}</span>
                    <span className="report-mini-bar" aria-hidden="true"><span style={{ width: `${Math.max(8, Math.round((degree / maxDegree) * 100))}%` }} /></span>
                  </span>
                </td>
              </tr>
              )
            })}
          </tbody>
        </table>
      </section>

      <section>
        <h3>{vi.report.communities(report.communities.length)}</h3>
        <table>
          <thead><tr><th>{vi.report.colName}</th><th>{vi.report.colSize}</th><th>{vi.report.colCohesion}</th><th>{vi.report.colExport}</th></tr></thead>
          <tbody>
            {report.communities.length === 0 && <tr><td colSpan={4} className="muted">{tr('Chưa có dữ liệu nhóm.')}</td></tr>}
            {(showAllCommunities ? report.communities : report.communities.slice(0, COMMUNITIES_PREVIEW_LIMIT)).map((c) => {
              const displayLabel = formatCommunityLabel(c.label, locale)
              return (
                <tr key={c.id}>
                  <td>{displayLabel}</td>
                  <td className="tabular-num">{formatNumber(c.size)}</td>
                  <td>
                    <span className="report-bar-cell">
                      <span className="tabular-num">{c.cohesion.toFixed(2)}</span>
                      <span className="report-mini-bar report-mini-bar-teal" aria-hidden="true"><span style={{ width: `${Math.min(100, Math.round(c.cohesion * 100))}%` }} /></span>
                    </span>
                  </td>
                  <td><button type="button" className="link" aria-label={vi.report.exportCommunityNamed(displayLabel)}
                    onClick={() => onExportCommunity(c.id, displayLabel)}>{vi.report.exportCommunity}</button></td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {report.communities.length > COMMUNITIES_PREVIEW_LIMIT && (
          <p className="report-toggle-row">
            <button type="button" className="link" onClick={() => setShowAllCommunities((v) => !v)}>
              {showAllCommunities
                ? tr('Thu gọn')
                : tr('Xem tất cả {count} cộng đồng', { count: report.communities.length })}
            </button>
          </p>
        )}
      </section>

      {report.surprising.length > 0 && (
        <section>
          <h3>{vi.report.surprising}</h3>
          <ul className="report-list">
            {report.surprising.map((s) => (
              <li key={`${s.source}->${s.target}:${s.relation ?? ''}:${s.source_files.join(',')}`}>
                <b className="mono">{`${s.source} → ${s.target}`}</b>
                {s.relation && <span className="kind" title={s.relation}>{formatRelation(s.relation, locale)}</span>}
                {s.why && <span className="muted">{renderInlineCode(formatWhyConfidence(s.why, locale))}</span>}
                {s.source_files.length > 0 && <span className="mono muted small">{s.source_files.join(' · ')}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {report.questions.length > 0 && (
        <section>
          <h3>{vi.report.questions}</h3>
          <p className="muted small">{vi.report.questionsHint}</p>
          <ul className="report-list">
            {report.questions.map((q, i) => (
              (q.question || q.why) ? (
                <li key={`${i}:${q.question ?? 'note'}`}>
                  {q.question && <button type="button" className="link" onClick={() => onAsk(q.question)}>{renderInlineCode(q.question)}</button>}
                  {q.why && <span className="muted small">{renderInlineCode(q.why)}</span>}
                </li>
              ) : null
            ))}
          </ul>
        </section>
      )}

      <LessonsSection projectId={projectId} revision={revision} onOpenNode={onOpenNode} />

      <section>
        <h3>{vi.report.cycles(report.cycles.total)}</h3>
        {report.cycles.total === 0 && <p className="muted">{vi.report.noCycles}</p>}
        <ul className="report-list">
          {report.cycles.cycles.map((c) => (
            <li key={c.files.join('|')}>
              <span className="mono">{c.files.join(' → ')}</span>
              {c.size > c.files.length && <span className="muted small">{vi.report.cycleMore(c.size - c.files.length)}</span>}
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h3>{vi.report.freshness}</h3>
        {report.freshness.stale
          ? <p className="warn">{vi.report.stale(report.freshness.changed_files)}</p>
          : <p className="muted">{vi.report.freshOk}</p>}
        {report.freshness.index_commit && report.freshness.head_commit && (
          <p className="mono muted small">{vi.report.commits(report.freshness.index_commit.slice(0, 7), report.freshness.head_commit.slice(0, 7))}</p>
        )}
      </section>

      <section>
        <h3>{vi.report.gaps}</h3>
        <p className="muted small report-metric-note">
          {tr('Điểm cô lập ở Báo cáo chỉ đếm nút tách rời hoàn toàn trên đồ thị (không tính ký hiệu đã nối qua cạnh chứa tệp/lớp); tab Nâng cấp đếm rộng hơn mọi ký hiệu chưa có cạnh gọi hoặc tham chiếu.')}
        </p>
        {report.gaps.isolated.total === 0 && report.gaps.ambiguous_edges.total === 0 && <p className="muted">{vi.report.noGaps}</p>}
        {report.gaps.isolated.total > 0 && (
          <>
            <p>{vi.report.isolated(report.gaps.isolated.total)}</p>
            <ul className="report-list">
              {report.gaps.isolated.nodes.map((n) => (
                <li key={n.id}>
                  <button type="button" className="link" onClick={() => onOpenNode(n.id)}>{n.label}</button>
                  {n.file && <span className="mono muted small">{n.file === '__(graphify-external)' ? formatReportFile(n.file) : (n.line_start ? `${n.file}:${n.line_start}` : n.file)}</span>}
                </li>
              ))}
            </ul>
          </>
        )}
        {report.gaps.ambiguous_edges.total > 0 && (
          report.gaps.ambiguous_edges.edges.length > 0 ? (
            <details className="report-ambiguous-details">
              <summary>{vi.report.ambiguousEdges(report.gaps.ambiguous_edges.total)}</summary>
              <ul className="report-list">
                {report.gaps.ambiguous_edges.edges.map((edge) => (
                  <li key={`${edge.id}:${edge.source}->${edge.target}:${edge.type}`}>
                    <button type="button" className="link mono" title={edge.source} onClick={() => onOpenNode(edge.source)}>
                      {shortNodeId(edge.source)}
                    </button>
                    <span className="muted"> → </span>
                    <button type="button" className="link mono" title={edge.target} onClick={() => onOpenNode(edge.target)}>
                      {shortNodeId(edge.target)}
                    </button>
                    <span className="kind" title={edge.subtype ?? edge.type}>{formatRelation(edge.type, locale)}</span>
                    <span className="muted small tabular-num">{edge.confidence_score.toFixed(2)}</span>
                    {edge.evidence?.file && (
                      <span className="mono muted small">
                        {edge.evidence.file}{edge.evidence.line ? `:${edge.evidence.line}` : ''}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          ) : (
            <p>{vi.report.ambiguousEdges(report.gaps.ambiguous_edges.total)}</p>
          )
        )}
      </section>

      {report.benchmark && (
        <section>
          <h3>{vi.report.benchmark}</h3>
          <p>{vi.report.benchmarkText(formatNumber(report.benchmark.corpus_tokens), formatNumber(report.benchmark.graph_tokens), formatNumber(Math.round(report.benchmark.reduction)))}</p>
        </section>
      )}

      {report.diagnostics && (
        <section aria-label={tr('Kiểm toán đa cạnh & toàn vẹn')}>
          <h3>{tr('Kiểm toán đa cạnh & toàn vẹn')}</h3>
          <div className="report-audit-grid">
            <div className="report-audit-tile">
              <strong>{formatNumber(report.diagnostics.same_endpoint_group_count)}</strong>
              <span>{tr('Nhóm cạnh song song (SQLite)')}</span>
            </div>
            <div className="report-audit-tile">
              <strong>{formatNumber(report.diagnostics.directed_same_endpoint_collapsed_edges)}</strong>
              <span>{tr('Cạnh gộp khi xuất JSON đơn cạnh')}</span>
            </div>
            <div className="report-audit-tile">
              <strong>{formatNumber(report.diagnostics.unverified_node_count)}</strong>
              <span>{tr('Nút AI chưa kiểm chứng')}</span>
            </div>
            <div className="report-audit-tile">
              <strong>{formatNumber(report.diagnostics.unresolved_ref_count)}</strong>
              <span>{tr('Tham chiếu chưa phân giải')}</span>
            </div>
          </div>
          {report.diagnostics.top_examples.length > 0 && (
            <details className="report-ambiguous-details">
              <summary>{tr('Top {n} cặp nút đa quan hệ', { n: report.diagnostics.top_examples.length })}</summary>
              <ul className="report-list">
                {report.diagnostics.top_examples.map((ex) => (
                  <li key={`${ex.source}->${ex.target}`}>
                    <button type="button" className="link mono" title={ex.source} onClick={() => onOpenNode(ex.source)}>
                      {shortNodeId(ex.source)}
                    </button>
                    <span className="muted"> → </span>
                    <button type="button" className="link mono" title={ex.target} onClick={() => onOpenNode(ex.target)}>
                      {shortNodeId(ex.target)}
                    </button>
                    <span className="kind tabular-num">{tr('{n} cạnh', { n: ex.edge_count })}</span>
                    {ex.relations.length > 0 && <span className="mono muted small">{ex.relations.join(', ')}</span>}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}

      {report.hyperedges && report.hyperedges.length > 0 && (
        <section aria-label={tr('Quan hệ nhóm (Siêu cạnh)')}>
          <details className="report-ambiguous-details">
            <summary>{tr('Quan hệ nhóm (Siêu cạnh) ({n})', { n: report.hyperedge_count ?? report.hyperedges.length })}</summary>
            <ul className="report-list">
              {report.hyperedges.map((he) => (
                <li key={he.id}>
                  <b>{he.label}</b>{' '}
                  <span className="kind">{he.relation}</span>{' '}
                  <span className="muted small tabular-num">{he.confidence} ({he.confidence_score.toFixed(2)})</span>
                  {he.rationale && <span className="muted small"> · {he.rationale}</span>}
                  <div className="row">
                    {he.nodes.map((nid) => (
                      <button key={nid} type="button" className="link mono small" title={nid} onClick={() => onOpenNode(nid)}>
                        {shortNodeId(nid)}
                      </button>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          </details>
        </section>
      )}

      {health && (health.metrics.total_files > 0 || health.metrics.total_symbols > 0 || health.anti_patterns.length > 0) && (
        <section aria-label={tr('Điểm sức khoẻ kiến trúc')}>
          <h3>{tr('Điểm sức khoẻ kiến trúc')}</h3>
          <p className="muted small report-metric-note">
            {tr('Thước đo cấu trúc mã nguồn 5 chiều (vòng import, gắn kết cụm, god node, module mồ côi, mã chết) — chưa tính vi phạm tầng, CSDL và kiểm thử như Sức khỏe tổng thể 4 trục ở tab Nâng cấp.')}
          </p>
          <div className="report-health-head">
            <span
              className="health-score-badge"
              data-grade={health.grade}
              title={tr('Điểm cấu trúc tĩnh 5 chiều (vòng import, gắn kết cụm, god node, module mồ côi, mã chết) — khác với Sức khỏe tổng thể 4 trục ở tab Nâng cấp.')}
            >
              <span>{Math.round(health.score)}/100</span>
              <small>({health.grade})</small>
            </span>
            <span className="muted small">
              {tr('{cycles} vòng · gắn kết {cohesion} · {dead} mã chết tiềm năng', {
                cycles: formatNumber(health.metrics.cycle_count),
                cohesion: health.metrics.avg_cohesion.toFixed(2),
                dead: formatNumber(health.metrics.dead_code_count)
              })}
            </span>
          </div>
          {health.anti_patterns.length > 0 ? (
            <ul className="report-list">
              {health.anti_patterns.map((ap, idx) => (
                <li key={`${ap.kind}:${ap.file ?? ''}:${ap.line ?? idx}`}>
                  <span className="severity-pill" data-severity={ap.severity}>{ap.severity.toUpperCase()}</span>{' '}
                  <b>{ap.title}</b>{' '}
                  <span className="muted">{ap.message}</span>
                  {(ap.file || ap.node_id) && (
                    <button
                      type="button"
                      className="link mono small"
                      onClick={() => {
                        if (onOpenCode && ap.file) onOpenCode(ap.file, ap.line ?? 1)
                        else if (ap.node_id) onOpenNode(ap.node_id)
                      }}
                    >
                      {ap.file ? `${ap.file}${ap.line ? `:${ap.line}` : ''}` : shortNodeId(ap.node_id ?? '')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">{tr('Không phát hiện anti-pattern kiến trúc đáng chú ý.')}</p>
          )}
        </section>
      )}

      {deadCode && deadCode.items.length > 0 && (
        <section aria-label={tr('Mã chết tiềm năng')}>
          <details className="report-ambiguous-details">
            <summary>
              {tr('Mã chết tiềm năng ({n} / {total} symbol quét)', {
                n: formatNumber(deadCode.total),
                total: formatNumber(deadCode.scanned_symbols)
              })}
            </summary>
            <ul className="report-list">
              {deadCode.items.map((item) => (
                <li key={item.node_id}>
                  <button
                    type="button"
                    className="link mono"
                    onClick={() => {
                      if (onOpenCode && item.file) onOpenCode(item.file, item.line_start ?? 1)
                      else onOpenNode(item.node_id)
                    }}
                  >
                    {item.qualified_name || item.label}
                  </button>
                  {item.file && (
                    <span className="mono muted small">
                      {item.file}{item.line_start ? `:${item.line_start}` : ''}
                    </span>
                  )}
                  <span className="muted small">{item.reason}</span>
                </li>
              ))}
            </ul>
          </details>
        </section>
      )}
    </div>
  )
}
