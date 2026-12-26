import type { ReactNode } from 'react'
import type { UpgradeCategory, UpgradeEvidence, UpgradeStatus, UpgradeSuggestion } from '@nexgraph/contracts/advisor-types'
import type { AgentContextItem, AgentMode } from '@nexgraph/contracts/agent-types'
import { tr } from '../../i18n/strings'
import { Icon } from '../../shared/ui/icons'

interface SuggestionCardProps {
  suggestion: UpgradeSuggestion
  updating?: boolean
  onOpenCode: (file: string, line?: number) => void
  onOpenNode: (nodeId: string) => void
  onOpenDatabase?: () => void
  onAskNex: (text: string, opts?: { mode?: AgentMode; context?: AgentContextItem }) => void
  onSetStatus: (suggestionId: string, status: UpgradeStatus) => void
}

function categoryLabel(category: UpgradeCategory): string {
  switch (category) {
    case 'architecture':
      return tr('Kiến trúc')
    case 'modularity':
      return tr('Mô-đun')
    case 'database':
      return tr('Cơ sở dữ liệu')
    case 'testing':
      return tr('Kiểm thử')
    case 'performance':
      return tr('Hiệu năng')
    case 'security':
      return tr('Bảo mật')
  }
}

function renderInlineCode(text: string): ReactNode {
  if (!text.includes('`')) return text
  const parts = text.split(/`([^`]+)`/g)
  let offset = 0
  return parts.map((part, idx) => {
    const start = offset
    offset += part.length + 1
    return idx % 2 === 1 ? <code key={`${start}:${part}`} className="adv-inline-code">{part}</code> : part
  })
}

function buildNexPrompt(s: UpgradeSuggestion, mode: 'plan' | 'edit'): string {
  const evidenceLines = s.evidence
    .filter((ev) => ev.file || ev.node_id)
    .slice(0, 5)
    .map((ev) => (ev.file ? `- ${ev.file}${ev.line ? `:${ev.line}` : ''} (${ev.label})` : `- ${ev.node_id} (${ev.label})`))
  const stepsText = s.steps.map((step, i) => `${i + 1}. ${step}`).join('\n')
  const actionHeader = mode === 'plan'
    ? tr('Hãy lập kế hoạch triển khai chi tiết (chỉ đọc, chưa sửa tệp) cho gợi ý nâng cấp sau:')
    : tr('Hãy giúp tôi triển khai gợi ý nâng cấp sau (sửa từng bước cẩn thận, giải thích thay đổi và giữ xanh kiểm thử):')

  return [
    actionHeader,
    '',
    `[${s.priority} · ${tr('Cấp độ {tier}', { tier: s.tier })} · ${s.effort}] ${s.title}`,
    `${tr('Vấn đề')}: ${s.problem}`,
    `${tr('Đề xuất')}: ${s.recommendation}`,
    stepsText ? `${tr('Các bước gợi ý')}:\n${stepsText}` : '',
    evidenceLines.length > 0 ? `${tr('Bằng chứng trong đồ thị')}:\n${evidenceLines.join('\n')}` : ''
  ].filter(Boolean).join('\n')
}

export function SuggestionCard({
  suggestion,
  updating = false,
  onOpenCode,
  onOpenNode,
  onOpenDatabase,
  onAskNex,
  onSetStatus
}: SuggestionCardProps) {
  const isDone = suggestion.status === 'done'
  const isDismissed = suggestion.status === 'dismissed'
  const advisorContext: AgentContextItem = {
    kind: 'advisor',
    suggestionId: suggestion.id,
    label: suggestion.title
  }

  const handleEvidenceClick = (ev: UpgradeEvidence) => {
    if (!ev.verified) return
    if (ev.file) {
      onOpenCode(ev.file, ev.line ?? 1)
      return
    }
    if (ev.node_id) {
      onOpenNode(ev.node_id)
      return
    }
    if (suggestion.category === 'database' && onOpenDatabase) {
      onOpenDatabase()
    }
  }

  const canNavigate = (ev: UpgradeEvidence): boolean =>
    Boolean(ev.verified && (ev.file || ev.node_id || (suggestion.category === 'database' && onOpenDatabase)))

  return (
    <article
      className={`adv-card is-tier-${suggestion.tier}${isDone ? ' is-done' : ''}${isDismissed ? ' is-dismissed' : ''}`}
      data-suggestion-id={suggestion.id}
    >
      <header className="adv-card-head">
        <div className="adv-card-badges">
          <span className={`adv-badge adv-priority is-${suggestion.priority.toLowerCase()}`}>{suggestion.priority}</span>
          <span className="adv-badge adv-effort" title={tr('Mức nỗ lực ước tính')}>
            {tr('Công sức {effort}', { effort: suggestion.effort })}
          </span>
          <span className="adv-badge adv-cat">{categoryLabel(suggestion.category)}</span>
          <span className={`adv-badge adv-source ${suggestion.source === 'ai_nex' ? 'is-ai' : 'is-rule'}`}>
            {suggestion.source === 'ai_nex' ? tr('AI Nex') : tr('Đồ thị')}
          </span>
          {isDone && <span className="adv-badge adv-status is-done">{tr('Đã xong')}</span>}
          {isDismissed && <span className="adv-badge adv-status is-dismissed">{tr('Đã bỏ qua')}</span>}
        </div>
      </header>

      <h4 className="adv-card-title">{renderInlineCode(suggestion.title)}</h4>

      <div className="adv-card-body">
        <p className="adv-card-problem">
          <strong>{tr('Vấn đề')}: </strong>
          {renderInlineCode(suggestion.problem)}
        </p>
        <p className="adv-card-rec">
          <strong>{tr('Đề xuất')}: </strong>
          {renderInlineCode(suggestion.recommendation)}
        </p>

        {suggestion.steps.length > 0 && (
          <div className="adv-card-steps">
            <span className="adv-section-kicker">{tr('Các bước thực hiện')}</span>
            <ol>
              {suggestion.steps.map((step, index) => (
                <li key={`${suggestion.id}:step:${index}`}>{renderInlineCode(step)}</li>
              ))}
            </ol>
          </div>
        )}

        <p className="adv-card-impact">
          <strong>{tr('Tác động kỳ vọng')}: </strong>
          {renderInlineCode(suggestion.expected_impact)}
        </p>
      </div>

      {suggestion.evidence.length > 0 && (
        <div className="adv-evidence-list" aria-label={tr('Bằng chứng liên kết đồ thị')}>
          {suggestion.evidence.map((ev, idx) => {
            const clickable = canNavigate(ev)
            const locationText = ev.file ? `${ev.file}${ev.line ? `:${ev.line}` : ''}` : ''
            return (
              <button
                key={`${suggestion.id}:ev:${idx}:${ev.label}`}
                type="button"
                className={`adv-evidence-chip${ev.verified ? ' is-verified' : ' is-unverified'}`}
                disabled={!clickable}
                title={
                  ev.verified
                    ? (locationText ? `${tr('Đã xác thực trong đồ thị')} · ${locationText}` : tr('Đã xác thực trong đồ thị'))
                    : tr('Chưa xác thực được vị trí này trong đồ thị hiện tại')
                }
                onClick={() => handleEvidenceClick(ev)}
              >
                <span className="adv-ev-mark" aria-hidden="true">{ev.verified ? '✓' : '?'}</span>
                <span className="adv-ev-label">{ev.label}</span>
                {locationText && locationText !== ev.label && (
                  <span className="adv-ev-loc mono">{locationText}</span>
                )}
              </button>
            )
          })}
        </div>
      )}

      <footer className="adv-card-actions">
        <div className="adv-card-nex-actions">
          <button
            type="button"
            className="adv-btn adv-btn-plan"
            onClick={() => onAskNex(buildNexPrompt(suggestion, 'plan'), { mode: 'plan', context: advisorContext })}
          >
            <Icon name="spark" size={14} />
            <span>{tr('Lập kế hoạch với Nex')}</span>
          </button>
          <button
            type="button"
            className="adv-btn adv-btn-edit"
            onClick={() => onAskNex(buildNexPrompt(suggestion, 'edit'), { mode: 'edit', context: advisorContext })}
          >
            <Icon name="pencil" size={14} />
            <span>{tr('Nhờ Nex thực hiện')}</span>
          </button>
        </div>

        <div className="adv-card-status-actions">
          {!isDone && (
            <button
              type="button"
              className="adv-btn adv-btn-subtle"
              disabled={updating}
              onClick={() => onSetStatus(suggestion.id, 'done')}
            >
              <Icon name="check" size={13} />
              <span>{tr('Đánh dấu xong')}</span>
            </button>
          )}
          {!isDismissed && (
            <button
              type="button"
              className="adv-btn adv-btn-subtle"
              disabled={updating}
              onClick={() => onSetStatus(suggestion.id, 'dismissed')}
            >
              <span>{tr('Bỏ qua')}</span>
            </button>
          )}
          {(isDone || isDismissed) && (
            <button
              type="button"
              className="adv-btn adv-btn-subtle"
              disabled={updating}
              onClick={() => onSetStatus(suggestion.id, 'open')}
            >
              <span>{tr('Mở lại')}</span>
            </button>
          )}
        </div>
      </footer>
    </article>
  )
}
