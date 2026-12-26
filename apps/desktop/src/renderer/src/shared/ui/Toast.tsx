import { useEffect } from 'react'
import { tr } from '../../i18n/strings'
import { Icon } from './icons'

export type ToastTone = 'success' | 'error' | 'info'

export function Toast({
  message,
  tone = 'success',
  durationMs = 4500,
  onDismiss
}: {
  message: string
  tone?: ToastTone
  durationMs?: number
  onDismiss: () => void
}) {
  useEffect(() => {
    void message
    const timer = window.setTimeout(onDismiss, durationMs)
    return () => window.clearTimeout(timer)
  }, [message, durationMs, onDismiss])

  const iconName = tone === 'error' ? 'bug' : tone === 'info' ? 'info' : 'check'
  const toneClass = tone === 'error' ? ' is-error' : tone === 'info' ? ' is-info' : ''

  return (
    <div className={`toast${toneClass}`} data-tone={tone}>
      <Icon name={iconName} size={18} />
      <span role={tone === 'error' ? 'alert' : 'status'}>{message}</span>
      <button type="button" aria-label={tr('Đóng thông báo')} className="icon-button" onClick={onDismiss}><Icon name="close" size={15} /></button>
    </div>
  )
}
