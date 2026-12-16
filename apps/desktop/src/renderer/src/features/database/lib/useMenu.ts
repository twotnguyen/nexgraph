import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'

const ITEM_SELECTOR = '[role^="menuitem"]:not(:disabled)'

/**
 * Hành vi chung của các menu thả xuống trong thẻ Cơ sở dữ liệu: đóng khi bấm ra ngoài, Esc đóng và trả tiêu điểm về nút mở,
 * mũi tên lên/xuống/Home/End đi giữa các mục. Esc trong menu dừng tại menu để không đồng thời đóng bảng thông tin.
 */
export function useMenu() {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const menu = wrapRef.current?.querySelector<HTMLElement>('[role=menu]')
    const first = menu?.querySelector<HTMLElement>('[aria-checked=true]') ?? menu?.querySelector<HTMLElement>(ITEM_SELECTOR)
    first?.focus()
    const onMouseDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('mousedown', onMouseDown)
    // Pha bắt: chạy trước các phím tắt Esc của thẻ (thoát toàn khung, đóng bảng thông tin).
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  const close = useCallback(() => {
    setOpen(false)
    triggerRef.current?.focus()
  }, [])
  const toggle = useCallback(() => setOpen((value) => !value), [])

  const onMenuKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Tab') {
      setOpen(false)
      return
    }
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(ITEM_SELECTOR))
    if (items.length === 0) return
    const index = items.indexOf(document.activeElement as HTMLElement)
    let next: number
    if (event.key === 'ArrowDown') next = (index + 1) % items.length
    else if (event.key === 'ArrowUp') next = (index + items.length - 1) % items.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = items.length - 1
    else return
    event.preventDefault()
    items[next]?.focus()
  }, [])

  return { open, close, toggle, wrapRef, triggerRef, onMenuKeyDown }
}
