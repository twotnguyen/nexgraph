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

  const axes: { key: string; label: string; score: number | null; hint: string }[] = [
    {
      key: 'architecture',
      label: tr('Kiến trúc'),
      score: health.axes.architecture,
      hint: tr('Đánh giá vi phạm chiều phụ thuộc tầng, vòng import, độ rõ mô hình kiến trúc và độ gắn kết cụm (khác với điểm cấu trúc 5 chiều ở tab Báo cáo).')
    },
    {
      key: 'modularity',
      label: tr('Mô-đun hóa'),
      score: health.axes.modularity,
      hint: tr('Đánh giá nút quá tải (God node bậc ≥ 8), vòng import, ký hiệu cô lập, tệp lớn và lỗi phân tích cú pháp.')
    },
    {
      key: 'database',
      label: tr('Cơ sở dữ liệu'),
      score: health.axes.database,
      hint: tr('Đánh giá vòng khóa ngoại, chuỗi CASCADE sâu, xung đột lược đồ, thiếu khóa chính/chỉ mục FK và bảng chưa dùng.')
    },
    {
      key: 'testing',
      label: tr('Kiểm thử'),
      score: health.axes.testing,
      hint: tr('Đánh giá độ phủ kiểm thử (TESTED_BY) trên các điểm vào trọng yếu và hàm/phương thức mã nguồn.')
    }
  ]

  const metrics: { key: string; label: string; value: number; alert: boolean; hint: string }[] = [
    {
      key: 'god_nodes',
      label: tr('God Nodes'),
      value: health.metrics.god_nodes,
      alert: health.metrics.god_nodes > 0,
      hint: tr('Ký hiệu có bậc phụ thuộc cao (≥ 8 cạnh) trong phạm vi đang chọn.')
    },
    {
      key: 'cycles',
      label: tr('Vòng import'),
      value: health.metrics.cycles,
      alert: health.metrics.cycles > 0,
      hint: tr('Số vòng phụ thuộc import giữa các tệp trong phạm vi đang chọn.')
    },
    {
      key: 'isolated_nodes',
      label: tr('Điểm cô lập'),
      value: health.metrics.isolated_nodes,
      alert: health.metrics.isolated_nodes > 0,
      hint: tr('Ký hiệu mã nguồn (hàm, phương thức, lớp…) chưa có cạnh gọi hoặc tham chiếu ngoài cạnh chứa tệp/lớp — rộng hơn nút tách rời hoàn toàn ở tab Báo cáo.')
    },
    {
      key: 'layer_violations',
      label: tr('Vi phạm tầng'),
      value: health.metrics.layer_violations,
      alert: health.metrics.layer_violations > 0,
      hint: tr('Số cạnh đi ngược chiều phụ thuộc tầng kiến trúc đã nhận diện.')
    },
    {
      key: 'test_gaps',
      label: tr('Thiếu test'),
      value: health.metrics.test_gaps,
      alert: health.metrics.test_gaps > 0,
      hint: tr('Điểm vào hoặc ký hiệu trọng yếu chưa có cạnh kiểm thử TESTED_BY.')
    },
    {
      key: 'db_issues',
      label: tr('Cảnh báo DB'),
      value: health.metrics.db_issues,
      alert: health.metrics.db_issues > 0,
      hint: tr('Tổng số cảnh báo chẩn đoán lược đồ CSDL (khóa ngoại, chỉ mục, xung đột).')
    }
  ]

  return (
    <section className="adv-health-card" aria-label={tr('Điểm sức khỏe dự án')}>
      <div className="adv-health-top">
        <div
          className={`adv-overall is-${overallTone}`}
          title={tr('Điểm sẵn sàng tổng hợp trên các trục Kiến trúc (vi phạm tầng, vòng import), Mô-đun hóa (god node, ký hiệu cô lập), Cơ sở dữ liệu và Kiểm thử — khắt khe hơn Điểm sức khoẻ kiến trúc 5 chiều ở tab Báo cáo.')}
        >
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
            <span className="adv-eyebrow">{tr('Sức khỏe nâng cấp (4 trục)')}</span>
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
                <div key={axis.key} className="adv-axis-tile is-na" title={axis.hint}>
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
              <div key={axis.key} className={`adv-axis-tile is-${tone}`} title={axis.hint}>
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
          <div key={m.key} role="listitem" className={`adv-metric-pill${m.alert ? ' is-alert' : ' is-clean'}`} title={m.hint}>
            <span className="adv-metric-label">{m.label}</span>
            <strong className="adv-metric-val tabular-num">{formatNumber(m.value)}</strong>
          </div>
        ))}
      </div>

      <p className="adv-health-scope-note">
        {tr('Phạm vi chấm điểm: Sức khỏe tổng thể gồm cả vi phạm tầng, CSDL và kiểm thử; Điểm cô lập tính ở cấp ký hiệu chưa có cạnh gọi/tham chiếu (rộng hơn thước đo cấu trúc & nút tách rời ở tab Báo cáo).')}
      </p>
    </section>
  )
}
