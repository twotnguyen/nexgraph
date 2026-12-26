import { useEffect, useState, type ReactNode } from 'react'
import type { OverviewMetrics, ProjectOverviewData } from '@nexgraph/contracts/overview-api'
import type { CreatePinnedReportInput, ViewConfidence, ViewMetricItem } from '@nexgraph/contracts/view-shell'
import { tr } from '../../i18n/strings'
import { formatNumber } from '../lib/locale'
import { SummaryStrip, ViewActionBar, type ViewAskContext } from './ViewShell'
import './legacy-view-frame.css'

export type LegacyMetricKey = 'files' | 'loc' | 'functions' | 'routes' | 'tables' | 'tests' | 'health'

const METRIC_LABEL: Record<LegacyMetricKey, string> = {
  files: 'Tệp',
  loc: 'LOC',
  functions: 'Hàm',
  routes: 'Route',
  tables: 'Bảng DB',
  tests: 'Tests',
  health: 'Sức khoẻ'
}

type OverviewLoader = (projectId: string) => Promise<ProjectOverviewData>

/** Chỉ số dải tóm tắt lấy từ hồ sơ dự án (cùng nguồn với thẻ Tổng quan), định dạng theo vi-VN. */
export function legacyMetrics(metrics: OverviewMetrics | undefined, keys: readonly LegacyMetricKey[]): ViewMetricItem[] {
  if (!metrics) return []
  const out: ViewMetricItem[] = []
  for (const key of keys) {
    if (key === 'health') {
      if (typeof metrics.health_score === 'number') {
        out.push({
          id: key,
          label: tr(METRIC_LABEL[key]),
          value: `${metrics.health_score}/100${metrics.health_grade ? ` (${metrics.health_grade})` : ''}`
        })
      }
      continue
    }
    const value = metrics[key]
    if (typeof value === 'number') out.push({ id: key, label: tr(METRIC_LABEL[key]), value: formatNumber(value) })
  }
  return out
}

export interface LegacyViewFrameProps {
  viewId: string
  title: string
  summary: string
  projectId: string
  /** Mức tin cậy của dữ liệu trong thẻ (Chắc chắn: trích xuất trực tiếp; Suy luận: phân giải tĩnh/heuristic). */
  confidence: ViewConfidence
  metricKeys?: readonly LegacyMetricKey[]
  revision?: number
  loadOverview?: OverviewLoader
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => Promise<unknown>
  children: ReactNode
}

/**
 * Dải tóm tắt (tên · mô tả · chỉ số · nhãn tin cậy) và thanh hành động chuẩn (Hỏi Nex · Nhờ Nex vẽ · Ghim vào Báo cáo)
 * cho các thẻ canvas có từ trước, để mọi góc nhìn theo cùng nguyên tắc 3 lớp như các thẻ mới.
 */
export function LegacyViewFrame({
  viewId,
  title,
  summary,
  projectId,
  confidence,
  metricKeys = [],
  revision,
  loadOverview,
  onAskNex,
  onAskDraw,
  onPinReport,
  children
}: LegacyViewFrameProps) {
  const [pinned, setPinned] = useState(false)
  const [busy, setBusy] = useState<'pin' | null>(null)
  const [metrics, setMetrics] = useState<OverviewMetrics | undefined>(undefined)
  const hasActions = Boolean(onAskNex || onAskDraw || onPinReport)
  const metricKeyList = metricKeys.join(',')

  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` là tín hiệu nạp lại số liệu sau khi index lại.
  useEffect(() => {
    if (!metricKeyList) return
    const bridge = typeof window !== 'undefined'
      ? (window.nexgraph as unknown as { overview?: { get?: OverviewLoader } } | undefined)
      : undefined
    const loader = loadOverview ?? bridge?.overview?.get
    if (!loader) return
    let alive = true
    loader(projectId)
      .then((data) => { if (alive) setMetrics(data?.metrics) })
      .catch(() => { if (alive) setMetrics(undefined) })
    return () => { alive = false }
  }, [projectId, revision, loadOverview, metricKeyList])

  const items = legacyMetrics(metrics, metricKeys)
  const pin = onPinReport
    ? async () => {
        setBusy('pin')
        try {
          await onPinReport({
            view_id: viewId,
            title,
            kind: 'summary',
            data: { project_id: projectId, summary, metrics: Object.fromEntries(items.map((m) => [m.id, m.value])) }
          })
          setPinned(true)
        } finally {
          setBusy(null)
        }
      }
    : undefined

  return (
    <div className="legacy-view-frame" data-view-id={viewId}>
      <div className="legacy-view-frame-head">
        <SummaryStrip
          className="legacy-view-frame-summary"
          title={tr(title)}
          description={tr(summary)}
          metrics={items}
          confidence={confidence}
        />
        {hasActions && (
          <ViewActionBar
            className="legacy-view-frame-actions"
            viewId={viewId}
            title={tr(title)}
            summary={tr(summary)}
            onAskNex={onAskNex}
            onAskDraw={onAskDraw}
            onPinReport={pin}
            pinned={pinned}
            busyAction={busy}
          />
        )}
      </div>
      <div className="legacy-view-frame-body">{children}</div>
    </div>
  )
}
