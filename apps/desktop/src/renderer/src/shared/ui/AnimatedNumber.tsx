import { useEffect, useRef, useState } from 'react'
import { formatNumber } from '../lib/locale'

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

const isTestEnv = (): boolean =>
  (typeof import.meta !== 'undefined' && (import.meta as { env?: { MODE?: string } }).env?.MODE === 'test') ||
  (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent))

interface Props {
  value: number
  duration?: number
  className?: string
}

/** Số đếm mượt kiểu ease-out cubic; tự trả giá trị tức thì khi giảm chuyển động hoặc trong môi trường test. */
export function AnimatedNumber({ value, duration = 440, className }: Props) {
  const target = Number.isFinite(value) ? Math.round(value) : 0
  const instant = prefersReducedMotion() || isTestEnv()
  const [shown, setShown] = useState<number>(() => (instant ? target : 0))
  const fromRef = useRef<number>(instant ? target : 0)

  useEffect(() => {
    if (instant || typeof requestAnimationFrame === 'undefined') {
      fromRef.current = target
      setShown(target)
      return
    }
    const startVal = fromRef.current
    if (startVal === target) {
      setShown(target)
      return
    }
    let raf = 0
    const startTime = performance.now()
    const tick = (now: number) => {
      const t = Math.min(1, (now - startTime) / duration)
      const eased = 1 - (1 - t) ** 3
      const next = Math.round(startVal + (target - startVal) * eased)
      fromRef.current = next
      setShown(next)
      if (t < 1) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [target, duration, instant])

  return <span className={className ? `tabular-num ${className}` : 'tabular-num'}>{formatNumber(shown)}</span>
}
