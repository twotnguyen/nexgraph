import type { NexGraphApi } from '@nexgraph/contracts/api'
import type { ArchDelta, GraphNode, PrAvailability, PrConflict, PrDetail, PrFilterOptions, PrList } from '@nexgraph/contracts/graph-types'
import type {
  PrConflictMatrixCell,
  PrDiffTourHunk,
  PrDiffTourResult,
  PrReviewGoal,
  PrRiskBreakdownItem,
  PrTriageItem,
  PrTriageResult,
  ReadPrHunkInput
} from '@nexgraph/contracts/m4-review'
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { useViewShortcuts, type LocalShortcutMeta } from '../../shared/lib/viewShortcuts'
import { CanvasState } from '../../shared/ui/CanvasState'
import { breakablePath } from '../../shared/ui/ViewShell'
import { SemanticDialog } from '../overview/SemanticDialog'
import { PrDiffTourPanel } from './PrDiffTourPanel'

export type PrsViewProps = {
  projectId: string
  onOpenNode: (id: string) => void
  onOpenHunk?: (hunk: PrDiffTourHunk) => void
  onOpenDiff?: (filePath: string, line?: number, hunk?: PrDiffTourHunk) => void
  onOpenCode?: (filePath: string, line?: number) => void
}

type PrImpactExtended = PrDetail & {
  risk_breakdown?: PrRiskBreakdownItem[]
  unmeasured_factors?: string[]
  diff_tour?: PrDiffTourResult | null
}

type ExtendedPrsBridge = NexGraphApi['prs'] & {
  triage?: (projectId: string, opts?: PrFilterOptions) => Promise<PrTriageResult>
  impact?: (
    projectId: string,
    prNumber: number,
    opts?: { sections?: string | string[]; view?: 'default' | 'review_first'; goal?: PrReviewGoal }
  ) => Promise<PrImpactExtended>
  diffTour?: (projectId: string, prNumber: number, opts?: { goal?: PrReviewGoal }) => Promise<PrDiffTourResult>
  markHunkRead?: (projectId: string, input: ReadPrHunkInput) => Promise<{ read: boolean; read_at?: number | null }>
  markPrHunkRead?: (projectId: string, input: ReadPrHunkInput) => Promise<{ read: boolean; read_at?: number | null }>
}

const PRS_VIEW_CSS = `
.prs-view-root {
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  overflow-x: hidden;
}

.prs-view-root > * {
  flex: 0 0 auto;
}

.prs-view-root > section,
.prs-view-root .report-head {
  min-width: 0;
  max-width: 100%;
}

.prs-view-root .report-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}

.prs-alert-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--color-error-red) 50%, var(--color-border));
  border-radius: 8px;
  background: var(--error-soft);
  color: var(--color-error-red);
  font-size: 12.5px;
  min-width: 0;
}

.prs-alert-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1 1 240px;
}

.prs-table-wrap {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow-x: auto;
}

.prs-table-wrap table {
  width: 100%;
  border-collapse: collapse;
}

.prs-triage-section,
.prs-matrix-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--panel);
  min-width: 0;
}

.prs-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px 12px;
  min-width: 0;
}

.prs-section-head h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
}

.prs-triage-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.prs-triage-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  min-width: 0;
}

.prs-triage-card[data-selected='true'] {
  border-color: var(--blue);
}

.prs-triage-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.prs-triage-card-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 260px;
}

.prs-risk-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  border: 1px solid var(--color-border);
  white-space: nowrap;
}

.prs-risk-pill[data-level='CRITICAL'] {
  background: var(--error-soft);
  border-color: color-mix(in srgb, var(--color-error-red) 55%, var(--color-border));
  color: var(--color-error-red);
}

.prs-risk-pill[data-level='HIGH'] {
  background: color-mix(in srgb, var(--orange) 16%, var(--color-surface));
  border-color: color-mix(in srgb, var(--orange) 50%, var(--color-border));
  color: var(--orange);
}

.prs-risk-pill[data-level='MEDIUM'] {
  background: var(--amber-soft);
  border-color: color-mix(in srgb, var(--amber) 50%, var(--color-border));
  color: var(--amber);
}

.prs-risk-pill[data-level='LOW'] {
  background: var(--success-soft);
  border-color: color-mix(in srgb, var(--green) 45%, var(--color-border));
  color: var(--green);
}

.prs-risk-pill[data-level='UNMEASURED'] {
  background: var(--panel);
  border-color: var(--color-border);
  color: var(--color-muted);
}

.prs-breakdown-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 8px;
  min-width: 0;
}

.prs-breakdown-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--panel);
  min-width: 0;
}

.prs-breakdown-card.is-unmeasured {
  border-style: dashed;
  background: var(--color-surface);
}

.prs-breakdown-head {
  display: flex;
  flex-wrap: nowrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.prs-breakdown-score {
  flex-shrink: 0;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.prs-breakdown-paths {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
}

.prs-path-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-surface);
  font-size: 11px;
  max-width: 100%;
  overflow-wrap: break-word;
  word-break: normal;
}

.prs-matrix-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 8px;
  min-width: 0;
}

.prs-matrix-cell {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  min-width: 0;
}

.prs-matrix-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.prs-matrix-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--color-border);
  background: var(--panel);
}

.prs-matrix-badge.is-cluster {
  background: var(--amber-soft);
  border-color: color-mix(in srgb, var(--amber) 45%, var(--color-border));
  color: var(--amber);
}

.prs-matrix-badge.is-overlap {
  background: var(--error-soft);
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  color: var(--color-error-red);
}

.prs-matrix-badge.is-none {
  background: var(--panel);
  color: var(--color-muted);
}

.prs-review-block {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
`

const loc = (n: GraphNode) => (n.file ? (n.line_start ? `${n.file}:${n.line_start}` : n.file) : '')

const UNMEASURED_FACTOR_LABELS: Record<string, string> = {
  coverage: 'Độ phủ kiểm thử (coverage)',
  ci: 'Trạng thái CI',
  tests: 'Kiểm thử',
  security: 'Bảo mật',
  ownership: 'Chủ sở hữu'
}

function formatUnmeasuredFactor(factor: string, breakdown?: readonly PrRiskBreakdownItem[]): string {
  const fromBreakdown = breakdown?.find((b) => b.factor === factor)?.label
  if (fromBreakdown) return `${fromBreakdown} (${factor})`
  const mapped = UNMEASURED_FACTOR_LABELS[factor.trim().toLowerCase()]
  return mapped ? tr(mapped) : factor
}

function availabilityMessage(availability: PrAvailability): string {
  switch (availability.reason) {
    case 'gh_missing':
      return tr('Thiếu GitHub CLI (gh) — không thể tải pull request từ GitHub.')
    case 'gh_auth':
      return tr('GitHub CLI (gh) chưa đăng nhập — hãy đăng nhập gh trước khi xem PR.')
    case 'not_github':
      return tr('Remote Git hiện tại không khớp kho GitHub (sai remote hoặc chưa có remote GitHub).')
    case 'gh_timeout':
      return tr('GitHub CLI (gh) quá thời gian phản hồi.')
    case 'gh_failed':
      return tr('Gọi GitHub CLI (gh) thất bại.')
    default:
      return tr('Không thể kết nối GitHub để đọc pull request.')
  }
}

function RiskBreakdownList({
  items,
  unmeasuredFactors,
  onOpenCode
}: {
  items: readonly PrRiskBreakdownItem[]
  unmeasuredFactors?: readonly string[]
  onOpenCode?: (filePath: string, line?: number) => void
}) {
  if (items.length === 0 && (!unmeasuredFactors || unmeasuredFactors.length === 0)) return null
  return (
    <div className="prs-breakdown-grid" aria-label={tr('Giải thích thành phần rủi ro')}>
      {items.map((factor) => {
        const isUnmeasured = !factor.measured || factor.contribution === null
        return (
          <div
            key={factor.factor}
            className={`prs-breakdown-card${isUnmeasured ? ' is-unmeasured' : ''}`}
            data-factor={factor.factor}
            data-measured={String(!isUnmeasured)}
          >
            <div className="prs-breakdown-head">
              <strong className="small">{factor.label}</strong>
              <span className="prs-breakdown-score">
                {isUnmeasured
                  ? tr('Chưa đo được')
                  : `+${formatNumber(factor.contribution ?? 0)}`}
              </span>
            </div>
            <span className="muted small">{factor.reason}</span>
            {factor.relative_paths && factor.relative_paths.length > 0 && (
              <div className="prs-breakdown-paths">
                {factor.relative_paths.map((rel) =>
                  onOpenCode ? (
                    <button
                      key={rel}
                      type="button"
                      className="prs-path-chip mono link"
                      onClick={() => onOpenCode(rel)}
                    >
                      {breakablePath(rel)}
                    </button>
                  ) : (
                    <span key={rel} className="prs-path-chip mono">
                      {breakablePath(rel)}
                    </span>
                  )
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function ConflictMatrixSection({
  cells
}: {
  cells: readonly PrConflictMatrixCell[]
}) {
  if (cells.length === 0) return null
  return (
    <section className="prs-matrix-section" aria-label={tr('Ma trận xung đột PR')}>
      <div className="prs-section-head">
        <h3>{tr('Ma trận xung đột PR')}</h3>
        <span className="muted small">
          {tr('Phân biệt rõ Cùng cụm (chỉ gợi ý tham khảo) với Chồng hunk (xung đột dòng thật).')}
        </span>
      </div>
      <div className="prs-matrix-grid">
        {cells.map((cell) => {
          const isAdvisoryOnly = cell.advisory_only ?? (cell.sameCluster && cell.sharedHunks === 0)
          return (
            <div
              key={`${cell.pr_a}-${cell.pr_b}`}
              className="prs-matrix-cell"
              data-pair={`${cell.pr_a}-${cell.pr_b}`}
            >
              <div className="prs-section-head">
                <strong className="mono">#{cell.pr_a} ↔ #{cell.pr_b}</strong>
                {isAdvisoryOnly && (
                  <span className="muted small">{tr('Chỉ gợi ý cùng cụm')}</span>
                )}
              </div>
              <div className="prs-matrix-badges">
                <span
                  className={`prs-matrix-badge ${cell.sameCluster ? 'is-cluster' : 'is-none'}`}
                  data-same-cluster={String(cell.sameCluster)}
                >
                  {cell.sameCluster ? tr('Cùng cụm') : tr('Khác cụm')}
                </span>
                <span
                  className={`prs-matrix-badge ${cell.sharedHunks > 0 ? 'is-overlap' : 'is-none'}`}
                  data-shared-hunks={String(cell.sharedHunks)}
                >
                  {cell.sharedHunks > 0
                    ? tr('Chồng hunk: {n}', { n: formatNumber(cell.sharedHunks) })
                    : tr('0 hunk chồng')}
                </span>
              </div>
              {cell.shared_files.length > 0 && (
                <div className="mono muted small">
                  {tr('Tệp chung')}: {cell.shared_files.join(', ')}
                </div>
              )}
              {cell.shared_clusters.length > 0 && (
                <div className="muted small">
                  {tr('Cụm liên quan')}: {cell.shared_clusters.join(', ')}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

function NodeItems({ nodes, onOpenNode }: { nodes: GraphNode[]; onOpenNode: (id: string) => void }) {
  return (
    <ul className="report-list">
      {nodes.map((n) => (
        <li key={n.id}>
          <button type="button" className="link" onClick={() => onOpenNode(n.id)}>{n.label}</button>
          <span className="mono muted small">{loc(n)}</span>
        </li>
      ))}
    </ul>
  )
}

type ExtendedArchDelta = ArchDelta & { comparable?: boolean }

const NON_COMPARABLE_DELTA_STATUSES = new Set([
  'no_git',
  'not_repo',
  'missing_snapshot',
  'partial',
  'shallow_clone',
  'invalid_scope',
  'invalid_ref'
])

function isArchDeltaIncomparable(delta: ExtendedArchDelta): boolean {
  return (
    delta.comparable === false ||
    (typeof delta.status === 'string' && NON_COMPARABLE_DELTA_STATUSES.has(delta.status))
  )
}

function archDeltaIncomparableMessage(delta: ExtendedArchDelta): string {
  const detailReason = delta.partial_reason?.trim()
  switch (delta.status) {
    case 'no_git':
      return detailReason || tr('Thiếu Git trên máy — không thể so sánh khác biệt kiến trúc với nhánh gốc.')
    case 'not_repo':
      return detailReason || tr('Thư mục dự án không phải kho Git — không thể so sánh khác biệt kiến trúc.')
    case 'missing_snapshot':
      return detailReason || tr('Thiếu snapshot đồ thị hoặc cây mã tại nhánh gốc để so sánh.')
    case 'shallow_clone':
      return detailReason || tr('Kho Git dạng shallow clone — thiếu lịch sử để so sánh đầy đủ với nhánh gốc.')
    case 'invalid_scope':
      return detailReason || tr('Phạm vi so sánh kiến trúc không hợp lệ.')
    case 'invalid_ref':
      return detailReason || tr('Tên nhánh hoặc mốc Git không hợp lệ để so sánh kiến trúc.')
    case 'partial':
      return detailReason || tr('Dữ liệu so sánh kiến trúc chưa đầy đủ (partial) — không thể kết luận 0 thay đổi.')
    default:
      return detailReason || tr('Không thể so sánh khác biệt kiến trúc với nhánh gốc.')
  }
}

function mergeDetailKeepingImpact(prev: PrImpactExtended | null, incoming: PrDetail): PrImpactExtended {
  if (!prev) return incoming
  return {
    ...incoming,
    ...(prev.risk_breakdown !== undefined ? { risk_breakdown: prev.risk_breakdown } : {}),
    ...(prev.unmeasured_factors !== undefined ? { unmeasured_factors: prev.unmeasured_factors } : {}),
    ...(prev.diff_tour !== undefined ? { diff_tour: prev.diff_tour } : {})
  }
}

function mergeImpactIntoDetail(prev: PrImpactExtended | null, imp: PrImpactExtended): PrImpactExtended {
  if (!prev) return imp
  return {
    ...prev,
    ...imp,
    pr: imp.pr ?? prev.pr,
    changed_files: imp.changed_files ?? prev.changed_files,
    changed_nodes: imp.changed_nodes ?? prev.changed_nodes,
    impacted: imp.impacted ?? prev.impacted,
    tests: imp.tests ?? prev.tests,
    test_gaps: imp.test_gaps ?? prev.test_gaps,
    stale_docs: imp.stale_docs ?? prev.stale_docs,
    unreferenced: imp.unreferenced ?? prev.unreferenced,
    test_selection: imp.test_selection ?? prev.test_selection,
    comment: imp.comment ?? prev.comment
  }
}

function Review({
  projectId,
  d,
  riskBreakdown,
  unmeasuredFactors,
  onOpenNode,
  onOpenCode
}: {
  projectId: string
  d: PrDetail
  riskBreakdown?: readonly PrRiskBreakdownItem[]
  unmeasuredFactors?: readonly string[]
  onOpenNode: (id: string) => void
  onOpenCode?: (filePath: string, line?: number) => void
}) {
  const [copied, setCopied] = useState<Message | null>(null)
  const [showDelta, setShowDelta] = useState(false)
  const [archDelta, setArchDelta] = useState<ExtendedArchDelta | null>(null)
  const [deltaBusy, setDeltaBusy] = useState(false)
  const [deltaErr, setDeltaErr] = useState<Message | null>(null)
  const deltaReqRef = useRef(0)
  const hasArchDeltaApi = typeof window.nexgraph.arch?.delta === 'function'
  const sel = d.test_selection
  const copy = () => void navigator.clipboard.writeText(d.comment).then(() => setCopied(msg('Đã sao chép'))).catch(() => setCopied(msg('Không truy cập được clipboard')))

  useEffect(() => {
    void projectId
    void d.pr.number
    deltaReqRef.current += 1
    setCopied(null)
    setShowDelta(false)
    setArchDelta(null)
    setDeltaBusy(false)
    setDeltaErr(null)
  }, [projectId, d.pr.number])

  const loadDelta = async () => {
    const deltaFn = window.nexgraph.arch?.delta
    if (typeof deltaFn !== 'function') return
    const req = ++deltaReqRef.current
    setDeltaBusy(true)
    setDeltaErr(null)
    try {
      const next = (await deltaFn(projectId, { base: d.pr.base })) as ExtendedArchDelta
      if (req !== deltaReqRef.current) return
      setArchDelta(next)
    } catch (e) {
      if (req !== deltaReqRef.current) return
      setDeltaErr(errorMsg(e))
    } finally {
      if (req === deltaReqRef.current) setDeltaBusy(false)
    }
  }

  const toggleDelta = async () => {
    if (!hasArchDeltaApi) return
    if (showDelta) {
      setShowDelta(false)
      return
    }
    setShowDelta(true)
    if (archDelta && !isArchDeltaIncomparable(archDelta)) return
    await loadDelta()
  }

  const deltaIncomparable = archDelta ? isArchDeltaIncomparable(archDelta) : false

  return (
    <section aria-label={vi.prs.review(d.pr.number)} className="prs-review-block">
      <header className="report-head">
        <h3>{vi.prs.review(d.pr.number)}</h3>
        {hasArchDeltaApi && (
          <button type="button" onClick={() => void toggleDelta()}>
            {showDelta ? tr('Ẩn khác biệt kiến trúc') : tr('So với nhánh gốc')}
          </button>
        )}
        <button type="button" onClick={copy}>{vi.prs.copy}</button>
        {copied && <span role="status" className="muted small">{msgText(copied)}</span>}
      </header>
      {showDelta && hasArchDeltaApi && (
        <div className="arch-delta-bar" role="region" aria-label={tr('Khác biệt kiến trúc PR')}>
          {deltaBusy && <span className="muted">{tr('Đang so sánh kiến trúc…')}</span>}
          {deltaErr && <span role="alert" className="error">{msgText(deltaErr)}</span>}
          {archDelta && !deltaBusy && deltaIncomparable && (
            <>
              <span role="alert" className="error">{archDeltaIncomparableMessage(archDelta)}</span>
              <button type="button" onClick={() => void loadDelta()}>
                {tr('Thử lại')}
              </button>
            </>
          )}
          {archDelta && !deltaBusy && !deltaIncomparable && (
            <>
              <span className="arch-delta-pill is-added">+{archDelta.summary.added_blocks} {tr('khối')} · +{archDelta.summary.added_links} {tr('cạnh')}</span>
              <span className="arch-delta-pill is-removed">-{archDelta.summary.removed_blocks} {tr('khối')} · -{archDelta.summary.removed_links} {tr('cạnh')}</span>
              <span className="arch-delta-pill is-changed">~{archDelta.summary.changed_blocks} {tr('khối')} · ~{archDelta.summary.changed_links} {tr('cạnh')}</span>
              {archDelta.new_cycle_link && <span className="arch-delta-pill is-cycle">{tr('Phát sinh vòng phụ thuộc mới')}</span>}
              {archDelta.summary.new_reverse_links > 0 && (
                <span className="arch-delta-pill is-cycle">{tr('{n} cạnh ngược chiều mới', { n: archDelta.summary.new_reverse_links })}</span>
              )}
            </>
          )}
        </div>
      )}
      <p><b>{d.pr.title}</b> <span className="muted small">{vi.prs.meta(d.pr.author, d.pr.branch, d.pr.base)}</span></p>
      <p className="muted small">{vi.prs.notPosted}</p>
      {d.truncated && <p className="warn">{vi.prs.truncatedDetail}</p>}

      {riskBreakdown && riskBreakdown.length > 0 && (
        <div>
          <h4>{tr('Phân rã rủi ro PR')}</h4>
          <RiskBreakdownList items={riskBreakdown} unmeasuredFactors={unmeasuredFactors} onOpenCode={onOpenCode} />
        </div>
      )}

      <h4>{vi.prs.changedFiles(d.changed_files.length)}</h4>
      <ul className="report-list">
        {d.changed_files.map((f) => <li key={f.path} className="mono small">{`${f.status} ${f.old_path ? `${f.old_path} → ` : ''}${f.path}`}</li>)}
      </ul>

      <h4>{vi.prs.impacted(d.impacted.length)}</h4>
      {d.impacted.length === 0 && <p className="muted">{vi.prs.noImpact}</p>}
      <ul className="report-list">
        {d.impacted.slice(0, 30).map((i) => (
          <li key={i.node.id}>
            <button type="button" className="link" onClick={() => onOpenNode(i.node.id)}>{i.node.label}</button>
            <span className="mono muted small">{`${loc(i.node)} · ${i.score.toFixed(2)} · ${i.hops}`}</span>
          </li>
        ))}
      </ul>

      {d.test_gaps.length > 0 && <><h4>{vi.prs.testGaps}</h4><NodeItems nodes={d.test_gaps} onOpenNode={onOpenNode} /></>}
      {d.stale_docs.length > 0 && <>
        <h4>{vi.prs.staleDocs}</h4>
        <ul className="report-list">
          {d.stale_docs.map((s) => (
            <li key={s.node.id}>
              <button type="button" className="link" onClick={() => onOpenNode(s.node.id)}>{s.node.label}</button>
              <span className="mono muted small">{loc(s.node)}</span>
              <span className="muted small">{vi.prs.staleDoc(s.symbols.join(', '))}</span>
            </li>
          ))}
        </ul>
      </>}
      {d.unreferenced.length > 0 && <>
        <h4>{vi.prs.unreferenced}</h4>
        <p className="muted small">{vi.prs.unreferencedHint}</p>
        <NodeItems nodes={d.unreferenced.map((u) => u.node)} onOpenNode={onOpenNode} />
      </>}

      <h4>{vi.prs.tests}</h4>
      {sel.run_all && <p className="warn">{vi.prs.runAll} {sel.reasons.join('; ')}</p>}
      {sel.commands.map((c) => <pre key={c} className="mono small">{c}</pre>)}
      {!sel.run_all && sel.commands.length === 0 && <p className="muted">{vi.prs.noTests}</p>}
      {d.cross_repo != null && <>
        <h4>{vi.prs.crossRepo}</h4>
        {d.cross_repo.length === 0 ? <p className="muted">{vi.prs.noCrossRepo}</p> : (
          <ul className="report-list">
            {d.cross_repo.map((hit) => (
              <li key={`${hit.project_id}|${hit.node_id}|${hit.via}`}>
                <span className="mono small">{hit.node_id}</span>
                <span className="muted small">{vi.prs.crossRepoHit(hit.project_id, hit.via, hit.file ? `${hit.file}${hit.line ? `:${hit.line}` : ''}` : '')}</span>
              </li>
            ))}
          </ul>
        )}
      </>}
    </section>
  )
}

function conflictToMatrixCells(conflicts: readonly PrConflict[]): PrConflictMatrixCell[] {
  return conflicts
    .filter((c) => c.sameCluster !== undefined || c.sharedHunks !== undefined)
    .map((c) => {
      const sameCluster = Boolean(c.sameCluster)
      const sharedHunks = typeof c.sharedHunks === 'number' ? c.sharedHunks : 0
      return {
        pr_a: c.a,
        pr_b: c.b,
        sameCluster,
        sharedHunks,
        shared_files: c.files,
        shared_clusters: [],
        advisory_only: sameCluster && sharedHunks === 0
      }
    })
}

const PRS_LOCAL_SHORTCUTS: readonly LocalShortcutMeta[] = [
  { key: 'j', title: 'Hunk tiếp theo trong PR tour', category: 'Pull request', scope: 'PrsView' },
  { key: 'k', title: 'Hunk trước đó trong PR tour', category: 'Pull request', scope: 'PrsView' },
  { key: 'r', title: 'Đánh dấu đã đọc / chưa đọc hunk hiện tại', category: 'Pull request', scope: 'PrsView' }
]

export function PrsView({ projectId, onOpenNode, onOpenHunk, onOpenDiff, onOpenCode }: PrsViewProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const filterInputRef = useRef<HTMLInputElement>(null)
  const visibleTourHunksRef = useRef<PrDiffTourHunk[]>([])
  const [activeHunkDigest, setActiveHunkDigest] = useState<string | null>(null)
  const [list, setList] = useState<(PrList & { availability?: PrAvailability }) | null>(null)
  const [triageData, setTriageData] = useState<PrTriageResult | null>(null)
  const [triageError, setTriageError] = useState<Message | null>(null)
  const [availabilityError, setAvailabilityError] = useState<PrAvailability | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [retry, setRetry] = useState(0)
  const [picked, setPicked] = useState<number | null>(null)
  const [detail, setDetail] = useState<PrImpactExtended | null>(null)
  const [detailError, setDetailError] = useState<Message | null>(null)
  const [impactLoading, setImpactLoading] = useState(false)
  const [impactError, setImpactError] = useState<Message | null>(null)
  const [tour, setTour] = useState<PrDiffTourResult | null>(null)
  const [tourLoading, setTourLoading] = useState(false)
  const [tourError, setTourError] = useState<Message | null>(null)
  const [markError, setMarkError] = useState<Message | null>(null)
  const [busyDigest, setBusyDigest] = useState<string | null>(null)
  const [tourGoal, setTourGoal] = useState<PrReviewGoal>('impact')
  const [tourRetry, setTourRetry] = useState(0)
  const [triageDialogOpen, setTriageDialogOpen] = useState(false)
  const [prState, setPrState] = useState<'open' | 'closed' | 'all'>('open')
  const [baseDraft, setBaseDraft] = useState('')
  const [baseFilter, setBaseFilter] = useState('')
  const [wrongBaseOnly, setWrongBaseOnly] = useState(false)

  useEffect(() => {
    void retry
    let alive = true
    setList(null)
    setTriageData(null)
    setTriageError(null)
    setAvailabilityError(null)
    setError(null)
    setPicked(null)
    setDetail(null)
    setDetailError(null)
    setImpactLoading(false)
    setImpactError(null)
    setTour(null)
    setTourLoading(false)
    setTourError(null)
    setMarkError(null)

    const prsApi = window.nexgraph.prs as ExtendedPrsBridge
    const isDefault = prState === 'open' && !baseFilter && !wrongBaseOnly
    const opts: PrFilterOptions | undefined = isDefault
      ? undefined
      : {
          state: prState,
          ...(baseFilter ? { base: baseFilter } : {}),
          ...(wrongBaseOnly ? { wrongBase: true } : {})
        }

    const reqList = opts ? prsApi.list(projectId, opts) : prsApi.list(projectId)
    void reqList
      .then(async (r) => {
        if (!alive) return
        const ext = r as PrList & { availability?: PrAvailability }
        setList(ext)
        if (ext.availability && !ext.availability.available) {
          setAvailabilityError(ext.availability)
          return
        }
        if (ext.prs.length === 0 && !ext.repo && typeof prsApi.status === 'function') {
          try {
            const st = await prsApi.status(projectId)
            if (alive && !st.available && st.reason) {
              setAvailabilityError(st)
            }
          } catch (e) {
            if (alive) setError(errorMsg(e))
          }
        }
      })
      .catch((e) => {
        if (alive) setError(errorMsg(e))
      })

    if (typeof prsApi.triage === 'function') {
      void prsApi
        .triage(projectId, opts)
        .then((res) => {
          if (!alive) return
          setTriageData(res)
          if (res.availability && !res.availability.available) {
            setAvailabilityError(res.availability)
          }
        })
        .catch((e) => {
          if (alive) setTriageError(errorMsg(e))
        })
    }

    return () => { alive = false }
  }, [projectId, retry, prState, baseFilter, wrongBaseOnly])

  const applyBase = (e: FormEvent) => {
    e.preventDefault()
    setBaseFilter(baseDraft.trim())
  }

  // Tải chi tiết PR chỉ khi đổi dự án hoặc đổi PR; không làm mới/gỡ Review khi đổi mục tiêu tour đọc diff.
  useEffect(() => {
    if (picked == null) return
    let alive = true
    const prsApi = window.nexgraph.prs as ExtendedPrsBridge
    setDetail(null)
    setDetailError(null)
    setMarkError(null)

    prsApi.detail(projectId, picked)
      .then((r) => {
        if (!alive) return
        setDetail((prev) => mergeDetailKeepingImpact(prev, r))
      })
      .catch((e) => {
        if (alive) setDetailError(errorMsg(e))
      })

    return () => { alive = false }
  }, [projectId, picked])

  // Tải impact & tour đọc diff theo mục tiêu (goal) hoặc khi bấm Thử lại.
  useEffect(() => {
    if (picked == null) return
    void tourRetry
    let alive = true
    const prsApi = window.nexgraph.prs as ExtendedPrsBridge
    const hasImpact = typeof prsApi.impact === 'function'
    const hasDiffTour = typeof prsApi.diffTour === 'function'
    setImpactLoading(hasImpact)
    setImpactError(null)
    setTour(null)
    setTourLoading(hasDiffTour)
    setTourError(null)
    setMarkError(null)

    if (hasImpact) {
      prsApi
        .impact?.(projectId, picked, { sections: 'risk', view: 'review_first', goal: tourGoal })
        .then((imp) => {
          if (!alive) return
          setDetail((prev) => mergeImpactIntoDetail(prev, imp))
          if (imp.diff_tour) {
            const impTour = imp.diff_tour
            setTour((prev) => (!prev || prev.hunks.length === 0 ? impTour : prev))
          }
        })
        .catch((e) => {
          if (alive) setImpactError(errorMsg(e))
        })
        .finally(() => {
          if (alive) setImpactLoading(false)
        })
    }

    if (hasDiffTour) {
      prsApi
        .diffTour?.(projectId, picked, { goal: tourGoal })
        .then((t) => {
          if (!alive) return
          setTour((prev) => (t.hunks.length > 0 || !prev || prev.hunks.length === 0 ? t : prev))
        })
        .catch((e) => {
          if (alive) setTourError(errorMsg(e))
        })
        .finally(() => {
          if (alive) setTourLoading(false)
        })
    }

    return () => { alive = false }
  }, [projectId, picked, tourGoal, tourRetry])

  const handleToggleHunkRead = useCallback(
    async (hunk: PrDiffTourHunk, nextRead: boolean) => {
      if (!tour) return
      const prsApi = window.nexgraph.prs as ExtendedPrsBridge
      const markFn = prsApi.markHunkRead ?? prsApi.markPrHunkRead
      if (typeof markFn !== 'function') {
        setMarkError(msg('Kênh đánh dấu hunk đã đọc chưa được tích hợp trên runtime này.'))
        return
      }
      setBusyDigest(hunk.hunk_digest)
      setMarkError(null)
      try {
        const res = await markFn(projectId, {
          project_id: projectId,
          repo_key: tour.repo_key,
          base_sha: hunk.base_sha,
          head_sha: hunk.head_sha,
          file_path: hunk.file_path,
          hunk_digest: hunk.hunk_digest,
          read: nextRead
        })
        const updatedRead = res?.read ?? nextRead
        const updatedAt = res?.read_at ?? (updatedRead ? Date.now() : null)
        setTour((prev) => {
          if (!prev) return prev
          const nextHunks = prev.hunks.map((item) =>
            item.file_path === hunk.file_path &&
            item.hunk_digest === hunk.hunk_digest &&
            item.base_sha === hunk.base_sha &&
            item.head_sha === hunk.head_sha
              ? { ...item, read: updatedRead, read_at: updatedAt }
              : item
          )
          return {
            ...prev,
            hunks: nextHunks,
            read_count: nextHunks.filter((item) => item.read).length
          }
        })
      } catch (e) {
        setMarkError(errorMsg(e))
      } finally {
        setBusyDigest(null)
      }
    },
    [projectId, tour]
  )

  const matrixCells = useMemo<PrConflictMatrixCell[]>(() => {
    if (triageData?.conflict_matrix && triageData.conflict_matrix.length > 0) {
      return triageData.conflict_matrix
    }
    if (list?.conflicts && list.conflicts.length > 0) {
      return conflictToMatrixCells(list.conflicts)
    }
    return []
  }, [triageData?.conflict_matrix, list?.conflicts])

  const selectedTriageItem: PrTriageItem | undefined = useMemo(
    () => (picked != null ? triageData?.items.find((it) => it.pr.number === picked) : undefined),
    [picked, triageData?.items]
  )

  useEffect(() => {
    void projectId
    void picked
    visibleTourHunksRef.current = []
    setActiveHunkDigest(null)
  }, [projectId, picked])

  const getActiveTourHunks = useCallback((): PrDiffTourHunk[] => {
    if (visibleTourHunksRef.current.length > 0) return visibleTourHunksRef.current
    if (!tour?.hunks?.length) return []
    return [...tour.hunks].sort((a, b) => a.order - b.order)
  }, [tour])

  const stepTourHunk = useCallback((dir: 1 | -1) => {
    const hunks = getActiveTourHunks()
    if (hunks.length === 0) return
    const currentIdx = activeHunkDigest ? hunks.findIndex((h) => h.hunk_digest === activeHunkDigest) : 0
    const safeIdx = currentIdx < 0 ? 0 : currentIdx
    const nextIdx = (safeIdx + dir + hunks.length) % hunks.length
    const next = hunks[nextIdx]
    if (next) setActiveHunkDigest(next.hunk_digest)
  }, [activeHunkDigest, getActiveTourHunks])

  const toggleActiveTourHunkRead = useCallback(() => {
    const hunks = getActiveTourHunks()
    if (hunks.length === 0) return
    const target = (activeHunkDigest ? hunks.find((h) => h.hunk_digest === activeHunkDigest) : null) ?? hunks[0]
    if (!target) return
    setActiveHunkDigest(target.hunk_digest)
    void handleToggleHunkRead(target, !target.read)
  }, [activeHunkDigest, getActiveTourHunks, handleToggleHunkRead])

  useViewShortcuts(containerRef, {
    scopeLabel: 'PrsView',
    onLocalSearch: () => {
      filterInputRef.current?.focus()
      filterInputRef.current?.select()
    },
    onCustomKey: {
      j: () => stepTourHunk(1),
      k: () => stepTourHunk(-1),
      r: () => toggleActiveTourHunkRead()
    },
    localShortcuts: PRS_LOCAL_SHORTCUTS
  })

  if (error) return <CanvasState kind="error" message={msgText(error)} onRetry={() => setRetry((n) => n + 1)} />
  if (!list && !availabilityError) return <CanvasState kind="loading" message={vi.prs.loading} />
  if (availabilityError && (!list || list.prs.length === 0)) {
    return (
      <div className="report-view prs-view-root">
        <style>{PRS_VIEW_CSS}</style>
        <div role="alert" className="prs-alert-banner">
          <div className="prs-alert-body">
            <strong>{availabilityMessage(availabilityError)}</strong>
            {triageData?.local_diff_available && (
              <span>{tr('Diff cục bộ và phân tích đồ thị vẫn khả dụng offline (không đăng nhận xét lên GitHub).')}</span>
            )}
          </div>
          <button type="button" onClick={() => setRetry((n) => n + 1)}>
            {tr('Thử lại')}
          </button>
        </div>
      </div>
    )
  }
  if (!list) return <CanvasState kind="loading" message={vi.prs.loading} />

  const prsApi = window.nexgraph.prs as ExtendedPrsBridge
  const hasSeparateDiffTour = typeof prsApi.diffTour === 'function'
  const effectiveTourLoading = tourLoading || (!hasSeparateDiffTour && impactLoading && !tour)
  const effectiveTourError = hasSeparateDiffTour ? tourError : (tourError ?? impactError)
  const hasTourCapability = Boolean(
    tour || effectiveTourLoading || effectiveTourError || hasSeparateDiffTour || typeof prsApi.impact === 'function'
  )

  return (
    <div ref={containerRef} className="report-view prs-view-root">
      <style>{PRS_VIEW_CSS}</style>
      <header className="report-head">
        <h2>{vi.prs.title}</h2>
        <span className="muted small">{vi.prs.base(list.repo ?? '', list.base)}</span>
        {list.prs.length > 0 && <button type="button" onClick={() => setTriageDialogOpen(true)}>{vi.prs.triageAi}</button>}
      </header>

      {availabilityError && (
        <div role="alert" className="prs-alert-banner">
          <div className="prs-alert-body">
            <strong>{availabilityMessage(availabilityError)}</strong>
          </div>
          <button type="button" onClick={() => setRetry((n) => n + 1)}>
            {tr('Thử lại')}
          </button>
        </div>
      )}

      {triageError && (
        <div role="alert" className="prs-alert-banner">
          <div className="prs-alert-body">
            <span>{msgText(triageError)}</span>
          </div>
          <button type="button" onClick={() => setRetry((n) => n + 1)}>
            {tr('Thử lại')}
          </button>
        </div>
      )}

      <form className="prs-filters" role="search" aria-label={tr('Lọc pull request')} onSubmit={applyBase}>
        <label className="prs-filter-item">
          <span>{tr('Trạng thái')}</span>
          <select aria-label={tr('Trạng thái PR')} value={prState}
            onChange={(e) => setPrState(e.target.value as 'open' | 'closed' | 'all')}>
            <option value="open">{tr('Đang mở')}</option>
            <option value="closed">{tr('Đã đóng')}</option>
            <option value="all">{tr('Tất cả')}</option>
          </select>
        </label>
        <label className="prs-filter-item">
          <span>{tr('Nhánh gốc')}</span>
          <input ref={filterInputRef} type="text" aria-label={tr('Lọc theo nhánh gốc')} placeholder={list.default_branch || 'main'}
            value={baseDraft} onChange={(e) => setBaseDraft(e.target.value)} />
        </label>
        <button type="submit">{tr('Áp dụng')}</button>
        <label className="prs-filter-item">
          <input type="checkbox" checked={wrongBaseOnly} onChange={(e) => setWrongBaseOnly(e.target.checked)} />
          <span>{tr('Chỉ sai nhánh gốc')}</span>
        </label>
      </form>
      {triageDialogOpen && <SemanticDialog projectId={projectId} target="pr_triage" onClose={() => setTriageDialogOpen(false)} />}
      {list.truncated && <p className="warn">{vi.prs.truncated}</p>}

      {triageData && triageData.items.length > 0 && (
        <section className="prs-triage-section" aria-label={tr('Hàng đợi ưu tiên PR')}>
          <div className="prs-section-head">
            <h3>{tr('Hàng đợi ưu tiên PR ({n})', { n: formatNumber(triageData.items.length) })}</h3>
            <span className="muted small">
              {tr('Xếp hạng tất định theo phạm vi, caller, đường dẫn nhạy cảm, test và chồng lấn.')}
            </span>
          </div>
          {triageData.warnings && triageData.warnings.length > 0 && (
            <p className="warn small">{triageData.warnings.join(' · ')}</p>
          )}
          <ol className="prs-triage-list">
            {triageData.items.map((item) => (
              <li
                key={item.pr.number}
                className="prs-triage-card"
                data-selected={picked === item.pr.number ? 'true' : 'false'}
              >
                <div className="prs-triage-card-head">
                  <div className="prs-triage-card-title">
                    <span className="mono">#{item.priority_rank}</span>
                    <button
                      type="button"
                      className="link"
                      aria-label={tr('Xem ưu tiên PR #{n}', { n: item.pr.number })}
                      onClick={() => setPicked(item.pr.number)}
                    >
                      PR #{item.pr.number}: {item.pr.title}
                    </button>
                    <span className="prs-risk-pill" data-level={item.risk_level}>
                      {item.risk_level === 'UNMEASURED' ? tr('CHƯA ĐO ĐƯỢC') : item.risk_level}
                    </span>
                    <span className="muted mono small">
                      {item.priority_score !== null
                        ? tr('Điểm: {score}', { score: item.priority_score.toFixed(1) })
                        : tr('Chưa đủ dữ liệu chấm điểm')}
                    </span>
                  </div>
                  <span className="small">{item.action}</span>
                </div>
                {item.unmeasured_factors.length > 0 && (
                  <div className="muted small">
                    {tr('Yếu tố chưa đo được')}: {item.unmeasured_factors.map((f) => formatUnmeasuredFactor(f, item.risk_breakdown)).join(', ')}
                  </div>
                )}
                <RiskBreakdownList
                  items={item.risk_breakdown}
                  unmeasuredFactors={item.unmeasured_factors}
                  onOpenCode={onOpenCode}
                />
              </li>
            ))}
          </ol>
        </section>
      )}

      <section className="prs-table-wrap">
        {list.prs.length === 0 ? <p className="muted">{prState === 'open' && !baseFilter && !wrongBaseOnly ? vi.prs.empty : tr('Không có pull request nào khớp bộ lọc.')}</p> : (
          <table>
            <thead><tr><th>{vi.prs.colNumber}</th><th>{vi.prs.colTitle}</th><th>{vi.prs.colStatus}</th><th>{vi.prs.colCi}</th><th>{vi.prs.colAge}</th><th>{vi.prs.colImpact}</th></tr></thead>
            <tbody>
              {list.prs.map((p) => (
                <tr key={p.number} aria-selected={picked === p.number}>
                  <td className="mono">#{p.number}</td>
                  <td><button type="button" className="link" aria-label={vi.prs.select(p.number)} onClick={() => setPicked(p.number)}>{p.title}</button>
                    <span className="muted small"> {p.author}</span></td>
                  <td><span className="kind" title={p.status}>{vi.prs.status[p.status] ?? p.status}</span></td>
                  <td className="mono small">{p.ci}</td>
                  <td className="muted small">{vi.prs.days(p.days_old)}</td>
                  <td className="mono">{p.nodes_affected}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <ConflictMatrixSection cells={matrixCells} />

      {list.conflicts.length > 0 && (
        <section>
          <h3>{vi.prs.conflictsTitle}</h3>
          <p className="muted small">{vi.prs.conflictsHint}</p>
          {list.conflicts_truncated && <p className="warn">{vi.prs.conflictsTruncated}</p>}
          <ul className="report-list">
            {list.conflicts.map((c) => (
              <li key={`${c.a}-${c.b}`}>
                <b className="mono">{vi.prs.conflict(c.a, c.b)}</b>
                {c.files.length > 0 && <span className="mono muted small">{vi.prs.conflictFiles(c.files.join(', '))}</span>}
                {c.nodes > 0 && <span className="muted small">{vi.prs.conflictNodes(c.nodes)}</span>}
                {c.related > 0 && <span className="muted small">{vi.prs.conflictRelated(c.related)}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {picked != null && detailError && <CanvasState kind="error" message={msgText(detailError)} />}
      {picked != null && !detail && !detailError && <CanvasState kind="loading" message={vi.prs.detailLoading(picked)} />}
      {picked != null && impactError && (hasSeparateDiffTour || tour !== null) && (
        <div role="alert" className="prs-alert-banner">
          <div className="prs-alert-body">
            <span>{msgText(impactError)}</span>
          </div>
          <button type="button" onClick={() => setTourRetry((n) => n + 1)}>
            {tr('Thử lại')}
          </button>
        </div>
      )}
      {detail && (
        <Review
          projectId={projectId}
          d={detail}
          riskBreakdown={detail.risk_breakdown ?? selectedTriageItem?.risk_breakdown}
          unmeasuredFactors={detail.unmeasured_factors ?? selectedTriageItem?.unmeasured_factors}
          onOpenNode={onOpenNode}
          onOpenCode={onOpenCode}
        />
      )}
      {picked != null && hasTourCapability && (
        <PrDiffTourPanel
          projectId={projectId}
          prNumber={picked}
          tour={tour}
          loading={effectiveTourLoading}
          error={effectiveTourError}
          actionError={markError}
          busyDigest={busyDigest}
          goal={tourGoal}
          onGoalChange={(nextGoal) => setTourGoal(nextGoal)}
          onRetry={() => setTourRetry((n) => n + 1)}
          onDismissActionError={() => setMarkError(null)}
          onToggleRead={handleToggleHunkRead}
          activeHunkDigest={activeHunkDigest}
          onActiveHunkChange={setActiveHunkDigest}
          onVisibleHunksChange={(nextHunks) => { visibleTourHunksRef.current = nextHunks }}
          onOpenHunk={onOpenHunk}
          onOpenDiff={onOpenDiff}
          onOpenCode={onOpenCode}
        />
      )}
    </div>
  )
}
