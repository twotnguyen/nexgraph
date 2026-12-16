import { useCallback, useEffect, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'

const FEEDBACK_MS = 2000

/** Sao chép vào clipboard kèm cờ `copied` tự tắt sau 2 giây. Lỗi chuyển cho nơi gọi hiển thị. */
export function useCopyFeedback(onError: (error: unknown) => void) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    []
  )
  const copy = useCallback(
    (text: string) => {
      void navigator.clipboard?.writeText(text).then(
        () => {
          setCopied(true)
          if (timer.current !== null) window.clearTimeout(timer.current)
          timer.current = window.setTimeout(() => setCopied(false), FEEDBACK_MS)
        },
        (error: unknown) => {
          setCopied(false)
          onError(error)
        }
      )
    },
    [onError]
  )
  return { copied, copy }
}

interface DbCopyButtonProps {
  label: string
  copied: boolean
  onClick: () => void
  className?: string
}

/**
 * Nút sao chép phản hồi tại chỗ: hai nhãn chồng lên nhau nên nút luôn rộng bằng nhãn dài hơn và không xê dịch hàng công cụ.
 */
export function DbCopyButton({ label, copied, onClick, className = 'db-tool-btn' }: DbCopyButtonProps) {
  return (
    <button type="button" className={`${className} db-copy-btn`} data-copied={copied || undefined} onClick={onClick}>
      <span aria-hidden={copied}>{label}</span>
      <span aria-hidden={!copied}>{tr('✓ Đã sao chép')}</span>
    </button>
  )
}
