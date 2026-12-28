import type { PatternCompareData } from '@nexgraph/contracts/m2-views'
import type {
  CreatePinnedReportInput,
  CrossLinkEntity,
  CrossLinkTarget,
  ViewConfidence,
  ViewEvidenceItem,
  ViewExportFormat,
  ViewSummaryData
} from '@nexgraph/contracts/view-shell'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { CanvasState } from '../../shared/ui/CanvasState'
import { ViewShell, breakablePath, type ViewAskContext } from '../../shared/ui/ViewShell'
import { layerColor } from './archPatternModel'
import './pattern-compare.css'

interface PatternCompareBridge {
  arch?: {
    patternCompare?: (projectId: string) => Promise<PatternCompareData>
  }
  report?: {
    pin?: (projectId: string, input: CreatePinnedReportInput) => Promise<unknown>
  }
}

export interface PatternCompareViewProps {
  projectId: string
  projectName?: string
  revision?: number
  /** Dữ liệu truyền trực tiếp cho unit test hoặc preloaded state. */
  data?: PatternCompareData | null
  /** Bộ nạp tuỳ chọn; mặc định gọi `window.nexgraph.arch.patternCompare(projectId)`. */
  loadPatternCompare?: (projectId: string) => Promise<PatternCompareData>
  /** Tín hiệu bật/tắt lọc chỉ vi phạm khi nhấn phím X từ ArchitectureCanvas. */
  toggleViolationsSignal?: number
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onOpenTab?: (tabId: string) => void
  onLayerSelect?: (layerId: string | null) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExport?: (format: ViewExportFormat, data: PatternCompareData) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
}

const COMPARE_EXPORT_FORMATS: readonly ViewExportFormat[] = ['markdown', 'mermaid']

interface NormalizedViolation {
  id: string
  from_layer: string
  from_label?: string
  to_layer: string
  to_label?: string
  source_file: string
  source_line: number
  target_file: string
  target_line?: number | null
  edge_type?: string
  severity?: 'high' | 'medium' | 'low'
  reason?: string | null
  confidence?: ViewConfidence
}

interface NormalizedPatternCompare {
  pattern_id: string
  pattern_name: string
  confidence: 'high' | 'medium' | 'low'
  score: number
  summary: string
  canonical_layers: PatternCompareData['canonical_layers']
  actual_layers: PatternCompareData['actual_layers']
  actual_flows: NonNullable<PatternCompareData['actual_flows']>
  violations: NormalizedViolation[]
  evidence?: ViewEvidenceItem[]
}

function normalizeLayerKey(value: string): string {
  return value.startsWith('layer:') ? value.slice(6) : value
}

function normalizePatternCompare(raw: PatternCompareData): NormalizedPatternCompare {
  const confidence = raw.confidence ?? raw.detected_pattern?.confidence ?? 'medium'
  const score =
    raw.score ??
    (raw.stats?.adherence_pct != null ? Math.max(0, Math.min(1, raw.stats.adherence_pct / 100)) : 0.75)
  const actualFlows = raw.actual_flows ?? raw.layer_flows ?? []
  const violations: NormalizedViolation[] = raw.violations.map((v, idx) => {
    const firstEv = v.evidence?.[0]
    const sourceFile = v.source_file ?? v.file ?? firstEv?.file ?? ''
    const sourceLine = v.source_line ?? v.line ?? firstEv?.line ?? 1
    const targetFile = v.target_file ?? firstEv?.target_file ?? ''
    return {
      id: v.id ?? `${v.from_layer}->${v.to_layer}:${sourceFile}:${sourceLine}:${idx}`,
      from_layer: v.from_layer,
      from_label: v.from_label,
      to_layer: v.to_layer,
      to_label: v.to_label,
      source_file: sourceFile,
      source_line: sourceLine,
      target_file: targetFile,
      target_line: v.target_line,
      edge_type: v.edge_type ?? firstEv?.edge_type,
      severity: v.severity,
      reason: v.reason ?? v.message ?? v.rule,
      confidence: v.confidence
    }
  })

  return {
    pattern_id: raw.pattern_id ?? raw.detected_pattern?.id ?? 'modular_flat',
    pattern_name: raw.pattern_name ?? raw.detected_pattern?.label ?? 'Architecture Pattern',
    confidence,
    score,
    summary: raw.summary ?? raw.detected_pattern?.summary ?? '',
    canonical_layers: raw.canonical_layers,
    actual_layers: raw.actual_layers,
    actual_flows: actualFlows,
    violations,
    evidence: raw.evidence
  }
}

function patternConfidenceToView(confidence: 'high' | 'medium' | 'low'): ViewConfidence {
  if (confidence === 'high') return 'EXTRACTED'
  if (confidence === 'medium') return 'INFERRED'
  return 'AMBIGUOUS'
}

function safeId(text: string): string {
  return text.replace(/[^a-zA-Z0-9_]/g, '_') || 'layer'
}

function escapeMmd(text: string): string {
  return text.replace(/["\r\n]+/g, ' ').trim()
}

/** Sinh báo cáo Markdown so sánh Mô hình chuẩn vs Thực tế dự án. */
export function buildPatternCompareMarkdown(rawData: PatternCompareData): string {
  const data = normalizePatternCompare(rawData)
  const lines: string[] = [
    `# ${tr('So sánh mô hình kiến trúc')}: ${data.pattern_name}`,
    '',
    data.summary,
    '',
    `## ${tr('Mô hình chuẩn')}`,
    '',
    '| Tầng | Vai trò | Chiều phụ thuộc cho phép |',
    '| --- | --- | --- |'
  ]
  for (const layer of [...data.canonical_layers].sort((a, b) => a.order - b.order)) {
    lines.push(`| ${layer.label} | \`${layer.role}\` | ${layer.allowed_targets.join(', ') || '—'} |`)
  }
  lines.push('', `## ${tr('Thực tế dự án')}`, '', '| Từ tầng | Tới tầng | Số cạnh | Trạng thái |', '| --- | --- | ---: | --- |')
  for (const flow of data.actual_flows) {
    lines.push(
      `| ${flow.from_label ?? flow.from_layer} | ${flow.to_label ?? flow.to_layer} | ${flow.edge_count} | ${flow.is_violation ? 'VI PHẠM' : 'Hợp lệ'} |`
    )
  }
  if (data.violations.length > 0) {
    lines.push('', `## ${tr('Chi tiết vi phạm chiều phụ thuộc')}`, '')
    for (const v of data.violations) {
      lines.push(
        `- **${v.from_label ?? v.from_layer} → ${v.to_label ?? v.to_layer}**: \`${v.source_file}:${v.source_line}\`${v.target_file ? ` → \`${v.target_file}\`` : ''}${v.reason ? ` — ${v.reason}` : ''}`
      )
    }
  }
  return `${lines.join('\n')}\n`
}

/** Sinh sơ đồ Mermaid so sánh mô hình chuẩn và luồng thực tế (đánh dấu đỏ cạnh vi phạm). */
export function buildPatternCompareMermaid(rawData: PatternCompareData): string {
  const data = normalizePatternCompare(rawData)
  const lines: string[] = ['flowchart LR']
  lines.push(`  subgraph Canonical["${escapeMmd(tr('Mô hình chuẩn'))}: ${escapeMmd(data.pattern_name)}"]`)
  for (const layer of [...data.canonical_layers].sort((a, b) => a.order - b.order)) {
    lines.push(`    can_${safeId(layer.id)}["${escapeMmd(layer.label)}"]`)
  }
  let canonicalEdgeCount = 0
  for (const layer of data.canonical_layers) {
    for (const target of layer.allowed_targets) {
      lines.push(`    can_${safeId(layer.id)} --> can_${safeId(target)}`)
      canonicalEdgeCount += 1
    }
  }
  lines.push('  end')

  lines.push(`  subgraph Actual["${escapeMmd(tr('Thực tế dự án'))}"]`)
  for (const layer of data.actual_layers) {
    lines.push(`    act_${safeId(layer.id)}["${escapeMmd(layer.label)} (${layer.files})"]`)
  }
  data.actual_flows.forEach((flow, idx) => {
    const arrow = flow.is_violation ? `-. "${flow.edge_count} (!)" .->` : `-->|"${flow.edge_count}"|`
    lines.push(`    act_${safeId(flow.from_layer)} ${arrow} act_${safeId(flow.to_layer)}`)
    if (flow.is_violation) {
      lines.push(`    linkStyle ${canonicalEdgeCount + idx} stroke:#ac2636,stroke-width:2px`)
    }
  })
  lines.push('  end')
  return `${lines.join('\n')}\n`
}

function triggerDownload(filename: string, content: string, mime: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

/**
 * Thẻ So sánh Mô hình Phát triển (M2):
 * Đặt cạnh nhau Mô hình chuẩn (tầng + chiều cho phép) và Thực tế dự án (tầng phát hiện + luồng + vi phạm có file:line).
 */
export function PatternCompareView({
  projectId,
  projectName,
  revision = 0,
  data: injectedData,
  loadPatternCompare,
  toggleViolationsSignal,
  onOpenCode,
  onOpenTab,
  onLayerSelect,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExport,
  onCrossLink,
  onReindex
}: PatternCompareViewProps) {
  useLocale()
  const [fetchedData, setFetchedData] = useState<PatternCompareData | null>(injectedData ?? null)
  const [loading, setLoading] = useState(injectedData === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(null)
  const [violationsOnly, setViolationsOnly] = useState(false)
  const prevToggleSigRef = useRef(toggleViolationsSignal)
  useEffect(() => {
    if (toggleViolationsSignal !== undefined && toggleViolationsSignal !== prevToggleSigRef.current) {
      prevToggleSigRef.current = toggleViolationsSignal
      setViolationsOnly((v) => !v)
    }
  }, [toggleViolationsSignal])
  const [pinned, setPinned] = useState(false)
  const [busyAction, setBusyAction] = useState<'export' | 'pin' | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)
  const [actionError, setActionError] = useState<Message | null>(null)
  const mountedRef = useRef(true)
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const prevProjectIdRef = useRef(projectId)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return
    prevProjectIdRef.current = projectId
    if (injectedData === undefined) setFetchedData(null)
    setSelectedLayerId(null)
    setViolationsOnly(false)
    setPinned(false)
    setNotice(null)
    setActionError(null)
  }, [projectId, injectedData])

  useEffect(() => {
    if (injectedData !== undefined) {
      setFetchedData(injectedData)
      setLoading(false)
      setError(null)
      return
    }
    void revision
    void reloadSeq
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as PatternCompareBridge | undefined) : undefined
    const loader = loadPatternCompare ?? bridge?.arch?.patternCompare
    if (!loader) {
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    void loader(projectId)
      .then((res) => {
        if (!alive) return
        setFetchedData(res)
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
  }, [projectId, revision, reloadSeq, injectedData, loadPatternCompare])

  const rawCompareData = injectedData !== undefined ? injectedData : fetchedData
  const compareData = useMemo(
    () => (rawCompareData ? normalizePatternCompare(rawCompareData) : null),
    [rawCompareData]
  )

  const canonicalSorted = useMemo(
    () => [...(compareData?.canonical_layers ?? [])].sort((a, b) => a.order - b.order),
    [compareData]
  )

  const canonicalLabelById = useMemo(() => {
    const map = new Map<string, string>()
    for (const c of canonicalSorted) {
      map.set(c.id, c.label)
      map.set(c.role, c.label)
      map.set(`layer:${c.role}`, c.label)
    }
    for (const a of compareData?.actual_layers ?? []) {
      if (!map.has(a.id)) map.set(a.id, a.label)
      if (!map.has(a.role)) map.set(a.role, a.label)
    }
    return map
  }, [canonicalSorted, compareData])

  const filteredFlows = useMemo(() => {
    if (!compareData) return []
    const selNorm = selectedLayerId ? normalizeLayerKey(selectedLayerId) : null
    return compareData.actual_flows.filter((flow) => {
      if (violationsOnly && !flow.is_violation) return false
      if (
        selNorm &&
        normalizeLayerKey(flow.from_layer) !== selNorm &&
        normalizeLayerKey(flow.to_layer) !== selNorm
      ) {
        return false
      }
      return true
    })
  }, [compareData, violationsOnly, selectedLayerId])

  const filteredViolations = useMemo(() => {
    if (!compareData) return []
    const selNorm = selectedLayerId ? normalizeLayerKey(selectedLayerId) : null
    return compareData.violations.filter((v) => {
      if (
        selNorm &&
        normalizeLayerKey(v.from_layer) !== selNorm &&
        normalizeLayerKey(v.to_layer) !== selNorm
      ) {
        return false
      }
      return true
    })
  }, [compareData, selectedLayerId])

  const summaryData: ViewSummaryData | undefined = useMemo(() => {
    if (!compareData) return undefined
    const violationFlows = compareData.actual_flows.filter((f) => f.is_violation).length
    const totalFlows = compareData.actual_flows.length
    const violationsCount = compareData.violations.length
    return {
      title: tr('So sánh mô hình: {name}', { name: compareData.pattern_name }),
      description:
        compareData.summary ||
        tr('Đối chiếu {canonical} tầng chuẩn với {actual} tầng thực tế ({violations} vi phạm chiều phụ thuộc).', {
          canonical: formatNumber(compareData.canonical_layers.length),
          actual: formatNumber(compareData.actual_layers.length),
          violations: formatNumber(violationsCount)
        }),
      confidence: patternConfidenceToView(compareData.confidence),
      metrics: [
        { id: 'pc_score', label: tr('Độ khớp'), value: `${Math.round(compareData.score * 100)}%`, tone: 'blue' },
        { id: 'pc_layers', label: tr('Tầng phát hiện'), value: `${compareData.actual_layers.length}/${compareData.canonical_layers.length}`, tone: 'teal' },
        { id: 'pc_flows', label: tr('Luồng tầng'), value: formatNumber(totalFlows), tone: 'neutral' },
        {
          id: 'pc_violations',
          label: tr('Vi phạm tầng'),
          value: formatNumber(Math.max(violationsCount, violationFlows)),
          tone: violationsCount > 0 || violationFlows > 0 ? 'danger' : 'green'
        }
      ]
    }
  }, [compareData])

  const evidenceItems: ViewEvidenceItem[] = useMemo(() => {
    if (!compareData) return []
    const items: ViewEvidenceItem[] = [...(compareData.evidence ?? [])]
    const seen = new Set(items.map((item) => `${item.file}:${item.line}`))
    for (const v of compareData.violations) {
      const key = `${v.source_file}:${v.source_line}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        id: `viol:${v.id}`,
        file: v.source_file,
        line: v.source_line,
        label: `${v.from_label ?? v.from_layer} → ${v.to_label ?? v.to_layer}`,
        snippet: v.reason ?? v.target_file,
        confidence: v.confidence ?? 'EXTRACTED'
      })
    }
    return items
  }, [compareData])

  const handleToggleLayer = useCallback(
    (layerId: string) => {
      setSelectedLayerId((prev) => {
        const next = prev === layerId ? null : layerId
        onLayerSelect?.(next)
        return next
      })
    },
    [onLayerSelect]
  )

  const handleExport = useCallback(
    async (format: ViewExportFormat) => {
      if (!rawCompareData || !compareData) return
      const targetProjectId = projectId
      setBusyAction('export')
      setNotice(null)
      setActionError(null)
      try {
        if (onExport) {
          await onExport(format, rawCompareData)
          if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
          setNotice(msg('Đã xuất báo cáo so sánh mô hình ({format}).', { format: format.toUpperCase() }))
          return
        }
        const safeName = (projectName || 'nexgraph-pattern').replace(/[^a-zA-Z0-9_-]+/g, '-')
        if (format === 'markdown') {
          triggerDownload(`${safeName}-pattern-compare.md`, buildPatternCompareMarkdown(rawCompareData), 'text/markdown;charset=utf-8')
          setNotice(msg('Đã xuất báo cáo so sánh mô hình Markdown (.md).'))
        } else if (format === 'mermaid') {
          triggerDownload(`${safeName}-pattern-compare.mmd`, buildPatternCompareMermaid(rawCompareData), 'text/plain;charset=utf-8')
          setNotice(msg('Đã xuất sơ đồ Mermaid (.mmd).'))
        }
      } catch (err: unknown) {
        if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
        setNotice(null)
        setActionError(errorMsg(err))
      } finally {
        if (mountedRef.current && projectIdRef.current === targetProjectId) setBusyAction(null)
      }
    },
    [compareData, onExport, projectId, projectName, rawCompareData]
  )

  const handlePin = useCallback(async () => {
    if (!compareData) return
    const targetProjectId = projectId
    setBusyAction('pin')
    setActionError(null)
    try {
      const payload: CreatePinnedReportInput = {
        view_id: 'pattern-compare',
        title: `${tr('Mô hình kiến trúc')}: ${compareData.pattern_name}`,
        kind: 'diagram',
        data: {
          pattern_id: compareData.pattern_id,
          score: compareData.score,
          violations_count: compareData.violations.length,
          mermaid: buildPatternCompareMermaid(rawCompareData ?? compareData)
        }
      }
      if (onPinReport) {
        await onPinReport(payload)
      } else {
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as PatternCompareBridge | undefined) : undefined
        await bridge?.report?.pin?.(targetProjectId, payload)
      }
      if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
      setPinned(true)
      setNotice(msg('Đã ghim so sánh mô hình vào Báo cáo.'))
    } catch (err: unknown) {
      if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
      setNotice(null)
      setActionError(errorMsg(err))
    } finally {
      if (mountedRef.current && projectIdRef.current === targetProjectId) setBusyAction(null)
    }
  }, [compareData, onPinReport, projectId, rawCompareData])

  const handleCrossLink = useCallback(
    (target: CrossLinkTarget, entity?: CrossLinkEntity) => {
      if (onCrossLink) onCrossLink(target, entity)
      else onOpenTab?.(target)
    },
    [onCrossLink, onOpenTab]
  )

  if (loading) {
    return (
      <ViewShell viewId="pattern-compare" title={tr('So sánh mô hình kiến trúc')}>
        <CanvasState kind="loading" message={tr('Đang đối chiếu mô hình chuẩn và luồng phụ thuộc thực tế…')} />
      </ViewShell>
    )
  }

  if (error) {
    return (
      <ViewShell viewId="pattern-compare" title={tr('So sánh mô hình kiến trúc')}>
        <CanvasState kind="error" message={msgText(error)} onRetry={() => setReloadSeq((n) => n + 1)} />
      </ViewShell>
    )
  }

  const isEmpty =
    !compareData ||
    (compareData.canonical_layers.length === 0 && compareData.actual_layers.length === 0)

  const toolbar = !isEmpty && (
    <div className="pc-toolbar">
      <button
        type="button"
        className="pc-toggle-btn"
        aria-pressed={violationsOnly}
        onClick={() => setViolationsOnly((v) => !v)}
      >
        {tr('Chỉ xem vi phạm')} ({compareData.violations.length})
      </button>
      {selectedLayerId && (
        <button
          type="button"
          className="pc-toggle-btn"
          onClick={() => {
            setSelectedLayerId(null)
            onLayerSelect?.(null)
          }}
        >
          {tr('Bỏ chọn tầng')} ({canonicalLabelById.get(selectedLayerId) ?? selectedLayerId})
        </button>
      )}
    </div>
  )

  return (
    <ViewShell
      viewId="pattern-compare"
      title={tr('So sánh mô hình kiến trúc')}
      summary={summaryData}
      toolbar={toolbar}
      filters={{ selectedLayerId: selectedLayerId ?? '', violationsOnly }}
      entityIds={compareData?.actual_layers.map((l) => l.id)}
      exportFormats={isEmpty ? undefined : COMPARE_EXPORT_FORMATS}
      onExport={isEmpty ? undefined : (fmt) => void handleExport(fmt)}
      onAskNex={isEmpty ? undefined : onAskNex}
      onAskDraw={isEmpty ? undefined : onAskDraw}
      onPinReport={isEmpty ? undefined : () => void handlePin()}
      pinned={pinned}
      busyAction={busyAction}
      crossLinkTargets={['graph', 'flows', 'changes', 'history']}
      onCrossLink={onCrossLink || onOpenTab ? handleCrossLink : undefined}
      evidence={evidenceItems}
      onOpenCode={onOpenCode}
      empty={isEmpty}
      emptyGuide={{
        title: tr('Chưa nhận diện được cấu trúc tầng để đối chiếu'),
        reason: tr('Dự án chưa có đủ tệp hoặc cạnh phụ thuộc giữa các mô-đun để đối chiếu với mô hình kiến trúc chuẩn.'),
        supportedItems: ['Clean / Hexagonal', 'Layered (N-Tier)', 'MVC / MVT', 'MVVM', 'Feature-based Modular'],
        supportedLabel: tr('Mô hình kiến trúc hỗ trợ'),
        actionLabel: onReindex ? tr('Quét lại dự án') : onOpenTab ? tr('Mở Graph') : undefined,
        onAction: onReindex ?? (onOpenTab ? () => onOpenTab('graph') : undefined)
      }}
    >
      {compareData && !isEmpty && (
        <div className="pc-root">
          {actionError && (
            <p className="pc-notice" role="alert" style={{ borderColor: 'var(--color-error-red)', color: 'var(--color-error-red)' }}>
              {msgText(actionError)}
            </p>
          )}
          {notice && (
            <p className="pc-notice" role="status">
              {msgText(notice)}
            </p>
          )}

          <div className="pc-compare-grid">
            {/* Cột trái: Mô hình chuẩn */}
            <section className="pc-column" aria-label={tr('Mô hình chuẩn')}>
              <header className="pc-col-head">
                <h3 className="pc-col-title">{tr('Mô hình chuẩn')}</h3>
                <span className="pc-pattern-pill">{compareData.pattern_name}</span>
              </header>

              <ol className="pc-layer-stack">
                {canonicalSorted.map((layer) => {
                  const color = layerColor(layer.role)
                  const active = selectedLayerId === layer.id || selectedLayerId === layer.role
                  return (
                    <li key={layer.id} className="pc-layer-item">
                      <button
                        type="button"
                        className={`pc-layer-card${active ? ' is-selected' : ''}`}
                        style={{ '--pc-layer-c': color } as React.CSSProperties}
                        onClick={() => handleToggleLayer(layer.id)}
                      >
                        <div className="pc-layer-head">
                          <span className="pc-layer-dot" aria-hidden="true" />
                          <strong className="pc-layer-name">{layer.label}</strong>
                          <span className="pc-role-tag">{layer.role}</span>
                        </div>
                        {layer.description && <p className="pc-layer-desc">{layer.description}</p>}
                        {layer.allowed_targets.length > 0 && (
                          <div className="pc-allowed-row">
                            <span className="pc-muted">{tr('Cho phép gọi')}:</span>
                            {layer.allowed_targets.map((target) => (
                              <span key={`${layer.id}:to:${target}`} className="pc-arrow-chip">
                                → {canonicalLabelById.get(target) ?? target}
                              </span>
                            ))}
                          </div>
                        )}
                      </button>
                    </li>
                  )
                })}
              </ol>
            </section>

            {/* Cột phải: Thực tế dự án */}
            <section className="pc-column" aria-label={tr('Thực tế dự án')}>
              <header className="pc-col-head">
                <h3 className="pc-col-title">{tr('Thực tế dự án')}</h3>
                <span className={compareData.violations.length > 0 ? 'pc-viol-pill' : 'pc-ok-pill'}>
                  {compareData.violations.length > 0
                    ? tr('{n} vi phạm', { n: formatNumber(compareData.violations.length) })
                    : tr('Tuân thủ tốt')}
                </span>
              </header>

              <div className="pc-actual-layers">
                {compareData.actual_layers.map((layer) => {
                  const color = layerColor(layer.role)
                  const active = selectedLayerId === layer.id || selectedLayerId === layer.role
                  return (
                    <button
                      key={layer.id}
                      type="button"
                      className={`pc-actual-chip${active ? ' is-selected' : ''}`}
                      style={{ '--pc-layer-c': color } as React.CSSProperties}
                      onClick={() => handleToggleLayer(layer.id)}
                    >
                      <span className="pc-layer-dot" aria-hidden="true" />
                      <span className="pc-actual-label">{layer.label}</span>
                      <span className="pc-actual-count">
                        {formatNumber(layer.files)} {tr('tệp')}
                      </span>
                    </button>
                  )
                })}
              </div>

              <div className="pc-subblock">
                <h4 className="pc-sub-title">{tr('Luồng phụ thuộc thực tế')}</h4>
                {filteredFlows.length === 0 ? (
                  <p className="pc-muted">{tr('Không có luồng phụ thuộc nào khớp bộ lọc.')}</p>
                ) : (
                  <ul className="pc-flow-list">
                    {filteredFlows.map((flow) => (
                      <li
                        key={`${flow.from_layer}->${flow.to_layer}`}
                        className={`pc-flow-row${flow.is_violation ? ' is-violation' : ' is-valid'}`}
                      >
                        <span className="pc-flow-path">
                          {flow.from_label ?? canonicalLabelById.get(flow.from_layer) ?? flow.from_layer}
                          <span className="pc-flow-arrow"> → </span>
                          {flow.to_label ?? canonicalLabelById.get(flow.to_layer) ?? flow.to_layer}
                        </span>
                        <span className="pc-flow-right">
                          <span className="pc-edge-count">{formatNumber(flow.edge_count)}</span>
                          <span className={flow.is_violation ? 'pc-badge-viol' : 'pc-badge-ok'}>
                            {flow.is_violation ? tr('Vi phạm') : tr('Hợp lệ')}
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="pc-subblock">
                <h4 className="pc-sub-title">
                  {tr('Bằng chứng vi phạm chiều phụ thuộc')} ({formatNumber(filteredViolations.length)})
                </h4>
                {filteredViolations.length === 0 ? (
                  <p className="pc-muted">{tr('Không ghi nhận vi phạm chiều phụ thuộc nào.')}</p>
                ) : (
                  <ul className="pc-viol-list">
                    {filteredViolations.map((v) => (
                      <li
                        key={v.id}
                        className={`pc-viol-card${v.severity === 'medium' || v.severity === 'low' ? ' is-amber' : ' is-red'}`}
                      >
                        <div className="pc-viol-head">
                          <span className="pc-viol-route">
                            {v.from_label ?? canonicalLabelById.get(v.from_layer) ?? v.from_layer}
                            {' → '}
                            {v.to_label ?? canonicalLabelById.get(v.to_layer) ?? v.to_layer}
                          </span>
                          {v.edge_type && <span className="pc-edge-type">{v.edge_type}</span>}
                        </div>
                        {v.reason && <p className="pc-viol-reason">{v.reason}</p>}
                        <div className="pc-viol-locs">
                          {v.source_file && (
                            <button
                              type="button"
                              className="pc-link-btn"
                              onClick={() => onOpenCode(v.source_file, v.source_line)}
                            >
                              {breakablePath(v.source_file)}:{v.source_line}
                            </button>
                          )}
                          {v.target_file && (
                            <>
                              <span className="pc-muted">→</span>
                              <button
                                type="button"
                                className="pc-link-btn"
                                onClick={() => onOpenCode(v.target_file, v.target_line ?? 1)}
                              >
                                {breakablePath(v.target_file)}
                                {v.target_line ? `:${v.target_line}` : ''}
                              </button>
                            </>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          </div>
        </div>
      )}
    </ViewShell>
  )
}
