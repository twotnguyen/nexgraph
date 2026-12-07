import { useEffect, useState } from 'react'
import { tr } from '../../i18n/strings'
import { Icon } from './icons'

export interface ConfirmOptions {
  title?: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}

type Pending = {
  options: ConfirmOptions
  resolve: (value: boolean) => void
}

let hostListener: ((next: Pending) => void) | null = null

/**
 * Hộp thoại xác nhận tiếng Việt dùng chung cho toàn app thay `window.confirm` (nút OK/Cancel tiếng Anh của Chromium).
 * Khi `<ConfirmDialogHost />` chưa gắn (unit test đơn lẻ một màn), tự rơi về `window.confirm` để không phá test cũ.
 */
export function confirmAction(input: string | ConfirmOptions): Promise<boolean> {
  const options: ConfirmOptions = typeof input === 'string' ? { message: input } : input
  if (!hostListener) {
    return Promise.resolve(typeof window !== 'undefined' && typeof window.confirm === 'function' ? window.confirm(options.message) : true)
  }
  return new Promise<boolean>((resolve) => {
    hostListener?.({ options, resolve })
  })
}

/** Chạy callback đồng bộ khi không có `<ConfirmDialogHost />` (unit test gọi `window.confirm`), hoặc chờ hộp thoại tiếng Việt trong app thật. */
export function runConfirmed(input: string | ConfirmOptions, onConfirm: () => void): void {
  const options: ConfirmOptions = typeof input === 'string' ? { message: input } : input
  if (!hostListener) {
    if (typeof window === 'undefined' || typeof window.confirm !== 'function' || window.confirm(options.message)) onConfirm()
    return
  }
  void confirmAction(options).then((ok) => { if (ok) onConfirm() })
}

export function ConfirmDialogHost() {
  const [queue, setQueue] = useState<Pending[]>([])

  useEffect(() => {
    const push = (item: Pending) => setQueue((cur) => [...cur, item])
    hostListener = push
    return () => {
      if (hostListener === push) hostListener = null
    }
  }, [])

  const current = queue[0] ?? null
  const settle = (value: boolean) => {
    if (!current) return
    current.resolve(value)
    setQueue((cur) => cur.slice(1))
  }

  useEffect(() => {
    if (!current) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        settle(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  if (!current) return null
  const { title, message, confirmLabel, cancelLabel, danger } = current.options

  return (
    <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) settle(false) }}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="nx-confirm-title" aria-describedby="nx-confirm-msg" className="modal confirm-dialog">
        <header>
          <h2 id="nx-confirm-title">{title ?? tr('Xác nhận thao tác')}</h2>
          <button type="button" aria-label={tr('Đóng')} onClick={() => settle(false)}>
            <Icon name="close" size={14} />
          </button>
        </header>
        <p id="nx-confirm-msg" className="confirm-dialog-message">{message}</p>
        <footer>
          <button type="button" autoFocus onClick={() => settle(false)}>{cancelLabel ?? tr('Hủy')}</button>
          <button type="button" className={danger ? 'danger' : 'primary'} onClick={() => settle(true)}>
            {confirmLabel ?? tr('Tiếp tục')}
          </button>
        </footer>
      </div>
    </div>
  )
}
