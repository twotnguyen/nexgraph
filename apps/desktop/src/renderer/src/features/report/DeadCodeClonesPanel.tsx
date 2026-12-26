import type { DeadCodeItem, DeadCodeReport } from '@nexgraph/contracts/graph-types'
import type {
  AstCloneCluster,
  AstCloneMember,
  DeadCodeCandidate,
  DeadCodeExemptionReason,
  DeadCodeExemptedItem,
  DeadCodeResult
} from '@nexgraph/contracts/m4-review'
import { type CSSProperties, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { type Message, msgText } from '../../shared/lib/messages'
import { ConfidenceBadge, breakablePath } from '../../shared/ui/ViewShell'

export type DeadCodeData = DeadCodeReport | DeadCodeResult

export interface DeadCodeClonesPanelProps {
  projectId: string
  report: DeadCodeData | null
  error?: Message | null
  onRetry?: () => void
  onOpenNode: (id: string) => void
  onOpenCode?: (file: string, line?: number) => void
  onAsk?: (question: string) => void
}

type SortMode = 'priority' | 'name' | 'file'

function exemptionReasonLabel(reason: DeadCodeExemptionReason): string {
  switch (reason) {
    case 'public_api':
      return tr('API công khai')
    case 'reflection':
      return tr('Reflection / động')
    case 'callback':
      return tr('Callback')
    case 'interface':
      return tr('Interface')
    case 'protocol':
      return tr('Protocol')
    case 'test':
      return tr('Kiểm thử')
    case 'generated':
      return tr('Mã sinh tự động')
    case 'entrypoint':
      return tr('Điểm vào')
    case 'override':
      return tr('Ghi đè')
    default:
      return String(reason)
  }
}

function normalizeCandidate(item: DeadCodeItem | DeadCodeCandidate): DeadCodeCandidate {
  const c = item as DeadCodeCandidate
  return {
    ...item,
    reachability_score: typeof c.reachability_score === 'number' ? c.reachability_score : null,
    complexity: typeof c.complexity === 'number' ? c.complexity : null,
    confidence: c.confidence
  }
}

function isM4DeadCodePayload(report: DeadCodeData): boolean {
  const m4 = report as Partial<DeadCodeResult>
  const rep = report as DeadCodeReport
  return (
    Array.isArray(m4.candidates) ||
    (Array.isArray(rep.exempted) && rep.exempted.length > 0) ||
    (Array.isArray(rep.cloneClusters) && rep.cloneClusters.length > 0)
  )
}

export function DeadCodeClonesPanel({
  projectId,
  report,
  error = null,
  onRetry,
  onOpenNode,
  onOpenCode,
  onAsk
}: DeadCodeClonesPanelProps) {
  useLocale()
  const panelRef = useRef<HTMLElement>(null)
  const [compact, setCompact] = useState(false)
  const [showExempted, setShowExempted] = useState(false)
  const [query, setQuery] = useState('')
  const [sortBy, setSortBy] = useState<SortMode>('priority')
  const [selectedClusterId, setSelectedClusterId] = useState<string | null>(null)
  const [leftMemberId, setLeftMemberId] = useState<string | null>(null)
  const [rightMemberId, setRightMemberId] = useState<string | null>(null)

  useEffect(() => {
    void projectId
    setQuery('')
    setShowExempted(false)
    setSelectedClusterId(null)
    setLeftMemberId(null)
    setRightMemberId(null)
  }, [projectId])

  const hasPanelSurface = Boolean(report || error)
  useEffect(() => {
    if (!hasPanelSurface) return
    const el = panelRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const obs = new ResizeObserver(([entry]) => {
      setCompact(entry.contentRect.width < 740)
    })
    obs.observe(el)
    return () => obs.disconnect()
  }, [hasPanelSurface])

  const candidates = useMemo<DeadCodeCandidate[]>(() => {
    if (!report) return []
    const m4 = report as Partial<DeadCodeResult>
    const rep = report as DeadCodeReport
    const raw = Array.isArray(m4.candidates) ? m4.candidates : rep.items ?? []
    return raw.map(normalizeCandidate)
  }, [report])

  const exempted = useMemo<DeadCodeExemptedItem[]>(() => {
    if (!report) return []
    const m4 = report as Partial<DeadCodeResult>
    const rep = report as DeadCodeReport
    return (m4.exempted ?? rep.exempted ?? []) as DeadCodeExemptedItem[]
  }, [report])

  const cloneClusters = useMemo<AstCloneCluster[]>(() => {
    if (!report) return []
    const m4 = report as Partial<DeadCodeResult>
    const rep = report as DeadCodeReport
    return (m4.cloneClusters ?? rep.cloneClusters ?? []) as AstCloneCluster[]
  }, [report])

  const filteredCandidates = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = candidates.filter((c) => {
      if (!q) return true
      return (
        c.label.toLowerCase().includes(q) ||
        (c.qualified_name ?? '').toLowerCase().includes(q) ||
        (c.file ?? '').toLowerCase().includes(q) ||
        c.reason.toLowerCase().includes(q)
      )
    })
    const sorted = [...list]
    sorted.sort((a, b) => {
      if (sortBy === 'name') {
        return a.label.localeCompare(b.label)
      }
      if (sortBy === 'file') {
        return (a.file ?? '').localeCompare(b.file ?? '') || (a.line_start ?? 0) - (b.line_start ?? 0)
      }
      // Ưu tiên: khả năng tới được thấp nhất + độ phức tạp cao hơn lên trước để dễ rà soát
      const reachA = a.reachability_score ?? 1
      const reachB = b.reachability_score ?? 1
      if (reachA !== reachB) return reachA - reachB
      const compA = a.complexity ?? 0
      const compB = b.complexity ?? 0
      if (compA !== compB) return compB - compA
      return a.label.localeCompare(b.label)
    })
    return sorted
  }, [candidates, query, sortBy])

  const filteredExempted = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return exempted
    return exempted.filter(
      (e) =>
        e.label.toLowerCase().includes(q) ||
        (e.qualified_name ?? '').toLowerCase().includes(q) ||
        (e.file ?? '').toLowerCase().includes(q) ||
        exemptionReasonLabel(e.exemption_reason).toLowerCase().includes(q) ||
        (e.detail ?? '').toLowerCase().includes(q)
    )
  }, [exempted, query])

  const activeCluster = useMemo<AstCloneCluster | null>(() => {
    if (cloneClusters.length === 0) return null
    return cloneClusters.find((c) => c.cluster_id === selectedClusterId) ?? cloneClusters[0]
  }, [cloneClusters, selectedClusterId])

  const pairMembers = useMemo<[AstCloneMember | null, AstCloneMember | null]>(() => {
    if (!activeCluster || activeCluster.members.length === 0) return [null, null]
    const members = activeCluster.members
    const left = members.find((m) => m.node_id === leftMemberId) ?? members[0] ?? null
    const fallbackRight = members.find((m) => m.node_id !== left?.node_id) ?? members[1] ?? members[0] ?? null
    const right = members.find((m) => m.node_id === rightMemberId) ?? fallbackRight
    return [left, right]
  }, [activeCluster, leftMemberId, rightMemberId])

  if (error) {
    return (
      <section
        ref={panelRef}
        className="dead-code-clones-panel"
        aria-label={tr('Mã ít dùng & Clone AST')}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          width: '100%',
          maxWidth: '100%',
          minWidth: 0,
          boxSizing: 'border-box',
          padding: '12px 14px',
          border: '1px solid color-mix(in srgb, var(--color-error-red) 45%, var(--color-border))',
          borderRadius: 10,
          background: 'var(--error-soft)',
          color: 'var(--color-error-red)'
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <p role="alert" style={{ margin: 0, fontWeight: 600 }}>
            {tr('Không tải được báo cáo mã ít dùng & clone AST: {err}', { err: msgText(error) })}
          </p>
          {onRetry && (
            <button type="button" onClick={onRetry}>
              {tr('Thử lại')}
            </button>
          )}
        </div>
      </section>
    )
  }

  if (!report) return null

  const hasM4 = isM4DeadCodePayload(report)
  if (!hasM4 && candidates.length === 0) return null

  const openSymbol = (item: Pick<DeadCodeItem, 'node_id' | 'file' | 'line_start'>) => {
    if (onOpenCode && item.file) {
      onOpenCode(item.file, item.line_start ?? 1)
    } else {
      onOpenNode(item.node_id)
    }
  }

  // Giữ tương thích 100% với hành vi thu gọn mặc định khi engine chỉ trả danh sách legacy (`items`).
  if (!hasM4) {
    return (
      <section aria-label={tr('Mã chết tiềm năng')}>
        <details className="report-ambiguous-details">
          <summary>
            {tr('Mã chết tiềm năng ({n} / {total} symbol quét)', {
              n: formatNumber(report.total),
              total: formatNumber(report.scanned_symbols)
            })}
          </summary>
          <ul className="report-list">
            {candidates.map((item) => (
              <li key={item.node_id}>
                <button
                  type="button"
                  className="link mono"
                  onClick={() => openSymbol(item)}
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
    )
  }

  const [leftMember, rightMember] = pairMembers

  return (
    <section
      ref={panelRef}
      className="dead-code-clones-panel"
      aria-label={tr('Mã ít dùng & Clone AST')}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        width: '100%',
        maxWidth: '100%',
        minWidth: 0,
        boxSizing: 'border-box',
        padding: compact ? '12px' : '14px 16px',
        border: '1px solid var(--color-border)',
        borderRadius: 10,
        background: 'var(--panel)'
      }}
    >
      <header
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          minWidth: 0,
          maxWidth: '100%'
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, maxWidth: '100%' }}>
          <h3 style={{ margin: 0 }}>{tr('Mã ít dùng & Trùng lặp cấu trúc (F09)')}</h3>
          <span className="small muted">
            {tr('Quét {total} symbol · {cand} ứng viên rà soát · {ex} miễn trừ · {clones} cụm clone AST', {
              total: formatNumber(report.scanned_symbols),
              cand: formatNumber(candidates.length),
              ex: formatNumber(exempted.length),
              clones: formatNumber(cloneClusters.length)
            })}
          </span>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, minWidth: 0, maxWidth: '100%' }}>
          <input
            type="search"
            aria-label={tr('Tìm mã ít dùng hoặc clone')}
            placeholder={tr('Tìm symbol, tệp, lý do…')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            style={{ height: 28, padding: '0 8px', fontSize: 12, flex: '1 1 140px', minWidth: 0, maxWidth: '100%' }}
          />
          <select
            aria-label={tr('Sắp xếp ứng viên mã ít dùng')}
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortMode)}
            style={{ height: 28, padding: '0 8px', fontSize: 12, minWidth: 0, maxWidth: '100%' }}
          >
            <option value="priority">{tr('Ưu tiên: Khả năng tới & Độ phức tạp')}</option>
            <option value="name">{tr('Theo tên A–Z')}</option>
            <option value="file">{tr('Theo tệp')}</option>
          </select>
          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '4px 9px',
              borderRadius: 6,
              border: showExempted ? '1px solid var(--blue)' : '1px solid var(--color-border)',
              background: showExempted ? 'var(--accent-soft)' : 'var(--color-surface)',
              fontSize: 12,
              fontWeight: 550,
              cursor: 'pointer',
              whiteSpace: 'nowrap'
            }}
          >
            <input
              type="checkbox"
              checked={showExempted}
              onChange={(e) => setShowExempted(e.target.checked)}
            />
            <span>{tr('Miễn trừ (Exempted) ({n})', { n: formatNumber(exempted.length) })}</span>
          </label>
        </div>
      </header>

      {/* Bảng ứng viên mã ít dùng */}
      <div
        style={{
          width: '100%',
          maxWidth: '100%',
          minWidth: 0,
          boxSizing: 'border-box',
          border: '1px solid var(--color-border)',
          borderRadius: 8,
          background: 'var(--color-surface)',
          overflowX: 'auto'
        }}
      >
        <table
          aria-label={tr('Bảng ứng viên mã ít dùng')}
          style={{ width: '100%', maxWidth: 'none', borderCollapse: 'collapse', fontSize: 12 }}
        >
          <thead>
            <tr>
              <th style={{ minWidth: compact ? 110 : 140 }}>{tr('Symbol')}</th>
              <th style={{ minWidth: compact ? 100 : 130 }}>{tr('Tệp')}</th>
              {!compact && <th style={{ whiteSpace: 'nowrap' }}>{tr('Khả năng tới')}</th>}
              {!compact && <th style={{ whiteSpace: 'nowrap' }}>{tr('Độ phức tạp')}</th>}
              <th>{tr('Lý do')}</th>
              {onAsk && <th style={{ whiteSpace: 'nowrap' }}>{tr('Phân tích')}</th>}
            </tr>
          </thead>
          <tbody>
            {filteredCandidates.length === 0 ? (
              <tr>
                <td colSpan={compact ? (onAsk ? 4 : 3) : (onAsk ? 6 : 5)} className="muted">
                  {tr('Không có ứng viên mã ít dùng phù hợp bộ lọc.')}
                </td>
              </tr>
            ) : (
              filteredCandidates.map((item) => (
                <tr key={item.node_id}>
                  <td style={{ minWidth: compact ? 110 : 140, wordBreak: 'normal', overflowWrap: 'break-word' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                      <button
                        type="button"
                        className="link mono"
                        style={{ padding: 0, textAlign: 'left', wordBreak: 'normal', overflowWrap: 'break-word' }}
                        onClick={() => openSymbol(item)}
                      >
                        {item.qualified_name || item.label}
                      </button>
                      {item.confidence && <ConfidenceBadge confidence={item.confidence} />}
                    </div>
                  </td>
                  <td className="mono muted" style={{ wordBreak: 'normal', overflowWrap: 'break-word' }}>
                    {item.file ? (
                      <>
                        {breakablePath(item.file)}
                        {item.line_start ? `:${item.line_start}` : ''}
                      </>
                    ) : (
                      '—'
                    )}
                  </td>
                  {!compact && (
                    <td className="tabular-num" style={{ whiteSpace: 'nowrap' }}>
                      {item.reachability_score !== null && item.reachability_score !== undefined
                        ? item.reachability_score.toFixed(2)
                        : '—'}
                    </td>
                  )}
                  {!compact && (
                    <td className="tabular-num" style={{ whiteSpace: 'nowrap' }}>
                      {item.complexity !== null && item.complexity !== undefined
                        ? formatNumber(item.complexity)
                        : '—'}
                    </td>
                  )}
                  <td>
                    <span>{item.reason}</span>
                    {compact && (item.reachability_score != null || item.complexity != null) && (
                      <div className="muted small tabular-num">
                        {item.reachability_score != null ? `${tr('Tới')}: ${item.reachability_score.toFixed(2)}` : ''}
                        {item.reachability_score != null && item.complexity != null ? ' · ' : ''}
                        {item.complexity != null ? `CC: ${formatNumber(item.complexity)}` : ''}
                      </div>
                    )}
                  </td>
                  {onAsk && (
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <button
                        type="button"
                        className="link small"
                        onClick={() =>
                          onAsk(
                            tr('Trước khi kết luận "{name}" ({file}) là mã ít dùng, còn bằng chứng gọi động hoặc reflection nào cần kiểm tra?', {
                              name: item.qualified_name || item.label,
                              file: item.file ?? ''
                            })
                          )
                        }
                      >
                        {tr('Hỏi Nex')}
                      </button>
                    </td>
                  )}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Khu vực Miễn trừ (Exempted) khi người dùng bật bộ lọc */}
      {showExempted && (
        <div
          role="region"
          aria-label={tr('Danh sách miễn trừ (Exempted)')}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            width: '100%',
            maxWidth: '100%',
            minWidth: 0,
            boxSizing: 'border-box',
            padding: 12,
            border: '1px solid var(--color-border)',
            borderRadius: 8,
            background: 'var(--color-surface)'
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <strong className="small">
              {tr('Mục miễn trừ — Không tự đề xuất xóa ({n})', { n: formatNumber(filteredExempted.length) })}
            </strong>
            <span className="small muted">
              {tr('Các callback động, API công khai, reflection, interface hoặc entrypoint được giữ lại có lý do rõ ràng.')}
            </span>
          </div>
          {filteredExempted.length === 0 ? (
            <p className="muted small" style={{ margin: 0 }}>{tr('Không có mục miễn trừ nào khớp bộ lọc.')}</p>
          ) : (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
              {filteredExempted.map((ex) => (
                <li
                  key={`ex:${ex.node_id}`}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'baseline',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '7px 10px',
                    borderRadius: 6,
                    border: '1px solid var(--color-border)',
                    background: 'var(--panel)'
                  }}
                >
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <span
                      style={{
                        padding: '1px 7px',
                        borderRadius: 999,
                        background: 'var(--success-soft)',
                        color: 'var(--green)',
                        fontSize: 10.5,
                        fontWeight: 650,
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {exemptionReasonLabel(ex.exemption_reason)}
                    </span>
                    <button
                      type="button"
                      className="link mono"
                      style={{ padding: 0, textAlign: 'left', wordBreak: 'normal', overflowWrap: 'break-word' }}
                      onClick={() => openSymbol(ex)}
                    >
                      {ex.qualified_name || ex.label}
                    </button>
                    {ex.file && (
                      <span className="mono muted small" style={{ wordBreak: 'normal', overflowWrap: 'break-word' }}>
                        {breakablePath(ex.file)}{ex.line_start ? `:${ex.line_start}` : ''}
                      </span>
                    )}
                  </div>
                  <span className="small muted">{ex.detail || ex.reason}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Khu vực Cụm Clone AST & So sánh 2 đoạn cạnh nhau (xếp dọc ở 1024x700) */}
      {cloneClusters.length > 0 && (
        <div
          role="region"
          aria-label={tr('Cụm clone AST & So sánh 2 đoạn')}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            width: '100%',
            maxWidth: '100%',
            minWidth: 0,
            boxSizing: 'border-box',
            padding: 12,
            border: '1px solid var(--color-border)',
            borderRadius: 8,
            background: 'var(--color-surface)'
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <strong className="small">
              {tr('Cụm cấu trúc AST trùng lặp ({n} cụm)', { n: formatNumber(cloneClusters.length) })}
            </strong>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, minWidth: 0, maxWidth: '100%' }}>
              <span className="muted" style={{ whiteSpace: 'nowrap' }}>{tr('Chọn nhanh cụm')}:</span>
              <select
                aria-label={tr('Chọn cụm clone AST')}
                value={activeCluster?.cluster_id ?? ''}
                onChange={(e) => {
                  const found = cloneClusters.find((c) => c.cluster_id === e.target.value)
                  setSelectedClusterId(e.target.value)
                  if (found) {
                    setLeftMemberId(found.members[0]?.node_id ?? null)
                    setRightMemberId(found.members[1]?.node_id ?? found.members[0]?.node_id ?? null)
                  }
                }}
                style={{ height: 26, padding: '0 8px', fontSize: 11.5, minWidth: 0, maxWidth: compact ? '100%' : 260 }}
              >
                {cloneClusters.map((cluster, idx) => {
                  const pct = Math.round(cluster.similarity * 100)
                  return (
                    <option key={`opt:${cluster.cluster_id}`} value={cluster.cluster_id}>
                      {tr('Cụm #{i}', { i: idx + 1 })} ·{' '}
                      {cluster.exact ? tr('Trùng hệt (100%)') : tr('Tương đồng {pct}%', { pct })} ({cluster.members.length})
                    </option>
                  )
                })}
              </select>
            </label>
          </div>

          <div
            aria-label={tr('Danh sách cụm clone AST')}
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 6,
              width: '100%',
              maxWidth: '100%',
              minWidth: 0,
              boxSizing: 'border-box',
              maxHeight: 136,
              overflowY: 'auto',
              padding: 6,
              border: '1px solid var(--color-border)',
              borderRadius: 6,
              background: 'var(--panel)'
            }}
          >
            {cloneClusters.map((cluster, idx) => {
              const isSelected = activeCluster?.cluster_id === cluster.cluster_id
              const pct = Math.round(cluster.similarity * 100)
              return (
                <button
                  key={cluster.cluster_id}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => {
                    setSelectedClusterId(cluster.cluster_id)
                    setLeftMemberId(cluster.members[0]?.node_id ?? null)
                    setRightMemberId(cluster.members[1]?.node_id ?? cluster.members[0]?.node_id ?? null)
                  }}
                  style={{
                    padding: '4px 9px',
                    borderRadius: 6,
                    fontSize: 11.5,
                    fontWeight: isSelected ? 650 : 500,
                    border: isSelected ? '1.5px solid var(--blue)' : '1px solid var(--color-border)',
                    background: isSelected ? 'var(--accent-soft)' : 'var(--color-surface)',
                    color: isSelected ? 'var(--blue)' : 'var(--color-text)'
                  }}
                >
                  {tr('Cụm #{i}', { i: idx + 1 })} ·{' '}
                  {cluster.exact ? tr('Trùng hệt (100%)') : tr('Tương đồng {pct}%', { pct })} ({cluster.members.length})
                </button>
              )
            })}
          </div>

          {activeCluster && (
            <>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  <span
                    style={{
                      padding: '2px 8px',
                      borderRadius: 999,
                      background: activeCluster.exact ? 'var(--amber-soft)' : 'var(--accent-soft)',
                      color: activeCluster.exact ? 'var(--amber)' : 'var(--blue)',
                      fontSize: 11,
                      fontWeight: 650
                    }}
                  >
                    {activeCluster.exact
                      ? tr('Trùng khớp hệt (Exact AST)')
                      : tr('Tương đồng cấu trúc {pct}%', { pct: Math.round(activeCluster.similarity * 100) })}
                  </span>
                  {activeCluster.token_count !== undefined && (
                    <span className="mono small muted">
                      {formatNumber(activeCluster.token_count)} AST tokens
                    </span>
                  )}
                </div>

                {activeCluster.members.length >= 2 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, minWidth: 0, maxWidth: '100%' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, minWidth: 0, maxWidth: '100%' }}>
                      <span className="muted" style={{ whiteSpace: 'nowrap' }}>{tr('Đoạn A')}:</span>
                      <select
                        aria-label={tr('Chọn đoạn clone bên trái')}
                        value={leftMember?.node_id ?? ''}
                        onChange={(e) => setLeftMemberId(e.target.value)}
                        style={{ height: 26, padding: '0 6px', fontSize: 11.5, minWidth: 0, maxWidth: compact ? 220 : 280 }}
                      >
                        {activeCluster.members.map((m) => (
                          <option key={`l:${m.node_id}`} value={m.node_id}>
                            {m.label} ({m.file ?? '—'})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, minWidth: 0, maxWidth: '100%' }}>
                      <span className="muted" style={{ whiteSpace: 'nowrap' }}>{tr('Đoạn B')}:</span>
                      <select
                        aria-label={tr('Chọn đoạn clone bên phải')}
                        value={rightMember?.node_id ?? ''}
                        onChange={(e) => setRightMemberId(e.target.value)}
                        style={{ height: 26, padding: '0 6px', fontSize: 11.5, minWidth: 0, maxWidth: compact ? 220 : 280 }}
                      >
                        {activeCluster.members.map((m) => (
                          <option key={`r:${m.node_id}`} value={m.node_id}>
                            {m.label} ({m.file ?? '—'})
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}
              </div>

              {/* Khung so sánh 2 đoạn AST clone: cạnh nhau ở 1440×900, xếp dọc gọn ở 1024×700 */}
              <div
                data-layout={compact ? 'stacked' : 'side-by-side'}
                aria-label={tr('So sánh 2 đoạn AST clone')}
                style={
                  {
                    display: 'grid',
                    gridTemplateColumns: compact ? 'minmax(0, 1fr)' : 'repeat(2, minmax(0, 1fr))',
                    gap: 10,
                    minWidth: 0
                  } as CSSProperties
                }
              >
                {[
                  { side: tr('Đoạn A'), member: leftMember },
                  { side: tr('Đoạn B'), member: rightMember }
                ].map(({ side, member }, idx) => (
                  <article
                    key={`${side}:${member?.node_id ?? idx}`}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      padding: 10,
                      border: '1px solid var(--color-border)',
                      borderRadius: 8,
                      background: 'var(--panel)',
                      minWidth: 0
                    }}
                  >
                    {member ? (
                      <>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <span
                              style={{
                                padding: '1px 6px',
                                borderRadius: 4,
                                background: 'var(--color-surface)',
                                border: '1px solid var(--color-border)',
                                fontSize: 10.5,
                                fontWeight: 650
                              }}
                            >
                              {side}
                            </span>
                            <button
                              type="button"
                              className="link mono"
                              style={{ padding: 0, textAlign: 'left', wordBreak: 'normal', overflowWrap: 'break-word' }}
                              onClick={() => openSymbol(member)}
                            >
                              {member.label}
                            </button>
                          </div>
                          {member.file && (
                            <span className="mono muted small" style={{ wordBreak: 'normal', overflowWrap: 'break-word' }}>
                              {breakablePath(member.file)}
                              {member.line_start ? `:${member.line_start}` : ''}
                              {member.line_end ? `–${member.line_end}` : ''}
                            </span>
                          )}
                        </div>
                        <pre
                          className="mono"
                          style={{
                            margin: 0,
                            padding: '8px 10px',
                            borderRadius: 6,
                            border: '1px solid var(--color-border)',
                            background: 'var(--color-surface)',
                            fontSize: 11.5,
                            lineHeight: 1.45,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'normal',
                            overflowWrap: 'break-word',
                            maxHeight: 220,
                            overflowY: 'auto'
                          }}
                        >
                          {member.snippet_preview || tr('(Chưa có đoạn trích mã nguồn — bấm tên hàm để mở trong trình soạn thảo)')}
                        </pre>
                      </>
                    ) : (
                      <p className="muted small" style={{ margin: 0 }}>{tr('Chưa chọn đoạn mã để so sánh.')}</p>
                    )}
                  </article>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}
