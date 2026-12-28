import { useEffect, useRef } from 'react'

/**
 * Thứ tự ưu tiên LIFO của hàng đợi Escape: mỗi lần nhấn Esc chỉ đóng đúng 1 lớp cao nhất.
 * Trong cùng mức ưu tiên, lớp đăng ký sau cùng (mới mở hơn) được đóng trước.
 */
export const ESCAPE_PRIORITY = {
  INLINE_EDIT: 90,
  MENU: 80,
  DIALOG: 70,
  LIGHTBOX: 60,
  FULLSCREEN: 50,
  INSPECTOR: 40,
  OVERLAY: 30,
  SIDEBAR_BLUR: 20
} as const

export type EscapePriority = (typeof ESCAPE_PRIORITY)[keyof typeof ESCAPE_PRIORITY] | number

interface EscapeEntry {
  id: number
  priority: number
  handler: () => void
}

let nextLayerId = 1
const layers: EscapeEntry[] = []
let attached = false

function onWindowKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return
  if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
  if (event.target instanceof Element && event.target.closest('[data-keymap-recorder]')) return
  if (layers.length === 0) return

  let winner = layers[0]
  for (let i = 1; i < layers.length; i++) {
    const candidate = layers[i]
    if (candidate.priority > winner.priority || (candidate.priority === winner.priority && candidate.id > winner.id)) {
      winner = candidate
    }
  }
  event.preventDefault()
  event.stopPropagation()
  winner.handler()
}

function ensureListener(): void {
  if (attached || typeof window === 'undefined') return
  window.addEventListener('keydown', onWindowKeyDown, false)
  attached = true
}

function detachIfEmpty(): void {
  if (!attached || layers.length > 0 || typeof window === 'undefined') return
  window.removeEventListener('keydown', onWindowKeyDown, false)
  attached = false
}

/** Đăng ký một lớp Escape theo cơ chế imperative; trả về hàm gỡ lớp. */
export function pushEscapeLayer(priority: number, handler: () => void): () => void {
  const entry: EscapeEntry = { id: nextLayerId++, priority, handler }
  layers.push(entry)
  ensureListener()
  return () => {
    const idx = layers.indexOf(entry)
    if (idx !== -1) layers.splice(idx, 1)
    detachIfEmpty()
  }
}

/** Số lượng lớp Escape đang hoạt động (hữu ích cho test & chẩn đoán). */
export function getEscapeLayerCount(): number {
  return layers.length
}

/** Hook React đăng ký 1 lớp Escape tập trung; chỉ đóng lớp cao nhất (LIFO cùng mức) mỗi lần nhấn Esc. */
export function useEscapeLayer(priority: number, enabled: boolean, handler: () => void): void {
  const latest = useRef(handler)
  latest.current = handler
  useEffect(() => {
    if (!enabled) return
    return pushEscapeLayer(priority, () => latest.current())
  }, [priority, enabled])
}
