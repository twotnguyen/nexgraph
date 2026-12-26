import type { ArchBlock, ArchLink } from '@nexgraph/contracts/graph-types'
import type {
  CouplingMatrixCell,
  CouplingModuleMetric,
  CouplingReport,
  RoleProjectionUnit
} from '@nexgraph/contracts/m3-analysis'
import { useEffect, useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { type Message, msgText } from '../../shared/lib/messages'

interface OptionalCouplingApi {
  coupling?: (pid: string, opts?: { scope?: RoleProjectionUnit; parent?: string }) => Promise<CouplingReport>
}

export interface CouplingDsmMatrixProps {
  projectId: string
  blocks: readonly ArchBlock[]
  links: readonly ArchLink[]
  parent?: string
  /** Báo cáo từ Engine (nếu đã truyền sẵn hoặc tiêm trong test). */
  report?: CouplingReport | null
  onSelectCell?: (cell: CouplingMatrixCell) => void
  onSelectModule?: (moduleId: string) => void
}

/**
 * Tính báo cáo Coupling/DSM tất định từ khối và cạnh hiện tại:
 * - Mỗi cạnh phụ thuộc có hướng duy nhất (from → to, from ≠ to) đóng góp đúng 1 vào Ce(from) và 1 vào Ca(to).
 * - Khi Ca + Ce === 0 (nút cô lập), `instability` bắt buộc là `null` (không bao giờ gán 0).
 * - `instability_delta` dùng quy ước `from_minus_to` (`I(from) - I(to)`), vi phạm SDP khi `I(from) < I(to)`.
 */
export function computeLocalCouplingReport(
  blocks: readonly ArchBlock[],
  links: readonly ArchLink[],
  scope: RoleProjectionUnit | string = 'module'
): CouplingReport {
  const blockMap = new Map<string, ArchBlock>()
  for (const b of blocks) blockMap.set(b.id, b)

  const uniqueDirected = new Map<string, ArchLink>()
  for (const l of links) {
    if (l.from === l.to || !blockMap.has(l.from) || !blockMap.has(l.to)) continue
    const key = `${l.from}\0${l.to}`
    const prev = uniqueDirected.get(key)
    if (!prev) {
      uniqueDirected.set(key, { ...l, types: { ...l.types } })
    } else {
      const mergedTypes = { ...prev.types }
      for (const [k, v] of Object.entries(l.types ?? {})) {
        mergedTypes[k] = (mergedTypes[k] ?? 0) + v
      }
      uniqueDirected.set(key, {
        from: l.from,
        to: l.to,
        count: prev.count + l.count,
        types: mergedTypes
      })
    }
  }

  const caMap = new Map<string, number>()
  const ceMap = new Map<string, number>()
  for (const id of blockMap.keys()) {
    caMap.set(id, 0)
    ceMap.set(id, 0)
  }

  for (const l of uniqueDirected.values()) {
    ceMap.set(l.from, (ceMap.get(l.from) ?? 0) + 1)
    caMap.set(l.to, (caMap.get(l.to) ?? 0) + 1)
  }

  const modules: CouplingModuleMetric[] = [...blockMap.values()]
    .map((b) => {
      const ca = caMap.get(b.id) ?? 0
      const ce = ceMap.get(b.id) ?? 0
      const denom = ca + ce
      return {
        id: b.id,
        label: b.label,
        ca,
        ce,
        instability: denom === 0 ? null : ce / denom,
        file_count: b.size,
        symbol_count: b.symbols
      }
    })
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id))

  const instabilityById = new Map(modules.map((m) => [m.id, m.instability]))
  const cells: CouplingMatrixCell[] = [...uniqueDirected.values()].map((l) => {
    const iFrom = instabilityById.get(l.from) ?? null
    const iTo = instabilityById.get(l.to) ?? null
    const delta = iFrom !== null && iTo !== null ? iFrom - iTo : null
    const violation = delta !== null && delta < 0
    return {
      from: l.from,
      to: l.to,
      edge_count: l.count,
      types: l.types,
      instability_delta: delta,
      sdp_violation: violation
    }
  })

  return {
    scope,
    delta_convention: 'from_minus_to',
    modules,
    cells,
    sdp_violations: cells.filter((c) => c.sdp_violation)
  }
}

function formatInstability(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return tr('Không xác định')
  return formatNumber(value, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function formatInstabilityCompact(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return tr('Chưa rõ')
  return formatNumber(value, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export interface ScatterLabelPoint {
  module: CouplingModuleMetric
  cx: number
  cy: number
  lx: number
  ly: number
  anchor: 'start' | 'end'
  showLabel: boolean
  showLeader: boolean
}

/**
 * Sắp đặt nhãn trên biểu đồ phân tán tránh chồng chéo ở vùng Ca+Ce thấp:
 * thử lần lượt các offset quanh điểm neo và ẩn bớt nhãn thừa trong cụm quá dày (vẫn giữ tooltip đầy đủ).
 */
export function layoutScatterLabels(
  modules: readonly CouplingModuleMetric[],
  maxTotalCoupling: number
): ScatterLabelPoint[] {
  const sorted = [...modules].sort(
    (a, b) => (a.instability ?? 0) - (b.instability ?? 0) || (a.ca + a.ce) - (b.ca + b.ce) || a.label.localeCompare(b.label)
  )
  const candidates: ReadonlyArray<{ dx: number; dy: number; anchor: 'start' | 'end' }> = [
    { dx: 8, dy: 3, anchor: 'start' },
    { dx: 8, dy: -10, anchor: 'start' },
    { dx: 8, dy: 16, anchor: 'start' },
    { dx: -8, dy: -10, anchor: 'end' },
    { dx: -8, dy: 16, anchor: 'end' },
    { dx: 12, dy: -22, anchor: 'start' },
    { dx: 12, dy: 27, anchor: 'start' }
  ]
  const placed: Array<{ x1: number; x2: number; y1: number; y2: number }> = []
  const denom = Math.max(1, maxTotalCoupling)

  return sorted.map((m) => {
    const cx = 48 + (m.instability ?? 0) * 404
    const cy = 220 - ((m.ca + m.ce) / denom) * 180
    const width = Math.min(110, Math.max(24, m.label.length * 6 + 6))
    const height = 12

    for (const cand of candidates) {
      let lx = cx + cand.dx
      let ly = cy + cand.dy
      let anchor = cand.anchor
      if (anchor === 'start' && lx + width > 474) {
        anchor = 'end'
        lx = cx - Math.abs(cand.dx)
      } else if (anchor === 'end' && lx - width < 10) {
        anchor = 'start'
        lx = cx + Math.abs(cand.dx)
      }
      ly = Math.max(14, Math.min(216, ly))
      const x1 = anchor === 'start' ? lx : lx - width
      const x2 = anchor === 'start' ? lx + width : lx
      const y1 = ly - height + 2
      const y2 = ly + 2
      const collides = placed.some((box) => !(x2 + 2 < box.x1 || x1 - 2 > box.x2 || y2 + 2 < box.y1 || y1 - 2 > box.y2))
      if (!collides) {
        placed.push({ x1, x2, y1, y2 })
        const dist = Math.hypot(lx - cx, ly - cy)
        return { module: m, cx, cy, lx, ly, anchor, showLabel: true, showLeader: dist > 14 }
      }
    }

    return { module: m, cx, cy, lx: cx + 8, ly: cy + 3, anchor: 'start', showLabel: false, showLeader: false }
  })
}

function formatInstabilityFormula(m: CouplingModuleMetric): string {
  const denom = m.ca + m.ce
  if (denom === 0 || m.instability === null) {
    return tr('I = Không xác định (Ca + Ce = 0)')
  }
  return `I = Ce / (Ca + Ce) = ${m.ce} / (${m.ca} + ${m.ce}) = ${formatInstability(m.instability)}`
}

function formatDelta(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return tr('Không xác định')
  const sign = value > 0 ? '+' : ''
  return `${sign}${formatNumber(value, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function CouplingDsmMatrix({
  projectId,
  blocks,
  links,
  parent,
  report: externalReport,
  onSelectCell,
  onSelectModule
}: CouplingDsmMatrixProps) {
  useLocale()
  const [scope, setScope] = useState<RoleProjectionUnit>('module')
  const [subView, setSubView] = useState<'matrix' | 'scatter'>('matrix')
  const [onlyViolations, setOnlyViolations] = useState(false)
  const [fetchedReport, setFetchedReport] = useState<CouplingReport | null>(null)
  const [lastValidReport, setLastValidReport] = useState<CouplingReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const [selectedCellKey, setSelectedCellKey] = useState<string | null>(null)
  const [activeScatterModuleId, setActiveScatterModuleId] = useState<string | null>(null)

  useEffect(() => {
    void projectId
    setFetchedReport(null)
    setLastValidReport(null)
    setError(null)
    setSelectedCellKey(null)
    setActiveScatterModuleId(null)
  }, [projectId])

  useEffect(() => {
    if (externalReport !== undefined) {
      if (externalReport) setLastValidReport(externalReport)
      setFetchedReport(null)
      setLoading(false)
      setError(null)
      return
    }
    const nx = (window as { nexgraph?: { arch?: OptionalCouplingApi; graph?: OptionalCouplingApi } }).nexgraph
    const fetchFn = nx?.arch?.coupling ?? nx?.graph?.coupling
    if (typeof fetchFn !== 'function') {
      setFetchedReport(null)
      setLoading(false)
      setError(null)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    fetchFn(projectId, { scope, ...(parent ? { parent } : {}) })
      .then((res) => {
        if (!alive) return
        setFetchedReport(res)
        if (!res.cancelled) setLastValidReport(res)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setError(errorMsg(err))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, parent, scope, externalReport])

  const hasServerReport = externalReport !== undefined || fetchedReport !== null
  const localReport = useMemo(
    () => (hasServerReport ? null : computeLocalCouplingReport(blocks, links, scope)),
    [hasServerReport, blocks, links, scope]
  )

  const resolvedReport = useMemo(() => {
    const base = externalReport ?? fetchedReport
    if (!base) return localReport ?? computeLocalCouplingReport(blocks, links, scope)
    if (base.cancelled && lastValidReport) {
      return {
        ...lastValidReport,
        cancelled: true,
        snapshot_label: base.snapshot_label ?? lastValidReport.snapshot_label ?? tr('Bản chụp trước khi huỷ')
      }
    }
    return base
  }, [externalReport, fetchedReport, localReport, lastValidReport, blocks, links, scope])

  const moduleMap = useMemo(
    () => new Map(resolvedReport.modules.map((m) => [m.id, m])),
    [resolvedReport.modules]
  )
  const cellMap = useMemo(
    () => new Map(resolvedReport.cells.map((c) => [`${c.from}\0${c.to}`, c])),
    [resolvedReport.cells]
  )
  const maxEdgeCount = useMemo(
    () => Math.max(1, ...resolvedReport.cells.map((c) => c.edge_count)),
    [resolvedReport.cells]
  )

  const visibleModules = useMemo(() => {
    if (!onlyViolations) return resolvedReport.modules
    const violIds = new Set<string>()
    for (const v of resolvedReport.sdp_violations) {
      violIds.add(v.from)
      violIds.add(v.to)
    }
    return resolvedReport.modules.filter((m) => violIds.has(m.id))
  }, [resolvedReport.modules, resolvedReport.sdp_violations, onlyViolations])

  const selectedCell = selectedCellKey ? cellMap.get(selectedCellKey) ?? null : null
  const definedScatterModules = useMemo(
    () => resolvedReport.modules.filter((m) => m.instability !== null),
    [resolvedReport.modules]
  )
  const undefinedScatterModules = useMemo(
    () => resolvedReport.modules.filter((m) => m.instability === null),
    [resolvedReport.modules]
  )
  const maxTotalCoupling = useMemo(
    () => Math.max(1, ...definedScatterModules.map((m) => m.ca + m.ce)),
    [definedScatterModules]
  )
  const scatterPoints = useMemo(
    () => layoutScatterLabels(definedScatterModules, maxTotalCoupling),
    [definedScatterModules, maxTotalCoupling]
  )
  const activeScatterModule = useMemo(
    () => (activeScatterModuleId ? moduleMap.get(activeScatterModuleId) ?? null : null),
    [activeScatterModuleId, moduleMap]
  )

  const handleCellPick = (cell: CouplingMatrixCell) => {
    setSelectedCellKey(`${cell.from}\0${cell.to}`)
    onSelectCell?.(cell)
  }

  return (
    <section
      className="coupling-dsm-view"
      role="region"
      aria-label={tr('Ma trận phụ thuộc DSM & độ ổn định (B08)')}
      style={{
        flex: '1 1 0',
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: '12px 14px',
        overflow: 'auto',
        background: 'var(--color-surface)',
        color: 'var(--color-text)',
        fontSize: 12
      }}
    >
      <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <strong>{tr('Ma trận phụ thuộc DSM (Hàng → Cột) & Độ ổn định')}</strong>
          <span className="small muted">
            {tr('Quy ước hướng: Hàng (from) phụ thuộc Cột (to) · Độ lệch ΔI = I(hàng) − I(cột) · Vi phạm SDP khi I(hàng) < I(cột)')}
          </span>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <div className="arch-mode-switch" role="group" aria-label={tr('Chế độ hiển thị độ ổn định')}>
            <button
              type="button"
              className="arch-mode-btn"
              aria-pressed={subView === 'matrix'}
              onClick={() => setSubView('matrix')}
            >
              {tr('Ma trận DSM')}
            </button>
            <button
              type="button"
              className="arch-mode-btn"
              aria-pressed={subView === 'scatter'}
              onClick={() => setSubView('scatter')}
            >
              {tr('Biểu đồ phân tán')}
            </button>
          </div>
          <label className="arch-filter">
            <span>{tr('Phạm vi')}</span>
            <select
              aria-label={tr('Phạm vi ma trận DSM')}
              value={scope}
              onChange={(e) => setScope(e.target.value as RoleProjectionUnit)}
            >
              <option value="module">{tr('Module')}</option>
              <option value="file">{tr('Tệp (file)')}</option>
              <option value="community">{tr('Cộng đồng')}</option>
            </select>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={onlyViolations}
              onChange={(e) => setOnlyViolations(e.target.checked)}
            />
            <span>{tr('Chỉ hiện vi phạm SDP ({n})', { n: resolvedReport.sdp_violations.length })}</span>
          </label>
        </div>
      </header>

      {(resolvedReport.cancelled || resolvedReport.snapshot_label) && (
        <div
          role="status"
          style={{
            padding: '6px 10px',
            borderRadius: 8,
            border: '1px dashed var(--amber)',
            background: 'var(--amber-soft)',
            fontSize: 11.5
          }}
        >
          {tr('Đang hiển thị snapshot trước khi huỷ ({label}) — không thay thế phần chưa tính bằng 0.', {
            label: resolvedReport.snapshot_label ?? tr('Bản chụp')
          })}
        </div>
      )}

      {loading && <p className="muted small" style={{ margin: 0 }}>{tr('Đang tính độ ổn định và ma trận DSM…')}</p>}
      {error && <p role="alert" className="error small" style={{ margin: 0 }}>{msgText(error)}</p>}

      {resolvedReport.modules.length === 0 ? (
        <p className="muted">{tr('Chưa có khối kiến trúc nào để lập ma trận phụ thuộc.')}</p>
      ) : subView === 'matrix' && onlyViolations && visibleModules.length === 0 ? (
        <p className="muted" role="status">{tr('Không có vi phạm SDP nào trong phạm vi hiện tại.')}</p>
      ) : subView === 'matrix' ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-start' }}>
          <div style={{ flex: '1 1 520px', overflow: 'auto', border: '1px solid var(--color-border)', borderRadius: 8 }}>
            <table
              role="grid"
              aria-label={tr('Ma trận DSM hàng phụ thuộc cột')}
              style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }}
            >
              <thead>
                <tr>
                  <th
                    style={{
                      textAlign: 'left',
                      padding: '6px 8px',
                      borderBottom: '1px solid var(--color-border)',
                      background: 'var(--panel)',
                      position: 'sticky',
                      left: 0,
                      zIndex: 2,
                      minWidth: 120,
                      whiteSpace: 'nowrap'
                    }}
                  >
                    {tr('Hàng → Cột')}
                  </th>
                  <th
                    title={tr('Afferent coupling: số module ngoài phụ thuộc vào module này')}
                    style={{ textAlign: 'right', padding: '6px 6px', borderBottom: '1px solid var(--color-border)', background: 'var(--panel)', whiteSpace: 'nowrap' }}
                  >
                    Ca
                  </th>
                  <th
                    title={tr('Efferent coupling: số module ngoài mà module này phụ thuộc tới')}
                    style={{ textAlign: 'right', padding: '6px 6px', borderBottom: '1px solid var(--color-border)', background: 'var(--panel)', whiteSpace: 'nowrap' }}
                  >
                    Ce
                  </th>
                  <th
                    title={tr('Độ bất ổn I = Ce / (Ca + Ce). Khi Ca + Ce = 0 thì là Không xác định.')}
                    style={{ textAlign: 'right', padding: '6px 8px', borderBottom: '1px solid var(--color-border)', background: 'var(--panel)', minWidth: 58, whiteSpace: 'nowrap' }}
                  >
                    I
                  </th>
                  {visibleModules.map((col, colIdx) => (
                    <th
                      key={col.id}
                      title={`${colIdx + 1}. ${col.label} (${formatInstabilityFormula(col)})`}
                      style={{
                        textAlign: 'center',
                        padding: '6px 6px',
                        borderBottom: '1px solid var(--color-border)',
                        borderLeft: '1px solid var(--color-border)',
                        background: 'var(--panel)',
                        minWidth: 72,
                        maxWidth: 112,
                        wordBreak: 'normal',
                        overflowWrap: 'normal'
                      }}
                    >
                      <span
                        className="mono"
                        style={{
                          display: 'inline-block',
                          maxWidth: 96,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          verticalAlign: 'bottom'
                        }}
                      >
                        {`${colIdx + 1}. ${col.label}`}
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visibleModules.map((row, rowIdx) => (
                  <tr key={row.id}>
                    <th
                      scope="row"
                      style={{
                        textAlign: 'left',
                        padding: '6px 8px',
                        borderBottom: '1px solid var(--color-border)',
                        background: 'var(--color-surface)',
                        position: 'sticky',
                        left: 0,
                        zIndex: 1,
                        minWidth: 120,
                        maxWidth: 190,
                        wordBreak: 'normal',
                        overflowWrap: 'normal'
                      }}
                    >
                      <button
                        type="button"
                        className="link"
                        title={`${rowIdx + 1}. ${row.label} (${formatInstabilityFormula(row)})`}
                        style={{
                          maxWidth: '100%',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          display: 'inline-block',
                          textAlign: 'left',
                          verticalAlign: 'bottom'
                        }}
                        onClick={() => onSelectModule?.(row.id)}
                      >
                        {`${rowIdx + 1}. ${row.label}`}
                      </button>
                    </th>
                    <td
                      data-testid={`ca-${row.id}`}
                      style={{ textAlign: 'right', padding: '6px 6px', borderBottom: '1px solid var(--color-border)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
                    >
                      {row.ca}
                    </td>
                    <td
                      data-testid={`ce-${row.id}`}
                      style={{ textAlign: 'right', padding: '6px 6px', borderBottom: '1px solid var(--color-border)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
                    >
                      {row.ce}
                    </td>
                    <td
                      data-testid={`instability-${row.id}`}
                      title={formatInstabilityFormula(row)}
                      aria-label={row.instability === null ? tr('Không xác định') : formatInstability(row.instability)}
                      style={{ textAlign: 'right', padding: '6px 8px', borderBottom: '1px solid var(--color-border)', fontVariantNumeric: 'tabular-nums', minWidth: 58, whiteSpace: 'nowrap' }}
                    >
                      {formatInstabilityCompact(row.instability)}
                    </td>
                    {visibleModules.map((col) => {
                      if (row.id === col.id) {
                        return (
                          <td
                            key={`${row.id}->${col.id}`}
                            style={{
                              textAlign: 'center',
                              padding: '6px 6px',
                              borderBottom: '1px solid var(--color-border)',
                              borderLeft: '1px solid var(--color-border)',
                              background: 'var(--panel)',
                              color: 'var(--color-muted)'
                            }}
                          >
                            ·
                          </td>
                        )
                      }
                      const cell = cellMap.get(`${row.id}\0${col.id}`)
                      if (!cell) {
                        return (
                          <td
                            key={`${row.id}->${col.id}`}
                            aria-label={`${row.label} → ${col.label}: 0`}
                            style={{
                              textAlign: 'center',
                              padding: '6px 6px',
                              borderBottom: '1px solid var(--color-border)',
                              borderLeft: '1px solid var(--color-border)',
                              color: 'var(--color-muted)'
                            }}
                          >
                            —
                          </td>
                        )
                      }
                      const isSelected = selectedCellKey === `${cell.from}\0${cell.to}`
                      const heatPct = Math.round(14 + (cell.edge_count / maxEdgeCount) * 34)
                      const bg = cell.sdp_violation
                        ? `color-mix(in srgb, var(--color-error-red) ${heatPct}%, var(--color-surface))`
                        : `color-mix(in srgb, var(--blue) ${heatPct}%, var(--color-surface))`
                      return (
                        <td
                          key={`${row.id}->${col.id}`}
                          style={{
                            textAlign: 'center',
                            padding: 2,
                            borderBottom: '1px solid var(--color-border)',
                            borderLeft: '1px solid var(--color-border)',
                            background: bg
                          }}
                        >
                          <button
                            type="button"
                            aria-label={`${row.label} → ${col.label} (${cell.edge_count})${cell.sdp_violation ? ` · ${tr('Vi phạm SDP')}` : ''}`}
                            aria-pressed={isSelected}
                            data-cell={`${row.id}->${col.id}`}
                            data-sdp-violation={cell.sdp_violation ? 'true' : 'false'}
                            title={`${row.label} → ${col.label}: ${cell.edge_count} · ΔI = ${formatDelta(cell.instability_delta)}`}
                            onClick={() => handleCellPick(cell)}
                            style={{
                              width: '100%',
                              minHeight: 26,
                              padding: '2px 4px',
                              border: isSelected
                                ? '2px solid var(--blue)'
                                : cell.sdp_violation
                                  ? '1px dashed var(--color-error-red)'
                                  : '1px solid transparent',
                              borderRadius: 4,
                              background: 'transparent',
                              color: 'var(--color-text)',
                              fontWeight: 600,
                              cursor: 'pointer',
                              fontVariantNumeric: 'tabular-nums'
                            }}
                          >
                            <span>{cell.edge_count}</span>
                            {cell.sdp_violation && <span style={{ marginLeft: 3 }}>{tr('⚠SDP')}</span>}
                          </button>
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <aside
            aria-label={tr('Chi tiết ô ma trận DSM')}
            style={{
              flex: '0 1 300px',
              minWidth: 250,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              padding: '10px 12px',
              border: '1px solid var(--color-border)',
              borderRadius: 8,
              background: 'var(--panel)'
            }}
          >
            <strong>{tr('Chi tiết hướng phụ thuộc')}</strong>
            {selectedCell ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div>
                  <strong>{moduleMap.get(selectedCell.from)?.label ?? selectedCell.from}</strong>
                  {' → '}
                  <strong>{moduleMap.get(selectedCell.to)?.label ?? selectedCell.to}</strong>
                </div>
                <div className="small">
                  {tr('Số bằng chứng/cạnh: {n}', { n: selectedCell.edge_count })}
                </div>
                <div className="small muted">
                  {tr('I({from}) = {iFrom} · I({to}) = {iTo}', {
                    from: moduleMap.get(selectedCell.from)?.label ?? selectedCell.from,
                    iFrom: formatInstability(moduleMap.get(selectedCell.from)?.instability ?? null),
                    to: moduleMap.get(selectedCell.to)?.label ?? selectedCell.to,
                    iTo: formatInstability(moduleMap.get(selectedCell.to)?.instability ?? null)
                  })}
                </div>
                <div className="small" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {tr('Độ lệch ổn định ΔI (hàng − cột): {delta}', {
                    delta: formatDelta(selectedCell.instability_delta)
                  })}
                </div>
                {selectedCell.sdp_violation && (
                  <div
                    role="status"
                    style={{
                      padding: '6px 8px',
                      borderRadius: 6,
                      border: '1px dashed var(--color-error-red)',
                      background: 'var(--error-soft)',
                      fontSize: 11.5
                    }}
                  >
                    {tr('Vi phạm SDP: module ổn định hơn (I thấp hơn) đang phụ thuộc vào module kém ổn định hơn.')}
                  </div>
                )}
                {Object.keys(selectedCell.types).length > 0 && (
                  <div className="small muted">
                    {Object.entries(selectedCell.types)
                      .map(([k, v]) => `${k}: ${v}`)
                      .join(' · ')}
                  </div>
                )}
              </div>
            ) : (
              <p className="muted small" style={{ margin: 0 }}>
                {tr('Chọn một ô khác 0 trên ma trận (hàng → cột) để xem chi tiết độ lệch ổn định và mở bằng chứng mã nguồn.')}
              </p>
            )}

            {resolvedReport.sdp_violations.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                <strong className="small">
                  {tr('Danh sách vi phạm SDP ({n})', { n: resolvedReport.sdp_violations.length })}
                </strong>
                <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 4 }}>
                  {resolvedReport.sdp_violations.map((v) => {
                    const fromLabel = moduleMap.get(v.from)?.label ?? v.from
                    const toLabel = moduleMap.get(v.to)?.label ?? v.to
                    return (
                      <li key={`${v.from}->${v.to}`} style={{ textAlign: 'left' }}>
                        <button
                          type="button"
                          className="link small"
                          style={{
                            textAlign: 'left',
                            display: 'block',
                            width: '100%',
                            padding: '2px 0',
                            wordBreak: 'normal',
                            overflowWrap: 'anywhere'
                          }}
                          onClick={() => handleCellPick(v)}
                        >
                          {`${fromLabel} → ${toLabel} (ΔI ${formatDelta(v.instability_delta)})`}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}
          </aside>
        </div>
      ) : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-start' }}>
          <div style={{ flex: '1 1 460px', border: '1px solid var(--color-border)', borderRadius: 8, padding: 10 }}>
            <svg
              role="img"
              aria-label={tr('Biểu đồ phân tán Ca/Ce theo độ bất ổn I')}
              viewBox="0 0 480 260"
              style={{ width: '100%', maxWidth: 560, height: 'auto', display: 'block' }}
            >
              <line x1="48" y1="220" x2="452" y2="220" stroke="currentColor" strokeOpacity="0.35" />
              <line x1="48" y1="20" x2="48" y2="220" stroke="currentColor" strokeOpacity="0.35" />
              <line x1="250" y1="20" x2="250" y2="220" stroke="currentColor" strokeOpacity="0.2" strokeDasharray="4 4" />
              <text x="48" y="240" fontSize="10" fill="currentColor">I = 0 ({tr('Ổn định')})</text>
              <text x="380" y="240" fontSize="10" fill="currentColor">I = 1 ({tr('Bất ổn')})</text>
              <text x="12" y="28" fontSize="10" fill="currentColor">Ca+Ce</text>
              {scatterPoints.map((pt) => {
                const m = pt.module
                const isActive = activeScatterModuleId === m.id
                const detailText = `${m.label} · Ca=${m.ca}, Ce=${m.ce}, I=${formatInstability(m.instability)}`
                return (
                  <g
                    key={m.id}
                    tabIndex={0}
                    role="button"
                    aria-label={detailText}
                    style={{ cursor: 'pointer' }}
                    onMouseEnter={() => setActiveScatterModuleId(m.id)}
                    onMouseLeave={() => setActiveScatterModuleId((cur) => (cur === m.id ? null : cur))}
                    onFocus={() => setActiveScatterModuleId(m.id)}
                    onBlur={() => setActiveScatterModuleId((cur) => (cur === m.id ? null : cur))}
                    onClick={() => onSelectModule?.(m.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onSelectModule?.(m.id)
                      }
                    }}
                  >
                    {pt.showLeader && (
                      <line
                        x1={pt.cx}
                        y1={pt.cy}
                        x2={pt.lx}
                        y2={pt.ly - 3}
                        stroke="currentColor"
                        strokeOpacity={0.3}
                        strokeWidth={1}
                      />
                    )}
                    <circle
                      cx={pt.cx}
                      cy={pt.cy}
                      r={isActive ? 7.5 : 6}
                      fill="var(--blue)"
                      fillOpacity={isActive ? 1 : 0.8}
                      stroke="var(--color-surface)"
                      strokeWidth={1.5}
                    >
                      <title>{detailText}</title>
                    </circle>
                    {pt.showLabel && (
                      <text
                        x={pt.lx}
                        y={pt.ly}
                        textAnchor={pt.anchor}
                        fontSize="10"
                        fill="currentColor"
                        fontWeight={isActive ? 600 : 400}
                      >
                        {m.label}
                      </text>
                    )}
                  </g>
                )
              })}
            </svg>
            {activeScatterModule && (
              <div className="small muted" role="status" style={{ marginTop: 6 }}>
                <strong>{activeScatterModule.label}</strong>
                {` · Ca=${activeScatterModule.ca} · Ce=${activeScatterModule.ce} · I=${formatInstability(activeScatterModule.instability)}`}
              </div>
            )}
          </div>
          <aside
            aria-label={tr('Module chưa xác định độ bất ổn')}
            style={{
              flex: '0 1 280px',
              padding: '10px 12px',
              border: '1px solid var(--color-border)',
              borderRadius: 8,
              background: 'var(--panel)'
            }}
          >
            <strong>{tr('Module cô lập (I = Không xác định)')}</strong>
            <p className="muted small" style={{ margin: '4px 0 8px' }}>
              {tr('Các module có Ca + Ce = 0 không được vẽ tại I = 0 để tránh hiểu nhầm là module ổn định tối đa.')}
            </p>
            {undefinedScatterModules.length === 0 ? (
              <p className="muted small" style={{ margin: 0 }}>{tr('Không có module cô lập.')}</p>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 4 }}>
                {undefinedScatterModules.map((m) => (
                  <li key={m.id} className="small">
                    <strong>{m.label}</strong> · {tr('Không xác định')} (Ca=0, Ce=0)
                  </li>
                ))}
              </ul>
            )}
          </aside>
        </div>
      )}
    </section>
  )
}
