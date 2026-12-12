import type { CSSProperties } from 'react'
import type { AdvisorHealth } from '@nexgraph/contracts/advisor-types'
import { tr } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'

interface HealthScoreBarProps {
  health: AdvisorHealth
}

function scoreTone(score: number): 'good' | 'warn' | 'risk' {
  if (score >= 80) return 'good'
  if (score >= 55) return 'warn'
  return 'risk'
}

function scoreStatusLabel(score: number): string {
  if (score >= 80) return tr('Khỏe mạnh')
  if (score >= 55) return tr('Cần cải thiện')
  return tr('Cần ưu tiên nâng cấp')
}

export function HealthScoreBar({ health }: HealthScoreBarProps) {
  const overallTone = scoreTone(health.overall_score)
  const radius = 34
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference * (1 - Math.max(0, Math.min(100, health.overall_score)) / 100)

  const axes: { key: string; label: string; score: number | null }[] = [
    { key: 'architecture', label: tr('Kiến trúc'), score: health.axes.architecture },
    { key: 'modularity', label: tr('Mô-đun hóa'), score: health.axes.modularity },
    { key: 'database', label: tr('Cơ sở dữ liệu'), score: health.axes.database },
    { key: 'testing', label: tr('Kiểm thử'), score: health.axes.testing }
  ]

  const metrics: { key: string; label: string; value: number; alert: boolean }[] = [
    { key: 'god_nodes', label: tr('God Nodes'), value: health.metrics.god_nodes, alert: health.metrics.god_nodes > 0 },
    { key: 'cycles', label: tr('Vòng import'), value: health.metrics.cycles, alert: health.metrics.cycles > 0 },
    { key: 'isolated_nodes', label: tr('Điểm cô lập'), value: health.metrics.isolated_nodes, alert: health.metrics.isolated_nodes > 0 },
    { key: 'layer_violations', label: tr('Vi phạm tầng'), value: health.metrics.layer_violations, alert: health.metrics.layer_violations > 0 },
    { key: 'test_gaps', label: tr('Thiếu test'), value: health.metrics.test_gaps, alert: health.metrics.test_gaps > 0 },
    { key: 'db_issues', label: tr('Cảnh báo DB'), value: health.metrics.db_issues, alert: health.metrics.db_issues > 0 }
  ]

  return (
    <section className="adv-health-card" aria-label={tr('Điểm sức khỏe dự án')}>
      <div className="adv-health-top">
        <div className={`adv-overall is-${overallTone}`}>
          <div className="adv-ring-wrap" aria-hidden="true">
            <svg className="adv-ring-svg" viewBox="0 0 84 84" width="84" height="84">
              <circle className="adv-ring-track" cx="42" cy="42" r={radius} />
              <circle
                className="adv-ring-fill"
                cx="42"
                cy="42"
                r={radius}
                strokeDasharray={circumference}
                strokeDashoffset={dashOffset}
              />
            </svg>
            <div className="adv-ring-value">
              <strong className="tabular-num">{health.overall_score}</strong>
              <span>/100</span>
            </div>
          </div>
          <div className="adv-overall-meta">
            <span className="adv-eyebrow">{tr('Sức khỏe tổng thể')}</span>
            <strong className="adv-overall-status">{scoreStatusLabel(health.overall_score)}</strong>
            <span className="adv-overall-hint">
              {health.axes.database === null
                ? tr('Tính trên 3 trục (không có DB)')
                : tr('Tính trên 4 trục (gồm DB)')}
            </span>
          </div>
        </div>

        <div className="adv-axes-grid">
          {axes.map((axis) => {
            if (axis.score === null) {
              return (
                <div key={axis.key} className="adv-axis-tile is-na">
                  <div className="adv-axis-head">
                    <span className="adv-axis-label">{axis.label}</span>
                    <span className="adv-axis-na-pill">{tr('Không có DB')}</span>
                  </div>
                  <div className="adv-axis-bar" aria-hidden="true">
                    <span className="adv-axis-bar-fill is-na" style={{ width: '0%' }} />
                  </div>
                  <span className="adv-axis-sub">{tr('Dự án không có bảng/view CSDL trong phạm vi này')}</span>
                </div>
              )
            }
            const tone = scoreTone(axis.score)
            return (
              <div key={axis.key} className={`adv-axis-tile is-${tone}`}>
                <div className="adv-axis-head">
                  <span className="adv-axis-label">{axis.label}</span>
                  <strong className="adv-axis-score tabular-num">{axis.score}/100</strong>
                </div>
                <div
                  className="adv-axis-bar"
                  role="progressbar"
                  aria-label={axis.label}
                  aria-valuenow={axis.score}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <span className="adv-axis-bar-fill" style={{ '--adv-pct': `${axis.score}%` } as CSSProperties} />
                </div>
              </div>
            )
          })}
        </div>
      </div>

      <div className="adv-metrics-strip" role="list" aria-label={tr('Chỉ số tín hiệu đồ thị')}>
        {metrics.map((m) => (
          <div key={m.key} role="listitem" className={`adv-metric-pill${m.alert ? ' is-alert' : ' is-clean'}`}>
            <span className="adv-metric-label">{m.label}</span>
            <strong className="adv-metric-val tabular-num">{formatNumber(m.value)}</strong>
          </div>
        ))}
      </div>
    </section>
  )
}
