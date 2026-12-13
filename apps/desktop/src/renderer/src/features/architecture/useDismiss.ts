import { useEffect, useRef } from 'react'

/** Đóng khung bật `<details>` khi bấm ra ngoài hoặc nhấn Escape (trả focus về nút mở). */
export function useDismiss() {
  const ref = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const onDown = (e: PointerEvent): void => {
      const el = ref.current
      if (el?.open && !el.contains(e.target as Node)) el.open = false
    }
    const onKey = (e: KeyboardEvent): void => {
      const el = ref.current
      if (e.key !== 'Escape' || !el?.open) return
      el.open = false
      el.querySelector('summary')?.focus()
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [])
  return ref
}
