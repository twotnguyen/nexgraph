import type { AffectedHit, Changes, CompatibilityStatus, GraphNode, StructuralDelta } from '@nexgraph/contracts/graph-types'
import type { DocDriftReport, VerifyHunkRef } from '@nexgraph/contracts/m4-review'
import { tr, vi } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import { msgText, type Message } from '../../shared/lib/messages'
import { HIGHLIGHT_COLORS } from '../graph/kindStyle'
import {
  computeFileRisk,
  groupFilesByDirectoryRisk,
  type ExtendedChanges,
  type TestPathEntry
} from './ChangesPanelRisk'
import { DocDriftPanel } from './DocDriftPanel'
import { VerifyCard } from './VerifyCard'
import {
  effectiveCompatibilityStatus,
  useAffectedRings,
  type RingCompatFilter,
  type RingDepthFilter,
  type RingRelationFilter
} from './useAffectedRings'
import './changes-rings.css'

interface Props {
  projectId?: string
  verifyRequest?: number
  changes: Changes | null
  loading: boolean
  error: Message | null
  callResolutionRate?: number | null
  unresolvedRefCount?: number | null
  docDriftReport?: DocDriftReport | null
  docDriftLoading?: boolean
  docDriftError?: Message | null
  onReload: () => void
  onRetryDocDrift?: () => void
  onOpenNode: (nodeId: string) => void
  onOpenCode?: (file: string, line?: number) => void
  onOpenFile?: (file: string, line?: number) => void
  onOpenHunk?: (hunk: VerifyHunkRef) => void
  onOpenDocDrift?: () => void
  onRunTargetedTests?: () => void
}

const score = (n: number) => formatNumber(n, { minimumFractionDigits: 2, maximumFractionDigits: 2 })

const axisLabel = (axis: string): string => {
  if (axis === 'no_flows') return tr('chưa có luồng (no_flows)')
  if (axis === 'no_tests') return tr('chưa có test (no_tests)')
  if (axis === 'no_git') return tr('không dùng lịch sử Git')
  return axis
}

const nodeDisplayName = (node: GraphNode): string =>
  ((node.kind === 'method' || node.kind === 'function') && !node.is_test && node.qualified_name) || node.label

const compatBadgeLabel = (status: CompatibilityStatus): string => {
  if (status === 'confirmed_break') return tr('Lỗi đã xác nhận')
  if (status === 'needs_review') return tr('Cần rà soát')
  if (status === 'compatible') return tr('Tương thích')
  return tr('Theo khoảng cách')
}

const testEvidenceLabel = (kind: TestPathEntry['evidence_type']): string => {
  if (kind === 'direct') return tr('Trực tiếp')
  if (kind === 'via_caller') return tr('Qua caller')
  if (kind === 'import_only') return tr('Chỉ import')
  return tr('Khớp văn bản')
}

const shortNodeId = (nodeId: string): string => {
  const afterColon = nodeId.includes('::') ? nodeId.split('::').slice(1).join('::') : nodeId
  return afterColon.replace(/#[a-z_]+$/i, '')
}

const keyedPathIds = (pathIds: string[]): { pid: string; key: string; isFirst: boolean }[] => {
  const seen = new Map<string, number>()
  return pathIds.map((pid, pos) => {
    const count = (seen.get(pid) ?? 0) + 1
    seen.set(pid, count)
    return { pid, key: `${pid}#${count}`, isFirst: pos === 0 }
  })
}

const PARSE_PHASE_LABELS: Record<string, string> = {
  ast: 'phân tích AST',
  parse: 'phân tích cú pháp',
  lexer: 'tách từ vựng',
  syntax: 'cú pháp'
}

const PARSE_LANG_LABELS: Record<string, string> = {
  typescript: 'TypeScript',
  tsx: 'TSX',
  javascript: 'JavaScript',
  jsx: 'JSX',
  python: 'Python',
  csharp: 'C#',
  dart: 'Dart',
  rust: 'Rust',
  java: 'Java',
  go: 'Go'
}

function formatStructuralParseError(pe: { file: string; line?: number | null; message: string }): {
  line: number | null
  message: string
  meta: string | null
} {
  const raw = typeof pe.message === 'string' ? pe.message.trim() : ''
  let line = typeof pe.line === 'number' && Number.isFinite(pe.line) && pe.line > 0 ? pe.line : null
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const parsedLine = typeof parsed.error_line === 'number'
          ? parsed.error_line
          : typeof parsed.line === 'number'
            ? parsed.line
            : null
        if (line === null && parsedLine !== null && Number.isFinite(parsedLine) && parsedLine > 0) {
          line = parsedLine
        }
        const humanMsg =
          (typeof parsed.message === 'string' && parsed.message.trim()) ||
          (typeof parsed.error === 'string' && parsed.error.trim()) ||
          (line ? tr('Lỗi cú pháp tại dòng {line}', { line }) : tr('Lỗi cú pháp khi phân tích tệp'))
        const details: string[] = []
        if (typeof parsed.language === 'string' && parsed.language.trim()) {
          const key = parsed.language.trim().toLowerCase()
          details.push(PARSE_LANG_LABELS[key] ?? parsed.language.trim())
        }
        if (typeof parsed.phase === 'string' && parsed.phase.trim()) {
          const key = parsed.phase.trim().toLowerCase()
          details.push(tr(PARSE_PHASE_LABELS[key] ?? parsed.phase.trim()))
        }
        if (typeof parsed.symbols_extracted === 'number' && Number.isFinite(parsed.symbols_extracted)) {
          details.push(tr('đã trích xuất {n} ký hiệu', { n: parsed.symbols_extracted }))
        }
        return { line, message: humanMsg, meta: details.length > 0 ? details.join(' · ') : null }
      }
    } catch {
      /* Giữ nguyên chuỗi gốc khi không phải JSON hợp lệ */
    }
  }
  return { line, message: raw || tr('Lỗi cú pháp khi phân tích tệp'), meta: null }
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
  docDriftReport,
  docDriftLoading,
  docDriftError,
  onReload,
  onRetryDocDrift,
  onOpenNode,
  onOpenCode,
  onOpenFile,
  onOpenHunk,
  onOpenDocDrift,
  onRunTargetedTests
}: Props) {
  const changedNodes = changes?.changed_nodes ?? []
  const rings = useAffectedRings({ projectId, changedNodes })
  const hasAffectedBridge = Boolean(
    projectId &&
    changedNodes.length > 0 &&
    typeof window !== 'undefined' &&
    typeof window.nexgraph?.graph?.affected === 'function'
  )

  const handleReload = () => {
    onReload()
    if (hasAffectedBridge) rings.reload()
  }

  const handleOpenHit = (hit: AffectedHit) => {
    if (hit.via_file && hit.via_line != null && onOpenCode) {
      onOpenCode(hit.via_file, hit.via_line)
      return
    }
    onOpenNode(hit.node.id)
  }

  const codeButton = (node: GraphNode) =>
    onOpenCode && node.file ? (
      <button type="button" className="link" onClick={() => onOpenCode(node.file as string, node.line_start ?? undefined)}>
        {vi.changes.openCode}
      </button>
    ) : null
  const nodeRow = (node: GraphNode, extra?: React.ReactNode) => (
    <li key={node.id} className="changes-row">
      <div className="changes-row-main">
        <button type="button" className="entry" onClick={() => onOpenNode(node.id)} title={node.file ?? undefined}>{nodeDisplayName(node)}</button>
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
  const extChanges = (changes ?? null) as ExtendedChanges | null
  const testPathById = new Map<string, TestPathEntry>(
    (extChanges?.test_paths ?? []).map((tp) => [tp.test_id, tp])
  )
  const dirRiskGroups = changes && hasFiles ? groupFilesByDirectoryRisk(changes) : []
  const isInsufficientTestIndex =
    extChanges?.test_status === 'insufficient_test_index'
    || (!!risk && risk.unused_axes.includes('no_tests'))

  return (
    <div className="changes-panel">
      <header className="changes-head">
        <h3>{vi.changes.title}</h3>
        <button type="button" onClick={handleReload}>{vi.changes.reload}</button>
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
              {delta.parse_errors.map((pe, i) => {
                const formatted = formatStructuralParseError(pe)
                const location = `${pe.file}${formatted.line ? `:${formatted.line}` : ''}`
                return (
                  <li key={`${pe.file}:${formatted.line ?? i}`} style={{ marginBottom: 4 }}>
                    <div>
                      {onOpenCode ? (
                        <button type="button" className="link mono" onClick={() => onOpenCode(pe.file, formatted.line ?? undefined)}>
                          {location}
                        </button>
                      ) : (
                        <span className="mono">{location}</span>
                      )}
                      {': '}
                      <span>{formatted.message}</span>
                    </div>
                    {formatted.meta && <div className="muted small">{formatted.meta}</div>}
                  </li>
                )
              })}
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
          <div className="row" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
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
          onOpenFile={onOpenFile}
          onOpenHunk={onOpenHunk}
          onOpenDocDrift={onOpenDocDrift}
          onRunTargetedTests={onRunTargetedTests}
        />
      )}
      {(docDriftReport !== undefined || docDriftLoading || docDriftError != null) && (
        <DocDriftPanel
          projectId={projectId}
          report={docDriftReport ?? null}
          loading={docDriftLoading}
          error={docDriftError}
          embedded
          onRetry={onRetryDocDrift}
          onOpenCode={onOpenCode ?? onOpenFile}
          onOpenHunk={
            onOpenHunk
              ? (ref) =>
                  onOpenHunk({
                    file: ref.file,
                    base_sha: ref.base_sha,
                    head_sha: ref.head_sha,
                    old_start: 1,
                    old_lines: 0,
                    new_start: 1,
                    new_lines: 0
                  })
              : undefined
          }
        />
      )}
      {nothing && <p className="muted">{vi.changes.none}</p>}
      {changes?.truncated && <p className="muted">{vi.changes.truncated}</p>}
      {changes && hasFiles && (
        <section aria-label={vi.changes.changedFiles}>
          <h4>{vi.changes.changedFiles}</h4>
          {dirRiskGroups.length > 0 && (
            <div className="changes-dir-risk-summary" aria-label={tr('Tóm tắt rủi ro theo thư mục')}>
              {dirRiskGroups.map((grp) => (
                <span key={grp.dir} className="changes-dir-risk-chip small" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span className="mono">{grp.dir === '.' ? tr('Thư mục gốc') : grp.dir}</span>
                  <span className="risk-badge" data-level={grp.maxLevel}>{grp.maxLevel}</span>
                </span>
              ))}
            </div>
          )}
          <ul>
            {changes.changed_files.map((f) => {
              const fileRisk = computeFileRisk(f.path, f.status, changes)
              return (
                <li key={f.path} className="changes-file-row">
                  <span className="status">{f.status}</span>{' '}
                  <span className="mono">{f.path}</span>{' '}
                  <span
                    className="changes-file-risk-badge risk-badge"
                    data-level={fileRisk.level}
                    aria-label={tr('Rủi ro tệp {path}: {level}', { path: f.path, level: fileRisk.level })}
                    title={tr('{syms} symbol đổi · {gaps} thiếu test · {delta} cảnh báo vỡ', {
                      syms: fileRisk.changedSymbols,
                      gaps: fileRisk.testGaps,
                      delta: fileRisk.deltaIssues
                    })}
                  >
                    {fileRisk.level}
                  </span>
                  {onOpenCode && f.status !== 'D' && (
                    <button type="button" className="link" onClick={() => onOpenCode(f.path, undefined)}>{vi.changes.openCode}</button>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      )}
      {changes && hasNodes && (
        <section aria-label={nodeOnly ? vi.impact.sourceNode : vi.changes.changedNodes}>
          <h4>{nodeOnly ? vi.impact.sourceNode : vi.changes.changedNodes}</h4>
          <ul>{changes.changed_nodes.map((n) => nodeRow(n))}</ul>
        </section>
      )}
      {hasAffectedBridge && (
        <section className="changes-rings-section" aria-label={tr('Phụ thuộc 3 vòng')}>
          <div className="changes-rings-head">
            <h4>{tr('Phụ thuộc 3 vòng')}</h4>
            <span className="muted small">d = 1–3</span>
          </div>
          <div className="changes-rings-filters">
            <label className="changes-filter-field">
              <span>{tr('Hạt giống')}</span>
              <select
                aria-label={tr('Hạt giống phụ thuộc')}
                value={rings.selectedSeedId ?? ''}
                onChange={(e) => rings.setSelectedSeedId(e.target.value)}
              >
                {changedNodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {nodeDisplayName(n)}
                  </option>
                ))}
              </select>
            </label>
            <label className="changes-filter-field">
              <span>{tr('Vòng')}</span>
              <select
                aria-label={tr('Vòng phụ thuộc')}
                value={String(rings.depthFilter)}
                onChange={(e) => {
                  const v = e.target.value
                  rings.setDepthFilter(v === 'all' ? 'all' : (Number(v) as Exclude<RingDepthFilter, 'all'>))
                }}
              >
                <option value="all">{tr('Tất cả 1–3')}</option>
                <option value="1">{tr('Vòng 1 (d=1)')}</option>
                <option value="2">{tr('Vòng 2 (d=2)')}</option>
                <option value="3">{tr('Vòng 3 (d=3)')}</option>
              </select>
            </label>
            <label className="changes-filter-field">
              <span>{tr('Loại quan hệ')}</span>
              <select
                aria-label={tr('Loại quan hệ')}
                value={rings.relationFilter}
                onChange={(e) => rings.setRelationFilter(e.target.value as RingRelationFilter)}
              >
                <option value="all">{tr('Tất cả')}</option>
                <option value="calls">calls</option>
                <option value="imports">imports</option>
                <option value="http">HTTP</option>
              </select>
            </label>
            <label className="changes-filter-field">
              <span>{tr('Tương thích chữ ký')}</span>
              <select
                aria-label={tr('Tương thích chữ ký')}
                value={rings.compatFilter}
                onChange={(e) => rings.setCompatFilter(e.target.value as RingCompatFilter)}
              >
                <option value="all">{tr('Tất cả')}</option>
                <option value="confirmed_break">{tr('Lỗi đã xác nhận')}</option>
                <option value="needs_review">{tr('Cần rà soát')}</option>
                <option value="distance_only">{tr('Theo khoảng cách')}</option>
              </select>
            </label>
          </div>
          <label className="changes-http-toggle">
            <input
              type="checkbox"
              checked={rings.includeHttp}
              onChange={(e) => rings.setIncludeHttp(e.target.checked)}
            />
            <span>{tr('Xuyên HTTP')}</span>
          </label>
          {rings.includeHttp && (
            <p className="changes-http-notice" role="status">
              {tr('Đang tính cả cạnh xuyên HTTP')}
            </p>
          )}
          {rings.loading && <p role="status" className="muted small">{tr('Đang phân tích phụ thuộc 3 vòng…')}</p>}
          {rings.error && <p role="alert" className="error">{msgText(rings.error)}</p>}
          {rings.result?.truncated && (
            <p className="muted small">{tr('Danh sách phụ thuộc đã bị cắt bớt theo giới hạn.')}</p>
          )}
          {!rings.loading && !rings.error && rings.filteredHits.length === 0 && (
            <p className="muted small">{tr('Không có nút phụ thuộc phù hợp bộ lọc.')}</p>
          )}
          {!rings.error && rings.ringGroups.map((group) => {
            if (group.hits.length === 0) return null
            return (
              <div key={group.depth} className="changes-ring-group">
                <div className="changes-ring-group-title">
                  <span>{tr('Vòng {d} (d={d})', { d: group.depth })}</span>
                  <span className="tabular-num">{group.hits.length}</span>
                </div>
                <ul>
                  {group.hits.map((hit) => {
                    const compat = effectiveCompatibilityStatus(hit)
                    return (
                      <li
                        key={`${hit.depth}:${hit.node.id}:${hit.via_relation}:${hit.via_file ?? ''}:${hit.via_line ?? 0}`}
                        className="changes-row"
                      >
                        <div className="changes-row-main">
                          <button
                            type="button"
                            className="entry"
                            onClick={() => handleOpenHit(hit)}
                            title={hit.via_file ? `${hit.via_file}${hit.via_line ? `:${hit.via_line}` : ''}` : (hit.node.file ?? undefined)}
                          >
                            {nodeDisplayName(hit.node)}
                          </button>
                          {hit.via_file && hit.via_line != null && onOpenCode && (
                            <button type="button" className="link" onClick={() => onOpenNode(hit.node.id)}>
                              {tr('Xem nút')}
                            </button>
                          )}
                        </div>
                        <div className="changes-row-meta">
                          <span className="changes-ring-badge tabular-num">d={hit.depth}</span>
                          <span className="changes-hop">{hit.via_relation}</span>
                          <span className="changes-compat-badge" data-compat={compat}>
                            {compatBadgeLabel(compat)}
                          </span>
                          {hit.via_file && (
                            <span className="changes-via-file muted mono">
                              {hit.via_file}{hit.via_line != null ? `:${hit.via_line}` : ''}
                            </span>
                          )}
                        </div>
                        {hit.compatibility_reason && (
                          <div className="changes-compat-reason">{hit.compatibility_reason}</div>
                        )}
                        {hit.path_ids && hit.path_ids.length > 0 && (
                          <div className="changes-path-chain" aria-label={tr('Đường phụ thuộc')}>
                            {keyedPathIds(hit.path_ids).map(({ pid, key, isFirst }) => (
                              <span key={key}>
                                {!isFirst && <span className="muted" aria-hidden="true"> → </span>}
                                <button
                                  type="button"
                                  className="changes-path-step mono"
                                  onClick={() => onOpenNode(pid)}
                                  aria-label={tr('Bước đường phụ thuộc: {name}', { name: shortNodeId(pid) })}
                                  title={pid}
                                >
                                  {shortNodeId(pid)}
                                </button>
                              </span>
                            ))}
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </div>
            )
          })}
        </section>
      )}
      {changes && (hasFiles || hasNodes) && (
        <>
          <section aria-label={vi.changes.impacted} style={{ color: changes.impacted.length > 0 ? HIGHLIGHT_COLORS.impacted : undefined }}>
            <h4 style={changes.impacted.length === 0 ? { color: 'var(--color-muted)' } : undefined}>{vi.changes.impacted}</h4>
            <p className="muted small">{tr('Điểm trọng số lan truyền (analyze / impact)')}</p>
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
          <section aria-label={vi.changes.tests} style={{ color: changes.tests.length > 0 ? HIGHLIGHT_COLORS.test : undefined }}>
            <h4 style={changes.tests.length === 0 ? { color: 'var(--color-muted)' } : undefined}>{vi.changes.tests}</h4>
            {changes.tests.length === 0 && (
              isInsufficientTestIndex ? (
                <p role="status" className="muted changes-test-insufficient">
                  {tr('Chỉ mục test chưa đủ độ phủ — chưa thể khẳng định 0 test.')}
                </p>
              ) : (
                <p className="muted">{vi.changes.noneTests}</p>
              )
            )}
            <ul>
              {changes.tests.map((n) => {
                const tp = testPathById.get(n.id)
                return nodeRow(
                  n,
                  tp ? (
                    <>
                      <span className="changes-evidence-badge" data-evidence={tp.evidence_type}>
                        {testEvidenceLabel(tp.evidence_type)}
                      </span>
                      {tp.via_caller && (
                        <span className="muted mono">{tr('qua {caller}', { caller: shortNodeId(tp.via_caller) })}</span>
                      )}
                      {tp.secondary_paths && tp.secondary_paths.length > 0 && (
                        <span className="muted small">
                          {tr('+{n} đường phụ', { n: tp.secondary_paths.length })}
                        </span>
                      )}
                    </>
                  ) : undefined
                )
              })}
            </ul>
          </section>
          {hasFiles && (
            <section aria-label={vi.changes.gaps} style={{ color: changes.test_gaps.length > 0 ? HIGHLIGHT_COLORS.gap : undefined }}>
              <h4 style={changes.test_gaps.length === 0 ? { color: 'var(--color-muted)' } : undefined}>{vi.changes.gaps}</h4>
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
