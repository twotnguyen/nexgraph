import { useState } from 'react'
import type { UpgradeStatus, UpgradeSuggestion, UpgradeTier } from '@nexgraph/contracts/advisor-types'
import type { AgentContextItem, AgentMode } from '@nexgraph/contracts/agent-types'
import { tr } from '../../i18n/strings'
import { SuggestionCard } from './SuggestionCard'

interface TierSectionProps {
  tier: UpgradeTier
  suggestions: UpgradeSuggestion[]
  updatingId: string | null
  onOpenCode: (file: string, line?: number) => void
  onOpenNode: (nodeId: string) => void
  onOpenDatabase?: () => void
  onAskNex: (text: string, opts?: { mode?: AgentMode; context?: AgentContextItem }) => void
  onSetStatus: (suggestionId: string, status: UpgradeStatus) => void
}

function tierInfo(tier: UpgradeTier): { title: string; subtitle: string } {
  if (tier === 1) {
    return {
      title: tr('Cấp độ 1 — Nền tảng & Vệ sinh mã nguồn'),
      subtitle: tr('Quick Wins · Rủi ro thấp, triển khai nhanh')
    }
  }
  if (tier === 2) {
    return {
      title: tr('Cấp độ 2 — Cấu trúc, Coupling & Hiệu năng'),
      subtitle: tr('Structural · Cải thiện kiến trúc tầng, vòng lặp và điểm nóng')
    }
  }
  return {
    title: tr('Cấp độ 3 — Kiến trúc, Bảo mật & Mở rộng dài hạn'),
    subtitle: tr('Strategic · Định hình ranh giới domain, luồng nặng và tiến hóa CSDL')
  }
}

export function TierSection({
  tier,
  suggestions,
  updatingId,
  onOpenCode,
  onOpenNode,
  onOpenDatabase,
  onAskNex,
  onSetStatus
}: TierSectionProps) {
  const [collapsed, setCollapsed] = useState(false)
  const info = tierInfo(tier)

  return (
    <section className={`adv-tier-section is-tier-${tier}`} aria-labelledby={`adv-tier-heading-${tier}`}>
      <button
        type="button"
        className="adv-tier-header"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((cur) => !cur)}
      >
        <div className="adv-tier-header-left">
          <span className="adv-tier-chevron" aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
          <span className={`adv-tier-pill is-tier-${tier}`}>{tr('Cấp {tier}', { tier })}</span>
          <div className="adv-tier-titles">
            <h3 id={`adv-tier-heading-${tier}`}>{info.title}</h3>
            <span className="adv-tier-sub">{info.subtitle}</span>
          </div>
        </div>
        <span className="adv-tier-count tabular-num">
          {tr('{count} gợi ý', { count: suggestions.length })}
        </span>
      </button>

      {!collapsed && (
        <div className="adv-tier-list">
          {suggestions.map((suggestion) => (
            <SuggestionCard
              key={suggestion.id}
              suggestion={suggestion}
              updating={updatingId === suggestion.id}
              onOpenCode={onOpenCode}
              onOpenNode={onOpenNode}
              onOpenDatabase={onOpenDatabase}
              onAskNex={onAskNex}
              onSetStatus={onSetStatus}
            />
          ))}
        </div>
      )}
    </section>
  )
}
