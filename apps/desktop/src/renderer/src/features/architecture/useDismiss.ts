import { useEffect, useRef } from 'react'
import { ESCAPE_PRIORITY, pushEscapeLayer } from '../../shared/lib/escapeStack'

/** Đóng khung bật `<details>` khi bấm ra ngoài hoặc nhấn Escape qua escapeStack (trả focus về nút mở). */
export function useDismiss() {
  const ref = useRef<HTMLDetailsElement>(null)

  useEffect(() => {
    let popEscape: (() => void) | null = null
    const syncEscape = (): void => {
      const el = ref.current
      const isOpen = Boolean(el?.open)
      if (isOpen && !popEscape) {
        popEscape = pushEscapeLayer(ESCAPE_PRIORITY.MENU, () => {
          const cur = ref.current
          if (!cur?.open) return
          cur.open = false
          syncEscape()
          cur.querySelector('summary')?.focus()
        })
      } else if (!isOpen && popEscape) {
        popEscape()
        popEscape = null
      }
    }
    const onPointerDown = (e: PointerEvent): void => {
      const target = ref.current
      if (target?.open && !target.contains(e.target as Node)) {
        target.open = false
        syncEscape()
      }
    }
    const onToggleCapture = (e: Event): void => {
      if (ref.current && e.target === ref.current) syncEscape()
    }
    const onClick = (): void => {
      syncEscape()
      queueMicrotask(syncEscape)
    }
    syncEscape()
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('toggle', onToggleCapture, true)
    document.addEventListener('click', onClick, false)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('toggle', onToggleCapture, true)
      document.removeEventListener('click', onClick, false)
      popEscape?.()
    }
  }, [])

  return ref
}
