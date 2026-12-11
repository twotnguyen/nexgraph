import { useEffect, useState } from 'react'
import type { EngineStatus } from '@nexgraph/contracts/engine-status'
import { Icon } from '../../../shared/ui/icons'
import { vi, tr } from '../../../i18n/strings'

interface ReadinessBarProps {
  engineReady: boolean
  engineStatus?: EngineStatus
  onOpenSettings?: () => void
}

interface AiReadiness {
  connected: boolean
  model: string
}

function resolveEngineMessage(status: EngineStatus): string {
  if (status.state === 'error') {
    return status.messageKey ? tr(status.messageKey, status.messageVars) : status.message
  }
  if (status.state === 'starting' && status.attempt) {
    return status.message || status.messageKey
      ? tr('Engine: đang khởi động lại (lần {n}) — {reason}…', {
        n: status.attempt,
        reason: status.messageKey ? tr(status.messageKey, status.messageVars) : status.message ?? ''
      })
      : tr('Engine: đang khởi động lại (lần {n})…', { n: status.attempt })
  }
  return ''
}

/** Thanh trạng thái hệ thống gọn ở góc phải Hero Header: Engine, Git và Nex AI. */
export function SystemReadinessBar({ engineReady, engineStatus, onOpenSettings }: ReadinessBarProps) {
  const [gitReady, setGitReady] = useState<boolean | null>(null)
  const [aiInfo, setAiInfo] = useState<AiReadiness | null>(null)

  useEffect(() => {
    if (!engineReady) return
    let alive = true
    const api = window.nexgraph
    if (!api) return
    Promise.resolve(api.engine?.tools?.())
      .then((tools) => {
        if (alive && tools && typeof tools === 'object') setGitReady(Boolean(tools.git))
      })
      .catch(() => {})
    Promise.resolve(api.ai?.getSettings?.({ passive: true }))
      .then((settings) => {
        if (alive && settings && typeof settings === 'object') {
          const isLocalLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(settings.baseUrl ?? '')
          setAiInfo({
            connected: Boolean(settings.hasKey || settings.freeTier || (Boolean(settings.model) && isLocalLoopback)),
            model: settings.model || ''
          })
        }
      })
      .catch(() => {})
    return () => { alive = false }
  }, [engineReady])

  const state: 'ready' | 'starting' | 'error' = engineStatus
    ? engineStatus.state
    : (engineReady ? 'ready' : 'starting')

  const engineLabel = state === 'ready'
    ? (engineStatus?.state === 'ready'
      ? tr('Engine: sẵn sàng (v{version})', { version: engineStatus.engineVersion })
      : tr('Engine: sẵn sàng'))
    : state === 'error'
      ? tr('Engine: lỗi')
      : tr('Engine: đang khởi động…')

  const engineDetail = engineStatus ? resolveEngineMessage(engineStatus) : ''

  return (
    <div className="readiness-bar" aria-label={tr('Trạng thái hệ thống')}>
      <span className={`readiness-pill readiness-pill--${state}`} title={engineDetail || engineLabel}>
        <span className="readiness-dot" aria-hidden="true" />
        <span>{engineLabel}</span>
      </span>

      {gitReady !== null && (
        <span
          className={`readiness-pill ${gitReady ? 'readiness-pill--ok' : 'readiness-pill--muted'}`}
          title={gitReady ? tr('Đã phát hiện Git trên máy') : tr('Cài Git để mở kho từ URL và theo dõi thay đổi')}
        >
          <Icon name={gitReady ? 'check' : 'branch'} size={12} />
          <span>{gitReady ? tr('Git sẵn sàng') : tr('Chưa có Git')}</span>
        </span>
      )}

      {aiInfo !== null && (
        aiInfo.connected ? (
          onOpenSettings ? (
            <button
              type="button"
              className="readiness-pill readiness-pill--ai"
              title={aiInfo.model || tr('Nex AI: đã kết nối')}
              onClick={onOpenSettings}
            >
              <Icon name="spark" size={12} />
              <span>{tr('Nex AI: đã kết nối')}</span>
            </button>
          ) : (
            <span className="readiness-pill readiness-pill--ai" title={aiInfo.model || tr('Nex AI: đã kết nối')}>
              <Icon name="spark" size={12} />
              <span>{tr('Nex AI: đã kết nối')}</span>
            </span>
          )
        ) : onOpenSettings ? (
          <button
            type="button"
            className="readiness-pill readiness-pill--action"
            title={tr('Mở Cài đặt AI để cấu hình nhà cung cấp và model')}
            onClick={onOpenSettings}
          >
            <Icon name="spark" size={12} />
            <span>{tr('Kết nối AI →')}</span>
          </button>
        ) : null
      )}
    </div>
  )
}

interface EngineBannerProps {
  engineReady: boolean
  engineStatus?: EngineStatus
  onRestartEngine?: () => void
}

/** Thẻ trạng thái / cảnh báo lỗi Engine trong cột trái khi Engine chưa sẵn sàng. */
export function EngineReadinessCard({ engineReady, engineStatus, onRestartEngine }: EngineBannerProps) {
  if (engineReady) return null
  const isError = engineStatus?.state === 'error'
  const detail = engineStatus ? resolveEngineMessage(engineStatus) : ''

  if (isError) {
    return (
      <section className="hub-engine-card is-error" role="alert">
        <div className="hub-engine-card-head">
          <span className="readiness-dot" aria-hidden="true" />
          <strong>{tr('Engine gặp lỗi khi khởi động')}</strong>
        </div>
        <p className="hub-engine-waiting">{vi.projects.engineWaiting}</p>
        {detail && <p className="hub-engine-detail">{detail}</p>}
        {onRestartEngine && (
          <div className="hub-engine-actions">
            <button type="button" className="primary hub-restart-btn" onClick={onRestartEngine}>
              <Icon name="refresh" size={13} />
              <span>{tr('Khởi động lại engine')}</span>
            </button>
          </div>
        )}
      </section>
    )
  }

  return (
    <div className="hub-engine-card is-starting">
      <div className="hub-engine-card-head">
        <span className="readiness-dot" aria-hidden="true" />
        <p role="status" className="hub-engine-waiting">{vi.projects.engineWaiting}</p>
      </div>
      {detail && <p className="hub-engine-detail muted">{detail}</p>}
    </div>
  )
}
