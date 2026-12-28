import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AdvisorReport, UpgradePriority, UpgradeStatus, UpgradeTier } from '@nexgraph/contracts/advisor-types'
import {
  consentTargetForSettings,
  type AgentContextItem,
  type AgentMode,
  type AiConsentTarget
} from '@nexgraph/contracts/agent-types'
import { tr } from '../../i18n/strings'
import { eventToStroke } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { formatDate, useLocale } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { useViewShortcuts, type LocalShortcutMeta } from '../../shared/lib/viewShortcuts'
import { CanvasState } from '../../shared/ui/CanvasState'
import { Icon } from '../../shared/ui/icons'
import { ConsentDialog } from '../chat/ConsentDialog'
import { HealthScoreBar } from './HealthScoreBar'
import { TierSection } from './TierSection'
import './advisor.css'

export interface UpgradeAdvisorViewProps {
  projectId: string
  projectName: string
  revision?: number
  onOpenCode: (file: string, line?: number) => void
  onOpenNode: (nodeId: string) => void
  onOpenDatabase?: () => void
  onOpenSettings?: () => void
  onAskNex: (text: string, opts?: { mode?: AgentMode; context?: AgentContextItem }) => void
}

interface ScopeOption {
  value: string
  label: string
}

type TierFilter = 'all' | UpgradeTier
type PriorityFilter = 'all' | UpgradePriority
type StatusFilter = 'all' | UpgradeStatus

function errorCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : ''
}

export function UpgradeAdvisorView({
  projectId,
  projectName,
  revision = 0,
  onOpenCode,
  onOpenNode,
  onOpenDatabase,
  onOpenSettings,
  onAskNex
}: UpgradeAdvisorViewProps) {
  const locale = useLocale()
  const [scope, setScope] = useState('all')
  const [scopeOptions, setScopeOptions] = useState<ScopeOption[]>([])
  const [report, setReport] = useState<AdvisorReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<Message | null>(null)
  const [retrySeq, setRetrySeq] = useState(0)

  const [tierFilter, setTierFilter] = useState<TierFilter>('all')
  const [priorityFilter, setPriorityFilter] = useState<PriorityFilter>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')

  const [analyzing, setAnalyzing] = useState(false)
  const [analyzeError, setAnalyzeError] = useState<Message | null>(null)
  const [needsAiSetup, setNeedsAiSetup] = useState(false)
  const [pendingConsent, setPendingConsent] = useState<{ target: AiConsentTarget; model: string } | null>(null)
  const [updatingId, setUpdatingId] = useState<string | null>(null)

  const containerRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const mounted = useRef(true)
  const activeProjectRef = useRef(projectId)
  const analyzeSeqRef = useRef(0)
  const statusSeqRef = useRef(0)
  activeProjectRef.current = projectId

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    void projectId
    analyzeSeqRef.current += 1
    statusSeqRef.current += 1
    setScope('all')
    setSearchQuery('')
    setPendingConsent(null)
    setAnalyzeError(null)
    setNeedsAiSetup(false)
    setAnalyzing(false)
    setUpdatingId(null)
  }, [projectId])

  // Tải nhẹ danh sách thư mục/cộng đồng gốc để người dùng chọn phạm vi phân tích.
  useEffect(() => {
    void revision
    let alive = true
    window.nexgraph?.graph?.architecture?.(projectId)
      .then((view) => {
        if (!alive || !view?.blocks) return
        const next: ScopeOption[] = []
        for (const blk of view.blocks) {
          if (blk.id.startsWith('dir:') || blk.id.startsWith('com:')) {
            next.push({ value: blk.id, label: blk.label })
          }
          if (next.length >= 16) break
        }
        setScopeOptions(next)
      })
      .catch(() => { if (alive) setScopeOptions([]) })
    return () => { alive = false }
  }, [projectId, revision])

  // Tải báo cáo nền offline + trạng thái bền mỗi khi dự án, revision, phạm vi hoặc ngôn ngữ thay đổi.
  useEffect(() => {
    void revision
    void retrySeq
    let alive = true
    setLoading(true)
    setLoadError(null)
    window.nexgraph.advisor.get(projectId, { scope, lang: locale })
      .then((data) => {
        if (!alive) return
        setReport(data)
        setLoading(false)
      })
      .catch((error: unknown) => {
        if (!alive) return
        setLoadError(errorMsg(error))
        setLoading(false)
      })
    return () => { alive = false }
  }, [projectId, revision, scope, locale, retrySeq])

  const runAiAnalyze = useCallback(async () => {
    const reqProjectId = projectId
    const seq = ++analyzeSeqRef.current
    const isStale = () => !mounted.current || activeProjectRef.current !== reqProjectId || analyzeSeqRef.current !== seq
    setAnalyzing(true)
    setAnalyzeError(null)
    setNeedsAiSetup(false)
    try {
      const next = await window.nexgraph.advisor.analyze(reqProjectId, { scope, lang: locale })
      if (isStale()) return
      setReport(next)
    } catch (error: unknown) {
      if (isStale()) return
      const code = errorCode(error)
      if (code === 'ai_cancelled') {
        return
      }
      if (code === 'consent_required') {
        try {
          const settings = await window.nexgraph.ai.getSettings()
          if (isStale()) return
          const target = consentTargetForSettings(settings)
          if (target && settings.model) {
            setPendingConsent({ target, model: settings.model })
            return
          }
          setNeedsAiSetup(true)
          setAnalyzeError(msg('Chưa chọn model AI. Hãy kết nối nhà cung cấp trong Cài đặt.'))
          return
        } catch (settingsErr: unknown) {
          if (!isStale()) setAnalyzeError(errorMsg(settingsErr))
          return
        }
      }
      if (code === 'ai_not_configured') {
        setNeedsAiSetup(true)
      }
      setAnalyzeError(errorMsg(error))
    } finally {
      if (!isStale()) setAnalyzing(false)
    }
  }, [projectId, scope, locale])

  const handleConfirmConsent = async () => {
    const pending = pendingConsent
    if (!pending) return
    const reqProjectId = projectId
    setPendingConsent(null)
    setAnalyzing(true)
    setAnalyzeError(null)
    try {
      await window.nexgraph.ai.grantConsent(reqProjectId, pending.target)
      if (!mounted.current || activeProjectRef.current !== reqProjectId) return
      await runAiAnalyze()
    } catch (error: unknown) {
      if (mounted.current && activeProjectRef.current === reqProjectId) {
        setAnalyzing(false)
        setAnalyzeError(errorMsg(error))
      }
    }
  }

  const handleCancelAnalyze = useCallback(() => {
    void window.nexgraph.advisor.cancel(projectId).catch(() => {})
  }, [projectId])

  const toggleDeepAnalyze = useCallback(() => {
    if (pendingConsent) return
    if (analyzing) handleCancelAnalyze()
    else void runAiAnalyze()
  }, [analyzing, handleCancelAnalyze, pendingConsent, runAiAnalyze])

  const advisorLocalShortcuts = useMemo<LocalShortcutMeta[]>(() => {
    void locale
    return [
      { key: 'mod+alt+enter', title: tr('Chạy / Huỷ Phân tích sâu AI (Nex)') },
      { key: 'enter', title: tr('Mở bằng chứng của thẻ đang chọn') },
      { key: 'p', title: tr('Lập kế hoạch với Nex (trên thẻ đang chọn)') },
      { key: 'e', title: tr('Nhờ Nex thực hiện (trên thẻ đang chọn)') },
      { key: 'd', title: tr('Đánh dấu gợi ý đã xong (trên thẻ đang chọn)') },
      { key: 'x', title: tr('Bỏ qua gợi ý (trên thẻ đang chọn)') }
    ]
  }, [locale])

  useViewShortcuts(containerRef, {
    enabled: Boolean(report && !loadError && !pendingConsent),
    scopeLabel: tr('Cố vấn nâng cấp'),
    onLocalSearch: () => searchInputRef.current?.focus(),
    onCustomKey: (stroke) => {
      if (stroke === 'mod+alt+enter') {
        toggleDeepAnalyze()
        return true
      }
      return false
    },
    localShortcuts: advisorLocalShortcuts
  })

  const handleViewKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || pendingConsent) return
    if (eventToStroke(event) === 'mod+alt+enter') {
      event.preventDefault()
      event.stopPropagation()
      toggleDeepAnalyze()
    }
  }

  const handleSetStatus = async (suggestionId: string, status: UpgradeStatus) => {
    const reqProjectId = projectId
    const seq = ++statusSeqRef.current
    const isStale = () => !mounted.current || activeProjectRef.current !== reqProjectId || statusSeqRef.current !== seq
    setUpdatingId(suggestionId)
    setAnalyzeError(null)
    try {
      const updated = await window.nexgraph.advisor.setStatus(reqProjectId, suggestionId, status, { scope, lang: locale })
      if (!isStale()) setReport(updated)
    } catch (error: unknown) {
      if (!isStale()) setAnalyzeError(errorMsg(error))
    } finally {
      if (!isStale()) setUpdatingId(null)
    }
  }

  const counts = useMemo(() => {
    const list = report?.suggestions ?? []
    return {
      all: list.length,
      open: list.filter((s) => s.status === 'open').length,
      done: list.filter((s) => s.status === 'done').length,
      dismissed: list.filter((s) => s.status === 'dismissed').length,
      t1: list.filter((s) => s.tier === 1).length,
      t2: list.filter((s) => s.tier === 2).length,
      t3: list.filter((s) => s.tier === 3).length,
      ai: list.filter((s) => s.source === 'ai_nex').length
    }
  }, [report])

  const filtered = useMemo(() => {
    const list = report?.suggestions ?? []
    const needle = searchQuery.trim().toLowerCase()
    return list.filter((s) => {
      if (tierFilter !== 'all' && s.tier !== tierFilter) return false
      if (priorityFilter !== 'all' && s.priority !== priorityFilter) return false
      if (statusFilter !== 'all' && s.status !== statusFilter) return false
      if (needle) {
        const hay = [
          s.title,
          s.problem,
          s.recommendation,
          s.expected_impact,
          s.category,
          ...s.evidence.map((ev) => `${ev.label} ${ev.file ?? ''}`)
        ]
        if (!hay.some((part) => part.toLowerCase().includes(needle))) return false
      }
      return true
    })
  }, [report, tierFilter, priorityFilter, statusFilter, searchQuery])

  const byTier = useMemo(() => {
    const tiers: UpgradeTier[] = [1, 2, 3]
    return tiers
      .map((tier) => ({ tier, items: filtered.filter((s) => s.tier === tier) }))
      .filter((group) => group.items.length > 0)
  }, [filtered])

  if (loadError) {
    return <CanvasState kind="error" message={msgText(loadError)} onRetry={() => setRetrySeq((n) => n + 1)} />
  }
  if (loading && !report) {
    return <CanvasState kind="loading" message={tr('Đang tổng hợp tín hiệu nâng cấp…')} />
  }
  if (!report) return null

  const hasActiveFilter = tierFilter !== 'all' || priorityFilter !== 'all' || statusFilter !== 'all' || searchQuery.trim() !== ''

  return (
    <div ref={containerRef} className="advisor-view" onKeyDown={handleViewKeyDown}>
      <header className="adv-header">
        <div className="adv-header-left">
          <div className="adv-title-row">
            <h2>{tr('Cố vấn nâng cấp dự án')}</h2>
            {report.model_label ? (
              <span className="adv-model-pill" title={formatDate(report.generated_at * 1000)}>
                <Icon name="spark" size={12} />
                <span>{tr('AI: {model}', { model: report.model_label })}</span>
              </span>
            ) : (
              <span className="adv-offline-pill">{tr('Phân tích nền ngoại tuyến')}</span>
            )}
          </div>
          <p className="adv-subtitle">
            {tr('Đánh giá sức khỏe 4 trục từ đồ thị thật và gợi ý nâng cấp theo 3 cấp độ. Nhấn phân tích sâu bằng AI để tổng hợp chiến lược với Nex.')}
          </p>
        </div>

        <div className="adv-header-actions">
          <label className="adv-scope-control">
            <span className="sr-only">{tr('Phạm vi phân tích')}</span>
            <select
              className="adv-scope-select"
              aria-label={tr('Phạm vi phân tích')}
              value={scope}
              disabled={analyzing}
              onChange={(e) => setScope(e.target.value)}
            >
              <option value="all">{tr('Toàn bộ dự án')}</option>
              {scopeOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </label>

          {analyzing ? (
            <button type="button" className="adv-btn adv-btn-cancel" onClick={handleCancelAnalyze}>
              <span>{tr('Hủy phân tích AI')}</span>
            </button>
          ) : (
            <button type="button" className="adv-btn adv-btn-primary" onClick={() => void runAiAnalyze()}>
              <Icon name="spark" size={15} />
              <span>{tr('Phân tích sâu bằng AI (Nex)')}</span>
            </button>
          )}
        </div>
      </header>

      {report.stale_against_graph && (
        <div className="adv-banner is-warn" role="status">
          <span>
            {tr('Đồ thị mã nguồn đã cập nhật kể từ lần phân tích AI gần nhất. Các gợi ý nền đã mới nhất; hãy chạy lại AI để đồng bộ nhận định chuyên sâu.')}
          </span>
          <button
            type="button"
            className="adv-btn adv-btn-subtle"
            disabled={analyzing}
            onClick={() => void runAiAnalyze()}
          >
            {tr('Phân tích lại bằng AI')}
          </button>
        </div>
      )}

      {analyzing && (
        <div className="adv-banner is-info" role="status" aria-live="polite">
          <span>{tr('Nex đang tổng hợp gợi ý nâng cấp 3 cấp độ và xác thực trích dẫn trên đồ thị…')}</span>
        </div>
      )}

      {analyzeError && (
        <div className="adv-banner is-error" role="alert">
          <span>{msgText(analyzeError)}</span>
          {needsAiSetup && onOpenSettings && (
            <button type="button" className="adv-btn adv-btn-subtle" onClick={onOpenSettings}>
              {tr('Mở cài đặt AI')}
            </button>
          )}
        </div>
      )}

      <HealthScoreBar health={report.health} />

      <div className="adv-filter-bar" role="toolbar" aria-label={tr('Bộ lọc gợi ý nâng cấp')}>
        <input
          ref={searchInputRef}
          type="search"
          className="adv-search-input"
          aria-label={tr('Lọc gợi ý nâng cấp')}
          placeholder={tr('Lọc gợi ý…')}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
        <div className="adv-filter-group" role="group" aria-label={tr('Lọc theo cấp độ')}>
          <button type="button" className="adv-filter-pill" aria-pressed={tierFilter === 'all'} onClick={() => setTierFilter('all')}>
            {tr('Tất cả cấp ({count})', { count: counts.all })}
          </button>
          <button type="button" className="adv-filter-pill" aria-pressed={tierFilter === 1} onClick={() => setTierFilter(1)}>
            {tr('Cấp 1 ({count})', { count: counts.t1 })}
          </button>
          <button type="button" className="adv-filter-pill" aria-pressed={tierFilter === 2} onClick={() => setTierFilter(2)}>
            {tr('Cấp 2 ({count})', { count: counts.t2 })}
          </button>
          <button type="button" className="adv-filter-pill" aria-pressed={tierFilter === 3} onClick={() => setTierFilter(3)}>
            {tr('Cấp 3 ({count})', { count: counts.t3 })}
          </button>
        </div>

        <div className="adv-filter-group" role="group" aria-label={tr('Lọc theo ưu tiên')}>
          {(['all', 'P0', 'P1', 'P2'] as const).map((p) => (
            <button
              key={p}
              type="button"
              className="adv-filter-pill"
              aria-pressed={priorityFilter === p}
              onClick={() => setPriorityFilter(p)}
            >
              {p === 'all' ? tr('Mọi ưu tiên') : p}
            </button>
          ))}
        </div>

        <div className="adv-filter-group" role="group" aria-label={tr('Lọc theo trạng thái')}>
          <button type="button" className="adv-filter-pill" aria-pressed={statusFilter === 'all'} onClick={() => setStatusFilter('all')}>
            {tr('Tất cả')}
          </button>
          <button type="button" className="adv-filter-pill" aria-pressed={statusFilter === 'open'} onClick={() => setStatusFilter('open')}>
            {tr('Đang mở ({count})', { count: counts.open })}
          </button>
          <button type="button" className="adv-filter-pill" aria-pressed={statusFilter === 'done'} onClick={() => setStatusFilter('done')}>
            {tr('Đã xong ({count})', { count: counts.done })}
          </button>
          <button type="button" className="adv-filter-pill" aria-pressed={statusFilter === 'dismissed'} onClick={() => setStatusFilter('dismissed')}>
            {tr('Đã bỏ qua ({count})', { count: counts.dismissed })}
          </button>
        </div>
      </div>

      <div className="adv-tiers-wrap">
        {byTier.length > 0 ? (
          byTier.map(({ tier, items }) => (
            <TierSection
              key={tier}
              tier={tier}
              suggestions={items}
              updatingId={updatingId}
              onOpenCode={onOpenCode}
              onOpenNode={onOpenNode}
              onOpenDatabase={onOpenDatabase}
              onAskNex={onAskNex}
              onSetStatus={(id, st) => { void handleSetStatus(id, st) }}
            />
          ))
        ) : (
          <div className="adv-empty-state">
            {hasActiveFilter ? (
              <>
                <p className="adv-empty-title">{tr('Không có gợi ý nào khớp bộ lọc hiện tại')}</p>
                <p className="adv-empty-desc">{tr('Thử bỏ chọn một số điều kiện lọc để xem toàn bộ gợi ý.')}</p>
                <button
                  type="button"
                  className="adv-btn adv-btn-subtle"
                  onClick={() => {
                    setTierFilter('all')
                    setPriorityFilter('all')
                    setStatusFilter('all')
                    setSearchQuery('')
                  }}
                >
                  {tr('Đặt lại bộ lọc')}
                </button>
              </>
            ) : (
              <>
                <p className="adv-empty-title">{tr('Đồ thị hiện rất sạch — chưa có cảnh báo nền nào')}</p>
                <p className="adv-empty-desc">
                  {tr('Bạn có thể chạy phân tích sâu bằng AI để Nex gợi ý thêm các cải tiến dài hạn về kiến trúc, hiệu năng và bảo mật.')}
                </p>
                <button
                  type="button"
                  className="adv-btn adv-btn-primary"
                  disabled={analyzing}
                  onClick={() => void runAiAnalyze()}
                >
                  <Icon name="spark" size={14} />
                  <span>{tr('Phân tích sâu bằng AI (Nex)')}</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {pendingConsent && (
        <ConsentDialog
          project={projectName}
          target={pendingConsent.target}
          model={pendingConsent.model}
          onCancel={() => setPendingConsent(null)}
          onOk={() => { void handleConfirmConsent() }}
        />
      )}
    </div>
  )
}
