import type {
  EvalBootstrapCi95,
  EvalDenominatorSummary,
  EvalQueryDelta,
  EvalSplitMetrics,
  EvalSplitName,
  EvalSummaryPayload
} from '@nexgraph/contracts/m5-extensions'
import { useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatDate, formatNumber, useLocale } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'

interface EvalStatsBridge {
  graph?: {
    stats?: (projectId: string, opts?: { sections?: string[] | string }) => Promise<unknown>
  }
}

export interface EvalMetricsSectionProps {
  projectId?: string
  revision?: number
  /** Dữ liệu đánh giá truyền trực tiếp cho unit test hoặc màn cha đã nạp sẵn. */
  summary?: EvalSummaryPayload | null
  /** Trạng thái đang tải khi màn cha tự nạp. */
  loading?: boolean
  /** Lỗi truyền từ màn cha (không nuốt lỗi IPC). */
  error?: Message | string | null
  /** Bộ nạp tuỳ chọn; mặc định gọi `window.nexgraph.graph.stats(projectId, { sections: ['eval'] })`. */
  loadSummary?: (projectId: string) => Promise<EvalSummaryPayload | null>
  onRetry?: () => void
  onOpenNode?: (id: string) => void
  onAsk?: (question: string) => void
  /** Khi nhúng trong `ReportView`, ẩn gọn nếu dự án chưa có dữ liệu eval (trừ khi có lỗi). */
  embedded?: boolean
}

type DeltaStatusFilter = 'all' | 'regressed' | 'error_timeout' | 'missing_label' | 'improved' | 'unchanged'
type SplitFilter = 'all' | EvalSplitName

interface AnnotatedDelta extends EvalQueryDelta {
  baseline: string
  candidate: string
  comparisonSplit: EvalSplitName
}

const EVAL_METRICS_CSS = `
.eval-metrics-root {
  container-type: inline-size;
  container-name: eval-metrics;
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  overflow-x: hidden;
  padding: 14px 16px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--panel);
  color: var(--color-text);
  word-break: normal;
  overflow-wrap: break-word;
}

.eval-metrics-root.is-compact {
  padding: 12px;
}

.eval-metrics-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px 12px;
  min-width: 0;
  max-width: 100%;
}

.eval-metrics-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1 1 260px;
  min-width: 0;
  max-width: 100%;
}

.eval-metrics-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.eval-metrics-title {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
  color: var(--color-text);
}

.eval-metrics-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  font-size: 11.5px;
  color: var(--color-muted);
  min-width: 0;
}

.eval-tuning-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 650;
  white-space: nowrap;
  border: 1px solid transparent;
}

.eval-tuning-badge.is-approved {
  background: var(--success-soft);
  color: var(--green);
  border-color: color-mix(in srgb, var(--green) 42%, var(--color-border));
}

.eval-tuning-badge.is-deferred {
  background: var(--amber-soft);
  color: var(--amber);
  border-color: color-mix(in srgb, var(--amber) 45%, var(--color-border));
}

.eval-deferral-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px 12px;
  padding: 9px 12px;
  border: 1px solid color-mix(in srgb, var(--amber) 45%, var(--color-border));
  border-radius: 8px;
  background: var(--amber-soft);
  color: var(--amber);
  font-size: 12px;
  line-height: 1.45;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.eval-error-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  border-radius: 8px;
  background: var(--error-soft);
  color: var(--color-error-red);
  font-size: 12px;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.eval-empty-box {
  padding: 12px;
  border: 1px dashed var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  font-size: 12px;
  line-height: 1.45;
  color: var(--color-muted);
  min-width: 0;
}

.eval-controls-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
}

.eval-method-pills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.eval-pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  padding: 3px 10px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  max-width: 100%;
}

.eval-pill-btn[aria-pressed='true'] {
  border-color: var(--blue);
  background: var(--accent-soft);
  color: var(--blue);
  font-weight: 650;
}

.eval-pill-btn:focus-visible,
.eval-btn:focus-visible,
.eval-input:focus-visible,
.eval-select:focus-visible {
  outline: 2px solid var(--focus-ring, var(--blue));
  outline-offset: 1px;
}

.eval-splits-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  min-width: 0;
  max-width: 100%;
}

.eval-metrics-root.is-compact .eval-splits-grid {
  grid-template-columns: minmax(0, 1fr);
}

@container eval-metrics (max-width: 720px) {
  .eval-splits-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.eval-split-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.eval-split-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.eval-split-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 650;
  border: 1px solid var(--color-border);
}

.eval-split-badge.is-dev {
  background: var(--accent-soft);
  color: var(--blue);
  border-color: color-mix(in srgb, var(--blue) 40%, var(--color-border));
}

.eval-split-badge.is-holdout {
  background: color-mix(in srgb, var(--violet) 16%, var(--color-surface));
  color: var(--violet);
  border-color: color-mix(in srgb, var(--violet) 40%, var(--color-border));
}

.eval-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(132px, 1fr));
  gap: 8px;
  min-width: 0;
}

.eval-kpi-tile {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--panel);
  min-width: 0;
}

.eval-kpi-label {
  font-size: 11px;
  color: var(--color-muted);
  font-weight: 600;
}

.eval-kpi-val {
  font-family: var(--font-mono);
  font-size: 16px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--color-text);
}

.eval-kpi-ci {
  font-family: var(--font-mono);
  font-size: 10.5px;
  line-height: 1.35;
  color: var(--color-muted);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.eval-denom-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--panel);
  min-width: 0;
}

.eval-denom-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(105px, 1fr));
  gap: 6px 10px;
  font-size: 11.5px;
  min-width: 0;
}

.eval-denom-item {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.eval-delta-wrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.eval-table-scroll {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow-x: auto;
  box-sizing: border-box;
}

.eval-delta-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  min-width: 0;
}

.eval-delta-table th,
.eval-delta-table td {
  text-align: left;
  padding: 7px 8px;
  border-bottom: 1px solid var(--color-border);
  vertical-align: top;
}

.eval-delta-table th {
  font-size: 11px;
  font-weight: 650;
  color: var(--color-muted);
  white-space: nowrap;
}

.eval-status-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 650;
  white-space: nowrap;
}

.eval-status-pill.is-regressed,
.eval-status-pill.is-error,
.eval-status-pill.is-timeout {
  background: var(--error-soft);
  color: var(--color-error-red);
}

.eval-status-pill.is-improved {
  background: var(--success-soft);
  color: var(--green);
}

.eval-status-pill.is-missing_label {
  background: var(--amber-soft);
  color: var(--amber);
}

.eval-status-pill.is-unchanged {
  background: var(--panel);
  color: var(--color-muted);
}

.eval-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  padding: 3px 9px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
}

.eval-input,
.eval-select {
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 12px;
  min-width: 0;
  max-width: 100%;
}
`

function toMessage(err: Message | string | null | undefined): Message | null {
  if (!err) return null
  if (typeof err === 'string') return msg(err)
  return err
}

function formatScore(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return value.toFixed(3)
}

function formatInteger(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return formatNumber(value)
}

function formatRank(rank: number | null | undefined): string {
  if (typeof rank !== 'number' || !Number.isFinite(rank)) return '—'
  return `#${formatNumber(rank)}`
}

function formatRankDelta(delta: number | null | undefined): string {
  if (typeof delta !== 'number' || !Number.isFinite(delta)) return '—'
  if (delta > 0) return `+${formatNumber(delta)}`
  return formatNumber(delta)
}

function formatEvalDate(ts: number | null | undefined): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
  const ms = ts < 1_000_000_000_000 ? ts * 1000 : ts
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  return formatDate(d, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function stripDeferralPrefix(reason: string): string {
  return reason.replace(/^\s*Hoãn có điều kiện\s*[:：\-–]?\s*/i, '').trim()
}

function lookupMetricValue(record: Record<string, number | null> | undefined, k: number): number | null | undefined {
  if (!record) return undefined
  const candidates = [String(k), `@${k}`, `recall@${k}`, `recall_at_${k}`, `ndcg@${k}`, `ndcg_at_${k}`]
  for (const key of candidates) {
    if (key in record) return record[key]
  }
  return undefined
}

function findBootstrapCi(
  ciMap: Record<string, EvalBootstrapCi95 | null> | undefined,
  candidates: readonly string[]
): EvalBootstrapCi95 | null | undefined {
  if (!ciMap) return undefined
  for (const key of candidates) {
    if (key in ciMap) return ciMap[key]
  }
  const lowerEntries = Object.entries(ciMap).map(([k, v]) => [k.toLowerCase(), v] as const)
  for (const candidate of candidates) {
    const target = candidate.toLowerCase()
    const match = lowerEntries.find(([k]) => k === target)
    if (match) return match[1]
  }
  return undefined
}

function formatCiText(ci: EvalBootstrapCi95 | null | undefined): string {
  if (!ci || typeof ci.n !== 'number' || ci.n <= 0 || !Number.isFinite(ci.low) || !Number.isFinite(ci.high)) {
    if (ci && ci.n === 0) return tr('CI 95%: — (n = 0)')
    return tr('CI 95%: — (chưa đủ cặp)')
  }
  const base = tr('CI 95%: [{low}, {high}] (n = {n})', {
    low: ci.low.toFixed(3),
    high: ci.high.toFixed(3),
    n: formatNumber(ci.n)
  })
  const pPart =
    typeof ci.p_value === 'number' && Number.isFinite(ci.p_value) ? ` · p=${ci.p_value.toFixed(4)}` : ''
  const seedPart = typeof ci.seed === 'number' ? ` · seed ${ci.seed}` : ''
  return `${base}${pPart}${seedPart}`
}

function splitLabel(split: EvalSplitName): string {
  return split === 'dev' ? tr('Tập chỉnh (dev)') : tr('Tập giữ riêng (holdout)')
}

function deltaStatusLabel(status: EvalQueryDelta['status']): string {
  switch (status) {
    case 'regressed':
      return tr('Tụt hạng')
    case 'improved':
      return tr('Cải thiện')
    case 'unchanged':
      return tr('Giữ nguyên')
    case 'missing_label':
      return tr('Thiếu nhãn')
    case 'error':
      return tr('Lỗi')
    case 'timeout':
      return tr('Quá giờ')
  }
}

async function defaultEvalLoader(projectId: string): Promise<EvalSummaryPayload | null> {
  const bridge =
    typeof window !== 'undefined' ? (window.nexgraph as unknown as EvalStatsBridge | undefined) : undefined
  const statsFn = bridge?.graph?.stats
  if (typeof statsFn !== 'function') return null
  const res = await statsFn(projectId, { sections: ['eval'] })
  if (res && typeof res === 'object' && 'eval' in res) {
    return ((res as { eval?: EvalSummaryPayload | null }).eval ?? null) as EvalSummaryPayload | null
  }
  return null
}

/**
 * Mục Phòng đo đánh giá truy hồi offline (`G040` / `D08`):
 * - So sánh `dev` vs `holdout` theo phương án
 * - Hiển thị `MRR`, `Recall@5` / `NDCG@k` kèm Paired Bootstrap 95% CI và `denominators`
 * - Huy hiệu trạng thái tuning (`Đang bật` vs `Hoãn có điều kiện` + `deferral_reason`)
 * - Bảng query delta cho ca tụt hạng / thiếu nhãn / lỗi / timeout
 * - Không bịa số `0` khi thiếu dữ liệu; không nuốt lỗi IPC (`role="alert"`).
 */
export function EvalMetricsSection({
  projectId,
  revision = 0,
  summary: injectedSummary,
  loading: injectedLoading,
  error: injectedError,
  loadSummary,
  onRetry,
  onOpenNode,
  onAsk,
  embedded = false
}: EvalMetricsSectionProps) {
  useLocale()
  const rootRef = useRef<HTMLElement>(null)
  const [compact, setCompact] = useState(false)
  const [fetchedSummary, setFetchedSummary] = useState<EvalSummaryPayload | null>(null)
  const [fetchLoading, setFetchLoading] = useState(injectedSummary === undefined && Boolean(projectId))
  const [fetchError, setFetchError] = useState<Message | null>(null)
  const [internalRetry, setInternalRetry] = useState(0)

  const [selectedMethod, setSelectedMethod] = useState<string>('')
  const [splitFilter, setSplitFilter] = useState<SplitFilter>('all')
  const [statusFilter, setStatusFilter] = useState<DeltaStatusFilter>('all')
  const [queryText, setQueryText] = useState('')

  useEffect(() => {
    void projectId
    void revision
    setInternalRetry(0)
    setSelectedMethod('')
    setSplitFilter('all')
    setStatusFilter('all')
    setQueryText('')
  }, [projectId, revision])

  useEffect(() => {
    const el = rootRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const obs = new ResizeObserver(([entry]) => {
      setCompact(entry.contentRect.width < 720)
    })
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  useEffect(() => {
    if (injectedSummary !== undefined) {
      setFetchLoading(false)
      setFetchError(null)
      return
    }
    if (!projectId) {
      setFetchedSummary(null)
      setFetchLoading(false)
      setFetchError(null)
      return
    }
    void revision
    void internalRetry
    let alive = true
    setFetchLoading(true)
    setFetchError(null)
    const loader = loadSummary ?? defaultEvalLoader
    void loader(projectId)
      .then((data) => {
        if (!alive) return
        setFetchedSummary(data)
        setFetchLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setFetchedSummary(null)
        setFetchError(errorMsg(err))
        setFetchLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, revision, internalRetry, injectedSummary, loadSummary])

  const summary = injectedSummary !== undefined ? injectedSummary : fetchedSummary
  const loading = injectedLoading ?? (injectedSummary === undefined ? fetchLoading : false)
  const error = toMessage(injectedError) ?? (injectedSummary === undefined ? fetchError : null)

  const methods = useMemo(() => {
    if (!summary || !Array.isArray(summary.splits)) return []
    const seen = new Set<string>()
    for (const s of summary.splits) {
      if (s?.method) seen.add(s.method)
    }
    return [...seen]
  }, [summary])

  const activeMethod = useMemo(() => {
    if (methods.length === 0) return ''
    if (selectedMethod && methods.includes(selectedMethod)) return selectedMethod
    return methods[0]
  }, [methods, selectedMethod])

  const activeSplits = useMemo(() => {
    if (!summary || !Array.isArray(summary.splits)) {
      return { dev: null as EvalSplitMetrics | null, holdout: null as EvalSplitMetrics | null }
    }
    const forMethod = activeMethod
      ? summary.splits.filter((s) => s?.method === activeMethod)
      : summary.splits
    return {
      dev: forMethod.find((s) => s?.split === 'dev') ?? null,
      holdout: forMethod.find((s) => s?.split === 'holdout') ?? null
    }
  }, [summary, activeMethod])

  const primaryK = useMemo(() => {
    if (!summary || !Array.isArray(summary.k_values) || summary.k_values.length === 0) return 5
    return summary.k_values.includes(5) ? 5 : summary.k_values[0]
  }, [summary])

  const allDeltas = useMemo<AnnotatedDelta[]>(() => {
    if (!summary || !Array.isArray(summary.comparisons)) return []
    const out: AnnotatedDelta[] = []
    for (const cmp of summary.comparisons) {
      if (!cmp || !Array.isArray(cmp.regressed_queries)) continue
      for (const q of cmp.regressed_queries) {
        out.push({
          ...q,
          baseline: cmp.baseline,
          candidate: cmp.candidate,
          comparisonSplit: cmp.split
        })
      }
    }
    return out
  }, [summary])

  const filteredDeltas = useMemo(() => {
    const q = queryText.trim().toLowerCase()
    return allDeltas.filter((item) => {
      if (activeMethod && item.candidate !== activeMethod && item.baseline !== activeMethod) {
        // Khi có nhiều phương án, ưu tiên lọc theo phương án đang xem nếu comparison khớp tên
        const matchesAnyMethod = methods.includes(item.candidate) || methods.includes(item.baseline)
        if (matchesAnyMethod && item.candidate !== activeMethod) return false
      }
      if (splitFilter !== 'all' && item.split !== splitFilter) return false
      if (statusFilter === 'error_timeout') {
        if (item.status !== 'error' && item.status !== 'timeout') return false
      } else if (statusFilter !== 'all' && item.status !== statusFilter) {
        return false
      }
      if (!q) return true
      return (
        item.query_id.toLowerCase().includes(q) ||
        item.question.toLowerCase().includes(q) ||
        (item.error_detail ?? '').toLowerCase().includes(q) ||
        (item.top_hit_ids ?? []).some((id) => id.toLowerCase().includes(q))
      )
    })
  }, [allDeltas, activeMethod, methods, splitFilter, statusFilter, queryText])

  const handleRetry = () => {
    if (onRetry) onRetry()
    else setInternalRetry((n) => n + 1)
  }

  if (error) {
    return (
      <section
        ref={rootRef}
        className={`eval-metrics-root${compact ? ' is-compact' : ''}`}
        data-embedded={embedded || undefined}
        aria-label={tr('Phòng đo đánh giá truy hồi')}
      >
        <style>{EVAL_METRICS_CSS}</style>
        <div className="eval-error-banner">
          <p role="alert" style={{ margin: 0, fontWeight: 600 }}>
            {tr('Không tải được kết quả đánh giá truy hồi: {err}', { err: msgText(error) })}
          </p>
          <button type="button" className="eval-btn" onClick={handleRetry}>
            {tr('Thử lại')}
          </button>
        </div>
      </section>
    )
  }

  if (loading) {
    return (
      <section
        ref={rootRef}
        className={`eval-metrics-root${compact ? ' is-compact' : ''}`}
        data-embedded={embedded || undefined}
        aria-label={tr('Phòng đo đánh giá truy hồi')}
      >
        <style>{EVAL_METRICS_CSS}</style>
        <p className="muted small" style={{ margin: 0 }} role="status">
          {tr('Đang tải số liệu đánh giá truy hồi (dev vs holdout)…')}
        </p>
      </section>
    )
  }

  if (!summary) {
    return (
      <section
        ref={rootRef}
        className={`eval-metrics-root${compact ? ' is-compact' : ''}`}
        data-embedded={embedded || undefined}
        aria-label={tr('Phòng đo đánh giá truy hồi')}
      >
        <style>{EVAL_METRICS_CSS}</style>
        <div className="eval-metrics-head">
          <div className="eval-metrics-title-wrap">
            <h3 className="eval-metrics-title">{tr('Đo hồi quy truy hồi (D08)')}</h3>
          </div>
          <button type="button" className="eval-btn" onClick={handleRetry}>
            {tr('Kiểm tra lại')}
          </button>
        </div>
        <div className="eval-empty-box">
          <p style={{ margin: '0 0 6px' }}>
            {tr('Chưa có báo cáo đánh giá truy hồi offline (dev/holdout) cho dự án này. Hãy chạy bộ đo offline trước khi xét bật tuning mới.')}
          </p>
          <p className="muted small" style={{ margin: 0 }}>
            {tr('Phòng đo so sánh MRR, Recall@5, NDCG@k và khoảng tin cậy Bootstrap 95% giữa tập dev và holdout khi có tệp kết quả eval trong kho dữ liệu dự án.')}
          </p>
        </div>
      </section>
    )
  }

  const rawDeferral = summary.deferral_reason ? stripDeferralPrefix(summary.deferral_reason) : ''
  const deferralText =
    rawDeferral ||
    tr('Tuning mới chưa vượt ngưỡng thống kê trên tập giữ riêng (holdout); giữ nguyên cấu hình mặc định.')
  const formattedDate = formatEvalDate(summary.created_at)
  const isNotRun = (summary as EvalSummaryPayload & { status?: string }).status === 'not_run'

  const renderHeaderAndDeferral = () => (
    <>
      <header className="eval-metrics-head">
        <div className="eval-metrics-title-wrap">
          <div className="eval-metrics-title-row">
            <h3 className="eval-metrics-title">{tr('Đo hồi quy truy hồi (D08)')}</h3>
            <span
              className={`eval-tuning-badge ${summary.tuning_approved ? 'is-approved' : 'is-deferred'}`}
              data-tuning-status={summary.tuning_approved ? 'approved' : 'deferred'}
            >
              {summary.tuning_approved ? tr('Đang bật') : tr('Hoãn có điều kiện')}
            </span>
          </div>
          <div className="eval-metrics-meta">
            <span className="mono">{`v${summary.version}`}</span>
            {summary.revision && (
              <span className="mono" title={summary.revision}>
                {tr('rev {rev}', { rev: summary.revision.slice(0, 10) })}
              </span>
            )}
            {summary.model_version && (
              <span className="mono">{tr('model: {m}', { m: summary.model_version })}</span>
            )}
            {formattedDate && <span>{formattedDate}</span>}
          </div>
        </div>
      </header>

      {!summary.tuning_approved && (
        <div className="eval-deferral-banner" role="status">
          <div>
            <strong>{tr('Hoãn có điều kiện')}: </strong>
            <span>{deferralText}</span>
          </div>
        </div>
      )}
    </>
  )

  if (isNotRun) {
    return (
      <section
        ref={rootRef}
        className={`eval-metrics-root${compact ? ' is-compact' : ''}`}
        data-embedded={embedded || undefined}
        aria-label={tr('Phòng đo đánh giá truy hồi')}
      >
        <style>{EVAL_METRICS_CSS}</style>
        {renderHeaderAndDeferral()}
        <div className="eval-empty-box" role="status">
          <strong style={{ display: 'block', marginBottom: 4, color: 'var(--color-text)' }}>
            {tr('Chưa có lượt chạy đánh giá nào')}
          </strong>
          <span>
            {tr('Chạy đánh giá offline (dev/holdout) để xem điểm MRR, Recall@5, Paired Bootstrap 95% CI và chênh lệch từng truy vấn.')}
          </span>
        </div>
      </section>
    )
  }

  const extraKList = Array.isArray(summary.k_values) ? summary.k_values.filter((k) => k !== primaryK) : []

  const renderSplitCard = (splitName: EvalSplitName, splitData: EvalSplitMetrics | null) => {
    const recallPrimary = splitData ? lookupMetricValue(splitData.recall_at_k, primaryK) : undefined
    const ndcgPrimary = splitData ? lookupMetricValue(splitData.ndcg_at_k, primaryK) : undefined
    const mrrCi = splitData ? findBootstrapCi(splitData.bootstrap_ci_95, ['mrr', 'file_mrr']) : undefined
    const recallCi = splitData
      ? findBootstrapCi(splitData.bootstrap_ci_95, [
          `recall@${primaryK}`,
          `recall_at_${primaryK}`,
          `recall_${primaryK}`,
          String(primaryK),
          'file_recall'
        ])
      : undefined
    const ndcgCi = splitData
      ? findBootstrapCi(splitData.bootstrap_ci_95, [
          `ndcg@${primaryK}`,
          `ndcg_at_${primaryK}`,
          `ndcg_${primaryK}`,
          'file_ndcg'
        ])
      : undefined

    const extraKs = extraKList
    const denoms = (splitData?.denominators ?? null) as Partial<EvalDenominatorSummary> | null

    return (
      <article
        key={splitName}
        className="eval-split-card"
        aria-label={splitLabel(splitName)}
        data-split={splitName}
      >
        <div className="eval-split-head">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span className={`eval-split-badge is-${splitName}`}>{splitLabel(splitName)}</span>
            {splitData && (
              <strong className="mono" style={{ fontSize: 12 }}>
                {splitData.method}
              </strong>
            )}
          </div>
          {splitData?.baseline_method && (
            <span className="muted small">
              {tr('Đối chứng: {base}', { base: splitData.baseline_method })}
            </span>
          )}
        </div>

        {!splitData ? (
          <div className="eval-empty-box">
            {tr('Chưa có số liệu cho {split}. Không nội suy hoặc điền 0 thay thế.', {
              split: splitLabel(splitName)
            })}
          </div>
        ) : (
          <>
            <div className="eval-kpi-grid">
              <div className="eval-kpi-tile">
                <span className="eval-kpi-label">MRR</span>
                <strong className="eval-kpi-val">{formatScore(splitData.mrr)}</strong>
                <span className="eval-kpi-ci">{formatCiText(mrrCi)}</span>
              </div>

              <div className="eval-kpi-tile">
                <span className="eval-kpi-label">{`Recall@${primaryK}`}</span>
                <strong className="eval-kpi-val">{formatScore(recallPrimary)}</strong>
                <span className="eval-kpi-ci">{formatCiText(recallCi)}</span>
              </div>

              <div className="eval-kpi-tile">
                <span className="eval-kpi-label">{`NDCG@${primaryK}`}</span>
                <strong className="eval-kpi-val">{formatScore(ndcgPrimary)}</strong>
                <span className="eval-kpi-ci">{formatCiText(ndcgCi)}</span>
              </div>

              {extraKs.map((k) => {
                const rVal = lookupMetricValue(splitData.recall_at_k, k)
                const nVal = lookupMetricValue(splitData.ndcg_at_k, k)
                return (
                  <div key={`k:${splitName}:${k}`} className="eval-kpi-tile">
                    <span className="eval-kpi-label">{`R@${k} / NDCG@${k}`}</span>
                    <strong className="eval-kpi-val">
                      {`${formatScore(rVal)} / ${formatScore(nVal)}`}
                    </strong>
                  </div>
                )
              })}

              {(splitData.avg_latency_ms !== undefined || splitData.total_tokens !== undefined) && (
                <div className="eval-kpi-tile">
                  <span className="eval-kpi-label">{tr('Độ trễ TB / Token')}</span>
                  <strong className="eval-kpi-val" style={{ fontSize: 13.5 }}>
                    {splitData.avg_latency_ms != null
                      ? `${formatNumber(Math.round(splitData.avg_latency_ms))} ms`
                      : '—'}
                    {' · '}
                    {splitData.total_tokens != null ? formatNumber(splitData.total_tokens) : '—'}
                  </strong>
                </div>
              )}
            </div>

            <div className="eval-denom-box" aria-label={tr('Mẫu số đánh giá {split}', { split: splitName })}>
              <strong style={{ fontSize: 11.5 }}>{tr('Mẫu số (Denominators)')}</strong>
              {!denoms ? (
                <p className="muted small" style={{ margin: 0 }}>
                  {tr('Thiếu dữ liệu mẫu số cho {split}. Không hiển thị số 0 giả.', { split: splitLabel(splitName) })}
                </p>
              ) : (
                <div className="eval-denom-grid">
                  <div className="eval-denom-item">
                    <span className="muted">{tr('Tổng câu')}</span>
                    <strong className="mono tabular-num">{formatInteger(denoms.total_queries)}</strong>
                  </div>
                  <div className="eval-denom-item">
                    <span className="muted">{tr('Có nhãn')}</span>
                    <strong className="mono tabular-num">{formatInteger(denoms.labeled_queries)}</strong>
                  </div>
                  <div className="eval-denom-item">
                    <span className="muted">{tr('Cặp so')}</span>
                    <strong className="mono tabular-num">{formatInteger(denoms.paired_queries)}</strong>
                  </div>
                  <div className="eval-denom-item">
                    <span className="muted">{tr('Thiếu nhãn')}</span>
                    <strong className="mono tabular-num">{formatInteger(denoms.excluded_missing_label)}</strong>
                  </div>
                  <div className="eval-denom-item">
                    <span className="muted">{tr('Lỗi')}</span>
                    <strong className="mono tabular-num">{formatInteger(denoms.error_queries)}</strong>
                  </div>
                  <div className="eval-denom-item">
                    <span className="muted">{tr('Quá giờ')}</span>
                    <strong className="mono tabular-num">{formatInteger(denoms.timeout_queries)}</strong>
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </article>
    )
  }

  return (
    <section
      ref={rootRef}
      className={`eval-metrics-root${compact ? ' is-compact' : ''}`}
      aria-label={tr('Phòng đo đánh giá truy hồi')}
    >
      <style>{EVAL_METRICS_CSS}</style>

      {renderHeaderAndDeferral()}

      {methods.length > 1 && (
        <div className="eval-controls-row">
          <div className="eval-method-pills" role="group" aria-label={tr('Chọn phương án đánh giá')}>
            {methods.map((methodName) => (
              <button
                key={methodName}
                type="button"
                className="eval-pill-btn mono"
                aria-pressed={activeMethod === methodName}
                onClick={() => setSelectedMethod(methodName)}
              >
                {methodName}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="eval-splits-grid">
        {renderSplitCard('dev', activeSplits.dev)}
        {renderSplitCard('holdout', activeSplits.holdout)}
      </div>

      <div className="eval-delta-wrap" role="region" aria-label={tr('Bảng chênh lệch từng truy vấn')}>
        <div className="eval-controls-row">
          <strong style={{ fontSize: 12.5 }}>
            {tr('Chênh lệch từng câu hỏi (Query Delta) ({n})', { n: formatNumber(filteredDeltas.length) })}
          </strong>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0, maxWidth: '100%' }}>
            <select
              aria-label={tr('Lọc theo tập dữ liệu')}
              className="eval-select"
              value={splitFilter}
              onChange={(e) => setSplitFilter(e.target.value as SplitFilter)}
            >
              <option value="all">{tr('Tất cả tập (dev + holdout)')}</option>
              <option value="dev">{tr('Chỉ tập chỉnh (dev)')}</option>
              <option value="holdout">{tr('Chỉ tập giữ riêng (holdout)')}</option>
            </select>
            <select
              aria-label={tr('Lọc theo trạng thái câu hỏi')}
              className="eval-select"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as DeltaStatusFilter)}
            >
              <option value="all">{tr('Mọi trạng thái')}</option>
              <option value="regressed">{tr('Tụt hạng')}</option>
              <option value="error_timeout">{tr('Lỗi / Quá giờ')}</option>
              <option value="missing_label">{tr('Thiếu nhãn')}</option>
              <option value="improved">{tr('Cải thiện')}</option>
              <option value="unchanged">{tr('Giữ nguyên')}</option>
            </select>
            <input
              type="search"
              aria-label={tr('Tìm câu hỏi đánh giá')}
              placeholder={tr('Tìm mã câu, nội dung, lỗi…')}
              className="eval-input"
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              style={{ flex: '1 1 150px' }}
            />
          </div>
        </div>

        {filteredDeltas.length === 0 ? (
          <div className="eval-empty-box">
            {allDeltas.length === 0
              ? tr('Không có ca tụt hạng hay biến động thứ hạng nào trong lần đo này.')
              : tr('Không có câu hỏi nào khớp bộ lọc hiện tại.')}
          </div>
        ) : (
          <div className="eval-table-scroll">
            <table className="eval-delta-table">
              <thead>
                <tr>
                  <th>{tr('Câu hỏi')}</th>
                  <th>{tr('Tập')}</th>
                  <th>{tr('Hạng (cũ → mới)')}</th>
                  <th>{tr('Chênh lệch')}</th>
                  <th>{tr('Trạng thái')}</th>
                  {onAsk && <th>{tr('Phân tích')}</th>}
                </tr>
              </thead>
              <tbody>
                {filteredDeltas.map((row) => (
                  <tr key={`${row.comparisonSplit}:${row.baseline}:${row.candidate}:${row.query_id}`}>
                    <td style={{ minWidth: compact ? 150 : 210 }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                          <span className="mono muted small">{row.query_id}</span>
                          <span className="muted small">{`${row.baseline} → ${row.candidate}`}</span>
                        </div>
                        <span>{row.question}</span>
                        {row.error_detail && (
                          <span className="small" style={{ color: 'var(--color-error-red)' }}>
                            {row.error_detail}
                          </span>
                        )}
                        {row.top_hit_ids && row.top_hit_ids.length > 0 && (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                            {row.top_hit_ids.slice(0, 4).map((hitId) =>
                              onOpenNode ? (
                                <button
                                  key={`${row.query_id}:hit:${hitId}`}
                                  type="button"
                                  className="link mono small"
                                  onClick={() => onOpenNode(hitId)}
                                >
                                  {hitId}
                                </button>
                              ) : (
                                <span key={`${row.query_id}:hit:${hitId}`} className="mono muted small">
                                  {hitId}
                                </span>
                              )
                            )}
                          </div>
                        )}
                      </div>
                    </td>
                    <td className="mono">{row.split}</td>
                    <td className="mono tabular-num" style={{ whiteSpace: 'nowrap' }}>
                      {`${formatRank(row.baseline_rank)} → ${formatRank(row.candidate_rank)}`}
                    </td>
                    <td className="mono tabular-num" style={{ whiteSpace: 'nowrap' }}>
                      {formatRankDelta(row.rank_delta)}
                    </td>
                    <td>
                      <span className={`eval-status-pill is-${row.status}`}>
                        {deltaStatusLabel(row.status)}
                      </span>
                    </td>
                    {onAsk && (
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <button
                          type="button"
                          className="link small"
                          onClick={() =>
                            onAsk(
                              tr(
                                'Giải thích vì sao câu "{qid}" ({split}) thay đổi thứ hạng ({base} → {cand}, trạng thái {status}).',
                                {
                                  qid: row.query_id,
                                  split: row.split,
                                  base: formatRank(row.baseline_rank),
                                  cand: formatRank(row.candidate_rank),
                                  status: deltaStatusLabel(row.status)
                                }
                              )
                            )
                          }
                        >
                          {tr('Hỏi Nex')}
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  )
}
